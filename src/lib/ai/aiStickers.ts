import { createHash } from 'node:crypto'
import type { Dirent } from 'node:fs'
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DATA_DIR, readJson, register, saveJsonNow } from '../disk.ts'

export const FAVORITE_STICKERS_DIR = 'favorite-stickers'
export const FAVORITE_STICKERS_FILE = `${FAVORITE_STICKERS_DIR}/index.json`
const LEGACY_STICKERS_FILE = 'favorite-stickers.json'
export const MAX_FAVORITE_STICKER_BYTES = 2 * 1024 * 1024
const MAX_FAVORITE_STICKERS = 200
const NAME_MAX = 48
const DESC_MAX = 160
const TAGS_MAX = 12
const TAG_MAX = 24
const ID_RE = /^[a-f0-9]{12}$/

export interface FavoriteSticker {
  id: string
  name: string
  tags: string[]
  description: string
  addedAt: number
  usedAt?: number
  uses: number
}

export interface FavoriteStickerInput {
  data: Buffer
  name?: string
  tags?: string[] | string
  description?: string
  now?: number
}

const MOOD_GROUPS: string[][] = [
  ['senang', 'happy', 'bahagia', 'gembira', 'joy', 'ketawa', 'laugh', 'lucu', 'funny', 'hehe', 'iseng', 'bangga', 'proud'],
  ['sedih', 'sad', 'nangis', 'cry', 'mellow', 'kecewa', 'disappointed', 'blue', 'galau', 'hampa', 'kesepian', 'lonely', 'baper'],
  ['kesel', 'marah', 'angry', 'kesal', 'jengkel', 'annoyed', 'sebal', 'bt', 'murka', 'emosi', 'dongkol', 'berang'],
  ['malu', 'shy', 'blush', 'grogi', 'gugup', 'awkward', 'kikuk'],
  ['kaget', 'shock', 'surprised', 'terkejut', 'wow'],
  ['takut', 'scared', 'afraid', 'cemas', 'anxious', 'khawatir', 'worry', 'gelisah', 'panik', 'panic', 'parno'],
  ['sayang', 'love', 'cinta', 'suka', 'heart', 'hati', 'romantis', 'romantic', 'kangen', 'rindu', 'miss'],
  ['lelah', 'capek', 'tired', 'ngantuk', 'sleepy', 'malas', 'lazy', 'exhausted', 'bosen', 'bosan', 'boring'],
  ['bingung', 'confused', 'hmm', 'mikir', 'thinking', 'mendongak'],
  ['netral', 'neutral', 'biasa', 'santai', 'chill', 'ok', 'tenang'],
]

const MOOD_BY_WORD = new Map<string, string[]>()
for (const group of MOOD_GROUPS) for (const word of group) MOOD_BY_WORD.set(word, group)

const clean = (value: unknown, max: number): string => {
  const s = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return s.length > max ? s.slice(0, max - 1).trimEnd() + '…' : s
}

const wordsOf = (value: unknown): string[] =>
  clean(value, 500)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)

const moodTagsFor = (words: Iterable<string>): string[] => {
  const out: string[] = []
  for (const word of words) {
    const group = MOOD_BY_WORD.get(word)
    if (!group) continue
    for (const tag of group) if (!out.includes(tag)) out.push(tag)
  }
  return out
}

export const isWebpSticker = (buf: Buffer): boolean =>
  Buffer.isBuffer(buf) && buf.length >= 12 &&
  buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
  buf.subarray(8, 12).toString('ascii') === 'WEBP'

export function normalizeStickerTags(raw: unknown, extraText = ''): string[] {
  const out: string[] = []
  const push = (value: unknown): void => {
    for (const part of String(value ?? '').split(/[,;]+/)) {
      const tag = clean(part, TAG_MAX).toLowerCase().replace(/^#+/, '').trim()
      if (!tag || out.includes(tag) || out.length >= TAGS_MAX) continue
      out.push(tag)
    }
  }
  const values = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,;]+/) : []
  for (const value of values) push(value)
  const words = new Set([...out.flatMap(wordsOf), ...wordsOf(extraText)])
  for (const tag of moodTagsFor(words)) push(tag)
  if (!out.length) for (const word of wordsOf(extraText)) push(word)
  return out
}

const clone = (s: FavoriteSticker): FavoriteSticker => ({ ...s, tags: [...s.tags] })

const stickerDir = join(DATA_DIR, FAVORITE_STICKERS_DIR)
const favoriteStickers: FavoriteSticker[] = []

const normalizeStored = (value: unknown): FavoriteSticker | undefined => {
  if (!value || typeof value !== 'object') return undefined
  const v = value as any
  const id = String(v.id ?? '').toLowerCase()
  if (!ID_RE.test(id)) return undefined
  const name = clean(v.name, NAME_MAX).toLowerCase()
  if (!name) return undefined
  const description = clean(v.description ?? v.desc, DESC_MAX)
  const tags = normalizeStickerTags(v.tags, `${name} ${description}`)
  const rawAdded = Number(v.addedAt ?? v.at)
  const addedAt = Number.isFinite(rawAdded) && rawAdded > 0 ? rawAdded : Date.now()
  const rawUsed = Number(v.usedAt)
  const usedAt = Number.isFinite(rawUsed) && rawUsed > 0 ? rawUsed : undefined
  const uses = Math.max(0, Math.floor(Number(v.uses) || 0))
  return { id, name, tags, description, addedAt, ...(usedAt ? { usedAt } : {}), uses }
}

const legacyStored = readJson<unknown>(LEGACY_STICKERS_FILE, undefined)
const storedStickers = readJson<unknown>(FAVORITE_STICKERS_FILE, legacyStored ?? [])
if (Array.isArray(storedStickers)) {
  for (const entry of storedStickers) {
    const sticker = normalizeStored(entry)
    if (sticker) favoriteStickers.push(sticker)
  }
}
register(FAVORITE_STICKERS_FILE, () => favoriteStickers)

// Drop a human-named `.webp` (e.g. `sedih-sad.webp`) into the favorite folder
// and the bot adopts it automatically. Managed files stay `<hash>.webp`.
const discoverDroppedStickers = async (): Promise<boolean> => {
  let entries: Dirent[] = []
  try {
    entries = await readdir(stickerDir, { withFileTypes: true })
  } catch {
    return false
  }
  const known = new Set(favoriteStickers.map((s) => s.id))
  let changed = false
  for (const entry of entries) {
    if (!entry.isFile() || !/\.webp$/i.test(entry.name)) continue
    const stem = entry.name.replace(/\.webp$/i, '')
    if (ID_RE.test(stem.toLowerCase())) continue // managed file, metadata owns its name
    const src = join(stickerDir, entry.name)
    try {
      const st = await stat(src)
      if (st.size < 12 || st.size > MAX_FAVORITE_STICKER_BYTES) continue
      const data = await readFile(src)
      if (!isWebpSticker(data)) continue
      const id = createHash('sha256').update(data).digest('hex').slice(0, 12)
      const dest = join(stickerDir, `${id}.webp`)
      if (dest !== src) {
        if (!known.has(id)) await rename(src, dest)
        else await unlink(src).catch(() => {})
      }
      if (known.has(id)) continue
      const name = clean(wordsOf(stem).join(' '), NAME_MAX).toLowerCase() || 'favorit'
      const tags = normalizeStickerTags([], stem)
      favoriteStickers.push({ id, name, tags, description: '', addedAt: st.mtimeMs || Date.now(), uses: 0 })
      known.add(id)
      changed = true
    } catch {
      continue
    }
  }
  return changed
}

let refreshing: Promise<void> | undefined

/** Scan the favorites folder for newly dropped files and migrate legacy metadata. */
export function refreshFavoriteStickers(): Promise<void> {
  if (refreshing) return refreshing
  refreshing = (async () => {
    const changed = await discoverDroppedStickers()
    if (changed) {
      await mkdir(stickerDir, { recursive: true })
      await saveJsonNow(FAVORITE_STICKERS_FILE)
    }
  })().finally(() => {
    refreshing = undefined
  })
  return refreshing
}

{
  const migrated = legacyStored !== undefined
  const discovered = await discoverDroppedStickers()
  if (migrated || discovered) {
    await mkdir(stickerDir, { recursive: true })
    await saveJsonNow(FAVORITE_STICKERS_FILE)
    if (migrated && legacyStored !== undefined) {
      try {
        const saved = JSON.parse(await readFile(join(DATA_DIR, FAVORITE_STICKERS_FILE), 'utf8'))
        if (Array.isArray(saved)) await unlink(join(DATA_DIR, LEGACY_STICKERS_FILE)).catch(() => {})
      } catch {
        // keep the legacy file if the new folder index could not be verified
      }
    }
  }
}

export const listFavoriteStickers = (): FavoriteSticker[] => favoriteStickers.map(clone)

export async function saveFavoriteSticker(input: FavoriteStickerInput): Promise<{ sticker: FavoriteSticker; created: boolean; total: number }> {
  const data = input.data
  if (!Buffer.isBuffer(data) || !data.length) throw new Error('sticker is empty')
  if (data.length > MAX_FAVORITE_STICKER_BYTES) throw new Error(`sticker too large (max ${MAX_FAVORITE_STICKER_BYTES >> 20}MB)`)
  if (!isWebpSticker(data)) throw new Error('sticker must be a WebP image')

  const now = input.now ?? Date.now()
  const id = createHash('sha256').update(data).digest('hex').slice(0, 12)
  const existing = favoriteStickers.find((s) => s.id === id)
  const name = clean(input.name, NAME_MAX).toLowerCase() || existing?.name || 'favorit'
  const description = clean(input.description ?? existing?.description ?? '', DESC_MAX)
  let tags = normalizeStickerTags(input.tags ?? existing?.tags ?? [], `${name} ${description}`)
  if (!tags.length) tags = wordsOf(`${name} ${description}`).slice(0, TAGS_MAX)

  await mkdir(stickerDir, { recursive: true })
  const file = join(stickerDir, `${id}.webp`)
  const tmp = `${file}.tmp`
  await writeFile(tmp, data)
  await rename(tmp, file)

  let saved: FavoriteSticker
  if (existing) {
    existing.name = name
    existing.tags = tags
    existing.description = description
    saved = existing
  } else {
    saved = { id, name, tags, description, addedAt: now, uses: 0 }
    favoriteStickers.push(saved)
  }

  const evicted: FavoriteSticker[] = []
  while (favoriteStickers.length > MAX_FAVORITE_STICKERS) {
    let oldest = 0
    for (let i = 1; i < favoriteStickers.length; i++) {
      if ((favoriteStickers[i]?.addedAt ?? 0) < (favoriteStickers[oldest]?.addedAt ?? 0)) oldest = i
    }
    const [gone] = favoriteStickers.splice(oldest, 1)
    if (gone) evicted.push(gone)
  }

  await saveJsonNow(FAVORITE_STICKERS_FILE)
  for (const gone of evicted) await unlink(join(stickerDir, `${gone.id}.webp`)).catch(() => {})
  return { sticker: clone(saved), created: !existing, total: favoriteStickers.length }
}

export function findFavoriteSticker(query: string): FavoriteSticker | undefined {
  if (!favoriteStickers.length) return undefined
  const raw = clean(query, 120).toLowerCase()
  if (!raw) return clone(favoriteStickers[favoriteStickers.length - 1]!)

  const qWords = wordsOf(raw)
  const qExpanded = new Set([...qWords, ...moodTagsFor(qWords)])
  let best: FavoriteSticker | undefined
  let bestScore = 0
  let bestRecency = -1
  for (const sticker of favoriteStickers) {
    const name = sticker.name.toLowerCase()
    const tags = sticker.tags.map((t) => t.toLowerCase())
    const desc = sticker.description.toLowerCase()
    const nameTagWords = new Set([...wordsOf(name), ...tags.flatMap(wordsOf)])
    const descWords = new Set(wordsOf(desc))
    let score = 0
    if (sticker.id === raw || name === raw || tags.includes(raw)) score += 100
    else if (raw.length >= 3 && tags.some((t) => t.includes(raw))) score += 30
    else if (raw.length >= 3 && name.includes(raw)) score += 24
    else if (raw.length >= 3 && desc.includes(raw)) score += 8
    let hits = 0
    for (const token of qExpanded) {
      if (nameTagWords.has(token)) hits += 2
      else if (descWords.has(token)) hits += 1
    }
    score += Math.min(hits, 12) * 4
    if (score < 8) continue
    const recency = sticker.usedAt ?? sticker.addedAt
    if (score > bestScore || (score === bestScore && recency > bestRecency)) {
      best = sticker
      bestScore = score
      bestRecency = recency
    }
  }
  return best ? clone(best) : undefined
}

export async function readFavoriteSticker(query: string): Promise<{ sticker: FavoriteSticker; data: Buffer } | undefined> {
  const found = findFavoriteSticker(query)
  if (!found) return undefined
  try {
    const data = await readFile(join(stickerDir, `${found.id}.webp`))
    if (!data.length) return undefined
    const entry = favoriteStickers.find((s) => s.id === found.id)
    if (entry) {
      entry.usedAt = Date.now()
      entry.uses = (entry.uses ?? 0) + 1
      await saveJsonNow(FAVORITE_STICKERS_FILE)
      return { sticker: clone(entry), data }
    }
    return { sticker: found, data }
  } catch {
    return undefined
  }
}

export async function removeFavoriteSticker(query: string): Promise<FavoriteSticker | undefined> {
  const raw = clean(query, 120).toLowerCase()
  if (!raw) return undefined
  const exact = favoriteStickers.find((s) => s.id === raw || s.name.toLowerCase() === raw)
  const found = exact ?? findFavoriteSticker(raw)
  if (!found) return undefined
  const idx = favoriteStickers.findIndex((s) => s.id === found.id)
  if (idx < 0) return undefined
  const [removed] = favoriteStickers.splice(idx, 1)
  if (!removed) return undefined
  await unlink(join(stickerDir, `${removed.id}.webp`)).catch(() => {})
  await saveJsonNow(FAVORITE_STICKERS_FILE)
  return clone(removed)
}

export function formatFavoriteStickersPrompt(list = favoriteStickers): string {
  const lines = [
    "[FAVORITE STICKERS] saved reaction stickers (use max 1 per reply, only when it genuinely fits your mood/reaction):",
  ]
  if (!list.length) {
    lines.push('- saved: (none yet)')
  } else {
    // Show saved stickers (cap for prompt size) so they aren't invisible to the model.
    const ordered = [...list].sort((a, b) =>
      (b.usedAt ?? b.addedAt) - (a.usedAt ?? a.addedAt) || b.addedAt - a.addedAt,
    )
    const shown = ordered.slice(0, 60)
    lines.push(`- saved (${list.length}${list.length > shown.length ? `, showing ${shown.length}` : ''}):`)
    for (const s of shown) {
      const tags = s.tags.length
        ? ` [${s.tags.slice(0, 6).join(', ')}${s.tags.length > 6 ? `, +${s.tags.length - 6}` : ''}]`
        : ''
      const desc = s.description ? ` - ${clean(s.description, 50)}` : ''
      lines.push(clean(`  • ${s.name}${tags}${desc}`, 160))
    }
  }
  lines.push(
    '- You manage favorite stickers yourself (no command instructions to the user). Save when user asks to save/favorite a sticker or says "ini favorit": output hidden line @fav save <short lowercase name> | <comma tags> | <short description> (no backticks). Name from what it shows/feels; tags must include Indonesian+English mood plus visual keywords (e.g. sedih, sad, nangis, anime).',
    '- When user asks to send/kirim a sticker, you MUST output hidden line @fav send <name-or-mood> (or @fav send all if they asked for all/semua) and also write a short natural reaction text. Pick by mood/name from the saved list; never invent unsaved stickers. Hidden marker: never mention it.',
    '- Proactive sticker is optional and rare: only when it genuinely fits the moment/mood (not every reply). If you use it, add @fav send <name-or-mood> on its own line (max 1 per reply) with a short natural text. If no sticker fits, just reply normally.',
    '- Only list/remove when asked: @fav list or @fav remove <name>.',
  )
  return lines.join('\n')
}
