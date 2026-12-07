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
export const DELEGATE_CANCEL_TOOL_NAME = "cancel";
export const DELEGATE_PERMISSION_ACTION = "opencode_agy_client.delegate";

export interface DelegateModel {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string;
}

export interface DelegateOptions {
  readonly enabled: boolean;
  readonly model?: DelegateModel;
  readonly defaultAgent: string;
}

export type NormalizedDelegateOptions = DelegateOptions;

export interface DelegateCapability extends McpSessionCapability {
  readonly parentSessionID: string;
  readonly parentAgent: string;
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
  readonly storage?: {
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<void>;
    remove(key: string): Promise<void>;
  };
  readonly session: {
    get(input: { readonly sessionID: string }): Promise<SessionInfo>;
    create(input: any): Promise<SessionInfo>;
    prompt(input: any): Promise<unknown>;
    synthetic?(input: {
      readonly sessionID: string;
      readonly text: string;
      readonly description?: string;
      readonly resume?: boolean;
    }): Promise<unknown>;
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

export interface AgentPermissionRule {
  readonly action?: string;
  readonly resource?: string;
  readonly effect?: string;
}

interface PrimaryAgentPolicy {
  readonly id: string;
  readonly permissions: ReadonlyArray<AgentPermissionRule>;
  readonly hasExplicitSubagentPolicy: boolean;
}

interface AgentCatalog {
  readonly subagents: ReadonlyMap<string, SubagentTarget>;
  readonly primaryAgents: ReadonlyMap<string, PrimaryAgentPolicy>;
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
  readonly parentAgent: string;
  readonly parentCwd: string;
  readonly description: string;
  readonly agent: string;
  readonly model: DelegateModel;
  readonly readOnly: boolean;
  readonly autoAllowedByParentAgent: boolean;
  readonly continueSessionID?: string;
  readonly controller: AbortController;
  readonly startedAt: number;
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
  readonly status: "completed" | "failed" | "cancelled" | "timed_out";
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly toolCalls: number;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

interface PersistedInterruptedDelegation {
  readonly delegationID: string;
  readonly parentSessionID: string;
  readonly childSessionID: string;
  readonly parentCwd: string;
  readonly description: string;
  readonly agent: string;
  readonly model: DelegateModel;
  readonly readOnly: boolean;
}

type ValidatedDelegateInput =
  | { readonly action: "run"; readonly description: string; readonly prompt: string; readonly agent?: string; readonly model?: DelegateModel; readonly sessionID?: string }
  | { readonly action: "cancel"; readonly sessionID: string };

class DelegationFailure extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "DelegationFailure";
  }
}

const SERVER_VERSION = "0.2.1";
const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_PROMPT_BYTES = 128 * 1024;
const DELEGATE_MAX_OUTPUT_BYTES = 32_768;
const MAX_ERROR_CHARS = 2_000;
const CHILD_INTERRUPT_MS = 2_000;
const CHILD_SETTLE_MS = 5_000;
const SETTLED_NOTICE_TTL_MS = 5 * 60_000;
const COMPLETED_RUN_TTL_MS = 10 * 60_000;
const INTERRUPTED_DELEGATIONS_STORAGE_KEY = "opencode-agy-client:interrupted-delegations";
const RELOAD_RESUME_TTL_MS = 60_000;
const MAX_TRACKED_RECORDS = 100;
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

function parseDelegateModel(raw: string): DelegateModel {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 160 || /\s/.test(trimmed)) {
    throw new TypeError('model must be a non-empty string in "provider/model" or "provider/model#variant" format without whitespace');
  }
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0 || slashIdx === trimmed.length - 1) {
    throw new TypeError('model must be in "provider/model" or "provider/model#variant" format');
  }
  const providerID = trimmed.slice(0, slashIdx);
  const rest = trimmed.slice(slashIdx + 1);
  const hashIdx = rest.indexOf("#");
  if (hashIdx !== -1 && rest.indexOf("#", hashIdx + 1) !== -1) {
    throw new TypeError('model must contain at most one "#" variant separator');
  }
  const id = hashIdx === -1 ? rest : rest.slice(0, hashIdx);
  const rawVariant = hashIdx === -1 ? undefined : rest.slice(hashIdx + 1);
  if (!id || (hashIdx !== -1 && !rawVariant)) {
    throw new TypeError('model must be in "provider/model" or "provider/model#variant" format');
  }
  if (!/^[A-Za-z0-9._-]+$/.test(providerID) || !/^[A-Za-z0-9._:/-]+$/.test(id) || (rawVariant !== undefined && !/^[A-Za-z0-9._-]+$/.test(rawVariant))) {
    throw new TypeError('model contains invalid characters');
  }
  if (providerID.toLowerCase() === ACP_PROVIDER_ID) {
    throw new DelegationFailure("MODEL_INVALID", "Delegate model must not use opencode-agy-client");
  }
  const variant = rawVariant && rawVariant.toLowerCase() !== "default" ? rawVariant : undefined;
  return variant ? { providerID, id, variant } : { providerID, id };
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

function matchPermissionResource(pattern: string, value: string): boolean {
  if (pattern === "*") return true;
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`).test(value);
}

/** Evaluates explicit rules for `action` on `resource` using OpenCode's last-match-wins precedence, ignoring `action: "*"` wildcards. */
export function evaluateExplicitPermission(
  permissions: ReadonlyArray<AgentPermissionRule> | undefined,
  action: string,
  resource: string,
): "allow" | "deny" | "ask" | undefined {
  if (!Array.isArray(permissions)) return undefined;
  const targetAction = action.trim().toLowerCase();
  let matched: "allow" | "deny" | "ask" | undefined;
  for (const p of permissions) {
    if (typeof p?.action !== "string" || p.action.trim().toLowerCase() !== targetAction) continue;
    const rawResource = typeof p.resource === "string" ? p.resource : "";
    if (!matchPermissionResource(rawResource, resource)) continue;
    if (p.effect === "allow" || p.effect === "deny" || p.effect === "ask") matched = p.effect;
  }
  return matched;
}

function buildDelegateInstructions(
  subagents: readonly SubagentTarget[],
  options?: { readonly isCustomSubagentPolicy?: boolean },
): string {
  const sorted = [...subagents].sort((a, b) => a.id.localeCompare(b.id));
  const summary = sorted.map((a) => `- ${a.id}${a.readOnly ? " [read-only]" : ""}${a.description ? `: ${a.description}` : ""}`).join("\n");
  const delegateTempRoot = path.join(os.tmpdir(), "opencode");
  const hasGeneral = sorted.some((a) => a.id === "general");
  return (
    "Delegate scoped tasks to OpenCode subagents. When the user addresses an OpenCode subagent with @<agent-name> " +
    "(for example, @explore), invoke run with agent set to that name (without @) and a self-contained prompt. " +
    (options?.isCustomSubagentPolicy
      ? 'In this agent, this tool (opencode-delegate run) is the OpenCode "subagent" tool; use it for all OpenCode subagent delegations. '
      : "") +
    (hasGeneral
      ? 'When the user requests a specific OpenCode model that is not a named subagent (for example, the configured delegate.model), call run with agent set to "general" (or "explore" for read-only work) and model set to "provider/model" or "provider/model#variant" (never "opencode-agy-client/*"). '
      : "") +
    "Multiple independent calls can run concurrently. When launching parallel subagents, specify a concise structured output format in each prompt so returned summaries stay compact. Subagents always start asynchronously in the background immediately and notify this session via <background-result kind=\"subagent\"> when idle; " +
    "pass sessionID to continue a previous subagent session. " +
    "DO NOT poll or duplicate a running subagent's work; end your response or work on non-overlapping tasks while waiting. " +
    "Use cancel with a child sessionID only when the user asks or to stop and redirect a running subagent before sending a new prompt. " +
    `Delegated subagents cannot access credential or secret paths, including .gemini (such as Antigravity brain/<id>/scratch); assign any temporary files to a task-specific directory under ${delegateTempRoot} or inside the workspace.\n\n` +
    `Available subagents (${sorted.map((a) => a.id).join(", ")}):\n${summary}`
  );
}

function buildDelegateTools(subagents: readonly SubagentTarget[]) {
  const agents = subagents.map((a) => a.id).sort((a, b) => a.localeCompare(b));
  const delegateTempRoot = path.join(os.tmpdir(), "opencode");
  const sessionIdProp = { type: "string", minLength: 1, maxLength: 128, description: "Child session ID." };
  return [
    {
      name: DELEGATE_TOOL_NAME,
      title: "Delegate Run",
      description:
        'Delegate a scoped task to an OpenCode subagent (always starts in the background and notifies this session on completion) or continue via sessionID. Strip leading "@" from @<agent-name>.',
      inputSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          description: { type: "string", minLength: 1, maxLength: 200, description: "Short task label (<=200 chars)." },
          prompt: {
            type: "string",
            minLength: 1,
            maxLength: MAX_PROMPT_BYTES,
            description: `Self-contained prompt (<=${MAX_PROMPT_BYTES} UTF-8 bytes). Do not direct the subagent to .gemini or other credential/secret paths; use ${delegateTempRoot} or the workspace for temporary files.`,
          },
          agent: { type: "string", ...(agents.length > 0 ? { enum: agents } : {}), description: `OpenCode subagent (${agents.join(", ")}).` },
          model: {
            type: "string",
            minLength: 3,
            maxLength: 160,
            description: 'Optional non-opencode-agy-client model override in "provider/model" or "provider/model#variant" format (for example, the configured delegate.model). Use with agent "general" or "explore" when the requested model has no named subagent.',
          },
          sessionID: { ...sessionIdProp, description: "Child session ID to continue an earlier subagent conversation." },
        },
        required: ["description", "prompt"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    {
      name: DELEGATE_CANCEL_TOOL_NAME,
      title: "Delegate Cancel",
      description:
        "Cancel one running OpenCode subagent by child sessionID. Use only when the user asks, the task is no longer needed, or to stop a subagent before redirecting it; do not cancel a subagent merely because its tool-call count pauses during final synthesis.",
      inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { sessionID: sessionIdProp }, required: ["sessionID"], additionalProperties: false },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
  ];
}

/** Validates and normalizes `delegate` plugin options. */
export function normalizeDelegateOptions(raw: unknown): NormalizedDelegateOptions {
  const input = isRecord(raw) ? raw : {};
  let model: DelegateModel | undefined;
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
  return Object.freeze({
    enabled: input.enabled !== false,
    ...(model ? { model: Object.freeze(model) } : {}),
    defaultAgent,
  });
}

/** Local loopback HTTP MCP server and security broker for delegated OpenCode child sessions. */
export class DelegationBroker {
  private readonly workspaceRoot: string;
  private readonly options: NormalizedDelegateOptions;
  private readonly mcpServer: LoopbackMcpHttpServer<Capability>;
  private readonly delegations = new Map<string, Delegation>();
  private readonly parentDelegations = new Map<string, Set<string>>();
  private readonly childRuns = new Map<string, Delegation>();
  private readonly settledChildren = new Map<string, number>();
  private readonly reloadCancelledChildren = new Map<string, number>();
  private readonly completedRuns = new Map<string, CompletedRunRecord>();
  private readonly agentCatalogCache = new Map<string, { expiresAt: number; data: AgentCatalog }>();
  private readonly registrations: { dispose(): Promise<void> | void }[] = [];
  private startPromise?: Promise<void>;
  private started = false;
  private disposed = false;

  constructor(private readonly ctx: DelegateContext, workspaceRoot: string, options?: Partial<DelegateOptions>) {
    if (typeof workspaceRoot !== "string" || !workspaceRoot.trim()) throw new TypeError("DelegationBroker requires a workspace root");
    this.workspaceRoot = canonicalPath(workspaceRoot);
    this.options = normalizeDelegateOptions(options ?? {});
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
    return this.options.enabled && this.options.model !== undefined && !this.disposed;
  }

  get hasConfiguredModel(): boolean {
    return this.options.model !== undefined;
  }

  async start(): Promise<void> {
    if (this.disposed) throw new Error("Delegation broker was disposed");
    if (this.started) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = (async () => {
      if (!this.isEnabled) {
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

  async issueCapability(parentSessionID: string, cwd: string, parentAgent?: string): Promise<DelegateCapability> {
    if (this.disposed) throw new DelegationFailure("DISPOSED", "Delegation broker was disposed");
    if (!this.options.enabled) throw new DelegationFailure("DISABLED", "Delegation is disabled");
    if (!this.options.model) throw new DelegationFailure("DISABLED", "Delegation is disabled (no delegate.model configured)");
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
    const resolvedAgent =
      typeof parentAgent === "string" && parentAgent.trim()
        ? parentAgent.trim()
        : typeof parent.agent === "string" && parent.agent.trim()
          ? parent.agent.trim()
          : "build";
    const boundCwd = canonicalPath(parent.location!.directory);
    const existing = this.mcpServer.capabilities.get(parentSessionID);
    const sameCwd = existing && (process.platform === "win32" ? existing.cwd.toLowerCase() === boundCwd.toLowerCase() : existing.cwd === boundCwd);
    if (existing && sameCwd && existing.parentAgent === resolvedAgent) {
      existing.lastUsedAt = Date.now();
      return { ...existing };
    }
    if (existing) await this.revokeSession(parentSessionID).catch(() => {});
    const token = crypto.randomBytes(32).toString("base64url");
    const cap: Capability = {
      sessionID: parentSessionID,
      parentSessionID,
      parentAgent: resolvedAgent,
      cwd: boundCwd,
      token,
      tokenHash: sha256(token),
      issuedAt: Date.now(),
      lastUsedAt: Date.now(),
    };
    this.mcpServer.capabilities.set(parentSessionID, cap);
    return { ...cap };
  }

  async buildMcpServer(parentSessionID: string, cwd: string, parentAgent?: string): Promise<AcpHttpMcpServer | undefined> {
    if (!this.isEnabled) return undefined;
    await this.start();
    const capability = await this.issueCapability(parentSessionID, cwd, parentAgent);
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

  shouldSuppressCancelledNotice(childSessionID: string): boolean {
    this.pruneMapByAge(this.reloadCancelledChildren, (t, now) => now - t > RELOAD_RESUME_TTL_MS);
    return this.reloadCancelledChildren.has(childSessionID) || this.childRuns.has(childSessionID);
  }

  /** Hydrates recently reload-interrupted child IDs immediately on startup so early parent notifications are suppressed before restore runs. */
  async hydrateReloadCancelledChildren(): Promise<void> {
    if (this.disposed || !this.options.enabled || typeof this.ctx.storage?.get !== "function") return;
    const raw = (await this.ctx.storage.get(INTERRUPTED_DELEGATIONS_STORAGE_KEY).catch(() => undefined)) as
      | { savedAt?: unknown; runs?: unknown }
      | undefined;
    if (!raw || typeof raw !== "object") return;
    if (typeof raw.savedAt !== "number" || !Number.isFinite(raw.savedAt) || Date.now() - raw.savedAt > RELOAD_RESUME_TTL_MS) {
      return;
    }
    if (!Array.isArray(raw.runs) || raw.runs.length === 0) return;
    this.pruneMapByAge(this.reloadCancelledChildren, (t, now) => now - t > RELOAD_RESUME_TTL_MS);
    const now = Date.now();
    for (const item of raw.runs) {
      if (!isRecord(item)) continue;
      const childSessionID = typeof item.childSessionID === "string" ? item.childSessionID.trim() : "";
      if (childSessionID) this.reloadCancelledChildren.set(childSessionID, now);
    }
  }

  hasActiveRuns(parentSessionID: string): boolean {
    return (this.parentDelegations.get(parentSessionID)?.size ?? 0) > 0;
  }

  /** Returns true when `parentSessionID` has at least one unsettled active run outside `completedChildIds`. */
  hasOtherActiveRuns(parentSessionID: string, completedChildIds: readonly string[]): boolean {
    const ids = this.parentDelegations.get(parentSessionID);
    if (!ids?.size) return false;
    const completed = new Set(completedChildIds);
    for (const delegationID of ids) {
      const run = this.delegations.get(delegationID);
      if (!run || run.childSettled) continue;
      if (!run.childSessionID || !completed.has(run.childSessionID)) return true;
    }
    return false;
  }

  /** Returns true when `childSessionID` is a known active or recently completed delegation of `parentSessionID`. */
  ownsChildSession(parentSessionID: string, childSessionID: string): boolean {
    if (this.childRuns.get(childSessionID)?.parentSessionID === parentSessionID) return true;
    this.pruneMapByAge(this.completedRuns, (rec, now) => now - rec.finishedAt > COMPLETED_RUN_TTL_MS);
    return this.completedRuns.get(childSessionID)?.parentSessionID === parentSessionID;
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

  private async discoverAgentCatalog(cwd: string): Promise<AgentCatalog> {
    const key = canonicalPath(cwd);
    const cached = this.agentCatalogCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.data;

    const subagents = new Map<string, SubagentTarget>();
    const primaryAgents = new Map<string, PrimaryAgentPolicy>();
    if (typeof this.ctx.agent?.list === "function") {
      try {
        const res = await this.ctx.agent.list({ location: { directory: cwd } });
        for (const entry of Array.isArray(res?.data) ? res.data : []) {
          const id = typeof entry?.id === "string" ? entry.id.trim() : "";
          if (!id || !AGENT_ID_PATTERN.test(id)) continue;
          const permissions: ReadonlyArray<AgentPermissionRule> = Array.isArray(entry.permissions) ? entry.permissions : [];
          if (entry.mode === "primary") {
            const hasExplicitSubagentPolicy = permissions.some((p) => typeof p?.action === "string" && p.action.trim().toLowerCase() === "subagent");
            primaryAgents.set(id, { id, permissions, hasExplicitSubagentPolicy });
          }
          if (entry.hidden === true) continue;
          if (entry.mode !== "subagent" && id !== "explore" && id !== "general") continue;

          let model: DelegateModel | undefined;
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
          model ??= this.options.model;
          if (!model) continue;
          const deniesEdit = evaluateExplicitPermission(permissions, "edit", "*") === "deny";
          const description = sanitizeText(String(entry?.description ?? "").replace(/\s+/g, " "), [], 160);
          subagents.set(id, { id, model, readOnly: id === "explore" || deniesEdit, description });
        }
        const catalog: AgentCatalog = { subagents, primaryAgents };
        this.agentCatalogCache.set(key, { expiresAt: Date.now() + CATALOG_CACHE_TTL_MS, data: catalog });
        return catalog;
      } catch {}
    }

    const fallbackModel = this.options.model;
    if (fallbackModel) {
      subagents.set("explore", { id: "explore", model: fallbackModel, readOnly: true, description: "Fast read-only codebase exploration subagent." });
      subagents.set("general", { id: "general", model: fallbackModel, readOnly: false, description: "General-purpose coding and editing subagent." });
    }
    const fallbackCatalog: AgentCatalog = { subagents, primaryAgents };
    this.agentCatalogCache.set(key, { expiresAt: Date.now() + CATALOG_CACHE_TTL_MS, data: fallbackCatalog });
    return fallbackCatalog;
  }

  private async discoverSubagentsForParent(
    cwd: string,
    parentAgent: string,
  ): Promise<{ readonly subagents: ReadonlyMap<string, SubagentTarget>; readonly primary?: PrimaryAgentPolicy }> {
    const catalog = await this.discoverAgentCatalog(cwd);
    const primary = catalog.primaryAgents.get(parentAgent);
    if (!primary?.hasExplicitSubagentPolicy) return { subagents: catalog.subagents, primary };
    const filtered = new Map<string, SubagentTarget>();
    for (const [id, target] of catalog.subagents) {
      if (evaluateExplicitPermission(primary.permissions, "subagent", id) !== "deny") filtered.set(id, target);
    }
    return { subagents: filtered, primary };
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
        this.reloadCancelledChildren.delete(sessionID);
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
    const configuredModel = this.options.model;
    if (this.options.enabled && !this.disposed && !configuredModel) {
      return [
        "delegation: disabled (no delegate.model configured)",
        `max output: ${DELEGATE_MAX_OUTPUT_BYTES} bytes`,
        `model: none (no delegate.model configured); default agent: ${this.options.defaultAgent}`,
      ].join("\n");
    }
    const state = this.disposed ? "disposed" : !this.options.enabled ? "disabled" : this.started ? "running" : "stopped";
    return [
      `opencode-agy-client delegation: ${state} (${DELEGATE_SERVER_NAME}, HTTP MCP), active delegations: ${this.delegations.size}`,
      `max output: ${DELEGATE_MAX_OUTPUT_BYTES} bytes`,
      `model: ${configuredModel ? formatModel(configuredModel) : "none (no delegate.model configured)"}; default agent: ${this.options.defaultAgent}`,
    ].join("\n");
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.started = false;
    this.mcpServer.capabilities.clear();
    if (this.startPromise) await this.startPromise.catch(() => {});
    const persisted: PersistedInterruptedDelegation[] = [];
    const now = Date.now();
    for (const run of this.delegations.values()) {
      if (typeof run.childSessionID === "string" && run.childSessionID && !run.childSettled && !run.controller.signal.aborted) {
        this.reloadCancelledChildren.set(run.childSessionID, now);
        persisted.push({
          delegationID: run.delegationID,
          parentSessionID: run.parentSessionID,
          childSessionID: run.childSessionID,
          parentCwd: run.parentCwd,
          description: run.description,
          agent: run.agent,
          model: run.model,
          readOnly: run.readOnly,
        });
      }
    }
    if (persisted.length > 0 && typeof this.ctx.storage?.set === "function") {
      await this.ctx.storage.set(INTERRUPTED_DELEGATIONS_STORAGE_KEY, { savedAt: Date.now(), runs: persisted }).catch(() => {});
    }
    await Promise.allSettled([...this.delegations.values()].map((run) => this.cancelRun(run, "DISPOSED", "Delegation broker was disposed")));
    await this.mcpServer.dispose();
    await this.disposeHooks();
    this.delegations.clear();
    this.parentDelegations.clear();
    this.childRuns.clear();
    this.settledChildren.clear();
    this.reloadCancelledChildren.clear();
    this.completedRuns.clear();
    this.agentCatalogCache.clear();
  }

  /** Restores delegated child sessions interrupted by a recent plugin unload within the recovery TTL. */
  async restoreInterruptedRuns(): Promise<void> {
    if (this.disposed || !this.options.enabled || typeof this.ctx.storage?.get !== "function") return;
    const raw = (await this.ctx.storage.get(INTERRUPTED_DELEGATIONS_STORAGE_KEY).catch(() => undefined)) as
      | { savedAt?: unknown; runs?: unknown }
      | undefined;
    if (typeof this.ctx.storage?.remove === "function") {
      await this.ctx.storage.remove(INTERRUPTED_DELEGATIONS_STORAGE_KEY).catch(() => {});
    }
    if (!raw || typeof raw !== "object") return;
    if (typeof raw.savedAt !== "number" || !Number.isFinite(raw.savedAt) || Date.now() - raw.savedAt > RELOAD_RESUME_TTL_MS) {
      return;
    }
    if (!Array.isArray(raw.runs) || raw.runs.length === 0) return;

    await this.start();
    const seenChildren = new Set<string>();
    for (const item of raw.runs) {
      if (this.disposed) return;
      if (!isRecord(item)) continue;
      const parentSessionID = typeof item.parentSessionID === "string" ? item.parentSessionID.trim() : "";
      const childSessionID = typeof item.childSessionID === "string" ? item.childSessionID.trim() : "";
      const parentCwd = typeof item.parentCwd === "string" ? item.parentCwd.trim() : "";
      const description = typeof item.description === "string" ? item.description.trim() : "";
      const agent = typeof item.agent === "string" ? item.agent.trim() : "";
      const model = isRecord(item.model)
        ? {
            providerID: typeof item.model.providerID === "string" ? item.model.providerID.trim() : "",
            id: typeof item.model.id === "string" ? item.model.id.trim() : "",
            ...(typeof item.model.variant === "string" && item.model.variant.trim() ? { variant: item.model.variant.trim() } : {}),
          }
        : undefined;
      const readOnly = Boolean(item.readOnly);
      if (
        !parentSessionID ||
        !childSessionID ||
        !parentCwd ||
        !agent ||
        !model?.providerID ||
        !model.id ||
        model.providerID.toLowerCase() === ACP_PROVIDER_ID ||
        seenChildren.has(childSessionID) ||
        this.childRuns.has(childSessionID)
      ) {
        continue;
      }
      seenChildren.add(childSessionID);

      const parent = await this.ctx.session.get({ sessionID: parentSessionID }).catch(() => undefined);
      const parentProvider = parent?.model?.providerID ?? (parent as any)?.data?.model?.providerID;
      if (!parent || parent.time?.archived || parentProvider !== ACP_PROVIDER_ID) continue;

      const child = await this.ctx.session.get({ sessionID: childSessionID }).catch(() => undefined);
      if (!child || child.time?.archived || child.parentID !== parentSessionID) continue;

      const messages = await this.ctx.session.context({ sessionID: childSessionID }).catch(() => []);
      const priorAssistantCount = Array.isArray(messages) ? messages.filter((m) => m?.type === "assistant").length : 0;

      const run: Delegation = {
        delegationID: typeof item.delegationID === "string" && item.delegationID.trim() ? item.delegationID.trim() : crypto.randomUUID(),
        parentSessionID,
        parentAgent: typeof parent.agent === "string" && parent.agent.trim() ? parent.agent.trim() : "build",
        parentCwd,
        description: description || "Resumed delegated task",
        agent,
        model,
        readOnly,
        autoAllowedByParentAgent: false,
        continueSessionID: childSessionID,
        controller: new AbortController(),
        startedAt: Date.now(),
        childSessionID,
        toolCalls: 0,
        detached: true,
        succeeded: false,
        childSettled: false,
      };
      this.delegations.set(run.delegationID, run);
      let parentSet = this.parentDelegations.get(parentSessionID);
      if (!parentSet) {
        parentSet = new Set();
        this.parentDelegations.set(parentSessionID, parentSet);
      }
      parentSet.add(run.delegationID);
      this.childRuns.set(childSessionID, run);
      this.reloadCancelledChildren.set(childSessionID, Date.now());

      const resumeText = "[OpenCode plugin reloaded; continue your delegated task from where you left off.]";
      try {
        if (typeof this.ctx.session.synthetic === "function") {
          await this.ctx.session.synthetic({
            sessionID: childSessionID,
            text: resumeText,
            description: "opencode-agy-client delegate reload resume",
            resume: true,
          });
        } else {
          await this.ctx.session.prompt({ sessionID: childSessionID, text: resumeText, delivery: "steer" });
        }
      } catch {
        this.finishRun(run);
        continue;
      }

      run.completionPromise = (async () => {
        try {
          await this.finalizeChildOutput(run, childSessionID, priorAssistantCount, "");
          run.succeeded = true;
        } catch (error) {
          if (run.childSessionID && !run.childSettled) await this.settleChild(run).catch(() => {});
          this.handleRunFailure(run, error, "");
        } finally {
          this.finishRun(run);
        }
      })();
    }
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
      getInstructions: async () => {
        const { subagents, primary } = await this.discoverSubagentsForParent(capability.cwd, capability.parentAgent);
        return buildDelegateInstructions([...subagents.values()], { isCustomSubagentPolicy: primary?.hasExplicitSubagentPolicy });
      },
    });
    if (base !== undefined) return base;

    if (method === "tools/list") {
      const { subagents } = await this.discoverSubagentsForParent(capability.cwd, capability.parentAgent);
      return { tools: buildDelegateTools([...subagents.values()]) };
    }
    if (method === "tools/call") {
      const toolName = params.name;
      if (toolName !== DELEGATE_TOOL_NAME && toolName !== DELEGATE_CANCEL_TOOL_NAME) {
        throw new RpcError(-32602, `Unknown tool: ${String(toolName)}`);
      }
      if (!this.options.enabled || !this.options.model) return this.formatMcpErrorResult("DISABLED", this.options.model ? "Delegation is disabled" : "Delegation is disabled (no delegate.model configured)", capability.token);

      try {
        const validated = this.validateInput(isRecord(params.arguments) ? { ...params.arguments, action: toolName } : { action: toolName });
        if (validated.action === "cancel") {
          capability.lastUsedAt = Date.now();
          return this.formatMcpSuccessResult(toolName, await this.cancelDelegationsByRequest(capability, validated.sessionID));
        }

        const { subagents, primary } = await this.discoverSubagentsForParent(capability.cwd, capability.parentAgent);
        const target = await this.resolveDelegateTarget(validated, subagents, capability);
        const autoAllowedByParentAgent = Boolean(primary && evaluateExplicitPermission(primary.permissions, "subagent", target.id) === "allow");
        const run = this.beginRun(capability, validated.description, target, {
          continueSessionID: validated.sessionID,
          autoAllowedByParentAgent,
        });
        const onDisconnect = () => {
          if (!run.detached && !run.succeeded && !run.childSettled) void this.cancelRun(run, "SHIM_DISCONNECTED", "Delegate client disconnected").catch(() => {});
        };
        abortSignal.addEventListener("abort", onDisconnect, { once: true });

        let launched = false;
        try {
          const started = await this.startChildPrompt(run, validated.prompt);
          run.detached = true;
          launched = true;
          capability.lastUsedAt = Date.now();
          run.completionPromise = this.completeBackgroundRun(run, started.childSessionID, started.priorAssistantCount, capability);
          return this.formatMcpSuccessResult(toolName, {
            content: [
              `The subagent (${run.agent}) is working in the background (sessionID: ${started.childSessionID}). You will receive a <background-result kind="subagent"> message when it goes idle, and again after each later round of work.`,
              "DO NOT sleep, poll, proactively check on its progress, or duplicate this subagent's work.",
              "Work on non-overlapping tasks, or briefly tell the user what you launched and end your response.",
              "To send it follow-ups or change its instructions while it runs, call subagent again with this sessionID.",
            ].join("\n"),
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
          if (!launched) this.finishRun(run);
        }
      } catch (error) {
        return this.formatMcpErrorResult(error instanceof DelegationFailure ? error.code : "DELEGATE_FAILED", errorText(error), capability.token);
      }
    }
    throw new RpcError(-32601, `Unsupported method: ${String(method)}`);
  }

  private validateInput(raw: unknown): ValidatedDelegateInput {
    if (!isRecord(raw)) throw new TypeError("delegate input must be an object");
    const allowed = new Set(["action", "description", "prompt", "agent", "model", "sessionID"]);
    for (const key of Object.keys(raw)) {
      if (/^(?:modelID|modelId|provider|providerID|providerId|session|cwd|workspace|antigravity|agy)$/i.test(key)) {
        throw new TypeError("Delegate input may not select a provider, session, or workspace");
      }
      if (!allowed.has(key)) throw new TypeError(`unknown delegate field: ${key}`);
    }
    const action = raw.action ?? "run";
    if (action !== "run" && action !== "cancel") throw new TypeError("action must be run or cancel");
    let sessionID: string | undefined;
    if (raw.sessionID !== undefined) {
      if (typeof raw.sessionID !== "string" || !SESSION_ID_PATTERN.test(raw.sessionID.trim())) throw new TypeError("sessionID must be a valid OpenCode session ID");
      sessionID = raw.sessionID.trim();
    }
    if (action === "cancel") {
      if (!sessionID) throw new TypeError("sessionID is required to cancel a delegation");
      return { action, sessionID };
    }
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
    let model: DelegateModel | undefined;
    if (raw.model !== undefined) {
      if (typeof raw.model !== "string") throw new TypeError("model must be a non-empty string");
      model = parseDelegateModel(raw.model);
    }
    return { action: "run", description, prompt: raw.prompt, agent, model, sessionID };
  }

  private beginRun(
    cap: Capability,
    description: string,
    target: SubagentTarget,
    options?: { readonly continueSessionID?: string; readonly autoAllowedByParentAgent?: boolean },
  ): Delegation {
    if (options?.continueSessionID && this.childRuns.has(options.continueSessionID)) {
      throw new DelegationFailure("BUSY", `Delegated child session "${options.continueSessionID}" already has an active run`);
    }
    const startedAt = Date.now();
    const run: Delegation = {
      delegationID: crypto.randomUUID(),
      parentSessionID: cap.parentSessionID,
      parentAgent: cap.parentAgent,
      parentCwd: cap.cwd,
      description,
      agent: target.id,
      model: target.model,
      readOnly: target.readOnly,
      autoAllowedByParentAgent: options?.autoAllowedByParentAgent ?? false,
      continueSessionID: options?.continueSessionID,
      controller: new AbortController(),
      startedAt,
      toolCalls: 0,
      detached: false,
      succeeded: false,
      childSettled: false,
    };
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
        const rawParentPermissions = Array.isArray(parent.permissions) ? parent.permissions : [];
        const childPermissions = run.readOnly
          ? rawParentPermissions
          : rawParentPermissions.filter((p: any) => {
              const eff = typeof p?.effect === "string" ? p.effect.trim().toLowerCase() : "";
              const act = typeof p?.action === "string" ? p.action.trim().toLowerCase() : "";
              return !(eff === "deny" && (act === "edit" || act === "subagent"));
            });
        child = await this.ctx.session.create({
          parentID: run.parentSessionID,
          title: Array.from(run.description).slice(0, 120).join(""),
          agent: run.agent,
          model: run.model,
          permissions: childPermissions,
          metadata: {
            ...(isRecord(parent.metadata) ? parent.metadata : {}),
            opencodeAgyClientDelegate: { delegationID: run.delegationID, parentSessionID: run.parentSessionID, agent: run.agent, model: formatModel(run.model), description: run.description },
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
      status,
      startedAt: run.startedAt,
      finishedAt: Date.now(),
      toolCalls: run.toolCalls,
      ...detail,
    });
  }

  private lookupAllowedTarget(agentName: string, subagents: ReadonlyMap<string, SubagentTarget>): SubagentTarget {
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
    if (!validated.sessionID) {
      const base = this.lookupAllowedTarget(validated.agent ?? this.options.defaultAgent, subagents);
      if (!validated.model) return base;
      if (validated.model.providerID.toLowerCase() === ACP_PROVIDER_ID) {
        throw new DelegationFailure("MODEL_INVALID", "Delegate model must not use opencode-agy-client");
      }
      return { ...base, model: validated.model };
    }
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
    const recordedModelRaw =
      isRecord(child.metadata?.opencodeAgyClientDelegate) && typeof child.metadata.opencodeAgyClientDelegate.model === "string"
        ? child.metadata.opencodeAgyClientDelegate.model
        : undefined;
    const expectedModel = recordedModelRaw ? parseDelegateModel(recordedModelRaw) : target.model;
    if (validated.model && !isModelSame(expectedModel, validated.model)) {
      throw new DelegationFailure("MODEL_INVALID", `Requested model "${formatModel(validated.model)}" does not match existing subagent session model "${formatModel(expectedModel)}"`);
    }
    if (child.model?.providerID === ACP_PROVIDER_ID || (child.model && !isModelSame(expectedModel, child.model))) {
      throw new DelegationFailure("MODEL_DRIFT", "Delegated child changed away from the configured model");
    }
    return { ...target, model: expectedModel };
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
    const limited = limitUtf8(sanitizeText(final.text, [token], 1_000_000), DELEGATE_MAX_OUTPUT_BYTES);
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
      this.finishRun(run);
    }
  }

  private async cancelDelegationsByRequest(capability: Capability, sessionID: string): Promise<{ content: string; metadata: Record<string, unknown> }> {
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
        agent: run.parentAgent,
        action: DELEGATE_PERMISSION_ACTION,
        resources: [run.agent],
        metadata: { delegationID: run.delegationID, description: run.description, agent: run.agent, model: formatModel(run.model), cwd: run.parentCwd },
      }),
    );
    try {
      await this.waitWithAbort(approval, run);
    } catch (error) {
      if (run.abortCode) await this.cleanupApproval(run);
      if (error instanceof DelegationFailure) throw error;
      throw new DelegationFailure("APPROVAL_DENIED", sanitizeText(errorText(error)) || "Delegation approval was denied");
    }
    if (run.abortCode || run.controller.signal.aborted) {
      await this.cleanupApproval(run);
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
          const delegationID = typeof event.metadata?.delegationID === "string" ? event.metadata.delegationID : "";
          const activeRun = delegationID ? this.delegations.get(delegationID) : undefined;
          if (activeRun && activeRun.parentSessionID === event.sessionID && activeRun.autoAllowedByParentAgent) {
            event.effect = "allow";
            return;
          }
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
    ++run.toolCalls;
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

  private finishRun(run: Delegation): void {
    this.delegations.delete(run.delegationID);
    const parentSet = this.parentDelegations.get(run.parentSessionID);
    if (parentSet) {
      parentSet.delete(run.delegationID);
      if (parentSet.size === 0) this.parentDelegations.delete(run.parentSessionID);
    }
    if (run.childSessionID) {
      if (run.succeeded) this.reloadCancelledChildren.delete(run.childSessionID);
      if (this.childRuns.get(run.childSessionID) === run) this.childRuns.delete(run.childSessionID);
    }
  }

  private async disposeHooks(): Promise<void> {
    for (const reg of this.registrations.splice(0).reverse()) await Promise.resolve(reg.dispose()).catch(() => {});
  }
}
