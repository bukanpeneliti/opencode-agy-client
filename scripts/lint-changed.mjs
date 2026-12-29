import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ELIGIBLE_FILE_RE = /^(src|test|scripts)\/.*\.(ts|tsx|mts|cts|js|mjs|cjs)$/;
const EXCLUDED_FILES = new Set(["src/rune/helpers.js"]);
const STAR_IMPORT_EXEMPT_RE = /^@opencode\/plugin(\/|$)/;
const MODULE_MOCK_EXEMPT_FILES = new Set(["test/helpers/tui-harness.ts"]);
const SAFETY_MARKER = "SAFETY:";

function toPosixPath(filePath) {
  return filePath.replace(/\\/g, "/");
}

function normalizeRepoPath(filePath, repoRoot) {
  const posix = toPosixPath(filePath);
  if (path.isAbsolute(filePath)) {
    const base = repoRoot ?? process.cwd();
    return toPosixPath(path.relative(base, filePath));
  }
  return posix.replace(/^\.\//, "");
}

function isEligibleRepoPath(relPath) {
  return ELIGIBLE_FILE_RE.test(relPath) && !EXCLUDED_FILES.has(relPath);
}

function getScriptKind(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts")) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

function unwrapParens(expr) {
  let current = expr;
  while (ts.isParenthesizedExpression(current)) current = current.expression;
  return current;
}

function unwrapTypeParens(typeNode) {
  let current = typeNode;
  while (ts.isParenthesizedTypeNode(current)) current = current.type;
  return current;
}

function getStaticMemberAccess(expr) {
  const target = unwrapParens(expr);
  if (ts.isPropertyAccessExpression(target)) {
    return { object: target.expression, property: target.name.text };
  }
  if (ts.isElementAccessExpression(target) && target.argumentExpression && ts.isStringLiteralLike(target.argumentExpression)) {
    return { object: target.expression, property: target.argumentExpression.text };
  }
  return undefined;
}

function isJsonParseCall(expr) {
  let unwrapped = unwrapParens(expr);
  while (ts.isNonNullExpression(unwrapped)) unwrapped = unwrapParens(unwrapped.expression);
  if (!ts.isCallExpression(unwrapped)) return false;
  const member = getStaticMemberAccess(unwrapped.expression);
  if (!member || member.property !== "parse") return false;
  const obj = unwrapParens(member.object);
  return ts.isIdentifier(obj) && obj.text === "JSON";
}

function isModuleMockCall(node) {
  if (!ts.isCallExpression(node)) return false;
  const member = getStaticMemberAccess(node.expression);
  if (!member) return false;
  const obj = unwrapParens(member.object);
  if (!ts.isIdentifier(obj)) return false;
  if (obj.text === "mock" && member.property === "module") return true;
  if ((obj.text === "vi" || obj.text === "jest") && (member.property === "mock" || member.property === "doMock")) return true;
  if (obj.text === "jest" && member.property === "unstable_mockModule") return true;
  return false;
}

function collectSafetyCommentLines(sourceFile, sourceText) {
  const safetyLines = new Set();
  const seenRanges = new Set();

  const recordRange = (range) => {
    const key = `${range.pos}:${range.end}`;
    if (seenRanges.has(key)) return;
    seenRanges.add(key);
    const commentText = sourceText.slice(range.pos, range.end);
    if (!commentText.includes(SAFETY_MARKER)) return;
    const startLine = sourceFile.getLineAndCharacterOfPosition(range.pos).line + 1;
    const endPos = Math.max(range.pos, range.end - 1);
    const endLine = sourceFile.getLineAndCharacterOfPosition(endPos).line + 1;
    for (let line = startLine; line <= endLine; line++) safetyLines.add(line);
  };

  const inspectPos = (node) => {
    if (node.pos >= 0 && node.pos <= sourceText.length) {
      const leading = ts.getLeadingCommentRanges(sourceText, node.pos);
      if (leading) for (const range of leading) recordRange(range);
    }
    if (node.end >= 0 && node.end <= sourceText.length) {
      const trailing = ts.getTrailingCommentRanges(sourceText, node.end);
      if (trailing) for (const range of trailing) recordRange(range);
    }
  };

  const walk = (node) => {
    inspectPos(node);
    ts.forEachChild(node, walk);
  };

  walk(sourceFile);
  inspectPos(sourceFile.endOfFileToken);
  return safetyLines;
}

function hasSafetyJustification(line, lines, safetyLines) {
  if (safetyLines.has(line)) return true;
  let prev = line - 1;
  while (prev >= 1 && lines[prev - 1].trim() === "") prev--;
  return prev >= 1 && safetyLines.has(prev);
}

export function lintSourceText(filePath, sourceText, options = undefined) {
  const normalizedPath = normalizeRepoPath(filePath, options?.repoRoot);
  const sourceFile = ts.createSourceFile(normalizedPath, sourceText, ts.ScriptTarget.Latest, true, getScriptKind(normalizedPath));
  const lines = sourceText.split(/\r?\n/);
  const safetyLines = collectSafetyCommentLines(sourceFile, sourceText);
  const changedLines = options?.changedLines;
  const diagnostics = [];

  const report = (node, rule, message, spanNode = node) => {
    const start = node.getStart(sourceFile);
    const lc = sourceFile.getLineAndCharacterOfPosition(start);
    let line = lc.line + 1;
    let column = lc.character + 1;
    if (changedLines && !changedLines.has(line)) {
      const spanStart = spanNode.getStart(sourceFile);
      const spanEnd = Math.max(spanStart, spanNode.getEnd() - 1);
      const spanStartLine = sourceFile.getLineAndCharacterOfPosition(spanStart).line + 1;
      const spanEndLine = sourceFile.getLineAndCharacterOfPosition(spanEnd).line + 1;
      let matchedLine;
      for (let candidate = spanStartLine; candidate <= spanEndLine; candidate++) {
        if (changedLines.has(candidate)) {
          matchedLine = candidate;
          break;
        }
      }
      if (matchedLine === undefined) return;
      line = matchedLine;
      column = 1;
    }
    diagnostics.push({
      file: normalizedPath,
      line,
      column,
      rule,
      message,
    });
  };

  const visit = (node) => {
    if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
      const castType = unwrapTypeParens(node.type);
      if (castType.kind === ts.SyntaxKind.AnyKeyword) {
        const nodeLine = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
        const typeLine = sourceFile.getLineAndCharacterOfPosition(castType.getStart(sourceFile)).line + 1;
        if (!hasSafetyJustification(typeLine, lines, safetyLines) && !hasSafetyJustification(nodeLine, lines, safetyLines)) {
          report(castType, "no-unjustified-any", "Avoid casting to `any` without a `SAFETY:` comment on the same or preceding non-blank line.", node);
        }
      }
      if (isJsonParseCall(node.expression)) {
        report(node, "no-json-parse-cast", "Do not cast `JSON.parse(...)` directly; validate or narrow the parsed value first.");
      }
    }

    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const target = unwrapParens(node.expression);
      if (ts.isIdentifier(target) && target.text === "Reflect") {
        report(node, "no-reflect", "Avoid `Reflect` dynamic property access; use explicit property access or typed helpers.");
      }
    }

    if (
      ts.isImportDeclaration(node) &&
      node.importClause?.namedBindings &&
      ts.isNamespaceImport(node.importClause.namedBindings) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      !STAR_IMPORT_EXEMPT_RE.test(node.moduleSpecifier.text)
    ) {
      report(node, "no-star-import", `Avoid namespace import from "${node.moduleSpecifier.text}"; use explicit named imports.`);
    }

    if (ts.isImportSpecifier(node) && node.propertyName !== undefined) {
      const clause = ts.isNamedImports(node.parent) && ts.isImportClause(node.parent.parent) ? node.parent.parent : undefined;
      if (!node.isTypeOnly && !clause?.isTypeOnly) {
        report(node, "no-value-import-alias", `Avoid aliasing value import "${node.propertyName.text} as ${node.name.text}".`);
      }
    }

    if (!MODULE_MOCK_EXEMPT_FILES.has(normalizedPath) && isModuleMockCall(node)) {
      report(node, "no-module-mocking", "Avoid module mocking in tests; inject fakes or use test harnesses.");
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return diagnostics;
}

function runGit(args, cwd) {
  return execFileSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd,
    shell: false,
    windowsHide: true,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function canResolveRef(ref, cwd) {
  try {
    runGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd);
    return true;
  } catch {
    return false;
  }
}

function parseUnifiedDiffLines(diffText) {
  const fileLines = new Map();
  let currentFile;
  let inHunk = false;

  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      currentFile = undefined;
      inHunk = false;
      continue;
    }
    if (!inHunk && line.startsWith("+++ ")) {
      const target = line.slice(4);
      if (target === "/dev/null") {
        currentFile = undefined;
      } else if (target.startsWith("b/")) {
        const relPath = toPosixPath(target.slice(2));
        currentFile = isEligibleRepoPath(relPath) ? relPath : undefined;
        if (currentFile && !fileLines.has(currentFile)) fileLines.set(currentFile, new Set());
      } else {
        currentFile = undefined;
      }
      continue;
    }
    if (line.startsWith("@@ ")) {
      inHunk = true;
      if (!currentFile) continue;
      const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!match) continue;
      const start = Number(match[1]);
      const count = match[2] === undefined ? 1 : Number(match[2]);
      if (count <= 0) continue;
      const set = fileLines.get(currentFile);
      for (let ln = start; ln < start + count; ln++) set.add(ln);
    }
  }

  return fileLines;
}

function walkDirEligible(dirPath, repoRoot, out) {
  if (!fs.existsSync(dirPath)) return;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const abs = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      walkDirEligible(abs, repoRoot, out);
    } else if (entry.isFile()) {
      const rel = normalizeRepoPath(abs, repoRoot);
      if (isEligibleRepoPath(rel)) out.push(rel);
    }
  }
}

function parseCliArgs(argv) {
  let base;
  const flags = new Map([["--committed", "committed"], ["--all", "all"], ["--whole-file", "wholeFile"]]);
  const opts = { committed: false, all: false, wholeFile: false };
  const files = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--base" || arg.startsWith("--base=")) {
      const val = arg === "--base" ? argv[++i] : arg.slice("--base=".length);
      if (!val) throw new Error("Missing value for --base");
      base = val;
    } else if (flags.has(arg)) opts[flags.get(arg)] = true;
    else if (arg.startsWith("--")) throw new Error(`Unknown flag: ${arg}`);
    else files.push(arg);
  }
  return { base, ...opts, files };
}

function skipDiff(message) {
  console.warn(`lint-changed: warning: ${message}`);
  return [];
}

function collectTargets(opts, repoRoot) {
  if (opts.files.length > 0) {
    return opts.files.map((fileArg) => {
      const abs = path.resolve(process.cwd(), fileArg);
      if (!fs.existsSync(abs)) throw new Error(`File not found: ${fileArg}`);
      return { relPath: normalizeRepoPath(abs, repoRoot), absPath: abs, changedLines: undefined };
    });
  }

  if (opts.all) {
    const relPaths = [];
    for (const rootDir of ["src", "test", "scripts"]) walkDirEligible(path.join(repoRoot, rootDir), repoRoot, relPaths);
    return relPaths.sort().map((relPath) => ({ relPath, absPath: path.join(repoRoot, relPath), changedLines: undefined }));
  }

  let baseRef = opts.base ?? (opts.committed ? "HEAD~1" : "HEAD");
  let resolved = canResolveRef(baseRef, repoRoot);
  if (!resolved && opts.base !== undefined) {
    console.warn(`lint-changed: warning: base ref "${opts.base}" could not be resolved; trying HEAD~1.`);
    baseRef = "HEAD~1";
    resolved = canResolveRef(baseRef, repoRoot);
  }
  if (!resolved) {
    return skipDiff(
      opts.base === undefined && !opts.committed ? "HEAD is unavailable; skipping diff check." : "HEAD~1 is unavailable (shallow or single-commit clone); skipping diff check.",
    );
  }
  const diffTarget = opts.committed ? `${baseRef}...HEAD` : baseRef;

  const diffOut = runGit(
    ["diff", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", "-U0", "--diff-filter=ACMR", diffTarget],
    repoRoot,
  );
  const fileMap = parseUnifiedDiffLines(diffOut);

  if (!opts.committed) {
    const untrackedOut = runGit(["ls-files", "--others", "--exclude-standard"], repoRoot);
    for (const raw of untrackedOut.split(/\r?\n/)) {
      const rel = toPosixPath(raw.trim());
      if (rel && isEligibleRepoPath(rel)) fileMap.set(rel, undefined);
    }
  }

  return [...fileMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([relPath, lineSet]) => {
      const absPath = path.join(repoRoot, relPath);
      return fs.existsSync(absPath) ? [{ relPath, absPath, changedLines: opts.wholeFile ? undefined : lineSet }] : [];
    });
}

const formatError = (error) => (error instanceof Error ? error.message : String(error));

function runCli(argv) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    console.error(`lint-changed: ${formatError(err)}`);
    return 2;
  }

  let repoRoot;
  try {
    repoRoot = runGit(["rev-parse", "--show-toplevel"], process.cwd()).trim();
  } catch (err) {
    console.error(`lint-changed: failed to determine git root: ${formatError(err)}`);
    return 2;
  }

  let targets;
  try {
    targets = collectTargets(opts, repoRoot);
  } catch (err) {
    console.error(`lint-changed: ${formatError(err)}`);
    return 1;
  }

  const allDiagnostics = [];
  const filesWithDiags = new Set();
  for (const target of targets) {
    const diags = lintSourceText(target.relPath, fs.readFileSync(target.absPath, "utf8"), {
      changedLines: target.changedLines,
      repoRoot,
    });
    for (const d of diags) { allDiagnostics.push(d); filesWithDiags.add(d.file); }
  }
  for (const d of allDiagnostics) console.log(`${d.file}:${d.line}:${d.column}  ${d.rule}  ${d.message}`);
  if (allDiagnostics.length === 0) {
    console.log(`lint-changed: ok (${targets.length} file(s) checked).`);
    return 0;
  }
  console.log(`lint-changed: ${allDiagnostics.length} violation(s) in ${filesWithDiags.size} file(s) (${targets.length} file(s) checked).`);
  return 1;
}

function canonicalEntryPath(filePath) {
  const resolved = path.resolve(filePath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  const entryPath = canonicalEntryPath(process.argv[1]);
  const modulePath = canonicalEntryPath(fileURLToPath(import.meta.url));
  return process.platform === "win32" ? entryPath.toLowerCase() === modulePath.toLowerCase() : entryPath === modulePath;
}

if (isMainEntry()) {
  process.exitCode = runCli(process.argv.slice(2));
}
