# Changelog

## Unreleased

## 0.7.1 - 2026-12-12

### Highlights

- **Deduplicated Subagent Batch Results**: Prevents suppressed `subagent_batch_waiting` turns from re-buffering or duplicating earlier `<background-result>` blocks when OpenCode omits empty assistant messages, and matches trailing batch-flush markers reliably. ([`c4acf3f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c4acf3f))

### Subagents

#### Bug fixes

- Deduplicated capped `<background-result>` entries when buffering during `subagent_batch_waiting` turns, omitted buffered blocks already present in `promptBlocks` on flush, and matched `[opencode-agy-client:batch-flush]` against the last trailing user message (`isBatchFlushMarkerPrompt`). ([`c4acf3f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c4acf3f))

## 0.7.0 - 2026-12-12

### Highlights

- **OpenCode Desktop GUI Entrypoint**: Adds the optional `./gui-experimental` entrypoint (`src/gui-experimental.cjs`) with Desktop command-palette actions, scrollable status and quota dialogs, and a `ComposerPill` quota and alert control. ([`786e41b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/786e41b), [`89eedf1`](https://github.com/bukanpeneliti/opencode-agy-client/commit/89eedf1))
- **TUI Sidebar Panel and Pushed RPC State**: Adds the `sidebar.content` quota and alert panel (`tui.sidebar`), active alert badges, and pushed `quota_updated` and `state_changed` `AgyRpc` events over reconnect-safe listeners. ([`ba54663`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ba54663), [`582afe5`](https://github.com/bukanpeneliti/opencode-agy-client/commit/582afe5), [`89eedf1`](https://github.com/bukanpeneliti/opencode-agy-client/commit/89eedf1))
- **Scoped Permission Save Patterns**: Passes scoped `save` patterns to `permission.assert` for `websearch`, Code Mode, skills, and clean workspace-contained single shell commands while omitting `save` on warnings, worktrees, sensitive paths, and unsafe shell forms. ([`450571d`](https://github.com/bukanpeneliti/opencode-agy-client/commit/450571d), [`5a1ed9a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/5a1ed9a))
- **Quota Reset Parsing and ToS Latch**: Classifies 429 and quota errors, extends bucket cooldowns to parsed reset durations (up to 24 hours), holds per-identity ToS disable latches until credentials change, and pauses quota polling during global blocks. ([`3c9727e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/3c9727e), [`3d2a53b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/3d2a53b))
- **OpenCode v2.5.1 Bridge and Session Parity**: Adds synchronous session fork hooking, interrupted-turn checkpoints, serialized connect/empty-catalog probes, real-time subagent agent-drift aborts, manual `autoinvoke: false` skill loading, and worktree refresh handling. ([`c3c6b73`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c3c6b73), [`434e3a7`](https://github.com/bukanpeneliti/opencode-agy-client/commit/434e3a7), [`bea78fa`](https://github.com/bukanpeneliti/opencode-agy-client/commit/bea78fa), [`dbd7939`](https://github.com/bukanpeneliti/opencode-agy-client/commit/dbd7939))

### Upgrade notes

- **OpenCode Desktop GUI entrypoint is opt-out via `gui` options.** `./gui-experimental` (`src/gui-experimental.cjs`) inherits plugin ID `opencode-agy-client` from the server plugin; configure `gui.enabled`, `gui.commands`, or `gui.quotaPill` in plugin options to customize or disable Desktop UI elements. ([`786e41b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/786e41b), [`89eedf1`](https://github.com/bukanpeneliti/opencode-agy-client/commit/89eedf1))
- **TUI sidebar panel can be disabled independently.** Set `"tui": { "sidebar": false }` in plugin options to hide the new `sidebar.content` quota and alert panel while keeping the footer badge and palette commands. ([`ba54663`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ba54663))

### Provider

#### Improvements

- Added the optional `./gui-experimental` OpenCode Desktop entrypoint (`src/gui.ts` bundled to `src/gui-experimental.cjs`) with command-palette actions, scrollable `Markdown`/`Code` dialogs, `ComposerPill` quota and alert rows, and reconnect-aware `AgyRpc` listeners. ([`786e41b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/786e41b), [`89eedf1`](https://github.com/bukanpeneliti/opencode-agy-client/commit/89eedf1), [`fc95764`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fc95764))
- Added the `./tui` `sidebar.content` quota and alert panel (`tui.sidebar`), active alert badges, monotonic fetch sequence guarding, and `server.connected` reconnect refreshes, and expanded `AgyRpc` with pushed `quota_updated` snapshots, `state_changed` (`AgyBlockState`) events, `markdown`/`block` status fields, and structured `quota_failed` errors. ([`ba54663`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ba54663), [`582afe5`](https://github.com/bukanpeneliti/opencode-agy-client/commit/582afe5), [`8cc57f9`](https://github.com/bukanpeneliti/opencode-agy-client/commit/8cc57f9), [`89eedf1`](https://github.com/bukanpeneliti/opencode-agy-client/commit/89eedf1))
- Passed scoped `save` patterns to `permission.assert` for `websearch` (`["*"]`), `antigravity.opencode_execute` (`[cwd]`), `skill` (`[skillId]`/`["list"]`), and clean workspace-contained single ACP shell commands, omitting `save` on `agy.security.warning`, worktree tools, external/sensitive paths, and compound, redirected, or variable-expanded shell commands. ([`450571d`](https://github.com/bukanpeneliti/opencode-agy-client/commit/450571d), [`5a1ed9a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/5a1ed9a))
- Classified 429 and quota errors with parsed reset durations (extending bucket cooldowns up to 24 hours), held per-identity ToS disable latches until credentials switch or reload, and paused quota polling across TUI, Desktop GUI, and the HTTP quota bridge during global blocks. ([`3c9727e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/3c9727e), [`3d2a53b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/3d2a53b))
- Hooked synchronous session forks for ACP state inheritance, persisted interrupted-turn history checkpoint markers, added serialized connect and empty-catalog health/model probes, enriched model catalog metadata with `time.released`, variant `settings.effort`, `cache.warming: false`, `limit.output: 0`, and Google Vertex `@default` reference pricing, and cached `/agy-quota` via the shared quota fetcher. ([`c3c6b73`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c3c6b73), [`434e3a7`](https://github.com/bukanpeneliti/opencode-agy-client/commit/434e3a7), [`bea78fa`](https://github.com/bukanpeneliti/opencode-agy-client/commit/bea78fa), [`645e49c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/645e49c), [`5b734cc`](https://github.com/bukanpeneliti/opencode-agy-client/commit/5b734cc), [`240cfe0`](https://github.com/bukanpeneliti/opencode-agy-client/commit/240cfe0), [`97dc3e8`](https://github.com/bukanpeneliti/opencode-agy-client/commit/97dc3e8))
- Hidden `autoinvoke: false` skills from skill instructions and `list` while allowing explicit `load({ id })` behind `permission.assert({ action: "skill" })`, and refreshed recorded worktrees with clear `forceRequired` error handling in `opencode-worktree`. ([`dbd7939`](https://github.com/bukanpeneliti/opencode-agy-client/commit/dbd7939), [`fc95764`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fc95764))

#### Bug fixes

- Omitted `settings.compaction` on `aisdk:*` models to prevent OpenCode compaction validation errors, aligned ACP stop reasons and `<conversation>` title fallbacks, and emitted typed non-retryable `APICallError` failures (`isRetryable: false`). ([`869d294`](https://github.com/bukanpeneliti/opencode-agy-client/commit/869d294), [`4d81948`](https://github.com/bukanpeneliti/opencode-agy-client/commit/4d81948))
- Rechecked `startLock` after async manual skill probes, deduplicated native rules in ACP instructions, scoped `AgyRpc` by session location, and sized scrollable TUI status dialogs cleanly. ([`594ebd1`](https://github.com/bukanpeneliti/opencode-agy-client/commit/594ebd1), [`3922cc0`](https://github.com/bukanpeneliti/opencode-agy-client/commit/3922cc0), [`33cd866`](https://github.com/bukanpeneliti/opencode-agy-client/commit/33cd866))
- Removed unused dead code and internal exports, simplified duplicated fork, model-selection, quota, and bridge helpers, and updated documentation to match current OpenCode v2.5.1 behavior and personal-login enforcement guidance. ([`0160ad6`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0160ad6), [`9932432`](https://github.com/bukanpeneliti/opencode-agy-client/commit/9932432), [`4bd27fc`](https://github.com/bukanpeneliti/opencode-agy-client/commit/4bd27fc), [`d9caa59`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d9caa59), [`6cea698`](https://github.com/bukanpeneliti/opencode-agy-client/commit/6cea698), [`17bc611`](https://github.com/bukanpeneliti/opencode-agy-client/commit/17bc611))

### Code Mode

#### Bug fixes

- Hardened Code Mode `LocalConfig` MCP options (`codemode: false` exclusion, clamped timeouts, realpath/sensitive-path `cwd` checks), disposed one-shot `ctx.websearch.transform` probes immediately in `finally` with re-probing on `websearch.updated` and `config.updated`, and disposed the persistent `ctx.mcp.transform` on unload. ([`e52c267`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e52c267), [`fc95764`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fc95764))

### Subagents

#### Improvements

- Aligned subagent eligibility with `mode: "subagent"` and `"all"` and aborted child runs on real-time `session.agent.selected` agent drift (`AGENT_DRIFT`). ([`dbd7939`](https://github.com/bukanpeneliti/opencode-agy-client/commit/dbd7939))

### Commands

#### Improvements

- Added `/agy-status verbose` and aligned `/agy-status` output structure across chat, TUI, Desktop GUI, and `AgyRpc`. ([`1b26fde`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1b26fde), [`89eedf1`](https://github.com/bukanpeneliti/opencode-agy-client/commit/89eedf1))

## 0.6.1 - 2026-12-11

### Highlights

- **Renamed `/agy-reset` to `/agy-refresh`**: Replaces `/agy-reset` and the `Antigravity: Reset ACP session` palette entry with `/agy-refresh` and `Antigravity: Refresh ACP session` to clarify that OpenCode chat history stays intact with a 64 KB turn handoff. ([`a16a1a8`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a16a1a8))
- **Actionable Unknown Model Key Hint**: Appends a `/agy-refresh` recovery hint when `agy acp` streams a first-chunk `failed to construct executor: unknown model key` warning, without triggering the 60-second rate-limit cooldown. ([`a16a1a8`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a16a1a8))
- **Streamlined README and Web Demo Assets**: Trims `README.md` to setup, commands, and options for plugin users, moves developer RPC and session internals to `docs/advanced.md`, and embeds OpenCode Web visuals. ([`badc204`](https://github.com/bukanpeneliti/opencode-agy-client/commit/badc204))

### Upgrade notes

- **`/agy-reset` is now `/agy-refresh`.** Use `/agy-refresh` in chat or `Antigravity: Refresh ACP session` (`agy-client.refresh`) in the TUI command palette. The programmatic `AgyRpc` `reset` method and `session_reset` event are unchanged. ([`a16a1a8`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a16a1a8))

### Commands

#### Improvements

- Replaced `/agy-reset` with `/agy-refresh` and renamed the optional `./tui` palette command to `Antigravity: Refresh ACP session` (`agy-client.refresh`), updating confirmation and toast messages to state that OpenCode chat history stays intact with an automatic handoff of recent turns up to 64 KB. ([`a16a1a8`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a16a1a8))

### Provider

#### Improvements

- Appended an actionable `/agy-refresh` recovery hint when `agy acp` emits a first-chunk `⚠ failed to construct executor: unknown model key` warning, leaving the 60-second rate-limit cooldown circuit breaker unaffected. ([`a16a1a8`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a16a1a8))
- Streamlined `README.md` for plugin users, moved Plugin RPC, TUI internals, auth environment filtering, session mechanics, and quota bridge reference material into `docs/advanced.md`, and added OpenCode Web demo assets under `docs/assets/`. ([`badc204`](https://github.com/bukanpeneliti/opencode-agy-client/commit/badc204))

## 0.6.0 - 2026-12-11

### Highlights

- **OpenCode Skill MCP Bridge**: Attaches a read-only `opencode-skill` loopback MCP server (`load`, `list`) backed by `ctx.skill.list()`, prefers OpenCode skills over native copies, lists bounded `<skill_files>`, and maps permissions to `skill`. ([`f428ac8`](https://github.com/bukanpeneliti/opencode-agy-client/commit/f428ac8), [`7c73299`](https://github.com/bukanpeneliti/opencode-agy-client/commit/7c73299), [`b77400c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/b77400c), [`37a4898`](https://github.com/bukanpeneliti/opencode-agy-client/commit/37a4898))
- **OpenCode Worktree MCP Bridge**: Adds the `opencode-worktree` loopback MCP server (`worktree_list`, `worktree_create`, `worktree_remove`, `session_move`) with recorded-worktree and `edit` permission gates plus queued session moves. ([`bb9d73e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/bb9d73e), [`5e4471c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/5e4471c))
- **Automatic OpenCode Subagents**: Enables `opencode-subagent` automatically whenever eligible non-`agy-client` subagents exist and mirrors OpenCode v2 model resolution (`override`, agent model, non-`agy` default), removing `options.subagents`. ([`7c73299`](https://github.com/bukanpeneliti/opencode-agy-client/commit/7c73299), [`36bf990`](https://github.com/bukanpeneliti/opencode-agy-client/commit/36bf990))
- **Markdown Webfetch and OpenCode Code Mode Tools**: Defaults Code Mode `webfetch` to Markdown output and adds read-only `tools.opencode.models`, `tools.opencode.worktree_list`, and gated `tools.opencode.websearch` with `websearch` permission checks. ([`7c73299`](https://github.com/bukanpeneliti/opencode-agy-client/commit/7c73299), [`6d157bc`](https://github.com/bukanpeneliti/opencode-agy-client/commit/6d157bc))
- **Windows CWD Locks, Reloads, and Lifecycle Hardening**: Spawns ACP, Code Mode, and quota child processes in `os.tmpdir()` to prevent Windows workspace folder locks, stops MCP `_<8-hex>` suffix collisions across reloads, and closes concurrent prompt and disposal races. ([`0eeef1d`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0eeef1d), [`535a1d7`](https://github.com/bukanpeneliti/opencode-agy-client/commit/535a1d7), [`a6fc12d`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a6fc12d))

### Upgrade notes

- **Legacy `options.subagents` config block removed.** OpenCode subagents now enable automatically whenever eligible non-`agy-client` subagents exist, resolving models in OpenCode v2 order (`override` > `agent.model` > OpenCode non-`agy-client` default). Remove any legacy `subagents` block from your `opencode-agy-client` plugin options. ([`7c73299`](https://github.com/bukanpeneliti/opencode-agy-client/commit/7c73299))
- **Code Mode `webfetch` now defaults to Markdown.** HTML pages convert to Markdown by default (with `text/markdown` content negotiation). Pass `format: "text"`, `"raw"`, or `"json"` in `tools.webfetch` when you need the previous plain-text or raw response shape. ([`6d157bc`](https://github.com/bukanpeneliti/opencode-agy-client/commit/6d157bc))
- **Disable the new skill or worktree bridges if needed.** Both `opencode-skill` and `opencode-worktree` attach automatically when OpenCode exposes the required APIs; set `"skills": false` or `"worktrees": false` in your plugin options to opt out. ([`7c73299`](https://github.com/bukanpeneliti/opencode-agy-client/commit/7c73299), [`bb9d73e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/bb9d73e))

### Provider

#### Improvements

- Added the read-only `opencode-skill` loopback HTTP MCP server (`load`, `list`) backed by `ctx.skill.list()`, compact OpenCode-preferred skill instructions, workspace native skill root prioritization, mid-session system skill delta parsing, bounded `<skill_files>` companion-file listings (capped at 30 entries), per-session `skills` status in `/agy-status`, and the `"skills": false` opt-out. ([`f428ac8`](https://github.com/bukanpeneliti/opencode-agy-client/commit/f428ac8), [`7c73299`](https://github.com/bukanpeneliti/opencode-agy-client/commit/7c73299), [`b77400c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/b77400c), [`37a4898`](https://github.com/bukanpeneliti/opencode-agy-client/commit/37a4898))
- Added the `opencode-worktree` loopback HTTP MCP server (`worktree_list`, `worktree_create`, `worktree_remove`, `session_move`) with recorded-worktree and `edit` permission gates on removal, queued session-scoped `session_move`, permission mappings, `session.moved` cleanup, and the `"worktrees": false` opt-out. ([`bb9d73e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/bb9d73e))
- Injected a one-line `core/date` rollover notice across multi-day ACP sessions. ([`d4653d4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d4653d4))
- Unwrapped ACP lazy `call_mcp_tool` invocations for tool cards, native display titles (`skill`, `skill list`, `subagent`, and `opencode-worktree` tools), and permission checks. ([`b77400c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/b77400c), [`bb9d73e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/bb9d73e))

#### Bug fixes

- Spawned `agy acp --stdio`, `agy usage`, CLI form helpers, Code Mode workers, and proxied stdio MCP servers in `os.tmpdir()` while passing workspace `cwd` over ACP and env vars to prevent Windows workspace directory locks, and added transient Windows lock retries to `scripts/sync-live.mjs`. ([`0eeef1d`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0eeef1d), [`535a1d7`](https://github.com/bukanpeneliti/opencode-agy-client/commit/535a1d7))
- Stopped reusing warm `agy acp` processes across plugin reloads when plugin-hosted loopback MCP servers rotate or forwarded MCP configs change, and stripped `_<8-hex>` disambiguation suffixes from plugin MCP tool and permission matchers. ([`a6fc12d`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a6fc12d))
- Scoped interrupted-turn reload recovery per location with legacy-key fallback, waited for session settle before queued synthetic resume with retries and startup warnings, preserved undelivered entries across rapid reloads, and resolved agent-inherited providers. ([`5e4471c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/5e4471c))
- Validated `worktree_create` `from` as an existing non-sensitive directory and clarified `directory` as an optional parent override, `name` as the leaf folder, and `branch` as an existing starting ref. ([`5e4471c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/5e4471c))
- Closed concurrent prompt, persisted cooldown loading, `startLock`, idle-retirement, disposal, and handover races across `AgySessionBridge`, `AcpProcess`, `LoopbackMcpHttpServer`, `SkillBridgeHost`, and `startAgyQuotaBridge`. ([`1af6e97`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1af6e97), [`bf2832c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/bf2832c), [`535a1d7`](https://github.com/bukanpeneliti/opencode-agy-client/commit/535a1d7))
- Ignored malformed non-object JSON lines and null request IDs in `AcpProcess.handleLine`, validated permission and update payloads, and wrapped reverse-request callbacks to prevent uncaught stream errors. ([`ec12774`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ec12774))
- Returned a `null` path from `resolveAgyBinaryDiagnostic` when `agy` is absent so missing-CLI status and health checks report accurately. ([`36bf990`](https://github.com/bukanpeneliti/opencode-agy-client/commit/36bf990))
- Removed unused parameters, write-only session and TUI fields, and stale `session-bridge.ts` re-exports, and synced `README.md`, `AGENTS.md`, and `RELEASING.md` with current bridges, permissions, and release steps. ([`56bfcb1`](https://github.com/bukanpeneliti/opencode-agy-client/commit/56bfcb1), [`4d10ef0`](https://github.com/bukanpeneliti/opencode-agy-client/commit/4d10ef0))

### Code Mode

#### Improvements

- Served read-only `tools.opencode.models` and `tools.opencode.worktree_list` host-side, added `namespace` and `limit` filters to `search`, and reserved `opencode`, `opencode-skill`, and `opencode-worktree` in `RESERVED_MCP_NAMES`. ([`7c73299`](https://github.com/bukanpeneliti/opencode-agy-client/commit/7c73299), [`b77400c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/b77400c), [`bb9d73e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/bb9d73e))
- Added HTML-to-Markdown conversion (`htmlToMarkdown`) as the default `tools.webfetch` format alongside `text`, `raw`, and `json`, and exposed gated `tools.opencode.websearch` when OpenCode websearch is enabled with a provider, enforcing `websearch` permissions plus secret scrubbing and snippet capping. ([`6d157bc`](https://github.com/bukanpeneliti/opencode-agy-client/commit/6d157bc))
- Injected the Code Mode prompt rule into ACP sessions, cached the resolved Node or Bun worker binary path, and marked truncated tool outputs. ([`d5f1f54`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d5f1f54))

#### Bug fixes

- Rejected over-long IPv6 `::` addresses in `isPrivateIpv6` before zero-padding allocation to prevent `RangeError`. ([`1af6e97`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1af6e97))
- Wrapped `scrubSecrets` in an arrow callback when mapping `tools.grep` context lines so array indices are no longer passed as the `secrets` iterable. ([`308443b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/308443b))
- Hardened `CodeModeHost` worker slot draining, revoked-session waiters, disposal tracking, and proxied stdio MCP cleanup. ([`535a1d7`](https://github.com/bukanpeneliti/opencode-agy-client/commit/535a1d7))

### Subagents

#### Improvements

- Enabled `opencode-subagent` automatically whenever eligible non-`agy-client` subagents exist, mirrored OpenCode v2 model resolution (`override` > `agent.model` > OpenCode non-`agy-client` default), kept model-less built-in subagents callable with an explicit `model` override, and removed the legacy `options.subagents` plugin option. ([`7c73299`](https://github.com/bukanpeneliti/opencode-agy-client/commit/7c73299))
- Blocked `opencode-worktree` tools and namespaces (including `_<8-hex>` suffixed forms) from OpenCode subagent child sessions. ([`bb9d73e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/bb9d73e), [`a6fc12d`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a6fc12d))

#### Bug fixes

- Failed closed in `SubagentBroker.discoverAgentCatalog` when `ctx.agent.list()` is unavailable or throws, removing the synthetic `explore`/`general` fallback so primary-agent deny policies stay enforced. ([`36bf990`](https://github.com/bukanpeneliti/opencode-agy-client/commit/36bf990))
- Guarded concurrent child continuations and disposal races, attached rejection handlers on early-aborted `waitWithAbort` calls, checked abort state before approval and child prompt dispatch, scoped interrupted-run recovery per workspace with queued synthetic delivery, and fixed the duplicated word in the Orchestrator error message. ([`417eb31`](https://github.com/bukanpeneliti/opencode-agy-client/commit/417eb31), [`535a1d7`](https://github.com/bukanpeneliti/opencode-agy-client/commit/535a1d7), [`5e4471c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/5e4471c), [`880650a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/880650a), [`56bfcb1`](https://github.com/bukanpeneliti/opencode-agy-client/commit/56bfcb1))

## 0.5.0 - 2026-12-10

### Highlights

- **Optional TUI Commands and Quota Badge**: Adds the optional `./tui` entrypoint with command-palette commands for status, quota, and reset, plus an auto-hiding clickable 5-cell footer quota badge on `agy-client/*` models. ([`7f8bb09`](https://github.com/bukanpeneliti/opencode-agy-client/commit/7f8bb09), [`0a155dc`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0a155dc), [`c7fc9c4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c7fc9c4))
- **Plugin RPC for Status, Quota, and Reset**: Exports `AgyRpc` from `./rpc` with `status`, `quota`, and `reset` methods plus `quota_updated` and `session_reset` events, so hosts and other plugins read bridge state through a typed contract. ([`2f3c893`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2f3c893), [`75eea56`](https://github.com/bukanpeneliti/opencode-agy-client/commit/75eea56))
- **OpenCode Session Instructions Reach ACP**: Forwards non-core OpenCode session instructions into ACP sessions, tracks the injected text by SHA-256 hash across resume and fork, and caps the payload at 32,000 characters. ([`2e3ac8b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2e3ac8b))
- **Persisted History Checkpoints and Reload Handover**: Stores hashed history checkpoints per session to detect edits, reverts, and cross-model turns, adds lazy fork lineage headers, and keeps idle ACP processes across a 10-second plugin reload window. ([`30b52bf`](https://github.com/bukanpeneliti/opencode-agy-client/commit/30b52bf), [`de2e5f7`](https://github.com/bukanpeneliti/opencode-agy-client/commit/de2e5f7), [`793d42f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/793d42f), [`60ed2bd`](https://github.com/bukanpeneliti/opencode-agy-client/commit/60ed2bd), [`75eea56`](https://github.com/bukanpeneliti/opencode-agy-client/commit/75eea56))
- **Structured Code Mode Diagnostics**: Code Mode failures now return a diagnostic `kind`, script `location`, `suggestions`, and pre-failure console logs, and unknown MCP tools list the available read-only names. ([`1e2d43c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1e2d43c))

### Upgrade notes

- **The TUI surface is a separate optional entrypoint.** `./tui` (`opencode-agy-client.tui`) needs the optional peer dependencies `@opentui/core` `>=0.8.0`, `@opentui/solid` `>=0.8.0`, and `solid-js` `>=1.9.0`. Set `tui: false` to disable it, or use `tui: { enabled, commands, quotaIndicator }` to configure it. `quotaIndicator: "auto"` hides the badge when `opencode-quota` or `@slkiser/opencode-quota` is active. ([`7f8bb09`](https://github.com/bukanpeneliti/opencode-agy-client/commit/7f8bb09))

### Provider

#### Improvements

- Adopted `Plugin.define` from `@opencode/plugin` and AI SDK v3 `LanguageModelV3` types, with `@opencode/plugin` `^2.5.1` and `@ai-sdk/provider` `^3.0.19` as dev dependencies. ([`881c251`](https://github.com/bukanpeneliti/opencode-agy-client/commit/881c251))
- Scoped the `agy-client` catalog with `sourceConnection`, resolved auth before the provider transform, and reloaded the catalog automatically when credentials switch. ([`7aab632`](https://github.com/bukanpeneliti/opencode-agy-client/commit/7aab632))
- Looked up reference cost from OpenCode's `google` catalog for `gemini-api-key` connections, kept empty cost (`[]`) for OAuth, subscription, and ADC connections, and inferred model family metadata. ([`9980ea4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/9980ea4))
- Added help URLs to `needs_auth` connection status messages for missing `agy` and sign-in issues (`https://antigravity.google/docs/faq`), Terms of Service notices (`https://antigravity.google/terms`), and missing Gemini API keys (`https://aistudio.google.com/apikey`). ([`4e0d48a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/4e0d48a))
- Forwarded non-core OpenCode session instructions into ACP sessions, excluded OpenCode-tool-only `core/*` entries, capped the text at 32,000 characters, tracked the SHA-256 hash across resume and fork, and sent a cleared notice when the instructions are removed. ([`2e3ac8b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2e3ac8b))
- Persisted hashed history checkpoints per session in `ctx.storage` so `AgySessionBridge` detects reverts and history edits across reloads and restarts, slices exact unseen turns for delta catch-up, treats unmatched tool calls as changed history, and adds a lazy `x-opencode-fork-session-id` lineage header for cold fork parents. ([`30b52bf`](https://github.com/bukanpeneliti/opencode-agy-client/commit/30b52bf), [`de2e5f7`](https://github.com/bukanpeneliti/opencode-agy-client/commit/de2e5f7))
- Added a 10-second module-level ACP reload handover that lets the next bridge adopt idle processes, guarded warm adoption with `authIdentity`, deduplicated the quota RPC to one `agy usage --json` call through `formatAgyQuotaBuckets`, and added a `tsc --noEmit` gate to `scripts/release-check.mjs`. ([`793d42f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/793d42f), [`75eea56`](https://github.com/bukanpeneliti/opencode-agy-client/commit/75eea56))
- Retired child ACP processes on OpenCode's `experimental.idle` event once no background work remains, keeping the stored ACP session ID so later turns resume. ([`1dd3fef`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1dd3fef))
- Resolved agent prompts through `ctx.agent.get` directly and removed the 30-second `primaryAgentSystemCache`, so agent prompt edits apply on the next turn. ([`720dea4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/720dea4))

#### Bug fixes

- Kept retired discovered models in the catalog with `deprecated` status, merged catalog and context-limit writes with `ctx.storage` before saving, and reported deprecated counts in status output. ([`39cf6e5`](https://github.com/bukanpeneliti/opencode-agy-client/commit/39cf6e5))
- Serialized session forks through `pendingForks`, guarded live forked sessions from overwrite, and copied parent agent state on lazy cold-parent forks. ([`60ed2bd`](https://github.com/bukanpeneliti/opencode-agy-client/commit/60ed2bd))
- Synced `--working-tree` `src` files in place in `scripts/sync-live.mjs`, skipping unchanged files and removing stale entries so Windows file watchers stay attached. ([`8785d22`](https://github.com/bukanpeneliti/opencode-agy-client/commit/8785d22))

### Code Mode

#### Improvements

- Added structured `psychoscript` diagnostics with `CodeModeDiagnostic`, `CodeModeDiagnosticError`, `Host.namespace`, and `Host.fail`, returning a normalized `kind`, source `location`, pre-failure `logs` with `logsTruncated`, and edit-distance read-only tool suggestions. ([`1e2d43c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1e2d43c))

### Commands

#### Improvements

- Added the `AgyRpc` `./rpc` contract with `status`, `quota`, and `reset` methods plus `quota_updated` and `session_reset` events, and deduplicated quota collection to one `agy usage --json` call through `formatAgyQuotaBuckets`. ([`2f3c893`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2f3c893), [`75eea56`](https://github.com/bukanpeneliti/opencode-agy-client/commit/75eea56))
- Added the optional `./tui` plugin with command-palette commands (`Antigravity: Show status`, `Antigravity: Show quota`, and `Antigravity: Reset ACP session`) that render `AgyRpc` output in dialogs and toasts, plus a `prompt.footer` quota badge with a 5-cell Theme Semantic progress bar, rounded percentage, compact reset countdown, active-model quota group matching, right alignment, and click-to-open quota dialog; `quotaIndicator: "auto"` hides it when an `opencode-quota` plugin is active. ([`7f8bb09`](https://github.com/bukanpeneliti/opencode-agy-client/commit/7f8bb09), [`c7fc9c4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c7fc9c4))

#### Bug fixes

- Rendered the `prompt.footer` badge reactively through `@opentui/solid` runtime primitives (`createComponent`/`Show` with a lazy `when` getter) so it works without a Babel Solid build step, refreshed quota when the active model switches to `agy-client/*` through a `createRoot` effect, dropped duplicate `slash` command entries now that the server plugin owns `/agy-status`, `/agy-quota`, and `/agy-reset`, formatted the quota dialog as aligned plain text with label, 10-cell progress bar, percentage, and compact reset countdown columns, and read server-configured `tui` options (`false`, `commands`, `quotaIndicator`) from `AgyRpc.status` in `src/tui.tsx` when OpenCode does not forward `opencode.jsonc` options into `context.options`. ([`0a155dc`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0a155dc))
- Spread the full `input.prompt` payload into forwarded workflow commands and forwarded `delivery` (`queue` or `steer`) on the prompt and synthetic fallback paths, so forwarded commands keep attachments and delivery mode. ([`9d1b054`](https://github.com/bukanpeneliti/opencode-agy-client/commit/9d1b054))

## 0.4.0 - 2026-12-09

### Highlights

- **Psychoscript Code Mode Engine**: Replaced `node:vm` with `psychoscript` (`^0.16.0`) inside the isolated single-use worker while keeping Code Mode enabled by default. ([`fd3f7a4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fd3f7a4))
- **Hardened Code Mode Paths, SSRF, and MCP Filters**: Blocked Windows ADS paths, `.git` reads, and extra credential files, expanded `webfetch` IPv6 checks, and enforced read-only MCP tool filtering. ([`fd3f7a4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fd3f7a4), [`696c0f5`](https://github.com/bukanpeneliti/opencode-agy-client/commit/696c0f5), [`e0246c6`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e0246c6), [`fe37e00`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fe37e00))
- **Expanded Secret Redaction and Loopback Hardening**: Added secret patterns across tool outputs, ACP errors, permission metadata, and history rewrites, enforced explicit loopback `Host` headers, and cleared generated quota tokens on shutdown. ([`fd3f7a4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fd3f7a4))

### Upgrade notes

- **Node.js 24+ or Bun 1.4+ is now required for Code Mode workers.** `package.json` updates `engines.node` to `>=24` for the new `psychoscript` runtime dependency. Upgrade Node.js to 24+ (or use Bun 1.4+) before updating, or set `"codeMode": false` in your plugin options to disable Code Mode. ([`fd3f7a4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fd3f7a4))
- **Code Mode scripts now run in `psychoscript`.** Scripts run inside `psychoscript`'s confined JavaScript interpreter in the isolated worker. Set `"codeMode": false` in your plugin options if you want to disable Code Mode. ([`fd3f7a4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fd3f7a4))

### Code Mode

#### Improvements

- Replaced the `node:vm` script runner with `psychoscript` (`^0.16.0`) inside the isolated single-use worker, keeping Code Mode enabled by default, updating `engines.node` to `>=24`, and aligning `README.md` with default-on Code Mode. ([`fd3f7a4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fd3f7a4))

#### Bug fixes

- Blocked Windows NTFS alternate data stream (`::$DATA`) paths, trailing dots and spaces, `.git` reads in Code Mode, and additional credential files (`auth.json`, `.htpasswd`, `.pgpass`, `.my.cnf`, `*.tfvars`, `terraform.tfstate*`, `*.ppk`, `*.p8`, `/proc/*/environ`), kept non-path colon tokens working in subagent shell checks, and scrubbed full file contents before line slicing in `tools.read`. ([`fd3f7a4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fd3f7a4), [`fe37e00`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fe37e00))
- Hardened `webfetch` SSRF validation by blocking additional reserved IPv6 prefixes and stripping trailing hostname dots across redirect hops. ([`fd3f7a4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fd3f7a4), [`e0246c6`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e0246c6))
- Updated `isReadOnlyMcpTool` to honor `annotations.readOnlyHint` with camelCase word-boundary mutating checks for unannotated tools, blocked `firecrawl_scrape` `profile` arguments, enforced workspace containment and token rotation on `cwd` changes in `CodeModeHost`, bounded worker NDJSON stdout parsing, validated `http:`/`https:` URLs for forwarded remote MCP servers, and scrubbed secret-named upstream stdio MCP `env` values from errors and results. ([`fd3f7a4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fd3f7a4), [`696c0f5`](https://github.com/bukanpeneliti/opencode-agy-client/commit/696c0f5), [`e0246c6`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e0246c6))

### Provider

#### Bug fixes

- Wrapped loopback HTTP request handlers in top-level error handling, required explicit loopback `Host` headers, and capped `AcpProcess` partial `stderr` buffering at 64 KiB. ([`fd3f7a4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fd3f7a4))
- Expanded `scrubSecrets` patterns (bounded PEM matching, URL userinfo credentials, `Cookie`/`Set-Cookie`/`Proxy-Authorization`, Stripe, npm, Hugging Face, and GitLab tokens) and applied scrubbing across small object tool results, ACP JSON-RPC errors, permission metadata, startup warnings, and non-ACP history rewrites. ([`fd3f7a4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fd3f7a4))
- Anchored `isCodeModeToolName`, resolved `%SystemRoot%\System32\taskkill.exe` explicitly on Windows, pinned GitHub Actions SHAs and `npm@12.2.3` in `.github/workflows/release.yml`, and updated `scripts/sync-live.mjs` to install `package.json` dependencies automatically in the live worktree. ([`fd3f7a4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fd3f7a4))

### Commands

#### Bug fixes

- Cleared plugin-generated `OPENCODE_AGY_QUOTA_BRIDGE_TOKEN` values from `process.env` on quota bridge shutdown and startup failure, and added top-level HTTP error handling on the quota bridge server. ([`fd3f7a4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fd3f7a4))

## 0.3.0 - 2026-12-09

### Highlights

- **OpenCode Connect Provider Integration**: Connect `Antigravity Client (ACP)` through `/connect` or `opencode auth login agy-client` to choose between personal Google login, Enterprise/Workspace login, a Gemini API key stored by OpenCode, or Vertex AI ADC, with live `needs_auth` status reporting. ([`770e09b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/770e09b))
- **Provider Renamed to `agy-client`**: The provider slug is now `agy-client`, while the plugin ID stays `opencode-agy-client`. Select an `agy-client/*` model after upgrading and update config references to the old slug. ([`42e2e04`](https://github.com/bukanpeneliti/opencode-agy-client/commit/42e2e04), [`cef3ef2`](https://github.com/bukanpeneliti/opencode-agy-client/commit/cef3ef2))
- **Antigravity Models as OpenCode Subagents**: You can now configure `agy-client/*` models as OpenCode subagents so a non-Antigravity primary agent can delegate turns to them with their subagent instructions intact. ([`42e2e04`](https://github.com/bukanpeneliti/opencode-agy-client/commit/42e2e04))
- **Inline Step Checklists and Tool Heartbeats**: Antigravity `update_steps` calls and ACP plan updates now render as inline `steps` cards, and native tools running past 60 seconds emit periodic elapsed-time heartbeats. ([`d606a87`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d606a87), [`8388cba`](https://github.com/bukanpeneliti/opencode-agy-client/commit/8388cba))
- **Inline Q&A Rendering and Protected Session Titles**: Antigravity `ask_question` prompts now capture answered labels in the `ask question` tool result with Q&A rendered inline, and explicit or renamed session titles stay intact. ([`389db0a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/389db0a))

### Upgrade notes

- **`agy-client` now uses OpenCode v2's standard `activation: "auto"` flow.** Existing pre-0.3.0 installations with cached catalog state or an explicit external `authMethod` migrate automatically on first startup to an OpenCode external connection; brand-new installs run `/connect` (or `opencode auth login agy-client`) once to connect **Antigravity Client (ACP)** before selecting an `agy-client/*` model. ([`770e09b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/770e09b))
- **Provider ID renamed to `agy-client`.** Select an `agy-client/*` model after upgrading and update any `opencode.jsonc` entries that reference `opencode-agy-client` as a provider (such as `subagents.model`, subagent `model` values, or an `@slkiser/opencode-quota` custom provider `providerId`). The plugin ID remains `opencode-agy-client`. ([`42e2e04`](https://github.com/bukanpeneliti/opencode-agy-client/commit/42e2e04), [`cef3ef2`](https://github.com/bukanpeneliti/opencode-agy-client/commit/cef3ef2))
- **`delegate` renamed to `subagents`.** Rename `options.delegate` to `options.subagents` in `opencode.jsonc` and update any `opencode_agy_client.delegate` permission rules to `opencode_agy_client.subagent`. The MCP server is now `opencode-subagent` with no `delegate` alias. ([`770e09b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/770e09b))
- **Quota bridge tokens require at least 32 characters.** Shorter tokens configured via `quotaBridge.token`, `OPENCODE_AGY_QUOTA_BRIDGE_TOKEN`, or direct bridge calls now fall back to a generated token and emit a startup warning. ([`a2917ed`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a2917ed))

### Provider

#### Improvements

- Registered `Antigravity Client (ACP)` through `ctx.integration` with `activation: "auto"` and `external` plus `key` auth methods, a one-time automatic upgrade migration to an external connection for pre-0.3.0 installations with cached catalog state or an explicit external `authMethod`, live credential switching on `credential.switched` / `credential.updated`, and `needs_auth` connection status reporting when the `agy` binary or credentials are missing. ([`770e09b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/770e09b))
- Renamed the provider slug from `opencode-agy-client` to `agy-client` while keeping the plugin export ID `opencode-agy-client` via a dedicated `PLUGIN_ID` constant. ([`42e2e04`](https://github.com/bukanpeneliti/opencode-agy-client/commit/42e2e04), [`cef3ef2`](https://github.com/bukanpeneliti/opencode-agy-client/commit/cef3ef2))
- Enabled Antigravity models as OpenCode subagents by forwarding subagent-mode agent instructions to fresh ACP sessions. ([`42e2e04`](https://github.com/bukanpeneliti/opencode-agy-client/commit/42e2e04))
- Render Antigravity `update_steps` calls and ACP plan updates as deduplicated inline `steps` tool cards without triggering tool heartbeats or unfinished-tool errors. ([`d606a87`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d606a87))
- Emit an elapsed-time reasoning heartbeat every 60 seconds when a native tool runs with no update from Antigravity, and note permission waits longer than 30 seconds in the transcript. ([`8388cba`](https://github.com/bukanpeneliti/opencode-agy-client/commit/8388cba))
- Render `ask_question` as a standard `ask question` tool card with captured answered labels in the tool result and a stacked Markdown Q&A blockquote inline, keep OpenCode's dock question form and dismissal error, and pause 60-second tool heartbeats while waiting on user answers. ([`389db0a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/389db0a))
- Sync each model's effective context window limit from ACP `usage_update.size` (persisted across catalog reloads) and advertise `capabilities.temperature: false`. ([`338c991`](https://github.com/bukanpeneliti/opencode-agy-client/commit/338c991))

#### Bug fixes

- Lock pre-existing non-default session titles on turn 1, track manual renames made before the first ACP turn, and apply Antigravity `session_info_update` titles at most once per session so explicit titles and resumed sessions are preserved. ([`389db0a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/389db0a))
- Trim leading newlines when opening a new text block after a tool or `steps` part, preserve `rawInput.toolSummary` as `description` without overwriting an existing description, and prefer `toolSummary` over generic raw tool titles. ([`d7804d4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d7804d4))
- Detect `agy` 1.5.25+ rolling 5-hour usage limits, standalone `⚠` rate-limit stream warnings (including mid-turn), and Terms of Service account-disabled notices so the 60-second cooldown circuit breaker triggers with clear guidance. ([`338c991`](https://github.com/bukanpeneliti/opencode-agy-client/commit/338c991))
- Dispose active `agy` processes and local bridges on OpenCode's `location.shutdown` event, and update leftover `"Antigravity thin plugin"` unload and disposal messages to `"opencode-agy-client plugin"`. ([`338c991`](https://github.com/bukanpeneliti/opencode-agy-client/commit/338c991))
- Preserve locked session title state across `resetSession()` (`/undo` reverts, `/agy-reset`, and session moves) while still clearing stored titles on session deletion, and deduplicate `revertStaged` with `session.revert.committed` so `/undo` resets once without wiping titles or revoking freshly minted MCP capabilities.
- Resolve each session's effective model provider across session, agent, and server defaults so Antigravity workflow commands work on turn 1 of a new session, match pending command replies even when a `<system-update>` block precedes them, stream zero-token local command replies on `agy-client/*` sessions, and post non-waking inbox reports (stripped from subsequent `context`, `compaction`, `generate`, and `title` hooks) on non-`agy-client` providers so native providers never wake up or bill tokens.

### Code Mode

#### Bug fixes

- Restrict proxied stdio MCP servers to the sanitized baseline environment plus their configured `env` entries, keeping unrelated host environment variables out of child servers. ([`a2917ed`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a2917ed))

### Subagents

#### Improvements

- Renamed the OpenCode subagent bridge from `delegate` (`opencode-delegate`, `opencode_agy_client.delegate`, `src/delegate-broker.ts`) to `subagents` (`opencode-subagent`, `opencode_agy_client.subagent`, `src/subagent-broker.ts`) to match OpenCode v2 and Antigravity terminology. ([`770e09b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/770e09b))

#### Bug fixes

- Preserve reload-interrupted OpenCode subagent child sessions during plugin teardown (skipping `session.remove()` on `DISPOSED`), retain `reloadCancelledChildren` suppression across disposal while disposing `SubagentBroker` before `AgySessionBridge`, and wait for prior child interrupts to settle before resuming in `restoreInterruptedRuns()`.

### Commands

#### Improvements

- Show the latest step summary and persisted permission waits longer than 1 second in `/agy-status`. ([`8388cba`](https://github.com/bukanpeneliti/opencode-agy-client/commit/8388cba), [`d606a87`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d606a87))

#### Bug fixes

- Validate `Host` and `Origin` headers on the quota bridge with generic `403` responses, and enforce a 32-character minimum token length with automatic generated-token fallback and a startup warning. ([`a2917ed`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a2917ed))

## 0.2.1 - 2026-12-07

- Added release automation: `RELEASING.md`, `scripts/bump-version.mjs`, and `scripts/release-check.mjs`.
- Added the GitHub Actions trusted-publishing release workflow (`.github/workflows/release.yml`).
- Validate stage-only npm trusted publishing. No runtime changes since 0.2.0.

## 0.2.0

First public release.

- Strict thin-client Antigravity provider (`opencode-agy-client`) over `agy acp`, with native tool streaming, permission forwarding, native compaction handling, and interrupt recovery.
- Read-only Code Mode (`code` / `execute`) with host-proxied allowlisted MCP tools, workspace confinement, and sensitive-path rejection.
- Delegation broker on a separate loopback MCP server, with per-session capabilities, permission gates, depth-one enforcement, and background child runs.
- Local commands `/agy-status`, `/agy-quota`, and `/agy-reset`, plus Antigravity workflow command forwarding.
- Protocol and security hardening from commit `e9f6bd7`: ACP capability gating, bounded reverse requests and concurrent turns, persisted model catalog, loopback Host and Origin validation, and quota bridge token stripping from child environments.
- Removed the shipped delegate model default: `delegate.model` has no default, and delegation stays disabled (`delegation: disabled (no delegate.model configured)`) until it is configured.
- Changed the `codeMode.mcpAllow` default to none.
- Changed the `mcpForward` default allowlist to none: `mcpForward.enabled` set to `true` with no `allow` list forwards nothing.
- Added `quotaBridge` options (`enabled`, `port`, `token`) with port precedence option, then `OPENCODE_AGY_QUOTA_BRIDGE_PORT`, then an ephemeral default. A busy configured nonzero port retries once on an ephemeral port.
- Hardened `agy` binary resolution: `AGY_BIN` values are trimmed, surrounding quotes are stripped, and the target must be an executable file; Windows lookup searches `PATHEXT` extensions, prefers a native `agy.exe` over `.cmd`, `.bat`, and `.ps1` shims, and reports a shim diagnostic when only shims exist.
- Added auth diagnostics: unknown `authMethod` values produce a `/agy-status` warning, and `agent-platform` retains `GOOGLE_APPLICATION_CREDENTIALS` in the spawned `agy` environment.
- Expanded `/agy-status` with the `agy` binary path or resolution error, auth method and source, Code Mode worker paths, quota bridge state, and startup warnings.
- Code Mode workers now inherit proxy and CA variables (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, lowercase forms, `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`) from the parent environment when present.
