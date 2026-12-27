import { execFileSync } from 'node:child_process'
import { chmodSync } from 'node:fs'
import { join } from 'node:path'
import { connectToWhatsApp, shutdown, getSock } from './socket.ts'
import { handleMessagesUpsert } from './handlers/messages.ts'
import { handleMessagesUpdate } from './handlers/antidelete.ts'
import { handleGroupParticipantsUpdate } from './handlers/welcome.ts'
import { logger } from './lib/logger.ts'
import { checkForUpdate } from './lib/updater.ts'
import { completeReminder, getDueReminders, rescheduleReminder } from './lib/reminders.ts'
import { startProactiveLoop } from './lib/ai/aiProactive.ts'
import pkg from '../package.json' with { type: 'json' }

// libsignal logs its session lifecycle to console.info/warn on every media send —
// filtered at the console so the fix survives reinstalls
const signalSpam = [
  'Closing session:',
  'Opening session:',
  'Session already closed',
  'Session already open',
  'Closing open session in favor',
  'Removing old closed session:',
  'Migrating session to:',
]
const dropSignal = (...args: unknown[]): boolean => {
  const first = args[0]
  return typeof first === 'string' && signalSpam.some((s) => first.startsWith(s))
}
const info = console.info.bind(console)
const warn = console.warn.bind(console)
console.info = (...args: unknown[]) => { if (!dropSignal(...args)) info(...args) }
console.warn = (...args: unknown[]) => { if (!dropSignal(...args)) warn(...args) }
logger.info('libsignal session spam filter: active')

// boot marker — lets you confirm the running process is actually this build
// (after a fix, the short commit hash must change on restart)
let commit = '?'
try {
  commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()
} catch {
  // git missing — marker still prints, just without a hash
}
logger.info(`Wakaru v${pkg.version} (${commit})`)

// binaries uploaded via a file manager (Pterodactyl etc.) often lose the +x bit — fix once at boot
if (process.platform !== 'win32') {
  for (const name of ['sticker', 'audio']) {
    try {
      chmodSync(join(import.meta.dirname, '..', 'bin', name), 0o755)
    } catch {
      // binary not there yet — fine, the feature just stays disabled
    }
  }
}

// `bin/` is gitignored, so a `git pull` brings new native/*/src while the old
// sidecar keeps running — under pm2/systemd nothing else ever rebuilds it
// (`npm start` does not run). Do it here so every launcher gets a fresh binary;
// async so a multi-minute cargo build never delays the socket.
void (async () => {
  try {
    const { ensureSidecars } = await import('./lib/sidecars.ts')
    ensureSidecars()
  } catch (err) {
    logger.warn('sidecar check failed:', (err as Error).message)
  }
})()

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('unhandledRejection', (err) => {
  logger.error('Unhandled rejection:', err)
})

const MAX_REMINDER_ATTEMPTS = 3
const REMINDER_RETRY_MS = 5 * 60_000

const startReminderLoop = () => {
  let running = false
  setInterval(async () => {
    if (running) return
    running = true
    try {
      const due = getDueReminders()
      if (!due.length) return
      const sock = getSock()
      if (!sock) return
      for (const r of due) {
        try {
          await sock.sendMessage(r.chat, { text: `🔔 Pengingat\n\n${r.text}` })
          completeReminder(r.id)
        } catch (e) {
          const attempts = (r.attempts ?? 0) + 1
          if (attempts >= MAX_REMINDER_ATTEMPTS) {
            logger.warn(`reminder #${r.id}: giving up after ${attempts} attempts`, e)
            completeReminder(r.id)
          } else {
            rescheduleReminder(r.id, Date.now() + REMINDER_RETRY_MS, attempts)
            logger.warn(`reminder #${r.id}: retry ${attempts}/${MAX_REMINDER_ATTEMPTS}`, e)
          }
        }
      }
    } catch (e) {
      logger.warn('reminder: loop error', e)
    } finally {
      running = false
    }
  }, 30_000)
}

connectToWhatsApp(
  handleMessagesUpsert,
  (updates) => {
    void handleMessagesUpdate(updates, getSock()).catch((err) => logger.error('antidelete error:', err))
  },
  (update) => {
    void handleGroupParticipantsUpdate(update as any).catch((err) => logger.error('welcome error:', err))
  },
)
  .then(() => {
    startReminderLoop()
    startProactiveLoop(getSock)
    checkForUpdate()
  })
  .catch((err) => {
    logger.error('Failed to start bot:', err)
    process.exit(1)
  })
