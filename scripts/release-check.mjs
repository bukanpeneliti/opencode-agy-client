#!/usr/bin/env node
// Release readiness check: metadata, version sync, changelog, git, pack, registry.
// Usage: node scripts/release-check.mjs [--skip-git] [--skip-pack] [--online]
// Prints PASS/WARN/FAIL lines and a summary; exits 1 if any check FAILs.

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { extractReleaseNotes, validateReleaseNotes } from "./extract-release-notes.mjs";

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

const args = process.argv.slice(2);
const skipGit = args.includes("--skip-git");
const skipPack = args.includes("--skip-pack");
const online = args.includes("--online");
const known = new Set(["--skip-git", "--skip-pack", "--online"]);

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
    fail(`unknown flag "${a}" (expected --skip-git, --skip-pack, --online)`);
  }
}

function walkSrc(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkSrc(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out.sort();
}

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
  fail('package.json "private" is not true (private packages cannot be published)');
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
        if (existsSync(srcDir)) {
          for (const f of walkSrc(srcDir)) {
            expected.add(relative(repoRoot, f).split("\\").join("/"));
          }
        }
        // npm pack may include only src files that match files:["src"] plus the
        // always-included package.json/README.md/LICENSE.
        const actual = new Set(packedFiles);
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
