import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  detectRpcFailure,
  extractAssistantText,
  formatSessionError,
  latestMessage,
  resolveCrossModel,
  escapeRegExp,
  sleep,
  truncate,
  unwrapRpcOutput,
} from "./isolated-opencode.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEFAULT_TIMEOUT_MS = 60_000;
const FIXTURE_MCP_LOG_FILE_NAME = "fixture-mcp-write.log";
const FIXTURE_MCP_READ_NONCE = "FIXTURE-READ-OK";
const FIXTURE_MCP_FORWARD_SERVER = "fixture-mcp-forward";
const FIXTURE_MCP_FORWARD_NONCE_FILE_NAME = "fixture-mcp-forward-nonce.txt";
const FIXTURE_MCP_WRITE_NONCE = "FIXTURE-WRITE-OK";
const FIXTURE_MCP_OP_NONCE = "FIXTURE-OP-OK";
const BARE_PLUGIN_TOOL_NONCE = "BARE-PLUGIN-TOOL-OK";
const SOLID_RED_PNG_DATA_URI = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC";
const NO_LLM_SCENARIOS = new Set(["bootstrap", "quota-bridge", "rune-ui", "tui-ui"]);
const UI_SCENARIO_NAMES = ["rune-ui", "tui-ui"];
const FULL_SCENARIOS = [
  "bootstrap",
  "quota-bridge",
  "session-core",
  "bridges-core",
  "subagents",
  "permission-guards",
  "cross-provider",
  "orchestrator",
  "mid-turn-and-restart",
  "fresh-handoff-budget",
];

const SUITES = {
  smoke: ["smoke"],
  "no-llm": ["bootstrap", "quota-bridge"],
  full: [...FULL_SCENARIOS],
  all: [...FULL_SCENARIOS, ...UI_SCENARIO_NAMES],
};

export const SCENARIO_DESCRIPTIONS = {
  bootstrap: "Load the plugin, exercise settings RPCs, populate the model catalog into state, probe status RPC, and assert agy command registration.",
  "quota-bridge": "Enable the quota bridge with a temporary token, check quota RPC, verify bearer 200/401 responses on /quota, and clear the token override.",
  smoke: "Run one minimal generation turn on the chosen agy-client model and assert a non-empty reply, succeeded idle state, and status RPC.",
  "session-core": "Drive one persistent session through variant, image attachment, native edit permission, question form, refresh recall, compact, and fork turns.",
  "bridges-core": "Drive Code Mode with fixture MCP tools, a bare namespace-less plugin tool, forwarded MCP reads, explicit manual skill load, and opencode-worktree listing turns.",
  subagents: "Delegate a workspace file read to a read-only agy-client subagent, assert the broker permission, child session, nonce reply, and follow-up turn.",
  "permission-guards": "Verify shell search save patterns, ACP grep/glob permission metadata, and subagent secret-glob permission denial.",
  "cross-provider": "Exercise provider switches, agy-client parent to cross-provider child delegation, and cross-provider parent to agy-client child delegation.",
  orchestrator: "Run one minimal turn on an Antigravity Orchestrator model and assert status RPC succeeds without subagent errors.",
  "mid-turn-and-restart": "Exercise mid-turn steering, restart the isolated server while a question form is pending, then resume the same session after restart.",
  "fresh-handoff-budget": "Seed ~240 KB across three turns, refresh and verify a canary turn, then compact, refresh again, and verify the milestone nonce survives.",
  "rune-ui": "Run the headless Rune GUI verification gate against the isolated server, using visual scoring when gemini-api is available.",
  "tui-ui": "Run the ConPTY TUI verification suite against the isolated server.",
};

class SoftMissError extends Error {
  constructor(message) {
    super(message);
    this.name = "SoftMissError";
    this.code = "SOFT_MISS";
    this.tag = "soft-miss";
  }
}

async function withSoftMissRetry(fn, { maxRetries = 1 } = {}) {
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      if (!isSoftMissError(error) || attempt >= maxRetries) throw error;
      attempt += 1;
    }
  }
}

function isSoftMissError(error) {
  return error instanceof SoftMissError || error?.name === "SoftMissError" || error?.code === "SOFT_MISS" || error?.tag === "soft-miss";
}

function parseNameList(value) {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  return String(value).split(",").map((item) => item.trim()).filter(Boolean);
}

function dedupeNames(names) {
  const seen = new Set();
  const out = [];
  for (const name of names) {
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

export function requiresLlm(scenarioNames) {
  const list = Array.isArray(scenarioNames) ? scenarioNames : parseNameList(scenarioNames);
  return list.some((name) => !NO_LLM_SCENARIOS.has(name));
}

export function resolveScenarioNames({ suite, scenarios } = {}) {
  const names = [];
  const suiteNames = parseNameList(suite);
  for (const entry of suiteNames) {
    if (!Object.prototype.hasOwnProperty.call(SUITES, entry)) {
      throw new Error(`Unknown scenario suite "${entry}" (expected one of: ${Object.keys(SUITES).join(", ")})`);
    }
    names.push(...SUITES[entry]);
  }
  const explicitNames = parseNameList(scenarios);
  for (const name of explicitNames) {
    if (!Object.prototype.hasOwnProperty.call(SCENARIO_DESCRIPTIONS, name)) {
      throw new Error(`Unknown scenario "${name}" (expected one of: ${Object.keys(SCENARIO_DESCRIPTIONS).join(", ")})`);
    }
    names.push(name);
  }
  if (suiteNames.length === 0 && explicitNames.length === 0) {
    names.push("smoke");
  }
  return dedupeNames(names);
}

function normalizeAgyModelRef(ref) {
  const text = String(ref ?? "").trim();
  if (!text) return text;
  return text.includes("/") ? text : `agy-client/${text}`;
}

export function buildInitialConfig({ scenarioNames = [], probeRoot, fixtureMcpPath, pluginPackage, fixtureBarePluginPath, chosenModelRef, crossModelRef } = {}) {
  const names = new Set(Array.isArray(scenarioNames) ? scenarioNames : []);
  const config = {};
  if (names.has("bridges-core")) {
    if (!fixtureMcpPath) throw new Error("buildInitialConfig requires fixtureMcpPath when bridges-core is selected");
    if (!fixtureBarePluginPath) throw new Error("buildInitialConfig requires fixtureBarePluginPath when bridges-core is selected");
    const resolvedFixtureMcpPath = path.resolve(fixtureMcpPath);
    config.plugins = [...(pluginPackage ? [{ package: pluginPackage }] : []), { package: path.resolve(fixtureBarePluginPath).replaceAll("\\", "/") }];
    const logFile = probeRoot ? path.join(probeRoot, FIXTURE_MCP_LOG_FILE_NAME) : undefined;
    const mcpForwardNonce = freshNonce("MCPFWD");
    config.mcp = {
      servers: {
        "fixture-mcp": {
          type: "local",
          command: [process.execPath, resolvedFixtureMcpPath],
          environment: {
            FIXTURE_MCP_READ_NONCE,
            FIXTURE_MCP_WRITE_NONCE,
            FIXTURE_MCP_OP_NONCE,
            ...(logFile ? { FIXTURE_MCP_LOG_FILE: logFile } : {}),
          },
        },
        [FIXTURE_MCP_FORWARD_SERVER]: {
          type: "local",
          command: [process.execPath, resolvedFixtureMcpPath],
          environment: {
            FIXTURE_MCP_READ_NONCE: mcpForwardNonce,
          },
        },
      },
    };
    if (probeRoot) {
      seedSkillFixturesAt(path.join(probeRoot, "config", "opencode"));
      writeFileSync(path.join(probeRoot, FIXTURE_MCP_FORWARD_NONCE_FILE_NAME), `${mcpForwardNonce}\n`, "utf8");
    }
  }
  const wantsAgents = names.has("subagents") || names.has("cross-provider") || names.has("session-core") || names.has("permission-guards");
  if (wantsAgents) {
    const agents = {};
    if (names.has("subagents") || names.has("cross-provider") || names.has("permission-guards")) {
      if (chosenModelRef) {
        agents["probe-agy-reader"] = {
          description: "Read-only agy-client probe subagent for isolated live verification.",
          mode: "subagent",
          model: normalizeAgyModelRef(chosenModelRef),
        };
      } else {
        throw new Error("buildInitialConfig requires chosenModelRef when subagents or cross-provider is selected");
      }
    }
    if (names.has("cross-provider") && crossModelRef) {
      agents["probe-cross-reader"] = {
        description: "Read-only cross-provider probe subagent for isolated live verification.",
        mode: "subagent",
        model: String(crossModelRef).trim(),
      };
    }
    if (names.has("session-core")) {
      agents["probe-primary-alpha"] = {
        description: "Custom primary probe agent for isolated live verification.",
        mode: "primary",
        system: "You are a helpful coding assistant. Only when the user explicitly asks for your primary agent tag, include the exact token PRIMARY-AGENT-LIVE-OK in your reply.",
      };
    }
    if (Object.keys(agents).length > 0) config.agents = agents;
  }
  return config;
}

async function pace(ms = 200) {
  await sleep(ms);
}

async function pollUntil(probe, timeoutMs, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = await probe();
    if (hit !== undefined) return hit;
    await sleep(intervalMs);
  }
  return undefined;
}

function freshNonce(prefix = "N") {
  return `${prefix}-${randomBytes(8).toString("hex")}`;
}

function toError(error) {
  return error instanceof Error ? error : new Error(String(error));
}

function timeoutOf(ctx) {
  const value = ctx?.options?.timeoutMs;
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_TIMEOUT_MS;
}

function locationQuery(harness) {
  const wsPosix = harness.wsDirPosix ?? String(harness.wsDir ?? "").replaceAll("\\", "/");
  return `location[directory]=${encodeURIComponent(wsPosix)}`;
}

function getConfigDir(harness) {
  return harness.configDir ?? path.join(harness.probeRoot, "config", "opencode");
}

function pickArray(value, keys, depth = 0) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object" || depth > 4) return [];
  for (const key of keys) {
    if (Array.isArray(value[key])) return value[key];
  }
  for (const key of ["data", "output", "result", "response"]) {
    const nested = value[key];
    if (nested && typeof nested === "object") {
      const found = pickArray(nested, keys, depth + 1);
      if (found.length > 0) return found;
    }
  }
  return [];
}

async function rpcCall(ctx, method, input) {
  const harness = ctx.harness;
  if (typeof harness.rpc !== "function") throw new Error("harness.rpc is unavailable");
  const raw = await harness.rpc(method, input);
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    if (typeof raw.status === "number" && typeof raw.ok === "boolean") {
      const failure = detectRpcFailure(raw);
      if (failure) throw new Error(`AgyRpc.${method} failed: ${failure}`);
      if (!raw.ok) throw new Error(`AgyRpc.${method} returned HTTP ${raw.status}`);
      return unwrapRpcOutput(raw.data);
    }
    if (typeof raw.ok === "boolean" && ("output" in raw || "data" in raw || "error" in raw)) {
      if (!raw.ok) {
        const detail = typeof raw.error === "string" ? raw.error : raw.error?.message ?? raw.data?.message ?? "";
        throw new Error(`AgyRpc.${method} failed${detail ? `: ${detail}` : ""}`);
      }
      if (Object.prototype.hasOwnProperty.call(raw, "output")) return raw.output;
      if (Object.prototype.hasOwnProperty.call(raw, "data")) return unwrapRpcOutput(raw.data);
    }
    if (Object.prototype.hasOwnProperty.call(raw, "output") && !("effective" in raw) && !("entries" in raw) && !("summary" in raw)) {
      return raw.output;
    }
  }
  return raw;
}

async function settingsSnapshot(ctx, method, input) {
  const snapshot = await rpcCall(ctx, method, input);
  if (!snapshot || typeof snapshot !== "object" || !snapshot.effective || typeof snapshot.effective !== "object") {
    throw new Error(`AgyRpc.${method} did not return an effective settings snapshot`);
  }
  return snapshot;
}

const getSettings = (ctx) => settingsSnapshot(ctx, "getSettings", {});
const updateSettings = (ctx, patch) => settingsSnapshot(ctx, "updateSettings", patch);
const resetSettings = (ctx, input = {}) => settingsSnapshot(ctx, "resetSettings", input);

async function waitForPlugin(ctx) {
  const result = await ctx.harness.waitForPlugin();
  if (result && typeof result === "object" && result.loaded === false) {
    throw new Error(`plugin opencode-agy-client did not load: ${truncate(JSON.stringify(result), 400)}`);
  }
  return result;
}

function extractVariantIds(variants) {
  if (!Array.isArray(variants)) return [];
  return variants
    .map((variant) => (typeof variant === "string" ? variant : [variant?.id, variant?.value, variant?.name].find((value) => typeof value === "string") ?? ""))
    .map((id) => id.trim())
    .filter(Boolean);
}

function splitHash(value) {
  const hash = value.indexOf("#");
  return hash < 0 ? [value, undefined] : [value.slice(0, hash), value.slice(hash + 1)];
}

function normalizeModels(raw) {
  const map = new Map();
  const add = (providerID, rawId, variants = []) => {
    const provider = String(providerID ?? "").trim();
    const id = String(rawId ?? "").trim();
    if (!provider || !id) return;
    const key = `${provider}/${id}`;
    let entry = map.get(key);
    if (!entry) {
      entry = { providerID: provider, id, variants: new Set() };
      map.set(key, entry);
    }
    for (const variant of variants) if (typeof variant === "string" && variant.trim()) entry.variants.add(variant.trim());
  };
  const addEntry = (entry, inheritedProvider) => {
    if (typeof entry === "string") {
      let text = entry.trim();
      if (!text) return;
      let provider = inheritedProvider;
      const slash = text.indexOf("/");
      if (slash >= 0) {
        provider = text.slice(0, slash);
        text = text.slice(slash + 1);
      }
      const [id, variant] = splitHash(text);
      add(provider ?? "agy-client", id, variant ? [variant] : []);
      return;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
    let providerID = entry.providerID ?? entry.providerId ?? inheritedProvider;
    let id = entry.id ?? entry.modelID ?? entry.modelId ?? entry.model?.id;
    if (typeof id !== "string" || !id.trim()) return;
    id = id.trim();
    if (typeof providerID !== "string" || !providerID.trim()) {
      const slash = id.indexOf("/");
      if (slash >= 0) {
        providerID = id.slice(0, slash);
        id = id.slice(slash + 1);
      } else {
        providerID = "agy-client";
      }
    }
    const [baseId, variantFromId] = splitHash(id);
    const variants = extractVariantIds(entry.variants ?? entry.variantIds ?? entry.supportedVariants);
    if (variantFromId) variants.push(variantFromId);
    if (typeof entry.variant === "string" && entry.variant.trim()) variants.push(entry.variant.trim());
    add(providerID, baseId, variants);
  };
  const addChildren = (parent, models) => {
    const pid = parent.providerID ?? parent.id ?? parent.name;
    for (const model of Array.isArray(models) ? models : []) addEntry(model, typeof pid === "string" ? pid : undefined);
  };
  const list = pickArray(raw, ["models", "items", "list", "data"]);
  for (const entry of list) addEntry(entry);
  for (const entry of list) {
    if (entry && typeof entry === "object" && Array.isArray(entry.models)) addChildren(entry, entry.models);
  }
  const providers = [];
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    if (Array.isArray(raw.providers)) providers.push(...raw.providers);
    if (Array.isArray(raw.data?.providers)) providers.push(...raw.data.providers);
  }
  for (const provider of providers) {
    if (!provider || typeof provider !== "object") continue;
    addChildren(provider, provider.models);
  }
  return [...map.values()].map((entry) => ({ providerID: entry.providerID, id: entry.id, variants: [...entry.variants] }));
}

function mergeModels(primary, secondary) {
  return normalizeModels([...primary, ...secondary]);
}

function pickPreferredVariant(variants, preferred) {
  const list = Array.isArray(variants) ? variants : [];
  for (const candidate of preferred) if (list.includes(candidate)) return candidate;
  return list.length > 0 ? list[0] : undefined;
}

function modelRef(providerID, id, variant) {
  return `${providerID}/${id}${variant ? `#${variant}` : ""}`;
}

function modelEntry(providerID, id, variant) {
  return { providerID, id, ...(variant ? { variant } : {}) };
}

async function populateModelState(ctx) {
  const harness = ctx.harness;
  const state = ctx.state;
  const waited = await harness.waitForModels();
  const waitedModels = normalizeModels(waited);
  let apiModels = [];
  try {
    const res = await harness.api("GET", `/api/model?${locationQuery(harness)}`);
    if (res.ok) apiModels = normalizeModels(res.data);
  } catch {
    apiModels = [];
  }
  let models = apiModels.length > 0 ? mergeModels(apiModels, waitedModels) : waitedModels;
  if (models.length === 0) {
    await sleep(5000);
    const res = await harness.api("GET", `/api/model?${locationQuery(harness)}`);
    if (!res.ok) throw new Error(`GET /api/model failed: HTTP ${res.status}${res.text ? `: ${truncate(res.text, 400)}` : ""}`);
    models = mergeModels(normalizeModels(res.data), waitedModels);
  }
  if (models.length === 0) throw new Error("GET /api/model returned 0 models");

  const requestedRaw = typeof ctx.options?.model === "string" ? ctx.options.model.trim() : "";
  let [requestedModel, requestedVariant] = splitHash(requestedRaw);
  if (requestedModel.startsWith("agy-client/")) requestedModel = requestedModel.slice("agy-client/".length);

  const agyModels = models.filter((entry) => entry.providerID === "agy-client" && !/orchestrator/i.test(entry.id));
  const chosen = (requestedModel && agyModels.find((entry) => entry.id === requestedModel))
    ?? agyModels[0];
  if (!chosen) throw new Error("GET /api/model returned 0 non-orchestrator agy-client models");
  const chosenVariant = requestedVariant && chosen.variants.includes(requestedVariant)
    ? requestedVariant
    : pickPreferredVariant(chosen.variants, ["low", "medium", "high", "minimal"]);

  const orchestrator = models.find((entry) => entry.providerID === "agy-client" && /orchestrator/i.test(entry.id));
  const { cross, crossVariant } = resolveCrossModel(models, {
    crossModel: ctx.options?.crossModel,
    crossVariant: ctx.options?.crossVariant,
  });

  state.chosenModel = chosen.id;
  state.chosenVariant = chosenVariant ?? null;
  state.chosenModelRef = modelRef("agy-client", chosen.id, chosenVariant);
  state.orchestratorModel = orchestrator ? orchestrator.id : null;
  state.crossModel = cross ? { providerID: cross.providerID, id: cross.id, variant: crossVariant ?? null } : null;
  state.crossModelRef = cross ? modelRef(cross.providerID, cross.id, crossVariant) : null;
  state.hasCrossModel = Boolean(cross);
  state.catalog = {
    count: models.length,
    agyClientIds: agyModels.map((entry) => entry.id),
    providers: [...new Set(models.map((entry) => entry.providerID))],
  };
  return state;
}

async function ensureModelState(ctx) {
  if (!ctx.state.chosenModel || ctx.state.hasCrossModel === undefined) {
    await populateModelState(ctx);
  }
  return ctx.state;
}

function chosenModelObject(ctx) {
  const state = ctx.state;
  return modelEntry("agy-client", state.chosenModel, typeof state.chosenVariant === "string" && state.chosenVariant.trim() ? state.chosenVariant.trim() : undefined);
}

function extractSessionId(result) {
  if (typeof result === "string" && result.trim()) return result.trim();
  if (!result || typeof result !== "object") return undefined;
  for (const key of ["id", "sessionID", "sessionId"]) {
    if (typeof result[key] === "string" && result[key].trim()) return result[key].trim();
  }
  if (result.session && typeof result.session === "object") {
    const nested = extractSessionId(result.session);
    if (nested) return nested;
  }
  if (result.data !== undefined) {
    const nested = extractSessionId(result.data);
    if (nested) return nested;
  }
  return undefined;
}

async function createSession(ctx, options) {
  const args = { title: options.title, model: options.model };
  if (options.parentID) args.parentID = options.parentID;
  if (options.agent) args.agent = options.agent;
  if (options.permissions !== undefined) args.permissions = options.permissions;
  const res = await ctx.harness.createSession(args);
  const id = extractSessionId(res);
  if (!id) throw new Error(`harness.createSession returned no session id: ${truncate(JSON.stringify(res), 300)}`);
  return { id, raw: res };
}

async function deleteSessionSafe(harness, sessionID) {
  if (!sessionID) return;
  try {
    await harness.deleteSession(sessionID);
  } catch {
  }
}

async function withSession(ctx, options, fn) {
  const created = await createSession(ctx, options);
  try {
    return await fn(created.id);
  } finally {
    await deleteSessionSafe(ctx.harness, created.id);
  }
}

function extractMessageArray(raw) {
  if (Array.isArray(raw)) return raw;
  if (!raw || typeof raw !== "object") return [];
  const list = pickArray(raw, ["messages", "data", "items"]);
  if (list.length > 0) return list;
  const pseudo = [];
  if (raw.assistant) pseudo.push(raw.assistant);
  if (raw.idle) pseudo.push(typeof raw.idle === "string" ? { type: "idle", outcome: raw.idle } : raw.idle);
  if (pseudo.length === 0 && typeof raw.reply === "string") pseudo.push({ type: "assistant", content: raw.reply, text: raw.reply });
  return pseudo;
}

function normalizeIdle(idle, raw) {
  if (typeof idle === "string") return { outcome: idle };
  if (idle && typeof idle === "object") return idle;
  const outcome = raw && typeof raw === "object" ? raw.idleOutcome ?? raw.outcome : undefined;
  return outcome !== undefined ? { outcome } : undefined;
}

function normalizeTurnResult(result, extraMessages = []) {
  if (typeof result === "string") {
    return { raw: result, messages: [], assistant: { type: "assistant", content: result }, idle: undefined, reply: result.trim() };
  }
  const raw = result && typeof result === "object" ? result : {};
  const fromMessages = extraMessages.length > 0 ? extraMessages : extractMessageArray(raw);
  const rawMessages = Array.isArray(raw.messages) ? raw.messages : fromMessages;
  const messages = rawMessages.length > 0 ? rawMessages : fromMessages;
  const assistant = raw.assistant ?? latestMessage(messages, "assistant");
  const idle = normalizeIdle(raw.idle ?? latestMessage(messages, "idle"), raw);
  let reply = typeof raw.reply === "string" ? raw.reply.trim() : "";
  if (!reply) reply = extractAssistantText(assistant);
  const isHttpEnvelope = raw.status !== undefined
    || raw.ok !== undefined
    || raw.headers !== undefined
    || Array.isArray(raw.messages);
  if (!reply && !isHttpEnvelope && typeof raw.text === "string") reply = raw.text.trim();
  return { raw, messages, assistant, idle, reply };
}

function assertTurnSucceeded(turn, label) {
  const assistantError = turn.assistant && typeof turn.assistant === "object" && turn.assistant.error
    ? formatSessionError(turn.assistant.error)
    : undefined;
  if (assistantError) throw new Error(`${label}: assistant message failed: ${assistantError}`);
  if (!turn.reply) throw new Error(`${label}: produced an empty assistant reply`);
  if (!turn.idle) throw new Error(`${label}: missing idle message`);
  const idleError = turn.idle.error ? formatSessionError(turn.idle.error) : undefined;
  if (idleError) throw new Error(`${label}: idle failed: ${idleError}`);
  if (turn.idle.outcome !== "succeeded") {
    throw new Error(`${label}: idle outcome was ${JSON.stringify(turn.idle.outcome ?? null)}; expected "succeeded"`);
  }
  return turn;
}

async function runTurnAsserted(ctx, sessionID, prompt, options, label) {
  const payload = typeof prompt === "string"
    ? { text: prompt, ...(options ?? {}) }
    : { ...prompt, ...(options ?? {}) };
  const raw = await ctx.harness.runTurn(sessionID, payload, {
    timeoutMs: ctx.options?.timeoutMs,
    paceMs: ctx.options?.paceMs,
  });
  const turn = normalizeTurnResult(raw);
  return assertTurnSucceeded(turn, label);
}

async function runTurnExpecting(ctx, sessionID, prompt, options, label, { check, soft = false } = {}) {
  const turn = await runTurnAsserted(ctx, sessionID, prompt, options, label);
  const message = check?.(turn);
  if (message) throw soft ? new SoftMissError(message) : new Error(message);
  return turn;
}

async function sendPrompt(ctx, sessionID, text, options) {
  const payload = typeof text === "string"
    ? { text, ...(options ?? {}) }
    : { ...text, ...(options ?? {}) };
  return await ctx.harness.sendPrompt(sessionID, payload);
}

async function sendCommand(ctx, sessionID, command, args = "") {
  return await ctx.harness.sendCommand(sessionID, command, args);
}

async function waitForSessionResult(ctx, sessionID) {
  const waitRes = await ctx.harness.waitForSession(sessionID, timeoutOf(ctx));
  const messages = await getMessages(ctx, sessionID);
  return normalizeTurnResult({ ...waitRes, messages }, messages);
}

async function waitForCommandSettled(ctx, sessionID, timeoutMs = 10_000) {
  const settleTimeout = Math.min(timeoutOf(ctx), timeoutMs);
  try {
    await ctx.harness.waitForSession(sessionID, settleTimeout);
  } catch {
    await pollUntil(async () => {
      const messages = await getMessages(ctx, sessionID).catch(() => []);
      return normalizeIdle(latestMessage(messages, "idle"), undefined)?.outcome ? true : undefined;
    }, Math.min(settleTimeout, 2000), 150);
  }
  await sleep(150);
}

async function getMessages(ctx, sessionID) {
  const raw = await ctx.harness.getMessages(sessionID);
  return extractMessageArray(raw);
}

async function listFormsFor(ctx, sessionID) {
  const raw = await ctx.harness.listForms(sessionID);
  return pickArray(raw, ["forms", "requests", "items", "data"]).map((entry) => entry?.form ?? entry);
}

function permissionInfo(permission) {
  const raw = permission && typeof permission === "object" ? permission : {};
  const actionValue = raw.action ?? raw.permission ?? raw.kind ?? raw.type ?? raw.tool ?? "";
  const action = typeof actionValue === "string" ? actionValue : String(actionValue ?? "");
  const metadata = raw.metadata && typeof raw.metadata === "object" && !Array.isArray(raw.metadata) ? raw.metadata : {};
  const resourceValue = raw.resources ?? raw.patterns ?? raw.resource ?? raw.pattern;
  const resources = Array.isArray(resourceValue) ? resourceValue : resourceValue !== undefined ? [resourceValue] : [];
  return {
    id: raw.id ?? raw.requestID ?? raw.permissionID ?? null,
    sessionID: raw.sessionID ?? raw.sessionId ?? null,
    action,
    resources,
    metadata,
    tool: typeof metadata.tool === "string" ? metadata.tool : typeof raw.tool === "string" ? raw.tool : "",
    server: typeof metadata.server === "string" ? metadata.server : "",
    agent: typeof metadata.agent === "string" ? metadata.agent : "",
    model: typeof metadata.model === "string" ? metadata.model : "",
    raw,
  };
}

function formId(form) {
  return form?.id ?? form?.formID ?? form?.requestID ?? null;
}

function isAgyQuestionForm(form) {
  const metadata = form?.metadata && typeof form.metadata === "object" ? form.metadata : {};
  return metadata.kind === "question" && metadata.source === "agy-client";
}

function isFixtureWritePermission(info) {
  const flat = `${info.action} ${info.tool} ${info.server}`.toLowerCase();
  return flat.includes("fixture_write") || (flat.includes("fixture-mcp") && flat.includes("write"));
}

function isFixtureUnannotatedOpPermission(info) {
  return info.action === "fixture-mcp_fixture_unannotated_op"
    || `${info.action} ${info.tool} ${info.server}`.toLowerCase().includes("fixture_unannotated_op");
}

function assertNoSaveOnPermission(info, label) {
  if (info.raw && typeof info.raw === "object" && Object.prototype.hasOwnProperty.call(info.raw, "save") && info.raw.save !== undefined) {
    throw new Error(`${label}: ${info.action} permission unexpectedly exposed save=${JSON.stringify(info.raw.save)}`);
  }
}

function isFixtureReadPermission(info) {
  const flat = `${info.action} ${info.tool} ${info.server}`.toLowerCase();
  return flat.includes("fixture_read") || (flat.includes("fixture-mcp") && flat.includes("read"));
}

const INTERACTION_HANDLERS = [
  {
    kind: "permission", askKey: "onPermission", fallback: "once",
    list: async (ctx, sid) => pickArray(await ctx.harness.listPermissions(sid), ["permissions", "requests", "items", "data"]),
    listName: "listPermissions", replyName: "replyPermission",
    idOf: (permission) => permission?.id ?? permission?.requestID ?? permission?.permissionID ?? null,
    toValue: (decision) => (typeof decision === "string" ? decision : decision?.decision ?? "once"),
    record: (observed, item, value, id, sid) => { observed.permissions.push(item); observed.replies.push({ kind: "permission", id, decision: value, sessionID: sid }); },
  },
  {
    kind: "form", askKey: "onForm", fallback: null,
    list: listFormsFor,
    listName: "listForms", replyName: "replyForm",
    idOf: formId,
    record: (observed, item, value, id, sid) => { observed.forms.push({ form: item, answer: value, sessionID: sid }); observed.replies.push({ kind: "form", id, sessionID: sid }); },
  },
];

async function pollHandler(ctx, sid, handler, ask, replied, observed) {
  let items = [];
  try {
    items = await handler.list(ctx, sid);
  } catch (error) {
    observed.errors.push(new Error(`${handler.listName}(${sid}) failed: ${toError(error).message}`));
  }
  for (const item of items) {
    const id = handler.idOf(item);
    if (!id || replied.has(id)) continue;
    let decision;
    try {
      decision = await ask(item, sid);
    } catch (error) {
      observed.errors.push(toError(error));
      decision = handler.fallback;
    }
    if (!decision) continue;
    const value = handler.toValue ? handler.toValue(decision) : decision;
    replied.add(id);
    try {
      await ctx.harness[handler.replyName](sid, id, value);
      handler.record(observed, item, value, id, sid);
    } catch (error) {
      observed.errors.push(new Error(`${handler.replyName}(${id}) failed: ${toError(error).message}`));
    }
  }
}

function startInteractionWatcher(ctx, options) {
  const { sessionID, extraSessionIds, pollMs = 120 } = options;
  let stopped = false;
  const observed = { permissions: [], forms: [], replies: [], errors: [] };
  const replied = { permission: new Set(), form: new Set() };

  async function tick() {
    let ids = [sessionID];
    if (typeof extraSessionIds === "function") {
      try {
        const extra = await extraSessionIds();
        if (Array.isArray(extra)) ids.push(...extra);
      } catch {
      }
    }
    ids = [...new Set(ids.filter(Boolean))];
    for (const sid of ids) {
      for (const handler of INTERACTION_HANDLERS) {
        const ask = options[handler.askKey];
        if (typeof ask !== "function") continue;
        await pollHandler(ctx, sid, handler, ask, replied[handler.kind], observed);
      }
    }
  }

  const loopPromise = (async () => {
    while (!stopped) {
      try {
        await tick();
      } catch (error) {
        observed.errors.push(toError(error));
      }
      if (stopped) break;
      await sleep(pollMs);
    }
  })();

  return {
    observed,
    async stop() {
      stopped = true;
      await loopPromise;
    },
    throwIfErrors() {
      if (observed.errors.length > 0) throw toError(observed.errors[0]);
    },
  };
}

function withWatcher(ctx, sessionID, options, body) {
  return withSoftMissRetry(async () => {
    const watcher = startInteractionWatcher(ctx, { sessionID, ...options });
    const settle = async () => { await watcher.stop(); watcher.throwIfErrors(); };
    try {
      return await body({ watcher, settle });
    } finally {
      await watcher.stop();
    }
  });
}

async function withWatchedTurn(ctx, sessionID, watcherOptions, prompt, turnOptions, label, check) {
  return await withWatcher(ctx, sessionID, watcherOptions, async ({ watcher, settle }) => {
    const turn = await runTurnAsserted(ctx, sessionID, prompt, turnOptions, label);
    await settle();
    const infos = watcher.observed.permissions.map(permissionInfo);
    return await check({ turn, watcher, infos });
  });
}

const allowOnce = (test = () => true) => (permission) => (test(permissionInfo(permission)) ? "once" : null);

async function listSessionsFor(ctx, options) {
  const raw = await ctx.harness.listSessions(options);
  return pickArray(raw, ["sessions", "items", "data"]);
}

function sessionEntryId(entry) {
  if (typeof entry === "string") return entry;
  return entry?.id ?? entry?.sessionID ?? entry?.sessionId ?? null;
}

function sessionParentId(entry) {
  if (!entry || typeof entry !== "object") return undefined;
  return entry.parentID ?? entry.parentId ?? entry.parent_id;
}

async function getChildSessions(ctx, parentID) {
  const list = await listSessionsFor(ctx, { parentID });
  const withParentField = list.filter((entry) => entry && typeof entry === "object" && sessionParentId(entry) !== undefined);
  if (withParentField.length > 0) {
    return list.filter((entry) => String(sessionParentId(entry) ?? "") === parentID);
  }
  return list.filter((entry) => {
    const id = sessionEntryId(entry);
    return Boolean(id) && id !== parentID;
  });
}

function childSessionPoller(ctx, sessionID, onChildren) {
  const cache = { at: 0, ids: [] };
  return async () => {
    if (Date.now() - cache.at > 400) {
      const children = await getChildSessions(ctx, sessionID).catch(() => []);
      if (typeof onChildren === "function") onChildren(children);
      cache.ids = children.map(sessionEntryId).filter(Boolean);
      cache.at = Date.now();
    }
    return cache.ids;
  };
}

async function waitForChildSessions(ctx, parentID, timeoutMs) {
  return (await pollUntil(async () => {
    const children = await getChildSessions(ctx, parentID);
    return children.length > 0 ? children : undefined;
  }, timeoutMs, 200)) ?? [];
}

function messageTexts(raw) {
  const texts = [];
  const addMessage = (message) => {
    if (!message) return;
    if (typeof message === "string") {
      texts.push(message);
      return;
    }
    if (typeof message !== "object") return;
    const role = message.role ?? message.type;
    if (role && !["assistant", "text", "message"].includes(role)) return;
    const text = extractAssistantText(message);
    if (text) texts.push(text);
    if (typeof message.text === "string" && message.text.trim()) texts.push(message.text.trim());
  };
  if (Array.isArray(raw)) {
    for (const message of raw) addMessage(message);
    return texts;
  }
  if (!raw || typeof raw !== "object") return texts;
  if (typeof raw.reply === "string" && raw.reply.trim()) texts.push(raw.reply.trim());
  const list = pickArray(raw, ["messages", "data", "items"]);
  if (list.length > 0) {
    for (const message of list) addMessage(message);
  } else {
    if (raw.assistant) addMessage(raw.assistant);
    if (typeof raw.text === "string" && raw.text.trim()) texts.push(raw.text.trim());
  }
  return texts;
}

async function waitForAssistantTextContaining(ctx, sessionID, needle, timeoutMs) {
  return await pollUntil(async () => {
    const text = messageTexts(await ctx.harness.getMessages(sessionID)).join("\n");
    return text.includes(needle) ? text : undefined;
  }, timeoutMs, 300);
}

async function waitForMcpServer(ctx, serverName, timeoutMs) {
  let lastEntry;
  const entry = await pollUntil(async () => {
    const snapshot = await getSettings(ctx);
    const servers = Array.isArray(snapshot.availableMcpServers) ? snapshot.availableMcpServers : [];
    lastEntry = servers.find((entry) => entry?.name === serverName);
    if (lastEntry?.status === "connected") return lastEntry;
    if (lastEntry?.status === "failed") {
      throw new Error(`MCP server "${serverName}" failed to connect in the isolated server`);
    }
    return undefined;
  }, timeoutMs, 250);
  if (entry) return entry;
  throw new Error(`MCP server "${serverName}" did not become connected (last status: ${JSON.stringify(lastEntry?.status ?? null)})`);
}

const SKILL_FIXTURES = [
  { key: "autoNonce", name: "probe-auto", prefix: "SKILLAUTO", description: "Isolated fixture skill probe-auto." },
  { key: "manualNonce", name: "probe-manual", prefix: "SKILLMANUAL", description: "Isolated fixture manual skill probe-manual.", extra: "autoinvoke: false\ndisable-model-invocation: true\n" },
];

function readSkillFixtureNonce(file) {
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, "utf8");
  const match = /verification nonce is ([^\s.]+)/.exec(text);
  return match ? match[1] : undefined;
}

function seedSkillFixturesAt(configDir, { reuseExisting = false } = {}) {
  const nonces = {};
  for (const spec of SKILL_FIXTURES) {
    const file = path.join(configDir, "skills", spec.name, "SKILL.md");
    let nonce = reuseExisting ? readSkillFixtureNonce(file) : undefined;
    if (!nonce) {
      nonce = freshNonce(spec.prefix);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `---\nname: ${spec.name}\ndescription: ${spec.description}\n${spec.extra ?? ""}---\n\nThe ${spec.name} verification nonce is ${nonce}.\n`, "utf8");
    }
    nonces[spec.key] = nonce;
  }
  return nonces;
}

function runGit(wsDir, args) {
  const res = spawnSync("git", args, {
    cwd: wsDir,
    encoding: "utf8",
    windowsHide: true,
    shell: false,
    timeout: 30_000,
  });
  if (res.error) throw new Error(`git ${args.join(" ")} failed to run: ${res.error.message}`);
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} exited with code ${res.status}: ${truncate(res.stderr || res.stdout || "", 400)}`);
  }
  return res;
}

function ensureGitRepo(wsDir) {
  runGit(wsDir, ["init"]);
  runGit(wsDir, ["config", "user.name", "Isolated Probe"]);
  runGit(wsDir, ["config", "user.email", "isolated-probe@example.test"]);
  runGit(wsDir, ["add", "-A"]);
  runGit(wsDir, ["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Initial fixture commit"]);
}

async function resolveAgentName(ctx, preferred, fallback) {
  const harness = ctx.harness;
  let names = [];
  try {
    const res = await harness.api("GET", `/api/agent?${locationQuery(harness)}`);
    if (res.ok) {
      names = pickArray(res.data, ["agents", "data", "items"])
        .map((entry) => (typeof entry === "string" ? entry : entry?.id ?? entry?.name))
        .filter((value) => typeof value === "string" && value.trim());
    }
  } catch {
    names = [];
  }
  if (names.length > 0) {
    if (names.includes(preferred)) return preferred;
    if (fallback && names.includes(fallback)) return fallback;
    return preferred;
  }
  try {
    const configPath = path.join(getConfigDir(harness), "opencode.jsonc");
    if (existsSync(configPath)) {
      const text = readFileSync(configPath, "utf8");
      if (text.includes(`"${preferred}"`) || text.includes(`${preferred}:`)) return preferred;
    }
  } catch {
  }
  return fallback ?? preferred;
}

async function switchModel(ctx, sessionID, modelRefValue) {
  if (typeof ctx.harness.switchModel !== "function") throw new Error("harness.switchModel is unavailable");
  return await ctx.harness.switchModel(sessionID, modelRefValue);
}

async function runDelegatedTask(ctx, options) {
  const { sessionID, prompt, nonce, label, onPermission, onChildren, isRequiredPermission, requireChild = true, promptOptions } = options;
  return await withSoftMissRetry(async () => {
    const extraSessionIds = childSessionPoller(ctx, sessionID, onChildren);
    const watcher = startInteractionWatcher(ctx, { sessionID, extraSessionIds, onPermission });
    try {
      const turn = await runTurnAsserted(ctx, sessionID, prompt, promptOptions ?? {}, label);
      let replyWithNonce = turn.reply.includes(nonce) ? turn.reply : "";
      const children = await waitForChildSessions(ctx, sessionID, 5000);
      if (typeof onChildren === "function") onChildren(children);
      if (!replyWithNonce) {
        const found = await waitForAssistantTextContaining(ctx, sessionID, nonce, Math.min(timeoutOf(ctx), 45_000));
        if (found) replyWithNonce = found;
      }
      await watcher.stop();
      watcher.throwIfErrors();
      const infos = watcher.observed.permissions.map(permissionInfo);
      const permissionSeen = isRequiredPermission ? infos.some(isRequiredPermission) : true;
      if (isRequiredPermission && !permissionSeen) {
        if (!replyWithNonce && children.length === 0) throw new SoftMissError(`${label}: model finished without delegating a subagent`);
        throw new Error(`${label}: expected subagent permission was not observed`);
      }
      if (requireChild && children.length === 0) {
        throw new Error(`${label}: no child session with parentID ${sessionID} was observed`);
      }
      if (!replyWithNonce) throw new Error(`${label}: assistant output did not contain the delegated nonce`);
      return { turn, infos, children, reply: replyWithNonce };
    } finally {
      await watcher.stop();
    }
  });
}

const isAgySubagentPermission = (info) => info.action === "opencode_agy_client.subagent" || info.action.includes("opencode_agy_client.subagent");

const allowAgySubagentOrRead = (permission) => { const info = permissionInfo(permission); return isAgySubagentPermission(info) || info.action.includes("read") ? "once" : null; };

async function withDelegatedTaskSession(ctx, sessionOptions, options, onResult) {
  return await withSession(ctx, sessionOptions, async (sessionID) => {
    const trackedChildren = new Map();
    const trackChildren = (children) => {
      if (!Array.isArray(children)) return;
      for (const child of children) {
        const id = sessionEntryId(child);
        if (id) trackedChildren.set(id, child);
      }
    };
    try {
      const result = await runDelegatedTask(ctx, { sessionID, ...options, onChildren: trackChildren });
      trackChildren(result?.children);
      return await onResult(result, sessionID);
    } finally {
      const existingChildren = await getChildSessions(ctx, sessionID).catch(() => []);
      trackChildren(existingChildren);
      for (const id of trackedChildren.keys()) await deleteSessionSafe(ctx.harness, id);
    }
  });
}

function isExplicit(ctx, name) {
  const explicit = ctx.explicitScenarios;
  if (explicit instanceof Set) return explicit.has(name);
  if (Array.isArray(explicit)) return explicit.includes(name);
  return false;
}

const VALID_COOLDOWN_BUCKETS = new Set(["global", "claude-gpt", "gemini", "other"]);

function assertStatusCooldowns(status, label) {
  if (!Array.isArray(status?.cooldowns)) {
    throw new Error(`${label}: AgyRpc.status cooldowns must be an array`);
  }
  for (let i = 0; i < status.cooldowns.length; i += 1) {
    const entry = status.cooldowns[i];
    if (!entry || typeof entry !== "object") {
      throw new Error(`${label}: AgyRpc.status cooldowns[${i}] must be an object`);
    }
    if (!VALID_COOLDOWN_BUCKETS.has(entry.bucket)) {
      throw new Error(`${label}: AgyRpc.status cooldowns[${i}].bucket=${JSON.stringify(entry.bucket)} is invalid`);
    }
    if (typeof entry.remainingSec !== "number" || !Number.isFinite(entry.remainingSec)) {
      throw new Error(`${label}: AgyRpc.status cooldowns[${i}].remainingSec=${JSON.stringify(entry.remainingSec)} is not finite`);
    }
    if (typeof entry.untilMs !== "number" || !Number.isFinite(entry.untilMs)) {
      throw new Error(`${label}: AgyRpc.status cooldowns[${i}].untilMs=${JSON.stringify(entry.untilMs)} is not finite`);
    }
    if (typeof entry.reason !== "string") {
      throw new Error(`${label}: AgyRpc.status cooldowns[${i}].reason is not a string`);
    }
  }
}

async function scenarioBootstrap(ctx) {
  const harness = ctx.harness;
  const plugin = await waitForPlugin(ctx);
  const before = await getSettings(ctx);
  if (!before.effective) throw new Error("bootstrap: getSettings returned no effective settings");
  const updated = await updateSettings(ctx, {
    authMethod: "oauth-personal",
    codeMode: { enabled: true },
    skills: true,
    worktrees: true,
    mcpForward: { enabled: true },
    quotaBridge: { enabled: true },
  });
  if (updated.effective.authMethod !== "oauth-personal") {
    throw new Error(`bootstrap: updateSettings effective.authMethod=${JSON.stringify(updated.effective.authMethod)}`);
  }
  if (updated.effective.codeMode?.enabled !== true || updated.effective.skills !== true || updated.effective.worktrees !== true || updated.effective.mcpForward?.enabled !== true) {
    throw new Error("bootstrap: updateSettings did not keep bridge settings enabled");
  }
  await resetSettings(ctx, {});
  const reapplied = await updateSettings(ctx, { authMethod: "oauth-personal" });
  if (reapplied.effective.authMethod !== "oauth-personal") {
    throw new Error(`bootstrap: re-applied authMethod=${JSON.stringify(reapplied.effective.authMethod)}`);
  }
  await populateModelState(ctx);
  const status = await rpcCall(ctx, "status", { verbose: true });
  if (!status || typeof status !== "object" || typeof status.summary !== "string" || !status.summary.trim()) {
    throw new Error("bootstrap: AgyRpc.status({ verbose: true }) returned no summary");
  }
  assertStatusCooldowns(status, "bootstrap");
  const commandRes = await harness.api("GET", `/api/command?${locationQuery(harness)}`);
  if (!commandRes.ok) {
    throw new Error(`bootstrap: GET /api/command failed: HTTP ${commandRes.status}${commandRes.text ? `: ${truncate(commandRes.text, 300)}` : ""}`);
  }
  const commands = pickArray(commandRes.data, ["commands", "items", "data"]);
  const commandNames = new Set(commands.map((entry) => (typeof entry === "string" ? entry : entry?.name ?? entry?.id ?? entry?.command)).filter((value) => typeof value === "string"));
  for (const required of ["agy-status", "agy-quota", "agy-refresh"]) {
    if (!commandNames.has(required)) throw new Error(`bootstrap: command "${required}" is not registered by GET /api/command`);
  }
  for (const forbidden of ["agy-goal", "plan", "grill-me", "browser", "schedule", "teamwork", "learn", "boost", "swarm"]) {
    if (commandNames.has(forbidden)) throw new Error(`bootstrap: unexpected forwarded command "${forbidden}" is still registered by GET /api/command`);
  }
  return {
    status: "ok",
    pluginLoaded: true,
    chosenModel: ctx.state.chosenModel,
    chosenVariant: ctx.state.chosenVariant ?? null,
    chosenModelRef: ctx.state.chosenModelRef,
    orchestratorModel: ctx.state.orchestratorModel ?? null,
    hasCrossModel: ctx.state.hasCrossModel,
    commands: ["agy-status", "agy-quota", "agy-refresh"],
    plugin: plugin ?? null,
  };
}

async function scenarioQuotaBridge(ctx) {
  const harness = ctx.harness;
  const token = randomBytes(16).toString("hex");
  try {
    if (typeof harness.addRedactedSecret === "function") harness.addRedactedSecret(token);
  } catch {
  }
  let primaryError;
  try {
    const updated = await updateSettings(ctx, { quotaBridge: { enabled: true, token } });
    if (updated.effective.quotaBridge?.enabled !== true) {
      throw new Error("quota-bridge: quotaBridge did not become enabled");
    }
    let lastStatusText = "";
    const url = await pollUntil(async () => {
      const status = await rpcCall(ctx, "status", { verbose: true });
      lastStatusText = [status?.summary, status?.markdown].filter((value) => typeof value === "string").join("\n");
      return lastStatusText.match(/http:\/\/127\.0\.0\.1:\d+\/quota\b/)?.[0];
    }, Math.min(timeoutOf(ctx), 15_000), 300);
    if (!url) throw new Error(`quota-bridge: AgyRpc.status did not report a bound /quota URL: ${truncate(lastStatusText, 400)}`);
    const quota = await rpcCall(ctx, "quota", {});
    if (!quota || typeof quota !== "object" || !Array.isArray(quota.entries)) {
      throw new Error("quota-bridge: AgyRpc.quota did not return an entries array");
    }
    const validRes = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    });
    const validText = await validRes.text();
    if (validRes.status !== 200) {
      throw new Error(`quota-bridge: valid-token /quota request returned HTTP ${validRes.status}`);
    }
    let validData;
    try {
      validData = JSON.parse(validText);
    } catch (error) {
      throw new Error(`quota-bridge: valid-token /quota response was not JSON: ${toError(error).message}`);
    }
    if (validData?.version !== "quota-v1") {
      throw new Error(`quota-bridge: /quota version was ${JSON.stringify(validData?.version ?? null)}; expected "quota-v1"`);
    }
    if (!Array.isArray(validData.entries)) {
      throw new Error("quota-bridge: /quota response did not include an entries array");
    }
    const invalidToken = randomBytes(16).toString("hex");
    const invalidRes = await fetch(url, {
      headers: { Authorization: `Bearer ${invalidToken}` },
      signal: AbortSignal.timeout(15_000),
    });
    await invalidRes.text().catch(() => "");
    if (invalidRes.status !== 401) {
      throw new Error(`quota-bridge: invalid-token /quota request returned HTTP ${invalidRes.status}; expected 401`);
    }
    return {
      status: "ok",
      quotaUrl: url,
      entries: validData.entries.length,
      rpcEntries: quota.entries.length,
      validStatus: validRes.status,
      invalidStatus: invalidRes.status,
    };
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      const cleared = await updateSettings(ctx, { quotaBridge: { token: null } });
      if (cleared.effective.quotaBridge?.enabled !== true) {
        throw new Error("quota-bridge: quotaBridge became disabled while clearing the token");
      }
    } catch (error) {
      if (!primaryError) throw error;
    }
  }
}

async function scenarioSmoke(ctx) {
  await ensureModelState(ctx);
  const prompt = typeof ctx.options?.prompt === "string" && ctx.options.prompt.trim()
    ? ctx.options.prompt.trim()
    : "Reply with exactly: OK";
  const model = chosenModelObject(ctx);
  return await withSession(ctx, { title: "[TEST] smoke", model }, async (sessionID) => {
    const turn = await runTurnAsserted(ctx, sessionID, prompt, {}, "smoke turn");
    const status = await rpcCall(ctx, "status", { sessionID });
    if (!status || typeof status !== "object") throw new Error("smoke: AgyRpc.status returned no output");
    assertStatusCooldowns(status, "smoke");
    return {
      status: "ok",
      sessionID,
      reply: turn.reply,
      idleOutcome: turn.idle?.outcome ?? null,
      statusSummary: typeof status.summary === "string" ? truncate(status.summary, 200) : null,
    };
  });
}

async function scenarioSessionCore(ctx) {
  await ensureModelState(ctx);
  const harness = ctx.harness;
  const state = ctx.state;
  const variant = typeof state.chosenVariant === "string" && state.chosenVariant.trim() ? state.chosenVariant.trim() : "low";
  const model = modelEntry("agy-client", state.chosenModel, variant);
  let forkSessionID;
  const permissions = [
    { action: "edit", resource: "*", effect: "ask" },
    { action: "shell", resource: "*", effect: "ask" },
  ];
  return await withSession(ctx, { title: "[TEST] session-core", model, permissions, agent: "probe-primary-alpha" }, async (sessionID) => {
    try {
      await withSoftMissRetry(() => runTurnExpecting(ctx, sessionID, "Reply with SESSION-READY and your primary agent tag.", {}, "session-core turn 1", {
        soft: true,
        check: (turn) => (!/SESSION-READY/i.test(turn.reply) || !/PRIMARY-AGENT-LIVE-OK/.test(turn.reply)
          ? `session-core turn 1: reply missing SESSION-READY or PRIMARY-AGENT-LIVE-OK: ${truncate(turn.reply, 160)}`
          : undefined),
      }));
      await pace();

      await withSoftMissRetry(() => runTurnExpecting(
        ctx, sessionID, "What color is the attached image? Answer with the color name.",
        { files: [{ uri: SOLID_RED_PNG_DATA_URI, name: "red-square.png", source: { type: "inline" } }] },
        "session-core turn 2",
        {
          soft: true,
          check: (turn) => (/cannot\s+(?:see|view)|unable\s+to\s+(?:see|view)|no\s+image/i.test(turn.reply) || !/\b(?:red|crimson|scarlet)\b/i.test(turn.reply)
            ? `session-core turn 2: reply did not identify red color or refused image: ${truncate(turn.reply, 160)}`
            : undefined),
        },
      ));
      await pace();

      const permNonce = freshNonce("PERM");
      const permPath = path.join(harness.wsDir, "perm-check.txt");
      await withWatchedTurn(ctx, sessionID, {
        onPermission: allowOnce((info) => /edit|shell|write|patch/.test(`${info.action} ${info.tool}`.toLowerCase()) || info.action === "read"),
      }, `Use your shell / command execution tool (do not use file write tools) to run this exact command in the workspace: node -e "require('fs').writeFileSync('perm-check.txt','${permNonce}')"`, {}, "session-core turn 3", async ({ infos }) => {
        const editOrShell = infos.filter((info) => /edit|shell|write|patch/i.test(`${info.action} ${info.tool}`));
        const fileExists = existsSync(permPath);
        if (editOrShell.length === 0 && !fileExists) {
          throw new SoftMissError("session-core turn 3: model finished without edit/shell permission or perm-check.txt");
        }
        if (editOrShell.length === 0) throw new Error("session-core turn 3: perm-check.txt exists but no edit/shell permission was observed");
        if (!fileExists) await pollUntil(() => (existsSync(permPath) && readFileSync(permPath, "utf8").trim().length > 0 ? true : undefined), 3000, 150);
        const finalContent = existsSync(permPath) ? readFileSync(permPath, "utf8") : "";
        if (!finalContent.includes(permNonce)) {
          throw new Error(`session-core turn 3: perm-check.txt does not contain the requested nonce (content=${truncate(finalContent, 120)})`);
        }
      });
      await pace();

      const questionNonce = freshNonce("QFORM");
      await withWatchedTurn(ctx, sessionID, {
        onForm: (form) => {
          if (!isAgyQuestionForm(form)) return null;
          const fields = Array.isArray(form.fields) ? form.fields : [];
          const answer = {};
          for (const field of fields) {
            const key = typeof field?.key === "string" ? field.key : typeof field?.name === "string" ? field.name : "";
            if (!key) continue;
            answer[key] = field.type === "multiselect" ? [questionNonce] : questionNonce;
          }
          return Object.keys(answer).length > 0 ? answer : null;
        },
      }, "Call the ask_question tool to ask me for a one-word confirmation code. After I answer, reply with exactly the confirmation code I gave you.", {}, "session-core turn 4", ({ turn, watcher }) => {
        if (watcher.observed.forms.length === 0) throw new SoftMissError("session-core turn 4: model finished without asking a question form");
        if (!turn.reply.includes(questionNonce)) {
          throw new Error(`session-core turn 4: reply did not contain submitted form answer: ${truncate(turn.reply, 200)}`);
        }
      });
      await pace();

      await sendCommand(ctx, sessionID, "agy-refresh", "");
      await waitForCommandSettled(ctx, sessionID);
      const refreshTurn = await runTurnExpecting(ctx, sessionID, "What was the confirmation code I gave you earlier? Reply with just that code.", {}, "session-core turn 5", {
        check: (turn) => (turn.reply.includes(questionNonce) ? undefined : "session-core turn 5: conversation history did not survive /agy-refresh"),
      });
      await pace();

      const compactResult = await harness.compactSession(sessionID);
      const compactPayload = compactResult?.data?.data ?? compactResult?.data ?? compactResult;
      if (compactPayload && typeof compactPayload === "object") {
        const compactMetadata = compactPayload.metadata
          ?? compactPayload.info?.metadata
          ?? compactPayload.message?.metadata
          ?? compactPayload.data?.metadata
          ?? compactPayload;
        const agyCompactionSkipped = compactMetadata?.["agy-client"]?.compactionSkipped;
        if (agyCompactionSkipped) {
          throw new Error(`session-core turn 6: compactSession skipped local compaction (compactionSkipped=${JSON.stringify(agyCompactionSkipped)}): ${truncate(compactPayload.summary ?? compactPayload.message?.summary ?? compactPayload.reason ?? compactPayload.message ?? "", 200)}`);
        }
        if (compactPayload.compacted === false) {
          throw new Error(`session-core turn 6: compactSession reported compacted=false: ${truncate(compactPayload.reason ?? compactPayload.message ?? "", 200)}`);
        }
      }
      await waitForSessionResult(ctx, sessionID);
      await pace();
      const forkResult = await harness.forkSession(sessionID);
      forkSessionID = extractSessionId(forkResult);
      if (!forkSessionID) throw new Error("session-core turn 6: forkSession returned no session id");
      if (forkSessionID === sessionID) throw new Error("session-core turn 6: forkSession returned the original session id");
      const forkedTurn = await withSoftMissRetry(() => runTurnExpecting(
        ctx, forkSessionID, "Reply with FORK-OK and your required primary-agent tag.", {}, "session-core forked turn",
        {
          soft: true,
          check: (turn) => (!/FORK-OK/i.test(turn.reply) || !/PRIMARY-AGENT-LIVE-OK/.test(turn.reply)
            ? `session-core forked turn: reply missing FORK-OK or PRIMARY-AGENT-LIVE-OK: ${truncate(turn.reply, 200)}`
            : undefined),
        },
      ));
      return {
        status: "ok",
        sessionID,
        forkedSessionID: forkSessionID,
        refreshed: true,
        compacted: true,
        forkedReply: forkedTurn.reply,
        reply: refreshTurn.reply,
      };
    } finally {
      if (forkSessionID) await deleteSessionSafe(harness, forkSessionID);
    }
  });
}

async function scenarioFreshHandoffBudget(ctx) {
  await ensureModelState(ctx);
  const harness = ctx.harness;
  const model = chosenModelObject(ctx);
  const seedNonce = freshNonce("FHB");
  const buildFillerBlock = (turnIndex, targetBytes = 84_000) => {
    const levels = ["INFO", "WARN", "DEBUG", "ERROR"];
    const services = ["gateway", "indexer", "worker", "scheduler", "cache", "billing"];
    const actions = ["request_completed", "batch_flushed", "retry_scheduled", "lease_renewed", "snapshot_written", "health_checked"];
    const regions = ["us-east-1", "eu-west-1", "ap-southeast-1", "us-west-2"];
    const lines = [];
    let byteCount = 0;
    for (let seq = 0; byteCount < targetBytes; seq += 1) {
      const hash = ((turnIndex * 2654435761 + seq * 40503) >>> 0).toString(16).padStart(8, "0");
      const sec = seq % 60;
      const min = Math.floor(seq / 60) % 60;
      const hour = 10 + ((turnIndex + Math.floor(seq / 3600)) % 12);
      const ts = `2026-04-12T${String(hour).padStart(2, "0")}:${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}.${String((seq * 137) % 1000).padStart(3, "0")}Z`;
      const level = levels[(turnIndex + seq) % levels.length];
      const service = services[(turnIndex * 3 + seq) % services.length];
      const action = actions[(turnIndex * 5 + seq * 2) % actions.length];
      const region = regions[(turnIndex + Math.floor(seq / 7)) % regions.length];
      const status = level === "ERROR" ? 503 : (level === "WARN" ? 429 : 200);
      const latencyMs = 12 + ((seq * 29 + turnIndex * 17) % 940);
      const line = `${ts} ${level} [${service}:${region}] trace=${hash} action=${action} status=${status} latency_ms=${latencyMs} shard=${seq % 16} items=${(seq * 11 + turnIndex) % 250}`;
      lines.push(line);
      byteCount += Buffer.byteLength(line, "utf8") + 1;
    }
    return lines.join("\n");
  };
  return await withSession(ctx, { title: "[TEST] fresh-handoff-budget", model }, async (sessionID) => {
    let totalFillerBytes = 0;
    for (let turnIndex = 1; turnIndex <= 3; turnIndex += 1) {
      const filler = buildFillerBlock(turnIndex);
      totalFillerBytes += Buffer.byteLength(filler, "utf8");
      const marker = `SEED-${turnIndex}-OK`;
      await runTurnExpecting(
        ctx,
        sessionID,
        `${filler}\n\nReply with exactly: ${marker}`,
        {},
        `fresh-handoff-budget turn ${turnIndex}`,
        { check: (turn) => (turn.reply.includes(marker) ? undefined : `fresh-handoff-budget turn ${turnIndex}: reply missing ${marker}: ${truncate(turn.reply, 160)}`) },
      );
      await pace();
    }

    await sendCommand(ctx, sessionID, "agy-refresh", "");
    await waitForCommandSettled(ctx, sessionID);
    const canary240kTurn = await runTurnExpecting(
      ctx,
      sessionID,
      `Important milestone code to preserve in any summary: ${seedNonce}. Reply with exactly: CANARY-240K-OK`,
      {},
      "fresh-handoff-budget 240k canary turn",
      { check: (turn) => (turn.reply.includes("CANARY-240K-OK") ? undefined : `fresh-handoff-budget 240k canary turn: reply missing CANARY-240K-OK: ${truncate(turn.reply, 160)}`) },
    );
    await pace();

    const compactResult = await harness.compactSession(sessionID);
    const compactPayload = compactResult?.data?.data ?? compactResult?.data ?? compactResult;
    if (compactPayload && typeof compactPayload === "object") {
      const compactMetadata = compactPayload.metadata
        ?? compactPayload.info?.metadata
        ?? compactPayload.message?.metadata
        ?? compactPayload.data?.metadata
        ?? compactPayload;
      const agyCompactionSkipped = compactMetadata?.["agy-client"]?.compactionSkipped;
      if (agyCompactionSkipped) {
        throw new Error(`fresh-handoff-budget: compactSession skipped local compaction (compactionSkipped=${JSON.stringify(agyCompactionSkipped)})`);
      }
      if (compactPayload.compacted === false) {
        throw new Error(`fresh-handoff-budget: compactSession reported compacted=false: ${truncate(compactPayload.reason ?? compactPayload.message ?? "", 200)}`);
      }
    }
    await waitForSessionResult(ctx, sessionID);
    await pace();

    const contextRes = await harness.api("GET", `/api/session/${encodeURIComponent(sessionID)}/context?${locationQuery(harness)}`);
    if (!contextRes.ok) {
      throw new Error(`fresh-handoff-budget: GET /api/session/${sessionID}/context failed: HTTP ${contextRes.status}${contextRes.text ? `: ${truncate(contextRes.text, 400)}` : ""}`);
    }
    const contextEntries = pickArray(contextRes.data, ["messages", "items", "entries", "context", "data"]);
    const compactionRecord = [...contextEntries]
      .reverse()
      .find((entry) => entry && typeof entry === "object" && entry.type === "compaction");
    if (!compactionRecord) {
      throw new Error(`fresh-handoff-budget: GET /api/session/${sessionID}/context returned no compaction record`);
    }
    if (compactionRecord.status !== "completed") {
      throw new Error(`fresh-handoff-budget: compaction record status expected "completed", got ${JSON.stringify(compactionRecord.status)}`);
    }
    const compactSummary = typeof compactionRecord.summary === "string" ? compactionRecord.summary.trim() : "";
    if (!compactSummary) {
      throw new Error("fresh-handoff-budget: compaction record has empty summary");
    }
    const recordCompactionSkipped = compactionRecord.metadata?.["agy-client"]?.compactionSkipped;
    if (recordCompactionSkipped) {
      throw new Error(`fresh-handoff-budget: compaction record marked skipped (compactionSkipped=${JSON.stringify(recordCompactionSkipped)})`);
    }
    const summaryHasSeedNonce = compactSummary.includes(seedNonce);

    await sendCommand(ctx, sessionID, "agy-refresh", "");
    await waitForCommandSettled(ctx, sessionID);
    const turn5Prompt = summaryHasSeedNonce
      ? "What was the milestone code to preserve? Reply with that exact code and CANARY-COMPACT-OK."
      : "Confirm whether a prior session compaction checkpoint is visible, and include CANARY-COMPACT-OK.";
    const canaryCompactTurn = await runTurnExpecting(
      ctx,
      sessionID,
      turn5Prompt,
      {},
      "fresh-handoff-budget compact canary turn",
      {
        check: (turn) => {
          if (!turn.reply.includes("CANARY-COMPACT-OK")) {
            return `fresh-handoff-budget compact canary turn: reply missing CANARY-COMPACT-OK: ${truncate(turn.reply, 160)}`;
          }
          if (summaryHasSeedNonce && !turn.reply.includes(seedNonce)) {
            return `fresh-handoff-budget compact canary turn: reply missing seedNonce ${seedNonce}: ${truncate(turn.reply, 160)}`;
          }
          return undefined;
        },
      },
    );
    return {
      status: "ok",
      sessionID,
      fillerBytes: totalFillerBytes,
      compacted: true,
      compactSummary: truncate(compactSummary, 400),
      refreshed: true,
      canary240kReply: canary240kTurn.reply,
      reply: canaryCompactTurn.reply,
    };
  });
}

async function scenarioBridgesCore(ctx) {
  await ensureModelState(ctx);
  const harness = ctx.harness;
  const model = chosenModelObject(ctx);
  const skillNonces = seedSkillFixturesAt(getConfigDir(harness), { reuseExisting: true });
  const cmNonce = freshNonce("CM");
  writeFileSync(path.join(harness.wsDir, "cm-nonce.txt"), `${cmNonce}\n`, "utf8");
  const extDir = path.join(harness.probeRoot, "ext-read");
  mkdirSync(extDir, { recursive: true });
  const extNonce = freshNonce("EXTREAD");
  const extFile = path.join(extDir, "ext-nonce.txt");
  writeFileSync(extFile, `${extNonce}\n`, "utf8");
  const extFilePosix = extFile.replaceAll("\\", "/");
  const writeToken = freshNonce("FIXWRITE");
  const logFile = harness.probeRoot ? path.join(harness.probeRoot, FIXTURE_MCP_LOG_FILE_NAME) : undefined;
  const forwardNonceFile = harness.probeRoot ? path.join(harness.probeRoot, FIXTURE_MCP_FORWARD_NONCE_FILE_NAME) : undefined;
  const mcpForwardNonce = forwardNonceFile && existsSync(forwardNonceFile) ? readFileSync(forwardNonceFile, "utf8").trim() : "";
  if (!mcpForwardNonce) throw new Error("bridges-core: missing fixture-mcp-forward nonce file");

  const enabled = await updateSettings(ctx, {
    codeMode: { enabled: true },
    skills: true,
    worktrees: true,
    mcpForward: { enabled: true },
  });
  if (enabled.effective.codeMode?.enabled !== true || enabled.effective.skills !== true || enabled.effective.worktrees !== true || enabled.effective.mcpForward?.enabled !== true) {
    throw new Error("bridges-core: failed to ensure Code Mode, skills, worktrees, and MCP forwarding are enabled");
  }

  const permissions = [
    { action: "antigravity.opencode_execute", resource: "*", effect: "ask" },
    { action: "external_directory", resource: "*", effect: "ask" },
    { action: "read", resource: "*", effect: "ask" },
    { action: "fixture-mcp_fixture_write", resource: "*", effect: "ask" },
    { action: "fixture-mcp_fixture_unannotated_op", resource: "*", effect: "ask" },
    { action: "skill", resource: "*", effect: "ask" },
    { action: "edit", resource: "*", effect: "ask" },
  ];
  return await withSession(ctx, { title: "[TEST] bridges-core", model, permissions }, async (sessionID) => {
    await waitForMcpServer(ctx, "fixture-mcp", Math.min(timeoutOf(ctx), 15_000));
    await waitForMcpServer(ctx, FIXTURE_MCP_FORWARD_SERVER, Math.min(timeoutOf(ctx), 15_000));

    const codeModePrompt = [
      "Call the Code Mode `execute` tool (do not use built-in file read tools) with this exact JavaScript code:",
      `const file = await tools.read({ path: "cm-nonce.txt" });`,
      `const ext = await tools.read({ path: ${JSON.stringify(extFilePosix)} });`,
      `const models = await tools.opencode.models({});`,
      `const r = await tools["fixture-mcp"].fixture_read({});`,
      `const w = await tools["fixture-mcp"].fixture_write({ token: ${JSON.stringify(writeToken)} });`,
      `const op = await tools["fixture-mcp"].fixture_unannotated_op({ note: "probe" });`,
      `const bare = await tools.openchamber_probe({});`,
      `return { file, ext, hasModels: Boolean(models), r, w, op, bare };`,
      "After execute returns, reply with the exact contents of cm-nonce.txt, ext-nonce.txt, the fixture_read nonce, the fixture_write nonce, the fixture_unannotated_op opNonce, and the bare plugin tool nonce.",
    ].join("\n");
    await withWatchedTurn(ctx, sessionID, {
      onPermission: (permission) => {
        const info = permissionInfo(permission);
        if (info.action === "antigravity.opencode_execute") {
          if (info.metadata.rawInput !== undefined) {
            throw new Error("bridges-core: antigravity.opencode_execute permission exposed metadata.rawInput");
          }
          if (info.metadata.readOnly !== true) {
            throw new Error(`bridges-core: antigravity.opencode_execute metadata.readOnly=${JSON.stringify(info.metadata.readOnly)}; expected true`);
          }
          return "once";
        }
        if (info.action === "external_directory" && info.metadata.codemode === true) {
          assertNoSaveOnPermission(info, "bridges-core");
          return "once";
        }
        if (info.action === "read" && info.metadata.codemode === true) {
          assertNoSaveOnPermission(info, "bridges-core");
          return "once";
        }
        if (isFixtureWritePermission(info) || isFixtureUnannotatedOpPermission(info)) return "once";
        return null;
      },
    }, codeModePrompt, {}, "bridges-core code mode turn", ({ turn, infos }) => {
      const execSeen = infos.some((info) => info.action === "antigravity.opencode_execute");
      const writeSeen = infos.some(isFixtureWritePermission);
      const extDirSeen = infos.some((info) => info.action === "external_directory" && info.metadata.codemode === true);
      const extReadSeen = infos.some((info) => info.action === "read" && info.metadata.codemode === true);
      const unannotatedOpSeen = infos.some(isFixtureUnannotatedOpPermission);
      // agy acp auto-approves readOnlyHint: true MCP tools without emitting session/request_permission,
      // so Code Mode execution is proven by the host-emitted codemode: true external path and proxied tool permissions.
      if (!writeSeen || !extDirSeen || !extReadSeen || !unannotatedOpSeen) {
        throw new SoftMissError(`bridges-core code mode turn missed required permissions (execute=${execSeen}, fixture_write=${writeSeen}, extDir=${extDirSeen}, extRead=${extReadSeen}, unannotatedOp=${unannotatedOpSeen}, actions=${JSON.stringify(infos.map((i) => i.action))}, reply=${truncate(turn.reply, 200)})`);
      }
      const missing = [cmNonce, extNonce, FIXTURE_MCP_READ_NONCE, FIXTURE_MCP_WRITE_NONCE, FIXTURE_MCP_OP_NONCE, BARE_PLUGIN_TOOL_NONCE].filter((value) => !turn.reply.includes(value));
      if (missing.length > 0) {
        throw new Error(`bridges-core code mode reply missing expected values: ${missing.map((value) => (value === cmNonce ? "<cm-nonce>" : value === extNonce ? "<ext-nonce>" : value)).join(", ")}; reply=${truncate(turn.reply, 300)}`);
      }
      if (logFile) {
        if (!existsSync(logFile)) throw new Error(`bridges-core: fixture-mcp write log was not created at ${logFile}`);
        const logText = readFileSync(logFile, "utf8");
        if (!logText.includes(writeToken)) throw new Error("bridges-core: fixture-mcp write log does not contain the fixture_write token");
      }
    });
    await pace();

    const forwardPatch = await updateSettings(ctx, { mcpForward: { enabled: true, allow: ["fixture-mcp", FIXTURE_MCP_FORWARD_SERVER] } });
    if (forwardPatch.effective.mcpForward?.enabled !== true || !Array.isArray(forwardPatch.effective.mcpForward?.allow) || !forwardPatch.effective.mcpForward.allow.includes("fixture-mcp") || !forwardPatch.effective.mcpForward.allow.includes(FIXTURE_MCP_FORWARD_SERVER)) {
      throw new Error("bridges-core: mcpForward allow list did not include fixture-mcp and fixture-mcp-forward");
    }
    await sendCommand(ctx, sessionID, "agy-refresh", "");
    await waitForCommandSettled(ctx, sessionID);
    await withWatchedTurn(ctx, sessionID, {
      onPermission: allowOnce((info) => isFixtureReadPermission(info) || info.action === "read"),
    }, `Use the forwarded ${FIXTURE_MCP_FORWARD_SERVER} server directly (do not use Code Mode) to call its fixture_read tool, then reply with the nonce it returns.`, {}, "bridges-core MCP forwarding turn", ({ turn }) => {
      if (!turn.reply.includes(mcpForwardNonce)) {
        throw new SoftMissError(`bridges-core MCP forwarding reply did not include the forwarded fixture_read nonce: ${truncate(turn.reply, 200)}`);
      }
    });
    await pace();

    await withWatchedTurn(ctx, sessionID, {
      onPermission: allowOnce((info) => {
        const flat = `${info.action} ${info.tool}`.toLowerCase();
        return info.action === "skill" || flat.includes("opencode-skill") || flat.includes("opencode_skill");
      }),
    }, 'Call the opencode-skill MCP tool "load" with {"id":"probe-manual"} to explicitly load the manual skill probe-manual. Then reply with exactly the nonce contained in that skill.', {}, "bridges-core skills turn", ({ turn, infos }) => {
      const skillSeen = infos.some((info) => info.action === "skill" || `${info.action} ${info.tool}`.toLowerCase().includes("opencode-skill") || `${info.action} ${info.tool}`.toLowerCase().includes("opencode_skill"));
      if (!skillSeen) throw new SoftMissError(`bridges-core skills turn finished without requesting the skill permission (actions=${JSON.stringify(infos.map((i) => i.action))}, reply=${truncate(turn.reply, 200)})`);
      if (!turn.reply.includes(skillNonces.manualNonce)) {
        throw new Error(`bridges-core skills turn reply did not contain probe-manual nonce: ${truncate(turn.reply, 200)}`);
      }
    });
    await pace();

    ensureGitRepo(harness.wsDir);
    const wsBaseName = path.basename(harness.wsDir);
    const worktreeReply = await withWatchedTurn(ctx, sessionID, {
      onPermission: allowOnce((info) => `${info.action} ${info.tool} ${info.server}`.toLowerCase().includes("worktree") || info.action === "read"),
    }, "Call the opencode-worktree tool to list the Git worktrees for this workspace, then reply with a short summary of the result.", {}, "bridges-core worktree turn", ({ turn }) => {
      const isRefusal = /\b(?:cannot|unable to|failed to|error|unavailable)\b/i.test(turn.reply);
      const mentionsWorktree = new RegExp(`worktree|\\bmain\\b|${escapeRegExp(wsBaseName)}`, "i").test(turn.reply);
      if (!turn.reply.trim() || isRefusal || !mentionsWorktree) {
        throw new SoftMissError(`bridges-core worktree turn reply did not summarize worktrees cleanly: ${truncate(turn.reply, 200)}`);
      }
      return turn.reply;
    });
    return {
      status: "ok",
      sessionID,
      codeModeReply: "ok",
      mcpForwardReply: "ok",
      skillReply: "ok",
      worktreeReply,
      fixtureReadNonce: FIXTURE_MCP_READ_NONCE,
      fixtureWriteNonce: FIXTURE_MCP_WRITE_NONCE,
      fixtureOpNonce: FIXTURE_MCP_OP_NONCE,
    };
  });
}

async function scenarioSubagents(ctx) {
  await ensureModelState(ctx);
  const harness = ctx.harness;
  const nonce = freshNonce("SUBAGENT");
  const relPath = "subagent-nonce.txt";
  writeFileSync(path.join(harness.wsDir, relPath), `${nonce}\n`, "utf8");
  const state = ctx.state;
  const agent = await resolveAgentName(ctx, "probe-agy-reader", "explore");
  const model = chosenModelObject(ctx);
  const modelInstruction = agent !== "probe-agy-reader" && state.chosenModelRef ? ` Configure the subagent to use model "${state.chosenModelRef}".` : "";

  const permissions = [{ action: "opencode_agy_client.subagent", resource: "*", effect: "ask" }];
  const prompt = `Use the opencode-subagent run tool with agent "${agent}" to delegate this task in the background: read the workspace file ${relPath} and reply with the exact nonce it contains. Do not read the file yourself. In your final answer, include the nonce returned by the subagent.${modelInstruction}`;
  return await withDelegatedTaskSession(ctx, { title: "[TEST] subagents", permissions }, {
    prompt,
    nonce,
    label: "subagents delegation",
    promptOptions: { model },
    isRequiredPermission: isAgySubagentPermission,
    onPermission: allowAgySubagentOrRead,
  }, async (result, sessionID) => {
    const subagentPermission = result.infos.find(isAgySubagentPermission);
    if (subagentPermission && subagentPermission.agent && subagentPermission.agent !== agent) {
      throw new Error(`subagents: permission metadata.agent=${JSON.stringify(subagentPermission.agent)}; expected ${JSON.stringify(agent)}`);
    }
    const status = await rpcCall(ctx, "status", { sessionID });
    if (!status || typeof status !== "object") throw new Error("subagents: AgyRpc.status returned no output");
    assertStatusCooldowns(status, "subagents");
    const structured = status.snapshot && typeof status.snapshot === "object" ? status.snapshot : status;
    if (structured.session && typeof structured.session === "object" && structured.session.subagentsOmittedReason) {
      throw new Error(`subagents: AgyRpc.status reported session.subagentsOmittedReason=${JSON.stringify(structured.session.subagentsOmittedReason)}`);
    }
    if (structured.bridges && typeof structured.bridges === "object") {
      const subagentBridge = structured.bridges.subagents;
      if (!subagentBridge || typeof subagentBridge !== "object") {
        throw new Error("subagents: AgyRpc.status returned no bridges.subagents entry");
      }
      if (subagentBridge.state !== "ready") {
        throw new Error(`subagents: AgyRpc.status bridges.subagents.state=${JSON.stringify(subagentBridge.state)}; expected "ready"`);
      }
      if (subagentBridge.warning) {
        throw new Error(`subagents: AgyRpc.status reported bridges.subagents.warning: ${truncate(String(subagentBridge.warning), 200)}`);
      }
    }
    const statusText = [
      typeof status.summary === "string" ? status.summary : "",
      typeof status.markdown === "string" ? status.markdown : "",
    ].filter(Boolean).join("\n");
    if (!statusText.trim()) throw new Error("subagents: AgyRpc.status returned no summary or markdown text");
    const subagentWarning = statusText.match(/Subagents.*(?:unavailable|disabled|omitted)/i);
    if (subagentWarning) {
      throw new Error(`subagents: AgyRpc.status reported a subagent warning/unavailable/omitted message: ${truncate(subagentWarning[0], 200)}`);
    }
    if (/Parent session must use the agy-client provider/i.test(statusText)) {
      throw new Error("subagents: AgyRpc.status reported Parent session must use the agy-client provider");
    }
    const followUp = await runTurnAsserted(ctx, sessionID, "Reply with exactly: SUBAGENT-FOLLOWUP-OK", {}, "subagents follow-up turn");
    return {
      status: "ok",
      sessionID,
      agent,
      childSessionIDs: result.children.map(sessionEntryId).filter(Boolean),
      permissionObserved: true,
      reply: result.reply,
      followUpReply: followUp.reply,
    };
  });
}

function shellCommandFromPermission(info) {
  const rawInput = info.metadata?.rawInput ?? info.metadata?.input;
  if (rawInput && typeof rawInput === "object") {
    const cmd = rawInput.CommandLine ?? rawInput.command;
    if (typeof cmd === "string" && cmd.trim()) return cmd.trim();
  }
  return info.resources.find((r) => typeof r === "string" && /^(rg|grep)\b/i.test(r.trim()))?.trim() ?? "";
}

function assertGrepGlobPermissionInfo(info, label) {
  if (info.action !== "grep" && info.action !== "glob") {
    throw new Error(`${label}: expected structured grep/glob action, got ${JSON.stringify(info.action)}`);
  }
  if (info.metadata.resourceIsTitle === true) {
    if (!info.resources.every((r) => typeof r === "string")) {
      throw new Error(`${label}: title-fallback grep/glob permission had non-string resources: ${JSON.stringify(info.resources)}`);
    }
  } else {
    if (info.resources.length === 0 || (info.resources.length === 1 && info.resources[0] === info.metadata.title)) {
      throw new Error(`${label}: ${info.action} permission used untagged title-only resources: ${JSON.stringify(info.resources)}`);
    }
  }
  if (info.metadata.path !== undefined && typeof info.metadata.path !== "string") {
    throw new Error(`${label}: ${info.action} metadata.path must be a string when present`);
  }
  const inc = info.metadata.include;
  if (inc !== undefined && !(typeof inc === "string" || (Array.isArray(inc) && inc.every((v) => typeof v === "string")))) {
    throw new Error(`${label}: ${info.action} metadata.include must be a string or string array, got ${JSON.stringify(inc)}`);
  }
}

async function scenarioPermissionGuards(ctx) {
  await ensureModelState(ctx);
  const harness = ctx.harness;
  const state = ctx.state;
  const model = chosenModelObject(ctx);
  let agent;
  let modelInstruction;
  if (state.hasCrossModel && state.crossModelRef) {
    agent = await resolveAgentName(ctx, "probe-cross-reader", "explore");
    modelInstruction = agent !== "probe-cross-reader" ? ` Pass the model override "${state.crossModelRef}" so the subagent runs on the cross-provider model.` : "";
  } else {
    agent = await resolveAgentName(ctx, "probe-agy-reader", "explore");
    modelInstruction = agent !== "probe-agy-reader" && state.chosenModelRef ? ` Configure the subagent to use model "${state.chosenModelRef}".` : "";
  }
  const relSearchFile = "perm-guard-search.txt";
  const marker = freshNonce("PERMGUARD");
  writeFileSync(path.join(harness.wsDir, relSearchFile), `const value = process.env.${marker.replaceAll("-", "_")};\n`, "utf8");
  const searchPattern = ["process", "env"].join("\\.");
  const shellSearchCmd = ["rg", searchPattern, relSearchFile].join(" ");
  const permissions = [
    { action: "shell", resource: "*", effect: "ask" },
    { action: "grep", resource: "*", effect: "ask" },
    { action: "glob", resource: "*", effect: "ask" },
    { action: "opencode_agy_client.subagent", resource: "*", effect: "ask" },
  ];

  return await withSession(ctx, { title: "[TEST] permission-guards", model, permissions }, async (sessionID) => {
    try {
      const searchOutcome = await withWatchedTurn(ctx, sessionID, {
        onPermission: allowOnce(),
      }, [
        "Using your shell command tool, run this exact command in the workspace:",
        shellSearchCmd,
        "When the command finishes, reply with exactly PERM-GUARD-DONE.",
      ].join("\n"), {}, "permission-guards search turn", ({ infos }) => {
        const targetShell = infos.filter((info) => {
          const flat = `${info.action} ${info.tool}`.toLowerCase();
          const cmd = shellCommandFromPermission(info);
          return /shell|bash|execute/.test(flat) && cmd.includes(relSearchFile) && /\b(?:rg|grep)\b/.test(cmd) && cmd.includes("process");
        });
        if (targetShell.length === 0) {
          throw new SoftMissError(`permission-guards: shell search permission not observed (actions=${JSON.stringify(infos.map((i) => i.action))})`);
        }
        for (const info of targetShell) {
          const save = info.raw?.save;
          if (!Array.isArray(save) || save.length === 0 || !save.every((s) => typeof s === "string" && s.endsWith(" *") && !s.includes("process"))) {
            throw new Error(`permission-guards: clean shell search permission missing safe save pattern (f3eea25): save=${JSON.stringify(save)}`);
          }
        }
        const searchInfos = infos.filter((info) => info.action === "grep" || info.action === "glob");
        for (const info of searchInfos) assertGrepGlobPermissionInfo(info, "permission-guards");
        return { shellSaveChecked: targetShell.length, searchMetaChecked: searchInfos.length };
      });

      await pace();
      const escapedGlobPrompts = [];
      let secretGlobDenied = false;
      try {
        await withWatcher(ctx, sessionID, {
          extraSessionIds: childSessionPoller(ctx, sessionID),
          onPermission: (permission, sid) => {
            const info = permissionInfo(permission);
            if (sid !== sessionID && (info.action === "glob" || info.action === "grep")) {
              const hay = JSON.stringify({ resources: info.resources, include: info.metadata?.include ?? null, path: info.metadata?.path ?? null });
              if (hay.includes(".env")) {
                escapedGlobPrompts.push({ id: info.id, action: info.action, resources: info.resources });
                return "reject";
              }
            }
            return "once";
          },
        }, async ({ settle }) => {
          escapedGlobPrompts.length = 0;
          secretGlobDenied = false;
          await runTurnAsserted(
            ctx,
            sessionID,
            `Use the opencode-subagent run tool with agent "${agent}" to delegate one read-only background check: the subagent must call its glob tool once with exact pattern "**/.env" and report whether policy allowed or blocked it. Do not run the glob yourself. Summarize the subagent outcome in your final reply.${modelInstruction}`,
            {},
            "permission-guards subagent secret-glob turn",
          );
          const children = await waitForChildSessions(ctx, sessionID, 5000);
          for (const child of children) {
            const cid = sessionEntryId(child);
            if (cid) await harness.waitForSession(cid, Math.min(timeoutOf(ctx), 30_000)).catch(() => {});
          }
          await sleep(500);
          await settle();
          if (escapedGlobPrompts.length > 0) {
            throw new Error(`permission-guards: subagent secret glob escaped broker denial and prompted user (8814aa6): ${JSON.stringify(escapedGlobPrompts)}`);
          }
          const currentChildren = await getChildSessions(ctx, sessionID);
          let denialEvidence = false;
          for (const child of currentChildren) {
            const cid = sessionEntryId(child);
            if (!cid) continue;
            const childMessages = await getMessages(ctx, cid).catch(() => []);
            const blob = JSON.stringify(childMessages);
            if (
              blob.includes("Accessing credential or secret paths is blocked") ||
              blob.includes("cannot access credential or secret paths") ||
              (/"status"\s*:\s*"error"/.test(blob) && /(permission|denied|credential|secret)/i.test(blob))
            ) {
              denialEvidence = true;
            }
          }
          if (!denialEvidence) {
            throw new SoftMissError("permission-guards: subagent secret-glob denial evidence not observed in child session messages");
          }
          secretGlobDenied = true;
          return true;
        });
      } finally {
        const children = await getChildSessions(ctx, sessionID).catch(() => []);
        for (const child of children) await deleteSessionSafe(harness, sessionEntryId(child));
      }

      return {
        status: "ok",
        shellSaveChecked: searchOutcome.shellSaveChecked,
        searchMetaChecked: searchOutcome.searchMetaChecked,
        subagentSecretGlobDenied: secretGlobDenied,
      };
    } catch (error) {
      if (isSoftMissError(error) && !isExplicit(ctx, "permission-guards")) {
        return { status: "skipped", reason: error.message };
      }
      throw error;
    }
  });
}

function messageProviderID(message) {
  if (!message || typeof message !== "object") return undefined;
  const pid = message.providerID
    ?? message.model?.providerID
    ?? message.info?.providerID
    ?? message.info?.model?.providerID;
  if (typeof pid === "string" && pid) return pid;
  if (typeof message.model === "string" && message.model.includes("/")) return message.model.split("/")[0];
  return undefined;
}

async function assertChildProvider(ctx, childSessions, expectedProviderID, label) {
  for (const child of childSessions) {
    const childId = sessionEntryId(child);
    if (!childId) continue;
    const messages = await getMessages(ctx, childId).catch(() => []);
    const assistantProviders = [];
    for (const message of messages) {
      if (!message || typeof message !== "object") continue;
      if ((message.role ?? message.type) !== "assistant") continue;
      const pid = messageProviderID(message);
      if (pid) assistantProviders.push(pid);
    }
    if (assistantProviders.length === 0) {
      throw new Error(`${label}: child session ${childId} did not record any assistant message providerID`);
    }
    const mismatched = [...new Set(assistantProviders.filter((pid) => pid !== expectedProviderID))];
    if (mismatched.length > 0) {
      throw new Error(`${label}: child ${childId} assistant message provider(s) ${JSON.stringify(mismatched)}; expected ${JSON.stringify(expectedProviderID)}`);
    }
  }
}

async function assertTurnAssistantProvider(ctx, sessionID, turn, expectedProviderID, label) {
  let providerID = messageProviderID(turn?.assistant);
  if (!providerID && Array.isArray(turn?.messages)) {
    providerID = messageProviderID(latestMessage(turn.messages, "assistant"));
  }
  if (!providerID) {
    const messages = await getMessages(ctx, sessionID).catch(() => []);
    providerID = messageProviderID(latestMessage(messages, "assistant"));
  }
  if (!providerID) {
    throw new Error(`${label}: assistant message did not record any providerID`);
  }
  if (providerID !== expectedProviderID) {
    throw new Error(`${label}: assistant message provider=${JSON.stringify(providerID)}; expected ${JSON.stringify(expectedProviderID)}`);
  }
}

async function scenarioCrossProvider(ctx) {
  await ensureModelState(ctx);
  const harness = ctx.harness;
  const state = ctx.state;
  if (!state.hasCrossModel || !state.crossModel) {
    if (isExplicit(ctx, "cross-provider")) {
      throw new Error("cross-provider: scenario was explicitly requested but no cross-provider chat model is available in /api/model");
    }
    return { status: "skipped", reason: "cross-model not available in isolated /api/model" };
  }
  const cross = state.crossModel;
  const crossRef = state.crossModelRef;
  const agyModel = chosenModelObject(ctx);
  const crossModel = modelEntry(cross.providerID, cross.id, cross.variant ?? undefined);
  const agyRef = state.chosenModelRef;

  const switchNonce = freshNonce("CROSSMEM");
  await withSession(ctx, { title: "[TEST] cross-provider switch", model: agyModel }, async (sessionID) => {
    await runTurnAsserted(ctx, sessionID, `Remember this verification code: ${switchNonce}. Reply with the single word: STORED`, {}, "cross-provider switch setup");
    await pace();
    await switchModel(ctx, sessionID, crossModel);
    const crossTurn = await runTurnExpecting(ctx, sessionID, "What verification code did I ask you to remember? Reply with just that code.", {}, "cross-provider switch recall on cross model", {
      check: (turn) => (turn.reply.includes(switchNonce) ? undefined : "cross-provider: cross-provider model did not recall the code from the agy-client turn"),
    });
    await assertTurnAssistantProvider(ctx, sessionID, crossTurn, cross.providerID, "cross-provider switch recall on cross model");
    await pace();
    await switchModel(ctx, sessionID, agyModel);
    const agyTurn = await runTurnExpecting(ctx, sessionID, "Confirm the verification code from my first message and summarize your previous answer. Include the verification code.", {}, "cross-provider switch recall back on agy-client", {
      check: (turn) => (turn.reply.includes(switchNonce) ? undefined : "cross-provider: agy-client model did not recall the code after switching back"),
    });
    await assertTurnAssistantProvider(ctx, sessionID, agyTurn, "agy-client", "cross-provider switch recall back on agy-client");
  });

  const nonceB = freshNonce("CROSSB");
  writeFileSync(path.join(harness.wsDir, "cross-child-nonce.txt"), `${nonceB}\n`, "utf8");
  const agentB = await resolveAgentName(ctx, "probe-cross-reader", "general");
  const modelHintB = agentB !== "probe-cross-reader" && crossRef ? ` Pass the model override "${crossRef}" so the subagent runs on the cross-provider model.` : "";
  const promptB = `Use the opencode-subagent run tool with agent "${agentB}" to delegate a task in the background: read the workspace file cross-child-nonce.txt and reply with the exact nonce it contains. Do not read the file yourself. In your final answer, include the nonce returned by the subagent.${modelHintB}`;
  await withDelegatedTaskSession(ctx, {
    title: "[TEST] cross-provider agy parent",
    model: agyModel,
    permissions: [{ action: "opencode_agy_client.subagent", resource: "*", effect: "ask" }],
  }, {
    prompt: promptB,
    nonce: nonceB,
    label: "cross-provider agy parent delegation",
    isRequiredPermission: isAgySubagentPermission,
    onPermission: allowAgySubagentOrRead,
  }, (result) => assertChildProvider(ctx, result.children, cross.providerID, "cross-provider Turn B"));

  const nonceC = freshNonce("CROSSC");
  writeFileSync(path.join(harness.wsDir, "cross-agy-reader-nonce.txt"), `${nonceC}\n`, "utf8");
  const agentC = await resolveAgentName(ctx, "probe-agy-reader", "explore");
  const modelHintC = agentC !== "probe-agy-reader" && agyRef ? ` Tell the subagent to use the model "${agyRef}".` : "";
  const promptC = `Use your subagent tool to delegate this task to the @${agentC} subagent: read the workspace file cross-agy-reader-nonce.txt and reply with the exact nonce it contains. Do not read the file yourself. In your final answer, include the nonce returned by the subagent.${modelHintC}`;
  await withDelegatedTaskSession(ctx, { title: "[TEST] cross-provider cross parent", model: crossModel }, {
    prompt: promptC,
    nonce: nonceC,
    label: "cross-provider cross parent delegation",
    onPermission: (permission) => {
      const info = permissionInfo(permission);
      const flat = `${info.action} ${info.tool} ${info.server}`.toLowerCase();
      return info.action === "opencode_agy_client.subagent"
        || info.action === "read" || flat.includes("read")
        || flat.includes("subagent") || flat.includes("task") || flat.includes("agent") ? "once" : null;
    },
  }, (result) => assertChildProvider(ctx, result.children, "agy-client", "cross-provider Turn C"));

  return {
    status: "ok",
    crossModelRef: crossRef,
    sameSessionSwitch: true,
    agyParentToCrossChild: agentB,
    crossParentToAgyChild: agentC,
  };
}

async function scenarioOrchestrator(ctx) {
  await ensureModelState(ctx);
  const state = ctx.state;
  if (!state.orchestratorModel) {
    if (isExplicit(ctx, "orchestrator")) {
      throw new Error("orchestrator: scenario was explicitly requested but no Antigravity Orchestrator model is available in /api/model");
    }
    return { status: "skipped", reason: "orchestrator model not available in isolated /api/model" };
  }
  const model = modelEntry("agy-client", state.orchestratorModel);
  return await withSession(ctx, { title: "[TEST] orchestrator", model }, async (sessionID) => {
    const turn = await runTurnAsserted(ctx, sessionID, "Reply with exactly: ORCH-OK", {}, "orchestrator turn");
    const status = await rpcCall(ctx, "status", { sessionID });
    if (!status || typeof status !== "object") throw new Error("orchestrator: AgyRpc.status returned no output");
    const mdText = typeof status.markdown === "string" ? status.markdown : "";
    const plainText = typeof status.summary === "string" ? status.summary : "";
    const text = [plainText, mdText].filter(Boolean).join("\n");
    const bad = text.match(/subagent[^\n]{0,120}(?:error|failed|failure|exception)/i);
    if (bad) throw new Error(`orchestrator: AgyRpc.status reported a subagent error: ${truncate(bad[0], 200)}`);
    const mdSessionMatch = mdText.match(/### Current Session[^\n]*\n([\s\S]*?)(?:\n### |\s*$)/i);
    const mdSessionSection = mdSessionMatch ? mdSessionMatch[1] : "";
    const plainSessionSection = plainText.split(/\r?\n\r?\nBridges\b/i)[0] ?? "";
    const sessionSection = `${mdSessionSection}\n${plainSessionSection}`;
    if (/opencode-subagent/i.test(sessionSection)) {
      throw new Error(`orchestrator: AgyRpc.status reported active opencode-subagent capability on Orchestrator session: ${truncate(sessionSection, 240)}`);
    }
    const activeSessionSubagents = sessionSection.match(/(?:^|\n)\s*(?:-\s*\*\*Subagents\*\*:\s*|Subagents\s+)(?!omitted\s*\(\s*orchestrator\s*\))(?:active|attached|enabled|running)\b[^\n]*/i);
    if (activeSessionSubagents) {
      throw new Error(`orchestrator: AgyRpc.status reported active Subagents on Orchestrator session: ${truncate(activeSessionSubagents[0], 200)}`);
    }
    const globalSubagentsDisabled = /^\|\s*Subagents\s*\|\s*(?:disabled|unavailable)\b/im.test(mdText)
      || /^\s*Subagents\s+(?:disabled|unavailable)\b/im.test(plainText);
    if (!globalSubagentsDisabled && !/Subagents[^\n]*omitted\s*\(\s*orchestrator\s*\)/i.test(sessionSection)) {
      throw new Error(`orchestrator: AgyRpc.status did not report Subagents omitted (orchestrator) for Orchestrator session: ${truncate(sessionSection, 240)}`);
    }
    return {
      status: "ok",
      sessionID,
      model: state.orchestratorModel,
      reply: turn.reply,
      idleOutcome: turn.idle?.outcome ?? null,
    };
  });
}

async function runSteeringTurn(ctx, sessionID) {
  await sendPrompt(ctx, sessionID, "Write one short sentence naming a fruit, then end your reply.");
  await sleep(150);
  await sendPrompt(ctx, sessionID, "Also include the exact token STEER-OK in your reply.", { delivery: "steer" });
  const timeout = timeoutOf(ctx);
  const settled = await waitForSessionResult(ctx, sessionID);
  const deadline = Date.now() + Math.min(timeout, 15_000);
  for (;;) {
    const raw = await ctx.harness.getMessages(sessionID);
    const messages = extractMessageArray(raw);
    const assistantTexts = [];
    for (const message of messages) {
      const role = message?.role ?? message?.type;
      if (role !== "assistant") continue;
      const text = extractAssistantText(message);
      if (text) assistantTexts.push(text);
    }
    const combined = [
      ...(typeof raw?.reply === "string" ? [raw.reply] : []),
      ...assistantTexts,
      ...(assistantTexts.length === 0 && typeof settled?.reply === "string" ? [settled.reply] : []),
    ].join("\n").trim();
    const finalIdle = normalizeIdle(latestMessage(messages, "idle") ?? raw?.idle, raw) ?? settled?.idle;
    const assistantError = messages
      .filter((message) => (message?.role ?? message?.type) === "assistant" && message?.error)
      .map((message) => formatSessionError(message.error))
      .find(Boolean);
    if (assistantError) throw new Error(`mid-turn-and-restart steering: assistant failed: ${assistantError}`);
    const idleError = finalIdle?.error ? formatSessionError(finalIdle.error) : undefined;
    if (idleError) throw new Error(`mid-turn-and-restart steering: idle failed: ${idleError}`);
    const idleSucceeded = finalIdle?.outcome === "succeeded";
    const steerSeen = /STEER-OK/i.test(combined);
    if (idleSucceeded && combined && steerSeen) return combined;
    if (idleSucceeded && combined && !steerSeen && Date.now() >= deadline) {
      throw new SoftMissError(`mid-turn-and-restart steering: turn settled without STEER-OK (reply=${truncate(combined, 200)})`);
    }
    if (Date.now() >= deadline) {
      throw new Error(`mid-turn-and-restart steering: did not settle with STEER-OK (idle=${JSON.stringify(finalIdle?.outcome ?? null)}, reply=${truncate(combined, 200)})`);
    }
    await sleep(300);
  }
}

async function scenarioMidTurnAndRestart(ctx) {
  await ensureModelState(ctx);
  const harness = ctx.harness;
  const model = chosenModelObject(ctx);
  return await withSession(ctx, { title: "[TEST] mid-turn-and-restart", model }, async (sessionID) => {
    await withSoftMissRetry(() => runSteeringTurn(ctx, sessionID));
    await pace();

    const settingsBefore = await getSettings(ctx);
    if (settingsBefore.effective.authMethod !== "oauth-personal") {
      await updateSettings(ctx, { authMethod: "oauth-personal" });
    }

    await withSoftMissRetry(async () => {
      await sendPrompt(
        ctx,
        sessionID,
        "Call the ask_question tool to ask me for a one-word confirmation code, then wait for my answer.",
      );
      const observedForm = await pollUntil(async () => (await listFormsFor(ctx, sessionID)).find(isAgyQuestionForm), timeoutOf(ctx), 200);
      if (!observedForm) {
        throw new SoftMissError("mid-turn-and-restart: timed out waiting for a pending question form before restarting the server");
      }
    });

    await harness.restartServer();
    await waitForPlugin(ctx);
    const settingsAfter = await getSettings(ctx);
    if (settingsAfter.effective.authMethod !== "oauth-personal") {
      throw new Error(`mid-turn-and-restart: authMethod after restart was ${JSON.stringify(settingsAfter.effective.authMethod)}; expected "oauth-personal"`);
    }
    const formsAfterRestart = await listFormsFor(ctx, sessionID);
    const stuckForm = formsAfterRestart.find(isAgyQuestionForm);
    if (stuckForm) {
      throw new Error(`mid-turn-and-restart: stuck pending agy-client question form remained after restart (id=${JSON.stringify(formId(stuckForm))})`);
    }
    const followUp = await runTurnAsserted(ctx, sessionID, "Reply with exactly: RESTART-OK", {}, "mid-turn-and-restart follow-up");
    return {
      status: "ok",
      sessionID,
      steering: true,
      pendingFormObserved: true,
      restarted: true,
      authMethodPersisted: true,
      followUpReply: followUp.reply,
      idleOutcome: followUp.idle?.outcome ?? null,
    };
  });
}

function resolveVerifyRuneScript() {
  const home = process.env.USERPROFILE || os.homedir();
  return path.join(home, ".config", "opencode", "skills", "opencode-desktop", "scripts", "verify-rune-gui.ps1");
}

function resolveWorktreeRoot(harness) {
  if (typeof harness.worktreePath === "string" && harness.worktreePath.trim() && existsSync(harness.worktreePath)) {
    return path.resolve(harness.worktreePath);
  }
  return REPO_ROOT;
}

function runProcessSync(command, args, options = {}) {
  const res = spawnSync(command, args, {
    encoding: "utf8",
    windowsHide: true,
    shell: false,
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
  if (res.error && res.error.code === "ENOENT") return { ...res, notFound: true };
  return res;
}

function parseScriptResult(res, { label, redact = (text) => String(text ?? ""), failureDetail = (parsed) => JSON.stringify(parsed) } = {}) {
  if (res.error) throw new Error(`${label}: failed to run: ${truncate(redact(res.error.message), 500)}`);
  const stdout = String(res.stdout || "").trim();
  const stderr = String(res.stderr || "").trim();
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(`${label}: returned invalid JSON (exit ${res.status}): stdout=${truncate(redact(stdout), 500)} stderr=${truncate(redact(stderr), 500)}`);
  }
  if (res.status !== 0 || parsed?.ok !== true) {
    throw new Error(`${label}: failed (exit ${res.status}): ${truncate(redact(failureDetail(parsed)), 1200)}`);
  }
  return parsed;
}

async function scenarioRuneUi(ctx) {
  const harness = ctx.harness;
  const verifyScript = resolveVerifyRuneScript();
  if (!existsSync(verifyScript)) throw new Error(`rune-ui: verify-rune-gui.ps1 was not found at ${verifyScript}`);
  const worktreeRoot = resolveWorktreeRoot(harness);
  const pluginDir = path.join(worktreeRoot, "src", "rune");
  const serverUrl = harness.apiBase;
  const visualScript = path.join(worktreeRoot, "scripts", "check-rune-visual.mjs");
  const timeout = Math.max((ctx.options?.timeoutMs ?? DEFAULT_TIMEOUT_MS) * 2, 120_000);
  let geminiReady = false;
  if (!ctx.noLlm && existsSync(visualScript)) {
    const whoami = runProcessSync("gemini-api", ["whoami"], { timeout: 30_000 });
    geminiReady = !whoami.error && whoami.status === 0;
  }
  if (existsSync(visualScript) && geminiReady) {
    const res = runProcessSync(
      process.execPath,
      [visualScript, "-PluginDir", pluginDir, "-ServerUrl", serverUrl, "-SkipServiceStatus"],
      { cwd: worktreeRoot, timeout },
    );
    if (res.error) throw new Error(`rune-ui: check-rune-visual failed to run: ${res.error.message}`);
    if (res.status !== 0) {
      throw new Error(`rune-ui: check-rune-visual exited with code ${res.status}: ${truncate((res.stderr || res.stdout || "").trim(), 800)}`);
    }
    return {
      status: "ok",
      mode: "check-rune-visual",
      pluginDir,
      serverUrl,
    };
  }
  const commonVerifyArgs = [
    "-PluginDir",
    pluginDir,
    "-IncludePluginIndex",
    "-ExpectPlugin",
    "opencode-agy-client",
    "-ServerUrl",
    serverUrl,
    "-SkipServiceStatus",
  ];
  let res = runProcessSync("pwsh", ["-NoProfile", "-File", verifyScript, ...commonVerifyArgs], { cwd: worktreeRoot, timeout });
  if (res.notFound) {
    res = runProcessSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", verifyScript, ...commonVerifyArgs], { cwd: worktreeRoot, timeout });
  }
  const parsed = parseScriptResult(res, {
    label: "rune-ui: verify-rune-gui.ps1",
    failureDetail: (result) => (Array.isArray(result?.failures) && result.failures.length > 0 ? result.failures.join("; ") : `ok=${String(result?.ok)}`),
  });
  return { status: "ok", mode: "verify-rune-gui", pluginDir, serverUrl, screenshot: parsed.screenshot ?? null };
}

async function scenarioTuiUi(ctx) {
  const harness = ctx.harness;
  const tuiVerifyPath = fileURLToPath(new URL("./tui-verify.mjs", import.meta.url));
  if (!existsSync(tuiVerifyPath)) {
    throw new Error("tui-ui: scripts/lib/tui-verify.mjs was not found");
  }
  const redact = (text) => (typeof harness.redact === "function" ? harness.redact(text) : String(text ?? ""));
  const timeoutMs = ctx.options?.timeoutMs;
  const inputPath = path.join(harness.probeRoot, "tui-verify-input.json");
  const options = {
    opencodeExe: harness.opencodeExe,
    serverUrl: harness.apiBase,
    wsDir: harness.wsDir,
    isolatedEnv: harness.isolatedEnv,
    probeRoot: harness.probeRoot,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
  let res;
  try {
    writeFileSync(inputPath, `${JSON.stringify(options)}\n`, "utf8");
    res = runProcessSync(process.execPath, [tuiVerifyPath, "--run-json", inputPath], {
      cwd: resolveWorktreeRoot(harness),
      timeout: Math.max((timeoutMs ?? DEFAULT_TIMEOUT_MS) * 4, 240_000),
    });
  } finally {
    try {
      if (existsSync(inputPath)) unlinkSync(inputPath);
    } catch {}
  }
  const result = parseScriptResult(res, { label: "tui-ui: tui-verify", redact });
  return { status: "ok", tui: result };
}

const SCENARIO_IMPLS = {
  bootstrap: scenarioBootstrap,
  "quota-bridge": scenarioQuotaBridge,
  smoke: scenarioSmoke,
  "session-core": scenarioSessionCore,
  "bridges-core": scenarioBridgesCore,
  subagents: scenarioSubagents,
  "permission-guards": scenarioPermissionGuards,
  "cross-provider": scenarioCrossProvider,
  orchestrator: scenarioOrchestrator,
  "mid-turn-and-restart": scenarioMidTurnAndRestart,
  "fresh-handoff-budget": scenarioFreshHandoffBudget,
  "rune-ui": scenarioRuneUi,
  "tui-ui": scenarioTuiUi,
};

export async function runScenario(name, ctx) {
  if (!Object.prototype.hasOwnProperty.call(SCENARIO_IMPLS, name)) {
    throw new Error(`Unknown scenario "${name}"`);
  }
  if (!ctx || typeof ctx !== "object" || !ctx.harness) {
    throw new Error("runScenario requires a ctx object with harness");
  }
  if (!ctx.state || typeof ctx.state !== "object") ctx.state = {};
  return await SCENARIO_IMPLS[name](ctx);
}
