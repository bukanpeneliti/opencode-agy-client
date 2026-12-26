# Contributing to opencode-agy-client

The changes most likely to be accepted are:

- Bug fixes
- Cross-OS or environment-specific fixes
- Regression tests
- Documentation improvements

Open an issue first to align before implementing new features, TUI or Rune Desktop UI changes, or RPC and settings schema changes. PRs that ignore these guardrails may be closed.

## Antigravity Terms of Service

`opencode-agy-client` wraps the unmodified `agy` CLI over ACP (`agy acp`). Stay within [Antigravity Terms of Service Section 6](https://antigravity.google/terms):

- Keep the unmodified `agy` runtime and native agent loop intact.
- Do not read, copy, print, or reuse OAuth tokens or credential files outside `agy`.
- Do not turn the harness into a raw model proxy or external agent loop.

PRs that violate these rules will be closed.

## Development Setup

Prerequisites:

- Node.js 24 or later (required for Code Mode workers)
- Bun 1.4 or later
- `agy` CLI installed locally (needed only for live verification)

Install dependencies without generating a lockfile:

```bash
npm install --no-package-lock
```

Keep `package-lock.json` and `bun.lock` uncommitted.

### Verification

Run the checks matching your changes before opening a PR:

```bash
npm run typecheck
bun test
```

Run these additional checks when touching the listed files:

- `src/tui.tsx`, `src/tui-helpers.ts`, or `src/rpc.ts`: `npm run check:tui` and `bun test test/tui.test.ts`
- `src/rune/*`, `src/rune-helpers-entry.ts`, or `src/rpc.ts`: `npx tsc --noEmit -p src/rune/tsconfig.json` and `bun test test/rune-plugin.test.ts`
- `src/tui-helpers.ts`, `src/gui-helpers.ts`, `src/rpc-events.ts`, or `src/rune-helpers-entry.ts`: `npm run build:rune`
- Stateful or concurrent `src/` modules: `npx tear test test/<affected>.tear.ts --runs 200`

Contributors do not need a separate live worktree (`opencode-agy-client-live`) to submit a unit-tested PR. Maintainer live-worktree and release workflows are documented in [`AGENTS.md`](./AGENTS.md) and [`RELEASING.md`](./RELEASING.md).

## Pull Requests

- Base branches on `main` and complete [`.github/pull_request_template.md`](./.github/pull_request_template.md).
- Link bug-fix PRs to an existing issue using `Fixes #123` or `Closes #123` in the PR description.
- Use conventional titles: `type(scope): summary` (`fix`, `feat`, `docs`, `chore`, `refactor`, `test`; scope is optional).
- Keep PRs focused, small, and written in your own words. Explain what you tested and how a reviewer can verify it. Include screenshots or recordings for TUI or Rune Desktop UI changes. Long, AI-generated descriptions without clear verification may be closed.
- Pass `windowsHide: true` and `shell: false` on every child `spawn`. Never log or return credentials or auth files.

## Issues

Use the Bug report or Feature request template when opening an issue. Include `/agy-status verbose` output on bug reports when possible; the plugin scrubs tokens and secrets automatically.
