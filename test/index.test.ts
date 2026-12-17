import { describe, expect, test } from "bun:test"
import { createCtx, sleep, stubRandom, until } from "./helpers"

// Keep plugin log writes out of the real user log: env must be set before import.
process.env.XDG_DATA_HOME = "/tmp/opencode/amp-test-data"
const { default: plugin } = await import("../index")

const makeHarness = () => {
  const h = createCtx({
    models: [
      { providerID: "a", id: "x", enabled: true, type: "chat" },
      { providerID: "a", id: "y", enabled: true, type: "chat" },
      { providerID: "b", id: "z", enabled: true, type: "chat" },
    ],
  })
  const rpcRegistered: any[] = []
  const emitted: any[] = []
  let emitBehavior: () => Promise<void> = async () => {}

  h.ctx.options = {
    agents: {
      agent1: {
        tiers: [
          { name: "t1", startFrom: "first", models: ["a/x", "a/y"] },
          { name: "t2", startFrom: "first", models: ["b/z"] },
        ],
      },
    },
  }
  h.ctx.rpc = {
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
  }

  const created = async (sessionID: string) => {
    h.sessions.set(sessionID, { id: sessionID, parentID: "p", agent: "agent1" })
    h.push({
      type: "session.created",
      data: { sessionID, parentID: "p", agent: "agent1" },
    })
    await until(() => h.switches.some((s) => s.sessionID === sessionID))
  }

  return {
    ...h,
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

describe("random tier failure handling", () => {
  const model = (providerID: string, id: string) => ({ providerID, id, enabled: true, type: "chat" })
  const retryCurrent = async (h: any, sessionID: string) => {
    const event: any = {
      sessionID,
      model: h.switches.at(-1).model,
      error: { type: "provider.internal", status: 500, message: "boom" },
    }
    await h.hooks.get("retry")(event)
    return event
  }
  const switchIds = (h: any, sessionID: string) =>
    h.switches.filter((s: any) => s.sessionID === sessionID).map((s: any) => `${s.model.providerID}/${s.model.id}`)
  const customHarness = (tiers: any[], models: any[]) => {
    const h = makeHarness()
    h.ctx.options.agents.agent1.tiers = tiers
    h.ctx.model.list = async () => models
    return h
  }
  const fourRandom = [
    { name: "t1", startFrom: "random", models: ["a/x", "a/y", "a/z", "a/w"] },
    { name: "t2", startFrom: "first", models: ["b/q"] },
  ]
  const fourModels = [model("a", "x"), model("a", "y"), model("a", "z"), model("a", "w"), model("b", "q")]

  test("re-picks randomly from remaining models, never a consecutively failed one", async () => {
    const h = customHarness(fourRandom, fourModels)
    const restore = stubRandom([0.99, 0.99, 0.99, 0, 0.99, 0.99])
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("srand")
      // Identity shuffle picks a/x first; its sequential successor is a/y.
      expect(switchIds(h, "srand")).toEqual(["a/x"])
      await retryCurrent(h, "srand")
      // Remaining [a/y,a/z,a/w] shuffled by [0, 0.99] heads a/w, not a/y.
      expect(h.switches.at(-1).model).toEqual({ providerID: "a", id: "w" })
      await retryCurrent(h, "srand")
      expect(h.switches.at(-1).model).toEqual({ providerID: "a", id: "y" })
      await retryCurrent(h, "srand")
      expect(h.switches.at(-1).model).toEqual({ providerID: "a", id: "z" })
      expect(new Set(switchIds(h, "srand")).size).toBe(switchIds(h, "srand").length)
    } finally {
      restore()
      await dispose()
    }
  })

  test("advances to the next tier when every random-tier model has failed", async () => {
    const h = customHarness(
      [
        { name: "t1", startFrom: "random", models: ["a/x", "a/y"] },
        { name: "t2", startFrom: "first", models: ["b/q"] },
      ],
      [model("a", "x"), model("a", "y"), model("b", "q")],
    )
    const restore = stubRandom([0.99])
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("srandall")
      await retryCurrent(h, "srandall")
      expect(h.switches.at(-1).model).toEqual({ providerID: "a", id: "y" })
      const event = await retryCurrent(h, "srandall")
      expect(event.decision).toEqual({ retry: true, delay: 0 })
      expect(switchIds(h, "srandall")).toEqual(["a/x", "a/y", "b/q"])
    } finally {
      restore()
      await dispose()
    }
  })

  test("a success resets the skip set: previously failed models are eligible again", async () => {
    const h = customHarness(fourRandom, fourModels)
    const restore = stubRandom([0.99, 0.99, 0.99, 0, 0.99, 0.99, 0.99, 0.99])
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("srandreset")
      await retryCurrent(h, "srandreset") // a/x fails -> a/w
      await retryCurrent(h, "srandreset") // a/w fails -> a/y
      expect(switchIds(h, "srandreset")).toEqual(["a/x", "a/w", "a/y"])
      h.push({ type: "session.execution.succeeded", data: { sessionID: "srandreset" } })
      await sleep(80)
      await retryCurrent(h, "srandreset") // a/y fails after success
      // Full pool minus a/y, identity shuffle heads a/x (failed earlier in
      // the now-ended episode); without a reset only a/z would remain.
      expect(h.switches.at(-1).model).toEqual({ providerID: "a", id: "x" })
    } finally {
      restore()
      await dispose()
    }
  })

  test("startFrom first stays sequential, including wrap-around", async () => {
    const h = makeHarness()
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("sfirst")
      await retryCurrent(h, "sfirst")
      await retryCurrent(h, "sfirst")
      await retryCurrent(h, "sfirst")
      expect(switchIds(h, "sfirst")).toEqual(["a/x", "a/y", "b/z", "a/x"])
    } finally {
      await dispose()
    }
  })

  test("single-model random tier failure goes straight to the next tier", async () => {
    const h = customHarness(
      [
        { name: "t1", startFrom: "random", models: ["a/x"] },
        { name: "t2", startFrom: "first", models: ["b/q"] },
      ],
      [model("a", "x"), model("b", "q")],
    )
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("srandone")
      const event = await retryCurrent(h, "srandone")
      expect(event.decision).toEqual({ retry: true, delay: 0 })
      expect(switchIds(h, "srandone")).toEqual(["a/x", "b/q"])
    } finally {
      await dispose()
    }
  })
})

describe("defaultTiers inheritance (index wiring)", () => {
  const createdNoWait = (h: any, sessionID: string, agent = "agent1") => {
    h.sessions.set(sessionID, { id: sessionID, parentID: "p", agent })
    h.push({ type: "session.created", data: { sessionID, parentID: "p", agent } })
  }

  test("an agent absent from the agents map inherits defaultTiers", async () => {
    const h = makeHarness()
    h.ctx.options = {
      defaultTiers: [{ name: "t1", startFrom: "first", models: ["a/x"] }],
      agents: {},
    }
    const dispose = await plugin.setup(h.ctx)
    try {
      createdNoWait(h, "sabsent", "other")
      await until(() => h.switches.some((s) => s.sessionID === "sabsent"))
      expect(h.switches.at(-1)).toEqual({ sessionID: "sabsent", model: { providerID: "a", id: "x" } })
    } finally {
      await dispose()
    }
  })

  test("an agent with an explicit empty tiers list opts out of defaultTiers", async () => {
    const h = makeHarness()
    h.ctx.options = {
      defaultTiers: [{ name: "t1", models: ["a/x"] }],
      agents: { agent1: { tiers: [] } },
    }
    const dispose = await plugin.setup(h.ctx)
    try {
      createdNoWait(h, "sempty")
      await sleep(80)
      expect(h.switches).toHaveLength(0)
    } finally {
      await dispose()
    }
  })

  test("a disabled agent is ignored and does not inherit defaultTiers", async () => {
    const h = makeHarness()
    h.ctx.options = {
      defaultTiers: [{ name: "t1", models: ["a/x"] }],
      agents: { agent1: { disabled: true } },
    }
    const dispose = await plugin.setup(h.ctx)
    try {
      createdNoWait(h, "sdisabled")
      await sleep(80)
      expect(h.switches).toHaveLength(0)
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

describe("manual sub-agent model switch RPC (index wiring)", () => {
  const handler = (h: ReturnType<typeof makeHarness>) =>
    h.rpcRegistered[0]?.handlers?.switchModel as (input: any) => Promise<{ ok: boolean; message: string }>

  test("registers the switchModel contract and handler", async () => {
    const h = makeHarness()
    const dispose = await plugin.setup(h.ctx)
    try {
      const definition = h.rpcRegistered[0].definition
      const method = definition.methods.switchModel
      expect(method.input.required).toEqual(["sessionID", "model"])
      expect(method.input.additionalProperties).toBe(false)
      expect(method.input.properties.sessionID.type).toBe("string")
      expect(method.input.properties.model.required).toEqual(["providerID", "id"])
      expect(method.input.properties.model.additionalProperties).toBe(false)
      expect(method.output.required).toEqual(["ok", "message"])
      expect(method.output.additionalProperties).toBe(false)
      expect(typeof h.rpcRegistered[0].handlers.switchModel).toBe("function")
    } finally {
      await dispose()
    }
  })

  test("switches a child session and returns ok", async () => {
    const h = makeHarness()
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("schild")
      const result = await handler(h)({ sessionID: "schild", model: { providerID: "b", id: "z" } })
      expect(result.ok).toBe(true)
      expect(result.message).toContain("b/z")
      expect(h.switches.at(-1)).toEqual({
        sessionID: "schild",
        model: { providerID: "b", id: "z" },
      })
    } finally {
      await dispose()
    }
  })

  test("passes a variant through to switchModel", async () => {
    const h = makeHarness()
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("svariant")
      const result = await handler(h)({
        sessionID: "svariant",
        model: { providerID: "a", id: "x", variant: "high" },
      })
      expect(result.ok).toBe(true)
      expect(h.switches.at(-1)).toEqual({
        sessionID: "svariant",
        model: { providerID: "a", id: "x", variant: "high" },
      })
    } finally {
      await dispose()
    }
  })

  test("root, unknown and malformed input return ok:false without switching", async () => {
    const h = makeHarness()
    h.sessions.set("root", { id: "root", agent: "agent1" })
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("schild")
      const before = h.switches.length
      const unknown = await handler(h)({
        sessionID: "missing",
        model: { providerID: "a", id: "x" },
      })
      expect(unknown.ok).toBe(false)
      const root = await handler(h)({
        sessionID: "root",
        model: { providerID: "a", id: "x" },
      })
      expect(root.ok).toBe(false)
      for (const bad of [
        undefined,
        {},
        { sessionID: "root" },
        { sessionID: "   ", model: { providerID: "a", id: "x" } },
        { sessionID: "schild", model: { providerID: "a" } },
        { sessionID: "schild", model: { providerID: "", id: "x" } },
        { sessionID: "schild", model: { providerID: "   ", id: "x" } },
        { sessionID: "schild", model: { providerID: "a", id: "" } },
        { sessionID: "schild", model: { providerID: "a", id: "   " } },
        { sessionID: "schild", model: { providerID: "a/b", id: "x" } },
        { sessionID: "schild", model: { providerID: "a#b", id: "x" } },
        { sessionID: "schild", model: { providerID: "a", id: "x#y" } },
        { sessionID: "schild", model: { providerID: "a".repeat(257), id: "x" } },
        { sessionID: "schild", model: { providerID: "a", id: "x".repeat(257) } },
        { sessionID: "schild", model: { providerID: "a", id: "x", variant: "" } },
        { sessionID: "schild", model: { providerID: "a", id: "x", variant: 3 } },
      ]) {
        const res = await handler(h)(bad)
        expect(res.ok).toBe(false)
      }
      expect(h.switches).toHaveLength(before)
    } finally {
      await dispose()
    }
  })

  test("trims surrounding whitespace in sessionID, providerID and id", async () => {
    const h = makeHarness()
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("strim")
      const result = await handler(h)({
        sessionID: " strim ",
        model: { providerID: " a ", id: " x " },
      })
      expect(result.ok).toBe(true)
      expect(h.switches.at(-1)).toEqual({
        sessionID: "strim",
        model: { providerID: "a", id: "x" },
      })
    } finally {
      await dispose()
    }
  })

  test("a failed switch returns ok:false and leaves the plan unchanged", async () => {
    const h = makeHarness()
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("sfailmanual")
      const realSwitch = h.ctx.session.switchModel
      h.ctx.session.switchModel = async () => {
        throw new Error("provider down")
      }
      const result = await handler(h)({
        sessionID: "sfailmanual",
        model: { providerID: "a", id: "y" },
      })
      expect(result).toEqual({ ok: false, message: "provider down" })
      h.ctx.session.switchModel = realSwitch
      // The plan is still anchored on a/x, so a retry for a/x advances to a/y.
      const event: any = {
        sessionID: "sfailmanual",
        model: { providerID: "a", id: "x" },
        error: { type: "provider.internal", status: 500, message: "boom" },
      }
      await h.hooks.get("retry")(event)
      expect(event.decision).toEqual({ retry: true, delay: 0 })
      expect(h.switches.at(-1)).toEqual({
        sessionID: "sfailmanual",
        model: { providerID: "a", id: "y" },
      })
    } finally {
      await dispose()
    }
  })

  test("a manual switch to a higher tier sticks across the next prompt", async () => {
    const h = makeHarness()
    h.ctx.options.agents.agent1.tiers = [
      { name: "t1", startFrom: "first", cooldownSeconds: 60, models: ["a/x", "a/y"] },
      { name: "t2", startFrom: "first", models: ["b/z"] },
    ]
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("ssticky")
      const res = await handler(h)({
        sessionID: "ssticky",
        model: { providerID: "b", id: "z" },
      })
      expect(res.ok).toBe(true)
      const before = h.switches.length
      await h.hooks.get("prompt")({ sessionID: "ssticky" })
      expect(h.switches).toHaveLength(before)
      expect(h.switches.at(-1)).toEqual({
        sessionID: "ssticky",
        model: { providerID: "b", id: "z" },
      })
    } finally {
      await dispose()
    }
  })

  test("a failure after a sticky manual pick still advances and clears the hold", async () => {
    const h = makeHarness()
    h.ctx.options.agents.agent1.tiers = [
      { name: "t1", startFrom: "first", cooldownSeconds: 60, models: ["a/x"] },
      { name: "t2", startFrom: "first", models: ["b/z", "a/y"] },
    ]
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("sstickyfail")
      const res = await handler(h)({
        sessionID: "sstickyfail",
        model: { providerID: "b", id: "z" },
      })
      expect(res.ok).toBe(true)
      const retry: any = {
        sessionID: "sstickyfail",
        model: { providerID: "b", id: "z" },
        error: { type: "provider.internal", status: 500, message: "boom" },
      }
      await h.hooks.get("retry")(retry)
      expect(retry.decision).toEqual({ retry: true, delay: 0 })
      expect(h.switches.at(-1)).toEqual({
        sessionID: "sstickyfail",
        model: { providerID: "a", id: "y" },
      })
      // Failure rebuilt the plan without the sticky hold, so the next prompt
      // can return to the cooled-down lower tier.
      await h.hooks.get("prompt")({ sessionID: "sstickyfail" })
      expect(h.switches.at(-1)).toEqual({
        sessionID: "sstickyfail",
        model: { providerID: "a", id: "x" },
      })
    } finally {
      await dispose()
    }
  })

  test("manual pick in an open-circuit tier succeeds without touching the circuit", async () => {
    const h = makeHarness()
    h.storage.set("circuit/agent1/t1", { openUntil: Date.now() + 60000 })
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("scircuit")
      expect(h.switches.at(-1).model).toEqual({ providerID: "b", id: "z" })
      const circuitBefore = h.storage.get("circuit/agent1/t1")
      const res = await handler(h)({
        sessionID: "scircuit",
        model: { providerID: "a", id: "x" },
      })
      expect(res.ok).toBe(true)
      expect(h.switches.at(-1)).toEqual({
        sessionID: "scircuit",
        model: { providerID: "a", id: "x" },
      })
      expect(h.storage.get("circuit/agent1/t1")).toEqual(circuitBefore)
    } finally {
      await dispose()
    }
  })

  test("manual pick outside configured tiers works and is not reverted on prompt", async () => {
    const h = makeHarness()
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("soutside")
      const res = await handler(h)({
        sessionID: "soutside",
        model: { providerID: "c", id: "q" },
      })
      expect(res.ok).toBe(true)
      const before = h.switches.length
      await h.hooks.get("prompt")({ sessionID: "soutside" })
      expect(h.switches).toHaveLength(before)
      expect(h.switches.at(-1)).toEqual({
        sessionID: "soutside",
        model: { providerID: "c", id: "q" },
      })
    } finally {
      await dispose()
    }
  })

  test("manual switch creates a plan for a child session when none exists", async () => {
    const h = makeHarness()
    const dispose = await plugin.setup(h.ctx)
    try {
      h.sessions.set("sorphan", { id: "sorphan", parentID: "p", agent: "agent1" })
      const res = await handler(h)({
        sessionID: "sorphan",
        model: { providerID: "b", id: "z" },
      })
      expect(res.ok).toBe(true)
      const before = h.switches.length
      await h.hooks.get("prompt")({ sessionID: "sorphan" })
      expect(h.switches).toHaveLength(before)
      expect(h.switches.at(-1)).toEqual({
        sessionID: "sorphan",
        model: { providerID: "b", id: "z" },
      })
    } finally {
      await dispose()
    }
  })

  test("session.model.selected for the plugin's own manual switch is ignored", async () => {
    const h = makeHarness()
    const dispose = await plugin.setup(h.ctx)
    try {
      await h.created("sown")
      const session = h.sessions.get("sown")
      session.agent = undefined // skip re-anchoring so the plan stays on a/x
      const res = await handler(h)({
        sessionID: "sown",
        model: { providerID: "a", id: "y" },
      })
      expect(res.ok).toBe(true)
      h.push({
        type: "session.model.selected",
        data: { sessionID: "sown", model: { providerID: "a", id: "y" } },
      })
      // FIFO: the canary's created event is handled only after the own event.
      h.push({
        type: "session.created",
        data: { sessionID: "sowncanary", parentID: "p", agent: "agent1" },
      })
      await until(() => h.switches.some((s) => s.sessionID === "sowncanary"))
      session.agent = "agent1"
      const before = h.switches.length
      await h.hooks.get("prompt")({ sessionID: "sown" })
      // Plan still anchored on a/x, so the prompt restores it; had the own
      // event re-anchored the plan to a/y, no switch would happen here.
      expect(h.switches).toHaveLength(before + 1)
      expect(h.switches.at(-1)).toEqual({
        sessionID: "sown",
        model: { providerID: "a", id: "x" },
      })
    } finally {
      await dispose()
    }
  })
})
