#!/usr/bin/env node
// Isolated ConPTY TUI verification against an existing isolated `opencode serve` instance.
// Usage: node scripts/lib/tui-verify.mjs --help

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { errorMessage, samePath, sleep } from "./isolated-opencode.mjs";

const USAGE = `Usage: node scripts/lib/tui-verify.mjs [--help | --run-json <config>]

Library module for isolated ConPTY TUI verification with @microsoft/tui-test.
runTuiVerification() installs the package under <probeRoot>/tui-runner at
runtime and never modifies the repository's package.json or node_modules.

Options:
  --run-json <config>  Run verification using a JSON options file and print JSON result
  --help, -h           Print this usage and exit`;

const POLL_INTERVAL_MS = 150;
const INSTALL_TIMEOUT_MS = 180000;
const MAX_TRANSCRIPT_TAIL = 1000;
const TUI_COLS = 120;
const TUI_ROWS = 36;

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
  /Failed to fetch Antigravity quota/i,
  /No Antigravity quota data available/i,
];

const QUOTA_SUCCESS_PATTERNS = [
  /Antigravity quota (?:check )?is paused/i,
  /quota checks are paused/i,
  /paused during cooldown/i,
  /Antigravity (?:global )?cooldown is active/i,
  /Quota refresh is paused during cooldown/i,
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

function validateOptions(options) {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("runTuiVerification requires an options object");
  }
  const opencodeExe = requireNonEmptyString(options.opencodeExe, "opencodeExe");
  const serverUrl = requireNonEmptyString(options.serverUrl, "serverUrl");
  let parsedUrl;
  try {
    parsedUrl = new URL(serverUrl);
  } catch {
    throw new TypeError("serverUrl must be a valid URL");
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new TypeError("serverUrl must use http or https");
  }
  const wsDir = requireNonEmptyString(options.wsDir, "wsDir");
  const probeRoot = requireNonEmptyString(options.probeRoot, "probeRoot");
  const { isolatedEnv } = options;
  if (isolatedEnv === null || typeof isolatedEnv !== "object" || Array.isArray(isolatedEnv)) {
    throw new TypeError("isolatedEnv must be an object");
  }
  const envEntries = Object.entries(isolatedEnv);
  for (const [key, value] of envEntries) {
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      throw new TypeError(`isolatedEnv.${key} must be a string, number, or boolean`);
    }
  }
  const timeoutMs = options.timeoutMs === undefined ? 45000 : options.timeoutMs;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("timeoutMs must be a positive finite number");
  }
  const cleanupRunner = options.cleanupRunner === undefined ? true : options.cleanupRunner;
  if (typeof cleanupRunner !== "boolean") {
    throw new TypeError("cleanupRunner must be a boolean");
  }
  return {
    opencodeExe,
    serverUrl,
    wsDir,
    isolatedEnv: Object.fromEntries(envEntries),
    probeRoot,
    timeoutMs,
    cleanupRunner,
  };
}

function createRedactor(password) {
  if (typeof password !== "string" || password.length === 0) {
    return (value) => (typeof value === "string" ? value : String(value ?? ""));
  }
  return (value) => {
    const text = typeof value === "string" ? value : String(value ?? "");
    return text.split(password).join("[REDACTED]");
  };
}

async function installTuiTest(tuiRunnerDir, redact) {
  const npmCli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  if (!existsSync(npmCli)) {
    throw new Error(`npm CLI not found beside node at ${npmCli}`);
  }
  const env = { ...process.env };
  delete env.OPENCODE_PASSWORD;
  delete env.GOOGLE_APPLICATION_CREDENTIALS;
  const args = [npmCli, "install", "--no-audit", "--no-fund", "--no-package-lock", "@microsoft/tui-test"];
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: tuiRunnerDir,
      env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let collected = "";
    let settled = false;
    const append = (chunk) => {
      collected = tailText(collected + chunk, 8192);
    };
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      finish(new Error(`npm install @microsoft/tui-test timed out after ${INSTALL_TIMEOUT_MS}ms`));
    }, INSTALL_TIMEOUT_MS);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.on("error", (error) => {
      finish(new Error(redact(`failed to start npm install: ${errorMessage(error)}`)));
    });
    child.on("close", (code, signal) => {
      if (code === 0) {
        finish(undefined, collected);
        return;
      }
      const status = code === null ? `signal ${signal ?? "unknown"}` : `code ${code}`;
      finish(new Error(redact(`npm install @microsoft/tui-test failed (${status}): ${collected.trim()}`)));
    });
  });
}

function resolveExportsEntry(value) {
  if (typeof value === "string") return value;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  for (const key of ["import", "node", "default"]) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      const entry = resolveExportsEntry(value[key]);
      if (entry) return entry;
    }
  }
  return undefined;
}

function resolveTuiTestEntry(tuiRunnerDir) {
  const pkgDir = path.join(tuiRunnerDir, "node_modules", "@microsoft", "tui-test");
  const pkgPath = path.join(pkgDir, "package.json");
  if (!existsSync(pkgPath)) {
    throw new Error(`@microsoft/tui-test is not installed at ${pkgDir}`);
  }
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch (error) {
    throw new Error(`failed to read @microsoft/tui-test package.json: ${errorMessage(error)}`);
  }
  const exportsField = pkg.exports;
  const rootExport = exportsField !== null
    && typeof exportsField === "object"
    && !Array.isArray(exportsField)
    && Object.prototype.hasOwnProperty.call(exportsField, ".")
    ? exportsField["."]
    : exportsField;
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

async function readText(terminal, full = false) {
  return full ? await terminal.text({ full: true }) : await terminal.text();
}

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
  const candidates = [];
  const envDir = process.env.OPENCODE_TUI_TEST_DIR;
  if (typeof envDir === "string" && envDir.trim()) {
    candidates.push(path.resolve(envDir.trim()));
  }
  candidates.push(tuiRunnerDir);
  for (const dir of candidates) {
    const pkgPath = path.join(dir, "node_modules", "@microsoft", "tui-test", "package.json");
    if (existsSync(pkgPath)) return dir;
  }
  return undefined;
}

async function waitForCommandScreen(terminal, beforeLength, predicate, timeoutMs) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let fullText = "";
  let visibleText = "";
  let deltaText = "";
  let candidate = "";
  for (;;) {
    fullText = await readText(terminal, true);
    visibleText = await readText(terminal, false);
    deltaText = fullText.length > beforeLength ? fullText.slice(beforeLength) : "";
    candidate = `${deltaText}\n${visibleText}`;
    if (predicate(candidate, fullText)) return { fullText, visibleText, deltaText, candidate };
    if (Date.now() >= deadline) return { fullText, visibleText, deltaText, candidate };
    await sleep(POLL_INTERVAL_MS);
  }
}

async function waitForScreen(terminal, predicate, timeoutMs) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let text = "";
  for (;;) {
    text = await readText(terminal, true);
    if (predicate(text)) return text;
    if (Date.now() >= deadline) return text;
    await sleep(POLL_INTERVAL_MS);
  }
}

function commandStillInInput(visibleText, command) {
  return typeof visibleText === "string"
    && visibleText.split(/\r?\n/).some((line) => line.includes("┃") && line.includes(command));
}

async function submitCommand(terminal, command) {
  if (typeof terminal.type === "function" && typeof terminal.press === "function") {
    await terminal.type(command);
    await sleep(350);
    await terminal.press("Enter");
    await sleep(350);
    const visible = await terminal.text();
    if (commandStillInInput(visible, command)) {
      await terminal.press("Enter");
    }
    return;
  }
  if (typeof terminal.submit === "function") {
    await terminal.submit(command);
    return;
  }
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

      if (checks.boot) {
        const beforeStatusText = await readText(terminal, true);
        await submitCommand(terminal, "/agy-status");
        const statusScreen = await waitForCommandScreen(
          terminal,
          beforeStatusText.length,
          (candidate, fullText) => matchesAny(FATAL_PATTERNS, fullText) || matchesAny(STATUS_PATTERNS, candidate),
          commandTimeoutMs,
        );
        lastText = statusScreen.fullText;
        checks.statusCommand = !matchesAny(FATAL_PATTERNS, statusScreen.fullText)
          && matchesAny(STATUS_PATTERNS, statusScreen.candidate)
          && (await readExitCode(terminal)) === null;
        if (checks.statusCommand) await dismissDialogIfOpen(terminal, statusScreen.candidate);
      }

      if (checks.boot && !matchesAny(FATAL_PATTERNS, lastText) && (await readExitCode(terminal)) === null) {
        const beforeQuotaText = await readText(terminal, true);
        await submitCommand(terminal, "/agy-quota");
        const quotaScreen = await waitForCommandScreen(
          terminal,
          beforeQuotaText.length,
          (candidate, fullText) =>
            matchesAny(FATAL_PATTERNS, fullText)
            || matchesAny(QUOTA_FAILURE_PATTERNS, candidate)
            || matchesAny(QUOTA_SUCCESS_PATTERNS, candidate),
          commandTimeoutMs,
        );
        lastText = quotaScreen.fullText;
        checks.quotaCommand = !matchesAny(FATAL_PATTERNS, quotaScreen.fullText)
          && !matchesAny(QUOTA_FAILURE_PATTERNS, quotaScreen.candidate)
          && matchesAny(QUOTA_SUCCESS_PATTERNS, quotaScreen.candidate)
          && (await readExitCode(terminal)) === null;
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

const invokedDirectly = typeof process.argv[1] === "string"
  && samePath(process.argv[1], fileURLToPath(import.meta.url));

if (invokedDirectly) {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    process.exit(0);
  }
  const runJsonIndex = args.indexOf("--run-json");
  if (runJsonIndex !== -1) {
    const configPath = args[runJsonIndex + 1];
    if (typeof configPath !== "string" || configPath.trim() === "") {
      console.error("--run-json requires a config path");
      process.exit(1);
    }
    const opts = JSON.parse(readFileSync(configPath, "utf8"));
    const result = await runTuiVerification(opts);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exit(result.ok ? 0 : 1);
  }
  console.error(USAGE);
  process.exit(1);
}
