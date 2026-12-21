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

const triggerOn = (bind: string, value: string) => (o: any) => {
  o.actions.find((a: any) => a.bind === bind)?.onTrigger(value)
  return undefined
}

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
    syncs: 0,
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
          sync: async () => {
            calls.syncs++
          },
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

  test("add multiple models via live picker", async () => {
    writeDoc({ tiers: { free: { models: ["a/x"] } } })
    const h = makeCtx()
    h.selectQ.push("tier:free", "__add_model__", "a/y", "b/z", undefined)
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().tiers.free.models).toEqual(["a/x", "a/y", "b/z"])
    const pickers = h.calls.selects.filter((s) => s.options?.some((o: any) => o.value === "b/z"))
    expect(pickers.length).toBeGreaterThanOrEqual(3)
    const confirmed = pickers[pickers.length - 1]
    expect(confirmed.options.some((o: any) => o.value === "__done__")).toBe(false)
    expect(confirmed.options.find((o: any) => o.value === "a/y").title).toContain("✓")
    expect(confirmed.options.find((o: any) => o.value === "b/z").title).toContain("✓")
    expect(confirmed.search("b/z", confirmed.options).map((o: any) => o.value)).toEqual(["b/z"])
  })

  test("picker ctrl+a/ctrl+r shortcuts add and remove highlighted models", async () => {
    writeDoc({ tiers: { free: { models: ["a/x"] } } })
    const h = makeCtx()
    h.selectQ.push(
      "tier:free",
      "__add_model__",
      triggerOn("ctrl+a", "a/y"),
      triggerOn("ctrl+a", "b/z"),
      triggerOn("ctrl+r", "a/y"),
      undefined,
    )
    h.confirmQ.push(true)
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().tiers.free.models).toEqual(["a/x", "b/z"])
    expect(h.calls.confirms[0].message).toContain("a/y")
    const pickers = h.calls.selects.filter((s) => s.options?.some((o: any) => o.value === "b/z"))
    const picker = pickers[pickers.length - 1]
    expect(picker.actions.map((a: any) => a.bind)).toEqual(["ctrl+a", "ctrl+r"])
    expect(picker.options.find((o: any) => o.value === "b/z").title).toContain("✓")
    expect(picker.options.find((o: any) => o.value === "a/y").title).not.toContain("✓")
  })

  test("duplicate model from picker is rejected, file untouched", async () => {
    writeDoc({ tiers: { free: { models: ["a/x"] } } })
    const before = readText()
    const h = makeCtx()
    h.selectQ.push("tier:free", "__add_model__", "a/x", undefined)
    await runModelPoolEditor(h.ctx, store())
    expect(readText()).toBe(before)
    expect(h.calls.toasts.some((t) => t.variant === "error" || t.variant === "warning")).toBe(true)
  })

  test("a duplicate after an immediate add keeps the earlier add", async () => {
    writeDoc({ tiers: { free: { models: ["a/x"] } } })
    const h = makeCtx()
    h.selectQ.push("tier:free", "__add_model__", "a/y", "a/x", undefined)
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().tiers.free.models).toEqual(["a/x", "a/y"])
    expect(h.calls.toasts.some((t) => t.variant === "error")).toBe(true)
  })

  test("no live model list: prompt accepts comma-separated refs", async () => {
    writeDoc({ tiers: { free: { models: [] } }, agents: {} })
    const h = makeCtx([])
    h.selectQ.push("tier:free", "__add_model__", undefined)
    h.promptQ.push("a/x, b/z")
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().tiers.free.models).toEqual(["a/x", "b/z"])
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
      undefined, // picker → back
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

  test("agent without own models: multiple adds land in addModels in selection order", async () => {
    writeDoc({
      tiers: { free: { models: ["a/x"] } },
      agents: { build: { tiers: [{ name: "free" }] } },
    })
    const h = makeCtx()
    h.selectQ.push(
      "__agents__",
      "agent:build",
      "agentTier:0",
      "__add_model__",
      "b/z",
      "a/y",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    )
    await runModelPoolEditor(h.ctx, store())
    const entry = readDoc().agents.build.tiers[0]
    expect(entry.addModels).toEqual(["b/z", "a/y"])
    expect(entry.models).toBeUndefined()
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

  test("string tier entry: editing a prop converts it to a {name} object first", async () => {
    writeDoc({
      tiers: { free: { models: ["a/x"] } },
      agents: { build: { tiers: ["free"] } },
    })
    const h = makeCtx()
    h.selectQ.push(
      "__agents__",
      "agent:build",
      "agentTier:0",
      "prop:startFrom",
      "first",
      undefined, // agent tier view → back
      undefined, // agent view → back
      undefined, // agents menu → back
      undefined, // main → exit
    )
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().agents.build.tiers[0]).toEqual({ name: "free", startFrom: "first" })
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

  test("top-level tier dialog registers ctrl+up/ctrl+down/ctrl+r actions; main tiers dialog has none", async () => {
    writeDoc({ tiers: { free: { models: ["a/x", "a/y"] } }, agents: {} })
    const h = makeCtx()
    h.selectQ.push("tier:free", undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    expect(h.calls.selects[0].actions).toBeUndefined()
    const tierDialog = h.calls.selects.find((s) => s.options?.some((o: any) => o.value === "model:a/x"))
    expect(tierDialog.actions.map((a: any) => a.bind)).toEqual(["ctrl+up", "ctrl+down", "ctrl+r"])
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

describe("remove shortcut in existing model lists", () => {
  test("top-level tier dialog ctrl+r removes the highlighted model after confirmation", async () => {
    writeDoc({ tiers: { free: { models: ["a/x", "a/y"] } }, agents: {} })
    const h = makeCtx()
    h.selectQ.push("tier:free", triggerOn("ctrl+r", "model:a/y"), undefined, undefined)
    h.confirmQ.push(true)
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().tiers.free.models).toEqual(["a/x"])
    expect(h.calls.confirms[0].message).toContain("a/y")
  })

  test("top-level tier dialog ctrl+r on the last model keeps the last-model warning", async () => {
    writeDoc({ tiers: { free: { models: ["a/x"] } }, agents: {} })
    const h = makeCtx()
    h.selectQ.push("tier:free", triggerOn("ctrl+r", "model:a/x"), undefined, undefined)
    h.confirmQ.push(false)
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().tiers.free.models).toEqual(["a/x"])
    expect(h.calls.confirms[0].message.toLowerCase()).toContain("last")
  })

  test("agent tier dialog ctrl+r removes own/added rows and skips inherited rows", async () => {
    writeDoc({
      tiers: { free: { models: ["a/x"] } },
      agents: { build: { tiers: [{ name: "free", addModels: ["b/z"] }] } },
    })
    const h = makeCtx()
    h.selectQ.push(
      "__agents__",
      "agent:build",
      "agentTier:0",
      triggerOn("ctrl+r", "inherited:a/x"),
      triggerOn("ctrl+r", "added:b/z"),
      undefined,
      undefined,
      undefined,
      undefined,
    )
    h.confirmQ.push(true, true)
    await runModelPoolEditor(h.ctx, store())
    const entryDialog = h.calls.selects.find((s) => s.options?.some((o: any) => o.value === "added:b/z"))
    expect(entryDialog.actions.map((a: any) => a.bind)).toEqual(["ctrl+up", "ctrl+down", "ctrl+r"])
    const entry = readDoc().agents.build.tiers[0]
    expect(entry.skipModels).toEqual(["a/x"])
    expect(entry.addModels).toBeUndefined()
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

describe("tier property editing (startFrom/cooldownSeconds/disabled)", () => {
  const optTitle = (h: any, value: string, last = false) => {
    const ds = h.calls.selects.filter((s: any) => s.options?.some((o: any) => o.value === value))
    const d = last ? ds[ds.length - 1] : ds[0]
    return d?.options.find((o: any) => o.value === value)?.title
  }
  // main → agents → agent:build → agentTier:0
  const toAgentTier = (h: any) => h.selectQ.push("__agents__", "agent:build", "agentTier:0")

  test("top-level: property rows show stored values and defaults", async () => {
    writeDoc({ tiers: { free: { models: ["a/x"], startFrom: "first", cooldownSeconds: 300 } }, agents: {} })
    const h = makeCtx()
    h.selectQ.push("tier:free", undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    expect(optTitle(h, "prop:startFrom")).toBe("startFrom: first")
    expect(optTitle(h, "prop:cooldownSeconds")).toBe("cooldownSeconds: 300")
    expect(optTitle(h, "prop:disabled")).toBe("disabled: false (default)")
  })

  test("top-level: set startFrom=first persists and toasts field+value", async () => {
    writeDoc({ tiers: { free: { models: ["a/x"] } }, agents: {} })
    const h = makeCtx()
    h.selectQ.push("tier:free", "prop:startFrom", "first", undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().tiers.free.startFrom).toBe("first")
    expect(h.calls.toasts.some((t: any) => t.variant === "success" && t.message.includes("startFrom"))).toBe(true)
  })

  test("top-level: clear startFrom removes the key", async () => {
    writeDoc({ tiers: { free: { models: ["a/x"], startFrom: "first" } }, agents: {} })
    const h = makeCtx()
    h.selectQ.push("tier:free", "prop:startFrom", "__clear__", undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    expect("startFrom" in readDoc().tiers.free).toBe(false)
  })

  test("top-level: startFrom sub-dialog has no Clear when key absent; cancel is a no-op", async () => {
    writeDoc({ tiers: { free: { models: ["a/x"] } }, agents: {} })
    const before = readText()
    const h = makeCtx()
    h.selectQ.push("tier:free", "prop:startFrom", undefined, undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    const sub = h.calls.selects.find((s: any) => s.title === "startFrom")
    expect(sub.options.map((o: any) => o.value)).toEqual(["random", "first"])
    expect(readText()).toBe(before)
  })

  test("top-level: set cooldownSeconds=120 persists via prompt", async () => {
    writeDoc({ tiers: { free: { models: ["a/x"] } }, agents: {} })
    const h = makeCtx()
    h.selectQ.push("tier:free", "prop:cooldownSeconds", "__set__", undefined, undefined)
    h.promptQ.push("120")
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().tiers.free.cooldownSeconds).toBe(120)
    expect(h.calls.prompts[0].title).toBe("cooldownSeconds")
  })

  test("top-level: cooldownSeconds 0 is a valid explicit value", async () => {
    writeDoc({ tiers: { free: { models: ["a/x"] } }, agents: {} })
    const h = makeCtx()
    h.selectQ.push("tier:free", "prop:cooldownSeconds", "__set__", undefined, undefined)
    h.promptQ.push("0")
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().tiers.free.cooldownSeconds).toBe(0)
    expect("cooldownSeconds" in readDoc().tiers.free).toBe(true)
  })

  test("top-level: clear cooldownSeconds removes the key", async () => {
    writeDoc({ tiers: { free: { models: ["a/x"], cooldownSeconds: 300 } }, agents: {} })
    const h = makeCtx()
    h.selectQ.push("tier:free", "prop:cooldownSeconds", "__clear__", undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    expect("cooldownSeconds" in readDoc().tiers.free).toBe(false)
  })

  test("invalid cooldown prompts alert, no save, file byte-identical", async () => {
    for (const bad of ["abc", "-1", "", "Infinity", "1e999"]) {
      writeDoc({ tiers: { free: { models: ["a/x"] } }, agents: {} })
      const before = readText()
      const h = makeCtx()
      h.selectQ.push("tier:free", "prop:cooldownSeconds", "__set__", undefined, undefined)
      h.promptQ.push(bad)
      await runModelPoolEditor(h.ctx, store())
      expect(readText()).toBe(before)
      expect(h.calls.alerts.some((a: any) => a.message.includes("cooldownSeconds"))).toBe(true)
    }
  })

  test("cancelled cooldown prompt is a silent no-op", async () => {
    writeDoc({ tiers: { free: { models: ["a/x"], cooldownSeconds: 300 } }, agents: {} })
    const before = readText()
    const h = makeCtx()
    h.selectQ.push("tier:free", "prop:cooldownSeconds", "__set__", undefined, undefined)
    h.promptQ.push(undefined)
    await runModelPoolEditor(h.ctx, store())
    expect(readText()).toBe(before)
    expect(h.calls.alerts).toHaveLength(0)
  })

  test("top-level: set disabled=true persists", async () => {
    writeDoc({ tiers: { free: { models: ["a/x"] } }, agents: {} })
    const h = makeCtx()
    h.selectQ.push("tier:free", "prop:disabled", "true", undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().tiers.free.disabled).toBe(true)
    expect(h.calls.toasts.some((t: any) => t.variant === "success" && t.message.includes("disabled"))).toBe(true)
  })

  test("per-agent: absent own keys show inherited/default labels", async () => {
    writeDoc({
      tiers: { free: { models: ["a/x"], startFrom: "random", cooldownSeconds: 300 } },
      agents: { build: { tiers: [{ name: "free" }] } },
    })
    const h = makeCtx()
    toAgentTier(h)
    h.selectQ.push(undefined, undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    expect(optTitle(h, "prop:startFrom")).toBe("startFrom: random (inherited)")
    expect(optTitle(h, "prop:cooldownSeconds")).toBe("cooldownSeconds: 300 (inherited)")
    expect(optTitle(h, "prop:disabled")).toBe("disabled: false (default)")
  })

  test("per-agent: set startFrom writes OWN key overriding inherited", async () => {
    writeDoc({
      tiers: { free: { models: ["a/x"], startFrom: "random" } },
      agents: { build: { tiers: [{ name: "free" }] } },
    })
    const h = makeCtx()
    toAgentTier(h)
    h.selectQ.push("prop:startFrom", "first", undefined, undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().agents.build.tiers[0].startFrom).toBe("first")
    expect(readDoc().tiers.free.startFrom).toBe("random")
  })

  test("per-agent: cooldownSeconds 0 persists as own 0 (prompt prefilled with inherited)", async () => {
    writeDoc({
      tiers: { free: { models: ["a/x"], cooldownSeconds: 300 } },
      agents: { build: { tiers: [{ name: "free" }] } },
    })
    const h = makeCtx()
    toAgentTier(h)
    h.selectQ.push("prop:cooldownSeconds", "__set__", undefined, undefined, undefined)
    h.promptQ.push("0")
    await runModelPoolEditor(h.ctx, store())
    const entry = readDoc().agents.build.tiers[0]
    expect(entry.cooldownSeconds).toBe(0)
    expect("cooldownSeconds" in entry).toBe(true)
    expect(h.calls.prompts[0].value).toBe("300")
  })

  test("per-agent: clear cooldownSeconds deletes own key, inherited label returns", async () => {
    writeDoc({
      tiers: { free: { models: ["a/x"], cooldownSeconds: 300 } },
      agents: { build: { tiers: [{ name: "free", cooldownSeconds: 5 }] } },
    })
    const h = makeCtx()
    toAgentTier(h)
    h.selectQ.push("prop:cooldownSeconds", "__clear__", undefined, undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    expect("cooldownSeconds" in readDoc().agents.build.tiers[0]).toBe(false)
    expect(optTitle(h, "prop:cooldownSeconds", true)).toBe("cooldownSeconds: 300 (inherited)")
  })

  test("per-agent: set disabled=true writes own key", async () => {
    writeDoc({
      tiers: { free: { models: ["a/x"] } },
      agents: { build: { tiers: [{ name: "free" }] } },
    })
    const h = makeCtx()
    toAgentTier(h)
    h.selectQ.push("prop:disabled", "true", undefined, undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().agents.build.tiers[0].disabled).toBe(true)
  })
})

describe("default tiers", () => {

  test("main menu shows Default tiers with its entry count", async () => {
    writeDoc({
      tiers: { free: { models: ["a/x"] }, paid: { models: ["b/z"] } },
      defaultTiers: [{ name: "free" }, { name: "paid" }],
    })
    const h = makeCtx()
    h.selectQ.push(undefined)
    await runModelPoolEditor(h.ctx, store())
    const row = h.calls.selects[0].options.find((o: any) => o.value === "__defaults__")
    expect(row?.title).toContain("Default tiers")
    expect(row?.title).toContain("2")
  })

  test("main menu shows (none) when defaultTiers is unset", async () => {
    writeDoc({ tiers: { free: { models: ["a/x"] } } })
    const h = makeCtx()
    h.selectQ.push(undefined)
    await runModelPoolEditor(h.ctx, store())
    const row = h.calls.selects[0].options.find((o: any) => o.value === "__defaults__")
    expect(row?.title.toLowerCase()).toContain("none")
  })

  test("add tier reference appends to defaultTiers", async () => {
    writeDoc({
      tiers: { free: { models: ["a/x"] }, paid: { models: ["b/z"] } },
      defaultTiers: [{ name: "free" }],
    })
    const h = makeCtx()
    h.selectQ.push("__defaults__", "__add_default_tier__", "paid", undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().defaultTiers).toEqual([{ name: "free" }, { name: "paid" }])
  })

  test("removing the last default tier leaves an explicit empty array", async () => {
    writeDoc({ tiers: { free: { models: ["a/x"] } }, defaultTiers: [{ name: "free" }] })
    const h = makeCtx()
    h.selectQ.push("__defaults__", "defaultTier:0", "__remove_ladder_tier__", undefined, undefined, undefined)
    h.confirmQ.push(true)
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().defaultTiers).toEqual([])
  })

  test("move shortcut reorders defaultTiers", async () => {
    writeDoc({
      tiers: { free: { models: ["a/x"] }, paid: { models: ["b/z"] } },
      defaultTiers: [{ name: "free" }, { name: "paid" }],
    })
    const h = makeCtx()
    h.selectQ.push("__defaults__", triggerOn("ctrl+up", "defaultTier:1"), undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().defaultTiers.map((t: any) => t.name)).toEqual(["paid", "free"])
  })

  test("editing a default entry's prop materializes the string and saves", async () => {
    writeDoc({ tiers: { free: { models: ["a/x"] } }, defaultTiers: ["free"] })
    const h = makeCtx()
    h.selectQ.push("__defaults__", "defaultTier:0", "prop:startFrom", "first", undefined, undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().defaultTiers[0]).toEqual({ name: "free", startFrom: "first" })
  })

  test("adding a model to a default entry without own models lands in addModels", async () => {
    writeDoc({ tiers: { free: { models: ["a/x"] } }, defaultTiers: [{ name: "free" }] })
    const h = makeCtx()
    h.selectQ.push("__defaults__", "defaultTier:0", "__add_model__", "b/z", undefined, undefined, undefined, undefined)
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().defaultTiers[0].addModels).toEqual(["b/z"])
  })
})

describe("agent management", () => {
  test("empty agents map still offers Add agent and creates a { tiers: [] } agent", async () => {
    writeDoc({ tiers: { free: { models: ["a/x"] } }, agents: {} })
    const h = makeCtx()
    h.selectQ.push("__agents__", "__add_agent__", undefined, undefined, undefined)
    h.promptQ.push("build")
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().agents.build).toEqual({ tiers: [] })
    expect(h.calls.prompts[0].description.toLowerCase()).toContain("ignore")
  })

  test("empty agent name is rejected and the file is untouched", async () => {
    writeDoc({ agents: { build: { tiers: [] } } })
    const before = readText()
    const h = makeCtx()
    h.selectQ.push("__agents__", "__add_agent__", undefined, undefined)
    h.promptQ.push("   ")
    await runModelPoolEditor(h.ctx, store())
    expect(readText()).toBe(before)
    expect(h.calls.toasts.some((t: any) => t.variant === "error")).toBe(true)
  })

  test("duplicate agent name (trimmed) is rejected and the file is untouched", async () => {
    writeDoc({ agents: { build: { tiers: [] } } })
    const before = readText()
    const h = makeCtx()
    h.selectQ.push("__agents__", "__add_agent__", undefined, undefined)
    h.promptQ.push(" build ")
    await runModelPoolEditor(h.ctx, store())
    expect(readText()).toBe(before)
    expect(h.calls.toasts.some((t: any) => t.variant === "error")).toBe(true)
  })

  test("delete agent from its view; confirmation notes default inheritance", async () => {
    writeDoc({
      tiers: { free: { models: ["a/x"] } },
      defaultTiers: [{ name: "free" }],
      agents: { build: { tiers: [{ name: "free" }] } },
    })
    const h = makeCtx()
    h.selectQ.push("__agents__", "agent:build", "__delete_agent__", undefined, undefined)
    h.confirmQ.push(true)
    await runModelPoolEditor(h.ctx, store())
    expect(readDoc().agents.build).toBeUndefined()
    const msg = h.calls.confirms[0].message.toLowerCase()
    expect(msg).toContain("inherit")
    expect(msg).toContain("default")
  })

  test("delete agent with no default tiers warns it will be ignored", async () => {
    writeDoc({ agents: { build: { tiers: [] } } })
    const h = makeCtx()
    h.selectQ.push("__agents__", "agent:build", "__delete_agent__", undefined, undefined)
    h.confirmQ.push(true)
    await runModelPoolEditor(h.ctx, store())
    expect(h.calls.confirms[0].message.toLowerCase()).toContain("ignore")
  })

  test("delete top-tier warning mentions agents inheriting the default tiers", async () => {
    writeDoc({
      tiers: { free: { models: ["a/x"] } },
      defaultTiers: [{ name: "free" }],
      agents: {},
    })
    const h = makeCtx()
    h.selectQ.push("tier:free", "__delete_tier__", undefined, undefined)
    h.confirmQ.push(true)
    await runModelPoolEditor(h.ctx, store())
    const msg = h.calls.confirms[0].message.toLowerCase()
    expect(msg).toContain("default")
  })
})

describe("switch running subagent model", () => {
  const doc = {
    tiers: {
      t1: { models: ["a/x"] },
      t2: { models: ["b/z"] },
    },
    agents: { build: { tiers: [{ name: "t1" }, { name: "t2" }] } },
  }
  const sessions = [
    { id: "s1", parentID: "root", agent: "build", title: "Fix bug", model: { providerID: "a", id: "x" } },
    { id: "root", agent: "build", title: "Main" },
    { id: "s2", parentID: "root", agent: "build", title: "Idle one", model: { providerID: "a", id: "y" } },
  ]
  const attach = (
    h: ReturnType<typeof makeCtx>,
    opts: {
      sessions?: any[]
      status?: Record<string, "idle" | "running">
      switchModel?: (input: any) => Promise<any>
      models?: any[]
    } = {},
  ) => {
    const rpcCalls: any[] = []
    const list = opts.sessions ?? sessions
    h.ctx.data.session = {
      list: () => list,
      status: (id: string) => opts.status?.[id] ?? (id === "s1" ? "running" : "idle"),
    }
    h.ctx.client = {
      rpc: (_def: any) => ({
        events: { on: () => () => {} },
        switchModel: async (input: any) => {
          rpcCalls.push(input)
          return opts.switchModel
            ? opts.switchModel(input)
            : { ok: true, message: `Switched ${input.sessionID}.` }
        },
      }),
    }
    if (opts.models) h.ctx.data.location.model.list = () => opts.models!
    return rpcCalls
  }

  test("main menu shows Running subagents…", async () => {
    writeDoc(doc)
    const h = makeCtx()
    h.selectQ.push("__sessions__", undefined)
    attach(h, { sessions: [] })
    await runModelPoolEditor(h.ctx, store())
    const main = h.calls.selects[0]
    expect(
      main.options.some((o: any) => o.value === "__sessions__" && o.title === "Running subagents…"),
    ).toBe(true)
  })

  test("lists only running child sessions with agent, title, parent and model", async () => {
    writeDoc(doc)
    const h = makeCtx()
    h.selectQ.push("__sessions__", undefined, undefined)
    attach(h)
    await runModelPoolEditor(h.ctx, store())
    const list = h.calls.selects[1]
    expect(list.options.map((o: any) => o.value)).toEqual(["s1"])
    expect(list.options[0].title).toContain("build")
    expect(list.options[0].title).toContain("Fix bug")
    expect(list.options[0].description).toContain("root")
    expect(list.options[0].description).toContain("a/x")
  })

  test("no running subagent sessions shows a warning and never calls rpc", async () => {
    writeDoc(doc)
    const h = makeCtx()
    h.selectQ.push("__sessions__", undefined)
    const rpcCalls = attach(h, { sessions: sessions.filter((s) => s.id !== "s1") })
    await runModelPoolEditor(h.ctx, store())
    expect(rpcCalls).toHaveLength(0)
    expect(
      h.calls.toasts.some(
        (t) => t.variant === "warning" && t.message === "No running subagent sessions.",
      ),
    ).toBe(true)
  })

  test("tier models are listed first (labelled by tier), then other live models; picking sends the switch", async () => {
    writeDoc(doc)
    const h = makeCtx()
    h.selectQ.push("__sessions__", "s1", "b/z", undefined)
    const rpcCalls = attach(h)
    await runModelPoolEditor(h.ctx, store())
    const picker = h.calls.selects[2]
    expect(picker.options.map((o: any) => o.value)).toEqual(["a/x", "b/z", "a/y"])
    expect(`${picker.options[0].title} ${picker.options[0].description ?? ""} ${picker.options[0].category ?? ""}`).toContain("t1")
    expect(`${picker.options[1].title} ${picker.options[1].description ?? ""} ${picker.options[1].category ?? ""}`).toContain("t2")
    expect(picker.current).toBe("a/x")
    expect(picker.search("a/y", picker.options).map((o: any) => o.value)).toEqual(["a/y"])
    expect(h.calls.syncs).toBeGreaterThanOrEqual(1)
    expect(rpcCalls).toEqual([{ sessionID: "s1", model: { providerID: "b", id: "z" } }])
    expect(h.calls.toasts.some((t) => t.variant === "success")).toBe(true)
  })

  test("picking a variant tier model sends providerID, id and variant", async () => {
    writeDoc({
      tiers: { t1: { models: ["a/x#fast"] } },
      agents: { build: { tiers: [{ name: "t1" }] } },
    })
    const h = makeCtx()
    h.selectQ.push("__sessions__", "s1", "a/x#fast", undefined)
    const rpcCalls = attach(h, { models: [] })
    await runModelPoolEditor(h.ctx, store())
    expect(rpcCalls).toEqual([
      { sessionID: "s1", model: { providerID: "a", id: "x", variant: "fast" } },
    ])
  })

  test("a live model outside the agent's tiers can be selected", async () => {
    writeDoc(doc)
    const h = makeCtx()
    h.selectQ.push("__sessions__", "s1", "a/y", undefined)
    const rpcCalls = attach(h)
    await runModelPoolEditor(h.ctx, store())
    expect(rpcCalls).toEqual([{ sessionID: "s1", model: { providerID: "a", id: "y" } }])
  })

  test("falls back to a prompt when no models are listed; valid ref is sent", async () => {
    writeDoc({ tiers: {}, agents: { build: { tiers: [{ name: "t1" }] } } })
    const h = makeCtx([])
    h.selectQ.push("__sessions__", "s1", undefined)
    h.promptQ.push("c/q#v2")
    const rpcCalls = attach(h, { models: [] })
    await runModelPoolEditor(h.ctx, store())
    expect(h.calls.prompts[0]).toBeDefined()
    expect(rpcCalls).toEqual([
      { sessionID: "s1", model: { providerID: "c", id: "q", variant: "v2" } },
    ])
  })

  test("prompt fallback rejects an invalid ref without calling rpc", async () => {
    writeDoc({ tiers: {}, agents: { build: { tiers: [{ name: "t1" }] } } })
    const h = makeCtx([])
    h.selectQ.push("__sessions__", "s1", undefined)
    h.promptQ.push("not-a-model")
    const rpcCalls = attach(h, { models: [] })
    await runModelPoolEditor(h.ctx, store())
    expect(rpcCalls).toHaveLength(0)
    expect(h.calls.toasts.some((t) => t.variant === "error")).toBe(true)
  })

  test("rpc ok:false shows an error toast", async () => {
    writeDoc(doc)
    const h = makeCtx()
    h.selectQ.push("__sessions__", "s1", "b/z", undefined)
    attach(h, { switchModel: async () => ({ ok: false, message: "Session not found." }) })
    await runModelPoolEditor(h.ctx, store())
    expect(
      h.calls.toasts.some((t) => t.variant === "error" && t.message.includes("Session not found.")),
    ).toBe(true)
  })

  test("rpc throwing shows an error toast", async () => {
    writeDoc(doc)
    const h = makeCtx()
    h.selectQ.push("__sessions__", "s1", "b/z", undefined)
    attach(h, {
      switchModel: async () => {
        throw new Error("rpc down")
      },
    })
    await runModelPoolEditor(h.ctx, store())
    expect(
      h.calls.toasts.some((t) => t.variant === "error" && t.message.includes("rpc down")),
    ).toBe(true)
  })

  test("cancelling the session or model picker sends nothing and leaves the config untouched", async () => {
    writeDoc(doc)
    const before = readText()
    const h = makeCtx()
    h.selectQ.push("__sessions__", undefined, "__sessions__", "s1", undefined, undefined)
    const rpcCalls = attach(h)
    await runModelPoolEditor(h.ctx, store())
    expect(rpcCalls).toHaveLength(0)
    expect(readText()).toBe(before)
  })
})
