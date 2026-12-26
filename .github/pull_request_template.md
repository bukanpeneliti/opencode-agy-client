### Linked issue

Fixes #

### Type of change

- [ ] Bug fix
- [ ] New feature (discussed in an issue first)
- [ ] Refactor or test improvement
- [ ] Documentation

### Summary

Describe the problem, your change, and why it works in your own words. Large AI-generated descriptions without clear verification may be closed.

### Verification

List the checks you ran (for example `npm run typecheck`, `bun test`, `npm run check:tui`, `npx tear test ...`) and how a reviewer can verify the fix.

### Screenshots or recordings

Include before-and-after screenshots or recordings for TUI or Rune Desktop UI changes.

### Checklist

- [ ] I ran local checks (`npm run typecheck` and `bun test`)
- [ ] I kept the diff focused with no unrelated changes or committed lockfiles (`package-lock.json`, `bun.lock`)
- [ ] This change complies with Antigravity ToS Section 6 (unmodified `agy` over ACP, no credential or token extraction)
- [ ] Every child `spawn` (if added or modified) passes `windowsHide: true` and `shell: false`
