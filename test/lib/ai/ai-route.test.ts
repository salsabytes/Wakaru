import test from 'node:test'
import assert from 'node:assert/strict'

import { extractChatRecapCount, heuristicIntent, isChatRecapRequest, isUrlResearchRequest, isImageRequest } from '../../../src/lib/ai/aiRoute.ts'

test('extractChatRecapCount detects recap count', () => {
  assert.equal(extractChatRecapCount('coba rekap 20 chat terakhir'), 20)
  assert.equal(extractChatRecapCount('tolong rangkum 15 pesan terakhir'), 15)
  assert.equal(extractChatRecapCount('last 30 messages'), 30)
  assert.equal(extractChatRecapCount('rekap chat terakhir'), null)
  assert.equal(extractChatRecapCount('ringkas 200 pesan terakhir'), 50)
})

test('isChatRecapRequest detects chat recap but not url summary', () => {
  assert.equal(isChatRecapRequest('rekap 20 chat terakhir'), true)
  assert.equal(isChatRecapRequest('tolong rangkum pesan terakhir'), true)
  assert.equal(isChatRecapRequest('summarize last 10 messages'), true)
  assert.equal(isChatRecapRequest('rangkum isi url ini https://example.com'), false)
  assert.equal(isChatRecapRequest('rekap 20 chat terakhir https://example.com'), false)
  assert.equal(isChatRecapRequest('apa kabar'), false)
})

test('isUrlResearchRequest detects url research', () => {
  assert.equal(isUrlResearchRequest('rangkum isi https://example.com'), true)
  assert.equal(isUrlResearchRequest('cek https://github.com/foo/bar'), true)
  assert.equal(isUrlResearchRequest('https://example.com'), false)
  assert.equal(isUrlResearchRequest('jelasin ini https://example.com/page'), true)
})

test('isImageRequest detects image asks', () => {
  assert.equal(isImageRequest('carikan gambar kucing'), true)
  assert.equal(isImageRequest('wallpaper anime'), true)
  assert.equal(isImageRequest('rekap 20 chat terakhir'), false)
})

test('favorite sticker requests route as bot actions in fallback', () => {
  assert.equal(heuristicIntent('simpan stiker ini ke favorit').intent, 'bot_action')
  assert.equal(heuristicIntent('kirim stiker sedih dong').intent, 'bot_action')
})
