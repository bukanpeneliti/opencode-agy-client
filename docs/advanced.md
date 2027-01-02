# Advanced reference and internals

`opencode-agy-client` connects to the unmodified Antigravity CLI (`agy acp`) over the Agent Client Protocol (ACP) and optional Model Context Protocol (MCP) bridges. This document covers developer interfaces, runtime internals, environment filtering, and advanced operational notes for `opencode-agy-client`. For installation and everyday configuration, see [README.md](../README.md).

## Plugin Remote Procedure Call (RPC) (`opencode-agy-client/rpc`)

The `./rpc` export publishes the `AgyRpc` contract under RPC ID `agy-client` for OpenCode hosts and other plugins:

- `status`: Accepts optional `sessionID` and `verbose` (`boolean`) and returns a status summary (`summary` plus formatted `markdown`), structured `block` state (`{ kind: "cooldown" | "tos_disabled" | "none", untilMs?, message? }`), active per-group `cooldowns` (`{ bucket, remainingSec, untilMs, reason, kind? }[]`), `agyVersion`, `modelCount`, `activeSessionCount`, `apiKeyAuth`, and normalized `tui` options (`enabled`, `commands`, `quotaIndicator`, `sidebar`).
- `quota`: Accepts `{}` and returns formatted quota text plus structured `entries`. Failures return a `quota_failed` error with `{ message, kind?, untilMs? }`.
- `reset`: Accepts `{ sessionID }`, resets that session's ACP process, and returns `{ reset: boolean, sessionID: string }`.
- `getSettings`: Accepts `{}` and returns the current settings snapshot (effective values, saved override status, available MCP servers, masked `quotaBridgeToken` metadata, `quotaBridgePort` metadata with `source` `env` | `storage` | `default`, optional `legacyOptionsNotice` and `duplicateConnectionsNotice` warnings, and `updatedAt`).
- `updateSettings`: Accepts partial settings updates, persists runtime overrides, reconciles live services, and returns the updated settings mutation result (`changedKeys` lists modified keys, and `requiresRefresh` indicates when active ACP sessions need `/agy-refresh`). Validation or persistence failures return a structured `settings_error`.
- `resetSettings`: Accepts `{ sections?, keys? }` to clear saved runtime overrides (all overrides when omitted) and returns the updated settings mutation result (`changedKeys` and `requiresRefresh`). Validation or persistence failures return a structured `settings_error`.

The contract emits `quota_updated` (full snapshot `{ count, text, entries, updatedAt }`), `state_changed` (`{ kind, untilMs?, message? }`), `session_reset` (`{ sessionID }`), and `settings_changed` (updated settings snapshot, `changedKeys`, and `requiresRefresh` flag) events for subscribers.

## Optional TUI details (`./tui`)

The optional `./tui` entrypoint (`opencode-agy-client.tui`) connects to `AgyRpc` and uses optional peer dependencies `@opentui/core` `>=0.8.0`, `@opentui/solid` `>=0.8.0`, and `solid-js` `>=1.9.0`.

Commands, settings dialog, and updates:

- Registers `Antigravity: Settings` in the command palette, opening an interactive settings dialog with live `AgyRpc` sync, MCP server toggle pickers (Code Mode MCP servers and MCP forwarding servers), masked/read-only `quotaBridge.token` status, an editable/read-only `quotaBridge.port` row, a legacy `opencode.json(c)` options notice, `ctrl+r` Reset all confirmation, and `/agy-refresh` notices. The status dialog renders a declarative `<markdown>` view and the quota dialog renders plain `<text>`; both size themselves from a `terminalDims` signal updated by the renderer `resize` event and support `c` (copy), `j`/`k`, `pageup`/`pagedown`, and `home`/`end` navigation.
- Registers utility commands reactive to `tui.commands`: `Antigravity: Show status`, `Antigravity: Show verbose status`, `Antigravity: Show quota`, `Antigravity: Refresh session`, `Antigravity: Check for updates`, and `Antigravity: Toggle automatic update checks` (displayed as `Antigravity: Automatic update checks (On)` or `Antigravity: Automatic update checks (Off)` once loaded).
- Schedules automatic 24-hour background update checks for npm package installs (controlled by `updates.autoCheck` and persisted via `storage.store`) using `client.plugin.*`, clears stale update-available state and re-checks `opencode-quota` detection on `plugin.updated` (without re-querying npm), renders active block alerts in `home.footer.status` and `session.composer.top`, and compacts the footer quota badge at narrow terminal widths (`<64` and `<44` columns).

Footer quota badge behavior:

- Appears in `prompt.footer` while an `agy-client/*` model is active.
- Displays `AGY`, a 5-cell progress bar, the rounded percentage, and a compact reset countdown (`· 45m`, `· 3h20m`, or `· 2d19h`). While a global cooldown or a Terms of Service (ToS) account-disabled block (held until credentials change or reload) is active, an alert badge overrides stale cached quota.
- Colors normal quota levels with theme `markdown` palette colors (`blockQuote` for `ok`, `code` for `warn`, `heading` for `low`) and reserves semantic feedback colors for active alerts, while keeping the prefix and empty cells muted. Levels are pace-aware on 5h and 7d reset windows (comparing remaining quota against linear burn across the window) and fall back to static `35%` and `15%` thresholds when no reset window is available.
- Matches quota groups to the active model: `claude` and `gpt` models use Claude/GPT buckets, `gemini` and orchestrator models use Gemini buckets, and other models use every bucket. The lowest remaining bucket in the matched group sets the displayed value.
- Aligns to the right edge of the footer and preserves right-aligned spacing when forced on alongside an `opencode-quota` plugin.
- Clicking the badge opens the quota dialog.
- Subscribes to `rpc.agy-client.quota_updated`, `rpc.agy-client.state_changed`, `rpc.agy-client.session_reset` (session-scoped toasts), and `rpc.agy-client.settings_changed` (applying pushed snapshots directly without duplicate RPC fetches triggered by its own update), refreshes on startup, when switching to an `agy-client/*` model, on `server.connected` reconnects (2 s debounced single-flight sync), and every 5 minutes, preserves active block latches across generic RPC errors, and pauses reactive and periodic quota fetches while a global cooldown or ToS account-disabled block is active (re-checking local cooldown expiry on bounded 5-minute timer ticks until `untilMs` or a clearing `state_changed` event). Background refreshes and manual quota-dialog fetches use separate increasing request counters (`quotaSeq` and `quotaDialogSeq`) so in-flight background updates never suppress or overwrite a manual dialog request.
- In `"auto"` mode (default), inspects `client.plugin.list()` and hides the badge when `opencode-quota` or `@slkiser/opencode-quota` is active.

Sidebar quota and alert panel behavior:

- Appends an `Antigravity Quota` section to `sidebar.content` while an `agy-client/*` model is active and quota rows or a pause/error alert exist.
- Displays every quota bucket with a 24-cell bar, percentage, and compact reset countdown (`in ...`), plus any active cooldown, ToS, or RPC alert.
- Clicking the panel opens the quota dialog.
- Remains active when `tui.quotaIndicator` hides automatically because `opencode-quota` is active; disable it with the **TUI sidebar quota panel** toggle in Antigravity Settings.

## Rune Desktop GUI entrypoint (`./gui-experimental`, `src/rune/`)

The `./gui-experimental` export in `package.json` points directly to `./src/rune/plugin.toml`. OpenCode Desktop (Rune) and OpenCode Web (v2.6.7+) discover and load it automatically from local sidecar and remote `opencode serve` instances for plugins configured in global `opencode.json(c)` (including npm packages and local paths) or under `~/.config/opencode/plugins/`, prompting for trust on first run with no separate install step:

- `src/rune/plugin.toml` is the Rune Desktop plugin manifest (`contract = "1.22"`, `id = "opencode-agy-client"`, `name = "Antigravity"`, `entry = "init.js"`, `capabilities = ["server-write"]`, a global `update-prefs` store, and 16 `[[settings_search]]` entries); `src/rune/icons/antigravity.svg` supplies the icon shown beside the `Antigravity` SettingsPage.
- `src/rune/init.js` (`defineWindow`, checked with strict `@ts-check` via `src/rune/tsconfig.json`) registers the always-on `Antigravity` `SettingsPage`, the `quota` `ComposerPill` (displaying pace-aware bucket rows, compact pace sublines, hover `help` tooltips, and an in-place `Refresh quota` action with `Updated HH:MM` confirmation), `Models.SetBadges` quota badges (with automatic quota refresh on model-picker open), the titlebar update pill, seven commands (status, verbose status, quota, refresh, settings, update check, and automatic update toggle), and Status and Quota dialogs. It calls `AgyRpc`, subscribes to `rpc.agy-client.*` events, isolates state across multi-server and routed-session switches, persists quota and alert state across reloads in `Store.Memory` (`agy-quota-state-v1`; Web and remote reload persistence and local GUI plugin folder watching require OpenCode `v2.6.7+`), skips quota refreshes and quota retries during active cooldown or ToS block state (aligning periodic quota sleep to active cooldown expiry with a 250 ms buffer, a 1-second floor, and a 300-second cap), defers cold-boot automatic update checks until `Server.Connected` reports connected and live, runs 24-hour update checks over `/api/plugin`, `/api/plugin/check`, and `/api/plugin/update`, and silences background auto-check error toasts while keeping manual update errors visible.
- `src/rune/helpers.js` is a generated CommonJS bundle built from `src/rune-helpers-entry.ts` with `npm run build:rune`; do not edit it by hand.

### Local checkout and Rune Desktop testing

To load the plugin from a local checkout, add `{ "package": "./plugins/opencode-agy-client" }` (or an absolute path) to `"plugins"` in global `opencode.jsonc`. Rune and OpenCode Web (v2.6.7+) discover `./src/rune/plugin.toml` through `./gui-experimental` automatically when connected to a local sidecar or remote `opencode serve` instance.

To try a working tree in Rune directly, pass `--plugin-dir <path>/src/rune`.

## Settings keys and runtime reconciliation

- **Precedence**: Saved UI settings (`ctx.storage`) override built-in defaults. `OPENCODE_AGY_QUOTA_BRIDGE_PORT` and `OPENCODE_AGY_QUOTA_BRIDGE_TOKEN` override the matching quota bridge fields and lock them read-only. Resetting from the UI clears saved runtime overrides and reverts to built-in defaults.
- **Live-applied keys**: UI toggles (`gui.*`, `tui.*`), automatic update checks (`updates.autoCheck`), and local quota bridge settings (`quotaBridge.enabled`, `quotaBridge.port`, `quotaBridge.token`) apply immediately without restarting active sessions.
- **New-session / `/agy-refresh` keys**: Bridge toggles (`codeMode.enabled`, `skills`, `worktrees`), MCP allow/deny lists and allowlist mode (`codeMode.mcpAllow`, `codeMode.mcpDeny`, `codeMode.mcpAllowlistOnly`, `mcpForward.*`), and fallback authentication apply to new ACP sessions automatically. Run `/agy-refresh` (or use the Settings banner action) to apply them to active sessions.
- **`/agy-refresh` behavior**: Refreshes the current session's ACP process and stored ACP session ID while preserving OpenCode chat history. Recent turns are handed off automatically up to 128,000 UTF-8 bytes on fresh ACP sessions (new, forked, or post-reset turns) and 64,000 bytes for incremental delta handoffs.
- **Quota bridge token and port display**: Raw tokens are never returned or displayed after saving; the UI shows masked status and token source (`env`, `storage`, or `none`). Port `0` (`default`) uses an automatic OS-assigned port; set `1` to `65535` in Settings (`storage`) or `OPENCODE_AGY_QUOTA_BRIDGE_PORT` (`env`) to pin it.

## Authentication and environment filtering

When no OpenCode connection is configured, the saved **Fallback sign-in method** setting and `ANTIGRAVITY_ACP_AUTH_METHOD` remain supported as fallback overrides (`oauth-personal`, `gemini-api-key`, `agent-platform`; legacy `oauth-business` values normalize to `oauth-personal`). With no connection and no override, the plugin reuses the cached login from interactive `agy` sign-in. Pre-0.3.0 installations with cached plugin state or an explicit external `authMethod` migrate automatically to an OpenCode external connection on first startup, and disconnecting in OpenCode stays disconnected.

Environment variables passed to the spawned `agy` child process depend on the active auth method:

- `GEMINI_API_KEY` from the environment is passed only when `gemini-api-key` is selected and no key was supplied through `/connect`.
- For `gemini-api-key`, the child keeps `GEMINI_API_KEY`, `GOOGLE_API_KEY`, and `GOOGLE_APPLICATION_CREDENTIALS`.
- For `agent-platform`, the child keeps `GOOGLE_APPLICATION_CREDENTIALS`.
- Credential keys outside the active method are removed from the child environment.
- Inherited `OPENCODE_*` variables (including `OPENCODE_PASSWORD`, OpenCode config overrides, and the quota bridge port and token) are removed from the child environment. Explicit per-process overrides such as `OPENCODE_SESSION_ID` still pass through, while the quota bridge token is always removed.

Additional auth and catalog behavior:

- An unknown `authMethod` value is ignored and appears under `Alerts` in `/agy-status` as `Warning (\`auth\`): Unknown sign-in method "<value>". Using saved Antigravity login.` (or `Warning [auth]: ...` in plain/TUI output). Resolution continues to the next source and falls back to the cached `agy` login.
- `needs_auth` connection status messages include a help URL: `https://antigravity.google/docs/faq` for install and sign-in issues, `https://antigravity.google/terms` for Terms of Service notices, and `https://aistudio.google.com/apikey` for a missing Gemini API key.
- The `agy-client` model catalog is scoped to the active `sourceConnection`, omits `settings.compaction` (OpenCode rejects `compaction: { type: "native" }` on `aisdk:*` providers; ACP compaction runs through `session.hook("compaction")`), opts out of OpenCode session warming (`settings.cache.warming = false`), sets `limit.output = 0`, copies `time.released` from reference catalogs, maps ACP reasoning effort variants to `settings.effort`, and reloads automatically when credentials or reference pricing providers change.
- `gemini-api-key` connections look up reference pricing from OpenCode's `google` catalog, `agent-platform` (Vertex AI / ADC) connections look up reference pricing from OpenCode's `google-vertex` catalog (with Vertex `@default` model-ID fallback), and OAuth/subscription connections keep empty cost (`[]`).
- Connecting credentials or starting with an empty model catalog triggers a single serialized catalog and health probe (no polling loops and zero LLM prompts). Probing is skipped when a global cooldown or ToS account-disabled block is active, and an in-flight probe aborts if credentials switch mid-probe. The probe process advertises elicitation support at `initialize` (returning a cancel response if ever invoked during the probe) so claimed warm sessions preserve interactive question forms. A healthy probe process that closes its probe session cleanly (with no active block) is parked in a single-entry warm slot for up to 90 seconds so the next session with matching working directory, auth identity, and binary reuses it without a second cold startup.
- Retired discovered models remain selectable in the catalog with `deprecated` status.

## Session and bridge internals

### Instructions, prompts, and checkpoints

- The plugin forwards non-core OpenCode session instructions into ACP sessions, excluding `core/date`, `core/environment`, `core/codemode`, `core/codemode-agents`, `core/skill-guidance`, and `core/secrets`, deduplicating file-backed rules already loaded natively by Antigravity from workspace and global rule directories, and capping forwarded text at 32,000 characters.
- Injected instructions are tracked by SHA-256 hash across resume and fork, with an explicit cleared notice sent when instructions are removed. Static workspace instructions (`KEY_PREFIX.instructionsBase`) are tracked separately from dynamic bridge instructions (Code Mode, skills, worktrees), so volatile bridge or MCP changes send only the dynamic bridge delta on live turns and `session/resume`.
- Session setup seeds `lastBaseModelId`, `lastServerThoughtLevel`, and `hasConfigThoughtOption` from `session/new`, `session/resume`, and `session/fork` `configOptions` (`currentValue`), skipping redundant `session/set_config_option` RPCs while preserving the `model` reset call when returning to server-default effort. Startup runs catalog and subagent reload-cancelled hydration (fetching reload-cancelled, workspace, and legacy interrupted-run records in parallel via `Promise.all`) concurrently with hook registration before marking the bridge ready, and runs interrupted subagent restore before scheduling interrupted parent turn resumes, while independent registration hooks, `buildMcpServers`, `ensureAcpSession` init/local prep, and `doStream` pre-prompt lookups run concurrently; `fork.sessionID` uses a bounded per-session cache, `hasManualOpenCodeSkills` uses a generation-keyed per-directory cache (invalidated on `config.updated` and `skill.updated`), and orphan KV scans use page size `1000`.
- Agent prompts resolve dynamically through `ctx.agent.get`, so edits apply immediately.
- Persisted history checkpoints detect history edits, reverts, and cross-model turns across resumes and forks. When an in-flight turn is interrupted or cancelled, the bridge persists an `interrupted: true` checkpoint marker so the next turn resumes on the same ACP session without a full reset and handoff.
- The plugin hooks `ctx.session.hook("fork", ...)` to persist the ACP parent-session link synchronously before returning from fork creation, deduplicating against follow-up `session.forked` events and lazy fork fallbacks.
- Additional runtime hooks: `ctx.session.hook("model.request")` forwards `x-opencode-*` headers (including `x-opencode-fork-session-id`), `ctx.session.hook("experimental.idle")` retires idle child sessions, and `ctx.experimental.push.hook("send")` sets `attention = true` on 401/403 failed turns.
- Local title derivation (`src/prompt-guard.ts`) supports both initial `<message>` prompts and OpenCode v2 `<conversation>` title-regeneration prompts without consuming an Antigravity turn.
- ACP stop reasons map as follows (`max_turn_requests` and unrecognized values map to `stop`, while `max_tokens` -> `length`, `refusal` -> `content-filter`, and `error` -> `error`).
- The ACP handshake pins `protocolVersion: 1` and validates `initialize.authMethods` before authenticating; `stdin` `EPIPE` errors defer pending-request rejection until process exit so stderr diagnostics surface first. Hard upstream failures (context overflow, payload too large, auth, ToS disablement, quota/cooldown circuit open, timeout mapped to HTTP `504`/`408`, overload, or process crash) emit typed non-retryable AI SDK `APICallError` instances (`isRetryable: false`, secrets scrubbed, `retry-after` omitted on ToS blocks) while `ctx.session.hook("retry")` enforces `{ retry: false }`.
- Quota and rate-limit errors are classified into transient burst/unavailable vs. quota allowance exhaustion. Every cooldown enforces a 60-second minimum floor; allowance errors extend the affected quota bucket to the parsed reset duration (capped at 24 hours) while leaving sibling quota buckets usable, global block transitions emit `state_changed` RPC events, and credential identity switches clear stored bucket cooldowns. Past the 60-second floor, fresh `agy usage` output clears stale per-group cooldowns when every matching quota window shows remaining quota (including a 5-minute throttled recovery probe before local refusal on `doStream` and `/btw`), keeping global and Terms of Service blocks isolated.
- Forwarded ACP permission assertions attach scoped `save` patterns only for safe targets (`[cwd]` on `antigravity.opencode_execute`, `[skillId]` / `["list"]` on `skill`, and argument-count-aware `[prefix + " *"]` on single workspace-contained ACP `shell` commands, exempting search-pattern arguments of `rg`, `grep`, `egrep`, `fgrep`, `findstr`, `Select-String`, and `git grep` from path checks), omitting `save` whenever `agy.security.warning` is set, on worktree tools, on out-of-workspace/sensitive paths, or on compound, piped, redirected, or variable-expanded (including double-quoted `$VAR` / `$env:VAR`) shell commands; host-side Code Mode `websearch` attaches `save: ["*"]`. `agy acp` continues to receive `allow_once`.
- Active-turn `delivery: "steer"` prompts pivot at tool-batch boundaries (`NEXT_INVOCATION` semantics) once active native tools settle, and `location.shutdown` arms a deferred shutdown closer that aborts active turn streams with `AbortError` when cancelled or already interrupted, or finishes with `plugin_unloaded` (`stop`) if the shutdown grace timer expires (immediate plugin reload finishes with `plugin_unloaded`).
- Policy (`blocked`) and corrected permission denials recorded from rejected `permission.assert` calls auto-continue once per user turn with a synthetic `[OpenCode permission notice]` prompt when the turn ends without assistant text after the denial; when auto-continuation is unavailable, the bridge adds a stop notice. Native compaction clears tracked instruction state so the bridge re-injects OpenCode instructions on the next turn.
- ACP `plan` updates and `update_steps` tool calls map to OpenCode `todowrite` tool calls when `todowrite` is enabled in the OpenCode tool registry, and fall back to `steps` checklist tool calls when it is disabled.
- OpenCode `/btw` side questions (`session.generate`) run in an isolated `agy acp` process (forking from an idle parent ACP session when available, or building a bounded handoff mid-turn), park a clean `/btw` process in a single-entry 90-second warm slot keyed by session, workspace, and auth identity (disposing on mismatch, cooldown, ToS latch, error, or bridge disposal), serialize up to 3 queued side questions with a 120-second timeout, cancel any incoming permission prompts, and block title-generation or compaction calls from entering the side-question path.
- Inline image, audio, video, and PDF attachments are capped at 28,000,000 base64 characters (~20 MiB decoded) per item and 42,000,000 base64 characters (~30 MiB decoded) total per prompt; oversized attachments fall back to ACP `resource_link` blocks or `[Attached file: ...]` text notices.

### Permissions mapping

Antigravity's built-in tools map to OpenCode permissions:

- `read`, `search` -> `read` (`grep` maps to `grep` with `path` and `include` metadata; `glob` maps to `glob` with `path` metadata; fallback title resources also set `resourceIsTitle`)
- `edit`, `delete`, `move` -> `edit`
- `execute` -> `shell`
- `fetch` -> `webfetch`
- Other kinds -> `antigravity.<kind>`

Bridge tools use dedicated permissions:

- Code Mode `execute` -> `antigravity.opencode_execute`
- OpenCode skills -> `skill`
- OpenCode worktrees -> `worktree_list` (`read`), `worktree_create` (`antigravity.opencode_worktree`), `worktree_remove` (`edit`), `session_move` (`antigravity.opencode_session_move`)
- OpenCode subagents -> `subagent` (OpenCode's native action; the resource is the target agent ID). Agent and session `deny` rules written for the former `opencode_agy_client.subagent` name are still honored

Subagent approvals use `[agent]` as the scoped "Always Allow" (`save`) pattern for the native `subagent` action. Other scoped patterns are documented under [Instructions, prompts, and checkpoints](#instructions-prompts-and-checkpoints).

### Code Mode worker and diagnostics

- Code Mode executes scripts in a confined `psychoscript` interpreter inside isolated Node.js 24+ or Bun 1.4+ workers, creating a fresh `Runtime` per script. Once a workspace session server is issued, the host maintains a pre-warmed worker pool per active workspace root (1 standby worker on first session, warming to depth 2 after first execute, bursting up to depth 6 under concurrency and decaying back to depth 2 when idle, capped at 4 warm workspaces, 300 s idle TTL with active-workspace timer re-arm on `refreshProxiedMcpNames`, asynchronous tracked warm-worker termination on disable and `revokeSession`, and full termination draining in `dispose()`). Clean foreground runs return the worker to the pool for reuse (up to 50 runs or 256 MB RSS); errors, cancellations, aborts, and backgrounded runs terminate the worker process tree. Long scripts support `background: true` (up to `900 s`), configurable foreground `timeout` (`1` to `170 s`), `wait` (`timeoutMs` up to `270 s`, claiming completion results and suppressing duplicate notifications), and `cancel`.
- All SDK transforms (`ctx.mcp.transform`, `ctx.websearch.transform`, and `ctx.tool.transform`) and plugin hooks are tracked via `trackRegistration` and disposed together on plugin unload: `ctx.mcp.transform` tracks OpenCode MCP server definitions without calling `ctx.config`, `ctx.websearch.transform` tracks `websearch.default === false`, and `ctx.tool.transform` tracks whether `todowrite` is enabled. `websearch.updated` and `config.updated` call `refreshCodeModeWebsearchState()`, proxied MCP clients reconcile on config or `mcp.status.changed` updates, and cached tool lists invalidate on stdio `notifications/tools/list_changed` and `mcp.status.changed`.
- Proxied local MCP servers honor OpenCode `LocalConfig` options: servers with `codemode: false` or reserved/builtin names (`code`, `opencode`, `opencode-code-mode`, `opencode-plugin-tools`, `opencode-skill`, `opencode-subagent`, `opencode-delegate`, `opencode-worktree`, `builtin`, plus Code Mode built-in tool names `search`, `read`, `glob`, `grep`, `webfetch`, and `fetch`) are excluded, local `protocol` is preserved (`protocol: "2026-07-28"` is rejected by the stdio fallback), connect/list timeouts and execution timeouts (up to 900 s) are clamped, `cwd` is validated via realpath and sensitive-path checks, and child processes run with `windowsHide: true`, `shell: false`, and sanitized environments.
- Host-side read-only OpenCode tools expose `tools.opencode.models` (including `realtime`, `embedding`, and `transcription` models with `modelID`), `tools.opencode.model_default`, `tools.opencode.worktree_list` (refreshes recorded worktrees before listing), `tools.opencode.vcs`, `tools.opencode.references`, `tools.opencode.skills` (hiding `autoinvoke: false` skills), `tools.opencode.agents`, and (when OpenCode websearch is enabled with a provider) `tools.opencode.websearch`.
- Connected OpenCode MCP servers and plugin tool namespaces proxy host-side through OpenCode's `ctx.tool.list()` (empty `codeMode.mcpAllow` follows OpenCode minus `codeMode.mcpDeny`; a non-empty `codeMode.mcpAllow` or `codeMode.mcpAllowlistOnly: true` acts as an explicit allowlist, so an empty list with the flag set allows no servers or bare plugin tools until you choose **Allow all servers**, honoring `tool.options.codemode.input` and `.description` overrides with a JSON-Schema fallback). Namespace-less plugin tools with explicit `codemode: true` or codemode metadata are exposed as bare `tools.<toolName>(args)` calls through the reserved `opencode-plugin-tools` target, with permission actions defaulting to `tool.options.permission` or `tool.name`; built-in, reserved, and active MCP namespace names are excluded, and non-read-only bare tools use the same fail-closed `ctx.permission.assert` gate. `search()` returns compact TypeScript-style `signature` summaries by default and full JSON Schema when `tool` or `includeSchema: true` is passed. Non-read-only OpenCode-registered tool calls run behind fail-closed `ctx.permission.assert` outside read-only subagent sessions, while read-only subagent children and the local stdio `StdioMcpProxyClient` fallback stay read-only. TTL-expired tool lists serve stale entries immediately while revalidating in the background (cold start and explicit invalidation still await fresh results), explicit invalidation fires on config/status updates and stdio `notifications/tools/list_changed`, and ACP forwarding excludes OAuth and identity-authenticated remotes. Tool titles cap at 1,500 characters and descriptions cap at 4,096 characters.
- Built-in worker tools include `read` with `lineNumbers`, `glob` with `sortBy: "path" | "mtime" | "none"` (`"none"` stops scanning once `limit` is reached), streaming and `multiline` `grep` with `skippedFiles` counts, `webfetch` (default `markdown`, plus `text`, `raw`, and `json`), and read-only global `fetch(url, init?)` restricted to GET and HEAD with `signal?: AbortSignal` support, `arrayBuffer()`, IP-pinned keep-alive HTTP(S) agents, cross-origin redirect header stripping, and SSRF-safe target resolution. Relative paths anchor to the session workspace root; external `read`, `glob`, and `grep` paths gate fail-closed behind OpenCode V2 `external_directory` and tool permissions (without `save`), re-verify canonical realpath boundaries after approval in both worker (`fs.realpath`) and host (`fs.realpath.native`), and keep sensitive files hard-blocked.
- Code Mode execution failures return structured diagnostics alongside the error message: `kind`, `location` (script line and column), `suggestions` (including hints when scripts call blocked timers, `eval`, or Node globals), `failedCall` (rendered as `Failed call:` in bridge output), console `logs` / `logsTruncated` captured before the failure, and up to the last 20 completed inner tool calls in `completedCalls`. Unknown or blocked MCP tool calls suggest available tool names (read-only tool names for read-only sessions, `opencode`, and stdio fallback) or `search({ server: "<name>" })`.
- Streamed UI formatting maps outer Code Mode calls to `execute` (preserving scrubbed, 8 KB-capped `code` for Rune Desktop's `</>` code viewer), streams up to 10 live inner tool cards per foreground run (`search()` mapped to `codemode_search` for native `Loaded <ns> tools` and `Searched tools <query>` rows), and renders forwarded MCP tools as dotted `server.tool` chips. The bridge formats object results as compact JSON, while the host MCP response switches to indented JSON above `16_000` bytes when within the output cap.

### Skills bridge (`opencode-skill`)

- Attached as a read-only loopback HTTP MCP server (`load`, `list`) backed by `ctx.skill.list()` whenever the session advertises OpenCode skills or manual (`autoinvoke: false`) skills are available with `ctx.permission.assert`.
- Instructs Antigravity to prefer OpenCode skills over overlapping built-in Antigravity copies.
- OpenCode-only skills and customized overrides include descriptions; identical mirrored skills appear in one compact ID list to reduce prompt tokens.
- Skills marked `autoinvoke: false` are omitted from instructions and `list`, while explicit `load({ id })` calls fail closed behind `ctx.permission.assert({ action: "skill" })` with companion-file realpath and sensitive-path checks preserved.
- Permission requests map to OpenCode's `skill` permission action.
- Local `SKILL.md` bodies and companion file listings are cached up to 128 entries each (keyed by canonical path, mtime, and file size for bodies, and directory mtime with a 10-second TTL for listings) and cleared on cache invalidation.

### Worktree bridge (`opencode-worktree`)

- Attached as a loopback HTTP MCP server with per-session Bearer tokens when the OpenCode host exposes the required worktree or session APIs.
- `worktree_list` and `worktree_create` call the OpenCode worktree API for the current project; `worktree_create` validates `name` as a single non-sensitive leaf folder name and requires an OpenCode `edit` permission approval (omitting `save`).
- `worktree_remove` checks the recorded worktree list first and refreshes only on a cache miss before removal, refuses sensitive target paths, unrecorded paths, and the current session directory (call `session_move` first), requires an OpenCode `edit` permission approval, and reports `WorktreeError.data.forceRequired` when uncommitted changes require force removal.
- `session_move` is scoped to the current session and queues the move with `delivery: "queue"` so it takes effect after the current turn completes.
- Windows caveat: removing a worktree that an OpenCode session previously visited can return `Permission denied` while OpenCode's server holds a `Location` watcher open on that directory. Git deregisters and empties the worktree; evicting the location or restarting the service releases the folder handle.

### Subagents and ACP concurrency

- Subagent broker sessions run at depth one, support both `mode: "subagent"` and `mode: "all"` agents with non-`agy-client` or non-Orchestrator `agy-client/*` models for child discovery and parent `subagent` permission policies, exclude Antigravity Orchestrator models as both parents and children, and subscribe to `session.agent.selected` to abort child runs immediately on real-time agent drift (`AGENT_DRIFT`).
- Child models follow OpenCode v2 resolution order (explicit `model` override, then the subagent's configured model, then OpenCode's default non-Orchestrator model), and each child session requests the native `subagent` permission for the target agent, so the parent's agent and session rules and saved approvals apply. OpenCode `execute.before` hooks on the native `subagent` tool do not run for these calls.
- Built-in model-less subagents (`explore`, `general`) remain callable when eligible chat models exist (non-`agy-client` or non-Orchestrator `agy-client/*`), even if OpenCode's default model is an Antigravity Orchestrator or unset; callers can also configure `explore` or `general` directly with a non-Orchestrator `agy-client/*` model.
- `agy-client/*` child sessions enforce depth-1 isolation: they omit `opencode-subagent` and `opencode-worktree`, omit forwarded MCP servers on read-only children, block `antigravity.*` subagent/worktree/workflow, flattened `opencode_worktree`/`opencode_subagent`/`opencode_delegate`/`opencode_session`/`opencode-session` tool names, and read-only write permissions while allowing Code Mode (`antigravity.opencode_execute`) and reads of their own Antigravity `.system_generated/steps/*/output.txt` step outputs, persist updated titles and metadata when reusing a child session, fail fast on active cooldowns or ToS blocks before approval, and are excluded from bridge reload recovery so only `SubagentBroker` manages child resumes and active background shell job tracking across reloads and restarts. `waitForChild` fetches `session.get` first, calls `session.context` only on timestamp changes, final attempts, or error outcomes, and scans for the latest assistant message in one reverse pass.
- Running the `orchestrator` agent on Antigravity Orchestrator models is refused (`src/session-bridge.ts`) because OpenCode subagents are disabled on those models; standard Antigravity models are permitted.
- Concurrent ACP turns run without a global 3-turn cap or turn queue across parent and child sessions, and `/agy-status` reports live `activeTurns` directly from active sessions.
- Parallel sibling subagent completions coalesce into one parent turn while siblings remain active; intermediate waiting notices render as structured blockquotes showing finished and running counts followed by a blank blockquote line and up to 5 native clickable `ses_...` session chips across Mobile, Web, Rune Desktop, and TUI (falling back to escaped, 60-code-point-truncated plain titles when no valid session ID is present, plus `+ N more` overflow), `error` or `cancelled` results and user messages flush immediately, and `AgySessionBridge` (`notifySubagentRunsDrained`) schedules a 1.5-second idle-drain safety flush (omitting the synthetic `description` so no batch-flush timeline card renders) when `SubagentBroker` reports active sibling runs have dropped to zero while buffered results remain. Suppressed background-task notices (`resuming`, `running`, `cancelled`, and `already shown`, with the same blank blockquote line and native `ses_...` chips or escaped title fallbacks) and plugin lifecycle notices (`reloading`, `reloaded`, and `stopped`, with legacy plain reload strings still recognized across upgrades) share the same blockquote format. Reload-cancelled child suppression persists across reloads, terminal completions strip superseded `cancelled` notices from the same prompt, and restart-resume turns wait at `subagent_restart_waiting` while owned subagents have pending work.

## Quota bridge security and runtime notes

- Loopback server binds `127.0.0.1` and serves `GET /quota` in `quota-v1` JSON format with `Authorization: Bearer <token>` (powered by `agy usage --json`, available in `agy` `1.5.22+`; `agy` `1.6.6+` recommended).
- Port precedence: `OPENCODE_AGY_QUOTA_BRIDGE_PORT` (`1` to `65535`, locks the Settings port field read-only), then the saved `quotaBridge.port` override (`1` to `65535`), then ephemeral `0` (`source: "default"`). Invalid patch values return `invalid_port`; a port patch while the environment variable is set returns `port_env_locked`.
- If a configured nonzero port fails with `EADDRINUSE`, startup retries once on an ephemeral port and `/agy-status verbose` marks the bridge `(auto port fallback)`.
- While a global cooldown or per-identity ToS account-disabled block (held until credentials change or reload) is active, `GET /quota` returns HTTP `503` without spawning `agy usage`, and `/agy-quota` and `AgyRpc.quota` pause with the same block message.
- Repeated requests that hit the same cached quota snapshot return HTTP `200` without emitting a duplicate `quota_updated` RPC broadcast; fetch errors clear the dedupe marker so the next recovery broadcasts immediately.
- Token precedence: `OPENCODE_AGY_QUOTA_BRIDGE_TOKEN` from the environment (locks the UI token input read-only), then the saved `quotaBridge.token` override (minimum 32 characters), then an auto-generated ephemeral token. The reported source is `env`, `storage`, or `none`. Invalid environment or stored token/port values are ignored or sanitized; invalid `quotaBridge.token` or `quotaBridge.port` values imported from legacy `opencode.json(c)` plugin `options` emit a startup warning in `/agy-status`.
- Settings persistence: saved overrides in `ctx.storage` take precedence over built-in defaults. On first startup after upgrading, an existing `opencode.json(c)` plugin `options` block is imported once into storage, and the import is marked so later startups ignore the block.
- When the plugin auto-generates `OPENCODE_AGY_QUOTA_BRIDGE_TOKEN`, it writes the token to `process.env` so in-process `@slkiser/opencode-quota` can read it, strips that auto-generated variable from OpenCode shell tool invocations via `shell.hook("create.before")`, and clears it on shutdown. Save a `quotaBridge.token` in Antigravity Settings if you want to avoid placing the token in `process.env` for other in-process plugins.
- Standalone `opencode-quota` CLI commands running outside the OpenCode server process require `OPENCODE_AGY_QUOTA_BRIDGE_TOKEN` to be exported in that shell.
- Unpatched `@slkiser/opencode-quota` displays custom providers under `Custom providers (<label>)` by default.

### External quota integration (`@slkiser/opencode-quota`)

If you use `@slkiser/opencode-quota` alongside or in place of the built-in quota indicators:

1. Pin a fixed port (`47921`) under **Antigravity Settings → Quota bridge port**, or set `OPENCODE_AGY_QUOTA_BRIDGE_PORT=47921` in the OpenCode server environment.
2. Add a `providers.custom` entry in `opencode-quota/settings.jsonc`:

```jsonc
{
  "providers": {
    "custom": [
      {
        "id": "antigravity",
        "providerId": "agy-client",
        "label": "Antigravity",
        "mode": "remote-api",
        "format": "quota-v1",
        "url": "http://127.0.0.1:47921/quota",
        "apiKeyEnv": "OPENCODE_AGY_QUOTA_BRIDGE_TOKEN",
        "minIntervalMs": 60000
      }
    ]
  }
}
```

## Environment variables

| Variable | Description |
| --- | --- |
| `AGY_BIN` | Explicit path to the compiled `agy` executable (takes precedence over `PATH`). |
| `ANTIGRAVITY_ACP_AUTH_METHOD` | Fallback auth method override (the saved fallback sign-in setting takes precedence). |
| `OPENCODE_AGY_CLIENT_NODE_BIN` | Path to a Node.js `24+` or Bun `1.4+` executable for Code Mode workers. |
| `OPENCODE_AGY_QUOTA_BRIDGE_PORT` | Quota bridge port on localhost (`127.0.0.1`), from `1` to `65535`. Overrides the saved **Quota bridge port** setting and locks that field read-only. |
| `OPENCODE_AGY_QUOTA_BRIDGE_TOKEN` | Access token (HTTP Bearer) for the quota bridge. Overrides saved UI settings and locks the token input read-only. |
| `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `http_proxy`, `https_proxy`, `no_proxy`, `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS` | Forwarded to Code Mode workers when set. |

## Binary resolution and CLI versions

- **`agy` CLI version support**: `1.5.1+` is required for ACP, `1.5.22+` adds JSON quota output (`agy usage --json`), `1.5.31+` adds server effort defaults and eager built-in bridges, `1.6.0+` adds MCP tool annotations and default effort probing, `1.6.1+` avoids TTY/tmux probing in headless CLI commands (`agy usage`, `agy models`), `1.6.2+` fixes ACP ADC token refresh, ACP stream-close hangs, `agy acp` browser sign-in, `PreToolUse`-rewritten tool notifications, and stray Windows console windows for local MCP servers, `1.6.3+` improves unavailable-model, TLS certificate, and timeout error diagnostics and fixes `--sandbox` policy refresh races, `1.6.4+` fixes `agy acp` `ask_question` permission/elicitation prompts, canceled MCP load recovery, `logout` authenticate teardown, ADC project/location prechecks, `call_mcp_tool` `toolSummary` filtering, invalid MCP schema isolation, and batched orphan conversation cleanup, `1.6.5+` runs `agy usage`, `agy models`, and `agy agents` headlessly, fixes concurrent CLI MCP cache races, restores Gemini Developer API prior-turn thinking, falls back from `agy-node` to `node` for local MCP servers, and fixes silent sign-in and no-email quota refreshes, and `1.6.6+` auto-approves Windows symlink and junction workspaces in `agy acp` (including subagents) and removes float noise in `agy usage --json` remaining fractions.
- **`AGY_BIN` override**: `AGY_BIN` takes precedence over `PATH` lookup. Outer whitespace and one pair of surrounding quotes are stripped, and the resolved path must point to an executable file. When OpenCode runs as a background service with a minimal `PATH`, set it with `opencode service set env AGY_BIN /path/to/agy`.
- **Async resolution and caching**: Startup and runtime bridge paths resolve `agy` asynchronously via `fs.promises` with in-flight deduplication and a shared cache (30 s positive TTL, 5 s negative TTL).
- **Windows lookup**: `PATH` lookup searches `PATHEXT` extensions and prefers a compiled `.EXE` match in any `PATH` directory over `.cmd`, `.bat`, or `.ps1` wrapper scripts (shims). Fallback paths check `%LOCALAPPDATA%\agy\bin\agy.exe`, `%LOCALAPPDATA%\Programs\Antigravity\bin\agy.exe`, and `%USERPROFILE%\.local\bin\agy.exe`. If only a wrapper script exists, startup fails with an error directing you to install `agy.exe` or set `AGY_BIN`.
- **macOS and Linux lookup**: Searches `PATH` for executable `agy`, then checks `~/.local/bin/agy`, `~/bin/agy`, `$HOMEBREW_PREFIX/bin/agy`, `/opt/homebrew/bin/agy`, `/usr/local/bin/agy`, `/home/linuxbrew/.linuxbrew/bin/agy`, and `/usr/bin/agy`. Code Mode runtime discovery also checks `~/.bun/bin/bun`, `~/.local/bin/node`, `/opt/homebrew/bin/node`, `/usr/local/bin/node`, and `/usr/bin/node` on POSIX, and `%ProgramFiles%\nodejs\node.exe`, `%LOCALAPPDATA%\Programs\nodejs\node.exe`, and `%USERPROFILE%\.bun\bin\bun.exe` on Windows when an older Node.js appears earlier on `PATH`.
