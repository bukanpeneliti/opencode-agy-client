import dns from "node:dns/promises";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { Host, Runtime } from "psychoscript";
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

const DIAGNOSTIC_KINDS = new Set(["ParseError", "UnsupportedSyntax", "UnknownTool", "InvalidToolInput", "InvalidToolOutput", "InvalidDataValue", "ToolCallLimitExceeded", "TimeoutExceeded", "ToolFailure", "ExecutionFailure", "Truncated"]);

function normalizeDiagnostic(raw) {
  const kind = typeof raw?.kind === "string" && DIAGNOSTIC_KINDS.has(raw.kind) ? raw.kind : "ExecutionFailure";
  const message = formatError(raw?.message ?? raw);
  const location =
    raw?.location && typeof raw.location.line === "number" && Number.isFinite(raw.location.line) && typeof raw.location.column === "number" && Number.isFinite(raw.location.column)
      ? { line: Math.trunc(raw.location.line), column: Math.trunc(raw.location.column) }
      : undefined;
  const suggestions = [];
  if (Array.isArray(raw?.suggestions)) {
    const seen = new Set();
    for (const suggestion of raw.suggestions) {
      if (typeof suggestion !== "string" || suggestion.length === 0) continue;
      const scrubbed = formatError(suggestion);
      if (!scrubbed || seen.has(scrubbed)) continue;
      seen.add(scrubbed);
      suggestions.push(scrubbed);
      if (suggestions.length >= 6) break;
    }
  }
  return { kind, message, ...(location ? { location } : {}), ...(suggestions.length > 0 ? { suggestions } : {}) };
}

function editDistance(a, b) {
  const left = String(a ?? "");
  const right = String(b ?? "");
  if (left === right) return 0;
  if (left.length === 0) return right.length;
  if (right.length === 0) return left.length;
  let previous = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= right.length; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      current.push(Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost));
    }
    previous = current;
  }
  return previous[right.length];
}

function suggestNames(target, candidates, max = 5) {
  const text = typeof target === "string" ? target : String(target ?? "");
  const lowered = text.toLowerCase();
  const scored = [...new Set((candidates ?? []).filter((candidate) => typeof candidate === "string" && candidate.length > 0))].map((candidate) => {
    const loweredCandidate = candidate.toLowerCase();
    const rank = lowered && loweredCandidate.startsWith(lowered) ? 0 : lowered && loweredCandidate.includes(lowered) ? 1 : 2;
    return { candidate, rank, distance: editDistance(text, candidate) };
  });
  scored.sort((x, y) => x.rank - y.rank || x.distance - y.distance || x.candidate.localeCompare(y.candidate));
  return scored.slice(0, typeof max === "number" && Number.isFinite(max) ? Math.max(0, Math.trunc(max)) : 5).map((entry) => entry.candidate);
}

class DiagnosticError extends Error {
  constructor(diagnostic, logs, logsTruncated) {
    super(diagnostic?.message ?? "Code Mode execution failed");
    this.name = "DiagnosticError";
    this.diagnostic = diagnostic;
    if (logs !== undefined) this.logs = logs;
    if (logsTruncated !== undefined) this.logsTruncated = logsTruncated;
  }
}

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
  if (isSensitiveRelativePath(relative, { blockGitDir: true, blockColonSegments: true })) throw new Error(`Refusing to read a sensitive file: ${relative}`);
}

function assertNoColonPath(candidate) {
  const withoutDrivePrefix = String(candidate).replace(/^[A-Za-z]:(?:[\\/]|$)/, "");
  if (withoutDrivePrefix.includes(":")) throw new Error(`Refusing to access colon/ADS path: ${candidate}`);
}

async function resolveExistingPath(root, candidate) {
  if (typeof candidate !== "string" || !candidate.trim()) throw new TypeError("path must be a non-empty string");
  assertNoColonPath(candidate);
  const absolute = path.resolve(root, candidate);
  if (!isPathInsideRoot(root, absolute)) throw new Error(`Path is outside the workspace: ${candidate}`);
  assertReadablePath(root, absolute);
  const real = await fs.realpath(absolute);
  if (!isPathInsideRoot(root, real)) throw new Error(`Path resolves outside the workspace: ${candidate}`);
  assertReadablePath(root, real);
  return real;
}

export function normalizeGlobPattern(pattern) {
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
    if (!isSensitiveRelativePath(rel, { blockGitDir: true })) yield { full: start, rel: rel.split(path.sep).join("/"), stat: startStat };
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
    if (isSensitiveRelativePath(relative, { blockGitDir: true })) continue;
    let real;
    try {
      real = await fs.realpath(full);
    } catch {
      continue;
    }
    if (!isPathInsideRoot(root, real) || isSensitiveRelativePath(path.relative(root, real), { blockGitDir: true })) continue;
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
  const fullText = scrubSecrets(await readTextFile(root, absolute, limits.maxFileBytes));
  const lines = fullText.split(/\r?\n/);
  const offset = boundedNumber(input.offset, 1, 1, 1_000_000);
  const limit = boundedNumber(input.limit, 2_000, 1, 20_000);
  const selected = lines.slice(offset - 1, offset - 1 + limit);
  return {
    path: path.relative(root, absolute).split(path.sep).join("/"),
    content: selected.join("\n"),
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
          entry.before = lines.slice(Math.max(0, i - contextLines), i).map((line) => scrubSecrets(line));
          entry.after = lines.slice(i + 1, Math.min(lines.length, i + 1 + contextLines)).map((line) => scrubSecrets(line));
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

const NAMED_HTML_ENTITIES = {
  "&nbsp;": " ",
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&ndash;": "-",
  "&mdash;": "--",
  "&hellip;": "...",
  "&copy;": "(c)",
  "&rarr;": "->",
  "&larr;": "<-",
};

function decodeHtmlEntities(text) {
  return text
    .replace(/&(?:nbsp|amp|lt|gt|quot|#39|apos|ndash|mdash|hellip|copy|rarr|larr);/gi, (m) => NAMED_HTML_ENTITIES[m.toLowerCase()] ?? m)
    .replace(/&#(\d+);/g, (_m, c) => {
      const code = Number(c);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => {
      const code = Number.parseInt(h, 16);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/\u00a0/g, " ");
}

function getHtmlAttr(attrs, name) {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`, "i");
  const match = re.exec(attrs);
  if (!match) return undefined;
  return decodeHtmlEntities(match[1] ?? match[2] ?? match[3] ?? "").trim();
}

function resolveSafeMarkdownUrl(rawHref, baseUrl) {
  const trimmed = typeof rawHref === "string" ? rawHref.trim() : "";
  if (!trimmed) return undefined;
  if (trimmed.startsWith("#")) return trimmed;
  if (/^mailto:/i.test(trimmed)) return trimmed;
  try {
    const resolved = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
    if (resolved.protocol === "http:" || resolved.protocol === "https:") return resolved.href;
    return undefined;
  } catch {
    return undefined;
  }
}

function inlineCodeFence(text) {
  const runs = text.match(/`+/g);
  const maxRun = runs ? Math.max(...runs.map((r) => r.length)) : 0;
  const fence = "`".repeat(maxRun + 1);
  const pad = text.startsWith("`") || text.endsWith("`") || (text.startsWith(" ") && text.endsWith(" ")) ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

function blockCodeFence(text, lang) {
  const runs = text.match(/`{3,}/g);
  const maxRun = runs ? Math.max(...runs.map((r) => r.length)) : 2;
  const fence = "`".repeat(maxRun + 1);
  const cleanLang = typeof lang === "string" ? lang.replace(/[^a-z0-9_+#.-]/gi, "") : "";
  const body = text.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
  return `\n\n${fence}${cleanLang}\n${body}\n${fence}\n\n`;
}

function convertInlineHtmlToMarkdown(fragment, baseUrl) {
  let s = fragment;
  const inlineCodes = [];
  s = s.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner) => {
    const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    if (!text) return "";
    const idx = inlineCodes.length;
    inlineCodes.push(inlineCodeFence(text));
    return `\u0000IC${idx}\u0000`;
  });
  s = s.replace(/<img\b([^>]*)>/gi, (_m, attrs) => {
    const alt = (getHtmlAttr(attrs, "alt") ?? "").replace(/[\[\]]/g, "\\$&").trim();
    const src = resolveSafeMarkdownUrl(getHtmlAttr(attrs, "src"), baseUrl);
    if (src && alt) return `![${alt}](${src})`;
    return alt;
  });
  s = s.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_m, attrs, inner) => {
    const label = convertInlineHtmlToMarkdown(inner, baseUrl).replace(/\s+/g, " ").trim();
    const href = resolveSafeMarkdownUrl(getHtmlAttr(attrs, "href"), baseUrl);
    if (!href) return label;
    if (!label) return href;
    if (label === href) return href;
    const escapedLabel = label.replace(/\[/g, "\\[").replace(/\]/g, "\\]");
    return `[${escapedLabel}](${href})`;
  });
  s = s.replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, (_m, inner) => {
    const text = convertInlineHtmlToMarkdown(inner, baseUrl).trim();
    return text ? `**${text}**` : "";
  });
  s = s.replace(/<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, (_m, inner) => {
    const text = convertInlineHtmlToMarkdown(inner, baseUrl).trim();
    return text ? `*${text}*` : "";
  });
  s = s.replace(/<(?:del|s)\b[^>]*>([\s\S]*?)<\/(?:del|s)>/gi, (_m, inner) => {
    const text = convertInlineHtmlToMarkdown(inner, baseUrl).trim();
    return text ? `~~${text}~~` : "";
  });
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<[^>]+>/g, "");
  s = decodeHtmlEntities(s);
  s = s.replace(/\u0000IC(\d+)\u0000/g, (_m, i) => inlineCodes[Number(i)] ?? "");
  return s;
}

function convertTableToMarkdown(tableHtml, baseUrl) {
  const rows = [];
  for (const rowMatch of tableHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [];
    for (const cellMatch of rowMatch[1].matchAll(/<(t[hd])\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
      const text = convertInlineHtmlToMarkdown(cellMatch[2], baseUrl)
        .replace(/\r?\n/g, " ")
        .replace(/\s+/g, " ")
        .replace(/\|/g, "\\|")
        .trim();
      cells.push(text);
    }
    if (cells.length > 0) rows.push(cells);
  }
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((r) => r.length));
  const padRow = (r) => {
    const padded = r.length < width ? [...r, ...Array(width - r.length).fill("")] : r;
    return `| ${padded.join(" | ")} |`;
  };
  const header = padRow(rows[0]);
  const sep = `| ${Array(width).fill("---").join(" | ")} |`;
  const body = rows.slice(1).map(padRow);
  return `\n\n${[header, sep, ...body].join("\n")}\n\n`;
}

export function htmlToMarkdown(html, baseUrl) {
  if (typeof html !== "string" || !html) return "";
  let s = html.replace(/\r\n?/g, "\n");
  s = s
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|template|svg|head)\b[^>]*>[\s\S]*?<\/\1>/gi, "");

  const placeholders = [];
  const putPlaceholder = (value) => {
    const idx = placeholders.length;
    placeholders.push(value);
    return `\n\n\u0000MD${idx}\u0000\n\n`;
  };

  s = s.replace(/<pre\b[^>]*>\s*(?:<code\b([^>]*)>([\s\S]*?)<\/code>|([\s\S]*?))\s*<\/pre>/gi, (_m, codeAttrs, codeInner, preInner) => {
    const attrs = codeAttrs ?? "";
    const cls = getHtmlAttr(attrs, "class") ?? "";
    const langMatch = /(?:^|\s)(?:language|lang)-([a-z0-9_+#.-]+)/i.exec(cls);
    const raw = decodeHtmlEntities((codeInner ?? preInner ?? "").replace(/<[^>]+>/g, ""));
    return putPlaceholder(blockCodeFence(raw, langMatch?.[1]));
  });

  s = s.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (m) => {
    const md = convertTableToMarkdown(m, baseUrl);
    return md ? putPlaceholder(md) : "";
  });

  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level, inner) => {
    const text = convertInlineHtmlToMarkdown(inner, baseUrl).replace(/\s+/g, " ").trim();
    return text ? `\n\n${"#".repeat(Number(level))} ${text}\n\n` : "";
  });

  s = s.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner) => {
    const text = htmlToMarkdown(inner, baseUrl);
    if (!text) return "";
    const quoted = text.split("\n").map((line) => (line.trim() ? `> ${line}` : ">")).join("\n");
    return putPlaceholder(`\n\n${quoted}\n\n`);
  });

  s = s.replace(/<(ol|ul)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, tag, inner) => {
    const ordered = tag.toLowerCase() === "ol";
    const items = [];
    let index = 1;
    for (const liMatch of inner.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) {
      const text = convertInlineHtmlToMarkdown(liMatch[1], baseUrl)
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n[ \t]+/g, "\n")
        .replace(/\n+/g, "\n  ")
        .trim();
      if (!text) continue;
      items.push(ordered ? `${index}. ${text}` : `- ${text}`);
      index += 1;
    }
    return items.length > 0 ? putPlaceholder(`\n\n${items.join("\n")}\n\n`) : "";
  });

  s = s.replace(/<hr\b[^>]*\/?>/gi, "\n\n---\n\n");
  s = s.replace(/<\/(?:p|div|section|article|main|header|footer|nav|aside|figure|figcaption|dl|dt|dd)>/gi, "\n\n");
  s = s.replace(/<(?:p|div|section|article|main|header|footer|nav|aside)\b[^>]*>/gi, "\n");
  s = convertInlineHtmlToMarkdown(s, baseUrl);

  s = s
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n");

  s = s.replace(/\u0000MD(\d+)\u0000/g, (_m, i) => placeholders[Number(i)] ?? "");
  return s.replace(/\n{3,}/g, "\n\n").trim();
}

export function htmlToText(html) {
  return decodeHtmlEntities(
    html
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<li\b[^>]*>/gi, "- ")
      .replace(/<\/(?:p|div|h[1-6]|li|tr|section|article)>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function isPrivateIpv4(address) {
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

export function isPrivateIpv6(address) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return isPrivateIpv4(mapped[1]);
  const halves = address.split("%")[0].split("::");
  if (halves.length > 2) return true;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && head.length !== 8) return true;
  if (halves.length === 2 && head.length + tail.length >= 8) return true;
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
    (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) ||
    bytes.slice(0, 12).every((x) => x === 0) ||
    (bytes.slice(0, 8).every((x) => x === 0) && bytes[8] === 0xff && bytes[9] === 0xff && bytes[10] === 0 && bytes[11] === 0) ||
    (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && bytes.slice(4, 12).every((x) => x === 0)) ||
    (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && bytes[4] === 0x00 && bytes[5] === 0x01) ||
    (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) ||
    (bytes[0] === 0x20 && bytes[1] === 0x02) ||
    (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00) ||
    (bytes[0] === 0x01 && bytes[1] === 0x00 && bytes.slice(2, 8).every((x) => x === 0))
  );
}

export function isPrivateAddress(address) {
  const family = net.isIP(address);
  return family === 4 ? isPrivateIpv4(address) : family === 6 ? isPrivateIpv6(address) : true;
}

async function assertPublicUrl(rawUrl) {
  const url = rawUrl instanceof URL ? rawUrl : new URL(rawUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("webfetch only supports http and https URLs");
  if (url.username || url.password) throw new Error("webfetch URLs cannot contain credentials");
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".internal")) {
    throw new Error(`webfetch blocked a local or private host: ${hostname}`);
  }
  let resolved;
  if (net.isIP(hostname)) {
    resolved = [{ address: hostname, family: net.isIP(hostname) }];
  } else {
    resolved = await dns.lookup(hostname, { all: true, verbatim: true });
  }
  if (!resolved || resolved.length === 0) throw new Error(`webfetch could not resolve host: ${hostname}`);
  if (resolved.some((e) => isPrivateAddress(e.address))) throw new Error(`webfetch blocked a private address for host: ${hostname}`);
  return url;
}

async function webfetchTool(input, limits) {
  const rawUrl = requiredString(input, "url");
  const timeoutMs = boundedNumber(input.timeoutMs, 30_000, 1_000, 120_000);
  const format = optionalString(input, "format") ?? "markdown";
  if (format !== "markdown" && format !== "text" && format !== "raw" && format !== "json") {
    throw new TypeError("format must be one of 'markdown', 'text', 'raw', or 'json'");
  }
  const maxChars = input.maxChars === undefined ? undefined : boundedNumber(input.maxChars, limits.maxOutputBytes, 100, limits.maxOutputBytes);
  const acceptHeader =
    format === "markdown"
      ? "text/markdown;q=1.0, text/html;q=0.9, application/xhtml+xml;q=0.8, application/json;q=0.7, text/plain;q=0.6, */*;q=0.1"
      : "text/html,application/xhtml+xml,application/json,text/plain,*/*";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let url = await assertPublicUrl(rawUrl);
    let response;
    for (let redirects = 0; redirects <= 5; redirects += 1) {
      response = await fetch(url, {
        signal: controller.signal,
        redirect: "manual",
        headers: { Accept: acceptHeader, "User-Agent": "code/0.7.0" },
      });
      const location = response.headers.get("location");
      if (![301, 302, 303, 307, 308].includes(response.status) || !location) break;
      await response.body?.cancel().catch(() => {});
      if (redirects === 5) throw new Error("webfetch redirect limit exceeded");
      url = await assertPublicUrl(new URL(location, url));
    }
    const contentType = response.headers.get("content-type") ?? "";
    const chunks = [];
    let received = 0;
    let truncated = false;
    const decoder = new TextDecoder();
    const reader = response.body?.getReader();
    if (reader) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            received += value.byteLength;
            if (received > limits.maxFileBytes) {
              truncated = true;
              await reader.cancel().catch(() => {});
              break;
            }
            chunks.push(decoder.decode(value, { stream: true }));
          }
        }
        if (!truncated) chunks.push(decoder.decode());
      } finally {
        reader.releaseLock?.();
      }
    }
    let content = scrubSecrets(chunks.join(""));
    if (format === "json") {
      if (truncated) throw new Error(`webfetch JSON response exceeded ${limits.maxFileBytes}-byte read limit`);
      return { url: url.href, status: response.status, contentType, json: JSON.parse(content), truncated: false };
    }
    if (format === "markdown" || format === "text") {
      if (/html/i.test(contentType)) content = format === "markdown" ? htmlToMarkdown(content, url.href) : htmlToText(content);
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
    return { url: url.href, status: response.status, contentType, content, truncated };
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

function serializeResult(value, maxOutputBytes) {
  let json;
  try {
    json = JSON.stringify(value);
  } catch (error) {
    throw new DiagnosticError(normalizeDiagnostic({ kind: "InvalidDataValue", message: `Code Mode return value is not JSON-serializable: ${formatError(error)}` }));
  }
  if (json === undefined) return { result: null };
  const bytes = Buffer.byteLength(json, "utf8");
  if (bytes > maxOutputBytes) {
    throw new DiagnosticError(normalizeDiagnostic({ kind: "Truncated", message: `Code Mode result (${bytes} bytes) exceeds the ${maxOutputBytes}-byte output limit (filter or summarize in JS)` }));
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

  const recordConsole = (args) => {
    const rendered = scrubSecrets(args.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join(" "));
    const size = Buffer.byteLength(rendered, "utf8");
    if (!logsTruncated && logBytes + size <= limits.maxOutputBytes && logs.length < 100) {
      logs.push(rendered);
      logBytes += size;
    } else {
      logsTruncated = true;
    }
  };

  const invoke = async (name, inputJson) => {
    if (name === "__mcp_search") {
      if (++searchCalls > MAX_MCP_SEARCH_CALLS) {
        return JSON.stringify({ ok: false, kind: "ToolCallLimitExceeded", error: `MCP search limit exceeded (${MAX_MCP_SEARCH_CALLS})` });
      }
      try {
        const input = inputJson === null ? {} : assertObject(JSON.parse(inputJson), "search input");
        return JSON.stringify({ ok: true, value: await hostBridge.search(input) });
      } catch (error) {
        return JSON.stringify({ ok: false, kind: error instanceof TypeError ? "InvalidToolInput" : "ToolFailure", error: formatError(error) });
      }
    }
    if (++toolCalls > limits.maxToolCalls) {
      return JSON.stringify({ ok: false, kind: "ToolCallLimitExceeded", error: `Tool call limit exceeded (${limits.maxToolCalls})` });
    }
    try {
      const input = inputJson === null ? {} : JSON.parse(inputJson);
      const value = name === "__mcp_call" ? await hostBridge.call(input) : await executeWorkspaceTool(name, input, root, limits);
      const payload = JSON.stringify({ ok: true, value });
      if (Buffer.byteLength(payload, "utf8") > limits.maxOutputBytes) {
        return JSON.stringify({ ok: false, kind: "Truncated", error: `Tool result exceeds the ${limits.maxOutputBytes}-byte output limit` });
      }
      return payload;
    } catch (error) {
      return JSON.stringify({ ok: false, kind: error instanceof TypeError ? "InvalidToolInput" : "ToolFailure", error: formatError(error) });
    }
  };

  const invokeTool = async (name, input) => {
    const inputJson = input === undefined ? null : JSON.stringify(input);
    const payload = JSON.parse(await invoke(name, inputJson ?? null));
    if (!payload.ok) throw Host.fail(payload.kind ?? "ToolFailure", payload.error);
    return payload.value;
  };
  const makeTool = (name) => Host.fn(async ([input]) => invokeTool(name, input), { type: "async" });
  const searchTool = Host.fn(async ([input]) => invokeTool("__mcp_search", input ?? {}), { type: "async" });
  const logTool = Host.fn((args) => {
    recordConsole(args);
    return undefined;
  });
  const builtinTools = {
    read: makeTool("read"),
    glob: makeTool("glob"),
    grep: makeTool("grep"),
    webfetch: makeTool("webfetch"),
    search: searchTool,
  };
  const mcpServerSet = new Set((options.mcpServerNames ?? []).filter((s) => typeof s === "string" && s.length > 0 && !(s in builtinTools)));
  const topLevelCandidates = [...Object.keys(builtinTools).map((k) => `tools.${k}`), ...[...mcpServerSet].map((s) => `tools.${s}`)];
  const toolsNs = Host.namespace({
    keys: (callPath) => (callPath.length === 0 ? [...Object.keys(builtinTools), ...mcpServerSet] : []),
    resolve: (callPath) => {
      if (callPath.length === 1 && callPath[0] in builtinTools) return builtinTools[callPath[0]];
      if (callPath.length === 1 && mcpServerSet.has(callPath[0])) {
        return Host.fail(
          "UnknownTool",
          `tools.${callPath[0]} is an MCP namespace; call tools.${callPath[0]}.<tool>(args) or await search({ server: "${callPath[0]}" })`,
          [`search({ server: "${callPath[0]}" })`],
        );
      }
      if (callPath.length === 2 && mcpServerSet.has(callPath[0])) {
        return Host.fn(async ([args]) => invokeTool("__mcp_call", { server: callPath[0], tool: callPath[1], args: args ?? {} }), { type: "async" });
      }
      const full = `tools.${callPath.join(".")}`;
      const suggestions = [];
      const seenSuggestions = new Set();
      const addSuggestion = (suggestion) => {
        if (typeof suggestion !== "string" || !suggestion || seenSuggestions.has(suggestion)) return;
        seenSuggestions.add(suggestion);
        suggestions.push(suggestion);
      };
      for (const key of suggestNames(callPath[0] ?? "", Object.keys(builtinTools))) addSuggestion(`tools.${key}`);
      for (const candidate of suggestNames(full, topLevelCandidates)) addSuggestion(candidate);
      if (mcpServerSet.has(callPath[0])) addSuggestion(`search({ server: "${callPath[0]}" })`);
      return Host.fail("UnknownTool", `Unknown tool: ${full}`, suggestions);
    },
  });
  const consoleObj = { log: logTool, info: logTool, warn: logTool, error: logTool };

  const runtime = Runtime.make({
    limits: { timeoutMs: limits.timeoutMs },
    translate: { functions: "drop", promises: "await" },
    globals: () => ({
      tools: toolsNs,
      search: searchTool,
      console: consoleObj,
    }),
  });
  const outcome = await runtime.execute(options.code);
  if (!outcome.ok) throw new DiagnosticError(normalizeDiagnostic(outcome.error), logs, logsTruncated);
  const payload = {
    result: outcome.value === undefined ? null : outcome.value,
    ...(logs.length > 0 ? { logs } : {}),
    ...(logsTruncated ? { logsTruncated: true } : {}),
  };
  try {
    return serializeResult(payload, limits.maxOutputBytes);
  } catch (error) {
    if (error instanceof DiagnosticError) {
      if (logs.length > 0) error.logs = logs;
      if (logsTruncated) error.logsTruncated = true;
    }
    throw error;
  }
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
        ...(typeof input.namespace === "string" ? { namespace: input.namespace } : {}),
        ...(typeof input.tool === "string" ? { tool: input.tool } : {}),
        ...(typeof input.includeSchema === "boolean" ? { includeSchema: input.includeSchema } : {}),
        ...(typeof input.limit === "number" && Number.isFinite(input.limit) ? { limit: Math.trunc(input.limit) } : {}),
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
        (error) => {
          const diagnostic = error instanceof DiagnosticError ? error.diagnostic : normalizeDiagnostic({ kind: "ExecutionFailure", message: error });
          writeNdjson(
            {
              type: "done",
              ok: false,
              error: diagnostic.message,
              diagnostic,
              ...(error instanceof DiagnosticError && error.logs?.length ? { logs: error.logs } : {}),
              ...(error instanceof DiagnosticError && error.logsTruncated ? { logsTruncated: true } : {}),
            },
            () => process.exit(0),
          );
        },
      );
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startCodeModeWorker();
}
