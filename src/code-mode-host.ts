import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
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

const WORKER_PATH = fileURLToPath(new URL("./code-mode-mcp.mjs", import.meta.url));
const HOST_VERSION = "0.5.0";
const MAX_HTTP_BODY_BYTES = 4 * 1024 * 1024;
const MAX_CONCURRENT_EXECUTIONS = 4;
const MAX_SEARCH_RESULTS = 50;
const MCP_IDLE_TIMEOUT_MS = 5 * 60_000;
const REAPER_INTERVAL_MS = 60_000;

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

class StdioMcpProxyClient {
  private readonly pending = new Map<
    number,
    { readonly resolve: (val: unknown) => void; readonly reject: (err: Error) => void; readonly timer: ReturnType<typeof setTimeout> }
  >();
  private nextId = 1;
  private stderrTail = "";
  private closed = false;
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
      rejectAll(scrubSecrets(`${target.name} process error: ${err.message}`, this.envSecrets));
      onExit();
    });
    proc.on("exit", (code, signal) => {
      this.closed = true;
      const tail = scrubSecrets(this.stderrTail.trim().split("\n").at(-1) ?? "", this.envSecrets);
      rejectAll(`${target.name} exited (code=${code}, signal=${signal})${tail ? `: ${tail}` : ""}`);
      onExit();
    });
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
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  static async connect(
    target: Extract<CodeModeProxiedMcpTarget, { type: "stdio" }>,
    defaultCwd: string,
    maxTransportBytes: number,
    onExit: (client: StdioMcpProxyClient) => void,
  ): Promise<StdioMcpProxyClient> {
    const resolved = resolveStdioSpawn(target.command, target.args);
    const proc = spawn(resolved.command, [...resolved.args], {
      cwd: defaultCwd,
      windowsHide: true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      env: buildSanitizedEnv(process.env, target.env) as NodeJS.ProcessEnv,
    });
    const client = new StdioMcpProxyClient(target, proc, maxTransportBytes, () => onExit(client));
    try {
      const startupTimeout = target.startupTimeoutMs ?? 30_000;
      await client.request(
        "initialize",
        { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "opencode-agy-client-code-mode", version: HOST_VERSION } },
        startupTimeout,
      );
      if (proc.stdin.writable && !client.closed) {
        proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      }
      const listed = (await client.request("tools/list", {}, startupTimeout)) as { readonly tools?: unknown };
      const normalized = normalizeToolsList(listed?.tools, { secrets: client.envSecrets });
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
    return extractMcpCallResultValue(rawResult, this.envSecrets);
  }

  async close(): Promise<void> {
    this.closed = true;
    await terminateProcessTree(this.proc, 250).catch(() => {});
  }
}

/** Serves read-only Code Mode over a lazy loopback HTTP MCP endpoint and proxies allowlisted stdio MCP tools host-side. */
export class CodeModeHost {
  private readonly limits: NormalizedCodeModeOptions;
  private readonly server: LoopbackMcpHttpServer<SessionCapability>;
  private readonly activeWorkers = new Map<string, Set<ChildProcess>>();
  private activeExecutions = 0;
  private readonly executionWaiters: Array<() => void> = [];
  private readonly proxiedClients = new Map<string, StdioMcpProxyClient>();
  private readonly proxiedConnectLocks = new Map<string, Promise<StdioMcpProxyClient>>();
  private reaperTimer?: ReturnType<typeof setInterval>;
  private lastResolvedNodeBinary?: string;

  constructor(
    private readonly defaultCwd: string,
    rawOptions: CodeModeOptions | undefined,
    private readonly getOpenCodeMcpServers: () => ReadonlyArray<readonly [string, any]>,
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
    await this.server.ensureStarted();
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
    const workers = this.activeWorkers.get(sessionID);
    if (!workers) return;
    this.activeWorkers.delete(sessionID);
    await Promise.allSettled([...workers].map((w) => terminateProcessTree(w, 0)));
  }

  async dispose(): Promise<void> {
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = undefined;
    }
    const allWorkers = [...this.activeWorkers.values()].flatMap((set) => [...set]);
    this.activeWorkers.clear();
    await Promise.allSettled(allWorkers.map((w) => terminateProcessTree(w, 0)));
    const clients = [...this.proxiedClients.values()];
    this.proxiedClients.clear();
    this.proxiedConnectLocks.clear();
    await Promise.allSettled(clients.map((c) => c.close()));
    await this.server.dispose();
  }

  private buildInstructions(proxiedNames: readonly string[]): string {
    const base =
      `Prefer the \`${CODE_MODE_SERVER_NAME}\` MCP server's \`${CODE_MODE_TOOL_NAME}\` tool for read-only workspace discovery (tools.glob, tools.grep), reading 2 or more files or extracting and filtering slices from large files (tools.read), and web fetches (tools.webfetch).`;
    const proxied =
      proxiedNames.length > 0
        ? ` It also reaches proxied read-only OpenCode MCP servers (${proxiedNames.join(", ")}): call await search({ query?, server?, tool?, includeSchema? }) then await tools.<server>.<tool>(args).`
        : "";
    return `${base}${proxied} Combine independent read-only calls in one script with Promise.allSettled and return a compact JSON-serializable summary.`;
  }

  private buildToolDefinition(proxiedNames: readonly string[]) {
    const mcpDesc =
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
        `await tools.webfetch({ url, timeoutMs?, format?, maxChars? }) -> { url, status, contentType, content | json, truncated }.${mcpDesc} File access stays inside the workspace; shell, edit, write, process, credential, and session administration access are unavailable.`,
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

  private async getOrConnectProxiedClient(target: CodeModeProxiedMcpTarget): Promise<StdioMcpProxyClient> {
    if (target.type !== "stdio") throw new Error(`Unsupported proxied MCP transport for "${target.name}"`);
    const existing = this.proxiedClients.get(target.name);
    if (existing) {
      existing.lastUsedAt = Date.now();
      return existing;
    }
    const inflight = this.proxiedConnectLocks.get(target.name);
    if (inflight) return inflight;

    const connectPromise = (async () => {
      const maxTransportBytes = Math.max(CODE_MODE_MAX_OUTPUT_BYTES * 4, 4 * 1024 * 1024);
      const client = await StdioMcpProxyClient.connect(
        target,
        this.defaultCwd,
        maxTransportBytes,
        (exited) => {
          if (this.proxiedClients.get(target.name) === exited) this.proxiedClients.delete(target.name);
        },
      );
      if (this.server.disposed) {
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
    readonly tool?: unknown;
    readonly includeSchema?: unknown;
  }): Promise<Array<Record<string, unknown>>> {
    const targets = this.resolveMcpTargets();
    const serverFilter = typeof input.server === "string" ? input.server.trim() : "";
    const queryFilter = typeof input.query === "string" ? input.query.trim().toLowerCase() : "";
    const toolFilter = typeof input.tool === "string" ? input.tool.trim().toLowerCase() : "";
    const wantFullSchema = input.includeSchema === true || toolFilter.length > 0;
    const selectedTargets = serverFilter ? targets.filter((t) => t.name === serverFilter) : targets;
    if (serverFilter && selectedTargets.length === 0) throw new Error(`Unknown or unpermitted MCP server: ${serverFilter}`);

    const settled = await Promise.allSettled(
      selectedTargets.map(async (target) => ({ server: target.name, tools: (await this.getOrConnectProxiedClient(target)).tools })),
    );
    const resolved: Array<{ readonly server: string; readonly tools: readonly McpToolRecord[] }> = [];
    const failures: Array<{ readonly server: string; readonly error: string }> = [];
    settled.forEach((outcome, i) => {
      if (outcome.status === "fulfilled") resolved.push(outcome.value);
      else failures.push({ server: selectedTargets[i].name, error: formatError(outcome.reason, this.collectProxiedEnvSecrets()) });
    });
    if ((selectedTargets.length === 1 && failures.length === 1) || (failures.length > 0 && resolved.length === 0)) {
      throw new Error(failures.map((f) => `MCP server "${f.server}" failed: ${f.error}`).join("; "));
    }

    const results: Array<Record<string, unknown>> = [];
    for (const { server, tools } of resolved) {
      for (const tool of tools) {
        if (toolFilter && !tool.name.toLowerCase().includes(toolFilter)) continue;
        if (queryFilter && !`${server} ${tool.name} ${tool.description}`.toLowerCase().includes(queryFilter)) continue;
        results.push(
          wantFullSchema
            ? { server, tool: tool.name, description: tool.description, inputSchema: tool.inputSchema }
            : { server, tool: tool.name, description: tool.description, params: summarizeInputSchema(tool.inputSchema) },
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
    if (!serverName || !toolName) throw new TypeError("Proxied MCP call requires non-empty server and tool names");
    const target = this.resolveMcpTargets().find((t) => t.name === serverName);
    if (!target) throw new Error(`Unknown or unpermitted MCP server: ${serverName}`);
    const client = await this.getOrConnectProxiedClient(target);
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
    return client.callTool(toolName, input.args ?? {}, Math.max(1_000, deadlineMs - Date.now()));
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
        const idx = this.executionWaiters.indexOf(waiter);
        if (idx !== -1) this.executionWaiters.splice(idx, 1);
        reject(new Error(`Code Mode execution queue timed out after ${CODE_MODE_TIMEOUT_MS}ms`));
      }, CODE_MODE_TIMEOUT_MS);
      timer.unref?.();
      this.executionWaiters.push(waiter);
    });
  }

  private releaseExecutionSlot(): void {
    const next = this.executionWaiters.shift();
    if (next) next();
    else this.activeExecutions = Math.max(0, this.activeExecutions - 1);
  }

  private async runInWorker(cap: SessionCapability, code: string, abortSignal: AbortSignal): Promise<unknown> {
    if (Buffer.byteLength(code, "utf8") > MAX_HTTP_BODY_BYTES) throw new Error("Code Mode input exceeds the 4 MiB limit");
    await this.acquireExecutionSlot();
    if (abortSignal.aborted || this.server.disposed) {
      this.releaseExecutionSlot();
      throw new Error("Code Mode execution was cancelled");
    }

    const mcpServerNames = this.resolveMcpTargets().map((t) => t.name);
    const deadlineMs = Date.now() + CODE_MODE_TIMEOUT_MS;
    const child = spawn(resolveNodeBinary(), [WORKER_PATH], {
      cwd: cap.cwd,
      windowsHide: true,
      shell: false,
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
        void terminateProcessTree(child, 0);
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
            void this.handleProxiedSearch(msg).then(
              (val) => sendMcpValue(msg.id, val),
              (err) => writeLine({ type: "mcp_response", id: msg.id, ok: false, error: formatError(err) }),
            );
          } else if (msg.type === "mcp_call" && typeof msg.id === "number") {
            void this.handleProxiedCall(msg, deadlineMs).then(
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
