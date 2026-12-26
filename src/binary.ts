import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AUTH_METHODS } from "./rpc.js";
import { scrubSecrets as scrubSecretsImpl } from "./security.mjs";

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
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    if (!isWin) fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Searches PATH directories for the first existing executable matching one of `candidates`. */
function findExecutableInPath(candidates: readonly string[], env: NodeJS.ProcessEnv = process.env, isWin = process.platform === "win32"): string | undefined {
  for (const dirEntry of (env.PATH ?? env.Path ?? "").split(path.delimiter)) {
    const dir = dirEntry.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    for (const name of candidates) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate, isWin)) return candidate;
    }
  }
  return undefined;
}

export async function isExecutableFileAsync(filePath: string, isWin = process.platform === "win32"): Promise<boolean> {
  try {
    if (!(await fs.promises.stat(filePath)).isFile()) return false;
    if (!isWin) await fs.promises.access(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findExecutableInPathAsync(candidates: readonly string[], env: NodeJS.ProcessEnv = process.env, isWin = process.platform === "win32"): Promise<string | undefined> {
  const paths: string[] = [];
  for (const dirEntry of (env.PATH ?? env.Path ?? "").split(path.delimiter)) {
    const dir = dirEntry.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    for (const name of candidates) paths.push(path.join(dir, name));
  }
  if (paths.length === 0) return undefined;
  const matches = await Promise.all(paths.map((candidate) => isExecutableFileAsync(candidate, isWin)));
  const index = matches.indexOf(true);
  return index !== -1 ? paths[index] : undefined;
}

const MAX_BINARY_CACHE_ENTRIES = 16;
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
  if (!agyBinaryCache.has(key) && agyBinaryCache.size >= MAX_BINARY_CACHE_ENTRIES) {
    const oldest = agyBinaryCache.keys().next().value;
    if (oldest !== undefined) agyBinaryCache.delete(oldest);
  }
  agyBinaryCache.set(key, { path: resolvedPath, checkedAt: Date.now() });
}

function cacheMissingAgyBinary(key: string): void {
  if (!agyBinaryNegativeCache.has(key) && agyBinaryNegativeCache.size >= MAX_BINARY_CACHE_ENTRIES) {
    const oldest = agyBinaryNegativeCache.keys().next().value;
    if (oldest !== undefined) agyBinaryNegativeCache.delete(oldest);
  }
  agyBinaryNegativeCache.set(key, Date.now());
}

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

function searchWindowsPathForAgy(env: NodeJS.ProcessEnv) {
  const exts = windowsAgyExtensions(env);
  const dirs = windowsPathDirs(env);
  let other: string | undefined, extensionless: string | undefined, shim: string | undefined;
  if (exts.includes(".exe")) {
    for (const dir of dirs) {
      const candidate = path.join(dir, "agy.exe");
      if (isExecutableFile(candidate, true)) return { exe: candidate, other, extensionless, shim };
    }
  }
  for (const dir of dirs) {
    for (const ext of exts) {
      if (ext === ".exe") continue;
      const candidate = path.join(dir, `agy${ext}`);
      if (!isExecutableFile(candidate, true)) continue;
      if (ext === ".cmd" || ext === ".bat" || ext === ".ps1") shim ??= candidate;
      else other ??= candidate;
    }
    const bare = path.join(dir, "agy");
    if (!extensionless && isExecutableFile(bare, true)) extensionless = bare;
  }
  return { exe: undefined, other, extensionless, shim };
}

async function searchWindowsPathForAgyAsync(env: NodeJS.ProcessEnv) {
  const exts = windowsAgyExtensions(env);
  const dirs = windowsPathDirs(env);
  if (exts.includes(".exe")) {
    const exePaths = dirs.map((dir) => path.join(dir, "agy.exe"));
    if (exePaths.length > 0) {
      const matches = await Promise.all(exePaths.map((candidate) => isExecutableFileAsync(candidate, true)));
      const index = matches.indexOf(true);
      if (index !== -1) return { exe: exePaths[index], other: undefined, extensionless: undefined, shim: undefined };
    }
  }
  const nonExeExts = exts.filter((ext) => ext !== ".exe");
  const entries: Array<{ readonly candidate: string; readonly ext?: string }> = [];
  for (const dir of dirs) {
    for (const ext of nonExeExts) entries.push({ candidate: path.join(dir, `agy${ext}`), ext });
    entries.push({ candidate: path.join(dir, "agy") });
  }
  if (entries.length === 0) return { exe: undefined, other: undefined, extensionless: undefined, shim: undefined };
  const matches = await Promise.all(entries.map((entry) => isExecutableFileAsync(entry.candidate, true)));
  let other: string | undefined, extensionless: string | undefined, shim: string | undefined;
  for (let i = 0; i < entries.length; i++) {
    if (!matches[i]) continue;
    const { candidate, ext } = entries[i];
    if (ext === undefined) { extensionless ??= candidate; continue; }
    if (ext === ".cmd" || ext === ".bat" || ext === ".ps1") shim ??= candidate;
    else other ??= candidate;
  }
  return { exe: undefined, other, extensionless, shim };
}

/** Resolves the `agy` binary without throwing for AGY_BIN or Windows shim problems, for status display. */
export function resolveAgyBinaryDiagnostic(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): AgyBinaryDiagnostic {
  try {
    const isWin = platform === "win32";
    const cacheKey = binaryCacheKey(env, platform);
    const cached = agyBinaryCache.get(cacheKey);
    if (cached !== undefined) {
      if (Date.now() - cached.checkedAt < AGY_BINARY_CACHE_TTL_MS) return { path: cached.path, error: null };
      if (isExecutableFile(cached.path, isWin)) {
        cached.checkedAt = Date.now();
        return { path: cached.path, error: null };
      }
      agyBinaryCache.delete(cacheKey);
    }
    const negativeCheckedAt = agyBinaryNegativeCache.get(cacheKey);
    if (negativeCheckedAt !== undefined) {
      if (Date.now() - negativeCheckedAt < AGY_BINARY_NEGATIVE_CACHE_TTL_MS) return { path: null, error: null };
      agyBinaryNegativeCache.delete(cacheKey);
    }

    const rawOverride = typeof env.AGY_BIN === "string" ? env.AGY_BIN.trim() : "";
    if (rawOverride) {
      const override = rawOverride.length >= 2 && (rawOverride[0] === '"' || rawOverride[0] === "'") && rawOverride[0] === rawOverride[rawOverride.length - 1]
        ? rawOverride.slice(1, -1)
        : rawOverride;
      if (override && isExecutableFile(override, isWin)) {
        cacheResolvedAgyBinary(cacheKey, override);
        return { path: override, error: null };
      }
      return { path: null, error: `AGY_BIN is not an executable file: ${override}. Set AGY_BIN to the agy program path or remove it.` };
    }

    let shimPath: string | undefined;
    if (isWin) {
      const found = searchWindowsPathForAgy(env);
      const native = found.exe ?? found.other ?? found.extensionless;
      if (native) {
        cacheResolvedAgyBinary(cacheKey, native);
        return { path: native, error: null };
      }
      shimPath = found.shim;
    } else {
      const inPath = findExecutableInPath(["agy"], env, isWin);
      if (inPath) {
        cacheResolvedAgyBinary(cacheKey, inPath);
        return { path: inPath, error: null };
      }
    }

    const home = env.HOME || env.USERPROFILE || os.homedir();
    const homebrewPrefix = typeof env.HOMEBREW_PREFIX === "string" ? env.HOMEBREW_PREFIX.trim() : "";
    const fallbacks = isWin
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
    const fallback = fallbacks.find((c) => isExecutableFile(c, isWin));
    if (fallback) {
      cacheResolvedAgyBinary(cacheKey, fallback);
      return { path: fallback, error: null };
    }
    if (shimPath) return { path: null, error: `Found an agy shim at ${shimPath}, but Antigravity requires the native agy.exe file. Add agy.exe to PATH or set AGY_BIN to it.` };
    cacheMissingAgyBinary(cacheKey);
    return { path: null, error: null };
  } catch (err) {
    return { path: null, error: err instanceof Error ? err.message : String(err) };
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
  const cached = agyBinaryCache.get(cacheKey);
  if (cached !== undefined && Date.now() - cached.checkedAt < AGY_BINARY_CACHE_TTL_MS) {
    return Promise.resolve({ path: cached.path, error: null });
  }
  const negativeCheckedAt = agyBinaryNegativeCache.get(cacheKey);
  if (negativeCheckedAt !== undefined && Date.now() - negativeCheckedAt < AGY_BINARY_NEGATIVE_CACHE_TTL_MS) {
    return Promise.resolve({ path: null, error: null });
  }
  const inFlight = agyBinaryInFlight.get(cacheKey);
  if (inFlight) return inFlight;

  const generation = agyBinaryCacheGeneration;
  const isCurrent = () => generation === agyBinaryCacheGeneration;
  const promise = (async (): Promise<AgyBinaryDiagnostic> => {
    try {
      const isWin = platform === "win32";
      const stale = agyBinaryCache.get(cacheKey);
      if (stale !== undefined) {
        if (Date.now() - stale.checkedAt < AGY_BINARY_CACHE_TTL_MS) return { path: stale.path, error: null };
        if (await isExecutableFileAsync(stale.path, isWin)) {
          if (isCurrent()) stale.checkedAt = Date.now();
          return { path: stale.path, error: null };
        }
        if (isCurrent()) agyBinaryCache.delete(cacheKey);
      }
      const negative = agyBinaryNegativeCache.get(cacheKey);
      if (negative !== undefined) {
        if (Date.now() - negative < AGY_BINARY_NEGATIVE_CACHE_TTL_MS) return { path: null, error: null };
        if (isCurrent()) agyBinaryNegativeCache.delete(cacheKey);
      }

      const rawOverride = typeof env.AGY_BIN === "string" ? env.AGY_BIN.trim() : "";
      if (rawOverride) {
        const override = rawOverride.length >= 2 && (rawOverride[0] === '"' || rawOverride[0] === "'") && rawOverride[0] === rawOverride[rawOverride.length - 1]
          ? rawOverride.slice(1, -1)
          : rawOverride;
        if (override && (await isExecutableFileAsync(override, isWin))) {
          if (isCurrent()) cacheResolvedAgyBinary(cacheKey, override);
          return { path: override, error: null };
        }
        return { path: null, error: `AGY_BIN is not an executable file: ${override}. Set AGY_BIN to the agy program path or remove it.` };
      }

      let shimPath: string | undefined;
      if (isWin) {
        const found = await searchWindowsPathForAgyAsync(env);
        const native = found.exe ?? found.other ?? found.extensionless;
        if (native) {
          if (isCurrent()) cacheResolvedAgyBinary(cacheKey, native);
          return { path: native, error: null };
        }
        shimPath = found.shim;
      } else {
        const inPath = await findExecutableInPathAsync(["agy"], env, isWin);
        if (inPath) {
          if (isCurrent()) cacheResolvedAgyBinary(cacheKey, inPath);
          return { path: inPath, error: null };
        }
      }

      const home = env.HOME || env.USERPROFILE || os.homedir();
      const homebrewPrefix = typeof env.HOMEBREW_PREFIX === "string" ? env.HOMEBREW_PREFIX.trim() : "";
      const fallbacks = isWin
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
      if (fallbacks.length > 0) {
        const matches = await Promise.all(fallbacks.map((candidate) => isExecutableFileAsync(candidate, isWin)));
        const index = matches.indexOf(true);
        if (index !== -1) {
          const candidate = fallbacks[index];
          if (isCurrent()) cacheResolvedAgyBinary(cacheKey, candidate);
          return { path: candidate, error: null };
        }
      }
      if (shimPath) return { path: null, error: `Found an agy shim at ${shimPath}, but Antigravity requires the native agy.exe file. Add agy.exe to PATH or set AGY_BIN to it.` };
      if (isCurrent()) cacheMissingAgyBinary(cacheKey);
      return { path: null, error: null };
    } catch (err) {
      return { path: null, error: err instanceof Error ? err.message : String(err) };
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
export const isKnownAcpAuthMethod = (value: string): boolean => KNOWN_AUTH_METHODS.has(value);

/** Resolves the ACP auth method with its source, warning when a configured value is unknown. */
export function resolveAuthMethodDetailed(
  configuredMethod?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { readonly method?: string; readonly source: "connection" | "option" | "environment" | "cached-login"; readonly warning?: string } {
  let warning: string | undefined;
  const configured = typeof configuredMethod === "string" ? configuredMethod.trim() : "";
  if (configured) {
    if (KNOWN_AUTH_METHODS.has(configured)) return { method: configured, source: "option" };
    warning = `Unknown authMethod "${configured}" ignored; using cached agy login.`;
  }
  const envVal = (findEnvValue(env, "ANTIGRAVITY_ACP_AUTH_METHOD", platform === "win32") ?? "").trim();
  if (envVal) {
    if (KNOWN_AUTH_METHODS.has(envVal)) return { method: envVal, source: "environment", ...(warning ? { warning } : {}) };
    warning ??= `Unknown authMethod "${envVal}" ignored; using cached agy login.`;
  }
  return { source: "cached-login", ...(warning ? { warning } : {}) };
}

export const resolveExplicitAcpAuthMethod = (env: NodeJS.ProcessEnv = process.env, configuredMethod?: string, platform: NodeJS.Platform = process.platform) =>
  resolveAuthMethodDetailed(configuredMethod, env, platform).method;

export const hasEnvGeminiApiKey = (env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean =>
  Boolean(findEnvValue(env, "GEMINI_API_KEY", platform === "win32")?.trim());

/** Builds child env for spawning `agy`, scrubbing colliding API-key vars unless `gemini-api-key` auth is selected. */
export function buildAgySpawnEnv(
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  configuredMethod?: string,
  apiKey?: string,
): Record<string, string | undefined> {
  const isWin = platform === "win32", env: Record<string, string | undefined> = { ...source };
  const method = resolveExplicitAcpAuthMethod(source, configuredMethod, platform);
  const doomed = new Set(["OPENCODE_AGY_QUOTA_BRIDGE_TOKEN"]);
  if (method !== "gemini-api-key") {
    doomed.add("GEMINI_API_KEY");
    doomed.add("GOOGLE_API_KEY");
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
  return /five\s*hour|5\s*h(?:our)?/i.test(s) ? "5h" : /week/i.test(s) ? "Weekly" : s;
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
  const trimmed = rawOutput.trim();
  if (!trimmed) return [];
  const buckets: AgyQuotaBucket[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const [group = "", win = "", pctText = "", resetTime, ...rest] = line.split("\t");
    if (resetTime === undefined && rest.length === 0 && line.split("\t").length < 3) continue;
    const parsed = Number.parseFloat(pctText);
    if (!Number.isFinite(parsed)) continue;
    const resetTimeIso = parseResetTimeIso(resetTime);
    buckets.push({
      group: group.trim(),
      window: stripRemainingSuffix(win.trim()),
      percentRemaining: Math.round(Math.max(0, Math.min(100, parsed))),
      ...(resetTimeIso ? { resetTimeIso } : {}),
    });
  }
  return buckets;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;

function parseAgyUsageJson(rawJson: string): ParsedAgyUsage | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(rawJson); } catch { return undefined; }
  const parsedRecord = asRecord(parsed);
  const command = asRecord(parsedRecord?.command);
  const data = asRecord(command?.data);
  const groups = data?.groups;
  if (Array.isArray(groups) && groups.length > 0) {
    const buckets: AgyQuotaBucket[] = [], textRows: AgyQuotaTextRow[] = [], info: AgyQuotaInfoSection[] = [];
    for (const gRaw of groups) {
      const g = asRecord(gRaw);
      const groupNameRaw = g?.name;
      const groupName = typeof groupNameRaw === "string" ? groupNameRaw.trim() : String(groupNameRaw ?? "");
      const groupBucketsRaw = g?.buckets;
      const groupBuckets: readonly unknown[] = Array.isArray(groupBucketsRaw) ? groupBucketsRaw : [];
      for (const bRaw of groupBuckets) {
        const b = asRecord(bRaw);
        const bucketName = b?.name;
        const bucketWindow = b?.window;
        const win = typeof bucketName === "string" && bucketName.trim() ? stripRemainingSuffix(bucketName.trim()) : String(bucketWindow ?? "").trim();
        const resetTime = b?.reset_time;
        const resetTimeIso = typeof resetTime === "string" ? parseResetTimeIso(resetTime) : undefined;
        const remainingFraction = b?.remaining_fraction;
        if (typeof remainingFraction === "number" && Number.isFinite(remainingFraction)) {
          buckets.push({ group: groupName, window: win, percentRemaining: Math.round(Math.max(0, Math.min(1, remainingFraction)) * 100), ...(resetTimeIso ? { resetTimeIso } : {}) });
        } else {
          const remainingAmount = b?.remaining_amount;
          if (typeof remainingAmount === "number" && Number.isFinite(remainingAmount)) {
            textRows.push({ group: groupName, window: win, remaining: `${remainingAmount} remaining`, ...(resetTimeIso ? { resetTimeIso } : {}) });
          } else {
            textRows.push({ group: groupName, window: win, remaining: "Unavailable", ...(resetTimeIso ? { resetTimeIso } : {}) });
          }
        }
      }
      const descriptionRaw = g?.description;
      const description = typeof descriptionRaw === "string" ? descriptionRaw.trim() : "";
      if (groupBuckets.length === 0 && description) info.push({ title: groupName, body: description });
    }
    if (buckets.length > 0 || textRows.length > 0 || info.length > 0) return { buckets, textRows, info };
  }
  const responseRaw = parsedRecord?.response;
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

function runAgyUsage(binary: string, args: readonly string[], cwd: string | undefined, env: Record<string, string | undefined>, timeoutMs: number, apiKey?: string, signal?: AbortSignal): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (signal?.aborted) { reject(abortError(signal)); return; }
    const maxBuffer = 1024 * 1024, secrets = apiKey ? [apiKey] : undefined;
    const child = spawn(binary, [...args], { cwd: cwd?.trim() ? cwd : os.tmpdir(), env, stdio: ["ignore", "pipe", "pipe"], shell: false, windowsHide: true, detached: process.platform !== "win32" });
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let outBytes = 0, errBytes = 0, settled = false, aborting = false;
    const stderrTail = () => scrubSecrets(Buffer.concat(stderr).toString("utf8").trim().slice(-600), secrets);
    const onAbort = () => abortWith(abortError(signal!));
    const done = (err?: Error, text?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (err) reject(err); else resolve(text ?? "");
    };
    const abortWith = (err: Error) => { if (!settled && !aborting) { aborting = true; clearTimeout(timer); void terminateProcessTree(child, 0).finally(() => done(err)); } };
    const timer = setTimeout(() => abortWith(new Error(`agy ${args.join(" ")} timed out after ${timeoutMs}ms${stderrTail() ? `\n${stderrTail()}` : ""}`)), timeoutMs);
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
      done(new Error(scrubSecrets(stderrTail() ? `${detail}\n${stderrTail()}` : detail, secrets)));
    });
  });
}

const DEFAULT_QUOTA_CACHE_TTL_MS = 60_000, DEFAULT_FAILURE_TTL_MS = 5_000, DEFAULT_LAST_SEEN_MAX_AGE_MS = 10 * 60_000;
const agyQuotaCache = new Map<string, { expiresAtMs: number; snapshot: AgyQuotaSnapshot }>();
const agyQuotaLastSeen = new Map<string, { fetchedAtMs: number; snapshot: AgyQuotaSnapshot }>();
interface AgyQuotaInFlightEntry {
  readonly promise: Promise<AgyQuotaSnapshot>;
  readonly controller: AbortController;
  waiters: number;
}
const agyQuotaInFlight = new Map<string, AgyQuotaInFlightEntry>();
const agyQuotaFailureCache = new Map<string, { readonly expiresAtMs: number; readonly message: string }>();

export function clearAgyQuotaCache(): void { agyQuotaCache.clear(); agyQuotaLastSeen.clear(); agyQuotaFailureCache.clear(); }

export function shouldFallbackToPlainAgyUsage(error: unknown): boolean {
  if (error instanceof AgyNotFoundError) return false;
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /\bunknown (?:flag|option|argument)\b|\bunrecognized (?:flag|option|argument)\b|\bflag provided but not defined\b|\binvalid (?:flag|option)\b|--json\b[^\n]{0,40}\b(?:not (?:supported|recognized)|unsupported|unknown)\b/i.test(message);
}

const quotaKeyFp = (apiKey?: string, fp?: string) =>
  typeof fp === "string" && fp.trim() ? fp.trim() : typeof apiKey === "string" && apiKey.trim() ? createHash("sha256").update(apiKey.trim()).digest("hex").slice(0, 16) : "";

export function getLastSeenAgyQuota(options?: {
  readonly authMethod?: string; readonly apiKey?: string; readonly apiKeyFingerprint?: string; readonly maxAgeMs?: number; readonly nowMs?: number;
}) {
  let binary: string;
  try { binary = resolveAgyBinary(process.env); } catch { return undefined; }
  const key = `${binary}\0${options?.authMethod ?? ""}\0${quotaKeyFp(options?.apiKey, options?.apiKeyFingerprint)}`;
  const entry = agyQuotaLastSeen.get(key);
  if (!entry) return undefined;
  const ageMs = Math.max(0, (options?.nowMs ?? Date.now()) - entry.fetchedAtMs);
  if (ageMs > (options?.maxAgeMs ?? DEFAULT_LAST_SEEN_MAX_AGE_MS)) { agyQuotaLastSeen.delete(key); return undefined; }
  return { snapshot: entry.snapshot, fetchedAtMs: entry.fetchedAtMs, ageMs };
}

/** Fetches `agy usage` as a structured snapshot, with a short-lived in-process cache and request coalescing. */
export async function fetchAgyQuotaStructured(options?: {
  readonly authMethod?: string; readonly apiKey?: string; readonly cwd?: string; readonly timeoutMs?: number;
  readonly agyVersion?: string; readonly cacheTtlMs?: number; readonly failureCacheTtlMs?: number;
  readonly forceRefresh?: boolean; readonly staleWhileRevalidateMs?: number; readonly canBackgroundRefresh?: () => boolean;
  readonly usageRunner?: (args: readonly string[]) => Promise<string>; readonly nowMs?: () => number;
  readonly signal?: AbortSignal;
}): Promise<AgyQuotaSnapshot> {
  const callerSignal = options?.signal;
  if (callerSignal?.aborted) throw abortError(callerSignal);
  const binary = await resolveAgyBinaryAsync(process.env), authMethod = options?.authMethod;
  const timeoutMs = options?.timeoutMs ?? 60_000, cacheTtlMs = options?.cacheTtlMs ?? DEFAULT_QUOTA_CACHE_TTL_MS, failureTtlMs = options?.failureCacheTtlMs ?? DEFAULT_FAILURE_TTL_MS, nowMs = options?.nowMs ?? Date.now;
  const forceRefresh = options?.forceRefresh === true;
  const staleWhileRevalidateMs = Math.max(0, options?.staleWhileRevalidateMs ?? 0);
  const tryJson = !options?.agyVersion || isVersionAtLeast(options.agyVersion, MIN_AGY_JSON_QUOTA_VERSION);
  const fp = quotaKeyFp(options?.apiKey), lastSeenKey = `${binary}\0${authMethod ?? ""}\0${fp}`, cacheKey = `${binary}\0${authMethod ?? ""}\0${tryJson ? "json" : "tsv"}\0${fp}`;

  const awaitInFlight = (entry: AgyQuotaInFlightEntry, signal?: AbortSignal): Promise<AgyQuotaSnapshot> => {
    entry.waiters += 1;
    let released = false;
    const release = () => { if (!released) { released = true; entry.waiters -= 1; } };
    if (!signal) return entry.promise.finally(release);
    return new Promise<AgyQuotaSnapshot>((resolve, reject) => {
      const onAbort = () => {
        release();
        if (entry.waiters === 0) entry.controller.abort(signal.reason);
        reject(abortError(signal));
      };
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener("abort", onAbort, { once: true });
      entry.promise.then(
        (value) => { signal.removeEventListener("abort", onAbort); release(); resolve(value); },
        (err) => { signal.removeEventListener("abort", onAbort); release(); reject(err); },
      );
    });
  };

  const startInFlightFetch = (): AgyQuotaInFlightEntry => {
    const env = buildAgySpawnEnv(process.env, process.platform, authMethod, options?.apiKey);
    const controller = new AbortController();
    const runUsage = options?.usageRunner ?? ((args: readonly string[]) => runAgyUsage(binary, args, options?.cwd, env, timeoutMs, options?.apiKey, controller.signal));
    const entry: AgyQuotaInFlightEntry = {
      controller,
      waiters: 0,
      promise: (async (): Promise<AgyQuotaSnapshot> => {
        try {
          let buckets: AgyQuotaBucket[], text: string | undefined, parsedJson: ParsedAgyUsage | undefined;
          if (tryJson) {
            try {
              const out = await runUsage(["usage", "--json"]);
              parsedJson = parseAgyUsageJson(out);
              if (parsedJson) buckets = [...parsedJson.buckets];
              else buckets = parseAgyUsageTsv(out);
            } catch (err) { if (!shouldFallbackToPlainAgyUsage(err)) throw err; buckets = parseAgyUsageTsv(await runUsage(["usage"])); }
          } else buckets = parseAgyUsageTsv(await runUsage(["usage"]));
          const now = nowMs();
          if (parsedJson) text = formatParsedAgyUsage(parsedJson, now);
          const snapshot: AgyQuotaSnapshot = { buckets, ...(text !== undefined ? { text } : {}), fetchedAtMs: now };
          agyQuotaLastSeen.set(lastSeenKey, { fetchedAtMs: now, snapshot });
          agyQuotaFailureCache.delete(cacheKey);
          if (cacheTtlMs > 0) agyQuotaCache.set(cacheKey, { expiresAtMs: now + cacheTtlMs, snapshot });
          return snapshot;
        } catch (err) {
          if (!controller.signal.aborted && !isAbortError(err) && !(err instanceof AgyNotFoundError) && failureTtlMs > 0) agyQuotaFailureCache.set(cacheKey, { expiresAtMs: nowMs() + failureTtlMs, message: err instanceof Error ? err.message : String(err) });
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
  const failed = !forceRefresh ? agyQuotaFailureCache.get(cacheKey) : undefined;
  if (failed) { if (failed.expiresAtMs > nowMs()) throw new Error(failed.message); agyQuotaFailureCache.delete(cacheKey); }
  if (!forceRefresh && cacheTtlMs > 0 && staleWhileRevalidateMs > 0) {
    const lastSeen = agyQuotaLastSeen.get(lastSeenKey);
    if (lastSeen && Math.max(0, nowMs() - lastSeen.fetchedAtMs) <= cacheTtlMs + staleWhileRevalidateMs) {
      if (!agyQuotaInFlight.has(cacheKey) && options?.canBackgroundRefresh?.() !== false) {
        void startInFlightFetch().promise.catch(() => {});
      }
      return lastSeen.snapshot;
    }
  }
  const inFlight = agyQuotaInFlight.get(cacheKey);
  if (inFlight) return awaitInFlight(inFlight, callerSignal);

  return awaitInFlight(startInFlightFetch(), callerSignal);
}
