import { wakafy } from './api/wakafy.ts'

// Shapes returned by POST /v1/ext/salsabytes/mlbb-stalk (same as the wakafy
// plugin: decoded Moonton profile + battle stats, no raw SDP dump).

export interface MlbbRank {
  level: number
  name: string
  division: string | null
  fullName: string
}

export interface MlbbCollection {
  level: number
  points: number
  nextLevelPoints: number
  maxedQualities: number
  season: number
  qualities: Record<string, number>
}

export interface MlbbVisitor {
  roleId: string
  zoneId: number
  faceId: number
  facePath: string | null
  level: number
}

export interface MlbbAffinity {
  roleId: string
  zoneId: number
  name: string | null
  level: number
  relation: string
  value: number
}

export interface MlbbProfile {
  roleId: number
  zoneId: number
  name: string | null
  level: number
  faceId: number
  nationality: number
  rank: MlbbRank | null
  rankLevel: number
  rankPoints: number
  highestRankPoints: number
  lastLogin: number
  lastLoginAt: string | null
  facePath: string | null
  signature: string | null
  creditScore: number
  gender: number
  status: number
  certified: boolean
  nameDisplay: { title: string | null; tag: string | null }
  achievementScore: number
  totalMatches: number
  battleLikes: number
  following: number
  followers: number
  likes: number
  watcherNum: number
  heroCount: number
  skinCount: number
  pvpRank: number
  clientVersion: string | null
  teamId: string
  title: unknown
  mcl: unknown
  location: string[]
  countryCode: string | null
  skins: number[]
  collection: MlbbCollection | null
  emblem: unknown
  visitors: MlbbVisitor[]
  affinity: MlbbAffinity[]
  tags: Record<string, unknown>
}

export interface MlbbHero {
  heroId: number
  heroName?: string
  matches: number
  wins: number
  skinId: number
  skinSource: number
}

export interface MlbbMatchDetail {
  camp: number
  position: number
  heroId: number
  heroName?: string
  equipment: number[]
  kills: number
  deaths: number
  assists: number
  money: number
  maxKillNoDeath: number
  monsters: number
  heroDamage: number
  towerDamage: number
}

export interface MlbbMatch {
  battleId: string
  duration: number
  time: number
  winCamp: number
  pvpType: number
  valid: boolean
  detail: MlbbMatchDetail
}

export interface MlbbStats {
  roleId: number
  zoneId: number
  name: string | null
  totalMatches: number
  wins: number
  losses: number
  winRate: number
  weekMatches: number
  weekScore: number
  reputation: number
  mvp: number
  loseMvp: number
  kills: { double: number; triple: number; quadra: number; penta: number; overFive: number }
  avg: { kda: number; join: number; money: number; damage: number; taken: number; tower: number }
  seasonMaxRankId: number
  displayAchieveId: number
  beSupport: number
  profile: MlbbProfile
  heroes: MlbbHero[]
  matches: MlbbMatch[]
  byType: Record<string, unknown>
}

export interface MlbbResult {
  roleId: number
  zoneId: number
  profile: MlbbProfile | null
  stats: MlbbStats | null
  history: string[] | null
  errors: Record<string, string>
}

export interface MlbbTarget {
  id: number
  server: number
}

// Accept "8961254 2201", "8961254 (2201)", "8961254,2201", "8961254/2201".
// The regex only pins the shape; the integer checks below reject bad values.
export const parseMlbbTarget = (input: string): MlbbTarget | undefined => {
  const text = String(input ?? '').trim()
  if (!text) return undefined
  const match = text.match(/^(\d{3,})\s*(?:[\(\[]\s*(\d{2,})\s*[\)\]]|[,/|:\-\s]\s*(\d{2,}))$/)
  if (!match) return undefined
  const id = Number(match[1])
  const server = Number(match[2] ?? match[3])
  return Number.isSafeInteger(id) && id > 0 && Number.isSafeInteger(server) && server > 0 ? { id, server } : undefined
}

// The plugin runs a full guest-login game session, so give it more than the
// default 60s (it caps itself at 90s server-side).
export const fetchMlbb = async (target: MlbbTarget): Promise<MlbbResult> =>
  wakafy.jsonPost<MlbbResult>('/v1/ext/salsabytes/mlbb-stalk', { id: target.id, server: target.server }, { timeout: 85_000 })

// Numbers get thousands separators; missing values print "0", never "NaN".
const num = (value: number | null | undefined): string =>
  typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('en-US') : '0'

// Ratio -> "52.2". A zero total means "0.0", not Infinity.
const pct = (part: number, total: number): string =>
  total > 0 && Number.isFinite(part) ? ((part / total) * 100).toFixed(1) : '0.0'

// Seconds -> "m:ss" (e.g. 550 -> "9:10").
const fmtDur = (sec: number): string => {
  const s = Math.max(0, Math.round(sec || 0))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

// The API sends dates two ways: ISO strings and unix seconds. Both end up as
// YYYY-MM-DD for the chat.
const isoDate = (iso: string | null | undefined): string | undefined =>
  typeof iso === 'string' && iso.length >= 10 ? iso.slice(0, 10) : undefined

const unixDate = (sec: number | undefined): string | undefined =>
  typeof sec === 'number' && Number.isFinite(sec) && sec > 0 ? new Date(sec * 1000).toISOString().slice(0, 10) : undefined

// Trim null/undefined safely so the formatter never prints "null".
const clean = (value: string | null | undefined): string => String(value ?? '').trim()

// Prefer the plugin's hero name; older responses fall back to the numeric id.
const heroLabel = (hero: { heroId: number; heroName?: string }): string =>
  clean(hero.heroName) || `Hero ${hero.heroId}`

// Human-readable summary for WhatsApp. Tolerates partial responses: a failed
// profile still shows stats, and vice versa.
export const formatMlbb = (result: MlbbResult): string => {
  // stats.profile repeats the same shape, so it backs up a failed profile call.
  const profile = result.profile ?? result.stats?.profile ?? null
  const stats = result.stats ?? null
  if (!profile && !stats) {
    const reason = Object.values(result.errors ?? {})[0]
    return `❌ Akun tidak ditemukan${reason ? `: ${reason}` : '.'}`
  }

  const lines: string[] = ['🎮 *MLBB STALKER*', '──────────────────']

  // Profile: identity, rank, country, social counts, collector level, affinity.
  if (profile) {
    const name = clean(profile.name) || `Akun ${profile.roleId}`
    const display = profile.nameDisplay ?? { title: null, tag: null }
    const tag = clean(display.tag)
    const title = clean(display.title)
    const where = Array.isArray(profile.location) ? profile.location.filter(Boolean).join(', ') : ''
    const country = clean(profile.countryCode).toUpperCase()
    const rank = profile.rank?.fullName || 'Unranked'
    const signature = clean(profile.signature)
    const lastLogin = isoDate(profile.lastLoginAt)

    lines.push(`👤 *${name}*${tag ? ` [${tag}]` : ''}`)
    lines.push(`🆔 ${profile.roleId} (${profile.zoneId})`)
    lines.push(`⭐ Lv ${num(profile.level)} · Credit ${num(profile.creditScore)}${profile.certified ? ' · ✅ Certified' : ''}`)
    if (title) lines.push(`🏷️ ${title}`)
    lines.push(`🏅 ${rank} · ${num(profile.rankLevel)} pts`)
    if (where || country) lines.push(`🌍 ${[where, country].filter(Boolean).join(' · ')}`)
    if (signature) lines.push(`📝 ${signature}`)
    if (lastLogin) lines.push(`🕐 Last login: ${lastLogin}`)

    lines.push('──────────────────', '📊 *CAREER*')
    // Hero/skin/match counts come from the profile, not the stats response.
    lines.push(`🎯 Match ${num(profile.totalMatches)} · Hero ${num(profile.heroCount)} · Skin ${num(profile.skinCount)}`)

    const social = [
      `👥 ${num(profile.followers)} followers`,
      `${num(profile.following)} following`,
      `❤️ ${num(profile.likes)} likes`,
    ]
    lines.push(social.join(' · '))
    if (profile.battleLikes || profile.watcherNum) {
      lines.push(`👍 ${num(profile.battleLikes)} battle likes · 👀 ${num(profile.watcherNum)} watchers`)
    }

    if (profile.collection) {
      const c = profile.collection
      const q = Object.entries(c.qualities ?? {})
        .filter(([, v]) => Number(v) > 0)
        .map(([k, v]) => `${k} ${num(Number(v))}`)
      lines.push(`🎨 Collector Lv ${num(c.level)} · ${num(c.points)}/${num(c.nextLevelPoints)} pts`)
      if (q.length) lines.push(`✨ ${q.join(' · ')}`)
    }

    const affinity = (profile.affinity ?? []).filter((a) => clean(a.name))
    if (affinity.length) {
      const rel = affinity
        .slice(0, 3)
        .map((a) => `${a.relation === 'partner' ? '💞' : '👪'} ${clean(a.name)} (Lv ${num(a.level)})`)
      lines.push(`🔗 ${rel.join(' · ')}`)
    }
  }

  // Battle stats. Every block falls back to zero so a half-filled response
  // still renders instead of throwing on undefined.
  if (stats) {
    lines.push('──────────────────', '🏆 *STATISTIK*')
    lines.push(`📈 ${num(stats.totalMatches)} match · ${num(stats.wins)} W · ${num(stats.losses)} L (${stats.winRate || pct(stats.wins, stats.totalMatches)}%)`)
    lines.push(`🥇 MVP ${num(stats.mvp)} · Lose MVP ${num(stats.loseMvp)} · Reputasi ${num(stats.reputation)}`)
    const k = stats.kills ?? { double: 0, triple: 0, quadra: 0, penta: 0, overFive: 0 }
    lines.push(`💥 Double ${num(k.double)} · Triple ${num(k.triple)} · Quadra ${num(k.quadra)} · Penta ${num(k.penta)}`)
    const avg = stats.avg ?? { kda: 0, join: 0, money: 0, damage: 0, taken: 0, tower: 0 }
    lines.push(`⚔️ Avg KDA ${avg.kda} · DMG ${num(avg.damage)} · Gold ${num(avg.money)} · Taken ${num(avg.taken)}`)

    // Most-played heroes first; the chat only needs the top 5.
    const heroes = [...(stats.heroes ?? [])].sort((a, b) => b.matches - a.matches).slice(0, 5)
    if (heroes.length) {
      lines.push('──────────────────', '🦸 *TOP HERO*')
      for (const h of heroes) {
        lines.push(`• ${heroLabel(h)} — ${num(h.matches)} match · ${pct(h.wins, h.matches)}% WR`)
      }
    }

    // Newest first. A match is a win when the player's camp equals winCamp.
    const matches = [...(stats.matches ?? [])].sort((a, b) => b.time - a.time).slice(0, 5)
    if (matches.length) {
      lines.push('──────────────────', '🕹️ *MATCH TERAKHIR*')
      for (const m of matches) {
        const d = m.detail
        const win = d.camp === m.winCamp
        lines.push(
          `• ${win ? '✅ W' : '❌ L'} ${heroLabel(d)} · ${num(d.kills)}/${num(d.deaths)}/${num(d.assists)} · ${fmtDur(m.duration)}${unixDate(m.time) ? ` · ${unixDate(m.time)}` : ''}`,
        )
      }
    }
  }

  // profile/stats/history fail independently; show which parts are missing.
  const failed = Object.keys(result.errors ?? {})
  if (failed.length) lines.push('──────────────────', `⚠️ Data tidak lengkap: ${failed.join(', ')}`)

  return lines.join('\n')
}
