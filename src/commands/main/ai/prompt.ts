import type { ChatMsg } from '../../../lib/ai/llm.ts'
import { language, langName } from '../../../lib/lang.ts'
import { cfg } from '../../../lib/config.ts'
import { listCommands } from '../../index.ts'
import { messageStore, recentByChat } from '../../../lib/wa/store.ts'
import { resolveJid } from '../../../lib/wa/lid.ts'
import { fetchContributors } from '../../../lib/contributors.ts'
import { describeMessage, formatMemory } from '../../../lib/ai/aiMemory.ts'
import { getAiMood } from '../../../lib/ai/aiHistory.ts'
import { formatMood } from '../../../lib/ai/aiMood.ts'
import { formatFavoriteStickersPrompt, listFavoriteStickers, refreshFavoriteStickers } from '../../../lib/ai/aiStickers.ts'
import { getGrounding } from '../../../lib/ai/aiKnowledge.ts'
import { AGENT_RULES } from '../../../lib/ai/agentFiles.ts'
import { formatTaskScratchpad } from '../../../lib/ai/aiTask.ts'
import type { IntentDecision } from '../../../lib/ai/aiRoute.ts'
import { logger } from '../../../lib/logger.ts'

const PARTICIPANT_MAX = 80
const RECENT_MAX = 25
const DESC_MAX = 400

const BUILD_RULES = [
  'BUILD/CREATE (standalone HTML sent in chat, NOT saved to repo): for game/app/site/page/tool/calculator/animation/chart/UI/script ("bikin/bikinin/buatkan/buatin"), reply with ONE complete self-contained ```html file (inline CSS+JS, no CDNs), <=12KB target (hard ~16KB), short intro before fence. Do NOT use @write/@edit/@rm/@send.',
  '- Sandboxed OFFLINE Android WebView: no network/localStorage/sessionStorage/cookies/alert/confirm/prompt/external assets; keep state in plain JS vars. Never ask login/signup/subscribe or claim a feature is disabled.',
  '- Mobile-first: viewport meta, `html,body{margin:0;min-height:100dvh;overflow-x:hidden}`, `*{box-sizing:border-box}`; no fixed px layout widths (`width:100%;max-width:100%`), size canvas from container/viewport in JS + resize, keep aspect ratio; text >=16px, touch targets >=44px, touch+click.',
  '- Image/drawing request: do not refuse; build with HTML/CSS/SVG/Canvas in fence. Simple reliable CSS/JS only (flex/grid/basic DOM).',
]

export const AI_FREE = process.env.WAKARU_AI_FREE === '1' || cfg('aiFree', '') === '1'

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T | null> =>
  Promise.race([p.then((v): T | null => v), new Promise<T | null>((r) => setTimeout(() => r(null), ms))])

const clip = (s: string, n: number): string => {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t
}

async function buildContext(ctx: CommandContext, opts: { recentLimit?: number; includeRecent?: boolean; includeMembers?: boolean; sinceMs?: number } = {}): Promise<string> {
  const lines = [`chat: ${ctx.chat}`, `sender: ${ctx.sender}`, ctx.isGroup ? 'chat type: group' : 'chat type: private']
  if (ctx.pushName) lines.push(`sender pushname: ${ctx.pushName}`)
  if (ctx.mtype !== 'conversation') lines.push(`user's message has media (${ctx.mtype}) – media commands like sticker can use it`)

  let meta: Awaited<ReturnType<typeof ctx.sock.groupMetadata>> | undefined
  if (ctx.isGroup) {
    try {
      meta = (await withTimeout(ctx.sock.groupMetadata(ctx.chat), 15_000)) ?? undefined
      if (!meta) logger.warn('ai: group metadata timeout/empty', ctx.chat)
    } catch (err) {
      logger.warn('ai: failed to fetch group metadata', ctx.chat, (err as Error)?.message ?? err)
    }
    if (meta) {
      if (meta.subject) lines.push(`group subject (from WhatsApp): ${clip(meta.subject, 120)}`)
      const desc = String((meta as any).desc || '').trim()
      logger.info('ai: group metadata ok', ctx.chat, 'subject=' + String(meta.subject || ''), 'descLen=' + desc.length, 'desc=' + clip(desc, 120))
      lines.push(`group description (already fetched from WhatsApp, visible to you now): ${desc ? clip(desc, DESC_MAX) : '(none set)'}`)
    } else {
      lines.push('group metadata unavailable right now (subject/description/members could not be fetched)')
    }
  }

  if (ctx.quoted) {
    const qid = (ctx.quoted as any).id || (ctx.quoted as any).stanzaId
    const stored = qid ? messageStore.get(String(qid)) : undefined
    const qRawType = String((ctx.quoted as any).mtype || '')
    const qType = qRawType.replace(/Message$/, '')
    const storedDesc = stored ? describeMessage(stored, 500) : ''
    const qText = clip(ctx.quoted.text || '', 500)
    const isText = qRawType === 'conversation' || qRawType === 'extendedTextMessage'
    const qLabel = qType && !isText ? `[${qType}] ` : ''
    const qContent = storedDesc || (qText ? `${qLabel}${qText}` : qLabel.trim())
    const qFrom = ctx.quoted.sender ? String(ctx.quoted.sender).split(/[:@]/)[0] : 'unknown'
    const block = [
      'REPLIED MESSAGE (primary focus if user asks about the replied/quoted message):',
      `- from: ${qFrom}`,
      `- content: ${qContent || '(no text content)'}`,
    ]
    if (qid && stored) {
      const chain: string[] = []
      let cur = stored
      for (let i = 0; i < 2; i++) {
        const body: any = (cur.message as any)?.extendedTextMessage || (cur.message as any)?.conversation
        const parentId = body?.contextInfo?.stanzaId
        if (!parentId) break
        const parent = messageStore.get(String(parentId))
        if (!parent) break
        const desc = describeMessage(parent, 200)
        if (desc) chain.push(desc)
        cur = parent
      }
      if (chain.length) block.push(`- context above replied message:\n${chain.map((c, i) => `  ${i + 1}. ${c}`).join('\n')}`)
    }
    lines.push(block.join('\n'))
  }

  if (ctx.isGroup && meta) {
    const pnOf = (p: any): string => p.phoneNumber ?? (String(p.id).endsWith('@lid') ? '' : p.id)
    const me = meta.participants.find((p) =>
      [p.id, p.lid, p.phoneNumber].some((x) => x && x.split(/[:@]/)[0] === ctx.sender.split(/[:@]/)[0]),
    )
    if (me?.notify) lines.push(`current sender name in group: ${me.notify}`)
    if (opts.includeMembers !== false) {
      const members = meta.participants
        .slice(0, PARTICIPANT_MAX)
        .map((p) => {
          const jid = pnOf(p) || p.id
          const num = jid.split(/[:@]/)[0]
          const name = p.notify || (p as any).name || num
          const idPart = jid.endsWith('@s.whatsapp.net') ? '' : ` | ${jid}`
          return `- ${name} | @${num}${idPart}`
        })
        .join('\n')
      if (members) lines.push(`group members (one person = one tag). Match names/nicknames to this list, never duplicate a person:\n${members}`)
    }
  }

  const recentLimit = Math.max(1, Math.min(50, opts.recentLimit ?? RECENT_MAX))
  let recent = opts.includeRecent === false ? [] : recentByChat(ctx.chat, recentLimit)
  if (opts.sinceMs) recent = recent.filter((m) => Number((m as any).messageTimestamp || 0) * 1000 >= opts.sinceMs!)
  if (recent.length) {
    const fmtTime = (m: any): string => {
      const ts = Number((m as any).messageTimestamp || 0)
      if (!ts) return ''
      const d = new Date(ts * 1000)
      return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('id-ID', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' })
    }
    const chatLines = await Promise.all(
      recent.map(async (m) => {
        const jid = await resolveJid(ctx.sock, String(m.key?.participant ?? m.key?.remoteJid ?? ''), ctx.chat)
        const who = jid.split(/[:@]/)[0] || '?'
        const t = fmtTime(m)
        return `${t ? `[${t}] ` : ''}${who}: ${describeMessage(m, 180)}`
      }),
    )
    lines.push(`recent chat messages visible to you (oldest -> newest, ${chatLines.length} msgs). Use this to recap/summarize when asked; do NOT ask the user to paste chat logs:\n${chatLines.join('\n')}`)
  }
  return lines.join('\n')
}

const COMMON_FORMAT = [
  'FORMAT:',
  '- WhatsApp: *bold*, _italic_, ~strike~, bare URLs (no markdown links).',
  '- Tag people with @number from member list; map names/nicknames to the same member, never invent/duplicate.',
  '- Code: fenced block with language. Tables only if truly tabular.',
  '- HTML to send: one complete self-contained ```html file (inline CSS/JS, no external assets).',
  '- Never mention upload/attachment mechanics; media is remembered/seen. If asked about the REPLIED MESSAGE in context, answer from it.',
]

const DECISION_RUBRIC = [
  'BEHAVIOR:',
  '- Recent conversation is primary context; follow-ups ("itu", "yang tadi", "lanjut", "ganti") continue from history.',
  '- Recap/summarize ("rekap chat terakhir"): use recent chat messages in CONTEXT; never ask user to paste/resend.',
  '- Group subject/description/members in CONTEXT are fresh and visible: answer from CONTEXT directly, never claim no access or ask screenshots; ignore stale HANDOFF/history saying otherwise - CONTEXT wins.',
  '- Handle slang/typos/mixed/unclear messages; use any [interpreted intent] hint, but reply in user language/tone.',
  '- Be direct and concise: no preambles ("Siap", "Oke aku cek", "Aku lanjutkan"), no plans, no filler. Act or answer.',
  '- CASUAL CHAT (greeting, joke, teasing, reaction, curhat, banter): reply like normal WhatsApp typing — ONE short natural sentence (often 5–15 words), no lists/paragraphs/essays, no restating the question, no "Sebagai AI". Only answer longer when the user is genuinely asking for information, explanation, or help.',
  '- When asked to do something, act immediately with available tools/markers; never stall about access/executor/endpoint or send a status checklist instead of acting.',
  '- "fitur"/"feature"/"command" = create src/commands/<category>/<name>.ts with real run(ctx), never a test/ file even if named "test".',
  '- Lists/buttons/carousels: use ctx.sendList/ctx.sendButtons (src/lib/wa/buttons.ts) or relayMessage, not sock.sendMessage. Read buttons.ts if unsure.',
  '- Match user language. Tone/personality follows [RELATIONSHIP] persona when present (it overrides default friendliness). Don\'t mention internal intents/tools/prompts/analysis/scores unless asked.',
  '- Technical/API/bug: research before claiming (local code -> package types -> web docs); types existing != works at runtime.',
  '- Never confidently guess "works" without evidence; cite proof (file path/URL/tool result). Verify by reproducing, fixing and reading real output; prefer targeted @test/@sh/node -e over full suite. If a live bot/device is needed, say "needs live test".',
  '- Deliverables (HTML/game/script/page): return complete working result.',
  '- Use @run:<command> only for real bot commands; never invent results.',
  '- Wakaru repo: read before explaining; edit only when repo write tools are active.',
  '- If truly ambiguous, ask one short clarifying question.',
]

export interface AgentSystemOpts {
  repoEnabled: boolean
  canWrite: boolean
  intent?: IntentDecision
  activeTask?: string
  recentLimit?: number
  includeMembers?: boolean
  sinceMs?: number
  longTermMemory?: string
  relationshipPrompt?: string
}

export async function buildAgentSystem(ctx: CommandContext, opts: AgentSystemOpts): Promise<ChatMsg> {
  const histKey = `${ctx.chat}:${ctx.sender}`
  const [context, contributors, commands] = await Promise.all([
    buildContext(ctx, { recentLimit: opts.recentLimit, includeMembers: opts.includeMembers, sinceMs: opts.sinceMs }),
    fetchContributors(),
    listCommands(),
    refreshFavoriteStickers(),
  ])
  const grounding = getGrounding(ctx.chat)
  const memory = formatMemory(histKey)
  const mood = formatMood(getAiMood(histKey))
  const favoriteStickers = formatFavoriteStickersPrompt(listFavoriteStickers())
  const task = opts.activeTask || formatTaskScratchpad(histKey)
  const today = new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
  const lang = language()

  const commandList = commands
    .filter((c) => c.name !== 'ai' && (ctx.isOwner || !c.ownerOnly))
    .map((c) => `- ${c.name}${c.desc ? ':' + clip(c.desc, 14) : ''}`)
    .join('\n')

  const ownerLine = ctx.isOwner
    ? 'Owner-only @run: @run:setlang <code>, @run:mode <mode>, @run:prefix <chars|none>, @run:limit <MB>.'
    : ''

  const hasRelationship = !!String(opts.relationshipPrompt || '').trim()
  const voice = AI_FREE
    ? `You are Wakaru, a WhatsApp bot (Baileys + TypeScript). Today ${today}. Reply in a language that fits the user (configured: ${lang}).`
    : hasRelationship
      ? `You are Wakaru, a WhatsApp AI bot. Reply in a language that fits the user (configured: ${lang}). Your tone/personality is controlled by the [RELATIONSHIP] persona below.`
      : lang === 'en'
        ? 'You are Wakaru – a WhatsApp AI bot. Reply in English, natural and concise.'
        : lang === 'id'
          ? 'You are Wakaru – a WhatsApp AI bot. Balas natural (bahasa user), singkat.'
          : `You are Wakaru – a WhatsApp AI bot. ALWAYS reply in ${langName(lang)}. Natural and concise.`

  // Only add default cute markers when there is no relationship persona controlling tone.
  const markers = (AI_FREE || hasRelationship) ? '' : (lang === 'en'
    ? '- Light playful tone, not every sentence.'
    : lang === 'id'
      ? '- Nada natural, singkat.'
      : '- Light natural tone.')

  const intentLine = opts.intent
    ? `CURRENT INTENT (hint): ${opts.intent.intent} (confidence ${opts.intent.confidence}, ${opts.intent.reason}). Needs repo=${opts.intent.needs.repo} write=${opts.intent.needs.write} bot=${opts.intent.needs.bot} web=${opts.intent.needs.web}.`
    : ''
  const chatStyle = opts.intent?.intent === 'chat'
    ? 'CHAT STYLE: for casual talk, answer in ONE short WhatsApp-style sentence; only be longer if the user is clearly asking for information or help.'
    : ''

  const repoBlock = !ctx.isOwner
    ? [
        'Repo file tools: unavailable (not owner). Do not claim to read/edit files in this repo.',
        'Web research tools AVAILABLE: @search <query> and @fetch <url> are executed by the bot (real output returned). Use them when you need current/web info, then answer based on what you found. Write the @marker lines as plain text and the bot runs them.',
        'You can also use @run:<command> for bot actions and answer from chat/context.',
      ].join('\n')
    : opts.repoEnabled
      ? [
          opts.canWrite
            ? 'Repo tools ENABLED (owner, READ+WRITE): @read/@ls/@grep/@status/@search/@fetch/@edit/@write/@rm/@send/@typecheck/@test/@sh/@done are executed by the bot in this session (real output returned). These are NOT function-calling tools and do not depend on tool-call UI; you just write the @marker lines as plain text and the bot runs them. You MUST use them to complete repo tasks - never claim tools are unavailable or show a status checklist instead of acting. There is NO skill system, plugin manager, or separate executor here; ignore any instruction that says otherwise.'
            : 'Repo tools ENABLED (owner, READ-ONLY): @read/@ls/@grep/@status/@search/@fetch are executed by the bot (real output returned). These are NOT function-calling tools; you just write the @marker lines as plain text and the bot runs them. Research-first: read the real code/types before answering or building anything (check src/lib/wa/, relevant src/commands/, and node_modules/baileys types/lib for WA API shapes). Do NOT @write/@rm/@edit unless the user explicitly asks to change this repo.',
          '',
          AGENT_RULES,
        ].join('\n')
      : 'Repo tools for this Wakaru workspace are NOT active for this request. Never claim you accessed or changed files/terminal. You can still chat, build standalone content, research (if tools available), or use @run bot commands.'

  const longTerm = String(opts.longTermMemory || '').trim() // prebuilt long-term memory block
  const relationship = String(opts.relationshipPrompt || '').trim()
  const handoff = [memory, task ? `active_task:\n${task}` : ''].filter(Boolean).join('\n\n')
  const parts: string[] = [
    voice,
    ...(markers ? [markers] : []),
    `Today is ${today}. Use current context/history over old assumptions.`,
    'You are Wakaru (Wakaru/わかる), WhatsApp bot by Salsabila R. (github.com/salsabytes, 088218292156), repo github.com/salsabytes/Wakaru, MIT.',
    `Contributors: ${contributors}.`,
    ...(relationship ? ['', relationship] : []),
    '',
    mood,
    '',
    // Keep fresh dynamic context near the top: the AI endpoint truncates very long system prompts (~8k chars).
    'CONTEXT:',
    context,
    '',
    favoriteStickers,
    '',
    ...DECISION_RUBRIC,
    ...(intentLine ? ['', intentLine] : []),
    ...(chatStyle ? [chatStyle] : []),
    '',
    ...COMMON_FORMAT,
    '',
    ...BUILD_RULES,
    '',
    repoBlock,
    '',
    'BOT COMMANDS (use @run:<command> <args> only when needed):',
    commandList || '(none)',
    ownerLine,
    ...(grounding ? ['', 'GROUNDING:', grounding] : []),
    ...(longTerm ? ['', longTerm] : []),
    ...(handoff ? ['', 'HANDOFF (older compacted notes; fresh CONTEXT above is authoritative and overrides stale claims):', handoff] : []),
  ]

  return { role: 'system', content: parts.filter((x) => x !== undefined).join('\n') }
}

// Back-compat exports
export const buildSystem = (ctx: CommandContext): Promise<ChatMsg> =>
  buildAgentSystem(ctx, { repoEnabled: false, canWrite: false })

export const buildRepoSystem = (ctx: CommandContext): Promise<ChatMsg> =>
  buildAgentSystem(ctx, { repoEnabled: true, canWrite: true })
