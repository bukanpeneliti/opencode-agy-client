import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isExecutableFile, isVersionAtLeast, parseSemver } from "./binary.js";
import { isSensitiveRelativePath, isSensitiveResource } from "./security.mjs";

export const CODE_MODE_SERVER_NAME = "code";
export const CODE_MODE_TOOL_NAME = "execute";
export const CODE_MODE_CANCEL_TOOL_NAME = "cancel";
export const CODE_MODE_TIMEOUT_MS = 120_000;
export const CODE_MODE_MAX_FOREGROUND_TIMEOUT_MS = 170_000;
export const CODE_MODE_BACKGROUND_TIMEOUT_MS = 900_000;
export const CODE_MODE_MAX_OUTPUT_BYTES = 512 * 1024;
export const CODE_MODE_MAX_FILE_BYTES = 2 * 1024 * 1024;
const RESERVED_MCP_NAMES = new Set([CODE_MODE_SERVER_NAME, "opencode", "opencode-code-mode", "opencode-skill", "opencode-subagent", "opencode-delegate", "opencode-worktree"]);
const CODE_MODE_BUILTIN_NAMES = new Set(["search", "read", "glob", "grep", "webfetch", "fetch", "builtin"]);

export function getRootMcpNamespace(name: string): string {
  const trimmed = name.trim();
  const dot = trimmed.indexOf(".");
  return dot > 0 ? trimmed.slice(0, dot) : trimmed;
}

export function isReservedOrBuiltinMcpName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower) return true;
  if (RESERVED_MCP_NAMES.has(lower) || CODE_MODE_BUILTIN_NAMES.has(lower)) return true;
  const root = getRootMcpNamespace(lower);
  return RESERVED_MCP_NAMES.has(root) || CODE_MODE_BUILTIN_NAMES.has(root);
}
const CODE_MODE_LOCAL_MCP_PROTOCOLS = new Set(["legacy", "auto", "2026-07-28"]);
type CodeModeLocalMcpProtocol = "legacy" | "auto" | "2026-07-28";

interface AcpStdioMcpServer {
  readonly type?: "stdio";
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: readonly { readonly name: string; readonly value: string }[];
}

export interface AcpHttpMcpServer {
  readonly type: "http";
  readonly name: string;
  readonly url: string;
  readonly headers: readonly { readonly name: string; readonly value: string }[];
}

export type AcpMcpServer = AcpStdioMcpServer | AcpHttpMcpServer;

export interface McpForwardOptions {
  readonly enabled?: boolean;
  readonly allow?: readonly string[];
  readonly deny?: readonly string[];
}

export interface CodeModeOptions {
  readonly enabled?: boolean;
  readonly mcpAllow?: readonly string[];
  readonly mcpDeny?: readonly string[];
}

export interface NormalizedCodeModeOptions {
  readonly enabled: boolean;
  readonly mcpAllow: readonly string[];
  readonly mcpDeny: readonly string[];
}

export interface CodeModeStdioMcpTarget {
  readonly type: "stdio";
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly protocol?: CodeModeLocalMcpProtocol;
  readonly startupTimeoutMs?: number;
  readonly catalogTimeoutMs?: number;
  readonly executionTimeoutMs?: number;
}

interface CodeModeRemoteMcpTarget {
  readonly type: "remote";
  readonly name: string;
  readonly url: string;
  readonly oauth: boolean;
  readonly executionTimeoutMs?: number;
}

interface CodeModeRegisteredMcpTarget {
  readonly type: "registered";
  readonly name: string;
  readonly executionTimeoutMs?: number;
}

export type CodeModeProxiedMcpTarget = CodeModeStdioMcpTarget | CodeModeRemoteMcpTarget | CodeModeRegisteredMcpTarget;

interface EligibleHttpMcpEntry {
  readonly type: "http";
  readonly name: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

const MIN_CODE_MODE_NODE_VERSION = [24, 0, 0] as const;
const MIN_CODE_MODE_BUN_VERSION = [1, 4, 0] as const;

type CodeModeRuntimeKind = "node" | "bun";

export interface CodeModeRuntimeProbeResult {
  readonly runtime: CodeModeRuntimeKind;
  readonly version?: string;
  readonly ok: boolean;
  readonly error?: string;
}

export interface CodeModeRuntimeDiagnostic {
  readonly path: string | null;
  readonly runtime?: CodeModeRuntimeKind;
  readonly version?: string;
  readonly error?: string;
}

const codeModeRuntimeCache = new Map<string, CodeModeRuntimeProbeResult>();
const CODE_MODE_RUNTIME_DIAGNOSTIC_TTL_MS = 60_000;

interface CachedCodeModeRuntimeDiagnostic {
  readonly diagnostic: CodeModeRuntimeDiagnostic;
  readonly expiresAt: number;
  readonly mtimeMs?: number;
  readonly size?: number;
}

let diagnosticCacheByProbe = new WeakMap<object, Map<string, CachedCodeModeRuntimeDiagnostic>>();
let inflightRuntimePrewarm: Promise<CodeModeRuntimeDiagnostic> | undefined;

/** Clears the memoized Code Mode runtime version probe and diagnostic caches. */
export function clearCodeModeRuntimeCache(): void {
  codeModeRuntimeCache.clear();
  diagnosticCacheByProbe = new WeakMap();
  inflightRuntimePrewarm = undefined;
}

function runtimeKindFromPath(binaryPath: string): CodeModeRuntimeKind {
  const execName = path.basename(binaryPath).toLowerCase();
  return execName === "bun" || execName === "bun.exe" ? "bun" : "node";
}

function runtimeProbeResultFromVersion(binaryPath: string, stdout: string, ok: boolean): CodeModeRuntimeProbeResult {
  const runtime = runtimeKindFromPath(binaryPath);
  const label = runtime === "bun" ? "Bun" : "Node.js";
  const rawVersion = stdout.trim();
  const parsed = parseSemver(rawVersion);
  if (!ok || !parsed) {
    return { runtime, ok: false, error: `Could not verify ${label} version at ${binaryPath}.` };
  }
  const version = parsed.join(".");
  const min = runtime === "bun" ? MIN_CODE_MODE_BUN_VERSION : MIN_CODE_MODE_NODE_VERSION;
  if (!isVersionAtLeast(rawVersion, min)) {
    return {
      runtime,
      version,
      ok: false,
      error: `${label} v${version} at ${binaryPath} is below the required version (Node.js 24+ or Bun 1.4+).`,
    };
  }
  return { runtime, version, ok: true };
}

/** Probes a Node.js or Bun executable for Code Mode minimum version compatibility. */
function probeCodeModeRuntime(binaryPath: string): CodeModeRuntimeProbeResult {
  let cacheKey: string | undefined;
  try {
    const stat = fs.statSync(binaryPath);
    cacheKey = `${binaryPath}\0${stat.mtimeMs}\0${stat.size}`;
    const cached = codeModeRuntimeCache.get(cacheKey);
    if (cached) return cached;
  } catch {
    cacheKey = undefined;
  }

  const res = spawnSync(binaryPath, ["--version"], {
    encoding: "utf8",
    timeout: 3_000,
    windowsHide: true,
    shell: false,
  });
  const result = runtimeProbeResultFromVersion(binaryPath, typeof res.stdout === "string" ? res.stdout : "", res.status === 0);
  if (cacheKey) codeModeRuntimeCache.set(cacheKey, result);
  return result;
}

/** Asynchronously probes a Node.js or Bun executable for Code Mode minimum version compatibility. */
async function probeCodeModeRuntimeAsync(binaryPath: string): Promise<CodeModeRuntimeProbeResult> {
  let cacheKey: string | undefined;
  try {
    const stat = await fs.promises.stat(binaryPath);
    cacheKey = `${binaryPath}\0${stat.mtimeMs}\0${stat.size}`;
    const cached = codeModeRuntimeCache.get(cacheKey);
    if (cached) return cached;
  } catch {
    cacheKey = undefined;
  }

  const outcome = await new Promise<{ readonly stdout: string; readonly ok: boolean }>((resolve) => {
    execFile(binaryPath, ["--version"], { encoding: "utf8", timeout: 3_000, windowsHide: true, shell: false, maxBuffer: 64 * 1024 }, (error, stdout) => {
      resolve({ stdout: typeof stdout === "string" ? stdout : "", ok: !error });
    });
  });
  const result = runtimeProbeResultFromVersion(binaryPath, outcome.stdout, outcome.ok);
  if (cacheKey) codeModeRuntimeCache.set(cacheKey, result);
  return result;
}

function runtimeDiagnosticCacheKey(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  return [
    platform,
    process.execPath,
    env.OPENCODE_AGY_CLIENT_NODE_BIN ?? "",
    env.PATH ?? env.Path ?? "",
    env.HOME ?? "",
    env.USERPROFILE ?? "",
    env.ProgramFiles ?? "",
    env.LOCALAPPDATA ?? "",
  ].join("\0");
}

function cachedRuntimeDiagnosticUsable(entry: CachedCodeModeRuntimeDiagnostic): boolean {
  return Date.now() < entry.expiresAt;
}

function getCachedRuntimeDiagnostic(probeFn: object, key: string): CodeModeRuntimeDiagnostic | undefined {
  const cache = diagnosticCacheByProbe.get(probeFn);
  const entry = cache?.get(key);
  if (!entry) return undefined;
  if (!cachedRuntimeDiagnosticUsable(entry)) {
    cache?.delete(key);
    return undefined;
  }
  const foundPath = entry.diagnostic.path;
  if (foundPath) {
    try {
      const stat = fs.statSync(foundPath);
      if (stat.mtimeMs !== entry.mtimeMs || stat.size !== entry.size) {
        cache?.delete(key);
        return undefined;
      }
    } catch {
      cache?.delete(key);
      return undefined;
    }
  }
  return { ...entry.diagnostic };
}

async function getCachedRuntimeDiagnosticAsync(probeFn: object, key: string): Promise<CodeModeRuntimeDiagnostic | undefined> {
  const cache = diagnosticCacheByProbe.get(probeFn);
  const entry = cache?.get(key);
  if (!entry) return undefined;
  if (!cachedRuntimeDiagnosticUsable(entry)) {
    cache?.delete(key);
    return undefined;
  }
  const foundPath = entry.diagnostic.path;
  if (foundPath) {
    try {
      const stat = await fs.promises.stat(foundPath);
      if (stat.mtimeMs !== entry.mtimeMs || stat.size !== entry.size) {
        cache?.delete(key);
        return undefined;
      }
    } catch {
      cache?.delete(key);
      return undefined;
    }
  }
  return { ...entry.diagnostic };
}

function rememberRuntimeDiagnostic(probeFn: object, key: string, diagnostic: CodeModeRuntimeDiagnostic, mtimeMs?: number, size?: number): void {
  let cache = diagnosticCacheByProbe.get(probeFn);
  if (!cache) {
    cache = new Map();
    diagnosticCacheByProbe.set(probeFn, cache);
  }
  cache.set(key, {
    diagnostic: { ...diagnostic },
    expiresAt: Date.now() + CODE_MODE_RUNTIME_DIAGNOSTIC_TTL_MS,
    ...(mtimeMs !== undefined ? { mtimeMs } : {}),
    ...(size !== undefined ? { size } : {}),
  });
}

async function isExecutableFileAsync(filePath: string, isWin = process.platform === "win32"): Promise<boolean> {
  try {
    if (!(await fs.promises.stat(filePath)).isFile()) return false;
    if (!isWin) await fs.promises.access(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function collectRuntimeCandidatePaths(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const isWin = platform === "win32";
  const seen = new Set<string>();
  const candidates: string[] = [];
  const addCandidate = (p: string | undefined) => {
    if (!p) return;
    const key = isWin ? path.resolve(p).toLowerCase() : path.resolve(p);
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(p);
  };

  const names = isWin ? ["node.exe", "node", "bun.exe", "bun"] : ["node", "bun"];
  for (const dirEntry of (env.PATH ?? env.Path ?? "").split(path.delimiter)) {
    const dir = dirEntry.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    for (const name of names) addCandidate(path.join(dir, name));
  }

  const home = env.HOME || env.USERPROFILE || os.homedir();
  const fallbacks = isWin
    ? [env.ProgramFiles && path.join(env.ProgramFiles, "nodejs", "node.exe"), env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs", "nodejs", "node.exe"), home && path.join(home, ".bun", "bin", "bun.exe")]
    : [home && path.join(home, ".local", "bin", "node"), home && path.join(home, ".bun", "bin", "bun"), "/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"];
  for (const fb of fallbacks) addCandidate(fb || undefined);

  const execName = path.basename(process.execPath).toLowerCase();
  if (execName === "node" || execName === "node.exe" || execName === "bun" || execName === "bun.exe") {
    addCandidate(process.execPath);
  }

  return candidates;
}

function collectRuntimeCandidates(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const isWin = platform === "win32";
  return collectRuntimeCandidatePaths(env, platform).filter((candidate) => isExecutableFile(candidate, isWin));
}

function overrideRuntimeDiagnostic(override: string, probe: CodeModeRuntimeProbeResult): CodeModeRuntimeDiagnostic {
  const resolved = path.resolve(override);
  if (!probe.ok) {
    return {
      path: null,
      runtime: probe.runtime,
      ...(probe.version ? { version: probe.version } : {}),
      error: `OPENCODE_AGY_CLIENT_NODE_BIN (${resolved}) is incompatible: ${probe.error} Install Node.js 24+ or Bun 1.4+, update OPENCODE_AGY_CLIENT_NODE_BIN, or turn off Code Mode in Antigravity Settings.`,
    };
  }
  return { path: resolved, runtime: probe.runtime, ...(probe.version ? { version: probe.version } : {}) };
}

function firstFailureDiagnostic(firstFailure: CodeModeRuntimeProbeResult): CodeModeRuntimeDiagnostic {
  return {
    path: null,
    runtime: firstFailure.runtime,
    ...(firstFailure.version ? { version: firstFailure.version } : {}),
    error: `${firstFailure.error} Install Node.js 24+ or Bun 1.4+, set OPENCODE_AGY_CLIENT_NODE_BIN, or turn off Code Mode in Antigravity Settings.`,
  };
}

const NO_RUNTIME_DIAGNOSTIC: CodeModeRuntimeDiagnostic = {
  path: null,
  error: "No Node.js 24+ or Bun 1.4+ executable was found. Install Node.js 24+ or Bun 1.4+, set OPENCODE_AGY_CLIENT_NODE_BIN, or turn off Code Mode in Antigravity Settings.",
};

/** Resolves a compatible Node.js 24+ or Bun 1.4+ executable with diagnostic details. */
export function resolveCodeModeRuntimeDiagnostic(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  probeFn: (binaryPath: string) => CodeModeRuntimeProbeResult = probeCodeModeRuntime,
): CodeModeRuntimeDiagnostic {
  const cacheKey = runtimeDiagnosticCacheKey(env, platform);
  const cached = getCachedRuntimeDiagnostic(probeFn, cacheKey);
  if (cached) return cached;

  const isWin = platform === "win32";
  const override = env.OPENCODE_AGY_CLIENT_NODE_BIN?.trim();
  let diagnostic: CodeModeRuntimeDiagnostic;
  if (override) {
    const resolved = path.resolve(override);
    if (!isExecutableFile(resolved, isWin)) {
      diagnostic = { path: null, error: `OPENCODE_AGY_CLIENT_NODE_BIN does not point to a Node.js or Bun executable: ${resolved}` };
    } else {
      diagnostic = overrideRuntimeDiagnostic(override, probeFn(resolved));
    }
  } else {
    let firstFailure: CodeModeRuntimeProbeResult | undefined;
    diagnostic = { ...NO_RUNTIME_DIAGNOSTIC };
    for (const candidate of collectRuntimeCandidates(env, platform)) {
      const probe = probeFn(candidate);
      if (probe.ok) {
        diagnostic = { path: candidate, runtime: probe.runtime, ...(probe.version ? { version: probe.version } : {}) };
        break;
      }
      if (!firstFailure) firstFailure = probe;
    }
    if (!diagnostic.path && firstFailure) diagnostic = firstFailureDiagnostic(firstFailure);
  }

  let mtimeMs: number | undefined;
  let size: number | undefined;
  if (diagnostic.path) {
    try {
      const stat = fs.statSync(diagnostic.path);
      mtimeMs = stat.mtimeMs;
      size = stat.size;
    } catch {}
  }
  rememberRuntimeDiagnostic(probeFn, cacheKey, diagnostic, mtimeMs, size);
  return diagnostic;
}

/** Asynchronously resolves a compatible Node.js 24+ or Bun 1.4+ executable with diagnostic details. */
export async function resolveCodeModeRuntimeDiagnosticAsync(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  probeFn: (binaryPath: string) => Promise<CodeModeRuntimeProbeResult> = probeCodeModeRuntimeAsync,
): Promise<CodeModeRuntimeDiagnostic> {
  const cacheKey = runtimeDiagnosticCacheKey(env, platform);
  const cached = await getCachedRuntimeDiagnosticAsync(probeFn, cacheKey);
  if (cached) return cached;

  const isWin = platform === "win32";
  const override = env.OPENCODE_AGY_CLIENT_NODE_BIN?.trim();
  let diagnostic: CodeModeRuntimeDiagnostic;
  if (override) {
    const resolved = path.resolve(override);
    if (!(await isExecutableFileAsync(resolved, isWin))) {
      diagnostic = { path: null, error: `OPENCODE_AGY_CLIENT_NODE_BIN does not point to a Node.js or Bun executable: ${resolved}` };
    } else {
      diagnostic = overrideRuntimeDiagnostic(override, await probeFn(resolved));
    }
  } else {
    let firstFailure: CodeModeRuntimeProbeResult | undefined;
    diagnostic = { ...NO_RUNTIME_DIAGNOSTIC };
    for (const candidate of collectRuntimeCandidatePaths(env, platform)) {
      if (!(await isExecutableFileAsync(candidate, isWin))) continue;
      const probe = await probeFn(candidate);
      if (probe.ok) {
        diagnostic = { path: candidate, runtime: probe.runtime, ...(probe.version ? { version: probe.version } : {}) };
        break;
      }
      if (!firstFailure) firstFailure = probe;
    }
    if (!diagnostic.path && firstFailure) diagnostic = firstFailureDiagnostic(firstFailure);
  }

  let mtimeMs: number | undefined;
  let size: number | undefined;
  if (diagnostic.path) {
    try {
      const stat = await fs.promises.stat(diagnostic.path);
      mtimeMs = stat.mtimeMs;
      size = stat.size;
    } catch {}
  }
  rememberRuntimeDiagnostic(probeFn, cacheKey, diagnostic, mtimeMs, size);
  return diagnostic;
}

/** Asynchronously resolves a compatible Node.js 24+ or Bun 1.4+ executable, without blocking the event loop on version probes. */
export async function resolveNodeBinaryAsync(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Promise<string> {
  const diag = await resolveCodeModeRuntimeDiagnosticAsync(env, platform);
  if (!diag.path) throw new Error(diag.error ?? "No Node.js 24+ or Bun 1.4+ executable was found.");
  return diag.path;
}

/** Pre-warms the cached Code Mode runtime diagnostic. Concurrent calls share one resolution. */
export function prewarmCodeModeRuntime(): Promise<CodeModeRuntimeDiagnostic> {
  inflightRuntimePrewarm ??= resolveCodeModeRuntimeDiagnosticAsync().finally(() => {
    inflightRuntimePrewarm = undefined;
  });
  return inflightRuntimePrewarm;
}

export function resolveNodeBinary(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const diag = resolveCodeModeRuntimeDiagnostic(env, platform);
  if (!diag.path) throw new Error(diag.error ?? "No Node.js 24+ or Bun 1.4+ executable was found.");
  return diag.path;
}

function filterNonEmptyStrings(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  for (const item of values) if (typeof item === "string" && item.trim()) seen.add(item.trim());
  return [...seen];
}

export function normalizeCodeModeOptions(options?: CodeModeOptions): NormalizedCodeModeOptions {
  return {
    enabled: options?.enabled !== false,
    mcpAllow: Array.isArray(options?.mcpAllow) ? filterNonEmptyStrings(options.mcpAllow) : [],
    mcpDeny: filterNonEmptyStrings(options?.mcpDeny),
  };
}

function recordFromConfigMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, String(v)]));
}

export function parseClampedTimeoutMs(raw: unknown, maxMs: number = CODE_MODE_TIMEOUT_MS): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.min(maxMs, Math.max(1_000, Math.floor(raw))) : undefined;
}

export function resolveValidatedProxiedMcpCwd(rawCwd: string, baseDir?: string): string {
  const trimmed = typeof rawCwd === "string" ? rawCwd.trim() : "";
  if (!trimmed) return os.tmpdir();
  if (trimmed.includes("\0")) throw new Error("Refusing MCP server working directory containing null bytes");
  if (!path.isAbsolute(trimmed) && !baseDir) throw new Error(`MCP server working directory must be an absolute path: ${trimmed}`);
  const candidate = baseDir && !path.isAbsolute(trimmed) ? path.resolve(baseDir, trimmed) : path.resolve(trimmed);
  const isSensitive = (p: string) =>
    isSensitiveResource(p) || isSensitiveRelativePath(p, { blockGitDir: true, allowDrivePrefix: true, blockColonSegments: true });
  if (isSensitive(candidate)) throw new Error(`Refusing sensitive MCP server cwd: ${trimmed}`);
  let realPath: string;
  try {
    realPath = fs.realpathSync(candidate);
  } catch {
    throw new Error(`MCP server cwd does not exist or is inaccessible: ${trimmed}`);
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(realPath);
  } catch {
    throw new Error(`MCP server cwd is inaccessible: ${trimmed}`);
  }
  if (!stat.isDirectory()) throw new Error(`MCP server cwd is not a directory: ${trimmed}`);
  if (isSensitive(realPath)) throw new Error(`Refusing sensitive MCP server cwd: ${trimmed}`);
  return realPath;
}

function parseEligibleRemoteUrl(rawUrl: unknown): string | undefined {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return undefined;
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
  } catch {
    return undefined;
  }
  return trimmed;
}

export function isSafeMcpIdentifier(name: string): boolean {
  if (typeof name !== "string") return false;
  if (name.trim().length === 0) return false;
  if (name !== name.trim()) return false;
  if (/[\x00-\x1f\x7f/\\]/.test(name)) return false;
  if (name === "." || name === ".." || name.includes("..")) return false;
  return true;
}

function collectEligibleMcpEntries(
  entries: ReadonlyArray<readonly [string, any]>,
  allowSet: ReadonlySet<string>,
  denySet: ReadonlySet<string>,
  options: { readonly remoteCodeMode: true; readonly respectCodeModeFlag: boolean; readonly allowAll?: boolean },
): CodeModeProxiedMcpTarget[];
function collectEligibleMcpEntries(
  entries: ReadonlyArray<readonly [string, any]>,
  allowSet: ReadonlySet<string>,
  denySet: ReadonlySet<string>,
  options: { readonly remoteCodeMode?: false; readonly respectCodeModeFlag: boolean; readonly allowAll?: boolean },
): Array<CodeModeStdioMcpTarget | EligibleHttpMcpEntry>;
function collectEligibleMcpEntries(
  entries: ReadonlyArray<readonly [string, any]>,
  allowSet: ReadonlySet<string>,
  denySet: ReadonlySet<string>,
  options: { readonly remoteCodeMode?: boolean; readonly respectCodeModeFlag: boolean; readonly allowAll?: boolean },
): Array<CodeModeProxiedMcpTarget | EligibleHttpMcpEntry> {
  const targets: Array<CodeModeProxiedMcpTarget | EligibleHttpMcpEntry> = [];
  for (const [name, config] of entries) {
    if (typeof name !== "string" || !name || !isSafeMcpIdentifier(name) || RESERVED_MCP_NAMES.has(name.toLowerCase()) || denySet.has(name) || (!options.allowAll && !allowSet.has(name))) continue;
    if (!config || typeof config !== "object" || config.disabled === true || (options.respectCodeModeFlag && config.codemode === false)) continue;

    if (config.type === "local") {
      if (!Array.isArray(config.command) || config.command.length === 0 || !config.command.every((a: unknown) => typeof a === "string" && a.length > 0)) continue;
      const base: CodeModeStdioMcpTarget = {
        type: "stdio",
        name,
        command: config.command[0],
        args: config.command.slice(1),
        env: recordFromConfigMap(config.environment),
      };
      if (!options.respectCodeModeFlag) {
        targets.push(base);
        continue;
      }
      const cwd = typeof config.cwd === "string" && config.cwd.trim() ? config.cwd.trim() : undefined;
      const protocol = typeof config.protocol === "string" && CODE_MODE_LOCAL_MCP_PROTOCOLS.has(config.protocol) ? config.protocol as CodeModeLocalMcpProtocol : undefined;
      const startupTimeoutMs = parseClampedTimeoutMs(config.timeout?.startup);
      const catalogTimeoutMs = parseClampedTimeoutMs(config.timeout?.catalog);
      const executionTimeoutMs = parseClampedTimeoutMs(config.timeout?.execution, CODE_MODE_BACKGROUND_TIMEOUT_MS);
      targets.push({
        ...base,
        ...(cwd !== undefined ? { cwd } : {}),
        ...(protocol !== undefined ? { protocol } : {}),
        ...(startupTimeoutMs !== undefined ? { startupTimeoutMs } : {}),
        ...(catalogTimeoutMs !== undefined ? { catalogTimeoutMs } : {}),
        ...(executionTimeoutMs !== undefined ? { executionTimeoutMs } : {}),
      });
    } else if (config.type === "remote") {
      const url = parseEligibleRemoteUrl(config.url);
      if (!url) continue;
      if (options.remoteCodeMode === true) {
        const executionTimeoutMs = parseClampedTimeoutMs(config.timeout?.execution, CODE_MODE_BACKGROUND_TIMEOUT_MS);
        targets.push({
          type: "remote",
          name,
          url,
          oauth: Boolean(config.oauth && config.oauth !== false),
          ...(executionTimeoutMs !== undefined ? { executionTimeoutMs } : {}),
        });
      } else {
        if ((config.oauth && config.oauth !== false) || (typeof config.identity === "string" && config.identity.trim().length > 0)) continue;
        targets.push({ type: "http", name, url, headers: recordFromConfigMap(config.headers) });
      }
    }
  }
  targets.sort((a, b) => a.name.localeCompare(b.name));
  return targets;
}

export function resolveCodeModeMcpTargets(
  entries: ReadonlyArray<readonly [string, any]>,
  options?: CodeModeOptions,
  registeredNamespaces?: readonly string[],
): CodeModeProxiedMcpTarget[] {
  const norm = normalizeCodeModeOptions(options);
  if (!norm.enabled) return [];
  const allowAll = norm.mcpAllow.length === 0;
  const allowSet = new Set(norm.mcpAllow);
  const denySet = new Set(norm.mcpDeny);
  const staticTargets = collectEligibleMcpEntries(entries, allowSet, denySet, {
    remoteCodeMode: true,
    respectCodeModeFlag: true,
    allowAll,
  }).filter((t) => !CODE_MODE_BUILTIN_NAMES.has(t.name.toLowerCase()));

  const normalizeKey = (value: string) => value.replace(/[^a-zA-Z0-9_-]+/g, "_");
  const configuredNames = new Set<string>();
  for (const [rawName] of entries) {
    if (typeof rawName !== "string") continue;
    const trimmed = rawName.trim();
    if (!trimmed) continue;
    configuredNames.add(trimmed);
    configuredNames.add(trimmed.toLowerCase());
    const normalized = normalizeKey(trimmed);
    configuredNames.add(normalized);
    configuredNames.add(normalized.toLowerCase());
  }

  const seen = new Set(staticTargets.map((t) => t.name));
  const combined: CodeModeProxiedMcpTarget[] = [...staticTargets];
  for (const rawNs of registeredNamespaces ?? []) {
    if (typeof rawNs !== "string") continue;
    const ns = rawNs.trim();
    if (!ns || !isSafeMcpIdentifier(ns) || isReservedOrBuiltinMcpName(ns)) continue;
    const rootNs = getRootMcpNamespace(ns);
    if (!rootNs || !isSafeMcpIdentifier(rootNs) || isReservedOrBuiltinMcpName(rootNs)) continue;
    if (denySet.has(rootNs) || denySet.has(ns)) continue;
    if (!allowAll && !allowSet.has(rootNs) && !allowSet.has(ns)) continue;
    const rootNorm = normalizeKey(rootNs);
    const nsNorm = normalizeKey(ns);
    if (
      configuredNames.has(rootNs) || configuredNames.has(rootNs.toLowerCase()) ||
      configuredNames.has(rootNorm) || configuredNames.has(rootNorm.toLowerCase()) ||
      configuredNames.has(ns) || configuredNames.has(ns.toLowerCase()) ||
      configuredNames.has(nsNorm) || configuredNames.has(nsNorm.toLowerCase())
    ) continue;
    if (seen.has(rootNs)) continue;
    seen.add(rootNs);
    combined.push({ type: "registered", name: rootNs });
  }
  combined.sort((a, b) => a.name.localeCompare(b.name));
  return combined;
}

export function buildForwardedMcpServers(
  entries: ReadonlyArray<readonly [string, any]>,
  options?: McpForwardOptions,
): { readonly servers: AcpMcpServer[]; readonly names: string[] } {
  if (options?.enabled === false || !Array.isArray(options?.allow)) return { servers: [], names: [] };
  const allowList = filterNonEmptyStrings(options.allow);
  if (allowList.length === 0) return { servers: [], names: [] };
  const targets = collectEligibleMcpEntries(entries, new Set(allowList), new Set(filterNonEmptyStrings(options?.deny)), {
    remoteCodeMode: false,
    respectCodeModeFlag: false,
  });
  const toPairs = (rec: Readonly<Record<string, string>>) => Object.entries(rec).map(([name, value]) => ({ name, value }));
  return {
    servers: targets.map((t) =>
      t.type === "stdio"
        ? { type: "stdio", name: t.name, command: t.command, args: t.args, env: toPairs(t.env) }
        : { type: "http", name: t.name, url: t.url, headers: toPairs(t.headers) },
    ),
    names: targets.map((t) => t.name),
  };
}
