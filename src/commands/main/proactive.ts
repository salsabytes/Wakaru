import { getProactiveState, setProactiveEnabled, runProactiveTick, refreshProactiveFacts } from '../../lib/ai/aiProactive.ts'
import { getSock } from '../../socket.ts'

const jidFromArg = (raw: string): string => {
  const t = String(raw || '').trim()
  if (!t) return ''
  const direct = t.match(/([0-9a-zA-Z._-]+@s\.whatsapp\.net)/i)
  if (direct?.[1]) return direct[1].toLowerCase()
  const digits = t.replace(/[^0-9]/g, '')
  if (digits.length >= 8) return `${digits}@s.whatsapp.net`
  return ''
}

export default {
  name: 'proactive',
  desc: 'Kontrol proactive ping (on/off/status/test)',
  aliases: ['pingme', 'autoping'],
  run: async (ctx) => {
    // Small control surface for testing/ops.
    const parts = String(ctx.text || '').trim().split(/\s+/).filter(Boolean)
    const sub = (parts[0] || 'status').toLowerCase()
    const target = ctx.quoted?.sender
      ? String(ctx.quoted.sender)
      : jidFromArg(parts[1] || '') || ctx.sender

    if ((sub === 'test' || sub === 'dryrun' || sub === 'run') && !ctx.isOwner) {
      return ctx.reply('❌ Test proactive cuma buat owner.')
    }
    if (jidFromArg(parts[1] || '') && !ctx.isOwner && target !== ctx.sender) {
      return ctx.reply('❌ Nggak bisa ubah status proactive user lain.')
    }

    if (sub === 'on' || sub === 'off') {
      const enabled = sub === 'on'
      const st = setProactiveEnabled(target, enabled)
      if (enabled) refreshProactiveFacts(target)
      return ctx.reply(`✅ Proactive untuk ${target}: ${st.enabled ? 'ON' : 'OFF'}`)
    }

    if (sub === 'test' || sub === 'dryrun' || sub === 'run') {
      const dryRun = sub !== 'run'
      const sock = getSock()
      if (!sock) return ctx.reply('❌ Socket belum siap.')
      const res = await runProactiveTick(sock, { forceJid: target, dryRun })
      const r = res.results[0]
      const lines = [
        `Proactive ${dryRun ? 'dry-run' : 'test'}: ${target}`,
        `checked=${res.checked} sent=${res.sent} skipped=${res.skipped}`,
        `status=${r?.status || '-'}`,
        `reason=${r?.reason || '-'}`,
      ]
      if (r?.message) lines.push(`message=${r.message}`)
      return ctx.reply(lines.join('\n'))
    }

    const st = getProactiveState(target)
    const facts = st.facts.length ? st.facts.map((f, i) => `${i + 1}. ${f}`).join('\n') : '-'
    return ctx.reply([
      `Proactive status: ${target}`,
      `enabled: ${st.enabled ? 'ON' : 'OFF'}`,
      `lastUserMsgAt: ${st.lastUserMsgAt ? new Date(st.lastUserMsgAt).toLocaleString('id-ID') : '-'}`,
      `lastBotProactiveAt: ${st.lastBotProactiveAt ? new Date(st.lastBotProactiveAt).toLocaleString('id-ID') : '-'}`,
      `unrepliedProactiveCount: ${st.unrepliedProactiveCount}`,
      `cooldownUntil: ${st.cooldownUntil ? new Date(st.cooldownUntil).toLocaleString('id-ID') : '-'}`,
      `dayCount: ${st.proactiveCountDay} (${st.proactiveDayKey || '-'})`,
      `facts:\n${facts}`,
      '',
      'Usage: .proactive on|off|status|dryrun|run',
    ].join('\n'))
  },
} satisfies Command
