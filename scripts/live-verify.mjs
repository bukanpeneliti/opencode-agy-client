#!/usr/bin/env node
// Runs ToS-safe isolated OpenCode live verification against a worktree.
// Usage: node scripts/live-verify.mjs [--suite <smoke|no-llm|full|all>] [--scenarios <csv>] [--worktree <path>] [--model <id[#variant]>] [--cross-model <ref[#variant]>] [--timeout-ms <ms>]

import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createIsolatedHarness,
  errorMessage,
  extractSubagentsState,
  findOpenCodeExeOnWindows,
  resolveCrossModel,
} from "./lib/isolated-opencode.mjs";
import {
  SCENARIO_DESCRIPTIONS,
  buildInitialConfig,
  requiresLlm,
  resolveScenarioNames,
  runScenario,
} from "./lib/live-scenarios.mjs";

export { findOpenCodeExeOnWindows };

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACE_MS = 2000;

function buildUsage() {
  const scenarioLines = Object.entries(SCENARIO_DESCRIPTIONS)
    .map(([id, description]) => `  ${id} - ${description}`)
    .join("\n");
  return `Usage: node scripts/live-verify.mjs [--suite <smoke|no-llm|full|all>] [--scenarios <csv>] [--worktree <path>] [--model <id[#variant]>] [--cross-model <ref[#variant]>] [--timeout-ms <ms>]

Options:
  --suite <name>                Scenario suite to run: smoke, no-llm, full, or all (default: smoke)
  --scenarios <csv>             Comma-separated scenario ids to run (overrides --suite when --suite is not passed)
  --worktree <path>             Worktree path to load as the plugin package (default: repository root)
  --model <id[#variant]>        agy-client model to request, optionally with #variant (default: gemini-helium#low)
  --cross-model <ref[#variant]> Cross-provider model reference, optionally with #variant (default: deepseek/deepseek-flash#low)
  --timeout-ms <ms>             Positive integer wait timeout in milliseconds (default: 60000)
  --help, -h                    Print this usage and exit

Suites:
  smoke   Run the smoke scenario
  no-llm  Run bootstrap and quota-bridge without LLM turns
  full    Run the full non-UI scenario suite
  all     Run the full suite plus UI scenarios

Scenarios:
${scenarioLines}`;
}

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

function parsePositiveInt(flag, value) {
  if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) {
    fail(`${flag} requires a positive integer value`);
  }
  return Number(value);
}

function splitVariantRef(value) {
  const hash = value.indexOf("#");
  if (hash < 0) return { base: value, variant: undefined };
  return { base: value.slice(0, hash), variant: value.slice(hash + 1) || undefined };
}

function parseArgs(argv) {
  const options = {
    help: false,
    worktree: repoRoot,
    model: "gemini-helium#low",
    variant: "low",
    timeoutMs: 60000,
    suite: "smoke",
    suiteExplicit: false,
    scenarios: [],
    crossModel: "deepseek/deepseek-flash",
    crossVariant: "low",
    paceMs: PACE_MS,
    prompt: "Reply with exactly: OK",
  };
  const valueFlags = new Set([
    "--suite",
    "--scenarios",
    "--worktree",
    "--model",
    "--cross-model",
    "--timeout-ms",
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (valueFlags.has(arg)) {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        fail(`${arg} requires a value`);
      }
      if (arg === "--suite") {
        if (value !== "smoke" && value !== "no-llm" && value !== "full" && value !== "all") {
          fail("--suite must be one of: smoke, no-llm, full, all");
        }
        options.suite = value;
        options.suiteExplicit = true;
      } else if (arg === "--scenarios") {
        const ids = value
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);
        if (ids.length === 0) fail("--scenarios requires at least one scenario id");
        options.scenarios = ids;
      } else if (arg === "--worktree") {
        options.worktree = path.resolve(value);
      } else if (arg === "--model") {
        const { variant } = splitVariantRef(value);
        options.model = value;
        options.variant = variant;
      } else if (arg === "--cross-model") {
        const { base, variant } = splitVariantRef(value);
        options.crossModel = base;
        options.crossVariant = variant;
      } else if (arg === "--timeout-ms") {
        options.timeoutMs = parsePositiveInt("--timeout-ms", value);
      }
      i += 1;
    } else {
      console.error(`error: unknown flag "${arg}"`);
      console.error(buildUsage());
      process.exit(1);
    }
  }
  return options;
}

function scenarioFailed(result) {
  if (!result || typeof result !== "object") return false;
  return result.status === "failed" || result.status === "error" || result.ok === false || result.passed === false;
}

function normalizeVariantIds(variants) {
  if (!Array.isArray(variants)) return [];
  return variants
    .map((variant) => (typeof variant === "string" ? variant : variant?.id))
    .map((variant) => (typeof variant === "string" ? variant.trim() : ""))
    .filter(Boolean);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(buildUsage());
    return 0;
  }

  const worktreePath = path.resolve(options.worktree);
  if (!existsSync(worktreePath) || !statSync(worktreePath).isDirectory()) {
    fail(`worktree directory does not exist: ${worktreePath}`);
  }

  if (process.platform === "win32" && !findOpenCodeExeOnWindows()) {
    fail("opencode.exe was not found on PATH; cannot run isolated live verification");
  }

  let scenarioNames;
  try {
    scenarioNames = resolveScenarioNames({
      suite: options.suiteExplicit || options.scenarios.length === 0 ? options.suite : undefined,
      scenarios: options.scenarios,
    });
  } catch (error) {
    fail(errorMessage(error));
  }
  if (!Array.isArray(scenarioNames)) {
    fail("live-scenarios resolveScenarioNames did not return an array");
  }
  const scenarioRequiresLlm = Boolean(requiresLlm(scenarioNames));

  const useLock = scenarioRequiresLlm;
  const harness = createIsolatedHarness({
    worktreePath,
    timeoutMs: options.timeoutMs,
    paceMs: PACE_MS,
    useLock,
  });
  const probeRoot = harness.probeRoot;

  const summary = {
    status: "failed",
    worktree: worktreePath,
    isolation: {
      verified: false,
      probeRoot,
      debugPaths: null,
      error: null,
    },
    plugin: null,
    settings: null,
    models: null,
    generation: null,
    rpcStatus: null,
    cleanup: {
      sessionDeleted: null,
      sessionDeleteStatus: null,
      locationEvicted: null,
      locationEvictStatus: null,
      serverStarted: false,
      serverPid: null,
      serverStopped: false,
      probeRootRemoved: false,
      errors: [],
    },
    scenarios: [],
  };

  let failure;

  try {
    const modelBase = splitVariantRef(options.model).base;
    const chosenModelRef = `${modelBase.includes("/") ? modelBase : `agy-client/${modelBase}`}${options.variant ? `#${options.variant}` : ""}`;
    const crossModelRef = `${options.crossModel}${options.crossVariant ? `#${options.crossVariant}` : ""}`;
    const extraConfig = buildInitialConfig({
      scenarioNames,
      probeRoot: harness.probeRoot,
      wsDir: harness.wsDir,
      worktreePath,
      fixtureMcpPath: path.join(worktreePath, "scripts", "lib", "fixture-mcp.mjs"),
      chosenModelRef,
      crossModelRef,
    });
    harness.writeConfig(extraConfig);

    const isolation = harness.verifyIsolation();
    summary.isolation = {
      verified: isolation.verified,
      probeRoot: isolation.probeRoot,
      debugPaths: isolation.debugPaths,
      error: isolation.error,
    };
    if (!isolation.verified) throw new Error(isolation.error ?? "isolation check failed");

    const started = await harness.startServer();
    summary.cleanup.serverStarted = true;
    summary.cleanup.serverPid = started.pid ?? null;

    const plugin = await harness.waitForPlugin();
    summary.plugin = {
      loaded: true,
      matched: plugin.matched,
    };

    const settingsPatch = {
      authMethod: "oauth-personal",
    };
    const { output: settingsOutput } = await harness.rpc("updateSettings", settingsPatch);
    const effective = settingsOutput?.effective;
    if (!effective || typeof effective !== "object") {
      throw new Error("AgyRpc.updateSettings response did not include an effective settings snapshot");
    }
    const mismatches = [];
    if (effective.authMethod !== "oauth-personal") mismatches.push(`authMethod=${JSON.stringify(effective.authMethod)}`);
    if (mismatches.length > 0) {
      throw new Error(`AgyRpc.updateSettings did not apply expected settings: ${mismatches.join(", ")}`);
    }
    summary.settings = {
      ok: true,
      authMethod: effective.authMethod,
      codeModeEnabled: effective.codeMode?.enabled ?? null,
      skills: effective.skills ?? null,
      worktrees: effective.worktrees ?? null,
      mcpForwardEnabled: effective.mcpForward?.enabled ?? null,
      quotaBridgeEnabled: effective.quotaBridge?.enabled ?? null,
    };

    const modelFetch = await harness.waitForModels(Math.min(options.timeoutMs, 30_000));
    let requestedModel = splitVariantRef(options.model).base;
    if (requestedModel.startsWith("agy-client/")) requestedModel = requestedModel.slice("agy-client/".length);
    const chosenModel = modelFetch.ids.includes(requestedModel)
      ? requestedModel
      : modelFetch.ids.includes("gemini-4-neon")
        ? "gemini-4-neon"
        : (modelFetch.ids.find((id) => !id.toLowerCase().includes("orchestrator")) ?? modelFetch.ids[0]);
    const chosenModelInfo = Array.isArray(modelFetch.models)
      ? modelFetch.models.find((entry) => entry.id === chosenModel || entry.modelID === chosenModel)
      : undefined;
    const availableVariants = normalizeVariantIds(chosenModelInfo?.variants);
    const preferredVariant = ["low", "medium", "high", "minimal"].find((candidate) => availableVariants.includes(candidate)) ?? availableVariants[0];
    const variant = options.variant && availableVariants.includes(options.variant) ? options.variant : preferredVariant;
    summary.models = {
      count: modelFetch.ids.length,
      requested: requestedModel,
      chosen: chosenModel,
      variant: variant ?? null,
      available: modelFetch.ids,
      retried: modelFetch.retried,
    };

    const modelInfos = Array.isArray(modelFetch.models) ? modelFetch.models : [];
    const allModels = Array.isArray(modelFetch.allModels) ? modelFetch.allModels : modelInfos;
    const orchestratorInfo = modelInfos.find((entry) => entry?.providerID === "agy-client" && /orchestrator/i.test(entry.id ?? ""));
    const { cross, crossVariant } = resolveCrossModel(allModels, {
      crossModel: options.crossModel,
      crossVariant: options.crossVariant,
    });
    const state = {
      chosenModel,
      chosenVariant: variant ?? null,
      chosenModelRef: `agy-client/${chosenModel}${variant ? `#${variant}` : ""}`,
      orchestratorModel: orchestratorInfo ? orchestratorInfo.id : null,
      orchestratorModelRef: orchestratorInfo ? `agy-client/${orchestratorInfo.id}` : null,
      hasCrossModel: Boolean(cross),
      crossModel: cross ? { providerID: cross.providerID, id: cross.id, variant: crossVariant ?? null } : null,
      crossModelRef: cross ? `${cross.providerID}/${cross.id}${crossVariant ? `#${crossVariant}` : ""}` : null,
      availableModels: modelFetch.ids,
      modelInfos,
      allModels,
    };
    const ctx = {
      harness,
      options,
      state,
      explicitScenarios: new Set(options.scenarios),
    };
    const results = [];
    for (const name of scenarioNames) {
      const startedAt = new Date().toISOString();
      try {
        const rawResult = await runScenario(name, ctx);
        const normalized = rawResult && typeof rawResult === "object" && !Array.isArray(rawResult)
          ? { id: name, name, ...rawResult }
          : { id: name, name, result: rawResult === undefined ? null : rawResult };
        if (normalized.id === undefined) normalized.id = name;
        if (normalized.name === undefined) normalized.name = name;
        if (normalized.status === undefined) {
          normalized.status = normalized.ok === false || normalized.passed === false || rawResult === false ? "failed" : "ok";
        }
        if (normalized.startedAt === undefined) normalized.startedAt = startedAt;
        if (normalized.finishedAt === undefined) normalized.finishedAt = new Date().toISOString();
        results.push(normalized);
      } catch (error) {
        results.push({
          id: name,
          name,
          status: "failed",
          error: harness.redact(errorMessage(error)),
          startedAt,
          finishedAt: new Date().toISOString(),
        });
      }
    }
    summary.scenarios = results;
    const failedScenario = results.find(scenarioFailed);
    if (failedScenario) {
      throw new Error(
        `scenario ${failedScenario.id ?? "unknown"} failed${failedScenario.error ? `: ${failedScenario.error}` : ""}`,
      );
    }

    harness.isAlive();
    const statusCall = await harness.rpc("status", {});
    const statusRes = statusCall.res;
    const statusOutput = statusCall.output;
    if (!statusOutput || typeof statusOutput !== "object") {
      throw new Error("AgyRpc.status returned no output object");
    }
    const subagentsState = extractSubagentsState(statusRes.data, statusOutput);
    const statusText = typeof statusOutput.summary === "string" ? statusOutput.summary : null;
    summary.rpcStatus = {
      ok: true,
      httpStatus: statusRes.status,
      sessionID: null,
      subagentsState: subagentsState ?? null,
      modelCount: typeof statusOutput.modelCount === "number" ? statusOutput.modelCount : null,
      activeSessionCount: typeof statusOutput.activeSessionCount === "number" ? statusOutput.activeSessionCount : null,
      block: statusOutput.block ?? null,
      summary: statusText ? harness.redact(statusText) : null,
    };
  } catch (error) {
    failure = error;
  } finally {
    let cleanupReport;
    try {
      cleanupReport = await harness.cleanup();
    } catch (error) {
      cleanupReport = {
        sessionDeleted: null,
        sessionDeleteStatus: null,
        locationEvicted: null,
        locationEvictStatus: null,
        serverStarted: harness.serverStarted,
        serverPid: harness.serverPid ?? null,
        serverStopped: false,
        probeRootRemoved: false,
        errors: [errorMessage(error)],
      };
    }
    summary.cleanup = {
      sessionDeleted: cleanupReport.sessionDeleted ?? null,
      sessionDeleteStatus: cleanupReport.sessionDeleteStatus ?? null,
      locationEvicted: cleanupReport.locationEvicted ?? null,
      locationEvictStatus: cleanupReport.locationEvictStatus ?? null,
      serverStarted: Boolean(cleanupReport.serverStarted),
      serverPid: cleanupReport.serverPid ?? null,
      serverStopped: Boolean(cleanupReport.serverStopped),
      probeRootRemoved: Boolean(cleanupReport.probeRootRemoved),
      errors: Array.isArray(cleanupReport.errors) ? cleanupReport.errors : [],
    };

    const cleanupOk = isCleanupOk(summary);

    if (failure) {
      summary.error = harness.redact(errorMessage(failure));
    } else if (!cleanupOk) {
      summary.error = harness.redact(`cleanup failed: ${summary.cleanup.errors.join("; ") || "unknown cleanup error"}`);
    }
    summary.status = failure || !cleanupOk ? "failed" : "ok";

    if (summary.status === "failed") {
      summary.serverLogTail = harness.getServerLogTail();
    }
  }

  const cleanupOk = isCleanupOk(summary);
  const exitCode = summary.status === "ok" && cleanupOk ? 0 : 1;
  process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
  return exitCode;
}

function isCleanupOk(summary) {
  return (
    summary.cleanup.probeRootRemoved === true &&
    summary.cleanup.serverStopped === true &&
    summary.cleanup.sessionDeleted !== false &&
    summary.cleanup.locationEvicted !== false &&
    summary.cleanup.errors.length === 0
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const exitCode = await main();
  process.exit(exitCode);
}
