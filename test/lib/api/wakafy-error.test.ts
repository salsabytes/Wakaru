import { test } from 'node:test'
import assert from 'node:assert/strict'
import { wakafy } from '../../../src/lib/api/wakafy.ts'

test('wakafy error keeps 5xx readable and retryable', () => {
  const html = '<html><head><title>504 Gateway Time-out</title></head><body><h1>504 Gateway Time-out</h1></body></html>'
  const err = wakafy.error(504, html)
  assert.match(err.message, /http 504/)
  assert.match(err.message, /Gateway Time-out/)
  assert.doesNotMatch(err.message, /<html>/)
  assert.match(wakafy.error(503, '{"error":"busy"}').message, /http 503/)
  assert.equal(wakafy.error(401, '').message, 'wakafy: unauthorized (cek WAKAFY_API_KEY)')
})

test('wakafy error unwraps JSON error strings with quotes and stack traces', () => {
  const body = JSON.stringify({
    error: 'iqc: tema tidak dikenal "x" — contoh: whatsapp\n    at buildOptions (file:///root/x)',
  })
  assert.equal(
    wakafy.error(400, body).message,
    'iqc: tema tidak dikenal "x" — contoh: whatsapp\n    at buildOptions (file:///root/x)',
  )
  // truncated bodies still return the readable message, without the stack
  assert.equal(wakafy.error(400, body.slice(0, 60)).message, 'iqc: tema tidak dikenal "x" — contoh: whatsapp')
})
