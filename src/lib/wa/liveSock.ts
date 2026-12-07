// Baileys builds a brand-new socket object on every reconnect. Anything that
// captured the old one (a slow `.ai` reply, a download, a reminder) kept
// calling a dead websocket and failed with 428 "Connection Closed".
//
// The live handle always resolves to the *current* socket. When a retryable
// call fails with 428 it waits for a *different* socket to open and retries
// once there. Only calls that are safe to repeat are retried: Baileys also
// rejects in-flight queries with 428 after the request was written, so
// retrying e.g. groupParticipantsUpdate could run the action twice.
// sendMessage is safe: its only network wait happens before the message node
// is written, and the write itself throws 428 on a closed websocket.
//
// Kept free of Baileys imports so it can be unit-tested with fake sockets.

type Fn = (...args: unknown[]) => unknown

export const RETRYABLE: ReadonlySet<PropertyKey> = new Set(['sendMessage', 'sendPresenceUpdate', 'groupMetadata'])

export const isConnectionClosed = (err: unknown): boolean =>
  (err as { output?: { statusCode?: number } } | undefined)?.output?.statusCode === 428

export const makeLiveSock = <T extends object>(
  current: () => T | undefined,
  // resolves true once a socket other than `failed` is open
  waitForNewSocket: (failed: T) => Promise<boolean>,
): T =>
  new Proxy({} as T, {
    has(_, prop) {
      const sock = current()
      return !!sock && Reflect.has(sock, prop)
    },
    get(_, prop) {
      const sock = current()
      const value = sock ? Reflect.get(sock, prop) : undefined
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => {
        const out = (value as Fn).apply(sock, args)
        // sync methods (e.g. ev.on) stay sync; non-idempotent calls are never retried
        if (!(out instanceof Promise) || !RETRYABLE.has(prop)) return out
        return out.catch(async (err: unknown) => {
          if (!isConnectionClosed(err) || !(await waitForNewSocket(sock!))) throw err
          const next = current()
          if (!next || next === sock) throw err
          const retry = Reflect.get(next, prop)
          if (typeof retry !== 'function') throw err
          return (retry as Fn).apply(next, args)
        })
      }
    },
  })
