import { getCommand } from '../../index.ts'
import { isOwner } from '../../../lib/config.ts'
import { fmtBytes, mediaDuration, oversizedDoc } from '../../../lib/wa/media.ts'

const mediaMeta = (label: string, buf: Buffer): string => {
  const parts = [label]
  const dur = mediaDuration(buf)
  if (dur) parts.push(dur)
  parts.push(fmtBytes(buf.length))
  return parts.join(' · ')
}

export const parseRuns = (text: string) =>
  [...text.matchAll(/@run:([a-z][a-z0-9_-]*)(?:\s+([^\n]*))?/gi)].map((m) => ({
    name: m[1].toLowerCase(),
    args: (m[2] ?? '').trim(),
  }))

const RUN_MARKER = '@run:[a-z][a-z0-9_-]*(?:[ \\t]+[^\\n]*)?'
const RUN_LINE = new RegExp(`^\\s*${RUN_MARKER}\\s*$`, 'i')
const RUN_INLINE = new RegExp(RUN_MARKER, 'gi')

// Hide @run markers from text that is kept alongside a tool action (e.g. a reaction sticker).
export const stripRunMarkers = (text: string): string =>
  String(text ?? '')
    .split(/\r?\n/)
    .filter((line) => !RUN_LINE.test(line))
    .join('\n')
    .replace(RUN_INLINE, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

export type ToolMedia = { mtype: string; mimetype?: string; download: () => Promise<Buffer> }

// `sent` = the command already posted something visible in the chat, so an extra AI
// summary would duplicate it; `failed` = nothing was shown, so the AI should explain.
// `keepReply` = still send the AI's short text alongside the action (reaction sticker).
export type ToolResult = { text: string; sent: boolean; failed: boolean; keepReply?: boolean }

const failed = (text: string): ToolResult => ({ text, sent: false, failed: true })

export const runTool = async (
  r: { name: string; args: string },
  ctx: CommandContext,
  stickerMedia?: ToolMedia,
): Promise<ToolResult> => {
  if (r.name === 'ai') return failed('[ai] denied — no self-recursion')
  if (r.name === 'pinterest') return failed('[pinterest] skipped — prioritize AI image search; use .pinterest only when user explicitly asks')
  const cmd = await getCommand(r.name)
  if (!cmd) return failed(`[${r.name}] no such command`)
  if (cmd.groupOnly && !ctx.isGroup) return failed(`[${r.name}] denied — groups only`)
  if (cmd.adminOnly && !ctx.isOwner && !ctx.isAdmin) return failed(`[${r.name}] denied — group admins only`)
  if (cmd.botAdmin && !ctx.isBotAdmin) return failed(`[${r.name}] denied — bot is not an admin`)
  if (cmd.ownerOnly && !isOwner(ctx.sender)) return failed(`[${r.name}] denied — owner only`)
  try {
    const captured: string[] = []
    // reply() only captures text - it never reaches the chat. Only the helpers
    // below actually send. Track those, or reply-only tools (kick, delete...)
    // look "already shown" and the AI stays silent.
    let visible = false
    const useFallback = !!stickerMedia && ctx.mtype !== 'stickerMessage' && ctx.quoted?.mtype !== 'stickerMessage'
    const sub: CommandContext = {
      ...ctx,
      ...(useFallback ? { mtype: stickerMedia.mtype, mimetype: stickerMedia.mimetype, download: stickerMedia.download } : {}),
      text: r.args,
      args: r.args ? r.args.split(/\s+/) : [],
      reply: async (t) => { captured.push(t) },
      // capture real output so the AI can report actual titles/results instead of "(ok)"
      sendList: async (o) => {
        captured.push(`${o.text} ${o.sections.flatMap((s) => s.rows.map((r) => (r.header ? r.header + '. ' : '') + r.title)).join(' | ')}`)
        visible = true
        await ctx.sendList(o)
      },
      sendLegacyList: async (o) => {
        captured.push(`${o.text} ${o.sections.flatMap((s) => s.rows.map((r) => r.title)).join(' | ')}`)
        visible = true
        await ctx.sendLegacyList(o)
      },
      sendButtons: async (buttons, text, footer) => {
        captured.push(text)
        visible = true
        await ctx.sendButtons(buttons, text, footer)
      },
      sendImage: async (b, c) => { captured.push(mediaMeta(c || 'image', b)); visible = true; await ctx.sendImage(b, c) },
      sendVideo: async (b, c) => {
        const doc = oversizedDoc({ type: 'video', buf: b, caption: c })
        visible = true
        if (doc) { captured.push(mediaMeta(doc.name, b)); await ctx.sendDocument(doc.buf, doc.name, doc.mime) }
        else { captured.push(mediaMeta(c || 'video', b)); await ctx.sendVideo(b, c) }
      },
      sendAudio: async (b, t2) => {
        const doc = oversizedDoc({ type: 'audio', buf: b, caption: t2 })
        visible = true
        if (doc) { captured.push(mediaMeta(doc.name, b)); await ctx.sendDocument(doc.buf, doc.name, doc.mime) }
        else { captured.push(mediaMeta(t2 || 'audio', b)); await ctx.sendAudio(b) }
      },
      sendDocument: async (b, f) => { captured.push(mediaMeta(f, b)); visible = true; await ctx.sendDocument(b, f) },
      sendSticker: async (b) => { captured.push(mediaMeta('sticker', b)); visible = true; await ctx.sendSticker(b) },
    }
    await cmd.run(sub)
    return {
      text: `[${r.name}]${captured.length ? ' ' + captured.join(' | ') : ' (ok)'}`,
      sent: visible,
      failed: false,
      ...(visible && cmd.name === 'favsticker' ? { keepReply: true } : {}),
    }
  } catch (err) {
    return failed(`[${r.name}] errored: ${(err as Error).message}`)
  }
}
