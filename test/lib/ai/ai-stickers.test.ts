import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = await mkdtemp(join(tmpdir(), 'wakaru-stickers-'))
process.env.WAKARU_DATA_DIR = dir
const stickers = await import('../../../src/lib/ai/aiStickers.ts')
const tools = await import('../../../src/commands/main/ai/tools.ts')
const disk = await import('../../../src/lib/disk.ts')
const aiHistory = await import('../../../src/lib/ai/aiHistory.ts')
const favsticker = (await import('../../../src/commands/main/favsticker.ts')).default

after(async () => {
  disk.flushAll()
  await disk.whenIdle()
  await rm(dir, { recursive: true, force: true })
  delete process.env.WAKARU_DATA_DIR
})

// Minimal RIFF/WEBP header plus a unique payload per fixture.
const webp = (n: number): Buffer => {
  const body = Buffer.from(`test-${n}`)
  const buf = Buffer.alloc(12 + body.length)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(4 + body.length, 4)
  buf.write('WEBP', 8, 'ascii')
  body.copy(buf, 12)
  return buf
}

type FakeCtx = CommandContext & { replies: string[]; sent: Buffer[] }

const fakeCtx = (text: string, media?: Buffer): FakeCtx => {
  const replies: string[] = []
  const sent: Buffer[] = []
  const ctx = {
    prefix: '.',
    text,
    args: text.split(/\s+/).filter(Boolean),
    chat: 'chat@g.us',
    sender: 'user@s.whatsapp.net',
    isGroup: true,
    isAdmin: false,
    isBotAdmin: false,
    isOwner: false,
    mtype: media ? 'stickerMessage' : 'conversation',
    mimetype: media ? 'image/webp' : undefined,
    mentionedJid: [],
    download: async () => media ?? Buffer.alloc(0),
    reply: async (t: string) => { replies.push(t) },
    sendSticker: async (b: Buffer) => { sent.push(b) },
    replies,
    sent,
  }
  return ctx as unknown as FakeCtx
}

test('favorite stickers store WebP files, normalize names and expand mood tags', async () => {
  const data = webp(1)
  const first = await stickers.saveFavoriteSticker({
    data,
    name: 'Muka Sedih',
    tags: 'nangis',
    description: 'muka nangis bombay',
    now: 1_000,
  })
  assert.equal(first.created, true)
  assert.equal(first.sticker.name, 'muka sedih')
  assert.ok(first.sticker.tags.includes('nangis'))
  assert.ok(first.sticker.tags.includes('sedih'))
  assert.ok(first.sticker.tags.includes('sad'))
  assert.equal(first.total, 1)

  const stored = await readFile(join(dir, stickers.FAVORITE_STICKERS_DIR, `${first.sticker.id}.webp`))
  assert.ok(stored.equals(data))

  const again = await stickers.saveFavoriteSticker({
    data,
    name: 'sad',
    tags: 'sedih, sad',
    description: 'nangis',
    now: 2_000,
  })
  assert.equal(again.created, false)
  assert.equal(again.sticker.id, first.sticker.id)
  assert.equal(again.sticker.name, 'sad')
  assert.equal(again.sticker.addedAt, 1_000)
  assert.equal(again.total, 1)

  await assert.rejects(
    () => stickers.saveFavoriteSticker({ data: Buffer.from('not a webp'), name: 'rusak' }),
    /WebP/,
  )
})

test('favorite stickers match Indonesian/English mood tags and persist metadata', async () => {
  await stickers.saveFavoriteSticker({
    data: webp(2),
    name: 'ketawa',
    tags: 'lucu, hehe',
    description: 'muka ketawa',
    now: 2_000,
  })
  assert.equal(stickers.findFavoriteSticker('sedih')?.name, 'sad')
  assert.equal(stickers.findFavoriteSticker('sad')?.name, 'sad')
  assert.equal(stickers.findFavoriteSticker('ketawa')?.name, 'ketawa')
  assert.equal(stickers.findFavoriteSticker('happy')?.name, 'ketawa')
  assert.equal(stickers.findFavoriteSticker('banget'), undefined)

  const prompt = stickers.formatFavoriteStickersPrompt()
  assert.match(prompt, /\[FAVORITE STICKERS\]/)
  assert.match(prompt, /@run:favsticker add/)
  assert.match(prompt, /@run:favsticker send/)
  assert.match(prompt, /• sad \[/)
  assert.match(prompt, /\] - nangis/)

  const many = Array.from({ length: 30 }, (_, i) => ({
    id: String(i).padStart(12, '0'),
    name: `stiker-${i}`,
    tags: Array.from({ length: 10 }, (_, j) => `tag${j}`),
    description: 'deskripsi '.repeat(20),
    addedAt: i + 1,
    uses: 0,
  }))
  const compactPrompt = stickers.formatFavoriteStickersPrompt(many)
  assert.match(compactPrompt, /showing 12/)
  assert.ok(compactPrompt.length < 3000, `prompt too long: ${compactPrompt.length}`)

  const raw = JSON.parse(await readFile(join(dir, stickers.FAVORITE_STICKERS_FILE), 'utf8'))
  assert.equal(raw.length, 2)
  assert.equal(raw.find((s: any) => s.id === stickers.findFavoriteSticker('sad')?.id).name, 'sad')

  const got = await stickers.readFavoriteSticker('sedih')
  assert.ok(got)
  assert.ok(got.data.equals(webp(1)))
  assert.equal(got.sticker.uses, 1)

  const removed = await stickers.removeFavoriteSticker('muka sedih')
  assert.equal(removed?.name, 'sad')
  assert.equal(stickers.findFavoriteSticker('muka sedih'), undefined)
  await assert.rejects(() => readFile(join(dir, stickers.FAVORITE_STICKERS_DIR, `${removed!.id}.webp`)))
})

test('favsticker command adds, lists, sends by mood tag, and removes', async () => {
  const add = fakeCtx('add malu | sedih, malu | muka malu', webp(3))
  await favsticker.run(add)
  assert.match(add.replies.at(-1) ?? '', /Stiker favorit disimpan: \*malu\*/)

  const list = fakeCtx('list')
  await favsticker.run(list)
  assert.match(list.replies.at(-1) ?? '', /malu/)
  assert.match(list.replies.at(-1) ?? '', /muka malu/)

  const send = fakeCtx('send sedih')
  await favsticker.run(send)
  assert.equal(send.sent.length, 1)
  assert.ok(send.sent[0]!.equals(webp(3)))

  const del = fakeCtx('remove malu')
  await favsticker.run(del)
  assert.match(del.replies.at(-1) ?? '', /dihapus/)
  assert.equal(stickers.findFavoriteSticker('malu'), undefined)
})

test('AI tool can save from pending media and send a reaction sticker while keeping reply text', async () => {
  const pending = webp(4)
  const addCtx = fakeCtx('')
  const add = await tools.runTool(
    { name: 'favsticker', args: 'add takut | takut, takut | muka takut' },
    addCtx,
    { mtype: 'stickerMessage', mimetype: 'image/webp', download: async () => pending },
  )
  assert.equal(add.failed, false)
  assert.equal(add.sent, false)
  assert.match(add.text, /Stiker favorit disimpan: \*takut\*/)

  const sendCtx = fakeCtx('')
  const send = await tools.runTool({ name: 'favsticker', args: 'send takut' }, sendCtx)
  assert.equal(send.failed, false)
  assert.equal(send.sent, true)
  assert.equal(send.keepReply, true)
  assert.equal(sendCtx.sent.length, 1)
  assert.ok(sendCtx.sent[0]!.equals(pending))

  assert.equal(
    tools.stripRunMarkers('ih takut banget 😭\n@run:favsticker send takut\n<!--mood:{"label":"takut","level":3,"reason":"dia cerita horor"}-->'),
    'ih takut banget 😭\n<!--mood:{"label":"takut","level":3,"reason":"dia cerita horor"}-->',
  )
  assert.equal(
    tools.stripRunMarkers('sedih banget @run:favsticker send sedih\nlanjut'),
    'sedih banget\nlanjut',
  )

  const miss = await tools.runTool({ name: 'favsticker', args: 'send sedih' }, fakeCtx(''))
  assert.equal(miss.failed, false)
  assert.equal(miss.sent, false)
  assert.match(miss.text, /Nggak nemu stiker favorit/)
})

test('favsticker command can save the stashed media-only sticker without a quote', async () => {
  const key = 'chat@g.us:user@s.whatsapp.net'
  const data = webp(5)
  aiHistory.addPendingAiFiles(key, [{ data: data.toString('base64'), mime: 'image/webp', name: 'sticker.webp' }])

  const add = fakeCtx('add senang | happy | muka senang')
  await favsticker.run(add)
  assert.match(add.replies.at(-1) ?? '', /Stiker favorit disimpan: \*senang\*/)
  assert.equal(aiHistory.getPendingAiFiles(key).length, 0)

  const send = fakeCtx('send happy')
  await favsticker.run(send)
  assert.equal(send.sent.length, 1)
  assert.ok(send.sent[0]!.equals(data))

  const bad = fakeCtx('add rusak | sedih | bukan webp', Buffer.from('not a webp'))
  await favsticker.run(bad)
  assert.match(bad.replies.at(-1) ?? '', /bukan stiker WebP/)

  const empty = fakeCtx('')
  await favsticker.run(empty)
  assert.match(empty.replies.at(-1) ?? '', /Stiker favorit/)

  const del = fakeCtx('remove senang')
  await favsticker.run(del)
  assert.match(del.replies.at(-1) ?? '', /dihapus/)
})
