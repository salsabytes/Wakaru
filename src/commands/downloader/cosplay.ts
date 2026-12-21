import {
  parseCosplayArgs,
  searchCosplay,
  filterUnseenCosplay,
  rememberSeenCosplay,
  type CosplayPhoto,
} from '../../lib/api/cosplay.ts'
import { sendCarousel } from '../../lib/wa/buttons.ts'
import { fetchBuffer, UA } from '../../lib/api/http.ts'
import { logger } from '../../lib/logger.ts'
import { tx } from '../../lib/lang.ts'

const download = (photo: CosplayPhoto): Promise<Buffer> =>
  fetchBuffer(photo.imageUrl, { headers: { 'User-Agent': UA } })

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
      // utamakan yang belum muncul di chat ini, tapi kalau semua sudah pernah
      // tetap dikirim saja daripada balas kosong
      const fresh = filterUnseenCosplay(ctx.chat, found)
      const photos = (fresh.length ? fresh : found).slice(0, q.count)
      if (!photos.length) return ctx.reply(await tx('cosplayNotFound', { query: q.query }))

      const downloaded = await Promise.allSettled(
        photos.map(async (photo) => ({ photo, image: await download(photo) })),
      )
      const ready = downloaded.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
      if (!ready.length) throw new Error('cosplay: no image downloaded')
      rememberSeenCosplay(ctx.chat, ready.map((r) => r.photo))

      // carousel minimal 2 gambar, kalau cuma 1 kirim gambar biasa saja
      if (ready.length === 1) {
        await ctx.sendImage(ready[0].image, ready[0].photo.sourceUrl || undefined)
        return
      }

      await sendCarousel(ctx.sock, ctx.chat, {
        text: await tx('cosplayResult', { n: ready.length }),
        cards: ready.map(({ photo, image }, i) => ({
          image,
          body: `📌 ${i + 1}/${ready.length}${photo.sourceUrl ? `\n${photo.sourceUrl}` : ''}`,
          buttons: photo.sourceUrl ? [{ text: 'Sumber', url: photo.sourceUrl }] : [],
        })),
      })
    } catch (e) {
      logger.warn('cosplay download failed:', (e as Error).message)
      await ctx.reply(await tx('cosplayFailed'))
    }
  },
} satisfies Command
