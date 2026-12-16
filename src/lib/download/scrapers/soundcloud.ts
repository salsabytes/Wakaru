import { UA, fetchBuffer, fetchWithTimeout, withRetry } from '../../api/http.ts'

// client_id is embedded in the page hydration JSON (apiClient.id) — scraped once, cached with a TTL
import { classifyError, ScraperError } from './errors.ts'
import { getCachedDownload, setCachedDownload } from './cache.ts'

let scClientId: { id: string; at: number } | null = null
const CLIENT_ID_TTL = 6 * 60 * 60 * 1000

const apiGet = async (path: string, clientId: string): Promise<any> => {
  const res = await withRetry(async () => {
    const r = await fetchWithTimeout(`https://api-v2.soundcloud.com/${path}&client_id=${clientId}`, {
      headers: { 'User-Agent': UA },
      timeout: 30_000,
    })
    return r
  })
  if (res.status === 401) throw new ScraperError('soundcloud: client_id rejected', { type: 'expired', platform: 'soundcloud' })
  if (!res.ok) throw new ScraperError(`soundcloud: api http ${res.status}`, { type: 'network', platform: 'soundcloud' })
  return res.json().catch(() => null)
}

async function clientId(): Promise<string> {
  const cached = scClientId && Date.now() - scClientId.at < CLIENT_ID_TTL
  if (cached) return scClientId!.id
  const res = await fetchWithTimeout('https://soundcloud.com/', { headers: { 'User-Agent': UA }, timeout: 30_000 })
  const html = await res.text()
  const id = html.match(/\{"hydratable":"apiClient","data":\{"id":"([A-Za-z0-9]+)"/)?.[1]
  if (!id) throw new ScraperError('soundcloud: no client_id on page', { type: 'unknown', platform: 'soundcloud' })
  scClientId = { id, at: Date.now() }
  return id
}

// pick the full-quality progressive stream; SNIP tracks only expose a 30s preview — still usable
function progressiveUrl(track: any): { url: string; snipped: boolean } | undefined {
  const t = (track?.media?.transcodings ?? []).find(
    (x: any) => x.format?.protocol === 'progressive' && /mpeg|opus/.test(x.format?.mime_type ?? ''),
  )
  return t ? { url: t.url, snipped: !!t.snipped } : undefined
}

// HLS transcoding with AAC-in-mp4 segments (used when a track has no progressive stream)
function hlsUrl(track: any): string | undefined {
  const list: any[] = track?.media?.transcodings ?? []
  const hls = list.filter(
    (x: any) =>
      x.format?.protocol === 'hls' &&
      /audio\/mp4|mp4a/i.test(x.format?.mime_type ?? '') &&
      !/mpegurl/i.test(x.format?.mime_type ?? ''),
  )
  const pick = hls.find((x) => x.quality === 'sq') ?? hls[0]
  return pick?.url
}

// fetches an HLS media playlist (init.mp4 + .m4s segments) and joins it into one fMP4 buffer
async function fetchHlsFmp4(url: string): Promise<Buffer> {
  const headers = { 'User-Agent': UA, Referer: 'https://soundcloud.com/' }
  const getText = async (u: string): Promise<string> => {
    const r = await fetchWithTimeout(u, { headers, timeout: 30_000 })
    if (!r.ok) throw new ScraperError(`soundcloud: hls http ${r.status}`, { type: 'network', platform: 'soundcloud' })
    return r.text()
  }
  let playlistUrl = url
  let text = await getText(playlistUrl)
  if (/#EXT-X-STREAM-INF/.test(text)) {
    const lines = text.split(/\r?\n/).map((l) => l.trim())
    let best = -1
    let bestUri = ''
    for (let i = 0; i < lines.length - 1; i++) {
      const m = lines[i].match(/^#EXT-X-STREAM-INF:.*BANDWIDTH=(\d+)/)
      if (!m || !lines[i + 1] || lines[i + 1].startsWith('#')) continue
      const bw = Number(m[1])
      if (bw > best) {
        best = bw
        bestUri = lines[i + 1]
      }
    }
    if (!bestUri) throw new ScraperError('soundcloud: empty hls master playlist', { type: 'notfound', platform: 'soundcloud' })
    playlistUrl = new URL(bestUri, playlistUrl).toString()
    text = await getText(playlistUrl)
  }
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  if (lines.some((l) => l.startsWith('#EXT-X-KEY:') && !/METHOD=NONE/.test(l))) {
    throw new ScraperError('soundcloud: encrypted hls stream is not supported', { type: 'unsupported', platform: 'soundcloud' })
  }
  const mapUri = lines.find((l) => l.startsWith('#EXT-X-MAP:'))?.match(/URI="([^"]+)"/)?.[1]
  const segs = lines.filter((l) => !l.startsWith('#'))
  if (!mapUri || !segs.length) {
    throw new ScraperError('soundcloud: hls playlist has no fMP4 segments', { type: 'notfound', platform: 'soundcloud' })
  }
  const fetchPart = (uri: string) =>
    withRetry(() => fetchBuffer(new URL(uri, playlistUrl).toString(), { headers, timeout: 60_000 }), { retries: 1 })
  const parts: Buffer[] = [await fetchPart(mapUri)]
  const PARALLEL = 4
  for (let i = 0; i < segs.length; i += PARALLEL) {
    parts.push(...(await Promise.all(segs.slice(i, i + PARALLEL).map(fetchPart))))
  }
  return Buffer.concat(parts)
}

const streamUrl = async (transcodingUrl: string, cid: string): Promise<string> => {
  const stepRes = await withRetry(async () => {
    const r = await fetchWithTimeout(`${transcodingUrl}?client_id=${cid}`, {
      headers: { 'User-Agent': UA },
      timeout: 30_000,
    })
    return r
  })
  if (!stepRes.ok) throw new ScraperError(`soundcloud: stream http ${stepRes.status}`, { type: 'network', platform: 'soundcloud' })
  const step: any = await stepRes.json().catch(() => null)
  const cdn = step?.url
  if (!cdn) throw new ScraperError('soundcloud: stream link failed', { type: 'unknown', platform: 'soundcloud' })
  return cdn
}

export async function downloadSoundCloud(rawUrl: string): Promise<{ buf: Buffer; title: string }> {
  if (!/soundcloud\.com\//i.test(rawUrl)) throw new ScraperError('soundcloud: not a SoundCloud link', { type: 'unsupported', platform: 'soundcloud' })
  const cached = getCachedDownload(rawUrl)
  if (cached?.directUrl) {
    try {
      const buf = await fetchBuffer(cached.directUrl, { headers: { 'User-Agent': UA, Referer: 'https://soundcloud.com/' }, timeout: 60_000 })
      return { buf, title: cached.title || rawUrl }
    } catch {}
  }
  try {
    const cid = await clientId()
    const track = await apiGet(`resolve?url=${encodeURIComponent(rawUrl)}`, cid)
    if (!track || track.kind !== 'track') throw new ScraperError('soundcloud: not a track link (sets not supported yet)', { type: 'unsupported', platform: 'soundcloud' })
    if (track.policy === 'BLOCK') throw new ScraperError('soundcloud: track is blocked (geo-restricted or private)', { type: 'blocked', platform: 'soundcloud' })
    const artist = track.user?.username
    const title = [track.title, artist && artist !== track.title ? ` by ${artist}` : ''].join('')
    const prog = progressiveUrl(track)
    if (prog) {
      const cdn = await streamUrl(prog.url, cid)
      const buf = await fetchBuffer(cdn, { headers: { 'User-Agent': UA, Referer: 'https://soundcloud.com/' }, timeout: 60_000 })
      setCachedDownload(rawUrl, { directUrl: cdn, title, platform: 'soundcloud' })
      return { buf, title }
    }
    // Many tracks now only expose HLS (AAC fMP4) — assemble segments; the
    // sender remuxes fragmented MP4 to a standard M4A before sending.
    const hls = hlsUrl(track)
    if (!hls) throw new ScraperError('soundcloud: no playable stream — track may be private or deleted', { type: 'notfound', platform: 'soundcloud' })
    const playlist = await streamUrl(hls, cid)
    const buf = await fetchHlsFmp4(playlist)
    return { buf, title }
  } catch (e) {
    throw classifyError(e, 'soundcloud')
  }
}

if (process.env.SOUNDCLOUD_SELFTEST) {
  const track = {
    kind: 'track',
    title: 'What\'s Luv?',
    policy: 'ALLOW',
    user: { username: 'iskeymusic' },
    media: {
      transcodings: [
        { format: { protocol: 'hls', mime_type: 'audio/mp4; codecs="mp4a.40.2"' }, url: 'https://x/hls' },
        { format: { protocol: 'progressive', mime_type: 'audio/mpeg' }, url: 'https://x/prog', snipped: false },
      ],
    },
  }
  const p = progressiveUrl(track)!
  if (!p.url.endsWith('/prog') || p.snipped) throw new Error('progressiveUrl pick fail')
  if (!hlsUrl(track)?.endsWith('/hls')) throw new Error('hlsUrl pick fail')
  if (hlsUrl({ media: { transcodings: [{ format: { protocol: 'hls', mime_type: 'audio/mpegurl' }, url: 'https://x/bad' }] } })) {
    throw new Error('hlsUrl mpegurl reject fail')
  }
  const snipped = progressiveUrl({ media: { transcodings: [{ format: { protocol: 'progressive', mime_type: 'audio/mpeg' }, snipped: true }] } })!
  if (!snipped.snipped) throw new Error('progressiveUrl snipped fail')
  if (progressiveUrl({ media: { transcodings: [{ format: { protocol: 'hls', mime_type: 'audio/mpeg' } }] } })) {
    throw new Error('progressiveUrl hls-only fail')
  }
  console.log('soundcloud self-check ok')
  process.exit(0)
}
