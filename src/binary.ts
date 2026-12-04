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

function isExecutableFile(filePath: string, isWin = process.platform === "win32"): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(
      filePath,
      isWin ? fs.constants.F_OK : fs.constants.X_OK,
    );
    return true;
  } catch {
    return false;
  }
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
  const rawPath = env.PATH ?? env.Path ?? "";
  for (const dir of rawPath.split(path.delimiter).filter(Boolean)) {
    for (const name of candidates) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate, isWin)) return candidate;
    }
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
