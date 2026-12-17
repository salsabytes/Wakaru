import { execFile, spawn } from 'node:child_process'
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)

export const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..')

const READ_MAX = 24_000
const GREP_MAX = 8_000
const OUT_MAX = 12_000
const WRITE_MAX = 200_000
const MAX_FILES_WRITTEN = 16
const GREP_FILES_MAX = 3000
const GREP_MATCH_MAX = 120
const LIST_MAX = 400

// Never readable: secrets, runtime state, and build outputs.
const DENY_READ_DIRS = ['.git', 'sessions', 'data', 'bin', 'native/sticker/target', 'native/audio/target']
const DENY_READ_FILES = new Set(['config.json'])

// Never writable: everything above, plus node_modules and lockfile.
// Reading node_modules is still allowed for API research.
const DENY_WRITE_DIRS = ['.git', 'node_modules', 'sessions', 'data', 'bin', 'native/sticker/target', 'native/audio/target']
const DENY_WRITE_FILES = new Set(['config.json', 'package-lock.json'])

const clean = (p: string): string => p.replace(/\\/g, '/')

const isDeniedRead = (rel: string): boolean => {
  const r = clean(rel)
  const base = r.split('/').pop() ?? ''
  if (base === '.env' || base.startsWith('.env.')) return true
  if (DENY_READ_FILES.has(r) || DENY_READ_FILES.has(base)) return true
  return DENY_READ_DIRS.some((d) => r === d || r.startsWith(d + '/'))
}

const isDeniedWrite = (rel: string): boolean => {
  const r = clean(rel)
  const base = r.split('/').pop() ?? ''
  if (base === '.env' || base.startsWith('.env.')) return true
  if (DENY_WRITE_FILES.has(r) || DENY_WRITE_FILES.has(base)) return true
  return DENY_WRITE_DIRS.some((d) => r === d || r.startsWith(d + '/'))
}

const WRITE_DIRS = ['src/', 'test/']
const WRITE_FILES = new Set(['README.md', 'README.id.md', 'README.ja.md', 'AGENTS.md', 'CONTRIBUTING.md', 'flowchart.md'])
const canWritePath = (rel: string): boolean => (WRITE_DIRS.some((d) => rel.startsWith(d)) || WRITE_FILES.has(rel)) && !isDeniedWrite(rel)

const TEXT_EXT = new Set(['.ts', '.js', '.mjs', '.cjs', '.json', '.md', '.yml', '.yaml', '.sh', '.rs', '.toml', '.html', '.css', '.txt'])

const SH_TIMEOUT = 60_000
const SH_DENY = [
  /\b(?:sudo|doas)\b/i,
  /\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r|remove-item[^|;]*\s-(?:recurse|r)[^|;]*\s-(?:force|fo)\b/i,
  /\b(?:mkfs|fdisk|shutdown|reboot|halt|poweroff)\b/i,
  /\bformat\s+[a-z]:/i,
  /\bdel\s+\/[sfq]/i,
  /\b(?:npm|pnpm|yarn)\s+(?:install|add|i)\b/i,
  /\b(?:pip|pip3|apt|apt-get|pkg|brew|choco|winget)\s+install\b/i,
  /\bgit\s+(?:push|reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--|restore\s+\.)/i,
  /config\.json|\.env|sessions\/|(?:^|[\s'"=])data\//i,
  /\/etc\/|\/root\/|\\Windows\\|(?:^|[\s'"=])~\/|\$HOME/i,
  /\b(?:curl|wget)\b[^|]*\|\s*(?:sh|bash)\b/i,
]

const clip = (s: string, max = OUT_MAX): string =>
  s.length > max ? s.slice(0, max) + `\n[... ${s.length - max} chars trimmed]` : s

const relOf = (root: string, abs: string): string => clean(relative(root, abs))

export class AgentPathError extends Error {}

const normalizeRel = (root: string, input: string, mode: 'read' | 'write' = 'read'): string => {
  let raw = String(input ?? '').trim().replace(/^["'`]+|["'`]+$/g, '')
  if (!raw) throw new AgentPathError('empty path')
  // Normalize Windows separators so path checks stay stable across OSes.
  raw = raw.replace(/\\/g, '/').replace(/^\.\/+/, '')
  // Accept absolute paths only when they resolve inside the repo root.
  const abs = isAbsolute(raw) || /^[a-zA-Z]:/.test(raw) ? resolve(raw) : resolve(root, raw)
  const rel = relOf(root, abs)
  if (!rel || rel === '.') return ''
  if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) throw new AgentPathError('path escapes the repo')
  const denied = mode === 'write' ? isDeniedWrite(rel) : isDeniedRead(rel)
  if (denied) throw new AgentPathError(`blocked path: ${rel}`)
  return rel
}

export const resolveRepoRel = (root: string, input: string): string => normalizeRel(root, input)
export const isDeniedPath = (rel: string): boolean => isDeniedRead(rel)

const assertInside = async (root: string, abs: string, mode: 'read' | 'write' = 'read'): Promise<void> => {
  const real = await realpath(abs).catch(() => null)
  const rel = real ? relOf(root, real) : relOf(root, abs)
  if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) throw new AgentPathError('path escapes the repo')
  const denied = mode === 'write' ? isDeniedWrite(rel) : isDeniedRead(rel)
  if (denied) throw new AgentPathError(`blocked path: ${rel}`)
}

const runCmdLive = (
  cwd: string,
  file: string,
  args: string[],
  timeout: number,
  onData: (chunk: string) => void,
): Promise<{ ok: boolean; text: string }> =>
  new Promise((resolvePromise) => {
    const child = spawn(file, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const cap = 4 * 1024 * 1024
    let out = ''
    let done = false
    const timer = setTimeout(() => finish(false, `timeout after ${timeout}ms`, true), timeout)
    function finish(ok: boolean, text: string, kill = false): void {
      if (done) return
      done = true
      clearTimeout(timer)
      if (kill) child.kill()
      resolvePromise({ ok, text: clip(text.trim() || 'ok') })
    }
    const append = (buf: Buffer): void => {
      const s = buf.toString()
      out = (out + s).length > cap ? (out + s).slice(-cap) : out + s
      try {
        onData(s)
      } catch {}
    }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    child.on('error', (e) => finish(false, e.message || 'failed'))
    child.on('close', (code) => finish(code === 0, out || (code === 0 ? 'ok' : `exit ${code}`)))
  })

const runCmd = async (
  cwd: string,
  file: string,
  args: string[],
  timeout: number,
  onData?: (chunk: string) => void,
): Promise<{ ok: boolean; text: string }> => {
  if (onData) return runCmdLive(cwd, file, args, timeout, onData)
  try {
    const { stdout, stderr } = await exec(file, args, { cwd, timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 })
    const text = `${stdout}${stderr}`.trim()
    return { ok: true, text: clip(text || 'ok') }
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string }
    const text = `${e.stdout ?? ''}${e.stderr ?? ''}`.trim() || e.message || 'failed'
    return { ok: false, text: clip(text) }
  }
}

export interface FileTools {
  root: string
  list(rel?: string, recursive?: boolean): Promise<string>
  read(rel: string, range?: { start?: number; end?: number }): Promise<string>
  exists(rel: string): Promise<boolean>
  grep(pattern: string): Promise<string>
  write(rel: string, content: string): Promise<string>
  edit(rel: string, search: string, replace: string): Promise<string>
  remove(rel: string): Promise<string>
  gitStatus(): Promise<string>
  typecheck(onData?: (chunk: string) => void): Promise<{ ok: boolean; text: string }>
  test(pattern?: string, onData?: (chunk: string) => void): Promise<{ ok: boolean; text: string }>
  sh(command: string, onData?: (chunk: string) => void): Promise<{ ok: boolean; text: string }>
  written(): string[]
  rollback(): Promise<string[]>
  dispose(): Promise<void>
}

// --- robust edit engine (SEARCH/REPLACE) -------------------------------------
// Agents routinely emit LF while the file on disk is CRLF (Windows), or copy a
// block with slightly different indentation. Exact indexOf then never matches,
// @typecheck keeps returning the same error, and the model loops forever. Like
// Aider/Cursor, match in a cascade: exact -> ignore trailing space -> ignore
// indentation. Line endings and indentation are never a reason to fail an edit.

const editKeys: Array<{ name: string; key: (line: string) => string }> = [
  { name: 'trailing whitespace', key: (l) => l.replace(/\s+$/, '') },
  { name: 'leading indentation and whitespace', key: (l) => l.trim() },
]

// Locate `needle` as a contiguous run of lines in `hay`. Returns the start index,
// -1 when absent, -2 when it appears more than once (ambiguous).
const locateBlock = (hay: string[], needle: string[], key: (line: string) => string): number => {
  if (!needle.length) return -1
  const n = needle.map(key)
  const h = hay.map(key)
  let found = -1
  for (let i = 0; i + n.length <= h.length; i++) {
    let ok = true
    for (let j = 0; j < n.length; j++) {
      if (h[i + j] !== n[j]) { ok = false; break }
    }
    if (!ok) continue
    if (found !== -1) return -2
    found = i
  }
  return found
}

// Show the file lines around the first meaningful token of the search so the model
// can copy the real text instead of retrying blind.
const nearestLines = (hay: string[], needle: string[]): string => {
  const token = (needle.find((l) => l.trim()) ?? '').trim().split(/\s+/).find((w) => w.length >= 3) ?? ''
  if (!token) return ''
  const hits: string[] = []
  for (let i = 0; i < hay.length && hits.length < 5; i++) {
    if (hay[i].includes(token)) hits.push(`  ${i + 1}: ${hay[i].trim().slice(0, 160)}`)
  }
  return hits.length ? `\nNearest real lines (copy these exactly):\n${hits.join('\n')}` : ''
}

export const createFileTools = async (repoRoot = REPO_ROOT): Promise<FileTools> => {
  const root = await realpath(repoRoot).catch(() => resolve(repoRoot))
  const backupDir = await mkdtemp(join(tmpdir(), 'wakaru-agent-'))
  const backups = new Map<string, string | null>()
  const readCache = new Map<string, string>()

  const absOf = (rel: string): string => (rel ? join(root, rel) : root)

  const backupIfNeeded = async (safe: string): Promise<void> => {
    if (backups.has(safe)) return
    if (backups.size >= MAX_FILES_WRITTEN) throw new AgentPathError(`file limit reached (${MAX_FILES_WRITTEN} files)`)
    const abs = absOf(safe)
    const exists = await stat(abs).then((s) => s.isFile()).catch(() => false)
    if (exists) {
      const copy = join(backupDir, safe.replace(/[\\/]/g, '__'))
      await cp(abs, copy)
      backups.set(safe, copy)
    } else {
      backups.set(safe, null)
    }
  }

  const list = async (rel = '', recursive = false): Promise<string> => {
    const safe = String(rel ?? '').trim() ? normalizeRel(root, rel, 'read') : ''
    const abs = absOf(safe)
    await assertInside(root, abs, 'read')
    const rows: string[] = []
    const insideNodeModules = safe === 'node_modules' || safe.startsWith('node_modules/')
    const visible = (dir: string, name: string): boolean => {
      if (name.startsWith('.')) return false
      const rel = relOf(root, join(dir, name))
      if (isDeniedRead(rel)) return false
      // Hide node_modules from top-level listings; allow it when listing inside node_modules.
      if (!insideNodeModules && (rel === 'node_modules' || rel.startsWith('node_modules/'))) return false
      return true
    }
    const one = async (dir: string): Promise<string[]> =>
      (await readdir(dir, { withFileTypes: true }))
        .filter((e) => visible(dir, e.name))
        .sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1))
        .map((e) => `${e.isDirectory() ? 'd' : 'f'} ${relOf(root, join(dir, e.name))}`)
    if (!recursive) {
      rows.push(...(await one(abs)).slice(0, 200))
    } else {
      const walk = async (dir: string): Promise<void> => {
        for (const row of await one(dir)) {
          if (rows.length >= LIST_MAX) return
          rows.push(row)
          if (row.startsWith('d ')) await walk(join(root, row.slice(2)))
        }
      }
      await walk(abs)
      if (rows.length >= LIST_MAX) rows.push(`[... stopped at ${LIST_MAX} entries, list a subfolder]`)
    }
    return rows.length ? rows.join('\n') : '(empty)'
  }

  const read = async (rel: string, range?: { start?: number; end?: number }): Promise<string> => {
    const safe = normalizeRel(root, rel, 'read')
    if (!safe) throw new AgentPathError('empty path')
    let text = readCache.get(safe)
    if (text === undefined) {
      const abs = absOf(safe)
      await assertInside(root, abs, 'read')
      const st = await stat(abs)
      if (!st.isFile()) throw new AgentPathError(`not a file: ${safe}`)
      if (st.size > 2_000_000) throw new AgentPathError(`file too large: ${safe} (${st.size} bytes)`)
      const buf = await readFile(abs)
      if (buf.subarray(0, 8000).includes(0)) throw new AgentPathError(`binary file: ${safe}`)
      text = buf.toString('utf8')
      readCache.set(safe, text)
    }
    const lines = text.replace(/\r\n/g, '\n').split('\n')
    const total = lines.length
    // Explicit line range: return exactly those lines so a big file can be read in
    // full without guessing. start/end are 1-indexed, inclusive, and clamped.
    if (range) {
      const start = Math.max(1, Math.min(Math.floor(range.start ?? 1), total))
      const end = Math.max(start, Math.min(Math.floor(range.end ?? total), total))
      return `[lines ${start}-${end} of ${total} in ${safe}]\n${lines.slice(start - 1, end).join('\n')}`
    }
    const clean = lines.join('\n')
    if (clean.length <= READ_MAX) return clean
    // Too big for one reply: show the head and tell the model exactly how to continue
    // (this used to dead-end in "grep the exact lines", which the model never did).
    const shown = clean.slice(0, READ_MAX)
    const shownLines = shown.split('\n').length
    const next = Math.min(shownLines + 400, total)
    return `${shown}\n[... TRUNCATED: showing lines 1-${shownLines} of ${total}. Continue with @read ${safe} ${shownLines + 1}-${next} for the rest; repeat until done.]`
  }

  const exists = async (rel: string): Promise<boolean> => {
    let safe: string
    try { safe = normalizeRel(root, rel, 'read') } catch { return false }
    if (!safe) return false
    const st = await stat(absOf(safe)).catch(() => null)
    return !!st?.isFile()
  }

  const grep = async (pattern: string): Promise<string> => {
    const src = String(pattern ?? '').trim()
    if (!src) throw new AgentPathError('empty grep pattern')
    if (src.length > 200) throw new AgentPathError('grep pattern too long')
    let re: RegExp
    try { re = new RegExp(src) } catch { throw new AgentPathError('invalid regex') }
    const out: string[] = []
    let scanned = 0
    const walk = async (dir: string): Promise<void> => {
      if (out.length >= GREP_MATCH_MAX || scanned >= GREP_FILES_MAX) return
      const ents = await readdir(dir, { withFileTypes: true }).catch(() => [])
      for (const e of ents) {
        if (out.length >= GREP_MATCH_MAX || scanned >= GREP_FILES_MAX) return
        const abs = join(dir, e.name)
        const rel = relOf(root, abs)
        if (e.name.startsWith('.') || isDeniedRead(rel)) continue
        if (e.isDirectory()) { await walk(abs); continue }
        if (!e.isFile() || !TEXT_EXT.has(extname(e.name).toLowerCase())) continue
        const st = await stat(abs).catch(() => null)
        if (!st || st.size > 300_000) continue
        scanned++
        const text = await readFile(abs, 'utf8').catch(() => '')
        const lines = text.split(/\r?\n/)
        for (let i = 0; i < lines.length && out.length < GREP_MATCH_MAX; i++) {
          if (re.test(lines[i])) out.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`)
        }
      }
    }
    await walk(root)
    return clip(out.length ? out.join('\n') : 'no matches', GREP_MAX)
  }

  const write = async (rel: string, content: string): Promise<string> => {
    const safe = normalizeRel(root, rel, 'write')
    if (!safe) throw new AgentPathError('empty path')
    if (!canWritePath(safe)) throw new AgentPathError(`write not allowed: ${safe} (only src/, test/, docs)`)
    if (typeof content !== 'string') throw new AgentPathError('missing content')
    if (!content.trim()) throw new AgentPathError(`refusing to write an empty file: ${safe} (use @rm to delete)`)
    const bytes = Buffer.byteLength(content)
    if (bytes > WRITE_MAX) throw new AgentPathError(`content too large: ${bytes} bytes`)
    await backupIfNeeded(safe)
    const abs = absOf(safe)
    await assertInside(root, abs, 'write')
    await backupIfNeeded(safe)
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, content, 'utf8')
    readCache.delete(safe)
    return `wrote ${safe} (${bytes} bytes)`
  }

  const edit = async (rel: string, search: string, replace: string): Promise<string> => {
    const safe = normalizeRel(root, rel, 'write')
    if (!safe) throw new AgentPathError('empty path')
    if (!canWritePath(safe)) throw new AgentPathError(`write not allowed: ${safe} (only src/, test/, docs)`)
    if (!search) throw new AgentPathError('missing search text')
    const abs = absOf(safe)
    await assertInside(root, abs, 'write')
    const st = await stat(abs).catch(() => null)
    if (!st || !st.isFile()) throw new AgentPathError(`not found: ${safe}`)
    const raw = await readFile(abs, 'utf8')
    // Keep the file's own line endings, but match in LF space so CRLF/LF never
    // causes a false "SEARCH block not found".
    const nl = raw.includes('\r\n') ? '\r\n' : '\n'
    const norm = raw.replace(/\r\n/g, '\n')
    const nsearch = search.replace(/\r\n/g, '\n')
    const nreplace = replace.replace(/\r\n/g, '\n')
    let nextNorm: string
    let how = 'exact'
    const firstAt = norm.indexOf(nsearch)
    if (firstAt !== -1) {
      if (norm.indexOf(nsearch, firstAt + nsearch.length) !== -1) {
        throw new AgentPathError('SEARCH block matches more than one place - include more surrounding context')
      }
      nextNorm = norm.slice(0, firstAt) + nreplace + norm.slice(firstAt + nsearch.length)
    } else {
      const hay = norm.split('\n')
      const needle = nsearch.split('\n')
      let at = -1
      for (const strat of editKeys) {
        const found = locateBlock(hay, needle, strat.key)
        if (found === -2) throw new AgentPathError(`SEARCH block matches more than one place (${strat.name}) - include more surrounding context`)
        if (found >= 0) { at = found; how = strat.name; break }
      }
      if (at < 0) {
        throw new AgentPathError(
          'SEARCH block not found (tried exact, ignoring line endings, trailing spaces and indentation). ' +
          'Re-@read the exact lines and copy them verbatim, or rewrite the whole file with @write.' +
          nearestLines(hay, needle),
        )
      }
      const replLines = nreplace.length ? nreplace.split('\n') : []
      nextNorm = [...hay.slice(0, at), ...replLines, ...hay.slice(at + needle.length)].join('\n')
    }
    const next = nl === '\n' ? nextNorm : nextNorm.split('\n').join(nl)
    if (!next.trim()) throw new AgentPathError(`edit would empty file: ${safe} (use @rm to delete)`)
    const bytes = Buffer.byteLength(next)
    if (bytes > WRITE_MAX) throw new AgentPathError(`result too large: ${bytes} bytes (max ${WRITE_MAX})`)
    await backupIfNeeded(safe)
    await writeFile(abs, next, 'utf8')
    readCache.delete(safe)
    return `edited ${safe} (${bytes} bytes)${how === 'exact' ? '' : ` [matched ignoring ${how}]`}`
  }

  const remove = async (rel: string): Promise<string> => {
    const safe = normalizeRel(root, rel, 'write')
    if (!safe) throw new AgentPathError('empty path')
    if (!canWritePath(safe)) throw new AgentPathError(`delete not allowed: ${safe} (only src/, test/, docs)`)
    const abs = absOf(safe)
    await assertInside(root, abs, 'write')
    const st = await stat(abs).catch(() => null)
    if (!st) throw new AgentPathError(`not found: ${safe}`)
    if (!st.isFile()) throw new AgentPathError(`not a file: ${safe} (delete files only)`)
    await backupIfNeeded(safe)
    await rm(abs, { force: true })
    readCache.delete(safe)
    return `deleted ${safe}`
  }

  const gitStatus = async (): Promise<string> => {
    const status = await runCmd(root, 'git', ['status', '--short', '--branch'], 15_000)
    const diff = await runCmd(root, 'git', ['diff', '--stat'], 15_000)
    return clip([status.text, diff.text].filter(Boolean).join('\n'), 4000)
  }

  const typecheck = async (onData?: (chunk: string) => void): Promise<{ ok: boolean; text: string }> => {
    const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc')
    const exists = await stat(tsc).catch(() => null)
    if (!exists) return { ok: false, text: 'typescript is not installed (run npm install)' }
    return runCmd(root, process.execPath, [tsc, '--noEmit'], 120_000, onData)
  }

  const test = async (pattern?: string, onData?: (chunk: string) => void): Promise<{ ok: boolean; text: string }> => {
    const target = String(pattern ?? '').trim() || 'test/**/*.test.ts'
    return runCmd(root, process.execPath, ['--test', target], 180_000, onData)
  }

  const sh = async (command: string, onData?: (chunk: string) => void): Promise<{ ok: boolean; text: string }> => {
    const line = String(command ?? '').trim()
    if (!line) throw new AgentPathError('empty command')
    if (line.length > 2000) throw new AgentPathError('command too long (max 2000 chars)')
    const hit = SH_DENY.find((re) => re.test(line))
    if (hit) throw new AgentPathError(`command blocked for safety: ${line.slice(0, 120)}`)
    const win = process.platform === 'win32'
    return win
      ? runCmd(root, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', line], SH_TIMEOUT, onData)
      : runCmd(root, '/bin/sh', ['-lc', line], SH_TIMEOUT, onData)
  }

  const written = (): string[] => [...backups.keys()]

  const rollback = async (): Promise<string[]> => {
    const restored: string[] = []
    for (const [rel, copy] of backups) {
      const abs = absOf(rel)
      if (copy) await cp(copy, abs).catch(() => {})
      else await rm(abs, { force: true }).catch(() => {})
      restored.push(rel)
    }
    backups.clear()
    readCache.clear()
    return restored
  }

  const dispose = async (): Promise<void> => {
    await rm(backupDir, { recursive: true, force: true }).catch(() => {})
  }

  return { root, list, read, exists, grep, write, edit, remove, gitStatus, typecheck, test, sh, written, rollback, dispose }
}

export const AGENT_RULES = `REPO/WORKSPACE TOOLS - enabled for this session (owner). This is the real Wakaru repo.
How it works: you emit raw marker lines; the bot executes them and sends real output back. You are not calling an API yourself. Never say access is unavailable. Emit bare marker lines (never wrap in backticks/bullets, never tell the user to type them).

LOOP - follow exactly, every turn:
1) THINK: keep a short running summary in your head (GOAL / DONE so far / NEXT). Never lose the original goal.
2) ACT: emit the tool lines for NEXT (batch only independent read-only tools).
3) OBSERVE: read the REAL output the bot returned. Never assume or invent a result you did not see.
4) REPEAT 2-3 until the task is genuinely complete.
5) VERIFY: @typecheck (and @test when behaviour changed). If FAILED, go back to ACT and fix.
6) DONE: only now emit @done <what changed>. Never @done while a change is pending or verification is failing.
- A read/list/grep/search is NEVER the end of the task. If you emitted only read-only tools and have no more tool lines, you are NOT done - emit the next tool now.
- No output means it did not happen. If a tool errored, read the error and retry with the fix.
- Don't narrate. Tool lines and code only.

Tools - one per line, at start of line, no markdown around them:
@read <path>       read a text file (big file? add a line range: @read <path> 263-392)
@ls <path>         list one directory (empty = repo root)
@ls -r <path>      list a whole subtree in ONE call
@grep <regex>      search text files
@status            git status + diff stat (repo state)
@search <query>    web search (search first when facts may be outdated; cite URLs you use)
@fetch <url>       fetch a web page/docs as text
@edit <path>       surgical edit: next fenced block must contain <<<<<<< SEARCH / exact old text / ======= / new text / >>>>>>> REPLACE. CRLF/LF and indentation differences are tolerated. If it reports "SEARCH block not found", re-@read the exact lines and copy them, or @write the whole file.
@write <path>      next fenced block is the FULL new file content
@rm <path>         delete one file (removing a feature/command means deleting its file - never rewrite it to export {} or an empty stub)
@send <path>       send a file/folder (zipped) into this chat
@typecheck         run tsc --noEmit (real errors)
@test [pattern]    run node:test (default: all)
@sh <command>      real terminal in the repo root (60s timeout, dangerous commands blocked)
@done <summary>    finish; summary is sent to the user
@ask <question>    ask the user to choose (buttons/list). Next fenced JSON block: {"options":[{"id":"a","label":"...","value":"text sent back as the next message"}]}. Max 5 options. Use when you truly need a decision/confirmation; otherwise act.

Rules:
- No narration/status/preamble. Never say "siap/aku akan/lanjutkan/belum menerima output". If you need info, emit @read/@grep/@ls/@search/@fetch now in the same reply. When finished, emit @done. No filler text.
- Plan briefly if needed, then ACT. You may emit several independent read-only tools in one reply (@read/@ls/@grep/@status/@search/@fetch) to work faster.
- Research before you act or claim (especially for APIs/bugs/features): (1) @read/@grep local working code first (src/lib/wa/, relevant src/commands/, docs/). (2) @read node_modules types/lib to learn API shape (reference only). (3) @search the web for current status/issues/behavior, then @fetch the best sources. Repeat search/fetch until you have enough evidence.
- Evidence rule: never conclude from types alone (a type existing does NOT mean the feature works at runtime). Confirm with working repo code + web/docs/issues. If you have not checked, do not claim "works/correct/benar" - research first and name what you checked (files/URLs).
- Verify with real output (no guessing): reproduce first, then fix, then run and read the actual output. Use @typecheck for TS errors. Run targeted tests only (@test test/<relevant>.test.ts or a pattern), never the whole suite blindly. For quick logic checks use @sh node -e / a small repro script and confirm real input->output. For WA/Baileys runtime behavior, confirm against working local code + web docs/issues; if it needs a live bot/device, say "needs live test" instead of claiming it works.
- Read before you write/edit. Prefer @edit for small targeted changes; @write for new files or large rewrites. Keep edits small, match existing style (ESM .ts imports, no semicolons, no comments unless asked).
  - Writable/deletable: src/, test/, docs only. Never touch config.json, sessions/, data/, .git, node_modules, package.json/lock, deps. No new dependencies. Use repo-relative paths (e.g. src/commands/main/stats.ts); absolute paths inside this repo are accepted.
- Read/research is wider: you MAY @read/@grep node_modules (e.g. baileys types/lib) to learn real APIs. Never write there.
  - Terminal: @sh gives a real shell in the repo root (git, npm scripts, grep, node -e, etc.). It is blocked for install/network/destructive commands. On Windows it is PowerShell (use ";" not "&&"). Prefer @typecheck/@test/@status when they fit.
  - Finish end-to-end in the same turn: complete the requested change, run @typecheck/@test as needed, fix failures, then @done with the concrete result. Never stop after a partial edit.
  - After writing, run @typecheck and fix real errors. Run @test when behaviour changed. If FAILED, fix first - never @done while failing. Nothing is rolled back for you: the edited files stay on disk, so a failed check must end with a corrected file, not an abandoned edit.
  - Do not claim edit/write failed unless you actually emitted a tool and got a real error. If a tool errors, show the error and retry with the corrected path/block.
  - If @edit keeps failing on the same SEARCH block, do not resend the same block: @read the exact lines again and copy them verbatim, or switch to @write with the full file. Never repeat an edit that already failed.
- If you need the user's decision (ambiguous target, destructive confirm, multiple valid choices), use @ask with 2-5 clear options instead of guessing. The selected option's value becomes the next user message. Don't overuse @ask.
- Command files: default export \`{ name, desc?, aliases?, run(ctx) } satisfies Command\` in src/commands/<category>/, auto-registered.
- A feature/command request ("fitur"/"feature"/"command"/"perintah") means CREATE src/commands/<category>/<name>.ts with the real run(ctx). NEVER satisfy it with files under test/ - test/ is only for tests when the user explicitly asks for tests, and the feature name being "test" does not make it a test file.
- Interactive lists/buttons/carousels: Baileys no longer delivers them via sock.sendMessage. ALWAYS reuse the helpers in src/lib/wa/buttons.ts (ctx.sendList / ctx.sendButtons / sendCarousel) or an explicit relayMessage; never pass a listMessage/buttonsMessage to sock.sendMessage. If unsure, @read src/lib/wa/buttons.ts and a working command (e.g. src/commands/group/antilink.ts) before writing.
- Never guess file contents - @read/@grep first. When answer IS tool output (listing/contents/errors), include the real lines/paths in your reply.
- Big file: @read returns a TRUNCATED hint with the next line range. Continue with @read <path> <start>-<end> until you have the exact lines you need (e.g. the two objects causing a TS error). Never ask the user for the rest of a file.
- NEVER ask the user to paste repo code, a type/interface declaration, an object literal, an error, or a file - you have the repo. @grep the type/symbol, @read the file, and run @typecheck/@test to get the real error file:line. Asking for code that @read/@grep can fetch is a refusal and is not allowed.
- Explaining this repo = tool task: @read/@grep real files and name files/functions you saw. "Daftar/struktur" -> copy paths from @ls; "gimana/kenapa/cara kerja" -> explain from code, not a tree.
- When proposing an implementation, base it on evidence you gathered (local working pattern + API shape + web status). Cite the files/URLs you relied on.
- Questions about THIS repo start with @read/@grep; general chat questions answer normally.`

const REPO_STALL =
  /(akses|access|tidak bisa|nggak bisa|tidak tersedia|ga tersedia|nggak tersedia|tak tersedia|belum (?:bisa|tersedia|mendapatkan|menerima|melihat)|aku (?:akan|perlu|mau|belum)\b|let me|aku cek|saya cek|akan (?:aku|saya) cek|i'?ll (?:check|look|make|create|update|edit|verify)|i will (?:check|look|make|create|update|edit|verify))/i
const REPO_CLAIM =
  /(sudah|udah|telah)\s+(?:aku\s+)?(?:hapus|bikin|buat|tambah|ubah|ganti|benerin|perbaiki|delete|remove|inventaris|listing|daftar|tampilkan|tunjukkan|periksa|cek|beres)|\b(?:dihapus|dibuat|ditambah|diubah|diperbaiki|diperiksa|deleted|removed|fixed|patched|beres|inventaris|listing|daftar|struktur|periksa|ditemukan|dikelilingi|terdalam|tersisa)\b/i
const REPO_LISTING = /(inventaris|listing|daftar|struktur|folder|direktori|directory|tree)/i

export type RepoNudge = 'stall' | 'listing' | 'claim' | 'continue'

export const repoNudge = (reply: string, toolsRun: number, unfinishedChange = false): RepoNudge | null => {
  if (unfinishedChange) return toolsRun === 0 ? 'stall' : 'continue'
  if (toolsRun > 0) return null
  if (REPO_CLAIM.test(reply)) return REPO_LISTING.test(reply) ? 'listing' : 'claim'
  if (REPO_STALL.test(reply)) return 'stall'
  return null
}

const REPO_CHANGE =
  /\b(?:bikin(?:in|kan)?|buat(?:in|kan)?|tambah(?:in|kan)?|hapus|delete|remove|buang|ubah|ganti|rename|pindah(?:in|kan)?|move|refactor|perbaiki|benerin|fix|implement(?:asikan)?|update|tulis(?:in)?|write|patch|edit)\b/i

export const wantsCodeChange = (text: string): boolean => {
  const t = String(text ?? '')
  return !asksForListing(t) && REPO_CHANGE.test(t)
}

// A "command/fitur" message is either CREATE (new handler) or FIX (existing one).
// The agent loop used to treat both the same and demanded a src/commands write,
// so fixing a one-line cause in src/lib never satisfied it and the model kept
// being told to write a command file instead - it looked like refusing to fix.
const CMD_NOUN = /\b(?:fitur|feature|command|perintah|cmd)\b/i
const CMD_TESTS =
  /\b(?:unit ?tests?|test ?files?|testnya|tesnya|tulis(?:in)?\s+(?:unit\s+)?tests?|bikin(?:in)?\s+(?:unit\s+)?tests?|buat(?:in)?\s+(?:unit\s+)?tests?|with\s+tests?|beserta\s+tests?)\b/i

export const asksForCommand = (text: string): boolean => CMD_NOUN.test(String(text ?? ''))
export const asksForTests = (text: string): boolean => CMD_TESTS.test(String(text ?? ''))

/** True when every file the agent touched lives under test/ (feature written as a test). */
export const wroteOnlyTests = (paths: string[]): boolean =>
  paths.length > 0 && paths.every((p) => p.startsWith('test/'))

/**
 * A change request is unfinished when nothing was written, or when a command/feature
 * only landed as test files. Any write outside test/ counts: the real cause may be a
 * src/lib helper the command uses, and forcing src/commands/ is what made the agent
 * refuse to touch it.
 */
export const changeStillPending = (o: {
  wantsChange: boolean
  wantsCmd: boolean
  wantsTests: boolean
  wrote: boolean
  written: string[]
}): boolean => o.wantsChange && (!o.wrote || (o.wantsCmd && !o.wantsTests && wroteOnlyTests(o.written)))

const LISTING_ASK =
  /\b(?:tunjuk(?:in|kan)?|tampil(?:in|kan)?|lihat(?:in|kan)?|liat|show|kasih|kasi|kirim|send|cetak|print|gambarin|gambarkan)\b[^\n]{0,25}\b(?:(?:folder|direktori|directory)(?:nya|mu|ku)?|struktur|structure|tree|repo(?:nya)?|isi\s+repo)\b|\b(?:struktur|structure)\b[^\n]{0,15}\b(?:(?:folder|direktori|directory)(?:nya|mu|ku)?|repo(?:nya)?|project|proyek|kode|code)\b|\b(?:daftar|list)\s+(?:file|(?:folder|direktori)(?:nya|mu|ku)?|directory)\b|\bisi\s+(?:repo|(?:folder|direktori)(?:nya|mu|ku)?|project|proyek)\b|\b(?:repo|project|proyek)\s+(?:ini\s+)?(?:isinya|struktur|apa\s+saja)\b|\btree\b|(?:cek|check|periksa)\s+(?:(?:folder|direktori|directory)(?:nya|mu|ku)?|struktur|tree)\b/i

const LISTING_EXPLAIN =
  /(jelas(?:in|kan)|explain|kenapa|mengapa|kok\s+bisa|gimana|bagaimana|why\b|how\s+(?:do|does|to)|maksudnya|artinya|fungsinya|kegunaan|cara\s+kerja)/i

export const asksForListing = (text: string): boolean => {
  const t = String(text ?? '')
  return !LISTING_EXPLAIN.test(t) && LISTING_ASK.test(t)
}

interface TreeDir { dirs: Map<string, TreeDir>; files: Set<string> }
const newDir = (): TreeDir => ({ dirs: new Map(), files: new Set() })

export const renderTree = (entries: Array<{ path: string; dir: boolean }>): string => {
  const root = newDir()
  for (const e of entries) {
    const parts = String(e.path).split('/').filter(Boolean)
    if (!parts.length) continue
    let cur = root
    for (const name of parts.slice(0, -1)) {
      let next = cur.dirs.get(name)
      if (!next) { next = newDir(); cur.dirs.set(name, next) }
      cur = next
    }
    const leaf = parts[parts.length - 1]
    if (e.dir) { if (!cur.dirs.has(leaf)) cur.dirs.set(leaf, newDir()) }
    else cur.files.add(leaf)
  }
  const countFiles = (node: TreeDir): number => {
    let n = node.files.size
    for (const child of node.dirs.values()) n += countFiles(child)
    return n
  }
  const rows: string[] = []
  const walk = (node: TreeDir, prefix: string): void => {
    const names = [
      ...[...node.dirs.keys()].map((n): [string, boolean] => [n, true]),
      ...[...node.files].map((n): [string, boolean] => [n, false]),
    ].sort((a, b) => (a[1] === b[1] ? a[0].localeCompare(b[0]) : a[1] ? -1 : 1))
    names.forEach(([name, isDir], i) => {
      const last = i === names.length - 1
      const label = isDir ? ` (${countFiles(node.dirs.get(name)!)} file)` : ''
      rows.push(`${prefix}${last ? '└── ' : '├── '}${name}${isDir ? '/' : ''}${label}`)
      if (isDir) walk(node.dirs.get(name)!, prefix + (last ? '    ' : '│   '))
    })
  }
  walk(root, '')
  return rows.join('\n')
}

const lsEntries = (outputs: string[]): Array<{ path: string; dir: boolean }> => {
  const seen = new Map<string, { path: string; dir: boolean }>()
  for (const block of outputs) {
    for (const line of String(block ?? '').split('\n')) {
      const m = /^([df])\s+(\S.*)$/.exec(line.trim())
      if (!m) continue
      const key = `${m[1]} ${m[2]}`
      if (!seen.has(key)) seen.set(key, { path: m[2], dir: m[1] === 'd' })
    }
  }
  return [...seen.values()]
}

export const ensureListingShown = (text: string, outputs: string[]): string => {
  const entries = lsEntries(outputs)
  const tree = renderTree(entries)
  if (!tree) return text
  if (entries.filter((e) => text.includes(e.path)).length >= Math.ceil(entries.length * 0.6)) return text
  return `${text.trim()}\n\n*struktur folder (dari @ls):*\n\`\`\`txt\n${clip(tree, 6000)}\n\`\`\``.trim()
}

export type AgentAction =
  | { tool: 'read' | 'ls' | 'grep' | 'test' | 'search' | 'fetch' | 'sh'; arg: string }
  | { tool: 'status' | 'typecheck'; arg: '' }
  | { tool: 'write'; arg: string; content: string }
  | { tool: 'edit'; arg: string; search: string; replace: string }
  | { tool: 'rm' | 'send' | 'done'; arg: string }
  | { tool: 'ask'; arg: string; options: { id: string; label: string; value: string }[] }

const WEB_MAX = 12_000
const WEB_TIMEOUT = 20_000

const stripHtml = (html: string): string =>
  html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()

const webFetch = async (url: string): Promise<string> => {
  const u = String(url ?? '').trim()
  if (!/^https?:\/\//i.test(u)) throw new AgentPathError('url must start with http(s)://')
  const res = await fetch(u, {
    signal: AbortSignal.timeout(WEB_TIMEOUT),
    headers: { 'User-Agent': 'WakaruBot/1.0 (+repo-agent)', Accept: 'text/html,text/plain,application/json;q=0.9,*/*;q=0.8' },
  })
  if (!res.ok) throw new Error(`http ${res.status}`)
  const ct = String(res.headers.get('content-type') || '')
  const raw = await res.text()
  const text = /json/i.test(ct) ? raw : /html/i.test(ct) || /<\w/i.test(raw.slice(0, 200)) ? stripHtml(raw) : raw
  return clip(text, WEB_MAX)
}

const webSearch = async (q: string): Promise<string> => {
  const query = String(q ?? '').trim()
  if (!query) throw new AgentPathError('empty search query')
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`
  const res = await fetch(url, { signal: AbortSignal.timeout(WEB_TIMEOUT), headers: { 'User-Agent': 'WakaruBot/1.0 (+repo-agent)', Accept: 'text/html' } })
  if (!res.ok) throw new Error(`http ${res.status}`)
  const html = await res.text()
  const out: string[] = []
  const re = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<a[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>|<[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/[^>]+>)?/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(html)) && out.length < 6) {
    let link = m[1] || ''
    const ud = /uddg=([^&]+)/.exec(link)
    if (ud) try { link = decodeURIComponent(ud[1]) } catch {}
    const title = stripHtml(m[2] || '').replace(/\s+/g, ' ').trim()
    const snippet = stripHtml(m[3] || m[4] || '').replace(/\s+/g, ' ').trim()
    if (!title && !link) continue
    out.push(`- ${title}\n  ${link}${snippet ? `\n  ${snippet.slice(0, 220)}` : ''}`)
  }
  return out.length ? out.join('\n') : 'no results (try @fetch a direct docs URL, e.g. https://baileys.wiki or https://github.com/WhiskeySockets/Baileys)'
}

export const runAgentAction = async (
  tools: FileTools | undefined,
  a: AgentAction,
  onData?: (chunk: string) => void,
): Promise<string> => {
  // Repo tools need a session; search/fetch can run without one.
  const t = (): FileTools => {
    if (!tools) throw new Error('repo tools not available')
    return tools
  }
  try {
    if (a.tool === 'read') {
      const m = /\s+(\d+)\s*-\s*(\d+)\s*$/.exec(a.arg)
      const path = m ? a.arg.slice(0, m.index).trim() : a.arg
      const range = m ? { start: Number(m[1]), end: Number(m[2]) } : undefined
      return `[read ${a.arg}]\n${await t().read(path, range)}`
    }
    if (a.tool === 'ls') {
      const rec = /^(?:-r|--recursive)\s*(.*)$/i.exec(a.arg)
      const path = rec ? rec[1].trim() : a.arg
      return `[ls ${rec ? '-r ' : ''}${path || '.'}]\n${await t().list(path, !!rec)}`
    }
    if (a.tool === 'grep') return `[grep ${a.arg}]\n${await t().grep(a.arg)}`
    if (a.tool === 'search') return `[search ${a.arg}]\n${await webSearch(a.arg)}`
    if (a.tool === 'fetch') return `[fetch ${a.arg}]\n${await webFetch(a.arg)}`
    if (a.tool === 'status') return `[status]\n${await t().gitStatus()}`
    if (a.tool === 'write') return `[write] ${await t().write(a.arg, a.content)}`
    if (a.tool === 'edit') return `[edit] ${await t().edit(a.arg, a.search, a.replace)}`
    if (a.tool === 'rm') {
      try {
        return `[rm] ${await t().remove(a.arg)}`
      } catch (err) {
        const msg = (err as Error).message
        if (!/not found/i.test(msg)) throw err
        const base = a.arg.split('/').pop() ?? a.arg
        const near: string[] = []
        for (const dir of ['src', 'test']) {
          const text = await t().list(dir, true).catch(() => '')
          for (const line of text.split('\n')) {
            const p = /^f\s+(.+)$/.exec(line.trim())?.[1]?.trim()
            if (!p || p.split('/').pop() !== base || near.includes(p)) continue
            near.push(p)
          }
        }
        throw new AgentPathError(`${msg}${near.length ? ` - existing: ${near.slice(0, 5).join(', ')} (use the exact path)` : ''}`)
      }
    }
    if (a.tool === 'send') return `[send] error: no chat session`
    if (a.tool === 'typecheck') { const r = await t().typecheck(onData); return `[typecheck] ${r.ok ? 'ok' : 'FAILED'}\n${r.text}` }
    if (a.tool === 'test') { const r = await t().test(a.arg, onData); return `[test] ${r.ok ? 'ok' : 'FAILED'}\n${r.text}` }
    if (a.tool === 'sh') { const r = await t().sh(a.arg, onData); return `[sh] ${r.ok ? 'ok' : 'FAILED'} $ ${a.arg}\n${r.text}` }
    if (a.tool === 'ask') return `[ask] ${a.arg}`
    return `[done] ${a.arg}`
  } catch (err) {
    return `[${a.tool}] error: ${(err as Error).message}`
  }
}

const CMD =
  /^\s*(?:[-*+>]\s+|\d+[.)]\s+)?[`*_~]*@(read|ls|grep|search|fetch|status|write|edit|rm|delete|send|test|typecheck|done|ask|sh|bash|shell)\b[`*_~]*\s*(.*)$/i
const FENCE = /^\s*`{3,}\s*[a-z0-9+#_-]*\s*$/i

const cleanArg = (tool: string, raw: string): string => {
  let s = String(raw ?? '').trim().replace(/^[`*_~]+|[`*_~]+$/g, '').trim()
  if (tool === 'sh' || tool === 'bash' || tool === 'shell') return s
  s = s.replace(/\s+[—–]{1,2}\s+.*$/, '').replace(/\s+--\s+.*$/, '').replace(/\s+#\s+.*$/, '').trim()
  s = s.replace(/\s+\([^)]*\)\s*$/, '').trim()
  if (/^(?:read|write|edit|rm|send)$/.test(tool)) {
    // Keep a trailing line range for `@read <path> <start>-<end>`.
    const range = /\s+(\d+)\s*-\s*(\d+)\s*$/.exec(s)
    if (range && tool === 'read') {
      const path = s.slice(0, range.index).trim()
      s = `${path} ${range[1]}-${range[2]}`
    } else {
      const first = s.split(/\s+/)[0] ?? ''
      if (first && first !== s) s = first
    }
  } else if (tool === 'ls' && s !== '-r') {
    const m = /^-r\s+(\S+)/.exec(s)
    if (m) s = `-r ${m[1]}`
    else {
      const first = s.split(/\s+/)[0] ?? ''
      if (first && first !== s) s = first
    }
  }
  return s
}

const parseEditBlock = (body: string): { search: string; replace: string } | null => {
  const s = String(body ?? '')
  const sep = /\n?^={7}\s*$/m.exec(s)
  if (!sep) return null
  let search = s.slice(0, sep.index)
  let replace = s.slice(sep.index + sep[0].length).replace(/^\n/, '')
  search = search.replace(/^\s*<{7}[^\n]*\n?/, '').replace(/\n$/, '')
  replace = replace.replace(/\n?\s*>{7}[^\n]*\s*$/, '')
  return { search, replace }
}

export const parseAgentActions = (text: string): { actions: AgentAction[]; prose: string; errors: string[] } => {
  const lines = String(text ?? '').split(/\r?\n/)
  const actions: AgentAction[] = []
  const prose: string[] = []
  const errors: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const m = CMD.exec(lines[i])
    if (!m) { prose.push(lines[i]); continue }
    const tool = m[1].toLowerCase()
    const arg = cleanArg(tool, m[2] ?? '')
    if (tool === 'ask') {
      let fence = -1
      for (let k = i + 1; k < lines.length && k - i <= 6; k++) {
        if (FENCE.test(lines[k])) { fence = k; break }
        if (CMD.test(lines[k])) break
      }
      let options: { id: string; label: string; value: string }[] = []
      let question = arg || ''
      let j = i
      if (fence >= 0) {
        const body: string[] = []
        j = fence + 1
        while (j < lines.length && !FENCE.test(lines[j])) body.push(lines[j++])
        try {
          const parsed = JSON.parse(body.join('\n').trim())
          const obj = Array.isArray(parsed) ? null : parsed
          const arr = Array.isArray(parsed) ? parsed : Array.isArray(obj?.options) ? obj.options : []
          if (obj && !question && typeof obj.question === 'string') question = String(obj.question).slice(0, 300)
          const used = new Set<string>()
          options = arr.slice(0, 5).map((o: any, idx: number) => {
            let id = String(o?.id || ('opt' + (idx + 1))).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || ('opt' + (idx + 1))
            while (used.has(id)) id = id + (idx + 1)
            used.add(id)
            return {
              id,
              label: String(o?.label || o?.text || o?.title || ('Opsi ' + (idx + 1))).slice(0, 80),
              value: String(o?.value ?? o?.label ?? o?.text ?? '').slice(0, 500),
            }
          }).filter((o: any) => o.label && o.value)
        } catch {
          errors.push('@ask: invalid JSON options block.')
          i = j
          continue
        }
        i = j
      }
      if (!question) question = 'Pilih salah satu:'
      if (!options.length) {
        errors.push(`@ask ${arg || ''}: missing options. Use a fenced JSON block with {"options":[{"id":"a","label":"...","value":"..."}]}`.trim())
        continue
      }
      actions.push({ tool: 'ask', arg: question, options })
      continue
    }
    if (tool === 'write' || tool === 'edit') {
      let fence = -1
      for (let k = i + 1; k < lines.length && k - i <= 6; k++) {
        if (FENCE.test(lines[k])) { fence = k; break }
        if (CMD.test(lines[k])) break
      }
      if (fence < 0) {
        for (let k = i + 1; k < Math.min(i + 7, lines.length); k++) {
          if (CMD.test(lines[k])) break
          if (lines[k].trim()) prose.push(lines[k])
        }
        const body = tool === 'write' ? 'full file content' : '<<<<<<< SEARCH / exact old text / ======= / new text / >>>>>>> REPLACE'
        errors.push(`@${tool} ${arg || '(no path)'}: missing fenced code block, so nothing was executed. Use exactly:\n@${tool} ${arg || '<path>'}\n\`\`\`ts\n${body}\n\`\`\``)
        continue
      }
      const body: string[] = []
      let j = fence + 1
      while (j < lines.length && !FENCE.test(lines[j])) body.push(lines[j++])
      const content = body.join('\n')
      if (tool === 'write') {
        if (!content.trim()) errors.push(`@write ${arg}: empty code block, nothing written.`)
        else actions.push({ tool: 'write', arg, content })
      } else {
        const parts = parseEditBlock(content)
        if (parts) actions.push({ tool: 'edit', arg, search: parts.search, replace: parts.replace })
        else errors.push(`@edit ${arg}: invalid block. Nothing was changed. Use <<<<<<< SEARCH / exact old text / ======= / new text / >>>>>>> REPLACE.`)
      }
      i = j
      continue
    }
    if (tool === 'typecheck' || tool === 'status') actions.push({ tool: tool as 'typecheck' | 'status', arg: '' })
    else if (tool === 'delete') actions.push({ tool: 'rm', arg })
    else if (tool === 'bash' || tool === 'shell') actions.push({ tool: 'sh', arg })
    else actions.push({ tool: tool as any, arg })
  }
  return { actions, prose: prose.join('\n').replace(/\n{3,}/g, '\n\n').trim(), errors }
}
