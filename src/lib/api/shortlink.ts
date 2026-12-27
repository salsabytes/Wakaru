import { fetchWithTimeout } from './http.ts'

const UA = 'WakaruBot/1.4 (https://github.com/salsabytes/Wakaru)'

// hanya http/https yang diterima, sisanya null biar perintah balas usage
export const parseShortlinkUrl = (text: string): string | null => {
  const raw = text.trim().split(/\s+/)[0] ?? ''
  try {
    const u = new URL(raw)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null
  } catch {
    return null
  }
}

// TinyURL api-create tanpa API key, balasannya teks polos URL pendek;
// throw = gagal jaringan/API, sama seperti wiki/lirik
export const shortenUrl = async (url: string): Promise<string> => {
  const res = await fetchWithTimeout(`https://tinyurl.com/api-create.php?url=${encodeURIComponent(url)}`, {
    headers: { 'User-Agent': UA },
    timeout: 15_000,
  })
  if (!res.ok) throw new Error(`tinyurl http ${res.status}`)
  const short = (await res.text()).trim()
  if (!/^https:\/\/tinyurl\.com\/\S+$/.test(short)) throw new Error('tinyurl balasan tidak valid')
  return short
}
