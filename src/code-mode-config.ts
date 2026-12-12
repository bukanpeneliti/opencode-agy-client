import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findExecutableInPath, isExecutableFile } from "./binary.js";
import { isSensitiveRelativePath, isSensitiveResource } from "./security.mjs";

export const CODE_MODE_SERVER_NAME = "code";
export const CODE_MODE_TOOL_NAME = "execute";
export const DEFAULT_CODE_MODE_MCP_ALLOW = [] as const;
export const DEFAULT_MCP_FORWARD_ALLOW = [] as const;

export interface AcpStdioMcpServer {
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

export type CodeModeProxiedMcpTarget =
  | {
      readonly type: "stdio";
      readonly name: string;
      readonly command: string;
      readonly args: readonly string[];
      readonly env: Readonly<Record<string, string>>;
      readonly cwd?: string;
      readonly startupTimeoutMs?: number;
      readonly catalogTimeoutMs?: number;
      readonly executionTimeoutMs?: number;
    }
  | {
      readonly type: "http";
      readonly name: string;
      readonly url: string;
      readonly headers: Readonly<Record<string, string>>;
      readonly startupTimeoutMs?: number;
      readonly catalogTimeoutMs?: number;
      readonly executionTimeoutMs?: number;
    };

export const CODE_MODE_TIMEOUT_MS = 120_000;
export const CODE_MODE_MAX_OUTPUT_BYTES = 512 * 1024;
export const CODE_MODE_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const CODE_MODE_MAX_TOOL_CALLS = 64;
const RESERVED_MCP_NAMES = new Set([CODE_MODE_SERVER_NAME, "opencode", "opencode-code-mode", "opencode-skill", "opencode-subagent", "opencode-delegate", "opencode-worktree"]);

/** Resolves a Node.js or Bun binary for isolated Code Mode workers. */
export function resolveNodeBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const isWin = platform === "win32";
  const override = env.OPENCODE_AGY_CLIENT_NODE_BIN?.trim();
  if (override) {
    const resolved = path.resolve(override);
    if (!isExecutableFile(resolved, isWin)) {
      throw new Error(`OPENCODE_AGY_CLIENT_NODE_BIN does not point to a Node.js or Bun executable: ${resolved}`);
    }
    return resolved;
  }
  const candidates = isWin ? ["node.exe", "node", "bun.exe", "bun"] : ["node", "bun"];
  const inPath = findExecutableInPath(candidates, env, isWin);
  if (inPath) return inPath;

  const home = env.HOME || env.USERPROFILE || os.homedir();
  const fallbacks = isWin
    ? [
        env.ProgramFiles && path.join(env.ProgramFiles, "nodejs", "node.exe"),
        env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs", "nodejs", "node.exe"),
        home && path.join(home, ".bun", "bin", "bun.exe"),
      ]
    : [
        home && path.join(home, ".local", "bin", "node"),
        home && path.join(home, ".bun", "bin", "bun"),
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
        "/usr/bin/node",
      ];
  const fallback = fallbacks.find((p): p is string => Boolean(p && isExecutableFile(p, isWin)));
  if (fallback) return fallback;

  const execName = path.basename(process.execPath).toLowerCase();
  if ((execName === "node" || execName === "node.exe" || execName === "bun" || execName === "bun.exe") && isExecutableFile(process.execPath, isWin)) {
    return process.execPath;
  }
  throw new Error(
    "Could not resolve a Node.js or Bun executable required by opencode-agy-client. Add Node.js or Bun to PATH or set OPENCODE_AGY_CLIENT_NODE_BIN.",
  );
}

function filterNonEmptyStrings(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  for (const item of values) {
    if (typeof item === "string" && item.trim()) seen.add(item.trim());
  }
  return [...seen];
}

/**
 * Normalizes Code Mode enablement and host-side MCP allow/deny lists.
 *
 * Code Mode is enabled by default. An explicit `enabled: false` disables it.
 * `mcpAllow` stays empty until configured, so no external MCP servers are
 * proxied by default.
 */
export function normalizeCodeModeOptions(options?: CodeModeOptions): NormalizedCodeModeOptions {
  const mcpAllow = Array.isArray(options?.mcpAllow) ? filterNonEmptyStrings(options.mcpAllow) : [...DEFAULT_CODE_MODE_MCP_ALLOW];
  return {
    enabled: options?.enabled !== false,
    mcpAllow,
    mcpDeny: filterNonEmptyStrings(options?.mcpDeny),
  };
}

function recordFromConfigMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) out[k] = String(v);
  return out;
}

function parseClampedTimeoutMs(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
  return Math.min(CODE_MODE_TIMEOUT_MS, Math.max(1_000, Math.floor(raw)));
}

/**
 * Resolves and realpath-validates an explicit `cwd` for a proxied local stdio MCP server.
 * Rejects null bytes, non-existent or non-directory targets, and sensitive paths both before
 * and after symlink resolution.
 */
export function resolveValidatedProxiedMcpCwd(rawCwd: string, baseDir?: string): string {
  const trimmed = typeof rawCwd === "string" ? rawCwd.trim() : "";
  if (!trimmed) return os.tmpdir();
  if (trimmed.includes("\0")) {
    throw new Error("Refusing MCP server cwd containing null bytes");
  }
  const candidate = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : baseDir
      ? path.resolve(baseDir, trimmed)
      : (() => {
          throw new Error(`MCP server cwd must be an absolute path: ${trimmed}`);
        })();
  const isSensitive = (targetPath: string): boolean =>
    isSensitiveResource(targetPath) ||
    isSensitiveRelativePath(targetPath, { blockGitDir: true, allowDrivePrefix: true, blockColonSegments: true });
  if (isSensitive(candidate)) {
    throw new Error(`Refusing sensitive MCP server cwd: ${trimmed}`);
  }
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
  if (!stat.isDirectory()) {
    throw new Error(`MCP server cwd is not a directory: ${trimmed}`);
  }
  if (isSensitive(realPath)) {
    throw new Error(`Refusing sensitive MCP server cwd: ${trimmed}`);
  }
  return realPath;
}

function collectEligibleMcpEntries(
  entries: ReadonlyArray<readonly [string, any]>,
  allowSet: ReadonlySet<string> | undefined,
  denySet: ReadonlySet<string>,
  options: { readonly includeRemote: boolean; readonly respectCodeModeFlag: boolean },
): CodeModeProxiedMcpTarget[] {
  const targets: CodeModeProxiedMcpTarget[] = [];
  for (const [name, config] of entries) {
    if (typeof name !== "string" || !name || RESERVED_MCP_NAMES.has(name.toLowerCase()) || denySet.has(name)) continue;
    if (allowSet && !allowSet.has(name)) continue;
    if (!config || typeof config !== "object" || config.disabled === true) continue;
    if (options.respectCodeModeFlag && config.codemode === false) continue;

    const startupTimeoutMs = parseClampedTimeoutMs(config.timeout?.startup);
    const catalogTimeoutMs = parseClampedTimeoutMs(config.timeout?.catalog);
    const executionTimeoutMs = parseClampedTimeoutMs(config.timeout?.execution);

    if (config.type === "local") {
      if (!Array.isArray(config.command) || config.command.length === 0 || !config.command.every((a: unknown) => typeof a === "string" && a.length > 0)) {
        continue;
      }
      const cwd = typeof config.cwd === "string" && config.cwd.trim() ? config.cwd.trim() : undefined;
      targets.push({
        type: "stdio",
        name,
        command: config.command[0],
        args: config.command.slice(1),
        env: recordFromConfigMap(config.environment),
        ...(cwd !== undefined ? { cwd } : {}),
        ...(startupTimeoutMs !== undefined ? { startupTimeoutMs } : {}),
        ...(catalogTimeoutMs !== undefined ? { catalogTimeoutMs } : {}),
        ...(executionTimeoutMs !== undefined ? { executionTimeoutMs } : {}),
      });
    } else if (options.includeRemote && config.type === "remote") {
      if ((config.oauth && config.oauth !== false) || typeof config.url !== "string" || !config.url.trim()) continue;
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(config.url.trim());
      } catch {
        continue;
      }
      if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") continue;
      targets.push({
        type: "http",
        name,
        url: config.url.trim(),
        headers: recordFromConfigMap(config.headers),
        ...(startupTimeoutMs !== undefined ? { startupTimeoutMs } : {}),
        ...(catalogTimeoutMs !== undefined ? { catalogTimeoutMs } : {}),
        ...(executionTimeoutMs !== undefined ? { executionTimeoutMs } : {}),
      });
    }
  }
  return targets;
}

/** Resolves allowlisted local stdio OpenCode MCP servers eligible for host-side read-only Code Mode proxying. */
export function resolveCodeModeMcpTargets(
  entries: ReadonlyArray<readonly [string, any]>,
  options?: CodeModeOptions,
): CodeModeProxiedMcpTarget[] {
  const normalized = normalizeCodeModeOptions(options);
  if (!normalized.enabled || normalized.mcpAllow.length === 0) return [];
  return collectEligibleMcpEntries(entries, new Set(normalized.mcpAllow), new Set(normalized.mcpDeny), {
    includeRemote: false,
    respectCodeModeFlag: true,
  });
}

/** Converts opt-in OpenCode MCP server configurations into ACP stdio or HTTP server entries. */
export function buildForwardedMcpServers(
  entries: ReadonlyArray<readonly [string, any]>,
  options?: McpForwardOptions,
): { readonly servers: AcpMcpServer[]; readonly names: string[] } {
  if (options?.enabled === false) return { servers: [], names: [] };

  let allowSet: ReadonlySet<string> | undefined;
  if (Array.isArray(options?.allow)) {
    const allowList = filterNonEmptyStrings(options.allow);
    if (allowList.length === 0) return { servers: [], names: [] };
    allowSet = new Set(allowList);
  } else {
    allowSet = new Set(DEFAULT_MCP_FORWARD_ALLOW);
  }

  const targets = collectEligibleMcpEntries(entries, allowSet, new Set(filterNonEmptyStrings(options?.deny)), {
    includeRemote: true,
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
