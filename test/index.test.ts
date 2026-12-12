import { describe, expect, test } from "bun:test"

// Keep plugin log writes out of the real user log: env must be set before import.
process.env.XDG_DATA_HOME = "/tmp/opencode/amp-test-data"
const { default: plugin } = await import("../index")

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const until = async (cond: () => boolean, ms = 3000) => {
  const t = Date.now()
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error("timeout waiting for condition")
    await sleep(5)
  }
}

const makeHarness = () => {
  const sessions = new Map<string, any>()
  const contexts = new Map<string, any>()
  const switches: { sessionID: string; model: any }[] = []
  const storage = new Map<string, any>()
  const hooks = new Map<string, any>()
  const queue: any[] = []
  const rpcRegistered: any[] = []
  const emitted: any[] = []
  let emitBehavior: () => Promise<void> = async () => {}
  let wake: (() => void) | undefined

  const ctx: any = {
    options: {
      agents: {
        agent1: {
          tiers: [
            { name: "t1", startFrom: "first", models: ["a/x", "a/y"] },
            { name: "t2", startFrom: "first", models: ["b/z"] },
          ],
        },
      },
    },
    storage: {
      get: async (k: string) => storage.get(k),
      set: async (k: string, v: any) => void storage.set(k, v),
    },
    model: {
      list: async () => [
        { providerID: "a", id: "x", enabled: true, type: "chat" },
        { providerID: "a", id: "y", enabled: true, type: "chat" },
        { providerID: "b", id: "z", enabled: true, type: "chat" },
      ],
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
    rpc: {
      register: async (definition: any, handlers: any) => {
        rpcRegistered.push({ definition, handlers })
        return {
          events: {
            emit: async (name: string, data: any) => {
              emitted.push({ name, data })
              await emitBehavior()
            },
          },
        }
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
  const created = async (sessionID: string) => {
    sessions.set(sessionID, { id: sessionID, parentID: "p", agent: "agent1" })
    push({
      type: "session.created",
      data: { sessionID, parentID: "p", agent: "agent1" },
    })
    await until(() => switches.some((s) => s.sessionID === sessionID))
  }

  return {
    ctx,
    sessions,
    contexts,
    switches,
    hooks,
    push,
    created,
    rpcRegistered,
    emitted,
    setEmitBehavior: (fn: () => Promise<void>) => void (emitBehavior = fn),
  }
}

describe("retry hook (index wiring)", () => {
  test("HTTP 200 provider.internal error switches model and sets retry decision", async () => {
    const h = makeHarness()
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("s200")
      const event: any = {
        sessionID: "s200",
        model: { providerID: "a", id: "x" },
        error: {
          type: "provider.internal",
          status: 200,
          message: "Model temporarily unavailable",
          response: { body: '{"error":{"message":"Model temporarily unavailable"}}' },
        },
      }
      await h.hooks.get("retry")(event)
      expect(h.switches.at(-1)).toEqual({
        sessionID: "s200",
        model: { providerID: "a", id: "y" },
      })
      expect(event.decision).toEqual({ retry: true, delay: 0 })
    } finally {
      await dispose()
    }
  })

  test("user interrupt (aborted / Step interrupted) does not switch", async () => {
    const h = makeHarness()
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("sabort")
      const before = h.switches.length
      const event: any = {
        sessionID: "sabort",
        model: { providerID: "a", id: "x" },
        error: { type: "aborted", message: "Step interrupted" },
      }
      await h.hooks.get("retry")(event)
      expect(h.switches).toHaveLength(before)
      expect(event.decision).toBeUndefined()
    } finally {
      await dispose()
    }
  })
})

describe("session.step.ended zero-output (index wiring)", () => {
  test("finish length with 0 output tokens and no parts switches to next model", async () => {
    const h = makeHarness()
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("szero")
      h.push({
        type: "session.step.ended",
        data: {
          sessionID: "szero",
          finish: "length",
          rawFinish: "length",
          tokens: { output: 0, reasoning: 32000 },
          content: [],
        },
      })
      await until(() => h.switches.filter((s) => s.sessionID === "szero").length >= 2)
      expect(h.switches.at(-1)).toEqual({ sessionID: "szero", model: { providerID: "a", id: "y" } })
    } finally {
      await dispose()
    }
  })

  test("finish tool-calls with a tool part does not switch (probe closes)", async () => {
    const h = makeHarness()
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("stool")
      h.push({
        type: "session.step.ended",
        data: {
          sessionID: "stool",
          finish: "tool-calls",
          tokens: { output: 0 },
          parts: [{ type: "tool", tool: "grep" }],
        },
      })
      await sleep(80)
      expect(h.switches.filter((s) => s.sessionID === "stool")).toHaveLength(1)
    } finally {
      await dispose()
    }
  })

  test("text part in session context prevents switch on a 0-output stop (parts via context)", async () => {
    const h = makeHarness()
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("sctx")
      // Real step.ended data has tokens but no parts; parts come from context.
      h.contexts.set("sctx", [
        { id: "m1", role: "assistant", finish: "stop", tokens: { output: 0 }, parts: [{ type: "text", text: "hello" }] },
      ])
      h.push({
        type: "session.step.ended",
        data: { sessionID: "sctx", assistantMessageID: "m1", finish: "stop", tokens: { output: 0 } },
      })
      await sleep(80)
      expect(h.switches.filter((s) => s.sessionID === "sctx")).toHaveLength(1)
    } finally {
      await dispose()
    }
  })
})

describe("session.execution.failed (index wiring)", () => {
  test("pre-step no-route failure switches model for the next attempt", async () => {
    const h = makeHarness()
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("sfail")
      h.push({
        type: "session.execution.failed",
        data: {
          sessionID: "sfail",
          error: { type: "provider.no-route", message: "Model unavailable: a/x" },
        },
      })
      await until(() => h.switches.filter((s) => s.sessionID === "sfail").length >= 2)
      expect(h.switches.at(-1)).toEqual({ sessionID: "sfail", model: { providerID: "a", id: "y" } })
    } finally {
      await dispose()
    }
  })

  test("interrupted-type error in execution.failed does not switch", async () => {
    const h = makeHarness()
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("sfailabort")
      h.push({
        type: "session.execution.failed",
        data: {
          sessionID: "sfailabort",
          error: { type: "aborted", message: "Step interrupted" },
        },
      })
      await sleep(80)
      expect(h.switches.filter((s) => s.sessionID === "sfailabort")).toHaveLength(1)
    } finally {
      await dispose()
    }
  })
})

describe("model-switch toast RPC (index wiring)", () => {
  test("registers the switch contract and emits once on a retry switch, not on the initial pick", async () => {
    const h = makeHarness()
    const dispose = await plugin.setup(h.ctx)
    try {
      expect(h.rpcRegistered).toHaveLength(1)
      const definition = h.rpcRegistered[0].definition
      expect(definition.id).toBe("agent-model-pool")
      expect(definition.events.switch.schema.required).toEqual(["message"])
      expect(definition.events.switch.schema.additionalProperties).toBe(false)

      await h.created("stoast")
      expect(h.emitted).toHaveLength(0)

      const event: any = {
        sessionID: "stoast",
        model: { providerID: "a", id: "x" },
        error: { type: "provider.internal", status: 504, message: "Model temporarily unavailable" },
      }
      await h.hooks.get("retry")(event)
      expect(event.decision).toEqual({ retry: true, delay: 0 })
      expect(h.emitted).toEqual([
        {
          name: "switch",
          data: {
            title: "Model pool",
            message: "a/x → a/y (provider.internal 504 Model temporarily unavailable)",
            variant: "warning",
            duration: 5000,
            sessionID: "stoast",
          },
        },
      ])
    } finally {
      await dispose()
    }
  })

  test("declined retry (user interrupt) emits nothing", async () => {
    const h = makeHarness()
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("stoastabort")
      const event: any = {
        sessionID: "stoastabort",
        model: { providerID: "a", id: "x" },
        error: { type: "aborted", message: "Step interrupted" },
      }
      await h.hooks.get("retry")(event)
      expect(h.emitted).toHaveLength(0)
    } finally {
      await dispose()
    }
  })

  test("exhausted ladder emits only for actual switches, none for the final decline", async () => {
    const h = makeHarness()
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("stoastexh")
      for (let i = 0; i < 12; i++) {
        const event: any = {
          sessionID: "stoastexh",
          model: h.switches.at(-1).model,
          error: { type: "provider.internal", status: 500, message: "boom" },
        }
        await h.hooks.get("retry")(event)
        if (!event.decision) break
      }
      // One toast per successful switch after the initial pick, no more.
      expect(h.emitted.length).toBe(h.switches.length - 1)
      expect(h.emitted.length).toBeGreaterThan(0)
    } finally {
      await dispose()
    }
  })

  test("zero-output step.ended emits with the zero-output cause; tool-calls emits nothing", async () => {
    const h = makeHarness()
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("stoastzero")
      h.push({
        type: "session.step.ended",
        data: {
          sessionID: "stoastzero",
          finish: "length",
          tokens: { output: 0 },
          content: [],
        },
      })
      await until(() => h.emitted.length >= 1)
      expect(h.emitted).toHaveLength(1)
      expect(h.emitted[0].name).toBe("switch")
      expect(h.emitted[0].data.message).toBe("a/x → a/y (zero-output finish=length output=0)")
      expect(h.emitted[0].data.variant).toBe("warning")

      await h.created("stoasttool")
      h.push({
        type: "session.step.ended",
        data: {
          sessionID: "stoasttool",
          finish: "tool-calls",
          tokens: { output: 0 },
          parts: [{ type: "tool", tool: "grep" }],
        },
      })
      await sleep(80)
      expect(h.emitted).toHaveLength(1)
    } finally {
      await dispose()
    }
  })

  test("execution.failed no-route emits with the error cause", async () => {
    const h = makeHarness()
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("stoastfail")
      h.push({
        type: "session.execution.failed",
        data: {
          sessionID: "stoastfail",
          error: { type: "provider.no-route", message: "Model unavailable: a/x" },
        },
      })
      await until(() => h.emitted.length >= 1)
      expect(h.emitted).toHaveLength(1)
      expect(h.emitted[0].data.message).toBe("a/x → a/y (provider.no-route Model unavailable: a/x)")
      expect(h.emitted[0].data.sessionID).toBe("stoastfail")
    } finally {
      await dispose()
    }
  })

  test("a rejecting emit does not block or break the switch", async () => {
    const h = makeHarness()
    h.setEmitBehavior(async () => {
      throw new Error("no TUI attached")
    })
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("stoastreject")
      const event: any = {
        sessionID: "stoastreject",
        model: { providerID: "a", id: "x" },
        error: { type: "provider.internal", status: 200, message: "down" },
      }
      await h.hooks.get("retry")(event)
      expect(h.switches.at(-1)).toEqual({ sessionID: "stoastreject", model: { providerID: "a", id: "y" } })
      expect(event.decision).toEqual({ retry: true, delay: 0 })
      await sleep(20)
      expect(h.emitted).toHaveLength(1)
    } finally {
      await dispose()
    }
  })
})
