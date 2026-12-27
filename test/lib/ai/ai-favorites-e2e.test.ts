import { after, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = await mkdtemp(join(tmpdir(), 'wakaru-ai-favs-'))
process.env.WAKARU_DATA_DIR = dir
const stickers = await import('../../../src/lib/ai/aiStickers.ts')
const llm = await import('../../../src/lib/ai/llm.ts')
const ai = (await import('../../../src/commands/main/ai/index.ts')).default
const aiHistory = await import('../../../src/lib/ai/aiHistory.ts')
const disk = await import('../../../src/lib/disk.ts')
const longMemory = await import('../../../src/lib/ai/aiLongMemory.ts')

const webp = (n: number): Buffer => {
  const body = Buffer.from(`e2e-${n}`)
  const buf = Buffer.alloc(12 + body.length)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(4 + body.length, 4)
  buf.write('WEBP', 8, 'ascii')
  body.copy(buf, 12)
  return buf
}

type FakeCtx = CommandContext & { replies: string[]; sent: Buffer[] }

const makeCtx = (text: string, opts: { owner?: boolean; media?: Buffer } = {}): FakeCtx => {
  const replies: string[] = []
  const sent: Buffer[] = []
  const sock = {
    user: { id: 'bot@s.whatsapp.net' },
    sendPresenceUpdate: async () => {},
    sendMessage: async () => ({ key: { id: 'progress-key' } }),
    groupMetadata: async () => ({ subject: 'Test group', desc: '', participants: [] }),
    signalRepository: { lidMapping: { getPNForLID: async () => null } },
  }
  const ctx = {
    sock,
    prefix: '.',
    text,
    args: text.split(/\s+/).filter(Boolean),
    chat: '6281111111111@s.whatsapp.net',
    sender: '6281111111111@s.whatsapp.net',
    pushName: 'Tester',
    isGroup: false,
    isAdmin: false,
    isBotAdmin: false,
    isOwner: opts.owner ?? false,
    mtype: opts.media ? 'stickerMessage' : 'conversation',
    mimetype: opts.media ? 'image/webp' : undefined,
    mentionedJid: [],
    download: async () => opts.media ?? Buffer.alloc(0),
    reply: async (t: string) => { replies.push(t) },
    sendSticker: async (b: Buffer) => { sent.push(b) },
    sendImage: async () => {},
    sendVideo: async () => {},
    sendGif: async () => {},
    sendAudio: async () => {},
    sendDocument: async () => {},
    sendButtons: async () => {},
    sendList: async () => {},
    sendLegacyList: async () => {},
    react: async () => {},
    replies,
    sent,
  }
  return ctx as unknown as FakeCtx
}

interface Script {
  intent?: string
  replies: string[]
}

let script: Script = { replies: [] }
const calls: { system: string; user: string }[] = []

const installProvider = (next: Script): void => {
  script = next
  calls.length = 0
  llm.setLLMProvider({
    name: 'test-stub',
    ask: async (messages) => {
      const system = String(messages[0]?.content || '')
      const user = String(messages[messages.length - 1]?.content || '')
      calls.push({ system, user })
      if (system.startsWith('Classify a Wakaru WhatsApp bot message')) {
        const intent = script.intent ?? 'bot_action'
        return {
          text: JSON.stringify({
            intent,
            confidence: 'high',
            reason: 'test script',
            normalized: '',
            needs: { repo: intent.startsWith('repo'), web: false, bot: intent === 'bot_action', write: intent === 'repo_edit' },
          }),
        }
      }
      if (!script.replies.length) return { text: '{}' }
      return { text: script.replies.shift()! }
    },
  })
}

beforeEach(async () => {
  await stickers.refreshFavoriteStickers()
  globalThis.fetch = (async () => {
    throw new Error('offline test')
  }) as typeof fetch
})

after(async () => {
  llm.setLLMProvider(undefined)
  disk.flushAll()
  await disk.whenIdle()
  longMemory.closeMemoryDb()
  await rm(dir, { recursive: true, force: true })
  delete process.env.WAKARU_DATA_DIR
})

test('AI command executes @fav send through ctx.sendSticker and keeps the reaction text', async () => {
  const data = webp(101)
  await stickers.saveFavoriteSticker({ data, name: 'malu e2e', tags: 'malu, shy', description: 'muka malu' })
  installProvider({ replies: ['hehe, malu-malu gemes nihh 💗\n@fav send malu e2e'] })
  const ctx = makeCtx('kirim sticker malu dong')

  await ai.run(ctx)

  assert.equal(ctx.sent.length, 1)
  assert.ok(ctx.sent[0]!.equals(data))
  assert.deepEqual(ctx.replies, ['hehe, malu-malu gemes nihh 💗'])
  assert.equal(stickers.findFavoriteSticker('malu e2e')?.uses, 1)
  assert.ok(calls.some((c) => c.system.includes('[FAVORITE STICKERS]')))
})

test('AI command saves a sticker through @fav save and reports the tool result naturally', async () => {
  const data = webp(102)
  installProvider({
    replies: [
      '@fav save lucu e2e | lucu, funny | muka lucu',
      'hehe, stiker *lucu e2e* berhasil disimpan! 💗',
    ],
  })
  const ctx = makeCtx('simpan stiker ini', { media: data })

  await ai.run(ctx)

  const saved = stickers.findFavoriteSticker('lucu e2e')
  assert.ok(saved)
  const got = await stickers.readFavoriteSticker(saved.id)
  assert.ok(got?.data.equals(data))
  assert.equal(ctx.sent.length, 0)
  assert.deepEqual(ctx.replies, ['hehe, stiker *lucu e2e* berhasil disimpan! 💗'])
})

test('AI command saves a pending sticker from follow-up text', async () => {
  const data = webp(106)
  const ctx = makeCtx('simpan stiker tadi')
  aiHistory.addPendingAiFiles(`${ctx.chat}:${ctx.sender}`, [
    { data: data.toString('base64'), mime: 'image/webp', name: 'sticker.webp' },
  ])
  installProvider({
    replies: [
      '@fav save pending e2e | malu, shy | dari pending',
      'hehe, stiker *pending e2e* berhasil disimpan 💗',
    ],
  })

  await ai.run(ctx)

  const saved = stickers.findFavoriteSticker('pending e2e')
  assert.ok(saved)
  const got = await stickers.readFavoriteSticker(saved.id)
  assert.ok(got?.data.equals(data))
  assert.equal(aiHistory.getPendingAiFiles(`${ctx.chat}:${ctx.sender}`).length, 0)
})

test('AI command sends all favorites for @fav send all and keeps the reaction text', async () => {
  const first = webp(104)
  const second = webp(105)
  await stickers.saveFavoriteSticker({ data: first, name: 'all satu e2e', tags: 'senang' })
  await stickers.saveFavoriteSticker({ data: second, name: 'all dua e2e', tags: 'sedih' })
  const expected = stickers.listFavoriteStickers().map((s) => s.id)
  installProvider({ replies: ['nihh semua stiker favoritnya 💗\n@fav send all'] })
  const ctx = makeCtx('kirim semua stiker favorit dong')

  await ai.run(ctx)

  assert.equal(ctx.sent.length, expected.length)
  assert.ok(ctx.sent.some((b) => b.equals(first)))
  assert.ok(ctx.sent.some((b) => b.equals(second)))
  assert.deepEqual(ctx.replies, ['nihh semua stiker favoritnya 💗'])
  assert.ok(calls.some((c) => c.system.includes('@fav send all')))
})

test('AI command handles an unmatched @fav send without sending a sticker', async () => {
  installProvider({
    replies: [
      '@fav send stiker-yang-tidak-ada',
      'maaf, stiker itu nggak ada di koleksi 😭',
    ],
  })
  const ctx = makeCtx('kirim stiker yang tidak ada')

  await ai.run(ctx)

  assert.equal(ctx.sent.length, 0)
  assert.deepEqual(ctx.replies, ['maaf, stiker itu nggak ada di koleksi 😭'])
})

test('AI still sends favorite stickers when the owner request is misrouted to repo mode', async () => {
  const data = webp(103)
  await stickers.saveFavoriteSticker({ data, name: 'repo owner e2e', tags: 'malu', description: '' })
  installProvider({
    intent: 'repo_read',
    replies: ['sudah beres, ini sticker buat kamu 💗\n@fav send repo owner e2e', 'hehe ini stikernya 💗'],
  })
  const ctx = makeCtx('coba kirim stiker repo owner e2e', { owner: true })

  await ai.run(ctx)

  assert.equal(ctx.sent.length, 1)
  assert.ok(ctx.sent[0]!.equals(data))
})

test('AI auto-sends a matching favorite sticker when user asks but model forgets marker', async () => {
  const data = webp(107)
  await stickers.saveFavoriteSticker({ data, name: 'malu auto e2e', tags: 'malu, shy, blush', description: 'muka malu' })
  installProvider({ replies: ['hehe, malu-malu gemes nihh 💗'] })
  const ctx = makeCtx('coba kirim sticker malu dong')

  await ai.run(ctx)

  assert.equal(ctx.sent.length, 1)
  assert.ok(ctx.sent[0]!.equals(data))
  assert.deepEqual(ctx.replies, ['hehe, malu-malu gemes nihh 💗'])
})

test('AI can auto-send an occasional mood-matching sticker, but rate-limits it', async () => {
  const data = webp(108)
  await stickers.saveFavoriteSticker({ data, name: 'sedih auto e2e', tags: 'sedih, sad, nangis', description: 'nangis' })
  installProvider({
    replies: [
      'iyaa aku juga sedih dengernya 😭\n<!--mood:{"label":"sedih","level":4,"reason":"teman cerita sedih"}-->',
      'peluk dulu yaa, semoga kamu lekas tenang 🫂\n<!--mood:{"label":"sedih","level":3,"reason":"masih nemenin teman sedih"}-->',
    ],
  })
  const ctx = makeCtx('aku lagi sedih banget hari ini')
  ctx.chat = '6281999999999@s.whatsapp.net'
  ctx.sender = '6281999999999@s.whatsapp.net'

  await ai.run(ctx)
  const first = ctx.sent.length

  ctx.text = 'masih kepikiran terus'
  ctx.args = ctx.text.split(/\s+/)
  await ai.run(ctx)

  assert.equal(first, 1)
  assert.equal(ctx.sent.length, 1)
  assert.ok(ctx.sent[0]!.equals(data))
})
