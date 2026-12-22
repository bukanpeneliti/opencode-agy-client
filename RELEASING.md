# Releasing opencode-agy-client

Principle: the version lives in `package.json`. `scripts/bump-version.mjs` propagates it to every duplicated literal, and `scripts/release-check.mjs` verifies sync before anything is tagged or published. Tags are plain `X.Y.Z` only, never `vX.Y.Z`.

## One-time setup: npm trusted publishing

Status: trusted publishing is configured and validated by the 0.2.1 staged publish approved on 2026-12-07.

On npmjs.com, open the `opencode-agy-client` package settings and add a Trusted Publisher (GitHub Actions) with these fields:

- Publisher: GitHub Actions
- Organization or user: `bukanpeneliti`
- Repository: `opencode-agy-client`
- Workflow filename: `release.yml` (filename only, not the full path; the workflow file must exist at `.github/workflows/release.yml`)
- Environment name: blank
- Allowed actions: direct `npm publish` stays UNCHECKED; enable only `npm stage publish`. Trusted publishing for this package is stage-only per the npm package settings, so the workflow stages and a maintainer approves each staged version on npmjs.com with 2FA.

Requirements (per npm docs): npm CLI 11.5.1 or later, Node 22.14.0 or later, GitHub-hosted runners, and `id-token: write` in the workflow. Provenance attestations are generated automatically for trusted-publishing publishes from GitHub Actions; no token secret is stored in the repository.

Also confirm the maintainer npm account has 2FA with auth-and-writes enabled. Expiry rule: a newly created trusted-publisher configuration must complete its first publish within 2 days or it expires and must be recreated.

## Normal release steps

1. Update `CHANGELOG.md`: rename `## Unreleased` to `## X.Y.Z - YYYY-MM-DD` and write the entries in the split-area format (see [Release notes format](#release-notes-format)).
2. Bump the version: `node scripts/bump-version.mjs X.Y.Z` (plain number, no leading `v`). This also restores an empty `## Unreleased` heading above the new release section in `CHANGELOG.md`.
3. Run tests and the pre-commit gate: `bun test` (and `npm run test:tear` when concurrency or lifecycle code changed), plus `npm run build:rune`, `bun test test/rune-plugin.test.ts test/tui.test.ts`, and `npm run check:tui` whenever UI, RPC, or shared helper files changed, then `node scripts/release-check.mjs --online --skip-git`. It must PASS all checks (git status and tag checks are skipped here and verified in step 5).
   - The gate runs `tsc --noEmit` as check `3b` when `typescript` is installed in `node_modules` and `npm run check:tui` as check `3c` when `bun` is installed. When either tool is missing, the gate warns and skips that check, so install devDependencies and Bun before running the local gate.
4. Live smoke test on the maintainer machine, in a session that prompts the model:
   - `/agy-status verbose` shows the `agy` binary, auth, Code Mode worker, and quota bridge lines.
   - The prompted-session `/agy-quota` delivers the quota table.
   - One normal read prompt succeeds.
   - `AgyRpc` `status` and `quota` calls return data. When testing TUI or Rune Desktop GUI changes, also check the optional `./tui` commands, settings dialog, sidebar quota panel, and footer quota badge, and the Rune Desktop GUI (`src/rune/`, exported via `./gui-experimental`) `Antigravity` settings page, commands, quota pill (including pace sublines, hover tooltips, and in-place `Refresh quota`), and status and quota dialogs.
5. Commit the release changes, then run `node scripts/release-check.mjs --online` on the clean tree to verify the git status check before tagging (a WARN for "tag not created yet" is expected at this point).
6. Trigger the release by either path:
   - (a) Create an annotated tag: `git tag -a X.Y.Z -m "opencode-agy-client X.Y.Z"`, then push the tag from the maintainer terminal: `git push origin X.Y.Z`. Note: direct `git push origin <tag>` from the agent shell was rejected by shell configuration policy in this environment on 2026-12-07, so push the tag from your own terminal.
   - (b) `gh release create X.Y.Z --title X.Y.Z --notes-file <notes>`, which creates the tag and triggers the release workflow. Use path (a) as the normal trigger; path (b) is only for manually creating the GitHub Release.
7. The workflow (`.github/workflows/release.yml`) verifies the tag equals the `package.json` version, runs `scripts/release-check.mjs`, and stages the package on npm with provenance via trusted publishing (stage-only; see One-time setup). The workflow does not publish directly and does not create the GitHub Release.
8. Maintainer approval and GitHub Release:
   - Approve the staged version on npmjs.com Staged Packages with 2FA.
   - After approval, extract the notes and create the GitHub Release: `node scripts/extract-release-notes.mjs X.Y.Z --out release-notes.md`, then `gh release create X.Y.Z --title X.Y.Z --notes-file release-notes.md`. Creating the release re-runs the workflow via the release published event; that rerun skips staging harmlessly via the npm-check already-published skip.
9. Verify the outcome:
   - `npm view opencode-agy-client dist-tags.latest` prints `X.Y.Z`.
   - Clean-profile gate: `opencode plugin add opencode-agy-client@X.Y.Z` installs the published package.

## Release notes format

Each `## X.Y.Z` release body uses the OpenCode split-area format.

- Heading hierarchy: `###` for top-level sections inside a release, `####` for `Improvements` and `Bug fixes`. Never use `#` or `##` inside a release body.
- Section order: optional `### Highlights`, optional `### Upgrade notes`, then split area sections (`### Provider`, `### Code Mode`, `### Subagents`, `### Commands`). Omit empty sections and subsections.
- `### Highlights`: 2 to 5 user-visible changes (or 1 on a single-fix patch), each written as `- **Short Title**: One or two plain sentences...`. Target a title of 60 characters or fewer and a body of 300 characters or fewer. Repeat every highlight in the detailed sections below. Leave out internal chores and contributor thanks.
- `### Upgrade notes`: `- **Bold summary sentence.** Actionable migration or opt-out instruction naming the exact config key, command, or slug.`
- Detailed sections: name exact commands, options, or slugs; group related commits or PRs with trailing links; keep external contributor thanks (`Thanks @handle.`) in the detailed sections.
- Extraction: run `node scripts/extract-release-notes.mjs X.Y.Z --out <notes>` so the GitHub Release body starts at the first `###` section and excludes the `## X.Y.Z` heading line.

## Manual fallback (short-lived token staging)

Trusted publishing is also stage-only now; this fallback differs only in credential source (a short-lived token stages instead of OIDC). The approval step is the same.

- Create a granular access token on npmjs.com with permission "Read and write" (stage only), the shortest available expiry, and scoped as narrowly as the UI allows.
- Stage the package with the token supplied at stage time only (token in the environment/command, never stored in the repo): `npm stage publish`. The staged package is not public yet.
- Approve the staged package on npmjs.com (Staged Packages tab) with 2FA.
- Revoke the token immediately after approval.
- Verify in the registry: `npm view opencode-agy-client@X.Y.Z version`.

Rules, always: never commit tokens, never paste tokens into chat, and never reuse a version number.

## Rollback

- Never reuse or republish the same version number; a published version cannot be replaced.
- Ship the next patch version with the fix.
- Deprecate a bad version only with maintainer approval.

## Owner map

- Maintainer: CHANGELOG edits, version bump, release checks, live smoke test, commit, and the tag/release trigger.
- Workflow: stages the package on npm via trusted publishing (OIDC).
- Maintainer: approves each staged version on npmjs.com with 2FA and creates the GitHub Release after approval.
