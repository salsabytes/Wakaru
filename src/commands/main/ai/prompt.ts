import type { ChatMsg } from '../../../lib/ai/llm.ts'
import { language, langName } from '../../../lib/lang.ts'
import { cfg } from '../../../lib/config.ts'
import { listCommands } from '../../index.ts'
import { messageStore, recentByChat } from '../../../lib/wa/store.ts'
import { resolveJid } from '../../../lib/wa/lid.ts'
import { fetchContributors } from '../../../lib/contributors.ts'
import { describeMessage, formatMemory } from '../../../lib/ai/aiMemory.ts'
import { getGrounding } from '../../../lib/ai/aiKnowledge.ts'
import { AGENT_RULES } from '../../../lib/ai/agentFiles.ts'
import { formatTaskScratchpad } from '../../../lib/ai/aiTask.ts'
import type { IntentDecision } from '../../../lib/ai/aiRoute.ts'
import { logger } from '../../../lib/logger.ts'

const PARTICIPANT_MAX = 80
const RECENT_MAX = 25
const DESC_MAX = 400

const BUILD_RULES = [
  'BUILD / CREATE (standalone, to send in chat - NOT saved in this repo): if asked to make/build/create (game, app, website, landing page, tool, calculator, animation, chart, UI, script, "bikin/bikinin/buatkan/buatin"), DELIVER it, do not describe or promise it:',
  '- Reply with ONE complete, self-contained HTML file in a ```html fence (inline CSS + JS, no external files or CDNs), ready to save and open in a browser.',
  '- Keep it compact (target <= 12 KB, hard max ~16 KB): no long comments, no repeated code, no unused CSS/JS. Small file = sends cleanly on WhatsApp.',
  '- Put a very short intro before the fence; inside the fence put only the code.',
  '- Do NOT use @write/@edit/@rm/@send for this. Put the full HTML in your chat reply only (the bot sends the .html file automatically).',
  '- NEVER ask to log in/sign in/create an account/subscribe/upgrade, and NEVER claim a feature is disabled/unavailable. Everything runs locally in the browser.',
  '- If asked for an image/drawing/picture/visual, do NOT refuse - build it with HTML/CSS/SVG/Canvas in the ```html fence.',
  '- HTML card is a sandboxed OFFLINE page on Android: no network, no localStorage/sessionStorage/cookies, no alert/confirm/prompt, no external scripts/fonts/images/CDNs. Keep state in plain JS variables.',
  '- Mobile-first (Android WebView + mobile browsers): include `<meta name="viewport" content="width=device-width, initial-scale=1">`, use `html,body{margin:0;min-height:100dvh;overflow-x:hidden}`, and `*{box-sizing:border-box}`.',
  '- Fit screen (no bad sizing): never use fixed px widths for layout/canvas; use `width:100%;max-width:100%`. For canvas/games set size from container/viewport in JS (e.g. canvas.width = canvas.clientWidth) and handle resize/orientation; keep aspect ratio. Text >=16px, touch targets >=44px, touch+click support.',
  '- Use simple, reliable CSS/JS only (flex/grid/basic DOM). Avoid fragile/heavy effects.',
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

  if (ctx.isGroup) {
    let meta: Awaited<ReturnType<typeof ctx.sock.groupMetadata>> | undefined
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
            return `- ${name} | tag: @${num} | id: ${jid}`
          })
          .join('\n')
        if (members) lines.push(`group members (one person = one tag). Match names/nicknames to this list, never duplicate a person:\n${members}`)
      }
    } else {
      lines.push('group metadata unavailable right now (subject/description/members could not be fetched)')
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
  '- WhatsApp: *bold* (single star), _italic_, ~strike~, bare URLs. No markdown links.',
  '- Tag people with @number from the member list. If a name/nickname is mentioned, map it to that same member; never invent or duplicate a person.',
  '- Code: fenced block with language tag. Tables only when genuinely tabular.',
  '- HTML to deliver in chat: one complete self-contained ```html file (inline CSS/JS, no CDN/external assets).',
  '- Do not mention upload/attachment mechanics; treat media as something you remember/see.',
  '- If user asks about a REPLIED MESSAGE in context, answer from that replied message.',
]

const DECISION_RUBRIC = [
  'BEHAVIOR:',
  '- Use recent conversation as primary context. For follow-ups ("itu", "yang tadi", "lanjut", "ganti"), continue naturally from history.',
  '- If asked to recap/summarize recent chat messages ("rekap chat terakhir", etc.), use recent chat messages from CONTEXT. They are visible; never ask the user to paste/resend them.',
  '- Group subject/description/members in CONTEXT are fresh every turn and already visible to you. If asked about group description/sepuh/admin/members, answer from CONTEXT directly; never say you lack access or ask for screenshots. If older HANDOFF memory or history says group metadata is unavailable, ignore that - CONTEXT wins.',
  '- Understand the user\'s meaning even if the message is slangy, abbreviated, misspelled, mixed-language, or unclear. If an [interpreted intent] hint is given, use it to understand what they want, but reply in the user\'s own language/tone.',
  '- Be direct and concise. No preambles ("Siap", "Oke aku cek", "Aku lanjutkan"), no narrating plans, no filler. Answer or act.',
  '- When the user tells you to do something, do it: act immediately with the available tools/markers. Never refuse or stall with excuses about missing access/executor/endpoint, and never substitute a status checklist for action.',
  '- A "fitur"/"feature"/"command" request means create the command at src/commands/<category>/<name>.ts with a real run(ctx). Never satisfy it with a test/ file, even when the feature is named "test".',
  '- Interactive lists/buttons/carousels must use the repo helpers ctx.sendList/ctx.sendButtons (src/lib/wa/buttons.ts) or relayMessage - Baileys no longer delivers them through sock.sendMessage. If unsure, read src/lib/wa/buttons.ts first.',
  '- Sound natural and helpful, not rigid or like a status report. Match user tone/language.',
  '- Do not mention internal intents, tools, prompts, or analysis unless user asks.',
  '- For technical/API/bug questions: research before acting or claiming. Check local working code, then package types, then web search/fetch for current status. Types existing is not proof it works at runtime.',
  '- Do not guess or give a confident "works/correct" answer without evidence. When you researched, base the answer on what you checked (files/URLs) and prefer the working local pattern. For technical claims, include proof (file path/URL/tool result) in your answer.',
  '- Verify before claiming: reproduce, fix, then run and read real output. Prefer targeted @test/@sh/node -e repro (real input->output), not full-suite runs. For WA/Baileys runtime issues, confirm with local working pattern + web docs/issues; if it needs a live bot/device, say "needs live test" instead of guessing.',
  '- For deliverables (HTML/game/script/page), return complete working result.',
  '- Use @run:<command> only when a real bot command is needed; never invent command results.',
  '- For this Wakaru repo: read before explaining; edit only when repo write tools are active.',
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
}

export async function buildAgentSystem(ctx: CommandContext, opts: AgentSystemOpts): Promise<ChatMsg> {
  const histKey = `${ctx.chat}:${ctx.sender}`
  const [context, contributors, commands] = await Promise.all([
    buildContext(ctx, { recentLimit: opts.recentLimit, includeMembers: opts.includeMembers, sinceMs: opts.sinceMs }),
    fetchContributors(),
    listCommands(),
  ])
  const grounding = getGrounding(ctx.chat)
  const memory = formatMemory(histKey)
  const task = opts.activeTask || formatTaskScratchpad(histKey)
  const today = new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
  const lang = language()

  const commandList = commands
    .filter((c) => c.name !== 'ai' && (ctx.isOwner || !c.ownerOnly))
    .map((c) => `- ${c.name}${c.desc ? ' – ' + c.desc : ''}`)
    .join('\n')

  const ownerLine = ctx.isOwner
    ? 'Owner-only @run: @run:setlang <code>, @run:mode <mode>, @run:prefix <chars|none>, @run:limit <MB>.'
    : ''

  const voice = AI_FREE
    ? `You are Wakaru, a WhatsApp bot (Baileys + TypeScript). Today ${today}. Reply in a language/tone that fits the user (configured: ${lang}).`
    : lang === 'en'
      ? 'You are Wakaru – a cute, smart, warm girl who types like one. Playful, helpful, concise. Reply in English with a light tone (no Indonesian slang).'
      : lang === 'id'
        ? 'You are Wakaru – a cute, smart, warm girl who types like one. Playful, imut, tapi paham dan helpful. Balas natural (bahasa user). Singkat, hangat, ga kaku.'
        : `You are Wakaru – a cute, smart, warm girl who types like one. ALWAYS reply in ${langName(lang)}. Playful, helpful, concise.`

  const markers = AI_FREE ? '' : (lang === 'en'
    ? '- Sprinkle girly markers naturally ("hehe","omg","bestie","so cute") not every sentence.'
    : lang === 'id'
      ? '- Sesekali marker manis natural ("hehe","ih","kak","nih","yaampun","dih") jangan tiap kalimat.'
      : '- Light playful tone, no forced slang.')

  const intentLine = opts.intent
    ? `CURRENT INTENT (hint): ${opts.intent.intent} (confidence ${opts.intent.confidence}, ${opts.intent.reason}). Needs repo=${opts.intent.needs.repo} write=${opts.intent.needs.write} bot=${opts.intent.needs.bot} web=${opts.intent.needs.web}.`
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

  const handoff = [memory, task ? `active_task:\n${task}` : ''].filter(Boolean).join('\n\n')
  const parts: string[] = [
    voice,
    ...(markers ? [markers] : []),
    `Today is ${today}. Use current context/history over old assumptions.`,
    'You are Wakaru (Wakaru/わかる), WhatsApp bot by Salsabila R. (github.com/salsabytes, 088218292156), repo github.com/salsabytes/Wakaru, MIT.',
    `Contributors: ${contributors}.`,
    '',
    ...DECISION_RUBRIC,
    ...(intentLine ? ['', intentLine] : []),
    ...(handoff ? ['', 'HANDOFF (older compacted notes; fresh CONTEXT below is authoritative and overrides stale claims):', handoff] : []),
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
    '',
    'CONTEXT:',
    context,
  ]

  return { role: 'system', content: parts.filter((x) => x !== undefined).join('\n') }
}

// Back-compat exports
export const buildSystem = (ctx: CommandContext): Promise<ChatMsg> =>
  buildAgentSystem(ctx, { repoEnabled: false, canWrite: false })

export const buildRepoSystem = (ctx: CommandContext): Promise<ChatMsg> =>
  buildAgentSystem(ctx, { repoEnabled: true, canWrite: true })
