import { appendFileSync, mkdirSync, watch, type FSWatcher } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { configFilePath, configFileNames, loadConfig, validateConfig } from "./config-store"
import { Plugin } from "@opencode/plugin"
import { SwitchToast } from "./toast-rpc"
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
  orderForRetry,
  randomRemainingCandidates,
  refKey,
  resolveTiers,
  sameModel,
  shouldFallback,
  stepOutputTokens,
  tierCandidates,
  tierCooldown,
  validCooldown,
  type AgentConfig,
  type Circuit,
  type ModelInfo,
  type Plan,
  type PluginOptions,
  type Ref,
  type ResolvedTier,
  type TierConfig,
} from "./pool"

type SessionInfo = {
  id: string
  parentID?: string
  agent?: string
  model?: Ref
}

const LOG = "[agent-model-pool]"

// Own log file beside OpenCode's (its convention: $XDG_DATA_HOME/opencode/log/).
// The plugin API has no logger, so append directly.
const DATA_HOME = process.env.XDG_DATA_HOME
  ? join(process.env.XDG_DATA_HOME, "opencode")
  : join(homedir(), ".local", "share", "opencode")
const LOG_FILE = join(DATA_HOME, "log", "agent-model-pool.log")
try {
  mkdirSync(join(DATA_HOME, "log"), { recursive: true })
} catch {}
const writeLog = (level: "INFO" | "WARN", parts: unknown[]) => {
  try {
    const message = parts.map(String).join(" ")
    appendFileSync(LOG_FILE, `[${new Date().toISOString()}] [${level}] ${LOG} [pid=${process.pid}] ${message}\n`)
  } catch {}
}

export default Plugin.define({
  id: "agent-model-pool",
  async setup(ctx) {
    const plans = new Map<string, Plan>()
    const building = new Map<string, Promise<Plan | undefined>>()
    // Serialize plan mutations and model switches per session so a manual
    // switch and an in-flight build/failure advance cannot overwrite each other.
    const sessionLocks = new Map<string, Promise<unknown>>()
    const withSessionLock = <T>(sessionID: string, fn: () => Promise<T> | T): Promise<T> => {
      const prev = sessionLocks.get(sessionID) ?? Promise.resolve()
      const run = prev.catch(() => {}).then(fn)
      const tail = run.catch(() => {})
      sessionLocks.set(sessionID, tail)
      void tail.then(() => {
        if (sessionLocks.get(sessionID) === tail) sessionLocks.delete(sessionID)
      })
      return run
    }
    // Plugin-initiated switches, so session.model.selected can tell them
    // apart from manual (user/API) selections.
    const expected = new Set<string>()
    const logged = new Set<string>()
    const controller = new AbortController()

    const log = (...parts: unknown[]) => writeLog("INFO", parts)
    const warn = (...parts: unknown[]) => writeLog("WARN", parts)

    // Plan with the common empty/false/zero failure-episode defaults filled in.
    const makePlan = (
      seed: Pick<
        Plan,
        "agent" | "tierIndex" | "tierName" | "candidates" | "cursor" | "current" | "cycleStart"
      > &
        Partial<Plan>,
    ): Plan => ({ failedInTier: [], probing: false, cycle: 0, exhausted: [], ...seed })

    // Server ctx has no ui.toast: bridge switch toasts to the ./tui
    // companion over RPC. Missing/failing rpc must never break switching.
    // Registration happens below once the switchModel handler exists.
    let switchRpc: { events: { emit: (...args: any[]) => Promise<void> } } | undefined

    // Fire-and-forget: a toast failure (or no TUI subscribed) is dropped
    // silently and never blocks or breaks the model switch.
    const notifySwitch = (from: Ref, to: Ref, cause: string, sessionID?: string) => {
      if (!switchRpc) return
      const text = cause.replace(/\s+/g, " ").trim().slice(0, 120) || "failure"
      try {
        void Promise.resolve(
          switchRpc.events.emit("switch", {
            title: "Model pool",
            message: `${refKey(from)} → ${refKey(to)} (${text})`,
            variant: "warning",
            duration: 5000,
            ...(sessionID ? { sessionID } : {}),
          }),
        ).catch(() => {})
      } catch {}
    }

    const errorCause = (error: any): string =>
      [
        error?.type,
        error?.status !== undefined && error?.status !== null ? error.status : undefined,
        error?.message ? String(error.message).replace(/\s+/g, " ").trim() : undefined,
      ]
        .filter((part) => part != null && String(part).length > 0)
        .map(String)
        .join(" ")

    const inlineOptions = (): PluginOptions | undefined => {
      const inline = ctx.options as unknown as PluginOptions | undefined
      return inline && Object.keys(inline).length > 0 ? inline : undefined
    }

    const loadOptions = (): PluginOptions => {
      const inline = inlineOptions()
      if (inline) return inline
      try {
        return loadConfig(configFilePath()).doc as PluginOptions
      } catch (error) {
        warn(`failed to read ${configFilePath()}:`, error)
        return { agents: {} }
      }
    }

    let options = loadOptions()

    const warnInvalidOptions = (opts: PluginOptions) => {
      const check = (label: string, tiers: readonly (TierConfig | string)[] | undefined) => {
        for (const [index, tier] of (tiers ?? []).entries()) {
          if (typeof tier === "string") continue // shorthand for {name}: no own props to warn about
          const name = tier.name?.trim() || `tier${index + 1}`
          const base = opts.tiers?.[name]
          const startFrom = tier.startFrom !== undefined ? tier.startFrom : base?.startFrom
          if (startFrom !== undefined && startFrom !== "random" && startFrom !== "first") {
            warn(`invalid startFrom "${startFrom}" for ${label} tier ${index}; using random`)
          }
          const cooldownSeconds =
            tier.cooldownSeconds !== undefined ? tier.cooldownSeconds : base?.cooldownSeconds
          if (cooldownSeconds !== undefined && validCooldown(cooldownSeconds) === undefined) {
            warn(`invalid cooldownSeconds for ${label} tier ${index}; ignoring it`)
          }
        }
      }
      for (const [agentName, agent] of Object.entries(opts.agents ?? {})) check(agentName, agent.tiers)
      check("defaultTiers", opts.defaultTiers)
    }

    warnInvalidOptions(options)

    // Re-read the config file and swap it in. A parse/validation failure
    // keeps the previous good options — never an empty fallback.
    const reload = (): boolean => {
      if (inlineOptions()) return false
      let candidate: PluginOptions
      try {
        candidate = loadConfig(configFilePath()).doc as PluginOptions
      } catch (error) {
        warn(`config reload failed; keeping previous options:`, error)
        return false
      }
      const errors = validateConfig(candidate)
      if (errors.length) {
        warn(`config reload rejected; keeping previous options:`, errors.join("; "))
        return false
      }
      options = candidate
      plans.clear()
      warnInvalidOptions(options)
      log(`config reloaded from ${configFilePath()}`)
      return true
    }

    // Watch the config directory (not the file) so atomic tmp+rename swaps
    // by the TUI editor are seen; debounce bursts of events.
    let watcher: FSWatcher | undefined
    let reloadTimer: ReturnType<typeof setTimeout> | undefined
    if (!inlineOptions()) {
      try {
        const file = configFilePath()
        watcher = watch(dirname(file), (_event: unknown, filename: unknown) => {
          // Either name can become (or stop being) the discovered file, so
          // reload on changes to both; configFilePath() picks the winner.
          if (!(configFileNames as readonly string[]).includes(String(filename))) return
          if (reloadTimer) clearTimeout(reloadTimer)
          reloadTimer = setTimeout(() => {
            try {
              reload()
            } catch (error) {
              warn("config reload failed:", error)
            }
          }, 150)
          ;(reloadTimer as unknown as { unref?: () => void }).unref?.()
        })
        watcher.unref?.()
      } catch (error) {
        warn(`failed to watch ${configFilePath()}:`, error)
      }
    }

    const warnSkip = (agent: string, ref: Ref, reason: string) => {
      const key = `${agent}|${refKey(ref)}|${reason}`
      if (logged.has(key)) return
      logged.add(key)
      warn(`skip ${agent} ${refKey(ref)}: ${reason}`)
    }

    const circuitKey = (agent: string, tierName: string) =>
      `circuit/${agent}/${encodeURIComponent(tierName)}`

    const readCircuit = async (agent: string, tierName: string): Promise<Circuit> => {
      try {
        const value = (await ctx.storage.get(circuitKey(agent, tierName))) as Circuit | undefined
        return value && typeof value.openUntil === "number" && Number.isFinite(value.openUntil)
          ? { openUntil: value.openUntil }
          : { openUntil: 0 }
      } catch (error) {
        warn(`failed to read circuit for ${agent}/${tierName}:`, error)
        return { openUntil: 0 }
      }
    }

    const writeCircuit = async (agent: string, tierName: string, circuit: Circuit) => {
      try {
        await ctx.storage.set(circuitKey(agent, tierName), circuit)
      } catch (error) {
        warn(`failed to write circuit for ${agent}/${tierName}:`, error)
      }
    }

    const readCircuits = async (agent: string, tiers: readonly ResolvedTier[]): Promise<number[]> =>
      Promise.all(tiers.map((tier) => readCircuit(agent, tier.name).then((c) => c.openUntil)))

    const probingTier = (
      tiers: readonly ResolvedTier[],
      circuits: readonly number[],
      index: number,
      now: number,
    ) =>
      tiers.length > 1 &&
      circuitHalfOpen({ openUntil: circuits[index] }, now) &&
      tierCooldown(tiers[index]) !== undefined

    const markExhausted = async (agent: string, tier: ResolvedTier) => {
      const seconds = tierCooldown(tier)
      await writeCircuit(agent, tier.name, {
        openUntil: seconds !== undefined ? Date.now() + seconds * 1000 : 0,
      })
    }

    const reserveTier = async (agent: string, tier: ResolvedTier) => {
      const seconds = tierCooldown(tier)
      if (seconds !== undefined) {
        await writeCircuit(agent, tier.name, { openUntil: Date.now() + seconds * 1000 })
      }
    }

    const listModels = async (): Promise<Map<string, ModelInfo> | undefined> => {
      try {
        const result = await ctx.model.list()
        const data = Array.isArray(result)
          ? result
          : Array.isArray((result as { data?: unknown }).data)
            ? ((result as { data: ModelInfo[] }).data)
            : []
        const models = new Map<string, ModelInfo>()
        for (const model of data) {
          if (!model?.providerID || !model?.id) continue
          models.set(`${model.providerID}/${model.id}`, model)
        }
        return models
      } catch (error) {
        warn("model list unavailable; candidate validation skipped:", error)
        return
      }
    }

    const getSession = async (sessionID: string): Promise<SessionInfo | undefined> => {
      try {
        return (await ctx.session.get({ sessionID })) as SessionInfo | undefined
      } catch {
        return
      }
    }

    // Raw config: `disabled` is kept distinct from absence so callers can
    // ignore a disabled agent while an absent one inherits defaultTiers.
    const agentConfig = (agent: string | undefined): AgentConfig | undefined => {
      if (!agent) return
      return options.agents?.[agent]
    }

    const pick = async (
      sessionID: string,
      agentName: string,
      candidates: Ref[],
      cursor: number,
    ): Promise<{ ref: Ref; next: number } | undefined> => {
      let at = cursor
      const models = await listModels()
      while (at < candidates.length) {
        const found = findNext(candidates, at, models)
        for (const skipped of found.skipped) warnSkip(agentName, skipped.ref, skipped.reason)
        if (!found.ref) return
        const key = `${sessionID}|${refKey(found.ref)}`
        expected.add(key)
        try {
          await ctx.session.switchModel({ sessionID, model: modelRef(found.ref) })
          return { ref: found.ref, next: found.next }
        } catch (error) {
          warnSkip(
            agentName,
            found.ref,
            `switch failed: ${error instanceof Error ? error.message : String(error)}`,
          )
          at = found.next
        } finally {
          setTimeout(() => expected.delete(key), 2000)
        }
      }
      return
    }

    const isFirstPrompt = async (sessionID: string): Promise<boolean> => {
      try {
        const messages = await ctx.session.context({ sessionID })
        return !Array.isArray(messages) || messages.length === 0
      } catch {
        return true
      }
    }

    const buildPlan = async (
      session: SessionInfo,
      agentName: string,
      agent: AgentConfig | undefined,
      fresh: boolean,
    ): Promise<Plan | undefined> => {
      const sessionID = session.id
      const tiers = resolveTiers(agent, options.tiers, options.defaultTiers)
      if (!tiers.length) return

      const now = Date.now()
      const circuits = await readCircuits(agentName, tiers)

      // After a plugin restart the plan is gone but the session model is still
      // sticky. Continue from it instead of re-rolling the tier.
      if (!fresh && session.model) {
        const current = session.model
        for (let i = 0; i < tiers.length; i++) {
          const tier = tiers[i]
          if (!tier.models.some((ref) => sameModel(ref, current))) continue
          const rest = tierCandidates(tier).filter((ref) => !sameModel(ref, current))
          return makePlan({
            agent: agentName,
            tierIndex: i,
            tierName: tier.name,
            candidates: [current, ...rest],
            cursor: 1,
            current,
            cycleStart: i,
          })
        }
      }

      // Start at the lowest tier whose own cooldown is not still cooling;
      // if every tier is cooling, use the highest tier anyway.
      let start = tiers.findIndex((_, i) => !circuitOpen({ openUntil: circuits[i] }, now))
      if (start < 0) start = tiers.length - 1
      const probingStart = probingTier(tiers, circuits, start, now)

      const visited: number[] = []
      for (let step = 0; step < tiers.length; step++) {
        const i = (start + step) % tiers.length
        const tier = tiers[i]
        const candidates = tierCandidates(tier)
        const picked = await pick(sessionID, agentName, candidates, 0)
        if (!picked) {
          visited.push(i)
          await markExhausted(agentName, tier)
          continue
        }
        if (probingStart && i === start) await reserveTier(agentName, tier)
        return makePlan({
          agent: agentName,
          tierIndex: i,
          tierName: tier.name,
          candidates,
          cursor: picked.next,
          current: picked.ref,
          probing: probingStart && i === start,
          cycleStart: start,
          cycle: i < start ? 1 : 0,
          exhausted: visited,
        })
      }
      return
    }

    const ensurePlanUnlocked = async (
      session: SessionInfo,
      fresh?: boolean,
    ): Promise<Plan | undefined> => {
      const existing = plans.get(session.id)
      if (existing) return existing
      // session.created and prompt admission can race; build once per session.
      const inflight = building.get(session.id)
      if (inflight) return inflight
      if (!session.agent) return
      const agent = agentConfig(session.agent)
      if (agent?.disabled === true) return
      const promise = (async () => {
        const freshValue = fresh ?? (await isFirstPrompt(session.id))
        const plan = await buildPlan(session, String(session.agent), agent, freshValue)
        if (plan) plans.set(session.id, plan)
        return plan
      })()
      building.set(session.id, promise)
      try {
        return await promise
      } finally {
        building.delete(session.id)
      }
    }

    const ensurePlan = (session: SessionInfo, fresh?: boolean): Promise<Plan | undefined> =>
      withSessionLock(session.id, () => ensurePlanUnlocked(session, fresh))

    const syncModel = async (session: SessionInfo, plan: Plan) => {
      if (!session.model || sameModel(plan.current, session.model)) return
      try {
        await ctx.session.switchModel({ sessionID: session.id, model: modelRef(plan.current) })
        log(`restored ${plan.tierName} model agent=${plan.agent} model=${refKey(plan.current)}`)
      } catch (error) {
        warn(`failed to restore model for ${session.id}:`, error)
      }
    }

    const onCreated = async (data: any) => {
      // Session-based: initial random pick only for child sessions.
      if (!data?.sessionID || !data.parentID) return
      const session: SessionInfo = {
        id: String(data.sessionID),
        parentID: String(data.parentID),
        agent: data.agent ? String(data.agent) : undefined,
        model: data.model,
      }
      if (!session.agent) {
        const fetched = await getSession(session.id)
        if (!fetched?.parentID) return
        const plan = await ensurePlan(fetched, true)
        if (plan) {
          log(
            `initial session=${session.id} agent=${plan.agent} tier=${plan.tierName} model=${refKey(plan.current)}`,
          )
        }
        return
      }
      const plan = await ensurePlan(session, true)
      if (plan) {
        log(
          `initial session=${session.id} agent=${plan.agent} tier=${plan.tierName} model=${refKey(plan.current)}`,
        )
      }
    }

    const onPrompt = async (event: any) => {
      const sessionID = event?.sessionID ? String(event.sessionID) : ""
      if (!sessionID) return
      await withSessionLock(sessionID, async () => {
        const session = await getSession(sessionID)
        if (!session) {
          plans.delete(sessionID)
          return
        }
        // Session-based: only child sessions get prompt-time actions.
        if (!session.parentID) return
        if (!session.agent) {
          plans.delete(sessionID)
          return
        }
        const agent = agentConfig(session.agent)
        if (agent?.disabled === true) {
          plans.delete(sessionID)
          return
        }
        // Agent switched mid-session: drop the stale plan, rebuild below.
        const stale = plans.get(sessionID)
        if (stale && session.agent && stale.agent !== session.agent) plans.delete(sessionID)

        const plan = await ensurePlanUnlocked(session)
        if (!plan) return
        const tiers = resolveTiers(agent, options.tiers, options.defaultTiers)
        const currentTier = tiers[plan.tierIndex]
        if (!currentTier || currentTier.name !== plan.tierName) {
          plans.delete(sessionID)
          return
        }

        await syncModel(session, plan)
        if (plan.tierIndex === 0 || plan.sticky) return

        // Return down only to a lower tier carrying its own cooldown > 0
        // whose cooldown has expired. Zero-cooldown tiers are re-entered
        // solely by wrap-around on exhaustion.
        const now = Date.now()
        const circuits = await readCircuits(plan.agent, tiers)
        const target = eligibleReturnTier(tiers, plan.tierIndex, circuits, now)
        if (target === undefined) return
        const targetTier = tiers[target]
        const probing = circuitHalfOpen({ openUntil: circuits[target] }, now)
        const candidates = tierCandidates(targetTier)
        const picked = await pick(sessionID, plan.agent, candidates, 0)
        if (!picked) return
        if (probing) await reserveTier(plan.agent, targetTier)
        plans.set(sessionID, makePlan({
          agent: plan.agent,
          tierIndex: target,
          tierName: targetTier.name,
          candidates,
          cursor: picked.next,
          current: picked.ref,
          probing,
          cycleStart: target,
        }))
        log(`${currentTier.name} -> ${targetTier.name}${probing ? " probe" : ""} agent=${plan.agent} model=${refKey(picked.ref)}`)
      })
    }

    const planForRetry = async (
      agentName: string,
      agent: AgentConfig | undefined,
      failed: Ref,
    ): Promise<Plan | undefined> => {
      const tiers = resolveTiers(agent, options.tiers, options.defaultTiers)
      if (!tiers.length) return

      const now = Date.now()
      const circuits = await readCircuits(agentName, tiers)
      const failedTier = tiers.findIndex((tier) =>
        tier.models.some((ref) => sameModel(ref, failed)),
      )

      let tierIndex: number
      let exhausted: number[] = []
      if (failedTier < 0) {
        tierIndex = 0
      } else if (
        circuitOpen({ openUntil: circuits[failedTier] }, now) &&
        tiers.length > 1
      ) {
        // Failed tier is still cooling: skip upward (wrapping past the top).
        tierIndex = failedTier + 1 >= tiers.length ? 0 : failedTier + 1
        exhausted = [failedTier]
      } else {
        tierIndex = failedTier
      }

      const tier = tiers[tierIndex]
      const probing = probingTier(tiers, circuits, tierIndex, now)
      if (probing) await reserveTier(agentName, tier)
      const ordered = orderForRetry(tierCandidates(tier), failed)
      return makePlan({
        agent: agentName,
        tierIndex,
        tierName: tier.name,
        candidates: ordered.candidates,
        cursor: ordered.cursor,
        current: failed,
        probing,
        cycleStart: tierIndex,
        exhausted,
      })
    }

    // Advance past plan.current after a failure: next candidate in the tier,
    // else next tiers circularly, stopping after a full cycle. Shared by the
    // retry hook and the event-path failures (zero-output step, execution
    // failed) so the anti-loop ladder applies everywhere. Random tiers
    // re-draw from the models that have not consecutively failed; first
    // tiers keep walking their candidate order from the cursor.
    // Callers hold the session lock.
    const advanceAfterFailure = async (
      sessionID: string,
      plan: Plan,
      tiers: readonly ResolvedTier[],
      cause: string,
    ): Promise<Ref | undefined> => {
      if (plans.get(sessionID) !== plan) {
        log(`failure switch declined session=${sessionID} reason=plan-changed`)
        return
      }
      const failedRef = plan.current
      const startTier = plan.tierIndex
      let probing = plan.probing
      let current = plan
      let tierIndex = plan.tierIndex
      let candidates = plan.candidates
      let cursor = plan.cursor
      let cycle = plan.cycle
      let exhausted = [...plan.exhausted]
      let failedInTier = [...plan.failedInTier]
      if (
        tiers[startTier]?.models.some((ref) => sameModel(ref, failedRef)) &&
        !failedInTier.some((ref) => sameModel(ref, failedRef))
      ) {
        failedInTier.push(failedRef)
      }
      while (true) {
        if (tiers[tierIndex].startFrom === "random") {
          candidates = randomRemainingCandidates(tiers[tierIndex], failedInTier)
          cursor = 0
        }
        const found = await pick(sessionID, plan.agent, candidates, cursor)
        if (found) {
          plans.set(sessionID, makePlan({
            agent: plan.agent,
            tierIndex,
            tierName: tiers[tierIndex].name,
            candidates,
            cursor: found.next,
            current: found.ref,
            failedInTier,
            probing: tierIndex === startTier && probing,
            cycleStart: plan.cycleStart,
            cycle,
            exhausted,
          }))
          notifySwitch(failedRef, found.ref, cause, sessionID)
          return found.ref
        }

        if (!exhausted.includes(tierIndex)) exhausted.push(tierIndex)
        await markExhausted(plan.agent, tiers[tierIndex])
        const advance = advanceTier(tierIndex, tiers.length, plan.cycleStart, cycle, exhausted)
        if (!advance) {
          // Full cycle(s) with no success: break out, no further switches.
          plans.set(sessionID, makePlan({
            ...current,
            tierIndex,
            tierName: tiers[tierIndex].name,
            candidates,
            cursor: candidates.length,
            failedInTier,
            probing: false,
            cycle,
            exhausted,
          }))
          log(`all tiers exhausted agent=${plan.agent}; giving up`)
          return
        }

        const from = tiers[tierIndex].name
        tierIndex = advance.tierIndex
        cycle = advance.cycle
        exhausted = advance.exhausted
        candidates = tierCandidates(tiers[tierIndex])
        cursor = 0
        probing = false
        failedInTier = []
        current = {
          ...current,
          tierIndex,
          tierName: tiers[tierIndex].name,
          candidates,
          cursor: 0,
          failedInTier,
          probing: false,
          cycle,
          exhausted,
        }
        log(`${from} exhausted -> ${tiers[tierIndex].name} agent=${plan.agent} cycle=${cycle}`)
      }
    }

    // Plan for an event-path failure (no retry event/model attached): the
    // stored plan, validated, or rebuilt around the session's current model.
    const planForFailedSession = async (sessionID: string): Promise<Plan | undefined> => {
      const existing = plans.get(sessionID)
      if (existing) {
        const agent = agentConfig(existing.agent)
        if (agent?.disabled === true) {
          plans.delete(sessionID)
          log(`failure switch declined session=${sessionID} reason=agent-disabled agent=${existing.agent}`)
          return
        }
        const tiers = resolveTiers(agent, options.tiers, options.defaultTiers)
        if (tiers[existing.tierIndex]?.name !== existing.tierName) {
          plans.delete(sessionID)
          log(`failure switch declined session=${sessionID} reason=tier-changed agent=${existing.agent}`)
          return
        }
        return existing
      }
      const session = await getSession(sessionID)
      const agentName = session?.agent
      const agent = agentConfig(agentName)
      if (!session?.model) {
        log(`failure switch declined session=${sessionID} reason=no-session-model`)
        return
      }
      if (!agentName) {
        log(`failure switch declined session=${sessionID} reason=agent-not-configured agent=-`)
        return
      }
      if (agent?.disabled === true) {
        log(`failure switch declined session=${sessionID} reason=agent-disabled agent=${agentName}`)
        return
      }
      const plan = await planForRetry(agentName, agent, session.model)
      if (!plan) {
        log(`failure switch declined session=${sessionID} reason=no-plan`)
        return
      }
      plans.set(sessionID, plan)
      log(
        `failure plan session=${sessionID} agent=${plan.agent} tier=${plan.tierName} failed=${refKey(plan.current)} probing=${plan.probing}`,
      )
      return plan
    }

    const switchAfterFailure = async (sessionID: string, reason: string, cause: string = reason) => {
      await withSessionLock(sessionID, async () => {
        const plan = await planForFailedSession(sessionID)
        if (!plan) return
        const agent = agentConfig(plan.agent)
        if (agent?.disabled === true) return
        const tiers = resolveTiers(agent, options.tiers, options.defaultTiers)
        log(
          `${reason} session=${sessionID} agent=${plan.agent} tier=${plan.tierName} model=${refKey(plan.current)}`,
        )
        const found = await advanceAfterFailure(sessionID, plan, tiers, cause)
        if (found) {
          log(`${reason} fallback session=${sessionID} agent=${plan.agent} model=${refKey(found)}`)
        } else {
          log(`${reason} declined session=${sessionID} reason=no-next-model agent=${plan.agent}`)
        }
      })
    }

    // step.ended data carries tokens but no parts; fetch the step's parts
    // from session context to confirm there is no text/tool output.
    const contextStepParts = async (sessionID: string, assistantMessageID?: string): Promise<unknown> => {
      try {
        const raw: any = await ctx.session.context({ sessionID })
        const messages = Array.isArray(raw) ? raw : (raw?.messages ?? raw?.data)
        if (!Array.isArray(messages) || messages.length === 0) return
        const match =
          (assistantMessageID
            ? messages.find(
                (m: any) => m?.id === assistantMessageID || m?.messageID === assistantMessageID,
              )
            : undefined) ??
          [...messages].reverse().find((m: any) => !m?.role || m.role === "assistant")
        if (!match) return
        return match.parts ?? match.content ?? match.message?.parts ?? match.message?.content
      } catch {
        return
      }
    }

    const onRetry = async (event: any) => {
      const sessionID = event?.sessionID ? String(event.sessionID) : ""
      const modelDesc = event.model ? refKey(event.model) : "-"
      if (!sessionID) {
        log(`retry declined reason=no-session-id model=${modelDesc}`)
        return
      }
      if (!event.model) {
        log(`retry declined session=${sessionID} reason=no-model`)
        return
      }
      if (!shouldFallback(event.error)) {
        log(
          `retry declined session=${sessionID} model=${modelDesc} reason=user-interrupt type=${event.error?.type ?? "-"} status=${event.error?.status ?? "-"} message=${String(event.error?.message ?? "").slice(0, 160)}`,
        )
        return
      }

      await withSessionLock(sessionID, async () => {
        let plan = plans.get(sessionID)
        if (!plan) {
          const session = await getSession(sessionID)
          if (!session) {
            log(`retry declined session=${sessionID} model=${modelDesc} reason=session-not-found`)
            return
          }
          const agentName = session.agent ?? (event.agent ? String(event.agent) : undefined)
          const agent = agentConfig(agentName)
          if (!agentName) {
            log(
              `retry declined session=${sessionID} model=${modelDesc} reason=agent-not-configured agent=-`,
            )
            return
          }
          if (agent?.disabled === true) {
            log(
              `retry declined session=${sessionID} model=${modelDesc} reason=agent-disabled agent=${agentName}`,
            )
            return
          }
          if (session.model && !sameModel(session.model, event.model)) {
            log(
              `retry declined session=${sessionID} reason=model-mismatch sessionModel=${refKey(session.model)} eventModel=${modelDesc}`,
            )
            return
          }
          plan = await planForRetry(String(agentName), agent, event.model)
          if (!plan) {
            log(`retry declined session=${sessionID} model=${modelDesc} reason=no-plan`)
            return
          }
          plans.set(sessionID, plan)
          log(
            `retry plan session=${sessionID} agent=${plan.agent} tier=${plan.tierName} failed=${refKey(plan.current)} probing=${plan.probing}`,
          )
        } else {
          // Agent switched mid-session: rebuild from the session's current agent.
          const session = await getSession(sessionID)
          if (session?.agent && session.agent !== plan.agent) {
            const agent = agentConfig(session.agent)
            if (agent?.disabled === true) {
              plans.delete(sessionID)
              log(
                `retry declined session=${sessionID} model=${modelDesc} reason=agent-disabled agent=${session.agent}`,
              )
              return
            }
            if (session.model && !sameModel(session.model, event.model)) {
              log(
                `retry declined session=${sessionID} reason=model-mismatch sessionModel=${refKey(session.model)} eventModel=${modelDesc}`,
              )
              return
            }
            const rebuilt = await planForRetry(session.agent, agent, event.model)
            if (!rebuilt) {
              plans.delete(sessionID)
              log(`retry declined session=${sessionID} model=${modelDesc} reason=no-plan`)
              return
            }
            plan = rebuilt
            plans.set(sessionID, plan)
            log(
              `retry plan session=${sessionID} agent=${plan.agent} tier=${plan.tierName} failed=${refKey(plan.current)} probing=${plan.probing} reason=agent-change`,
            )
          }
        }

        const agent = agentConfig(plan.agent)
        if (agent?.disabled === true) {
          plans.delete(sessionID)
          log(`retry declined session=${sessionID} model=${modelDesc} reason=agent-disabled agent=${plan.agent}`)
          return
        }
        const tiers = resolveTiers(agent, options.tiers, options.defaultTiers)
        if (tiers[plan.tierIndex]?.name !== plan.tierName) {
          plans.delete(sessionID)
          log(
            `retry declined session=${sessionID} model=${modelDesc} reason=tier-changed agent=${plan.agent} planTier=${plan.tierName}`,
          )
          return
        }
        if (!sameModel(plan.current, event.model)) {
          log(
            `retry declined session=${sessionID} reason=stale-model planModel=${refKey(plan.current)} eventModel=${modelDesc}`,
          )
          return
        }

        log(
          `retry session=${sessionID} agent=${plan.agent} model=${refKey(plan.current)} tier=${plan.tierName} type=${event.error?.type ?? "-"} status=${event.error?.status ?? "-"} message=${String(event.error?.message ?? "").slice(0, 160)}`,
        )

        const found = await advanceAfterFailure(sessionID, plan, tiers, errorCause(event.error) || "retry")
        if (found) {
          event.decision = { retry: true, delay: 0 }
          log(
            `${plans.get(sessionID)?.tierName ?? tiers[plan.tierIndex].name} fallback agent=${plan.agent} model=${refKey(found)}`,
          )
        }
      })
    }

    // Any successful step ends the failure episode: traversal restarts
    // from the tier that just succeeded.
    const closeProbe = async (sessionID: string) => {
      const plan = plans.get(sessionID)
      if (!plan) return
      const agent = agentConfig(plan.agent)
      if (agent?.disabled === true) {
        plans.delete(sessionID)
        return
      }
      const tiers = resolveTiers(agent, options.tiers, options.defaultTiers)
      if (tiers[plan.tierIndex]?.name !== plan.tierName) {
        plans.delete(sessionID)
        return
      }
      const wasProbing = plan.probing
      plan.cycleStart = plan.tierIndex
      plan.cycle = 0
      plan.exhausted = []
      plan.failedInTier = []
      plan.probing = false
      if (wasProbing) {
        await writeCircuit(plan.agent, plan.tierName, { openUntil: 0 })
        log(`${plan.tierName} probe succeeded agent=${plan.agent}; circuit closed`)
      }
    }

    const reopenProbe = async (sessionID: string) => {
      const plan = plans.get(sessionID)
      if (!plan?.probing) return
      const agent = agentConfig(plan.agent)
      if (agent?.disabled === true) {
        plans.delete(sessionID)
        return
      }
      const tiers = resolveTiers(agent, options.tiers, options.defaultTiers)
      if (tiers[plan.tierIndex]?.name !== plan.tierName) {
        plans.delete(sessionID)
        return
      }
      plan.probing = false
      const seconds = tierCooldown(tiers[plan.tierIndex])
      if (seconds !== undefined) {
        await writeCircuit(plan.agent, plan.tierName, { openUntil: Date.now() + seconds * 1000 })
        log(`${plan.tierName} probe failed agent=${plan.agent}; circuit reopened for ${seconds}s`)
      } else {
        log(`${plan.tierName} probe failed agent=${plan.agent}`)
      }
    }

    // Re-anchor a session's plan on a manually picked model: it becomes
    // current in its tier (tier 0 when it belongs to no tier), with a fresh
    // failure cycle and a sticky hold that pins the model until a failure
    // advances the plan or the agent changes.
    const anchorPlan = (sessionID: string, agentName: string, ref: Ref) => {
      const agent = agentConfig(agentName)
      const tiers = resolveTiers(agent, options.tiers, options.defaultTiers)
      if (agent?.disabled === true || !tiers.length) {
        plans.delete(sessionID)
        return
      }
      const at = findTier(tiers, ref)
      const tierIndex = at < 0 ? 0 : at
      const ordered = orderForRetry(tierCandidates(tiers[tierIndex]), ref)
      plans.set(sessionID, makePlan({
        agent: agentName,
        tierIndex,
        tierName: tiers[tierIndex].name,
        candidates: ordered.candidates,
        cursor: ordered.cursor,
        current: ref,
        cycleStart: tierIndex,
        sticky: true,
      }))
      log(
        `manual model selected session=${sessionID} agent=${agentName} tier=${tiers[tierIndex].name} model=${refKey(ref)}`,
      )
    }

    // Model selection from the TUI picker: switches a child session directly,
    // bypassing pick()/circuits, then re-anchors its plan.
    const applyManualSwitch = async (
      sessionID: string,
      ref: Ref,
    ): Promise<{ ok: boolean; message: string }> => {
      return withSessionLock(sessionID, async () => {
        const session = await getSession(sessionID)
        if (!session) return { ok: false, message: "Session not found." }
        if (!session.parentID) return { ok: false, message: "Not a subagent session." }
        const key = `${sessionID}|${refKey(ref)}`
        expected.add(key)
        const cleanup = setTimeout(() => expected.delete(key), 2000)
        ;(cleanup as unknown as { unref?: () => void }).unref?.()
        try {
          await ctx.session.switchModel({ sessionID, model: modelRef(ref) })
        } catch (error) {
          expected.delete(key)
          clearTimeout(cleanup)
          return { ok: false, message: error instanceof Error ? error.message : String(error) }
        }
        if (session.agent) anchorPlan(sessionID, session.agent, ref)
        return { ok: true, message: `Switched ${sessionID} to ${refKey(ref)}.` }
      })
    }

    const switchModelHandler = async (
      input: any,
    ): Promise<{ ok: boolean; message: string }> => {
      const invalid = (message: string) => ({ ok: false, message })
      const bounded = (value: unknown): string | undefined => {
        if (typeof value !== "string") return
        const trimmed = value.trim()
        if (!trimmed || trimmed.length > 256) return
        return trimmed
      }
      if (!input || typeof input !== "object") return invalid("Invalid switch request.")
      const { sessionID, model } = input as any
      const cleanSessionID = bounded(sessionID)
      if (!cleanSessionID) return invalid("Invalid sessionID.")
      if (!model || typeof model !== "object") return invalid("Invalid model.")
      const providerID = bounded(model.providerID)
      if (!providerID || providerID.includes("/") || providerID.includes("#")) {
        return invalid("Invalid model providerID.")
      }
      const id = bounded(model.id)
      if (!id || id.includes("#")) return invalid("Invalid model id.")
      const variant = model.variant === undefined ? undefined : bounded(model.variant)
      if (model.variant !== undefined && !variant) return invalid("Invalid model variant.")
      const ref: Ref = variant ? { providerID, id, variant } : { providerID, id }
      return applyManualSwitch(cleanSessionID, ref)
    }

    try {
      switchRpc = (await ctx.rpc?.register(SwitchToast, {
        switchModel: switchModelHandler,
      } as any)) as typeof switchRpc
    } catch {}

    // Manual model selection event re-anchors the plan. The plugin's own
    // switches are marked in pick() and in applyManualSwitch, and ignored
    // here; only sessions that already have a plan are affected.
    const onModelSelected = async (data: any) => {
      const sessionID = data?.sessionID ? String(data.sessionID) : ""
      const ref = data?.model as Ref | undefined
      if (!sessionID || !ref?.providerID || !ref?.id) return
      if (expected.delete(`${sessionID}|${refKey(ref)}`)) return
      const plan = plans.get(sessionID)
      if (!plan || sameModel(plan.current, ref)) return
      anchorPlan(sessionID, plan.agent, ref)
    }

    const onEvent = async (event: any) => {
      const data = event?.data
      if (!data) return
      if (event.type === "session.created") {
        await onCreated(data)
        return
      }
      const sessionID = data.sessionID ? String(data.sessionID) : ""
      if (!sessionID) return
      if (event.type === "session.step.ended") {
        if (data.finish !== "error") {
          if (isUserInterrupt(data.error)) {
            log(`step.ended user interrupt session=${sessionID}; ignoring`)
          } else {
            let step: any = data
            const out = stepOutputTokens(data)
            if (
              (data.finish === "length" || data.finish === "stop") &&
              (out === undefined || out === 0)
            ) {
              const parts = await contextStepParts(
                sessionID,
                data.assistantMessageID ? String(data.assistantMessageID) : undefined,
              )
              if (parts !== undefined) step = { ...data, parts }
            }
            // Zero-output step: a failure episode, not a success — switch
            // models for the next step instead of closing the probe.
            if (isZeroOutputStep(step)) {
              const outTokens = stepOutputTokens(step)
              const cause = [
                "zero-output",
                data.finish ? `finish=${data.finish}` : undefined,
                outTokens !== undefined ? `output=${outTokens}` : undefined,
              ]
                .filter(Boolean)
                .join(" ")
              await switchAfterFailure(sessionID, "zero-output", cause)
            } else await closeProbe(sessionID)
          }
        }
        return
      }
      if (event.type === "session.execution.succeeded") {
        await closeProbe(sessionID)
        return
      }
      if (event.type === "session.execution.failed") {
        // Covers pre-step failures (e.g. provider.no-route) that never reach
        // the retry hook: switch for the next attempt, bounded by the ladder.
        if (shouldFallback(data.error)) {
          await reopenProbe(sessionID)
          await switchAfterFailure(sessionID, "execution-failed", errorCause(data.error) || "execution-failed")
        } else {
          log(
            `execution.failed declined session=${sessionID} reason=user-interrupt type=${data.error?.type ?? "-"} status=${data.error?.status ?? "-"} message=${String(data.error?.message ?? "").slice(0, 160)}`,
          )
          await reopenProbe(sessionID)
        }
        return
      }
      if (event.type === "session.execution.interrupted") {
        await reopenProbe(sessionID)
        return
      }
      if (event.type === "session.model.selected") {
        await onModelSelected(data)
        return
      }
      if (event.type === "session.deleted") plans.delete(sessionID)
    }

    const promptHook = await ctx.session.hook("prompt", async (event: any) => {
      try {
        await onPrompt(event)
      } catch (error) {
        warn("prompt hook failed:", error)
      }
    })

    const retryHook = await ctx.session.hook("retry", async (event: any) => {
      try {
        await onRetry(event)
      } catch (error) {
        warn("retry hook failed:", error)
      }
    })

    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: [
            "session.created",
            "session.deleted",
            "session.model.selected",
            "session.step.ended",
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
          ],
          signal: controller.signal,
        })) {
          try {
            await onEvent(event)
          } catch (error) {
            warn("event handler failed:", error)
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) warn("event stream ended:", error)
      }
    })()

    const agents = Object.keys(options.agents ?? {})
    log(`loaded for ${agents.length} agent(s)`, agents)
    if (agents.length === 0) log(`no agents configured in ${configFilePath()}`)

    return async () => {
      controller.abort()
      if (reloadTimer) clearTimeout(reloadTimer)
      watcher?.close()
      await promptHook.dispose()
      await retryHook.dispose()
    }
  },
})
