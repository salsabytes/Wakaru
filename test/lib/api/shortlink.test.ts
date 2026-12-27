import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseShortlinkUrl, shortenUrl } from '../../../src/lib/api/shortlink.ts'

test('parseShortlinkUrl accepts http/https and rejects the rest', () => {
  assert.equal(parseShortlinkUrl('https://github.com/salsabytes/Wakaru'), 'https://github.com/salsabytes/Wakaru')
  assert.equal(parseShortlinkUrl('http://example.com/a b'), 'http://example.com/a')
  assert.equal(parseShortlinkUrl('github.com/salsabytes/Wakaru'), null)
  assert.equal(parseShortlinkUrl('ftp://example.com'), null)
  assert.equal(parseShortlinkUrl(''), null)
})

test('shortenUrl queries TinyURL and returns the plain-text short url', async () => {
  const realFetch = globalThis.fetch
  let seenUrl = ''
  globalThis.fetch = (async (url: string) => {
    seenUrl = String(url)
    return new Response('https://tinyurl.com/27dx3odv\n', { status: 200 })
  }) as typeof fetch
  try {
    const short = await shortenUrl('https://github.com/salsabytes/Wakaru')
    assert.equal(
      seenUrl,
      'https://tinyurl.com/api-create.php?url=https%3A%2F%2Fgithub.com%2Fsalsabytes%2FWakaru',
    )
    assert.equal(short, 'https://tinyurl.com/27dx3odv')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('shortenUrl throws on http errors and invalid replies', async () => {
  const realFetch = globalThis.fetch
  try {
    globalThis.fetch = (async () => new Response('error', { status: 500 })) as typeof fetch
    await assert.rejects(shortenUrl('https://example.com'), /tinyurl http 500/)
    globalThis.fetch = (async () => new Response('bukan url', { status: 200 })) as typeof fetch
    await assert.rejects(shortenUrl('https://example.com'), /tidak valid/)
  } finally {
    globalThis.fetch = realFetch
  }
})
