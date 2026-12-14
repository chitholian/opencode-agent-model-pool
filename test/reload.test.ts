import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createCtx, sleep, until } from "./helpers"

// Keep plugin log writes out of the real user log: env must be set before import.
process.env.XDG_DATA_HOME = "/tmp/opencode/amp-test-data"
const { default: plugin } = await import("../index")

const savedXdg = process.env.XDG_CONFIG_HOME
let dir: string
let file: string
afterEach(() => {
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = savedXdg
  if (dir) rmSync(dir, { recursive: true, force: true })
})

// File-based config (no inline options): the plugin reads agent-model-pool.json
// from $XDG_CONFIG_HOME/opencode/, which these tests point at a temp dir.
const makeHarness = () => {
  dir = mkdtempSync(join(tmpdir(), "amp-reload-"))
  process.env.XDG_CONFIG_HOME = dir
  file = join(dir, "opencode", "agent-model-pool.json")

  const h = createCtx({
    models: [
      { providerID: "a", id: "x", enabled: true, type: "chat" },
      { providerID: "a", id: "y", enabled: true, type: "chat" },
      { providerID: "a", id: "z", enabled: true, type: "chat" },
    ],
  })
  h.ctx.options = {}

  const createdSwitch = async (sessionID: string) => {
    h.sessions.set(sessionID, { id: sessionID, parentID: "p", agent: "agent1" })
    h.push({ type: "session.created", data: { sessionID, parentID: "p", agent: "agent1" } })
    await until(() => h.switches.some((s) => s.sessionID === sessionID))
    return h.switches.find((s) => s.sessionID === sessionID)!.model
  }
  const writeConfig = (models: string[]) => {
    mkdirSync(join(dir, "opencode"), { recursive: true })
    writeFileSync(
      file,
      `${JSON.stringify({
        agents: { agent1: { tiers: [{ name: "t1", startFrom: "first", models }] } },
      })}\n`,
    )
  }

  return { ...h, createdSwitch, writeConfig }
}

describe("config hot-reload (index wiring)", () => {
  test("editing the config file swaps options and clears plans", async () => {
    const h = makeHarness()
    h.writeConfig(["a/x", "a/y"])
    const dispose = await plugin.setup(h.ctx)
    try {
      expect(await h.createdSwitch("s1")).toEqual({ providerID: "a", id: "x" })

      // Rewrite the tier: a/z first now. A stale plan would continue to a/y
      // after a failure; a cleared plan rebuilds from the new config.
      h.writeConfig(["a/z", "a/y"])

      // Probe with fresh sessions until the reload lands (watch + debounce).
      let reloaded = false
      for (let i = 0; i < 40 && !reloaded; i++) {
        const attempt = h.createdSwitch(`probe${i}`).catch(() => undefined)
        const model = await Promise.race([attempt, sleep(250).then(() => undefined)])
        reloaded = model?.id === "z"
      }
      expect(reloaded).toBe(true)

      const event: any = {
        sessionID: "s1",
        model: { providerID: "a", id: "x" },
        error: { type: "provider.internal", status: 500, message: "boom" },
      }
      await h.hooks.get("retry")(event)
      expect(h.switches.at(-1)).toEqual({
        sessionID: "s1",
        model: { providerID: "a", id: "z" },
      })
    } finally {
      await dispose()
    }
  }, 20000)

  test("creating/editing a .jsonc config (comments + trailing commas) hot-reloads and wins over .json", async () => {
    const h = makeHarness()
    h.writeConfig(["a/x", "a/y"])
    const jsonc = join(dir, "opencode", "agent-model-pool.jsonc")
    const dispose = await plugin.setup(h.ctx)
    try {
      expect(await h.createdSwitch("s1")).toEqual({ providerID: "a", id: "x" })

      // .jsonc appears next to .json: it takes precedence, and JSONC syntax parses.
      writeFileSync(
        jsonc,
        `// tiers
{
  "agents": {
    "agent1": { "tiers": [{ "name": "t1", "startFrom": "first", "models": ["a/z", "a/y",], },], },
  },
}
`,
      )

      let reloaded = false
      for (let i = 0; i < 40 && !reloaded; i++) {
        const attempt = h.createdSwitch(`probe${i}`).catch(() => undefined)
        const model = await Promise.race([attempt, sleep(250).then(() => undefined)])
        reloaded = model?.id === "z"
      }
      expect(reloaded).toBe(true)
    } finally {
      await dispose()
    }
  }, 20000)

  test("corrupt config file keeps the last-good options", async () => {
    const h = makeHarness()
    h.writeConfig(["a/x", "a/y"])
    const dispose = await plugin.setup(h.ctx)
    try {
      expect(await h.createdSwitch("s1")).toEqual({ providerID: "a", id: "x" })

      writeFileSync(file, "{broken json")
      await sleep(700) // past watch + debounce; reload must be rejected

      // Last-good options still in effect: a new session still picks a/x.
      expect(await h.createdSwitch("s2")).toEqual({ providerID: "a", id: "x" })
    } finally {
      await dispose()
    }
  })
})
