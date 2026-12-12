import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { terminateProcessTree } from "./binary.js";
import {
  CODE_MODE_MAX_FILE_BYTES,
  CODE_MODE_MAX_OUTPUT_BYTES,
  CODE_MODE_MAX_TOOL_CALLS,
  CODE_MODE_SERVER_NAME,
  CODE_MODE_TIMEOUT_MS,
  CODE_MODE_TOOL_NAME,
  normalizeCodeModeOptions,
  resolveCodeModeMcpTargets,
  resolveNodeBinary,
  resolveValidatedProxiedMcpCwd,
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
  type McpSessionCapability,
} from "./mcp-http.js";
import { buildSanitizedEnv, isPathInsideRoot, scrubSecrets } from "./security.mjs";
import { ACP_PROVIDER_ID } from "./prompt-guard.js";

const WORKER_PATH = fileURLToPath(new URL("./code-mode-mcp.mjs", import.meta.url));
const HOST_VERSION = "0.6.1";
export const OPENCODE_NAMESPACE = "opencode";
const MAX_HTTP_BODY_BYTES = 4 * 1024 * 1024;
const MAX_CONCURRENT_EXECUTIONS = 4;
const MAX_SEARCH_RESULTS = 50;
const MCP_IDLE_TIMEOUT_MS = 5 * 60_000;
const REAPER_INTERVAL_MS = 60_000;
const ALLOWED_MODEL_TYPES = new Set(["chat", "image", "video", "decision"]);

export interface CodeModeOpenCodeContext {
  readonly projectID?: string;
  readonly model?: {
    list?(input?: { readonly location?: { readonly directory?: string }; readonly types?: ReadonlyArray<string> }): Promise<{ readonly data: ReadonlyArray<any> }>;
  };
  readonly provider?: {
    list?(input?: { readonly location?: { readonly directory?: string } }): Promise<{ readonly data: ReadonlyArray<any> }>;
  };
  readonly worktree?: {
    list?(input: { readonly projectID: string }): Promise<any>;
  };
  readonly isWebsearchDisabled?: () => boolean;
  readonly refreshWebsearchDisabled?: () => Promise<boolean>;
  readonly needsWebsearchRefresh?: () => boolean;
  readonly websearch?: {
    providers?(input?: { readonly location?: { readonly directory?: string } }): Promise<any>;
    query?(
      input: { readonly location?: { readonly directory?: string }; readonly query: string; readonly providerID?: string },
      requestOptions?: { readonly signal?: AbortSignal },
    ): Promise<any>;
  };
  readonly permission?: {
    assert?(input: {
      readonly sessionID: string;
      readonly agent?: string;
      readonly action: string;
      readonly resources: readonly string[];
      readonly save?: readonly string[];
      readonly metadata?: Record<string, unknown>;
    }): Promise<void>;
  };
}

const MUTATING_TOOL_WORDS = new Set([
  "create", "delete", "del", "remove", "rm", "destroy", "purge", "truncate", "update", "write", "edit", "patch", "save",
  "run", "interact", "stop", "feedback", "set", "put", "post", "send", "execute", "exec", "eval", "spawn", "click",
  "fill", "press", "navigate", "upload", "deploy", "install", "kill", "cancel", "reset", "clear", "drop", "modify",
  "agent", "crawl", "submit", "start", "launch", "trigger", "schedule", "import", "export", "sync", "publish", "login",
  "auth", "add", "append", "insert", "upsert", "replace", "rename", "move", "merge", "commit", "push", "approve",
  "reject", "revoke", "grant", "shell", "sql", "chown", "chmod",
]);

interface SessionCapability extends McpSessionCapability {
  cwd: string;
}

interface McpToolRecord {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface CodeModeDiagnostic {
  readonly kind: string;
  readonly message: string;
  readonly location?: { readonly line: number; readonly column: number };
  readonly suggestions?: readonly string[];
}

export class CodeModeDiagnosticError extends Error {
  readonly diagnostic: CodeModeDiagnostic;
  readonly logs?: readonly string[];
  readonly logsTruncated?: boolean;

  constructor(diagnostic: CodeModeDiagnostic, logs?: readonly string[], logsTruncated?: boolean) {
    super(diagnostic.message);
    this.name = "CodeModeDiagnosticError";
    this.diagnostic = diagnostic;
    if (logs !== undefined) this.logs = logs;
    if (logsTruncated !== undefined) this.logsTruncated = logsTruncated;
  }
}

const SECRET_ENV_KEY_PATTERN = /(?:key|token|secret|pass|pwd|auth|credential|cookie|private|bearer|session)/i;

function collectEnvSecrets(env: Readonly<Record<string, string>> | undefined): string[] {
  if (!env) return [];
  return Object.entries(env)
    .filter(([k, v]) => typeof v === "string" && v.length >= 6 && SECRET_ENV_KEY_PATTERN.test(k))
    .map(([, v]) => v);
}

function formatError(error: unknown, secrets?: Iterable<string>): string {
  return scrubSecrets(error instanceof Error ? error.message : String(error), secrets).slice(0, 4_000);
}

function describeSchemaType(def: any): string {
  if (!def || typeof def !== "object") return "unknown";
  if (Array.isArray(def.enum) && def.enum.length > 0) {
    return `enum(${def.enum.slice(0, 5).map((v: unknown) => JSON.stringify(v)).join("|")}${def.enum.length > 5 ? "|..." : ""})`;
  }
  if (Array.isArray(def.type)) return def.type.join(" | ");
  if (def.type === "array") return def.items ? `array<${describeSchemaType(def.items)}>` : "array";
  if (Array.isArray(def.anyOf)) return def.anyOf.slice(0, 3).map(describeSchemaType).join(" | ");
  if (Array.isArray(def.oneOf)) return def.oneOf.slice(0, 3).map(describeSchemaType).join(" | ");
  return typeof def.type === "string" ? def.type : "any";
}

function summarizeInputSchema(schema: Record<string, unknown>): Record<string, string> {
  const props = schema?.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return {};
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === "string") : []);
  const out: Record<string, string> = {};
  for (const [key, def] of Object.entries(props)) {
    const label = describeSchemaType(def);
    out[key] = required.has(key) ? `${label} (required)` : label;
  }
  return out;
}

/** Determines whether an upstream MCP tool descriptor is safe for read-only Code Mode exposure. */
export function isReadOnlyMcpTool(tool: {
  readonly name?: unknown;
  readonly annotations?: { readonly readOnlyHint?: unknown; readonly destructiveHint?: unknown };
}): boolean {
  const name = typeof tool?.name === "string" ? tool.name.trim() : "";
  if (!name || tool.annotations?.destructiveHint === true || tool.annotations?.readOnlyHint === false) return false;
  if (tool.annotations?.readOnlyHint === true) return true;
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return !words.some((w) => MUTATING_TOOL_WORDS.has(w));
}

function extractMcpCallResultValue(rawResult: any, secrets?: Iterable<string>): unknown {
  const content = Array.isArray(rawResult?.content) ? rawResult.content : [];
  const texts = content
    .filter((item: any) => item !== undefined)
    .map((item: any) => (item?.type === "text" && typeof item.text === "string" ? item.text : JSON.stringify(item)));
  const combined = scrubSecrets(texts.join("\n"), secrets);
  if (rawResult?.isError === true) throw new Error(combined || "MCP tool returned an error");
  if (rawResult?.structuredContent !== undefined) return JSON.parse(scrubSecrets(JSON.stringify(rawResult.structuredContent), secrets));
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
  options?: { readonly secrets?: Iterable<string> },
): { readonly tools: McpToolRecord[]; readonly allowedNames: Set<string> } {
  const tools: McpToolRecord[] = [];
  const allowedNames = new Set<string>();
  for (const item of Array.isArray(rawTools) ? rawTools : []) {
    if (!item || typeof item !== "object" || !isReadOnlyMcpTool(item as any)) continue;
    const name = String((item as any).name).trim();
    if (allowedNames.has(name)) continue;
    allowedNames.add(name);
    const schema: Record<string, unknown> =
      (item as any).inputSchema && typeof (item as any).inputSchema === "object"
        ? { ...((item as any).inputSchema as Record<string, unknown>) }
        : { type: "object", properties: {} };
    delete schema.$schema;
    tools.push({
      name,
      description: typeof (item as any).description === "string" ? scrubSecrets((item as any).description, options?.secrets).slice(0, 1_500) : "",
      inputSchema: schema,
    });
  }
  return { tools, allowedNames };
}

function resolveStdioSpawn(command: string, args: readonly string[]): { readonly command: string; readonly args: readonly string[] } {
  if (process.platform === "win32") {
    const base = path.basename(command).toLowerCase();
    if (base === "npx" || base === "npx.cmd") {
      try {
        const nodeBin = resolveNodeBinary();
        const npxCli = path.join(path.dirname(nodeBin), "node_modules", "npm", "bin", "npx-cli.js");
        if (fs.existsSync(npxCli)) return { command: nodeBin, args: [npxCli, ...args] };
      } catch {}
    }
  }
  return { command, args };
}

function clampCodeModeTimeoutMs(raw: unknown, fallback: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.min(CODE_MODE_TIMEOUT_MS, Math.max(1_000, Math.floor(raw)));
}

function proxiedTargetSignature(target: CodeModeProxiedMcpTarget): string {
  if (target.type !== "stdio") {
    const headers = target.headers ?? {};
    const sortedHeaders = Object.keys(headers)
      .sort()
      .map((k) => [k, headers[k]]);
    return JSON.stringify({
      type: target.type,
      name: target.name,
      url: target.url,
      headers: sortedHeaders,
      startupTimeoutMs: target.startupTimeoutMs ?? null,
      catalogTimeoutMs: target.catalogTimeoutMs ?? null,
      executionTimeoutMs: target.executionTimeoutMs ?? null,
    });
  }
  const env = target.env ?? {};
  const sortedEnv = Object.keys(env)
    .sort()
    .map((k) => [k, env[k]]);
  return JSON.stringify({
    type: target.type,
    name: target.name,
    command: target.command,
    args: Array.isArray(target.args) ? target.args : [],
    env: sortedEnv,
    cwd: target.cwd ?? null,
    startupTimeoutMs: target.startupTimeoutMs ?? null,
    catalogTimeoutMs: target.catalogTimeoutMs ?? null,
    executionTimeoutMs: target.executionTimeoutMs ?? null,
  });
}

class StdioMcpProxyClient {
  private readonly pending = new Map<
    number,
    { readonly resolve: (val: unknown) => void; readonly reject: (err: Error) => void; readonly timer: ReturnType<typeof setTimeout> }
  >();
  private nextId = 1;
  private stderrTail = "";
  private closed = false;
  private toolsStale = false;
  private toolsGeneration = 0;
  private toolsRefreshPromise?: Promise<void>;
  private readonly envSecrets: readonly string[];
  lastUsedAt = Date.now();
  tools: readonly McpToolRecord[] = [];
  allowedNames: ReadonlySet<string> = new Set();

  private constructor(
    readonly target: Extract<CodeModeProxiedMcpTarget, { type: "stdio" }>,
    private readonly proc: ChildProcessWithoutNullStreams,
    maxTransportBytes: number,
    onExit: () => void,
  ) {
    this.envSecrets = collectEnvSecrets(target.env);
    proc.stdin.on("error", () => {});
    proc.stdout.on("error", () => {});
    proc.stderr.on("error", () => {});
    const parser = createNdjsonLineParser(
      (line) => {
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (msg?.id === undefined || msg?.id === null) {
          if (msg?.method === "notifications/tools/list_changed") {
            this.invalidateTools();
          }
          return;
        }
        if (typeof msg.method === "string") {
          if (!this.closed && this.proc.stdin.writable) {
            try {
              this.proc.stdin.write(
                `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
                })}\n`,
              );
            } catch {}
          }
          return;
        }
        const entry = this.pending.get(Number(msg.id));
        if (!entry) return;
        this.pending.delete(Number(msg.id));
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(scrubSecrets(String(msg.error?.message ?? "MCP error"), this.envSecrets)));
        else entry.resolve(msg.result);
      },
      {
        maxBytes: maxTransportBytes,
        onOverflow: () => {
          this.closed = true;
          this.rejectAll(`MCP server "${target.name}" response exceeded ${maxTransportBytes}-byte limit`);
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
      this.rejectAll(scrubSecrets(`${target.name} process error: ${err.message}`, this.envSecrets));
      onExit();
    });
    proc.on("exit", (code, signal) => {
      this.closed = true;
      const tail = scrubSecrets(this.stderrTail.trim().split("\n").at(-1) ?? "", this.envSecrets);
      this.rejectAll(`${target.name} exited (code=${code}, signal=${signal})${tail ? `: ${tail}` : ""}`);
      onExit();
    });
  }

  private getStartupTimeoutMs(): number {
    return clampCodeModeTimeoutMs(this.target.startupTimeoutMs, 30_000);
  }

  private getCatalogTimeoutMs(): number {
    return clampCodeModeTimeoutMs(this.target.catalogTimeoutMs, this.getStartupTimeoutMs());
  }

  invalidateTools(): void {
    this.toolsStale = true;
    this.toolsGeneration += 1;
  }

  async ensureToolsFresh(maxTimeoutMs?: number): Promise<void> {
    while (this.toolsStale) {
      if (this.toolsRefreshPromise) {
        await this.toolsRefreshPromise;
        continue;
      }
      const startGen = this.toolsGeneration;
      const catalogTimeout =
        maxTimeoutMs !== undefined
          ? Math.min(this.getCatalogTimeoutMs(), clampCodeModeTimeoutMs(maxTimeoutMs, this.getCatalogTimeoutMs()))
          : this.getCatalogTimeoutMs();
      const refresh = (async () => {
        const listed = (await this.request("tools/list", {}, catalogTimeout)) as { readonly tools?: unknown };
        const normalized = normalizeToolsList(listed?.tools, { secrets: this.envSecrets });
        this.tools = normalized.tools;
        this.allowedNames = normalized.allowedNames;
        this.lastUsedAt = Date.now();
        if (this.toolsGeneration === startGen) {
          this.toolsStale = false;
        }
      })().finally(() => {
        if (this.toolsRefreshPromise === refresh) {
          this.toolsRefreshPromise = undefined;
        }
      });
      this.toolsRefreshPromise = refresh;
      await refresh;
    }
  }

  private rejectAll(reason: string): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    this.pending.clear();
  }

  private request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (this.closed || !this.proc.stdin.writable) return Promise.reject(new Error(`MCP server "${this.target.name}" is closed`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request ${this.target.name}.${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (err) => {
          if (!err) return;
          const entry = this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id);
          clearTimeout(entry.timer);
          entry.reject(new Error(scrubSecrets(`${this.target.name} stdin write failed: ${err.message}`, this.envSecrets)));
        });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new Error(scrubSecrets(`${this.target.name} stdin write failed: ${err instanceof Error ? err.message : String(err)}`, this.envSecrets)));
      }
    });
  }

  static async connect(
    target: Extract<CodeModeProxiedMcpTarget, { type: "stdio" }>,
    maxTransportBytes: number,
    onExit: (client: StdioMcpProxyClient) => void,
    baseDir?: string,
  ): Promise<StdioMcpProxyClient> {
    const spawnCwd = target.cwd !== undefined ? resolveValidatedProxiedMcpCwd(target.cwd, baseDir) : os.tmpdir();
    const resolved = resolveStdioSpawn(target.command, target.args);
    const proc = spawn(resolved.command, [...resolved.args], {
      cwd: spawnCwd,
      windowsHide: true,
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      env: buildSanitizedEnv(process.env, target.env) as NodeJS.ProcessEnv,
    });
    const client = new StdioMcpProxyClient(target, proc, maxTransportBytes, () => onExit(client));
    try {
      const startupTimeout = client.getStartupTimeoutMs();
      await client.request(
        "initialize",
        { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "opencode-agy-client-code-mode", version: HOST_VERSION } },
        startupTimeout,
      );
      if (proc.stdin.writable && !client.closed) {
        proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      }
      const initialGen = client.toolsGeneration;
      const listed = (await client.request("tools/list", {}, client.getCatalogTimeoutMs())) as { readonly tools?: unknown };
      const normalized = normalizeToolsList(listed?.tools, { secrets: client.envSecrets });
      client.tools = normalized.tools;
      client.allowedNames = normalized.allowedNames;
      client.lastUsedAt = Date.now();
      if (client.toolsGeneration !== initialGen) {
        client.toolsStale = true;
      }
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
    return extractMcpCallResultValue(rawResult, this.envSecrets);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.rejectAll(`MCP server "${this.target.name}" was closed`);
    await terminateProcessTree(this.proc, 250).catch(() => {});
    for (const s of [this.proc.stdin, this.proc.stdout, this.proc.stderr] as const) {
      try {
        (s as { destroy?: () => void }).destroy?.();
      } catch {}
    }
  }
}

/** Serves read-only Code Mode over a lazy loopback HTTP MCP endpoint and proxies allowlisted stdio MCP tools host-side. */
export class CodeModeHost {
  private readonly limits: NormalizedCodeModeOptions;
  private readonly server: LoopbackMcpHttpServer<SessionCapability>;
  private readonly activeWorkers = new Map<string, Set<ChildProcess>>();
  private readonly pendingTerminations = new Set<Promise<void>>();
  private activeExecutions = 0;
  private readonly executionWaiters: Array<{
    readonly sessionID: string;
    readonly resolve: () => void;
    readonly reject: (err: Error) => void;
    readonly cleanup: () => void;
  }> = [];
  private readonly proxiedClients = new Map<string, StdioMcpProxyClient>();
  private readonly proxiedConnectLocks = new Map<
    string,
    { readonly promise: Promise<StdioMcpProxyClient>; readonly signature: string; stale: boolean }
  >();
  private reaperTimer?: ReturnType<typeof setInterval>;
  private lastResolvedNodeBinary?: string;
  private isDisposed = false;
  private disposePromise?: Promise<void>;
  private websearchStateInitialized = false;
  private websearchEnabled = false;
  private websearchProviders: Array<{ readonly id: string; readonly name: string }> = [];

  constructor(
    private readonly defaultCwd: string,
    rawOptions: CodeModeOptions | undefined,
    private readonly getOpenCodeMcpServers: () => ReadonlyArray<readonly [string, any]>,
    private readonly openCodeCtx?: CodeModeOpenCodeContext,
    private readonly getSessionAgent?: (sessionID: string) => string | undefined,
  ) {
    this.limits = normalizeCodeModeOptions(rawOptions);
    this.server = new LoopbackMcpHttpServer<SessionCapability>({
      label: "CodeModeHost",
      maxBodyBytes: MAX_HTTP_BODY_BYTES,
      formatError: (error) => formatError(error, this.collectProxiedEnvSecrets()),
      onRpc: (cap, message, signal) => this.handleRpc(cap, message, signal),
    });
    this.reaperTimer = setInterval(() => {
      if (this.server.disposed) return;
      const now = Date.now();
      for (const [name, client] of this.proxiedClients) {
        if (now - client.lastUsedAt >= MCP_IDLE_TIMEOUT_MS) {
          this.proxiedClients.delete(name);
          void client.close().catch(() => {});
        }
      }
    }, REAPER_INTERVAL_MS);
    this.reaperTimer.unref?.();
  }

  get workerPath(): string {
    return WORKER_PATH;
  }

  get nodeBinary(): string | undefined {
    return this.lastResolvedNodeBinary;
  }

  getProxiedMcpNames(): string[] {
    if (!this.limits.enabled) return [];
    return this.resolveMcpTargets().map((t) => t.name);
  }

  getOpenCodeToolNames(): string[] {
    return this.getOpenCodeVirtualTools().map((t) => t.name);
  }

  private isWebsearchDisabledByHost(): boolean {
    return this.openCodeCtx?.isWebsearchDisabled?.() === true;
  }

  /** Refreshes whether OpenCode websearch is enabled and has at least one available provider. */
  async refreshWebsearchState(directory = this.defaultCwd): Promise<boolean> {
    this.websearchStateInitialized = true;
    if (typeof this.openCodeCtx?.refreshWebsearchDisabled === "function") {
      await this.openCodeCtx.refreshWebsearchDisabled().catch(() => {});
    }
    const ws = this.openCodeCtx?.websearch;
    const perm = this.openCodeCtx?.permission;
    if (
      this.isWebsearchDisabledByHost() ||
      typeof ws?.query !== "function" ||
      typeof ws?.providers !== "function" ||
      typeof perm?.assert !== "function"
    ) {
      this.websearchEnabled = false;
      this.websearchProviders = [];
      return false;
    }
    try {
      const rawProviders = await ws.providers({ location: { directory } });
      if (this.isWebsearchDisabledByHost()) {
        this.websearchEnabled = false;
        this.websearchProviders = [];
        return false;
      }
      const list = Array.isArray(rawProviders)
        ? rawProviders
        : Array.isArray(rawProviders?.data)
          ? rawProviders.data
          : [];
      const providers: Array<{ readonly id: string; readonly name: string }> = [];
      const seen = new Set<string>();
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const id = typeof item.id === "string" ? item.id.trim() : "";
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : id;
        providers.push({ id, name });
      }
      this.websearchProviders = providers;
      this.websearchEnabled = providers.length > 0;
      return this.websearchEnabled;
    } catch {
      this.websearchEnabled = false;
      this.websearchProviders = [];
      return false;
    }
  }

  private getOpenCodeVirtualTools(): McpToolRecord[] {
    const tools: McpToolRecord[] = [];
    if (typeof this.openCodeCtx?.model?.list === "function") {
      tools.push({
        name: "models",
        description:
          "Search the models available to use. Use this to turn a model name the user mentions into an exact reference (providerID/modelID and optional #variant) for a tool that takes a model. Check your own provider first. Prefer the standard offering unless the user explicitly requests another tier. Use the listed pricing to compare costs when available; missing pricing does not mean free.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Text to search for in model names and IDs." },
            provider: { type: "string", description: "Provider ID or name to filter by." },
            type: {
              type: "string",
              enum: ["chat", "image", "video", "decision"],
              description: 'Which kind of model to list. Defaults to "chat".',
            },
            all: { type: "boolean", description: "Include older and deprecated versions of each model family. Defaults to false." },
            limit: { type: "integer", minimum: 1, maximum: 100, description: "Maximum number of models to return. Defaults to 20." },
            offset: { type: "integer", minimum: 0, description: "Number of models to skip for paging. Defaults to 0." },
          },
          additionalProperties: false,
        },
      });
    }
    if (typeof this.openCodeCtx?.worktree?.list === "function" && typeof this.openCodeCtx.projectID === "string" && this.openCodeCtx.projectID.trim()) {
      tools.push({
        name: "worktree_list",
        description: "List a repository's worktrees.",
        inputSchema: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
      });
    }
    if (
      this.websearchEnabled &&
      !this.isWebsearchDisabledByHost() &&
      typeof this.openCodeCtx?.websearch?.query === "function" &&
      typeof this.openCodeCtx?.permission?.assert === "function"
    ) {
      const providerHint =
        this.websearchProviders.length > 0
          ? ` Available providers: ${this.websearchProviders.map((p) => p.id).join(", ")}.`
          : "";
      tools.push({
        name: "websearch",
        description:
          `Search the web via OpenCode's configured websearch provider and return structured results ({ providerID, results: [{ url, title?, content?, published?, truncated? }] }). Use inside execute for multi-query or search-then-fetch scripts; use native search_web for quick single lookups.${providerHint}`,
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Web search query text." },
            providerID: { type: "string", description: "Optional OpenCode websearch provider ID override." },
            limit: { type: "integer", minimum: 1, maximum: 20, description: "Maximum number of results to return. Defaults to 10." },
            maxContentChars: { type: "integer", minimum: 100, maximum: 20000, description: "Maximum characters per result content snippet. Defaults to 4000." },
          },
          required: ["query"],
          additionalProperties: false,
        },
      });
    }
    return tools;
  }

  private getAllNamespaceNames(): string[] {
    const names: string[] = [];
    if (this.getOpenCodeVirtualTools().length > 0) names.push(OPENCODE_NAMESPACE);
    names.push(...this.resolveMcpTargets().map((t) => t.name));
    return names;
  }

  getDiagnostics(): { readonly connectedMcps: string[]; readonly activeExecutions: number } {
    return {
      connectedMcps: [...this.proxiedClients.keys()],
      activeExecutions: this.activeExecutions,
    };
  }

  private resolveMcpTargets(): CodeModeProxiedMcpTarget[] {
    return resolveCodeModeMcpTargets(this.getOpenCodeMcpServers(), this.limits);
  }

  private collectProxiedEnvSecrets(): string[] {
    const secrets: string[] = [];
    for (const target of this.resolveMcpTargets()) {
      if (target.type === "stdio") secrets.push(...collectEnvSecrets(target.env));
    }
    return secrets;
  }

  /** Registers a session capability and returns the HTTP MCP entry for `agy acp`. */
  async buildMcpServer(sessionID: string, cwd: string): Promise<AcpHttpMcpServer | undefined> {
    if (!this.limits.enabled) return undefined;
    if (this.isDisposed || this.server.disposed) throw new Error("CodeModeHost has been disposed");
    if (!fs.existsSync(WORKER_PATH)) {
      throw new Error(`opencode-agy-client Code Mode worker is missing: ${WORKER_PATH}`);
    }
    const resolvedRoot = path.resolve(this.defaultCwd);
    const resolvedCwd = path.resolve(cwd);
    if (!isPathInsideRoot(resolvedRoot, resolvedCwd)) {
      throw new Error(`Code Mode cwd is outside the workspace root: ${cwd}`);
    }
    if (fs.existsSync(resolvedRoot) && fs.existsSync(resolvedCwd)) {
      if (!isPathInsideRoot(fs.realpathSync(resolvedRoot), fs.realpathSync(resolvedCwd))) {
        throw new Error(`Code Mode cwd is outside the workspace root: ${cwd}`);
      }
    }
    if (!this.lastResolvedNodeBinary) {
      this.lastResolvedNodeBinary = resolveNodeBinary();
    }
    if (!this.websearchStateInitialized || this.openCodeCtx?.needsWebsearchRefresh?.() === true) {
      await this.refreshWebsearchState(resolvedCwd);
    }
    await this.server.ensureStarted();
    if (this.isDisposed || this.server.disposed) {
      throw new Error("CodeModeHost has been disposed");
    }
    const existing = this.server.capabilities.get(sessionID);
    let token: string;
    let tokenHash: Buffer;
    if (existing) {
      const cwdChanged =
        process.platform === "win32"
          ? existing.cwd.toLowerCase() !== resolvedCwd.toLowerCase()
          : existing.cwd !== resolvedCwd;
      if (cwdChanged) {
        token = crypto.randomBytes(24).toString("hex");
        tokenHash = sha256(token);
      } else {
        token = existing.token;
        tokenHash = existing.tokenHash;
      }
    } else {
      token = crypto.randomBytes(24).toString("hex");
      tokenHash = sha256(token);
    }
    this.server.capabilities.set(sessionID, {
      sessionID,
      cwd: resolvedCwd,
      token,
      tokenHash,
    });
    return {
      type: "http",
      name: CODE_MODE_SERVER_NAME,
      url: this.server.urlForSession(sessionID),
      headers: [{ name: "Authorization", value: `Bearer ${token}` }],
    };
  }

  async revokeSession(sessionID: string): Promise<void> {
    this.server.capabilities.delete(sessionID);
    for (let i = this.executionWaiters.length - 1; i >= 0; i -= 1) {
      if (this.executionWaiters[i].sessionID !== sessionID) continue;
      const [waiter] = this.executionWaiters.splice(i, 1);
      waiter.cleanup();
      waiter.reject(new Error("Code Mode session was revoked"));
    }
    const workers = this.activeWorkers.get(sessionID);
    if (!workers) return;
    this.activeWorkers.delete(sessionID);
    await Promise.allSettled([...workers].map((w) => terminateProcessTree(w, 0)));
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.isDisposed = true;
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = undefined;
    }
    for (const waiter of this.executionWaiters.splice(0)) {
      waiter.cleanup();
      waiter.reject(new Error("CodeModeHost has been disposed"));
    }
    const serverDispose = this.server.dispose();
    const allWorkers = [...this.activeWorkers.values()].flatMap((set) => [...set]);
    this.activeWorkers.clear();
    const clients = [...this.proxiedClients.values()];
    this.proxiedClients.clear();
    for (const lock of this.proxiedConnectLocks.values()) lock.stale = true;
    this.proxiedConnectLocks.clear();
    this.disposePromise = (async () => {
      await Promise.allSettled([
        ...allWorkers.map((w) => terminateProcessTree(w, 0)),
        ...this.pendingTerminations,
        ...clients.map((c) => c.close()),
        serverDispose,
      ]);
    })();
    return this.disposePromise;
  }

  private buildInstructions(proxiedNames: readonly string[]): string {
    const base =
      `Prefer the \`${CODE_MODE_SERVER_NAME}\` MCP server's \`${CODE_MODE_TOOL_NAME}\` tool for read-only workspace discovery (tools.glob, tools.grep), reading 2 or more files or extracting and filtering slices from large files (tools.read), and web fetches (tools.webfetch).`;
    const openCodeTools = this.getOpenCodeToolNames();
    const openCodePart =
      openCodeTools.length > 0
        ? ` Read-only OpenCode tools are available under \`tools.opencode\` (${openCodeTools.map((t) => `tools.opencode.${t}`).join(", ")}).`
        : "";
    const websearchRouting = openCodeTools.includes("websearch")
      ? " For web search, use tools.opencode.websearch inside execute for multi-query or search-then-fetch scripts, and native search_web for quick single lookups."
      : "";
    const proxied =
      proxiedNames.length > 0
        ? ` It also reaches proxied read-only OpenCode MCP servers (${proxiedNames.join(", ")}): call await search({ query?, server?, namespace?, tool?, includeSchema?, limit? }) then await tools.<server>.<tool>(args).`
        : "";
    return `${base}${openCodePart}${websearchRouting}${proxied} Combine independent read-only calls in one script with Promise.allSettled and return a compact JSON-serializable summary.`;
  }

  private buildToolDefinition(proxiedNames: readonly string[]) {
    const openCodeTools = this.getOpenCodeToolNames();
    const openCodeDesc =
      openCodeTools.length > 0
        ? ` Read-only OpenCode namespace (${OPENCODE_NAMESPACE}): ${openCodeTools.map((t) => `tools.opencode.${t}`).join(", ")} (discoverable via search({ namespace: "opencode" })).`
        : "";
    const mcpDesc =
      proxiedNames.length > 0
        ? ` Proxied read-only MCP namespaces: ${proxiedNames.join(", ")}. Call await search({ query?, server?, namespace?, tool?, includeSchema?, limit? }) (compact params by default; pass tool or includeSchema: true for full JSON Schema), then await tools.<server>.<tool>(input) (use bracket notation for hyphens, e.g. tools["osm-mcp-server"]).`
        : "";
    return {
      name: CODE_MODE_TOOL_NAME,
      title: "Code Mode",
      description:
        "Execute read-only JavaScript for batched file exploration, aggregation, and web/MCP lookup. Use `return` to produce a compact JSON-serializable value. " +
        "Workspace tools: await tools.read({ path, offset?, limit? }) -> { path, content, totalLines, truncated }; " +
        "await tools.glob({ pattern, path?, includeStats?, sortBy? }) -> { files, truncated }; " +
        "await tools.grep({ pattern, path?, include?, limit?, caseSensitive?, literal?, filesOnly?, contextLines?, maxMatchesPerFile? }) -> { matches | files, truncated }; " +
        `await tools.webfetch({ url, timeoutMs?, format?: "markdown" | "text" | "raw" | "json", maxChars? }) -> { url, status, contentType, content | json, truncated } (defaults to "markdown").${openCodeDesc}${mcpDesc} File access stays inside the workspace; shell, edit, write, process, credential, and session administration access are unavailable.`,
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
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    };
  }

  private formatToolResult(payload: unknown, isError = false) {
    const text = JSON.stringify(payload);
    if (Buffer.byteLength(text, "utf8") > CODE_MODE_MAX_OUTPUT_BYTES) {
      return {
        content: [{ type: "text", text: JSON.stringify({ error: `Code Mode result exceeds the ${CODE_MODE_MAX_OUTPUT_BYTES}-byte output limit` }) }],
        isError: true,
      };
    }
    return { content: [{ type: "text", text: scrubSecrets(text, this.collectProxiedEnvSecrets()) }], isError };
  }

  /** Immediately closes connected or in-flight proxied stdio MCP clients that were removed or reconfigured. */
  async reconcileProxiedClients(): Promise<void> {
    const targets = this.resolveMcpTargets();
    const desiredSignatureByName = new Map<string, string>();
    for (const target of targets) {
      if (target.type === "stdio") {
        desiredSignatureByName.set(target.name, proxiedTargetSignature(target));
      }
    }
    const toClose: StdioMcpProxyClient[] = [];
    for (const [name, client] of this.proxiedClients) {
      const desiredSignature = desiredSignatureByName.get(name);
      const currentSignature = client.target ? proxiedTargetSignature(client.target) : undefined;
      if (!desiredSignature || (currentSignature !== undefined && currentSignature !== desiredSignature)) {
        this.proxiedClients.delete(name);
        toClose.push(client);
      }
    }
    for (const [name, lock] of this.proxiedConnectLocks) {
      const desiredSignature = desiredSignatureByName.get(name);
      if (!desiredSignature || lock.signature !== desiredSignature) {
        lock.stale = true;
        this.proxiedConnectLocks.delete(name);
      }
    }
    if (toClose.length === 0) return;
    const closePromises = toClose.map((client) => {
      const p = client.close().catch(() => {});
      this.pendingTerminations.add(p);
      void p.finally(() => this.pendingTerminations.delete(p));
      return p;
    });
    await Promise.allSettled(closePromises);
  }

  /** Invalidates cached read-only tool catalogs for one or all connected proxied MCP clients. */
  invalidateProxiedToolList(serverName?: string): void {
    const trimmed = typeof serverName === "string" ? serverName.trim() : "";
    if (trimmed) {
      this.proxiedClients.get(trimmed)?.invalidateTools?.();
      return;
    }
    for (const client of this.proxiedClients.values()) {
      client.invalidateTools?.();
    }
  }

  private async getOrConnectProxiedClient(target: CodeModeProxiedMcpTarget): Promise<StdioMcpProxyClient> {
    if (this.isDisposed || this.server.disposed) throw new Error("CodeModeHost disposed");
    if (target.type !== "stdio") throw new Error(`Unsupported proxied MCP transport for "${target.name}"`);
    const targetSignature = proxiedTargetSignature(target);
    const existing = this.proxiedClients.get(target.name);
    if (existing) {
      if (!existing.target || proxiedTargetSignature(existing.target) === targetSignature) {
        existing.lastUsedAt = Date.now();
        return existing;
      }
      this.proxiedClients.delete(target.name);
      const closePromise = existing.close().catch(() => {});
      this.pendingTerminations.add(closePromise);
      void closePromise.finally(() => this.pendingTerminations.delete(closePromise));
      await closePromise;
      if (this.isDisposed || this.server.disposed) throw new Error("CodeModeHost disposed");
    }
    const inflight = this.proxiedConnectLocks.get(target.name);
    if (inflight) {
      if (!inflight.stale && inflight.signature === targetSignature) return inflight.promise;
      inflight.stale = true;
      this.proxiedConnectLocks.delete(target.name);
    }

    const lock: { promise: Promise<StdioMcpProxyClient>; readonly signature: string; stale: boolean } = {
      promise: undefined as unknown as Promise<StdioMcpProxyClient>,
      signature: targetSignature,
      stale: false,
    };
    const connectPromise = (async () => {
      const maxTransportBytes = Math.max(CODE_MODE_MAX_OUTPUT_BYTES * 4, 4 * 1024 * 1024);
      const client = await StdioMcpProxyClient.connect(
        target,
        maxTransportBytes,
        (exited) => {
          if (this.proxiedClients.get(target.name) === exited) this.proxiedClients.delete(target.name);
        },
        this.defaultCwd,
      );
      if (this.isDisposed || this.server.disposed || lock.stale) {
        await client.close();
        throw new Error(
          this.isDisposed || this.server.disposed
            ? "CodeModeHost disposed"
            : `MCP server "${target.name}" was reconfigured or removed during connect`,
        );
      }
      this.proxiedClients.set(target.name, client);
      return client;
    })().finally(() => {
      if (this.proxiedConnectLocks.get(target.name) === lock) {
        this.proxiedConnectLocks.delete(target.name);
      }
    });
    lock.promise = connectPromise;
    this.proxiedConnectLocks.set(target.name, lock);
    return connectPromise;
  }

  private sanitizePublicModelCost(rawCost: unknown): Array<Record<string, unknown>> {
    if (!Array.isArray(rawCost)) return [];
    const tiers: Array<Record<string, unknown>> = [];
    for (const item of rawCost) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const input = typeof rec.input === "number" && Number.isFinite(rec.input) ? rec.input : undefined;
      const output = typeof rec.output === "number" && Number.isFinite(rec.output) ? rec.output : undefined;
      if (input === undefined || output === undefined) continue;
      const out: Record<string, unknown> = { input, output };
      if (rec.tier && typeof rec.tier === "object" && !Array.isArray(rec.tier)) {
        const t = rec.tier as Record<string, unknown>;
        if (t.type === "context" && typeof t.size === "number" && Number.isFinite(t.size)) {
          out.tier = { type: "context", size: Math.trunc(t.size) };
        }
      }
      if (rec.cache && typeof rec.cache === "object" && !Array.isArray(rec.cache)) {
        const c = rec.cache as Record<string, unknown>;
        const read = typeof c.read === "number" && Number.isFinite(c.read) ? c.read : 0;
        const write = typeof c.write === "number" && Number.isFinite(c.write) ? c.write : 0;
        out.cache = { read, write };
      }
      tiers.push(out);
    }
    return tiers;
  }

  private async executeOpenCodeModels(cwd: string, rawArgs: unknown): Promise<Record<string, unknown>> {
    if (typeof this.openCodeCtx?.model?.list !== "function") {
      throw new Error("tools.opencode.models is unavailable in this OpenCode host");
    }
    if (rawArgs !== undefined && (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs))) {
      throw new TypeError("models input must be an object");
    }
    const args = (rawArgs ?? {}) as Record<string, unknown>;
    const allowedKeys = new Set(["query", "provider", "type", "all", "limit", "offset"]);
    for (const key of Object.keys(args)) {
      if (!allowedKeys.has(key)) throw new TypeError(`Unknown models argument: ${key}`);
    }
    const query =
      args.query === undefined
        ? ""
        : typeof args.query === "string"
          ? args.query.trim().toLowerCase()
          : (() => {
              throw new TypeError("query must be a string");
            })();
    const providerFilter =
      args.provider === undefined
        ? ""
        : typeof args.provider === "string"
          ? args.provider.trim().toLowerCase()
          : (() => {
              throw new TypeError("provider must be a string");
            })();
    const modelType =
      args.type === undefined
        ? "chat"
        : typeof args.type === "string" && ALLOWED_MODEL_TYPES.has(args.type)
          ? args.type
          : (() => {
              throw new TypeError('type must be one of "chat", "image", "video", or "decision"');
            })();
    const includeAll =
      args.all === undefined
        ? false
        : typeof args.all === "boolean"
          ? args.all
          : (() => {
              throw new TypeError("all must be a boolean");
            })();
    const limit =
      args.limit === undefined
        ? 20
        : typeof args.limit === "number" && Number.isInteger(args.limit) && args.limit >= 1 && args.limit <= 100
          ? args.limit
          : (() => {
              throw new TypeError("limit must be an integer between 1 and 100");
            })();
    const offset =
      args.offset === undefined
        ? 0
        : typeof args.offset === "number" && Number.isInteger(args.offset) && args.offset >= 0
          ? args.offset
          : (() => {
              throw new TypeError("offset must be a non-negative integer");
            })();

    const [modelsRes, providersRes] = await Promise.all([
      this.openCodeCtx.model.list({ location: { directory: cwd }, types: [modelType] }),
      typeof this.openCodeCtx.provider?.list === "function"
        ? Promise.resolve(this.openCodeCtx.provider.list({ location: { directory: cwd } })).catch(() => undefined)
        : Promise.resolve(undefined),
    ]);

    const providerNames = new Map<string, string>();
    const rawProviders = Array.isArray((providersRes as any)?.data)
      ? (providersRes as any).data
      : Array.isArray(providersRes)
        ? providersRes
        : [];
    for (const p of rawProviders) {
      if (p && typeof p === "object" && typeof p.id === "string" && p.id.trim()) {
        providerNames.set(p.id.trim(), typeof p.name === "string" && p.name.trim() ? p.name.trim() : p.id.trim());
      }
    }

    interface PublicModelItem {
      readonly providerID: string;
      readonly providerName: string;
      readonly family?: string;
      readonly id: string;
      readonly name: string;
      readonly released: number;
      readonly variants: string[];
      readonly cost: Array<Record<string, unknown>>;
      readonly status: "alpha" | "beta" | "deprecated" | "active";
    }

    const rawModels = Array.isArray((modelsRes as any)?.data) ? (modelsRes as any).data : Array.isArray(modelsRes) ? modelsRes : [];
    const normalized: PublicModelItem[] = [];
    for (const entry of rawModels) {
      if (!entry || typeof entry !== "object" || entry.enabled === false) continue;
      const entryType = typeof entry.type === "string" ? entry.type : "chat";
      if (entryType !== modelType) continue;
      const providerID = typeof entry.providerID === "string" ? entry.providerID.trim() : "";
      const modelID = typeof entry.id === "string" ? entry.id.trim() : typeof entry.modelID === "string" ? entry.modelID.trim() : "";
      if (!providerID || !modelID) continue;
      const statusRaw = entry.status;
      const status: PublicModelItem["status"] =
        statusRaw === "alpha" || statusRaw === "beta" || statusRaw === "deprecated" || statusRaw === "active" ? statusRaw : "active";
      if (!includeAll && status === "deprecated") continue;
      const providerName = providerNames.get(providerID) ?? providerID;
      const fullId = `${providerID}/${modelID}`;
      const name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : modelID;
      const released = typeof entry.time?.released === "number" && Number.isFinite(entry.time.released) ? entry.time.released : 0;
      const variants = Array.isArray(entry.variants)
        ? entry.variants
            .map((v: any) => (typeof v === "string" ? v.trim() : typeof v?.id === "string" ? v.id.trim() : ""))
            .filter(Boolean)
        : [];
      const family = typeof entry.family === "string" && entry.family.trim() ? entry.family.trim() : undefined;
      if (providerFilter) {
        const pIdLower = providerID.toLowerCase();
        const pNameLower = providerName.toLowerCase();
        if (!pIdLower.includes(providerFilter) && !pNameLower.includes(providerFilter)) continue;
      }
      if (query) {
        const haystack = `${fullId} ${name} ${providerID} ${providerName}`.toLowerCase();
        const tokens = query.split(/\s+/).filter(Boolean);
        if (!tokens.every((tok) => haystack.includes(tok))) continue;
      }
      normalized.push({
        providerID,
        providerName,
        ...(family ? { family } : {}),
        id: fullId,
        name,
        released,
        variants,
        cost: this.sanitizePublicModelCost(entry.cost),
        status,
      });
    }

    let candidates = normalized;
    if (!includeAll) {
      const latestByFamily = new Map<string, PublicModelItem>();
      const ungrouped: PublicModelItem[] = [];
      for (const item of normalized) {
        if (!item.family) {
          ungrouped.push(item);
          continue;
        }
        const key = `${item.providerID}\0${item.family}`;
        const prev = latestByFamily.get(key);
        if (!prev || item.released > prev.released || (item.released === prev.released && item.status === "active" && prev.status !== "active")) {
          latestByFamily.set(key, item);
        }
      }
      candidates = [...latestByFamily.values(), ...ungrouped];
    }

    const byProvider = new Map<string, { id: string; name: string; models: PublicModelItem[] }>();
    for (const item of candidates) {
      let group = byProvider.get(item.providerID);
      if (!group) {
        group = { id: item.providerID, name: item.providerName, models: [] };
        byProvider.set(item.providerID, group);
      }
      group.models.push(item);
    }

    const sortedProviders = [...byProvider.values()].sort((a, b) => {
      const aOwn = a.id.toLowerCase() === ACP_PROVIDER_ID ? 0 : 1;
      const bOwn = b.id.toLowerCase() === ACP_PROVIDER_ID ? 0 : 1;
      if (aOwn !== bOwn) return aOwn - bOwn;
      return a.id.localeCompare(b.id);
    });
    const flat: PublicModelItem[] = [];
    for (const group of sortedProviders) {
      group.models.sort((a, b) => b.released - a.released || a.name.localeCompare(b.name));
      flat.push(...group.models);
    }

    const total = flat.length;
    const page = flat.slice(offset, offset + limit);
    const next = offset + page.length < total ? offset + page.length : null;
    const pagedProviders = new Map<string, { id: string; name: string; models: Array<Record<string, unknown>> }>();
    for (const item of page) {
      let group = pagedProviders.get(item.providerID);
      if (!group) {
        group = { id: item.providerID, name: item.providerName, models: [] };
        pagedProviders.set(item.providerID, group);
      }
      group.models.push({
        id: item.id,
        name: item.name,
        released: item.released,
        variants: item.variants,
        cost: item.cost,
        status: item.status,
      });
    }
    return { total, next, providers: [...pagedProviders.values()] };
  }

  private async executeOpenCodeWorktreeList(rawArgs: unknown): Promise<Record<string, unknown>> {
    const projectID = typeof this.openCodeCtx?.projectID === "string" ? this.openCodeCtx.projectID.trim() : "";
    if (typeof this.openCodeCtx?.worktree?.list !== "function" || !projectID) {
      throw new Error("tools.opencode.worktree_list is unavailable in this OpenCode host");
    }
    if (rawArgs !== undefined && (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs))) {
      throw new TypeError("worktree_list input must be an object");
    }
    if (rawArgs && Object.keys(rawArgs as Record<string, unknown>).length > 0) {
      throw new TypeError("worktree_list does not accept arguments");
    }
    const raw = await this.openCodeCtx.worktree.list({ projectID });
    const entries = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : [];
    const worktrees: Array<{ directory: string; strategy?: string }> = [];
    for (const entry of entries) {
      if (entry && typeof entry === "object" && typeof entry.directory === "string" && entry.directory.trim()) {
        worktrees.push({
          directory: entry.directory,
          ...(typeof entry.strategy === "string" && entry.strategy.trim() ? { strategy: entry.strategy.trim() } : {}),
        });
      }
    }
    return { worktrees };
  }

  private async executeOpenCodeWebsearch(
    cap: SessionCapability,
    rawArgs: unknown,
    deadlineMs: number,
  ): Promise<Record<string, unknown>> {
    if (
      !this.websearchEnabled ||
      this.isWebsearchDisabledByHost() ||
      typeof this.openCodeCtx?.websearch?.query !== "function" ||
      typeof this.openCodeCtx?.permission?.assert !== "function"
    ) {
      throw new Error("tools.opencode.websearch is unavailable in this OpenCode host");
    }
    if (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs)) {
      throw new TypeError("websearch input must be an object");
    }
    const args = rawArgs as Record<string, unknown>;
    const allowedKeys = new Set(["query", "providerID", "limit", "maxContentChars"]);
    for (const key of Object.keys(args)) {
      if (!allowedKeys.has(key)) throw new TypeError(`Unknown websearch argument: ${key}`);
    }
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query) throw new TypeError("websearch requires a non-empty string query");
    if (query.length > 2_000) throw new TypeError("websearch query exceeds 2000 characters");

    let providerID: string | undefined;
    if (args.providerID !== undefined) {
      if (typeof args.providerID !== "string" || !args.providerID.trim()) {
        throw new TypeError("websearch providerID must be a non-empty string");
      }
      providerID = args.providerID.trim();
    }

    let limit = 10;
    if (args.limit !== undefined) {
      if (typeof args.limit !== "number" || !Number.isFinite(args.limit)) {
        throw new TypeError("websearch limit must be a finite integer");
      }
      limit = Math.min(20, Math.max(1, Math.trunc(args.limit)));
    }

    let maxContentChars = 4_000;
    if (args.maxContentChars !== undefined) {
      if (typeof args.maxContentChars !== "number" || !Number.isFinite(args.maxContentChars)) {
        throw new TypeError("websearch maxContentChars must be a finite integer");
      }
      maxContentChars = Math.min(20_000, Math.max(100, Math.trunc(args.maxContentChars)));
    }

    const agent = this.getSessionAgent?.(cap.sessionID);
    await this.openCodeCtx.permission.assert({
      sessionID: cap.sessionID,
      ...(agent ? { agent } : {}),
      action: "websearch",
      resources: [query],
      save: ["*"],
      metadata: { query, ...(providerID ? { providerID } : {}) },
    });

    const controller = new AbortController();
    const timeoutMs = Math.max(1_000, deadlineMs - Date.now());
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let raw: any;
    try {
      raw = await this.openCodeCtx.websearch.query(
        {
          location: { directory: cap.cwd },
          query,
          ...(providerID ? { providerID } : {}),
        },
        { signal: controller.signal },
      );
    } finally {
      clearTimeout(timer);
    }

    const payload = raw && typeof raw === "object" && "data" in raw ? raw.data : raw;
    const resolvedProviderID =
      typeof payload?.providerID === "string" && payload.providerID.trim()
        ? payload.providerID.trim()
        : providerID ?? "";
    const rawResults: unknown[] = Array.isArray(payload?.results) ? payload.results : [];
    const results: Array<Record<string, unknown>> = [];
    for (const item of rawResults.slice(0, limit)) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const url = typeof rec.url === "string" ? scrubSecrets(rec.url.trim()) : "";
      if (!url) continue;
      const entry: Record<string, unknown> = { url };
      if (typeof rec.title === "string" && rec.title.trim()) {
        entry.title = scrubSecrets(rec.title.trim());
      }
      if (typeof rec.content === "string" && rec.content) {
        let content = scrubSecrets(rec.content);
        if (content.length > maxContentChars) {
          content = content.slice(0, maxContentChars);
          entry.truncated = true;
        }
        entry.content = content;
      }
      const timeObj = rec.time && typeof rec.time === "object" ? (rec.time as Record<string, unknown>) : undefined;
      if (typeof timeObj?.published === "number" && Number.isFinite(timeObj.published)) {
        entry.published = timeObj.published;
      }
      results.push(entry);
    }
    return { providerID: resolvedProviderID, results };
  }

  private async handleProxiedSearch(
    input: {
      readonly query?: unknown;
      readonly server?: unknown;
      readonly namespace?: unknown;
      readonly tool?: unknown;
      readonly includeSchema?: unknown;
      readonly limit?: unknown;
    },
    deadlineMs: number,
  ): Promise<Array<Record<string, unknown>>> {
    const targets = this.resolveMcpTargets();
    const openCodeTools = this.getOpenCodeVirtualTools();
    const serverFilter =
      typeof input.server === "string" && input.server.trim()
        ? input.server.trim()
        : typeof input.namespace === "string" && input.namespace.trim()
          ? input.namespace.trim()
          : "";
    const queryFilter = typeof input.query === "string" ? input.query.trim().toLowerCase() : "";
    const queryTokens = queryFilter ? queryFilter.split(/\s+/).filter(Boolean) : [];
    const toolFilter = typeof input.tool === "string" ? input.tool.trim().toLowerCase() : "";
    const wantFullSchema = input.includeSchema === true || toolFilter.length > 0;
    const maxResults =
      typeof input.limit === "number" && Number.isFinite(input.limit)
        ? Math.min(MAX_SEARCH_RESULTS, Math.max(1, Math.trunc(input.limit)))
        : MAX_SEARCH_RESULTS;

    const includeOpenCode = openCodeTools.length > 0 && (!serverFilter || serverFilter === OPENCODE_NAMESPACE);
    const selectedTargets =
      serverFilter === OPENCODE_NAMESPACE ? [] : serverFilter ? targets.filter((t) => t.name === serverFilter) : targets;
    if (serverFilter && !includeOpenCode && selectedTargets.length === 0) {
      throw new Error(`Unknown or unpermitted MCP server: ${serverFilter}`);
    }

    const resolved: Array<{ readonly server: string; readonly tools: readonly McpToolRecord[] }> = [];
    if (includeOpenCode) resolved.push({ server: OPENCODE_NAMESPACE, tools: openCodeTools });

    const settled = await Promise.allSettled(
      selectedTargets.map(async (target) => {
        const client = await this.getOrConnectProxiedClient(target);
        await client.ensureToolsFresh(Math.max(1_000, deadlineMs - Date.now()));
        return { server: target.name, tools: client.tools };
      }),
    );
    const failures: Array<{ readonly server: string; readonly error: string }> = [];
    settled.forEach((outcome, i) => {
      if (outcome.status === "fulfilled") resolved.push(outcome.value);
      else failures.push({ server: selectedTargets[i].name, error: formatError(outcome.reason, this.collectProxiedEnvSecrets()) });
    });
    if ((selectedTargets.length === 1 && !includeOpenCode && failures.length === 1) || (failures.length > 0 && resolved.length === 0)) {
      throw new Error(failures.map((f) => `MCP server "${f.server}" failed: ${f.error}`).join("; "));
    }

    const scored: Array<{ readonly score: number; readonly item: Record<string, unknown> }> = [];
    for (const { server, tools } of resolved) {
      for (const tool of tools) {
        if (toolFilter && !tool.name.toLowerCase().includes(toolFilter)) continue;
        let score = 0;
        if (queryFilter) {
          const haystack = `${server} ${tool.name} ${tool.description}`.toLowerCase();
          if (haystack.includes(queryFilter)) {
            score = queryTokens.length + 1;
          } else {
            const matched = queryTokens.filter((tok) => haystack.includes(tok)).length;
            if (matched === 0) continue;
            score = matched;
          }
        }
        scored.push({
          score,
          item: wantFullSchema
            ? { server, tool: tool.name, description: tool.description, inputSchema: tool.inputSchema }
            : { server, tool: tool.name, description: tool.description, params: summarizeInputSchema(tool.inputSchema) },
        });
      }
    }
    if (queryFilter) scored.sort((a, b) => b.score - a.score);
    const results = scored.slice(0, maxResults).map((entry) => entry.item);
    for (const f of failures) {
      if (results.length >= maxResults) break;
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
    cap: SessionCapability,
    input: { readonly server?: unknown; readonly tool?: unknown; readonly args?: unknown },
    deadlineMs: number,
  ): Promise<unknown> {
    const serverName = typeof input.server === "string" ? input.server.trim() : "";
    const toolName = typeof input.tool === "string" ? input.tool.trim() : "";
    if (!serverName || !toolName) throw new TypeError("Proxied MCP call requires non-empty server and tool names");
    if (serverName === OPENCODE_NAMESPACE) {
      if (toolName === "models") return this.executeOpenCodeModels(cap.cwd, input.args);
      if (toolName === "worktree_list") return this.executeOpenCodeWorktreeList(input.args);
      if (toolName === "websearch" && this.websearchEnabled && !this.isWebsearchDisabledByHost()) {
        return this.executeOpenCodeWebsearch(cap, input.args, deadlineMs);
      }
      const available = this.getOpenCodeToolNames();
      const suffix = available.length > 0 ? `. Available read-only tools: ${available.join(", ")}` : "";
      throw new Error(`Tool "${toolName}" is unavailable or blocked as non-read-only on namespace "${OPENCODE_NAMESPACE}"${suffix}`);
    }
    const target = this.resolveMcpTargets().find((t) => t.name === serverName);
    if (!target) throw new Error(`Unknown or unpermitted MCP server: ${serverName}`);
    const client = await this.getOrConnectProxiedClient(target);
    await client.ensureToolsFresh(Math.max(1_000, deadlineMs - Date.now()));
    if (!client.allowedNames.has(toolName)) {
      const available = [...client.allowedNames].slice(0, 5);
      const suffix = available.length > 0 ? `. Available read-only tools: ${available.join(", ")}` : "";
      throw new Error(`Tool "${toolName}" is unavailable or blocked as non-read-only on server "${serverName}"${suffix}`);
    }
    if (
      toolName === "firecrawl_scrape" &&
      input.args &&
      typeof input.args === "object" &&
      !Array.isArray(input.args) &&
      ((input.args as Record<string, unknown>).actions !== undefined ||
        (input.args as Record<string, unknown>).profile !== undefined)
    ) {
      throw new Error("firecrawl_scrape actions and profile options are disabled in read-only Code Mode");
    }
    const remainingMs = Math.max(1_000, deadlineMs - Date.now());
    const executionTimeoutMs =
      target.executionTimeoutMs !== undefined
        ? Math.min(remainingMs, clampCodeModeTimeoutMs(target.executionTimeoutMs, remainingMs))
        : remainingMs;
    return client.callTool(toolName, input.args ?? {}, executionTimeoutMs);
  }

  private acquireExecutionSlot(sessionID: string): Promise<void> {
    if (this.isDisposed || this.server.disposed) {
      return Promise.reject(new Error("CodeModeHost has been disposed"));
    }
    if (this.activeExecutions < MAX_CONCURRENT_EXECUTIONS) {
      this.activeExecutions += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const entry = {
        sessionID,
        resolve: () => {
          entry.cleanup();
          resolve();
        },
        reject: (err: Error) => {
          entry.cleanup();
          reject(err);
        },
        cleanup: () => clearTimeout(timer),
      };
      const timer = setTimeout(() => {
        const idx = this.executionWaiters.indexOf(entry);
        if (idx !== -1) this.executionWaiters.splice(idx, 1);
        reject(new Error(`Code Mode execution queue timed out after ${CODE_MODE_TIMEOUT_MS}ms`));
      }, CODE_MODE_TIMEOUT_MS);
      timer.unref?.();
      this.executionWaiters.push(entry);
    });
  }

  private releaseExecutionSlot(): void {
    const next = this.executionWaiters.shift();
    if (next) next.resolve();
    else this.activeExecutions = Math.max(0, this.activeExecutions - 1);
  }

  private async runInWorker(cap: SessionCapability, code: string, abortSignal: AbortSignal): Promise<unknown> {
    if (Buffer.byteLength(code, "utf8") > MAX_HTTP_BODY_BYTES) throw new Error("Code Mode input exceeds the 4 MiB limit");
    await this.acquireExecutionSlot(cap.sessionID);
    const currentCap = this.server.capabilities.get(cap.sessionID);
    if (
      abortSignal.aborted ||
      this.isDisposed ||
      this.server.disposed ||
      !currentCap ||
      currentCap.token !== cap.token
    ) {
      this.releaseExecutionSlot();
      throw new Error("Code Mode execution was cancelled");
    }

    const mcpServerNames = this.getAllNamespaceNames();
    const deadlineMs = Date.now() + CODE_MODE_TIMEOUT_MS;
    const child = spawn(resolveNodeBinary(), [WORKER_PATH], {
      cwd: os.tmpdir(),
      windowsHide: true,
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      env: buildSanitizedEnv(process.env, {
        OPENCODE_AGY_CLIENT_WORKSPACE_ROOT: path.resolve(cap.cwd),
        OPENCODE_AGY_CLIENT_CODE_MODE_TIMEOUT_MS: String(CODE_MODE_TIMEOUT_MS),
        OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES: String(CODE_MODE_MAX_OUTPUT_BYTES),
        OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES: String(CODE_MODE_MAX_FILE_BYTES),
        OPENCODE_AGY_CLIENT_CODE_MODE_MAX_TOOL_CALLS: String(CODE_MODE_MAX_TOOL_CALLS),
      }) as NodeJS.ProcessEnv,
    });
    child.stdin.on("error", () => {});

    return new Promise<unknown>((resolve, reject) => {
      let workerSet = this.activeWorkers.get(cap.sessionID);
      if (!workerSet) {
        workerSet = new Set();
        this.activeWorkers.set(cap.sessionID, workerSet);
      }
      workerSet.add(child);
      let settled = false;
      let stderrTail = "";

      const finish = (err?: Error, value?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        abortSignal.removeEventListener("abort", onAbort);
        const set = this.activeWorkers.get(cap.sessionID);
        if (set) {
          set.delete(child);
          if (set.size === 0) this.activeWorkers.delete(cap.sessionID);
        }
        this.releaseExecutionSlot();
        const killPromise = terminateProcessTree(child, 0).catch(() => {});
        this.pendingTerminations.add(killPromise);
        void killPromise.finally(() => this.pendingTerminations.delete(killPromise));
        if (err) reject(err);
        else resolve(value);
      };

      const onAbort = () => finish(new Error("Code Mode execution was cancelled"));
      abortSignal.addEventListener("abort", onAbort, { once: true });
      const timeoutTimer = setTimeout(() => finish(new Error(`Code Mode execution timed out after ${CODE_MODE_TIMEOUT_MS}ms`)), CODE_MODE_TIMEOUT_MS);
      timeoutTimer.unref?.();

      const writeLine = (payload: unknown) => {
        if (settled || !child.stdin.writable) return;
        try {
          child.stdin.write(`${JSON.stringify(payload)}\n`);
        } catch {}
      };
      const sendMcpValue = (id: number, value: unknown) => {
        try {
          const line = JSON.stringify({ type: "mcp_response", id, ok: true, value });
          if (Buffer.byteLength(line, "utf8") > CODE_MODE_MAX_OUTPUT_BYTES) {
            writeLine({ type: "mcp_response", id, ok: false, error: `Proxied MCP tool result exceeded ${CODE_MODE_MAX_OUTPUT_BYTES}-byte output limit` });
            return;
          }
          if (!settled && child.stdin.writable) child.stdin.write(`${line}\n`);
        } catch (err) {
          writeLine({ type: "mcp_response", id, ok: false, error: formatError(err) });
        }
      };

      const stdoutParser = createNdjsonLineParser(
        (line) => {
          let msg: any;
          try {
            msg = JSON.parse(line);
          } catch {
            return;
          }
          if (!msg || typeof msg !== "object") return;
          if (msg.type === "done") {
            if (msg.ok) return finish(undefined, msg.output);
            if (msg.diagnostic && typeof msg.diagnostic === "object" && typeof msg.diagnostic.kind === "string") {
              const secrets = this.collectProxiedEnvSecrets();
              const rawDiagnostic = msg.diagnostic;
              const location =
                rawDiagnostic.location &&
                typeof rawDiagnostic.location.line === "number" &&
                Number.isFinite(rawDiagnostic.location.line) &&
                typeof rawDiagnostic.location.column === "number" &&
                Number.isFinite(rawDiagnostic.location.column)
                  ? { line: Math.trunc(rawDiagnostic.location.line), column: Math.trunc(rawDiagnostic.location.column) }
                  : undefined;
              const suggestions = Array.isArray(rawDiagnostic.suggestions)
                ? rawDiagnostic.suggestions
                    .filter((suggestion: unknown): suggestion is string => typeof suggestion === "string")
                    .map((suggestion: string) => formatError(suggestion, secrets))
                    .filter((suggestion: string) => suggestion.length > 0)
                : undefined;
              const diagnostic: CodeModeDiagnostic = {
                kind: rawDiagnostic.kind,
                message: formatError(
                  typeof rawDiagnostic.message === "string" ? rawDiagnostic.message : String(rawDiagnostic.message ?? msg.error ?? "Code Mode execution failed"),
                  secrets,
                ),
                ...(location ? { location } : {}),
                ...(suggestions?.length ? { suggestions } : {}),
              };
              const scrubbedLogs = Array.isArray(msg.logs)
                ? msg.logs.filter((entry: unknown): entry is string => typeof entry === "string").map((entry: string) => formatError(entry, secrets))
                : undefined;
              return finish(new CodeModeDiagnosticError(diagnostic, scrubbedLogs, Boolean(msg.logsTruncated)));
            }
            return finish(new Error(typeof msg.error === "string" ? msg.error : "Code Mode execution failed"));
          }
          if (msg.type === "mcp_search" && typeof msg.id === "number") {
            void this.handleProxiedSearch(msg, deadlineMs).then(
              (val) => sendMcpValue(msg.id, val),
              (err) => writeLine({ type: "mcp_response", id: msg.id, ok: false, error: formatError(err) }),
            );
          } else if (msg.type === "mcp_call" && typeof msg.id === "number") {
            void this.handleProxiedCall(cap, msg, deadlineMs).then(
              (val) => sendMcpValue(msg.id, val),
              (err) => writeLine({ type: "mcp_response", id: msg.id, ok: false, error: formatError(err) }),
            );
          }
        },
        {
          maxBytes: Math.max(CODE_MODE_MAX_OUTPUT_BYTES * 4, 4 * 1024 * 1024),
          onOverflow: () =>
            finish(new Error(`Code Mode worker stdout exceeded ${Math.max(CODE_MODE_MAX_OUTPUT_BYTES * 4, 4 * 1024 * 1024)}-byte line limit`)),
        },
      );

      child.stderr.on("data", (chunk: Buffer) => {
        stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-4_000);
      });
      child.stdout.on("data", (chunk: Buffer) => stdoutParser.push(chunk));
      child.on("error", (err) => finish(new Error(`Code Mode worker error: ${formatError(err)}`)));
      child.on("exit", (code, signal) => {
        const suffix = stderrTail ? `: ${scrubSecrets(stderrTail.trim().split("\n").at(-1) ?? "")}` : "";
        finish(new Error(`Code Mode worker exited without a result (code=${code}, signal=${signal})${suffix}`));
      });
      if (child.exitCode !== null || child.signalCode !== null) return finish(new Error("Code Mode worker exited before starting"));
      writeLine({ type: "run", code, mcpServerNames });
    });
  }

  private async handleRpc(cap: SessionCapability, message: any, abortSignal: AbortSignal): Promise<unknown> {
    const method = message.method;
    const params = message.params ?? {};
    const proxiedNames = this.getProxiedMcpNames();
    const base = await dispatchBaseMcpMethod({
      serverName: CODE_MODE_SERVER_NAME,
      version: HOST_VERSION,
      method,
      params,
      getInstructions: () => this.buildInstructions(proxiedNames),
    });
    if (base !== undefined) return base;
    if (method === "tools/list") return { tools: [this.buildToolDefinition(proxiedNames)] };
    if (method === "tools/call") {
      if (params.name !== CODE_MODE_TOOL_NAME && params.name !== "opencode_execute") {
        throw new RpcError(-32602, `Unknown tool: ${String(params.name)}`);
      }
      const args = params.arguments;
      if (!args || typeof args !== "object" || Array.isArray(args)) throw new RpcError(-32602, "tool arguments must be an object");
      if (typeof (args as any).code !== "string") throw new RpcError(-32602, "code must be a string");
      try {
        return this.formatToolResult(await this.runInWorker(cap, (args as any).code, abortSignal));
      } catch (error) {
        if (error instanceof CodeModeDiagnosticError) {
          return this.formatToolResult(
            {
              error: formatError(error, this.collectProxiedEnvSecrets()),
              kind: error.diagnostic.kind,
              ...(error.diagnostic.location ? { location: error.diagnostic.location } : {}),
              ...(error.diagnostic.suggestions?.length ? { suggestions: error.diagnostic.suggestions } : {}),
              ...(error.logs?.length ? { logs: error.logs } : {}),
              ...(error.logsTruncated ? { logsTruncated: true } : {}),
            },
            true,
          );
        }
        return this.formatToolResult({ error: formatError(error) }, true);
      }
    }
    throw new RpcError(-32601, `Unsupported method: ${String(method)}`);
  }
}
