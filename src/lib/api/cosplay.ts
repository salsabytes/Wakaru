import { fetchWithTimeout } from './http.ts'

export interface CosplayPhoto {
  id: number
  imageUrl: string
  sourceUrl: string
}

export interface CosplayQuery {
  query: string
  count: number
  help: boolean
}

export const parseCosplayArgs = (text: string): CosplayQuery => {
  const words = text.trim().split(/\s+/).filter(Boolean)
  const query: string[] = []
  let count = 3
  let help = false
  for (let i = 0; i < words.length; i++) {
    const word = words[i]
    const [flag, inline] = word.split(/=(.*)/s, 2) as [string, string | undefined]
    const value = () => inline ?? words[++i] ?? ''
    if (flag === '--help' || flag === '-h') help = true
    else if (flag === '--jumlah' || flag === '--count' || flag === '-n') {
      const n = Math.round(Number(value()))
      if (Number.isFinite(n)) count = Math.min(10, Math.max(1, n))
    } else query.push(word)
  }
  return { query: query.join(' '), count, help }
}

interface SafebooruItem {
  id?: number
  rating?: string
  tags?: string
  file_url?: string
  sample_url?: string
  source?: string
}

// ambil foto cosplay acak yang aman saja, ratingnya disaring ulang di sini
// biar tidak ada yang lolos kalau hasil dari server berubah
export const searchCosplay = async (q: CosplayQuery): Promise<CosplayPhoto[]> => {
  const tags = ['cosplay_photo', 'rating:general', 'sort:random']
  // kata kunci dijadikan tag, spasi diganti garis bawah seperti tag aslinya
  if (q.query) tags.push(q.query.toLowerCase().replace(/\s+/g, '_'))
  const params = new URLSearchParams({
    page: 'dapi',
    s: 'post',
    q: 'index',
    json: '1',
    limit: '30',
    tags: tags.join(' '),
  })
  const res = await fetchWithTimeout(`https://safebooru.org/index.php?${params}`, {
    headers: { Accept: 'application/json' },
    timeout: 20_000,
  })
  if (!res.ok) throw new Error(`cosplay http ${res.status}`)
  const items = (await res.json()) as SafebooruItem[]
  return items.flatMap((item): CosplayPhoto[] => {
    const imageUrl = item.sample_url || item.file_url || ''
    if (!item.id || !imageUrl || item.rating !== 'general') return []
    if (!(item.tags ?? '').split(/\s+/).includes('cosplay_photo')) return []
    // sumber asli kadang kosong, pakai halaman postingannya saja
    const sourceUrl = item.source || `https://safebooru.org/index.php?page=post&s=view&id=${item.id}`
    return [{ id: item.id, imageUrl, sourceUrl }]
  })
}
