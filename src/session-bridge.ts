import {
  AcpProcess,
  FALLBACK_MODELS,
  buildModelCatalog,
  resolveAcpModelTarget,
  type AcpDiscoveredModel,
  type AcpPermissionOutcome,
  type AcpPermissionRequestParams,
  type AcpProcessOptions,
  type AcpPromptResult,
  type AcpSessionUpdate,
} from "./acp-client.js";
import { AgyNotFoundError, scrubSecrets } from "./binary.js";
import { buildForwardedMcpServers, type AcpMcpServer, type CodeModeOptions, type McpForwardOptions } from "./code-mode-config.js";
import { CodeModeHost } from "./code-mode-host.js";
import type { DelegationBroker } from "./delegate-broker.js";
import {
  ACP_PROVIDER_ID,
  ACP_STREAM_API_ERROR_NOTICE_PATTERN,
  API_ERROR_ABORT_PATTERN,
  buildPlainTextHandoffBlock,
  buildThinPromptBlocks,
  extractPriorPromptMessages,
  extractTrailingUserMessages,
  hasNonAcpAssistantHistory,
  isGlobalBreakerError,
  isOrchestratorModel,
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
    reply?(input: { readonly sessionID: string; readonly requestID: string; readonly decision: "once" | "always" | "reject"; readonly message?: string }): Promise<void>;
  };
  readonly provider: { reload(): Promise<void> };
}

export interface AgyBridgeOptions {
  readonly idleTimeoutMs?: number;
  readonly authMethod?: string;
  readonly codeMode?: CodeModeOptions;
  readonly mcpForward?: McpForwardOptions;
  readonly getOpenCodeMcpServers?: () => ReadonlyArray<readonly [string, any]>;
  readonly delegateBroker?: DelegationBroker;
  readonly delegateWarning?: string;
}

interface ActiveNativeToolState {
  readonly displayName: string;
  readonly isCodeMode: boolean;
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
  delegateAttached?: boolean;
  availableCommands?: ReadonlySet<string>;
  supportsEmbeddedContext?: boolean;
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

const STORAGE_KEY_PREFIX = "opencode-agy-client:session:";
const COOLDOWN_STORAGE_KEY = "opencode-agy-client:cooldowns:v1";
const COOLDOWN_BUCKETS: readonly CooldownBucket[] = ["global", "claude-gpt", "gemini", "other"];

const asNum = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

export function buildUsage(raw?: AcpPromptResult["usage"], activeContextUsed?: number) {
  const r = raw as Record<string, unknown> | undefined;
  const rawInput = asNum(r?.inputTokens) ?? asNum(r?.input_tokens);
  const rawOutput = asNum(r?.outputTokens) ?? asNum(r?.output_tokens);
  const rawTotal = asNum(r?.totalTokens) ?? asNum(r?.total_tokens);
  const rawCacheRead = asNum(r?.cachedReadTokens) ?? asNum(r?.cached_read_tokens);
  const rawCacheWrite = asNum(r?.cachedWriteTokens) ?? asNum(r?.cached_write_tokens);
  const reasoning = asNum(r?.thoughtTokens) ?? asNum(r?.thought_tokens) ?? asNum(r?.thinkingTokens) ?? asNum(r?.thinking_tokens);
  const fallbackCtx = typeof activeContextUsed === "number" && Number.isFinite(activeContextUsed) && activeContextUsed > 0 ? activeContextUsed : undefined;

  let inputTotal = rawInput ?? (rawTotal !== undefined && rawOutput !== undefined ? Math.max(0, rawTotal - rawOutput) : fallbackCtx);
  let cacheRead = rawCacheRead;
  let cacheWrite = rawCacheWrite;
  let noCache: number | undefined;
  const cachedSum = (cacheRead ?? 0) + (cacheWrite ?? 0);

  if (
    rawInput !== undefined &&
    cachedSum > 0 &&
    (rawInput < cachedSum ||
      (rawTotal !== undefined && rawOutput !== undefined && Math.abs(rawInput + cachedSum + rawOutput - rawTotal) < Math.abs(rawInput + rawOutput - rawTotal)) ||
      (fallbackCtx !== undefined && Math.abs(rawInput + cachedSum - fallbackCtx) < Math.abs(rawInput - fallbackCtx)))
  ) {
    noCache = rawInput;
    inputTotal = rawInput + cachedSum;
  } else if (inputTotal !== undefined) {
    cacheRead = rawCacheRead !== undefined ? Math.min(rawCacheRead, inputTotal) : undefined;
    cacheWrite = rawCacheWrite !== undefined ? Math.min(rawCacheWrite, Math.max(0, inputTotal - (cacheRead ?? 0))) : undefined;
    noCache = Math.max(0, inputTotal - (cacheRead ?? 0) - (cacheWrite ?? 0));
  }

  const outputTotal = rawOutput !== undefined && reasoning !== undefined && rawOutput < reasoning ? rawOutput + reasoning : rawOutput;
  const text = rawOutput !== undefined && reasoning !== undefined && rawOutput < reasoning
    ? rawOutput
    : outputTotal !== undefined
      ? Math.max(0, outputTotal - (reasoning ?? 0))
      : undefined;

  return {
    inputTokens: { total: inputTotal, noCache, cacheRead, cacheWrite },
    outputTokens: { total: outputTotal, text, reasoning },
  };
}

function extractDelegatedBackgroundChildIds(prompt: readonly any[]): string[] | undefined {
  const texts: string[] = [];
  for (const msg of extractTrailingUserMessages(prompt)) {
    if (!Array.isArray(msg?.content)) continue;
    for (const part of msg.content) {
      if (part?.type === "text" && typeof part.text === "string") {
        if (part.text) texts.push(part.text);
      } else if (part) {
        return undefined;
      }
    }
  }
  const combined = texts.join("\n").trim();
  if (!combined) return undefined;
  const ids: string[] = [];
  let lastIdx = 0;
  for (const match of combined.matchAll(/<background-result\b[^>]*\bkind="subagent"[^>]*\bsessionID="([^"]+)"[^>]*>[\s\S]*?<\/background-result>/g)) {
    if (combined.slice(lastIdx, match.index ?? 0).trim()) return undefined;
    const id = match[1]?.trim();
    if (!id) return undefined;
    ids.push(id);
    lastIdx = (match.index ?? 0) + match[0].length;
  }
  return ids.length > 0 && !combined.slice(lastIdx).trim() ? ids : undefined;
}

const isCodeModeToolName = (name: string): boolean => /^(?:mcp_)?code_execute$|opencode[_-]execute|opencode-code-mode/i.test(name);

/** Normalizes raw ACP and MCP tool names into concise OpenCode display names. */
export function normalizeToolDisplayName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return "tool";
  const lower = trimmed.toLowerCase();
  if (lower === "mcp_opencode-delegate_run") return "subagent";
  if (lower === "mcp_opencode-delegate_status") return "subagent_status";
  if (lower === "mcp_opencode-delegate_cancel") return "subagent_cancel";
  if (isCodeModeToolName(trimmed)) return "code_mode";
  if (lower.startsWith("mcp_")) {
    const rest = trimmed.slice(4);
    const sep = rest.indexOf("_");
    if (sep > 0 && sep < rest.length - 1) return `${rest.slice(0, sep)}:${rest.slice(sep + 1)}`;
  }
  return trimmed;
}

function deriveToolTitle(update: AcpSessionUpdate, fallbackName: string, isCodeMode = false): string {
  const raw = update.rawInput ?? update.args;
  const rawObj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
  const rawTitle = typeof update.title === "string" ? update.title.trim() : "";
  if (isCodeMode && (!rawTitle || /^(?:code|execute|code_mode|mcp_code_execute|Code Mode)$/i.test(rawTitle)) && typeof rawObj?.code === "string") {
    const firstComment = /^\s*\/\/\s*(.+)$/.exec(rawObj.code.trimStart().split(/\r?\n/, 1)[0] ?? "")?.[1]?.trim();
    if (firstComment) return scrubSecrets(firstComment).slice(0, 120);
    const calls = [...rawObj.code.matchAll(/\btools(?:\.([A-Za-z0-9_]+)|\[["']([A-Za-z0-9_.-]+)["']\])/g)]
      .map((m) => m[1] ?? m[2])
      .filter((v, i, arr) => v && arr.indexOf(v) === i)
      .slice(0, 4);
    if (calls.length < 4 && /\bsearch\s*\(/.test(rawObj.code) && !calls.includes("search")) calls.push("search");
    if (calls.length > 0) return calls.join(" + ");
  }
  if (rawTitle) return scrubSecrets(rawTitle).slice(0, 120);
  for (const key of ["CommandLine", "command", "TargetFile", "AbsolutePath", "path", "Query", "url"]) {
    const val = rawObj?.[key];
    if (typeof val === "string" && val.trim()) return scrubSecrets(val.trim()).slice(0, 120);
  }
  const firstLoc = Array.isArray(update.locations) ? (update.locations[0] as { path?: unknown } | undefined)?.path : undefined;
  return typeof firstLoc === "string" && firstLoc.trim() ? scrubSecrets(firstLoc.trim()).slice(0, 120) : fallbackName;
}

function normalizeToolInput(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  const out: Record<string, unknown> = { ...obj };
  if (out.command === undefined && obj.CommandLine !== undefined) out.command = obj.CommandLine;
  if (out.path === undefined) out.path = obj.Path ?? obj.TargetFile ?? obj.AbsolutePath;
  if (out.query === undefined && obj.Query !== undefined) out.query = obj.Query;
  if (out.url === undefined && obj.Url !== undefined) out.url = obj.Url;
  return out;
}

function unwrapStructuredToolOutput(value: unknown): unknown {
  let obj: Record<string, unknown> | undefined;
  if (typeof value === "string") {
    const t = value.trim();
    if (!t.startsWith("{") || !t.endsWith("}")) return value;
    try {
      const parsed = JSON.parse(t);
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
  const code = obj.exit_code ?? obj.exitCode;
  const exitSuffix = typeof code === "number" && Number.isFinite(code) && code !== 0 ? `\n[exit code: ${code}]` : "";
  if (typeof obj.output === "string") return `${obj.output.trimEnd()}${exitSuffix}`;
  if (typeof obj.stdout === "string" || typeof obj.stderr === "string") {
    const parts = [obj.stdout, obj.stderr].filter((s): s is string => typeof s === "string" && s.trimEnd().length > 0).map((s) => s.trimEnd());
    return `${parts.join("\n")}${exitSuffix}`;
  }
  return value;
}

function extractToolContentText(update: AcpSessionUpdate): unknown {
  if (update.rawOutput !== undefined) return unwrapStructuredToolOutput(update.rawOutput);
  if (Array.isArray(update.content)) {
    const texts = (update.content as any[]).map((block) => {
      if (block?.type === "text" && typeof block.text === "string") return block.text;
      if (block?.content?.type === "text" && typeof block.content.text === "string") return block.content.text;
      if (block?.type === "diff") {
        const file = block.path ? String(block.path) : "(file)";
        const diffLines = (txt: unknown, prefix: string) =>
          typeof txt === "string" ? txt.split(/\r?\n/).map((l) => `${prefix} ${l}`).join("\n") : "";
        return [`--- ${file}`, `+++ ${file}`, diffLines(block.oldText, "-"), diffLines(block.newText, "+")].filter(Boolean).join("\n");
      }
      return JSON.stringify(block);
    });
    if (texts.length === 1) return unwrapStructuredToolOutput(texts[0]);
    if (texts.length > 1) {
      return texts.map((t) => {
        const u = unwrapStructuredToolOutput(t);
        return typeof u === "string" ? u : JSON.stringify(u);
      }).join("\n");
    }
  }
  return { status: update.status ?? "completed", title: update.title };
}

/** ACP session bridge for Antigravity without outer system prompt injection. */
export class AgySessionBridge {
  private sessions = new Map<string, BridgeSession>();
  private catalog: readonly AcpDiscoveredModel[] = FALLBACK_MODELS;
  private cooldownsByBucket = new Map<CooldownBucket, { until: number; reason: string }>();
  private cooldownLoaded = false;
  private disposed = false;
  private activeProcs = new Set<AcpProcess>();
  private intentionallyDisposed = new WeakSet<AcpProcess>();
  private reaperTimer?: ReturnType<typeof setInterval>;
  private pendingCommandReplies = new Map<string, string>();
  private codeModeWarning?: string;
  private delegateWarning?: string;
  private forwardedMcpNames: string[] = [];
  private lastKnownCommandCount?: number;
  private readonly bridgeOptions: AgyBridgeOptions;
  private readonly codeModeHost?: CodeModeHost;
  private readonly idleTimeoutMs: number;
  private createProcFn: (options: AcpProcessOptions) => AcpProcess;

  constructor(
    private readonly ctx: BridgeContext,
    private readonly defaultCwd: string,
    options?: AgyBridgeOptions & { readonly createProc?: (options: AcpProcessOptions) => AcpProcess },
  ) {
    this.bridgeOptions = options ?? {};
    if (options?.codeMode?.enabled !== false) {
      this.codeModeHost = new CodeModeHost(defaultCwd, options?.codeMode, () => this.bridgeOptions.getOpenCodeMcpServers?.() ?? []);
    }
    this.delegateWarning = options?.delegateWarning;
    this.idleTimeoutMs = options?.idleTimeoutMs ?? 15 * 60_000;
    this.createProcFn = options?.createProc ?? ((opts) => new AcpProcess(opts));
    if (this.idleTimeoutMs > 0) {
      this.reaperTimer = setInterval(() => void this.reapIdleSessions(), Math.min(this.idleTimeoutMs, 60_000));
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
    this.getOrCreateSession(sessionID).agent = agent || "build";
  }

  private getOrCreateSession(sessionID: string): BridgeSession {
    let s = this.sessions.get(sessionID);
    if (!s) {
      s = { sessionID, cwd: this.defaultCwd, agent: "build", lastActivityAt: Date.now(), lastError: null };
      this.sessions.set(sessionID, s);
    }
    return s;
  }

  private isDelegateBrokerEnabled(): boolean {
    return Boolean(this.bridgeOptions.delegateBroker?.isEnabled);
  }

  private async revokeSessionCapabilities(sessionID: string): Promise<void> {
    await this.codeModeHost?.revokeSession(sessionID).catch(() => {});
    await this.bridgeOptions.delegateBroker?.revokeSession(sessionID).catch(() => {});
  }

  private async clearSessionProc(
    s: BridgeSession,
    proc: AcpProcess | undefined,
    opts?: { readonly graceMs?: number; readonly closeAcpId?: string; readonly disposeProc?: boolean },
  ): Promise<void> {
    if (!proc || s.proc === proc) {
      s.proc = undefined;
      s.acpSessionId = undefined;
      s.lastModelId = undefined;
      s.delegateAttached = undefined;
    }
    if (!proc) return;
    this.intentionallyDisposed.add(proc);
    this.activeProcs.delete(proc);
    if (opts?.closeAcpId) await proc.closeSession(opts.closeAcpId);
    if (opts?.disposeProc !== false) await proc.dispose(opts?.graceMs).catch(() => {});
  }

  private async buildMcpServers(
    sessionID: string,
    cwd: string,
    includeDelegate = true,
  ): Promise<{ readonly servers: AcpMcpServer[]; readonly delegateWarning?: string }> {
    const servers: AcpMcpServer[] = [];
    let delegateWarning = this.bridgeOptions.delegateWarning;
    if (this.codeModeHost) {
      try {
        const server = await this.codeModeHost.buildMcpServer(sessionID, cwd);
        this.codeModeWarning = undefined;
        if (server) servers.push(server);
      } catch (error) {
        this.codeModeWarning = error instanceof Error ? error.message : String(error);
        await this.codeModeHost.revokeSession(sessionID).catch(() => {});
      }
    }
    if (this.bridgeOptions.delegateBroker) {
      if (includeDelegate) {
        try {
          const server = await this.bridgeOptions.delegateBroker.buildMcpServer(sessionID, cwd);
          delegateWarning = undefined;
          if (server) servers.push(server);
        } catch (error) {
          delegateWarning = error instanceof Error ? error.message : String(error);
          await this.bridgeOptions.delegateBroker.revokeSession(sessionID).catch(() => {});
        }
      } else {
        delegateWarning = undefined;
        await this.bridgeOptions.delegateBroker.revokeSession(sessionID).catch(() => {});
      }
    }
    if (this.bridgeOptions.getOpenCodeMcpServers) {
      const forwarded = buildForwardedMcpServers(this.bridgeOptions.getOpenCodeMcpServers(), this.bridgeOptions.mcpForward);
      servers.push(...forwarded.servers);
      this.forwardedMcpNames = forwarded.names;
    } else {
      this.forwardedMcpNames = [];
    }
    return { servers, delegateWarning };
  }

  getStatusSummary(sessionID?: string): string {
    const diag = this.codeModeHost?.getDiagnostics();
    const codeModeStatus = !this.codeModeHost
      ? "disabled"
      : this.codeModeWarning
        ? `unavailable (${this.codeModeWarning})`
        : `enabled (HTTP MCP, read-only; proxied MCP: ${this.codeModeHost.getProxiedMcpNames().join(", ") || "none"}; live MCPs: ${diag?.connectedMcps.length ?? 0}, active runs: ${diag?.activeExecutions ?? 0})`;
    const forwardedNames =
      this.forwardedMcpNames.length > 0
        ? this.forwardedMcpNames
        : this.bridgeOptions.getOpenCodeMcpServers
          ? buildForwardedMcpServers(this.bridgeOptions.getOpenCodeMcpServers(), this.bridgeOptions.mcpForward).names
          : [];
    const lines = [
      `opencode-agy-client status: ${this.sessions.size} tracked session(s), ${this.activeProcs.size} live ACP process(es), ${this.catalog.length} model(s).`,
      `Code Mode: ${codeModeStatus}.`,
      `Delegation: ${this.delegateWarning ? `unavailable (${this.delegateWarning})` : this.bridgeOptions.delegateBroker ? this.bridgeOptions.delegateBroker.getStatusSummary() : "disabled"}.`,
      `Forwarded MCP: ${forwardedNames.length > 0 ? forwardedNames.join(", ") : "disabled"}.`,
      ...(typeof this.lastKnownCommandCount === "number" ? [`ACP native commands: ${this.lastKnownCommandCount} discovered.`] : []),
    ];
    const target = sessionID ? this.sessions.get(sessionID) : this.sessions.size === 1 ? [...this.sessions.values()][0] : undefined;
    if (target) {
      const parts = [`Session ${target.sessionID}`, `agent: ${target.agent}`, `model: ${target.lastModelId ?? "unknown"}`];
      if (target.delegateAttached === false && this.isDelegateBrokerEnabled()) parts.push("delegation: omitted (orchestrator)");
      if (typeof target.lastContextUsed === "number") {
        parts.push(
          typeof target.lastContextSize === "number" && target.lastContextSize > 0
            ? `context: ${target.lastContextUsed.toLocaleString("en-US")} / ${target.lastContextSize.toLocaleString("en-US")} (${Math.round((target.lastContextUsed / target.lastContextSize) * 100)}%)`
            : `context: ${target.lastContextUsed.toLocaleString("en-US")} tokens`,
        );
      }
      lines.push(`${parts.join(", ")}.`);
    }
    const now = Date.now();
    for (const bucket of COOLDOWN_BUCKETS) {
      const c = this.cooldownsByBucket.get(bucket);
      if (c && c.until > now) lines.push(`cooldown[${bucket}]: ${Math.ceil((c.until - now) / 1000)}s remaining (${c.reason})`);
    }
    return lines.join("\n");
  }

  private async loadPersistedCooldown(): Promise<void> {
    if (this.cooldownLoaded) return;
    this.cooldownLoaded = true;
    try {
      const raw = (await this.ctx.storage.get(COOLDOWN_STORAGE_KEY)) as Record<string, { until?: unknown; reason?: unknown }> | undefined;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      const now = Date.now();
      for (const bucket of COOLDOWN_BUCKETS) {
        const val = raw[bucket];
        if (val && typeof val.until === "number" && val.until > now) {
          this.cooldownsByBucket.set(bucket, { until: val.until, reason: typeof val.reason === "string" ? val.reason : "upstream error" });
        }
      }
    } catch {}
  }

  private tripCircuitBreaker(reason: string, bucket: CooldownBucket): { until: number; reason: string } {
    const now = Date.now();
    const until = now + 60_000;
    const trimmed = reason.trim().slice(0, 180);
    this.cooldownsByBucket.set(bucket, { until, reason: trimmed });
    const snapshot: Partial<Record<CooldownBucket, { until: number; reason: string }>> = {};
    for (const [k, v] of this.cooldownsByBucket) {
      if (v.until > now) snapshot[k] = v;
      else this.cooldownsByBucket.delete(k);
    }
    void this.ctx.storage.set(COOLDOWN_STORAGE_KEY, snapshot).catch(() => {});
    return { until, reason: trimmed };
  }

  private cooldownForModel(modelID: string): { until: number; reason: string } | undefined {
    const now = Date.now();
    const g = this.cooldownsByBucket.get("global");
    if (g && g.until > now) return g;
    const b = this.cooldownsByBucket.get(quotaBucketForModel(modelID));
    return b && b.until > now ? b : undefined;
  }

  private async ensureAcpSession(
    s: BridgeSession,
    targetModelId?: string,
  ): Promise<{ proc: AcpProcess; acpSessionId: string; sessionState: "live" | "resumed" | "fresh" }> {
    for (;;) {
      if (this.disposed) throw new Error("Antigravity thin plugin was disposed");
      while (s.startLock) await s.startLock;
      if (this.disposed) throw new Error("Antigravity thin plugin was disposed");

      const knownModelId = targetModelId ?? s.lastModelId;
      const wantDelegateKnown = knownModelId !== undefined ? this.isDelegateBrokerEnabled() && !isOrchestratorModel(knownModelId) : undefined;
      if (s.proc && !s.proc.isClosed && s.acpSessionId && (wantDelegateKnown === undefined || s.delegateAttached === wantDelegateKnown)) {
        return { proc: s.proc, acpSessionId: s.acpSessionId, sessionState: "live" };
      }

      let sessionState: "resumed" | "fresh" = "fresh";
      const startPromise = (async () => {
        let sessionInfoModelId: string | undefined;
        try {
          const info = await this.ctx.session.get({ sessionID: s.sessionID });
          const dir = info?.location?.directory ?? info?.directory;
          if (typeof dir === "string" && dir) s.cwd = dir;
          const rawModel = info?.model?.id ?? info?.model?.modelID;
          if (typeof rawModel === "string" && rawModel.trim()) sessionInfoModelId = rawModel.trim();
        } catch {}

        if (s.proc && !s.proc.isClosed && wantDelegateKnown !== undefined && s.delegateAttached !== wantDelegateKnown) {
          await this.disposeSessionProcess(s.sessionID).catch(() => {});
        }
        const includeDelegate = this.isDelegateBrokerEnabled() && !isOrchestratorModel(knownModelId ?? sessionInfoModelId);

        let disposedByBridge = false;
        let proc: AcpProcess;
        try {
          const mcp = await this.buildMcpServers(s.sessionID, s.cwd, includeDelegate);
          s.delegateWarning = mcp.delegateWarning;
          proc = this.createProcFn({
            cwd: s.cwd,
            authMethod: this.bridgeOptions.authMethod,
            mcpServers: mcp.servers,
            onUpdate: (_sid, update) => this.handleAcpUpdate(s, update),
            onPermissionRequest: (params) => this.handlePermissionRequest(s, params),
            onExit: (code, signal, tail) => this.handleProcExit(s, proc, code, signal, tail, disposedByBridge),
          });
        } catch (err) {
          await this.revokeSessionCapabilities(s.sessionID);
          throw err;
        }
        this.activeProcs.add(proc);

        try {
          const initRes = await proc.initialize();
          s.supportsEmbeddedContext = Boolean(initRes?.agentCapabilities?.promptCapabilities?.embeddedContext);
          const authed = await proc.authenticateIfConfigured(this.bridgeOptions.authMethod);
          const storedId = await this.ctx.storage.get(`${STORAGE_KEY_PREFIX}${s.sessionID}`).catch(() => undefined);
          let res: any;
          let resumeFailed = false;
          if (typeof storedId === "string" && storedId) {
            try {
              res = await proc.withAuthRetry(() => proc.resumeSession(storedId, s.cwd), authed);
            } catch {
              res = undefined;
              resumeFailed = true;
            }
            if (res?.sessionId) sessionState = "resumed";
          }
          if (!res?.sessionId) {
            res = await proc.withAuthRetry(() => proc.newSession(s.cwd), authed);
            sessionState = "fresh";
          }
          if (this.disposed) throw new Error("Antigravity thin plugin was disposed");
          s.proc = proc;
          s.acpSessionId = String(res.sessionId);
          s.delegateAttached = includeDelegate;
          s.lastActivityAt = Date.now();
          if (resumeFailed) s.resumeFallbackWarning = "Previous Antigravity ACP session could not be resumed; started a fresh session.";
          const currentModelId = res?.models?.currentModelId;
          s.lastModelId = typeof currentModelId === "string" && currentModelId.trim() ? currentModelId.trim() : undefined;
          s.lastError = null;
          await this.ctx.storage.set(`${STORAGE_KEY_PREFIX}${s.sessionID}`, s.acpSessionId).catch(() => {});

          if (res?.models?.availableModels?.length || res?.configOptions?.length) {
            const live = buildModelCatalog(res);
            if (live.length > 0 && JSON.stringify(live) !== JSON.stringify(this.catalog)) {
              this.catalog = live;
              void this.ctx.provider.reload().catch(() => {});
            }
          }
        } catch (err) {
          disposedByBridge = true;
          await this.revokeSessionCapabilities(s.sessionID);
          await this.clearSessionProc(s, proc);
          throw err;
        }
      })();

      s.startLock = startPromise.finally(() => {
        s.startLock = undefined;
      });
      await s.startLock;
      if (!s.proc || !s.acpSessionId) throw new Error("Failed to establish Antigravity ACP session");
      if (wantDelegateKnown !== undefined && s.delegateAttached !== wantDelegateKnown) continue;
      return { proc: s.proc, acpSessionId: s.acpSessionId, sessionState };
    }
  }

  private async handlePermissionRequest(s: BridgeSession, params: AcpPermissionRequestParams): Promise<AcpPermissionOutcome> {
    const opts = params.options ?? [];
    const allowOpt = opts.find((o) => o.kind === "allow_once") ?? opts.find((o) => o.kind === "allow_always") ?? opts.find((o) => o.optionId.toLowerCase().includes("allow"));
    const denyOpt = opts.find((o) => o.kind === "reject_once") ?? opts.find((o) => o.kind === "reject_always") ?? opts.find((o) => /reject|deny/i.test(o.optionId));

    const toolName = String(params.toolCall?.name ?? params.toolCall?.kind ?? "unknown");
    const rawKind = String(params.toolCall?.kind ?? "").toLowerCase();
    const codeMode = isCodeModeToolName(toolName);
    const kindMap: Record<string, string> = { read: "read", search: "read", edit: "edit", delete: "edit", move: "edit", execute: "shell", fetch: "webfetch" };
    const mappedAction = codeMode ? "antigravity.opencode_execute" : kindMap[rawKind] ?? `antigravity.${params.toolCall?.kind ?? toolName}`;

    const title = String(params.toolCall?.title ?? toolName);
    const resources: string[] = [];
    if (codeMode) {
      resources.push(s.cwd);
    } else {
      for (const loc of Array.isArray(params.toolCall?.locations) ? params.toolCall.locations : []) {
        if (loc?.path) resources.push(loc.path);
      }
      const rawObj = params.toolCall?.rawInput as Record<string, unknown> | undefined;
      const cmd = rawKind === "execute" && rawObj && typeof rawObj === "object" ? rawObj.CommandLine ?? rawObj.command : undefined;
      if (typeof cmd === "string" && cmd.trim()) resources.push(cmd.trim());
    }
    if (resources.length === 0) resources.push(title);

    try {
      await this.ctx.permission.assert({
        sessionID: s.sessionID,
        agent: s.agent,
        action: mappedAction,
        resources,
        metadata: { tool: toolName, title, ...(codeMode ? { readOnly: true, network: true } : { rawInput: params.toolCall?.rawInput }) },
      });
      return allowOpt ? { outcome: "selected", optionId: allowOpt.optionId } : { outcome: "cancelled" };
    } catch {
      return denyOpt ? { outcome: "selected", optionId: denyOpt.optionId } : { outcome: "cancelled" };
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
    if (disposedByBridge || this.disposed || this.intentionallyDisposed.has(proc) || (s.proc && s.proc !== proc)) return;
    s.lastError = `agy acp exited (code=${code}, signal=${signal})${tail ? `: ${tail.split("\n").at(-1)}` : ""}`;
    this.clearSessionFields(s, proc);
    void this.revokeSessionCapabilities(s.sessionID);
    if (s.activeTurn) {
      this.finishControllerWithError(s.activeTurn, new Error(s.lastError));
      s.activeTurn = undefined;
    }
  }

  private clearSessionFields(s: BridgeSession, proc?: AcpProcess): void {
    if (!proc || s.proc === proc) {
      s.proc = undefined;
      s.acpSessionId = undefined;
      s.lastModelId = undefined;
      s.delegateAttached = undefined;
    }
  }

  private async rejectPendingPermissions(sessionID: string, reason: string): Promise<void> {
    if (typeof this.ctx.permission?.list !== "function" || typeof this.ctx.permission?.reply !== "function") return;
    try {
      const pending = await this.ctx.permission.list({ sessionID });
      for (const req of Array.isArray(pending) ? pending : []) {
        if (req?.id) await this.ctx.permission.reply({ sessionID, requestID: req.id, decision: "reject", message: reason }).catch(() => {});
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
    if (s.proc && !s.proc.isClosed && s.acpSessionId) s.proc.notifyCancel(s.acpSessionId);
    this.closeOpenBlocks(turn);
    this.finishControllerWithError(turn, new Error(reason));
    if (promptPromise) {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        promptPromise.then(() => { settled = true; }, () => { settled = true; }),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, 2_000); }),
      ]);
      if (timer) clearTimeout(timer);
      if (!settled && activeProc && s.proc === activeProc) await this.clearSessionProc(s, activeProc);
    }
  }

  async compactSession(sessionID: string): Promise<{ compacted: boolean; summary: string }> {
    if (this.disposed || !sessionID) return { compacted: false, summary: "" };
    await this.loadPersistedCooldown();
    const g = this.cooldownsByBucket.get("global");
    if (g && g.until > Date.now()) return { compacted: false, summary: "" };
    const existing = this.sessions.get(sessionID);
    const hasAcpId =
      Boolean(existing?.acpSessionId) ||
      typeof (await this.ctx.storage.get(`${STORAGE_KEY_PREFIX}${sessionID}`).catch(() => undefined)) === "string";
    if (!hasAcpId) return { compacted: false, summary: "" };
    const s = this.getOrCreateSession(sessionID);
    if (s.activeTurn) return { compacted: false, summary: "" };
    try {
      const { proc, acpSessionId } = await this.ensureAcpSession(s);
      if (s.availableCommands && !s.availableCommands.has("compact")) return { compacted: false, summary: "" };
      const capture: string[] = [];
      s.compactCapture = capture;
      try {
        await proc.prompt(acpSessionId, [{ type: "text", text: "/compact" }]);
      } finally {
        if (s.compactCapture === capture) s.compactCapture = undefined;
      }
      const summary = capture.join("").trim();
      if (summary && ACP_STREAM_API_ERROR_NOTICE_PATTERN.test(summary)) return { compacted: false, summary: "" };
      return { compacted: true, summary: summary || "Antigravity natively compacted the ACP session." };
    } catch {
      return { compacted: false, summary: "" };
    }
  }

  markRevertStaged(sessionID: string, staged: boolean): void {
    if (!sessionID) return;
    if (staged) this.getOrCreateSession(sessionID).revertStaged = true;
    else {
      const s = this.sessions.get(sessionID);
      if (s) s.revertStaged = false;
    }
  }

  async resetSession(sessionID: string, options?: { readonly cwd?: string; readonly reason?: string }): Promise<void> {
    await this.handleInterrupt(sessionID, options?.reason ?? "Session reset");
    await this.revokeSessionCapabilities(sessionID);
    const s = this.sessions.get(sessionID);
    if (s) {
      if (options?.cwd) s.cwd = options.cwd;
      await this.clearSessionProc(s, s.proc, { closeAcpId: s.acpSessionId });
      Object.assign(s, {
        availableCommands: undefined,
        lastTitleSent: undefined,
        userRenamedTitle: undefined,
        resumeFallbackWarning: undefined,
        delegateWarning: undefined,
        compactCapture: undefined,
        revertStaged: false,
        lastContextUsed: undefined,
        lastContextSize: undefined,
        lastError: null,
      });
    }
    await this.ctx.storage.remove(`${STORAGE_KEY_PREFIX}${sessionID}`).catch(() => {});
  }

  async disposeSessionProcess(sessionID: string): Promise<void> {
    await this.handleInterrupt(sessionID, "Session paused");
    await this.revokeSessionCapabilities(sessionID);
    const s = this.sessions.get(sessionID);
    if (s?.proc) await this.clearSessionProc(s, s.proc);
  }

  private async reapIdleSessions(): Promise<void> {
    if (this.disposed || this.idleTimeoutMs <= 0) return;
    const now = Date.now();
    for (const s of this.sessions.values()) {
      if (
        !s.activeTurn &&
        !s.startLock &&
        s.proc &&
        !this.bridgeOptions.delegateBroker?.hasActiveRuns(s.sessionID) &&
        now - s.lastActivityAt >= this.idleTimeoutMs
      ) {
        await this.disposeSessionProcess(s.sessionID).catch(() => {});
      }
    }
  }

  handleSessionRenamed(sessionID: string, title?: string): void {
    if (typeof title !== "string" || !title.trim()) return;
    const s = this.sessions.get(sessionID);
    if (s && s.lastTitleSent !== title.trim()) s.userRenamedTitle = title.trim();
  }

  async handleSessionMoved(sessionID: string, newDirectory?: string): Promise<void> {
    if (!newDirectory) return;
    const s = this.sessions.get(sessionID);
    if (!s || s.cwd !== newDirectory) await this.resetSession(sessionID, { cwd: newDirectory, reason: "Session moved" });
  }

  setPendingCommandReply(sessionID: string, text: string): void {
    if (sessionID) this.pendingCommandReplies.set(sessionID, text);
  }

  consumePendingCommandReply(sessionID: string): string | undefined {
    const reply = this.pendingCommandReplies.get(sessionID);
    if (reply !== undefined) this.pendingCommandReplies.delete(sessionID);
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
    const sessionIds = [...this.sessions.keys()];
    const jobs: Promise<void>[] = [];
    for (const s of this.sessions.values()) {
      if (s.activeTurn) this.emitFinishTurn(s, s.activeTurn, "plugin_unloaded", "stop", true, "Plugin unloaded; Antigravity session stopped.");
      if (s.proc) {
        const { proc, acpSessionId: sid } = s;
        if (!proc.isClosed && sid) proc.notifyCancel(sid);
        jobs.push(this.clearSessionProc(s, proc));
      }
    }
    for (const proc of this.activeProcs) {
      this.intentionallyDisposed.add(proc);
      jobs.push(proc.dispose().catch(() => {}));
    }
    await Promise.allSettled(jobs);
    await Promise.allSettled(sessionIds.map((sid) => this.bridgeOptions.delegateBroker?.revokeSession(sid)));
    await this.codeModeHost?.dispose().catch(() => {});
    this.activeProcs.clear();
    this.sessions.clear();
  }

  private emitPart(turn: ActiveTurn, part: any): void {
    try {
      turn.controller?.enqueue(part);
    } catch {}
  }

  private detachController(turn: ActiveTurn): ReadableStreamDefaultController<any> | undefined {
    const ctrl = turn.controller;
    turn.controller = undefined;
    turn.controllerCleanup?.();
    turn.controllerCleanup = undefined;
    return ctrl;
  }

  private closeOpenBlocks(turn: ActiveTurn, only?: "reasoning" | "text"): void {
    const acpMeta = { [ACP_PROVIDER_ID]: { acp: true } };
    if (only !== "text" && turn.openReasoningId) {
      this.emitPart(turn, { type: "reasoning-end", id: turn.openReasoningId, providerMetadata: acpMeta });
      turn.openReasoningId = undefined;
    }
    if (only !== "reasoning" && turn.openTextId) {
      this.emitPart(turn, { type: "text-end", id: turn.openTextId, providerMetadata: acpMeta });
      turn.openTextId = undefined;
    }
  }

  private finishControllerWithError(turn: ActiveTurn, error: Error): void {
    const ctrl = this.detachController(turn);
    if (!ctrl) return;
    try {
      ctrl.enqueue({ type: "error", error });
      ctrl.close();
    } catch {}
  }

  private emitFinishTurn(
    s: BridgeSession,
    turn: ActiveTurn,
    rawFinish: string,
    unified: "stop" | "length",
    local: boolean,
    text?: string,
  ): void {
    this.closeOpenBlocks(turn);
    for (const [toolCallId, state] of turn.activeNativeTools) {
      this.emitPart(turn, {
        type: "tool-result",
        toolCallId,
        toolName: state.displayName,
        result: { status: "unknown", message: "ACP did not report a final status for this tool call." },
        isError: true,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      });
    }
    turn.activeNativeTools.clear();
    const meta = { providerMetadata: { [ACP_PROVIDER_ID]: local ? { localStatus: true } : { acp: true } } };
    if (text !== undefined) {
      const id = `t_${++turn.partSeq}`;
      this.emitPart(turn, { type: "text-start", id, ...meta });
      this.emitPart(turn, { type: "text-delta", id, delta: text });
      this.emitPart(turn, { type: "text-end", id, ...meta });
    }
    this.emitPart(turn, {
      type: "finish",
      finishReason: { unified, raw: rawFinish },
      usage: buildUsage(turn.promptResult?.usage, s.lastContextUsed),
      ...meta,
    });
    try {
      this.detachController(turn)?.close();
    } catch {}
    if (s.activeTurn === turn) s.activeTurn = undefined;
  }

  private handleUpstreamApiError(
    s: BridgeSession,
    turn: ActiveTurn,
    errorText: string,
    proc: AcpProcess | undefined,
    acpSessionId: string | undefined,
    fallbackModelID: string,
    fromStreamNotice: boolean,
  ): void {
    turn.abortedOnApiError = true;
    if (isGlobalBreakerError(errorText)) {
      s.lastError = this.tripCircuitBreaker(errorText, "global").reason;
      void this.ctx.storage.remove(`${STORAGE_KEY_PREFIX}${s.sessionID}`).catch(() => {});
      if (proc && !proc.isClosed && acpSessionId) proc.notifyCancel(acpSessionId);
      void this.clearSessionProc(s, proc, { graceMs: 0 });
      s.lastModelId = undefined;
      const prefix = fromStreamNotice ? "Antigravity halted immediately after upstream error to avoid retry loops:" : "Antigravity halted after upstream error:";
      this.emitFinishTurn(s, turn, "api_error_halted", "stop", true, `${prefix}\n${errorText.trim()}`);
      return;
    }
    const bucket = quotaBucketForModel(turn.modelID || s.lastModelId || fallbackModelID);
    s.lastError = this.tripCircuitBreaker(errorText, bucket).reason;
    if (proc && !proc.isClosed && acpSessionId) proc.notifyCancel(acpSessionId);
    const prefix = fromStreamNotice ? `Antigravity halted this turn on a ${bucket} quota error (60s cooldown):` : "Antigravity halted on quota error (60s cooldown):";
    this.emitFinishTurn(s, turn, "quota_cooldown", "stop", true, `${prefix}\n${errorText.trim()}`);
  }

  private handleAcpUpdate(s: BridgeSession, update: AcpSessionUpdate): void {
    s.lastActivityAt = Date.now();
    const kind = update.sessionUpdate;
    if (kind === "session_info_update" && typeof update.title === "string" && update.title.trim()) {
      const title = update.title.trim();
      if (!s.userRenamedTitle && s.lastTitleSent !== title && this.ctx.session.update) {
        s.lastTitleSent = title;
        void this.ctx.session.update({ sessionID: s.sessionID, title }).catch(() => {});
      }
      return;
    }
    if (kind === "available_commands_update" && Array.isArray((update as any).availableCommands)) {
      s.availableCommands = new Set((update as any).availableCommands.map((c: any) => String(c?.name ?? "").trim()).filter(Boolean));
      this.lastKnownCommandCount = s.availableCommands.size;
      return;
    }
    if (kind === "usage_update") {
      if (typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0) s.lastContextUsed = update.used;
      if (typeof update.size === "number" && Number.isFinite(update.size) && update.size > 0) s.lastContextSize = update.size;
      return;
    }
    if (!s.activeTurn && s.compactCapture && kind === "agent_message_chunk") {
      const text = (update.content as any)?.text;
      if (typeof text === "string" && text) s.compactCapture.push(text);
      return;
    }

    const turn = s.activeTurn;
    if (!turn || turn.abortedOnApiError) return;
    const acpMeta = { [ACP_PROVIDER_ID]: { acp: true } };

    if (kind === "agent_thought_chunk" || kind === "agent_message_chunk") {
      const text = (update.content as any)?.text;
      if (typeof text !== "string" || !text) return;
      if (kind === "agent_message_chunk" && !turn.hasStreamedContent && ACP_STREAM_API_ERROR_NOTICE_PATTERN.test(text)) {
        return this.handleUpstreamApiError(s, turn, text, s.proc, s.acpSessionId, "", true);
      }
      turn.hasStreamedContent = true;
      if (kind === "agent_thought_chunk") {
        this.closeOpenBlocks(turn, "text");
        if (!turn.openReasoningId) {
          turn.openReasoningId = `r_${++turn.partSeq}`;
          this.emitPart(turn, { type: "reasoning-start", id: turn.openReasoningId, providerMetadata: acpMeta });
        }
        this.emitPart(turn, { type: "reasoning-delta", id: turn.openReasoningId, delta: text });
      } else {
        this.closeOpenBlocks(turn, "reasoning");
        if (!turn.openTextId) {
          turn.openTextId = `t_${++turn.partSeq}`;
          this.emitPart(turn, { type: "text-start", id: turn.openTextId, providerMetadata: acpMeta });
        }
        this.emitPart(turn, { type: "text-delta", id: turn.openTextId, delta: text });
      }
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const callId = String(update.toolCallId ?? "");
      if (!callId) return;
      const status = String(update.status ?? "");
      const terminal = status === "completed" || status === "failed" || status === "error" || status === "cancelled";
      let toolState = turn.activeNativeTools.get(callId);
      if (toolState === undefined) {
        if (kind !== "tool_call") return;
        turn.hasStreamedContent = true;
        const rawName = String(update.name ?? update.kind ?? "tool");
        this.closeOpenBlocks(turn);
        const isCodeMode = isCodeModeToolName(rawName);
        const displayName = normalizeToolDisplayName(rawName);
        const title = deriveToolTitle(update, displayName, isCodeMode);
        toolState = { displayName, isCodeMode, title, chunks: [], chunkChars: 0 };
        turn.activeNativeTools.set(callId, toolState);
        const rawJsonInput = JSON.stringify(normalizeToolInput(update.rawInput ?? update.args ?? {}));
        const jsonInput = isCodeMode ? scrubSecrets(rawJsonInput).slice(0, 8_000) : rawJsonInput;
        this.emitPart(turn, { type: "tool-input-start", id: callId, toolName: displayName, providerExecuted: true, ...(title ? { title } : {}) });
        this.emitPart(turn, { type: "tool-input-delta", id: callId, delta: jsonInput });
        this.emitPart(turn, { type: "tool-input-end", id: callId });
        this.emitPart(turn, { type: "tool-call", toolCallId: callId, toolName: displayName, input: jsonInput, providerExecuted: true, dynamic: true, providerMetadata: acpMeta });
      } else {
        if (typeof update.title === "string" && update.title.trim()) toolState.title = scrubSecrets(update.title.trim()).slice(0, 120);
        if (!terminal && Array.isArray(update.content) && update.content.length > 0 && toolState.chunkChars < 65_536) {
          const chunk = extractToolContentText({ ...update, rawOutput: undefined });
          const str = typeof chunk === "string" ? chunk : JSON.stringify(chunk);
          if (str) {
            const capped = str.slice(0, 65_536 - toolState.chunkChars);
            toolState.chunks.push(capped);
            toolState.chunkChars += capped.length;
          }
        }
      }
      if (terminal) {
        turn.activeNativeTools.delete(callId);
        const hasDirect = update.rawOutput !== undefined || (Array.isArray(update.content) && update.content.length > 0);
        const rawPayload = hasDirect ? extractToolContentText(update) : toolState.chunks.length > 0 ? toolState.chunks.join("\n") : { status, title: toolState.title ?? update.title };
        const resultPayload = toolState.isCodeMode
          ? scrubSecrets(typeof rawPayload === "string" ? rawPayload : (JSON.stringify(rawPayload) ?? "")).slice(0, 65_536)
          : rawPayload;
        this.emitPart(turn, { type: "tool-result", toolCallId: callId, toolName: toolState.displayName, result: (resultPayload ?? { status }) as any, isError: status !== "completed", providerMetadata: acpMeta });
      }
    }
  }

  private immediateStream(rawFinish: string, text?: string, contextUsed?: number): ReadableStream<any> {
    const meta = { providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } } };
    return new ReadableStream({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] });
        if (text !== undefined) {
          controller.enqueue({ type: "text-start", id: "t_1", ...meta });
          controller.enqueue({ type: "text-delta", id: "t_1", delta: text });
          controller.enqueue({ type: "text-end", id: "t_1", ...meta });
        }
        controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: rawFinish }, usage: buildUsage(undefined, contextUsed), ...meta });
        controller.close();
      },
    });
  }

  private async inspectExternalHistory(
    sessionID: string,
    prompt: readonly any[],
  ): Promise<{ hasExternalHistory: boolean; trailingExternalAssistantCount: number; contextList?: ReadonlyArray<any> }> {
    if (!hasNonAcpAssistantHistory(prompt)) return { hasExternalHistory: false, trailingExternalAssistantCount: 0 };
    let contextList: ReadonlyArray<any> | undefined;
    if (typeof this.ctx.session?.context === "function") {
      try {
        const raw = await this.ctx.session.context({ sessionID });
        const list = Array.isArray(raw) ? raw : Array.isArray((raw as any)?.data) ? (raw as any).data : undefined;
        if (list) {
          contextList = list;
          const assistants = list.filter((m: any) => m?.type === "assistant" && m.native?.localStatus !== true);
          if (assistants.length > 0) {
            const isAgy = (m: any) => m.native?.acp === true || m.model?.providerID === ACP_PROVIDER_ID;
            if (!assistants.some((m: any) => !isAgy(m))) return { hasExternalHistory: false, trailingExternalAssistantCount: 0, contextList };
            let count = 0;
            for (let i = assistants.length - 1; i >= 0 && !isAgy(assistants[i]); i--) count++;
            return { hasExternalHistory: true, trailingExternalAssistantCount: count, contextList };
          }
        }
      } catch {}
    }
    const prior = extractPriorPromptMessages(prompt);
    let count = 0;
    for (let i = prior.length - 1; i >= 0; i--) {
      const msg = prior[i];
      if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content) || msg.content.length === 0) continue;
      if (msg.providerMetadata?.[ACP_PROVIDER_ID]?.localStatus === true || msg.content.some((p: any) => p?.providerMetadata?.[ACP_PROVIDER_ID]?.localStatus === true)) continue;
      if (hasNonAcpAssistantHistory([msg])) count++;
      else break;
    }
    return { hasExternalHistory: true, trailingExternalAssistantCount: count, contextList };
  }

  private async loadPriorMessagesFromContext(sessionID: string, preloadedList?: ReadonlyArray<any>): Promise<any[]> {
    let list = preloadedList;
    if (!list) {
      if (typeof this.ctx.session?.context !== "function") return [];
      try {
        const raw = await this.ctx.session.context({ sessionID });
        list = Array.isArray(raw) ? raw : Array.isArray((raw as any)?.data) ? (raw as any).data : [];
      } catch {
        return [];
      }
    }
    const normalized: any[] = [];
    for (const m of list) {
      if (!m || typeof m !== "object") continue;
      if (m.type === "user" && typeof m.text === "string" && m.text.trim()) normalized.push({ role: "user", content: m.text });
      else if (m.type === "assistant" && m.native?.localStatus !== true && m.metadata?.[ACP_PROVIDER_ID]?.localStatus !== true && Array.isArray(m.content) && m.content.length > 0) {
        normalized.push({ role: "assistant", content: m.content });
      }
    }
    return extractPriorPromptMessages(normalized);
  }

  /** Creates an AI SDK v3 `LanguageModelV3` adapter backed by a pure thin-client `agy acp` session. */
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
          } else if (value.type === "error") throw value.error;
        }
        return {
          content: [...(reasonings.length > 0 ? [{ type: "reasoning", text: reasonings.join("") }] : []), ...(texts.length > 0 ? [{ type: "text", text: texts.join("") }] : [])],
          finishReason,
          usage,
          warnings: [],
        };
      },
      async doStream(options: any) {
        if (bridge.disposed) return { stream: bridge.immediateStream("plugin_disposed", "Antigravity thin plugin was unloaded. Send a new message to continue.") };
        const hdrs = options?.headers ?? {};
        const kind = String(hdrs["x-opencode-request-kind"] ?? "").trim();
        if (kind !== "primary") {
          return { stream: bridge.immediateStream("auxiliary_refused", `Refused auxiliary request (${kind || "unspecified"}): opencode-agy-client runs primary user prompts only.`) };
        }
        const sessionID = String(hdrs["x-opencode-session-id"] ?? "").trim();
        if (!sessionID) return { stream: bridge.immediateStream("session_required", "Refused request: missing x-opencode-session-id header.") };

        const prevCtx = bridge.sessions.get(sessionID)?.lastContextUsed;
        const pendingReply = bridge.consumePendingCommandReply(sessionID);
        if (pendingReply !== undefined) return { stream: bridge.immediateStream("local_command", pendingReply, prevCtx) };

        const bgIds = extractDelegatedBackgroundChildIds(options?.prompt ?? []);
        const broker = bridge.bridgeOptions.delegateBroker;
        if (bgIds && broker && (typeof broker.consumeSettledChildNotices === "function" ? broker.consumeSettledChildNotices(bgIds) : bgIds.length === 1 && broker.consumeSettledChildNotice(bgIds[0]))) {
          return { stream: bridge.immediateStream("delegate_background_suppressed", undefined, prevCtx) };
        }

        const history = await bridge.inspectExternalHistory(sessionID, options?.prompt ?? []);
        await bridge.loadPersistedCooldown();
        const cooldown = bridge.cooldownForModel(modelID);
        if (cooldown) {
          return { stream: bridge.immediateStream("circuit_open", `Antigravity cooldown active (${Math.ceil((cooldown.until - Date.now()) / 1000)}s remaining) after upstream API error (${cooldown.reason}).`, prevCtx) };
        }

        const abortSignal: AbortSignal | undefined = options?.abortSignal;
        const errorStream = (error: Error) =>
          new ReadableStream({ start: (c) => { c.enqueue({ type: "stream-start", warnings: [] }); c.enqueue({ type: "error", error }); c.close(); } });
        if (abortSignal?.aborted) return { stream: errorStream(new Error("Aborted")) };

        const rawVar = String(hdrs["x-opencode-variant"] ?? "").trim();
        const variant = rawVar && rawVar.toLowerCase() !== "default" ? rawVar : undefined;
        const s = bridge.getOrCreateSession(sessionID);
        if (s.activeTurn) await bridge.handleInterrupt(sessionID, "Superseded by new prompt");
        if (s.revertStaged) await bridge.resetSession(sessionID, { reason: "Session reverted" });

        const raceAbort = <T>(p: Promise<T>): Promise<T> =>
          !abortSignal
            ? p
            : abortSignal.aborted
              ? Promise.reject(new Error("Aborted"))
              : new Promise<T>((resolve, reject) => {
                  const onAbort = () => reject(new Error("Aborted"));
                  abortSignal.addEventListener("abort", onAbort, { once: true });
                  p.then(
                    (v) => { abortSignal.removeEventListener("abort", onAbort); resolve(v); },
                    (e) => { abortSignal.removeEventListener("abort", onAbort); reject(e); },
                  );
                });

        const target = resolveAcpModelTarget(bridge.catalog, modelID, variant);
        let ensured: { proc: AcpProcess; acpSessionId: string; sessionState: "live" | "resumed" | "fresh" };
        let promptBlocks: any[];
        try {
          if (abortSignal?.aborted) throw new Error("Aborted");
          try {
            ensured = await raceAbort(bridge.ensureAcpSession(s, target.acpModelId));
          } catch (err) {
            if (abortSignal?.aborted) throw err;
            if (err instanceof AgyNotFoundError || (err as NodeJS.ErrnoException)?.code === "ENOENT") {
              const msg = err instanceof Error ? err.message : String(err);
              s.lastError = msg;
              return { stream: bridge.immediateStream("agy_unavailable", msg) };
            }
            throw err;
          }
          if (abortSignal?.aborted) throw new Error("Aborted");

          const { proc, acpSessionId, sessionState } = ensured;
          if (s.lastModelId !== target.acpModelId) {
            try {
              await raceAbort(proc.setModel(acpSessionId, target.acpModelId));
              s.lastModelId = target.acpModelId;
            } catch (setErr) {
              if (abortSignal?.aborted) throw new Error("Aborted");
              try {
                await raceAbort(proc.setConfigOption(acpSessionId, "model", target.baseModelId));
                if (target.thoughtLevel) await raceAbort(proc.setConfigOption(acpSessionId, "thought_level", target.thoughtLevel));
                s.lastModelId = target.acpModelId;
              } catch (cfgErr) {
                if (abortSignal?.aborted) throw new Error("Aborted");
                const err = cfgErr ?? setErr;
                const msg = err instanceof Error ? err.message : String(err);
                s.lastError = msg;
                return { stream: bridge.immediateStream("model_select_failed", `Failed to select Antigravity model "${target.acpModelId}": ${msg}`) };
              }
            }
          }
          if (abortSignal?.aborted) throw new Error("Aborted");

          promptBlocks = buildThinPromptBlocks(options?.prompt ?? [], { embeddedContext: s.supportsEmbeddedContext === true });
          if (sessionState === "fresh" || history.hasExternalHistory) {
            const priorPrompt = extractPriorPromptMessages(options?.prompt ?? []);
            if (sessionState === "fresh") {
              const handoff =
                buildPlainTextHandoffBlock(priorPrompt, { mode: "full" }) ??
                buildPlainTextHandoffBlock(await bridge.loadPriorMessagesFromContext(sessionID, history.contextList), { mode: "full" });
              if (handoff) promptBlocks = [handoff, ...promptBlocks];
            } else if (history.trailingExternalAssistantCount > 0) {
              const handoff = buildPlainTextHandoffBlock(sliceDeltaMessages(priorPrompt, history.trailingExternalAssistantCount), { mode: "delta" });
              if (handoff) promptBlocks = [handoff, ...promptBlocks];
            }
          }
          if (abortSignal?.aborted) throw new Error("Aborted");
        } catch (err) {
          if (abortSignal?.aborted) return { stream: errorStream(new Error("Aborted")) };
          throw err;
        }

        const { proc, acpSessionId } = ensured;
        const turn: ActiveTurn = { modelID, partSeq: 0, activeNativeTools: new Map(), hasStreamedContent: false };
        s.lastActivityAt = Date.now();
        s.activeTurn = turn;

        return {
          stream: new ReadableStream({
            start: (controller) => {
              turn.controller = controller;
              if (abortSignal) {
                const onAbort = () => { if (s.activeTurn === turn) void bridge.handleInterrupt(sessionID, "Aborted"); };
                if (abortSignal.aborted) return onAbort();
                abortSignal.addEventListener("abort", onAbort, { once: true });
                turn.controllerCleanup = () => abortSignal.removeEventListener("abort", onAbort);
              }
              const warnings = s.resumeFallbackWarning ? [{ type: "other", message: s.resumeFallbackWarning }] : [];
              s.resumeFallbackWarning = undefined;
              controller.enqueue({ type: "stream-start", warnings });
              turn.promptPromise = proc
                .prompt(acpSessionId, promptBlocks)
                .then((res) => {
                  if (s.activeTurn !== turn || turn.abortedOnApiError || bridge.disposed) return;
                  turn.promptResult = res;
                  s.lastError = null;
                  bridge.emitFinishTurn(s, turn, res?.stopReason ?? "end_turn", res?.stopReason === "max_tokens" ? "length" : "stop", false);
                })
                .catch((err) => {
                  if (s.activeTurn !== turn || turn.abortedOnApiError || bridge.disposed) return;
                  const error = err instanceof Error ? err : new Error(String(err));
                  if (API_ERROR_ABORT_PATTERN.test(error.message)) {
                    return bridge.handleUpstreamApiError(s, turn, error.message, proc, acpSessionId, modelID, false);
                  }
                  s.lastError = error.message;
                  bridge.finishControllerWithError(turn, error);
                  if (s.activeTurn === turn) s.activeTurn = undefined;
                });
            },
            cancel: () => { if (s.activeTurn === turn) void bridge.handleInterrupt(sessionID, "Stream cancelled"); },
          }),
        };
      },
    };
  }
}
