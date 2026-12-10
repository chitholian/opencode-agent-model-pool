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
  tiers?: readonly TierConfig[]
}

export type PluginOptions = {
  // Re-usable tiers keyed by name; an agent tier matching a key inherits it.
  tiers?: Record<string, TierConfig>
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
  probing: boolean
  // Failure-episode traversal: tiers are walked circularly starting at
  // cycleStart; cycle 1 is the wrap-around pass (cooldowns ignored).
  cycleStart: number
  cycle: number
  exhausted: number[]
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
  if (!providerID || !id) return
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

// Only enabled, non-empty tiers participate, in listed order (low -> high).
// An agent tier inherits the top-level tier with the same name: agent props
// win when defined, except models — a non-empty agent models list wins,
// empty/undefined inherits. skipModels then removes, addModels appends.
export const resolveTiers = (
  agent: AgentConfig | undefined,
  topTiers?: Record<string, TierConfig>,
): ResolvedTier[] =>
  (agent?.tiers ?? [])
    .map((tier, index) => {
      const name = tier.name?.trim() || `tier${index + 1}`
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
    if (openUntil === 0 || openUntil <= now) return i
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

export const shouldFallback = (
  error: { type?: string; status?: number } | undefined,
): boolean => {
  const type = String(error?.type ?? "").toLowerCase()
  // Context overflow and aborts are model-independent (every model fails the
  // same way, or the user cancelled), so they never fall back. Invalid
  // requests do: providers reject requests model-specifically (unsupported
  // params/features per route), and the next model may accept the same one.
  if (["context", "abort", "cancel"].some((part) => type.includes(part))) {
    return false
  }

  const status = error?.status
  if (status !== undefined) {
    if ([400, 401, 402, 403, 404, 408, 409, 425, 429].includes(status)) return true
    if (status >= 500 && status <= 599) return true
    return false
  }
  return true
}

export const modelRef = (ref: Ref) =>
  ref.variant
    ? { providerID: ref.providerID, id: ref.id, variant: ref.variant }
    : { providerID: ref.providerID, id: ref.id }
