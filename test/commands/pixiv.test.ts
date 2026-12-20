import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  parsePixivArgs,
  filterRating,
  filterUnseen,
  rememberSeen,
  type PixivWork,
} from '../../src/lib/api/pixiv.ts'

const work = (pid: number, adult: boolean, tags: string[] = []): PixivWork => ({
  pid,
  title: `work ${pid}`,
  author: 'someone',
  tags,
  adult,
  imageUrl: `https://i.pximg.net/${pid}.jpg`,
  pageUrl: `https://www.pixiv.net/artworks/${pid}`,
})

test('pixiv args parse query, flags, tags, and count', () => {
  assert.deepEqual(parsePixivArgs('alya kujou'), { query: 'alya kujou', r18: false, tags: [], count: 5 })
  assert.deepEqual(parsePixivArgs('alya --r18 --jumlah 3'), { query: 'alya', r18: true, tags: [], count: 3 })
  assert.deepEqual(parsePixivArgs('--tag=maid --genre school -n 99'), {
    query: '',
    r18: false,
    tags: ['maid', 'school'],
    count: 10,
  })
  assert.equal(parsePixivArgs('alya --r18 --aman').r18, false)
  assert.equal(parsePixivArgs('').query, '')
})

test('safe mode drops adult works even when the upstream flag lies', () => {
  const works = [work(1, false), work(2, true), work(3, false, ['R-18']), work(4, false, ['maid'])]
  assert.deepEqual(filterRating(works, false).map((w) => w.pid), [1, 4])
  assert.deepEqual(filterRating(works, true).map((w) => w.pid), [2, 3])
})

test('anti-duplicate is per chat, not across groups', () => {
  const works = [work(10, false), work(11, false)]
  rememberSeen('group-a@g.us', [works[0]])
  assert.deepEqual(filterUnseen('group-a@g.us', works).map((w) => w.pid), [11])
  assert.deepEqual(filterUnseen('group-b@g.us', works).map((w) => w.pid), [10, 11])
})
