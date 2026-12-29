#!/usr/bin/env node
/**
 * Batch UI-string STE / jargon screener and settings-drift checker
 * powered by `gemini-api decide` (`gemini-decision-2`).
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const PRIMARY_COPY_FILES = ["src/tui-helpers.ts", "src/gui-helpers.ts", "src/rune-helpers-entry.ts", "src/tui.tsx", "src/rune/init.js", "src/rune/plugin.toml"];
const SECONDARY_COPY_FILES = ["src/index.ts", "src/session-status.ts", "src/binary.ts", "src/session-bridge.ts", "src/settings-store.ts"];

const ALL_COPY_FILES = [...PRIMARY_COPY_FILES, ...SECONDARY_COPY_FILES];
const EXCLUDED_FILES = new Set(["src/rune/helpers.js"]);

const COPY_BATCH_SIZE = 30;
const MIN_COPY_BATCH_SIZE = 20;
const MAX_COPY_BATCH_SIZE = 50;
const DRIFT_BATCH_SIZE = 16;

const JARGON_FLAG_THRESHOLD = 0.5;
const CLARITY_FLAG_THRESHOLD = 1.5;
const DRIFT_FLAG_THRESHOLD = 0.5;
const CONFIDENCE_MIN_THRESHOLD = 0.7;
const MIN_GEMINI_API_VERSION = [0, 8, 0];

const keySet = (tokens) => new Set(tokens.trim().split(/\s+/));

const UI_PROP_KEYS = keySet("title label tuiLabel text description searchDesc message placeholder help footer notice legacyOptionsNotice duplicateConnectionsNotice tooltip summary warning detail");
const SKIP_PROP_KEYS = keySet("keywords id key keyPrefix rowId section group icon idleIcon tone color track progress hover cursor path type method header url model providerID modelID storageKey envVar command cmd kind scope page mode code status role format style theme alignment align justify direction flexDirection position width height size source event pattern mimeType mime_type");
const SKIP_JSX_ATTRS = keySet("key id className color fg bg borderColor align justify direction flexDirection position width height padding margin gap wrap style");

function normalizeRelPath(filePath) {
  return String(filePath).replaceAll("\\", "/").replace(/^\.\//, "");
}

export function parseSemver(text) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(String(text || ""));
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function isVersionAtLeast(version, minimum = MIN_GEMINI_API_VERSION) {
  if (!Array.isArray(version) || version.length < 3) return false;
  for (let i = 0; i < 3; i += 1) {
    if (version[i] > minimum[i]) return true;
    if (version[i] < minimum[i]) return false;
  }
  return true;
}

function defaultExec(cmd, args, options = {}) {
  return execFileSync(cmd, args, {
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
    ...options,
  });
}

function formatExecError(err, label) {
  const stderr = typeof err?.stderr === "string" ? err.stderr.trim() : "";
  const stdout = typeof err?.stdout === "string" ? err.stdout.trim() : "";
  const detail = stderr || stdout || err?.message || String(err);
  const code = err?.status !== undefined && err?.status !== null ? ` (exit ${err.status})` : "";
  return `${label} failed${code}: ${detail}`;
}

function runExec(label, run) {
  try {
    return run();
  } catch (err) {
    throw new Error(formatExecError(err, label));
  }
}

/**
 * Verifies `gemini-api >= 0.8.0`, `decide` subcommand presence, and active auth via `whoami`.
 */
export function preflightGeminiApi(execFn = defaultExec) {
  const versionOut = runExec("gemini-api --version", () => execFn("gemini-api", ["--version"]));
  const version = parseSemver(versionOut);
  if (!version || !isVersionAtLeast(version, MIN_GEMINI_API_VERSION)) {
    throw new Error(
      `gemini-api >= ${MIN_GEMINI_API_VERSION.join(".")} is required (found: ${String(versionOut).trim() || "unknown"}).`,
    );
  }
  runExec("gemini-api decide --help", () => execFn("gemini-api", ["decide", "--help"]));
  const whoamiRaw = runExec("gemini-api whoami -o json", () => execFn("gemini-api", ["whoami", "-o", "json"]));
  let whoami;
  try {
    whoami = JSON.parse(whoamiRaw);
  } catch (err) {
    throw new Error(`gemini-api whoami -o json returned invalid JSON: ${err.message}`);
  }
  const apiKeySource = whoami?.credentials?.["api-key"]?.source || "unset";
  const tokenSource = whoami?.credentials?.["access-token"]?.source || "unset";
  if (apiKeySource === "unset" && tokenSource === "unset") {
    throw new Error("gemini-api has no active credentials (api-key and access-token are unset).");
  }
  return {
    version: version.join("."),
    authSource: apiKeySource !== "unset" ? `api-key:${apiKeySource}` : `access-token:${tokenSource}`,
  };
}

/**
 * Executes `gemini-api decide ... -o json` and parses the JSON response.
 */
export function runGeminiDecide({ args, input, cwd, execFn = defaultExec }) {
  const fullArgs = ["decide", ...args];
  if (!fullArgs.includes("-o") && !fullArgs.includes("--output-format")) {
    fullArgs.push("-o", "json");
  }
  const stdout = runExec("gemini-api decide", () =>
    execFn("gemini-api", fullArgs, {
      ...(cwd ? { cwd } : {}),
      ...(input !== undefined ? { input } : {}),
    }),
  );
  try {
    return JSON.parse(stdout);
  } catch (err) {
    throw new Error(`gemini-api decide returned invalid JSON: ${err.message}`);
  }
}

function unquoteTomlString(raw) {
  return raw.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}

function parseTomlKeyValue(line) {
  const match = /^([A-Za-z0-9_]+)\s*=\s*"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/.exec(line.trim());
  if (!match) return null;
  return { key: match[1], value: unquoteTomlString(match[2]) };
}

function scanToml(text) {
  const strings = [];
  const entries = [];
  let current = null;
  let section = "root";
  const lines = String(text).split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const trimmed = lines[idx].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (trimmed.startsWith("[")) {
      if (trimmed === "[[settings_search]]") {
        if (current) entries.push(current);
        current = { line: idx + 1, id: "", title: "", description: "" };
      } else if (current) {
        entries.push(current);
        current = null;
      }
      if (trimmed.startsWith("[[") && trimmed.endsWith("]]")) section = trimmed.slice(2, -2).trim();
      else if (trimmed.startsWith("[") && trimmed.endsWith("]")) section = trimmed.slice(1, -1).trim();
      continue;
    }
    const kv = parseTomlKeyValue(trimmed);
    if (!kv) continue;
    if (section === "root" && kv.key === "description") {
      strings.push({ line: idx + 1, text: kv.value, kind: "toml.description" });
    } else if (section === "settings_search" && (kv.key === "title" || kv.key === "description")) {
      strings.push({ line: idx + 1, text: kv.value, kind: `toml.settings_search.${kv.key}` });
    }
    if (!current) continue;
    if (kv.key === "id") current.id = kv.value;
    else if (kv.key === "title") current.title = kv.value;
    else if (kv.key === "description") current.description = kv.value;
  }
  if (current) entries.push(current);
  return { strings, entries: entries.filter((entry) => entry.id !== "") };
}

/**
 * Extracts user-facing strings (description/title) from `src/rune/plugin.toml`.
 */
export function extractPluginTomlStrings(text, filePath = "src/rune/plugin.toml") {
  const rel = normalizeRelPath(filePath);
  if (EXCLUDED_FILES.has(rel)) return [];
  return scanToml(text).strings.map((item) => ({ file: rel, ...item }));
}

/**
 * Extracts structured `[[settings_search]]` entries from `src/rune/plugin.toml`.
 */
function extractPluginTomlSearchEntries(text) {
  return scanToml(text).entries;
}

function readStaticString(node) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return null;
}

/**
 * Extracts `RUNE_SETTINGS_CONTROL_ROWS` definitions (with `TUI_CONTROL_META` search descriptions) from `src/tui-helpers.ts`.
 */
export function extractSettingsControlRows(text, filePath = "src/tui-helpers.ts") {
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const rows = [];
  const metaSearchDesc = new Map();
  let metaInitializer = null;
  let rowsInitializer = null;
  const metaLines = new Map();
  const metaEndLines = new Map();
  const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;

  function readProps(objLit, allowedNames) {
    const fields = {};
    for (const prop of objLit.properties) {
      if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && allowedNames.includes(prop.name.text)) {
        const val = readStaticString(prop.initializer);
        if (val !== null) fields[prop.name.text] = val;
      }
    }
    return fields;
  }

  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (node.name.text === "TUI_CONTROL_META" && ts.isObjectLiteralExpression(node.initializer)) metaInitializer = node.initializer;
      if (node.name.text === "RUNE_SETTINGS_CONTROL_ROWS") {
        let init = node.initializer;
        while (ts.isAsExpression(init) || ts.isSatisfiesExpression(init)) init = init.expression;
        if (ts.isArrayLiteralExpression(init)) rowsInitializer = init;
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  if (metaInitializer) {
    for (const prop of metaInitializer.properties) {
      if (ts.isPropertyAssignment(prop) && ts.isStringLiteral(prop.name) && ts.isObjectLiteralExpression(prop.initializer)) {
        metaSearchDesc.set(prop.name.text, readProps(prop.initializer, ["searchDesc"]).searchDesc ?? null);
        metaLines.set(prop.name.text, lineOf(prop.getStart(sf)));
        metaEndLines.set(prop.name.text, lineOf(prop.getEnd()));
      }
    }
  }
  for (const el of rowsInitializer?.elements ?? []) {
    const line = lineOf(el.getStart(sf));
    const endLine = lineOf(el.getEnd());
    const isRsw = ts.isCallExpression(el) && el.expression.getText(sf) === "rsw";
    let fields;
    if (isRsw) {
      const args = el.arguments;
      const id = readStaticString(args[2]);
      fields = {
        id,
        title: readStaticString(args[3]),
        description: readStaticString(args[4]),
        searchDesc: metaSearchDesc.get(id) ?? null,
      };
    } else if (ts.isObjectLiteralExpression(el)) {
      fields = readProps(el, ["id", "title", "description", "searchDesc"]);
    }
    if (!fields?.id) continue;
    rows.push({
      line,
      endLine,
      metaLine: metaLines.get(fields.id) ?? line,
      metaEndLine: metaEndLines.get(fields.id) ?? endLine,
      id: fields.id,
      title: fields.title ?? "",
      description: fields.description ?? "",
      searchDesc: fields.searchDesc ?? (isRsw ? null : metaSearchDesc.get(fields.id) ?? null),
    });
  }
  return rows;
}

/**
 * Joins `RUNE_SETTINGS_CONTROL_ROWS` (enriched with `TUI_CONTROL_META`) against `[[settings_search]]` entries by `id`.
 */
export function buildSettingsDriftPairs(controlRows, tomlEntries) {
  const byId = new Map(tomlEntries.map((entry) => [entry.id, entry]));
  return controlRows.map((row) => {
    const match = byId.get(row.id);
    const base = {
      id: row.id,
      tuiFile: "src/tui-helpers.ts",
      tuiLine: row.line,
      tuiEndLine: row.endLine ?? row.line,
      tuiTitle: row.title,
      tuiDescription: row.searchDesc ?? row.description,
      tomlFile: "src/rune/plugin.toml",
    };
    if (!match) return { ...base, tomlLine: null, tomlTitle: "", tomlDescription: "", missingInToml: true };
    return { ...base, tomlLine: match.line, tomlTitle: match.title, tomlDescription: match.description, missingInToml: false };
  });
}

function renderTemplateNode(node) {
  let out = node.head.text;
  for (const span of node.templateSpans) {
    out += "{…}" + span.literal.text;
  }
  return out;
}

function scriptKindForPath(filePath) {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (filePath.endsWith(".js") || filePath.endsWith(".mjs")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function getPropertyKeyName(prop) {
  if (!ts.isPropertyAssignment(prop)) return null;
  if (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) return prop.name.text;
  return null;
}

function isUiExpressionWrapper(parent, child) {
  if (ts.isParenthesizedExpression(parent)) return true;
  if (ts.isAsExpression(parent) || ts.isSatisfiesExpression(parent) || ts.isNonNullExpression(parent)) return true;
  if (ts.isConditionalExpression(parent)) return parent.whenTrue === child || parent.whenFalse === child;
  if (ts.isJsxExpression(parent)) return parent.expression === child;
  return false;
}

function getUiContext(node, sf) {
  const parent = node.parent;
  if (!parent) return { skip: false, isUi: false };

  let exprNode = node;
  let owner = parent;
  while (owner) {
    if (ts.isPropertyAssignment(owner) && owner.initializer === exprNode) {
      const key = getPropertyKeyName(owner);
      if (key && SKIP_PROP_KEYS.has(key)) return { skip: true, isUi: false };
      if (key && UI_PROP_KEYS.has(key)) return { skip: false, isUi: true };
      break;
    }
    if (ts.isJsxAttribute(owner) && ts.isIdentifier(owner.name) && owner.initializer === exprNode) {
      const attrName = owner.name.text;
      if (SKIP_JSX_ATTRS.has(attrName)) return { skip: true, isUi: false };
      if (UI_PROP_KEYS.has(attrName)) return { skip: false, isUi: true };
      break;
    }
    if (!isUiExpressionWrapper(owner, exprNode)) break;
    exprNode = owner;
    owner = exprNode.parent;
  }

  let cur = node;
  while (cur.parent) {
    const p = cur.parent;
    if (ts.isCallExpression(p)) {
      const callee = p.expression.getText(sf);
      if (/^(console\.|logger\.|log\.|debug|RegExp$)/.test(callee)) {
        return { skip: true, isUi: false };
      }
    }
    if (ts.isNewExpression(p) && p.expression.getText(sf) === "RegExp") {
      return { skip: true, isUi: false };
    }
    if (ts.isPropertyAssignment(p) && p.initializer === cur) {
      const key = getPropertyKeyName(p);
      if (key && SKIP_PROP_KEYS.has(key)) return { skip: true, isUi: false };
    }
    cur = p;
  }

  return { skip: false, isUi: false };
}

const URL_SCHEME_OR_HEX_RE = /^(?:https?:\/\/|file:\/\/|skill:\/\/|#[0-9a-f]{3,8}$)/i;
const CODE_OR_PATH_RE =
  /^(?:\/api\/|rpc\.|agy-|opencode-|application\/|text\/|image\/|Bearer\b|SELECT\s|CREATE\s|git\s|npm\s|bun\s|node\s|\[OpenCode|\[ACP|\[SYSTEM|<[a-z_]+>)/;
const UNIX_PATH_RE = /^(\/[A-Za-z0-9._-]+){2,}$/;
const WIN_PATH_RE = /^[A-Za-z]:\\/;
const REL_PATH_RE = /^(~\/|\.\.?\/)/;
const COLON_TOKEN_RE = /^[\w.-]+:[\w.-]+$/;
const DOT_IDENT_RE = /^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+$/;
const MARKDOWN_TABLE_ROW_RE = /^\|.*\|$/;
const PLACEHOLDER_ONLY_RE = /^\{…\}(\s*[:,\-·|/()]\s*\{…\})*$/;

/**
 * Extracts user-facing strings with `file:line` locations from TS/TSX/JS/TOML sources.
 */
export function extractCodeStrings(text, filePath) {
  const rel = normalizeRelPath(filePath);
  if (EXCLUDED_FILES.has(rel)) return [];
  if (rel.endsWith(".toml")) return extractPluginTomlStrings(text, rel);

  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, scriptKindForPath(rel));
  const items = [];
  const seen = new Set();

  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isTypeNode(node)) return;

    let raw = null;
    let isJsx = false;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      raw = node.text;
    } else if (ts.isTemplateExpression(node)) {
      raw = renderTemplateNode(node);
    } else if (ts.isJsxText(node)) {
      raw = node.text;
      isJsx = true;
    }

    if (raw !== null) {
      const ctx = getUiContext(node, sf);
      if (!ctx.skip) {
        const cleaned = raw.replace(/\s+/g, " ").trim();
        const withoutPlaceholders = cleaned.replace(/\{…\}/g, " ");
        const hasWhitespace = /\s/.test(withoutPlaceholders.trim());
        const alphaWords = withoutPlaceholders.match(/[A-Za-z][A-Za-z0-9'-]*/g) || [];
        const hasLowerWord =
          /\b[a-z]{2,}\b/.test(withoutPlaceholders) ||
          /\b[A-Z][a-z]+\b/.test(withoutPlaceholders);
        const isCode =
          URL_SCHEME_OR_HEX_RE.test(cleaned) ||
          CODE_OR_PATH_RE.test(cleaned) ||
          UNIX_PATH_RE.test(cleaned) ||
          WIN_PATH_RE.test(cleaned) ||
          REL_PATH_RE.test(cleaned) ||
          COLON_TOKEN_RE.test(cleaned) ||
          DOT_IDENT_RE.test(cleaned) ||
          MARKDOWN_TABLE_ROW_RE.test(cleaned) ||
          PLACEHOLDER_ONLY_RE.test(cleaned);

        const minWords = ctx.isUi || isJsx ? 2 : 3;
        const keep =
          cleaned.length >= 3 &&
          cleaned.length <= 300 &&
          hasWhitespace &&
          !isCode &&
          alphaWords.length >= minWords &&
          (ctx.isUi || hasLowerWord);

        if (keep) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
          const dedupKey = `${rel}:${line}:${cleaned}`;
          if (!seen.has(dedupKey)) {
            seen.add(dedupKey);
            const item = { file: rel, line, text: cleaned };
            if (endLine > line) item.endLine = endLine;
            items.push(item);
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return items;
}

/**
 * Parses `git diff -U0` output into a map of `relativePath -> Set<changedNewLineNumber>`.
 */
export function parseChangedLinesByFile(diffText) {
  const byFile = new Map();
  let currentFile = null;

  for (const line of String(diffText).split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      currentFile = null;
      continue;
    }
    if (line.startsWith("+++ b/")) {
      currentFile = normalizeRelPath(line.slice(6).trim());
      if (!byFile.has(currentFile)) byFile.set(currentFile, new Set());
      continue;
    }
    if (line.startsWith("+++ /dev/null")) {
      currentFile = null;
      continue;
    }
    if (currentFile && line.startsWith("@@ ")) {
      const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!match) continue;
      const start = Number(match[1]);
      const count = match[2] === undefined ? 1 : Number(match[2]);
      if (count <= 0) continue;
      const lines = byFile.get(currentFile);
      for (let ln = start; ln < start + count; ln += 1) {
        lines.add(ln);
      }
    }
  }
  return byFile;
}

function getChangedLinesVsBase(repoRoot, baseRef, files, execFn = defaultExec) {
  let resolvedRef = baseRef;
  try {
    execFn("git", ["rev-parse", "--verify", resolvedRef], { cwd: repoRoot });
  } catch {
    if (baseRef === "main") {
      try {
        execFn("git", ["rev-parse", "--verify", "origin/main"], { cwd: repoRoot });
        resolvedRef = "origin/main";
      } catch (err) {
        throw new Error(formatExecError(err, `git rev-parse ${baseRef}`));
      }
    } else {
      throw new Error(`Base git ref not found: ${baseRef}`);
    }
  }

  const diffText = runExec(`git diff ${resolvedRef}`, () =>
    execFn("git", ["diff", "-U0", "--no-color", resolvedRef, "--", ...files], { cwd: repoRoot }),
  );
  return { resolvedRef, changedByFile: parseChangedLinesByFile(diffText) };
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function numberedQuestions(batchSize, prefix, build) {
  const questions = {};
  for (let i = 1; i <= batchSize; i += 1) questions[`${prefix}_${pad2(i)}`] = build(i);
  return questions;
}

function makeCopyQuestions(batchSize) {
  return {
    ...numberedQuestions(batchSize, "jargon", (i) => ({
      type: "noul",
      instructions: `Does UI string #${i} contain unexplained internal engineering jargon, protocol acronyms, or raw code identifiers (such as ACP, RPC, stdio, NDJSON, SSE, Psychoscript, or internal key names) that would confuse a typical user?`,
      criteria: {
        true_description: "Contains unexplained internal protocol acronyms, internal API terms, or raw code identifiers aimed at developers instead of end users.",
        false_description: "Uses plain user-facing wording or standard user-known names (OpenCode, Antigravity, MCP, Code Mode, TUI, Desktop, Git, npm, localhost, opencode-quota, opencode.json(c), explicit environment variable names in read-only notices, {…} value placeholders, or unused slot placeholders).",
      },
    })),
    ...numberedQuestions(batchSize, "clarity", (i) => ({
      type: "score",
      instructions: `Rate UI string #${i} for plain-English readability (ASD-STE100 style) in a developer tool UI. Short labels, status titles, product names (Antigravity, OpenCode, MCP, Code Mode, TUI, Desktop, quota), {…} placeholders, and unused slots are normal and clear.`,
      criteria: [
        "Broken or opaque: confusing, grammatical error, or opaque internal jargon that a non-native reader cannot follow.",
        "Needs rewrite: significantly wordy, convoluted, heavily passive, or awkwardly phrased enough to impede quick reading.",
        "Clear: plain, direct, concise UI label or sentence that a non-native English reader understands right away.",
      ],
    })),
  };
}

function packDecideBatches(entries, batchSize, templateQuestions, keyName, formatSlot) {
  const batches = [];
  for (let start = 0; start < entries.length; start += batchSize) {
    const slice = entries.slice(start, start + batchSize);
    const lines = Array.from({ length: batchSize }, (_, slot) => `${slot + 1}. ${formatSlot(slice[slot])}`);
    batches.push({ batchIndex: batches.length, [keyName]: slice, slots: batchSize, stdinText: lines.join("\n") + "\n", body: { model: "gemini-decision-2", questions: templateQuestions } });
  }
  return batches;
}

/**
 * Packs extracted UI strings into fixed-size numbered batches for `gemini-api decide`.
 */
export function packCopyBatches(items, batchSize = COPY_BATCH_SIZE) {
  if (!Number.isInteger(batchSize) || batchSize < MIN_COPY_BATCH_SIZE || batchSize > MAX_COPY_BATCH_SIZE) {
    throw new Error(`Batch size must be an integer from ${MIN_COPY_BATCH_SIZE} to ${MAX_COPY_BATCH_SIZE} (got ${batchSize}).`);
  }
  if (items.length === 0) return [];
  return packDecideBatches(items, batchSize, makeCopyQuestions(batchSize), "items", (entry) =>
    entry ? entry.text.replace(/[\r\n]+/g, " ").trim() : "[unused slot]",
  );
}

function makeDriftQuestions(batchSize) {
  return numberedQuestions(batchSize, "drift", (i) => ({
    type: "noul",
    instructions: `Has pair #${i} drifted so the TUI setting title or description disagrees in meaning, scope, or feature name with the Rune plugin.toml search title or description?`,
    criteria: {
      true_description: "The TUI title or description describes a different behavior, scope, or setting name than the Rune settings_search entry.",
      false_description: "Both describe the same setting and meaning (minor trailing punctuation differences, capitalization, or concise wording differences are acceptable; unused slots are identical).",
    },
  }));
}

/**
 * Packs matched TUI/TOML settings pairs into fixed-size batches for drift detection.
 */
export function packDriftBatches(pairs, batchSize = DRIFT_BATCH_SIZE) {
  const matched = pairs.filter((pair) => !pair.missingInToml);
  if (matched.length === 0) return [];
  return packDecideBatches(matched, batchSize, makeDriftQuestions(batchSize), "pairs", (pair) =>
    pair
      ? `ID=${pair.id} | TUI="${pair.tuiTitle}: ${pair.tuiDescription}" | RUNE="${pair.tomlTitle}: ${pair.tomlDescription}"`
      : `ID=unused | TUI="Unused: Unused." | RUNE="Unused: Unused"`,
  );
}

function readGateAnswer(answer, field) {
  const value = typeof answer?.[field] === "number" ? answer[field] : null;
  const confidence = typeof answer?.confidence === "number" ? answer.confidence : 0;
  return { value, confidence };
}

function evaluateAnswerGate(value, confidence, flagTest) {
  const missing = value === null;
  const flag = !missing && flagTest(value);
  const uncertain = missing || confidence < CONFIDENCE_MIN_THRESHOLD;
  return { missing, flag, uncertain, failed: missing || (flag && !uncertain), shouldPrint: missing || flag || uncertain };
}

/**
 * Evaluates a single copy item's `jargon` (`noul`) and `clarity` (`score`) answers.
 */
export function evaluateCopyItem(item, jargonAnswer, clarityAnswer) {
  const jargonRaw = readGateAnswer(jargonAnswer, "noul");
  const clarityRaw = readGateAnswer(clarityAnswer, "score");
  const jargonGate = evaluateAnswerGate(jargonRaw.value, jargonRaw.confidence, (v) => v >= JARGON_FLAG_THRESHOLD);
  const clarityGate = evaluateAnswerGate(clarityRaw.value, clarityRaw.confidence, (v) => v < CLARITY_FLAG_THRESHOLD);
  return {
    item, jargon: jargonRaw.value, jargonConf: jargonRaw.confidence,
    clarity: clarityRaw.value, clarityConf: clarityRaw.confidence,
    jargonFlag: jargonGate.flag, clarityFlag: clarityGate.flag,
    jargonUncertain: jargonGate.uncertain, clarityUncertain: clarityGate.uncertain,
    uncertain: jargonGate.uncertain || clarityGate.uncertain,
    failed: jargonGate.failed || clarityGate.failed,
    shouldPrint: jargonGate.shouldPrint || clarityGate.shouldPrint,
  };
}

/**
 * Evaluates a single TUI-vs-Rune settings pair for drift or missing manifest entry.
 */
export function evaluateDriftPair(pair, driftAnswer) {
  if (pair.missingInToml) {
    return { pair, drift: 1, confidence: 1, missingInToml: true, driftFlag: true, uncertain: false, failed: true, shouldPrint: true };
  }
  const driftRaw = readGateAnswer(driftAnswer, "noul");
  const driftGate = evaluateAnswerGate(driftRaw.value, driftRaw.confidence, (v) => v >= DRIFT_FLAG_THRESHOLD);
  return {
    pair, drift: driftRaw.value, confidence: driftRaw.confidence, missingInToml: false,
    driftFlag: driftGate.flag, uncertain: driftGate.uncertain, failed: driftGate.failed, shouldPrint: driftGate.shouldPrint,
  };
}

function parseCopyCliArgs(argv) {
  const opts = { changed: false, dryRun: false, baseRef: "main", batchSize: COPY_BATCH_SIZE, files: ALL_COPY_FILES };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--changed") opts.changed = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--base" && argv[i + 1]) opts.baseRef = argv[++i];
    else if (arg === "--batch-size" && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (!Number.isInteger(parsed) || parsed < MIN_COPY_BATCH_SIZE || parsed > MAX_COPY_BATCH_SIZE) {
        throw new Error(`--batch-size must be between ${MIN_COPY_BATCH_SIZE} and ${MAX_COPY_BATCH_SIZE}.`);
      }
      opts.batchSize = parsed;
    } else if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function createTempDir(env = process.env) {
  const root = path.join(env.TEMP || env.TMP || os.tmpdir(), "opencode");
  mkdirSync(root, { recursive: true });
  return mkdtempSync(path.join(root, "agy-check-copy-"));
}

function removeTempDir(dirPath) {
  if (!dirPath) return;
  rmSync(dirPath, { recursive: true, force: true });
  if (existsSync(dirPath)) throw new Error(`Failed to remove temporary directory: ${dirPath}`);
}

function withTempDir(fn) {
  const dir = createTempDir();
  try {
    return fn(dir);
  } finally {
    removeTempDir(dir);
  }
}

function runDecideBatches(batches, tempDir, repoRoot, kind, keyName, evaluate, results) {
  for (const batch of batches) {
    const bodyFile = path.join(tempDir, `${kind}-batch-${batch.batchIndex}.json`);
    writeFileSync(bodyFile, JSON.stringify(batch.body), "utf8");
    const answers = runGeminiDecide({ args: ["--stdin", "--body", `@${bodyFile}`], input: batch.stdinText, cwd: repoRoot })?.answers || {};
    const entries = batch[keyName];
    for (let idx = 0; idx < entries.length; idx += 1) results.push(evaluate(entries[idx], answers, idx));
  }
}

function truncateText(text, maxLen = 110) {
  return text.length <= maxLen ? text : `${text.slice(0, maxLen - 1)}…`;
}

function metricText(value) {
  return value === null ? "n/a" : value.toFixed(2);
}

function formatCopyFinding(res) {
  const reasons = [
    res.jargonFlag && "jargon",
    res.clarityFlag && "clarity",
    res.uncertain && "uncertain",
    (res.jargon === null || res.clarity === null) && "missing_answer",
  ].filter(Boolean).join(",");
  return `[${res.failed ? "FAIL" : "WARN"}] ${res.item.file}:${res.item.line} (${reasons}) jargon=${metricText(res.jargon)} (conf=${res.jargonConf.toFixed(2)}) clarity=${metricText(res.clarity)} (conf=${res.clarityConf.toFixed(2)}) | "${truncateText(res.item.text)}"`;
}

function formatDriftFinding(res) {
  if (res.missingInToml) return `[FAIL] ${res.pair.tuiFile}:${res.pair.tuiLine} (missing_toml_entry) id=${res.pair.id} missing in src/rune/plugin.toml`;
  const reasons = [
    res.driftFlag && "drift",
    res.uncertain && "uncertain",
    res.drift === null && "missing_answer",
  ].filter(Boolean).join(",");
  return `[${res.failed ? "FAIL" : "WARN"}] ${res.pair.tuiFile}:${res.pair.tuiLine} <-> ${res.pair.tomlFile}:${res.pair.tomlLine} (${reasons}) id=${res.pair.id} drift=${metricText(res.drift)} (conf=${res.confidence.toFixed(2)})`;
}

function changedLinesIntersectRange(changedLines, startLine, endLine) {
  if (!changedLines || !startLine) return false;
  const from = startLine;
  const to = Math.max(startLine, endLine ?? startLine);
  for (const line of changedLines) {
    if (line >= from && line <= to) return true;
  }
  return false;
}

/**
 * Filters extracted copy items whose line span intersects changed lines.
 */
export function filterChangedCopyItems(items, changedLines) {
  if (!changedLines || changedLines.size === 0) return [];
  return items.filter((entry) => changedLinesIntersectRange(changedLines, entry.line, entry.endLine));
}

/**
 * Returns whether changed TUI/TOML lines require a settings-drift check.
 */
export function shouldCheckSettingsDrift({ tuiChanged, tomlChanged, controlRows, driftPairs }) {
  if (tomlChanged && tomlChanged.size > 0) return true;
  if (!tuiChanged || tuiChanged.size === 0) return false;
  return (
    driftPairs.some((pair) => changedLinesIntersectRange(tuiChanged, pair.tuiLine, pair.tuiEndLine)) ||
    controlRows.some((row) => changedLinesIntersectRange(tuiChanged, row.metaLine, row.metaEndLine))
  );
}

function collectCopyCheckWork(repoRoot, opts) {
  let changedByFile = null;
  let resolvedRef = null;
  if (opts.changed) {
    const diffInfo = getChangedLinesVsBase(repoRoot, opts.baseRef, opts.files);
    changedByFile = diffInfo.changedByFile;
    resolvedRef = diffInfo.resolvedRef;
  }

  const items = [];
  const fileCounts = {};
  for (const relFile of opts.files) {
    const rel = normalizeRelPath(relFile);
    if (EXCLUDED_FILES.has(rel)) continue;
    const absPath = path.join(repoRoot, rel);
    if (!existsSync(absPath)) continue;
    const text = readFileSync(absPath, "utf8");
    let extracted = extractCodeStrings(text, rel);
    if (changedByFile) {
      extracted = filterChangedCopyItems(extracted, changedByFile.get(rel));
    }
    fileCounts[rel] = extracted.length;
    items.push(...extracted);
  }

  const tuiHelpersPath = path.join(repoRoot, "src/tui-helpers.ts");
  const tomlPath = path.join(repoRoot, "src/rune/plugin.toml");
  let driftPairs = [];
  if (existsSync(tuiHelpersPath) && existsSync(tomlPath)) {
    const controlRows = extractSettingsControlRows(readFileSync(tuiHelpersPath, "utf8"), "src/tui-helpers.ts");
    const tomlEntries = extractPluginTomlSearchEntries(readFileSync(tomlPath, "utf8"));
    const allPairs = buildSettingsDriftPairs(controlRows, tomlEntries);
    if (!changedByFile) {
      driftPairs = allPairs;
    } else {
      const tuiChanged = changedByFile.get("src/tui-helpers.ts");
      const tomlChanged = changedByFile.get("src/rune/plugin.toml");
      const shouldCheckDrift = shouldCheckSettingsDrift({
        tuiChanged,
        tomlChanged,
        controlRows,
        driftPairs: allPairs,
      });
      if (shouldCheckDrift) driftPairs = allPairs;
    }
  }

  return { resolvedRef, items, fileCounts, driftPairs };
}

async function main(argv = process.argv.slice(2)) {
  const opts = parseCopyCliArgs(argv);
  if (opts.help) {
    console.log("Usage: node scripts/check-copy.mjs [--changed] [--base <ref>] [--batch-size 20..50] [--dry-run]");
    return 0;
  }

  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, "..");
  const work = collectCopyCheckWork(repoRoot, opts);
  const copyBatches = packCopyBatches(work.items, opts.batchSize);
  const missingTomlPairs = work.driftPairs.filter((pair) => pair.missingInToml);
  const driftBatches = packDriftBatches(work.driftPairs, DRIFT_BATCH_SIZE);

  if (opts.dryRun) {
    console.log(
      `check:copy dry-run (${opts.changed ? `changed vs ${work.resolvedRef}` : "full-scan"}): ` +
        `${work.items.length} string(s) in ${copyBatches.length} batch(es) ` +
        `(fixed ${opts.batchSize} slots / ${opts.batchSize * 2} questions each), ` +
        `${work.driftPairs.length} drift pair(s) (${missingTomlPairs.length} missing in TOML) in ${driftBatches.length} batch(es).`,
    );
    for (const [file, count] of Object.entries(work.fileCounts)) {
      console.log(`  ${file}: ${count}`);
    }
    if (work.items.length > 0) {
      console.log("Sample extracted strings:");
      for (const sample of work.items.slice(0, 5)) {
        console.log(`  ${sample.file}:${sample.line}: ${truncateText(sample.text, 90)}`);
      }
    }
    return 0;
  }

  if (work.items.length === 0 && work.driftPairs.length === 0) {
    console.log(`check:copy: 0 user-facing strings or drift pairs to evaluate (${opts.changed ? `changed vs ${work.resolvedRef}` : "full-scan"}).`);
    return 0;
  }

  const preflight = preflightGeminiApi();
  console.log(`check:copy: gemini-api ${preflight.version} (${preflight.authSource}); evaluating ${work.items.length} string(s) across ${copyBatches.length} batch(es) and ${work.driftPairs.length} drift pair(s).`);

  const copyResults = [];
  const driftResults = missingTomlPairs.map((pair) => evaluateDriftPair(pair, null));

  withTempDir((tempDir) => {
    runDecideBatches(copyBatches, tempDir, repoRoot, "copy", "items", (item, answers, idx) => evaluateCopyItem(item, answers[`jargon_${pad2(idx + 1)}`], answers[`clarity_${pad2(idx + 1)}`]), copyResults);
    runDecideBatches(driftBatches, tempDir, repoRoot, "drift", "pairs", (pair, answers, idx) => evaluateDriftPair(pair, answers[`drift_${pad2(idx + 1)}`]), driftResults);
  });

  const printedCopy = copyResults.filter((res) => res.shouldPrint);
  const printedDrift = driftResults.filter((res) => res.shouldPrint);
  for (const res of printedCopy) console.log(formatCopyFinding(res));
  for (const res of printedDrift) console.log(formatDriftFinding(res));

  const highConfFails =
    copyResults.filter((res) => res.failed).length +
    driftResults.filter((res) => res.failed).length;
  const uncertainCount =
    copyResults.filter((res) => !res.failed && res.uncertain).length +
    driftResults.filter((res) => !res.failed && res.uncertain).length;

  console.log(
    `check:copy summary: checked=${copyResults.length} strings, ${driftResults.length} drift pairs; ` +
      `high-confidence failures=${highConfFails}, uncertain=${uncertainCount}.`,
  );
  return highConfFails > 0 ? 1 : 0;
}

export function runCliMain(mainFn, label, metaUrl) {
  const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === metaUrl;
  if (!isMain) return;
  mainFn()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`${label} error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}

runCliMain(main, "check:copy", import.meta.url);
