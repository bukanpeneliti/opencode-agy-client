import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isExecutableFile, isExecutableFileAsync, isVersionAtLeast, parseSemver } from "./binary.js";
import { isSensitiveExternalPath } from "./security.mjs";

export const CODE_MODE_SERVER_NAME = "code";
export const CODE_MODE_TOOL_NAME = "execute";
export const CODE_MODE_CANCEL_TOOL_NAME = "cancel";
export const CODE_MODE_TIMEOUT_MS = 120_000;
export const CODE_MODE_MAX_FOREGROUND_TIMEOUT_MS = 170_000;
export const CODE_MODE_BACKGROUND_TIMEOUT_MS = 900_000;
export const CODE_MODE_MAX_OUTPUT_BYTES = 512 * 1024;
export const CODE_MODE_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const CODE_MODE_PLUGIN_TOOL_TARGET = "opencode-plugin-tools";
export const RESERVED_MCP_NAMES: ReadonlySet<string> = new Set([CODE_MODE_SERVER_NAME, "opencode", "opencode-code-mode", "opencode-skill", "opencode-subagent", "opencode-delegate", "opencode-worktree", CODE_MODE_PLUGIN_TOOL_TARGET]);
const CODE_MODE_BUILTIN_NAMES: ReadonlySet<string> = new Set(["search", "read", "glob", "grep", "webfetch", "fetch", "builtin"]);

export function getRootMcpNamespace(name: string): string {
  const trimmed = name.trim();
  const dot = trimmed.indexOf(".");
  return dot > 0 ? trimmed.slice(0, dot) : trimmed;
}

export const normalizeMcpNamespace = (serverName: string): string => serverName.replace(/[^a-zA-Z0-9_-]+/g, "_");

const RESERVED_OR_BUILTIN_MCP_NAMES: ReadonlySet<string> = new Set([...RESERVED_MCP_NAMES, ...CODE_MODE_BUILTIN_NAMES]);
const lowerNameVariants = (lower: string): string[] => {
  const root = getRootMcpNamespace(lower);
  return [lower, root, lower.replace(/_/g, "-"), root.replace(/_/g, "-")];
};
function matchesReservedMcpName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return !lower || lowerNameVariants(lower).some((candidate) => RESERVED_MCP_NAMES.has(candidate));
}
function isReservedOrBuiltinMcpName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return !lower || lowerNameVariants(lower).some((candidate) => RESERVED_OR_BUILTIN_MCP_NAMES.has(candidate));
}
/** Returns true when `name` or any dotted or flattened variant matches a reserved or built-in MCP name. */
export function isReservedOrBuiltinMcpNameVariant(name: string): boolean {
  return isReservedOrBuiltinMcpName(name);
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
  /** Restrict Code Mode to `mcpAllow` even when that list is empty. A non-empty `mcpAllow` implies it. */
  readonly mcpAllowlistOnly?: boolean;
}

export interface NormalizedCodeModeOptions {
  readonly enabled: boolean;
  readonly mcpAllow: readonly string[];
  readonly mcpDeny: readonly string[];
  readonly mcpAllowlistOnly: boolean;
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

function runtimeProbeResultFromVersion(binaryPath: string, stdout: string, ok: boolean, failureDetail?: string): CodeModeRuntimeProbeResult {
  const runtime = runtimeKindFromPath(binaryPath);
  const label = runtime === "bun" ? "Bun" : "Node.js";
  const rawVersion = stdout.trim();
  const parsed = parseSemver(rawVersion);
  if (!ok || !parsed) {
    const detail = ok ? "unrecognized version output" : (failureDetail ?? "spawn error");
    return { runtime, ok: false, error: `Could not verify ${label} version at ${binaryPath} (${detail}).` };
  }
  const version = parsed.join(".");
  const min = runtime === "bun" ? MIN_CODE_MODE_BUN_VERSION : MIN_CODE_MODE_NODE_VERSION;
  if (!isVersionAtLeast(rawVersion, min)) return { runtime, version, ok: false, error: `${label} v${version} at ${binaryPath} is below the required version (Node.js 24+ or Bun 1.4+).` };
  return { runtime, version, ok: true };
}

const runtimeProbeCacheKey = (binaryPath: string, stat: fs.Stats): string => `${binaryPath}\0${stat.mtimeMs}\0${stat.size}`;

function lookupRuntimeProbe(binaryPath: string, stat: fs.Stats | undefined): { readonly key?: string; readonly cached?: CodeModeRuntimeProbeResult } {
  if (!stat) return {};
  const key = runtimeProbeCacheKey(binaryPath, stat);
  return { key, cached: codeModeRuntimeCache.get(key) };
}

function finishRuntimeProbe(binaryPath: string, cacheKey: string | undefined, stdout: unknown, ok: boolean, failureDetail?: string): CodeModeRuntimeProbeResult {
  const result = runtimeProbeResultFromVersion(binaryPath, typeof stdout === "string" ? stdout : "", ok, failureDetail);
  if (cacheKey && (result.ok || result.version)) codeModeRuntimeCache.set(cacheKey, result);
  return result;
}

const statOrUndefinedSync = (p: string): fs.Stats | undefined => { try { return fs.statSync(p); } catch { return undefined; } };
const statOrUndefinedAsync = async (p: string): Promise<fs.Stats | undefined> => { try { return await fs.promises.stat(p); } catch { return undefined; } };

const RUNTIME_VERSION_OPTIONS = { encoding: "utf8" as const, timeout: 3_000, windowsHide: true, shell: false };

/** Probes a Node.js or Bun executable for Code Mode minimum version compatibility. */
function probeCodeModeRuntime(binaryPath: string): CodeModeRuntimeProbeResult {
  const { key, cached } = lookupRuntimeProbe(binaryPath, statOrUndefinedSync(binaryPath)); if (cached) return cached;
  const res = spawnSync(binaryPath, ["--version"], RUNTIME_VERSION_OPTIONS);
  const ok = !res.error && res.status === 0;
  const failureDetail = res.error ? "spawn error" : res.status !== 0 ? (typeof res.status === "number" ? `exit code ${res.status}` : "spawn error") : undefined;
  return finishRuntimeProbe(binaryPath, key, res.stdout, ok, failureDetail);
}

/** Asynchronously probes a Node.js or Bun executable for Code Mode minimum version compatibility. */
async function probeCodeModeRuntimeAsync(binaryPath: string): Promise<CodeModeRuntimeProbeResult> {
  const { key, cached } = lookupRuntimeProbe(binaryPath, await statOrUndefinedAsync(binaryPath)); if (cached) return cached;
  const outcome = await new Promise<{ readonly stdout: unknown; readonly ok: boolean; readonly failureDetail?: string }>((resolve) =>
    execFile(binaryPath, ["--version"], { ...RUNTIME_VERSION_OPTIONS, maxBuffer: 64 * 1024 }, (error, stdout) =>
      resolve({
        stdout,
        ok: !error,
        failureDetail: !error ? undefined : typeof error.code === "number" ? `exit code ${error.code}` : "spawn error",
      }),
    ),
  );
  return finishRuntimeProbe(binaryPath, key, outcome.stdout, outcome.ok, outcome.failureDetail);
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

function getLiveDiagnosticEntry(probeFn: object, key: string): { readonly cache: Map<string, CachedCodeModeRuntimeDiagnostic>; readonly entry: CachedCodeModeRuntimeDiagnostic } | undefined {
  const cache = diagnosticCacheByProbe.get(probeFn), entry = cache?.get(key);
  if (!cache || !entry) return undefined;
  if (Date.now() >= entry.expiresAt) { cache.delete(key); return undefined; }
  return { cache, entry };
}

function validateDiagnosticStat(cache: Map<string, CachedCodeModeRuntimeDiagnostic>, key: string, entry: CachedCodeModeRuntimeDiagnostic, stat: fs.Stats | undefined): CodeModeRuntimeDiagnostic | undefined {
  if (!stat || stat.mtimeMs !== entry.mtimeMs || stat.size !== entry.size) { cache.delete(key); return undefined; }
  return { ...entry.diagnostic };
}

function finishRuntimeDiagnostic(probeFn: object, key: string, diagnostic: CodeModeRuntimeDiagnostic, stat?: fs.Stats): CodeModeRuntimeDiagnostic {
  rememberRuntimeDiagnostic(probeFn, key, diagnostic, stat?.mtimeMs, stat?.size); return diagnostic;
}

function rememberRuntimeDiagnostic(probeFn: object, key: string, diagnostic: CodeModeRuntimeDiagnostic, mtimeMs?: number, size?: number): void {
  let cache = diagnosticCacheByProbe.get(probeFn);
  if (!cache) { cache = new Map(); diagnosticCacheByProbe.set(probeFn, cache); }
  cache.set(key, { diagnostic: { ...diagnostic }, expiresAt: Date.now() + CODE_MODE_RUNTIME_DIAGNOSTIC_TTL_MS, ...(mtimeMs !== undefined ? { mtimeMs } : {}), ...(size !== undefined ? { size } : {}) });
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

  const names = isWin ? ["node.exe", "bun.exe"] : ["node", "bun"];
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
  if (/^(?:node|bun)(?:\.exe)?$/.test(execName)) addCandidate(process.execPath);

  return candidates;
}

const versionField = (version: string | undefined): { readonly version?: string } => (version ? { version } : {});

function overrideRuntimeDiagnostic(override: string, probe: CodeModeRuntimeProbeResult): CodeModeRuntimeDiagnostic {
  const resolved = path.resolve(override);
  if (!probe.ok) return { path: null, runtime: probe.runtime, ...versionField(probe.version), error: `OPENCODE_AGY_CLIENT_NODE_BIN (${resolved}) is incompatible: ${probe.error} Install Node.js 24+ or Bun 1.4+, update OPENCODE_AGY_CLIENT_NODE_BIN, or turn off Code Mode in Antigravity Settings.` };
  return { path: resolved, runtime: probe.runtime, ...versionField(probe.version) };
}

function firstFailureDiagnostic(firstFailure: CodeModeRuntimeProbeResult): CodeModeRuntimeDiagnostic {
  return { path: null, runtime: firstFailure.runtime, ...versionField(firstFailure.version), error: `${firstFailure.error} Install Node.js 24+ or Bun 1.4+, set OPENCODE_AGY_CLIENT_NODE_BIN, or turn off Code Mode in Antigravity Settings.` };
}

const NO_RUNTIME_DIAGNOSTIC: CodeModeRuntimeDiagnostic = {
  path: null,
  error: "No Node.js 24+ or Bun 1.4+ executable was found. Install Node.js 24+ or Bun 1.4+, set OPENCODE_AGY_CLIENT_NODE_BIN, or turn off Code Mode in Antigravity Settings.",
};

function overrideUnusableReason(stat: fs.Stats | undefined): string {
  if (!stat) return "path not found";
  if (stat.isDirectory()) return "path is a directory";
  return "file is not executable";
}

const missingOverrideDiagnostic = (resolved: string, reason: string): CodeModeRuntimeDiagnostic => ({
  path: null,
  error: `OPENCODE_AGY_CLIENT_NODE_BIN (${resolved}) is not an executable Node.js or Bun file (${reason}). Install Node.js 24+ or Bun 1.4+, update OPENCODE_AGY_CLIENT_NODE_BIN, or turn off Code Mode in Antigravity Settings.`,
});

const foundRuntimeDiagnostic = (candidate: string, probe: CodeModeRuntimeProbeResult): CodeModeRuntimeDiagnostic => ({ path: candidate, runtime: probe.runtime, ...versionField(probe.version) });

/** Resolves a compatible Node.js 24+ or Bun 1.4+ executable with diagnostic details. */
function* runtimeDiagnosticSteps(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  isWin: boolean,
  isExecutable: (path: string, isWin: boolean) => boolean | Promise<boolean>,
  probe: (path: string) => CodeModeRuntimeProbeResult | Promise<CodeModeRuntimeProbeResult>,
  statPath: (path: string) => fs.Stats | undefined | Promise<fs.Stats | undefined>,
): Generator<boolean | CodeModeRuntimeProbeResult | fs.Stats | undefined | Promise<boolean | CodeModeRuntimeProbeResult | fs.Stats | undefined>, CodeModeRuntimeDiagnostic, boolean | CodeModeRuntimeProbeResult | fs.Stats | undefined> {
  const override = env.OPENCODE_AGY_CLIENT_NODE_BIN?.trim();
  if (override) {
    const abs = path.resolve(override);
    if (yield isExecutable(abs, isWin)) return overrideRuntimeDiagnostic(override, (yield probe(abs)) as CodeModeRuntimeProbeResult);
    return missingOverrideDiagnostic(abs, overrideUnusableReason((yield statPath(abs)) as fs.Stats | undefined));
  }
  let firstFailure: CodeModeRuntimeProbeResult | undefined;
  for (const candidate of collectRuntimeCandidatePaths(env, platform)) {
    if (!(yield isExecutable(candidate, isWin))) continue;
    const probeResult = (yield probe(candidate)) as CodeModeRuntimeProbeResult;
    if (probeResult.ok) return foundRuntimeDiagnostic(candidate, probeResult);
    firstFailure ??= probeResult;
  }
  return firstFailure ? firstFailureDiagnostic(firstFailure) : { ...NO_RUNTIME_DIAGNOSTIC };
}
const runRuntimeDiagnosticSteps = (steps: ReturnType<typeof runtimeDiagnosticSteps>): CodeModeRuntimeDiagnostic => { let step = steps.next(); while (!step.done) step = steps.next(step.value as boolean | CodeModeRuntimeProbeResult | fs.Stats | undefined); return step.value; };
const runRuntimeDiagnosticStepsAsync = async (steps: ReturnType<typeof runtimeDiagnosticSteps>): Promise<CodeModeRuntimeDiagnostic> => { let step = steps.next(); while (!step.done) step = steps.next((await step.value) as boolean | CodeModeRuntimeProbeResult | fs.Stats | undefined); return step.value; };

function liveDiagnosticCacheHit(live: { readonly cache: Map<string, CachedCodeModeRuntimeDiagnostic>; readonly entry: CachedCodeModeRuntimeDiagnostic } | undefined, cacheKey: string, stat: fs.Stats | undefined): CodeModeRuntimeDiagnostic | undefined {
  if (!live) return undefined;
  return live.entry.diagnostic.path ? validateDiagnosticStat(live.cache, cacheKey, live.entry, stat) : { ...live.entry.diagnostic };
}

export function resolveCodeModeRuntimeDiagnostic(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, probeFn: (binaryPath: string) => CodeModeRuntimeProbeResult = probeCodeModeRuntime): CodeModeRuntimeDiagnostic {
  const cacheKey = runtimeDiagnosticCacheKey(env, platform), live = getLiveDiagnosticEntry(probeFn, cacheKey);
  const cached = liveDiagnosticCacheHit(live, cacheKey, live && live.entry.diagnostic.path ? statOrUndefinedSync(live.entry.diagnostic.path) : undefined);
  if (cached !== undefined) return cached;
  const diagnostic = runRuntimeDiagnosticSteps(runtimeDiagnosticSteps(env, platform, platform === "win32", isExecutableFile, probeFn, statOrUndefinedSync));
  return finishRuntimeDiagnostic(probeFn, cacheKey, diagnostic, diagnostic.path ? statOrUndefinedSync(diagnostic.path) : undefined);
}

/** Asynchronously resolves a compatible Node.js 24+ or Bun 1.4+ executable with diagnostic details. */
export async function resolveCodeModeRuntimeDiagnosticAsync(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, probeFn: (binaryPath: string) => Promise<CodeModeRuntimeProbeResult> = probeCodeModeRuntimeAsync): Promise<CodeModeRuntimeDiagnostic> {
  const cacheKey = runtimeDiagnosticCacheKey(env, platform), live = getLiveDiagnosticEntry(probeFn, cacheKey);
  const cached = liveDiagnosticCacheHit(live, cacheKey, live && live.entry.diagnostic.path ? await statOrUndefinedAsync(live.entry.diagnostic.path) : undefined);
  if (cached !== undefined) return cached;
  const diagnostic = await runRuntimeDiagnosticStepsAsync(runtimeDiagnosticSteps(env, platform, platform === "win32", isExecutableFileAsync, probeFn, statOrUndefinedAsync));
  return finishRuntimeDiagnostic(probeFn, cacheKey, diagnostic, diagnostic.path ? await statOrUndefinedAsync(diagnostic.path) : undefined);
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

function filterNonEmptyStrings(values: unknown): string[] {
  return Array.isArray(values) ? [...new Set(values.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean))] : [];
}

export function normalizeCodeModeOptions(options?: CodeModeOptions): NormalizedCodeModeOptions {
  const mcpAllow = filterNonEmptyStrings(options?.mcpAllow);
  return { enabled: options?.enabled !== false, mcpAllow, mcpDeny: filterNonEmptyStrings(options?.mcpDeny), mcpAllowlistOnly: options?.mcpAllowlistOnly === true || mcpAllow.length > 0 };
}

function recordFromConfigMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, String(v)]));
}

export function parseClampedTimeoutMs(raw: unknown, maxMs: number = CODE_MODE_TIMEOUT_MS): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.min(maxMs, Math.max(1_000, Math.floor(raw))) : undefined;
}

const errnoSuffix = (error: unknown): string => {
  const code = error && typeof error === "object" && "code" in error ? (error as NodeJS.ErrnoException).code : undefined;
  return typeof code === "string" && code ? ` (${code})` : "";
};

export function resolveValidatedProxiedMcpCwd(rawCwd: string, baseDir?: string): string {
  const trimmed = typeof rawCwd === "string" ? rawCwd.trim() : "";
  if (!trimmed) return os.tmpdir();
  if (trimmed.includes("\0")) throw new Error("Refusing MCP server working directory containing null bytes");
  if (!path.isAbsolute(trimmed) && !baseDir) throw new Error(`MCP server working directory must be an absolute path: ${trimmed}`);
  const candidate = baseDir && !path.isAbsolute(trimmed) ? path.resolve(baseDir, trimmed) : path.resolve(trimmed);
  if (isSensitiveExternalPath(candidate)) throw new Error(`Refusing sensitive MCP server working directory: ${trimmed}`);
  let realPath: string;
  try { realPath = fs.realpathSync(candidate); } catch (error) { throw new Error(`MCP server working directory does not exist or is inaccessible: ${trimmed}${errnoSuffix(error)}`); }
  let stat: fs.Stats;
  try { stat = fs.statSync(realPath); } catch (error) { throw new Error(`MCP server working directory is inaccessible: ${trimmed}${errnoSuffix(error)}`); }
  if (!stat.isDirectory()) throw new Error(`MCP server working directory is not a directory: ${trimmed}`);
  if (isSensitiveExternalPath(realPath)) throw new Error(`Refusing sensitive MCP server working directory: ${trimmed}`);
  return realPath;
}

function parseEligibleRemoteUrl(rawUrl: unknown): string | undefined {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return undefined;
  const trimmed = rawUrl.trim();
  try {
    const protocol = new URL(trimmed).protocol;
    if (protocol !== "https:" && protocol !== "http:") return undefined;
  } catch { return undefined; }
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

export function getSafeRootMcpNamespace(rawNs: unknown): string | undefined {
  if (typeof rawNs !== "string") return undefined;
  const ns = rawNs.trim();
  if (!ns || !isSafeMcpIdentifier(ns) || isReservedOrBuiltinMcpName(ns)) return undefined;
  const rootNs = getRootMcpNamespace(ns);
  return rootNs && isSafeMcpIdentifier(rootNs) ? rootNs : undefined;
}

function collectEligibleMcpEntries<T extends boolean>(
  entries: ReadonlyArray<readonly [string, any]>,
  allowSet: ReadonlySet<string>,
  denySet: ReadonlySet<string>,
  options: { readonly remoteCodeMode: T; readonly respectCodeModeFlag: boolean; readonly allowAll?: boolean },
): Array<T extends true ? CodeModeProxiedMcpTarget : CodeModeStdioMcpTarget | EligibleHttpMcpEntry> {
  const targets: Array<CodeModeProxiedMcpTarget | EligibleHttpMcpEntry> = [];
  for (const [name, config] of entries) {
    if (typeof name !== "string" || !name || !isSafeMcpIdentifier(name) || matchesReservedMcpName(name) || denySet.has(name) || (!options.allowAll && !allowSet.has(name))) continue;
    if (!config || typeof config !== "object" || config.disabled === true || (options.respectCodeModeFlag && config.codemode === false)) continue;

    if (config.type === "local") {
      if (!Array.isArray(config.command) || config.command.length === 0 || !config.command.every((a: unknown) => typeof a === "string" && a.length > 0)) continue;
      const base: CodeModeStdioMcpTarget = { type: "stdio", name, command: config.command[0], args: config.command.slice(1), env: recordFromConfigMap(config.environment) };
      if (!options.respectCodeModeFlag) { targets.push(base); continue; }
      const cwd = typeof config.cwd === "string" && config.cwd.trim() ? config.cwd.trim() : undefined;
      const protocol = typeof config.protocol === "string" && CODE_MODE_LOCAL_MCP_PROTOCOLS.has(config.protocol) ? config.protocol as CodeModeLocalMcpProtocol : undefined;
      const startupTimeoutMs = parseClampedTimeoutMs(config.timeout?.startup);
      const catalogTimeoutMs = parseClampedTimeoutMs(config.timeout?.catalog);
      const executionTimeoutMs = parseClampedTimeoutMs(config.timeout?.execution, CODE_MODE_BACKGROUND_TIMEOUT_MS);
      targets.push({ ...base, ...(cwd !== undefined ? { cwd } : {}), ...(protocol !== undefined ? { protocol } : {}), ...(startupTimeoutMs !== undefined ? { startupTimeoutMs } : {}), ...(catalogTimeoutMs !== undefined ? { catalogTimeoutMs } : {}), ...(executionTimeoutMs !== undefined ? { executionTimeoutMs } : {}) });
    } else if (config.type === "remote") {
      const url = parseEligibleRemoteUrl(config.url);
      if (!url) continue;
      if (options.remoteCodeMode === true) {
        const executionTimeoutMs = parseClampedTimeoutMs(config.timeout?.execution, CODE_MODE_BACKGROUND_TIMEOUT_MS);
        targets.push({ type: "remote", name, url, oauth: Boolean(config.oauth), ...(executionTimeoutMs !== undefined ? { executionTimeoutMs } : {}) });
      } else {
        if (config.oauth || (typeof config.identity === "string" && config.identity.trim().length > 0)) continue;
        targets.push({ type: "http", name, url, headers: recordFromConfigMap(config.headers) });
      }
    }
  }
  return targets.sort((a, b) => a.name.localeCompare(b.name)) as Array<T extends true ? CodeModeProxiedMcpTarget : CodeModeStdioMcpTarget | EligibleHttpMcpEntry>;
}

export function resolveCodeModeMcpTargets(
  entries: ReadonlyArray<readonly [string, any]>,
  options?: CodeModeOptions,
  registeredNamespaces?: readonly string[],
): CodeModeProxiedMcpTarget[] {
  const norm = normalizeCodeModeOptions(options);
  if (!norm.enabled) return [];
  const allowAll = !norm.mcpAllowlistOnly, allowSet = new Set(norm.mcpAllow), denySet = new Set(norm.mcpDeny);
  const staticTargets = collectEligibleMcpEntries(entries, allowSet, denySet, { remoteCodeMode: true, respectCodeModeFlag: true, allowAll }).filter((t) => !isReservedOrBuiltinMcpName(t.name));

  const configuredNames = new Set<string>();
  const addConfiguredName = (name: string) => { configuredNames.add(name); configuredNames.add(name.toLowerCase()); };
  for (const [rawName] of entries) {
    if (typeof rawName !== "string") continue;
    const trimmed = rawName.trim();
    if (!trimmed) continue;
    addConfiguredName(trimmed);
    addConfiguredName(normalizeMcpNamespace(trimmed));
  }

  const seen = new Set(staticTargets.map((t) => t.name));
  const combined: CodeModeProxiedMcpTarget[] = [...staticTargets];
  const hasPluginToolTarget = (registeredNamespaces ?? []).some((rawNs) => typeof rawNs === "string" && rawNs.trim() === CODE_MODE_PLUGIN_TOOL_TARGET);
  if (hasPluginToolTarget && (allowAll || allowSet.has(CODE_MODE_PLUGIN_TOOL_TARGET)) && !denySet.has(CODE_MODE_PLUGIN_TOOL_TARGET)) { seen.add(CODE_MODE_PLUGIN_TOOL_TARGET); combined.push({ type: "registered", name: CODE_MODE_PLUGIN_TOOL_TARGET }); }
  for (const rawNs of registeredNamespaces ?? []) {
    if (typeof rawNs !== "string") continue;
    const ns = rawNs.trim(), rootNs = getSafeRootMcpNamespace(rawNs);
    if (!rootNs) continue;
    if (denySet.has(rootNs) || denySet.has(ns)) continue;
    if (!allowAll && !allowSet.has(rootNs) && !allowSet.has(ns)) continue;
    const rootNorm = normalizeMcpNamespace(rootNs), nsNorm = normalizeMcpNamespace(ns);
    if ([rootNs, rootNorm, ns, nsNorm].some((name) => configuredNames.has(name.toLowerCase()))) continue;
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
