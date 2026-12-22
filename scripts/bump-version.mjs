#!/usr/bin/env node
// Bump the package version everywhere it is duplicated.
// Usage: node scripts/bump-version.mjs <version> [--dry-run]

import { readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

function walkSrc(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkSrc(full));
    } else if (entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".mjs"))) {
      out.push(full);
    }
  }
  return out.sort();
}

function countOccurrences(text, needle) {
  return text.split(needle).length - 1;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
const targets = [];
if (existsSync(srcDir)) {
  targets.push(...walkSrc(srcDir));
}

const planned = []; // { path, rel, count, nextText }
for (const file of targets) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    fail(`cannot read ${relative(repoRoot, file)}: ${err.message}`);
  }
  const count = countOccurrences(text, oldVersion);
  planned.push({ path: file, rel: relative(repoRoot, file).split("\\").join("/"), count, nextText: text.split(oldVersion).join(newVersion) });
}

const readmePath = join(repoRoot, "README.md");
if (existsSync(readmePath)) {
  let text;
  try {
    text = readFileSync(readmePath, "utf8");
  } catch (err) {
    fail(`cannot read README.md: ${err.message}`);
  }
  const readmeSpecRe = new RegExp(`(opencode-agy-client[@#])${escapeRegExp(oldVersion)}(?![0-9A-Za-z.+-])`, "g");
  const count = [...text.matchAll(readmeSpecRe)].length;
  const nextText = text.replace(readmeSpecRe, `$1${newVersion}`);
  planned.push({ path: readmePath, rel: "README.md", count, nextText });
}

const bugReportPath = join(repoRoot, ".github", "ISSUE_TEMPLATE", "bug_report.yml");
if (existsSync(bugReportPath)) {
  let text;
  try {
    text = readFileSync(bugReportPath, "utf8");
  } catch (err) {
    fail(`cannot read .github/ISSUE_TEMPLATE/bug_report.yml: ${err.message}`);
  }
  const bugReportRe = new RegExp(`(opencode-agy-client:[ \\t]+)${escapeRegExp(oldVersion)}(?![0-9A-Za-z.+-])`, "g");
  const count = [...text.matchAll(bugReportRe)].length;
  const nextText = text.replace(bugReportRe, `$1${newVersion}`);
  planned.push({ path: bugReportPath, rel: ".github/ISSUE_TEMPLATE/bug_report.yml", count, nextText });
}

// Rune manifest: only the top-level version assignment is a version literal.
const runeManifestPath = join(repoRoot, "src", "rune", "plugin.toml");
let runeManifest = null; // { path, rel, version, count, text }
if (existsSync(runeManifestPath)) {
  let text;
  try {
    text = readFileSync(runeManifestPath, "utf8");
  } catch (err) {
    fail(`cannot read src/rune/plugin.toml: ${err.message}`);
  }
  const match = /^version[ \t]*=[ \t]*"([^"]*)"/m.exec(text);
  if (!match) {
    fail('src/rune/plugin.toml is missing a top-level version = "x.y.z" assignment');
  }
  const manifestVersion = match[1];
  if (!VERSION_RE.test(manifestVersion)) {
    fail(`src/rune/plugin.toml version "${manifestVersion}" is not a plain semver version`);
  }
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
try {
  const nextPkg = { ...pkg, version: newVersion };
  writeFileSync(packageJsonPath, JSON.stringify(nextPkg, null, 2) + "\n", "utf8");
} catch (err) {
  fail(`cannot write package.json: ${err.message}`);
}

for (const p of planned) {
  if (p.count === 0) continue;
  try {
    writeFileSync(p.path, p.nextText, "utf8");
  } catch (err) {
    fail(`cannot write ${p.rel}: ${err.message}`);
  }
}

if (runeManifest !== null && runeManifest.count > 0) {
  try {
    writeFileSync(runeManifest.path, runeManifest.text, "utf8");
  } catch (err) {
    fail(`cannot write ${runeManifest.rel}: ${err.message}`);
  }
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
  try {
    writeFileSync(changelogPath, next, "utf8");
    inserted = true;
  } catch (err) {
    fail(`cannot write CHANGELOG.md: ${err.message}`);
  }
}

console.log("");
console.log(`Bumped ${oldVersion} -> ${newVersion}.`);
if (inserted) {
  console.log('Inserted "## Unreleased" heading into CHANGELOG.md (no entries yet).');
}
console.log("");
console.log("Next steps:");
console.log("  1. If not done yet, write the CHANGELOG.md release notes in the split-area format (### Highlights, optional ### Upgrade notes, then ### Provider / ### Code Mode / ### Subagents / ### Commands with #### Improvements / #### Bug fixes) under \"## " + newVersion + " - YYYY-MM-DD\".");
console.log("  2. Run: bun test && node scripts/release-check.mjs --online --skip-git");
console.log("  3. Live smoke test in a prompted session: /agy-status and /agy-quota.");
console.log("  4. Commit the release changes, then run: node scripts/release-check.mjs --online");
console.log(`  5. Tag with the plain version (never v-prefixed): git tag -a ${newVersion} -m "opencode-agy-client ${newVersion}"`);
console.log(`  6. After npm approval, create the GitHub Release: node scripts/extract-release-notes.mjs ${newVersion} --out release-notes.md`);
console.log(`     gh release create ${newVersion} --title ${newVersion} --notes-file release-notes.md`);
