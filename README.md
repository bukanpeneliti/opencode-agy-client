# opencode-agy-client

`opencode-agy-client` is an OpenCode v2 plugin that registers the `opencode-agy-client` provider. The provider runs the unmodified Antigravity harness through `agy acp` and streams its native tools, permissions, and compaction behavior into OpenCode. It also adds a read-only Code Mode worker and a delegation broker for OpenCode subagents.

## Prerequisites

- Antigravity CLI (`agy`) installed, signed in, and available on `PATH`. Set `AGY_BIN` to override the binary path. `AGY_BIN` is trimmed, one pair of surrounding single or double quotes is stripped, and the result must point to an executable file.
- `agy` version 1.5.1 or later for ACP. `agy` version 1.5.22 or later for JSON quota output.
- OpenCode v2.4.5 tested.
- Node.js or Bun on `PATH` for Code Mode workers, or disable Code Mode in the options.

Platform support: Windows is tested. macOS and Linux code paths exist in the source and remain untested.

## Install

GitHub route:

```sh
opencode plugin add github:bukanpeneliti/opencode-agy-client#v0.2.0
```

npm route:

```sh
opencode plugin add opencode-agy-client@0.2.0
```

Local directory route: add a relative path entry in `opencode.jsonc`.

```jsonc
{
  "plugins": ["./plugins/opencode-agy-client"]
}
```

Complete `opencode.jsonc` example with options (example values only; `delegate.model` has no shipped default):

```jsonc
{
  "plugins": [
    {
      "package": "opencode-agy-client@0.2.0",
      "options": {
        "authMethod": "oauth-personal",
        "codeMode": {
          "mcpAllow": ["onesearch", "osm-mcp-server", "firecrawl"],
          "mcpDeny": []
        },
        "mcpForward": {
          "allow": ["browse"]
        },
        "delegate": {
          "model": {
            "providerID": "opencode-go",
            "id": "deepseek-v4.1-flash",
            "variant": "max"
          },
          "defaultAgent": "explore"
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

## Authentication

By default the plugin reuses the cached login from interactive `agy` sign-in. Set `authMethod` in the plugin options, or the `ANTIGRAVITY_ACP_AUTH_METHOD` environment variable, to select an explicit method. Accepted values are `oauth-personal`, `oauth-business`, `gemini-api-key`, and `agent-platform`.

`GEMINI_API_KEY` is required only for the `gemini-api-key` method. In the spawned `agy` child environment, the plugin retains `GEMINI_API_KEY`, `GOOGLE_API_KEY`, and `GOOGLE_APPLICATION_CREDENTIALS` for `gemini-api-key`, retains `GOOGLE_APPLICATION_CREDENTIALS` for `agent-platform`, and removes the colliding keys the selected method does not use. It always scrubs the quota bridge token.

An unknown `authMethod` option value or `ANTIGRAVITY_ACP_AUTH_METHOD` value is ignored. `/agy-status` shows `auth warning: Unknown authMethod "<value>" ignored; using cached agy login.` Resolution then continues to the next source and otherwise uses the cached `agy` login.

## Options

| Option | Description |
| --- | --- |
| `authMethod` | ACP auth method: `oauth-personal`, `oauth-business`, `gemini-api-key`, or `agent-platform`. Omit the option to reuse the cached `agy` login. |
| `codeMode` | `false` disables Code Mode. An object enables it with optional `enabled`, `mcpAllow`, and `mcpDeny` fields. |
| `codeMode.mcpAllow` | OpenCode MCP server names eligible for host-side read-only proxying. Default: none. |
| `codeMode.mcpDeny` | OpenCode MCP server names removed from the Code Mode allowlist. Default: empty. |
| `mcpForward` | Object forwarded to Antigravity as ACP MCP servers. Default allowlist: none. |
| `mcpForward.allow` / `mcpForward.deny` | Allow and deny lists for forwarded servers. `mcpForward.enabled` set to `true` with no `allow` list forwards nothing. |
| `delegate` | `false` disables delegation. An object enables the delegation broker when `delegate.model` is configured; without it, delegation stays disabled. |
| `delegate.model` | Child session model as `{ providerID, id, variant }`. No shipped default: delegation stays disabled until `delegate.model` is configured. The `opencode-agy-client` provider is rejected here. |
| `delegate.defaultAgent` | Subagent used when a delegation call omits `agent`. Default: `explore`. |
| `quotaBridge` | Loopback quota bridge options, served on `127.0.0.1` at `/quota`. |
| `quotaBridge.enabled` | Set to `false` to disable the quota bridge. Any other value keeps it enabled. |
| `quotaBridge.port` | Integer port from 0 to 65535. `0` selects an ephemeral port. Precedence: this option, then `OPENCODE_AGY_QUOTA_BRIDGE_PORT` (valid range 1 to 65535), then the ephemeral default `0`. Invalid values are ignored with a startup warning in `/agy-status`. When a configured nonzero port is busy (`EADDRINUSE`), startup retries once on an ephemeral port and `/agy-status` marks the result `(fallback port)`. |
| `quotaBridge.token` | Non-empty string token for the quota bridge. Precedence: this option, then `OPENCODE_AGY_QUOTA_BRIDGE_TOKEN`, then a generated token. Invalid values are ignored with a startup warning in `/agy-status`. |

## Environment variables

| Variable | Description |
| --- | --- |
| `AGY_BIN` | Path to the `agy` binary. Takes precedence over `PATH` lookup. The value is trimmed, one pair of surrounding quotes is stripped, and it must point to an executable file. |
| `ANTIGRAVITY_ACP_AUTH_METHOD` | ACP auth method override. The `authMethod` plugin option takes precedence when both are set. |
| `OPENCODE_AGY_CLIENT_NODE_BIN` | Path to a Node.js or Bun executable for Code Mode workers. |
| `OPENCODE_AGY_QUOTA_BRIDGE_PORT` | Loopback quota bridge port, valid range 1 to 65535. Default: ephemeral (`0`), unless `quotaBridge.port` is configured. |
| `OPENCODE_AGY_QUOTA_BRIDGE_TOKEN` | Token for the loopback quota bridge. The plugin generates one when the variable and `quotaBridge.token` are unset. |
| `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `http_proxy`, `https_proxy`, `no_proxy`, `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS` | Copied from the parent environment to Code Mode workers when present. |

## Commands

Local commands:

- `/agy-status`: show ACP session, process, model catalog, and cooldown status, plus the resolved `agy` binary path (or its resolution error), auth method with source (`option`, `environment`, or `cached-login`) and any auth warning, Code Mode worker Node and worker paths (or `not built yet`), quota bridge state and URL, startup warnings, and the delegation model when configured.
- `/agy-quota`: show formatted Antigravity quota from `agy usage`.
- `/agy-reset`: reset the current session's ACP process and stored ACP session ID.

Workflow commands forward to Antigravity ACP and require an `opencode-agy-client/*` model on the session: `/agy-goal`, `/plan`, `/grill-me`, `/browser`, `/schedule`, `/teamwork`, `/learn`, `/boost`, `/swarm`.

## Permissions

Native Antigravity tools map to OpenCode permissions: `read` and `search` map to `read`; `edit`, `delete`, and `move` map to `edit`; `execute` maps to `shell`; `fetch` maps to `webfetch`. Other tool kinds map to `antigravity.<kind>`.

Code Mode `execute` requests map to `antigravity.opencode_execute`. Delegation requests map to `opencode_agy_client.delegate` and require an explicit decision before a child session is created.

Orchestrator models omit the delegation tools by design.

## Troubleshooting

- `agy` missing: the plugin reports `Antigravity CLI ("<binary>") was not found. Install Antigravity CLI, sign in with "agy", and ensure "agy" is in PATH (or set AGY_BIN).` Install Antigravity CLI, sign in, and put `agy` on `PATH` or set `AGY_BIN`.
- Invalid `AGY_BIN`: the plugin reports `AGY_BIN does not point to an executable file: <value>. Set AGY_BIN to the agy executable path or unset it.` Set `AGY_BIN` to the native `agy` executable path, or unset it to use `PATH` lookup.
- Windows `agy` shim only: when `PATH` contains only a `.cmd`, `.bat`, or `.ps1` shim, the plugin reports `Found agy shim at <path>, but a native agy executable is required. Install the native executable (agy.exe) on PATH or set AGY_BIN to it.` Windows lookup also searches `PATHEXT` extensions and prefers a native `.EXE` match in any `PATH` directory over shim matches.
- Unknown auth method: `/agy-status` shows `auth warning: Unknown authMethod "<value>" ignored; using cached agy login.` Use one of `oauth-personal`, `oauth-business`, `gemini-api-key`, or `agent-platform`.
- `agy` below 1.5.1: upgrade Antigravity CLI. ACP sessions require version 1.5.1 or later, and JSON quota output requires version 1.5.22 or later.
- Code Mode worker missing: add Node.js or Bun to `PATH`, set `OPENCODE_AGY_CLIENT_NODE_BIN` to the executable, or disable Code Mode with `"codeMode": false`.
- Quota port collision: a configured nonzero `quotaBridge.port` or `OPENCODE_AGY_QUOTA_BRIDGE_PORT` retries once on an ephemeral port, and `/agy-status` shows `(fallback port)`. Set `quotaBridge.port` or the environment variable to a free loopback port to pin a specific port.
- Delegate model entitlement errors: the configured `delegate.model` account lacks access to that model. Pick a model entitled for the account that runs OpenCode subagents, and keep the provider outside `opencode-agy-client`.

## Terms notice

Each user signs in with an individual Antigravity account through `agy`. Credentials stay inside the `agy` runtime. Sharing or pooling Antigravity entitlements across users is prohibited. See the Antigravity terms for the full policy.

## Update and uninstall

Update with `opencode plugin update`. Pin an exact version in the package spec (for example `opencode-agy-client@0.2.0`) to hold that version. Disable the plugin by prefixing its `plugins` entry with `-`.

## License

MIT. See [LICENSE](LICENSE).
