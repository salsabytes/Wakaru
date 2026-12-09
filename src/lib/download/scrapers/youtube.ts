import { UA, withRetry } from '../../api/http.ts'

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

export async function searchYouTube(query: string): Promise<YtResult[]> {
  try {
    const results = await innertubeSearch(query)
    if (results.length) return results
  } catch {
    /* fall through to the page scrape below */
  }
  // redirect: 'manual' — under bursts, YouTube 302s to google.com/sorry (rate limit).
  // Following it loops into an opaque fetch error. Throw instead, so withRetry retries.
  const text = await withRetry(async () => {
    const res = await fetch(`https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`, {
      headers: {
        'User-Agent': UA,
        'Accept-Language': 'en-US,en;q=0.9',
        Cookie: 'CONSENT=YES+cb.20240101-00-p0.en+FX+111; SOCS=CAI',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(25_000),
    })
    if (res.status >= 300) throw new Error(`youtube search http ${res.status} (rate limited — coba lagi sebentar)`)
    if (!res.ok) throw new Error(`youtube search http ${res.status}`)
    return res.text()
  }, { retries: 2, delayMs: 1500 })
  const blob = text.match(/var ytInitialData = ({[\s\S]*?});<\/script>/)?.[1]
  if (!blob) throw new Error('youtube: no search data')
  let j: any
  try {
    j = JSON.parse(blob)
  } catch {
    throw new Error('youtube: bad search data')
  }
  return parseYtSearch(j)
}
