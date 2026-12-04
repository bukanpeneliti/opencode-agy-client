import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CODE_MODE_TOOL_NAME = "opencode_execute";
export const CODE_MODE_SERVER_NAME = "opencode-code-mode";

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
}

const SERVER_PATH = fileURLToPath(new URL("./code-mode-mcp.mjs", import.meta.url));
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 512 * 1024;
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_TOOL_CALLS = 64;

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves a Node.js or Bun executable for the stdio MCP servers.
 *
 * Prefers OPENCODE_AGY_CLIENT_NODE_BIN, then PATH, then per-platform install locations,
 * and finally the current host executable when it is named as Node.js or Bun.
 * A compiled OpenCode host binary is not treated as a runtime.
 *
 * @param env Environment used for the override, PATH, and install locations.
 * @param platform Platform whose executable naming and fallbacks apply.
 * @returns Absolute path to the runtime executable.
 * @throws {Error} When OPENCODE_AGY_CLIENT_NODE_BIN is invalid or no runtime is found.
 */
export function resolveNodeBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const override = env.OPENCODE_AGY_CLIENT_NODE_BIN?.trim();
  if (override) {
    const resolved = path.resolve(override);
    if (!isExecutableFile(resolved, platform)) {
      throw new Error(`OPENCODE_AGY_CLIENT_NODE_BIN does not point to a Node.js or Bun executable: ${resolved}`);
    }
    return resolved;
  }

  const candidateGroups =
    platform === "win32"
      ? [
          ["node.exe", "node"],
          ["bun.exe", "bun"],
        ]
      : [["node"], ["bun"]];
  const rawPath = env.PATH ?? env.Path ?? "";
  for (const candidates of candidateGroups) {
    for (const directory of rawPath.split(path.delimiter)) {
      const dir = directory.trim().replace(/^"(.*)"$/, "$1");
      if (!dir) continue;
      for (const candidate of candidates) {
        const filePath = path.join(dir, candidate);
        if (isExecutableFile(filePath, platform)) return filePath;
      }
    }
  }

  const home = env.HOME || env.USERPROFILE || os.homedir();
  const fallbacks =
    platform === "win32"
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
    if (isExecutableFile(candidate, platform)) return candidate;
  }

  const execName = path.basename(process.execPath).toLowerCase();
  if (
    (execName === "node" || execName === "node.exe" || execName === "bun" || execName === "bun.exe") &&
    isExecutableFile(process.execPath, platform)
  ) {
    return process.execPath;
  }

  throw new Error(
    "Could not resolve a Node.js or Bun executable required by opencode-agy-client. Add Node.js or Bun to PATH or set OPENCODE_AGY_CLIENT_NODE_BIN.",
  );
}

function boundedInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/**
 * Builds the ACP stdio MCP server entry for one workspace.
 *
 * @param cwd Workspace root that the read-only tools may access.
 * @param options Code Mode enablement and resource limits.
 * @returns The ACP MCP server entry, or undefined when Code Mode is disabled.
 * @throws {Error} When the Node.js executable cannot be resolved.
 */
export function buildCodeModeMcpServer(
  cwd: string,
  options?: CodeModeOptions,
): AcpStdioMcpServer | undefined {
  if (options?.enabled === false) return undefined;
  if (!fs.existsSync(SERVER_PATH)) {
    throw new Error(`opencode-agy-client Code Mode MCP server is missing: ${SERVER_PATH}`);
  }
  return {
    name: CODE_MODE_SERVER_NAME,
    command: resolveNodeBinary(),
    args: [SERVER_PATH, "--stdio"],
    env: [
      { name: "OPENCODE_AGY_CLIENT_WORKSPACE_ROOT", value: path.resolve(cwd) },
      {
        name: "OPENCODE_AGY_CLIENT_CODE_MODE_TIMEOUT_MS",
        value: String(boundedInteger(options?.timeoutMs, DEFAULT_TIMEOUT_MS, 1_000, 120_000)),
      },
      {
        name: "OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES",
        value: String(
          boundedInteger(options?.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, 1_024, 8 * 1024 * 1024),
        ),
      },
      {
        name: "OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES",
        value: String(
          boundedInteger(options?.maxFileBytes, DEFAULT_MAX_FILE_BYTES, 1_024, 16 * 1024 * 1024),
        ),
      },
      {
        name: "OPENCODE_AGY_CLIENT_CODE_MODE_MAX_TOOL_CALLS",
        value: String(boundedInteger(options?.maxToolCalls, DEFAULT_MAX_TOOL_CALLS, 1, 256)),
      },
    ],
  };
}

const RESERVED_MCP_NAMES = new Set([CODE_MODE_SERVER_NAME, "opencode-delegate"]);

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
  const allowList = Array.isArray(options?.allow)
    ? options.allow.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    : [];
  if (options?.enabled !== true && allowList.length === 0) {
    return { servers: [], names: [] };
  }

  const allowSet = allowList.length > 0 ? new Set(allowList) : undefined;
  const denySet = new Set(
    Array.isArray(options?.deny)
      ? options.deny.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : [],
  );

  const servers: AcpMcpServer[] = [];
  const names: string[] = [];

  for (const [name, config] of entries) {
    if (typeof name !== "string" || !name || RESERVED_MCP_NAMES.has(name)) continue;
    if (denySet.has(name)) continue;
    if (allowSet && !allowSet.has(name)) continue;
    if (!config || typeof config !== "object" || config.disabled === true) continue;

    if (config.type === "local") {
      if (
        !Array.isArray(config.command) ||
        config.command.length === 0 ||
        !config.command.every((arg: unknown) => typeof arg === "string" && arg.length > 0)
      ) {
        continue;
      }
      const envEntries =
        config.environment && typeof config.environment === "object"
          ? Object.entries(config.environment).map(([k, v]) => ({
              name: k,
              value: String(v),
            }))
          : [];
      servers.push({
        type: "stdio",
        name,
        command: config.command[0],
        args: config.command.slice(1),
        env: envEntries,
      });
      names.push(name);
      continue;
    }

    if (config.type === "remote") {
      if (config.oauth && config.oauth !== false) continue;
      if (typeof config.url !== "string" || config.url.trim().length === 0) continue;
      const headerEntries =
        config.headers && typeof config.headers === "object"
          ? Object.entries(config.headers).map(([k, v]) => ({
              name: k,
              value: String(v),
            }))
          : [];
      servers.push({
        type: "http",
        name,
        url: config.url.trim(),
        headers: headerEntries,
      });
      names.push(name);
    }
  }

  return { servers, names };
}
