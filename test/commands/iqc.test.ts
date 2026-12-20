import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clock, parse } from '../../src/commands/converter/iqc.ts'

test('plain text becomes the chat message', () => {
  assert.deepEqual(parse('Halo semua'), { params: {}, text: 'Halo semua' })
})

test('theme flags are passed through', () => {
  assert.deepEqual(parse('-hitam Halo'), { params: { theme: 'hitam' }, text: 'Halo' })
  assert.deepEqual(parse('-tema dark Halo'), { params: { theme: 'dark' }, text: 'Halo' })
  // unknown flags become theme names (the plugin validates them)
  assert.deepEqual(parse('-sunset Halo'), { params: { theme: 'sunset' }, text: 'Halo' })
})

test('side, format, and scale flags map to plugin params', () => {
  assert.deepEqual(parse('-me Halo'), { params: { from: 'me' }, text: 'Halo' })
  assert.deepEqual(parse('-kanan Halo'), { params: { from: 'me' }, text: 'Halo' })
  assert.deepEqual(parse('-hd Halo'), { params: { scale: '2' }, text: 'Halo' })
  assert.deepEqual(parse('-scale 1.5 Halo'), { params: { scale: '1.5' }, text: 'Halo' })
  assert.deepEqual(parse('-webp Halo'), { params: { format: 'webp' }, text: 'Halo' })
})

test('clock flags accept 21.30 / 21:30 / 2130 and stay WIB', () => {
  assert.deepEqual(parse('-jam 21.30 Halo'), { params: { time: '21.30' }, text: 'Halo' })
  assert.deepEqual(parse('-jam 21:30 Halo'), { params: { time: '21.30' }, text: 'Halo' })
  assert.deepEqual(parse('-jam 2130 Halo'), { params: { time: '21.30' }, text: 'Halo' })
  assert.deepEqual(parse('-status 09.05 Halo'), { params: { statusBarTime: '09.05' }, text: 'Halo' })
  assert.deepEqual(parse('-bubble 7:05 Halo'), { params: { bubbleTime: '07.05' }, text: 'Halo' })
  assert.deepEqual(parse('-jam=21.30 Halo'), { params: { time: '21.30' }, text: 'Halo' })
})

test('status bar flags map to carrier/battery/signal', () => {
  assert.deepEqual(parse('-carrier Telkomsel Halo'), { params: { carrier: 'Telkomsel' }, text: 'Halo' })
  assert.deepEqual(parse('-baterai 80 Halo'), { params: { battery: '80' }, text: 'Halo' })
  assert.deepEqual(parse('-sinyal 3 Halo'), { params: { signal: '3' }, text: 'Halo' })
})

test('flags combine and the message keeps its line breaks', () => {
  assert.deepEqual(parse('-aurora -me -jam 21.30 Halo\ndunia'), {
    params: { theme: 'aurora', from: 'me', time: '21.30' },
    text: 'Halo\ndunia',
  })
})

test('a flag without a value never eats the text', () => {
  assert.deepEqual(parse('-jam Halo'), { params: {}, text: 'Halo' })
})

test('clock leaves anything unparseable alone', () => {
  assert.equal(clock('abc'), 'abc')
  assert.equal(clock('9.5'), '9.5')
  assert.equal(clock('9:05'), '09.05')
})
