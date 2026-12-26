import {
  listFavoriteStickers,
  readFavoriteSticker,
  refreshFavoriteStickers,
  removeFavoriteSticker,
  saveFavoriteSticker,
} from '../../../lib/ai/aiStickers.ts'
import { logger } from '../../../lib/logger.ts'
import { isExpiredMedia } from '../../../lib/wa/media.ts'
import type { ToolResult } from './tools.ts'

export type ToolMedia = { mtype: string; mimetype?: string; download: () => Promise<Buffer> }

export type FavoriteActionName = 'save' | 'send' | 'remove' | 'list'

export interface FavoriteAction {
  action: FavoriteActionName
  args: string
}

const ACTIONS: Record<string, FavoriteActionName> = {
  save: 'save', add: 'save', tambah: 'save', tambahin: 'save', simpan: 'save', new: 'save', baru: 'save',
  send: 'send', kirim: 'send', get: 'send',
  remove: 'remove', rm: 'remove', hapus: 'remove', delete: 'remove', del: 'remove', buang: 'remove',
  list: 'list', ls: 'list', daftar: 'list', lihat: 'list',
}

const SEND_ALL = /^(?:all|semua|semuanya|\*|all\s+(?:stickers?|favorites?)|semua\s+(?:stiker|sticker)(?:\s+favorit)?)(?:\s+favorit)?$/i
const MAX_SEND_ALL = 10

const ASK_SEND = /\b(?:kirim(?:in|kan)?|send|kasih|beri|coba|minta)\b[\s\S]{0,50}\b(?:stiker|sticker)\b/i
const ASK_SEND_ALL = /\b(?:kirim(?:in|kan)?|send|kasih|beri|minta|coba)\b[\s\S]{0,40}\b(?:semua|all)\b(?:\s+(?:stiker|sticker|favorit|favorite))?\b|\b(?:stiker|sticker|favorit|favorite)\b[\s\S]{0,20}\b(?:semua|all)\b/i
const ASK_SAVE = /\b(?:simpan|save|tambah|add|favorit(?:kan)?|jadikan|jadiin)\b[\s\S]{0,40}\b(?:stiker|sticker)\b|\b(?:stiker|sticker)\b[\s\S]{0,30}\b(?:favorit|favorite)\b/i
const ASK_LIST = /\b(?:list|daftar|lihat|apa\s+aja|koleksi)\b[\s\S]{0,40}\b(?:stiker|sticker)\b|\b(?:stiker|sticker)\b[\s\S]{0,30}\b(?:apa\s+aja|mana\s+aja)\b/i
const EXPLICIT_REACT = /^(?:😂|😭|😡|😤|😳|🥺|😍|🥰|😱|😴|🤔|😐|😎|👍|👎|🔥|💀|🙏|❤️|💔|😅|😆|🤣|🙂|🙃|😌|😔|😢|😮|🤯|😩|😑|😤)+$/u

const AUTO_STICKER_COOLDOWN_MS = 4 * 60 * 1000
const lastAutoStickerAt = new Map<string, number>()

const canAutoMoodSticker = (key: string, now = Date.now()): boolean => {
  const last = lastAutoStickerAt.get(key) ?? 0
  return now - last >= AUTO_STICKER_COOLDOWN_MS
}

export const markAutoStickerSent = (key: string, now = Date.now()): void => {
  lastAutoStickerAt.set(key, now)
  if (lastAutoStickerAt.size > 2000) {
    for (const [k, at] of lastAutoStickerAt) {
      if (now - at > AUTO_STICKER_COOLDOWN_MS * 2) lastAutoStickerAt.delete(k)
    }
  }
}

const FAV_MARKER = /@fav[ \t]+([a-z]+)(?:[ \t]+([^\n]*))?/gi

// Hidden AI markers, e.g. `@fav save sedih | sedih, sad | muka nangis` or `@fav send sad`.
// Users never type these; the AI harness executes them directly.
export function parseFavoriteActions(text: string): FavoriteAction[] {
  const out: FavoriteAction[] = []
  for (const m of String(text ?? '').matchAll(FAV_MARKER)) {
    const action = ACTIONS[m[1]!.toLowerCase()]
    if (!action) continue
    out.push({ action, args: (m[2] ?? '').trim() })
  }
  return out
}

const parseDescriptor = (raw: string, fallbackName: string): { name: string; tags: string[]; description: string } => {
  const text = raw.trim()
  if (text.includes('|')) {
    const parts = text.split('|').map((p) => p.trim())
    const name = parts[0] || fallbackName
    const tags = (parts[1] ?? '').split(/[,;]+/).map((t) => t.trim()).filter(Boolean)
    const description = parts.slice(2).join(' | ').trim()
    return { name, tags, description }
  }
  const words = text.split(/\s+/).filter(Boolean)
  if (!words.length) return { name: fallbackName, tags: [], description: '' }
  const name = words.shift()!
  const tags = words.join(' ').split(/[,;]+/).flatMap((p) => p.trim().split(/\s+/)).filter(Boolean)
  return { name, tags, description: '' }
}

const namesPreview = (max = 12): string =>
  listFavoriteStickers().map((s) => s.name).slice(-max).join(', ')

const mediaDownload = (ctx: CommandContext, stickerMedia?: ToolMedia): (() => Promise<Buffer>) | undefined => {
  if (ctx.mtype === 'stickerMessage' && ctx.download) return ctx.download
  if (ctx.quoted?.mtype === 'stickerMessage' && ctx.quoted.download) return ctx.quoted.download
  if (stickerMedia) return stickerMedia.download
  return undefined
}

export async function runFavoriteAction(
  action: FavoriteAction,
  ctx: CommandContext,
  stickerMedia?: ToolMedia,
): Promise<ToolResult> {
  try {
    await refreshFavoriteStickers()
    if (action.action === 'list') {
      const list = listFavoriteStickers()
      if (!list.length) return { text: '[favorite] belum ada stiker favorit yang disimpan', sent: false, failed: false }
      const items = list.slice(-40).map((s) => {
        const tags = s.tags.length ? ` [${s.tags.slice(0, 8).join(', ')}]` : ''
        const desc = s.description ? ` - ${s.description}` : ''
        return `${s.name}${tags}${desc}`
      })
      return { text: `[favorite] ${list.length} tersimpan: ${items.join(' | ')}`, sent: false, failed: false }
    }

    if (action.action === 'remove') {
      const query = action.args.trim()
      if (!query) return { text: '[favorite] sebut nama stiker yang mau dihapus', sent: false, failed: false }
      const removed = await removeFavoriteSticker(query)
      if (!removed) {
        const names = namesPreview()
        return {
          text: `[favorite] nggak nemu stiker "${query}".${names ? ` Yang ada: ${names}` : ''}`,
          sent: false,
          failed: false,
        }
      }
      return { text: `[favorite] dihapus: "${removed.name}"`, sent: false, failed: false }
    }

    if (action.action === 'send') {
      const query = action.args.trim()
      const all = listFavoriteStickers()
      if (!all.length) return { text: '[favorite] belum ada stiker favorit yang disimpan', sent: false, failed: false }
      if (SEND_ALL.test(query)) {
        const targets = all.slice(-MAX_SEND_ALL)
        const stickers: Buffer[] = []
        for (const item of targets) {
          const got = await readFavoriteSticker(item.id)
          if (!got) continue
          stickers.push(got.data)
        }
        if (!stickers.length) return { text: '[favorite] gagal mengirim stiker favorit', sent: false, failed: true }
        const skipped = all.length - stickers.length
        const note = skipped > 0 ? ` (${skipped} lainnya tidak dikirim karena batas ${MAX_SEND_ALL} sekali kirim)` : ''
        return { text: `[favorite] terkirim: ${stickers.length} stiker${note}`, sent: true, failed: false, keepReply: true, stickers }
      }
      const got = await readFavoriteSticker(query)
      if (!got) {
        return {
          text: `[favorite] nggak nemu stiker favorit untuk "${query}". Yang ada: ${namesPreview()}`,
          sent: false,
          failed: false,
        }
      }
      return { text: `[favorite] terkirim: "${got.sticker.name}"`, sent: true, failed: false, keepReply: true, stickers: [got.data] }
    }

    const download = mediaDownload(ctx, stickerMedia)
    if (!download) {
      return { text: '[favorite] nggak ada stiker yang ditempel/di-reply untuk disimpan', sent: false, failed: false }
    }
    const fallbackName = `favorit-${listFavoriteStickers().length + 1}`
    const meta = parseDescriptor(action.args, fallbackName)
    try {
      const buf = await download()
      const saved = await saveFavoriteSticker({ data: buf, ...meta })
      const tags = saved.sticker.tags.length ? ` [${saved.sticker.tags.join(', ')}]` : ''
      const desc = saved.sticker.description ? ` - ${saved.sticker.description}` : ''
      return {
        text: `[favorite] ${saved.created ? 'disimpan' : 'diperbarui'}: "${saved.sticker.name}"${tags}${desc} (total ${saved.total})`,
        sent: false,
        failed: false,
      }
    } catch (err) {
      logger.warn('favorite sticker save failed:', (err as Error)?.message ?? err)
      if (isExpiredMedia(err)) return { text: '[favorite] media sudah kedaluwarsa, minta kirim ulang stikernya', sent: false, failed: false }
      const msg = String((err as Error)?.message ?? '')
      const why = /webp/i.test(msg)
        ? 'file itu bukan stiker WebP yang valid'
        : /large/i.test(msg)
          ? 'ukuran stikernya kegedean (maks 2MB)'
          : 'stikernya nggak bisa dibaca'
      return { text: `[favorite] gagal simpan: ${why}`, sent: false, failed: false }
    }
  } catch (err) {
    return { text: `[favorite] errored: ${(err as Error).message}`, sent: false, failed: true }
  }
}

export interface AutoFavoriteInput {
  query: string
  reply: string
  mood?: { label?: string; reason?: string }
  canSendAll?: boolean
  key?: string
}

const moodWords = (mood?: { label?: string; reason?: string }): string[] => {
  const raw = `${String(mood?.label ?? '')} ${String(mood?.reason ?? '')}`.trim()
  return raw ? raw.split(/[^a-z0-9]+/i).map((s) => s.toLowerCase()).filter(Boolean) : []
}

const stripAskWords = (text: string): string =>
  String(text || '')
    .replace(/\b(?:coba|tolong|dong|dongg|pls|please|kirim(?:in|kan)?|send|kasih|beri|minta|mana|stiker|sticker|favorit|favorite|yang|dong|itu|ini|ya|yah|iyaa|iya|aku|kamu|wakaru)\b/gi, ' ')
    .replace(/[^\p{L}\p{N}\s-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

export async function maybeAutoFavoriteSticker(
  input: AutoFavoriteInput,
  ctx: CommandContext,
): Promise<ToolResult | undefined> {
  await refreshFavoriteStickers()
  const all = listFavoriteStickers()
  if (!all.length) return undefined

  const query = String(input.query || '').trim()
  const reply = String(input.reply || '').trim()
  if (!query) return undefined
  if (EXPLICIT_REACT.test(reply)) return undefined

  const wantsAll = input.canSendAll !== false && ASK_SEND_ALL.test(query)
  if (wantsAll) {
    return await runFavoriteAction({ action: 'send', args: 'all' }, ctx)
  }

  const wantsSave = ASK_SAVE.test(query)
  const wantsList = ASK_LIST.test(query)
  const explicit = ASK_SEND.test(query) && !wantsSave && !wantsList
  const mood = moodWords(input.mood)
  const moodQuery = mood.join(' ')
  const cleaned = stripAskWords(query)

  // Don't auto-send when the user is managing/listing stickers (unless they also asked to send).
  if ((wantsSave || wantsList) && !ASK_SEND.test(query)) return undefined

  let picked = cleaned ? await readFavoriteSticker(cleaned) : undefined
  if (!picked && explicit && query) picked = await readFavoriteSticker(query)
  if (!picked && moodQuery) picked = await readFavoriteSticker(moodQuery)

  // Explicit ask: if user just said "kirim stickernya" with no clear name, send
  // the most recent favorite so the bot still feels responsive.
  if (!picked && explicit && !cleaned) {
    const last = all[all.length - 1]
    if (last) picked = await readFavoriteSticker(last.id)
  }

  if (!picked) return undefined

  if (explicit) {
    const out = await runFavoriteAction({ action: 'send', args: picked.sticker.name }, ctx)
    if (out.sent && input.key) markAutoStickerSent(input.key)
    return out
  }

  // Mood-based fallback, but rate-limited so it feels occasional, not spammy.
  const key = input.key ?? `${ctx.chat}:${ctx.sender}`
  const moodLabel = String(input.mood?.label ?? '').trim()
  const moodReason = String(input.mood?.reason ?? '').trim()
  const expressive = mood.length > 0 && (!!moodLabel || !!moodReason)
  if (!expressive) return undefined
  if (reply.length > 420 || /```|<!doctype\s+html|https?:\/\//i.test(reply)) return undefined
  if (!canAutoMoodSticker(key)) return undefined

  const out = await runFavoriteAction({ action: 'send', args: picked.sticker.name }, ctx)
  if (out.sent) markAutoStickerSent(key)
  return out
}

export async function runFavoriteActions(
  actions: FavoriteAction[],
  ctx: CommandContext,
  stickerMedia?: ToolMedia,
): Promise<{ results: string[]; sent: boolean; failed: boolean; keepReply: boolean; stickers: Buffer[] }> {
  const results: string[] = []
  const stickers: Buffer[] = []
  let sent = false
  let failed = false
  let keepReply = false
  for (const action of actions) {
    const out = await runFavoriteAction(action, ctx, stickerMedia)
    results.push(out.text)
    if (out.stickers?.length) stickers.push(...out.stickers)
    sent ||= out.sent
    failed ||= out.failed
    keepReply ||= !!out.keepReply
  }
  return { results, sent, failed, keepReply, stickers }
}

export const sendFavoriteStickers = async (ctx: CommandContext, stickers: Buffer[]): Promise<void> => {
  for (let i = 0; i < stickers.length; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 900))
    await ctx.sendSticker(stickers[i]!)
  }
}
