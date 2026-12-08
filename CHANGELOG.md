# Changelog

## Unreleased

## 0.3.0 - 2026-12-08

- Renamed the provider ID from `opencode-agy-client` to `agy-client`. Select an `agy-client/*` model after upgrading, and update any config that references the old provider (for example `delegate.model` or a subagent `model`).
- Enabled Antigravity models as OpenCode subagents: subagent-mode agent instructions now reach the fresh ACP session, so a non-agy primary can delegate to a model-named subagent such as `hydrogen-low`. See the README for configuration and caveats.
- Kept the plugin ID `opencode-agy-client` separate from the provider slug: the plugin export uses a dedicated `PLUGIN_ID` constant while provider registration uses `agy-client`.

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
