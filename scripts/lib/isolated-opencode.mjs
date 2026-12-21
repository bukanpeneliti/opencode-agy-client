import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

const LOG_TAIL_LIMIT = 16384;
const DISALLOWED_CROSS_AUTH_KEY = /agy|antigravity|google|gemini/i;

export function truncate(text, maxLength = 500) {
  const value = typeof text === "string" ? text : String(text ?? "");
  return value.length > maxLength ? `${value.slice(0, maxLength)}...` : value;
}

export function samePath(a, b) {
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

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function errorMessage(error) {
  if (error instanceof Error) return error.message;
  return String(error);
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

export function unwrapRpcOutput(data) {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return data;
  if (Object.prototype.hasOwnProperty.call(data, "output")) return data.output;
  if (data.data !== null && typeof data.data === "object" && !Array.isArray(data.data)) return data.data;
  return data;
}

export function detectRpcFailure(res) {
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

function extractModelVariants(entry) {
  if (!Array.isArray(entry?.variants)) return [];
  return entry.variants
    .map((variant) => (typeof variant === "string" ? variant.trim() : typeof variant?.id === "string" ? variant.id.trim() : ""))
    .filter(Boolean);
}

function normalizeModelEntry(entry) {
  const providerID = typeof entry?.providerID === "string" ? entry.providerID : "";
  const rawId = typeof entry?.id === "string" && entry.id ? entry.id : typeof entry?.modelID === "string" ? entry.modelID : "";
  if (!providerID || !rawId) return undefined;
  const modelID = typeof entry.modelID === "string" && entry.modelID ? entry.modelID : rawId;
  return {
    ...entry,
    providerID,
    id: rawId,
    modelID,
    variants: extractModelVariants(entry),
  };
}

function extractAllModels(modelData) {
  const list = extractList(modelData, ["data", "items", "models"]);
  const models = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const normalized = normalizeModelEntry(entry);
    if (normalized) models.push(normalized);
  }
  return models;
}

function extractAgyModelIds(modelData) {
  const list = extractList(modelData, ["data", "items", "models"]);
  const allModels = extractAllModels(modelData);
  const models = allModels.filter((entry) => entry.providerID === "agy-client");
  return { totalReturned: list.length, ids: models.map((entry) => entry.id), models, allModels };
}

export function extractSubagentsState(statusRoot, statusOutput) {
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

export function messageTime(message) {
  const value = message?.time?.created ?? message?.created;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

export function latestMessage(messages, type) {
  if (!Array.isArray(messages)) return undefined;
  const matches = messages.filter((message) => message && typeof message === "object" && (message.type === type || message.role === type));
  if (matches.length === 0) return undefined;
  const timed = matches.map((message) => ({ message, time: messageTime(message) })).filter((entry) => entry.time > 0);
  if (timed.length > 0) {
    timed.sort((left, right) => right.time - left.time);
    return timed[0].message;
  }
  return matches[matches.length - 1];
}

export function extractAssistantText(message) {
  if (!message || typeof message !== "object") return "";
  const parts = [];
  if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (typeof part === "string") {
        parts.push(part);
      } else if (part && typeof part === "object" && typeof part.text === "string") {
        parts.push(part.text);
      }
    }
  }
  if (parts.length > 0) return parts.join("\n").trim();
  if (typeof message.text === "string") return message.text.trim();
  return "";
}

export function formatSessionError(error) {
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

export function resolveCrossModel(models, { crossModel, crossVariant } = {}) {
  const candidates = (Array.isArray(models) ? models : []).filter((entry) =>
    entry && typeof entry === "object" && entry.providerID && entry.providerID !== "agy-client" && entry.id
    && !/embed|embedding|transcrib|tts|speech|whisper|image|audio|video|rerank|moderation/i.test(`${entry.id} ${entry.providerID}`),
  );
  const requestedRaw = typeof crossModel === "string" ? crossModel.trim() : "";
  let requestedProvider;
  let requestedId;
  if (requestedRaw) {
    const slash = requestedRaw.indexOf("/");
    if (slash > 0) {
      requestedProvider = requestedRaw.slice(0, slash);
      requestedId = requestedRaw.slice(slash + 1);
    } else {
      requestedId = requestedRaw;
    }
  }
  const requestedVariant = typeof crossVariant === "string" && crossVariant.trim() ? crossVariant.trim() : undefined;
  const cross = (requestedProvider && requestedId
      ? candidates.find((entry) => entry.providerID === requestedProvider && entry.id === requestedId)
      : undefined)
    ?? candidates.find((entry) => entry.providerID === "deepseek" && entry.id === "deepseek-flash")
    ?? candidates.find((entry) => entry.providerID === "opencode-go")
    ?? candidates.find((entry) => /opencode-go/i.test(entry.providerID))
    ?? candidates[0];
  const variants = Array.isArray(cross?.variants) ? cross.variants : [];
  const variant = requestedVariant && variants.includes(requestedVariant)
    ? requestedVariant
    : (["low", "medium", "minimal", "high"].find((candidate) => variants.includes(candidate)) ?? variants[0]);
  return { cross, crossVariant: cross ? variant : undefined };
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

function appendTail(current, chunk, maxLength = LOG_TAIL_LIMIT) {
  const next = current + chunk;
  return next.length > maxLength ? next.slice(-maxLength) : next;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error && error.code === "ESRCH") return false;
    if (error && error.code === "EPERM") return true;
    return false;
  }
}

function readLockFile(lockPath) {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const pid = Number(parsed.pid);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    return { pid, createdAt: parsed.createdAt ?? null };
  } catch {
    return null;
  }
}

function assertNoDisallowedCrossAuthKeys(value) {
  if (Array.isArray(value)) {
    for (const item of value) assertNoDisallowedCrossAuthKeys(item);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    if (DISALLOWED_CROSS_AUTH_KEY.test(key)) {
      throw new Error("cross-auth file rejected: Google/Antigravity/Gemini provider entries are not allowed in isolated verification");
    }
    assertNoDisallowedCrossAuthKeys(child);
  }
}

function buildQueryString(query) {
  const params = new URLSearchParams();
  if (!query || typeof query !== "object") return "";
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) params.append(key, String(item));
    } else if (value instanceof URLSearchParams) {
      value.forEach((item, itemKey) => params.append(itemKey, item));
    } else if (typeof value === "object") {
      for (const [nestedKey, nestedValue] of Object.entries(value)) {
        if (nestedValue !== undefined && nestedValue !== null) params.append(`${key}[${nestedKey}]`, String(nestedValue));
      }
    } else {
      params.append(key, String(value));
    }
  }
  return params.toString();
}

function entityId(entry) {
  if (!entry || typeof entry !== "object") return "";
  for (const key of ["id", "requestID", "requestId", "permissionID", "permissionId", "formID", "formId"]) {
    const value = entry[key];
    if (typeof value === "string" && value) return value;
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  for (const key of ["request", "permission", "form", "data"]) {
    const nested = entry[key];
    if (nested && nested !== entry && typeof nested === "object") {
      const id = entityId(nested);
      if (id) return id;
    }
  }
  return "";
}

function filterSessionEntries(list, sessionID) {
  return list.filter((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const owner = entry.sessionID ?? entry.sessionId ?? entry.session?.id;
    return typeof owner !== "string" || owner === sessionID;
  });
}

function normalizePermissionReply(result) {
  if (typeof result === "string" && result) return { decision: result };
  if (result === true) return { decision: "once" };
  if (result === false) return { decision: "reject" };
  if (result && typeof result === "object" && typeof result.decision === "string" && result.decision) {
    return {
      decision: result.decision,
      message: typeof result.message === "string" ? result.message : undefined,
    };
  }
  return undefined;
}

export function createIsolatedHarness(options = {}) {
  if (!options || typeof options.worktreePath !== "string" || !options.worktreePath) {
    throw new Error("createIsolatedHarness requires a worktreePath");
  }

  const worktreePath = path.resolve(options.worktreePath);
  const timeoutMs = options.timeoutMs ?? 60000;
  const paceMs = options.paceMs ?? 2000;
  const useLock = options.useLock === true;
  const opencodeExe = process.platform === "win32" ? findOpenCodeExeOnWindows() : "opencode";
  if (process.platform === "win32" && !opencodeExe) {
    throw new Error("opencode.exe was not found on PATH; cannot run isolated live verification");
  }

  const tempBase = path.join(os.tmpdir(), "opencode");
  const probeRoot = path.join(tempBase, `agy-live-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`);
  const configDir = path.join(probeRoot, "config", "opencode");
  const dataDir = path.join(probeRoot, "data", "opencode");
  const cacheDir = path.join(probeRoot, "cache", "opencode");
  const stateDir = path.join(probeRoot, "state", "opencode");
  const wsDir = path.join(probeRoot, "ws");
  const wsDirPosix = wsDir.replaceAll("\\", "/");
  const password = randomBytes(24).toString("hex");
  const registeredSecrets = new Set();

  const ensureProbeDirs = () => {
    for (const dir of [configDir, dataDir, cacheDir, stateDir, wsDir]) {
      mkdirSync(dir, { recursive: true });
    }
  };
  ensureProbeDirs();

  const redact = (text) => {
    let out = String(text ?? "");
    const secrets = [password, ...registeredSecrets].filter((value) => typeof value === "string" && value.length > 0).sort((a, b) => b.length - a.length);
    for (const secret of secrets) out = out.split(secret).join("[REDACTED]");
    out = out.replace(/Basic [A-Za-z0-9+/=]{8,}/g, "Basic [REDACTED]");
    out = out.replace(/Bearer [A-Za-z0-9._~+/=-]{8,}/g, "Bearer [REDACTED]");
    out = out.replace(/(OPENCODE_PASSWORD\s*[=:]\s*)\S+/gi, "$1[REDACTED]");
    return out;
  };

  const registerSecret = (value) => {
    if (typeof value === "string" && value.length > 0) registeredSecrets.add(value);
  };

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

  const authHeader = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  const locationQueryFor = (directory) => `location[directory]=${encodeURIComponent(directory)}`;
  const defaultLocationQuery = locationQueryFor(wsDirPosix);

  const createdSessionIDs = new Set();
  const pendingSessionIDs = new Set();
  const sessionLocations = new Map();
  const visitedLocations = new Set();
  const evictedLocations = new Set();
  let lastSessionDeleteStatus = null;
  let lastLocationEvictStatus = null;

  const cleanupErrors = [];
  let serverState = null;
  let anyServerStarted = false;
  let lastServerPid = null;
  let lockHeld = false;
  let cleanupPromise;
  let signalHandlersInstalled = false;
  let signalCleanupStarted = false;
  let sigintHandler;
  let sigtermHandler;

  const lockPath = path.join(tempBase, "agy-live.lock");

  const markLocationVisited = (location) => {
    let directory = wsDirPosix;
    if (typeof location === "string" && location) directory = location.replaceAll("\\", "/");
    else if (location && typeof location === "object" && typeof location.directory === "string" && location.directory) {
      directory = location.directory.replaceAll("\\", "/");
    }
    visitedLocations.add(directory);
    return directory;
  };

  const sessionLocationQuery = (sessionID) => {
    const directory = sessionLocations.get(sessionID) ?? wsDirPosix;
    return locationQueryFor(directory);
  };

  const pushCleanupError = (message) => {
    if (!cleanupErrors.includes(message)) cleanupErrors.push(message);
  };

  const writeConfig = (extraConfig = {}) => {
    ensureProbeDirs();
    const pluginPackage = worktreePath.replaceAll("\\", "/");
    const config = { plugins: [{ package: pluginPackage }], ...(extraConfig && typeof extraConfig === "object" ? extraConfig : {}) };
    writeFileSync(path.join(configDir, "opencode.jsonc"), JSON.stringify(config, null, 2) + "\n");
  };

  const installCrossAuth = (crossAuthPath) => {
    const resolvedPath = path.resolve(crossAuthPath);
    let raw;
    try {
      raw = readFileSync(resolvedPath, "utf8");
    } catch (error) {
      throw new Error(`failed to read cross-auth file ${resolvedPath}: ${errorMessage(error)}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`cross-auth file is not valid JSON: ${resolvedPath}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("cross-auth file must contain a JSON object of provider auth entries");
    }
    assertNoDisallowedCrossAuthKeys(parsed);
    ensureProbeDirs();
    const authPath = path.join(dataDir, "auth.json");
    writeFileSync(authPath, JSON.stringify(parsed, null, 2) + "\n", { mode: 0o600 });
    return authPath;
  };

  const acquireLock = async (waitMs = 120000) => {
    if (lockHeld) return;
    mkdirSync(tempBase, { recursive: true });
    const deadline = Date.now() + Math.max(0, waitMs);
    for (;;) {
      try {
        writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }, null, 2) + "\n", { flag: "wx" });
        lockHeld = true;
        return;
      } catch (error) {
        if (!error || error.code !== "EEXIST") throw error;
      }
      const existing = readLockFile(lockPath);
      if (!existing) {
        const recheck = readLockFile(lockPath);
        if (!recheck) {
          try {
            unlinkSync(lockPath);
          } catch {}
        }
        if (Date.now() > deadline) throw new Error(`timed out waiting for isolated run lock at ${lockPath}`);
        continue;
      }
      if (!isProcessAlive(existing.pid)) {
        const recheck = readLockFile(lockPath);
        if (recheck && recheck.pid === existing.pid) {
          try {
            unlinkSync(lockPath);
          } catch {}
        }
        if (Date.now() > deadline) throw new Error(`timed out waiting for isolated run lock at ${lockPath}`);
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`timed out waiting for isolated run lock at ${lockPath} held by PID ${existing.pid}`);
      }
      await sleep(250);
    }
  };

  const releaseLock = () => {
    if (!lockHeld) return;
    lockHeld = false;
    try {
      const current = readLockFile(lockPath);
      if (!current || current.pid === process.pid) unlinkSync(lockPath);
    } catch {}
  };

  const verifyIsolation = () => {
    const debugResult = spawnSync(opencodeExe, ["debug", "paths"], {
      env: isolatedEnv,
      encoding: "utf8",
      shell: false,
      windowsHide: true,
    });
    if (debugResult.error) {
      return {
        verified: false,
        probeRoot,
        debugPaths: null,
        error: `opencode debug paths failed to run: ${debugResult.error.message}`,
      };
    }
    if (debugResult.status !== 0) {
      return {
        verified: false,
        probeRoot,
        debugPaths: null,
        error: `opencode debug paths exited with code ${debugResult.status}: ${truncate(debugResult.stderr || debugResult.stdout || "", 400)}`,
      };
    }
    const parsed = {};
    for (const line of (debugResult.stdout || "").split(/\r?\n/)) {
      const match = line.match(/^\s*(\S+)\s+(.+?)\s*$/);
      if (match) parsed[match[1].toLowerCase()] = match[2];
    }
    const debugPaths = {};
    const requiredKeys = ["data", "cache", "config", "state"];
    const checkedKeys = requiredKeys.concat(parsed.db !== undefined ? ["db"] : []);
    const escaping = [];
    for (const key of checkedKeys) {
      const value = parsed[key];
      if (!value) {
        escaping.push(`${key} (missing)`);
        continue;
      }
      debugPaths[key] = value;
      if (!isInsideDir(probeRoot, value)) escaping.push(`${key} (${value})`);
    }
    if (escaping.length > 0) {
      return {
        verified: false,
        probeRoot,
        debugPaths,
        error: `isolation check failed; debug paths escape ${probeRoot}: ${escaping.join(", ")}`,
      };
    }
    return { verified: true, probeRoot, debugPaths, error: null };
  };

  const isAlive = () => {
    if (!serverState) throw new Error("isolated server was not started");
    if (serverState.spawnError) throw new Error(`isolated server failed to start: ${serverState.spawnError.message}`);
    if (serverState.exited) {
      throw new Error(
        `isolated server exited unexpectedly (code=${serverState.exitInfo?.code ?? "null"}, signal=${serverState.exitInfo?.signal ?? "null"})`,
      );
    }
  };

  const api = async (method, urlPath, body, requestTimeoutMs = 20000) => {
    if (!serverState || serverState.port === undefined) {
      return { status: 0, ok: false, data: undefined, text: "isolated server was not started" };
    }
    const headers = { Authorization: authHeader };
    const init = { method, headers, signal: AbortSignal.timeout(requestTimeoutMs) };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${serverState.port}${urlPath}`, init);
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

  const rpc = async (method, input = {}, requestTimeoutMs = 20000) => {
    const res = await api("POST", `/api/rpc/agy-client/${encodeURIComponent(method)}?${defaultLocationQuery}`, { input }, requestTimeoutMs);
    const failure = detectRpcFailure(res);
    if (failure) throw new Error(`AgyRpc.${method} failed: ${failure}`);
    if (res.status !== 200) throw new Error(`AgyRpc.${method} returned HTTP ${res.status}`);
    const output = unwrapRpcOutput(res.data);
    return { res, output };
  };

  const waitForPlugin = async (pluginTimeoutMs = 20000) => {
    const pluginPath = `/api/plugin?${defaultLocationQuery}`;
    const pluginDeadline = Date.now() + pluginTimeoutMs;
    let lastPluginStatus;
    let lastPluginText = "";
    while (Date.now() < pluginDeadline) {
      isAlive();
      markLocationVisited(wsDirPosix);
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
          return { loaded: true, matched: summarizePluginEntry(match), entry: match };
        }
      }
      await sleep(300);
    }
    throw new Error(
      `timed out waiting for plugin opencode-agy-client to load (last HTTP ${lastPluginStatus ?? "none"}${lastPluginText ? `: ${truncate(lastPluginText, 300)}` : ""})`,
    );
  };

  const waitForModels = async (modelsTimeoutMs = 30000) => {
    const modelPath = `/api/model?${defaultLocationQuery}`;
    const fetchModels = async () => {
      isAlive();
      markLocationVisited(wsDirPosix);
      const res = await api("GET", modelPath);
      if (!res.ok) return { res, totalReturned: 0, ids: [], models: [], allModels: [] };
      const extracted = extractAgyModelIds(res.data);
      return { res, ...extracted };
    };
    let modelFetch = await fetchModels();
    let retried = false;
    const modelDeadline = Date.now() + modelsTimeoutMs;
    while (modelFetch.ids.length === 0 && Date.now() < modelDeadline) {
      retried = true;
      await sleep(500);
      modelFetch = await fetchModels();
    }
    if (!modelFetch.res.ok) {
      throw new Error(`GET /api/model failed: HTTP ${modelFetch.res.status}${modelFetch.res.text ? `: ${truncate(modelFetch.res.text, 400)}` : ""}`);
    }
    if (modelFetch.ids.length === 0) throw new Error("GET /api/model returned 0 agy-client models");
    return { ...modelFetch, retried };
  };

  const createSession = async ({ title, model, agent, location, permissions } = {}) => {
    const directory = markLocationVisited(location);
    isAlive();
    const payload = {
      location: { directory },
      title: title ?? "[TEST] agy-client live verify",
      ...(model !== undefined ? { model } : {}),
      ...(agent !== undefined ? { agent } : {}),
      ...(Array.isArray(permissions) && permissions.length > 0 ? { permissions } : {}),
    };
    const res = await api("POST", "/api/session", payload);
    if (!res.ok) {
      throw new Error(`POST /api/session failed: HTTP ${res.status}${res.text ? `: ${truncate(res.text, 500)}` : ""}`);
    }
    const sessionID = res.data?.data?.id ?? res.data?.id;
    if (typeof sessionID !== "string" || !sessionID) {
      throw new Error("POST /api/session response did not include a session id");
    }
    createdSessionIDs.add(sessionID);
    pendingSessionIDs.add(sessionID);
    sessionLocations.set(sessionID, directory);
    return sessionID;
  };

  const deleteSession = async (sessionID) => {
    const res = await api("DELETE", `/api/session/${encodeURIComponent(sessionID)}`, undefined, 20000);
    lastSessionDeleteStatus = res.status;
    const deleted = is2xx(res.status) || res.status === 404;
    if (deleted) pendingSessionIDs.delete(sessionID);
    return { ...res, deleted };
  };

  const listSessions = async (query = {}) => {
    const qs = buildQueryString(query);
    const res = await api("GET", `/api/session${qs ? `?${qs}` : ""}`);
    if (!res.ok) {
      throw new Error(`GET /api/session failed: HTTP ${res.status}${res.text ? `: ${truncate(res.text, 500)}` : ""}`);
    }
    return { res, sessions: extractList(res.data, ["data", "sessions", "items"]) };
  };

  const switchModel = async (sessionID, modelRef) => {
    const res = await api("POST", `/api/session/${encodeURIComponent(sessionID)}/model`, { model: modelRef });
    if (!is2xx(res.status)) {
      throw new Error(`POST /api/session/:id/model failed: HTTP ${res.status}${res.text ? `: ${truncate(res.text, 500)}` : ""}`);
    }
    return res;
  };

  const sendPrompt = async (sessionID, payload) => {
    const body = typeof payload === "string" ? { text: payload } : (payload ?? {});
    const res = await api("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, body);
    if (!is2xx(res.status)) {
      throw new Error(`POST /api/session/:id/prompt failed: HTTP ${res.status}${res.text ? `: ${truncate(res.text, 500)}` : ""}`);
    }
    return res;
  };

  const sendCommand = async (sessionID, name, text = "") => {
    const res = await api("POST", `/api/session/${encodeURIComponent(sessionID)}/command`, { name, text });
    if (!is2xx(res.status)) {
      throw new Error(`POST /api/session/:id/command failed: HTTP ${res.status}${res.text ? `: ${truncate(res.text, 500)}` : ""}`);
    }
    return res;
  };

  const compactSession = async (sessionID) => {
    const res = await api("POST", `/api/session/${encodeURIComponent(sessionID)}/compact`, {});
    if (!is2xx(res.status)) {
      throw new Error(`POST /api/session/:id/compact failed: HTTP ${res.status}${res.text ? `: ${truncate(res.text, 500)}` : ""}`);
    }
    return res;
  };

  const forkSession = async (sessionID) => {
    const res = await api("POST", `/api/session/${encodeURIComponent(sessionID)}/fork`, {});
    if (!is2xx(res.status)) {
      throw new Error(`POST /api/session/:id/fork failed: HTTP ${res.status}${res.text ? `: ${truncate(res.text, 500)}` : ""}`);
    }
    const forkedID = res.data?.data?.id ?? res.data?.id;
    if (typeof forkedID !== "string" || !forkedID) {
      throw new Error("POST /api/session/:id/fork response did not include a session id");
    }
    createdSessionIDs.add(forkedID);
    pendingSessionIDs.add(forkedID);
    sessionLocations.set(forkedID, sessionLocations.get(sessionID) ?? wsDirPosix);
    return forkedID;
  };

  const waitForSession = async (sessionID, waitTimeoutMs = timeoutMs) => {
    markLocationVisited(sessionLocations.get(sessionID));
    const waitRes = await api("POST", `/api/experimental/session/${encodeURIComponent(sessionID)}/wait`, undefined, waitTimeoutMs);
    if (!is2xx(waitRes.status)) {
      const detail =
        waitRes.status === 0
          ? `request failed or timed out after ${waitTimeoutMs} ms: ${truncate(waitRes.text, 400)}`
          : `HTTP ${waitRes.status}${waitRes.text ? `: ${truncate(waitRes.text, 500)}` : ""}`;
      throw new Error(`POST /api/experimental/session/:id/wait failed: ${detail}`);
    }
    return waitRes;
  };

  const getMessages = async (sessionID, limit = 20) => {
    const res = await api("GET", `/api/session/${encodeURIComponent(sessionID)}/message?limit=${encodeURIComponent(String(limit))}&order=desc`);
    if (!res.ok) {
      throw new Error(`GET /api/session/:id/message failed: HTTP ${res.status}${res.text ? `: ${truncate(res.text, 500)}` : ""}`);
    }
    return extractList(res.data, ["data", "items"]);
  };

  const listPermissions = async (sessionID) => {
    const res = await api("GET", `/api/session/${encodeURIComponent(sessionID)}/permission`);
    if (res.ok) return extractList(res.data, ["data", "permissions", "requests", "items"]);
    if (res.status === 404 || res.status === 405) {
      const fallbackRes = await api("GET", `/api/permission/request?${sessionLocationQuery(sessionID)}`);
      if (fallbackRes.ok) {
        return filterSessionEntries(extractList(fallbackRes.data, ["data", "permissions", "requests", "items"]), sessionID);
      }
      if (fallbackRes.status === 404 || fallbackRes.status === 405) return [];
      throw new Error(`GET /api/permission/request failed: HTTP ${fallbackRes.status}${fallbackRes.text ? `: ${truncate(fallbackRes.text, 500)}` : ""}`);
    }
    throw new Error(`GET /api/session/:id/permission failed: HTTP ${res.status}${res.text ? `: ${truncate(res.text, 500)}` : ""}`);
  };

  const replyPermission = async (sessionID, requestID, decision = "once", message) => {
    const body = { decision, ...(message ? { message } : {}) };
    const res = await api("POST", `/api/session/${encodeURIComponent(sessionID)}/permission/${encodeURIComponent(requestID)}/reply`, body);
    if (!is2xx(res.status)) {
      throw new Error(`POST /api/session/:id/permission/:requestID/reply failed: HTTP ${res.status}${res.text ? `: ${truncate(res.text, 500)}` : ""}`);
    }
    return res;
  };

  const listForms = async (sessionID) => {
    const res = await api("GET", `/api/session/${encodeURIComponent(sessionID)}/form`);
    if (res.ok) return extractList(res.data, ["data", "forms", "requests", "items"]);
    if (res.status === 404 || res.status === 405) {
      const fallbackRes = await api("GET", `/api/form?${sessionLocationQuery(sessionID)}`);
      if (fallbackRes.ok) {
        return filterSessionEntries(extractList(fallbackRes.data, ["data", "forms", "requests", "items"]), sessionID);
      }
      if (fallbackRes.status === 404 || fallbackRes.status === 405) return [];
      throw new Error(`GET /api/form failed: HTTP ${fallbackRes.status}${fallbackRes.text ? `: ${truncate(fallbackRes.text, 500)}` : ""}`);
    }
    throw new Error(`GET /api/session/:id/form failed: HTTP ${res.status}${res.text ? `: ${truncate(res.text, 500)}` : ""}`);
  };

  const replyForm = async (sessionID, formID, answer) => {
    const res = await api("POST", `/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(formID)}/reply`, { answer });
    if (!is2xx(res.status)) {
      throw new Error(`POST /api/session/:id/form/:formID/reply failed: HTTP ${res.status}${res.text ? `: ${truncate(res.text, 500)}` : ""}`);
    }
    return res;
  };

  const startInteractiveWatcher = ({ sessionID, onPermission, onForm, pollIntervalMs = 300 }) => {
    const permissionsObserved = [];
    const formsObserved = [];
    const seenPermissions = new Set();
    const seenForms = new Set();
    let active = true;
    let wakePoll;

    const waitForNextPoll = (ms) =>
      new Promise((resolve) => {
        const timer = setTimeout(() => {
          wakePoll = undefined;
          resolve();
        }, ms);
        wakePoll = () => {
          clearTimeout(timer);
          wakePoll = undefined;
          resolve();
        };
      });

    const handlePermission = async (request) => {
      const id = entityId(request);
      if (!id || seenPermissions.has(id)) return;
      seenPermissions.add(id);
      const record = {
        ...(request && typeof request === "object" && !Array.isArray(request) ? request : {}),
        id,
        request,
        decision: null,
        replied: false,
      };
      permissionsObserved.push(record);
      if (typeof onPermission !== "function") return;
      const reply = async (decision = "once", message) => {
        if (record.replied) return record.replyResult;
        const res = await replyPermission(sessionID, id, decision, message);
        record.replied = true;
        record.decision = decision;
        record.replyStatus = res.status;
        record.replyResult = res;
        return res;
      };
      try {
        const result = await onPermission(request, {
          harness,
          sessionID,
          id,
          reply,
          replyPermission: (decision, message) => reply(decision, message),
        });
        if (!record.replied) {
          const normalized = normalizePermissionReply(result);
          if (normalized) await reply(normalized.decision, normalized.message);
        }
      } catch (error) {
        record.error = errorMessage(error);
      }
    };

    const handleForm = async (request) => {
      const id = entityId(request);
      if (!id || seenForms.has(id)) return;
      seenForms.add(id);
      const record = {
        ...(request && typeof request === "object" && !Array.isArray(request) ? request : {}),
        id,
        request,
        answer: undefined,
        replied: false,
      };
      formsObserved.push(record);
      if (typeof onForm !== "function") return;
      const submit = async (answer) => {
        if (record.replied) return record.replyResult;
        const res = await replyForm(sessionID, id, answer);
        record.replied = true;
        record.answer = answer;
        record.replyStatus = res.status;
        record.replyResult = res;
        return res;
      };
      try {
        const result = await onForm(request, {
          harness,
          sessionID,
          id,
          answer: submit,
          reply: submit,
          replyForm: (answer) => submit(answer),
        });
        if (!record.replied && result !== undefined) {
          const answer =
            result && typeof result === "object" && !Array.isArray(result) && Object.prototype.hasOwnProperty.call(result, "answer")
              ? result.answer
              : result;
          await submit(answer);
        }
      } catch (error) {
        record.error = errorMessage(error);
      }
    };

    const loop = (async () => {
      while (active) {
        try {
          const permissions = await listPermissions(sessionID);
          for (const request of permissions) {
            if (!active) break;
            await handlePermission(request);
          }
        } catch {}
        if (!active) break;
        try {
          const forms = await listForms(sessionID);
          for (const form of forms) {
            if (!active) break;
            await handleForm(form);
          }
        } catch {}
        if (!active) break;
        await waitForNextPoll(pollIntervalMs);
      }
    })();

    const stop = async () => {
      active = false;
      if (wakePoll) wakePoll();
      await loop.catch(() => {});
    };

    return { stop, permissionsObserved, formsObserved };
  };

  const runTurn = async (sessionID, promptPayload, runOptions = {}) => {
    const turnTimeoutMs = runOptions.timeoutMs ?? timeoutMs;
    const turnPaceMs = runOptions.paceMs ?? paceMs;
    const hasInteractiveHandler = typeof runOptions.onPermission === "function" || typeof runOptions.onForm === "function";
    const watcher = hasInteractiveHandler
      ? startInteractiveWatcher({
          sessionID,
          onPermission: runOptions.onPermission,
          onForm: runOptions.onForm,
          pollIntervalMs: runOptions.pollIntervalMs ?? 300,
        })
      : null;
    let waitRes;
    try {
      await sendPrompt(sessionID, promptPayload);
      waitRes = await waitForSession(sessionID, turnTimeoutMs);
    } finally {
      if (watcher) await watcher.stop();
    }
    const messages = await getMessages(sessionID, runOptions.messageLimit ?? 20);
    const assistant = latestMessage(messages, "assistant");
    const idle = latestMessage(messages, "idle");
    const reply = extractAssistantText(assistant);
    if (typeof turnPaceMs === "number" && turnPaceMs > 0) await sleep(turnPaceMs);
    return {
      assistant,
      idle,
      reply,
      messages,
      permissionsObserved: watcher ? watcher.permissionsObserved : [],
      formsObserved: watcher ? watcher.formsObserved : [],
      waitStatus: waitRes.status,
    };
  };

  const installSignalHandlers = () => {
    if (signalHandlersInstalled) return;
    signalHandlersInstalled = true;
    const makeHandler = (exitCode) => () => {
      if (signalCleanupStarted) return;
      signalCleanupStarted = true;
      cleanup()
        .catch(() => {})
        .finally(() => process.exit(exitCode));
    };
    sigintHandler = makeHandler(130);
    sigtermHandler = makeHandler(143);
    process.on("SIGINT", sigintHandler);
    process.on("SIGTERM", sigtermHandler);
  };

  const removeSignalHandlers = () => {
    if (!signalHandlersInstalled) return;
    signalHandlersInstalled = false;
    if (sigintHandler) process.removeListener("SIGINT", sigintHandler);
    if (sigtermHandler) process.removeListener("SIGTERM", sigtermHandler);
    sigintHandler = undefined;
    sigtermHandler = undefined;
  };

  const startServer = async () => {
    if (serverState && !serverState.exited) throw new Error("isolated server is already running");
    if (useLock) await acquireLock();
    ensureProbeDirs();
    if (!existsSync(path.join(configDir, "opencode.jsonc"))) writeConfig();
    const port = await getFreeLoopbackPort();
    const proc = spawn(opencodeExe, ["serve", "--port", String(port)], {
      env: isolatedEnv,
      cwd: wsDir,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const state = {
      proc,
      port,
      spawnError: undefined,
      exited: false,
      exitInfo: null,
      stdoutTail: "",
      stderrTail: "",
    };
    serverState = state;
    anyServerStarted = true;
    lastServerPid = proc.pid ?? null;
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    proc.stdout.on("data", (chunk) => {
      state.stdoutTail = appendTail(state.stdoutTail, stdoutDecoder.write(chunk));
    });
    proc.stderr.on("data", (chunk) => {
      state.stderrTail = appendTail(state.stderrTail, stderrDecoder.write(chunk));
    });
    proc.on("error", (error) => {
      state.spawnError = error;
      state.exited = true;
    });
    proc.on("exit", (code, signal) => {
      state.exited = true;
      state.exitInfo = { code, signal };
    });
    installSignalHandlers();
    return { port, pid: proc.pid ?? null };
  };

  const stopServer = async () => {
    const state = serverState;
    if (!state) return { stopped: true, pid: null };
    const pid = state.proc.pid;
    if (!state.exited) {
      if (process.platform === "win32") {
        if (pid) {
          spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { encoding: "utf8", shell: false, windowsHide: true });
        }
      } else if (pid) {
        try {
          state.proc.kill("SIGTERM");
        } catch {}
        const termDeadline = Date.now() + 3000;
        while (!state.exited && Date.now() < termDeadline) await sleep(100);
        if (!state.exited) {
          try {
            state.proc.kill("SIGKILL");
          } catch {}
        }
      }
      const stopDeadline = Date.now() + 5000;
      while (!state.exited && Date.now() < stopDeadline) await sleep(100);
      if (!state.exited) {
        const error = `isolated server PID ${pid ?? "unknown"} did not exit after stop request`;
        pushCleanupError(error);
        return { stopped: false, pid: pid ?? null, error };
      }
    }
    return { stopped: true, pid: pid ?? null };
  };

  const restartServer = async () => {
    const stopResult = await stopServer();
    if (!stopResult.stopped) {
      throw new Error(`cannot restart isolated server: ${stopResult.error ?? "stop failed"}`);
    }
    await startServer();
    return await waitForPlugin();
  };

  const getServerLogTail = () => {
    if (!serverState) return "";
    const parts = [];
    if (serverState.stdoutTail) parts.push(`[stdout]\n${serverState.stdoutTail}`);
    if (serverState.stderrTail) parts.push(`[stderr]\n${serverState.stderrTail}`);
    return redact(parts.join("\n"));
  };

  const runCleanup = async () => {
    let sessionDeleted = createdSessionIDs.size === 0 ? null : true;
    let locationEvicted = visitedLocations.size === 0 ? null : true;
    let serverStopped = true;
    let probeRootRemoved = false;
    try {
      if (pendingSessionIDs.size > 0) {
        if (serverState && serverState.port !== undefined) {
          for (const sid of [...pendingSessionIDs]) {
            const deleteRes = await api("DELETE", `/api/session/${encodeURIComponent(sid)}`, undefined, 20000);
            lastSessionDeleteStatus = deleteRes.status;
            if (is2xx(deleteRes.status) || deleteRes.status === 404) {
              pendingSessionIDs.delete(sid);
            } else {
              sessionDeleted = false;
              pushCleanupError(`DELETE session failed: HTTP ${deleteRes.status}${deleteRes.text ? `: ${truncate(deleteRes.text, 300)}` : ""}`);
            }
          }
          if (pendingSessionIDs.size > 0) sessionDeleted = false;
        } else {
          sessionDeleted = false;
          pushCleanupError("cannot delete session because the isolated server was not started");
        }
      }

      if (visitedLocations.size > 0) {
        const pendingLocations = [...visitedLocations].filter((directory) => !evictedLocations.has(directory));
        if (serverState && serverState.port !== undefined) {
          for (const directory of pendingLocations) {
            const evictRes = await api("DELETE", `/api/debug/location?${locationQueryFor(directory)}`, undefined, 20000);
            lastLocationEvictStatus = evictRes.status;
            if (is2xx(evictRes.status)) {
              evictedLocations.add(directory);
            } else {
              pushCleanupError(`DELETE location failed: HTTP ${evictRes.status}${evictRes.text ? `: ${truncate(evictRes.text, 300)}` : ""}`);
            }
          }
          locationEvicted = [...visitedLocations].every((directory) => evictedLocations.has(directory));
        } else {
          locationEvicted = false;
          pushCleanupError("cannot evict location because the isolated server was not started");
        }
      }

      const stopResult = await stopServer();
      serverStopped = stopResult.stopped;

      releaseLock();

      for (let attempt = 0; attempt < 8; attempt += 1) {
        try {
          rmSync(probeRoot, { recursive: true, force: true });
        } catch {}
        if (!existsSync(probeRoot)) break;
        if (attempt < 7) await sleep(500);
      }
      if (existsSync(probeRoot)) {
        probeRootRemoved = false;
        pushCleanupError(`probe root still exists after cleanup: ${probeRoot}`);
      } else {
        probeRootRemoved = true;
      }
    } catch (error) {
      pushCleanupError(errorMessage(error));
    } finally {
      removeSignalHandlers();
    }

    return {
      sessionDeleted,
      sessionDeleteStatus: lastSessionDeleteStatus,
      locationEvicted,
      locationEvictStatus: lastLocationEvictStatus,
      serverStarted: anyServerStarted,
      serverPid: lastServerPid,
      serverStopped,
      probeRootRemoved,
      errors: [...cleanupErrors],
      sessions: [...createdSessionIDs],
      locations: [...visitedLocations],
    };
  };

  const cleanup = async () => {
    if (!cleanupPromise) cleanupPromise = runCleanup();
    return await cleanupPromise;
  };

  const harness = {
    worktreePath,
    probeRoot,
    wsDir,
    wsDirPosix,
    locationQuery: defaultLocationQuery,
    opencodeExe,
    isolatedEnv,
    get port() {
      return serverState?.port ?? null;
    },
    get apiBase() {
      return serverState?.port !== undefined ? `http://127.0.0.1:${serverState.port}` : null;
    },
    get serverPid() {
      return lastServerPid;
    },
    get serverStarted() {
      return anyServerStarted;
    },
    redact,
    registerSecret,
    writeConfig,
    installCrossAuth,
    acquireLock,
    releaseLock,
    verifyIsolation,
    startServer,
    stopServer,
    restartServer,
    isAlive,
    api,
    rpc,
    waitForPlugin,
    waitForModels,
    createSession,
    deleteSession,
    listSessions,
    switchModel,
    sendPrompt,
    sendCommand,
    compactSession,
    forkSession,
    waitForSession,
    getMessages,
    listPermissions,
    replyPermission,
    listForms,
    replyForm,
    startInteractiveWatcher,
    runTurn,
    getServerLogTail,
    cleanup,
  };

  return harness;
}
