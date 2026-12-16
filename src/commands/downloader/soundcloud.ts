import { scraperErrorKey } from '../../lib/download/scrapers/errors.ts'
import { wakafy } from '../../lib/api/wakafy.ts'
import { oversizedDoc, requireUrl } from '../../lib/wa/media.ts'
import { tx } from '../../lib/lang.ts'
import { logger } from '../../lib/logger.ts'

export default {
  name: 'soundcloud',
  desc: 'download SoundCloud track from a link or search query',
  aliases: ['sc'],
  cooldown: 5,
  run: async (ctx: CommandContext) => {
    const url = await requireUrl(ctx, 'soundcloud', '<soundcloud link | query>')
    if (!url) return
    try {
      // API-based download; the local scraper is no longer used here.
      const { buf, title } = await wakafy.file(
        '/v1/salsabytes/soundcloud',
        { url },
        { strip: /\.(mp3|m4a|mp4|webm|opus)$/i },
      )
      const media = { type: 'audio' as const, buf, caption: title }
      const doc = oversizedDoc(media)
      if (doc) return ctx.sendDocument(doc.buf, doc.name, doc.mime)
      await ctx.sendAudio(buf, title)
    } catch (e) {
      logger.warn('soundcloud download failed:', (e as Error).message)
      return ctx.reply(await tx(scraperErrorKey(e)))
    }
  },
} satisfies Command
