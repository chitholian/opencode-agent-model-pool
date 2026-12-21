import { define } from "@opencode/plugin/tui/plugin"
import {
  configFilePath,
  fileStore,
  type ConfigDocument,
  type ConfigStore,
  type LoadedConfig,
} from "./config-store"
import {
  modelRef,
  parseModels,
  parseRef,
  refKey,
  resolveTiers,
  tierEntryName,
  type Ref,
} from "./pool"
import { SwitchToast } from "./toast-rpc"

// Minimal structural slice of the TUI context this editor uses. Keeping it
// structural (instead of importing the full Context type) makes the flows
// unit-testable with a mocked ctx.
type ModelLike = {
  providerID: string
  id?: string
  modelID?: string
  name?: string
  enabled?: boolean
}

type DialogOption<V> = {
  title: string
  value: V
  description?: string
  category?: string
}

interface TuiContextLike {
  ui: {
    dialog: {
      select: <V>(options: {
        title: string
        placeholder?: string
        options: readonly DialogOption<V>[]
        current?: V
        search?: (query: string, options: readonly DialogOption<V>[]) => readonly DialogOption<V>[]
        actions?: readonly {
          bind: string
          title: string
          side?: "left" | "right"
          selection?: "required" | "none"
          onTrigger: (value: V) => void
        }[]
      }) => Promise<V | undefined>
      prompt: (options: {
        title: string
        description?: string
        placeholder?: string
        value?: string
      }) => Promise<string | undefined>
      confirm: (options: { title: string; message: string }) => Promise<boolean | undefined>
      alert: (options: { title: string; message: string }) => Promise<void>
      clear: () => void
    }
    toast: {
      show: (options: {
        title?: string
        message: string
        variant?: "info" | "success" | "warning" | "error"
      }) => void
    }
  }
  data: {
    location: {
      model: {
        list: (location?: unknown) => readonly ModelLike[] | undefined
        sync?: (location?: unknown) => Promise<void>
      }
    }
    session?: {
      list: () => readonly SessionLike[] | undefined
      status: (sessionID: string) => string | undefined
    }
  }
  client?: {
    rpc: (definition: unknown) => {
      events: { on: (event: string, handler: (event: any) => void) => unknown }
      switchModel?: (input: {
        sessionID: string
        model: { providerID: string; id: string; variant?: string }
      }) => Promise<{ ok: boolean; message: string } | undefined>
    }
  }
}

type SessionLike = {
  id: string
  parentID?: string
  agent?: string
  title?: string
  model?: { providerID: string; id: string; variant?: string }
}

type MutResult = { ok: true; message: string } | { ok: false; message: string }
const ok = (message: string): MutResult => ({ ok: true, message })
const fail = (message: string): MutResult => ({ ok: false, message })

const errText = (error: unknown) => (error instanceof Error ? error.message : String(error))
const cloneDoc = (doc: ConfigDocument): ConfigDocument => JSON.parse(JSON.stringify(doc)) as ConfigDocument

// Client model lists differ in shape (bare id vs modelID vs compound id);
// normalise to the pool's provider/model[#variant] string form.
const modelRefString = (model: ModelLike): string | undefined => {
  const bare =
    model.modelID ??
    (model.id?.startsWith(`${model.providerID}/`) ? model.id.slice(model.providerID.length + 1) : model.id)
  return bare ? `${model.providerID}/${bare}` : undefined
}

const tierInfo = (tier: any): string => {
  const parts: string[] = []
  if (tier?.startFrom !== undefined) parts.push(`startFrom: ${tier.startFrom}`)
  if (tier?.cooldownSeconds !== undefined) parts.push(`cooldownSeconds: ${tier.cooldownSeconds}`)
  return parts.length ? ` · ${parts.join(" · ")}` : ""
}

// All persistence goes through the injected store; every action loads fresh,
// mutates a copy, and saves immediately (no staging or dirty state).
export const runModelPoolEditor = async (ctx: TuiContextLike, store: ConfigStore): Promise<void> => {
  const { dialog, toast } = ctx.ui

  const loadFresh = async (): Promise<LoadedConfig | undefined> => {
    try {
      return store.load()
    } catch (error) {
      await dialog.alert({ title: "Model pool", message: `Could not load the config: ${errText(error)}` })
      return undefined
    }
  }

  const apply = async (loaded: LoadedConfig, mutate: (doc: ConfigDocument) => MutResult) => {
    const doc = cloneDoc(loaded.doc)
    const result = mutate(doc)
    if (!result.ok) {
      toast.show({ message: result.message, variant: "error" })
      return
    }
    try {
      store.save(doc, loaded.text)
      toast.show({ message: result.message, variant: "success" })
    } catch (error) {
      await dialog.alert({
        title: "Model pool",
        message: `Could not save; the config file was left untouched.\n\n${errText(error)}`,
      })
    }
  }

  type PickerOps = {
    included: Set<string>
    add: (ref: string) => Promise<boolean>
    remove: (ref: string) => Promise<boolean>
  }

  // Searchable picker over the live model list. Models already in `included`
  // show a checkmark; ctrl+a (or selecting a row) adds immediately and ctrl+r
  // removes immediately, keeping the picker open for more edits until it is
  // dismissed. Free-text entry (comma/newline separated) is used only when
  // the live list is unavailable/empty.
  const pickModels = async (ops: PickerOps): Promise<void> => {
    const keyOf = (ref: string) => {
      const parsed = parseRef(ref)
      return parsed ? refKey(parsed) : ref
    }
    const byRef = new Map<string, string>()
    try {
      await ctx.data.location.model.sync?.()
      for (const model of ctx.data.location.model.list() ?? []) {
        if (model.enabled === false) continue
        const ref = modelRefString(model)
        if (ref && !byRef.has(ref)) {
          byRef.set(ref, model.name && model.name !== ref ? `${model.name} (${ref})` : ref)
        }
      }
    } catch {}
    if (!byRef.size) {
      const text = await dialog.prompt({
        title: "Add models",
        description:
          "No live model list available. Enter model references as provider/model[#variant], separated by commas.",
        placeholder: "provider/model, provider/model",
      })
      const refs = (text ?? "")
        .split(/[,\n]+/)
        .map((ref) => ref.trim())
        .filter(Boolean)
      for (const ref of refs) {
        if (await ops.add(ref)) ops.included.add(keyOf(ref))
      }
      return
    }
    let current: string | undefined
    let pendingAction: { kind: "add" | "remove"; value: string } | undefined
    while (true) {
      const options = [...byRef].map(([value, title]) => ({
        title: `${ops.included.has(keyOf(value)) ? "✓ " : ""}${title}`,
        value,
        description: value,
      }))
      const sel = await dialog.select({
        title: "Add models",
        placeholder: "Search models…",
        ...(current ? { current } : {}),
        options,
        search: (query, opts) => {
          const q = query.trim().toLowerCase()
          return q ? opts.filter((o) => `${o.title} ${o.value}`.toLowerCase().includes(q)) : opts
        },
        actions: [
          {
            bind: "ctrl+a",
            title: "Add",
            selection: "required" as const,
            onTrigger: (value: string) => {
              pendingAction = { kind: "add", value }
              dialog.clear()
            },
          },
          {
            bind: "ctrl+r",
            title: "Remove",
            selection: "required" as const,
            onTrigger: (value: string) => {
              if (!ops.included.has(keyOf(value))) return
              pendingAction = { kind: "remove", value }
              dialog.clear()
            },
          },
        ],
      })
      if (sel === undefined) {
        if (!pendingAction) return
        const { kind, value } = pendingAction
        pendingAction = undefined
        current = value
        const changed = kind === "add" ? await ops.add(value) : await ops.remove(value)
        if (changed) {
          if (kind === "add") ops.included.add(keyOf(value))
          else ops.included.delete(keyOf(value))
        }
        continue
      }
      current = sel
      if (await ops.add(sel)) ops.included.add(keyOf(sel))
    }
  }

  const addModelsToList = (list: string[], refs: readonly string[], where: string): MutResult => {
    const seen = new Set<string>()
    for (const m of list) {
      const parsed = parseRef(m)
      if (parsed) seen.add(refKey(parsed))
    }
    const added: string[] = []
    for (const ref of refs) {
      const parsed = parseRef(ref)
      if (!parsed) return fail(`"${ref}" is not a valid model reference (provider/model[#variant]).`)
      const key = refKey(parsed)
      if (seen.has(key)) return fail(`Model ${ref} is already in ${where}.`)
      seen.add(key)
      added.push(ref)
    }
    list.push(...added)
    return ok(
      added.length === 1
        ? `Added ${added[0]} to ${where}.`
        : `Added ${added.length} models to ${where}: ${added.join(", ")}.`,
    )
  }

  // Swap ref with its neighbour; false when missing or already at the edge
  // (boundary moves are no-ops: callers fail through apply(), which never
  // saves, so the file is untouched).
  const moveInList = (list: string[], ref: string, dir: -1 | 1): boolean => {
    const at = list.indexOf(ref)
    const to = at + dir
    if (at < 0 || to < 0 || to >= list.length) return false
    ;[list[at], list[to]] = [list[to], list[at]]
    return true
  }

  // Footer-action shortcuts for the selected row (ctrl+n/ctrl+p are reserved
  // by the dialog; alt+up/down are bound host-wide to tab switching, while
  // ctrl+up/down are unbound). An action does not settle the select promise,
  // so `start` records the move and clears the dialog; the caller's loop
  // sees the settled `undefined`, applies the move, and re-shows the list.
  const moveShortcutActions = (
    start: (value: string, dir: -1 | 1) => void,
    upTitle = "Move up",
    downTitle = "Move down",
  ) => [
    { bind: "ctrl+up", title: upTitle, selection: "required" as const, onTrigger: (value: string) => start(value, -1) },
    { bind: "ctrl+down", title: downTitle, selection: "required" as const, onTrigger: (value: string) => start(value, 1) },
  ]

  // Footer-action shortcut to remove the selected model row. Like move
  // shortcuts, it clears the dialog so the caller's loop runs the normal
  // row-selection flow (confirmation included) for the recorded value.
  const removeShortcutAction = (start: (value: string) => void) => ({
    bind: "ctrl+r",
    title: "Remove",
    selection: "required" as const,
    onTrigger: start,
  })

  // Common tier properties editable in both tier dialogs. Display mirrors
  // pool.resolveTiers: an own (stored) value wins; otherwise the inherited
  // top-level value (ladder entries only), else the runtime default
  // (startFrom=random, cooldownSeconds=none, disabled=false).
  type TierPropField = "startFrom" | "cooldownSeconds" | "disabled"
  const tierPropLabel = (field: TierPropField, stored: any, inherited: any): string => {
    const hasOwn = stored?.[field] !== undefined
    const hasInh = inherited?.[field] !== undefined
    const raw = hasOwn ? stored[field] : inherited?.[field]
    const shown =
      raw !== undefined ? String(raw) : field === "cooldownSeconds" ? "none" : field === "disabled" ? "false" : "random"
    const suffix = hasOwn ? "" : hasInh ? " (inherited)" : " (default)"
    return `${field}: ${shown}${suffix}`
  }

  const editTierProp = async (
    field: TierPropField,
    stored: any,
    inherited: any,
    clearLabel: string,
    save: (value: string | number | boolean | undefined) => Promise<void>,
  ): Promise<void> => {
    const options: { title: string; value: string }[] =
      field === "cooldownSeconds"
        ? [{ title: "Set value…", value: "__set__" }]
        : field === "startFrom"
          ? [
              { title: "random", value: "random" },
              { title: "first", value: "first" },
            ]
          : [
              { title: "false", value: "false" },
              { title: "true", value: "true" },
            ]
    if (stored?.[field] !== undefined) options.push({ title: clearLabel, value: "__clear__" })
    const sel = await dialog.select({ title: field, options })
    if (sel === undefined) return
    if (sel === "__clear__") {
      await save(undefined)
      return
    }
    if (field === "cooldownSeconds") {
      const current = stored?.cooldownSeconds !== undefined ? stored.cooldownSeconds : inherited?.cooldownSeconds
      const text = await dialog.prompt({
        title: "cooldownSeconds",
        description:
          current !== undefined
            ? `Current effective value: ${current}. Enter seconds (>= 0); 0 means no probe-back.`
            : "Enter seconds (>= 0); 0 means no probe-back.",
        placeholder: "e.g. 300",
        ...(current !== undefined ? { value: String(current) } : {}),
      })
      if (text === undefined) return
      const trimmed = text.trim()
      const n = trimmed === "" ? NaN : Number(trimmed)
      // validateConfig does not check cooldownSeconds and the runtime only
      // warns/ignores invalid values, so reject here before any save.
      if (!Number.isFinite(n) || n < 0) {
        await dialog.alert({
          title: "Model pool",
          message: `"${text}" is not a valid cooldownSeconds value. Enter a finite number >= 0 (seconds).`,
        })
        return
      }
      await save(n)
      return
    }
    await save(field === "disabled" ? sel === "true" : sel)
  }

  const showTopTier = async (name: string): Promise<void> => {
    let pendingMove: { ref: string; dir: -1 | 1 } | undefined
    let pendingRemove: string | undefined
    let currentValue: string | undefined
    while (true) {
      const loaded = await loadFresh()
      if (!loaded) return
      const tier = loaded.doc.tiers?.[name]
      if (!tier) return
      const models: string[] = tier.models ?? []
      const applyMove = async (ref: string, dir: -1 | 1) => {
        await apply(loaded, (doc) => {
          const list: string[] = doc.tiers[name].models ?? []
          if (!moveInList(list, ref, dir))
            return fail(`Model ${ref} cannot move ${dir < 0 ? "up" : "down"} in tier "${name}".`)
          doc.tiers[name].models = list
          return ok(`Moved ${ref} ${dir < 0 ? "up" : "down"} in tier "${name}".`)
        })
      }
      const saveProp = async (field: TierPropField, value: string | number | boolean | undefined) => {
        await apply(loaded, (doc) => {
          const t = doc.tiers?.[name]
          if (!t) return fail(`Tier "${name}" no longer exists.`)
          if (value === undefined) delete (t as any)[field]
          else (t as any)[field] = value
          return ok(
            value === undefined ? `Cleared ${field} on tier "${name}".` : `Set ${field} to ${value} on tier "${name}".`,
          )
        })
      }
      const addModelRef = async (ref: string): Promise<boolean> => {
        const fresh = await loadFresh()
        if (!fresh?.doc.tiers?.[name]) return false
        let added = false
        await apply(fresh, (doc) => {
          const t = doc.tiers?.[name]
          if (!t) return fail(`Tier "${name}" no longer exists.`)
          const list: string[] = (t.models ??= [])
          const result = addModelsToList(list, [ref], `tier "${name}"`)
          added = result.ok
          return result
        })
        return added
      }
      const removeModelRef = async (ref: string): Promise<boolean> => {
        const fresh = await loadFresh()
        const tier = fresh?.doc.tiers?.[name]
        if (!fresh || !tier) return false
        const list: string[] = tier.models ?? []
        const message =
          `Remove ${ref} from tier "${name}"?` +
          (list.length === 1
            ? `\n\nThis is the last model — the tier will become inactive until a model is added.`
            : "")
        const confirmed = await dialog.confirm({ title: "Remove model", message })
        if (!confirmed) return false
        let removed = false
        await apply(fresh, (doc) => {
          const t = doc.tiers?.[name]
          if (!t) return fail(`Tier "${name}" no longer exists.`)
          const list: string[] = t.models ?? []
          const at = list.indexOf(ref)
          if (at < 0) return fail(`Model ${ref} is no longer in tier "${name}".`)
          list.splice(at, 1)
          t.models = list
          removed = true
          return ok(`Removed ${ref} from tier "${name}".`)
        })
        return removed
      }
      let sel = await dialog.select({
        title: `${name} — ${models.length} model(s)${tierInfo(tier)}`,
        ...(currentValue ? { current: currentValue } : {}),
        options: [
          ...models.map((m) => ({ title: m, value: `model:${m}` })),
          { title: tierPropLabel("startFrom", tier, undefined), value: "prop:startFrom" },
          { title: tierPropLabel("cooldownSeconds", tier, undefined), value: "prop:cooldownSeconds" },
          { title: tierPropLabel("disabled", tier, undefined), value: "prop:disabled" },
          { title: "Add models…", value: "__add_model__" },
          { title: "Delete tier…", value: "__delete_tier__" },
        ],
        actions: [
          ...moveShortcutActions((value, dir) => {
            if (!value.startsWith("model:")) return
            pendingMove = { ref: value.slice("model:".length), dir }
            dialog.clear()
          }),
          removeShortcutAction((value) => {
            if (!value.startsWith("model:")) return
            pendingRemove = value
            dialog.clear()
          }),
        ],
      })
      currentValue = undefined
      if (sel === undefined) {
        if (pendingMove) {
          const { ref, dir } = pendingMove
          pendingMove = undefined
          currentValue = `model:${ref}`
          await applyMove(ref, dir)
          continue
        }
        if (pendingRemove === undefined) return
        sel = pendingRemove
        pendingRemove = undefined
      }

      if (sel === "__add_model__") {
        await pickModels({ included: refKeysOf(models), add: addModelRef, remove: removeModelRef })
        continue
      }

      if (sel === "__delete_tier__") {
        const inheriting: string[] = []
        const ownList: string[] = []
        for (const [agentName, agent] of Object.entries<any>(loaded.doc.agents ?? {})) {
          for (const entry of agent.tiers ?? []) {
            const entryName = typeof entry === "string" ? entry.trim() : entry.name?.trim() || ""
            if (entryName !== name) continue
            if (typeof entry !== "string" && parseModels(entry.models).length > 0) ownList.push(agentName)
            else inheriting.push(agentName)
          }
        }
        let defaultsInherit = false
        let defaultsOwn = false
        for (const entry of loaded.doc.defaultTiers ?? []) {
          const entryName = typeof entry === "string" ? entry.trim() : entry.name?.trim() || ""
          if (entryName !== name) continue
          if (typeof entry !== "string" && parseModels(entry.models).length > 0) defaultsOwn = true
          else defaultsInherit = true
        }
        const message =
          `Delete the top-level tier "${name}"?\n\n` +
          (inheriting.length
            ? `These agents inherit this tier's models and will lose them: ${inheriting.join(", ")}. Their tier entry may drop out of the ladder.`
            : `No agent inherits this tier.`) +
          (defaultsInherit
            ? `\n\nAgents that inherit the default tiers (absent from "agents") also lose this tier's models.`
            : "") +
          (ownList.length
            ? `\n\nUnaffected (their own models list wins): ${ownList.join(", ")}.`
            : "") +
          (defaultsOwn ? `\n\nDefault tiers unaffected (own models list wins).` : "")
        const confirmed = await dialog.confirm({ title: "Delete tier", message })
        if (!confirmed) continue
        await apply(loaded, (doc) => {
          delete doc.tiers[name]
          return ok(`Deleted tier "${name}".`)
        })
        return
      }

      if (sel.startsWith("prop:")) {
        const field = sel.slice("prop:".length) as TierPropField
        await editTierProp(field, tier, undefined, "Clear (use default)", (v) => saveProp(field, v))
        continue
      }

      if (sel.startsWith("model:")) {
        await removeModelRef(sel.slice("model:".length))
      }
    }
  }

  const refKeysOf = (list: readonly string[]): Set<string> =>
    new Set(list.map((m) => (parseRef(m) ? refKey(parseRef(m)!) : m)))

  // A ladder is an ordered list of tier entries: an agent's `tiers` or the
  // top-level `defaultTiers`. The entry and list editors only go through this
  // descriptor, so both surfaces share one implementation.
  type Ladder = {
    label: string
    prefix: string
    addValue: string
    removeLabel: string
    get: (doc: ConfigDocument) => any[] | undefined
    ensure: (doc: ConfigDocument) => any[]
  }

  const agentLadder = (name: string): Ladder => ({
    label: `Agent: ${name}`,
    prefix: "agentTier",
    addValue: "__add_agent_tier__",
    removeLabel: "Remove this tier from agent…",
    get: (doc) => doc.agents?.[name]?.tiers,
    ensure: (doc) => {
      const agent = ((doc.agents ??= {})[name] ??= {})
      return (agent.tiers ??= [])
    },
  })

  const defaultLadder: Ladder = {
    label: "Default tiers",
    prefix: "defaultTier",
    addValue: "__add_default_tier__",
    removeLabel: "Remove this tier from the defaults…",
    get: (doc) => doc.defaultTiers,
    ensure: (doc) => (doc.defaultTiers ??= []),
  }

  const showLadderEntry = async (ladder: Ladder, index: number): Promise<void> => {
    let pendingMove: { listKey: "models" | "addModels"; ref: string; dir: -1 | 1 } | undefined
    let pendingRemove: string | undefined
    let currentValue: string | undefined
    while (true) {
      const loaded = await loadFresh()
      if (!loaded) return
      const entry = ladder.get(loaded.doc)?.[index]
      if (!entry) return
      const topName = tierEntryName(entry, index)
      const topTier = loaded.doc.tiers?.[topName]
      const own: string[] = entry.models ?? []
      const hasOwn = parseModels(own).length > 0
      const skipKeys = refKeysOf(entry.skipModels ?? [])
      const inherited = (topTier?.models ?? []).filter((m: string) => {
        const p = parseRef(m)
        return !skipKeys.has(p ? refKey(p) : m)
      })
      const added: string[] = entry.addModels ?? []
      const skipped: string[] = entry.skipModels ?? []
      // Any write to a string entry materializes it as {name, ...} first, so
      // props/lists have somewhere to live; display reads use the raw entry.
      const entryOf = (doc: ConfigDocument) => {
        const list = ladder.get(doc)
        if (!list || index >= list.length) return undefined
        if (typeof list[index] === "string") list[index] = { name: list[index] }
        return list[index]
      }
      const applyMove = async (listKey: "models" | "addModels", ref: string, dir: -1 | 1) => {
        await apply(loaded, (doc) => {
          const target = entryOf(doc)
          if (!target) return fail(`${ladder.label} tier ${index + 1} no longer exists.`)
          const list: string[] = target[listKey] ?? []
          if (!moveInList(list, ref, dir))
            return fail(
              `Model ${ref} cannot move ${dir < 0 ? "up" : "down"} (${listKey}) for ${ladder.label} tier "${topName}".`,
            )
          target[listKey] = list
          return ok(`Moved ${ref} ${dir < 0 ? "up" : "down"} (${listKey}) for ${ladder.label} tier "${topName}".`)
        })
      }
      const saveProp = async (field: TierPropField, value: string | number | boolean | undefined) => {
        await apply(loaded, (doc) => {
          const t = entryOf(doc)
          if (!t) return fail(`${ladder.label} tier ${index + 1} no longer exists.`)
          if (value === undefined) delete (t as any)[field]
          else (t as any)[field] = value
          return ok(
            value === undefined
              ? `Cleared ${field} for ${ladder.label} tier "${topName}".`
              : `Set ${field} to ${value} for ${ladder.label} tier "${topName}".`,
          )
        })
      }
      const addModelRef = async (ref: string): Promise<boolean> => {
        const fresh = await loadFresh()
        if (!fresh) return false
        let added = false
        await apply(fresh, (doc) => {
          const target = entryOf(doc)
          if (!target) return fail(`${ladder.label} tier ${index + 1} no longer exists.`)
          // Schema semantics (resolveTiers): a non-empty own models list
          // wins outright, so adds go there. With no own list the tier
          // keeps inheriting and adds go to addModels (appended after
          // skipModels) — inherited values are never materialized.
          if (parseModels(target.models).length > 0) {
            const result = addModelsToList(
              (target.models ??= []),
              [ref],
              `${ladder.label}'s own models for "${topName}"`,
            )
            added = result.ok
            return result
          }
          const parsed = parseRef(ref)
          if (!parsed) return fail(`"${ref}" is not a valid model reference (provider/model[#variant]).`)
          const resolved = refKeysOf(target.addModels ?? [])
          const targetSkip = refKeysOf(target.skipModels ?? [])
          for (const m of doc.tiers?.[topName]?.models ?? []) {
            const p = parseRef(m)
            if (p && !targetSkip.has(refKey(p))) resolved.add(refKey(p))
          }
          if (resolved.has(refKey(parsed))) return fail(`Model ${ref} is already in this tier's resolved list.`)
          ;(target.addModels ??= []).push(ref)
          added = true
          return ok(`Added ${ref} (addModels) for ${ladder.label} tier "${topName}".`)
        })
        return added
      }
      const removeRow = async (kind: string, ref: string): Promise<boolean> => {
        const fresh = await loadFresh()
        if (!fresh) return false
        let changed = false
        if (kind === "inherited") {
          const confirmed = await dialog.confirm({
            title: "Skip inherited model",
            message: `Skip ${ref} for ${ladder.label} in tier "${topName}"? This adds it to skipModels; the top-level tier is unchanged.`,
          })
          if (!confirmed) return false
          await apply(fresh, (doc) => {
            const target = entryOf(doc)
            if (!target) return fail(`${ladder.label} tier ${index + 1} no longer exists.`)
            const list: string[] = (target.skipModels ??= [])
            if (!list.includes(ref)) list.push(ref)
            changed = true
            return ok(`Skipping ${ref} for ${ladder.label} tier "${topName}".`)
          })
          return changed
        }
        if (kind !== "own" && kind !== "added" && kind !== "skipped") return false
        const listKey = kind === "own" ? "models" : kind === "added" ? "addModels" : "skipModels"
        const confirmTitle =
          kind === "own" ? "Remove own model" : kind === "added" ? "Remove added model" : "Stop skipping model"
        const ownCount = ((ladder.get(fresh.doc)?.[index] as any)?.models ?? []).length
        const confirmMessage =
          kind === "own"
            ? `Remove ${ref} from ${ladder.label}'s own models for "${topName}"?` +
              (ownCount === 1
                ? `\n\nThis is the last own model — afterwards this tier inherits the top-level models again.`
                : "")
            : kind === "added"
              ? `Remove ${ref} from ${ladder.label}'s addModels for "${topName}"?`
              : `Stop skipping ${ref} for ${ladder.label} in tier "${topName}"? It will come back from the inherited list.`
        const confirmed = await dialog.confirm({ title: confirmTitle, message: confirmMessage })
        if (!confirmed) return false
        await apply(fresh, (doc) => {
          const target = entryOf(doc)
          if (!target) return fail(`${ladder.label} tier ${index + 1} no longer exists.`)
          const list: string[] = target[listKey] ?? []
          const at = list.indexOf(ref)
          if (at < 0) return fail(`Model ${ref} is no longer in ${listKey} for this tier.`)
          list.splice(at, 1)
          if (list.length === 0) delete target[listKey]
          else target[listKey] = list
          changed = true
          return ok(`Removed ${ref} (${listKey}) for ${ladder.label} tier "${topName}".`)
        })
        return changed
      }
      const removePickerModel = async (ref: string): Promise<boolean> => {
        const fresh = await loadFresh()
        if (!fresh) return false
        const entryAt = ladder.get(fresh.doc)?.[index] as any
        if (!entryAt) return false
        const freshOwn: string[] = entryAt.models ?? []
        const freshAdded: string[] = entryAt.addModels ?? []
        const freshSkipped: string[] = entryAt.skipModels ?? []
        if (parseModels(freshOwn).length > 0) {
          if (freshOwn.includes(ref)) return removeRow("own", ref)
          if (freshAdded.includes(ref)) return removeRow("added", ref)
          return false
        }
        if (freshAdded.includes(ref)) return removeRow("added", ref)
        const freshTopName = tierEntryName(entryAt, index)
        const skipKeys = refKeysOf(freshSkipped)
        const inheritedVisible = (fresh.doc.tiers?.[freshTopName]?.models ?? []).filter((m: string) => {
          const p = parseRef(m)
          return !skipKeys.has(p ? refKey(p) : m)
        })
        if (inheritedVisible.includes(ref)) return removeRow("inherited", ref)
        if (freshSkipped.includes(ref)) return removeRow("skipped", ref)
        return false
      }

      let sel = await dialog.select({
        title: hasOwn
          ? `${ladder.label} · ${topName} — own models win (${own.length})`
          : `${ladder.label} · ${topName} — no own models: inherits top-level tier "${topName}"`,
        ...(currentValue ? { current: currentValue } : {}),
        options: [
          ...own.map((m: string) => ({ title: m, value: `own:${m}`, category: "Own models" })),
          ...inherited.map((m: string) => ({
            title: m,
            value: `inherited:${m}`,
            category: `Inherited from "${topName}"`,
          })),
          ...added.map((m: string) => ({ title: m, value: `added:${m}`, category: "addModels" })),
          ...skipped.map((m: string) => ({ title: m, value: `skipped:${m}`, category: "skipModels" })),
          { title: tierPropLabel("startFrom", entry, topTier), value: "prop:startFrom" },
          { title: tierPropLabel("cooldownSeconds", entry, topTier), value: "prop:cooldownSeconds" },
          { title: tierPropLabel("disabled", entry, topTier), value: "prop:disabled" },
          { title: "Add models…", value: "__add_model__" },
          { title: ladder.removeLabel, value: "__remove_ladder_tier__" },
        ],
        actions: [
          ...moveShortcutActions((value, dir) => {
            const [kind, ...restParts] = value.split(":")
            if (kind !== "own" && kind !== "added") return
            pendingMove = {
              listKey: kind === "own" ? "models" : "addModels",
              ref: restParts.join(":"),
              dir,
            }
            dialog.clear()
          }),
          removeShortcutAction((value) => {
            const [kind] = value.split(":")
            if (kind !== "own" && kind !== "added" && kind !== "skipped" && kind !== "inherited") return
            pendingRemove = value
            dialog.clear()
          }),
        ],
      })
      currentValue = undefined
      if (sel === undefined) {
        if (pendingMove) {
          const { listKey, ref, dir } = pendingMove
          pendingMove = undefined
          currentValue = `${listKey === "models" ? "own" : "added"}:${ref}`
          await applyMove(listKey, ref, dir)
          continue
        }
        if (pendingRemove === undefined) return
        sel = pendingRemove
        pendingRemove = undefined
      }

      if (sel === "__add_model__") {
        const included = new Set<string>()
        const skipSet = refKeysOf(entry.skipModels ?? [])
        for (const m of hasOwn ? own : inherited) {
          const p = parseRef(m)
          const key = p ? refKey(p) : m
          if (!skipSet.has(key)) included.add(key)
        }
        for (const m of added) {
          const p = parseRef(m)
          included.add(p ? refKey(p) : m)
        }
        await pickModels({ included, add: addModelRef, remove: removePickerModel })
        continue
      }

      if (sel === "__remove_ladder_tier__") {
        const confirmed = await dialog.confirm({
          title: "Remove tier",
          message: `Remove tier "${topName}" from ${ladder.label}?`,
        })
        if (!confirmed) continue
        await apply(loaded, (doc) => {
          const list = ladder.get(doc)
          if (!list) return fail(`${ladder.label} no longer exists.`)
          list.splice(index, 1)
          return ok(`Removed tier "${topName}" from ${ladder.label}.`)
        })
        return
      }

      if (sel.startsWith("prop:")) {
        const field = sel.slice("prop:".length) as TierPropField
        await editTierProp(field, entry, topTier, `Clear (inherit from "${topName}")`, (v) => saveProp(field, v))
        continue
      }

      const [kind, ...rest] = sel.split(":")
      await removeRow(kind, rest.join(":"))
    }
  }

  const showLadder = async (ladder: Ladder, agentName?: string): Promise<void> => {
    let pendingMove: { at: number; dir: -1 | 1 } | undefined
    let currentValue: string | undefined
    while (true) {
      const loaded = await loadFresh()
      if (!loaded) return
      const entries: any[] = ladder.get(loaded.doc) ?? []
      const applyTierMove = async (at: number, dir: -1 | 1) => {
        await apply(loaded, (doc) => {
          const tiers = ladder.get(doc)
          if (!tiers) return fail(`${ladder.label} no longer exists.`)
          const to = at + dir
          if (at < 0 || to < 0 || to >= tiers.length)
            return fail(`Tier ${at + 1} cannot move ${dir < 0 ? "up" : "down"} for ${ladder.label}.`)
          const tierName = tierEntryName(tiers[at], at)
          ;[tiers[at], tiers[to]] = [tiers[to], tiers[at]]
          return ok(`Moved tier "${tierName}" ${dir < 0 ? "up" : "down"} for ${ladder.label}.`)
        })
      }
      const sel = await dialog.select({
        title: ladder.label,
        ...(currentValue ? { current: currentValue } : {}),
        options: [
          ...entries.map((entry, i) => {
            const name = tierEntryName(entry, i)
            const ownCount = parseModels(entry?.models).length
            return {
              title: ownCount > 0 ? `${name} — own models: ${ownCount}` : `${name} — inherits top-level`,
              value: `${ladder.prefix}:${i}`,
            }
          }),
          { title: "Add tier reference…", value: ladder.addValue },
          ...(agentName ? [{ title: "Delete agent…", value: "__delete_agent__" }] : []),
        ],
        actions: moveShortcutActions(
          (value, dir) => {
            if (!value.startsWith(`${ladder.prefix}:`)) return
            pendingMove = { at: Number(value.slice(ladder.prefix.length + 1)), dir }
            dialog.clear()
          },
          "Move tier up",
          "Move tier down",
        ),
      })
      currentValue = undefined
      if (sel === undefined) {
        if (!pendingMove) return
        const { at, dir } = pendingMove
        pendingMove = undefined
        if (at + dir >= 0 && at + dir < entries.length) currentValue = `${ladder.prefix}:${at + dir}`
        await applyTierMove(at, dir)
        continue
      }

      if (sel === ladder.addValue) {
        const inLadder = new Set(entries.map((e, i) => tierEntryName(e, i)))
        const candidates = Object.keys(loaded.doc.tiers ?? {}).filter((n) => !inLadder.has(n.trim()))
        if (!candidates.length) {
          toast.show({ message: `No top-level tiers left to add to ${ladder.label}.`, variant: "warning" })
          continue
        }
        const picked = await dialog.select({
          title: `Add tier to ${ladder.label}`,
          options: candidates.map((n) => ({ title: n, value: n })),
        })
        if (picked === undefined) continue
        await apply(loaded, (doc) => {
          ladder.ensure(doc).push({ name: picked })
          return ok(`Added tier "${picked}" to ${ladder.label}.`)
        })
        continue
      }

      if (sel === "__delete_agent__" && agentName) {
        const defaults = loaded.doc.defaultTiers ?? []
        const message =
          `Delete agent "${agentName}"?\n\n` +
          (defaults.length
            ? `It will then inherit the default tiers (${defaults.length} entr${defaults.length === 1 ? "y" : "ies"}).`
            : `No default tiers are configured, so the plugin will ignore this agent.`)
        const confirmed = await dialog.confirm({ title: "Delete agent", message })
        if (!confirmed) continue
        await apply(loaded, (doc) => {
          delete doc.agents[agentName]
          return ok(`Deleted agent "${agentName}".`)
        })
        return
      }

      if (sel.startsWith(`${ladder.prefix}:`)) {
        await showLadderEntry(ladder, Number(sel.slice(ladder.prefix.length + 1)))
      }
    }
  }

  const showAgent = (agentName: string): Promise<void> => showLadder(agentLadder(agentName), agentName)

  const showAgents = async (): Promise<void> => {
    while (true) {
      const loaded = await loadFresh()
      if (!loaded) return
      const names = Object.keys(loaded.doc.agents ?? {})
      const sel = await dialog.select({
        title: names.length ? "Agents" : "Agents — no agents configured yet",
        options: [
          ...names.map((n) => ({ title: n, value: `agent:${n}` })),
          { title: "Add agent…", value: "__add_agent__" },
        ],
      })
      if (sel === undefined) return

      if (sel === "__add_agent__") {
        const entered = await dialog.prompt({
          title: "New agent",
          description:
            "Agent name. An empty tier ladder means the plugin ignores this agent; add tier references from the agent view to enable it.",
          placeholder: "e.g. build",
        })
        if (entered === undefined) continue
        const name = entered.trim()
        if (!name) {
          toast.show({ message: "Agent name must not be empty.", variant: "error" })
          continue
        }
        if (Object.keys(loaded.doc.agents ?? {}).some((n) => n.trim() === name)) {
          toast.show({ message: `An agent named "${name}" already exists.`, variant: "error" })
          continue
        }
        await apply(loaded, (doc) => {
          ;(doc.agents ??= {})[name] = { tiers: [] }
          return ok(`Added agent "${name}". Add tier references to enable it.`)
        })
        await showAgent(name)
        continue
      }

      if (sel.startsWith("agent:")) await showAgent(sel.slice("agent:".length))
    }
  }

  const sessionModelRef = (session: SessionLike): string | undefined => {
    const model = session.model
    if (!model?.providerID || !model?.id) return undefined
    return refKey({
      providerID: model.providerID,
      id: model.id,
      ...(model.variant ? { variant: model.variant } : {}),
    })
  }

  // Switch a currently running subagent session's model through the server
  // plugin RPC (bypasses circuit/tier logic server-side). Read-only on the
  // config file: nothing is saved.
  const showRunningSessions = async (): Promise<void> => {
    const loaded = await loadFresh()
    if (!loaded) return
    const running = (ctx.data.session?.list() ?? []).filter(
      (session) => !!session?.id && !!session.parentID && ctx.data.session?.status(session.id) === "running",
    )
    if (!running.length) {
      toast.show({ message: "No running subagent sessions.", variant: "warning" })
      return
    }
    const sessionID = await dialog.select({
      title: "Running subagents",
      placeholder: "Search sessions…",
      options: running.map((session) => {
        const agent = session.agent ?? "?"
        const model = sessionModelRef(session)
        return {
          title: session.title ? `${agent} · ${session.title}` : agent,
          value: session.id,
          description: [
            session.parentID ? `parent ${session.parentID}` : undefined,
            model ? `model ${model}` : undefined,
          ]
            .filter(Boolean)
            .join(" · "),
        }
      }),
    })
    if (sessionID === undefined) return
    const session = running.find((item) => item.id === sessionID)
    if (!session) return

    const options: DialogOption<string>[] = []
    const seen = new Set<string>()
    const addOption = (ref: Ref, extra: Partial<DialogOption<string>> = {}) => {
      const value = refKey(ref)
      if (seen.has(value)) return
      seen.add(value)
      options.push({ title: value, value, description: value, ...extra })
    }
    const agent = session.agent ? loaded.doc.agents?.[session.agent] : undefined
    for (const tier of resolveTiers(agent, loaded.doc.tiers, loaded.doc.defaultTiers)) {
      for (const ref of tier.models) {
        addOption(ref, { category: tier.name, description: `tier ${tier.name} · ${refKey(ref)}` })
      }
    }
    try {
      await ctx.data.location.model.sync?.()
      // shortcut: live variants are selectable only via tier config or the prompt fallback; add variant options if live models ever expose them.
      for (const model of ctx.data.location.model.list() ?? []) {
        if (model.enabled === false) continue
        const ref = parseRef(modelRefString(model) ?? "")
        if (!ref) continue
        const value = refKey(ref)
        if (seen.has(value)) continue
        const title = model.name && model.name !== value ? `${model.name} (${value})` : value
        addOption(ref, { title, description: value })
      }
    } catch {}

    let ref: Ref | undefined
    if (!options.length) {
      const text = await dialog.prompt({
        title: "Switch model",
        description: `No models listed for ${session.id}. Enter a model reference as provider/model[#variant].`,
        placeholder: "provider/model",
      })
      if (text === undefined) return
      const parsed = parseRef(text)
      if (!parsed) {
        toast.show({
          message: `"${text}" is not a valid model reference (provider/model[#variant]).`,
          variant: "error",
        })
        return
      }
      ref = parsed
    } else {
      const selected = await dialog.select({
        title: `Switch model for ${session.agent ?? "subagent"} · ${session.title ?? session.id}`,
        placeholder: "Search models…",
        ...(sessionModelRef(session) ? { current: sessionModelRef(session) } : {}),
        options,
        search: (query, options) =>
          query
            ? options.filter((o) => `${o.title} ${o.value}`.toLowerCase().includes(query.toLowerCase()))
            : options,
      })
      if (selected === undefined) return
      const parsed = parseRef(selected)
      if (!parsed) {
        toast.show({
          message: `"${selected}" is not a valid model reference (provider/model[#variant]).`,
          variant: "error",
        })
        return
      }
      ref = parsed
    }

    try {
      const result = await ctx.client
        ?.rpc(SwitchToast)
        .switchModel?.({ sessionID: session.id, model: modelRef(ref) })
      if (result?.ok === true) {
        toast.show({ message: result.message || `Switched ${session.id}.`, variant: "success" })
      } else {
        toast.show({ message: result?.message || `Could not switch ${session.id}.`, variant: "error" })
      }
    } catch (error) {
      toast.show({ message: `Could not switch ${session.id}: ${errText(error)}`, variant: "error" })
    }
  }

  const showMain = async (): Promise<void> => {
    while (true) {
      const loaded = await loadFresh()
      if (!loaded) return
      const tiers = loaded.doc.tiers ?? {}
      const defaultCount = (loaded.doc.defaultTiers ?? []).length
      const sel = await dialog.select({
        title: "Model pool tiers",
        options: [
          ...Object.entries<any>(tiers).map(([name, tier]) => ({
            title: `${name} — ${(tier.models ?? []).length} model(s)${tierInfo(tier)}`,
            value: `tier:${name}`,
          })),
          { title: "Add tier…", value: "__add_tier__" },
          { title: `Default tiers… (${defaultCount || "none"})`, value: "__defaults__" },
          { title: "Agents…", value: "__agents__" },
          { title: "Running subagents…", value: "__sessions__" },
        ],
      })
      if (sel === undefined) return

      if (sel === "__add_tier__") {
        const entered = await dialog.prompt({ title: "New tier", placeholder: "e.g. cheap" })
        if (entered === undefined) continue
        const name = entered.trim()
        if (!name) {
          toast.show({ message: "Tier name must not be empty.", variant: "error" })
          continue
        }
        if (Object.keys(tiers).some((n) => n.trim() === name)) {
          toast.show({ message: `A tier named "${name}" already exists.`, variant: "error" })
          continue
        }
        await apply(loaded, (doc) => {
          ;(doc.tiers ??= {})[name] = { models: [] }
          return ok(`Added tier "${name}". Add models to it from the tier view.`)
        })
        continue
      }

      if (sel === "__defaults__") {
        await showLadder(defaultLadder)
        continue
      }

      if (sel === "__agents__") {
        await showAgents()
        continue
      }

      if (sel === "__sessions__") {
        await showRunningSessions()
        continue
      }

      if (sel.startsWith("tier:")) await showTopTier(sel.slice("tier:".length))
    }
  }

  try {
    await showMain()
  } catch (error) {
    // Direct fs (or a dialog) failing at runtime must surface, not crash.
    await dialog.alert({ title: "Model pool", message: `Editor failed: ${errText(error)}` }).catch(() => {})
  }
}

export default define({
  id: "agent-model-pool",
  setup(ctx) {
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "model-pool",
          title: "Model pool editor",
          description: "Edit agent-model-pool tiers and per-agent models",
          palette: true,
          slash: { name: "model-pool" },
          bind: false,
          run: async () => {
            await runModelPoolEditor(
              ctx as unknown as TuiContextLike,
              fileStore(configFilePath()),
            )
          },
        },
      ],
    }))
    // Model-switch toasts from the server plugin (see toast-rpc.ts). A
    // missing rpc API must never break the editor registration above.
    try {
      return ctx.client?.rpc(SwitchToast).events.on("switch", (event) => {
        const data = event.data as {
          title?: string
          message?: string
          variant?: string
          duration?: number
          sessionID?: string
        }
        if (!data?.message) return
        const variants = ["info", "success", "warning", "error"] as const
        ctx.ui.toast.show({
          title: data.title,
          message: data.message,
          variant: variants.includes(data.variant as (typeof variants)[number])
            ? (data.variant as (typeof variants)[number])
            : undefined,
          duration: data.duration,
          sessionID: data.sessionID,
        })
      })
    } catch {
      return undefined
    }
  },
})
