import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DATA_DIR } from '../disk.ts'
import { logger } from '../logger.ts'
import type { ChatMsg } from './llm.ts'

export interface UserFact {
  id: number
  jid: string
  fact: string
  category: string
  confidence: number
  isPinned: boolean
  updatedAt: number
}

export interface ConversationSummary {
  jid: string
  summaryText: string
  lastSummarizedMessageId: number
  updatedAt: number
}

export interface MemoryContext {
  summary: string
  facts: UserFact[]
  relevantPast: string[]
}

export interface MemoryStats {
  jid: string
  summary: ConversationSummary | null
  facts: UserFact[]
  messageCount: number
}

const DB_PATH = join(DATA_DIR, 'memory.db')
// Keep prompt/context small on purpose.
const MAX_FACTS_PER_USER = 25
const FACTS_IN_PROMPT = 12
const RECENT_BUFFER = 10
const FTS_TOP_K = 3
const EXTRACT_EVERY = 10
const SUMMARIZE_EVERY_UNSUMMARIZED = 25
const SUMMARY_MAX_CHARS = 900
const FACT_MAX_CHARS = 180

let db: DatabaseSync | null = null

// For tests/cleanup (Windows can't delete open SQLite files).
export function closeMemoryDb(): void {
  try { db?.close() } catch {}
  db = null
}

export function getDb(): DatabaseSync {
  if (db) return db
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true })
  const dir = dirname(DB_PATH)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })

  // Local SQLite file; lazy-open on first use.
  db = new DatabaseSync(DB_PATH)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL')
  db.exec('PRAGMA foreign_keys = ON')
  migrate(db)
  return db
}

function migrate(d: DatabaseSync): void {
  d.exec(`
    CREATE TABLE IF NOT EXISTS chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      jid TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_messages_jid_id ON chat_messages(jid, id);
    CREATE INDEX IF NOT EXISTS idx_chat_messages_jid_created ON chat_messages(jid, created_at);

    CREATE TABLE IF NOT EXISTS user_facts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      jid TEXT NOT NULL,
      fact TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'general',
      confidence REAL NOT NULL DEFAULT 0.8,
      is_pinned INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_user_facts_jid ON user_facts(jid);
    CREATE INDEX IF NOT EXISTS idx_user_facts_jid_updated ON user_facts(jid, updated_at DESC);

    CREATE TABLE IF NOT EXISTS conversation_summaries (
      jid TEXT PRIMARY KEY,
      summary_text TEXT NOT NULL DEFAULT '',
      last_summarized_message_id INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS memory_state (
      jid TEXT PRIMARY KEY,
      last_extracted_message_id INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_relationships (
      jid TEXT PRIMARY KEY,
      nickname TEXT,
      affinity_score INTEGER NOT NULL DEFAULT 10,
      level INTEGER NOT NULL DEFAULT 1,
      mood TEXT NOT NULL DEFAULT 'normal',
      streak_days INTEGER NOT NULL DEFAULT 0,
      last_interaction_at INTEGER,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_proactive_state (
      jid TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      last_user_msg_at INTEGER,
      last_bot_proactive_at INTEGER,
      unreplied_proactive_count INTEGER NOT NULL DEFAULT 0,
      cooldown_until INTEGER,
      proactive_count_day INTEGER NOT NULL DEFAULT 0,
      proactive_day_key TEXT,
      facts_json TEXT NOT NULL DEFAULT '[]',
      updated_at INTEGER NOT NULL
    );
  `)

  // FTS5 index for old-message recall. rowid = chat_messages.id.
  const hasFts = d
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='chat_messages_fts'`)
    .get() as { name?: string } | undefined
  if (!hasFts?.name) {
    d.exec(`
      CREATE VIRTUAL TABLE chat_messages_fts USING fts5(
        jid UNINDEXED,
        content
      );
    `)
  }

  // Keep FTS in sync with the message archive.
  d.exec(`
    CREATE TRIGGER IF NOT EXISTS chat_messages_ai AFTER INSERT ON chat_messages BEGIN
      INSERT INTO chat_messages_fts(rowid, jid, content) VALUES (new.id, new.jid, new.content);
    END;
    CREATE TRIGGER IF NOT EXISTS chat_messages_ad AFTER DELETE ON chat_messages BEGIN
      INSERT INTO chat_messages_fts(chat_messages_fts, rowid, jid, content) VALUES('delete', old.id, old.jid, old.content);
    END;
    CREATE TRIGGER IF NOT EXISTS chat_messages_au AFTER UPDATE ON chat_messages BEGIN
      INSERT INTO chat_messages_fts(chat_messages_fts, rowid, jid, content) VALUES('delete', old.id, old.jid, old.content);
      INSERT INTO chat_messages_fts(rowid, jid, content) VALUES (new.id, new.jid, new.content);
    END;
  `)
}

export function normJid(jid: string): string {
  return String(jid || '').trim().toLowerCase()
}

export function clipText(s: string, max: number): string {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length > max ? t.slice(0, max - 1).trimEnd() + '…' : t
}

function clip(s: string, max: number): string {
  return clipText(s, max)
}

export function nowMs(): number {
  return Date.now()
}

function now(): number {
  return nowMs()
}

export function storeMessage(jidRaw: string, role: 'user' | 'assistant' | 'system', content: string): number {
  const jid = normJid(jidRaw)
  const text = String(content || '').trim()
  if (!jid || !text) return 0
  try {
    const d = getDb()
    const info = d
      .prepare(`INSERT INTO chat_messages (jid, role, content, created_at) VALUES (?, ?, ?, ?)`)
      .run(jid, role, text.slice(0, 8000), now())
    return Number(info.lastInsertRowid || 0)
  } catch (err) {
    logger.warn('memory: storeMessage failed', (err as Error)?.message ?? err)
    return 0
  }
}

export function getSummary(jidRaw: string): ConversationSummary | null {
  const jid = normJid(jidRaw)
  if (!jid) return null
  try {
    const d = getDb()
    const row = d
      .prepare(`SELECT jid, summary_text, last_summarized_message_id, updated_at FROM conversation_summaries WHERE jid = ?`)
      .get(jid) as any
    if (!row) return null
    return {
      jid: String(row.jid),
      summaryText: String(row.summary_text || ''),
      lastSummarizedMessageId: Number(row.last_summarized_message_id || 0),
      updatedAt: Number(row.updated_at || 0),
    }
  } catch (err) {
    logger.warn('memory: getSummary failed', (err as Error)?.message ?? err)
    return null
  }
}

export function getFacts(jidRaw: string, limit = FACTS_IN_PROMPT): UserFact[] {
  const jid = normJid(jidRaw)
  if (!jid) return []
  try {
    const d = getDb()
    const rows = d
      .prepare(
        `SELECT id, jid, fact, category, confidence, is_pinned, updated_at
         FROM user_facts
         WHERE jid = ?
         ORDER BY is_pinned DESC, confidence DESC, updated_at DESC
         LIMIT ?`,
      )
      .all(jid, Math.max(1, Math.min(50, limit))) as any[]
    return rows.map((r) => ({
      id: Number(r.id),
      jid: String(r.jid),
      fact: String(r.fact || ''),
      category: String(r.category || 'general'),
      confidence: Number(r.confidence || 0),
      isPinned: Number(r.is_pinned) === 1,
      updatedAt: Number(r.updated_at || 0),
    }))
  } catch (err) {
    logger.warn('memory: getFacts failed', (err as Error)?.message ?? err)
    return []
  }
}

export function getRecentMessages(jidRaw: string, limit = RECENT_BUFFER): Array<{ id: number; role: string; content: string; createdAt: number }> {
  const jid = normJid(jidRaw)
  if (!jid) return []
  try {
    const d = getDb()
    const rows = d
      .prepare(
        `SELECT id, role, content, created_at FROM chat_messages
         WHERE jid = ?
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(jid, Math.max(1, Math.min(50, limit))) as any[]
    return rows
      .map((r) => ({ id: Number(r.id), role: String(r.role), content: String(r.content || ''), createdAt: Number(r.created_at || 0) }))
      .reverse()
  } catch (err) {
    logger.warn('memory: getRecentMessages failed', (err as Error)?.message ?? err)
    return []
  }
}

function sanitizeFtsQuery(input: string): string {
  // Turn user text into safe FTS tokens (no raw MATCH syntax).
  const tokens = String(input || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3)
    .slice(0, 8)
  if (!tokens.length) return ''
  // Use quoted tokens for safety.
  return tokens.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ')
}

const PAST_REFERENCE_RE = /\b(kemarin|dulu|waktu itu|sebelumnya|sebelum(?:nya)?|yang lalu|pernah|ingat|inget|remember|last time|before|previously|minggu lalu|bulan lalu|tadi pagi|semalem|kemarin lusa|dahulu|first time|awal(?:nya)?)\b/i

export function looksLikePastReference(text: string): boolean {
  const t = String(text || '').trim()
  if (!t) return false
  if (PAST_REFERENCE_RE.test(t)) return true
  // Long specific questions usually benefit from recall.
  return t.length >= 80 && /(\?|kenapa|gimana|bagaimana|kok|siapa|kapan|where|when|why|how)\b/i.test(t)
}

export function searchRelevantPast(jidRaw: string, query: string, opts?: { limit?: number; excludeRecentIds?: number[] }): string[] {
  const jid = normJid(jidRaw)
  const q = sanitizeFtsQuery(query)
  if (!jid || !q) return []
  const limit = Math.max(1, Math.min(5, opts?.limit ?? FTS_TOP_K))
  const exclude = new Set((opts?.excludeRecentIds || []).filter((n) => Number.isFinite(n)))
  try {
    const d = getDb()
    // Pull a few more then filter excluded recent IDs in JS to keep SQL simple/safe.
    const rows = d
      .prepare(
        `SELECT m.id, m.role, m.content, m.created_at
         FROM chat_messages_fts
         JOIN chat_messages m ON m.id = chat_messages_fts.rowid
         WHERE chat_messages_fts MATCH ? AND chat_messages_fts.jid = ?
         ORDER BY rank
         LIMIT ?`,
      )
      .all(q, jid, limit + exclude.size + 8) as any[]

    const out: string[] = []
    for (const r of rows) {
      const id = Number(r.id)
      if (exclude.has(id)) continue
      const role = String(r.role || '')
      if (role !== 'user' && role !== 'assistant') continue
      const content = clip(String(r.content || ''), 220)
      if (!content) continue
      out.push(`- (${role}) ${content}`)
      if (out.length >= limit) break
    }
    return out
  } catch (err) {
    // FTS query can fail on weird syntax; never break the bot.
    logger.warn('memory: FTS search failed', (err as Error)?.message ?? err)
    return []
  }
}

export function buildMemoryContext(jidRaw: string, userText: string): MemoryContext {
  const jid = normJid(jidRaw)
  const empty: MemoryContext = { summary: '', facts: [], relevantPast: [] }
  if (!jid) return empty
  try {
    const summaryRow = getSummary(jid)
    const facts = getFacts(jid, FACTS_IN_PROMPT)
    const recent = getRecentMessages(jid, RECENT_BUFFER)
    const recentIds = recent.map((m) => m.id)
    // Only search old messages when the user is likely asking about the past.
    const relevantPast = looksLikePastReference(userText)
      ? searchRelevantPast(jid, userText, { limit: FTS_TOP_K, excludeRecentIds: recentIds })
      : []

    return {
      summary: clip(summaryRow?.summaryText || '', SUMMARY_MAX_CHARS),
      facts,
      relevantPast,
    }
  } catch (err) {
    logger.warn('memory: buildMemoryContext failed', (err as Error)?.message ?? err)
    return empty
  }
}

export function formatMemoryContext(ctx: MemoryContext): string {
  const hasFacts = ctx.facts.length > 0
  const hasSummary = !!ctx.summary
  const hasPast = ctx.relevantPast.length > 0
  if (!hasFacts && !hasSummary && !hasPast) return ''

  // Small, structured block for the system prompt.
  const lines: string[] = ['[LONG_TERM_MEMORY]']
  if (hasSummary) {
    lines.push('[SUMMARY]')
    lines.push(ctx.summary)
  }
  if (hasFacts) {
    lines.push('[FACTS]')
    for (const f of ctx.facts) {
      const pin = f.isPinned ? ' [pinned]' : ''
      lines.push(`- (${f.category}${pin}) ${clip(f.fact, FACT_MAX_CHARS)}`)
    }
  }
  if (hasPast) {
    lines.push('[RELEVANT_PAST]')
    for (const p of ctx.relevantPast) lines.push(p)
  }
  lines.push('[/LONG_TERM_MEMORY]')
  return lines.join('\n')
}

function normalizeFact(s: string): string {
  return String(s || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function factKey(s: string): string {
  const n = normalizeFact(s)
  // keep a reasonably stable key
  return n.slice(0, 120)
}

function jaccard(a: string, b: string): number {
  const sa = new Set(normalizeFact(a).split(' ').filter((x) => x.length >= 3))
  const sb = new Set(normalizeFact(b).split(' ').filter((x) => x.length >= 3))
  if (!sa.size || !sb.size) return 0
  let inter = 0
  for (const x of sa) if (sb.has(x)) inter++
  const union = sa.size + sb.size - inter
  return union ? inter / union : 0
}

// Insert/update facts and keep the list small + non-duplicate.
export function upsertFacts(
  jidRaw: string,
  facts: Array<{ fact: string; category?: string; confidence?: number; replaces?: string }>,
): void {
  const jid = normJid(jidRaw)
  if (!jid || !facts.length) return
  const d = getDb()
  const insert = d.prepare(
    `INSERT INTO user_facts (jid, fact, category, confidence, is_pinned, updated_at) VALUES (?, ?, ?, ?, 0, ?)`,
  )
  const update = d.prepare(
    `UPDATE user_facts SET fact = ?, category = ?, confidence = ?, updated_at = ? WHERE id = ? AND jid = ?`,
  )
  const list = d.prepare(`SELECT id, fact, category, confidence, is_pinned, updated_at FROM user_facts WHERE jid = ?`)
  const del = d.prepare(`DELETE FROM user_facts WHERE id = ? AND jid = ?`)

  const tx = d.prepare('BEGIN')
  const commit = d.prepare('COMMIT')
  const rollback = d.prepare('ROLLBACK')

  try {
    tx.run()
    const existing = (list.all(jid) as any[]).map((r) => ({
      id: Number(r.id),
      fact: String(r.fact || ''),
      category: String(r.category || 'general'),
      confidence: Number(r.confidence || 0.5),
      isPinned: Number(r.is_pinned) === 1,
      updatedAt: Number(r.updated_at || 0),
    }))

    for (const f of facts) {
      const fact = clip(String(f.fact || '').trim(), FACT_MAX_CHARS)
      if (!fact || fact.length < 3) continue
      const category = clip(String(f.category || 'general').trim().toLowerCase(), 32) || 'general'
      const confidence = Math.max(0, Math.min(1, Number(f.confidence ?? 0.75)))
      const replaceHint = String(f.replaces || '').trim().toLowerCase()

      // 1) explicit replace hint
      let match = replaceHint
        ? existing.find((e) => normalizeFact(e.fact).includes(replaceHint) || replaceHint.includes(normalizeFact(e.fact).slice(0, 20)))
        : undefined

      // 2) exact normalized duplicate
      if (!match) {
        const nk = factKey(fact)
        match = existing.find((e) => factKey(e.fact) === nk)
      }

      // 3) high-similarity same-category fact (likely update/conflict)
      if (!match) {
        match = existing.find((e) => e.category === category && jaccard(e.fact, fact) >= 0.82)
      }

      if (match) {
        update.run(fact, category, Math.max(match.confidence, confidence), now(), match.id, jid)
        match.fact = fact
        match.category = category
        match.confidence = Math.max(match.confidence, confidence)
        match.updatedAt = now()
      } else {
        const info = insert.run(jid, fact, category, confidence, now())
        existing.push({
          id: Number(info.lastInsertRowid || 0),
          fact,
          category,
          confidence,
          isPinned: false,
          updatedAt: now(),
        })
      }
    }

    // Cap max facts per user: keep pinned, then highest confidence/recent.
    if (existing.length > MAX_FACTS_PER_USER) {
      const sorted = [...existing].sort((a, b) => {
        if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1
        if (b.confidence !== a.confidence) return b.confidence - a.confidence
        return b.updatedAt - a.updatedAt
      })
      const toDrop = sorted.slice(MAX_FACTS_PER_USER)
      for (const r of toDrop) {
        if (r.isPinned) continue
        del.run(r.id, jid)
      }
    }

    commit.run()
  } catch (err) {
    try { rollback.run() } catch {}
    throw err
  }
}

function getMemoryState(jid: string): { lastExtractedMessageId: number } {
  const d = getDb()
  const row = d.prepare(`SELECT last_extracted_message_id FROM memory_state WHERE jid = ?`).get(jid) as any
  return { lastExtractedMessageId: Number(row?.last_extracted_message_id || 0) }
}

function setMemoryState(jid: string, lastExtractedMessageId: number): void {
  const d = getDb()
  d.prepare(
    `INSERT INTO memory_state (jid, last_extracted_message_id, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(jid) DO UPDATE SET last_extracted_message_id=excluded.last_extracted_message_id, updated_at=excluded.updated_at`,
  ).run(jid, lastExtractedMessageId, now())
}

function countMessagesSince(jid: string, lastId: number): number {
  const d = getDb()
  const row = d.prepare(`SELECT COUNT(*) as c FROM chat_messages WHERE jid = ? AND id > ?`).get(jid, lastId) as any
  return Number(row?.c || 0)
}

function getMessagesSince(jid: string, lastId: number, limit: number): Array<{ id: number; role: string; content: string }> {
  const d = getDb()
  const rows = d
    .prepare(`SELECT id, role, content FROM chat_messages WHERE jid = ? AND id > ? ORDER BY id ASC LIMIT ?`)
    .all(jid, lastId, limit) as any[]
  return rows.map((r) => ({ id: Number(r.id), role: String(r.role || ''), content: String(r.content || '') }))
}

function getUnsummarizedMessages(jid: string, afterId: number, limit: number): Array<{ id: number; role: string; content: string }> {
  const d = getDb()
  const rows = d
    .prepare(`SELECT id, role, content FROM chat_messages WHERE jid = ? AND id > ? ORDER BY id ASC LIMIT ?`)
    .all(jid, afterId, limit) as any[]
  return rows.map((r) => ({ id: Number(r.id), role: String(r.role || ''), content: String(r.content || '') }))
}

function saveSummary(jid: string, summaryText: string, lastSummarizedMessageId: number): void {
  const d = getDb()
  d.prepare(
    `INSERT INTO conversation_summaries (jid, summary_text, last_summarized_message_id, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(jid) DO UPDATE SET summary_text=excluded.summary_text, last_summarized_message_id=excluded.last_summarized_message_id, updated_at=excluded.updated_at`,
  ).run(jid, clip(summaryText, SUMMARY_MAX_CHARS), lastSummarizedMessageId, now())
}

// Prevent duplicate background jobs per JID.
const inFlight = new Set<string>()

function parseJsonObject(text: string): any | null {
  const raw = String(text || '').trim()
  if (!raw) return null
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = (fenced?.[1] || raw).trim()
  const m = candidate.match(/\{[\s\S]*\}/)
  if (!m) return null
  try {
    return JSON.parse(m[0])
  } catch {
    return null
  }
}

function formatMsgsForPrompt(msgs: Array<{ role: string; content: string }>): string {
  return msgs
    .map((m) => `${m.role === 'assistant' ? 'assistant' : 'user'}: ${clip(m.content, 500)}`)
    .join('\n')
    .slice(0, 6000)
}

export interface RelationshipSignal {
  affinityDelta?: number
  moodUpdate?: 'normal' | 'ngambek' | 'cemburu' | 'senang' | string | null
}

async function runFactExtraction(
  jid: string,
  ask: (msgs: ChatMsg[]) => Promise<string | { text: string }>,
): Promise<RelationshipSignal | null> {
  const state = getMemoryState(jid)
  const newCount = countMessagesSince(jid, state.lastExtractedMessageId)
  if (newCount < EXTRACT_EVERY) return null

  const msgs = getMessagesSince(jid, state.lastExtractedMessageId, 40)
  if (!msgs.length) return null
  const lastId = msgs[msgs.length - 1]!.id

  const existing = getFacts(jid, MAX_FACTS_PER_USER)
  const existingText = existing.length
    ? existing.map((f) => `- [${f.category}] ${f.fact}`).join('\n')
    : '(none)'

  const prompt = [
    'Extract durable long-term facts about the USER from the chat excerpt.',
    'Also score relationship signal for this interaction.',
    'Return ONLY strict JSON (no markdown, no explanation).',
    'Schema:',
    '{"new_facts":[{"fact":"short factual statement about user","category":"profile|preference|work|goal|constraint|other","confidence":0.0,"replaces":"optional old fact substring to replace"}],"affinity_delta":0,"mood_update":"normal|ngambek|cemburu|senang"}',
    'Rules:',
    '- Only stable/useful facts about the user (name, language, preferences, job, projects, goals, constraints).',
    '- Ignore greetings, jokes, temporary moods, one-off requests, and assistant-only details.',
    '- Max 8 facts. If none, return {"new_facts":[]}.',
    '- Keep each fact <= 160 chars, specific and non-duplicate.',
    '- If a fact updates/conflicts with an existing one, include "replaces" with a short substring of the old fact.',
    '- affinity_delta: integer -5..+5 (friendly/curhat/praise/consistent = positive; rude/cold/mentions preferring other AI = negative; neutral = 0).',
    '- mood_update: one of normal, ngambek, cemburu, senang based on the latest interaction tone.',
  ].join('\n')

  const user = [
    `EXISTING_FACTS:\n${existingText}`,
    `CHAT_EXCERPT:\n${formatMsgsForPrompt(msgs)}`,
  ].join('\n\n')

  const out = await ask([
    { role: 'system', content: prompt },
    { role: 'user', content: user },
  ])
  const text = typeof out === 'string' ? out : String(out?.text || '')
  const parsed = parseJsonObject(text)
  if (!parsed || typeof parsed !== 'object') {
    setMemoryState(jid, lastId)
    return null
  }
  const arr = Array.isArray(parsed?.new_facts) ? parsed.new_facts : []
  const cleaned = arr
    .map((x: any) => ({
      fact: String(x?.fact || '').trim(),
      category: String(x?.category || 'other').trim().toLowerCase(),
      confidence: Number(x?.confidence ?? 0.75),
      replaces: typeof x?.replaces === 'string' ? x.replaces : undefined,
    }))
    .filter((x: any) => x.fact.length >= 3)
    .slice(0, 8)

  if (cleaned.length) upsertFacts(jid, cleaned)
  setMemoryState(jid, lastId)

  const affinityDelta = Number.isFinite(Number(parsed?.affinity_delta))
    ? Math.max(-5, Math.min(5, Math.round(Number(parsed.affinity_delta))))
    : 0
  const moodUpdate = typeof parsed?.mood_update === 'string' ? parsed.mood_update : null
  return { affinityDelta, moodUpdate }
}

async function runRollingSummary(
  jid: string,
  ask: (msgs: ChatMsg[]) => Promise<string | { text: string }>,
): Promise<void> {
  const summary = getSummary(jid)
  const lastId = summary?.lastSummarizedMessageId || 0
  const unsummarized = getUnsummarizedMessages(jid, lastId, 60)
  if (unsummarized.length < SUMMARIZE_EVERY_UNSUMMARIZED) return

  // Summarize in a chunk, but mark last summarized id at the chunk end.
  const chunk = unsummarized.slice(0, 40)
  const lastChunkId = chunk[chunk.length - 1]!.id
  const prev = summary?.summaryText || '(none)'

  const prompt = [
    'Update a rolling conversation summary for a WhatsApp AI assistant.',
    'Return ONLY strict JSON: {"summary":"..."} (no markdown).',
    'Rules:',
    '- 1 short paragraph, max ~120 words / 900 chars.',
    '- Keep durable context: who the user is, ongoing tasks/projects, preferences, decisions, unresolved items.',
    '- Drop greetings, filler, and stale temporary details.',
    '- Write in neutral language (can be Indonesian/English mixed based on content).',
  ].join('\n')

  const user = [
    `PREVIOUS_SUMMARY:\n${prev}`,
    `NEW_MESSAGES:\n${formatMsgsForPrompt(chunk)}`,
  ].join('\n\n')

  const out = await ask([
    { role: 'system', content: prompt },
    { role: 'user', content: user },
  ])
  const text = typeof out === 'string' ? out : String(out?.text || '')
  const parsed = parseJsonObject(text)
  const nextSummary = typeof parsed?.summary === 'string' ? parsed.summary.trim() : ''
  if (!nextSummary) return
  saveSummary(jid, nextSummary, lastChunkId)
}

// Fire-and-forget. Never block the reply.
export function scheduleMemoryPostProcess(
  jidRaw: string,
  ask: (msgs: ChatMsg[]) => Promise<string | { text: string }>,
  opts?: { onRelationshipSignal?: (signal: RelationshipSignal) => void },
): void {
  const jid = normJid(jidRaw)
  if (!jid) return
  if (inFlight.has(jid)) return
  inFlight.add(jid)
  void (async () => {
    try {
      const signal = await runFactExtraction(jid, ask)
      if (signal && opts?.onRelationshipSignal) {
        try { opts.onRelationshipSignal(signal) } catch (e) { logger.warn('memory: relationship signal failed', (e as Error)?.message ?? e) }
      }
      await runRollingSummary(jid, ask)
    } catch (err) {
      logger.warn('memory: post-process failed', (err as Error)?.message ?? err)
    } finally {
      inFlight.delete(jid)
    }
  })()
}

// Debug helper for the .memory command.
export function getMemoryStats(jidRaw: string): MemoryStats {
  const jid = normJid(jidRaw)
  const empty: MemoryStats = { jid, summary: null, facts: [], messageCount: 0 }
  if (!jid) return empty
  try {
    const d = getDb()
    const countRow = d.prepare(`SELECT COUNT(*) as c FROM chat_messages WHERE jid = ?`).get(jid) as any
    return {
      jid,
      summary: getSummary(jid),
      facts: getFacts(jid, MAX_FACTS_PER_USER),
      messageCount: Number(countRow?.c || 0),
    }
  } catch (err) {
    logger.warn('memory: getMemoryStats failed', (err as Error)?.message ?? err)
    return empty
  }
}

export function formatMemoryStats(jidRaw: string): string {
  const stats = getMemoryStats(jidRaw)
  const lines: string[] = []
  lines.push(`🧠 Long-term memory`)
  lines.push(`JID: ${stats.jid || '-'}`)
  lines.push(`Messages: ${stats.messageCount}`)
  lines.push('')
  lines.push('Summary:')
  lines.push(stats.summary?.summaryText ? stats.summary.summaryText : '(empty)')
  lines.push('')
  lines.push(`Facts (${stats.facts.length}):`)
  if (!stats.facts.length) {
    lines.push('- (none)')
  } else {
    for (const f of stats.facts) {
      const pin = f.isPinned ? ' 📌' : ''
      lines.push(`- [${f.category}] ${f.fact} (${Math.round(f.confidence * 100)}%${pin})`)
    }
  }
  return lines.join('\n')
}

export function clearLongTermMemory(jidRaw: string): void {
  const jid = normJid(jidRaw)
  if (!jid) return
  try {
    const d = getDb()
    const tx = d.prepare('BEGIN')
    const commit = d.prepare('COMMIT')
    const rollback = d.prepare('ROLLBACK')
    tx.run()
    try {
      // delete from FTS via delete statements on content-synced table by reinserting delete commands
      const rows = d.prepare(`SELECT id, content FROM chat_messages WHERE jid = ?`).all(jid) as any[]
      const delFts = d.prepare(`INSERT INTO chat_messages_fts(chat_messages_fts, rowid, jid, content) VALUES('delete', ?, ?, ?)`)
      for (const r of rows) delFts.run(Number(r.id), jid, String(r.content || ''))
      d.prepare(`DELETE FROM chat_messages WHERE jid = ?`).run(jid)
      d.prepare(`DELETE FROM user_facts WHERE jid = ?`).run(jid)
      d.prepare(`DELETE FROM conversation_summaries WHERE jid = ?`).run(jid)
      d.prepare(`DELETE FROM memory_state WHERE jid = ?`).run(jid)
      commit.run()
    } catch (e) {
      try { rollback.run() } catch {}
      throw e
    }
  } catch (err) {
    logger.warn('memory: clearLongTermMemory failed', (err as Error)?.message ?? err)
  }
}
