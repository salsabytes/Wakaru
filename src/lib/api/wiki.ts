import { execFile } from 'node:child_process'

export interface WikiResult {
  title: string
  extract: string
  url: string
}

const WIKI_UA = 'WakaruBot/1.4 (https://github.com/salsabytes/Wakaru)'
const TIMEOUT_MS = 12_000

const curlJSON = (u: string): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(
      'curl',
      ['-fsSL', '--compressed', '--max-time', String(Math.ceil(TIMEOUT_MS / 1000)), '-A', WIKI_UA, '-H', 'Accept: application/json', u],
      { encoding: 'utf8', timeout: TIMEOUT_MS + 3_000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) reject(new Error(`curl ${(stderr || err.message).trim().slice(0, 180)}`))
        else resolve(stdout)
      },
    )
  })

// fetch first (retry transient), then shell curl as a fallback for hosts where
// Node's fetch/DNS path is blocked but the VPS can still reach Wikipedia.
const getJSON = async <T>(u: string): Promise<T> => {
  let fetchErr: unknown
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(u, {
        headers: { 'User-Agent': WIKI_UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      if (res.ok) return (await res.json()) as T
      fetchErr = new Error(`wikipedia http ${res.status}`)
      if (res.status < 500 && res.status !== 429) break
    } catch (err) {
      fetchErr = err
    }
    if (attempt === 0) await new Promise((r) => setTimeout(r, 300))
  }
  try {
    return JSON.parse(await curlJSON(u)) as T
  } catch (err) {
    const a = (fetchErr as Error)?.message ?? String(fetchErr)
    const b = (err as Error)?.message ?? String(err)
    throw new Error(`${a}; ${b}`)
  }
}

const decodeEntities = (s: string): string =>
  s
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/\s+/g, ' ')
    .trim()

// Primary lane: action API search returns top hit + 3-sentence plain extract + canonical url.
const actionAPI = async (sub: string, query: string): Promise<WikiResult | null> => {
  const u = `https://${sub}.wikipedia.org/w/api.php?action=query&format=json&generator=search&gsrsearch=${encodeURIComponent(query)}&gsrlimit=1&prop=extracts%7Cinfo&exintro&explaintext&exsentences=3&redirects=1&inprop=url`
  const j = await getJSON<{
    query?: { pages?: Record<string, { title?: string; extract?: string; fullurl?: string }> | Array<{ title?: string; extract?: string; fullurl?: string }> }
  }>(u)
  const pages = j.query?.pages
  const p = Array.isArray(pages) ? pages[0] : pages ? Object.values(pages)[0] : undefined
  if (!p?.title || !p.extract) return null
  return { title: p.title, extract: p.extract, url: p.fullurl ?? '' }
}

// Fallback lane: official Wikimedia API on a different hostname, then the
// REST summary endpoint (or the search excerpt when summary is unavailable).
const restAPI = async (sub: string, query: string): Promise<WikiResult | null> => {
  const searchURL = `https://api.wikimedia.org/core/v1/wikipedia/${sub}/search/page?q=${encodeURIComponent(query)}&limit=1`
  const j = await getJSON<{
    pages?: Array<{ key?: string; title?: string; excerpt?: string; description?: string }>
  }>(searchURL)
  const p = j.pages?.[0]
  if (!p?.title && !p?.key) return null
  const key = p.key || p.title || ''
  let title = p.title || key
  let extract = ''
  let url = `https://${sub}.wikipedia.org/wiki/${encodeURIComponent(key)}`
  try {
    const s = await getJSON<{
      title?: string
      extract?: string
      content_urls?: { desktop?: { page?: string } }
    }>(`https://${sub}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(key)}`)
    if (s.extract) {
      extract = s.extract
      title = s.title || title
      url = s.content_urls?.desktop?.page || url
    }
  } catch {
    // summary is best-effort; excerpt/description below still answer
  }
  if (!extract) {
    const excerpt = decodeEntities(p.excerpt ?? '')
    const desc = decodeEntities(p.description ?? '')
    extract = excerpt || desc
  }
  if (!extract) return null
  return { title, extract, url }
}

const lookup = async (sub: string, query: string): Promise<WikiResult | null> => {
  try {
    const r = await actionAPI(sub, query)
    if (r) return r
  } catch (firstErr) {
    try {
      return await restAPI(sub, query)
    } catch (err) {
      const a = (firstErr as Error)?.message ?? String(firstErr)
      const b = (err as Error)?.message ?? String(err)
      throw new Error(`${a}; fallback: ${b}`)
    }
  }
  return null
}

// bot lang doubles as wiki subdomain; null = no article, throw = network down
export const searchWiki = async (query: string, lang: string): Promise<WikiResult | null> => {
  const sub = /^[a-z]{2,3}$/.test(lang) ? lang : 'en'
  try {
    return await lookup(sub, query)
  } catch (err) {
    if (sub === 'en') throw err
    try {
      return await lookup('en', query)
    } catch (err2) {
      const a = (err as Error)?.message ?? String(err)
      const b = (err2 as Error)?.message ?? String(err2)
      throw new Error(`wikipedia unreachable (${sub}: ${a}; en: ${b})`)
    }
  }
}

if (process.env.WIKI_SELFTEST) {
  const r = await searchWiki('jakarta', 'id')
  if (!r?.title.includes('Jakarta') || !r.extract || !r.url.includes('wikipedia.org')) {
    throw new Error('wiki id fail')
  }
  const f = await restAPI('id', 'jakarta')
  if (!f?.title.includes('Jakarta') || !f.extract || !f.url.includes('wikipedia.org')) {
    throw new Error('wiki fallback fail')
  }
  if (await searchWiki('zzzzzqqqqqnonexistent', 'id')) throw new Error('wiki empty fail')
  console.log('wiki self-check ok')
  process.exit(0)
}
