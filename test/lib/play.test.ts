import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseButtonPick, parsePick } from '../../src/lib/play.ts'
import { isWakafyGatewayError } from '../../src/lib/download/youtube-dl.ts'

test('play button ids carry their search session', () => {
  assert.deepEqual(parseButtonPick('play:abc123:2'), { session: 'abc123', index: 1, mode: undefined })
  assert.deepEqual(parseButtonPick('play:abc123:2:mp3'), { session: 'abc123', index: 1, mode: 'audio' })
  assert.deepEqual(parseButtonPick('play:abc123:5:mp4'), { session: 'abc123', index: 4, mode: 'video' })
  // pre-session ids no longer parse, so an old button can't act on a new search
  assert.equal(parseButtonPick('play:2'), undefined)
  assert.equal(parseButtonPick('play:2:mp3'), undefined)
  assert.equal(parseButtonPick('play:abc123:cancel'), undefined)
})

test('text picks still parse number + format', () => {
  assert.deepEqual(parsePick('2 mp4'), { index: 1, mode: 'video' })
  assert.deepEqual(parsePick('1'), { index: 0, mode: undefined })
})

test('wakafy gateway errors fail fast, other refusals do not', () => {
  assert.equal(isWakafyGatewayError(new Error('wakafy: http 504 (504 Gateway Time-out)')), true)
  assert.equal(isWakafyGatewayError(new Error('wakafy: http 502 (server down/timeout)')), true)
  assert.equal(isWakafyGatewayError(new Error('download http 503: busy')), true)
  const timeout = new Error('The operation was aborted due to timeout')
  timeout.name = 'TimeoutError'
  assert.equal(isWakafyGatewayError(timeout), true)
  assert.equal(isWakafyGatewayError(new Error('wakafy: video unavailable')), false)
  assert.equal(isWakafyGatewayError(new Error('download http 422: unsupported')), false)
})
