import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatMlbb, parseMlbbTarget, type MlbbResult } from '../../src/lib/mlbb.ts'

test('parseMlbbTarget accepts the common id/server shapes', () => {
  assert.deepEqual(parseMlbbTarget('8961254 2201'), { id: 8961254, server: 2201 })
  assert.deepEqual(parseMlbbTarget('8961254 (2201)'), { id: 8961254, server: 2201 })
  assert.deepEqual(parseMlbbTarget('8961254,2201'), { id: 8961254, server: 2201 })
  assert.deepEqual(parseMlbbTarget('8961254/2201'), { id: 8961254, server: 2201 })
  assert.deepEqual(parseMlbbTarget('  8961254   2201  '), { id: 8961254, server: 2201 })
})

test('parseMlbbTarget rejects missing or non-numeric input', () => {
  assert.equal(parseMlbbTarget(''), undefined)
  assert.equal(parseMlbbTarget('8961254'), undefined)
  assert.equal(parseMlbbTarget('abc 2201'), undefined)
  assert.equal(parseMlbbTarget('-8961254 2201'), undefined)
})

// Trimmed real response: one of each section the formatter prints.
const result: MlbbResult = {
  roleId: 8961254,
  zoneId: 2201,
  history: [],
  errors: {},
  profile: {
    roleId: 8961254,
    zoneId: 2201,
    name: 'Jaii x 4Huruf',
    level: 168,
    faceId: 109,
    nationality: 41,
    rank: { level: 171, name: 'Mythical Honor', division: null, fullName: 'Mythical Honor' },
    rankLevel: 171,
    rankPoints: 171,
    highestRankPoints: 384,
    lastLogin: 1780300800,
    lastLoginAt: '2026-06-01T08:00:00.000Z',
    facePath: null,
    signature: 'siluman nih',
    creditScore: 110,
    gender: 1,
    status: 251,
    certified: true,
    nameDisplay: { title: 'CREATOR MLBB', tag: 'KOL' },
    achievementScore: 0,
    totalMatches: 18841,
    battleLikes: 9068,
    following: 69,
    followers: 9068,
    likes: 13492,
    watcherNum: 25,
    heroCount: 133,
    skinCount: 497,
    pvpRank: 2245,
    clientVersion: null,
    teamId: '0',
    title: null,
    mcl: null,
    location: ['Malaysia', 'Sarawak'],
    countryCode: 'my',
    skins: [],
    collection: {
      level: 30,
      points: 151340,
      nextLevelPoints: 178300,
      maxedQualities: 2,
      season: 31,
      qualities: { common: 225, legend: 2 },
    },
    emblem: null,
    visitors: [],
    affinity: [{ roleId: '805794014', zoneId: 12211, name: 'Missty.', level: 1, relation: 'partner', value: 109 }],
    tags: {},
  },
  stats: {
    roleId: 8961254,
    zoneId: 2201,
    name: 'Jaii x 4Huruf',
    totalMatches: 18841,
    wins: 10000,
    losses: 8841,
    winRate: 0,
    weekMatches: 0,
    weekScore: 0,
    reputation: 0,
    mvp: 3000,
    loseMvp: 400,
    kills: { double: 3379, triple: 636, quadra: 84, penta: 16, overFive: 677 },
    avg: { kda: 3.02, join: 5.2, money: 309, damage: 700, taken: 506, tower: 0 },
    seasonMaxRankId: 0,
    displayAchieveId: 0,
    beSupport: 0,
    profile: null as never,
    heroes: [
      { heroId: 1, heroName: 'Miya', matches: 310, wins: 185, skinId: 1012, skinSource: 0 },
      // No heroName: the formatter must fall back to the numeric id.
      { heroId: 2, matches: 66, wins: 38, skinId: 610261, skinSource: 0 },
    ],
    matches: [
      {
        battleId: '610112982504906335',
        duration: 550,
        time: 1796153672,
        winCamp: 2,
        pvpType: 2,
        valid: true,
        detail: {
          camp: 2,
          position: 3,
          heroId: 55,
          heroName: 'Angela',
          equipment: [],
          kills: 0,
          deaths: 1,
          assists: 18,
          money: 5826,
          maxKillNoDeath: 0,
          monsters: 0,
          heroDamage: 6347,
          towerDamage: 404,
        },
      },
    ],
    byType: {},
  } as unknown as MlbbResult['stats'],
}

test('formatMlbb renders profile, career, and recent matches', () => {
  const text = formatMlbb(result)
  assert.match(text, /Jaii x 4Huruf/)
  assert.match(text, /\[KOL\]/)
  assert.match(text, /Mythical Honor/)
  assert.match(text, /Match 18,841/)
  assert.match(text, /53\.1%/) // win rate computed from wins/total matches
  assert.match(text, /Miya — 310 match · 59\.7% WR/)
  assert.match(text, /Hero 2 — 66 match/)
  assert.match(text, /✅ W Angela · 0\/1\/18/)
})

test('formatMlbb reports a missing account without throwing', () => {
  const text = formatMlbb({ roleId: 1, zoneId: 2, profile: null, stats: null, history: null, errors: { profile: 'not found' } })
  assert.match(text, /Akun tidak ditemukan: not found/)
})
