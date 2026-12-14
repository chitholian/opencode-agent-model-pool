// Shared test utilities: deterministic RNG helpers and the plugin ctx mock
// used by the index/reload wiring suites.

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

export const until = async (cond: () => boolean, ms = 5000) => {
  const t = Date.now()
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error("timeout waiting for condition")
    await sleep(10)
  }
}

// Deterministic LCG so shuffle/candidate tests are reproducible.
export const seeded = () => {
  let seed = 7
  return () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296
    return seed / 4294967296
  }
}

// Fixed random-value sequence, then 0.99 forever.
export const sequence = (values: number[]) => {
  let i = 0
  return () => values[i++] ?? 0.99
}

// Patch Math.random with a fixed sequence; returns the restore function.
export const stubRandom = (values: number[]) => {
  const original = Math.random
  Math.random = sequence(values)
  return () => {
    Math.random = original
  }
}

// Plugin ctx mock shared by the wiring suites: in-memory sessions, storage,
// switch recording, hooks, and a push-driven event stream.
export const createCtx = ({ models = [] as any[] }: { models?: any[] } = {}) => {
  const sessions = new Map<string, any>()
  const contexts = new Map<string, any>()
  const switches: { sessionID: string; model: any }[] = []
  const storage = new Map<string, any>()
  const hooks = new Map<string, any>()
  const queue: any[] = []
  let wake: (() => void) | undefined

  const ctx: any = {
    storage: {
      get: async (k: string) => storage.get(k),
      set: async (k: string, v: any) => void storage.set(k, v),
    },
    model: {
      list: async () => models,
    },
    session: {
      get: async ({ sessionID }: any) => sessions.get(sessionID),
      context: async ({ sessionID }: any) => contexts.get(sessionID) ?? [],
      switchModel: async ({ sessionID, model }: any) => {
        switches.push({ sessionID, model })
        const s = sessions.get(sessionID)
        if (s) s.model = model
      },
      hook: async (kind: string, fn: any) => {
        hooks.set(kind, fn)
        return { dispose: async () => {} }
      },
    },
    event: {
      subscribe: async function* ({ signal }: any) {
        while (!signal?.aborted) {
          if (queue.length) {
            yield queue.shift()
            continue
          }
          await new Promise<void>((r) => (wake = r))
        }
      },
    },
  }

  const push = (event: any) => {
    queue.push(event)
    wake?.()
  }

  return { ctx, sessions, contexts, switches, storage, hooks, queue, push }
}
