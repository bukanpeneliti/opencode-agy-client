# Changelog

## Unreleased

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
