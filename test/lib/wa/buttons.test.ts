import { test } from 'node:test'
import assert from 'node:assert/strict'
import { proto, type WAMessage, type WASocket } from 'baileys'
import { sendLegacyList } from '../../../src/lib/wa/buttons.ts'
import { serializeMessage } from '../../../src/lib/wa/serialize.ts'
import { parseButtonPick } from '../../../src/lib/play.ts'

test('sendLegacyList relays a legacy listMessage with rows + cancel', async () => {
  const calls: { jid: string; message: any; opts: any }[] = []
  const sock = {
    user: { id: '628000@s.whatsapp.net' },
    relayMessage: async (jid: string, message: any, opts: any) => { calls.push({ jid, message, opts }) },
  } as unknown as WASocket

  const msg = await sendLegacyList(sock, '123@g.us', {
    text: 'hasil cari\n1. One\n2. Two',
    buttonText: '🎵 Pilih lagu',
    footer: '3 menit aja ya',
    sections: [{
      rows: [
        { title: '1. One', id: 'play:1' },
        { title: '2. Two', description: 'full title here', id: 'play:2' },
        { title: '❌ Batal', id: 'play:cancel' },
      ],
    }],
  })

  assert.equal(calls.length, 1)
  assert.equal(calls[0].jid, '123@g.us')
  assert.equal(calls[0].opts.messageId, msg.key.id)
  // without the biz list node WA Web drops the message silently; the
  // product_list type is the delivery trick, the payload stays SINGLE_SELECT
  assert.deepEqual(calls[0].opts.additionalNodes, [
    { tag: 'biz', attrs: {}, content: [{ tag: 'list', attrs: { type: 'product_list', v: '2' } }] },
  ])
  const lm = (calls[0].message.listMessage ?? {}) as any
  assert.equal(lm.buttonText, '🎵 Pilih lagu')
  assert.equal(lm.description, 'hasil cari\n1. One\n2. Two')
  assert.equal(lm.footerText, '3 menit aja ya')
  assert.equal(lm.listType, proto.Message.ListMessage.ListType.SINGLE_SELECT)
  assert.deepEqual(
    lm.sections[0].rows.map((r: any) => ({ title: r.title, rowId: r.rowId })),
    [
      { title: '1. One', rowId: 'play:1' },
      { title: '2. Two', rowId: 'play:2' },
      { title: '❌ Batal', rowId: 'play:cancel' },
    ],
  )
  assert.equal(lm.sections[0].rows[1].description, 'full title here')
})

test('quick reply tap serializes to a play button pick', () => {
  const m = serializeMessage({
    key: { id: 'X2', remoteJid: '123@g.us', participant: '628111@s.whatsapp.net', fromMe: false },
    pushName: 'Tester',
    message: {
      templateButtonReplyMessage: {
        selectedId: 'play:abc123:3',
        selectedDisplayText: '3. Song',
      },
    },
  } as unknown as WAMessage)
  assert.equal(m.button?.id, 'play:abc123:3')
  assert.equal(parseButtonPick(m.button?.id ?? '')?.index, 2)
})

test('legacy list tap serializes to a play button pick', () => {
  const m = serializeMessage({
    key: { id: 'X1', remoteJid: '123@g.us', participant: '628111@s.whatsapp.net', fromMe: false },
    pushName: 'Tester',
    message: {
      listResponseMessage: {
        title: '2. Two',
        singleSelectReply: { selectedRowId: 'play:abc123:2' },
      },
    },
  } as unknown as WAMessage)
  assert.equal(m.button?.id, 'play:abc123:2')
  assert.equal(parseButtonPick(m.button?.id ?? '')?.index, 1)
})
