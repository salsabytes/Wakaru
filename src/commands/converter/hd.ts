import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { logger } from '../../lib/logger.ts'
import { tx } from '../../lib/lang.ts'
import { isExpiredMedia } from '../../lib/wa/media.ts'
import { upscaleImage } from '../../lib/download/scrapers/upscale.ts'

const exec = promisify(execFile)

const BIN = join(
  import.meta.dirname, '..', '..', '..', 'bin',
  process.platform === 'win32' ? 'sticker.exe' : 'sticker',
)

const isImage = (t?: string) => t === 'imageMessage'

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
  desc: 'upscale a photo 2x with AI (iloveimg, Rust fallback)',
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
      const out = await upscaleImage(buf).catch((err: Error) => {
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
