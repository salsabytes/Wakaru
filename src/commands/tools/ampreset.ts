import { existsSync } from 'node:fs'
import { logger } from '../../lib/logger.ts'

const AM_PRESET_URL = 'https://am.zervida.my.id/runtime/preset.html'
const BROWSER_TIMEOUT = 600000

type Pending = {
  preset: string
  totalSlots: number
  hasAudio: boolean
  photos: { index: number; dataUrl: string }[]
  sender: string
  audioDataUrl: string | null
  isRendering: boolean
}

const pendingRenders = new Map<string, Pending>()

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const keyOf = (chat: string, sender: string) => `${chat}:${sender}`

function findChromium(): string | null {
  const paths = [
    process.env.CHROME_PATH,
    process.env.CHROMIUM_PATH,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/snap/bin/chromium',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ].filter(Boolean) as string[]
  for (const p of paths) {
    try { if (existsSync(p)) return p } catch {}
  }
  return null
}

const bufferToDataUrl = (buffer: Buffer, mime = 'image/jpeg') =>
  `data:${mime};base64,${buffer.toString('base64')}`

async function loadPw(): Promise<any> {
  try {
    const mod = 'playwright-core'
    return await import(/* @vite-ignore */ mod)
  } catch {
    throw new Error('playwright-core belum terpasang. Jalankan: npm i playwright-core')
  }
}

class AMPresetRenderer {
  browser: any = null
  page: any = null
  initialized = false

  async init() {
    if (this.initialized && this.page) return
    const executablePath = findChromium()
    if (!executablePath) throw new Error('Chromium tidak ditemukan. Set CHROME_PATH atau install chromium.')
    const { chromium } = await loadPw()
    this.browser = await chromium.launch({
      executablePath,
      headless: true,
      timeout: BROWSER_TIMEOUT,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-features=Translate,BackForwardCache',
        '--use-gl=angle',
        '--use-angle=swiftshader',
        '--enable-webgl',
        '--ignore-gpu-blocklist',
        '--disable-frame-rate-limit',
        '--autoplay-policy=no-user-gesture-required',
      ],
    })
    this.page = await this.browser.newPage({ viewport: { width: 1920, height: 1920 } })
    this.page.setDefaultTimeout(BROWSER_TIMEOUT)
    await this.page.goto(AM_PRESET_URL, { waitUntil: 'domcontentloaded', timeout: BROWSER_TIMEOUT })
    await this.page.waitForFunction(() => typeof (globalThis as any).AM !== 'undefined', null, { timeout: BROWSER_TIMEOUT })
    await this.page.evaluate(() => {
      try { (globalThis as any).AM?.stopDefaultLoad?.() } catch {}
    })
    this.initialized = true
  }

  async loadPreset(preset: string) {
    await this.init()
    const result = await this.page.evaluate(async (p: string) => {
      const AM = (globalThis as any).AM
      if (typeof AM.loadPreset === 'function') return await AM.loadPreset(p)
      if (typeof AM.load === 'function') return await AM.load(p)
      throw new Error('API loadPreset tidak ditemukan.')
    }, preset)
    await sleep(2500)
    return result
  }

  async getPresetInfo(): Promise<{ totalSlots: number; hasAudio: boolean }> {
    await this.init()
    return await this.page.evaluate(() => {
      const AM = (globalThis as any).AM
      let slots: any = []
      try { if (typeof AM.getMediaSlots === 'function') slots = AM.getMediaSlots() } catch {}
      if (!slots?.length) { try { if (typeof AM.getSlots === 'function') slots = AM.getSlots() } catch {} }
      if (!slots?.length && Array.isArray(AM.mediaSlots)) slots = AM.mediaSlots
      const actualSlots = Array.isArray(slots) ? slots : Array.isArray(slots?.slots) ? slots.slots : []
      let hasAudio = false
      try {
        hasAudio = Boolean(AM.audio || AM.audioUrl || AM.bgm || AM.preset?.audio || AM.preset?.bgm || (typeof AM.hasAudio === 'function' && AM.hasAudio()))
      } catch {}
      return { totalSlots: actualSlots.length, hasAudio }
    })
  }

  async applyMedia(index: number, dataUrl: string) {
    await this.init()
    const result = await this.page.evaluate(async ({ index, dataUrl }: any) => {
      const AM = (globalThis as any).AM
      if (typeof AM.setMedia === 'function') { await AM.setMedia(index, dataUrl); return { success: true, method: 'setMedia', index } }
      if (typeof AM.applyMedia === 'function') { await AM.applyMedia(index, dataUrl); return { success: true, method: 'applyMedia', index } }
      throw new Error('API setMedia/applyMedia tidak ditemukan.')
    }, { index, dataUrl })
    await sleep(700)
    if (!result?.success) throw new Error(`Foto slot ${index + 1} gagal diterapkan.`)
    return result
  }

  async setAudio(audioUrl: string) {
    await this.init()
    const result = await this.page.evaluate(async (url: string) => {
      const AM = (globalThis as any).AM
      if (typeof AM.setAudio !== 'function') throw new Error('API setAudio tidak ditemukan.')
      const response = await AM.setAudio(url)
      return { success: true, response }
    }, audioUrl)
    await sleep(1500)
    if (!result?.success) throw new Error('Audio gagal diterapkan.')
    return result
  }

  async renderVideo() {
    await this.init()
    return await this.page.evaluate(async () => {
      const AM = (globalThis as any).AM
      const config = { fps: 60 }
      if (typeof AM.renderVideo === 'function') return await AM.renderVideo(config)
      if (typeof AM.render === 'function') return await AM.render(config)
      throw new Error('API renderVideo tidak ditemukan.')
    })
  }

  async close() {
    try { if (this.page) await this.page.close() } catch {}
    try { if (this.browser) await this.browser.close() } catch {}
    this.page = null
    this.browser = null
    this.initialized = false
  }
}

function extractVideoBuffer(result: any): Buffer {
  if (!result) throw new Error('Renderer tidak mengembalikan video.')
  if (Buffer.isBuffer(result)) return result
  if (result instanceof Uint8Array) return Buffer.from(result)
  if (typeof result === 'string') {
    const value = result.includes(',') ? result.split(',').pop()! : result
    return Buffer.from(value, 'base64')
  }
  if (typeof result === 'object') {
    const data = result.base64 || result.data || result.video || result.buffer || result.output
    if (Buffer.isBuffer(data)) return data
    if (data instanceof Uint8Array) return Buffer.from(data)
    if (typeof data === 'string') {
      const value = data.includes(',') ? data.split(',').pop()! : data
      return Buffer.from(value, 'base64')
    }
    if (Array.isArray(data)) return Buffer.from(data)
  }
  throw new Error('Format hasil render tidak dikenali.')
}

const isImage = (t?: string) => t === 'imageMessage'
const isAudioMsg = (t?: string, mime?: string) =>
  t === 'audioMessage' || (t === 'documentMessage' && !!mime?.startsWith('audio/'))

const help = (p: string) =>
  `*AM PRESET*\n\n` +
  `${p}ampreset render <preset>\n` +
  `${p}ampreset add  (reply foto)\n` +
  `${p}ampreset addaudio  (reply audio/vn)\n` +
  `${p}ampreset status\n` +
  `${p}ampreset confirm\n` +
  `${p}ampreset cancel\n\n` +
  `Cara pakai:\n` +
  `1. ${p}ampreset render nama-preset\n` +
  `2. Reply foto lalu ketik ${p}ampreset add (ulang sampai penuh)\n` +
  `3. (Opsional/wajib) reply audio lalu ${p}ampreset addaudio\n` +
  `4. ${p}ampreset confirm untuk render`

export default {
  name: 'ampreset',
  desc: 'render AM preset (playwright+chromium) dari foto+audio',
  aliases: ['am'],
  cooldown: 10,
  run: async (ctx: CommandContext) => {
    const action = (ctx.args[0] || 'help').toLowerCase()
    const rest = ctx.args.slice(1).join(' ').trim()
    const key = keyOf(ctx.chat, ctx.sender)

    if (action === 'help' || action === 'menu') return ctx.reply(help(ctx.prefix))

    if (action === 'cancel') {
      if (!pendingRenders.has(key)) return ctx.reply('Tidak ada sesi AM Preset aktif.')
      pendingRenders.delete(key)
      return ctx.reply('Sesi AM Preset dibatalkan.')
    }

    if (action === 'status') {
      const s = pendingRenders.get(key)
      if (!s) return ctx.reply('Tidak ada sesi AM Preset aktif.')
      return ctx.reply(`Preset: *${s.preset}*\nFoto: ${s.photos.length}/${s.totalSlots}\nAudio: ${s.audioDataUrl ? 'custom' : s.hasAudio ? 'bawaan preset' : 'belum ada (wajib)'}\nRendering: ${s.isRendering ? 'ya' : 'tidak'}`)
    }

    if (action === 'render') {
      const preset = rest
      if (!preset) return ctx.reply(`Contoh: ${ctx.prefix}ampreset render nama-preset`)
      if (pendingRenders.has(key)) return ctx.reply('Masih ada sesi aktif. Ketik .ampreset cancel dulu.')

      const renderer = new AMPresetRenderer()
      try {
        await ctx.reply(`Mengecek AM Preset...\nPreset: *${preset}*`)
        await renderer.loadPreset(preset)
        await sleep(2000)
        const info = await renderer.getPresetInfo()
        await renderer.close()
        if (!info.totalSlots) return ctx.reply(`Tidak ada photo slot terdeteksi.\nPreset: *${preset}*`)

        pendingRenders.set(key, {
          preset,
          totalSlots: info.totalSlots,
          hasAudio: info.hasAudio,
          photos: [],
          sender: ctx.sender,
          audioDataUrl: null,
          isRendering: false,
        })

        return ctx.reply(
          `*SESI PRESET DIBUKA*\n\nPreset: *${preset}*\nSlot foto: *${info.totalSlots}*\nAudio bawaan: ${info.hasAudio ? 'ada' : 'tidak ada'}\n\n` +
          `Reply foto lalu ketik ${ctx.prefix}ampreset add (ulang sampai penuh).\n` +
          `${info.hasAudio ? 'Audio bawaan ada (opsional ganti dengan addaudio).' : 'Wajib reply audio lalu ' + ctx.prefix + 'ampreset addaudio.'}\n` +
          `Lalu ${ctx.prefix}ampreset confirm untuk render.`,
        )
      } catch (e) {
        await renderer.close().catch(() => {})
        pendingRenders.delete(key)
        logger.error('[ampreset init]', e)
        return ctx.reply(`AM Preset error: ${(e as Error).message || e}`)
      }
    }

    if (action === 'add') {
      const s = pendingRenders.get(key)
      if (!s) return ctx.reply(`Belum ada sesi. Mulai dengan ${ctx.prefix}ampreset render <preset>`)
      if (s.isRendering) return ctx.reply('Render sedang berjalan.')
      const q = ctx.quoted
      const selfIsImg = isImage(ctx.mtype)
      const qIsImg = isImage(q?.mtype)
      const selfIsAudio = isAudioMsg(ctx.mtype, ctx.mimetype)
      const qIsAudio = isAudioMsg(q?.mtype, q?.mimetype)

      if (selfIsAudio || qIsAudio) {
        try {
          const dl = selfIsAudio ? ctx.download : q!.download
          const mime = (selfIsAudio ? ctx.mimetype : q?.mimetype) || 'audio/mpeg'
          const buf = await dl()
          if (!buf?.length) return ctx.reply('Audio kosong.')
          s.audioDataUrl = bufferToDataUrl(buf, mime)
          let reply = `Audio ditambahkan. (${(buf.length / 1024 / 1024).toFixed(2)} MB)`
          reply += s.photos.length === s.totalSlots ? `\nSemua bahan lengkap. Ketik ${ctx.prefix}ampreset confirm.` : `\nFoto: ${s.photos.length}/${s.totalSlots}`
          return ctx.reply(reply)
        } catch (e) {
          return ctx.reply(`Gagal tambah audio: ${(e as Error).message}`)
        }
      }

      if (!selfIsImg && !qIsImg) return ctx.reply('Reply sebuah foto lalu ketik .ampreset add')
      if (s.photos.length >= s.totalSlots) return ctx.reply(`Slot foto sudah penuh (${s.totalSlots}/${s.totalSlots}). Ketik ${ctx.prefix}ampreset confirm.`)
      try {
        const dl = selfIsImg ? ctx.download : q!.download
        const mime = (selfIsImg ? ctx.mimetype : q?.mimetype) || 'image/jpeg'
        const buf = await dl()
        if (!buf?.length) return ctx.reply('Foto kosong.')
        const index = s.photos.length
        s.photos.push({ index, dataUrl: bufferToDataUrl(buf, mime) })
        const remaining = s.totalSlots - s.photos.length
        let reply = `Foto ${index + 1}/${s.totalSlots} ditambahkan.`
        if (remaining > 0) reply += `\nSisa: ${remaining} foto lagi.`
        else {
          reply += '\nSemua slot foto penuh.'
          if (!s.hasAudio && !s.audioDataUrl) reply += `\nPreset butuh audio custom. Reply audio lalu ${ctx.prefix}ampreset addaudio.`
          else reply += `\nKetik ${ctx.prefix}ampreset confirm untuk render.`
        }
        return ctx.reply(reply)
      } catch (e) {
        return ctx.reply(`Gagal tambah foto: ${(e as Error).message}`)
      }
    }

    if (action === 'addaudio') {
      const s = pendingRenders.get(key)
      if (!s) return ctx.reply(`Belum ada sesi. Mulai dengan ${ctx.prefix}ampreset render <preset>`)
      if (s.isRendering) return ctx.reply('Render sedang berjalan.')
      const q = ctx.quoted
      const selfIsAudio = isAudioMsg(ctx.mtype, ctx.mimetype)
      const qIsAudio = isAudioMsg(q?.mtype, q?.mimetype)
      if (!selfIsAudio && !qIsAudio) return ctx.reply('Reply audio/VN lalu ketik .ampreset addaudio')
      try {
        const dl = selfIsAudio ? ctx.download : q!.download
        const mime = (selfIsAudio ? ctx.mimetype : q?.mimetype) || 'audio/mpeg'
        const buf = await dl()
        if (!buf?.length) return ctx.reply('Audio kosong.')
        s.audioDataUrl = bufferToDataUrl(buf, mime)
        let reply = `Audio ditambahkan. (${(buf.length / 1024 / 1024).toFixed(2)} MB)`
        reply += s.photos.length === s.totalSlots ? `\nSemua bahan lengkap. Ketik ${ctx.prefix}ampreset confirm.` : `\nFoto: ${s.photos.length}/${s.totalSlots}`
        return ctx.reply(reply)
      } catch (e) {
        return ctx.reply(`Gagal tambah audio: ${(e as Error).message}`)
      }
    }

    if (action === 'confirm') {
      const s = pendingRenders.get(key)
      if (!s) return ctx.reply(`Tidak ada sesi. Mulai dengan ${ctx.prefix}ampreset render <preset>`)
      if (s.isRendering) return ctx.reply('Render sedang berjalan.')
      if (s.photos.length !== s.totalSlots) {
        return ctx.reply(`Slot foto belum lengkap: ${s.photos.length}/${s.totalSlots}`)
      }
      if (!s.hasAudio && !s.audioDataUrl) {
        return ctx.reply('Preset ini butuh audio custom. Reply audio lalu .ampreset addaudio')
      }

      s.isRendering = true
      const renderer = new AMPresetRenderer()
      try {
        await ctx.reply(`Mempersiapkan render (60 FPS)\nPreset: *${s.preset}*\nFoto: ${s.photos.length}/${s.totalSlots}\nAudio: ${s.audioDataUrl ? 'custom' : 'bawaan preset'}\n\nProses ini bisa lama di VPS.`)
        await renderer.loadPreset(s.preset)
        await sleep(2000)
        const info = await renderer.getPresetInfo()
        if (info.totalSlots !== s.totalSlots) {
          throw new Error(`Jumlah slot berubah (${s.totalSlots} -> ${info.totalSlots}).`)
        }
        for (let i = 0; i < s.totalSlots; i++) {
          const photo = s.photos[i]
          if (!photo) throw new Error(`Foto slot ${i + 1} tidak ditemukan.`)
          await renderer.applyMedia(photo.index, photo.dataUrl)
          await sleep(1000)
        }
        if (s.audioDataUrl) {
          await renderer.setAudio(s.audioDataUrl)
          await sleep(1000)
        }
        await sleep(2000)
        const result = await renderer.renderVideo()
        const video = extractVideoBuffer(result)
        if (!video?.length) throw new Error('Video hasil render kosong.')
        await ctx.sendVideo(video, `AM Preset selesai\nPreset: ${s.preset}\nFoto: ${s.totalSlots}\nAudio: ${s.audioDataUrl ? 'custom' : 'bawaan'}`)
        await renderer.close()
        pendingRenders.delete(key)
      } catch (e) {
        logger.error('[ampreset render]', e)
        await renderer.close().catch(() => {})
        pendingRenders.delete(key)
        await ctx.reply(`Render gagal: ${(e as Error).message || e}`)
      }
      return
    }

    return ctx.reply(help(ctx.prefix))
  },
} satisfies Command
