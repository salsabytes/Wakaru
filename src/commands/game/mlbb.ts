import { fetchMlbb, formatMlbb, parseMlbbTarget } from '../../lib/mlbb.ts'
import { logger } from '../../lib/logger.ts'

export default {
  name: 'mlbb',
  desc: 'stalk Mobile Legends profile & stats — usage: mlbb <id> <server>',
  aliases: ['mlstalk', 'ml', 'mobilelegends'],
  cooldown: 10,
  run: async (ctx: CommandContext) => {
    // Accept "id server", "id (server)", "id,server". Anything else = usage.
    const target = parseMlbbTarget(ctx.text)
    if (!target) {
      const p = ctx.prefix
      return ctx.reply(
        [
          '🎮 *MLBB Stalker*',
          'Kasih ID dan server akun, contoh:',
          `• ${p}mlbb 8961254 2201`,
          `• ${p}mlbb 8961254 (2201)`,
        ].join('\n'),
      )
    }

    // Live game-protocol session behind the API; can take a few seconds.
    await ctx.react('⏳')
    try {
      const result = await fetchMlbb(target)
      await ctx.reply(formatMlbb(result))
    } catch (err) {
      logger.warn('mlbb stalk failed:', (err as Error).message)
      await ctx.reply(`❌ MLBB stalk gagal: ${(err as Error).message}`)
    }
  },
} satisfies Command
