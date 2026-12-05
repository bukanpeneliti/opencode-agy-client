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
  wrapMcpResult,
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
  readonly maxConcurrency: number;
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

interface PermissionRule {
  readonly action: string;
  readonly resource: string;
  readonly effect: "allow" | "deny" | "ask";
}

interface SessionInfo {
  readonly id: string;
  readonly parentID?: string;
  readonly agent?: string;
  readonly model?: SessionModelRef;
  readonly location?: { readonly directory: string };
  readonly metadata?: Record<string, unknown>;
  readonly permissions?: ReadonlyArray<PermissionRule>;
  readonly outcome?: "succeeded" | "failed" | "interrupted";
  readonly error?: unknown;
  readonly time?: { readonly archived?: number };
}

interface AssistantMessage {
  readonly type: "assistant";
  readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
  readonly finish?: unknown;
  readonly error?: unknown;
  readonly time?: { readonly completed?: number };
}

interface DelegateContext {
  readonly session: {
    get(input: { readonly sessionID: string }): Promise<SessionInfo>;
    create(input: {
      readonly parentID: string;
      readonly title: string;
      readonly agent: string;
      readonly model: SessionModelRef;
      readonly permissions: ReadonlyArray<PermissionRule>;
      readonly metadata: Record<string, unknown>;
    }): Promise<SessionInfo>;
    prompt(input: {
      readonly sessionID: string;
      readonly text: string;
      readonly delivery?: "steer" | "queue";
    }): Promise<unknown>;
    wait(input: { readonly sessionID: string }): Promise<void>;
    context(input: { readonly sessionID: string }): Promise<ReadonlyArray<AssistantMessage>>;
    interrupt(input: { readonly sessionID: string }): Promise<void>;
    remove(input: { readonly sessionID: string }): Promise<void>;
    hook(name: "context", cb: (input: any) => void | Promise<void>): Promise<{ dispose(): Promise<void> | void }>;
  };
  readonly permission: {
    assert(input: {
      readonly sessionID: string;
      readonly action: string;
      readonly resources: ReadonlyArray<string>;
      readonly metadata?: Record<string, unknown>;
    }): Promise<void>;
    list(input: { readonly sessionID: string }): Promise<ReadonlyArray<any>>;
    reply(input: {
      readonly sessionID: string;
      readonly requestID: string;
      readonly decision: "once" | "always" | "reject";
      readonly message?: string;
    }): Promise<void>;
    hook(name: "evaluate", cb: (input: any) => void | Promise<void>): Promise<{ dispose(): Promise<void> | void }>;
  };
  readonly tool: {
    hook(name: "execute.before", cb: (input: any) => void | Promise<void>): Promise<{ dispose(): Promise<void> | void }>;
  };
  readonly model: {
    list(input: {
      readonly location: { readonly directory: string };
      readonly types?: ReadonlyArray<string>;
    }): Promise<{ readonly data: ReadonlyArray<any> }>;
  };
  readonly agent?: {
    list(input: {
      readonly location: { readonly directory: string };
    }): Promise<{ readonly data: ReadonlyArray<any> }>;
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
  readonly background: boolean;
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
  readonly outputPreview?: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

type ValidatedDelegateInput =
  | {
      readonly action: "run";
      readonly description: string;
      readonly prompt: string;
      readonly agent?: string;
      readonly sessionID?: string;
      readonly background: boolean;
    }
  | {
      readonly action: "status" | "cancel";
      readonly sessionID?: string;
    };

class DelegationFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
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
const MAX_SETTLED_NOTICES = 100;
const COMPLETED_RUN_TTL_MS = 10 * 60_000;
const MAX_COMPLETED_RUNS = 100;
const CATALOG_CACHE_TTL_MS = 30_000;
const AGENT_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

const READ_SEARCH_ACTIONS = new Set(["read", "glob", "grep", "list", "search", "find"]);
const WEB_ACTIONS = new Set(["webfetch", "websearch", "fetch"]);
const EXPLORE_ACTIONS = new Set([...READ_SEARCH_ACTIONS, ...WEB_ACTIONS, "skill"]);
const GENERAL_ACTIONS = new Set([...EXPLORE_ACTIONS, "edit", "write", "patch", "delete", "move"]);
const PATH_ACTIONS = new Set([...READ_SEARCH_ACTIONS, "edit", "write", "patch", "delete", "move", "skill"]);

const DENIED_TOOL_ACTIONS = [
  "shell",
  "execute",
  "code_execute",
  "mcp_code_execute",
  "opencode_execute",
  "subagent",
  "agy",
  "task",
  "delegate",
  "opencode_delegate",
  "opencode-delegate_run",
  "opencode-delegate_status",
  "opencode-delegate_cancel",
  "opencode-delegate_opencode_delegate",
  "external_directory",
  "credential",
  "credential_activate",
  "browser",
  "browse",
  "machine",
  "machine_forward",
  "pty",
  "opencode_list_mcp_resources",
  "opencode_read_mcp_resource",
  "opencode_list_mcp_events",
  "opencode_worktree_create",
  "*.*",
  "*_*",
];
const SENSITIVE_GLOBS = [
  "*.env",
  "*.env.*",
  "*/.ssh/*",
  ".ssh/*",
  "*/.aws/*",
  ".aws/*",
  "*/.gnupg/*",
  "*/.kube/*",
  "*/.git-credentials",
  "*/.netrc",
  "*/.npmrc",
  "*/.vault-token",
  "*/credentials",
  "*/credentials.json",
  "*/service-account*.json",
  "*/id_rsa*",
  "*/id_ed25519*",
  "*/id_ecdsa*",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
];
const ENV_TEMPLATE_GLOBS = ["*.env.example", "*.env.sample", "*.env.template"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.floor(value)))
    : fallback;
}

function canonicalPath(input: string): string {
  const resolved = path.resolve(input);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizeText(text: string, secrets: string[] = [], maxChars = MAX_ERROR_CHARS): string {
  const stripped = text
    .slice(0, 1_000_000)
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-_]/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "")
    .replace(/\r\n?/g, "\n");
  return scrubSecrets(stripped, secrets).trim().slice(0, maxChars);
}

function limitUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const full = Buffer.from(text, "utf8");
  if (full.byteLength <= maxBytes) return { text, truncated: false };
  const marker = "\n[truncated]";
  const markerBytes = Buffer.byteLength(marker, "utf8");
  if (maxBytes <= markerBytes) {
    return { text: Buffer.from(marker, "utf8").subarray(0, maxBytes).toString("utf8"), truncated: true };
  }
  const budget = maxBytes - markerBytes;
  let prefix = full.subarray(0, budget).toString("utf8");
  while (Buffer.byteLength(prefix, "utf8") > budget) prefix = prefix.slice(0, -1);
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

function formatModel(model: DelegateModel): string {
  return `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`;
}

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

function childPermissions(): PermissionRule[] {
  return [
    ...DENIED_TOOL_ACTIONS.map((action) => ({ action, resource: "*", effect: "deny" as const })),
    ...SENSITIVE_GLOBS.map((resource) => ({ action: "*", resource, effect: "deny" as const })),
    ...ENV_TEMPLATE_GLOBS.map((resource) => ({ action: "read", resource, effect: "allow" as const })),
  ];
}

function buildDelegateInstructions(subagents: readonly SubagentTarget[]): string {
  const sorted = [...subagents].sort((a, b) => a.id.localeCompare(b.id));
  const agentIds = sorted.map((a) => a.id);
  const summary = sorted
    .map((a) => `- ${a.id}${a.readOnly ? " [read-only]" : ""}${a.description ? `: ${a.description}` : ""}`)
    .join("\n");
  return (
    "Delegate scoped tasks to OpenCode subagents. When the user addresses an OpenCode subagent " +
    "with @<agent-name> (for example, @explore or @deepseek-flash), invoke run with " +
    "agent set to that name (without @) and a self-contained prompt. Multiple independent calls can " +
    "run concurrently up to the broker concurrency limit. Pass background: true to launch a " +
    "subagent asynchronously, sessionID to continue a previous subagent session, and use " +
    "status / cancel to check or cancel active subagents.\n\n" +
    `Available subagents (${agentIds.join(", ")}):\n${summary}`
  );
}

function buildDelegateTools(subagents: readonly SubagentTarget[]) {
  const agents = [...subagents].map((a) => a.id).sort((a, b) => a.localeCompare(b));
  return [
    {
      name: DELEGATE_TOOL_NAME,
      title: "Delegate Run",
      description:
        "Delegate a scoped task to an OpenCode subagent, continue an existing subagent session via sessionID, " +
        'or launch a background subagent with background: true. Map @<agent-name> mentions in user prompts ' +
        'to the "agent" parameter (without @). The prompt must be self-contained.',
      inputSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          description: {
            type: "string",
            minLength: 1,
            maxLength: 200,
            description: "Short label for the delegated task, at most 200 characters.",
          },
          prompt: {
            type: "string",
            minLength: 1,
            maxLength: MAX_PROMPT_BYTES,
            description: "Self-contained task or follow-up prompt for the subagent. Maximum 16384 UTF-8 bytes.",
          },
          agent: {
            type: "string",
            ...(agents.length > 0 ? { enum: agents } : {}),
            description:
              `OpenCode subagent to run (available: ${agents.join(", ")}). ` +
              'Strip any leading "@" from @<agent-name> mentions. When omitted on a new session, the broker default runs; when continuing via sessionID, it defaults to that session\'s agent.',
          },
          sessionID: {
            type: "string",
            minLength: 1,
            maxLength: 128,
            description: "Optional child session ID returned by an earlier run call to continue that subagent conversation.",
          },
          background: {
            type: "boolean",
            description:
              "When true, starts the subagent in the background and returns immediately with its sessionID; completion wakes this session.",
          },
        },
        required: ["description", "prompt"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    {
      name: DELEGATE_STATUS_TOOL_NAME,
      title: "Delegate Status",
      description: "Check active and recently completed OpenCode subagent delegations for this session.",
      inputSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          sessionID: {
            type: "string",
            minLength: 1,
            maxLength: 128,
            description: "Optional child session ID to filter status.",
          },
        },
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    {
      name: DELEGATE_CANCEL_TOOL_NAME,
      title: "Delegate Cancel",
      description: "Cancel one running OpenCode subagent by child sessionID, or all active delegations when omitted.",
      inputSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          sessionID: {
            type: "string",
            minLength: 1,
            maxLength: 128,
            description: "Optional child session ID to cancel; omit to cancel all active delegations.",
          },
        },
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
  ];
}

/**
 * Validates and normalizes `delegate` plugin options.
 *
 * @throws {TypeError} When model selection or defaultAgent is invalid, or selects `opencode-agy-client`.
 */
export function normalizeDelegateOptions(raw: unknown): NormalizedDelegateOptions {
  const input = isRecord(raw) ? raw : {};
  let model: DelegateModel = { ...DELEGATE_DEFAULT_MODEL };
  if (input.model !== undefined) {
    if (!isRecord(input.model)) throw new TypeError("delegate.model must be an object");
    const providerID = typeof input.model.providerID === "string" ? input.model.providerID.trim() : "";
    const id = typeof input.model.id === "string" ? input.model.id.trim() : "";
    if (!providerID) throw new TypeError("delegate.model.providerID must be a non-empty string");
    if (!id) throw new TypeError("delegate.model.id must be a non-empty string");
    if (providerID.toLowerCase() === ACP_PROVIDER_ID) {
      throw new TypeError("delegate.model must not use the opencode-agy-client provider");
    }
    let variant: string | undefined;
    if (input.model.variant !== undefined) {
      if (typeof input.model.variant !== "string" || !input.model.variant.trim()) {
        throw new TypeError("delegate.model.variant must be a non-empty string when set");
      }
      variant = input.model.variant.trim();
      if (variant.toLowerCase() === "default") variant = undefined;
    }
    model = variant ? { providerID, id, variant } : { providerID, id };
  }
  let defaultAgent = "explore";
  if (input.defaultAgent !== undefined) {
    if (typeof input.defaultAgent !== "string" || !AGENT_ID_PATTERN.test(input.defaultAgent.trim())) {
      throw new TypeError("delegate.defaultAgent must be a valid agent identifier");
    }
    defaultAgent = input.defaultAgent.trim();
  }
  return Object.freeze({
    enabled: input.enabled !== false,
    model: Object.freeze(model),
    defaultAgent,
    allowGeneralAgent: input.allowGeneralAgent !== false,
    timeoutMs: clampInt(input.timeoutMs, 300_000, 5_000, 1_800_000),
    maxOutputBytes: clampInt(input.maxOutputBytes, 32_768, 1_024, 32_768),
    maxToolCalls: clampInt(input.maxToolCalls, 64, 1, 256),
    maxConcurrency: clampInt(input.maxConcurrency, 2, 1, 8),
  });
}

/**
 * Local loopback HTTP MCP server and security broker for delegated OpenCode child sessions.
 */
export class DelegationBroker {
  private readonly workspaceRoot: string;
  private readonly options: NormalizedDelegateOptions;
  private readonly mcpServer: LoopbackMcpHttpServer<Capability>;
  private readonly delegations = new Map<string, Delegation>();
  private readonly parentDelegations = new Map<string, Set<string>>();
  private readonly childRuns = new Map<string, Delegation>();
  private readonly settledChildren = new Map<string, number>();
  private readonly completedRuns = new Map<string, CompletedRunRecord>();
  private readonly activeRpcCalls = new Map<string | number, () => void>();
  private readonly cancelledRequests = new Set<string | number>();
  private readonly subagentCache = new Map<string, { expiresAt: number; data: ReadonlyMap<string, SubagentTarget> }>();
  private readonly modelCatalogCache = new Map<string, { expiresAt: number; data: ReadonlyArray<any> }>();
  private readonly registrations: { dispose(): Promise<void> | void }[] = [];
  private startPromise?: Promise<void>;
  private started = false;
  private disposed = false;

  constructor(
    private readonly ctx: DelegateContext,
    workspaceRoot: string,
    options?: Partial<DelegateOptions>,
  ) {
    if (typeof workspaceRoot !== "string" || !workspaceRoot.trim()) {
      throw new TypeError("DelegationBroker requires a workspace root");
    }
    this.workspaceRoot = canonicalPath(workspaceRoot);
    this.options = normalizeDelegateOptions(options ?? {});
    this.mcpServer = new LoopbackMcpHttpServer<Capability>({
      label: "DelegationBroker",
      maxBodyBytes: MAX_REQUEST_BYTES,
      formatError: (error) => sanitizeText(errorText(error)),
      onRpc: (cap, message, signal) => this.handleMcpRpc(cap, message, signal),
      onNotification: (_cap, message) => this.handleMcpNotification(message),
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
        await this.installHooks();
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
    if (typeof parentSessionID !== "string" || !parentSessionID) {
      throw new DelegationFailure("INVALID_PARENT", "A parent session ID is required");
    }
    if (typeof cwd !== "string" || !cwd.trim()) {
      throw new DelegationFailure("INVALID_WORKSPACE", "A workspace directory is required");
    }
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
    const existing = this.mcpServer.getCapability(parentSessionID);
    const sameCwd =
      existing &&
      (process.platform === "win32"
        ? existing.cwd.toLowerCase() === boundCwd.toLowerCase()
        : existing.cwd === boundCwd);
    if (existing && sameCwd) {
      existing.lastUsedAt = Date.now();
      return {
        sessionID: existing.sessionID,
        parentSessionID: existing.parentSessionID,
        cwd: existing.cwd,
        token: existing.token,
        tokenHash: existing.tokenHash,
        issuedAt: existing.issuedAt,
        lastUsedAt: existing.lastUsedAt,
      };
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
    this.mcpServer.setCapability(parentSessionID, cap);
    return {
      sessionID: cap.sessionID,
      parentSessionID: cap.parentSessionID,
      cwd: cap.cwd,
      token: cap.token,
      tokenHash: cap.tokenHash,
      issuedAt: cap.issuedAt,
      lastUsedAt: cap.lastUsedAt,
    };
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
    this.pruneSettledChildren();
    return this.settledChildren.delete(childSessionID);
  }

  consumeSettledChildNotices(childSessionIDs: readonly string[]): boolean {
    this.pruneSettledChildren();
    if (childSessionIDs.length === 0) return false;
    if (!childSessionIDs.every((id) => this.settledChildren.has(id))) return false;
    for (const id of childSessionIDs) {
      this.settledChildren.delete(id);
    }
    return true;
  }

  isSettledForegroundChild(childSessionID: string): boolean {
    this.pruneSettledChildren();
    return this.settledChildren.has(childSessionID);
  }

  private pruneSettledChildren(now = Date.now()): void {
    for (const [id, settledAt] of this.settledChildren) {
      if (now - settledAt > SETTLED_NOTICE_TTL_MS) this.settledChildren.delete(id);
    }
    while (this.settledChildren.size > MAX_SETTLED_NOTICES) {
      const oldest = this.settledChildren.keys().next().value;
      if (!oldest) break;
      this.settledChildren.delete(oldest);
    }
  }

  private pruneCompletedRuns(now = Date.now()): void {
    for (const [id, rec] of this.completedRuns) {
      if (now - rec.finishedAt > COMPLETED_RUN_TTL_MS) this.completedRuns.delete(id);
    }
    while (this.completedRuns.size > MAX_COMPLETED_RUNS) {
      const oldest = this.completedRuns.keys().next().value;
      if (!oldest) break;
      this.completedRuns.delete(oldest);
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

          const deniesEdit =
            Array.isArray(entry.permissions) &&
            entry.permissions.some(
              (p: any) => p?.action === "edit" && p?.resource === "*" && p?.effect === "deny",
            );
          const rawDesc = typeof entry?.description === "string" ? entry.description : "";
          const description = sanitizeText(rawDesc.replace(/\s+/g, " "), [], 160);
          map.set(id, { id, model, readOnly: id === "explore" || deniesEdit, description });
        }
        this.subagentCache.set(key, { expiresAt: Date.now() + CATALOG_CACHE_TTL_MS, data: map });
        return map;
      } catch {}
    }

    map.set("explore", {
      id: "explore",
      model: this.options.model,
      readOnly: true,
      description: "Fast read-only codebase exploration subagent.",
    });
    if (this.options.allowGeneralAgent) {
      map.set("general", {
        id: "general",
        model: this.options.model,
        readOnly: false,
        description: "General-purpose coding and editing subagent.",
      });
    }
    this.subagentCache.set(key, { expiresAt: Date.now() + CATALOG_CACHE_TTL_MS, data: map });
    return map;
  }

  private activeParentRuns(parentSessionID: string): Delegation[] {
    const ids = this.parentDelegations.get(parentSessionID);
    if (!ids || ids.size === 0) return [];
    const runs: Delegation[] = [];
    for (const id of ids) {
      const run = this.delegations.get(id);
      if (run) runs.push(run);
    }
    return runs;
  }

  async revokeSession(parentSessionID: string): Promise<void> {
    this.mcpServer.deleteCapability(parentSessionID);
    const runs = this.activeParentRuns(parentSessionID);
    if (runs.length > 0) {
      await Promise.allSettled(
        runs.map((run) => this.cancelRun(run, "REVOKED", "Delegation capability was revoked")),
      );
    }
  }

  async handleEvent(event: { readonly type: string; readonly data?: Record<string, unknown> }): Promise<void> {
    if (this.disposed || typeof event?.type !== "string" || !isRecord(event.data)) return;
    const { type, data } = event;
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
    if (!sessionID) return;

    if (type === "session.forked") {
      const parentID = typeof data.parentID === "string" ? data.parentID : "";
      const run = this.childRuns.get(parentID) ?? this.childRuns.get(sessionID);
      if (!run) return;
      await this.cancelRun(run, "CHILD_FORKED", "Delegated child session was forked");
      if (sessionID !== run.childSessionID) {
        await this.withTimeout(Promise.resolve(this.ctx.session.remove({ sessionID })), CHILD_SETTLE_MS).catch(() => {});
      }
      return;
    }

    const childRun = this.childRuns.get(sessionID);
    if (childRun) {
      if (typeof data.agent === "string" && data.agent && data.agent !== childRun.agent) {
        await this.cancelRun(childRun, "AGENT_DRIFT", "Delegated child changed away from the configured agent");
      } else if (type === "session.execution.interrupted") {
        childRun.childSettled = true;
        await this.cancelRun(childRun, "CHILD_INTERRUPTED", "Delegated child session was interrupted");
      } else if (type === "session.execution.failed") {
        childRun.childSettled = true;
        await this.cancelRun(childRun, "CHILD_FAILED", "Delegated child session execution failed");
      } else if (type === "session.deleted") {
        childRun.childSettled = true;
        await this.cancelRun(childRun, "CHILD_DELETED", "Delegated child session was deleted");
      } else if (type === "session.revert.committed") {
        await this.cancelRun(childRun, "CHILD_REVERTED", "Delegated child session was reverted");
      } else if (type === "session.archived" || type === "session.moved") {
        await this.cancelRun(childRun, "CHILD_MOVED", `Delegated child session was ${type === "session.archived" ? "archived" : "moved"}`);
      } else if (type === "session.model.selected") {
        const m = isRecord(data.model) && typeof data.model.providerID === "string" && typeof data.model.id === "string"
          ? { providerID: data.model.providerID, id: data.model.id, variant: typeof data.model.variant === "string" ? data.model.variant : undefined }
          : undefined;
        if (!m || !isModelSame(childRun.model, m)) {
          await this.cancelRun(childRun, "MODEL_DRIFT", "Delegated child changed away from the configured model");
        }
      }
      return;
    }

    if (!this.mcpServer.hasCapability(sessionID)) return;
    if (type === "session.execution.interrupted" || type === "session.execution.failed") {
      const runs = this.activeParentRuns(sessionID);
      if (runs.length > 0) {
        await Promise.allSettled(
          runs.map((run) =>
            this.cancelRun(
              run,
              type === "session.execution.interrupted" ? "PARENT_INTERRUPTED" : "PARENT_FAILED",
              type === "session.execution.interrupted" ? "Parent session was interrupted" : "Parent session failed",
            ),
          ),
        );
      }
    } else if (type === "session.deleted" || type === "session.archived" || type === "session.moved") {
      await this.revokeSession(sessionID);
    } else if (type === "session.model.selected") {
      if (!isRecord(data.model) || data.model.providerID !== ACP_PROVIDER_ID) {
        await this.revokeSession(sessionID);
      }
    }
  }

  getStatusSummary(): string {
    const state = this.disposed ? "disposed" : !this.options.enabled ? "disabled" : this.started ? "running" : "stopped";
    return [
      `opencode-agy-client delegation: ${state} (${DELEGATE_SERVER_NAME}, HTTP MCP), active slots: ${this.delegations.size}/${this.options.maxConcurrency}`,
      `limits: ${this.options.timeoutMs}ms wall clock, ${this.options.maxOutputBytes} output bytes, ${this.options.maxToolCalls} tool calls`,
      `model: ${formatModel(this.options.model)}; default agent: ${this.options.defaultAgent}; general: ${this.options.allowGeneralAgent ? "allowed" : "disabled"}`,
    ].join("\n");
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.started = false;
    this.mcpServer.clearCapabilities();
    if (this.startPromise) await this.startPromise.catch(() => {});
    await Promise.allSettled(
      [...this.delegations.values()].map((run) => this.cancelRun(run, "DISPOSED", "Delegation broker was disposed")),
    );
    await this.mcpServer.dispose();
    await this.disposeHooks();
    this.delegations.clear();
    this.parentDelegations.clear();
    this.childRuns.clear();
    this.settledChildren.clear();
    this.completedRuns.clear();
    this.activeRpcCalls.clear();
    this.cancelledRequests.clear();
    this.subagentCache.clear();
    this.modelCatalogCache.clear();
  }

  private handleMcpNotification(message: any): void {
    if (message?.method === "notifications/cancelled") {
      const requestId = message.params?.requestId;
      if (requestId !== undefined) {
        this.cancelledRequests.add(requestId);
        setTimeout(() => this.cancelledRequests.delete(requestId), 60_000).unref?.();
        const cancelFn = this.activeRpcCalls.get(requestId);
        if (cancelFn) cancelFn();
      }
    }
  }

  private formatMcpErrorResult(code: string, message: string, secret?: string) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              error: {
                code,
                message: sanitizeText(message, secret ? [secret] : []) || "Delegation failed",
              },
            },
            null,
            2,
          ),
        },
      ],
      isError: true,
    };
  }

  private formatMcpSuccessResult(
    toolName: string,
    result: { readonly content: string; readonly metadata: Record<string, unknown> },
  ) {
    let text = result.content;
    if (
      toolName === DELEGATE_TOOL_NAME &&
      typeof result.metadata?.childSessionID === "string" &&
      result.metadata.childSessionID
    ) {
      const agentLabel =
        typeof result.metadata.agent === "string" && result.metadata.agent
          ? result.metadata.agent
          : "unknown";
      const statusLabel =
        typeof result.metadata.status === "string" && result.metadata.status
          ? result.metadata.status
          : "completed";
      text += `\n\n[subagent session: ${result.metadata.childSessionID} | agent: ${agentLabel} | status: ${statusLabel}]`;
    }
    return { content: [{ type: "text", text }], isError: false };
  }

  private async handleMcpRpc(
    capability: Capability,
    message: any,
    abortSignal: AbortSignal,
  ): Promise<unknown> {
    const method = message.method;
    const params = message.params ?? {};
    const requestedVersion = params?._meta?.["io.modelcontextprotocol/protocolVersion"];

    const base = await dispatchBaseMcpMethod({
      serverName: DELEGATE_SERVER_NAME,
      version: SERVER_VERSION,
      method,
      params,
      ttlMs: 0,
      cacheScope: "private",
      getInstructions: async () => buildDelegateInstructions([...(await this.discoverSubagents(capability.cwd)).values()]),
    });
    if (base !== undefined) return base;

    if (method === "tools/list") {
      const subagents = await this.discoverSubagents(capability.cwd);
      return wrapMcpResult(DELEGATE_SERVER_NAME, SERVER_VERSION, requestedVersion, {
        ttlMs: 0,
        cacheScope: "private",
        tools: buildDelegateTools([...subagents.values()]),
      });
    }

    if (method === "tools/call") {
      const toolName = params.name;
      if (
        toolName !== DELEGATE_TOOL_NAME &&
        toolName !== DELEGATE_STATUS_TOOL_NAME &&
        toolName !== DELEGATE_CANCEL_TOOL_NAME
      ) {
        throw new RpcError(-32602, `Unknown tool: ${String(toolName)}`);
      }
      if (this.cancelledRequests.delete(message.id)) {
        return wrapMcpResult(
          DELEGATE_SERVER_NAME,
          SERVER_VERSION,
          requestedVersion,
          this.formatMcpErrorResult("CANCELLED", "Delegation was cancelled"),
        );
      }
      if (!this.options.enabled) {
        return wrapMcpResult(
          DELEGATE_SERVER_NAME,
          SERVER_VERSION,
          requestedVersion,
          this.formatMcpErrorResult("DISABLED", "Delegation is disabled", capability.token),
        );
      }

      try {
        const rawArgs = isRecord(params.arguments) ? { ...params.arguments, action: toolName } : { action: toolName };
        const validated = this.validateInput(rawArgs);

        if (validated.action === "status") {
          const result = this.getDelegationsStatus(capability, validated.sessionID);
          capability.lastUsedAt = Date.now();
          return wrapMcpResult(
            DELEGATE_SERVER_NAME,
            SERVER_VERSION,
            requestedVersion,
            this.formatMcpSuccessResult(toolName, result),
          );
        }

        if (validated.action === "cancel") {
          const result = await this.cancelDelegationsByRequest(capability, validated.sessionID);
          capability.lastUsedAt = Date.now();
          return wrapMcpResult(
            DELEGATE_SERVER_NAME,
            SERVER_VERSION,
            requestedVersion,
            this.formatMcpSuccessResult(toolName, result),
          );
        }

        const subagents = await this.discoverSubagents(capability.cwd);
        const target = await this.resolveDelegateTarget(validated, subagents, capability);
        const run = this.beginRun(capability, validated.description, target, {
          background: validated.background,
          continueSessionID: validated.sessionID,
        });

        const cancelForeground = (code: string, msg: string) => {
          if (!run.detached && !run.succeeded && !run.childSettled) {
            void this.cancelRun(run, code, msg).catch(() => {});
          }
        };
        const onDisconnect = () => cancelForeground("SHIM_DISCONNECTED", "Delegate client disconnected");
        abortSignal.addEventListener("abort", onDisconnect, { once: true });
        this.activeRpcCalls.set(message.id, () => cancelForeground("CANCELLED", "Delegation cancelled"));

        if (validated.background) {
          let launched = false;
          try {
            const started = await this.startChildPrompt(run, validated.prompt);
            run.detached = true;
            launched = true;
            capability.lastUsedAt = Date.now();
            const result = {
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
            };
            void this.completeBackgroundRun(run, started.childSessionID, started.priorAssistantCount, capability);
            return wrapMcpResult(
              DELEGATE_SERVER_NAME,
              SERVER_VERSION,
              requestedVersion,
              this.formatMcpSuccessResult(toolName, result),
            );
          } finally {
            abortSignal.removeEventListener("abort", onDisconnect);
            this.activeRpcCalls.delete(message.id);
            if (!launched) this.finishRun(run, false);
          }
        }

        try {
          const result = await this.executeRun(run, validated.prompt, capability.token);
          run.succeeded = true;
          capability.lastUsedAt = Date.now();
          return wrapMcpResult(
            DELEGATE_SERVER_NAME,
            SERVER_VERSION,
            requestedVersion,
            this.formatMcpSuccessResult(toolName, result),
          );
        } finally {
          abortSignal.removeEventListener("abort", onDisconnect);
          this.activeRpcCalls.delete(message.id);
          this.finishRun(run, true);
        }
      } catch (error) {
        const code = error instanceof DelegationFailure ? error.code : "DELEGATE_FAILED";
        return wrapMcpResult(
          DELEGATE_SERVER_NAME,
          SERVER_VERSION,
          requestedVersion,
          this.formatMcpErrorResult(code, errorText(error), capability.token),
        );
      }
    }

    throw new RpcError(-32601, `Unsupported method: ${String(method)}`);
  }

  private validateInput(raw: unknown): ValidatedDelegateInput {
    if (!isRecord(raw)) throw new TypeError("delegate input must be an object");
    for (const key of Object.keys(raw)) {
      if (/^(?:model|modelID|modelId|provider|providerID|providerId|session|cwd|workspace|antigravity|agy)$/i.test(key)) {
        throw new TypeError("Delegate input may not select a model, provider, session, or workspace");
      }
      if (
        key !== "action" &&
        key !== "description" &&
        key !== "prompt" &&
        key !== "agent" &&
        key !== "sessionID" &&
        key !== "background"
      ) {
        throw new TypeError(`unknown delegate field: ${key}`);
      }
    }

    let action: "run" | "status" | "cancel" = "run";
    if (raw.action !== undefined) {
      if (raw.action !== "run" && raw.action !== "status" && raw.action !== "cancel") {
        throw new TypeError("action must be run, status, or cancel");
      }
      action = raw.action;
    }

    let sessionID: string | undefined;
    if (raw.sessionID !== undefined) {
      if (typeof raw.sessionID !== "string" || !SESSION_ID_PATTERN.test(raw.sessionID.trim())) {
        throw new TypeError("sessionID must be a valid OpenCode session ID");
      }
      sessionID = raw.sessionID.trim();
    }

    if (action === "status" || action === "cancel") {
      return { action, sessionID };
    }

    if (typeof raw.description !== "string" || !raw.description.trim()) throw new TypeError("description must be a non-empty string");
    const description = raw.description.trim();
    if (Array.from(description).length > 200) throw new RangeError("description must be at most 200 characters");
    if (typeof raw.prompt !== "string" || !raw.prompt.trim()) throw new TypeError("prompt must be a non-empty string");
    if (Buffer.byteLength(raw.prompt, "utf8") > MAX_PROMPT_BYTES) {
      throw new RangeError(`prompt must be at most ${MAX_PROMPT_BYTES} UTF-8 bytes`);
    }
    let agent: string | undefined;
    if (raw.agent !== undefined) {
      if (typeof raw.agent !== "string") throw new TypeError("agent must be a non-empty string");
      const trimmed = raw.agent.trim().replace(/^@/, "");
      if (!trimmed || trimmed.length > 64 || !AGENT_ID_PATTERN.test(trimmed)) {
        throw new TypeError("agent must be a valid OpenCode subagent name");
      }
      agent = trimmed;
    }
    if (raw.background !== undefined && typeof raw.background !== "boolean") {
      throw new TypeError("background must be a boolean");
    }
    const background = raw.background === true;
    return { action: "run", description, prompt: raw.prompt, agent, sessionID, background };
  }

  private beginRun(
    cap: Capability,
    description: string,
    target: SubagentTarget,
    options?: { readonly background?: boolean; readonly continueSessionID?: string },
  ): Delegation {
    if (this.delegations.size >= this.options.maxConcurrency) {
      throw new DelegationFailure("BUSY", `Delegation concurrency limit (${this.options.maxConcurrency}) reached`);
    }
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
      background: options?.background === true,
      continueSessionID: options?.continueSessionID,
      controller: new AbortController(),
      deadline: startedAt + this.options.timeoutMs,
      startedAt,
      toolCalls: 0,
      detached: false,
      succeeded: false,
      childSettled: false,
    };
    run.timer = setTimeout(() => {
      this.abortRun(run, "TIMEOUT", `Delegation timed out after ${this.options.timeoutMs}ms`);
      void this.settleChild(run).catch(() => {});
    }, this.options.timeoutMs);
    run.timer.unref?.();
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
    if (!child || child.id !== childSessionID) {
      throw new DelegationFailure("INVALID_INPUT", `Delegated child session "${childSessionID}" was not found`);
    }
    if (child.time?.archived) {
      throw new DelegationFailure("INVALID_INPUT", `Delegated child session "${childSessionID}" is archived`);
    }
    const meta = isRecord(child.metadata) && isRecord(child.metadata.opencodeAgyClientDelegate)
      ? child.metadata.opencodeAgyClientDelegate
      : undefined;
    if (child.parentID !== parentSessionID || meta?.parentSessionID !== parentSessionID) {
      throw new DelegationFailure("DEPTH_LIMIT", `Session "${childSessionID}" is not a delegated child of this parent session`);
    }
    if (this.childRuns.has(child.id)) {
      throw new DelegationFailure("BUSY", `Delegated child session "${child.id}" already has an active run`);
    }
    return child;
  }

  private async countAssistantMessages(childSessionID: string): Promise<number> {
    const messages = await this.ctx.session.context({ sessionID: childSessionID }).catch(() => []);
    return Array.isArray(messages) ? messages.filter((m) => m?.type === "assistant").length : 0;
  }

  private async startChildPrompt(
    run: Delegation,
    prompt: string,
  ): Promise<{ readonly childSessionID: string; readonly priorAssistantCount: number }> {
    try {
      this.throwIfAborted(run);
      await this.revalidateParent(run);
      await this.validateModel(run.parentCwd, run.model);
      await this.requestApproval(run);
      const parent = await this.revalidateParent(run);
      this.throwIfAborted(run);

      let child: SessionInfo;
      let priorAssistantCount = 0;
      if (run.continueSessionID) {
        child = await this.verifyOwnedChildSession(run.parentSessionID, run.continueSessionID);
        priorAssistantCount = await this.countAssistantMessages(child.id);
      } else {
        child = await this.ctx.session.create({
          parentID: run.parentSessionID,
          title: `Delegate: ${Array.from(run.description).slice(0, 120).join("")}`,
          agent: run.agent,
          model: run.model,
          permissions: [...(Array.isArray(parent.permissions) ? parent.permissions : []), ...childPermissions()],
          metadata: {
            ...(isRecord(parent.metadata) ? parent.metadata : {}),
            opencodeAgyClientDelegate: {
              delegationID: run.delegationID,
              parentSessionID: run.parentSessionID,
              agent: run.agent,
              description: run.description,
            },
          },
        });
        if (!child?.id || child.parentID !== run.parentSessionID) {
          throw new DelegationFailure("CHILD_FAILED", "OpenCode did not return a linked child session");
        }
      }

      run.childSessionID = child.id;
      this.childRuns.set(child.id, run);
      this.checkChildModel(run, child);

      await this.waitWithAbort(
        Promise.resolve(this.ctx.session.prompt({ sessionID: child.id, text: prompt, delivery: "steer" })),
        run,
      );
      return { childSessionID: child.id, priorAssistantCount };
    } catch (error) {
      if (run.childSessionID && !run.childSettled) await this.settleChild(run).catch(() => {});
      throw error;
    }
  }

  private recordCompletedRun(
    run: Delegation,
    status: CompletedRunRecord["status"],
    detail?: { readonly outputPreview?: string; readonly errorCode?: string; readonly errorMessage?: string },
  ): void {
    if (!run.childSessionID) return;
    this.pruneCompletedRuns();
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
      ...(detail?.outputPreview ? { outputPreview: detail.outputPreview } : {}),
      ...(detail?.errorCode ? { errorCode: detail.errorCode } : {}),
      ...(detail?.errorMessage ? { errorMessage: detail.errorMessage } : {}),
    });
  }

  private lookupAllowedTarget(
    agentName: string,
    subagents: ReadonlyMap<string, SubagentTarget>,
  ): SubagentTarget {
    if (agentName === "general" && !this.options.allowGeneralAgent) {
      throw new DelegationFailure("AGENT_NOT_ALLOWED", 'The "general" delegate agent requires an explicit plugin opt-in');
    }
    const target = subagents.get(agentName);
    if (!target) {
      const available = [...subagents.keys()].sort().join(", ") || "none";
      throw new DelegationFailure(
        "AGENT_NOT_ALLOWED",
        `Delegate agent "${agentName}" is not an allowed non-opencode-agy-client subagent (available: ${available})`,
      );
    }
    return target;
  }

  private async resolveDelegateTarget(
    validated: Extract<ValidatedDelegateInput, { readonly action: "run" }>,
    subagents: ReadonlyMap<string, SubagentTarget>,
    capability: Capability,
  ): Promise<SubagentTarget> {
    if (!validated.sessionID) {
      return this.lookupAllowedTarget(validated.agent ?? this.options.defaultAgent, subagents);
    }
    const child = await this.verifyOwnedChildSession(capability.parentSessionID, validated.sessionID);
    const childAgent =
      typeof child.agent === "string" && child.agent.trim()
        ? child.agent.trim()
        : isRecord(child.metadata?.opencodeAgyClientDelegate) &&
            typeof child.metadata.opencodeAgyClientDelegate.agent === "string"
          ? child.metadata.opencodeAgyClientDelegate.agent
          : "";
    if (!childAgent) {
      throw new DelegationFailure("INVALID_INPUT", "Delegated child session has no agent");
    }
    if (validated.agent && validated.agent !== childAgent) {
      throw new DelegationFailure(
        "AGENT_NOT_ALLOWED",
        `Requested agent "${validated.agent}" does not match existing subagent session agent "${childAgent}"`,
      );
    }
    const target = this.lookupAllowedTarget(childAgent, subagents);
    if (child.model?.providerID === ACP_PROVIDER_ID || (child.model && !isModelSame(target.model, child.model))) {
      throw new DelegationFailure("MODEL_DRIFT", "Delegated child changed away from the configured model");
    }
    return target;
  }

  private classifyFailureStatus(code: string): CompletedRunRecord["status"] {
    if (code === "TIMEOUT") return "timed_out";
    if (
      code === "CANCELLED" ||
      code === "PARENT_INTERRUPTED" ||
      code === "CHILD_INTERRUPTED" ||
      code === "REVOKED" ||
      code === "DISPOSED"
    ) {
      return "cancelled";
    }
    return "failed";
  }

  private handleRunFailure(run: Delegation, error: unknown, token: string): void {
    const code = error instanceof DelegationFailure ? error.code : run.abortCode ?? "DELEGATE_FAILED";
    const errorMessage = sanitizeText(errorText(error), [token], 500) || "Delegation failed";
    this.recordCompletedRun(run, this.classifyFailureStatus(code), {
      errorCode: code,
      errorMessage,
    });
  }

  private async finalizeChildOutput(
    run: Delegation,
    childSessionID: string,
    priorAssistantCount: number,
    token: string,
  ): Promise<{ readonly text: string; readonly truncated: boolean; readonly finish?: string }> {
    const final = await this.waitForChild(run, childSessionID, priorAssistantCount);
    const sanitized = sanitizeText(final.text, [token], 1_000_000);
    const limited = limitUtf8(sanitized, this.options.maxOutputBytes);
    if (!limited.text.trim()) {
      throw new DelegationFailure("EMPTY_RESPONSE", "Delegated child returned no text");
    }
    this.throwIfAborted(run);
    run.childSettled = true;
    this.recordCompletedRun(run, "completed", {
      outputPreview: limited.text.slice(0, 240),
    });
    return { text: limited.text, truncated: limited.truncated, finish: final.finish };
  }

  private async completeBackgroundRun(
    run: Delegation,
    childSessionID: string,
    priorAssistantCount: number,
    capability: Capability,
  ): Promise<void> {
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

  private async executeRun(run: Delegation, prompt: string, token: string): Promise<{ content: string; metadata: Record<string, unknown> }> {
    try {
      const started = await this.startChildPrompt(run, prompt);
      const out = await this.finalizeChildOutput(
        run,
        started.childSessionID,
        started.priorAssistantCount,
        token,
      );
      return {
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
      };
    } catch (error) {
      if (run.childSessionID && !run.childSettled) await this.settleChild(run).catch(() => {});
      this.handleRunFailure(run, error, token);
      throw error;
    }
  }

  private getDelegationsStatus(
    capability: Capability,
    sessionID?: string,
  ): { content: string; metadata: Record<string, unknown> } {
    this.pruneCompletedRuns();
    const active = this.activeParentRuns(capability.parentSessionID)
      .filter((r) => !sessionID || r.childSessionID === sessionID || r.continueSessionID === sessionID)
      .map((r) => ({
        delegationID: r.delegationID,
        childSessionID: r.childSessionID ?? r.continueSessionID,
        agent: r.agent,
        description: r.description,
        background: r.background,
        elapsedMs: Date.now() - r.startedAt,
        toolCalls: r.toolCalls,
        status: "running" as const,
      }));
    const completed = [...this.completedRuns.values()]
      .filter((c) => c.parentSessionID === capability.parentSessionID && (!sessionID || c.childSessionID === sessionID))
      .map((c) => ({
        delegationID: c.delegationID,
        childSessionID: c.childSessionID,
        agent: c.agent,
        description: c.description,
        background: c.background,
        durationMs: c.finishedAt - c.startedAt,
        toolCalls: c.toolCalls,
        status: c.status,
        ...(c.errorCode ? { errorCode: c.errorCode } : {}),
        ...(c.errorMessage ? { errorMessage: c.errorMessage } : {}),
      }));
    const lines: string[] = [
      `Active delegations: ${active.length} (global slots ${this.delegations.size}/${this.options.maxConcurrency})`,
    ];
    for (const r of active) {
      lines.push(
        `- [running${r.background ? ", background" : ""}] ${r.childSessionID ?? "(starting)"} (${r.agent}, ${r.elapsedMs}ms, ${r.toolCalls} tool calls): ${r.description}`,
      );
    }
    if (completed.length > 0) {
      lines.push(`Recent completed delegations: ${completed.length}`);
      for (const c of completed) {
        const extra = c.errorCode ? ` [${c.errorCode}]` : "";
        lines.push(
          `- [${c.status}${extra}] ${c.childSessionID} (${c.agent}, ${c.durationMs}ms, ${c.toolCalls} tool calls): ${c.description}`,
        );
      }
    } else if (active.length === 0) {
      lines.push(
        sessionID
          ? `No active or recent delegation found for session "${sessionID}".`
          : "No active or recent delegations for this session.",
      );
    }
    return {
      content: lines.join("\n"),
      metadata: { active, completed },
    };
  }

  private async cancelDelegationsByRequest(
    capability: Capability,
    sessionID?: string,
  ): Promise<{ content: string; metadata: Record<string, unknown> }> {
    if (sessionID) {
      const run = this.childRuns.get(sessionID);
      if (!run) {
        this.pruneCompletedRuns();
        const completed = this.completedRuns.get(sessionID);
        if (completed && completed.parentSessionID === capability.parentSessionID) {
          return {
            content: `Delegated child session "${sessionID}" already finished with status "${completed.status}".`,
            metadata: { cancelled: [], alreadyFinished: sessionID, status: completed.status },
          };
        }
        return {
          content: `No active delegation found for child session "${sessionID}".`,
          metadata: { cancelled: [] },
        };
      }
      if (run.parentSessionID !== capability.parentSessionID) {
        throw new DelegationFailure("INVALID_INPUT", `Child session "${sessionID}" does not belong to this parent session`);
      }
      await this.cancelRun(run, "CANCELLED", "Delegation cancelled by request");
      return {
        content: `Cancelled delegated child session "${sessionID}" (${run.agent}).`,
        metadata: { cancelled: [sessionID] },
      };
    }
    const runs = this.activeParentRuns(capability.parentSessionID);
    if (runs.length === 0) {
      return {
        content: "No active delegations to cancel for this session.",
        metadata: { cancelled: [] },
      };
    }
    await Promise.allSettled(
      runs.map((run) => this.cancelRun(run, "CANCELLED", "Delegation cancelled by request")),
    );
    const cancelledIds = runs.map((r) => r.childSessionID ?? r.delegationID);
    return {
      content: `Cancelled ${runs.length} active delegation(s): ${cancelledIds.join(", ")}.`,
      metadata: { cancelled: cancelledIds },
    };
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
      throw new DelegationFailure(
        "MODEL_UNSUPPORTED",
        "OpenCode subagent delegation is disabled for Antigravity Orchestrator models",
      );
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

  private async validateModel(cwd: string, model: DelegateModel): Promise<void> {
    if (model.providerID.toLowerCase() === ACP_PROVIDER_ID) {
      throw new DelegationFailure("MODEL_INVALID", "Delegate model must not use opencode-agy-client");
    }
    const cacheKey = canonicalPath(cwd);
    const cached = this.modelCatalogCache.get(cacheKey);
    let models: ReadonlyArray<any>;
    if (cached && cached.expiresAt > Date.now()) {
      models = cached.data;
    } else {
      try {
        const res = await this.ctx.model.list({ location: { directory: cwd }, types: ["chat"] });
        models = Array.isArray(res?.data) ? res.data : [];
        this.modelCatalogCache.set(cacheKey, {
          expiresAt: Date.now() + CATALOG_CACHE_TTL_MS,
          data: models,
        });
      } catch {
        throw new DelegationFailure("MODEL_UNAVAILABLE", "Could not read the OpenCode model catalog");
      }
    }
    const match = models.find((c) => c.providerID === model.providerID && (c.id === model.id || c.modelID === model.id));
    if (!match || match.enabled === false) {
      throw new DelegationFailure("MODEL_UNAVAILABLE", `Configured delegate model is not available: ${formatModel(model)}`);
    }
    if (match.type !== undefined && match.type !== "chat") {
      throw new DelegationFailure("MODEL_INVALID", `Configured delegate model is not a chat model: ${formatModel(model)}`);
    }
    if (model.variant && (!Array.isArray(match.variants) || !match.variants.some((v: any) => v.id === model.variant))) {
      throw new DelegationFailure("MODEL_UNAVAILABLE", `Configured delegate model variant is not available: ${formatModel(model)}`);
    }
  }

  private async requestApproval(run: Delegation): Promise<void> {
    const approval = Promise.resolve().then(() =>
      this.ctx.permission.assert({
        sessionID: run.parentSessionID,
        action: DELEGATE_PERMISSION_ACTION,
        resources: [run.agent],
        metadata: {
          delegationID: run.delegationID,
          description: run.description,
          agent: run.agent,
          model: formatModel(run.model),
          cwd: run.parentCwd,
        },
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
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let found = false;
      try {
        const pending = await this.ctx.permission.list({ sessionID: run.parentSessionID });
        for (const req of Array.isArray(pending) ? pending : []) {
          if (req?.action === DELEGATE_PERMISSION_ACTION && req.metadata?.delegationID === run.delegationID) {
            found = true;
            await this.ctx.permission.reply({
              sessionID: run.parentSessionID,
              requestID: req.id,
              decision: "reject",
              message: "Delegation approval window ended",
            }).catch(() => {});
          }
        }
      } catch {}
      if (found || attempt === 2) return;
      await delay(100);
    }
  }

  private async waitForChild(
    run: Delegation,
    childSessionID: string,
    priorAssistantCount = 0,
  ): Promise<{ text: string; finish?: string }> {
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
      const assistants = messages.filter((m) => m?.type === "assistant");
      const newAssistants = assistants.slice(priorAssistantCount);
      const assistant = newAssistants.at(-1);
      if (assistant) {
        if (assistant.error !== undefined) {
          throw new DelegationFailure("CHILD_FAILED", sanitizeText(errorText(assistant.error)) || "Delegated child failed");
        }
        const text = (Array.isArray(assistant.content) ? assistant.content : [])
          .filter((p) => p?.type === "text" && typeof p.text === "string" && p.text.length > 0)
          .map((p) => p.text!)
          .join("\n");
        if (text.trim()) {
          this.throwIfAborted(run);
          return { text, finish: typeof assistant.finish === "string" ? assistant.finish : undefined };
        }
        if (assistant.time?.completed !== undefined || assistant.finish !== undefined) {
          throw new DelegationFailure("EMPTY_RESPONSE", "Delegated child returned no text");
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
    if (info.model?.providerID === ACP_PROVIDER_ID) {
      this.abortRun(run, "MODEL_DRIFT", "Delegated child switched to the opencode-agy-client provider");
      throw this.abortFailure(run);
    }
    if (info.model && !isModelSame(run.model, info.model)) {
      this.abortRun(run, "MODEL_DRIFT", "Delegated child changed away from the configured model");
      throw this.abortFailure(run);
    }
  }

  private async installHooks(): Promise<void> {
    this.registrations.push(await this.ctx.permission.hook("evaluate", (e) => this.evaluatePermission(e)));
    this.registrations.push(await this.ctx.session.hook("context", (e) => this.prepareChildContext(e)));
    this.registrations.push(await this.ctx.tool.hook("execute.before", (e) => this.beforeTool(e)));
  }

  private allowedActions(run: Delegation): Set<string> {
    return run.readOnly ? EXPLORE_ACTIONS : GENERAL_ACTIONS;
  }

  private evaluatePermission(event: any): void {
    try {
      const run = this.childRuns.get(event.sessionID);
      if (event.action === DELEGATE_PERMISSION_ACTION) {
        if (run) {
          event.effect = "deny";
          event.message = "Delegated child sessions cannot start another delegation.";
          return;
        }
        if (event.effect !== "deny" && event.effect !== "allow") {
          event.effect = "ask";
          const desc = typeof event.metadata?.description === "string" ? sanitizeText(event.metadata.description, [], 200) : "";
          event.message = desc
            ? `Approve one OpenCode delegation for "${desc}" from this Antigravity session.`
            : "Approve one OpenCode delegation from this Antigravity session.";
        }
        return;
      }
      if (!run) return;

      const action = String(event.action ?? "").toLowerCase();
      const namespace = typeof event.metadata?.namespace === "string" ? event.metadata.namespace.trim() : "";
      if (namespace || !this.allowedActions(run).has(action)) {
        event.effect = "deny";
        event.message = `Action ${event.action} is disabled for delegated sessions.`;
        return;
      }
      const checked: string[] = [...(Array.isArray(event.resources) ? event.resources : [])];
      if (typeof event.metadata?.path === "string") checked.push(event.metadata.path);
      if (checked.some(isSensitiveResource)) {
        event.effect = "deny";
        event.message = "Delegated sessions cannot access credential or secret paths.";
        return;
      }
      if (WEB_ACTIONS.has(action)) {
        if (event.effect !== "deny" && event.effect !== "allow") {
          event.effect = "ask";
          event.message = "Delegated network access requires approval.";
        }
        return;
      }
      if (!PATH_ACTIONS.has(action)) return;
      const paths = checked.length > 0 ? checked : ["."];
      const safe = paths.every((r) => {
        const resolved = resolveResourcePath(run.parentCwd, r);
        return (!resolved || isPathInsideRoot(run.parentCwd, resolved)) && !isSensitiveResource(r);
      });
      if (!safe) {
        event.effect = "deny";
        event.message = "Delegated sessions may access only this workspace and only non-sensitive paths.";
        return;
      }
      if (READ_SEARCH_ACTIONS.has(action) && event.effect !== "deny") event.effect = "allow";
    } catch {}
  }

  private prepareChildContext(event: any): void {
    try {
      const run = this.childRuns.get(event.sessionID);
      if (!run) return;
      const agent = event.agent || event.info?.agent;
      if (typeof agent === "string" && agent && agent !== run.agent) {
        void this.cancelRun(run, "AGENT_DRIFT", "Delegated child changed away from the configured agent").catch(() => {});
      } else if (event.model?.providerID === ACP_PROVIDER_ID || (event.model && !isModelSame(run.model, event.model))) {
        void this.cancelRun(run, "MODEL_DRIFT", "Delegated child changed away from the configured model").catch(() => {});
      }
      if (isRecord(event.tools)) {
        const allowed = this.allowedActions(run);
        for (const name of Object.keys(event.tools)) {
          if (!allowed.has(name.toLowerCase())) delete event.tools[name];
        }
      }
    } catch {}
  }

  private beforeTool(event: any): void {
    const run = this.childRuns.get(event.sessionID);
    if (!run) return;
    run.toolCalls += 1;
    if (run.toolCalls > this.options.maxToolCalls) {
      void this.cancelRun(run, "TOOL_LIMIT", `Delegation exceeded the ${this.options.maxToolCalls} tool-call limit`).catch(() => {});
      throw new Error(`Delegation tool-call limit (${this.options.maxToolCalls}) exceeded`);
    }
    const agent = event.agent || event.info?.agent;
    if (typeof agent === "string" && agent && agent !== run.agent) {
      void this.cancelRun(run, "AGENT_DRIFT", "Delegated child changed away from the configured agent").catch(() => {});
      throw new Error("Delegation agent changed");
    }
    const namespace = event.info?.options?.namespace;
    const toolName = sanitizeText(String(event.tool ?? "unknown"), [], 120) || "unknown";
    if (typeof namespace === "string" && namespace.trim()) {
      throw new Error(`Namespaced tool ${namespace}/${toolName} is disabled for delegated sessions`);
    }
    if (!this.allowedActions(run).has(String(event.tool ?? "").toLowerCase())) {
      throw new Error(`Tool ${toolName} is disabled for delegated sessions`);
    }
  }

  private waitWithAbort<T>(promise: Promise<T>, run: Delegation): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (run.controller.signal.aborted) return reject(this.abortFailure(run));
      const cleanup = () => run.controller.signal.removeEventListener("abort", onAbort);
      const onAbort = () => {
        cleanup();
        reject(this.abortFailure(run));
      };
      run.controller.signal.addEventListener("abort", onAbort, { once: true });
      promise.then((v) => { cleanup(); resolve(v); }, (e) => { cleanup(); reject(e); });
    });
  }

  private throwIfAborted(run: Delegation): void {
    if (!run.controller.signal.aborted && Date.now() >= run.deadline) {
      this.abortRun(run, "TIMEOUT", `Delegation timed out after ${this.options.timeoutMs}ms`);
    }
    if (run.controller.signal.aborted) throw this.abortFailure(run);
  }

  private abortRun(run: Delegation, code: string, message: string): void {
    if (!run.abortCode) {
      run.abortCode = code;
      run.abortMessage = message;
    }
    if (!run.controller.signal.aborted) run.controller.abort();
  }

  private abortFailure(run: Delegation): DelegationFailure {
    return new DelegationFailure(run.abortCode ?? "CANCELLED", run.abortMessage ?? "Delegation was cancelled");
  }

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
        const pending = await this.withTimeout(
          Promise.resolve(this.ctx.permission.list({ sessionID: id })),
          CHILD_INTERRUPT_MS,
        );
        for (const req of Array.isArray(pending) ? pending : []) {
          if (req?.id) {
            await this.ctx.permission
              .reply({
                sessionID: id,
                requestID: req.id,
                decision: "reject",
                message: "Delegation interrupted",
              })
              .catch(() => {});
          }
        }
      } catch {}
      await this.withTimeout(Promise.resolve(this.ctx.session.interrupt({ sessionID: id })), CHILD_INTERRUPT_MS).catch(() => {});
      let settled = false;
      try {
        await this.withTimeout(Promise.resolve(this.ctx.session.wait({ sessionID: id })), CHILD_SETTLE_MS);
        settled = true;
      } catch {}
      if (!settled) {
        await this.withTimeout(Promise.resolve(this.ctx.session.remove({ sessionID: id })), CHILD_SETTLE_MS).catch(() => {});
      }
      run.childSettled = true;
    })();
    try {
      await run.settlePromise;
    } finally {
      run.settlePromise = undefined;
    }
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
      this.pruneSettledChildren();
      this.settledChildren.set(run.childSessionID, Date.now());
    }
    this.delegations.delete(run.delegationID);
    const parentSet = this.parentDelegations.get(run.parentSessionID);
    if (parentSet) {
      parentSet.delete(run.delegationID);
      if (parentSet.size === 0) this.parentDelegations.delete(run.parentSessionID);
    }
    if (run.childSessionID && this.childRuns.get(run.childSessionID) === run) {
      this.childRuns.delete(run.childSessionID);
    }
  }

  private async disposeHooks(): Promise<void> {
    for (const reg of this.registrations.splice(0).reverse()) {
      await Promise.resolve(reg.dispose()).catch(() => {});
    }
  }
}
