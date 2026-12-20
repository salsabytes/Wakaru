import { cfg } from '../config.ts'
import { fetchWithTimeout } from './http.ts'

export interface PixivWork {
  pid: number
  title: string
  author: string
  tags: string[]
  adult: boolean
  imageUrl: string
  pageUrl: string
}

export interface PixivQuery {
  query: string
  r18: boolean
  tags: string[]
  count: number
}

const ADULT_TAGS = new Set(['r-18', 'r-18g', 'r18', 'r18g'])

const hasAdultTag = (tags: string[]): boolean =>
  tags.some((tag) => ADULT_TAGS.has(tag.trim().toLowerCase()))

// mode aman tetap buang yang bertag R-18, soalnya Lolicon r18=0 masih bocor
// kalau --r18 kebalikannya, cuma ambil yang dewasa
const filterRating = (works: PixivWork[], r18: boolean): PixivWork[] =>
  works.filter((w) => (r18 ? w.adult || hasAdultTag(w.tags) : !w.adult && !hasAdultTag(w.tags)))

export const parsePixivArgs = (text: string): PixivQuery => {
  const words = text.trim().split(/\s+/).filter(Boolean)
  const query: string[] = []
  const tags: string[] = []
  let r18 = false
  let count = 5
  for (let i = 0; i < words.length; i++) {
    const word = words[i]
    const [flag, inline] = word.split(/=(.*)/s, 2) as [string, string | undefined]
    const value = () => inline ?? words[++i] ?? ''
    if (flag === '--r18') r18 = true
    else if (flag === '--aman' || flag === '--safe') r18 = false
    else if (flag === '--tag' || flag === '--genre') {
      const tag = value().trim()
      if (tag) tags.push(tag)
    } else if (flag === '--jumlah' || flag === '--count' || flag === '-n') {
      const n = Math.round(Number(value()))
      if (Number.isFinite(n)) count = Math.min(10, Math.max(1, n))
    } else query.push(word)
  }
  return { query: query.join(' '), r18, tags, count }
}

// anti duplikat per chat saja, grup lain tetap boleh dapat gambar yang sama
const seenByChat = new Map<string, Map<number, number>>()
const SEEN_TTL_MS = 10 * 60_000

export const filterUnseen = (chat: string, works: PixivWork[], now = Date.now()): PixivWork[] => {
  const seen = seenByChat.get(chat)
  if (!seen) return works
  for (const [pid, at] of seen) if (now - at > SEEN_TTL_MS) seen.delete(pid)
  return works.filter((w) => !seen.has(w.pid))
}

export const rememberSeen = (chat: string, works: PixivWork[], now = Date.now()): void => {
  let seen = seenByChat.get(chat)
  if (!seen) seenByChat.set(chat, (seen = new Map()))
  for (const w of works) seen.set(w.pid, now)
}

const getJSON = async <T>(url: string): Promise<T> => {
  const res = await fetchWithTimeout(url, {
    headers: { Accept: 'application/json' },
    timeout: 20_000,
  })
  if (!res.ok) throw new Error(`pixiv http ${res.status}`)
  return (await res.json()) as T
}

interface LoliconItem {
  pid?: number
  title?: string
  author?: string
  r18?: boolean
  tags?: string[]
  urls?: { original?: string; regular?: string }
}

// sumbernya Lolicon saja, tidak pakai sumber lain
export const searchPixiv = async (q: PixivQuery): Promise<PixivWork[]> => {
  const base = cfg('pixivLoliconApi', 'https://api.lolicon.app').replace(/\/$/, '')
  // Lolicon carinya pakai tag, jadi kata kuncinya dijadikan tag dulu
  // kalau hasilnya kurang, coba kata pertama saja lalu tanpa tag
  const keywordTags = q.query.toLowerCase().split(/\s+/).filter(Boolean)
  const attempts = [ [...q.tags, ...keywordTags], [...q.tags, ...keywordTags.slice(0, 1)], q.tags ]
  const tried = new Set<string>()
  for (const attempt of attempts) {
    const key = attempt.join('\n')
    if (tried.has(key)) continue
    tried.add(key)
    const params = new URLSearchParams({ r18: q.r18 ? '1' : '0', num: '20' })
    for (const tag of attempt) params.append('tag', tag)
    const json = await getJSON<{ error?: string; data?: LoliconItem[] }>(`${base}/setu/v2?${params}`)
    if (json.error) throw new Error(`lolicon: ${json.error}`)
    const works = (json.data ?? []).flatMap((item): PixivWork[] => {
      const imageUrl = item.urls?.regular || item.urls?.original || ''
      if (!item.pid || !imageUrl) return []
      return [{
        pid: item.pid,
        title: item.title || 'Pixiv',
        author: item.author || '',
        tags: item.tags ?? [],
        adult: !!item.r18,
        imageUrl,
        pageUrl: `https://www.pixiv.net/artworks/${item.pid}`,
      }]
    })
    const filtered = filterRating(works, q.r18)
    if (filtered.length >= q.count || attempt === attempts[attempts.length - 1]) return filtered
  }
  return []
}

