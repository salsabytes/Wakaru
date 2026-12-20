import { cfg } from '../config.ts'
import { fetchWithTimeout } from './http.ts'
import { logger } from '../logger.ts'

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

export const hasAdultTag = (tags: string[]): boolean =>
  tags.some((tag) => ADULT_TAGS.has(tag.trim().toLowerCase()))

// safe mode drops anything adult-tagged even when the upstream claims it is
// safe (Lolicon r18=0 still leaks R-18-tagged works); --r18 keeps only adult
export const filterRating = (works: PixivWork[], r18: boolean): PixivWork[] =>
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

// anti-duplicate is per chat only: the same work may still appear in another
// group, it just should not repeat back-to-back in the chat that saw it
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

const loliconSearch = async (q: PixivQuery): Promise<PixivWork[]> => {
  const base = cfg('pixivLoliconApi', 'https://api.lolicon.app').replace(/\/$/, '')
  // Lolicon matches tags, not free text, so the query words become tags;
  // fall back to the first word, then to untagged, when that is too narrow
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

interface HibiIllust {
  id?: number
  title?: string
  x_restrict?: number
  user?: { name?: string }
  tags?: Array<{ name?: string; translated_name?: string | null }>
  image_urls?: { large?: string; medium?: string }
  meta_single_page?: { original_image_url?: string }
}

const hibiSearch = async (q: PixivQuery): Promise<PixivWork[]> => {
  const base = cfg('pixivHibiApi', 'https://hibiapi.getloli.com/api').replace(/\/$/, '')
  const word = [q.query, ...q.tags].filter(Boolean).join(' ')
  const params = new URLSearchParams({ word })
  const json = await getJSON<{ illusts?: HibiIllust[] }>(`${base}/search?${params}`)
  const works = (json.illusts ?? []).flatMap((item): PixivWork[] => {
    const imageUrl = item.image_urls?.large || item.image_urls?.medium || item.meta_single_page?.original_image_url || ''
    if (!item.id || !imageUrl) return []
    const tags = (item.tags ?? []).flatMap((tag) => [tag.name, tag.translated_name].filter((t): t is string => !!t))
    return [{
      pid: item.id,
      title: item.title || 'Pixiv',
      author: item.user?.name || '',
      tags,
      adult: (item.x_restrict ?? 0) > 0,
      imageUrl,
      pageUrl: `https://www.pixiv.net/artworks/${item.id}`,
    }]
  })
  return filterRating(works, q.r18)
}

// Lolicon is the primary source; HibiAPI only runs when Lolicon errors or
// returns nothing usable, so a dead primary never breaks the command
export const searchPixiv = async (q: PixivQuery): Promise<PixivWork[]> => {
  try {
    const works = await loliconSearch(q)
    if (works.length) return works
    logger.warn('pixiv: lolicon returned no usable works, trying hibiapi')
  } catch (e) {
    logger.warn('pixiv: lolicon failed, trying hibiapi:', (e as Error).message)
  }
  return hibiSearch(q)
}
