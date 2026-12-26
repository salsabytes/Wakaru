import NodeCache from '@cacheable/node-cache'
import type { AiFileInput, ChatMsg } from './llm.ts'
import { readJson, register, saveJson } from '../disk.ts'
import { mergeMood, normalizeMoodState, type AiMoodInput, type AiMoodState } from './aiMood.ts'

const HISTORY_MAX = 40 // keep last N messages (20 user+assistant pairs)
const HISTORY_TEXT_MAX = 24000 // rough text budget to avoid huge prompts
const HISTORY_TOKEN_MAX = 6000 // rough token estimate (chars/4)
const HISTORY_KEEP_RECENT = 10 // keep recent turns intact for natural follow-ups
const CODE_FENCE_RE = /```[^\n]*\n([\s\S]*?)```/g
export const FILE_MEMORY_MAX = 4 // max files remembered across history/pending
const SESSION_TTL = 6 * 60 * 60 * 1000 // 6h session TTL (also persisted)
const PENDING_TTL = 30 * 60 * 1000 // media kept for a later .ai question
const PENDING_MAX_KEYS = 500
export const FILE_MEMORY_MAX_BYTES = 24 * 1024 * 1024 // in-memory media budget per session

type HistorySession = { msgs: ChatMsg[]; mood?: AiMoodState }

const history = new NodeCache({ stdTTL: 6 * 60 * 60, checkperiod: 600, maxKeys: 2000 }) as {
  get(k: string): HistorySession | undefined
  set(k: string, v: HistorySession): boolean
  has(k: string): boolean
  keys(): string[]
}

const touched = new Map<string, number>()
// Media waiting for the next .ai prompt; memory only, bounded by TTL and caps.
type PendingFiles = { files: AiFileInput[]; at: number }
const pending = new Map<string, PendingFiles>()

const prunePending = (now = Date.now()): void => {
  for (const [k, p] of pending) if (now - p.at > PENDING_TTL) pending.delete(k)
  while (pending.size > PENDING_MAX_KEYS) pending.delete(pending.keys().next().value!)
}

const pruneTouched = (): void => {
  for (const k of touched.keys()) if (!history.has(k)) touched.delete(k)
}

const fileBytes = (f: AiFileInput): number => String(f.data || '').length

const stripFiles = (m: ChatMsg): ChatMsg => ({ role: m.role, content: m.content })

const limitFiles = (msgs: ChatMsg[], max = FILE_MEMORY_MAX, maxBytes = FILE_MEMORY_MAX_BYTES): ChatMsg[] => {
  let kept = 0
  let bytes = 0
  for (let i = msgs.length - 1; i >= 0; i--) {
    const f = msgs[i].files
    if (!f?.length) continue
    const room = max - kept
    if (room <= 0) {
      delete msgs[i].files
      continue
    }
    const take = f.slice(f.length - Math.min(f.length, room))
    while (take.length && bytes + fileBytes(take[0]) > maxBytes) take.shift()
    if (!take.length) {
      delete msgs[i].files
      continue
    }
    msgs[i].files = take
    kept += take.length
    bytes += take.reduce((n, x) => n + fileBytes(x), 0)
  }
  return msgs
}

// Older versions persisted media; drop it and rewrite the file once.
let legacyMedia = false
const saved = readJson<Record<string, [ChatMsg[], number, AiMoodState?]>>('ai-history.json', {})
for (const [key, entry] of Object.entries(saved)) {
  if (!Array.isArray(entry)) continue
  const [msgs, at, rawMood] = entry
  if (!Array.isArray(msgs)) continue
  if (Date.now() - at > SESSION_TTL) continue
  if (msgs.some((m) => m.files?.length)) legacyMedia = true
  const mood = normalizeMoodState(rawMood)
  history.set(key, { msgs: msgs.map(stripFiles), ...(mood ? { mood } : {}) })
  touched.set(key, Date.now())
}
register('ai-history.json', () => {
  pruneTouched()
  return Object.fromEntries(
    history.keys().map((k) => {
      const session = history.get(k)
      const entry: [ChatMsg[], number, AiMoodState?] = [
        (session?.msgs ?? []).map(stripFiles),
        touched.get(k) ?? Date.now(),
      ]
      if (session?.mood) entry.push(session.mood)
      return [k, entry]
    }),
  )
})
if (legacyMedia) saveJson('ai-history.json')

export const aiHasHistory = (key: string): boolean => history.has(key)

export function clearAiHistory(key: string): void {
  ;(history as any).del?.(key)
  if (history.has(key)) (history as any).delete?.(key)
  touched.delete(key)
  pending.delete(key)
  saveJson('ai-history.json')
}

export const getAiHistory = (key: string): ChatMsg[] => history.get(key)?.msgs ?? []

export const getAiMood = (key: string): AiMoodState | undefined => history.get(key)?.mood

export function setAiMood(key: string, input: AiMoodInput): AiMoodState | undefined {
  const cur = history.get(key)
  const mood = mergeMood(cur?.mood, input)
  if (!mood) return undefined
  history.set(key, { msgs: cur?.msgs ?? [], mood })
  touched.set(key, Date.now())
  pruneTouched()
  saveJson('ai-history.json')
  return mood
}

// Copy the messages, keep at most `budget` files newest-first within the byte cap.
export const trimFilesToBudget = (msgs: ChatMsg[], budget: number): ChatMsg[] => {
  const copy = msgs.map((m) => (m.files?.length ? { ...m, files: [...m.files] } : m))
  return limitFiles(copy, Math.max(0, budget))
}

export const getPendingAiFiles = (key: string): AiFileInput[] => {
  const p = pending.get(key)
  if (!p) return []
  if (Date.now() - p.at > PENDING_TTL) {
    pending.delete(key)
    return []
  }
  return p.files
}

// How long ago the pending media was stashed (undefined = none).
export const pendingAiFilesAge = (key: string): number | undefined => {
  const p = pending.get(key)
  if (!p) return undefined
  return Date.now() - p.at
}

export function addPendingAiFiles(key: string, files: AiFileInput[]): void {
  if (!files.length) return
  prunePending()
  const next = [...(pending.get(key)?.files ?? []), ...files].slice(-FILE_MEMORY_MAX)
  pending.delete(key)
  pending.set(key, { files: next, at: Date.now() })
  prunePending()
  touched.set(key, Date.now())
}

export function clearPendingAiFiles(key: string): void {
  pending.delete(key)
}

// Keep old messages small so history stays useful (topic + intent) without blowing the prompt.
const OLD_TEXT_MAX = 700

const compactCode = (content: string): string =>
  content.replace(CODE_FENCE_RE, (all: string, body: string) =>
    body.length > 800 ? `[code block compacted, ${body.length} chars]` : all,
  )

const clipText = (s: string, max: number): string => {
  const t = String(s || '').trim()
  if (t.length <= max) return t
  return t.slice(0, max - 1).trimEnd() + '?'
}

const compactOld = (content: string): string => {
  const noCode = compactCode(String(content || ''))
  if (noCode.length <= OLD_TEXT_MAX) return noCode
  // Keep head + tail so intent and the latest point survive.
  const head = noCode.slice(0, 420).trimEnd()
  const tail = noCode.slice(-180).trimStart()
  return `${head}\n?[compacted ${noCode.length} chars]?\n${tail}`
}

const totalChars = (msgs: ChatMsg[]): number => msgs.reduce((n, m) => n + String(m.content || '').length, 0)
const estTokens = (msgs: ChatMsg[]): number => Math.ceil(totalChars(msgs) / 4)
const overBudget = (msgs: ChatMsg[]): boolean => totalChars(msgs) > HISTORY_TEXT_MAX || estTokens(msgs) > HISTORY_TOKEN_MAX

const foldDropped = (dropped: ChatMsg[]): ChatMsg | null => {
  if (!dropped.length) return null
  const lines = dropped
    .map((m) => {
      const text = compactOld(m.content).replace(/\s+/g, ' ').trim()
      if (!text) return ''
      return `${m.role}: ${clipText(text, 180)}`
    })
    .filter(Boolean)
    .slice(-8)
  if (!lines.length) return null
  return { role: 'assistant', content: `[earlier context compacted]\n${lines.join('\n')}` }
}

export function saveAiHistory(key: string, query: string, finalText: string, files: AiFileInput[] = []): ChatMsg[] {
  const prev = getAiHistory(key)
  const old = prev.map((m, i) =>
    i < prev.length - HISTORY_KEEP_RECENT ? { ...m, content: compactOld(m.content) } : m,
  )
  let next: ChatMsg[] = [
    ...old,
    { role: 'user', content: query, ...(files.length ? { files } : {}) },
    { role: 'assistant', content: finalText },
  ]
  const droppedAll: ChatMsg[] = []

  if (next.length > HISTORY_MAX) {
    const cut = next.length - HISTORY_MAX
    const dropped = next.slice(0, cut)
    droppedAll.push(...dropped)
    next = next.slice(cut)
    const note = foldDropped(dropped)
    if (note) next = [note, ...next].slice(-HISTORY_MAX)
  }

  // Shrink older messages first; only drop as a last resort.
  for (let pass = 0; pass < 3 && overBudget(next) && next.length > 4; pass++) {
    let changed = false
    for (let i = 0; i < next.length - HISTORY_KEEP_RECENT; i++) {
      const before = String(next[i].content || '')
      const after = compactOld(before)
      if (after !== before && after.length < before.length) {
        next[i] = { ...next[i], content: after }
        changed = true
        if (!overBudget(next)) break
      }
    }
    if (!changed) break
  }
  while (overBudget(next) && next.length > 4) {
    const dropped = next.slice(0, 2)
    droppedAll.push(...dropped)
    next = next.slice(2)
    const note = foldDropped(dropped)
    if (note) {
      if (next[0]?.role === 'assistant' && String(next[0].content || '').startsWith('[earlier context compacted]')) {
        next[0] = { ...next[0], content: clipText(`${next[0].content}\n${note.content.replace('[earlier context compacted]\n', '')}`, 1800) }
      } else {
        next = [note, ...next]
      }
    }
  }

  limitFiles(next)
  const mood = history.get(key)?.mood
  history.set(key, { msgs: next, ...(mood ? { mood } : {}) })
  touched.set(key, Date.now())
  pruneTouched()
  saveJson('ai-history.json')
  return droppedAll
}
