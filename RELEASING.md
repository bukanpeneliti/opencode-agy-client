# Releasing opencode-agy-client

Principle: the version lives in `package.json`. `scripts/bump-version.mjs` propagates it to every duplicated literal, and `scripts/release-check.mjs` verifies sync before anything is tagged or published. Tags are plain `X.Y.Z` only, never `vX.Y.Z`.

## One-time setup: npm trusted publishing

Status: trusted publishing is pending user approval on npmjs.com until this setup is done. Until then, use the manual fallback below.

On npmjs.com, open the `opencode-agy-client` package settings and add a Trusted Publisher (GitHub Actions) with these fields:

- Publisher: GitHub Actions
- Organization or user: `bukanpeneliti`
- Repository: `opencode-agy-client`
- Workflow filename: `release.yml` (filename only, not the full path; the workflow file must exist at `.github/workflows/release.yml`)
- Environment name: blank
- Allowed actions: direct `npm publish` stays UNCHECKED; enable only `npm stage publish`. Trusted publishing for this package is stage-only per the npm package settings, so the workflow stages and a maintainer approves each staged version on npmjs.com with 2FA.

Requirements (per npm docs): npm CLI 11.5.1 or later, Node 22.14.0 or later, GitHub-hosted runners, and `id-token: write` in the workflow. Provenance attestations are generated automatically for trusted-publishing publishes from GitHub Actions; no token secret is stored in the repository.

Also confirm the maintainer npm account has 2FA with auth-and-writes enabled. Pending validation expiry rule: the first stage+approval must complete before the deadline npm displays (for the current config: Dec 9, 2026, 12:20 PM UTC); if expired, redo this same setup.

## Normal release steps

1. Update `CHANGELOG.md`: move the `## Unreleased` entries under a new `## X.Y.Z` heading with the release date.
2. Bump the version: `node scripts/bump-version.mjs X.Y.Z` (plain number, no leading `v`).
3. Run the full gate: `node scripts/release-check.mjs --online`. It must PASS all checks (a WARN for "tag not created yet" is expected at this point).
4. Live smoke test on the maintainer machine, in a session that prompts the model:
   - `/agy-status` shows the `agy`, auth, worker, and quota lines.
   - The prompted-session `/agy-quota` delivers the quota table.
   - One normal read prompt succeeds.
5. Commit the release changes.
6. Trigger the release by either path:
   - (a) Create an annotated tag: `git tag -a X.Y.Z -m "opencode-agy-client X.Y.Z"`, then push the tag from the maintainer terminal: `git push origin X.Y.Z`. Note: direct `git push origin <tag>` from the agent shell was rejected by shell configuration policy in this environment on 2026-12-07, so push the tag from your own terminal.
   - (b) `gh release create X.Y.Z --title X.Y.Z --notes-file <notes>`, which creates the tag and triggers the release workflow. Use path (a) as the normal trigger; path (b) is only for manually creating the GitHub Release.
7. The workflow (`.github/workflows/release.yml`) verifies the tag equals the `package.json` version, runs `scripts/release-check.mjs`, and stages the package on npm with provenance via trusted publishing (stage-only; see One-time setup). The workflow does not publish directly and does not create the GitHub Release.
8. Maintainer approval and GitHub Release:
   - Approve the staged version on npmjs.com Staged Packages with 2FA.
   - After approval, create the GitHub Release: `gh release create X.Y.Z --title X.Y.Z --notes-file <notes>`, with notes extracted from the `## X.Y.Z` section of `CHANGELOG.md`. Creating the release re-runs the workflow via the release published event; that rerun skips staging harmlessly via the npm-check already-published skip.
9. Verify the outcome:
   - `npm view opencode-agy-client dist-tags.latest` prints `X.Y.Z`.
   - Clean-profile gate: `opencode plugin add opencode-agy-client@X.Y.Z` installs the published package.

## Manual fallback (trusted publishing not yet configured)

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
