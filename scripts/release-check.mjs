#!/usr/bin/env node
// Release readiness check: metadata, version sync, changelog, git, pack, registry.
// Usage: node scripts/release-check.mjs [--skip-git] [--skip-pack] [--skip-tests] [--skip-tear] [--online]
// Prints PASS/WARN/FAIL lines and a summary; exits 1 if any check FAILs.

import { readFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { extractReleaseNotes, validateReleaseNotes } from "./extract-release-notes.mjs";
import { walkSrc } from "./lib/walk-src.mjs";
import { gitCmd, runNpm, runSync } from "./lib/isolated-opencode.mjs";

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
function expect(ok, passMsg, failMsg = passMsg) {
  if (ok) pass(passMsg);
  else fail(failMsg);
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

const run = (cmd, cmdArgs) => runSync(cmd, cmdArgs, { cwd: repoRoot, maxBuffer: 64 * 1024 * 1024 });

function runTool(cmd, cmdArgs, options = {}) {
  return spawnSync(cmd, cmdArgs, { encoding: "utf8", shell: false, windowsHide: true, ...options });
}

function runNpmJson(npmArgs, label, jsonLabel = `${label} output parses as JSON`) {
  const res = runNpm(npmArgs, { cwd: repoRoot });
  if (res.error) {
    fail(`${label} runs (${res.error.message})`);
    return { commandOk: false, data: null };
  }
  if (res.status !== 0) {
    fail(`${label} succeeds (exit ${res.status}: ${(res.stderr || "").trim().split("\n").slice(0, 3).join(" ")})`);
    return { commandOk: false, data: null };
  }
  try {
    return { commandOk: true, data: JSON.parse((res.stdout || "").trim()) };
  } catch (err) {
    fail(`${jsonLabel} (${err.message})`);
    return { commandOk: true, data: null };
  }
}

function getExportTargets(pkg) {
  return (pkg.exports && typeof pkg.exports === "object" && !Array.isArray(pkg.exports) ? Object.values(pkg.exports) : [])
    .filter((value) => typeof value === "string")
    .map((value) => value.replace(/^\.\//, ""));
}

async function verifyPackedTarball(pkg) {
  const tmpDir = mkdtempSync(join(tmpdir(), "opencode-agy-pack-"));
  try {
    const { data: packData } = runNpmJson(["pack", "--json", "--pack-destination", tmpDir], "npm pack tarball", "npm pack tarball JSON parses");
    const entry = Array.isArray(packData) ? packData[0] : packData && typeof packData === "object" ? packData[pkg.name] || Object.values(packData)[0] : null;
    const filename = entry && typeof entry.filename === "string" ? entry.filename : null;
    if (packData !== null && !filename) {
      fail("npm pack tarball JSON includes filename");
      return;
    }
    if (!filename) return;
    const tgzPath = join(tmpDir, filename);
    if (!existsSync(tgzPath)) {
      fail(`npm pack tarball exists (${tgzPath})`);
      return;
    }
    const unpackedDir = join(tmpDir, "unpacked");
    mkdirSync(unpackedDir, { recursive: true });
    const extract = runTool("tar", ["-xzf", tgzPath, "-C", unpackedDir]);
    if (extract.error) {
      fail(`tar extracts packed tarball (${extract.error.message})`);
      return;
    }
    if (extract.status !== 0) {
      fail(`tar extracts packed tarball (exit ${extract.status}: ${(extract.stderr || "").trim().split("\n").slice(0, 3).join(" ")})`);
      return;
    }
    const pkgDir = join(unpackedDir, "package");
    let packedPkg = null;
    try {
      packedPkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
    } catch (err) {
      fail(`packed package.json parses (${err.message})`);
    }
    if (packedPkg !== null) {
      if (packedPkg.version === pkg.version) {
        pass(`packed package.json version matches (${pkg.version})`);
      } else {
        fail(`packed package.json version matches (expected ${pkg.version}, got ${JSON.stringify(packedPkg.version)})`);
      }
    }

    const exportTargets = getExportTargets(pkg);
    const requiredFiles = [...new Set([...exportTargets, ...RUNE_MANIFEST_FILES])];
    const missingInTar = requiredFiles.filter((rel) => !existsSync(join(pkgDir, rel)));
    if (missingInTar.length === 0) {
      pass(`packed tarball contains all exports and Rune manifest files (${requiredFiles.length} files)`);
    } else {
      fail(`packed tarball contains all exports and Rune manifest files (missing: ${missingInTar.join(", ")})`);
    }

    const syntaxTargets = ["src/code-mode-mcp.mjs", "src/security.mjs", "src/rune/init.js", "src/rune/helpers.js"];
    const syntaxFailures = [];
    for (const rel of syntaxTargets) {
      const check = runTool(process.execPath, ["--check", join(pkgDir, rel)]);
      if (check.error) {
        syntaxFailures.push(`${rel}: ${check.error.message}`);
      } else if (check.status !== 0) {
        syntaxFailures.push(`${rel}: exit ${check.status} ${(check.stderr || "").trim().split("\n")[0] || ""}`.trim());
      }
    }
    if (syntaxFailures.length === 0) {
      pass(`packed JS/MJS files pass node --check (${syntaxTargets.length} files)`);
    } else {
      fail(`packed JS/MJS files pass node --check (${syntaxFailures.join("; ")})`);
    }

    try {
      const securityMod = await import(pathToFileURL(join(pkgDir, "src/security.mjs")).href);
      if (
        typeof securityMod.scrubSecrets === "function" &&
        typeof securityMod.isSensitiveRelativePath === "function" &&
        typeof securityMod.isSensitiveExternalPath === "function"
      ) {
        pass("packed src/security.mjs exports scrubSecrets, isSensitiveRelativePath, and isSensitiveExternalPath");
      } else {
        fail("packed src/security.mjs exports scrubSecrets, isSensitiveRelativePath, and isSensitiveExternalPath");
      }
    } catch (err) {
      fail(`packed src/security.mjs imports cleanly (${err.message})`);
    }

    const bundleOut = join(tmpDir, "bundle-out");
    const entrypoints = ["src/index.ts", "src/rpc.ts", "src/tui.tsx"];
    const externals = ["@opencode/*", "@ai-sdk/*", "psychoscript", "@opentui/*", "solid-js"];
    const bundleArgs = ["build", ...entrypoints, "--target=bun", "--outdir", bundleOut, ...externals.flatMap((ext) => ["--external", ext])];
    const bundle = runTool("bun", bundleArgs, { cwd: pkgDir });
    if (bundle.error) {
      fail(`packed entrypoints bundle with bun build (${bundle.error.message})`);
    } else if (bundle.status !== 0) {
      const details = `${bundle.stderr || ""}\n${bundle.stdout || ""}`.trim().split("\n").slice(0, 5).join(" ");
      fail(`packed entrypoints bundle with bun build (exit ${bundle.status}: ${details})`);
    } else {
      pass(`packed entrypoints bundle cleanly with bun build (${entrypoints.length} entrypoints)`);
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function summarizeFailureOutput(res) {
  const lines = `${res.stdout || ""}\n${res.stderr || ""}`
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  if (lines.length === 0) return "";
  const interesting = lines.filter((line) =>
    /(\(fail\)|\bFAIL\b|\berror:|Expected:|Received:|assert:|replay\b)/i.test(line),
  );
  const picked = interesting.length > 0 ? interesting.slice(0, 15) : lines.slice(-10);
  return picked.join(" | ");
}

function reportCommand(label, res, { warnEnoent, lines, stderrOnly = false, summarize = false } = {}) {
  if (warnEnoent && res.error?.code === "ENOENT") return warn(warnEnoent);
  if (res.error) return fail(`${label} runs (${res.error.message})`);
  if (res.status === 0) return pass(label);
  const raw = stderrOnly ? `${res.stderr || ""}` : `${res.stdout || ""}\n${res.stderr || ""}`;
  const out = summarize ? summarizeFailureOutput(res) : raw.trim().split("\n").slice(0, lines).join(" ");
  fail(`${label} succeeds (exit ${res.status}${out ? `: ${out}` : ""})`);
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

const versionOk = typeof pkg.version === "string" && VERSION_RE.test(pkg.version) && !pkg.version.startsWith("v");
if (versionOk) pkgVersion = pkg.version;
expect(versionOk, `package.json version is plain semver (${pkg.version})`, `package.json version is plain semver with no leading v (got ${JSON.stringify(pkg.version)})`);
expect(pkg.private !== true, 'package.json "private" is not true', 'package.json "private" must not be true (private packages cannot be published)');
expect(Array.isArray(pkg.files) && pkg.files.includes("src"), 'package.json files includes "src"');
expect(pkg.exports && pkg.exports["."] === "./src/index.ts", 'package.json exports["."] === "./src/index.ts"');
expect(pkg.exports && pkg.exports["./gui-experimental"] === "./src/rune/plugin.toml", 'package.json exports["./gui-experimental"] === "./src/rune/plugin.toml"', `package.json exports["./gui-experimental"] === "./src/rune/plugin.toml" (got ${JSON.stringify(pkg.exports?.["./gui-experimental"])})`);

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
expect(exportProblems.length === 0, `package.json exports targets are relative ./src/... paths that exist (${exportEntries.length} entries)`, `package.json exports targets are relative ./src/... paths that exist (${exportProblems.join("; ")})`);
expect(typeof pkg.license === "string" && pkg.license.trim() !== "", `package.json license present (${pkg.license})`, "package.json license present");

if (pkgVersion === null) {
  // Remaining version-dependent checks cannot run meaningfully.
  if (!skipGit) warn("git checks skipped (no valid package version)");
  if (!skipPack) warn("pack check skipped (no valid package version)");
  warn("registry check skipped (no valid package version)");
  summaryAndExit();
}

// --- 2. Version sync in src/ ---------------------------------------------------
const srcDir = join(repoRoot, "src");
const VERSION_LITERAL = "\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?";
const quotedRe = new RegExp(`"(${VERSION_LITERAL})"`, "g");
const userAgentRe = new RegExp(`code\\/(${VERSION_LITERAL})`, "g");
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

function checkVersionLiterals(file, regex, label, missingMessage) {
  const filePath = join(repoRoot, file);
  if (!existsSync(filePath)) {
    fail(missingMessage);
    return;
  }
  const matches = [...readFileSync(filePath, "utf8").matchAll(regex)];
  const versions = [...new Set(matches.map((m) => m[1]))].sort();
  const mismatched = versions.filter((v) => v !== pkgVersion);
  const base = `version sync: ${file} ${label} are exactly {${pkgVersion}}`;
  if (matches.length > 0 && mismatched.length === 0) {
    pass(`${base} (${matches.length} occurrence(s))`);
  } else if (matches.length === 0) {
    fail(`${base} (found none)`);
  } else {
    fail(`${base} (found {${versions.join(", ")}})`);
  }
}
checkVersionLiterals("README.md", new RegExp(`opencode-agy-client[@#](${VERSION_LITERAL})`, "g"), "opencode-agy-client@/# literals", "version sync: README.md exists for opencode-agy-client@/#x.y.z scan");
checkVersionLiterals(".github/ISSUE_TEMPLATE/bug_report.yml", new RegExp(`opencode-agy-client:[ \\t]+(${VERSION_LITERAL})`, "g"), "opencode-agy-client literals", "version sync: .github/ISSUE_TEMPLATE/bug_report.yml exists for opencode-agy-client literals scan");

// --- 2b. Rune plugin manifest and Psychoscript sources ------------------------------
const runeDir = join(repoRoot, "src", "rune");
const runeManifestPath = join(runeDir, "plugin.toml");
const manifestExists = existsSync(runeManifestPath);
expect(manifestExists, "src/rune/plugin.toml exists");
if (manifestExists) {
  const manifest = readFileSync(runeManifestPath, "utf8");
  const manifestId = readTomlString(manifest, "id");
  expect(manifestId === "opencode-agy-client", 'Rune manifest id is "opencode-agy-client"', `Rune manifest id is "opencode-agy-client" (got ${JSON.stringify(manifestId)})`);
  const manifestVersion = readTomlString(manifest, "version");
  expect(manifestVersion === pkgVersion, `Rune manifest version matches package.json (${pkgVersion})`, `Rune manifest version matches package.json (${pkgVersion}) (got ${JSON.stringify(manifestVersion)})`);
  const manifestContract = readTomlString(manifest, "contract");
  const contractMatch = typeof manifestContract === "string" ? /^(\d+)\.(\d+)$/.exec(manifestContract) : null;
  expect(contractMatch !== null, `Rune manifest contract is MAJOR.MINOR (${manifestContract})`, `Rune manifest contract is MAJOR.MINOR (got ${JSON.stringify(manifestContract)})`);
  const manifestEntry = readTomlString(manifest, "entry");
  expect(manifestEntry === "init.js", 'Rune manifest entry is "init.js"', `Rune manifest entry is "init.js" (got ${JSON.stringify(manifestEntry)})`);
  const manifestSchemaLine = manifest.split(/\r?\n/, 1)[0] ?? "";
  expect(manifestSchemaLine.startsWith("#:schema") && manifestSchemaLine.includes("gui-experimental/plugin.schema.json"), "Rune manifest line 1 #:schema references gui-experimental/plugin.schema.json", `Rune manifest line 1 #:schema references gui-experimental/plugin.schema.json (got ${JSON.stringify(manifestSchemaLine)})`);
  const manifestCapabilities = readTomlArray(manifest, "capabilities");
  expect(manifestCapabilities !== null && manifestCapabilities.includes("server-write"), 'Rune manifest capabilities includes "server-write"', `Rune manifest capabilities includes "server-write" (got ${JSON.stringify(manifestCapabilities)})`);
  if (manifestCapabilities !== null) {
    const contractAtLeast120 = contractMatch !== null && (Number(contractMatch[1]) > 1 || (Number(contractMatch[1]) === 1 && Number(contractMatch[2]) >= 20));
    expect(contractAtLeast120, `Rune manifest contract >= 1.20 when capabilities present (${manifestContract})`, `Rune manifest contract >= 1.20 when capabilities present (got ${JSON.stringify(manifestContract)})`);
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
    expect(esmSites.length === 0, `Rune source ${rel} has no ESM import/export statements`, `Rune source ${rel} has no ESM import/export statements (${esmSites.slice(0, 5).join(", ")})`);
    reportCommand(`node --check ${rel}`, run(process.execPath, ["--check", file]), { lines: 3, stderrOnly: true });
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
  reportCommand("typecheck (tsc --noEmit)", run(process.execPath, [tscPath, "--noEmit"]), { lines: 5 });
}

// --- 3c. TUI bundle check -------------------------------------------------------
reportCommand("TUI check (npm run check:tui)", run("bun", ["build", "src/tui.tsx", "--no-bundle", "--target=bun"]), { lines: 5, warnEnoent: "TUI check (npm run check:tui) skipped (bun is not installed)" });

// --- 3d. Unit tests (bun test) --------------------------------------------------
if (skipTests) {
  console.log("SKIP unit tests (--skip-tests)");
} else {
  reportCommand("unit tests (bun test)", run("bun", ["test"]), { summarize: true, warnEnoent: "unit tests (bun test) skipped (bun is not installed)" });
}

// --- 3e. Tear model tests (tear test --runs 50) ---------------------------------
if (skipTests || skipTear) {
  console.log("SKIP tear model tests (--skip-tests/--skip-tear)");
} else {
  const tearPath = join(repoRoot, "node_modules", "@anomaly", "tear", "bin", "tear.mjs");
  if (!existsSync(tearPath)) {
    warn("tear model tests skipped (@anomaly/tear is not installed)");
  } else {
    reportCommand("tear model tests (tear test --runs 50)", run(process.execPath, [tearPath, "test", "--runs", "50"]), { summarize: true });
  }
}

// --- 4. Git ---------------------------------------------------------------------
if (skipGit) {
  console.log("SKIP git checks (--skip-git)");
} else {
  const status = run(gitCmd(), ["status", "--porcelain"]);
  if (status.error) {
    fail(`git status --porcelain runs (${status.error.message})`);
  } else if (status.status !== 0) {
    const out = `${status.stderr || ""}\n${status.stdout || ""}`.trim().split("\n").slice(0, 3).join(" ");
    fail(`git status --porcelain succeeds (exit ${status.status}${out ? `: ${out}` : ""})`);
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
  const { commandOk, data } = runNpmJson(["pack", "--dry-run", "--json"], "npm pack --dry-run --json");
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
      const exportsTargets = getExportTargets(pkg);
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

  // Clean-temp tarball smoke test: verify packed archive extracts and resolves internal imports.
  if (commandOk) await verifyPackedTarball(pkg);
}

// --- 6. Registry (online only) ------------------------------------------------------
if (!online) {
  warn("registry check skipped (use --online)");
} else {
  const spec = `${pkg.name}@${pkgVersion}`;
  const view = runNpm(["view", spec, "version"], { cwd: repoRoot });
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
