import { askLLM, type AiFileInput, type AiImage, type AiResult, type ChatMsg } from '../../../lib/ai/llm.ts'
import { sendCarousel } from '../../../lib/wa/buttons.ts'
import { asksForCommand, asksForListing, asksForTests, changeStillPending, createFileTools, ensureListingShown, parseAgentActions, repoNudge, runAgentAction, wantsCodeChange, wroteOnlyTests, REPO_ROOT, type FileTools } from '../../../lib/ai/agentFiles.ts'
import { parseFileBlocks } from '../../../lib/ai/aiCodegen.ts'
import { sendRepoPath } from '../../../lib/ai/agentSend.ts'
// (agent tool loop handles code changes; no separate codegen fallback)
import { fileMime, fileNameOf } from '../../../lib/fileinfo.ts'
import { tx } from '../../../lib/lang.ts'
import { logger } from '../../../lib/logger.ts'
import { fetchBuffer, UA } from '../../../lib/api/http.ts'
import { sendRichParts } from '../../../lib/wa/richmsg.ts'
import { clearAiHistory, clearPendingAiFiles, getAiHistory, getAiMood, getPendingAiFiles, pendingAiFilesAge, saveAiHistory, setAiMood, trimFilesToBudget } from '../../../lib/ai/aiHistory.ts'
import { extractMoodReply } from '../../../lib/ai/aiMood.ts'
import { clearHandoff, handleMemoryIntent, scheduleDropSummary, scheduleMemoryRefresh, formatMemory } from '../../../lib/ai/aiMemory.ts'
import { buildMemoryContext, clearLongTermMemory, formatMemoryContext, scheduleMemoryPostProcess, storeMessage } from '../../../lib/ai/aiLongMemory.ts'
import { applyRelationshipSignal, clearRelationship, formatRelationshipPrompt, prepareRelationshipPrompt } from '../../../lib/ai/aiRelationship.ts'
import { clearPendingAiAsk, setPendingAiAsk } from '../../../lib/ai/aiAsk.ts'
import { AI_FREE, buildAgentSystem } from './prompt.ts'
import { CONTINUE_HINT, extractChatRecapCount, intentToMode, isChatRecapRequest, isImageRequest, isUrlResearchRequest, routeText, smartDecide, takeModeOverride, TOPIC_BREAK, type IntentDecision } from '../../../lib/ai/aiRoute.ts'
import { clearTask, formatTaskHint, formatTaskScratchpad, formatTaskWorklog, getTask, isActiveRepoTask, isRecentRepoTask, setTask, updateTask } from '../../../lib/ai/aiTask.ts'
import { setAiBusy } from '../../../lib/ai/aiStatus.ts'
import { hasRich, parseRich, richToText, waText } from './rich.ts'
import { parseRuns, runTool, stripRunMarkers } from './tools.ts'
import { markAutoStickerSent, maybeAutoFavoriteSticker, parseFavoriteActions, runFavoriteActions, type ToolMedia } from './favorites.ts'
import { autoChecks, checkLabel, extractChecks, runChecks } from './checks.ts'

const MAX_ROUNDS = AI_FREE ? 6 : 4
const MAX_AI_FILES = 4
const MAX_AI_FILE_BYTES = 20 * 1024 * 1024

const TEXT_LIKE = /^(text\/|application\/(json|xml|yaml|x-yaml)|image\/svg)/
const INLINE_TEXT_MAX = 16_000

const splitTextFiles = (files: AiFileInput[]): { attach: AiFileInput[]; inline: string[] } => {
  const attach: AiFileInput[] = []
  const inline: string[] = []
  const seen = new Set<string>()
  for (const f of files) {
    const key = `${f.name || ''}|${String(f.data || '').slice(0, 64)}|${String(f.data || '').length}`
    if (seen.has(key)) continue
    seen.add(key)
    if (!TEXT_LIKE.test(String(f.mime || ''))) {
      attach.push(f)
      continue
    }
    try {
      const text = Buffer.from(String(f.data || ''), 'base64').toString('utf8')
      if (!text.trim()) { attach.push(f); continue }
      const clipped = text.length > INLINE_TEXT_MAX ? text.slice(0, INLINE_TEXT_MAX) + '\n[... terpotong]' : text
      inline.push(`--- ${f.name || 'file'} ---\n${clipped}`)
    } catch {
      attach.push(f)
    }
  }
  return { attach, inline }
}

const describeAiMsg = (m: ChatMsg): string => {
  const raw = String(m.content || '')
  const text = raw.replace(/\s+/g, ' ').trim()
  const tag = /```html/i.test(raw) ? '[html reply] ' : /```/.test(raw) ? '[code reply] ' : ''
  return `${m.role}: ${tag}${text.slice(0, 500)}`
}

const MEDIA_TYPES = new Set(['imageMessage', 'documentMessage', 'videoMessage', 'audioMessage', 'stickerMessage'])
const ASKS_MEDIA =
  /(gambar|foto|image|photo|picture|sticker|stiker|favorit|favorite|simpan|simpen|save|jadikan|video|audio|suara|voice|dokumen|document|pdf|file|lampiran|attachment|screenshot|ss\b|selfie|wajah|muka|orang|baju|warna|objek|tulisan|teks\s+di|apa\s+ini|ini\s+apa|siapa|liat|lihat|baca|analisis|jelasin|jelaskan|deskripsi|describe|read\s+(this|the)|what.+?(this|image|photo|picture)|who.+?(this|that))/i

const asksAboutMedia = (text: string): boolean => ASKS_MEDIA.test(String(text || ''))

const ASKS_CODE =
  /(kode|code|ngoding|coding|program|script|javascript|typescript|\bjs\b|\bts\b|html|css|python|php|java|c\+\+|sql|react|node|npm|api|fungsi|function|bug|error|debug|fix|perbaiki|benerin|bikin(?:in|kan)?\s+(web|situs|game|aplikasi|app|bot|script|tools?)|buat(?:in|kan)?\s+(web|situs|game|aplikasi|app|bot|script|tools?)|website|landing|komponen|component|syntax|compile|build)/i

const REFUSAL =
  /(harus|perlu|butuh|silakan|silahkan|minta|coba).{0,40}(login|log ?in|sign ?in|sign ?up|masuk|akun|account|langganan|subscribe|upgrade|premium)|\b(login|log ?in|sign ?in)\b.{0,30}(dulu|untuk|agar|to\s+enable|to\s+use)|(fitur|feature).{0,40}(pembuatan visual|visual|gambar|image|disabled|tidak tersedia|unavailable|diaktifkan)|(tidak|nggak|tak|gak) bisa.{0,30}(buat|bikin|generate|membuat|menghasilkan).{0,20}(gambar|image|foto|visual|ilustrasi)|can'?t.{0,30}(generate|create|make|draw).{0,20}(image|picture|visual|illustration)/i

const collectAiFiles = async (ctx: CommandContext): Promise<{ files: AiFileInput[]; notes: string[] }> => {
  const sources: Array<{ mtype?: string; mimetype?: string; fileName?: string; download: () => Promise<Buffer> }> = []
  if (ctx.quoted && MEDIA_TYPES.has(ctx.quoted.mtype)) sources.push(ctx.quoted)
  if (MEDIA_TYPES.has(ctx.mtype) && ctx.download) {
    sources.push({ mtype: ctx.mtype, mimetype: ctx.mimetype, fileName: ctx.fileName, download: ctx.download })
  }
  const files: AiFileInput[] = []
  const notes: string[] = []
  for (const src of sources.slice(0, MAX_AI_FILES)) {
    try {
      const buf = await src.download()
      if (!buf?.length) { notes.push('file kosong'); continue }
      if (buf.length > MAX_AI_FILE_BYTES) { notes.push(`file terlalu besar (> ${MAX_AI_FILE_BYTES >> 20}MB)`); continue }
      const mime = fileMime(src.mtype, src.mimetype, src.fileName)
      files.push({ data: buf.toString('base64'), mime, name: fileNameOf(src.mtype, mime, src.fileName) })
    } catch (e) {
      notes.push(`gagal baca file: ${(e as Error).message}`)
    }
  }
  return { files, notes }
}

interface AiProgress { update: (text: string) => Promise<void> }

const startProgress = async (ctx: CommandContext, text: string): Promise<AiProgress> => {
  let key: any
  try { key = (await ctx.sock.sendMessage(ctx.chat, { text }))?.key } catch { key = undefined }
  let chain: Promise<void> = Promise.resolve()
  return {
    update: (t: string) => {
      chain = chain.then(async () => {
        if (!key) return
        try { await ctx.sock.sendMessage(ctx.chat, { text: t, edit: key }) } catch { key = undefined }
      })
      return chain
    },
  }
}

interface RepoSession { tools?: FileTools }
const ensureTools = async (repo: RepoSession): Promise<FileTools> => (repo.tools ??= await createFileTools(REPO_ROOT))
const clip = (s: string, max: number): string => (s.length > max ? s.slice(0, max) + '\n[...]' : s)

// Drop raw tool-marker lines from a final reply.
// Result: the user never sees "@read ..." in the answer.
const TOOL_LINE = /^\s*@(read|ls|grep|search|fetch|status|write|edit|rm|delete|send|test|typecheck|done|sh|bash|shell)\b/i
const cleanToolMarkers = (text: string): string =>
  String(text || '')
    .split(/\r?\n/)
    .filter((line) => !TOOL_LINE.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

// Run a quick typecheck after edits. Keep the files even on failure so the agent
// (or the next message) can continue fixing instead of losing progress.
const verifyChanges = async (tools: FileTools): Promise<string> => {
  const touched = tools.written()
  if (!touched.length) return ''
  try {
    const check = await tools.typecheck()
    if (!check.ok) {
      return `[!] typecheck failed - files kept, fix the errors then run @typecheck/@test:\n${clip(check.text, 1500)}`
    }
    return `[ok] typecheck ok - changed: ${touched.join(', ')} (run @test <pattern> if needed)`
  } catch (err) {
    return `[!] verification error: ${(err as Error).message}`
  }
}

interface RunOpts {
  canWrite: boolean
  intent: IntentDecision
  // Fires after each tool runs: one short "step + real output" line.
  // The caller keeps these so a follow-up message can resume the task.
  onToolLog?: (entry: string) => void
  stickerMedia?: ToolMedia
}

interface ExchangeResult {
  text: string | null
  toolsRun: number
  images?: AiImage[]
  stickerSent?: boolean
  stickers?: Buffer[]
}

const DENIES_TOOL_ACCESS =
  /(tool|alat|akses|access).{0,40}(tidak tersedia|ga tersedia|nggak tersedia|tak tersedia|tidak bisa|ga bisa|nggak bisa|tak bisa|tidak ada|nggak ada|ga ada|unavailable|not available|missing|disabled)|tidak tersedia di (koneksi|sesi|sini|chat)|tidak (bisa|mampu) (mengakses|mengedit|menulis|menjalankan|memanggil)|can't (access|write|edit|run|call)|cannot (access|write|edit|run|call)|no (repo )?(access|permission)|belum bisa (mengedit|menulis|akses|mengakses|memastikan|mengklaim)|belum ada hasil eksekusi|tidak ada hasil eksekusi|gagal (mengedit|menulis|edit)|belum ada (file|perubahan).{0,40}(berubah|diubah|diterapkan)|belum bisa menyatakan|belum selesai|akan dilanjut|nanti dilanjut|belum (?:mendapatkan|menerima|melihat) (?:hasil|output|pembacaan|baca)|belum akan (?:mengklaim|mengatakan|menyelesaikan)|aku (?:akan|perlu|mau) (?:memastikan|membuat|mengecek|cek|baca|lanjut|kerjakan|ubah|edit)|mekanisme.{0,30}(tidak|belum).{0,20}(muncul|ada|tersedia)|tidak muncul sebagai tool|no function.?calling|tool calling (not|un)available/i

const deniesToolAccess = (text: string): boolean => DENIES_TOOL_ACCESS.test(String(text || ''))

// The model sometimes answers by asking the USER to paste repo code ("kirim teks
// asli CommandContext", "kirim hasil pembacaan src/...", "tanpa itu aku tidak bisa
// patch", "aku tidak akan mengarang"). The files are in the repo, so treat this as a
// refusal to use tools: read the files itself and feed them back, never return it.
const ASKS_USER_FOR_CODE =
  /(?:kirim|kirimin|kirimkan|tempel|paste|kasih|kasi|beri|share|send|provide|tunjuk(?:in|kan)?|tampil(?:in|kan)?|sertakan|attach|upload|unggah|minta)\b[^\n]{0,80}\b(?:hasil pembacaan|teks asli|kode asli|isi (?:file|kode|berkas)|deklarasi|declaration|signature|source code|snippet|potongan kode|baris \d+|line \d+|object(?:nya)?|definisi|implementasi(?:nya)?|file|berkas)\b|tanpa (?:itu|teks|kode|konteks|informasi)[^\n]{0,50}(?:tidak|nggak|gak|ga|enggak) (?:bisa|mampu)|(?:tidak|nggak|gak|ga) akan (?:mengarang|menebak|berasumsi)|\baku (?:butuh|perlu) (?:lihat|baca|teks|kode|deklarasi)\b/i

// A concrete repo path right after a "send/show me" verb is also a request for repo
// content the bot can read itself (e.g. "Kirim hasil pembacaan src/.../types.d.ts").
const ASKS_TO_SEND_PATH =
  /\b(?:kirim|kirimin|kirimkan|tempel|paste|kasih|beri|share|send|provide|sertakan|attach|upload|unggah|tampilkan|tunjukkan)\b[^\n]{0,50}\b(?:src|test|docs)\/[A-Za-z0-9_./@-]*?[A-Za-z0-9_-]\.(?:ts|tsx|js|mjs|cjs|json|md|rs|toml|css|html|ya?ml)\b/i

const asksUserForCode = (text: string): boolean => {
  const t = String(text || '')
  return ASKS_USER_FOR_CODE.test(t) || ASKS_TO_SEND_PATH.test(t)
}

// Pull repo paths the model asked the user to send, so the harness can read them.
const repoPathsIn = (text: string): string[] => {
  const out = new Set<string>()
  const re = /\b(?:src|test|docs)\/[A-Za-z0-9_./@-]*?[A-Za-z0-9_-]\.(?:ts|tsx|js|mjs|cjs|json|md|rs|toml|css|html|ya?ml)\b/gi
  for (const m of String(text || '').matchAll(re)) out.add(m[0])
  return [...out].slice(0, 5)
}

// Baileys no longer delivers interactive lists/buttons via sock.sendMessage; they
// must go through relayMessage (see src/lib/wa/buttons.ts: sendList/sendButtons/
// sendCarousel). Flag a command that builds a list/button payload and sends it
// directly with sendMessage.
const INTERACTIVE_PAYLOAD =
  /(?:listMessage|buttonsMessage|templateMessage|interactiveMessage|nativeFlowMessage|buttonParamsJson|singleSelect|templateButtons|\bbuttons\s*:|\bsections\s*:|\blist\s*:)/i
const INTERACTIVE_HELPER = /\b(?:sendList|sendButtons|sendCarousel|relayInteractive|relayMessage)\b/
const wrongInteractiveSend = (code: string): boolean =>
  /\.sendMessage\s*\(/.test(code) && INTERACTIVE_PAYLOAD.test(code) && !INTERACTIVE_HELPER.test(code)

const INTERACTIVE_FIX =
  'lists/buttons must use the existing helpers ctx.sendList/ctx.sendButtons (or sendList/sendButtons from src/lib/wa/buttons.ts), which relay via relayMessage. Baileys no longer delivers interactive/list messages through sock.sendMessage. Rewrite this file to reuse the helper (read src/lib/wa/buttons.ts first if unsure).'

const CONFIDENT_CLAIM =
  /\b(benar|sudah benar|pasti|harusnya (?:bisa|jalan|work|works)|works?|should work|correct|valid|tinggal pakai|cukup pakai|aman|lolos|udah (?:aman|bener|beres)|solusi(?:nya)?|caranya|gunakan ini|pakai ini|just use|fixed)\b/i
const RESEARCH_TOOL = /@(search|fetch)\b/i
const LOCAL_TOOL = /@(read|grep|ls|status)\b/i
const CODE_OR_IMPL = /```|@run:|function\s+\w|export\s+default|const\s+\w+\s*=|import\s+|class\s+\w/
const TECHNICAL =
  /\b(api|bug|fix|error|issue|broken|gagal|tidak muncul|ga muncul|nggak muncul|tidak jalan|ga jalan|kenapa|gimana|bagaimana|cara|how|why|baileys|whatsapp|wa\b|library|lib|package|version|versi|docs?|dokumentasi|type|typing|runtime|socket|message|command|fitur|feature|implement|kode|code|fungsi|handler|config|setting|button|list|interactive|carousel|relay|native.?flow|send|kirim|sticker|media|group|session|auth|pair|connect)\b/i
const EXTERNAL_TECH =
  /\b(api|bug|error|issue|broken|gagal|not working|tidak muncul|tidak jalan|library|lib|package|npm|node_modules|version|versi|docs?|dokumentasi|baileys|whatsapp|wa\b|node|typescript|javascript|runtime|behavior|behaviour|support(?:ed)?|deprecated|breaking|release|changelog|github|issue|stack ?overflow)\b/i

const needsResearch = (reply: string, history: ChatMsg[], userText: string): boolean => {
  const text = String(reply || '').trim()
  if (!text) return false
  // Allow a short clarifying question instead of forcing tool spam.
  if (text.length < 140 && /\?\s*$/.test(text) && !CODE_OR_IMPL.test(text) && !CONFIDENT_CLAIM.test(text)) return false

  const seen = history.slice(-12).map((m) => String(m.content || '')).join('\n')
  const checkedWeb = RESEARCH_TOOL.test(seen)
  const checkedLocal = LOCAL_TOOL.test(seen)
  const topic = `${userText}\n${text}`
  const technical = TECHNICAL.test(topic)
  const makingClaim = CONFIDENT_CLAIM.test(text) || CODE_OR_IMPL.test(text)
  const needsWeb = EXTERNAL_TECH.test(topic) || makingClaim

  if (technical || makingClaim) {
    if (!checkedLocal) return true
    if (needsWeb && !checkedWeb) return true
  } else if (text.length > 180 && !checkedLocal && !checkedWeb) {
    return true
  }
  return false
}

const nudgeMessage = (nudge: 'stall' | 'listing' | 'claim' | 'continue' | 'research' | 'selfread', denial: boolean, hasRepo = true): string => {
  if (nudge === 'listing') {
    return 'List it now with a real tool (@ls -r . for full structure) then answer with the paths exactly as returned (```txt tree). Do not invent.'
  }
  if (nudge === 'selfread') {
    return 'The repo is right here and the bot executes every @tool line for real. Do NOT ask the user to paste code, a type declaration, or a file - @read/@grep can fetch it yourself. ' +
      'If there is a TypeScript error, run @typecheck to get the exact file:line, then @read those files. To find a type/declaration or the objects that break it, @grep the type name or a failing property (e.g. @grep CommandContext). ' +
      'Read the real code now and act on it. Asking the user for repo source is not allowed while @read/@grep/@typecheck are available.'
  }
  if (nudge === 'research') {
    return hasRepo
      ? 'Do not guess, do not narrate, and do not give a confident final answer yet. Emit tool lines now. 1) @read/@grep the real local code and a working example in this repo (and relevant node_modules types/lib for API shape, reference only). 2) @search the web for current docs/issues/behavior, then @fetch the best sources. Base your answer on evidence and name the files/URLs you checked. Only then @done.'
      : 'Do not guess, do not narrate, and do not give a confident final answer yet. Emit tool lines now. Use @search <query> for current web info, then @fetch the best URLs. Base your answer on evidence and name the URLs you checked. Then answer clearly.'
  }
  if (nudge === 'stall') {
    return 'You DO have repo/workspace access in this session. The bot executes every @tool line and returns real output. @read/@ls/@grep/@status/@search/@fetch' +
      ' and (when write is enabled) @edit/@write/@rm/@typecheck/@test/@done ARE available right now. Never claim otherwise. Start now with tool lines (e.g. @ls src, @read <file>).'
  }
  if (nudge === 'continue') {
    return (denial ? 'Correction: write/check tools ARE available and executed by the bot in this session. Do not claim they are unavailable. ' : '') +
      'Do not stop, do not send a status checklist, and do not wait for the user. Continue the task now: make the change with @edit/@write or @rm, run @typecheck and @test, fix failures, then finish with @done in this turn.'
  }
  return 'Nothing changed yet. @read the relevant files, then @edit/@write/@rm, run @typecheck and @test, and finish with @done. Do not claim tools are unavailable.'
}

const writeNowMessage = (): string =>
  'STOP reading. You already have enough context from the tools above. Do NOT emit @read/@ls/@grep/@status/@search/@fetch or @run again. ' +
  'This is a code-change task, so reply with the actual change now: a line `@write <path>` followed by one fenced block with the COMPLETE file content, ' +
  'or `@edit <path>` with a SEARCH/REPLACE block. Then @typecheck. Do not summarize and do not @done until a file is written.'

const runExchange = async (
  msgs: ChatMsg[],
  ctx: CommandContext,
  showProcess = false,
  repo?: RepoSession,
  opts?: RunOpts,
): Promise<ExchangeResult> => {
  const title = await tx('aiProcessTitle')
  const canWrite = opts?.canWrite ?? !!repo
  // Hermes-style: give edit tasks a larger iteration budget so the model can
  // read -> write -> verify -> fix without running out of turns mid-task.
  const maxRounds = repo ? (canWrite ? 12 : 8) : MAX_ROUNDS
  const lastRound = maxRounds - 1
  let progress: AiProgress | undefined
  let lines: string[] = []
  let toolsRun = 0
  const lsSeen = new Map<string, string>()
  const firstUserText = [...msgs].reverse().find((m) => m.role === 'user')?.content || ''
  const wantsListing = !!repo && asksForListing(firstUserText)
  const wantsChange = !!repo && canWrite && (wantsCodeChange(firstUserText) || opts?.intent?.intent === 'repo_edit')
  const finish = (text: string): string => (wantsListing ? ensureListingShown(text, [...lsSeen.values()]) : text)

  const ensure = async (): Promise<AiProgress> => {
    if (!progress) progress = await startProgress(ctx, `${title}\n${await tx('aiThinking')}`)
    return progress
  }
  const goalLine = firstUserText.replace(/\s+/g, ' ').trim().slice(0, 120)
  const show = async (status: string): Promise<void> => {
    const p = await ensure()
    await p.update([title, goalLine ? `goal: ${goalLine}` : '', ...lines, status].filter(Boolean).join('\n'))
  }
  const done = async (): Promise<void> => {
    if (progress) await show(lines.length ? await tx('aiCheckDone') : await tx('aiDone'))
  }
  const stepLabel = (tool: string, arg: string): string => {
    if (tool === 'ls') return `list ${arg || '.'}`
    if (tool === 'read') return `read ${arg}`
    if (tool === 'grep') return `find ${arg}`
    if (tool === 'search') return `search: ${arg}`
    if (tool === 'fetch') return `open: ${arg}`
    if (tool === 'status') return 'status'
    if (tool === 'write') return `write ${arg}`
    if (tool === 'edit') return `edit ${arg}`
    if (tool === 'rm') return `delete ${arg}`
    if (tool === 'send') return `send ${arg}`
    if (tool === 'typecheck') return 'typecheck'
    if (tool === 'test') return `test ${arg}`.trim()
    if (tool === 'ask') return `ask: ${arg}`
    return `${tool} ${arg}`.trim()
  }
  const logStep = (line: string): void => {
    lines.push(line)
    while (lines.length > 12) lines.shift()
  }
  if (showProcess) await ensure()
  let refusalFixed = false
  let nudges = 0
  let wrote = false
  const wrotePaths: string[] = []
  let lastTypecheck: 'none' | 'ok' | 'failed' = 'none'
  let images: AiImage[] | undefined
  // A "command" ask can be create OR fix. Only a command/feature that landed
  // as bare test files keeps the change pending - a one-line fix in src/lib
  // (the real cause behind the command) counts as done.
  const wantsCmd = asksForCommand(firstUserText)
  const wantsTests = asksForTests(firstUserText)
  const fixVerifyMsg = 'The last @typecheck FAILED. Fix the real errors in the changed file(s), then run @typecheck again. Do not @done and do not summarize until typecheck passes.'
  // A failed typecheck keeps the change pending so the loop is forced to fix it.
  const changePending = (): boolean =>
    changeStillPending({ wantsChange, wantsCmd, wantsTests, wrote, written: wrotePaths }) || lastTypecheck === 'failed'
  const writeMsg = (): string =>
    lastTypecheck === 'failed'
      ? fixVerifyMsg
      : wantsCmd && !wantsTests && wroteOnlyTests(wrotePaths)
        ? 'You wrote only test/ files, but the user asked for a FEATURE/COMMAND, not a test. Do NOT write under test/. Create the command under src/commands/<category>/<name>.ts (e.g. src/commands/main/test.ts) with the real run(ctx), then @typecheck and @done.'
        : writeNowMessage()
  // The model is told "no narration", so @done is often a terse "udah aman".
  // Goal: always send a real description.
  //   1. A good summary stays as-is.
  //   2. Too short? Ask once more, with the real tool transcript.
  //   3. Still nothing? Describe deterministically (files + typecheck).
  const autoDescribe = (): string => {
    const files = [...new Set(wrotePaths)]
    const verify = lastTypecheck === 'ok' ? 'typecheck passed' : lastTypecheck === 'failed' ? 'typecheck failed' : ''
    if (!toolsRun && !files.length) return 'Selesai.'
    const out = [`Objective: ${goalLine || '-'}`]
    out.push(`Status: ${lastTypecheck === 'failed' ? 'blocked' : 'done'}`)
    if (files.length) out.push(`Changed:\n${files.map((p) => `- ${p}`).join('\n')}`)
    else out.push('Changed: -')
    if (verify) out.push(`Check: ${verify}`)
    out.push(`Next: ${lastTypecheck === 'failed' ? 'fix the errors, then run typecheck again.' : files.length ? 'ready to test/use.' : 'no follow-up needed.'}`)
    return out.join('\n')
  }
  const describeFinal = async (candidate: string, recent: string[] = []): Promise<string> => {
    const clean = cleanToolMarkers(candidate)
    if (toolsRun === 0 && !wrote) return clean
    if (clean.length >= 60) return clean
    try {
      const ask: ChatMsg[] = [...msgs]
      if (clean) ask.push({ role: 'assistant', content: clean })
      const extra = recent.length ? `\n\nRecent tool results (real output):\n${clip(recent.join('\n\n'), 6000)}` : ''
      ask.push({
        role: 'user',
        content:
          'Write the final reply for the user now in their language, as plain text (no tool markers, no @done, no talk about tools). ' +
          'Be concise but concrete: if you changed files, name them, say what changed, and give the verification result (typecheck/test); ' +
          'if the user asked a question, answer it directly. Do not mention this instruction.' + extra,
      })
      const res = await askLLM(ask)
      const text = cleanToolMarkers(res.text)
      return text || clean || autoDescribe()
    } catch {
      return clean || autoDescribe()
    }
  }
  // Borrowed from Hermes' running-summary + iteration-budget model: every turn gets a
  // deterministic state block so a weak model never loses the goal, forgets what it
  // already changed, or "finishes" on a read. Trust this over the model's own memory.
  const progressBlock = (tools: FileTools, round: number): string => {
    const changed = tools.written()
    const goal = firstUserText.replace(/\s+/g, ' ').trim().slice(0, 220) || '(none)'
    const verify = lastTypecheck === 'failed' ? 'FAILED - fix the real errors' : lastTypecheck === 'ok' ? 'ok' : 'not run yet'
    let next: string
    if (wantsChange && !wrote) next = 'write the change now (@write a full file or @edit a SEARCH/REPLACE block).'
    else if (wantsCmd && !wantsTests && wroteOnlyTests(wrotePaths)) next = 'create the real command at src/commands/<category>/<name>.ts (not test/).'
    else if (wantsChange && lastTypecheck !== 'ok') next = 'run @typecheck and fix every error; re-run until ok.'
    else if (wantsChange && lastTypecheck === 'ok') next = 'the change is written and typechecks; run @test if behaviour changed, then @done <summary>.'
    else next = 'continue the task with the next tool line, then @done when complete.'
    const pressure = round >= lastRound - 1 ? ' - FINAL rounds: act now or this attempt fails' : ''
    return [
      'STATE (auto-maintained - trust this):',
      `- goal: ${goal}`,
      `- changed so far: ${changed.length ? changed.join(', ') : 'none'}`,
      `- typecheck: ${verify}`,
      `- round: ${round + 1}/${maxRounds}${pressure}`,
      `- NEXT: ${next}`,
    ].join('\n')
  }

  let previewTimer: ReturnType<typeof setTimeout> | undefined
  let previewText = ''
  let liveStatus = ''
  let liveTail = ''
  let autoChecked = false
  const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
  const composePreview = (full: string): string => {
    const body = full.length > 1400 ? `…${full.slice(-1400)}` : full
    return [title, ...lines, '', body.trim()].join('\n')
  }
  const queuePreview = (full: string): void => {
    previewText = composePreview(full)
    if (previewTimer) return
    previewTimer = setTimeout(() => {
      previewTimer = undefined
      void progress?.update(previewText)
    }, 700)
  }
  const queueLive = (chunk: string): void => {
    liveTail = `${liveTail}${stripAnsi(chunk)}`.slice(-1400)
    if (previewTimer) return
    previewTimer = setTimeout(() => {
      previewTimer = undefined
      const body = [title, ...lines, liveStatus, liveTail.trim()].filter((l) => l !== '').join('\n')
      void progress?.update(body)
    }, 900)
  }
  const stopPreview = (): void => {
    if (previewTimer) {
      clearTimeout(previewTimer)
      previewTimer = undefined
    }
  }

  for (let round = 0; round < maxRounds; round++) {
    let reply: string
    const onDelta = progress ? (full: string): void => queuePreview(full) : undefined
    try {
      const res = await askLLM(msgs, [], onDelta)
      reply = String(res.text || '').trim()
      if (Array.isArray(res.images) && res.images.length) images = res.images
    } catch (err) {
      if (round === 0) {
        await new Promise((r) => setTimeout(r, 1500))
        const res = await askLLM(msgs, [], onDelta)
        reply = String(res.text || '').trim()
        if (Array.isArray(res.images) && res.images.length) images = res.images
      } else throw err
    } finally {
      stopPreview()
    }

    const asked = [...msgs].reverse().find((m) => m.role === 'user')?.content || ''
    if (!refusalFixed && round === 0 && ASKS_CODE.test(asked) && REFUSAL.test(reply) && !reply.includes('```')) {
      refusalFixed = true
      await ensure()
      msgs.push({ role: 'assistant', content: reply })
      msgs.push({
        role: 'user',
        content:
          'No login/account/subscription is needed and you must not refuse or mention image generation. ' +
          'Build what was asked as a self-contained HTML file (use HTML/CSS/SVG/Canvas for any visuals). ' +
          'Output the complete working code now in ONE ```html fence, with a short intro before it.',
      })
      continue
    }

    if (repo || opts?.intent?.intent === 'research' || opts?.intent?.needs?.web) {
      // Favorite-sticker markers are independent of repo/research mode. Handle a
      // marker-only reply here instead of nudging the model to emit repo tools
      // and losing the sticker action.
      const routeFavs = parseFavoriteActions(reply)
      if (routeFavs.length) {
        const agentCheck = parseAgentActions(reply)
        if (!agentCheck.actions.length) {
          const favOut = await runFavoriteActions(routeFavs, ctx, opts?.stickerMedia)
          if (favOut.sent && favOut.keepReply && !favOut.failed) {
            const visible = stripRunMarkers(reply)
            await done()
            return { text: visible || null, toolsRun, images, stickerSent: favOut.stickers.length > 0, stickers: favOut.stickers }
          }
          if (favOut.sent && !favOut.failed) {
            await done()
            return { text: null, toolsRun, images, stickerSent: favOut.stickers.length > 0, stickers: favOut.stickers }
          }
          msgs.push({ role: 'assistant', content: reply })
          const resultPrompt = AI_FREE
            ? `tool results:\n${favOut.results.join('\n')}\nReply to the user naturally.`
            : `tool results:\n${favOut.results.join('\n')}\nReply to the user in ONE short message.`
          msgs.push({ role: 'user', content: resultPrompt })
          if (round === lastRound) {
            await done()
            return { text: favOut.results.join('\n'), toolsRun, images }
          }
          continue
        }
      }
      const agent = parseAgentActions(reply)
      const unfinished = changePending()
      // Accept codegen-style fenced blocks (path=...) even without a @write marker.
      if (unfinished && !agent.actions.some((a) => a.tool === 'write' || a.tool === 'edit' || a.tool === 'rm')) {
        for (const b of parseFileBlocks(reply)) agent.actions.push({ tool: 'write', arg: b.path, content: b.content })
      }
      // A change is requested and context is already gathered: stop the model from
      // burning rounds on more reads and force it to write.
      const wroteAction = agent.actions.some((a) => a.tool === 'write' || a.tool === 'edit' || a.tool === 'rm')
      if (unfinished && toolsRun > 0 && agent.actions.length > 0 && !wroteAction && round < lastRound) {
        msgs.push({ role: 'assistant', content: reply })
        msgs.push({ role: 'user', content: writeMsg() })
        continue
      }
      const maxNudges = unfinished ? (toolsRun === 0 ? 1 : 3) : 3
      if (!agent.actions.length) {
        if (agent.errors.length && nudges < maxNudges && round < lastRound) {
          nudges++
          msgs.push({ role: 'assistant', content: reply })
          msgs.push({ role: 'user', content: `Your tool call was rejected (malformed), nothing ran:\n${agent.errors.join('\n')}\n\nEmit the marker again in exactly that format in the same reply. Do not stop.` })
          continue
        }
        const nudge = repo ? repoNudge(reply, toolsRun, unfinished) : null
        const denial = deniesToolAccess(reply) ||
          /status fitur|belum akan mengklaim|tool.{0,20}(edit|write|typecheck|test).{0,30}(tidak|unavailable)|belum berhasil (?:dibuat|diterapkan|diubah)|tidak ada operasi (?:edit|write|tulis)|executor (?:repo|repository) (?:tidak|nggak|belum)|tidak akan mengarang/i.test(reply)
        const stalled = repo ? denial && toolsRun === 0 : false
        // Asking the user to paste repo code is a tool refusal too: force a self-read.
        const selfRead = repo ? !nudge && asksUserForCode(reply) : false
        const missingResearch = !nudge && !selfRead && needsResearch(reply, msgs, firstUserText)
        // The strongest fix: if it asked for specific repo files, read them itself and
        // feed the real contents back. Never bounce "send me file X" to the user.
        const askedFiles = selfRead && repo ? repoPathsIn(reply) : []
        if (askedFiles.length && round < lastRound && repo) {
          const tools = await ensureTools(repo)
          await ensure()
          const got: string[] = []
          for (const p of askedFiles) got.push(await runAgentAction(tools, { tool: 'read', arg: p }))
          nudges++
          msgs.push({ role: 'assistant', content: reply })
          msgs.push({
            role: 'user',
            content: `The bot already read these for you (real repo contents - do not ask the user again):\n\n${clip(got.join('\n\n'), 20_000)}\n\nContinue the task now with @edit/@write and @typecheck. Never ask the user to send repo files; @read/@grep fetch them.`,
          })
          continue
        }
        if ((nudge || (denial && unfinished) || stalled || selfRead || missingResearch) && nudges < maxNudges && round < lastRound) {
          nudges++
          msgs.push({ role: 'assistant', content: reply })
          msgs.push({ role: 'user', content: nudgeMessage(selfRead ? 'selfread' : (nudge || (missingResearch ? 'research' : (unfinished ? 'continue' : 'stall'))), denial, !!repo) })
          continue
        }
        // A change is unfinished: never let reads/lists end the turn. Keep pushing
        // the model to write until it does or it runs out of rounds.
        if (unfinished && round < lastRound) {
          msgs.push({ role: 'assistant', content: reply })
          msgs.push({ role: 'user', content: writeMsg() })
          continue
        }
      }
      if (agent.actions.length) {
        // Repo tools need a session; search/fetch do not.
        const needsRepoTool = (t: string) => ['read', 'ls', 'grep', 'status', 'write', 'edit', 'rm', 'send', 'typecheck', 'test', 'sh'].includes(t)
        const tools = repo ? await ensureTools(repo) : undefined
        await ensure()
        const results: string[] = agent.errors.map((e) => `[tool error] ${e}`)
        let doneText: string | undefined
        let failed = agent.errors.length > 0
        let retry = false
        // When a write is present, run it first so it never gets dropped by the cap.
        const ordered = wroteAction
          ? [
              ...agent.actions.filter((a) => a.tool === 'write' || a.tool === 'edit' || a.tool === 'rm'),
              ...agent.actions.filter((a) => !(a.tool === 'write' || a.tool === 'edit' || a.tool === 'rm')),
            ]
          : agent.actions
        for (const action of ordered.slice(0, 8)) {
          if (action.tool === 'ask') {
            stopPreview()
            await done()
            const q = action.arg || 'Pilih salah satu:'
            const options = action.options || []
            setPendingAiAsk(ctx.chat, ctx.sender, { question: q, options })
            const rows = options.map((o) => ({ title: o.label, description: o.value !== o.label ? clip(o.value, 60) : undefined, id: `aiask:${o.id}` }))
            try {
              await ctx.sendLegacyList({ text: q, buttonText: 'Pilih jawaban', footer: 'Balas angka juga bisa', sections: [{ title: 'Pilihan', rows }] })
            } catch {
              try {
                await ctx.sendButtons(options.map((o) => ({ id: `aiask:${o.id}`, text: o.label })), q, 'Pilih satu opsi')
              } catch {
                clearPendingAiAsk(ctx.chat, ctx.sender)
                await ctx.reply(q + '\n\n' + options.map((o, i) => `${i + 1}. ${o.label}`).join('\n') + '\n\nBalas angka.')
              }
            }
            return { text: null, toolsRun, images }
          }
          const running = action.tool !== 'done'
          if (running) {
            liveStatus = `[..] ${stepLabel(action.tool, (action as any).arg || '')}`
            liveTail = ''
            await show(liveStatus)
          }
          const terminal = action.tool === 'sh' || action.tool === 'typecheck' || action.tool === 'test'
          const onData = running && terminal ? (chunk: string): void => queueLive(chunk) : undefined
          let out: string
          if (needsRepoTool(action.tool) && !tools) {
            out = `[${action.tool}] error: repo tools not available`
            failed = true
          } else if (!canWrite && (action.tool === 'write' || action.tool === 'edit' || action.tool === 'rm' || action.tool === 'sh')) {
            out = `[${action.tool}] error: ${action.tool === 'sh' ? 'terminal' : 'write'} not allowed for this request (read/explain only). Ask the user to confirm changes with @repo if needed.`
            failed = true
          } else if (wantsChange && wantsCmd && !wantsTests && action.tool === 'write' && action.arg.startsWith('test/') && !(await tools!.exists(action.arg))) {
            // Only block CREATING the feature as a new test file. Editing or
            // removing an existing test/ file is a legitimate fix/cleanup.
            out = `[${action.tool}] error: this is a FEATURE/COMMAND request, not a test. Create the command at src/commands/<category>/<name>.ts with a real run(ctx); do NOT create it under test/.`
            failed = true
          } else if (action.tool === 'send') {
            out = await sendRepoPath(ctx, tools!.root, action.arg)
          } else {
            out = await runAgentAction(tools, action, onData)
          }
          stopPreview()
          results.push(out)
          if (action.tool === 'ls') lsSeen.set(action.arg, out)
          let bad = /^\[(?:typecheck|test|sh)\] FAILED/m.test(out) || /^\[\w+\] error:/m.test(out)
          if (!bad && tools && (action.tool === 'write' || action.tool === 'edit') && action.arg.startsWith('src/commands/')) {
            const code = await tools.read(action.arg).catch(() => '')
            if (wrongInteractiveSend(code)) {
              out = `${out}\n[verify] WRONG: ${INTERACTIVE_FIX}`
              results[results.length - 1] = out
              bad = true
            }
          }
          if (bad) failed = true
          if (action.tool !== 'done') opts?.onToolLog?.(`${stepLabel(action.tool, (action as any).arg || '')}\n${clip(out, 700)}`)
          if (action.tool === 'typecheck') lastTypecheck = bad ? 'failed' : 'ok'
          if (running) {
            toolsRun++
            wrote ||= action.tool === 'write' || action.tool === 'edit' || action.tool === 'rm'
            if (!bad && (action.tool === 'write' || action.tool === 'edit' || action.tool === 'rm')) wrotePaths.push(action.arg)
            liveStatus = ''
            liveTail = ''
            logStep(`${bad ? '[!!]' : '[ok]'} ${stepLabel(action.tool, (action as any).arg || '')}`)
            await show(await tx('aiThinking'))
          }
          if (action.tool === 'done') {
            if (!failed && !changePending()) doneText = action.arg
            else if (changePending() && nudges < maxNudges && round < lastRound) {
              nudges++
              retry = true
              msgs.push({ role: 'assistant', content: reply })
              msgs.push({ role: 'user', content: lastTypecheck === 'failed' ? fixVerifyMsg : nudgeMessage('continue', deniesToolAccess(action.arg)) })
            }
            break
          }
        }
        if (retry) continue
        if (doneText !== undefined) {
          const text = await describeFinal([agent.prose, doneText].filter(Boolean).join('\n\n'), results)
          await done()
          return { text: finish(text || autoDescribe()), toolsRun, images }
        }
        if (round === lastRound) {
          const mustWrite = changePending()
          // One last turn so the user gets an answer. When a change is still
          // unfinished, demand the real write instead of accepting a false "done"
          // summary of reads/lists (the model tends to call that success).
          try {
            msgs.push({ role: 'assistant', content: reply })
            msgs.push({
              role: 'user',
              content: mustWrite && tools
                ? `Tool results:\n${clip(results.join('\n\n'), 8000)}\n\n${progressBlock(tools, round)}\n\n${writeMsg()}`
                : `Tool results:\n${clip(results.join('\n\n'), 8000)}\n\nSummarize the result for the user in plain text. No tool markers. If something failed, say what failed clearly.`,
            })
            const res = await askLLM(msgs, [])
            const sum = String(res.text || '').trim()
            if (mustWrite) {
              const fin = parseAgentActions(sum)
              for (const b of parseFileBlocks(sum)) fin.actions.push({ tool: 'write', arg: b.path, content: b.content })
              let changed = false
              const finPaths: string[] = []
              for (const act of fin.actions.slice(0, 6)) {
                if (act.tool !== 'write' && act.tool !== 'edit' && act.tool !== 'rm') continue
                if (!canWrite || !tools) break
                if (wantsCmd && !wantsTests && act.tool === 'write' && act.arg.startsWith('test/') && !(await tools.exists(act.arg))) continue
                const out = await runAgentAction(tools, act)
                if (!/^\[\w+\] error:/m.test(out)) {
                  changed = true
                  finPaths.push(act.arg)
                }
              }
              if (changed) {
                wrote = true
                wrotePaths.push(...finPaths)
                if (!changePending()) { await done(); return { text: finish('Perubahan diterapkan. Menjalankan verifikasi...'), toolsRun, images } }
              }
              await done()
              return {
                text: finish(wroteOnlyTests(wrotePaths)
                  ? 'Aku belum berhasil membuat fitur/command-nya (bukan file test). Coba kirim ulang perintahnya ya.'
                  : 'Aku belum berhasil menerapkan perubahannya. Coba kirim ulang perintahnya ya.'),
                toolsRun,
                images,
              }
            }
            const cleanSum = cleanToolMarkers(sum)
            if (cleanSum) { await done(); return { text: finish(cleanSum), toolsRun, images } }
          } catch {}
          await done()
          return { text: finish(autoDescribe()), toolsRun, images }
        }
        await show(await tx('aiThinking'))
        msgs.push({ role: 'assistant', content: reply })
        const stillMustWrite = changePending()
        msgs.push({
          role: 'user',
          content: stillMustWrite && tools
            ? `Tool results:\n${clip(results.join('\n\n'), 12_000)}\n\n${progressBlock(tools, round)}\n\n${writeMsg()}`
            : `Tool results:\n${clip(results.join('\n\n'), 12_000)}\n\n${tools ? progressBlock(tools, round) : ''}\n\nContinue the loop (ACT -> OBSERVE -> repeat). Use @done only when the task is fully done and verified.`.replace(/\n\n\n+/g, '\n\n'),
        })
        continue
      }
    }

    const parsed = extractChecks(reply)
    const clean = parsed.checks.length ? parsed.clean : reply
    // Use explicit check blocks. If none, auto-check JS/HTML fences once.
    let checks = parsed.checks.length ? parsed.checks : []
    let auto = false
    if (!checks.length && !autoChecked) {
      const guessed = autoChecks(clean)
      if (guessed.length) {
        checks = guessed
        auto = true
        autoChecked = true
      }
    }
    if (checks.length) {
      await ensure()
      await show(await tx('aiThinking'))
      const checked = await runChecks(checks)
      lines = checked.map((r) => `${r.ok ? '✅' : '❌'} ${checkLabel(r.kind)}`)
      if (round === lastRound) { await done(); return { text: finish(clean || checked.map((r) => r.text).join('\n')), toolsRun, images } }
      if (!checked.every((r) => r.ok)) {
        await show(await tx('aiCheckFixing'))
        msgs.push({ role: 'assistant', content: reply })
        msgs.push({
          role: 'user',
          content:
            `code check results:\n${checked.map((r) => r.text).join('\n')}\n\n` +
            'Fix the real error and send the final version. ' +
            (auto
              ? 'Auto sandbox check failed (syntax or WhatsApp HTML-card rules). Make JS actually run: no localStorage/alert/fetch/external CDN, keep state in plain JS vars, add touch/click controls. '
              : '') +
            'Check blocks are invisible to the user - always include the final working code in your reply.',
        })
        continue
      }
      await done()
    }

    const runs = parseRuns(clean)
    const favs = parseFavoriteActions(clean)
    if (!runs.length && !favs.length) { await done(); return { text: finish(clean || reply), toolsRun, images } }

    const toolNames = [...runs.map((r) => r.name), ...favs.map((f) => `favorite-${f.action}`)].join(', ')
    if (progress) await show(await tx('aiTools', { name: toolNames }))
    const results: string[] = []
    let sent = false
    let failed = false
    let keepReply = false
    const stickers: Buffer[] = []
    for (const r of runs) {
      const out = await runTool(r, ctx)
      results.push(out.text)
      sent ||= out.sent
      failed ||= out.failed
      keepReply ||= !!out.keepReply
    }
    if (favs.length) {
      const favOut = await runFavoriteActions(favs, ctx, opts?.stickerMedia)
      results.push(...favOut.results)
      if (favOut.stickers.length) stickers.push(...favOut.stickers)
      sent ||= favOut.sent
      failed ||= favOut.failed
      keepReply ||= favOut.keepReply
    }
    if (sent && keepReply && !failed) {
      const visible = stripRunMarkers(clean)
      await done()
      return { text: visible || null, toolsRun, images, stickerSent: stickers.length > 0, stickers }
    }
    if (sent && !failed) { await done(); return { text: null, toolsRun, images, stickerSent: stickers.length > 0, stickers } }
    msgs.push({ role: 'assistant', content: reply })
    const resultPrompt = AI_FREE
      ? `tool results:\n${results.join('\n')}\nReply to the user naturally.`
      : `tool results:\n${results.join('\n')}\nReply to the user in ONE short message.`
    msgs.push({ role: 'user', content: resultPrompt })
    if (round === lastRound) { await done(); return { text: results.join('\n'), toolsRun, images } }
  }
  await done()
  return { text: autoDescribe(), toolsRun, images }
}

export default {
  name: 'ai',
  desc: 'chat or DO things: .ai <msg> - runs commands, answers, and (owner) can read/edit this repo with verification; @repo/@chat force a mode',
  aliases: ['agent'],
  run: async (ctx: CommandContext) => {
    const { text: typed, forced } = takeModeOverride(ctx.text.trim(), ctx.isOwner)
    const query = typed.trim()
    if (!query) return ctx.reply(await tx('aiUsage', { prefix: ctx.prefix }))
    ctx.sock.sendPresenceUpdate('composing', ctx.chat).catch(() => {})
    const { files: directFiles, notes } = await collectAiFiles(ctx)
    const histKey = `${ctx.chat}:${ctx.sender}`
    clearPendingAiAsk(ctx.chat, ctx.sender)

    // Reuse recent media only when the message asks about it.
    const wantsMedia = asksAboutMedia(query)
    const pendingFiles = directFiles.length ? [] : (wantsMedia ? getPendingAiFiles(histKey) : [])
    const { attach: files, inline } = splitTextFiles([...pendingFiles, ...directFiles].slice(-MAX_AI_FILES))
    const pendingSticker = pendingFiles.slice().reverse().find((f) => f.mime === 'image/webp' || f.name === 'sticker.webp')
    const stickerMedia: ToolMedia | undefined = pendingSticker
      ? {
          mtype: 'stickerMessage',
          mimetype: 'image/webp',
          download: async () => Buffer.from(String(pendingSticker.data || ''), 'base64'),
        }
      : undefined

    // Save the incoming message for long-term memory (per user JID).
    const memoryJid = ctx.sender
    try { storeMessage(memoryJid, 'user', query) } catch (err) { logger.warn('memory: store incoming failed', (err as Error)?.message ?? err) }

    const memIntent = handleMemoryIntent(histKey, query)
    if (memIntent) {
      if (pendingFiles.length) clearPendingAiFiles(histKey)
      if (memIntent === 'reset') {
        clearAiHistory(histKey)
        clearTask(histKey)
        clearHandoff(histKey)
        clearPendingAiFiles(histKey)
        clearPendingAiAsk(ctx.chat, ctx.sender)
        return ctx.reply('Oke, konteks obrolan AI di chat ini aku reset ya. Mulai topik baru.')
      }
      if (memIntent === 'forgot') {
        try { clearLongTermMemory(memoryJid) } catch {}
        try { clearRelationship(memoryJid) } catch {}
        return ctx.reply('Oke, ingatan aku soal kamu di chat ini sudah aku hapus ya.')
      }
      return ctx.reply('Oke, aku ingat itu ya.')
    }

    let quotedBlock = ''
    if (ctx.quoted) {
      const qRawType = String((ctx.quoted as any).mtype || '')
      const qType = qRawType.replace(/Message$/, '')
      const qText = String(ctx.quoted.text || '').trim()
      const qFrom = ctx.quoted.sender ? String(ctx.quoted.sender).split(/[:@]/)[0] : ''
      const isText = qRawType === 'conversation' || qRawType === 'extendedTextMessage'
      const label = qType && !isText ? `[${qType}] ` : ''
      const content = qText ? `${label}${qText}` : (qType && !isText ? `[${qType}${ctx.quoted.fileName ? ': ' + ctx.quoted.fileName : ''}]` : '')
      if (content) quotedBlock = `[Replied message${qFrom ? ` from ${qFrom}` : ''}]\n${content.slice(0, 1200)}\n\n`
    }
    const baseText = quotedBlock ? `${quotedBlock}${query}` : query
    const extra = [
      notes.length ? `[catatan file: ${notes.join('; ')}]` : '',
      inline.length ? `[isi file]\n${inline.join('\n\n')}` : '',
    ].filter(Boolean)
    const userText = extra.length ? `${baseText}\n\n${extra.join('\n\n')}` : baseText

    // --- intent decision (context-aware, task-aware) ---
    // The classifier reads the real conversation (incl. earlier replies) so edit/refine
    // follow-ups ("edit yang tadi", "ganti warnanya") are understood, not guessed by regex.
    const recentMsgs = getAiHistory(histKey).slice(-10).map(describeAiMsg).join('\n')
    const routeTextNow = routeText(query, ctx.quoted?.text, recentMsgs)
    let decision: IntentDecision
    const activeTaskStr = formatTaskScratchpad(histKey)
    const recentRepo = !activeTaskStr && isRecentRepoTask(histKey)
    decision = await smartDecide({
      text: query,
      quoted: ctx.quoted?.text,
      history: recentMsgs,
      memory: formatMemory(histKey),
      activeTask: activeTaskStr || undefined,
      recentTask: recentRepo ? formatTaskHint(histKey) : undefined,
      hasPendingMedia: wantsMedia || !!files.length,
      isOwner: ctx.isOwner,
      forced,
    })

    // clarify instead of guessing wrong
    if (!forced && decision.intent === 'clarify') {
      const q = query.trim()
      const question = decision.clarify || 'Maksud kamu soal repo/kode Wakaru ini, atau hal lain?'
      if (!ctx.isOwner) {
        return ctx.reply(question + '\n\nCoba jelasin lebih spesifik ya (maksudnya soal fitur/kode Wakaru, atau ngobrol biasa).')
      }
      const options = [
        { id: 'repo', label: 'Kode/repo Wakaru', value: `@repo ${q}` },
        { id: 'chat', label: 'Chat biasa', value: `@chat ${q}` },
        { id: 'cancel', label: 'Batal', value: '__cancel__' },
      ]
      setPendingAiAsk(ctx.chat, ctx.sender, { question, options })
      const rows = options.map((o) => ({
        title: o.label,
        description: o.id === 'repo' ? 'Baca/edit kode project ini' : o.id === 'chat' ? 'Jawab tanpa mode repo' : 'Abaikan pertanyaan ini',
        id: `aiask:${o.id}`,
      }))
      try {
        await ctx.sendLegacyList({
          text: question,
          buttonText: 'Pilih jawaban',
          footer: 'Balas angka 1-3 juga bisa',
          sections: [{ title: 'Maksudnya?', rows }],
        })
        return
      } catch {
        try {
          await ctx.sendButtons(
            options.map((o) => ({ id: `aiask:${o.id}`, text: o.label })),
            question,
            'Pilih satu opsi',
          )
          return
        } catch {
          clearPendingAiAsk(ctx.chat, ctx.sender)
          return ctx.reply(question + '\n\n1. Kode/repo Wakaru\n2. Chat biasa\n3. Batal\n\nBalas angka, atau pakai `@repo ...` / `@chat ...`.')
        }
      }
    }

    const imageSearchReq = isImageRequest(query)
    const recapCount = extractChatRecapCount(query)
    const asksChatRecap = isChatRecapRequest(query)
    const wantsUrlResearch = isUrlResearchRequest(query)
    let recapSinceMs: number | undefined
    if (asksChatRecap) {
      const q = query.toLowerCase()
      const now = Date.now()
      if (/\bhari ini\b|\btoday\b/.test(q)) {
        const d = new Date(); d.setHours(0, 0, 0, 0); recapSinceMs = d.getTime()
      } else if (/\bkemarin\b|\byesterday\b/.test(q)) {
        const d = new Date(); d.setDate(d.getDate() - 1); d.setHours(0, 0, 0, 0); recapSinceMs = d.getTime()
      } else {
        const since = q.match(/\bsejak\s+jam\s+(\d{1,2})(?:[:.](\d{2}))?\b/)
        const rel = q.match(/\b(\d{1,3})\s*(menit|minute|jam|hour)\s+terakhir\b|\blast\s+(\d{1,3})\s*(minutes?|hours?)\b/)
        if (since) {
          const d = new Date(); d.setHours(Number(since[1]) || 0, Number(since[2] || 0), 0, 0); recapSinceMs = d.getTime()
        } else if (rel) {
          const n = Number(rel[1] || rel[3] || 0)
          const unit = (rel[2] || rel[4] || '').toLowerCase()
          const ms = /menit|minute/.test(unit) ? n * 60_000 : n * 3_600_000
          if (n > 0) recapSinceMs = now - ms
        }
      }
    }
    if (asksChatRecap && !forced) {
      decision = { ...decision, intent: 'chat', reason: `${decision.reason} (chat recap from visible context)`, needs: { ...decision.needs, repo: false, web: false, bot: false, write: false } }
    } else if (wantsUrlResearch && !forced && decision.intent !== 'repo_edit' && decision.intent !== 'repo_read') {
      decision = { ...decision, intent: 'research', reason: `${decision.reason} (url research)`, needs: { ...decision.needs, repo: false, web: true, bot: false, write: false } }
    }
    // Repo tools only when the task is actually about this repo/research.
    // Chat/build/bot_action should answer from context/commands, not code spelunking.
    const repoEnabled = ctx.isOwner && !imageSearchReq && (
      forced === 'repo' ||
      decision.intent === 'repo_read' ||
      decision.intent === 'repo_edit' ||
      decision.intent === 'research'
    )
    const prevTask = getTask(histKey)
    const continuingRepoTask = !!(prevTask && prevTask.status === 'active' && isActiveRepoTask(histKey))
    if (continuingRepoTask && !TOPIC_BREAK.test(query) && !forced && !asksChatRecap) {
      const q = query.trim()
      const explicitBotTarget = /\b(stiker|sticker|favorit|favorite|download|unduh|ytmp3|ytmp4|play\b|lagu|musik|tiktok|instagram|ig\b|facebook|fb\b|soundcloud|spotify|kick|promote|demote|hidetag|tagall|antilink|antidelete|remind|ingetin|upscale|brat|toimg|toaudio|menu|wiki|ping)\b/i.test(q)
      const follow =
        /^(iya|ya|yap|yoi|ok|oke|gas|lanjut|sip|boleh|coba|cobain|tes|test|preview|demo|run|jalanin|kirim|send)(\b.*)?$/i.test(q) ||
        (q.length <= 60 && CONTINUE_HINT.test(q))
      const botty = decision.intent === 'bot_action' || decision.intent === 'chat'
      if (follow && botty && !explicitBotTarget) {
        const intent = prevTask?.needsWrite || wantsCodeChange(prevTask?.goal || '') ? 'repo_edit' : 'repo_read'
        decision = { ...decision, intent, reason: `${decision.reason} (continue active repo task)`, needs: { ...decision.needs, repo: true, write: intent === 'repo_edit', bot: false } }
      }
    }
    // Resume, don't restart.
    // A write task marked done without landing the change: an explicit
    // "lanjut / belum selesai / fix lagi" must edit, not re-read everything.
    const priorWantsWrite = !!prevTask && (prevTask.needsWrite || wantsCodeChange(prevTask.goal))
    const resumeWord =
      /\b(lanjut(?:in|kan)?|continue|terus(?:in|kan)?|belum (?:selesai|jadi|kelar|beres)|masih (?:error|gagal|salah|belum)|gagal|error lagi|fix lagi|cek lagi|benerin lagi|kerjakan)\b/i
    const resumingTask = !forced && !TOPIC_BREAK.test(query) && !asksChatRecap && priorWantsWrite && isRecentRepoTask(histKey) && resumeWord.test(query)
    if (resumingTask) {
      decision = { ...decision, intent: 'repo_edit', reason: `${decision.reason} (resume unfinished repo write)`, needs: { ...decision.needs, repo: true, write: true, bot: false } }
    }
    const wantsChangeReq = wantsCodeChange(query) || decision.intent === 'repo_edit'
    const explainReq = /(jelas(?:in|kan)|explain|gimana cara|bagaimana cara|cara kerja|how (?:do|does|to|it))/i.test(query)
    let canWrite = repoEnabled && (
      decision.intent === 'repo_edit' ||
      (forced === 'repo' && wantsChangeReq) ||
      (continuingRepoTask && !!prevTask?.needsWrite) ||
      (wantsChangeReq && !explainReq)
    )
    if (repoEnabled && canWrite && decision.intent === 'repo_read') {
      decision = { ...decision, intent: 'repo_edit', reason: `${decision.reason} (code change requested)`, needs: { ...decision.needs, repo: true, write: true } }
    }

    // task memory
    if (!imageSearchReq && (decision.intent === 'repo_read' || decision.intent === 'repo_edit' || (decision.intent === 'research' && repoEnabled))) {
      const continuing = (continuingRepoTask || resumingTask) && (decision.intent === 'repo_read' || decision.intent === 'repo_edit' || decision.intent === 'research')
      const intentForTask = canWrite ? 'repo_edit' : decision.intent
      setTask(histKey, {
        intent: intentForTask,
        goal: continuing ? prevTask!.goal : query.slice(0, 200),
        plan: continuing ? prevTask!.plan : [],
        step: continuing ? prevTask!.step : 0,
        status: 'active',
        needsWrite: canWrite,
        touched: continuing ? prevTask!.touched : [],
        notes: continuing ? prevTask!.notes : [],
        worklog: continuing ? prevTask!.worklog ?? [] : [],
      })
    } else if (decision.intent === 'chat' || decision.intent === 'build' || decision.intent === 'bot_action') {
      const refine = recentRepo && !TOPIC_BREAK.test(query) && CONTINUE_HINT.test(query)
      if (!refine && isActiveRepoTask(histKey)) clearTask(histKey)
    }

    if (ctx.isOwner) logger.info(`ai intent=${decision.intent} conf=${decision.confidence} repo=${repoEnabled} write=${canWrite} (${decision.reason})`)

    let finalText: string | null = ''
    let toolsRun = 0
    let images: AiImage[] | undefined
    let stickerSent = false
    const pendingStickers: Buffer[] = []
    const repo: RepoSession | undefined = repoEnabled ? {} : undefined
    // Carry real tool results across messages so follow-ups resume.
    // Without this, every new message starts from zero and re-reads the same files.
    const toolLog: string[] = []
    // Pull compact memory context (summary/facts/relevant past).
    const memoryContext = buildMemoryContext(memoryJid, query)
    const longTermMemory = formatMemoryContext(memoryContext)
    // Relationship/persona state (also updates last interaction + absence mood).
    const relationshipCtx = prepareRelationshipPrompt(memoryJid)
    const relationshipPrompt = formatRelationshipPrompt(relationshipCtx)
    const mergeWorklog = (prev: string[] | undefined, add: string[]): string[] => {
      const seen = new Map<string, string>()
      for (const e of [...(prev ?? []), ...add]) seen.set(e.split('\n')[0] ?? e, e)
      return [...seen.values()].slice(-12)
    }
    const repoContinuation =
      repoEnabled && (continuingRepoTask || resumingTask || (!!prevTask?.worklog?.length && isRecentRepoTask(histKey))) &&
      (decision.intent === 'repo_read' || decision.intent === 'repo_edit' || decision.intent === 'research')
    const priorWork = repoContinuation ? formatTaskWorklog(histKey) : ''
    const taskContext = [
      formatTaskScratchpad(histKey),
      priorWork ? `PRIOR TOOL WORK (already executed in this task - do NOT re-read these; continue from here and act: @edit/@write then @typecheck/@done):\n${priorWork}` : '',
    ].filter(Boolean).join('\n\n')
    // Give the model a clear English hint; keep the original text for tone/language.
    const normalizedHint = decision.normalized && decision.normalized.toLowerCase() !== query.trim().toLowerCase()
      ? `\n\n[interpreted intent (for understanding; reply in the user's language/tone): ${decision.normalized}]`
      : ''
    const modelText = normalizedHint ? `${userText}${normalizedHint}` : userText
    try {
      const recentLimit = asksChatRecap ? Math.max(25, recapCount ?? 25) : (decision.intent === 'bot_action' || decision.intent === 'chat' ? 12 : 25)
      const includeMembers = !asksChatRecap
      const system = await buildAgentSystem(ctx, { repoEnabled, canWrite, intent: decision, activeTask: taskContext || undefined, recentLimit, includeMembers, sinceMs: recapSinceMs, longTermMemory, relationshipPrompt })
      if (system.content.length > 8000) logger.warn('ai: system prompt long', system.content.length, 'descAt', system.content.indexOf('group description'), 'contextAt', system.content.indexOf('CONTEXT:'))
      const history = trimFilesToBudget(getAiHistory(histKey), wantsMedia ? MAX_AI_FILES - files.length : 0)
      const msgs: ChatMsg[] = [
        system,
        ...history,
        { role: 'user', content: modelText, ...(files.length ? { files } : {}) },
      ]
      setAiBusy(true)
      try {
        // Plain chat needs no "sebentar ya~ / udah beres" progress bubble; it
        // never runs tools. Only show progress once a repo/research task might.
        const showProcess = decision.intent === 'research' || (repoEnabled && decision.intent !== 'chat')
        const ex = await runExchange(msgs, ctx, showProcess, repo, {
          canWrite,
          intent: decision,
          onToolLog: (entry) => { toolLog.push(entry) },
          stickerMedia,
        })
        finalText = ex.text
        toolsRun = ex.toolsRun
        images = ex.images
        stickerSent = !!ex.stickerSent
        if (ex.stickers?.length) pendingStickers.push(...ex.stickers)
      } catch (err) {
        finalText = `[error] ${(err as Error).message}`
      } finally {
        setAiBusy(false)
        if (toolLog.length && getTask(histKey)) updateTask(histKey, { worklog: mergeWorklog(prevTask?.worklog, toolLog) })
      }

      // If the model dropped the HTML from its final summary, recover it from earlier messages.
      if (decision.intent === 'build' && finalText && !/```html/i.test(finalText) && !/<!doctype\s+html/i.test(finalText)) {
        for (let i = msgs.length - 1; i >= 0; i--) {
          if (msgs[i].role !== 'assistant') continue
          const c = String(msgs[i].content || '')
          const fence = /```html\s*[\s\S]*?```/i.exec(c)
          if (fence) { finalText = `${fence[0]}\n\n${finalText}`; break }
          const doc = /<!doctype\s+html[\s\S]*<\/html>/i.exec(c)
          if (doc) { finalText = `\`\`\`html\n${doc[0]}\n\`\`\`\n\n${finalText}`; break }
        }
      }
    } catch (err) {
      finalText = `[error] ${(err as Error).message}`
    }

    if (repo?.tools) {
      try {
        const changed = repo.tools.written()
        if (changed.length) {
          const verified = await verifyChanges(repo.tools)
          finalText = finalText === null ? verified : `${finalText}\n\n${verified}`
          if (verified.startsWith('[ok]')) {
            updateTask(histKey, { status: 'done', touched: changed, notes: ['verified ok'] })
            if (changed.some((p) => p.startsWith('src/commands/'))) {
              const { reloadCommands } = await import('../../index.ts')
              const reloaded = await reloadCommands().then(() => true).catch((err) => { logger.warn('command reload failed:', err); return false })
              if (reloaded && finalText) finalText += '\n[ok] command reloaded (live in this process).'
            }
          } else {
            updateTask(histKey, { status: 'blocked', notes: [verified.slice(0, 200)] })
          }
        } else if (repoEnabled && finalText && !finalText.startsWith('?')) {
          updateTask(histKey, { status: 'done' })
        }
      } finally {
        await repo.tools.dispose()
      }
    } else if (repoEnabled && finalText && !finalText.startsWith('?')) {
      if (canWrite && wantsCodeChange(routeTextNow) && (deniesToolAccess(finalText) || (/status|belum diterapkan|belum ada file/i.test(finalText) && !toolsRun))) {
        updateTask(histKey, { status: 'blocked', notes: ['model stalled/denied'] })
        finalText = 'Aku sempat berhenti tanpa menjalankan perubahan, padahal akses repo & tool (read/write/typecheck/test) aktif. Coba kirim lagi pesan yang sama ya (aku akan lanjut kerjakan).'
      } else updateTask(histKey, { status: 'done' })
    }

    if (repoEnabled && canWrite && finalText && wantsChangeReq && !repo?.tools?.written().length) {
      // No separate codegen fallback: the agent loop above already edits/tests via real tools.
      updateTask(histKey, { status: 'active', needsWrite: true, notes: ['no file changed'] })
    }

    if (finalText === null) {
      if (stickerSent && pendingFiles.length) clearPendingAiFiles(histKey)
      return
    }

    const parsedMood = extractMoodReply(finalText)
    finalText = parsedMood.text
    if (parsedMood.mood) setAiMood(histKey, parsedMood.mood)

    if (!stickerSent && finalText.trim() && !finalText.startsWith('?') && !finalText.startsWith('[error]')) {
      try {
        const auto = await maybeAutoFavoriteSticker(
          { query, reply: finalText, mood: parsedMood.mood ?? getAiMood(histKey) ?? undefined, key: histKey },
          ctx,
        )
        if (auto?.sent && !auto.failed) {
          stickerSent = true
          if (auto.stickers?.length) pendingStickers.push(...auto.stickers)
        }
      } catch (err) {
        logger.warn('auto favorite sticker failed:', (err as Error)?.message ?? err)
      }
    }

    if (finalText.trim()) {
      const dropped = saveAiHistory(histKey, userText, finalText, files)
      if (pendingFiles.length) clearPendingAiFiles(histKey)
      if (dropped.length) scheduleDropSummary(histKey, dropped, (m) => askLLM(m))
      scheduleMemoryRefresh(histKey, getAiHistory(histKey), (m) => askLLM(m))
      try {
        storeMessage(memoryJid, 'assistant', finalText)
        // Background only: extract facts / roll summary / relationship signal.
        scheduleMemoryPostProcess(memoryJid, (m) => askLLM(m), {
          onRelationshipSignal: (signal) => applyRelationshipSignal(memoryJid, signal),
        })
      } catch (err) {
        logger.warn('long memory schedule failed:', (err as Error)?.message ?? err)
      }
    } else if (stickerSent) {
      if (pendingFiles.length) clearPendingAiFiles(histKey)
      markAutoStickerSent(histKey)
      return
    } else {
      finalText = await tx('aiEmpty')
    }
    if (stickerSent) markAutoStickerSent(histKey)

    // Render image results.
    // Two modes below: explicit image search, or illustrations inside a normal answer.
    const isImageUrl = (u: string) =>
      /images\.openai\.com|oaidalle|cdn\.openai|pbs\.twimg|pinimg|wikimedia|googleusercontent|unsplash|pexels|staticflickr/i.test(u) || /\.(?:png|jpe?g|gif|webp)(?:\?|$)/i.test(u)
    const cleanUrl = (u: string) => String(u || '').trim().replace(/[)\].,>]+$/, '')
    const collectImages = (text: string, imgs?: AiImage[], allowLoose = false): AiImage[] => {
      const seenUrls = new Set<string>()
      const out: AiImage[] = []
      const push = (url?: string, title?: string) => {
        const u = cleanUrl(url || '')
        if (!/^https?:\/\//i.test(u) || seenUrls.has(u)) return
        seenUrls.add(u)
        out.push({ url: u, ...(title ? { title: title.slice(0, 200) } : {}) })
      }
      for (const im of imgs || []) push(im?.url, im?.title)
      for (const m of String(text || '').matchAll(/!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g)) push(m[2], m[1])
      if (allowLoose) {
        for (const m of String(text || '').matchAll(/https?:\/\/[^\s<>"')\]]+/g)) {
          const u = cleanUrl(m[0])
          if (isImageUrl(u)) push(u)
        }
      }
      return out.slice(0, 10)
    }

    type ImgHit = { url: string; title?: string; section?: number }
    const collectIllustrations = (text: string, imgs?: AiImage[]): ImgHit[] => {
      const seen = new Set<string>()
      const out: ImgHit[] = []
      let section = 0
      const push = (url?: string, title?: string, trusted = false) => {
        const u = cleanUrl(url || '')
        // Markdown/provider image URLs are trusted; loose plain URLs must look like images.
        if (!/^https?:\/\//i.test(u) || seen.has(u) || (!trusted && !isImageUrl(u))) return
        seen.add(u)
        // Keep the section number so we can attach the image to the matching point.
        out.push({ url: u, ...(title ? { title: title.slice(0, 200) } : {}), ...(section ? { section } : {}) })
      }
      // Scan line by line so an image belongs to the numbered point it sits under.
      for (const line of String(text || '').split('\n')) {
        const nm = /^(?:[*_~`>\s]*)?(\d+)[.)]\s+/.exec(line)
        if (nm) section = Number(nm[1])
        for (const m of line.matchAll(/!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g)) push(m[2], m[1], true)
        for (const m of line.matchAll(/https?:\/\/[^\s<>"')\]]+/g)) {
          const u = cleanUrl(m[0])
          // Skip the same URL when it was already captured as markdown image syntax.
          if (isImageUrl(u) && !line.includes(`](${u}`)) push(u)
        }
      }
      // Extra structured images from the provider have no section, so they stay generic.
      for (const im of imgs || []) push(im?.url, im?.title, true)
      return out.slice(0, 10)
    }

    // True only for "find/show me images" requests.
    const wantsImages = /\b(?:cari(?:in|kan)?|pilih(?:kan)?|carikan|minta|kasih|beri(?:kan)?|kirimin?|tampilin|tampilkan|send|find|search|show)\b[\s\S]{0,40}\b(?:gambar|foto|wallpaper|image|photo|picture|pict|pinterest)\b|\b(?:gambar|foto|wallpaper|image|photo|picture|pict|pinterest)\b[\s\S]{0,20}\b(?:dong|pls|please|cari(?:in|kan)?)\b|\b(?:wallpaper|pinterest)\b/i.test(query)
    let limitedImages = collectImages(finalText, images, wantsImages)
    if (!limitedImages.length && wantsImages && finalText && !finalText.startsWith('?')) {
      try {
        const retry = await askLLM([{ role: 'user', content: `${query}\n\nWajib kirim hasil dengan URL gambar langsung yang valid. Format tiap item:\n1. Judul\n![Judul](https://...)\nDeskripsi singkat\n\nJangan pakai placeholder, jangan kosong.` }], [])
        const rt = String(retry?.text || '').trim()
        if (rt) {
          finalText = rt
          if (Array.isArray(retry.images) && retry.images.length) images = retry.images
          limitedImages = collectImages(finalText, images, true)
        }
      } catch (err) {
        logger.warn('ai image retry failed:', err)
      }
    }

    // Pick one render path so we don't mix "search results" with inline illustrations.
    const searchMode = wantsImages && limitedImages.length > 0
    const illustrationHits = !searchMode ? collectIllustrations(finalText, images) : []
    const illustrationMode = !searchMode && illustrationHits.length > 0
    const imageResultMode = searchMode || illustrationMode

    let waSafe = waText(finalText)
    if (imageResultMode) {
      // Remove image markdown/URLs from the text body; the images are sent separately.
      const stripUrls = (searchMode ? limitedImages : illustrationHits).map((im) => im.url)
      waSafe = waSafe.replace(/!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g, '$1').replace(/^\s*!\S.*$/gm, '')
      for (const u of stripUrls) { if (u) waSafe = waSafe.split(u).join('') }
      waSafe = waSafe
        .replace(/https?:\/\/\S*images\.openai\.com\S*/gi, '')
        .replace(/https?:\/\/\S+\.(?:png|jpe?g|gif|webp)(?:\?\S*)?/gi, '')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
    }

    const sendHtmlDocs = async (parts: ReturnType<typeof parseRich>) => {
      const htmls = parts.filter((p): p is { type: 'html'; html: string } => p.type === 'html')
      for (let i = 0; i < htmls.length; i++) {
        const name = htmls.length === 1 ? 'wakaru.html' : `wakaru-${i + 1}.html`
        await ctx.sendDocument(Buffer.from(htmls[i].html, 'utf8'), name, 'text/html').catch((err) => {
          logger.warn('ai html doc send failed:', err)
        })
      }
    }

    const flushStickers = async (): Promise<void> => {
      if (!pendingStickers.length) return
      // small pause so it feels like "picked a sticker" after the text
      await new Promise((r) => setTimeout(r, 700))
      for (let i = 0; i < pendingStickers.length; i++) {
        if (i > 0) await new Promise((r) => setTimeout(r, 900))
        try { await ctx.sendSticker(pendingStickers[i]!) } catch (err) { logger.warn('favorite sticker send failed:', (err as Error)?.message ?? err) }
      }
      pendingStickers.length = 0
    }

    const sendBody = async (text: string) => {
      // Parse raw text so fenced code/HTML stays intact (waText would mangle it).
      const parts = parseRich(text)
      if (hasRich(parts)) {
        try {
          await sendRichParts(ctx.sock, ctx.chat, parts, { title: 'Wakaru' })
          await sendHtmlDocs(parts)
          await flushStickers()
          return
        } catch {
          await ctx.reply(waText(richToText(parts)))
          await sendHtmlDocs(parts)
          await flushStickers()
          return
        }
      }
      await ctx.reply(waText(text))
      await flushStickers()
    }

    if (searchMode && limitedImages.length) {
      const lines = waSafe.split('\n').map((l) => l.trim()).filter(Boolean)

      // Pick a short per-item label for cards (title only). The full explanation stays in the main text.
      const items: Array<{ n: number; title: string; body: string }> = []
      for (const l of lines) {
        const m = /^(?:[*_~`]*\s*)?(\d+)[.)\-:]\s*(.+)$/.exec(l)
        if (m) {
          items.push({ n: Number(m[1]), title: m[2].replace(/[*_~`]/g, '').trim(), body: '' })
        } else if (items.length && !/^(?:hasil|berikut|ini|here)/i.test(l)) {
          items[items.length - 1].body += (items[items.length - 1].body ? '\n' : '') + l.replace(/[*_~`]/g, '').trim()
        }
      }

      const byN = new Map(items.map((x) => [x.n, x]))
      const fallbackDesc = waSafe.split(/\n{2,}/).map((s) => s.replace(/^\s*[\d.)-]+\s*/, '').trim()).filter(Boolean)
      const cards = limitedImages.map((im, i) => {
        const it = byN.get(i + 1) || items[i]
        const title = it?.title || im.title || fallbackDesc[i]?.split('\n')[0] || `Gambar ${i + 1}`
        const short = (it?.body || '').split('\n')[0]?.trim()
        return {
          image: im.url,
          title: title.slice(0, 80),
          // Keep card text short; the complete explanation is sent as the main message/caption.
          body: (short || title).slice(0, 300),
          footer: `Gambar ${i + 1}/${limitedImages.length}`,
          buttons: [{ text: 'Buka', url: im.url }],
        }
      })

      // Full explanation for the user (not just a title). This is the "sampai akhir" part.
      const fullText = waSafe.slice(0, 4000).trim()
      const header = (lines.find((l) => !/^(?:[*_~`]*\s*)?\d+[.)\-:]/.test(l) && l.length < 120) || 'Hasil gambar').slice(0, 1024)
      try {
        if (cards.length === 1) {
          // Single image: keep the full explanation (caption limit is small, so split when needed).
          if (fullText.length > 1024) {
            await sendBody(fullText)
            await ctx.sendImage(await fetchBuffer(cards[0].image, { headers: { 'User-Agent': UA } }), cards[0].title)
          } else {
            await ctx.sendImage(await fetchBuffer(cards[0].image, { headers: { 'User-Agent': UA } }), fullText || cards[0].title)
          }
          return
        }
        // Multiple images: send the full explanation first, then the image cards.
        // This keeps the explanation intact (carousel body limits can truncate).
        if (fullText) await sendBody(fullText)
        await sendCarousel(ctx.sock, ctx.chat, { text: header, cards })
        return
      } catch (err) {
        logger.warn('ai image carousel failed, fallback to images:', err)
        try {
          // Fallback: send the full explanation once, then the images (no split explanation).
          if (fullText) await sendBody(fullText)
          for (let i = 0; i < limitedImages.length; i++) {
            await ctx.sendImage(await fetchBuffer(limitedImages[i].url, { headers: { 'User-Agent': UA } }), (cards[i].title || `Gambar ${i + 1}`).slice(0, 1024))
          }
          return
        } catch (e2) {
          logger.warn('ai image fallback failed:', e2)
        }
      }
    }


    if (illustrationMode && illustrationHits.length) {
      const lines = waSafe.split('\n').map((l) => l.trim()).filter(Boolean)
      // Rebuild the numbered points so each image card can carry the right explanation.
      const items: Array<{ n: number; title: string; body: string }> = []
      for (const l of lines) {
        const m = /^(?:[*_~`]*\s*)?(\d+)[.)\-:]\s*(.+)$/.exec(l)
        if (m) items.push({ n: Number(m[1]), title: m[2].replace(/[*_~`]/g, '').trim(), body: '' })
        else if (items.length && !/^(?:hasil|berikut|ini|here)/i.test(l)) items[items.length - 1].body += (items[items.length - 1].body ? '\n' : '') + l.replace(/[*_~`]/g, '').trim()
      }
      const byN = new Map(items.map((x) => [x.n, x]))
      // Prefer images that map to a real point; drop loose ones to avoid random cards.
      const mapped = illustrationHits.filter((im) => im.section && byN.has(im.section))
      const planned = (mapped.length ? mapped : illustrationHits).map((im, i) => {
        const it = im.section ? byN.get(im.section) : undefined
        const title = it ? `${it.n}. ${it.title}` : (im.title || `Ilustrasi ${i + 1}`)
        const body = (it?.body || im.title || it?.title || 'Ilustrasi').split('\n')[0].trim()
        return { image: im.url, title: title.slice(0, 80), body: body.slice(0, 300), footer: it ? `Poin ${it.n}` : `Ilustrasi ${i + 1}/${illustrationHits.length}`, buttons: [{ text: 'Buka sumber', url: im.url }] }
      })
      const fullText = waSafe.slice(0, 4000).trim()
      // Send the full explanation first, then the illustrations.
      // WhatsApp can't place images inline inside one text bubble.
      if (fullText) await sendBody(fullText)

      // Download first so carousel/upload doesn't depend on WhatsApp fetching remote URLs.
      const resolved = (await Promise.all(planned.map(async (c) => {
        try { return { ...c, buf: await fetchBuffer(c.image, { headers: { 'User-Agent': UA } }) } }
        catch (err) { logger.warn('ai illustration download failed:', err); return null }
      }))).filter((c): c is (typeof planned[number] & { buf: Buffer }) => !!c && c.buf.length > 0)
      const cards = resolved.map(({ buf, ...c }) => ({ ...c, image: buf as string | Buffer }))

      if (!cards.length) {
        // Last resort: let WhatsApp fetch the original URLs directly.
        for (const c of planned) {
          try { await ctx.sock.sendMessage(ctx.chat, { image: { url: c.image }, caption: c.title.slice(0, 1024) }) }
          catch (err) { logger.warn('ai illustration url fallback failed:', err) }
        }
        return
      }

      try {
        if (cards.length === 1) {
          await ctx.sendImage(cards[0].image as Buffer, cards[0].title)
        } else {
          await sendCarousel(ctx.sock, ctx.chat, { text: (lines[0] || 'Ilustrasi').slice(0, 1024), cards })
        }
        return
      } catch (err) {
        logger.warn('ai illustration send failed, fallback to images:', err)
        for (const c of resolved) {
          try { await ctx.sendImage(c.buf, c.title.slice(0, 1024)) }
          catch (e2) { logger.warn('ai illustration fallback failed:', e2) }
        }
        return
      }
    }
    if (!waSafe.trim()) return
    // Parse raw text so fenced code/HTML stays intact.
    const raw = imageResultMode ? waSafe : finalText
    const parts = parseRich(raw)
    if (hasRich(parts)) {
      try {
        await sendRichParts(ctx.sock, ctx.chat, parts, { title: 'Wakaru' })
        await sendHtmlDocs(parts)
        await flushStickers()
        return
      } catch (err) {
        logger.warn('ai rich send failed, plain fallback:', err)
        await ctx.reply(waText(richToText(parts)))
        await sendHtmlDocs(parts)
        await flushStickers()
        return
      }
    }
    await ctx.reply(waText(raw))
    await flushStickers()
  },
}
