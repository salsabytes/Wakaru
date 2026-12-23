import { searchCosplay } from '../../lib/api/cosplay.ts'
import { sendCarousel } from '../../lib/wa/buttons.ts'
import { fetchBuffer, UA } from '../../lib/api/http.ts'
import { logger } from '../../lib/logger.ts'
import { tx } from '../../lib/lang.ts'

export default {
  name: 'cosplay',
  desc: 'get random safe cosplay photos, or search by character',
  aliases: ['cos', 'cosplayer'],
  cooldown: 5,
  run: async (ctx: CommandContext) => {
    const input = ctx.text.trim()
    await ctx.react('⏳').catch(() => {})
    try {
      // foto cosplay ukurannya besar, cukup 3 saja; WA yang ambil gambarnya
      const images = (await searchCosplay(input)).slice(0, 3)
      if (!images.length) return ctx.reply(await tx('cosplayNotFound', { query: input }))

      // carousel minimal 2 gambar, kalau cuma 1 kirim gambar biasa saja
      if (images.length === 1) {
        await ctx.sendImage(await fetchBuffer(images[0].imageUrl, { headers: { 'User-Agent': UA } }), images[0].sourceUrl)
        return
      }

      await sendCarousel(ctx.sock, ctx.chat, {
        text: await tx('cosplayResult', { n: images.length }),
        cards: images.map((m, i) => ({
          image: m.imageUrl,
          body: `📌 ${i + 1}/${images.length}`,
          buttons: [{ text: 'Source', url: m.sourceUrl }],
        })),
      })
    } catch (e) {
      logger.warn('cosplay download failed:', (e as Error).message)
      await ctx.reply(await tx('cosplayFailed'))
    }
  },
} satisfies Command
