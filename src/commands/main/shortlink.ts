import { tx } from '../../lib/lang.ts'
import { logger } from '../../lib/logger.ts'
import { parseShortlinkUrl, shortenUrl } from '../../lib/api/shortlink.ts'

export default {
  name: 'shortlink',
  desc: 'shorten a link with TinyURL',
  aliases: ['short', 'tinyurl'],
  cooldown: 5,
  run: async (ctx: CommandContext) => {
    const url = parseShortlinkUrl(ctx.text)
    if (!url) return ctx.reply(await tx('shortlinkUsage', { prefix: ctx.prefix }))
    await ctx.react('⏳').catch(() => {})
    try {
      const short = await shortenUrl(url)
      await ctx.reply(`🔗 ${short}`)
    } catch (err) {
      logger.error('shortlink error:', err)
      await ctx.reply(await tx('shortlinkFailed'))
    }
  },
} satisfies Command
