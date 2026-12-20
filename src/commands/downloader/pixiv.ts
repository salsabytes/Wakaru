import { parsePixivArgs, searchPixiv, filterUnseen, rememberSeen, type PixivWork } from '../../lib/api/pixiv.ts'
import { sendCarousel } from '../../lib/wa/buttons.ts'
import { fetchBuffer, UA } from '../../lib/api/http.ts'
import { logger } from '../../lib/logger.ts'
import { tx } from '../../lib/lang.ts'

// pximg rejects hotlinks without a pixiv referer, so images are downloaded
// here and sent as buffers instead of letting WA fetch the CDN url
const download = (work: PixivWork): Promise<Buffer> =>
  fetchBuffer(work.imageUrl, { headers: { 'User-Agent': UA, Referer: 'https://www.pixiv.net/' } })

const caption = (work: PixivWork): string =>
  [work.title, work.author ? `by ${work.author}` : '', work.pageUrl].filter(Boolean).join('\n')

export default {
  name: 'pixiv',
  desc: 'search Pixiv illustrations by keyword or tag',
  aliases: ['px', 'pixivdl'],
  cooldown: 5,
  run: async (ctx: CommandContext) => {
    const q = parsePixivArgs(ctx.text)
    if (!q.query && !q.tags.length) return ctx.reply(await tx('pixivUsage', { prefix: ctx.prefix }))
    try {
      await ctx.react('⏳').catch(() => {})
      const found = await searchPixiv(q)
      // prefer works this chat has not seen lately, but never answer empty
      // just because everything found was already shown here
      const fresh = filterUnseen(ctx.chat, found)
      const works = (fresh.length ? fresh : found).slice(0, q.count)
      if (!works.length) return ctx.reply(await tx('pixivNotFound', { query: q.query || q.tags.join(' ') }))

      const downloaded = await Promise.allSettled(works.map(async (work) => ({ work, image: await download(work) })))
      const ready = downloaded.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
      if (!ready.length) throw new Error('pixiv: no image downloaded')
      rememberSeen(ctx.chat, ready.map((r) => r.work))

      // carousel needs 2-10 cards; a single work is sent as a normal image
      if (ready.length === 1) {
        await ctx.sendImage(ready[0].image, caption(ready[0].work))
        return
      }

      await sendCarousel(ctx.sock, ctx.chat, {
        text: await tx('pixivResult', { query: q.query || q.tags.join(' '), n: ready.length }),
        cards: ready.map(({ work, image }, i) => ({
          image,
          body: `📌 ${i + 1}/${ready.length}\n${caption(work)}`,
          buttons: [{ text: 'Pixiv', url: work.pageUrl }],
        })),
      })
    } catch (e) {
      logger.warn('pixiv search failed:', (e as Error).message)
      await ctx.reply(await tx('pixivFailed'))
    }
  },
} satisfies Command
