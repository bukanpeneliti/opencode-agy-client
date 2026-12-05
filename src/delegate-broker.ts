import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scrubSecrets } from "./binary.js";
import type { AcpHttpMcpServer } from "./code-mode-config.js";
import {
  LoopbackMcpHttpServer,
  RpcError,
  dispatchBaseMcpMethod,
  sha256,
  type McpSessionCapability,
} from "./mcp-http.js";
import { ACP_PROVIDER_ID, isOrchestratorModel } from "./prompt-guard.js";
import { isPathInsideRoot, isSensitiveResource } from "./security.mjs";

export const DELEGATE_SERVER_NAME = "opencode-delegate";
export const DELEGATE_TOOL_NAME = "run";
export const DELEGATE_STATUS_TOOL_NAME = "status";
export const DELEGATE_CANCEL_TOOL_NAME = "cancel";
export const DELEGATE_PERMISSION_ACTION = "opencode_agy_client.delegate";
export const DELEGATE_DEFAULT_MODEL: DelegateModel = Object.freeze({
  providerID: "opencode-go",
  id: "deepseek-v4.1-flash",
  variant: "max",
});

export interface DelegateModel {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string;
}

export interface DelegateOptions {
  readonly enabled: boolean;
  readonly model: DelegateModel;
  readonly defaultAgent: string;
  readonly allowGeneralAgent?: boolean;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly maxToolCalls: number;
}

export interface NormalizedDelegateOptions extends DelegateOptions {
  readonly allowGeneralAgent: boolean;
}

export interface DelegateCapability extends McpSessionCapability {
  readonly parentSessionID: string;
  readonly cwd: string;
  readonly issuedAt: number;
  readonly lastUsedAt: number;
}

interface Capability extends DelegateCapability {
  lastUsedAt: number;
}

interface SessionModelRef {
  readonly providerID: string;
  readonly id: string;
  readonly modelID?: string;
  readonly variant?: string;
}

interface SessionInfo {
  readonly id: string;
  readonly parentID?: string;
  readonly agent?: string;
  readonly model?: SessionModelRef;
  readonly location?: { readonly directory: string };
  readonly metadata?: Record<string, unknown>;
  readonly permissions?: ReadonlyArray<any>;
  readonly outcome?: "succeeded" | "failed" | "interrupted";
  readonly error?: unknown;
  readonly time?: { readonly archived?: number };
}

interface DelegateContext {
  readonly session: {
    get(input: { readonly sessionID: string }): Promise<SessionInfo>;
    create(input: any): Promise<SessionInfo>;
    prompt(input: any): Promise<unknown>;
    wait(input: { readonly sessionID: string }): Promise<void>;
    context(input: { readonly sessionID: string }): Promise<ReadonlyArray<any>>;
    interrupt(input: { readonly sessionID: string }): Promise<void>;
    remove(input: { readonly sessionID: string }): Promise<void>;
    hook(name: "context", cb: (input: any) => void | Promise<void>): Promise<{ dispose(): Promise<void> | void }>;
  };
  readonly permission: {
    assert(input: any): Promise<void>;
    list(input: { readonly sessionID: string }): Promise<ReadonlyArray<any>>;
    reply(input: any): Promise<void>;
    hook(name: "evaluate", cb: (input: any) => void | Promise<void>): Promise<{ dispose(): Promise<void> | void }>;
  };
  readonly tool: {
    hook(name: "execute.before", cb: (input: any) => void | Promise<void>): Promise<{ dispose(): Promise<void> | void }>;
  };
  readonly agent?: {
    list(input: { readonly location: { readonly directory: string } }): Promise<{ readonly data: ReadonlyArray<any> }>;
  };
}

interface SubagentTarget {
  readonly id: string;
  readonly model: DelegateModel;
  readonly readOnly: boolean;
  readonly description: string;
}

interface Delegation {
  readonly delegationID: string;
  readonly parentSessionID: string;
  readonly parentCwd: string;
  readonly description: string;
  readonly agent: string;
  readonly model: DelegateModel;
  readonly readOnly: boolean;
  background: boolean;
  readonly continueSessionID?: string;
  readonly controller: AbortController;
  readonly deadline: number;
  readonly startedAt: number;
  timer?: ReturnType<typeof setTimeout>;
  childSessionID?: string;
  toolCalls: number;
  detached: boolean;
  succeeded: boolean;
  childSettled: boolean;
  abortCode?: string;
  abortMessage?: string;
  settlePromise?: Promise<void>;
  completionPromise?: Promise<void>;
}

interface CompletedRunRecord {
  readonly childSessionID: string;
  readonly delegationID: string;
  readonly parentSessionID: string;
  readonly agent: string;
  readonly description: string;
  readonly background: boolean;
  readonly status: "completed" | "failed" | "cancelled" | "timed_out";
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly toolCalls: number;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

type ValidatedDelegateInput =
  | { readonly action: "run"; readonly description: string; readonly prompt: string; readonly agent?: string; readonly sessionID?: string; readonly background: boolean }
  | { readonly action: "status" | "cancel"; readonly sessionID?: string };

class DelegationFailure extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "DelegationFailure";
  }
}

const SERVER_VERSION = "0.2.0";
const MAX_REQUEST_BYTES = 32 * 1024;
const MAX_PROMPT_BYTES = 16_384;
const MAX_ERROR_CHARS = 2_000;
const CHILD_INTERRUPT_MS = 2_000;
const CHILD_SETTLE_MS = 5_000;
const SETTLED_NOTICE_TTL_MS = 5 * 60_000;
const COMPLETED_RUN_TTL_MS = 10 * 60_000;
const MAX_TRACKED_RECORDS = 100;
const DEFAULT_FOREGROUND_DETACH_MS = 150_000;
const CATALOG_CACHE_TTL_MS = 30_000;
const AGENT_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

const READ_SEARCH_ACTIONS = new Set(["read", "glob", "grep", "list", "search", "find"]);
const EDIT_ACTIONS = new Set(["edit", "write", "patch", "delete", "move", "apply_patch", "multiedit"]);
const BLOCKED_DELEGATION_NAMES = new Set([
  "task",
  "subagent",
  "subagent_run",
  "subagent_status",
  "subagent_cancel",
  "delegate",
  "opencode-delegate",
  "opencode_delegate",
  "opencode_agy_client.delegate",
  "mcp_opencode-delegate_run",
  "mcp_opencode-delegate_status",
  "mcp_opencode-delegate_cancel",
]);
const BLOCKED_DELEGATION_NAMESPACES = new Set(["opencode-delegate", "opencode_delegate", "opencode-agy-client", "subagent"]);
const AGY_COMMAND_PATTERN =
  /(?:^|[;&|(\n`]|(?:\$\()|\b(?:start-process|cmd(?:\.exe)?\s+\/c|pwsh(?:\.exe)?\s+-[a-z]*c\w*|powershell(?:\.exe)?\s+-[a-z]*c\w*)\s+)(?:\s*&\s*)?\s*["']?(?:[^\s"'`;&|()]*[\\/])?agy(?:\.(?:exe|cmd|bat|ps1))?(?:["']|\b)(?=\s|$|[;&|)])/i;

function isBlockedDelegationName(name: string, namespace?: string): boolean {
  const ns = (namespace ?? "").trim().toLowerCase();
  if (ns && BLOCKED_DELEGATION_NAMESPACES.has(ns)) return true;
  const lower = name.trim().toLowerCase();
  return (
    BLOCKED_DELEGATION_NAMES.has(lower) ||
    lower.startsWith("mcp_opencode-delegate_") ||
    lower.startsWith("opencode_agy_client.") ||
    lower.startsWith("opencode-delegate:") ||
    lower.startsWith("opencode-delegate/") ||
    lower.startsWith("antigravity.")
  );
}

function isAgyCommand(command: string): boolean {
  return AGY_COMMAND_PATTERN.test(command);
}

function hasSensitiveShellToken(command: string): boolean {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = undefined;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/[\s;&|()<>]/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);

  for (const rawToken of tokens) {
    const cleaned = rawToken.replace(/^["'`]+|["'`,;]+$/g, "");
    if (!cleaned) continue;
    if (isSensitiveResource(cleaned)) return true;
    const eqIdx = cleaned.indexOf("=");
    if (eqIdx > 0 && eqIdx < cleaned.length - 1) {
      const val = cleaned.slice(eqIdx + 1).replace(/^["'`]+|["'`]+$/g, "");
      if (val && isSensitiveResource(val)) return true;
    }
  }
  return false;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const clampInt = (v: unknown, fallback: number, min: number, max: number) =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.floor(v))) : fallback;
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function canonicalPath(input: string): string {
  const resolved = path.resolve(input);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function sanitizeText(text: string, secrets: string[] = [], maxChars = MAX_ERROR_CHARS): string {
  const stripped = text
    .slice(0, 1_000_000)
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-_]/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "")
    .replace(/\r\n?/g, "\n");
  return scrubSecrets(stripped, secrets).trim().slice(0, maxChars);
}

function limitUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const full = Buffer.from(text, "utf8");
  if (full.byteLength <= maxBytes) return { text, truncated: false };
  const marker = "\n[truncated]";
  const markerBytes = Buffer.byteLength(marker, "utf8");
  if (maxBytes <= markerBytes) return { text: Buffer.from(marker, "utf8").subarray(0, maxBytes).toString("utf8"), truncated: true };
  let prefix = full.subarray(0, maxBytes - markerBytes).toString("utf8");
  while (Buffer.byteLength(prefix, "utf8") > maxBytes - markerBytes) prefix = prefix.slice(0, -1);
  return { text: `${prefix.replace(/\uFFFD+$/u, "")}${marker}`, truncated: true };
}

function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (isRecord(error) && typeof error.message === "string") return error.message;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function isModelSame(expected: DelegateModel, actual?: SessionModelRef): boolean {
  if (!actual || actual.providerID !== expected.providerID || actual.id !== expected.id) return false;
  return expected.variant === undefined || actual.variant === expected.variant;
}

const formatModel = (m: DelegateModel) => `${m.providerID}/${m.id}${m.variant ? `#${m.variant}` : ""}`;

function resolveResourcePath(cwd: string, resource: string): string | undefined {
  let value = resource.trim();
  if (!value || /^(?:https?|data|media):/i.test(value)) return undefined;
  if (/^file:\/\//i.test(value)) {
    try {
      value = decodeURIComponent(new URL(value).pathname);
    } catch {
      return undefined;
    }
  }
  if (process.platform === "win32" && /^\/[A-Za-z]:\//.test(value)) value = value.slice(1);
  if (value === "*" || value === ".") return cwd;
  if (value.startsWith("~")) return canonicalPath(path.join(os.homedir(), value.slice(1).replace(/^[\\/]+/, "")));
  return path.isAbsolute(value) ? canonicalPath(value) : canonicalPath(path.join(cwd, value));
}

function buildDelegateInstructions(subagents: readonly SubagentTarget[]): string {
  const sorted = [...subagents].sort((a, b) => a.id.localeCompare(b.id));
  const summary = sorted.map((a) => `- ${a.id}${a.readOnly ? " [read-only]" : ""}${a.description ? `: ${a.description}` : ""}`).join("\n");
  return (
    "Delegate scoped tasks to OpenCode subagents. When the user addresses an OpenCode subagent with @<agent-name> " +
    "(for example, @explore or @deepseek-flash), invoke run with agent set to that name (without @) and a self-contained prompt. " +
    "Multiple independent calls can run concurrently. Subagents run in the background by default and notify this session on completion; pass background: false to wait synchronously, " +
    "sessionID to continue a previous subagent session, and use status / cancel to check or cancel active subagents. " +
    "Wait for completion notifications instead of polling status repeatedly. A steady tool-call count on a running subagent often means it is reasoning or writing its final answer; only cancel a subagent when the user asks or the task is no longer needed.\n\n" +
    `Available subagents (${sorted.map((a) => a.id).join(", ")}):\n${summary}`
  );
}

function buildDelegateTools(subagents: readonly SubagentTarget[]) {
  const agents = subagents.map((a) => a.id).sort((a, b) => a.localeCompare(b));
  const sessionIdProp = { type: "string", minLength: 1, maxLength: 128, description: "Optional child session ID." };
  return [
    {
      name: DELEGATE_TOOL_NAME,
      title: "Delegate Run",
      description:
        'Delegate a scoped task to an OpenCode subagent (runs in background by default; pass background: false to wait synchronously) or continue via sessionID. Strip leading "@" from @<agent-name>.',
      inputSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          description: { type: "string", minLength: 1, maxLength: 200, description: "Short task label (<=200 chars)." },
          prompt: { type: "string", minLength: 1, maxLength: MAX_PROMPT_BYTES, description: "Self-contained prompt (<=16384 UTF-8 bytes)." },
          agent: { type: "string", ...(agents.length > 0 ? { enum: agents } : {}), description: `OpenCode subagent (${agents.join(", ")}).` },
          sessionID: { ...sessionIdProp, description: "Child session ID to continue an earlier subagent conversation." },
          background: { type: "boolean", description: "Defaults to true (starts in background and notifies this session on completion); pass false to wait synchronously up to 150s before auto-detaching to background." },
        },
        required: ["description", "prompt"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    {
      name: DELEGATE_STATUS_TOOL_NAME,
      title: "Delegate Status",
      description:
        "Check active and recently completed OpenCode subagent delegations for this session. Do not poll in a loop; background subagents notify this session on completion, and a steady tool-call count often means the model is synthesizing its final answer.",
      inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { sessionID: sessionIdProp }, additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    {
      name: DELEGATE_CANCEL_TOOL_NAME,
      title: "Delegate Cancel",
      description:
        "Cancel one running OpenCode subagent by child sessionID, or all active delegations when omitted. Use only when the user asks or the task is no longer needed; do not cancel a subagent merely because its tool-call count pauses during final synthesis.",
      inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { sessionID: sessionIdProp }, additionalProperties: false },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
  ];
}

/** Validates and normalizes `delegate` plugin options. */
export function normalizeDelegateOptions(raw: unknown): NormalizedDelegateOptions {
  const input = isRecord(raw) ? raw : {};
  let model: DelegateModel = { ...DELEGATE_DEFAULT_MODEL };
  if (input.model !== undefined) {
    if (!isRecord(input.model)) throw new TypeError("delegate.model must be an object");
    const providerID = typeof input.model.providerID === "string" ? input.model.providerID.trim() : "";
    const id = typeof input.model.id === "string" ? input.model.id.trim() : "";
    if (!providerID) throw new TypeError("delegate.model.providerID must be a non-empty string");
    if (!id) throw new TypeError("delegate.model.id must be a non-empty string");
    if (providerID.toLowerCase() === ACP_PROVIDER_ID) throw new TypeError("delegate.model must not use the opencode-agy-client provider");
    if (input.model.variant !== undefined && (typeof input.model.variant !== "string" || !input.model.variant.trim())) {
      throw new TypeError("delegate.model.variant must be a non-empty string when set");
    }
    const rawVar = typeof input.model.variant === "string" ? input.model.variant.trim() : "";
    model = rawVar && rawVar.toLowerCase() !== "default" ? { providerID, id, variant: rawVar } : { providerID, id };
  }
  const defaultAgent = input.defaultAgent !== undefined
    ? (() => {
        if (typeof input.defaultAgent !== "string" || !AGENT_ID_PATTERN.test(input.defaultAgent.trim())) {
          throw new TypeError("delegate.defaultAgent must be a valid agent identifier");
        }
        return input.defaultAgent.trim();
      })()
    : "explore";
  const timeoutMs =
    typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
      ? clampInt(input.timeoutMs, 0, 5_000, 3_600_000)
      : 0;
  return Object.freeze({
    enabled: input.enabled !== false,
    model: Object.freeze(model),
    defaultAgent,
    allowGeneralAgent: input.allowGeneralAgent !== false,
    timeoutMs,
    maxOutputBytes: clampInt(input.maxOutputBytes, 32_768, 1_024, 32_768),
    maxToolCalls: clampInt(input.maxToolCalls, 64, 1, 256),
  });
}

/** Local loopback HTTP MCP server and security broker for delegated OpenCode child sessions. */
export class DelegationBroker {
  private readonly workspaceRoot: string;
  private readonly options: NormalizedDelegateOptions;
  private readonly foregroundDetachMs: number;
  private readonly mcpServer: LoopbackMcpHttpServer<Capability>;
  private readonly delegations = new Map<string, Delegation>();
  private readonly parentDelegations = new Map<string, Set<string>>();
  private readonly childRuns = new Map<string, Delegation>();
  private readonly settledChildren = new Map<string, number>();
  private readonly completedRuns = new Map<string, CompletedRunRecord>();
  private readonly subagentCache = new Map<string, { expiresAt: number; data: ReadonlyMap<string, SubagentTarget> }>();
  private readonly registrations: { dispose(): Promise<void> | void }[] = [];
  private startPromise?: Promise<void>;
  private started = false;
  private disposed = false;

  constructor(private readonly ctx: DelegateContext, workspaceRoot: string, options?: Partial<DelegateOptions> & { readonly foregroundDetachMs?: number }) {
    if (typeof workspaceRoot !== "string" || !workspaceRoot.trim()) throw new TypeError("DelegationBroker requires a workspace root");
    this.workspaceRoot = canonicalPath(workspaceRoot);
    this.options = normalizeDelegateOptions(options ?? {});
    this.foregroundDetachMs = clampInt(options?.foregroundDetachMs, DEFAULT_FOREGROUND_DETACH_MS, 100, 170_000);
    this.mcpServer = new LoopbackMcpHttpServer<Capability>({
      label: "DelegationBroker",
      maxBodyBytes: MAX_REQUEST_BYTES,
      formatError: (error) => sanitizeText(errorText(error)),
      onRpc: (cap, message, signal) => this.handleMcpRpc(cap, message, signal),
    });
  }

  get endpointPath(): string | undefined {
    return this.mcpServer.isRunning ? `http://127.0.0.1:${this.mcpServer.port}/mcp` : undefined;
  }

  get isStarted(): boolean {
    return this.started;
  }

  get isEnabled(): boolean {
    return this.options.enabled && !this.disposed;
  }

  async start(): Promise<void> {
    if (this.disposed) throw new Error("Delegation broker was disposed");
    if (this.started) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = (async () => {
      if (!this.options.enabled) {
        this.started = true;
        return;
      }
      try {
        this.registrations.push(await this.ctx.permission.hook("evaluate", (e) => this.evaluatePermission(e)));
        this.registrations.push(await this.ctx.session.hook("context", (e) => this.prepareChildContext(e)));
        this.registrations.push(await this.ctx.tool.hook("execute.before", (e) => this.beforeTool(e)));
        await this.mcpServer.ensureStarted();
        if (this.disposed) throw new Error("Delegation broker was disposed during startup");
        this.started = true;
      } catch (error) {
        await this.disposeHooks();
        await this.mcpServer.dispose().catch(() => {});
        throw error;
      }
    })();
    try {
      await this.startPromise;
    } finally {
      this.startPromise = undefined;
    }
  }

  async issueCapability(parentSessionID: string, cwd: string): Promise<DelegateCapability> {
    if (this.disposed) throw new DelegationFailure("DISPOSED", "Delegation broker was disposed");
    if (!this.options.enabled) throw new DelegationFailure("DISABLED", "Delegation is disabled");
    if (!parentSessionID) throw new DelegationFailure("INVALID_PARENT", "A parent session ID is required");
    if (typeof cwd !== "string" || !cwd.trim()) throw new DelegationFailure("INVALID_WORKSPACE", "A workspace directory is required");
    const normalizedCwd = canonicalPath(cwd);
    if (!isPathInsideRoot(this.workspaceRoot, normalizedCwd)) {
      throw new DelegationFailure("INVALID_WORKSPACE", "Delegation directory is outside the plugin workspace");
    }
    let parent: SessionInfo;
    try {
      parent = await this.validateParent(parentSessionID, normalizedCwd);
    } catch (error) {
      await this.revokeSession(parentSessionID).catch(() => {});
      throw error;
    }
    const boundCwd = canonicalPath(parent.location!.directory);
    const existing = this.mcpServer.capabilities.get(parentSessionID);
    const sameCwd = existing && (process.platform === "win32" ? existing.cwd.toLowerCase() === boundCwd.toLowerCase() : existing.cwd === boundCwd);
    if (existing && sameCwd) {
      existing.lastUsedAt = Date.now();
      return { ...existing };
    }
    if (existing) await this.revokeSession(parentSessionID).catch(() => {});
    const token = crypto.randomBytes(32).toString("base64url");
    const cap: Capability = {
      sessionID: parentSessionID,
      parentSessionID,
      cwd: boundCwd,
      token,
      tokenHash: sha256(token),
      issuedAt: Date.now(),
      lastUsedAt: Date.now(),
    };
    this.mcpServer.capabilities.set(parentSessionID, cap);
    return { ...cap };
  }

  async buildMcpServer(parentSessionID: string, cwd: string): Promise<AcpHttpMcpServer | undefined> {
    if (!this.options.enabled) return undefined;
    await this.start();
    const capability = await this.issueCapability(parentSessionID, cwd);
    return {
      type: "http",
      name: DELEGATE_SERVER_NAME,
      url: this.mcpServer.urlForSession(parentSessionID),
      headers: [{ name: "Authorization", value: `Bearer ${capability.token}` }],
    };
  }

  consumeSettledChildNotice(childSessionID: string): boolean {
    this.pruneMapByAge(this.settledChildren, (t, now) => now - t > SETTLED_NOTICE_TTL_MS);
    return this.settledChildren.delete(childSessionID);
  }

  consumeSettledChildNotices(childSessionIDs: readonly string[]): boolean {
    this.pruneMapByAge(this.settledChildren, (t, now) => now - t > SETTLED_NOTICE_TTL_MS);
    if (childSessionIDs.length === 0 || !childSessionIDs.every((id) => this.settledChildren.has(id))) return false;
    for (const id of childSessionIDs) this.settledChildren.delete(id);
    return true;
  }

  consumeSettledChildIds(childSessionIDs: readonly string[]): Set<string> {
    this.pruneMapByAge(this.settledChildren, (t, now) => now - t > SETTLED_NOTICE_TTL_MS);
    const consumed = new Set<string>();
    for (const id of childSessionIDs) {
      if (this.settledChildren.delete(id)) consumed.add(id);
    }
    return consumed;
  }

  private markSettledChild(childSessionID?: string): void {
    if (!childSessionID) return;
    this.pruneMapByAge(this.settledChildren, (t, now) => now - t > SETTLED_NOTICE_TTL_MS);
    this.settledChildren.set(childSessionID, Date.now());
  }

  isSettledForegroundChild(childSessionID: string): boolean {
    this.pruneMapByAge(this.settledChildren, (t, now) => now - t > SETTLED_NOTICE_TTL_MS);
    return this.settledChildren.has(childSessionID);
  }

  hasActiveRuns(parentSessionID: string): boolean {
    return (this.parentDelegations.get(parentSessionID)?.size ?? 0) > 0;
  }

  private pruneMapByAge<V>(map: Map<string, V>, isExpired: (val: V, now: number) => boolean): void {
    const now = Date.now();
    for (const [id, val] of map) if (isExpired(val, now)) map.delete(id);
    while (map.size > MAX_TRACKED_RECORDS) {
      const oldest = map.keys().next().value;
      if (!oldest) break;
      map.delete(oldest);
    }
  }

  private async discoverSubagents(cwd: string): Promise<ReadonlyMap<string, SubagentTarget>> {
    const key = canonicalPath(cwd);
    const cached = this.subagentCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.data;

    const map = new Map<string, SubagentTarget>();
    if (typeof this.ctx.agent?.list === "function") {
      try {
        const res = await this.ctx.agent.list({ location: { directory: cwd } });
        for (const entry of Array.isArray(res?.data) ? res.data : []) {
          const id = typeof entry?.id === "string" ? entry.id.trim() : "";
          if (!id || !AGENT_ID_PATTERN.test(id) || entry.hidden === true) continue;
          if (entry.mode !== "subagent" && id !== "explore" && id !== "general") continue;
          if (id === "general" && !this.options.allowGeneralAgent) continue;

          let model: DelegateModel = this.options.model;
          if (isRecord(entry.model)) {
            const providerID = typeof entry.model.providerID === "string" ? entry.model.providerID.trim() : "";
            const modelID = typeof entry.model.id === "string" ? entry.model.id.trim() : "";
            if (providerID.toLowerCase() === ACP_PROVIDER_ID) continue;
            if (providerID && modelID) {
              const rawVar = typeof entry.model.variant === "string" ? entry.model.variant.trim() : "";
              const variant = rawVar && rawVar.toLowerCase() !== "default" ? rawVar : undefined;
              model = variant ? { providerID, id: modelID, variant } : { providerID, id: modelID };
            }
          }
          const deniesEdit = Array.isArray(entry.permissions) && entry.permissions.some((p: any) => p?.action === "edit" && p?.resource === "*" && p?.effect === "deny");
          const description = sanitizeText(String(entry?.description ?? "").replace(/\s+/g, " "), [], 160);
          map.set(id, { id, model, readOnly: id === "explore" || deniesEdit, description });
        }
        this.subagentCache.set(key, { expiresAt: Date.now() + CATALOG_CACHE_TTL_MS, data: map });
        return map;
      } catch {}
    }

    map.set("explore", { id: "explore", model: this.options.model, readOnly: true, description: "Fast read-only codebase exploration subagent." });
    if (this.options.allowGeneralAgent) {
      map.set("general", { id: "general", model: this.options.model, readOnly: false, description: "General-purpose coding and editing subagent." });
    }
    this.subagentCache.set(key, { expiresAt: Date.now() + CATALOG_CACHE_TTL_MS, data: map });
    return map;
  }

  private activeParentRuns(parentSessionID: string): Delegation[] {
    const ids = this.parentDelegations.get(parentSessionID);
    if (!ids?.size) return [];
    return [...ids].map((id) => this.delegations.get(id)).filter((r): r is Delegation => Boolean(r));
  }

  async revokeSession(parentSessionID: string): Promise<void> {
    this.mcpServer.capabilities.delete(parentSessionID);
    const runs = this.activeParentRuns(parentSessionID);
    if (runs.length > 0) {
      await Promise.allSettled(runs.map((run) => this.cancelRun(run, "REVOKED", "Delegation capability was revoked")));
    }
  }

  async handleEvent(event: { readonly type: string; readonly data?: Record<string, unknown> }): Promise<void> {
    if (this.disposed || typeof event?.type !== "string" || !isRecord(event.data)) return;
    const { type, data } = event;
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
    if (!sessionID) return;

    if (type === "session.forked") {
      const run = this.childRuns.get(typeof data.parentID === "string" ? data.parentID : "") ?? this.childRuns.get(sessionID);
      if (!run) return;
      await this.cancelRun(run, "CHILD_FORKED", "Delegated child session was forked");
      if (sessionID !== run.childSessionID) await this.withTimeout(Promise.resolve(this.ctx.session.remove({ sessionID })), CHILD_SETTLE_MS).catch(() => {});
      return;
    }

    const childRun = this.childRuns.get(sessionID);
    if (childRun) {
      if (typeof data.agent === "string" && data.agent && data.agent !== childRun.agent) {
        await this.cancelRun(childRun, "AGENT_DRIFT", "Delegated child changed away from the configured agent");
      } else if (type === "session.execution.interrupted" || type === "session.execution.failed" || type === "session.deleted") {
        childRun.childSettled = true;
        const map: Record<string, [string, string]> = {
          "session.execution.interrupted": ["CHILD_INTERRUPTED", "Delegated child session was interrupted"],
          "session.execution.failed": ["CHILD_FAILED", "Delegated child session execution failed"],
          "session.deleted": ["CHILD_DELETED", "Delegated child session was deleted"],
        };
        await this.cancelRun(childRun, map[type][0], map[type][1]);
      } else if (type === "session.revert.committed") {
        await this.cancelRun(childRun, "CHILD_REVERTED", "Delegated child session was reverted");
      } else if (type === "session.archived" || type === "session.moved") {
        await this.cancelRun(childRun, "CHILD_MOVED", `Delegated child session was ${type === "session.archived" ? "archived" : "moved"}`);
      } else if (type === "session.model.selected") {
        const m = isRecord(data.model) && typeof data.model.providerID === "string" && typeof data.model.id === "string"
          ? { providerID: data.model.providerID, id: data.model.id, variant: typeof data.model.variant === "string" ? data.model.variant : undefined }
          : undefined;
        if (!m || !isModelSame(childRun.model, m)) await this.cancelRun(childRun, "MODEL_DRIFT", "Delegated child changed away from the configured model");
      }
      return;
    }

    if (!this.mcpServer.capabilities.has(sessionID)) return;
    if (type === "session.execution.interrupted" || type === "session.execution.failed") {
      const code = type === "session.execution.interrupted" ? "PARENT_INTERRUPTED" : "PARENT_FAILED";
      const msg = type === "session.execution.interrupted" ? "Parent session was interrupted" : "Parent session failed";
      await Promise.allSettled(this.activeParentRuns(sessionID).map((run) => this.cancelRun(run, code, msg)));
    } else if (type === "session.deleted" || type === "session.archived" || type === "session.moved") {
      await this.revokeSession(sessionID);
    } else if (type === "session.model.selected" && (!isRecord(data.model) || data.model.providerID !== ACP_PROVIDER_ID)) {
      await this.revokeSession(sessionID);
    }
  }

  getStatusSummary(): string {
    const state = this.disposed ? "disposed" : !this.options.enabled ? "disabled" : this.started ? "running" : "stopped";
    return [
      `opencode-agy-client delegation: ${state} (${DELEGATE_SERVER_NAME}, HTTP MCP), active delegations: ${this.delegations.size}`,
      `limits: ${this.options.timeoutMs > 0 ? `${this.options.timeoutMs}ms wall clock` : "no wall-clock timeout"}, ${this.options.maxOutputBytes} output bytes, ${this.options.maxToolCalls} tool calls`,
      `model: ${formatModel(this.options.model)}; default agent: ${this.options.defaultAgent}; general: ${this.options.allowGeneralAgent ? "allowed" : "disabled"}`,
    ].join("\n");
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.started = false;
    this.mcpServer.capabilities.clear();
    if (this.startPromise) await this.startPromise.catch(() => {});
    await Promise.allSettled([...this.delegations.values()].map((run) => this.cancelRun(run, "DISPOSED", "Delegation broker was disposed")));
    await this.mcpServer.dispose();
    await this.disposeHooks();
    this.delegations.clear();
    this.parentDelegations.clear();
    this.childRuns.clear();
    this.settledChildren.clear();
    this.completedRuns.clear();
    this.subagentCache.clear();
  }

  private formatMcpErrorResult(code: string, message: string, secret?: string) {
    return {
      content: [{ type: "text", text: JSON.stringify({ error: { code, message: sanitizeText(message, secret ? [secret] : []) || "Delegation failed" } }, null, 2) }],
      isError: true,
    };
  }

  private formatMcpSuccessResult(toolName: string, result: { readonly content: string; readonly metadata: Record<string, unknown> }) {
    let text = result.content;
    if (toolName === DELEGATE_TOOL_NAME && typeof result.metadata?.childSessionID === "string" && result.metadata.childSessionID) {
      text += `\n\n[subagent session: ${result.metadata.childSessionID} | agent: ${String(result.metadata.agent || "unknown")} | status: ${String(result.metadata.status || "completed")}]`;
    }
    return { content: [{ type: "text", text }], isError: false };
  }

  private async handleMcpRpc(capability: Capability, message: any, abortSignal: AbortSignal): Promise<unknown> {
    const method = message.method;
    const params = message.params ?? {};
    const base = await dispatchBaseMcpMethod({
      serverName: DELEGATE_SERVER_NAME,
      version: SERVER_VERSION,
      method,
      params,
      getInstructions: async () => buildDelegateInstructions([...(await this.discoverSubagents(capability.cwd)).values()]),
    });
    if (base !== undefined) return base;

    if (method === "tools/list") {
      return { tools: buildDelegateTools([...(await this.discoverSubagents(capability.cwd)).values()]) };
    }
    if (method === "tools/call") {
      const toolName = params.name;
      if (toolName !== DELEGATE_TOOL_NAME && toolName !== DELEGATE_STATUS_TOOL_NAME && toolName !== DELEGATE_CANCEL_TOOL_NAME) {
        throw new RpcError(-32602, `Unknown tool: ${String(toolName)}`);
      }
      if (!this.options.enabled) return this.formatMcpErrorResult("DISABLED", "Delegation is disabled", capability.token);

      try {
        const validated = this.validateInput(isRecord(params.arguments) ? { ...params.arguments, action: toolName } : { action: toolName });
        if (validated.action === "status") {
          capability.lastUsedAt = Date.now();
          return this.formatMcpSuccessResult(toolName, this.getDelegationsStatus(capability, validated.sessionID));
        }
        if (validated.action === "cancel") {
          capability.lastUsedAt = Date.now();
          return this.formatMcpSuccessResult(toolName, await this.cancelDelegationsByRequest(capability, validated.sessionID));
        }

        const subagents = await this.discoverSubagents(capability.cwd);
        const target = await this.resolveDelegateTarget(validated, subagents, capability);
        const run = this.beginRun(capability, validated.description, target, { background: validated.background, continueSessionID: validated.sessionID });
        const onDisconnect = () => {
          if (!run.detached && !run.succeeded && !run.childSettled) void this.cancelRun(run, "SHIM_DISCONNECTED", "Delegate client disconnected").catch(() => {});
        };
        abortSignal.addEventListener("abort", onDisconnect, { once: true });

        if (validated.background) {
          let launched = false;
          try {
            const started = await this.startChildPrompt(run, validated.prompt);
            run.detached = true;
            launched = true;
            capability.lastUsedAt = Date.now();
            run.completionPromise = this.completeBackgroundRun(run, started.childSessionID, started.priorAssistantCount, capability);
            return this.formatMcpSuccessResult(toolName, {
              content: `Started background subagent ${run.agent} (sessionID: ${started.childSessionID}, delegationID: ${run.delegationID}) for "${run.description}". Completion will notify this session.`,
              metadata: {
                agent: run.agent,
                providerID: run.model.providerID,
                modelID: run.model.id,
                ...(run.model.variant ? { variant: run.model.variant } : {}),
                childSessionID: started.childSessionID,
                delegationID: run.delegationID,
                status: "running",
                background: true,
                continued: Boolean(run.continueSessionID),
              },
            });
          } finally {
            abortSignal.removeEventListener("abort", onDisconnect);
            if (!launched) this.finishRun(run, false);
          }
        }

        let detachedToBackground = false;
        try {
          const started = await this.startChildPrompt(run, validated.prompt);
          const finalPromise = this.finalizeChildOutput(run, started.childSessionID, started.priorAssistantCount, capability.token);
          const remainingBeforeDetach = run.startedAt + this.foregroundDetachMs - Date.now();
          let detachTimer: ReturnType<typeof setTimeout> | undefined;
          const settled = await Promise.race([
            finalPromise.then(
              (out) => ({ kind: "done" as const, out }),
              (error) => ({ kind: "error" as const, error }),
            ),
            new Promise<{ kind: "detach" }>((resolve) => {
              detachTimer = setTimeout(() => resolve({ kind: "detach" }), Math.max(0, remainingBeforeDetach));
              detachTimer.unref?.();
            }),
          ]);
          if (detachTimer) clearTimeout(detachTimer);

          if (settled.kind === "detach") {
            detachedToBackground = true;
            run.detached = true;
            run.background = true;
            run.completionPromise = finalPromise
              .then(
                () => {
                  run.succeeded = true;
                  capability.lastUsedAt = Date.now();
                },
                async (error) => {
                  if (run.childSessionID && !run.childSettled) await this.settleChild(run).catch(() => {});
                  this.handleRunFailure(run, error, capability.token);
                },
              )
              .finally(() => {
                this.finishRun(run, false);
              });
            return this.formatMcpSuccessResult(toolName, {
              content: `Subagent ${run.agent} is still running after ${Math.round((Date.now() - run.startedAt) / 1000)}s (sessionID: ${started.childSessionID}, delegationID: ${run.delegationID}); detached to background to avoid the 3m MCP call timeout. Completion will notify this session.`,
              metadata: {
                agent: run.agent,
                providerID: run.model.providerID,
                modelID: run.model.id,
                ...(run.model.variant ? { variant: run.model.variant } : {}),
                childSessionID: started.childSessionID,
                delegationID: run.delegationID,
                status: "running",
                background: true,
                detached: true,
                continued: Boolean(run.continueSessionID),
              },
            });
          }

          if (settled.kind === "error") throw settled.error;
          const out = settled.out;
          run.succeeded = true;
          capability.lastUsedAt = Date.now();
          return this.formatMcpSuccessResult(toolName, {
            content: out.text,
            metadata: {
              agent: run.agent,
              providerID: run.model.providerID,
              modelID: run.model.id,
              ...(run.model.variant ? { variant: run.model.variant } : {}),
              ...(out.finish ? { finishReason: out.finish } : {}),
              childSessionID: started.childSessionID,
              delegationID: run.delegationID,
              status: "completed",
              background: false,
              continued: Boolean(run.continueSessionID),
              durationMs: Date.now() - run.startedAt,
              toolCalls: run.toolCalls,
              truncated: out.truncated,
              outputBytes: Buffer.byteLength(out.text, "utf8"),
            },
          });
        } catch (error) {
          if (run.childSessionID && !run.childSettled) await this.settleChild(run).catch(() => {});
          this.handleRunFailure(run, error, capability.token);
          throw error;
        } finally {
          abortSignal.removeEventListener("abort", onDisconnect);
          if (!detachedToBackground) this.finishRun(run, true);
        }
      } catch (error) {
        return this.formatMcpErrorResult(error instanceof DelegationFailure ? error.code : "DELEGATE_FAILED", errorText(error), capability.token);
      }
    }
    throw new RpcError(-32601, `Unsupported method: ${String(method)}`);
  }

  private validateInput(raw: unknown): ValidatedDelegateInput {
    if (!isRecord(raw)) throw new TypeError("delegate input must be an object");
    const allowed = new Set(["action", "description", "prompt", "agent", "sessionID", "background"]);
    for (const key of Object.keys(raw)) {
      if (/^(?:model|modelID|modelId|provider|providerID|providerId|session|cwd|workspace|antigravity|agy)$/i.test(key)) {
        throw new TypeError("Delegate input may not select a model, provider, session, or workspace");
      }
      if (!allowed.has(key)) throw new TypeError(`unknown delegate field: ${key}`);
    }
    const action = raw.action ?? "run";
    if (action !== "run" && action !== "status" && action !== "cancel") throw new TypeError("action must be run, status, or cancel");
    let sessionID: string | undefined;
    if (raw.sessionID !== undefined) {
      if (typeof raw.sessionID !== "string" || !SESSION_ID_PATTERN.test(raw.sessionID.trim())) throw new TypeError("sessionID must be a valid OpenCode session ID");
      sessionID = raw.sessionID.trim();
    }
    if (action !== "run") return { action, sessionID };
    if (typeof raw.description !== "string" || !raw.description.trim()) throw new TypeError("description must be a non-empty string");
    const description = raw.description.trim();
    if (Array.from(description).length > 200) throw new RangeError("description must be at most 200 characters");
    if (typeof raw.prompt !== "string" || !raw.prompt.trim()) throw new TypeError("prompt must be a non-empty string");
    if (Buffer.byteLength(raw.prompt, "utf8") > MAX_PROMPT_BYTES) throw new RangeError(`prompt must be at most ${MAX_PROMPT_BYTES} UTF-8 bytes`);
    let agent: string | undefined;
    if (raw.agent !== undefined) {
      if (typeof raw.agent !== "string") throw new TypeError("agent must be a non-empty string");
      const trimmed = raw.agent.trim().replace(/^@/, "");
      if (!trimmed || trimmed.length > 64 || !AGENT_ID_PATTERN.test(trimmed)) throw new TypeError("agent must be a valid OpenCode subagent name");
      agent = trimmed;
    }
    if (raw.background !== undefined && typeof raw.background !== "boolean") throw new TypeError("background must be a boolean");
    return { action: "run", description, prompt: raw.prompt, agent, sessionID, background: raw.background !== false };
  }

  private beginRun(
    cap: Capability,
    description: string,
    target: SubagentTarget,
    options?: { readonly background?: boolean; readonly continueSessionID?: string },
  ): Delegation {
    if (options?.continueSessionID && this.childRuns.has(options.continueSessionID)) {
      throw new DelegationFailure("BUSY", `Delegated child session "${options.continueSessionID}" already has an active run`);
    }
    const startedAt = Date.now();
    const run: Delegation = {
      delegationID: crypto.randomUUID(),
      parentSessionID: cap.parentSessionID,
      parentCwd: cap.cwd,
      description,
      agent: target.id,
      model: target.model,
      readOnly: target.readOnly,
      background: options?.background !== false,
      continueSessionID: options?.continueSessionID,
      controller: new AbortController(),
      deadline: this.options.timeoutMs > 0 ? startedAt + this.options.timeoutMs : Number.POSITIVE_INFINITY,
      startedAt,
      toolCalls: 0,
      detached: false,
      succeeded: false,
      childSettled: false,
    };
    if (this.options.timeoutMs > 0) {
      run.timer = setTimeout(() => {
        this.abortRun(run, "TIMEOUT", `Delegation timed out after ${this.options.timeoutMs}ms`);
        void this.settleChild(run).catch(() => {});
      }, this.options.timeoutMs);
      run.timer.unref?.();
    }
    this.delegations.set(run.delegationID, run);
    let parentSet = this.parentDelegations.get(cap.parentSessionID);
    if (!parentSet) {
      parentSet = new Set<string>();
      this.parentDelegations.set(cap.parentSessionID, parentSet);
    }
    parentSet.add(run.delegationID);
    return run;
  }

  private async verifyOwnedChildSession(parentSessionID: string, childSessionID: string): Promise<SessionInfo> {
    const child = await this.ctx.session.get({ sessionID: childSessionID }).catch(() => undefined);
    if (!child || child.id !== childSessionID) throw new DelegationFailure("INVALID_INPUT", `Delegated child session "${childSessionID}" was not found`);
    if (child.time?.archived) throw new DelegationFailure("INVALID_INPUT", `Delegated child session "${childSessionID}" is archived`);
    const meta = isRecord(child.metadata) && isRecord(child.metadata.opencodeAgyClientDelegate) ? child.metadata.opencodeAgyClientDelegate : undefined;
    if (child.parentID !== parentSessionID || meta?.parentSessionID !== parentSessionID) {
      throw new DelegationFailure("DEPTH_LIMIT", `Session "${childSessionID}" is not a delegated child of this parent session`);
    }
    const active = this.childRuns.get(child.id);
    if (active?.childSettled && active.completionPromise) {
      await Promise.race([active.completionPromise, delay(2_000)]);
    }
    if (this.childRuns.has(child.id)) throw new DelegationFailure("BUSY", `Delegated child session "${child.id}" already has an active run`);
    return child;
  }

  private async startChildPrompt(run: Delegation, prompt: string): Promise<{ readonly childSessionID: string; readonly priorAssistantCount: number }> {
    try {
      this.throwIfAborted(run);
      await this.revalidateParent(run);
      if (run.model.providerID.toLowerCase() === ACP_PROVIDER_ID) {
        throw new DelegationFailure("MODEL_INVALID", "Delegate model must not use opencode-agy-client");
      }
      await this.requestApproval(run);
      const parent = await this.revalidateParent(run);
      this.throwIfAborted(run);

      let child: SessionInfo;
      let priorAssistantCount = 0;
      if (run.continueSessionID) {
        child = await this.verifyOwnedChildSession(run.parentSessionID, run.continueSessionID);
        const messages = await this.ctx.session.context({ sessionID: child.id }).catch(() => []);
        priorAssistantCount = Array.isArray(messages) ? messages.filter((m) => m?.type === "assistant").length : 0;
      } else {
        child = await this.ctx.session.create({
          parentID: run.parentSessionID,
          title: `Delegate: ${Array.from(run.description).slice(0, 120).join("")}`,
          agent: run.agent,
          model: run.model,
          permissions: Array.isArray(parent.permissions) ? parent.permissions : [],
          metadata: {
            ...(isRecord(parent.metadata) ? parent.metadata : {}),
            opencodeAgyClientDelegate: { delegationID: run.delegationID, parentSessionID: run.parentSessionID, agent: run.agent, description: run.description },
          },
        });
        if (!child?.id || child.parentID !== run.parentSessionID) {
          throw new DelegationFailure("CHILD_FAILED", "OpenCode did not return a linked child session");
        }
      }

      run.childSessionID = child.id;
      this.childRuns.set(child.id, run);
      this.checkChildModel(run, child);
      await this.waitWithAbort(Promise.resolve(this.ctx.session.prompt({ sessionID: child.id, text: prompt, delivery: "steer" })), run);
      return { childSessionID: child.id, priorAssistantCount };
    } catch (error) {
      if (run.childSessionID && !run.childSettled) await this.settleChild(run).catch(() => {});
      throw error;
    }
  }

  private recordCompletedRun(run: Delegation, status: CompletedRunRecord["status"], detail?: { errorCode?: string; errorMessage?: string }): void {
    if (!run.childSessionID) return;
    this.pruneMapByAge(this.completedRuns, (rec, now) => now - rec.finishedAt > COMPLETED_RUN_TTL_MS);
    this.completedRuns.set(run.childSessionID, {
      childSessionID: run.childSessionID,
      delegationID: run.delegationID,
      parentSessionID: run.parentSessionID,
      agent: run.agent,
      description: run.description,
      background: run.background,
      status,
      startedAt: run.startedAt,
      finishedAt: Date.now(),
      toolCalls: run.toolCalls,
      ...detail,
    });
  }

  private lookupAllowedTarget(agentName: string, subagents: ReadonlyMap<string, SubagentTarget>): SubagentTarget {
    if (agentName === "general" && !this.options.allowGeneralAgent) {
      throw new DelegationFailure("AGENT_NOT_ALLOWED", 'The "general" delegate agent requires an explicit plugin opt-in');
    }
    const target = subagents.get(agentName);
    if (!target) {
      const available = [...subagents.keys()].sort().join(", ") || "none";
      throw new DelegationFailure("AGENT_NOT_ALLOWED", `Delegate agent "${agentName}" is not an allowed non-opencode-agy-client subagent (available: ${available})`);
    }
    return target;
  }

  private async resolveDelegateTarget(
    validated: Extract<ValidatedDelegateInput, { readonly action: "run" }>,
    subagents: ReadonlyMap<string, SubagentTarget>,
    capability: Capability,
  ): Promise<SubagentTarget> {
    if (!validated.sessionID) return this.lookupAllowedTarget(validated.agent ?? this.options.defaultAgent, subagents);
    const child = await this.verifyOwnedChildSession(capability.parentSessionID, validated.sessionID);
    const childAgent =
      typeof child.agent === "string" && child.agent.trim()
        ? child.agent.trim()
        : isRecord(child.metadata?.opencodeAgyClientDelegate) && typeof child.metadata.opencodeAgyClientDelegate.agent === "string"
          ? child.metadata.opencodeAgyClientDelegate.agent
          : "";
    if (!childAgent) throw new DelegationFailure("INVALID_INPUT", "Delegated child session has no agent");
    if (validated.agent && validated.agent !== childAgent) {
      throw new DelegationFailure("AGENT_NOT_ALLOWED", `Requested agent "${validated.agent}" does not match existing subagent session agent "${childAgent}"`);
    }
    const target = this.lookupAllowedTarget(childAgent, subagents);
    if (child.model?.providerID === ACP_PROVIDER_ID || (child.model && !isModelSame(target.model, child.model))) {
      throw new DelegationFailure("MODEL_DRIFT", "Delegated child changed away from the configured model");
    }
    return target;
  }

  private handleRunFailure(run: Delegation, error: unknown, token: string): void {
    const code = error instanceof DelegationFailure ? error.code : run.abortCode ?? "DELEGATE_FAILED";
    const status: CompletedRunRecord["status"] =
      code === "TIMEOUT"
        ? "timed_out"
        : ["CANCELLED", "PARENT_INTERRUPTED", "CHILD_INTERRUPTED", "REVOKED", "DISPOSED"].includes(code)
          ? "cancelled"
          : "failed";
    this.recordCompletedRun(run, status, { errorCode: code, errorMessage: sanitizeText(errorText(error), [token], 500) || "Delegation failed" });
  }

  private async finalizeChildOutput(run: Delegation, childSessionID: string, priorAssistantCount: number, token: string) {
    const final = await this.waitForChild(run, childSessionID, priorAssistantCount);
    const limited = limitUtf8(sanitizeText(final.text, [token], 1_000_000), this.options.maxOutputBytes);
    if (!limited.text.trim()) throw new DelegationFailure("EMPTY_RESPONSE", "Delegated child returned no text");
    this.throwIfAborted(run);
    run.childSettled = true;
    this.recordCompletedRun(run, "completed");
    return { text: limited.text, truncated: limited.truncated, finish: final.finish };
  }

  private async completeBackgroundRun(run: Delegation, childSessionID: string, priorAssistantCount: number, capability: Capability): Promise<void> {
    try {
      await this.finalizeChildOutput(run, childSessionID, priorAssistantCount, capability.token);
      run.succeeded = true;
      capability.lastUsedAt = Date.now();
    } catch (error) {
      if (run.childSessionID && !run.childSettled) await this.settleChild(run).catch(() => {});
      this.handleRunFailure(run, error, capability.token);
    } finally {
      this.finishRun(run, false);
    }
  }

  private getDelegationsStatus(capability: Capability, sessionID?: string): { content: string; metadata: Record<string, unknown> } {
    this.pruneMapByAge(this.completedRuns, (rec, now) => now - rec.finishedAt > COMPLETED_RUN_TTL_MS);
    const active = this.activeParentRuns(capability.parentSessionID)
      .filter((r) => !sessionID || r.childSessionID === sessionID || r.continueSessionID === sessionID)
      .map((r) => ({ delegationID: r.delegationID, childSessionID: r.childSessionID ?? r.continueSessionID, agent: r.agent, description: r.description, background: r.background, elapsedMs: Date.now() - r.startedAt, toolCalls: r.toolCalls, status: "running" as const }));
    const completed = [...this.completedRuns.values()]
      .filter((c) => c.parentSessionID === capability.parentSessionID && (!sessionID || c.childSessionID === sessionID))
      .map((c) => ({ delegationID: c.delegationID, childSessionID: c.childSessionID, agent: c.agent, description: c.description, background: c.background, durationMs: c.finishedAt - c.startedAt, toolCalls: c.toolCalls, status: c.status, ...(c.errorCode ? { errorCode: c.errorCode } : {}), ...(c.errorMessage ? { errorMessage: c.errorMessage } : {}) }));

    const lines = [`Active delegations: ${active.length} (global active: ${this.delegations.size})`];
    for (const r of active) lines.push(`- [running${r.background ? ", background" : ""}] ${r.childSessionID ?? "(starting)"} (${r.agent}, ${r.elapsedMs}ms, ${r.toolCalls} tool calls): ${r.description}`);
    if (completed.length > 0) {
      lines.push(`Recent completed delegations: ${completed.length}`);
      for (const c of completed) lines.push(`- [${c.status}${c.errorCode ? ` [${c.errorCode}]` : ""}] ${c.childSessionID} (${c.agent}, ${c.durationMs}ms, ${c.toolCalls} tool calls): ${c.description}`);
    } else if (active.length === 0) {
      lines.push(sessionID ? `No active or recent delegation found for session "${sessionID}".` : "No active or recent delegations for this session.");
    }
    return { content: lines.join("\n"), metadata: { active, completed } };
  }

  private async cancelDelegationsByRequest(capability: Capability, sessionID?: string): Promise<{ content: string; metadata: Record<string, unknown> }> {
    if (sessionID) {
      const run = this.childRuns.get(sessionID);
      if (!run) {
        this.pruneMapByAge(this.completedRuns, (rec, now) => now - rec.finishedAt > COMPLETED_RUN_TTL_MS);
        const done = this.completedRuns.get(sessionID);
        if (done?.parentSessionID === capability.parentSessionID) {
          return { content: `Delegated child session "${sessionID}" already finished with status "${done.status}".`, metadata: { cancelled: [], alreadyFinished: sessionID, status: done.status } };
        }
        return { content: `No active delegation found for child session "${sessionID}".`, metadata: { cancelled: [] } };
      }
      if (run.parentSessionID !== capability.parentSessionID) {
        throw new DelegationFailure("INVALID_INPUT", `Child session "${sessionID}" does not belong to this parent session`);
      }
      this.markSettledChild(sessionID);
      await this.cancelRun(run, "CANCELLED", "Delegation cancelled by request");
      return { content: `Cancelled delegated child session "${sessionID}" (${run.agent}).`, metadata: { cancelled: [sessionID] } };
    }
    const runs = this.activeParentRuns(capability.parentSessionID);
    if (runs.length === 0) return { content: "No active delegations to cancel for this session.", metadata: { cancelled: [] } };
    for (const r of runs) this.markSettledChild(r.childSessionID);
    await Promise.allSettled(runs.map((run) => this.cancelRun(run, "CANCELLED", "Delegation cancelled by request")));
    const cancelledIds = runs.map((r) => r.childSessionID ?? r.delegationID);
    return { content: `Cancelled ${runs.length} active delegation(s): ${cancelledIds.join(", ")}.`, metadata: { cancelled: cancelledIds } };
  }

  private async validateParent(parentSessionID: string, cwd: string): Promise<SessionInfo> {
    const info = await this.ctx.session.get({ sessionID: parentSessionID }).catch(() => undefined);
    if (!info || info.id !== parentSessionID) throw new DelegationFailure("INVALID_PARENT", "Parent session was not found");
    if (info.parentID) throw new DelegationFailure("DEPTH_LIMIT", "Delegation is allowed only from a root session");
    if (info.time?.archived) throw new DelegationFailure("INVALID_PARENT", "Parent session is archived");
    if (isRecord(info.metadata) && Object.prototype.hasOwnProperty.call(info.metadata, "opencodeAgyClientDelegate")) {
      throw new DelegationFailure("DEPTH_LIMIT", "Delegation is not allowed from a derived delegation session");
    }
    if (info.model?.providerID !== ACP_PROVIDER_ID) {
      throw new DelegationFailure("PROVIDER_MISMATCH", `Parent session must use the ${ACP_PROVIDER_ID} provider`);
    }
    if (isOrchestratorModel(info.model?.id ?? info.model?.modelID)) {
      throw new DelegationFailure("MODEL_UNSUPPORTED", "OpenCode subagent delegation is disabled for Antigravity Orchestrator models");
    }
    const dir = info.location?.directory;
    if (typeof dir !== "string" || !isPathInsideRoot(this.workspaceRoot, canonicalPath(dir))) {
      throw new DelegationFailure("WORKSPACE_MISMATCH", "Parent session is outside this plugin workspace");
    }
    if (!isPathInsideRoot(canonicalPath(dir), canonicalPath(cwd))) {
      throw new DelegationFailure("WORKSPACE_MISMATCH", "Delegation directory is outside the parent session directory");
    }
    return info;
  }

  private async revalidateParent(run: Delegation): Promise<SessionInfo> {
    try {
      return await this.validateParent(run.parentSessionID, run.parentCwd);
    } catch (error) {
      await this.revokeSession(run.parentSessionID).catch(() => {});
      throw error;
    }
  }

  private async requestApproval(run: Delegation): Promise<void> {
    const approval = Promise.resolve().then(() =>
      this.ctx.permission.assert({
        sessionID: run.parentSessionID,
        action: DELEGATE_PERMISSION_ACTION,
        resources: [run.agent],
        metadata: { delegationID: run.delegationID, description: run.description, agent: run.agent, model: formatModel(run.model), cwd: run.parentCwd },
      }),
    );
    try {
      await this.waitWithAbort(approval, run);
    } catch (error) {
      if (run.abortCode || Date.now() >= run.deadline) await this.cleanupApproval(run);
      if (error instanceof DelegationFailure) throw error;
      throw new DelegationFailure("APPROVAL_DENIED", sanitizeText(errorText(error)) || "Delegation approval was denied");
    }
    if (run.abortCode || run.controller.signal.aborted || Date.now() >= run.deadline) {
      await this.cleanupApproval(run);
      if (!run.abortCode) this.abortRun(run, "TIMEOUT", `Delegation timed out after ${this.options.timeoutMs}ms`);
      throw this.abortFailure(run);
    }
  }

  private async cleanupApproval(run: Delegation): Promise<void> {
    try {
      const pending = await this.ctx.permission.list({ sessionID: run.parentSessionID });
      for (const req of Array.isArray(pending) ? pending : []) {
        if (req?.action === DELEGATE_PERMISSION_ACTION && req.metadata?.delegationID === run.delegationID) {
          await this.ctx.permission.reply({ sessionID: run.parentSessionID, requestID: req.id, decision: "reject", message: "Delegation approval window ended" }).catch(() => {});
        }
      }
    } catch {}
  }

  private async waitForChild(run: Delegation, childSessionID: string, priorAssistantCount = 0): Promise<{ text: string; finish?: string }> {
    for (let attempt = 0; attempt < 12; attempt += 1) {
      this.throwIfAborted(run);
      await this.waitWithAbort(Promise.resolve(this.ctx.session.wait({ sessionID: childSessionID })), run);
      this.throwIfAborted(run);
      const info = await this.ctx.session.get({ sessionID: childSessionID }).catch(() => undefined);
      if (!info) throw new DelegationFailure("CHILD_FAILED", "Delegated child session was not found");
      this.checkChildModel(run, info);
      if (info.outcome === "failed" || info.outcome === "interrupted") {
        const detail = info.error !== undefined ? sanitizeText(errorText(info.error)) : "";
        throw new DelegationFailure(
          info.outcome === "interrupted" ? "CHILD_INTERRUPTED" : "CHILD_FAILED",
          detail || (info.outcome === "interrupted" ? "Delegated child was interrupted" : "Delegated child failed"),
        );
      }
      const messages = await this.ctx.session.context({ sessionID: childSessionID }).catch(() => {
        throw new DelegationFailure("CHILD_FAILED", "Could not read the delegated child context");
      });
      const assistant = messages.filter((m) => m?.type === "assistant").slice(priorAssistantCount).at(-1);
      if (assistant) {
        if (assistant.error !== undefined) throw new DelegationFailure("CHILD_FAILED", sanitizeText(errorText(assistant.error)) || "Delegated child failed");
        if (assistant.finish !== "tool-calls") {
          const text = (Array.isArray(assistant.content) ? assistant.content : [])
            .filter((p: any) => p?.type === "text" && typeof p.text === "string" && p.text)
            .map((p: any) => p.text)
            .join("\n");
          if (text.trim()) {
            this.throwIfAborted(run);
            return { text, finish: typeof assistant.finish === "string" ? assistant.finish : undefined };
          }
          if (assistant.time?.completed !== undefined || assistant.finish !== undefined) {
            throw new DelegationFailure("EMPTY_RESPONSE", "Delegated child returned no text");
          }
        }
      }
      await delay(150);
    }
    throw new DelegationFailure("EMPTY_RESPONSE", "Delegated child returned no text");
  }

  private checkChildModel(run: Delegation, info: SessionInfo): void {
    if (info.agent !== undefined && info.agent !== run.agent) {
      this.abortRun(run, "AGENT_DRIFT", "Delegated child changed away from the configured agent");
      throw this.abortFailure(run);
    }
    if (info.model?.providerID === ACP_PROVIDER_ID || (info.model && !isModelSame(run.model, info.model))) {
      this.abortRun(run, "MODEL_DRIFT", info.model?.providerID === ACP_PROVIDER_ID ? "Delegated child switched to the opencode-agy-client provider" : "Delegated child changed away from the configured model");
      throw this.abortFailure(run);
    }
  }

  private evaluatePermission(event: any): void {
    try {
      const run = this.childRuns.get(event.sessionID);
      if (event.action === DELEGATE_PERMISSION_ACTION) {
        if (run) {
          event.effect = "deny";
          event.message = "Delegated child sessions cannot start another delegation.";
        } else if (event.effect !== "deny" && event.effect !== "allow") {
          event.effect = "ask";
          const desc = typeof event.metadata?.description === "string" ? sanitizeText(event.metadata.description, [], 200) : "";
          event.message = desc ? `Approve one OpenCode delegation for "${desc}" from this Antigravity session.` : "Approve one OpenCode delegation from this Antigravity session.";
        }
        return;
      }
      if (!run) return;
      const action = String(event.action ?? "").toLowerCase();
      const namespace = typeof event.metadata?.namespace === "string" ? event.metadata.namespace.trim() : "";
      if (isBlockedDelegationName(action, namespace) || action === "agy") {
        event.effect = "deny";
        event.message = `Action ${event.action} is disabled for delegated sessions.`;
        return;
      }
      if (run.readOnly && EDIT_ACTIONS.has(action)) {
        event.effect = "deny";
        event.message = `Action ${event.action} is disabled for read-only delegated sessions.`;
        return;
      }
      const checked = [...(Array.isArray(event.resources) ? event.resources : []), ...(typeof event.metadata?.path === "string" ? [event.metadata.path] : [])];
      if (action === "shell" || action === "bash") {
        if (checked.some((r) => typeof r === "string" && isAgyCommand(r))) {
          event.effect = "deny";
          event.message = "Delegated sessions cannot invoke agy.";
          return;
        }
        if (checked.some((r) => typeof r === "string" && hasSensitiveShellToken(r))) {
          event.effect = "deny";
          event.message = "Delegated sessions cannot access credential or secret paths.";
          return;
        }
        return;
      }
      if (checked.some(isSensitiveResource)) {
        event.effect = "deny";
        event.message = "Delegated sessions cannot access credential or secret paths.";
        return;
      }
      if (READ_SEARCH_ACTIONS.has(action) && event.effect !== "deny") {
        const insideWorkspace = (checked.length > 0 ? checked : ["."]).every((r) => {
          const resolved = resolveResourcePath(run.parentCwd, r);
          return !resolved || isPathInsideRoot(run.parentCwd, resolved);
        });
        if (insideWorkspace) event.effect = "allow";
      }
    } catch {}
  }

  private prepareChildContext(event: any): void {
    try {
      const run = this.childRuns.get(event.sessionID);
      if (run && isRecord(event.tools)) {
        for (const name of Object.keys(event.tools)) {
          const lower = name.toLowerCase();
          if (isBlockedDelegationName(lower) || lower === "agy" || (run.readOnly && EDIT_ACTIONS.has(lower))) {
            delete event.tools[name];
          }
        }
      }
    } catch {}
  }

  private beforeTool(event: any): void {
    const run = this.childRuns.get(event.sessionID);
    if (!run) return;
    if (++run.toolCalls > this.options.maxToolCalls) {
      void this.cancelRun(run, "TOOL_LIMIT", `Delegation exceeded the ${this.options.maxToolCalls} tool-call limit`).catch(() => {});
      throw new Error(`Delegation tool-call limit (${this.options.maxToolCalls}) exceeded`);
    }
    const namespace = typeof event.info?.options?.namespace === "string" ? event.info.options.namespace.trim() : undefined;
    const rawTool = String(event.tool ?? "unknown");
    const lower = rawTool.toLowerCase();
    const toolName = sanitizeText(rawTool, [], 120) || "unknown";
    if (isBlockedDelegationName(lower, namespace) || lower === "agy") {
      throw new Error(`Tool ${toolName} is disabled for delegated sessions`);
    }
    if (run.readOnly && EDIT_ACTIONS.has(lower)) {
      throw new Error(`Tool ${toolName} is disabled for read-only delegated sessions`);
    }
    if (lower === "shell" || lower === "bash") {
      const cmd = event.args?.command ?? event.input?.command ?? event.args?.CommandLine ?? event.input?.CommandLine;
      if (typeof cmd === "string") {
        if (isAgyCommand(cmd)) throw new Error("Delegated sessions cannot invoke agy");
        if (hasSensitiveShellToken(cmd)) throw new Error("Delegated sessions cannot access credential or secret paths");
      }
    }
  }

  private waitWithAbort<T>(promise: Promise<T>, run: Delegation): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (run.controller.signal.aborted) return reject(this.abortFailure(run));
      const cleanup = () => run.controller.signal.removeEventListener("abort", onAbort);
      const onAbort = () => { cleanup(); reject(this.abortFailure(run)); };
      run.controller.signal.addEventListener("abort", onAbort, { once: true });
      promise.then((v) => { cleanup(); resolve(v); }, (e) => { cleanup(); reject(e); });
    });
  }

  private throwIfAborted(run: Delegation): void {
    if (!run.controller.signal.aborted && Date.now() >= run.deadline) this.abortRun(run, "TIMEOUT", `Delegation timed out after ${this.options.timeoutMs}ms`);
    if (run.controller.signal.aborted) throw this.abortFailure(run);
  }

  private abortRun(run: Delegation, code: string, message: string): void {
    if (!run.abortCode) {
      run.abortCode = code;
      run.abortMessage = message;
    }
    if (!run.controller.signal.aborted) run.controller.abort();
  }

  private abortFailure = (run: Delegation) => new DelegationFailure(run.abortCode ?? "CANCELLED", run.abortMessage ?? "Delegation was cancelled");

  private async cancelRun(run: Delegation, code: string, message: string): Promise<void> {
    this.abortRun(run, code, message);
    if (!run.childSessionID) await this.cleanupApproval(run);
    await this.settleChild(run);
  }

  private async settleChild(run: Delegation): Promise<void> {
    if (!run.childSessionID || run.childSettled) return;
    if (run.settlePromise) return run.settlePromise;
    run.settlePromise = (async () => {
      const id = run.childSessionID!;
      try {
        const pending = await this.withTimeout(Promise.resolve(this.ctx.permission.list({ sessionID: id })), CHILD_INTERRUPT_MS);
        for (const req of Array.isArray(pending) ? pending : []) {
          if (req?.id) await this.ctx.permission.reply({ sessionID: id, requestID: req.id, decision: "reject", message: "Delegation interrupted" }).catch(() => {});
        }
      } catch {}
      await this.withTimeout(Promise.resolve(this.ctx.session.interrupt({ sessionID: id })), CHILD_INTERRUPT_MS).catch(() => {});
      let settled = false;
      try {
        await this.withTimeout(Promise.resolve(this.ctx.session.wait({ sessionID: id })), CHILD_SETTLE_MS);
        settled = true;
      } catch {}
      if (!settled) await this.withTimeout(Promise.resolve(this.ctx.session.remove({ sessionID: id })), CHILD_SETTLE_MS).catch(() => {});
      run.childSettled = true;
    })().finally(() => {
      run.settlePromise = undefined;
    });
    await run.settlePromise;
  }

  private withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Delegate child did not settle")), ms);
      timer.unref?.();
      promise.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
    });
  }

  private finishRun(run: Delegation, recordSettledForeground = true): void {
    if (run.timer) clearTimeout(run.timer);
    if (recordSettledForeground && !run.background && run.childSessionID) {
      this.markSettledChild(run.childSessionID);
    }
    this.delegations.delete(run.delegationID);
    const parentSet = this.parentDelegations.get(run.parentSessionID);
    if (parentSet) {
      parentSet.delete(run.delegationID);
      if (parentSet.size === 0) this.parentDelegations.delete(run.parentSessionID);
    }
    if (run.childSessionID && this.childRuns.get(run.childSessionID) === run) this.childRuns.delete(run.childSessionID);
  }

  private async disposeHooks(): Promise<void> {
    for (const reg of this.registrations.splice(0).reverse()) await Promise.resolve(reg.dispose()).catch(() => {});
  }
}
