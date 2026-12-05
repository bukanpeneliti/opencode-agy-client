import os from "node:os";
import path from "node:path";
import { findExecutableInPath, isExecutableFile } from "./binary.js";

export const CODE_MODE_SERVER_NAME = "code";
export const CODE_MODE_TOOL_NAME = "execute";
export const DEFAULT_CODE_MODE_MCP_ALLOW = ["onesearch", "osm-mcp-server", "firecrawl"] as const;
export const DEFAULT_MCP_FORWARD_ALLOW = ["browse"] as const;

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
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly maxFileBytes?: number;
  readonly maxToolCalls?: number;
  readonly mcpAllow?: readonly string[];
  readonly mcpDeny?: readonly string[];
  readonly requireReadOnlyAnnotation?: boolean;
  readonly toolAllow?: Readonly<Record<string, readonly string[]>>;
  readonly toolDeny?: Readonly<Record<string, readonly string[]>>;
}

export interface NormalizedCodeModeOptions {
  readonly enabled: boolean;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly maxFileBytes: number;
  readonly maxToolCalls: number;
  readonly mcpAllow: readonly string[];
  readonly mcpDeny: readonly string[];
  readonly requireReadOnlyAnnotation: boolean;
  readonly toolAllow: Readonly<Record<string, readonly string[]>>;
  readonly toolDeny: Readonly<Record<string, readonly string[]>>;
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

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 512 * 1024;
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_TOOL_CALLS = 64;

const nodeBinaryCache = new Map<string, string>();

function cacheNodeBinary(key: string, value: string): string {
  if (nodeBinaryCache.size >= 8) nodeBinaryCache.clear();
  nodeBinaryCache.set(key, value);
  return value;
}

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

  const rawPath = env.PATH ?? env.Path ?? "";
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const pf = env.ProgramFiles || env.PROGRAMFILES || "";
  const cacheKey = `${platform}\0${rawPath}\0${pf}\0${env.LOCALAPPDATA ?? ""}\0${home}`;
  const cached = nodeBinaryCache.get(cacheKey);
  if (cached) return cached;

  const candidateGroups = isWin
    ? [
        ["node.exe", "node"],
        ["bun.exe", "bun"],
      ]
    : [["node"], ["bun"]];
  for (const candidates of candidateGroups) {
    const match = findExecutableInPath(candidates, env, isWin);
    if (match) return cacheNodeBinary(cacheKey, match);
  }

  const fallbacks = isWin
    ? [
        ...(env.ProgramFiles || env.PROGRAMFILES
          ? [path.join(env.ProgramFiles ?? env.PROGRAMFILES!, "nodejs", "node.exe")]
          : []),
        ...(env["ProgramFiles(x86)"] || env["PROGRAMFILES(X86)"]
          ? [
              path.join(
                env["ProgramFiles(x86)"] ?? env["PROGRAMFILES(X86)"]!,
                "nodejs",
                "node.exe",
              ),
            ]
          : []),
        ...(env.LOCALAPPDATA
          ? [path.join(env.LOCALAPPDATA, "Programs", "nodejs", "node.exe")]
          : []),
        ...(home ? [path.join(home, ".local", "bin", "node.exe")] : []),
        ...(home ? [path.join(home, ".bun", "bin", "bun.exe")] : []),
      ]
    : [
        ...(home ? [path.join(home, ".local", "bin", "node")] : []),
        ...(home ? [path.join(home, ".volta", "bin", "node")] : []),
        ...(home ? [path.join(home, ".asdf", "shims", "node")] : []),
        ...(home ? [path.join(home, ".bun", "bin", "bun")] : []),
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
        "/usr/bin/node",
        "/opt/homebrew/bin/bun",
        "/usr/local/bin/bun",
        "/usr/bin/bun",
      ];

  for (const candidate of fallbacks) {
    if (isExecutableFile(candidate, isWin)) return cacheNodeBinary(cacheKey, candidate);
  }

  const execName = path.basename(process.execPath).toLowerCase();
  if (
    (execName === "node" || execName === "node.exe" || execName === "bun" || execName === "bun.exe") &&
    isExecutableFile(process.execPath, isWin)
  ) {
    return cacheNodeBinary(cacheKey, process.execPath);
  }

  throw new Error(
    "Could not resolve a Node.js or Bun executable required by opencode-agy-client. Add Node.js or Bun to PATH or set OPENCODE_AGY_CLIENT_NODE_BIN.",
  );
}

function boundedInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function filterNonEmptyStrings(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeServerToolMap(raw: unknown): Record<string, readonly string[]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, readonly string[]> = {};
  for (const [serverName, tools] of Object.entries(raw)) {
    const trimmedServer = serverName.trim();
    if (!trimmedServer) continue;
    const filtered = filterNonEmptyStrings(tools);
    if (filtered.length > 0) {
      out[trimmedServer] = filtered;
    }
  }
  return out;
}

/**
 * Normalizes Code Mode enablement, resource bounds, and host-side MCP allow/deny lists.
 */
export function normalizeCodeModeOptions(options?: CodeModeOptions): NormalizedCodeModeOptions {
  const mcpAllow = Array.isArray(options?.mcpAllow)
    ? filterNonEmptyStrings(options.mcpAllow)
    : [...DEFAULT_CODE_MODE_MCP_ALLOW];
  const mcpDeny = filterNonEmptyStrings(options?.mcpDeny);
  return {
    enabled: options?.enabled !== false,
    timeoutMs: boundedInteger(options?.timeoutMs, DEFAULT_TIMEOUT_MS, 1_000, 120_000),
    maxOutputBytes: boundedInteger(
      options?.maxOutputBytes,
      DEFAULT_MAX_OUTPUT_BYTES,
      1_024,
      8 * 1024 * 1024,
    ),
    maxFileBytes: boundedInteger(
      options?.maxFileBytes,
      DEFAULT_MAX_FILE_BYTES,
      1_024,
      16 * 1024 * 1024,
    ),
    maxToolCalls: boundedInteger(options?.maxToolCalls, DEFAULT_MAX_TOOL_CALLS, 1, 256),
    mcpAllow,
    mcpDeny,
    requireReadOnlyAnnotation: options?.requireReadOnlyAnnotation === true,
    toolAllow: normalizeServerToolMap(options?.toolAllow),
    toolDeny: normalizeServerToolMap(options?.toolDeny),
  };
}

const RESERVED_MCP_NAMES = new Set([CODE_MODE_SERVER_NAME, "opencode-code-mode", "opencode-delegate"]);

function recordFromConfigMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    out[k] = String(v);
  }
  return out;
}

function collectEligibleMcpEntries(
  entries: ReadonlyArray<readonly [string, any]>,
  allowSet: ReadonlySet<string> | undefined,
  denySet: ReadonlySet<string>,
): CodeModeProxiedMcpTarget[] {
  const targets: CodeModeProxiedMcpTarget[] = [];
  for (const [name, config] of entries) {
    if (typeof name !== "string" || !name || RESERVED_MCP_NAMES.has(name)) continue;
    if (denySet.has(name)) continue;
    if (allowSet && !allowSet.has(name)) continue;
    if (!config || typeof config !== "object" || config.disabled === true) continue;

    const rawStartup = config.timeout?.startup;
    const startupTimeoutMs =
      typeof rawStartup === "number" && Number.isFinite(rawStartup) && rawStartup > 0
        ? Math.min(120_000, Math.max(1_000, Math.floor(rawStartup)))
        : undefined;

    if (config.type === "local") {
      if (
        !Array.isArray(config.command) ||
        config.command.length === 0 ||
        !config.command.every((arg: unknown) => typeof arg === "string" && arg.length > 0)
      ) {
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
      continue;
    }

    if (config.type === "remote") {
      if (config.oauth && config.oauth !== false) continue;
      if (typeof config.url !== "string" || config.url.trim().length === 0) continue;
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

/**
 * Resolves allowlisted OpenCode MCP servers eligible for host-side read-only Code Mode proxying.
 */
export function resolveCodeModeMcpTargets(
  entries: ReadonlyArray<readonly [string, any]>,
  options?: CodeModeOptions,
): CodeModeProxiedMcpTarget[] {
  const normalized = normalizeCodeModeOptions(options);
  if (!normalized.enabled || normalized.mcpAllow.length === 0) return [];
  return collectEligibleMcpEntries(
    entries,
    new Set(normalized.mcpAllow),
    new Set(normalized.mcpDeny),
  );
}

/**
 * Converts opt-in OpenCode MCP server configurations into ACP stdio or HTTP server entries.
 *
 * @param entries Registered OpenCode MCP `[name, config]` pairs.
 * @param options Opt-in allow/deny controls for forwarded MCP servers.
 * @returns Forwarded ACP MCP entries and their server names.
 */
export function buildForwardedMcpServers(
  entries: ReadonlyArray<readonly [string, any]>,
  options?: McpForwardOptions,
): { readonly servers: AcpMcpServer[]; readonly names: string[] } {
  if (options?.enabled === false) {
    return { servers: [], names: [] };
  }

  let allowSet: ReadonlySet<string> | undefined;
  if (Array.isArray(options?.allow)) {
    const allowList = filterNonEmptyStrings(options.allow);
    if (allowList.length === 0) {
      return { servers: [], names: [] };
    }
    allowSet = new Set(allowList);
  } else if (options?.enabled === true) {
    allowSet = undefined;
  } else {
    allowSet = new Set(DEFAULT_MCP_FORWARD_ALLOW);
  }

  const denySet = new Set(filterNonEmptyStrings(options?.deny));
  const targets = collectEligibleMcpEntries(entries, allowSet, denySet);

  const servers: AcpMcpServer[] = targets.map((target) =>
    target.type === "stdio"
      ? {
          type: "stdio",
          name: target.name,
          command: target.command,
          args: target.args,
          env: Object.entries(target.env).map(([name, value]) => ({ name, value })),
        }
      : {
          type: "http",
          name: target.name,
          url: target.url,
          headers: Object.entries(target.headers).map(([name, value]) => ({ name, value })),
        },
  );
  const names = targets.map((t) => t.name);
  return { servers, names };
}
