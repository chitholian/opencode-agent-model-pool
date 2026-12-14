import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { configFilePath, loadConfig, saveConfig, validateConfig } from "../config-store"

let dir: string
let path: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "amp-store-"))
  path = join(dir, "agent-model-pool.json")
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const write = (doc: unknown) => writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`)
const readText = () => readFileSync(path, "utf8")
const readDoc = () => JSON.parse(readText())

describe("configFilePath", () => {
  test("honours XDG_CONFIG_HOME", () => {
    expect(configFilePath({ XDG_CONFIG_HOME: "/xdg" } as NodeJS.ProcessEnv)).toBe(
      "/xdg/opencode/agent-model-pool.json",
    )
  })

  test("falls back to ~/.config/opencode", () => {
    // Either extension: which one you get depends on what is actually on
    // disk in the fallback dir (.jsonc wins when present).
    expect(configFilePath({} as NodeJS.ProcessEnv)).toMatch(/\.config\/opencode\/agent-model-pool\.jsonc?$/)
  })
})

describe("loadConfig", () => {
  test("missing file loads as empty doc with empty text", () => {
    const loaded = loadConfig(path)
    expect(loaded.doc).toEqual({})
    expect(loaded.text).toBe("")
  })

  test("invalid JSON throws", () => {
    writeFileSync(path, "{nope")
    expect(() => loadConfig(path)).toThrow()
  })

  test("invalid JSONC throws", () => {
    writeFileSync(path, '{ "tiers": { /* unterminated ')
    expect(() => loadConfig(path)).toThrow()
  })

  test("JSONC with line/block comments and trailing commas parses like plain JSON", () => {
    writeFileSync(
      path,
      `// header
{
  /* block
     comment */
  "tiers": {
    "free": { "models": ["a/x", "a/y",], }, // trailing comma + comment
  },
  "agents": { "build": { "tiers": ["free", { "name": "paid", },], }, },
}
`,
    )
    expect(loadConfig(path).doc).toEqual({
      tiers: { free: { models: ["a/x", "a/y"] } },
      agents: { build: { tiers: ["free", { name: "paid" }] } },
    })
  })

  test("comment-like and trailing-comma-like sequences inside strings are preserved verbatim", () => {
    writeFileSync(
      path,
      `{
  "custom": {
    "url": "http://x",
    "block": "/*not a comment*/",
    "trailer": "a,]",
    "brace": "x,}",
    "line": "//not-a-comment",
    "escaped": "a\\" // still in string",
  },
}
`,
    )
    expect(loadConfig(path).doc.custom).toEqual({
      url: "http://x",
      block: "/*not a comment*/",
      trailer: "a,]",
      brace: "x,}",
      line: "//not-a-comment",
      escaped: 'a" // still in string',
    })
  })
})

describe("config file discovery (.jsonc wins over .json)", () => {
  const env = () => ({ XDG_CONFIG_HOME: dir } as NodeJS.ProcessEnv)
  const cfgDir = () => join(dir, "opencode")
  const jsonPath = () => join(cfgDir(), "agent-model-pool.json")
  const jsoncPath = () => join(cfgDir(), "agent-model-pool.jsonc")

  test("neither file exists: defaults to .json (today's behaviour)", () => {
    expect(configFilePath(env())).toBe(jsonPath())
  })

  test("only .json exists: uses .json", () => {
    mkdirSync(cfgDir(), { recursive: true })
    writeFileSync(jsonPath(), "{}\n")
    expect(configFilePath(env())).toBe(jsonPath())
  })

  test("only .jsonc exists: discovers .jsonc", () => {
    mkdirSync(cfgDir(), { recursive: true })
    writeFileSync(jsoncPath(), "{}\n")
    expect(configFilePath(env())).toBe(jsoncPath())
  })

  test("both exist: .jsonc takes precedence", () => {
    mkdirSync(cfgDir(), { recursive: true })
    writeFileSync(jsonPath(), "{}\n")
    writeFileSync(jsoncPath(), "{}\n")
    expect(configFilePath(env())).toBe(jsoncPath())
  })

  test("save writes back to the loaded .jsonc file (extension preserved, comments stripped)", () => {
    mkdirSync(cfgDir(), { recursive: true })
    writeFileSync(jsoncPath(), '// keep me not\n{ "tiers": { "free": { "models": ["a/x",] } } }\n')
    const loaded = loadConfig(configFilePath(env()))
    saveConfig(configFilePath(env()), { tiers: { free: { models: ["a/x", "a/y"] } } }, loaded.text)
    expect(JSON.parse(readFileSync(jsoncPath(), "utf8"))).toEqual({
      tiers: { free: { models: ["a/x", "a/y"] } },
    })
    expect(readFileSync(jsoncPath(), "utf8")).not.toContain("// keep me not")
    expect(existsSync(jsonPath())).toBe(false)
  })
})

describe("validateConfig", () => {
  const withModels = (models: unknown) => ({ tiers: { free: { models } } })

  test("accepts a well-formed config", () => {
    expect(
      validateConfig({
        tiers: { free: { models: ["a/x", "b/y#high"] } },
        agents: { build: { tiers: [{ name: "free" }] } },
      }),
    ).toEqual([])
  })

  test("rejects a bad model ref", () => {
    expect(validateConfig(withModels(["nope"])).join(" ")).toContain("nope")
    expect(validateConfig(withModels(["a/"])).length).toBeGreaterThan(0)
    expect(validateConfig(withModels([42])) .length).toBeGreaterThan(0)
  })

  test("rejects duplicate models within one list", () => {
    expect(validateConfig(withModels(["a/x", "a/x"])).join(" ")).toContain("duplicate")
  })

  test("rejects empty/whitespace tier names", () => {
    expect(validateConfig({ tiers: { "  ": { models: ["a/x"] } } }).length).toBeGreaterThan(0)
  })

  test("rejects duplicate tier names within one agent", () => {
    const errors = validateConfig({
      agents: { build: { tiers: [{ name: "free" }, { name: "free" }] } },
    })
    expect(errors.join(" ")).toContain("duplicate")
  })

  test("accepts a string tier entry as shorthand for {name}", () => {
    expect(
      validateConfig({ agents: { build: { tiers: ["free", { name: "paid" }] } } }),
    ).toEqual([])
  })

  test("rejects empty/whitespace string tier entries", () => {
    expect(validateConfig({ agents: { build: { tiers: [""] } } }).length).toBeGreaterThan(0)
    expect(validateConfig({ agents: { build: { tiers: ["  "] } } }).length).toBeGreaterThan(0)
  })

  test("rejects duplicate tier names across string and object entries", () => {
    expect(
      validateConfig({ agents: { build: { tiers: ["free", { name: "free" }] } } }).join(" "),
    ).toContain("duplicate")
    expect(
      validateConfig({ agents: { build: { tiers: [{ name: "free" }, "free"] } } }).join(" "),
    ).toContain("duplicate")
  })

  test("validates defaultTiers like an agent tier list", () => {
    expect(validateConfig({ defaultTiers: ["free", { name: "paid" }] })).toEqual([])
    expect(validateConfig({ defaultTiers: {} }).length).toBeGreaterThan(0)
    expect(validateConfig({ defaultTiers: [""] }).length).toBeGreaterThan(0)
    expect(validateConfig({ defaultTiers: [{ models: ["bad"] }] }).join(" ")).toContain("bad")
    expect(validateConfig({ defaultTiers: [{ name: "free" }, "free"] }).join(" ")).toContain("duplicate")
  })

  test("validates addModels/skipModels refs too", () => {
    const errors = validateConfig({
      agents: { build: { tiers: [{ name: "free", addModels: ["bad"], skipModels: ["a/x", "a/x"] }] } },
    })
    expect(errors.length).toBeGreaterThanOrEqual(2)
  })

  test("rejects non-object roots and tiers", () => {
    expect(validateConfig([1, 2]).length).toBeGreaterThan(0)
    expect(validateConfig(null).length).toBeGreaterThan(0)
    expect(validateConfig({ tiers: [] }).length).toBeGreaterThan(0)
    expect(validateConfig({ agents: { build: { tiers: {} } } }).length).toBeGreaterThan(0)
  })
})

describe("saveConfig", () => {
  test("creates the file when the loaded text was empty (missing file)", () => {
    const loaded = loadConfig(path)
    saveConfig(path, { tiers: { free: { models: ["a/x"] } } }, loaded.text)
    expect(readDoc()).toEqual({ tiers: { free: { models: ["a/x"] } } })
    expect(readText().endsWith("\n")).toBe(true)
    expect(existsSync(`${path}.bak`)).toBe(false)
  })

  test("backs up previous content to .bak and writes atomically", () => {
    write({ tiers: { free: { models: ["a/x"] } }, custom: 1 })
    const before = readText()
    const loaded = loadConfig(path)
    loaded.doc.tiers.free.models.push("a/y")
    saveConfig(path, loaded.doc, loaded.text)
    expect(readFileSync(`${path}.bak`, "utf8")).toBe(before)
    expect(readDoc().tiers.free.models).toEqual(["a/x", "a/y"])
    // atomic tmp file must not linger
    expect(readdirSync(dir).sort()).toEqual(["agent-model-pool.json", "agent-model-pool.json.bak"])
  })

  test("preserves unknown fields round-trip", () => {
    write({
      $schema: "./schema.json",
      customTop: { keep: true },
      tiers: { free: { models: ["a/x"], customTierField: "keep-me" } },
      agents: { build: { tiers: [{ name: "free" }], customAgentField: 7 } },
    })
    const loaded = loadConfig(path)
    loaded.doc.tiers.free.models.push("a/y")
    saveConfig(path, loaded.doc, loaded.text)
    const saved = readDoc()
    expect(saved.customTop).toEqual({ keep: true })
    expect(saved.tiers.free.customTierField).toBe("keep-me")
    expect(saved.agents.build.customAgentField).toBe(7)
    expect(saved.$schema).toBe("./schema.json")
  })

  test("invalid document: file untouched, no backup created", () => {
    write({ tiers: { free: { models: ["a/x"] } } })
    const before = readText()
    const loaded = loadConfig(path)
    loaded.doc.tiers.free.models.push("not-a-ref")
    expect(() => saveConfig(path, loaded.doc, loaded.text)).toThrow()
    expect(readText()).toBe(before)
    expect(existsSync(`${path}.bak`)).toBe(false)
  })

  test("optimistic guard: changed-on-disk aborts and leaves file untouched", () => {
    write({ tiers: { free: { models: ["a/x"] } } })
    const loaded = loadConfig(path)
    write({ tiers: { free: { models: ["a/z"] } } }) // someone else edits meanwhile
    const external = readText()
    loaded.doc.tiers.free.models.push("a/y")
    expect(() => saveConfig(path, loaded.doc, loaded.text)).toThrow(/changed/)
    expect(readText()).toBe(external)
    expect(existsSync(`${path}.bak`)).toBe(false)
  })
})
