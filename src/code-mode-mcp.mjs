import { randomBytes } from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import nodeModule from "node:module";
import { Host, Runtime } from "psychoscript";
import { PEM_TRIGGER_RE, analyzeSecretTriggers, editDistance, fitsUtf8Bytes, formatError, hasNonDriveColon, isPathInsideRoot, isSensitiveExternalPath, isSensitiveRelativePath, sanitizeProcessEnv, scrubDeepValue, scrubSecrets, suggestNames, toPosixPath, utf8SafePrefixEnd } from "./security.mjs";

const stripTypeScriptTypes = typeof nodeModule?.stripTypeScriptTypes === "function" ? nodeModule.stripTypeScriptTypes : undefined;
const TS_STRIP_PREFIX = "async function __codeModeScriptBody() {\n";
const TS_STRIP_SUFFIX = "\n}";
const TS_SYNTAX_MARKER_RE = /:|<|\bas\s|\bsatisfies\b|\b(?:interface|type|enum|declare|readonly|private|public|protected|override|abstract|implements)\s/;

function stripErasableTypeScript(code) {
  if (!stripTypeScriptTypes || typeof code !== "string" || !code || !TS_SYNTAX_MARKER_RE.test(code)) return code;
  try {
    const stripped = stripTypeScriptTypes(`${TS_STRIP_PREFIX}${code}${TS_STRIP_SUFFIX}`);
    if (typeof stripped !== "string") return code;
    if (!stripped.startsWith(TS_STRIP_PREFIX) || !stripped.endsWith(TS_STRIP_SUFFIX)) return code;
    return stripped.slice(TS_STRIP_PREFIX.length, stripped.length - TS_STRIP_SUFFIX.length);
  } catch {
    return code;
  }
}

const MAX_INPUT_BYTES = 4 * 1024 * 1024;
const MAX_WORKER_RUNS = 50;
const MAX_WORKER_RSS_BYTES = 256 * 1024 * 1024;
const MAX_GLOB_RESULTS = 1_000;
const MAX_GLOB_SCAN = 20_000;
const MAX_GREP_MATCHES = 1_000;
const MAX_RECORDED_CALLS = 64;
const FORBIDDEN_FETCH_HEADERS = new Set(["host", "authorization", "proxy-authorization", "cookie", "connection", "content-length", "transfer-encoding", "upgrade", "te"]);
const SAFE_CROSS_ORIGIN_HEADERS = new Set(["accept", "accept-language", "user-agent", "cache-control"]);
const FETCH_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const GREP_CONCURRENCY = 12;
const IGNORED_BASENAMES = new Set([".git", ".cache", ".next", ".nuxt", ".turbo", ".venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", "build", "coverage", "dist", "node_modules", "target", "venv"]);
const WALK_CONCURRENCY = 16;
const SENSITIVE_PATH_OPTIONS = Object.freeze({ blockGitDir: true, blockColonSegments: true });
const IS_WIN32 = process.platform === "win32";

async function mapWithBoundedConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}
const CODE_MODE_ENV_KEYS = ["OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES", "OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES", "OPENCODE_AGY_CLIENT_CODE_MODE_TIMEOUT_MS", "OPENCODE_AGY_CLIENT_WORKSPACE_ROOT"];
const BINARY_EXTENSIONS = new Set([".7z", ".avi", ".bmp", ".db", ".dll", ".dta", ".dylib", ".eot", ".exe", ".gif", ".gz", ".ico", ".jpeg", ".jpg", ".lockb", ".mov", ".mp3", ".mp4", ".parquet", ".pdf", ".png", ".pyc", ".rar", ".so", ".sqlite", ".sqlite3", ".tar", ".ttf", ".wasm", ".wav", ".webp", ".woff", ".woff2", ".zip"]);
const DIAGNOSTIC_KINDS = new Set(["ParseError", "UnsupportedSyntax", "UnknownTool", "InvalidToolInput", "InvalidToolOutput", "InvalidDataValue", "ToolCallLimitExceeded", "TimeoutExceeded", "ToolFailure", "ExecutionFailure", "Truncated"]);
const DIAGNOSTIC_HINTS = [
  [/(?:Unknown identifier '?)(setTimeout|setInterval|setImmediate|clearTimeout|clearInterval)'?\b|\b(setTimeout|setInterval|setImmediate|clearTimeout|clearInterval)\b[^.\n]*\bnot defined\b/, "No timers (setTimeout/setInterval/setImmediate/clearTimeout/clearInterval) exist in Code Mode; use tool timeoutMs options or return immediately."],
  [/(?:Unknown identifier '?)(eval|Function)'?\b|\b(eval|Function)\b[^.\n]*\bnot defined\b/, "Dynamic eval/Function is unavailable in Code Mode; run static JS directly."],
  [/(?:Unknown identifier '?)(require|process|Buffer)'?\b|\b(require|process|Buffer)\b[^.\n]*\bnot defined\b|Cannot import\s+"[^"]+": this runtime doesn'?t provide it/, "Node globals (require/process/Buffer) and module imports are unavailable in Code Mode; use tools.* and standard JS."],
];
const NAMED_HTML_ENTITIES = { "&nbsp;": " ", "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&apos;": "'", "&ndash;": "-", "&mdash;": "--", "&hellip;": "...", "&copy;": "(c)", "&rarr;": "->", "&larr;": "<-" };

const readEnvNumber = (name, fallback, min, max) => { const value = Number(process.env[name]); return process.env[name] !== undefined && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback; };
const boundedNumber = (value, fallback, min, max) => typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;

function normalizeDiagnostic(raw) {
  const kind = typeof raw?.kind === "string" && DIAGNOSTIC_KINDS.has(raw.kind) ? raw.kind : "ExecutionFailure";
  const loc = raw?.location && Number.isFinite(raw.location.line) && Number.isFinite(raw.location.column) && typeof raw.location.line === "number" && typeof raw.location.column === "number" ? { line: Math.trunc(raw.location.line), column: Math.trunc(raw.location.column) } : undefined;
  const suggestions = [], seen = new Set();
  for (const s of Array.isArray(raw?.suggestions) ? raw.suggestions : []) {
    if (typeof s !== "string" || !s) continue;
    const scrubbed = formatError(s);
    if (scrubbed && !seen.has(scrubbed)) { seen.add(scrubbed); if (suggestions.push(scrubbed) >= 6) break; }
  }
  const message = formatError(raw?.message ?? raw);
  if (kind === "ExecutionFailure") {
    const extra = DIAGNOSTIC_HINTS.find(([re]) => re.test(message))?.[1];
    if (extra && !seen.has(extra) && suggestions.length < 6) suggestions.push(extra);
  }
  return { kind, message, ...(loc ? { location: loc } : {}), ...(suggestions.length > 0 ? { suggestions } : {}) };
}

export class DiagnosticError extends Error {
  constructor(diagnostic, logs, logsTruncated, toolCalls) {
    super(diagnostic?.message ?? "Code Mode execution failed");
    this.name = "DiagnosticError"; this.diagnostic = diagnostic;
    if (logs !== undefined) this.logs = logs;
    if (logsTruncated !== undefined) this.logsTruncated = logsTruncated;
    if (toolCalls !== undefined) this.toolCalls = toolCalls;
  }
}

const failInput = (msg) => { throw new TypeError(msg); };
const isPlainRecord = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const assertObject = (v, label) => (!isPlainRecord(v) ? failInput(`${label} must be an object`) : v);
const requiredString = (input, key) => (typeof input[key] !== "string" || !input[key].trim() ? failInput(`${key} must be a non-empty string`) : input[key]);
const optionalString = (input, key) => (input[key] !== undefined && typeof input[key] !== "string" ? failInput(`${key} must be a string`) : input[key]);
const assertBoolean = (input, key, def) => { const v = input[key] ?? def; return typeof v !== "boolean" ? failInput(`${key} must be a boolean`) : v; };

export function scrubJsonValue(rawText) {
  return scrubDeepValue(JSON.parse(rawText));
}

function assertReadablePath(absolute, rootOrDisplay, isExternal = false) {
  if (isExternal) {
    if (isSensitiveExternalPath(absolute)) {
      const display = scrubSecrets(path.posix.basename(toPosixPath(rootOrDisplay ?? absolute)) || "external path");
      throw new Error(`Refusing to access a sensitive path: ${display}`);
    }
    return;
  }
  const relative = path.relative(rootOrDisplay, absolute);
  if (isSensitiveRelativePath(relative, SENSITIVE_PATH_OPTIONS)) throw new Error(`Refusing to access a sensitive path: ${relative}`);
}

function formatDisplayPath(root, absolute, isExternal) {
  return isExternal ? toPosixPath(absolute) : (toPosixPath(path.relative(root, absolute)) || ".");
}

const isMissingPathError = (error) => Boolean(error) && typeof error === "object" && (error.code === "ENOENT" || error.code === "ENOTDIR");
async function safeRealpath(target) { try { return await fs.realpath(target); } catch { return undefined; } }
async function realDirectoryInsideRoot(root, target) {
  const real = await safeRealpath(target);
  if (!real || !isPathInsideRoot(root, real)) return undefined;
  try { return (await fs.stat(real)).isDirectory() ? real : undefined; } catch { return undefined; }
}

async function resolveAccessiblePath(root, candidate, context) {
  if (typeof candidate !== "string" || !candidate.trim()) throw new TypeError("path must be a non-empty string");
  if (hasNonDriveColon(candidate)) throw new Error(`Refusing to access path containing a colon or NTFS Alternate Data Stream: ${candidate}`);
  const checkExternalPath = context?.checkExternalPath, tool = context?.tool ?? "read", pattern = context?.pattern;
  const requestExternalApproval = async (targetPath, boundaryDir) => {
    for (const p of [boundaryDir, targetPath]) assertReadablePath(p, toPosixPath(p), true);
    const approved = await checkExternalPath({ tool, targetPath, boundaryDir, ...(pattern !== undefined ? { pattern } : {}) });
    if (!approved || typeof approved.boundary !== "string" || !path.isAbsolute(approved.boundary)) throw new Error(`External path permission returned an invalid approved directory for: ${candidate}`);
    const approvedBoundary = await fs.realpath(approved.boundary);
    assertReadablePath(approvedBoundary, toPosixPath(approvedBoundary), true);
    return approvedBoundary;
  };
  const lexical = path.resolve(root, candidate); let real;
  if (isPathInsideRoot(root, lexical)) {
    assertReadablePath(lexical, root);
    try { real = await fs.realpath(lexical); } catch (error) {
      if (!isMissingPathError(error)) throw error;
      const recovered = await recoverCanonicalPath(root, lexical);
      if (!recovered) throw await buildMissingReadError(root, candidate, lexical);
      real = recovered;
    }
    if (isPathInsideRoot(root, real)) { assertReadablePath(real, root); return { real, boundary: root, isExternal: false, stat: undefined }; }
  } else {
    assertReadablePath(lexical, toPosixPath(lexical), true);
    if (typeof checkExternalPath !== "function") throw new Error(`Path is outside the workspace: ${candidate} (request access within the workspace or an approved directory)`);
    try { real = await fs.realpath(lexical); } catch (error) {
      if (!isMissingPathError(error)) throw error;
      let cursor = lexical, ancestorReal, suffixSegments = [];
      for (;;) {
        const parent = path.dirname(cursor);
        if (parent === cursor) break;
        suffixSegments.unshift(path.basename(cursor));
        cursor = parent;
        try { const candidateReal = await fs.realpath(cursor); if ((await fs.stat(candidateReal)).isDirectory()) { ancestorReal = candidateReal; break; } } catch {}
      }
      if (!ancestorReal) throw new Error(`Path not found: ${toPosixPath(lexical)}`);
      const syntheticTarget = suffixSegments.length > 0 ? path.join(ancestorReal, ...suffixSegments) : ancestorReal;
      if (isPathInsideRoot(root, syntheticTarget)) {
        assertReadablePath(syntheticTarget, root);
        const recovered = await recoverCanonicalPath(root, syntheticTarget);
        if (recovered) return { real: recovered, boundary: root, isExternal: false, stat: undefined };
        throw await buildMissingReadError(root, candidate, syntheticTarget);
      }
      assertReadablePath(ancestorReal, toPosixPath(ancestorReal), true); assertReadablePath(syntheticTarget, toPosixPath(syntheticTarget), true);
      const approvedBoundary = await requestExternalApproval(syntheticTarget, ancestorReal);
      if (!isPathInsideRoot(approvedBoundary, syntheticTarget)) throw new Error(`Path resolves outside the approved directory: ${candidate}`);
      const recovered = await recoverCanonicalPath(approvedBoundary, syntheticTarget, { external: true });
      if (recovered) {
        if (!isPathInsideRoot(approvedBoundary, recovered)) throw new Error(`Path resolves outside the approved directory: ${candidate}`);
        assertReadablePath(recovered, toPosixPath(recovered), true);
        return { real: recovered, boundary: approvedBoundary, isExternal: true, stat: undefined };
      }
      throw await buildMissingReadError(approvedBoundary, candidate, syntheticTarget, { external: true });
    }
  }
  assertReadablePath(real, toPosixPath(real), true);
  if (typeof checkExternalPath !== "function") throw new Error(`Path resolves outside the workspace: ${candidate}`);
  const stat = await fs.stat(real), boundaryDir = stat.isDirectory() ? real : path.dirname(real);
  const approvedBoundary = await requestExternalApproval(real, boundaryDir), finalReal = await fs.realpath(real);
  if (!isPathInsideRoot(approvedBoundary, finalReal)) throw new Error(`Path resolves outside the approved directory: ${candidate}`);
  assertReadablePath(finalReal, toPosixPath(finalReal), true);
  return { real: finalReal, boundary: approvedBoundary, isExternal: true, stat: finalReal === real ? stat : await fs.stat(finalReal) };
}

// Path.matchesGlob dot-segment behavior differs between Node and Bun, so calibrate it once at module load.
const STAR_GLOB_MATCHES_DOT = path.matchesGlob(".hidden", "**/*") && path.matchesGlob("a/.hidden", "**/*");
const GLOB_CASE_VARIANT_MATCHES = (() => { try { return path.matchesGlob("AbC", "a?c") || path.matchesGlob("AbC", "abc"); } catch { return false; } })();
const DOT_SEGMENT_RE = /(?:^|\/)\./;

export function normalizeGlobPattern(pattern) {
  if (typeof pattern !== "string" || !pattern.trim()) throw new TypeError("pattern must be a non-empty string");
  let normalized = pattern.trim().replaceAll("\\", "/");
  if (normalized.length > 4_096) throw new Error("Glob pattern exceeds 4096 characters");
  if (path.posix.isAbsolute(normalized) || /^[A-Za-z]:\//.test(normalized)) throw new Error("Glob patterns must be relative to the workspace (pass the directory in the path option instead).");
  if (normalized.split("/").includes("..")) throw new Error("Glob patterns cannot contain '..' (pass the directory in the path option instead).");
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  if (!normalized) throw new TypeError("pattern must be a non-empty string");
  return normalized.includes("/") ? normalized : `**/${normalized}`;
}

const GLOB_META_RE = /[*?[\]{}\\!()+@|]/;
const ASCII_SAFE_RE = /^[\x20-\x7e]+$/;

export function createGlobPrecheck(pattern) {
  if (typeof pattern !== "string" || !pattern.startsWith("**/")) return undefined;
  const tail = pattern.slice(3);
  if (!tail || tail.includes("/") || !ASCII_SAFE_RE.test(tail)) return undefined;
  if (tail.startsWith("*.")) {
    const ext = tail.slice(2);
    if (!ext || GLOB_META_RE.test(ext)) return undefined;
    const dotExtLower = `.${ext.toLowerCase()}`;
    return (name) => name.toLowerCase().endsWith(dotExtLower);
  }
  if (!GLOB_META_RE.test(tail)) {
    const baseLower = tail.toLowerCase();
    return (name) => name.toLowerCase() === baseLower;
  }
  return undefined;
}

function extractStaticGlobPrefix(pattern) {
  if (typeof pattern !== "string" || !pattern) return "";
  const prefix = [];
  for (const segment of pattern.split("/").slice(0, -1)) {
    if (!segment || segment === "." || segment === ".." || /[*?\[{!]/.test(segment)) break;
    prefix.push(segment);
  }
  return prefix.join("/");
}

function expandSimpleGlobBraces(pattern) {
  let inClass = false, start = -1, end = -1;
  for (let index = 0; index < pattern.length; index += 1) {
    const ch = pattern[index];
    if (ch === "\\") { index += 1; continue; }
    if (inClass) { if (ch === "]") inClass = false; continue; }
    if (ch === "[") { inClass = true; continue; }
    if (start === -1) { if (ch === "}") return null; if (ch === "{") start = index; }
    else if (ch === "{") return null;
    else if (ch === "}") { end = index; break; }
  }
  if (start === -1) return inClass ? null : [pattern];
  if (end === -1) return null;
  const inner = pattern.slice(start + 1, end);
  if (!inner.includes(",")) return null;
  const alternatives = inner.split(",");
  if (alternatives.some((alt) => alt.includes("{") || alt.includes("}"))) return null;
  const head = pattern.slice(0, start), tail = pattern.slice(end + 1), expanded = [];
  for (const alt of alternatives) {
    const rest = expandSimpleGlobBraces(`${head}${alt}${tail}`);
    if (rest === null) return null;
    expanded.push(...rest);
    if (expanded.length > 32) return null;
  }
  return expanded;
}

const collapseRedundantGlobstarSegments = (pattern) => pattern.replace(/(^|\/)\*\*(?:\/\*\*)+(?=\/|$)/g, "$1**");

function globPatternToRegExpSource(pattern) {
  if (!pattern || pattern.includes("//") || pattern.endsWith("/") || pattern.includes("\\") || pattern.includes("***")) return null;
  let source = "^";
  let index = 0;
  while (index < pattern.length) {
    if (pattern.startsWith("/**/", index)) { source += "(?:/[^/]+)*/"; index += 4; continue; }
    if (index === 0 && pattern.startsWith("**/", index)) { source += "(?:[^/]+/)*"; index += 3; continue; }
    if (pattern.startsWith("/**", index) && index + 3 === pattern.length) { source += "(?:/.*)?"; index += 3; continue; }
    const ch = pattern[index];
    if (ch === "*") {
      if (pattern[index + 1] === "(") return null;
      if (index === 0 && pattern.startsWith("**", index) && index + 2 === pattern.length) { source += ".*"; index += 2; continue; }
      while (index < pattern.length && pattern[index] === "*") index += 1;
      source += "[^/]*";
      continue;
    }
    if (ch === "?") {
      if (pattern[index + 1] === "(") return null;
      source += "[^/]"; index += 1; continue;
    }
    if (ch === "[") {
      let close = index + 1;
      if (pattern[close] === "!" || pattern[close] === "^") close += 1;
      if (pattern[close] === "]") close += 1;
      while (close < pattern.length && pattern[close] !== "]") close += 1;
      if (close >= pattern.length) return null;
      let body = pattern.slice(index + 1, close);
      let negated = false;
      if (body.startsWith("!")) { negated = true; body = body.slice(1); }
      else if (body.startsWith("^")) return null;
      if (!body || body.includes("/") || body.includes("\\") || body.includes("[") || body.includes("]")) return null;
      source += negated ? `[^${body}/]` : `[${body}]`;
      index = close + 1;
      continue;
    }
    if (ch === "{" || ch === "}" || ch === "(" || ch === ")" || ch === "|") return null;
    if ((ch === "+" || ch === "@" || ch === "!") && pattern[index + 1] === "(") return null;
    source += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    index += 1;
  }
  return `${source}$`;
}

function compileGlobMatcher(pattern) {
  if (typeof pattern !== "string" || !pattern) return null;
  const expanded = expandSimpleGlobBraces(pattern);
  if (expanded === null || expanded.length === 0) return null;
  const regexes = [], insensitiveRegexes = [];
  for (const item of expanded) {
    const source = globPatternToRegExpSource(collapseRedundantGlobstarSegments(item));
    if (source === null) return null;
    try { regexes.push(new RegExp(source)); if (GLOB_CASE_VARIANT_MATCHES) insensitiveRegexes.push(new RegExp(source, "i")); } catch { return null; }
  }
  return (relToStart) => {
    if (DOT_SEGMENT_RE.test(relToStart)) return path.matchesGlob(relToStart, pattern);
    if (regexes.some((regex) => regex.test(relToStart))) return true;
    return insensitiveRegexes.length > 0 && insensitiveRegexes.some((regex) => regex.test(relToStart)) ? path.matchesGlob(relToStart, pattern) : false;
  };
}

async function* iterateSafeFiles(root, start, pattern, options) {
  const external = options?.external === true;
  const skipBinaryExtensions = options?.skipBinaryExtensions === true;
  const needStats = options?.needStats === true;
  const onSkipped = options?.onSkipped;
  const isSensitiveEntry = (relative, absolute) => external
    ? isSensitiveExternalPath(absolute)
    : isSensitiveRelativePath(relative, SENSITIVE_PATH_OPTIONS);
  const globPrecheck = createGlobPrecheck(pattern);
  const dirRealCache = new Map();
  const resolveDirReal = async (dir) => {
    if (!dirRealCache.has(dir)) dirRealCache.set(dir, await safeRealpath(dir));
    return dirRealCache.get(dir);
  };
  const startStat = options?.startStat ?? await fs.stat(start);
  if (startStat.isFile()) {
    const rel = path.relative(root, start), normalized = toPosixPath(rel);
    if (!path.matchesGlob(normalized, pattern) && !path.matchesGlob(path.posix.basename(normalized), pattern)) return;
    if (!isSensitiveEntry(rel, start)) {
      if (skipBinaryExtensions && BINARY_EXTENSIONS.has(path.extname(start).toLowerCase())) { onSkipped?.(); return; }
      yield { full: start, rel: external ? toPosixPath(start) : normalized, stat: startStat };
    }
    return;
  }
  if (!startStat.isDirectory()) return;
  const globTail = globPrecheck && pattern.startsWith("**/") ? pattern.slice(3) : undefined;
  const globIsExt = globTail?.startsWith("*.") === true;
  const globIsExact = globTail !== undefined && !globIsExt;
  const globExtSuffix = globIsExt ? `.${globTail.slice(2)}` : undefined;
  const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  const relativeFromRoot = (target) => {
    if (target === root) return "";
    if (target.startsWith(rootPrefix)) return target.slice(rootPrefix.length);
    return path.relative(root, target);
  };
  const startRel = path.relative(root, start);
  const startPrefixPosix = startRel ? `${toPosixPath(startRel)}/` : "";
  const compiledGlobMatcher = compileGlobMatcher(pattern);
  let walkStart = start;
  const staticPrefix = extractStaticGlobPrefix(pattern);
  if (staticPrefix) {
    const prefixSegments = staticPrefix.split("/");
    if (prefixSegments.some((segment) => IGNORED_BASENAMES.has(segment))) return;
    let cumulative = start;
    let prefixIsDirectory = true;
    for (const segment of prefixSegments) {
      cumulative = path.join(cumulative, segment);
      let segmentStat;
      try { segmentStat = await fs.lstat(cumulative); } catch { return; }
      if (segmentStat.isSymbolicLink() || !segmentStat.isDirectory()) { prefixIsDirectory = false; break; }
    }
    if (!prefixIsDirectory) return;
    const prefixReal = await safeRealpath(cumulative);
    if (!prefixReal || !isPathInsideRoot(root, prefixReal)) return;
    if (isSensitiveEntry(path.relative(root, prefixReal), prefixReal)) return;
    walkStart = cumulative;
  }
  const queue = [{ dir: walkStart, knownReal: undefined }];
  let queueHead = 0;
  while (queueHead < queue.length) {
    const batchDirs = queue.slice(queueHead, queueHead + WALK_CONCURRENCY);
    queueHead += batchDirs.length;
    if (queueHead >= 4_096) { queue.splice(0, queueHead); queueHead = 0; }
    const batchResults = await Promise.all(batchDirs.map(async ({ dir, knownReal }) => {
      const dirReal = knownReal !== undefined ? knownReal : await resolveDirReal(dir);
      if (dirReal === undefined || !isPathInsideRoot(root, dirReal)) return undefined;
      const dirRealRel = relativeFromRoot(dirReal);
      if (isSensitiveEntry(dirRealRel, dirReal)) return undefined;
      let entries;
      try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return undefined; }
      return { dir, dirReal, dirRealRel, entries };
    }));
    const candidates = [];
    for (const result of batchResults) {
      if (!result) continue;
      const { dir, dirReal, dirRealRel, entries } = result;
      const dirIsCanonical = dirReal === dir || (IS_WIN32 && dirReal.toLowerCase() === dir.toLowerCase());
      const dirRealPosix = external ? toPosixPath(dirReal) : "";
      const dirNeedsSystemCheck = external && (/^\/etc(?:\/|$)/i.test(dirRealPosix) || /^\/proc\/[^/]+(?:\/|$)/i.test(dirRealPosix));
      const dirRel = dirIsCanonical ? dirRealRel : relativeFromRoot(dir);
      const dirRelPosix = dirRel ? toPosixPath(dirRel) : "";
      const dirPrefix = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
      const dirRealPrefix = dirIsCanonical ? dirPrefix : (dirReal.endsWith(path.sep) ? dirReal : `${dirReal}${path.sep}`);
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        if (IGNORED_BASENAMES.has(entry.name)) continue;
        const full = `${dirPrefix}${entry.name}`;
        const relative = dirIsCanonical ? undefined : (dirRel ? `${dirRel}${path.sep}${entry.name}` : entry.name);
        const relPosix = dirRelPosix ? `${dirRelPosix}/${entry.name}` : entry.name;
        const isEntrySensitive = () => (dirIsCanonical && !dirNeedsSystemCheck
          ? isSensitiveRelativePath(entry.name, SENSITIVE_PATH_OPTIONS)
          : isSensitiveEntry(dirIsCanonical ? entry.name : relative, full));
        if (entry.isDirectory()) {
          if (isEntrySensitive()) continue;
          queue.push({ dir: full, knownReal: dirIsCanonical ? path.join(dirReal, entry.name) : undefined });
          continue;
        }
        if (!entry.isFile()) continue;
        if (globPrecheck && !globPrecheck(entry.name)) continue;
        const relToStart = startPrefixPosix ? relPosix.slice(startPrefixPosix.length) : relPosix;
        let globMatched;
        if (pattern === "**/*") {
          globMatched = STAR_GLOB_MATCHES_DOT || !DOT_SEGMENT_RE.test(relToStart);
        } else if (globIsExt && entry.name.endsWith(globExtSuffix) && !relToStart.startsWith(".") && !relToStart.includes("/.")) {
          globMatched = true;
        } else if (globIsExact && entry.name === globTail) {
          const slash = relToStart.lastIndexOf("/");
          const dirPart = slash >= 0 ? relToStart.slice(0, slash) : "";
          globMatched = !dirPart.startsWith(".") && !dirPart.includes("/.") ? true : path.matchesGlob(relToStart, pattern);
        } else if (compiledGlobMatcher) {
          globMatched = compiledGlobMatcher(relToStart);
        } else {
          globMatched = path.matchesGlob(relToStart, pattern);
        }
        if (!globMatched) continue;
        if (isEntrySensitive()) continue;
        if (!dirIsCanonical) {
          const real = `${dirRealPrefix}${entry.name}`;
          if (!isPathInsideRoot(root, real) || isSensitiveEntry(relativeFromRoot(real), real)) continue;
        }
        if (skipBinaryExtensions && BINARY_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) { onSkipped?.(); continue; }
        candidates.push({ full, rel: external ? toPosixPath(full) : relPosix });
      }
    }
    if (!needStats) {
      for (const candidate of candidates) yield { ...candidate, stat: undefined };
    } else {
      const stats = await mapWithBoundedConcurrency(candidates, WALK_CONCURRENCY, async (candidate) => {
        try { return await fs.lstat(candidate.full); } catch { return undefined; }
      });
      for (let i = 0; i < candidates.length; i += 1) {
        const stat = stats[i];
        if (!stat || !stat.isFile() || stat.isSymbolicLink()) continue;
        yield { ...candidates[i], stat };
      }
    }
  }
}

async function readTextFile(boundary, absolute, maxFileBytes, knownStat, isExternal) {
  assertReadablePath(absolute, isExternal ? toPosixPath(absolute) : boundary, isExternal);
  const stat = knownStat ?? await fs.stat(absolute), display = formatDisplayPath(boundary, absolute, isExternal);
  if (!stat.isFile()) throw new Error(`Path is not a file: ${display}`);
  if (stat.size > maxFileBytes) throw new Error(`File exceeds the ${maxFileBytes}-byte read limit: ${display} (read a smaller line range with offset and limit)`);
  const buffer = await fs.readFile(absolute);
  if (buffer.byteLength > maxFileBytes) throw new Error(`File exceeds the ${maxFileBytes}-byte read limit: ${display} (read a smaller line range with offset and limit)`);
  if (buffer.subarray(0, 8_192).includes(0)) throw new Error(`File appears to be binary: ${display}`);
  const text = buffer.toString("utf8");
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

function countNewlines(str) {
  let count = 0;
  for (let index = str.indexOf("\n"); index !== -1; index = str.indexOf("\n", index + 1)) count += 1;
  return count;
}

function redactMultilineSecrets(rawText, hasPem = PEM_TRIGGER_RE.test(rawText), initialInPem = false) {
  let replaced = rawText;
  if (hasPem) {
    const redactPemLine = createPemLineRedactor(initialInPem);
    replaced = rawText.split(/\r?\n/).map(redactPemLine).join("\n");
  }
  const normalized = replaced.includes("\r") ? replaced.replace(/\r\n/g, "\n") : replaced;
  const triggers = analyzeSecretTriggers(normalized);
  if (!triggers) return normalized;
  const scrubbed = scrubSecrets(normalized, undefined, triggers);
  if (scrubbed === normalized) return scrubbed;
  if (countNewlines(normalized) === countNewlines(scrubbed)) return scrubbed;
  return normalized.split("\n").map((line) => scrubSecrets(line, undefined, triggers)).join("\n");
}

const PEM_LINE_BEGIN_RE = /-----BEGIN [A-Z0-9 ]+-----/i;
const PEM_LINE_END_RE = /-----END [A-Z0-9 ]+-----/i;
const nextPemState = (inPem, line) => inPem ? !PEM_LINE_END_RE.test(line) : PEM_LINE_BEGIN_RE.test(line) && !PEM_LINE_END_RE.test(line);

function createPemLineRedactor(initialInPem = false) {
  let inPem = initialInPem;
  return (line) => {
    if (!inPem && !PEM_LINE_BEGIN_RE.test(line)) return line;
    inPem = nextPemState(inPem, line);
    return "[REDACTED]";
  };
}

function pemStateBeforeLine(text, lineCount) {
  let inPem = false, start = 0;
  for (let i = 0; i < lineCount; i += 1) {
    const nl = text.indexOf("\n", start);
    if (nl === -1) break;
    const end = nl > start && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    inPem = nextPemState(inPem, text.slice(start, end));
    start = nl + 1;
  }
  return inPem;
}

function redactPemLinesInText(text) {
  if (!PEM_TRIGGER_RE.test(text)) return text;
  const redactPemLine = createPemLineRedactor();
  return text.split(/(\r?\n)/).map((part, index) => (index % 2 === 0 ? redactPemLine(part) : part)).join("");
}

function rankFileSuggestionNames(base, names) {
  const lowerBase = base.toLowerCase(), stemBase = path.parse(base).name.toLowerCase();
  const scored = [];
  for (const name of names) {
    const lowerName = name.toLowerCase(), stemName = path.parse(name).name.toLowerCase();
    let tier;
    if (lowerName === lowerBase) tier = 0;
    else if (stemName && stemBase && stemName === stemBase) tier = 1;
    else if ((lowerBase && lowerName.includes(lowerBase)) || (lowerName && lowerBase.includes(lowerName)) || (stemBase && stemName.includes(stemBase)) || (stemName && stemBase.includes(stemName))) tier = 2;
    else {
      const stemDistance = editDistance(stemBase, stemName);
      const maxStemDistance = stemBase.length <= 3 ? 0 : stemBase.length <= 6 ? 1 : 2;
      if (stemDistance >= 1 && stemDistance <= maxStemDistance) tier = 3;
      else continue;
    }
    scored.push({ name, tier, distance: editDistance(base, name) });
  }
  scored.sort((a, b) => a.tier - b.tier || a.distance - b.distance || a.name.localeCompare(b.name));
  return scored.slice(0, 3).map((entry) => entry.name);
}

function canonicalName(name) {
  return String(name).normalize("NFC").replaceAll("\u00A0", " ").replaceAll("\u2018", "'").replaceAll("\u2019", "'").replaceAll("\u201C", '"').replaceAll("\u201D", '"');
}

async function recoverCanonicalPath(root, absoluteLexical, options) {
  const external = options?.external === true, base = path.basename(absoluteLexical), canonicalBase = canonicalName(base);
  const parentAbsolute = path.dirname(absoluteLexical), parentReal = await realDirectoryInsideRoot(root, parentAbsolute);
  if (!parentReal) return undefined;
  const matches = [];
  let dirents; try { dirents = await fs.readdir(parentReal, { withFileTypes: true }); } catch { return undefined; }
  for (const dirent of dirents) {
    if (canonicalName(dirent.name) !== canonicalBase) continue;
    const entryAbsolute = path.join(parentReal, dirent.name);
    if (external ? isSensitiveExternalPath(entryAbsolute) : isSensitiveRelativePath(path.relative(root, entryAbsolute), SENSITIVE_PATH_OPTIONS)) continue;
    matches.push(entryAbsolute);
  }
  if (matches.length !== 1) return undefined;
  const real = await fs.realpath(matches[0]);
  if (!isPathInsideRoot(root, real)) throw new Error(`Path resolves outside the ${external ? "approved directory" : "workspace"}: ${external ? toPosixPath(matches[0]) : path.relative(root, matches[0])}`);
  assertReadablePath(real, external ? toPosixPath(real) : root, external);
  return real;
}

async function listSafeEntryNames(dirAbsolute, boundary, external) {
  const dirents = await fs.readdir(dirAbsolute, { withFileTypes: true });
  const kept = await mapWithBoundedConcurrency(dirents, WALK_CONCURRENCY, async (dirent) => {
    const entryAbsolute = path.join(dirAbsolute, dirent.name);
    const isSensitive = (target) => external ? isSensitiveExternalPath(target) : isSensitiveRelativePath(path.relative(boundary, target), SENSITIVE_PATH_OPTIONS);
    if (isSensitive(entryAbsolute)) return undefined;
    if (dirent.isSymbolicLink()) {
      const real = await safeRealpath(entryAbsolute);
      if (!real || !isPathInsideRoot(boundary, real) || isSensitive(real)) return undefined;
    }
    return dirent.name;
  });
  return kept.filter((name) => typeof name === "string").sort((a, b) => a.localeCompare(b));
}

async function buildMissingReadError(root, requested, absoluteLexical, options) {
  const external = options?.external === true;
  const requestedRel = external ? toPosixPath(absoluteLexical) : (toPosixPath(path.relative(root, absoluteLexical)) || requested);
  const parentAbsolute = path.dirname(absoluteLexical), parentReal = await realDirectoryInsideRoot(root, parentAbsolute);
  const parentExists = Boolean(parentReal);
  let nearestAbsolute = parentAbsolute, nearestReal = parentReal;
  while (!nearestReal) {
    if (path.resolve(nearestAbsolute) === path.resolve(root) || path.dirname(nearestAbsolute) === nearestAbsolute) { nearestReal = root; break; }
    nearestAbsolute = path.dirname(nearestAbsolute); nearestReal = await realDirectoryInsideRoot(root, nearestAbsolute);
  }
  const nearestRel = toPosixPath(path.relative(root, nearestReal));
  let entryNames = [];
  try {
    entryNames = await listSafeEntryNames(nearestReal, root, external);
  } catch {}
  const base = path.basename(absoluteLexical);
  const suggestions = parentExists ? rankFileSuggestionNames(base, entryNames) : [];
  const suggestionPaths = suggestions.map((name) => (external ? toPosixPath(path.join(nearestReal, name)) : (nearestRel ? `${nearestRel}/${name}` : name)));
  let message = `Path not found: ${requestedRel}`;
  if (suggestionPaths.length > 0) message += `. Did you mean ${suggestionPaths.join(", ")}?`;
  if (!parentExists) {
    const shownEntries = entryNames.slice(0, 3);
    const remaining = entryNames.length - shownEntries.length;
    message += `. Nearest existing parent: ${external ? toPosixPath(nearestReal) : (nearestRel || ".")}`;
    if (shownEntries.length > 0) message += ` contains: ${shownEntries.join(", ")}${remaining > 0 ? ` ... and ${remaining} more` : ""}`;
  }
  return new Error(message);
}

function readPaginationWindow(total, offset, limit) {
  const normalizedOffset = offset === 0 ? 1 : offset;
  const tail = normalizedOffset < 0 || (normalizedOffset > total && total > 0), startOffset = normalizedOffset < 0 ? Math.max(1, total + normalizedOffset + 1) : tail ? Math.max(1, total - limit + 1) : normalizedOffset, startIdx = startOffset - 1;
  return { startOffset, tail, startIdx, endIdx: Math.min(total, startIdx + limit) };
}
export function scanReadLineWindow(text, offset, limit) {
  const normalizedOffset = offset === 0 ? 1 : offset;
  const reqStartIdx = normalizedOffset - 1;
  const reqWinStart = Math.max(0, reqStartIdx - 64);
  const reqWinEnd = reqStartIdx + limit + 64;
  const needBeforeIdx = normalizedOffset >= 0 && reqWinStart > 0 ? reqWinStart - 1 : -1;
  const needAfterIdx = normalizedOffset >= 0 ? reqWinEnd - 1 : -1;
  const ringCap = normalizedOffset > 0 ? Math.max(0, limit + 64) : normalizedOffset < 0 ? Math.max(0, -normalizedOffset + 64) : 0;
  const ring = [];
  const stopRingAt = normalizedOffset < 0 ? Infinity : normalizedOffset;
  let nlCount = 0, posBefore = -1, posAfter = -1;
  for (let pos = text.indexOf("\n"); pos !== -1; pos = text.indexOf("\n", pos + 1)) {
    if (nlCount === needBeforeIdx) posBefore = pos;
    if (nlCount === needAfterIdx) posAfter = pos;
    if (ringCap > 0 && nlCount < stopRingAt) {
      if (nlCount < ringCap) ring.push(pos);
      else ring[nlCount % ringCap] = pos;
    }
    nlCount += 1;
  }
  const totalLines = nlCount + 1; const { startOffset, tail, startIdx, endIdx } = readPaginationWindow(totalLines, normalizedOffset, limit);
  const windowed = totalLines > limit + 128;
  const winStart = windowed ? Math.max(0, startIdx - 64) : 0;
  const winEnd = windowed ? Math.min(totalLines, endIdx + 64) : totalLines;
  const lookupNewline = (idx) => {
    if (idx === needBeforeIdx && posBefore !== -1) return posBefore;
    if (idx === needAfterIdx && posAfter !== -1) return posAfter;
    return ring[idx % ringCap];
  };
  let rangeStart = 0, rangeEnd = text.length;
  if (windowed && winStart > 0) rangeStart = lookupNewline(winStart - 1) + 1;
  if (windowed && winEnd < totalLines) { const nl = lookupNewline(winEnd - 1); rangeEnd = nl > rangeStart && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl; }
  const rawSlice = windowed ? text.slice(rangeStart, rangeEnd) : text;
  const rawText = rawSlice.includes("\r") ? rawSlice.replaceAll("\r\n", "\n") : rawSlice;
  return { totalLines, startOffset, tail, startIdx, endIdx, winStart, winEnd, windowed, rawText };
}

async function readTool(input, root, limits, checkExternalPath) {
  const requested = requiredString(input, "path");
  const offset = boundedNumber(input.offset, 1, -1_000_000, 1_000_000), limit = boundedNumber(input.limit, 2_000, 1, 20_000);
  const lineNumbers = assertBoolean(input, "lineNumbers", false);
  const resolved = await resolveAccessiblePath(root, requested, { tool: "read", checkExternalPath });
  const { real: absolute, boundary, isExternal } = resolved;
  const stat = resolved.stat ?? await fs.stat(absolute);
  const displayPath = formatDisplayPath(root, absolute, isExternal);
  if (stat.isDirectory()) {
    const names = await listSafeEntryNames(absolute, boundary, isExternal), { startOffset, tail, startIdx, endIdx } = readPaginationWindow(names.length, offset, limit);
    const selected = names.slice(startIdx, endIdx), truncated = startIdx + selected.length < names.length;
    return { path: displayPath, entries: selected, totalEntries: names.length, truncated, ...(tail ? { tail: true } : {}), ...(truncated ? { next: startOffset + selected.length } : {}) };
  }
  if (!stat.isFile()) throw new Error(`Path is not a file: ${displayPath}`);
  const text = await readTextFile(boundary, absolute, limits.maxFileBytes, stat, isExternal);
  const scanned = scanReadLineWindow(text, offset, limit);
  const { totalLines, startOffset, tail, startIdx, endIdx, winStart } = scanned;
  const hasPem = PEM_TRIGGER_RE.test(text);
  const initialInPem = hasPem && winStart > 0 ? pemStateBeforeLine(text, winStart) : false;
  const redactedText = redactMultilineSecrets(scanned.rawText, hasPem, initialInPem);
  const sliceBase = winStart;
  const selectedRaw = redactedText.split("\n").slice(startIdx - sliceBase, endIdx - sliceBase);
  const oversized = [];
  const selected = selectedRaw.map((line, idx) => {
    if (line.length <= 2_000) return line;
    const excerpt = line.slice(0, 2_000);
    oversized.push({ line: startOffset + idx, bytes: Buffer.byteLength(line, "utf8"), excerpt });
    return `${excerpt}...[truncated: line exceeds 2000 chars]`;
  });
  const content = (lineNumbers ? selected.map((line, idx) => `${startOffset + idx}: ${line}`) : selected).join("\n");
  const truncated = startIdx + selected.length < totalLines;
  return { path: displayPath, content, totalLines, truncated, ...(tail ? { tail: true } : {}), ...(oversized.length > 0 ? { oversized } : {}), ...(truncated ? { next: startOffset + selected.length } : {}) };
}

async function globTool(input, root, checkExternalPath) {
  const pattern = normalizeGlobPattern(requiredString(input, "pattern"));
  const includeStats = assertBoolean(input, "includeStats", false);
  const sortBy = optionalString(input, "sortBy") ?? "path";
  if (sortBy !== "path" && sortBy !== "mtime" && sortBy !== "none") throw new TypeError("sortBy must be 'path', 'mtime', or 'none'");
  const resultLimit = boundedNumber(input.limit, MAX_GLOB_RESULTS, 1, MAX_GLOB_RESULTS);
  const { real: start, boundary, isExternal, stat: startStat } = await resolveAccessiblePath(root, optionalString(input, "path") ?? ".", { tool: "glob", pattern, checkExternalPath });
  const needStats = Boolean(includeStats || sortBy === "mtime");
  const entries = [];
  let hitScanLimit = false;
  for await (const { rel, stat } of iterateSafeFiles(boundary, start, pattern, { needStats, external: isExternal, startStat })) {
    entries.push(needStats ? { path: rel, size: stat?.size ?? 0, mtimeMs: Math.round(stat?.mtimeMs ?? 0) } : rel);
    if (sortBy === "none" && entries.length > resultLimit) { hitScanLimit = true; break; }
    if (entries.length >= MAX_GLOB_SCAN) { hitScanLimit = true; break; }
  }
  if (sortBy !== "none" && entries.length > 1) {
    const compare = needStats
      ? (sortBy === "mtime" ? (a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path) : (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      : (a, b) => (a < b ? -1 : a > b ? 1 : 0);
    entries.sort(compare);
  }
  const truncated = entries.length > resultLimit || hitScanLimit;
  const files = entries.slice(0, resultLimit);
  return { files: includeStats || !needStats ? files : files.map((e) => e.path), truncated };
}

const GREP_LONG_LINE_LIMIT = 1_000;

const globalRegexCache = new WeakMap();
const getGlobalRegex = (expr) => {
  let re = globalRegexCache.get(expr);
  if (!re) { re = new RegExp(expr.source, expr.flags.includes("g") ? expr.flags : `${expr.flags}g`); globalRegexCache.set(expr, re); }
  return re;
};

function countMatchesInText(text, expr) {
  let re;
  try {
    re = getGlobalRegex(expr);
    re.lastIndex = 0;
    let count = 0, match;
    while ((match = re.exec(text)) !== null) { count += 1; if (match[0].length === 0) re.lastIndex += 1; if (count >= 10_000) break; }
    return count;
  } catch { return 1; }
  finally { if (re) re.lastIndex = 0; }
}

function windowLongLine(line, matchIndex) {
  if (line.length <= GREP_LONG_LINE_LIMIT) return line;
  const center = Math.min(Math.max(0, Math.trunc(matchIndex ?? 0)), Math.max(0, line.length - 1));
  let start = Math.max(0, center - 400);
  let end = Math.min(line.length, start + GREP_LONG_LINE_LIMIT);
  start = Math.max(0, end - GREP_LONG_LINE_LIMIT);
  return `${start > 0 ? "..." : ""}${line.slice(start, end)}${end < line.length ? "..." : ""}`;
}

function scrubbedGrepLine(line, matchIndex) {
  const scrubbed = scrubSecrets(line);
  if (line.length <= GREP_LONG_LINE_LIMIT) return scrubbed;
  const scrubbedIndex = matchIndex !== undefined && scrubbed.length !== line.length && scrubbed.length > GREP_LONG_LINE_LIMIT ? scrubSecrets(line.slice(0, matchIndex)).length : matchIndex;
  return windowLongLine(scrubbed, scrubbedIndex);
}

async function grepTool(input, root, limits, checkExternalPath) {
  const pattern = requiredString(input, "pattern");
  if (pattern.length > 1_000) throw new Error("Search pattern exceeds 1000 characters");
  const include = optionalString(input, "include");
  const caseSensitive = assertBoolean(input, "caseSensitive", true);
  const filesOnly = assertBoolean(input, "filesOnly", false);
  const literal = assertBoolean(input, "literal", false);
  const multiline = assertBoolean(input, "multiline", false);
  const contextLines = boundedNumber(input.contextLines, 0, 0, 5);
  const limit = boundedNumber(input.limit, 200, 1, MAX_GREP_MATCHES);
  const maxPerFile = input.maxMatchesPerFile === undefined ? limit : boundedNumber(input.maxMatchesPerFile, limit, 1, limit);
  const src = literal ? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : pattern;
  const expr = new RegExp(src, multiline ? (caseSensitive ? "gum" : "gium") : (caseSensitive ? "u" : "iu"));
  const includePattern = include === undefined ? "**/*" : normalizeGlobPattern(include);
  const { real: start, boundary, isExternal, stat: startStat } = await resolveAccessiblePath(root, optionalString(input, "path") ?? ".", { tool: "grep", pattern, checkExternalPath });
  const matches = [], fileCounts = [];
  let truncated = false, skippedFiles = 0;

  const lineStartsOf = (text) => { const starts = [0]; for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) starts.push(i + 1); return starts; };
  const lineNumberAt = (starts, index) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= index) lo = mid; else hi = mid - 1; }
    return lo + 1;
  };

  const GREP_IN_MEMORY_LIMIT = 64 * 1024;

  const createLineScanner = (rel, hasPem) => {
    const localMatches = [], beforeBuffer = [], pendingAfter = [];
    let perFile = 0, count = 0, lineNumber = 0;
    let redactPemLine = hasPem === true ? createPemLineRedactor() : null;
    const redactLine = (rawLine) => {
      if (hasPem === false) return rawLine;
      if (redactPemLine) return redactPemLine(rawLine);
      if (!rawLine.includes("-----") || !PEM_LINE_BEGIN_RE.test(rawLine)) return rawLine;
      redactPemLine = createPemLineRedactor();
      return redactPemLine(rawLine);
    };
    const feed = (rawLine) => {
      lineNumber += 1;
      const line = redactLine(rawLine);
      let contextEntry;
      const contextScrubbed = () => {
        if (!contextEntry) contextEntry = { raw: line, scrubbed: scrubbedGrepLine(line) };
        return contextEntry.scrubbed;
      };
      if (contextLines > 0 && pendingAfter.length > 0) {
        for (let i = pendingAfter.length - 1; i >= 0; i -= 1) {
          const pending = pendingAfter[i];
          pending.entry.after.push(contextScrubbed());
          if (--pending.remaining <= 0) pendingAfter.splice(i, 1);
        }
      }
      const match = expr.exec(line);
      if (match !== null) {
        if (filesOnly) count += 1;
        else if (perFile < maxPerFile) {
          perFile += 1;
          const matchIndex = match.index;
          const entry = { path: rel, line: lineNumber, text: line.length > GREP_LONG_LINE_LIMIT ? scrubbedGrepLine(line, matchIndex) : contextScrubbed() };
          if (line.length > GREP_LONG_LINE_LIMIT) { entry.truncatedLine = true; entry.matchesInLine = countMatchesInText(line, expr); }
          if (contextLines > 0) {
            entry.before = beforeBuffer.slice(-contextLines).map((b) => (b.scrubbed ??= scrubbedGrepLine(b.raw)));
            entry.after = []; pendingAfter.push({ entry, remaining: contextLines });
          }
          localMatches.push(entry);
        }
      }
      if (contextLines > 0 && !filesOnly) {
        beforeBuffer.push(contextEntry ?? { raw: line, scrubbed: undefined });
        if (beforeBuffer.length > contextLines) beforeBuffer.shift();
      }
      return !filesOnly && perFile >= maxPerFile && pendingAfter.length === 0;
    };
    const result = () => ({ ok: true, rel, ...(filesOnly ? { count } : { matches: localMatches }) });
    return { feed, result };
  };

  const scanFileStreaming = async (full, rel) => {
    let handle;
    try {
      handle = await fs.open(full, "r");
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > limits.maxFileBytes) return { ok: false };
      if (stat.size <= GREP_IN_MEMORY_LIMIT) {
        const buffer = await handle.readFile();
        if (buffer.subarray(0, 8_192).includes(0)) return { ok: false };
        const rawText = buffer.toString("utf8");
        const text = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
        const scanner = createLineScanner(rel, PEM_TRIGGER_RE.test(text));
        if (text.length > 0) {
          const lines = text.split(/\r?\n/);
          if (lines.length > 0 && lines[lines.length - 1] === "" && (text.endsWith("\n") || text.endsWith("\r"))) lines.pop();
          for (const line of lines) if (scanner.feed(line)) break;
        }
        return scanner.result();
      }
      const scanner = createLineScanner(rel), decoder = new TextDecoder(), buf = Buffer.allocUnsafe(64 * 1024);
      let pendingChunks = [], position = 0, firstChunk = true;
      const drainLines = (chunkText, flush) => {
        if (!flush) {
          let nl = chunkText.indexOf("\n");
          if (nl === -1) {
            if (chunkText.length > 0) pendingChunks.push(chunkText);
            return false;
          }
          const combined = pendingChunks.length > 0 ? pendingChunks.join("") + chunkText : chunkText;
          if (pendingChunks.length > 0) { nl = combined.indexOf("\n"); pendingChunks = []; }
          let start = 0;
          do {
            const end = nl > start && combined.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
            if (scanner.feed(combined.slice(start, end))) return true;
            start = nl + 1;
            nl = combined.indexOf("\n", start);
          } while (nl !== -1);
          if (start < combined.length) pendingChunks.push(combined.slice(start));
          return false;
        }
        if (chunkText.length > 0) pendingChunks.push(chunkText);
        if (pendingChunks.length === 0) return false;
        const pending = pendingChunks.length === 1 ? pendingChunks[0] : pendingChunks.join("");
        pendingChunks = [];
        if (pending.length === 0) return false;
        const last = pending.charCodeAt(pending.length - 1) === 13 ? pending.slice(0, -1) : pending;
        return scanner.feed(last);
      };
      for (;;) {
        const { bytesRead } = await handle.read(buf, 0, buf.length, position);
        if (bytesRead === 0) break;
        position += bytesRead;
        if (firstChunk) {
          firstChunk = false;
          if (buf.subarray(0, Math.min(8_192, bytesRead)).includes(0)) return { ok: false };
        }
        if (drainLines(decoder.decode(buf.subarray(0, bytesRead), { stream: true }), false)) return scanner.result();
      }
      drainLines(decoder.decode(), true);
      return scanner.result();
    } catch {
      return { ok: false };
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  };

  const recordLineItem = (item) => {
    if (truncated) return;
    if (!item.ok) { skippedFiles += 1; return; }
    if (filesOnly) {
      if (item.count > 0) { fileCounts.push({ path: item.rel, count: item.count }); if (fileCounts.length >= limit) truncated = true; }
      return;
    }
    for (const entry of item.matches) { matches.push(entry); if (matches.length >= limit) { truncated = true; break; } }
  };

  const recordMultilineItem = (item) => {
    if (truncated) return;
    if (!item.ok) { skippedFiles += 1; return; }
    expr.lastIndex = 0;
    let match = expr.exec(item.text);
    if (match === null) return;
    let lines, starts, scrubbedByLine, scrubContextLine;
    const ensureLineData = () => {
      if (lines !== undefined) return;
      lines = item.text.split(/\r?\n/);
      starts = lineStartsOf(item.text);
      scrubbedByLine = new Map();
      scrubContextLine = (index) => {
        let scrubbed = scrubbedByLine.get(index);
        if (scrubbed === undefined) { scrubbed = scrubbedGrepLine(lines[index]); scrubbedByLine.set(index, scrubbed); }
        return scrubbed;
      };
    };
    let perFile = 0, count = 0;
    while (match !== null) {
      const zeroLength = match[0].length === 0;
      if (filesOnly) count += 1;
      else {
        ensureLineData();
        if (perFile < maxPerFile) {
          const startLine = lineNumberAt(starts, match.index), endLine = lineNumberAt(starts, match.index + Math.max(0, match[0].length - 1));
          const rawEntryText = lines.slice(startLine - 1, endLine).join("\n");
          const entryOffsetInText = match.index - (starts[startLine - 1] ?? 0);
          const entry = { path: item.rel, line: startLine, text: scrubbedGrepLine(rawEntryText, entryOffsetInText) };
          if (rawEntryText.length > GREP_LONG_LINE_LIMIT) { entry.truncatedLine = true; entry.matchesInLine = countMatchesInText(rawEntryText, expr); }
          if (contextLines > 0) {
            entry.before = Array.from({ length: startLine - 1 - Math.max(0, startLine - 1 - contextLines) }, (_v, i) => scrubContextLine(Math.max(0, startLine - 1 - contextLines) + i));
            entry.after = Array.from({ length: Math.min(lines.length, endLine + contextLines) - endLine }, (_v, i) => scrubContextLine(endLine + i));
          }
          matches.push(entry);
          perFile += 1;
          if (matches.length >= limit) { truncated = true; expr.lastIndex = 0; return; }
        }
      }
      if (zeroLength) expr.lastIndex += 1;
      if (!filesOnly && perFile >= maxPerFile) break;
      match = expr.exec(item.text);
    }
    expr.lastIndex = 0;
    if (filesOnly && count > 0) { fileCounts.push({ path: item.rel, count }); if (fileCounts.length >= limit) truncated = true; }
  };

  const scanMultiline = async ({ full, rel, stat }) => {
    try { return { ok: true, rel, text: redactPemLinesInText(await readTextFile(boundary, full, limits.maxFileBytes, stat, isExternal)) }; } catch { return { ok: false }; }
  };

  const inFlight = new Set();
  const launch = (item) => {
    const task = (multiline ? scanMultiline(item).then(recordMultilineItem) : scanFileStreaming(item.full, item.rel).then(recordLineItem))
      .finally(() => { inFlight.delete(task); });
    inFlight.add(task);
  };
  for await (const item of iterateSafeFiles(boundary, start, includePattern, { skipBinaryExtensions: true, needStats: false, external: isExternal, startStat, onSkipped: () => { if (!truncated) skippedFiles += 1; } })) {
    if (truncated) break;
    launch(item);
    if (inFlight.size >= GREP_CONCURRENCY) {
      await Promise.race(inFlight);
      if (truncated) break;
    }
  }
  if (inFlight.size > 0) await Promise.all(inFlight);
  return filesOnly ? { files: fileCounts, truncated, skippedFiles } : { matches, truncated, skippedFiles };
}

function decodeHtmlEntities(text) {
  if (!text.includes("&") && !text.includes("\u00a0")) return text;
  const entity = (n) => Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
  const decoded = !text.includes("&") ? text : text.replace(/&(?:nbsp|amp|lt|gt|quot|#39|apos|ndash|mdash|hellip|copy|rarr|larr);/gi, (m) => NAMED_HTML_ENTITIES[m.toLowerCase()] ?? m)
    .replace(/&#(\d+);/g, (_m, c) => entity(Number(c)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => entity(Number.parseInt(h, 16)));
  return decoded.includes("\u00a0") ? decoded.replace(/\u00a0/g, " ") : decoded;
}

const HTML_ATTR_RE_CACHE = new Map();
const HTML_TAG_RE = /<[^>]+>/g, HTML_WS_RE = /\s+/g, HTML_CODE_RE = /<code\b[^>]*>([\s\S]*?)<\/code>/gi, HTML_BACKTICK_RUN_RE = /`+/g;
const HTML_IMG_RE = /<img\b([^>]*)>/gi, HTML_ALT_BRACKET_RE = /[\[\]]/g, HTML_A_RE = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi, HTML_LABEL_OPEN_BRACKET_RE = /\[/g;
const HTML_LABEL_CLOSE_BRACKET_RE = /\]/g, HTML_STRONG_RE = /<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, HTML_EM_RE = /<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, HTML_DEL_RE = /<(?:del|s)\b[^>]*>([\s\S]*?)<\/(?:del|s)>/gi;
const HTML_BR_RE = /<br\s*\/?>/gi, HTML_IC_RE = /\u0000IC(\d+)\u0000/g, HTML_TR_RE = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi, HTML_CELL_RE = /<(t[hd])\b[^>]*>([\s\S]*?)<\/\1>/gi;
const HTML_CRLF_RE = /\r?\n/g, HTML_PIPE_RE = /\|/g, HTML_COMMENT_RE = /<!--[\s\S]*?-->/g, HTML_CRLF_ANY_RE = /\r\n?/g;
const HTML_HIDDEN_BLOCK_RE = /<(script|style|noscript|template|svg|head)\b[^>]*>[\s\S]*?<\/\1>/gi, HTML_PRE_RE = /<pre\b[^>]*>\s*(?:<code\b([^>]*)>([\s\S]*?)<\/code>|([\s\S]*?))\s*<\/pre>/gi;
const HTML_PRE_LANG_RE = /(?:^|\s)(?:language|lang)-([a-z0-9_+#.-]+)/i, HTML_FENCE_RUN_RE = /`{3,}/g, HTML_LANG_STRIP_RE = /[^a-z0-9_+#.-]/gi, HTML_LEADING_NL_RE = /^\r?\n/;
const HTML_TRAILING_NL_RE = /\r?\n$/, HTML_TABLE_RE = /<table\b[^>]*>([\s\S]*?)<\/table>/gi, HTML_HEADING_RE = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, HTML_BLOCKQUOTE_RE = /<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi;
const HTML_LIST_RE = /<(ol|ul)\b[^>]*>([\s\S]*?)<\/\1>/gi, HTML_LI_RE = /<li\b[^>]*>([\s\S]*?)<\/li>/gi, HTML_TRAILING_SPACE_NL_RE = /[ \t]+\n/g, HTML_LEADING_SPACE_NL_RE = /\n[ \t]+/g;
const HTML_MULTI_NL_RE = /\n+/g, HTML_HR_RE = /<hr\b[^>]*\/?>/gi, HTML_BLOCK_CLOSE_RE = /<\/(?:p|div|section|article|main|header|footer|nav|aside|figure|figcaption|dl|dt|dd)>/gi, HTML_BLOCK_OPEN_RE = /<(?:p|div|section|article|main|header|footer|nav|aside)\b[^>]*>/gi;
const HTML_TWO_SPACE_RE = /[ \t]{2,}/g, HTML_MULTI_NL3_RE = /\n{3,}/g, HTML_TEXT_SCRIPT_STYLE_RE = /<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, HTML_TEXT_LI_OPEN_RE = /<li\b[^>]*>/gi;
const HTML_TEXT_BLOCK_CLOSE_RE = /<\/(?:p|div|h[1-6]|li|tr|section|article)>/gi, HTML_MD_RE = /\u0000MD(\d+)\u0000/g;

function getHtmlAttr(attrs, name) {
  const cacheKey = name.toLowerCase();
  let re = HTML_ATTR_RE_CACHE.get(cacheKey);
  if (!re) { re = new RegExp(`(?:^|\\s)${cacheKey}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`, "i"); HTML_ATTR_RE_CACHE.set(cacheKey, re); }
  const m = re.exec(attrs);
  return m ? decodeHtmlEntities(m[1] ?? m[2] ?? m[3] ?? "").trim() : undefined;
}

function resolveSafeMarkdownUrl(rawHref, baseUrl) {
  const t = typeof rawHref === "string" ? rawHref.trim() : "";
  if (!t) return undefined;
  if (t.startsWith("#") || /^mailto:/i.test(t)) return t;
  try { const u = baseUrl ? new URL(t, baseUrl) : new URL(t); return u.protocol === "http:" || u.protocol === "https:" ? u.href : undefined; } catch { return undefined; }
}

function createHtmlPlaceholderContext() {
  const token = randomBytes(6).toString("hex");
  return { token, md: [], ic: [], mdRe: new RegExp(`\u0000MD_${token}_(\\d+)\u0000`, "g"), icRe: new RegExp(`\u0000IC_${token}_(\\d+)\u0000`, "g") };
}

function convertInlineHtmlToMarkdown(fragment, baseUrl, context, nested = false) {
  if (!fragment.includes("<") && !fragment.includes("&") && !fragment.includes("\u00a0") && !fragment.includes("\u0000")) return fragment;
  const ctx = context ?? createHtmlPlaceholderContext(), codes = ctx.ic;
  let s = fragment;
  if (s.includes("<")) {
    s = s.replace(HTML_CODE_RE, (_m, inner) => {
      const text = decodeHtmlEntities(inner.replace(HTML_TAG_RE, "")).replace(HTML_WS_RE, " ").trim();
      if (!text) return "";
      const fence = "`".repeat(Math.max(0, ...(text.match(HTML_BACKTICK_RUN_RE) ?? []).map((r) => r.length)) + 1);
      const pad = text.startsWith("`") || text.endsWith("`") || (text.startsWith(" ") && text.endsWith(" ")) ? " " : "";
      codes.push(`${fence}${pad}${text}${pad}${fence}`);
      return `\u0000IC_${ctx.token}_${codes.length - 1}\u0000`;
    });
    s = s.replace(HTML_IMG_RE, (_m, attrs) => {
      const alt = (getHtmlAttr(attrs, "alt") ?? "").replace(HTML_ALT_BRACKET_RE, "\\$&").trim(), src = resolveSafeMarkdownUrl(getHtmlAttr(attrs, "src"), baseUrl);
      return src && alt ? `![${alt}](${src})` : alt;
    });
    s = s.replace(HTML_A_RE, (_m, attrs, inner) => {
      const label = convertInlineHtmlToMarkdown(inner, baseUrl, ctx, true).replace(HTML_WS_RE, " ").trim(), href = resolveSafeMarkdownUrl(getHtmlAttr(attrs, "href"), baseUrl);
      if (!href) return label;
      return !label || label === href ? href : `[${label.replace(HTML_LABEL_OPEN_BRACKET_RE, "\\[").replace(HTML_LABEL_CLOSE_BRACKET_RE, "\\]")}](${href})`;
    });
    for (const [re, wrap] of [[HTML_STRONG_RE, "**"], [HTML_EM_RE, "*"], [HTML_DEL_RE, "~~"]]) s = s.replace(re, (_m, inner) => { const t = convertInlineHtmlToMarkdown(inner, baseUrl, ctx, true).trim(); return t ? `${wrap}${t}${wrap}` : ""; });
    s = s.replace(HTML_BR_RE, "\n").replace(HTML_TAG_RE, "");
  }
  if (!nested) s = decodeHtmlEntities(s);
  if (nested || !s.includes("\u0000")) return s;
  s = s.replace(ctx.icRe, (_m, i) => codes[Number(i)] ?? "");
  return s.includes("\u0000") ? s.replace(HTML_IC_RE, "") : s;
}

function convertTableToMarkdown(tableHtml, baseUrl, context) {
  const rows = [...tableHtml.matchAll(HTML_TR_RE)]
    .map((rm) => [...rm[1].matchAll(HTML_CELL_RE)].map((cm) => convertInlineHtmlToMarkdown(cm[2], baseUrl, context).replace(HTML_CRLF_RE, " ").replace(HTML_WS_RE, " ").replace(HTML_PIPE_RE, "\\|").trim()))
    .filter((cells) => cells.length > 0);
  if (rows.length === 0) return "";
  const w = Math.max(...rows.map((r) => r.length)), pad = (r) => `| ${(r.length < w ? [...r, ...Array(w - r.length).fill("")] : r).join(" | ")} |`;
  return [pad(rows[0]), `| ${Array(w).fill("---").join(" | ")} |`, ...rows.slice(1).map(pad)].join("\n");
}

export function htmlToMarkdown(html, baseUrl, context) {
  if (typeof html !== "string" || !html) return "";
  const ctx = context ?? createHtmlPlaceholderContext();
  const placeholders = ctx.md, put = (v) => `\n\n\u0000MD_${ctx.token}_${placeholders.push(v) - 1}\u0000\n\n`;
  let s = html.replace(HTML_CRLF_ANY_RE, "\n").replace(HTML_COMMENT_RE, "").replace(HTML_HIDDEN_BLOCK_RE, "");
  s = s.replace(HTML_PRE_RE, (_m, ca, ci, pi) => {
    const raw = decodeHtmlEntities((ci ?? pi ?? "").replace(HTML_TAG_RE, ""));
    const lang = HTML_PRE_LANG_RE.exec(getHtmlAttr(ca ?? "", "class") ?? "")?.[1] ?? "";
    const fence = "`".repeat(Math.max(2, ...(raw.match(HTML_FENCE_RUN_RE) ?? []).map((r) => r.length)) + 1);
    return put(`${fence}${lang.replace(HTML_LANG_STRIP_RE, "")}\n${raw.replace(HTML_LEADING_NL_RE, "").replace(HTML_TRAILING_NL_RE, "")}\n${fence}`);
  });
  s = s.replace(HTML_TABLE_RE, (m) => { const md = convertTableToMarkdown(m, baseUrl, ctx); return md ? put(md) : ""; });
  s = s.replace(HTML_HEADING_RE, (_m, l, i) => { const t = convertInlineHtmlToMarkdown(i, baseUrl, ctx).replace(HTML_WS_RE, " ").trim(); return t ? put(`${"#".repeat(Number(l))} ${t}`) : ""; });
  s = s.replace(HTML_BLOCKQUOTE_RE, (_m, i) => { const t = htmlToMarkdown(i, baseUrl, ctx); return t ? put(t.split("\n").map((line) => (line.trim() ? `> ${line}` : ">")).join("\n")) : ""; });
  s = s.replace(HTML_LIST_RE, (_m, tag, inner) => {
    const ord = tag.toLowerCase() === "ol";
    const items = [...inner.matchAll(HTML_LI_RE)]
      .map((m) => convertInlineHtmlToMarkdown(m[1], baseUrl, ctx).replace(HTML_TRAILING_SPACE_NL_RE, "\n").replace(HTML_LEADING_SPACE_NL_RE, "\n").replace(HTML_MULTI_NL_RE, "\n  ").trim())
      .filter(Boolean).map((t, idx) => (ord ? `${idx + 1}. ${t}` : `- ${t}`));
    return items.length > 0 ? put(items.join("\n")) : "";
  });
  s = convertInlineHtmlToMarkdown(s
    .replace(HTML_HR_RE, "\n\n---\n\n")
    .replace(HTML_BLOCK_CLOSE_RE, "\n\n")
    .replace(HTML_BLOCK_OPEN_RE, "\n"), baseUrl, ctx);
  s = s.replace(HTML_TRAILING_SPACE_NL_RE, "\n").replace(HTML_LEADING_SPACE_NL_RE, "\n").replace(HTML_TWO_SPACE_RE, " ").replace(HTML_MULTI_NL3_RE, "\n\n");
  for (let pass = 0; pass < placeholders.length; pass += 1) {
    ctx.mdRe.lastIndex = 0;
    if (!ctx.mdRe.test(s)) break;
    ctx.mdRe.lastIndex = 0;
    s = s.replace(ctx.mdRe, (_m, i) => placeholders[Number(i)] ?? "");
  }
  return s.replace(HTML_MD_RE, "").trim();
}

export function htmlToText(html) {
  return decodeHtmlEntities(html
    .replace(HTML_TEXT_SCRIPT_STYLE_RE, "").replace(HTML_BR_RE, "\n").replace(HTML_TEXT_LI_OPEN_RE, "- ")
    .replace(HTML_TEXT_BLOCK_CLOSE_RE, "\n").replace(HTML_TAG_RE, ""))
    .replace(HTML_TRAILING_SPACE_NL_RE, "\n").replace(HTML_MULTI_NL3_RE, "\n\n").trim();
}

export function isPrivateIpv4(address) {
  const b = address.split(".").map(Number);
  if (b.length !== 4 || b.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return true;
  const [x, y, z] = b;
  return (
    x === 0 ||
    x === 10 ||
    x === 127 ||
    x >= 224 ||
    (x === 100 && y >= 64 && y <= 127) ||
    (x === 169 && y === 254) ||
    (x === 172 && y >= 16 && y <= 31) ||
    (x === 192 && (y === 168 || y === 0 || (y === 88 && z === 99))) ||
    (x === 198 && (y === 18 || y === 19 || y === 51)) ||
    (x === 203 && y === 0)
  );
}

export function isPrivateIpv6(address) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return isPrivateIpv4(mapped[1]);
  const halves = address.split("%")[0].split("::");
  if (halves.length > 2) return true;
  const head = halves[0] ? halves[0].split(":") : [], tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if ((halves.length === 1 && head.length !== 8) || (halves.length === 2 && head.length + tail.length >= 8)) return true;
  const groups = halves.length === 2 ? [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail] : head;
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return true;
  const b = groups.flatMap((g) => [Number.parseInt(g, 16) >> 8, Number.parseInt(g, 16) & 255]);
  if (b.slice(0, 10).every((x) => x === 0) && b[10] === 255 && b[11] === 255) return isPrivateIpv4(b.slice(12).join("."));
  const z = (from, to) => b.slice(from, to).every((x) => x === 0);
  return z(0, 16) || (z(0, 15) && b[15] === 1) || (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) || (b[0] & 0xfe) === 0xfc || b[0] === 0xff || (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) || z(0, 12) || (z(0, 8) && b[8] === 0xff && b[9] === 0xff && b[10] === 0 && b[11] === 0) || (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && z(4, 12)) || (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && b[4] === 0 && b[5] === 1) || (b[0] === 0xfe && (b[1] & 0xc0) === 0xc0) || (b[0] === 0x20 && b[1] === 2) || (b[0] === 0x20 && b[1] === 1 && b[2] === 0 && b[3] === 0) || (b[0] === 1 && b[1] === 0 && z(2, 8));
}

export function isPrivateAddress(address) {
  const family = net.isIP(address);
  return family === 4 ? isPrivateIpv4(address) : family === 6 ? isPrivateIpv6(address) : true;
}

const DNS_CACHE_TTL_MS = 30_000;
const DNS_CACHE_MAX_ENTRIES = 128;
const dnsLookupCache = new Map();

function lookupHostCached(hostname) {
  const now = Date.now();
  let entry = dnsLookupCache.get(hostname);
  if (!entry || entry.expiresAt <= now) {
    entry = { expiresAt: now + DNS_CACHE_TTL_MS, promise: dns.lookup(hostname, { all: true, verbatim: true }) };
    while (dnsLookupCache.size >= DNS_CACHE_MAX_ENTRIES) {
      const oldest = dnsLookupCache.keys().next().value;
      if (oldest === undefined) break;
      dnsLookupCache.delete(oldest);
    }
    dnsLookupCache.set(hostname, entry);
    entry.promise.catch(() => {
      if (dnsLookupCache.get(hostname) === entry) dnsLookupCache.delete(hostname);
    });
  }
  return entry.promise;
}

export async function resolvePinnedTarget(rawUrl, errorPrefix = "webfetch") {
  const url = rawUrl instanceof URL ? rawUrl : new URL(rawUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`${errorPrefix} only supports http and https URLs`);
  if (url.username || url.password) throw new Error(`${errorPrefix} URLs cannot contain credentials`);
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".internal")) {
    throw new Error(`${errorPrefix} blocked a local or private host: ${hostname}`);
  }
  const literalFamily = net.isIP(hostname);
  const resolved = literalFamily ? [{ address: hostname, family: literalFamily }] : await lookupHostCached(hostname);
  if (!resolved?.length) {
    if (!literalFamily) dnsLookupCache.delete(hostname);
    throw new Error(`${errorPrefix} could not resolve host: ${hostname}`);
  }
  if (resolved.some((e) => isPrivateAddress(e.address))) {
    if (!literalFamily) dnsLookupCache.delete(hostname);
    throw new Error(`${errorPrefix} blocked a private address for host: ${hostname}`);
  }
  return { url, hostname, address: resolved[0].address, family: resolved[0].family };
}

const firstHeaderValue = (v) => (Array.isArray(v) ? (typeof v[0] === "string" ? v[0] : undefined) : typeof v === "string" ? v : undefined);

const PINNED_AGENT_MAX_ENTRIES = 16;
const pinnedAgents = new Map();

function destroyPinnedAgentEntry(entry) {
  if (entry.destroyed) return;
  entry.destroyed = true;
  entry.agent.destroy();
}

function releasePinnedAgent(entry) { entry.active -= 1; if (entry.evicted && entry.active === 0) destroyPinnedAgentEntry(entry); }

function getPinnedAgent(isHttps, key) {
  const existing = pinnedAgents.get(key);
  if (existing) { pinnedAgents.delete(key); pinnedAgents.set(key, existing); return existing; }
  const entry = { agent: new (isHttps ? https.Agent : http.Agent)({ keepAlive: true, maxSockets: 4 }), active: 0, evicted: false, destroyed: false };
  pinnedAgents.set(key, entry);
  while (pinnedAgents.size > PINNED_AGENT_MAX_ENTRIES) {
    const oldestKey = pinnedAgents.keys().next().value;
    const oldest = pinnedAgents.get(oldestKey);
    pinnedAgents.delete(oldestKey);
    if (!oldest || oldest.destroyed) continue;
    if (oldest.active === 0) destroyPinnedAgentEntry(oldest);
    else oldest.evicted = true;
  }
  return entry;
}

function destroyPinnedAgents() {
  for (const entry of pinnedAgents.values()) destroyPinnedAgentEntry(entry);
  pinnedAgents.clear();
}

process.once("exit", destroyPinnedAgents);

export function requestPinnedTarget(target, headers, signal, method = "GET") {
  const isHttps = target.url.protocol === "https:";
  const port = target.port ?? (target.url.port ? Number(target.url.port) : isHttps ? 443 : 80);
  const servername = target.servername ?? (isHttps && net.isIP(target.hostname) === 0 ? target.hostname : undefined);
  const agentKey = `${target.url.protocol}:${target.address}:${port}:${servername ?? ""}`;
  const agentEntry = getPinnedAgent(isHttps, agentKey);
  agentEntry.active += 1;
  const options = {
    method, agent: agentEntry.agent, host: target.address, family: target.family,
    port,
    path: `${target.url.pathname}${target.url.search}`,
    headers: { ...headers, Host: target.url.host }, signal,
    ...(servername !== undefined ? { servername } : {}),
  };
  return new Promise((resolve, reject) => {
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      releasePinnedAgent(agentEntry);
    };
    let req;
    try {
      req = (isHttps ? https : http).request(options, (response) => {
        response.once("end", release);
        response.once("close", release);
        resolve(response);
      });
    } catch (err) {
      release();
      reject(err);
      return;
    }
    req.on("error", (err) => {
      release();
      reject(err);
    });
    req.end();
  });
}

const abortErrorFromSignal = (signal) => (signal.reason instanceof Error ? signal.reason : new DOMException(typeof signal.reason === "string" && signal.reason ? signal.reason : "This operation was aborted", "AbortError"));

const MAX_REDIRECTS = 5;

async function fetchPinnedResponse({ url, method = "GET", headers, timeoutMs, signal: callerSignal, redirect = "follow", maxFileBytes, validateResponse, readBody, errorPrefix }) {
  if (callerSignal?.aborted) throw abortErrorFromSignal(callerSignal);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const requestSignal = controller.signal;
  const onCallerAbort = () => controller.abort();
  const detachCaller = () => callerSignal?.removeEventListener?.("abort", onCallerAbort);
  if (callerSignal) callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  try {
    if (requestSignal.aborted) throw abortErrorFromSignal(requestSignal);
    let target = await resolvePinnedTarget(url, errorPrefix), response, redirectCount = 0, requestHeaders = headers;
    for (;;) {
      if (requestSignal.aborted) throw abortErrorFromSignal(requestSignal);
      response = await requestPinnedTarget(target, requestHeaders, requestSignal, method);
      const statusCode = response.statusCode ?? 0;
      if (![301, 302, 303, 307, 308].includes(statusCode)) break;
      if (redirect === "error") { response.destroy(); throw new Error(`${errorPrefix} failed: received HTTP ${statusCode} redirect in redirect 'error' mode`); }
      const loc = firstHeaderValue(response.headers.location);
      if (redirect === "manual" || !loc) break;
      response.destroy();
      if (redirectCount >= MAX_REDIRECTS) throw new Error(`${errorPrefix} exceeded the ${MAX_REDIRECTS}-redirect limit`);
      if (requestSignal.aborted) throw abortErrorFromSignal(requestSignal);
      const nextTarget = await resolvePinnedTarget(new URL(loc, target.url), errorPrefix);
      if (nextTarget.url.origin !== target.url.origin) requestHeaders = Object.fromEntries(Object.entries(requestHeaders ?? {}).filter(([name]) => SAFE_CROSS_ORIGIN_HEADERS.has(name.toLowerCase())));
      target = nextTarget;
      redirectCount += 1;
    }
    const status = response.statusCode ?? 0, statusText = response.statusMessage ?? "", responseHeaders = response.headers;
    let result = {};
    try {
      if (validateResponse) validateResponse(responseHeaders);
      if (readBody) {
        const onAbort = () => { response.destroy(abortErrorFromSignal(requestSignal)); };
        requestSignal.addEventListener("abort", onAbort, { once: true });
        try { result = await readBody(response, maxFileBytes); } finally { requestSignal.removeEventListener("abort", onAbort); }
      }
    } finally {
      response.destroy();
    }
    return { target, status, statusText, redirectCount, responseHeaders, ...result };
  } finally {
    clearTimeout(timer);
    detachCaller();
  }
}

function isTextualContentType(contentType) {
  const mime = String(contentType ?? "").split(";")[0].trim().toLowerCase();
  return !mime || mime.startsWith("text/") || mime === "application/json" || mime === "application/xml" || mime === "application/javascript" || mime === "application/x-javascript" || mime.endsWith("+json") || mime.endsWith("+xml");
}

export async function webfetchTool(input, limits, signal) {
  const rawUrl = requiredString(input, "url");
  const timeoutMs = boundedNumber(input.timeoutMs, 30_000, 1_000, 120_000);
  const format = optionalString(input, "format") ?? "markdown";
  if (format !== "markdown" && format !== "text" && format !== "raw" && format !== "json") throw new TypeError("format must be one of 'markdown', 'text', 'raw', or 'json'");
  const maxChars = input.maxChars === undefined ? undefined : boundedNumber(input.maxChars, limits.maxOutputBytes, 100, limits.maxOutputBytes);
  const accept = format === "markdown" ? "text/markdown;q=1.0, text/html;q=0.9, application/xhtml+xml;q=0.8, application/json;q=0.7, text/plain;q=0.6, */*;q=0.1" : "text/html,application/xhtml+xml,application/json,text/plain,*/*";
  const { target, status, responseHeaders, body, truncated: initialTruncated } = await fetchPinnedResponse({
    url: rawUrl, headers: { Accept: accept, "User-Agent": "code/0.12.7" }, timeoutMs, signal, maxFileBytes: limits.maxFileBytes, errorPrefix: "webfetch",
    validateResponse: (headers) => {
      const ct = firstHeaderValue(headers["content-type"]) ?? "";
      if (!isTextualContentType(ct)) {
        const mime = ct.split(";")[0].trim().toLowerCase();
        throw new Error(`webfetch rejected non-textual content type "${mime}": binary content can be fetched via global fetch() and arrayBuffer()`);
      }
    },
    readBody: readLimitedResponseBody,
  });
  const contentType = firstHeaderValue(responseHeaders["content-type"]) ?? "";
  if (format === "json") {
    if (initialTruncated) throw new Error(`webfetch JSON response exceeded the ${limits.maxFileBytes}-byte read limit (fetch a smaller endpoint or slice via global fetch())`);
    const scrubbed = scrubJsonValue(body), serialized = JSON.stringify(scrubbed) ?? "";
    if (maxChars !== undefined && serialized.length > maxChars) throw new Error(`webfetch JSON response exceeded the ${maxChars}-character limit (increase maxChars or use format: "text")`);
    if (Buffer.byteLength(serialized, "utf8") > limits.maxOutputBytes) throw new Error(`webfetch JSON response exceeded the ${limits.maxOutputBytes}-byte output limit (filter or summarize in JS)`);
    return { url: target.url.href, status, contentType, json: scrubbed, truncated: false };
  }
  let content = body, truncated = initialTruncated;
  if (format === "markdown" || format === "text") {
    if (/html/i.test(contentType)) content = format === "markdown" ? htmlToMarkdown(content, target.url.href) : htmlToText(content);
    if (/json/i.test(contentType) && !truncated) { try { content = JSON.stringify(JSON.parse(content)); } catch {} }
  }
  content = scrubSecrets(content);
  if (maxChars !== undefined && content.length > maxChars) {
    let end = maxChars;
    if (end > 0) {
      const last = content.charCodeAt(end - 1), next = content.charCodeAt(end);
      if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
    }
    content = content.slice(0, end);
    truncated = true;
  }
  const contentBuf = Buffer.from(content, "utf8");
  if (contentBuf.byteLength > limits.maxOutputBytes) {
    content = contentBuf.subarray(0, utf8SafePrefixEnd(contentBuf, limits.maxOutputBytes)).toString("utf8");
    truncated = true;
  }
  return { url: target.url.href, status, contentType, content, truncated };
}

function sanitizeFetchHeaders(raw) {
  if (raw === undefined) return {};
  if (!isPlainRecord(raw)) throw new TypeError("fetch init.headers must be a plain object of string values");
  const headers = {};
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value !== "string") throw new TypeError("fetch header \"" + name + "\" must be a string");
    const lower = name.toLowerCase();
    if (FORBIDDEN_FETCH_HEADERS.has(lower)) throw new TypeError(`fetch does not allow the "${lower}" request header for security reasons`);
    if (!FETCH_HEADER_NAME_RE.test(name)) throw new TypeError("fetch header name is invalid: " + name);
    if (/[\r\n]/.test(value)) throw new TypeError(`fetch header "${name}" contains an invalid CR or LF character`);
    headers[name] = value;
  }
  return headers;
}

export async function readLimitedResponseBody(response, maxFileBytes) {
  const { bytes, truncated } = await readLimitedResponseBytes(response, maxFileBytes);
  return { body: bytes.toString("utf8"), truncated };
}

export async function readLimitedResponseBytes(response, maxFileBytes) {
  const chunks = [];
  let received = 0, truncated = false;
  for await (const chunk of response) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (received + buffer.byteLength > maxFileBytes) {
      const remaining = maxFileBytes - received;
      if (remaining > 0) { chunks.push(buffer.subarray(0, remaining)); received += remaining; }
      truncated = true;
      break;
    }
    received += buffer.byteLength;
    chunks.push(buffer);
  }
  return { bytes: Buffer.concat(chunks, received), truncated };
}

const isAbortSignalLike = (value) => Boolean(value) && typeof value === "object" && typeof value.aborted === "boolean" && typeof value.addEventListener === "function" && typeof value.removeEventListener === "function";

function mergeAbortSignals(first, second) {
  const signals = [first, second].filter(isAbortSignalLike);
  if (signals.length < 2) return { signal: signals[0], dispose: () => {} };
  const controller = new AbortController(), cleanups = [];
  for (const s of signals) {
    if (s.aborted) { controller.abort(); break; }
    const onAbort = () => controller.abort();
    s.addEventListener("abort", onAbort, { once: true }); cleanups.push(() => s.removeEventListener("abort", onAbort));
  }
  return { signal: controller.signal, dispose: () => cleanups.forEach((fn) => fn()) };
}

export async function fetchTool(rawUrl, init, limits, callSignal) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) throw new TypeError("fetch url must be a non-empty string");
  if (init !== undefined && !isPlainRecord(init)) throw new TypeError("fetch init must be a plain object");
  const options = init ?? {};
  const userSignal = options.signal === undefined || options.signal === null ? undefined : options.signal;
  if (userSignal !== undefined && !(userSignal instanceof AbortSignal) && !isAbortSignalLike(userSignal)) throw new TypeError("fetch signal must be an AbortSignal");
  const rawMethod = options.method === undefined ? "GET" : options.method; if (typeof rawMethod !== "string") throw new TypeError("fetch method must be a string");
  const method = rawMethod.toUpperCase(); if (method !== "GET" && method !== "HEAD") throw new TypeError("fetch only supports GET and HEAD methods");
  if (options.body !== undefined && options.body !== null) throw new TypeError("fetch does not support a request body");
  const timeoutMs = userSignal !== undefined && options.timeoutMs === undefined ? boundedNumber(limits.timeoutMs, 120_000, 1_000, 120_000) : boundedNumber(options.timeoutMs, 30_000, 1_000, 120_000);
  const redirect = options.redirect === undefined ? "follow" : options.redirect;
  if (redirect !== "follow" && redirect !== "manual" && redirect !== "error") throw new TypeError("fetch redirect must be 'follow', 'manual', or 'error'");
  const headers = sanitizeFetchHeaders(options.headers);
  const mergedSignal = mergeAbortSignals(userSignal, callSignal);
  let responseData;
  try { responseData = await fetchPinnedResponse({ url: rawUrl.trim(), method, headers, timeoutMs, signal: mergedSignal.signal, redirect, maxFileBytes: limits.maxFileBytes, errorPrefix: "fetch", readBody: method === "HEAD" ? undefined : readLimitedResponseBytes }); }
  finally { mergedSignal.dispose(); }
  const { target, status, statusText, redirectCount, responseHeaders, bytes, truncated } = responseData;
  const rawBytes = method === "HEAD" || !bytes ? Buffer.alloc(0) : Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const scrubbedHeaders = {};
  for (const [name, value] of Object.entries(responseHeaders)) if (value !== undefined) scrubbedHeaders[name.toLowerCase()] = scrubSecrets(Array.isArray(value) ? value.join(", ") : String(value));
  let rawTextCache, bodyTextCache;
  const getRawText = () => (rawTextCache ??= method === "HEAD" ? "" : rawBytes.toString("utf8"));
  const getBodyText = () => (bodyTextCache ??= method === "HEAD" ? "" : scrubSecrets(getRawText()));
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    url: target.url.href,
    redirected: redirectCount > 0,
    headers: scrubbedHeaders,
    truncated: truncated === true,
    text: Host.fn(async () => getBodyText(), { type: "async" }),
    json: Host.fn(async () => scrubJsonValue(getRawText()), { type: "async" }),
    arrayBuffer: Host.fn(async () => rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength), { type: "async" }),
  };
}

async function runCodeMode(options, hostBridge, onToolEvent) {
  const root = options.canonicalWorkspaceRoot ?? await fs.realpath(options.workspaceRoot);
  const limits = { maxFileBytes: options.maxFileBytes, maxOutputBytes: options.maxOutputBytes, maxToolCalls: options.maxToolCalls, timeoutMs: options.timeoutMs };
  const logs = [], recordedCalls = [];
  let logBytes = 0, logsTruncated = false, toolCalls = 0, nextCallId = 0;

  const capSummaryObject = (obj, maxChars = 200) => {
    const json = JSON.stringify(obj) ?? "{}";
    if (json.length <= maxChars) return obj;
    let preview = json.slice(0, Math.max(0, maxChars - 32)), out = { truncated: true, preview }, len = JSON.stringify(out)?.length ?? 0;
    while (len > maxChars && preview.length > 0) { preview = preview.slice(0, Math.max(0, preview.length - Math.max(1, len - maxChars))); len = JSON.stringify(out = { truncated: true, preview })?.length ?? 0; }
    return out;
  };
  const summaryString = (value) => (typeof value === "string" ? scrubSecrets(value).slice(0, 400) : undefined);
  const summaryNumber = (value) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
  const summaryBoolean = (value) => (typeof value === "boolean" ? value : undefined);
  const compactSummary = (fields) => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
  const summarizeMcpArgs = (args) => {
    const out = {};
    if (isPlainRecord(args)) {
      let count = 0;
      for (const [key, value] of Object.entries(args)) {
        if (count >= 20) break;
        let summarized;
        if (typeof value === "string") summarized = scrubSecrets(value).slice(0, 200);
        else if (typeof value === "number" || typeof value === "boolean" || value === null) summarized = value;
        else if (Array.isArray(value)) summarized = value.length <= 5
          ? value.map((item) => typeof item === "string" ? scrubSecrets(item).slice(0, 200) : typeof item === "number" || typeof item === "boolean" || item === null ? item : "[value]")
          : "[array(" + value.length + ")]";
        else if (typeof value === "object") summarized = "[object]";
        else if (value === undefined) continue;
        else summarized = scrubSecrets(String(value)).slice(0, 80);
        out[scrubSecrets(key).slice(0, 60)] = summarized; count += 1;
      }
    }
    return capSummaryObject(out, 500);
  };
  const callToolName = (name, input) => name === "__mcp_search" ? "search" : name === "__mcp_call"
    ? (typeof input.server === "string" && input.server ? scrubSecrets(input.server).slice(0, 80) : "mcp") + "." + (typeof input.tool === "string" && input.tool ? scrubSecrets(input.tool).slice(0, 120) : "call")
    : name;
  const CALL_SUMMARY_FIELDS = {
    read: [["path", summaryString], ["offset", summaryNumber], ["limit", summaryNumber], ["lineNumbers", summaryBoolean]],
    glob: [["pattern", summaryString], ["path", summaryString], ["sortBy", summaryString], ["limit", summaryNumber]],
    grep: [["pattern", summaryString], ["path", summaryString], ["include", summaryString], ["multiline", summaryBoolean]],
    webfetch: [["url", summaryString], ["format", summaryString]],
  };
  const summarizeCallInput = (name, input) => {
    if (name === "__mcp_call") return summarizeMcpArgs(input.args);
    if (name === "__mcp_search") return compactSummary({ query: summaryString(input.query), server: summaryString(input.server), namespace: summaryString(input.namespace), tool: summaryString(input.tool), offset: summaryNumber(input.offset), limit: summaryNumber(input.limit) });
    const fields = CALL_SUMMARY_FIELDS[name];
    return fields ? compactSummary(Object.fromEntries(fields.map(([key, summarize]) => [key, summarize(input[key])]))) : {};
  };
  const snapshotRecordedCalls = (abortInFlight = false) => recordedCalls.map(({ tool, status, input, durationMs, error }) => ({
    tool, status: abortInFlight && status === "running" ? "aborted" : status, input: { ...input }, ...(durationMs !== undefined ? { durationMs } : {}), ...(error !== undefined ? { error } : {}),
  }));
  const beginCall = (tool, input) => {
    const callId = ++nextCallId, record = { tool, status: "running", input };
    recordedCalls.push(record); if (recordedCalls.length > MAX_RECORDED_CALLS) recordedCalls.shift();
    try { onToolEvent?.({ event: "start", callId, tool, status: "running", input }); } catch {}
    return { callId, tool, input, record, startedAt: Date.now() };
  };
  const endCall = (tracked, status, error) => {
    const durationMs = Math.max(0, Date.now() - tracked.startedAt); tracked.record.status = status; tracked.record.durationMs = durationMs;
    if (error !== undefined) tracked.record.error = error;
    try { onToolEvent?.({ event: "end", callId: tracked.callId, tool: tracked.tool, status, input: tracked.input, durationMs, ...(error !== undefined ? { error } : {}) }); } catch {}
  };
  const failResult = (tracked, kind, error) => { endCall(tracked, "error", error); return { ok: false, kind, error }; };

  const estimateMaxJsonBytes = (value, budget, depth = 0) => {
    if (depth > 64 || budget < 0) return Number.POSITIVE_INFINITY;
    if (value === null || value === undefined) return 4;
    const t = typeof value;
    if (t === "string") return value.length * 6 + 2; if (t === "boolean") return 5; if (t === "number") return Number.isFinite(value) ? 24 : 4;
    if (t !== "object" || typeof value.toJSON === "function") return Number.POSITIVE_INFINITY;
    if (Array.isArray(value)) {
      let total = 2 + value.length;
      for (let i = 0; i < value.length; i += 1) { total += estimateMaxJsonBytes(value[i], budget - total, depth + 1); if (total > budget) return total; }
      return total;
    }
    if (!isPlainRecord(value)) return Number.POSITIVE_INFINITY;
    let total = 2;
    for (const k of Object.keys(value)) { total += k.length * 6 + 4 + estimateMaxJsonBytes(value[k], budget - total, depth + 1); if (total > budget) return total; }
    return total;
  };

  const invalidToolKind = (error) => error instanceof TypeError ? "InvalidToolInput" : "ToolFailure";
  const runTracked = async (tool, summary, action, validate) => {
    const tracked = beginCall(tool, summary);
    if (limits.maxToolCalls !== undefined && ++toolCalls > limits.maxToolCalls) return failResult(tracked, "ToolCallLimitExceeded", `Tool call limit exceeded (${limits.maxToolCalls} calls per script). Batch or narrow your tool calls.`);
    try {
      const value = await action(), rejection = validate?.(value);
      if (rejection) return failResult(tracked, rejection.kind, rejection.error);
      endCall(tracked, "completed");
      return { ok: true, value };
    } catch (e) { return failResult(tracked, invalidToolKind(e), formatError(e)); }
  };
  const checkIntermediateLimit = (value) => {
    if (20 + estimateMaxJsonBytes(value, limits.maxFileBytes - 20) <= limits.maxFileBytes) return undefined;
    const serialized = JSON.stringify({ ok: true, value });
    const bytes = serialized.length * 3 > limits.maxFileBytes ? Buffer.byteLength(serialized, "utf8") : serialized.length;
    if (serialized.length <= limits.maxFileBytes && bytes <= limits.maxFileBytes) return undefined;
    return { kind: "Truncated", error: `Tool result exceeds the ${limits.maxFileBytes}-byte per-call limit. Request a smaller range or limit.` };
  };
  const invoke = async (name, inputJson, signal) => {
    let input, inputError;
    try {
      const parsedInput = inputJson === null ? {} : JSON.parse(inputJson);
      input = assertObject(name === "__mcp_search" && typeof parsedInput === "string" ? { query: parsedInput } : parsedInput, name + " input");
    } catch (e) { inputError = e; }
    const shaped = input ?? {}, meta = [callToolName(name, shaped), summarizeCallInput(name, shaped)];
    if (inputError) return failResult(beginCall(...meta), invalidToolKind(inputError), formatError(inputError));
    return runTracked(...meta, async () => {
      if (name === "__mcp_search") return hostBridge.search(input, signal);
      if (name === "__mcp_call") return hostBridge.call(input, signal);
      if (name === "read") return readTool(input, root, limits, hostBridge?.checkExternalPath);
      if (name === "glob") return globTool(input, root, hostBridge?.checkExternalPath);
      if (name === "grep") return grepTool(input, root, limits, hostBridge?.checkExternalPath);
      if (name === "webfetch") return webfetchTool(input, limits, signal);
      throw new Error("Unknown tool: " + name);
    }, name === "__mcp_search" ? undefined : checkIntermediateLimit);
  };
  const invokeFetch = (rawUrl, init, callSignal) => runTracked("fetch", compactSummary({ url: summaryString(rawUrl), method: isPlainRecord(init) && typeof init.method === "string" ? init.method.toUpperCase() : undefined }), () => fetchTool(rawUrl, init, limits, callSignal));
  const unwrapToolPayload = (payload) => {
    if (!payload.ok) throw Host.fail(payload.kind ?? "ToolFailure", payload.error);
    return payload.value;
  };
  const fetchGlobal = Host.fn(async ([rawUrl, init], call) => unwrapToolPayload(await invokeFetch(rawUrl, init, call?.signal)), { type: "async" });
  const runStep = async (name, input, signal) => { const raw = input === undefined ? null : JSON.stringify(input); return unwrapToolPayload(await invoke(name, raw ?? null, signal)); };
  const makeTool = (name) => Host.fn(async ([input], call) => runStep(name, input, call?.signal), { type: "async" });
  const normalizeSearchInput = (input) => (typeof input === "string" ? { query: input } : input ?? {});
  const searchTool = Host.fn(async ([input], call) => runStep("__mcp_search", normalizeSearchInput(input), call?.signal), { type: "async" });
  const logTool = Host.fn((args) => {
    if (logsTruncated) return;
    if (logs.length >= 100) { logsTruncated = true; return; }
    const rendered = scrubSecrets(args.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join(" "));
    const size = Buffer.byteLength(rendered, "utf8");
    if (logBytes + size <= limits.maxOutputBytes) { logs.push(rendered); logBytes += size; }
    else logsTruncated = true;
  });

  const builtinTools = { read: makeTool("read"), glob: makeTool("glob"), grep: makeTool("grep"), webfetch: makeTool("webfetch"), search: searchTool };
  const mcpServerSet = new Set((options.mcpServerNames ?? []).filter((s) => typeof s === "string" && s.length > 0 && (s === "search" || !Object.hasOwn(builtinTools, s))));
  const bareToolSet = new Set((options.bareMcpToolNames ?? []).filter((s) => typeof s === "string" && s.length > 0));
  const searchOwnedByProxied = mcpServerSet.has("search");
  const topLevelNames = [...new Set([...Object.keys(builtinTools), ...mcpServerSet, ...bareToolSet])];
  const formatToolsListing = (shownNames) => {
    const shown = [...new Set(shownNames)].slice(0, 3);
    const remaining = Math.max(0, topLevelNames.length - shown.length);
    return shown.length > 0 ? ` Available: ${shown.map((k) => "tools." + k).join(", ")}${remaining > 0 ? ` ... and ${remaining} more` : ""}` : "";
  };
  const toolsNs = Host.namespace({
    keys: (p) => (p.length === 0 ? [...topLevelNames] : []),
    resolve: (p) => {
      if (p.length === 1 && p[0] === "search" && !searchOwnedByProxied) return searchTool;
      if (p.length === 1 && Object.hasOwn(builtinTools, p[0]) && !(p[0] === "search" && searchOwnedByProxied)) return builtinTools[p[0]];
      if (p.length === 1 && mcpServerSet.has(p[0])) return Host.fail("UnknownTool", "tools." + p[0] + " is an MCP namespace; call tools." + p[0] + ".<tool>(args) or await search({ server: \"" + p[0] + "\" })", ["search({ server: \"" + p[0] + "\" })"]);
      if (p.length === 1 && bareToolSet.has(p[0])) return Host.fn(async ([args], call) => runStep("__mcp_call", { server: "opencode-plugin-tools", tool: p[0], args: args ?? {} }, call?.signal), { type: "async" });
      if (p.length >= 2 && p.length <= 4 && mcpServerSet.has(p[0])) {
        const toolPath = p.slice(1).join(".");
        return Host.fn(async ([args], call) => runStep("__mcp_call", { server: p[0], tool: toolPath, args: args ?? {} }, call?.signal), { type: "async" });
      }
      const full = p.length > 0 ? "tools." + p.join(".") : "tools";
      const ranked = suggestNames(p[0] ?? "", topLevelNames, 3);
      const suggestions = [...new Set([...ranked.map((k) => "tools." + k), ...(p.length === 2 && Object.hasOwn(builtinTools, p[0]) ? ["tools." + p[0]] : []), ...(p.length >= 1 && mcpServerSet.has(p[0]) ? ["search({ server: \"" + p[0] + "\" })"] : [])])];
      const didYouMean = ranked.length > 0 ? ` Did you mean ${ranked.map((k) => "tools." + k).join(", ")}?` : "";
      const listing = formatToolsListing(ranked.length > 0 ? ranked : topLevelNames);
      const message = p.length > 4 ? `Unknown tool: ${full} (tool paths support at most 4 segments).` : `Unknown tool: ${full}.${didYouMean}${listing}`;
      return Host.fail("UnknownTool", message, suggestions);
    },
  });

  const runtime = Runtime.make({
    limits: { timeoutMs: limits.timeoutMs, maxOutputBytes: limits.maxOutputBytes, maxValueDepth: 256 },
    typescript: true,
    translate: { functions: "drop", promises: "await", arrayBuffers: "preserve" },
    globals: () => ({ tools: toolsNs, search: searchTool, fetch: fetchGlobal, console: { log: logTool, info: logTool, warn: logTool, error: logTool }, ...(typeof options.sessionID === "string" && options.sessionID ? { sessionID: options.sessionID } : {}) }),
  });
  const compiled = runtime.compile(stripErasableTypeScript(options.code));
  if (!compiled.ok) throw new DiagnosticError(normalizeDiagnostic(compiled.error), logs, logsTruncated, snapshotRecordedCalls(true));
  options.onPrepared?.();
  const runController = new AbortController();
  const externalSignal = options.signal;
  const onExternalAbort = () => runController.abort(externalSignal.reason);
  if (externalSignal) {
    if (externalSignal.aborted) runController.abort(externalSignal.reason);
    else if (typeof externalSignal.addEventListener === "function") externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  let timedOutRun = false;
  const timeoutTimer = limits.timeoutMs === undefined ? undefined : setTimeout(() => { timedOutRun = true; runController.abort(new Error("Code Mode execution timed out")); }, limits.timeoutMs);
  let outcome;
  try {
    outcome = await runtime.execute(compiled.value, { signal: runController.signal });
  } catch (error) {
    const kind = timedOutRun ? "TimeoutExceeded" : "ExecutionFailure";
    const abortMessage = typeof error?.message === "string" && error.message.trim() && error.message.trim() !== "This operation was aborted" ? formatError(error) : "Code Mode execution aborted";
    const message = timedOutRun ? `Code Mode execution timed out after ${Math.max(1, Math.round(limits.timeoutMs / 1000))}s. Narrow the script or pass background: true.` : error?.name === "AbortError" ? abortMessage : formatError(error);
    throw new DiagnosticError(normalizeDiagnostic({ kind, message }), logs, logsTruncated, snapshotRecordedCalls(true));
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    externalSignal?.removeEventListener?.("abort", onExternalAbort);
  }
  if (!outcome.ok) throw new DiagnosticError(normalizeDiagnostic(outcome.error), logs, logsTruncated, snapshotRecordedCalls(true));
  const warnings = (Array.isArray(outcome.warnings) ? outcome.warnings : []).slice(0, 20).map((warning) => {
    const normalized = normalizeDiagnostic(warning);
    return { ...normalized, message: normalized.message.slice(0, 1_000) };
  }).filter((warning) => warning.message);
  const payload = { result: outcome.value === undefined ? null : outcome.value, ...(warnings.length > 0 ? { warnings } : {}), ...(logs.length > 0 ? { logs } : {}), ...(logsTruncated ? { logsTruncated: true } : {}) };
  let json;
  try { json = JSON.stringify(payload); } catch (error) { throw new DiagnosticError(normalizeDiagnostic({ kind: "InvalidDataValue", message: "Code Mode return value is not JSON-serializable: " + formatError(error) }), logs, logsTruncated, snapshotRecordedCalls(true)); }
  const bytes = Buffer.byteLength(json, "utf8");
  if (bytes > limits.maxOutputBytes) throw new DiagnosticError(normalizeDiagnostic({ kind: "Truncated", message: "Code Mode result (" + bytes + " bytes) exceeds the " + limits.maxOutputBytes + "-byte output limit (filter or summarize in JS)" }), logs, logsTruncated, snapshotRecordedCalls(true));
  if (typeof options.onOutputJson === "function") {
    options.onOutputJson(json);
    return { output: undefined, toolCalls: snapshotRecordedCalls() };
  }
  return { output: JSON.parse(json), toolCalls: snapshotRecordedCalls() };
}

export { runCodeMode as executeCodeModeScript };

const writeNdjson = (msg, cb) => (cb ? process.stdout.write(`${JSON.stringify(msg)}\n`, "utf8", cb) : process.stdout.write(`${JSON.stringify(msg)}\n`, "utf8"));

function startCodeModeWorker() {
  const workspaceRoot = process.env.OPENCODE_AGY_CLIENT_WORKSPACE_ROOT;
  if (!workspaceRoot || !path.isAbsolute(workspaceRoot)) { process.stderr.write("opencode-agy-client Code Mode worker requires an absolute OPENCODE_AGY_CLIENT_WORKSPACE_ROOT\n"); process.exit(1); }
  const limits = {
    workspaceRoot, timeoutMs: readEnvNumber("OPENCODE_AGY_CLIENT_CODE_MODE_TIMEOUT_MS", 120_000, 1_000, 900_000), maxOutputBytes: readEnvNumber("OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES", 512 * 1024, 1_024, 8 * 1024 * 1024),
    maxFileBytes: readEnvNumber("OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES", 2 * 1024 * 1024, 1_024, 16 * 1024 * 1024),
  };
  sanitizeProcessEnv(CODE_MODE_ENV_KEYS);

  let canonicalWorkspaceRoot, canonicalWorkspaceRootPromise;
  const getCanonicalWorkspaceRoot = () => {
    if (canonicalWorkspaceRoot !== undefined) return Promise.resolve(canonicalWorkspaceRoot);
    return (canonicalWorkspaceRootPromise ??= fs.realpath(workspaceRoot).then(
      (real) => (canonicalWorkspaceRoot = real),
      (err) => { canonicalWorkspaceRootPromise = undefined; throw err; },
    ));
  };

  let nextHostId = 1, running = false, runsCompleted = 0, stdinClosed = false, runReceived = false, warmPromise = null, activeRunAbort = null;
  const warmTimer = setImmediate(() => {
    if (runReceived || running || stdinClosed) return;
    warmPromise = (async () => {
      try { await runCodeMode({ code: "await search({ query: 'w' }); return 0;", workspaceRoot, canonicalWorkspaceRoot: await getCanonicalWorkspaceRoot(), timeoutMs: 2_000, maxOutputBytes: 4_096, maxFileBytes: 4_096 }, { search: async () => [], call: async () => null }); } catch {}
      try { stripErasableTypeScript("const x: number = 1; return x;"); } catch {}
    })().catch(() => {});
  });
  const pendingHost = new Map();
  const requestHost = (payload, signal) => {
    if (stdinClosed) return Promise.reject(new Error("Host closed worker stdin"));
    if (signal?.aborted) return Promise.reject(new Error("Code Mode request aborted"));
    return new Promise((resolve, reject) => {
      const id = nextHostId++, onAbort = () => { pendingHost.delete(id); reject(new Error("Code Mode request aborted")); };
      signal?.addEventListener?.("abort", onAbort, { once: true });
      pendingHost.set(id, { resolve: (v) => { signal?.removeEventListener?.("abort", onAbort); resolve(v); }, reject: (e) => { signal?.removeEventListener?.("abort", onAbort); reject(e); } });
      writeNdjson({ ...payload, id });
    });
  };
  const failPending = (reason) => { for (const entry of pendingHost.values()) entry.reject(new Error(reason)); pendingHost.clear(); };
  const hostBridge = {
    search: (rawInput, signal) => {
      const input = typeof rawInput === "string" ? { query: rawInput } : (rawInput ?? {});
      return requestHost({
        type: "mcp_search",
        ...Object.fromEntries([["query", "string"], ["server", "string"], ["namespace", "string"], ["tool", "string"], ["includeSchema", "boolean"]].flatMap(([key, kind]) => typeof input[key] === kind ? [[key, input[key]]] : [])),
        ...(typeof input.limit === "number" && Number.isFinite(input.limit) ? { limit: Math.trunc(input.limit) } : {}), ...(typeof input.offset === "number" && Number.isFinite(input.offset) ? { offset: input.offset } : {}),
      }, signal);
    },
    call: (input, signal) => requestHost({ type: "mcp_call", server: input.server, tool: input.tool, args: input.args ?? {} }, signal),
  };

  process.stdout.on("error", (err) => { if (err.code === "EPIPE") process.exit(0); process.stderr.write(`Code Mode worker stdout error: ${formatError(err)}\n`); });
  process.stdin.on("error", (err) => { stdinClosed = true; if (!running || err.code === "EPIPE") process.exit(0); failPending(`Host stdin error: ${formatError(err)}`); });

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("close", () => { stdinClosed = true; if (!running) process.exit(0); failPending("Host closed worker stdin"); });
  const maxLineBytes = MAX_INPUT_BYTES + 65_536;
  rl.on("line", (rawLine) => {
    if (!fitsUtf8Bytes(rawLine, maxLineBytes)) return writeNdjson({ type: "done", ok: false, error: `Code Mode worker input exceeded the ${Math.round(maxLineBytes / (1024 * 1024))} MB limit` }, () => process.exit(1));
    if (!rawLine) return;
    let msg;
    try { msg = JSON.parse(rawLine); } catch { return; }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "abort") { activeRunAbort?.abort("host abort"); return; }
    if (msg.type === "mcp_response" && typeof msg.id === "number") {
      const pending = pendingHost.get(msg.id);
      if (!pending) return;
      pendingHost.delete(msg.id);
      const errText = typeof msg.error === "string" ? msg.error : "MCP call failed";
      return msg.ok ? pending.resolve(msg.value) : pending.reject(msg.kind === "InvalidToolInput" ? new TypeError(errText) : new Error(errText));
    }
    if (msg.type === "run") {
      if (running) return;
      running = true;
      runReceived = true;
      clearImmediate(warmTimer);
      if (typeof msg.code !== "string") return writeNdjson({ type: "done", ok: false, reusable: false, error: "code must be a string" }, () => process.exit(0));
      if (Buffer.byteLength(msg.code, "utf8") > MAX_INPUT_BYTES) return writeNdjson({ type: "done", ok: false, reusable: false, error: "Code Mode input exceeds the 4 MB limit" }, () => process.exit(0));
      const mcpServerNames = Array.isArray(msg.mcpServerNames) ? msg.mcpServerNames.filter((s) => typeof s === "string" && s.length > 0) : [];
      const bareMcpToolNames = Array.isArray(msg.bareMcpToolNames) ? msg.bareMcpToolNames.filter((s) => typeof s === "string" && s.length > 0) : [];
      let toolEventCount = 0; const maxToolEvents = 256;
      const onToolEvent = (event) => { if (toolEventCount >= maxToolEvents) return; toolEventCount += 1; writeNdjson({ type: "tool_event", ...event }); };
      let outputJson;
      const runHostBridge = msg.allowExternalPaths === true
        ? { ...hostBridge, checkExternalPath: (req) => requestHost({ type: "fs_permission", ...req }) }
        : hostBridge;
      const ready = warmPromise ?? Promise.resolve();
      const runAbort = new AbortController();
      activeRunAbort = runAbort;
      void ready.then(() => getCanonicalWorkspaceRoot()).then((canonicalRoot) => runCodeMode({ ...limits, canonicalWorkspaceRoot: canonicalRoot, code: msg.code, mcpServerNames, bareMcpToolNames, sessionID: typeof msg.sessionID === "string" && msg.sessionID ? msg.sessionID : undefined, signal: runAbort.signal, onPrepared: () => writeNdjson({ type: "prepared" }), onOutputJson: (json) => { outputJson = json; } }, runHostBridge, onToolEvent)).then(
        ({ output, toolCalls }) => {
          if (activeRunAbort === runAbort) activeRunAbort = null;
          runsCompleted += 1;
          const reusable = msg.keepAlive === true && !stdinClosed && runsCompleted < MAX_WORKER_RUNS && process.memoryUsage().rss <= MAX_WORKER_RSS_BYTES;
          const settle = () => { if (reusable) running = false; else process.exit(0); };
          if (typeof outputJson === "string") process.stdout.write(`{"type":"done","ok":true,"reusable":${reusable},"output":${outputJson},"toolCalls":${JSON.stringify(toolCalls)}}\n`, "utf8", settle);
          else writeNdjson({ type: "done", ok: true, reusable, output, toolCalls }, settle);
        },
        (error) => {
          if (activeRunAbort === runAbort) activeRunAbort = null;
          const diagError = error instanceof DiagnosticError ? error : undefined;
          const diagnostic = diagError ? diagError.diagnostic : normalizeDiagnostic({ kind: "ExecutionFailure", message: error });
          writeNdjson({ type: "done", ok: false, reusable: false, error: diagnostic.message, diagnostic,
            ...(diagError?.logs?.length ? { logs: diagError.logs } : {}),
            ...(diagError?.logsTruncated ? { logsTruncated: true } : {}),
            toolCalls: Array.isArray(diagError?.toolCalls) ? diagError.toolCalls : [],
          }, () => process.exit(0));
        },
      );
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) startCodeModeWorker();
