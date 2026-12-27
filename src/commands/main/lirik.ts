import { tx } from '../../lib/lang.ts'
import { logger } from '../../lib/logger.ts'
import { searchLyrics } from '../../lib/api/lirik.ts'

// lirik panjang dipotong biar tetap satu pesan yang enak dibaca
const MAX_LYRICS = 3500

export default {
  name: 'lirik',
  desc: 'search song lyrics',
  aliases: ['lyrics', 'lyric'],
  cooldown: 5,
  run: async (ctx: CommandContext) => {
    const q = ctx.text.trim()
    if (!q) return ctx.reply(await tx('lirikUsage', { prefix: ctx.prefix }))
    await ctx.react('⏳').catch(() => {})
    try {
      const r = await searchLyrics(q)
      if (!r) return ctx.reply(await tx('lirikNotFound', { query: q }))
      const lyrics =
        r.lyrics.length > MAX_LYRICS ? `${r.lyrics.slice(0, MAX_LYRICS).trimEnd()}\n…` : r.lyrics
      const head = `🎵 *${r.title}*${r.artist ? ` — ${r.artist}` : ''}${r.album ? `\n💿 ${r.album}` : ''}`
      await ctx.reply(`${head}\n\n${lyrics}`)
    } catch (err) {
      logger.error('lirik error:', err)
      await ctx.reply(await tx('lirikFailed'))
    }
  },
} satisfies Command
