import {
  AcpProcess,
  FALLBACK_MODELS,
  buildModelCatalog,
  discoverAcpModels,
  resolveAcpModelTarget,
  type AcpDiscoveredModel,
  type AcpPermissionOutcome,
  type AcpPermissionRequestParams,
  type AcpProcessOptions,
  type AcpPromptResult,
  type AcpSessionUpdate,
} from "./acp-client.js";
import { AgyNotFoundError, resolveExplicitAcpAuthMethod, scrubSecrets } from "./binary.js";
import {
  buildCodeModeMcpServer,
  buildForwardedMcpServers,
  type AcpMcpServer,
  type CodeModeOptions,
  type McpForwardOptions,
} from "./code-mode-config.js";
import type { DelegationBroker } from "./delegate-broker.js";
import {
  ACP_PROVIDER_ID,
  ACP_STREAM_API_ERROR_NOTICE_PATTERN,
  API_ERROR_ABORT_PATTERN,
  buildPlainTextHandoffBlock,
  buildThinPromptBlocks,
  extractPriorPromptMessages,
  hasNonAcpAssistantHistory,
  isGlobalBreakerError,
  quotaBucketForModel,
  sliceDeltaMessages,
  type QuotaBucket,
} from "./prompt-guard.js";

export interface BridgeStorage {
  get(key: string): Promise<any>;
  set(key: string, value: any): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface BridgeContext {
  readonly location: { readonly directory: string };
  readonly storage: BridgeStorage;
  readonly session: {
    get(input: { readonly sessionID: string }): Promise<any>;
    update?(input: { readonly sessionID: string; readonly title?: string }): Promise<any>;
    context?(input: { readonly sessionID: string }): Promise<ReadonlyArray<any>>;
  };
  readonly permission: {
    assert(input: {
      readonly sessionID: string;
      readonly agent?: string;
      readonly action: string;
      readonly resources: readonly string[];
      readonly metadata?: Record<string, unknown>;
    }): Promise<void>;
    list?(input: { readonly sessionID: string }): Promise<ReadonlyArray<any>>;
    reply?(input: {
      readonly sessionID: string;
      readonly requestID: string;
      readonly decision: "once" | "always" | "reject";
      readonly message?: string;
    }): Promise<void>;
  };
  readonly provider: {
    reload(): Promise<void>;
  };
}

export interface AgyBridgeOptions {
  readonly idleTimeoutMs?: number;
  readonly authMethod?: string;
  readonly permissionMode?: "canonical" | "namespaced";
  readonly agentModeMap?: Readonly<Record<string, string>>;
  readonly codeMode?: CodeModeOptions;
  readonly mcpForward?: McpForwardOptions;
  readonly getOpenCodeMcpServers?: () => ReadonlyArray<readonly [string, any]>;
  readonly prewarm?: boolean;
  readonly delegateBroker?: DelegationBroker;
  readonly delegateWarning?: string;
}

interface ActiveNativeToolState {
  readonly displayName: string;
  title?: string;
  readonly chunks: string[];
  chunkChars: number;
}

interface ActiveTurn {
  readonly modelID: string;
  controller?: ReadableStreamDefaultController<any>;
  controllerCleanup?: () => void;
  openTextId?: string;
  openReasoningId?: string;
  partSeq: number;
  readonly activeNativeTools: Map<string, ActiveNativeToolState>;
  hasStreamedContent: boolean;
  promptPromise?: Promise<void>;
  abortedOnApiError?: boolean;
  promptResult?: AcpPromptResult;
}

interface BridgeSession {
  readonly sessionID: string;
  cwd: string;
  agent: string;
  lastActivityAt: number;
  acpSessionId?: string;
  proc?: AcpProcess;
  lastModelId?: string;
  lastModeId?: string;
  availableModes?: readonly string[];
  availableCommands?: ReadonlySet<string>;
  supportsEmbeddedContext?: boolean;
  supportsFork?: boolean;
  lastError: string | null;
  lastTitleSent?: string;
  userRenamedTitle?: string;
  resumeFallbackWarning?: string;
  delegateWarning?: string;
  revertStaged?: boolean;
  compactCapture?: string[];
  activeTurn?: ActiveTurn;
  startLock?: Promise<void>;
  lastContextUsed?: number;
  lastContextSize?: number;
}

type CooldownBucket = QuotaBucket | "global";

interface BridgeMcpServers {
  readonly servers: AcpMcpServer[];
  readonly delegateWarning?: string;
}

const STORAGE_KEY_PREFIX = "opencode-agy-client:session:";
const COOLDOWN_STORAGE_KEY = "opencode-agy-client:cooldown";
const MODEL_CATALOG_STORAGE_KEY = "opencode-agy-client:model-catalog:v1";
const MODEL_CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
const COOLDOWN_BUCKETS: readonly CooldownBucket[] = ["global", "claude-gpt", "gemini", "other"];

function isValidCatalog(raw: unknown): raw is readonly AcpDiscoveredModel[] {
  if (!Array.isArray(raw) || raw.length === 0) return false;
  return raw.every(
    (item) =>
      item &&
      typeof item === "object" &&
      typeof (item as any).id === "string" &&
      typeof (item as any).name === "string" &&
      typeof (item as any).defaultAcpModelId === "string" &&
      Array.isArray((item as any).variants),
  );
}

function normalizeCatalog(models: readonly AcpDiscoveredModel[]): readonly AcpDiscoveredModel[] {
  return models.map((m) => ({
    ...m,
    family: m.family || m.id,
  }));
}

function catalogSignature(models: readonly AcpDiscoveredModel[]): string {
  return JSON.stringify(
    models.map((m) => [m.id, m.name, m.family, m.defaultAcpModelId, m.variants]),
  );
}

export function buildUsage(raw?: AcpPromptResult["usage"], activeContextUsed?: number) {
  const r = raw as (NonNullable<AcpPromptResult["usage"]> & Record<string, unknown>) | undefined;
  const asNum = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? v : undefined;
  const rawInput = asNum(r?.inputTokens) ?? asNum(r?.input_tokens);
  const rawOutput = asNum(r?.outputTokens) ?? asNum(r?.output_tokens);
  const rawTotal = asNum(r?.totalTokens) ?? asNum(r?.total_tokens);
  const rawCacheRead = asNum(r?.cachedReadTokens) ?? asNum(r?.cached_read_tokens);
  const rawCacheWrite = asNum(r?.cachedWriteTokens) ?? asNum(r?.cached_write_tokens);
  const reasoning =
    asNum(r?.thoughtTokens) ??
    asNum(r?.thought_tokens) ??
    asNum(r?.thinkingTokens) ??
    asNum(r?.thinking_tokens);
  const derivedInputFromTotal =
    rawTotal !== undefined && rawOutput !== undefined
      ? Math.max(0, rawTotal - rawOutput)
      : undefined;
  const fallbackContext =
    typeof activeContextUsed === "number" &&
    Number.isFinite(activeContextUsed) &&
    activeContextUsed > 0
      ? activeContextUsed
      : undefined;

  let inputTotal: number | undefined;
  let cacheRead = rawCacheRead;
  let cacheWrite = rawCacheWrite;
  let noCache: number | undefined;

  if (rawInput !== undefined) {
    const cachedSum = (cacheRead ?? 0) + (cacheWrite ?? 0);
    const isExclusive =
      cachedSum > 0 &&
      (rawInput < cachedSum ||
        (rawTotal !== undefined &&
          rawOutput !== undefined &&
          Math.abs(rawInput + cachedSum + rawOutput - rawTotal) <
            Math.abs(rawInput + rawOutput - rawTotal)) ||
        (fallbackContext !== undefined &&
          Math.abs(rawInput + cachedSum - fallbackContext) <
            Math.abs(rawInput - fallbackContext)));

    if (isExclusive) {
      noCache = rawInput;
      inputTotal = rawInput + cachedSum;
    } else {
      inputTotal = rawInput;
      cacheRead = rawCacheRead !== undefined ? Math.min(rawCacheRead, inputTotal) : undefined;
      cacheWrite =
        rawCacheWrite !== undefined
          ? Math.min(rawCacheWrite, Math.max(0, inputTotal - (cacheRead ?? 0)))
          : undefined;
      noCache = Math.max(0, inputTotal - (cacheRead ?? 0) - (cacheWrite ?? 0));
    }
  } else {
    inputTotal = derivedInputFromTotal ?? fallbackContext;
    if (inputTotal !== undefined) {
      cacheRead = rawCacheRead !== undefined ? Math.min(rawCacheRead, inputTotal) : undefined;
      cacheWrite =
        rawCacheWrite !== undefined
          ? Math.min(rawCacheWrite, Math.max(0, inputTotal - (cacheRead ?? 0)))
          : undefined;
      noCache = Math.max(0, inputTotal - (cacheRead ?? 0) - (cacheWrite ?? 0));
    }
  }

  let outputTotal: number | undefined;
  let text: number | undefined;
  if (rawOutput !== undefined && reasoning !== undefined && rawOutput < reasoning) {
    text = rawOutput;
    outputTotal = rawOutput + reasoning;
  } else {
    outputTotal = rawOutput;
    text = outputTotal !== undefined ? Math.max(0, outputTotal - (reasoning ?? 0)) : undefined;
  }

  return {
    inputTokens: {
      total: inputTotal,
      noCache,
      cacheRead,
      cacheWrite,
    },
    outputTokens: {
      total: outputTotal,
      text,
      reasoning,
    },
  };
}

function extractDelegatedBackgroundChildIds(prompt: readonly any[]): string[] | undefined {
  const nonSystem = prompt.filter((m) => m?.role !== "system");
  let firstTrailingUserIdx = nonSystem.length;
  while (firstTrailingUserIdx > 0 && nonSystem[firstTrailingUserIdx - 1]?.role === "user") {
    firstTrailingUserIdx--;
  }
  const trailingUserMsgs =
    firstTrailingUserIdx < nonSystem.length ? nonSystem.slice(firstTrailingUserIdx) : [];
  if (trailingUserMsgs.length === 0) return undefined;

  const texts: string[] = [];
  for (const msg of trailingUserMsgs) {
    if (!Array.isArray(msg?.content)) continue;
    for (const part of msg.content) {
      if (part?.type === "text" && typeof part.text === "string") {
        if (part.text.length > 0) texts.push(part.text);
      } else if (part) {
        return undefined;
      }
    }
  }
  if (texts.length === 0) return undefined;
  const combined = texts.join("\n").trim();
  if (!combined) return undefined;

  const blockRe =
    /<background-result\b[^>]*\bkind="subagent"[^>]*\bsessionID="([^"]+)"[^>]*>[\s\S]*?<\/background-result>/g;
  const ids: string[] = [];
  let lastIdx = 0;
  for (const match of combined.matchAll(blockRe)) {
    const between = combined.slice(lastIdx, match.index ?? 0).trim();
    if (between.length > 0) return undefined;
    const id = match[1]?.trim();
    if (!id) return undefined;
    ids.push(id);
    lastIdx = (match.index ?? 0) + match[0].length;
  }
  if (ids.length === 0 || combined.slice(lastIdx).trim().length > 0) return undefined;
  return ids;
}

function isCodeModeToolName(name: string): boolean {
  return /opencode[_-]execute|opencode-code-mode/i.test(name);
}

function deriveToolTitle(update: AcpSessionUpdate, fallbackName: string): string {
  if (typeof update.title === "string" && update.title.trim().length > 0) {
    return scrubSecrets(update.title.trim()).slice(0, 120);
  }
  const raw = update.rawInput ?? update.args;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    for (const key of ["CommandLine", "command", "TargetFile", "AbsolutePath", "path", "Query", "url"]) {
      const val = obj[key];
      if (typeof val === "string" && val.trim().length > 0) {
        return scrubSecrets(val.trim()).slice(0, 120);
      }
    }
  }
  if (Array.isArray(update.locations)) {
    const first = update.locations[0] as { readonly path?: unknown } | undefined;
    if (typeof first?.path === "string" && first.path.trim().length > 0) {
      return scrubSecrets(first.path.trim()).slice(0, 120);
    }
  }
  return fallbackName;
}

function normalizeToolInput(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  const out: Record<string, unknown> = { ...obj };
  if (out.command === undefined && obj.CommandLine !== undefined) {
    out.command = obj.CommandLine;
  }
  if (out.path === undefined) {
    if (obj.Path !== undefined) out.path = obj.Path;
    else if (obj.TargetFile !== undefined) out.path = obj.TargetFile;
    else if (obj.AbsolutePath !== undefined) out.path = obj.AbsolutePath;
  }
  if (out.query === undefined && obj.Query !== undefined) {
    out.query = obj.Query;
  }
  if (out.url === undefined && obj.Url !== undefined) {
    out.url = obj.Url;
  }
  return out;
}

function formatExitCodeSuffix(obj: Record<string, unknown>): string {
  const code = obj.exit_code ?? obj.exitCode;
  if (typeof code === "number" && Number.isFinite(code) && code !== 0) {
    return `\n[exit code: ${code}]`;
  }
  return "";
}

function unwrapStructuredToolOutput(value: unknown): unknown {
  let obj: Record<string, unknown> | undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return value;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return value;
      obj = parsed as Record<string, unknown>;
    } catch {
      return value;
    }
  } else if (value && typeof value === "object" && !Array.isArray(value)) {
    obj = value as Record<string, unknown>;
  } else {
    return value;
  }

  if (typeof obj.output === "string") {
    return `${obj.output.trimEnd()}${formatExitCodeSuffix(obj)}`;
  }
  if (typeof obj.stdout === "string" || typeof obj.stderr === "string") {
    const parts: string[] = [];
    if (typeof obj.stdout === "string" && obj.stdout.trimEnd().length > 0) {
      parts.push(obj.stdout.trimEnd());
    }
    if (typeof obj.stderr === "string" && obj.stderr.trimEnd().length > 0) {
      parts.push(obj.stderr.trimEnd());
    }
    return `${parts.join("\n")}${formatExitCodeSuffix(obj)}`;
  }
  return value;
}

function extractToolContentText(update: AcpSessionUpdate): unknown {
  if (update.rawOutput !== undefined) return unwrapStructuredToolOutput(update.rawOutput);
  if (Array.isArray(update.content)) {
    const texts: string[] = [];
    for (const block of update.content as any[]) {
      if (block?.type === "text" && typeof block.text === "string") {
        texts.push(block.text);
      } else if (block?.content?.type === "text" && typeof block.content.text === "string") {
        texts.push(block.content.text);
      } else if (block?.type === "diff") {
        const file = block.path ? String(block.path) : "(file)";
        const oldLines =
          typeof block.oldText === "string"
            ? block.oldText
                .split(/\r?\n/)
                .map((l: string) => `- ${l}`)
                .join("\n")
            : "";
        const newLines =
          typeof block.newText === "string"
            ? block.newText
                .split(/\r?\n/)
                .map((l: string) => `+ ${l}`)
                .join("\n")
            : "";
        texts.push([`--- ${file}`, `+++ ${file}`, oldLines, newLines].filter(Boolean).join("\n"));
      } else {
        texts.push(JSON.stringify(block));
      }
    }
    if (texts.length === 1) return unwrapStructuredToolOutput(texts[0]);
    if (texts.length > 1) {
      return texts
        .map((t) => {
          const u = unwrapStructuredToolOutput(t);
          return typeof u === "string" ? u : JSON.stringify(u);
        })
        .join("\n");
    }
  }
  return { status: update.status ?? "completed", title: update.title };
}

/**
 * ACP session bridge for Antigravity without outer system prompt injection.
 */
export class AgySessionBridge {
  private sessions = new Map<string, BridgeSession>();
  private catalog: readonly AcpDiscoveredModel[] = FALLBACK_MODELS;
  private catalogUpdatedAt = 0;
  private cooldownsByBucket = new Map<CooldownBucket, { until: number; reason: string }>();
  private cooldownLoaded = false;
  private disposed = false;
  private activeProcs = new Set<AcpProcess>();
  private intentionallyDisposed = new WeakSet<AcpProcess>();
  private refreshPromise?: Promise<void>;
  private reaperTimer?: ReturnType<typeof setInterval>;
  private pendingCommandReplies = new Map<string, string>();
  private codeModeWarning?: string;
  private delegateWarning?: string;
  private forwardedMcpNames: string[] = [];
  private lastKnownCommandCount?: number;
  private readonly bridgeOptions: AgyBridgeOptions;
  private readonly agentModeMap: Readonly<Record<string, string>>;
  private readonly idleTimeoutMs: number;
  private discoverModelsFn: (cwd: string) => Promise<readonly AcpDiscoveredModel[]>;
  private createProcFn: (options: AcpProcessOptions) => AcpProcess;

  constructor(
    private readonly ctx: BridgeContext,
    private readonly defaultCwd: string,
    options?: AgyBridgeOptions & {
      readonly discoverModels?: (cwd: string) => Promise<readonly AcpDiscoveredModel[]>;
      readonly createProc?: (options: AcpProcessOptions) => AcpProcess;
    },
  ) {
    this.bridgeOptions = options ?? {};
    this.delegateWarning = options?.delegateWarning;
    this.agentModeMap = {
      build: "default",
      ...(options?.agentModeMap ?? {}),
    };
    this.idleTimeoutMs = options?.idleTimeoutMs ?? 15 * 60_000;
    this.discoverModelsFn =
      options?.discoverModels ??
      ((cwd) => discoverAcpModels(cwd, { authMethod: options?.authMethod }));
    this.createProcFn = options?.createProc ?? ((opts) => new AcpProcess(opts));
    if (this.idleTimeoutMs > 0) {
      this.reaperTimer = setInterval(
        () => {
          void this.reapIdleSessions();
        },
        Math.min(this.idleTimeoutMs, 60_000),
      );
      this.reaperTimer.unref?.();
    }
  }

  getModels(): readonly AcpDiscoveredModel[] {
    return this.catalog;
  }

  hasSession(sessionID: string): boolean {
    return this.sessions.has(sessionID);
  }

  setSessionAgent(sessionID: string, agent: string): void {
    const s = this.getOrCreateSession(sessionID);
    s.agent = agent || "build";
  }

  async loadCachedModels(): Promise<{ readonly stale: boolean }> {
    try {
      const raw = (await this.ctx.storage.get(MODEL_CATALOG_STORAGE_KEY)) as
        | { readonly updatedAt?: unknown; readonly models?: unknown }
        | undefined;
      if (raw && typeof raw === "object" && isValidCatalog(raw.models)) {
        const updatedAt = typeof raw.updatedAt === "number" ? raw.updatedAt : 0;
        this.catalog = normalizeCatalog(raw.models);
        this.catalogUpdatedAt = updatedAt;
        return { stale: Date.now() - updatedAt > MODEL_CATALOG_TTL_MS };
      }
    } catch {}
    return { stale: true };
  }

  async refreshModelsInBackground(force = false): Promise<void> {
    if (this.disposed) return;
    if (!force && this.sessions.size > 0) return;
    if (!force && Date.now() - this.catalogUpdatedAt <= MODEL_CATALOG_TTL_MS) return;
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = (async () => {
      try {
        const discovered = normalizeCatalog(await this.discoverModelsFn(this.defaultCwd));
        if (this.disposed || discovered.length === 0) return;
        const changed = catalogSignature(this.catalog) !== catalogSignature(discovered);
        this.catalog = discovered;
        this.catalogUpdatedAt = Date.now();
        await this.ctx.storage
          .set(MODEL_CATALOG_STORAGE_KEY, {
            version: 1,
            updatedAt: this.catalogUpdatedAt,
            models: discovered,
          })
          .catch(() => {});
        if (changed) {
          await this.ctx.provider.reload().catch(() => {});
        }
      } catch {}
    })().finally(() => {
      this.refreshPromise = undefined;
    });
    return this.refreshPromise;
  }

  private getOrCreateSession(sessionID: string): BridgeSession {
    let s = this.sessions.get(sessionID);
    if (!s) {
      s = {
        sessionID,
        cwd: this.defaultCwd,
        agent: "build",
        lastActivityAt: Date.now(),
        lastError: null,
      };
      this.sessions.set(sessionID, s);
    }
    return s;
  }

  private async buildMcpServers(sessionID: string, cwd: string): Promise<BridgeMcpServers> {
    const servers: AcpMcpServer[] = [];
    let delegateWarning = this.bridgeOptions.delegateWarning;
    try {
      const server = buildCodeModeMcpServer(cwd, this.bridgeOptions.codeMode);
      this.codeModeWarning = undefined;
      if (server) servers.push(server);
    } catch (error) {
      this.codeModeWarning = error instanceof Error ? error.message : String(error);
    }

    if (this.bridgeOptions.delegateBroker) {
      try {
        const server = await this.bridgeOptions.delegateBroker.buildMcpServer(sessionID, cwd);
        delegateWarning = undefined;
        if (server) servers.push(server);
      } catch (error) {
        delegateWarning = error instanceof Error ? error.message : String(error);
        await this.bridgeOptions.delegateBroker.revokeSession(sessionID).catch(() => {});
      }
    }
    if (this.bridgeOptions.getOpenCodeMcpServers) {
      const forwarded = buildForwardedMcpServers(
        this.bridgeOptions.getOpenCodeMcpServers(),
        this.bridgeOptions.mcpForward,
      );
      servers.push(...forwarded.servers);
      this.forwardedMcpNames = forwarded.names;
    } else {
      this.forwardedMcpNames = [];
    }
    return { servers, delegateWarning };
  }

  private isDelegateBrokerEnabled(): boolean {
    return Boolean(this.bridgeOptions.delegateBroker?.isEnabled);
  }

  async checkCooldown(modelID?: string): Promise<{ until: number; reason: string } | undefined> {
    await this.loadPersistedCooldown();
    return this.cooldownForModel(modelID ?? "");
  }

  recordExternalError(message: string, modelID?: string): void {
    if (!API_ERROR_ABORT_PATTERN.test(message)) return;
    const bucket: CooldownBucket = isGlobalBreakerError(message)
      ? "global"
      : quotaBucketForModel(modelID ?? "");
    this.tripCircuitBreaker(message, bucket);
  }

  getStatusSummary(sessionID?: string): string {
    const now = Date.now();
    const lines = [
      `opencode-agy-client status: ${this.sessions.size} tracked session(s), ${this.activeProcs.size} live ACP process(es), ${this.catalog.length} model(s).`,
      `Code Mode: ${this.bridgeOptions.codeMode?.enabled === false ? "disabled" : this.codeModeWarning ? `unavailable (${this.codeModeWarning})` : "enabled (read-only MCP)"}.`,
      `Delegation: ${this.delegateWarning ? `unavailable (${this.delegateWarning})` : this.bridgeOptions.delegateBroker ? this.bridgeOptions.delegateBroker.getStatusSummary() : "disabled"}.`,
      `Forwarded MCP: ${this.forwardedMcpNames.length > 0 ? this.forwardedMcpNames.join(", ") : "disabled (opt-in via mcpForward)"}.`,
      ...(typeof this.lastKnownCommandCount === "number"
        ? [`ACP native commands: ${this.lastKnownCommandCount} discovered.`]
        : []),
    ];
    const targetSession =
      typeof sessionID === "string" && sessionID.length > 0
        ? this.sessions.get(sessionID)
        : this.sessions.size === 1
          ? [...this.sessions.values()][0]
          : undefined;
    if (targetSession) {
      const parts = [
        `Session ${targetSession.sessionID}`,
        `agent: ${targetSession.agent}`,
        `mode: ${targetSession.lastModeId ?? "unknown"}`,
        `model: ${targetSession.lastModelId ?? "unknown"}`,
      ];
      if (typeof targetSession.lastContextUsed === "number") {
        if (typeof targetSession.lastContextSize === "number" && targetSession.lastContextSize > 0) {
          const pct = Math.round(
            (targetSession.lastContextUsed / targetSession.lastContextSize) * 100,
          );
          parts.push(
            `context: ${targetSession.lastContextUsed.toLocaleString("en-US")} / ${targetSession.lastContextSize.toLocaleString("en-US")} (${pct}%)`,
          );
        } else {
          parts.push(`context: ${targetSession.lastContextUsed.toLocaleString("en-US")} tokens`);
        }
      }
      lines.push(`${parts.join(", ")}.`);
    }
    for (const s of this.sessions.values()) {
      if (s.delegateWarning && s.delegateWarning !== this.delegateWarning) {
        lines.push(`delegation warning [${s.sessionID}]: ${s.delegateWarning}`);
      }
    }
    for (const bucket of COOLDOWN_BUCKETS) {
      const c = this.cooldownsByBucket.get(bucket);
      if (c && c.until > now) {
        const secs = Math.ceil((c.until - now) / 1000);
        lines.push(`cooldown[${bucket}]: ${secs}s remaining (${c.reason})`);
      }
    }
    return lines.join("\n");
  }

  private async loadPersistedCooldown(): Promise<void> {
    if (this.cooldownLoaded) return;
    this.cooldownLoaded = true;
    for (const bucket of COOLDOWN_BUCKETS) {
      try {
        const val = (await this.ctx.storage.get(`${COOLDOWN_STORAGE_KEY}:${bucket}`)) as
          | { readonly until?: unknown; readonly reason?: unknown }
          | undefined;
        if (val && typeof val.until === "number" && val.until > Date.now()) {
          this.cooldownsByBucket.set(bucket, {
            until: val.until,
            reason: typeof val.reason === "string" ? val.reason : "upstream error",
          });
        }
      } catch {}
    }
  }

  private tripCircuitBreaker(reason: string, bucket: CooldownBucket): { until: number; reason: string } {
    const until = Date.now() + 60_000;
    const trimmed = reason.trim().slice(0, 180);
    this.cooldownsByBucket.set(bucket, { until, reason: trimmed });
    void this.ctx.storage
      .set(`${COOLDOWN_STORAGE_KEY}:${bucket}`, { until, reason: trimmed })
      .catch(() => {});
    return { until, reason: trimmed };
  }

  private cooldownForModel(modelID: string): { until: number; reason: string } | undefined {
    const now = Date.now();
    const g = this.cooldownsByBucket.get("global");
    if (g && g.until > now) return g;
    const b = this.cooldownsByBucket.get(quotaBucketForModel(modelID));
    if (b && b.until > now) return b;
    return undefined;
  }

  private async ensureAcpSession(
    s: BridgeSession,
  ): Promise<{ proc: AcpProcess; acpSessionId: string; sessionState: "live" | "resumed" | "fresh" }> {
    if (this.disposed) throw new Error("Antigravity thin plugin was disposed");
    while (s.startLock) {
      await s.startLock;
    }
    if (s.proc && !s.proc.isClosed && s.acpSessionId) {
      return { proc: s.proc, acpSessionId: s.acpSessionId, sessionState: "live" };
    }

    let sessionState: "resumed" | "fresh" = "fresh";
    const startPromise = (async () => {
      try {
        const info = await this.ctx.session.get({ sessionID: s.sessionID });
        const dir = info?.location?.directory ?? info?.directory;
        if (typeof dir === "string" && dir.length > 0) {
          s.cwd = dir;
        }
      } catch {}

      let disposedByBridge = false;
      let proc: AcpProcess;
      try {
        const mcp = await this.buildMcpServers(s.sessionID, s.cwd);
        s.delegateWarning = mcp.delegateWarning;
        proc = this.createProcFn({
          cwd: s.cwd,
          authMethod: this.bridgeOptions.authMethod,
          mcpServers: mcp.servers,
          onUpdate: (_sid, update) => this.handleAcpUpdate(s, update),
          onPermissionRequest: (params) => this.handlePermissionRequest(s, params),
          onExit: (code, signal, tail) => {
            this.handleProcExit(s, proc, code, signal, tail, disposedByBridge);
          },
        });
      } catch (err) {
        await this.bridgeOptions.delegateBroker?.revokeSession(s.sessionID).catch(() => {});
        throw err;
      }
      this.activeProcs.add(proc);

      try {
        const initRes = await proc.initialize();
        s.supportsEmbeddedContext = Boolean(
          initRes?.agentCapabilities?.promptCapabilities?.embeddedContext,
        );
        s.supportsFork = Boolean(initRes?.agentCapabilities?.sessionCapabilities?.fork);

        const explicitAuth = resolveExplicitAcpAuthMethod(
          process.env,
          this.bridgeOptions.authMethod,
        );
        if (explicitAuth) {
          try {
            await proc.authenticate({ methodId: explicitAuth });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (!/already (authenticated|logged in|signed in)/i.test(msg)) throw err;
          }
        }

        const storedId = await this.ctx.storage
          .get(`${STORAGE_KEY_PREFIX}${s.sessionID}`)
          .catch(() => undefined);
        let res: any;
        let resumeFailed = false;
        let authenticatedOnDemand = Boolean(explicitAuth);

        const tryAuthenticateOnDemand = async (err: unknown): Promise<boolean> => {
          if (authenticatedOnDemand || (err as any)?.acpCode !== -32000) return false;
          authenticatedOnDemand = true;
          try {
            await proc.authenticate();
          } catch (authErr) {
            const msg = authErr instanceof Error ? authErr.message : String(authErr);
            if (!/already (authenticated|logged in|signed in)/i.test(msg)) throw authErr;
          }
          return true;
        };

        if (typeof storedId === "string" && storedId.length > 0) {
          try {
            res = await proc.resumeSession(storedId, s.cwd);
          } catch (err) {
            if (await tryAuthenticateOnDemand(err)) {
              try {
                res = await proc.resumeSession(storedId, s.cwd);
              } catch {
                res = undefined;
                resumeFailed = true;
              }
            } else {
              res = undefined;
              resumeFailed = true;
            }
          }
          if (res?.sessionId) {
            sessionState = "resumed";
          }
        }
        if (!res?.sessionId) {
          try {
            res = await proc.newSession(s.cwd);
          } catch (err) {
            if (await tryAuthenticateOnDemand(err)) {
              res = await proc.newSession(s.cwd);
            } else {
              throw err;
            }
          }
          sessionState = "fresh";
        }
        if (this.disposed) {
          throw new Error("Antigravity thin plugin was disposed");
        }
        s.proc = proc;
        s.acpSessionId = String(res.sessionId);
        s.lastActivityAt = Date.now();
        if (resumeFailed) {
          s.resumeFallbackWarning =
            "Previous Antigravity ACP session could not be resumed; started a fresh session.";
        }
        const availModes = res?.modes?.availableModes;
        s.availableModes = Array.isArray(availModes)
          ? availModes.map((m: any) => String(m?.id ?? "")).filter(Boolean)
          : undefined;
        const curMode = res?.modes?.currentModeId;
        s.lastModeId =
          typeof curMode === "string" && curMode.trim().length > 0 ? curMode.trim() : undefined;
        const currentModelId = res?.models?.currentModelId;
        s.lastModelId =
          typeof currentModelId === "string" && currentModelId.trim().length > 0
            ? currentModelId.trim()
            : undefined;
        s.lastError = null;
        await this.ctx.storage
          .set(`${STORAGE_KEY_PREFIX}${s.sessionID}`, s.acpSessionId)
          .catch(() => {});

        if (res?.models?.availableModels?.length || res?.configOptions?.length) {
          const live = normalizeCatalog(buildModelCatalog(res));
          if (live.length > 0 && catalogSignature(live) !== catalogSignature(this.catalog)) {
            this.catalog = live;
            this.catalogUpdatedAt = Date.now();
            void this.ctx.storage
              .set(MODEL_CATALOG_STORAGE_KEY, {
                version: 1,
                updatedAt: this.catalogUpdatedAt,
                models: live,
              })
              .catch(() => {});
            void this.ctx.provider.reload().catch(() => {});
          }
        }
      } catch (err) {
        disposedByBridge = true;
        await this.bridgeOptions.delegateBroker?.revokeSession(s.sessionID).catch(() => {});
        this.activeProcs.delete(proc);
        this.intentionallyDisposed.add(proc);
        if (s.proc === proc) {
          s.proc = undefined;
          s.acpSessionId = undefined;
        }
        await proc.dispose().catch(() => {});
        throw err;
      }
    })();

    s.startLock = startPromise.finally(() => {
      s.startLock = undefined;
    });
    await s.startLock;
    if (!s.proc || !s.acpSessionId) {
      throw new Error("Failed to establish Antigravity ACP session");
    }
    return { proc: s.proc, acpSessionId: s.acpSessionId, sessionState };
  }

  private async handlePermissionRequest(
    s: BridgeSession,
    params: AcpPermissionRequestParams,
  ): Promise<AcpPermissionOutcome> {
    const opts = params.options ?? [];
    const allowOpt =
      opts.find((o) => o.kind === "allow_once") ??
      opts.find((o) => o.kind === "allow_always") ??
      opts.find((o) => o.optionId.toLowerCase().includes("allow"));
    const denyOpt =
      opts.find((o) => o.kind === "reject_once") ??
      opts.find((o) => o.kind === "reject_always") ??
      opts.find((o) => {
        const id = o.optionId.toLowerCase();
        return id.includes("reject") || id.includes("deny");
      });

    const toolName = String(params.toolCall?.name ?? params.toolCall?.kind ?? "unknown");
    const rawKind = String(params.toolCall?.kind ?? "").toLowerCase();
    const codeMode = isCodeModeToolName(toolName);
    const mappedAction = codeMode
      ? "antigravity.opencode_execute"
      : this.bridgeOptions.permissionMode === "namespaced"
        ? `antigravity.${params.toolCall?.kind ?? toolName}`
        : rawKind === "read" || rawKind === "search"
          ? "read"
          : rawKind === "edit" || rawKind === "delete" || rawKind === "move"
            ? "edit"
            : rawKind === "execute"
              ? "shell"
              : rawKind === "fetch"
                ? "webfetch"
                : `antigravity.${params.toolCall?.kind ?? toolName}`;

    const title = String(params.toolCall?.title ?? toolName);
    const resources: string[] = [];
    if (codeMode) {
      resources.push(s.cwd);
    } else {
      if (Array.isArray(params.toolCall?.locations)) {
        for (const loc of params.toolCall.locations) {
          if (loc?.path) resources.push(loc.path);
        }
      }
      if (rawKind === "execute" && params.toolCall?.rawInput && typeof params.toolCall.rawInput === "object") {
        const rawInput = params.toolCall.rawInput as Record<string, unknown>;
        const cmd = rawInput.CommandLine ?? rawInput.command;
        if (typeof cmd === "string" && cmd.trim().length > 0) {
          resources.push(cmd.trim());
        }
      }
    }
    if (resources.length === 0) resources.push(title);

    try {
      await this.ctx.permission.assert({
        sessionID: s.sessionID,
        agent: s.agent,
        action: mappedAction,
        resources,
        metadata: {
          tool: toolName,
          title,
          ...(codeMode
            ? { readOnly: true, network: true }
            : { rawInput: params.toolCall?.rawInput }),
        },
      });
      return allowOpt
        ? { outcome: "selected", optionId: allowOpt.optionId }
        : { outcome: "cancelled" };
    } catch {
      return denyOpt
        ? { outcome: "selected", optionId: denyOpt.optionId }
        : { outcome: "cancelled" };
    }
  }

  private handleProcExit(
    s: BridgeSession,
    proc: AcpProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
    tail: string,
    disposedByBridge: boolean,
  ): void {
    this.activeProcs.delete(proc);
    if (
      disposedByBridge ||
      this.disposed ||
      this.intentionallyDisposed.has(proc) ||
      (s.proc && s.proc !== proc)
    ) {
      return;
    }
    s.lastError = `agy acp exited (code=${code}, signal=${signal})${tail ? `: ${tail.split("\n").at(-1)}` : ""}`;
    s.acpSessionId = undefined;
    s.lastModelId = undefined;
    void this.bridgeOptions.delegateBroker?.revokeSession(s.sessionID).catch(() => {});
    if (s.activeTurn) {
      this.finishControllerWithError(s.activeTurn, new Error(s.lastError));
      s.activeTurn = undefined;
    }
    if (s.proc === proc) s.proc = undefined;
  }

  private async rejectPendingPermissions(sessionID: string, reason: string): Promise<void> {
    if (
      typeof this.ctx.permission?.list !== "function" ||
      typeof this.ctx.permission?.reply !== "function"
    ) {
      return;
    }
    try {
      const pending = await this.ctx.permission.list({ sessionID });
      for (const req of Array.isArray(pending) ? pending : []) {
        if (req?.id) {
          await this.ctx.permission
            .reply({
              sessionID,
              requestID: req.id,
              decision: "reject",
              message: reason,
            })
            .catch(() => {});
        }
      }
    } catch {}
  }

  async handleInterrupt(sessionID: string, reason = "Cancelled"): Promise<void> {
    const s = this.sessions.get(sessionID);
    await this.rejectPendingPermissions(sessionID, reason);
    if (!s?.activeTurn) return;
    const turn = s.activeTurn;
    const activeProc = s.proc;
    const promptPromise = turn.promptPromise;
    s.activeTurn = undefined;
    if (s.proc && !s.proc.isClosed && s.acpSessionId) {
      await s.proc.cancel(s.acpSessionId).catch(() => {});
    }
    this.closeOpenBlocks(turn);
    this.finishControllerWithError(turn, new Error(reason));
    if (promptPromise) {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        promptPromise.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          },
        ),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 2_000);
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (!settled && activeProc && s.proc === activeProc) {
        this.intentionallyDisposed.add(activeProc);
        this.activeProcs.delete(activeProc);
        s.proc = undefined;
        s.acpSessionId = undefined;
        s.lastModelId = undefined;
        s.lastModeId = undefined;
        await activeProc.dispose().catch(() => {});
      }
    }
  }

  async warmSession(sessionID: string): Promise<void> {
    if (this.disposed || this.bridgeOptions.prewarm === false || !sessionID) return;
    await this.loadPersistedCooldown();
    const g = this.cooldownsByBucket.get("global");
    if (g && g.until > Date.now()) return;
    const s = this.getOrCreateSession(sessionID);
    if ((s.proc && !s.proc.isClosed && s.acpSessionId) || s.startLock || this.activeProcs.size >= 2) {
      return;
    }
    await this.ensureAcpSession(s).catch(() => {});
  }

  async compactSession(sessionID: string): Promise<{ compacted: boolean; summary: string }> {
    if (this.disposed || !sessionID) return { compacted: false, summary: "" };
    await this.loadPersistedCooldown();
    const g = this.cooldownsByBucket.get("global");
    if (g && g.until > Date.now()) return { compacted: false, summary: "" };
    const existing = this.sessions.get(sessionID);
    const hasAcpId =
      typeof existing?.acpSessionId === "string" && existing.acpSessionId.length > 0
        ? true
        : typeof (await this.ctx.storage.get(`${STORAGE_KEY_PREFIX}${sessionID}`).catch(() => undefined)) ===
            "string";
    if (!hasAcpId) return { compacted: false, summary: "" };
    const s = this.getOrCreateSession(sessionID);
    if (s.activeTurn) return { compacted: false, summary: "" };
    try {
      const { proc, acpSessionId } = await this.ensureAcpSession(s);
      if (s.availableCommands && !s.availableCommands.has("compact")) {
        return { compacted: false, summary: "" };
      }
      const capture: string[] = [];
      s.compactCapture = capture;
      try {
        await proc.prompt(acpSessionId, [{ type: "text", text: "/compact" }]);
      } finally {
        if (s.compactCapture === capture) {
          s.compactCapture = undefined;
        }
      }
      const summary = capture.join("").trim();
      if (summary && ACP_STREAM_API_ERROR_NOTICE_PATTERN.test(summary)) {
        return { compacted: false, summary: "" };
      }
      return {
        compacted: true,
        summary: summary || "Antigravity natively compacted the ACP session.",
      };
    } catch {
      return { compacted: false, summary: "" };
    }
  }

  markRevertStaged(sessionID: string, staged: boolean): void {
    if (!sessionID) return;
    if (staged) {
      this.getOrCreateSession(sessionID).revertStaged = true;
    } else {
      const s = this.sessions.get(sessionID);
      if (s) s.revertStaged = false;
    }
  }

  async resetSession(
    sessionID: string,
    options?: { readonly cwd?: string; readonly reason?: string },
  ): Promise<void> {
    await this.handleInterrupt(sessionID, options?.reason ?? "Session reset");
    await this.bridgeOptions.delegateBroker?.revokeSession(sessionID).catch(() => {});
    const s = this.sessions.get(sessionID);
    let procToDispose: AcpProcess | undefined;
    let acpSidToClose: string | undefined;
    if (s) {
      if (typeof options?.cwd === "string" && options.cwd.length > 0) {
        s.cwd = options.cwd;
      }
      if (s.proc) {
        procToDispose = s.proc;
        acpSidToClose = s.acpSessionId;
        this.intentionallyDisposed.add(procToDispose);
        this.activeProcs.delete(procToDispose);
        s.proc = undefined;
      }
      s.acpSessionId = undefined;
      s.lastModelId = undefined;
      s.lastModeId = undefined;
      s.availableModes = undefined;
      s.availableCommands = undefined;
      s.lastTitleSent = undefined;
      s.userRenamedTitle = undefined;
      s.resumeFallbackWarning = undefined;
      s.delegateWarning = undefined;
      s.compactCapture = undefined;
      s.revertStaged = false;
      s.lastContextUsed = undefined;
      s.lastContextSize = undefined;
      s.lastError = null;
    }
    if (procToDispose) {
      if (acpSidToClose) await procToDispose.closeSession(acpSidToClose);
      await procToDispose.dispose().catch(() => {});
    }
    await this.ctx.storage.remove(`${STORAGE_KEY_PREFIX}${sessionID}`).catch(() => {});
  }

  async disposeSessionProcess(sessionID: string): Promise<void> {
    await this.handleInterrupt(sessionID, "Session paused");
    await this.bridgeOptions.delegateBroker?.revokeSession(sessionID).catch(() => {});
    const s = this.sessions.get(sessionID);
    if (!s?.proc) return;
    const proc = s.proc;
    this.intentionallyDisposed.add(proc);
    this.activeProcs.delete(proc);
    s.proc = undefined;
    s.acpSessionId = undefined;
    s.lastModelId = undefined;
    s.lastModeId = undefined;
    await proc.dispose().catch(() => {});
  }

  private async reapIdleSessions(): Promise<void> {
    if (this.disposed || this.idleTimeoutMs <= 0) return;
    const now = Date.now();
    for (const s of this.sessions.values()) {
      if (!s.activeTurn && !s.startLock && s.proc && now - s.lastActivityAt >= this.idleTimeoutMs) {
        await this.disposeSessionProcess(s.sessionID).catch(() => {});
      }
    }
  }

  handleSessionRenamed(sessionID: string, title?: string): void {
    if (typeof title !== "string" || !title.trim()) return;
    const s = this.sessions.get(sessionID);
    if (!s) return;
    const trimmed = title.trim();
    if (s.lastTitleSent !== trimmed) {
      s.userRenamedTitle = trimmed;
    }
  }

  async forkSession(parentSessionID: string, childSessionID: string): Promise<boolean> {
    const parentSess = this.sessions.get(parentSessionID);
    const parentAcpId =
      parentSess?.acpSessionId ??
      (await this.ctx.storage.get(`${STORAGE_KEY_PREFIX}${parentSessionID}`).catch(() => undefined));
    if (typeof parentAcpId !== "string" || parentAcpId.length === 0) {
      await this.resetSession(childSessionID, { reason: "Session forked" });
      return false;
    }
    const cwd = parentSess?.cwd ?? this.defaultCwd;
    const canReuseParentProc = Boolean(
      parentSess?.proc && !parentSess.proc.isClosed && !this.isDelegateBrokerEnabled(),
    );
    let proc = canReuseParentProc ? parentSess!.proc! : undefined;
    let ownsProc = false;
    let forkSucceeded = false;
    try {
      if (!proc) {
        const mcp = await this.buildMcpServers(childSessionID, cwd);
        proc = this.createProcFn({
          cwd,
          authMethod: this.bridgeOptions.authMethod,
          mcpServers: mcp.servers,
        });
        ownsProc = true;
        await proc.initialize();
        const explicitAuth = resolveExplicitAcpAuthMethod(
          process.env,
          this.bridgeOptions.authMethod,
        );
        if (explicitAuth) {
          try {
            await proc.authenticate({ methodId: explicitAuth });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (!/already (authenticated|logged in|signed in)/i.test(msg)) throw err;
          }
        }
      }
      let forked: any;
      try {
        forked = await proc.forkSession(parentAcpId, cwd);
      } catch (err) {
        if ((err as any)?.acpCode === -32000) {
          await proc.authenticate();
          forked = await proc.forkSession(parentAcpId, cwd);
        } else {
          throw err;
        }
      }
      if (typeof forked?.sessionId === "string" && forked.sessionId.length > 0) {
        await this.disposeSessionProcess(childSessionID);
        await this.ctx.storage
          .set(`${STORAGE_KEY_PREFIX}${childSessionID}`, forked.sessionId)
          .catch(() => {});
        forkSucceeded = true;
        return true;
      }
    } catch {
    } finally {
      if (!forkSucceeded) {
        await this.bridgeOptions.delegateBroker?.revokeSession(childSessionID).catch(() => {});
      }
      if (ownsProc && proc) {
        this.intentionallyDisposed.add(proc);
        await proc.dispose().catch(() => {});
      }
    }
    await this.resetSession(childSessionID, { reason: "Session forked" });
    return false;
  }

  async handleSessionMoved(sessionID: string, newDirectory?: string): Promise<void> {
    if (typeof newDirectory !== "string" || newDirectory.length === 0) return;
    const s = this.sessions.get(sessionID);
    if (s && s.cwd === newDirectory) return;
    await this.resetSession(sessionID, { cwd: newDirectory, reason: "Session moved" });
  }

  setPendingCommandReply(sessionID: string, text: string): void {
    if (!sessionID) return;
    this.pendingCommandReplies.set(sessionID, text);
  }

  consumePendingCommandReply(sessionID: string): string | undefined {
    const reply = this.pendingCommandReplies.get(sessionID);
    if (reply !== undefined) {
      this.pendingCommandReplies.delete(sessionID);
    }
    return reply;
  }

  async deleteSession(sessionID: string): Promise<void> {
    this.pendingCommandReplies.delete(sessionID);
    await this.resetSession(sessionID, { reason: "Session deleted" });
    this.sessions.delete(sessionID);
  }

  async disposeAll(): Promise<void> {
    this.disposed = true;
    this.pendingCommandReplies.clear();
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = undefined;
    }
    const jobs: Promise<void>[] = [];
    for (const s of this.sessions.values()) {
      if (s.activeTurn) {
        this.finishTurnCleanStop(
          s,
          s.activeTurn,
          "Plugin unloaded; Antigravity session stopped.",
          "plugin_unloaded",
          true,
        );
      }
      await this.bridgeOptions.delegateBroker?.revokeSession(s.sessionID).catch(() => {});
      if (s.proc) {
        const proc = s.proc;
        const sid = s.acpSessionId;
        this.intentionallyDisposed.add(proc);
        this.activeProcs.delete(proc);
        s.proc = undefined;
        s.acpSessionId = undefined;
        if (!proc.isClosed && sid) proc.notifyCancel(sid);
        jobs.push(proc.dispose().catch(() => {}));
      }
    }
    for (const proc of this.activeProcs) {
      this.intentionallyDisposed.add(proc);
      jobs.push(proc.dispose().catch(() => {}));
    }
    await Promise.allSettled(jobs);
    this.activeProcs.clear();
    this.sessions.clear();
  }

  private emitPart(turn: ActiveTurn, part: any): void {
    if (!turn.controller) return;
    try {
      turn.controller.enqueue(part);
    } catch {}
  }

  private detachController(
    turn: ActiveTurn,
  ): ReadableStreamDefaultController<any> | undefined {
    const ctrl = turn.controller;
    turn.controller = undefined;
    const cleanup = turn.controllerCleanup;
    turn.controllerCleanup = undefined;
    cleanup?.();
    return ctrl;
  }

  private closeOpenBlocks(turn: ActiveTurn): void {
    if (turn.openReasoningId) {
      const id = turn.openReasoningId;
      turn.openReasoningId = undefined;
      this.emitPart(turn, {
        type: "reasoning-end",
        id,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      });
    }
    if (turn.openTextId) {
      const id = turn.openTextId;
      turn.openTextId = undefined;
      this.emitPart(turn, {
        type: "text-end",
        id,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      });
    }
  }

  private finishUnconfirmedNativeTools(turn: ActiveTurn): void {
    for (const [toolCallId, state] of turn.activeNativeTools) {
      this.emitPart(turn, {
        type: "tool-result",
        toolCallId,
        toolName: state.displayName,
        result: {
          status: "unknown",
          message: "ACP did not report a final status for this tool call.",
        },
        isError: true,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      });
    }
    turn.activeNativeTools.clear();
  }

  private finishControllerWithError(turn: ActiveTurn, error: Error): void {
    const ctrl = this.detachController(turn);
    if (!ctrl) return;
    try {
      ctrl.enqueue({ type: "error", error });
      ctrl.close();
    } catch {}
  }

  private finishTurnCleanStop(
    s: BridgeSession,
    turn: ActiveTurn,
    text: string,
    rawFinish: string,
    local = false,
  ): void {
    this.closeOpenBlocks(turn);
    this.finishUnconfirmedNativeTools(turn);
    const textId = `t_${++turn.partSeq}`;
    const meta = local
      ? { providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } } }
      : { providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } } };
    this.emitPart(turn, { type: "text-start", id: textId, ...meta });
    this.emitPart(turn, { type: "text-delta", id: textId, delta: text });
    this.emitPart(turn, { type: "text-end", id: textId, ...meta });
    this.emitPart(turn, {
      type: "finish",
      finishReason: { unified: "stop", raw: rawFinish },
      usage: buildUsage(turn.promptResult?.usage, s.lastContextUsed),
      ...meta,
    });
    const ctrl = this.detachController(turn);
    try {
      ctrl?.close();
    } catch {}
    if (s.activeTurn === turn) s.activeTurn = undefined;
  }

  private finalizeTurnStop(s: BridgeSession, turn: ActiveTurn): void {
    this.closeOpenBlocks(turn);
    this.finishUnconfirmedNativeTools(turn);
    const stopReason = turn.promptResult?.stopReason;
    const unified = stopReason === "max_tokens" ? "length" : "stop";
    this.emitPart(turn, {
      type: "finish",
      finishReason: { unified, raw: stopReason ?? "end_turn" },
      usage: buildUsage(turn.promptResult?.usage, s.lastContextUsed),
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
    });
    const ctrl = this.detachController(turn);
    try {
      ctrl?.close();
    } catch {}
    if (s.activeTurn === turn) s.activeTurn = undefined;
  }

  private handleAcpUpdate(s: BridgeSession, update: AcpSessionUpdate): void {
    s.lastActivityAt = Date.now();
    const kind = update.sessionUpdate;
    if (kind === "session_info_update" && typeof update.title === "string" && update.title.trim()) {
      if (s.userRenamedTitle) return;
      const title = update.title.trim();
      if (s.lastTitleSent !== title && this.ctx.session.update) {
        s.lastTitleSent = title;
        void this.ctx.session.update({ sessionID: s.sessionID, title }).catch(() => {});
      }
      return;
    }

    if (kind === "available_commands_update") {
      const cmds = (update as any).availableCommands;
      if (Array.isArray(cmds)) {
        s.availableCommands = new Set(
          cmds.map((c: any) => String(c?.name ?? "").trim()).filter(Boolean),
        );
        this.lastKnownCommandCount = s.availableCommands.size;
      }
      return;
    }

    if (kind === "usage_update") {
      if (typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0) {
        s.lastContextUsed = update.used;
      }
      if (typeof update.size === "number" && Number.isFinite(update.size) && update.size > 0) {
        s.lastContextSize = update.size;
      }
      return;
    }

    if (!s.activeTurn && s.compactCapture && kind === "agent_message_chunk") {
      const text = (update.content as any)?.text;
      if (typeof text === "string" && text.length > 0) {
        s.compactCapture.push(text);
      }
      return;
    }

    const turn = s.activeTurn;
    if (!turn || s.activeTurn !== turn || turn.abortedOnApiError) return;

    if (kind === "agent_thought_chunk") {
      const text = (update.content as any)?.text;
      if (typeof text !== "string" || text.length === 0) return;
      turn.hasStreamedContent = true;
      if (turn.openTextId) {
        const tid = turn.openTextId;
        turn.openTextId = undefined;
        this.emitPart(turn, {
          type: "text-end",
          id: tid,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        });
      }
      if (!turn.openReasoningId) {
        turn.openReasoningId = `r_${++turn.partSeq}`;
        this.emitPart(turn, {
          type: "reasoning-start",
          id: turn.openReasoningId,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        });
      }
      this.emitPart(turn, {
        type: "reasoning-delta",
        id: turn.openReasoningId,
        delta: text,
      });
      return;
    }

    if (kind === "agent_message_chunk") {
      const text = (update.content as any)?.text;
      if (typeof text !== "string" || text.length === 0) return;

      if (!turn.hasStreamedContent && ACP_STREAM_API_ERROR_NOTICE_PATTERN.test(text)) {
        turn.abortedOnApiError = true;
        if (isGlobalBreakerError(text)) {
          const rec = this.tripCircuitBreaker(text, "global");
          s.lastError = rec.reason;
          void this.ctx.storage.remove(`${STORAGE_KEY_PREFIX}${s.sessionID}`).catch(() => {});
          const proc = s.proc;
          const sid = s.acpSessionId;
          s.proc = undefined;
          s.acpSessionId = undefined;
          s.lastModelId = undefined;
          if (proc) {
            this.intentionallyDisposed.add(proc);
            this.activeProcs.delete(proc);
            if (!proc.isClosed) {
              if (sid) proc.notifyCancel(sid);
              proc.killImmediate();
            }
          }
          this.finishTurnCleanStop(
            s,
            turn,
            `Antigravity halted immediately after upstream error to avoid retry loops:\n${text.trim()}`,
            "api_error_halted",
            true,
          );
        } else {
          const bucket = quotaBucketForModel(turn.modelID || s.lastModelId || "");
          const rec = this.tripCircuitBreaker(text, bucket);
          s.lastError = rec.reason;
          if (s.proc && !s.proc.isClosed && s.acpSessionId) {
            s.proc.notifyCancel(s.acpSessionId);
          }
          this.finishTurnCleanStop(
            s,
            turn,
            `Antigravity halted this turn on a ${bucket} quota error (60s cooldown):\n${text.trim()}`,
            "quota_cooldown",
            true,
          );
        }
        return;
      }

      turn.hasStreamedContent = true;

      if (turn.openReasoningId) {
        const rid = turn.openReasoningId;
        turn.openReasoningId = undefined;
        this.emitPart(turn, {
          type: "reasoning-end",
          id: rid,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        });
      }
      if (!turn.openTextId) {
        turn.openTextId = `t_${++turn.partSeq}`;
        this.emitPart(turn, {
          type: "text-start",
          id: turn.openTextId,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        });
      }
      this.emitPart(turn, {
        type: "text-delta",
        id: turn.openTextId,
        delta: text,
      });
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const callId = String(update.toolCallId ?? "");
      if (!callId) return;
      const status = String(update.status ?? "");
      let toolState = turn.activeNativeTools.get(callId);
      if (toolState === undefined) {
        if (kind !== "tool_call") return;
        turn.hasStreamedContent = true;
        const name = String(update.name ?? update.kind ?? "tool");
        this.closeOpenBlocks(turn);
        const displayName = `acp_${name}`;
        const title = deriveToolTitle(update, displayName);
        toolState = { displayName, title, chunks: [], chunkChars: 0 };
        turn.activeNativeTools.set(callId, toolState);
        const rawJsonInput = JSON.stringify(normalizeToolInput(update.rawInput ?? update.args ?? {}));
        const jsonInput = isCodeModeToolName(displayName)
          ? scrubSecrets(rawJsonInput).slice(0, 8_000)
          : rawJsonInput;
        this.emitPart(turn, {
          type: "tool-input-start",
          id: callId,
          toolName: displayName,
          providerExecuted: true,
          ...(title ? { title } : {}),
        });
        this.emitPart(turn, {
          type: "tool-input-delta",
          id: callId,
          delta: jsonInput,
        });
        this.emitPart(turn, {
          type: "tool-input-end",
          id: callId,
        });
        this.emitPart(turn, {
          type: "tool-call",
          toolCallId: callId,
          toolName: displayName,
          input: jsonInput,
          providerExecuted: true,
          dynamic: true,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        });
      } else {
        if (typeof update.title === "string" && update.title.trim().length > 0) {
          toolState.title = scrubSecrets(update.title.trim()).slice(0, 120);
        }
        if (
          status !== "completed" &&
          status !== "failed" &&
          status !== "error" &&
          status !== "cancelled" &&
          Array.isArray(update.content) &&
          update.content.length > 0 &&
          toolState.chunkChars < 65_536
        ) {
          const chunk = extractToolContentText({ ...update, rawOutput: undefined });
          const chunkStr = typeof chunk === "string" ? chunk : JSON.stringify(chunk);
          if (chunkStr && chunkStr.length > 0) {
            const remaining = 65_536 - toolState.chunkChars;
            const capped = chunkStr.slice(0, remaining);
            toolState.chunks.push(capped);
            toolState.chunkChars += capped.length;
          }
        }
      }

      if (
        status === "completed" ||
        status === "failed" ||
        status === "error" ||
        status === "cancelled"
      ) {
        turn.activeNativeTools.delete(callId);
        const isError = status !== "completed";
        const hasDirectOutput =
          update.rawOutput !== undefined ||
          (Array.isArray(update.content) && update.content.length > 0);
        const rawResultPayload = hasDirectOutput
          ? extractToolContentText(update)
          : toolState.chunks.length > 0
            ? toolState.chunks.join("\n")
            : { status, title: toolState.title ?? update.title };
        const resultPayload = isCodeModeToolName(toolState.displayName)
          ? scrubSecrets(
              typeof rawResultPayload === "string"
                ? rawResultPayload
                : (JSON.stringify(rawResultPayload) ?? ""),
            ).slice(0, 65_536)
          : rawResultPayload;
        this.emitPart(turn, {
          type: "tool-result",
          toolCallId: callId,
          toolName: toolState.displayName,
          result: (resultPayload ?? { status }) as any,
          isError,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        });
      }
    }
  }

  private createImmediateEmptyStream(rawFinish: string, contextUsed?: number): ReadableStream<any> {
    const localMeta = { providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } } };
    return new ReadableStream({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] });
        controller.enqueue({
          type: "finish",
          finishReason: { unified: "stop", raw: rawFinish },
          usage: buildUsage(undefined, contextUsed),
          ...localMeta,
        });
        controller.close();
      },
    });
  }

  private createImmediateErrorStream(error: Error): ReadableStream<any> {
    return new ReadableStream({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] });
        controller.enqueue({ type: "error", error });
        controller.close();
      },
    });
  }

  private createImmediateTextStream(
    text: string,
    rawFinish: string,
    contextUsed?: number,
  ): ReadableStream<any> {
    const id = "t_1";
    const localMeta = { providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } } };
    return new ReadableStream({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] });
        controller.enqueue({ type: "text-start", id, ...localMeta });
        controller.enqueue({ type: "text-delta", id, delta: text });
        controller.enqueue({ type: "text-end", id, ...localMeta });
        controller.enqueue({
          type: "finish",
          finishReason: { unified: "stop", raw: rawFinish },
          usage: buildUsage(undefined, contextUsed),
          ...localMeta,
        });
        controller.close();
      },
    });
  }

  private async inspectExternalHistory(
    sessionID: string,
    prompt: readonly any[],
  ): Promise<{ hasExternalHistory: boolean; trailingExternalAssistantCount: number }> {
    if (!hasNonAcpAssistantHistory(prompt)) {
      return { hasExternalHistory: false, trailingExternalAssistantCount: 0 };
    }
    if (typeof this.ctx.session?.context === "function") {
      try {
        const raw = await this.ctx.session.context({ sessionID });
        const list = Array.isArray(raw)
          ? raw
          : Array.isArray((raw as any)?.data)
            ? (raw as any).data
            : undefined;
        if (list) {
          const assistants = list.filter(
            (m: any) => m && m.type === "assistant" && m.native?.localStatus !== true,
          );
          if (assistants.length > 0) {
            const isAgy = (m: any) =>
              m.native?.acp === true || m.model?.providerID === ACP_PROVIDER_ID;
            const hasExternalHistory = assistants.some((m: any) => !isAgy(m));
            if (!hasExternalHistory) {
              return { hasExternalHistory: false, trailingExternalAssistantCount: 0 };
            }
            let trailingExternalAssistantCount = 0;
            for (let i = assistants.length - 1; i >= 0; i--) {
              if (isAgy(assistants[i])) break;
              trailingExternalAssistantCount++;
            }
            return { hasExternalHistory: true, trailingExternalAssistantCount };
          }
        }
      } catch {}
    }

    const prior = extractPriorPromptMessages(prompt);
    let trailingExternalAssistantCount = 0;
    for (let i = prior.length - 1; i >= 0; i--) {
      const msg = prior[i];
      if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content) || msg.content.length === 0) {
        continue;
      }
      const isLocal =
        msg.providerMetadata?.[ACP_PROVIDER_ID]?.localStatus === true ||
        msg.providerOptions?.[ACP_PROVIDER_ID]?.localStatus === true ||
        msg.content.some(
          (p: any) =>
            p?.providerMetadata?.[ACP_PROVIDER_ID]?.localStatus === true ||
            p?.providerOptions?.[ACP_PROVIDER_ID]?.localStatus === true,
        );
      if (isLocal) continue;
      if (hasNonAcpAssistantHistory([msg])) {
        trailingExternalAssistantCount++;
      } else {
        break;
      }
    }
    return { hasExternalHistory: true, trailingExternalAssistantCount };
  }

  private async loadPriorMessagesFromContext(sessionID: string): Promise<any[]> {
    if (typeof this.ctx.session?.context !== "function") return [];
    let raw: unknown;
    try {
      raw = await this.ctx.session.context({ sessionID });
    } catch {
      return [];
    }
    const list = Array.isArray(raw)
      ? raw
      : Array.isArray((raw as any)?.data)
        ? (raw as any).data
        : [];
    const normalized: any[] = [];
    for (const m of list) {
      if (!m || typeof m !== "object") continue;
      if (m.type === "user") {
        if (typeof m.text === "string" && m.text.trim().length > 0) {
          normalized.push({ role: "user", content: m.text });
        }
      } else if (m.type === "assistant") {
        if (
          m.native?.localStatus === true ||
          m.metadata?.[ACP_PROVIDER_ID]?.localStatus === true
        ) {
          continue;
        }
        if (Array.isArray(m.content) && m.content.length > 0) {
          normalized.push({ role: "assistant", content: m.content });
        }
      }
    }
    return extractPriorPromptMessages(normalized);
  }

  /**
   * Creates an AI SDK v3 `LanguageModelV3` adapter backed by a pure thin-client `agy acp` session.
   */
  createLanguageModel(modelID: string): any {
    const bridge = this;
    return {
      specificationVersion: "v3",
      provider: ACP_PROVIDER_ID,
      modelId: modelID,
      supportedUrls: {},
      async doGenerate(options: any) {
        const { stream } = await this.doStream(options);
        const reader = stream.getReader();
        const texts: string[] = [];
        const reasonings: string[] = [];
        let finishReason = { unified: "stop", raw: "stop" };
        let usage = buildUsage();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value.type === "text-delta") texts.push(value.delta);
          else if (value.type === "reasoning-delta") reasonings.push(value.delta);
          else if (value.type === "finish") {
            finishReason = value.finishReason;
            usage = value.usage;
          } else if (value.type === "error") {
            throw value.error;
          }
        }
        const content: any[] = [];
        if (reasonings.length > 0) content.push({ type: "reasoning", text: reasonings.join("") });
        if (texts.length > 0) content.push({ type: "text", text: texts.join("") });
        return { content, finishReason, usage, warnings: [] };
      },
      async doStream(options: any) {
        if (bridge.disposed) {
          return {
            stream: bridge.createImmediateTextStream(
              "Antigravity thin plugin was unloaded. Send a new message to continue.",
              "plugin_disposed",
            ),
          };
        }

        const hdrs = options?.headers ?? {};
        const kind = String(hdrs["x-opencode-request-kind"] ?? "").trim();
        if (kind !== "primary") {
          return {
            stream: bridge.createImmediateTextStream(
              `Refused auxiliary request (${kind || "unspecified"}): opencode-agy-client runs primary user prompts only.`,
              "auxiliary_refused",
            ),
          };
        }

        const sessionID = String(hdrs["x-opencode-session-id"] ?? "").trim();
        if (!sessionID) {
          return {
            stream: bridge.createImmediateTextStream(
              "Refused request: missing x-opencode-session-id header.",
              "session_required",
            ),
          };
        }

        const prevContextUsed = bridge.sessions.get(sessionID)?.lastContextUsed;

        const pendingReply = bridge.consumePendingCommandReply(sessionID);
        if (pendingReply !== undefined) {
          return {
            stream: bridge.createImmediateTextStream(
              pendingReply,
              "local_command",
              prevContextUsed,
            ),
          };
        }

        const bgChildIds = extractDelegatedBackgroundChildIds(options?.prompt ?? []);
        const broker = bridge.bridgeOptions.delegateBroker;
        if (
          bgChildIds &&
          broker &&
          (typeof broker.consumeSettledChildNotices === "function"
            ? broker.consumeSettledChildNotices(bgChildIds)
            : bgChildIds.length === 1 && broker.consumeSettledChildNotice(bgChildIds[0]))
        ) {
          return {
            stream: bridge.createImmediateEmptyStream(
              "delegate_background_suppressed",
              prevContextUsed,
            ),
          };
        }

        const history = await bridge.inspectExternalHistory(sessionID, options?.prompt ?? []);

        await bridge.loadPersistedCooldown();
        const activeCooldown = bridge.cooldownForModel(modelID);
        if (activeCooldown) {
          const secs = Math.ceil((activeCooldown.until - Date.now()) / 1000);
          return {
            stream: bridge.createImmediateTextStream(
              `Antigravity cooldown active (${secs}s remaining) after upstream API error (${activeCooldown.reason}).`,
              "circuit_open",
              prevContextUsed,
            ),
          };
        }

        const abortSignal: AbortSignal | undefined = options?.abortSignal;
        if (abortSignal?.aborted) {
          return {
            stream: bridge.createImmediateErrorStream(new Error("Aborted")),
          };
        }

        const rawVariant = String(hdrs["x-opencode-variant"] ?? "").trim();
        const variant =
          rawVariant && rawVariant.toLowerCase() !== "default" ? rawVariant : undefined;
        const s = bridge.getOrCreateSession(sessionID);
        if (s.activeTurn) {
          await bridge.handleInterrupt(sessionID, "Superseded by new prompt");
        }
        if (s.revertStaged) {
          await bridge.resetSession(sessionID, {
            reason: "Session reverted",
          });
        }

        const raceAbort = <T>(promise: Promise<T>): Promise<T> => {
          if (!abortSignal) return promise;
          if (abortSignal.aborted) return Promise.reject(new Error("Aborted"));
          return new Promise<T>((resolve, reject) => {
            const onAbort = () => {
              abortSignal.removeEventListener("abort", onAbort);
              reject(new Error("Aborted"));
            };
            abortSignal.addEventListener("abort", onAbort, { once: true });
            promise.then(
              (v) => {
                abortSignal.removeEventListener("abort", onAbort);
                resolve(v);
              },
              (e) => {
                abortSignal.removeEventListener("abort", onAbort);
                reject(e);
              },
            );
          });
        };

        let ensured: {
          proc: AcpProcess;
          acpSessionId: string;
          sessionState: "live" | "resumed" | "fresh";
        };
        try {
          ensured = await raceAbort(bridge.ensureAcpSession(s));
        } catch (err) {
          if (abortSignal?.aborted) {
            return {
              stream: bridge.createImmediateErrorStream(new Error("Aborted")),
            };
          }
          if (err instanceof AgyNotFoundError || (err as NodeJS.ErrnoException)?.code === "ENOENT") {
            const msg = err instanceof Error ? err.message : String(err);
            s.lastError = msg;
            return {
              stream: bridge.createImmediateTextStream(msg, "agy_unavailable"),
            };
          }
          throw err;
        }
        if (abortSignal?.aborted) {
          return {
            stream: bridge.createImmediateErrorStream(new Error("Aborted")),
          };
        }

        const { proc, acpSessionId, sessionState } = ensured;
        const target = resolveAcpModelTarget(bridge.catalog, modelID, variant);
        if (s.lastModelId !== target.acpModelId) {
          try {
            await raceAbort(proc.setModel(acpSessionId, target.acpModelId));
            s.lastModelId = target.acpModelId;
          } catch (setModelErr) {
            if (abortSignal?.aborted) {
              return {
                stream: bridge.createImmediateErrorStream(new Error("Aborted")),
              };
            }
            try {
              await raceAbort(proc.setConfigOption(acpSessionId, "model", target.baseModelId));
              if (target.thoughtLevel) {
                await raceAbort(
                  proc.setConfigOption(acpSessionId, "thought_level", target.thoughtLevel),
                );
              }
              s.lastModelId = target.acpModelId;
            } catch (cfgErr) {
              if (abortSignal?.aborted) {
                return {
                  stream: bridge.createImmediateErrorStream(new Error("Aborted")),
                };
              }
              const err = cfgErr ?? setModelErr;
              const msg = err instanceof Error ? err.message : String(err);
              s.lastError = msg;
              return {
                stream: bridge.createImmediateTextStream(
                  `Failed to select Antigravity model "${target.acpModelId}": ${msg}`,
                  "model_select_failed",
                ),
              };
            }
          }
        }
        if (abortSignal?.aborted) {
          return {
            stream: bridge.createImmediateErrorStream(new Error("Aborted")),
          };
        }

        let promptBlocks = buildThinPromptBlocks(options?.prompt ?? [], {
          embeddedContext: s.supportsEmbeddedContext === true,
        });
        if (sessionState === "fresh" || history.hasExternalHistory) {
          const priorPrompt = extractPriorPromptMessages(options?.prompt ?? []);
          if (sessionState === "fresh") {
            let handoff = buildPlainTextHandoffBlock(priorPrompt, { mode: "full" });
            if (!handoff) {
              const contextPrior = await bridge.loadPriorMessagesFromContext(sessionID);
              handoff = buildPlainTextHandoffBlock(contextPrior, { mode: "full" });
            }
            if (handoff) {
              promptBlocks = [handoff, ...promptBlocks];
            }
          } else if (history.trailingExternalAssistantCount > 0) {
            const deltaMsgs = sliceDeltaMessages(
              priorPrompt,
              history.trailingExternalAssistantCount,
            );
            const handoff = buildPlainTextHandoffBlock(deltaMsgs, { mode: "delta" });
            if (handoff) {
              promptBlocks = [handoff, ...promptBlocks];
            }
          }
        }
        const desiredMode = bridge.agentModeMap[s.agent];
        if (
          desiredMode &&
          s.availableModes?.includes(desiredMode) &&
          s.lastModeId !== desiredMode
        ) {
          try {
            await raceAbort(proc.setMode(acpSessionId, desiredMode));
            s.lastModeId = desiredMode;
          } catch {}
        }
        if (abortSignal?.aborted) {
          return {
            stream: bridge.createImmediateErrorStream(new Error("Aborted")),
          };
        }

        const turn: ActiveTurn = {
          modelID,
          partSeq: 0,
          activeNativeTools: new Map(),
          hasStreamedContent: false,
        };
        s.lastActivityAt = Date.now();
        s.lastContextUsed = undefined;
        s.activeTurn = turn;

        const stream = new ReadableStream({
          start: (controller) => {
            turn.controller = controller;
            if (abortSignal) {
              const onAbort = () => {
                if (s.activeTurn === turn) {
                  void bridge.handleInterrupt(sessionID, "Aborted");
                }
              };
              if (abortSignal.aborted) {
                onAbort();
                return;
              }
              abortSignal.addEventListener("abort", onAbort, { once: true });
              turn.controllerCleanup = () => abortSignal.removeEventListener("abort", onAbort);
            }

            const startWarnings = s.resumeFallbackWarning
              ? [{ type: "other", message: s.resumeFallbackWarning }]
              : [];
            s.resumeFallbackWarning = undefined;
            controller.enqueue({ type: "stream-start", warnings: startWarnings });
            turn.promptPromise = proc
              .prompt(acpSessionId, promptBlocks)
              .then((res) => {
                if (s.activeTurn !== turn || turn.abortedOnApiError || bridge.disposed) return;
                turn.promptResult = res;
                s.lastError = null;
                bridge.finalizeTurnStop(s, turn);
              })
              .catch((err) => {
                if (s.activeTurn !== turn || turn.abortedOnApiError || bridge.disposed) return;
                const error = err instanceof Error ? err : new Error(String(err));
                if (API_ERROR_ABORT_PATTERN.test(error.message)) {
                  turn.abortedOnApiError = true;
                  if (isGlobalBreakerError(error.message)) {
                    const rec = bridge.tripCircuitBreaker(error.message, "global");
                    s.lastError = rec.reason;
                    void bridge.ctx.storage
                      .remove(`${STORAGE_KEY_PREFIX}${sessionID}`)
                      .catch(() => {});
                    bridge.intentionallyDisposed.add(proc);
                    bridge.activeProcs.delete(proc);
                    if (s.proc === proc) {
                      s.proc = undefined;
                      s.acpSessionId = undefined;
                    }
                    s.lastModelId = undefined;
                    proc.killImmediate();
                    bridge.finishTurnCleanStop(
                      s,
                      turn,
                      `Antigravity halted after upstream error:\n${error.message}`,
                      "api_error_halted",
                      true,
                    );
                  } else {
                    const rec = bridge.tripCircuitBreaker(
                      error.message,
                      quotaBucketForModel(turn.modelID || s.lastModelId || modelID),
                    );
                    s.lastError = rec.reason;
                    if (!proc.isClosed) proc.notifyCancel(acpSessionId);
                    bridge.finishTurnCleanStop(
                      s,
                      turn,
                      `Antigravity halted on quota error (60s cooldown):\n${error.message}`,
                      "quota_cooldown",
                      true,
                    );
                  }
                  return;
                }
                s.lastError = error.message;
                bridge.finishControllerWithError(turn, error);
                if (s.activeTurn === turn) s.activeTurn = undefined;
              });
          },
          cancel: () => {
            if (s.activeTurn === turn) {
              void bridge.handleInterrupt(sessionID, "Stream cancelled");
            }
          },
        });

        return { stream };
      },
    };
  }
}
