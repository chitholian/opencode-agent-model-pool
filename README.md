# opencode-agent-model-pool

An [OpenCode](https://opencode.ai) V2 plugin that routes each agent through an
ordered ladder of **model tiers**, for example a free tier then a paid tier.
Each tier is a named list of models with its own pickup strategy and cooldown.

- **Subagent sessions** pick a model when the session is created.
- **Primary sessions** never switch at creation or on the first prompt; they
  keep their configured model until it actually errors.
- On a provider error, the session falls forward to the next model in the
  tier and **sticks there** — it does not restart from the first model on the
  next request.
- When a tier is exhausted, the ladder advances to the next tier, wraps
  around circularly once, and gives up after a full cycle with no success.
- A tier with `cooldownSeconds > 0` can be *probed back into* from a higher
  tier after its cooldown expires: if the probe succeeds, the session drops
  back down to the cheaper tier for good.

## Requirements

- OpenCode V2 (`@opencode/plugin` `^2.0.0`)
- Bun (the plugin is plain TypeScript, loaded directly by OpenCode)

## Installation

### As a package in `opencode.json(c)`

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-agent-model-pool",
      "options": {
        // tiers / agents — see Configuration below
      }
    }
  ]
}
```

Run `opencode reload` (or restart a client) to load it.

### From a local clone (development)

Clone this repository into your global plugins directory:

```sh
mkdir -p ~/.config/opencode/plugins
git clone https://github.com/chitholian/opencode-agent-model-pool.git \
  ~/.config/opencode/plugins/agent-model-pool
```

Plugins under `~/.config/opencode/plugins/` load automatically. Then either
pass the configuration as plugin `options` (see above) or create the dedicated
config file `~/.config/opencode/agent-model-pool.jsonc`
(`$XDG_CONFIG_HOME/opencode/agent-model-pool.jsonc` when that variable is set)
and run `opencode reload`.

> Configuration source: non-empty plugin `options` win; otherwise the plugin
> reads the dedicated config file. A missing file is fine —
> the plugin does nothing.

The dedicated file may be named `agent-model-pool.jsonc` **or**
`agent-model-pool.json` — if both exist, **`.jsonc` wins**. Either way it is
parsed as JSONC: `//` and `/* */` comments and trailing commas are allowed
(comment-like text inside strings is preserved). Saving from the TUI editor
writes back to whichever file was loaded (same extension; a first save with
neither file present creates `.json`), but re-serializes the document, so
**comments are stripped on save** — don't rely on them surviving an editor
save. The rotating backup is `<config file>.bak`.

## Configuration

```jsonc
{
  "$schema": "./plugins/agent-model-pool/schema/config.json",
  "tiers": {
    "free": {
      "cooldownSeconds": 300,
      "models": [
        "opencode/flint-v1.1-free",
        "opencode/muse-ember-1.1-free",
        "opencode/deepseek-v4.1-flash-free",
        "opencode/hy4-flash-free"
      ]
    },
    "paid": {
      "startFrom": "first",
      "models": []
    }
  },
  "agents": {
    "explore": {
      "tiers": [
        { "name": "free", "skipModels": ["opencode/muse-ember-1.1-free"] },
        { "name": "paid" }
      ]
    },
    "general": {
      "tiers": [
        { "name": "free", "skipModels": ["opencode/flint-v1.1-free"] },
        { "name": "paid" }
      ]
    },
    "build": {
      "tiers": ["free", { "name": "paid" }]
    }
  }
}
```

A JSON Schema for this file ships at [`schema/config.json`](schema/config.json);
point your config's `$schema` at it (path depends on how you installed the
plugin) for editor completion and validation.

### Top level

| Key | Description |
| --- | --- |
| `tiers` | Reusable tiers keyed by name. An agent tier with a matching `name` inherits from the top-level tier. Tiers nobody references are unused. |
| `defaultTiers` | Tier ladder inherited by agents not listed in `agents`. Same shape as an agent's `tiers`. An agent listed in `agents` uses only its own `tiers`; an explicit `"tiers": []` opts it out of these defaults. |
| `agents` | Per-agent configuration, keyed by agent name. |

### Agent

| Key | Type | Description |
| --- | --- | --- |
| `disabled` | boolean | If true, the plugin ignores this agent completely. |
| `tiers` | array | The agent's tier ladder, ordered low → high. Fallback moves up the list. |

### Tier

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | string | `tier1`, `tier2`, … | Tier name. Agent tiers match a top-level tier by this name. |
| `startFrom` | `"random"` \| `"first"` | `"random"` | How the first model is chosen when a session enters the tier. Missing or invalid values mean `"random"`. Fallback within the tier follows the resulting order. |
| `cooldownSeconds` | number ≥ 0 | — | When `> 0`, enables probe-back (see below). Absent/0 means this tier is never probed back into. |
| `disabled` | boolean | false | Disabled tiers are skipped entirely — not checked against the model catalog, never picked. |
| `models` | string[] | `[]` | Model references: `provider/model`, optionally with a `#variant` suffix. Model ids may contain slashes. |
| `addModels` | string[] | — | **Agent tiers only.** Appended (deduped, listed order) to the resolved model list, after `skipModels` removal. |
| `skipModels` | string[] | — | **Agent tiers only.** Removed from the resolved model list before `addModels` is applied. |

### Inheritance from top-level tiers

An agent tier inherits the top-level tier with the same `name`:

- `startFrom`, `cooldownSeconds`, `disabled`: the agent value wins when
  defined; otherwise the top-level value is used (so `disabled: false` on an
  agent tier re-enables an inherited disabled tier).
- `models`: a non-empty agent list wins outright. Empty, undefined, or
  all-invalid agent `models` inherits the top-level list (empty if there is no
  matching top-level tier).
- `skipModels` are then removed and `addModels` appended. This applies
  whether the base list came from inheritance or from the agent tier itself,
  so `addModels` alone can also build a tier with no top-level match.

Only tiers listed in an agent's `tiers` array participate — the agent's list
defines both membership and order. Agents absent from `agents` use
`defaultTiers` instead; an explicit `"tiers": []` opts an agent out, and a
`disabled` agent is ignored entirely (it inherits nothing).

A plain string entry (e.g. `"free"`) is shorthand for `{ "name": "free" }` —
it only inherits the matching top-level tier; use the object form for
per-agent overrides (`models`, `addModels`, `skipModels`, …).

## Behaviour

Routing is **session-based**, keyed on whether the session has a parent:

- **Child sessions (subagents)** get a plan at creation: the first usable tier
  (circuit permitting) is entered with its pickup strategy, so different
  subagent sessions of the same agent typically start on different models.
  If the session is later resumed/promoted, the plan is rebuilt from the
  session's current (sticky) model.
- **Primary sessions** get no plan at creation or first prompt. A plan is
  built lazily on the first fallback-worthy error, starting from the tier
  that contains the failed model (tier 0 if the failed model is in no tier),
  with the failed model rotated to the front so fallback continues with the
  *other* models of that tier.

Within an episode the ladder is circular:

```
tier 0 ──exhausted──▶ tier 1 ──exhausted──▶ tier 2 ──exhausted──▶ tier 0 (wrap pass)
                                                              └─ exhausted ─▶ give up
```

- Exhausting a tier marks its circuit (per agent + tier, stored in plugin
  storage) for that tier's `cooldownSeconds` if set.
- After the top tier, traversal wraps to tier 0 once, ignoring cooldowns.
  Completing that full cycle with no success stops the plugin: no further
  retry decision is forced and the native error surfaces.
- Any successful step ends the episode: the next failure starts a fresh
  traversal from the current tier.

### Cooldown and probe-back

If a session is running on a higher tier and a lower tier has
`cooldownSeconds > 0` whose cooldown has expired, the next prompt returns the
session down to the lowest such tier as a **probe** (the circuit is reserved
for another cooldown window while probing):

- Probe step succeeds → circuit closes; the session continues on the cheaper
  tier.
- Probe fails through the tier → circuit reopens and the session goes back
  to the higher tier.

New child sessions likewise start at the first tier whose circuit is not open
(probing it if half-open), falling back to the highest tier when all cooled
tiers are open.

### Which errors trigger fallback

Fallback happens on **any** error except user interrupts:
whatever the HTTP status (including `200` errors reported over SSE, `422`,
`3xx`), provider errors with no status, `no-route`, and `output-limit`.
Providers reject requests model-specifically (unsupported params or features
per route, per-model availability), so the next model may accept the same
request; the tier/cycle ladder bounds the total switches per failure episode.
User interrupts (abort/cancel/`Step interrupted`, matched on type, name or
message) never switch. A step that
ends `length`/`stop` with zero output tokens and no text/tool parts also
switches for the next step instead of counting as a success — as does a
pre-step `execution.failed` (e.g. `provider.no-route`), via the same ladder.
Every declined retry is logged with its reason.

Selecting a model manually mid-session (model picker or API) re-anchors the
plan: the selected model becomes current in its tier (tier 0 when it belongs
to no tier) with a fresh failure cycle, in both child and primary sessions.
The plugin's own switches are ignored by this rule.

When a failure switch actually changes the model, the TUI shows a
`warning` toast (`Model pool`, e.g. `a/x → a/y (provider.internal 504 …)`)
bridged from the server plugin to the `./tui` companion over RPC. It is
fire-and-forget: with no TUI attached the toast is silently dropped and
the switch is unaffected. Initial picks, model restores, probe-backs,
manual selections, and declined/exhausted failures show no toast.

### Validation

Model lists are validated **lazily, at each pickup**, against the live model
catalog: missing, disabled, non-chat, or variant-less entries are skipped
(with a one-time log line per agent/model/reason). A typo in the config costs
you that entry, not the plugin.

## TUI editor (`/model-pool`)

Running `/model-pool` in OpenCode (or picking **Model pool editor** from the
command palette) opens a dialog editor for the dedicated config file
(`agent-model-pool.jsonc` if present, else `agent-model-pool.json`, under
`~/.config/opencode/` — or `$XDG_CONFIG_HOME/opencode/` when that variable is
set). It edits top-level tiers and per-agent configuration:

- **Top-level tiers**: add/delete tiers, add/remove/reorder models via a
  searchable picker over the live model list (selecting a row or `ctrl+a` adds
  the highlighted model immediately, `ctrl+r` removes it after confirmation;
  the picker stays open until dismissed), and edit `startFrom`, `cooldownSeconds`,
  and `disabled` (all three also editable per-agent, see below).
- **Agents**: pick an agent, then one of its ladder tiers. An agent tier with
  its own `models` list edits that list; a tier with no own list keeps
  inheriting — adds go to `addModels`, removals record `skipModels` — so
  inherited values are never silently materialized as an agent's own list.
  Tier references (`{ "name": … }` entries) can be added to / removed from a
  ladder. Rename (delete + recreate) is not supported in the editor.

Reordering is via the Ctrl+Up/Ctrl+Down shortcuts only (one step per action,
on the selected row), and applies to stored ordered lists only: top-level
`models`, per-agent own `models`, `addModels`, and an agent's tier ladder
(`agents[x].tiers[]`). Inherited models are never reorderable (that would
copy the inherited list into the agent tier), and `skipModels` has no order.
Ctrl+R removes the highlighted model from these existing-model dialogs with
the same confirmation as selecting that row.

Tier properties (`startFrom`, `cooldownSeconds`, `disabled`) are editable in
both the top-level tier dialog and the per-agent tier dialog. Rows show the
stored value, or the effective inherited/default value labelled as such
(`startFrom: random (inherited)`, `cooldownSeconds: none (default)`).
Setting writes an own key on that tier (per-agent values override the
top-level tier's, including an explicit `cooldownSeconds: 0`); Clear deletes
the key, restoring inheritance (per-agent) or the default (top-level).
`cooldownSeconds` accepts any finite number ≥ 0 and is validated in the
editor before saving.

Every action **saves immediately** (no staging): the document is validated
before anything is written, a rotating backup of the previous file is kept
at `<config file>.bak` (e.g. `agent-model-pool.jsonc.bak`), and the write is
atomic (temp file + rename), back to the file that was loaded — so saving
re-serializes it, preserving the extension but stripping any JSONC comments.
If the file changed on disk since the editor loaded it, the save is
refused and the file left untouched. Unknown config fields are preserved.

The server plugin watches the config directory and **hot-reloads** on every
change — editor saves and hand edits alike (~150 ms debounce) — swapping in
the new options and clearing in-flight plans. A file that fails to parse or
validate is rejected with a warning in the plugin log; the previous good
options stay in effect.

### Logging

The OpenCode V2 plugin API has no logger, so the plugin appends its own log
file next to OpenCode's, at `$XDG_DATA_HOME/opencode/log/agent-model-pool.log`
(default `~/.local/share/opencode/log/agent-model-pool.log`). It records
load, initial picks, retry errors, tier transitions, and probe outcomes.

## Development

```sh
bun test          # all suites (pool, config store, wiring, reload, TUI)
opencode reload   # reload plugins after editing index.ts / config
```

Layout:

```
index.ts            Plugin wiring: hooks (session.created, prompt, retry,
                    step/execution events), circuits, logging,
                    config hot-reload (fs.watch)
tui.ts              /model-pool dialog editor (top-level tiers + per-agent)
config-store.ts     Config path/loading, validation, atomic save with
                    .bak backup and optimistic-concurrency guard
pool.ts             Pure logic: ref parsing, tier resolution/inheritance,
                    pickup ordering, circular advance, eligibility
schema/config.json  JSON Schema for the config file
test/               bun:test suites for pool.ts, config-store.ts,
                    index.ts wiring, hot-reload, and tui.ts flows
```

Note: don't run other model-fallback plugins at the same time — two plugins
switching models on the same error will fight each other.

## License

[MIT](LICENSE)
