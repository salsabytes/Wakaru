import { parseCosplayArgs, searchCosplay } from '../../lib/api/cosplay.ts'
import { sendCarousel } from '../../lib/wa/buttons.ts'
import { fetchBuffer, UA } from '../../lib/api/http.ts'
import { logger } from '../../lib/logger.ts'
import { tx } from '../../lib/lang.ts'

export default {
  name: 'cosplay',
  desc: 'random safe cosplay photos',
  aliases: ['cos', 'cosplayer'],
  cooldown: 5,
  run: async (ctx: CommandContext) => {
    const q = parseCosplayArgs(ctx.text)
    if (q.help) return ctx.reply(await tx('cosplayUsage', { prefix: ctx.prefix }))
    await ctx.react('⏳').catch(() => {})
    try {
      const found = await searchCosplay(q)
      const photos = found.slice(0, q.count)
      if (!photos.length) return ctx.reply(await tx('cosplayNotFound', { query: q.query }))

      const downloaded = await Promise.allSettled(photos.map(async (photo) => ({ photo, image: await fetchBuffer(photo.imageUrl, { headers: { 'User-Agent': UA } }) })))
      const ready = downloaded.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
      if (!ready.length) throw new Error('cosplay: no image downloaded')

      // carousel minimal 2 gambar, kalau cuma 1 kirim gambar biasa saja
      if (ready.length === 1) {
        await ctx.sendImage(ready[0].image, ready[0].photo.sourceUrl)
        return
      }

      await sendCarousel(ctx.sock, ctx.chat, {
        text: await tx('cosplayResult', { n: ready.length }),
        cards: ready.map(({ photo, image }, i) => ({
          image,
          body: `📌 ${i + 1}/${ready.length}\n${photo.sourceUrl}`,
          buttons: [{ text: 'Source', url: photo.sourceUrl }],
        })),
      })
    } catch (e) {
      logger.warn('cosplay download failed:', (e as Error).message)
      await ctx.reply(await tx('cosplayFailed'))
    }
  },
} satisfies Command
