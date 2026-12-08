import dns from "node:dns/promises";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { isPathInsideRoot, isSensitiveRelativePath, sanitizeProcessEnv, scrubSecrets } from "./security.mjs";

const MAX_INPUT_BYTES = 4 * 1024 * 1024;
const MAX_GLOB_RESULTS = 1_000;
const MAX_GREP_MATCHES = 1_000;
const MAX_MCP_SEARCH_CALLS = 32;
const GREP_CONCURRENCY = 12;

const IGNORED_DIRS = [
  ".git", ".cache", ".next", ".nuxt", ".turbo", ".venv", "__pycache__",
  ".pytest_cache", ".mypy_cache", ".ruff_cache", "build", "coverage", "dist", "node_modules", "target", "venv",
];
const IGNORED_GLOBS = IGNORED_DIRS.flatMap((d) => [d, `**/${d}`, `**/${d}/**`]);

const CODE_MODE_ENV_KEYS = [
  "OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES",
  "OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES",
  "OPENCODE_AGY_CLIENT_CODE_MODE_MAX_TOOL_CALLS",
  "OPENCODE_AGY_CLIENT_CODE_MODE_TIMEOUT_MS",
  "OPENCODE_AGY_CLIENT_WORKSPACE_ROOT",
];

const BINARY_EXTENSIONS = new Set([
  ".7z", ".avi", ".bmp", ".db", ".dll", ".dta", ".dylib", ".eot", ".exe", ".gif", ".gz",
  ".ico", ".jpeg", ".jpg", ".lockb", ".mov", ".mp3", ".mp4", ".parquet", ".pdf", ".png",
  ".pyc", ".rar", ".so", ".sqlite", ".sqlite3", ".tar", ".ttf", ".wasm", ".wav", ".webp", ".woff", ".woff2", ".zip",
]);

const readEnvNumber = (name, fallback, min, max) => {
  const value = Number(process.env[name]);
  return process.env[name] !== undefined && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.floor(value)))
    : fallback;
};

const formatError = (error) => scrubSecrets(error instanceof Error ? error.message : String(error)).slice(0, 4_000);

function assertObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  return value;
}

function requiredString(input, key) {
  if (typeof input[key] !== "string" || !input[key].trim()) throw new TypeError(`${key} must be a non-empty string`);
  return input[key];
}

function optionalString(input, key) {
  const value = input[key];
  if (value !== undefined && typeof value !== "string") throw new TypeError(`${key} must be a string`);
  return value;
}

const boundedNumber = (value, fallback, min, max) =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;

function assertReadablePath(root, absolute) {
  const relative = path.relative(root, absolute);
  if (isSensitiveRelativePath(relative)) throw new Error(`Refusing to read a sensitive file: ${relative}`);
}

async function resolveExistingPath(root, candidate) {
  if (typeof candidate !== "string" || !candidate.trim()) throw new TypeError("path must be a non-empty string");
  const absolute = path.resolve(root, candidate);
  if (!isPathInsideRoot(root, absolute)) throw new Error(`Path is outside the workspace: ${candidate}`);
  assertReadablePath(root, absolute);
  const real = await fs.realpath(absolute);
  if (!isPathInsideRoot(root, real)) throw new Error(`Path resolves outside the workspace: ${candidate}`);
  assertReadablePath(root, real);
  return real;
}

function normalizeGlobPattern(pattern) {
  if (typeof pattern !== "string" || !pattern.trim()) throw new TypeError("pattern must be a non-empty string");
  let normalized = pattern.trim().replaceAll("\\", "/");
  if (normalized.length > 4_096) throw new Error("Glob pattern exceeds 4096 characters");
  if (path.posix.isAbsolute(normalized) || /^[A-Za-z]:\//.test(normalized)) {
    throw new Error("Glob patterns must be relative to the workspace");
  }
  if (normalized.split("/").includes("..")) throw new Error("Glob patterns cannot contain '..'");
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  if (!normalized) throw new TypeError("pattern must be a non-empty string");
  return normalized.includes("/") ? normalized : `**/${normalized}`;
}

async function* iterateSafeFiles(root, start, pattern) {
  const startStat = await fs.stat(start);
  if (startStat.isFile()) {
    const rel = path.relative(root, start);
    if (!isSensitiveRelativePath(rel)) yield { full: start, rel: rel.split(path.sep).join("/"), stat: startStat };
    return;
  }
  if (!startStat.isDirectory()) return;

  for await (const matchRel of fs.glob(pattern, { cwd: start, exclude: IGNORED_GLOBS })) {
    const full = path.join(start, matchRel);
    let st;
    try {
      st = await fs.lstat(full);
    } catch {
      continue;
    }
    if (!st.isFile() || st.isSymbolicLink()) continue;
    const relative = path.relative(root, full);
    if (isSensitiveRelativePath(relative)) continue;
    let real;
    try {
      real = await fs.realpath(full);
    } catch {
      continue;
    }
    if (!isPathInsideRoot(root, real) || isSensitiveRelativePath(path.relative(root, real))) continue;
    yield { full, rel: relative.split(path.sep).join("/"), stat: st };
  }
}

async function readTextFile(root, absolute, maxFileBytes) {
  assertReadablePath(root, absolute);
  const stat = await fs.stat(absolute);
  if (!stat.isFile()) throw new Error(`Path is not a file: ${path.relative(root, absolute)}`);
  if (stat.size > maxFileBytes) throw new Error(`File exceeds the ${maxFileBytes}-byte read limit: ${path.relative(root, absolute)}`);
  const buffer = await fs.readFile(absolute);
  if (buffer.subarray(0, 8_192).includes(0)) throw new Error(`File appears to be binary: ${path.relative(root, absolute)}`);
  return buffer.toString("utf8");
}

async function readTool(input, root, limits) {
  const absolute = await resolveExistingPath(root, requiredString(input, "path"));
  const lines = (await readTextFile(root, absolute, limits.maxFileBytes)).split(/\r?\n/);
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
  const globPattern = normalizeGlobPattern(requiredString(input, "pattern"));
  const searchPath = optionalString(input, "path") ?? ".";
  const includeStats = input.includeStats ?? false;
  if (typeof includeStats !== "boolean") throw new TypeError("includeStats must be a boolean");
  const sortBy = optionalString(input, "sortBy") ?? "path";
  if (sortBy !== "path" && sortBy !== "mtime") throw new TypeError("sortBy must be 'path' or 'mtime'");

  const start = await resolveExistingPath(root, searchPath);
  const entries = [];
  let truncated = false;
  for await (const { rel, stat } of iterateSafeFiles(root, start, globPattern)) {
    entries.push({ path: rel, size: stat.size, mtimeMs: Math.round(stat.mtimeMs) });
    if (entries.length >= MAX_GLOB_RESULTS) {
      truncated = true;
      break;
    }
  }
  entries.sort(
    sortBy === "mtime"
      ? (a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path)
      : (a, b) => a.path.localeCompare(b.path),
  );
  return { files: includeStats ? entries : entries.map((e) => e.path), truncated };
}

async function grepTool(input, root, limits) {
  const pattern = requiredString(input, "pattern");
  if (pattern.length > 1_000) throw new Error("Search pattern exceeds 1000 characters");
  const include = optionalString(input, "include");
  const includePattern = include === undefined ? "**/*" : normalizeGlobPattern(include);
  const caseSensitive = input.caseSensitive ?? true;
  if (typeof caseSensitive !== "boolean") throw new TypeError("caseSensitive must be a boolean");
  const filesOnly = input.filesOnly ?? false;
  if (typeof filesOnly !== "boolean") throw new TypeError("filesOnly must be a boolean");
  const literal = input.literal ?? false;
  if (typeof literal !== "boolean") throw new TypeError("literal must be a boolean");

  const contextLines = boundedNumber(input.contextLines, 0, 0, 5);
  const limit = boundedNumber(input.limit, 200, 1, MAX_GREP_MATCHES);
  const maxPerFile = input.maxMatchesPerFile === undefined ? limit : boundedNumber(input.maxMatchesPerFile, limit, 1, limit);
  const expr = new RegExp(literal ? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : pattern, caseSensitive ? "u" : "iu");
  const start = await resolveExistingPath(root, optionalString(input, "path") ?? ".");

  const matches = [];
  const fileCounts = [];
  let truncated = false;

  const processBatch = async (batch) => {
    const readResults = await Promise.all(
      batch.map(async ({ full, rel }) => {
        try {
          return { rel, text: await readTextFile(root, full, limits.maxFileBytes) };
        } catch {
          return undefined;
        }
      }),
    );
    for (const item of readResults) {
      if (!item || !expr.test(item.text)) continue;
      const lines = item.text.split(/\r?\n/);
      if (filesOnly) {
        const count = lines.reduce((n, line) => n + (expr.test(line) ? 1 : 0), 0);
        if (count > 0) {
          fileCounts.push({ path: item.rel, count });
          if (fileCounts.length >= limit) {
            truncated = true;
            return true;
          }
        }
        continue;
      }
      let perFile = 0;
      for (let i = 0; i < lines.length; i += 1) {
        if (!expr.test(lines[i])) continue;
        const entry = { path: item.rel, line: i + 1, text: scrubSecrets(lines[i]) };
        if (contextLines > 0) {
          entry.before = lines.slice(Math.max(0, i - contextLines), i).map(scrubSecrets);
          entry.after = lines.slice(i + 1, Math.min(lines.length, i + 1 + contextLines)).map(scrubSecrets);
        }
        matches.push(entry);
        perFile += 1;
        if (matches.length >= limit) {
          truncated = true;
          return true;
        }
        if (perFile >= maxPerFile) break;
      }
    }
    return false;
  };

  let batch = [];
  for await (const item of iterateSafeFiles(root, start, includePattern)) {
    if (BINARY_EXTENSIONS.has(path.extname(item.full).toLowerCase())) continue;
    batch.push(item);
    if (batch.length >= GREP_CONCURRENCY) {
      const done = await processBatch(batch);
      batch = [];
      if (done) break;
    }
  }
  if (!truncated && batch.length > 0) await processBatch(batch);
  return filesOnly ? { files: fileCounts, truncated } : { matches, truncated };
}

function htmlToText(html) {
  return html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "- ")
    .replace(/<\/(?:p|div|h[1-6]|li|tr|section|article)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(?:nbsp|amp|lt|gt|quot|#39);/gi, (m) => ({ "&nbsp;": " ", "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" }[m.toLowerCase()] ?? m))
    .replace(/&#(\d+);/g, (_m, c) => (Number(c) <= 0x10ffff ? String.fromCodePoint(Number(c)) : ""))
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function isPrivateIpv4(address) {
  const b = address.split(".").map(Number);
  if (b.length !== 4 || b.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return true;
  const [x, y, z] = b;
  return (
    x === 0 || x === 10 || x === 127 || x >= 224 ||
    (x === 100 && y >= 64 && y <= 127) || (x === 169 && y === 254) ||
    (x === 172 && y >= 16 && y <= 31) || (x === 192 && (y === 168 || y === 0 || (y === 88 && z === 99))) ||
    (x === 198 && (y === 18 || y === 19 || y === 51)) || (x === 203 && y === 0)
  );
}

function isPrivateIpv6(address) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return isPrivateIpv4(mapped[1]);
  const halves = address.split("%")[0].split("::");
  if (halves.length > 2) return true;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && head.length !== 8) return true;
  const groups = halves.length === 2 ? [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail] : head;
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return true;
  const bytes = groups.flatMap((g) => [Number.parseInt(g, 16) >> 8, Number.parseInt(g, 16) & 255]);
  if (bytes.slice(0, 10).every((x) => x === 0) && bytes[10] === 255 && bytes[11] === 255) {
    return isPrivateIpv4(bytes.slice(12).join("."));
  }
  return (
    bytes.every((x) => x === 0) ||
    (bytes.slice(0, 15).every((x) => x === 0) && bytes[15] === 1) ||
    (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) ||
    (bytes[0] & 0xfe) === 0xfc ||
    bytes[0] === 0xff ||
    (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8)
  );
}

function isPrivateAddress(address) {
  const family = net.isIP(address);
  return family === 4 ? isPrivateIpv4(address) : family === 6 ? isPrivateIpv6(address) : true;
}

// Accepted limitation: fetch re-resolves the hostname after this DNS check, leaving a check-then-connect re-resolution window.
async function assertPublicUrl(rawUrl) {
  const url = new URL(rawUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("webfetch only supports http and https URLs");
  if (url.username || url.password) throw new Error("webfetch URLs cannot contain credentials");
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".internal")) {
    throw new Error(`webfetch blocked a local or private host: ${hostname}`);
  }
  const addresses = net.isIP(hostname) ? [hostname] : (await dns.lookup(hostname, { all: true, verbatim: true })).map((e) => e.address);
  if (addresses.length === 0) throw new Error(`webfetch could not resolve host: ${hostname}`);
  if (addresses.some(isPrivateAddress)) throw new Error(`webfetch blocked a private address for host: ${hostname}`);
  return url;
}

async function webfetchTool(input, limits) {
  const rawUrl = requiredString(input, "url");
  const timeoutMs = boundedNumber(input.timeoutMs, 30_000, 1_000, 120_000);
  const format = optionalString(input, "format") ?? "text";
  if (format !== "text" && format !== "raw" && format !== "json") throw new TypeError("format must be one of 'text', 'raw', or 'json'");
  const maxChars = input.maxChars === undefined ? undefined : boundedNumber(input.maxChars, limits.maxOutputBytes, 100, limits.maxOutputBytes);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let url = await assertPublicUrl(rawUrl);
    let response;
    for (let redirects = 0; redirects <= 5; redirects += 1) {
      response = await fetch(url, {
        signal: controller.signal,
        redirect: "manual",
        headers: { Accept: "text/html,application/xhtml+xml,application/json,text/plain,*/*", "User-Agent": "code/0.3.0" },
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
    if (format === "json") {
      if (truncated) throw new Error(`webfetch JSON response exceeded ${limits.maxFileBytes}-byte read limit`);
      return { url: response.url, status: response.status, contentType, json: JSON.parse(content), truncated: false };
    }
    if (format === "text") {
      if (/html/i.test(contentType)) content = htmlToText(content);
      if (/json/i.test(contentType) && !truncated) {
        try {
          content = JSON.stringify(JSON.parse(content));
        } catch {}
      }
    }
    if (maxChars !== undefined && content.length > maxChars) {
      content = content.slice(0, maxChars);
      truncated = true;
    }
    if (Buffer.byteLength(content, "utf8") > limits.maxOutputBytes) {
      content = Buffer.from(content, "utf8").subarray(0, limits.maxOutputBytes).toString("utf8");
      truncated = true;
    }
    return { url: response.url, status: response.status, contentType, content, truncated };
  } finally {
    clearTimeout(timer);
  }
}

async function executeWorkspaceTool(name, rawInput, root, limits) {
  const input = assertObject(rawInput, `${name} input`);
  if (name === "read") return readTool(input, root, limits);
  if (name === "glob") return globTool(input, root);
  if (name === "grep") return grepTool(input, root, limits);
  if (name === "webfetch") return webfetchTool(input, limits);
  throw new Error(`Unknown tool: ${name}`);
}

const SANDBOX_SETUP = `(() => {
  const invoke = globalThis.__opencodeAgyClientInvoke;
  const mcpServers = Array.isArray(globalThis.__opencodeAgyClientMcpServers) ? globalThis.__opencodeAgyClientMcpServers : [];
  delete globalThis.__opencodeAgyClientInvoke;
  delete globalThis.__opencodeAgyClientMcpServers;
  const call = async (name, input) => {
    const payload = JSON.parse(await invoke(name, input === undefined ? null : JSON.stringify(input)));
    if (!payload.ok) throw new Error(payload.error);
    return payload.value;
  };
  const log = (...args) => { void invoke("__console", JSON.stringify(args)); };
  const toolsObj = {
    read: (input) => call("read", input),
    glob: (input) => call("glob", input),
    grep: (input) => call("grep", input),
    webfetch: (input) => call("webfetch", input),
    search: (input) => call("__mcp_search", input ?? {}),
  };
  for (const serverName of mcpServers) {
    if (typeof serverName !== "string" || !serverName || serverName in toolsObj) continue;
    toolsObj[serverName] = new Proxy(Object.create(null), {
      get(_target, prop) {
        if (typeof prop !== "string" || prop === "then") return undefined;
        return (args) => call("__mcp_call", { server: serverName, tool: prop, args: args ?? {} });
      },
    });
  }
  globalThis.tools = Object.freeze(toolsObj);
  globalThis.search = toolsObj.search;
  globalThis.console = Object.freeze({ log, info: log, warn: log, error: log });
})();`;

function serializeResult(value, maxOutputBytes) {
  let json;
  try {
    json = JSON.stringify(value);
  } catch (error) {
    throw new TypeError(`Code Mode return value is not JSON-serializable: ${formatError(error)}`);
  }
  if (json === undefined) return { result: null };
  const bytes = Buffer.byteLength(json, "utf8");
  if (bytes > maxOutputBytes) {
    throw new Error(`Code Mode result (${bytes} bytes) exceeds the ${maxOutputBytes}-byte output limit (filter or summarize in JS)`);
  }
  return JSON.parse(json);
}

async function runCodeMode(options, hostBridge) {
  const root = await fs.realpath(options.workspaceRoot);
  const limits = {
    maxFileBytes: options.maxFileBytes,
    maxOutputBytes: options.maxOutputBytes,
    maxToolCalls: options.maxToolCalls,
    timeoutMs: options.timeoutMs,
  };
  const logs = [];
  let logBytes = 0;
  let logsTruncated = false;
  let toolCalls = 0;
  let searchCalls = 0;

  const invoke = async (name, inputJson) => {
    if (name === "__console") {
      const args = inputJson === null ? [] : JSON.parse(inputJson);
      const rendered = scrubSecrets(args.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join(" "));
      const size = Buffer.byteLength(rendered, "utf8");
      if (!logsTruncated && logBytes + size <= limits.maxOutputBytes && logs.length < 100) {
        logs.push(rendered);
        logBytes += size;
      } else {
        logsTruncated = true;
      }
      return JSON.stringify({ ok: true, value: null });
    }
    if (name === "__mcp_search") {
      if (++searchCalls > MAX_MCP_SEARCH_CALLS) {
        return JSON.stringify({ ok: false, error: `MCP search limit exceeded (${MAX_MCP_SEARCH_CALLS})` });
      }
      try {
        const input = inputJson === null ? {} : assertObject(JSON.parse(inputJson), "search input");
        return JSON.stringify({ ok: true, value: await hostBridge.search(input) });
      } catch (error) {
        return JSON.stringify({ ok: false, error: formatError(error) });
      }
    }
    if (++toolCalls > limits.maxToolCalls) {
      return JSON.stringify({ ok: false, error: `Tool call limit exceeded (${limits.maxToolCalls})` });
    }
    try {
      const input = inputJson === null ? {} : JSON.parse(inputJson);
      const value = name === "__mcp_call" ? await hostBridge.call(input) : await executeWorkspaceTool(name, input, root, limits);
      const payload = JSON.stringify({ ok: true, value });
      if (Buffer.byteLength(payload, "utf8") > limits.maxOutputBytes) {
        return JSON.stringify({ ok: false, error: `Tool result exceeds the ${limits.maxOutputBytes}-byte output limit` });
      }
      return payload;
    } catch (error) {
      return JSON.stringify({ ok: false, error: formatError(error) });
    }
  };

  const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
  context.__opencodeAgyClientInvoke = invoke;
  context.__opencodeAgyClientMcpServers = options.mcpServerNames;
  vm.runInContext(SANDBOX_SETUP, context, { timeout: 1_000 });
  delete context.__opencodeAgyClientInvoke;
  delete context.__opencodeAgyClientMcpServers;

  const value = await vm.runInContext(`(async () => {\n${options.code}\n})()`, context, { timeout: Math.min(limits.timeoutMs, 10_000) });
  const payload = {
    result: value === undefined ? null : value,
    ...(logs.length > 0 ? { logs } : {}),
    ...(logsTruncated ? { logsTruncated: true } : {}),
  };
  return serializeResult(payload, limits.maxOutputBytes);
}

const writeNdjson = (msg, cb) => (cb ? process.stdout.write(`${JSON.stringify(msg)}\n`, "utf8", cb) : process.stdout.write(`${JSON.stringify(msg)}\n`, "utf8"));

export function startCodeModeWorker() {
  const workspaceRoot = process.env.OPENCODE_AGY_CLIENT_WORKSPACE_ROOT;
  if (!workspaceRoot || !path.isAbsolute(workspaceRoot)) {
    process.stderr.write("opencode-agy-client Code Mode worker requires an absolute OPENCODE_AGY_CLIENT_WORKSPACE_ROOT\n");
    process.exit(1);
  }
  const limits = {
    workspaceRoot,
    timeoutMs: readEnvNumber("OPENCODE_AGY_CLIENT_CODE_MODE_TIMEOUT_MS", 120_000, 1_000, 120_000),
    maxOutputBytes: readEnvNumber("OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES", 512 * 1024, 1_024, 8 * 1024 * 1024),
    maxFileBytes: readEnvNumber("OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES", 2 * 1024 * 1024, 1_024, 16 * 1024 * 1024),
    maxToolCalls: readEnvNumber("OPENCODE_AGY_CLIENT_CODE_MODE_MAX_TOOL_CALLS", 64, 1, 256),
  };
  sanitizeProcessEnv(CODE_MODE_ENV_KEYS);

  let nextHostId = 1;
  const pendingHost = new Map();
  let runStarted = false;

  const requestHost = (payload) =>
    new Promise((resolve, reject) => {
      const id = nextHostId++;
      pendingHost.set(id, { resolve, reject });
      writeNdjson({ ...payload, id });
    });
  const hostBridge = {
    search: (input) =>
      requestHost({
        type: "mcp_search",
        ...(typeof input.query === "string" ? { query: input.query } : {}),
        ...(typeof input.server === "string" ? { server: input.server } : {}),
        ...(typeof input.tool === "string" ? { tool: input.tool } : {}),
        ...(typeof input.includeSchema === "boolean" ? { includeSchema: input.includeSchema } : {}),
      }),
    call: (input) => requestHost({ type: "mcp_call", server: input.server, tool: input.tool, args: input.args ?? {} }),
  };
  const failPending = (reason) => {
    for (const entry of pendingHost.values()) entry.reject(new Error(reason));
    pendingHost.clear();
  };

  process.stdout.on("error", (err) => {
    if (err.code === "EPIPE") process.exit(0);
    process.stderr.write(`Code Mode worker stdout error: ${formatError(err)}\n`);
  });
  process.stdin.on("error", (err) => {
    if (err.code === "EPIPE") process.exit(0);
    failPending(`Host stdin error: ${formatError(err)}`);
  });

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("close", () => failPending("Host closed worker stdin"));
  rl.on("line", (rawLine) => {
    if (Buffer.byteLength(rawLine, "utf8") > MAX_INPUT_BYTES + 65_536) {
      writeNdjson({ type: "done", ok: false, error: "Code Mode worker input exceeded limit" }, () => process.exit(1));
      return;
    }
    const line = rawLine.trim();
    if (!line) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "mcp_response" && typeof msg.id === "number") {
      const pending = pendingHost.get(msg.id);
      if (!pending) return;
      pendingHost.delete(msg.id);
      if (msg.ok) pending.resolve(msg.value);
      else pending.reject(new Error(typeof msg.error === "string" ? msg.error : "MCP call failed"));
      return;
    }
    if (msg.type === "run" && !runStarted) {
      runStarted = true;
      if (typeof msg.code !== "string") {
        return writeNdjson({ type: "done", ok: false, error: "code must be a string" }, () => process.exit(0));
      }
      if (Buffer.byteLength(msg.code, "utf8") > MAX_INPUT_BYTES) {
        return writeNdjson({ type: "done", ok: false, error: "Code Mode input exceeds the 4 MiB limit" }, () => process.exit(0));
      }
      const mcpServerNames = Array.isArray(msg.mcpServerNames)
        ? msg.mcpServerNames.filter((s) => typeof s === "string" && s.length > 0)
        : [];
      void runCodeMode({ ...limits, code: msg.code, mcpServerNames }, hostBridge).then(
        (output) => writeNdjson({ type: "done", ok: true, output }, () => process.exit(0)),
        (error) => writeNdjson({ type: "done", ok: false, error: formatError(error) }, () => process.exit(0)),
      );
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startCodeModeWorker();
}
