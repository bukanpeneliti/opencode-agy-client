# AGENTS.md

`opencode-agy-client` is a local OpenCode v2 plugin providing a strict thin-client Antigravity provider (`opencode-agy-client/*` over `agy acp`), read-only Code Mode over MCP, and a headless subagent delegation tool (`agy` over `agy -p`).

## Policy References

- Google Antigravity Additional Terms of Service (Section 6, updated December 1, 2026): https://antigravity.google/terms
- Google Antigravity Official FAQ: https://antigravity.google/docs/faq

## Module Roles

- `src/index.ts`: Registers the `opencode-agy-client` provider, session hooks (including optional non-Antigravity title generation), `agy` headless tool, and local utility commands (`/agy-status`, `/agy-quota`, `/agy-reset`).
- `src/acp-client.ts`: Spawns and communicates with `agy acp --stdio` over NDJSON JSON-RPC and passes MCP servers on session creation, resume, and fork.
- `src/code-mode-config.ts`: Builds the ACP stdio MCP server entry, validates Code Mode options, and converts opt-in OpenCode MCP servers to ACP entries.
- `src/code-mode-mcp.mjs`: Implements the standalone MCP server and isolated read-only Code Mode worker.
- `src/delegate-mcp.mjs`: Implements the `opencode-delegate` stdio MCP shim (`opencode_delegate`, `opencode_delegate_status`, `opencode_delegate_cancel`) with concurrent request tracking and agent descriptions.
- `src/delegate-broker.ts`: Validates delegation options, builds per-session ACP MCP entries, serves local HTTP IPC, and owns capabilities, concurrent/background/continuable child sessions, permission gates, security hooks, and cleanup.
- `src/session-bridge.ts`: Implements AI SDK v3 `LanguageModelV3`, native tool event streaming, tool input/output normalization, permission forwarding, session pre-warming, native compaction, context usage preservation, batch subagent notice suppression, interrupt recovery, and cooldown circuit breakers.
- `src/prompt-guard.ts`: Enforces thin prompt extraction (including image, PDF, and file link attachments), local title derivation, cross-model history checks, and capped plain-text handoff formatting.
- `src/headless-runner.ts`: Validates arguments and runs `agy --input-format stream-json --output-format stream-json` for delegated subagent tasks.
- `src/binary.ts`: Resolves the `agy` binary path, prepares child environment variables, and terminates process trees.

## Antigravity ToS Section 6 (Verbatim)

> Do not abuse, harm, interfere with, or disrupt the Service. This includes, but is not limited to: (a) using entitlements or credentials (such as OAuth tokens) provided by the Antigravity service directly within third-party software, tools, or services outside the official Antigravity runtime; (b) modifying or bypassing the Antigravity runtime, or repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference backend; or (c) sharing, pooling, or reselling individual entitlements across multiple users. However, running the unmodified Antigravity harness through its supported interfaces—such as wrapping it with a third-party user interface (e.g., via agent client protocol), calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode, or configuring it through supported customization and extension mechanisms (such as custom agents, MCP servers, skills, rules, hooks, plugins, or supported prompt extensions)—is permitted. Violations may result in suspension of your Antigravity access with an appeal path for re-enablement. This will have no impact on your broader Google account.

## Operational and Security Guardrails (Non-ToS)

- Pass `windowsHide: true` and `shell: false` on every child `spawn` so Windows runs without flashing console windows or invoking a shell.
- Keep `--sandbox` enabled by default on `agy -p`, confine `dir` inside `realpathSync(workspaceRoot)`, reject flag-like arguments starting with `-`, and redact secrets from captured stdout and stderr.
- Keep the 60-second cooldown circuit breaker in `session-bridge.ts` for `429`, `403`, `RESOURCE_EXHAUSTED`, and `PERMISSION_DENIED` responses to prevent automated retry loops.
- Keep Code Mode read-only. Expose only `read`, `glob`, `grep`, and `webfetch`; confine file access to the session workspace; reject sensitive files; and run each script in a terminable worker with output, file-size, tool-call, and time limits.
- Block loopback, private, link-local, and cloud-metadata addresses in `webfetch`, including redirects. Sanitize the MCP server and worker environment before executing scripts.
- Map `opencode_execute` permission requests to `antigravity.opencode_execute`, omit script text from permission metadata, and scrub and cap streamed Code Mode inputs and results.
- Pass only the workspace path and numeric limits in the Code Mode MCP environment. Never pass credentials, provider settings, session administration data, or account-routing controls.
- Keep delegation on a separate `opencode-delegate` stdio MCP server. Bind each per-session capability to one root `opencode-agy-client` session and workspace, and keep its IPC endpoint and token out of Code Mode workers.
- Require an explicit `opencode_agy_client.delegate` permission decision before creating a child session. Support configured non-`opencode-agy-client` OpenCode subagents (including `@agent-name` routing via MCP instructions), enforce depth one in the broker, reject recursive or non-root callers, and force a configured non-`opencode-agy-client` chat model.
- Deny shell, process execution, subagents, `agy`, external directories, and credential paths in delegated children. Remove delegation tools from child context, count tool calls, scrub output, and abort on model drift or parent lifecycle events.
- Keep the unmodified `agy acp` runtime, default Antigravity agent, built-in tools, and native agent loop enabled. Code Mode and delegation are additional MCP tools, not an external agent loop or raw model proxy.
