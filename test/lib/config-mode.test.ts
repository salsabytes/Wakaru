import { test } from 'node:test'
import assert from 'node:assert/strict'
import { modeAllows, modeAllowsImplicit } from '../../src/lib/config.ts'

// The bug this locks: the mode gate only ran for groups, so in self/private a
// stranger's DM still reached the AI fallback (reply-to-bot / document caption).
test('self mode serves only the linked account and owners', () => {
  assert.equal(modeAllows('self', { fromMe: true, owner: false }), true)
  assert.equal(modeAllows('self', { fromMe: false, owner: true }), true)
  assert.equal(modeAllows('self', { fromMe: false, owner: false }), false)
})

test('private mode serves only owners', () => {
  assert.equal(modeAllows('private', { fromMe: false, owner: true }), true)
  assert.equal(modeAllows('private', { fromMe: false, owner: false }), false)
})

test('public and all serve everyone', () => {
  assert.equal(modeAllows('public', { fromMe: false, owner: false }), true)
  assert.equal(modeAllows('all', { fromMe: false, owner: false }), true)
})

// self = "commands only". A message the bot itself sent must never wake the AI
// fallback in any mode (that is the self-answer loop); private covers only who
// may talk, not what gets answered.
test('implicit AI replies: off for self mode and for the bot’s own messages', () => {
  assert.equal(modeAllowsImplicit('self', false), false)
  assert.equal(modeAllowsImplicit('self', true), false)
  assert.equal(modeAllowsImplicit('all', true), false)
  assert.equal(modeAllowsImplicit('all', false), true)
  assert.equal(modeAllowsImplicit('public', true), false)
  assert.equal(modeAllowsImplicit('public', false), true)
  assert.equal(modeAllowsImplicit('private', false), true)
})
