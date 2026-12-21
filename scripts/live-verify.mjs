#!/usr/bin/env node
// Runs ToS-safe isolated OpenCode live verification against a worktree.
// Usage: node scripts/live-verify.mjs [--worktree <path>] [--model <id>] [--variant <name>] [--prompt <text>] [--no-llm] [--keep-bridges] [--timeout-ms <ms>] [--suite <smoke|full|all>] [--scenarios <csv>] [--list-scenarios] [--with-ui] [--cross-model <ref>] [--cross-variant <name>] [--cross-auth <path>] [--pace-ms <ms>]

import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createIsolatedHarness,
  errorMessage,
  extractAssistantText,
  extractSubagentsState,
  findOpenCodeExeOnWindows,
  formatSessionError,
  latestMessage,
  truncate,
} from "./lib/isolated-opencode.mjs";

export { findOpenCodeExeOnWindows };

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const USAGE = `Usage: node scripts/live-verify.mjs [--worktree <path>] [--model <id>] [--variant <name>] [--prompt <text>] [--no-llm] [--keep-bridges] [--timeout-ms <ms>] [--suite <smoke|full|all>] [--scenarios <csv>] [--list-scenarios] [--with-ui] [--cross-model <ref>] [--cross-variant <name>] [--cross-auth <path>] [--pace-ms <ms>]

Options:
  --worktree <path>       Worktree path to load as the plugin package (default: repository root)
  --model <id>            agy-client model id to request (default: gemini-helium, falling back to gemini-4-neon then the first non-orchestrator model)
  --variant <name>        Model variant to request when the model lists it (default: low)
  --prompt <text>         Prompt text for the single generation turn (default: "Reply with exactly: OK")
  --no-llm                Skip the real generation turn; verify paths, plugin load, updateSettings, /api/model, and AgyRpc.status
  --keep-bridges          Keep Code Mode, skills, worktrees, MCP forwarding, and quota bridge enabled
  --timeout-ms <ms>       Positive integer wait timeout in milliseconds (default: 60000)
  --suite <name>          Scenario suite to run: smoke, full, or all (default: smoke)
  --scenarios <csv>       Comma-separated scenario ids to run (switches to scenario mode)
  --list-scenarios        List resolved scenarios and exit
  --with-ui               Include UI scenarios in scenario mode
  --cross-model <ref>     Cross-provider model reference for scenario mode (default: deepseek/deepseek-flash)
  --cross-variant <name>  Cross-provider model variant for scenario mode (default: low)
  --cross-auth <path>     Cross-provider auth JSON copied into the isolated data dir (rejects Google/Antigravity keys)
  --pace-ms <ms>          Delay in milliseconds between scenario LLM turns; 0 disables (default: 2000)
  --help, -h              Print this usage and exit`;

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

function parseNonNegativeInt(flag, value) {
  if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    fail(`${flag} requires a non-negative integer value`);
  }
  return Number(value);
}

function parseArgs(argv) {
  const options = {
    help: false,
    worktree: repoRoot,
    model: "gemini-helium",
    variant: "low",
    prompt: "Reply with exactly: OK",
    noLlm: false,
    keepBridges: false,
    timeoutMs: 60000,
    suite: "smoke",
    suiteExplicit: false,
    scenarios: [],
    listScenarios: false,
    withUi: false,
    crossModel: "deepseek/deepseek-flash",
    crossVariant: "low",
    crossAuth: undefined,
    paceMs: 2000,
  };
  const valueFlags = new Set([
    "--worktree",
    "--model",
    "--variant",
    "--prompt",
    "--timeout-ms",
    "--suite",
    "--scenarios",
    "--cross-model",
    "--cross-variant",
    "--cross-auth",
    "--pace-ms",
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
      if (arg === "--worktree") {
        options.worktree = path.resolve(value);
      } else if (arg === "--model") {
        options.model = value;
      } else if (arg === "--variant") {
        options.variant = value;
      } else if (arg === "--prompt") {
        options.prompt = value;
      } else if (arg === "--timeout-ms") {
        options.timeoutMs = parsePositiveInt("--timeout-ms", value);
      } else if (arg === "--pace-ms") {
        options.paceMs = parseNonNegativeInt("--pace-ms", value);
      } else if (arg === "--suite") {
        if (value !== "smoke" && value !== "full" && value !== "all") {
          fail("--suite must be one of: smoke, full, all");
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
      } else if (arg === "--cross-model") {
        options.crossModel = value;
      } else if (arg === "--cross-variant") {
        options.crossVariant = value;
      } else if (arg === "--cross-auth") {
        options.crossAuth = path.resolve(value);
      }
      i += 1;
    } else if (arg === "--no-llm") {
      options.noLlm = true;
    } else if (arg === "--keep-bridges") {
      options.keepBridges = true;
    } else if (arg === "--list-scenarios") {
      options.listScenarios = true;
    } else if (arg === "--with-ui") {
      options.withUi = true;
    } else {
      console.error(`error: unknown flag "${arg}"`);
      console.error(USAGE);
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

async function loadLiveScenarios() {
  const modulePath = path.join(repoRoot, "scripts", "lib", "live-scenarios.mjs");
  if (!existsSync(modulePath)) {
    throw new Error(`scenario suite module not found at ${modulePath}; merge the live-scenarios branch before using --suite, --scenarios, --list-scenarios, or --with-ui`);
  }
  try {
    return await import(pathToFileURL(modulePath).href);
  } catch (error) {
    if (error?.code === "ERR_MODULE_NOT_FOUND") {
      throw new Error(`scenario suite module failed to load from ${modulePath}: ${errorMessage(error)}`);
    }
    throw error;
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return 0;
  }

  const worktreePath = path.resolve(options.worktree);
  if (!existsSync(worktreePath) || !statSync(worktreePath).isDirectory()) {
    fail(`worktree directory does not exist: ${worktreePath}`);
  }

  if (process.platform === "win32" && !findOpenCodeExeOnWindows()) {
    fail("opencode.exe was not found on PATH; cannot run isolated live verification");
  }

  const scenarioMode = options.listScenarios || options.scenarios.length > 0 || options.suite !== "smoke" || options.withUi;
  let scenarioModule;
  let scenarioNames = [];
  let scenarioRequiresLlm = false;
  if (scenarioMode) {
    try {
      scenarioModule = await loadLiveScenarios();
      if (typeof scenarioModule.resolveScenarioNames !== "function") {
        throw new Error("live-scenarios module does not export resolveScenarioNames");
      }
      if (typeof scenarioModule.requiresLlm !== "function") {
        throw new Error("live-scenarios module does not export requiresLlm");
      }
      if (typeof scenarioModule.runScenario !== "function") {
        throw new Error("live-scenarios module does not export runScenario");
      }
      scenarioNames = scenarioModule.resolveScenarioNames({
        suite: options.suiteExplicit || options.scenarios.length === 0 ? options.suite : undefined,
        scenarios: options.scenarios,
        withUi: options.withUi,
        noLlm: options.noLlm,
      });
      if (!Array.isArray(scenarioNames)) {
        throw new Error("live-scenarios resolveScenarioNames did not return an array");
      }
      scenarioRequiresLlm = Boolean(scenarioModule.requiresLlm(scenarioNames));
    } catch (error) {
      fail(errorMessage(error));
    }
  }

  if (options.listScenarios) {
    const scenarios = scenarioNames.map((id) => ({
      id,
      description: scenarioModule.SCENARIO_DESCRIPTIONS?.[id] ?? "",
    }));
    process.stdout.write(JSON.stringify({ scenarios }, null, 2) + "\n");
    return 0;
  }

  const useLock = scenarioMode ? (!options.noLlm && scenarioRequiresLlm) : !options.noLlm;
  const harness = createIsolatedHarness({
    worktreePath,
    timeoutMs: options.timeoutMs,
    paceMs: options.paceMs,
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
  };
  if (scenarioMode) summary.scenarios = [];

  let failure;
  let sessionID;
  let generation;

  try {
    if (scenarioMode) {
      const chosenModelRef = `${options.model.includes("/") ? options.model : `agy-client/${options.model}`}${options.variant ? `#${options.variant}` : ""}`;
      const crossModelRef = `${options.crossModel}${options.crossVariant ? `#${options.crossVariant}` : ""}`;
      const extraConfig = scenarioModule.buildInitialConfig({
        scenarioNames,
        probeRoot: harness.probeRoot,
        wsDir: harness.wsDir,
        worktreePath,
        fixtureMcpPath: path.join(worktreePath, "scripts", "lib", "fixture-mcp.mjs"),
        chosenModelRef,
        crossModelRef,
      });
      harness.writeConfig(extraConfig);
    } else {
      harness.writeConfig();
    }

    const isolation = harness.verifyIsolation();
    summary.isolation = {
      verified: isolation.verified,
      probeRoot: isolation.probeRoot,
      debugPaths: isolation.debugPaths,
      error: isolation.error,
    };
    if (!isolation.verified) throw new Error(isolation.error ?? "isolation check failed");

    if (scenarioMode && options.crossAuth) {
      harness.installCrossAuth(options.crossAuth);
    }

    const started = await harness.startServer();
    summary.cleanup.serverStarted = true;
    summary.cleanup.serverPid = started.pid ?? null;

    const plugin = await harness.waitForPlugin();
    summary.plugin = {
      loaded: true,
      matched: plugin.matched,
    };

    const disableBridges = !options.keepBridges && !scenarioMode;
    const settingsPatch = {
      authMethod: "oauth-personal",
      ...(disableBridges
        ? {
            codeMode: { enabled: false },
            skills: false,
            worktrees: false,
            mcpForward: { enabled: false },
            quotaBridge: { enabled: false },
          }
        : {}),
    };
    const { output: settingsOutput } = await harness.rpc("updateSettings", settingsPatch);
    const effective = settingsOutput?.effective;
    if (!effective || typeof effective !== "object") {
      throw new Error("AgyRpc.updateSettings response did not include an effective settings snapshot");
    }
    const mismatches = [];
    if (effective.authMethod !== "oauth-personal") mismatches.push(`authMethod=${JSON.stringify(effective.authMethod)}`);
    if (disableBridges) {
      if (effective.codeMode?.enabled !== false) mismatches.push(`codeMode.enabled=${JSON.stringify(effective.codeMode?.enabled)}`);
      if (effective.skills !== false) mismatches.push(`skills=${JSON.stringify(effective.skills)}`);
      if (effective.worktrees !== false) mismatches.push(`worktrees=${JSON.stringify(effective.worktrees)}`);
      if (effective.mcpForward?.enabled !== false) mismatches.push(`mcpForward.enabled=${JSON.stringify(effective.mcpForward?.enabled)}`);
      if (effective.quotaBridge?.enabled !== false) mismatches.push(`quotaBridge.enabled=${JSON.stringify(effective.quotaBridge?.enabled)}`);
    }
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
    const requestedModel = options.model;
    const chosenModel = modelFetch.ids.includes(requestedModel)
      ? requestedModel
      : modelFetch.ids.includes("gemini-4-neon")
        ? "gemini-4-neon"
        : (modelFetch.ids.find((id) => !id.toLowerCase().includes("orchestrator")) ?? modelFetch.ids[0]);
    const chosenModelInfo = Array.isArray(modelFetch.models)
      ? modelFetch.models.find((entry) => entry.id === chosenModel || entry.modelID === chosenModel)
      : undefined;
    const availableVariants = normalizeVariantIds(chosenModelInfo?.variants);
    const variant = options.variant && availableVariants.includes(options.variant) ? options.variant : undefined;
    summary.models = {
      count: modelFetch.ids.length,
      requested: requestedModel,
      chosen: chosenModel,
      variant: variant ?? null,
      available: modelFetch.ids,
      retried: modelFetch.retried,
    };

    if (scenarioMode) {
      const modelInfos = Array.isArray(modelFetch.models) ? modelFetch.models : [];
      const allModels = Array.isArray(modelFetch.allModels) ? modelFetch.allModels : modelInfos;
      const orchestratorInfo = modelInfos.find((entry) => entry?.providerID === "agy-client" && /orchestrator/i.test(entry.id ?? ""));
      const crossCandidates = allModels.filter((entry) =>
        entry && typeof entry === "object" && entry.providerID && entry.providerID !== "agy-client" && entry.id
        && !/embed|embedding|transcrib|tts|speech|whisper|image|audio|video|rerank|moderation/i.test(`${entry.id} ${entry.providerID}`),
      );
      const requestedCrossRaw = typeof options.crossModel === "string" ? options.crossModel.trim() : "";
      let requestedCrossProvider;
      let requestedCrossId;
      if (requestedCrossRaw) {
        const slash = requestedCrossRaw.indexOf("/");
        if (slash > 0) {
          requestedCrossProvider = requestedCrossRaw.slice(0, slash);
          requestedCrossId = requestedCrossRaw.slice(slash + 1);
        } else {
          requestedCrossId = requestedCrossRaw;
        }
      }
      const requestedCrossVariant = typeof options.crossVariant === "string" && options.crossVariant.trim()
        ? options.crossVariant.trim()
        : undefined;
      const cross = (requestedCrossProvider && requestedCrossId
          ? crossCandidates.find((entry) => entry.providerID === requestedCrossProvider && entry.id === requestedCrossId)
          : undefined)
        ?? crossCandidates.find((entry) => entry.providerID === "deepseek" && entry.id === "deepseek-flash")
        ?? crossCandidates.find((entry) => entry.providerID === "opencode-go")
        ?? crossCandidates.find((entry) => /opencode-go/i.test(entry.providerID))
        ?? crossCandidates[0];
      const crossVariants = Array.isArray(cross?.variants) ? cross.variants : [];
      const crossVariant = requestedCrossVariant && crossVariants.includes(requestedCrossVariant)
        ? requestedCrossVariant
        : (["low", "medium", "minimal", "high"].find((candidate) => crossVariants.includes(candidate)) ?? crossVariants[0]);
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
          const rawResult = await scenarioModule.runScenario(name, ctx);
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
    } else if (options.noLlm) {
      generation = { skipped: true, reason: "--no-llm" };
      summary.generation = generation;
    } else {
      generation = { skipped: false, model: chosenModel, prompt: options.prompt };
      summary.generation = generation;
      const modelRef = { providerID: "agy-client", id: chosenModel, ...(variant ? { variant } : {}) };
      sessionID = await harness.createSession({
        title: "[TEST] agy-client live verify",
        model: modelRef,
      });
      generation.sessionID = sessionID;

      await harness.sendPrompt(sessionID, { text: options.prompt });

      const waitRes = await harness.waitForSession(sessionID, options.timeoutMs);
      generation.waitStatus = waitRes.status;

      const messageList = await harness.getMessages(sessionID, 20);
      const assistant = latestMessage(messageList, "assistant");
      const idle = latestMessage(messageList, "idle");
      generation.assistant = assistant
        ? { id: assistant.id ?? null, finish: assistant.finish ?? null, error: assistant.error ? formatSessionError(assistant.error) : null }
        : null;
      generation.idle = idle
        ? { id: idle.id ?? null, outcome: idle.outcome ?? null, error: idle.error ? formatSessionError(idle.error) : null }
        : null;
      if (!assistant) throw new Error(`session ${sessionID} has no assistant message after wait`);
      const assistantError = assistant.error ? formatSessionError(assistant.error) : undefined;
      if (assistantError) throw new Error(`assistant message failed: ${assistantError}`);
      const reply = extractAssistantText(assistant);
      generation.reply = reply;
      if (!reply) throw new Error(`session ${sessionID} produced an empty assistant reply`);
      if (!idle) throw new Error(`session ${sessionID} has no idle message after wait`);
      if (idle.error) throw new Error(`session ${sessionID} idle failed: ${formatSessionError(idle.error)}`);
      if (idle.outcome !== "succeeded") {
        throw new Error(`session ${sessionID} idle outcome was ${JSON.stringify(idle.outcome ?? null)}; expected "succeeded"`);
      }
      generation.ok = true;
    }

    harness.isAlive();
    const statusCall = await harness.rpc("status", sessionID ? { sessionID } : {});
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
      sessionID: sessionID ?? null,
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

    const cleanupOk =
      summary.cleanup.probeRootRemoved === true &&
      summary.cleanup.serverStopped === true &&
      summary.cleanup.sessionDeleted !== false &&
      summary.cleanup.locationEvicted !== false &&
      summary.cleanup.errors.length === 0;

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

  const cleanupOk =
    summary.cleanup.probeRootRemoved === true &&
    summary.cleanup.serverStopped === true &&
    summary.cleanup.sessionDeleted !== false &&
    summary.cleanup.locationEvicted !== false &&
    summary.cleanup.errors.length === 0;
  const exitCode = summary.status === "ok" && cleanupOk ? 0 : 1;
  process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
  return exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const exitCode = await main();
  process.exit(exitCode);
}
