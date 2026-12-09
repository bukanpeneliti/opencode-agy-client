import os from "node:os";
import path from "node:path";
import { findExecutableInPath, isExecutableFile } from "./binary.js";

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
  readonly mcpAllowUnannotated?: readonly string[];
}

export interface NormalizedCodeModeOptions {
  readonly enabled: boolean;
  readonly mcpAllow: readonly string[];
  readonly mcpDeny: readonly string[];
  readonly mcpAllowUnannotated: readonly string[];
}

export type CodeModeProxiedMcpTarget =
  | {
      readonly type: "stdio";
      readonly name: string;
      readonly command: string;
      readonly args: readonly string[];
      readonly env: Readonly<Record<string, string>>;
      readonly startupTimeoutMs?: number;
    }
  | {
      readonly type: "http";
      readonly name: string;
      readonly url: string;
      readonly headers: Readonly<Record<string, string>>;
      readonly startupTimeoutMs?: number;
    };

export const CODE_MODE_TIMEOUT_MS = 120_000;
export const CODE_MODE_MAX_OUTPUT_BYTES = 512 * 1024;
export const CODE_MODE_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const CODE_MODE_MAX_TOOL_CALLS = 64;
const RESERVED_MCP_NAMES = new Set([CODE_MODE_SERVER_NAME, "opencode-code-mode", "opencode-subagent", "opencode-delegate"]);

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

/** Normalizes Code Mode enablement and host-side MCP allow/deny lists. */
export function normalizeCodeModeOptions(options?: CodeModeOptions): NormalizedCodeModeOptions {
  return {
    enabled: options?.enabled !== false,
    mcpAllow: Array.isArray(options?.mcpAllow) ? filterNonEmptyStrings(options.mcpAllow) : [...DEFAULT_CODE_MODE_MCP_ALLOW],
    mcpDeny: filterNonEmptyStrings(options?.mcpDeny),
    mcpAllowUnannotated: filterNonEmptyStrings(options?.mcpAllowUnannotated),
  };
}

function recordFromConfigMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) out[k] = String(v);
  return out;
}

function collectEligibleMcpEntries(
  entries: ReadonlyArray<readonly [string, any]>,
  allowSet: ReadonlySet<string> | undefined,
  denySet: ReadonlySet<string>,
  includeRemote: boolean,
): CodeModeProxiedMcpTarget[] {
  const targets: CodeModeProxiedMcpTarget[] = [];
  for (const [name, config] of entries) {
    if (typeof name !== "string" || !name || RESERVED_MCP_NAMES.has(name) || denySet.has(name)) continue;
    if (allowSet && !allowSet.has(name)) continue;
    if (!config || typeof config !== "object" || config.disabled === true) continue;

    const rawStartup = config.timeout?.startup;
    const startupTimeoutMs =
      typeof rawStartup === "number" && Number.isFinite(rawStartup) && rawStartup > 0
        ? Math.min(120_000, Math.max(1_000, Math.floor(rawStartup)))
        : undefined;

    if (config.type === "local") {
      if (!Array.isArray(config.command) || config.command.length === 0 || !config.command.every((a: unknown) => typeof a === "string" && a.length > 0)) {
        continue;
      }
      targets.push({
        type: "stdio",
        name,
        command: config.command[0],
        args: config.command.slice(1),
        env: recordFromConfigMap(config.environment),
        ...(startupTimeoutMs !== undefined ? { startupTimeoutMs } : {}),
      });
    } else if (includeRemote && config.type === "remote") {
      if ((config.oauth && config.oauth !== false) || typeof config.url !== "string" || !config.url.trim()) continue;
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(config.url.trim());
      } catch {
        continue;
      }
      const hostname = parsedUrl.hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
      const isLoopbackHttp =
        parsedUrl.protocol === "http:" && (hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1");
      if (parsedUrl.protocol !== "https:" && !isLoopbackHttp) continue;
      targets.push({
        type: "http",
        name,
        url: config.url.trim(),
        headers: recordFromConfigMap(config.headers),
        ...(startupTimeoutMs !== undefined ? { startupTimeoutMs } : {}),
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
  return collectEligibleMcpEntries(entries, new Set(normalized.mcpAllow), new Set(normalized.mcpDeny), false);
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

  const targets = collectEligibleMcpEntries(entries, allowSet, new Set(filterNonEmptyStrings(options?.deny)), true);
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
