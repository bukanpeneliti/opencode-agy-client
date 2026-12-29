#!/usr/bin/env node
// Subprocess CLI runner for isolated ConPTY TUI verification against an existing `opencode serve`.
// Invoked by scripts/lib/live-scenarios.mjs (`--run-json <config>`). Usage: node scripts/lib/tui-verify.mjs --help

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { deleteEnvKeys, errorMessage, findNpmCli, sleep } from "./isolated-opencode.mjs";

const USAGE = `Usage: node scripts/lib/tui-verify.mjs [--help | --run-json <config>]

Subprocess CLI runner invoked by live-scenarios.mjs for isolated ConPTY TUI verification
with @microsoft/tui-test. Prints one JSON result to stdout and exits 0 on pass, 1 on failure
or unknown arguments. Installs @microsoft/tui-test under <probeRoot>/tui-runner at runtime
and never modifies the repository's package.json or node_modules.

Options:
  --run-json <config>  Run verification using a JSON options file and print JSON result
  --help, -h           Print this usage and exit`;

const POLL_INTERVAL_MS = 150;
const INSTALL_TIMEOUT_MS = 180000;
const MAX_TRANSCRIPT_TAIL = 1000;
const TUI_COLS = 120;
const TUI_ROWS = 36;
const execFileAsync = promisify(execFile);

const FATAL_PATTERNS = [
  /\bUnhandled(?:PromiseRejection|Exception|Error)\b/i,
  /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|AssertionError):/,
  /(?:^|\n)\s*FATAL\b/,
  /\bpanicked at\b/i,
  /(?:Error|Exception|Rejection)[^\r\n]*\r?\n\s+at\s+\S+\s+\([^)\r\n]+:\d+:\d+\)/,
];

const BOOT_ERROR_PATTERNS = [
  ...FATAL_PATTERNS,
  /(?:^|\n)\s*Error:\s/,
  /\b(?:ECONNREFUSED|ENOTFOUND|EACCES)\b/,
];

const STATUS_PATTERNS = [
  /Antigravity Status[\s\S]{0,4000}(?:Runtime|Bridges|Current Session|ACP|agy CLI)/i,
  /\bagy CLI\b[\s\S]{0,2000}\b(?:Auth|Models|Sessions)\b/i,
  /\bRuntime\b[\s\S]{0,4000}\bBridges\b/,
];

const QUOTA_FAILURE_PATTERNS = [
  /No Antigravity quota data available/i,
];

export const QUOTA_SUCCESS_PATTERNS = [
  /Antigravity quota (?:check )?is paused/i,
  /paused during cooldown/i,
  /Antigravity (?:global )?cooldown is active/i,
  /Antigravity Quota[\s\S]{0,600}(?:\d+\s*%|resets?\s+in|resetting|paused|disabled|cooldown)/i,
  /\b(?:Remaining|Resets?)\b[\s\S]{0,600}\d+\s*%/i,
  /\bModel Group\b[\s\S]{0,200}\bRemaining\b/,
];

const DIALOG_OPEN_PATTERN = /enter close|↑\/↓ scroll|↓ scroll/;
const INPUT_PLACEHOLDER_PATTERN = /ask anything|type (?:a )?message|what do you want/i;

function tailText(text, maxLength) {
  const value = typeof text === "string" ? text : String(text ?? "");
  return value.length > maxLength ? value.slice(-maxLength) : value;
}

function requireNonEmptyString(value, name) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return value;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateOptions(options) {
  if (!isRecord(options)) throw new TypeError("runTuiVerification requires an options object");
  const opencodeExe = requireNonEmptyString(options.opencodeExe, "opencodeExe");
  const serverUrl = requireNonEmptyString(options.serverUrl, "serverUrl");
  let parsedUrl;
  try {
    parsedUrl = new URL(serverUrl);
  } catch {
    throw new TypeError("serverUrl must be a valid URL");
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") throw new TypeError("serverUrl must use http or https");
  const wsDir = requireNonEmptyString(options.wsDir, "wsDir");
  const probeRoot = requireNonEmptyString(options.probeRoot, "probeRoot");
  const { isolatedEnv } = options;
  if (!isRecord(isolatedEnv)) throw new TypeError("isolatedEnv must be an object");
  const envEntries = Object.entries(isolatedEnv);
  for (const [key, value] of envEntries) {
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") throw new TypeError(`isolatedEnv.${key} must be a string, number, or boolean`);
  }
  const timeoutMs = options.timeoutMs === undefined ? 45000 : options.timeoutMs;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError("timeoutMs must be a positive finite number");
  const cleanupRunner = options.cleanupRunner === undefined ? true : options.cleanupRunner;
  if (typeof cleanupRunner !== "boolean") throw new TypeError("cleanupRunner must be a boolean");
  return { opencodeExe, serverUrl, wsDir, isolatedEnv: Object.fromEntries(envEntries), probeRoot, timeoutMs, cleanupRunner };
}

function createRedactor(password) {
  const asText = (value) => (typeof value === "string" ? value : String(value ?? ""));
  if (typeof password !== "string" || password.length === 0) return asText;
  return (value) => asText(value).split(password).join("[REDACTED]");
}

async function installTuiTest(tuiRunnerDir, redact) {
  const npmCli = findNpmCli() ?? path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  if (!existsSync(npmCli)) throw new Error(`npm CLI not found beside node at ${npmCli}`);
  const env = { ...process.env };
  deleteEnvKeys(env, ["OPENCODE_PASSWORD", "GOOGLE_APPLICATION_CREDENTIALS", "GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENCODE_AGY_QUOTA_BRIDGE_PORT", "OPENCODE_AGY_QUOTA_BRIDGE_TOKEN"]);
  const args = [npmCli, "install", "--no-audit", "--no-fund", "--no-package-lock", "@microsoft/tui-test"];
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, args, {
      cwd: tuiRunnerDir,
      env,
      shell: false,
      windowsHide: true,
      timeout: INSTALL_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
    });
    return tailText(`${stdout}${stderr}`, 8192);
  } catch (error) {
    if (typeof error.code === "string") throw new Error(redact(`failed to start npm install: ${errorMessage(error)}`));
    if (error.killed) throw new Error(`npm install @microsoft/tui-test timed out after ${INSTALL_TIMEOUT_MS}ms`);
    const status = error.code === null || error.code === undefined ? `signal ${error.signal ?? "unknown"}` : `code ${error.code}`;
    const collected = `${error.stdout ?? ""}${error.stderr ?? ""}`;
    throw new Error(redact(`npm install @microsoft/tui-test failed (${status}): ${tailText(collected, 8192).trim()}`));
  }
}

function resolveExportsEntry(value) {
  if (typeof value === "string") return value;
  if (!isRecord(value)) return undefined;
  for (const key of ["import", "node", "default"]) {
    const entry = Object.prototype.hasOwnProperty.call(value, key) ? resolveExportsEntry(value[key]) : undefined;
    if (entry) return entry;
  }
  return undefined;
}

function resolveTuiTestEntry(tuiRunnerDir) {
  const pkgDir = path.join(tuiRunnerDir, "node_modules", "@microsoft", "tui-test");
  const pkgPath = path.join(pkgDir, "package.json");
  if (!existsSync(pkgPath)) throw new Error(`@microsoft/tui-test is not installed at ${pkgDir}`);
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch (error) {
    throw new Error(`failed to read @microsoft/tui-test package.json: ${errorMessage(error)}`);
  }
  const exportsField = pkg.exports;
  const rootExport = isRecord(exportsField) && Object.prototype.hasOwnProperty.call(exportsField, ".") ? exportsField["."] : exportsField;
  const entry = resolveExportsEntry(rootExport)
    ?? (typeof pkg.main === "string" && pkg.main.trim() ? pkg.main.trim() : "index.js");
  return path.resolve(pkgDir, entry);
}

async function loadTuiTest(tuiRunnerDir) {
  const entryPath = resolveTuiTestEntry(tuiRunnerDir);
  const mod = await import(pathToFileURL(entryPath).href);
  const TuiTest = mod.TuiTest ?? mod.default?.TuiTest ?? mod.default;
  if (!TuiTest || typeof TuiTest.ephemeral !== "function") {
    throw new Error("@microsoft/tui-test did not export TuiTest.ephemeral()");
  }
  return TuiTest;
}

async function readText(terminal, full = false) { return full ? await terminal.text({ full: true }) : await terminal.text(); }

async function readExitCode(terminal) {
  if (typeof terminal.getExitCode !== "function") return null;
  try {
    const code = await terminal.getExitCode();
    return typeof code === "number" ? code : null;
  } catch {
    return null;
  }
}

function matchesAny(patterns, text) {
  return typeof text === "string" && patterns.some((pattern) => pattern.test(text));
}

function hasBootChrome(text) {
  if (typeof text !== "string") return false;
  const meaningful = text.replace(/[\s\u2500-\u257f]/g, "").length;
  if (meaningful < 8) return false;
  const hasBrand = /opencode/i.test(text);
  const hasPrompt = INPUT_PLACEHOLDER_PATTERN.test(text);
  const hasKeyHint = /\b(?:ctrl|alt)\s*\+\s*[a-z]\b|\btab\b[\s\S]{0,20}\bagents\b|commands/i.test(text);
  const hasBorder = /[╭╮╰╯┌┐└┘│─]/.test(text);
  return hasBrand || hasPrompt || hasKeyHint || hasBorder;
}

function findExistingTuiTestDir(tuiRunnerDir) {
  const envDir = process.env.OPENCODE_TUI_TEST_DIR;
  const candidates = [tuiRunnerDir];
  if (typeof envDir === "string" && envDir.trim()) candidates.unshift(path.resolve(envDir.trim()));
  return candidates.find((dir) => existsSync(path.join(dir, "node_modules", "@microsoft", "tui-test", "package.json")));
}

export function computeDeltaText(beforeText, currentText) {
  if (typeof currentText !== "string" || currentText.length === 0) return "";
  if (typeof beforeText !== "string" || beforeText.length === 0) return currentText;
  if (currentText.length > beforeText.length && currentText.startsWith(beforeText)) return currentText.slice(beforeText.length);
  const seen = new Map();
  for (const line of beforeText.split(/\r?\n/)) {
    const key = line.trim();
    if (!key) continue;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const added = [];
  for (const line of currentText.split(/\r?\n/)) {
    const key = line.trim();
    if (!key) continue;
    const remaining = seen.get(key) ?? 0;
    if (remaining > 0) seen.set(key, remaining - 1);
    else added.push(key);
  }
  return added.join("\n");
}

async function waitForCommandScreen(terminal, beforeText, predicate, timeoutMs) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    const fullText = await readText(terminal, true);
    const visibleText = await readText(terminal, false);
    const deltaText = computeDeltaText(beforeText, fullText);
    const candidate = `${deltaText}\n${visibleText}`;
    if (predicate(candidate, fullText, deltaText) || Date.now() >= deadline) return { fullText, visibleText, deltaText, candidate };
    await sleep(POLL_INTERVAL_MS);
  }
}

async function waitForScreen(terminal, predicate, timeoutMs) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    const text = await readText(terminal, true);
    if (predicate(text) || Date.now() >= deadline) return text;
    await sleep(POLL_INTERVAL_MS);
  }
}

function commandStillInInput(visibleText, command) {
  return typeof visibleText === "string" && visibleText.split(/\r?\n/).some((line) => line.includes("┃") && line.includes(command));
}

async function submitCommand(terminal, command) {
  if (typeof terminal.type === "function" && typeof terminal.press === "function") {
    await terminal.type(command);
    await sleep(350);
    await terminal.press("Enter");
    await sleep(350);
    const visible = await terminal.text();
    if (commandStillInInput(visible, command)) await terminal.press("Enter");
    return;
  }
  if (typeof terminal.submit === "function") return await terminal.submit(command);
  throw new Error("TUI client does not support keyboard input");
}

async function dismissDialogIfOpen(terminal, text) {
  if (!DIALOG_OPEN_PATTERN.test(text) || typeof terminal.press !== "function") return;
  await terminal.press("Enter");
  await sleep(300);
}

async function runTuiVerification(options) {
  const { opencodeExe, serverUrl, wsDir, isolatedEnv, probeRoot, timeoutMs, cleanupRunner } = validateOptions(options);
  const redact = createRedactor(isolatedEnv.OPENCODE_PASSWORD);
  const tuiRunnerDir = path.join(path.resolve(probeRoot), "tui-runner");
  const checks = { boot: false, statusCommand: false, quotaCommand: false };
  let lastText = "";
  let verificationError = "";
  let terminal;

  try {
    let resolvedRunnerDir = findExistingTuiTestDir(tuiRunnerDir);
    if (!resolvedRunnerDir) {
      mkdirSync(tuiRunnerDir, { recursive: true });
      writeFileSync(
        path.join(tuiRunnerDir, "package.json"),
        `${JSON.stringify({ name: "agy-tui-verify-runner", private: true, type: "module" }, null, 2)}\n`,
        "utf8",
      );
      await installTuiTest(tuiRunnerDir, redact);
      resolvedRunnerDir = tuiRunnerDir;
    }
    const TuiTest = await loadTuiTest(resolvedRunnerDir);
    terminal = TuiTest.ephemeral("agy-tui-verify");
    try {
      await terminal.run(opencodeExe, ["--server", serverUrl, wsDir], {
        cwd: path.resolve(wsDir),
        env: isolatedEnv,
        rows: TUI_ROWS,
        cols: TUI_COLS,
        waitReady: false,
      });

      const bootTimeoutMs = Math.min(timeoutMs, 20000);
      lastText = await waitForScreen(
        terminal,
        (text) => matchesAny(BOOT_ERROR_PATTERNS, text) || hasBootChrome(text),
        bootTimeoutMs,
      );
      checks.boot = !matchesAny(BOOT_ERROR_PATTERNS, lastText)
        && hasBootChrome(lastText)
        && (await readExitCode(terminal)) === null;

      const commandTimeoutMs = Math.min(timeoutMs, 20000);
      const commandChecks = [
        {
          key: "statusCommand",
          command: "/agy-status",
          gate: () => checks.boot,
          ready: (candidate, fullText) => matchesAny(FATAL_PATTERNS, fullText) || matchesAny(STATUS_PATTERNS, candidate),
          ok: async (screen) => !matchesAny(FATAL_PATTERNS, screen.fullText) && matchesAny(STATUS_PATTERNS, screen.candidate) && (await readExitCode(terminal)) === null,
          dismiss: true,
        },
        {
          key: "quotaCommand",
          command: "/agy-quota",
          gate: async () => checks.boot && !matchesAny(FATAL_PATTERNS, lastText) && (await readExitCode(terminal)) === null,
          ready: (candidate, fullText, deltaText) => matchesAny(FATAL_PATTERNS, fullText) || matchesAny(QUOTA_FAILURE_PATTERNS, deltaText) || matchesAny(QUOTA_SUCCESS_PATTERNS, deltaText),
          ok: async (screen) => !matchesAny(FATAL_PATTERNS, screen.fullText) && !matchesAny(QUOTA_FAILURE_PATTERNS, screen.deltaText) && matchesAny(QUOTA_SUCCESS_PATTERNS, screen.deltaText) && (await readExitCode(terminal)) === null,
        },
      ];
      for (const check of commandChecks) {
        if (!(await check.gate())) continue;
        const before = await readText(terminal, true);
        await submitCommand(terminal, check.command);
        const screen = await waitForCommandScreen(terminal, before, check.ready, commandTimeoutMs);
        lastText = screen.fullText;
        checks[check.key] = await check.ok(screen);
        if (check.dismiss && checks[check.key]) await dismissDialogIfOpen(terminal, screen.candidate);
      }
    } catch (error) {
      verificationError = redact(errorMessage(error));
    }
  } finally {
    if (terminal) {
      try {
        const finalText = await readText(terminal, true);
        if (typeof finalText === "string" && finalText.trim()) lastText = finalText;
      } catch {}
      try {
        if (typeof terminal.closeQuiet === "function") await terminal.closeQuiet();
        else if (typeof terminal.close === "function") await terminal.close();
      } catch {}
    }
    if (cleanupRunner) {
      try {
        rmSync(tuiRunnerDir, { recursive: true, force: true });
      } catch {}
    }
  }

  const combined = (verificationError ? `${lastText}${lastText ? "\n" : ""}[verification error] ${verificationError}` : lastText).trimEnd();
  return {
    ok: checks.boot && checks.statusCommand && checks.quotaCommand,
    checks,
    transcriptTail: redact(tailText(combined, MAX_TRANSCRIPT_TAIL)),
  };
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
  if (typeof process.argv[1] !== "string" || !process.argv[1]) return false;
  const entryPath = canonicalEntryPath(process.argv[1]);
  const modulePath = canonicalEntryPath(fileURLToPath(import.meta.url));
  return process.platform === "win32" ? entryPath.toLowerCase() === modulePath.toLowerCase() : entryPath === modulePath;
}

if (isMainEntry()) {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log(USAGE);
    process.exit(0);
  }
  if (args.length !== 2 || args[0] !== "--run-json" || typeof args[1] !== "string" || args[1].trim() === "" || args[1].startsWith("-")) {
    const unknown = args.filter((a) => a.startsWith("-") && a !== "--run-json");
    console.error(unknown.length > 0 ? `error: unknown flag "${unknown[0]}" (expected only --run-json <config> or --help)` : "error: expected --run-json <config> or --help");
    process.exit(1);
  }
  let result;
  try {
    const opts = JSON.parse(readFileSync(args[1], "utf8"));
    result = await runTuiVerification(opts);
  } catch (error) {
    result = { ok: false, error: errorMessage(error) };
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(result.ok ? 0 : 1);
}
