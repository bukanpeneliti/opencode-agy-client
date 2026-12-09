import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { AcpMcpServer } from "./code-mode-config.js";
import { createNdjsonLineParser } from "./mcp-http.js";
import {
  AgyNotFoundError,
  MIN_AGY_ACP_VERSION,
  buildAgySpawnEnv,
  isVersionAtLeast,
  parseSemver,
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
  readonly contextLimit?: number;
}

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly name?: string;
  readonly kind?: string;
  readonly _meta?: Record<string, unknown>;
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

export interface AcpElicitationRequestParams {
  readonly sessionId?: string;
  readonly toolCallId?: string;
  readonly mode?: string;
  readonly message?: string;
  readonly requestedSchema?: Record<string, unknown>;
  readonly url?: string;
}

export type AcpElicitationOutcome =
  | { readonly action: "accept"; readonly content: Record<string, unknown> }
  | { readonly action: "decline" | "cancel" };

export type AcpContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  | { readonly type: "resource"; readonly resource: { readonly uri: string; readonly mimeType?: string; readonly text?: string; readonly blob?: string } }
  | { readonly type: "resource_link"; readonly uri: string; readonly name?: string; readonly mimeType?: string };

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
  readonly entries?: ReadonlyArray<unknown>;
  readonly [key: string]: unknown;
}

export interface AcpPromptResult {
  readonly stopReason?: string;
  readonly usage?: Record<string, unknown>;
}

export const DEFAULT_ACP_ARGS = ["acp", "--stdio"] as const;

export interface AcpProcessOptions {
  readonly cwd: string;
  readonly binaryPath?: string;
  readonly authMethod?: string;
  readonly apiKey?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly mcpServers?: readonly AcpMcpServer[];
  readonly onUpdate?: (sessionId: string, update: AcpSessionUpdate) => void;
  readonly onPermissionRequest?: (params: AcpPermissionRequestParams) => Promise<AcpPermissionOutcome>;
  readonly onElicitationRequest?: (params: AcpElicitationRequestParams) => Promise<AcpElicitationOutcome>;
  readonly onExit?: (code: number | null, signal: NodeJS.Signals | null, stderrTail: string) => void;
}

const makeModel = (id: string, name: string, levels: readonly string[], defaultLevel?: string): AcpDiscoveredModel => ({
  id,
  name,
  family: id,
  defaultAcpModelId: defaultLevel ? `${id}-${defaultLevel}` : id,
  variants: levels.map((level) => ({ id: level, acpModelId: `${id}-${level}`, thoughtLevel: level })),
});

export const FALLBACK_MODELS: readonly AcpDiscoveredModel[] = [
  makeModel("gemini-4-neon", "Gemini 4 Neon", ["low", "medium", "high", "xhigh"], "high"),
  makeModel("gemini-4-carbon", "Gemini 4 Carbon", ["low", "medium", "high"], "medium"),
  makeModel("gemini-4-hydrogen", "Gemini 4 Hydrogen", ["low", "medium", "high", "xhigh"], "medium"),
  makeModel("gemini-pro-orchestrator-neon", "Orchestrator (Neon)", []),
  makeModel("gemini-pro-orchestrator", "Orchestrator (Carbon)", []),
  makeModel("gemini-pro-orchestrator-argon", "Orchestrator (Argon)", []),
  makeModel("claude-opus-5-5", "Claude Opus 5.5", ["low", "medium", "high"], "medium"),
  makeModel("claude-sonnet-5-5", "Claude Sonnet 5.5", ["low", "medium", "high"], "medium"),
];

const cleanDisplayName = (raw: string | undefined, fallback: string): string =>
  (raw ?? fallback).replace(/\s*\(ACP\)\s*$/i, "").trim() || fallback;

/** Builds the normalized OpenCode model catalog from an ACP `session/new` response. */
export function buildModelCatalog(
  sessionResult: any,
  thoughtLevelsByModel?: ReadonlyMap<string, readonly string[]>,
  contextLimitsByModel?: ReadonlyMap<string, number>,
): readonly AcpDiscoveredModel[] {
  const availableModels: Array<{ modelId: string; name?: string }> = sessionResult?.models?.availableModels ?? [];
  const configOptions: Array<any> = sessionResult?.configOptions ?? [];
  const modelOpt = configOptions.find((c) => c?.id === "model");
  const thoughtOpt = configOptions.find((c) => c?.id === "thought_level");
  const thoughtOrder: string[] = Array.isArray(thoughtOpt?.options)
    ? thoughtOpt.options.map((o: any) => String(o.value))
    : ["low", "medium", "high", "xhigh", "max"];
  const knownThoughtLevels = new Set(thoughtOrder);
  const baseList: Array<{ value: string; name: string }> = Array.isArray(modelOpt?.options)
    ? modelOpt.options.map((o: any) => ({ value: String(o.value), name: String(o.name ?? o.value) }))
    : [];
  const contextLimitFor = (id: string, defaultAcpModelId: string): number | undefined => {
    const lookup = (key: string): number | undefined => {
      const raw = contextLimitsByModel?.get(key);
      if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
      const limit = Math.trunc(raw);
      return limit > 0 ? limit : undefined;
    };
    return lookup(id) ?? lookup(defaultAcpModelId);
  };

  if (baseList.length === 0 && availableModels.length === 0) return FALLBACK_MODELS;
  if (baseList.length === 0) {
    return availableModels.map((m) => {
      const contextLimit = contextLimitFor(m.modelId, m.modelId);
      return {
        id: m.modelId,
        name: cleanDisplayName(m.name, m.modelId),
        family: m.modelId,
        defaultAcpModelId: m.modelId,
        variants: [],
        ...(contextLimit ? { contextLimit } : {}),
      };
    });
  }

  const availIds = new Set(availableModels.map((m) => m.modelId));
  const baseIds = new Set(baseList.map((b) => b.value));
  const matched = new Set<string>();

  const catalog: AcpDiscoveredModel[] = baseList.map((base) => {
    const variants: AcpModelVariant[] = [];
    const seenVariantIds = new Set<string>();
    if (availIds.has(base.value)) matched.add(base.value);
    const probedLevels = thoughtLevelsByModel?.get(base.value);
    const levelsForBase = probedLevels ?? thoughtOrder;
    for (const level of levelsForBase) {
      knownThoughtLevels.add(level);
      const candidate = `${base.value}-${level}`;
      if (availIds.has(candidate) && !baseIds.has(candidate)) {
        variants.push({ id: level, acpModelId: candidate, thoughtLevel: level });
        seenVariantIds.add(level);
        matched.add(candidate);
      } else if (probedLevels) {
        variants.push({ id: level, acpModelId: base.value, thoughtLevel: level });
        seenVariantIds.add(level);
      }
    }
    const prefix = `${base.value}-`;
    for (const m of availableModels) {
      if (!m.modelId.startsWith(prefix) || matched.has(m.modelId) || baseIds.has(m.modelId)) continue;
      const suffix = m.modelId.slice(prefix.length);
      if (!suffix || seenVariantIds.has(suffix)) continue;
      variants.push({ id: suffix, acpModelId: m.modelId, thoughtLevel: knownThoughtLevels.has(suffix) ? suffix : undefined });
      seenVariantIds.add(suffix);
      matched.add(m.modelId);
    }
    const defaultAcpModelId = availIds.has(base.value)
      ? base.value
      : variants.find((v) => v.id === "medium")?.acpModelId ??
        variants.find((v) => v.id === "high")?.acpModelId ??
        variants[0]?.acpModelId ??
        base.value;
    const contextLimit = contextLimitFor(base.value, defaultAcpModelId);
    return {
      id: base.value,
      name: cleanDisplayName(base.name, base.value),
      family: base.value,
      variants,
      defaultAcpModelId,
      ...(contextLimit ? { contextLimit } : {}),
    };
  });

  for (const m of availableModels) {
    if (matched.has(m.modelId) || baseIds.has(m.modelId)) continue;
    const contextLimit = contextLimitFor(m.modelId, m.modelId);
    catalog.push({
      id: m.modelId,
      name: cleanDisplayName(m.name, m.modelId),
      family: m.modelId,
      defaultAcpModelId: m.modelId,
      variants: [],
      ...(contextLimit ? { contextLimit } : {}),
    });
  }
  return catalog;
}

/** Probes each advertised ACP model's supported `thought_level` options and restores the initial model selection. */
export async function probeModelThoughtLevels(
  proc: Pick<AcpProcess, "setConfigOption">,
  sessionId: string,
  sessionResult: any,
): Promise<Map<string, readonly string[]>> {
  const result = new Map<string, readonly string[]>();
  const configOptions: Array<any> = Array.isArray(sessionResult?.configOptions) ? sessionResult.configOptions : [];
  const modelOpt = configOptions.find((c) => c?.id === "model");
  if (!Array.isArray(modelOpt?.options) || modelOpt.options.length === 0) return result;
  const thoughtOpt = configOptions.find((c) => c?.id === "thought_level");
  const originalModel = typeof modelOpt.currentValue === "string" ? modelOpt.currentValue : undefined;
  const originalThought = typeof thoughtOpt?.currentValue === "string" ? thoughtOpt.currentValue : undefined;
  const extractLevels = (opts: ReadonlyArray<any>): string[] => {
    const tl = opts.find((c) => c?.id === "thought_level");
    return Array.isArray(tl?.options) ? tl.options.map((o: any) => String(o.value)).filter(Boolean) : [];
  };

  let lastProbedModel = originalModel;
  for (const opt of modelOpt.options) {
    const modelVal = String(opt?.value ?? "").trim();
    if (!modelVal) continue;
    if (originalModel && modelVal === originalModel) {
      result.set(modelVal, extractLevels(configOptions));
      continue;
    }
    try {
      const setRes = await proc.setConfigOption(sessionId, "model", modelVal);
      lastProbedModel = modelVal;
      result.set(modelVal, extractLevels(Array.isArray(setRes?.configOptions) ? setRes.configOptions : []));
    } catch {}
  }

  try {
    if (originalModel && lastProbedModel !== originalModel) {
      await proc.setConfigOption(sessionId, "model", originalModel);
    }
    if (originalThought) {
      await proc.setConfigOption(sessionId, "thought_level", originalThought);
    }
  } catch {}
  return result;
}

/** Resolves a base model ID and optional effort variant into an ACP target model ID. */
export function resolveAcpModelTarget(
  models: readonly AcpDiscoveredModel[],
  baseModelId: string,
  variant?: string,
): { acpModelId: string; baseModelId: string; thoughtLevel?: string } {
  const trimmed = variant?.trim();
  const normalizedVariant = trimmed && trimmed.toLowerCase() !== "default" ? trimmed : undefined;
  const found = models.find((m) => m.id === baseModelId);
  if (!found) {
    return { baseModelId, acpModelId: normalizedVariant ? `${baseModelId}-${normalizedVariant}` : baseModelId, thoughtLevel: normalizedVariant };
  }
  const matched = normalizedVariant ? found.variants.find((v) => v.id === normalizedVariant) : undefined;
  if (matched) return { baseModelId: found.id, acpModelId: matched.acpModelId, thoughtLevel: matched.thoughtLevel };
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
const MAX_STDERR_BUFFER_CHARS = 64 * 1024;

const SECRET_ENV_KEY_PATTERN = /(?:key|token|secret|pass|pwd|auth|credential|cookie|private|bearer|session)/i;

export function collectMcpEnvSecrets(servers?: readonly AcpMcpServer[]): readonly string[] {
  const values = new Set<string>();
  for (const server of servers ?? []) {
    if (server.type === "http") {
      for (const h of server.headers ?? []) {
        if (!h.value) continue;
        values.add(h.value);
        if (h.value.startsWith("Bearer ") && h.value.length > 7) values.add(h.value.slice(7));
      }
    } else {
      for (const e of server.env ?? []) if (e.value && e.value.length >= 6 && SECRET_ENV_KEY_PATTERN.test(e.name)) values.add(e.value);
    }
  }
  return [...values];
}

/** Manages a single unmodified `agy acp --stdio` child process over NDJSON JSON-RPC. */
export class AcpProcess {
  private proc: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private stdoutParser: ReturnType<typeof createNdjsonLineParser>;
  private stderrDecoder = new StringDecoder("utf8");
  private stderrBuffer = "";
  private stderrLines: string[] = [];
  private closed = false;
  private exitNotified = false;
  private binary: string;
  private readonly stderrSecrets: readonly string[];
  private _agentVersion?: string;
  private _protocolVersion?: number;
  private _agentCapabilities?: Record<string, any>;

  constructor(private readonly options: AcpProcessOptions) {
    const baseEnv = options.env ?? process.env;
    this.binary = options.command ?? options.binaryPath ?? resolveAgyBinary(baseEnv);
    const apiSecret = typeof options.apiKey === "string" && options.apiKey.trim() ? [options.apiKey.trim()] : [];
    this.stderrSecrets = [...collectMcpEnvSecrets(options.mcpServers), ...apiSecret];
    this.stdoutParser = createNdjsonLineParser((line) => this.handleLine(line), {
      maxBytes: MAX_STDOUT_BUFFER_BYTES,
      onOverflow: () => {
        this.failAllPending(new Error(`ACP stdout buffer overflow: exceeded ${MAX_STDOUT_BUFFER_BYTES} bytes; killing agy process`));
        void this.dispose(0);
      },
    });
    this.proc = spawn(this.binary, options.args ? [...options.args] : [...DEFAULT_ACP_ARGS], {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: buildAgySpawnEnv(baseEnv, process.platform, options.authMethod, options.apiKey),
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
    this.proc.stdout.on("data", (chunk: Buffer) => this.stdoutParser.push(chunk));
    this.proc.stderr.on("data", (chunk: Buffer) => {
      this.stderrBuffer += this.stderrDecoder.write(chunk);
      if (this.stderrBuffer.length > MAX_STDERR_BUFFER_CHARS) {
        this.stderrBuffer = this.stderrBuffer.slice(-MAX_STDERR_BUFFER_CHARS);
      }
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
      this.failAllPending((err as NodeJS.ErrnoException)?.code === "ENOENT" ? new AgyNotFoundError(this.binary) : err);
    });

    const onExitOrClose = (code: number | null, signal: NodeJS.Signals | null) => {
      this.closed = true;
      if (this.stderrBuffer.length > 0) {
        this.stderrLines.push(scrubSecrets(this.stderrBuffer, this.stderrSecrets));
        this.stderrBuffer = "";
      }
      const tail = scrubSecrets(this.stderrLines.join("\n"), this.stderrSecrets);
      this.failAllPending(new Error(`agy acp exited unexpectedly (code=${code}, signal=${signal})${tail ? `\n${tail}` : ""}`));
      if (!this.exitNotified) {
        this.exitNotified = true;
        this.options.onExit?.(code, signal, tail);
      }
    };
    this.proc.on("exit", onExitOrClose);
    this.proc.on("close", onExitOrClose);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get agentVersion(): string | undefined {
    return this._agentVersion;
  }

  get protocolVersion(): number | undefined {
    return this._protocolVersion;
  }

  get agentCapabilities(): Record<string, any> | undefined {
    return this._agentCapabilities;
  }

  supportsResumeSession(): boolean {
    const sc = this._agentCapabilities?.sessionCapabilities;
    if (sc && typeof sc === "object") return Boolean(sc.resume);
    return true;
  }

  supportsForkSession(): boolean {
    const sc = this._agentCapabilities?.sessionCapabilities;
    if (sc && typeof sc === "object") return Boolean(sc.fork);
    return true;
  }

  supportsCloseSession(): boolean {
    const sc = this._agentCapabilities?.sessionCapabilities;
    if (sc && typeof sc === "object") return Boolean(sc.close);
    return true;
  }

  supportsImage(): boolean {
    const pc = this._agentCapabilities?.promptCapabilities;
    if (pc && typeof pc === "object") return Boolean(pc.image);
    return true;
  }

  supportsEmbeddedContext(): boolean {
    return Boolean(this._agentCapabilities?.promptCapabilities?.embeddedContext);
  }

  private destroyStreams(): void {
    try {
      this.proc.stdin.end?.();
    } catch {}
    for (const s of [this.proc.stdin, this.proc.stdout, this.proc.stderr] as const) {
      try {
        (s as { destroy?: () => void }).destroy?.();
      } catch {}
    }
  }

  private settlePending(id: number): PendingRpc | undefined {
    const entry = this.pending.get(id);
    if (!entry) return undefined;
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.signal && entry.onAbort) {
      try {
        entry.signal.removeEventListener("abort", entry.onAbort);
      } catch {}
    }
    this.pending.delete(id);
    return entry;
  }

  private failAllPending(err: Error): void {
    for (const id of [...this.pending.keys()]) this.settlePending(id)?.reject(err);
  }

  private handleLine(line: string): void {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id !== undefined && msg.method === undefined) {
      const entry = this.settlePending(Number(msg.id));
      if (!entry) return;
      if (msg.error) {
        const rawMessage =
          typeof msg.error.message === "string"
            ? `${msg.error.message}${msg.error.code !== undefined ? ` (ACP code ${msg.error.code})` : ""}`
            : JSON.stringify(msg.error);
        const err = new Error(scrubSecrets(rawMessage, this.stderrSecrets));
        (err as any).acpCode = msg.error.code;
        if (msg.error.data !== undefined) {
          if (typeof msg.error.data === "string") {
            (err as any).acpData = scrubSecrets(msg.error.data, this.stderrSecrets);
          } else {
            const scrubbedData = scrubSecrets(JSON.stringify(msg.error.data), this.stderrSecrets);
            try {
              (err as any).acpData = JSON.parse(scrubbedData);
            } catch {
              (err as any).acpData = scrubbedData;
            }
          }
        } else {
          (err as any).acpData = msg.error.data;
        }
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }
    if (msg.id !== undefined && typeof msg.method === "string") {
      if (msg.method === "session/request_permission" && this.options.onPermissionRequest) {
        void this.options
          .onPermissionRequest(msg.params as AcpPermissionRequestParams)
          .then((outcome) => this.write({ jsonrpc: "2.0", id: msg.id, result: { outcome } }))
          .catch(() => this.write({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "cancelled" } } }));
      } else if (msg.method === "session/request_permission") {
        const reject = (msg.params?.options ?? []).find((o: any) => (o.kind ?? "").toLowerCase().includes("reject"));
        this.write({
          jsonrpc: "2.0",
          id: msg.id,
          result: { outcome: reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" } },
        });
      } else if (msg.method === "elicitation/create") {
        if (this.options.onElicitationRequest) {
          void this.options
            .onElicitationRequest(msg.params as AcpElicitationRequestParams)
            .then((result) => this.write({ jsonrpc: "2.0", id: msg.id, result }))
            .catch(() => this.write({ jsonrpc: "2.0", id: msg.id, result: { action: "cancel" } }));
        } else {
          this.write({ jsonrpc: "2.0", id: msg.id, result: { action: "cancel" } });
        }
      } else {
        this.write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Unsupported client method: ${msg.method}` } });
      }
      return;
    }
    if (msg.method === "session/update" && msg.params?.update) {
      this.options.onUpdate?.(String(msg.params.sessionId ?? ""), msg.params.update as AcpSessionUpdate);
    }
  }

  private write(payload: unknown): boolean {
    if (this.closed || this.proc.exitCode !== null || this.proc.signalCode !== null || !this.proc.stdin.writable) {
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

  request<T = any>(method: string, params: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<T> {
    if (this.closed) return Promise.reject(new Error(`Cannot call ${method}: agy acp process is closed`));
    if (signal?.aborted) return Promise.reject((signal.reason as Error | undefined) ?? new Error(`ACP request ${method} aborted`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => this.settlePending(id)?.reject((signal?.reason as Error | undefined) ?? new Error(`ACP request ${method} aborted`));
      const timer =
        timeoutMs && timeoutMs > 0
          ? setTimeout(() => {
              const err = new Error(`ACP request ${method} timed out after ${timeoutMs}ms`);
              (err as any).acpTimeout = true;
              this.settlePending(id)?.reject(err);
            }, timeoutMs)
          : undefined;
      this.pending.set(id, { resolve, reject, timer, signal, onAbort });
      try {
        signal?.addEventListener("abort", onAbort, { once: true });
      } catch {}
      if (!this.write({ jsonrpc: "2.0", id, method, params })) {
        this.settlePending(id);
        reject(this.proc.pid === undefined ? new AgyNotFoundError(this.binary) : new Error(`Cannot write ${method}: agy acp pipe is closed`));
      }
    });
  }

  notify(method: string, params: unknown): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  async initialize(): Promise<any> {
    const res = await this.request(
      "initialize",
      {
        protocolVersion: 2,
        clientCapabilities: this.options.onElicitationRequest ? { elicitation: { form: {} } } : {},
        clientInfo: { name: "opencode-agy-client", version: "0.3.0" },
      },
      15_000,
    );
    if (typeof res?.protocolVersion === "number" && Number.isFinite(res.protocolVersion)) {
      this._protocolVersion = res.protocolVersion;
    }
    if (res?.agentCapabilities && typeof res.agentCapabilities === "object") {
      this._agentCapabilities = res.agentCapabilities as Record<string, any>;
    }
    const ver = typeof res?.agentInfo?.version === "string" ? res.agentInfo.version.trim() : undefined;
    if (ver) {
      this._agentVersion = ver;
      if (parseSemver(ver) && !isVersionAtLeast(ver, MIN_AGY_ACP_VERSION)) {
        throw new Error(`Antigravity CLI version ${ver} is unsupported (requires >= 1.5.1). Update "agy" to continue.`);
      }
    }
    return res;
  }

  newSession(cwd: string): Promise<any> {
    return this.request("session/new", { cwd, mcpServers: this.options.mcpServers ?? [] }, 30_000);
  }

  resumeSession(sessionId: string, cwd: string): Promise<any> {
    return this.request("session/resume", { sessionId, cwd, mcpServers: this.options.mcpServers ?? [] }, 20_000);
  }

  forkSession(sessionId: string, cwd: string): Promise<any> {
    return this.request("session/fork", { sessionId, cwd, mcpServers: this.options.mcpServers ?? [] }, 20_000);
  }

  setModel(sessionId: string, modelId: string): Promise<any> {
    return this.request("session/set_model", { sessionId, modelId }, 10_000);
  }

  setConfigOption(sessionId: string, configId: string, value: string): Promise<any> {
    return this.request("session/set_config_option", { sessionId, configId, value }, 10_000);
  }

  async authenticateIfConfigured(authMethod?: string): Promise<boolean> {
    const methodId = resolveExplicitAcpAuthMethod(this.options.env ?? process.env, authMethod ?? this.options.authMethod);
    if (!methodId) return false;
    await this.authenticate(methodId);
    return true;
  }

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

  async authenticate(explicitMethodId?: string): Promise<any | undefined> {
    const env = this.options.env ?? process.env;
    const methodId = explicitMethodId ?? resolveExplicitAcpAuthMethod(env, this.options.authMethod) ?? "oauth-personal";
    const hasKey = Boolean(typeof this.options.apiKey === "string" && this.options.apiKey.trim()) || Object.entries(env).some(([k, v]) => (process.platform === "win32" ? k.toLowerCase() === "gemini_api_key" : k === "GEMINI_API_KEY") && !!v?.trim());
    if (methodId === "gemini-api-key" && !hasKey) {
      throw new Error('ACP auth method "gemini-api-key" requires a Gemini API key (via /connect or GEMINI_API_KEY).');
    }
    try {
      return await this.request("authenticate", { methodId }, 10_000);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/Method not found|Unsupported client method|-32601|already (?:authenticated|logged in|signed in)/i.test(msg)) {
        return undefined;
      }
      throw err;
    }
  }

  prompt(sessionId: string, prompt: readonly AcpContentBlock[], options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number }): Promise<AcpPromptResult> {
    return this.request("session/prompt", { sessionId, prompt }, options?.timeoutMs ?? 0, options?.signal);
  }

  notifyCancel(sessionId: string): void {
    this.notify("session/cancel", { sessionId });
  }

  closeSession(sessionId: string): Promise<any> {
    return this.request("session/close", { sessionId }, 5_000).catch(() => undefined);
  }

  async dispose(graceMs = 1500): Promise<void> {
    const alreadyExited = this.closed || this.proc.exitCode !== null || this.proc.signalCode !== null;
    this.closed = true;
    this.failAllPending(new Error(graceMs <= 0 ? "AcpProcess halted immediately" : "AcpProcess disposed"));
    if (alreadyExited || graceMs <= 0) {
      void terminateProcessTree(this.proc, 0).finally(() => this.destroyStreams());
      return;
    }
    try {
      this.proc.stdin.end();
    } catch {}
    await terminateProcessTree(this.proc, graceMs);
    this.destroyStreams();
  }
}
