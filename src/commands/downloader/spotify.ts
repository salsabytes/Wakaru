import { downloadSpotify } from '../../lib/download/scrapers/index.ts'
import { requireUrl, sendMedia } from '../../lib/wa/media.ts'
import { tx } from '../../lib/lang.ts'

export default {
  name: 'spotify',
  desc: 'download a Spotify track or album from a link or search query',
  aliases: ['sp'],
  cooldown: 5,
  run: async (ctx: CommandContext) => {
    const url = await requireUrl(ctx, 'spotify', '<spotify track/album link | query>')
    if (!url) return
    await ctx.reply(await tx('processing'))
    const r = await downloadSpotify(url)
    await sendMedia(
      ctx,
      r.media.map((m, i) => ({ type: m.type, buf: m.buf, caption: i === 0 ? r.title : undefined })),
    )
  },
} satisfies Command
