# opencode-agy-client

[![npm version](https://img.shields.io/npm/v/opencode-agy-client?style=flat-square)](https://www.npmjs.com/package/opencode-agy-client) [![npm downloads](https://img.shields.io/npm/dm/opencode-agy-client?style=flat-square&label=downloads%2Fmonth)](https://www.npmjs.com/package/opencode-agy-client) [![CI](https://img.shields.io/github/actions/workflow/status/bukanpeneliti/opencode-agy-client/ci.yml?branch=main&style=flat-square&label=CI%20Linux%2FmacOS%2FWindows)](https://github.com/bukanpeneliti/opencode-agy-client/actions/workflows/ci.yml) <a href="https://opencode.ai"><picture><source media="(prefers-color-scheme: dark)" srcset="https://opencode.ai/brand/badges/opencode-works-with-g-dark-20.svg"><img alt="Works with OpenCode" src="https://opencode.ai/brand/badges/opencode-works-with-g-light-20.svg" height="20"></picture></a>

Use Google Antigravity models inside OpenCode through the official [Antigravity CLI (`agy`)](https://antigravity.google/docs/cli/acp/). Your login stays inside `agy` (this plugin never reads or copies OAuth tokens), and you get live quota tracking, OpenCode permissions, Code Mode, skills, Git worktrees, and subagents out of the box. See [Sign-in and account safety](#sign-in-and-account-safety) for policy details.

![Antigravity Client in OpenCode Desktop (Rune): composer quota pill, live quota popover, and in-place refresh](https://raw.githubusercontent.com/bukanpeneliti/opencode-agy-client/main/docs/assets/demo.gif)

<details>
<summary>Watch higher-resolution video walkthrough</summary>

https://github.com/user-attachments/assets/4162771d-cf2d-4357-8552-4fd60dd96833

</details>

## Quick start

You need **OpenCode v2** (`v2.6.4+` recommended; `v2.6.7+` for OpenCode Web UI) and the **Antigravity CLI (`agy` `1.5.1+`, `1.6.3+` recommended)**.

1. **Install and sign in to `agy`** (skip if you already use it): install the [Antigravity CLI](https://antigravity.google/docs/install/?tab=cli), run `agy` once, and complete sign-in.
2. **Add the plugin to OpenCode**:

```sh
opencode plugin add opencode-agy-client@latest
```

3. **Connect and pick a model**: open OpenCode, run `/connect` (or `opencode auth login agy-client`), choose **Antigravity Client (ACP)**, and select any `agy-client/*` model.
4. **Verify your setup**: run `/agy-status` and confirm it shows connected with your available models.

![Antigravity Client (ACP) models in OpenCode Settings](https://raw.githubusercontent.com/bukanpeneliti/opencode-agy-client/main/docs/assets/models.png)

<details>
<summary>Or let your OpenCode agent set it up for you (copy-paste prompt)</summary>

```text
Install and verify opencode-agy-client for me.

1. Check that `agy` (1.5.1+) is installed, signed in, and on PATH. If it is missing or older, stop and tell me what to install.
2. Run `opencode plugin add opencode-agy-client@latest` (ask me first if I prefer a pinned version or GitHub install).
3. Restart OpenCode if needed, then guide me through `/connect` (Antigravity Client (ACP)) and selecting an `agy-client/*` model.
4. Run `/agy-status verbose` and show me the `agy` path, sign-in source, and model catalog lines so I can confirm everything is connected.
5. Tell me when I am ready to start a normal session.
```

</details>

<details>
<summary>Optional requirements and other install options</summary>

- **Code Mode runtime (optional)**: Code Mode uses Node.js `24+` or Bun `1.4+`. If neither is installed, chat and all other features still work normally, and `/agy-status` shows how to enable Code Mode later.
- **Pin a version or install from GitHub**:
  ```sh
  opencode plugin add opencode-agy-client@0.12.2
  opencode plugin add github:bukanpeneliti/opencode-agy-client#0.12.2
  ```
- **Legacy Electron Desktop**: Pin version `0.8.0`.
- **Platform**: Automated tests run on Linux, macOS, and Windows; live `agy` CLI testing is currently verified on Windows. See [docs/advanced.md](https://github.com/bukanpeneliti/opencode-agy-client/blob/main/docs/advanced.md#binary-resolution-and-cli-versions) for binary search paths and `AGY_BIN`.

</details>

## What you get

Everything works with zero configuration. New Antigravity models appear automatically from `agy` with reasoning effort levels, live tool progress, and support for image, PDF, audio, video, and file attachments (inline media up to 20 MiB per item and 30 MiB total per turn, with automatic link or file-notice fallback for larger files).

### OpenCode Desktop (Rune), Web, and TUI

- **Desktop (Rune) and OpenCode Web (`v2.6.7+`)**: Loads automatically with an **Antigravity** Settings page, a live composer quota pill (with pace details and one-click refresh), quota badges in the model picker, a titlebar update indicator, and alerts.
- **TUI**: Adds command-palette dialogs (**Antigravity: Settings**, **Antigravity: Show status**, **Antigravity: Show quota**), a footer quota badge, a sidebar quota and alert panel, and daily update checks.

![Antigravity Settings dialog in OpenCode TUI](https://raw.githubusercontent.com/bukanpeneliti/opencode-agy-client/main/docs/assets/tui.png)

<details>
<summary>See the Desktop quota popover</summary>

![Antigravity composer quota pill and popover in OpenCode Desktop (Rune)](https://raw.githubusercontent.com/bukanpeneliti/opencode-agy-client/main/docs/assets/rune-desktop.png)

</details>

### Code Mode and MCP servers

Code Mode lets Antigravity search files, read code, fetch web pages, inspect your OpenCode workspace, and query your OpenCode MCP servers in a single step, so exploring large projects takes fewer turns. Foreground runs stream live inner tool cards (`execute` with the `</>` code viewer, `codemode_search`, and dotted `server.tool` chips), and long scripts can run in the background (up to 15 minutes) in an isolated process.

You can control which OpenCode MCP servers Antigravity can use in **Antigravity Settings** (per-server switches in Desktop; toggle pickers in TUI):

- **Code Mode MCP servers**: Follows your connected OpenCode MCP servers by default (minus any you deny), or you can pick a specific list. Built-in tools and read-only MCP tools run directly; OpenCode MCP tools that change files or state ask for OpenCode permission first.
- **MCP forwarding**: Passes chosen OpenCode MCP servers directly to Antigravity's built-in tool loop (none are forwarded until you allow them; OAuth and identity-authenticated remote servers are excluded).

Skip MCP servers that are already configured in `agy` (`agy mcp list`) to avoid running duplicates.

<details>
<summary>See Code Mode in action</summary>

![Code Mode execute call expanded in OpenCode Web showing batched tools.glob and tools.read with JSON output](https://raw.githubusercontent.com/bukanpeneliti/opencode-agy-client/main/docs/assets/code-mode.gif)

</details>

### Subagents

- **Antigravity to OpenCode subagents**: Antigravity can run background tasks on your OpenCode subagents (such as `@explore`, `@general`, or custom subagents), send follow-ups after a task finishes, and cancel running jobs. Read-only subagents stay read-only.
- **Other models to Antigravity**: Call an Antigravity model as a subagent from any other OpenCode model by listing available models with `agy models` and adding an agent in `opencode.jsonc` (or `.opencode/agents/<name>.md`):

```jsonc
{
  "agents": {
    "agy-reader": {
      "description": "Read-only repository analysis through Antigravity",
      "mode": "subagent",
      "model": "agy-client/<model-name>"
    }
  }
}
```

Antigravity Orchestrator models do not support OpenCode subagents, and delegation stays one level deep.

<details>
<summary>See subagents in action</summary>

![Antigravity delegating a task to the OpenCode @explore subagent on a non-agy-client model](https://raw.githubusercontent.com/bukanpeneliti/opencode-agy-client/main/docs/assets/subagents.gif)

</details>

### Skills and Git worktrees

Your OpenCode skills are available inside Antigravity sessions automatically (manual-only skills stay hidden until you ask for them and request permission first). Antigravity can also list, create, switch between, and safely remove (with your permission) OpenCode Git worktrees. Both can be turned off in **Antigravity Settings**.

<details>
<summary>See skills in action</summary>

![Antigravity loading an OpenCode skill via opencode-skill in OpenCode Web](https://raw.githubusercontent.com/bukanpeneliti/opencode-agy-client/main/docs/assets/skills.gif)

</details>

### Sessions, permissions, and rate-limit protection

- **Keep working without losing state**: Send follow-up messages mid-turn, ask quick `/btw` side questions in an isolated Antigravity session without disturbing active work, recover active turns after reloads or server restarts, use `/compact` and `/fork`, switch between Antigravity and other providers in the same chat, and run multiple sessions at once.
- **Native OpenCode permissions and forms**: File edits, shell commands, skills, worktrees, subagents, and state-changing MCP calls go through OpenCode's normal permission prompts; interactive questions use OpenCode's native form UI.
- **Automatic rate-limit pauses**: If you hit a quota or rate limit, the plugin pauses retries until the reset window and alerts you to sign-in or duplicate-account issues.

## Commands and settings

Run these slash commands in chat (matching actions are also in the Desktop and TUI command palettes):

- `/agy-status` (add `verbose` for full paths and diagnostics): Shows plugin and `agy` versions, sign-in source, active sessions, models, quota, and feature status.
- `/agy-quota`: Shows your current Antigravity quota.
- `/agy-refresh`: Refreshes the current session's `agy` connection while keeping your chat history.

Native Antigravity slash commands (such as `/plan`, `/grill-me`, `/browser`, `/schedule`, `/teamwork`, `/learn`, `/boost`, and `/swarm`) pass through as normal prompt text on `agy-client/*` models, while OpenCode's own slash commands (`/goal`, `/compact`, `/btw`) stay native.

To change settings, open **Settings → Antigravity** in Desktop or Web, or run **Antigravity: Settings** from the TUI command palette. UI, update, and quota bridge settings apply immediately; feature toggles, MCP settings, and fallback sign-in apply to new sessions automatically (or immediately after `/agy-refresh`).

<details>
<summary>All settings</summary>

| Setting | Default | Description |
| --- | --- | --- |
| **Fallback sign-in method** | `Automatic` | Sign-in method when no OpenCode connection is set (uses `ANTIGRAVITY_ACP_AUTH_METHOD` if set, or your saved `agy` login): `oauth-personal`, `oauth-business`, `gemini-api-key`, or `agent-platform`. |
| **Code Mode** | on | Enables the Code Mode runner. |
| **Code Mode MCP servers** | `All connected` | Turn individual OpenCode MCP servers on or off for Code Mode (shown as per-server switches in Desktop and a toggle picker in TUI). |
| **MCP forwarding** | on | Enables passing selected OpenCode MCP servers directly to Antigravity sessions. |
| **MCP forwarding servers** | `None` | Choose OpenCode MCP servers to connect directly to Antigravity's built-in tool loop (shown as per-server switches in Desktop and a toggle picker in TUI). |
| **OpenCode skills** | on | Makes OpenCode skills available to Antigravity. |
| **Git worktrees** | on | Enables OpenCode Git worktree tools in Antigravity. |
| **TUI command palette** | on | Shows Antigravity actions in the TUI command palette (**Antigravity: Settings** stays available). |
| **TUI quota badge** | `Auto` | Footer quota badge: `Auto` (hides when `opencode-quota` is active), `Always`, or `Off`. |
| **TUI sidebar quota panel** | on | Shows the sidebar quota and alert panel in the TUI. |
| **Desktop command palette** | on | Shows Antigravity actions in the Desktop command palette. |
| **Desktop quota pill** | `Auto` | Composer quota pill in Desktop: `Auto` (Antigravity models only), `Always`, or `Off`. |
| **Automatic update checks** | on | Checks npm for plugin updates every 24 hours. |
| **Quota bridge** | on | Serves local quota data on `127.0.0.1` at `/quota`. |
| **Quota bridge port** | `Automatic` | Leave empty for an automatic localhost port, or enter a fixed port (`1` to `65535`). |
| **Quota bridge token** | `Temporary` | Temporary session token per run, or enter 32+ characters to save a fixed Bearer token (masked after saving). |

</details>

## Sign-in and account safety

Run `/connect` (or `opencode auth login agy-client`) and pick one of four sign-in methods:

- `Google login (personal, with agy)`
- `Google login (Work or Enterprise, with agy)`
- `Gemini API key` (stored in OpenCode's credential store)
- `Vertex AI / Agent Platform (Application Default Credentials)`

If you skip `/connect`, the plugin uses your saved **Fallback sign-in method** or your cached `agy` login.

**How this plugin follows Antigravity Terms:** `opencode-agy-client` runs the unmodified `agy acp --stdio` binary, keeps Antigravity's agent, tools, permissions, and credentials inside `agy`, and adds optional features only through standard MCP extensions. Each user must sign in with an individual account; sharing or pooling accounts is prohibited. Read the [Antigravity Terms](https://antigravity.google/terms) (Section 6) and [FAQ](https://antigravity.google/docs/faq) for the full policy.

**Personal Google login notice:** Google's automated enforcement can still suspend personal Antigravity accounts due to false positives or policy lag, and appeals grant only one reinstatement per account. If you use `Google login (personal, with agy)`, avoid high-concurrency sessions, automated spawn/kill test loops, or other third-party Antigravity proxies on the same account. To avoid personal-account suspension risk, use `Gemini API key` or `Vertex AI / Agent Platform (Application Default Credentials)`.

## Troubleshooting and FAQ

<details>
<summary>Troubleshooting</summary>

- **`agy` not found or invalid `AGY_BIN`**: Install the Antigravity CLI, sign in with `agy`, and add it to `PATH`. If OpenCode runs as a background service with a minimal `PATH`, run `opencode service set env AGY_BIN /path/to/agy`.
- **Windows wrapper script only (`.cmd`, `.bat`, `.ps1`)**: Put the compiled `agy.exe` on `PATH` or point `AGY_BIN` to `agy.exe`.
- **`agy` version too old**: Upgrade `agy` to `1.5.1+` (`1.6.3+` recommended).
- **Code Mode runtime missing**: Install Node.js `24+` or Bun `1.4+`, or turn off **Code Mode** in Antigravity Settings. Run `/agy-status` for exact steps.
- **Subagent model errors**: Pick a non-Orchestrator `agy-client/*` model or another model from your OpenCode provider plan.
- **Blank OpenCode Desktop (Rune) window after installing or updating**: If the sidebar draws but the main pane is empty, fully quit and reopen the app. If it persists, remove the plugin (`opencode plugin remove opencode-agy-client@latest`) and reopen the app, then report your OpenCode Desktop version and timing in an issue (see [#1](https://github.com/bukanpeneliti/opencode-agy-client/issues/1) and [anomalyco/opencode#75953](https://github.com/anomalyco/opencode/issues/75953)).
- **Claude models capped at 432k context in OpenCode 2.6+**: OpenCode's built-in `opencode.provider.claude-context-caps` plugin caps 1M-context Claude models at `432,000` tokens. Add `"-opencode.provider.claude-context-caps"` to `plugins` in `opencode.json` to opt out.

</details>

- **Does it work on macOS and Linux?** Automated tests run on Linux, macOS, and Windows, and binary lookup checks standard POSIX paths. Live `agy` testing currently runs on Windows; open an issue with `/agy-status verbose` if you hit a macOS or Linux problem.
- **Does it work with `@slkiser/opencode-quota`?** Yes. The TUI quota badge defaults to `Auto` and hides automatically when `opencode-quota` is active. See [docs/advanced.md](https://github.com/bukanpeneliti/opencode-agy-client/blob/main/docs/advanced.md#external-quota-integration-slkiseropencode-quota) for setup details.
- **What if I only have Node.js 22 LTS?** Chat, models, skills, worktrees, and subagents work normally. Code Mode uses Bun `1.4+` if installed, or turns itself off cleanly with a hint in `/agy-status`.

## Update, uninstall, and advanced docs

- **Update**: `opencode plugin update`
- **Disable**: Prefix the plugin entry in `plugins` with `-`.
- **Advanced docs**: See [docs/advanced.md](https://github.com/bukanpeneliti/opencode-agy-client/blob/main/docs/advanced.md) for environment variables, CLI version milestones, local checkout setup, raw settings keys, permissions mapping, Plugin RPC, and internals.

## License

MIT. See [LICENSE](LICENSE).
