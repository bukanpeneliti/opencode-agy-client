import { execFile, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export class AgyNotFoundError extends Error {
  constructor(binary: string) {
    super(
      `Antigravity CLI ("${binary}") was not found. Install Antigravity CLI, sign in with "agy", and ensure "agy" is in PATH (or set AGY_BIN).`,
    );
    this.name = "AgyNotFoundError";
  }
}

/**
 * Checks whether a file path points to an executable regular file.
 */
export function isExecutableFile(
  filePath: string,
  isWin = process.platform === "win32",
): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, isWin ? fs.constants.F_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Searches PATH directories for the first existing executable matching one of `candidates`.
 */
export function findExecutableInPath(
  candidates: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  isWin = process.platform === "win32",
): string | undefined {
  const rawPath = env.PATH ?? env.Path ?? "";
  for (const directory of rawPath.split(path.delimiter)) {
    const dir = directory.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    for (const name of candidates) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate, isWin)) return candidate;
    }
  }
  return undefined;
}

/**
 * Resolves the Antigravity CLI binary path from AGY_BIN, PATH, or standard install locations.
 */
export function resolveAgyBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const override = env.AGY_BIN?.trim();
  if (override) return override;

  const isWin = platform === "win32";
  const candidates = isWin ? ["agy.exe", "agy"] : ["agy"];
  const inPath = findExecutableInPath(candidates, env, isWin);
  if (inPath) return inPath;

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

  for (const candidate of fallbackPaths) {
    if (isExecutableFile(candidate, isWin)) return candidate;
  }

  return "agy";
}

export type AcpAuthMethodId =
  | "oauth-personal"
  | "oauth-business"
  | "gemini-api-key"
  | "agent-platform";

const KNOWN_AUTH_METHODS: ReadonlySet<string> = new Set([
  "oauth-personal",
  "oauth-business",
  "gemini-api-key",
  "agent-platform",
]);

function readEnvCaseInsensitive(
  env: NodeJS.ProcessEnv,
  targetName: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== "win32") {
    const v = env[targetName]?.trim();
    return v ? v : undefined;
  }
  const needle = targetName.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === needle && typeof v === "string" && v.trim()) {
      return v.trim();
    }
  }
  return undefined;
}

/**
 * Redacts common credential shapes and any known secret values before surfacing child output to the caller.
 *
 * @param text Child output or log text to redact.
 * @param secrets Optional exact secret values, such as per-session delegation tokens, to replace.
 * @returns The redacted text.
 */
export function scrubSecrets(text: string, secrets?: Iterable<string>): string {
  if (!text) return text;
  let scrubbed = text;
  if (secrets) {
    const values = [...secrets]
      .filter((value): value is string => typeof value === "string" && value.length > 0)
      .sort((a, b) => b.length - a.length);
    for (const value of values) {
      scrubbed = scrubbed.split(value).join("[REDACTED]");
    }
  }
  return scrubbed
    .replace(
      /(?:\b[A-Za-z0-9_]*key["']?\s*[:=]\s*)?["']?\s*-----BEGIN[A-Z ]*-----[\s\S]*?-----END [A-Z ]+-----["']?/gi,
      "[REDACTED]",
    )
    .replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]")
    .replace(/\b(authorization|x-api-key)\s*:\s*([^\r\n]+)/gi, (_m, h: string) => `${h}: [REDACTED]`)
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]")
    .replace(/\bya29\.[A-Za-z0-9._-]{10,}\b/g, "[REDACTED]")
    .replace(/\b1\/\/[A-Za-z0-9._-]{10,}\b/g, "[REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{10,}/g, "[REDACTED]")
    .replace(/\bAIza[0-9A-Za-z_-]{6,}/g, "[REDACTED]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{6,}/g, "[REDACTED]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{22,}/g, "[REDACTED]")
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED]")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{4,}/g, "[REDACTED]")
    .replace(
      /\b(password|passwd|pwd|token|secret|api_key|apikey|access_key|private_key|client_secret|[A-Z0-9_]+_(?:KEY|TOKEN|SECRET|PASSWORD))["']?\s*[:=]\s*["']?[^\s"']+["']?/gi,
      (_match, name: string) => `${name}=[REDACTED]`,
    );
}

/**
 * Returns an explicitly configured ACP auth method (plugin option or env override), or undefined to reuse cached login.
 */
export function resolveExplicitAcpAuthMethod(
  env: NodeJS.ProcessEnv = process.env,
  configuredMethod?: string,
  platform: NodeJS.Platform = process.platform,
): AcpAuthMethodId | undefined {
  const configured = configuredMethod?.trim();
  if (configured && KNOWN_AUTH_METHODS.has(configured)) {
    return configured as AcpAuthMethodId;
  }
  const envOverride = readEnvCaseInsensitive(env, "ANTIGRAVITY_ACP_AUTH_METHOD", platform);
  if (envOverride && KNOWN_AUTH_METHODS.has(envOverride)) {
    return envOverride as AcpAuthMethodId;
  }
  return undefined;
}

/**
 * Resolves which ACP authentication method to select based on explicit overrides, defaulting to OAuth.
 */
export function resolveAcpAuthMethod(
  env: NodeJS.ProcessEnv = process.env,
  configuredMethod?: string,
  platform: NodeJS.Platform = process.platform,
): AcpAuthMethodId {
  return resolveExplicitAcpAuthMethod(env, configuredMethod, platform) ?? "oauth-personal";
}

const OAUTH_COLLIDING_ENV_KEYS = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
] as const;

/**
 * Builds the child environment for spawning `agy`, scrubbing stray API-key variables unless gemini-api-key auth is explicitly selected.
 */
export function buildAgySpawnEnv(
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  configuredMethod?: string,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...source };
  const explicit = resolveExplicitAcpAuthMethod(source, configuredMethod, platform);
  if (explicit !== "gemini-api-key") {
    if (platform === "win32") {
      const doomed = new Set(OAUTH_COLLIDING_ENV_KEYS.map((k) => k.toLowerCase()));
      for (const key of Object.keys(env)) {
        if (doomed.has(key.toLowerCase())) {
          delete env[key];
        }
      }
    } else {
      for (const key of OAUTH_COLLIDING_ENV_KEYS) {
        delete env[key];
      }
    }
  }
  return env;
}

/**
 * Terminates a child process gracefully, escalating to a Windows tree kill (`taskkill /T /F`) or POSIX SIGKILL after graceMs.
 */
export function terminateProcessTree(proc: ChildProcess, graceMs = 1500): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) {
    return Promise.resolve();
  }

  const killWindowsTree = (done: () => void): void => {
    const pid = proc.pid;
    if (pid === undefined) {
      try {
        proc.kill();
      } catch {}
      done();
      return;
    }
    try {
      execFile(
        "taskkill",
        ["/PID", String(pid), "/T", "/F"],
        { windowsHide: true },
        () => done(),
      );
      return;
    } catch {}
    try {
      proc.kill();
    } catch {}
    done();
  };

  if (process.platform === "win32") {
    return new Promise<void>((resolve) => {
      let settled = false;
      let killing = false;
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      let killTimer: ReturnType<typeof setTimeout> | undefined;

      const onExit = () => {
        if (!killing) finish();
      };

      const finish = () => {
        if (settled) return;
        settled = true;
        if (graceTimer) clearTimeout(graceTimer);
        if (killTimer) clearTimeout(killTimer);
        proc.removeListener("exit", onExit);
        proc.removeListener("close", onExit);
        resolve();
      };

      const forceKill = () => {
        if (killing || settled) return;
        killing = true;
        killTimer = setTimeout(finish, 2000);
        killTimer.unref?.();
        killWindowsTree(finish);
      };

      if (graceMs <= 0) {
        forceKill();
        return;
      }

      if (proc.stdin && !proc.stdin.destroyed && !proc.stdin.writableEnded) {
        try {
          proc.stdin.end();
        } catch {}
      }

      proc.once("exit", onExit);
      proc.once("close", onExit);
      graceTimer = setTimeout(forceKill, graceMs);
      graceTimer.unref?.();
    });
  }

  const sendPosixSignal = (sig: NodeJS.Signals): void => {
    const pid = proc.pid;
    if (pid === undefined) {
      try {
        proc.kill(sig);
      } catch {}
      return;
    }
    try {
      process.kill(-pid, sig);
    } catch {
      try {
        proc.kill(sig);
      } catch {}
    }
  };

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

    proc.once("exit", finish);
    proc.once("close", finish);

    if (graceMs <= 0) {
      sendPosixSignal("SIGKILL");
      killTimer = setTimeout(finish, 500);
      killTimer.unref?.();
      return;
    }

    sendPosixSignal("SIGTERM");
    graceTimer = setTimeout(() => {
      sendPosixSignal("SIGKILL");
      killTimer = setTimeout(finish, 500);
      killTimer.unref?.();
    }, graceMs);
    graceTimer.unref?.();
  });
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function formatQuotaReset(resetTime: unknown, remainingFraction: number, nowMs: number): string {
  if (typeof resetTime !== "string" || !resetTime.trim()) {
    return remainingFraction >= 1 ? "Full (not started)" : "-";
  }
  const ts = Date.parse(resetTime.trim());
  if (!Number.isFinite(ts) || ts <= 0) {
    return remainingFraction >= 1 ? "Full (not started)" : "-";
  }
  const utc = `${new Date(ts).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const diffMs = ts - nowMs;
  if (diffMs <= 0) {
    return `now (${utc})`;
  }
  const totalMinutes = Math.ceil(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const mins = totalMinutes % 60;
  const rel =
    days > 0
      ? `in ${days}d ${hours}h`
      : hours > 0
        ? `in ${hours}h ${mins}m`
        : `in ${mins}m`;
  return `${rel} (${utc})`;
}

/**
 * Formats the JSON or fallback TSV output from `agy usage --json` into Markdown.
 */
export function formatAgyQuota(rawOutput: string, nowMs = Date.now()): string {
  const trimmed = rawOutput.trim();
  if (!trimmed) {
    return "No quota information returned by `agy usage`.";
  }

  let parsed: any;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return scrubSecrets(trimmed);
  }

  const groups = parsed?.command?.data?.groups;
  if (Array.isArray(groups) && groups.length > 0) {
    const sections: string[] = ["## Antigravity Quota"];
    for (const group of groups) {
      const groupName = String(group?.name ?? "Models");
      sections.push("", `### ${groupName}`);
      if (typeof group?.description === "string" && group.description.trim()) {
        const cleanDesc = group.description
          .trim()
          .replace(/^Models within this group:\s*/i, "Models: ");
        sections.push(`_${cleanDesc}_`);
      }
      const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
      if (buckets.length === 0) {
        sections.push("No quota buckets reported for this group.");
        continue;
      }
      sections.push("", "| Window | Remaining | Bar | Resets |", "| --- | ---: | --- | --- |");
      for (const bucket of buckets) {
        const rawFrac =
          typeof bucket?.remaining_fraction === "number" &&
          Number.isFinite(bucket.remaining_fraction)
            ? bucket.remaining_fraction
            : 0;
        const clamped = Math.max(0, Math.min(1, rawFrac));
        const pct = `${Math.round(clamped * 100)}%`;
        const filled = Math.round(clamped * 10);
        const bar = `${"█".repeat(filled)}${"░".repeat(10 - filled)}`;
        const rawLabel = String(bucket?.name ?? bucket?.window ?? bucket?.id ?? "Limit");
        const label = rawLabel.replace(/\s+Remaining$/i, "") || rawLabel;
        const resetStr = formatQuotaReset(bucket?.reset_time, clamped, nowMs);
        sections.push(
          `| ${escapeMarkdownCell(label)} | ${pct} | \`${bar}\` | ${escapeMarkdownCell(resetStr)} |`,
        );
      }
    }
    return scrubSecrets(sections.join("\n"));
  }

  if (typeof parsed?.response === "string" && parsed.response.trim()) {
    const tsvRows = parsed.response
      .trim()
      .split(/\r?\n/)
      .map((line: string) => line.split("\t"))
      .filter((cols: string[]) => cols.length >= 3);
    if (tsvRows.length > 0) {
      const lines = [
        "## Antigravity Quota",
        "",
        "| Group | Window | Remaining | Resets |",
        "| --- | --- | ---: | --- |",
      ];
      for (const cols of tsvRows) {
        const [group, win, pct, reset] = cols;
        const parsedPct = Number.parseFloat(String(pct).replace("%", ""));
        const frac = Number.isFinite(parsedPct) ? parsedPct / 100 : 0;
        const resetStr = reset ? formatQuotaReset(reset, frac, nowMs) : "-";
        lines.push(
          `| ${escapeMarkdownCell(group ?? "")} | ${escapeMarkdownCell((win ?? "").replace(/\s+Remaining$/i, ""))} | ${escapeMarkdownCell(pct ?? "")} | ${escapeMarkdownCell(resetStr)} |`,
        );
      }
      return scrubSecrets(lines.join("\n"));
    }
    return scrubSecrets(parsed.response.trim());
  }

  return scrubSecrets(trimmed);
}

/**
 * Runs `agy usage --json` and returns a formatted Markdown quota summary.
 */
export async function fetchAgyQuota(options?: {
  readonly authMethod?: string;
  readonly cwd?: string;
  readonly timeoutMs?: number;
}): Promise<string> {
  const binary = resolveAgyBinary(process.env);
  const env = buildAgySpawnEnv(process.env, process.platform, options?.authMethod);
  const timeoutMs = options?.timeoutMs ?? 60_000;

  return new Promise<string>((resolve, reject) => {
    execFile(
      binary,
      ["usage", "--json"],
      {
        cwd: options?.cwd,
        env,
        shell: false,
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === "ENOENT") {
            reject(new AgyNotFoundError(binary));
            return;
          }
          const stderrTail = scrubSecrets(String(stderr ?? "").trim().slice(-600));
          const detail = (err as { killed?: boolean }).killed
            ? `agy usage --json timed out after ${timeoutMs}ms`
            : scrubSecrets(err.message);
          reject(new Error(stderrTail ? `${detail}\n${stderrTail}` : detail));
          return;
        }
        resolve(formatAgyQuota(String(stdout ?? "")));
      },
    );
  });
}
