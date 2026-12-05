import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { AcpMcpServer } from "./code-mode-config.js";
import {
  AgyNotFoundError,
  buildAgySpawnEnv,
  resolveAcpAuthMethod,
  resolveAgyBinary,
  resolveExplicitAcpAuthMethod,
  scrubSecrets,
  terminateProcessTree,
} from "./binary.js";

export interface AcpModelVariant {
  readonly id: string;
  readonly acpModelId: string;
  readonly thoughtLevel?: string;
}

export interface AcpDiscoveredModel {
  readonly id: string;
  readonly name: string;
  readonly family?: string;
  readonly variants: readonly AcpModelVariant[];
  readonly defaultAcpModelId: string;
}

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly name?: string;
  readonly kind?: string;
}

export interface AcpPermissionRequestParams {
  readonly sessionId?: string;
  readonly toolCall?: {
    readonly toolCallId?: string;
    readonly title?: string;
    readonly name?: string;
    readonly kind?: string;
    readonly rawInput?: unknown;
    readonly locations?: ReadonlyArray<{ readonly path?: string; readonly line?: number }>;
  };
  readonly options?: ReadonlyArray<AcpPermissionOption>;
}

export type AcpPermissionOutcome =
  | { readonly outcome: "selected"; readonly optionId: string }
  | { readonly outcome: "cancelled" };

export type AcpContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  | {
      readonly type: "resource";
      readonly resource: {
        readonly uri: string;
        readonly mimeType?: string;
        readonly text?: string;
        readonly blob?: string;
      };
    }
  | {
      readonly type: "resource_link";
      readonly uri: string;
      readonly name?: string;
      readonly mimeType?: string;
    };

export interface AcpSessionUpdate {
  readonly sessionUpdate: string;
  readonly content?: { readonly type?: string; readonly text?: string } | ReadonlyArray<unknown>;
  readonly toolCallId?: string;
  readonly name?: string;
  readonly title?: string;
  readonly kind?: string;
  readonly status?: string;
  readonly args?: unknown;
  readonly rawInput?: unknown;
  readonly rawOutput?: unknown;
  readonly locations?: unknown;
  readonly used?: number;
  readonly size?: number;
  readonly [key: string]: unknown;
}

export interface AcpUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedReadTokens?: number;
  readonly cachedWriteTokens?: number;
  readonly thoughtTokens?: number;
  readonly thinkingTokens?: number;
  readonly totalTokens?: number;
  readonly input_tokens?: number;
  readonly output_tokens?: number;
  readonly cached_read_tokens?: number;
  readonly cached_write_tokens?: number;
  readonly thought_tokens?: number;
  readonly thinking_tokens?: number;
  readonly total_tokens?: number;
}

export interface AcpPromptResult {
  readonly stopReason?: string;
  readonly usage?: AcpUsage;
}

export interface AcpAuthenticateParams {
  readonly methodId?: string;
  readonly apiKey?: string;
}

export const DEFAULT_ACP_ARGS = ["acp", "--stdio"] as const;

export interface AcpProcessOptions {
  readonly cwd: string;
  readonly binaryPath?: string;
  readonly authMethod?: string;
  /** Optional command/args override for test doubles; defaults to `[resolveAgyBinary(), "acp", "--stdio"]`. */
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly mcpServers?: readonly AcpMcpServer[];
  readonly onUpdate?: (sessionId: string, update: AcpSessionUpdate) => void;
  readonly onPermissionRequest?: (
    params: AcpPermissionRequestParams,
  ) => Promise<AcpPermissionOutcome>;
  readonly onExit?: (code: number | null, signal: NodeJS.Signals | null, stderrTail: string) => void;
  readonly onLog?: (level: "warn" | "debug", message: string, meta?: Record<string, unknown>) => void;
}

export const FALLBACK_MODELS: readonly AcpDiscoveredModel[] = [
  {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon",
    family: "gemini-4-neon",
    defaultAcpModelId: "gemini-4-neon-high",
    variants: [
      { id: "low", acpModelId: "gemini-4-neon-low", thoughtLevel: "low" },
      { id: "medium", acpModelId: "gemini-4-neon-medium", thoughtLevel: "medium" },
      { id: "high", acpModelId: "gemini-4-neon-high", thoughtLevel: "high" },
      { id: "xhigh", acpModelId: "gemini-4-neon-xhigh", thoughtLevel: "xhigh" },
    ],
  },
  {
    id: "gemini-4-carbon",
    name: "Gemini 4 Carbon",
    family: "gemini-4-carbon",
    defaultAcpModelId: "gemini-4-carbon-medium",
    variants: [
      { id: "low", acpModelId: "gemini-4-carbon-low", thoughtLevel: "low" },
      { id: "medium", acpModelId: "gemini-4-carbon-medium", thoughtLevel: "medium" },
      { id: "high", acpModelId: "gemini-4-carbon-high", thoughtLevel: "high" },
    ],
  },
  {
    id: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
    family: "gemini-4-hydrogen",
    defaultAcpModelId: "gemini-4-hydrogen-medium",
    variants: [
      { id: "low", acpModelId: "gemini-4-hydrogen-low", thoughtLevel: "low" },
      { id: "medium", acpModelId: "gemini-4-hydrogen-medium", thoughtLevel: "medium" },
      { id: "high", acpModelId: "gemini-4-hydrogen-high", thoughtLevel: "high" },
      { id: "xhigh", acpModelId: "gemini-4-hydrogen-xhigh", thoughtLevel: "xhigh" },
    ],
  },
  {
    id: "gemini-pro-orchestrator-neon",
    name: "Orchestrator (Neon)",
    family: "gemini-pro-orchestrator-neon",
    defaultAcpModelId: "gemini-pro-orchestrator-neon",
    variants: [],
  },
  {
    id: "gemini-pro-orchestrator",
    name: "Orchestrator (Carbon)",
    family: "gemini-pro-orchestrator",
    defaultAcpModelId: "gemini-pro-orchestrator",
    variants: [],
  },
  {
    id: "gemini-pro-orchestrator-argon",
    name: "Orchestrator (Argon)",
    family: "gemini-pro-orchestrator-argon",
    defaultAcpModelId: "gemini-pro-orchestrator-argon",
    variants: [],
  },
  {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    family: "claude-opus-5-5",
    defaultAcpModelId: "claude-opus-5-5-medium",
    variants: [
      { id: "low", acpModelId: "claude-opus-5-5-low", thoughtLevel: "low" },
      { id: "medium", acpModelId: "claude-opus-5-5-medium", thoughtLevel: "medium" },
      { id: "high", acpModelId: "claude-opus-5-5-high", thoughtLevel: "high" },
    ],
  },
  {
    id: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    family: "claude-sonnet-5-5",
    defaultAcpModelId: "claude-sonnet-5-5-medium",
    variants: [
      { id: "low", acpModelId: "claude-sonnet-5-5-low", thoughtLevel: "low" },
      { id: "medium", acpModelId: "claude-sonnet-5-5-medium", thoughtLevel: "medium" },
      { id: "high", acpModelId: "claude-sonnet-5-5-high", thoughtLevel: "high" },
    ],
  },
];

function cleanDisplayName(raw: string | undefined, fallback: string): string {
  return (raw ?? fallback).replace(/\s*\(ACP\)\s*$/i, "").trim() || fallback;
}

/**
 * Builds the normalized OpenCode model catalog from an ACP `session/new` response.
 */
export function buildModelCatalog(sessionResult: any): readonly AcpDiscoveredModel[] {
  const availableModels: Array<{ modelId: string; name?: string }> =
    sessionResult?.models?.availableModels ?? [];
  const configOptions: Array<any> = sessionResult?.configOptions ?? [];
  const modelOpt = configOptions.find((c) => c?.id === "model");
  const thoughtOpt = configOptions.find((c) => c?.id === "thought_level");
  const thoughtOrder: string[] = Array.isArray(thoughtOpt?.options)
    ? thoughtOpt.options.map((o: any) => String(o.value))
    : ["low", "medium", "high", "xhigh", "max"];
  const knownThoughtLevels = new Set(thoughtOrder);

  const baseList: Array<{ value: string; name: string }> = Array.isArray(modelOpt?.options)
    ? modelOpt.options.map((o: any) => ({
        value: String(o.value),
        name: String(o.name ?? o.value),
      }))
    : [];

  if (baseList.length === 0 && availableModels.length === 0) {
    return FALLBACK_MODELS;
  }

  if (baseList.length === 0) {
    return availableModels.map((m) => ({
      id: m.modelId,
      name: cleanDisplayName(m.name, m.modelId),
      family: m.modelId,
      defaultAcpModelId: m.modelId,
      variants: [],
    }));
  }

  const availIds = new Set(availableModels.map((m) => m.modelId));
  const baseIds = new Set(baseList.map((b) => b.value));
  const matchedAvailIds = new Set<string>();

  const catalog: AcpDiscoveredModel[] = baseList.map((base) => {
    const variants: AcpModelVariant[] = [];
    if (availIds.has(base.value)) {
      matchedAvailIds.add(base.value);
    }

    for (const level of thoughtOrder) {
      const candidate = `${base.value}-${level}`;
      if (availIds.has(candidate) && !baseIds.has(candidate)) {
        variants.push({ id: level, acpModelId: candidate, thoughtLevel: level });
        matchedAvailIds.add(candidate);
      }
    }

    const prefix = `${base.value}-`;
    for (const m of availableModels) {
      if (
        !m.modelId.startsWith(prefix) ||
        matchedAvailIds.has(m.modelId) ||
        baseIds.has(m.modelId)
      ) {
        continue;
      }
      const suffix = m.modelId.slice(prefix.length);
      if (!suffix) continue;
      variants.push({
        id: suffix,
        acpModelId: m.modelId,
        thoughtLevel: knownThoughtLevels.has(suffix) ? suffix : undefined,
      });
      matchedAvailIds.add(m.modelId);
    }

    const defaultAcpModelId = availIds.has(base.value)
      ? base.value
      : variants.find((v) => v.id === "medium")?.acpModelId ??
        variants.find((v) => v.id === "high")?.acpModelId ??
        variants[0]?.acpModelId ??
        base.value;

    return {
      id: base.value,
      name: cleanDisplayName(base.name, base.value),
      family: base.value,
      variants,
      defaultAcpModelId,
    };
  });

  for (const m of availableModels) {
    if (matchedAvailIds.has(m.modelId) || baseIds.has(m.modelId)) continue;
    catalog.push({
      id: m.modelId,
      name: cleanDisplayName(m.name, m.modelId),
      family: m.modelId,
      defaultAcpModelId: m.modelId,
      variants: [],
    });
  }

  return catalog;
}

/**
 * Resolves a base model ID and optional effort variant into an ACP target model ID.
 */
export function resolveAcpModelTarget(
  models: readonly AcpDiscoveredModel[],
  baseModelId: string,
  variant?: string,
): { acpModelId: string; baseModelId: string; thoughtLevel?: string } {
  const trimmedVariant = variant?.trim();
  const normalizedVariant =
    trimmedVariant && trimmedVariant.toLowerCase() !== "default" ? trimmedVariant : undefined;
  const found = models.find((m) => m.id === baseModelId);
  if (!found) {
    return {
      baseModelId,
      acpModelId: normalizedVariant ? `${baseModelId}-${normalizedVariant}` : baseModelId,
      thoughtLevel: normalizedVariant,
    };
  }
  if (normalizedVariant) {
    const matched = found.variants.find((v) => v.id === normalizedVariant);
    if (matched) {
      return {
        baseModelId: found.id,
        acpModelId: matched.acpModelId,
        thoughtLevel: matched.thoughtLevel,
      };
    }
  }
  return {
    baseModelId: found.id,
    acpModelId: found.defaultAcpModelId,
    thoughtLevel: found.variants.find((v) => v.acpModelId === found.defaultAcpModelId)?.thoughtLevel,
  };
}

interface PendingRpc {
  readonly resolve: (value: any) => void;
  readonly reject: (reason?: any) => void;
  readonly timer?: ReturnType<typeof setTimeout>;
  readonly signal?: AbortSignal;
  readonly onAbort?: () => void;
}

const MAX_STDOUT_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_LINES = 200;
const KNOWN_AUTH_METHODS: ReadonlySet<string> = new Set([
  "oauth-personal",
  "oauth-business",
  "gemini-api-key",
  "agent-platform",
]);

export function collectMcpEnvSecrets(servers?: readonly AcpMcpServer[]): readonly string[] {
  const values = new Set<string>();
  for (const server of servers ?? []) {
    if (server.type === "http") {
      for (const header of server.headers ?? []) {
        if (header.value.length > 0) {
          values.add(header.value);
          if (header.value.startsWith("Bearer ") && header.value.length > 7) {
            values.add(header.value.slice(7));
          }
        }
      }
      continue;
    }
    for (const entry of server.env ?? []) {
      if (entry.value.length > 0) {
        values.add(entry.value);
      }
    }
  }
  return [...values];
}

/**
 * Manages a single unmodified `agy acp --stdio` child process over NDJSON JSON-RPC.
 */
export class AcpProcess {
  private proc: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private buffer = "";
  private decoder = new StringDecoder("utf8");
  private stderrDecoder = new StringDecoder("utf8");
  private stderrBuffer = "";
  private stderrLines: string[] = [];
  private closed = false;
  private exitNotified = false;
  private binary: string;
  private readonly stderrSecrets: readonly string[];

  constructor(private readonly options: AcpProcessOptions) {
    const baseEnv = options.env ?? process.env;
    const binary = options.command ?? options.binaryPath ?? resolveAgyBinary(baseEnv);
    const args = options.args
      ? [...options.args]
      : [...DEFAULT_ACP_ARGS];
    this.binary = binary;
    this.stderrSecrets = collectMcpEnvSecrets(options.mcpServers);
    this.proc = spawn(binary, args, {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: buildAgySpawnEnv(baseEnv, process.platform, options.authMethod),
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
    });

    this.proc.stdin.on("error", (err) => {
      this.closed = true;
      this.failAllPending(err);
    });
    this.proc.stdout.on("error", () => {});
    this.proc.stderr.on("error", () => {});

    this.proc.stdout.on("data", (chunk: Buffer) => {
      this.buffer += this.decoder.write(chunk);
      if (this.buffer.length > MAX_STDOUT_BUFFER_BYTES) {
        this.buffer = "";
        this.failAllPending(
          new Error(
            `ACP stdout buffer overflow: exceeded ${MAX_STDOUT_BUFFER_BYTES} bytes; killing agy process`,
          ),
        );
        this.killImmediate();
        return;
      }
      let nl: number;
      while ((nl = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (line.length > 0) this.handleLine(line);
      }
    });

    this.proc.stderr.on("data", (chunk: Buffer) => {
      this.stderrBuffer += this.stderrDecoder.write(chunk);
      const lines = this.stderrBuffer.split(/\r?\n/);
      this.stderrBuffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        this.stderrLines.push(scrubSecrets(line, this.stderrSecrets));
        if (this.stderrLines.length > MAX_STDERR_LINES) this.stderrLines.shift();
      }
    });

    this.proc.on("error", (err) => {
      this.closed = true;
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        this.failAllPending(new AgyNotFoundError(binary));
        return;
      }
      this.failAllPending(err);
    });

    const onExitOrClose = (code: number | null, signal: NodeJS.Signals | null) => {
      this.closed = true;
      if (this.stderrBuffer.length > 0) {
        this.stderrLines.push(scrubSecrets(this.stderrBuffer, this.stderrSecrets));
        this.stderrBuffer = "";
      }
      const tail = scrubSecrets(this.stderrLines.join("\n"), this.stderrSecrets);
      this.failAllPending(
        new Error(
          `agy acp exited unexpectedly (code=${code}, signal=${signal})${tail ? `\n${tail}` : ""}`,
        ),
      );
      this.notifyExit(code, signal, tail);
    };

    this.proc.on("exit", onExitOrClose);
    this.proc.on("close", onExitOrClose);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private notifyExit(
    code: number | null,
    signal: NodeJS.Signals | null,
    tail: string,
  ): void {
    if (this.exitNotified) return;
    this.exitNotified = true;
    this.options.onExit?.(code, signal, tail);
  }

  private destroyStreams(): void {
    try {
      this.proc.stdin.end?.();
    } catch {}
    for (const stream of [this.proc.stdin, this.proc.stdout, this.proc.stderr] as const) {
      try {
        (stream as unknown as { destroy?: () => void }).destroy?.();
      } catch {}
    }
  }

  private failAllPending(err: Error): void {
    for (const [id, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.signal && entry.onAbort) {
        try {
          entry.signal.removeEventListener("abort", entry.onAbort);
        } catch {}
      }
      this.pending.delete(id);
      entry.reject(err);
    }
  }

  private handleLine(line: string): void {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      this.options.onLog?.("warn", "Ignoring malformed ACP JSON line", {
        line: scrubSecrets(line.slice(0, 500), this.stderrSecrets),
      });
      return;
    }

    if (msg.id !== undefined && msg.method === undefined) {
      const entry = this.pending.get(Number(msg.id));
      if (!entry) return;
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.signal && entry.onAbort) {
        try {
          entry.signal.removeEventListener("abort", entry.onAbort);
        } catch {}
      }
      this.pending.delete(Number(msg.id));
      if (msg.error) {
        const err = new Error(
          typeof msg.error.message === "string"
            ? `${msg.error.message}${msg.error.code !== undefined ? ` (ACP code ${msg.error.code})` : ""}`
            : JSON.stringify(msg.error),
        );
        (err as any).acpCode = msg.error.code;
        (err as any).acpData = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg.id !== undefined && typeof msg.method === "string") {
      void this.handleServerRequest(msg.id, msg.method, msg.params);
      return;
    }

    if (msg.method === "session/update" && msg.params?.update) {
      const sid = String(msg.params.sessionId ?? "");
      this.options.onUpdate?.(sid, msg.params.update as AcpSessionUpdate);
    }
  }

  private async handleServerRequest(
    id: number | string,
    method: string,
    params: any,
  ): Promise<void> {
    if (method === "session/request_permission") {
      try {
        const outcome: AcpPermissionOutcome = this.options.onPermissionRequest
          ? await this.options.onPermissionRequest(params as AcpPermissionRequestParams)
          : await this.fallbackCancel(params);
        this.write({ jsonrpc: "2.0", id, result: { outcome } });
      } catch {
        this.write({
          jsonrpc: "2.0",
          id,
          result: { outcome: { outcome: "cancelled" } },
        });
      }
      return;
    }

    this.write({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Unsupported client method: ${method}` },
    });
  }

  private async fallbackCancel(params: AcpPermissionRequestParams): Promise<AcpPermissionOutcome> {
    const reject = (params?.options ?? []).find((o) =>
      (o.kind ?? "").toLowerCase().includes("reject"),
    );
    if (reject) return { outcome: "selected", optionId: reject.optionId };
    return { outcome: "cancelled" };
  }

  private write(payload: unknown): boolean {
    if (
      this.closed ||
      this.proc.exitCode !== null ||
      this.proc.signalCode !== null ||
      !this.proc.stdin.writable ||
      (this.proc.stdin as unknown as { destroyed?: boolean }).destroyed
    ) {
      return false;
    }
    try {
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`, (err) => {
        if (err) {
          this.closed = true;
          this.failAllPending(err);
        }
      });
      return true;
    } catch {
      return false;
    }
  }

  request<T = any>(
    method: string,
    params: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error(`Cannot call ${method}: agy acp process is closed`));
    }
    if (signal?.aborted) {
      return Promise.reject(
        (signal.reason as Error | undefined) ?? new Error(`ACP request ${method} aborted`),
      );
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        if (this.pending.has(id)) {
          if (timer) clearTimeout(timer);
          this.pending.delete(id);
          try {
            signal?.removeEventListener("abort", onAbort);
          } catch {}
          reject(
            (signal?.reason as Error | undefined) ?? new Error(`ACP request ${method} aborted`),
          );
        }
      };
      timer =
        timeoutMs && timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              try {
                signal?.removeEventListener("abort", onAbort);
              } catch {}
              const err = new Error(`ACP request ${method} timed out after ${timeoutMs}ms`);
              (err as any).acpTimeout = true;
              reject(err);
            }, timeoutMs)
          : undefined;
      this.pending.set(id, { resolve, reject, timer, signal, onAbort });
      if (signal) {
        try {
          signal.addEventListener("abort", onAbort, { once: true });
        } catch {}
      }
      const ok = this.write({ jsonrpc: "2.0", id, method, params });
      if (!ok) {
        if (timer) clearTimeout(timer);
        if (signal && onAbort) {
          try {
            signal.removeEventListener("abort", onAbort);
          } catch {}
        }
        this.pending.delete(id);
        if (this.proc.pid === undefined) {
          reject(new AgyNotFoundError(this.binary));
        } else {
          reject(new Error(`Cannot write ${method}: agy acp pipe is closed`));
        }
      }
    });
  }

  notify(method: string, params: unknown): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  initialize(): Promise<any> {
    return this.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "opencode-agy-client", version: "0.1.0" },
      },
      15_000,
    );
  }

  newSession(cwd: string): Promise<any> {
    return this.request("session/new", { cwd, mcpServers: this.options.mcpServers ?? [] }, 30_000);
  }

  resumeSession(sessionId: string, cwd: string): Promise<any> {
    return this.request(
      "session/resume",
      { sessionId, cwd, mcpServers: this.options.mcpServers ?? [] },
      20_000,
    );
  }

  forkSession(sessionId: string, cwd: string): Promise<any> {
    return this.request(
      "session/fork",
      { sessionId, cwd, mcpServers: this.options.mcpServers ?? [] },
      20_000,
    );
  }

  setModel(sessionId: string, modelId: string): Promise<any> {
    return this.request("session/set_model", { sessionId, modelId }, 10_000);
  }

  setConfigOption(sessionId: string, configId: string, value: string): Promise<any> {
    return this.request(
      "session/set_config_option",
      { sessionId, configId, value },
      10_000,
    );
  }

  /**
   * Authenticates on startup when an explicit ACP auth method is configured.
   */
  async authenticateIfConfigured(authMethod?: string): Promise<boolean> {
    const explicitAuth = resolveExplicitAcpAuthMethod(
      this.options.env ?? process.env,
      authMethod ?? this.options.authMethod,
    );
    if (!explicitAuth) return false;
    await this.authenticate({ methodId: explicitAuth });
    return true;
  }

  /**
   * Runs an ACP request and retries once after on-demand authentication on auth-required errors (-32000).
   */
  async withAuthRetry<T>(fn: () => Promise<T>, alreadyAuthenticated: boolean): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (!alreadyAuthenticated && (err as any)?.acpCode === -32000) {
        await this.authenticate();
        return await fn();
      }
      throw err;
    }
  }

  async authenticate(params?: AcpAuthenticateParams): Promise<any | undefined> {
    const env = this.options.env ?? process.env;
    const rawMethod = params?.methodId;
    const methodId =
      rawMethod && KNOWN_AUTH_METHODS.has(rawMethod)
        ? rawMethod
        : resolveAcpAuthMethod(env, this.options.authMethod);
    const hasGeminiApiKey =
      process.platform === "win32"
        ? Object.entries(env).some(([k, v]) => k.toLowerCase() === "gemini_api_key" && !!v?.trim())
        : Boolean(env.GEMINI_API_KEY?.trim());
    if (
      methodId === "gemini-api-key" &&
      !hasGeminiApiKey &&
      !params?.apiKey?.trim()
    ) {
      throw new Error(
        'ACP auth method "gemini-api-key" requires GEMINI_API_KEY to be set.',
      );
    }
    const payload: any = { methodId };
    if (params?.apiKey) {
      payload._meta = { apiKey: params.apiKey };
    }
    try {
      return await this.request("authenticate", payload, 10_000);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/Method not found|Unsupported client method|-32601/.test(msg)) return undefined;
      if (/already (authenticated|logged in|signed in)/i.test(msg)) return undefined;
      throw err;
    }
  }

  prompt(
    sessionId: string,
    prompt: readonly AcpContentBlock[],
    options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<AcpPromptResult> {
    return this.request(
      "session/prompt",
      { sessionId, prompt },
      options?.timeoutMs ?? 0,
      options?.signal,
    );
  }

  notifyCancel(sessionId: string): void {
    this.notify("session/cancel", { sessionId });
  }

  cancel(sessionId: string): Promise<boolean> {
    return Promise.resolve(this.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } }));
  }

  closeSession(sessionId: string): Promise<any> {
    return this.request("session/close", { sessionId }, 5_000).catch(() => undefined);
  }

  killImmediate(): void {
    if (this.closed || this.proc.exitCode !== null || this.proc.signalCode !== null) {
      this.closed = true;
      this.failAllPending(new Error("AcpProcess halted immediately"));
      this.destroyStreams();
      return;
    }
    this.closed = true;
    this.failAllPending(new Error("AcpProcess halted immediately"));
    void terminateProcessTree(this.proc, 0).finally(() => this.destroyStreams());
  }

  async dispose(): Promise<void> {
    if (this.closed || this.proc.exitCode !== null || this.proc.signalCode !== null) {
      this.closed = true;
      this.failAllPending(new Error("AcpProcess disposed"));
      this.destroyStreams();
      return;
    }
    this.closed = true;
    this.failAllPending(new Error("AcpProcess disposed"));
    try {
      this.proc.stdin.end();
    } catch {}
    await terminateProcessTree(this.proc, 1500);
    this.destroyStreams();
  }
}

/**
 * Discovers the live model catalog by running a short-lived ACP session.
 */
export async function discoverAcpModels(
  cwd: string,
  options?: {
    readonly binaryPath?: string;
    readonly authMethod?: string;
    readonly command?: string;
    readonly args?: readonly string[];
  },
): Promise<readonly AcpDiscoveredModel[]> {
  const proc = new AcpProcess({
    cwd,
    binaryPath: options?.binaryPath,
    authMethod: options?.authMethod,
    command: options?.command,
    args: options?.args,
  });
  try {
    await proc.initialize();
    const hasExplicitAuth = await proc.authenticateIfConfigured(options?.authMethod);
    const sess = await proc.withAuthRetry(() => proc.newSession(cwd), hasExplicitAuth);
    const catalog = buildModelCatalog(sess);
    if (sess?.sessionId) {
      await proc.closeSession(String(sess.sessionId));
    }
    return catalog;
  } finally {
    await proc.dispose();
  }
}
