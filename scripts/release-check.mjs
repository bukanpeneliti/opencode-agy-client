#!/usr/bin/env node
// Release readiness check: metadata, version sync, changelog, git, pack, registry.
// Usage: node scripts/release-check.mjs [--skip-git] [--skip-pack] [--skip-tests] [--skip-tear] [--online]
// Prints PASS/WARN/FAIL lines and a summary; exits 1 if any check FAILs.

import { readFileSync, existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { extractReleaseNotes, validateReleaseNotes } from "./extract-release-notes.mjs";
import { walkSrc } from "./lib/walk-src.mjs";

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

const args = process.argv.slice(2);
const skipGit = args.includes("--skip-git");
const skipPack = args.includes("--skip-pack");
const skipTests = args.includes("--skip-tests");
const skipTear = args.includes("--skip-tear");
const online = args.includes("--online");
const known = new Set(["--skip-git", "--skip-pack", "--skip-tests", "--skip-tear", "--online"]);

let passCount = 0;
let warnCount = 0;
let failCount = 0;

function pass(msg) {
  passCount += 1;
  console.log(`PASS ${msg}`);
}
function warn(msg) {
  warnCount += 1;
  console.log(`WARN ${msg}`);
}
function fail(msg) {
  failCount += 1;
  console.log(`FAIL ${msg}`);
}

function summaryAndExit() {
  console.log("");
  console.log(`Summary: ${passCount} PASS, ${warnCount} WARN, ${failCount} FAIL`);
  process.exit(failCount > 0 ? 1 : 0);
}

for (const a of args) {
  if (!known.has(a)) {
    fail(`unknown flag "${a}" (expected --skip-git, --skip-pack, --skip-tests, --skip-tear, --online)`);
  }
}

function readTomlString(text, key) {
  const match = new RegExp(`^${key}[ \\t]*=[ \\t]*"([^"]*)"`, "m").exec(text);
  return match === null ? null : match[1];
}

function readTomlArray(text, key) {
  const match = new RegExp(`^${key}[ \\t]*=[ \\t]*\\[([^\\]]*)\\]`, "m").exec(text);
  if (match === null) return null;
  return [...match[1].matchAll(/"([^"]*)"/g)].map((entry) => entry[1]);
}

// Rune plugins load as Psychoscript CommonJS; static ESM statements are rejected there.
const ESM_STATEMENT_RE = /^\s*(?:import|export)\b/;

const RUNE_MANIFEST_FILES = [
  "src/rune/plugin.toml",
  "src/rune/init.js",
  "src/rune/helpers.js",
  "src/rune/icons/antigravity.svg",
];

function npmCmd() {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

// Node refuses to spawn .cmd/.bat files without a shell (EINVAL), and this
// project requires shell: false, so run npm-cli.js through node directly.
function runNpm(npmArgs) {
  const binDir = dirname(process.execPath);
  const candidates = [
    join(binDir, "node_modules", "npm", "bin", "npm-cli.js"),
    join(binDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return run(process.execPath, [candidate, ...npmArgs]);
    }
  }
  return run(npmCmd(), npmArgs);
}
function gitCmd() {
  return process.platform === "win32" ? "git.exe" : "git";
}

function run(cmd, cmdArgs) {
  return spawnSync(cmd, cmdArgs, {
    cwd: repoRoot,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
}

// --- 1. package.json metadata -------------------------------------------------
const packageJsonPath = join(repoRoot, "package.json");
let pkg = null;
let pkgVersion = null;
try {
  pkg = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  pass("package.json parses as JSON");
} catch (err) {
  fail(`package.json parses as JSON (${err.message})`);
  summaryAndExit();
}

if (typeof pkg.version === "string" && VERSION_RE.test(pkg.version) && !pkg.version.startsWith("v")) {
  pass(`package.json version is plain semver (${pkg.version})`);
  pkgVersion = pkg.version;
} else {
  fail(`package.json version is plain semver with no leading v (got ${JSON.stringify(pkg.version)})`);
}

if (pkg.private === true) {
  fail('package.json "private" must not be true (private packages cannot be published)');
} else {
  pass('package.json "private" is not true');
}

if (Array.isArray(pkg.files) && pkg.files.includes("src")) {
  pass('package.json files includes "src"');
} else {
  fail('package.json files includes "src"');
}

if (pkg.exports && pkg.exports["."] === "./src/index.ts") {
  pass('package.json exports["."] === "./src/index.ts"');
} else {
  fail('package.json exports["."] === "./src/index.ts"');
}

if (pkg.exports && pkg.exports["./gui-experimental"] === "./src/rune/plugin.toml") {
  pass('package.json exports["./gui-experimental"] === "./src/rune/plugin.toml"');
} else {
  fail(
    `package.json exports["./gui-experimental"] === "./src/rune/plugin.toml" (got ${JSON.stringify(pkg.exports?.["./gui-experimental"])})`,
  );
}

const exportEntries =
  pkg.exports && typeof pkg.exports === "object" && !Array.isArray(pkg.exports) ? Object.entries(pkg.exports) : [];
const exportProblems = [];
if (exportEntries.length === 0) {
  exportProblems.push("package.json exports must be a non-empty object");
} else {
  for (const [key, value] of exportEntries) {
    if (typeof value !== "string" || !value.startsWith("./src/")) {
      exportProblems.push(`exports[${JSON.stringify(key)}] must be a relative ./src/... path (got ${JSON.stringify(value)})`);
      continue;
    }
    if (!existsSync(join(repoRoot, value))) {
      exportProblems.push(`exports[${JSON.stringify(key)}] target does not exist on disk: ${value}`);
    }
  }
}
if (exportProblems.length === 0) {
  pass(`package.json exports targets are relative ./src/... paths that exist (${exportEntries.length} entries)`);
} else {
  fail(`package.json exports targets are relative ./src/... paths that exist (${exportProblems.join("; ")})`);
}

if (typeof pkg.license === "string" && pkg.license.trim() !== "") {
  pass(`package.json license present (${pkg.license})`);
} else {
  fail("package.json license present");
}

if (pkgVersion === null) {
  // Remaining version-dependent checks cannot run meaningfully.
  if (!skipGit) warn("git checks skipped (no valid package version)");
  if (!skipPack) warn("pack check skipped (no valid package version)");
  warn("registry check skipped (no valid package version)");
  summaryAndExit();
}

// --- 2. Version sync in src/ ---------------------------------------------------
const srcDir = join(repoRoot, "src");
const quotedRe = /"(\d+\.\d+\.\d+)"/g;
const userAgentRe = /code\/(\d+\.\d+\.\d+)/g;
const foundVersions = new Set();
const sites = [];

if (existsSync(srcDir)) {
  for (const file of walkSrc(srcDir)) {
    if (!file.endsWith(".ts") && !file.endsWith(".mjs")) continue;
    const text = readFileSync(file, "utf8");
    const rel = relative(repoRoot, file).split("\\").join("/");
    const lines = text.split("\n");
    lines.forEach((line, idx) => {
      for (const m of line.matchAll(quotedRe)) {
        foundVersions.add(m[1]);
        sites.push(`${rel}:${idx + 1} "${m[1]}"`);
      }
      for (const m of line.matchAll(userAgentRe)) {
        foundVersions.add(m[1]);
        sites.push(`${rel}:${idx + 1} code/${m[1]}`);
      }
    });
  }
} else {
  fail("src/ directory exists for version sync scan");
}

const foundList = [...foundVersions].sort();
if (foundList.length === 1 && foundList[0] === pkgVersion) {
  pass(`version sync: src literals are exactly {${pkgVersion}}`);
} else {
  fail(`version sync: src literals are exactly {${pkgVersion}} (found {${foundList.join(", ") || "none"}})`);
}
for (const s of sites) {
  console.log(`  site ${s}`);
}

const readmePath = join(repoRoot, "README.md");
if (!existsSync(readmePath)) {
  fail("version sync: README.md exists for opencode-agy-client@/#x.y.z scan");
} else {
  const readmeText = readFileSync(readmePath, "utf8");
  const readmeMatches = [...readmeText.matchAll(/opencode-agy-client[@#](\d+\.\d+\.\d+)/g)];
  const readmeVersions = [...new Set(readmeMatches.map((m) => m[1]))].sort();
  const mismatched = readmeVersions.filter((v) => v !== pkgVersion);
  if (readmeMatches.length > 0 && mismatched.length === 0) {
    pass(`version sync: README.md opencode-agy-client@/# literals are exactly {${pkgVersion}} (${readmeMatches.length} occurrence(s))`);
  } else if (readmeMatches.length === 0) {
    fail(`version sync: README.md opencode-agy-client@/# literals are exactly {${pkgVersion}} (found none)`);
  } else {
    fail(`version sync: README.md opencode-agy-client@/# literals are exactly {${pkgVersion}} (found {${readmeVersions.join(", ")}})`);
  }
}

const bugReportPath = join(repoRoot, ".github", "ISSUE_TEMPLATE", "bug_report.yml");
if (!existsSync(bugReportPath)) {
  fail("version sync: .github/ISSUE_TEMPLATE/bug_report.yml exists for opencode-agy-client literals scan");
} else {
  const bugReportText = readFileSync(bugReportPath, "utf8");
  const bugReportMatches = [...bugReportText.matchAll(/opencode-agy-client:[ \t]+(\d+\.\d+\.\d+)/g)];
  const bugReportVersions = [...new Set(bugReportMatches.map((m) => m[1]))].sort();
  const mismatched = bugReportVersions.filter((v) => v !== pkgVersion);
  if (bugReportMatches.length > 0 && mismatched.length === 0) {
    pass(`version sync: .github/ISSUE_TEMPLATE/bug_report.yml opencode-agy-client literals are exactly {${pkgVersion}} (${bugReportMatches.length} occurrence(s))`);
  } else if (bugReportMatches.length === 0) {
    fail(`version sync: .github/ISSUE_TEMPLATE/bug_report.yml opencode-agy-client literals are exactly {${pkgVersion}} (found none)`);
  } else {
    fail(`version sync: .github/ISSUE_TEMPLATE/bug_report.yml opencode-agy-client literals are exactly {${pkgVersion}} (found {${bugReportVersions.join(", ")}})`);
  }
}

// --- 2b. Rune plugin manifest and Psychoscript sources ------------------------------
const runeDir = join(repoRoot, "src", "rune");
const runeManifestPath = join(runeDir, "plugin.toml");
if (!existsSync(runeManifestPath)) {
  fail("src/rune/plugin.toml exists");
} else {
  pass("src/rune/plugin.toml exists");
  const manifest = readFileSync(runeManifestPath, "utf8");

  const manifestId = readTomlString(manifest, "id");
  if (manifestId === "opencode-agy-client") {
    pass('Rune manifest id is "opencode-agy-client"');
  } else {
    fail(`Rune manifest id is "opencode-agy-client" (got ${JSON.stringify(manifestId)})`);
  }

  const manifestVersion = readTomlString(manifest, "version");
  if (manifestVersion === pkgVersion) {
    pass(`Rune manifest version matches package.json (${pkgVersion})`);
  } else {
    fail(`Rune manifest version matches package.json (${pkgVersion}) (got ${JSON.stringify(manifestVersion)})`);
  }

  const manifestContract = readTomlString(manifest, "contract");
  if (typeof manifestContract === "string" && /^\d+\.\d+$/.test(manifestContract)) {
    pass(`Rune manifest contract is MAJOR.MINOR (${manifestContract})`);
  } else {
    fail(`Rune manifest contract is MAJOR.MINOR (got ${JSON.stringify(manifestContract)})`);
  }

  const manifestEntry = readTomlString(manifest, "entry");
  if (manifestEntry === "init.js") {
    pass('Rune manifest entry is "init.js"');
  } else {
    fail(`Rune manifest entry is "init.js" (got ${JSON.stringify(manifestEntry)})`);
  }

  const manifestSchemaLine = manifest.split(/\r?\n/, 1)[0] ?? "";
  if (manifestSchemaLine.startsWith("#:schema") && manifestSchemaLine.includes("gui-experimental/plugin.schema.json")) {
    pass('Rune manifest line 1 #:schema references gui-experimental/plugin.schema.json');
  } else {
    fail(`Rune manifest line 1 #:schema references gui-experimental/plugin.schema.json (got ${JSON.stringify(manifestSchemaLine)})`);
  }

  const manifestCapabilities = readTomlArray(manifest, "capabilities");
  if (manifestCapabilities !== null && manifestCapabilities.includes("server-write")) {
    pass('Rune manifest capabilities includes "server-write"');
  } else {
    fail(`Rune manifest capabilities includes "server-write" (got ${JSON.stringify(manifestCapabilities)})`);
  }

  if (manifestCapabilities !== null) {
    const contractMatch = typeof manifestContract === "string" ? /^(\d+)\.(\d+)$/.exec(manifestContract) : null;
    const contractAtLeast120 = contractMatch !== null && (Number(contractMatch[1]) > 1 || (Number(contractMatch[1]) === 1 && Number(contractMatch[2]) >= 20));
    if (contractAtLeast120) {
      pass(`Rune manifest contract >= 1.20 when capabilities present (${manifestContract})`);
    } else {
      fail(`Rune manifest contract >= 1.20 when capabilities present (got ${JSON.stringify(manifestContract)})`);
    }
  }

  const runeSources = walkSrc(runeDir).filter((file) => file.endsWith(".js"));
  if (runeSources.length === 0) {
    fail("src/rune contains Psychoscript JavaScript sources");
  }
  for (const file of runeSources) {
    const rel = relative(repoRoot, file).split("\\").join("/");
    const text = readFileSync(file, "utf8");
    const esmSites = [];
    text.split("\n").forEach((line, idx) => {
      if (ESM_STATEMENT_RE.test(line)) esmSites.push(`${rel}:${idx + 1}`);
    });
    if (esmSites.length === 0) {
      pass(`Rune source ${rel} has no ESM import/export statements`);
    } else {
      fail(`Rune source ${rel} has no ESM import/export statements (${esmSites.slice(0, 5).join(", ")})`);
    }
    const check = run(process.execPath, ["--check", file]);
    if (check.error) {
      fail(`node --check ${rel} runs (${check.error.message})`);
    } else if (check.status !== 0) {
      const out = `${check.stderr || ""}`.trim().split("\n").slice(0, 3).join(" ");
      fail(`node --check ${rel} succeeds (exit ${check.status}${out ? `: ${out}` : ""})`);
    } else {
      pass(`node --check ${rel}`);
    }
  }
}

// --- 3. CHANGELOG heading -------------------------------------------------------
const changelogPath = join(repoRoot, "CHANGELOG.md");
if (existsSync(changelogPath)) {
  const changelog = readFileSync(changelogPath, "utf8");
  const extracted = extractReleaseNotes(changelog, pkgVersion);
  if (!extracted.found) {
    fail(`CHANGELOG.md contains a "## ${pkgVersion}" heading (rename the Unreleased section first)`);
  } else if (extracted.duplicateCount > 1) {
    fail(`CHANGELOG.md has ${extracted.duplicateCount} "## ${pkgVersion}" headings`);
  } else {
    pass(`CHANGELOG.md contains a "## ${pkgVersion}" heading`);
    const result = validateReleaseNotes(extracted.body);
    for (const w of result.warnings) {
      warn(`CHANGELOG.md ${pkgVersion}: ${w}`);
    }
    if (result.errors.length === 0) {
      pass(`CHANGELOG.md "${pkgVersion}" matches release notes format (${result.areas.join(", ")}${result.highlights.length ? `; ${result.highlights.length} highlight(s)` : ""})`);
    } else {
      for (const e of result.errors) {
        fail(`CHANGELOG.md ${pkgVersion}: ${e}`);
      }
    }
  }
} else {
  fail(`CHANGELOG.md contains a "## ${pkgVersion}" heading (CHANGELOG.md not found)`);
}

// --- 3b. Typecheck --------------------------------------------------------------
const tscPath = join(repoRoot, "node_modules", "typescript", "bin", "tsc");
if (!existsSync(tscPath)) {
  warn("typecheck (tsc --noEmit) skipped (typescript is not installed)");
} else {
  const tc = run(process.execPath, [tscPath, "--noEmit"]);
  if (tc.error) {
    fail(`typecheck (tsc --noEmit) runs (${tc.error.message})`);
  } else if (tc.status !== 0) {
    const out = `${tc.stdout || ""}\n${tc.stderr || ""}`.trim().split("\n").slice(0, 5).join(" ");
    fail(`typecheck (tsc --noEmit) succeeds (exit ${tc.status}${out ? `: ${out}` : ""})`);
  } else {
    pass("typecheck (tsc --noEmit)");
  }
}

// --- 3c. TUI bundle check -------------------------------------------------------
const tuiCheck = run("bun", ["build", "src/tui.tsx", "--no-bundle", "--target=bun"]);
if (tuiCheck.error && tuiCheck.error.code === "ENOENT") {
  warn("TUI check (npm run check:tui) skipped (bun is not installed)");
} else if (tuiCheck.error) {
  fail(`TUI check (npm run check:tui) runs (${tuiCheck.error.message})`);
} else if (tuiCheck.status !== 0) {
  const out = `${tuiCheck.stdout || ""}\n${tuiCheck.stderr || ""}`.trim().split("\n").slice(0, 5).join(" ");
  fail(`TUI check (npm run check:tui) succeeds (exit ${tuiCheck.status}${out ? `: ${out}` : ""})`);
} else {
  pass("TUI check (npm run check:tui)");
}

// --- 3d. Unit tests (bun test) --------------------------------------------------
if (skipTests) {
  console.log("SKIP unit tests (--skip-tests)");
} else {
  const unitCheck = run("bun", ["test"]);
  if (unitCheck.error && unitCheck.error.code === "ENOENT") {
    warn("unit tests (bun test) skipped (bun is not installed)");
  } else if (unitCheck.error) {
    fail(`unit tests (bun test) runs (${unitCheck.error.message})`);
  } else if (unitCheck.status !== 0) {
    const out = `${unitCheck.stdout || ""}\n${unitCheck.stderr || ""}`.trim().split("\n").slice(0, 5).join(" ");
    fail(`unit tests (bun test) succeeds (exit ${unitCheck.status}${out ? `: ${out}` : ""})`);
  } else {
    pass("unit tests (bun test)");
  }
}

// --- 3e. Tear model tests (tear test --runs 50) ---------------------------------
if (skipTests || skipTear) {
  console.log("SKIP tear model tests (--skip-tests/--skip-tear)");
} else {
  const tearPath = join(repoRoot, "node_modules", "@anomaly", "tear", "bin", "tear.mjs");
  if (!existsSync(tearPath)) {
    warn("tear model tests skipped (@anomaly/tear is not installed)");
  } else {
    const tearCheck = run(process.execPath, [tearPath, "test", "--runs", "50"]);
    if (tearCheck.error) {
      fail(`tear model tests (tear test --runs 50) runs (${tearCheck.error.message})`);
    } else if (tearCheck.status !== 0) {
      const out = `${tearCheck.stdout || ""}\n${tearCheck.stderr || ""}`.trim().split("\n").slice(0, 5).join(" ");
      fail(`tear model tests (tear test --runs 50) succeeds (exit ${tearCheck.status}${out ? `: ${out}` : ""})`);
    } else {
      pass("tear model tests (tear test --runs 50)");
    }
  }
}

// --- 4. Git ---------------------------------------------------------------------
if (skipGit) {
  console.log("SKIP git checks (--skip-git)");
} else {
  const status = run(gitCmd(), ["status", "--porcelain"]);
  if (status.error) {
    fail(`git status --porcelain runs (${status.error.message})`);
  } else if ((status.stdout || "").trim() === "") {
    pass("git working tree clean (git status --porcelain empty)");
  } else {
    const entries = status.stdout.split("\n").filter((l) => l.trim() !== "");
    fail(`git working tree clean (git status --porcelain empty): ${entries.length} dirty entr${entries.length === 1 ? "y" : "ies"} (${entries.slice(0, 10).join("; ")})`);
  }

  const head = run(gitCmd(), ["rev-parse", "HEAD"]);
  const headSha = head.error ? null : (head.stdout || "").trim();
  const tag = run(gitCmd(), ["rev-parse", `${pkgVersion}^{commit}`]);
  if (tag.error || tag.status !== 0) {
    warn(`tag ${pkgVersion} not created yet`);
  } else {
    const tagSha = (tag.stdout || "").trim();
    if (headSha && tagSha === headSha) {
      pass(`tag ${pkgVersion} points at HEAD (${headSha.slice(0, 7)})`);
    } else {
      fail(`tag ${pkgVersion} points at HEAD (tag=${tagSha.slice(0, 7)}, HEAD=${(headSha || "?").slice(0, 7)})`);
    }
  }
}

// --- 5. npm pack ------------------------------------------------------------------
if (skipPack) {
  console.log("SKIP pack check (--skip-pack)");
} else {
  const pack = runNpm(["pack", "--dry-run", "--json"]);
  if (pack.error) {
    fail(`npm pack --dry-run --json runs (${pack.error.message})`);
  } else if (pack.status !== 0) {
    fail(`npm pack --dry-run --json succeeds (exit ${pack.status}: ${(pack.stderr || "").trim().split("\n").slice(0, 3).join(" ")})`);
  } else {
    let data = null;
    try {
      data = JSON.parse((pack.stdout || "").trim());
    } catch (err) {
      fail(`npm pack --dry-run --json output parses as JSON (${err.message})`);
    }
    if (data !== null) {
      let packedFiles = null;
      const packEntry = Array.isArray(data) ? data[0] : data[pkg.name] || Object.values(data)[0];
      if (packEntry && Array.isArray(packEntry.files)) {
        packedFiles = packEntry.files.map((f) => (typeof f === "string" ? f : f.path));
      }
      if (packedFiles === null) {
        fail("npm pack --dry-run --json output has the expected shape (files[].path)");
      } else {
        const expected = new Set(["package.json", "README.md", "LICENSE"]);
        const excludedFiles = new Set(
          (Array.isArray(pkg.files) ? pkg.files : [])
            .filter((entry) => typeof entry === "string" && entry.startsWith("!"))
            .map((entry) => entry.slice(1).split("\\").join("/").replace(/^\.\//, "")),
        );
        if (existsSync(srcDir)) {
          for (const f of walkSrc(srcDir)) {
            const rel = relative(repoRoot, f).split("\\").join("/");
            if (!excludedFiles.has(rel)) {
              expected.add(rel);
            }
          }
        }
        // npm pack includes src files matching pkg.files (minus exact "!" exclusions)
        // plus the always-included package.json/README.md/LICENSE.
        const missingRune = RUNE_MANIFEST_FILES.filter((f) => !expected.has(f));
        if (missingRune.length === 0) {
          pass(`npm pack expected files cover every Rune plugin file (${RUNE_MANIFEST_FILES.length} files)`);
        } else {
          fail(`npm pack expected files cover every Rune plugin file (missing: ${missingRune.join(", ")})`);
        }
        const actual = new Set(packedFiles);
        const exportsTargets = (pkg.exports && typeof pkg.exports === "object" && !Array.isArray(pkg.exports) ? Object.values(pkg.exports) : [])
          .filter((value) => typeof value === "string")
          .map((value) => value.replace(/^\.\//, ""));
        const missingExportsExpected = exportsTargets.filter((target) => !expected.has(target));
        const missingExportsActual = exportsTargets.filter((target) => !actual.has(target));
        if (exportsTargets.length === 0) {
          fail("npm pack expected and actual files include every package.json exports target (no exports targets)");
        } else if (missingExportsExpected.length === 0 && missingExportsActual.length === 0) {
          pass(`npm pack expected and actual files include every package.json exports target (${exportsTargets.length} targets)`);
        } else {
          const details = [];
          if (missingExportsExpected.length) details.push(`expected missing: ${missingExportsExpected.join(", ")}`);
          if (missingExportsActual.length) details.push(`packed missing: ${missingExportsActual.join(", ")}`);
          fail(`npm pack expected and actual files include every package.json exports target (${details.join("; ")})`);
        }
        const missing = [...expected].filter((f) => !actual.has(f)).sort();
        const extra = [...actual].filter((f) => !expected.has(f)).sort();
        if (missing.length === 0) {
          pass(`npm pack contents include every expected file (${expected.size} files)`);
        } else {
          fail(`npm pack contents include every expected file (missing: ${missing.join(", ")})`);
        }
        if (extra.length === 0) {
          pass("npm pack contents have no unexpected extra files");
        } else {
          warn(`npm pack contents have unexpected extra files: ${extra.join(", ")}`);
        }
      }
    }
  }
}

// --- 6. Registry (online only) ------------------------------------------------------
if (!online) {
  warn("registry check skipped (use --online)");
} else {
  const spec = `${pkg.name}@${pkgVersion}`;
  const view = runNpm(["view", spec, "version"]);
  const out = `${view.stdout || ""}\n${view.stderr || ""}`;
  if (!view.error && view.status === 0) {
    fail(`version ${pkgVersion} already published on npm (npm view ${spec} succeeded)`);
  } else if (out.includes("E404")) {
    pass(`version ${pkgVersion} not published yet (npm view ${spec} returned E404)`);
  } else {
    fail(`registry check for ${spec} completed without E404 (exit ${view.status}: ${out.trim().split("\n").slice(0, 3).join(" ")})`);
  }
}

summaryAndExit();
