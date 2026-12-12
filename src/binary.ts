import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scrubSecrets as scrubSecretsImpl } from "./security.mjs";

export class AgyNotFoundError extends Error {
  constructor(binary: string) {
    super(
      `Antigravity CLI ("${binary}") was not found. Install Antigravity CLI, sign in with "agy", and ensure "agy" is in PATH (or set AGY_BIN).`,
    );
    this.name = "AgyNotFoundError";
  }
}

/** Checks whether a file path points to an executable regular file. */
export function isExecutableFile(filePath: string, isWin = process.platform === "win32"): boolean {
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    fs.accessSync(filePath, isWin ? fs.constants.F_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Searches PATH directories for the first existing executable matching one of `candidates`. */
export function findExecutableInPath(
  candidates: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  isWin = process.platform === "win32",
): string | undefined {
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

function stripSurroundingQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' || first === "'") && first === last) return value.slice(1, -1);
  }
  return value;
}

/** Result of diagnostic `agy` binary resolution: either a path or an actionable error. */
export interface AgyBinaryDiagnostic {
  readonly path: string | null;
  readonly error: string | null;
}

function windowsPathExtensions(env: NodeJS.ProcessEnv): string[] {
  const raw = Object.entries(env).find(([k]) => k.toLowerCase() === "pathext")?.[1];
  const source = typeof raw === "string" && raw.trim() ? raw : ".EXE;.CMD;.BAT;.COM";
  const exts = source
    .split(";")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
    .map((part) => (part.startsWith(".") ? part : `.${part}`));
  if (!exts.includes(".ps1")) exts.push(".ps1");
  return [...new Set(exts)];
}

function searchWindowsPathForAgy(env: NodeJS.ProcessEnv): {
  readonly exe?: string;
  readonly other?: string;
  readonly extensionless?: string;
  readonly shim?: string;
} {
  const exts = windowsPathExtensions(env);
  let exe: string | undefined;
  let other: string | undefined;
  let extensionless: string | undefined;
  let shim: string | undefined;
  for (const dirEntry of (env.PATH ?? env.Path ?? "").split(path.delimiter)) {
    const dir = dirEntry.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, `agy${ext}`);
      if (!isExecutableFile(candidate, true)) continue;
      if (ext === ".exe") exe ??= candidate;
      else if (ext === ".cmd" || ext === ".bat" || ext === ".ps1") shim ??= candidate;
      else other ??= candidate;
    }
    const bare = path.join(dir, "agy");
    if (!extensionless && isExecutableFile(bare, true)) extensionless = bare;
  }
  return { exe, other, extensionless, shim };
}

/** Resolves the `agy` binary without throwing for AGY_BIN or Windows shim problems, for status display. */
export function resolveAgyBinaryDiagnostic(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): AgyBinaryDiagnostic {
  try {
    const isWin = platform === "win32";
    const rawOverride = typeof env.AGY_BIN === "string" ? env.AGY_BIN.trim() : "";
    if (rawOverride) {
      const override = stripSurroundingQuotes(rawOverride);
      if (override && isExecutableFile(override, isWin)) return { path: override, error: null };
      return {
        path: null,
        error: `AGY_BIN does not point to an executable file: ${override}. Set AGY_BIN to the agy executable path or unset it.`,
      };
    }

    let shimPath: string | undefined;
    if (isWin) {
      const found = searchWindowsPathForAgy(env);
      if (found.exe) return { path: found.exe, error: null };
      if (found.other) return { path: found.other, error: null };
      if (found.extensionless) return { path: found.extensionless, error: null };
      shimPath = found.shim;
    } else {
      const inPath = findExecutableInPath(["agy"], env, isWin);
      if (inPath) return { path: inPath, error: null };
    }

    const home = env.HOME || env.USERPROFILE || os.homedir();
    const fallbackPaths = isWin
      ? [
          ...(env.LOCALAPPDATA
            ? [
                path.join(env.LOCALAPPDATA, "agy", "bin", "agy.exe"),
                path.join(env.LOCALAPPDATA, "Programs", "Antigravity", "bin", "agy.exe"),
              ]
            : []),
          ...(home ? [path.join(home, ".local", "bin", "agy.exe")] : []),
        ]
      : [
          ...(home ? [path.join(home, ".local", "bin", "agy"), path.join(home, "bin", "agy")] : []),
          "/opt/homebrew/bin/agy",
          "/usr/local/bin/agy",
          "/usr/bin/agy",
        ];
    const fallback = fallbackPaths.find((candidate) => isExecutableFile(candidate, isWin));
    if (fallback) return { path: fallback, error: null };

    if (shimPath) {
      return {
        path: null,
        error: `Found agy shim at ${shimPath}, but a native agy executable is required. Install the native executable (agy.exe) on PATH or set AGY_BIN to it.`,
      };
    }
    return { path: null, error: null };
  } catch (err) {
    return { path: null, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Resolves the Antigravity CLI binary path from AGY_BIN, PATH, or standard install locations. */
export function resolveAgyBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const diagnostic = resolveAgyBinaryDiagnostic(env, platform);
  if (diagnostic.error) throw new Error(diagnostic.error);
  return diagnostic.path ?? "agy";
}

/** Redacts common credential shapes and known secret values before surfacing child output. */
export function scrubSecrets(text: string, secrets?: Iterable<string>): string {
  return scrubSecretsImpl(text, secrets);
}

const KNOWN_AUTH_METHODS = new Set(["oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"]);

/** Returns true when `value` is a known ACP auth method ID. */
export function isKnownAcpAuthMethod(value: string): boolean {
  return KNOWN_AUTH_METHODS.has(value);
}

/** Detailed result of ACP auth method resolution, including source and unknown-value warnings. */
export interface ResolvedAuthMethodDetailed {
  readonly method?: string;
  readonly source: "connection" | "option" | "environment" | "cached-login";
  readonly warning?: string;
}

const KNOWN_PLATFORMS = new Set(["win32", "darwin", "linux", "aix", "android", "cygwin", "freebsd", "openbsd", "sunos"]);

/** Resolves the ACP auth method with its source, warning when a configured value is unknown. */
export function resolveAuthMethodDetailed(
  explicitOrEnv?: string | NodeJS.ProcessEnv,
  envOrPlatform?: NodeJS.ProcessEnv | NodeJS.Platform,
  platformArg?: NodeJS.Platform,
): ResolvedAuthMethodDetailed {
  let explicit: string | undefined;
  let env: NodeJS.ProcessEnv = process.env;
  let platform: NodeJS.Platform = process.platform;
  if (typeof explicitOrEnv === "string" || explicitOrEnv === undefined) {
    explicit = typeof explicitOrEnv === "string" ? explicitOrEnv : undefined;
    if (envOrPlatform && typeof envOrPlatform === "object") env = envOrPlatform;
    else if (typeof envOrPlatform === "string") platform = envOrPlatform;
  } else {
    env = explicitOrEnv;
    if (typeof envOrPlatform === "string") {
      if (KNOWN_PLATFORMS.has(envOrPlatform)) platform = envOrPlatform;
      else explicit = envOrPlatform;
    }
  }
  if (platformArg) platform = platformArg;

  let warning: string | undefined;
  const configured = typeof explicit === "string" ? explicit.trim() : "";
  if (configured) {
    if (KNOWN_AUTH_METHODS.has(configured)) return { method: configured, source: "option" };
    warning = `Unknown authMethod "${configured}" ignored; using cached agy login.`;
  }
  const rawEnv =
    platform === "win32"
      ? Object.entries(env).find(([k]) => k.toLowerCase() === "antigravity_acp_auth_method")?.[1]
      : env.ANTIGRAVITY_ACP_AUTH_METHOD;
  const trimmed = typeof rawEnv === "string" ? rawEnv.trim() : "";
  if (trimmed) {
    if (KNOWN_AUTH_METHODS.has(trimmed)) {
      return { method: trimmed, source: "environment", ...(warning ? { warning } : {}) };
    }
    warning ??= `Unknown authMethod "${trimmed}" ignored; using cached agy login.`;
  }
  return { source: "cached-login", ...(warning ? { warning } : {}) };
}

/** Returns an explicitly configured ACP auth method (option or env), or undefined to reuse cached login. */
export function resolveExplicitAcpAuthMethod(
  env: NodeJS.ProcessEnv = process.env,
  configuredMethod?: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  return resolveAuthMethodDetailed(configuredMethod, env, platform).method;
}

const CHILD_SCRUBBED_ENV_KEYS = ["OPENCODE_AGY_QUOTA_BRIDGE_TOKEN"];

/** Builds child env for spawning `agy`, scrubbing colliding API-key vars unless `gemini-api-key` auth is selected. */
export function buildAgySpawnEnv(
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  configuredMethod?: string,
  apiKey?: string,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...source };
  const doomed = new Set(CHILD_SCRUBBED_ENV_KEYS.map((k) => (platform === "win32" ? k.toLowerCase() : k)));
  const method = resolveExplicitAcpAuthMethod(source, configuredMethod, platform);
  if (method !== "gemini-api-key") {
    for (const k of ["GEMINI_API_KEY", "GOOGLE_API_KEY"]) {
      doomed.add(platform === "win32" ? k.toLowerCase() : k);
    }
    if (method !== "agent-platform") {
      doomed.add(platform === "win32" ? "google_application_credentials" : "GOOGLE_APPLICATION_CREDENTIALS");
    }
  }
  for (const key of Object.keys(env)) {
    if (doomed.has(platform === "win32" ? key.toLowerCase() : key)) delete env[key];
  }
  if (method === "gemini-api-key" && typeof apiKey === "string" && apiKey.trim().length > 0) {
    for (const key of Object.keys(env)) {
      if (platform === "win32" ? key.toLowerCase() === "gemini_api_key" : key === "GEMINI_API_KEY") delete env[key];
    }
    env.GEMINI_API_KEY = apiKey.trim();
  }
  return env;
}

/** Terminates a child process gracefully, escalating to tree kill or SIGKILL after `graceMs`. */
export function terminateProcessTree(proc: ChildProcess, graceMs = 1500): Promise<void> {
  const isWin = process.platform === "win32";
  if (proc.exitCode !== null || proc.signalCode !== null) {
    if (!isWin && proc.pid !== undefined) {
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {}
    }
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (graceTimer) clearTimeout(graceTimer);
      if (killTimer) clearTimeout(killTimer);
      proc.removeListener("exit", finish);
      proc.removeListener("close", finish);
      resolve();
    };
    const forceKill = () => {
      if (settled) return;
      killTimer = setTimeout(finish, isWin ? 2_000 : 500);
      killTimer.unref?.();
      if (isWin && proc.pid !== undefined) {
        // Wait for taskkill /T /F to finish terminating descendants before settling.
        proc.removeListener("exit", finish);
        proc.removeListener("close", finish);
        const taskkillPath = path.join(process.env.SystemRoot || process.env.WINDIR || "C:\\Windows", "System32", "taskkill.exe");
        execFile(taskkillPath, ["/PID", String(proc.pid), "/T", "/F"], { windowsHide: true }, () => finish());
        return;
      }
      try {
        if (!isWin && proc.pid !== undefined) process.kill(-proc.pid, "SIGKILL");
        else proc.kill("SIGKILL");
      } catch {
        try {
          proc.kill();
        } catch {}
      }
      if (isWin) finish();
    };
    if (!isWin) proc.once("exit", finish);
    proc.once("close", finish);
    if (graceMs <= 0) return forceKill();
    try {
      if (isWin) proc.stdin?.end();
      else if (proc.pid !== undefined) process.kill(-proc.pid, "SIGTERM");
      else proc.kill("SIGTERM");
    } catch {}
    graceTimer = setTimeout(forceKill, graceMs);
    graceTimer.unref?.();
  });
}

export const MIN_AGY_ACP_VERSION = [1, 5, 1] as const;
export const MIN_AGY_JSON_QUOTA_VERSION = [1, 5, 22] as const;

/** Parses leading major.minor.patch from a CLI or ACP agent version string. */
export function parseSemver(raw: string | undefined): readonly [number, number, number] | undefined {
  if (typeof raw !== "string") return undefined;
  const match = /^v?(\d+)\.(\d+)\.(\d+)/i.exec(raw.trim());
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Returns true when `raw` parses as a semver greater than or equal to `min`. */
export function isVersionAtLeast(raw: string | undefined, min: readonly [number, number, number]): boolean {
  const parsed = parseSemver(raw);
  if (!parsed) return false;
  if (parsed[0] !== min[0]) return parsed[0] > min[0];
  if (parsed[1] !== min[1]) return parsed[1] > min[1];
  return parsed[2] >= min[2];
}

function formatQuotaReset(resetTime: string | undefined, pctStr: string, nowMs: number): string {
  const ts = resetTime ? Date.parse(resetTime.trim()) : Number.NaN;
  if (!Number.isFinite(ts) || ts <= 0) {
    return pctStr.trim() === "100%" ? "Full" : "-";
  }
  const utc = `${new Date(ts).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const diffMs = ts - nowMs;
  if (diffMs <= 0) return `now (${utc})`;
  const minsTotal = Math.ceil(diffMs / 60_000);
  const days = Math.floor(minsTotal / 1440);
  const hours = Math.floor((minsTotal % 1440) / 60);
  const mins = minsTotal % 60;
  const rel = days > 0 ? `in ${days}d ${hours}h` : hours > 0 ? `in ${hours}h ${mins}m` : `in ${mins}m`;
  return `${rel} (${utc})`;
}

/** Formats TSV output from `agy usage` into a Markdown table, falling back to scrubbed plain text. */
export function formatAgyQuota(rawOutput: string, nowMs = Date.now()): string {
  const trimmed = rawOutput.trim();
  if (!trimmed) return "No quota information returned by `agy usage`.";
  const rows = trimmed
    .split(/\r?\n/)
    .map((line) => line.split("\t"))
    .filter((cols) => cols.length >= 3);
  if (rows.length === 0) return scrubSecrets(trimmed);

  const cell = (v: string) => v.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
  const lines = [
    "## Antigravity Quota",
    "",
    "| Group | Window | Remaining | Resets |",
    "| --- | --- | ---: | --- |",
  ];
  for (const [group = "", win = "", pct = "", reset] of rows) {
    const cleanWin = win.replace(/\s+Remaining$/i, "");
    lines.push(`| ${cell(group)} | ${cell(cleanWin)} | ${cell(pct)} | ${cell(formatQuotaReset(reset, pct, nowMs))} |`);
  }
  return scrubSecrets(lines.join("\n"));
}

export interface AgyQuotaBucket {
  readonly group: string;
  readonly window: string;
  readonly percentRemaining: number;
  readonly resetTimeIso?: string;
}

export interface AgyQuotaSnapshot {
  readonly buckets: readonly AgyQuotaBucket[];
}

function stripRemainingSuffix(value: string): string {
  return value.replace(/\s+Remaining$/i, "");
}

function parseResetTimeIso(resetTime: string | undefined): string | undefined {
  if (!resetTime) return undefined;
  const ts = Date.parse(resetTime.trim());
  return Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString() : undefined;
}

function parsePercentRemaining(pctText: string): number | undefined {
  const parsed = Number.parseFloat(pctText);
  if (!Number.isFinite(parsed)) return undefined;
  return Math.round(Math.max(0, Math.min(100, parsed)));
}

/** Parses tab-separated `agy usage` output into structured quota buckets. */
export function parseAgyUsageTsv(rawOutput: string): AgyQuotaBucket[] {
  const trimmed = rawOutput.trim();
  if (!trimmed) return [];
  const buckets: AgyQuotaBucket[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const cols = line.split("\t");
    if (cols.length < 3) continue;
    const [group = "", win = "", pctText = "", resetTime] = cols;
    const percentRemaining = parsePercentRemaining(pctText);
    if (percentRemaining === undefined) continue;
    const resetTimeIso = parseResetTimeIso(resetTime);
    buckets.push({
      group: group.trim(),
      window: stripRemainingSuffix(win.trim()),
      percentRemaining,
      ...(resetTimeIso ? { resetTimeIso } : {}),
    });
  }
  return buckets;
}

/** Parses structured `agy usage --json` output into quota buckets, or returns undefined if unrecognized. */
export function parseAgyUsageJson(rawJson: string): AgyQuotaBucket[] | undefined {
  let parsed: any;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return undefined;
  }
  const groups = parsed?.command?.data?.groups;
  if (Array.isArray(groups) && groups.length > 0) {
    const buckets: AgyQuotaBucket[] = [];
    for (const group of groups) {
      const groupName = typeof group?.name === "string" ? group.name.trim() : String(group?.name ?? "");
      const groupBuckets = Array.isArray(group?.buckets) ? group.buckets : [];
      for (const bucket of groupBuckets) {
        const fraction = bucket?.remaining_fraction;
        if (typeof fraction !== "number" || !Number.isFinite(fraction)) continue;
        const name = bucket?.name;
        const window =
          typeof name === "string" && name.trim()
            ? stripRemainingSuffix(name.trim())
            : String(bucket?.window ?? "").trim();
        const resetTimeIso =
          typeof bucket?.reset_time === "string" ? parseResetTimeIso(bucket.reset_time) : undefined;
        buckets.push({
          group: groupName,
          window,
          percentRemaining: Math.round(Math.max(0, Math.min(1, fraction)) * 100),
          ...(resetTimeIso ? { resetTimeIso } : {}),
        });
      }
    }
    if (buckets.length > 0) return buckets;
  }
  if (typeof parsed?.response === "string" && parsed.response.trim()) {
    return parseAgyUsageTsv(parsed.response);
  }
  return undefined;
}

/** Formats structured JSON output from `agy usage --json` into a Markdown table, or returns undefined if unrecognized. */
export function formatAgyQuotaJson(rawJson: string, nowMs = Date.now()): string | undefined {
  let parsed: any;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return undefined;
  }
  const groups = parsed?.command?.data?.groups;
  if (Array.isArray(groups) && groups.length > 0) {
    const cell = (v: string) => v.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
    const lines = [
      "## Antigravity Quota",
      "",
      "| Group | Window | Remaining | Resets |",
      "| --- | --- | ---: | --- |",
    ];
    let rowCount = 0;
    for (const group of groups) {
      const groupName = typeof group?.name === "string" ? group.name : String(group?.name ?? "");
      const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
      for (const bucket of buckets) {
        const pct =
          typeof bucket?.remaining_fraction === "number" && Number.isFinite(bucket.remaining_fraction)
            ? `${Math.round(Math.max(0, Math.min(1, bucket.remaining_fraction)) * 100)}%`
            : "-";
        const win =
          typeof bucket?.name === "string" && bucket.name.trim()
            ? bucket.name.replace(/\s+Remaining$/i, "")
            : String(bucket?.window ?? "");
        const reset = formatQuotaReset(typeof bucket?.reset_time === "string" ? bucket.reset_time : undefined, pct, nowMs);
        lines.push(`| ${cell(groupName)} | ${cell(win)} | ${cell(pct)} | ${cell(reset)} |`);
        rowCount++;
      }
    }
    if (rowCount > 0) return scrubSecrets(lines.join("\n"));
  }
  if (typeof parsed?.response === "string" && parsed.response.trim()) {
    return formatAgyQuota(parsed.response, nowMs);
  }
  return undefined;
}

/** Formats structured quota buckets into the same Markdown table as `formatAgyQuotaJson`. */
export function formatAgyQuotaBuckets(buckets: readonly AgyQuotaBucket[], nowMs = Date.now()): string {
  if (buckets.length === 0) return "No Antigravity quota data available.";
  const cell = (v: string) => v.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
  const lines = [
    "## Antigravity Quota",
    "",
    "| Model Group | Window | Remaining | Resets |",
    "| --- | --- | --- | --- |",
  ];
  for (const b of buckets) {
    const pct = `${b.percentRemaining}%`;
    const reset = formatQuotaReset(b.resetTimeIso, pct, nowMs);
    lines.push(`| ${cell(b.group)} | ${cell(stripRemainingSuffix(b.window))} | ${cell(pct)} | ${cell(reset)} |`);
  }
  return scrubSecrets(lines.join("\n"));
}

function runAgyUsage(
  binary: string,
  args: readonly string[],
  cwd: string | undefined,
  env: Record<string, string | undefined>,
  timeoutMs: number,
  apiKey?: string,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const maxBuffer = 1024 * 1024;
    const child = spawn(binary, [...args], {
      cwd: cwd?.trim() ? cwd : os.tmpdir(),
      env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let aborting = false;

    const stderrTail = () =>
      scrubSecrets(Buffer.concat(stderrChunks).toString("utf8").trim().slice(-600), apiKey ? [apiKey] : undefined);
    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };
    const abortWithError = (err: Error) => {
      if (settled || aborting) return;
      aborting = true;
      clearTimeout(timer);
      void terminateProcessTree(child, 0).finally(() => finishError(err));
    };
    const finishSuccess = (text: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(text);
    };

    const timer = setTimeout(() => {
      const tail = stderrTail();
      const detail = `agy ${args.join(" ")} timed out after ${timeoutMs}ms`;
      abortWithError(new Error(tail ? `${detail}\n${tail}` : detail));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled || aborting) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBuffer) {
        abortWithError(new Error(`agy ${args.join(" ")} stdout exceeded ${maxBuffer} bytes`));
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (settled || stderrBytes >= maxBuffer) return;
      const slice = chunk.length > maxBuffer - stderrBytes ? chunk.subarray(0, maxBuffer - stderrBytes) : chunk;
      stderrBytes += slice.length;
      stderrChunks.push(slice);
    });
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});
    child.once("error", (err) => {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        finishError(new AgyNotFoundError(binary));
        return;
      }
      finishError(new Error(scrubSecrets(err.message, apiKey ? [apiKey] : undefined)));
    });
    child.once("close", (code, signal) => {
      if (code === 0) {
        finishSuccess(Buffer.concat(stdoutChunks).toString("utf8"));
        return;
      }
      const tail = stderrTail();
      const detail = signal ? `agy ${args.join(" ")} terminated by signal ${signal}` : `agy ${args.join(" ")} exited with code ${code ?? "unknown"}`;
      finishError(new Error(scrubSecrets(tail ? `${detail}\n${tail}` : detail, apiKey ? [apiKey] : undefined)));
    });
  });
}

/** Fetches `agy usage` via the shared 60-second cache and in-flight coalescing, returning a formatted Markdown quota summary. */
export async function fetchAgyQuota(options?: {
  readonly authMethod?: string;
  readonly apiKey?: string;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly agyVersion?: string;
  readonly cacheTtlMs?: number;
}): Promise<string> {
  const snapshot = await fetchAgyQuotaStructured(options);
  return formatAgyQuotaBuckets(snapshot.buckets);
}

const DEFAULT_AGY_QUOTA_CACHE_TTL_MS = 60_000;
const DEFAULT_AGY_QUOTA_LAST_SEEN_MAX_AGE_MS = 10 * 60_000;
const agyQuotaCache = new Map<string, { expiresAtMs: number; snapshot: AgyQuotaSnapshot }>();
const agyQuotaLastSeen = new Map<string, { fetchedAtMs: number; snapshot: AgyQuotaSnapshot }>();
const agyQuotaInFlight = new Map<string, Promise<AgyQuotaSnapshot>>();

export interface CachedAgyQuota {
  readonly snapshot: AgyQuotaSnapshot;
  readonly fetchedAtMs: number;
  readonly ageMs: number;
}

function quotaKeyFingerprint(apiKey?: string, apiKeyFingerprint?: string): string {
  if (typeof apiKeyFingerprint === "string" && apiKeyFingerprint.trim()) return apiKeyFingerprint.trim();
  if (typeof apiKey === "string" && apiKey.trim()) {
    return createHash("sha256").update(apiKey.trim()).digest("hex").slice(0, 16);
  }
  return "";
}

/**
 * Returns the most recently fetched in-memory quota snapshot for the matching
 * `agy` binary and auth identity when it is within `maxAgeMs` (default 10m).
 * Never spawns `agy` or throws when the binary is absent.
 */
export function getLastSeenAgyQuota(options?: {
  readonly authMethod?: string;
  readonly apiKey?: string;
  readonly apiKeyFingerprint?: string;
  readonly maxAgeMs?: number;
  readonly nowMs?: number;
}): CachedAgyQuota | undefined {
  let binary: string;
  try {
    binary = resolveAgyBinary(process.env);
  } catch {
    return undefined;
  }
  const keyFp = quotaKeyFingerprint(options?.apiKey, options?.apiKeyFingerprint);
  const lastSeenKey = `${binary}\0${options?.authMethod ?? ""}\0${keyFp}`;
  const entry = agyQuotaLastSeen.get(lastSeenKey);
  if (!entry) return undefined;
  const nowMs = options?.nowMs ?? Date.now();
  const maxAgeMs = options?.maxAgeMs ?? DEFAULT_AGY_QUOTA_LAST_SEEN_MAX_AGE_MS;
  const ageMs = Math.max(0, nowMs - entry.fetchedAtMs);
  if (ageMs > maxAgeMs) {
    agyQuotaLastSeen.delete(lastSeenKey);
    return undefined;
  }
  return { snapshot: entry.snapshot, fetchedAtMs: entry.fetchedAtMs, ageMs };
}

/** Fetches `agy usage` as a structured snapshot, with a short-lived in-process cache and request coalescing. */
export async function fetchAgyQuotaStructured(options?: {
  readonly authMethod?: string;
  readonly apiKey?: string;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly agyVersion?: string;
  readonly cacheTtlMs?: number;
}): Promise<AgyQuotaSnapshot> {
  const binary = resolveAgyBinary(process.env);
  const authMethod = options?.authMethod;
  const env = buildAgySpawnEnv(process.env, process.platform, authMethod, options?.apiKey);
  const timeoutMs = options?.timeoutMs ?? 60_000;
  const tryJson = !options?.agyVersion || isVersionAtLeast(options.agyVersion, MIN_AGY_JSON_QUOTA_VERSION);
  const cacheTtlMs = options?.cacheTtlMs ?? DEFAULT_AGY_QUOTA_CACHE_TTL_MS;
  const keyFp = quotaKeyFingerprint(options?.apiKey);
  const lastSeenKey = `${binary}\0${authMethod ?? ""}\0${keyFp}`;
  const cacheKey = `${binary}\0${authMethod ?? ""}\0${tryJson ? "json" : "tsv"}\0${keyFp}`;

  if (cacheTtlMs > 0) {
    const cached = agyQuotaCache.get(cacheKey);
    if (cached) {
      if (cached.expiresAtMs > Date.now()) return cached.snapshot;
      agyQuotaCache.delete(cacheKey);
    }
  }

  const inFlight = agyQuotaInFlight.get(cacheKey);
  if (inFlight) return inFlight;

  const pending = (async (): Promise<AgyQuotaSnapshot> => {
    let buckets: AgyQuotaBucket[];
    if (tryJson) {
      try {
        const stdout = await runAgyUsage(binary, ["usage", "--json"], options?.cwd, env, timeoutMs, options?.apiKey);
        buckets = parseAgyUsageJson(stdout) ?? parseAgyUsageTsv(stdout);
      } catch (err) {
        if (err instanceof AgyNotFoundError) throw err;
        const stdout = await runAgyUsage(binary, ["usage"], options?.cwd, env, timeoutMs, options?.apiKey);
        buckets = parseAgyUsageTsv(stdout);
      }
    } else {
      const stdout = await runAgyUsage(binary, ["usage"], options?.cwd, env, timeoutMs, options?.apiKey);
      buckets = parseAgyUsageTsv(stdout);
    }
    const snapshot: AgyQuotaSnapshot = { buckets };
    const fetchedAtMs = Date.now();
    agyQuotaLastSeen.set(lastSeenKey, { fetchedAtMs, snapshot });
    if (cacheTtlMs > 0) {
      agyQuotaCache.set(cacheKey, { expiresAtMs: fetchedAtMs + cacheTtlMs, snapshot });
    }
    return snapshot;
  })();

  agyQuotaInFlight.set(cacheKey, pending);
  try {
    return await pending;
  } finally {
    if (agyQuotaInFlight.get(cacheKey) === pending) agyQuotaInFlight.delete(cacheKey);
  }
}
