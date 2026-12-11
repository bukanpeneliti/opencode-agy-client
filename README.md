# opencode-agy-client

[![npm version](https://img.shields.io/npm/v/opencode-agy-client?style=flat-square)](https://www.npmjs.com/package/opencode-agy-client) [![npm downloads](https://img.shields.io/npm/dm/opencode-agy-client?style=flat-square&label=downloads%2Fmonth)](https://www.npmjs.com/package/opencode-agy-client) ![Windows tested](https://img.shields.io/badge/Windows-tested-2ea44f?style=flat-square) ![OpenCode tested](https://img.shields.io/badge/OpenCode-v2.5.1%20tested-2563eb?style=flat-square)

This plugin runs Antigravity models inside OpenCode. It registers the `agy-client` provider and runs sessions through the unmodified Antigravity harness (`agy acp`). Native Antigravity tools, permissions, and compaction stream into OpenCode as usual. The provider was previously named `opencode-agy-client`, so select an `agy-client/*` model after upgrading.

Optional bridges connect an `agy` session to your OpenCode setup:

- **Code Mode** gives `agy` a sandboxed `execute` tool with read-only file, web, and OpenCode tools (`tools.opencode.models`, `tools.opencode.worktree_list`, and `tools.opencode.websearch` when OpenCode websearch is enabled), plus proxied calls to allowed MCP servers.
- **OpenCode subagents** lets `agy` start OpenCode subagent sessions automatically whenever eligible non-`agy-client` subagents exist.
- **OpenCode skills** attaches a read-only `opencode-skill` MCP server (`load`, `list`) backed by `ctx.skill.list()` whenever the session advertises OpenCode skills.
- **OpenCode worktrees** gives `agy` an `opencode-worktree` MCP server (`worktree_list`, `worktree_create`, `worktree_remove`, `session_move`) to manage project worktrees and move the current session.

Code Mode is enabled by default. It runs scripts in a confined `psychoscript` interpreter inside an isolated worker, exposes read-only `tools.opencode.models`, `tools.opencode.worktree_list`, and gated `tools.opencode.websearch` host-side, and proxies no external MCP servers until you add their names to `codeMode.mcpAllow`. Set `"codeMode": false` or `"codeMode": { "enabled": false }` to disable it explicitly. Set `"codeMode": true` or `"codeMode": { "enabled": true }` to enable it explicitly. OpenCode subagents are enabled automatically whenever eligible non-`agy-client` subagents exist, with no plugin option required.

## Before you start

Verify these requirements before you install the plugin:

- Install Antigravity CLI (`agy`), sign in, and place `agy` on `PATH`. You can set `AGY_BIN` to override the binary path. The plugin trims outer spaces, removes one pair of surrounding quotes, and requires the result to point to an executable file.
- Use `agy` version `1.5.1` or later for ACP.
- Use `agy` version `1.5.22` or later for JSON quota output.
- OpenCode `v2.5.1` is tested. The optional Plugin RPC (`./rpc`), the optional TUI (`./tui`), and the newer v2.5 hooks target OpenCode `v2.5.1` or later (`@opencode/plugin` `^2.5.1`).
- Place Node.js 24+ or Bun 1.4+ on `PATH` for Code Mode workers. You can also disable Code Mode in the plugin options.

Platform support varies by operating system. Windows is tested. Code paths for macOS and Linux exist in the source code and remain untested.

## Quick start

Follow these steps to install and verify the plugin:

1. Install Antigravity CLI.
2. Run `agy` once and complete the interactive sign-in.
3. Add the plugin to OpenCode with one of these commands:

GitHub route:

```sh
opencode plugin add github:bukanpeneliti/opencode-agy-client#0.5.0
```

npm route:

```sh
opencode plugin add opencode-agy-client@0.5.0
```

4. Start OpenCode, run `/connect` (or `opencode auth login agy-client`), and connect **Antigravity Client (ACP)**. Select `Google login (personal, via agy)` or another method (see Authentication below).
5. Select an `agy-client/*` model.
6. Run `/agy-status`. A healthy installation shows the resolved `agy` binary path and your model catalog.

Follow these steps to load the plugin from a local directory:

1. Open `opencode.jsonc`.
2. Add a relative path entry to `plugins`:

```jsonc
{
  "plugins": ["./plugins/opencode-agy-client"]
}
```

### For OpenCode users: copy-paste prompt

Send this prompt to your OpenCode agent to install and use `opencode-agy-client`:

```text
Install and verify opencode-agy-client for me.

1. Check prerequisites: confirm agy is installed, signed in, version 1.5.1 or later, and on PATH.
2. Report the exact version, or stop and show me the error if a check fails.
3. Ask whether I want the npm or GitHub install route, then run `opencode plugin add` for that route.
4. Restart OpenCode if required, run /connect (or `opencode auth login agy-client`), connect Antigravity Client (ACP), and select Google login (personal, via agy) or another auth method, then select an agy-client/* model and run /agy-status.
5. Show me the binary path, auth source, and model catalog lines from /agy-status so I can confirm all three look healthy.
6. For optional bridges, ask me which MCP servers to allow.
7. Edit only the plugin options block with my answers, and leave out example server names from documentation.
8. Report anything unchanged that still needs my decision, and confirm when I can open normal sessions with an agy-client/* model.
```

## Optional OpenCode bridges

This section explains OpenCode subagents, Code Mode, MCP forwarding, and the optional Plugin RPC and TUI surfaces.

### OpenCode subagents

The `agy` agent can start a child OpenCode session and run a configured non-`agy-client` subagent inside it. This bridge is enabled automatically whenever eligible non-`agy-client` subagents exist, and omitted automatically when none are available or on Antigravity Orchestrator models.

Model resolution mirrors OpenCode v2 order:

1. An explicit non-`agy-client` `model` override passed to `run` (`"provider/model"` or `"provider/model#variant"`).
2. The subagent's own non-`agy-client` `model` configured in OpenCode (`agents.<name>.model` or `.opencode/agents/<name>.md`).
3. OpenCode's configured default `model`, when its provider is outside `agy-client`.

The plugin rejects `agy-client` as a child model, preventing `agy`-to-`agy` loops. Built-in model-less subagents (`explore`, `general`) stay callable when non-`agy-client` chat models exist even if OpenCode's default model is `agy-client/*` or unset; in that case the caller passes `model` explicitly (discoverable via `tools.opencode.models`).

Subagent depth stays at one level. Each child session requires your explicit permission decision (`opencode_agy_client.subagent`) before it starts (unless the parent agent's OpenCode policy explicitly allows `subagent` for that target). The legacy `options.subagents` plugin block is no longer used.

### Calling agy models as OpenCode subagents

A non-agy OpenCode primary can launch a configured subagent through the core `subagent` tool or an `@agent` mention. The child session runs on its configured `agy-client/<model>` model, so the turn goes through this provider over `agy acp`.

Configure the subagent under the V2 `agents` key. This example uses a placeholder model slug. Confirm the real slug with `agy models`.

```jsonc
{
  "agents": {
    "agy-reader": {
      "description": "Read-only repository analysis through Antigravity",
      "mode": "subagent",
      "model": "agy-client/<model-slug>"
    }
  }
}
```

The Markdown form uses the same frontmatter fields in `.opencode/agents/<name>.md` for a project or `~/.config/opencode/agents/<name>.md` globally. The document body becomes the agent system prompt.

Use a new agent name for ACP models. Overriding the built-in `explore` or `general` agent with an ACP model also removes that agent from the subagent broker catalog (`src/subagent-broker.ts`), which changes reverse subagents from `agy` to OpenCode. Do not run the `orchestrator` agent on Antigravity Orchestrator models; that combination is refused at `src/session-bridge.ts` because OpenCode subagents are disabled on those models (standard Antigravity models are permitted).

When the child session starts, the plugin injects the agent system instructions into the fresh ACP session. `agy` then runs its native tool loop and tools. OpenCode permission requests are forwarded for actions `agy` asks about, with partial mapping; calls `agy` allows internally follow the `agy` settings. The plugin caps concurrent ACP turns at 3 across all sessions. The existing subagent broker gates remain unchanged: `agy` as primary to a non-agy child, at depth one.

As a smoke test, launch the new subagent on a small read-only task and confirm the child result returns to the parent session.

### Code Mode and MCP forwarding

Two separate allowlists decide which OpenCode MCP servers an `agy` session can call:

- `codeMode.mcpAllow` supplies servers to the sandbox worker. Code Mode is enabled by default and proxies no external MCP servers until you add their names here. Calls run on the host through a read-only proxy, and tools that change data are filtered out. Without this list, Code Mode provides `read`, `glob`, `grep`, `webfetch` (`markdown` default, plus `text`, `raw`, and `json`), plus read-only `tools.opencode.models`, `tools.opencode.worktree_list`, and (when OpenCode websearch is enabled with a provider) `tools.opencode.websearch`.
- `mcpForward.allow` passes servers into the Antigravity session as native `agy` MCP tools for direct calls in the `agy` tool loop. Setting `mcpForward.enabled` to `true` with an empty allowlist forwards nothing.

Server names in these lists must match your OpenCode MCP server names exactly.

Code Mode execution errors return structured diagnostics alongside the error message: `kind`, `location` (script line and column), `suggestions`, and the console `logs` and `logsTruncated` captured before the failure. Unknown or blocked MCP tool calls suggest the available read-only tool names or `search({ server: "<name>" })`.

MCP servers already configured in `agy` (via `agy mcp` or an `agy` plugin) load automatically in `agy-client` sessions and stay scoped to `agy`. Leave servers already provided by `agy` out of `codeMode.mcpAllow` and `mcpForward.allow` to avoid duplicate server instances and extra prompt tokens.

### Set up with your agent

You can let your agent write this configuration for you. Follow these steps:

1. Paste this prompt to your agent:

```text
Set up the optional bridges for opencode-agy-client in my opencode config.

1. Read my existing opencode config and list my OpenCode MCP server
   names. Also run `agy mcp list` and `agy plugin list` so you can
   flag any servers already loaded by agy.
2. Ask me which OpenCode servers to put in codeMode.mcpAllow and in
   mcpForward.allow, skipping servers already provided by agy. Wait
   for my answers.
3. Edit only the opencode-agy-client plugin options block. Use my
   answers. Example server names in documentation belong to the
   maintainer's machine. Leave them out.
4. Run /agy-status and show me the binary path, auth source, and
   subagents lines.
```

2. Answer the agent's questions with your MCP server names.
3. Review the options block before you approve the edit. The config file usually lives outside the workspace, so the agent may ask for external-directory permission first.

<details>
<summary>Example config</summary>

This full example shows maintainer values. Replace every server name and the quota port with your own choices.

```jsonc
{
  "plugins": [
    {
      "package": "opencode-agy-client@0.5.0",
      "options": {
        "authMethod": "oauth-personal",
        "codeMode": {
          "mcpAllow": ["onesearch", "osm-mcp-server", "firecrawl"],
          "mcpDeny": []
        },
        "mcpForward": {
          "allow": ["browse"]
        },
        "quotaBridge": {
          "enabled": true,
          "port": 47921
        }
      }
    }
  ]
}
```

A minimal install needs only the package entry shown under Quick start. Code Mode and OpenCode subagents are enabled by default (Code Mode proxies no external MCP servers until you add them to `codeMode.mcpAllow`); add `mcpForward.allow` to forward MCP servers directly to Antigravity.

</details>

### Plugin RPC (`opencode-agy-client/rpc`)

The `./rpc` export publishes the `AgyRpc` contract under RPC ID `agy-client` for OpenCode hosts and other plugins:

- `status`: accepts an optional `sessionID` and returns a status summary with `agyVersion`, `modelCount`, `activeSessionCount`, `apiKeyAuth`, and normalized `tui` options (`enabled`, `commands`, `quotaIndicator`).
- `quota`: accepts `{}` and returns the formatted quota text plus structured `entries`. Failures return the `quota_failed` error with a message.
- `reset`: accepts `{ sessionID }` and resets that session's ACP process.

The contract also emits `quota_updated` and `session_reset` events for subscribers.

### Optional TUI plugin (`./tui`)

The optional `./tui` entrypoint (`opencode-agy-client.tui`) adds a TUI surface for the same RPC contract. It uses the optional peer dependencies `@opentui/core` `>=0.8.0`, `@opentui/solid` `>=0.8.0`, and `solid-js` `>=1.9.0`.

When enabled, it adds:

- Command-palette commands that call `AgyRpc` and show the output in TUI dialogs and toasts: `Antigravity: Show status`, `Antigravity: Show quota`, and `Antigravity: Reset ACP session`.
- A `prompt.footer` quota badge while an `agy-client/*` model is active. The badge reads `AGY`, a 5-cell progress bar, the rounded percentage, and a compact reset countdown (`· 45m`, `· 3h20m`, or `· 2d19h`). The bar and percentage use the Theme Semantic feedback color for the level (`ok` above 35%, `warn` at 35% or lower, `low` at 15% or lower), while the prefix and empty cells stay muted. Quota group matching follows the active model: `claude` and `gpt` models use the Claude/GPT buckets, `gemini` and orchestrator models use the Gemini buckets, and other models use every bucket; the lowest remaining bucket in that group sets the badge. The badge sits at the right edge of the footer, and keeps right-aligned spacing when forced on alongside an `opencode-quota` plugin. Click the badge to open the quota dialog. It refreshes on startup, when you switch to an `agy-client/*` model, on `quota_updated` events with a 5-second cooldown, and every 5 minutes.

Configure the entry with the `tui` option:

- `tui: false` disables the TUI entry.
- `tui: { enabled, commands, quotaIndicator }` configures it. `enabled` and `commands` default to `true`.
- `tui.quotaIndicator` defaults to `"auto"`. The `auto` mode checks `client.plugin.list()` and hides the footer badge when `opencode-quota` or `@slkiser/opencode-quota` is active, which avoids duplicate indicators. `true` or `false` forces the badge on or off.

## Authentication

Connect **Antigravity Client (ACP)** through `/connect` (or `opencode auth login agy-client`) and select a model to use one of four methods:

- `Google login (personal, via agy)` (`oauth-personal`, external)
- `Google login (Enterprise / Workspace, via agy)` (`oauth-business`, external)
- `Gemini API key` (`gemini-api-key`, stored in OpenCode's SQLite credential store)
- `Vertex AI / Agent Platform (ADC)` (`agent-platform`, external)

When no OpenCode connection is configured, `authMethod` in the plugin options and the `ANTIGRAVITY_ACP_AUTH_METHOD` environment variable remain supported as fallback overrides. Accepted fallback values are `oauth-personal`, `oauth-business`, `gemini-api-key`, and `agent-platform`. `GEMINI_API_KEY` from the environment is only passed to the spawned `agy` process when `gemini-api-key` is selected (a key supplied through `/connect` is used instead). With no connection and no fallback override, the plugin reuses the cached login from interactive `agy` sign-in. Pre-0.3.0 installations with cached plugin state or an explicit external `authMethod` are migrated automatically to an OpenCode external connection on first startup, and disconnecting in OpenCode stays disconnected.

Environment variables passed to the spawned `agy` child process depend on the selected method:

- A Gemini API key is required only for `gemini-api-key`. Supply it through `/connect`, or set `GEMINI_API_KEY` in the environment.
- For `gemini-api-key`, the `agy` child keeps `GEMINI_API_KEY`, `GOOGLE_API_KEY`, and `GOOGLE_APPLICATION_CREDENTIALS`.
- For `agent-platform`, the `agy` child keeps only `GOOGLE_APPLICATION_CREDENTIALS`.
- Keys outside the selected method are removed.
- The quota bridge token is always removed from the child environment.

An unknown `authMethod` value is ignored. When this happens, `/agy-status` displays `auth warning: Unknown authMethod "<value>" ignored; using cached agy login.`. Resolution continues to the next source and ends with the cached `agy` login.

`needs_auth` connection status messages include a help URL for the next step: `https://antigravity.google/docs/faq` for install and sign-in issues, `https://antigravity.google/terms` for Terms of Service notices, and `https://aistudio.google.com/apikey` for a missing Gemini API key.

The `agy-client` model catalog is scoped to the active `sourceConnection` and reloads automatically when credentials switch. `gemini-api-key` connections look up reference pricing from OpenCode's `google` catalog, while OAuth, subscription, and ADC connections keep empty cost (`[]`). Retired discovered models remain selectable in the catalog with `deprecated` status.

<details>
<summary>Options reference</summary>

The table below lists all plugin configuration options.

| Option | Description |
| --- | --- |
| `authMethod` | ACP auth method: `oauth-personal`, `oauth-business`, `gemini-api-key`, or `agent-platform`. Omit this option to reuse the cached `agy` login. |
| `codeMode` | Enabled by default with no external MCP servers proxied. Set to `false` or `{ enabled: false }` to disable it. Set to `true` or `{ enabled: true }` to enable it explicitly. The object accepts optional `enabled`, `mcpAllow`, and `mcpDeny` fields. |
| `codeMode.mcpAllow` | OpenCode MCP server names eligible for host-side read-only proxying. Default: none. Add names to proxy external MCP servers. |
| `codeMode.mcpDeny` | OpenCode MCP server names removed from the Code Mode allowlist. Default: empty. |
| `mcpForward` | Object that configures MCP servers forwarded to Antigravity as ACP MCP servers. Default allowlist: none. |
| `mcpForward.allow` / `mcpForward.deny` | Allow and deny lists for forwarded servers. Setting `mcpForward.enabled` to `true` with no `allow` list forwards nothing. |
| `quotaBridge` | Loopback quota bridge options, served on `127.0.0.1` at `/quota`. |
| `quotaBridge.enabled` | Set to `false` to disable the quota bridge. Any other value keeps it enabled. |
| `quotaBridge.port` | Integer port from `0` to `65535`. `0` selects an ephemeral port. Precedence order: this option, then `OPENCODE_AGY_QUOTA_BRIDGE_PORT` (valid range `1` to `65535`), then the ephemeral default `0`. Invalid values are ignored with a startup warning in `/agy-status`. When a configured nonzero port is busy (`EADDRINUSE`), startup retries once on an ephemeral port and `/agy-status` marks the result `(fallback port)`. |
| `quotaBridge.token` | String token of at least 32 characters for the quota bridge. Precedence order: this option, then `OPENCODE_AGY_QUOTA_BRIDGE_TOKEN`, then a generated token. Invalid values are ignored with a startup warning in `/agy-status`. |
| `skills` | Set to `false` to disable the `opencode-skill` MCP server and OpenCode skill forwarding. Enabled by default when the session has OpenCode skills. |
| `worktrees` | Set to `false` to disable the `opencode-worktree` MCP server (`worktree_list`, `worktree_create`, `worktree_remove`, `session_move`). Enabled by default when the OpenCode host exposes the required worktree or session APIs. |
| `tui` | Options for the optional `./tui` entrypoint. Set to `false` to disable the TUI entry, or use an object with optional `enabled`, `commands`, and `quotaIndicator` fields. |
| `tui.enabled` | Set to `false` to skip the TUI setup. Default: `true`. |
| `tui.commands` | Set to `false` to omit the command-palette commands. Default: `true`. |
| `tui.quotaIndicator` | Footer quota badge mode: `"auto"`, `true`, or `false`. `"auto"` hides the badge when an `opencode-quota` plugin is active. Default: `"auto"`. |

</details>

<details>
<summary>Environment variables</summary>

The table below lists all supported environment variables.

| Variable | Description |
| --- | --- |
| `AGY_BIN` | Path to the `agy` binary. Takes precedence over `PATH` lookup. The value is trimmed, one pair of surrounding quotes is stripped, and it must point to an executable file. |
| `ANTIGRAVITY_ACP_AUTH_METHOD` | ACP auth method override. The `authMethod` plugin option takes precedence when both are set. |
| `OPENCODE_AGY_CLIENT_NODE_BIN` | Path to a Node.js 24+ or Bun 1.4+ executable for Code Mode workers. |
| `OPENCODE_AGY_QUOTA_BRIDGE_PORT` | Loopback quota bridge port. Valid range is `1` to `65535`. Default is ephemeral (`0`), unless `quotaBridge.port` is configured. |
| `OPENCODE_AGY_QUOTA_BRIDGE_TOKEN` | Token for the loopback quota bridge. The plugin generates a token when both this variable and `quotaBridge.token` are unset. |
| `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `http_proxy`, `https_proxy`, `no_proxy`, `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS` | Copied from the parent environment to Code Mode workers when present. |

</details>

## Session behavior

The plugin forwards non-core OpenCode session instructions into ACP sessions. This covers workspace and session instruction entries, excludes OpenCode-tool-only `core/*` entries, and caps the result at 32,000 characters. The plugin tracks the injected text by SHA-256 hash across resume and fork, and sends an explicit cleared notice when the instructions are removed.

When a session has OpenCode skills, the plugin attaches a read-only `opencode-skill` loopback HTTP MCP server (`load`, `list`) backed by `ctx.skill.list()` and instructs Antigravity to prefer OpenCode skills over overlapping native Antigravity copies. OpenCode-only skills and customized overrides include descriptions; identical mirrored skills appear in one compact ID list to save prompt tokens. Permission requests for `opencode-skill` map to OpenCode's `skill` permission action.

The plugin also attaches an `opencode-worktree` loopback HTTP MCP server with per-session Bearer tokens. `worktree_list` and `worktree_create` use the OpenCode worktree API for the current project. `worktree_remove` only removes recorded worktrees, refuses the current session directory (use `session_move` first), and requires an OpenCode `edit` permission approval. `session_move` is strictly scoped to the current session and queues the move with `delivery: "queue"`, so it takes effect after the current turn completes. Set `"worktrees": false` to disable the server. On Windows, removing a worktree that an OpenCode session previously visited can still return `Permission denied` when OpenCode's server keeps a `Location` watcher open on that directory (git deregisters and empties the worktree; evicting the location or restarting the service releases the folder handle).

Agent prompt edits apply immediately because the plugin resolves prompts through `ctx.agent.get`. Persisted history checkpoints detect history edits, reverts, and cross-model turns across resumes and forks.

## Quota bridge (`@slkiser/opencode-quota`)

The plugin starts a loopback HTTP server on `127.0.0.1` serving `GET /quota` in `@slkiser/opencode-quota`'s `quota-v1` JSON format with `Authorization: Bearer <token>` (using `agy usage --json`; `agy` `1.5.22` or later is recommended).

Unpatched `@slkiser/opencode-quota` displays custom providers under `Custom providers (<label>)` by default.

Set up the integration in two steps:

1. Pin a fixed port with `quotaBridge.port` (or `OPENCODE_AGY_QUOTA_BRIDGE_PORT`) because the default `0` selects an ephemeral port on each restart. Leave `quotaBridge.token` unset (or export `OPENCODE_AGY_QUOTA_BRIDGE_TOKEN` in the environment) so `@slkiser/opencode-quota` running in the same OpenCode server process can read `OPENCODE_AGY_QUOTA_BRIDGE_TOKEN`. Standalone `opencode-quota` CLI commands outside the OpenCode server process require `OPENCODE_AGY_QUOTA_BRIDGE_TOKEN` to be exported in the shell. When the plugin generates `OPENCODE_AGY_QUOTA_BRIDGE_TOKEN`, it clears the variable on bridge shutdown. While the bridge runs, OpenCode shell tools inherit `process.env`, so set `quotaBridge.token` to avoid writing the token to `process.env`.
2. Add a `providers.custom` entry to `opencode-quota/settings.jsonc` matching the pinned port:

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

## Commands

The plugin provides local commands and forwarded Antigravity workflow commands.

Local commands:

- `/agy-status`: Displays ACP session, process, model catalog, and cooldown status. Model counts mark retired entries as `N model(s) (M deprecated)`. It also shows Code Mode status (including `opencode tools` and `proxied MCP`), `Skills`, `Worktrees`, `Subagents`, `Forwarded MCP`, the resolved `agy` binary path (or its resolution error), auth method with source (`connection`, `option`, `environment`, or `cached-login`) and any auth warning, Code Mode worker Node and worker paths (or `not built yet`), quota bridge state and URL, startup warnings (including a failed RPC registration), and per-session state (including `skills`, `subagents`, context usage, steps, and recent permission waits).
- `/agy-quota`: Displays formatted Antigravity quota from `agy usage`.
- `/agy-reset`: Resets the current session's ACP process and stored ACP session ID.

Workflow commands forward to Antigravity ACP and require an `agy-client/*` model on the session. Forwarded commands keep the full prompt payload, including attachments, and preserve the `delivery` mode (`queue` or `steer`):

- `/agy-goal`
- `/plan`
- `/grill-me`
- `/browser`
- `/schedule`
- `/teamwork`
- `/learn`
- `/boost`
- `/swarm`

When the optional `./tui` plugin is enabled, the status, quota, and reset commands also appear in the TUI command palette and render in TUI dialogs and toasts. The `/agy-status`, `/agy-quota`, and `/agy-reset` slash commands come from the server plugin and work with or without the TUI entry.

<details>
<summary>Permissions</summary>

Native Antigravity tools map to OpenCode permissions as follows:

- `read` and `search` map to `read`.
- `edit`, `delete`, and `move` map to `edit`.
- `execute` maps to `shell`.
- `fetch` maps to `webfetch`.
- Other tool kinds map to `antigravity.<kind>`.

Bridge tools use dedicated permissions:

- Code Mode `execute` requests map to `antigravity.opencode_execute`.
- OpenCode skill (`opencode-skill`) requests map to `skill`.
- OpenCode worktree (`opencode-worktree`) requests map `worktree_list` to `read`, `worktree_create` to `antigravity.opencode_worktree`, `worktree_remove` to `edit`, and `session_move` to `antigravity.opencode_session_move`.
- Subagents requests map to `opencode_agy_client.subagent` and require an explicit decision before a child session is created.

Orchestrator models omit subagent tools by design.

</details>

<details>
<summary>Troubleshooting</summary>

Use the errors and steps below to resolve common setup issues.

**`agy` missing**

- Error: `Antigravity CLI ("<binary>") was not found. Install Antigravity CLI, sign in with "agy", and ensure "agy" is in PATH (or set AGY_BIN).`
- Fix: Install Antigravity CLI. Sign in with `agy`. Add `agy` to `PATH`, or set `AGY_BIN` to the executable path.

**Invalid `AGY_BIN`**

- Error: `AGY_BIN does not point to an executable file: <value>. Set AGY_BIN to the agy executable path or unset it.`
- Fix: Set `AGY_BIN` to the native `agy` executable path, or unset `AGY_BIN` to use `PATH` lookup.

**Windows `agy` shim only**

- Cause: `PATH` contains only a `.cmd`, `.bat`, or `.ps1` shim.
- Error: `Found agy shim at <path>, but a native agy executable is required. Install the native executable (agy.exe) on PATH or set AGY_BIN to it.`
- Note: Windows lookup also searches `PATHEXT` extensions and prefers a native `.EXE` match in any `PATH` directory over shim matches.
- Fix: Install the native `agy.exe` executable on `PATH`, or set `AGY_BIN` to point to it.

**Unknown auth method**

- Error in `/agy-status`: `auth warning: Unknown authMethod "<value>" ignored; using cached agy login.`
- Fix: Set `authMethod` or `ANTIGRAVITY_ACP_AUTH_METHOD` to `oauth-personal`, `oauth-business`, `gemini-api-key`, or `agent-platform`.

**`agy` below 1.5.1**

- Cause: Your Antigravity CLI version is below the minimum requirement. ACP sessions require version `1.5.1` or later, and JSON quota output requires version `1.5.22` or later.
- Fix: Upgrade Antigravity CLI to version `1.5.22` or later, or to at least `1.5.1` if you need only ACP.

**Code Mode worker missing**

- Fix: Add Node.js 24+ or Bun 1.4+ to `PATH`, set `OPENCODE_AGY_CLIENT_NODE_BIN` to the executable, or disable Code Mode with `"codeMode": false`.

**Quota port collision**

- Behavior: When a configured nonzero `quotaBridge.port` or `OPENCODE_AGY_QUOTA_BRIDGE_PORT` is busy, startup retries once on an ephemeral port and `/agy-status` shows `(fallback port)`.
- Fix: Set `quotaBridge.port` or `OPENCODE_AGY_QUOTA_BRIDGE_PORT` to a free loopback port to pin a specific port.

**Subagents model entitlement errors**

- Cause: The account configured for the subagent's resolved model (from the tool override, agent config, or OpenCode's default model) lacks access to that model.
- Fix: Pick a model entitled for the account that runs OpenCode subagents (inspect available models with `tools.opencode.models`). Keep the provider outside `agy-client`.

</details>

## Terms notice

Each user signs in with an individual Antigravity account through `agy`. Credentials stay inside the `agy` runtime. Sharing or pooling Antigravity entitlements across users is prohibited. Read the Antigravity terms for the full policy.

## Update and uninstall

Use these steps to update, pin, or disable the plugin.

To update the plugin:

1. Run `opencode plugin update`.

To hold a specific version:

1. Pin an exact version in the package spec (for example, `opencode-agy-client@0.5.0`).

To disable the plugin:

1. Open your OpenCode config file.
2. Prefix the plugin entry in `plugins` with `-`.

## License

MIT. See [LICENSE](LICENSE).
