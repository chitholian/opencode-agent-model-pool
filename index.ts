import { appendFileSync, mkdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin"
import {
  circuitHalfOpen,
  circuitOpen,
  findNext,
  groupDisabled,
  modelRef,
  orderForRetry,
  parseGroup,
  refKey,
  resolveCooldown,
  sameModel,
  shouldFallback,
  shuffle,
  type AgentConfig,
  type Circuit,
  type ModelInfo,
  type Plan,
  type PluginOptions,
  type Ref,
} from "./pool"

type SessionInfo = {
  id: string
  parentID?: string
  agent?: string
  model?: Ref
}

const CONFIG_HOME = process.env.XDG_CONFIG_HOME
  ? join(process.env.XDG_CONFIG_HOME, "opencode")
  : join(homedir(), ".config", "opencode")

const CONFIG_FILE = join(CONFIG_HOME, "agent-model-pool.json")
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
  id: "local.agent-model-pool",
  async setup(ctx) {
    const plans = new Map<string, Plan>()
    const building = new Map<string, Promise<Plan | undefined>>()
    const logged = new Set<string>()
    const cooldownLogged = new Set<string>()
    const controller = new AbortController()

    const log = (...parts: unknown[]) => writeLog("INFO", parts)
    const warn = (...parts: unknown[]) => writeLog("WARN", parts)
    const note = (...parts: unknown[]) => writeLog("INFO", parts)

    const loadOptions = (): PluginOptions => {
      const inline = ctx.options as unknown as PluginOptions | undefined
      if (inline && Object.keys(inline).length > 0) return inline
      try {
        return JSON.parse(readFileSync(CONFIG_FILE, "utf8")) as PluginOptions
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== "ENOENT") warn(`failed to read ${CONFIG_FILE}:`, error)
        return { agents: {} }
      }
    }

    const options = loadOptions()

    const warnSkip = (agent: string, ref: Ref, reason: string) => {
      const key = `${agent}|${refKey(ref)}|${reason}`
      if (logged.has(key)) return
      logged.add(key)
      warn(`skip ${agent} ${refKey(ref)}: ${reason}`)
    }

    const noteCooldown = (agent: string, cooldown: ReturnType<typeof resolveCooldown>) => {
      for (const source of cooldown.invalid) {
        const key = `${agent}|cooldown|${source}`
        if (cooldownLogged.has(key)) continue
        cooldownLogged.add(key)
        warn(`invalid ${source} probeCooldownSeconds for ${agent}; using ${cooldown.seconds}`)
      }
    }

    const circuitKey = (agent: string) => `circuit/${agent}`

    const readCircuit = async (agent: string): Promise<Circuit> => {
      try {
        const value = (await ctx.storage.get(circuitKey(agent))) as Circuit | undefined
        return value && typeof value.openUntil === "number" && Number.isFinite(value.openUntil)
          ? { openUntil: value.openUntil }
          : { openUntil: 0 }
      } catch (error) {
        warn(`failed to read circuit for ${agent}:`, error)
        return { openUntil: 0 }
      }
    }

    const writeCircuit = async (agent: string, circuit: Circuit) => {
      try {
        await ctx.storage.set(circuitKey(agent), circuit)
      } catch (error) {
        warn(`failed to write circuit for ${agent}:`, error)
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
        warn("model list unavailable; pickup validation skipped:", error)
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

    const getChild = async (sessionID: string): Promise<SessionInfo | undefined> => {
      const session = await getSession(sessionID)
      return session?.parentID ? session : undefined
    }

    const agentConfig = (agent: string | undefined): AgentConfig | undefined => {
      if (!agent) return
      const config = options.agents?.[agent]
      return config && config.disabled !== true ? config : undefined
    }

    const groupCandidates = (agent: AgentConfig, group: "free" | "paid"): Ref[] => {
      const refs = parseGroup(agent[group])
      return group === "free" ? shuffle(refs) : refs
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
      agent: AgentConfig,
      fresh: boolean,
    ): Promise<Plan | undefined> => {
      const sessionID = session.id
      const free = groupCandidates(agent, "free")
      const paid = groupCandidates(agent, "paid")
      const freeOn = !groupDisabled(agent.free) && free.length > 0
      const paidOn = !groupDisabled(agent.paid) && paid.length > 0
      if (!freeOn && !paidOn) return

      const circuit = await readCircuit(agentName)
      const now = Date.now()
      const cooldown = resolveCooldown(agent, options)
      noteCooldown(agentName, cooldown)

      // After a plugin restart the plan is gone but the session model is still
      // sticky. Continue from it instead of re-rolling the group.
      if (!fresh && session.model) {
        const current = session.model
        const freeRefs = parseGroup(agent.free)
        if (freeOn && freeRefs.some((ref) => sameModel(ref, current))) {
          const rest = free.filter((ref) => !sameModel(ref, current))
          return {
            agent: agentName,
            group: "free",
            candidates: [current, ...rest],
            cursor: 1,
            current,
            probing: false,
          }
        }
        const paidRefs = parseGroup(agent.paid)
        if (paidOn && paidRefs.some((ref) => sameModel(ref, current))) {
          const rest = paid.filter((ref) => !sameModel(ref, current))
          return {
            agent: agentName,
            group: "paid",
            candidates: [current, ...rest],
            cursor: 1,
            current,
            probing: false,
          }
        }
      }

      const open = circuitOpen(circuit, now)
      const halfOpen = circuitHalfOpen(circuit, now)
      let triedFree = false

      if (freeOn && (!open || !paidOn)) {
        triedFree = true
        const probing = halfOpen && paidOn
        const picked = await pick(sessionID, agentName, free, 0)
        if (picked) {
          if (probing) {
            await writeCircuit(agentName, { openUntil: now + cooldown.seconds * 1000 })
          }
          return {
            agent: agentName,
            group: "free",
            candidates: free,
            cursor: picked.next,
            current: picked.ref,
            probing,
          }
        }
      }

      if (paidOn) {
        const picked = await pick(sessionID, agentName, paid, 0)
        if (picked) {
          return {
            agent: agentName,
            group: "paid",
            candidates: paid,
            cursor: picked.next,
            current: picked.ref,
            probing: false,
          }
        }
      }

      // If only free is enabled and the circuit is open, use it anyway. There
      // is no paid group to protect here.
      if (freeOn && !triedFree) {
        const picked = await pick(sessionID, agentName, free, 0)
        if (picked) {
          return {
            agent: agentName,
            group: "free",
            candidates: free,
            cursor: picked.next,
            current: picked.ref,
            probing: false,
          }
        }
      }
      return
    }

    const ensurePlan = async (session: SessionInfo, fresh?: boolean): Promise<Plan | undefined> => {
      const existing = plans.get(session.id)
      if (existing) return existing
      // session.created and prompt admission can race; build once per session.
      const inflight = building.get(session.id)
      if (inflight) return inflight
      const agent = agentConfig(session.agent)
      if (!agent) return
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

    const syncModel = async (session: SessionInfo, plan: Plan) => {
      if (!session.model || sameModel(plan.current, session.model)) return
      try {
        await ctx.session.switchModel({ sessionID: session.id, model: modelRef(plan.current) })
        log(`restored ${plan.group} model agent=${plan.agent} model=${refKey(plan.current)}`)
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
        const fetched = await getChild(session.id)
        if (!fetched) return
        const plan = await ensurePlan(fetched, true)
        if (plan) {
          note(
            `initial session=${session.id} agent=${plan.agent} group=${plan.group} model=${refKey(plan.current)}`,
          )
        }
        return
      }
      const plan = await ensurePlan(session, true)
      if (plan) {
        note(
          `initial session=${session.id} agent=${plan.agent} group=${plan.group} model=${refKey(plan.current)}`,
        )
      }
    }

    const onPrompt = async (event: any) => {
      const sessionID = event?.sessionID ? String(event.sessionID) : ""
      if (!sessionID) return
      const session = await getSession(sessionID)
      if (!session) {
        plans.delete(sessionID)
        return
      }
      // Session-based: only child sessions get prompt-time actions.
      if (!session.parentID) return
      const agent = agentConfig(session.agent)
      if (!agent) {
        plans.delete(sessionID)
        return
      }
      // Agent switched mid-session: drop the stale plan, rebuild below.
      const stale = plans.get(sessionID)
      if (stale && session.agent && stale.agent !== session.agent) plans.delete(sessionID)

      const plan = await ensurePlan(session)
      if (!plan) return
      if (groupDisabled(agent[plan.group])) {
        plans.delete(sessionID)
        return
      }

      await syncModel(session, plan)
      if (plan.group !== "paid") return
      if (groupDisabled(agent.free)) return
      const free = groupCandidates(agent, "free")
      if (!free.length) return

      const circuit = await readCircuit(plan.agent)
      const now = Date.now()
      const closed = circuit.openUntil === 0
      const halfOpen = circuitHalfOpen(circuit, now)
      if (!closed && !halfOpen) return

      const cooldown = resolveCooldown(agent, options)
      noteCooldown(plan.agent, cooldown)
      const probing = halfOpen
      const picked = await pick(sessionID, plan.agent, free, 0)
      if (!picked) return
      if (probing) {
        await writeCircuit(plan.agent, { openUntil: now + cooldown.seconds * 1000 })
      }
      plans.set(sessionID, {
        agent: plan.agent,
        group: "free",
        candidates: free,
        cursor: picked.next,
        current: picked.ref,
        probing,
      })
      log(`paid -> free${probing ? " probe" : ""} agent=${plan.agent} model=${refKey(picked.ref)}`)
    }

    const planForRetry = async (
      agentName: string,
      agent: AgentConfig,
      failed: Ref,
    ): Promise<Plan | undefined> => {
      const free = groupCandidates(agent, "free")
      const paid = groupCandidates(agent, "paid")
      const freeOn = !groupDisabled(agent.free) && free.length > 0
      const paidOn = !groupDisabled(agent.paid) && paid.length > 0
      if (!freeOn && !paidOn) return

      const circuit = await readCircuit(agentName)
      const now = Date.now()
      const cooldown = resolveCooldown(agent, options)
      noteCooldown(agentName, cooldown)
      const open = circuitOpen(circuit, now)
      const halfOpen = circuitHalfOpen(circuit, now)
      const useFree = freeOn && (!open || !paidOn)
      const probing = useFree && halfOpen && paidOn
      const list = useFree ? free : paid
      const ordered = orderForRetry(list, failed)
      if (probing) {
        await writeCircuit(agentName, { openUntil: now + cooldown.seconds * 1000 })
      }
      return {
        agent: agentName,
        group: useFree ? "free" : "paid",
        candidates: ordered.candidates,
        cursor: ordered.cursor,
        current: failed,
        probing,
      }
    }

    const onRetry = async (event: any) => {
      const sessionID = event?.sessionID ? String(event.sessionID) : ""
      if (!sessionID) return
      if (!event.model) return
      if (!shouldFallback(event.error)) return

      let plan = plans.get(sessionID)
      if (!plan) {
        const session = await getSession(sessionID)
        if (!session) return
        const agentName = session.agent ?? (event.agent ? String(event.agent) : undefined)
        const agent = agentConfig(agentName)
        if (!agent) return
        if (session.model && !sameModel(session.model, event.model)) return
        plan = await planForRetry(String(agentName), agent, event.model)
        if (!plan) return
        plans.set(sessionID, plan)
        note(
          `retry plan session=${sessionID} agent=${plan.agent} group=${plan.group} failed=${refKey(plan.current)} probing=${plan.probing}`,
        )
      } else {
        // Agent switched mid-session: rebuild from the session's current agent.
        const session = await getSession(sessionID)
        if (session?.agent && session.agent !== plan.agent) {
          const agent = agentConfig(session.agent)
          if (!agent) {
            plans.delete(sessionID)
            return
          }
          if (session.model && !sameModel(session.model, event.model)) return
          const rebuilt = await planForRetry(session.agent, agent, event.model)
          if (!rebuilt) {
            plans.delete(sessionID)
            return
          }
          plan = rebuilt
          plans.set(sessionID, plan)
          note(
            `retry plan session=${sessionID} agent=${plan.agent} group=${plan.group} failed=${refKey(plan.current)} probing=${plan.probing} reason=agent-change`,
          )
        }
      }

      const agent = agentConfig(plan.agent)
      if (!agent) {
        plans.delete(sessionID)
        return
      }
      if (groupDisabled(agent[plan.group])) {
        plans.delete(sessionID)
        return
      }
      if (!sameModel(plan.current, event.model)) return

      note(
        `retry session=${sessionID} agent=${plan.agent} model=${refKey(plan.current)} group=${plan.group} type=${event.error?.type ?? "-"} status=${event.error?.status ?? "-"} message=${String(event.error?.message ?? "").slice(0, 160)}`,
      )

      const cooldown = resolveCooldown(agent, options)
      noteCooldown(plan.agent, cooldown)
      const now = Date.now()

      if (plan.group === "free") {
        const found = await pick(sessionID, plan.agent, plan.candidates, plan.cursor)
        if (found) {
          plan.current = found.ref
          plan.cursor = found.next
          plans.set(sessionID, plan)
          event.decision = { retry: true, delay: 0 }
          log(`free fallback agent=${plan.agent} model=${refKey(found.ref)}`)
          return
        }

        if (!groupDisabled(agent.paid)) {
          const paid = groupCandidates(agent, "paid")
          if (paid.length > 0) {
            const picked = await pick(sessionID, plan.agent, paid, 0)
            if (picked) {
              await writeCircuit(plan.agent, { openUntil: now + cooldown.seconds * 1000 })
              plans.set(sessionID, {
                agent: plan.agent,
                group: "paid",
                candidates: paid,
                cursor: picked.next,
                current: picked.ref,
                probing: false,
              })
              event.decision = { retry: true, delay: 0 }
              log(
                `free exhausted -> paid agent=${plan.agent} model=${refKey(picked.ref)} cooldown=${cooldown.seconds}s`,
              )
              return
            }
          }
        }

        if (plan.probing) {
          await writeCircuit(plan.agent, { openUntil: now + cooldown.seconds * 1000 })
          plan.probing = false
          plans.set(sessionID, plan)
          log(`free probe failed agent=${plan.agent} cooldown=${cooldown.seconds}s`)
        }
        return
      }

      const found = await pick(sessionID, plan.agent, plan.candidates, plan.cursor)
      if (!found) return
      plan.current = found.ref
      plan.cursor = found.next
      plans.set(sessionID, plan)
      event.decision = { retry: true, delay: 0 }
      log(`paid fallback agent=${plan.agent} model=${refKey(found.ref)}`)
    }

    const closeProbe = async (sessionID: string) => {
      const plan = plans.get(sessionID)
      if (!plan?.probing) return
      const agent = agentConfig(plan.agent)
      if (!agent || groupDisabled(agent[plan.group])) {
        plans.delete(sessionID)
        return
      }
      plan.probing = false
      plans.set(sessionID, plan)
      await writeCircuit(plan.agent, { openUntil: 0 })
      log(`free probe succeeded agent=${plan.agent}; circuit closed`)
    }

    const reopenProbe = async (sessionID: string) => {
      const plan = plans.get(sessionID)
      if (!plan?.probing) return
      const agent = agentConfig(plan.agent)
      if (!agent || groupDisabled(agent[plan.group])) {
        plans.delete(sessionID)
        return
      }
      const cooldown = resolveCooldown(agent, options)
      noteCooldown(plan.agent, cooldown)
      plan.probing = false
      plans.set(sessionID, plan)
      await writeCircuit(plan.agent, { openUntil: Date.now() + cooldown.seconds * 1000 })
      log(`free probe failed agent=${plan.agent}; circuit reopened for ${cooldown.seconds}s`)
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
        if (data.finish !== "error") await closeProbe(sessionID)
        return
      }
      if (event.type === "session.execution.succeeded") {
        await closeProbe(sessionID)
        return
      }
      if (event.type === "session.execution.failed" || event.type === "session.execution.interrupted") {
        await reopenProbe(sessionID)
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
    if (agents.length === 0) log(`no agents configured in ${CONFIG_FILE}`)

    return async () => {
      controller.abort()
      await promptHook.dispose()
      await retryHook.dispose()
    }
  },
})
