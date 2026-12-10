import type { WAMessage } from 'baileys'
import { downloadMediaMessage, getContentType, normalizeMessageContent } from 'baileys'
import { logger } from '../logger.ts'
import { waka } from '../../socket.ts'

// Metadata for a media message (quoted/current), including original filename/id if any
export interface MediaMeta {
  id?: string // quoted message stanza id (useful for reply-chain context)
  mtype: string
  mimetype?: string
  fileName?: string
  chat: string
  sender: string
  text: string
  download: () => Promise<Buffer>
  msg?: WAMessage // full quoted message, for commands that need to re-quote it
}

export interface SerializedMessage {
  chat: string
  sender: string
  fromMe: boolean
  isGroup: boolean
  mtype: string
  mimetype?: string
  fileName?: string
  text: string
  pushName?: string
  mentionedJid: string[]
  download: () => Promise<Buffer>
  button?: { id: string; text: string }
  quoted?: MediaMeta
}

const bodyOf = (msg: WAMessage): [string, any] => {
  // getContentType skips header fields like messageContextInfo.
  // Object.keys()[0] would pick the header instead and drop button taps.
  const message = normalizeMessageContent(msg.message as any)
  const mtype = getContentType(message) ?? ''
  return [mtype, (message as any)?.[mtype] ?? {}]
}

export const textOfMessage = (msg: WAMessage): string => {
  const [, content] = bodyOf(msg)
  return content.text || content.caption || msg.message?.conversation || ''
}

const parseParams = (json: string): any => {
  try {
    const p = JSON.parse(json)
    if (typeof p.response === 'string') return parseParams(p.response)
    return p
  } catch {
    return null
  }
}

function buttonOf(mtype: string, content: any): { id: string; text: string } | undefined {
  if (mtype === 'interactiveResponseMessage') {
    const nf = content?.nativeFlowResponseMessage
    if (!nf?.paramsJson) return undefined
    const p = parseParams(nf.paramsJson)
    if (!p) return undefined
    return { id: p.id ?? p.selectedRowId ?? p.rowId ?? '', text: p.display_text ?? p.title ?? p.row_title ?? '' }
  }
  if (mtype === 'buttonsResponseMessage') {
    return { id: content?.selectedButtonId ?? '', text: content?.selectedDisplayText ?? '' }
  }
  if (mtype === 'templateButtonReplyMessage') {
    return { id: content?.selectedId ?? '', text: content?.selectedDisplayText ?? '' }
  }
  if (mtype === 'listResponseMessage') {
    return { id: content?.singleSelectReply?.selectedRowId ?? '', text: content?.title ?? '' }
  }
  return undefined
}

const statusOf = (err: unknown): number | undefined => {
  const e = err as { output?: { statusCode?: number }; status?: unknown }
  return e?.output?.statusCode ?? (typeof e?.status === 'number' ? e.status : undefined)
}

// Stale CDN URL (403), removed media (404/410), or dead CDN host (DNS error):
// ask the sender for a fresh URL and retry once.
const netDead = (err: unknown): boolean => {
  const c = (err as { code?: unknown })?.code
  return c === 'ENOTFOUND' || c === 'EAI_AGAIN' || c === 'ETIMEDOUT' || c === 'ECONNRESET'
}
const withReupload = (msg: WAMessage, download: () => Promise<Buffer>): (() => Promise<Buffer>) => {
  return async () => {
    try {
      return await download()
    } catch (err) {
      // only a dead CDN link can be reuploaded; anything else (a quoted message
      // with no mediaKey, "not a media message") is rethrown untouched and
      // logging "trying reupload" for it just sends the next debugger on a hunt
      const s = statusOf(err)
      if (!waka || (s !== 403 && s !== 404 && s !== 410 && !netDead(err))) throw err
      logger.warn('media download failed, asking for a reupload:', (err as Error)?.message ?? err)
      const fresh = await Promise.race([
        waka.updateMediaMessage(msg),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('reupload timeout')), 15_000)),
      ])
      return downloadMediaMessage(fresh, 'buffer', {}) as unknown as Promise<Buffer>
    }
  }
}

export function serializeMessage(msg: WAMessage): SerializedMessage {
  const chat = msg.key?.remoteJid ?? ''
  const sender = msg.key?.participant || chat
  const [mtype, content] = bodyOf(msg)
  const button = buttonOf(mtype, content)
  const text = button?.text || textOfMessage(msg)

  const raw = () => downloadMediaMessage(msg, 'buffer', {}) as unknown as Promise<Buffer>
  const download = withReupload(msg, raw)

  const ctxt = content.contextInfo
  const s: SerializedMessage = {
    chat,
    sender,
    fromMe: (() => {
      if (!msg.key?.fromMe) return false
      // In groups, validate by stripping device IDs from participant and comparing with bot ID
      if (chat.endsWith('@g.us')) {
        const botId = waka?.user?.id
        if (!botId) return false
        const participant = msg.key?.participant || ''
        return participant.split(':')[0] === botId.split(':')[0]
      }
      // In DMs, trust key.fromMe as-is
      return true
    })(),
    isGroup: chat.endsWith('@g.us'),
    mtype,
    mimetype: content.mimetype,
    fileName: typeof content.fileName === 'string' ? content.fileName : undefined,
    text,
    pushName: (() => {
      const n = typeof msg.pushName === 'string' ? msg.pushName.trim() : ''
      if (!n) return undefined
      if (/^\+?\d[\d\s-]*$/.test(n)) return undefined
      if (/^[\d:@.]+$/.test(n)) return undefined
      return n
    })(),
    mentionedJid: ctxt?.mentionedJid ?? [],
    ...(button ? { button } : {}),
    download,
  }

  const q = ctxt?.quotedMessage
  if (q) {
    // Documents with a caption arrive as documentWithCaptionMessage.
    // Normalize first so reply-to-document keeps the real fileName and content.
    const qn = (normalizeMessageContent(q as any) ?? q) as any
    const qtype = getContentType(qn) ?? Object.keys(q)[0]
    const qc = qn?.[qtype]
    // plain text quotes arrive as a string under `conversation`, not an object
    const qbody = typeof qc === 'string' ? { text: qc } : (qc ?? {})
    const qmsg = {
      key: {
        id: ctxt.stanzaId,
        remoteJid: ctxt.remoteJid ?? chat,
        participant: ctxt.participant,
        fromMe: !ctxt.participant && !!msg.key?.fromMe,
      },
      message: q,
    } as WAMessage
    const qraw = () => downloadMediaMessage(qmsg, 'buffer', {}) as unknown as Promise<Buffer>
    s.quoted = {
      // Quoted message id (helps locate it in message store for reply-chain context)
      id: typeof ctxt.stanzaId === 'string' ? ctxt.stanzaId : undefined,
      mtype: qtype,
      mimetype: qbody.mimetype,
      fileName: typeof qbody.fileName === 'string' ? qbody.fileName : undefined,
      chat: ctxt.remoteJid ?? chat,
      sender: ctxt.participant ?? '',
      text: qbody.text || qbody.caption || '',
      download: withReupload(qmsg, qraw),
      msg: qmsg,
    }
  }

  return s
}
