import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isConnectionClosed, makeLiveSock } from '../../../src/lib/wa/liveSock.ts'

const closed = () => Object.assign(new Error('Connection Closed'), { output: { statusCode: 428 } })

type FakeSock = {
  name: string
  user?: { id: string }
  sendMessage: (chat: string, text: string) => Promise<string>
  groupParticipantsUpdate: (chat: string) => Promise<string>
  on: (event: string) => string
}

const fake = (name: string, fail?: () => Error): FakeSock => ({
  name,
  user: { id: `${name}@s.whatsapp.net` },
  sendMessage: async (chat, text) => {
    if (fail) throw fail()
    return `${name}:${chat}:${text}`
  },
  groupParticipantsUpdate: async (chat) => {
    if (fail) throw fail()
    return `${name}:${chat}`
  },
  on: (event) => `${name}:${event}`,
})

test('isConnectionClosed matches only 428', () => {
  assert.equal(isConnectionClosed(closed()), true)
  assert.equal(isConnectionClosed(Object.assign(new Error('x'), { output: { statusCode: 500 } })), false)
  assert.equal(isConnectionClosed(undefined), false)
})

test('a held handle follows the socket swap on reconnect', async () => {
  let current: FakeSock | undefined = fake('old')
  const live = makeLiveSock(() => current, async () => true)
  current = fake('new')
  assert.equal(await live.sendMessage('chat', 'hi'), 'new:chat:hi')
  assert.equal(live.user?.id, 'new@s.whatsapp.net')
  assert.equal('sendMessage' in live, true)
})

test('sync methods stay sync', () => {
  const live = makeLiveSock(() => fake('a'), async () => true)
  assert.equal(live.on('x'), 'a:x')
})

test('428 waits for the reconnect and retries once on the new socket', async () => {
  let current: FakeSock | undefined = fake('old', closed)
  let waited = 0
  const live = makeLiveSock(() => current, async () => {
    waited++
    current = fake('new')
    return true
  })
  assert.equal(await live.sendMessage('chat', 'hi'), 'new:chat:hi')
  assert.equal(waited, 1)
})

test('other errors are not retried', async () => {
  let waited = 0
  const live = makeLiveSock(
    () => fake('a', () => new Error('boom')),
    async () => {
      waited++
      return true
    },
  )
  await assert.rejects(live.sendMessage('chat', 'hi'), /boom/)
  assert.equal(waited, 0)
})

test('gives up when the reconnect times out or the socket never changes', async () => {
  const dead = fake('dead', closed)
  const timedOut = makeLiveSock(() => fake('a', closed), async () => false)
  await assert.rejects(timedOut.sendMessage('chat', 'hi'), /Connection Closed/)
  const same = makeLiveSock(() => dead, async () => true)
  await assert.rejects(same.sendMessage('chat', 'hi'), /Connection Closed/)
})

test('waits for a socket other than the failed one (428 before its close event)', async () => {
  const old = fake('old', closed)
  let current: FakeSock | undefined = old
  const asked: FakeSock[] = []
  const live = makeLiveSock(() => current, async (failed) => {
    asked.push(failed)
    current = fake('new')
    return true
  })
  assert.equal(await live.sendMessage('chat', 'hi'), 'new:chat:hi')
  assert.deepEqual(asked, [old])
})

test('non-idempotent calls are never retried on 428', async () => {
  let current: FakeSock | undefined = fake('old', closed)
  let waited = 0
  const live = makeLiveSock(() => current, async () => {
    waited++
    current = fake('new')
    return true
  })
  await assert.rejects(live.groupParticipantsUpdate('chat'), /Connection Closed/)
  assert.equal(waited, 0)
})
