import { proto, generateWAMessageFromContent, prepareWAMessageMedia, isJidGroup, type WASocket, type BinaryNode } from 'baileys'

export interface Button {
  id?: string
  text: string
  // when set, the button opens the link (cta_url) instead of replying (quick_reply)
  url?: string
}

export interface ButtonsContent {
  text: string
  footer?: string
  buttons: Button[]
}

export interface ListRow {
  header?: string
  title: string
  description?: string
  id: string
}

export interface ListSection {
  title?: string
  rows: ListRow[]
}

export interface ListContent {
  text: string
  title?: string
  footer?: string
  sections: ListSection[]
}

export interface CarouselCard {
  image: string | Buffer
  title?: string
  body?: string
  footer?: string
  buttons?: Button[]
}

export interface CarouselContent {
  text: string
  cards: CarouselCard[]
}

const nativeButton = (b: Button) =>
  b.url
    ? {
        name: 'cta_url',
        buttonParamsJson: JSON.stringify({ display_text: b.text, url: b.url, merchant_url: b.url }),
      }
    : {
        name: 'quick_reply',
        buttonParamsJson: JSON.stringify({ display_text: b.text, id: b.id ?? '' }),
      }

// Biz attrs must match the battle-tested shape.
// Empty attrs render the buttons, but some clients never wire the taps.
const bizNodes = (): BinaryNode[] => [
  {
    tag: 'biz',
    attrs: {
      actual_actors: '2',
      host_storage: '2',
      privacy_mode_ts: String(Math.floor(Date.now() / 1000)),
    },
    content: [
      {
        tag: 'interactive',
        attrs: { type: 'native_flow', v: '1' },
        content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }],
      },
      { tag: 'quality_control', attrs: { source_type: 'third_party' } },
    ],
  },
]

async function relayInteractive(sock: WASocket, jid: string, interactiveMessage: proto.Message.IInteractiveMessage) {
  const msg = generateWAMessageFromContent(jid, { interactiveMessage }, { userJid: sock.user!.id })
  await sock.relayMessage(jid, msg.message!, { messageId: msg.key.id!, additionalNodes: bizNodes() })
  return msg
}

export async function sendButtons(sock: WASocket, jid: string, c: ButtonsContent) {
  const interactiveMessage = proto.Message.InteractiveMessage.create({
    body: { text: c.text },
    ...(c.footer ? { footer: { text: c.footer } } : {}),
    nativeFlowMessage: {
      buttons: c.buttons.map(nativeButton),
    },
  })
  return relayInteractive(sock, jid, interactiveMessage)
}

// upload each image and relay as a scrollable card carousel (2-10 image cards)
export async function sendCarousel(sock: WASocket, jid: string, c: CarouselContent) {
  const built = await Promise.allSettled(
    c.cards.slice(0, 10).map(async (card) => {
      const media = await prepareWAMessageMedia(
        { image: typeof card.image === 'string' ? { url: card.image } : card.image },
        { upload: sock.waUploadToServer },
      )
      return proto.Message.InteractiveMessage.create({
        header: { title: card.title, hasMediaAttachment: true, imageMessage: media.imageMessage },
        ...(card.body ? { body: { text: card.body } } : {}),
        ...(card.footer ? { footer: { text: card.footer } } : {}),
        ...(card.buttons?.length ? { nativeFlowMessage: { buttons: card.buttons.map(nativeButton) } } : {}),
      })
    }),
  )
  const cards = built.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
  if (!cards.length) throw new Error('carousel: no card media uploaded')

  const interactiveMessage = proto.Message.InteractiveMessage.create({
    body: { text: c.text },
    carouselMessage: {
      cards,
      messageVersion: 1,
      carouselCardType: proto.Message.InteractiveMessage.CarouselMessage.CarouselCardType.HSCROLL_CARDS,
    },
  })
  return relayInteractive(sock, jid, interactiveMessage)
}

export interface LegacyListContent {
  text: string
  buttonText: string
  footer?: string
  sections: { title?: string; rows: { title: string; description?: string; id: string }[] }[]
}

// Legacy listMessage (not native_flow single_select): renders and taps on
// multi-device companions (Web/Desktop) where native_flow buttons often
// don't. Replies arrive as listResponseMessage, which the serializer maps
// to the same button ids (singleSelectReply.selectedRowId).
// A legacy listMessage must travel with <biz><list/></biz> or WhatsApp Web
// drops it silently (no error, nothing renders). The payload stays
// SINGLE_SELECT, but the node must advertise product_list v2: forcing that
// type is the known trick (wppconnect/wa-js) that gets the server to deliver
// it. Baileys' own getBizNodeForMessage would emit single_select here, which
// is why we build the node by hand.
const listBizNode = (): BinaryNode[] => [
  { tag: 'biz', attrs: {}, content: [{ tag: 'list', attrs: { type: 'product_list', v: '2' } }] },
]

export async function sendLegacyList(sock: WASocket, jid: string, o: LegacyListContent) {
  const listMessage = proto.Message.ListMessage.create({
    description: o.text,
    buttonText: o.buttonText,
    listType: proto.Message.ListMessage.ListType.SINGLE_SELECT,
    ...(o.footer ? { footerText: o.footer } : {}),
    sections: o.sections.map((s) => ({
      ...(s.title ? { title: s.title } : {}),
      rows: s.rows.map((r) => ({
        title: r.title,
        ...(r.description ? { description: r.description } : {}),
        rowId: r.id,
      })),
    })),
  })
  const msg = generateWAMessageFromContent(jid, { listMessage }, { userJid: sock.user!.id })
  await sock.relayMessage(jid, msg.message!, { messageId: msg.key.id!, additionalNodes: listBizNode() })
  return msg
}

export async function sendList(sock: WASocket, jid: string, o: ListContent) {
  const interactiveMessage = proto.Message.InteractiveMessage.create({
    body: { text: o.text },
    ...(o.footer ? { footer: { text: o.footer } } : {}),
    nativeFlowMessage: {
      buttons: [
        {
          name: 'single_select',
          buttonParamsJson: JSON.stringify({
            title: o.title ?? 'Pilih',
            sections: o.sections.map((s) => ({
              ...(s.title ? { title: s.title } : {}),
              rows: s.rows.map((r) => ({
                ...(r.header ? { header: r.header } : {}),
                title: r.title,
                ...(r.description ? { description: r.description } : {}),
                id: r.id,
              })),
            })),
          }),
        },
      ],
    },
  })
  return relayInteractive(sock, jid, interactiveMessage)
}

