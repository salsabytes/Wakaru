import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = await mkdtemp(join(tmpdir(), 'wakaru-stickers-migrate-'))
process.env.WAKARU_DATA_DIR = dir
const folder = join(dir, 'favorite-stickers')
const id = 'abcdef123456'
const body = Buffer.from('legacy')
const webp = Buffer.alloc(12 + body.length)
webp.write('RIFF', 0, 'ascii')
webp.writeUInt32LE(4 + body.length, 4)
webp.write('WEBP', 8, 'ascii')
body.copy(webp, 12)
await mkdir(folder, { recursive: true })
await writeFile(join(folder, `${id}.webp`), webp)
await writeFile(
  join(dir, 'favorite-stickers.json'),
  JSON.stringify([{ id, name: 'legacy sedih', tags: ['sedih', 'sad'], description: 'lama', addedAt: 1000, uses: 0 }]),
)

const stickers = await import('../../../src/lib/ai/aiStickers.ts')
const disk = await import('../../../src/lib/disk.ts')

after(async () => {
  disk.flushAll()
  await disk.whenIdle()
  await rm(dir, { recursive: true, force: true })
  delete process.env.WAKARU_DATA_DIR
})

test('legacy metadata migrates into the favorite stickers folder', async () => {
  assert.equal(stickers.findFavoriteSticker('sedih')?.name, 'legacy sedih')
  const index = JSON.parse(await readFile(join(folder, 'index.json'), 'utf8'))
  assert.equal(index[0].name, 'legacy sedih')
  await assert.rejects(() => access(join(dir, 'favorite-stickers.json')))
  const got = await stickers.readFavoriteSticker('sad')
  assert.ok(got?.data.equals(webp))
})
