import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseTranslateArgs } from '../../../src/lib/api/translate.ts'

test('parseTranslateArgs takes a leading language code as the target', () => {
  assert.deepEqual(parseTranslateArgs('ja halo apa kabar'), { to: 'ja', text: 'halo apa kabar' })
  assert.deepEqual(parseTranslateArgs('zh-tw 你好世界'), { to: 'zh-tw', text: '你好世界' })
})

test('parseTranslateArgs defaults to Indonesian without a code', () => {
  assert.deepEqual(parseTranslateArgs('hello how are you'), { to: 'id', text: 'hello how are you' })
})
