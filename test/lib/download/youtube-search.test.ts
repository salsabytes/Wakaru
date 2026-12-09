import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseYtSearch } from '../../../src/lib/download/scrapers/youtube.ts'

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
