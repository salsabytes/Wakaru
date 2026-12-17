import type { WAMessage } from 'baileys'
import { getContentType, normalizeMessageContent } from 'baileys'
import { readJson, register, saveJson } from '../disk.ts'

// Per-user memory + compaction.
// Key: `${chat}:${sender}` (same as AI history).

const SUMMARY_MAX = 600
const FACTS_MAX = 10
const FACT_MAX = 160
const TEXT_MAX = 220
const LIST_MAX = 6

export const MEMORY_MAX_KEYS = 2000
// Active task/handoff fields decay; durable details/summary remain.
export const ACTIVE_HANDOFF_TTL_MS = 45 * 60 * 1000

type Mem = {
  // Compaction (structured handoff).
  objective: string
  details: string[]      // durable facts/preferences
  workState: string
  completed: string[]
  active: string
  blocked: string
  nextMove: string
  relevantFiles: string[]
  // Legacy aliases kept for compat.
  summary: string
  facts: string[]
  updatedAt: number
}

const mem = new Map<string, Mem>()

const trim = (s: string, max: number): string => {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length > max ? t.slice(0, max - 1).trimEnd() + '.' : t
}

const normFact = (s: string): string => trim(s.replace(/^[-*\d.\s]+/, ''), FACT_MAX)
const normList = (v: unknown, max = LIST_MAX): string[] =>
  Array.isArray(v) ? v.map((x) => trim(String(x).replace(/^[-*\d.\s]+/, ''), TEXT_MAX)).filter(Boolean).slice(-max) : []

const empty = (updatedAt = 0): Mem => ({
  objective: '',
  details: [],
  workState: '',
  completed: [],
  active: '',
  blocked: '',
  nextMove: '',
  relevantFiles: [],
  summary: '',
  facts: [],
  updatedAt,
})

const normalize = (v: any): Mem => {
  const m = empty(Number(v?.updatedAt) || Date.now())
  if (!v || typeof v !== 'object') return m
  const details = normList(v.details ?? v.facts, FACTS_MAX)
  const summary = trim(typeof v.summary === 'string' ? v.summary : '', SUMMARY_MAX)
  m.objective = trim(v.objective || '', TEXT_MAX)
  m.details = details
  m.workState = trim(v.workState || '', TEXT_MAX)
  m.completed = normList(v.completed)
  m.active = trim(v.active || '', TEXT_MAX)
  m.blocked = trim(v.blocked || '', TEXT_MAX)
  m.nextMove = trim(v.nextMove || '', TEXT_MAX)
  m.relevantFiles = normList(v.relevantFiles, 8)
  // Legacy views.
  m.facts = details
  m.summary = summary || m.objective || m.workState
  return m
}

const pruneOldest = (): void => {
  while (mem.size > MEMORY_MAX_KEYS) {
    let oldestKey: string | undefined
    let oldestAt = Infinity
    for (const [k, v] of mem) {
      if (v.updatedAt < oldestAt) {
        oldestAt = v.updatedAt
        oldestKey = k
      }
    }
    if (!oldestKey) return
    mem.delete(oldestKey)
  }
}

const store = (key: string, m: Mem): void => {
  m.updatedAt = Date.now()
  m.facts = m.details
  m.summary = trim(m.summary || m.objective || m.workState, SUMMARY_MAX)
  mem.set(key, m)
  pruneOldest()
  saveJson('ai-memory.json')
}

const load = (): void => {
  const raw = readJson<Record<string, any>>('ai-memory.json', {})
  for (const [k, v] of Object.entries(raw)) mem.set(k, normalize(v))
  pruneOldest()
}

load()
register('ai-memory.json', () => Object.fromEntries(mem.entries()))

const decayHandoff = (m: Mem, now = Date.now()): Mem => {
  if (!m.updatedAt) return m
  if (now - m.updatedAt <= ACTIVE_HANDOFF_TTL_MS) return m
  // Keep durable details/summary/facts; drop stale active-task handoff.
  if (!m.objective && !m.workState && !m.completed.length && !m.active && !m.blocked && !m.nextMove && !m.relevantFiles.length) return m
  return { ...m, objective: '', workState: '', completed: [], active: '', blocked: '', nextMove: '', relevantFiles: [] }
}

// Decayed view: stale active-task handoff is hidden, durable details remain.
export const getMemory = (key: string): Mem => decayHandoff(mem.get(key) ?? empty())

export function addFacts(key: string, facts: string[]): void {
  const cur = { ...getMemory(key), details: [...getMemory(key).details] }
  const set = new Set(cur.details.map((f) => f.toLowerCase()))
  for (const f of facts.map(normFact).filter(Boolean)) {
    const k = f.toLowerCase()
    if (set.has(k)) continue
    set.add(k)
    cur.details.push(f)
  }
  cur.details = cur.details.slice(-FACTS_MAX)
  store(key, cur)
}

export function setSummary(key: string, summary: string): void {
  const cur = { ...getMemory(key) }
  cur.summary = trim(summary, SUMMARY_MAX)
  // Keep objective in sync when there is no structured objective yet.
  if (!cur.objective) cur.objective = trim(summary, TEXT_MAX)
  store(key, cur)
}

export function clearMemory(key: string): void {
  mem.delete(key)
  saveJson('ai-memory.json')
}

export function clearHandoff(key: string): void {
  const cur = mem.get(key)
  if (!cur) return
  // Keep durable facts/preferences; clear active topic/handoff.
  cur.objective = ''
  cur.workState = ''
  cur.completed = []
  cur.active = ''
  cur.blocked = ''
  cur.nextMove = ''
  cur.relevantFiles = []
  cur.summary = ''
  cur.updatedAt = Date.now()
  mem.set(key, cur)
  saveJson('ai-memory.json')
}

// Compact, structured handoff for the system prompt.
export function formatMemory(key: string): string {
  const m = getMemory(key)
  const has = m.objective || m.details.length || m.workState || m.completed.length || m.active || m.blocked || m.nextMove || m.relevantFiles.length || m.summary
  if (!has) return ''
  const lines: string[] = ['[compaction]']
  const push = (label: string, value: string) => { if (value) lines.push(`${label}: ${value}`) }
  const pushList = (label: string, items: string[]) => {
    if (!items.length) return
    lines.push(`${label}:`)
    for (const it of items.slice(-6)) lines.push(`- ${it}`)
  }
  push('objective', m.objective || m.summary)
  pushList('important details', m.details)
  push('work state', m.workState)
  pushList('completed', m.completed)
  push('active', m.active)
  push('blocked', m.blocked)
  push('next move', m.nextMove)
  pushList('relevant files', m.relevantFiles)
  return lines.join('\n')
}

// Natural language remember/forget/reset.
export function handleMemoryIntent(key: string, text: string): 'remembered' | 'forgot' | 'reset' | null {
  const t = String(text || '').trim()
  if (!t) return null

  if (/\b(reset|clear)\s+(konteks|context|chat|obrolan|percakapan|topik|sesi)\b|\b(lupa(?:kan)?|hapus|reset|bersih(?:kan)?)\s+(konteks|context|obrolan|percakapan|topik|sesi)(\s+ini)?\b|\b(topik|obrolan)\s+baru\b|\bganti\s+topik\b|\bmulai\s+ulang(\s+obrolan)?\b|\bnew\s+(topic|chat|session)\b|\bfresh\s+start\b/i.test(t)) {
    return 'reset'
  }

  if (/\b(lupa(?:kan)?\s+(semua\s+)?(ingatan|memori)|hapus\s+(semua\s+)?(ingatan|memori)|clear\s+(my\s+)?memory|forget\s+(everything|all|my\s+memory))\b/i.test(t)) {
    clearMemory(key)
    return 'forgot'
  }

  const m = t.match(/^(?:tolong\s+)?(?:ingat(?:kan)?(?:\s+(?:ya|dong))?(?:\s+bahwa)?|remember(?:\s+that)?)\s*[:,-]?\s+(.+)$/i)
  if (m?.[1]) {
    const fact = normFact(m[1])
    if (fact) {
      addFacts(key, [fact])
      return 'remembered'
    }
  }
  return null
}

// --- Helpers for richer chat context (used by prompt) ---
const clip = (s: string, n: number): string => {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n - 1).trimEnd() + '.' : t
}

const msgBody = (msg: WAMessage): [string, any] => {
  const message = normalizeMessageContent(msg.message as any)
  const mtype = getContentType(message) ?? ''
  return [mtype, (message as any)?.[mtype] ?? {}]
}

const typeLabel = (mtype: string): string => {
  const map: Record<string, string> = {
    imageMessage: 'image', videoMessage: 'video', audioMessage: 'audio', stickerMessage: 'sticker',
    documentMessage: 'document', contactMessage: 'contact', contactsArrayMessage: 'contacts',
    locationMessage: 'location', liveLocationMessage: 'live location', pollCreationMessage: 'poll',
  }
  return map[mtype] || (mtype ? mtype.replace(/Message$/, '') : 'message')
}

// Short, text-only description of a stored message for AI context.
export function describeMessage(msg: WAMessage, max = 180): string {
  const [mtype, c] = msgBody(msg)
  const text = clip(String(c?.text || c?.caption || msg.message?.conversation || ''), max)
  if (!mtype || mtype === 'conversation' || mtype === 'extendedTextMessage') return text
  const label = typeLabel(mtype)
  const name = typeof c?.fileName === 'string' ? `: ${c.fileName}` : ''
  if (text) return `[${label}${name}] ${text}`
  return `[${label}${name}]`
}

import type { ChatMsg } from './llm.ts'

// Async compaction refresh (best-effort, throttled, per-key).
const refreshingKeys = new Set<string>()
const lastRefreshAt = new Map<string, number>()
const REFRESH_EVERY_MS = 3 * 60 * 1000
const REFRESH_TTL_MS = 30 * 60 * 1000

const pruneRefresh = (now: number): void => {
  for (const [k, at] of lastRefreshAt) if (now - at > REFRESH_TTL_MS) lastRefreshAt.delete(k)
  for (const k of refreshingKeys) if (!lastRefreshAt.has(k)) refreshingKeys.delete(k)
}

const tryParse = (text: string): any => {
  const raw = String(text || '').trim()
  if (!raw) return null
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const m = (fenced?.[1] || raw).match(/\{[\s\S]*\}/)
  if (!m) return null
  try { return JSON.parse(m[0]) } catch { return null }
}

const mergeList = (prev: string[], next: unknown, max: number): string[] => {
  const out = [...prev]
  const seen = new Set(out.map((x) => x.toLowerCase()))
  for (const item of normList(next, max)) {
    const k = item.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    out.push(item)
  }
  return out.slice(-max)
}

const pickStr = (v: unknown, max: number): string => (typeof v === 'string' && v.trim() ? trim(v, max) : '')

export function scheduleDropSummary(
  key: string,
  dropped: ChatMsg[],
  ask: (msgs: ChatMsg[]) => Promise<string | { text: string }>,
): void {
  if (!dropped.length) return
  const now = Date.now()
  pruneRefresh(now)
  const dropKey = `drop:${key}`
  if (refreshingKeys.has(dropKey)) return
  refreshingKeys.add(dropKey)
  void (async () => {
    try {
      const cur = getMemory(key)
      const text = dropped
        .map((m) => `${m.role}: ${String(m.content || '').replace(/\s+/g, ' ').trim().slice(0, 260)}`)
        .filter(Boolean)
        .slice(-12)
        .join('\n')
      if (!text) return
      const out = await ask([
        { role: 'system', content: 'Summarize dropped chat context for future turns. Return ONLY JSON: {"summary":"","important_details":[],"relevant_files":[]}. Factual, short, no secrets. Max 4 details/files, <= 160 chars each.' },
        { role: 'user', content: `previous_summary: ${JSON.stringify({ summary: cur.summary, important_details: cur.details, relevant_files: cur.relevantFiles })}\n\ndropped_context:\n${text}` },
      ])
      const data = tryParse(typeof out === 'string' ? out : out?.text || '')
      if (!data || typeof data !== 'object') return
      const next = { ...cur, details: [...cur.details], relevantFiles: [...cur.relevantFiles] }
      const summary = pickStr((data as any).summary, SUMMARY_MAX)
      if (summary) next.summary = trim([cur.summary, summary].filter(Boolean).join(' | ').slice(-SUMMARY_MAX), SUMMARY_MAX)
      if (Array.isArray((data as any).important_details)) next.details = mergeList(next.details, (data as any).important_details, FACTS_MAX)
      if (Array.isArray((data as any).relevant_files)) next.relevantFiles = mergeList(next.relevantFiles, (data as any).relevant_files, 8)
      if (!next.objective) next.objective = trim(next.summary, TEXT_MAX)
      store(key, next)
    } catch {
      // best-effort
    } finally {
      refreshingKeys.delete(dropKey)
    }
  })()
}

export function scheduleMemoryRefresh(
  key: string,
  history: ChatMsg[],
  ask: (msgs: ChatMsg[]) => Promise<string | { text: string }>,
): void {
  const now = Date.now()
  pruneRefresh(now)
  const last = lastRefreshAt.get(key) || 0
  if (refreshingKeys.has(key) || now - last < REFRESH_EVERY_MS || history.length < 6) return
  refreshingKeys.add(key)
  lastRefreshAt.set(key, now)
  if (lastRefreshAt.size > MEMORY_MAX_KEYS) {
    for (const k of [...lastRefreshAt.keys()].slice(0, lastRefreshAt.size - MEMORY_MAX_KEYS)) lastRefreshAt.delete(k)
  }

  void (async () => {
    try {
      const cur = getMemory(key)
      const recent = history.slice(-16).map((m) => `${m.role}: ${String(m.content || '').slice(0, 500)}`).join('\n')
      const prompt: ChatMsg[] = [
        {
          role: 'system',
          content: [
            'Build a compact handoff summary for the next AI turn. Return ONLY JSON with this shape:',
            '{"objective":"","important_details":[],"work_state":"","completed":[],"active":"","blocked":"","next_move":"","relevant_files":[]}',
            'Rules: factual, short, no secrets, no guessing. Prefer durable facts and current task state. Max 6 items per list, each <= 180 chars.',
            'Never store temporary context limitations as blocked (e.g. group description/members not visible) - those are fetched fresh every turn.',
            'Update the previous compaction using the recent chat. Keep still-relevant items.',
          ].join(' '),
        },
        {
          role: 'user',
          content: [
            `previous_compaction: ${JSON.stringify({
              objective: cur.objective || cur.summary,
              important_details: cur.details,
              work_state: cur.workState,
              completed: cur.completed,
              active: cur.active,
              blocked: cur.blocked,
              next_move: cur.nextMove,
              relevant_files: cur.relevantFiles,
            })}`,
            'recent_chat:',
            recent,
          ].join('\n\n'),
        },
      ]
      const out = await ask(prompt)
      const text = typeof out === 'string' ? out : out?.text || ''
      const data = tryParse(text)
      if (!data || typeof data !== 'object') return

      const next = { ...cur, details: [...cur.details], completed: [...cur.completed], relevantFiles: [...cur.relevantFiles] }
      next.objective = pickStr(data.objective, TEXT_MAX) || next.objective
      next.workState = pickStr(data.work_state ?? data.workState, TEXT_MAX) || next.workState
      next.active = pickStr(data.active, TEXT_MAX) || next.active
      next.blocked = pickStr(data.blocked, TEXT_MAX) || next.blocked
      next.nextMove = pickStr(data.next_move ?? data.nextMove, TEXT_MAX) || next.nextMove
      if (Array.isArray(data.important_details ?? data.details)) next.details = mergeList(next.details, data.important_details ?? data.details, FACTS_MAX)
      if (Array.isArray(data.completed)) next.completed = normList(data.completed, 6)
      if (Array.isArray(data.relevant_files ?? data.relevantFiles)) next.relevantFiles = mergeList(next.relevantFiles, data.relevant_files ?? data.relevantFiles, 8)
      // Keep legacy summary aligned.
      next.summary = trim(next.objective || next.workState || cur.summary, SUMMARY_MAX)
      store(key, next)
    } catch {
      // best-effort; keep existing memory
    } finally {
      refreshingKeys.delete(key)
    }
  })()
}
