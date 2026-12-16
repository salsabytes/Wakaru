import { UA } from '../../api/http.ts'
import { downloadYouTube } from '../youtube-dl.ts'
import { searchYouTube } from './youtube.ts'

// Spotify is DRM — the full track can't be scraped. We read public metadata (title +
// artist) from the embed page, then find the same song on YouTube and download that.
const idOf = (rawUrl: string, kind: 'track' | 'album'): string | undefined =>
  rawUrl.match(new RegExp(`open\\.spotify\\.com\\/(?:intl-[a-z-]+\\/)?${kind}\\/([A-Za-z0-9]{22})`))?.[1]

export type SpotifyMeta =
  | { kind: 'track'; title: string; artist: string }
  | { kind: 'album'; title: string; artist: string; tracks: { title: string; artist: string }[] }

export async function spotifyMeta(rawUrl: string): Promise<SpotifyMeta> {
  const trackId = idOf(rawUrl, 'track')
  const albumId = idOf(rawUrl, 'album')
  if (!trackId && !albumId) throw new Error('spotify: not a Spotify link (track or album)')
  const res = await fetch(`https://open.spotify.com/embed/${trackId ? 'track' : 'album'}/${trackId ?? albumId}`, {
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(20_000),
  })
  if (!res.ok) throw new Error(`spotify: embed http ${res.status}`)
  const html = await res.text()
  const blob = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/)?.[1]
  let json: any
  try {
    json = blob ? JSON.parse(blob) : null
  } catch {
    json = null
  }
  const walk = (o: any, out: any[] = []): any[] => {
    if (!o || typeof o !== 'object') return out
    if (typeof o.name === 'string' && o.uri?.includes(trackId ? 'track' : 'album')) out.push(o)
    for (const v of Object.values(o)) walk(v, out)
    return out
  }
  const entity = json ? walk(json)[0] : undefined
  if (trackId) {
    const title = entity?.title || entity?.name
    const artist = entity?.artists?.[0]?.name
    if (!title || !artist) throw new Error('spotify: track metadata not found')
    return { kind: 'track', title, artist }
  }
  // album: entity.trackList has per-track title + artist (subtitle)
  const title = entity?.title || entity?.name
  const artist = entity?.subtitle || entity?.artists?.[0]?.name
  const tracks = (entity?.trackList ?? [])
    .filter((t: any) => t?.title)
    .map((t: any) => ({ title: t.title, artist: t.subtitle || artist || '' }))
  if (!title || !tracks.length) throw new Error('spotify: album metadata not found')
  return { kind: 'album', title, artist: artist || '', tracks }
}

const trackAudio = async (title: string, artist: string): Promise<Buffer> => {
  // quoted title — the exact song, not a cover/remix of the same name
  const results = await searchYouTube(`"${title}" ${artist}`)
  const first = results[0]
  if (!first) throw new Error(`spotify: no YouTube match for "${title}"`)
  const got = await downloadYouTube(`https://youtu.be/${first.id}`, 'audio')
  return got.buf
}

const WUDYSOFT = 'https://wudysoft.my.id'
const WUDYSOFT_DL_VERSIONS = [6, 4, 8] as const

const wudysoftGet = async (path: string): Promise<any> => {
  const res = await fetch(`${WUDYSOFT}${path}`, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) throw new Error(`spotify: wudysoft http ${res.status}`)
  return res.json().catch(() => null)
}

export const parseWudysoftSpotifySearch = (j: any): { url: string; title: string; artist: string } | null => {
  const items = j?.data?.tracks?.items
  if (!Array.isArray(items)) return null
  for (const t of items) {
    const id = typeof t?.id === 'string' && /^[A-Za-z0-9]{22}$/.test(t.id) ? t.id : ''
    const url = t?.external_urls?.spotify || (id ? `https://open.spotify.com/track/${id}` : '')
    const title = String(t?.name ?? '').trim()
    const artist = Array.isArray(t?.artists)
      ? t.artists.map((a: any) => String(a?.name ?? '').trim()).filter(Boolean).join(', ')
      : ''
    if (url && title) return { url, title, artist }
  }
  return null
}

const wudysoftSearch = async (query: string) =>
  parseWudysoftSpotifySearch(
    await wudysoftGet(`/api/search/spotify/v3?action=search&q=${encodeURIComponent(query)}`),
  )

const wudysoftTrack = async (rawUrl: string): Promise<{ buf: Buffer; title: string }> => {
  const id = rawUrl.match(/track\/([A-Za-z0-9]{22})/)?.[1]
  const url = id ? `https://open.spotify.com/track/${id}` : rawUrl
  let lastErr: unknown
  for (const version of WUDYSOFT_DL_VERSIONS) {
    try {
      const j = await wudysoftGet(`/api/download/spotify/v${version}?url=${encodeURIComponent(url)}`)
      const dl = j?.downloadUrl || j?.download?.audio
      if (!dl) throw new Error(j?.error || 'no download url')
      const res = await fetch(dl, {
        headers: { 'User-Agent': UA, Referer: `${WUDYSOFT}/` },
        signal: AbortSignal.timeout(60_000),
      })
      if (!res.ok) throw new Error(`spotify: wudysoft audio http ${res.status}`)
      const buf = Buffer.from(await res.arrayBuffer())
      const ct = (res.headers.get('content-type') || '').toLowerCase()
      const head = buf.subarray(0, 15).toString('utf8').toLowerCase()
      if (!buf.length || ct.includes('text/html') || head.startsWith('<!doctype') || head.startsWith('<html')) {
        throw new Error('spotify: wudysoft returned non-audio')
      }
      const title = String(j?.title ?? '').trim()
      const artist = String(j?.artist ?? '').trim()
      return { buf, title: title ? `${title}${artist ? ` by ${artist}` : ''}` : url }
    } catch (err) {
      lastErr = err
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('spotify: wudysoft download failed')
}

export async function downloadSpotify(rawUrl: string): Promise<{ media: { type: 'audio'; buf: Buffer }[]; title: string }> {
  if (!/^https?:\/\//i.test(rawUrl)) {
    const query = rawUrl.trim()
    if (!query) throw new Error('spotify: empty query')
    // Fast lane: YouTube search. Fallback: wudysoft Spotify search + download.
    try {
      const results = await searchYouTube(query)
      const first = results[0]
      if (!first) throw new Error(`spotify: no YouTube match for "${query}"`)
      const got = await downloadYouTube(`https://youtu.be/${first.id}`, 'audio')
      return { media: [{ type: 'audio', buf: got.buf }], title: first.title || got.title || query }
    } catch (fastErr) {
      try {
        const hit = await wudysoftSearch(query)
        if (hit) {
          const got = await wudysoftTrack(hit.url)
          return { media: [{ type: 'audio', buf: got.buf }], title: got.title }
        }
      } catch {
        // rethrow the fast-lane error below
      }
      throw fastErr
    }
  }
  const meta = await spotifyMeta(rawUrl)
  if (meta.kind === 'track') {
    try {
      const buf = await trackAudio(meta.title, meta.artist)
      return { media: [{ type: 'audio', buf }], title: `${meta.title} by ${meta.artist}` }
    } catch (fastErr) {
      try {
        const got = await wudysoftTrack(rawUrl)
        return { media: [{ type: 'audio', buf: got.buf }], title: got.title || `${meta.title} by ${meta.artist}` }
      } catch {
        throw fastErr
      }
    }
  }
  // album: sequential (RAM-friendly), skip tracks that fail so one miss doesn't kill the album
  const media: { type: 'audio'; buf: Buffer }[] = []
  for (const t of meta.tracks) {
    try {
      media.push({ type: 'audio', buf: await trackAudio(t.title, t.artist) })
    } catch {
      /* skip — keep the rest of the album */
    }
  }
  if (!media.length) throw new Error('spotify: album download failed')
  return { media, title: `${meta.title} by ${meta.artist} (${media.length}/${meta.tracks.length} tracks)` }
}

if (process.env.SPOTIFY_SELFTEST) {
  if (idOf('https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC', 'track') !== '4uLU6hMCjMI75M1A2tKUQC') {
    throw new Error('trackIdOf fail')
  }
  if (idOf('https://open.spotify.com/album/2noRn2Aes5aoNVsU6iWThc', 'album') !== '2noRn2Aes5aoNVsU6iWThc') {
    throw new Error('albumIdOf fail')
  }
  if (idOf('https://open.spotify.com/album/2noRn2Aes5aoNVsU6iWThc', 'track')) throw new Error('album should not match track')
  if (idOf('https://example.com/', 'track')) throw new Error('non-spotify should not match')
  const fixture = {
    props: { pageProps: { state: { data: { entity: {
      name: 'x', uri: 'spotify:track:abc', title: 'Never Gonna Give You Up',
      artists: [{ name: 'Rick Astley', uri: 'spotify:artist:x' }],
    } } } } },
  }
  const html = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(fixture)}</script>`
  const blob = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/)?.[1]
  if (!blob) throw new Error('selftest fixture fail')
  const json = JSON.parse(blob)
  const walk = (o: any, out: any[] = []): any[] => {
    if (!o || typeof o !== 'object') return out
    if (typeof o.name === 'string' && o.uri?.includes('track')) out.push(o)
    for (const v of Object.values(o)) walk(v, out)
    return out
  }
  const track = walk(json)[0]
  if (track?.title !== 'Never Gonna Give You Up' || track?.artists?.[0]?.name !== 'Rick Astley') {
    throw new Error('next-data walk fail')
  }
  const hit = parseWudysoftSpotifySearch({
    data: { tracks: { items: [{ id: '4uLU6hMCjMI75M1A2tKUQC', name: 'Never Gonna Give You Up', artists: [{ name: 'Rick Astley' }] }] } },
  })
  if (hit?.url !== 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC' || hit.artist !== 'Rick Astley') {
    throw new Error('wudysoft search parse fail')
  }
  if (parseWudysoftSpotifySearch({ status: 'error' })) throw new Error('wudysoft empty parse fail')
  console.log('spotify self-check ok')
  process.exit(0)
}
