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

// The real Baileys socket. Replaced on every reconnect, so never hand it out:
// everything outside this file uses `waka` below.
let current: WASocket | undefined
let isShuttingDown = false
// The socket that last reached connection 'open'; undefined while disconnected.
let openSock: WASocket | undefined
let openWaiters: Array<() => void> = []

// Resolves true once a socket other than `failed` is open, false on timeout or shutdown.
// Comparing sockets (not a flag) covers the race where a send fails with 428
// before the 'close' event for that socket has arrived.
const waitForNewSocket = (failed: WASocket, timeoutMs = 30_000): Promise<boolean> => {
  if (openSock && openSock !== failed) return Promise.resolve(true)
  if (isShuttingDown) return Promise.resolve(false)
  return new Promise((resolve) => {
    const onOpen = () => {
      clearTimeout(timer)
      resolve(true)
    }
    const timer = setTimeout(() => {
      openWaiters = openWaiters.filter((w) => w !== onOpen)
      resolve(false)
    }, timeoutMs)
    openWaiters.push(onOpen)
  })
}

// Only these are retried on 428: Baileys also fails in-flight queries with 428
// after the request was written, so retrying e.g. a kick could run it twice.
const RETRYABLE = new Set<PropertyKey>(['sendMessage', 'sendPresenceUpdate', 'groupMetadata'])
const isConnectionClosed = (err: unknown): boolean =>
  (err as Boom | undefined)?.output?.statusCode === DisconnectReason.connectionClosed

// Always resolves to the current socket, so it is safe to hold across reconnects
// (ctx.sock, makeSender). On 428 it waits for the new socket and retries once.
// It is always truthy: use getSock() to check for a socket.
export const waka = new Proxy({} as WASocket, {
  has: (_, prop) => !!current && Reflect.has(current, prop),
  get(_, prop) {
    const sock = current
    const value = sock ? Reflect.get(sock, prop) : undefined
    if (typeof value !== 'function') return value
    return (...args: unknown[]) => {
      const out = value.apply(sock, args)
      if (!(out instanceof Promise) || !RETRYABLE.has(prop)) return out
      return out.catch(async (err: unknown) => {
        if (!isConnectionClosed(err) || !(await waitForNewSocket(sock!))) throw err
        const next = current
        if (!next || next === sock) throw err
        return Reflect.get(next, prop).apply(next, args)
      })
    }
  },
})
export const getSock = (): WASocket | undefined => (current ? waka : undefined)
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
  const version = await resolveWaVersion()
  if (version) logger.info(`WA web version: ${version.join('.')}`)
  const sock: WASocket = makeWASocket({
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
      const metadata = await sock.groupMetadata(jid)
      if (metadata) groupCache.set(jid, metadata)
      return metadata
    },
    msgRetryCounterCache,
    callOfferCache,
    placeholderResendCache,
    // low quality: skips the HD og:image fetch — saves data/RAM
    generateHighQualityLinkPreview: false,
  })

  current = sock

  sock.ev.on('connection.update', handleConnectionUpdate)
  sock.ev.on('creds.update', saveCreds)
  sock.ev.on('messages.upsert', onMessage)
  sock.ev.on('messages.update', onUpdateHandler)
  sock.ev.on('group-participants.update', onParticipantsHandler)
}

async function handleConnectionUpdate(
  update: BaileysEventMap['connection.update'],
): Promise<void> {
  const { connection, lastDisconnect, qr } = update
  if (connection === 'close') {
    openSock = undefined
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
    openSock = current
    const waiters = openWaiters
    openWaiters = []
    for (const resume of waiters) resume()
    logger.info('✅ Bot connected!')
    return
  }

  if (!qr) return

  // Pairing mode: request once per socket, then wait for the user to enter it.
  if (usePairingCode) {
    const sock = current
    if (!sock || isAskingPairingCode || pairingRequestedForSocket || sock.authState.creds.registered) return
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
        ? await sock.requestPairingCode(phoneNumber, pairingCode)
        : await sock.requestPairingCode(phoneNumber)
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
    await current?.end(new Error('Bot stopped manually'))
  } catch (err) {
    logger.error('Failed to close connection:', err)
  }
  closeQuestion()
  process.exit(0)
}
