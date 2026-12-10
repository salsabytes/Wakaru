import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseYtSearch, searchYouTube } from '../../../src/lib/download/scrapers/youtube.ts'

const page = (items: any[]) => ({
  contents: { twoColumnSearchResultsRenderer: { primaryContents: { sectionListRenderer: { contents: [{ itemSectionRenderer: { contents: items } }] } } } },
})

const video = (id: string, title: string) => ({
  videoRenderer: { videoId: id, title: { runs: [{ text: title }] } },
})

const lockup = (id: string, title: string, contentType = 'LOCKUP_CONTENT_TYPE_VIDEO') => ({
  lockupViewModel: { contentId: id, contentType, metadata: { lockupMetadataViewModel: { title: { content: title } } } },
})

test('parses videoRenderer results (title runs joined)', () => {
  const j = page([
    { videoRenderer: { videoId: 'dQw4w9WgXcQ', title: { runs: [{ text: 'Never ' }, { text: 'Gonna' }] } } },
    { channelRenderer: { channelId: 'UCxxxxxxxx' } },
    video('abc123XYZ-_', 'Second'),
  ])
  assert.deepEqual(parseYtSearch(j), [
    { id: 'dQw4w9WgXcQ', title: 'Never Gonna' },
    { id: 'abc123XYZ-_', title: 'Second' },
  ])
})

test('parses lockupViewModel results (the A/B variant that used to return [])', () => {
  const j = page([
    lockup('dQw4w9WgXcQ', 'Never Gonna Give You Up'),
    lockup('PLXIclLvfETS0GFbNbRpwCgh1CGwO6Lrv', 'A playlist, not playable', 'LOCKUP_CONTENT_TYPE_PLAYLIST'),
    lockup('abc123XYZ-_', 'Second'),
  ])
  assert.deepEqual(parseYtSearch(j), [
    { id: 'dQw4w9WgXcQ', title: 'Never Gonna Give You Up' },
    { id: 'abc123XYZ-_', title: 'Second' },
  ])
})

test('unwraps richItemRenderer lockups and tolerates junk', () => {
  const j = page([
    { richItemRenderer: { content: lockup('dQw4w9WgXcQ', 'Wrapped') } },
    {},
    lockup('short', 'bad id'),
    lockup('abc123XYZ-_', '   '),
  ])
  assert.deepEqual(parseYtSearch(j), [{ id: 'dQw4w9WgXcQ', title: 'Wrapped' }])
  assert.deepEqual(parseYtSearch(null), [])
  assert.deepEqual(parseYtSearch({}), [])
})

// --- searchYouTube guards: cache, dedupe, rate-limit breaker ---
// fetch is stubbed per test and restored after; queries are unique per test
// because the module-level cache/breaker state is shared within this file.
const okJson = { ok: true, status: 200, json: async () => page([video('dQw4w9WgXcQ', 'Song')]), text: async () => '' }

const stubFetch = (handler: (url: string) => unknown) => {
  const calls: string[] = []
  const real = globalThis.fetch
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input)
    calls.push(url)
    return handler(url)
  }) as typeof fetch
  return { calls, restore: () => { globalThis.fetch = real } }
}

test('searchYouTube caches results: repeat (normalized) query fetches once', async () => {
  const s = stubFetch(() => okJson)
  try {
    const a = await searchYouTube('cache probe song one')
    const b = await searchYouTube('  Cache   Probe Song One ')
    assert.deepEqual(a, [{ id: 'dQw4w9WgXcQ', title: 'Song' }])
    assert.deepEqual(b, a)
    assert.equal(s.calls.length, 1)
  } finally { s.restore() }
})

test('searchYouTube dedupes concurrent identical queries', async () => {
  const s = stubFetch(() => okJson)
  try {
    const [a, b] = await Promise.all([searchYouTube('dedupe probe song two'), searchYouTube('dedupe probe song two')])
    assert.deepEqual(a, b)
    assert.equal(s.calls.length, 1)
  } finally { s.restore() }
})

// Last on purpose: tripping the breaker affects later network searches.
test('a /sorry redirect trips the breaker: next query fails fast, no scrape', async () => {
  let scrapeCalls = 0
  const s = stubFetch((url) => {
    if (url.includes('youtubei')) return { ok: false, status: 500, json: async () => ({}), text: async () => '' }
    scrapeCalls++
    return { ok: false, status: 302, json: async () => ({}), text: async () => '' }
  })
  try {
    await assert.rejects(searchYouTube('breaker probe one'), /rate limited/)
    await assert.rejects(searchYouTube('breaker probe two'), /rate limited/)
    assert.equal(scrapeCalls, 1)
  } finally { s.restore() }
})
