# AGENTS.md

`agy-client` is a local OpenCode v2 plugin providing a strict thin-client Antigravity provider (`agy-client/*` over `agy acp`) and read-only Code Mode over MCP.

## Policy References

- Google Antigravity Additional Terms of Service (Section 6, updated December 1, 2026): https://antigravity.google/terms
- Google Antigravity Official FAQ: https://antigravity.google/docs/faq

## Module Roles

- `src/index.ts`: Registers the `agy-client` provider, session hooks, and local utility commands (`/agy-status`, `/agy-quota`, `/agy-reset`), exposes the `AgyRpc` Plugin RPC surface, and forwards non-core session instructions and full workflow command payloads.
- `src/rpc.ts`: Defines the official OpenCode Plugin RPC contract (`AgyRpc`) for `status`, `quota`, and `reset` methods plus `quota_updated` and `session_reset` events.
- `src/acp-client.ts`: Spawns and communicates with `agy acp --stdio` over NDJSON JSON-RPC, passes MCP servers on session creation, resume, and fork, and exposes the reload handover helpers.
- `src/tui.tsx`: Provides the optional `./tui` entrypoint (`opencode-agy-client.tui`) that registers command-palette commands (`Antigravity: Show status`, `Antigravity: Show quota`, `Antigravity: Reset ACP session`) over `AgyRpc`, renders the `prompt.footer` quota badge reactively through `@opentui/solid` runtime primitives (`Show`), and refreshes quota when the active model switches to `agy-client/*`.
- `src/tui-helpers.ts`: Holds the pure TUI helpers for `tui` option normalization, `opencode-quota` detection, quota badge formatting, and RPC error text.
- `src/code-mode-config.ts`: Validates Code Mode options and MCP allow/deny lists, resolves proxied read-only MCP targets, and converts opt-in OpenCode MCP servers to ACP entries.
- `src/code-mode-host.ts`: Serves the lazy loopback HTTP MCP server (`code`), manages isolated single-use workers, serves read-only `tools.opencode` catalog/worktree/websearch tools (`models`, `worktree_list`, and gated `websearch` when OpenCode websearch is enabled), proxies allowlisted OpenCode stdio MCP tools host-side, and returns structured `CodeModeDiagnosticError` payloads with locations, pre-failure logs, and tool suggestions.
- `src/code-mode-mcp.mjs`: Implements the isolated read-only Code Mode worker (`read`, `glob`, `grep`, `webfetch` with `markdown`/`text`/`raw`/`json` formats, plus host-proxied `search` and `tools.<server>.<tool>`) with `psychoscript` diagnostics, `Host.namespace` / `Host.fail`, and tool-name suggestions.
- `src/skill-bridge.ts`: Serves the separate read-only `opencode-skill` loopback HTTP MCP server (`load`, `list`) backed by `ctx.skill.list()`, resolves session-advertised OpenCode skills, enforces companion-file containment and sensitive-path rules, and builds compact OpenCode-preferred skill instructions.
- `src/worktree-bridge.ts`: Serves the separate `opencode-worktree` loopback HTTP MCP server (`worktree_list`, `worktree_create`, `worktree_remove`, `session_move`) over the OpenCode `ctx.worktree` and `ctx.session.move` APIs, gates removal on recorded worktrees plus an `edit` permission, and builds compact worktree instructions.
- `src/subagent-broker.ts`: Serves the separate `opencode-subagent` loopback HTTP MCP server (`run`, `cancel`) automatically whenever eligible non-`agy-client` subagents exist, mirrors OpenCode v2 model resolution (`override > agent.model > OpenCode default (non-agy-client)`), and owns capabilities, concurrent/background/continuable child sessions, permission gates, security hooks, and cleanup.
- `src/mcp-http.ts`: Implements shared loopback HTTP MCP transport, Bearer SHA-256 authentication, base RPC dispatch, and NDJSON framing helpers.
- `src/security.mjs`: Provides shared pure-ESM secret redaction, baseline environment filtering, workspace containment checks, and sensitive-path rules across Bun and Node workers.
- `src/session-bridge.ts`: Implements AI SDK v3 `LanguageModelV3`, native tool event streaming, tool input/output normalization, permission forwarding, native compaction, context usage preservation, batch subagent notice suppression, interrupt recovery, cooldown circuit breakers, `sourceConnection` catalog scoping, non-core instruction forwarding, persisted history checkpoints, fork lineage, idle child retirement, and the 10-second ACP reload handover.
- `src/prompt-guard.ts`: Enforces thin prompt extraction (including image, PDF, and file link attachments), local title derivation, cross-model history checks, capped plain-text handoff formatting, canonical JSON hashing, history checkpoint decisions, and unmatched tool-call detection.
- `src/binary.ts`: Resolves the `agy` binary path, prepares child environment variables, terminates process trees, and formats `agy usage` quota output as text or structured buckets.
- `src/quota-bridge.ts`: Serves the loopback quota HTTP bridge (`quota-v1` responses over a per-session token), exposing structured `agy` quota over HTTP for external quota consumers such as `@slkiser/opencode-quota`.
- `scripts/bump-version.mjs`: Bumps the plain semver version in `package.json`, `src/**` literals, and `README.md` (never CHANGELOG history), ensures a `## Unreleased` heading exists, and supports `--dry-run`.
- `scripts/release-check.mjs`: Release gate checking package metadata, version sync across `src/**`, the `CHANGELOG.md` heading and release notes format, `tsc --noEmit` when `typescript` is installed, git cleanliness/tag position, `npm pack` contents, and (with `--online`) registry state. Exits nonzero on any FAIL.
- `scripts/extract-release-notes.mjs`: Extracts one `## X.Y.Z` section from `CHANGELOG.md` and validates the split-area release notes format (`### Highlights`, optional `### Upgrade notes`, area sections with `#### Improvements` / `#### Bug fixes`), with `--check` and `--out <path>` modes.
- `scripts/sync-live.mjs`: Syncs the sibling live OpenCode plugin worktree (`../opencode-agy-client-live` by default) to `HEAD` (or `--working-tree` for uncommitted smoke tests, written in place so Windows watchers stay attached) and runs `opencode service restart`.
- `tsconfig.json`: Typecheck config for `npm run typecheck`; includes `src/**/*.ts` and excludes `.tsx` files.
- `RELEASING.md`: Maintainer release checklist, one-time trusted-publishing setup, manual stage fallback, and rollback rules.
- `.github/workflows/release.yml`: Tag-triggered trusted-publishing workflow that verifies tag equals package version, runs the release check, and stages the package on npm via OIDC for maintainer npmjs.com approval.

## Local Development

- Keep OpenCode's plugin entry pointed at a dedicated live worktree (`../opencode-agy-client-live` by default) so editing `src/**` in this repository does not trigger mid-edit plugin hot-reloads.
- Run `npm run typecheck` (`tsc --noEmit` over `src/**/*.ts`) as a verification command after editing TypeScript sources.
- Run `node scripts/sync-live.mjs` (or `node scripts/sync-live.mjs --working-tree` for uncommitted smoke tests) only when ready to promote changes and restart the OpenCode service once.
- When verifying `--working-tree` changes without a service restart, confirm `settings.opencodeAgyClientBridgeGeneration` advances (or run a full service restart).
- Use one git worktree and branch per parallel feature session (`git worktree add ../opencode-agy-client-<task> -b feat/<task>`, or OpenCode worktree tools) so concurrent sessions do not collide on shared files (`src/index.ts`, `src/session-bridge.ts`, `AGENTS.md`, `README.md`).
- Keep edits, regression tests, `npm run typecheck`, and `bun test` strictly inside the feature worktree first (no `sync-live.mjs` calls during edits) so other active sessions are unaffected by plugin reloads.
- Batch live `opencode-api` verification into one window. Before running `sync-live.mjs`, check `opencode api get /api/session/active` (plus `/api/session/<id>` for other active sessions) and `git -C ../opencode-agy-client-live status --porcelain`: require no other active `agy-client` session for `--working-tree --no-restart`, require no other active session of any provider for a full service restart, and stop to ask if `../opencode-agy-client-live` holds uncommitted edits from another session. Run `[TEST]` sessions in an isolated temporary directory under `$env:TEMP\opencode\`.
- Treat `../opencode-agy-client-live` as single-writer: integrate finished branches sequentially into `main`, verify with `npm run typecheck` and `bun test`, and run `node scripts/sync-live.mjs` from one integration point (use `--working-tree` only for an intentional single-worktree smoke test).
- After final promotion from `main`, remove the temporary verification directory and finished feature worktree.
- If multiple sessions share one working directory, run them concurrently only on strictly disjoint files, and keep `sync-live.mjs`, `git commit`, and shared hub edits sequential.

## Release Process

- Follow `RELEASING.md` for any release. Use plain `X.Y.Z` tags only, never `vX.Y.Z`.
- Bump versions only via `scripts/bump-version.mjs`. `release-check` must PASS before tagging.
- Trusted publishing (GitHub Actions OIDC) is stage-only: the workflow stages each version via OIDC, a maintainer approves each staged version on npmjs.com with 2FA, and direct publish stays disallowed. The stage-only granular token plus npmjs.com website approval flow in `RELEASING.md` is the manual fallback, differing only in credential source.
- Stop before any public push, tag push, release creation, or publish action without explicit maintainer approval. Existing approval policy still applies to committing, pushing, tagging, and publishing.
- Never reuse a published version number. Ship the next patch instead.

## Antigravity ToS Section 6 (Verbatim)

> Do not abuse, harm, interfere with, or disrupt the Service. This includes, but is not limited to: (a) using entitlements or credentials (such as OAuth tokens) provided by the Antigravity service directly within third-party software, tools, or services outside the official Antigravity runtime; (b) modifying or bypassing the Antigravity runtime, or repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference backend; or (c) sharing, pooling, or reselling individual entitlements across multiple users. However, running the unmodified Antigravity harness through its supported interfaces—such as wrapping it with a third-party user interface (e.g., via agent client protocol), calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode, or configuring it through supported customization and extension mechanisms (such as custom agents, MCP servers, skills, rules, hooks, plugins, or supported prompt extensions)—is permitted. Violations may result in suspension of your Antigravity access with an appeal path for re-enablement. This will have no impact on your broader Google account.

## Operational and Security Guardrails (Non-ToS)

- Pass `windowsHide: true` and `shell: false` on every child `spawn` so Windows runs without flashing console windows or invoking a shell.
- Keep the 60-second cooldown circuit breaker in `session-bridge.ts` for `429`, `403`, `RESOURCE_EXHAUSTED`, and `PERMISSION_DENIED` responses to prevent automated retry loops.
- Keep Code Mode read-only. Expose only `read`, `glob`, `grep`, `webfetch`, host-served read-only `tools.opencode` tools (`models`, `worktree_list`, and `websearch` gated on OpenCode websearch enablement and `websearch` permission checks), and host-proxied read-only tools (`search`, `tools.<server>.<tool>`) from allowlisted OpenCode MCP servers (defaulting to local read-only servers, overridable via `codeMode.mcpAllow` / `mcpDeny`); confine file access to the session workspace; reject sensitive files; filter out mutating upstream MCP tools; and run each script in an on-demand isolated worker with output, file-size, tool-call, and time limits.
- Block loopback, private, link-local, and cloud-metadata addresses in `webfetch`, including redirects. Sanitize the worker environment before executing scripts.
- Map `code` / `execute` (`mcp_code_execute`) permission requests to `antigravity.opencode_execute`, omit script text from permission metadata, and scrub and cap streamed Code Mode inputs and results.
- Keep the Code Mode HTTP host and its per-session Bearer token separate from `opencode-subagent`, `opencode-skill`, and `opencode-worktree`. Pass only the workspace path and numeric limits in the isolated worker environment; keep upstream MCP credentials, provider settings, session administration data, and account-routing controls strictly out of workers.
- Keep `opencode-skill` read-only on its own loopback HTTP MCP server with per-session Bearer tokens. Restrict `load` and `list` to OpenCode skills advertised for the current session, confine companion-file reads to the skill directory via realpath and sensitive-path checks, map ACP permission requests to `skill`, and scrub and cap returned content.
- Keep `opencode-worktree` on its own loopback HTTP MCP server with per-session Bearer tokens, and keep its endpoint and token out of Code Mode workers and OpenCode subagent sessions. Gate `worktree_remove` on a recorded-worktree lookup, a non-current-directory check, and an `edit` permission, and keep `session_move` scoped to the capability session with `delivery: "queue"`.
- Keep subagents on a separate `opencode-subagent` loopback HTTP MCP server, omitted from Antigravity Orchestrator model sessions and rejected for Orchestrator parent sessions in `SubagentBroker`. Bind each per-session capability to one root `agy-client` session and workspace, and keep its HTTP endpoint and token out of Code Mode workers.
- Require an explicit `opencode_agy_client.subagent` permission decision before creating a child session (unless auto-allowed by the parent agent's explicit OpenCode `subagent` policy). Support configured non-`agy-client` OpenCode subagents (including `@agent-name` routing via MCP instructions), enforce depth one in the broker, reject recursive or non-root callers, and force a non-`agy-client` chat model resolved in OpenCode v2 order (`override > agent.model > OpenCode default (non-agy-client)`).
- Block recursive subagents, `agy` invocation, credential/sensitive paths, and edits on read-only agents in OpenCode subagent runs; let OpenCode agent and workspace permissions and policies govern remaining tools (`shell`, Code Mode `execute`, MCP tools, external directories). Remove blocked tools from child context, count tool calls, scrub output, launch OpenCode subagent runs asynchronously in the background, and abort on model drift or parent lifecycle events.
- Keep the unmodified `agy acp` runtime, default Antigravity agent, built-in tools, and native agent loop enabled. Code Mode, `opencode-skill`, `opencode-worktree`, and subagents are additional MCP tools, not an external agent loop or raw model proxy.
