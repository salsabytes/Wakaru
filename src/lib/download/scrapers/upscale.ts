import { UA } from '../../api/http.ts'

const BASE = 'https://wudysoft.my.id/api/tools/upscale'
const UPLOAD = 'https://wudysoft.my.id/api/tools/upload'
// Keep the JSON base64 body under the 1MB Next.js API limit.
const POST_MAX = 750 * 1024

type Lane = {
  field: string
  timeout: number
  params?: (scale: number) => Record<string, string | number>
}

const LANES = {
  v44: { field: 'image', timeout: 40_000 },
  v22: { field: 'imageUrl', timeout: 40_000 },
  // v7 only takes a data URL in the JSON body; type 1 is 4x, type 2 is 2x.
  v7: { field: 'url', timeout: 45_000, params: (scale: number) => ({ type: scale >= 4 ? 1 : 2, level: 'low' }) },
  // v31 needs a reachable http URL; result is an array of URLs.
  v31: { field: 'imageUrl', timeout: 45_000, params: () => ({ mode: 'upscale' }) },
  // v38 is the slow, 429-prone last resort.
  v38: { field: 'image', timeout: 60_000, params: (scale: number) => ({ upscale_factor: scale >= 4 ? '4x' : '2x' }) },
} satisfies Record<string, Lane>

type LaneName = keyof typeof LANES
type Step = { path: LaneName; via: 'data' | 'url' }

const stepsFor = (size: number): Step[] => size <= POST_MAX
  ? [
      { path: 'v44', via: 'data' },
      { path: 'v22', via: 'data' },
      { path: 'v7', via: 'data' },
      { path: 'v44', via: 'url' },
      { path: 'v22', via: 'url' },
      { path: 'v31', via: 'url' },
      { path: 'v38', via: 'url' },
      { path: 'v38', via: 'data' },
    ]
  : [
      { path: 'v44', via: 'url' },
      { path: 'v22', via: 'url' },
      { path: 'v31', via: 'url' },
      { path: 'v38', via: 'url' },
    ]

const imageKind = (b: Buffer): 'png' | 'jpeg' | 'webp' | undefined => {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
    && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg'
  if (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF'
    && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp'
  return undefined
}

const mimeOf = (kind: ReturnType<typeof imageKind>) =>
  kind === 'png' ? 'image/png' : kind === 'webp' ? 'image/webp' : 'image/jpeg'

const snippet = (b: Buffer) => {
  const s = b.toString('utf8', 0, Math.min(b.length, 120)).replace(/\s+/g, ' ').trim()
  return s ? ` (${s})` : ''
}

// wudysoft upload returns { result: url } for Tmpfiles/Pomf2.
const uploadTo = async (buf: Buffer, host: string): Promise<string> => {
  const kind = imageKind(buf)
  const ext = kind === 'png' ? 'png' : kind === 'webp' ? 'webp' : 'jpg'
  const form = new FormData()
  form.append('file', new Blob([new Uint8Array(buf)], { type: mimeOf(kind) }), `image.${ext}`)
  form.append('host', host)
  const res = await fetch(`${UPLOAD}?host=${host}`, {
    method: 'POST',
    headers: { 'User-Agent': UA },
    body: form,
    signal: AbortSignal.timeout(45_000),
  })
  const text = await res.text().catch(() => '')
  if (!res.ok) throw new Error(`http ${res.status}`)
  let data: any
  try { data = JSON.parse(text) } catch { throw new Error('bad json') }
  const r = data?.result
  const url = typeof r === 'string' ? r : r?.url ?? r?.file_url
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw new Error('no url')
  return url
}

const pickUrl = (value: unknown): string | undefined => {
  if (typeof value === 'string') return /^(https?:\/\/|data:image\/)/i.test(value) ? value : undefined
  if (!value || typeof value !== 'object') return undefined
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = pickUrl(item)
      if (hit) return hit
    }
    return undefined
  }
  const obj = value as Record<string, unknown>
  for (const key of ['file_url', 'fileUrl', 'url', 'result', 'download_url', 'data']) {
    const hit = pickUrl(obj[key])
    if (hit) return hit
  }
  return undefined
}

const fetchImage = async (url: string, timeout: number): Promise<Buffer> => {
  if (url.startsWith('data:image/')) {
    const comma = url.indexOf(';base64,')
    if (comma < 0) throw new Error('result data url is not base64')
    const out = Buffer.from(url.slice(comma + 8), 'base64')
    if (!imageKind(out)) throw new Error('result not an image')
    return out
  }
  const res = await fetch(url, {
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(timeout),
  })
  if (!res.ok) throw new Error(`result http ${res.status}`)
  const out = Buffer.from(await res.arrayBuffer())
  if (!imageKind(out)) throw new Error('result not an image')
  return out
}

// Sniff magic bytes because some lanes send a wrong Content-Type or JSON.
const readOutput = async (res: Response, timeout: number): Promise<Buffer> => {
  const body = Buffer.from(await res.arrayBuffer())
  if (!res.ok) throw new Error(`http ${res.status}${snippet(body)}`)
  if (imageKind(body)) return body
  let data: any
  try { data = JSON.parse(body.toString('utf8')) } catch { throw new Error(`not an image${snippet(body)}`) }
  const url = pickUrl(data?.result ?? data?.data ?? data)
  if (!url) throw new Error(`no image url${snippet(body)}`)
  return fetchImage(url, timeout)
}

export async function upscaleImage(buf: Buffer, scale = 2): Promise<Buffer> {
  const dataUrl = `data:${mimeOf(imageKind(buf))};base64,${buf.toString('base64')}`

  // Upload lazily and once per call; Pomf2 is the slower backup host.
  let uploadUrl: Promise<string> | undefined
  const getUploadUrl = () => (uploadUrl ??= (async () => {
    const errs: string[] = []
    for (const host of ['Tmpfiles', 'Pomf2']) {
      try {
        return await uploadTo(buf, host)
      } catch (err) {
        errs.push(`${host}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    throw new Error(`upload failed (${errs.join('; ')})`)
  })())

  const errors: string[] = []
  for (const step of stepsFor(buf.length)) {
    const lane: Lane = LANES[step.path]
    try {
      const extra = lane.params?.(scale) ?? {}
      let res: Response
      if (step.via === 'data') {
        res = await fetch(`${BASE}/${step.path}`, {
          method: 'POST',
          headers: { 'User-Agent': UA, 'Content-Type': 'application/json', Accept: '*/*' },
          body: JSON.stringify({ [lane.field]: dataUrl, ...extra }),
          signal: AbortSignal.timeout(lane.timeout),
        })
      } else {
        const query = new URLSearchParams({ [lane.field]: await getUploadUrl() })
        for (const [k, v] of Object.entries(extra)) query.set(k, String(v))
        res = await fetch(`${BASE}/${step.path}?${query}`, {
          headers: { 'User-Agent': UA, Accept: '*/*' },
          signal: AbortSignal.timeout(lane.timeout),
        })
      }
      return await readOutput(res, lane.timeout)
    } catch (err) {
      errors.push(`${step.path}${step.via === 'url' ? '(url)' : ''}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  throw new Error(`upscale: all lanes failed (${errors.join('; ')})`)
}

if (process.env.UPSCALE_SELFTEST) {
  const { readFileSync } = await import('node:fs')
  const buf = readFileSync(process.argv[2])
  const scale = Number(process.argv[3]) || 2
  const out = await upscaleImage(buf, scale)
  const kind = imageKind(out)
  if (!kind) throw new Error('upscale: output is not a png/jpeg/webp')
  console.log(`upscale self-check ok: ${buf.length} -> ${out.length} bytes (${kind}, scale ${scale})`)
  process.exit(0)
}
