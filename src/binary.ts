import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AUTH_METHODS } from "./rpc.js";
import { scrubSecrets as scrubSecretsImpl } from "./security.mjs";
import { setBoundedMapEntry } from "./mcp-http.js";

export class AgyNotFoundError extends Error {
  constructor(binary: string) {
    super(`Antigravity CLI ("${binary}") was not found. Install it, sign in with "agy", and add "agy" to PATH, set AGY_BIN, or run "opencode service set env AGY_BIN <path>".`);
    this.name = "AgyNotFoundError";
  }
}

export interface AgyBinaryDiagnostic { readonly path: string | null; readonly error: string | null; }
export interface AgyQuotaBucket { readonly group: string; readonly window: string; readonly percentRemaining: number; readonly resetTimeIso?: string; }
interface AgyQuotaTextRow { readonly group: string; readonly window: string; readonly remaining: string; readonly resetTimeIso?: string; }
interface AgyQuotaInfoSection { readonly title: string; readonly body: string; }
interface ParsedAgyUsage { readonly buckets: readonly AgyQuotaBucket[]; readonly textRows: readonly AgyQuotaTextRow[]; readonly info: readonly AgyQuotaInfoSection[]; readonly responseText?: string; }
export interface AgyQuotaSnapshot { readonly buckets: readonly AgyQuotaBucket[]; readonly text?: string; readonly fetchedAtMs?: number; }

const findEnvValue = (env: NodeJS.ProcessEnv, key: string, win = false): string | undefined => {
  if (!win) return env[key];
  const lower = key.toLowerCase();
  for (const k in env) {
    if (Object.hasOwn(env, k) && k.toLowerCase() === lower) return env[k];
  }
  return undefined;
};

/** Checks whether a file path points to an executable regular file. */
export function isExecutableFile(filePath: string, isWin = process.platform === "win32"): boolean {
  try { if (!fs.statSync(filePath).isFile()) return false; if (!isWin) fs.accessSync(filePath, fs.constants.X_OK); return true; } catch { return false; }
}

export async function isExecutableFileAsync(filePath: string, isWin = process.platform === "win32"): Promise<boolean> {
  try { if (!(await fs.promises.stat(filePath)).isFile()) return false; if (!isWin) await fs.promises.access(filePath, fs.constants.X_OK); return true; } catch { return false; }
}

const MAX_BINARY_CACHE_ENTRIES = 16;
const MAX_QUOTA_CACHE_ENTRIES = 16;
const AGY_BINARY_CACHE_TTL_MS = 30_000;
const AGY_BINARY_NEGATIVE_CACHE_TTL_MS = 5_000;
const agyBinaryCache = new Map<string, { readonly path: string; checkedAt: number }>();
const agyBinaryNegativeCache = new Map<string, number>();
const agyBinaryInFlight = new Map<string, Promise<AgyBinaryDiagnostic>>();
let agyBinaryCacheGeneration = 0;

/** Drops cached `agy` resolutions pointing at `binaryPath`, after a spawn ENOENT for that path. */
function invalidateAgyBinaryCacheForPath(binaryPath: string): void {
  for (const [key, entry] of agyBinaryCache) if (entry.path === binaryPath) agyBinaryCache.delete(key);
}

const binaryCacheKey = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string => {
  const isWin = platform === "win32";
  const pathext = isWin ? (findEnvValue(env, "PATHEXT", true) ?? "") : "";
  const home = env.HOME ?? env.USERPROFILE ?? "";
  const extra = isWin ? (env.LOCALAPPDATA ?? "") : (env.HOMEBREW_PREFIX ?? "");
  return `${env.AGY_BIN ?? ""}\0${env.PATH ?? env.Path ?? ""}\0${pathext}\0${home}\0${extra}\0${platform}`;
};

/** Clears the positive and negative `agy` binary resolution caches. */
export function clearAgyBinaryCache(): void {
  agyBinaryCache.clear();
  agyBinaryNegativeCache.clear();
  agyBinaryInFlight.clear();
  agyBinaryCacheGeneration += 1;
}

function cacheResolvedAgyBinary(key: string, resolvedPath: string): void {
  agyBinaryNegativeCache.delete(key);
  setBoundedMapEntry(agyBinaryCache, key, { path: resolvedPath, checkedAt: Date.now() }, MAX_BINARY_CACHE_ENTRIES);
}

function cacheMissingAgyBinary(key: string): void {
  setBoundedMapEntry(agyBinaryNegativeCache, key, Date.now(), MAX_BINARY_CACHE_ENTRIES);
}

function parseAgyBinOverride(env: NodeJS.ProcessEnv): string | undefined {
  const rawOverride = typeof env.AGY_BIN === "string" ? env.AGY_BIN.trim() : "";
  if (!rawOverride) return undefined;
  return rawOverride.length >= 2 && (rawOverride[0] === '"' || rawOverride[0] === "'") && rawOverride[0] === rawOverride[rawOverride.length - 1]
    ? rawOverride.slice(1, -1)
    : rawOverride;
}

function fallbackAgyCandidates(env: NodeJS.ProcessEnv, isWin: boolean): string[] {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const homebrewPrefix = typeof env.HOMEBREW_PREFIX === "string" ? env.HOMEBREW_PREFIX.trim() : "";
  return isWin
    ? [
        ...(env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, "agy", "bin", "agy.exe"), path.join(env.LOCALAPPDATA, "Programs", "Antigravity", "bin", "agy.exe")] : []),
        ...(home ? [path.join(home, ".local", "bin", "agy.exe")] : []),
      ]
    : [...new Set([
        ...(home ? [path.join(home, ".local", "bin", "agy"), path.join(home, "bin", "agy")] : []),
        ...(homebrewPrefix ? [path.join(homebrewPrefix, "bin", "agy")] : []),
        "/opt/homebrew/bin/agy",
        "/usr/local/bin/agy",
        "/home/linuxbrew/.linuxbrew/bin/agy",
        "/usr/bin/agy",
      ])];
}

function checkFreshBinaryCache(cacheKey: string): AgyBinaryDiagnostic | undefined {
  const cached = agyBinaryCache.get(cacheKey);
  if (cached !== undefined && Date.now() - cached.checkedAt < AGY_BINARY_CACHE_TTL_MS) return { path: cached.path, error: null };
  const negativeCheckedAt = agyBinaryNegativeCache.get(cacheKey);
  if (negativeCheckedAt !== undefined && Date.now() - negativeCheckedAt < AGY_BINARY_NEGATIVE_CACHE_TTL_MS) return { path: null, error: null };
  return undefined;
}

const invalidOverrideDiagnostic = (override: string): AgyBinaryDiagnostic => ({
  path: null,
  error: `AGY_BIN is not an executable file: ${override}. Set AGY_BIN to the agy program path or remove it.`,
});
const shimDiagnostic = (shimPath: string): AgyBinaryDiagnostic => ({
  path: null,
  error: `Found an agy shim at ${shimPath}, but Antigravity requires the native agy.exe file. Add agy.exe to PATH or set AGY_BIN to it.`,
});
const binaryErrorDiagnostic = (err: unknown): AgyBinaryDiagnostic => ({ path: null, error: err instanceof Error ? err.message : String(err) });

function windowsPathDirs(env: NodeJS.ProcessEnv): string[] {
  const dirs: string[] = [];
  const seenDirs = new Set<string>();
  for (const dirEntry of (env.PATH ?? env.Path ?? "").split(path.delimiter)) {
    const dir = dirEntry.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    const normalized = path.normalize(dir);
    const dedupKey = (normalized.replace(/[\\/]+$/, "") || normalized).toLowerCase();
    if (seenDirs.has(dedupKey)) continue;
    seenDirs.add(dedupKey);
    dirs.push(dir);
  }
  return dirs;
}

function windowsAgyExtensions(env: NodeJS.ProcessEnv): string[] {
  const rawExt = findEnvValue(env, "PATHEXT", true);
  const parts = (typeof rawExt === "string" && rawExt.trim() ? rawExt : ".EXE;.CMD;.BAT;.COM").split(";").map((p) => p.trim().toLowerCase()).filter(Boolean).map((p) => (p.startsWith(".") ? p : `.${p}`));
  return [...new Set([...parts, ".ps1"])];
}

/** Ordered PATH candidate tiers so native executables short-circuit before shims and PATHEXT fan-out. */
function agyPathSearchPlan(env: NodeJS.ProcessEnv, isWin: boolean): { readonly nativeTiers: string[][]; readonly shimTier: string[] } {
  if (!isWin) return { nativeTiers: [(env.PATH ?? env.Path ?? "").split(path.delimiter).map((e) => e.trim().replace(/^"(.*)"$/, "$1")).filter(Boolean).map((d) => path.join(d, "agy"))], shimTier: [] };
  const exts = windowsAgyExtensions(env), isShimExt = (ext: string) => ext === ".cmd" || ext === ".bat" || ext === ".ps1";
  const otherExts = exts.filter((ext) => ext !== ".exe" && !isShimExt(ext)), shimExts = exts.filter(isShimExt), dirs = windowsPathDirs(env);
  const expand = (names: readonly string[]) => dirs.flatMap((dir) => names.map((name) => path.join(dir, name)));
  return {
    nativeTiers: [
      ...(exts.includes(".exe") ? [expand(["agy.exe"])] : []),
      ...(otherExts.length > 0 ? [expand(otherExts.map((ext) => `agy${ext}`))] : []),
      expand(["agy"]),
    ].filter((tier) => tier.length > 0),
    shimTier: expand(shimExts.map((ext) => `agy${ext}`)),
  };
}

function findFirstExecutableSync(candidates: readonly string[], isWin: boolean): string | undefined {
  for (const candidate of candidates) if (isExecutableFile(candidate, isWin)) return candidate;
  return undefined;
}

async function findFirstExecutableAsync(candidates: readonly string[], isWin: boolean): Promise<string | undefined> {
  if (candidates.length === 0) return undefined;
  const matches = await Promise.all(candidates.map((candidate) => isExecutableFileAsync(candidate, isWin)));
  return candidates[matches.indexOf(true)];
}

const resolvedBinaryDiagnostic = (resolvedPath: string, cacheKey: string, canCache: () => boolean = () => true): AgyBinaryDiagnostic => {
  if (canCache()) cacheResolvedAgyBinary(cacheKey, resolvedPath);
  return { path: resolvedPath, error: null };
};

type AgyBinaryLookupPlan = { readonly kind: "override"; readonly value: string } | { readonly kind: "tiers"; readonly tiers: readonly { readonly candidates: readonly string[]; readonly shim?: boolean }[] };
function buildAgyBinaryLookupPlan(env: NodeJS.ProcessEnv, isWin: boolean): AgyBinaryLookupPlan {
  const override = parseAgyBinOverride(env);
  if (override !== undefined) return { kind: "override", value: override };
  const plan = agyPathSearchPlan(env, isWin);
  return { kind: "tiers", tiers: [...plan.nativeTiers.map((candidates) => ({ candidates })), { candidates: fallbackAgyCandidates(env, isWin) }, { candidates: plan.shimTier, shim: true }] };
}

function resolveAgyBinaryWithChecks(lookup: AgyBinaryLookupPlan, cacheKey: string, canCache: () => boolean, executable: (filePath: string) => boolean, firstExecutable: (candidates: readonly string[]) => string | undefined): AgyBinaryDiagnostic;
function resolveAgyBinaryWithChecks(lookup: AgyBinaryLookupPlan, cacheKey: string, canCache: () => boolean, executable: (filePath: string) => Promise<boolean>, firstExecutable: (candidates: readonly string[]) => Promise<string | undefined>): Promise<AgyBinaryDiagnostic>;
function resolveAgyBinaryWithChecks(lookup: AgyBinaryLookupPlan, cacheKey: string, canCache: () => boolean, executable: (filePath: string) => boolean | Promise<boolean>, firstExecutable: (candidates: readonly string[]) => string | undefined | Promise<string | undefined>): AgyBinaryDiagnostic | Promise<AgyBinaryDiagnostic> {
  const found = (hit: string, shim?: boolean): AgyBinaryDiagnostic => shim ? shimDiagnostic(hit) : resolvedBinaryDiagnostic(hit, cacheKey, canCache);
  if (lookup.kind === "override") {
    const value = lookup.value, ok = value ? executable(value) : false;
    return ok instanceof Promise ? ok.then((valid) => valid ? resolvedBinaryDiagnostic(value, cacheKey, canCache) : invalidOverrideDiagnostic(value)) : ok ? resolvedBinaryDiagnostic(value, cacheKey, canCache) : invalidOverrideDiagnostic(value);
  }
  const scan = (index: number): AgyBinaryDiagnostic | Promise<AgyBinaryDiagnostic> => {
    if (index >= lookup.tiers.length) { if (canCache()) cacheMissingAgyBinary(cacheKey); return { path: null, error: null }; }
    const tier = lookup.tiers[index], hit = firstExecutable(tier.candidates);
    return hit instanceof Promise ? hit.then((path) => path ? found(path, tier.shim) : scan(index + 1)) : hit ? found(hit, tier.shim) : scan(index + 1);
  };
  return scan(0);
}

/** Resolves the `agy` binary without throwing for AGY_BIN or Windows shim problems, for status display. */
export function resolveAgyBinaryDiagnostic(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): AgyBinaryDiagnostic {
  try {
    const isWin = platform === "win32", cacheKey = binaryCacheKey(env, platform);
    const fresh = checkFreshBinaryCache(cacheKey);
    if (fresh) return fresh;
    const stale = agyBinaryCache.get(cacheKey);
    if (stale !== undefined) {
      if (isExecutableFile(stale.path, isWin)) { stale.checkedAt = Date.now(); return { path: stale.path, error: null }; }
      agyBinaryCache.delete(cacheKey);
    }
    agyBinaryNegativeCache.delete(cacheKey);
    return resolveAgyBinaryWithChecks(buildAgyBinaryLookupPlan(env, isWin), cacheKey, () => true, (value) => isExecutableFile(value, isWin), (candidates) => findFirstExecutableSync(candidates, isWin));
  } catch (err) {
    return binaryErrorDiagnostic(err);
  }
}

/** Resolves the Antigravity CLI binary path from AGY_BIN, PATH, or standard install locations. */
export function resolveAgyBinary(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const diagnostic = resolveAgyBinaryDiagnostic(env, platform);
  if (diagnostic.error) throw new Error(diagnostic.error);
  return diagnostic.path ?? "agy";
}

/** Resolves the `agy` binary without blocking the event loop, sharing caches with the sync resolver. */
export function resolveAgyBinaryDiagnosticAsync(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Promise<AgyBinaryDiagnostic> {
  const cacheKey = binaryCacheKey(env, platform);
  const fresh = checkFreshBinaryCache(cacheKey);
  if (fresh) return Promise.resolve(fresh);
  const inFlight = agyBinaryInFlight.get(cacheKey);
  if (inFlight) return inFlight;

  const generation = agyBinaryCacheGeneration;
  const isCurrent = () => generation === agyBinaryCacheGeneration;
  const promise = (async (): Promise<AgyBinaryDiagnostic> => {
    try {
      const isWin = platform === "win32";
      const stale = agyBinaryCache.get(cacheKey);
      if (stale !== undefined) {
        if (await isExecutableFileAsync(stale.path, isWin)) { if (isCurrent()) stale.checkedAt = Date.now(); return { path: stale.path, error: null }; }
        if (isCurrent()) agyBinaryCache.delete(cacheKey);
      }
      if (isCurrent()) agyBinaryNegativeCache.delete(cacheKey);
      return await resolveAgyBinaryWithChecks(buildAgyBinaryLookupPlan(env, isWin), cacheKey, isCurrent, (value) => isExecutableFileAsync(value, isWin), (candidates) => findFirstExecutableAsync(candidates, isWin));
    } catch (err) {
      return binaryErrorDiagnostic(err);
    }
  })();
  agyBinaryInFlight.set(cacheKey, promise);
  const cleanup = () => { if (agyBinaryInFlight.get(cacheKey) === promise) agyBinaryInFlight.delete(cacheKey); };
  void promise.then(cleanup, cleanup);
  return promise;
}

/** Resolves the Antigravity CLI binary path without blocking the event loop. */
export async function resolveAgyBinaryAsync(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Promise<string> {
  const diagnostic = await resolveAgyBinaryDiagnosticAsync(env, platform);
  if (diagnostic.error) throw new Error(diagnostic.error);
  return diagnostic.path ?? "agy";
}

/** Redacts common credential shapes and known secret values before surfacing child output. */
export const scrubSecrets = (text: string, secrets?: Iterable<string>): string => scrubSecretsImpl(text, secrets);

const KNOWN_AUTH_METHODS = new Set<string>(AUTH_METHODS.filter((method) => method !== ""));
export const normalizeAcpAuthMethod = (value: string): string => { const trimmed = value.trim(); return trimmed === "oauth-business" ? "oauth-personal" : trimmed; };
export const isKnownAcpAuthMethod = (value: string): boolean => KNOWN_AUTH_METHODS.has(value);

/** Resolves the ACP auth method with its source, warning when a configured value is unknown. */
export function resolveAuthMethodDetailed(
  configuredMethod?: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform,
): { readonly method?: string; readonly source: "connection" | "option" | "environment" | "cached-login"; readonly warning?: string } {
  let warning: string | undefined;
  const configuredRaw = typeof configuredMethod === "string" ? configuredMethod.trim() : "", configured = normalizeAcpAuthMethod(configuredRaw);
  if (configured) {
    if (KNOWN_AUTH_METHODS.has(configured)) return { method: configured, source: "option" };
    warning = `Unknown sign-in method "${configuredRaw}". Using saved Antigravity login.`;
  }
  const envRaw = (findEnvValue(env, "ANTIGRAVITY_ACP_AUTH_METHOD", platform === "win32") ?? "").trim(), envVal = normalizeAcpAuthMethod(envRaw);
  if (envVal) {
    if (KNOWN_AUTH_METHODS.has(envVal)) return { method: envVal, source: "environment", ...(warning ? { warning } : {}) };
    warning ??= `Unknown sign-in method "${envRaw}". Using saved Antigravity login.`;
  }
  return { source: "cached-login", ...(warning ? { warning } : {}) };
}

export const resolveExplicitAcpAuthMethod = (env: NodeJS.ProcessEnv = process.env, configuredMethod?: string, platform: NodeJS.Platform = process.platform) =>
  resolveAuthMethodDetailed(configuredMethod, env, platform).method;

export const hasEnvGeminiApiKey = (env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean =>
  Boolean(findEnvValue(env, "GEMINI_API_KEY", platform === "win32")?.trim());

/** Builds child env for spawning `agy`, scrubbing colliding API-key vars unless `gemini-api-key` auth is selected. */
export function buildAgySpawnEnv(source: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, configuredMethod?: string, apiKey?: string, overrides?: NodeJS.ProcessEnv): Record<string, string | undefined> {
  const isWin = platform === "win32", env: Record<string, string | undefined> = overrides ? { ...source, ...overrides } : { ...source };
  const method = resolveExplicitAcpAuthMethod(env, configuredMethod, platform), doomed = new Set(["OPENCODE_AGY_QUOTA_BRIDGE_TOKEN"]);
  if (method !== "gemini-api-key") {
    doomed.add("GEMINI_API_KEY"); doomed.add("GOOGLE_API_KEY");
    if (method !== "agent-platform") doomed.add("GOOGLE_APPLICATION_CREDENTIALS");
  }
  const norm = (k: string) => (isWin ? k.toUpperCase() : k);
  for (const key of Object.keys(env)) if (doomed.has(norm(key))) delete env[key];
  if (method === "gemini-api-key" && typeof apiKey === "string" && apiKey.trim()) {
    for (const key of Object.keys(env)) if (norm(key) === "GEMINI_API_KEY") delete env[key];
    env.GEMINI_API_KEY = apiKey.trim();
  }
  return env;
}

/** Terminates a child process gracefully, escalating to tree kill or SIGKILL after `graceMs`. */
export function terminateProcessTree(proc: ChildProcess, graceMs = 1500): Promise<void> {
  const isWin = process.platform === "win32";
  if (proc.exitCode !== null || proc.signalCode !== null) {
    if (!isWin && proc.pid !== undefined) { try { process.kill(-proc.pid, "SIGKILL"); } catch {} }
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false, graceTimer: ReturnType<typeof setTimeout> | undefined, killTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(graceTimer);
      clearTimeout(killTimer);
      proc.removeListener("exit", finish);
      proc.removeListener("close", finish);
      resolve();
    };
    const forceKill = () => {
      if (settled) return;
      killTimer = setTimeout(finish, isWin ? 2_000 : 500);
      killTimer.unref?.();
      if (isWin && proc.pid !== undefined) {
        proc.removeListener("exit", finish);
        proc.removeListener("close", finish);
        const taskkill = path.join(process.env.SystemRoot || process.env.WINDIR || "C:\\Windows", "System32", "taskkill.exe");
        execFile(taskkill, ["/PID", String(proc.pid), "/T", "/F"], { windowsHide: true }, () => finish());
        return;
      }
      try { if (!isWin && proc.pid !== undefined) process.kill(-proc.pid, "SIGKILL"); else proc.kill("SIGKILL"); } catch { try { proc.kill(); } catch {} }
      if (isWin) finish();
    };
    if (!isWin) proc.once("exit", finish);
    proc.once("close", finish);
    if (graceMs <= 0) return forceKill();
    try { if (isWin) proc.stdin?.end(); else if (proc.pid !== undefined) process.kill(-proc.pid, "SIGTERM"); else proc.kill("SIGTERM"); } catch {}
    graceTimer = setTimeout(forceKill, graceMs);
    graceTimer.unref?.();
  });
}

export const MIN_AGY_ACP_VERSION = [1, 5, 1] as const;
const MIN_AGY_JSON_QUOTA_VERSION = [1, 5, 22] as const;

export function parseSemver(raw: string | undefined): readonly [number, number, number] | undefined {
  if (typeof raw !== "string") return undefined;
  const m = /^v?(\d+)\.(\d+)\.(\d+)/i.exec(raw.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

export function isVersionAtLeast(raw: string | undefined, min: readonly [number, number, number]): boolean {
  const p = parseSemver(raw);
  return Boolean(p && (p[0] > min[0] || (p[0] === min[0] && (p[1] > min[1] || (p[1] === min[1] && p[2] >= min[2])))));
}

const stripRemainingSuffix = (value: string): string => value.replace(/\s+Remaining$/i, "");
export const shortenQuotaGroup = (group: string, fallback = ""): string =>
  /gemini/i.test(group) ? "Gemini" : /claude|gpt/i.test(group) ? "Claude/GPT" : group.trim() || fallback;
export const normalizeQuotaWindow = (window: string): string => {
  const s = stripRemainingSuffix(window.trim()).trim();
  return /\bfive\s*hour\b|\b5\s*h(?:our)?\b/i.test(s) ? "5h" : /week/i.test(s) ? "Weekly" : s;
};

const parseResetTimeIso = (raw: string | undefined): string | undefined => {
  const ts = raw ? Date.parse(raw.trim()) : Number.NaN;
  return Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString() : undefined;
};

function formatQuotaReset(resetTime: string | undefined, pctStr: string, nowMs: number): string {
  const ts = resetTime ? Date.parse(resetTime.trim()) : Number.NaN;
  if (!Number.isFinite(ts) || ts <= 0) return pctStr.trim() === "100%" ? "Full" : "-";
  const utc = `${new Date(ts).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  if (ts <= nowMs) return `now (${utc})`;
  const minsTotal = Math.ceil((ts - nowMs) / 60_000), days = Math.floor(minsTotal / 1440), hours = Math.floor((minsTotal % 1440) / 60), mins = minsTotal % 60;
  return `${days > 0 ? `in ${days}d ${hours}h` : hours > 0 ? `in ${hours}h ${mins}m` : `in ${mins}m`} (${utc})`;
}

function parseAgyUsageTsv(rawOutput: string): AgyQuotaBucket[] {
  const buckets: AgyQuotaBucket[] = [];
  for (const line of rawOutput.trim().split(/\r?\n/)) {
    const [group = "", win = "", pctText = "", resetTime] = line.split("\t");
    const parsed = Number.parseFloat(pctText);
    if (!Number.isFinite(parsed)) continue;
    const resetTimeIso = parseResetTimeIso(resetTime);
    buckets.push({ group: group.trim(), window: stripRemainingSuffix(win.trim()), percentRemaining: Math.round(Math.max(0, Math.min(100, parsed))), ...(resetTimeIso ? { resetTimeIso } : {}) });
  }
  return buckets;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;

function parseAgyUsageJson(rawJson: string): ParsedAgyUsage | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(rawJson); } catch { return undefined; }
  const root = asRecord(parsed), data = asRecord(asRecord(root?.command)?.data);
  const groups = data?.groups;
  if (Array.isArray(groups) && groups.length > 0) {
    const buckets: AgyQuotaBucket[] = [], textRows: AgyQuotaTextRow[] = [], info: AgyQuotaInfoSection[] = [];
    for (const g of groups.map(asRecord)) {
      const groupName = typeof g?.name === "string" ? g.name.trim() : String(g?.name ?? "");
      const groupBuckets: readonly unknown[] = Array.isArray(g?.buckets) ? g.buckets : [];
      for (const b of groupBuckets.map(asRecord)) {
        const win = typeof b?.name === "string" && b.name.trim() ? stripRemainingSuffix(b.name.trim()) : String(b?.window ?? "").trim();
        const resetTimeIso = typeof b?.reset_time === "string" ? parseResetTimeIso(b.reset_time) : undefined;
        const remainingFraction = b?.remaining_fraction;
        if (typeof remainingFraction === "number" && Number.isFinite(remainingFraction)) {
          buckets.push({ group: groupName, window: win, percentRemaining: Math.round(Math.max(0, Math.min(1, remainingFraction)) * 100), ...(resetTimeIso ? { resetTimeIso } : {}) });
        } else {
          const remainingAmount = b?.remaining_amount;
          const remaining = typeof remainingAmount === "number" && Number.isFinite(remainingAmount) ? `${remainingAmount} remaining` : "Unavailable";
          textRows.push({ group: groupName, window: win, remaining, ...(resetTimeIso ? { resetTimeIso } : {}) });
        }
      }
      const description = typeof g?.description === "string" ? g.description.trim() : "";
      if (groupBuckets.length === 0 && description) info.push({ title: groupName, body: description });
    }
    if (buckets.length > 0 || textRows.length > 0 || info.length > 0) return { buckets, textRows, info };
  }
  const responseRaw = root?.response;
  if (typeof responseRaw === "string" && responseRaw.trim()) {
    const response = responseRaw.trim(), tsvBuckets = parseAgyUsageTsv(responseRaw);
    if (tsvBuckets.length > 0) return { buckets: tsvBuckets, textRows: [], info: [] };
    return { buckets: [], textRows: [], info: [], responseText: response };
  }
  return undefined;
}

function formatAgyQuotaTableLines(buckets: readonly AgyQuotaBucket[], nowMs: number, textRows: readonly AgyQuotaTextRow[] = []): string[] {
  const cell = (v: string) => v.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
  const row = (group: string, win: string, remaining: string, resetTimeIso: string | undefined) =>
    `| ${cell(group)} | ${cell(stripRemainingSuffix(win))} | ${cell(remaining)} | ${cell(formatQuotaReset(resetTimeIso, remaining, nowMs))} |`;
  return [
    "| Model Group | Window | Remaining | Resets |",
    "| --- | --- | --- | --- |",
    ...buckets.map((b) => row(b.group, b.window, `${b.percentRemaining}%`, b.resetTimeIso)),
    ...textRows.map((r) => row(r.group, r.window, r.remaining, r.resetTimeIso)),
  ];
}

function formatParsedAgyUsage(parsed: ParsedAgyUsage, nowMs: number): string {
  const bodyParts: string[] = [];
  if (parsed.buckets.length > 0 || parsed.textRows.length > 0) {
    bodyParts.push(formatAgyQuotaTableLines(parsed.buckets, nowMs, parsed.textRows).join("\n"));
  }
  for (const section of parsed.info) bodyParts.push(section.title ? `### ${section.title}\n${section.body}` : section.body);
  if (parsed.responseText) bodyParts.push(parsed.responseText);
  if (bodyParts.length === 0) return "No Antigravity quota data available.";
  return scrubSecrets(["## Antigravity Quota", ...bodyParts].join("\n\n"));
}

/** Formats structured quota buckets into a Markdown table. */
export function formatAgyQuotaBuckets(buckets: readonly AgyQuotaBucket[], nowMs = Date.now()): string {
  if (buckets.length === 0) return "No Antigravity quota data available.";
  return scrubSecrets(["## Antigravity Quota", "", ...formatAgyQuotaTableLines(buckets, nowMs)].join("\n"));
}

export const abortError = (signal: AbortSignal): Error =>
  signal.reason instanceof Error
    ? signal.reason
    : Object.assign(new Error(typeof signal.reason === "string" && signal.reason ? signal.reason : "Aborted"), { name: "AbortError" });
export const isAbortError = (err: unknown): boolean => Boolean(err && typeof err === "object" && (err as { readonly name?: unknown }).name === "AbortError");

function collectQuotaSecrets(apiKey: string | undefined, env: Record<string, string | undefined>): readonly string[] {
  const secrets = new Set<string>(), isWin = process.platform === "win32";
  if (typeof apiKey === "string" && apiKey.trim()) secrets.add(apiKey.trim());
  for (const [key, value] of Object.entries(env)) {
    const normalized = isWin ? key.toUpperCase() : key;
    if (normalized !== "GEMINI_API_KEY" && normalized !== "GOOGLE_API_KEY") continue;
    if (typeof value === "string" && value.trim()) secrets.add(value.trim());
  }
  return [...secrets];
}

function runAgyUsage(binary: string, args: readonly string[], cwd: string | undefined, env: Record<string, string | undefined>, timeoutMs: number, secrets?: readonly string[], signal?: AbortSignal): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (signal?.aborted) { reject(abortError(signal)); return; }
    const maxBuffer = 1024 * 1024;
    const child = spawn(binary, [...args], { cwd: cwd?.trim() ? cwd : os.tmpdir(), env, stdio: ["ignore", "pipe", "pipe"], shell: false, windowsHide: true, detached: process.platform !== "win32" });
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let outBytes = 0, errBytes = 0, settled = false, aborting = false;
    const stderrTail = () => (!errBytes ? "" : scrubSecrets(Buffer.concat(stderr).toString("utf8").trim().slice(-600), secrets));
    const onAbort = () => abortWith(abortError(signal!));
    const done = (err?: Error, text?: string) => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal?.removeEventListener("abort", onAbort);
      if (err) reject(err); else resolve(text ?? "");
    };
    const abortWith = (err: Error) => { if (!settled && !aborting) { aborting = true; clearTimeout(timer); void terminateProcessTree(child, 0).finally(() => done(err)); } };
    const timer = setTimeout(() => { const tail = stderrTail(); abortWith(new Error(`agy ${args.join(" ")} timed out after ${timeoutMs}ms${tail ? `\n${tail}` : ""}`)); }, timeoutMs);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (c: Buffer) => {
      if (settled || aborting) return;
      if ((outBytes += c.length) > maxBuffer) return abortWith(new Error(`agy ${args.join(" ")} stdout exceeded ${maxBuffer} bytes`));
      stdout.push(c);
    });
    child.stderr.on("data", (c: Buffer) => {
      if (settled || errBytes >= maxBuffer) return;
      const slice = c.length > maxBuffer - errBytes ? c.subarray(0, maxBuffer - errBytes) : c;
      errBytes += slice.length;
      stderr.push(slice);
    });
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});
    child.once("error", (err) => {
      if (aborting) return;
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") invalidateAgyBinaryCacheForPath(binary);
      done((err as NodeJS.ErrnoException)?.code === "ENOENT" ? new AgyNotFoundError(binary) : new Error(scrubSecrets(err.message, secrets)));
    });
    child.once("close", (code, signal) => {
      if (aborting) return;
      if (code === 0) return done(undefined, Buffer.concat(stdout).toString("utf8"));
      const detail = signal ? `agy ${args.join(" ")} terminated by signal ${signal}` : `agy ${args.join(" ")} exited with code ${code ?? "unknown"}`;
      const tail = stderrTail();
      done(new Error(tail ? `${detail}\n${tail}` : detail));
    });
  });
}

const DEFAULT_QUOTA_CACHE_TTL_MS = 60_000, DEFAULT_FAILURE_TTL_MS = 5_000, DEFAULT_LAST_SEEN_MAX_AGE_MS = 10 * 60_000;
const agyQuotaCache = new Map<string, { expiresAtMs: number; snapshot: AgyQuotaSnapshot }>();
const agyQuotaLastSeen = new Map<string, { fetchedAtMs: number; snapshot: AgyQuotaSnapshot }>();
interface AgyQuotaInFlightEntry { readonly promise: Promise<AgyQuotaSnapshot>; readonly controller: AbortController; waiters: number; }
const agyQuotaInFlight = new Map<string, AgyQuotaInFlightEntry>();
const agyQuotaFailureCache = new Map<string, { readonly expiresAtMs: number; readonly message: string }>();
let agyQuotaCacheGeneration = 0;

export function clearAgyQuotaCache(): void { agyQuotaCacheGeneration += 1; agyQuotaCache.clear(); agyQuotaLastSeen.clear(); agyQuotaFailureCache.clear(); agyQuotaInFlight.clear(); }

export function shouldFallbackToPlainAgyUsage(error: unknown): boolean {
  if (error instanceof AgyNotFoundError) return false;
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /\bunknown (?:flag|option|argument)\b|\bunrecognized (?:flag|option|argument)\b|\bflag provided but not defined\b|\binvalid (?:flag|option)\b|--json\b[^\n]{0,40}\b(?:not (?:supported|recognized)|unsupported|unknown)\b/i.test(message);
}

const quotaKeyFp = (apiKey?: string, fp?: string) =>
  typeof fp === "string" && fp.trim() ? fp.trim() : typeof apiKey === "string" && apiKey.trim() ? createHash("sha256").update(apiKey.trim()).digest("hex").slice(0, 16) : "";

interface LastSeenAgyQuotaOptions { readonly authMethod?: string; readonly apiKey?: string; readonly apiKeyFingerprint?: string; readonly maxAgeMs?: number; readonly nowMs?: number; readonly binary?: string; readonly env?: NodeJS.ProcessEnv; }

function lookupLastSeenAgyQuota(binary: string, options?: LastSeenAgyQuotaOptions) {
  const key = `${binary}\0${options?.authMethod ?? ""}\0${quotaKeyFp(options?.apiKey, options?.apiKeyFingerprint)}`;
  const entry = agyQuotaLastSeen.get(key);
  if (!entry) return undefined;
  const ageMs = Math.max(0, (options?.nowMs ?? Date.now()) - entry.fetchedAtMs);
  if (ageMs > (options?.maxAgeMs ?? DEFAULT_LAST_SEEN_MAX_AGE_MS)) { agyQuotaLastSeen.delete(key); return undefined; }
  return { snapshot: entry.snapshot, fetchedAtMs: entry.fetchedAtMs, ageMs };
}

export function getLastSeenAgyQuota(options?: LastSeenAgyQuotaOptions) {
  let binary = options?.binary;
  if (!binary) { try { binary = resolveAgyBinary(options?.env ?? process.env); } catch { return undefined; } }
  return lookupLastSeenAgyQuota(binary, options);
}

export async function getLastSeenAgyQuotaAsync(options?: LastSeenAgyQuotaOptions) {
  let binary = options?.binary;
  if (!binary) { try { binary = await resolveAgyBinaryAsync(options?.env ?? process.env); } catch { return undefined; } }
  return lookupLastSeenAgyQuota(binary, options);
}

/** Fetches `agy usage` as a structured snapshot, with a short-lived in-process cache and request coalescing. */
export async function fetchAgyQuotaStructured(options?: {
  readonly authMethod?: string; readonly apiKey?: string; readonly cwd?: string; readonly timeoutMs?: number; readonly agyVersion?: string; readonly cacheTtlMs?: number; readonly failureCacheTtlMs?: number;
  readonly forceRefresh?: boolean; readonly staleWhileRevalidateMs?: number; readonly canBackgroundRefresh?: () => boolean; readonly usageRunner?: (args: readonly string[]) => Promise<string>; readonly nowMs?: () => number; readonly signal?: AbortSignal;
}): Promise<AgyQuotaSnapshot> {
  const callerSignal = options?.signal;
  if (callerSignal?.aborted) throw abortError(callerSignal);
  const binary = await resolveAgyBinaryAsync(process.env), authMethod = options?.authMethod;
  if (callerSignal?.aborted) throw abortError(callerSignal);
  const timeoutMs = options?.timeoutMs ?? 60_000, cacheTtlMs = options?.cacheTtlMs ?? DEFAULT_QUOTA_CACHE_TTL_MS, failureTtlMs = options?.failureCacheTtlMs ?? DEFAULT_FAILURE_TTL_MS, nowMs = options?.nowMs ?? Date.now;
  const forceRefresh = options?.forceRefresh === true;
  const staleWhileRevalidateMs = Math.max(0, options?.staleWhileRevalidateMs ?? 0);
  const tryJson = !options?.agyVersion || isVersionAtLeast(options.agyVersion, MIN_AGY_JSON_QUOTA_VERSION);
  const fp = quotaKeyFp(options?.apiKey), lastSeenKey = `${binary}\0${authMethod ?? ""}\0${fp}`, cacheKey = `${binary}\0${authMethod ?? ""}\0${tryJson ? "json" : "tsv"}\0${fp}`;

  const awaitInFlight = (entry: AgyQuotaInFlightEntry, signal?: AbortSignal): Promise<AgyQuotaSnapshot> => {
    entry.waiters += 1; let released = false;
    const release = () => { if (!released) { released = true; entry.waiters -= 1; } };
    if (!signal) return entry.promise.finally(release);
    return new Promise<AgyQuotaSnapshot>((resolve, reject) => {
      const onAbort = () => { release(); if (entry.waiters === 0) entry.controller.abort(signal.reason); reject(abortError(signal)); };
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener("abort", onAbort, { once: true });
      entry.promise.then((value) => { signal.removeEventListener("abort", onAbort); release(); resolve(value); }, (err) => { signal.removeEventListener("abort", onAbort); release(); reject(err); });
    });
  };

  const startInFlightFetch = (): AgyQuotaInFlightEntry => {
    const generation = agyQuotaCacheGeneration;
    const env = buildAgySpawnEnv(process.env, process.platform, authMethod, options?.apiKey);
    const quotaSecrets = collectQuotaSecrets(options?.apiKey, env);
    const controller = new AbortController();
    const runUsage = options?.usageRunner ?? ((args: readonly string[]) => runAgyUsage(binary, args, options?.cwd, env, timeoutMs, quotaSecrets, controller.signal));
    const runScrubbedUsage = async (args: readonly string[]) => {
      try { return scrubSecrets(await runUsage(args), quotaSecrets); } catch (err) { if (err instanceof Error) err.message = scrubSecrets(err.message, quotaSecrets); throw err; }
    };
    const entry: AgyQuotaInFlightEntry = {
      controller,
      waiters: 0,
      promise: (async (): Promise<AgyQuotaSnapshot> => {
        try {
          let buckets: AgyQuotaBucket[], text: string | undefined, parsedJson: ParsedAgyUsage | undefined;
          if (tryJson) {
            try {
              const out = await runScrubbedUsage(["usage", "--json"]);
              parsedJson = parseAgyUsageJson(out);
              if (parsedJson) buckets = [...parsedJson.buckets];
              else buckets = parseAgyUsageTsv(out);
            } catch (err) { if (!shouldFallbackToPlainAgyUsage(err)) throw err; buckets = parseAgyUsageTsv(await runScrubbedUsage(["usage"])); }
          } else buckets = parseAgyUsageTsv(await runScrubbedUsage(["usage"]));
          const now = nowMs();
          if (parsedJson) text = formatParsedAgyUsage(parsedJson, now);
          const snapshot: AgyQuotaSnapshot = { buckets, ...(text !== undefined ? { text } : {}), fetchedAtMs: now };
          if (generation === agyQuotaCacheGeneration) {
            setBoundedMapEntry(agyQuotaLastSeen, lastSeenKey, { fetchedAtMs: now, snapshot }, MAX_QUOTA_CACHE_ENTRIES);
            agyQuotaFailureCache.delete(cacheKey);
            if (cacheTtlMs > 0) setBoundedMapEntry(agyQuotaCache, cacheKey, { expiresAtMs: now + cacheTtlMs, snapshot }, MAX_QUOTA_CACHE_ENTRIES);
          }
          return snapshot;
        } catch (err) {
          if (generation === agyQuotaCacheGeneration && !controller.signal.aborted && !isAbortError(err) && !(err instanceof AgyNotFoundError) && failureTtlMs > 0) setBoundedMapEntry(agyQuotaFailureCache, cacheKey, { expiresAtMs: nowMs() + failureTtlMs, message: err instanceof Error ? err.message : String(err) }, MAX_QUOTA_CACHE_ENTRIES);
          throw err;
        }
      })(),
    };

    agyQuotaInFlight.set(cacheKey, entry);
    const cleanup = () => { if (agyQuotaInFlight.get(cacheKey) === entry) agyQuotaInFlight.delete(cacheKey); };
    entry.promise.then(cleanup, cleanup);
    return entry;
  };

  const cached = !forceRefresh && cacheTtlMs > 0 ? agyQuotaCache.get(cacheKey) : undefined;
  if (cached) { if (cached.expiresAtMs > nowMs()) return cached.snapshot; agyQuotaCache.delete(cacheKey); }
  const failed = !forceRefresh ? agyQuotaFailureCache.get(cacheKey) : undefined, activeFailure = failed && failed.expiresAtMs > nowMs() ? failed : undefined;
  if (failed && !activeFailure) agyQuotaFailureCache.delete(cacheKey);
  if (!forceRefresh && cacheTtlMs > 0 && staleWhileRevalidateMs > 0) {
    const lastSeen = agyQuotaLastSeen.get(lastSeenKey);
    if (lastSeen && Math.max(0, nowMs() - lastSeen.fetchedAtMs) <= cacheTtlMs + staleWhileRevalidateMs) {
      if (!activeFailure && !agyQuotaInFlight.has(cacheKey) && options?.canBackgroundRefresh?.() !== false) void startInFlightFetch().promise.catch(() => {});
      return lastSeen.snapshot;
    }
  }
  if (activeFailure) throw new Error(activeFailure.message);
  const inFlight = agyQuotaInFlight.get(cacheKey);
  if (inFlight) return awaitInFlight(inFlight, callerSignal);
  return awaitInFlight(startInFlightFetch(), callerSignal);
}
