#!/usr/bin/env node
// Syncs the sibling live OpenCode plugin worktree and restarts the OpenCode service.
// Usage: node scripts/sync-live.mjs [--target <path>] [--working-tree] [--no-restart] [--dry-run]

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const USAGE = `Usage: node scripts/sync-live.mjs [--target <path>] [--working-tree] [--no-restart] [--dry-run]

Options:
  --target <path>   Target live worktree path (default: $OPENCODE_AGY_LIVE_DIR, registered opencode-agy-client-live worktree, or ../opencode-agy-client-live)
  --working-tree    Copy uncommitted working-tree src/ and package.json into the live worktree
  --no-restart      Skip running opencode service restart
  --dry-run         Print planned actions without modifying the live worktree or running opencode service restart
  --help, -h        Print this usage and exit`;

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

function canonical(p) {
  const resolved = path.resolve(p);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function samePath(a, b) {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function gitCmd() {
  return process.platform === "win32" ? "git.exe" : "git";
}

function runCapture(cmd, args, options = {}) {
  return spawnSync(cmd, args, {
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    ...options,
  });
}

function runInherit(cmd, args, options = {}) {
  return spawnSync(cmd, args, {
    stdio: "inherit",
    shell: false,
    windowsHide: true,
    ...options,
  });
}

function runNpm(npmArgs, options = {}) {
  const binDir = path.dirname(process.execPath);
  const candidates = [
    path.join(binDir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(binDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return spawnSync(process.execPath, [candidate, ...npmArgs], {
        shell: false,
        windowsHide: true,
        ...options,
      });
    }
  }
  return spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", npmArgs, {
    shell: false,
    windowsHide: true,
    ...options,
  });
}

function hasDependencies(packageJsonText) {
  const pkg = JSON.parse(packageJsonText);
  return Boolean(pkg?.dependencies && typeof pkg.dependencies === "object" && Object.keys(pkg.dependencies).length > 0);
}

function checkResult(result, label) {
  if (result.error) {
    fail(`${label} failed to run (${result.error.message})`);
  }
  if (result.status !== 0) {
    fail(`${label} exited with code ${result.status}`);
  }
}

function writeFileWithRetry(targetPath, content) {
  const transient = new Set(["EBUSY", "EPERM", "EACCES"]);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      writeFileSync(targetPath, content);
      return;
    } catch (err) {
      if (attempt === 4 || !transient.has(err?.code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (attempt + 1));
    }
  }
}

export function syncDirectoryInPlace(sourceDir, targetDir) {
  mkdirSync(targetDir, { recursive: true });
  const sourceEntries = new Map(readdirSync(sourceDir, { withFileTypes: true }).map((entry) => [entry.name, entry]));
  for (const existing of readdirSync(targetDir, { withFileTypes: true })) {
    const next = sourceEntries.get(existing.name);
    const targetPath = path.join(targetDir, existing.name);
    if (!next || existing.isDirectory() !== next.isDirectory()) {
      rmSync(targetPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
  for (const entry of sourceEntries.values()) {
    const sourcePath = path.join(sourceDir, entry.name);
    const targetPath = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      syncDirectoryInPlace(sourcePath, targetPath);
    } else if (entry.isFile()) {
      const content = readFileSync(sourcePath);
      if (existsSync(targetPath) && readFileSync(targetPath).equals(content)) continue;
      writeFileWithRetry(targetPath, content);
    }
  }
}

function syncFileInPlace(sourceFile, targetFile) {
  const content = readFileSync(sourceFile);
  if (existsSync(targetFile) && readFileSync(targetFile).equals(content)) return;
  writeFileWithRetry(targetFile, content);
}

const DEFAULT_LIVE_BASENAME = "opencode-agy-client-live";

function sameBasename(entryPath, expected) {
  const base = path.basename(entryPath);
  return process.platform === "win32" ? base.toLowerCase() === expected.toLowerCase() : base === expected;
}

export function resolveLiveTarget({ targetArg, envLiveDir, repoRoot: currentRepoRoot, registeredWorktrees }) {
  if (targetArg) {
    return path.resolve(targetArg);
  }
  if (envLiveDir) {
    return path.resolve(envLiveDir);
  }
  const canonicalCurrent = canonical(currentRepoRoot);
  const siblingFallback = path.resolve(currentRepoRoot, "..", DEFAULT_LIVE_BASENAME);
  const canonicalSibling = canonical(siblingFallback);
  const matches = registeredWorktrees
    .map((entry) => canonical(entry))
    .filter((entry) => !samePath(entry, canonicalCurrent) && sameBasename(entry, DEFAULT_LIVE_BASENAME));
  if (matches.length === 1) {
    return matches[0];
  }
  if (matches.length > 1) {
    const siblingMatch = matches.find((entry) => samePath(entry, canonicalSibling));
    if (siblingMatch) return siblingMatch;
    throw new Error(
      `multiple registered ${DEFAULT_LIVE_BASENAME} worktrees found (${matches.join(", ")}); specify --target or OPENCODE_AGY_LIVE_DIR`,
    );
  }
  return siblingFallback;
}

function main() {
// --- Parse flags ---------------------------------------------------------------
let targetArg;
let workingTree = false;
let noRestart = false;
let dryRun = false;

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === "--help" || arg === "-h") {
    console.log(USAGE);
    process.exit(0);
  } else if (arg === "--target") {
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) {
      fail("--target requires a path value");
    }
    targetArg = value;
    i += 1;
  } else if (arg === "--working-tree") {
    workingTree = true;
  } else if (arg === "--no-restart") {
    noRestart = true;
  } else if (arg === "--dry-run") {
    dryRun = true;
  } else {
    console.error(`error: unknown flag "${arg}"`);
    console.error(USAGE);
    process.exit(1);
  }
}

const worktreesResult = runCapture(gitCmd(), ["-C", repoRoot, "worktree", "list", "--porcelain"]);
checkResult(worktreesResult, "git worktree list");
const registered = (worktreesResult.stdout || "")
  .split(/\r?\n/)
  .filter((line) => line.startsWith("worktree "))
  .map((line) => canonical(line.slice("worktree ".length).trim()));

let target;
try {
  target = resolveLiveTarget({
    targetArg,
    envLiveDir: process.env.OPENCODE_AGY_LIVE_DIR,
    repoRoot,
    registeredWorktrees: registered,
  });
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}

// --- Safety validation (before any write) ---------------------------------------
if (!existsSync(target)) {
  fail(`target worktree does not exist: ${target}`);
}
const canonicalTarget = canonical(target);
const canonicalRepo = canonical(repoRoot);
if (samePath(canonicalTarget, canonicalRepo)) {
  fail(`refusing to sync the main repository onto itself: ${target}`);
}

if (!registered.some((entry) => samePath(entry, canonicalTarget))) {
  fail(`target is not a registered git worktree of this repository: ${target}`);
}

// --- Plan sync actions -----------------------------------------------------------
let headSha;
if (!workingTree) {
  const headResult = runCapture(gitCmd(), ["-C", repoRoot, "rev-parse", "HEAD"]);
  checkResult(headResult, "git rev-parse HEAD");
  headSha = (headResult.stdout || "").trim();
  if (!headSha) fail("could not resolve HEAD");
}

const targetSrc = path.join(target, "src");
const repoSrc = path.join(repoRoot, "src");
const repoPackageJson = path.join(repoRoot, "package.json");
const targetPackageJson = path.join(target, "package.json");

if (dryRun) {
  if (workingTree) {
    console.log(`dry-run: sync ${repoSrc} into ${targetSrc} in place and remove stale files`);
    console.log(`dry-run: copy ${repoPackageJson} to ${targetPackageJson}`);
  } else {
    console.log(`dry-run: git -C ${target} checkout --detach --force ${headSha}`);
    console.log(`dry-run: git -C ${target} clean -fd -- src`);
  }
  let packageHasDependencies = false;
  if (workingTree) {
    packageHasDependencies = hasDependencies(readFileSync(repoPackageJson, "utf8"));
  } else {
    const headPackageResult = runCapture(gitCmd(), ["-C", repoRoot, "show", `${headSha}:package.json`]);
    checkResult(headPackageResult, `git -C ${repoRoot} show ${headSha}:package.json`);
    packageHasDependencies = hasDependencies(headPackageResult.stdout || "");
  }
  if (packageHasDependencies) {
    console.log(`dry-run: run npm install --no-package-lock in ${target}`);
  }
  if (!noRestart) {
    console.log("dry-run: would run opencode service restart (skipped in dry-run)");
  } else {
    console.log("dry-run: opencode service restart skipped (--no-restart)");
  }
  process.exit(0);
}

if (workingTree) {
  console.log(`Copying working-tree src/ and package.json into ${target}`);
  syncDirectoryInPlace(repoSrc, targetSrc);
  syncFileInPlace(repoPackageJson, targetPackageJson);
} else {
  console.log(`Checking out ${headSha} in ${target}`);
  checkResult(
    runInherit(gitCmd(), ["-C", target, "checkout", "--detach", "--force", headSha]),
    `git -C ${target} checkout --detach --force ${headSha}`,
  );
  checkResult(runInherit(gitCmd(), ["-C", target, "clean", "-fd", "--", "src"]), `git -C ${target} clean -fd -- src`);
}

if (existsSync(targetPackageJson) && hasDependencies(readFileSync(targetPackageJson, "utf8"))) {
  console.log(`Installing dependencies in ${target}`);
  checkResult(runNpm(["install", "--no-package-lock"], { cwd: target, stdio: "inherit" }), "npm install --no-package-lock");
}

// --- Restart the OpenCode service --------------------------------------------------
if (noRestart) {
  console.log("Skipping opencode service restart (--no-restart).");
  process.exit(0);
}

function findOpenCodeExeOnWindows() {
  const candidates = [];
  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    candidates.push(path.join(dir, "opencode.exe"));
    candidates.push(path.join(dir, "node_modules", "@opencode", "cli", "bin", "opencode.exe"));
  }
  candidates.push(path.join(path.dirname(process.execPath), "node_modules", "@opencode", "cli", "bin", "opencode.exe"));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

let restartResult;
if (process.platform === "win32") {
  const exe = findOpenCodeExeOnWindows();
  if (!exe) {
    fail("opencode.exe was not found on PATH; cannot run opencode service restart");
  }
  console.log(`Running ${exe} service restart`);
  restartResult = runInherit(exe, ["service", "restart"]);
} else {
  console.log("Running opencode service restart");
  restartResult = runInherit("opencode", ["service", "restart"]);
}
if (restartResult.error) {
  fail(`opencode service restart failed to run (${restartResult.error.message})`);
}
if (restartResult.status !== 0) {
  fail(`opencode service restart exited with code ${restartResult.status}`);
}
console.log("OpenCode service restart complete.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
