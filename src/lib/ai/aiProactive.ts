import { getDb, normJid, nowMs, clipText, getFacts } from './aiLongMemory.ts'
import { getRelationship } from './aiRelationship.ts'
import { askLLM } from './llm.ts'
import { logger } from '../logger.ts'
import { cfg } from '../config.ts'

export interface ProactiveState {
  jid: string
  enabled: boolean
  lastUserMsgAt: number | null
  lastBotProactiveAt: number | null
  unrepliedProactiveCount: number
  cooldownUntil: number | null
  proactiveCountDay: number
  proactiveDayKey: string | null
  facts: string[]
  updatedAt: number
}

export interface ProactiveDecision {
  shouldSend: boolean
  message: string
  reason?: string
}

// Small guardrails so proactive feels friendly, not spammy.
const MAX_FACTS = 5
const MAX_PER_DAY = Number(process.env.WAKARU_PROACTIVE_MAX_PER_DAY || cfg('proactiveMaxPerDay', '2')) || 2
const CHECK_INTERVAL_MS = 30 * 60 * 1000
const MIN_SINCE_USER_MS = 6 * 60 * 60 * 1000 // don't poke too soon
const BASE_BACKOFF_MS = 12 * 60 * 60 * 1000

function dayKeyLocal(ts = Date.now()): string {
  // WIB (UTC+7) for quiet-hours/day counting by default
  const offsetMs = 7 * 60 * 60 * 1000
  const d = new Date(ts + offsetMs)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
}

function hourMinuteWib(ts = Date.now()): { hh: number; mm: number } {
  const offsetMs = 7 * 60 * 60 * 1000
  const d = new Date(ts + offsetMs)
  return { hh: d.getUTCHours(), mm: d.getUTCMinutes() }
}

function parseHm(s: string, fallback: string): { hh: number; mm: number } {
  const m = String(s || fallback).trim().match(/^(\d{1,2}):(\d{2})$/)
  if (!m) return parseHm(fallback, fallback)
  const hh = Math.max(0, Math.min(23, Number(m[1])))
  const mm = Math.max(0, Math.min(59, Number(m[2])))
  return { hh, mm }
}

function isQuietHours(ts = Date.now()): boolean {
  const start = parseHm(String(process.env.WAKARU_PROACTIVE_QUIET_START || cfg('proactiveQuietStart', '23:00')), '23:00')
  const end = parseHm(String(process.env.WAKARU_PROACTIVE_QUIET_END || cfg('proactiveQuietEnd', '06:30')), '06:30')
  const now = hourMinuteWib(ts)
  const n = now.hh * 60 + now.mm
  const a = start.hh * 60 + start.mm
  const b = end.hh * 60 + end.mm
  if (a === b) return false
  return a < b ? (n >= a && n < b) : (n >= a || n < b) // crosses midnight
}

function safeJsonArray(s: string | null | undefined): string[] {
  if (!s) return []
  try {
    const v = JSON.parse(s)
    if (!Array.isArray(v)) return []
    return v.map((x) => clipText(String(x || ''), 120)).filter(Boolean).slice(0, MAX_FACTS)
  } catch {
    return []
  }
}

function rowToState(row: any): ProactiveState {
  return {
    jid: String(row.jid),
    enabled: Number(row.enabled || 0) === 1,
    lastUserMsgAt: row.last_user_msg_at == null ? null : Number(row.last_user_msg_at),
    lastBotProactiveAt: row.last_bot_proactive_at == null ? null : Number(row.last_bot_proactive_at),
    unrepliedProactiveCount: Math.max(0, Number(row.unreplied_proactive_count || 0)),
    cooldownUntil: row.cooldown_until == null ? null : Number(row.cooldown_until),
    proactiveCountDay: Math.max(0, Number(row.proactive_count_day || 0)),
    proactiveDayKey: row.proactive_day_key ? String(row.proactive_day_key) : null,
    facts: safeJsonArray(row.facts_json),
    updatedAt: Number(row.updated_at || 0),
  }
}

export function getProactiveState(jidRaw: string): ProactiveState {
  const jid = normJid(jidRaw)
  const fallback: ProactiveState = {
    jid, enabled: false, lastUserMsgAt: null, lastBotProactiveAt: null,
    unrepliedProactiveCount: 0, cooldownUntil: null, proactiveCountDay: 0,
    proactiveDayKey: null, facts: [], updatedAt: 0,
  }
  if (!jid) return fallback
  try {
    const d = getDb()
    const row = d.prepare('SELECT * FROM user_proactive_state WHERE jid = ?').get(jid) as any
    if (!row) return fallback
    return rowToState(row)
  } catch (err) {
    logger.warn('proactive: get state failed', (err as Error)?.message ?? err)
    return fallback
  }
}

export function ensureProactiveState(jidRaw: string): ProactiveState {
  const jid = normJid(jidRaw)
  if (!jid) return getProactiveState(jidRaw)
  try {
    const d = getDb()
    const now = nowMs()
    d.prepare(`
      INSERT INTO user_proactive_state (jid, enabled, facts_json, updated_at)
      VALUES (?, 0, '[]', ?)
      ON CONFLICT(jid) DO NOTHING
    `).run(jid, now)
  } catch (err) {
    logger.warn('proactive: ensure failed', (err as Error)?.message ?? err)
  }
  return getProactiveState(jid)
}

export function setProactiveEnabled(jidRaw: string, enabled: boolean): ProactiveState {
  const jid = normJid(jidRaw)
  ensureProactiveState(jid)
  try {
    const d = getDb()
    d.prepare('UPDATE user_proactive_state SET enabled = ?, updated_at = ? WHERE jid = ?')
      .run(enabled ? 1 : 0, nowMs(), jid)
  } catch (err) {
    logger.warn('proactive: set enabled failed', (err as Error)?.message ?? err)
  }
  return getProactiveState(jid)
}

// User came back: reset the "left on read" counter.
export function markUserProactiveActivity(jidRaw: string, at = nowMs()): void {
  const jid = normJid(jidRaw)
  if (!jid) return
  try {
    ensureProactiveState(jid)
    // User replied/chatted: reset unreplied counter and cooldown.
    const d = getDb()
    d.prepare(`
      UPDATE user_proactive_state
      SET last_user_msg_at = ?, unreplied_proactive_count = 0, cooldown_until = NULL, updated_at = ?
      WHERE jid = ?
    `).run(at, at, jid)
  } catch (err) {
    logger.warn('proactive: mark user activity failed', (err as Error)?.message ?? err)
  }
}

function mergeFacts(existing: string[], fromMemory: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const f of [...fromMemory, ...existing]) {
    const t = clipText(String(f || ''), 120)
    const k = t.toLowerCase()
    if (!t || seen.has(k)) continue
    seen.add(k)
    out.push(t)
    if (out.length >= MAX_FACTS) break
  }
  return out
}

export function refreshProactiveFacts(jidRaw: string): string[] {
  const jid = normJid(jidRaw)
  if (!jid) return []
  try {
    ensureProactiveState(jid)
    const memFacts = getFacts(jid, 8).map((f) => f.fact)
    const st = getProactiveState(jid)
    const merged = mergeFacts(st.facts, memFacts)
    const d = getDb()
    d.prepare('UPDATE user_proactive_state SET facts_json = ?, updated_at = ? WHERE jid = ?')
      .run(JSON.stringify(merged), nowMs(), jid)
    return merged
  } catch (err) {
    logger.warn('proactive: refresh facts failed', (err as Error)?.message ?? err)
    return []
  }
}

// Quick safety gates before we even ask the model.
export function canSendProactive(jidRaw: string, at = nowMs()): { ok: boolean; reason: string } {
  const jid = normJid(jidRaw)
  const st = getProactiveState(jid)
  if (!jid) return { ok: false, reason: 'empty jid' }
  if (!st.enabled) return { ok: false, reason: 'disabled' }
  if (!jid.endsWith('@s.whatsapp.net')) return { ok: false, reason: 'not user jid' }
  if (isQuietHours(at)) return { ok: false, reason: 'quiet hours' }
  if (st.cooldownUntil && at < st.cooldownUntil) return { ok: false, reason: 'cooldown' }
  if (st.lastUserMsgAt && at - st.lastUserMsgAt < MIN_SINCE_USER_MS) return { ok: false, reason: 'user recently active' }
  if (st.lastBotProactiveAt && at - st.lastBotProactiveAt < MIN_SINCE_USER_MS) return { ok: false, reason: 'proactive sent recently' }
  const dk = dayKeyLocal(at)
  const countDay = st.proactiveDayKey === dk ? st.proactiveCountDay : 0
  if (countDay >= MAX_PER_DAY) return { ok: false, reason: 'daily limit' }
  if (st.unrepliedProactiveCount >= 2) return { ok: false, reason: 'paused until user replies' }
  return { ok: true, reason: 'ok' }
}

// Let the model decide if a ping makes sense right now.
export async function buildProactiveDecision(jidRaw: string, at = nowMs()): Promise<ProactiveDecision> {
  const jid = normJid(jidRaw)
  const rel = getRelationship(jid)
  const st = getProactiveState(jid)
  const facts = st.facts.length ? st.facts : refreshProactiveFacts(jid)
  const hoursSince = st.lastUserMsgAt ? Math.max(0, (at - st.lastUserMsgAt) / 3600000) : null
  const local = hourMinuteWib(at)
  const localTime = `${String(local.hh).padStart(2, '0')}:${String(local.mm).padStart(2, '0')} WIB`
  const fact = facts.length ? facts[Math.floor(Math.random() * facts.length)] : ''

  const system = [
    'Kamu adalah Wakaru. Tugasmu memutuskan apakah bot boleh memulai chat duluan (proactive) ke user.',
    'Balas JSON valid saja: {"shouldSend":boolean,"message":"...","reason":"..."}',
    'Aturan pesan:',
    '- 1-2 kalimat, natural, Indonesia santai, tidak cringe, tidak spammy.',
    '- Jangan salesy, jangan terlalu panjang, jangan mengemis balasan.',
    '- Hormati mood/relationship. Kalau level 1 jangan posesif. Kalau ngambek/cemburu boleh sedikit pout halus tapi aman.',
    '- Kalau konteks kurang pas, shouldSend=false.',
  ].join('\n')

  const user = [
    `jid: ${jid}`,
    `level: ${rel.level}`,
    `mood: ${rel.mood}`,
    `hoursSinceLastUserChat: ${hoursSince == null ? 'unknown' : hoursSince.toFixed(1)}`,
    `localTime: ${localTime}`,
    `unrepliedProactiveCount: ${st.unrepliedProactiveCount}`,
    `fact: ${fact || '-'}`,
    'Buat keputusan. Jika shouldSend=true, message harus relevan dengan konteks/mood/fact (jika ada).',
  ].join('\n')

  try {
    const res = await askLLM([
      { role: 'system', content: system },
      { role: 'user', content: user },
    ], [], undefined, AbortSignal.timeout(15_000))
    const raw = String(res?.text || '').trim().replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```$/i, '').trim()
    const obj = JSON.parse(raw)
    const shouldSend = !!obj?.shouldSend
    const message = clipText(String(obj?.message || ''), 280)
    if (!shouldSend) return { shouldSend: false, message: '', reason: clipText(String(obj?.reason || ''), 120) }
    if (!message) return { shouldSend: false, message: '', reason: 'empty message' }
    return { shouldSend: true, message, reason: clipText(String(obj?.reason || ''), 120) }
  } catch (err) {
    logger.warn('proactive: decision failed', (err as Error)?.message ?? err)
    return { shouldSend: false, message: '', reason: 'decision error' }
  }
}

// Save send time + backoff so we don't double-ping.
export function recordProactiveSent(jidRaw: string, at = nowMs()): void {
  const jid = normJid(jidRaw)
  if (!jid) return
  try {
    ensureProactiveState(jid)
    const st = getProactiveState(jid)
    const dk = dayKeyLocal(at)
    const dayCount = (st.proactiveDayKey === dk ? st.proactiveCountDay : 0) + 1
    const unreplied = st.unrepliedProactiveCount + 1
    // Exponential backoff after each unreplied proactive ping.
    const backoffMs = Math.min(7 * 24 * 3600000, BASE_BACKOFF_MS * Math.pow(2, Math.max(0, unreplied - 1)))
    const cooldownUntil = at + backoffMs
    const d = getDb()
    d.prepare(`
      UPDATE user_proactive_state
      SET last_bot_proactive_at = ?, unreplied_proactive_count = ?, cooldown_until = ?,
          proactive_count_day = ?, proactive_day_key = ?, updated_at = ?
      WHERE jid = ?
    `).run(at, unreplied, cooldownUntil, dayCount, dk, at, jid)
  } catch (err) {
    logger.warn('proactive: record sent failed', (err as Error)?.message ?? err)
  }
}

export function listEnabledProactiveJids(limit = 50): string[] {
  try {
    const d = getDb()
    const rows = d.prepare('SELECT jid FROM user_proactive_state WHERE enabled = 1 ORDER BY updated_at DESC LIMIT ?').all(Math.max(1, limit)) as any[]
    return rows.map((r) => String(r.jid)).filter(Boolean)
  } catch (err) {
    logger.warn('proactive: list enabled failed', (err as Error)?.message ?? err)
    return []
  }
}

export async function runProactiveTick(sock: any, opts?: { forceJid?: string; dryRun?: boolean }): Promise<{ checked: number; sent: number; skipped: number; results: Array<{ jid: string; status: string; reason?: string; message?: string }> }> {
  const at = nowMs()
  const jids = opts?.forceJid ? [normJid(opts.forceJid)] : listEnabledProactiveJids(100)
  const out = { checked: 0, sent: 0, skipped: 0, results: [] as Array<{ jid: string; status: string; reason?: string; message?: string }> }
  for (const jid of jids) {
    if (!jid) continue
    out.checked++
    const gate = canSendProactive(jid, at)
    if (!gate.ok && !opts?.forceJid) { // forceJid allows manual test bypass except hard safety
      out.skipped++; out.results.push({ jid, status: 'skipped', reason: gate.reason }); continue
    }
    if (opts?.forceJid && !getProactiveState(jid).enabled) {
      out.skipped++; out.results.push({ jid, status: 'skipped', reason: 'disabled' }); continue
    }
    // For forced test, still respect quiet hours? allow owner dry-run to see decision.
    refreshProactiveFacts(jid)
    const decision = await buildProactiveDecision(jid, at)
    if (!decision.shouldSend) {
      out.skipped++; out.results.push({ jid, status: 'no-send', reason: decision.reason || 'model said no' }); continue
    }

    if (opts?.dryRun) {
      out.skipped++; out.results.push({ jid, status: 'dry-run', reason: decision.reason, message: decision.message }); continue
    }

    // Jitter to avoid bursty pattern.
    const jitter = 1500 + Math.floor(Math.random() * 4500)
    await new Promise((r) => setTimeout(r, jitter))
    try {
      await sock.sendMessage(jid, { text: decision.message })
      recordProactiveSent(jid, nowMs())
      out.sent++; out.results.push({ jid, status: 'sent', reason: decision.reason, message: decision.message })
    } catch (err) {
      out.skipped++; out.results.push({ jid, status: 'send-error', reason: (err as Error)?.message ?? String(err) })
      logger.warn('proactive: send failed', jid, (err as Error)?.message ?? err)
    }
  }
  return out
}

let proactiveTimer: NodeJS.Timeout | null = null
let proactiveRunning = false

export function startProactiveLoop(getSock: () => any): void {
  if (proactiveTimer) return
  // Guard: do not fire immediately on startup.
  const firstDelay = 5 * 60 * 1000 + Math.floor(Math.random() * 5 * 60 * 1000)
  setTimeout(() => {
    void tick(getSock)
    proactiveTimer = setInterval(() => { void tick(getSock) }, CHECK_INTERVAL_MS)
  }, firstDelay).unref?.()
}

async function tick(getSock: () => any): Promise<void> {
  if (proactiveRunning) return
  proactiveRunning = true
  try {
    const sock = getSock()
    if (!sock) return
    await runProactiveTick(sock)
  } catch (err) {
    logger.warn('proactive: loop error', (err as Error)?.message ?? err)
  } finally {
    proactiveRunning = false
  }
}
