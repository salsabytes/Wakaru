import { wakafy } from '../../lib/api/wakafy.ts'
import { logger } from '../../lib/logger.ts'
import { tx } from '../../lib/lang.ts'
import { messageStore } from '../../lib/wa/store.ts'

const MAX_TEXT = 900
const MAX_QUOTE = 160

// WhatsApp labels media replies instead of showing an empty quote.
const QUOTE_LABEL: Record<string, string> = {
  imageMessage: '📷 Foto',
  videoMessage: '🎬 Video',
  ptvMessage: '🎥 Video',
  stickerMessage: '🎨 Sticker',
  audioMessage: '🎤 Pesan suara',
  documentMessage: '📄 Dokumen',
  locationMessage: '📍 Lokasi',
  contactMessage: '👤 Kontak',
}

const CLOCK = /^([01]?\d|2[0-3])[.:]?([0-5]\d)$/
const NUMBER = /^\d+(?:[.,]\d+)?$/
export const clock = (v: string): string => {
  const m = v.trim().match(CLOCK)
  return m ? `${m[1].padStart(2, '0')}.${m[2]}` : v.trim()
}

const FORMAT_FLAG = new Set(['png', 'jpg', 'jpeg', 'webp', 'avif'])

const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s)

// Leading `-flag value` or `-flag=value` tokens are options; the rest is chat text.
// Unknown flags are passed as theme names and validated by the plugin.
export const parse = (raw: string): { params: Record<string, string>; text: string } => {
  const params: Record<string, string> = {}
  let rest = raw.trim()
  while (rest.startsWith('-')) {
    const m = rest.match(/^-([\w.-]+)(?:[=:]\s*([^\s]+))?\s*/)
    if (!m) break
    const flag = m[1].toLowerCase()
    const inline = m[2]
    rest = rest.slice(m[0].length)
    const value = (re?: RegExp): string | undefined => {
      if (inline) return !re || re.test(inline) ? inline : undefined
      const v = rest.match(/^(\S+)\s*/)
      if (!v || (re && !re.test(v[1]))) return undefined
      rest = rest.slice(v[0].length)
      return v[1]
    }
    if (flag === 'me' || flag === 'kanan' || flag === 'out' || flag === 'right') params.from = 'me'
    else if (flag === 'kiri' || flag === 'in' || flag === 'left') params.from = 'other'
    else if (flag === 'jam' || flag === 'time') {
      const v = value(CLOCK)
      if (v) params.time = clock(v)
    } else if (flag === 'status') {
      const v = value(CLOCK)
      if (v) params.statusBarTime = clock(v)
    } else if (flag === 'bubble') {
      const v = value(CLOCK)
      if (v) params.bubbleTime = clock(v)
    } else if (flag === 'hd' || flag === '2x') params.scale = '2'
    else if (flag === 'hd3' || flag === '3x') params.scale = '3'
    else if (flag === 'scale') {
      const v = value(NUMBER)
      if (v) params.scale = v
    } else if (FORMAT_FLAG.has(flag)) params.format = flag
    else if (flag === 'tema' || flag === 'theme') {
      const v = value()
      if (v) params.theme = v
    } else if (flag === 'carrier' || flag === 'operator') {
      const v = value()
      if (v) params.carrier = v
    } else if (flag === 'baterai' || flag === 'battery') {
      const v = value(NUMBER)
      if (v) params.battery = v
    } else if (flag === 'sinyal' || flag === 'signal') {
      const v = value(NUMBER)
      if (v) params.signal = v
    } else params.theme = flag
  }
  return { params, text: rest.trim() }
}

// Name and text of the message being replied to, if any.
const quoteOf = (ctx: CommandContext): { name: string; text: string } | undefined => {
  const q = ctx.quoted
  if (!q) return undefined
  const stored = q.id ? messageStore.get(q.id) : undefined
  const name = cut(stored?.pushName?.trim() ?? '', 60)
  const text = cut(q.text.trim() || QUOTE_LABEL[q.mtype] || '', MAX_QUOTE)
  return name || text ? { name, text } : undefined
}

export default {
  name: 'iqc',
  desc: 'iPhone-style quoted chat image, WIB clock',
  cooldown: 10,
  run: async (ctx: CommandContext) => {
    const { params, text } = parse(ctx.text)
    let body = text
    if (!body && !ctx.quoted) return ctx.reply(await tx('iqcUsage'))

    // `text | Name | quoted message` - manual quote when not replying to a message.
    if (!ctx.quoted && body.includes('|')) {
      const [main, name, quote] = body.split('|').map((s) => s.trim())
      if (main && (name || quote)) {
        body = main
        if (name) params.replyName = cut(name, 60)
        if (quote) params.replyText = cut(quote, MAX_QUOTE)
      }
    }

    const quote = quoteOf(ctx)
    if (quote?.name) params.replyName = quote.name
    if (quote?.text) params.replyText = quote.text

    if (!body) return ctx.reply(await tx('iqcUsage'))
    params.text = cut(body, MAX_TEXT)

    try {
      const { buf } = await wakafy.file('/v1/ext/salsabytes/iqc', params, { timeout: 150_000 })
      await ctx.sendImage(buf)
    } catch (err) {
      logger.error('iqc error:', err)
      // The crate wraps render errors in "plugin error: Error: ..." plus a stack trace.
      const reason = ((err as Error)?.message ?? 'unknown').split('\n')[0].replace(/^plugin error:\s*(?:Error:\s*)?/, '').trim()
      await ctx.reply(await tx('iqcFailed', { msg: cut(reason || 'unknown', 200) }))
    }
  },
} satisfies Command
