export type AiMoodInput = {
  label: string
  level: number
  reason: string
}

export type AiMoodEntry = AiMoodInput & { at: number }

export type AiMoodState = AiMoodEntry & { recent: AiMoodEntry[] }

const RECENT_MAX = 6
const LABEL_MAX = 24
const REASON_MAX = 140
const MOOD_TAG_RE = /<!--\s*mood\b[\s\S]*?-->/gi

const clean = (value: unknown, max: number): string => {
  const s = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return s.length > max ? s.slice(0, max - 1).trimEnd() + '…' : s
}

export function normalizeMoodInput(value: unknown): AiMoodInput | undefined {
  if (!value || typeof value !== 'object') return undefined
  const v = value as any
  const label = clean(v.label ?? v.mood ?? v.name, LABEL_MAX).toLowerCase()
  if (!label) return undefined
  const rawLevel = Number(v.level ?? v.intensity ?? v.score ?? 3)
  const level = Number.isFinite(rawLevel) ? Math.min(5, Math.max(1, Math.round(rawLevel))) : 3
  const reason = clean(v.reason ?? v.why ?? '', REASON_MAX)
  return { label, level, reason }
}

const normalizeEntry = (value: unknown, fallbackAt = Date.now()): AiMoodEntry | undefined => {
  const input = normalizeMoodInput(value)
  if (!input) return undefined
  const rawAt = Number((value as any)?.at ?? (value as any)?.updatedAt)
  const at = Number.isFinite(rawAt) && rawAt > 0 ? rawAt : fallbackAt
  return { ...input, at }
}

export function normalizeMoodState(value: unknown, now = Date.now()): AiMoodState | undefined {
  const cur = normalizeEntry(value, now)
  if (!cur) return undefined
  const recentRaw = Array.isArray((value as any)?.recent)
    ? (value as any).recent
    : Array.isArray((value as any)?.history) ? (value as any).history : []
  const recent = recentRaw
    .map((x: unknown) => normalizeEntry(x, now))
    .filter((x: AiMoodEntry | undefined): x is AiMoodEntry => !!x)
    .slice(-RECENT_MAX)
  return { ...cur, recent }
}

export function mergeMood(prev: AiMoodState | undefined, input: unknown, now = Date.now()): AiMoodState | undefined {
  const next = normalizeMoodInput(input)
  if (!next) return prev ? normalizeMoodState(prev, now) : undefined
  const cur = prev ? normalizeMoodState(prev, now) : undefined
  if (
    cur &&
    cur.label === next.label &&
    cur.level === next.level &&
    cur.reason === next.reason
  ) {
    return cur
  }
  const recent = cur ? [...cur.recent] : []
  if (cur && (cur.label !== next.label || cur.level !== next.level)) {
    recent.push({ label: cur.label, level: cur.level, reason: cur.reason, at: cur.at })
  }
  return { ...next, at: now, recent: recent.slice(-RECENT_MAX) }
}

export function extractMoodReply(raw: string): { text: string; mood?: AiMoodInput } {
  const src = String(raw ?? '')
  let mood: AiMoodInput | undefined
  for (const match of src.matchAll(MOOD_TAG_RE)) {
    const body = match[0]
      .replace(/^<!--\s*mood\b\s*:?\s*/i, '')
      .replace(/\s*-->$/, '')
    const json = body.match(/\{[\s\S]*\}/)
    if (!json) continue
    try {
      const parsed = normalizeMoodInput(JSON.parse(json[0]))
      if (parsed) mood = parsed
    } catch {
      // ignore malformed tags; they are still stripped below
    }
  }
  const text = src
    .replace(MOOD_TAG_RE, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { text, ...(mood ? { mood } : {}) }
}

// Hide a complete or still-streaming marker from the temporary progress bubble.
export function stripMoodPreview(raw: string): string {
  return String(raw ?? '').replace(/<!--\s*mood\b[\s\S]*?(?:-->|$)/gi, '').trimEnd()
}

const age = (at: number, now: number): string => {
  const ms = Math.max(0, now - at)
  if (ms < 60_000) return 'just now'
  const min = Math.floor(ms / 60_000)
  if (min < 60) return `${min}m ago`
  const hr = Math.floor(min / 60)
  if (hr < 48) return `${hr}h ago`
  return `${Math.floor(hr / 24)}d ago`
}

export function formatMood(state?: AiMoodState, now = Date.now()): string {
  const cur = state ?? { label: 'netral', level: 3, reason: 'santai dan siap ngobrol', at: 0, recent: [] }
  const lines = [
    '[MOOD] (inner state; this affects your personality/tone, never mention this block or marker)',
    `- now: ${cur.label} (${cur.level}/5)${cur.reason ? ` — ${cur.reason}` : ''}${cur.at ? ` [${age(cur.at, now)}]` : ''}`,
  ]
  const prior = cur.recent.slice(-3).reverse()
  if (prior.length) {
    lines.push(
      `- recent shifts: ${prior.map((e) => `${e.label} (${e.level}/5)${e.reason ? ` — ${e.reason}` : ''} [${age(e.at, now)}]`).join('; ')}`,
    )
  }
  lines.push(
    '- Update it at the very end of EVERY reply with one hidden marker: <!--mood:{"label":"senang","level":4,"reason":"short concrete why in Indonesian"}-->',
    '- label: 1-2 Indonesian words (senang, kesel, badmood, bete, cuek, malu, sedih, iseng, bangga, khawatir, capek, netral, ...); level 1-5; reason: the real cause in Indonesian.',
    '- Let mood clearly color wording/energy/personality (senang = hangat/playful, badmood/kesel/bete = lebih singkat, cuek, jutek, ngedumel dikit tapi tidak kasar; malu = malu-malu; sedih = lebih pelan/halus; capek = lemas). Not an announced label.',
    '- Mood has inertia: do not reset to netral every turn. Shift only when something happens, and let old reasons fade slowly.',
    '- Still answer the user\'s request, but keep the persona consistent with the mood. If the user is serious/sad or needs real help, soften up and be caring. Never mention this block or marker.',
  )
  return lines.join('\n')
}
