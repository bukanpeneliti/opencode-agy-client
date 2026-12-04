import dns from "node:dns/promises";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import vm from "node:vm";

const TOOL_NAME = "opencode_execute";
const SERVER_NAME = "opencode-code-mode";
const SERVER_VERSION = "0.1.0";
const SUPPORTED_MCP_VERSIONS = ["2026-07-28"];
const WORKER_TYPE = "opencode-agy-client-code-mode-execute";
const MAX_INPUT_BYTES = 4 * 1024 * 1024;
const MAX_CONCURRENT_EXECUTIONS = 4;
const MAX_GLOB_RESULTS = 1_000;
const MAX_GREP_MATCHES = 1_000;
const MAX_VISITED_FILES = 50_000;
const IGNORED_DIRECTORIES = new Set([
  ".git",
  ".cache",
  ".next",
  ".nuxt",
  ".turbo",
  ".venv",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "venv",
]);
const SENSITIVE_DIRECTORIES = new Set([
  ".agy",
  ".antigravity",
  ".aws",
  ".azure",
  ".docker",
  ".gemini",
  ".kube",
  ".ssh",
  "gcloud",
]);
const SAFE_ENV_KEYS = new Set([
  "OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES",
  "OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES",
  "OPENCODE_AGY_CLIENT_CODE_MODE_MAX_TOOL_CALLS",
  "OPENCODE_AGY_CLIENT_CODE_MODE_TIMEOUT_MS",
  "OPENCODE_AGY_CLIENT_WORKSPACE_ROOT",
  "COMSPEC",
  "HOME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "TEMP",
  "TMP",
  "TMPDIR",
  "TZ",
  "USERPROFILE",
  "WINDIR",
]);

let activeExecutions = 0;
const executionWaiters = [];
const activeWorkers = new Map();
const cancelledRequests = new Set();

class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

function acquireExecutionSlot(timeoutMs) {
  if (activeExecutions < MAX_CONCURRENT_EXECUTIONS) {
    activeExecutions += 1;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const waiter = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      const index = executionWaiters.indexOf(waiter);
      if (index !== -1) executionWaiters.splice(index, 1);
      reject(new Error(`Code Mode execution queue timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    executionWaiters.push(waiter);
  });
}

function releaseExecutionSlot() {
  const next = executionWaiters.shift();
  if (next) next();
  else activeExecutions -= 1;
}

function sanitizeEnvironment() {
  const safeKeys = process.platform === "win32" ? new Set([...SAFE_ENV_KEYS].map((key) => key.toLowerCase())) : SAFE_ENV_KEYS;
  for (const key of Object.keys(process.env)) {
    const candidate = process.platform === "win32" ? key.toLowerCase() : key;
    if (!safeKeys.has(candidate)) delete process.env[key];
  }
}

function readEnvNumber(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function scrubSecrets(text) {
  if (!text) return text;
  return text
    .replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]")
    .replace(/\b(authorization|x-api-key)\s*:\s*([^\r\n]+)/gi, (_m, h) => `${h}: [REDACTED]`)
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]")
    .replace(/\bya29\.[A-Za-z0-9._-]{10,}\b/g, "[REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{10,}/g, "[REDACTED]")
    .replace(/\bAIza[0-9A-Za-z_-]{6,}/g, "[REDACTED]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{6,}/g, "[REDACTED]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{22,}/g, "[REDACTED]")
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED]")
    .replace(
      /\b(password|passwd|pwd|token|secret|api_key|apikey|access_key|private_key|client_secret|[A-Z0-9_]+_(?:KEY|TOKEN|SECRET|PASSWORD))["']?\s*[:=]\s*["']?[^\s"']+["']?/gi,
      (_match, name) => `${name}=[REDACTED]`,
    );
}

function formatError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return scrubSecrets(message).slice(0, 4_000);
}

function assertObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value;
}

function requiredString(input, key) {
  const value = input[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${key} must be a non-empty string`);
  }
  return value;
}

function optionalString(input, key) {
  const value = input[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new TypeError(`${key} must be a string`);
  return value;
}

function boundedNumber(value, fallback, min, max) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function isInsideRoot(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

async function resolveExistingPath(root, candidate) {
  if (typeof candidate !== "string" || candidate.trim().length === 0) {
    throw new TypeError("path must be a non-empty string");
  }
  const absolute = path.resolve(root, candidate);
  if (!isInsideRoot(root, absolute)) {
    throw new Error(`Path is outside the workspace: ${candidate}`);
  }
  const real = await fs.realpath(absolute);
  if (!isInsideRoot(root, real)) {
    throw new Error(`Path resolves outside the workspace: ${candidate}`);
  }
  return real;
}

function isSensitivePath(relativePath) {
  const normalized = relativePath.split(path.sep).join("/");
  const segments = normalized.split("/");
  if (segments.some((segment) => SENSITIVE_DIRECTORIES.has(segment))) return true;
  const base = segments.at(-1) ?? "";
  if (/^\.env(?:\.|$)/i.test(base)) return true;
  if (/^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)(?:\.|$)/i.test(base)) return true;
  if (/^(?:credentials|service[-_]?account)\.json$/i.test(base)) return true;
  if (/^(?:oauth_creds|application_default_credentials)\.json$/i.test(base)) return true;
  if (/^\.(?:npmrc|netrc|pypirc|git-credentials)$/i.test(base)) return true;
  return /\.(?:p12|pfx|pem|key|keystore|jks)$/i.test(base);
}

function assertReadablePath(root, absolute) {
  const relative = path.relative(root, absolute);
  if (isSensitivePath(relative)) {
    throw new Error(`Refusing to read a sensitive file: ${relative}`);
  }
}

async function readTextFile(root, absolute, maxFileBytes) {
  assertReadablePath(root, absolute);
  const stat = await fs.stat(absolute);
  if (!stat.isFile()) throw new Error(`Path is not a file: ${path.relative(root, absolute)}`);
  if (stat.size > maxFileBytes) {
    throw new Error(`File exceeds the ${maxFileBytes}-byte read limit: ${path.relative(root, absolute)}`);
  }
  const buffer = await fs.readFile(absolute);
  if (buffer.subarray(0, 8_192).includes(0)) {
    throw new Error(`File appears to be binary: ${path.relative(root, absolute)}`);
  }
  return buffer.toString("utf8");
}

async function* walkFiles(root, start) {
  const stack = [start];
  let visited = 0;
  while (stack.length > 0) {
    const current = stack.pop();
    const stat = await fs.stat(current);
    if (stat.isFile()) {
      visited += 1;
      if (visited > MAX_VISITED_FILES) throw new Error("File traversal limit exceeded");
      yield current;
      continue;
    }
    if (!stat.isDirectory()) continue;
    const entries = await fs.readdir(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        const relative = path.relative(root, full);
        if (!IGNORED_DIRECTORIES.has(entry.name) && !isSensitivePath(relative)) stack.push(full);
      } else if (entry.isFile()) {
        visited += 1;
        if (visited > MAX_VISITED_FILES) throw new Error("File traversal limit exceeded");
        if (!isSensitivePath(path.relative(root, full))) yield full;
      }
    }
  }
}

function expandBraces(pattern) {
  const match = /\{([^{}]+)\}/.exec(pattern);
  if (!match) return [pattern];
  const index = match.index ?? 0;
  const before = pattern.slice(0, index);
  const after = pattern.slice(index + match[0].length);
  const expansions = match[1].split(",").flatMap((part) => expandBraces(before + part + after));
  if (expansions.length > 64) throw new Error("Glob brace expansion limit exceeded");
  return expansions;
}

function globToRegExp(pattern) {
  let source = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        if (pattern[index + 2] === "/") {
          source += "(?:.*/)?";
          index += 2;
        } else {
          source += ".*";
          index += 1;
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else if (char === "[") {
      const end = pattern.indexOf("]", index + 1);
      if (end === -1) {
        source += "\\[";
      } else {
        let body = pattern.slice(index + 1, end);
        if (body.startsWith("!")) body = `^${body.slice(1)}`;
        source += `[${body}]`;
        index = end;
      }
    } else {
      source += char.replace(/[|\\{}()[\]^$+*?.]/g, "\\$&");
    }
  }
  source += "$";
  return new RegExp(source);
}

function compileGlob(pattern) {
  if (typeof pattern !== "string" || pattern.trim().length === 0) {
    throw new TypeError("pattern must be a non-empty string");
  }
  let normalized = pattern.trim().replaceAll("\\", "/");
  if (normalized.length > 4_096) throw new Error("Glob pattern exceeds 4096 characters");
  if (path.posix.isAbsolute(normalized) || /^[A-Za-z]:\//.test(normalized)) {
    throw new Error("Glob patterns must be relative to the workspace");
  }
  if (normalized.split("/").includes("..")) {
    throw new Error("Glob patterns cannot contain '..'");
  }
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  return {
    matchBasename: !normalized.includes("/"),
    expressions: expandBraces(normalized).map(globToRegExp),
  };
}

function matchesGlob(relativePath, glob) {
  const normalized = relativePath.split(path.sep).join("/");
  const candidate = glob.matchBasename ? path.posix.basename(normalized) : normalized;
  return glob.expressions.some((expression) => expression.test(candidate));
}

async function readTool(input, root, limits) {
  const filePath = requiredString(input, "path");
  const absolute = await resolveExistingPath(root, filePath);
  const text = await readTextFile(root, absolute, limits.maxFileBytes);
  const lines = text.split(/\r?\n/);
  const offset = boundedNumber(input.offset, 1, 1, 1_000_000);
  const limit = boundedNumber(input.limit, 2_000, 1, 20_000);
  const selected = lines.slice(offset - 1, offset - 1 + limit);
  return {
    path: path.relative(root, absolute).split(path.sep).join("/"),
    content: scrubSecrets(selected.join("\n")),
    totalLines: lines.length,
    truncated: offset - 1 + selected.length < lines.length,
  };
}

async function globTool(input, root) {
  const pattern = requiredString(input, "pattern");
  const searchPath = optionalString(input, "path") ?? ".";
  const absolute = await resolveExistingPath(root, searchPath);
  const glob = compileGlob(pattern);
  const results = [];
  let truncated = false;
  for await (const file of walkFiles(root, absolute)) {
    const relative = path.relative(root, file);
    if (isSensitivePath(relative) || !matchesGlob(relative, glob)) continue;
    results.push(relative.split(path.sep).join("/"));
    if (results.length >= MAX_GLOB_RESULTS) {
      truncated = true;
      break;
    }
  }
  results.sort((a, b) => a.localeCompare(b));
  return { files: results, truncated };
}

async function grepTool(input, root, limits) {
  const pattern = requiredString(input, "pattern");
  if (pattern.length > 1_000) throw new Error("Search pattern exceeds 1000 characters");
  const searchPath = optionalString(input, "path") ?? ".";
  const include = optionalString(input, "include");
  const includeGlob = include === undefined ? undefined : compileGlob(include);
  const caseSensitive = input.caseSensitive === undefined ? true : input.caseSensitive;
  if (typeof caseSensitive !== "boolean") throw new TypeError("caseSensitive must be a boolean");
  const limit = boundedNumber(input.limit, 200, 1, MAX_GREP_MATCHES);
  const expression = new RegExp(pattern, caseSensitive ? "u" : "iu");
  const absolute = await resolveExistingPath(root, searchPath);
  const matches = [];
  let truncated = false;
  for await (const file of walkFiles(root, absolute)) {
    const relative = path.relative(root, file);
    if (includeGlob && !matchesGlob(relative, includeGlob)) continue;
    let text;
    try {
      text = await readTextFile(root, file, limits.maxFileBytes);
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      if (!expression.test(lines[index])) continue;
      matches.push({
        path: relative.split(path.sep).join("/"),
        line: index + 1,
        text: scrubSecrets(lines[index]),
      });
      if (matches.length >= limit) {
        truncated = true;
        break;
      }
    }
    if (truncated) break;
  }
  return { matches, truncated };
}

function decodeHtmlEntities(text) {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_m, code) => {
      const value = Number(code);
      return Number.isInteger(value) && value >= 0 && value <= 0x10ffff
        ? String.fromCodePoint(value)
        : "";
    });
}

function htmlToText(html) {
  return decodeHtmlEntities(
    html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<li\b[^>]*>/gi, "- ")
      .replace(/<\/(?:p|div|h[1-6]|li|tr|section|article)>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function ipv4ToBytes(address) {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return undefined;
  }
  return parts;
}

function ipv6ToBytes(address) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) {
    const ipv4 = ipv4ToBytes(mapped[1]);
    return ipv4 ? [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255, 255, ...ipv4] : undefined;
  }
  const input = address.split("%")[0];
  const halves = input.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (head.length + tail.length >= 8 && halves.length === 1) return undefined;
  const groups = halves.length === 2 ? [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail] : head;
  if (groups.length !== 8) return undefined;
  const bytes = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return undefined;
    const value = Number.parseInt(group, 16);
    bytes.push(value >> 8, value & 255);
  }
  return bytes;
}

function isPrivateIpv4(address) {
  const bytes = ipv4ToBytes(address);
  if (!bytes) return true;
  const [a, b] = bytes;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 88 && bytes[2] === 99) ||
    (a === 198 && (b === 18 || b === 19 || b === 51)) ||
    (a === 203 && b === 0)
  );
}

function isPrivateIpv6(address) {
  const bytes = ipv6ToBytes(address);
  if (!bytes) return true;
  const mapped =
    bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 255 && bytes[11] === 255;
  if (mapped) return isPrivateIpv4(bytes.slice(12).join("."));
  const allZero = bytes.every((byte) => byte === 0);
  const loopback = bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1;
  const linkLocal = bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80;
  const uniqueLocal = (bytes[0] & 0xfe) === 0xfc;
  const multicast = bytes[0] === 0xff;
  const documentation = bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8;
  return allZero || loopback || linkLocal || uniqueLocal || multicast || documentation;
}

function isPrivateAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return isPrivateIpv4(address);
  if (family === 6) return isPrivateIpv6(address);
  return true;
}

async function assertPublicUrl(rawUrl) {
  const url = new URL(rawUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("webfetch only supports http and https URLs");
  }
  if (url.username || url.password) throw new Error("webfetch URLs cannot contain credentials");
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname === "metadata.google.internal"
  ) {
    throw new Error(`webfetch blocked a local or private host: ${hostname}`);
  }
  const addresses = net.isIP(hostname)
    ? [hostname]
    : (await dns.lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);
  if (addresses.length === 0) throw new Error(`webfetch could not resolve host: ${hostname}`);
  if (addresses.some(isPrivateAddress)) {
    throw new Error(`webfetch blocked a private address for host: ${hostname}`);
  }
  return url;
}

async function webfetchTool(input, limits) {
  const rawUrl = requiredString(input, "url");
  const timeoutMs = boundedNumber(input.timeoutMs, 15_000, 1_000, 30_000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let url = await assertPublicUrl(rawUrl);
    let response;
    for (let redirects = 0; redirects <= 5; redirects += 1) {
      response = await fetch(url, {
        signal: controller.signal,
        redirect: "manual",
        headers: {
          Accept: "text/html,application/xhtml+xml,application/json,text/plain,*/*",
          "User-Agent": `${SERVER_NAME}/${SERVER_VERSION}`,
        },
      });
      const location = response.headers.get("location");
      if (![301, 302, 303, 307, 308].includes(response.status) || !location) break;
      await response.body?.cancel().catch(() => {});
      if (redirects === 5) throw new Error("webfetch redirect limit exceeded");
      url = await assertPublicUrl(new URL(location, url));
    }
    const contentType = response.headers.get("content-type") ?? "";
    const reader = response.body?.getReader();
    const chunks = [];
    let received = 0;
    let truncated = false;
    if (reader) {
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          chunks.push(decoder.decode());
          break;
        }
        received += value.byteLength;
        if (received > limits.maxFileBytes) {
          truncated = true;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(decoder.decode(value, { stream: true }));
      }
    }
    let content = scrubSecrets(chunks.join(""));
    if (/html/i.test(contentType)) content = htmlToText(content);
    if (/json/i.test(contentType) && !truncated) {
      try {
        content = JSON.stringify(JSON.parse(content), null, 2);
      } catch {}
    }
    if (Buffer.byteLength(content, "utf8") > limits.maxOutputBytes) {
      content = Buffer.from(content, "utf8").subarray(0, limits.maxOutputBytes).toString("utf8");
      truncated = true;
    }
    return {
      url: response.url,
      status: response.status,
      contentType,
      content,
      truncated,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function executeTool(name, rawInput, root, limits) {
  const input = assertObject(rawInput, `${name} input`);
  if (name === "read") return readTool(input, root, limits);
  if (name === "glob") return globTool(input, root);
  if (name === "grep") return grepTool(input, root, limits);
  if (name === "webfetch") return webfetchTool(input, limits);
  throw new Error(`Unknown tool: ${name}`);
}

const SANDBOX_SETUP = `(() => {
  const invoke = globalThis.__opencodeAgyClientInvoke;
  delete globalThis.__opencodeAgyClientInvoke;
  const call = async (name, input) => {
    const raw = await invoke(name, input === undefined ? null : JSON.stringify(input));
    const payload = JSON.parse(raw);
    if (!payload.ok) throw new Error(payload.error);
    return payload.value;
  };
  const log = (...args) => {
    void invoke("__console", JSON.stringify(args));
  };
  globalThis.tools = Object.freeze({
    read: (input) => call("read", input),
    glob: (input) => call("glob", input),
    grep: (input) => call("grep", input),
    webfetch: (input) => call("webfetch", input),
  });
  globalThis.console = Object.freeze({ log, info: log, warn: log, error: log });
})();`;

function encodePayload(payload) {
  return JSON.stringify(payload);
}

function serializeResult(value, maxOutputBytes) {
  let json;
  try {
    json = JSON.stringify(value, null, 2);
  } catch (error) {
    throw new TypeError(`Code Mode return value is not JSON-serializable: ${formatError(error)}`);
  }
  if (json === undefined) return null;
  if (Buffer.byteLength(json, "utf8") > maxOutputBytes) {
    throw new Error(`Code Mode result exceeds the ${maxOutputBytes}-byte output limit`);
  }
  return JSON.parse(json);
}

async function runCodeModeWorker(data) {
  sanitizeEnvironment();
  const root = await fs.realpath(data.workspaceRoot);
  const limits = {
    maxFileBytes: data.maxFileBytes,
    maxOutputBytes: data.maxOutputBytes,
    maxToolCalls: data.maxToolCalls,
  };
  const logs = [];
  let logBytes = 0;
  let logsTruncated = false;
  let toolCalls = 0;
  const invoke = async (name, inputJson) => {
    if (name === "__console") {
      const args = inputJson === null ? [] : JSON.parse(inputJson);
      const rendered = scrubSecrets(
        args.map((value) => (typeof value === "string" ? value : JSON.stringify(value))).join(" "),
      );
      const size = Buffer.byteLength(rendered, "utf8");
      if (!logsTruncated && logBytes + size <= limits.maxOutputBytes && logs.length < 100) {
        logs.push(rendered);
        logBytes += size;
      } else {
        logsTruncated = true;
      }
      return encodePayload({ ok: true, value: null });
    }
    toolCalls += 1;
    if (toolCalls > limits.maxToolCalls) {
      return encodePayload({ ok: false, error: `Tool call limit exceeded (${limits.maxToolCalls})` });
    }
    try {
      const input = inputJson === null ? {} : JSON.parse(inputJson);
      const value = await executeTool(name, input, root, limits);
      const payload = encodePayload({ ok: true, value });
      if (Buffer.byteLength(payload, "utf8") > limits.maxOutputBytes) {
        return encodePayload({
          ok: false,
          error: `Tool result exceeds the ${limits.maxOutputBytes}-byte output limit`,
        });
      }
      return payload;
    } catch (error) {
      return encodePayload({ ok: false, error: formatError(error) });
    }
  };

  const context = vm.createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false },
  });
  context.__opencodeAgyClientInvoke = invoke;
  vm.runInContext(SANDBOX_SETUP, context, { timeout: 1_000 });
  delete context.__opencodeAgyClientInvoke;
  const script = `(async () => {\n${data.code}\n})()`;
  const value = await vm.runInContext(script, context, { timeout: 1_000 });
  const output = serializeResult({ result: value, logs }, limits.maxOutputBytes);
  parentPort.postMessage({ ok: true, result: output.result, logs: output.logs });
}

/**
 * Executes one read-only Code Mode script in a terminable worker.
 *
 * @param {object} options Execution input and resource limits.
 * @param {string} options.code JavaScript source to execute.
 * @param {string} options.workspaceRoot Workspace root for file tools.
 * @param {number} options.timeoutMs Overall execution timeout.
 * @param {number} options.maxOutputBytes Maximum serialized result size.
 * @param {number} options.maxFileBytes Maximum file or response size.
 * @param {number} options.maxToolCalls Maximum tool calls per execution.
 * @param {string|number} [options.requestId] MCP request ID used for cancellation.
 * @returns {Promise<{result: unknown, logs: string[]}>} The script result and console logs.
 * @throws {Error} When execution fails, times out, or exceeds a limit.
 */
export function executeCodeMode(options) {
  if (typeof options.code !== "string") throw new TypeError("code must be a string");
  if (Buffer.byteLength(options.code, "utf8") > MAX_INPUT_BYTES) {
    throw new Error("Code Mode input exceeds the 4 MiB limit");
  }
  if (!path.isAbsolute(options.workspaceRoot)) {
    throw new TypeError("workspaceRoot must be an absolute path");
  }
  for (const [name, value] of [
    ["timeoutMs", options.timeoutMs],
    ["maxOutputBytes", options.maxOutputBytes],
    ["maxFileBytes", options.maxFileBytes],
    ["maxToolCalls", options.maxToolCalls],
  ]) {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      throw new TypeError(`${name} must be a positive number`);
    }
  }
  if (options.requestId !== undefined && cancelledRequests.has(options.requestId)) {
    return Promise.reject(new Error("Code Mode execution was cancelled"));
  }
  return acquireExecutionSlot(options.timeoutMs).then(
    () =>
      new Promise((resolve, reject) => {
        if (options.requestId !== undefined && cancelledRequests.has(options.requestId)) {
          releaseExecutionSlot();
          reject(new Error("Code Mode execution was cancelled"));
          return;
        }
        let worker;
        try {
          worker = new Worker(new URL(import.meta.url), {
            workerData: {
              type: WORKER_TYPE,
              code: options.code,
              workspaceRoot: options.workspaceRoot,
              maxOutputBytes: options.maxOutputBytes,
              maxFileBytes: options.maxFileBytes,
              maxToolCalls: options.maxToolCalls,
            },
          });
        } catch (error) {
          releaseExecutionSlot();
          reject(error);
          return;
        }
        let settled = false;
        const cleanup = () => {
          clearTimeout(timer);
          worker.removeAllListeners();
          if (options.requestId !== undefined) {
            activeWorkers.delete(options.requestId);
            cancelledRequests.delete(options.requestId);
          }
          releaseExecutionSlot();
        };
        const fail = (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        };
        const timer = setTimeout(() => {
          fail(new Error(`Code Mode execution timed out after ${options.timeoutMs}ms`));
          void worker.terminate();
        }, options.timeoutMs);
        if (options.requestId !== undefined) activeWorkers.set(options.requestId, worker);
        worker.once("message", (message) => {
          if (settled) return;
          if (message?.ok === true) {
            settled = true;
            cleanup();
            resolve({ result: message.result, logs: message.logs ?? [] });
          } else {
            fail(new Error(message?.error ?? "Code Mode worker failed"));
          }
        });
        worker.once("error", (error) => fail(new Error(formatError(error))));
        worker.once("exit", (code) => {
          if (!settled) fail(new Error(`Code Mode worker exited without a result (code=${code})`));
        });
      }),
  );
}

export function cancelCodeModeExecution(requestId) {
  if (requestId === undefined) return;
  cancelledRequests.add(requestId);
  const worker = activeWorkers.get(requestId);
  if (worker) void worker.terminate();
}

function terminateActiveWorkers() {
  for (const worker of activeWorkers.values()) void worker.terminate();
  activeWorkers.clear();
}

const TOOL_DEFINITION = {
  name: TOOL_NAME,
  title: "OpenCode Code Mode",
  description:
    "Execute JavaScript with read-only OpenCode tools. Use `return` to produce a JSON-serializable result. " +
    "Available tools: await tools.read({ path, offset?, limit? }), await tools.glob({ pattern, path? }), " +
    "await tools.grep({ pattern, path?, include?, limit?, caseSensitive? }), and await tools.webfetch({ url, timeoutMs? }). " +
    "File access is confined to the workspace. Webfetch reaches public HTTP(S) endpoints only. " +
    "Shell, edit, write, process, credential, and session administration access are unavailable.",
  inputSchema: {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      code: {
        type: "string",
        description:
          "JavaScript source. Example: const files = await tools.glob({ pattern: '**/*.ts', path: 'src' }); " +
          "const first = files[0] ? await tools.read({ path: files[0], limit: 40 }) : null; return { files, first };",
      },
    },
    required: ["code"],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: true,
  },
};

function toolResult(payload, isError = false) {
  const maxOutputBytes = readEnvNumber(
    "OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES",
    512 * 1024,
    1_024,
    8 * 1024 * 1024,
  );
  const text = JSON.stringify(payload, null, 2);
  if (Buffer.byteLength(text, "utf8") > maxOutputBytes) {
    const error = { error: `Code Mode result exceeds the ${maxOutputBytes}-byte output limit` };
    return {
      content: [{ type: "text", text: JSON.stringify(error, null, 2) }],
      isError: true,
    };
  }
  const result = {
    content: [{ type: "text", text }],
    structuredContent: payload,
    isError,
  };
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > maxOutputBytes) {
    delete result.structuredContent;
  }
  return result;
}

function protocolVersion(message) {
  return message.params?._meta?.["io.modelcontextprotocol/protocolVersion"];
}

function completeResult(payload) {
  return {
    resultType: "complete",
    ...payload,
    _meta: {
      "io.modelcontextprotocol/serverInfo": { name: SERVER_NAME, version: SERVER_VERSION },
    },
  };
}

async function handleRequest(message) {
  const method = message.method;
  const params = message.params ?? {};
  const modern = typeof protocolVersion(message) === "string";
  if (method === "shutdown" || method === "exit") return modern ? completeResult({}) : {};
  if (method === "server/discover") {
    const requested = protocolVersion(message);
    if (typeof requested !== "string") {
      throw new RpcError(-32602, "Missing MCP protocol version");
    }
    if (!SUPPORTED_MCP_VERSIONS.includes(requested)) {
      throw new RpcError(-32022, "Unsupported protocol version", {
        supported: SUPPORTED_MCP_VERSIONS,
        requested,
      });
    }
    return completeResult({
      supportedVersions: SUPPORTED_MCP_VERSIONS,
      capabilities: { tools: { listChanged: false } },
      instructions:
        "Use opencode_execute for multi-step read-only work. Call the exposed tools with await and return a compact JSON-serializable result.",
    });
  }
  if (method === "initialize") {
    return {
      protocolVersion: params.protocolVersion ?? "2025-06-18",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      instructions:
        "Use opencode_execute for multi-step read-only work. Call the exposed tools with await and return a compact JSON-serializable result.",
    };
  }
  if (method === "ping") return modern ? completeResult({}) : {};
  if (method === "tools/list") {
    const payload = { tools: [TOOL_DEFINITION] };
    return modern ? completeResult(payload) : payload;
  }
  if (method === "tools/call") {
    if (params.name !== TOOL_NAME) throw new RpcError(-32602, `Unknown tool: ${String(params.name)}`);
    let args;
    try {
      args = assertObject(params.arguments, "tool arguments");
    } catch (error) {
      throw new RpcError(-32602, formatError(error));
    }
    if (typeof args.code !== "string") throw new RpcError(-32602, "code must be a string");
    try {
      const execution = await executeCodeMode({
        code: args.code,
        workspaceRoot: process.env.OPENCODE_AGY_CLIENT_WORKSPACE_ROOT,
        timeoutMs: readEnvNumber("OPENCODE_AGY_CLIENT_CODE_MODE_TIMEOUT_MS", 30_000, 1_000, 120_000),
        maxOutputBytes: readEnvNumber(
          "OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES",
          512 * 1024,
          1_024,
          8 * 1024 * 1024,
        ),
        maxFileBytes: readEnvNumber(
          "OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES",
          2 * 1024 * 1024,
          1_024,
          16 * 1024 * 1024,
        ),
        maxToolCalls: readEnvNumber("OPENCODE_AGY_CLIENT_CODE_MODE_MAX_TOOL_CALLS", 64, 1, 256),
        requestId: message.id,
      });
      const payload = toolResult(execution);
      return modern ? completeResult(payload) : payload;
    } catch (error) {
      const payload = toolResult({ error: formatError(error) }, true);
      return modern ? completeResult(payload) : payload;
    }
  }
  throw new RpcError(-32601, `Unsupported method: ${method}`);
}

async function handleLine(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`,
    );
    return;
  }
  if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: message?.id ?? null, error: { code: -32600, message: "Invalid Request" } })}\n`,
    );
    return;
  }
  if (message.id === undefined) {
    if (message.method === "notifications/cancelled") {
      cancelCodeModeExecution(message.params?.requestId);
    }
    return;
  }
  try {
    const result = await handleRequest(message);
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
    if (message.method === "exit") {
      terminateActiveWorkers();
      process.exit(0);
    }
  } catch (error) {
    const payload =
      error instanceof RpcError
        ? { code: error.code, message: error.message, ...(error.data ? { data: error.data } : {}) }
        : { code: -32603, message: formatError(error) };
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: payload })}\n`);
  }
}

export function startCodeModeMcpServer() {
  const workspaceRoot = process.env.OPENCODE_AGY_CLIENT_WORKSPACE_ROOT;
  if (!workspaceRoot || !path.isAbsolute(workspaceRoot)) {
    process.stderr.write("opencode-agy-client Code Mode requires an absolute OPENCODE_AGY_CLIENT_WORKSPACE_ROOT\n");
    process.exit(1);
  }
  sanitizeEnvironment();
  const decoder = new TextDecoder("utf8");
  let buffer = "";
  const shutdown = () => {
    terminateActiveWorkers();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  process.stdout.on("error", (error) => {
    if (error.code === "EPIPE") process.exit(0);
    process.stderr.write(`opencode-agy-client Code Mode stdout error: ${formatError(error)}\n`);
  });
  process.stdin.on("error", (error) => {
    if (error.code === "EPIPE") process.exit(0);
    process.stderr.write(`opencode-agy-client Code Mode stdin error: ${formatError(error)}\n`);
  });
  process.stdin.on("data", (chunk) => {
    buffer += decoder.decode(chunk, { stream: true });
    if (Buffer.byteLength(buffer, "utf8") > MAX_INPUT_BYTES) {
      process.stderr.write("opencode-agy-client Code Mode MCP input buffer exceeded 4 MiB\n");
      process.exit(1);
    }
    let newline;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) void handleLine(line).catch(() => {});
    }
  });
  process.stdin.on("end", shutdown);
  process.stdin.resume();
}

if (!isMainThread && workerData?.type === WORKER_TYPE) {
  runCodeModeWorker(workerData)
    .then(() => parentPort.close())
    .catch((error) => {
      parentPort.postMessage({ ok: false, error: formatError(error) });
      parentPort.close();
    });
} else if (isMainThread && process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startCodeModeMcpServer();
}
