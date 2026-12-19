# opencode-agy-client

[![npm version](https://img.shields.io/npm/v/opencode-agy-client?style=flat-square)](https://www.npmjs.com/package/opencode-agy-client) [![npm downloads](https://img.shields.io/npm/dm/opencode-agy-client?style=flat-square&label=downloads%2Fmonth)](https://www.npmjs.com/package/opencode-agy-client) [![CI](https://img.shields.io/github/actions/workflow/status/bukanpeneliti/opencode-agy-client/ci.yml?branch=main&style=flat-square&label=CI%20Linux%2FmacOS%2FWindows)](https://github.com/bukanpeneliti/opencode-agy-client/actions/workflows/ci.yml) ![OpenCode tested](https://img.shields.io/badge/OpenCode-v2.6.4%20tested-2563eb?style=flat-square)
<a href="https://opencode.ai"><picture><source media="(prefers-color-scheme: dark)" srcset="https://opencode.ai/brand/badges/opencode-works-with-g-dark-20.svg"><img alt="Works with OpenCode" src="https://opencode.ai/brand/badges/opencode-works-with-g-light-20.svg" height="20"></picture></a> <a href="https://opencode.ai"><picture><source media="(prefers-color-scheme: dark)" srcset="https://opencode.ai/brand/badges/opencode-built-with-g-dark-20.svg"><img alt="Built with OpenCode" src="https://opencode.ai/brand/badges/opencode-built-with-g-light-20.svg" height="20"></picture></a>

Use Antigravity models inside OpenCode with your existing Antigravity CLI (`agy`) login. `opencode-agy-client` connects directly through the official `agy acp` interface with zero OAuth token extraction, adding native OpenCode permissions, live quota indicators in TUI and OpenCode Desktop (Rune), restart-safe sessions, Code Mode, skills, Git worktrees, and subagents.

![Antigravity Client in OpenCode Desktop (Rune): composer quota pill, live quota popover, and in-place refresh](https://raw.githubusercontent.com/bukanpeneliti/opencode-agy-client/main/docs/assets/demo.gif)

<details>
<summary>Watch higher-resolution video walkthrough (GitHub)</summary>

https://github.com/user-attachments/assets/4162771d-cf2d-4357-8552-4fd60dd96833

</details>

### Included

- **Automatic model discovery and attachments**: Discovers `agy-client/*` models directly from `agy` so new Antigravity models work immediately without waiting for a plugin update, with reasoning effort levels, live tool progress, and image, PDF, audio, video, and file attachments.
- **Smooth sessions and recovery**: Send follow-up messages mid-turn without losing your session, recover automatically after reloads or restarts, use `/compact` and `/fork`, switch models mid-conversation, and run multiple sessions at once.
- **Code Mode**: Gives Antigravity a fast, read-only sandbox to search files, fetch web pages, inspect your OpenCode workspace, and query allowed MCP servers, including long background runs.
- **OpenCode subagents**: Lets Antigravity delegate work to your OpenCode subagents in the background (with follow-ups and cancellation), and lets other OpenCode agents call Antigravity models as subagents.
- **OpenCode skills and Git worktrees**: Gives Antigravity access to your session's OpenCode skills and Git worktree management.
- **Desktop (Rune) and TUI UI, permissions, and quota protection**: Adds an **Antigravity** Settings page, live quota indicators, model-picker quota badges, alerts, automatic update checks, OpenCode permission prompts, and automatic rate-limit pauses.

**Built on official ACP:** `opencode-agy-client` runs the unmodified [Antigravity CLI (`agy acp`)](https://antigravity.google/docs/cli/acp/) and keeps your login, tools, and agent loop inside `agy`. It never reads or copies OAuth tokens. See the [Antigravity Terms](https://antigravity.google/terms) (Section 6), [FAQ](https://antigravity.google/docs/faq), and [Terms notice](#terms-notice).

## Requirements

- **Antigravity CLI (`agy`)**: Version `1.5.1+` (`1.6.0+` recommended), signed in and on `PATH`.
- **OpenCode**: Latest OpenCode v2 (`v2.6.4+` recommended for full TUI and OpenCode Desktop (Rune) support; pin `0.8.0` for legacy Electron Desktop).
- **Node.js `24+` or Bun `1.4+`** *(optional, for Code Mode)*: Checked automatically on startup. If unavailable, Code Mode disables cleanly and `/agy-status` shows how to enable it. Turn off **Code Mode** in Antigravity Settings to skip this requirement.
- **Platform**: Automated test suites run on Linux, macOS, and Windows; live `agy` CLI testing is currently verified on Windows. See [docs/advanced.md](https://github.com/bukanpeneliti/opencode-agy-client/blob/main/docs/advanced.md#binary-resolution-and-cli-versions) for version milestones, binary search paths, and `AGY_BIN` overrides.

## Quick start

1. Install [Antigravity CLI](https://antigravity.google/docs/install/?tab=cli), run `agy` once, and complete sign-in.
2. Add the plugin to OpenCode:

```sh
# Auto-update from npm (recommended)
opencode plugin add opencode-agy-client@latest

# Install current release from npm without auto-updates
opencode plugin add opencode-agy-client

# Or pin a specific release (npm or GitHub)
opencode plugin add opencode-agy-client@0.10.0
opencode plugin add github:bukanpeneliti/opencode-agy-client#0.10.0
```

3. Start OpenCode, run `/connect` (or `opencode auth login agy-client`), and connect **Antigravity Client (ACP)**.
4. Select an `agy-client/*` model.
5. Run `/agy-status` (or `/agy-status verbose` for binary and bridge paths) and confirm the status shows connected and the model catalog lists available models.

![Antigravity Client (ACP) models in OpenCode Settings](https://raw.githubusercontent.com/bukanpeneliti/opencode-agy-client/main/docs/assets/models.png)

<details>
<summary>Copy-paste prompt: let your OpenCode agent install and verify the plugin</summary>

```text
Install and verify opencode-agy-client for me.

1. Check prerequisites: confirm agy is installed, signed in, version 1.5.1 or later, and on PATH.
2. Report the exact version, or stop and show me the error if a check fails.
3. Ask whether I want the npm or GitHub install route, then run `opencode plugin add` for that route.
4. Restart OpenCode if required, run /connect (or `opencode auth login agy-client`), connect Antigravity Client (ACP), and select Google login (personal, via agy) or another auth method, then select an agy-client/* model and run /agy-status verbose.
5. Show me the agy binary path, auth source, and model catalog lines from /agy-status verbose so I can confirm all three show connected with no alerts.
6. For optional bridges, ask me which MCP servers to allow.
7. Open Antigravity Settings in OpenCode TUI or OpenCode Desktop (Rune) and set the Code Mode MCP servers and MCP forwarding allowlists with my answers. Leave out example server names from documentation.
8. Report anything unchanged that still needs my decision, and confirm when I can open normal sessions with an agy-client/* model.
```

</details>

## Authentication

Run `/connect` (or `opencode auth login agy-client`) and choose one of four methods:

- `Google login (personal, via agy)`
- `Google login (Enterprise / Workspace, via agy)`
- `Gemini API key` (stored in OpenCode's credential store)
- `Vertex AI / Agent Platform (ADC)`

Without an OpenCode connection, the plugin uses your saved **Fallback sign-in method** setting or your cached `agy` login.

To avoid personal-account enforcement risk, choose `Gemini API key` or `Vertex AI / Agent Platform (ADC)`. Read the [Terms notice](#terms-notice) before using `Google login (personal, via agy)`.

## Commands

Local commands (also available in the OpenCode TUI and Desktop (Rune) command palettes):

- `/agy-status` (or `/agy-status verbose`): Shows plugin and `agy` CLI versions, auth source, active sessions, model catalog, cached quota, and bridge status. Add `verbose` for binary paths and bridge diagnostics.
- `/agy-quota`: Shows your current Antigravity quota.
- `/agy-refresh`: Refreshes the current session's Antigravity connection while keeping your OpenCode chat history.

Forwarded Antigravity workflow commands (when using an `agy-client/*` model): `/agy-goal`, `/plan`, `/grill-me`, `/browser`, `/schedule`, `/teamwork`, `/learn`, `/boost`, `/swarm`.

## Configuration

A minimal install needs no manual config. Manage settings in **Antigravity Settings**:

- **OpenCode Desktop (Rune)**: Open **Settings → Antigravity**.
- **OpenCode TUI**: Open the command palette and run **Antigravity: Settings**.

UI toggles, automatic update checks, and quota bridge settings apply right away. Bridge toggles, MCP allow/deny lists, and fallback authentication apply to new sessions automatically, or immediately in an open session after running `/agy-refresh`.

For environment variables, raw setting keys, and local checkout setup, see [docs/advanced.md](https://github.com/bukanpeneliti/opencode-agy-client/blob/main/docs/advanced.md).

### Code Mode and MCP servers

Code Mode runs batched read-only scripts in an isolated sandbox and returns compact results to Antigravity so it can explore large projects in fewer turns:

![Code Mode execute call expanded in OpenCode Web showing batched tools.glob and tools.read with JSON output](https://raw.githubusercontent.com/bukanpeneliti/opencode-agy-client/main/docs/assets/code-mode.gif)

- **Workspace and web lookup**: Reads files, searches code, lists matching files, and fetches web pages in a single read-only batch.
- **OpenCode project access**: Lets Antigravity inspect your available OpenCode models, Git status, worktrees, skills, agents, and web search (when enabled and allowed), and discover read-only tools across allowed MCP servers.
- **Fast isolated background runs**: Supports long-running scripts in the background (up to 15 minutes) with automatic completion notices and cancellation, while running every script in a fresh isolated process that strips secrets automatically.

Two allowlists in **Antigravity Settings** control which OpenCode MCP servers Antigravity can reach (both are empty by default):

- **Code Mode MCP servers** (under **Code Mode MCP Access** in Desktop): Exposes local, remote, and OAuth OpenCode MCP servers inside the read-only Code Mode sandbox. Tools that modify files or state are filtered out automatically.
- **MCP forwarding**: Passes OpenCode MCP servers directly into Antigravity's built-in tool loop. OAuth and identity-authenticated remote MCP servers are excluded.

Use the exact MCP server names from your OpenCode config. Leave out servers already configured in `agy` (`agy mcp list`) to avoid duplicate server processes and extra prompt tokens.

<details>
<summary>Copy-paste prompt: let your agent configure MCP bridges</summary>

Paste this prompt to your OpenCode agent and review its proposed settings before approving:

```text
Set up the optional bridges for opencode-agy-client in my opencode config.

1. Read my existing opencode config and list my OpenCode MCP server
   names. Also run `agy mcp list` and `agy plugin list` so you can
   flag any servers already loaded by agy.
2. Ask me which OpenCode servers to allow for Code Mode and which to
   forward to Antigravity, skipping servers already provided by agy.
   Wait for my answers.
3. Open Antigravity Settings in OpenCode TUI or OpenCode Desktop (Rune) and apply my answers
   under Code Mode MCP servers and MCP forwarding. Leave out example
   server names from documentation.
4. Run /agy-status verbose and show me the agy binary path, auth source, and bridge status lines.
```

</details>

### Subagents

- **Delegate from Antigravity to OpenCode subagents**: While chatting with an Antigravity model, it can delegate background tasks to your OpenCode subagents (such as `@explore`, `@general`, or custom subagents), send follow-ups, or cancel running tasks. Read-only subagents such as `explore` stay read-only automatically.

![Antigravity delegating a task to the OpenCode @explore subagent on a non-agy-client model](https://raw.githubusercontent.com/bukanpeneliti/opencode-agy-client/main/docs/assets/subagents.gif)

- **Call Antigravity as a subagent from other models**: While chatting with another model in OpenCode, you can delegate tasks to Antigravity through `@agent` mentions or the subagent tool. List available model slugs with `agy models` and add an entry under `agents` in `opencode.jsonc` (or as `.opencode/agents/<name>.md`):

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

Antigravity Orchestrator models do not support OpenCode subagents, and delegation stays one level deep. See [docs/advanced.md](https://github.com/bukanpeneliti/opencode-agy-client/blob/main/docs/advanced.md#subagents-and-acp-concurrency) for model-resolution and permission details.

### OpenCode skills

Your OpenCode skills are available automatically inside Antigravity sessions. Manual-only skills stay hidden until you ask for them and request permission before loading. Turn off **OpenCode skills** in Antigravity Settings to disable this bridge.

![Antigravity loading an OpenCode skill via opencode-skill in OpenCode Web](https://raw.githubusercontent.com/bukanpeneliti/opencode-agy-client/main/docs/assets/skills.gif)

### Git worktrees

Antigravity can list, create, safely remove (with your permission), and switch your session between OpenCode Git worktrees. Turn off **Git worktrees** in Antigravity Settings to disable this bridge.

### Desktop (Rune) and TUI

- **OpenCode Desktop (Rune)**: Loads automatically with no separate install step, adding an always-on **Settings → Antigravity** page, a live composer quota pill (with pace details, tooltips, and one-click **Refresh quota**), model-picker quota badges, a titlebar update indicator, alert notifications, command-palette actions, and per-server isolation when connected to multiple OpenCode servers.

![Antigravity composer quota pill and popover in OpenCode Desktop (Rune)](https://raw.githubusercontent.com/bukanpeneliti/opencode-agy-client/main/docs/assets/rune-desktop.png)

- **OpenCode TUI**: Adds command-palette actions, an interactive **Antigravity: Settings** dialog (searchable pickers, MCP allowlists, and `ctrl+r` reset), themed `/agy-status` and `/agy-quota` dialogs, a footer quota badge, a sidebar quota and alert panel, and automatic daily update checks.

![Antigravity Settings dialog in OpenCode TUI](https://raw.githubusercontent.com/bukanpeneliti/opencode-agy-client/main/docs/assets/tui.png)

### Reliability, permissions, and quota protection

- **Mid-turn follow-ups and automatic recovery**: Send a follow-up message while Antigravity is working and it adjusts at the next safe pause without dropping your session or showing a false error. Active tasks and background subagent jobs resume automatically after plugin reloads or server restarts, while manually stopped turns stay stopped.
- **Compaction, forking, and model switching**: Use `/compact` and `/fork` directly, switch between Antigravity and other providers inside the same conversation without losing context, and run multiple Antigravity sessions at the same time.
- **Permissions and rate-limit protection**: File edits, shell commands, web fetches, skills, worktrees, subagents, and interactive questions all go through OpenCode's normal permission prompts. When you hit a quota or rate limit, the plugin pauses retries until the reset window to avoid retry loops, and alerts you to sign-in errors or duplicate Antigravity accounts.

## Reference

<details>
<summary>Settings reference</summary>

| Setting | Default | Description |
| --- | --- | --- |
| **Fallback sign-in method** | cached login | Fallback auth method when no OpenCode connection is set: `oauth-personal`, `oauth-business`, `gemini-api-key`, or `agent-platform`. |
| **Code Mode** | on | Enables the read-only Code Mode sandbox. |
| **Code Mode: Allowed MCP servers** | none | OpenCode MCP servers exposed read-only inside Code Mode. |
| **Code Mode: Denied MCP servers** | none | OpenCode MCP servers excluded from Code Mode proxying. |
| **MCP forwarding** | on | Enables forwarding of allowlisted OpenCode MCP servers to Antigravity sessions. |
| **MCP forwarding: Allowed servers** | none | OpenCode MCP servers passed directly to Antigravity's built-in tool loop. |
| **MCP forwarding: Denied servers** | none | OpenCode MCP servers excluded from ACP forwarding. |
| **OpenCode skills** | on | Exposes OpenCode skills to Antigravity. |
| **Git worktrees** | on | Exposes OpenCode Git worktree tools to Antigravity. |
| **TUI command palette** | on | Shows Antigravity command-palette commands in the TUI. |
| **TUI quota badge** | Auto | Footer quota badge mode: Auto (hides when `opencode-quota` is active), On, or Off. |
| **TUI sidebar quota panel** | on | Shows the sidebar quota and alert panel in the TUI. |
| **Desktop command palette** | on | Shows Antigravity command-palette commands in OpenCode Desktop (Rune). |
| **Desktop quota pill** | on | Shows the composer quota pill in OpenCode Desktop (Rune). |
| **Automatic update checks** | on | Runs 24-hour background update checks in OpenCode TUI and OpenCode Desktop (Rune). |
| **Quota bridge** | on | Serves the local HTTP quota bridge on `127.0.0.1` at `/quota`. |
| **Quota bridge port** | `0` (Auto) | Fixed port (`1` to `65535`) or `0` for an automatic OS-assigned port. Falls back to an automatic port on collision. |
| **Quota bridge token** | generated | HTTP Bearer token (at least 32 characters) for the quota bridge. Raw values are masked after saving. |

</details>

<details>
<summary>Troubleshooting</summary>

- **`agy` missing or invalid `AGY_BIN`**: Install Antigravity CLI, sign in with `agy`, and add it to `PATH`. If OpenCode runs as a background service with a minimal `PATH`, run `opencode service set env AGY_BIN /path/to/agy`.
- **Windows wrapper script only (`.cmd`, `.bat`, `.ps1`)**: Install the compiled `agy.exe` on `PATH` or point `AGY_BIN` to `agy.exe`.
- **`agy` version too old**: Upgrade `agy` to `1.5.1+` (`1.6.0+` recommended).
- **Code Mode runtime missing or outdated**: Install Node.js `24+` or Bun `1.4+` on `PATH`, or turn off **Code Mode** in Antigravity Settings. Run `/agy-status` for exact fix steps.
- **Subagent model errors**: Choose a non-Orchestrator `agy-client/*` model or another model included in your OpenCode provider plan.
- **Claude models capped at 432k context in OpenCode 2.6+**: OpenCode's built-in `opencode.provider.claude-context-caps` plugin caps 1M-context Claude models at `432,000` tokens to reduce long-context quota burn. Opt out by adding `"-opencode.provider.claude-context-caps"` to `plugins` in `opencode.json`.

</details>

## FAQ

- **How does this differ from OAuth-token proxy wrappers?** `opencode-agy-client` runs the official unmodified `agy acp` binary and keeps your credentials, tools, and agent loop inside `agy`. It never extracts or copies OAuth tokens. See [Terms notice](#terms-notice).
- **Does it work on macOS and Linux?** Automated test suites run on Linux, macOS, and Windows in CI, and binary resolution checks standard POSIX paths. Live testing against the `agy` binary currently runs on Windows; open a bug report with `/agy-status verbose` if you hit a macOS or Linux quirk.
- **Does it work with `@slkiser/opencode-quota`?** Yes. The TUI footer quota badge defaults to `Auto` and hides automatically when `opencode-quota` is active. See [docs/advanced.md](https://github.com/bukanpeneliti/opencode-agy-client/blob/main/docs/advanced.md#external-quota-integration-slkiseropencode-quota) for setup steps.
- **What happens if I only have Node.js 22 LTS installed?** Chat, models, skills, worktrees, and subagents work normally. Code Mode checks versions automatically, uses Bun `1.4+` if installed, or disables cleanly with a setup hint in `/agy-status`.

## Advanced documentation

See [docs/advanced.md](https://github.com/bukanpeneliti/opencode-agy-client/blob/main/docs/advanced.md) for environment variables, binary resolution and CLI version milestones, `@slkiser/opencode-quota` integration, local checkout setup, settings keys, permissions mapping, Plugin RPC (`opencode-agy-client/rpc`), and bridge internals.

## Terms notice

`opencode-agy-client` is a direct ACP client: it runs the unmodified `agy acp --stdio` binary, keeps Antigravity's default agent, built-in tools, permissions, and agent loop intact, and adds optional features only through standard Antigravity MCP extensions. Each user signs in with an individual Antigravity account through `agy`. Credentials stay inside `agy`, and sharing or pooling Antigravity account access across users is prohibited. Read the [Antigravity Terms](https://antigravity.google/terms) (Section 6 of the Terms of Service (ToS)) and [FAQ](https://antigravity.google/docs/faq) for the full policy.

**Personal-login enforcement notice:** Google's automated enforcement can still suspend personal Antigravity accounts due to false positives or policy lag, and Google's appeal process grants only one reinstatement per account. If you use a personal login (`oauth-personal`), avoid running high-concurrency sessions, automated spawn/kill test loops, or other third-party Antigravity bridges or proxies on the same account. To avoid personal-account suspension risk, authenticate with a `Gemini API key` (`gemini-api-key`) or `Vertex AI / Agent Platform (ADC)` (`agent-platform`).

## Update and uninstall

- **Update**: Run `opencode plugin update`.
- **Pin a version**: Specify an exact version in your OpenCode config (for example, `opencode-agy-client@0.10.0`).
- **Disable**: Prefix the plugin entry in `plugins` with `-`.

## License

MIT. See [LICENSE](LICENSE).
