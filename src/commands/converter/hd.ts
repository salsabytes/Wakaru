import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { logger } from '../../lib/logger.ts'
import { tx } from '../../lib/lang.ts'
import { isExpiredMedia } from '../../lib/wa/media.ts'
import { wakafy } from '../../lib/api/wakafy.ts'
import { UA } from '../../lib/api/http.ts'

const exec = promisify(execFile)

const BIN = join(
  import.meta.dirname, '..', '..', '..', 'bin',
  process.platform === 'win32' ? 'sticker.exe' : 'sticker',
)

const isImage = (t?: string) => t === 'imageMessage'

const UPLOAD = 'https://wudysoft.my.id/api/tools/upload'

const imageMime = (b: Buffer) =>
  b.length > 12 && b[0] === 0x89 && b[1] === 0x50 ? 'image/png'
    : b.length > 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP'
      ? 'image/webp'
      : 'image/jpeg'

const isImageBuf = (b: Buffer) =>
  (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47)
  || (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff)
  || (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP')

// Plugin input is capped at 4KB strings, so host the photo briefly and pass its URL.
const uploadTemp = async (buf: Buffer): Promise<string> => {
  const mime = imageMime(buf)
  const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg'
  const errs: string[] = []
  for (const host of ['Tmpfiles', 'Pomf2']) {
    try {
      const form = new FormData()
      form.append('file', new Blob([new Uint8Array(buf)], { type: mime }), `photo.${ext}`)
      const res = await fetch(`${UPLOAD}?host=${host}`, {
        method: 'POST',
        headers: { 'User-Agent': UA },
        body: form,
        signal: AbortSignal.timeout(45_000),
      })
      const data: any = await res.json().catch(() => null)
      const url = data?.result
      if (res.ok && typeof url === 'string' && /^https?:\/\//i.test(url)) return url
      throw new Error(`http ${res.status}`)
    } catch (err) {
      errs.push(`${host}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  throw new Error(`upload failed (${errs.join('; ')})`)
}

// API-based upscale through the image-upscaler wakafy plugin.
const upscaleApi = async (buf: Buffer): Promise<Buffer> => {
  const url = await uploadTemp(buf)
  const out = await wakafy.file(
    '/v1/salsabytes/image-upscaler',
    { image: url, scale: '2' },
    { timeout: 180_000 },
  )
  if (!isImageBuf(out.buf)) throw new Error('upscale: response is not an image')
  return out.buf
}

// Rust sidecar round-trip: temp dir + binary check are paid only when the API lane dies
async function upscaleLocal(buf: Buffer): Promise<Buffer | undefined> {
  if (!existsSync(BIN)) return undefined
  const dir = await mkdtemp(join(tmpdir(), 'wakaru-hd-'))
  try {
    const input = join(dir, 'photo.bin')
    const output = join(dir, 'hd.png')
    await writeFile(input, buf)
    await exec(BIN, ['hd', input, output], { timeout: 60_000 })
    return await readFile(output)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export default {
  name: 'hd',
  desc: 'upscale a photo 2x via image-upscaler API (Rust fallback)',
  aliases: ['remini', 'upscale'],
  cooldown: 5,
  run: async (ctx: CommandContext) => {
    const media = isImage(ctx.mtype)
      ? { download: ctx.download }
      : isImage(ctx.quoted?.mtype)
        ? ctx.quoted
        : undefined
    if (!media) return ctx.reply(await tx('hdUsage'))

    const mark = (e: string) => ctx.react(e).catch(() => {})
    await mark('⏳')
    try {
      const buf = await media.download()
      const out = await upscaleApi(buf).catch((err: Error) => {
        logger.error('hd api failed, rust fallback:', err.message)
        return undefined
      })
      const hd = out ?? (await upscaleLocal(buf))
      if (!hd) {
        await mark('❌')
        return ctx.reply(await tx('notBuilt'))
      }
      await ctx.sendImage(hd)
      await mark('✅')
    } catch (err) {
      logger.error('hd error:', err)
      await mark('❌')
      if (isExpiredMedia(err)) return ctx.reply(await tx('mediaExpired'))
      await ctx.reply(await tx('hdFailed'))
    }
  },
}
