import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { parse, printParseErrorCode, type ParseError } from "jsonc-parser"
import { parseRef, refKey } from "./pool"

// Shared XDG path logic (index.ts used to own these constants).
export const configHome = (env: NodeJS.ProcessEnv = process.env): string =>
  env.XDG_CONFIG_HOME ? join(env.XDG_CONFIG_HOME, "opencode") : join(homedir(), ".config", "opencode")

// Discovery: agent-model-pool.jsonc wins when present; otherwise the
// long-standing .json path (also the default when neither file exists, so
// a first save still creates .json). Every caller goes through here, so
// reload and the TUI editor automatically read/write the loaded file.
export const configFilePath = (env: NodeJS.ProcessEnv = process.env): string => {
  const jsonc = join(configHome(env), "agent-model-pool.jsonc")
  return existsSync(jsonc) ? jsonc : join(configHome(env), "agent-model-pool.json")
}

// Documents are round-tripped as parsed objects so unknown fields survive
// edits; never rebuild a config from scratch.
export type ConfigDocument = Record<string, any>

export class ConfigError extends Error {}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

const validateModelList = (errors: string[], list: unknown, where: string) => {
  if (list === undefined) return
  if (!Array.isArray(list)) {
    errors.push(`${where} must be an array`)
    return
  }
  const seen = new Set<string>()
  for (const raw of list) {
    if (typeof raw !== "string" || !parseRef(raw)) {
      errors.push(`invalid model reference ${JSON.stringify(raw)} in ${where}`)
      continue
    }
    const key = refKey(parseRef(raw)!)
    if (seen.has(key)) errors.push(`duplicate model "${raw}" in ${where}`)
    seen.add(key)
  }
}

const validateTierObject = (errors: string[], tier: unknown, where: string) => {
  if (!isRecord(tier)) {
    errors.push(`${where} must be an object`)
    return
  }
  if (tier.name !== undefined && (typeof tier.name !== "string" || !tier.name.trim())) {
    errors.push(`${where} has an empty tier name`)
  }
  validateModelList(errors, tier.models, `${where}.models`)
  validateModelList(errors, tier.addModels, `${where}.addModels`)
  validateModelList(errors, tier.skipModels, `${where}.skipModels`)
}

const validateTierList = (errors: string[], list: unknown, where: string) => {
  if (list === undefined) return
  if (!Array.isArray(list)) {
    errors.push(`${where} must be an array`)
    return
  }
  const names = new Set<string>()
  list.forEach((tier, index) => {
    // A string entry is shorthand for { name: tier }.
    if (typeof tier === "string") {
      if (!tier.trim()) errors.push(`${where}[${index}] has an empty tier name`)
    } else {
      validateTierObject(errors, tier, `${where}[${index}]`)
    }
    const name =
      typeof tier === "string" && tier.trim()
        ? tier.trim()
        : isRecord(tier) && typeof tier.name === "string" && tier.name.trim()
          ? tier.name.trim()
          : `tier${index + 1}`
    if (names.has(name)) errors.push(`duplicate tier name "${name}" in ${where}`)
    names.add(name)
  })
}

// Strict validation for editor writes and server reloads. The server's
// initial load stays lenient (per-field warnings); a reload must never swap
// in a document this rejects.
export const validateConfig = (doc: unknown): string[] => {
  const errors: string[] = []
  if (!isRecord(doc)) return ["config root must be a JSON object"]

  if (doc.tiers !== undefined) {
    if (!isRecord(doc.tiers)) {
      errors.push("tiers must be an object keyed by tier name")
    } else {
      for (const [name, tier] of Object.entries(doc.tiers)) {
        if (!name.trim()) errors.push("tier names must be non-empty")
        validateTierObject(errors, tier, `tiers.${name || "(empty)"}`)
      }
    }
  }

  if (doc.defaultTiers !== undefined) {
    validateTierList(errors, doc.defaultTiers, "defaultTiers")
  }

  if (doc.agents !== undefined) {
    if (!isRecord(doc.agents)) {
      errors.push("agents must be an object keyed by agent name")
    } else {
      for (const [agentName, agent] of Object.entries(doc.agents)) {
        if (!isRecord(agent)) {
          errors.push(`agents.${agentName} must be an object`)
          continue
        }
        validateTierList(errors, agent.tiers, `agents.${agentName}.tiers`)
      }
    }
  }

  return errors
}

export type LoadedConfig = { doc: ConfigDocument; text: string }

// A missing file loads as an empty document with empty text, so saving it
// back creates the file (the optimistic guard compares against "").
export const loadConfig = (path: string): LoadedConfig => {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { doc: {}, text: "" }
    throw error
  }
  // jsonc-parser never throws and returns partial values, so discard the
  // result whenever it reports errors.
  const errors: ParseError[] = []
  const doc: unknown = parse(text, errors, { allowTrailingComma: true })
  if (errors.length) {
    const detail = errors.map((e) => `${printParseErrorCode(e.error)} at offset ${e.offset}`).join("; ")
    throw new ConfigError(`invalid JSON in ${path}: ${detail}`)
  }
  if (!isRecord(doc)) throw new ConfigError(`config root in ${path} must be a JSON object`)
  return { doc: doc as ConfigDocument, text }
}

// Validate (including a JSON round-trip) before touching disk, refuse to
// overwrite a file that changed since `expectedText` was loaded, keep a
// rotating .bak of the previous content, then replace atomically via a
// temp file in the same directory + rename.
export const saveConfig = (path: string, doc: ConfigDocument, expectedText: string): void => {
  const errors = validateConfig(doc)
  if (errors.length) throw new ConfigError(errors.join("; "))

  const text = `${JSON.stringify(doc, null, 2)}\n`
  const roundTripErrors = validateConfig(JSON.parse(text) as unknown)
  if (roundTripErrors.length) throw new ConfigError(roundTripErrors.join("; "))

  let current = ""
  try {
    current = readFileSync(path, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
  if (current !== expectedText) {
    throw new ConfigError("config changed on disk since it was loaded; re-open the editor and try again")
  }

  mkdirSync(dirname(path), { recursive: true })
  if (existsSync(path)) copyFileSync(path, `${path}.bak`)

  const tmp = `${path}.tmp-${process.pid}`
  try {
    writeFileSync(tmp, text)
    renameSync(tmp, path)
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch {}
    throw error
  }
}

export type ConfigStore = {
  load: () => LoadedConfig
  save: (doc: ConfigDocument, expectedText: string) => void
}

// The write path sits behind this seam so the dialogs never care how the
// document is persisted (direct fs today; an RPC-backed store could swap
// in without touching tui.ts).
export const fileStore = (path: string): ConfigStore => ({
  load: () => loadConfig(path),
  save: (doc, expectedText) => saveConfig(path, doc, expectedText),
})
