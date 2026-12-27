import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  extractMoodReply,
  formatMood,
  mergeMood,
  normalizeMoodState,
  stripMoodPreview,
  type AiMoodState,
} from '../../../src/lib/ai/aiMood.ts'

const dir = await mkdtemp(join(tmpdir(), 'wakaru-mood-'))
process.env.WAKARU_DATA_DIR = dir
const hist = await import('../../../src/lib/ai/aiHistory.ts')
const disk = await import('../../../src/lib/disk.ts')

after(async () => {
  disk.flushAll()
  await disk.whenIdle()
  await rm(dir, { recursive: true, force: true })
  delete process.env.WAKARU_DATA_DIR
})

test('reply mood marker is parsed and stripped from the visible text', () => {
  const raw =
    'hehe makasih ya!\n\n<!--mood:{"label":"Senang","level":4.6,"reason":"dipuji user karena gambarnya bagus"}-->\n'
  const got = extractMoodReply(raw)
  assert.equal(got.text, 'hehe makasih ya!')
  assert.deepEqual(got.mood, {
    label: 'senang',
    level: 5,
    reason: 'dipuji user karena gambarnya bagus',
  })
})

test('malformed mood markers are hidden and the last valid one wins', () => {
  assert.deepEqual(extractMoodReply('oke\n<!--mood:not-json-->'), { text: 'oke' })
  const two = extractMoodReply(
    'halo\n<!--mood:{"label":"malu","level":2,"reason":"dipuji"}-->\n<!--mood:{"label":"iseng","level":4,"reason":"diajak bercanda"}-->',
  )
  assert.equal(two.text, 'halo')
  assert.deepEqual(two.mood, { label: 'iseng', level: 4, reason: 'diajak bercanda' })
})

test('mood level and reason are sanitized and recent shifts stay capped', () => {
  let state: AiMoodState | undefined
  for (let i = 0; i < 9; i++) {
    state = mergeMood(state, { label: ` Mood ${i} `, level: i % 2 ? 9 : -2, reason: `alasan ${i}` }, 1000 + i)
  }
  assert.ok(state)
  assert.equal(state.recent.length, 6)
  assert.equal(state.recent.at(-1)?.label, 'mood 7')
  assert.equal(state.level, 1)
  assert.equal(state.at, 1008)

  const same = mergeMood(state, { label: 'mood 8', level: 1, reason: 'alasan 8' }, 9999)
  assert.equal(same?.at, 1008)
  assert.equal(same?.recent.length, 6)

  const stored = normalizeMoodState({
    label: 'x'.repeat(80),
    level: 12,
    reason: 'y'.repeat(300),
    at: 50,
    recent: Array.from({ length: 10 }, (_, i) => ({ label: `m${i}`, level: 3, reason: 'ok', at: i })),
  })
  assert.equal(stored?.label.length, 24)
  assert.equal(stored?.level, 5)
  assert.equal(stored?.reason.length, 140)
  assert.equal(stored?.recent.length, 6)
})

test('prompt mood block has current state, reason, recent shifts and marker format', () => {
  const state = mergeMood(undefined, { label: 'malu', level: 3, reason: 'dipuji user' }, 1_000)
  const after = mergeMood(state, { label: 'senang', level: 4, reason: 'diajak ngobrol seru' }, 61_000)
  const block = formatMood(after, 121_000)
  assert.match(block, /now: senang \(4\/5\) — diajak ngobrol seru \[1m ago\]/)
  assert.match(block, /recent shifts: malu \(3\/5\) — dipuji user/)
  assert.match(block, /<!--mood:\{"label":"senang","level":4,"reason":"[^"]+"\}-->/)
  assert.match(formatMood(undefined), /now: netral \(3\/5\)/)
})

test('streaming preview hides complete and partial mood markers', () => {
  assert.equal(stripMoodPreview('halo\n<!--mood:{"label":"s'), 'halo')
  assert.equal(stripMoodPreview('halo\n<!--mood:{"label":"senang","level":4,"reason":"ok"}-->\n'), 'halo')
  assert.equal(stripMoodPreview('halo biasa'), 'halo biasa')
})

test('mood is saved with history, kept across turns, and cleared on reset', async () => {
  const key = 'mood:persist'
  hist.saveAiHistory(key, 'halo', 'hai juga')
  hist.setAiMood(key, { label: 'senang', level: 4, reason: 'disapa ramah' })
  hist.saveAiHistory(key, 'lanjut', 'oke')
  assert.equal(hist.getAiMood(key)?.label, 'senang')
  assert.equal(hist.getAiMood(key)?.reason, 'disapa ramah')
  assert.deepEqual(
    hist.getAiHistory(key).map((m) => m.content),
    ['halo', 'hai juga', 'lanjut', 'oke'],
  )

  await disk.saveJsonNow('ai-history.json')
  const raw = JSON.parse(await readFile(join(dir, 'ai-history.json'), 'utf8'))
  assert.equal(raw[key][2].label, 'senang')
  assert.equal(raw[key][2].level, 4)
  assert.equal(raw[key][0].at(-1).content, 'oke')

  hist.clearAiHistory(key)
  assert.equal(hist.getAiMood(key), undefined)
  await disk.saveJsonNow('ai-history.json')
  const cleared = JSON.parse(await readFile(join(dir, 'ai-history.json'), 'utf8'))
  assert.equal(cleared[key], undefined)
})
