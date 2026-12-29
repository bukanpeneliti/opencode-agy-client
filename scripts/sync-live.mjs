#!/usr/bin/env node
// Syncs the sibling live OpenCode plugin worktree and restarts the OpenCode service.
// Usage: node scripts/sync-live.mjs [--target <path>] [--working-tree] [--no-restart] [--dry-run]

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findOpenCodeExeOnWindows, gitCmd, runNpm, runSync, samePath } from "./lib/isolated-opencode.mjs";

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

function getRuntimeDependencyNames(text) {
  const deps = JSON.parse(text)?.dependencies;
  return deps && typeof deps === "object" ? Object.keys(deps).filter((name) => typeof name === "string" && name.length > 0) : [];
}
function getDependenciesSignature(text) {
  if (!text) return "";
  const deps = JSON.parse(text)?.dependencies;
  return JSON.stringify(Object.entries(deps && typeof deps === "object" ? deps : {}).sort(([a], [b]) => a.localeCompare(b)));
}

function isSafeDependencyName(name) {
  if (typeof name !== "string" || name.length === 0) return false;
  if (name.includes("..") || name.includes("\\") || name.startsWith("/") || name.endsWith("/") || name.startsWith("\\") || name.endsWith("\\")) return false;
  return /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name);
}

function verifyRuntimeDependencies(targetDir, depNames) {
  if (!depNames || depNames.length === 0) return [];
  const probeScript = `
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const deps = JSON.parse(process.argv.at(-1) || "[]");
const baseUrl = pathToFileURL(path.join(process.cwd(), "package.json")).href;
const nmDir = path.resolve(process.cwd(), "node_modules");
const failures = [];
for (const dep of deps) {
  try {
    const resolvedUrl = import.meta.resolve(dep, baseUrl);
    const resolvedPath = fileURLToPath(resolvedUrl);
    const inside = process.platform === "win32"
      ? resolvedPath.toLowerCase().startsWith(nmDir.toLowerCase() + path.sep) || resolvedPath.toLowerCase() === nmDir.toLowerCase()
      : resolvedPath.startsWith(nmDir + path.sep) || resolvedPath === nmDir;
    if (!inside) throw new Error("resolved entry point is outside node_modules: " + resolvedPath);
    await import(resolvedUrl);
  } catch (err) {
    const message = err && err.message ? String(err.message) : String(err);
    failures.push({ dep: dep, error: message.split("\\n")[0] || message });
  }
}
process.stdout.write(JSON.stringify(failures));
`;
  const result = runSync(process.execPath, ["--input-type=module", "-e", probeScript, JSON.stringify(depNames)], { cwd: targetDir });
  if (result.error || result.status !== 0) {
    let errorText = result.error?.message ? String(result.error.message) : "";
    if (!errorText && result.stderr) errorText = String(result.stderr).trim().split(/\r?\n/).filter(Boolean)[0] ?? "";
    if (!errorText) errorText = `dependency verification probe exited with code ${result.status}`;
    return depNames.map((dep) => ({ dep, error: errorText }));
  }
  try {
    const parsed = JSON.parse(result.stdout || "[]");
    if (!Array.isArray(parsed)) throw new Error("invalid probe output");
    return parsed;
  } catch {
    return depNames.map((dep) => ({ dep, error: "dependency verification probe produced invalid output" }));
  }
}

function removeBrokenDependencies(targetDir, failures) {
  const seen = new Set();
  for (const failure of failures) {
    const dep = failure?.dep;
    if (typeof dep !== "string" || seen.has(dep)) continue;
    seen.add(dep);
    if (!isSafeDependencyName(dep)) continue;
    rmSync(path.join(targetDir, "node_modules", ...dep.split("/")), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

function formatFailures(failures) {
  return failures.map((failure) => `${failure.dep}: ${failure.error}`).join("; ");
}

function ensureRuntimeDependenciesInstalled(targetDir, desiredPackageJsonText, options = {}) {
  const depNames = getRuntimeDependencyNames(desiredPackageJsonText);
  if (depNames.length === 0) return { installed: false, repaired: false };
  const targetPackageJson = path.join(targetDir, "package.json");
  const previousText = existsSync(targetPackageJson) ? readFileSync(targetPackageJson, "utf8") : undefined;
  let previousSignature = "";
  try { previousSignature = getDependenciesSignature(previousText ?? ""); } catch {}
  const depsChanged = previousSignature !== getDependenciesSignature(desiredPackageJsonText);
  const initialBroken = verifyRuntimeDependencies(targetDir, depNames);
  if (!depsChanged && initialBroken.length === 0) return { installed: false, repaired: false };

  const restorePackageJson = () => {
    if (!options.restorePackageJsonOnFailure) return;
    try { if (previousText !== undefined) writeFileWithRetry(targetPackageJson, previousText); else rmSync(targetPackageJson, { force: true }); } catch {}
  };
  const failInstall = (message) => {
    restorePackageJson();
    throw new Error(message);
  };
  const attemptInstall = () => {
    console.log(`Installing dependencies in ${targetDir}`);
    let result;
    try {
      result = options.installFn ? options.installFn(["install", "--no-package-lock"], { cwd: targetDir, stdio: "inherit" }) : runNpm(["install", "--no-package-lock"], { cwd: targetDir, stdio: "inherit" });
    } catch (err) {
      failInstall(`npm install --no-package-lock failed in ${targetDir}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (result?.error) failInstall(`npm install --no-package-lock failed to run in ${targetDir}: ${result.error.message}`);
    if (typeof result?.status === "number" && result.status !== 0) failInstall(`npm install --no-package-lock exited with code ${result.status} in ${targetDir}`);
  };

  if (previousText !== desiredPackageJsonText) writeFileWithRetry(targetPackageJson, desiredPackageJsonText);

  let repaired = initialBroken.length > 0;
  if (repaired) {
    console.log(`Runtime dependencies failed verification in ${targetDir}: ${formatFailures(initialBroken)}. Removing broken packages before install.`);
    removeBrokenDependencies(targetDir, initialBroken);
  }

  attemptInstall();
  let afterInstallBroken = verifyRuntimeDependencies(targetDir, depNames);
  if (afterInstallBroken.length > 0) {
    console.log(`Runtime dependencies still failed verification after install in ${targetDir}: ${formatFailures(afterInstallBroken)}. Removing broken packages and retrying install.`);
    removeBrokenDependencies(targetDir, afterInstallBroken);
    attemptInstall();
    afterInstallBroken = verifyRuntimeDependencies(targetDir, depNames);
    if (afterInstallBroken.length === 0) repaired = true;
  }
  if (afterInstallBroken.length > 0) {
    failInstall(`runtime dependencies failed verification after install in ${targetDir}: ${formatFailures(afterInstallBroken)}`);
  }
  return { installed: true, repaired };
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

function syncDirectoryInPlace(sourceDir, targetDir) {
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

function resolveLiveTarget({ targetArg, envLiveDir, repoRoot: currentRepoRoot, registeredWorktrees }) {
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

const worktreesResult = runSync(gitCmd(), ["-C", repoRoot, "worktree", "list", "--porcelain"]);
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
  const headResult = runSync(gitCmd(), ["-C", repoRoot, "rev-parse", "HEAD"]);
  checkResult(headResult, "git rev-parse HEAD");
  headSha = (headResult.stdout || "").trim();
  if (!headSha) fail("could not resolve HEAD");
}

const targetSrc = path.join(target, "src");
const repoSrc = path.join(repoRoot, "src");
const repoPackageJson = path.join(repoRoot, "package.json");
const targetPackageJson = path.join(target, "package.json");

let desiredPackageJsonText;
if (workingTree) {
  desiredPackageJsonText = readFileSync(repoPackageJson, "utf8");
} else {
  const headPackageResult = runSync(gitCmd(), ["-C", repoRoot, "show", `${headSha}:package.json`]);
  checkResult(headPackageResult, `git -C ${repoRoot} show ${headSha}:package.json`);
  desiredPackageJsonText = headPackageResult.stdout || "";
}

if (dryRun) {
  if (getRuntimeDependencyNames(desiredPackageJsonText).length > 0) {
    console.log(`dry-run: verify runtime dependencies and run npm install --no-package-lock in ${target} if needed`);
  }
  if (workingTree) {
    console.log(`dry-run: sync ${repoSrc} into ${targetSrc} in place and remove stale files`);
    console.log(`dry-run: copy ${repoPackageJson} to ${targetPackageJson}`);
  } else {
    console.log(`dry-run: git -C ${target} checkout --detach --force ${headSha}`);
    console.log(`dry-run: git -C ${target} clean -fd -- src`);
  }
  if (!noRestart) {
    console.log("dry-run: would run opencode service restart (skipped in dry-run)");
  } else {
    console.log("dry-run: opencode service restart skipped (--no-restart)");
  }
  process.exit(0);
}

try {
  ensureRuntimeDependenciesInstalled(target, desiredPackageJsonText, { restorePackageJsonOnFailure: !workingTree });
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}

if (workingTree) {
  console.log(`Copying working-tree src/ and package.json into ${target}`);
  syncDirectoryInPlace(repoSrc, targetSrc);
  syncFileInPlace(repoPackageJson, targetPackageJson);
} else {
  console.log(`Checking out ${headSha} in ${target}`);
  checkResult(
    runSync(gitCmd(), ["-C", target, "checkout", "--detach", "--force", headSha], { stdio: "inherit" }),
    `git -C ${target} checkout --detach --force ${headSha}`,
  );
  checkResult(runSync(gitCmd(), ["-C", target, "clean", "-fd", "--", "src"], { stdio: "inherit" }), `git -C ${target} clean -fd -- src`);
}

// --- Restart the OpenCode service --------------------------------------------------
if (noRestart) {
  console.log("Skipping opencode service restart (--no-restart).");
  process.exit(0);
}

const exe = process.platform === "win32" ? findOpenCodeExeOnWindows() : "opencode";
if (!exe) {
  fail("opencode.exe was not found on PATH; cannot run opencode service restart");
}
console.log(`Running ${exe} service restart`);
const restartResult = runSync(exe, ["service", "restart"], { stdio: "inherit" });
if (restartResult.error) {
  fail(`opencode service restart failed to run (${restartResult.error.message})`);
}
if (restartResult.status !== 0) {
  fail(`opencode service restart exited with code ${restartResult.status}`);
}
console.log("OpenCode service restart complete.");
}

function canonicalEntryPath(filePath) {
  const resolved = path.resolve(filePath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  const entryPath = canonicalEntryPath(process.argv[1]);
  const modulePath = canonicalEntryPath(fileURLToPath(import.meta.url));
  return process.platform === "win32" ? entryPath.toLowerCase() === modulePath.toLowerCase() : entryPath === modulePath;
}

if (isMainEntry()) {
  main();
}
