import { fetchWithTimeout } from './http.ts'

export interface CosplayPhoto {
  imageUrl: string
  sourceUrl: string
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
export const searchCosplay = async (query: string): Promise<CosplayPhoto[]> => {
  const tags = ['cosplay_photo', 'rating:general', 'sort:random']
  // kata kunci dijadikan tag, spasi diganti garis bawah seperti tag aslinya
  // bintang di akhir biar tag berawalan nama itu ikut ketemu
  const name = query.toLowerCase().replace(/\s+/g, '_')
  if (name) tags.push(`${name}*`)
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
  // hasil kosong dibalas badan kosong, bukan json
  const text = await res.text()
  const items = (text ? JSON.parse(text) : []) as SafebooruItem[]
  return items.flatMap((m): CosplayPhoto[] => {
    const imageUrl = m.sample_url || m.file_url || ''
    if (!m.id || !imageUrl || m.rating !== 'general') return []
    const postTags = (m.tags ?? '').split(/\s+/)
    if (!postTags.includes('cosplay_photo')) return []
    // wildcard bisa nyasar ke nama lain, mis. rem ke remilia_scarlet;
    // yang diterima cuma tag persis nama itu atau nama sebagai kata utuh
    if (name && !postTags.some((t) => t === name || t.startsWith(`${name}_`))) return []
    // sumber asli kadang kosong, pakai halaman postingannya saja
    const sourceUrl = m.source || `https://safebooru.org/index.php?page=post&s=view&id=${m.id}`
    return [{ imageUrl, sourceUrl }]
  })
}
