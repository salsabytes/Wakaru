import { fetchWithTimeout } from './http.ts'

export interface LyricsResult {
  title: string
  artist: string
  album: string
  lyrics: string
}

interface LrclibItem {
  trackName?: string
  artistName?: string
  albumName?: string
  plainLyrics?: string | null
  instrumental?: boolean
}

const UA = 'WakaruBot/1.4 (https://github.com/salsabytes/Wakaru)'

const norm = (s: string): string =>
  s
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()

// "judul - artis" dan "artis - judul" sama-sama diterima, sisanya pencarian bebas
export const parseLyricsQuery = (text: string): { title: string; artist: string; query: string } => {
  const query = text.trim().replace(/\s+/g, ' ')
  const [a, b] = query.split(/\s+-\s+/, 2)
  return b ? { title: a, artist: b, query } : { title: query, artist: '', query }
}

// hasil search LRCLIB sering dobel dan ada yang judulnya "(Official Music Video)",
// jadi yang dipilih yang judul/artisnya paling pas, bukan asal urutan pertama
export const pickLyrics = (items: LrclibItem[], title: string, artist: string): LyricsResult | null => {
  const usable = items.filter((i) => i.trackName && i.plainLyrics?.trim() && !i.instrumental)
  if (!usable.length) return null
  const wantTitle = norm(title)
  const wantArtist = norm(artist)
  const score = (i: LrclibItem): number => {
    const t = norm(i.trackName ?? '')
    const a = norm(i.artistName ?? '')
    let s = 0
    if (t === wantTitle || t === wantArtist) s += 4
    else if (wantTitle && (t.includes(wantTitle) || wantTitle.includes(t))) s += 2
    if (wantArtist && (a === wantArtist || a === wantTitle)) s += 3
    else if (wantArtist && (a.includes(wantArtist) || wantArtist.includes(a))) s += 1
    if (/official|music video|lyric video/i.test(i.trackName ?? '')) s -= 1
    return s
  }
  const best = [...usable].sort((x, y) => score(y) - score(x))[0]
  return {
    title: best.trackName ?? title,
    artist: best.artistName ?? '',
    album: best.albumName ?? '',
    lyrics: (best.plainLyrics ?? '').trim(),
  }
}

// null = nggak nemu, throw = jaringan/API bermasalah (pola sama kayak wiki)
export const searchLyrics = async (text: string): Promise<LyricsResult | null> => {
  const { title, artist, query } = parseLyricsQuery(text)
  const res = await fetchWithTimeout(`https://lrclib.net/api/search?q=${encodeURIComponent(query)}`, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    timeout: 15_000,
  })
  if (!res.ok) throw new Error(`lrclib http ${res.status}`)
  const items = (await res.json()) as LrclibItem[]
  return Array.isArray(items) ? pickLyrics(items, title, artist) : null
}
