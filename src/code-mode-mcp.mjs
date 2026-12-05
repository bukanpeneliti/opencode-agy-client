import dns from "node:dns/promises";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import {
  isPathInsideRoot,
  isSensitiveRelativePath,
  sanitizeProcessEnv,
  scrubSecrets,
} from "./security.mjs";

const MAX_INPUT_BYTES = 4 * 1024 * 1024;
const MAX_GLOB_RESULTS = 1_000;
const MAX_GREP_MATCHES = 1_000;
const MAX_VISITED_FILES = 50_000;
const MAX_MCP_SEARCH_CALLS = 32;
const GREP_CONCURRENCY = 12;
const MAX_GITIGNORE_BYTES = 64 * 1024;

const IGNORED_DIRECTORIES = new Set([
  ".git",
  ".cache",
  ".next",
  ".nuxt",
  ".turbo",
  ".venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "target",
  "venv",
]);

const CODE_MODE_ENV_KEYS = [
  "OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES",
  "OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES",
  "OPENCODE_AGY_CLIENT_CODE_MODE_MAX_TOOL_CALLS",
  "OPENCODE_AGY_CLIENT_CODE_MODE_TIMEOUT_MS",
  "OPENCODE_AGY_CLIENT_WORKSPACE_ROOT",
];

function readEnvNumber(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

const BINARY_EXTENSIONS = new Set([
  ".7z",
  ".avi",
  ".bmp",
  ".db",
  ".dll",
  ".dta",
  ".dylib",
  ".eot",
  ".exe",
  ".gif",
  ".gz",
  ".ico",
  ".jpeg",
  ".jpg",
  ".lockb",
  ".mov",
  ".mp3",
  ".mp4",
  ".parquet",
  ".pdf",
  ".png",
  ".pyc",
  ".rar",
  ".so",
  ".sqlite",
  ".sqlite3",
  ".tar",
  ".ttf",
  ".wasm",
  ".wav",
  ".webp",
  ".woff",
  ".woff2",
  ".zip",
]);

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

async function resolveExistingPath(root, candidate) {
  if (typeof candidate !== "string" || candidate.trim().length === 0) {
    throw new TypeError("path must be a non-empty string");
  }
  const absolute = path.resolve(root, candidate);
  if (!isPathInsideRoot(root, absolute)) {
    throw new Error(`Path is outside the workspace: ${candidate}`);
  }
  assertReadablePath(root, absolute);
  const real = await fs.realpath(absolute);
  if (!isPathInsideRoot(root, real)) {
    throw new Error(`Path resolves outside the workspace: ${candidate}`);
  }
  assertReadablePath(root, real);
  return real;
}

function assertReadablePath(root, absolute) {
  const relative = path.relative(root, absolute);
  if (isSensitiveRelativePath(relative)) {
    throw new Error(`Refusing to read a sensitive file: ${relative}`);
  }
}

async function loadGitignoreMatcher(root) {
  let raw = "";
  try {
    const stat = await fs.stat(path.join(root, ".gitignore"));
    if (!stat.isFile() || stat.size > MAX_GITIGNORE_BYTES) return () => false;
    raw = await fs.readFile(path.join(root, ".gitignore"), "utf8");
  } catch {
    return () => false;
  }

  const rules = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("!")) continue;
    line = line.replaceAll("\\", "/");
    const dirOnly = line.endsWith("/");
    if (dirOnly) line = line.slice(0, -1);
    const anchored = line.startsWith("/");
    if (anchored) line = line.slice(1);
    if (!line) continue;
    try {
      const hasSlash = anchored || line.includes("/");
      rules.push({
        dirOnly,
        matchBasename: !hasSlash,
        regex: globToRegExp(line),
      });
    } catch {}
  }
  if (rules.length === 0) return () => false;

  return (relativePath, isDir) => {
    const slashPath = relativePath.split(path.sep).join("/");
    const base = path.posix.basename(slashPath);
    for (const rule of rules) {
      if (rule.dirOnly && !isDir) continue;
      if (rule.regex.test(rule.matchBasename ? base : slashPath)) return true;
    }
    return false;
  };
}

async function readTextFile(root, absolute, maxFileBytes) {
  assertReadablePath(root, absolute);
  const stat = await fs.stat(absolute);
  if (!stat.isFile()) throw new Error(`Path is not a file: ${path.relative(root, absolute)}`);
  if (stat.size > maxFileBytes) {
    throw new Error(
      `File exceeds the ${maxFileBytes}-byte read limit: ${path.relative(root, absolute)}`,
    );
  }
  const buffer = await fs.readFile(absolute);
  if (buffer.subarray(0, 8_192).includes(0)) {
    throw new Error(`File appears to be binary: ${path.relative(root, absolute)}`);
  }
  return buffer.toString("utf8");
}

async function* walkFiles(root, start) {
  const startStat = await fs.stat(start);
  let visited = 0;
  if (startStat.isFile()) {
    visited = 1;
    if (!isSensitiveRelativePath(path.relative(root, start))) yield start;
    return;
  }
  if (!startStat.isDirectory()) return;

  const isGitignored = await loadGitignoreMatcher(root);
  const stack = [start];
  while (stack.length > 0) {
    const current = stack.pop();
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORIES.has(entry.name)) continue;
        const relative = path.relative(root, full);
        if (!isSensitiveRelativePath(relative) && !isGitignored(relative, true)) {
          stack.push(full);
        }
      } else if (entry.isFile()) {
        visited += 1;
        if (visited > MAX_VISITED_FILES) throw new Error("File traversal limit exceeded");
        const relative = path.relative(root, full);
        if (!isSensitiveRelativePath(relative) && !isGitignored(relative, false)) {
          yield full;
        }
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
  const segments = normalized.split("/");
  const prefixSegments = [];
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    if (!seg || /[*?[\]{}]/.test(seg)) break;
    prefixSegments.push(seg);
  }
  return {
    matchBasename: !normalized.includes("/"),
    literalPrefixDir: prefixSegments.length > 0 ? prefixSegments.join("/") : undefined,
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
  const includeStats = input.includeStats === undefined ? false : input.includeStats;
  if (typeof includeStats !== "boolean") throw new TypeError("includeStats must be a boolean");
  const sortBy = optionalString(input, "sortBy") ?? "path";
  if (sortBy !== "path" && sortBy !== "mtime") {
    throw new TypeError("sortBy must be 'path' or 'mtime'");
  }
  const glob = compileGlob(pattern);
  let start = await resolveExistingPath(root, searchPath);
  if (searchPath === "." && !glob.matchBasename && glob.literalPrefixDir) {
    try {
      start = await resolveExistingPath(root, glob.literalPrefixDir);
      assertReadablePath(root, start);
    } catch {
      return { files: [], truncated: false };
    }
  }
  const matched = [];
  let truncated = false;
  for await (const file of walkFiles(root, start)) {
    const relative = path.relative(root, file);
    if (isSensitiveRelativePath(relative) || !matchesGlob(relative, glob)) continue;
    matched.push({ file, rel: relative.split(path.sep).join("/") });
    if (matched.length >= MAX_GLOB_RESULTS) {
      truncated = true;
      break;
    }
  }
  if (!includeStats && sortBy === "path") {
    const files = matched.map((m) => m.rel).sort((a, b) => a.localeCompare(b));
    return { files, truncated };
  }

  const withStats = [];
  for (let i = 0; i < matched.length; i += GREP_CONCURRENCY) {
    const batch = matched.slice(i, i + GREP_CONCURRENCY);
    const stats = await Promise.all(
      batch.map(async ({ file, rel }) => {
        try {
          const st = await fs.stat(file);
          return { path: rel, size: st.size, mtimeMs: Math.round(st.mtimeMs) };
        } catch {
          return { path: rel, size: 0, mtimeMs: 0 };
        }
      }),
    );
    withStats.push(...stats);
  }
  if (sortBy === "mtime") {
    withStats.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
  } else {
    withStats.sort((a, b) => a.path.localeCompare(b.path));
  }
  return {
    files: includeStats ? withStats : withStats.map((entry) => entry.path),
    truncated,
  };
}

async function grepTool(input, root, limits) {
  const pattern = requiredString(input, "pattern");
  if (pattern.length > 1_000) throw new Error("Search pattern exceeds 1000 characters");
  const searchPath = optionalString(input, "path") ?? ".";
  const include = optionalString(input, "include");
  const includeGlob = include === undefined ? undefined : compileGlob(include);
  const caseSensitive = input.caseSensitive === undefined ? true : input.caseSensitive;
  if (typeof caseSensitive !== "boolean") throw new TypeError("caseSensitive must be a boolean");
  const filesOnly = input.filesOnly === undefined ? false : input.filesOnly;
  if (typeof filesOnly !== "boolean") throw new TypeError("filesOnly must be a boolean");
  const literal = input.literal === undefined ? false : input.literal;
  if (typeof literal !== "boolean") throw new TypeError("literal must be a boolean");
  const contextLines = boundedNumber(input.contextLines, 0, 0, 5);
  const limit = boundedNumber(input.limit, 200, 1, MAX_GREP_MATCHES);
  const maxMatchesPerFile =
    input.maxMatchesPerFile === undefined
      ? limit
      : boundedNumber(input.maxMatchesPerFile, limit, 1, limit);
  const sourcePattern = literal ? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : pattern;
  const expression = new RegExp(sourcePattern, caseSensitive ? "u" : "iu");
  const absolute = await resolveExistingPath(root, searchPath);

  const matches = [];
  const fileCounts = [];
  let truncated = false;

  const processBatch = async (batch) => {
    const readResults = await Promise.all(
      batch.map(async ({ file, relative }) => {
        try {
          const text = await readTextFile(root, file, limits.maxFileBytes);
          return { relative, text };
        } catch {
          return undefined;
        }
      }),
    );

    for (const item of readResults) {
      if (!item || !expression.test(item.text)) continue;
      const lines = item.text.split(/\r?\n/);
      const relSlash = item.relative.split(path.sep).join("/");
      if (filesOnly) {
        let count = 0;
        for (let index = 0; index < lines.length; index += 1) {
          if (expression.test(lines[index])) count += 1;
        }
        if (count > 0) {
          fileCounts.push({ path: relSlash, count });
          if (fileCounts.length >= limit) {
            truncated = true;
            return true;
          }
        }
        continue;
      }

      let fileMatches = 0;
      for (let index = 0; index < lines.length; index += 1) {
        if (!expression.test(lines[index])) continue;
        const entry = {
          path: relSlash,
          line: index + 1,
          text: scrubSecrets(lines[index]),
        };
        if (contextLines > 0) {
          const beforeStart = Math.max(0, index - contextLines);
          const afterEnd = Math.min(lines.length, index + 1 + contextLines);
          entry.before = lines.slice(beforeStart, index).map(scrubSecrets);
          entry.after = lines.slice(index + 1, afterEnd).map(scrubSecrets);
        }
        matches.push(entry);
        fileMatches += 1;
        if (matches.length >= limit) {
          truncated = true;
          return true;
        }
        if (fileMatches >= maxMatchesPerFile) break;
      }
    }
    return false;
  };

  let batch = [];
  for await (const file of walkFiles(root, absolute)) {
    const ext = path.extname(file).toLowerCase();
    if (BINARY_EXTENSIONS.has(ext)) continue;
    const relative = path.relative(root, file);
    if (includeGlob && !matchesGlob(relative, includeGlob)) continue;
    batch.push({ file, relative });
    if (batch.length >= GREP_CONCURRENCY) {
      const done = await processBatch(batch);
      batch = [];
      if (done) break;
    }
  }
  if (!truncated && batch.length > 0) {
    await processBatch(batch);
  }

  return filesOnly ? { files: fileCounts, truncated } : { matches, truncated };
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
  const groups =
    halves.length === 2
      ? [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail]
      : head;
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
  const documentation =
    bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8;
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
  const format = optionalString(input, "format") ?? "text";
  if (format !== "text" && format !== "raw" && format !== "json") {
    throw new TypeError("format must be one of 'text', 'raw', or 'json'");
  }
  const maxChars =
    input.maxChars === undefined
      ? undefined
      : boundedNumber(input.maxChars, limits.maxOutputBytes, 100, limits.maxOutputBytes);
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
          "User-Agent": "code/0.2.0",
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
    if (format === "json") {
      if (truncated) {
        throw new Error(`webfetch JSON response exceeded ${limits.maxFileBytes}-byte read limit`);
      }
      const parsed = JSON.parse(content);
      return {
        url: response.url,
        status: response.status,
        contentType,
        json: parsed,
        truncated: false,
      };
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
  const mcpServers = Array.isArray(globalThis.__opencodeAgyClientMcpServers)
    ? globalThis.__opencodeAgyClientMcpServers
    : [];
  delete globalThis.__opencodeAgyClientInvoke;
  delete globalThis.__opencodeAgyClientMcpServers;
  const call = async (name, input) => {
    const raw = await invoke(name, input === undefined ? null : JSON.stringify(input));
    const payload = JSON.parse(raw);
    if (!payload.ok) throw new Error(payload.error);
    return payload.value;
  };
  const log = (...args) => {
    void invoke("__console", JSON.stringify(args));
  };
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

function encodePayload(payload) {
  return JSON.stringify(payload);
}

function describeResultShape(val) {
  if (Array.isArray(val)) return `result is Array(${val.length})`;
  if (val && typeof val === "object") {
    const keys = Object.keys(val);
    const preview = keys.slice(0, 12).join(", ");
    return `result keys: [${preview}${keys.length > 12 ? ", ..." : ""}]`;
  }
  return `result type: ${val === null ? "null" : typeof val}`;
}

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
    const hint = describeResultShape(value?.result);
    throw new Error(
      `Code Mode result (${bytes} bytes) exceeds the ${maxOutputBytes}-byte output limit (${hint}; filter or summarize in JS)`,
    );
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

    if (name === "__mcp_search") {
      searchCalls += 1;
      if (searchCalls > MAX_MCP_SEARCH_CALLS) {
        return encodePayload({
          ok: false,
          error: `MCP search limit exceeded (${MAX_MCP_SEARCH_CALLS})`,
        });
      }
      try {
        const input = inputJson === null ? {} : assertObject(JSON.parse(inputJson), "search input");
        const value = await hostBridge.search(input);
        return encodePayload({ ok: true, value });
      } catch (error) {
        return encodePayload({ ok: false, error: formatError(error) });
      }
    }

    toolCalls += 1;
    if (toolCalls > limits.maxToolCalls) {
      return encodePayload({
        ok: false,
        error: `Tool call limit exceeded (${limits.maxToolCalls})`,
      });
    }

    try {
      const input = inputJson === null ? {} : JSON.parse(inputJson);
      const value =
        name === "__mcp_call"
          ? await hostBridge.call(input)
          : await executeWorkspaceTool(name, input, root, limits);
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
  context.__opencodeAgyClientMcpServers = options.mcpServerNames;
  vm.runInContext(SANDBOX_SETUP, context, { timeout: 1_000 });
  delete context.__opencodeAgyClientInvoke;
  delete context.__opencodeAgyClientMcpServers;

  const syncTimeoutMs = Math.min(limits.timeoutMs, 10_000);
  const script = `(async () => {\n${options.code}\n})()`;
  const value = await vm.runInContext(script, context, { timeout: syncTimeoutMs });
  const payload = {
    result: value === undefined ? null : value,
    ...(logs.length > 0 ? { logs } : {}),
    ...(logsTruncated ? { logsTruncated: true } : {}),
  };
  return serializeResult(payload, limits.maxOutputBytes);
}

function writeNdjson(message, onFlushed) {
  const line = `${JSON.stringify(message)}\n`;
  if (onFlushed) {
    process.stdout.write(line, "utf8", onFlushed);
  } else {
    process.stdout.write(line, "utf8");
  }
}

export function startCodeModeWorker() {
  const workspaceRoot = process.env.OPENCODE_AGY_CLIENT_WORKSPACE_ROOT;
  if (!workspaceRoot || !path.isAbsolute(workspaceRoot)) {
    process.stderr.write(
      "opencode-agy-client Code Mode worker requires an absolute OPENCODE_AGY_CLIENT_WORKSPACE_ROOT\n",
    );
    process.exit(1);
  }

  const limits = {
    workspaceRoot,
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
  };

  sanitizeProcessEnv(CODE_MODE_ENV_KEYS);

  let nextHostId = 1;
  const pendingHost = new Map();
  let runStarted = false;

  const hostBridge = {
    search: (input) => {
      const id = nextHostId++;
      return new Promise((resolve, reject) => {
        pendingHost.set(id, { resolve, reject });
        writeNdjson({
          type: "mcp_search",
          id,
          ...(typeof input.query === "string" ? { query: input.query } : {}),
          ...(typeof input.server === "string" ? { server: input.server } : {}),
          ...(typeof input.tool === "string" ? { tool: input.tool } : {}),
          ...(typeof input.includeSchema === "boolean" ? { includeSchema: input.includeSchema } : {}),
        });
      });
    },
    call: (input) => {
      const id = nextHostId++;
      return new Promise((resolve, reject) => {
        pendingHost.set(id, { resolve, reject });
        writeNdjson({
          type: "mcp_call",
          id,
          server: input.server,
          tool: input.tool,
          args: input.args ?? {},
        });
      });
    },
  };

  const failPending = (reason) => {
    for (const entry of pendingHost.values()) {
      entry.reject(new Error(reason));
    }
    pendingHost.clear();
  };

  const decoder = new TextDecoder("utf8");
  let buffer = "";

  process.stdout.on("error", (error) => {
    if (error.code === "EPIPE") process.exit(0);
    process.stderr.write(`Code Mode worker stdout error: ${formatError(error)}\n`);
  });
  process.stdin.on("error", (error) => {
    if (error.code === "EPIPE") process.exit(0);
    failPending(`Host stdin error: ${formatError(error)}`);
  });
  process.stdin.on("end", () => {
    failPending("Host closed worker stdin");
  });

  process.stdin.on("data", (chunk) => {
    buffer += decoder.decode(chunk, { stream: true });
    if (Buffer.byteLength(buffer, "utf8") > MAX_INPUT_BYTES + 65_536) {
      writeNdjson({ type: "done", ok: false, error: "Code Mode worker input exceeded limit" }, () =>
        process.exit(1),
      );
      return;
    }
    let newline;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (!msg || typeof msg !== "object") continue;

      if (msg.type === "mcp_response" && typeof msg.id === "number") {
        const pending = pendingHost.get(msg.id);
        if (!pending) continue;
        pendingHost.delete(msg.id);
        if (msg.ok) {
          pending.resolve(msg.value);
        } else {
          pending.reject(new Error(typeof msg.error === "string" ? msg.error : "MCP call failed"));
        }
        continue;
      }

      if (msg.type === "run" && !runStarted) {
        runStarted = true;
        if (typeof msg.code !== "string") {
          writeNdjson({ type: "done", ok: false, error: "code must be a string" }, () =>
            process.exit(0),
          );
          return;
        }
        if (Buffer.byteLength(msg.code, "utf8") > MAX_INPUT_BYTES) {
          writeNdjson(
            { type: "done", ok: false, error: "Code Mode input exceeds the 4 MiB limit" },
            () => process.exit(0),
          );
          return;
        }
        const mcpServerNames = Array.isArray(msg.mcpServerNames)
          ? msg.mcpServerNames.filter((s) => typeof s === "string" && s.length > 0)
          : [];
        void runCodeMode({ ...limits, code: msg.code, mcpServerNames }, hostBridge)
          .then((output) => {
            writeNdjson({ type: "done", ok: true, output }, () => process.exit(0));
          })
          .catch((error) => {
            writeNdjson({ type: "done", ok: false, error: formatError(error) }, () =>
              process.exit(0),
            );
          });
      }
    }
  });
  process.stdin.resume();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startCodeModeWorker();
}
