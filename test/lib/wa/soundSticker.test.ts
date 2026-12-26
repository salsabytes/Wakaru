import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, createHash, createHmac } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { getMediaKeys, proto } from 'baileys'
import { animateSoundSticker, audioSidecar, ensureSoundStickerEncoding, sendSoundSticker } from '../../../src/lib/wa/soundSticker.ts'

// Wire layout of a sound sticker, verified against real ones in the wild
// (Baileys issue #2932): 134 { 1 { 26: StickerMessage { 24=0, 26: AudioMessage } } }
// Fields 24/25/26 are absent from the WAProto Baileys ships, so these bytes are
// produced by the encode patch and would silently regress to a plain sticker
// if that patch ever stopped applying.

const readVarint = (buf: Buffer, at: number): [number, number] => {
  let shift = 0
  let out = 0
  for (;;) {
    const byte = buf[at++]
    out += (byte & 0x7f) * 2 ** shift
    if (!(byte & 0x80)) return [out, at]
    shift += 7
  }
}

type Field = { field: number; value?: number; data?: Buffer }

const parse = (buf: Buffer): Field[] => {
  const fields: Field[] = []
  let at = 0
  while (at < buf.length) {
    const [key, next] = readVarint(buf, at)
    const field = Math.floor(key / 8)
    const wire = key & 7
    at = next
    if (wire === 2) {
      const [len, start] = readVarint(buf, at)
      fields.push({ field, data: buf.subarray(start, start + len) })
      at = start + len
    } else if (wire === 0) {
      const [value, after] = readVarint(buf, at)
      fields.push({ field, value })
      at = after
    } else {
      throw new Error(`unexpected wire type ${wire} for field ${field}`)
    }
  }
  return fields
}

const bytes32 = (fill: number) => new Uint8Array(32).fill(fill)

const stickerWithSound = () => ({
  url: 'https://mmg.whatsapp.net/sticker',
  mimetype: 'image/webp',
  fileSha256: bytes32(1),
  fileEncSha256: bytes32(2),
  mediaKey: bytes32(3),
  directPath: '/v/t62.15575-24/sticker',
  fileLength: 2048,
  height: 512,
  width: 512,
  isAnimated: true,
  soundAudio: {
    url: 'https://mmg.whatsapp.net/audio',
    mimetype: 'audio/ogg; codecs=opus',
    fileSha256: bytes32(7),
    fileEncSha256: bytes32(8),
    mediaKey: bytes32(9),
    directPath: '/v/t62.7117-24/audio',
    fileLength: 12_345,
    seconds: 4,
    ptt: false,
  },
})

const encode = (message: proto.IMessage) => Buffer.from(proto.Message.encode(message).finish())

test('sound sticker encodes as 134 { 1 { 26: sticker with audio } }', () => {
  assert.equal(ensureSoundStickerEncoding(), true)
  const top = parse(encode({ stickerMessage: stickerWithSound() as never }))

  assert.deepEqual(
    top.map((f) => f.field),
    [134],
    'sticker must move under field 134, never stay at the top level',
  )
  const wrapper = parse(top[0].data!)
  assert.deepEqual(wrapper.map((f) => f.field), [1])
  const nested = parse(wrapper[0].data!)
  assert.deepEqual(nested.map((f) => f.field), [26], 'payload must be a stickerMessage')

  const stickerFields = parse(nested[0].data!)
  assert.equal(stickerFields.find((f) => f.field === 24)?.value, 0, 'field 24 must be present and 0')
  const audioField = stickerFields.find((f) => f.field === 26)
  assert.ok(audioField?.data, 'field 26 must carry the AudioMessage')

  const audio = proto.Message.AudioMessage.decode(audioField.data!)
  assert.equal(audio.mimetype, 'audio/ogg; codecs=opus')
  assert.equal(Number(audio.seconds), 4)
  assert.equal(Number(audio.fileLength), 12_345)
  assert.equal(audio.mediaKey?.length, 32)

  const sticker = proto.Message.StickerMessage.decode(nested[0].data!)
  assert.equal(sticker.mimetype, 'image/webp')
  assert.equal(sticker.isAnimated, true)
  assert.equal(sticker.height, 512)
})

test('a plain sticker is left untouched', () => {
  ensureSoundStickerEncoding()
  const { soundAudio: _drop, ...plain } = stickerWithSound()
  const top = parse(encode({ stickerMessage: plain as never }))
  assert.deepEqual(top.map((f) => f.field), [26], 'no audio means no 134 wrapper')
  const sticker = proto.Message.StickerMessage.decode(top[0].data!)
  assert.equal(sticker.mimetype, 'image/webp')
})

test('the nested deviceSentMessage copy is rewritten too', () => {
  ensureSoundStickerEncoding()
  // relayMessage sends this to the sender's own other devices
  const bytes = encode({
    deviceSentMessage: {
      destinationJid: '628123@s.whatsapp.net',
      message: { stickerMessage: stickerWithSound() as never },
    },
  })
  const dsm = parse(parse(bytes)[0].data!)
  const inner = parse(dsm.find((f) => f.field === 2)!.data!)
  assert.deepEqual(inner.map((f) => f.field), [134], 'own devices must also get a sound sticker')
})

// --- iPhone compatibility ---------------------------------------------------
// iOS silently ignores the sound on a still sticker and streaming players want
// a per-chunk sidecar. Real photo stickers arrive static, so both must be
// filled in before upload.

const riffChunk = (fourcc: string, data: Buffer): Buffer => {
  const head = Buffer.alloc(8)
  head.write(fourcc, 0, 'ascii')
  head.writeUInt32LE(data.length, 4)
  return Buffer.concat([head, data, data.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0)])
}

const riffFile = (...chunks: Buffer[]): Buffer => {
  const body = Buffer.concat(chunks)
  const head = Buffer.alloc(12)
  head.write('RIFF', 0, 'ascii')
  head.writeUInt32LE(4 + body.length, 4)
  head.write('WEBP', 8, 'ascii')
  return Buffer.concat([head, body])
}

const readChunks = (webp: Buffer) => {
  const out: Array<{ type: string; data: Buffer }> = []
  for (let i = 12; i + 8 <= webp.length; ) {
    const size = webp.readUInt32LE(i + 4)
    out.push({ type: webp.toString('ascii', i, i + 4), data: webp.subarray(i + 8, i + 8 + size) })
    i += 8 + size + (size & 1)
  }
  return out
}

test('a still sticker becomes a two-frame animation lasting as long as the sound', () => {
  const exif = Buffer.from('{"sticker-pack-name":"Wakaru"}')
  const vp8 = Buffer.alloc(30)
  vp8.writeUInt16LE(0x01ff, 6)
  vp8.writeUInt16LE(0x01ff, 8)
  const still = riffFile(
    riffChunk('VP8X', Buffer.from([0x08, 0, 0, 0, 0xff, 0x01, 0, 0xff, 0x01, 0])),
    riffChunk('VP8 ', vp8),
    riffChunk('EXIF', exif),
  )

  const animated = animateSoundSticker(still, 4)
  const chunks = readChunks(animated)
  assert.deepEqual(chunks.map((c) => c.type), ['VP8X', 'ANIM', 'ANMF', 'ANMF', 'EXIF'])
  assert.equal(chunks[0].data[0] & 0x02, 0x02, 'animation flag must be set')
  assert.equal(chunks[0].data[0] & 0x08, 0x08, 'EXIF flag must stay set')
  assert.equal(chunks[0].data.readUIntLE(4, 3) + 1, 512)
  const durations = [chunks[2].data.readUIntLE(12, 3), chunks[3].data.readUIntLE(12, 3)]
  assert.deepEqual(durations, [2000, 2000])
  assert.equal(durations[0] + durations[1], 4000, 'frames last the audio length in total')
  assert.deepEqual(chunks[2].data.subarray(16), chunks[3].data.subarray(16), 'hand-built frames keep the same image')
  assert.equal(chunks[4].data.toString(), exif.toString())
  assert.equal(animateSoundSticker(animated, 4), animated, 'already animated is untouched')

  const odd = readChunks(animateSoundSticker(still, 2.001))
  assert.equal(odd.length, 5)
  assert.equal(
    odd[2].data.readUIntLE(12, 3) + odd[3].data.readUIntLE(12, 3),
    2001,
    'odd durations keep their exact total',
  )
})

test('an oversized two-frame sticker falls back to one frame under 1 MB', () => {
  const vp8 = Buffer.alloc(600_000)
  vp8.writeUInt16LE(0x01ff, 6)
  vp8.writeUInt16LE(0x01ff, 8)
  const still = riffFile(
    riffChunk('VP8X', Buffer.from([0, 0, 0, 0, 0xff, 0x01, 0, 0xff, 0x01, 0])),
    riffChunk('VP8 ', vp8),
  )
  const animated = animateSoundSticker(still, 2)
  const chunks = readChunks(animated)
  assert.deepEqual(chunks.map((c) => c.type), ['VP8X', 'ANIM', 'ANMF'])
  assert.equal(chunks[2].data.readUIntLE(12, 3), 2000)
  assert.ok(animated.length <= 1_000_000)
})

test('audio sidecar signs each encrypted 64 KiB block', async () => {
  const key = Buffer.alloc(32, 5)
  const audio = Buffer.alloc(140_000, 7)
  const { iv, cipherKey, macKey } = await getMediaKeys(key, 'audio')
  assert.ok(iv && cipherKey && macKey)
  const cipher = createCipheriv('aes-256-cbc', cipherKey, iv)
  const encrypted = Buffer.concat([cipher.update(audio), cipher.final()])
  const mac = createHmac('sha256', macKey).update(iv).update(encrypted).digest().subarray(0, 10)
  const hash = createHash('sha256').update(encrypted).update(mac).digest()

  const sidecar = await audioSidecar(audio, key, hash)
  assert.equal(sidecar.length, 30, 'three 64 KiB blocks -> three 10-byte tags')
  const first = createHmac('sha256', macKey)
    .update(iv)
    .update(encrypted.subarray(0, 64 * 1024))
    .digest()
    .subarray(0, 10)
  const second = createHmac('sha256', macKey)
    .update(encrypted.subarray(64 * 1024 - 16, 64 * 1024))
    .update(encrypted.subarray(64 * 1024, 128 * 1024))
    .digest()
    .subarray(0, 10)
  assert.deepEqual(sidecar.subarray(0, 10), first)
  assert.deepEqual(sidecar.subarray(10, 20), second)
  await assert.rejects(audioSidecar(audio, key, Buffer.alloc(32, 9)), /does not match/)
})

test('sendSoundSticker uploads and relays the iOS-compatible wire format', async () => {
  assert.equal(ensureSoundStickerEncoding(), true)

  const exif = Buffer.from(JSON.stringify({
    'sticker-pack-id': 'fixture',
    'sticker-pack-name': 'Wakaru',
    'sticker-pack-publisher': '',
    emojis: ['🔊'],
  }))
  const vp8 = Buffer.alloc(30)
  vp8.writeUInt16LE(0x01ff, 6)
  vp8.writeUInt16LE(0x01ff, 8)
  const still = riffFile(
    riffChunk('VP8X', Buffer.from([0x08, 0, 0, 0, 0xff, 0x01, 0, 0xff, 0x01, 0])),
    riffChunk('VP8 ', vp8),
    riffChunk('EXIF', exif),
  )
  const audio = Buffer.alloc(70_000, 9)
  const expectedSticker = animateSoundSticker(still, 2)

  const uploads: Array<{ mediaType: string; encrypted: Buffer }> = []
  let relayed: proto.IMessage | undefined
  const sock = {
    user: { id: '628111@s.whatsapp.net' },
    waUploadToServer: async (file: string, opts: { mediaType: string }) => {
      uploads.push({ mediaType: opts.mediaType, encrypted: await readFile(file) })
      return { mediaUrl: `https://mmg.whatsapp.net/${opts.mediaType}`, directPath: `/v/${opts.mediaType}` }
    },
    relayMessage: async (_jid: string, message: proto.IMessage) => {
      relayed = message
      return 'msg-id'
    },
  } as never

  await sendSoundSticker(sock, '123@s.whatsapp.net', { sticker: still, audio, seconds: 2 })

  assert.deepEqual(uploads.map((u) => u.mediaType), ['sticker', 'audio'])
  assert.ok(relayed)
  const wire = encode(relayed!)
  const top = parse(wire)
  assert.deepEqual(top.map((f) => f.field), [134], 'must be only a sound-sticker wrapper')
  const wrapper = parse(top[0].data!)
  assert.deepEqual(wrapper.map((f) => f.field), [1])
  const nested = parse(wrapper[0].data!)
  assert.deepEqual(nested.map((f) => f.field), [26])
  const stickerFields = parse(nested[0].data!)
  assert.equal(stickerFields.find((f) => f.field === 24)?.value, 0)
  const audioField = stickerFields.find((f) => f.field === 26)
  assert.ok(audioField?.data)

  const sticker = proto.Message.StickerMessage.decode(nested[0].data!)
  assert.equal(sticker.mimetype, 'image/webp')
  assert.equal(sticker.isAnimated, true)
  assert.equal(sticker.width, 512)
  assert.equal(sticker.height, 512)
  assert.equal(Number(sticker.fileLength), expectedSticker.length)

  const audioWire = audioField!.data!
  const audioFields = parse(audioWire)
  assert.equal(audioFields.some((f) => f.field === 6), false, 'ptt must be omitted')
  assert.equal(audioFields.some((f) => f.field === 19), false, 'waveform must be omitted')
  const audioMsg = proto.Message.AudioMessage.decode(audioWire)
  assert.equal(audioMsg.mimetype, 'audio/ogg; codecs=opus')
  assert.equal(Number(audioMsg.seconds), 2)
  assert.equal(Number(audioMsg.fileLength), audio.length)
  assert.equal(Object.hasOwn(audioMsg, 'ptt'), false)
  assert.ok(audioMsg.streamingSidecar)
  const expectedSidecar = await audioSidecar(audio, audioMsg.mediaKey!, audioMsg.fileEncSha256!)
  assert.equal(audioMsg.streamingSidecar.length, 20, '70 KB -> two 64 KiB blocks')
  assert.deepEqual(audioMsg.streamingSidecar, expectedSidecar)

  const decrypt = async (encrypted: Buffer, mediaKey: Uint8Array, mediaType: 'sticker' | 'audio') => {
    const { iv, cipherKey } = await getMediaKeys(Buffer.from(mediaKey), mediaType)
    const decipher = createDecipheriv('aes-256-cbc', cipherKey!, iv!)
    return Buffer.concat([decipher.update(encrypted.subarray(0, -10)), decipher.final()])
  }
  const decryptedSticker = await decrypt(uploads[0].encrypted, sticker.mediaKey!, 'sticker')
  assert.deepEqual(decryptedSticker, expectedSticker)
  const chunks = readChunks(decryptedSticker)
  assert.equal(chunks.filter((c) => c.type === 'ANMF').length, 2)
  assert.equal(chunks.find((c) => c.type === 'EXIF')?.data.toString(), exif.toString())
  assert.equal(decryptedSticker.includes(Buffer.from('sound-sha256')), false)

  const decryptedAudio = await decrypt(uploads[1].encrypted, audioMsg.mediaKey!, 'audio')
  assert.deepEqual(decryptedAudio, audio)
})
