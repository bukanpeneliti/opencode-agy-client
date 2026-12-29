#!/usr/bin/env node
// Bump the package version everywhere it is duplicated.
// Usage: node scripts/bump-version.mjs <version> [--dry-run]

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { walkSrc } from "./lib/walk-src.mjs";
import { escapeRegExp } from "./lib/isolated-opencode.mjs";

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

function countOccurrences(text, needle) {
  return text.split(needle).length - 1;
}

function readOrFail(path, label) {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    fail(`cannot read ${label}: ${err.message}`);
  }
}

function writeOrFail(path, label, text) {
  try {
    writeFileSync(path, text, "utf8");
  } catch (err) {
    fail(`cannot write ${label}: ${err.message}`);
  }
}

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const positional = args.filter((a) => a !== "--dry-run");

if (positional.length !== 1) {
  fail("usage: node scripts/bump-version.mjs <version> [--dry-run]");
}

const newVersion = positional[0];

if (newVersion.startsWith("v")) {
  fail(`version "${newVersion}" starts with "v"; use plain numbers only (drop the v), e.g. ${newVersion.slice(1)}`);
}
if (!VERSION_RE.test(newVersion)) {
  fail(`invalid version "${newVersion}"; expected plain semver like 0.3.0`);
}

const packageJsonPath = join(repoRoot, "package.json");
let pkgText;
let pkg;
try {
  pkgText = readFileSync(packageJsonPath, "utf8");
  pkg = JSON.parse(pkgText);
} catch (err) {
  fail(`cannot read/parse package.json: ${err.message}`);
}

const oldVersion = pkg.version;
if (typeof oldVersion !== "string" || !VERSION_RE.test(oldVersion)) {
  fail(`package.json version "${oldVersion}" is not a plain semver version`);
}
if (newVersion === oldVersion) {
  fail(`new version ${newVersion} is already the current package version`);
}

console.log(`Current version: ${oldVersion}`);
console.log(`New version:     ${newVersion}${dryRun ? "  (dry run, nothing will be written)" : ""}`);

// Collect target files: src/**/*.{ts,mjs} (literal version), README.md (package specifiers only), and .github/ISSUE_TEMPLATE/bug_report.yml (opencode-agy-client version literal).
const srcDir = join(repoRoot, "src");
const planned = []; // { path, rel, count, nextText }
for (const file of existsSync(srcDir) ? walkSrc(srcDir, (name) => name.endsWith(".ts") || name.endsWith(".mjs")) : []) {
  const text = readOrFail(file, relative(repoRoot, file));
  const count = countOccurrences(text, oldVersion);
  planned.push({ path: file, rel: relative(repoRoot, file).split("\\").join("/"), count, nextText: text.split(oldVersion).join(newVersion) });
}

const REGEX_TARGETS = [
  { rel: "README.md", re: (v) => new RegExp(`(opencode-agy-client[@#])${escapeRegExp(v)}(?![0-9A-Za-z.+-])`, "g") },
  { rel: ".github/ISSUE_TEMPLATE/bug_report.yml", re: (v) => new RegExp(`(opencode-agy-client:[ \\t]+)${escapeRegExp(v)}(?![0-9A-Za-z.+-])`, "g") },
];
for (const { rel, re } of REGEX_TARGETS) {
  const file = join(repoRoot, rel);
  if (!existsSync(file)) continue;
  const text = readOrFail(file, rel);
  const pattern = re(oldVersion);
  const count = [...text.matchAll(pattern)].length;
  planned.push({ path: file, rel, count, nextText: text.replace(pattern, `$1${newVersion}`) });
}

// Rune manifest: only the top-level version assignment is a version literal.
const runeManifestPath = join(repoRoot, "src", "rune", "plugin.toml");
let runeManifest = null; // { path, rel, version, count, text }
if (existsSync(runeManifestPath)) {
  const text = readOrFail(runeManifestPath, "src/rune/plugin.toml");
  const match = /^version[ \t]*=[ \t]*"([^"]*)"/m.exec(text);
  if (!match) fail('src/rune/plugin.toml is missing a top-level version = "x.y.z" assignment');
  const manifestVersion = match[1];
  if (!VERSION_RE.test(manifestVersion)) fail(`src/rune/plugin.toml version "${manifestVersion}" is not a plain semver version`);
  runeManifest = {
    path: runeManifestPath,
    rel: "src/rune/plugin.toml",
    version: manifestVersion,
    count: manifestVersion === newVersion ? 0 : 1,
    text: text.replace(/^(version[ \t]*=[ \t]*")([^"]*)(")/m, `$1${newVersion}$3`),
  };
}

// CHANGELOG: ensure an "## Unreleased" heading exists; never touch history.
const changelogPath = join(repoRoot, "CHANGELOG.md");
let changelogText = null;
let changelogNeedsInsert = false;
if (existsSync(changelogPath)) {
  changelogText = readFileSync(changelogPath, "utf8");
  changelogNeedsInsert = !/^## Unreleased\s*$/m.test(changelogText);
}

const pkgCount = countOccurrences(pkgText, oldVersion);

console.log("");
console.log(dryRun ? "Planned changes:" : "Updating files:");
console.log(`  package.json: ${pkgCount} replacement(s) (version field)`);
for (const p of planned) {
  console.log(`  ${p.rel}: ${p.count} replacement(s)`);
}
if (runeManifest !== null) {
  console.log(
    `  ${runeManifest.rel}: ${runeManifest.count} replacement(s) (version = "${runeManifest.version}" -> "${newVersion}")`,
  );
} else {
  console.log("  src/rune/plugin.toml: not found, skipped");
}
if (changelogText !== null) {
  console.log(`  CHANGELOG.md: ${changelogNeedsInsert ? 'insert "## Unreleased" heading' : '"## Unreleased" already present, no change'}`);
} else {
  console.log("  CHANGELOG.md: not found, skipped");
}

if (dryRun) {
  console.log("");
  console.log("Dry run: no files written.");
  process.exit(0);
}

// Apply writes.
writeOrFail(packageJsonPath, "package.json", JSON.stringify({ ...pkg, version: newVersion }, null, 2) + "\n");
for (const p of planned) {
  if (p.count > 0) writeOrFail(p.path, p.rel, p.nextText);
}
if (runeManifest !== null && runeManifest.count > 0) {
  writeOrFail(runeManifest.path, runeManifest.rel, runeManifest.text);
}

let inserted = false;
if (changelogText !== null && changelogNeedsInsert) {
  let next = changelogText;
  if (/^# Changelog[ \t]*\r?\n/.test(next)) {
    next = next.replace(/^# Changelog[ \t]*(\r?\n)/, `# Changelog$1\n## Unreleased\n`);
  } else if (/^# Changelog/.test(next)) {
    next = next.replace(/^# Changelog/, "# Changelog\n\n## Unreleased\n");
  } else {
    next = `## Unreleased\n\n${next}`;
  }
  writeOrFail(changelogPath, "CHANGELOG.md", next);
  inserted = true;
}

console.log("");
console.log(`Bumped ${oldVersion} -> ${newVersion}.`);
if (inserted) {
  console.log('Inserted "## Unreleased" heading into CHANGELOG.md (no entries yet).');
}
console.log("");
console.log("Next steps:");
console.log("  1. If not done yet, write the CHANGELOG.md release notes in the split-area format (### Highlights, optional ### Upgrade notes, then ### Provider / ### Code Mode / ### Subagents / ### Commands with #### Improvements / #### Bug fixes) under \"## " + newVersion + " - YYYY-MM-DD\".");
console.log("  2. Run: node scripts/release-check.mjs --online --skip-git");
console.log("  3. Live smoke test in a prompted session: /agy-status and /agy-quota.");
console.log("  4. Commit the release changes, then run: node scripts/release-check.mjs --online");
console.log(`  5. Tag with the plain version (never v-prefixed): git tag -a ${newVersion} -m "opencode-agy-client ${newVersion}"`);
console.log(`  6. After npm approval, create the GitHub Release: node scripts/extract-release-notes.mjs ${newVersion} --out release-notes.md`);
console.log(`     gh release create ${newVersion} --title ${newVersion} --notes-file release-notes.md`);
