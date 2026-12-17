export interface AiAskOption {
  id: string
  label: string
  value: string
}

export interface PendingAiAsk {
  question: string
  options: AiAskOption[]
  at: number
}

const TTL = 10 * 60_000
const MAX = 500
const pending = new Map<string, PendingAiAsk>()

const keyFor = (chat: string, sender: string): string => `${chat}:${sender}`

const prune = (): void => {
  const now = Date.now()
  for (const [k, v] of pending) if (now - v.at > TTL) pending.delete(k)
  while (pending.size > MAX) pending.delete(pending.keys().next().value!)
}

export const setPendingAiAsk = (chat: string, sender: string, data: Omit<PendingAiAsk, 'at'>): void => {
  prune()
  pending.set(keyFor(chat, sender), { ...data, at: Date.now() })
}

export const getPendingAiAsk = (chat: string, sender: string): PendingAiAsk | undefined => {
  const key = keyFor(chat, sender)
  const p = pending.get(key)
  if (!p) return undefined
  if (Date.now() - p.at > TTL) {
    pending.delete(key)
    return undefined
  }
  return p
}

export const clearPendingAiAsk = (chat: string, sender: string): void => {
  pending.delete(keyFor(chat, sender))
}

export const parseAiAskButton = (id: string): string | undefined => {
  const m = id.match(/^aiask:(.+)$/)
  return m?.[1]
}

export const resolvePendingAiAsk = (chat: string, sender: string, input: string): string | undefined => {
  const p = getPendingAiAsk(chat, sender)
  if (!p) return undefined
  const raw = input.trim()
  if (!raw) return undefined

  // button id: aiask:<optionId>
  const bid = parseAiAskButton(raw)
  const token = bid ?? raw

  // numeric pick (1-based)
  if (/^\d{1,2}$/.test(token)) {
    const idx = Number(token) - 1
    const opt = p.options[idx]
    if (opt) {
      clearPendingAiAsk(chat, sender)
      return opt.value
    }
  }

  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim()
  const t = norm(token)
  const byId = p.options.find((o) => norm(o.id) === t)
  if (byId) { clearPendingAiAsk(chat, sender); return byId.value }
  const byLabel = p.options.find((o) => norm(o.label) === t)
  if (byLabel) { clearPendingAiAsk(chat, sender); return byLabel.value }
  const byValue = p.options.find((o) => norm(o.value) === t)
  if (byValue) { clearPendingAiAsk(chat, sender); return byValue.value }

  return undefined
}
