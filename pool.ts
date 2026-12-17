export type Ref = { providerID: string; id: string; variant?: string }

export type ModelInfo = {
  providerID: string
  id: string
  enabled?: boolean
  type?: string
  variants?: readonly { id: string }[]
}

export type StartFrom = "random" | "first"

export type TierConfig = {
  name?: string
  startFrom?: StartFrom | string
  cooldownSeconds?: number
  disabled?: boolean
  models?: readonly string[]
  // Agent tiers only: adjust the inherited model list.
  addModels?: readonly string[]
  skipModels?: readonly string[]
}

export type ResolvedTier = {
  name: string
  startFrom: StartFrom
  cooldownSeconds?: number
  disabled: boolean
  models: Ref[]
}

export type AgentConfig = {
  disabled?: boolean
  // A plain string is shorthand for `{ name: <string> }` (inherits that top-level tier).
  tiers?: readonly (TierConfig | string)[]
}

export type PluginOptions = {
  // Re-usable tiers keyed by name; an agent tier matching a key inherits it.
  tiers?: Record<string, TierConfig>
  // Ladder inherited by agents absent from `agents` (an agent listed there
  // uses only its own tiers; an explicit empty list opts out).
  defaultTiers?: readonly (TierConfig | string)[]
  agents?: Record<string, AgentConfig>
}

export type Circuit = { openUntil: number }

export type Plan = {
  agent: string
  tierIndex: number
  tierName: string
  candidates: Ref[]
  cursor: number
  current: Ref
  // Models that failed consecutively in the current tier's episode;
  // cleared on success (closeProbe) and on entering another tier.
  failedInTier: Ref[]
  probing: boolean
  // Failure-episode traversal: tiers are walked circularly starting at
  // cycleStart; cycle 1 is the wrap-around pass (cooldowns ignored).
  cycleStart: number
  cycle: number
  exhausted: number[]
  // Manual switch hold: pins the model for the session until a failure
  // advances the plan or the agent changes.
  sticky?: boolean
}

export type Skip = { ref: Ref; reason: string }

export const parseRef = (raw: string): Ref | undefined => {
  const value = raw.trim()
  if (!value) return
  const hash = value.indexOf("#")
  const base = hash === -1 ? value : value.slice(0, hash)
  const variant = hash === -1 ? undefined : value.slice(hash + 1) || undefined
  const slash = base.indexOf("/")
  if (slash <= 0 || slash === base.length - 1) return
  const providerID = base.slice(0, slash)
  const id = base.slice(slash + 1)
  return variant ? { providerID, id, variant } : { providerID, id }
}

export const refKey = (ref: Ref) =>
  `${ref.providerID}/${ref.id}${ref.variant ? `#${ref.variant}` : ""}`

export const parseModels = (models: readonly string[] | undefined): Ref[] => {
  const seen = new Set<string>()
  const refs: Ref[] = []
  for (const raw of models ?? []) {
    const ref = parseRef(raw)
    if (!ref) continue
    const key = refKey(ref)
    if (seen.has(key)) continue
    seen.add(key)
    refs.push(ref)
  }
  return refs
}

export const shuffle = <T>(items: readonly T[], random: () => number = Math.random): T[] => {
  const copy = [...items]
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
  }
  return copy
}

export const validCooldown = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined

// Shared tier-name rule: a string entry or {name} trimmed, else tier<index+1>.
export const tierEntryName = (entry: unknown, index: number): string => {
  if (typeof entry === "string" && entry.trim()) return entry.trim()
  const name = (entry as TierConfig | undefined)?.name
  return typeof name === "string" && name.trim() ? name.trim() : `tier${index + 1}`
}

// Only enabled, non-empty tiers participate, in listed order (low -> high).
// An agent tier inherits the top-level tier with the same name: agent props
// win when defined, except models — a non-empty agent models list wins,
// empty/undefined inherits. skipModels then removes, addModels appends.
// An absent agent (undefined) inherits defaultTiers; a present agent uses
// only its own list, so `tiers: []` opts out of the defaults.
export const resolveTiers = (
  agent: AgentConfig | undefined,
  topTiers?: Record<string, TierConfig>,
  defaultTiers?: readonly (TierConfig | string)[],
): ResolvedTier[] =>
  (agent === undefined ? defaultTiers ?? [] : agent.tiers ?? [])
    .map((rawTier, index) => {
      const tier: TierConfig = typeof rawTier === "string" ? { name: rawTier } : rawTier
      const name = tierEntryName(tier, index)
      const base = topTiers?.[name]
      const startFrom = tier.startFrom !== undefined ? tier.startFrom : base?.startFrom

      const ownModels = parseModels(tier.models)
      const models = ownModels.length > 0 ? ownModels : parseModels(base?.models)
      const skip = new Set(parseModels(tier.skipModels).map(refKey))
      const merged = models.filter((ref) => !skip.has(refKey(ref)))
      const seen = new Set(merged.map(refKey))
      for (const ref of parseModels(tier.addModels)) {
        const key = refKey(ref)
        if (seen.has(key)) continue
        seen.add(key)
        merged.push(ref)
      }

      return {
        name,
        startFrom: startFrom === "first" ? ("first" as const) : ("random" as const),
        cooldownSeconds:
          tier.cooldownSeconds !== undefined ? tier.cooldownSeconds : base?.cooldownSeconds,
        disabled: (tier.disabled !== undefined ? tier.disabled : base?.disabled) === true,
        models: merged,
      }
    })
    .filter((tier) => !tier.disabled && tier.models.length > 0)

export const tierCandidates = (
  tier: ResolvedTier,
  random: () => number = Math.random,
): Ref[] => (tier.startFrom === "random" ? shuffle(tier.models, random) : [...tier.models])

// Random-tier failure re-pick: the tier's models minus the ones that have
// consecutively failed in this episode, reshuffled so the next pick is a
// fresh draw without replacement. Empty means the tier is exhausted.
export const randomRemainingCandidates = (
  tier: ResolvedTier,
  failed: readonly Ref[],
  random: () => number = Math.random,
): Ref[] =>
  shuffle(
    tier.models.filter((ref) => !failed.some((item) => sameModel(ref, item))),
    random,
  )

// A cooldown only counts above zero; absent/0/invalid means "never probe back".
export const tierCooldown = (tier: ResolvedTier | undefined): number | undefined => {
  const seconds = validCooldown(tier?.cooldownSeconds)
  return seconds !== undefined && seconds > 0 ? seconds : undefined
}

export type TierAdvance = { tierIndex: number; cycle: number; exhausted: number[] }

// Next tier after `current` in circular order. Completing a pass back at
// cycleStart starts cycle 1 (wrap, cooldowns ignored besides tier order);
// completing cycle 1 as well means a full cycle with no success: stop.
export const advanceTier = (
  currentTier: number,
  count: number,
  cycleStart: number,
  cycle: number,
  exhausted: readonly number[],
): TierAdvance | undefined => {
  if (count <= 0) return
  const next = currentTier + 1 >= count ? 0 : currentTier + 1
  if (next === cycleStart) {
    return cycle === 0 ? { tierIndex: next, cycle: 1, exhausted: [] } : undefined
  }
  if (exhausted.includes(next)) return
  return { tierIndex: next, cycle, exhausted: [...exhausted] }
}

// Lowest tier below currentIndex that may be returned to: it must carry its
// own cooldown > 0 and that cooldown must have expired (or never opened).
export const eligibleReturnTier = (
  tiers: readonly ResolvedTier[],
  currentIndex: number,
  openUntils: readonly (number | undefined)[],
  now: number,
): number | undefined => {
  for (let i = 0; i < currentIndex && i < tiers.length; i++) {
    if (tierCooldown(tiers[i]) === undefined) continue
    const openUntil = openUntils[i] ?? 0
    if (openUntil <= now) return i
  }
  return
}

export const circuitOpen = (circuit: Circuit | undefined, now: number) =>
  !!circuit && circuit.openUntil > now

export const circuitHalfOpen = (circuit: Circuit | undefined, now: number) =>
  !!circuit && circuit.openUntil !== 0 && circuit.openUntil <= now

export const testModel = (
  ref: Ref,
  models: ReadonlyMap<string, ModelInfo>,
): { ok: true } | { ok: false; reason: string } => {
  const model = models.get(`${ref.providerID}/${ref.id}`)
  if (!model) return { ok: false, reason: "not in available model list" }
  if (model.enabled === false) return { ok: false, reason: "model is disabled" }
  if (model.type && model.type !== "chat") {
    return { ok: false, reason: `not a chat model (${model.type})` }
  }
  if (ref.variant && !model.variants?.some((variant) => variant.id === ref.variant)) {
    return { ok: false, reason: `missing variant "${ref.variant}"` }
  }
  return { ok: true }
}

export type Next =
  | { ref: Ref; next: number; skipped: Skip[] }
  | { ref?: undefined; next?: undefined; skipped: Skip[] }

export const findNext = (
  candidates: readonly Ref[],
  cursor: number,
  models: ReadonlyMap<string, ModelInfo> | undefined,
): Next => {
  const skipped: Skip[] = []
  for (let i = Math.max(0, cursor); i < candidates.length; i++) {
    const ref = candidates[i]
    if (models) {
      const check = testModel(ref, models)
      if (!check.ok) {
        skipped.push({ ref, reason: check.reason })
        continue
      }
    }
    return { ref, next: i + 1, skipped }
  }
  return { skipped }
}

export const sameModel = (a: Ref, b: Ref) =>
  a.providerID === b.providerID &&
  a.id === b.id &&
  (a.variant === b.variant || !a.variant || !b.variant)

export const findTier = (tiers: readonly ResolvedTier[], ref: Ref): number =>
  tiers.findIndex((tier) => tier.models.some((candidate) => sameModel(candidate, ref)))

export const orderForRetry = (
  candidates: readonly Ref[],
  failed: Ref,
): { candidates: Ref[]; cursor: number } => {
  const at = candidates.findIndex((ref) => sameModel(ref, failed))
  if (at < 0) return { candidates: [...candidates], cursor: 0 }
  return {
    candidates: [candidates[at], ...candidates.slice(0, at), ...candidates.slice(at + 1)],
    cursor: 1,
  }
}

export type FallbackError = {
  type?: string
  status?: number
  message?: string
  name?: string
  code?: string
  response?: unknown
}

// User interrupt, matched on type/name/code and on the message ("Step
// interrupted" is the real shape). Checked before everything else: the user
// stopped this step, so no model switch may follow from it.
export const isUserInterrupt = (error: unknown): boolean => {
  if (!error) return false
  const e = (typeof error === "string" ? { message: error } : error) as FallbackError
  const typeName = `${e.type ?? ""} ${e.name ?? ""} ${e.code ?? ""}`.toLowerCase()
  if (typeName.includes("abort") || typeName.includes("cancel") || typeName.includes("interrupt")) {
    return true
  }
  const message = String(e.message ?? "").toLowerCase()
  return message.includes("abort") || message.includes("cancel") || message.includes("step interrupted")
}

export const shouldFallback = (error: FallbackError | string | undefined): boolean => {
  if (isUserInterrupt(error)) return false
  // Any other error switches, whatever its status: providers also report
  // failures over HTTP 200 SSE error bodies, and reject requests
  // model-specifically (422, no-route, output-limit…). The tier/cycle
  // ladder (advanceTier) bounds the total switches per failure episode.
  return true
}

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : undefined

export const stepOutputTokens = (step: unknown): number | undefined => {
  const s = asRecord(step)
  if (!s) return
  for (const src of [s, asRecord(s.message)]) {
    if (!src) continue
    const tokens = asRecord(src.tokens)
    for (const v of [tokens?.output, tokens?.outputTokens, src.outputTokens]) {
      if (typeof v === "number" && Number.isFinite(v)) return v
    }
  }
  return
}

const stepParts = (step: unknown): unknown[] => {
  const s = asRecord(step)
  if (!s) return []
  for (const src of [s, asRecord(s.message)]) {
    if (!src) continue
    for (const key of ["parts", "content"]) {
      const v = src[key]
      if (Array.isArray(v)) return v
      if (typeof v === "string" && v.trim()) return [v]
    }
    if (typeof src.text === "string" && src.text.trim()) return [src.text]
  }
  return []
}

const partHasRealOutput = (part: unknown): boolean => {
  if (typeof part === "string") return part.trim().length > 0
  const p = asRecord(part)
  if (!p) return false
  const type = String(p.type ?? "").toLowerCase()
  // Reasoning/thinking text is not output (the 32k-reasoning, 0-output case).
  if (type.includes("reason") || type.includes("think")) return false
  if (type.includes("tool")) return true
  if (typeof p.text === "string" && p.text.trim()) return true
  return typeof p.content === "string" && p.content.trim().length > 0
}

// A step that ended length/stop with no text/tool output produced nothing:
// treat it as a failure episode instead of a success. finish "tool-calls"
// never counts (legitimately empty-text steps carry tool parts instead).
export const isZeroOutputStep = (step: unknown): boolean => {
  const s = asRecord(step)
  if (!s || isUserInterrupt(s.error)) return false
  const m = asRecord(s.message)
  const finish = String(s.finish ?? s.rawFinish ?? m?.finish ?? m?.rawFinish ?? "").toLowerCase()
  if (finish !== "length" && finish !== "stop") return false
  if (stepParts(s).some(partHasRealOutput)) return false
  const output = stepOutputTokens(s)
  // Length + no text/tool part is the proven truncated-empty shape even when
  // token counts are unavailable; a bare stop needs proven 0 output tokens.
  return finish === "length" ? output === undefined || output === 0 : output === 0
}

export const modelRef = (ref: Ref) =>
  ref.variant
    ? { providerID: ref.providerID, id: ref.id, variant: ref.variant }
    : { providerID: ref.providerID, id: ref.id }
