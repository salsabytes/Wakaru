// Sound stickers: a normal sticker whose StickerMessage also carries a short
// Opus clip (`audioMessage`, field 26), wrapped in Message field 134
// (`audioStickerMessage`, a FutureProofMessage).
//
// Wire layout, confirmed against real stickers in the wild (Baileys #2932):
//   134 { 1: Message { 26: StickerMessage { ...known fields, 24: 0, 26: AudioMessage } } }
// Fields 24/25/26 do not exist in the WAProto shipped with Baileys 7.0.0-rc14,
// so protobufjs drops them on both encode and decode. Sending is therefore done
// by patching `proto.Message.encode`: the sticker is still built and uploaded
// through the normal `{ sticker }` path (so the `<enc mediatype="sticker">`
// attribute and every media field stay exactly as WhatsApp expects) and only
// the byte layout is rewritten at the very end.
//
// Unknown keys are ignored by protobufjs encoders, which is what lets a plain
// object carry `soundAudio` until we pick it out here.
//
// ponytail: receiving sound stickers is NOT handled — they decode as empty
// messages until WAProto gains field 134. Adding that means patching `decode`
// too; do it together with an unwrap in serialize.ts.
import { createCipheriv, createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { type WAMessage, type WASocket, generateWAMessageFromContent, getMediaKeys, prepareWAMessageMedia, proto } from 'baileys'
import { logger } from '../logger.ts'

const AUDIO_MIMETYPE = 'audio/ogg; codecs=opus'
const FIELD_AUDIO_STICKER = 134
const FIELD_STICKER_AUDIO = 26
const SIDECAR_CHUNK = 64 * 1024

type StickerWithSound = proto.Message.IStickerMessage & { soundAudio?: proto.Message.IAudioMessage }

const varint = (n: number): Buffer => {
  const out: number[] = []
  while (n > 127) {
    out.push((n & 0x7f) | 0x80)
    n = Math.floor(n / 128)
  }
  out.push(n)
  return Buffer.from(out)
}

// tag + length prefix: field 26 len-delimited is 0xd2 0x01, field 134 is 0x82 0x08
const lenField = (field: number, payload: Buffer): Buffer =>
  Buffer.concat([varint((field << 3) | 2), varint(payload.length), payload])

let patched = false

// Has upstream caught up? Then the official path wins and our patch must stay
// out. Detection is by name, so a match is not proof the field encoding is
// identical — the caller logs it once and the send path uses the plain object.
const hasNativeSupport = (): boolean => {
  const M = proto.Message as unknown as { StickerMessage?: Record<string, unknown> }
  return !!M.StickerMessage && 'audioMessage' in M.StickerMessage
}

export const ensureSoundStickerEncoding = (): boolean => {
  if (patched) return true
  if (hasNativeSupport()) return false
  const M = proto.Message
  const origEncode = M.encode.bind(M)
  M.encode = ((m: proto.IMessage, w?: Parameters<typeof M.encode>[1]) => {
    const sticker = m?.stickerMessage as StickerWithSound | null | undefined
    const audio = sticker?.soundAudio
    if (!sticker || !audio) return origEncode(m, w)

    const stickerBytes = Buffer.from(M.StickerMessage.encode(sticker).finish())
    const audioBytes = Buffer.from(M.AudioMessage.encode(audio).finish())
    // field 24 = 0 always; field 25 (emoji) is optional and omitted
    const withAudio = Buffer.concat([
      stickerBytes,
      varint(24 << 3), varint(0),
      lenField(FIELD_STICKER_AUDIO, audioBytes),
    ])

    // the sticker must not also sit at the top level, or WA sees a plain sticker
    const { stickerMessage: _drop, ...rest } = m
    const writer = w ?? origEncode({})
    origEncode(rest, writer)
    writer.uint32((FIELD_AUDIO_STICKER << 3) | 2)
    writer.bytes(lenField(1, lenField(26, withAudio)))
    void _drop
    return writer
  }) as typeof M.encode
  patched = true
  return true
}

export interface SoundStickerInput {
  sticker: Buffer
  // already Ogg Opus, produced by `audio soundsticker`
  audio: Buffer
  seconds: number
  quoted?: WAMessage
}

// Baileys computes no sticker metadata, but WA reads `isAnimated` to decide how
// long a sound sticker loops (3x alongside the animation) and the client's
// sticker viewer wants the real size. Both are cheap to read off the WebP
// header: a VP8X chunk carries the animation flag plus 24-bit canvas size.
const webpMeta = (buf: Buffer): { width?: number; height?: number; isAnimated?: boolean } => {
  if (buf.length < 30 || buf.toString('hex', 0, 4) !== '52494646' || buf.toString('ascii', 8, 12) !== 'WEBP') return {}
  const kind = buf.toString('ascii', 12, 16)
  if (kind === 'VP8X') {
    const flags = buf[20]
    const width = (buf[24] | (buf[25] << 8) | (buf[26] << 16)) + 1
    const height = (buf[27] | (buf[28] << 8) | (buf[29] << 16)) + 1
    return { width, height, isAnimated: (flags & 0x02) !== 0 }
  }
  if (kind === 'VP8 ') {
    // lossy: 3-byte frame tag, 3-byte sync, then 14-bit dimensions
    if (buf.length < 30) return {}
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff, isAnimated: false }
  }
  if (kind === 'VP8L') {
    const bits = buf.readUInt32LE(21)
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1, isAnimated: false }
  }
  return {}
}

type Chunk = { type: string; data: Buffer }

const readChunks = (webp: Buffer): Chunk[] => {
  const chunks: Chunk[] = []
  let i = 12
  while (i + 8 <= webp.length) {
    const size = webp.readUInt32LE(i + 4)
    const start = i + 8
    if (start + size > webp.length) break
    chunks.push({ type: webp.toString('ascii', i, i + 4), data: webp.subarray(start, start + size) })
    i = start + size + (size & 1)
  }
  return chunks
}

const webpChunk = (type: string, data: Buffer): Buffer => {
  const head = Buffer.alloc(8)
  head.write(type, 0, 'ascii')
  head.writeUInt32LE(data.length, 4)
  return data.length & 1 ? Buffer.concat([head, data, Buffer.alloc(1)]) : Buffer.concat([head, data])
}

const riffWebp = (chunks: Buffer[]): Buffer => {
  const body = Buffer.concat(chunks)
  const head = Buffer.alloc(12)
  head.write('RIFF', 0, 'ascii')
  head.writeUInt32LE(4 + body.length, 4)
  head.write('WEBP', 8, 'ascii')
  return Buffer.concat([head, body])
}

const frameSize = (type: string, data: Buffer): { width: number; height: number; alpha: boolean } | undefined => {
  if (type === 'VP8 ' && data.length >= 10) {
    return { width: data.readUInt16LE(6) & 0x3fff, height: data.readUInt16LE(8) & 0x3fff, alpha: false }
  }
  if (type === 'VP8L' && data.length >= 5) {
    const bits = data.readUInt32LE(1)
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1, alpha: (bits & (1 << 28)) !== 0 }
  }
  return undefined
}

// iPhone only plays the sound of an animated sticker, so a still image is
// wrapped in a two-frame animation lasting as long as the audio.
export const animateSoundSticker = (webp: Buffer, seconds: number): Buffer => {
  if (webp.length < 12 || webp.toString('ascii', 0, 4) !== 'RIFF' || webp.toString('ascii', 8, 12) !== 'WEBP') return webp
  const chunks = readChunks(webp)
  const vp8x = chunks.find((c) => c.type === 'VP8X')
  if (chunks.some((c) => c.type === 'ANMF') || (vp8x && vp8x.data.length > 0 && (vp8x.data[0] & 0x02) !== 0)) return webp

  const image = chunks.find((c) => c.type === 'VP8 ' || c.type === 'VP8L')
  const size = image && frameSize(image.type, image.data)
  if (!image || !size) return webp

  const hasHeader = !!vp8x && vp8x.data.length >= 10
  const width = hasHeader ? vp8x.data.readUIntLE(4, 3) + 1 : size.width
  const height = hasHeader ? vp8x.data.readUIntLE(7, 3) + 1 : size.height
  const alpha = chunks.find((c) => c.type === 'ALPH')
  const icc = chunks.find((c) => c.type === 'ICCP')
  const exif = chunks.find((c) => c.type === 'EXIF')
  const hasAlpha = !!alpha || size.alpha || (hasHeader && (vp8x.data[0] & 0x10) !== 0)

  const header = Buffer.alloc(10)
  header[0] = 0x02 | (hasAlpha ? 0x10 : 0) | (icc ? 0x20 : 0) | (exif ? 0x08 : 0)
  header.writeUIntLE(width - 1, 4, 3)
  header.writeUIntLE(height - 1, 7, 3)

  const anim = Buffer.alloc(6)
  const frameData = Buffer.concat([
    ...(alpha ? [webpChunk('ALPH', alpha.data)] : []),
    webpChunk(image.type, image.data),
  ])

  const frame = (ms: number): Buffer => {
    const head = Buffer.alloc(16)
    head.writeUIntLE(width - 1, 6, 3)
    head.writeUIntLE(height - 1, 9, 3)
    head.writeUIntLE(Math.min(0xffffff, Math.max(1, Math.round(ms))), 12, 3)
    head[15] = 0x02 // no blending
    return webpChunk('ANMF', Buffer.concat([head, frameData]))
  }

  const build = (durations: number[]): Buffer => {
    const out = [
      webpChunk('VP8X', header),
      webpChunk('ANIM', anim),
      ...durations.map(frame),
    ]
    if (icc) out.push(webpChunk('ICCP', icc.data))
    if (exif) out.push(webpChunk('EXIF', exif.data))
    return riffWebp(out)
  }

  const totalMs = Math.min(0xffffff, Math.max(1, Math.round(seconds * 1000)))
  // Two frames instead of one so players see a real animation.
  if (totalMs >= 2) {
    const first = Math.floor(totalMs / 2)
    const two = build([first, totalMs - first])
    // Keep the 1 MB upload limit; drop the second frame if needed.
    if (two.length <= 1_000_000) return two
  }
  return build([totalMs])
}

// HMAC of every 64 KiB encrypted block, so streaming clients (iOS) can verify
// what they download before playing it.
export const audioSidecar = async (audio: Buffer, mediaKey: Uint8Array, fileEncSha256: Uint8Array): Promise<Buffer> => {
  const { iv, cipherKey, macKey } = await getMediaKeys(Buffer.from(mediaKey), 'audio')
  if (!iv || !cipherKey || !macKey) throw new Error('audio media keys missing')
  const cipher = createCipheriv('aes-256-cbc', cipherKey, iv)
  const encrypted = Buffer.concat([cipher.update(audio), cipher.final()])
  const mac = createHmac('sha256', macKey).update(iv).update(encrypted).digest().subarray(0, 10)
  const hash = createHash('sha256').update(encrypted).update(mac).digest()
  if (hash.length !== fileEncSha256.length || !timingSafeEqual(hash, Buffer.from(fileEncSha256))) {
    throw new Error('audio does not match its uploaded media key')
  }
  const parts: Buffer[] = []
  for (let start = 0; start < encrypted.length; start += SIDECAR_CHUNK) {
    const previous = start === 0 ? iv : encrypted.subarray(start - 16, start)
    const chunk = encrypted.subarray(start, start + SIDECAR_CHUNK)
    parts.push(createHmac('sha256', macKey).update(previous).update(chunk).digest().subarray(0, 10))
  }
  return Buffer.concat(parts)
}

/** Uploads both media parts and relays a sound sticker. Throws on failure. */
export const sendSoundSticker = async (sock: WASocket, chat: string, input: SoundStickerInput): Promise<void> => {
  // a false return means upstream Baileys grew the fields itself; the plain
  // object below is then encoded by the official code path.
  if (!ensureSoundStickerEncoding()) logger.warn('soundsticker: WAProto has native audioMessage support, encode patch skipped')

  const upload = sock.waUploadToServer
  const sticker = animateSoundSticker(input.sticker, input.seconds)
  const stickerPart = await prepareWAMessageMedia({ sticker }, { upload, mediaTypeOverride: 'sticker' })
  const audioPart = await prepareWAMessageMedia(
    { audio: input.audio, mimetype: AUDIO_MIMETYPE, seconds: input.seconds },
    { upload },
  )
  const audioMessage = audioPart?.audioMessage
  if (!stickerPart?.stickerMessage || !audioMessage) throw new Error('media upload returned no message')
  if (!audioMessage.mediaKey || !audioMessage.fileEncSha256) throw new Error('audio upload returned no keys')
  audioMessage.streamingSidecar = await audioSidecar(input.audio, audioMessage.mediaKey, audioMessage.fileEncSha256)

  const content: proto.IMessage = {
    stickerMessage: {
      ...stickerPart.stickerMessage,
      ...webpMeta(sticker),
      soundAudio: audioMessage,
    } as StickerWithSound,
  }
  const msg = generateWAMessageFromContent(chat, content, {
    userJid: sock.user?.id ?? '',
    ...(input.quoted ? { quoted: input.quoted } : {}),
  })
  await sock.relayMessage(chat, msg.message!, { messageId: msg.key.id! })
}
