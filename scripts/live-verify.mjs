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
  --cross-model <ref>     Cross-provider model reference for scenario mode (default: opencode-go/muse-ember-1.1)
  --cross-variant <name>  Cross-provider model variant for scenario mode (default: max)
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
    scenarios: [],
    listScenarios: false,
    withUi: false,
    crossModel: "opencode-go/muse-ember-1.1",
    crossVariant: "max",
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

function scenarioId(scenario) {
  if (typeof scenario === "string") return scenario;
  if (!scenario || typeof scenario !== "object") return undefined;
  const id = scenario.id ?? scenario.name ?? scenario.scenario;
  return typeof id === "string" && id ? id : undefined;
}

function scenarioSuites(scenario) {
  if (!scenario || typeof scenario !== "object") return [];
  const suites = [];
  if (typeof scenario.suite === "string" && scenario.suite) suites.push(scenario.suite.toLowerCase());
  if (Array.isArray(scenario.suites)) {
    for (const item of scenario.suites) {
      if (typeof item === "string" && item) suites.push(item.toLowerCase());
    }
  }
  return suites;
}

function scenarioIsUi(scenario) {
  if (!scenario || typeof scenario !== "object") return false;
  if (scenario.requiresUi || scenario.withUi || scenario.ui || scenario.requiresDesktop || scenario.requiresRune) return true;
  if (scenario.kind === "ui" || scenario.category === "ui" || scenario.suite === "ui") return true;
  if (Array.isArray(scenario.tags) && scenario.tags.some((tag) => typeof tag === "string" && tag.toLowerCase() === "ui")) return true;
  return scenarioSuites(scenario).includes("ui");
}

function filterScenarioList(list, options) {
  let out = Array.isArray(list) ? [...list] : [];
  if (options.scenarios.length > 0) {
    const wanted = new Set(options.scenarios);
    out = out.filter((scenario) => wanted.has(scenarioId(scenario)));
  }
  const target = options.suite ?? "smoke";
  if (target !== "all") {
    out = out.filter((scenario) => {
      const suites = scenarioSuites(scenario);
      if (suites.length === 0) return true;
      if (target === "smoke") return suites.includes("smoke") || (options.withUi && scenarioIsUi(scenario) && suites.includes("ui"));
      if (target === "full") return suites.includes("full") || suites.includes("smoke");
      return true;
    });
  }
  if (!options.withUi) out = out.filter((scenario) => !scenarioIsUi(scenario));
  return out;
}

function buildScenarioContext(options, worktreePath) {
  return {
    suite: options.suite,
    scenarioIds: options.scenarios,
    scenarios: options.scenarios,
    withUi: options.withUi,
    model: options.model,
    variant: options.variant,
    crossModel: options.crossModel,
    crossVariant: options.crossVariant,
    crossAuth: options.crossAuth ?? null,
    paceMs: options.paceMs,
    timeoutMs: options.timeoutMs,
    noLlm: options.noLlm,
    keepBridges: options.keepBridges,
    prompt: options.prompt,
    worktree: worktreePath,
    worktreePath,
  };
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

async function resolveScenarioList(mod, options, worktreePath) {
  const context = buildScenarioContext(options, worktreePath);
  const resolverEntries = [
    ["resolveScenarios", mod.resolveScenarios],
    ["selectScenarios", mod.selectScenarios],
    ["getScenarios", mod.getScenarios],
    ["listScenarios", mod.listScenarios],
  ];
  const resolverEntry = resolverEntries.find(([, fn]) => typeof fn === "function");
  let list;
  if (resolverEntry) {
    const [name, resolver] = resolverEntry;
    const result = await resolver({ ...context, options });
    if (Array.isArray(result)) list = result;
    else if (result && Array.isArray(result.scenarios)) list = result.scenarios;
    if (!Array.isArray(list)) throw new Error("live-scenarios module resolver did not return a scenario array");
    return name === "resolveScenarios" || name === "selectScenarios" ? list : filterScenarioList(list, options);
  }
  const rawExport = mod.scenarios ?? mod.SCENARIOS ?? mod.default;
  if (Array.isArray(rawExport)) {
    list = rawExport;
  } else if (typeof rawExport === "function") {
    const result = await rawExport({ ...context, options });
    list = Array.isArray(result) ? result : result?.scenarios;
  }
  if (!Array.isArray(list)) throw new Error("live-scenarios module did not export a scenario list");
  return filterScenarioList(list, options);
}

async function executeScenarios(mod, harness, scenarioList, options, worktreePath, summary, scenarioContext) {
  const context = { ...buildScenarioContext(options, worktreePath), ...scenarioContext, options, summary };
  const suiteRunner = [mod.runScenarios, mod.runScenarioSuite, mod.executeScenarios].find((fn) => typeof fn === "function");
  if (suiteRunner) {
    let result;
    if (suiteRunner.length >= 3) {
      result = await suiteRunner(harness, scenarioList, context);
    } else {
      result = await suiteRunner(harness, { ...context, selectedScenarios: scenarioList });
    }
    if (Array.isArray(result)) return result;
    if (result && Array.isArray(result.scenarios)) return result.scenarios;
    if (result && Array.isArray(result.results)) return result.results;
    if (result === undefined) return [];
    return [result];
  }
  const results = [];
  for (const scenario of scenarioList) {
    const id = scenarioId(scenario);
    const name = typeof scenario === "object" && typeof scenario?.name === "string" ? scenario.name : id;
    const scenarioRun = typeof scenario === "object" && scenario ? scenario.run ?? scenario.execute ?? scenario.test : undefined;
    const fallbackRunner = typeof mod.runScenario === "function" ? mod.runScenario : undefined;
    if (typeof scenarioRun !== "function" && !fallbackRunner) {
      throw new Error(`scenario "${id ?? "unknown"}" has no runnable function and live-scenarios module does not export runScenario/runScenarios`);
    }
    const startedAt = new Date().toISOString();
    try {
      const rawResult =
        typeof scenarioRun === "function"
          ? await scenarioRun.call(scenario, harness, { ...context, scenario })
          : await fallbackRunner.call(mod, harness, scenario, context);
      let normalized;
      if (rawResult && typeof rawResult === "object" && !Array.isArray(rawResult)) {
        normalized = { id: id ?? null, name: name ?? null, ...rawResult };
        if (normalized.id === undefined) normalized.id = id ?? null;
        if (normalized.name === undefined) normalized.name = name ?? null;
      } else {
        normalized = { id: id ?? null, name: name ?? null, result: rawResult === undefined ? null : rawResult };
      }
      if (normalized.status === undefined) {
        normalized.status = normalized.ok === false || normalized.passed === false || rawResult === false ? "failed" : "ok";
      }
      if (normalized.startedAt === undefined) normalized.startedAt = startedAt;
      if (normalized.finishedAt === undefined) normalized.finishedAt = new Date().toISOString();
      results.push(normalized);
    } catch (error) {
      results.push({
        id: id ?? null,
        name: name ?? null,
        status: "failed",
        error: harness.redact(errorMessage(error)),
        startedAt,
        finishedAt: new Date().toISOString(),
      });
    }
  }
  return results;
}

function scenarioFailed(result) {
  if (!result || typeof result !== "object") return false;
  return result.status === "failed" || result.status === "error" || result.ok === false || result.passed === false;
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
  if (scenarioMode) {
    try {
      scenarioModule = await loadLiveScenarios();
    } catch (error) {
      fail(errorMessage(error));
    }
  }

  if (options.listScenarios) {
    let scenarioList;
    try {
      scenarioList = await resolveScenarioList(scenarioModule, options, worktreePath);
    } catch (error) {
      fail(errorMessage(error));
    }
    const listed = scenarioList.map((scenario) => {
      if (typeof scenario === "string") return { id: scenario };
      const entry = { id: scenarioId(scenario) ?? null };
      if (typeof scenario?.name === "string") entry.name = scenario.name;
      if (typeof scenario?.description === "string") entry.description = scenario.description;
      const suites = scenarioSuites(scenario);
      if (suites.length > 0) entry.suites = suites;
      if (scenario?.requiresLlm !== undefined) entry.requiresLlm = Boolean(scenario.requiresLlm);
      if (scenarioIsUi(scenario)) entry.ui = true;
      return entry;
    });
    process.stdout.write(JSON.stringify({ scenarios: listed }, null, 2) + "\n");
    return 0;
  }

  const harness = createIsolatedHarness({
    worktreePath,
    timeoutMs: options.timeoutMs,
    paceMs: options.paceMs,
    useLock: !options.noLlm,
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
    harness.writeConfig();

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

    const settingsPatch = {
      authMethod: "oauth-personal",
      ...(!options.keepBridges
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
    if (!options.keepBridges) {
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
    const availableVariants = Array.isArray(chosenModelInfo?.variants) ? chosenModelInfo.variants : [];
    const variant = options.variant && availableVariants.includes(options.variant) ? options.variant : undefined;
    summary.models = {
      count: modelFetch.ids.length,
      requested: requestedModel,
      chosen: chosenModel,
      available: modelFetch.ids,
      retried: modelFetch.retried,
    };

    if (scenarioMode) {
      let scenarioList;
      try {
        scenarioList = await resolveScenarioList(scenarioModule, options, worktreePath);
      } catch (error) {
        throw new Error(`failed to resolve scenarios: ${errorMessage(error)}`);
      }
      const scenarioContext = {
        model: chosenModel,
        chosenModel,
        requestedModel,
        variant: variant ?? null,
        requestedVariant: options.variant,
        availableModels: modelFetch.ids,
        modelInfos: modelFetch.models,
        settings: summary.settings,
      };
      const results = await executeScenarios(scenarioModule, harness, scenarioList, options, worktreePath, summary, scenarioContext);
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
