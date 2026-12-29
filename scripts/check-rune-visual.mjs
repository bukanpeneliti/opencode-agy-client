#!/usr/bin/env node
/**
 * Headless OpenCode Rune visual assertion helper powered by
 * `verify-rune-gui.ps1` and `gemini-api decide` (`gemini-decision-2`).
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { preflightGeminiApi, runGeminiDecide } from "./check-copy.mjs";

const VISUAL_NOUL_PASS_THRESHOLD = 0.8;
const VISUAL_SCORE_PASS_THRESHOLD = 1.5;
const VISUAL_CONFIDENCE_MIN_THRESHOLD = 0.7;

const SURFACE_REQUIRED_QUESTIONS = {
  default: ["no_overlap_or_clipping", "clean_layout_render", "contrast_and_legibility"],
  popover: [
    "no_overlap_or_clipping",
    "clean_layout_render",
    "contrast_and_legibility",
    "popover_visible",
    "popover_updated_timestamp",
    "popover_pace_footer_separation",
  ],
};

const BOOLEAN_FLAGS = new Map([
  ["h", "help"], ["help", "help"], ["dryrun", "dryRun"], ["dry-run", "dryRun"],
  ["realtime", "realtime"], ["skipservicestatus", "skipServiceStatus"], ["skip-service-status", "skipServiceStatus"],
]);

const VALUE_FLAGS = new Map([
  ["serverurl", "serverUrl"], ["server-url", "serverUrl"],
  ["scene", "scene"], ["at", "at"],
  ["script", "scriptPath"], ["scriptpath", "scriptPath"], ["script-path", "scriptPath"],
  ["surface", "surface"],
  ["screenshotpath", "screenshotPath"], ["screenshot-path", "screenshotPath"],
  ["plugindir", "pluginDir"], ["plugin-dir", "pluginDir"],
  ["verifyscriptpath", "verifyScriptPath"], ["verify-script", "verifyScriptPath"], ["verify-script-path", "verifyScriptPath"],
  ["size", "size"], ["theme", "theme"],
]);

const VISUAL_QUESTION_RULES = {
  noul: { field: "noul", threshold: VISUAL_NOUL_PASS_THRESHOLD },
  score: { field: "score", threshold: VISUAL_SCORE_PASS_THRESHOLD },
};

function isFlagToken(value) {
  return value.length > 1 && value.startsWith("-") && !/^-\d/.test(value);
}

function takeFlagValue(argv, idx, inlineVal) {
  if (inlineVal !== undefined) {
    if (isFlagToken(inlineVal)) {
      throw new Error(`Missing value for flag: ${argv[idx]}`);
    }
    return { value: inlineVal, nextIdx: idx };
  }
  if (idx + 1 >= argv.length) {
    throw new Error(`Missing value for flag: ${argv[idx]}`);
  }
  const next = argv[idx + 1];
  if (isFlagToken(next)) {
    throw new Error(`Missing value for flag: ${argv[idx]}`);
  }
  return { value: next, nextIdx: idx + 1 };
}

let visualRunCounter = 0;

function makeVisualScreenshotPath(tempRoot) {
  visualRunCounter += 1;
  return path.join(tempRoot, "opencode", `agy-rune-visual-${process.pid}-${Date.now()}-${visualRunCounter}.png`);
}

/**
 * Parses CLI flags in both PowerShell (`-ServerUrl`) and POSIX (`--server-url`) forms.
 */
export function parseVisualArgs(argv, env = process.env, repoRoot = process.cwd()) {
  const userProfile = env.USERPROFILE || os.homedir();
  const tempRoot = env.TEMP || env.TMP || os.tmpdir();
  const opts = {
    verifyScriptPath: path.join(userProfile, ".config", "opencode", "skills", "opencode-desktop", "scripts", "verify-rune-gui.ps1"),
    pluginDir: path.join(repoRoot, "src", "rune"),
    screenshotPath: makeVisualScreenshotPath(tempRoot),
    specPath: path.join(repoRoot, "scripts", "rune-visual-checks.json"),
    surface: "default",
    serverUrl: "",
    scene: "",
    realtime: false,
    at: "",
    scriptPath: "",
    size: "",
    theme: "",
    skipServiceStatus: false,
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const eqIdx = raw.indexOf("=");
    const flagPart = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx >= 0 ? raw.slice(eqIdx + 1) : undefined;
    const key = flagPart.replace(/^-+/, "").toLowerCase();

    const boolKey = BOOLEAN_FLAGS.get(key);
    const valueKey = VALUE_FLAGS.get(key);
    if (boolKey) {
      opts[boolKey] = true;
    } else if (valueKey) {
      const taken = takeFlagValue(argv, i, inlineVal);
      opts[valueKey] = valueKey === "surface" ? taken.value.toLowerCase() : taken.value;
      i = taken.nextIdx;
    } else {
      throw new Error(`Unknown argument: ${raw}`);
    }
  }

  if (!Object.prototype.hasOwnProperty.call(SURFACE_REQUIRED_QUESTIONS, opts.surface)) {
    throw new Error(`Unknown --surface "${opts.surface}" (expected "default" or "popover").`);
  }
  return opts;
}

/**
 * Builds PowerShell arguments for `verify-rune-gui.ps1`.
 */
export function buildVerifyRuneArgs(opts, { useLegacyPowerShell = false } = {}) {
  const args = useLegacyPowerShell
    ? ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", opts.verifyScriptPath]
    : ["-NoProfile", "-File", opts.verifyScriptPath];

  args.push("-PluginDir", opts.pluginDir, "-IncludePluginIndex", "-ExpectPlugin", "opencode-agy-client", "-ScreenshotPath", opts.screenshotPath);
  const optionalFlags = [
    ["-ServerUrl", opts.serverUrl], ["-Scene", opts.scene], ["-Realtime", opts.realtime, true],
    ["-At", opts.at], ["-ScriptPath", opts.scriptPath], ["-Size", opts.size],
    ["-Theme", opts.theme], ["-SkipServiceStatus", opts.skipServiceStatus, true],
  ];
  for (const [flag, value, isBoolean] of optionalFlags) {
    if (!value) continue;
    args.push(flag);
    if (!isBoolean) args.push(value);
  }
  return args;
}

/**
 * Validates `verify-rune-gui.ps1` exit code and parsed JSON payload (`ok` and `screenshot.ok`).
 */
export function parseVerifyRuneOutput(stdout, exitCode = 0) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout || "").trim());
  } catch (err) {
    return { ok: false, exitCode, data: null, reason: `verify-rune-gui.ps1 output is not valid JSON (exit ${exitCode}): ${err.message}` };
  }
  if (exitCode === 0 && parsed?.ok === true && parsed?.screenshot?.ok === true) {
    return { ok: true, exitCode, data: parsed, reason: "" };
  }
  const failures = Array.isArray(parsed?.failures) && parsed.failures.length > 0
    ? parsed.failures.join("; ")
    : `ok=${String(parsed?.ok)}, screenshot.ok=${String(parsed?.screenshot?.ok)}`;
  return { ok: false, exitCode, data: parsed, reason: `verify-rune-gui.ps1 gate failed (exit ${exitCode}): ${failures}` };
}

/**
 * Evaluates `gemini-api decide` answers against visual pass and confidence gates.
 */
export function evaluateVisualDecision(answers, spec, surface = "default") {
  const requiredKeys = new Set(SURFACE_REQUIRED_QUESTIONS[surface] || SURFACE_REQUIRED_QUESTIONS.default);
  const questions = spec?.questions || {};
  const results = [];
  const failures = [];
  const lowConfidence = [];

  for (const [key, q] of Object.entries(questions)) {
    const ans = answers?.[key];
    const required = requiredKeys.has(key);
    if (!ans || typeof ans !== "object") {
      failures.push(`${key}: missing answer from gemini-api decide`);
      results.push({ key, type: q.type, required, value: null, confidence: 0, passed: false, uncertain: true });
      continue;
    }
    const confidence = typeof ans.confidence === "number" ? ans.confidence : 0;
    const uncertain = confidence < VISUAL_CONFIDENCE_MIN_THRESHOLD;
    if (uncertain) {
      lowConfidence.push(`${key}: confidence=${confidence.toFixed(2)} (< ${VISUAL_CONFIDENCE_MIN_THRESHOLD})`);
    }
    const rule = VISUAL_QUESTION_RULES[q.type];
    const value = rule && typeof ans[rule.field] === "number" ? ans[rule.field] : null;
    const belowThreshold = rule !== undefined && required && (value === null || value < rule.threshold);
    if (belowThreshold) {
      failures.push(`${key}: ${rule.field}=${value === null ? "n/a" : value.toFixed(2)} (< ${rule.threshold}, conf=${confidence.toFixed(2)})`);
    }
    results.push({ key, type: q.type, required, value, confidence, passed: !belowThreshold && !uncertain, uncertain });
  }

  for (const key of requiredKeys) {
    if (Object.prototype.hasOwnProperty.call(questions, key)) continue;
    failures.push(`${key}: required question missing from spec`);
    results.push({ key, type: "unknown", required: true, value: null, confidence: 0, passed: false, uncertain: true });
  }

  return { ok: failures.length === 0 && lowConfidence.length === 0, surface, results, failures, lowConfidence };
}

function defaultSpawnPowerShell(opts) {
  const pwshArgs = buildVerifyRuneArgs(opts, { useLegacyPowerShell: false });
  let res = spawnSync("pwsh", pwshArgs, {
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error && res.error.code === "ENOENT") {
    const psArgs = buildVerifyRuneArgs(opts, { useLegacyPowerShell: true });
    res = spawnSync("powershell.exe", psArgs, {
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
  }
  if (res.error) {
    throw new Error(`Failed to execute PowerShell for verify-rune-gui.ps1: ${res.error.message}`);
  }
  return {
    exitCode: res.status ?? 1,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
  };
}

function formatDecisionLine(item) {
  const valText = item.value === null ? "n/a" : item.value.toFixed(2);
  const tag = item.required ? "REQ" : "OPT";
  const status = item.uncertain ? "LOW-CONF" : item.passed ? "PASS" : "FAIL";
  return `  [${tag}/${status}] ${item.key} (${item.type}=${valText}, conf=${item.confidence.toFixed(2)})`;
}

async function main(argv = process.argv.slice(2)) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, "..");
  const opts = parseVisualArgs(argv, process.env, repoRoot);

  if (opts.help) {
    console.log(
      "Usage: node scripts/check-rune-visual.mjs [-Surface default|popover] [-ServerUrl <url>] [-Scene <name>] [-Realtime] [-At <t>] [-Script <path>] [-Size <WxH>] [-Theme dark|light] [-SkipServiceStatus] [--dry-run]",
    );
    return 0;
  }

  const spec = JSON.parse(readFileSync(opts.specPath, "utf8"));
  const specRel = path.relative(repoRoot, opts.specPath).replaceAll("\\", "/");
  const decideArgs = ["-i", opts.screenshotPath, "--body", `@${specRel}`, "-o", "json"];

  if (opts.dryRun) {
    console.log(`check:rune-visual dry-run (surface=${opts.surface})`);
    console.log(`  verify script: ${opts.verifyScriptPath}`);
    console.log(`  verify args: pwsh ${buildVerifyRuneArgs(opts).join(" ")}`);
    console.log(`  decide args: gemini-api decide ${decideArgs.join(" ")}`);
    console.log(`  required questions: ${SURFACE_REQUIRED_QUESTIONS[opts.surface].join(", ")}`);
    return 0;
  }

  if (!existsSync(opts.verifyScriptPath)) {
    throw new Error(`verify-rune-gui.ps1 not found at ${opts.verifyScriptPath}`);
  }
  if (!existsSync(opts.pluginDir)) {
    throw new Error(`Plugin directory not found at ${opts.pluginDir}`);
  }

  const preflight = preflightGeminiApi();
  console.log(`check:rune-visual: gemini-api ${preflight.version} (${preflight.authSource}); surface=${opts.surface}`);

  mkdirSync(path.dirname(opts.screenshotPath), { recursive: true });
  if (existsSync(opts.screenshotPath)) {
    rmSync(opts.screenshotPath, { force: true });
  }

  const verifyRun = defaultSpawnPowerShell(opts);
  const gate1 = parseVerifyRuneOutput(verifyRun.stdout, verifyRun.exitCode);
  if (!gate1.ok || !existsSync(opts.screenshotPath)) {
    console.error(gate1.reason || `Screenshot missing at ${opts.screenshotPath}`);
    if (gate1.data?.checks) {
      console.error(`verify-rune-gui checks: ${JSON.stringify(gate1.data.checks)}`);
    }
    if (gate1.data?.failures?.length) {
      console.error(`verify-rune-gui failures: ${JSON.stringify(gate1.data.failures)}`);
    } else if (verifyRun.stderr.trim()) {
      console.error(verifyRun.stderr.trim().split(/\r?\n/).slice(-10).join("\n"));
    }
    if (existsSync(opts.screenshotPath)) {
      console.error(`Kept screenshot: ${opts.screenshotPath}`);
    }
    return 1;
  }

  const shotInfo = gate1.data.screenshot;
  console.log(
    `verify-rune-gui passed: plugin=${opts.pluginDir}, scene=${gate1.data.run?.scene ?? "(default)"}, ` +
      `screenshot=${shotInfo.width}x${shotInfo.height} (${shotInfo.bytes} bytes)`,
  );

  let decision;
  try {
    decision = runGeminiDecide({
      args: ["-i", opts.screenshotPath, "--body", `@${specRel}`],
      cwd: repoRoot,
    });
  } catch (err) {
    console.error(`check:rune-visual error during gemini-api decide: ${err.message}`);
    if (existsSync(opts.screenshotPath)) {
      console.error(`Kept screenshot: ${opts.screenshotPath}`);
    }
    return 1;
  }

  const evalResult = evaluateVisualDecision(decision?.answers, spec, opts.surface);
  for (const item of evalResult.results) {
    console.log(formatDecisionLine(item));
  }

  if (!evalResult.ok) {
    for (const msg of evalResult.failures) console.error(`FAIL ${msg}`);
    for (const msg of evalResult.lowConfidence) console.error(`LOW-CONF ${msg}`);
    if (existsSync(opts.screenshotPath)) {
      console.error(`Kept screenshot: ${opts.screenshotPath}`);
    }
    return 1;
  }

  if (existsSync(opts.screenshotPath)) {
    rmSync(opts.screenshotPath, { force: true });
  }
  if (existsSync(opts.screenshotPath)) {
    console.error(`Failed to delete temporary screenshot: ${opts.screenshotPath}`);
    return 1;
  }

  console.log(`check:rune-visual passed (surface=${opts.surface}); temporary screenshot deleted.`);
  return 0;
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`check:rune-visual error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
