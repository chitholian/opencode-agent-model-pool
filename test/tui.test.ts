import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileStore } from "../config-store"
import plugin, { runModelPoolEditor } from "../tui"

let dir: string
let path: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "amp-tui-"))
  path = join(dir, "agent-model-pool.json")
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const writeDoc = (doc: unknown) => writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`)
const readText = () => readFileSync(path, "utf8")
const readDoc = () => JSON.parse(readText())
const store = () => fileStore(path)

const liveModels = [
  { providerID: "a", id: "a/x", modelID: "x", name: "X", enabled: true },
  { providerID: "a", id: "a/y", modelID: "y", name: "Y", enabled: true },
  { providerID: "b", id: "b/z", modelID: "z", name: "Z", enabled: true },
]

const makeCtx = (models: unknown[] = liveModels) => {
  const selectQ: unknown[] = []
  const promptQ: unknown[] = []
  const confirmQ: boolean[] = []
  const calls = {
    selects: [] as any[],
    prompts: [] as any[],
    confirms: [] as any[],
    alerts: [] as any[],
    toasts: [] as any[],
  }
  const ctx: any = {
    ui: {
      dialog: {
        select: async (o: any) => {
          calls.selects.push(o)
          const next: any = selectQ.shift()
          // Function entries drive dialog actions mid-flow (shortcut tests).
          return typeof next === "function" ? next(o) : next
        },
        clear: () => {},
        prompt: async (o: any) => {
          calls.prompts.push(o)
          return promptQ.shift()
        },
        confirm: async (o: any) => {
          calls.confirms.push(o)
          return confirmQ.shift()
        },
        alert: async (o: any) => {
          calls.alerts.push(o)
        },
      },
      toast: {
        show: (o: any) => calls.toasts.push(o),
      },
    },
    data: {
      location: {
        model: {
          list: () => models,
          sync: async () => {},
        },
      },
    },
    keymap: {
      layer: (_factory: any) => {},
    },
  }
  return { ctx, calls, selectQ, promptQ, confirmQ }
}

describe("command registration", () => {
  test("registers model-pool as slash + palette command with no keybind", async () => {
    let factory: any
    const ctx: any = { keymap: { layer: (f: any) => (factory = f) } }
    await plugin.setup(ctx)
    const layer = factory()
    expect(layer.commands).toHaveLength(1)
    const cmd = layer.commands[0]
    expect(cmd.id).toBe("model-pool")
    expect(cmd.palette).toBe(true)
    expect(cmd.slash.name).toBe("model-pool")
    expect(cmd.bind).toBe(false)
  })
})

describe("top-level tiers", () => {
  test("add tier via prompt saves immediately", async () => {
    writeDoc({ tiers: { free: { models: ["a/x"] } }, agents: {} })
    const h = makeCtx()
    h.selectQ.push("__add_tier__", undefined) // main → add → main → exit
    h.promptQ.push("newtier")
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().tiers.newtier).toEqual({ models: [] })
    expect(h.calls.toasts.some((t) => t.variant === "success")).toBe(true)
  })

  test("duplicate tier name is rejected and file untouched", async () => {
    writeDoc({ tiers: { free: { models: ["a/x"] } } })
    const before = readText()
    const h = makeCtx()
    h.selectQ.push("__add_tier__", undefined)
    h.promptQ.push("free")
    await runModelPoolEditor(h.ctx, store())
    expect(readText()).toBe(before)
    expect(h.calls.toasts.some((t) => t.variant === "error" || t.variant === "warning")).toBe(true)
  })

  test("add model via live picker", async () => {
    writeDoc({ tiers: { free: { models: ["a/x"] } } })
    const h = makeCtx()
    h.selectQ.push("tier:free", "__add_model__", "b/z", undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().tiers.free.models).toEqual(["a/x", "b/z"])
    // picker was offered the live models with a searchable select
    const picker = h.calls.selects.find((s) => s.options?.some((o: any) => o.value === "b/z"))
    expect(picker).toBeDefined()
  })

  test("duplicate model from picker is rejected, file untouched", async () => {
    writeDoc({ tiers: { free: { models: ["a/x"] } } })
    const before = readText()
    const h = makeCtx()
    h.selectQ.push("tier:free", "__add_model__", "a/x", undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    expect(readText()).toBe(before)
    expect(h.calls.toasts.some((t) => t.variant === "error" || t.variant === "warning")).toBe(true)
  })

  test("removing the last model warns that the tier becomes inactive", async () => {
    writeDoc({ tiers: { free: { models: ["a/x"] } } })
    const h = makeCtx()
    h.selectQ.push("tier:free", "model:a/x", undefined, undefined)
    h.confirmQ.push(true)
    await runModelPoolEditor(h.ctx, store())
    expect(h.calls.confirms[0].message.toLowerCase()).toContain("last")
    expect(readDoc().tiers.free.models).toEqual([])
  })

  test("delete tier warning names referencing agents and who is unaffected", async () => {
    writeDoc({
      tiers: { free: { models: ["a/x"] }, paid: { models: ["b/z"] } },
      agents: {
        inheritAgent: { tiers: [{ name: "free" }] },
        ownAgent: { tiers: [{ name: "free", models: ["a/y"] }] },
      },
    })
    const h = makeCtx()
    h.selectQ.push("tier:free", "__delete_tier__", undefined, undefined)
    h.confirmQ.push(true)
    await runModelPoolEditor(h.ctx, store())
    const msg = h.calls.confirms[0].message
    expect(msg).toContain("inheritAgent")
    expect(msg).toContain("ownAgent")
    expect(msg.toLowerCase()).toContain("unaffected")
    const saved = readDoc()
    expect(saved.tiers.free).toBeUndefined()
    expect(saved.tiers.paid).toEqual({ models: ["b/z"] })
    expect(saved.agents.ownAgent.tiers[0].models).toEqual(["a/y"])
  })
})

describe("per-agent editing", () => {
  const agentFlow = (h: ReturnType<typeof makeCtx>, pickerValue: string) =>
    h.selectQ.push(
      "__agents__",
      "agent:build",
      "agentTier:0",
      "__add_model__",
      pickerValue,
      undefined, // agent tier view → back
      undefined, // agent view → back
      undefined, // agents menu → back
      undefined, // main → exit
    )

  test("agent without own models: add lands in addModels, nothing materialized", async () => {
    writeDoc({
      tiers: { free: { models: ["a/x"] } },
      agents: { build: { tiers: [{ name: "free" }] } },
    })
    const h = makeCtx()
    agentFlow(h, "b/z")
    await runModelPoolEditor(h.ctx, store())
    const entry = readDoc().agents.build.tiers[0]
    expect(entry.addModels).toEqual(["b/z"])
    expect(entry.models).toBeUndefined()
  })

  test("agent with own models: add lands in own models list", async () => {
    writeDoc({
      tiers: { free: { models: ["a/x"] } },
      agents: { build: { tiers: [{ name: "free", models: ["a/x"] }] } },
    })
    const h = makeCtx()
    agentFlow(h, "a/y")
    await runModelPoolEditor(h.ctx, store())
    const entry = readDoc().agents.build.tiers[0]
    expect(entry.models).toEqual(["a/x", "a/y"])
    expect(entry.addModels).toBeUndefined()
  })

  test("removing an inherited model for an agent records skipModels", async () => {
    writeDoc({
      tiers: { free: { models: ["a/x", "a/y"] } },
      agents: { build: { tiers: [{ name: "free" }] } },
    })
    const h = makeCtx()
    h.selectQ.push(
      "__agents__",
      "agent:build",
      "agentTier:0",
      "inherited:a/x",
      undefined,
      undefined,
      undefined,
      undefined,
    )
    h.confirmQ.push(true)
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().agents.build.tiers[0].skipModels).toEqual(["a/x"])
  })

  test("removing the last own model warns it reverts to inheriting", async () => {
    writeDoc({
      tiers: { free: { models: ["a/y"] } },
      agents: { build: { tiers: [{ name: "free", models: ["a/x"] }] } },
    })
    const h = makeCtx()
    h.selectQ.push(
      "__agents__",
      "agent:build",
      "agentTier:0",
      "own:a/x",
      undefined,
      undefined,
      undefined,
      undefined,
    )
    h.confirmQ.push(true)
    await runModelPoolEditor(h.ctx, store())
    expect(h.calls.confirms[0].message.toLowerCase()).toContain("inherit")
    expect(readDoc().agents.build.tiers[0].models).toBeUndefined()
  })

  test("add tier reference appends a bare {name} entry to the agent ladder", async () => {
    writeDoc({
      tiers: { free: { models: ["a/x"] }, paid: { models: ["b/z"] } },
      agents: { build: { tiers: [{ name: "free" }] } },
    })
    const h = makeCtx()
    h.selectQ.push(
      "__agents__",
      "agent:build",
      "__add_agent_tier__",
      "paid",
      undefined,
      undefined,
      undefined,
    )
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().agents.build.tiers).toEqual([{ name: "free" }, { name: "paid" }])
  })
})

describe("model list reordering — no move rows", () => {
  const triggerOn = (bind: string, value: string) => (o: any) => {
    o.actions.find((a: any) => a.bind === bind)?.onTrigger(value)
    return undefined
  }
  const noMoveRows = (options: any[]) => {
    const values = options.map((o) => o.value)
    const titles = options.map((o) => o.title)
    expect(values.some((v: string) => v.startsWith("move-up:") || v.startsWith("move-down:"))).toBe(false)
    expect(titles.some((t: string) => t.startsWith("Move up:") || t.startsWith("Move down:"))).toBe(false)
  }

  test("top-level: no move rows; model and Add/Delete rows still present", async () => {
    writeDoc({ tiers: { free: { models: ["a/x", "a/y", "b/z"] } }, agents: {} })
    const h = makeCtx()
    h.selectQ.push("tier:free", undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    const tierDialog = h.calls.selects.find((s) => s.options?.some((o: any) => o.value === "model:a/x"))
    expect(tierDialog).toBeDefined()
    noMoveRows(tierDialog.options)
    const values = tierDialog.options.map((o: any) => o.value)
    expect(values).toContain("model:a/x")
    expect(values).toContain("model:a/y")
    expect(values).toContain("model:b/z")
    expect(values).toContain("__add_model__")
    expect(values).toContain("__delete_tier__")
  })

  test("per-agent own models: no move rows; own rows still present", async () => {
    writeDoc({
      tiers: { free: { models: ["b/z"] } },
      agents: { build: { tiers: [{ name: "free", models: ["a/x", "a/y", "b/z"] }] } },
    })
    const h = makeCtx()
    h.selectQ.push("__agents__", "agent:build", "agentTier:0", undefined, undefined, undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    const tierDialog = h.calls.selects.find((s) => s.options?.some((o: any) => o.value === "own:a/x"))
    expect(tierDialog).toBeDefined()
    noMoveRows(tierDialog.options)
    const values = tierDialog.options.map((o: any) => o.value)
    expect(values).toContain("own:a/x")
    expect(values).toContain("own:a/y")
    expect(values).toContain("own:b/z")
    expect(values).toContain("__add_model__")
  })

  test("per-agent addModels/inherited: no move rows anywhere; added/inherited/skipped rows present", async () => {
    writeDoc({
      tiers: { free: { models: ["a/x", "a/y"] } },
      agents: { build: { tiers: [{ name: "free", addModels: ["b/z", "b/w"], skipModels: ["a/y"] }] } },
    })
    const h = makeCtx()
    h.selectQ.push("__agents__", "agent:build", "agentTier:0", undefined, undefined, undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    const tierDialog = h.calls.selects.find((s) => s.options?.some((o: any) => o.value === "inherited:a/x"))
    expect(tierDialog).toBeDefined()
    noMoveRows(tierDialog.options)
    const values = tierDialog.options.map((o: any) => o.value)
    expect(values).toContain("added:b/z")
    expect(values).toContain("added:b/w")
    expect(values).toContain("inherited:a/x")
    expect(values).toContain("skipped:a/y")
  })

  test("forged move-up value at top level: no mutation, file untouched", async () => {
    writeDoc({ tiers: { free: { models: ["a/x", "a/y", "b/z"] } }, agents: {} })
    const before = readText()
    const h = makeCtx()
    h.selectQ.push("tier:free", "move-up:a/y", undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    expect(readText()).toBe(before)
  })

  test("forged move-up:own value per-agent: no mutation, file untouched", async () => {
    writeDoc({
      tiers: { free: { models: ["b/z"] } },
      agents: { build: { tiers: [{ name: "free", models: ["a/x", "a/y", "b/z"] }] } },
    })
    const before = readText()
    const h = makeCtx()
    h.selectQ.push("__agents__", "agent:build", "agentTier:0", "move-up:own:b/z", undefined, undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    expect(readText()).toBe(before)
  })

  test("shortcut moves compose: ctrl+up then ctrl+down restores order", async () => {
    writeDoc({ tiers: { free: { models: ["a/x", "a/y", "b/z"] } }, agents: {} })
    const h = makeCtx()
    h.selectQ.push("tier:free", triggerOn("ctrl+up", "model:a/y"), triggerOn("ctrl+down", "model:a/y"), undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().tiers.free.models).toEqual(["a/x", "a/y", "b/z"])
  })
})

describe("shortcut-key reordering (footer actions)", () => {
  const triggerOn = (bind: string, value: string) => (o: any) => {
    o.actions.find((a: any) => a.bind === bind)?.onTrigger(value)
    return undefined
  }

  test("top-level tier dialog registers ctrl+up/ctrl+down actions; main tiers dialog has none", async () => {
    writeDoc({ tiers: { free: { models: ["a/x", "a/y"] } }, agents: {} })
    const h = makeCtx()
    h.selectQ.push("tier:free", undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    expect(h.calls.selects[0].actions).toBeUndefined()
    const tierDialog = h.calls.selects.find((s) => s.options?.some((o: any) => o.value === "model:a/x"))
    expect(tierDialog.actions.map((a: any) => a.bind)).toEqual(["ctrl+up", "ctrl+down"])
    expect(tierDialog.actions.every((a: any) => a.selection === "required")).toBe(true)
  })

  test("top-level: ctrl+up on the selected middle model swaps and saves", async () => {
    writeDoc({ tiers: { free: { models: ["a/x", "a/y", "b/z"] } }, agents: {} })
    const h = makeCtx()
    h.selectQ.push("tier:free", triggerOn("ctrl+up", "model:a/y"), undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().tiers.free.models).toEqual(["a/y", "a/x", "b/z"])
    expect(h.calls.toasts.some((t) => t.variant === "success")).toBe(true)
  })

  test("top-level: boundary shortcut (first item up) is a no-op, file untouched", async () => {
    writeDoc({ tiers: { free: { models: ["a/x", "a/y"] } }, agents: {} })
    const before = readText()
    const h = makeCtx()
    h.selectQ.push("tier:free", triggerOn("ctrl+up", "model:a/x"), undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    expect(readText()).toBe(before)
  })

  test("per-agent own models: ctrl+down on selected own model persists in models[]", async () => {
    writeDoc({
      tiers: { free: { models: ["b/z"] } },
      agents: { build: { tiers: [{ name: "free", models: ["a/x", "a/y", "b/z"] }] } },
    })
    const h = makeCtx()
    h.selectQ.push(
      "__agents__",
      "agent:build",
      "agentTier:0",
      triggerOn("ctrl+down", "own:a/x"),
      undefined,
      undefined,
      undefined,
      undefined,
    )
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().agents.build.tiers[0].models).toEqual(["a/y", "a/x", "b/z"])
  })

  test("per-agent addModels: ctrl+up on selected added model persists in addModels[]", async () => {
    writeDoc({
      tiers: { free: { models: ["a/y"] } },
      agents: { build: { tiers: [{ name: "free", addModels: ["a/x", "b/z"] }] } },
    })
    const h = makeCtx()
    h.selectQ.push(
      "__agents__",
      "agent:build",
      "agentTier:0",
      triggerOn("ctrl+up", "added:b/z"),
      undefined,
      undefined,
      undefined,
      undefined,
    )
    await runModelPoolEditor(h.ctx, store())
    const entry = readDoc().agents.build.tiers[0]
    expect(entry.addModels).toEqual(["b/z", "a/x"])
    expect(entry.models).toBeUndefined()
  })

  test("inherited/skipModels shortcut values are ignored (no save, nothing materialized)", async () => {
    writeDoc({
      tiers: { free: { models: ["a/x", "a/y"] } },
      agents: { build: { tiers: [{ name: "free", addModels: ["b/z"], skipModels: ["a/y"] }] } },
    })
    const before = readText()
    const h = makeCtx()
    h.selectQ.push(
      "__agents__",
      "agent:build",
      "agentTier:0",
      (o: any) => {
        o.actions.find((a: any) => a.bind === "ctrl+down")?.onTrigger("inherited:a/x")
        o.actions.find((a: any) => a.bind === "ctrl+up")?.onTrigger("skipped:a/y")
        return undefined
      },
      undefined,
      undefined,
      undefined,
    )
    await runModelPoolEditor(h.ctx, store())
    expect(readText()).toBe(before)
    expect(readDoc().agents.build.tiers[0].models).toBeUndefined()
  })

  test("agent tier ladder: ctrl+up on the selected tier swaps tiers[] order and saves", async () => {
    writeDoc({
      tiers: { free: { models: ["a/x"] }, paid: { models: ["b/z"] }, cheap: { models: ["a/y"] } },
      agents: { build: { tiers: [{ name: "free" }, { name: "paid" }, { name: "cheap" }] } },
    })
    const h = makeCtx()
    h.selectQ.push(
      "__agents__",
      "agent:build",
      triggerOn("ctrl+up", "agentTier:1"),
      undefined,
      undefined,
      undefined,
    )
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().agents.build.tiers.map((t: any) => t.name)).toEqual(["paid", "free", "cheap"])
    expect(h.calls.toasts.some((t) => t.variant === "success")).toBe(true)
  })
})

describe("aborts are no-ops", () => {
  test("backing out of the main menu changes nothing", async () => {
    writeDoc({ tiers: { free: { models: ["a/x"] } } })
    const before = readText()
    const h = makeCtx()
    h.selectQ.push(undefined)
    await runModelPoolEditor(h.ctx, store())
    expect(readText()).toBe(before)
    expect(h.calls.prompts).toHaveLength(0)
  })

  test("aborting the model picker changes nothing", async () => {
    writeDoc({ tiers: { free: { models: ["a/x"] } } })
    const before = readText()
    const h = makeCtx()
    h.selectQ.push("tier:free", "__add_model__", undefined, undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    expect(readText()).toBe(before)
  })
})

describe("model-switch toast subscription", () => {
  test("switch event is shown via ui.toast.show with the event payload", async () => {
    const h = makeCtx()
    const handlers: Record<string, any> = {}
    const rpcDefs: any[] = []
    h.ctx.client = {
      rpc: (definition: any) => {
        rpcDefs.push(definition)
        return {
          events: {
            on: (name: string, handler: any) => {
              handlers[name] = handler
              return () => delete handlers[name]
            },
          },
        }
      },
    }
    await plugin.setup(h.ctx)
    expect(rpcDefs[0]?.id).toBe("agent-model-pool")
    expect(typeof handlers.switch).toBe("function")
    handlers.switch({
      data: {
        title: "Model pool",
        message: "a/x → a/y (provider.internal 504 down)",
        variant: "warning",
        duration: 5000,
        sessionID: "s1",
      },
    })
    expect(h.calls.toasts).toEqual([
      {
        title: "Model pool",
        message: "a/x → a/y (provider.internal 504 down)",
        variant: "warning",
        duration: 5000,
        sessionID: "s1",
      },
    ])
  })

  test("rpc unavailable/throwing still registers the editor command", async () => {
    let factory: any
    const ctxThrowing: any = {
      keymap: { layer: (f: any) => (factory = f) },
      client: {
        rpc: () => {
          throw new Error("rpc unavailable")
        },
      },
      ui: { toast: { show: () => {} } },
    }
    await plugin.setup(ctxThrowing)
    expect(factory()).toMatchObject({ commands: [{ id: "model-pool" }] })

    factory = undefined
    const ctxAbsent: any = { keymap: { layer: (f: any) => (factory = f) } }
    await plugin.setup(ctxAbsent)
    expect(factory()).toMatchObject({ commands: [{ id: "model-pool" }] })
  })
})

describe("failure surfacing", () => {
  test("a failing store load shows an alert instead of crashing", async () => {
    const h = makeCtx()
    const broken = {
      load: () => {
        throw new Error("fs blocked")
      },
      save: () => {},
    }
    await runModelPoolEditor(h.ctx, broken as any)
    expect(h.calls.alerts).toHaveLength(1)
    expect(h.calls.alerts[0].message).toContain("fs blocked")
  })
})
