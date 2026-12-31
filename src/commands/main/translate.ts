import { tx } from '../../lib/lang.ts'
import { logger } from '../../lib/logger.ts'
import { parseTranslateArgs, translateText } from '../../lib/api/translate.ts'

export default {
  name: 'translate',
  desc: 'translate text to another language',
  aliases: ['tr', 'terjemah', 'tl'],
  cooldown: 3,
  run: async (ctx: CommandContext) => {
    const quoted = ctx.quoted?.text?.trim() ?? ''
    const { to, text } = parseTranslateArgs(ctx.text)
    // reply pesan: ".translate ja" menerjemahkan pesan yang di-reply
    const source = text && text !== to ? text : quoted
    const target = text && text !== to ? to : parseTranslateArgs(`${ctx.text.trim()} x`).to
    if (!source) return ctx.reply(await tx('translateUsage', { prefix: ctx.prefix }))
    await ctx.react('⏳').catch(() => {})
    try {
      const r = await translateText(source, target)
      if (!r) return ctx.reply(await tx('translateFailed'))
      await ctx.reply(`🌐 *${r.from} → ${r.to}*\n\n${r.text}`)
    } catch (err) {
      logger.error('translate error:', err)
      await ctx.reply(await tx('translateFailed'))
    }
  },
} satisfies Command
