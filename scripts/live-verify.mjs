#!/usr/bin/env node
// Runs ToS-safe isolated OpenCode live verification against a worktree.
// Usage: node scripts/live-verify.mjs [--worktree <path>] [--model <id>] [--prompt <text>] [--no-llm] [--keep-bridges] [--timeout-ms <ms>]

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const USAGE = `Usage: node scripts/live-verify.mjs [--worktree <path>] [--model <id>] [--prompt <text>] [--no-llm] [--keep-bridges] [--timeout-ms <ms>]

Options:
  --worktree <path>   Worktree path to load as the plugin package (default: repository root)
  --model <id>        agy-client model id to request (default: gemini-4-neon, falling back to the first non-orchestrator model)
  --prompt <text>     Prompt text for the single generation turn (default: "Reply with exactly: OK")
  --no-llm            Skip the real generation turn; verify paths, plugin load, updateSettings, /api/model, and AgyRpc.status
  --keep-bridges      Keep Code Mode, skills, worktrees, MCP forwarding, and quota bridge enabled
  --timeout-ms <ms>   Positive integer wait timeout in milliseconds (default: 60000)
  --help, -h          Print this usage and exit`;

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

function truncate(text, maxLength = 500) {
  const value = typeof text === "string" ? text : String(text ?? "");
  return value.length > maxLength ? `${value.slice(0, maxLength)}...` : value;
}

function samePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function isInsideDir(root, target) {
  const norm = (value) => {
    const resolved = path.resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const rel = path.relative(norm(root), norm(target));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function is2xx(status) {
  return typeof status === "number" && status >= 200 && status < 300;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function findOpenCodeExeOnWindows() {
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

function parseArgs(argv) {
  const options = {
    help: false,
    worktree: repoRoot,
    model: "gemini-4-neon",
    prompt: "Reply with exactly: OK",
    noLlm: false,
    keepBridges: false,
    timeoutMs: 60000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--worktree" || arg === "--model" || arg === "--prompt" || arg === "--timeout-ms") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        fail(`${arg} requires a value`);
      }
      if (arg === "--worktree") {
        options.worktree = path.resolve(value);
      } else if (arg === "--model") {
        options.model = value;
      } else if (arg === "--prompt") {
        options.prompt = value;
      } else if (arg === "--timeout-ms") {
        if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) {
          fail("--timeout-ms requires a positive integer value");
        }
        options.timeoutMs = Number(value);
      }
      i += 1;
    } else if (arg === "--no-llm") {
      options.noLlm = true;
    } else if (arg === "--keep-bridges") {
      options.keepBridges = true;
    } else {
      console.error(`error: unknown flag "${arg}"`);
      console.error(USAGE);
      process.exit(1);
    }
  }
  return options;
}

function appendTail(current, chunk) {
  const next = current + chunk;
  return next.length > 4096 ? next.slice(-4096) : next;
}

function unwrapRpcOutput(data) {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return data;
  if (Object.prototype.hasOwnProperty.call(data, "output")) return data.output;
  if (data.data !== null && typeof data.data === "object" && !Array.isArray(data.data)) return data.data;
  return data;
}

function detectRpcFailure(res) {
  if (!res.ok) {
    let detail = "";
    if (res.data && typeof res.data === "object") {
      detail = [res.data.type, res.data.message ?? (typeof res.data.error === "string" ? res.data.error : undefined)]
        .filter(Boolean)
        .join(": ");
    }
    if (!detail) detail = truncate(res.text, 400);
    return `HTTP ${res.status}${detail ? ` (${detail})` : ""}`;
  }
  const data = res.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  for (const candidate of [data, data.error, data.data, data.output]) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    if (typeof candidate.type === "string" && (candidate.type.startsWith("rpc.") || candidate.type === "settings_error" || candidate.type.endsWith("_error"))) {
      return `${candidate.type}${candidate.message ? `: ${candidate.message}` : ""}`;
    }
    if (typeof candidate.error === "string" && candidate.error) return candidate.error;
    if (candidate.error && typeof candidate.error === "object" && typeof candidate.error.message === "string") return candidate.error.message;
    if (candidate.ok === false || candidate.success === false) {
      return String(candidate.message ?? candidate.reason ?? "RPC call failed");
    }
  }
  return undefined;
}

function extractList(data, keys) {
  if (Array.isArray(data)) return data;
  if (data && typeof data === "object") {
    for (const key of keys) {
      if (Array.isArray(data[key])) return data[key];
    }
  }
  return [];
}

function pluginEntryMatches(entry, worktreePath) {
  if (!entry || typeof entry !== "object") return false;
  const values = [
    entry.id,
    entry.name,
    entry.package,
    entry.packageName,
    entry.path,
    entry.dir,
    entry.directory,
    typeof entry.source === "string" ? entry.source : undefined,
    entry.source?.target,
    entry.source?.path,
    entry.source?.name,
    entry.source?.package,
  ].filter((value) => typeof value === "string");
  for (const value of values) {
    if (value.toLowerCase().includes("opencode-agy-client")) return true;
    if ((value.includes("/") || value.includes("\\")) && samePath(value, worktreePath)) return true;
  }
  return false;
}

function pluginEntryError(entry) {
  if (!entry || typeof entry !== "object") return undefined;
  const state = entry.state;
  if (state && typeof state === "object") {
    if (state.status === "failed" || state.status === "error") return String(state.error ?? state.message ?? "plugin state failed");
    if (state.error) return String(state.error);
  }
  if (entry.error) return typeof entry.error === "string" ? entry.error : JSON.stringify(entry.error);
  return undefined;
}

function summarizePluginEntry(entry) {
  const summary = {
    id: entry?.id ?? null,
    source: entry?.source ?? null,
    features: entry?.features ?? null,
    state: entry?.state ?? null,
  };
  if (typeof entry?.name === "string") summary.name = entry.name;
  if (typeof entry?.package === "string") summary.package = entry.package;
  return summary;
}

function extractAgyModelIds(modelData) {
  const list = extractList(modelData, ["data", "items", "models"]);
  const ids = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object" || entry.providerID !== "agy-client") continue;
    const id = typeof entry.id === "string" ? entry.id : typeof entry.modelID === "string" ? entry.modelID : "";
    if (id) ids.push(id);
  }
  return { totalReturned: list.length, ids };
}

function extractSubagentsState(statusRoot, statusOutput) {
  const candidates = [statusRoot, statusOutput, statusRoot?.output, statusRoot?.data, statusOutput?.data, statusOutput?.snapshot];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object") continue;
    const state = candidate?.snapshot?.bridges?.subagents?.state ?? candidate?.bridges?.subagents?.state;
    if (typeof state === "string" && state) return state;
  }
  const text = [statusOutput?.summary, statusOutput?.markdown, statusRoot?.summary, statusRoot?.markdown]
    .filter((value) => typeof value === "string")
    .join("\n");
  for (const line of text.split(/\r?\n/)) {
    const markdownMatch = line.match(/^\|\s*Subagents\s*\|\s*(disabled|unavailable|ready|running|disposed)\b/i);
    if (markdownMatch) return markdownMatch[1].toLowerCase();
    const plainMatch = line.match(/^\s*Subagents\s+(disabled|unavailable|ready|running|disposed)\b/i);
    if (plainMatch) return plainMatch[1].toLowerCase();
  }
  return null;
}

function messageTime(message) {
  const value = message?.time?.created;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function latestMessage(messages, type) {
  const matches = messages.filter((message) => message && typeof message === "object" && message.type === type);
  if (matches.length === 0) return undefined;
  const timed = matches.map((message) => ({ message, time: messageTime(message) })).filter((entry) => entry.time > 0);
  if (timed.length > 0) {
    timed.sort((left, right) => right.time - left.time);
    return timed[0].message;
  }
  return matches[0];
}

function extractAssistantText(message) {
  if (!message || typeof message !== "object") return "";
  const parts = [];
  if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (typeof part === "string") {
        parts.push(part);
      } else if (part && typeof part === "object") {
        if (part.type === "text" && typeof part.text === "string") parts.push(part.text);
        else if (typeof part.text === "string" && part.type === undefined) parts.push(part.text);
      }
    }
  }
  if (parts.length > 0) return parts.join("\n").trim();
  if (typeof message.text === "string") return message.text.trim();
  return "";
}

function formatSessionError(error) {
  if (!error) return undefined;
  if (typeof error === "string") return truncate(error, 1000);
  if (typeof error === "object") {
    const parts = [];
    if (error.type) parts.push(String(error.type));
    if (error.status !== undefined) parts.push(`status ${error.status}`);
    if (error.message) parts.push(String(error.message));
    if (error.response && typeof error.response.body === "string" && error.response.body) {
      parts.push(truncate(error.response.body, 300));
    }
    if (parts.length > 0) return truncate(parts.join(": "), 1000);
    try {
      return truncate(JSON.stringify(error), 1000);
    } catch {
      return truncate(String(error), 1000);
    }
  }
  return truncate(String(error), 1000);
}

function errorMessage(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

async function getFreeLoopbackPort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : undefined;
      server.close((closeError) => {
        if (closeError) reject(closeError);
        else if (!port) reject(new Error("could not determine a free loopback port"));
        else resolve(port);
      });
    });
  });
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

  const opencodeExe = process.platform === "win32" ? findOpenCodeExeOnWindows() : "opencode";
  if (process.platform === "win32" && !opencodeExe) {
    fail("opencode.exe was not found on PATH; cannot run isolated live verification");
  }

  const probeRoot = path.join(os.tmpdir(), "opencode", `agy-live-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`);
  const wsDir = path.join(probeRoot, "ws");
  const wsDirPosix = wsDir.replaceAll("\\", "/");
  const locationQuery = `location[directory]=${encodeURIComponent(wsDirPosix)}`;
  const password = randomBytes(24).toString("hex");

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

  function redact(text) {
    let out = String(text ?? "");
    if (password) out = out.split(password).join("[REDACTED]");
    out = out.replace(/Basic [A-Za-z0-9+/=]{8,}/g, "Basic [REDACTED]");
    out = out.replace(/Bearer [A-Za-z0-9._~+/=-]{8,}/g, "Bearer [REDACTED]");
    out = out.replace(/(OPENCODE_PASSWORD\s*[=:]\s*)\S+/gi, "$1[REDACTED]");
    return out;
  }

  let failure;
  let sessionID;
  let locationVisited = false;
  let serverProc;
  let serverSpawnError;
  let serverExited = false;
  let serverExitInfo = null;
  let stdoutTail = "";
  let stderrTail = "";
  let port;
  let generation;
  let isAlive = () => false;
  let api = async () => ({ status: 0, ok: false, data: undefined, text: "isolated server was not started" });

  try {
    const configDir = path.join(probeRoot, "config", "opencode");
    const dataDir = path.join(probeRoot, "data", "opencode");
    const cacheDir = path.join(probeRoot, "cache", "opencode");
    const stateDir = path.join(probeRoot, "state", "opencode");
    for (const dir of [configDir, dataDir, cacheDir, stateDir, wsDir]) {
      mkdirSync(dir, { recursive: true });
    }
    const pluginPackage = worktreePath.replaceAll("\\", "/");
    writeFileSync(
      path.join(configDir, "opencode.jsonc"),
      JSON.stringify({ plugins: [{ package: pluginPackage }] }, null, 2) + "\n",
    );

    const isolatedEnv = { ...process.env };
    for (const key of [
      "OPENCODE_CONFIG",
      "OPENCODE_CONFIG_DIR",
      "OPENCODE_CONFIG_CONTENT",
      "OPENCODE_DB",
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "OPENCODE_AGY_QUOTA_BRIDGE_PORT",
      "OPENCODE_AGY_QUOTA_BRIDGE_TOKEN",
    ]) {
      delete isolatedEnv[key];
    }
    isolatedEnv.XDG_CONFIG_HOME = path.join(probeRoot, "config");
    isolatedEnv.XDG_DATA_HOME = path.join(probeRoot, "data");
    isolatedEnv.XDG_CACHE_HOME = path.join(probeRoot, "cache");
    isolatedEnv.XDG_STATE_HOME = path.join(probeRoot, "state");
    isolatedEnv.OPENCODE_PASSWORD = password;

    const debugResult = spawnSync(opencodeExe, ["debug", "paths"], {
      env: isolatedEnv,
      encoding: "utf8",
      shell: false,
      windowsHide: true,
    });
    if (debugResult.error) {
      throw new Error(`opencode debug paths failed to run: ${debugResult.error.message}`);
    }
    if (debugResult.status !== 0) {
      throw new Error(`opencode debug paths exited with code ${debugResult.status}: ${truncate(debugResult.stderr || debugResult.stdout || "", 400)}`);
    }
    const debugPaths = {};
    for (const line of (debugResult.stdout || "").split(/\r?\n/)) {
      const match = line.match(/^\s*(\S+)\s+(.+?)\s*$/);
      if (match) debugPaths[match[1].toLowerCase()] = match[2];
    }
    summary.isolation.debugPaths = {};
    const requiredKeys = ["data", "cache", "config", "state"];
    const checkedKeys = requiredKeys.concat(debugPaths.db !== undefined ? ["db"] : []);
    const escaping = [];
    for (const key of checkedKeys) {
      const value = debugPaths[key];
      if (!value) {
        escaping.push(`${key} (missing)`);
        continue;
      }
      summary.isolation.debugPaths[key] = value;
      if (!isInsideDir(probeRoot, value)) escaping.push(`${key} (${value})`);
    }
    if (escaping.length > 0) {
      const message = `isolation check failed; debug paths escape ${probeRoot}: ${escaping.join(", ")}`;
      summary.isolation.error = message;
      throw new Error(message);
    }
    summary.isolation.verified = true;

    port = await getFreeLoopbackPort();
    serverProc = spawn(opencodeExe, ["serve", "--port", String(port)], {
      env: isolatedEnv,
      cwd: wsDir,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    summary.cleanup.serverStarted = true;
    summary.cleanup.serverPid = serverProc.pid ?? null;
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    serverProc.stdout.on("data", (chunk) => {
      stdoutTail = appendTail(stdoutTail, stdoutDecoder.write(chunk));
    });
    serverProc.stderr.on("data", (chunk) => {
      stderrTail = appendTail(stderrTail, stderrDecoder.write(chunk));
    });
    serverProc.on("error", (error) => {
      serverSpawnError = error;
      serverExited = true;
    });
    serverProc.on("exit", (code, signal) => {
      serverExited = true;
      serverExitInfo = { code, signal };
    });

    isAlive = () => {
      if (serverSpawnError) throw new Error(`isolated server failed to start: ${serverSpawnError.message}`);
      if (serverExited) {
        throw new Error(
          `isolated server exited unexpectedly (code=${serverExitInfo?.code ?? "null"}, signal=${serverExitInfo?.signal ?? "null"})`,
        );
      }
    };

    const apiBase = `http://127.0.0.1:${port}`;
    const authHeader = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
    api = async (method, urlPath, body, timeoutMs = 20000) => {
      const headers = { Authorization: authHeader };
      const init = { method, headers, signal: AbortSignal.timeout(timeoutMs) };
      if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      try {
        const response = await fetch(`${apiBase}${urlPath}`, init);
        const text = await response.text();
        let data;
        if (text) {
          try {
            data = JSON.parse(text);
          } catch {
            data = undefined;
          }
        }
        return { status: response.status, ok: response.ok, data, text };
      } catch (error) {
        return { status: 0, ok: false, data: undefined, text: errorMessage(error) };
      }
    };

    const pluginPath = `/api/plugin?${locationQuery}`;
    const pluginDeadline = Date.now() + 20000;
    let pluginEntry;
    let lastPluginStatus;
    let lastPluginText = "";
    while (Date.now() < pluginDeadline) {
      isAlive();
      locationVisited = true;
      const pluginRes = await api("GET", pluginPath);
      lastPluginStatus = pluginRes.status;
      lastPluginText = pluginRes.text || "";
      if (pluginRes.status === 401 || pluginRes.status === 403) {
        throw new Error(`GET /api/plugin authentication failed with HTTP ${pluginRes.status}`);
      }
      if (pluginRes.status === 200) {
        const entries = extractList(pluginRes.data, ["data", "plugins", "items"]);
        const match = entries.find((entry) => pluginEntryMatches(entry, worktreePath));
        if (match) {
          const pluginError = pluginEntryError(match);
          if (pluginError) {
            throw new Error(`plugin opencode-agy-client failed to load: ${pluginError}`);
          }
          pluginEntry = match;
          break;
        }
      }
      await sleep(300);
    }
    if (!pluginEntry) {
      throw new Error(
        `timed out waiting for plugin opencode-agy-client to load (last HTTP ${lastPluginStatus ?? "none"}${lastPluginText ? `: ${truncate(lastPluginText, 300)}` : ""})`,
      );
    }
    summary.plugin = {
      loaded: true,
      matched: summarizePluginEntry(pluginEntry),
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
    const updateRes = await api("POST", `/api/rpc/agy-client/updateSettings?${locationQuery}`, { input: settingsPatch });
    const updateFailure = detectRpcFailure(updateRes);
    if (updateFailure) throw new Error(`AgyRpc.updateSettings failed: ${updateFailure}`);
    if (updateRes.status !== 200) throw new Error(`AgyRpc.updateSettings returned HTTP ${updateRes.status}`);
    const settingsOutput = unwrapRpcOutput(updateRes.data);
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

    const modelPath = `/api/model?${locationQuery}`;
    const fetchAgyModels = async () => {
      isAlive();
      const res = await api("GET", modelPath);
      if (!res.ok) return { res, totalReturned: 0, ids: [] };
      const extracted = extractAgyModelIds(res.data);
      return { res, ...extracted };
    };
    let modelFetch = await fetchAgyModels();
    let modelsRetried = false;
    const modelDeadline = Date.now() + Math.min(options.timeoutMs, 30_000);
    while (modelFetch.ids.length === 0 && Date.now() < modelDeadline) {
      modelsRetried = true;
      await sleep(500);
      modelFetch = await fetchAgyModels();
    }
    if (!modelFetch.res.ok) {
      throw new Error(`GET /api/model failed: HTTP ${modelFetch.res.status}${modelFetch.res.text ? `: ${truncate(modelFetch.res.text, 400)}` : ""}`);
    }
    if (modelFetch.ids.length === 0) {
      throw new Error("GET /api/model returned 0 agy-client models");
    }
    const requestedModel = options.model;
    const chosenModel =
      modelFetch.ids.includes(requestedModel)
        ? requestedModel
        : modelFetch.ids.includes("gemini-4-neon")
          ? "gemini-4-neon"
          : (modelFetch.ids.find((id) => !id.toLowerCase().includes("orchestrator")) ?? modelFetch.ids[0]);
    summary.models = {
      count: modelFetch.ids.length,
      requested: requestedModel,
      chosen: chosenModel,
      available: modelFetch.ids,
      retried: modelsRetried,
    };

    if (options.noLlm) {
      generation = { skipped: true, reason: "--no-llm" };
      summary.generation = generation;
    } else {
      generation = { skipped: false, model: chosenModel, prompt: options.prompt };
      summary.generation = generation;
      isAlive();
      const sessionRes = await api("POST", "/api/session", {
        location: { directory: wsDirPosix },
        title: "[TEST] agy-client live verify",
        model: { providerID: "agy-client", id: chosenModel },
      });
      if (!sessionRes.ok) {
        throw new Error(`POST /api/session failed: HTTP ${sessionRes.status}${sessionRes.text ? `: ${truncate(sessionRes.text, 500)}` : ""}`);
      }
      sessionID = sessionRes.data?.data?.id ?? sessionRes.data?.id;
      if (typeof sessionID !== "string" || !sessionID) {
        throw new Error("POST /api/session response did not include a session id");
      }
      generation.sessionID = sessionID;

      const promptRes = await api("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, { text: options.prompt });
      if (!is2xx(promptRes.status)) {
        throw new Error(`POST /api/session/:id/prompt failed: HTTP ${promptRes.status}${promptRes.text ? `: ${truncate(promptRes.text, 500)}` : ""}`);
      }

      const waitRes = await api("POST", `/api/experimental/session/${encodeURIComponent(sessionID)}/wait`, undefined, options.timeoutMs);
      if (!is2xx(waitRes.status)) {
        const detail = waitRes.status === 0 ? `request failed or timed out after ${options.timeoutMs} ms: ${truncate(waitRes.text, 400)}` : `HTTP ${waitRes.status}${waitRes.text ? `: ${truncate(waitRes.text, 500)}` : ""}`;
        throw new Error(`POST /api/experimental/session/:id/wait failed: ${detail}`);
      }
      generation.waitStatus = waitRes.status;

      const messagesRes = await api("GET", `/api/session/${encodeURIComponent(sessionID)}/message?limit=20&order=desc`);
      if (!messagesRes.ok) {
        throw new Error(`GET /api/session/:id/message failed: HTTP ${messagesRes.status}${messagesRes.text ? `: ${truncate(messagesRes.text, 500)}` : ""}`);
      }
      const messageList = extractList(messagesRes.data, ["data", "items"]);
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

    isAlive();
    const statusRes = await api("POST", `/api/rpc/agy-client/status?${locationQuery}`, {
      input: sessionID ? { sessionID } : {},
    });
    const statusFailure = detectRpcFailure(statusRes);
    if (statusFailure) throw new Error(`AgyRpc.status failed: ${statusFailure}`);
    if (statusRes.status !== 200) throw new Error(`AgyRpc.status returned HTTP ${statusRes.status}`);
    const statusOutput = unwrapRpcOutput(statusRes.data);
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
      summary: statusText ? redact(statusText) : null,
    };
  } catch (error) {
    failure = error;
  } finally {
    if (sessionID && port) {
      const deleteRes = await api("DELETE", `/api/session/${encodeURIComponent(sessionID)}`, undefined, 20000);
      summary.cleanup.sessionDeleteStatus = deleteRes.status;
      if (is2xx(deleteRes.status) || deleteRes.status === 404) {
        summary.cleanup.sessionDeleted = true;
      } else {
        summary.cleanup.sessionDeleted = false;
        summary.cleanup.errors.push(`DELETE session failed: HTTP ${deleteRes.status}${deleteRes.text ? `: ${truncate(deleteRes.text, 300)}` : ""}`);
      }
    } else if (sessionID) {
      summary.cleanup.sessionDeleted = false;
      summary.cleanup.errors.push("cannot delete session because the isolated server was not started");
    }

    if (locationVisited && port) {
      const evictRes = await api("DELETE", `/api/debug/location?${locationQuery}`, undefined, 20000);
      summary.cleanup.locationEvictStatus = evictRes.status;
      if (is2xx(evictRes.status)) {
        summary.cleanup.locationEvicted = true;
      } else {
        summary.cleanup.locationEvicted = false;
        summary.cleanup.errors.push(`DELETE location failed: HTTP ${evictRes.status}${evictRes.text ? `: ${truncate(evictRes.text, 300)}` : ""}`);
      }
    } else if (locationVisited) {
      summary.cleanup.locationEvicted = false;
      summary.cleanup.errors.push("cannot evict location because the isolated server was not started");
    }

    if (!serverProc) {
      summary.cleanup.serverStopped = true;
    } else if (!serverExited) {
      const pid = serverProc.pid;
      if (process.platform === "win32") {
        if (pid) {
          spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { encoding: "utf8", shell: false, windowsHide: true });
        }
      } else if (pid) {
        try {
          serverProc.kill("SIGTERM");
        } catch {}
        const deadline = Date.now() + 3000;
        while (!serverExited && Date.now() < deadline) await sleep(100);
        if (!serverExited) {
          try {
            serverProc.kill("SIGKILL");
          } catch {}
        }
      }
      const stopDeadline = Date.now() + 5000;
      while (!serverExited && Date.now() < stopDeadline) await sleep(100);
      if (!serverExited) {
        summary.cleanup.errors.push(`isolated server PID ${pid ?? "unknown"} did not exit after stop request`);
      }
    }
    summary.cleanup.serverStopped = Boolean(serverExited);

    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        rmSync(probeRoot, { recursive: true, force: true });
      } catch {}
      if (!existsSync(probeRoot)) break;
      if (attempt < 7) await sleep(500);
    }
    if (existsSync(probeRoot)) {
      summary.cleanup.probeRootRemoved = false;
      summary.cleanup.errors.push(`probe root still exists after cleanup: ${probeRoot}`);
    } else {
      summary.cleanup.probeRootRemoved = true;
    }

    const cleanupOk =
      summary.cleanup.probeRootRemoved === true &&
      summary.cleanup.serverStopped === true &&
      summary.cleanup.sessionDeleted !== false &&
      summary.cleanup.locationEvicted !== false &&
      summary.cleanup.errors.length === 0;

    if (failure) {
      summary.error = redact(errorMessage(failure));
    } else if (!cleanupOk) {
      summary.error = redact(`cleanup failed: ${summary.cleanup.errors.join("; ") || "unknown cleanup error"}`);
    }
    summary.status = failure || !cleanupOk ? "failed" : "ok";

    if (summary.status === "failed") {
      const parts = [];
      if (stdoutTail) parts.push(`[stdout]\n${stdoutTail}`);
      if (stderrTail) parts.push(`[stderr]\n${stderrTail}`);
      summary.serverLogTail = redact(parts.join("\n"));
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
