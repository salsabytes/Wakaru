import { UA } from '../../api/http.ts'

export interface YtResult {
  id: string
  title: string
}

// YouTube A/B-tests its search renderer per request.
// Same query, random shape: videoRenderer XOR lockupViewModel.
// Parse both — or ~1 in 6 searches finds nothing.
const toResult = (item: any): YtResult | undefined => {
  const node = item?.richItemRenderer?.content ?? item
  const vr = node?.videoRenderer
  if (vr?.videoId) {
    const title = (vr.title?.runs?.map((r: any) => r?.text ?? '').join('') || vr.title?.simpleText || '').trim()
    return title ? { id: vr.videoId, title } : undefined
  }
  const lk = node?.lockupViewModel
  // Playlist/channel lockups share this shape. Only plain videos play here.
  if (lk?.contentId && (!lk.contentType || lk.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO') && /^[A-Za-z0-9_-]{11}$/.test(lk.contentId)) {
    const title = (lk.metadata?.lockupMetadataViewModel?.title?.content ?? '').trim()
    return title ? { id: lk.contentId, title } : undefined
  }
  return undefined
}

export function parseYtSearch(j: any): YtResult[] {
  const raws = j?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents ?? []
  const items = raws.flatMap((s: any) => s?.itemSectionRenderer?.contents ?? [])
  return items.map(toResult).filter((v: YtResult | undefined): v is YtResult => !!v).slice(0, 5)
}

// Public WEB client key. Embedded as INNERTUBE_API_KEY in every watch page.
const YT_API_KEY = 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8'
const YT_CLIENT_VERSION = '2.20261206.00.00'

// Same payload shape as the results page (parseYtSearch handles both).
// Why POST: small JSON vs 1.7MB of HTML, and no /sorry rate-limit
// redirect under burst traffic.
const innertubeSearch = async (query: string): Promise<YtResult[]> => {
  const res = await fetch(`https://www.youtube.com/youtubei/v1/search?key=${YT_API_KEY}`, {
    method: 'POST',
    headers: { 'User-Agent': UA, 'Content-Type': 'application/json' },
    body: JSON.stringify({ context: { client: { clientName: 'WEB', clientVersion: YT_CLIENT_VERSION, hl: 'en', gl: 'US' } }, query }),
    signal: AbortSignal.timeout(25_000),
  })
  if (!res.ok) throw new Error(`youtube search http ${res.status}`)
  return parseYtSearch(await res.json())
}

// --- search cache, throttle, circuit breaker ---
// YouTube rate-limits per IP, and bursts are the main trigger. Three cheap
// guards in front of every network search:
// - cache: repeated queries (the norm in groups) never hit the network twice
// - throttle: searches run one at a time, >=1s apart
// - breaker: after a /sorry redirect, stop scraping for 90s and fail fast
//   (serving stale cache when we have it) instead of hammering a locked door
const SEARCH_TTL = 15 * 60_000
const SEARCH_CACHE_MAX = 100
const SEARCH_GAP_MS = 1000
const LIMITED_MS = 90_000

const searchCache = new Map<string, { at: number; results: YtResult[] }>()
const inflight = new Map<string, Promise<YtResult[]>>()
let limitedUntil = 0
let lastSearchAt = 0
let searchQueue: Promise<unknown> = Promise.resolve()

const normQuery = (q: string): string => q.toLowerCase().replace(/\s+/g, ' ').trim()
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

const cacheSet = (key: string, results: YtResult[]): void => {
  searchCache.set(key, { at: Date.now(), results })
  while (searchCache.size > SEARCH_CACHE_MAX) searchCache.delete(searchCache.keys().next().value!)
}

const throttledSearch = <T>(fn: () => Promise<T>): Promise<T> => {
  const run = searchQueue.then(async () => {
    const wait = lastSearchAt + SEARCH_GAP_MS - Date.now()
    if (wait > 0) await sleep(wait)
    lastSearchAt = Date.now()
    return fn()
  })
  searchQueue = run.catch(() => {})
  return run
}

// Results-page scrape (fallback). Sent as Googlebot, like yt-search:
// YouTube serves crawlers a consistent page with no browser warnings.
// (Live A/B: identical status/parse results to Chrome UA — the rate limit
// itself is per-IP, so cache/throttle/breaker above stay the real guards.)
// redirect: 'manual' — under bursts, YouTube 302s to google.com/sorry (rate
// limit); following it loops into an opaque fetch error. A 3xx here means
// "back off": trip the breaker, don't retry.
const GOOGLEBOT_UA = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'
const scrapeSearch = async (query: string): Promise<YtResult[]> => {
  const delays = [2000, 5000]
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(`https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`, {
        headers: {
          'User-Agent': GOOGLEBOT_UA,
          'Accept-Language': 'en-US,en;q=0.9',
          Cookie: 'CONSENT=YES+cb.20240101-00-p0.en+FX+111; SOCS=CAI',
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(25_000),
      })
      if (res.status >= 300) {
        limitedUntil = Date.now() + LIMITED_MS
        throw new Error(`youtube search http ${res.status} (rate limited — coba lagi sebentar)`)
      }
      if (!res.ok) throw new Error(`youtube search http ${res.status}`)
      const text = await res.text()
      const blob = text.match(/var ytInitialData = ({[\s\S]*?});<\/script>/)?.[1]
      if (!blob) throw new Error('youtube: no search data')
      let j: any
      try {
        j = JSON.parse(blob)
      } catch {
        throw new Error('youtube: bad search data')
      }
      return parseYtSearch(j)
    } catch (err) {
      // Rate-limit and bad-data errors don't heal in 2s — retry only transient
      // fetch/5xx failures, with backoff + jitter.
      const msg = (err as Error).message
      if (attempt >= delays.length || /rate limited|no search data|bad search data/.test(msg)) throw err
      await sleep(delays[attempt] + Math.random() * 1000)
    }
  }
}

export async function searchYouTube(query: string): Promise<YtResult[]> {
  const key = normQuery(query)
  const hit = searchCache.get(key)
  if (hit && Date.now() - hit.at < SEARCH_TTL) return hit.results
  const pending = inflight.get(key)
  if (pending) return pending
  const run = throttledSearch(async (): Promise<YtResult[]> => {
    try {
      const results = await innertubeSearch(query)
      if (results.length) {
        limitedUntil = 0
        cacheSet(key, results)
        return results
      }
    } catch {
      /* fall through to the page scrape below */
    }
    if (Date.now() < limitedUntil) {
      // Locked out: stale results beat an error.
      const stale = searchCache.get(key)
      if (stale) return stale.results
      throw new Error('youtube search rate limited — coba lagi sebentar')
    }
    const results = await scrapeSearch(query)
    if (results.length) cacheSet(key, results)
    return results
  }).finally(() => inflight.delete(key))
  inflight.set(key, run)
  return run
}
