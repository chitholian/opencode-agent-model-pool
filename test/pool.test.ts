import { describe, expect, test } from "bun:test"
import {
  advanceTier,
  circuitHalfOpen,
  circuitOpen,
  eligibleReturnTier,
  findNext,
  findTier,
  isUserInterrupt,
  isZeroOutputStep,
  modelRef,
  parseModels,
  parseRef,
  randomRemainingCandidates,
  refKey,
  resolveTiers,
  sameModel,
  shouldFallback,
  shuffle,
  testModel,
  tierCandidates,
  tierCooldown,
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

describe("parseModels", () => {
  test("removes duplicates and malformed refs, keeps listed order", () => {
    expect(parseModels(["a/x", "a/x", "bad", "b/y"])).toEqual([
      { providerID: "a", id: "x" },
      { providerID: "b", id: "y" },
    ])
    expect(parseModels(undefined)).toEqual([])
  })

  test("keeps variants distinct", () => {
    expect(parseModels(["a/x#high", "a/x#low"])).toHaveLength(2)
  })
})

describe("resolveTiers", () => {
  test("names, defaults and filters tiers", () => {
    const tiers = resolveTiers({
      tiers: [
        { models: ["a/x", "a/x", "bad"] },
        { name: " paid ", startFrom: "first", cooldownSeconds: 300, models: ["b/y#high"] },
        { name: "off", disabled: true, models: ["c/z"] },
        { name: "empty", models: [] },
        { name: "rand", startFrom: "random", models: ["d/w"] },
      ],
    })
    expect(tiers.map((tier) => tier.name)).toEqual(["tier1", "paid", "rand"])
    expect(tiers.map((tier) => tier.startFrom)).toEqual(["random", "first", "random"])
    expect(tiers[1].cooldownSeconds).toBe(300)
    expect(tiers[0].models).toEqual([{ providerID: "a", id: "x" }])
    expect(tiers[1].models).toEqual([{ providerID: "b", id: "y", variant: "high" }])
  })

  test("unknown or missing startFrom falls back to random", () => {
    const tiers = resolveTiers({ tiers: [{ startFrom: "sideways", models: ["a/x"] }] })
    expect(tiers[0].startFrom).toBe("random")
  })

  test("inherits a top-level tier by name", () => {
    const tiers = resolveTiers(
      { tiers: [{ name: "free" }, { name: "paid", models: [] }] },
      {
        free: { startFrom: "first", cooldownSeconds: 120, models: ["a/x", "b/y"] },
        paid: { startFrom: "first", models: ["c/z"] },
      },
    )
    expect(tiers.map((tier) => tier.name)).toEqual(["free", "paid"])
    expect(tiers[0].startFrom).toBe("first")
    expect(tiers[0].cooldownSeconds).toBe(120)
    expect(tiers[0].models.map((ref) => ref.id)).toEqual(["x", "y"])
    expect(tiers[1].models.map((ref) => ref.id)).toEqual(["z"])
  })

  test("agent tier props override the top-level tier", () => {
    const tiers = resolveTiers(
      {
        tiers: [
          { name: "free", startFrom: "first", cooldownSeconds: 0, models: ["a/own"] },
          { name: "off", disabled: false },
          { name: "gone", disabled: true },
        ],
      },
      {
        free: { startFrom: "random", cooldownSeconds: 300, models: ["a/top"] },
        off: { disabled: true, models: ["b/y"] },
        gone: { models: ["c/z"] },
      },
    )
    expect(tiers.map((tier) => tier.name)).toEqual(["free", "off"])
    expect(tiers[0].startFrom).toBe("first")
    expect(tiers[0].cooldownSeconds).toBe(0)
    expect(tiers[0].models.map((ref) => ref.id)).toEqual(["own"])
    expect(tiers[1].models.map((ref) => ref.id)).toEqual(["y"])
  })

  test("skipModels removes and addModels appends to the inherited list", () => {
    const tiers = resolveTiers(
      {
        tiers: [
          {
            name: "free",
            skipModels: ["b/y"],
            addModels: ["d/w", "a/x"],
          },
        ],
      },
      { free: { models: ["a/x", "b/y", "c/z"] } },
    )
    expect(tiers[0].models.map((ref) => ref.id)).toEqual(["x", "z", "w"])
  })

  test("addModels can build a tier with no top-level match", () => {
    const tiers = resolveTiers({ tiers: [{ name: "solo", addModels: ["a/x"] }] })
    expect(tiers.map((tier) => tier.name)).toEqual(["solo"])
    expect(tiers[0].models.map((ref) => ref.id)).toEqual(["x"])
  })

  test("skip and add also apply to a tier's own models", () => {
    const tiers = resolveTiers({
      tiers: [{ name: "own", models: ["a/x", "b/y"], skipModels: ["a/x"], addModels: ["c/z"] }],
    })
    expect(tiers[0].models.map((ref) => ref.id)).toEqual(["y", "z"])
  })

  test("string entry is shorthand for {name} and inherits the top-level tier", () => {
    const top = { free: { startFrom: "first" as const, cooldownSeconds: 120, models: ["a/x", "b/y"] } }
    expect(resolveTiers({ tiers: ["free"] }, top)).toEqual(resolveTiers({ tiers: [{ name: "free" }] }, top))
    // lenient runtime: an empty string falls back to tier${index+1} like an unnamed object
    expect(resolveTiers({ tiers: [""] }, { tier1: { models: ["a/x"] } }).map((t) => t.name)).toEqual(["tier1"])
  })

  test("mixed string and object entries preserve order; unknown string with no own models drops", () => {
    const tiers = resolveTiers(
      { tiers: ["free", { name: "paid" }, "missing", { name: "solo", models: ["d/w"] }] },
      { free: { models: ["a/x"] }, paid: { models: ["b/y"] } },
    )
    expect(tiers.map((tier) => tier.name)).toEqual(["free", "paid", "solo"])
  })

  test("an absent agent inherits defaultTiers", () => {
    const top = { free: { models: ["a/x"] } }
    const tiers = resolveTiers(undefined, top, ["free", { name: "paid", models: ["b/y"] }])
    expect(tiers.map((tier) => tier.name)).toEqual(["free", "paid"])
    expect(tiers[0].models.map((ref) => ref.id)).toEqual(["x"])
    expect(tiers[1].models.map((ref) => ref.id)).toEqual(["y"])
  })

  test("an absent agent without defaultTiers resolves to no tiers", () => {
    expect(resolveTiers(undefined)).toEqual([])
    expect(resolveTiers(undefined, { free: { models: ["a/x"] } })).toEqual([])
  })

  test("a present agent never inherits defaultTiers; an explicit empty list opts out", () => {
    const top = { free: { models: ["a/x"] } }
    const defaults = ["free"]
    expect(resolveTiers({ tiers: [] }, top, defaults)).toEqual([])
    expect(resolveTiers({}, top, defaults)).toEqual([])
    expect(resolveTiers({ tiers: ["free"] }, top, defaults).map((tier) => tier.name)).toEqual(["free"])
  })
})

describe("tierCandidates", () => {
  const seeded = () => {
    let seed = 7
    return () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296
      return seed / 4294967296
    }
  }

  test("first preserves the listed order", () => {
    const [tier] = resolveTiers({ tiers: [{ startFrom: "first", models: ["a/x", "b/y"] }] })
    expect(tierCandidates(tier).map((ref) => ref.id)).toEqual(["x", "y"])
  })

  test("random keeps every model", () => {
    const [tier] = resolveTiers({ tiers: [{ startFrom: "random", models: ["a/x", "b/y", "c/z"] }] })
    const first = tierCandidates(tier, seeded())
    const random = seeded()
    expect(tierCandidates(tier, random)).toEqual(first)
    expect(first.map((ref) => ref.id).sort()).toEqual(["x", "y", "z"])
  })
})

describe("randomRemainingCandidates", () => {
  const [tier] = resolveTiers({
    tiers: [{ startFrom: "random", models: ["a/x", "b/y", "c/z", "d/w"] }],
  })
  const sequence = (values: number[]) => {
    let i = 0
    return () => values[i++] ?? 0.99
  }

  test("draws from the remaining models only, excluding consecutively failed ones", () => {
    // Remaining [y,z,w] shuffled by [0, 0.99] -> [w,z,y]: the head is a fresh
    // draw, not the sequential successor of the failed model.
    const picked = randomRemainingCandidates(tier, [{ providerID: "a", id: "x" }], sequence([0, 0.99]))
    expect(picked.map((ref) => ref.id)).toEqual(["w", "z", "y"])
  })

  test("never returns a failed model, and is empty when all have failed", () => {
    const failed = [
      { providerID: "a", id: "x" },
      { providerID: "b", id: "y" },
    ]
    const picked = randomRemainingCandidates(tier, failed, sequence([0.99]))
    expect(picked.map((ref) => ref.id)).toEqual(["z", "w"])
    expect(
      randomRemainingCandidates(tier, [...failed, { providerID: "c", id: "z" }, { providerID: "d", id: "w" }]),
    ).toEqual([])
  })

  test("matches failed models variant-tolerantly and keeps single remaining model", () => {
    const failed = [
      { providerID: "a", id: "x", variant: "high" },
      { providerID: "b", id: "y" },
      { providerID: "c", id: "z" },
    ]
    expect(randomRemainingCandidates(tier, failed).map((ref) => ref.id)).toEqual(["w"])
  })
})

describe("tierCooldown", () => {
  const tier = (cooldownSeconds?: number) =>
    resolveTiers({ tiers: [{ cooldownSeconds, models: ["a/x"] }] })[0]

  test("only a positive cooldown counts", () => {
    expect(tierCooldown(tier(300))).toBe(300)
    expect(tierCooldown(tier(0))).toBeUndefined()
    expect(tierCooldown(tier())).toBeUndefined()
    expect(tierCooldown(tier(-1))).toBeUndefined()
    expect(tierCooldown(undefined)).toBeUndefined()
  })
})

describe("advanceTier", () => {
  test("walks up, wraps at the top, and stops after a full cycle", () => {
    // Start tier 0 of 3: 0 -> 1 -> 2 -> wrap 0 (cycle 1) -> 1 -> 2 -> stop.
    expect(advanceTier(0, 3, 0, 0, [0])).toEqual({ tierIndex: 1, cycle: 0, exhausted: [0] })
    expect(advanceTier(1, 3, 0, 0, [0, 1])?.tierIndex).toBe(2)
    expect(advanceTier(2, 3, 0, 0, [0, 1, 2])).toEqual({ tierIndex: 0, cycle: 1, exhausted: [] })
    expect(advanceTier(0, 3, 0, 1, [0])?.tierIndex).toBe(1)
    expect(advanceTier(2, 3, 0, 1, [0, 1, 2])).toBeUndefined()
  })

  test("start in the middle wraps through the first tier before cycling", () => {
    expect(advanceTier(2, 3, 1, 0, [1, 2])?.tierIndex).toBe(0)
    expect(advanceTier(0, 3, 1, 0, [1, 2, 0])).toEqual({ tierIndex: 1, cycle: 1, exhausted: [] })
  })

  test("a single tier gets one wrap pass, then stops", () => {
    expect(advanceTier(0, 1, 0, 0, [0])).toEqual({ tierIndex: 0, cycle: 1, exhausted: [] })
    expect(advanceTier(0, 1, 0, 1, [0])).toBeUndefined()
  })
})

describe("eligibleReturnTier", () => {
  const tiers = resolveTiers({
    tiers: [
      { name: "free", cooldownSeconds: 300, models: ["a/x"] },
      { name: "fast", models: ["b/y"] },
      { name: "paid", cooldownSeconds: 60, models: ["c/z"] },
    ],
  })

  test("returns to the lowest cooled-down tier below the current one", () => {
    // free cooling until 2000, paid is current: fast has no cooldown, skip it.
    expect(eligibleReturnTier(tiers, 2, [2000, 0, 0], 1000)).toBeUndefined()
    expect(eligibleReturnTier(tiers, 2, [500, 0, 0], 1000)).toBe(0)
    // From paid, a cooled tier1 (if configured) would win over tier0 only if tier0 still cools.
    const withFast = resolveTiers({
      tiers: [
        { name: "free", cooldownSeconds: 300, models: ["a/x"] },
        { name: "fast", cooldownSeconds: 60, models: ["b/y"] },
        { name: "paid", models: ["c/z"] },
      ],
    })
    expect(eligibleReturnTier(withFast, 2, [2000, 500, 0], 1000)).toBe(1)
    expect(eligibleReturnTier(withFast, 2, [500, 500, 0], 1000)).toBe(0)
  })

  test("never returns to the current tier or above, and needs cooldown > 0", () => {
    expect(eligibleReturnTier(tiers, 0, [0, 0, 0], 1000)).toBeUndefined()
    expect(eligibleReturnTier(tiers, 1, [0, 0, 0], 1000)).toBe(0)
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

  test("switches on ANY error status/type: 200 SSE errors, 422, 3xx, no-route, output-limit", () => {
    // Real shape: HTTP 200 with an SSE error body, core marks retryable.
    expect(
      shouldFallback({
        type: "provider.internal",
        status: 200,
        message: "Model temporarily unavailable",
        response: { body: '{"error":{"message":"Model temporarily unavailable"}}' },
      }),
    ).toBe(true)
    expect(shouldFallback({ type: "provider.internal", status: 200, message: "upstream connection lost" })).toBe(true)
    expect(shouldFallback({ status: 422 })).toBe(true)
    expect(shouldFallback({ status: 302 })).toBe(true)
    expect(shouldFallback({ type: "provider.no-route", message: "Model unavailable: 9router/coder" })).toBe(true)
    expect(
      shouldFallback({
        type: "output-limit",
        message: "Response still truncated after two output token limit continuations",
      }),
    ).toBe(true)
  })

  test("accepts context and abort failures for retry (returns true)", () => {
    // Context errors and other real errors should trigger retry;
    // only user interrupt and full tier exhaustion decline.
    expect(shouldFallback({ status: 400, type: "context.overflow" })).toBe(true)
    expect(shouldFallback({ type: "context.overflow" })).toBe(true)
    expect(shouldFallback({ type: "aborted" })).toBe(false)
    expect(shouldFallback({ type: "cancelled" })).toBe(false)
  })

  test("falls back on invalid requests: providers reject model-specifically", () => {
    expect(shouldFallback({ status: 400 })).toBe(true)
    expect(shouldFallback({ type: "provider.invalid-request", status: 400 })).toBe(true)
  })

  test("user interrupt never switches, via type, name or message (precedence over status)", () => {
    expect(shouldFallback({ type: "aborted", message: "Step interrupted" })).toBe(false)
    expect(shouldFallback({ message: "Step interrupted" })).toBe(false)
    expect(shouldFallback({ name: "AbortError", message: "The operation was aborted" })).toBe(false)
    expect(shouldFallback({ type: "cancelled" })).toBe(false)
    expect(shouldFallback({ message: "Operation cancelled by user" })).toBe(false)
    // Interrupt wins even over an otherwise-switchable status.
    expect(shouldFallback({ type: "aborted", status: 200 })).toBe(false)
    expect(isUserInterrupt({ type: "aborted", message: "Step interrupted" })).toBe(true)
    expect(isUserInterrupt({ type: "provider.internal", status: 200, message: "Model temporarily unavailable" })).toBe(
      false,
    )
  })
})

describe("isZeroOutputStep", () => {
  test("length finish, 0 output tokens (reasoning aside), no parts => failure", () => {
    expect(
      isZeroOutputStep({ finish: "length", rawFinish: "length", content: [], tokens: { output: 0, reasoning: 32000 } }),
    ).toBe(true)
    expect(
      isZeroOutputStep({
        finish: "length",
        tokens: { output: 0 },
        parts: [{ type: "reasoning", text: "thinking out loud" }],
      }),
    ).toBe(true)
  })

  test("stop with empty output and 0 tokens => failure; with text => success", () => {
    expect(isZeroOutputStep({ finish: "stop", tokens: { output: 0 }, parts: [] })).toBe(true)
    expect(
      isZeroOutputStep({ finish: "stop", tokens: { output: 0 }, parts: [{ type: "text", text: "hi" }] }),
    ).toBe(false)
  })

  test("tool-calls never counts, even with 0 text output", () => {
    expect(
      isZeroOutputStep({ finish: "tool-calls", tokens: { output: 0 }, parts: [{ type: "tool", tool: "grep" }] }),
    ).toBe(false)
    expect(isZeroOutputStep({ finish: "tool-calls", tokens: { output: 0 }, parts: [] })).toBe(false)
  })

  test("non-zero output, error finish and user interrupt are not zero-output failures", () => {
    expect(isZeroOutputStep({ finish: "length", tokens: { output: 10 }, parts: [] })).toBe(false)
    expect(
      isZeroOutputStep({
        finish: "error",
        error: { type: "aborted", message: "Step interrupted" },
        tokens: { output: 0 },
        parts: [],
      }),
    ).toBe(false)
    expect(
      isZeroOutputStep({ finish: "length", error: { type: "aborted", message: "Step interrupted" }, tokens: { output: 0 }, parts: [] }),
    ).toBe(false)
  })

  test("reads tokens/parts nested on a message record; stop needs proven 0 tokens", () => {
    expect(
      isZeroOutputStep({ finish: "length", message: { tokens: { output: 0 }, content: [] } }),
    ).toBe(true)
    // No token info at all: a bare stop is not proven zero-output.
    expect(isZeroOutputStep({ finish: "stop", parts: [] })).toBe(false)
    // Length with no text/tool part is the proven truncated-empty shape even if tokens are absent.
    expect(isZeroOutputStep({ finish: "length", parts: [] })).toBe(true)
  })
})

describe("findTier", () => {
  const tiers = resolveTiers({
    tiers: [
      { name: "free", models: ["a/x", "b/y"] },
      { name: "paid", models: ["c/z"] },
    ],
  })

  test("finds the tier containing a model, variant-tolerantly", () => {
    expect(findTier(tiers, { providerID: "b", id: "y" })).toBe(0)
    expect(findTier(tiers, { providerID: "c", id: "z", variant: "high" })).toBe(1)
    expect(findTier(tiers, { providerID: "a", id: "unknown" })).toBe(-1)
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
