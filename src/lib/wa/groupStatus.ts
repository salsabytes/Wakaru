import { randomBytes } from 'node:crypto'
import { generateWAMessageFromContent, getContentType, prepareWAMessageMedia, proto, type WASocket } from 'baileys'

// WhatsApp publishes a group status as an ORDINARY group message wrapped in
// `groupStatusMessageV2` (proto field 103) whose inner content carries
// `contextInfo.isGroupStatus` (field 66). Stock Baileys rc14 has no sugar for
// it: `sendMessage(chat, { text, groupStatus: true })` silently sends a normal
// message (that key is a fork-only feature and gets dropped), and sendMessage()
// never forwards `additionalNodes`, which the `<meta>` below needs. So this goes
// through relayMessage(), same as src/lib/wa/buttons.ts does.
//
// ponytail: `3EB0` id prefix + the meta node are copied from the phone app and
// from WhiskeySockets/Baileys#2903 (verified there for admin revoke).
//
// The wrap itself MUST happen in the socket's `patchMessageBeforeSending` hook,
// not before relayMessage(): relayMessage reads the `<enc mediatype>` attr off
// the RAW message via getMediaType() and only afterwards runs the patch. A
// photo/video status wrapped too early has no top-level imageMessage, so the
// mediatype marker disappears and WhatsApp drops the media without any error
// (text needs no mediatype — that is why text statuses always worked).

export const GROUP_STATUS_ID_PREFIX = '3EB0'

export interface GroupStatusInput {
  text?: string
  image?: Buffer
  video?: Buffer
  gif?: boolean
  // only meaningful for text-only statuses
  backgroundColor?: string
  font?: number
  // JID shown in the clients' "Added by …" line. Unverified on a live client:
  // the proto slot exists (StatusAttribution.groupStatus.authorJid), but WA may
  // ignore it and fall back to the sending account.
  authorJid?: string
}

/** Status message ids use their own 3EB0 + 16 random bytes convention. */
export const generateGroupStatusId = (): string =>
  `${GROUP_STATUS_ID_PREFIX}${randomBytes(16).toString('hex').toUpperCase()}`

// WA stores status text colours as 0xAARRGGBB fixed32, not a css string.
const argb = (hex: string): number => parseInt(`FF${hex.replace('#', '').padStart(6, '0')}`, 16)

/** Flags the top-level content node as a group status (the raw send shape). */
export const markGroupStatus = (inner: proto.IMessage, authorJid?: string): proto.IMessage => {
  const key = getContentType(inner)
  if (!key) throw new Error('groupStatus: empty message content')
  const body = inner[key] as { contextInfo?: proto.IContextInfo } & Record<string, unknown>
  body.contextInfo = {
    ...(body.contextInfo ?? {}),
    isGroupStatus: true,
    // which name the viewer puts next to "Added by …"
    ...(authorJid
      ? {
          statusAttributions: [
            { type: proto.StatusAttribution.Type.GROUP_STATUS, groupStatus: { authorJid } },
          ],
        }
      : {}),
  }
  return inner
}

/**
 * `patchMessageBeforeSending` hook: turns a marked message into the
 * groupStatusMessageV2 envelope relayMessage() encodes. Idempotent, and a no-op
 * for every other message (Baileys runs the hook on all sends).
 */
export const wrapGroupStatus = (message: proto.IMessage): proto.IMessage => {
  if (message.groupStatusMessageV2) return message
  const node = message.extendedTextMessage ?? message.imageMessage ?? message.videoMessage
  if (node?.contextInfo?.isGroupStatus !== true) return message
  const secret = message.messageContextInfo?.messageSecret
    ? Buffer.from(message.messageContextInfo.messageSecret)
    : randomBytes(32)
  // messageContextInfo belongs on the envelope, not on the inner message
  const inner: proto.IMessage = { ...message }
  delete inner.messageContextInfo
  // The envelope is written onto the SAME object relayMessage received: rc14
  // caches that reference for message retries and re-encodes it without calling
  // this hook, so a copy here would leak the status as a normal group message
  // whenever a member's device asks for a retry.
  for (const k of ['extendedTextMessage', 'imageMessage', 'videoMessage'] as const) delete message[k]
  delete message.messageContextInfo
  // written out explicitly instead of a dynamic key: the wrapper field has to
  // survive WAProto.create()
  return proto.Message.create(
    Object.assign(message, {
      messageContextInfo: { messageSecret: secret },
      groupStatusMessageV2: { message: inner },
    }),
  )
}

const buildInner = async (sock: WASocket, input: GroupStatusInput): Promise<proto.IMessage> => {
  if (input.video) {
    const media = { video: input.video, caption: input.text, gifPlayback: input.gif === true }
    return (await prepareWAMessageMedia(media, { upload: sock.waUploadToServer })) as proto.IMessage
  }
  if (input.image) {
    const media = { image: input.image, caption: input.text }
    return (await prepareWAMessageMedia(media, { upload: sock.waUploadToServer })) as proto.IMessage
  }
  const ext: proto.Message.IExtendedTextMessage = { text: input.text ?? '' }
  if (input.backgroundColor) ext.backgroundArgb = argb(input.backgroundColor)
  if (input.font !== undefined) ext.font = input.font as proto.Message.ExtendedTextMessage.FontType
  return { extendedTextMessage: ext }
}

/** Publishes a 24h status to a specific group. Throws on failure. */
export const sendGroupStatus = async (sock: WASocket, chat: string, input: GroupStatusInput): Promise<string> => {
  const content = markGroupStatus(await buildInner(sock, input), input.authorJid)
  const msg = generateWAMessageFromContent(chat, content, {
    userJid: sock.user?.id ?? '',
    messageId: generateGroupStatusId(),
  })
  if (!msg.message || typeof msg.key.id !== 'string') throw new Error('groupStatus: gagal generate pesan')
  return sock.relayMessage(chat, msg.message, {
    messageId: msg.key.id,
    // server accepts the payload without this but nothing shows on members'
    // phones (Baileys#2903) — the same node is what makes an admin revoke work
    additionalNodes: [{ tag: 'meta', attrs: { is_group_status: 'true', origin: 'group_status' } }],
  })
}
