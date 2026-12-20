import { UA, fetchBuffer } from './http.ts'

// the direct+meta contract every media endpoint speaks: one JSON shape for
// singles, carousels, and story trays â€” per-item CDN links, never buffers
export interface WakafyItem {
  index: number
  kind: string
  status: string
  cdn_url?: string
  reason?: string
}

export interface WakafyMeta {
  title?: string
  kind?: string
  items?: WakafyItem[]
  error?: string
  // single-file shortcut some endpoints return instead of items[]
  // (fb share links: {direct:true, direct_url, kind:"video", title})
  direct?: boolean
  direct_url?: string
}

export type WakafyMedia = { type: 'video' | 'image' | 'audio'; buf: Buffer; url: string }
export type WakafyLink = { type: WakafyMedia['type']; url: string }

// Frames emitted by stream-capable ext plugins (ai-chat live=true).
// Image hit returned by AI search-capable plugins.
export interface WakafyImage { url: string; title?: string; page_url?: string; thumbnail_url?: string }
export interface WakafyStreamEvent {
  delta?: string
  reset?: string
  image?: WakafyImage
  images?: WakafyImage[]
  done?: boolean
  text?: string
  error?: string
}

const mediaType = (kind?: string): WakafyMedia['type'] => (kind === 'audio' ? 'audio' : kind === 'video' ? 'video' : 'image')

// Pull the message out of {"error":"..."} bodies. They can hold escaped quotes
// or newlines, and fetchBuffer may cut them short.
const jsonError = (snippet: string): string => {
  const strict = snippet.match(/"error"\s*:\s*"((?:[^"\\]|\\.)*)"/)?.[1]
  if (strict !== undefined) {
    try {
      return JSON.parse(`"${strict}"`) as string
    } catch {
      return strict
    }
  }
  const partial = snippet.match(/"error"\s*:\s*"([\s\S]+)/)?.[1]
  if (!partial) return ''
  // Drop the stack trace, then unescape the quotes.
  return partial
    .split(/\\[nr]/)[0]
    .replace(/\\(["\\/])/g, '$1')
    .replace(/\\+$/, '')
    .trim()
}

// tiny SDK for our own API â€” auth, errors, and titles handled once here,
// callers just pick json (metadata), file (bytes), or media (link â†’ files)
export const wakafy = {
  // point at local dev server with WAKAFY_BASE=http://localhost:8080
  base: process.env.WAKAFY_BASE || 'https://api.wakafy.store',

  // public free key by design (unlimited tier, no signup) â€” set
  // WAKAFY_API_KEY only when you own a personal key
  get key(): string {
    return process.env.WAKAFY_API_KEY || '@waka:alpha'
  },

  url(path: string, params: Record<string, string | undefined> = {}): string {
    const q = Object.entries(params)
      .filter((e): e is [string, string] => e[1] !== undefined)
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('&')
    return `${this.base}${path}${q ? `?${q}` : ''}`
  },

  headers(): Record<string, string> {
    return { Authorization: `Bearer ${this.key}`, 'User-Agent': UA }
  },

  error(status: number, snippet: string): Error {
    // Server errors arrive as {"error": "..."}.
    // Unwrap it so humans see the message, not raw JSON/HTML.
    const html = /<html|<!doctype/i.test(snippet)
    const htmlMsg = html
      ? (snippet.match(/<h1[^>]*>([^<]+)</i)?.[1] || snippet.match(/<title[^>]*>([^<]+)</i)?.[1] || '').trim()
      : ''
    const msg = htmlMsg || jsonError(snippet) || (html ? '' : snippet)
    switch (status) {
      case 400:
        return new Error(msg || 'bad url')
      case 401:
        return new Error('wakafy: unauthorized (cek WAKAFY_API_KEY)')
      case 413:
        return new Error(msg || 'video too long/large')
      case 429:
        return new Error('wakafy: daily quota exceeded, resets 00:00 UTC')
      case 502:
      case 503:
      case 504:
        return new Error(`wakafy: http ${status}${msg ? ` (${msg})` : ' (server down/timeout)'}`)
      default:
        // 404 carries the server's message (gone post, private, throttled)
        return new Error(msg ? `wakafy: ${msg}` : `download http ${status}`)
    }
  },

  async json<T>(path: string, params: Record<string, string | undefined> = {}, opts: { timeout?: number } = {}): Promise<T> {
    const res = await fetch(this.url(path, params), {
      headers: this.headers(),
      signal: AbortSignal.timeout(opts.timeout ?? 60_000),
    })
    if (!res.ok) {
      const snippet = await res.text().then((t) => t.slice(0, 500)).catch(() => '')
      throw this.error(res.status, snippet)
    }
    return res.json() as Promise<T>
  },

  // POST a JSON body (ext plugins / AI). Callers cap the body size themselves:
  // /v1/ext rejects anything over 256 KB.
  async jsonPost<T>(path: string, body: unknown, opts: { timeout?: number; signal?: AbortSignal } = {}): Promise<T> {
    const res = await fetch(this.url(path), {
      method: 'POST',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: opts.signal
        ? AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeout ?? 60_000)])
        : AbortSignal.timeout(opts.timeout ?? 60_000),
    })
    if (!res.ok) {
      const snippet = await res.text().then((t) => t.slice(0, 500)).catch(() => '')
      throw this.error(res.status, snippet)
    }
    return res.json() as Promise<T>
  },

  // POST and consume the plugin's SSE frames ({delta}/{reset}/{done}/{error}).
  // Falls back to the normal JSON body when the server/plugin does not stream.
  async streamPost(
    path: string,
    body: unknown,
    opts: { timeout?: number; onEvent?: (ev: WakafyStreamEvent) => void; signal?: AbortSignal } = {},
  ): Promise<{ text: string; images?: WakafyImage[] }> {
    const res = await fetch(this.url(path), {
      method: 'POST',
      headers: { ...this.headers(), 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal: opts.signal
        ? AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeout ?? 120_000)])
        : AbortSignal.timeout(opts.timeout ?? 120_000),
    })
    if (!res.ok) {
      const snippet = await res.text().then((t) => t.slice(0, 500)).catch(() => '')
      throw this.error(res.status, snippet)
    }
    const ct = (res.headers.get('content-type') || '').toLowerCase()
    if (!ct.includes('text/event-stream') || !res.body) {
      const data = (await res.json().catch(() => null)) as { text?: string; images?: WakafyImage[] } | null
      const text = String(data?.text || '').trim()
      if (!text) throw new Error('ai: empty response')
      const images = Array.isArray(data?.images) ? data.images : undefined
      opts.onEvent?.({ done: true, text, ...(images?.length ? { images } : {}) })
      return { text, ...(images?.length ? { images } : {}) }
    }

    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    let acc = ''
    let final = ''
    let err = ''
    // Collect unique image results as they arrive in the stream.
    const images: WakafyImage[] = []
    const seen = new Set<string>()
    const pushImage = (img?: WakafyImage) => {
      const url = String(img?.url || '').trim()
      if (!url || seen.has(url)) return
      seen.add(url)
      images.push({ url, ...(img?.title ? { title: img.title } : {}), ...(img?.page_url ? { page_url: img.page_url } : {}), ...(img?.thumbnail_url ? { thumbnail_url: img.thumbnail_url } : {}) })
    }
    const handle = (line: string): void => {
      if (!line.startsWith('data:')) return
      const raw = line.slice(5).trim()
      if (!raw || raw === '[DONE]') return
      let ev: WakafyStreamEvent
      try {
        ev = JSON.parse(raw) as WakafyStreamEvent
      } catch {
        return
      }
      if (ev.error) err = String(ev.error)
      if (typeof ev.reset === 'string') acc = ev.reset
      if (typeof ev.delta === 'string') acc += ev.delta
      if (ev.image) pushImage(ev.image)
      if (Array.isArray(ev.images)) for (const img of ev.images) pushImage(img)
      if (ev.done) final = String(ev.text ?? acc)
      opts.onEvent?.(ev)
    }
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        let i: number
        while ((i = buf.indexOf('\n')) >= 0) {
          handle(buf.slice(0, i).replace(/\r$/, ''))
          buf = buf.slice(i + 1)
        }
      }
      buf += dec.decode()
      if (buf) handle(buf.replace(/\r$/, ''))
    } finally {
      reader.releaseLock()
    }
    const text = (final || acc).trim()
    if (err) throw new Error(err)
    if (!text) throw new Error('ai: empty response')
    return { text, ...(images.length ? { images } : {}) }
  },

  async file(
    path: string,
    params: Record<string, string | undefined> = {},
    opts: { strip?: RegExp; timeout?: number; maxBytes?: number; method?: 'GET' | 'POST' } = {},
  ): Promise<{ buf: Buffer; title: string }> {
    // title starts as the source url, upgraded from response headers when present
    let title = params.url ?? ''
    try {
      const method = opts.method ?? 'GET'
      const headers = this.headers()
      let url: string
      let body: string | undefined
      if (method === 'POST') {
        url = this.url(path)
        headers['Content-Type'] = 'application/json'
        body = JSON.stringify(Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined)))
      } else {
        url = this.url(path, params)
      }
      const buf = await fetchBuffer(url, {
        method,
        body,
        headers,
        timeout: opts.timeout,
        maxBytes: opts.maxBytes,
        onHeaders: (h) => {
          const name = h.get('x-media-title') ?? h.get('content-disposition')?.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i)?.[1]
          if (name) {
            try {
              title = decodeURIComponent(name)
            } catch {
              title = name
            }
            // filenames arrive as "Title.mp4" â€” strip the ext so it reads as a caption
            if (opts.strip) title = title.replace(opts.strip, '')
          }
        },
      })
      return { buf, title }
    } catch (err) {
      // fetchBuffer throws raw "download http N" â€” translate via the friendly mapping above
      const m = (err as Error)?.message?.match(/^download http (\d+)(?:: ([\s\S]*))?$/)
      throw m ? this.error(Number(m[1]), m[2] ?? '') : err
    }
  },

  // the easy one: link in â†’ files out. resolves via direct+meta (CDN links,
  // no bytes proxied through our server), then pulls each item straight
  // from the edge. one failed item never kills the rest; earlier items win
  // the total-bytes budget.
  async media(
    path: string,
    rawUrl: string,
    opts: { label?: string; timeout?: number; concurrency?: number; maxTotalMB?: number } = {},
  ): Promise<{ title: string; media: WakafyMedia[] }> {
    const label = opts.label ?? 'media'
    const meta = await this.json<WakafyMeta>(path, { url: rawUrl, direct: '1', meta: '1' }, { timeout: opts.timeout })
    // unavailable entries (private items etc.) carry a reason, not a link
    const items = meta.items?.filter((it) => it.status === 'ok' && it.cdn_url) ?? []
    // single-file shortcut: some endpoints answer {direct_url} instead of {items[]}
    if (!items.length && meta.direct_url) {
      items.push({ index: 0, kind: meta.kind ?? 'video', status: 'ok', cdn_url: meta.direct_url })
    }
    if (!items.length) throw new Error(`${label}: ${meta.items?.[0]?.reason ?? meta.error ?? JSON.stringify(meta).slice(0, 300)}`)
    const title = (meta.title || rawUrl).slice(0, 500)
    const concurrency = opts.concurrency ?? 4
    const maxTotal = (opts.maxTotalMB ?? 40) * 1024 * 1024
    const media: WakafyMedia[] = []
    let total = 0
    for (let i = 0; i < items.length; i += concurrency) {
      const batch = await Promise.allSettled(
        items.slice(i, i + concurrency).map(async (it) => ({
          type: mediaType(it.kind),
          url: it.cdn_url!,
          // CDN links need no auth â€” no server hop (! is safe: filtered for cdn_url above)
          buf: await fetchBuffer(it.cdn_url!, { headers: { 'User-Agent': UA } }),
        })),
      )
      for (const r of batch) {
        if (r.status !== 'fulfilled') continue
        total += r.value.buf.length
        if (total > maxTotal) continue
        media.push(r.value)
      }
    }
    if (!media.length) throw new Error(`${label}: download failed`)
    return { title, media }
  },

  // Resolve CDN links without downloading.
  // Used when WhatsApp/Baileys fetches the image itself (e.g. carousel).
  async links(
    path: string,
    rawUrl: string,
    opts: { label?: string; timeout?: number } = {},
  ): Promise<{ title: string; media: WakafyLink[] }> {
    const label = opts.label ?? 'media'
    const meta = await this.json<WakafyMeta>(path, { url: rawUrl, direct: '1', meta: '1' }, { timeout: opts.timeout })
    const items = meta.items?.filter((it) => it.status === 'ok' && it.cdn_url) ?? []
    if (!items.length && meta.direct_url) {
      items.push({ index: 0, kind: meta.kind ?? 'video', status: 'ok', cdn_url: meta.direct_url })
    }
    if (!items.length) throw new Error(`${label}: ${meta.items?.[0]?.reason ?? meta.error ?? JSON.stringify(meta).slice(0, 300)}`)
    return {
      title: (meta.title || rawUrl).slice(0, 500),
      media: items.map((it) => ({ type: mediaType(it.kind), url: it.cdn_url! })),
    }
  },

  // no-auth liveness check â€” first thing to run when switching bases
  async ping(): Promise<boolean> {
    try {
      const res = await fetch(`${this.base}/healthz`, { signal: AbortSignal.timeout(10_000) })
      return res.ok
    } catch {
      return false
    }
  },
}

// connectivity + key check in one command:
//   WAKAFY_SELFTEST=1 node src/lib/api/wakafy.ts
if (process.env.WAKAFY_SELFTEST) {
  const custom = !!process.env.WAKAFY_API_KEY
  const ok = await wakafy.ping()
  console.log(`wakafy base=${wakafy.base} key=${custom ? 'custom WAKAFY_API_KEY' : 'built-in @waka:alpha (public free key)'} reachable=${ok}`)
  if (!ok) throw new Error('wakafy: API unreachable')
  // prove the key itself is accepted, not just the server alive
  const me = await wakafy.json<{ display_name?: string; plan?: string }>('/v1/auth/me')
  console.log(`wakafy login as=${me.display_name ?? '?'} plan=${me.plan ?? '?'} (forest = unlimited free key)`)
  // let sockets drain first â€” instant exit trips a libuv teardown race on Windows
  await new Promise((r) => setTimeout(r, 200))
  process.exit(0)
}
