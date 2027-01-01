# Changelog

## Unreleased

## 0.12.7 - 2027-01-01

### Highlights

- **OpenCode v2.7 and Psychoscript 0.22 Compatibility**: Updated `@opencode/plugin` to `^2.7.0` and `psychoscript` to `^0.22.0`, guarded OpenCode v2.7 `opencode_api` and `handoff` actions in subagent children, and subscribed to `skill.updated` for instant skill cache invalidation. ([`a571b14`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a571b14), [`c480a8d`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c480a8d), [`b226776`](https://github.com/bukanpeneliti/opencode-agy-client/commit/b226776))
- **ACP Handoff Budgeting and Compaction Checkpoints**: Enforced a 128,000-byte UTF-8 handoff budget with stale-revival rebuilds, native compaction checkpoint carry across session resets, and user-interrupt cancellation of native compaction. ([#9](https://github.com/bukanpeneliti/opencode-agy-client/issues/9), [#14](https://github.com/bukanpeneliti/opencode-agy-client/issues/14), [`bd30fc2`](https://github.com/bukanpeneliti/opencode-agy-client/commit/bd30fc2), [`e114ba0`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e114ba0))
- **Bridge, Security, and Subagent Hardening**: Fixed auth, credential-switch, fork, teardown, abort, and restore races, stripped inherited `OPENCODE_*` env vars, failed setup on unreadable settings, redacted sensitive object keys, synced parent rules on subagent resume, and kept bounded guards for unsettled children. ([#16](https://github.com/bukanpeneliti/opencode-agy-client/pull/16), [#17](https://github.com/bukanpeneliti/opencode-agy-client/pull/17), [#18](https://github.com/bukanpeneliti/opencode-agy-client/pull/18), [#25](https://github.com/bukanpeneliti/opencode-agy-client/pull/25), [#26](https://github.com/bukanpeneliti/opencode-agy-client/pull/26), [`6a80f5f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/6a80f5f))
- **Explicit Code Mode MCP Allowlist Mode**: Added `codeMode.mcpAllowlistOnly` so removing the last allowed MCP server keeps other servers blocked, added **Allow all servers** to the TUI MCP picker, clamped `read` offset `0` to line `1`, and sorted skill companion directory walks. ([#28](https://github.com/bukanpeneliti/opencode-agy-client/pull/28), [#23](https://github.com/bukanpeneliti/opencode-agy-client/issues/23), [`e4f9c54`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e4f9c54), [`f724cd9`](https://github.com/bukanpeneliti/opencode-agy-client/commit/f724cd9), [`01475c6`](https://github.com/bukanpeneliti/opencode-agy-client/commit/01475c6))
- **Runtime Performance, Copy Clarity, and UI Polish**: Added auth single-flight, catalog and lookup caching, warm probe reuse, clearer error messages across core, bridges, Code Mode, and UI, Rune poll-leak fixes, TUI expired-reset timer idling, and clickable background session chips. ([`45ae294`](https://github.com/bukanpeneliti/opencode-agy-client/commit/45ae294), [`6045975`](https://github.com/bukanpeneliti/opencode-agy-client/commit/6045975), [`597a0c2`](https://github.com/bukanpeneliti/opencode-agy-client/commit/597a0c2), [`fca619a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fca619a), [`428aefa`](https://github.com/bukanpeneliti/opencode-agy-client/commit/428aefa))

### Provider

#### Improvements

- Added auth single-flight deduplication, warm probe reuse, catalog index and diagnostic caches, unified `admitTurn`/`/btw` framing, drained-subagent flush coalescing, and pre-indexed model catalog construction. ([`45ae294`](https://github.com/bukanpeneliti/opencode-agy-client/commit/45ae294), [`b226776`](https://github.com/bukanpeneliti/opencode-agy-client/commit/b226776), [`c88952e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c88952e))
- Enforced the 128,000-byte UTF-8 handoff budget, rebuilt stale revivals, and carried native compaction checkpoints across ACP resets. ([#9](https://github.com/bukanpeneliti/opencode-agy-client/issues/9), [`bd30fc2`](https://github.com/bukanpeneliti/opencode-agy-client/commit/bd30fc2))
- Cached quota bridge v1 payloads by snapshot identity, cut hot-path allocations and redundant `resumeInterruptedTurnsFrom` persist writes, idled the TUI 60-second reset countdown timer once quota resets expire, skipped idle hidden/non-Agy Rune quota polls, and clarified error messages and toasts across core, TUI, and Rune. ([`db0cc43`](https://github.com/bukanpeneliti/opencode-agy-client/commit/db0cc43), [`98aa6c7`](https://github.com/bukanpeneliti/opencode-agy-client/commit/98aa6c7), [`6045975`](https://github.com/bukanpeneliti/opencode-agy-client/commit/6045975), [`597a0c2`](https://github.com/bukanpeneliti/opencode-agy-client/commit/597a0c2), [`fca619a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fca619a), [`e63a834`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e63a834), [`759267d`](https://github.com/bukanpeneliti/opencode-agy-client/commit/759267d), [`bdb6964`](https://github.com/bukanpeneliti/opencode-agy-client/commit/bdb6964))

#### Bug fixes

- Guarded credential switches, `agentSystem` cache invalidation, `pendingBatchFlush` resets, `overlapTeardown`/fork/cancel races, `btw` stream notices, model-select `429`/ToS and mixed `403` auth classification, 5xx status matching, env-fallback API key scrubbing, and sole-waiter quota fetch aborts. ([`6a80f5f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/6a80f5f), [`98e02db`](https://github.com/bukanpeneliti/opencode-agy-client/commit/98e02db), [`da25568`](https://github.com/bukanpeneliti/opencode-agy-client/commit/da25568), [`7defb08`](https://github.com/bukanpeneliti/opencode-agy-client/commit/7defb08), [`382b246`](https://github.com/bukanpeneliti/opencode-agy-client/commit/382b246), [`fc34abc`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fc34abc), [`dd57e49`](https://github.com/bukanpeneliti/opencode-agy-client/commit/dd57e49), [`c88952e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c88952e), [`94e42aa`](https://github.com/bukanpeneliti/opencode-agy-client/commit/94e42aa), [`649da7e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/649da7e))
- Stripped inherited `OPENCODE_*` env vars before spawning `agy`, failed plugin setup when stored settings cannot be read, redacted values under sensitive object keys in session tool outputs, cancelled native compaction on user interrupt, and skipped Windows kill escalation after process exit (by [@RaphaelVSouza](https://github.com/RaphaelVSouza)). ([#16](https://github.com/bukanpeneliti/opencode-agy-client/pull/16), [#17](https://github.com/bukanpeneliti/opencode-agy-client/pull/17), [#25](https://github.com/bukanpeneliti/opencode-agy-client/pull/25), [#14](https://github.com/bukanpeneliti/opencode-agy-client/issues/14), [#15](https://github.com/bukanpeneliti/opencode-agy-client/issues/15), [`bc5df14`](https://github.com/bukanpeneliti/opencode-agy-client/commit/bc5df14), [`bbea097`](https://github.com/bukanpeneliti/opencode-agy-client/commit/bbea097), [`28b73c3`](https://github.com/bukanpeneliti/opencode-agy-client/commit/28b73c3), [`e114ba0`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e114ba0), [`b8c1bd0`](https://github.com/bukanpeneliti/opencode-agy-client/commit/b8c1bd0))
- Fixed UI block-state updates, TUI `syncNowTimer` leaks, Rune settings/quota races, poll leaks, mid-wait cooldown re-arm, disposal wakes, and command title documentation. ([`39d7d03`](https://github.com/bukanpeneliti/opencode-agy-client/commit/39d7d03), [`2932d80`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2932d80), [`df456e8`](https://github.com/bukanpeneliti/opencode-agy-client/commit/df456e8), [`fced138`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fced138), [`19aaa60`](https://github.com/bukanpeneliti/opencode-agy-client/commit/19aaa60), [`1775400`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1775400))

### Code Mode

#### Improvements

- Upgraded `psychoscript` to `^0.22.0`, subscribed `SkillBridge` to `skill.updated`, hoisted static skill schemas, gated `worktree_create` on `edit` permission, added ASCII fast paths for sensitive-path checks and windowed `read` line scanning, merged Code Mode derived instruction/tool caches, and clarified Code Mode and auxiliary bridge error messages. ([`94f12ac`](https://github.com/bukanpeneliti/opencode-agy-client/commit/94f12ac), [`b226776`](https://github.com/bukanpeneliti/opencode-agy-client/commit/b226776), [`c480a8d`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c480a8d), [`aaf58fc`](https://github.com/bukanpeneliti/opencode-agy-client/commit/aaf58fc), [`4ab7370`](https://github.com/bukanpeneliti/opencode-agy-client/commit/4ab7370), [`65c91a6`](https://github.com/bukanpeneliti/opencode-agy-client/commit/65c91a6), [`bb93cb4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/bb93cb4))

#### Bug fixes

- Added `codeMode.mcpAllowlistOnly` so removing the last allowed MCP server keeps other servers blocked, added **Allow all servers** to the TUI MCP picker, and clamped Code Mode `read` offset `0` to line `1` (by [@RaphaelVSouza](https://github.com/RaphaelVSouza)). ([#28](https://github.com/bukanpeneliti/opencode-agy-client/pull/28), [#23](https://github.com/bukanpeneliti/opencode-agy-client/issues/23), [`e4f9c54`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e4f9c54), [`f724cd9`](https://github.com/bukanpeneliti/opencode-agy-client/commit/f724cd9))
- Scrubbed before grep windowing and code-mode output capping, fixed nested HTML conversion, re-verified capability/token identity after `mcp-http` body streaming, fast-failed spawn `ENOENT`, sorted `opencode-skill` companion walks deterministically, formatted stdio catalog timeout errors with the configured limit, fixed NDJSON tail buffering and `splitToolWords` edge cases, surfaced stale stdio catalog fallback warnings, and routed `mcp-http` unexpected 500 errors through scrubbed formatting. ([`cd4099d`](https://github.com/bukanpeneliti/opencode-agy-client/commit/cd4099d), [`83ddf76`](https://github.com/bukanpeneliti/opencode-agy-client/commit/83ddf76), [`0ebf657`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0ebf657), [`5223152`](https://github.com/bukanpeneliti/opencode-agy-client/commit/5223152), [`94f12ac`](https://github.com/bukanpeneliti/opencode-agy-client/commit/94f12ac), [`c480a8d`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c480a8d), [`e971a5c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e971a5c), [`3d51215`](https://github.com/bukanpeneliti/opencode-agy-client/commit/3d51215), [`01475c6`](https://github.com/bukanpeneliti/opencode-agy-client/commit/01475c6), [`9aeabb9`](https://github.com/bukanpeneliti/opencode-agy-client/commit/9aeabb9))

### Subagents

#### Bug fixes

- Hardened shell continuation, PowerShell encoded-argument, and `opencode_api`/`handoff` child guards, allowed generic `*`/`**` search globs while blocking targeted secret globs, enforced per-item restore TTLs, generation-guarded `agentCatalogInFlight`, bounded restored-background reconcile polling, awaited broker hydration so parents stay aware of resumed subagents, and restored clickable background session ID chips. ([`4e95196`](https://github.com/bukanpeneliti/opencode-agy-client/commit/4e95196), [`0bb0524`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0bb0524), [`60a53eb`](https://github.com/bukanpeneliti/opencode-agy-client/commit/60a53eb), [`c480a8d`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c480a8d), [`3d86da9`](https://github.com/bukanpeneliti/opencode-agy-client/commit/3d86da9), [`aaf58fc`](https://github.com/bukanpeneliti/opencode-agy-client/commit/aaf58fc), [`0cca18a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0cca18a), [`a837e27`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a837e27), [`428aefa`](https://github.com/bukanpeneliti/opencode-agy-client/commit/428aefa))
- Kept bounded guards for unsettled child subagent runs and synced parent permission rules on subagent continuation and resume (by [@RaphaelVSouza](https://github.com/RaphaelVSouza)). ([#26](https://github.com/bukanpeneliti/opencode-agy-client/pull/26), [#18](https://github.com/bukanpeneliti/opencode-agy-client/pull/18), [`21e0a99`](https://github.com/bukanpeneliti/opencode-agy-client/commit/21e0a99), [`e645594`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e645594))

## 0.12.6 - 2026-12-29

### Highlights

- **Code Mode Namespace-less Plugin Tools**: Exposes opt-in OpenCode plugin tools registered without a namespace as native `tools.<toolName>(args)` calls via `opencode-plugin-tools`, with collision filtering, `mcpAllow`/`mcpDeny` control, and fail-closed permission gating. ([#6](https://github.com/bukanpeneliti/opencode-agy-client/issues/6), [`16b32c8`](https://github.com/bukanpeneliti/opencode-agy-client/commit/16b32c8))
- **Security, Secret Redaction, and Permission Hardening**: Normalizes sensitive-path checks across Windows paths, glob character classes, and single-slash URLs, redacts split secrets, bracketed query keys, and multi-line PEM blocks, and tightens shell, skill, and worktree save guards. ([`db6cca5`](https://github.com/bukanpeneliti/opencode-agy-client/commit/db6cca5), [`487d09a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/487d09a), [`f00608f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/f00608f), [`6c91db4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/6c91db4), [`5437e8d`](https://github.com/bukanpeneliti/opencode-agy-client/commit/5437e8d))
- **Bridge, /btw, and Worktree Lifecycle Fixes**: Fixes auth, ToS latch, fork, shutdown, and abort races in `SessionBridge`, scrubs stored bridge and API errors, revokes disabled bridges, maps `/btw` stop reasons cleanly, and forwards MCP cancellation signals into worktree handlers. ([`dc707a5`](https://github.com/bukanpeneliti/opencode-agy-client/commit/dc707a5), [`982716b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/982716b), [`cad7548`](https://github.com/bukanpeneliti/opencode-agy-client/commit/cad7548), [`7166508`](https://github.com/bukanpeneliti/opencode-agy-client/commit/7166508), [`63f0372`](https://github.com/bukanpeneliti/opencode-agy-client/commit/63f0372), [`bda7f96`](https://github.com/bukanpeneliti/opencode-agy-client/commit/bda7f96))
- **Code Mode, Subagent, and UI Reliability**: Fixes proxied MCP connect races, job waiter wakeups, and `webfetch`/`fetch`/`glob` bounds, hardens subagent child shell guards and restore races, and fixes TUI and Rune quota, cooldown, and server-switch edge cases. ([`e033323`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e033323), [`f1dc808`](https://github.com/bukanpeneliti/opencode-agy-client/commit/f1dc808), [`7708e9c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/7708e9c), [`c35dfb9`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c35dfb9), [`10eaeea`](https://github.com/bukanpeneliti/opencode-agy-client/commit/10eaeea), [`2cd188e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2cd188e))

### Provider

#### Bug fixes

- Normalized sensitive-path checks across Windows drive-relative and leading-backslash paths, glob character classes, and single-slash URLs, redacted split secrets, bracketed query keys, and object keys, and hardened permission `save` guards for skill, worktree, and clustered or PowerShell search flags. ([`db6cca5`](https://github.com/bukanpeneliti/opencode-agy-client/commit/db6cca5), [`487d09a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/487d09a), [`f00608f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/f00608f), [`4dc2451`](https://github.com/bukanpeneliti/opencode-agy-client/commit/4dc2451), [`6c91db4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/6c91db4), [`a57f246`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a57f246))
- Revoked disabled bridges, merged auth env overlays, anchored the 5-hour quota window, guarded `resolveAuth` races and quota cache clears, preserved ToS latches on matching identities, scrubbed `APICallError` and stored bridge errors, excluded token-rate quota errors from context overflow, classified missing API keys as `401`, and parsed base64 data URLs with MIME parameters. ([`dc707a5`](https://github.com/bukanpeneliti/opencode-agy-client/commit/dc707a5), [`122afa7`](https://github.com/bukanpeneliti/opencode-agy-client/commit/122afa7), [`982716b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/982716b), [`cad7548`](https://github.com/bukanpeneliti/opencode-agy-client/commit/cad7548), [`2ba8151`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2ba8151))
- Fixed bridge abort, lock, fork, exit, and shutdown races: revoked late MCP capabilities on abort, blocked idle reaping under `sessionOpLock`, closed orphaned forked ACP sessions, scoped exited-process permission rejections, avoided parking warm processes on failed `closeSession`, persisted interrupted turn history on shutdown abort, mapped `/btw` stop reasons cleanly, and forwarded MCP cancellation signals into `opencode-worktree` handlers. ([`7166508`](https://github.com/bukanpeneliti/opencode-agy-client/commit/7166508), [`6f9f0e3`](https://github.com/bukanpeneliti/opencode-agy-client/commit/6f9f0e3), [`63f0372`](https://github.com/bukanpeneliti/opencode-agy-client/commit/63f0372), [`bda7f96`](https://github.com/bukanpeneliti/opencode-agy-client/commit/bda7f96))
- Restored the TUI quota dialog, scheduled post-`/agy-status` quota polls, expired cooldown alerts on tick, preserved finite non-positive cooldown timestamps and surrogate-safe slicing in UI helpers, and fixed Rune MCP row memoization, `loadSettings` ordering, server-switch editor and loading-flag resets, bucket badge countdowns, and quota flight reuse across `session_reset`. ([`10eaeea`](https://github.com/bukanpeneliti/opencode-agy-client/commit/10eaeea), [`8b81a7e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/8b81a7e), [`2cd188e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2cd188e), [`b36298c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/b36298c), [`75b127b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/75b127b), [`c00272e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c00272e))

### Code Mode

#### Improvements

- Exposed OpenCode plugin tools registered without a `namespace` when they opt in with `codemode: true` or codemode metadata as native `tools.<toolName>(args)` calls through the reserved `opencode-plugin-tools` target, with built-in and namespace collision filtering, `mcpAllow`/`mcpDeny` control, and fail-closed `ctx.permission.assert` gating for non-read-only tools. ([#6](https://github.com/bukanpeneliti/opencode-agy-client/issues/6), [`16b32c8`](https://github.com/bukanpeneliti/opencode-agy-client/commit/16b32c8))

#### Bug fixes

- Fixed proxied MCP connect races, worker slot leaks, annotation TTL handling, schema scrubbing, reserved bare-tool and static MCP name rejections, concurrent job waiter wakeups, stale catalog eviction, stale stdio target checks, `tools/list` pagination, and MCP ping replies. ([`e033323`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e033323), [`4dc2451`](https://github.com/bukanpeneliti/opencode-agy-client/commit/4dc2451), [`0fe3a3f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0fe3a3f), [`f1dc808`](https://github.com/bukanpeneliti/opencode-agy-client/commit/f1dc808))
- Redacted multi-line PEM blocks line by line, isolated nested HTML conversion placeholders, enforced `webfetch` JSON output limits without splitting surrogate pairs, prevented `fetch` call signals from widening timeouts, deferred busy pinned-agent eviction, stripped leading UTF-8 BOMs in small-file `grep`, and collapsed repeated `**` glob segments. ([`5437e8d`](https://github.com/bukanpeneliti/opencode-agy-client/commit/5437e8d), [`7708e9c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/7708e9c))

### Subagents

#### Bug fixes

- Hardened child shell and search-flag guards (including attached `agy` and sensitive-token flags), fixed restore-window and pending-work detection, required prompt dispatch before detaching on dispose, guarded restore awaits against disposal and cancellation, latched `preserveUnsettled` across concurrent cancels, and verified restored children stay within the workspace root and canonical parent directory. ([`2189d9e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2189d9e), [`a9a4764`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a9a4764), [`6174105`](https://github.com/bukanpeneliti/opencode-agy-client/commit/6174105), [`c35dfb9`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c35dfb9))

## 0.12.5 - 2026-12-27

### Highlights

- **Cancellation, Subagent Preservation, and MCP Aborts**: Preserves active subagent runs across ACP resets, capability rotations, and non-revert history resets, propagates abort signals through session setup, `/compact`, and Code Mode stdio/search/permission calls, and aborts matching in-flight MCP requests on revoke or `DELETE`. ([`dee4b4e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/dee4b4e), [`ad44476`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ad44476))
- **Provider Cooldown, ACP, and Auth Hardening**: Gates cooldown and ToS checks at `doStream` and compaction entry, allows local slash commands during active cooldowns, drains stalled 429 streams, defers `stdin` `EPIPE` rejections until exit, maps ACP timeouts to HTTP 504, and merges `oauth-business` into `oauth-personal`. ([`a5fe18f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a5fe18f), [`3687c35`](https://github.com/bukanpeneliti/opencode-agy-client/commit/3687c35), [`87f6836`](https://github.com/bukanpeneliti/opencode-agy-client/commit/87f6836), [`0dca83a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0dca83a), [`0e74fe9`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0e74fe9))
- **Code Mode Streaming, Caching, and Boundary Safety**: Adds IP-pinned keep-alive HTTP(S) agents, single-pass streaming `grep` and O(1)-window `read`, header-first binary `webfetch` rejection, `psychoscript` 0.21 abort propagation, and restored post-approval `realpath` boundary checks for external file access. ([`dd0cd64`](https://github.com/bukanpeneliti/opencode-agy-client/commit/dd0cd64), [`846c2ef`](https://github.com/bukanpeneliti/opencode-agy-client/commit/846c2ef), [`e10a9bf`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e10a9bf), [`49ad517`](https://github.com/bukanpeneliti/opencode-agy-client/commit/49ad517))
- **UI, Bridge, and Subagent Performance Upgrades**: Caches session hashes, Rune settings keys, and pill capsules, shares the loopback MCP listener across bridges, removes duplicate client-side slash commands, fixes TUI and Rune quota refresh races, and hardens subagent symlink and restart reconciliation. ([`586fe27`](https://github.com/bukanpeneliti/opencode-agy-client/commit/586fe27), [`0f150d5`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0f150d5), [`9dd7c7a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/9dd7c7a), [`6226b02`](https://github.com/bukanpeneliti/opencode-agy-client/commit/6226b02), [`d78f6b9`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d78f6b9))

### Provider

#### Improvements

- Cached session instruction hashes, added in-memory resume fallbacks, armed the idle session reaper lazily, switched `/agy-quota` last-seen lookups to async binary resolution, bounded quota caches, eliminated O(N^2) sync-boundary slicing, deferred non-terminal diff-block formatting, and consolidated bridge, binary, prompt-guard, and tool helpers. ([`586fe27`](https://github.com/bukanpeneliti/opencode-agy-client/commit/586fe27))
- Switched async path canonicalization to `fs.realpath.native`, cut cache-miss `opencode-skill` `load` stats to a single call, coalesced `worktree_remove` refreshes, and reused `scrubDeepValue` and lexical-first worktree matching. ([`1cd80fe`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1cd80fe))
- Cleared expired TUI cooldown banners and alerts on poll wakeup, replaced `localeCompare` key sorting in Rune snapshot signatures with code-unit comparison, synced Code Mode settings descriptions across TUI and Rune, and consolidated UI formatting helpers. ([`331042c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/331042c))
- Gated cooldown and ToS checks at `doStream` entry, pinned ACP handshake to `protocolVersion: 1` with `initialize.authMethods` validation, switched warm-claim and `/btw` paths to async canonicalization, coalesced `usage_update` baselines, parallelized rule and fork I/O, added `onActivity` event keepalive tracking and dirty-flag coalescing for MCP and websearch bursts, unified `binary.ts` lookup (keeping the 5 s negative cache TTL), added a 10 s TTL to `opencode-skill` companion listings, scoped Rune settings memos, normalized `build:rune` to LF without dead export trailers, and migrated removed `oauth-business` sign-in to unified `oauth-personal`. ([`a5fe18f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a5fe18f), [`27da99a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/27da99a), [`0f150d5`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0f150d5), [`87f6836`](https://github.com/bukanpeneliti/opencode-agy-client/commit/87f6836), [`8680d4b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/8680d4b))
- Consolidated binary lookups and quota parity helpers, shared the loopback HTTP listener and NDJSON parser across bridges, cached Rune settings keys and pill capsules, bounded bridge caches, and cut warm-proc, rule-hash, stderr, and UI helper overhead. ([`2a72e06`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2a72e06), [`9dd7c7a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/9dd7c7a), [`2fc0393`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2fc0393), [`73982e6`](https://github.com/bukanpeneliti/opencode-agy-client/commit/73982e6), [`58bd222`](https://github.com/bukanpeneliti/opencode-agy-client/commit/58bd222), [`1ade9b9`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1ade9b9))
- Removed duplicate client-side TUI and Rune slash commands (keeping server-registered `/agy-status`, `/agy-quota`, and `/agy-refresh`), added typed ACP error classes (`AcpRpcError`, `AcpTimeoutError`) and `npm run lint:changed`, and added test preload credential/network guardrails plus a clean-temp tarball smoke test in `release-check.mjs`. ([`6226b02`](https://github.com/bukanpeneliti/opencode-agy-client/commit/6226b02), [`40f0cb4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/40f0cb4), [`ad364b4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ad364b4))

#### Bug fixes

- Drained and recycled ACP processes when non-global 429 stream notices fail to settle, and ignored quoted 429 notices inside open assistant text blocks. ([`3687c35`](https://github.com/bukanpeneliti/opencode-agy-client/commit/3687c35), [`cc71f72`](https://github.com/bukanpeneliti/opencode-agy-client/commit/cc71f72))
- Fixed `/btw` queue timeout start, teardown slot release, and cross-chunk secret scrubbing; ran ACP exit cleanup once on `close`; filtered non-secret HTTP MCP headers from stderr scrubbing; added prototype-safe lookup guards, scoped permission cancellation, OpenCode context-overflow and empty `tool-calls` parity, per-session `LoopbackMcpHttpServer` capability rotation locks, HTTP 413 `Connection: close`, and multi-workspace quota-bridge token isolation. ([`a5fe18f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a5fe18f), [`27da99a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/27da99a))
- Fixed TUI post-cooldown refresh delays, inverted hydration timestamp checks, and `requiresRefresh: false` clearing; fixed Rune session-reset cooldown refreshes, background error-toast leaks, cross-session pill binding, `serverMatches` alert gating, `off` to `auto` stale refreshes, and flight deduplication. ([`0f150d5`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0f150d5))
- Guarded warm-process parking against concurrent ToS latches, fixed Rune and TUI cache and hydration races, gated compaction cooldowns, and tightened prompt quota checks, revival, warm-slot claims, and ACP exit handling. ([`f72e4cb`](https://github.com/bukanpeneliti/opencode-agy-client/commit/f72e4cb), [`1ade9b9`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1ade9b9), [`9f08654`](https://github.com/bukanpeneliti/opencode-agy-client/commit/9f08654), [`3dc11d5`](https://github.com/bukanpeneliti/opencode-agy-client/commit/3dc11d5))
- Allowed local slash commands (`/agy-status`, `/agy-quota`, `/agy-refresh`) during active cooldowns, persisted each interrupted-turn resume checkpoint, deferred `stdin` `EPIPE` pending-request rejection until ACP process exit so stderr diagnostics surface first, and mapped ACP timeouts to HTTP `504`. ([`0dca83a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0dca83a), [`0e74fe9`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0e74fe9))
- Wired abort signals through `ensureAcpSession`, rejected post-cancel permission and elicitation prompts, disposed unsettled `/compact` processes on timeout or abort, emitted `stream-start` before abort listener registration, mapped JSON-RPC `-32800` and `AbortError` to HTTP `499` `request_cancelled`, and aborted matching in-flight loopback MCP requests on `revokeSession`, HTTP `DELETE`, and typed `notifications/cancelled` without affecting sibling sessions. ([`dee4b4e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/dee4b4e), [`ad44476`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ad44476))

### Code Mode

#### Improvements

- Skipped idle dummy worker warmup on cold runs, cached canonical worker workspace roots, added a plain-JS fast path to TypeScript stripping, sliced windowed `read` ranges directly with CRLF normalization, cached per-server `search` indexes, unified `scrubSecrets` prefix prechecks, and consolidated shared security, pool, schema, and runtime-probe helpers. ([`dd0cd64`](https://github.com/bukanpeneliti/opencode-agy-client/commit/dd0cd64))
- Added IP-pinned keep-alive HTTP(S) agents, cross-origin redirect header stripping, single-pass streaming `grep` and `read` newline scans, `psychoscript` 0.21 `{ signal }` and `call.signal` abort propagation, per-run external `realpath` caching, bounded `ensureToolsFresh` and `search()` stdio connects, and cycle-safe `scrubDeepValue` preserving `Date` and typed arrays. ([`846c2ef`](https://github.com/bukanpeneliti/opencode-agy-client/commit/846c2ef))
- Validated `read` arguments early, rejected binary `webfetch` responses from headers before buffering, and streamlined host helpers. ([`e10a9bf`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e10a9bf))

#### Bug fixes

- Restored post-approval canonical `realpath` and boundary checks for external file access. ([`49ad517`](https://github.com/bukanpeneliti/opencode-agy-client/commit/49ad517))
- Propagated abort signals through Code Mode stdio calls (sending `notifications/cancelled`), proxied `search`, and pending `permission.assert` checks, and aborted in-flight waiters ahead of capability revocation. ([`ad44476`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ad44476))

### Subagents

#### Improvements

- Parallelized child-directory canonicalization during active-run reconciliation, bounded `agentCatalogCache`, deduplicated permission resource checks, and factored shared sync and async resource-path helpers. ([`1cd80fe`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1cd80fe))
- Merged child shell policy checks into one async-memoized traversal, cached per-parent filtered subagent catalogs, serialized interrupted-run storage updates, prevented transient `agent.list` failures from revoking active runs, and fixed `waitForChild` final context fetches with abortable sleeps. ([`27da99a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/27da99a))

#### Bug fixes

- Fixed active-run reconciliation, hardened symlink checks and background restore, and closed subagent guardrail and lifecycle gaps. ([`58bd222`](https://github.com/bukanpeneliti/opencode-agy-client/commit/58bd222), [`629b005`](https://github.com/bukanpeneliti/opencode-agy-client/commit/629b005), [`d78f6b9`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d78f6b9))
- Preserved active subagent runs across ACP process resets, capability rotations, exits, and non-revert history resets, continued session event handling if `subagentBroker.handleEvent` throws, and returned a completed notice when cancellation races with `run.succeeded`. ([`dee4b4e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/dee4b4e))

## 0.12.3 - 2026-12-26

### Highlights

- **Code Mode External-Path Permission Gating**: Allows Code Mode `read`, `glob`, and `grep` to access paths outside the workspace when OpenCode V2 `external_directory` and tool permissions permit, keeping relative paths workspace-anchored, hard-blocking sensitive files, and canonicalizing Windows 8.3 paths. ([`18d8e6f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/18d8e6f), [`5e32e8d`](https://github.com/bukanpeneliti/opencode-agy-client/commit/5e32e8d))
- **Live Quota Cooldown Recovery and Reload Continuity**: Clears stale per-group quota cooldowns when fresh `agy usage` shows recovered quota, re-injects lost instructions after silent native compaction, preserves skill titles across reloads, and detaches reloaded non-`agy-client` subagents cleanly. ([`4329ae6`](https://github.com/bukanpeneliti/opencode-agy-client/commit/4329ae6), [`e106901`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e106901), [`b71e208`](https://github.com/bukanpeneliti/opencode-agy-client/commit/b71e208), [`e7e35c2`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e7e35c2))
- **Bridge, Code Mode, and UI Performance Upgrades**: Shards session event queues, defers Code Mode prewarming, decays burst workers to 2 idle processes, optimizes `grep`/`read` and async subagent path checks, deduplicates TUI and Rune quota refreshes, and updates recommended requirements to `agy` 1.6.4+. ([`a1d7dbd`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a1d7dbd), [`27b6562`](https://github.com/bukanpeneliti/opencode-agy-client/commit/27b6562), [`e2c086b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e2c086b), [`365663d`](https://github.com/bukanpeneliti/opencode-agy-client/commit/365663d), [`cbf5854`](https://github.com/bukanpeneliti/opencode-agy-client/commit/cbf5854))
- **Search-Pattern and Permission Guard Fixes**: Exempts search patterns and fallback UI titles from false-positive sensitive-path and shell save-pattern blocks while keeping secret-file globs blocked and mapping ACP `grep`/`glob` permission metadata accurately. ([`8814aa6`](https://github.com/bukanpeneliti/opencode-agy-client/commit/8814aa6), [`e297977`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e297977), [`f3eea25`](https://github.com/bukanpeneliti/opencode-agy-client/commit/f3eea25))

### Provider

#### Improvements

- Sharded session bus event handling onto per-session queues (with ordered parent/child pairing on forks), deferred Code Mode runtime prewarming to first bridge use, overlapped startup binary discovery with hook registration, persisted a 24-hour cooldown for scheduled orphan storage sweeps, parallelized `runPrep` instruction lookups and async binary PATH probing, and optimized trailing-user extraction, copy-on-write prompt sanitization, tool-chunk streaming, and ACP `-32002` (`404`) error classification. ([`a1d7dbd`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a1d7dbd))
- Deduplicated TUI quota entry cloning and startup hydration refreshes, removed unused Rune composer pill alert and timezone-offset recomputation, and deduplicated same-route and in-flight Rune quota refreshes. ([`365663d`](https://github.com/bukanpeneliti/opencode-agy-client/commit/365663d))
- Cached short-lived `resolveSkillDirectory` stat checks for `opencode-skill` `list` calls and reused canonicalized worktree paths across `worktree_remove` validation steps. ([`e2c086b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e2c086b))
- Updated recommended documented requirements to `agy` 1.6.4+ and OpenCode v2.6.7+. ([`cbf5854`](https://github.com/bukanpeneliti/opencode-agy-client/commit/cbf5854))

#### Bug fixes

- Re-injected lost custom agent and file instructions after silent native compaction, preserved instructions and skill titles across reloads, raised fresh reload handoff context to 256,000 characters, and hardened `session/resume` retry handling. ([`e106901`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e106901), [`e868b03`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e868b03), [`b71e208`](https://github.com/bukanpeneliti/opencode-agy-client/commit/b71e208))
- Exempted search-pattern arguments (`rg`, `grep`, `egrep`, `fgrep`, `findstr`, `Select-String`, `git grep`) from shell save-pattern path checks while keeping target paths, file flags, and dangerous flags enforced. ([`f3eea25`](https://github.com/bukanpeneliti/opencode-agy-client/commit/f3eea25))
- Cleared stale per-group quota cooldowns when fresh `agy usage` data shows remaining quota across all windows (with a throttled pre-refusal check on `doStream` and `/btw` and structured `cooldowns` in `AgyRpc.status`), preserving the 60-second floor, 24-hour cap, and global or ToS block isolation. ([`4329ae6`](https://github.com/bukanpeneliti/opencode-agy-client/commit/4329ae6))

### Code Mode

#### Improvements

- Gated Code Mode `read`, `glob`, and `grep` access outside the workspace behind OpenCode V2 `external_directory` and tool permissions (without `save`), keeping relative paths anchored to the workspace, hard-blocking sensitive paths, and re-verifying canonical `realpath` boundaries in both worker and host. ([`18d8e6f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/18d8e6f))
- Decayed warm-worker burst depth back to 2 idle workers when active workspace executions drop to zero, pre-checked multiline `grep` matches before line splitting, bounded `read` newline indexing to the requested window, and skipped redundant pretty-printing for primitive results. ([`27b6562`](https://github.com/bukanpeneliti/opencode-agy-client/commit/27b6562))

#### Bug fixes

- Probed stdio MCP tool annotations accurately and hardened Code Mode tool validation and error handling. ([`94d10bf`](https://github.com/bukanpeneliti/opencode-agy-client/commit/94d10bf))
- Broke warm-worker selection ties deterministically by monotonic spawn sequence and canonicalized Windows 8.3 short paths with `fs.realpath.native` on external-path boundaries and targets. ([`5e32e8d`](https://github.com/bukanpeneliti/opencode-agy-client/commit/5e32e8d))

### Subagents

#### Improvements

- Switched `evaluatePermission` and `beforeTool` file-path checks to async `resolveResourcePathAsync` and skipped redundant second parent revalidation when `permission.assert` auto-allows without prompting the user. ([`e2c086b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e2c086b))

#### Bug fixes

- Detached reloaded non-`agy-client` subagents cleanly and hardened subagent reload resume and disposal barriers. ([`e7e35c2`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e7e35c2), [`b6f5f33`](https://github.com/bukanpeneliti/opencode-agy-client/commit/b6f5f33))
- Exempted `grep` patterns, `websearch` queries, and fallback UI titles from subagent filesystem-path checks while blocking secret-file globs, mapping ACP `grep`/`glob` permissions with structured metadata, and keeping unknown-path title fallbacks out of auto-allow. ([`8814aa6`](https://github.com/bukanpeneliti/opencode-agy-client/commit/8814aa6), [`e297977`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e297977))

## 0.12.2 - 2026-12-24

### Highlights

- **OpenCode /btw Side Questions and Warm ACP Slots**: Adds OpenCode `/btw` side-question support through `session.generate` in isolated `agy acp` processes, parks clean catalog probes and `/btw` processes in 90-second warm slots, and preserves elicitation question forms across warm handoffs. ([`734dcab`](https://github.com/bukanpeneliti/opencode-agy-client/commit/734dcab), [`9a52e60`](https://github.com/bukanpeneliti/opencode-agy-client/commit/9a52e60), [`3f07c0a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/3f07c0a), [`7ece429`](https://github.com/bukanpeneliti/opencode-agy-client/commit/7ece429))
- **Redesigned Antigravity Settings UI**: Redesigns Antigravity Settings in Rune Desktop and TUI with per-server MCP switches in Desktop, MCP toggle pickers in TUI, streamlined settings rows, and cooldown-aligned Rune quota polling sleep. ([`4436fef`](https://github.com/bukanpeneliti/opencode-agy-client/commit/4436fef), [`461b2a4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/461b2a4), [`b6eb935`](https://github.com/bukanpeneliti/opencode-agy-client/commit/b6eb935))
- **Faster Code Mode Workers and Tool Discovery**: Extends Code Mode warm-worker idle TTL to 300 seconds, switches TTL-expired OpenCode tool-list refreshes to stale-while-revalidate, adds static-prefix glob walks, memoizes virtual tool catalogs, and raises MCP tool descriptions to 4,096 characters. ([`53cb635`](https://github.com/bukanpeneliti/opencode-agy-client/commit/53cb635), [`97484de`](https://github.com/bukanpeneliti/opencode-agy-client/commit/97484de), [`89a5cbd`](https://github.com/bukanpeneliti/opencode-agy-client/commit/89a5cbd))
- **Restart-Safe Subagent Reconciliation and Guardrails**: Reconciles busy child subagents across restarts via `time.busy`/`time.idle`, parallelizes startup hydration before hook registration, blocks flattened `opencode_session`/`opencode-session` child tools, and removes forwarded ACP slash commands. ([`066851c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/066851c), [`53cb635`](https://github.com/bukanpeneliti/opencode-agy-client/commit/53cb635), [`97484de`](https://github.com/bukanpeneliti/opencode-agy-client/commit/97484de), [`1a99c0a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1a99c0a))

### Provider

#### Improvements

- Added OpenCode `/btw` side-question support through `session.generate`, running each side question in an isolated ephemeral `agy acp` process with idle fork reuse, bounded mid-turn handoff, queue and timeout limits, and permission cancellation. ([`734dcab`](https://github.com/bukanpeneliti/opencode-agy-client/commit/734dcab))
- Removed forwarded ACP slash commands so native Antigravity commands pass through as normal prompt text while OpenCode built-in commands stay native. ([`1a99c0a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1a99c0a))
- Redesigned Antigravity Settings in Rune Desktop and TUI with per-server MCP switches in Desktop, MCP toggle pickers in TUI, and streamlined settings rows. ([`4436fef`](https://github.com/bukanpeneliti/opencode-agy-client/commit/4436fef))
- Added warm single-entry ACP process handoff from catalog probes (90-second idle TTL), asynchronous cached `agy` binary resolution (`.exe`-first PATH pass on Windows), and aligned inline media attachment limits (20 MiB per item, 30 MiB total). ([`9a52e60`](https://github.com/bukanpeneliti/opencode-agy-client/commit/9a52e60))
- Added bounded `SKILL.md` body and companion-listing caches (128 entries, keyed by realpath, mtime, and size) and deduplicated `quota_updated` broadcasts by snapshot identity while keeping HTTP `200` responses intact. ([`53cb635`](https://github.com/bukanpeneliti/opencode-agy-client/commit/53cb635), [`c7f0033`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c7f0033))
- Parked clean `/btw` `agy acp` processes in a single-entry 90-second warm slot keyed by session, workspace, and auth identity, and memoized prompt fingerprinting across prior and effective passes with guarded WeakMaps. ([`7ece429`](https://github.com/bukanpeneliti/opencode-agy-client/commit/7ece429))
- Aligned Rune Desktop periodic quota sleep to active cooldown expiry (250 ms buffer, 1-second floor, capped at 300 seconds) while keeping polling paused during active blocks. ([`b6eb935`](https://github.com/bukanpeneliti/opencode-agy-client/commit/b6eb935))

#### Bug fixes

- Advertised elicitation support on catalog probe processes so parked warm ACP sessions preserve interactive question forms after handoff. ([`3f07c0a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/3f07c0a))
- Fixed the Rune Desktop Code Mode settings footer to state that changes apply to new sessions, removed unused UI and script helpers, and refreshed the TUI settings screenshot. ([`461b2a4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/461b2a4))

### Code Mode

#### Improvements

- Added static-prefix directory walks with compiled glob matchers in `code-mode-mcp`, memoized virtual tool definitions and search catalogs, raised MCP tool description limits to 4,096 characters, advertised `fetch` `signal` and `arrayBuffer()` support, and unified reserved MCP server name sets. ([`53cb635`](https://github.com/bukanpeneliti/opencode-agy-client/commit/53cb635))
- Switched TTL-expired OpenCode tool-list refreshes to stale-while-revalidate and re-armed active-workspace warm-worker idle timers on proxied MCP refreshes. ([`97484de`](https://github.com/bukanpeneliti/opencode-agy-client/commit/97484de))
- Extended the Code Mode warm-worker idle TTL from 60 seconds to 300 seconds to preserve warm hits across multi-minute turns and subagent waits. ([`89a5cbd`](https://github.com/bukanpeneliti/opencode-agy-client/commit/89a5cbd))

### Subagents

#### Improvements

- Switched `waitForChild` to sequential `session.get` with stamp-gated `session.context` fetches and a single-pass reverse assistant scan. ([`53cb635`](https://github.com/bukanpeneliti/opencode-agy-client/commit/53cb635))
- Parallelized startup hydration storage reads across reload-cancelled, workspace, and legacy interrupted-run records and removed the unused `ctx.session.active` reconciliation branch. ([`97484de`](https://github.com/bukanpeneliti/opencode-agy-client/commit/97484de))

#### Bug fixes

- Blocked flattened `opencode_session` and `opencode-session` tool names and prefixes inside subagent child runs. ([`53cb635`](https://github.com/bukanpeneliti/opencode-agy-client/commit/53cb635))
- Reconciled busy child subagents across restarts using `time.busy`/`time.idle` without requiring `ctx.session.active`, awaited startup hydration before registering hooks, and serialized interrupted subagent restore ahead of parent turn resume. ([`066851c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/066851c))

## 0.12.1 - 2026-12-23

### Highlights

- **Custom Agent Prompts via ACP systemPrompt**: Sends initial custom primary agent instructions via ACP `systemPrompt.append` (up to 64 KB) so untitled session titles derive from the user request, and re-applies prompts on agent or edit changes. ([`2497c71`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2497c71), [`d57e941`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d57e941))
- **Session Bridge and Read-Only Subagent Hardening**: Persists read-only child flags across reloads, guards idle child retirement, persists cooldown identity across restarts, skips native `/compact` on unresumable fallbacks, and hardens fork title inheritance and restart flush notices. ([`d57e941`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d57e941))

### Provider

#### Bug fixes

- Moved initial custom primary agent instructions into ACP `systemPrompt.append` on `session/new` and agent-changed resume or fork turns so `agy acp` derives untitled session titles from the user request, while keeping the user-block fallback when append is unsupported and omitting `opencode-subagent` wrapper guidance when the subagent bridge is unattached. ([`2497c71`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2497c71), [`d57e941`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d57e941))
- Raised the custom agent prompt cap from 16 KB to 64 KB, persisted `systemPromptAppendedAgent` and agent prompt hashes across resume, fork, compaction, and prompt edits, and forwarded `agent` in the session context hook only when `input.agent` is non-empty. ([`2497c71`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2497c71), [`d57e941`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d57e941))
- Persisted cooldown identity across restarts so credential switches clear stale breakers and uncached connection switches clear stale model catalogs, and skipped native `/compact` when `ensureAcpSession` falls back to a fresh session. ([`d57e941`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d57e941))
- Keyed the resolved OpenCode skills cache by working directory for moved sessions, inherited parent title state on fork with per-session auto-title tracking and delete/rename race protection, and prepended deferred restart notices onto buffered background result flushes. ([`d57e941`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d57e941))

### Subagents

#### Bug fixes

- Persisted `readOnly` on `pendingReloadRuns`, included pending reload entries in `isReadOnlyChildSession`, hydrated sticky read-only child flags from subagent metadata during turn preparation, and re-checked busy, prep, restart-wait, and batch-flush state under the session lock in `retireIdleChildSession`. ([`d57e941`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d57e941))

## 0.12.0 - 2026-12-23

### Highlights

- **Code Mode Live Cards and Worker Reuse**: Reuses clean Code Mode workers across runs (up to 50 runs or 256 MB RSS), streams live inner tool cards under `execute` and `codemode_search`, formats MCP tools as dotted `server.tool` chips, and upgrades `psychoscript` to `0.21` with `fetch` `AbortSignal`. ([`0d60f1d`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0d60f1d), [`6a7bbf1`](https://github.com/bukanpeneliti/opencode-agy-client/commit/6a7bbf1), [`75a0b31`](https://github.com/bukanpeneliti/opencode-agy-client/commit/75a0b31))
- **Subagent Session Chips and Live Batch Progress**: Renders waiting, suppressed, and batch-flush notices as structured blockquotes with clickable `ses_...` session chips across Mobile, Web, Rune Desktop, and TUI, hides the internal batch-flush card, and reports exact finished and running counts. ([`c3bd29f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c3bd29f), [`2e696d3`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2e696d3), [`4530db2`](https://github.com/bukanpeneliti/opencode-agy-client/commit/4530db2), [`97822f2`](https://github.com/bukanpeneliti/opencode-agy-client/commit/97822f2))
- **Reload Stream Settling and Restart Continuity**: Settles active ACP streams with `AbortError` on `opencode reload`, reconciles live subagents across restarts, holds restart-resume turns while owned subagents finish, and aligns `delivery: "steer"` pivots to tool-batch boundaries. ([`94150d7`](https://github.com/bukanpeneliti/opencode-agy-client/commit/94150d7), [`8f46260`](https://github.com/bukanpeneliti/opencode-agy-client/commit/8f46260), [`f76601b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/f76601b))
- **OpenCode 2.6.7, Node 22+, and Faster Scrubbing**: Updates `@opencode/plugin` to `^2.6.7` for `agy` `1.6.2`, lowers `engines.node` to `>=22`, defers Rune cold-boot update checks, and speeds up Code Mode path scanning, globbing, and secret scrubbing. ([`59b0639`](https://github.com/bukanpeneliti/opencode-agy-client/commit/59b0639), [`fc2da86`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fc2da86), [`923e95c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/923e95c), [`e000bda`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e000bda))

### Provider

#### Improvements

- Aligned plugin reload, resumed, and stopped status notices to structured blockquotes while keeping legacy plain reload strings recognized across upgrades. ([`4530db2`](https://github.com/bukanpeneliti/opencode-agy-client/commit/4530db2))
- Reused value-matched OpenCode skill signatures across live turns and hashed inline skill content in instruction cache keys so multi-megabyte skill bodies stay out of `Map` keys. ([`d36252a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d36252a))
- Lowered `engines.node` in `package.json` from `>=24` to `>=22` to match the Node 22+ runtime baseline and added bug-report template version checks to release automation. ([`59b0639`](https://github.com/bukanpeneliti/opencode-agy-client/commit/59b0639))
- Updated `@opencode/plugin` to `^2.6.7`, batched pre-dispatch session IPC reads, and synced documentation for OpenCode `2.6.7` and `agy` `1.6.2`. ([`1139a28`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1139a28), [`f76601b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/f76601b), [`e000bda`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e000bda))
- Switched forwarded MCP tool display names to dotted `server.tool` chips matching OpenCode's native MCP card format. ([`0d60f1d`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0d60f1d))

#### Bug fixes

- Canonicalized parent directories when tracking missing rule files across symlinked paths. ([`b721570`](https://github.com/bukanpeneliti/opencode-agy-client/commit/b721570))
- Clarified suppressed background subagent status notices to explain plugin reloads, active runs, and duplicate updates directly. ([`3644342`](https://github.com/bukanpeneliti/opencode-agy-client/commit/3644342))
- Deferred Rune cold-boot automatic update checks until the local server reports connected and live, and silenced background auto-check error toasts while keeping manual update errors visible. ([`fc2da86`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fc2da86))
- Settled active ACP turn streams with `AbortError` on `opencode reload` (`location.shutdown`) to prevent stuck `running` turns, deferred `delivery: "steer"` pivots to tool-batch boundaries (`NEXT_INVOCATION` semantics), and stopped emitting prior context-window counts on zero-LLM local status replies. ([`5c1be6e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/5c1be6e), [`8f46260`](https://github.com/bukanpeneliti/opencode-agy-client/commit/8f46260))

### Code Mode

#### Improvements

- Tracked idle warm-worker termination asynchronously during `revokeSession` so session resets return immediately while `dispose()` still drains process cleanup. ([`9984fd4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/9984fd4))
- Pre-warmed the standby worker `runCodeMode` tool path with zero stdout, switched `redactMultilineSecrets` to whole-string redaction with a newline-count parity fallback, and cached Code Mode tool search indexing and schema summaries. ([`beb76c7`](https://github.com/bukanpeneliti/opencode-agy-client/commit/beb76c7))
- Optimized sensitive-path scanning (`isSensitiveRelativePath`), query-parameter redaction, `Bearer` pre-gating, and unchanged-text `redactMultilineSecrets` fast paths with differential parity tests. ([`f4d8c3e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/f4d8c3e))
- Accelerated `scrubSecrets` prefix matching and case-insensitive glob scanning, and handled parallel MCP cancellation cleanly across concurrent tool calls. ([`923e95c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/923e95c))
- Reused warm Code Mode workers across clean foreground runs (up to 50 runs or 256 MB RSS, with burst pool depth up to 6 and fresh `psychoscript` `Runtime` per script), streamlined worker prewarm, added `glob` `sortBy: "none"` early-stop scanning, and recovered canonical parent paths on missing-file checks. ([`bd8bfa7`](https://github.com/bukanpeneliti/opencode-agy-client/commit/bd8bfa7), [`0d60f1d`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0d60f1d))
- Switched bridge Code Mode results to compact JSON (and raised the host MCP pretty-print threshold to `16_000` bytes), added TypeScript-style `signature` summaries to compact `search()` items, and enriched failure diagnostics with `failedCall` (`Failed call:`) and missing-global suggestions. ([`0d60f1d`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0d60f1d))
- Mapped outer Code Mode calls to `execute` (with scrubbed, 8 KB-capped `code` for the `</>` code viewer), streamed up to 10 live inner tool cards per foreground run, and mapped inner `search()` calls to `codemode_search` for native `Loaded <ns> tools` and `Searched tools <query>` rows. ([`0d60f1d`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0d60f1d), [`6a7bbf1`](https://github.com/bukanpeneliti/opencode-agy-client/commit/6a7bbf1))
- Upgraded `psychoscript` to `0.21` and added `AbortSignal` support to Code Mode's read-only `fetch(url, { signal })`. ([`75a0b31`](https://github.com/bukanpeneliti/opencode-agy-client/commit/75a0b31))

#### Bug fixes

- Surfaced the substantive Node.js `Error` line (scrubbed and capped) when Code Mode workers or stdio MCP proxies exit unexpectedly, and verified runtime dependency imports before syncing `src/` in `scripts/sync-live.mjs`. ([`e756ebc`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e756ebc))

### Subagents

#### Improvements

- Hid the internal batch-flush timeline card, replaced the 120-second mid-batch flush timer with an idle-drain grace hook when the last active sibling finishes, and updated the waiting notice to report exact finished and running task counts. ([`c3bd29f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c3bd29f))
- Rendered background-task waiting, suppressed, and batch-flush notices as structured blockquotes with a blank blockquote line before up to 5 native clickable `ses_...` session chips across Mobile, Web, Rune Desktop, and TUI (falling back to escaped, 60-code-point-truncated plain titles when no valid session ID is present). ([`2e696d3`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2e696d3), [`4530db2`](https://github.com/bukanpeneliti/opencode-agy-client/commit/4530db2), [`97822f2`](https://github.com/bukanpeneliti/opencode-agy-client/commit/97822f2))

#### Bug fixes

- Reconciled live subagent runs across restarts, hardened parallel permission prompts, blocked flattened `opencode_worktree`/`opencode_subagent`/`opencode_delegate` child tool names, and updated reused child session titles and metadata. ([`94150d7`](https://github.com/bukanpeneliti/opencode-agy-client/commit/94150d7), [`5c1be6e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/5c1be6e))
- Persisted reload-cancelled child suppression across reloads, stripped superseded `cancelled` notices, and held restart-resume turns at `subagent_restart_waiting` while owned subagents finish. ([`8f46260`](https://github.com/bukanpeneliti/opencode-agy-client/commit/8f46260))
- Reconciled active child runs before firing deferred restart-resume fallbacks, and tightened subagent shell guard parsing for `-e` search flags, `--` end-of-options markers, quoted fragments, and `Start-Process -FilePath` targets. ([`f76601b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/f76601b))

## 0.11.0 - 2026-12-21

### Highlights

- **Desktop Quota Pill Modes and Rune Polish**: Adds `auto`, `always`, and `off` modes for `gui.quotaPill` (default `auto`), coalesces same-server Rune quota fetches across sessions, pins the update badge in Side-Tabs layout, and fixes stale server-key matching and TUI timer cleanup. ([`0f696df`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0f696df), [`63fc938`](https://github.com/bukanpeneliti/opencode-agy-client/commit/63fc938), [`ac9186b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ac9186b), [`204f039`](https://github.com/bukanpeneliti/opencode-agy-client/commit/204f039), [`ac2403f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ac2403f))
- **Restart Continuity and Permission Dock Metadata**: Preserves native OpenCode restart continuity on shutdown, enforces one-shot ACP permission options, attaches edit diff and `metadata.input` payloads for the desktop permission dock, and restores OpenCode `2.6.5+` stop finishes. ([`631f846`](https://github.com/bukanpeneliti/opencode-agy-client/commit/631f846), [`e826bf2`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e826bf2), [`785cb42`](https://github.com/bukanpeneliti/opencode-agy-client/commit/785cb42), [`ba84c65`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ba84c65))
- **Faster Code Mode, Scrubbing, and Session Setup**: Pre-warms `psychoscript` `Runtime.make` inside standby workers, speeds up file walking and single-pass secret scrubbing, adds head-and-tail truncation on large outputs, and adds SWR quota RPCs with parallelized startup. ([`84d6ae5`](https://github.com/bukanpeneliti/opencode-agy-client/commit/84d6ae5), [`1dc5186`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1dc5186), [`c4b236f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c4b236f), [`0b1c4ff`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0b1c4ff), [`04efa60`](https://github.com/bukanpeneliti/opencode-agy-client/commit/04efa60))
- **Streamlined Docs and Leaner npm Package**: Rewrites [README.md](https://github.com/bukanpeneliti/opencode-agy-client/blob/main/README.md) with Quick start up front, syncs [docs/advanced.md](https://github.com/bukanpeneliti/opencode-agy-client/blob/main/docs/advanced.md) for `agy 1.6.1` and OpenCode Web `2.6.6+`, and excludes build-only Rune helper sources from the npm package. ([`d413eba`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d413eba), [`df1f65f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/df1f65f), [`f9b1dd9`](https://github.com/bukanpeneliti/opencode-agy-client/commit/f9b1dd9), [`25c25ab`](https://github.com/bukanpeneliti/opencode-agy-client/commit/25c25ab))

### Provider

#### Improvements

- Added `auto`, `always`, and `off` modes for the Rune Desktop quota pill (`gui.quotaPill`, default `auto`, migrating legacy `true` to `auto` and `false` to `off`) and added quota pill search keywords in Settings. ([`0f696df`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0f696df), [`df1f65f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/df1f65f))
- Preserved native OpenCode restart continuity on shutdown so active sessions resume cleanly across server restarts. ([`631f846`](https://github.com/bukanpeneliti/opencode-agy-client/commit/631f846))
- Attached ACP edit diff metadata and `metadata.input` payloads to permission prompts for the OpenCode desktop permission dock, and pre-capped ACP edit diffs before line formatting and secret scrubbing. ([`e826bf2`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e826bf2), [`785cb42`](https://github.com/bukanpeneliti/opencode-agy-client/commit/785cb42), [`d42a397`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d42a397))
- Sped up session preparation, ACP streaming, and secret scrubbing with incremental NDJSON buffering, SWR quota RPCs, parallelized startup and MCP/skill prep, async native rules and skill loading, structural prompt fingerprint caching, a 5 s negative cache for missing CLI binaries, surrogate-safe head-and-tail tool output truncation, single-pass `scrubSecrets` regexes, and cached query-parameter checks. ([`04efa60`](https://github.com/bukanpeneliti/opencode-agy-client/commit/04efa60), [`c4b236f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c4b236f), [`b452821`](https://github.com/bukanpeneliti/opencode-agy-client/commit/b452821), [`b6a517b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/b6a517b), [`c558b1a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c558b1a), [`b439ec7`](https://github.com/bukanpeneliti/opencode-agy-client/commit/b439ec7), [`2553129`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2553129), [`1dc5186`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1dc5186))
- Rewrote [README.md](https://github.com/bukanpeneliti/opencode-agy-client/blob/main/README.md) for faster onboarding, synced [docs/advanced.md](https://github.com/bukanpeneliti/opencode-agy-client/blob/main/docs/advanced.md) and bug-report templates for `agy 1.6.1` and OpenCode Web `2.6.6+`, verified `README.md` `#version` pins, and excluded build-only `src/rune-helpers-entry.ts` and `src/gui-helpers.ts` from the npm tarball. ([`d413eba`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d413eba), [`f9b1dd9`](https://github.com/bukanpeneliti/opencode-agy-client/commit/f9b1dd9), [`25c25ab`](https://github.com/bukanpeneliti/opencode-agy-client/commit/25c25ab), [`ac2403f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ac2403f), [`df1f65f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/df1f65f), [`6ff549a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/6ff549a))

#### Bug fixes

- Restored `unified: "stop"` finishes on cancelled, disposed, and internal subagent batching turns so OpenCode `2.6.5+` settles cleanly without `provider.invalid-output` errors. ([`ba84c65`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ba84c65))
- Coalesced same-server Rune quota RPCs across sessions, gated startup and disabled-pill background polling, pinned the update badge in Side-Tabs layout (`alwaysInTitlebar: true`), gated server-key matching when the origin server is inactive, dropped the stale `quotaServerKey` fallback in notifications, deduplicated Rune/TUI state updates, and cleaned up closed TUI dialog copy timers. ([`63fc938`](https://github.com/bukanpeneliti/opencode-agy-client/commit/63fc938), [`ac9186b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ac9186b), [`204f039`](https://github.com/bukanpeneliti/opencode-agy-client/commit/204f039), [`ac2403f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ac2403f))
- Enforced one-shot ACP permission options so ACP prompts never persist unexpected allow-always choices. ([`e826bf2`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e826bf2))
- Sanitized canonical v2 embedded tool parts on non-ACP compaction hooks, scrubbed structured tool outputs via `scrubDeepValue`, and memoized non-ACP sanitization. ([`32052ec`](https://github.com/bukanpeneliti/opencode-agy-client/commit/32052ec), [`aca994a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/aca994a))

### Code Mode

#### Improvements

- Pre-warmed `psychoscript` and `Runtime.make` compile/execute paths inside standby workers, switched runtime checks to a cached lazy async probe, and dropped the unused Code Mode env key. ([`51395c5`](https://github.com/bukanpeneliti/opencode-agy-client/commit/51395c5), [`35be4ef`](https://github.com/bukanpeneliti/opencode-agy-client/commit/35be4ef), [`2bc8bf2`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2bc8bf2), [`56dc977`](https://github.com/bukanpeneliti/opencode-agy-client/commit/56dc977), [`84d6ae5`](https://github.com/bukanpeneliti/opencode-agy-client/commit/84d6ae5), [`6ff549a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/6ff549a))
- Sped up safe file walks, glob/path checks, `readTool` line-window slicing, HTML conversion, and PEM/URL/prefix secret scans, preserved head and tail on large UTF-8 background results, and isolated MCP cache invalidation from unrelated OpenCode list caches. ([`0b1c4ff`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0b1c4ff), [`6461bba`](https://github.com/bukanpeneliti/opencode-agy-client/commit/6461bba), [`01833b1`](https://github.com/bukanpeneliti/opencode-agy-client/commit/01833b1), [`48c7c17`](https://github.com/bukanpeneliti/opencode-agy-client/commit/48c7c17))

### Subagents

#### Improvements

- Used head-and-tail UTF-8 truncation for subagent background outputs and a strip-only visibility check on background completion. ([`04efa60`](https://github.com/bukanpeneliti/opencode-agy-client/commit/04efa60), [`d3fb8ba`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d3fb8ba))

## 0.10.1 - 2026-12-20

### Highlights

- **OpenCode 2.6.5 Empty-Stop Protection**: Prevents synthetic continuation loops in OpenCode `2.6.5` by emitting plain-language local-status stop notices and stripping flushed background results from handoff inputs. ([`a9ab548`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a9ab548), [`31d66a0`](https://github.com/bukanpeneliti/opencode-agy-client/commit/31d66a0))
- **Faster History Hashing and Code Mode Scrubbing**: Inlines `providerOptions` skipping in `canonicalJsonInner` (~1.48x faster heavy tool-output hashing), removes slow whole-text LF scrubbing in Code Mode, and scrubs `webfetch` once per format. ([`98e94bf`](https://github.com/bukanpeneliti/opencode-agy-client/commit/98e94bf), [`d931003`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d931003))
- **POSIX `agy` Discovery, Code Mode Output, and Docs**: Adds Homebrew and Linuxbrew `agy` fallbacks with `opencode service set env AGY_BIN` guidance, pretty-prints large spilled Code Mode JSON payloads, and simplifies [README.md](https://github.com/bukanpeneliti/opencode-agy-client/blob/main/README.md) for users. ([`c6c401c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c6c401c), [`2419691`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2419691), [`31d66a0`](https://github.com/bukanpeneliti/opencode-agy-client/commit/31d66a0))

### Provider

#### Improvements

- Added `$HOMEBREW_PREFIX/bin/agy` and `/home/linuxbrew/.linuxbrew/bin/agy` POSIX fallbacks, expanded `binaryCacheKey` with platform-aware `PATHEXT`, `HOME`/`USERPROFILE`, and `LOCALAPPDATA`/`HOMEBREW_PREFIX`, and added `opencode service set env AGY_BIN <path>` guidance to missing-`agy` messages. ([`c6c401c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c6c401c))
- Folded plain-object `providerOptions` omission into loop-based `canonicalJsonInner` in `src/prompt-guard.ts` to eliminate deep clones during heavy tool-output fingerprinting (~1.48x faster with identical digests), and extracted shared quota Markdown table formatting in `src/binary.ts`. ([`98e94bf`](https://github.com/bukanpeneliti/opencode-agy-client/commit/98e94bf), [`d931003`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d931003))
- Streamlined [README.md](https://github.com/bukanpeneliti/opencode-agy-client/blob/main/README.md) for end users (inline GIF preview for npm and GitHub, clear subagent wording, `@latest` install option, and official ACP links) and moved technical environment, `@slkiser/opencode-quota`, and binary resolution details to [docs/advanced.md](https://github.com/bukanpeneliti/opencode-agy-client/blob/main/docs/advanced.md). ([`2419691`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2419691), [`d931003`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d931003))

#### Bug fixes

- Prevented OpenCode `2.6.5` `EmptyResponse` continuation loops by emitting concise plain-language local-status stop notices for suppressed, buffered, flushed, declined-permission, and non-aborted disposed turns, and stripping flushed background results from delta and full handoff inputs. ([`a9ab548`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a9ab548), [`31d66a0`](https://github.com/bukanpeneliti/opencode-agy-client/commit/31d66a0))

### Code Mode

#### Improvements

- Aligned LF file reads onto per-line secret scrubbing (removing 2.6x to 3.2x whole-text overhead) and scrubbed `webfetch` responses once per format in `src/code-mode-mcp.mjs`. ([`d931003`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d931003))
- Added 9 KB inline target and `read_file` truncation guidance to Code Mode session instructions and pretty-printed `formatToolResult` JSON above 9,500 bytes (falling back to compact when near the output cap) so spilled output files are line-readable. ([`31d66a0`](https://github.com/bukanpeneliti/opencode-agy-client/commit/31d66a0))

## 0.10.0 - 2026-12-19

### Highlights

- **Dynamic MCP and Plugin Proxying in Code Mode**: Code Mode discovers and proxies connected OpenCode MCP servers and plugin namespaces automatically via `ctx.tool.list()`, with permission prompts for non-read-only calls. ([`396559a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/396559a))
- **Live Model Catalog Discovery**: Removes the hardcoded fallback model catalog so the model list stays empty until populated from persisted storage or live `agy acp` discovery (including explicit fallback `authMethod` setups). ([`59b166b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/59b166b))
- **Faster Turns, Startup, Code Mode, and UI**: Parallelizes turn preparation, history hashing, secret scrubbing, and bridge I/O, unifies the Code Mode file walker across Node and Bun, caches lookups, and trims TUI and Rune Desktop overhead. ([`a4a9494`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a4a9494), [`1f05d7c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1f05d7c), [`dca4c10`](https://github.com/bukanpeneliti/opencode-agy-client/commit/dca4c10), [`affedfa`](https://github.com/bukanpeneliti/opencode-agy-client/commit/affedfa))
- **Runtime Version Checks and `/agy-status` Setup Alerts**: Validates Node.js `24+` and Bun `1.4+` binaries with automatic fallback across `PATH`, and hoists actionable setup alerts in `/agy-status`. ([`c9f25fd`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c9f25fd))
- **Cross-Platform CI and Windows Path Reliability**: Adds Linux, macOS, and Windows GitHub Actions verification, fixes Windows 8.3 short-path skill canonicalization, and preserves non-broker subagent auto-resume across restarts. ([`532ccaa`](https://github.com/bukanpeneliti/opencode-agy-client/commit/532ccaa), [`1ad91f3`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1ad91f3), [`d55b7ee`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d55b7ee))

### Upgrade notes

- **Empty `codeMode.mcpAllow` now proxies all connected OpenCode MCP and plugin namespaces minus `codeMode.mcpDeny`.** To restrict Code Mode to specific servers, set an explicit allowlist under **Antigravity Settings → Code Mode: Allowed MCP servers** or add server names to **Code Mode: Denied MCP servers**. ([`396559a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/396559a))

### Provider

#### Improvements

- Removed the hardcoded `FALLBACK_MODELS` catalog from `src/acp-client.ts` and initialized `catalog` to `[]` in `src/session-bridge.ts`, relying on persisted storage and live `agy acp` discovery while allowing explicit fallback `authMethod` settings to trigger catalog probes. ([`59b166b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/59b166b))
- Sped up plugin startup, turn preparation, streaming, summarized history hashing, consecutive user-group hashing, RPC work, secret scrubbing, and skill/worktree/subagent I/O across core paths; isolated Rune Desktop memos, minified `src/rune/helpers.js`, deferred TUI markdown styling, unified polling, and removed dead TUI and GUI helpers. ([`a4a9494`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a4a9494), [`737c4e8`](https://github.com/bukanpeneliti/opencode-agy-client/commit/737c4e8), [`2df97d3`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2df97d3), [`7c015e7`](https://github.com/bukanpeneliti/opencode-agy-client/commit/7c015e7), [`21030f5`](https://github.com/bukanpeneliti/opencode-agy-client/commit/21030f5), [`341207e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/341207e), [`feb7af5`](https://github.com/bukanpeneliti/opencode-agy-client/commit/feb7af5), [`1ae3e3d`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1ae3e3d), [`dca4c10`](https://github.com/bukanpeneliti/opencode-agy-client/commit/dca4c10))
- Added cross-platform GitHub Actions CI (`ubuntu-latest`, `macos-latest`, `windows-latest`), GitHub bug-report issue templates requesting `/agy-status verbose`, expanded npm keywords and [README.md](https://github.com/bukanpeneliti/opencode-agy-client/blob/main/README.md) FAQ and quick-start guidance, and excluded `src/rune/tsconfig.json` from the npm tarball. ([`532ccaa`](https://github.com/bukanpeneliti/opencode-agy-client/commit/532ccaa), [`90c319b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/90c319b), [`3e5195c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/3e5195c), [`1a3af1a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1a3af1a))

#### Bug fixes

- Fixed Windows 8.3 short-path canonicalization in `src/skill-bridge.ts` by switching `fs.realpathSync` calls to `fs.realpathSync.native` so symlink containment checks match `fs.promises.realpath` inside short-path directories. ([`1ad91f3`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1ad91f3))

### Code Mode

#### Improvements

- Dynamically discover and proxy connected OpenCode MCP servers and plugin tool namespaces (such as `darkline`, `browser`, `rune`, `automation`, and OAuth remotes) directly from `ctx.tool.list()`, collapsing dotted sub-namespaces under their root (`browser`), supporting multi-segment calls (`tools.browser.tabs.open`), blocking reserved dotted prefixes (`opencode.session`), and refreshing caches mid-session on `ctx.tool.transform` and `mcp.status.changed`. ([`396559a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/396559a))
- Default empty `codeMode.mcpAllow` to follow all connected OpenCode namespaces minus `codeMode.mcpDeny` (preserving non-empty `mcpAllow` as an explicit allowlist), gate non-read-only OpenCode-registered MCP tool calls fail-closed behind `ctx.permission.assert` (omitting `save`) while keeping read-only subagent children and `StdioMcpProxyClient` fallback strictly read-only, forward `core/mcp-guidance` when Code Mode is enabled, and align TUI and Rune Settings MCP copy. ([`396559a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/396559a))
- Added memoized Node.js `24+` and Bun `1.4+` runtime version validation (`resolveCodeModeRuntimeDiagnostic`) with `PATH` and fallback candidate traversal so an older Node.js binary falls through to a compatible Bun `1.4+` binary or disables Code Mode cleanly with remediation steps. ([`c9f25fd`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c9f25fd))
- Cached Code Mode lookups, DNS checks, and grep work, parallelized workspace scans and guard scrubbing, sped up read redaction, and unified Node and Bun workers onto the batched `readdir` file walker in `src/code-mode-mcp.mjs`. ([`1f05d7c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1f05d7c), [`03445c0`](https://github.com/bukanpeneliti/opencode-agy-client/commit/03445c0), [`7d55fb3`](https://github.com/bukanpeneliti/opencode-agy-client/commit/7d55fb3), [`affedfa`](https://github.com/bukanpeneliti/opencode-agy-client/commit/affedfa))

### Subagents

#### Bug fixes

- Fixed `persistInterruptedTurns()` in `src/session-bridge.ts` so OpenCode-native (non-broker) subagent child sessions running on `agy-client/*` models auto-resume across plugin reloads and service restarts while broker-owned child sessions remain managed by `SubagentBroker`. ([`d55b7ee`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d55b7ee))

### Commands

#### Improvements

- Added hoisted `Setup` alerts in `/agy-status` for missing or invalid `agy` binaries, `agy < 1.5.1`, missing Gemini API keys, and unavailable or incompatible Code Mode runtimes (checked proactively before the first session turn), and preserved `proc.agentVersion` when `AcpProcess.initialize()` fails. ([`c9f25fd`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c9f25fd))

## 0.9.1 - 2026-12-18

### Highlights

- **Faster Code Mode and Session Turns**: Pre-warms single-use Code Mode workers, deduplicates session instructions on resume, skips redundant model config RPCs, and parallelizes turn and startup I/O. ([`1c1b7f0`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1c1b7f0))
- **Reliable Reload and Restart Recovery**: Resumes active Antigravity turns and subagent runs across hot reloads, cascading reloads, and service restarts while keeping user-stopped sessions stopped. ([`fc94839`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fc94839))
- **Subagent Safety and User Documentation**: Lets `agy-client` subagents read their own step outputs, allows non-sensitive shell port variables in URLs, and updates the README guide and desktop/TUI media. ([`30066c4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/30066c4), [`533b4dc`](https://github.com/bukanpeneliti/opencode-agy-client/commit/533b4dc), [`29f3e73`](https://github.com/bukanpeneliti/opencode-agy-client/commit/29f3e73))

### Provider

#### Improvements

- Split static and dynamic session instructions (`KEY_PREFIX.instructionsBase`) so `session/resume` and live turns send only bridge deltas when base instructions stay unchanged, seeded `configOptions` values to skip redundant `session/set_config_option` RPCs, added a 30 s per-directory `manualOpenCodeSkillsCache` invalidated on `config.updated`, cached `fork.sessionID` per session in `model.request`, raised orphan KV sweep page size to `1000`, and parallelized independent startup, MCP setup, and turn reads. ([`1c1b7f0`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1c1b7f0))
- Rewrote `README.md` in plain user-facing language covering all plugin features, updated `docs/advanced.md` and `AGENTS.md`, refreshed `docs/assets/demo.gif`, and added `docs/assets/rune-desktop.png` and `docs/assets/tui.png`. ([`29f3e73`](https://github.com/bukanpeneliti/opencode-agy-client/commit/29f3e73))

#### Bug fixes

- Fixed hot-reload, `/api/location/reload`, cascading-reload, and service-restart hangs by closing deferred shutdown streams on replacement boot or after a 5 s fallback timer, tracking pre-stream and already-disposed turns for auto-resume, merging persisted resume records across cascading reloads, ignoring reload notices during post-save deduplication, serializing startup resume calls, bounding settings queue drain on disposal, and clearing persisted resume state on user stops. ([`fc94839`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fc94839))

### Code Mode

#### Improvements

- Added a pre-warmed single-use standby Node.js worker pool per active workspace (up to 4 workspaces, 60 s idle TTL, microtask refill after first `execute`, torn down on disable, session revocation, or dispose) to cut warm `execute` latency while keeping process isolation. ([`1c1b7f0`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1c1b7f0))

### Subagents

#### Improvements

- Parallelized `session.get` and `session.context` reads in `waitForChild` and reused fetched context on failed or interrupted outcomes. ([`1c1b7f0`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1c1b7f0))

#### Bug fixes

- Preserved active and `awaitingBackground` subagent runs across hot reloads, cascading reloads, and service restarts with a 10-minute TTL while ignoring child shutdown interrupts, requiring prompt dispatch before persistence, and pruning persisted runs when the parent stops. ([`fc94839`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fc94839))
- Allowed `agy-client` child subagents read-only access to their own Antigravity `.system_generated/steps` outputs while keeping edits, other brain directories, sensitive basenames, traversal paths, and non-`agy-client` children denied. ([`30066c4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/30066c4))
- Fixed `isSensitiveResource` URL validation in `src/security.mjs` so non-sensitive shell port-variable placeholders (`$port`, `${PORT}`, `$env:PORT`, `%PORT%`) are allowed in plain `http(s)` URLs while credential userinfo, sensitive variable names, sensitive query parameters, and sensitive paths remain blocked. ([`533b4dc`](https://github.com/bukanpeneliti/opencode-agy-client/commit/533b4dc))

## 0.9.0 - 2026-12-18

### Highlights

- **Rune Desktop GUI and TUI Upgrades**: Exports `./src/rune/plugin.toml` (contract `1.20`) via `./gui-experimental`, removes the legacy Electron GUI, and adds pace-aware quota indicators, Rune model-picker badges, update titlebar pills, and TUI notifications, composer banners, and fuzzy selects. ([`4728690`](https://github.com/bukanpeneliti/opencode-agy-client/commit/4728690), [`d201a3a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d201a3a), [`0aec034`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0aec034), [`38230e8`](https://github.com/bukanpeneliti/opencode-agy-client/commit/38230e8))
- **OpenCode 2.6 and Antigravity 1.6.0 Support**: Adopts OpenCode 2.6 SDK APIs with Rune multi-server isolation and `agy 1.5.31`/`1.6.0` capabilities: server default effort, eager built-in bridges, MCP tool annotations, audio and video forwarding, duplicate-account warnings, and compaction token tracking. ([`e6cab77`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e6cab77), [`d0d0236`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d0d0236), [`ce36a9b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ce36a9b), [`be16170`](https://github.com/bukanpeneliti/opencode-agy-client/commit/be16170))
- **Antigravity Subagents and Uncapped Turns**: Allows non-Orchestrator `agy-client/*` models to run as isolated depth-1 OpenCode subagents, removes the 3-turn ACP concurrency cap, tracks child background jobs through reloads, and preserves active subagent state across session resumes. ([`72f4a41`](https://github.com/bukanpeneliti/opencode-agy-client/commit/72f4a41), [`211b45f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/211b45f), [`cdc5e2f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/cdc5e2f))
- **Code Mode Background Handoff, Wait, and Validation**: Adds `background: true`, `timeout`, `code_wait`, and `code_cancel` for runs up to 900 s, upgrades workers to `psychoscript 0.20` (TypeScript, `ArrayBuffer`, `sessionID`), pre-compiles scripts, validates MCP arguments, and enhances `read`, `glob`, `grep`, and `search`. ([`17132eb`](https://github.com/bukanpeneliti/opencode-agy-client/commit/17132eb), [`d0d0236`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d0d0236), [`e589477`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e589477), [`7919281`](https://github.com/bukanpeneliti/opencode-agy-client/commit/7919281))
- **Safe-Boundary Auto-Steer and Lifecycle Hardening**: Yields running ACP turns cleanly at safe boundaries for queued steer prompts, serializes compaction and fork operations, preserves restart auto-resume across reloads, and hardens ACP teardown, abort propagation, and bridge permissions. ([`cb86092`](https://github.com/bukanpeneliti/opencode-agy-client/commit/cb86092), [`2528293`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2528293), [`211b45f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/211b45f), [`49c8e72`](https://github.com/bukanpeneliti/opencode-agy-client/commit/49c8e72))

### Upgrade notes

- **Legacy Electron Desktop GUI entrypoint was removed.** `./gui-experimental` now exports `./src/rune/plugin.toml` for OpenCode Desktop (Rune) sidecar auto-discovery with no separate install script. Pin `opencode-agy-client@0.8.0` if you still require the legacy Electron Desktop GUI. ([`4728690`](https://github.com/bukanpeneliti/opencode-agy-client/commit/4728690), [`d201a3a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d201a3a))
- **TUI Settings reset shortcut moved to `ctrl+r`.** Inside the `Antigravity: Settings` TUI dialog, press `ctrl+r` to open the Reset all confirmation prompt. ([`72f0cf7`](https://github.com/bukanpeneliti/opencode-agy-client/commit/72f0cf7))

### Provider

#### Improvements

- Adopted `agy 1.5.31` and `1.6.0` capabilities: left `thought_level` unset for server effort defaults and probed default thought levels, marked built-in bridges eager (`_meta.antigravity.eagerMcpServers`) while user MCP servers stay lazy, preserved `_meta.antigravity.systemPrompt.append` across `/compact`, forwarded audio and video attachments with advertised input capabilities, hardened `agy usage --json` parsing and quota error patterns, surfaced `_meta.antigravity.tier.name` in `/agy-status`, and hardened MCP identifier names. ([`e6cab77`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e6cab77), [`ce36a9b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ce36a9b))
- Adopted OpenCode 2.6 SDK and runtime updates: bumped `@opencode/plugin` to `^2.6.3` and `psychoscript` to `^0.20.0`, exposed `experimental.defaultVariant` when default ACP models map to a variant, recorded compaction token usage, reported HTTP 401 `needs_auth`, swept orphan KV keys via `storage.scan`, removed the global 3-turn ACP concurrency cap (`activeTurns` reported directly in `/agy-status`), and documented OpenCode 2.6+ 432k Claude context cap and opt-out in `README.md`. ([`d0d0236`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d0d0236), [`ced6c9c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ced6c9c), [`72f4a41`](https://github.com/bukanpeneliti/opencode-agy-client/commit/72f4a41))
- Added safe-boundary auto-steer for queued steer prompts, cancel-first session teardown, compaction and fork serialization, and live duplicate external-connection warnings (`duplicateConnectionsNotice`) across `/agy-status`, TUI Settings, and Rune Settings. ([`cb86092`](https://github.com/bukanpeneliti/opencode-agy-client/commit/cb86092), [`be16170`](https://github.com/bukanpeneliti/opencode-agy-client/commit/be16170))
- Switched `./gui-experimental` to export `./src/rune/plugin.toml` on Rune contract `1.20` for sidecar auto-discovery, removed the legacy Electron Desktop entrypoint (`src/gui.ts`, `src/gui-experimental.cjs`, `scripts/build-gui.mjs`, `scripts/verify-gui-live.ts`, and `scripts/install-rune-plugin.mjs`), and removed leftover Electron helpers and test stubs, added Rune multi-server state isolation (`Servers.Changed`, `Sessions.RoutedChanged`, `event.serverId` filtering), enabled strict `@ts-check` (`src/rune/tsconfig.json`), and added model-picker quota badges (`Models.SetBadges`), visibility gating, notifications, `I18n` formatters, `opencode-go-quota`-style popover layout with pace sublines, hover `help` tooltips, `Updated HH:MM` feedback on in-place `Refresh quota`, quota refresh on model-picker open, locale/theme-keyed pill memoization, and the titlebar update pill. ([`db25d34`](https://github.com/bukanpeneliti/opencode-agy-client/commit/db25d34), [`4728690`](https://github.com/bukanpeneliti/opencode-agy-client/commit/4728690), [`d201a3a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d201a3a), [`41f44ae`](https://github.com/bukanpeneliti/opencode-agy-client/commit/41f44ae), [`5a39f36`](https://github.com/bukanpeneliti/opencode-agy-client/commit/5a39f36), [`1d5fa65`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1d5fa65), [`f00262b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/f00262b), [`9004696`](https://github.com/bukanpeneliti/opencode-agy-client/commit/9004696), [`d0d0236`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d0d0236), [`0aec034`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0aec034), [`236e7ca`](https://github.com/bukanpeneliti/opencode-agy-client/commit/236e7ca), [`7919281`](https://github.com/bukanpeneliti/opencode-agy-client/commit/7919281))
- Upgraded TUI and shared quota/copy surfaces: switched quota indicators to pace-aware `markdown` palette colors with plain runway estimates, added `attention.notify` alerts, footer gating, themed `<markdown>` dialogs with theme reactivity, copy, paging, and a shared terminal resize listener, non-blocking setup, large fuzzy-searchable selects, home alerts, `session.composer.top` priority banners, durable update notices (`plugin.updated`), and unified plain-English copy across settings, commands, alerts, and dialogs. ([`be8f227`](https://github.com/bukanpeneliti/opencode-agy-client/commit/be8f227), [`d04343c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d04343c), [`63a3aa9`](https://github.com/bukanpeneliti/opencode-agy-client/commit/63a3aa9), [`fdbff39`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fdbff39), [`d0d0236`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d0d0236), [`ec91d54`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ec91d54), [`2b3d476`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2b3d476), [`38230e8`](https://github.com/bukanpeneliti/opencode-agy-client/commit/38230e8))
- Simplified `README.md` for end users, moved technical reference and internals into `docs/advanced.md`, scoped `scripts/bump-version.mjs` README replacements to package specifiers so historical version pins stay intact, added `npm run check:tui` and Rune manifest checks to `scripts/release-check.mjs`, and added `npm run verify:live` (`scripts/live-verify.mjs`) for isolated single-turn live checks. ([`a486eef`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a486eef), [`fdf21d1`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fdf21d1), [`2ce12b1`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2ce12b1), [`37fea96`](https://github.com/bukanpeneliti/opencode-agy-client/commit/37fea96), [`0aec034`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0aec034))

#### Bug fixes

- Propagated RPC aborts through `agy usage` fetch coalescing and server handlers, skipped caching aborted quota runs, recognized OpenCode v2 `native` local-status metadata, cleared cached quota on `refreshCredentials`, fixed title hook report stripping, and guarded late permission-rejection settlement. ([`ec2e7fc`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ec2e7fc), [`49bb587`](https://github.com/bukanpeneliti/opencode-agy-client/commit/49bb587))
- Hardened ACP core lifecycle, teardown, and v2 API handling: tracked and disposed all SDK transforms and hooks together on unload, rejected lingering host permissions, added 15 s form fallback backoff and 90 s `/compact` timeout, propagated `AbortSignal` through session/model/config requests and dispose-time form cancellation, classified structured `acpCode`/`acpData` errors, returned HTTP `503` from the quota bridge while closing, and tightened idle child-session retirement. ([`49c8e72`](https://github.com/bukanpeneliti/opencode-agy-client/commit/49c8e72), [`cc46afd`](https://github.com/bukanpeneliti/opencode-agy-client/commit/cc46afd))
- Stripped `OPENCODE_AGY_QUOTA_BRIDGE_TOKEN` from shell child environments, elevated 401 and 403 push alerts, cleared `permWait` entries on session delete, yielded steered ACP turns cleanly without calling `session.interrupt` to avoid false interrupted badges, preserved durable execution claims across shutdown with a 10-minute reload resume TTL and lookup retries, excluded user-stopped turns from auto-resume, and restricted post-save reload deduplication to `user`, `assistant`, and reload/restart `synthetic` messages. ([`f59398a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/f59398a), [`2528293`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2528293), [`211b45f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/211b45f), [`c75931a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c75931a))
- Hardened the TUI entrypoint (`src/tui.tsx`) and shared helpers (`src/tui-helpers.ts`): switched status and quota dialogs to declarative `<markdown>` sized with `useTerminalDimensions()`, latched `tos_disabled` across `quota_updated` and preserved active blocks on generic RPC errors, used separate sequence counters so in-flight background refreshes leave manual quota dialogs open, added 2 s debounced single-flight reconnect sync and partial-failure listener unwinding in `subscribeAgyRpcEvents`, enforced decimal-only port and non-whitespace token validation, re-read settings after `dialog.select`, and moved the reset shortcut to `ctrl+r`. ([`fdf21d1`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fdf21d1), [`ca03f3e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ca03f3e), [`72f0cf7`](https://github.com/bukanpeneliti/opencode-agy-client/commit/72f0cf7))
- Hardened Rune Desktop (`src/rune/init.js`): persisted quota, block, and alert state across reloads in `Store.Memory`, fixed reactive gating and session/model tracking (skipping background quota RPCs on non-`agy-client` sessions), always opened manual quota dialogs when `quota_updated` arrives in flight, bound pushed `quota_updated` events to the routed session, and guarded `TaskHandle.cancel()` on dispose. ([`ec2e7fc`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ec2e7fc), [`90fee94`](https://github.com/bukanpeneliti/opencode-agy-client/commit/90fee94), [`c32b04e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c32b04e), [`1d5fa65`](https://github.com/bukanpeneliti/opencode-agy-client/commit/1d5fa65))

### Code Mode

#### Improvements

- Aligned Code Mode limits with OpenCode v2 and added background handoff, `wait`, and pre-execution checks: `execute` accepts `timeout` (foreground clamp `1000` to `170000` ms) and `background: true`, long runs continue in the background up to `900000` ms and notify via `<background-result kind="codemode">`, `wait` (`code_wait`, up to `270000` ms) awaits active jobs cleanly without duplicate notices, `cancel` (`code_cancel`) stops running background jobs, scripts pre-compile before launch, proxied MCP tool arguments validate against JSON Schema, fixed max tool-call and search constants were removed, and intermediate payload limits follow `maxFileBytes`. ([`17132eb`](https://github.com/bukanpeneliti/opencode-agy-client/commit/17132eb), [`7919281`](https://github.com/bukanpeneliti/opencode-agy-client/commit/7919281))
- Upgraded the Code Mode worker and bridges: enabled `psychoscript 0.20` erasable TypeScript, `ArrayBuffer` preservation, `fetch().arrayBuffer()`, and the read-only `sessionID` global; added `speech` model filtering, `read`/`glob`/`grep` enhancements, `psychoscript` warning forwarding, tiered did-you-mean suggestions, improved `search()` ranking, MCP tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) on `code`, `opencode-skill`, and `opencode-worktree`, and scoped `skill` save patterns. ([`d0d0236`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d0d0236), [`e589477`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e589477), [`ce36a9b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ce36a9b))

#### Bug fixes

- Hardened Code Mode, skills, worktrees, and MCP bridges for OpenCode v2: excluded identity-authenticated remote MCP servers from ACP forwarding while keeping Code Mode proxying, honored `tool.options.codemode` overrides with JSON-Schema fallback, preserved local MCP `protocol`, excluded reserved builtin MCP names, clamped execution timeouts, aborted in-flight stdio connects on disposal, deduped concurrent initial websearch refreshes, added `realtime`/`embedding`/`transcription` model types with `modelID`, preserved line counts during multiline secret redaction, re-scrubbed `webfetch` output and URL userinfo/query secrets, enforced UTF-8 boundary truncation and XML escaping in `opencode-skill`, validated worktree leaf names and sensitive paths, and removed dead bridge code. ([`4bcd9c1`](https://github.com/bukanpeneliti/opencode-agy-client/commit/4bcd9c1), [`4234928`](https://github.com/bukanpeneliti/opencode-agy-client/commit/4234928), [`dd74156`](https://github.com/bukanpeneliti/opencode-agy-client/commit/dd74156), [`60cf6b1`](https://github.com/bukanpeneliti/opencode-agy-client/commit/60cf6b1))
- Filtered unloadable virtual `skill://` entries without inline content from `opencode-skill` and Code Mode `skills` listings with clear load errors, hardened worker `fetch`/`read`/`webfetch` (deep values up to depth 256, BOM stripping, negative and past-end tail paging, oversized-line excerpts, canonical filename recovery, sensitive-path gates), hardened stdio MCP handshakes, identifier validation, and `AbortSignal` cancellation, and tightened `opencode-worktree` workspace-managed `session_move` and error-scrubbing guards. ([`d0d0236`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d0d0236), [`e589477`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e589477), [`ab588e7`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ab588e7), [`ce36a9b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ce36a9b))

### Subagents

#### Improvements

- Allowed non-Orchestrator `agy-client/*` models to run as depth-1 OpenCode subagents with isolated child ACP sessions (omitting `opencode-subagent`, `opencode-worktree`, and read-only forwarded MCP servers), blocked Orchestrator models as both parents and children, added cooldown and ToS fail-fast checks before approval, narrowed `antigravity.*` child permission denials so Code Mode stays usable while subagent, worktree, workflow, and read-only edit actions stay blocked, and normalized empty optional `model`, `sessionID`, and `agent` inputs. ([`72f4a41`](https://github.com/bukanpeneliti/opencode-agy-client/commit/72f4a41), [`e589477`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e589477))

#### Bug fixes

- Ignored `<system-update>...</system-update>` blocks when suppressing background-only subagent turns so system updates do not wake parent turns prematurely. ([`f1932fa`](https://github.com/bukanpeneliti/opencode-agy-client/commit/f1932fa))
- Hardened OpenCode subagent runs: blocked `opencode.session` cross-session tools and `.git` paths, enforced `Tool.Options.permission` for read-only agents, aligned model variant comparison and cancellation classification, validated explicit chat models and variants before launch, and fixed subagent dispose and reload races. ([`4bcd9c1`](https://github.com/bukanpeneliti/opencode-agy-client/commit/4bcd9c1), [`4234928`](https://github.com/bukanpeneliti/opencode-agy-client/commit/4234928), [`dd74156`](https://github.com/bukanpeneliti/opencode-agy-client/commit/dd74156), [`ab588e7`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ab588e7))
- Preserved active subagent state and background jobs across reloads: persisted session-scoped suppressed background counts across turns and handoffs, reported active OpenCode subagents on resumed ACP turns, tracked child background jobs via `experimental.idle` and `experimental.job.updated` across waiting rounds and hot reloads (keeping still-running job tails and prepending a `state="running"` status banner), and excluded broker-owned child sessions from bridge reload recovery so `SubagentBroker` remains the single resume owner. ([`cdc5e2f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/cdc5e2f), [`211b45f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/211b45f), [`72f4a41`](https://github.com/bukanpeneliti/opencode-agy-client/commit/72f4a41))

## 0.8.0 - 2026-12-15

### Highlights

- **Antigravity Settings UI and Storage Cutover**: Moves saved settings into durable `ctx.storage` with `AgyRpc` settings methods and events, adds `quotaBridge.port`, and adds native Desktop and TUI settings UIs. ([`c10f332`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c10f332), [`6fa2220`](https://github.com/bukanpeneliti/opencode-agy-client/commit/6fa2220), [`a61fc8b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a61fc8b), [`c198fd7`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c198fd7))
- **OpenCode Rune Desktop GUI Plugin**: Adds the Rune Desktop plugin in `src/rune/` with an always-on `Antigravity` settings page, quota pill, six commands, dialogs, and local install and build scripts. ([`e6000bf`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e6000bf), [`f71ff4e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/f71ff4e), [`e6e50ce`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e6e50ce))
- **Code Mode Tools, Remote MCP Proxy, and Telemetry**: Upgrades `read`, `glob`, `grep`, and adds read-only `fetch`, new `tools.opencode.*` discovery tools, remote and OAuth MCP proxying through `ctx.tool.list()`, ranked `search()`, and inner-call diagnostics. ([`60bce6a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/60bce6a), [`73a73b7`](https://github.com/bukanpeneliti/opencode-agy-client/commit/73a73b7))
- **Client-Side 24-Hour Plugin Update Checks**: Adds automatic 24-hour npm update checks with manual check and automatic-update commands and settings across TUI, Desktop, and Rune UIs. ([`f91cc0a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/f91cc0a))
- **Bridge Auto-Continue, Todo Mapping, and Hardening**: Auto-continues blocked and corrected permission denials, re-injects instructions after compaction, maps ACP steps to `todowrite`, adds tool-boundary checkpoints, and trips the server breaker on `agy usage` 403/429. ([`f4a44ec`](https://github.com/bukanpeneliti/opencode-agy-client/commit/f4a44ec), [`7fb3770`](https://github.com/bukanpeneliti/opencode-agy-client/commit/7fb3770), [`2e5e400`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2e5e400), [`2be9f8a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2be9f8a))

### Upgrade notes

- **`opencode.json(c)` plugin `options` are imported once and then ignored.** On startup, an existing `options` block is copied into Antigravity Settings (`ctx.storage`) and a migration marker is written, so later startups never re-import or overwrite saved settings. Remove the `options` block from `opencode.json(c)` after the first startup; stale options are reported in `/agy-status` and in the Settings notice. The quota bridge port is now configurable as **Quota Bridge port** in Antigravity Settings (or `OPENCODE_AGY_QUOTA_BRIDGE_PORT`, which takes precedence and locks the field read-only). ([`c198fd7`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c198fd7))

### Provider

#### Improvements

- Persisted runtime settings in `ctx.storage` with `ctx.storage > defaults` precedence, added `AgyRpc` `getSettings`, `updateSettings`, and `resetSettings` methods plus `settings_changed` events, and added `quotaBridge.port` with environment precedence and validation. ([`c10f332`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c10f332), [`c198fd7`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c198fd7))
- Added the native Electron `Antigravity` `SettingsPage` with an inline SVG icon and live `AgyRpc` settings sync, the interactive TUI `Antigravity: Settings` dialog, Markdown status dialog rendering, validation feedback, reset confirmation, and block and session-reset notices. ([`a61fc8b`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a61fc8b), [`6fa2220`](https://github.com/bukanpeneliti/opencode-agy-client/commit/6fa2220), [`ecc7321`](https://github.com/bukanpeneliti/opencode-agy-client/commit/ecc7321), [`fe1b0e5`](https://github.com/bukanpeneliti/opencode-agy-client/commit/fe1b0e5), [`d2680fd`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d2680fd))
- Added the OpenCode Rune Desktop GUI plugin under `src/rune/` (`plugin.toml`, `init.js`, icon, and generated `helpers.js`), with `npm run build:rune`, `npm run install:rune [-- --link | --uninstall]`, and automatic Rune plugin linking in `scripts/sync-live.mjs`. ([`e6000bf`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e6000bf), [`f71ff4e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/f71ff4e), [`e6e50ce`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e6e50ce), [`677fd84`](https://github.com/bukanpeneliti/opencode-agy-client/commit/677fd84))
- Added client-side 24-hour plugin update checks for npm installs with automatic check scheduling, manual check and automatic-update toggle commands, and UI settings across TUI, Desktop, and Rune. ([`f91cc0a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/f91cc0a))
- Added permission-denial auto-continuation for policy and corrected rejections, re-injected OpenCode instructions after native compaction clears tracked instruction state, and mapped ACP `steps` updates to OpenCode `todowrite` when the tool is enabled. ([`f4a44ec`](https://github.com/bukanpeneliti/opencode-agy-client/commit/f4a44ec), [`7fb3770`](https://github.com/bukanpeneliti/opencode-agy-client/commit/7fb3770))
- Added tool-boundary history checkpointing, `ProviderRefresh.switched` instant-cache and active-connection guards, per-turn context passed via `providerOptions`, and preserved `toolError` and `toolAborted` flags across context hooks and handoffs. ([`2e5e400`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2e5e400), [`0d4952d`](https://github.com/bukanpeneliti/opencode-agy-client/commit/0d4952d), [`46e86d4`](https://github.com/bukanpeneliti/opencode-agy-client/commit/46e86d4), [`8de350c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/8de350c))
- Consolidated shared RPC, settings, and UI helpers across TUI, Desktop, and Rune entrypoints, removed dead shims and duplicate code, and replaced jargon in user-facing copy with plain language. ([`d3afc87`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d3afc87), [`d3e6e39`](https://github.com/bukanpeneliti/opencode-agy-client/commit/d3e6e39), [`01823d2`](https://github.com/bukanpeneliti/opencode-agy-client/commit/01823d2))

#### Bug fixes

- Tripped the server cooldown and ToS breaker when `agy usage` fails with 403 or 429. ([`2be9f8a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/2be9f8a))
- Bounded `buildUsage` totals to the active context used value so context-usage reporting matches the current window. ([`6bd0275`](https://github.com/bukanpeneliti/opencode-agy-client/commit/6bd0275))
- Preserved the ACP session when an interrupted turn contains only completed tool calls, avoiding an unnecessary reset or handoff. ([`c84d302`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c84d302))
- Closed audited cooldown, fork, history, quota, UI, and MCP invariant gaps across the server bridge, quota fetcher, UI helpers, and MCP transport and capability validation. ([`e0d3e8c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e0d3e8c), [`222a7fd`](https://github.com/bukanpeneliti/opencode-agy-client/commit/222a7fd), [`a894818`](https://github.com/bukanpeneliti/opencode-agy-client/commit/a894818))
- Fixed the TUI Settings filter clear key, dialog root wipe, and stale keymap layer, decoupled Electron block toasts from the quota pill with fallbacks, and retried transient unavailable Rune RPC calls on reconnect without duplicate toasts. ([`4a0da5c`](https://github.com/bukanpeneliti/opencode-agy-client/commit/4a0da5c), [`4262037`](https://github.com/bukanpeneliti/opencode-agy-client/commit/4262037), [`3367ca9`](https://github.com/bukanpeneliti/opencode-agy-client/commit/3367ca9))
- Guarded `agy usage` abort and close handlers against error masking, serialized concurrent `worktree_remove` calls with post-approval capability and recorded-worktree re-checks, and added teardown and disposal guards across the server plugin, Electron GUI, and Rune UI. ([`4462e4e`](https://github.com/bukanpeneliti/opencode-agy-client/commit/4462e4e))
- Reconciled live provider activation and reloaded the provider catalog when `authMethod` changes through `AgyRpc.updateSettings` or `AgyRpc.resetSettings` without an active `/connect` connection, while preserving `/connect` credential precedence and restart persistence.

### Code Mode

#### Improvements

- Upgraded built-in worker tools: `read` supports `lineNumbers`, `glob` supports `sortBy: "mtime"` full scans, `grep` supports streaming and `multiline` matching with `skippedFiles` counts, and read-only global `fetch(url, init?)` supports GET and HEAD with SSRF-safe target resolution. ([`60bce6a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/60bce6a))
- Added host-side `tools.opencode` discovery tools `model_default`, `vcs`, `references`, `skills` (hiding `autoinvoke: false`), and `agents`, plus remote and OAuth MCP proxying through `ctx.tool.list()` with the `StdioMcpProxyClient` fallback. ([`60bce6a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/60bce6a))
- Added field-weighted `search()` ranking with `offset` pagination, live and recent inner-call telemetry exposed through `getDiagnostics()` and diagnostics `completedCalls`, and the `"code mode"` display title for Code Mode tool calls. ([`60bce6a`](https://github.com/bukanpeneliti/opencode-agy-client/commit/60bce6a), [`73a73b7`](https://github.com/bukanpeneliti/opencode-agy-client/commit/73a73b7))

### Subagents

#### Improvements

- Allowed non-Orchestrator `agy-client/*` models to run as depth-1 OpenCode subagents with isolated child ACP sessions (omitting `opencode-subagent`, `opencode-worktree`, and read-only forwarded MCP servers), blocked Orchestrator models as both parents and children, added cooldown and ToS fail-fast checks before approval, narrowed `antigravity.*` child permission denials so Code Mode stays usable while subagent, worktree, workflow, and read-only edit actions stay blocked, and normalized empty optional `model`, `sessionID`, and `agent` inputs. ([`72f4a41`](https://github.com/bukanpeneliti/opencode-agy-client/commit/72f4a41), [`e589477`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e589477))

#### Bug fixes

- Added expected and observed agent names plus recovery hints to `AGENT_DRIFT` and not-allowed subagent errors. ([`33c96af`](https://github.com/bukanpeneliti/opencode-agy-client/commit/33c96af))
- Preserved subagent child sessions during plugin-reload disposal and settled cancellations so interrupted background subagents restore and wake the parent session reliably, and cleared reload-cancellation suppression once restored runs succeed.

## 0.7.1 - 2026-12-12

### Highlights

- **Deduplicated Subagent Batch Results**: Prevents suppressed `subagent_batch_waiting` turns from re-buffering or duplicating earlier `<background-result>` blocks when OpenCode omits empty assistant messages, and matches trailing batch-flush markers reliably. ([`c4acf3f`](https://github.com/bukanpeneliti/opencode-agy-client/commit/c4acf3f))

### Subagents

#### Improvements

- Allowed non-Orchestrator `agy-client/*` models to run as depth-1 OpenCode subagents with isolated child ACP sessions (omitting `opencode-subagent`, `opencode-worktree`, and read-only forwarded MCP servers), blocked Orchestrator models as both parents and children, added cooldown and ToS fail-fast checks before approval, narrowed `antigravity.*` child permission denials so Code Mode stays usable while subagent, worktree, workflow, and read-only edit actions stay blocked, and normalized empty optional `model`, `sessionID`, and `agent` inputs. ([`72f4a41`](https://github.com/bukanpeneliti/opencode-agy-client/commit/72f4a41), [`e589477`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e589477))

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

- Allowed non-Orchestrator `agy-client/*` models to run as depth-1 OpenCode subagents with isolated child ACP sessions (omitting `opencode-subagent`, `opencode-worktree`, and read-only forwarded MCP servers), blocked Orchestrator models as both parents and children, added cooldown and ToS fail-fast checks before approval, narrowed `antigravity.*` child permission denials so Code Mode stays usable while subagent, worktree, workflow, and read-only edit actions stay blocked, and normalized empty optional `model`, `sessionID`, and `agent` inputs. ([`72f4a41`](https://github.com/bukanpeneliti/opencode-agy-client/commit/72f4a41), [`e589477`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e589477))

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

- Allowed non-Orchestrator `agy-client/*` models to run as depth-1 OpenCode subagents with isolated child ACP sessions (omitting `opencode-subagent`, `opencode-worktree`, and read-only forwarded MCP servers), blocked Orchestrator models as both parents and children, added cooldown and ToS fail-fast checks before approval, narrowed `antigravity.*` child permission denials so Code Mode stays usable while subagent, worktree, workflow, and read-only edit actions stay blocked, and normalized empty optional `model`, `sessionID`, and `agent` inputs. ([`72f4a41`](https://github.com/bukanpeneliti/opencode-agy-client/commit/72f4a41), [`e589477`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e589477))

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

- Allowed non-Orchestrator `agy-client/*` models to run as depth-1 OpenCode subagents with isolated child ACP sessions (omitting `opencode-subagent`, `opencode-worktree`, and read-only forwarded MCP servers), blocked Orchestrator models as both parents and children, added cooldown and ToS fail-fast checks before approval, narrowed `antigravity.*` child permission denials so Code Mode stays usable while subagent, worktree, workflow, and read-only edit actions stay blocked, and normalized empty optional `model`, `sessionID`, and `agent` inputs. ([`72f4a41`](https://github.com/bukanpeneliti/opencode-agy-client/commit/72f4a41), [`e589477`](https://github.com/bukanpeneliti/opencode-agy-client/commit/e589477))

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
