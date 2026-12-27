import {
  listFavoriteStickers,
  readFavoriteSticker,
  refreshFavoriteStickers,
  removeFavoriteSticker,
  saveFavoriteSticker,
} from '../../lib/ai/aiStickers.ts'
import { clearPendingAiFiles, getPendingAiFiles } from '../../lib/ai/aiHistory.ts'
import { logger } from '../../lib/logger.ts'
import { tx } from '../../lib/lang.ts'
import { isExpiredMedia } from '../../lib/wa/media.ts'

const ADD_WORDS = new Set(['add', 'tambah', 'tambahin', 'simpan', 'save', 'new', 'baru'])
const LIST_WORDS = new Set(['list', 'ls', 'daftar', 'lihat'])
const SEND_WORDS = new Set(['send', 'kirim', 'get', 'pakai', 'pake'])
const REMOVE_WORDS = new Set(['remove', 'rm', 'hapus', 'delete', 'del', 'buang'])

const stripAction = (raw: string, actions: Set<string>): string => {
  const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(raw.trim())
  if (m && actions.has(m[1]!.toLowerCase())) return (m[2] ?? '').trim()
  return raw.trim()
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
  if (words.length && ADD_WORDS.has(words[0]!.toLowerCase())) words.shift()
  if (!words.length) return { name: fallbackName, tags: [], description: '' }
  const name = words.shift()!
  const tags = words.join(' ').split(/[,;]+/).flatMap((p) => p.trim().split(/\s+/)).filter(Boolean)
  return { name, tags, description: '' }
}

const usage = (prefix: string): string =>
  [
    '⭐ *Stiker favorit*',
    `• \`${prefix}favsticker\` (reply/kirim stiker) — simpan favorit`,
    `• \`${prefix}favsticker add <nama> | <tag1, tag2> | <deskripsi>\` — simpan dengan nama & mood`,
    `• \`${prefix}favsticker send <nama/tag>\` — kirim stiker favorit`,
    `• \`${prefix}favsticker list\` — lihat koleksi`,
    `• \`${prefix}favsticker remove <nama>\` — hapus dari favorit`,
  ].join('\n')

const tagSummary = (tags: string[], max = 8): string => {
  if (!tags.length) return ''
  return `${tags.slice(0, max).join(', ')}${tags.length > max ? ` +${tags.length - max}` : ''}`
}

const formatList = (prefix: string): string => {
  const list = listFavoriteStickers()
  if (!list.length) return `Belum ada stiker favorit. Reply stiker lalu ketik \`${prefix}favsticker add <nama> | <tags> | <deskripsi>\` ya.`
  const shown = list.slice(-40).reverse()
  const lines = [`⭐ *Stiker favorit (${list.length})*`]
  for (const s of shown) {
    const tags = s.tags.length ? ` — ${tagSummary(s.tags)}` : ''
    const desc = s.description ? `\n   📝 ${s.description}` : ''
    lines.push(`• *${s.name}*${tags}${desc}`)
  }
  if (list.length > shown.length) lines.push(`…dan ${list.length - shown.length} lainnya`)
  return lines.join('\n')
}

export default {
  name: 'favsticker',
  desc: 'favorite stickers: save a replied sticker with mood tags, then send it by name/tag',
  aliases: ['fav', 'fsticker', 'favorit'],
  run: async (ctx: CommandContext) => {
    await refreshFavoriteStickers()
    const raw = String(ctx.text || '').trim()
    const first = raw.split(/\s+/, 1)[0]?.toLowerCase() ?? ''

    if (LIST_WORDS.has(first)) return ctx.reply(formatList(ctx.prefix))

    if (REMOVE_WORDS.has(first)) {
      const query = stripAction(raw, REMOVE_WORDS)
      if (!query) return ctx.reply(`Hapus yang mana? Contoh: \`${ctx.prefix}favsticker remove sad\``)
      const removed = await removeFavoriteSticker(query)
      if (!removed) {
        const names = listFavoriteStickers().map((s) => s.name).slice(-12)
        return ctx.reply(`Nggak nemu stiker favorit "${query}".${names.length ? ` Yang ada: ${names.join(', ')}` : ''}`)
      }
      return ctx.reply(`🗑️ Stiker favorit *${removed.name}* dihapus.`)
    }

    if (SEND_WORDS.has(first)) {
      const query = stripAction(raw, SEND_WORDS)
      const list = listFavoriteStickers()
      if (!list.length) return ctx.reply('Belum ada stiker favorit yang disimpan.')
      const got = await readFavoriteSticker(query)
      if (!got) {
        const names = list.map((s) => s.name).slice(-12)
        return ctx.reply(`Nggak nemu stiker favorit untuk "${query}". Yang ada: ${names.join(', ')}`)
      }
      await ctx.sendSticker(got.data)
      return
    }

    const histKey = `${ctx.chat}:${ctx.sender}`
    const pending = ctx.mtype !== 'stickerMessage' && ctx.quoted?.mtype !== 'stickerMessage'
      ? getPendingAiFiles(histKey).slice().reverse().find((f) => f.name === 'sticker.webp' || f.mime === 'image/webp')
      : undefined
    const media = ctx.mtype === 'stickerMessage' && ctx.download
      ? { download: ctx.download, pending: false }
      : ctx.quoted?.mtype === 'stickerMessage' && ctx.quoted.download
        ? { download: ctx.quoted.download, pending: false }
        : pending
          ? { download: async () => Buffer.from(String(pending.data || ''), 'base64'), pending: true }
          : undefined
    if (!media) return ctx.reply(usage(ctx.prefix))

    const descriptorRaw = stripAction(raw, ADD_WORDS)
    const fallbackName = `favorit-${listFavoriteStickers().length + 1}`
    const meta = parseDescriptor(descriptorRaw, fallbackName)
    try {
      const buf = await media.download()
      const saved = await saveFavoriteSticker({ data: buf, ...meta })
      if (media.pending) clearPendingAiFiles(histKey)
      const tags = saved.sticker.tags.length ? `\n🏷️ ${tagSummary(saved.sticker.tags)}` : ''
      const desc = saved.sticker.description ? `\n📝 ${saved.sticker.description}` : ''
      return ctx.reply(
        `${saved.created ? '✅ Stiker favorit disimpan' : '✅ Stiker favorit diperbarui'}: *${saved.sticker.name}*${tags}${desc}\nTotal favorit: ${saved.total}`,
      )
    } catch (err) {
      logger.warn('favsticker save failed:', (err as Error)?.message ?? err)
      if (isExpiredMedia(err)) return ctx.reply(await tx('mediaExpired'))
      const msg = String((err as Error)?.message ?? '')
      const why = /webp/i.test(msg)
        ? 'file itu bukan stiker WebP yang valid.'
        : /large/i.test(msg)
          ? 'ukuran stikernya kegedean (maks 2MB).'
          : 'stikernya nggak bisa dibaca.'
      return ctx.reply(`Gagal simpan favorit: ${why}`)
    }
  },
} satisfies Command
