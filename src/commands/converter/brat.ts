import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DATA_DIR } from '../../lib/disk.ts'
import { logger } from '../../lib/logger.ts'
import { tx } from '../../lib/lang.ts'

const exec = promisify(execFile)

const BIN = join(
  import.meta.dirname, '..', '..', '..', 'bin',
  process.platform === 'win32' ? 'sticker.exe' : 'sticker',
)

// Emoji clusters (ZWJ sequences, flags, keycaps, skin tones) + plain pictographs.
const EMOJI_RE =
  /\p{Extended_Pictographic}(?:\uFE0F|\uFE0E|[\u{1F3FB}-\u{1F3FF}])*(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\uFE0E|[\u{1F3FB}-\u{1F3FF}])*)*|[\u{1F1E6}-\u{1F1FF}]{2}|[0-9#*]\uFE0F?\u20E3/gu

const EMOJI_SOURCES = [
  'https://raw.githubusercontent.com/googlefonts/noto-emoji/v2.047/png/512/',
  'https://cdn.jsdelivr.net/gh/googlefonts/noto-emoji@v2.047/png/512/',
]

const emojiFileName = (cluster: string): string => {
  const parts = [...cluster]
    .filter((c) => c !== '\uFE0F' && c !== '\uFE0E')
    .map((c) => c.codePointAt(0)!.toString(16).padStart(4, '0'))
  return `emoji_u${parts.join('_')}.png`
}

// Color emoji PNGs are fetched once and cached under data/emoji/.
const emojiCacheDir = join(DATA_DIR, 'emoji')
const fetchEmoji = async (cluster: string): Promise<string | null> => {
  const name = emojiFileName(cluster)
  const dest = join(emojiCacheDir, name)
  if (existsSync(dest)) return dest
  await mkdir(emojiCacheDir, { recursive: true }).catch(() => {})
  for (const base of EMOJI_SOURCES) {
    try {
      const res = await fetch(base + name, { signal: AbortSignal.timeout(7000) })
      if (!res.ok) continue
      const buf = Buffer.from(await res.arrayBuffer())
      if (!buf.length) continue
      const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`
      await writeFile(tmp, buf)
      await rename(tmp, dest).catch(() => {})
      if (existsSync(dest)) return dest
    } catch {}
  }
  return null
}

export default {
  name: 'brat',
  desc: 'brat-style meme sticker: white square, narrow black text',
  cooldown: 5,
  run: async (ctx: CommandContext) => {
    const text = ctx.text.trim()
    if (!text) return ctx.reply(await tx('bratUsage'))
    if (!existsSync(BIN)) return ctx.reply(await tx('notBuilt'))

    const dir = await mkdtemp(join(tmpdir(), 'wakaru-brat-'))
    try {
      const clusters = [...new Set(text.slice(0, 300).match(EMOJI_RE) ?? [])]
      const fetched = await Promise.all(clusters.map(async (e) => [e, await fetchEmoji(e)] as const))
      const index = new Map<string, number>()
      const paths: string[] = []
      for (const [e, path] of fetched) {
        if (!path) continue
        index.set(e, paths.length)
        paths.push(path)
      }
      // Swap emoji for private-use tokens 0..n; the sidecar draws paths[n] inline.
      const rendered = text.slice(0, 300).replace(EMOJI_RE, (m) => {
        const i = index.get(m)
        return i === undefined ? m : String.fromCodePoint(0xe000 + i)
      })
      const output = join(dir, 'brat.webp')
      await exec(BIN, ['brat', rendered, output, ...paths], { timeout: 30_000 })
      await ctx.sendSticker(await readFile(output))
    } catch (err) {
      logger.error('brat error:', err)
      await ctx.reply(await tx('bratFailed'))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
}
