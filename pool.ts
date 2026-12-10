export type Ref = { providerID: string; id: string; variant?: string }

export type ModelInfo = {
  providerID: string
  id: string
  enabled?: boolean
  type?: string
  variants?: readonly { id: string }[]
}

export type GroupConfig = { models?: readonly string[]; disabled?: boolean } | readonly string[]

export type AgentConfig = {
  disabled?: boolean
  probeCooldownSeconds?: number
  free?: GroupConfig
  paid?: GroupConfig
}

export type PluginOptions = {
  probeCooldownSeconds?: number
  agents?: Record<string, AgentConfig>
}

export type Circuit = { openUntil: number }

export type Plan = {
  agent: string
  group: "free" | "paid"
  candidates: Ref[]
  cursor: number
  current: Ref
  probing: boolean
}

export type Skip = { ref: Ref; reason: string }

export const DEFAULT_COOLDOWN_SECONDS = 300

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

export const parseGroup = (group: GroupConfig | undefined): Ref[] => {
  const models = Array.isArray(group) ? group : group?.models ?? []
  const seen = new Set<string>()
  const refs: Ref[] = []
  for (const raw of models) {
    const ref = parseRef(raw)
    if (!ref) continue
    const key = refKey(ref)
    if (seen.has(key)) continue
    seen.add(key)
    refs.push(ref)
  }
  return refs
}

export const groupDisabled = (group: GroupConfig | undefined) =>
  !Array.isArray(group) && group?.disabled === true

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

export type Cooldown = { seconds: number; invalid: ("agent" | "global")[] }

export const resolveCooldown = (
  agent: AgentConfig | undefined,
  options: PluginOptions,
): Cooldown => {
  const invalid: ("agent" | "global")[] = []
  const agentValue = validCooldown(agent?.probeCooldownSeconds)
  if (agent?.probeCooldownSeconds !== undefined && agentValue === undefined) invalid.push("agent")
  if (agentValue !== undefined) return { seconds: agentValue, invalid }

  const globalValue = validCooldown(options.probeCooldownSeconds)
  if (options.probeCooldownSeconds !== undefined && globalValue === undefined) invalid.push("global")
  return { seconds: globalValue ?? DEFAULT_COOLDOWN_SECONDS, invalid }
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
  if (["invalid-request", "context", "abort", "cancel"].some((part) => type.includes(part))) {
    return false
  }

  const status = error?.status
  if (status !== undefined) {
    if ([401, 402, 403, 404, 408, 409, 425, 429].includes(status)) return true
    if (status >= 500 && status <= 599) return true
    return false
  }
  return true
}

export const modelRef = (ref: Ref) =>
  ref.variant
    ? { providerID: ref.providerID, id: ref.id, variant: ref.variant }
    : { providerID: ref.providerID, id: ref.id }
