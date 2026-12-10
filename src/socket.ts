import readline from 'readline'
import NodeCache from '@cacheable/node-cache'
import qrcode from 'qrcode-terminal'
import pino from 'pino'
import { Boom } from '@hapi/boom'
import {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  makeWASocket,
  useMultiFileAuthState,
  type BaileysEventMap,
  type CacheStore,
  type GroupMetadata,
  type WASocket,
  type WAVersion,
} from 'baileys'
import { getMessage } from './lib/wa/store.ts'
import { wrapGroupStatus } from './lib/wa/groupStatus.ts'
import { installPairingFix, requestPairingCode } from './lib/wa/pairing.ts'
import { botMarkOnline } from './lib/config.ts'
import { flushAll, whenIdle } from './lib/disk.ts'
import { logger } from './lib/logger.ts'

const SESSION_DIR = process.env.SESSION_DIR ?? 'sessions'
const usePairingCode = process.argv.includes('--use-pairing-code') || !!process.env.PAIRING_CODE

const silentLog = pino({ level: 'silent' })

const msgRetryCounterCache = new NodeCache({ stdTTL: 60 * 60 * 24 }) as CacheStore
const callOfferCache = new NodeCache({ stdTTL: 5 * 60 }) as CacheStore
const placeholderResendCache = new NodeCache({ stdTTL: 5 * 60 }) as CacheStore
const groupCache = new NodeCache({ stdTTL: 5 * 60, maxKeys: 100 }) as CacheStore

export let waka: WASocket
export const getSock = (): WASocket | undefined => waka
let isShuttingDown = false
let isAskingPairingCode = false
let pairingRequestedForSocket = false
let pairingPhoneNumber: string | undefined
let pairingCode: string | undefined
let reconnectAttempts = 0
let reconnectTimer: ReturnType<typeof setTimeout> | undefined
// Cache the last known-good WA Web version so reconnects still work when fetches fail.
let lastGoodWaVersion: WAVersion | undefined

// WA rejects stale client versions with 405 (client_too_old).
// Resolve a current version before connecting; fall back to the last good one.
async function resolveWaVersion(): Promise<WAVersion | undefined> {
  for (const fetchVersion of [fetchLatestWaWebVersion, fetchLatestBaileysVersion]) {
    try {
      const result = await fetchVersion({})
      if (result.isLatest) {
        lastGoodWaVersion = result.version
        return result.version
      }
      const errMsg = result.error instanceof Error ? result.error.message : result.error ? String(result.error) : 'unknown'
      logger.warn(`WA version fetch not latest (${fetchVersion.name}):`, errMsg)
    } catch (err) {
      logger.warn(`WA version fetch failed (${fetchVersion.name}):`, (err as Error).message)
    }
  }
  return lastGoodWaVersion
}

// stdin stays untouched until a pairing code is actually needed. A module-level
// readline interface keeps the event loop alive forever, so anything importing
// this file (command registry discovery under `node --test`) hung on exit.
let pairingRl: readline.Interface | undefined
const question = (text: string): Promise<string> => {
  pairingRl ??= readline.createInterface({ input: process.stdin, output: process.stdout })
  const rl = pairingRl
  return new Promise<string>((resolve) => rl.question(text, resolve))
}
const closeQuestion = (): void => {
  pairingRl?.close()
  pairingRl = undefined
}

let onMessageHandler: (upsert: BaileysEventMap['messages.upsert']) => void | undefined
type UpdateHandler = (updates: BaileysEventMap['messages.update']) => void
type ParticipantsHandler = (update: BaileysEventMap['group-participants.update']) => void
let onUpdateHandler: UpdateHandler = () => {}
let onParticipantsHandler: ParticipantsHandler = () => {}

const normalizePairingNumber = (input: string): string => {
  let digits = input.replace(/[^0-9]/g, '')
  if (digits.startsWith('0')) digits = `62${digits.slice(1)}`
  return digits
}

export async function connectToWhatsApp(
  onMessage: (upsert: BaileysEventMap['messages.upsert']) => void,
  onUpdate: UpdateHandler = () => {},
  onParticipants: ParticipantsHandler = () => {},
): Promise<void> {
  onMessageHandler = onMessage
  onUpdateHandler = onUpdate
  onParticipantsHandler = onParticipants
  // New socket needs its own pairing request, but keep the same code/number for this run.
  isAskingPairingCode = false
  pairingRequestedForSocket = false
  const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR)
  // Pairing-code fix (baileys PR #2872): reconnect mid-pairing must use registration
  // handshake, not login. baileys takes login path when creds.me is set, so clear me
  // for an unregistered pairing-code session (creds.pairingCode marks that case).
  if (usePairingCode && !state.creds.registered && state.creds.pairingCode) {
    state.creds.me = undefined as any
  }
  const version = await resolveWaVersion()
  if (version) logger.info(`WA web version: ${version.join('.')}`)
  waka = makeWASocket({
    ...(version ? { version } : {}),
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, silentLog),
    },
    logger: silentLog,
    getMessage,
    browser: Browsers.appropriate('Google Chrome'),
    markOnlineOnConnect: botMarkOnline(),
    cachedGroupMetadata: async (jid) => {
      const cached = groupCache.get<GroupMetadata>(jid)
      if (cached) return cached
      const metadata = await waka.groupMetadata(jid)
      if (metadata) groupCache.set(jid, metadata)
      return metadata
    },
    msgRetryCounterCache,
    callOfferCache,
    placeholderResendCache,
    // group statuses: the v2 envelope has to be applied AFTER relayMessage read
    // the media type off the raw message (see src/lib/wa/groupStatus.ts)
    patchMessageBeforeSending: (message) => wrapGroupStatus(message),
    // low quality: skips the HD og:image fetch �?" saves data/RAM
    generateHighQualityLinkPreview: false,
  })

  installPairingFix(waka)

  waka.ev.on('connection.update', handleConnectionUpdate)
  waka.ev.on('creds.update', saveCreds)
  waka.ev.on('messages.upsert', onMessage)
  waka.ev.on('messages.update', onUpdateHandler)
  waka.ev.on('group-participants.update', onParticipantsHandler)
}

async function handleConnectionUpdate(
  update: BaileysEventMap['connection.update'],
): Promise<void> {
  const { connection, lastDisconnect, qr } = update
  if (connection === 'close') {
    const statusCode = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode
    if (statusCode === DisconnectReason.loggedOut) {
      logger.error(`Disconnected: you've been logged out. Delete the "${SESSION_DIR}/" folder and scan again.`)
      process.exit(1)
    }
    if (!isShuttingDown) {
      const delay = Math.min(3000 * 2 ** reconnectAttempts, 60_000)
      reconnectAttempts++
      logger.warn(
        `Connection lost${statusCode ? ` (status ${statusCode})` : ''} — reconnecting in ${delay / 1000}s...`,
      )
      reconnectTimer = setTimeout(connectToWhatsApp, delay, onMessageHandler, onUpdateHandler, onParticipantsHandler)
    }
    return
  }

  if (connection === 'open') {
    reconnectAttempts = 0
    logger.info('✅ Bot connected!')
    return
  }

  if (!qr) return

  // Pairing mode: request once per socket, then wait for the user to enter it.
  if (usePairingCode) {
    if (isAskingPairingCode || pairingRequestedForSocket || waka.authState.creds.registered) return
    isAskingPairingCode = true
    try {
      const phoneNumber =
        pairingPhoneNumber ??
        normalizePairingNumber(await question('Enter phone number (international format, e.g. 628123456789): '))
      if (!phoneNumber) {
        logger.error('Phone number is required (digits only, e.g. 628123456789).')
        return
      }
      pairingPhoneNumber = phoneNumber
      // Reuse the same code across reconnects; requesting a new one would invalidate the old code.
      const code = pairingCode
        ? await requestPairingCode(waka, phoneNumber, pairingCode)
        : await requestPairingCode(waka, phoneNumber)
      pairingCode = code
      pairingRequestedForSocket = true
      logger.info(`\nPairing code: ${code}\nEnter this in WhatsApp: Linked Devices > Link with phone number.`)
    } catch (err) {
      logger.error('Failed to request pairing code:', (err as Error).message)
    } finally {
      isAskingPairingCode = false
    }
    return
  }

  logger.info('\n📱 Scan this QR with WhatsApp  (Phone > Linked Devices):')
  qrcode.generate(qr, { small: true })
}

export async function shutdown(signal: string): Promise<void> {
  isShuttingDown = true
  if (reconnectTimer) clearTimeout(reconnectTimer)
  logger.info(`Received ${signal} — shutting down...`)
  flushAll() // don't lose the last throttle window of chat history
  await whenIdle() // and let in-flight writes finish before exiting
  try {
    await waka?.end(new Error('Bot stopped manually'))
  } catch (err) {
    logger.error('Failed to close connection:', err)
  }
  closeQuestion()
  process.exit(0)
}
