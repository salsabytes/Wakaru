import { randomBytes } from 'node:crypto'
import { Buffer } from 'node:buffer'
import {
  aesEncryptCTR,
  bytesToCrockford,
  derivePairingCodeKey,
  jidEncode,
  S_WHATSAPP_NET,
} from 'baileys'
import type { WASocket } from 'baileys'
import { logger } from '../logger.ts'

// Pairing-code helpers owned by Wakaru.
// Why this exists: Baileys 7.0.0-rc14 has pairing bugs (see Baileys PR #2872).
// Keeping this in src means the fix ships with the bot, no node_modules patching.

type BinaryNode = { tag: string; attrs: Record<string, string>; content?: any }

async function generatePairingKey(creds: any): Promise<Buffer> {
  const salt = randomBytes(32)
  const randomIv = randomBytes(16)
  const key = await derivePairingCodeKey(creds.pairingCode, salt)
  const ciphered = aesEncryptCTR(creds.pairingEphemeralKeyPair.public, key, randomIv)
  return Buffer.concat([salt, randomIv, ciphered])
}

export async function requestPairingCode(
  sock: WASocket,
  phoneNumber: string,
  customPairingCode?: string,
): Promise<string> {
  const pairingCode = customPairingCode ?? bytesToCrockford(randomBytes(5))
  if (customPairingCode && customPairingCode.length !== 8) {
    throw new Error('Custom pairing code must be exactly 8 chars')
  }

  const creds = (sock as any).authState.creds
  const ev = (sock as any).ev
  creds.pairingCode = pairingCode
  creds.me = { id: jidEncode(phoneNumber, 's.whatsapp.net'), name: '~' }
  ev.emit('creds.update', creds)

  await (sock as any).sendNode({
    tag: 'iq',
    attrs: {
      to: S_WHATSAPP_NET,
      type: 'set',
      id: (sock as any).generateMessageTag(),
      xmlns: 'md',
    },
    content: [
      {
        tag: 'link_code_companion_reg',
        attrs: {
          jid: creds.me.id,
          stage: 'companion_hello',
          // Ask the phone to show a push prompt for this pairing request.
          should_show_push_notification: 'true',
        },
        content: [
          {
            tag: 'link_code_pairing_wrapped_companion_ephemeral_pub',
            attrs: {},
            content: await generatePairingKey(creds),
          },
          {
            tag: 'companion_server_auth_key_pub',
            attrs: {},
            content: creds.noiseKey.public,
          },
          {
            tag: 'companion_platform_id',
            attrs: {},
            content: '1', // Chrome
          },
          {
            tag: 'companion_platform_display',
            attrs: {},
            content: 'Chrome (Linux)',
          },
          {
            tag: 'link_code_pairing_nonce',
            attrs: {},
            // Must be a null byte. Baileys rc14 sends '0' here, which breaks pairing.
            content: Buffer.alloc(1),
          },
        ],
      },
    ],
  })

  return pairingCode
}

function installNotificationFilter(sock: WASocket): void {
  const ws: any = (sock as any).ws
  if (!ws || ws.__wakaPairingFilter) return
  ws.__wakaPairingFilter = true

  const originalEmit = ws.emit.bind(ws)
  ws.emit = (event: string, ...args: any[]) => {
    if (event === 'CB:notification' || (typeof event === 'string' && event.startsWith('CB:notification,'))) {
      const node = args[0] as BinaryNode | undefined
      const content = node?.content
      const first = Array.isArray(content) ? content[0] : undefined
      if (first?.tag === 'link_code_companion_reg') {
        const stage = first?.attrs?.stage
        // WhatsApp sends this notification twice.
        // The first one is missing crypto fields and is not ready to process.
        // We only let the real "primary_hello" notification through.
        if (stage !== 'primary_hello') {
          logger.info('[pairing] ignored premature link_code_companion_reg notification')
          // Ack it so WhatsApp does not keep retrying.
          const ack = {
            tag: 'ack',
            attrs: {
              id: node?.attrs?.id,
              to: node?.attrs?.from,
              class: node?.attrs?.class || 'notification',
              type: node?.attrs?.type,
            },
          }
          void (sock as any).sendNode(ack).catch(() => {})
          return true
        }
      }
    }
    return originalEmit(event, ...args)
  }
}

function markRegisteredOnSuccess(sock: WASocket): void {
  const ws: any = (sock as any).ws
  if (!ws || ws.__wakaPairingSuccess) return
  ws.__wakaPairingSuccess = true
  ws.on('CB:success', () => {
    const creds = (sock as any).authState?.creds
    // Safety net: make sure a successful pair is marked as registered.
    if (creds && !creds.registered) {
      creds.registered = true
      ;(sock as any).ev?.emit('creds.update', creds)
    }
  })
}

export function installPairingFix(sock: WASocket): void {
  installNotificationFilter(sock)
  markRegisteredOnSuccess(sock)
}
