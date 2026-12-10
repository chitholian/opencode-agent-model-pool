import { describe, expect, test } from "bun:test"
import {
  DEFAULT_COOLDOWN_SECONDS,
  circuitHalfOpen,
  circuitOpen,
  findNext,
  groupDisabled,
  modelRef,
  parseGroup,
  parseRef,
  refKey,
  resolveCooldown,
  sameModel,
  shouldFallback,
  shuffle,
  testModel,
  type ModelInfo,
} from "../pool"

describe("parseRef", () => {
  test("parses provider and model", () => {
    expect(parseRef("opencode/hy4-flash-free")).toEqual({
      providerID: "opencode",
      id: "hy4-flash-free",
    })
  })

  test("keeps slashes in the model id", () => {
    expect(parseRef("9router/cf/@cf/zai-org/glm-5.3")).toEqual({
      providerID: "9router",
      id: "cf/@cf/zai-org/glm-5.3",
    })
  })

  test("parses a variant", () => {
    expect(parseRef("opencode/muse-ember-1.1-free#high")).toEqual({
      providerID: "opencode",
      id: "muse-ember-1.1-free",
      variant: "high",
    })
  })

  test("trims surrounding whitespace", () => {
    expect(parseRef(" opencode/hy4-flash-free ")).toEqual({
      providerID: "opencode",
      id: "hy4-flash-free",
    })
  })

  test("rejects malformed refs", () => {
    expect(parseRef("")).toBeUndefined()
    expect(parseRef("opencode")).toBeUndefined()
    expect(parseRef("/model")).toBeUndefined()
    expect(parseRef("provider/")).toBeUndefined()
  })
})

describe("parseGroup", () => {
  test("accepts object and array shapes and removes duplicates", () => {
    expect(parseGroup({ models: ["a/x", "a/x", "bad", "b/y"] })).toEqual([
      { providerID: "a", id: "x" },
      { providerID: "b", id: "y" },
    ])
    expect(parseGroup(["a/x", "b/y"])).toHaveLength(2)
    expect(parseGroup(undefined)).toEqual([])
  })

  test("keeps variants distinct", () => {
    expect(parseGroup({ models: ["a/x#high", "a/x#low"] })).toHaveLength(2)
  })
})

describe("groupDisabled", () => {
  test("defaults to false", () => {
    expect(groupDisabled(undefined)).toBe(false)
    expect(groupDisabled({ models: [] })).toBe(false)
    expect(groupDisabled(["a/x"])).toBe(false)
    expect(groupDisabled({ models: [], disabled: true })).toBe(true)
  })
})

describe("shuffle", () => {
  test("keeps every item and is deterministic with a seeded generator", () => {
    const values = [1, 2, 3, 4, 5]
    let seed = 7
    const random = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296
      return seed / 4294967296
    }
    const first = shuffle(values, random)
    seed = 7
    const second = shuffle(values, random)
    expect(first).toEqual(second)
    expect([...first].sort()).toEqual([...values].sort())
    expect(values).toEqual([1, 2, 3, 4, 5])
  })
})

describe("resolveCooldown", () => {
  test("agent overrides global", () => {
    expect(resolveCooldown({ probeCooldownSeconds: 900 }, { probeCooldownSeconds: 300 })).toEqual({
      seconds: 900,
      invalid: [],
    })
  })

  test("falls back to global and then the default", () => {
    expect(resolveCooldown({}, { probeCooldownSeconds: 600 })).toEqual({
      seconds: 600,
      invalid: [],
    })
    expect(resolveCooldown({}, {})).toEqual({
      seconds: DEFAULT_COOLDOWN_SECONDS,
      invalid: [],
    })
  })

  test("reports an invalid agent value and uses the global", () => {
    expect(resolveCooldown({ probeCooldownSeconds: -1 }, { probeCooldownSeconds: 600 })).toEqual({
      seconds: 600,
      invalid: ["agent"],
    })
  })

  test("reports an invalid global value and uses the default", () => {
    expect(resolveCooldown({}, { probeCooldownSeconds: Number.NaN })).toEqual({
      seconds: DEFAULT_COOLDOWN_SECONDS,
      invalid: ["global"],
    })
  })

  test("accepts zero", () => {
    expect(resolveCooldown({ probeCooldownSeconds: 0 }, {})).toEqual({
      seconds: 0,
      invalid: [],
    })
  })
})

describe("circuit", () => {
  test("open, half-open and closed", () => {
    const circuit = { openUntil: 2_000 }
    expect(circuitOpen(circuit, 1_000)).toBe(true)
    expect(circuitHalfOpen(circuit, 1_000)).toBe(false)

    expect(circuitOpen(circuit, 2_000)).toBe(false)
    expect(circuitHalfOpen(circuit, 2_000)).toBe(true)

    expect(circuitOpen({ openUntil: 0 }, 1_000)).toBe(false)
    expect(circuitHalfOpen({ openUntil: 0 }, 1_000)).toBe(false)
  })
})

describe("testModel", () => {
  const models = new Map<string, ModelInfo>([
    ["ok/model", { providerID: "ok", id: "model", enabled: true, type: "chat" }],
    ["off/model", { providerID: "off", id: "model", enabled: false, type: "chat" }],
    ["decision/model", { providerID: "decision", id: "model", enabled: true, type: "decision" }],
    ["variant/model", { providerID: "variant", id: "model", enabled: true, variants: [{ id: "high" }] }],
  ])

  test("accepts an available chat model", () => {
    expect(testModel({ providerID: "ok", id: "model" }, models)).toEqual({ ok: true })
  })

  test("rejects unknown, disabled and non-chat models", () => {
    expect(testModel({ providerID: "typo", id: "model" }, models)).toEqual({
      ok: false,
      reason: "not in available model list",
    })
    expect(testModel({ providerID: "off", id: "model" }, models)).toEqual({
      ok: false,
      reason: "model is disabled",
    })
    expect(testModel({ providerID: "decision", id: "model" }, models)).toEqual({
      ok: false,
      reason: "not a chat model (decision)",
    })
  })

  test("checks variants", () => {
    expect(testModel({ providerID: "variant", id: "model", variant: "high" }, models)).toEqual({
      ok: true,
    })
    expect(testModel({ providerID: "variant", id: "model", variant: "low" }, models)).toEqual({
      ok: false,
      reason: 'missing variant "low"',
    })
  })
})

describe("findNext", () => {
  const models = new Map<string, ModelInfo>([
    ["a/good", { providerID: "a", id: "good", enabled: true }],
  ])

  test("walks forward and reports skipped refs", () => {
    const candidates = [
      { providerID: "a", id: "typo" },
      { providerID: "a", id: "good" },
      { providerID: "a", id: "other" },
    ]
    expect(findNext(candidates, 0, models)).toEqual({
      ref: { providerID: "a", id: "good" },
      next: 2,
      skipped: [{ ref: { providerID: "a", id: "typo" }, reason: "not in available model list" }],
    })
  })

  test("returns all skips when nothing is usable", () => {
    const found = findNext([{ providerID: "a", id: "typo" }], 0, models)
    expect(found.ref).toBeUndefined()
    expect(found.skipped).toHaveLength(1)
  })

  test("fails open when the model list is unavailable", () => {
    const ref = { providerID: "a", id: "typo" }
    expect(findNext([ref], 0, undefined)).toEqual({ ref, next: 1, skipped: [] })
  })

  test("starts at the cursor", () => {
    const candidates = [
      { providerID: "a", id: "good" },
      { providerID: "a", id: "typo" },
    ]
    expect(findNext(candidates, 1, models).skipped).toHaveLength(1)
  })
})

describe("sameModel", () => {
  test("matches provider and id, and ignores a missing variant on either side", () => {
    expect(sameModel({ providerID: "a", id: "x" }, { providerID: "a", id: "x" })).toBe(true)
    expect(
      sameModel(
        { providerID: "a", id: "x", variant: "high" },
        { providerID: "a", id: "x" },
      ),
    ).toBe(true)
  })

  test("rejects different ids and different explicit variants", () => {
    expect(sameModel({ providerID: "a", id: "x" }, { providerID: "a", id: "y" })).toBe(false)
    expect(
      sameModel(
        { providerID: "a", id: "x", variant: "high" },
        { providerID: "a", id: "x", variant: "low" },
      ),
    ).toBe(false)
  })
})

describe("shouldFallback", () => {
  test("accepts provider, quota, auth, timeout and server errors", () => {
    expect(shouldFallback({ status: 429 })).toBe(true)
    expect(shouldFallback({ status: 401 })).toBe(true)
    expect(shouldFallback({ status: 500 })).toBe(true)
    expect(shouldFallback({ status: 503 })).toBe(true)
    expect(shouldFallback({ type: "timeout" })).toBe(true)
    expect(shouldFallback({ type: "provider.error" })).toBe(true)
    expect(shouldFallback(undefined)).toBe(true)
  })

  test("rejects request-shape and abort failures", () => {
    expect(shouldFallback({ status: 400 })).toBe(false)
    expect(shouldFallback({ type: "provider.invalid-request" })).toBe(false)
    expect(shouldFallback({ type: "context.overflow" })).toBe(false)
    expect(shouldFallback({ type: "aborted" })).toBe(false)
  })
})

describe("modelRef", () => {
  test("adds a variant only when present", () => {
    expect(modelRef({ providerID: "a", id: "x" })).toEqual({ providerID: "a", id: "x" })
    expect(modelRef({ providerID: "a", id: "x", variant: "high" })).toEqual({
      providerID: "a",
      id: "x",
      variant: "high",
    })
  })
})

describe("refKey", () => {
  test("includes the variant", () => {
    expect(refKey({ providerID: "a", id: "x", variant: "high" })).toBe("a/x#high")
    expect(refKey({ providerID: "a", id: "x" })).toBe("a/x")
  })
})
