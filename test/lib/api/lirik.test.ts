import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseLyricsQuery, pickLyrics, searchLyrics } from '../../../src/lib/api/lirik.ts'

test('parseLyricsQuery accepts free text and "title - artist"', () => {
  assert.deepEqual(parseLyricsQuery('evaluasi hindia'), {
    title: 'evaluasi hindia',
    artist: '',
    query: 'evaluasi hindia',
  })
  assert.deepEqual(parseLyricsQuery('Evaluasi - Hindia'), {
    title: 'Evaluasi',
    artist: 'Hindia',
    query: 'Evaluasi - Hindia',
  })
})

test('pickLyrics prefers the exact track over official-video duplicates', () => {
  const items = [
    { trackName: 'Hindia - Evaluasi (Official Music Video)', artistName: 'Hindia', plainLyrics: 'versi video' },
    { trackName: 'Evaluasi', artistName: 'Hindia', albumName: 'Menari Dengan Bayangan', plainLyrics: 'lirik asli' },
    { trackName: 'Evaluasi', artistName: 'Orang Lain', plainLyrics: 'lirik lain' },
  ]
  const r = pickLyrics(items, 'Evaluasi', 'Hindia')
  assert.equal(r?.lyrics, 'lirik asli')
  assert.equal(r?.album, 'Menari Dengan Bayangan')
})

test('pickLyrics skips instrumental and lyric-less entries', () => {
  assert.equal(pickLyrics([{ trackName: 'X', plainLyrics: null }], 'X', ''), null)
  assert.equal(pickLyrics([{ trackName: 'X', plainLyrics: 'la', instrumental: true }], 'X', ''), null)
  assert.equal(pickLyrics([], 'X', ''), null)
})

test('searchLyrics queries LRCLIB and returns the best match', async () => {
  const realFetch = globalThis.fetch
  let seenUrl = ''
  globalThis.fetch = (async (url: string) => {
    seenUrl = String(url)
    return new Response(
      JSON.stringify([
        { trackName: 'Evaluasi', artistName: 'Hindia', albumName: 'Menari Dengan Bayangan', plainLyrics: 'baris satu' },
      ]),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  }) as typeof fetch
  try {
    const r = await searchLyrics('evaluasi hindia')
    assert.match(seenUrl, /^https:\/\/lrclib\.net\/api\/search\?q=evaluasi%20hindia$/)
    assert.equal(r?.title, 'Evaluasi')
    assert.equal(r?.artist, 'Hindia')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('searchLyrics throws on http errors so the command can report failure', async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response('down', { status: 503 })) as typeof fetch
  try {
    await assert.rejects(() => searchLyrics('evaluasi'), /lrclib http 503/)
  } finally {
    globalThis.fetch = realFetch
  }
})
