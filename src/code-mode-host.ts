import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { scrubSecrets, terminateProcessTree } from "./binary.js";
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

const WORKER_PATH = fileURLToPath(new URL("./code-mode-mcp.mjs", import.meta.url));
const HOST_VERSION = "0.2.0";
const SUPPORTED_MCP_VERSIONS = ["2026-07-28"];
const MAX_HTTP_BODY_BYTES = 4 * 1024 * 1024;
const MAX_CONCURRENT_EXECUTIONS = 4;
const MAX_SEARCH_RESULTS = 50;

const SAFE_WORKER_ENV_KEYS = new Set([
  "COMSPEC",
  "HOME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "TEMP",
  "TMP",
  "TMPDIR",
  "TZ",
  "USERPROFILE",
  "WINDIR",
]);

const MUTATING_MCP_TOOL_PATTERN =
  /(?:^|_|-)(?:create|delete|remove|update|write|edit|patch|save|run|interact|stop|feedback|set|put|post|send|execute|eval|click|fill|press|navigate|upload|deploy|install|kill|cancel|reset|clear|drop|modify)(?:$|_|-)/i;

interface SessionCapability {
  readonly sessionID: string;
  cwd: string;
  readonly token: string;
  readonly tokenHash: Buffer;
}

interface McpToolRecord {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

interface ProxiedMcpConnection {
  readonly target: CodeModeProxiedMcpTarget;
  readonly tools: readonly McpToolRecord[];
  readonly allowedNames: ReadonlySet<string>;
  callTool(toolName: string, args: unknown, timeoutMs: number): Promise<unknown>;
  close(): Promise<void>;
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

function sha256(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

function formatError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return scrubSecrets(message).slice(0, 4_000);
}

/**
 * Determines whether an upstream MCP tool descriptor is safe for read-only Code Mode exposure.
 */
export function isReadOnlyMcpTool(tool: {
  readonly name?: unknown;
  readonly annotations?: {
    readonly readOnlyHint?: unknown;
    readonly destructiveHint?: unknown;
  };
}): boolean {
  const name = typeof tool?.name === "string" ? tool.name.trim() : "";
  if (!name) return false;
  if (tool.annotations?.destructiveHint === true) return false;
  if (tool.annotations?.readOnlyHint === false) return false;
  if (MUTATING_MCP_TOOL_PATTERN.test(name)) return false;
  return true;
}

function buildWorkerEnv(cwd: string, limits: NormalizedCodeModeOptions): Record<string, string> {
  const env: Record<string, string> = {
    OPENCODE_AGY_CLIENT_WORKSPACE_ROOT: path.resolve(cwd),
    OPENCODE_AGY_CLIENT_CODE_MODE_TIMEOUT_MS: String(limits.timeoutMs),
    OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES: String(limits.maxOutputBytes),
    OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES: String(limits.maxFileBytes),
    OPENCODE_AGY_CLIENT_CODE_MODE_MAX_TOOL_CALLS: String(limits.maxToolCalls),
  };
  const safeLower = new Set([...SAFE_WORKER_ENV_KEYS].map((k) => k.toLowerCase()));
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v !== "string") continue;
    if (process.platform === "win32" ? safeLower.has(k.toLowerCase()) : SAFE_WORKER_ENV_KEYS.has(k)) {
      env[k] = v;
    }
  }
  return env;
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

function normalizeToolsList(rawTools: unknown): {
  readonly tools: McpToolRecord[];
  readonly allowedNames: Set<string>;
} {
  const list = Array.isArray(rawTools) ? rawTools : [];
  const tools: McpToolRecord[] = [];
  const allowedNames = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== "object" || !isReadOnlyMcpTool(item as any)) continue;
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

class StdioMcpProxyClient implements ProxiedMcpConnection {
  private readonly proc: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<
    number,
    {
      readonly resolve: (val: unknown) => void;
      readonly reject: (err: Error) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();
  private nextId = 1;
  private stdoutBuf = "";
  private readonly decoder = new StringDecoder("utf8");
  private stderrTail = "";
  private closed = false;
  readonly allowedNames: ReadonlySet<string>;
  readonly tools: readonly McpToolRecord[];

  private constructor(
    readonly target: Extract<CodeModeProxiedMcpTarget, { type: "stdio" }>,
    proc: ChildProcessWithoutNullStreams,
    tools: McpToolRecord[],
    allowedNames: Set<string>,
  ) {
    this.proc = proc;
    this.tools = tools;
    this.allowedNames = allowedNames;
  }

  static async connect(
    target: Extract<CodeModeProxiedMcpTarget, { type: "stdio" }>,
    defaultCwd: string,
    onExit: () => void,
  ): Promise<StdioMcpProxyClient> {
    const proc = spawn(target.command, [...target.args], {
      cwd: defaultCwd,
      windowsHide: true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...target.env },
    });
    proc.stdin.on("error", () => {});

    const pending = new Map<
      number,
      {
        readonly resolve: (val: unknown) => void;
        readonly reject: (err: Error) => void;
        readonly timer: ReturnType<typeof setTimeout>;
      }
    >();
    let closed = false;
    let stderrTail = "";
    let stdoutBuf = "";
    const decoder = new StringDecoder("utf8");

    const client = new StdioMcpProxyClient(target, proc, [], new Set());
    Object.assign(client, { pending, stderrTail, stdoutBuf, decoder });

    const rejectAll = (reason: string) => {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
      }
      pending.clear();
    };

    proc.stderr.on("data", (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-4_000);
    });
    proc.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf += decoder.write(chunk);
      let newline;
      while ((newline = stdoutBuf.indexOf("\n")) !== -1) {
        const line = stdoutBuf.slice(0, newline).trim();
        stdoutBuf = stdoutBuf.slice(newline + 1);
        if (!line) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg?.id === undefined || msg?.id === null) continue;
        const entry = pending.get(Number(msg.id));
        if (!entry) continue;
        pending.delete(Number(msg.id));
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(String(msg.error?.message ?? "MCP error")));
        } else {
          entry.resolve(msg.result);
        }
      }
    });
    proc.on("error", (err) => {
      closed = true;
      rejectAll(`${target.name} process error: ${err.message}`);
      onExit();
    });
    proc.on("exit", (code, signal) => {
      closed = true;
      rejectAll(
        `${target.name} exited (code=${code}, signal=${signal})${stderrTail ? `: ${stderrTail.trim().split("\n").at(-1)}` : ""}`,
      );
      onExit();
    });

    const request = (method: string, params: unknown, timeoutMs: number): Promise<unknown> => {
      if (closed || !proc.stdin.writable) {
        return Promise.reject(new Error(`MCP server "${target.name}" is closed`));
      }
      const id = client.nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`MCP request ${target.name}.${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
        pending.set(id, { resolve, reject, timer });
        proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    };

    (client as any).sendRequest = request;
    (client as any).markClosed = () => {
      closed = true;
    };

    try {
      const startupTimeout = target.startupTimeoutMs ?? 30_000;
      await request(
        "initialize",
        {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "opencode-agy-client-code-mode", version: HOST_VERSION },
        },
        startupTimeout,
      );
      if (proc.stdin.writable && !closed) {
        proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      }
      const listed = (await request("tools/list", {}, startupTimeout)) as { readonly tools?: unknown };
      const normalized = normalizeToolsList(listed?.tools);
      (client as any).tools = normalized.tools;
      (client as any).allowedNames = normalized.allowedNames;
      return client;
    } catch (error) {
      await terminateProcessTree(proc, 0).catch(() => {});
      throw error;
    }
  }

  async callTool(toolName: string, args: unknown, timeoutMs: number): Promise<unknown> {
    const rawResult = await (this as any).sendRequest(
      "tools/call",
      { name: toolName, arguments: args ?? {} },
      timeoutMs,
    );
    return extractMcpCallResultValue(rawResult);
  }

  async close(): Promise<void> {
    (this as any).markClosed?.();
    await terminateProcessTree(this.proc, 250).catch(() => {});
  }
}

class HttpMcpProxyClient implements ProxiedMcpConnection {
  private nextId = 1;
  private mcpSessionId?: string;

  private constructor(
    readonly target: Extract<CodeModeProxiedMcpTarget, { type: "http" }>,
    readonly tools: readonly McpToolRecord[],
    readonly allowedNames: ReadonlySet<string>,
    mcpSessionId?: string,
  ) {
    this.mcpSessionId = mcpSessionId;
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
        throw new Error(`HTTP ${res.status} from MCP server "${this.target.name}"`);
      }
      const ctype = res.headers.get("content-type") ?? "";
      const bodyText = await res.text();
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
  ): Promise<HttpMcpProxyClient> {
    const client = new HttpMcpProxyClient(target, [], new Set());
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
    const listed = (await client.rpc("tools/list", {}, startupTimeout)) as { readonly tools?: unknown };
    const normalized = normalizeToolsList(listed?.tools);
    return new HttpMcpProxyClient(
      target,
      normalized.tools,
      normalized.allowedNames,
      client.mcpSessionId,
    );
  }

  async callTool(toolName: string, args: unknown, timeoutMs: number): Promise<unknown> {
    const rawResult = await this.rpc(
      "tools/call",
      { name: toolName, arguments: args ?? {} },
      timeoutMs,
    );
    return extractMcpCallResultValue(rawResult);
  }

  async close(): Promise<void> {}
}

/**
 * Serves read-only Code Mode over a lazy loopback HTTP MCP endpoint, executes
 * scripts in an isolated on-demand Node worker, and proxies allowlisted read-only
 * OpenCode MCP tools host-side.
 */
export class CodeModeHost {
  private readonly limits: NormalizedCodeModeOptions;
  private server?: http.Server;
  private port = 0;
  private startPromise?: Promise<void>;
  private disposed = false;
  private readonly capabilities = new Map<string, SessionCapability>();
  private readonly activeWorkers = new Map<string, Set<ChildProcess>>();
  private activeExecutions = 0;
  private readonly executionWaiters: Array<() => void> = [];
  private readonly proxiedClients = new Map<string, ProxiedMcpConnection>();
  private readonly proxiedConnectLocks = new Map<string, Promise<ProxiedMcpConnection>>();

  constructor(
    private readonly defaultCwd: string,
    rawOptions: CodeModeOptions | undefined,
    private readonly getOpenCodeMcpServers: () => ReadonlyArray<readonly [string, any]>,
  ) {
    this.limits = normalizeCodeModeOptions(rawOptions);
  }

  get isEnabled(): boolean {
    return this.limits.enabled;
  }

  getProxiedMcpNames(): string[] {
    if (!this.limits.enabled) return [];
    return resolveCodeModeMcpTargets(this.getOpenCodeMcpServers(), this.limits).map((t) => t.name);
  }

  private resolveMcpTargets(): CodeModeProxiedMcpTarget[] {
    return resolveCodeModeMcpTargets(this.getOpenCodeMcpServers(), this.limits);
  }

  private async ensureServer(): Promise<number> {
    if (this.disposed) throw new Error("CodeModeHost has been disposed");
    if (this.server && this.port > 0) return this.port;
    if (this.startPromise) {
      await this.startPromise;
      return this.port;
    }

    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
    this.server = server;

    this.startPromise = new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off("close", onClose);
        this.startPromise = undefined;
        if (this.server === server) this.server = undefined;
        reject(err);
      };
      const onClose = () => {
        server.off("error", onError);
        this.startPromise = undefined;
        if (this.server === server) this.server = undefined;
        reject(new Error("CodeModeHost server closed during startup"));
      };
      server.once("error", onError);
      server.once("close", onClose);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", onError);
        server.off("close", onClose);
        const addr = server.address();
        if (!addr || typeof addr === "string") {
          this.startPromise = undefined;
          reject(new Error("CodeModeHost failed to bind ephemeral loopback port"));
          return;
        }
        this.port = addr.port;
        this.startPromise = undefined;
        resolve();
      });
    });

    await this.startPromise;
    return this.port;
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
    const port = await this.ensureServer();
    const existing = this.capabilities.get(sessionID);
    const token = existing?.token ?? crypto.randomBytes(24).toString("hex");
    const cap: SessionCapability = {
      sessionID,
      cwd: path.resolve(cwd),
      token,
      tokenHash: existing?.tokenHash ?? sha256(token),
    };
    this.capabilities.set(sessionID, cap);
    return {
      type: "http",
      name: CODE_MODE_SERVER_NAME,
      url: `http://127.0.0.1:${port}/mcp/${encodeURIComponent(sessionID)}`,
      headers: [{ name: "Authorization", value: `Bearer ${token}` }],
    };
  }

  async revokeSession(sessionID: string): Promise<void> {
    this.capabilities.delete(sessionID);
    const workers = this.activeWorkers.get(sessionID);
    if (!workers) return;
    this.activeWorkers.delete(sessionID);
    await Promise.allSettled([...workers].map((w) => terminateProcessTree(w, 0)));
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.capabilities.clear();
    const allWorkers: ChildProcess[] = [];
    for (const set of this.activeWorkers.values()) {
      for (const w of set) allWorkers.push(w);
    }
    this.activeWorkers.clear();
    await Promise.allSettled(allWorkers.map((w) => terminateProcessTree(w, 0)));

    const clients = [...this.proxiedClients.values()];
    this.proxiedClients.clear();
    this.proxiedConnectLocks.clear();
    await Promise.allSettled(clients.map((c) => c.close()));

    const server = this.server;
    this.server = undefined;
    this.port = 0;
    this.startPromise = undefined;
    if (server) {
      try {
        (server as any).closeIdleConnections?.();
        (server as any).closeAllConnections?.();
      } catch {}
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1_000);
        timer.unref?.();
        try {
          server.close(() => {
            clearTimeout(timer);
            resolve();
          });
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
  }

  private buildInstructions(proxiedNames: readonly string[]): string {
    const mcpLine =
      proxiedNames.length > 0
        ? ` Configured read-only MCP namespaces: ${proxiedNames.join(", ")}. Use await search({ query?, server? }) and await tools.<server>.<tool>(args).`
        : "";
    return (
      `Use \`${CODE_MODE_TOOL_NAME}\` for multi-step read-only tasks (3+ file reads/searches with Promise.allSettled, filtering, or aggregation in JS) so one call replaces multiple turns.` +
      `${mcpLine} Return a compact JSON-serializable summary.`
    );
  }

  private buildToolDefinition(proxiedNames: readonly string[]) {
    const mcpDescription =
      proxiedNames.length > 0
        ? ` Configured read-only MCP namespaces: ${proxiedNames.join(", ")}. Call await search({ query?, server? }) to inspect schemas, then await tools.<server>.<tool>(input) (use bracket notation for hyphens, e.g. tools["osm-mcp-server"]).`
        : "";
    return {
      name: CODE_MODE_TOOL_NAME,
      title: "Code Mode",
      description:
        "Execute read-only JavaScript for batched file exploration, aggregation, and web/MCP lookup. Use `return` to produce a compact JSON-serializable value. " +
        "Workspace tools: await tools.read({ path, offset?, limit? }) -> { path, content, totalLines, truncated }; " +
        "await tools.glob({ pattern, path? }) -> { files, truncated }; " +
        "await tools.grep({ pattern, path?, include?, limit?, caseSensitive?, filesOnly?, contextLines? }) -> { matches | files, truncated }; " +
        "await tools.webfetch({ url, timeoutMs?, format? }) -> { url, status, contentType, content | json, truncated }." +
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
    if (existing) return existing;

    const inflight = this.proxiedConnectLocks.get(target.name);
    if (inflight) return inflight;

    const connectPromise = (async () => {
      const client =
        target.type === "stdio"
          ? await StdioMcpProxyClient.connect(target, this.defaultCwd, () => {
              if (this.proxiedClients.get(target.name) === client) {
                this.proxiedClients.delete(target.name);
              }
            })
          : await HttpMcpProxyClient.connect(target);
      if (this.disposed) {
        await client.close();
        throw new Error("CodeModeHost disposed");
      }
      this.proxiedClients.set(target.name, client);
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
  }): Promise<
    Array<{
      readonly server: string;
      readonly tool: string;
      readonly description: string;
      readonly inputSchema: Record<string, unknown>;
    }>
  > {
    const targets = this.resolveMcpTargets();
    const serverFilter = typeof input.server === "string" ? input.server.trim() : "";
    const queryFilter = typeof input.query === "string" ? input.query.trim().toLowerCase() : "";

    const selectedTargets = serverFilter
      ? targets.filter((t) => t.name === serverFilter)
      : targets;
    if (serverFilter && selectedTargets.length === 0) {
      throw new Error(`Unknown or unpermitted MCP server: ${serverFilter}`);
    }

    const settled = await Promise.allSettled(
      selectedTargets.map(async (target) => {
        const client = await this.getOrConnectProxiedClient(target);
        return { server: target.name, tools: client.tools };
      }),
    );

    const results: Array<{
      readonly server: string;
      readonly tool: string;
      readonly description: string;
      readonly inputSchema: Record<string, unknown>;
    }> = [];
    for (const outcome of settled) {
      if (outcome.status !== "fulfilled") continue;
      const { server, tools } = outcome.value;
      for (const tool of tools) {
        if (queryFilter) {
          const hay = `${server} ${tool.name} ${tool.description}`.toLowerCase();
          if (!hay.includes(queryFilter)) continue;
        }
        results.push({
          server,
          tool: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        });
        if (results.length >= MAX_SEARCH_RESULTS) return results;
      }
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
    const result = await client.callTool(toolName, input.args ?? {}, remainingMs);
    const serialized = JSON.stringify(result);
    if (serialized && Buffer.byteLength(serialized, "utf8") > this.limits.maxOutputBytes) {
      throw new Error(
        `Proxied MCP tool ${serverName}.${toolName} exceeded ${this.limits.maxOutputBytes}-byte output limit`,
      );
    }
    return result;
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

  private async runInWorker(
    cap: SessionCapability,
    code: string,
    abortSignal: AbortSignal,
  ): Promise<unknown> {
    if (Buffer.byteLength(code, "utf8") > MAX_HTTP_BODY_BYTES) {
      throw new Error("Code Mode input exceeds the 4 MiB limit");
    }
    await this.acquireExecutionSlot();
    if (abortSignal.aborted || this.disposed) {
      this.releaseExecutionSlot();
      throw new Error("Code Mode execution was cancelled");
    }

    const nodeBin = resolveNodeBinary();
    const mcpServerNames = this.resolveMcpTargets().map((t) => t.name);
    const deadlineMs = Date.now() + this.limits.timeoutMs;

    return new Promise<unknown>((resolve, reject) => {
      const child = spawn(nodeBin, [WORKER_PATH, "--worker"], {
        cwd: cap.cwd,
        windowsHide: true,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        env: buildWorkerEnv(cap.cwd, this.limits),
      });
      child.stdin.on("error", () => {});

      let workerSet = this.activeWorkers.get(cap.sessionID);
      if (!workerSet) {
        workerSet = new Set();
        this.activeWorkers.set(cap.sessionID, workerSet);
      }
      workerSet.add(child);

      let settled = false;
      let stdoutBuf = "";
      let stderrTail = "";
      const decoder = new StringDecoder("utf8");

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

      const writeToWorker = (payload: unknown) => {
        if (settled || !child.stdin.writable) return;
        try {
          child.stdin.write(`${JSON.stringify(payload)}\n`);
        } catch {}
      };

      child.stderr.on("data", (chunk: Buffer) => {
        stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-4_000);
      });

      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBuf += decoder.write(chunk);
        let newline;
        while ((newline = stdoutBuf.indexOf("\n")) !== -1) {
          const line = stdoutBuf.slice(0, newline).trim();
          stdoutBuf = stdoutBuf.slice(newline + 1);
          if (!line) continue;
          let msg: any;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (!msg || typeof msg !== "object") continue;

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
              .then((value) => writeToWorker({ type: "mcp_response", id: msg.id, ok: true, value }))
              .catch((err) =>
                writeToWorker({
                  type: "mcp_response",
                  id: msg.id,
                  ok: false,
                  error: formatError(err),
                }),
              );
            continue;
          }

          if (msg.type === "mcp_call" && typeof msg.id === "number") {
            void this.handleProxiedCall(msg, deadlineMs)
              .then((value) => writeToWorker({ type: "mcp_response", id: msg.id, ok: true, value }))
              .catch((err) =>
                writeToWorker({
                  type: "mcp_response",
                  id: msg.id,
                  ok: false,
                  error: formatError(err),
                }),
              );
          }
        }
      });

      child.on("error", (err) => {
        fail(new Error(`Code Mode worker error: ${formatError(err)}`));
      });

      child.on("exit", (code, signal) => {
        if (!settled) {
          const suffix = stderrTail ? `: ${scrubSecrets(stderrTail.trim().split("\n").at(-1) ?? "")}` : "";
          fail(new Error(`Code Mode worker exited without a result (code=${code}, signal=${signal})${suffix}`));
        }
      });

      writeToWorker({ type: "run", code, mcpServerNames });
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
    const modern = typeof requestedVersion === "string";
    const wrap = (payload: Record<string, unknown>) =>
      modern
        ? {
            resultType: "complete",
            ...payload,
            _meta: {
              "io.modelcontextprotocol/serverInfo": {
                name: CODE_MODE_SERVER_NAME,
                version: HOST_VERSION,
              },
            },
          }
        : payload;

    const proxiedNames = this.getProxiedMcpNames();

    if (method === "shutdown" || method === "exit" || method === "ping") {
      return wrap({});
    }
    if (method === "server/discover") {
      if (typeof requestedVersion !== "string") {
        throw new RpcError(-32602, "Missing MCP protocol version");
      }
      if (!SUPPORTED_MCP_VERSIONS.includes(requestedVersion)) {
        throw new RpcError(-32022, "Unsupported protocol version", {
          supported: SUPPORTED_MCP_VERSIONS,
          requested: requestedVersion,
        });
      }
      return wrap({
        supportedVersions: SUPPORTED_MCP_VERSIONS,
        capabilities: { tools: { listChanged: false } },
        instructions: this.buildInstructions(proxiedNames),
      });
    }
    if (method === "initialize") {
      return {
        protocolVersion: params.protocolVersion ?? "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: CODE_MODE_SERVER_NAME, version: HOST_VERSION },
        instructions: this.buildInstructions(proxiedNames),
      };
    }
    if (method === "tools/list") {
      return wrap({ tools: [this.buildToolDefinition(proxiedNames)] });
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
        return wrap(this.formatToolResult(output));
      } catch (error) {
        return wrap(this.formatToolResult({ error: formatError(error) }, true));
      }
    }
    throw new RpcError(-32601, `Unsupported method: ${String(method)}`);
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const match = /^\/mcp\/([^/]+)$/.exec(pathname);
    if (!match) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    const sessionID = decodeURIComponent(match[1]);
    const cap = this.capabilities.get(sessionID);
    const authHeader = req.headers.authorization;
    const bearer = typeof authHeader === "string" && authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
    if (!cap || !bearer || !crypto.timingSafeEqual(sha256(bearer), cap.tokenHash)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    if (req.method === "DELETE" || req.method === "GET") {
      res.writeHead(req.method === "DELETE" ? 200 : 405, { "Content-Type": "application/json" });
      res.end("{}");
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > MAX_HTTP_BODY_BYTES) {
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Payload too large" }));
        return;
      }
      chunks.push(buf);
    }

    let message: any;
    try {
      message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        }),
      );
      return;
    }

    if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message?.id ?? null,
          error: { code: -32600, message: "Invalid Request" },
        }),
      );
      return;
    }

    if (message.id === undefined || message.id === null) {
      res.writeHead(202);
      res.end();
      return;
    }

    const ac = new AbortController();
    const onClose = () => {
      if (!res.writableFinished) ac.abort();
    };
    res.on("close", onClose);

    try {
      const result = await this.handleRpc(cap, message, ac.signal);
      if (!res.writableEnded) {
        const body = Buffer.from(
          JSON.stringify({ jsonrpc: "2.0", id: message.id, result }),
          "utf8",
        );
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": String(body.byteLength),
        });
        res.end(body);
      }
    } catch (error) {
      if (!res.writableEnded) {
        const errPayload =
          error instanceof RpcError
            ? { code: error.code, message: error.message, ...(error.data ? { data: error.data } : {}) }
            : { code: -32603, message: formatError(error) };
        const body = Buffer.from(
          JSON.stringify({ jsonrpc: "2.0", id: message.id, error: errPayload }),
          "utf8",
        );
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": String(body.byteLength),
        });
        res.end(body);
      }
    } finally {
      res.off("close", onClose);
    }
  }
}
