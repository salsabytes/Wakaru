import { fetchWithTimeout } from './http.ts'

export interface TranslateResult {
  text: string
  from: string
  to: string
}

const UA = 'WakaruBot/1.4 (https://github.com/salsabytes/Wakaru)'

// kode bahasa tujuan di awal teks: "ja halo" -> { to: 'ja', text: 'halo' }
// tanpa kode, tujuan bawaan bahasa Indonesia
export const parseTranslateArgs = (input: string): { to: string; text: string } => {
  const trimmed = input.trim().replace(/\s+/g, ' ')
  const m = trimmed.match(/^([a-z]{2}(?:-[a-z]{2})?)\s+(.+)$/i)
  if (!m) return { to: 'id', text: trimmed }
  return { to: m[1].toLowerCase(), text: m[2] }
}

interface GtxResponse {
  0?: [string, string][] | null
  2?: string
}

// endpoint gtx publik Google Translate, tanpa API key
export const translateText = async (text: string, to: string): Promise<TranslateResult | null> => {
  const url =
    'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&dt=t' +
    `&tl=${encodeURIComponent(to)}&q=${encodeURIComponent(text)}`
  const res = await fetchWithTimeout(url, { headers: { 'user-agent': UA } })
  if (!res.ok) return null
  const data = (await res.json()) as GtxResponse
  const parts = data[0]
  if (!parts?.length) return null
  const translated = parts.map((p) => p[0]).join('').trim()
  if (!translated) return null
  return { text: translated, from: data[2] ?? 'auto', to }
}
