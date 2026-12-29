import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { Plugin } from "@opencode/plugin";
import { terminateProcessTree } from "./binary.js";
import {
  CODE_MODE_BACKGROUND_TIMEOUT_MS, CODE_MODE_CANCEL_TOOL_NAME, CODE_MODE_MAX_FILE_BYTES, CODE_MODE_MAX_FOREGROUND_TIMEOUT_MS,
  CODE_MODE_MAX_OUTPUT_BYTES, CODE_MODE_PLUGIN_TOOL_TARGET, CODE_MODE_SERVER_NAME,
  CODE_MODE_TIMEOUT_MS, CODE_MODE_TOOL_NAME, getRootMcpNamespace, getSafeRootMcpNamespace, isReservedOrBuiltinMcpName, isSafeMcpIdentifier, normalizeCodeModeOptions, normalizeMcpNamespace, parseClampedTimeoutMs,
  resolveCodeModeMcpTargets, resolveNodeBinaryAsync, resolveValidatedProxiedMcpCwd,
  type AcpHttpMcpServer, type CodeModeOptions, type CodeModeProxiedMcpTarget, type CodeModeStdioMcpTarget, type NormalizedCodeModeOptions,
} from "./code-mode-config.js";
import {
  LoopbackMcpHttpServer, MCP_SERVER_VERSION, RpcError, assertCapabilityActive, canonicalizePathAsync, createNdjsonLineParser,
  dispatchMcpRpc, mcpObjectSchema, mcpTextResult, normalizePathKey, revokeSessionCapability, setBoundedMapEntry, type McpSessionCapability,
} from "./mcp-http.js";
import { ACP_PROVIDER_ID } from "./prompt-guard.js";
import { SECRET_ENV_KEY_RE, buildSanitizedEnv, formatError, hasNonDriveColon, isPathInsideRoot, isSensitiveExternalPath, scrubDeepValue, scrubSecrets, suggestNames, toPosixPath, truncateUtf8 } from "./security.mjs";
import { isVirtualSkillPath } from "./skill-bridge.js";
import { buildCodeModeInstructionBlock } from "./session-tools.js";
import { normalizeRecordedWorktrees } from "./worktree-bridge.js";

const WORKER_PATH = fileURLToPath(new URL("./code-mode-mcp.mjs", import.meta.url));
const WORKER_PATH_EXISTS = fs.existsSync(WORKER_PATH);
const OPENCODE_NAMESPACE = "opencode", MAX_HTTP_BODY_BYTES = 4 * 1024 * 1024, MAX_CONCURRENT_EXECUTIONS = 6, MAX_SEARCH_RESULTS = 50;
const WARM_WORKER_IDLE_MS = 300_000, MAX_WARM_WORKERS = 4, MAX_WARM_DEPTH = 2, MAX_BURST_WARM_DEPTH = MAX_CONCURRENT_EXECUTIONS, CLEAN_WORKER_EXIT_GRACE_MS = 75;
const BUILTIN_NAMESPACE = "builtin";
const MCP_IDLE_TIMEOUT_MS = 15 * 60_000, REAPER_INTERVAL_MS = 60_000, OPENCODE_MCP_TOOL_LIST_TTL_MS = 30_000;
const STDIO_ANNOTATION_PROBE_FAILURE_TTL_MS = 10_000, STDIO_ANNOTATION_SUCCESS_TTL_MS = 5 * 60_000;
const MAX_SEARCH_CATALOG_CACHE_ENTRIES = 32;
const MAX_OPENCODE_LIST_CACHE_ENTRIES = 64;
const MAX_HOST_MCP_CACHE_ENTRIES = 128;
const CODE_MODE_PRETTY_THRESHOLD_BYTES = 16_000;
const realpathNativeInitial = typeof fs.realpath?.native === "function" ? fs.realpath.native : undefined;
const realpathNativePromisified = realpathNativeInitial ? promisify(realpathNativeInitial) : undefined;
const realpathCanonical = (targetPath: string): Promise<string> => {
  const nativeFn = fs.realpath?.native;
  if (typeof nativeFn !== "function") return fs.promises.realpath(targetPath);
  if (nativeFn === realpathNativeInitial) return realpathNativePromisified!(targetPath);
  return new Promise<string>((resolve, reject) => { nativeFn(targetPath, (err, resolved) => { if (err) reject(err); else resolve(String(resolved)); }); });
};

interface WarmWorkerSlot {
  readonly child: ChildProcessWithoutNullStreams;
  readonly nodeBinary: string;
  readonly spawnedAt: number;
  readonly spawnSeq: number;
  timer: ReturnType<typeof setTimeout>;
  readonly detach: () => void;
}

interface WarmWorkspacePool {
  readonly slots: WarmWorkerSlot[];
  targetDepth: number;
}

interface IndexedSearchTool {
  readonly server: string;
  readonly serverLc: string;
  readonly serverSegments: ReadonlySet<string>;
  readonly serverStems: ReadonlySet<string>;
  readonly tool: McpToolRecord;
  readonly nameLc: string;
  readonly nameSegments: readonly string[];
  readonly nameSegmentSet: ReadonlySet<string>;
  readonly nameStems: ReadonlySet<string>;
  readonly descLc: string;
  readonly descSegmentSet: ReadonlySet<string>;
  readonly descStems: ReadonlySet<string>;
  readonly paramSegmentSet: ReadonlySet<string>;
  readonly paramStems: ReadonlySet<string>;
  readonly paramLc: string;
  readonly compactItem: Record<string, unknown>;
  readonly fullItem: Record<string, unknown>;
}
const CODE_MODE_WAIT_TOOL_NAME = "wait";
const CODE_MODE_MAX_WAIT_MS = 270_000;
const CODE_MODE_DEFAULT_WAIT_MS = 120_000;
const CODE_MODE_COMPLETED_JOB_TTL_MS = 5 * 60_000;
const CODE_MODE_MAX_COMPLETED_JOBS = 128;
function isBlockedBarePluginToolName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower) return true;
  const root = getRootMcpNamespace(lower);
  return [lower, root, lower.replace(/_/g, "-"), root.replace(/_/g, "-")].some(isReservedOrBuiltinMcpName);
}
function extractRegisteredNamespaces(tools: readonly RegisteredOpenCodeTool[]): string[] {
  const seen = new Set<string>();
  let hasEligibleBarePluginTool = false;
  for (const tool of tools) {
    if (tool?.options?.codemode === false) continue;
    const rootNs = getSafeRootMcpNamespace(tool?.options?.namespace);
    if (rootNs) { seen.add(rootNs); continue; }
    const toolNs = typeof tool?.options?.namespace === "string" ? tool.options.namespace.trim() : "";
    if (toolNs) continue;
    if (tool?.options?.codemode === true || isPlainObject(tool?.options?.codemode)) hasEligibleBarePluginTool = true;
  }
  if (hasEligibleBarePluginTool) seen.add(CODE_MODE_PLUGIN_TOOL_TARGET);
  return [...seen].sort((a, b) => a.localeCompare(b));
}
const ALLOWED_MODEL_TYPES = ["chat", "image", "video", "decision", "realtime", "embedding", "transcription", "speech"] as const;
const MODEL_STATUSES: readonly string[] = ["alpha", "beta", "deprecated", "active"];
const MUTATING_TOOL_WORDS = new Set([
  "create", "delete", "del", "remove", "rm", "destroy", "purge", "truncate", "update", "write", "edit", "patch", "save",
  "run", "interact", "stop", "feedback", "set", "put", "post", "send", "execute", "exec", "eval", "spawn", "click", "fill",
  "press", "navigate", "upload", "deploy", "install", "kill", "cancel", "reset", "clear", "drop", "modify", "agent", "crawl",
  "submit", "start", "launch", "trigger", "schedule", "import", "export", "sync", "publish", "login", "auth", "add", "append",
  "insert", "upsert", "replace", "rename", "move", "merge", "commit", "push", "approve", "reject", "revoke", "grant", "shell",
  "sql", "chown", "chmod", "mkdir", "touch", "mv", "copy", "archive", "rollback", "revert", "mutate", "charge", "refund",
]);
const SAFE_READ_ONLY_TOOL_WORDS = new Set([
  "get", "list", "read", "search", "find", "fetch", "describe", "inspect", "check", "status", "resolve", "geocode", "explore",
  "analyze", "suggest", "scrape", "map", "extract", "lookup", "view", "show", "count", "stats", "info", "ping",
  "health", "help", "docs", "schema", "diff", "log", "history", "tree", "grep", "glob", "ls", "cat", "head", "tail", "reverse",
]);

type CodeModeOpenCodeContext = Partial<Pick<Plugin.Context, "model" | "provider" | "worktree" | "websearch" | "permission" | "tool" | "vcs" | "reference" | "skill" | "agent" | "session">> & { readonly projectID?: string; readonly isWebsearchDisabled?: () => boolean; };
type VcsAction = "get" | "base" | "status" | "branches" | "diff";
type RegisteredOpenCodeTool = Awaited<ReturnType<Plugin.Context["tool"]["list"]>>[number];
interface SessionCapability extends McpSessionCapability { cwd: string; }
interface McpToolAnnotations { readonly readOnlyHint?: boolean; readonly destructiveHint?: boolean; readonly idempotentHint?: boolean; readonly openWorldHint?: boolean; }
interface McpToolRecord { readonly name: string; readonly description: string; readonly inputSchema: Record<string, unknown>; readonly title?: string; readonly annotations?: McpToolAnnotations; }
interface CodeModeToolDefinitionRecord { readonly name: string; readonly title: string; readonly description: string; readonly inputSchema: Record<string, unknown>; readonly annotations: Readonly<Record<string, boolean>>; readonly [key: string]: unknown; }
interface OpenCodeMcpToolMatch {
  readonly hasRegisteredTools: boolean;
  readonly tools: readonly McpToolRecord[];
  readonly handlers: ReadonlyMap<string, RegisteredOpenCodeTool>;
  readonly readOnlyNames: ReadonlySet<string>;
  readonly unannotatedNonReadOnlyNames: ReadonlySet<string>;
}
interface CodeModeDiagnostic { readonly kind: string; readonly message: string; readonly location?: { readonly line: number; readonly column: number }; readonly suggestions?: readonly string[]; }
interface CodeModeToolCallRecord { readonly tool: string; readonly status: "running" | "completed" | "error" | "aborted"; readonly input: Record<string, unknown>; readonly durationMs?: number; readonly error?: string; }
type CodeModeLiveToolCallRecord = Omit<CodeModeToolCallRecord, "status"> & { readonly status: "running" | "completed" | "error" };
export interface CodeModeLiveToolEvent {
  readonly sessionID: string;
  readonly executionId: string;
  readonly event: "start" | "end" | "detach";
  readonly callId?: number;
  readonly tool?: string;
  readonly status?: "running" | "completed" | "error";
  readonly input?: Record<string, unknown>;
  readonly durationMs?: number;
  readonly error?: string;
}
interface CodeModeExecutionRecord {
  readonly sessionID: string; readonly startedAt: number; readonly finishedAt: number; readonly ok: boolean; readonly durationMs: number;
  readonly toolCalls: readonly CodeModeToolCallRecord[]; readonly error?: string;
}
interface ActiveCodeModeJob {
  readonly sessionID: string;
  cancel: () => void;
  backgrounded: boolean;
}
interface CompletedCodeModeJob {
  readonly jobId: string;
  readonly sessionID: string;
  readonly finishedAt: number;
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: Error;
  readonly cancelled?: boolean;
  readonly notified: boolean;
}
interface JobWaiter {
  readonly sessionID: string;
  readonly jobId?: string;
  readonly finish: (completed: CompletedCodeModeJob) => void;
  readonly reject: (err: Error) => void;
  readonly cleanup: () => void;
}
interface ExternalFsRunCache {
  readonly boundaries: Map<string, Promise<{ readonly canonical: string; readonly stat: fs.Stats }>>;
  readonly targets: Map<string, Promise<string>>;
}

class CodeModeDiagnosticError extends Error {
  constructor(readonly diagnostic: CodeModeDiagnostic, readonly logs?: readonly string[], readonly logsTruncated?: boolean, readonly toolCalls?: readonly CodeModeToolCallRecord[]) { super(diagnostic.message); this.name = "CodeModeDiagnosticError"; }
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isFiniteNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
function copyCompactSearchItem(item: Record<string, unknown>): Record<string, unknown> {
  const params = item.params;
  return isPlainObject(params) ? { ...item, params: { ...params } } : { ...item };
}
const nonEmptyStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const unwrapOpenCodeApiData = (raw: unknown): unknown => (isPlainObject(raw) && "data" in raw ? raw.data : raw);

function optIntArg(raw: unknown, label: string, def: number, min: number, max: number, requireInteger = false): number {
  if (raw === undefined) return def;
  if (typeof raw !== "number" || (requireInteger ? !Number.isInteger(raw) || raw < min || raw > max : !Number.isFinite(raw))) throw new TypeError(`${label} must be ${requireInteger ? `an integer between ${min} and ${max}` : "a finite integer"}`);
  return Math.min(max, Math.max(min, Math.trunc(raw)));
}

const collectEnvSecrets = (env?: Readonly<Record<string, string>>) => env ? Object.entries(env).filter(([k, v]) => typeof v === "string" && v.length >= 6 && SECRET_ENV_KEY_RE.test(k)).map(([, v]) => v) : [];

function assertObjectWithKeys(raw: unknown, label: string, allowed: readonly string[]): Record<string, unknown> {
  if (raw !== undefined && !isPlainObject(raw)) throw new TypeError(`${label} input must be an object`);
  const args = (raw ?? {}) as Record<string, unknown>;
  for (const key of Object.keys(args)) if (!allowed.includes(key)) throw new TypeError(`Unknown ${label} argument: ${key}`);
  return args;
}

const normalizeToolInputSchema = (raw: unknown): Record<string, unknown> => {
  const schema: Record<string, unknown> = isPlainObject(raw) && typeof raw.type === "string" ? { ...raw } : { type: "object", properties: {} };
  delete schema.$schema; return schema;
};

function buildProxiedToolRecord(name: string, rawDesc: unknown, rawSchema: unknown, rawTitle: unknown, annotations: McpToolAnnotations | undefined, secrets: readonly string[]): McpToolRecord {
  const title = typeof rawTitle === "string" && rawTitle.trim() ? scrubSecrets(rawTitle, secrets).slice(0, 1_500) : undefined;
  return { name, description: typeof rawDesc === "string" ? scrubSecrets(rawDesc, secrets).slice(0, 4_096) : "", inputSchema: scrubDeepValue(normalizeToolInputSchema(rawSchema), secrets), ...(title ? { title } : {}), ...(annotations ? { annotations } : {}) };
}

function validateAndCheckProxiedArgs(toolName: string, inputSchema: Record<string, unknown>, rawArgs: unknown): Record<string, unknown> {
  if (rawArgs !== undefined && !isPlainObject(rawArgs)) throw new TypeError("Proxied MCP tool arguments must be an object");
  const callArgs = (rawArgs ?? {}) as Record<string, unknown>;
  validateMcpToolArguments(inputSchema, callArgs, () => { const s = summarizeInputSchema(inputSchema); return Object.keys(s).length > 0 ? JSON.stringify(s) : ""; });
  if (isBlockedFirecrawlCall(toolName, callArgs)) throw new Error("firecrawl_scrape actions and profile options are disabled in read-only Code Mode");
  return callArgs;
}

const resolveProxiedTimeoutMs = (executionTimeoutMs: number | undefined, deadlineMs: number): number => {
  const rem = Math.max(1_000, deadlineMs - Date.now());
  return executionTimeoutMs !== undefined ? Math.min(rem, parseClampedTimeoutMs(executionTimeoutMs, CODE_MODE_BACKGROUND_TIMEOUT_MS) ?? rem) : rem;
};

function cachedPromise<T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key); if (hit) return hit;
  const pending = load(); cache.set(key, pending);
  pending.catch(() => { if (cache.get(key) === pending) cache.delete(key); });
  return pending;
}

function rejectWaiterCollection<T extends { readonly sessionID: string; cleanup(): void; reject(err: Error): void }>(items: Iterable<T>, remove: (item: T) => void, reason: string, sessionID?: string): void {
  for (const w of [...items]) {
    if (sessionID !== undefined && w.sessionID !== sessionID) continue;
    remove(w); w.cleanup(); w.reject(new Error(reason));
  }
}

function createLimit(max: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: Array<() => void> = [];
  return <T>(fn: () => Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
    const run = () => { active += 1; void Promise.resolve().then(fn).then(resolve, reject).finally(() => { active -= 1; queue.shift()?.(); }); };
    if (active < max && queue.length === 0) run(); else queue.push(run);
  });
}

function touchMapEntry<K, V>(map: Map<K, V>, key: K, value: V): V {
  map.delete(key); map.set(key, value);
  return value;
}

const firstScore = (...matches: Array<readonly [boolean, number]>): number => matches.find(([ok]) => ok)?.[1] ?? 0;

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined, message: string | (() => string), onAbort?: () => void): Promise<T> {
  if (!signal) return promise;
  let remove = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    const onSignal = () => { onAbort?.(); reject(new Error(typeof message === "function" ? message() : message)); };
    remove = () => signal.removeEventListener("abort", onSignal);
    if (signal.aborted) onSignal();
    else signal.addEventListener("abort", onSignal, { once: true });
  });
  return Promise.race([promise, aborted]).finally(remove);
}

function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<{ readonly timedOut: false; readonly value: T } | { readonly timedOut: true }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ readonly timedOut: true }>((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), Math.max(0, timeoutMs));
    timer.unref?.();
  });
  const settled = promise.then((value): { readonly timedOut: false; readonly value: T } => ({ timedOut: false, value }));
  return Promise.race([settled, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

function linkAbortTimeout(timeoutMs: number, abortSignal?: AbortSignal): { readonly signal: AbortSignal; readonly dispose: () => void } {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const onAbort = () => controller.abort();
  if (abortSignal) { if (abortSignal.aborted) controller.abort(); else abortSignal.addEventListener("abort", onAbort, { once: true }); }
  return { signal: controller.signal, dispose: () => { clearTimeout(timer); abortSignal?.removeEventListener("abort", onAbort); } };
}

const strProp = (description: string, extra?: Record<string, unknown>) => ({ type: "string", ...extra, description });
const boolProp = (description: string) => ({ type: "boolean", description });
const intProp = (minimum: number, maximum: number | undefined, description: string) => ({ type: "integer", minimum, ...(maximum !== undefined ? { maximum } : {}), description });

const inputSchemaSummaryCache = new WeakMap<Record<string, unknown>, Record<string, string>>();
const inputSchemaSignatureCache = new WeakMap<Record<string, unknown>, string>();

interface SchemaWalkOptions {
  readonly maxDepth: number;
  readonly inclusiveDepth: boolean;
  readonly maxProps: number;
  readonly includeDescriptions: boolean;
  readonly signatureStyle: boolean;
}

const schemaRequiredSet = (d: any): Set<string> => new Set(Array.isArray(d?.required) ? d.required.filter((r: unknown): r is string => typeof r === "string") : []);
const schemaDescriptionSuffix = (d: any, includeDescriptions: boolean): string => {
  if (!includeDescriptions || !d || typeof d !== "object" || typeof d.description !== "string") return "";
  const text = scrubSecrets(d.description.trim()).slice(0, 60);
  return text ? ` - ${text}` : "";
};

function formatSchemaObjectProps(d: any, depth: number, opts: SchemaWalkOptions): string {
  const req = schemaRequiredSet(d);
  const entries = Object.entries(d.properties as Record<string, unknown>);
  const inner = entries.slice(0, opts.maxProps).map(([k, v]) => opts.signatureStyle
    ? `${k}${req.has(k) ? "" : "?"}: ${walkSchemaType(v, depth + 1, opts)}`
    : `${k}: ${walkSchemaType(v, depth + 1, opts)}${req.has(k) ? " (required)" : ""}${schemaDescriptionSuffix(v, opts.includeDescriptions)}`);
  const body = `${inner.join(", ")}${entries.length > opts.maxProps ? ", ..." : ""}`;
  return opts.signatureStyle ? `{ ${body} }` : `{${body}}`;
}

function walkSchemaType(d: any, depth: number, opts: SchemaWalkOptions): string {
  if (!d || typeof d !== "object") return "unknown";
  const normType = (t: string): string => (opts.signatureStyle && t === "integer" ? "number" : t);
  if (Array.isArray(d.enum)) {
    if (d.enum.length === 0) return "never";
    return `${d.enum.slice(0, 8).map((v: unknown) => JSON.stringify(v) ?? "unknown").join(" | ")}${d.enum.length > 8 ? " | ..." : ""}`;
  }
  for (const [key, sep] of [["anyOf", " | "], ["oneOf", " | "], ["allOf", " & "]] as const) {
    if (Array.isArray(d[key]) && d[key].length > 0) return d[key].slice(0, 3).map((item: any) => walkSchemaType(item, depth + 1, opts)).join(sep);
  }
  if (Array.isArray(d.type)) return d.type.map((t: unknown) => (opts.signatureStyle ? (typeof t === "string" ? normType(t) : "unknown") : t)).join(" | ");
  const withinDepth = opts.inclusiveDepth ? depth <= opts.maxDepth : depth < opts.maxDepth;
  if (d.type === "array") {
    if (!d.items || !withinDepth) return opts.signatureStyle ? "unknown[]" : "array";
    const inner = walkSchemaType(d.items, depth + 1, opts);
    return opts.signatureStyle ? (/[|&]/.test(inner) && !inner.startsWith("{") ? `(${inner})[]` : `${inner}[]`) : `array<${inner}>`;
  }
  if (d.type === "object" || isPlainObject(d.properties)) {
    if (withinDepth && isPlainObject(d.properties) && Object.keys(d.properties).length > 0) return formatSchemaObjectProps(d, depth, opts);
    if (withinDepth && isPlainObject(d.additionalProperties)) return `Record<string, ${walkSchemaType(d.additionalProperties, depth + 1, opts)}>`;
    if (opts.signatureStyle && d.additionalProperties === true) return "Record<string, unknown>";
    return "object";
  }
  return typeof d.type === "string" ? normType(d.type) : (opts.signatureStyle ? "unknown" : "any");
}

function summarizeInputSchema(schema: Record<string, unknown>): Record<string, string> {
  if (!isPlainObject(schema)) return {};
  const cached = inputSchemaSummaryCache.get(schema);
  if (cached) return { ...cached };
  const props = schema.properties;
  if (!isPlainObject(props)) {
    inputSchemaSummaryCache.set(schema, {});
    return {};
  }
  const MAX_SUMMARY_CHARS = 900, MAX_TYPE_ONLY_CHARS = 1_200;
  const req = schemaRequiredSet(schema);
  const buildOut = (includeDescriptions: boolean): Record<string, string> => {
    const opts: SchemaWalkOptions = { maxDepth: 2, inclusiveDepth: true, maxProps: 10, includeDescriptions, signatureStyle: false };
    const built: Record<string, string> = {};
    for (const [k, d] of Object.entries(props)) built[k] = `${walkSchemaType(d, 0, opts)}${req.has(k) ? " (required)" : ""}${schemaDescriptionSuffix(d, includeDescriptions)}`;
    return built;
  };
  let out = buildOut(true);
  if (JSON.stringify(out).length > MAX_SUMMARY_CHARS) {
    out = buildOut(false);
    let json = JSON.stringify(out);
    while (json.length > MAX_TYPE_ONLY_CHARS) {
      const keys = Object.keys(out);
      if (keys.length === 0) break;
      const last = keys[keys.length - 1]!;
      const excess = json.length - MAX_TYPE_ONLY_CHARS;
      if (out[last]!.length <= excess) delete out[last];
      else out[last] = out[last]!.slice(0, out[last]!.length - excess);
      json = JSON.stringify(out);
    }
  }
  inputSchemaSummaryCache.set(schema, { ...out });
  return out;
}

function renderInputSignature(schema: unknown): string {
  if (!isPlainObject(schema)) return "{}";
  const cached = inputSchemaSignatureCache.get(schema);
  if (cached !== undefined) return cached;
  const MAX_SIGNATURE_CHARS = 800;
  const opts: SchemaWalkOptions = { maxDepth: 3, inclusiveDepth: false, maxProps: 12, includeDescriptions: false, signatureStyle: true };
  let signature = isPlainObject(schema.properties) && Object.keys(schema.properties).length > 0 ? formatSchemaObjectProps(schema, 0, opts) : "{}";
  if (signature.length > MAX_SIGNATURE_CHARS) signature = signature.slice(0, MAX_SIGNATURE_CHARS);
  inputSchemaSignatureCache.set(schema, signature);
  return signature;
}

function validateMcpToolArguments(inputSchema: Record<string, unknown>, callArgs: Record<string, unknown>, signature: string | (() => string)): void {
  let cachedSuffix: string | undefined;
  const suffix = () => {
    if (cachedSuffix === undefined) {
      const sig = typeof signature === "function" ? signature() : signature;
      cachedSuffix = sig ? `. Expected input: ${sig}` : "";
    }
    return cachedSuffix;
  };
  if (Array.isArray(inputSchema.required)) {
    for (const key of inputSchema.required) {
      if (typeof key === "string" && (!(key in callArgs) || callArgs[key] === undefined)) throw new TypeError(`Missing required argument: ${key}${suffix()}`);
    }
  }
  if (!isPlainObject(inputSchema.properties)) return;
  const matchesType = (val: unknown, type: string): boolean => {
    switch (type) {
      case "string": return typeof val === "string";
      case "number": return typeof val === "number" && Number.isFinite(val);
      case "integer": return typeof val === "number" && Number.isInteger(val);
      case "boolean": return typeof val === "boolean";
      case "array": return Array.isArray(val);
      case "object": return isPlainObject(val);
      case "null": return val === null;
      default: return true;
    }
  };
  const properties = inputSchema.properties as Record<string, unknown>;
  for (const [key, val] of Object.entries(callArgs)) {
    if (val === undefined) continue;
    const propRaw = properties[key];
    if (!isPlainObject(propRaw)) continue;
    const prop = propRaw as Record<string, unknown>;
    if (Array.isArray(prop.enum)) {
      if (prop.enum.length === 0) throw new TypeError(`Invalid argument ${key}: expected never (empty enum)${suffix()}`);
      const matches = prop.enum.some((e) => (e !== null && typeof e === "object") || (val !== null && typeof val === "object") ? JSON.stringify(e) === JSON.stringify(val) : e === val);
      if (!matches) throw new TypeError(`Invalid argument ${key}: expected one of ${prop.enum.slice(0, 5).map((v) => JSON.stringify(v)).join(", ")}${prop.enum.length > 5 ? ", ..." : ""}${suffix()}`);
      continue;
    }
    const types = typeof prop.type === "string" ? [prop.type] : Array.isArray(prop.type) ? prop.type.filter((t): t is string => typeof t === "string") : [];
    if (types.length > 0 && !types.some((t) => matchesType(val, t))) throw new TypeError(`Invalid argument ${key}: expected ${types.join(" | ")}${suffix()}`);
  }
}

const MCP_ANNOTATION_KEYS: readonly (keyof McpToolAnnotations)[] = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"];
function sanitizeMcpAnnotations(raw: unknown): McpToolAnnotations | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: { -readonly [key in keyof McpToolAnnotations]?: boolean } = {};
  for (const key of MCP_ANNOTATION_KEYS) { const value = raw[key]; if (typeof value === "boolean") out[key] = value; }
  return Object.keys(out).length > 0 ? out : undefined;
}

type WordSegmenter = { segment: (text: string) => Iterable<{ readonly segment: string; readonly isWordLike?: boolean }> };
let cachedWordSegmenter: WordSegmenter | null | undefined;
function getWordSegmenter(): WordSegmenter | undefined {
  if (cachedWordSegmenter !== undefined) return cachedWordSegmenter ?? undefined;
  const hasSegmenter = typeof Intl !== "undefined" && typeof (Intl as unknown as { Segmenter?: unknown }).Segmenter === "function";
  const SegmenterCtor = hasSegmenter ? (Intl as unknown as { Segmenter: new (locale?: string, options?: { granularity: string }) => WordSegmenter }).Segmenter : undefined;
  cachedWordSegmenter = SegmenterCtor ? new SegmenterCtor(undefined, { granularity: "word" }) : null;
  return cachedWordSegmenter ?? undefined;
}

const ASCII_ONLY_RE = /^[\x00-\x7f]*$/;
const MAX_TOOL_WORD_CACHE_ENTRIES = 2_048;
const splitToolWordsCache = new Map<string, readonly string[]>();
const stemToolWordCache = new Map<string, string>();

function splitToolWords(text: string): readonly string[] {
  const cached = splitToolWordsCache.get(text);
  if (cached !== undefined) return touchMapEntry(splitToolWordsCache, text, cached);
  let words: string[];
  if (ASCII_ONLY_RE.test(text)) {
    const spaced = text.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").replace(/([a-z0-9])([A-Z])/g, "$1 $2");
    words = spaced.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  } else {
    const normalized = text.normalize("NFC"), chunks: string[] = [];
    if (ASCII_ONLY_RE.test(normalized)) chunks.push(normalized);
    else {
      const segmenter = getWordSegmenter();
      if (segmenter) { for (const part of segmenter.segment(normalized)) if (part.isWordLike) chunks.push(part.segment); }
      else chunks.push(...normalized.split(/[^\p{L}\p{N}]+/u));
    }
    words = [];
    for (const chunk of chunks) {
      const spaced = chunk.replace(/([\p{Lu}]+)([\p{Lu}][\p{Ll}])/gu, "$1 $2").replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu, "$1 $2");
      for (const word of spaced.toLowerCase().split(/[^\p{L}\p{N}]+/u)) if (word) words.push(word);
    }
  }
  const frozen = Object.freeze(words);
  setBoundedMapEntry(splitToolWordsCache, text, frozen, MAX_TOOL_WORD_CACHE_ENTRIES);
  return frozen;
}

function stemToolWord(word: string): string {
  const cached = stemToolWordCache.get(word);
  if (cached !== undefined) return touchMapEntry(stemToolWordCache, word, cached);
  let stem = word.toLowerCase();
  const trimRepeatedEnd = (base: string) => base.length > 3 && base[base.length - 1] === base[base.length - 2] ? base.slice(0, -1) : base;
  if (stem.length > 4 && stem.endsWith("ies")) stem = `${stem.slice(0, -3)}y`;
  else if (stem.length > 5 && stem.endsWith("ing")) stem = trimRepeatedEnd(stem.slice(0, -3));
  else if (stem.length > 4 && stem.endsWith("ed")) stem = trimRepeatedEnd(stem.slice(0, -2));
  else if (stem.length > 3 && /(?:ch|sh|ss|x|z)es$/.test(stem)) stem = stem.slice(0, -2);
  else if (stem.length > 3 && stem.endsWith("s") && !/(?:ss|us|is)$/.test(stem)) stem = stem.slice(0, -1);
  setBoundedMapEntry(stemToolWordCache, word, stem, MAX_TOOL_WORD_CACHE_ENTRIES);
  return stem;
}

function isReadOnlyMcpTool(tool: { readonly name?: unknown; readonly annotations?: { readonly readOnlyHint?: unknown; readonly destructiveHint?: unknown; readonly idempotentHint?: unknown; readonly openWorldHint?: unknown } }): boolean {
  const name = nonEmptyStr(tool?.name) ?? "";
  if (!name || tool.annotations?.destructiveHint === true || tool.annotations?.readOnlyHint === false) return false;
  if (tool.annotations?.readOnlyHint === true) return true;
  const words = splitToolWords(name);
  return !words.some((w) => MUTATING_TOOL_WORDS.has(w)) && words.some((w) => SAFE_READ_ONLY_TOOL_WORDS.has(w));
}

function extractMcpTextContent(content: unknown): { readonly count: number; readonly text: string } {
  const texts = (Array.isArray(content) ? content : []).filter((i: any) => i !== undefined).map((i: any) => (i?.type === "text" && typeof i.text === "string" ? i.text : JSON.stringify(i)));
  return { count: texts.length, text: texts.join("\n") };
}

const parseJsonContainer = (text: string): { readonly parsed: boolean; readonly value?: unknown } => {
  const trimmed = text.trim();
  if (!((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]")))) return { parsed: false };
  try { return { parsed: true, value: JSON.parse(trimmed) }; } catch { return { parsed: false }; }
};

const parseOrScrubText = (text: string, secrets?: Iterable<string>): unknown => {
  const parsed = parseJsonContainer(text);
  return parsed.parsed ? scrubDeepValue(parsed.value, secrets) : scrubSecrets(text, secrets);
};

function extractMcpCallResultValue(rawResult: any, secrets?: Iterable<string>): unknown {
  const { count, text } = extractMcpTextContent(rawResult?.content);
  if (rawResult?.isError === true) throw new Error((rawResult.structuredContent !== undefined ? JSON.stringify(scrubDeepValue(rawResult.structuredContent, secrets)) : undefined) || scrubSecrets(text, secrets) || "MCP tool returned an error");
  if (rawResult?.structuredContent !== undefined) return scrubDeepValue(rawResult.structuredContent, secrets);
  if (count === 1) return parseOrScrubText(text, secrets);
  return scrubSecrets(text, secrets);
}

function extractRegisteredMcpToolResult(rawResult: any, secrets?: Iterable<string>): unknown {
  if (isPlainObject(rawResult) && "output" in rawResult && rawResult.output !== undefined) return scrubDeepValue(rawResult.output, secrets);
  const content = rawResult?.content;
  if (typeof content === "string") return parseOrScrubText(content, secrets);
  if (Array.isArray(content)) {
    const { count, text } = extractMcpTextContent(content);
    return count === 1 ? parseOrScrubText(text, secrets) : scrubSecrets(text, secrets);
  }
  return null;
}

const isBlockedFirecrawlCall = (name: string, args: unknown): boolean =>
  name === "firecrawl_scrape" && isPlainObject(args) && (args.actions !== undefined || args.profile !== undefined);

async function resolveStdioSpawn(command: string, args: readonly string[], preResolvedNodeBinary?: string): Promise<{ readonly command: string; readonly args: readonly string[] }> {
  if (process.platform === "win32" && ["npx", "npx.cmd"].includes(path.basename(command).toLowerCase())) {
    try {
      const nodeBin = preResolvedNodeBinary ?? (await resolveNodeBinaryAsync()), npxCli = path.join(path.dirname(nodeBin), "node_modules", "npm", "bin", "npx-cli.js");
      if (fs.existsSync(npxCli)) return { command: nodeBin, args: [npxCli, ...args] };
    } catch {}
  }
  return { command, args };
}

const TRANSIENT_MCP_ERROR_CODES = new Set(["EPIPE", "ECONNRESET", "ECONNABORTED", "ETIMEDOUT", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "ERR_STREAM_PREMATURE_CLOSE"]);

export function isTransientMcpError(error: unknown): boolean {
  const record = error && typeof error === "object" ? (error as { readonly code?: unknown; readonly message?: unknown }) : undefined;
  const code = record?.code;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : typeof record?.message === "string" ? record.message : "";
  const numericCode = typeof code === "number" && Number.isFinite(code) ? code : typeof code === "string" && /^\d+$/.test(code) ? Number(code) : undefined;
  if (numericCode !== undefined) return numericCode === 408 || numericCode === 429 || (numericCode >= 500 && numericCode <= 599 && numericCode !== 501);
  if (typeof code === "string" && code && TRANSIENT_MCP_ERROR_CODES.has(code.toUpperCase())) return true;
  if (/was aborted|\baborted\b|cancelled|canceled/i.test(message)) return false;
  const httpStatus = /(?:\bHTTP(?:\/\d+(?:\.\d+)?)?[\s:]+)?(?<!\d)(408|429|5\d{2})(?!\d)/i.exec(message)?.[1];
  // A bare three-digit number only counts as an HTTP status in an HTTP context.
  if (httpStatus) {
    if (httpStatus === "501") return false;
    if (httpStatus === "408" || httpStatus === "429" || /\bhttp\b/i.test(message) || code !== undefined || /^MCP error \d+:/i.test(message)) return true;
  }
  return /timed?\s*out|timeout|broken pipe|\bEPIPE\b|\bECONNRESET\b|\bECONNABORTED\b|\bETIMEDOUT\b|\bEAI_AGAIN\b|process (?:exit|exited|error)|\bexited\b|disconnect|connection (?:closed|reset|terminated|refused)|socket hang up|\bclosed\b|\bterminated\b/i.test(message);
}

function collectSchemaPropertyNames(schema: unknown, depth = 0, out: string[] = []): string[] {
  if (!schema || typeof schema !== "object" || depth > 2) return out;
  const record = schema as Record<string, unknown>;
  if (isPlainObject(record.properties)) for (const [name, sub] of Object.entries(record.properties)) { out.push(name); collectSchemaPropertyNames(sub, depth + 1, out); }
  if (isPlainObject(record.items)) collectSchemaPropertyNames(record.items, depth + 1, out);
  for (const key of ["anyOf", "oneOf", "allOf"] as const) { const subs = record[key]; if (Array.isArray(subs)) for (const sub of subs) collectSchemaPropertyNames(sub, depth + 1, out); }
  return out;
}

const toolSignatureCache = new WeakMap<object, string>();
const toolExecuteIdentityIds = new WeakMap<object, number>();
let toolExecuteIdentitySeq = 0;
let lastToolListSnapshot: readonly RegisteredOpenCodeTool[] | undefined;
let lastToolListSignature: string | undefined;

function toolExecuteIdentityId(execute: unknown): number | null {
  if (typeof execute !== "function" && (typeof execute !== "object" || execute === null)) return null;
  const key = execute as object;
  let id = toolExecuteIdentityIds.get(key);
  if (id === undefined) { id = ++toolExecuteIdentitySeq; toolExecuteIdentityIds.set(key, id); }
  return id;
}

function registeredToolListSignature(tools: readonly RegisteredOpenCodeTool[]): string | undefined {
  if (lastToolListSnapshot !== undefined && lastToolListSignature !== undefined && tools.length === lastToolListSnapshot.length && tools.every((tool, idx) => tool === lastToolListSnapshot![idx])) return lastToolListSignature;
  try {
    const parts: string[] = [];
    for (const tool of tools) {
      let cached = toolSignatureCache.get(tool as unknown as object);
      if (cached === undefined) {
        const record = tool as unknown as Record<string, unknown>;
        const options = isPlainObject(record.options) ? record.options : {};
        cached = JSON.stringify([record.id ?? null, record.name ?? null, record.description ?? null, record.title ?? null, options.namespace ?? null, options.codemode ?? null, options.permission ?? null, options.annotations ?? null, record.input ?? null, record.annotations ?? null, toolExecuteIdentityId(record.execute)]);
        toolSignatureCache.set(tool as unknown as object, cached);
      }
      parts.push(cached);
    }
    const signature = parts.join("\n");
    lastToolListSnapshot = tools.slice();
    lastToolListSignature = signature;
    return signature;
  } catch {
    return undefined;
  }
}

const PROCESS_STDERR_ERROR_LINE_RE = /^(?:[A-Z][A-Za-z0-9_]*Error|Error|DOMException|AggregateError|AssertionError)\b(?:\s*\[[^\]]+\])?:/;
const PROCESS_STDERR_NOISE_LINE_RE = /^(?:Node\.js v\d+|at\s+|\^+$|[{}]+$)/;
const PROCESS_STDERR_MAX_CHARS = 500;
const PROCESS_STDERR_ANSI_RE = /\u001b\][^\u0007]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-_]/g;
const PROCESS_STDERR_CTRL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

export function summarizeProcessStderr(stderrTail: string, extraSecrets?: readonly string[]): string {
  const cleaned = stderrTail.replace(PROCESS_STDERR_ANSI_RE, "").replace(PROCESS_STDERR_CTRL_RE, "");
  const lines = cleaned.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return "";
  const picked = lines.findLast((line) => PROCESS_STDERR_ERROR_LINE_RE.test(line)) ?? lines.findLast((line) => !PROCESS_STDERR_NOISE_LINE_RE.test(line)) ?? "";
  const scrubbed = scrubSecrets(picked || lines[lines.length - 1]!, extraSecrets);
  return scrubbed.length > PROCESS_STDERR_MAX_CHARS ? `${scrubbed.slice(0, PROCESS_STDERR_MAX_CHARS - 3)}...` : scrubbed;
}

const proxiedTargetSignatureCache = new WeakMap<CodeModeStdioMcpTarget, string>();

function proxiedTargetSignature(t: CodeModeStdioMcpTarget): string {
  const cached = proxiedTargetSignatureCache.get(t);
  if (cached !== undefined) return cached;
  const env = Object.entries(t.env ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const { type, name, command, args, cwd, protocol, startupTimeoutMs, catalogTimeoutMs, executionTimeoutMs } = t;
  const sig = JSON.stringify({ type, name, command, args: Array.isArray(args) ? args : [], env, cwd: cwd ?? null, protocol: protocol ?? null, startupTimeoutMs: startupTimeoutMs ?? null, catalogTimeoutMs: catalogTimeoutMs ?? null, executionTimeoutMs: executionTimeoutMs ?? null });
  proxiedTargetSignatureCache.set(t, sig);
  return sig;
}

class StdioMcpProxyClient {
  private readonly pending = new Map<number, { readonly resolve: (v: unknown) => void; readonly reject: (e: Error) => void; readonly timer: ReturnType<typeof setTimeout>; readonly cleanup?: () => void }>();
  private nextId = 1; private stderrTail = ""; private closed = false; private toolsStale = false; private toolsGeneration = 0; private toolsRefreshPromise?: Promise<void>;
  private readonly envSecrets: readonly string[];
  lastUsedAt = Date.now(); tools: readonly McpToolRecord[] = []; allowedNames: ReadonlySet<string> = new Set(); allAnnotations: ReadonlyMap<string, McpToolAnnotations> = new Map();

  get busy(): boolean { return this.pending.size > 0; }

  private constructor(readonly target: CodeModeStdioMcpTarget, private readonly proc: ChildProcessWithoutNullStreams, maxTransportBytes: number, onExit: () => void, readonly cwd: string) {
    this.envSecrets = collectEnvSecrets(target.env);
    for (const s of [proc.stdin, proc.stdout, proc.stderr]) s.on("error", () => {});
    const parser = createNdjsonLineParser(
      (line) => {
        let msg: any;
        try { msg = JSON.parse(line); } catch { return; }
        if (msg?.id == null) { if (msg?.method === "notifications/tools/list_changed") this.invalidateTools(); return; }
        if (typeof msg.method === "string") {
          if (msg.method === "roots/list") this.writeJson({ jsonrpc: "2.0", id: msg.id, result: { roots: [{ uri: pathToFileURL(this.cwd).href, name: path.basename(this.cwd) }] } });
          else if (msg.method === "ping") this.writeJson({ jsonrpc: "2.0", id: msg.id, result: {} });
          else this.writeJson({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Unsupported client method: ${msg.method}` } });
          return;
        }
        const entry = this.takePending(Number(msg.id));
        if (!entry) return; // Late response after timeout/abort: ignore quietly, keep the proxy connection usable.
        if (msg.error) {
          const code = msg.error?.code;
          const rawMessage = String(msg.error?.message ?? "MCP error");
          const err = new Error(scrubSecrets(code !== undefined ? `MCP error ${String(code)}: ${rawMessage}` : rawMessage, this.envSecrets)) as Error & { code?: unknown };
          if (code !== undefined) err.code = code;
          entry.reject(err);
        } else entry.resolve(msg.result);
      },
      { maxBytes: maxTransportBytes, onOverflow: () => { this.failClosed(`MCP server "${target.name}" response exceeded ${maxTransportBytes}-byte limit`, onExit); void terminateProcessTree(proc, 0); } },
    );
    proc.stderr.on("data", (c: Buffer) => { this.stderrTail = `${this.stderrTail}${c.toString("utf8")}`.slice(-4_000); });
    proc.stdout.on("data", (c: Buffer) => parser.push(c));
    proc.on("error", (err) => this.failClosed(scrubSecrets(`${target.name} process error: ${err.message}`, this.envSecrets), onExit));
    proc.on("exit", (code, signal) => { const tail = summarizeProcessStderr(this.stderrTail, this.envSecrets); this.failClosed(`${target.name} exited (code=${code}, signal=${signal})${tail ? `: ${tail}` : ""}`, onExit); });
  }

  private takePending(id: number) {
    const entry = this.pending.get(id);
    if (!entry) return undefined;
    this.pending.delete(id); clearTimeout(entry.timer); entry.cleanup?.();
    return entry;
  }

  private writeJson(payload: unknown): void {
    if (this.closed || !this.proc.stdin.writable) return;
    try { this.proc.stdin.write(`${JSON.stringify(payload)}\n`); } catch {}
  }

  private getStartupTimeoutMs = () => parseClampedTimeoutMs(this.target.startupTimeoutMs) ?? 30_000;
  private getCatalogTimeoutMs = () => parseClampedTimeoutMs(this.target.catalogTimeoutMs) ?? this.getStartupTimeoutMs();

  private failClosed(reason: string, onExit?: () => void): void {
    this.closed = true;
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.cleanup?.(); entry.reject(new Error(reason)); }
    this.pending.clear(); onExit?.();
  }

  private applyTools(listed: { readonly tools?: unknown } | undefined, startGen: number): void {
    const tools: McpToolRecord[] = [], allowedNames = new Set<string>(), allAnnotations = new Map<string, McpToolAnnotations>();
    for (const item of Array.isArray(listed?.tools) ? listed.tools : []) {
      try {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const rawName = (item as any).name;
        if (typeof rawName !== "string" || /[\x00-\x1f\x7f]/.test(rawName)) continue;
        const name = rawName.trim();
        if (!name || !isSafeMcpIdentifier(name)) continue;
        const annotations = sanitizeMcpAnnotations((item as any).annotations);
        if (annotations && !allAnnotations.has(name)) allAnnotations.set(name, annotations);
        if (!isReadOnlyMcpTool(item as any) || allowedNames.has(name)) continue;
        allowedNames.add(name);
        tools.push(buildProxiedToolRecord(name, (item as any).description, (item as any).inputSchema, (item as any).title, annotations, this.envSecrets));
      } catch { continue; }
    }
    tools.sort((a, b) => a.name.localeCompare(b.name));
    this.tools = tools; this.allowedNames = allowedNames; this.allAnnotations = allAnnotations; this.lastUsedAt = Date.now();
    if (this.toolsGeneration === startGen) this.toolsStale = false;
  }

  invalidateTools(): void { this.toolsStale = true; this.toolsGeneration += 1; }

  private async delayWithSignal(ms: number, method: string, signal?: AbortSignal): Promise<void> {
    if (ms <= 0) return;
    if (signal?.aborted) throw new Error(`MCP request ${this.target.name}.${method} was aborted`);
    await new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => { if (timer) clearTimeout(timer); reject(new Error(`MCP request ${this.target.name}.${method} was aborted`)); };
      timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async requestReadOnlyWithRetry(method: "tools/list", params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    const startedAt = Date.now();
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (signal?.aborted) throw new Error(`MCP request ${this.target.name}.${method} was aborted`);
      const remaining = timeoutMs - (Date.now() - startedAt);
      if (remaining <= 0) throw lastError instanceof Error ? lastError : new Error(`MCP request ${this.target.name}.${method} timed out after ${timeoutMs}ms`);
      try {
        return await this.request(method, params, remaining, signal);
      } catch (error) {
        lastError = error;
        if (signal?.aborted || attempt >= 2 || !isTransientMcpError(error)) throw error;
        const elapsed = Date.now() - startedAt;
        const backoff = Math.min(250 * 2 ** attempt, Math.max(0, timeoutMs - elapsed));
        await this.delayWithSignal(backoff, method, signal);
      }
    }
    throw lastError instanceof Error ? lastError : new Error(`MCP request ${this.target.name}.${method} failed`);
  }

  private async fetchAllTools(timeoutMs: number, signal?: AbortSignal): Promise<{ readonly tools: unknown[] }> {
    const tools: unknown[] = [], seenCursors = new Set<string>(), deadline = Date.now() + timeoutMs;
    let cursor: string | undefined;
    for (let page = 0; page < 50; page += 1) {
      if (signal?.aborted) throw new Error(`MCP request ${this.target.name}.tools/list was aborted`);
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`MCP request ${this.target.name}.tools/list timed out after ${timeoutMs}ms`);
      const res = (await this.requestReadOnlyWithRetry("tools/list", cursor === undefined ? {} : { cursor }, remaining, signal)) as { readonly tools?: unknown; readonly nextCursor?: unknown } | undefined;
      if (Array.isArray(res?.tools)) tools.push(...res.tools);
      const nextCursor = typeof res?.nextCursor === "string" && res.nextCursor.length > 0 ? res.nextCursor : undefined;
      if (!nextCursor || seenCursors.has(nextCursor)) break;
      seenCursors.add(nextCursor); cursor = nextCursor;
    }
    return { tools };
  }

  async ensureToolsFresh(maxTimeoutMs?: number): Promise<void> {
    const startedAt = Date.now();
    for (let pass = 0; pass < 3 && this.toolsStale; pass += 1) {
      const elapsed = Date.now() - startedAt;
      if (maxTimeoutMs !== undefined && elapsed >= maxTimeoutMs) return;
      if (this.toolsRefreshPromise) {
        if (maxTimeoutMs === undefined) { await this.toolsRefreshPromise; continue; }
        const remaining = maxTimeoutMs - (Date.now() - startedAt);
        if (remaining <= 0) return;
        const waited = await raceWithTimeout(this.toolsRefreshPromise, remaining);
        if (waited.timedOut) return;
        continue;
      }
      const base = this.getCatalogTimeoutMs(), remaining = maxTimeoutMs !== undefined ? Math.max(1, maxTimeoutMs - elapsed) : base;
      const timeout = maxTimeoutMs !== undefined ? Math.min(base, parseClampedTimeoutMs(maxTimeoutMs) ?? base, remaining) : base, startGen = this.toolsGeneration;
      const refresh = (async () => this.applyTools(await this.fetchAllTools(timeout), startGen))()
        .finally(() => { if (this.toolsRefreshPromise === refresh) this.toolsRefreshPromise = undefined; });
      this.toolsRefreshPromise = refresh; await refresh;
    }
  }

  private request(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (this.closed || !this.proc.stdin.writable) return Promise.reject(new Error(`MCP server "${this.target.name}" is closed`));
    if (signal?.aborted) return Promise.reject(new Error(`MCP request ${this.target.name}.${method} was aborted`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const e = this.takePending(id);
        if (!e) return;
        this.writeJson({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "Request aborted" } });
        e.reject(new Error(`MCP request ${this.target.name}.${method} was aborted`));
      };
      const cleanup = () => signal?.removeEventListener("abort", onAbort);
      const failWrite = (err: unknown) => this.takePending(id)?.reject(new Error(scrubSecrets(`${this.target.name} stdin write failed: ${err instanceof Error ? err.message : String(err)}`, this.envSecrets)));
      const timer = setTimeout(() => {
        const e = this.takePending(id);
        if (e) reject(new Error(`MCP request ${this.target.name}.${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.(); this.pending.set(id, { resolve, reject, timer, cleanup });
      signal?.addEventListener("abort", onAbort, { once: true });
      try { this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (err) => { if (err) failWrite(err); }); } catch (err) { failWrite(err); }
    });
  }

  static async connect(target: CodeModeStdioMcpTarget, maxTransportBytes: number, onExit: (client: StdioMcpProxyClient) => void, baseDir?: string, signal?: AbortSignal, nodeBinary?: string): Promise<StdioMcpProxyClient> {
    if (target.protocol === "2026-07-28") throw new Error(`MCP server "${target.name}" protocol: "2026-07-28" is not supported by the Code Mode stdio fallback proxy`);
    if (signal?.aborted) throw new Error(`MCP server "${target.name}" connection was aborted`);
    const resolved = await resolveStdioSpawn(target.command, target.args, nodeBinary);
    const procCwd = target.cwd !== undefined ? resolveValidatedProxiedMcpCwd(target.cwd, baseDir) : os.tmpdir();
    const startupTimeoutMs = parseClampedTimeoutMs(target.startupTimeoutMs) ?? 30_000;
    const deadline = Date.now() + startupTimeoutMs;
    for (let attempt = 0; ; attempt += 1) {
      if (signal?.aborted) throw new Error(`MCP server "${target.name}" connection was aborted`);
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`MCP request ${target.name}.initialize timed out after ${startupTimeoutMs}ms`);
      const proc = spawn(resolved.command, [...resolved.args], {
        cwd: procCwd,
        windowsHide: true, shell: false, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"], env: buildSanitizedEnv(process.env, target.env) as NodeJS.ProcessEnv,
      });
      const client = new StdioMcpProxyClient(target, proc, maxTransportBytes, () => onExit(client), procCwd);
      let phase: "initialize" | "tools/list" = "initialize";
      try {
        await client.request("initialize", { protocolVersion: "2025-06-18", capabilities: { roots: {} }, clientInfo: { name: "opencode-agy-client-code-mode", version: MCP_SERVER_VERSION } }, remaining, signal);
        phase = "tools/list";
        if (proc.stdin.writable && !client.closed) proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
        const initialGen = client.toolsGeneration;
        client.applyTools(await client.fetchAllTools(client.getCatalogTimeoutMs(), signal), initialGen);
        if (client.toolsGeneration !== initialGen) client.toolsStale = true;
        return client;
      } catch (error) {
        await terminateProcessTree(proc, 0).catch(() => {});
        if (signal?.aborted) throw error;
        if (phase !== "initialize" || attempt >= 2 || !isTransientMcpError(error)) throw error;
        const backoffMs = deadline - Date.now();
        if (backoffMs <= 0) throw error;
        await client.delayWithSignal(Math.min(250 * 2 ** attempt, backoffMs), "initialize", signal);
      }
    }
  }

  async callTool(toolName: string, args: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    this.lastUsedAt = Date.now();
    const raw = await this.request("tools/call", { name: toolName, arguments: args ?? {} }, timeoutMs, signal);
    this.lastUsedAt = Date.now();
    return extractMcpCallResultValue(raw, this.envSecrets);
  }

  async close(): Promise<void> {
    this.failClosed(`MCP server "${this.target.name}" was closed`);
    await terminateProcessTree(this.proc, 250).catch(() => {});
    for (const s of [this.proc.stdin, this.proc.stdout, this.proc.stderr]) { try { (s as { destroy?: () => void }).destroy?.(); } catch {} }
  }
}

function sanitizeSummaryObject(raw: unknown, secrets: readonly string[], maxEntries: number, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isPlainObject(raw)) return out;
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (count++ >= maxEntries) break;
    out[scrubSecrets(key, secrets).slice(0, 100)] = sanitizeSummaryValue(value, secrets, depth);
  }
  return out;
}

function sanitizeSummaryValue(value: unknown, secrets: readonly string[], depth = 0): unknown {
  if (typeof value === "string") return scrubSecrets(value, secrets).slice(0, 4_000);
  if (typeof value === "number" || typeof value === "boolean" || value === null || value === undefined) return value;
  if (Array.isArray(value)) return depth >= 2 ? "[array]" : value.slice(0, 20).map((item) => sanitizeSummaryValue(item, secrets, depth + 1));
  if (isPlainObject(value)) return depth >= 2 ? "[object]" : sanitizeSummaryObject(value, secrets, 30, depth + 1);
  return scrubSecrets(String(value), secrets).slice(0, 400);
}

export class CodeModeHost {
  private static readonly BUILTIN_TOOL_RECORDS: readonly McpToolRecord[] = [
    {
      name: "read",
      description: "Read a UTF-8 file with optional line offset, limit, and 1-based lineNumbers. Directory paths return paged entries; truncated results include a next offset. Paths outside the workspace follow OpenCode permissions.",
      inputSchema: mcpObjectSchema({
        path: strProp("Path to a file or directory (relative paths resolve from the workspace root)."),
        offset: intProp(1, 1_000_000, "1-based starting line or entry. Defaults to 1."),
        limit: intProp(1, 20_000, "Maximum number of lines or entries to return. Defaults to 2000."),
        lineNumbers: boolProp("Prefix each selected line with its 1-based line number. Defaults to false."),
      }, ["path"]),
    },
    {
      name: "glob",
      description: "Find files matching a glob pattern with optional includeStats, limit, and path or modification-time (mtime) sorting. Paths outside the workspace follow OpenCode permissions.",
      inputSchema: mcpObjectSchema({
        pattern: strProp("Glob pattern relative to the search root."),
        path: strProp("Directory or file to start from. Defaults to the workspace root."),
        includeStats: boolProp("Return { path, size, mtimeMs } objects. Defaults to false."),
        limit: intProp(1, 1000, "Maximum number of files to return. Defaults to 1000."),
        sortBy: strProp("Sort by path, modification time, or none. Defaults to \"path\".", { enum: ["path", "mtime", "none"] }),
      }, ["pattern"]),
    },
    {
      name: "grep",
      description: "Search files with a regex or literal pattern; supports streaming line matches, context lines, multiline mode, filesOnly, and skippedFiles reporting. Paths outside the workspace follow OpenCode permissions.",
      inputSchema: mcpObjectSchema({
        pattern: strProp("Regex or literal search pattern (max 1000 characters)."),
        path: strProp("Directory or file to search. Defaults to the workspace root."),
        include: strProp("Glob pattern limiting searched files. Defaults to **/*."),
        limit: intProp(1, 1000, "Maximum matches or files returned. Defaults to 200."),
        caseSensitive: boolProp("Case-sensitive match. Defaults to true."),
        literal: boolProp("Treat pattern as literal text. Defaults to false."),
        multiline: boolProp("Allow matches across line breaks. Defaults to false."),
        filesOnly: boolProp("Return { files: [{ path, count }] } instead of matches."),
        contextLines: intProp(0, 5, "Before and after context lines around each match. Defaults to 0."),
        maxMatchesPerFile: intProp(1, 1000, "Maximum matches per file. Defaults to limit."),
      }, ["pattern"]),
    },
    {
      name: "webfetch",
      description: "Fetch an http or https URL through the SSRF-blocked pinned client and return markdown, text, raw, or JSON content (defaults to markdown).",
      inputSchema: mcpObjectSchema({
        url: strProp("http or https URL to fetch."),
        timeoutMs: intProp(1_000, 120_000, "Request timeout in milliseconds. Defaults to 30000."),
        format: strProp("Response format. Defaults to \"markdown\".", { enum: ["markdown", "text", "raw", "json"] }),
        maxChars: intProp(100, undefined, "Maximum characters returned."),
      }, ["url"]),
    },
    {
      name: "fetch",
      description: "Read-only global fetch(url, init?) for SSRF-blocked GET or HEAD HTTP requests with redirects, headers, timeoutMs, signal (AbortSignal | null, optional), truncated flag, and response text()/json()/arrayBuffer().",
      inputSchema: mcpObjectSchema({
        url: strProp("http or https URL to fetch."),
        init: {
          type: "object",
          properties: {
            method: strProp("HTTP method; only GET and HEAD are allowed. Defaults to GET.", { enum: ["GET", "HEAD"] }),
            headers: { type: "object", additionalProperties: { type: "string" }, description: "Request headers as a plain object of string values." },
            timeoutMs: intProp(1_000, 120_000, "Request timeout in milliseconds. Defaults to 30000."),
            redirect: strProp("Redirect behavior. Defaults to follow.", { enum: ["follow", "manual", "error"] }),
            signal: { type: ["object", "null"], description: "Optional AbortSignal or null to abort the request (signal?: AbortSignal | null)." },
          },
          additionalProperties: false,
        },
      }, ["url"]),
    },
  ];

  private limits: NormalizedCodeModeOptions;
  private readonly server: LoopbackMcpHttpServer<SessionCapability>;
  private readonly activeWorkers = new Map<string, Set<ChildProcess>>(); private readonly pendingTerminations = new Set<Promise<void>>();
  private readonly warmWorkers = new Map<string, WarmWorkspacePool>();
  private warmWorkerSpawnSeq = 0;
  private readonly proxiedSearchConnectLimit = createLimit(3);
  private readonly setupAbortControllers = new Map<string, Set<AbortController>>();
  private readonly activeWorkspaceExecutions = new Map<string, number>();
  private readonly activeJobs = new Map<string, ActiveCodeModeJob>();
  private readonly completedJobs = new Map<string, CompletedCodeModeJob>();
  private readonly jobWaiters = new Set<JobWaiter>();
  private activeExecutions = 0; private executionSeq = 0; private jobSeq = 0; private mcpCallSeq = 0;
  private readonly activeCallsByExecution = new Map<string, Map<string, CodeModeLiveToolCallRecord>>(); private readonly recentExecutions: CodeModeExecutionRecord[] = [];
  private readonly executionWaiters: Array<{ readonly sessionID: string; readonly resolve: () => void; readonly reject: (e: Error) => void; readonly cleanup: () => void }> = [];
  private readonly proxiedClients = new Map<string, StdioMcpProxyClient>(); private readonly proxiedConnectLocks = new Map<string, { readonly promise: Promise<StdioMcpProxyClient>; readonly signature: string; readonly controller: AbortController; stale: boolean }>();
  private readonly proxiedCatalogCache = new Map<string, { readonly signature: string; readonly tools: readonly McpToolRecord[] }>();
  private readonly stdioAnnotationCache = new Map<string, { readonly annotations?: ReadonlyMap<string, McpToolAnnotations>; readonly expiresAt: number }>();
  private readonly stdioAnnotationProbeLocks = new Map<string, { readonly signature: string; readonly controller: AbortController; readonly promise: Promise<boolean>; stale: boolean }>();
  private readonly searchCatalogCache = new Map<string, readonly IndexedSearchTool[]>();
  private readonly searchServerIndexCache = new Map<string, readonly IndexedSearchTool[]>();
  private searchCatalogOptionsVersion = 0;
  private openCodeToolListCache?: { readonly expiresAt: number; readonly tools: readonly RegisteredOpenCodeTool[] }; private openCodeToolListVersion = 0;
  private openCodeToolListInFlight?: { readonly version: number; readonly promise: Promise<readonly RegisteredOpenCodeTool[]> };
  private lastRegisteredNamespaces: string[] = [];
  private readonly registeredMcpToolsCache = new Map<string, { readonly version: number; readonly match: OpenCodeMcpToolMatch }>();
  private openCodeToolListSignature?: string;
  private proxiedTargetsCache?: { readonly serverEntries: readonly (readonly [string, any])[]; readonly limits: NormalizedCodeModeOptions; readonly namespaces: readonly string[]; readonly targets: readonly CodeModeProxiedMcpTarget[]; readonly secrets: readonly string[] };
  private readonly openCodeModelsListCache = new Map<string, { expiresAt: number; promise: Promise<{ readonly modelsData: unknown; readonly providersData: unknown }> }>();
  private readonly openCodeReferencesListCache = new Map<string, { expiresAt: number; promise: Promise<unknown> }>();
  private readonly openCodeSkillsListCache = new Map<string, { expiresAt: number; promise: Promise<unknown> }>();
  private readonly openCodeAgentsListCache = new Map<string, { expiresAt: number; promise: Promise<unknown> }>();
  private reaperTimer?: ReturnType<typeof setInterval>; private lastResolvedNodeBinary?: string; private disposePromise?: Promise<void>;
  private websearchStateInitialized = false; private websearchEnabled = false; private websearchProviders: Array<{ readonly id: string; readonly name: string }> = []; private websearchRefreshSeq = 0; private websearchRefreshPromise?: Promise<boolean>;
  private openCodeVirtualToolsCache?: { readonly key: string; readonly tools: McpToolRecord[] };
  private toolDefinitionCache?: { readonly key: string; readonly definition: CodeModeToolDefinitionRecord };
  private waitToolDefinitionCache?: { readonly definition: CodeModeToolDefinitionRecord };
  private cancelToolDefinitionCache?: { readonly definition: CodeModeToolDefinitionRecord };
  private instructionBlockCache?: { readonly key: string; readonly block: string };
  private readonly searchCatalogIdentityIds = new WeakMap<object, number>();
  private searchCatalogIdentitySeq = 0;

  constructor(
    private readonly defaultCwd: string, rawOptions: CodeModeOptions | undefined, private readonly getOpenCodeMcpServers: () => ReadonlyArray<readonly [string, any]>,
    private readonly openCodeCtx?: CodeModeOpenCodeContext, private readonly getSessionAgent?: (sessionID: string) => string | undefined,
    private readonly isReadOnlySession?: (sessionID: string) => boolean,
    private readonly onToolEvent?: (event: CodeModeLiveToolEvent) => void,
  ) {
    this.limits = normalizeCodeModeOptions(rawOptions);
    this.server = new LoopbackMcpHttpServer<SessionCapability>({
      label: "CodeModeHost", maxBodyBytes: MAX_HTTP_BODY_BYTES,
      formatError: (error) => formatError(error, this.collectProxiedEnvSecrets()), onRpc: (cap, message, signal) => this.handleRpc(cap, message, signal),
    });
    this.reaperTimer = setInterval(() => { if (!this.server.disposed) { this.reapIdleProxiedClients(); this.pruneCompletedJobs(); } }, REAPER_INTERVAL_MS);
    this.reaperTimer.unref?.();
  }

  get workerPath() { return WORKER_PATH; }
  get nodeBinary() { return this.lastResolvedNodeBinary; }
  getProxiedMcpNames = () => (this.limits.enabled ? this.resolveMcpTargets().map((t) => t.name).filter((name) => name !== CODE_MODE_PLUGIN_TOOL_TARGET) : []);
  async refreshProxiedMcpNames(): Promise<string[]> {
    this.refreshActiveWarmWorkerPools();
    await this.getOpenCodeRegisteredTools().catch(() => []);
    return this.getProxiedMcpNames();
  }
  private clearSearchCaches(): void {
    this.searchCatalogCache.clear();
    this.searchServerIndexCache.clear();
  }
  private clearDerivedToolCaches(): void {
    this.proxiedTargetsCache = undefined;
    this.registeredMcpToolsCache.clear();
    this.clearSearchCaches();
    this.openCodeVirtualToolsCache = undefined;
    this.toolDefinitionCache = undefined;
    this.instructionBlockCache = undefined;
  }
  updateOptions = (rawOptions: CodeModeOptions | undefined) => {
    this.limits = normalizeCodeModeOptions(rawOptions);
    this.searchCatalogOptionsVersion += 1;
    this.clearDerivedToolCaches();
    this.clearOpenCodeListCaches();
    if (!this.limits.enabled) {
      for (const w of this.evictAllWarmWorkers()) void this.trackTermination(terminateProcessTree(w, 0));
    }
  };
  getOpenCodeToolNames = () => this.getOpenCodeVirtualTools().map((t) => t.name);
  getDiagnostics = () => ({
    connectedMcps: [...this.proxiedClients.keys()], activeExecutions: this.activeExecutions,
    activeCalls: [...this.activeCallsByExecution.values()].flatMap((calls) => [...calls.values()].map((call) => ({ ...call, input: { ...call.input } }))),
    recentExecutions: this.recentExecutions.map((record) => ({ ...record, toolCalls: record.toolCalls.map((call) => ({ ...call, input: { ...call.input } })) })),
  });
  private isWebsearchDisabledByHost = () => this.openCodeCtx?.isWebsearchDisabled?.() === true;
  private isWebsearchApiReady = () => !this.isWebsearchDisabledByHost() && typeof this.openCodeCtx?.websearch?.query === "function" && typeof this.openCodeCtx?.permission?.assert === "function";
  private isWebsearchEnabledNow = () => this.websearchEnabled && this.isWebsearchApiReady();
  private collectSecretsFromTargets = (targets: readonly CodeModeProxiedMcpTarget[]) => targets.flatMap((t) => (t.type === "stdio" ? collectEnvSecrets(t.env) : []));
  private resolveMcpTargets = (): readonly CodeModeProxiedMcpTarget[] => {
    const servers = this.getOpenCodeMcpServers();
    const cached = this.proxiedTargetsCache;
    if (cached && cached.limits === this.limits && cached.namespaces === this.lastRegisteredNamespaces) {
      const entriesUnchanged = servers.length === cached.serverEntries.length && servers.every((entry, index) => entry === cached.serverEntries[index]);
      if (entriesUnchanged || (servers.length === 0 && cached.serverEntries.length === 0)) return cached.targets;
    }
    const targets = resolveCodeModeMcpTargets(servers, this.limits, this.lastRegisteredNamespaces);
    this.proxiedTargetsCache = { serverEntries: [...servers], limits: this.limits, namespaces: this.lastRegisteredNamespaces, targets, secrets: this.collectSecretsFromTargets(targets) };
    return targets;
  };
  private collectProxiedEnvSecrets = (): readonly string[] => {
    this.resolveMcpTargets();
    return this.proxiedTargetsCache?.secrets ?? [];
  };
  private clearOpenCodeListCaches(): void {
    this.openCodeModelsListCache.clear();
    this.openCodeReferencesListCache.clear();
    this.openCodeSkillsListCache.clear();
    this.openCodeAgentsListCache.clear();
  }
  private async getCachedOpenCodeList<T>(cache: Map<string, { expiresAt: number; promise: Promise<T> }>, key: string, fetcher: () => Promise<T>): Promise<T> {
    const existing = cache.get(key);
    if (existing && existing.expiresAt > Date.now()) return existing.promise;
    const entry: { expiresAt: number; promise: Promise<T> } = { expiresAt: Date.now() + OPENCODE_MCP_TOOL_LIST_TTL_MS, promise: undefined as unknown as Promise<T> };
    entry.promise = (async () => fetcher())().catch((error: unknown) => {
      if (cache.get(key) === entry) cache.delete(key);
      throw error;
    });
    setBoundedMapEntry(cache, key, entry, MAX_OPENCODE_LIST_CACHE_ENTRIES);
    return entry.promise;
  }

  private reapIdleProxiedClients(): void {
    const now = Date.now();
    for (const [name, client] of this.proxiedClients) if (!client.busy && now - client.lastUsedAt >= MCP_IDLE_TIMEOUT_MS) { this.proxiedClients.delete(name); void client.close().catch(() => {}); }
  }

  refreshWebsearchState(directory = this.defaultCwd): Promise<boolean> {
    const seq = ++this.websearchRefreshSeq;
    const ws = this.openCodeCtx?.websearch, reset = () => { this.websearchEnabled = false; this.websearchProviders = []; return false; };
    if (!this.isWebsearchApiReady() || typeof ws?.providers !== "function") {
      this.websearchStateInitialized = true;
      return Promise.resolve(reset());
    }
    this.websearchStateInitialized = false;
    const refresh = (async () => {
      try {
        const raw = await ws.providers({ location: { directory } });
        if (seq !== this.websearchRefreshSeq) return this.isWebsearchEnabledNow();
        if (this.isWebsearchDisabledByHost()) { this.websearchStateInitialized = true; return reset(); }
        const providers: Array<{ readonly id: string; readonly name: string }> = [], seen = new Set<string>();
        for (const item of raw.data) { const id = nonEmptyStr((item as any)?.id); if (id && !seen.has(id)) { seen.add(id); providers.push({ id, name: nonEmptyStr((item as any)?.name) ?? id }); } }
        this.websearchProviders = providers; this.websearchEnabled = providers.length > 0;
        this.websearchStateInitialized = true;
        return this.websearchEnabled;
      } catch {
        if (seq !== this.websearchRefreshSeq) return this.isWebsearchEnabledNow();
        this.websearchStateInitialized = false;
        return reset();
      }
    })().finally(() => { if (this.websearchRefreshPromise === refresh) this.websearchRefreshPromise = undefined; });
    this.websearchRefreshPromise = refresh;
    return refresh;
  }

  private getVcsActions(): VcsAction[] {
    const vcs = this.openCodeCtx?.vcs;
    return [["get", vcs?.get], ["base", vcs?.base], ["status", vcs?.status], ["branches", vcs?.branch?.list], ["diff", vcs?.diff]]
      .filter(([, fn]) => typeof fn === "function").map(([action]) => action as VcsAction);
  }

  private getOpenCodeVirtualTools(): McpToolRecord[] {
    const ctx = this.openCodeCtx;
    const vcsActions = this.getVcsActions();
    const websearchEnabledNow = this.isWebsearchEnabledNow();
    const cacheKey = [
      this.searchCatalogOptionsVersion, this.openCodeToolListVersion, typeof ctx?.model?.list === "function", typeof ctx?.model?.default === "function",
      typeof ctx?.worktree?.list === "function" && nonEmptyStr(ctx.projectID) ? ctx.projectID : "", vcsActions.join(","), typeof ctx?.reference?.list === "function",
      typeof ctx?.skill?.list === "function", typeof ctx?.agent?.list === "function", websearchEnabledNow, websearchEnabledNow ? this.websearchProviders.map((p) => p.id).join(",") : "",
    ].join("|");
    const cachedVirtualTools = this.openCodeVirtualToolsCache;
    if (cachedVirtualTools && cachedVirtualTools.key === cacheKey) return cachedVirtualTools.tools;
    const tools: McpToolRecord[] = [], add = (name: string, description: string, inputSchema: Record<string, unknown>) => { tools.push({ name, description, inputSchema }); };
    if (typeof ctx?.model?.list === "function") add("models", "Search the models available to use. Use this to turn a model name the user mentions into an exact reference (providerID/modelID and optional #variant) for a tool that takes a model. Check your own provider first. Prefer the standard offering unless the user explicitly requests another tier. Use the listed pricing to compare costs when available; missing pricing does not mean free.", mcpObjectSchema({
      query: strProp("Text to search for in model names and IDs."), provider: strProp("Provider ID or name to filter by."),
      type: strProp('Which kind of model to list. Defaults to "chat".', { enum: ALLOWED_MODEL_TYPES }),
      all: boolProp("Include older and deprecated versions of each model family. Defaults to false."),
      limit: intProp(1, 100, "Maximum number of models to return. Defaults to 20."), offset: intProp(0, undefined, "Number of models to skip for paging. Defaults to 0."),
    }));
    if (typeof ctx?.model?.default === "function") add("model_default", "Return the workspace default model as { model: { id, providerID, modelID, name, family?, status, variants, cost } | null }. Use this to resolve the active default model before passing it to another tool.", mcpObjectSchema({}));
    if (typeof ctx?.worktree?.list === "function" && nonEmptyStr(ctx.projectID)) add("worktree_list", "List a repository's worktrees.", mcpObjectSchema({}));
    if (vcsActions.length > 0) add("vcs", 'Read-only OpenCode VCS inspection. Actions: "get" (provider and branch), "base" (base commit), "status" (working tree changes), "branches" (list with search/limit), "diff" (mode/base/context/untracked).', mcpObjectSchema({
      action: strProp("VCS action to run.", { enum: vcsActions }), search: strProp('Optional substring filter for branch names (action "branches").'),
      limit: intProp(1, 500, 'Maximum number of branches to return (action "branches"). Defaults to 100.'),
      mode: strProp('Diff mode for action "diff". Defaults to "working".', { enum: ["working", "branch", "committed"] }), base: strProp('Optional base ref for action "diff".'),
      context: intProp(0, 20, 'Optional number of context lines (0 to 20) for action "diff".'),
      untracked: strProp('How to include untracked files for action "diff": "files" or "folders".', { enum: ["files", "folders"] }),
    }, ["action"]));
    if (typeof ctx?.reference?.list === "function") add("references", "List workspace references as { references: [{ name, path, description?, source }] }.", mcpObjectSchema({ includeHidden: boolProp("Include hidden references. Defaults to false.") }));
    if (typeof ctx?.skill?.list === "function") add("skills", "List available OpenCode skills as metadata only ({ skills: [{ id, name, description? }] }).", mcpObjectSchema({}));
    if (typeof ctx?.agent?.list === "function") add("agents", "List available OpenCode agents as safe discovery metadata ({ agents: [{ id, name, mode, description?, model?: { providerID, id, variant? } }] }).", mcpObjectSchema({ includeHidden: boolProp("Include hidden agents. Defaults to false.") }));
    if (websearchEnabledNow) {
      const hint = this.websearchProviders.length > 0 ? ` Available providers: ${this.websearchProviders.map((p) => p.id).join(", ")}.` : "";
      add("websearch", `Search the web via OpenCode's configured websearch provider and return structured results ({ providerID, results: [{ url, title?, content?, published?, truncated? }] }). Use inside execute for multi-query or search-then-fetch scripts; use native search_web for quick single lookups.${hint}`, mcpObjectSchema({
        query: strProp("Web search query text."), providerID: strProp("Optional OpenCode websearch provider ID override."),
        limit: intProp(1, 20, "Maximum number of results to return. Defaults to 10."), maxContentChars: intProp(100, 20000, "Maximum characters per result content snippet. Defaults to 4000."),
      }, ["query"]));
    }
    this.openCodeVirtualToolsCache = { key: cacheKey, tools };
    return tools;
  }

  private catalogIdentityId = (identity: object): number => {
    const existing = this.searchCatalogIdentityIds.get(identity);
    if (existing !== undefined) return existing;
    const created = ++this.searchCatalogIdentitySeq;
    this.searchCatalogIdentityIds.set(identity, created);
    return created;
  };

  private catalogCacheKey(proxiedNames: readonly string[], openCodeNames: readonly string[]): string {
    return [proxiedNames.join("\0"), openCodeNames.join("\0"), this.searchCatalogOptionsVersion, this.openCodeToolListVersion, this.isWebsearchEnabledNow() ? this.websearchProviders.map((p) => p.id).join(",") : ""].join("|");
  }

  private getMemoizedInstructionBlock = (): string => {
    const proxiedNames = this.getProxiedMcpNames();
    const openCodeNames = this.getOpenCodeToolNames();
    const key = this.catalogCacheKey(proxiedNames, openCodeNames);
    const cached = this.instructionBlockCache;
    if (cached && cached.key === key) return cached.block;
    const block = buildCodeModeInstructionBlock(proxiedNames, openCodeNames);
    this.instructionBlockCache = { key, block };
    return block;
  };

  async buildMcpServer(sessionID: string, cwd: string): Promise<AcpHttpMcpServer | undefined> {
    if (!this.limits.enabled) return undefined;
    if (this.server.disposed) throw new Error("Code Mode server has been shut down");
    if (!WORKER_PATH_EXISTS) throw new Error(`opencode-agy-client Code Mode worker is missing: ${WORKER_PATH}`);
    const resolvedRoot = path.resolve(this.defaultCwd), resolvedCwd = path.resolve(cwd);
    if (!isPathInsideRoot(resolvedRoot, resolvedCwd)) {
      throw new Error(`Code Mode working directory is outside the workspace root: ${cwd}`);
    }
    const [canonicalRoot, canonicalCwd] = await Promise.all([canonicalizePathAsync(resolvedRoot), canonicalizePathAsync(resolvedCwd)]);
    if (!isPathInsideRoot(canonicalRoot, canonicalCwd)) {
      throw new Error(`Code Mode working directory is outside the workspace root: ${cwd}`);
    }
    this.lastResolvedNodeBinary ??= await resolveNodeBinaryAsync();
    if (!this.websearchStateInitialized) await (this.websearchRefreshPromise ?? this.refreshWebsearchState(resolvedCwd));
    const server = await this.server.issueSessionServer({ serverName: CODE_MODE_SERVER_NAME, sessionID, canReuse: (e) => normalizePathKey(e.cwd) === normalizePathKey(resolvedCwd), onBeforeRotate: async (existing) => { await this.revokeSession(existing.sessionID); }, create: (base) => ({ ...base, cwd: resolvedCwd }) });
    if (server && this.limits.enabled && !this.server.disposed) {
      const key = normalizePathKey(resolvedCwd);
      const pool = this.warmWorkers.get(key);
      if (pool && pool.slots.length > 0) this.refreshWarmWorkerPool(key, pool);
      else if (this.lastResolvedNodeBinary) {
        const nodeBinary = this.lastResolvedNodeBinary;
        queueMicrotask(() => this.scheduleWarmWorker(resolvedCwd, nodeBinary, 1));
      }
    }
    return server;
  }

  private rejectWaiters(reason: string, sessionID?: string): void {
    rejectWaiterCollection(this.executionWaiters, (w) => { const i = this.executionWaiters.indexOf(w); if (i !== -1) this.executionWaiters.splice(i, 1); }, reason, sessionID);
    rejectWaiterCollection(this.jobWaiters, (w) => this.jobWaiters.delete(w), reason, sessionID);
  }

  private pruneCompletedJobs(now = Date.now()): void {
    for (const [jobId, job] of this.completedJobs) if (now - job.finishedAt > CODE_MODE_COMPLETED_JOB_TTL_MS) this.completedJobs.delete(jobId);
    while (this.completedJobs.size > CODE_MODE_MAX_COMPLETED_JOBS) {
      const oldest = this.completedJobs.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.completedJobs.delete(oldest);
    }
  }

  async revokeSession(sessionID: string): Promise<void> {
    const revokedCap = this.server.capabilities.get(sessionID);
    const revokedWorkspaceKey = revokedCap ? normalizePathKey(path.resolve(revokedCap.cwd)) : undefined;
    const setupControllers = this.setupAbortControllers.get(sessionID);
    if (setupControllers) for (const controller of setupControllers) controller.abort();
    this.rejectWaiters("Code Mode session was revoked", sessionID);
    revokeSessionCapability(this.server, sessionID);
    const jobs = [...this.activeJobs.values()].filter((job) => job.sessionID === sessionID);
    for (const job of jobs) job.cancel();
    for (const [jobId, completed] of [...this.completedJobs]) if (completed.sessionID === sessionID) this.completedJobs.delete(jobId);
    const workers = this.activeWorkers.get(sessionID);
    const toTerminate: ChildProcess[] = [];
    if (workers) { this.activeWorkers.delete(sessionID); toTerminate.push(...workers); }
    const warmWorkers = revokedWorkspaceKey && !this.hasActiveCapabilityForWorkspace(revokedWorkspaceKey) ? this.evictWarmWorker(revokedWorkspaceKey) : [];
    for (const warmWorker of warmWorkers) void this.trackTermination(terminateProcessTree(warmWorker, 0));
    if (toTerminate.length > 0) await Promise.allSettled(toTerminate.map((w) => this.trackTermination(terminateProcessTree(w, 0))));
    if (jobs.length > 0) await Promise.allSettled([...this.pendingTerminations]);
  }

  private assertSessionCapabilityActive(cap: SessionCapability) { assertCapabilityActive(this.server, cap, () => new Error("Code Mode server has been shut down"), () => new Error("Code Mode session was revoked")); }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    clearInterval(this.reaperTimer); this.reaperTimer = undefined; this.rejectWaiters("Code Mode server has been shut down");
    for (const controllers of this.setupAbortControllers.values()) for (const controller of controllers) controller.abort();
    this.setupAbortControllers.clear();
    for (const job of [...this.activeJobs.values()]) job.cancel();
    this.completedJobs.clear(); this.jobWaiters.clear();
    const serverDispose = this.server.dispose(), allWorkers = [...this.activeWorkers.values()].flatMap((set) => [...set]), warmChildren = this.evictAllWarmWorkers(), clients = [...this.proxiedClients.values()];
    const pendingConnects: Promise<unknown>[] = [];
    for (const lock of this.proxiedConnectLocks.values()) { lock.stale = true; lock.controller.abort(); pendingConnects.push(lock.promise); }
    for (const lock of this.stdioAnnotationProbeLocks.values()) { lock.stale = true; lock.controller.abort(); pendingConnects.push(lock.promise); }
    this.activeWorkers.clear(); this.activeWorkspaceExecutions.clear(); this.activeJobs.clear(); this.proxiedClients.clear(); this.proxiedCatalogCache.clear(); this.stdioAnnotationCache.clear(); this.stdioAnnotationProbeLocks.clear(); this.clearSearchCaches(); this.activeCallsByExecution.clear(); this.invalidateOpenCodeToolListCache(); this.clearOpenCodeListCaches(); this.proxiedConnectLocks.clear();
    this.disposePromise = Promise.allSettled([...allWorkers.map((w) => terminateProcessTree(w, 0)), ...warmChildren.map((w) => terminateProcessTree(w, 0)), ...this.pendingTerminations, ...clients.map((c) => c.close()), ...pendingConnects, serverDispose]).then(() => undefined);
    return this.disposePromise;
  }

  private getNamespaceDescription(proxiedNames: readonly string[], openCodeNames?: readonly string[]): string {
    const oc = openCodeNames ?? this.getOpenCodeToolNames(), ocList = oc.map((t) => `tools.opencode.${t}`).join(", ");
    return (oc.length > 0 ? ` Read-only OpenCode namespace (${OPENCODE_NAMESPACE}): ${ocList} (discoverable via search({ namespace: "opencode" })).` : "") +
      (proxiedNames.length > 0 ? ` Proxied OpenCode MCP namespaces: ${proxiedNames.join(", ")}. Built-in tools are read-only; non-read-only OpenCode MCP tools require permission. Call await search({ query?, server?, namespace?, tool?, includeSchema?, offset?, limit? }) (compact params by default; pass tool or includeSchema: true for full JSON Schema), then await tools.<server>.<tool>(input) (use bracket notation for hyphens, e.g. tools["osm-mcp-server"]).` : "");
  }

  private buildToolDefinition = (proxiedNames: readonly string[]): CodeModeToolDefinitionRecord => {
    const openCodeNames = this.getOpenCodeToolNames();
    const cacheKey = this.catalogCacheKey(proxiedNames, openCodeNames);
    const cachedDefinition = this.toolDefinitionCache;
    if (cachedDefinition && cachedDefinition.key === cacheKey) return cachedDefinition.definition;
    const definition = {
    name: CODE_MODE_TOOL_NAME, title: "Code Mode", description:
      "Execute read-only JavaScript for batched exploration and lookup. Use `return` or a final expression for a compact JSON-serializable value. Send plain JavaScript without markdown code fences or JSON wrappers; erasable TypeScript syntax is accepted. `sessionID` is a read-only global. " +
      "No timers (setTimeout), eval, or Node globals; use tool wait_for/timeout options. " +
      "await tools.read({ path, offset?, limit?, lineNumbers? }) -> { path, content, totalLines, truncated, next? } for files or { path, entries, totalEntries, truncated, next? } for directories (lineNumbers: true prefixes each selected line with its 1-based line number); " +
      "await tools.glob({ pattern, path?, includeStats?, sortBy?: \"path\" | \"mtime\" | \"none\", limit? }) -> { files, truncated }; " +
      "await tools.grep({ pattern, path?, include?, limit?, caseSensitive?, literal?, multiline?, filesOnly?, contextLines?, maxMatchesPerFile? }) -> { matches | files, truncated, skippedFiles }; " +
      `await tools.webfetch({ url, timeoutMs?, format?: "markdown" | "text" | "raw" | "json", maxChars? }) -> { url, status, contentType, content | json, truncated }; ` +
      "read-only global fetch(url, init?) supports GET and HEAD (init: { method?, headers?, timeoutMs?, redirect?: \"follow\" | \"manual\" | \"error\", signal?: AbortSignal | null }) and returns { ok, status, statusText, url, redirected, headers, truncated, text(), json(), arrayBuffer() }. " +
      "Use await search({ query?, server?, namespace?, tool?, includeSchema?, offset?, limit? }) to discover built-in tools (namespace \"builtin\"), read-only OpenCode tools (namespace \"opencode\"), and proxied MCP tools." +
      `${this.getNamespaceDescription(proxiedNames, openCodeNames)} Relative file paths resolve from the workspace root, and external read/glob/grep paths follow OpenCode permissions (sensitive paths stay blocked); shell, edit, write, process, credential, and session administration access are unavailable. ` +
      "By default execute blocks up to 2 minutes (120000 ms) in the foreground; if still running, it continues in the background and later notifies via <background-result kind=\"codemode\">. " +
      "Pass timeout (positive integer milliseconds, clamped to 1000-170000) to change the foreground wait, or background: true to return a running job immediately. " +
      "Await background jobs with wait({ jobId?, timeoutMs? }) (claims the result without a duplicate notice) or stop them with cancel({ jobId }). Do not poll, sleep, or re-run a background job.",
    inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", ...mcpObjectSchema({
      code: { type: "string", description: "JavaScript async body. Example: const { files } = await tools.glob({ pattern: '**/*.ts', path: 'src' }); const first = files[0] ? await tools.read({ path: files[0], limit: 40 }) : null; return { count: files.length, first };" },
      timeout: intProp(1, CODE_MODE_MAX_FOREGROUND_TIMEOUT_MS, `Foreground wait in milliseconds before continuing in the background. Defaults to ${CODE_MODE_TIMEOUT_MS} (2 minutes); values are clamped to 1000-${CODE_MODE_MAX_FOREGROUND_TIMEOUT_MS}.`),
      background: boolProp("Start the script in the background and return a running job ID immediately. Defaults to false."),
    }, ["code"]) },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    };
    this.toolDefinitionCache = { key: cacheKey, definition };
    return definition;
  };

  private buildCancelToolDefinition = (): CodeModeToolDefinitionRecord => {
    if (this.cancelToolDefinitionCache) return this.cancelToolDefinitionCache.definition;
    const definition = {
    name: CODE_MODE_CANCEL_TOOL_NAME, title: "Cancel Code Mode Job",
    description: "Cancel an active background Code Mode job belonging to this session. Terminates the job and suppresses its background completion notice.",
    inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", ...mcpObjectSchema({ jobId: strProp("Background Code Mode job ID returned by execute, for example cm-1.") }, ["jobId"]) },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    };
    this.cancelToolDefinitionCache = { definition };
    return definition;
  };

  private buildWaitToolDefinition = (): CodeModeToolDefinitionRecord => {
    if (this.waitToolDefinitionCache) return this.waitToolDefinitionCache.definition;
    const definition = {
    name: CODE_MODE_WAIT_TOOL_NAME, title: "Wait for Code Mode Job",
    description: "Wait for a background Code Mode job belonging to this session to finish and return its result in-turn without a duplicate <background-result> notification. Omit jobId to wait for the next active background Code Mode job in this session.",
    inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", ...mcpObjectSchema({
      jobId: strProp("Optional background Code Mode job ID returned by execute, for example cm-1. Omit to wait for the next active background job in this session."),
      timeoutMs: intProp(1, CODE_MODE_MAX_WAIT_MS, "Maximum wait time in milliseconds (default 120000, max 270000)."),
    }) },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    };
    this.waitToolDefinitionCache = { definition };
    return definition;
  };

  private formatCompletedJobResult(completed: CompletedCodeModeJob, cachedSecrets?: readonly string[]) {
    if (completed.cancelled) return this.formatToolResult({ status: "cancelled", jobId: completed.jobId, message: "Code Mode background job was cancelled", ...(completed.notified ? { alreadyNotified: true } : {}) }, false, cachedSecrets);
    if (completed.ok) return this.formatToolResult({ status: "completed", jobId: completed.jobId, output: completed.value, ...(completed.notified ? { alreadyNotified: true } : {}) }, false, cachedSecrets);
    return this.formatToolResult({ status: "failed", jobId: completed.jobId, ...this.buildExecutionErrorPayload(completed.error, cachedSecrets), ...(completed.notified ? { alreadyNotified: true } : {}) }, true, cachedSecrets);
  }

  private waitForBackgroundJob(cap: SessionCapability, targetJobId: string | undefined, timeoutMs: number, abortSignal: AbortSignal): Promise<CompletedCodeModeJob | undefined> {
    if (abortSignal.aborted) return Promise.reject(new Error("Code Mode wait was cancelled"));
    return new Promise<CompletedCodeModeJob | undefined>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort = () => {};
      const cleanup = () => {
        if (timer) { clearTimeout(timer); timer = undefined; }
        abortSignal.removeEventListener("abort", onAbort);
      };
      const waiter: JobWaiter = {
        sessionID: cap.sessionID,
        ...(targetJobId !== undefined ? { jobId: targetJobId } : {}),
        finish: (completed) => { cleanup(); resolve(completed); },
        reject: (err) => { cleanup(); reject(err); },
        cleanup,
      };
      this.jobWaiters.add(waiter);
      timer = setTimeout(() => { this.jobWaiters.delete(waiter); cleanup(); resolve(undefined); }, timeoutMs);
      timer.unref?.();
      onAbort = () => { this.jobWaiters.delete(waiter); cleanup(); reject(new Error("Code Mode wait was cancelled")); };
      if (abortSignal.aborted) onAbort();
      else abortSignal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private formatToolResult(payload: unknown, isError = false, cachedSecrets?: readonly string[]) {
    const compact = JSON.stringify(payload);
    let text = compact;
    if (compact.length * 3 > CODE_MODE_PRETTY_THRESHOLD_BYTES) {
      const compactBytes = compact.length > CODE_MODE_MAX_OUTPUT_BYTES ? compact.length : Buffer.byteLength(compact, "utf8");
      if (compactBytes > CODE_MODE_MAX_OUTPUT_BYTES) {
        return mcpTextResult(JSON.stringify({ error: `Code Mode result exceeds the ${CODE_MODE_MAX_OUTPUT_BYTES}-byte output limit` }), true);
      }
      if (compactBytes > CODE_MODE_PRETTY_THRESHOLD_BYTES && payload !== null && typeof payload === "object") {
        const pretty = JSON.stringify(payload, null, 2);
        if (pretty.length <= CODE_MODE_MAX_OUTPUT_BYTES && (pretty.length * 3 <= CODE_MODE_MAX_OUTPUT_BYTES || Buffer.byteLength(pretty, "utf8") <= CODE_MODE_MAX_OUTPUT_BYTES)) {
          text = pretty;
        }
      }
    }
    return mcpTextResult(scrubSecrets(text, cachedSecrets ?? this.collectProxiedEnvSecrets()), isError);
  }

  private trackTermination(p: Promise<unknown>): Promise<void> {
    const wrapped = p.catch(() => {}).then(() => undefined);
    this.pendingTerminations.add(wrapped); void wrapped.finally(() => this.pendingTerminations.delete(wrapped));
    return wrapped;
  }

  async reconcileProxiedClients(): Promise<void> {
    this.invalidateOpenCodeToolListCache();
    const desired = new Map<string, string>();
    for (const t of this.resolveMcpTargets()) if (t.type === "stdio") desired.set(t.name, proxiedTargetSignature(t));
    const desiredSignatures = new Set(desired.values());
    const closing: Promise<void>[] = [];
    for (const [name, cached] of [...this.proxiedCatalogCache]) if (!desired.has(name) || cached.signature !== desired.get(name)) this.proxiedCatalogCache.delete(name);
    this.clearStdioAnnotationCache((sig) => !desiredSignatures.has(sig));
    for (const [name, client] of this.proxiedClients) {
      const sig = proxiedTargetSignature(client.target);
      if (!desired.has(name) || sig !== desired.get(name)) { this.proxiedClients.delete(name); this.proxiedCatalogCache.delete(name); closing.push(this.trackTermination(client.close())); }
    }
    for (const [name, lock] of this.proxiedConnectLocks) if (!desired.has(name) || lock.signature !== desired.get(name)) { lock.stale = true; lock.controller.abort(); this.proxiedConnectLocks.delete(name); this.proxiedCatalogCache.delete(name); }
    if (closing.length > 0) await Promise.allSettled(closing);
  }

  invalidateProxiedToolList(serverName?: string): void {
    this.invalidateOpenCodeToolListCache();
    this.searchCatalogOptionsVersion += 1;
    const trimmed = nonEmptyStr(serverName), targetSigs = new Set<string>();
    if (trimmed) {
      for (const t of this.resolveMcpTargets()) if (t.name === trimmed && t.type === "stdio") targetSigs.add(proxiedTargetSignature(t));
      const existing = this.proxiedClients.get(trimmed), inflight = this.proxiedConnectLocks.get(trimmed);
      if (existing?.target) targetSigs.add(proxiedTargetSignature(existing.target));
      if (inflight) { targetSigs.add(inflight.signature); inflight.stale = true; }
    }
    this.clearStdioAnnotationCache((sig) => !trimmed || targetSigs.has(sig));
    if (trimmed) {
      this.proxiedCatalogCache.delete(trimmed);
      this.proxiedClients.get(trimmed)?.invalidateTools();
      return;
    }
    for (const lock of this.proxiedConnectLocks.values()) lock.stale = true;
    this.proxiedCatalogCache.clear();
    for (const c of this.proxiedClients.values()) c.invalidateTools();
  }

  private invalidateOpenCodeToolListCache(): void {
    this.openCodeToolListCache = undefined;
    this.openCodeToolListInFlight = undefined;
    this.openCodeToolListVersion += 1;
    this.openCodeToolListSignature = undefined;
    this.clearDerivedToolCaches();
  }

  private getOpenCodeRegisteredTools(): Promise<readonly RegisteredOpenCodeTool[]> {
    const toolDomain = this.openCodeCtx?.tool;
    if (typeof toolDomain?.list !== "function") return Promise.resolve([]);
    const cached = this.openCodeToolListCache;
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.tools);
    const version = this.openCodeToolListVersion;
    const inflight = this.openCodeToolListInFlight;
    if (inflight && inflight.version === version) return cached ? Promise.resolve(cached.tools) : inflight.promise;
    const previousTools = cached?.tools;
    const promise = Promise.resolve().then(() => toolDomain.list())
      .then((raw) => {
        const tools = raw as readonly RegisteredOpenCodeTool[];
        if (this.openCodeToolListVersion === version) {
          const signature = registeredToolListSignature(tools);
          const unchanged = signature !== undefined && signature === this.openCodeToolListSignature && previousTools !== undefined;
          if (unchanged) {
            this.openCodeToolListCache = { expiresAt: Date.now() + OPENCODE_MCP_TOOL_LIST_TTL_MS, tools: previousTools };
            return previousTools;
          }
          this.openCodeToolListVersion += 1;
          this.openCodeToolListSignature = signature;
          this.openCodeToolListCache = { expiresAt: Date.now() + OPENCODE_MCP_TOOL_LIST_TTL_MS, tools };
          this.lastRegisteredNamespaces = extractRegisteredNamespaces(tools);
          this.clearDerivedToolCaches();
          this.clearOpenCodeListCaches();
        }
        return tools;
      })
      .finally(() => {
        if (this.openCodeToolListInFlight?.promise === promise) this.openCodeToolListInFlight = undefined;
      });
    this.openCodeToolListInFlight = { version, promise };
    if (cached) {
      void promise.catch(() => {});
      return Promise.resolve(cached.tools);
    }
    return promise;
  }

  private clearStdioAnnotationCache(predicate: (sig: string) => boolean): void {
    for (const sig of [...this.stdioAnnotationCache.keys()]) if (predicate(sig)) this.stdioAnnotationCache.delete(sig);
    for (const [sig, lock] of [...this.stdioAnnotationProbeLocks]) if (predicate(sig)) { lock.stale = true; lock.controller.abort(); this.stdioAnnotationProbeLocks.delete(sig); }
  }

  private getCachedStdioAnnotations(target: CodeModeProxiedMcpTarget): ReadonlyMap<string, McpToolAnnotations> | undefined {
    if (target.type !== "stdio") return undefined;
    const cached = this.stdioAnnotationCache.get(proxiedTargetSignature(target));
    if (!cached || cached.expiresAt <= Date.now()) return undefined;
    return cached.annotations;
  }

  private async ensureStdioToolAnnotations(target: CodeModeStdioMcpTarget, deadlineMs: number): Promise<boolean> {
    if (this.server.disposed) return false;
    const sig = proxiedTargetSignature(target);
    const cached = this.stdioAnnotationCache.get(sig);
    if (cached && cached.expiresAt > Date.now()) return false;
    if (cached) this.stdioAnnotationCache.delete(sig);
    const existing = this.stdioAnnotationProbeLocks.get(sig);
    if (existing && !existing.stale) return existing.promise;
    const controller = new AbortController();
    const lock: { readonly signature: string; readonly controller: AbortController; promise: Promise<boolean>; stale: boolean } = {
      signature: sig, controller, promise: Promise.resolve(false), stale: false,
    };
    const remainingMs = Math.max(1_000, deadlineMs - Date.now());
    const catalogLimit = parseClampedTimeoutMs(target.catalogTimeoutMs);
    const startupLimit = parseClampedTimeoutMs(target.startupTimeoutMs);
    const probeTimeoutMs = Math.min(remainingMs, catalogLimit ?? startupLimit ?? 30_000);
    const probeTarget: CodeModeStdioMcpTarget = { ...target, startupTimeoutMs: probeTimeoutMs, catalogTimeoutMs: probeTimeoutMs };
    const promise = (async () => {
      let client: StdioMcpProxyClient | undefined;
      try {
        client = await StdioMcpProxyClient.connect(probeTarget, MAX_HTTP_BODY_BYTES, () => {}, this.defaultCwd, controller.signal, this.lastResolvedNodeBinary);
        if (lock.stale || this.server.disposed) return false;
        setBoundedMapEntry(this.stdioAnnotationCache, sig, { annotations: new Map(client.allAnnotations), expiresAt: Date.now() + STDIO_ANNOTATION_SUCCESS_TTL_MS }, MAX_HOST_MCP_CACHE_ENTRIES);
        this.registeredMcpToolsCache.delete(target.name);
        this.clearSearchCaches();
        return true;
      } catch {
        if (!lock.stale && !this.server.disposed) {
          setBoundedMapEntry(this.stdioAnnotationCache, sig, { expiresAt: Date.now() + STDIO_ANNOTATION_PROBE_FAILURE_TTL_MS }, MAX_HOST_MCP_CACHE_ENTRIES);
        }
        return false;
      } finally {
        if (client) await client.close().catch(() => {});
        if (this.stdioAnnotationProbeLocks.get(sig) === lock) this.stdioAnnotationProbeLocks.delete(sig);
      }
    })();
    lock.promise = promise;
    this.stdioAnnotationProbeLocks.set(sig, lock);
    return promise;
  }

  private findOpenCodeMcpTools(target: CodeModeProxiedMcpTarget, registeredTools: readonly RegisteredOpenCodeTool[], secrets?: readonly string[]): OpenCodeMcpToolMatch {
    const namespace = target.type === "registered" ? target.name : normalizeMcpNamespace(target.name), resolvedSecrets = secrets ?? this.collectProxiedEnvSecrets();
    const cachedAnnotations = this.getCachedStdioAnnotations(target);
    const matchSubNamespaces = target.type === "registered";
    const isPluginToolTarget = target.name === CODE_MODE_PLUGIN_TOOL_TARGET;
    const rawMatched = registeredTools.filter((tool) => {
      const toolNs = typeof tool?.options?.namespace === "string" ? tool.options.namespace.trim() : "";
      if (isPluginToolTarget) {
        if (toolNs) return false;
        const codemodeOpt = tool?.options?.codemode;
        return codemodeOpt === true || isPlainObject(codemodeOpt);
      }
      if (!toolNs) return false;
      return toolNs === namespace || (matchSubNamespaces && toolNs.startsWith(`${namespace}.`));
    });
    const seen = new Set<string>(), readOnlyNames = new Set<string>(), unannotatedNonReadOnlyNames = new Set<string>(), tools: McpToolRecord[] = [], handlers = new Map<string, RegisteredOpenCodeTool>();
    for (const tool of rawMatched) {
      const cmOpts = isPlainObject(tool.options?.codemode) ? tool.options.codemode : undefined;
      const cmRecord = cmOpts as Record<string, unknown> | undefined;
      const titleRaw = typeof cmRecord?.title === "string" ? cmRecord.title : typeof (tool as any).title === "string" ? (tool as any).title : undefined;
      const toolAnnotations = sanitizeMcpAnnotations(cmRecord?.annotations ?? (tool as any).annotations ?? (tool.options as any)?.annotations);
      if (tool.options?.codemode === false) continue;
      const rawToolName = typeof tool.name === "string" ? tool.name : "";
      if (/[\x00-\x1f\x7f]/.test(rawToolName)) continue;
      const baseName = rawToolName.trim();
      if (!baseName || !isSafeMcpIdentifier(baseName)) continue;
      if (isPluginToolTarget && isBlockedBarePluginToolName(baseName)) continue;
      const annotations = toolAnnotations ?? cachedAnnotations?.get(baseName);
      const readOnly = isReadOnlyMcpTool({ name: tool.name, annotations });
      const toolNs = typeof tool.options?.namespace === "string" ? tool.options.namespace.trim() : "";
      let name = baseName;
      if (matchSubNamespaces && toolNs.startsWith(`${namespace}.`)) {
        const subPrefix = toolNs.slice(namespace.length + 1);
        const prefixSegments = subPrefix.split(".");
        if (!subPrefix || !prefixSegments.every((seg) => Boolean(seg) && isSafeMcpIdentifier(seg))) continue;
        name = `${subPrefix}.${baseName}`;
      }
      if (!isSafeMcpIdentifier(name) || seen.has(name)) continue;
      seen.add(name); handlers.set(name, tool);
      if (readOnly) readOnlyNames.add(name);
      else if (toolAnnotations === undefined && !isReadOnlyMcpTool({ name: tool.name, annotations: undefined })) unannotatedNonReadOnlyNames.add(name);
      const rawInput = cmOpts && isPlainObject(cmOpts.input) ? cmOpts.input : tool.input;
      const description = cmOpts && typeof cmOpts.description === "string" ? cmOpts.description : tool.description;
      tools.push(buildProxiedToolRecord(name, description, rawInput, titleRaw, annotations, resolvedSecrets));
    }
    tools.sort((a, b) => a.name.localeCompare(b.name));
    return { hasRegisteredTools: isPluginToolTarget ? tools.length > 0 : rawMatched.length > 0, tools, handlers, readOnlyNames, unannotatedNonReadOnlyNames };
  }

  private async getRegisteredMcpToolsForTarget(target: CodeModeProxiedMcpTarget, secrets?: readonly string[]): Promise<OpenCodeMcpToolMatch | undefined> {
    if (typeof this.openCodeCtx?.tool?.list !== "function") return undefined;
    const registeredTools = await this.getOpenCodeRegisteredTools();
    const version = this.openCodeToolListVersion;
    const isCurrentCache = this.openCodeToolListCache?.tools === registeredTools;
    if (isCurrentCache) {
      const cached = this.registeredMcpToolsCache.get(target.name);
      if (cached && cached.version === version) return cached.match;
    }
    const match = this.findOpenCodeMcpTools(target, registeredTools, secrets);
    if (isCurrentCache && this.openCodeToolListVersion === version) {
      setBoundedMapEntry(this.registeredMcpToolsCache, target.name, { version, match }, MAX_HOST_MCP_CACHE_ENTRIES);
    }
    return match;
  }

  private cacheProxiedCatalog(target: CodeModeStdioMcpTarget, tools: readonly McpToolRecord[]): void {
    setBoundedMapEntry(this.proxiedCatalogCache, target.name, { signature: proxiedTargetSignature(target), tools }, MAX_HOST_MCP_CACHE_ENTRIES);
  }

  private isCurrentStdioTarget(target: CodeModeStdioMcpTarget, sig: string): boolean {
    for (const t of this.resolveMcpTargets()) if (t.type === "stdio" && t.name === target.name && proxiedTargetSignature(t) === sig) return true;
    return false;
  }

  private async getOrConnectProxiedClient(target: CodeModeStdioMcpTarget): Promise<StdioMcpProxyClient> {
    if (this.server.disposed) throw new Error("CodeModeHost disposed");
    const sig = proxiedTargetSignature(target), staleError = () => new Error(`MCP server "${target.name}" was reconfigured or removed`);
    if (!this.isCurrentStdioTarget(target, sig)) throw staleError();
    for (;;) {
      const existing = this.proxiedClients.get(target.name);
      if (!existing) break;
      if (proxiedTargetSignature(existing.target) === sig) { existing.lastUsedAt = Date.now(); return existing; }
      this.proxiedClients.delete(target.name); await this.trackTermination(existing.close());
      if (this.server.disposed) throw new Error("CodeModeHost disposed");
      if (!this.isCurrentStdioTarget(target, sig)) throw staleError();
    }
    const inflight = this.proxiedConnectLocks.get(target.name);
    if (inflight) {
      if (!inflight.stale && inflight.signature === sig) return inflight.promise;
      inflight.stale = true; inflight.controller.abort(); this.proxiedConnectLocks.delete(target.name);
    }
    const lock: { promise: Promise<StdioMcpProxyClient>; readonly signature: string; readonly controller: AbortController; stale: boolean } = { promise: undefined as any, signature: sig, controller: new AbortController(), stale: false };
    const connectPromise = (async () => {
      if (!this.isCurrentStdioTarget(target, sig)) throw staleError();
      const client = await StdioMcpProxyClient.connect(target, Math.max(CODE_MODE_MAX_FILE_BYTES * 2, 4 * 1024 * 1024), (exited) => { if (this.proxiedClients.get(target.name) === exited) this.proxiedClients.delete(target.name); }, this.defaultCwd, lock.controller.signal, this.lastResolvedNodeBinary);
      if (this.server.disposed) { await client.close(); throw new Error("CodeModeHost disposed"); }
      if (lock.stale || !this.isCurrentStdioTarget(target, sig)) { await client.close(); throw staleError(); }
      const superseded = this.proxiedClients.get(target.name);
      if (superseded) {
        await this.trackTermination(superseded.close());
        if (this.server.disposed) { await client.close(); throw new Error("CodeModeHost disposed"); }
        if (lock.stale || !this.isCurrentStdioTarget(target, sig)) { await client.close(); throw staleError(); }
      }
      this.proxiedClients.set(target.name, client); this.cacheProxiedCatalog(target, client.tools); return client;
    })().finally(() => { if (this.proxiedConnectLocks.get(target.name) === lock) this.proxiedConnectLocks.delete(target.name); });
    lock.promise = connectPromise; this.proxiedConnectLocks.set(target.name, lock);
    return connectPromise;
  }

  private sanitizePublicModelCost(rawCost: unknown): Array<Record<string, unknown>> {
    if (!Array.isArray(rawCost)) return [];
    const tiers: Array<Record<string, unknown>> = [];
    for (const rec of rawCost) {
      if (!isPlainObject(rec) || !isFiniteNum(rec.input) || !isFiniteNum(rec.output)) continue;
      tiers.push({ input: rec.input, output: rec.output,
        ...(isPlainObject(rec.tier) && rec.tier.type === "context" && isFiniteNum(rec.tier.size) ? { tier: { type: "context", size: Math.trunc(rec.tier.size) } } : {}),
        ...(isPlainObject(rec.cache) ? { cache: { read: isFiniteNum(rec.cache.read) ? rec.cache.read : 0, write: isFiniteNum(rec.cache.write) ? rec.cache.write : 0 } } : {}) });
    }
    return tiers;
  }

  private async executeOpenCodeModels(cwd: string, rawArgs: unknown): Promise<Record<string, unknown>> {
    const modelApi = this.openCodeCtx?.model;
    if (typeof modelApi?.list !== "function") throw new Error("tools.opencode.models is unavailable in this OpenCode host");
    const args = assertObjectWithKeys(rawArgs, "models", ["query", "provider", "type", "all", "limit", "offset"]);
    const optStr = (k: string) => { if (args[k] !== undefined && typeof args[k] !== "string") throw new TypeError(`${k} must be a string`); return typeof args[k] === "string" ? args[k].trim().toLowerCase() : ""; };
    const query = optStr("query"), providerFilter = optStr("provider");
    if (args.type !== undefined && (typeof args.type !== "string" || !(ALLOWED_MODEL_TYPES as readonly string[]).includes(args.type))) throw new TypeError(`type must be one of ${ALLOWED_MODEL_TYPES.map((t) => `"${t}"`).join(", ")}`);
    if (args.all !== undefined && typeof args.all !== "boolean") throw new TypeError("all must be a boolean");
    const modelType = (args.type as string | undefined) ?? "chat", includeAll = args.all === true, limit = optIntArg(args.limit, "limit", 20, 1, 100, true);
    if (args.offset !== undefined && (typeof args.offset !== "number" || !Number.isInteger(args.offset) || args.offset < 0)) throw new TypeError("offset must be a non-negative integer");
    const offset = (args.offset as number | undefined) ?? 0;
    const providerApi = this.openCodeCtx?.provider;
    const { modelsData, providersData } = await this.getCachedOpenCodeList(this.openCodeModelsListCache, `${cwd}\0${modelType}`, async () => {
      const [modelsRes, providersRes] = await Promise.all([
        modelApi.list({ location: { directory: cwd }, types: [modelType] }),
        typeof providerApi?.list === "function" ? Promise.resolve(providerApi.list({ location: { directory: cwd } })).catch(() => undefined) : undefined,
      ]);
      return { modelsData: modelsRes.data, providersData: providersRes?.data };
    });
    const providerNames = new Map<string, string>();
    for (const p of (providersData ?? []) as any[]) { const id = nonEmptyStr(p?.id); if (id) providerNames.set(id, nonEmptyStr(p?.name) ?? id); }
    type Item = { providerID: string; providerName: string; family?: string; id: string; modelID: string; name: string; released: number; variants: string[]; cost: Array<Record<string, unknown>>; status: "alpha" | "beta" | "deprecated" | "active" };
    const queryTokens = query ? query.split(/\s+/).filter(Boolean) : [], normalized: Item[] = [];
    for (const e of modelsData as any[]) {
      if (!e || typeof e !== "object" || e.enabled === false || (typeof e.type === "string" ? e.type : "chat") !== modelType) continue;
      const providerID = nonEmptyStr(e.providerID), modelID = nonEmptyStr(e.id) ?? nonEmptyStr(e.modelID);
      if (!providerID || !modelID) continue;
      const status: Item["status"] = MODEL_STATUSES.includes(e.status) ? e.status : "active";
      if (!includeAll && queryTokens.length === 0 && status === "deprecated") continue;
      const providerName = providerNames.get(providerID) ?? providerID, fullId = `${providerID}/${modelID}`, name = nonEmptyStr(e.name) ?? modelID;
      if (providerFilter && !providerID.toLowerCase().includes(providerFilter) && !providerName.toLowerCase().includes(providerFilter)) continue;
      if (queryTokens.length > 0 && !queryTokens.every((t) => `${fullId} ${name} ${providerID} ${providerName}`.toLowerCase().includes(t))) continue;
      normalized.push({ providerID, providerName, ...(nonEmptyStr(e.family) ? { family: nonEmptyStr(e.family) } : {}), id: fullId, modelID, name, released: isFiniteNum(e.time?.released) ? e.time.released : 0,
        variants: Array.isArray(e.variants) ? e.variants.map((v: any) => (typeof v === "string" ? v.trim() : nonEmptyStr(v?.id) ?? "")).filter(Boolean) : [], cost: this.sanitizePublicModelCost(e.cost), status });
    }
    let candidates = normalized;
    if (!includeAll && queryTokens.length === 0) {
      const newest = new Map<string, number>();
      for (const item of normalized) {
        if (!item.family) continue;
        const k = `${item.providerID}\0${item.family}`;
        newest.set(k, Math.max(newest.get(k) ?? item.released, item.released));
      }
      candidates = normalized.filter((item) => !item.family || item.released === newest.get(`${item.providerID}\0${item.family}`));
    }
    const groupProviders = <T>(items: Item[], mapModel: (m: Item) => T) => {
      const grouped = new Map<string, { id: string; name: string; models: T[] }>();
      for (const item of items) { const g = grouped.get(item.providerID) ?? { id: item.providerID, name: item.providerName, models: [] }; grouped.set(item.providerID, g); g.models.push(mapModel(item)); }
      return [...grouped.values()];
    };
    const flat = groupProviders(candidates, (m) => m)
      .sort((a, b) => (a.id.toLowerCase() === ACP_PROVIDER_ID ? 0 : 1) - (b.id.toLowerCase() === ACP_PROVIDER_ID ? 0 : 1) || a.id.localeCompare(b.id))
      .flatMap((g) => g.models.sort((a, b) => b.released - a.released || a.name.localeCompare(b.name)));
    const page = flat.slice(offset, offset + limit);
    return { total: flat.length, next: offset + page.length < flat.length ? offset + page.length : null,
      providers: groupProviders(page, ({ id, modelID, name, released, variants, cost, status }) => ({ id, modelID, name, released, variants, cost, status })) };
  }

  private async executeOpenCodeWorktreeList(rawArgs: unknown): Promise<Record<string, unknown>> {
    const projectID = nonEmptyStr(this.openCodeCtx?.projectID), worktree = this.openCodeCtx?.worktree;
    if (typeof worktree?.list !== "function" || !projectID) throw new Error("tools.opencode.worktree_list is unavailable in this OpenCode host");
    assertObjectWithKeys(rawArgs, "worktree_list", []);
    if (typeof worktree.refresh === "function") await Promise.resolve(worktree.refresh({ projectID })).catch(() => {});
    return { worktrees: normalizeRecordedWorktrees(await worktree.list({ projectID })) };
  }

  private async executeOpenCodeModelDefault(cwd: string, rawArgs: unknown): Promise<Record<string, unknown>> {
    if (typeof this.openCodeCtx?.model?.default !== "function") throw new Error("tools.opencode.model_default is unavailable in this OpenCode host");
    assertObjectWithKeys(rawArgs, "model_default", []);
    const raw = unwrapOpenCodeApiData(await this.openCodeCtx.model.default({ location: { directory: cwd } }));
    if (!isPlainObject(raw)) return { model: null };
    const providerID = nonEmptyStr(raw.providerID), modelID = nonEmptyStr(raw.modelID) ?? nonEmptyStr(raw.id);
    if (!providerID || !modelID) return { model: null };
    const family = nonEmptyStr(raw.family), status = typeof raw.status === "string" && MODEL_STATUSES.includes(raw.status) ? raw.status : "active";
    const variants = Array.isArray(raw.variants) ? raw.variants.map((variant: any) => (typeof variant === "string" ? variant.trim() : nonEmptyStr(variant?.id) ?? "")).filter(Boolean) : [];
    return { model: { id: `${providerID}/${modelID}`, providerID, modelID, name: nonEmptyStr(raw.name) ?? modelID, ...(family ? { family } : {}), status, variants, cost: this.sanitizePublicModelCost(raw.cost) } };
  }

  private async executeOpenCodeVcs(cwd: string, rawArgs: unknown): Promise<Record<string, unknown>> {
    if (!isPlainObject(rawArgs)) throw new TypeError("vcs input must be an object");
    const action = rawArgs.action, available = this.getVcsActions(), vcs = this.openCodeCtx?.vcs;
    if (typeof action !== "string" || !available.includes(action as VcsAction)) throw new TypeError(available.length > 0 ? `action must be one of ${available.map((a) => `"${a}"`).join(", ")}` : "tools.opencode.vcs is unavailable in this OpenCode host");
    if (!vcs) throw new Error("tools.opencode.vcs is unavailable in this OpenCode host");
    const allowed = action === "branches" ? ["action", "search", "limit"] : action === "diff" ? ["action", "mode", "base", "context", "untracked"] : ["action"];
    const args = assertObjectWithKeys(rawArgs, "vcs", allowed), secrets = this.collectProxiedEnvSecrets(), text = (value: unknown) => scrubSecrets(typeof value === "string" ? value : "", secrets);
    const unavailable = (): never => { throw new Error(`tools.opencode.vcs action "${action}" is unavailable in this OpenCode host`); };
    if (action === "get") {
      if (typeof vcs.get !== "function") unavailable();
      const data = unwrapOpenCodeApiData(await vcs.get({ location: { directory: cwd } })), info = isPlainObject(data) ? data : {};
      const provider = nonEmptyStr(info.provider), branch = isPlainObject(info.branch) ? info.branch : {};
      const current = nonEmptyStr(branch.current), defaultBranch = nonEmptyStr(branch.default);
      return { ...(provider ? { provider: scrubSecrets(provider, secrets) } : {}), branch: { ...(current ? { current: scrubSecrets(current, secrets) } : {}), ...(defaultBranch ? { default: scrubSecrets(defaultBranch, secrets) } : {}) } };
    }
    if (action === "base") {
      if (typeof vcs.base !== "function") unavailable();
      const data = unwrapOpenCodeApiData(await vcs.base({ location: { directory: cwd } }));
      return isPlainObject(data) ? { base: { name: text(data.name), ref: text(data.ref), source: text(data.source) } } : { base: null };
    }
    if (action === "status") {
      if (typeof vcs.status !== "function") unavailable();
      const data = unwrapOpenCodeApiData(await vcs.status({ location: { directory: cwd } })), files: Array<Record<string, unknown>> = [];
      for (const item of Array.isArray(data) ? data : []) if (isPlainObject(item)) files.push({ file: text(item.file), additions: isFiniteNum(item.additions) ? item.additions : 0, deletions: isFiniteNum(item.deletions) ? item.deletions : 0, status: text(item.status) });
      return { files };
    }
    if (action === "branches") {
      const branchApi = vcs.branch;
      if (!branchApi || typeof branchApi.list !== "function") unavailable();
      if (args.search !== undefined && typeof args.search !== "string") throw new TypeError("search must be a string");
      const search = typeof args.search === "string" ? args.search.trim() : "", limit = optIntArg(args.limit, "limit", 100, 1, 500, true);
      const data = unwrapOpenCodeApiData(await branchApi.list({ location: { directory: cwd }, ...(search ? { search } : {}), limit }));
      return { branches: (Array.isArray(data) ? data : []).filter((branch): branch is string => typeof branch === "string").map((branch) => scrubSecrets(branch, secrets)).slice(0, limit) };
    }
    if (action === "diff") {
      if (typeof vcs.diff !== "function") unavailable();
      const mode = args.mode === undefined ? "working" : args.mode;
      if (mode !== "working" && mode !== "branch" && mode !== "committed") throw new TypeError('mode must be one of "working", "branch", or "committed"');
      if (args.base !== undefined && typeof args.base !== "string") throw new TypeError("base must be a string");
      const base = typeof args.base === "string" ? args.base.trim() : "", rawContext = args.context;
      if (rawContext !== undefined && (typeof rawContext !== "number" || !Number.isInteger(rawContext) || rawContext < 0 || rawContext > 20)) throw new TypeError("context must be an integer between 0 and 20");
      if (args.untracked !== undefined && args.untracked !== "files" && args.untracked !== "folders") throw new TypeError('untracked must be "files" or "folders"');
      const context = rawContext !== undefined ? optIntArg(rawContext, "context", 0, 0, 20, true) : undefined, untracked = args.untracked as "files" | "folders" | undefined;
      const data = unwrapOpenCodeApiData(await vcs.diff({ location: { directory: cwd }, mode, ...(base ? { base } : {}), ...(context !== undefined ? { context } : {}), ...(untracked ? { untracked } : {}) }));
      return { mode, diffs: scrubDeepValue(Array.isArray(data) ? data : [], secrets) };
    }
  }

  private async executeOpenCodeReferences(cwd: string, rawArgs: unknown): Promise<Record<string, unknown>> {
    const referenceApi = this.openCodeCtx?.reference;
    if (typeof referenceApi?.list !== "function") throw new Error("tools.opencode.references is unavailable in this OpenCode host");
    const args = assertObjectWithKeys(rawArgs, "references", ["includeHidden"]);
    if (args.includeHidden !== undefined && typeof args.includeHidden !== "boolean") throw new TypeError("includeHidden must be a boolean");
    const includeHidden = args.includeHidden === true, secrets = this.collectProxiedEnvSecrets();
    const data = await this.getCachedOpenCodeList(this.openCodeReferencesListCache, `${cwd}\0${includeHidden}`, async () => unwrapOpenCodeApiData(await referenceApi.list!({ location: { directory: cwd } })));
    const references: Array<Record<string, unknown>> = [];
    for (const item of Array.isArray(data) ? data : []) {
      if (!isPlainObject(item) || (item.hidden === true && !includeHidden)) continue;
      const description = nonEmptyStr(item.description), source = item.source !== undefined ? scrubDeepValue(item.source, secrets) : undefined;
      references.push({ name: scrubSecrets(typeof item.name === "string" ? item.name : "", secrets), path: scrubSecrets(typeof item.path === "string" ? item.path : "", secrets),
        ...(description ? { description: scrubSecrets(description, secrets) } : {}), ...(source !== undefined ? { source } : {}) });
    }
    return { references };
  }

  private async executeOpenCodeSkills(cwd: string, rawArgs: unknown): Promise<Record<string, unknown>> {
    const skillApi = this.openCodeCtx?.skill;
    if (typeof skillApi?.list !== "function") throw new Error("tools.opencode.skills is unavailable in this OpenCode host");
    assertObjectWithKeys(rawArgs, "skills", []);
    const secrets = this.collectProxiedEnvSecrets();
    const data = await this.getCachedOpenCodeList(this.openCodeSkillsListCache, cwd, async () => unwrapOpenCodeApiData(await skillApi.list!({ location: { directory: cwd } })));
    const skills: Array<Record<string, unknown>> = [];
    for (const item of Array.isArray(data) ? data : []) {
      if (!isPlainObject(item) || item.autoinvoke === false) continue;
      if (isVirtualSkillPath(item.path) && !(typeof item.content === "string" && item.content.trim())) continue;
      const id = nonEmptyStr(item.id), name = nonEmptyStr(item.name);
      if (!id || !name) continue;
      const description = nonEmptyStr(item.description);
      skills.push({ id: scrubSecrets(id, secrets), name: scrubSecrets(name, secrets), ...(description ? { description: scrubSecrets(description, secrets) } : {}) });
    }
    return { skills };
  }

  private async executeOpenCodeAgents(cwd: string, rawArgs: unknown): Promise<Record<string, unknown>> {
    const agentApi = this.openCodeCtx?.agent;
    if (typeof agentApi?.list !== "function") throw new Error("tools.opencode.agents is unavailable in this OpenCode host");
    const args = assertObjectWithKeys(rawArgs, "agents", ["includeHidden"]);
    if (args.includeHidden !== undefined && typeof args.includeHidden !== "boolean") throw new TypeError("includeHidden must be a boolean");
    const includeHidden = args.includeHidden === true, secrets = this.collectProxiedEnvSecrets();
    const data = await this.getCachedOpenCodeList(this.openCodeAgentsListCache, `${cwd}\0${includeHidden}`, async () => unwrapOpenCodeApiData(await agentApi.list!({ location: { directory: cwd } })));
    const agents: Array<Record<string, unknown>> = [];
    for (const item of Array.isArray(data) ? data : []) {
      if (!isPlainObject(item) || (item.hidden === true && !includeHidden)) continue;
      const id = nonEmptyStr(item.id);
      if (!id) continue;
      const name = nonEmptyStr(item.name) ?? id, description = nonEmptyStr(item.description);
      let model: Record<string, unknown> | undefined;
      if (isPlainObject(item.model)) {
        const providerID = nonEmptyStr(item.model.providerID), modelId = nonEmptyStr(item.model.id), variant = nonEmptyStr(item.model.variant);
        if (providerID && modelId) model = { providerID: scrubSecrets(providerID, secrets), id: scrubSecrets(modelId, secrets), ...(variant ? { variant: scrubSecrets(variant, secrets) } : {}) };
      }
      agents.push({ id: scrubSecrets(id, secrets), name: scrubSecrets(name, secrets), mode: scrubSecrets(typeof item.mode === "string" ? item.mode : "", secrets),
        ...(description ? { description: scrubSecrets(description, secrets) } : {}), ...(model ? { model } : {}) });
    }
    return { agents };
  }

  private async rejectPendingCodeModePermission(sessionID: string, codeModePermissionId: string, message: string): Promise<void> {
    const list = this.openCodeCtx?.permission?.list, reply = this.openCodeCtx?.permission?.reply;
    if (typeof list !== "function" || typeof reply !== "function") return;
    try {
      const pending = await list({ sessionID });
      const targets = (Array.isArray(pending) ? pending : []).filter((req) => Boolean(req?.id) && req?.metadata?.codeModePermissionId === codeModePermissionId);
      await Promise.all(targets.map((req) => Promise.resolve(reply({ sessionID, requestID: req.id, decision: "reject", message })).catch(() => {})));
    } catch {}
  }

  private async assertPermissionAbortable(
    sessionID: string,
    input: {
      readonly agent?: string;
      readonly action: string;
      readonly resources: readonly string[];
      readonly save?: readonly string[];
      readonly metadata?: Record<string, unknown>;
    },
    abortSignal?: AbortSignal,
  ): Promise<void> {
    if (abortSignal?.aborted) throw new Error("Code Mode request aborted");
    const permission = this.openCodeCtx!.permission!;
    const assertPermission = permission.assert!;
    const canRejectPending = typeof permission.list === "function" && typeof permission.reply === "function";
    const codeModePermissionId = canRejectPending ? crypto.randomUUID() : undefined;
    const metadata = codeModePermissionId ? { ...(input.metadata ?? {}), codeModePermissionId } : input.metadata;
    const taggedInput = {
      sessionID,
      ...(input.agent ? { agent: input.agent } : {}),
      action: input.action,
      resources: [...input.resources],
      ...(input.save ? { save: [...input.save] } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
    };
    const assertPromise = Promise.resolve(assertPermission(taggedInput));
    await raceWithAbort(assertPromise, abortSignal, "Code Mode request aborted", () => {
      void assertPromise.catch(() => {});
      if (codeModePermissionId) void this.rejectPendingCodeModePermission(sessionID, codeModePermissionId, "Code Mode request aborted");
    });
  }

  private async executeOpenCodeWebsearch(cap: SessionCapability, rawArgs: unknown, deadlineMs: number, abortSignal?: AbortSignal): Promise<Record<string, unknown>> {
    if (!this.isWebsearchEnabledNow()) throw new Error("tools.opencode.websearch is unavailable in this OpenCode host");
    if (!isPlainObject(rawArgs)) throw new TypeError("websearch input must be an object");
    const args = assertObjectWithKeys(rawArgs, "websearch", ["query", "providerID", "limit", "maxContentChars"]);
    const query = nonEmptyStr(args.query) ?? "";
    if (!query) throw new TypeError("websearch requires a non-empty string query");
    if (query.length > 2_000) throw new TypeError("websearch query exceeds 2000 characters");
    if (args.providerID !== undefined && !nonEmptyStr(args.providerID)) throw new TypeError("websearch providerID must be a non-empty string");
    const providerID = nonEmptyStr(args.providerID), limit = optIntArg(args.limit, "websearch limit", 10, 1, 20), maxContentChars = optIntArg(args.maxContentChars, "websearch maxContentChars", 4_000, 100, 20_000), agent = this.getSessionAgent?.(cap.sessionID);
    await this.assertPermissionAbortable(cap.sessionID, { ...(agent ? { agent } : {}), action: "websearch", resources: [query], save: ["*"], metadata: { query, ...(providerID ? { providerID } : {}) } }, abortSignal);
    this.assertSessionCapabilityActive(cap);
    if (!this.isWebsearchEnabledNow()) throw new Error("tools.opencode.websearch is unavailable in this OpenCode host");
    const requestAbort = linkAbortTimeout(Math.max(1_000, deadlineMs - Date.now()), abortSignal);
    let raw: any;
    try { raw = await this.openCodeCtx!.websearch!.query!({ location: { directory: cap.cwd }, query, ...(providerID ? { providerID } : {}) }, { signal: requestAbort.signal }); this.assertSessionCapabilityActive(cap); }
    finally { requestAbort.dispose(); }
    const payload = unwrapOpenCodeApiData(raw) as any, results: Array<Record<string, unknown>> = [];
    for (const rec of (Array.isArray(payload?.results) ? payload.results : []).slice(0, limit)) {
      if (!isPlainObject(rec)) continue;
      const url = typeof rec.url === "string" ? scrubSecrets(rec.url.trim()) : "";
      if (!url) continue;
      const entry: Record<string, unknown> = { url };
      if (typeof rec.title === "string" && rec.title.trim()) entry.title = scrubSecrets(rec.title.trim());
      if (typeof rec.content === "string" && rec.content) {
        let content = scrubSecrets(rec.content);
        if (content.length > maxContentChars) { content = content.slice(0, maxContentChars); entry.truncated = true; }
        entry.content = content;
      }
      if (isPlainObject(rec.time) && isFiniteNum(rec.time.published)) entry.published = rec.time.published;
      results.push(entry);
    }
    return { providerID: nonEmptyStr(payload?.providerID) ?? providerID ?? "", results };
  }

  private async handleProxiedSearch(input: { readonly query?: unknown; readonly server?: unknown; readonly namespace?: unknown; readonly tool?: unknown; readonly includeSchema?: unknown; readonly limit?: unknown; readonly offset?: unknown }, deadlineMs: number, cachedTargets?: readonly CodeModeProxiedMcpTarget[], cachedSecrets?: readonly string[], readOnlyOnly = false, abortSignal?: AbortSignal) {
    if (abortSignal?.aborted) throw new Error("Code Mode search was aborted");
    const targets = cachedTargets ?? this.resolveMcpTargets(), secrets = cachedSecrets ?? this.collectSecretsFromTargets(targets), openCodeTools = this.getOpenCodeVirtualTools(), serverFilter = nonEmptyStr(input.server) ?? nonEmptyStr(input.namespace) ?? "";
    const rawQuery = typeof input.query === "string" ? input.query.trim() : "";
    const queryFilter = rawQuery.toLowerCase(), queryTokens = rawQuery ? rawQuery.split(/\s+/).filter(Boolean) : [];
    const toolFilter = typeof input.tool === "string" ? input.tool.trim().toLowerCase() : "", wantFullSchema = input.includeSchema === true || toolFilter.length > 0;
    const maxResults = isFiniteNum(input.limit) ? Math.min(MAX_SEARCH_RESULTS, Math.max(1, Math.trunc(input.limit))) : MAX_SEARCH_RESULTS;
    if (input.offset !== undefined && (typeof input.offset !== "number" || !Number.isInteger(input.offset) || input.offset < 0)) throw new TypeError("search offset must be a non-negative integer");
    const offset = typeof input.offset === "number" ? input.offset : 0, includeBuiltin = !serverFilter || serverFilter === BUILTIN_NAMESPACE;
    const includeOpenCode = openCodeTools.length > 0 && (!serverFilter || serverFilter === OPENCODE_NAMESPACE);
    let selected = serverFilter === OPENCODE_NAMESPACE || serverFilter === BUILTIN_NAMESPACE ? [] : serverFilter ? targets.filter((t) => t.name === serverFilter) : targets;
    let toolSubPrefix = "";
    if (serverFilter && !includeBuiltin && !includeOpenCode && selected.length === 0 && serverFilter.includes(".")) {
      const rootFilter = getRootMcpNamespace(serverFilter);
      const rootMatched = targets.filter((t) => t.name === rootFilter);
      if (rootMatched.length > 0) {
        selected = rootMatched;
        toolSubPrefix = serverFilter.slice(rootFilter.length + 1) + ".";
      }
    }
    if (serverFilter && !includeBuiltin && !includeOpenCode && selected.length === 0) throw new Error("Unknown or disallowed MCP server: " + serverFilter);
    const resolved: Array<{ readonly server: string; readonly tools: readonly McpToolRecord[]; readonly identity: object }> = [
      ...(includeBuiltin ? [{ server: BUILTIN_NAMESPACE, tools: CodeModeHost.BUILTIN_TOOL_RECORDS, identity: CodeModeHost.BUILTIN_TOOL_RECORDS }] : []), ...(includeOpenCode ? [{ server: OPENCODE_NAMESPACE, tools: openCodeTools, identity: openCodeTools }] : []),
    ];
    const searchSettledPromise = Promise.allSettled(selected.map(async (t) => {
      if (abortSignal?.aborted) throw new Error("Code Mode search was aborted");
      const match = await this.getRegisteredMcpToolsForTarget(t, secrets);
      if (abortSignal?.aborted) throw new Error("Code Mode search was aborted");
      if (match?.hasRegisteredTools) {
        let effectiveMatch = match;
        if (readOnlyOnly && t.type === "stdio" && effectiveMatch.unannotatedNonReadOnlyNames.size > 0) {
          if (abortSignal?.aborted) throw new Error("Code Mode search was aborted");
          const refreshed = await this.ensureStdioToolAnnotations(t, deadlineMs);
          if (abortSignal?.aborted) throw new Error("Code Mode search was aborted");
          if (refreshed) effectiveMatch = (await this.getRegisteredMcpToolsForTarget(t, secrets)) ?? effectiveMatch;
        }
        const filtered = effectiveMatch.tools.filter((tool) => (!readOnlyOnly || effectiveMatch.readOnlyNames.has(tool.name)) && (!toolSubPrefix || tool.name.startsWith(toolSubPrefix)));
        return { server: t.name, tools: filtered, identity: effectiveMatch };
      }
      if (t.type === "registered") throw new Error(`Registered MCP server "${t.name}" is not connected or has no registered tools in OpenCode`);
      if (t.type === "remote") throw new Error(`Remote MCP server "${t.name}" is not connected or has no registered tools in OpenCode`);
      try {
        const existing = this.proxiedClients.get(t.name), cachedCatalog = this.proxiedCatalogCache.get(t.name);
        if (!existing && !serverFilter && cachedCatalog && cachedCatalog.tools.length > 0) return { server: t.name, tools: cachedCatalog.tools, identity: cachedCatalog.tools };
        if (abortSignal?.aborted) throw new Error("Code Mode search was aborted");
        const c = existing ?? (await this.proxiedSearchConnectLimit(() => {
          if (abortSignal?.aborted) throw new Error("Code Mode search was aborted");
          return this.getOrConnectProxiedClient(t);
        }));
        if (abortSignal?.aborted) throw new Error("Code Mode search was aborted");
        await c.ensureToolsFresh(Math.max(1_000, deadlineMs - Date.now()));
        if (abortSignal?.aborted) throw new Error("Code Mode search was aborted");
        this.cacheProxiedCatalog(t, c.tools);
        return { server: t.name, tools: c.tools, identity: c.tools };
      } catch (error) {
        if (abortSignal?.aborted) throw new Error("Code Mode search was aborted");
        const cached = this.proxiedCatalogCache.get(t.name);
        const cachedTools = cached?.tools;
        const clientTools = this.proxiedClients.get(t.name)?.tools;
        const fallback = cachedTools && cachedTools.length > 0 ? cachedTools : clientTools && clientTools.length > 0 ? clientTools : undefined;
        if (fallback) return { server: t.name, tools: fallback, identity: fallback };
        throw error;
      }
    }));
    const settled = await raceWithAbort(searchSettledPromise, abortSignal, "Code Mode search was aborted");
    if (abortSignal?.aborted) throw new Error("Code Mode search was aborted");
    const failures: Array<{ readonly server: string; readonly error: string }> = [];
    settled.forEach((out, i) => out.status === "fulfilled" ? resolved.push(out.value) : failures.push({ server: selected[i].name, error: formatError(out.reason, secrets) }));
    if ((selected.length === 1 && !includeOpenCode && !includeBuiltin && failures.length === 1) || (failures.length > 0 && resolved.length === 0)) throw new Error(failures.map((f) => "MCP server \"" + f.server + "\" failed: " + f.error).join("; "));
    const catalogSignature = [
      serverFilter,
      String(readOnlyOnly),
      String(this.openCodeToolListVersion),
      String(this.isWebsearchEnabledNow()),
      this.websearchProviders.map((p) => p.id).join(","),
      String(this.searchCatalogOptionsVersion),
      String(toolSubPrefix),
      ...resolved.map(({ server, tools, identity }) => `${server}:${this.catalogIdentityId(identity)}:${tools.length}`),
    ].join("|");
    let indexedCatalog = this.searchCatalogCache.get(catalogSignature);
    if (indexedCatalog) touchMapEntry(this.searchCatalogCache, catalogSignature, indexedCatalog);
    if (!indexedCatalog) {
      const built: IndexedSearchTool[] = [];
      for (const { server, tools, identity } of resolved) {
        const isFixedNs = server === BUILTIN_NAMESPACE || server === OPENCODE_NAMESPACE;
        const serverCacheKey = `${server}:${this.catalogIdentityId(identity)}:${isFixedNs ? 0 : (readOnlyOnly ? 1 : 0)}:${isFixedNs ? "" : toolSubPrefix}:${tools.length}`;
        let serverEntries = this.searchServerIndexCache.get(serverCacheKey);
        if (serverEntries) touchMapEntry(this.searchServerIndexCache, serverCacheKey, serverEntries);
        else {
          const slice: IndexedSearchTool[] = [];
          const serverLc = server.toLowerCase(), serverSegments = new Set(splitToolWords(server)), serverStems = new Set([...serverSegments].map((segment) => stemToolWord(segment)));
          for (const tool of tools) {
            const nameLc = tool.name.toLowerCase(), descLc = tool.description.toLowerCase();
            const nameSegments = splitToolWords(tool.name), nameSegmentSet = new Set(nameSegments), nameStems = new Set(nameSegments.map((segment) => stemToolWord(segment)));
            const descSegments = splitToolWords(tool.description), descSegmentSet = new Set(descSegments), descStems = new Set(descSegments.map((segment) => stemToolWord(segment)));
            const parameters = collectSchemaPropertyNames(tool.inputSchema), paramSegments = parameters.flatMap((name) => splitToolWords(name)), paramSegmentSet = new Set(paramSegments), paramStems = new Set(paramSegments.map((segment) => stemToolWord(segment))), paramLc = parameters.join(" ").toLowerCase();
            slice.push({
              server, serverLc, serverSegments, serverStems, tool, nameLc, nameSegments, nameSegmentSet, nameStems,
              descLc, descSegmentSet, descStems, paramSegmentSet, paramStems, paramLc,
              compactItem: { server, tool: tool.name, description: tool.description.slice(0, 240), params: summarizeInputSchema(tool.inputSchema), signature: renderInputSignature(tool.inputSchema) },
              fullItem: { server, tool: tool.name, description: tool.description, inputSchema: tool.inputSchema },
            });
          }
          setBoundedMapEntry(this.searchServerIndexCache, serverCacheKey, slice, MAX_SEARCH_CATALOG_CACHE_ENTRIES);
          serverEntries = slice;
        }
        built.push(...serverEntries);
      }
      setBoundedMapEntry(this.searchCatalogCache, catalogSignature, built, MAX_SEARCH_CATALOG_CACHE_ENTRIES);
      indexedCatalog = built;
    }
    if (rawQuery && !/\s/.test(rawQuery)) {
      const rawSegments = rawQuery.split(".").filter(Boolean).map((segment) => segment.toLowerCase());
      const hasToolsPrefix = rawSegments[0] === "tools";
      const pathSegments = hasToolsPrefix ? rawSegments.slice(1) : rawSegments;
      if (hasToolsPrefix && pathSegments.length === 1) {
        for (const entry of indexedCatalog) {
          if (entry.nameLc === pathSegments[0] && (!toolFilter || entry.nameLc.includes(toolFilter))) return [wantFullSchema ? entry.fullItem : copyCompactSearchItem(entry.compactItem)];
        }
      } else if (pathSegments.length >= 2 && pathSegments.length <= 4) {
        const targetTool = pathSegments.slice(1).join(".");
        for (const entry of indexedCatalog) {
          if (entry.serverLc === pathSegments[0] && entry.nameLc === targetTool && (!toolFilter || entry.nameLc.includes(toolFilter))) return [wantFullSchema ? entry.fullItem : copyCompactSearchItem(entry.compactItem)];
        }
      }
    }
    const querySubwords = queryFilter ? queryTokens.flatMap((rawToken) => {
      const subwords = splitToolWords(rawToken);
      return (subwords.length > 0 ? subwords : [rawToken.toLowerCase()]).map((subword) => ({ subword, stem: stemToolWord(subword) }));
    }) : [];
    const scored: Array<{ readonly score: number; readonly server: string; readonly tool: string; readonly entry: IndexedSearchTool }> = [];
    for (const entry of indexedCatalog) {
      if (toolFilter && !entry.nameLc.includes(toolFilter)) continue;
      let score = 0;
      if (queryFilter) {
        if (entry.nameLc === queryFilter) score += 100;
        if (entry.nameLc.startsWith(queryFilter)) score += 40;
        for (const { subword, stem } of querySubwords) {
          score += firstScore([entry.nameSegmentSet.has(subword), 25], [entry.nameStems.has(stem), 20], [subword.length >= 4 && entry.nameSegments.some((segment) => segment.startsWith(subword)), 12], [entry.nameLc.includes(subword), 8]);
          score += firstScore([entry.serverSegments.has(subword), 12], [entry.serverStems.has(stem), 9], [entry.serverLc === subword, 12], [entry.serverLc.includes(subword), 8]);
          score += firstScore([entry.descSegmentSet.has(subword), 3], [entry.descStems.has(stem), 2], [entry.descLc.includes(subword), 1]);
          score += firstScore([entry.paramSegmentSet.has(subword), 2], [entry.paramStems.has(stem), 1], [subword.length >= 3 && entry.paramLc.includes(subword), 1]);
        }
        if (entry.descLc.includes(queryFilter)) score += 10;
        score *= 1 + 0.5 / Math.max(1, entry.tool.name.length);
        if (score <= 0) continue;
      }
      scored.push({ score, server: entry.server, tool: entry.tool.name, entry });
    }
    if (queryFilter) scored.sort((a, b) => b.score - a.score || a.server.localeCompare(b.server) || a.tool.localeCompare(b.tool));
    const results = scored.slice(offset, offset + maxResults).map((e) => wantFullSchema ? e.entry.fullItem : copyCompactSearchItem(e.entry.compactItem));
    for (const f of failures) {
      if (results.length >= maxResults) break;
      results.push({ server: f.server, tool: "__error__", description: "Connection failed: " + f.error, ...(wantFullSchema ? { inputSchema: {} } : { params: {} }) });
    }
    return results;
  }

  private buildWorkerDiagnostic(msg: any, cachedSecrets?: readonly string[]): CodeModeDiagnosticError {
    const secrets = cachedSecrets ?? this.collectProxiedEnvSecrets(), d = msg.diagnostic;
    const loc = isPlainObject(d.location) && isFiniteNum(d.location.line) && isFiniteNum(d.location.column) ? { line: Math.trunc(d.location.line), column: Math.trunc(d.location.column) } : undefined;
    const suggestions = Array.isArray(d.suggestions) ? d.suggestions.filter((s: unknown): s is string => typeof s === "string").map((s: string) => formatError(s, secrets)).filter(Boolean) : undefined;
    const logs = Array.isArray(msg.logs) ? msg.logs.filter((e: unknown): e is string => typeof e === "string").map((e: string) => formatError(e, secrets)) : undefined;
    const diagnostic = { kind: d.kind, message: formatError(typeof d.message === "string" ? d.message : String(d.message ?? msg.error ?? "Code Mode execution failed"), secrets), ...(loc ? { location: loc } : {}), ...(suggestions?.length ? { suggestions } : {}) };
    return new CodeModeDiagnosticError(diagnostic, logs, Boolean(msg.logsTruncated), this.sanitizeToolCalls(msg.toolCalls, secrets));
  }

  private async executeRegisteredMcpTool(cap: SessionCapability, target: CodeModeProxiedMcpTarget, tool: RegisteredOpenCodeTool, rawArgs: unknown, deadlineMs: number, abortSignal: AbortSignal | undefined, cachedSecrets: readonly string[] | undefined, isReadOnlyTool: boolean): Promise<unknown> {
    if (abortSignal?.aborted) throw new Error("Code Mode execution was cancelled");
    const readOnlySession = Boolean(this.isReadOnlySession?.(cap.sessionID));
    if (!isReadOnlyTool && readOnlySession) throw new Error(`Tool "${tool.name}" on "${target.name}" is blocked in read-only subagent sessions`);
    const cmOpts = isPlainObject(tool.options?.codemode) ? tool.options.codemode : undefined;
    const rawInput = cmOpts && isPlainObject(cmOpts.input) ? cmOpts.input : tool.input;
    const callArgs = validateAndCheckProxiedArgs(tool.name, normalizeToolInputSchema(rawInput), rawArgs);
    this.assertSessionCapabilityActive(cap);
    if (!isReadOnlyTool) {
      if (typeof this.openCodeCtx?.permission?.assert !== "function") {
        throw new Error(`Tool "${tool.name}" on "${target.name}" requires OpenCode permission approval, which is unavailable`);
      }
      const toolNs = typeof tool.options?.namespace === "string" ? tool.options.namespace.trim() : "";
      const isPluginTool = target.name === CODE_MODE_PLUGIN_TOOL_TARGET;
      const actionNamespace = isPluginTool ? "" : target.type === "registered" && toolNs.startsWith(`${target.name}.`) ? toolNs : target.name;
      const defaultPermissionName = actionNamespace ? `${actionNamespace}_${tool.name}` : tool.name;
      const action = typeof tool.options?.permission === "string" && tool.options.permission.trim() ? tool.options.permission.trim() : defaultPermissionName;
      const agent = this.getSessionAgent?.(cap.sessionID);
      const resource = typeof tool.id === "string" && tool.id.trim() ? tool.id.trim() : defaultPermissionName;
      await this.assertPermissionAbortable(
        cap.sessionID,
        {
          ...(agent ? { agent } : {}),
          action,
          resources: [resource],
          metadata: { server: target.name, tool: tool.name, codemode: true },
        },
        abortSignal,
      );
      if (abortSignal?.aborted) throw new Error("Code Mode execution was cancelled");
      this.assertSessionCapabilityActive(cap);
    }
    const timeoutMs = resolveProxiedTimeoutMs(target.executionTimeoutMs, deadlineMs);
    const callAbort = linkAbortTimeout(timeoutMs, abortSignal);
    const toolContext = {
      sessionID: cap.sessionID as any, agent: (this.getSessionAgent?.(cap.sessionID) ?? "") as any, messageID: "" as any, id: `cm_mcp_${++this.mcpCallSeq}` as any,
      signal: callAbort.signal, progress: async () => {}, codemode: true,
      tool: { call: () => { throw new Error("Nested tool calls are not supported inside Code Mode"); } } as any,
    };
    let rawResult: any;
    // SAFETY: Registered OpenCode tools accept the validated argument object and a synthesized execution context.
    const executePromise = Promise.resolve().then(() => tool.execute(callArgs as any, toolContext as any));
    try {
      rawResult = await raceWithAbort(executePromise, callAbort.signal, () => abortSignal?.aborted ? "Code Mode execution was cancelled" : `Tool "${tool.name}" on "${target.name}" timed out after ${timeoutMs}ms`);
      this.assertSessionCapabilityActive(cap);
    } finally { callAbort.dispose(); }
    return extractRegisteredMcpToolResult(rawResult, cachedSecrets ?? this.collectProxiedEnvSecrets());
  }

  private async handleExternalPathPermission(
    cap: SessionCapability,
    msg: { readonly tool?: unknown; readonly targetPath?: unknown; readonly boundaryDir?: unknown; readonly pattern?: unknown },
    abortSignal: AbortSignal,
    runPermissionCache: Map<string, Promise<void>>,
    runFsMetaCache?: ExternalFsRunCache,
  ): Promise<{ boundary: string }> {
    const assertPermission = this.openCodeCtx?.permission?.assert;
    if (typeof assertPermission !== "function") {
      throw new Error("External path access requires OpenCode permission approval, which is unavailable");
    }
    const ensureActive = () => {
      if (abortSignal.aborted) throw new Error("Code Mode execution was cancelled");
      this.assertSessionCapabilityActive(cap);
    };
    ensureActive();
    const tool = msg.tool;
    if (tool !== "read" && tool !== "glob" && tool !== "grep") {
      throw new TypeError("External path permission requires tool to be 'read', 'glob', or 'grep'");
    }
    const targetPath = typeof msg.targetPath === "string" ? msg.targetPath : "";
    const boundaryDir = typeof msg.boundaryDir === "string" ? msg.boundaryDir : "";
    for (const [value, label] of [[targetPath, "targetPath"], [boundaryDir, "boundaryDir"]] as const) {
      if (!value || !path.isAbsolute(value) || value.includes("\0") || hasNonDriveColon(value)) throw new TypeError(`External path permission requires a valid absolute ${label}`);
    }
    let pattern: string | undefined;
    if (tool === "glob" || tool === "grep") {
      if (typeof msg.pattern !== "string" || !msg.pattern.trim()) {
        throw new TypeError(`External path permission for '${tool}' requires a non-empty pattern`);
      }
      pattern = msg.pattern;
    }
    const fsCache = runFsMetaCache ?? { boundaries: new Map(), targets: new Map() };
    const { canonical: canonicalBoundaryDir, stat: boundaryStat } = await cachedPromise(fsCache.boundaries, normalizePathKey(boundaryDir), async () => {
      const canonical = await realpathCanonical(boundaryDir);
      return { canonical, stat: await fs.promises.stat(canonical) };
    });
    ensureActive();
    if (!boundaryStat.isDirectory()) throw new TypeError("External path permission boundaryDir must be a directory");
    const canonicalTarget = await cachedPromise(fsCache.targets, normalizePathKey(targetPath), async () => {
      try { return await realpathCanonical(targetPath); }
      catch (error) {
        if (error && typeof error === "object" && ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR")) return path.resolve(targetPath);
        throw error;
      }
    });
    ensureActive();
    if (!isPathInsideRoot(canonicalBoundaryDir, canonicalTarget)) {
      throw new Error("External path target resolves outside its boundary directory");
    }
    if (isSensitiveExternalPath(canonicalBoundaryDir) || isSensitiveExternalPath(canonicalTarget)) {
      throw new Error("Refusing to read a sensitive file");
    }
    const boundaryPosix = toPosixPath(canonicalBoundaryDir);
    const dirResource = boundaryPosix.endsWith("/") ? `${boundaryPosix}*` : `${boundaryPosix}/*`;
    const targetPosix = toPosixPath(canonicalTarget);
    const agent = this.getSessionAgent?.(cap.sessionID);
    const assertCached = (cacheKey: string, request: { action: string; resources: string[]; metadata: Record<string, unknown> }): Promise<void> =>
      cachedPromise(runPermissionCache, cacheKey, () => this.assertPermissionAbortable(cap.sessionID, { ...(agent ? { agent } : {}), ...request }, abortSignal));
    await assertCached(`external_directory\0${dirResource}`, {
      action: "external_directory",
      resources: [dirResource],
      metadata: { tool, path: targetPosix, directory: dirResource, codemode: true },
    });
    ensureActive();
    if (tool === "read") {
      await assertCached(`read\0${targetPosix}`, {
        action: "read",
        resources: [targetPosix],
        metadata: { tool: "read", path: targetPosix, codemode: true },
      });
    } else {
      await assertCached(`${tool}\0${targetPosix}\0${pattern!}`, {
        action: tool,
        resources: [pattern!],
        metadata: { tool, path: targetPosix, pattern: pattern!, codemode: true },
      });
    }
    ensureActive();
    return { boundary: canonicalBoundaryDir };
  }

  private async handleProxiedCall(cap: SessionCapability, input: { readonly server?: unknown; readonly tool?: unknown; readonly args?: unknown }, deadlineMs: number, abortSignal?: AbortSignal, cachedTargets?: readonly CodeModeProxiedMcpTarget[], cachedSecrets?: readonly string[]): Promise<unknown> {
    if (abortSignal?.aborted) throw new Error("Code Mode execution was cancelled");
    this.assertSessionCapabilityActive(cap);
    const serverName = nonEmptyStr(input.server) ?? "", toolName = nonEmptyStr(input.tool) ?? "";
    if (!serverName || !toolName) throw new TypeError("Proxied MCP call requires non-empty server and tool names");
    const unavailableErr = (kind: string, label: string, avail: readonly string[], readOnlyOnly = true) => {
      const ranked = suggestNames(toolName, avail, 3);
      const shown = ranked.length > 0 ? ranked : [...avail].slice(0, 3);
      const remaining = Math.max(0, avail.length - shown.length);
      const reason = readOnlyOnly ? "is unavailable or blocked as non-read-only" : "is unavailable";
      const availLabel = readOnlyOnly ? "Available read-only tools" : "Available tools";
      return new Error(`Tool "${toolName}" ${reason} on ${kind} "${label}"${ranked.length > 0 ? `. Did you mean ${ranked.join(", ")}?` : ""}${avail.length ? `. ${availLabel}: ${shown.join(", ")}${remaining > 0 ? ` ... and ${remaining} more` : ""}` : ""}`);
    };
    if (serverName === OPENCODE_NAMESPACE) {
      if (toolName === "models") return this.executeOpenCodeModels(cap.cwd, input.args);
      if (toolName === "model_default") return this.executeOpenCodeModelDefault(cap.cwd, input.args);
      if (toolName === "worktree_list") return this.executeOpenCodeWorktreeList(input.args);
      if (toolName === "vcs") return this.executeOpenCodeVcs(cap.cwd, input.args);
      if (toolName === "references") return this.executeOpenCodeReferences(cap.cwd, input.args);
      if (toolName === "skills") return this.executeOpenCodeSkills(cap.cwd, input.args);
      if (toolName === "agents") return this.executeOpenCodeAgents(cap.cwd, input.args);
      if (toolName === "websearch" && this.isWebsearchEnabledNow()) return this.executeOpenCodeWebsearch(cap, input.args, deadlineMs, abortSignal);
      throw unavailableErr("namespace", OPENCODE_NAMESPACE, this.getOpenCodeToolNames());
    }
    const target = (cachedTargets ?? this.resolveMcpTargets()).find((t) => t.name === serverName);
    if (!target) throw new Error(`Unknown or disallowed MCP server: ${serverName}`);
    const match = await this.getRegisteredMcpToolsForTarget(target, cachedSecrets);
    if (target.type === "registered" && !match?.hasRegisteredTools) throw new Error(`Registered MCP server "${target.name}" is not connected or has no registered tools in OpenCode`);
    if (target.type === "remote" && !match?.hasRegisteredTools) throw new Error(`Remote MCP server "${target.name}" is not connected or has no registered tools in OpenCode`);
    if (target.type === "registered" || target.type === "remote" || match?.hasRegisteredTools) {
      const readOnlySession = Boolean(this.isReadOnlySession?.(cap.sessionID));
      let effectiveMatch = match;
      if (readOnlySession && target.type === "stdio" && !effectiveMatch?.readOnlyNames.has(toolName) && effectiveMatch?.unannotatedNonReadOnlyNames.has(toolName)) {
        const refreshed = await this.ensureStdioToolAnnotations(target, deadlineMs);
        if (refreshed) effectiveMatch = (await this.getRegisteredMcpToolsForTarget(target, cachedSecrets)) ?? effectiveMatch;
      }
      const handler = effectiveMatch?.handlers.get(toolName);
      if (!handler) {
        const avail = (effectiveMatch?.tools ?? []).filter((t) => !readOnlySession || Boolean(effectiveMatch?.readOnlyNames.has(t.name))).map((t) => t.name);
        throw unavailableErr("server", serverName, avail, readOnlySession);
      }
      return this.executeRegisteredMcpTool(cap, target, handler, input.args, deadlineMs, abortSignal, cachedSecrets, Boolean(effectiveMatch?.readOnlyNames.has(toolName)));
    }
    const client = await this.getOrConnectProxiedClient(target);
    await client.ensureToolsFresh(Math.max(1_000, deadlineMs - Date.now()));
    this.cacheProxiedCatalog(target, client.tools);
    if (!client.allowedNames.has(toolName)) throw unavailableErr("server", serverName, [...client.allowedNames]);
    const stdioTool = client.tools.find((t) => t.name === toolName);
    const callArgs = validateAndCheckProxiedArgs(toolName, normalizeToolInputSchema(stdioTool?.inputSchema), input.args);
    return client.callTool(toolName, callArgs, resolveProxiedTimeoutMs(target.executionTimeoutMs, deadlineMs), abortSignal);
  }

  private acquireExecutionSlot(sessionID: string, abortSignal?: AbortSignal): Promise<void> {
    if (this.server.disposed) return Promise.reject(new Error("Code Mode server has been shut down"));
    if (abortSignal?.aborted) return Promise.reject(new Error("Code Mode execution was cancelled"));
    if (this.activeExecutions < MAX_CONCURRENT_EXECUTIONS) { this.activeExecutions += 1; return Promise.resolve(); }
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const entry: { readonly sessionID: string; readonly resolve: () => void; readonly reject: (e: Error) => void; cleanup: () => void } = {
        sessionID, resolve: () => { entry.cleanup(); resolve(); }, reject: (err: Error) => { entry.cleanup(); reject(err); }, cleanup: () => {},
      };
      const removeWaiter = () => { const idx = this.executionWaiters.indexOf(entry); if (idx !== -1) this.executionWaiters.splice(idx, 1); };
      const onAbort = () => { removeWaiter(); entry.reject(new Error("Code Mode execution was cancelled")); };
      const cleanup = () => { if (timer) clearTimeout(timer); abortSignal?.removeEventListener("abort", onAbort); };
      entry.cleanup = cleanup;
      timer = setTimeout(() => { removeWaiter(); entry.reject(new Error(`Code Mode execution queue timed out after ${CODE_MODE_BACKGROUND_TIMEOUT_MS}ms`)); }, CODE_MODE_BACKGROUND_TIMEOUT_MS);
      timer.unref?.();
      this.executionWaiters.push(entry);
      abortSignal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private releaseExecutionSlot(): void { const next = this.executionWaiters.shift(); if (next) next.resolve(); else this.activeExecutions = Math.max(0, this.activeExecutions - 1); }

  private sanitizeToolCalls(raw: unknown, secrets: readonly string[]): CodeModeToolCallRecord[] {
    if (!Array.isArray(raw)) return [];
    const out: CodeModeToolCallRecord[] = [];
    for (const item of raw.slice(0, 64)) {
      if (!isPlainObject(item)) continue;
      const toolName = nonEmptyStr(item.tool);
      if (!toolName) continue;
      const status: CodeModeToolCallRecord["status"] = item.status === "running" || item.status === "completed" || item.status === "error" || item.status === "aborted" ? item.status : "completed";
      const durationMs = isFiniteNum(item.durationMs) ? Math.max(0, Math.round(item.durationMs)) : undefined, errorText = typeof item.error === "string" && item.error ? formatError(item.error, secrets) : undefined;
      out.push({ tool: scrubSecrets(toolName, secrets).slice(0, 200), status, input: sanitizeSummaryObject(item.input, secrets, 50, 0), ...(durationMs !== undefined ? { durationMs } : {}), ...(errorText ? { error: errorText } : {}) });
    }
    return out;
  }

  private applyToolEvent(executionCalls: Map<string, CodeModeLiveToolCallRecord>, msg: any, cachedSecrets?: readonly string[]): CodeModeLiveToolCallRecord | undefined {
    const rawId = msg.callId, callId = typeof rawId === "number" && Number.isFinite(rawId) ? String(rawId) : typeof rawId === "string" && rawId ? rawId : undefined;
    if (!callId) return undefined;
    const secrets = cachedSecrets ?? this.collectProxiedEnvSecrets(), previous = executionCalls.get(callId);
    const rawTool = typeof msg.tool === "string" && msg.tool.trim() ? msg.tool : previous?.tool ?? "unknown", toolName = scrubSecrets(rawTool, secrets).slice(0, 200);
    const input = isPlainObject(msg.input) ? sanitizeSummaryObject(msg.input, secrets, 50, 0) : previous?.input ?? {};
    if (msg.event === "start") {
      const record: CodeModeLiveToolCallRecord = { tool: toolName, status: "running", input };
      executionCalls.set(callId, record);
      return record;
    }
    if (msg.event === "end") {
      const status: "running" | "completed" | "error" = msg.status === "error" ? "error" : msg.status === "running" ? "running" : "completed";
      const durationMs = isFiniteNum(msg.durationMs) ? Math.max(0, Math.round(msg.durationMs)) : undefined, errorText = typeof msg.error === "string" && msg.error ? formatError(msg.error, secrets) : undefined;
      const record: CodeModeLiveToolCallRecord = { tool: toolName, status, input, ...(durationMs !== undefined ? { durationMs } : {}), ...(errorText ? { error: errorText } : {}) };
      executionCalls.set(callId, record);
      return record;
    }
    return undefined;
  }

  private buildExecutionErrorPayload(error: unknown, cachedSecrets?: readonly string[]): Record<string, unknown> {
    const secrets = cachedSecrets ?? this.collectProxiedEnvSecrets();
    if (!(error instanceof CodeModeDiagnosticError)) return { error: formatError(error, secrets) };
    const d = error.diagnostic;
    const failedCall = [...(error.toolCalls ?? [])].reverse().find((c) => c.status === "error");
    const normalizedCalls = error.toolCalls?.slice(-20).map((call) => call.status === "running" ? { ...call, status: "aborted" as const } : call);
    return { error: formatError(error, secrets), kind: d.kind,
      ...(d.location ? { location: d.location } : {}), ...(d.suggestions?.length ? { suggestions: d.suggestions } : {}),
      ...(error.logs?.length ? { logs: error.logs } : {}), ...(error.logsTruncated ? { logsTruncated: true } : {}),
      ...(failedCall ? { failedCall: { tool: failedCall.tool, input: failedCall.input, ...(failedCall.error ? { error: failedCall.error } : {}), ...(failedCall.durationMs !== undefined ? { durationMs: failedCall.durationMs } : {}) } } : {}),
      ...(normalizedCalls?.length ? { completedCalls: normalizedCalls } : {}) };
  }

  private buildBackgroundResultText(jobId: string, body: string): string {
    const open = `<background-result kind="codemode" jobId="${jobId}">`;
    const close = "</background-result>";
    const full = `${open}\n${body}\n${close}`;
    if (Buffer.byteLength(full, "utf8") <= CODE_MODE_MAX_OUTPUT_BYTES) return full;
    const marker = `\n...[truncated: background result exceeds the ${CODE_MODE_MAX_OUTPUT_BYTES}-byte output limit]...\n`;
    const budget = Math.max(0, CODE_MODE_MAX_OUTPUT_BYTES - Buffer.byteLength(`${open}\n`, "utf8") - Buffer.byteLength(`\n${close}`, "utf8"));
    return `${open}\n${truncateUtf8(body, budget, marker)}\n${close}`;
  }

  private deliverBackgroundResult(cap: SessionCapability, jobId: string, err: Error | undefined, value: unknown, cachedSecrets?: readonly string[]): boolean {
    const secrets = cachedSecrets ?? this.collectProxiedEnvSecrets();
    const payload = err ? this.buildExecutionErrorPayload(err, secrets) : (value ?? null);
    let body: string;
    try { body = JSON.stringify(payload) ?? "null"; } catch { body = JSON.stringify({ error: "Code Mode background result is not JSON-serializable" }); }
    const text = this.buildBackgroundResultText(jobId, scrubSecrets(body, secrets));
    const sessionApi = this.openCodeCtx?.session;
    if (typeof sessionApi?.synthetic !== "function") return false;
    try {
      void Promise.resolve(sessionApi.synthetic({ sessionID: cap.sessionID as any, text, description: "opencode-agy-client Code Mode background result", delivery: "queue", resume: true })).catch(() => {});
    } catch { return false; }
    return true;
  }

  private spawnWorkerProcess(nodeBinary: string, workspaceRoot: string): ChildProcessWithoutNullStreams {
    return spawn(nodeBinary, [WORKER_PATH], {
      cwd: os.tmpdir(), windowsHide: true, shell: false, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"],
      env: buildSanitizedEnv(process.env, {
        OPENCODE_AGY_CLIENT_WORKSPACE_ROOT: workspaceRoot,
        OPENCODE_AGY_CLIENT_CODE_MODE_TIMEOUT_MS: String(CODE_MODE_BACKGROUND_TIMEOUT_MS),
        OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES: String(CODE_MODE_MAX_OUTPUT_BYTES),
        OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES: String(CODE_MODE_MAX_FILE_BYTES),
      }) as NodeJS.ProcessEnv,
    });
  }

  private disposeWarmSlot(slot: WarmWorkerSlot): ChildProcessWithoutNullStreams {
    clearTimeout(slot.timer); slot.detach();
    return slot.child;
  }

  private raiseWarmDepth(key: string, depth: number): void {
    const pool = this.warmWorkers.get(key);
    if (pool) pool.targetDepth = Math.min(MAX_BURST_WARM_DEPTH, Math.max(pool.targetDepth, depth));
    else if (!this.server.disposed && this.limits.enabled && this.hasActiveCapabilityForWorkspace(key)) this.ensureWarmPool(key, depth);
  }

  private touchWarmWorkerPool(key: string, pool: WarmWorkspacePool): void {
    if (this.warmWorkers.get(key) === pool) {
      this.warmWorkers.delete(key);
      this.warmWorkers.set(key, pool);
    }
  }

  private armWarmWorkerTimer(key: string, slot: WarmWorkerSlot): void {
    clearTimeout(slot.timer);
    slot.timer = this.createWarmWorkerTimer(key, slot.child);
  }

  private refreshWarmWorkerPool(key: string, pool: WarmWorkspacePool): void {
    this.touchWarmWorkerPool(key, pool);
    for (const slot of [...pool.slots]) this.armWarmWorkerTimer(key, slot);
  }

  private refreshActiveWarmWorkerPools(): void {
    for (const [key, pool] of [...this.warmWorkers]) {
      if (pool.slots.length > 0 && this.hasActiveCapabilityForWorkspace(key)) this.refreshWarmWorkerPool(key, pool);
    }
  }

  private createWarmWorkerTimer(key: string, child: ChildProcessWithoutNullStreams): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      const currentPool = this.warmWorkers.get(key);
      const target = currentPool?.slots.find((s) => s.child === child);
      if (!currentPool || !target) return;
      this.removeWarmSlot(key, target);
      void this.trackTermination(terminateProcessTree(child, 0));
    }, WARM_WORKER_IDLE_MS);
    timer.unref?.();
    return timer;
  }

  private removeWarmSlot(key: string, slot: WarmWorkerSlot): void {
    const pool = this.warmWorkers.get(key);
    if (!pool) return;
    const idx = pool.slots.indexOf(slot);
    if (idx !== -1) pool.slots.splice(idx, 1);
    this.disposeWarmSlot(slot);
    if (pool.slots.length === 0 && (this.activeWorkspaceExecutions.get(key) ?? 0) === 0) { pool.targetDepth = 1; this.warmWorkers.delete(key); }
  }

  private evictWarmWorker(key: string): ChildProcessWithoutNullStreams[] {
    const pool = this.warmWorkers.get(key);
    if (!pool) return [];
    this.warmWorkers.delete(key);
    return pool.slots.splice(0).map((slot) => this.disposeWarmSlot(slot));
  }

  private evictAllWarmWorkers(): ChildProcessWithoutNullStreams[] {
    const children: ChildProcessWithoutNullStreams[] = [];
    for (const key of [...this.warmWorkers.keys()]) children.push(...this.evictWarmWorker(key));
    return children;
  }

  private ensureWarmPool(key: string, targetDepth: number): WarmWorkspacePool {
    let pool = this.warmWorkers.get(key);
    if (!pool) {
      if (this.warmWorkers.size >= MAX_WARM_WORKERS) {
        const oldest = this.warmWorkers.keys().next().value as string | undefined;
        if (oldest !== undefined) for (const evicted of this.evictWarmWorker(oldest)) void this.trackTermination(terminateProcessTree(evicted, 0));
      }
      pool = { slots: [], targetDepth }; this.warmWorkers.set(key, pool);
    }
    return pool;
  }

  private registerWarmSlot(
    key: string,
    pool: WarmWorkspacePool,
    child: ChildProcessWithoutNullStreams,
    nodeBinary: string,
    spawnedAt: number,
    spawnSeq: number,
  ): void {
    const onStdinError = () => {};
    child.stdin.on("error", onStdinError);
    const onIdleExit = () => { this.removeWarmSlot(key, slot); };
    child.on("exit", onIdleExit);
    child.on("error", onIdleExit);
    const detach = () => { child.off("exit", onIdleExit); child.off("error", onIdleExit); child.stdin.off("error", onStdinError); };
    const timer = this.createWarmWorkerTimer(key, child);
    const slot: WarmWorkerSlot = { child, nodeBinary, spawnedAt, spawnSeq, timer, detach };
    pool.slots.push(slot);
  }

  private waitForWorkerExit(child: ChildProcessWithoutNullStreams, graceMs: number): void {
    if (child.exitCode !== null || child.signalCode !== null) return;
    void this.trackTermination(new Promise<void>((resolve) => {
      let settled = false;
      const onExit = () => { if (settled) return; settled = true; clearTimeout(graceTimer); child.off("exit", onExit); resolve(); };
      const graceTimer = setTimeout(() => {
        if (settled) return;
        settled = true; child.off("exit", onExit);
        void terminateProcessTree(child, 0).catch(() => {}).finally(resolve);
      }, graceMs);
      graceTimer.unref?.();
      if (child.exitCode !== null || child.signalCode !== null) onExit();
      else child.once("exit", onExit);
    }));
  }

  private hasActiveCapabilityForWorkspace(workspaceKey: string): boolean {
    for (const c of this.server.capabilities.values()) {
      if (normalizePathKey(path.resolve(c.cwd)) === workspaceKey) return true;
    }
    return false;
  }

  private takeWarmWorker(workspaceRoot: string, nodeBinary: string): { child: ChildProcessWithoutNullStreams; spawnedAt: number; spawnSeq: number } | undefined {
    const key = normalizePathKey(workspaceRoot);
    const pool = this.warmWorkers.get(key);
    const active = this.activeWorkspaceExecutions.get(key) ?? 0;
    const burstTarget = active > 0 ? Math.min(MAX_BURST_WARM_DEPTH, Math.max(MAX_WARM_DEPTH, active + 1)) : 0;
    if (pool) {
      this.touchWarmWorkerPool(key, pool);
      if (active > 0) pool.targetDepth = Math.min(MAX_BURST_WARM_DEPTH, Math.max(pool.targetDepth, burstTarget));
      for (let i = pool.slots.length - 1; i >= 0; i -= 1) {
        const slot = pool.slots[i]!;
        if (slot.nodeBinary === nodeBinary && !slot.child.killed && slot.child.exitCode === null && slot.child.signalCode === null && !slot.child.stdin.destroyed) continue;
        pool.slots.splice(i, 1);
        void this.trackTermination(terminateProcessTree(this.disposeWarmSlot(slot), 0));
      }
      if (pool.slots.length > 0) {
        let chosen = pool.slots[0]!;
        for (const candidate of pool.slots) {
          if (candidate.spawnedAt < chosen.spawnedAt || (candidate.spawnedAt === chosen.spawnedAt && candidate.spawnSeq < chosen.spawnSeq)) chosen = candidate;
        }
        pool.slots.splice(pool.slots.indexOf(chosen), 1);
        this.disposeWarmSlot(chosen);
        return { child: chosen.child, spawnedAt: chosen.spawnedAt, spawnSeq: chosen.spawnSeq };
      }
    }
    if (active > 0 && !pool) this.raiseWarmDepth(key, burstTarget);
    return undefined;
  }

  private returnWarmWorker(
    workspaceRoot: string,
    nodeBinary: string,
    child: ChildProcessWithoutNullStreams,
    spawnedAt: number,
    spawnSeq = ++this.warmWorkerSpawnSeq,
  ): boolean {
    const key = normalizePathKey(workspaceRoot);
    if (this.server.disposed || !this.limits.enabled || !this.hasActiveCapabilityForWorkspace(key)) return false;
    if (child.killed || child.exitCode !== null || child.signalCode !== null || child.stdin.destroyed || !child.stdin.writable) return false;
    const pool = this.ensureWarmPool(key, 1);
    if (pool.slots.length >= pool.targetDepth) return false;
    this.registerWarmSlot(key, pool, child, nodeBinary, spawnedAt, spawnSeq);
    this.touchWarmWorkerPool(key, pool);
    return true;
  }

  private scheduleWarmWorker(workspaceRoot: string, nodeBinary: string, targetDepth?: number): void {
    if (this.server.disposed || !this.limits.enabled) return;
    const key = normalizePathKey(workspaceRoot);
    if (!this.hasActiveCapabilityForWorkspace(key)) return;
    const existed = this.warmWorkers.has(key);
    const pool = this.ensureWarmPool(key, Math.min(MAX_BURST_WARM_DEPTH, targetDepth ?? 1));
    if (existed) {
      if (targetDepth !== undefined) pool.targetDepth = Math.min(MAX_BURST_WARM_DEPTH, Math.max(pool.targetDepth, targetDepth));
      if (pool.slots.length > 0) this.refreshWarmWorkerPool(key, pool);
    }
    const inFlight = this.activeWorkspaceExecutions.get(key) ?? 0;
    if (inFlight > 1) return;
    while (pool.slots.length + inFlight < pool.targetDepth) {
      let child: ChildProcessWithoutNullStreams;
      try { child = this.spawnWorkerProcess(nodeBinary, workspaceRoot); } catch { break; }
      this.registerWarmSlot(key, pool, child, nodeBinary, Date.now(), ++this.warmWorkerSpawnSeq);
    }
  }

  private async runInWorker(cap: SessionCapability, code: string, abortSignal: AbortSignal, options: { readonly foregroundTimeoutMs: number; readonly background: boolean } = { foregroundTimeoutMs: CODE_MODE_TIMEOUT_MS, background: false }): Promise<unknown> {
    if (Buffer.byteLength(code, "utf8") > MAX_HTTP_BODY_BYTES) throw new Error("Code Mode input exceeds the 4 MB limit");
    this.lastResolvedNodeBinary ??= await resolveNodeBinaryAsync();
    const nodeBinary = this.lastResolvedNodeBinary;
    await this.acquireExecutionSlot(cap.sessionID, abortSignal);
    const requireActive = () => {
      const cur = this.server.capabilities.get(cap.sessionID);
      if (abortSignal.aborted || this.server.disposed || !cur || cur.token !== cap.token) throw new Error("Code Mode execution was cancelled");
    };
    let cachedTargetsVersion = 0, cachedRunTargets: readonly CodeModeProxiedMcpTarget[] = [], cachedRunSecrets: readonly string[] = [];
    const runSecrets = new Set<string>();
    const refreshRunTargetsAndSecrets = () => {
      cachedTargetsVersion = this.searchCatalogOptionsVersion;
      cachedRunTargets = this.resolveMcpTargets();
      for (const secret of this.collectSecretsFromTargets(cachedRunTargets)) runSecrets.add(secret);
      cachedRunSecrets = [...runSecrets];
    };
    const getRunTargetsAndSecrets = () => {
      if (cachedTargetsVersion !== this.searchCatalogOptionsVersion) refreshRunTargetsAndSecrets();
      return { targets: cachedRunTargets, secrets: cachedRunSecrets };
    };
    let child!: ChildProcessWithoutNullStreams, workerSpawnedAt!: number, workerSpawnSeq!: number, mcpServerNames!: string[], deadlineMs!: number, bareMcpToolNames: string[] = [], workspaceRoot!: string, workspaceKey!: string;
    const setupAbort = new AbortController();
    const abortSetup = () => setupAbort.abort();
    if (abortSignal.aborted) abortSetup();
    else abortSignal.addEventListener("abort", abortSetup, { once: true });
    const setupControllers = this.setupAbortControllers.get(cap.sessionID) ?? new Set<AbortController>();
    setupControllers.add(setupAbort); this.setupAbortControllers.set(cap.sessionID, setupControllers);
    let setupRegistered = true;
    const disposeSetupAbort = () => {
      if (!setupRegistered) return;
      setupRegistered = false;
      abortSignal.removeEventListener("abort", abortSetup);
      const controllers = this.setupAbortControllers.get(cap.sessionID);
      if (controllers) { controllers.delete(setupAbort); if (controllers.size === 0) this.setupAbortControllers.delete(cap.sessionID); }
    };
    try {
      requireActive();
      await raceWithAbort(this.getOpenCodeRegisteredTools().catch(() => []), setupAbort.signal, "Code Mode execution was cancelled");
      requireActive();
      refreshRunTargetsAndSecrets();
      mcpServerNames = [...(this.getOpenCodeVirtualTools().length > 0 ? [OPENCODE_NAMESPACE] : []), ...cachedRunTargets.map((t) => t.name)];
      deadlineMs = Date.now() + CODE_MODE_BACKGROUND_TIMEOUT_MS;
      const sentinelRunTarget = cachedRunTargets.find((target) => target.name === CODE_MODE_PLUGIN_TOOL_TARGET);
      if (sentinelRunTarget) {
        const sentinelMatch = await raceWithAbort(this.getRegisteredMcpToolsForTarget(sentinelRunTarget, cachedRunSecrets), setupAbort.signal, "Code Mode execution was cancelled");
        requireActive();
        const activeRunTargetNames = new Set(cachedRunTargets.map((target) => target.name));
        bareMcpToolNames = (sentinelMatch?.tools ?? [])
          .map((tool) => tool.name)
          .filter((name) => isSafeMcpIdentifier(name) && !isBlockedBarePluginToolName(name) && !activeRunTargetNames.has(name))
          .sort((a, b) => a.localeCompare(b));
      }
      workspaceRoot = path.resolve(cap.cwd); workspaceKey = normalizePathKey(workspaceRoot);
      const taken = this.takeWarmWorker(workspaceRoot, nodeBinary);
      if (taken) { child = taken.child; workerSpawnedAt = taken.spawnedAt; workerSpawnSeq = taken.spawnSeq; }
      else { child = this.spawnWorkerProcess(nodeBinary, workspaceRoot); workerSpawnedAt = Date.now(); workerSpawnSeq = ++this.warmWorkerSpawnSeq; }
    } catch (error) { this.releaseExecutionSlot(); throw error; } finally { disposeSetupAbort(); }
    this.activeWorkspaceExecutions.set(workspaceKey, (this.activeWorkspaceExecutions.get(workspaceKey) ?? 0) + 1);
    const nextActive = this.activeWorkspaceExecutions.get(workspaceKey)!;
    if (nextActive <= 1) {
      queueMicrotask(() => this.scheduleWarmWorker(workspaceRoot, nodeBinary, MAX_WARM_DEPTH));
    } else this.raiseWarmDepth(workspaceKey, Math.min(MAX_BURST_WARM_DEPTH, Math.max(MAX_WARM_DEPTH, nextActive)));
    const executionId = "exec-" + ++this.executionSeq, executionCalls = new Map<string, CodeModeLiveToolCallRecord>(), startedAt = Date.now();
    this.activeCallsByExecution.set(executionId, executionCalls);
    const jobId = "cm-" + ++this.jobSeq;

    return new Promise<unknown>((resolveCallPromise, rejectCallPromise) => {
      const workerSet = this.activeWorkers.get(cap.sessionID) ?? new Set<ChildProcess>();
      this.activeWorkers.set(cap.sessionID, workerSet); workerSet.add(child);
      const jobAbort = new AbortController();
      let workerSettled = false, callSettled = false, suppressed = false, prepared = false, cancelled = false, stderrTail = "";
      let foregroundTimer: ReturnType<typeof setTimeout> | undefined, backgroundTimer: ReturnType<typeof setTimeout> | undefined;
      let onAbort = () => {};
      let detachWorkerListeners = () => {};

      const job: ActiveCodeModeJob = {
        sessionID: cap.sessionID, backgrounded: false,
        cancel: () => {
          suppressed = true;
          cancelled = true;
          if (!workerSettled) finish(new Error(job.backgrounded ? "Code Mode background job was cancelled" : "Code Mode execution was cancelled"));
        },
      };
      this.activeJobs.set(jobId, job);

      const resolveCall = (value: unknown) => { if (callSettled) return; callSettled = true; resolveCallPromise(value); };
      const rejectCall = (err: Error) => { if (callSettled) return; callSettled = true; rejectCallPromise(err); };
      const clearTimers = () => {
        if (foregroundTimer) { clearTimeout(foregroundTimer); foregroundTimer = undefined; }
        if (backgroundTimer) { clearTimeout(backgroundTimer); backgroundTimer = undefined; }
      };

      const finish = (err?: Error, value?: unknown, msgToolCalls?: unknown, cleanDone = false, reusable = false) => {
        if (workerSettled) return;
        workerSettled = true; clearTimers(); abortSignal.removeEventListener("abort", onAbort); jobAbort.abort();
        detachWorkerListeners();
        const set = this.activeWorkers.get(cap.sessionID);
        if (set) { set.delete(child); if (set.size === 0) this.activeWorkers.delete(cap.sessionID); }
        const remainingWs = (this.activeWorkspaceExecutions.get(workspaceKey) ?? 1) - 1;
        if (remainingWs <= 0) {
          this.activeWorkspaceExecutions.delete(workspaceKey);
          if (!this.server.disposed && this.limits.enabled && this.hasActiveCapabilityForWorkspace(workspaceKey)) {
            const pool = this.warmWorkers.get(workspaceKey);
            if (pool) {
              pool.targetDepth = Math.min(MAX_WARM_DEPTH, Math.max(1, pool.targetDepth));
              while (pool.slots.length > pool.targetDepth) void this.trackTermination(terminateProcessTree(this.disposeWarmSlot(pool.slots.pop()!), 0));
            }
          } else {
            const pool = this.warmWorkers.get(workspaceKey);
            if (pool && pool.slots.length === 0) { pool.targetDepth = 1; this.warmWorkers.delete(workspaceKey); }
          }
        } else {
          this.activeWorkspaceExecutions.set(workspaceKey, remainingWs);
        }
        if (this.activeJobs.get(jobId) === job) this.activeJobs.delete(jobId);
        const { secrets: currentSecrets } = getRunTargetsAndSecrets();
        const finishedAt = Date.now();
        const rawToolCalls = Array.isArray(msgToolCalls) ? this.sanitizeToolCalls(msgToolCalls, currentSecrets) : this.sanitizeToolCalls([...executionCalls.values()], currentSecrets), errorText = err ? formatError(err, currentSecrets) : undefined;
        const toolCalls = err ? rawToolCalls.map((call) => call.status === "running" ? { ...call, status: "aborted" as const } : call) : rawToolCalls;
        if (!job.backgrounded) {
          try { this.onToolEvent?.({ sessionID: cap.sessionID, executionId, event: "detach", ...(errorText ? { error: errorText } : {}) }); } catch {}
        }
        this.recentExecutions.push({ sessionID: cap.sessionID, startedAt, finishedAt, ok: !err, durationMs: Math.max(0, finishedAt - startedAt), toolCalls, ...(errorText ? { error: errorText } : {}) });
        while (this.recentExecutions.length > 10) this.recentExecutions.shift();
        this.activeCallsByExecution.delete(executionId); this.releaseExecutionSlot();
        let returnedToPool = false;
        if (cleanDone && reusable && !err && !job.backgrounded) {
          returnedToPool = this.returnWarmWorker(workspaceRoot, nodeBinary, child, workerSpawnedAt, workerSpawnSeq);
        }
        if (remainingWs <= 0) this.scheduleWarmWorker(workspaceRoot, nodeBinary);
        if (!returnedToPool) {
          child.on("error", () => {});
          child.stdin.on("error", () => {});
          if (!cleanDone || err) { try { if (child.stdin.writable) child.stdin.write('{"type":"abort"}\n'); } catch {} }
          if (cleanDone && !reusable) {
            this.waitForWorkerExit(child, CLEAN_WORKER_EXIT_GRACE_MS);
          } else if (cleanDone && reusable) {
            try { child.stdin.end(); } catch {}
            this.waitForWorkerExit(child, 500);
          } else {
            void this.trackTermination(terminateProcessTree(child, 0));
          }
        }
        if (job.backgrounded) {
          const claimed = [...this.jobWaiters].filter((w) => w.sessionID === cap.sessionID && (w.jobId === jobId || w.jobId === undefined));
          if (claimed.length > 0) {
            for (const waiter of claimed) {
              this.jobWaiters.delete(waiter); waiter.cleanup();
              waiter.finish({ jobId, sessionID: cap.sessionID, finishedAt, ok: !err, value, error: err, cancelled, notified: false });
            }
          } else {
            const current = this.server.capabilities.get(cap.sessionID);
            const capabilityActive = !this.server.disposed && current !== undefined && current.token === cap.token;
            let delivered = false;
            if (!suppressed && capabilityActive) delivered = this.deliverBackgroundResult(cap, jobId, err, value, currentSecrets);
            const notified = !suppressed && delivered;
            if (capabilityActive) {
              this.completedJobs.set(jobId, { jobId, sessionID: cap.sessionID, finishedAt, ok: !err, value, error: err, cancelled, notified });
              this.pruneCompletedJobs(finishedAt);
            }
          }
        }
        if (err) rejectCall(err); else resolveCall(value);
      };

      const handoffToBackground = () => {
        if (workerSettled || job.backgrounded) return;
        job.backgrounded = true;
        try { this.onToolEvent?.({ sessionID: cap.sessionID, executionId, event: "detach" }); } catch {}
        if (foregroundTimer) { clearTimeout(foregroundTimer); foregroundTimer = undefined; }
        abortSignal.removeEventListener("abort", onAbort);
        backgroundTimer = setTimeout(() => finish(new Error("Code Mode background execution timed out after " + CODE_MODE_BACKGROUND_TIMEOUT_MS + "ms")), Math.max(1_000, deadlineMs - Date.now()));
        backgroundTimer.unref?.();
        resolveCall({ status: "running", jobId, elapsedMs: Math.max(0, Date.now() - startedAt), message: `Code Mode script is running in the background (jobId: ${jobId}). Call wait({ jobId }) if you have no other work, or wait for the <background-result kind="codemode"> notification when it finishes. Do not poll, sleep, or re-run it.` });
      };

      onAbort = () => { if (!job.backgrounded) finish(new Error("Code Mode execution was cancelled")); };
      if (abortSignal.aborted) onAbort(); else abortSignal.addEventListener("abort", onAbort, { once: true });
      const writeLine = (payload: unknown) => { if (!workerSettled && child.stdin.writable) { try { child.stdin.write(JSON.stringify(payload) + "\n"); } catch {} } };
      const sendMcpValue = (id: number, value: unknown) => {
        try {
          const line = JSON.stringify({ type: "mcp_response", id, ok: true, value });
          if (line.length * 3 > CODE_MODE_MAX_FILE_BYTES && Buffer.byteLength(line, "utf8") > CODE_MODE_MAX_FILE_BYTES) writeLine({ type: "mcp_response", id, ok: false, error: "Proxied MCP tool result exceeded " + CODE_MODE_MAX_FILE_BYTES + "-byte intermediate limit" });
          else if (!workerSettled && child.stdin.writable) child.stdin.write(line + "\n");
        } catch (err) { writeLine({ type: "mcp_response", id, ok: false, error: formatError(err, getRunTargetsAndSecrets().secrets) }); }
      };
      const maxLineBytes = Math.max(CODE_MODE_MAX_FILE_BYTES * 2, 4 * 1024 * 1024);
      const allowExternalPaths = typeof this.openCodeCtx?.permission?.assert === "function";
      const fsPermissionCache = new Map<string, Promise<void>>(), fsMetaCache: ExternalFsRunCache = { boundaries: new Map(), targets: new Map() };
      const stdoutParser = createNdjsonLineParser(
        (line) => {
          let msg: any;
          try { msg = JSON.parse(line); } catch { return; }
          if (workerSettled) return;
          if (!msg || typeof msg !== "object") return;
          if (msg.type === "prepared") {
            prepared = true;
            if (options.background) handoffToBackground();
            return;
          }
          if (msg.type === "tool_event") {
            const record = this.applyToolEvent(executionCalls, msg, getRunTargetsAndSecrets().secrets);
            if (!job.backgrounded && this.onToolEvent && record && typeof msg.callId === "number") {
              try {
                this.onToolEvent({
                  sessionID: cap.sessionID, executionId,
                  event: msg.event === "end" ? "end" : "start",
                  callId: msg.callId, tool: record.tool, status: record.status, input: record.input,
                  ...(record.durationMs !== undefined ? { durationMs: record.durationMs } : {}),
                  ...(record.error !== undefined ? { error: record.error } : {}),
                });
              } catch {}
            }
            return;
          }
          if (msg.type === "done") {
            if (msg.ok) return finish(undefined, msg.output, msg.toolCalls, true, msg.reusable === true);
            const failure = isPlainObject(msg.diagnostic) && typeof msg.diagnostic.kind === "string" ? this.buildWorkerDiagnostic(msg, getRunTargetsAndSecrets().secrets) : new Error(typeof msg.error === "string" ? msg.error : "Code Mode execution failed");
            return finish(failure, undefined, msg.toolCalls, true, msg.reusable === true);
          }
          const runEnv = msg.type === "mcp_search" || msg.type === "mcp_call" ? getRunTargetsAndSecrets() : undefined;
          const rpcCall = msg.type === "mcp_search"
            ? this.handleProxiedSearch(msg, deadlineMs, runEnv!.targets, runEnv!.secrets, Boolean(this.isReadOnlySession?.(cap.sessionID)), jobAbort.signal)
            : msg.type === "mcp_call"
              ? this.handleProxiedCall(cap, msg, deadlineMs, jobAbort.signal, runEnv!.targets, runEnv!.secrets)
              : msg.type === "fs_permission"
                ? this.handleExternalPathPermission(cap, msg, jobAbort.signal, fsPermissionCache, fsMetaCache)
                : undefined;
          if (rpcCall && typeof msg.id === "number") void rpcCall.then((val) => sendMcpValue(msg.id, val), (err) => writeLine({ type: "mcp_response", id: msg.id, ok: false, ...(err instanceof TypeError ? { kind: "InvalidToolInput" } : {}), error: formatError(err, getRunTargetsAndSecrets().secrets) }));
        },
        { maxBytes: maxLineBytes, onOverflow: () => finish(new Error("Code Mode worker output exceeded the " + maxLineBytes + "-byte line limit")) },
      );
      const onStdinError = () => {};
      const onStderrData = (c: Buffer) => { stderrTail = (stderrTail + c.toString("utf8")).slice(-4_000); };
      const onStdoutData = (c: Buffer) => stdoutParser.push(c);
      const onChildError = (err: Error) => finish(new Error("Code Mode worker error: " + formatError(err)));
      const onChildExit = (code: number | null, signal: NodeJS.Signals | null) => { const tail = summarizeProcessStderr(stderrTail); finish(new Error("Code Mode worker exited without a result (code=" + code + ", signal=" + signal + ")" + (tail ? ": " + tail : ""))); };
      child.stdin.on("error", onStdinError);
      child.stderr.on("data", onStderrData);
      child.stdout.on("data", onStdoutData);
      child.on("error", onChildError);
      child.on("exit", onChildExit);
      detachWorkerListeners = () => { child.stdin.off("error", onStdinError); child.stderr.off("data", onStderrData); child.stdout.off("data", onStdoutData); child.off("error", onChildError); child.off("exit", onChildExit); };
      if (child.exitCode !== null || child.signalCode !== null) return finish(new Error("Code Mode worker exited before starting"));
      writeLine({ type: "run", code, mcpServerNames, bareMcpToolNames, sessionID: cap.sessionID, keepAlive: true, allowExternalPaths });
      if (options.background) {
        foregroundTimer = setTimeout(() => {
          if (!prepared) finish(new Error("Code Mode worker timed out before preparing script"));
          else handoffToBackground();
        }, options.foregroundTimeoutMs);
        foregroundTimer.unref?.();
      } else {
        foregroundTimer = setTimeout(handoffToBackground, options.foregroundTimeoutMs);
        foregroundTimer.unref?.();
      }
    });
  }

  private async handleRpc(cap: SessionCapability, message: any, abortSignal: AbortSignal): Promise<unknown> {
    return dispatchMcpRpc({
      serverName: CODE_MODE_SERVER_NAME, message,
      getInstructions: () => this.getMemoizedInstructionBlock(),
      listTools: () => [this.buildToolDefinition(this.getProxiedMcpNames()), this.buildWaitToolDefinition(), this.buildCancelToolDefinition()],
      callTool: async (toolName, args) => {
        let cachedSecrets: readonly string[] | undefined;
        const getSecrets = () => (cachedSecrets ??= this.collectProxiedEnvSecrets());
        if (toolName === CODE_MODE_CANCEL_TOOL_NAME) {
          if (!isPlainObject(args)) throw new RpcError(-32602, "tool arguments must be an object");
          const jobId = nonEmptyStr(args.jobId);
          if (!jobId) throw new RpcError(-32602, "jobId must be a non-empty string");
          const job = this.activeJobs.get(jobId);
          if (!job || job.sessionID !== cap.sessionID) throw new RpcError(-32602, `Code Mode background job not found: ${jobId}`);
          if (!job.backgrounded) throw new RpcError(-32602, `Code Mode job is still running in the foreground: ${jobId}`);
          job.cancel();
          return this.formatToolResult({ jobId, cancelled: true }, false, getSecrets());
        }
        if (toolName === CODE_MODE_WAIT_TOOL_NAME) {
          if (!isPlainObject(args)) throw new RpcError(-32602, "tool arguments must be an object");
          let jobId: string | undefined;
          if (args.jobId !== undefined) {
            jobId = nonEmptyStr(args.jobId);
            if (!jobId) throw new RpcError(-32602, "jobId must be a non-empty string");
          }
          let timeoutMs = CODE_MODE_DEFAULT_WAIT_MS;
          if (args.timeoutMs !== undefined) {
            if (typeof args.timeoutMs !== "number" || !Number.isInteger(args.timeoutMs) || args.timeoutMs <= 0) throw new RpcError(-32602, "timeoutMs must be a positive integer");
            timeoutMs = Math.min(CODE_MODE_MAX_WAIT_MS, args.timeoutMs);
          }
          if (jobId !== undefined) {
            const job = this.activeJobs.get(jobId);
            if (!job || job.sessionID !== cap.sessionID) {
              this.pruneCompletedJobs();
              const completed = this.completedJobs.get(jobId);
              if (completed && completed.sessionID === cap.sessionID) {
                this.completedJobs.delete(jobId);
                return this.formatCompletedJobResult(completed, getSecrets());
              }
              throw new RpcError(-32602, `Code Mode background job not found: ${jobId}`);
            }
            if (!job.backgrounded) throw new RpcError(-32602, `Code Mode job is still running in the foreground: ${jobId}`);
          } else {
            const activeBackgroundJobs = [...this.activeJobs.values()].filter((j) => j.sessionID === cap.sessionID && j.backgrounded);
            if (activeBackgroundJobs.length === 0) return this.formatToolResult({ status: "idle", message: "No active background Code Mode jobs for this session." }, false, getSecrets());
          }
          let completed: CompletedCodeModeJob | undefined;
          try { completed = await this.waitForBackgroundJob(cap, jobId, timeoutMs, abortSignal); }
          catch (error) { return this.formatToolResult(this.buildExecutionErrorPayload(error, getSecrets()), true, getSecrets()); }
          if (!completed) return this.formatToolResult({ status: "running", timedOut: true, ...(jobId ? { jobId } : {}), activeJobIds: [...this.activeJobs].filter(([, j]) => j.sessionID === cap.sessionID && j.backgrounded).map(([id]) => id), message: "Background Code Mode job is still running. It will notify via <background-result kind=\"codemode\"> when it finishes." }, false, getSecrets());
          return this.formatCompletedJobResult(completed, getSecrets());
        }
        if (toolName !== CODE_MODE_TOOL_NAME) throw new RpcError(-32602, `Unknown tool: ${toolName}`);
        if (!isPlainObject(args)) throw new RpcError(-32602, "tool arguments must be an object");
        if (typeof args.code !== "string") throw new RpcError(-32602, "code must be a string");
        let foregroundTimeoutMs = CODE_MODE_TIMEOUT_MS;
        if (args.timeout !== undefined) {
          if (typeof args.timeout !== "number" || !Number.isInteger(args.timeout) || args.timeout <= 0) throw new RpcError(-32602, "timeout must be a positive integer");
          foregroundTimeoutMs = Math.min(CODE_MODE_MAX_FOREGROUND_TIMEOUT_MS, Math.max(1_000, args.timeout));
        }
        if (args.background !== undefined && typeof args.background !== "boolean") throw new RpcError(-32602, "background must be a boolean");
        const background = args.background === true;
        try { return this.formatToolResult(await this.runInWorker(cap, args.code, abortSignal, { foregroundTimeoutMs, background }), false, getSecrets()); }
        catch (error) { return this.formatToolResult(this.buildExecutionErrorPayload(error, getSecrets()), true, getSecrets()); }
      },
    });
  }
}
