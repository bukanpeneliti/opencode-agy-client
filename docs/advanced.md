# Advanced reference and internals

This document covers developer interfaces, runtime internals, environment filtering, and advanced operational notes for `opencode-agy-client`. For installation and everyday configuration, see [README.md](../README.md).

## Plugin RPC (`opencode-agy-client/rpc`)

The `./rpc` export publishes the `AgyRpc` contract under RPC ID `agy-client` for OpenCode hosts and other plugins:

- `status`: Accepts optional `sessionID` and `verbose` (`boolean`) and returns a status summary (`summary` plus formatted `markdown`), structured `block` state (`{ kind: "cooldown" | "tos_disabled" | "none", untilMs?, message? }`), `agyVersion`, `modelCount`, `activeSessionCount`, `apiKeyAuth`, and normalized `tui` options (`enabled`, `commands`, `quotaIndicator`, `sidebar`).
- `quota`: Accepts `{}` and returns formatted quota text plus structured `entries`. Failures return a `quota_failed` error with `{ message, kind, untilMs? }`.
- `reset`: Accepts `{ sessionID }` and resets that session's ACP process.

The contract emits `quota_updated` (full snapshot `{ count, text, entries, updatedAt }`), `state_changed` (`{ kind, untilMs?, message? }`), and `session_reset` events for subscribers.

## Optional TUI details (`./tui`)

The optional `./tui` entrypoint (`opencode-agy-client.tui`) connects to `AgyRpc` and uses optional peer dependencies `@opentui/core` `>=0.8.0`, `@opentui/solid` `>=0.8.0`, and `solid-js` `>=1.9.0`.

Footer quota badge behavior:

- Appears in `prompt.footer` while an `agy-client/*` model is active.
- Displays `AGY`, a 5-cell progress bar, the rounded percentage, and a compact reset countdown (`· 45m`, `· 3h20m`, or `· 2d19h`). While a global cooldown or ToS account-disabled latch is active, an alert badge overrides stale cached quota.
- Colors the bar and percentage with theme semantic feedback colors (`ok` above 35%, `warn` at 35% or lower, `low` at 15% or lower), while keeping the prefix and empty cells muted.
- Matches quota groups to the active model: `claude` and `gpt` models use Claude/GPT buckets, `gemini` and orchestrator models use Gemini buckets, and other models use every bucket. The lowest remaining bucket in the matched group sets the displayed value.
- Aligns to the right edge of the footer and preserves right-aligned spacing when forced on alongside an `opencode-quota` plugin.
- Clicking the badge opens the quota dialog.
- Subscribes to `rpc.agy-client.quota_updated` and `rpc.agy-client.state_changed` (applying pushed quota snapshots directly without triggering echo RPC fetches), refreshes on startup, when switching to an `agy-client/*` model, on `server.connected` reconnects, and every 5 minutes—and pauses timers and reactive fetches while a global cooldown or ToS latch is active until `untilMs` or a clearing `state_changed` event. In-flight quota fetches use a monotonic sequence guard so slower responses never overwrite newer quota or alert state.
- In `"auto"` mode (default), inspects `client.plugin.list()` and hides the badge when `opencode-quota` or `@slkiser/opencode-quota` is active.

Sidebar quota and alert panel behavior:

- Appends an `Antigravity Quota` section to `sidebar.content` while an `agy-client/*` model is active and quota rows or a pause/error alert exist.
- Displays every quota bucket with a 24-cell bar, percentage, and compact reset countdown (`in ...`), plus any active cooldown, ToS, or RPC alert.
- Clicking the panel opens the quota dialog.
- Remains active when `tui.quotaIndicator` yields to `opencode-quota`; disable it with `"tui": { "sidebar": false }`.

## Experimental GUI entrypoint (`./gui-experimental`)

The `./gui-experimental` export (`src/gui-experimental.cjs`, inheriting plugin ID `opencode-agy-client` from the server plugin with no `id` declared in `Plugin.define`) targets OpenCode Desktop (Electron) over `AgyRpc` (OpenCode's standalone Web browser UI lists installed plugins by name without loading third-party `./gui-experimental` bundles):

- Registers four command-palette actions: `Antigravity: Show status`, `Antigravity: Show verbose status`, `Antigravity: Show quota`, and `Antigravity: Refresh ACP session`, displaying status and quota output in scrollable `ctx.ui.Dialog` modals with `Markdown` / `Code` views and a `Copy` button.
- Registers a `ComposerPill` showing the active model's lowest remaining quota bucket and reset countdown—or an active cooldown/ToS alert overriding stale cached quota—with read-only alert and per-bucket rows plus quick actions for status, verbose status, quota, and session refresh.
- Subscribes to pushed `rpc.agy-client.quota_updated` and `rpc.agy-client.state_changed` events over reconnect-aware `createKeyed` listeners and pauses 5-minute refresh timers and reactive fetches while a cooldown or ToS latch is active.
- Configured through plugin option `gui` (`false` or `{ enabled, commands, quotaPill }`; all default to `true`).
- Maintained in `src/gui.ts`, `src/gui-helpers.ts`, and `src/solid-js.d.ts`, typechecked with `npm run typecheck:gui`, and bundled to `src/gui-experimental.cjs` with `npm run build:gui` (keeping `@opencode/plugin/gui`, `@opencode/plugin/rpc`, and `solid-js` external).

## Authentication and environment filtering

When no OpenCode connection is configured, `authMethod` in plugin options and `ANTIGRAVITY_ACP_AUTH_METHOD` remain supported as fallback overrides (`oauth-personal`, `oauth-business`, `gemini-api-key`, `agent-platform`). With no connection and no override, the plugin reuses the cached login from interactive `agy` sign-in. Pre-0.3.0 installations with cached plugin state or an explicit external `authMethod` migrate automatically to an OpenCode external connection on first startup, and disconnecting in OpenCode stays disconnected.

Environment variables passed to the spawned `agy` child process depend on the active auth method:

- `GEMINI_API_KEY` from the environment is passed only when `gemini-api-key` is selected and no key was supplied through `/connect`.
- For `gemini-api-key`, the child keeps `GEMINI_API_KEY`, `GOOGLE_API_KEY`, and `GOOGLE_APPLICATION_CREDENTIALS`.
- For `agent-platform`, the child keeps `GOOGLE_APPLICATION_CREDENTIALS`.
- Credential keys outside the active method are removed from the child environment.
- The quota bridge token is always removed from the child environment.

Additional auth and catalog behavior:

- An unknown `authMethod` value is ignored and surfaces under `Alerts` in `/agy-status` as `Warning (\`auth\`): Unknown authMethod "<value>" ignored; using cached agy login.` (or `Warning [auth]: ...` in plain/TUI output). Resolution continues to the next source and falls back to the cached `agy` login.
- `needs_auth` connection status messages include a help URL: `https://antigravity.google/docs/faq` for install and sign-in issues, `https://antigravity.google/terms` for Terms of Service notices, and `https://aistudio.google.com/apikey` for a missing Gemini API key.
- The `agy-client` model catalog is scoped to the active `sourceConnection`, omits `settings.compaction` (OpenCode rejects `compaction: { type: "native" }` on `aisdk:*` providers; ACP compaction runs through `session.hook("compaction")`), opts out of OpenCode session warming (`settings.cache.warming = false`), sets `limit.output = 0` when ACP omits an explicit output cap, copies `time.released` from reference catalogs, maps ACP reasoning effort variants to `settings.effort`, and reloads automatically when credentials or reference pricing providers change.
- `gemini-api-key` connections look up reference pricing from OpenCode's `google` catalog, `agent-platform` (Vertex AI / ADC) connections look up reference pricing from OpenCode's `google-vertex` catalog (with Vertex `@default` model-ID fallback), and OAuth/subscription connections keep empty cost (`[]`).
- Connecting credentials or starting with an empty model catalog triggers a single serialized catalog and health probe (no polling loops and zero LLM prompts). Probing is skipped when a global cooldown or ToS disable latch is active, and an in-flight probe aborts cleanly if credentials switch mid-probe.
- Retired discovered models remain selectable in the catalog with `deprecated` status.

## Session and bridge internals

### Instructions, prompts, and checkpoints

- The plugin forwards non-core OpenCode session instructions into ACP sessions, excluding OpenCode-tool-only `core/*` entries plus `core/codemode-agents` and `core/secrets`, deduplicating file-backed rules already loaded natively by Antigravity from workspace and global rule directories, and capping forwarded text at 32,000 characters.
- Injected instructions are tracked by SHA-256 hash across resume and fork, with an explicit cleared notice sent when instructions are removed.
- Agent prompts resolve dynamically through `ctx.agent.get`, so edits apply immediately.
- Persisted history checkpoints detect history edits, reverts, and cross-model turns across resumes and forks. When an in-flight turn is interrupted or cancelled, the bridge persists an `interrupted: true` checkpoint marker so the next turn resumes cleanly on the same ACP session without triggering a full reset and handoff.
- The plugin hooks `ctx.session.hook("fork", ...)` to persist ACP fork lineage synchronously before returning from fork creation, deduplicating against follow-up `session.forked` events and lazy fork fallbacks.
- Local title derivation (`src/prompt-guard.ts`) supports both initial `<message>` prompts and OpenCode v2 `<conversation>` title-regeneration prompts without consuming an Antigravity turn.
- ACP stop reasons map cleanly (`max_turn_requests` and unrecognized values map to `stop`, while `max_tokens` -> `length`, `refusal` -> `content-filter`, and `error` -> `error`).
- Hard upstream failures (context overflow, payload too large, auth, ToS disablement, quota/cooldown circuit open, overload, or process crash) emit typed non-retryable AI SDK `APICallError` instances (`isRetryable: false`, secrets scrubbed, `retry-after` omitted on ToS blocks) while `ctx.session.hook("retry")` enforces `{ retry: false }`.
- Quota and rate-limit errors are classified into transient burst/unavailable vs. quota allowance exhaustion. Every cooldown enforces a 60-second minimum floor; allowance errors extend the affected quota bucket to the parsed reset duration (capped at 24 hours) while leaving sibling quota buckets usable, global block transitions emit `state_changed` RPC events, and credential identity switches clear stored bucket cooldowns.
- Forwarded ACP permission assertions attach scoped `save` patterns only for safe targets (`["*"]` on `websearch`, `[cwd]` on `antigravity.opencode_execute`, `[skillId]` / `["list"]` on `skill`, and arity-aware `[prefix + " *"]` on clean workspace-contained single ACP `shell` commands), omitting `save` whenever `agy.security.warning` is set, on worktree tools, on out-of-workspace/sensitive paths, or on compound, piped, redirected, or variable-expanded (including double-quoted `$VAR` / `$env:VAR`) shell commands. `agy acp` continues to receive `allow_once`.
- Forwarded Antigravity workflow commands preserve the full prompt payload, attachments, and `delivery` mode (`queue` or `steer`).

### Code Mode worker and diagnostics

- Code Mode executes scripts in a confined `psychoscript` interpreter inside an on-demand isolated Node.js 24+ or Bun 1.4+ worker.
- A single persistent `ctx.mcp.transform` registration (disposed on plugin unload) tracks OpenCode MCP server definitions without calling `ctx.config`, while one-shot on-demand `ctx.websearch.transform` probes (disposed immediately in `finally` and re-probed on `websearch.updated` / `config.updated`) track `websearch.default === false`; proxied MCP clients reconcile on config or `mcp.status.changed` updates, and cached tool lists invalidate on stdio `notifications/tools/list_changed` and `mcp.status.changed`.
- Proxied local MCP servers honor OpenCode `LocalConfig` options: servers with `codemode: false` are excluded, connect/list/call timeouts are clamped, `cwd` is validated via realpath and sensitive-path checks, and child processes run with `windowsHide: true`, `shell: false`, and sanitized environments.
- Host-side read-only OpenCode tools expose `tools.opencode.models`, `tools.opencode.worktree_list`, and (when OpenCode websearch is enabled with a provider) `tools.opencode.websearch`.
- `webfetch` defaults to `markdown` output and also supports `text`, `raw`, and `json`.
- Code Mode execution failures return structured diagnostics alongside the error message: `kind`, `location` (script line and column), `suggestions`, and console `logs` / `logsTruncated` captured before the failure. Unknown or blocked MCP tool calls suggest available read-only tool names or `search({ server: "<name>" })`.

### Skills bridge (`opencode-skill`)

- Attached as a read-only loopback HTTP MCP server (`load`, `list`) backed by `ctx.skill.list()` whenever the session advertises OpenCode skills or manual (`autoinvoke: false`) skills are available with `ctx.permission.assert`.
- Instructs Antigravity to prefer OpenCode skills over overlapping native Antigravity copies.
- OpenCode-only skills and customized overrides include descriptions; identical mirrored skills appear in one compact ID list to reduce prompt tokens.
- Skills marked `autoinvoke: false` are omitted from instructions and `list`, while explicit `load({ id })` calls fail closed behind `ctx.permission.assert({ action: "skill" })` with companion-file realpath and sensitive-path checks preserved.
- Permission requests map to OpenCode's `skill` permission action.

### Worktree bridge (`opencode-worktree`)

- Attached as a loopback HTTP MCP server with per-session Bearer tokens when the OpenCode host exposes the required worktree or session APIs.
- `worktree_list` and `worktree_create` call the OpenCode worktree API for the current project.
- `worktree_remove` refreshes and reconciles the recorded worktree list before removal, refuses unrecorded paths and the current session directory (call `session_move` first), requires an OpenCode `edit` permission approval, and surfaces `WorktreeError.data.forceRequired` cleanly when uncommitted changes require force removal.
- `session_move` is scoped to the current session and queues the move with `delivery: "queue"` so it takes effect after the current turn completes.
- Windows caveat: removing a worktree that an OpenCode session previously visited can return `Permission denied` while OpenCode's server holds a `Location` watcher open on that directory. Git deregisters and empties the worktree; evicting the location or restarting the service releases the folder handle.

### Subagents and ACP concurrency

- Subagent broker sessions run at depth one, support both `mode: "subagent"` and `mode: "all"` non-`agy-client` agents for child discovery and parent `subagent` permission policies, reject `agy-client` child models to prevent `agy`-to-`agy` loops, and subscribe to `session.agent.selected` to abort child runs immediately on real-time agent drift (`AGENT_DRIFT`).
- Built-in model-less subagents (`explore`, `general`) remain callable when non-`agy-client` chat models exist, even if OpenCode's default model is `agy-client/*` or unset; the caller passes `model` explicitly (discoverable via `tools.opencode.models`).
- Overriding built-in `explore` or `general` with an `agy-client/*` model removes that agent from the reverse subagent broker catalog (`src/subagent-broker.ts`).
- Running the `orchestrator` agent on Antigravity Orchestrator models is refused (`src/session-bridge.ts`) because OpenCode subagents are disabled on those models; standard Antigravity models are permitted.
- When an OpenCode parent starts an `agy-client/*` child subagent, the plugin injects the agent's system instructions into a fresh ACP session, forwards permission requests for actions `agy` asks about (actions `agy` allows internally follow `agy` settings), and enforces a global cap of 3 concurrent ACP turns across all sessions.

## Quota bridge security and runtime notes

- Loopback server binds `127.0.0.1` and serves `GET /quota` in `quota-v1` JSON format with `Authorization: Bearer <token>` (powered by `agy usage --json`; `agy` `1.5.22+` recommended).
- Port precedence: `quotaBridge.port` (`0` to `65535`), then `OPENCODE_AGY_QUOTA_BRIDGE_PORT` (`1` to `65535`), then ephemeral `0`. Invalid values produce a startup warning in `/agy-status`.
- If a configured nonzero port fails with `EADDRINUSE`, startup retries once on an ephemeral port and `/agy-status verbose` marks the bridge `(fallback port)`.
- While a global cooldown or per-identity ToS account-disabled latch is active, `GET /quota` returns HTTP `503` without spawning `agy usage`, and `/agy-quota` and `AgyRpc.quota` pause with the same block message.
- Token precedence: `quotaBridge.token` (minimum 32 characters), then `OPENCODE_AGY_QUOTA_BRIDGE_TOKEN`, then an auto-generated token. Invalid values produce a startup warning in `/agy-status`.
- When the plugin auto-generates `OPENCODE_AGY_QUOTA_BRIDGE_TOKEN`, it writes the token to `process.env` so in-process `@slkiser/opencode-quota` can read it, and clears the variable on shutdown. Because OpenCode shell tools inherit `process.env`, configure `quotaBridge.token` explicitly if you want to avoid placing the token in `process.env`.
- Standalone `opencode-quota` CLI commands running outside the OpenCode server process require `OPENCODE_AGY_QUOTA_BRIDGE_TOKEN` to be exported in that shell.
- Unpatched `@slkiser/opencode-quota` displays custom providers under `Custom providers (<label>)` by default.

## Binary resolution (Windows)

- `AGY_BIN` takes precedence over `PATH` lookup. Outer whitespace and one pair of surrounding quotes are stripped, and the resolved path must point to an executable file.
- Windows `PATH` lookup searches `PATHEXT` extensions and prefers a native `.EXE` match in any `PATH` directory over `.cmd`, `.bat`, or `.ps1` shims. If only a shim exists, startup fails with an actionable error directing you to install `agy.exe` or set `AGY_BIN`.
