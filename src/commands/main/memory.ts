import { clearLongTermMemory, formatMemoryStats } from '../../lib/ai/aiLongMemory.ts'
import { clearRelationship, formatRelationshipDebug } from '../../lib/ai/aiRelationship.ts'

const jidFromArg = (raw: string): string => {
  const t = String(raw || '').trim()
  if (!t) return ''
  // @mention-like number or full jid
  const direct = t.match(/([0-9a-zA-Z._-]+@(?:s\.whatsapp\.net|lid|g\.us))/i)
  if (direct?.[1]) return direct[1].toLowerCase()
  const digits = t.replace(/[^0-9]/g, '')
  if (digits.length >= 8) return `${digits}@s.whatsapp.net`
  return ''
}

export default {
  name: 'memory',
  desc: 'Debug long-term memory (summary + facts) untuk JID',
  aliases: ['mem', 'ltm'],
  ownerOnly: true,
  run: async (ctx) => {
    // Owner debug view: show/clear long-term memory for a JID.
    const arg = String(ctx.text || '').trim()
    const parts = arg.split(/\s+/).filter(Boolean)
    const sub = (parts[0] || '').toLowerCase()

    const target =
      ctx.quoted?.sender
        ? String(ctx.quoted.sender)
        : jidFromArg(parts.find((p) => p.toLowerCase() !== 'clear') || '') || ctx.sender

    if (sub === 'clear') {
      clearLongTermMemory(target)
      clearRelationship(target)
      await ctx.reply(`🧠 Long-term memory + relationship dibersihkan untuk:\n${target}`)
      return
    }

    const report = formatMemoryStats(target)
    const rel = formatRelationshipDebug(target)
    await ctx.reply(report + '\n\n' + rel)
  },
} satisfies Command
