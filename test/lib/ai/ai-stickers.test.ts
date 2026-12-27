import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = await mkdtemp(join(tmpdir(), 'wakaru-stickers-'))
process.env.WAKARU_DATA_DIR = dir
const stickers = await import('../../../src/lib/ai/aiStickers.ts')
const tools = await import('../../../src/commands/main/ai/tools.ts')
const disk = await import('../../../src/lib/disk.ts')
const aiHistory = await import('../../../src/lib/ai/aiHistory.ts')
const favorites = await import('../../../src/commands/main/ai/favorites.ts')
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
  assert.match(prompt, /@fav save/)
  assert.match(prompt, /@fav send/)
  assert.doesNotMatch(prompt, /@run:/)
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
  assert.match(compactPrompt, /saved \(30\)/)
  assert.match(compactPrompt, /stiker-0/)
  assert.match(compactPrompt, /stiker-29/)
  assert.doesNotMatch(compactPrompt, /showing 12/)
  assert.ok(compactPrompt.length < 7000, `prompt too long: ${compactPrompt.length}`)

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

test('AI favorite actions execute hidden markers for save, list, send and remove', async () => {
  const parsed = favorites.parseFavoriteActions(
    'sedih banget 😭\n@fav send sedih\n@fav save malu | sedih, malu | muka malu',
  )
  assert.deepEqual(parsed.map((a) => [a.action, a.args]), [
    ['send', 'sedih'],
    ['save', 'malu | sedih, malu | muka malu'],
  ])
  assert.deepEqual(favorites.parseFavoriteActions('@fav add malu | sedih'), [{ action: 'save', args: 'malu | sedih' }])

  const add = await favorites.runFavoriteAction(
    { action: 'save', args: 'malu | sedih, malu | muka malu' },
    fakeCtx(''),
    { mtype: 'stickerMessage', mimetype: 'image/webp', download: async () => webp(3) },
  )
  assert.equal(add.sent, false)
  assert.match(add.text, /disimpan: "malu"/)

  const list = await favorites.runFavoriteAction({ action: 'list', args: '' }, fakeCtx(''))
  assert.match(list.text, /malu/)
  assert.match(list.text, /muka malu/)

  const sendCtx = fakeCtx('')
  const send = await favorites.runFavoriteAction({ action: 'send', args: 'sedih' }, sendCtx)
  assert.equal(send.sent, true)
  assert.equal(send.keepReply, true)
  assert.match(send.text, /terkirim: "malu"/)
  assert.deepEqual(send.stickers, [webp(3)])

  const del = await favorites.runFavoriteAction({ action: 'remove', args: 'malu' }, fakeCtx(''))
  assert.match(del.text, /dihapus: "malu"/)
  assert.equal(stickers.findFavoriteSticker('malu'), undefined)

  const bad = await favorites.runFavoriteAction(
    { action: 'save', args: 'rusak | sedih | bukan webp' },
    fakeCtx(''),
    { mtype: 'stickerMessage', mimetype: 'image/webp', download: async () => Buffer.from('not a webp') },
  )
  assert.match(bad.text, /bukan stiker WebP/)

  const none = await favorites.runFavoriteAction({ action: 'save', args: 'tanpa | sedih' }, fakeCtx(''))
  assert.match(none.text, /nggak ada stiker/)
})

test('AI can save from pending media and send a reaction sticker while keeping reply text', async () => {
  const pending = webp(4)
  const add = await favorites.runFavoriteAction(
    { action: 'save', args: 'takut | takut, takut | muka takut' },
    fakeCtx(''),
    { mtype: 'stickerMessage', mimetype: 'image/webp', download: async () => pending },
  )
  assert.equal(add.failed, false)
  assert.equal(add.sent, false)
  assert.match(add.text, /disimpan: "takut"/)

  const sendCtx = fakeCtx('')
  const send = await favorites.runFavoriteAction({ action: 'send', args: 'takut' }, sendCtx)
  assert.equal(send.failed, false)
  assert.equal(send.sent, true)
  assert.equal(send.keepReply, true)
  assert.deepEqual(send.stickers, [pending])

  assert.equal(
    tools.stripRunMarkers('ih takut banget 😭\n@fav send takut\n<!--mood:{"label":"takut","level":3,"reason":"dia cerita horor"}-->'),
    'ih takut banget 😭\n<!--mood:{"label":"takut","level":3,"reason":"dia cerita horor"}-->',
  )
  assert.equal(tools.stripRunMarkers('sedih banget @fav send sedih\nlanjut'), 'sedih banget\nlanjut')
  assert.equal(tools.stripRunMarkers('@run:sticker\nhalo'), 'halo')

  const miss = await favorites.runFavoriteAction({ action: 'send', args: 'sedih' }, fakeCtx(''))
  assert.equal(miss.failed, false)
  assert.equal(miss.sent, false)
  assert.match(miss.text, /nggak nemu stiker favorit/)
})

test('favorite stickers live in one folder and auto-discover dropped WebP files', async () => {
  assert.ok(stickers.FAVORITE_STICKERS_FILE.startsWith(`${stickers.FAVORITE_STICKERS_DIR}/`))
  const folder = join(dir, stickers.FAVORITE_STICKERS_DIR)
  await mkdir(folder, { recursive: true })
  const data = webp(9)
  await writeFile(join(folder, 'senang-happy.webp'), data)
  await stickers.refreshFavoriteStickers()

  const found = stickers.findFavoriteSticker('happy')
  assert.equal(found?.name, 'senang happy')
  const entries = await readdir(folder)
  assert.ok(entries.includes(`${found!.id}.webp`))
  assert.ok(!entries.includes('senang-happy.webp'))
  assert.ok(entries.includes('index.json'))

  const got = await stickers.readFavoriteSticker('senang')
  assert.ok(got?.data.equals(data))
  const raw = JSON.parse(await readFile(join(dir, stickers.FAVORITE_STICKERS_FILE), 'utf8'))
  assert.ok(raw.some((s: any) => s.id === found!.id && s.name === 'senang happy'))
})

test('favsticker command saves, lists, sends and removes stickers', async () => {
  const data = webp(21)
  const add = fakeCtx('add kaget | kaget, shock | muka kaget', data)
  await favsticker.run(add)
  assert.match(add.replies.at(-1) ?? '', /Stiker favorit disimpan: \*kaget\*/)

  const list = fakeCtx('list')
  await favsticker.run(list)
  assert.match(list.replies.at(-1) ?? '', /Stiker favorit \(\d+\)/)
  assert.match(list.replies.at(-1) ?? '', /kaget/)

  const send = fakeCtx('send shock')
  await favsticker.run(send)
  assert.equal(send.sent.length, 1)
  assert.ok(send.sent[0]!.equals(data))

  const key = `${send.chat}:${send.sender}`
  const pending = webp(22)
  aiHistory.addPendingAiFiles(key, [{ data: pending.toString('base64'), mime: 'image/webp', name: 'sticker.webp' }])
  const fromPending = fakeCtx('add kangen | rindu | muka kangen')
  await favsticker.run(fromPending)
  assert.match(fromPending.replies.at(-1) ?? '', /Stiker favorit disimpan: \*kangen\*/)
  assert.equal(aiHistory.getPendingAiFiles(key).length, 0)

  const del = fakeCtx('remove kaget')
  await favsticker.run(del)
  assert.match(del.replies.at(-1) ?? '', /dihapus/)

  const empty = fakeCtx('')
  await favsticker.run(empty)
  assert.match(empty.replies.at(-1) ?? '', /Stiker favorit/)
})
