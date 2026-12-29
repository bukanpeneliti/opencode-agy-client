import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

const LOG_TAIL_LIMIT = 16384;
const LOCK_FRESH_FILE_MS = 2000;
const LOCK_RETRY_MS = 250;

export function truncate(text, maxLength = 500) {
  const value = typeof text === "string" ? text : String(text ?? "");
  return value.length > maxLength ? `${value.slice(0, maxLength)}...` : value;
}

export function samePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export function gitCmd() {
  return process.platform === "win32" ? "git.exe" : "git";
}

export function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function deleteEnvKeys(env, keys, platform = process.platform) {
  if (platform === "win32") {
    const targets = new Set(keys.map((key) => key.toLowerCase()));
    for (const key of Object.keys(env)) {
      if (targets.has(key.toLowerCase())) delete env[key];
    }
    return;
  }
  for (const key of keys) delete env[key];
}

export function findNpmCli() {
  const binDir = path.dirname(process.execPath);
  const candidates = [
    path.join(binDir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(binDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  for (const dir of (process.env.PATH || "").split(path.delimiter).filter(Boolean)) {
    candidates.push(path.join(dir, "node_modules", "npm", "bin", "npm-cli.js"));
  }
  return candidates.find((candidate) => existsSync(candidate));
}

export function runSync(cmd, args, options = {}) {
  return spawnSync(cmd, args, { encoding: "utf8", shell: false, windowsHide: true, ...options });
}

// Run npm-cli.js through node directly so shell stays false (Windows .cmd EINVAL guard).
export function runNpm(npmArgs, options = {}) {
  const npmCli = findNpmCli();
  if (npmCli) return runSync(process.execPath, [npmCli, ...npmArgs], options);
  if (process.platform === "win32") {
    return {
      status: null,
      error: Object.assign(new Error("npm-cli.js not found beside node or on PATH (cannot invoke npm.cmd with shell: false)"), { code: "ENOENT" }),
      stdout: "",
      stderr: "",
    };
  }
  return runSync("npm", npmArgs, options);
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
  const pathCandidates = values.filter((value) => value.includes("/") || value.includes("\\") || value.includes(":"));
  if (pathCandidates.length > 0) {
    if (typeof worktreePath !== "string" || !worktreePath.trim()) return false;
    return pathCandidates.some((candidate) => {
      let target = candidate;
      if (/^file:\/\//i.test(candidate)) {
        try {
          target = fileURLToPath(candidate);
        } catch {
          return false;
        }
      }
      return samePath(target, worktreePath);
    });
  }
  return values.some((value) => value.trim().toLowerCase() === "opencode-agy-client");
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

function lockFileStat(lockPath) {
  try {
    const info = statSync(lockPath);
    return { exists: true, isFile: info.isFile(), size: info.size, mtimeMs: info.mtimeMs };
  } catch (error) {
    if (error && error.code === "ENOENT") return { exists: false, isFile: false, size: 0, mtimeMs: 0 };
    return { exists: true, isFile: false, size: 0, mtimeMs: 0 };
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

  const ensureProbeDirs = () => {
    for (const dir of [configDir, dataDir, cacheDir, stateDir, wsDir]) {
      mkdirSync(dir, { recursive: true });
    }
  };
  ensureProbeDirs();

  const redactedSecrets = new Set();
  const addRedactedSecret = (secret) => {
    if (typeof secret === "string" && secret.length > 0) {
      redactedSecrets.add(secret);
    }
  };

  const redact = (text) => {
    let out = String(text ?? "");
    const secrets = [password, ...redactedSecrets]
      .filter((value) => typeof value === "string" && value.length > 0)
      .sort((a, b) => b.length - a.length);
    for (const secret of secrets) out = out.split(secret).join("[REDACTED]");
    out = out.replace(/Basic [A-Za-z0-9+/=]{8,}/g, "Basic [REDACTED]");
    out = out.replace(/Bearer [A-Za-z0-9._~+/=-]{8,}/g, "Bearer [REDACTED]");
    out = out.replace(/(OPENCODE_PASSWORD\s*[=:]\s*)\S+/gi, "$1[REDACTED]");
    return out;
  };

  const isolatedEnv = { ...process.env };
  deleteEnvKeys(isolatedEnv, [
    "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT", "OPENCODE_DB",
    "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS",
    "OPENCODE_AGY_QUOTA_BRIDGE_PORT", "OPENCODE_AGY_QUOTA_BRIDGE_TOKEN",
  ]);
  deleteEnvKeys(isolatedEnv, ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "OPENCODE_PASSWORD"]);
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

  const acquireLock = async (waitMs = 120000) => {
    if (lockHeld) return;
    mkdirSync(tempBase, { recursive: true });
    const deadline = Date.now() + Math.max(0, waitMs);
    const waitOrThrow = async (message) => {
      if (Date.now() >= deadline) throw new Error(message);
      await sleep(LOCK_RETRY_MS);
    };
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
        const state = lockFileStat(lockPath);
        const freshEmptyLock = state.exists
          && state.isFile
          && state.size === 0
          && Math.abs(Date.now() - state.mtimeMs) < LOCK_FRESH_FILE_MS;
        if (freshEmptyLock) {
          await waitOrThrow(`timed out waiting for isolated run lock at ${lockPath}`);
          continue;
        }
        const recheck = readLockFile(lockPath);
        if (!recheck) {
          let removed = false;
          try {
            unlinkSync(lockPath);
            removed = true;
          } catch {}
          if (removed) continue;
        }
        await waitOrThrow(`timed out waiting for isolated run lock at ${lockPath}`);
        continue;
      }
      if (!isProcessAlive(existing.pid)) {
        const recheck = readLockFile(lockPath);
        if (recheck && recheck.pid === existing.pid) {
          let removed = false;
          try {
            unlinkSync(lockPath);
            removed = true;
          } catch {}
          if (removed) continue;
        }
        await waitOrThrow(`timed out waiting for isolated run lock at ${lockPath}`);
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`timed out waiting for isolated run lock at ${lockPath} held by PID ${existing.pid}`);
      }
      await sleep(LOCK_RETRY_MS);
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
    const debugResult = runSync(opencodeExe, ["debug", "paths"], { env: isolatedEnv });
    const fail = (error, debugPaths = null) => ({ verified: false, probeRoot, debugPaths, error });
    if (debugResult.error) return fail(`opencode debug paths failed to run: ${debugResult.error.message}`);
    if (debugResult.status !== 0) {
      return fail(`opencode debug paths exited with code ${debugResult.status}: ${truncate(debugResult.stderr || debugResult.stdout || "", 400)}`);
    }
    const parsed = {};
    for (const line of (debugResult.stdout || "").split(/\r?\n/)) {
      const match = line.match(/^\s*(\S+)\s+(.+?)\s*$/);
      if (match) parsed[match[1].toLowerCase()] = match[2];
    }
    const debugPaths = {};
    const escaping = [];
    for (const key of [...["data", "cache", "config", "state"], ...(parsed.db !== undefined ? ["db"] : [])]) {
      const value = parsed[key];
      if (!value) {
        escaping.push(`${key} (missing)`);
        continue;
      }
      debugPaths[key] = value;
      if (!isInsideDir(probeRoot, value)) escaping.push(`${key} (${value})`);
    }
    if (escaping.length > 0) return fail(`isolation check failed; debug paths escape ${probeRoot}: ${escaping.join(", ")}`, debugPaths);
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

  const httpFailure = (label, res, maxLength = 500) => `${label} failed: HTTP ${res.status}${res.text ? `: ${truncate(res.text, maxLength)}` : ""}`;
  const require2xx = (label, res, maxLength = 500) => { if (!is2xx(res.status)) throw new Error(httpFailure(label, res, maxLength)); return res; };
  const sessionPost = (sessionID, suffix, body) => api("POST", `/api/session/${encodeURIComponent(sessionID)}/${suffix}`, body);
  const sessionIdFrom = (res, label) => {
    const id = res.data?.data?.id ?? res.data?.id;
    if (typeof id !== "string" || !id) throw new Error(`${label} response did not include a session id`);
    return id;
  };
  const trackSession = (sessionID, directory) => { createdSessionIDs.add(sessionID); pendingSessionIDs.add(sessionID); sessionLocations.set(sessionID, directory); };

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
    if (!modelFetch.res.ok) throw new Error(httpFailure("GET /api/model", modelFetch.res, 400));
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
    const res = require2xx("POST /api/session", await api("POST", "/api/session", payload));
    const sessionID = sessionIdFrom(res, "POST /api/session");
    trackSession(sessionID, directory);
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
    const res = require2xx("GET /api/session", await api("GET", `/api/session${qs ? `?${qs}` : ""}`));
    return { res, sessions: extractList(res.data, ["data", "sessions", "items"]) };
  };

  const switchModel = async (sessionID, modelRef) =>
    require2xx("POST /api/session/:id/model", await sessionPost(sessionID, "model", { model: modelRef }));

  const sendPrompt = async (sessionID, payload) => {
    const body = typeof payload === "string" ? { text: payload } : (payload ?? {});
    return require2xx("POST /api/session/:id/prompt", await sessionPost(sessionID, "prompt", body));
  };

  const sendCommand = async (sessionID, name, text = "") =>
    require2xx("POST /api/session/:id/command", await sessionPost(sessionID, "command", { name, text }));

  const compactSession = async (sessionID) =>
    require2xx("POST /api/session/:id/compact", await sessionPost(sessionID, "compact", {}));

  const forkSession = async (sessionID) => {
    const res = require2xx("POST /api/session/:id/fork", await sessionPost(sessionID, "fork", {}));
    const forkedID = sessionIdFrom(res, "POST /api/session/:id/fork");
    trackSession(forkedID, sessionLocations.get(sessionID) ?? wsDirPosix);
    return forkedID;
  };

  const waitForSession = async (sessionID, waitTimeoutMs = timeoutMs) => {
    markLocationVisited(sessionLocations.get(sessionID));
    const waitRes = await api("POST", `/api/experimental/session/${encodeURIComponent(sessionID)}/wait`, undefined, waitTimeoutMs);
    if (!is2xx(waitRes.status)) {
      const label = "POST /api/experimental/session/:id/wait";
      if (waitRes.status === 0) {
        throw new Error(`${label} failed: request failed or timed out after ${waitTimeoutMs} ms: ${truncate(waitRes.text, 400)}`);
      }
      throw new Error(httpFailure(label, waitRes));
    }
    return waitRes;
  };

  const getMessages = async (sessionID, limit = 20) => {
    const res = require2xx(
      "GET /api/session/:id/message",
      await api("GET", `/api/session/${encodeURIComponent(sessionID)}/message?limit=${encodeURIComponent(String(limit))}&order=desc`),
    );
    return extractList(res.data, ["data", "items"]);
  };

  const listSessionOrGlobal = async (sessionID, kind, plural) => {
    const res = await api("GET", `/api/session/${encodeURIComponent(sessionID)}/${kind}`);
    if (res.ok) return extractList(res.data, ["data", plural, "requests", "items"]);
    if (res.status !== 404 && res.status !== 405) throw new Error(httpFailure(`GET /api/session/:id/${kind}`, res));
    const globalPath = kind === "permission" ? "/api/permission/request" : "/api/form";
    const fallbackRes = await api("GET", `${globalPath}?${sessionLocationQuery(sessionID)}`);
    if (fallbackRes.ok) return filterSessionEntries(extractList(fallbackRes.data, ["data", plural, "requests", "items"]), sessionID);
    if (fallbackRes.status === 404 || fallbackRes.status === 405) return [];
    throw new Error(httpFailure(`GET ${globalPath}`, fallbackRes));
  };
  const listPermissions = (sessionID) => listSessionOrGlobal(sessionID, "permission", "permissions");
  const listForms = (sessionID) => listSessionOrGlobal(sessionID, "form", "forms");

  const replyPermission = async (sessionID, requestID, decision = "once", message) => {
    const body = { decision, ...(message ? { message } : {}) };
    return require2xx(
      "POST /api/session/:id/permission/:requestID/reply",
      await sessionPost(sessionID, `permission/${encodeURIComponent(requestID)}/reply`, body),
    );
  };

  const replyForm = async (sessionID, formID, answer) =>
    require2xx(
      "POST /api/session/:id/form/:formID/reply",
      await sessionPost(sessionID, `form/${encodeURIComponent(formID)}/reply`, { answer }),
    );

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

    const makeHandler = ({ seen, observed, initial, field, defaultValue, callback, respond, context, autoReply }) => async (request) => {
      const id = entityId(request);
      if (!id || seen.has(id)) return;
      seen.add(id);
      const record = { ...(request && typeof request === "object" && !Array.isArray(request) ? request : {}), id, request, ...initial, replied: false };
      observed.push(record);
      if (typeof callback !== "function") return;
      const send = async (value = defaultValue, extra) => {
        if (record.replied) return record.replyResult;
        const res = await respond(id, value, extra);
        record.replied = true;
        record[field] = value;
        record.replyStatus = res.status;
        record.replyResult = res;
        return res;
      };
      try {
        const result = await callback(request, context(id, send));
        if (!record.replied) await autoReply(result, send);
      } catch (error) {
        record.error = errorMessage(error);
      }
    };

    const handlePermission = makeHandler({
      seen: seenPermissions,
      observed: permissionsObserved,
      initial: { decision: null },
      field: "decision",
      defaultValue: "once",
      callback: onPermission,
      respond: (id, decision, message) => replyPermission(sessionID, id, decision, message),
      context: (id, send) => ({ harness, sessionID, id, reply: send, replyPermission: (decision, message) => send(decision, message) }),
      autoReply: async (result, send) => {
        const normalized = normalizePermissionReply(result);
        if (normalized) await send(normalized.decision, normalized.message);
      },
    });

    const handleForm = makeHandler({
      seen: seenForms,
      observed: formsObserved,
      initial: { answer: undefined },
      field: "answer",
      callback: onForm,
      respond: (id, answer) => replyForm(sessionID, id, answer),
      context: (id, send) => ({ harness, sessionID, id, answer: send, reply: send, replyForm: (answer) => send(answer) }),
      autoReply: async (result, send) => {
        if (result === undefined) return;
        const answer =
          result && typeof result === "object" && !Array.isArray(result) && Object.prototype.hasOwnProperty.call(result, "answer")
            ? result.answer
            : result;
        await send(answer);
      },
    });

    const loop = (async () => {
      while (active) {
        for (const [list, handle] of [[listPermissions, handlePermission], [listForms, handleForm]]) {
          try {
            for (const request of await list(sessionID)) {
              if (!active) break;
              await handle(request);
            }
          } catch {}
          if (!active) break;
        }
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
    for (const [stream, key] of [[proc.stdout, "stdoutTail"], [proc.stderr, "stderrTail"]]) {
      const decoder = new StringDecoder("utf8");
      stream.on("data", (chunk) => { state[key] = appendTail(state[key], decoder.write(chunk)); });
    }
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
        if (pid) runSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"]);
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
    if (!stopResult.stopped) throw new Error(`cannot restart isolated server: ${stopResult.error ?? "stop failed"}`);
    await startServer();
    return await waitForPlugin();
  };

  const getServerLogTail = () => {
    if (!serverState) return "";
    const parts = [serverState.stdoutTail && `[stdout]\n${serverState.stdoutTail}`, serverState.stderrTail && `[stderr]\n${serverState.stderrTail}`];
    return redact(parts.filter(Boolean).join("\n"));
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
            const deleteRes = await deleteSession(sid);
            if (!deleteRes.deleted) {
              sessionDeleted = false;
              pushCleanupError(httpFailure("DELETE session", deleteRes, 300));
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
              pushCleanupError(httpFailure("DELETE location", evictRes, 300));
            }
          }
          locationEvicted = [...visitedLocations].every((directory) => evictedLocations.has(directory));
        } else {
          locationEvicted = false;
          pushCleanupError("cannot evict location because the isolated server was not started");
        }
      }

      serverStopped = (await stopServer()).stopped;
      releaseLock();

      for (let attempt = 0; attempt < 8; attempt += 1) {
        try {
          rmSync(probeRoot, { recursive: true, force: true });
        } catch {}
        if (!existsSync(probeRoot)) break;
        if (attempt < 7) await sleep(500);
      }
      probeRootRemoved = !existsSync(probeRoot);
      if (!probeRootRemoved) pushCleanupError(`probe root still exists after cleanup: ${probeRoot}`);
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
    opencodeExe,
    isolatedEnv,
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
    addRedactedSecret,
    writeConfig,
    verifyIsolation,
    startServer,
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
    runTurn,
    getServerLogTail,
    cleanup,
  };

  return harness;
}
