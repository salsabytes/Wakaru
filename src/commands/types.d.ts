import type { WASocket } from 'baileys'
import type { MediaMeta } from '../lib/wa/serialize.ts'
import type { ListContent, LegacyListContent } from '../lib/wa/buttons.ts'

declare global {
  interface Command {
    name: string
    desc?: string
    aliases?: string[]
    ownerOnly?: boolean
    groupOnly?: boolean
    adminOnly?: boolean
    botAdmin?: boolean
    cooldown?: number // per-user cooldown in seconds (heavy commands)

    run: (ctx: CommandContext) => Promise<void> | void
  }

  interface CommandContext {
    sock: WASocket
    prefix: string
    args: string[]
    text: string
    chat: string
    sender: string
    pushName?: string
    isGroup: boolean
    isAdmin: boolean
    isBotAdmin: boolean
    isOwner: boolean
    mtype: string
    mimetype?: string
    fileName?: string
    mentionedJid: string[]
    download: () => Promise<Buffer>

    button?: { id: string; text: string }
    quoted?: MediaMeta
    reply: (text: string) => Promise<void>
    react: (emoji: string) => Promise<void>
    fromMe: boolean
    sendSticker: (buffer: Buffer) => Promise<void>
    sendImage: (buffer: Buffer, caption?: string) => Promise<void>
    sendVideo: (buffer: Buffer, caption?: string) => Promise<void>
    sendGif: (buffer: Buffer, caption?: string) => Promise<void>
    sendAudio: (buffer: Buffer, title?: string) => Promise<void>
    sendDocument: (buffer: Buffer, fileName: string, mimetype?: string) => Promise<void>

    sendButtons: (buttons: { id?: string; text: string; url?: string }[], text: string, footer?: string) => Promise<void>

    sendList: (o: ListContent) => Promise<void>
    sendLegacyList: (o: LegacyListContent) => Promise<void>
  }
}

export {}
