import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { terminateProcessTree } from "./binary.js";
import {
  CODE_MODE_SERVER_NAME,
  CODE_MODE_TOOL_NAME,
  normalizeCodeModeOptions,
  resolveCodeModeMcpTargets,
  resolveNodeBinary,
  type AcpHttpMcpServer,
  type CodeModeOptions,
  type CodeModeProxiedMcpTarget,
  type NormalizedCodeModeOptions,
} from "./code-mode-config.js";
import {
  LoopbackMcpHttpServer,
  RpcError,
  createNdjsonLineParser,
  dispatchBaseMcpMethod,
  sha256,
  wrapMcpResult,
  type McpSessionCapability,
} from "./mcp-http.js";
import { buildSanitizedEnv, scrubSecrets } from "./security.mjs";

const WORKER_PATH = fileURLToPath(new URL("./code-mode-mcp.mjs", import.meta.url));
const HOST_VERSION = "0.2.0";
const MAX_HTTP_BODY_BYTES = 4 * 1024 * 1024;
const MAX_CONCURRENT_EXECUTIONS = 4;
const MAX_SEARCH_RESULTS = 50;
const MAX_STANDBY_WORKERS = 2;
const MCP_IDLE_TIMEOUT_MS = 5 * 60_000;
const STANDBY_IDLE_TIMEOUT_MS = 2 * 60_000;
const REAPER_INTERVAL_MS = 60_000;
const MCP_CATALOG_CACHE_KEY = "opencode-agy-client:code-mode-mcp-catalog:v2";
const MCP_CATALOG_TTL_MS = 24 * 60 * 60 * 1000;

const MUTATING_MCP_TOOL_PATTERN =
  /(?:^|_|-)(?:create|delete|remove|update|write|edit|patch|save|run|interact|stop|feedback|set|put|post|send|execute|eval|click|fill|press|navigate|upload|deploy|install|kill|cancel|reset|clear|drop|modify|agent|crawl|submit|start|launch|trigger|schedule|import|export|sync|publish|login|auth)(?:$|_|-)/i;

export interface CodeModeStorage {
  get(key: string): Promise<any>;
  set(key: string, value: any): Promise<void>;
  remove(key: string): Promise<void>;
}

interface SessionCapability extends McpSessionCapability {
  cwd: string;
}

interface McpToolRecord {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

interface CachedMcpCatalogEntry {
  readonly signature: string;
  readonly updatedAt: number;
  readonly tools: readonly McpToolRecord[];
}

interface ProxiedMcpConnection {
  readonly target: CodeModeProxiedMcpTarget;
  readonly tools: readonly McpToolRecord[];
  readonly allowedNames: ReadonlySet<string>;
  lastUsedAt: number;
  callTool(toolName: string, args: unknown, timeoutMs: number): Promise<unknown>;
  close(): Promise<void>;
}

interface StandbyWorkerEntry {
  readonly child: ChildProcessWithoutNullStreams;
  readonly cwd: string;
  readonly createdAt: number;
  readonly onStandbyExit: () => void;
}

function formatError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return scrubSecrets(message).slice(0, 4_000);
}

function targetSignature(
  target: CodeModeProxiedMcpTarget,
  limits: NormalizedCodeModeOptions,
): string {
  const base =
    target.type === "stdio"
      ? `stdio:${target.command}\0${target.args.join("\0")}`
      : `http:${target.url}`;
  const allowList = limits.toolAllow[target.name]?.join(",") ?? "";
  const denyList = limits.toolDeny[target.name]?.join(",") ?? "";
  const raw = `${base}\0ro=${limits.requireReadOnlyAnnotation ? "1" : "0"}\0allow=${allowList}\0deny=${denyList}`;
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

function describeSchemaType(def: any): string {
  if (!def || typeof def !== "object") return "unknown";
  if (Array.isArray(def.enum) && def.enum.length > 0) {
    return `enum(${def.enum.slice(0, 5).map((v: unknown) => JSON.stringify(v)).join("|")}${def.enum.length > 5 ? "|..." : ""})`;
  }
  if (Array.isArray(def.type)) return def.type.join(" | ");
  if (def.type === "array") {
    return def.items ? `array<${describeSchemaType(def.items)}>` : "array";
  }
  if (Array.isArray(def.anyOf)) return def.anyOf.slice(0, 3).map(describeSchemaType).join(" | ");
  if (Array.isArray(def.oneOf)) return def.oneOf.slice(0, 3).map(describeSchemaType).join(" | ");
  return typeof def.type === "string" ? def.type : "any";
}

function summarizeInputSchema(schema: Record<string, unknown>): Record<string, string> {
  const props = schema?.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return {};
  const required = new Set(
    Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === "string") : [],
  );
  const out: Record<string, string> = {};
  for (const [key, def] of Object.entries(props)) {
    const typeLabel = describeSchemaType(def);
    out[key] = required.has(key) ? `${typeLabel} (required)` : typeLabel;
  }
  return out;
}

export interface ReadOnlyToolFilterOptions {
  readonly requireReadOnlyAnnotation?: boolean;
  readonly allow?: ReadonlySet<string>;
  readonly deny?: ReadonlySet<string>;
}

/**
 * Determines whether an upstream MCP tool descriptor is safe for read-only Code Mode exposure.
 */
export function isReadOnlyMcpTool(
  tool: {
    readonly name?: unknown;
    readonly annotations?: {
      readonly readOnlyHint?: unknown;
      readonly destructiveHint?: unknown;
    };
  },
  options?: ReadOnlyToolFilterOptions,
): boolean {
  const name = typeof tool?.name === "string" ? tool.name.trim() : "";
  if (!name) return false;
  if (options?.deny?.has(name)) return false;
  if (tool.annotations?.destructiveHint === true) return false;
  if (options?.allow && options.allow.size > 0) {
    return options.allow.has(name);
  }
  if (tool.annotations?.readOnlyHint === false) return false;
  if (MUTATING_MCP_TOOL_PATTERN.test(name)) return false;
  if (options?.requireReadOnlyAnnotation === true) {
    return tool.annotations?.readOnlyHint === true;
  }
  return true;
}

function buildToolFilterOptions(
  serverName: string,
  limits: NormalizedCodeModeOptions,
): ReadOnlyToolFilterOptions {
  const allowArr = limits.toolAllow[serverName];
  const denyArr = limits.toolDeny[serverName];
  return {
    requireReadOnlyAnnotation: limits.requireReadOnlyAnnotation,
    ...(allowArr && allowArr.length > 0 ? { allow: new Set(allowArr) } : {}),
    ...(denyArr && denyArr.length > 0 ? { deny: new Set(denyArr) } : {}),
  };
}

function buildWorkerEnv(cwd: string, limits: NormalizedCodeModeOptions): Record<string, string> {
  return buildSanitizedEnv(process.env, {
    OPENCODE_AGY_CLIENT_WORKSPACE_ROOT: path.resolve(cwd),
    OPENCODE_AGY_CLIENT_CODE_MODE_TIMEOUT_MS: String(limits.timeoutMs),
    OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES: String(limits.maxOutputBytes),
    OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES: String(limits.maxFileBytes),
    OPENCODE_AGY_CLIENT_CODE_MODE_MAX_TOOL_CALLS: String(limits.maxToolCalls),
  });
}

function extractMcpCallResultValue(rawResult: any): unknown {
  const content = Array.isArray(rawResult?.content) ? rawResult.content : [];
  const texts: string[] = [];
  for (const item of content) {
    if (item?.type === "text" && typeof item.text === "string") {
      texts.push(item.text);
    } else if (item !== undefined) {
      texts.push(JSON.stringify(item));
    }
  }
  const combined = scrubSecrets(texts.join("\n"));
  if (rawResult?.isError === true) {
    throw new Error(combined || "MCP tool returned an error");
  }
  if (rawResult?.structuredContent !== undefined) {
    const serialized = scrubSecrets(JSON.stringify(rawResult.structuredContent));
    return JSON.parse(serialized);
  }
  if (texts.length === 1) {
    const trimmed = combined.trim();
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        return JSON.parse(trimmed);
      } catch {}
    }
  }
  return combined;
}

function normalizeToolsList(
  rawTools: unknown,
  filterOptions?: ReadOnlyToolFilterOptions,
): {
  readonly tools: McpToolRecord[];
  readonly allowedNames: Set<string>;
} {
  const list = Array.isArray(rawTools) ? rawTools : [];
  const tools: McpToolRecord[] = [];
  const allowedNames = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== "object" || !isReadOnlyMcpTool(item as any, filterOptions)) continue;
    const name = String((item as any).name).trim();
    if (allowedNames.has(name)) continue;
    allowedNames.add(name);
    const desc =
      typeof (item as any).description === "string"
        ? scrubSecrets((item as any).description).slice(0, 1_500)
        : "";
    const schema =
      (item as any).inputSchema && typeof (item as any).inputSchema === "object"
        ? { ...((item as any).inputSchema as Record<string, unknown>) }
        : { type: "object", properties: {} };
    delete schema.$schema;
    tools.push({ name, description: desc, inputSchema: schema });
  }
  return { tools, allowedNames };
}

function resolveStdioSpawn(
  command: string,
  args: readonly string[],
): { readonly command: string; readonly args: readonly string[] } {
  if (process.platform === "win32") {
    const base = path.basename(command).toLowerCase();
    if (base === "npx" || base === "npx.cmd") {
      try {
        const nodeBin = resolveNodeBinary();
        const npxCli = path.join(path.dirname(nodeBin), "node_modules", "npm", "bin", "npx-cli.js");
        if (fs.existsSync(npxCli)) {
          return { command: nodeBin, args: [npxCli, ...args] };
        }
      } catch {}
    }
  }
  return { command, args };
}

async function readResponseTextBounded(
  res: Response,
  maxBytes: number,
  serverName: string,
): Promise<string> {
  const rawLength = res.headers.get("content-length");
  if (rawLength !== null) {
    const parsedLength = Number(rawLength);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`MCP server "${serverName}" response exceeded ${maxBytes}-byte limit`);
    }
  }
  const reader = res.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder("utf8");
  const chunks: string[] = [];
  let received = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        chunks.push(decoder.decode());
        break;
      }
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`MCP server "${serverName}" response exceeded ${maxBytes}-byte limit`);
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
  } finally {
    reader.releaseLock();
  }
  return chunks.join("");
}

class StdioMcpProxyClient implements ProxiedMcpConnection {
  private readonly pending = new Map<
    number,
    {
      readonly resolve: (val: unknown) => void;
      readonly reject: (err: Error) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();
  private nextId = 1;
  private stderrTail = "";
  private closed = false;
  lastUsedAt = Date.now();
  tools: readonly McpToolRecord[] = [];
  allowedNames: ReadonlySet<string> = new Set();

  private constructor(
    readonly target: Extract<CodeModeProxiedMcpTarget, { type: "stdio" }>,
    private readonly proc: ChildProcessWithoutNullStreams,
    maxTransportBytes: number,
    onExit: () => void,
  ) {
    proc.stdin.on("error", () => {});
    const rejectAll = (reason: string) => {
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
      }
      this.pending.clear();
    };
    const parser = createNdjsonLineParser(
      (line) => {
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (msg?.id === undefined || msg?.id === null) return;
        const entry = this.pending.get(Number(msg.id));
        if (!entry) return;
        this.pending.delete(Number(msg.id));
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(String(msg.error?.message ?? "MCP error")));
        } else {
          entry.resolve(msg.result);
        }
      },
      {
        maxBytes: maxTransportBytes,
        onOverflow: () => {
          this.closed = true;
          rejectAll(`MCP server "${target.name}" response exceeded ${maxTransportBytes}-byte limit`);
          void terminateProcessTree(proc, 0);
          onExit();
        },
      },
    );

    proc.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = `${this.stderrTail}${chunk.toString("utf8")}`.slice(-4_000);
    });
    proc.stdout.on("data", (chunk: Buffer) => parser.push(chunk));
    proc.on("error", (err) => {
      this.closed = true;
      rejectAll(`${target.name} process error: ${err.message}`);
      onExit();
    });
    proc.on("exit", (code, signal) => {
      this.closed = true;
      const tail = this.stderrTail.trim().split("\n").at(-1);
      rejectAll(`${target.name} exited (code=${code}, signal=${signal})${tail ? `: ${tail}` : ""}`);
      onExit();
    });
  }

  private request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (this.closed || !this.proc.stdin.writable) {
      return Promise.reject(new Error(`MCP server "${this.target.name}" is closed`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request ${this.target.name}.${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  static async connect(
    target: Extract<CodeModeProxiedMcpTarget, { type: "stdio" }>,
    defaultCwd: string,
    maxTransportBytes: number,
    filterOptions: ReadOnlyToolFilterOptions,
    onExit: (client: StdioMcpProxyClient) => void,
  ): Promise<StdioMcpProxyClient> {
    const resolved = resolveStdioSpawn(target.command, target.args);
    const proc = spawn(resolved.command, [...resolved.args], {
      cwd: defaultCwd,
      windowsHide: true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...target.env },
    });
    const client = new StdioMcpProxyClient(target, proc, maxTransportBytes, () => onExit(client));
    try {
      const startupTimeout = target.startupTimeoutMs ?? 30_000;
      await client.request(
        "initialize",
        {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "opencode-agy-client-code-mode", version: HOST_VERSION },
        },
        startupTimeout,
      );
      if (proc.stdin.writable && !client.closed) {
        proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      }
      const listed = (await client.request("tools/list", {}, startupTimeout)) as { readonly tools?: unknown };
      const normalized = normalizeToolsList(listed?.tools, filterOptions);
      client.tools = normalized.tools;
      client.allowedNames = normalized.allowedNames;
      client.lastUsedAt = Date.now();
      return client;
    } catch (error) {
      await terminateProcessTree(proc, 0).catch(() => {});
      throw error;
    }
  }

  async callTool(toolName: string, args: unknown, timeoutMs: number): Promise<unknown> {
    this.lastUsedAt = Date.now();
    const rawResult = await this.request("tools/call", { name: toolName, arguments: args ?? {} }, timeoutMs);
    this.lastUsedAt = Date.now();
    return extractMcpCallResultValue(rawResult);
  }

  async close(): Promise<void> {
    this.closed = true;
    await terminateProcessTree(this.proc, 250).catch(() => {});
  }
}

class HttpMcpProxyClient implements ProxiedMcpConnection {
  private nextId = 1;
  private mcpSessionId?: string;
  lastUsedAt = Date.now();

  private constructor(
    readonly target: Extract<CodeModeProxiedMcpTarget, { type: "http" }>,
    private readonly maxTransportBytes: number,
    readonly tools: readonly McpToolRecord[],
    readonly allowedNames: ReadonlySet<string>,
    mcpSessionId?: string,
  ) {
    this.mcpSessionId = mcpSessionId;
  }

  private async notify(method: string, params: unknown, timeoutMs: number): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...this.target.headers,
      };
      if (this.mcpSessionId) {
        headers["mcp-session-id"] = this.mcpSessionId;
      }
      const res = await fetch(this.target.url, {
        method: "POST",
        headers,
        body: JSON.stringify(
          params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params },
        ),
        signal: controller.signal,
      });
      const sid = res.headers.get("mcp-session-id");
      if (sid) this.mcpSessionId = sid;
      await res.body?.cancel().catch(() => {});
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} from MCP server "${this.target.name}" on ${method}`);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private async rpc(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    const id = this.nextId++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...this.target.headers,
      };
      if (this.mcpSessionId) {
        headers["mcp-session-id"] = this.mcpSessionId;
      }
      const res = await fetch(this.target.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: controller.signal,
      });
      const sid = res.headers.get("mcp-session-id");
      if (sid) this.mcpSessionId = sid;
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`HTTP ${res.status} from MCP server "${this.target.name}"`);
      }
      const ctype = res.headers.get("content-type") ?? "";
      const bodyText = await readResponseTextBounded(res, this.maxTransportBytes, this.target.name);
      let payload: any;
      if (/text\/event-stream/i.test(ctype)) {
        for (const chunk of bodyText.split(/\r?\n\r?\n/)) {
          const dataLines = chunk
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .join("\n");
          if (!dataLines || dataLines === "[DONE]") continue;
          try {
            const parsed = JSON.parse(dataLines);
            if (parsed?.id === id || (payload === undefined && ("result" in parsed || "error" in parsed))) {
              payload = parsed;
            }
          } catch {}
        }
      } else {
        payload = JSON.parse(bodyText);
      }
      if (!payload || typeof payload !== "object") {
        throw new Error(`Invalid JSON-RPC response from "${this.target.name}"`);
      }
      if (payload.error) {
        throw new Error(String(payload.error?.message ?? "MCP HTTP error"));
      }
      return payload.result;
    } finally {
      clearTimeout(timer);
    }
  }

  static async connect(
    target: Extract<CodeModeProxiedMcpTarget, { type: "http" }>,
    maxTransportBytes: number,
    filterOptions: ReadOnlyToolFilterOptions,
  ): Promise<HttpMcpProxyClient> {
    const client = new HttpMcpProxyClient(target, maxTransportBytes, [], new Set());
    const startupTimeout = target.startupTimeoutMs ?? 20_000;
    await client.rpc(
      "initialize",
      {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "opencode-agy-client-code-mode", version: HOST_VERSION },
      },
      startupTimeout,
    );
    await client.notify("notifications/initialized", undefined, startupTimeout);
    const listed = (await client.rpc("tools/list", {}, startupTimeout)) as { readonly tools?: unknown };
    const normalized = normalizeToolsList(listed?.tools, filterOptions);
    return new HttpMcpProxyClient(
      target,
      maxTransportBytes,
      normalized.tools,
      normalized.allowedNames,
      client.mcpSessionId,
    );
  }

  async callTool(toolName: string, args: unknown, timeoutMs: number): Promise<unknown> {
    this.lastUsedAt = Date.now();
    const rawResult = await this.rpc("tools/call", { name: toolName, arguments: args ?? {} }, timeoutMs);
    this.lastUsedAt = Date.now();
    return extractMcpCallResultValue(rawResult);
  }

  async close(): Promise<void> {}
}

/**
 * Serves read-only Code Mode over a lazy loopback HTTP MCP endpoint, executes
 * scripts in isolated single-use Node workers (with optional idle warm standby),
 * and caches/proxies allowlisted read-only OpenCode MCP tools host-side.
 */
export class CodeModeHost {
  private readonly limits: NormalizedCodeModeOptions;
  private readonly server: LoopbackMcpHttpServer<SessionCapability>;
  private readonly activeWorkers = new Map<string, Set<ChildProcess>>();
  private readonly standbyWorkers = new Map<string, StandbyWorkerEntry>();
  private activeExecutions = 0;
  private readonly executionWaiters: Array<() => void> = [];
  private readonly proxiedClients = new Map<string, ProxiedMcpConnection>();
  private readonly proxiedConnectLocks = new Map<string, Promise<ProxiedMcpConnection>>();
  private catalogCache: Record<string, CachedMcpCatalogEntry> = {};
  private catalogLoaded = false;
  private catalogLoadPromise?: Promise<void>;
  private reaperTimer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly defaultCwd: string,
    rawOptions: CodeModeOptions | undefined,
    private readonly getOpenCodeMcpServers: () => ReadonlyArray<readonly [string, any]>,
    private readonly storage?: CodeModeStorage,
  ) {
    this.limits = normalizeCodeModeOptions(rawOptions);
    this.server = new LoopbackMcpHttpServer<SessionCapability>({
      label: "CodeModeHost",
      maxBodyBytes: MAX_HTTP_BODY_BYTES,
      formatError,
      onRpc: (cap, message, signal) => this.handleRpc(cap, message, signal),
    });
    this.reaperTimer = setInterval(() => {
      void this.reapIdleResources();
    }, REAPER_INTERVAL_MS);
    this.reaperTimer.unref?.();
  }

  get isEnabled(): boolean {
    return this.limits.enabled;
  }

  getProxiedMcpNames(): string[] {
    if (!this.limits.enabled) return [];
    return resolveCodeModeMcpTargets(this.getOpenCodeMcpServers(), this.limits).map((t) => t.name);
  }

  getDiagnostics(): {
    readonly cachedMcps: string[];
    readonly connectedMcps: string[];
    readonly standbyWorkers: number;
    readonly activeExecutions: number;
  } {
    return {
      cachedMcps: Object.keys(this.catalogCache),
      connectedMcps: [...this.proxiedClients.keys()],
      standbyWorkers: this.standbyWorkers.size,
      activeExecutions: this.activeExecutions,
    };
  }

  async clearMcpCatalogCache(): Promise<void> {
    this.catalogCache = {};
    this.catalogLoaded = false;
    this.catalogLoadPromise = undefined;
    if (this.storage) {
      await this.storage.remove(MCP_CATALOG_CACHE_KEY).catch(() => {});
    }
  }

  private resolveMcpTargets(): CodeModeProxiedMcpTarget[] {
    return resolveCodeModeMcpTargets(this.getOpenCodeMcpServers(), this.limits);
  }

  private async loadCatalogCache(): Promise<void> {
    if (this.catalogLoaded || !this.storage) {
      this.catalogLoaded = true;
      return;
    }
    if (this.catalogLoadPromise) return this.catalogLoadPromise;
    this.catalogLoadPromise = (async () => {
      try {
        const raw = await this.storage!.get(MCP_CATALOG_CACHE_KEY);
        if (raw && typeof raw === "object" && !Array.isArray(raw) && raw.servers && typeof raw.servers === "object") {
          const loaded: Record<string, CachedMcpCatalogEntry> = {};
          for (const [name, entry] of Object.entries(raw.servers as Record<string, any>)) {
            if (
              entry &&
              typeof entry.signature === "string" &&
              typeof entry.updatedAt === "number" &&
              Array.isArray(entry.tools)
            ) {
              loaded[name] = {
                signature: entry.signature,
                updatedAt: entry.updatedAt,
                tools: normalizeToolsList(entry.tools, buildToolFilterOptions(name, this.limits)).tools,
              };
            }
          }
          this.catalogCache = loaded;
        }
      } catch {}
      this.catalogLoaded = true;
    })().finally(() => {
      this.catalogLoadPromise = undefined;
    });
    return this.catalogLoadPromise;
  }

  private async saveCatalogCacheEntry(
    target: CodeModeProxiedMcpTarget,
    tools: readonly McpToolRecord[],
  ): Promise<void> {
    const existing = this.catalogCache[target.name];
    const sig = targetSignature(target, this.limits);
    if (
      existing &&
      existing.signature === sig &&
      Date.now() - existing.updatedAt < 60_000 &&
      existing.tools.length === tools.length
    ) {
      return;
    }
    this.catalogCache[target.name] = {
      signature: sig,
      updatedAt: Date.now(),
      tools,
    };
    if (!this.storage) return;
    await this.storage
      .set(MCP_CATALOG_CACHE_KEY, { version: 1, servers: this.catalogCache })
      .catch(() => {});
  }

  private getFreshCachedTools(target: CodeModeProxiedMcpTarget): readonly McpToolRecord[] | undefined {
    const entry = this.catalogCache[target.name];
    if (!entry) return undefined;
    if (entry.signature !== targetSignature(target, this.limits)) return undefined;
    if (Date.now() - entry.updatedAt > MCP_CATALOG_TTL_MS) return undefined;
    return entry.tools;
  }

  private async reapIdleResources(): Promise<void> {
    if (this.server.disposed) return;
    const now = Date.now();
    for (const [name, client] of this.proxiedClients) {
      if (now - client.lastUsedAt >= MCP_IDLE_TIMEOUT_MS) {
        this.proxiedClients.delete(name);
        void client.close().catch(() => {});
      }
    }
    for (const [sessionID, entry] of this.standbyWorkers) {
      if (
        now - entry.createdAt >= STANDBY_IDLE_TIMEOUT_MS ||
        entry.child.exitCode !== null ||
        entry.child.signalCode !== null
      ) {
        this.standbyWorkers.delete(sessionID);
        entry.child.off("exit", entry.onStandbyExit);
        entry.child.off("error", entry.onStandbyExit);
        void terminateProcessTree(entry.child, 0).catch(() => {});
      }
    }
  }

  /**
   * Registers a session capability and returns the HTTP MCP entry for `agy acp`.
   */
  async buildMcpServer(sessionID: string, cwd: string): Promise<AcpHttpMcpServer | undefined> {
    if (!this.limits.enabled) return undefined;
    if (!fs.existsSync(WORKER_PATH)) {
      throw new Error(`opencode-agy-client Code Mode worker is missing: ${WORKER_PATH}`);
    }
    resolveNodeBinary();
    await this.server.ensureStarted();
    const existing = this.server.getCapability(sessionID);
    const token = existing?.token ?? crypto.randomBytes(24).toString("hex");
    const cap: SessionCapability = {
      sessionID,
      cwd: path.resolve(cwd),
      token,
      tokenHash: existing?.tokenHash ?? sha256(token),
    };
    this.server.setCapability(sessionID, cap);
    return {
      type: "http",
      name: CODE_MODE_SERVER_NAME,
      url: this.server.urlForSession(sessionID),
      headers: [{ name: "Authorization", value: `Bearer ${token}` }],
    };
  }

  private clearStandbyWorker(sessionID: string): Promise<void> | undefined {
    const entry = this.standbyWorkers.get(sessionID);
    if (!entry) return undefined;
    this.standbyWorkers.delete(sessionID);
    entry.child.off("exit", entry.onStandbyExit);
    entry.child.off("error", entry.onStandbyExit);
    return terminateProcessTree(entry.child, 0).catch(() => {});
  }

  async revokeSession(sessionID: string): Promise<void> {
    this.server.deleteCapability(sessionID);
    const kills: Promise<unknown>[] = [];
    const standbyKill = this.clearStandbyWorker(sessionID);
    if (standbyKill) kills.push(standbyKill);
    const workers = this.activeWorkers.get(sessionID);
    if (workers) {
      this.activeWorkers.delete(sessionID);
      for (const w of workers) kills.push(terminateProcessTree(w, 0));
    }
    if (kills.length > 0) await Promise.allSettled(kills);
  }

  async dispose(): Promise<void> {
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = undefined;
    }
    const allWorkers: ChildProcess[] = [];
    for (const set of this.activeWorkers.values()) {
      for (const w of set) allWorkers.push(w);
    }
    this.activeWorkers.clear();
    for (const entry of this.standbyWorkers.values()) {
      entry.child.off("exit", entry.onStandbyExit);
      entry.child.off("error", entry.onStandbyExit);
      allWorkers.push(entry.child);
    }
    this.standbyWorkers.clear();
    await Promise.allSettled(allWorkers.map((w) => terminateProcessTree(w, 0)));

    const clients = [...this.proxiedClients.values()];
    this.proxiedClients.clear();
    this.proxiedConnectLocks.clear();
    await Promise.allSettled(clients.map((c) => c.close()));

    await this.server.dispose();
  }

  private buildInstructions(proxiedNames: readonly string[]): string {
    const mcpLine =
      proxiedNames.length > 0
        ? ` Proxied read-only MCPs: ${proxiedNames.join(", ")}. Call await search({ query?, server?, tool?, includeSchema? }) then await tools.<server>.<tool>(args).`
        : "";
    return (
      `Use \`${CODE_MODE_TOOL_NAME}\` for multi-step read-only tasks (3+ file reads/searches with Promise.allSettled, filtering, or aggregation in JS) so one call replaces multiple turns.` +
      `${mcpLine} Return a compact JSON-serializable summary.`
    );
  }

  private buildToolDefinition(proxiedNames: readonly string[]) {
    const mcpDescription =
      proxiedNames.length > 0
        ? ` Proxied read-only MCP namespaces: ${proxiedNames.join(", ")}. Call await search({ query?, server?, tool?, includeSchema? }) (compact params by default; pass tool or includeSchema: true for full JSON Schema), then await tools.<server>.<tool>(input) (use bracket notation for hyphens, e.g. tools["osm-mcp-server"]).`
        : "";
    return {
      name: CODE_MODE_TOOL_NAME,
      title: "Code Mode",
      description:
        "Execute read-only JavaScript for batched file exploration, aggregation, and web/MCP lookup. Use `return` to produce a compact JSON-serializable value. " +
        "Workspace tools: await tools.read({ path, offset?, limit? }) -> { path, content, totalLines, truncated }; " +
        "await tools.glob({ pattern, path?, includeStats?, sortBy? }) -> { files, truncated }; " +
        "await tools.grep({ pattern, path?, include?, limit?, caseSensitive?, literal?, filesOnly?, contextLines?, maxMatchesPerFile? }) -> { matches | files, truncated }; " +
        "await tools.webfetch({ url, timeoutMs?, format?, maxChars? }) -> { url, status, contentType, content | json, truncated }." +
        `${mcpDescription} File access stays inside the workspace; shell, edit, write, process, credential, and session administration access are unavailable.`,
      inputSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          code: {
            type: "string",
            description:
              "JavaScript async body. Example: const { files } = await tools.glob({ pattern: '**/*.ts', path: 'src' }); " +
              "const first = files[0] ? await tools.read({ path: files[0], limit: 40 }) : null; return { count: files.length, first };",
          },
        },
        required: ["code"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      },
    };
  }

  private formatToolResult(payload: unknown, isError = false) {
    const text = JSON.stringify(payload);
    if (Buffer.byteLength(text, "utf8") > this.limits.maxOutputBytes) {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              error: `Code Mode result exceeds the ${this.limits.maxOutputBytes}-byte output limit`,
            }),
          },
        ],
        isError: true,
      };
    }
    return {
      content: [{ type: "text", text }],
      isError,
    };
  }

  private async getOrConnectProxiedClient(
    target: CodeModeProxiedMcpTarget,
  ): Promise<ProxiedMcpConnection> {
    const existing = this.proxiedClients.get(target.name);
    if (existing) {
      existing.lastUsedAt = Date.now();
      return existing;
    }

    const inflight = this.proxiedConnectLocks.get(target.name);
    if (inflight) return inflight;

    const connectPromise = (async () => {
      const maxTransportBytes = Math.max(this.limits.maxOutputBytes * 4, 4 * 1024 * 1024);
      const filterOptions = buildToolFilterOptions(target.name, this.limits);
      const client =
        target.type === "stdio"
          ? await StdioMcpProxyClient.connect(
              target,
              this.defaultCwd,
              maxTransportBytes,
              filterOptions,
              (exitedClient) => {
                if (this.proxiedClients.get(target.name) === exitedClient) {
                  this.proxiedClients.delete(target.name);
                }
              },
            )
          : await HttpMcpProxyClient.connect(target, maxTransportBytes, filterOptions);
      if (this.server.disposed) {
        await client.close();
        throw new Error("CodeModeHost disposed");
      }
      this.proxiedClients.set(target.name, client);
      void this.saveCatalogCacheEntry(target, client.tools);
      return client;
    })().finally(() => {
      this.proxiedConnectLocks.delete(target.name);
    });

    this.proxiedConnectLocks.set(target.name, connectPromise);
    return connectPromise;
  }

  private async handleProxiedSearch(input: {
    readonly query?: unknown;
    readonly server?: unknown;
    readonly tool?: unknown;
    readonly includeSchema?: unknown;
  }): Promise<Array<Record<string, unknown>>> {
    const targets = this.resolveMcpTargets();
    const serverFilter = typeof input.server === "string" ? input.server.trim() : "";
    const queryFilter = typeof input.query === "string" ? input.query.trim().toLowerCase() : "";
    const toolFilter = typeof input.tool === "string" ? input.tool.trim().toLowerCase() : "";
    const wantFullSchema = input.includeSchema === true || toolFilter.length > 0;

    const selectedTargets = serverFilter
      ? targets.filter((t) => t.name === serverFilter)
      : targets;
    if (serverFilter && selectedTargets.length === 0) {
      throw new Error(`Unknown or unpermitted MCP server: ${serverFilter}`);
    }

    await this.loadCatalogCache();

    const resolvedServers: Array<{ readonly server: string; readonly tools: readonly McpToolRecord[] }> = [];
    const needConnect: CodeModeProxiedMcpTarget[] = [];

    for (const target of selectedTargets) {
      const live = this.proxiedClients.get(target.name);
      if (live) {
        live.lastUsedAt = Date.now();
        resolvedServers.push({ server: target.name, tools: live.tools });
        continue;
      }
      const cached = this.getFreshCachedTools(target);
      if (cached) {
        resolvedServers.push({ server: target.name, tools: cached });
        continue;
      }
      needConnect.push(target);
    }

    const failures: Array<{ readonly server: string; readonly error: string }> = [];
    if (needConnect.length > 0) {
      const settled = await Promise.allSettled(
        needConnect.map(async (target) => {
          const client = await this.getOrConnectProxiedClient(target);
          return { server: target.name, tools: client.tools };
        }),
      );
      for (let i = 0; i < settled.length; i += 1) {
        const outcome = settled[i];
        const target = needConnect[i];
        if (outcome.status === "fulfilled") {
          resolvedServers.push(outcome.value);
        } else {
          failures.push({ server: target.name, error: formatError(outcome.reason) });
        }
      }
    }

    if (
      (selectedTargets.length === 1 && failures.length === 1) ||
      (failures.length > 0 && resolvedServers.length === 0)
    ) {
      throw new Error(failures.map((f) => `MCP server "${f.server}" failed: ${f.error}`).join("; "));
    }

    const results: Array<Record<string, unknown>> = [];
    for (const { server, tools } of resolvedServers) {
      for (const tool of tools) {
        if (toolFilter && !tool.name.toLowerCase().includes(toolFilter)) continue;
        if (queryFilter) {
          const hay = `${server} ${tool.name} ${tool.description}`.toLowerCase();
          if (!hay.includes(queryFilter)) continue;
        }
        results.push(
          wantFullSchema
            ? {
                server,
                tool: tool.name,
                description: tool.description,
                inputSchema: tool.inputSchema,
              }
            : {
                server,
                tool: tool.name,
                description: tool.description,
                params: summarizeInputSchema(tool.inputSchema),
              },
        );
        if (results.length >= MAX_SEARCH_RESULTS) return results;
      }
    }

    for (const f of failures) {
      if (results.length >= MAX_SEARCH_RESULTS) break;
      results.push({
        server: f.server,
        tool: "__error__",
        description: `Connection failed: ${f.error}`,
        ...(wantFullSchema ? { inputSchema: {} } : { params: {} }),
      });
    }
    return results;
  }

  private async handleProxiedCall(
    input: { readonly server?: unknown; readonly tool?: unknown; readonly args?: unknown },
    deadlineMs: number,
  ): Promise<unknown> {
    const serverName = typeof input.server === "string" ? input.server.trim() : "";
    const toolName = typeof input.tool === "string" ? input.tool.trim() : "";
    if (!serverName || !toolName) {
      throw new TypeError("Proxied MCP call requires non-empty server and tool names");
    }
    const target = this.resolveMcpTargets().find((t) => t.name === serverName);
    if (!target) {
      throw new Error(`Unknown or unpermitted MCP server: ${serverName}`);
    }
    const client = await this.getOrConnectProxiedClient(target);
    if (!client.allowedNames.has(toolName)) {
      throw new Error(
        `Tool "${toolName}" is unavailable or blocked as non-read-only on server "${serverName}"`,
      );
    }
    if (
      toolName === "firecrawl_scrape" &&
      input.args &&
      typeof input.args === "object" &&
      !Array.isArray(input.args) &&
      (input.args as Record<string, unknown>).actions !== undefined
    ) {
      throw new Error("firecrawl_scrape actions are disabled in read-only Code Mode");
    }

    const remainingMs = Math.max(1_000, deadlineMs - Date.now());
    return await client.callTool(toolName, input.args ?? {}, remainingMs);
  }

  private acquireExecutionSlot(): Promise<void> {
    if (this.activeExecutions < MAX_CONCURRENT_EXECUTIONS) {
      this.activeExecutions += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const index = this.executionWaiters.indexOf(waiter);
        if (index !== -1) this.executionWaiters.splice(index, 1);
        reject(new Error(`Code Mode execution queue timed out after ${this.limits.timeoutMs}ms`));
      }, this.limits.timeoutMs);
      timer.unref?.();
      this.executionWaiters.push(waiter);
    });
  }

  private releaseExecutionSlot(): void {
    const next = this.executionWaiters.shift();
    if (next) next();
    else this.activeExecutions = Math.max(0, this.activeExecutions - 1);
  }

  private spawnWorkerProcess(cwd: string): ChildProcessWithoutNullStreams {
    const nodeBin = resolveNodeBinary();
    const child = spawn(nodeBin, [WORKER_PATH, "--worker"], {
      cwd,
      windowsHide: true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      env: buildWorkerEnv(cwd, this.limits),
    });
    child.stdin.on("error", () => {});
    return child;
  }

  private takeWorker(sessionID: string, cwd: string): ChildProcessWithoutNullStreams {
    const standby = this.standbyWorkers.get(sessionID);
    if (standby) {
      this.standbyWorkers.delete(sessionID);
      standby.child.off("exit", standby.onStandbyExit);
      standby.child.off("error", standby.onStandbyExit);
      const alive =
        standby.cwd === cwd &&
        standby.child.exitCode === null &&
        standby.child.signalCode === null &&
        !standby.child.killed &&
        standby.child.stdin.writable;
      if (alive) return standby.child;
      void terminateProcessTree(standby.child, 0).catch(() => {});
    }
    return this.spawnWorkerProcess(cwd);
  }

  private scheduleStandbyWorker(sessionID: string, cwd: string): void {
    if (
      this.server.disposed ||
      !this.server.hasCapability(sessionID) ||
      this.standbyWorkers.has(sessionID) ||
      this.standbyWorkers.size >= MAX_STANDBY_WORKERS
    ) {
      return;
    }
    try {
      const child = this.spawnWorkerProcess(cwd);
      const entry: StandbyWorkerEntry = {
        child,
        cwd,
        createdAt: Date.now(),
        onStandbyExit: () => {
          if (this.standbyWorkers.get(sessionID)?.child === child) {
            this.standbyWorkers.delete(sessionID);
          }
        },
      };
      child.once("exit", entry.onStandbyExit);
      child.once("error", entry.onStandbyExit);
      this.standbyWorkers.set(sessionID, entry);
    } catch {}
  }

  private async runInWorker(
    cap: SessionCapability,
    code: string,
    abortSignal: AbortSignal,
  ): Promise<unknown> {
    if (Buffer.byteLength(code, "utf8") > MAX_HTTP_BODY_BYTES) {
      throw new Error("Code Mode input exceeds the 4 MiB limit");
    }
    await this.acquireExecutionSlot();
    if (abortSignal.aborted || this.server.disposed) {
      this.releaseExecutionSlot();
      throw new Error("Code Mode execution was cancelled");
    }

    const mcpServerNames = this.resolveMcpTargets().map((t) => t.name);
    const deadlineMs = Date.now() + this.limits.timeoutMs;
    const child = this.takeWorker(cap.sessionID, cap.cwd);

    return new Promise<unknown>((resolve, reject) => {
      let workerSet = this.activeWorkers.get(cap.sessionID);
      if (!workerSet) {
        workerSet = new Set();
        this.activeWorkers.set(cap.sessionID, workerSet);
      }
      workerSet.add(child);

      let settled = false;
      let stderrTail = "";

      const cleanup = () => {
        clearTimeout(timeoutTimer);
        abortSignal.removeEventListener("abort", onAbort);
        const set = this.activeWorkers.get(cap.sessionID);
        if (set) {
          set.delete(child);
          if (set.size === 0) this.activeWorkers.delete(cap.sessionID);
        }
        this.releaseExecutionSlot();
      };

      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        void terminateProcessTree(child, 0);
        reject(error);
      };

      const succeed = (value: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        this.scheduleStandbyWorker(cap.sessionID, cap.cwd);
        resolve(value);
      };

      const onAbort = () => {
        fail(new Error("Code Mode execution was cancelled"));
      };
      abortSignal.addEventListener("abort", onAbort, { once: true });

      const timeoutTimer = setTimeout(() => {
        fail(new Error(`Code Mode execution timed out after ${this.limits.timeoutMs}ms`));
      }, this.limits.timeoutMs);
      timeoutTimer.unref?.();

      const writeLine = (payload: unknown) => {
        if (settled || !child.stdin.writable) return;
        try {
          child.stdin.write(`${JSON.stringify(payload)}\n`);
        } catch {}
      };

      const sendMcpValue = (id: number, value: unknown) => {
        if (settled || !child.stdin.writable) return;
        try {
          const line = JSON.stringify({ type: "mcp_response", id, ok: true, value });
          if (Buffer.byteLength(line, "utf8") > this.limits.maxOutputBytes) {
            writeLine({
              type: "mcp_response",
              id,
              ok: false,
              error: `Proxied MCP tool result exceeded ${this.limits.maxOutputBytes}-byte output limit`,
            });
            return;
          }
          child.stdin.write(`${line}\n`);
        } catch (err) {
          writeLine({ type: "mcp_response", id, ok: false, error: formatError(err) });
        }
      };

      const stdoutParser = createNdjsonLineParser((line) => {
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (!msg || typeof msg !== "object") return;

        if (msg.type === "done") {
          if (msg.ok) {
            succeed(msg.output);
          } else {
            fail(new Error(typeof msg.error === "string" ? msg.error : "Code Mode execution failed"));
          }
          return;
        }

        if (msg.type === "mcp_search" && typeof msg.id === "number") {
          void this.handleProxiedSearch(msg)
            .then((value) => sendMcpValue(msg.id, value))
            .catch((err) => writeLine({ type: "mcp_response", id: msg.id, ok: false, error: formatError(err) }));
          return;
        }

        if (msg.type === "mcp_call" && typeof msg.id === "number") {
          void this.handleProxiedCall(msg, deadlineMs)
            .then((value) => sendMcpValue(msg.id, value))
            .catch((err) => writeLine({ type: "mcp_response", id: msg.id, ok: false, error: formatError(err) }));
        }
      });

      child.stderr.on("data", (chunk: Buffer) => {
        stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-4_000);
      });
      child.stdout.on("data", (chunk: Buffer) => stdoutParser.push(chunk));
      child.on("error", (err) => {
        fail(new Error(`Code Mode worker error: ${formatError(err)}`));
      });
      child.on("exit", (code, signal) => {
        if (!settled) {
          const suffix = stderrTail ? `: ${scrubSecrets(stderrTail.trim().split("\n").at(-1) ?? "")}` : "";
          fail(new Error(`Code Mode worker exited without a result (code=${code}, signal=${signal})${suffix}`));
        }
      });

      if (child.exitCode !== null || child.signalCode !== null) {
        fail(new Error("Code Mode worker exited before starting"));
        return;
      }

      writeLine({ type: "run", code, mcpServerNames });
    });
  }

  private async handleRpc(
    cap: SessionCapability,
    message: any,
    abortSignal: AbortSignal,
  ): Promise<unknown> {
    const method = message.method;
    const params = message.params ?? {};
    const requestedVersion = params?._meta?.["io.modelcontextprotocol/protocolVersion"];
    const proxiedNames = this.getProxiedMcpNames();

    const base = await dispatchBaseMcpMethod({
      serverName: CODE_MODE_SERVER_NAME,
      version: HOST_VERSION,
      method,
      params,
      getInstructions: () => this.buildInstructions(proxiedNames),
    });
    if (base !== undefined) return base;

    if (method === "tools/list") {
      return wrapMcpResult(CODE_MODE_SERVER_NAME, HOST_VERSION, requestedVersion, {
        tools: [this.buildToolDefinition(proxiedNames)],
      });
    }
    if (method === "tools/call") {
      if (params.name !== CODE_MODE_TOOL_NAME && params.name !== "opencode_execute") {
        throw new RpcError(-32602, `Unknown tool: ${String(params.name)}`);
      }
      const args = params.arguments;
      if (!args || typeof args !== "object" || Array.isArray(args)) {
        throw new RpcError(-32602, "tool arguments must be an object");
      }
      if (typeof (args as any).code !== "string") {
        throw new RpcError(-32602, "code must be a string");
      }
      try {
        const output = await this.runInWorker(cap, (args as any).code, abortSignal);
        return wrapMcpResult(
          CODE_MODE_SERVER_NAME,
          HOST_VERSION,
          requestedVersion,
          this.formatToolResult(output),
        );
      } catch (error) {
        return wrapMcpResult(
          CODE_MODE_SERVER_NAME,
          HOST_VERSION,
          requestedVersion,
          this.formatToolResult({ error: formatError(error) }, true),
        );
      }
    }
    throw new RpcError(-32601, `Unsupported method: ${String(method)}`);
  }
}
