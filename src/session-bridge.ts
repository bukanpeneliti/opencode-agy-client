import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  APICallError,
  type LanguageModelV3,
  type LanguageModelV3CallOptions,
  type LanguageModelV3FinishReason,
  type LanguageModelV3GenerateResult,
  type LanguageModelV3StreamResult,
} from "@ai-sdk/provider";
import {
  AcpProcess,
  FALLBACK_MODELS,
  buildModelCatalog,
  resolveAcpModelTarget,
  type AcpDiscoveredModel,
  type AcpElicitationOutcome,
  type AcpElicitationRequestParams,
  type AcpPermissionOutcome,
  type AcpPermissionRequestParams,
  type AcpProcessOptions,
  type AcpPromptResult,
  type AcpSessionUpdate,
} from "./acp-client.js";
import { AgyNotFoundError, getLastSeenAgyQuota, isKnownAcpAuthMethod, resolveAgyBinaryDiagnostic, resolveAuthMethodDetailed, scrubSecrets, type AgyBinaryDiagnostic, type AgyQuotaBucket } from "./binary.js";
import { buildForwardedMcpServers, normalizeCodeModeOptions, type AcpMcpServer, type CodeModeOptions, type McpForwardOptions } from "./code-mode-config.js";
import { CodeModeHost } from "./code-mode-host.js";
import { isPathInsideRoot, isSensitiveRelativePath, isSensitiveResource } from "./security.mjs";
import {
  WorktreeBridgeHost,
  WORKTREE_TOOL_CREATE,
  WORKTREE_TOOL_LIST,
  WORKTREE_TOOL_REMOVE,
  WORKTREE_TOOL_SESSION_MOVE,
  buildOpenCodeWorktreeInstructionBlock,
  isOpenCodeWorktreeToolName,
} from "./worktree-bridge.js";
import {
  SkillBridgeHost,
  buildOpenCodeSkillsInstructionBlock,
  hasManualOpenCodeSkills,
  isOpenCodeSkillToolName,
  normalizeSkillId,
  resolveOpenCodeSkills,
  type OpenCodeSkillApi,
  type OpenCodeSkillEntry,
  type ResolvedOpenCodeSkill,
} from "./skill-bridge.js";
import type { AgyBlockState } from "./rpc.js";
import type { SubagentBroker } from "./subagent-broker.js";
import {
  ACP_PROVIDER_ID,
  ACP_STREAM_API_ERROR_NOTICE_PATTERN,
  ACP_STREAM_UNKNOWN_MODEL_KEY_PATTERN,
  ACP_STREAM_WARNING_RATE_LIMIT_PATTERN,
  ACP_UNKNOWN_MODEL_KEY_HINT,
  API_ERROR_ABORT_PATTERN,
  buildPlainTextHandoffBlock,
  buildThinPromptBlocks,
  capSubagentBackgroundResults,
  classifyQuotaError,
  defaultContextLimitForModel,
  decideHistorySync,
  extractPriorPromptMessages,
  extractTrailingUserMessages,
  fingerprintPromptGroups,
  formatCooldownDuration,
  hasNonAcpAssistantHistory,
  isGlobalBreakerError,
  isOrchestratorModel,
  isTosDisabledError,
  parseQuotaRetrySeconds,
  PLUGIN_VERSION,
  quotaBucketForModel,
  sliceDeltaMessages,
  type HistoryCheckpoint,
  type QuotaBucket,
  type QuotaErrorClassification,
  type QuotaErrorKind,
} from "./prompt-guard.js";

export interface BridgeStorage {
  get(key: string): Promise<any>;
  set(key: string, value: any): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface BridgeContext {
  readonly location: { readonly directory: string; readonly project?: { readonly id: string } };
  readonly storage: BridgeStorage;
  readonly session: {
    get(input: { readonly sessionID: string }): Promise<any>;
    update?(input: { readonly sessionID: string; readonly title?: string }): Promise<any>;
    context?(input: { readonly sessionID: string }): Promise<ReadonlyArray<any>>;
    move?(input: { readonly sessionID: string; readonly directory: string; readonly delivery?: "steer" | "queue" }): Promise<void>;
    synthetic?(input: {
      readonly sessionID: string;
      readonly text: string;
      readonly description?: string;
      readonly resume?: boolean;
      readonly delivery?: "steer" | "queue";
    }): Promise<unknown>;
    wait?(input: { readonly sessionID: string }): Promise<unknown>;
    form?: {
      create(input: {
        readonly sessionID: string;
        readonly title: string;
        readonly fields: readonly any[];
        readonly metadata?: Record<string, unknown>;
      }): Promise<any>;
      get?(input: { readonly sessionID: string; readonly formID: string }): Promise<any>;
      cancel?(input: { readonly sessionID: string; readonly formID: string }): Promise<any>;
    };
  };
  readonly permission: {
    assert(input: {
      readonly sessionID: string;
      readonly agent?: string;
      readonly action: string;
      readonly resources: readonly string[];
      readonly save?: readonly string[];
      readonly metadata?: Record<string, unknown>;
    }): Promise<void>;
    list?(input: { readonly sessionID: string }): Promise<ReadonlyArray<any>>;
    reply?(input: { readonly sessionID: string; readonly requestID: string; readonly decision: "once" | "always" | "reject"; readonly message?: string }): Promise<void>;
  };
  readonly provider: {
    reload(): Promise<void>;
    list?(input?: { readonly location?: { readonly directory?: string } }): Promise<any>;
  };
  readonly model?: {
    list?(input?: { readonly location?: { readonly directory?: string }; readonly types?: ReadonlyArray<string> }): Promise<any>;
    default?(input?: { readonly location?: { readonly directory?: string } }): Promise<any>;
  };
  readonly worktree?: {
    list?(input: { readonly projectID: string }): Promise<any>;
    create?(input: {
      readonly projectID: string;
      readonly name?: string;
      readonly branch?: string;
      readonly from?: string;
      readonly directory?: string;
    }): Promise<any>;
    remove?(input: { readonly projectID: string; readonly directory: string; readonly force: boolean }): Promise<void>;
  };
  readonly integration?: {
    readonly connect?: {
      external?(input: {
        readonly integrationID: string;
        readonly methodID: string;
        readonly label?: string;
      }): Promise<void>;
    };
    readonly connection?: {
      active?(integrationID: string): Promise<any>;
      resolve?(connection: any): Promise<any>;
      status?(input: {
        readonly integrationID: string;
        readonly connection: any;
        readonly status?: { readonly status: "needs_auth"; readonly message?: string; readonly url?: string };
      }): Promise<void>;
    };
  };
  readonly agent?: {
    get?(input: { readonly agentID: string; readonly location?: { readonly directory: string } }): Promise<any>;
  };
  readonly websearch?: {
    providers?(input?: { readonly location?: { readonly directory?: string } }): Promise<any>;
    query?(
      input: { readonly location?: { readonly directory?: string }; readonly query: string; readonly providerID?: string },
      requestOptions?: { readonly signal?: AbortSignal },
    ): Promise<any>;
  };
  readonly skill?: OpenCodeSkillApi;
}

/** Resolved auth for the ACP bridge, from an OpenCode connection or fallback sources. */
export interface ResolvedBridgeAuth {
  readonly method?: string;
  readonly source: "connection" | "option" | "environment" | "cached-login";
  readonly apiKey?: string;
  readonly identity: string;
  readonly connection?: any;
  readonly connectionLabel?: string;
  readonly warning?: string;
}

/** Model and version metadata returned by an ACP catalog/health probe. */
export interface AgyProbeResult {
  readonly agentVersion?: string;
  readonly models?: unknown;
  readonly configOptions?: unknown;
}

/** Inputs passed to the ACP catalog/health probe runner. */
export interface AgyProbeInput {
  readonly cwd: string;
  readonly auth: ResolvedBridgeAuth;
  readonly binaryPath: string;
  readonly signal: AbortSignal;
}

/** Injectable runner for probing `agy acp` catalog and auth health. */
export type AgyProbeRunner = (input: AgyProbeInput) => Promise<AgyProbeResult | undefined>;

/** Outcome reported by a serialized catalog/health probe attempt. */
export interface AgyProbeOutcome {
  readonly status: "ok" | "skipped" | "error";
  readonly reason?: string;
}

export interface AgyBridgeOptions {
  readonly authMethod?: string;
  readonly codeMode?: CodeModeOptions;
  readonly mcpForward?: McpForwardOptions;
  readonly getOpenCodeMcpServers?: () => ReadonlyArray<readonly [string, any]>;
  readonly isWebsearchDisabled?: () => boolean;
  readonly refreshWebsearchDisabled?: () => Promise<boolean>;
  readonly needsWebsearchRefresh?: () => boolean;
  readonly subagentBroker?: SubagentBroker;
  readonly subagentWarning?: string;
  readonly skills?: boolean;
  readonly worktrees?: boolean;
  readonly disableHandover?: boolean;
  readonly resolveSessionProviderID?: (sessionID: string) => Promise<string | undefined>;
  readonly probeRunner?: AgyProbeRunner;
  readonly resolveBinaryDiagnostic?: () => AgyBinaryDiagnostic;
  readonly onBlockStateChanged?: (state: AgyBlockState) => void;
}

/** Status snapshot of the loopback quota bridge, without credentials. */
export interface QuotaBridgeStatusInfo {
  readonly enabled: boolean;
  readonly active: boolean;
  readonly port?: number;
  readonly url?: string;
  readonly requestedPort?: number;
  readonly fallback?: boolean;
}

interface PermissionWaitLogEntry {
  readonly tool: string;
  readonly durationMs: number;
  readonly outcome: "allowed" | "denied" | "cancelled";
}

export interface ResolvedQuestionItem {
  readonly question: string;
  readonly answers: readonly string[];
}

interface ResolvedQuestionResult {
  readonly action: "accept" | "cancel";
  readonly items: readonly ResolvedQuestionItem[];
}

interface ActiveNativeToolState {
  readonly displayName: string;
  readonly isCodeMode: boolean;
  title?: string;
  readonly rawQuestions?: readonly string[];
  readonly chunks: string[];
  chunkChars: number;
  readonly startedAt: number;
  lastHeartbeatAt?: number;
}

interface ActiveTurn {
  readonly modelID: string;
  controller?: ReadableStreamDefaultController<any>;
  controllerCleanup?: () => void;
  openTextId?: string;
  openReasoningId?: string;
  partSeq: number;
  readonly activeNativeTools: Map<string, ActiveNativeToolState>;
  readonly emittedStepCallIds: Set<string>;
  readonly pendingStepCallIds: Set<string>;
  readonly resolvedQuestionsByCallId: Map<string, ResolvedQuestionResult>;
  readonly resolvedQuestionQueue: Array<{ readonly callId?: string; readonly resolved: ResolvedQuestionResult }>;
  hasStreamedContent: boolean;
  trimNextTextLeadingNewlines?: boolean;
  promptPromise?: Promise<void>;
  heartbeatTimer?: ReturnType<typeof setInterval>;
  promptInFlight?: boolean;
  queueAbortController?: AbortController;
  releaseTurnSlot?: () => void;
  cancelled?: boolean;
  cancelReason?: string;
  abortedOnApiError?: boolean;
  submittedCheckpoints?: readonly HistoryCheckpoint[];
  historySaved?: boolean;
  skipHistorySave?: boolean;
  promptResult?: AcpPromptResult;
  contextUsed?: number;
}

interface BridgeSession {
  readonly sessionID: string;
  cwd: string;
  agent: string;
  agentExplicit?: boolean;
  lastActivityAt: number;
  acpSessionId?: string;
  proc?: AcpProcess;
  authIdentity?: string;
  lastModelId?: string;
  pendingModelId?: string;
  hasConfigModelOption?: boolean;
  subagentAttached?: boolean;
  subagentOmittedForCatalog?: boolean;
  subagentAgent?: string;
  skillBridgeDesired?: boolean;
  skillBridgeAttached?: boolean;
  worktreeBridgeAttached?: boolean;
  hasPluginHostedMcp?: boolean;
  lastMcpSignature?: string;
  injectedAgentInstructions?: string;
  openCodeInstructions?: string;
  openCodeSkills?: readonly OpenCodeSkillEntry[];
  resolvedOpenCodeSkills?: readonly ResolvedOpenCodeSkill[];
  injectedOpenCodeInstructionsHash?: string;
  openCodeDate?: string;
  lastOpenCodeDate?: string;
  bufferedBackgroundResults?: string[];
  batchFlushTimer?: ReturnType<typeof setTimeout>;
  pendingBatchFlush?: boolean;
  availableCommands?: ReadonlySet<string>;
  supportsEmbeddedContext?: boolean;
  supportsImage?: boolean;
  lastError: string | null;
  lastTitleSent?: string;
  lastAcpTitle?: string;
  pendingTitleUpdate?: string;
  lastAutoTitle?: string;
  userRenamedTitle?: string;
  resumeFallbackWarning?: string;
  revertStaged?: boolean;
  pendingRevertCommitAck?: boolean;
  historyCheckpoints?: readonly HistoryCheckpoint[];
  historyInterrupted?: boolean;
  compactCapture?: string[];
  activeTurn?: ActiveTurn;
  startLock?: Promise<void>;
  cancelWaitLock?: Promise<void>;
  deleted?: boolean;
  lastContextUsed?: number;
  lastContextSize?: number;
  lastSteps?: readonly NormalizedStep[];
  lastStepsSignature?: string;
  permissionWaits?: PermissionWaitLogEntry[];
}

type CooldownBucket = QuotaBucket | "global";

interface CooldownEntry {
  readonly until: number;
  readonly reason: string;
  readonly kind?: QuotaErrorKind;
  readonly retrySeconds?: number;
}

export const COOLDOWN_MIN_MS = 60_000;
export const COOLDOWN_MAX_MS = 24 * 60 * 60 * 1000;

function isQuotaErrorKind(value: unknown): value is QuotaErrorKind {
  return value === "unavailable" || value === "allowance" || value === "burst";
}

function formatQuotaHaltedPrefix(options: {
  readonly bucket: QuotaBucket;
  readonly fromStreamNotice: boolean;
  readonly classification: QuotaErrorClassification;
  readonly cooldownSec: number;
}): string {
  const { bucket, fromStreamNotice, classification, cooldownSec } = options;
  const cooldownText = formatCooldownDuration(cooldownSec);
  const verb = fromStreamNotice ? "Antigravity halted this turn" : "Antigravity halted";
  if (classification.kind === "unavailable") {
    return `${verb}: model unavailable or zero quota on the ${bucket} bucket (${cooldownText} cooldown). Switch to another model or configure an API key via /connect:`;
  }
  if (classification.kind === "allowance") {
    if (classification.retrySeconds !== undefined) {
      const resetText = formatCooldownDuration(classification.retrySeconds);
      const timing =
        resetText === cooldownText
          ? `resets in ${resetText}`
          : `resets in ${resetText}; ${cooldownText} cooldown`;
      return `${verb} on a ${bucket} quota limit (${timing}). Switch to a model in another quota bucket or switch credentials via /connect:`;
    }
    return `${verb} on a ${bucket} quota limit (${cooldownText} cooldown). Switch to a model in another quota bucket or wait for the quota window to reset:`;
  }
  if (classification.retrySeconds !== undefined) {
    const retryText = formatCooldownDuration(classification.retrySeconds);
    const timing =
      retryText === cooldownText
        ? `${cooldownText} cooldown`
        : `${cooldownText} cooldown; upstream retry in ${retryText}`;
    return `${verb} on a ${bucket} rate limit (${timing}):`;
  }
  return `${verb} on a ${bucket} rate limit (${cooldownText} cooldown):`;
}

function formatCircuitOpenMessage(
  cooldown: CooldownEntry & { readonly bucket: CooldownBucket },
  nowMs = Date.now(),
): string {
  const remainingText = formatCooldownDuration(Math.max(1, Math.ceil((cooldown.until - nowMs) / 1000)));
  if (cooldown.bucket === "global") {
    return `Antigravity global cooldown active (${remainingText} remaining) after upstream API error (${cooldown.reason}).`;
  }
  if (cooldown.kind === "unavailable") {
    return `Antigravity ${cooldown.bucket} cooldown active (${remainingText} remaining): model unavailable or zero quota (${cooldown.reason}). Switch to another model or configure an API key via /connect.`;
  }
  if (cooldown.kind === "allowance") {
    const cappedSuffix =
      cooldown.retrySeconds !== undefined && cooldown.retrySeconds > COOLDOWN_MAX_MS / 1000
        ? `; upstream reset ${formatCooldownDuration(cooldown.retrySeconds)}`
        : "";
    return `Antigravity ${cooldown.bucket} quota cooldown active (${remainingText} remaining${cappedSuffix}) after upstream error (${cooldown.reason}). Switch to a model in another quota bucket or switch credentials via /connect.`;
  }
  return `Antigravity ${cooldown.bucket} cooldown active (${remainingText} remaining) after upstream API error (${cooldown.reason}).`;
}

const STORAGE_KEY_PREFIX = "opencode-agy-client:session:";
const TITLE_STORAGE_KEY_PREFIX = "opencode-agy-client:title:";
const AGENT_STORAGE_KEY_PREFIX = "opencode-agy-client:agent:";
const INSTRUCTIONS_STORAGE_KEY_PREFIX = "opencode-agy-client:instructions:";
const DATE_STORAGE_KEY_PREFIX = "opencode-agy-client:date:";
const HISTORY_STORAGE_KEY_PREFIX = "opencode-agy-client:history:";
const CATALOG_STORAGE_KEY = "opencode-agy-client:catalog:v1";
const INTEGRATION_MIGRATED_STORAGE_KEY = "opencode-agy-client:integration-migrated:v1";
const COOLDOWN_STORAGE_KEY = "opencode-agy-client:cooldowns:v1";
const INTERRUPTED_TURNS_STORAGE_KEY = "opencode-agy-client:interrupted-turns";
const RELOAD_RESUME_TTL_MS = 60_000;
const BATCH_COALESCE_MAX_WAIT_MS = 120_000;
const BATCH_FLUSH_MARKER = "[opencode-agy-client:batch-flush]";
const REVERSE_REQUEST_TIMEOUT_MS = 5 * 60_000;
const MAX_CONCURRENT_ACP_TURNS = 3;
const TOOL_HEARTBEAT_FIRST_MS = 60_000;
const TOOL_HEARTBEAT_INTERVAL_MS = 60_000;
const TOOL_HEARTBEAT_CHECK_MS = 15_000;
const PERMISSION_WAIT_LOG_MAX = 50;
const PERMISSION_WAIT_PERSIST_MIN_MS = 1_000;
const PERMISSION_WAIT_PART_MIN_MS = 30_000;
const PERMISSION_WAIT_STORAGE_KEY_PREFIX = "opencode-agy-client:permission-waits:";
const AGENT_SYSTEM_MODES = new Set(["primary", "subagent", "all"]);
const ANTIGRAVITY_DOCS_URL = "https://antigravity.google/docs/faq";
const ANTIGRAVITY_TERMS_URL = "https://antigravity.google/terms";
const GEMINI_API_KEY_URL = "https://aistudio.google.com/apikey";

export const RELOAD_HANDOVER_MS = 10_000;

interface ParkedProcessEntry {
  readonly sessionID: string;
  readonly proc: AcpProcess;
  readonly cwd: string;
  readonly authIdentity?: string;
  readonly lastContextUsed?: number;
  readonly lastActiveAt: number;
  readonly mcpSignature?: string;
}

const computeMcpServersSignature = (servers: readonly AcpMcpServer[]): string =>
  createHash("sha256").update(JSON.stringify(servers)).digest("hex");

interface HandoverEntry {
  readonly entries: ParkedProcessEntry[];
  timer?: ReturnType<typeof setTimeout>;
  readonly dispose: () => Promise<void>;
}

// Idle, healthy ACP processes outlive a plugin reload so the next bridge can adopt them
// instead of cold-spawning `agy acp`. A module-level registry is required because a reload
// builds a fresh bridge instance in the same process.
const handoverRegistry = new Map<string, HandoverEntry>();

const canonicalPathForCompare = (dir: string): string => {
  const resolved = path.resolve(dir);
  let canonical = resolved;
  try {
    canonical = fs.realpathSync.native(resolved);
  } catch {}
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
};

const handoverLocationKey = (dir: string): string => canonicalPathForCompare(dir);

/** Returns true when `dir` equals or sits inside the OS temporary directory (`os.tmpdir()`). */
export function isTempDirectory(dir: string | undefined): boolean {
  if (typeof dir !== "string" || !dir.trim()) return false;
  const tmpRoot = canonicalPathForCompare(os.tmpdir());
  const target = canonicalPathForCompare(dir.trim());
  const rel = path.relative(tmpRoot, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function registerHandover(locationKey: string, entries: ParkedProcessEntry[]): void {
  const prior = handoverRegistry.get(locationKey);
  handoverRegistry.delete(locationKey);
  if (prior) void prior.dispose();
  const entry: HandoverEntry = {
    entries,
    dispose: async () => {
      if (entry.timer) clearTimeout(entry.timer);
      await Promise.allSettled(entries.map((parked) => parked.proc.dispose()));
    },
  };
  entry.timer = setTimeout(() => {
    if (handoverRegistry.get(locationKey) === entry) handoverRegistry.delete(locationKey);
    void entry.dispose();
  }, RELOAD_HANDOVER_MS);
  entry.timer.unref?.();
  handoverRegistry.set(locationKey, entry);
}

/** Disposes any ACP processes parked for `dir` during a plugin reload. */
export async function clearReloadHandoverForLocation(dir: string): Promise<void> {
  if (!dir.trim()) return;
  const locationKey = handoverLocationKey(dir);
  const entry = handoverRegistry.get(locationKey);
  if (!entry) return;
  handoverRegistry.delete(locationKey);
  await entry.dispose();
}

/** Disposes every ACP process parked for a plugin reload and clears the registry. */
export async function clearReloadHandoverRegistry(): Promise<void> {
  const entries = [...handoverRegistry.values()];
  handoverRegistry.clear();
  await Promise.allSettled(entries.map((entry) => entry.dispose()));
}

export interface PersistedHistoryCheckpoints {
  readonly checkpoints: readonly HistoryCheckpoint[];
  readonly interrupted: boolean;
}

function parseHistoryCheckpointEntries(raw: unknown): HistoryCheckpoint[] {
  if (!Array.isArray(raw)) return [];
  const out: HistoryCheckpoint[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const hash = (entry as { readonly hash?: unknown }).hash;
    const role = (entry as { readonly role?: unknown }).role;
    if (typeof hash !== "string" || !hash) continue;
    if (role !== "user" && role !== "assistant" && role !== "tool") continue;
    out.push({ hash, role });
    if (out.length >= 512) break;
  }
  return out;
}

export function parseHistoryCheckpoints(raw: unknown): PersistedHistoryCheckpoints {
  if (Array.isArray(raw)) {
    return { checkpoints: parseHistoryCheckpointEntries(raw), interrupted: false };
  }
  if (raw && typeof raw === "object") {
    const obj = raw as { readonly checkpoints?: unknown; readonly interrupted?: unknown };
    const checkpoints = parseHistoryCheckpointEntries(obj.checkpoints);
    return { checkpoints, interrupted: checkpoints.length > 0 && obj.interrupted === true };
  }
  return { checkpoints: [], interrupted: false };
}

export type UnifiedFinishReason = "stop" | "length" | "content-filter" | "error" | "other";

const OPEN_CODE_INSTRUCTIONS_MAX_CHARS = 32_000;
const SKIPPED_CORE_INSTRUCTIONS = new Set([
  "core/date",
  "core/environment",
  "core/codemode",
  "core/codemode-agents",
  "core/mcp-guidance",
  "core/skill-guidance",
  "core/secrets",
]);
const FILE_BACKED_CORE_INSTRUCTIONS = new Set(["core/instructions", "core/cwd-instructions"]);
const INSTRUCTIONS_FROM_PREFIX = "Instructions from: ";
const INSTRUCTIONS_FROM_SPLIT_RE = /\n\n(?=Instructions from: )/;
const ALWAYS_ON_RULE_TRIGGER_RE = /^\s*trigger\s*:\s*["']?always_on["']?\s*$/im;

function isAlwaysOnNativeRuleFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(Math.min(stat.size, 2048));
      const read = fs.readSync(fd, buf, 0, buf.length, 0);
      const head = buf.subarray(0, read).toString("utf8").replace(/^\uFEFF/, "");
      const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(head);
      if (!frontmatter) return true;
      return ALWAYS_ON_RULE_TRIGGER_RE.test(frontmatter[1]);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function collectAlwaysOnRuleDir(dirPath: string, out: Set<string>): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.name.toLowerCase().endsWith(".md")) continue;
    const full = path.join(dirPath, entry.name);
    if (isAlwaysOnNativeRuleFile(full)) out.add(canonicalPathForCompare(full));
  }
}

function addExistingRuleFile(filePath: string, out: Set<string>): void {
  try {
    if (fs.statSync(filePath).isFile()) out.add(canonicalPathForCompare(filePath));
  } catch {}
}

function collectWorkspaceRuleDirs(cwd: string): string[] {
  const start = path.resolve(cwd);
  const visited: string[] = [];
  let current = start;
  for (;;) {
    visited.push(current);
    if (fs.existsSync(path.join(current, ".git"))) return visited;
    const parent = path.dirname(current);
    if (parent === current) return [start];
    current = parent;
  }
}

/** Collects canonical paths of always-on rule files Antigravity natively discovers for `cwd` and `homeDir`. */
export function collectAntigravityNativeRulePaths(options?: { readonly cwd?: string; readonly homeDir?: string }): ReadonlySet<string> {
  const out = new Set<string>();
  const cwd = typeof options?.cwd === "string" && options.cwd.trim() ? options.cwd.trim() : undefined;
  if (cwd) {
    for (const dir of collectWorkspaceRuleDirs(cwd)) {
      addExistingRuleFile(path.join(dir, "AGENTS.md"), out);
      addExistingRuleFile(path.join(dir, "GEMINI.md"), out);
      addExistingRuleFile(path.join(dir, ".agents", "AGENTS.md"), out);
      addExistingRuleFile(path.join(dir, ".agents", "GEMINI.md"), out);
      collectAlwaysOnRuleDir(path.join(dir, ".agents", "rules"), out);
      collectAlwaysOnRuleDir(path.join(dir, ".agent", "rules"), out);
    }
  }
  const homeDir = typeof options?.homeDir === "string" && options.homeDir.trim() ? options.homeDir.trim() : os.homedir();
  if (homeDir) {
    addExistingRuleFile(path.join(homeDir, ".gemini", "AGENTS.md"), out);
    addExistingRuleFile(path.join(homeDir, ".gemini", "GEMINI.md"), out);
    addExistingRuleFile(path.join(homeDir, ".gemini", "config", "AGENTS.md"), out);
    addExistingRuleFile(path.join(homeDir, ".gemini", "config", "GEMINI.md"), out);
    collectAlwaysOnRuleDir(path.join(homeDir, ".gemini", "config", "rules"), out);
  }
  return out;
}

function deduplicateFileBackedInstructions(
  text: string,
  nativeRulePaths: ReadonlySet<string>,
  cwd: string | undefined,
  homeDir: string,
): string {
  if (nativeRulePaths.size === 0 || !text.includes(INSTRUCTIONS_FROM_PREFIX)) return text;
  const kept: string[] = [];
  for (const chunk of text.split(INSTRUCTIONS_FROM_SPLIT_RE)) {
    const trimmedChunk = chunk.trim();
    if (!trimmedChunk) continue;
    const nl = trimmedChunk.indexOf("\n");
    const firstLine = nl === -1 ? trimmedChunk : trimmedChunk.slice(0, nl);
    if (!firstLine.startsWith(INSTRUCTIONS_FROM_PREFIX)) {
      kept.push(trimmedChunk);
      continue;
    }
    const rawPath = firstLine.slice(INSTRUCTIONS_FROM_PREFIX.length).trim();
    if (!rawPath) {
      kept.push(trimmedChunk);
      continue;
    }
    const resolved =
      rawPath.startsWith("~/") || rawPath.startsWith("~\\")
        ? path.join(homeDir, rawPath.slice(2))
        : path.isAbsolute(rawPath)
          ? path.resolve(rawPath)
          : cwd
            ? path.resolve(cwd, rawPath)
            : path.resolve(rawPath);
    if (nativeRulePaths.has(canonicalPathForCompare(resolved))) continue;
    kept.push(trimmedChunk);
  }
  return kept.join("\n\n").trim();
}

/**
 * Extracts the non-core OpenCode system instructions that Antigravity must receive as prompt text.
 *
 * @param system - OpenCode `input.system` value, an array of `SystemPart` objects.
 * @param options - Optional workspace `cwd` and `homeDir` used to deduplicate files Antigravity loads natively.
 * @returns Joined instruction text with dynamic entries before core entries, capped at 32,000 characters, or `undefined` when nothing remains.
 */
export function extractOpenCodeInstructions(
  system: unknown,
  options?: { readonly cwd?: string; readonly homeDir?: string },
): string | undefined {
  if (!Array.isArray(system) || system.length <= 1) return undefined;
  const cwd = typeof options?.cwd === "string" && options.cwd.trim() ? options.cwd.trim() : undefined;
  const homeDir = typeof options?.homeDir === "string" && options.homeDir.trim() ? options.homeDir.trim() : os.homedir();
  let nativeRulePaths: ReadonlySet<string> | undefined;
  const getNativeRulePaths = (): ReadonlySet<string> => {
    nativeRulePaths ??= collectAntigravityNativeRulePaths({ cwd, homeDir });
    return nativeRulePaths;
  };
  const priorityTexts: string[] = [];
  const coreTexts: string[] = [];
  for (const part of system.slice(1) as readonly any[]) {
    const entries = part?.metadata?.experimental?.instructions;
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        const text = typeof entry?.text === "string" ? entry.text.trim() : "";
        if (!text) continue;
        const key = typeof entry?.key === "string" ? entry.key : "";
        if (!key.startsWith("core/")) {
          priorityTexts.push(text);
        } else if (!SKIPPED_CORE_INSTRUCTIONS.has(key)) {
          const filtered = FILE_BACKED_CORE_INSTRUCTIONS.has(key)
            ? deduplicateFileBackedInstructions(text, getNativeRulePaths(), cwd, homeDir)
            : text;
          if (filtered) coreTexts.push(filtered);
        }
      }
    } else if (typeof part?.text === "string" && part.text.trim()) {
      priorityTexts.push(part.text.trim());
    }
  }
  const joined = [...priorityTexts, ...coreTexts].join("\n\n").trim();
  return joined ? joined.slice(0, OPEN_CODE_INSTRUCTIONS_MAX_CHARS) : undefined;
}

const OPEN_CODE_DATE_MAX_CHARS = 120;

/**
 * Extracts the `core/date` OpenCode system entry as a one-line date string.
 *
 * @param system - OpenCode `input.system` value, an array of `SystemPart` objects.
 * @returns Whitespace-collapsed date text capped at 120 characters, or `undefined` when absent.
 */
export function extractOpenCodeDate(system: unknown): string | undefined {
  if (!Array.isArray(system) || system.length <= 1) return undefined;
  for (const part of system.slice(1) as readonly any[]) {
    const entries = part?.metadata?.experimental?.instructions;
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (entry?.key !== "core/date") continue;
      const text = typeof entry?.text === "string" ? entry.text.replace(/\s+/g, " ").trim().slice(0, OPEN_CODE_DATE_MAX_CHARS) : "";
      if (text) return text;
    }
  }
  return undefined;
}

/**
 * Formats the one-line notice sent when the OpenCode date changes between turns.
 *
 * @param dateText - Extracted `core/date` text.
 * @returns Rollover notice line.
 */
export function formatDateRolloverNotice(dateText: string): string {
  return `[Current date updated: ${dateText}]`;
}

export const ACP_API_ERROR_URL = "acp://agy";

export interface AcpApiCallErrorOptions {
  readonly message: string;
  readonly statusCode: number;
  readonly retryAfterSeconds?: number;
  readonly errorCode?: string;
  readonly cause?: unknown;
}

/** Builds a typed non-retryable `@ai-sdk/provider` `APICallError` for hard upstream ACP failures. */
export function createAcpApiCallError(options: AcpApiCallErrorOptions): APICallError {
  const message = scrubSecrets(options.message).trim() || "Antigravity upstream API error";
  const retryAfterSec =
    typeof options.retryAfterSeconds === "number" && Number.isFinite(options.retryAfterSeconds) && options.retryAfterSeconds > 0
      ? Math.ceil(options.retryAfterSeconds)
      : undefined;
  const responseHeaders: Record<string, string> = {
    "content-type": "application/json",
    ...(retryAfterSec !== undefined ? { "retry-after": String(retryAfterSec) } : {}),
  };
  const errorPayload: Record<string, unknown> = {
    message,
    ...(options.errorCode ? { code: options.errorCode } : {}),
  };
  return new APICallError({
    message,
    url: ACP_API_ERROR_URL,
    requestBodyValues: {},
    statusCode: options.statusCode,
    responseHeaders,
    responseBody: JSON.stringify({ error: errorPayload }),
    isRetryable: false,
    ...(options.cause !== undefined ? { cause: options.cause } : {}),
  });
}

const CONTEXT_OVERFLOW_ERROR_PATTERN =
  /(?:prompt|input)\s+is\s+too\s+long|context[_\s-]?length[_\s-]?exceeded|context\s+window\s+exceeded|exceeds\s+(?:the\s+)?(?:model'?s?\s+)?(?:maximum\s+)?context\s+(?:length|window)|input\s+token\s+count.*exceeds|maximum\s+(?:prompt|context)\s+length|token\s+limit\s+exceeded|model_context_window_exceeded|too\s+many\s+tokens(?!\s*(?:per\s+day)?,\s*please\s+wait)/i;
const PAYLOAD_TOO_LARGE_ERROR_PATTERN =
  /\b413\b|payload\s+too\s+large|request\s+entity\s+too\s+large|request\s+(?:body\s+)?(?:is\s+)?too\s+large/i;
const CONTENT_POLICY_ERROR_PATTERN =
  /content[_\s-]?policy|content[_\s-]?filter|prohibited_content|moderation_blocked|violating our usage policy|blocked by content filtering/i;
const AUTH_ERROR_PATTERN =
  /\b401\b|\bunauthenticated\b|\bunauthorized\b|invalid\s+api\s+key|api_key_invalid|authentication\s+(?:failed|error|required)|invalid\s+credentials|not\s+logged\s+in|login\s+required/i;
const QUOTA_OR_RATE_LIMIT_ERROR_PATTERN =
  /\b429\b|RESOURCE_EXHAUSTED|too\s+many\s+requests|rate[_\s-]?limit|quota\s+(?:exceeded|exhausted|reached)|usage\s+limit\s+reached/i;
const OVERLOADED_ERROR_PATTERN =
  /\b503\b|\b529\b|\bUNAVAILABLE\b|overloaded|at\s+capacity|service\s+unavailable|temporarily\s+unavailable/i;
const TIMEOUT_ERROR_PATTERN =
  /\b504\b|\b408\b|DEADLINE_EXCEEDED|gateway\s+timeout|request\s+timed?\s*out/i;
const INVALID_REQUEST_ERROR_PATTERN =
  /\b400\b|\b404\b|INVALID_ARGUMENT|invalid[_\s-]?request|model[_\s-]?not[_\s-]?found|unknown\s+model\s+key/i;

/** Converts a raw upstream/ACP error into a typed non-retryable `APICallError` with HTTP status classification. */
export function toUpstreamApiCallError(error: unknown): APICallError {
  if (APICallError.isInstance(error)) {
    if (error.isRetryable === false && typeof error.statusCode === "number" && error.statusCode >= 400) {
      return error;
    }
    return new APICallError({
      message: error.message,
      url: error.url || ACP_API_ERROR_URL,
      requestBodyValues: error.requestBodyValues ?? {},
      statusCode: typeof error.statusCode === "number" && error.statusCode >= 400 ? error.statusCode : 500,
      responseHeaders: error.responseHeaders,
      responseBody: error.responseBody,
      isRetryable: false,
      cause: error,
      data: error.data,
    });
  }
  const rawMessage = error instanceof Error ? error.message : String(error ?? "Antigravity upstream API error");
  const cause = error instanceof Error ? error : undefined;
  const retryAfterSeconds = parseQuotaRetrySeconds(rawMessage);

  if (
    CONTEXT_OVERFLOW_ERROR_PATTERN.test(rawMessage) &&
    !/rate[_\s-]?limit|too\s+many\s+requests|throttling\s+error/i.test(rawMessage)
  ) {
    return createAcpApiCallError({
      message: rawMessage,
      statusCode: 400,
      errorCode: "context_length_exceeded",
      cause,
    });
  }
  if (PAYLOAD_TOO_LARGE_ERROR_PATTERN.test(rawMessage)) {
    return createAcpApiCallError({
      message: rawMessage,
      statusCode: 413,
      errorCode: "request_too_large",
      cause,
    });
  }
  if (CONTENT_POLICY_ERROR_PATTERN.test(rawMessage)) {
    return createAcpApiCallError({
      message: rawMessage,
      statusCode: 400,
      errorCode: "content_policy_violation",
      cause,
    });
  }
  if (isGlobalBreakerError(rawMessage) || /\b403\b|\bforbidden\b/i.test(rawMessage)) {
    return createAcpApiCallError({
      message: rawMessage,
      statusCode: 403,
      errorCode: "permission_denied",
      ...(isTosDisabledError(rawMessage) ? {} : { retryAfterSeconds }),
      cause,
    });
  }
  if (AUTH_ERROR_PATTERN.test(rawMessage)) {
    return createAcpApiCallError({
      message: rawMessage,
      statusCode: 401,
      errorCode: "authentication_error",
      cause,
    });
  }
  if (QUOTA_OR_RATE_LIMIT_ERROR_PATTERN.test(rawMessage)) {
    const classification = classifyQuotaError(rawMessage);
    return createAcpApiCallError({
      message: rawMessage,
      statusCode: 429,
      retryAfterSeconds,
      errorCode: classification.kind === "burst" ? "rate_limit_exceeded" : "insufficient_quota",
      cause,
    });
  }
  if (OVERLOADED_ERROR_PATTERN.test(rawMessage)) {
    return createAcpApiCallError({
      message: rawMessage,
      statusCode: /\b529\b/.test(rawMessage) ? 529 : 503,
      retryAfterSeconds,
      errorCode: "overloaded_error",
      cause,
    });
  }
  if (TIMEOUT_ERROR_PATTERN.test(rawMessage)) {
    return createAcpApiCallError({
      message: rawMessage,
      statusCode: /\b408\b/.test(rawMessage) ? 408 : 504,
      errorCode: "server_error",
      cause,
    });
  }
  if (INVALID_REQUEST_ERROR_PATTERN.test(rawMessage)) {
    const isNotFound = /\b404\b|model[_\s-]?not[_\s-]?found|unknown\s+model\s+key/i.test(rawMessage);
    return createAcpApiCallError({
      message: rawMessage,
      statusCode: isNotFound ? 404 : 400,
      errorCode: isNotFound ? "model_not_found" : "invalid_request_error",
      cause,
    });
  }
  const status5xx = /\b(50[0-9])\b/.exec(rawMessage);
  return createAcpApiCallError({
    message: rawMessage,
    statusCode: status5xx ? Number(status5xx[1]) : 500,
    errorCode: "server_error",
    cause,
  });
}

/** Maps an ACP stopReason into an AI SDK v3 unified finish reason while preserving the raw string. */
export function mapAcpStopReason(raw?: string): { readonly unified: UnifiedFinishReason; readonly raw: string } {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return { unified: "stop", raw: "end_turn" };
  switch (trimmed) {
    case "end_turn":
    case "cancelled":
    case "max_turn_requests":
      return { unified: "stop", raw: trimmed };
    case "max_tokens":
      return { unified: "length", raw: trimmed };
    case "refusal":
      return { unified: "content-filter", raw: trimmed };
    case "error":
      return { unified: "error", raw: trimmed };
    default:
      return { unified: "stop", raw: trimmed };
  }
}

interface StoredTitleState {
  readonly acpTitle?: string;
  readonly autoTitle?: string;
  readonly userRenamed?: string;
}
const COOLDOWN_BUCKETS: readonly CooldownBucket[] = ["global", "claude-gpt", "gemini", "other"];
const SESSION_IDLE_TIMEOUT_MS = 15 * 60_000;

const asNum = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

export function buildUsage(raw?: AcpPromptResult["usage"], activeContextUsed?: number) {
  const r = raw as Record<string, unknown> | undefined;
  const rawInput = asNum(r?.inputTokens) ?? asNum(r?.input_tokens);
  const rawOutput = asNum(r?.outputTokens) ?? asNum(r?.output_tokens);
  const rawTotal = asNum(r?.totalTokens) ?? asNum(r?.total_tokens);
  const rawCacheRead = asNum(r?.cachedReadTokens) ?? asNum(r?.cached_read_tokens);
  const rawCacheWrite = asNum(r?.cachedWriteTokens) ?? asNum(r?.cached_write_tokens);
  const reasoning = asNum(r?.thoughtTokens) ?? asNum(r?.thought_tokens) ?? asNum(r?.thinkingTokens) ?? asNum(r?.thinking_tokens);

  let inputTotal = rawInput ?? (rawTotal !== undefined && rawOutput !== undefined ? Math.max(0, rawTotal - rawOutput) : undefined);
  let cacheRead = rawCacheRead;
  let cacheWrite = rawCacheWrite;
  let noCache: number | undefined;
  const cachedSum = (cacheRead ?? 0) + (cacheWrite ?? 0);

  if (
    rawInput !== undefined &&
    cachedSum > 0 &&
    (rawInput < cachedSum ||
      (rawTotal !== undefined && rawOutput !== undefined && Math.abs(rawInput + cachedSum + rawOutput - rawTotal) < Math.abs(rawInput + rawOutput - rawTotal)))
  ) {
    noCache = rawInput;
    inputTotal = rawInput + cachedSum;
  } else if (inputTotal !== undefined) {
    cacheRead = rawCacheRead !== undefined ? Math.min(rawCacheRead, inputTotal) : undefined;
    cacheWrite = rawCacheWrite !== undefined ? Math.min(rawCacheWrite, Math.max(0, inputTotal - (cacheRead ?? 0))) : undefined;
    noCache = Math.max(0, inputTotal - (cacheRead ?? 0) - (cacheWrite ?? 0));
  }

  const ctxUsed =
    typeof activeContextUsed === "number" && Number.isFinite(activeContextUsed) && activeContextUsed > 0
      ? Math.round(activeContextUsed)
      : undefined;

  if (ctxUsed !== undefined) {
    const rawInputTotal = inputTotal;
    inputTotal = ctxUsed;
    if (rawInputTotal !== undefined && rawInputTotal > 0 && (cacheRead !== undefined || cacheWrite !== undefined)) {
      const scale = ctxUsed / rawInputTotal;
      cacheRead = cacheRead !== undefined ? Math.min(ctxUsed, Math.round(cacheRead * scale)) : undefined;
      cacheWrite = cacheWrite !== undefined ? Math.min(Math.max(0, ctxUsed - (cacheRead ?? 0)), Math.round(cacheWrite * scale)) : undefined;
      noCache = Math.max(0, ctxUsed - (cacheRead ?? 0) - (cacheWrite ?? 0));
    } else {
      cacheRead = undefined;
      cacheWrite = undefined;
      noCache = ctxUsed;
    }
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

const SUBAGENT_BG_RESULT_RE = /<background-result\b([^>]*)>[\s\S]*?<\/background-result>/g;
const BG_RESULT_ATTR_RE = /\b([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const DEFAULT_SESSION_TITLE_RE =
  /^(?:\(?untitled\)?|(?:new|child)\s+session(?:\s*-\s*\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)?)$/i;
export const isDefaultSessionTitle = (title: string): boolean => DEFAULT_SESSION_TITLE_RE.test(title.trim());

function parseBackgroundResultAttrs(attrText: string): { readonly kind?: string; readonly sessionID?: string; readonly state?: string } {
  let kind: string | undefined;
  let sessionID: string | undefined;
  let state: string | undefined;
  BG_RESULT_ATTR_RE.lastIndex = 0;
  for (const m of attrText.matchAll(BG_RESULT_ATTR_RE)) {
    const key = m[1];
    const val = (m[2] ?? m[3] ?? "").trim();
    if (key === "kind") kind = val;
    else if (key === "sessionID") sessionID = val;
    else if (key === "state") state = val;
  }
  return { kind, sessionID, state };
}

function extractTrailingUserText(prompt: readonly any[]): string {
  const trailing = extractTrailingUserMessages(prompt);
  const chunks: string[] = [];
  for (const msg of trailing) {
    if (typeof msg?.content === "string") {
      chunks.push(msg.content);
      continue;
    }
    if (!Array.isArray(msg?.content)) continue;
    for (const part of msg.content) {
      if (part?.type === "text" && typeof part.text === "string") chunks.push(part.text);
    }
  }
  return chunks.join("\n").trim();
}

function extractUserMessageText(msg: any): string {
  if (typeof msg?.content === "string") return msg.content.trim();
  if (!Array.isArray(msg?.content)) return "";
  const chunks: string[] = [];
  for (const part of msg.content) {
    if (part?.type === "text" && typeof part.text === "string") chunks.push(part.text);
  }
  return chunks.join("\n").trim();
}

function matchesPendingCommandPrompt(prompt: readonly any[], commandText: string): boolean {
  const trailing = extractTrailingUserMessages(prompt);
  if (trailing.length === 0) return false;
  if (extractTrailingUserText(prompt) === commandText) return true;
  const lastMsg = trailing[trailing.length - 1];
  if (extractUserMessageText(lastMsg) === commandText) return true;
  if (Array.isArray(lastMsg?.content)) {
    const parts = lastMsg.content.filter(
      (part: any) => part != null && !(part?.type === "text" && typeof part.text === "string" && !part.text.trim()),
    );
    if (
      parts.length >= 2 &&
      parts.every((part: any) => part?.type === "text" && typeof part.text === "string")
    ) {
      const texts = parts.map((part: any) => part.text.trim());
      if (
        texts[texts.length - 1] === commandText &&
        texts.slice(0, -1).every((text: string) => /^<system-update\b[\s\S]*<\/system-update>$/i.test(text))
      ) {
        return true;
      }
    }
  }
  return false;
}

function inspectBackgroundOnlyPrompt(prompt: readonly any[]): {
  readonly isBackgroundOnly: boolean;
  readonly childIds: string[];
  readonly hasNonCompleted: boolean;
  readonly rawBlocks: string[];
} {
  const trailing = extractTrailingUserMessages(prompt);
  if (trailing.length === 0) {
    return { isBackgroundOnly: false, childIds: [], hasNonCompleted: false, rawBlocks: [] };
  }
  const childIds: string[] = [];
  const rawBlocks: string[] = [];
  let hasNonCompleted = false;
  let hasOtherContent = false;

  const scanText = (text: string) => {
    const re = /<background-result\b([^>]*)>[\s\S]*?<\/background-result>/g;
    const remainder = text.replace(re, (full, attrText: string) => {
      const attrs = parseBackgroundResultAttrs(attrText ?? "");
      if (attrs.kind === "subagent" && attrs.sessionID) {
        childIds.push(attrs.sessionID);
        rawBlocks.push(full);
        if (attrs.state !== "completed") hasNonCompleted = true;
        return "";
      }
      hasOtherContent = true;
      return full;
    });
    if (remainder.trim()) hasOtherContent = true;
  };

  for (const msg of trailing) {
    if (typeof msg?.content === "string") {
      scanText(msg.content);
      continue;
    }
    if (!Array.isArray(msg?.content)) {
      hasOtherContent = true;
      continue;
    }
    for (const part of msg.content) {
      if (part?.type === "text" && typeof part.text === "string") scanText(part.text);
      else if (part) hasOtherContent = true;
    }
  }

  return {
    isBackgroundOnly: !hasOtherContent && rawBlocks.length > 0 && childIds.length > 0,
    childIds: [...new Set(childIds)],
    hasNonCompleted,
    rawBlocks,
  };
}

function filterSettledBackgroundPrompt(
  prompt: readonly any[],
  broker?: SubagentBroker,
): { readonly suppressTurn: boolean; readonly prompt: readonly any[] } {
  if (!broker || !Array.isArray(prompt) || prompt.length === 0) {
    return { suppressTurn: false, prompt };
  }
  const trailing = extractTrailingUserMessages(prompt);
  if (trailing.length === 0) return { suppressTurn: false, prompt };
  const trailingSet = new Set<any>(trailing);

  const ids: string[] = [];
  const cancelledIds = new Set<string>();
  for (const msg of trailing) {
    if (!Array.isArray(msg?.content)) continue;
    for (const part of msg.content) {
      if (part?.type !== "text" || typeof part.text !== "string" || !part.text) continue;
      SUBAGENT_BG_RESULT_RE.lastIndex = 0;
      for (const m of part.text.matchAll(SUBAGENT_BG_RESULT_RE)) {
        const attrs = parseBackgroundResultAttrs(m[1] ?? "");
        if (attrs.kind !== "subagent" || !attrs.sessionID) continue;
        ids.push(attrs.sessionID);
        if (attrs.state === "cancelled") cancelledIds.add(attrs.sessionID);
      }
    }
  }
  if (ids.length === 0) return { suppressTurn: false, prompt };

  const uniqueIds = [...new Set(ids)];
  const settled = broker.consumeSettledChildIds(uniqueIds);
  const suppressedCancelled = new Set<string>();
  for (const id of cancelledIds) {
    if (!settled.has(id) && broker.shouldSuppressCancelledNotice(id)) suppressedCancelled.add(id);
  }
  if (settled.size === 0 && suppressedCancelled.size === 0) return { suppressTurn: false, prompt };

  let hasRemainingContent = false;
  const filteredPrompt = prompt.map((msg) => {
    if (!trailingSet.has(msg)) return msg;
    if (!Array.isArray(msg?.content)) {
      if (typeof msg?.content === "string" && msg.content.trim()) hasRemainingContent = true;
      return msg;
    }
    const nextContent: any[] = [];
    for (const part of msg.content) {
      if (part?.type === "text" && typeof part.text === "string") {
        SUBAGENT_BG_RESULT_RE.lastIndex = 0;
        const cleaned = part.text
          .replace(SUBAGENT_BG_RESULT_RE, (full: string, attrText: string) => {
            const attrs = parseBackgroundResultAttrs(attrText ?? "");
            if (attrs.kind !== "subagent" || !attrs.sessionID) return full;
            if (settled.has(attrs.sessionID)) return "";
            if (attrs.state === "cancelled" && suppressedCancelled.has(attrs.sessionID)) return "";
            return full;
          })
          .trim();
        if (cleaned) {
          hasRemainingContent = true;
          nextContent.push({ ...part, text: cleaned });
        }
      } else if (part) {
        hasRemainingContent = true;
        nextContent.push(part);
      }
    }
    return { ...msg, content: nextContent };
  });

  if (!hasRemainingContent) return { suppressTurn: true, prompt };
  return { suppressTurn: false, prompt: filteredPrompt };
}

const PLUGIN_MCP_HASH_SUFFIX_RE =
  /^((?:mcp_)?(?:code|opencode[-_]code[-_]mode|opencode[-_]skill|opencode[-_]worktree|opencode[-_]subagent|opencode[-_]delegate))_[0-9a-f]{8}(?=$|[_:/])/i;

/** Strips Antigravity's `_<8-hex>` disambiguation suffix from plugin-owned MCP server/tool names. */
export function canonicalizePluginMcpToolName(name: string): string {
  const trimmed = name.trim();
  return trimmed ? trimmed.replace(PLUGIN_MCP_HASH_SUFFIX_RE, "$1") : "";
}

const isCodeModeToolName = (name: string): boolean =>
  /^(?:(?:mcp_)?code_execute|(?:mcp_)?opencode[-_]code[-_]mode(?:[_-]execute)?|(?:antigravity\.)?opencode[_-]execute)$/i.test(
    canonicalizePluginMcpToolName(name),
  );

type WorktreeToolKind = "list" | "create" | "remove" | "session_move";

/** Resolves the `opencode-worktree` tool behind an ACP or MCP tool name. */
function resolveWorktreeToolKind(name: string): WorktreeToolKind | undefined {
  const lower = name.trim().toLowerCase();
  if (lower.endsWith(`_${WORKTREE_TOOL_SESSION_MOVE}`)) return "session_move";
  if (lower.endsWith(`_${WORKTREE_TOOL_LIST}`)) return "list";
  if (lower.endsWith(`_${WORKTREE_TOOL_CREATE}`)) return "create";
  if (lower.endsWith(`_${WORKTREE_TOOL_REMOVE}`)) return "remove";
  return undefined;
}

/** Resolves a permission resource path against a session directory, expanding `~`. */
function resolvePermissionDirectory(raw: string, cwd: string): string {
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return path.join(os.homedir(), raw.slice(2));
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cwd, raw);
}

const SHELL_COMMAND_ARITY: Readonly<Record<string, number>> = {
  // 3-token command prefixes (mirrors OpenCode BashArity)
  "npm run": 3,
  "pnpm run": 3,
  "yarn run": 3,
  "bun run": 3,
  "docker compose": 3,
  "podman compose": 3,
  "git worktree": 3,
  "git stash": 3,
  "git submodule": 3,
  "git remote": 3,
  "cargo nextest": 3,
  "go tool": 3,
  "uv pip": 3,
  "uv tool": 3,
  "gh pr": 3,
  "gh issue": 3,
  "gh run": 3,
  "gh workflow": 3,
  "gh repo": 3,
  "gh release": 3,
  "kubectl config": 3,
  "terraform state": 3,
  "terraform workspace": 3,
  "aws s3": 3,
  "gcloud config": 3,
  // 2-token command prefixes
  git: 2,
  npm: 2,
  pnpm: 2,
  yarn: 2,
  bun: 2,
  cargo: 2,
  rustup: 2,
  go: 2,
  deno: 2,
  uv: 2,
  pip: 2,
  pip3: 2,
  poetry: 2,
  pdm: 2,
  rye: 2,
  conda: 2,
  docker: 2,
  podman: 2,
  kubectl: 2,
  helm: 2,
  gh: 2,
  glab: 2,
  dotnet: 2,
  terraform: 2,
  tofu: 2,
  aws: 2,
  gcloud: 2,
  az: 2,
  fly: 2,
  flyctl: 2,
  wrangler: 2,
  supabase: 2,
  vercel: 2,
  prisma: 2,
  nx: 2,
  turbo: 2,
  brew: 2,
  winget: 2,
  scoop: 2,
  choco: 2,
  composer: 2,
  bundle: 2,
  mix: 2,
  swift: 2,
  gradle: 2,
  mvn: 2,
  opencode: 2,
  tear: 2,
};

const UNSAFE_SHELL_SAVE_COMMANDS = new Set([
  // Shells, command wrappers, privilege escalators, arbitrary exec
  "sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "tcsh", "ash",
  "cmd", "powershell", "pwsh", "wsl",
  "env", "sudo", "su", "doas", "runas", "exec", "eval", "source",
  "xargs", "nohup", "timeout", "watch", "time", "nice", "ionice", "chroot", "strace", "ltrace",
  // Direct script interpreters and arbitrary remote-package runners
  "node", "python", "python3", "py", "ruby", "perl", "php", "lua", "awk", "gawk", "sed",
  "npx", "pnpx", "bunx", "uvx", "pipx", "agy", "antigravity",
  // Destructive, permission-mutating, archive-exec, process/system-admin commands
  "rm", "rmdir", "rd", "del", "erase", "mv", "move", "dd", "mkfs", "fdisk", "parted",
  "mount", "umount", "chmod", "chown", "chgrp", "icacls", "takeown", "attrib",
  "kill", "pkill", "killall", "taskkill", "shutdown", "reboot", "halt", "poweroff",
  "reg", "regedit", "setx", "net", "netsh", "sc", "schtasks", "crontab", "at",
  "systemctl", "service", "launchctl", "diskpart", "format", "cipher",
  "find", "tar", "zip", "unzip", "7z",
  // PowerShell destructive / arbitrary-exec / network cmdlets & aliases
  "remove-item", "ri", "move-item", "mi", "invoke-expression", "iex",
  "invoke-command", "icm", "invoke-webrequest", "iwr", "invoke-restmethod", "irm",
  "start-process", "saps", "stop-process", "spps", "set-content", "clear-content", "clc",
  "set-executionpolicy", "new-service", "remove-service",
  // Network / remote execution / credential tooling
  "curl", "wget", "ssh", "scp", "sftp", "rsync", "nc", "ncat", "netcat",
  "telnet", "ftp", "socat", "openssl", "gpg", "ssh-keygen", "ssh-add",
]);

const UNSAFE_SHELL_SAVE_SUBCOMMANDS = new Set([
  "git push", "git reset", "git clean", "git config", "git rm",
  "git filter-branch", "git filter-repo",
  "git worktree remove", "git worktree prune",
  "git remote add", "git remote set-url", "git remote remove",
  "npm exec", "npm publish", "npm unpublish", "npm login", "npm adduser", "npm token", "npm config",
  "pnpm dlx", "pnpm exec", "pnpm publish", "pnpm config",
  "yarn dlx", "yarn exec", "yarn publish", "yarn config",
  "bun x", "bun exec", "bun eval", "bun publish",
  "deno eval", "deno run",
  "uv run", "uv tool run",
  "docker run", "docker exec", "docker rm", "docker rmi", "docker system", "docker login", "docker push",
  "podman run", "podman exec", "podman rm", "podman rmi", "podman system", "podman login", "podman push",
  "kubectl exec", "kubectl delete", "kubectl apply", "kubectl edit", "kubectl patch", "kubectl cp", "kubectl auth",
  "terraform apply", "terraform destroy", "tofu apply", "tofu destroy",
  "gh auth", "gh secret", "gh api", "gh repo delete",
  "cargo publish", "cargo login",
]);

const SHELL_COMMAND_NAME_RE = /^[A-Za-z][A-Za-z0-9._-]*$/;
const SHELL_SUBCOMMAND_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const SHELL_DANGEROUS_FLAG_RE =
  /^(?:--exec(?:=|$)|--upload-pack(?:=|$)|--receive-pack(?:=|$)|--pre(?:=|$)|--checkpoint-action(?:=|$)|--config(?:=|$))/i;
const PARENT_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:$|[\\/])/;
const WIN_ENV_EXPANSION_RE = /%[A-Za-z_][A-Za-z0-9_]+%/;
const UNIX_ABS_ROOT_RE = /^\/(?:etc|tmp|var|usr|home|root|proc|sys|opt|dev|users|library|system)(?:\/|$)/i;

function isUnsafeWorkspacePath(rawPath: string, resolvedSessionCwd: string): boolean {
  const resolved = resolvePermissionDirectory(rawPath, resolvedSessionCwd);
  if (!isPathInsideRoot(resolvedSessionCwd, resolved)) return true;
  const rel = path.relative(resolvedSessionCwd, resolved);
  return Boolean(rel) && isSensitiveRelativePath(rel, { blockGitDir: true });
}

function isExternalOrUnsafeShellPathToken(raw: string, cwd?: string): boolean {
  const cleaned = raw.replace(/^["']+|[",;']+$/g, "");
  if (!cleaned) return false;
  if (PARENT_TRAVERSAL_RE.test(cleaned)) return true;
  if (cleaned === "~" || cleaned.startsWith("~/") || cleaned.startsWith("~\\")) return true;
  if (/^\\\\/.test(cleaned)) return true;
  const isWinDrive = /^[A-Za-z]:[\\/]/.test(cleaned);
  const isPosixAbs =
    cleaned.startsWith("/") &&
    (process.platform !== "win32" || cleaned.indexOf("/", 1) !== -1 || UNIX_ABS_ROOT_RE.test(cleaned));
  if (isWinDrive || isPosixAbs) {
    if (!cwd) return true;
    const resolvedRoot = path.resolve(cwd);
    const resolvedCandidate = isWinDrive ? path.win32.resolve(cleaned) : path.resolve(cleaned);
    if (!isPathInsideRoot(resolvedRoot, resolvedCandidate)) return true;
    const rel = path.relative(resolvedRoot, resolvedCandidate);
    return Boolean(rel) && isSensitiveRelativePath(rel, { blockGitDir: true });
  }
  return isSensitiveResource(cleaned);
}

/**
 * Derives an OpenCode `save` command-prefix pattern (e.g. `"git status *"`, `"npm run typecheck *"`)
 * for a single, clean ACP `shell` command.
 *
 * Returns `undefined` (failing closed to exact-command saving) for compound, piped, chained,
 * redirected, multiline, or unquoted-expansion commands, sensitive/external paths, or unsafe/ambiguous
 * executables and subcommands.
 */
export function deriveSafeShellSavePattern(command: string, cwd?: string): string | undefined {
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > 4096) return undefined;
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(trimmed)) return undefined;
  if (scrubSecrets(trimmed) !== trimmed) return undefined;

  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: '"' | "'" | undefined;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "`") return undefined;
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < trimmed.length) {
        const next = trimmed[i + 1];
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          i += 1;
          continue;
        }
      }
      if (ch === "$" && /[({A-Za-z_@*#!?$0-9-]/.test(trimmed[i + 1] ?? "")) return undefined;
      if (ch === '"') quote = undefined;
      else current += ch;
      continue;
    }
    if (/[;&|<>(){}$]/.test(ch)) return undefined;
    if (ch === "#" && !inToken) return undefined;
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (ch === " " || ch === "\t") {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
    } else {
      current += ch;
      inToken = true;
    }
  }
  if (quote !== undefined) return undefined;
  if (inToken) tokens.push(current);
  if (tokens.length === 0) return undefined;
  if (WIN_ENV_EXPANSION_RE.test(trimmed)) return undefined;

  for (const token of tokens) {
    if (SHELL_DANGEROUS_FLAG_RE.test(token)) return undefined;
    if (isExternalOrUnsafeShellPathToken(token, cwd)) return undefined;
    const eqIdx = token.indexOf("=");
    if (eqIdx > 0 && eqIdx < token.length - 1) {
      if (isExternalOrUnsafeShellPathToken(token.slice(eqIdx + 1), cwd)) return undefined;
    }
  }

  const cmd0 = tokens[0];
  if (!SHELL_COMMAND_NAME_RE.test(cmd0)) return undefined;
  const cmd0Key = cmd0.toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, "");
  if (UNSAFE_SHELL_SAVE_COMMANDS.has(cmd0Key)) return undefined;

  const lowerTokens = [cmd0Key, ...tokens.slice(1).map((t) => t.toLowerCase())];
  let arity = 1;
  for (let keyLen = Math.min(2, lowerTokens.length); keyLen >= 1; keyLen -= 1) {
    const key = lowerTokens.slice(0, keyLen).join(" ");
    const configured = SHELL_COMMAND_ARITY[key];
    if (configured !== undefined) {
      arity = configured;
      break;
    }
  }

  if (tokens.length < arity) return undefined;
  for (let i = 1; i < arity; i += 1) {
    if (!SHELL_SUBCOMMAND_TOKEN_RE.test(tokens[i])) return undefined;
  }

  for (let len = 2; len <= Math.min(3, tokens.length); len += 1) {
    const subKey = lowerTokens.slice(0, len).join(" ");
    if (UNSAFE_SHELL_SAVE_SUBCOMMANDS.has(subKey)) return undefined;
  }

  const prefix = tokens.slice(0, arity).join(" ");
  if (!prefix || /[*?[\]]/.test(prefix)) return undefined;
  return `${prefix} *`;
}

const GENERIC_CALL_MCP_TITLE_RE = /^(?:run\s+)?call[_\s-]?mcp[_\s-]?tool$/i;

/** Unwraps ACP's lazy `call_mcp_tool` wrapper (`{ ServerName, ToolName, Arguments }`) into `mcp_<server>_<tool>` and top-level arguments. */
export function unwrapLazyMcpToolCall(
  rawName: string,
  rawInput: unknown,
): { readonly effectiveName: string; readonly effectiveInput: unknown; readonly unwrapped: boolean } {
  if (rawName.trim().toLowerCase() !== "call_mcp_tool") {
    return { effectiveName: rawName, effectiveInput: rawInput, unwrapped: false };
  }
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    return { effectiveName: rawName, effectiveInput: rawInput, unwrapped: false };
  }
  const obj = rawInput as Record<string, unknown>;
  const serverName = canonicalizePluginMcpToolName(typeof obj.ServerName === "string" ? obj.ServerName : "");
  const toolName = typeof obj.ToolName === "string" ? obj.ToolName.trim() : "";
  if (!serverName || !toolName) {
    return { effectiveName: rawName, effectiveInput: rawInput, unwrapped: false };
  }
  const effectiveInput = obj.Arguments !== undefined && obj.Arguments !== null ? obj.Arguments : {};
  return {
    effectiveName: `mcp_${serverName}_${toolName}`,
    effectiveInput,
    unwrapped: true,
  };
}

const QUESTION_TOOL_DISPLAY_NAME = "ask question";

const ACP_TOOL_DISPLAY_NAME_MAP: Readonly<Record<string, string>> = {
  run_command: "shell",
  read_file: "read",
  view_file: "read",
  view_file_outline: "read",
  view_code_item: "read",
  grep_search: "grep",
  find_by_name: "glob",
  list_dir: "glob",
  edit_file: "edit",
  replace_file_content: "edit",
  multi_replace_file_content: "edit",
  write_file: "write",
  write_to_file: "write",
  search_web: "websearch",
  read_url_content: "webfetch",
  ask_question: QUESTION_TOOL_DISPLAY_NAME,
};

const ACP_KIND_DISPLAY_NAME_MAP: Readonly<Record<string, string>> = {
  execute: "shell",
  read: "read",
  edit: "edit",
  search: "grep",
  fetch: "webfetch",
};

const toWords = (raw: string): string =>
  raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/** Normalizes raw ACP and MCP tool names into concise OpenCode display names. */
export function normalizeToolDisplayName(rawName: string, kind?: string): string {
  const trimmed = canonicalizePluginMcpToolName(rawName);
  if (!trimmed) {
    const kindKey = typeof kind === "string" ? kind.trim().toLowerCase() : "";
    return (kindKey && ACP_KIND_DISPLAY_NAME_MAP[kindKey]) || "tool";
  }
  const lower = trimmed.toLowerCase();
  if (lower === "update_steps") return "steps";
  if (lower === "mcp_opencode-subagent_run" || lower === "mcp_opencode-delegate_run") return "subagent";
  if (lower === "mcp_opencode-subagent_cancel" || lower === "mcp_opencode-delegate_cancel") return "subagent cancel";
  if (lower === "mcp_opencode-skill_load") return "skill";
  if (lower === "mcp_opencode-skill_list") return "skill list";
  if (lower === "mcp_opencode-worktree_worktree_list") return "worktree list";
  if (lower === "mcp_opencode-worktree_worktree_create") return "worktree create";
  if (lower === "mcp_opencode-worktree_worktree_remove") return "worktree remove";
  if (lower === "mcp_opencode-worktree_session_move") return "session move";
  if (lower === "exit_plan_mode") return "plan handoff";
  if (isCodeModeToolName(trimmed)) return "execute";
  const mappedBuiltin = ACP_TOOL_DISPLAY_NAME_MAP[lower];
  if (mappedBuiltin) return mappedBuiltin;
  if (lower.startsWith("mcp_")) {
    const rest = trimmed.slice(4);
    const sep = rest.indexOf("_");
    if (sep > 0 && sep < rest.length - 1) return `${toWords(rest.slice(0, sep))}: ${toWords(rest.slice(sep + 1))}`;
  }
  return toWords(trimmed) || "tool";
}

export type NormalizedStepStatus = "pending" | "in_progress" | "done" | "skipped" | "failed";

export interface NormalizedStep {
  readonly title: string;
  readonly status: NormalizedStepStatus;
}

const MAX_NORMALIZED_STEPS = 50;

const STEP_STATUS_GLYPH: Readonly<Record<NormalizedStepStatus, string>> = {
  done: "[x]",
  in_progress: "[~]",
  pending: "[ ]",
  skipped: "[-]",
  failed: "[!]",
};

const SUPPRESSED_ACP_UI_TOOLS = new Set(["update_focus"]);

function normalizeStepStatus(raw: unknown): NormalizedStepStatus {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  switch (value) {
    case "done":
    case "completed":
    case "complete":
      return "done";
    case "in_progress":
    case "in-progress":
    case "inprogress":
    case "running":
    case "active":
      return "in_progress";
    case "skipped":
    case "cancelled":
    case "canceled":
      return "skipped";
    case "failed":
    case "error":
      return "failed";
    default:
      return "pending";
  }
}

export function extractStepsFromPayload(raw: unknown): NormalizedStep[] | undefined {
  let rawList: readonly unknown[] | undefined;
  if (Array.isArray(raw)) {
    rawList = raw;
  } else if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    rawList = Array.isArray(obj.steps) ? obj.steps : Array.isArray(obj.entries) ? obj.entries : undefined;
  }
  if (rawList === undefined) return undefined;
  const steps: NormalizedStep[] = [];
  for (const item of rawList) {
    if (steps.length >= MAX_NORMALIZED_STEPS) break;
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const rawTitle =
      typeof record.title === "string" ? record.title : typeof record.content === "string" ? record.content : "";
    const title = scrubSecrets(rawTitle).replace(/\s+/g, " ").trim().slice(0, 200);
    if (!title) continue;
    steps.push({ title, status: normalizeStepStatus(record.status) });
  }
  return steps;
}

export function stepsSignature(steps: readonly NormalizedStep[]): string {
  return JSON.stringify(steps);
}

export function formatStepsTitle(steps: readonly NormalizedStep[]): string {
  if (steps.length === 0) return "Steps";
  const total = steps.length;
  const active = steps.map((step, index) => ({ step, num: index + 1 })).filter((x) => x.step.status === "in_progress");
  const doneCount = steps.filter((s) => s.status === "done").length;
  const skippedCount = steps.filter((s) => s.status === "skipped").length;
  const failed = steps.filter((s) => s.status === "failed");
  let raw: string;
  if (active.length === 1) {
    raw = `${active[0].num}/${total} · ${active[0].step.title}`;
  } else if (active.length > 1) {
    raw = `${doneCount}/${total} done · ${active.length} active: ${active.map((x) => x.step.title).join(", ")}`;
  } else if (failed.length > 0) {
    raw = `${doneCount}/${total} done · Failed: ${failed[0].title}`;
  } else if (doneCount + skippedCount === total) {
    raw = skippedCount > 0 ? `${doneCount}/${total} done (${skippedCount} skipped)` : `${doneCount}/${total} · All steps done`;
  } else {
    const next = steps.find((s) => s.status === "pending");
    raw = `${doneCount}/${total} done${next ? ` · Next: ${next.title}` : ""}`;
  }
  return scrubSecrets(raw).slice(0, 120);
}

export function formatStepsChecklist(steps: readonly NormalizedStep[]): string {
  return steps.map((s) => `${STEP_STATUS_GLYPH[s.status]} ${s.title}`).join("\n");
}

export function deriveToolTitle(update: AcpSessionUpdate, fallbackName: string, isCodeMode = false): string {
  const raw = update.rawInput ?? update.args;
  const rawObj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
  const rawTitle = typeof update.title === "string" ? update.title.trim() : "";
  if (fallbackName === "plan handoff" && (!rawTitle || /^(?:run\s+)?exit_plan_mode$/i.test(rawTitle))) {
    return "Hand off plan to execution";
  }
  const isGenericMcpTitle =
    !rawTitle ||
    GENERIC_CALL_MCP_TITLE_RE.test(rawTitle) ||
    rawTitle.toLowerCase() === fallbackName.toLowerCase();
  if (fallbackName === "skill" && isGenericMcpTitle) {
    const skillId = typeof rawObj?.id === "string" ? rawObj.id.trim() : "";
    const skillFile = typeof rawObj?.file === "string" ? rawObj.file.trim() : "";
    if (skillId && skillFile) return scrubSecrets(`${skillId} (${skillFile})`).slice(0, 120);
    if (skillId) return scrubSecrets(skillId).slice(0, 120);
  }
  if (fallbackName === "skill list" && isGenericMcpTitle) {
    return "List OpenCode skills";
  }
  if (fallbackName === "worktree list" && isGenericMcpTitle) {
    return "List OpenCode worktrees";
  }
  if (fallbackName === "worktree create" && isGenericMcpTitle) {
    const label = [rawObj?.name, rawObj?.branch, rawObj?.directory]
      .find((value): value is string => typeof value === "string" && value.trim().length > 0);
    return label ? scrubSecrets(`Create worktree ${label.trim()}`).slice(0, 120) : "Create worktree";
  }
  if (fallbackName === "worktree remove" && isGenericMcpTitle) {
    const directory = typeof rawObj?.directory === "string" ? rawObj.directory.trim() : "";
    return directory ? scrubSecrets(`Remove worktree ${directory}`).slice(0, 120) : "Remove worktree";
  }
  if (fallbackName === "session move" && isGenericMcpTitle) {
    const directory = typeof rawObj?.directory === "string" ? rawObj.directory.trim() : "";
    return directory ? scrubSecrets(`Move session to ${directory}`).slice(0, 120) : "Move session";
  }
  if (fallbackName === "subagent" && isGenericMcpTitle) {
    const desc = typeof rawObj?.description === "string" ? rawObj.description.trim() : "";
    if (desc) return scrubSecrets(desc).slice(0, 120);
  }
  if (
    isCodeMode &&
    (!rawTitle || /^(?:code|execute|code_mode|mcp_code_execute|Code Mode)$/i.test(canonicalizePluginMcpToolName(rawTitle))) &&
    typeof rawObj?.code === "string"
  ) {
    const firstComment = /^\s*\/\/\s*(.+)$/.exec(rawObj.code.trimStart().split(/\r?\n/, 1)[0] ?? "")?.[1]?.trim();
    if (firstComment) return scrubSecrets(firstComment).slice(0, 120);
    const calls = [...rawObj.code.matchAll(/\btools(?:\.([A-Za-z0-9_]+)|\[["']([A-Za-z0-9_.-]+)["']\])/g)]
      .map((m) => m[1] ?? m[2])
      .filter((v, i, arr) => v && arr.indexOf(v) === i)
      .slice(0, 4);
    if (calls.length < 4 && /\bsearch\s*\(/.test(rawObj.code) && !calls.includes("search")) calls.push("search");
    if (calls.length > 0) return calls.join(" + ");
  }
  const rawName = typeof update.name === "string" ? update.name.trim() : "";
  const rawSummary = typeof rawObj?.toolSummary === "string" ? rawObj.toolSummary.trim() : "";
  const isGenericTitle =
    !rawTitle ||
    (rawName.length > 0 &&
      (rawTitle.toLowerCase() === rawName.toLowerCase() || rawTitle.toLowerCase() === `run ${rawName.toLowerCase()}`));
  if (rawSummary && isGenericTitle) return scrubSecrets(rawSummary).slice(0, 120);
  if (rawTitle) return scrubSecrets(rawTitle).slice(0, 120);
  if (rawSummary) return scrubSecrets(rawSummary).slice(0, 120);
  for (const key of ["CommandLine", "command", "TargetFile", "AbsolutePath", "path", "Query", "url"]) {
    const val = rawObj?.[key];
    if (typeof val === "string" && val.trim()) return scrubSecrets(val.trim()).slice(0, 120);
  }
  const firstLoc = Array.isArray(update.locations) ? (update.locations[0] as { path?: unknown } | undefined)?.path : undefined;
  return typeof firstLoc === "string" && firstLoc.trim() ? scrubSecrets(firstLoc.trim()).slice(0, 120) : fallbackName;
}

export function normalizeToolInput(raw: unknown, displayName?: string): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  const out: Record<string, unknown> = { ...obj };
  const summary = typeof obj.toolSummary === "string" ? obj.toolSummary.trim() : "";
  delete out.toolSummary;

  const moveFirst = (targetKey: string, sourceKeys: readonly string[]): void => {
    let chosen: unknown;
    for (const k of sourceKeys) {
      if (chosen === undefined && obj[k] !== undefined) chosen = obj[k];
      delete out[k];
    }
    if (out[targetKey] === undefined && chosen !== undefined) out[targetKey] = chosen;
  };

  switch (displayName) {
    case "shell": {
      moveFirst("command", ["CommandLine"]);
      moveFirst("workdir", ["Cwd"]);
      if (obj.IsDaemon === true && out.background === undefined) out.background = true;
      delete out.IsDaemon;
      delete out.WaitMsBeforeAsync;
      delete out.NotificationTimeoutSeconds;
      delete out.BypassSandbox;
      delete out.SafeToAutoRun;
      break;
    }
    case "read": {
      moveFirst("path", ["Path", "TargetFile", "AbsolutePath"]);
      moveFirst("offset", ["StartLine"]);
      if (out.limit === undefined && typeof obj.EndLine === "number" && Number.isFinite(obj.EndLine)) {
        out.limit = typeof obj.StartLine === "number" && Number.isFinite(obj.StartLine)
          ? Math.max(1, obj.EndLine - obj.StartLine + 1)
          : obj.EndLine;
      }
      delete out.EndLine;
      break;
    }
    case "grep": {
      moveFirst("pattern", ["Query"]);
      moveFirst("path", ["SearchPath", "Path"]);
      if (out.include === undefined) {
        if (typeof obj.Includes === "string" && obj.Includes.trim()) {
          out.include = obj.Includes.trim();
          delete out.Includes;
        } else if (Array.isArray(obj.Includes) && obj.Includes.length === 1 && typeof obj.Includes[0] === "string" && obj.Includes[0].trim()) {
          out.include = obj.Includes[0].trim();
          delete out.Includes;
        }
      }
      break;
    }
    case "glob": {
      moveFirst("pattern", ["Pattern"]);
      moveFirst("path", ["SearchDirectory", "DirectoryPath", "Path"]);
      break;
    }
    case "edit": {
      moveFirst("path", ["Path", "TargetFile", "AbsolutePath"]);
      moveFirst("oldString", ["Target", "TargetContent"]);
      moveFirst("newString", ["Replacement", "ReplacementContent"]);
      delete out.AllowMultiple;
      break;
    }
    case "write": {
      moveFirst("path", ["Path", "TargetFile", "AbsolutePath"]);
      moveFirst("content", ["Content", "CodeContent"]);
      delete out.Overwrite;
      delete out.EmptyFile;
      break;
    }
    case "webfetch": {
      moveFirst("url", ["Url"]);
      break;
    }
    case "websearch": {
      moveFirst("query", ["Query"]);
      break;
    }
    default: {
      moveFirst("command", ["CommandLine"]);
      moveFirst("path", ["Path", "TargetFile", "AbsolutePath"]);
      moveFirst("query", ["Query"]);
      moveFirst("url", ["Url"]);
      break;
    }
  }
  if (summary && out.description === undefined) out.description = summary;
  return out;
}

const TOOL_INPUT_TRUNCATE_SUFFIX = "...[truncated]";
const DEFAULT_TOOL_INPUT_MAX_CHARS = 8_192;
const TOOL_OUTPUT_MAX_CHARS = 65_536;

/** Caps terminal tool output and appends a visible truncation marker when it exceeds the cap. */
export function truncateToolOutput(text: string): string {
  if (text.length <= TOOL_OUTPUT_MAX_CHARS) return text;
  const suffix = `\n...[truncated by agy-client at ${TOOL_OUTPUT_MAX_CHARS} chars]`;
  return `${text.slice(0, TOOL_OUTPUT_MAX_CHARS - suffix.length)}${suffix}`;
}

/** Builds a concise Code Mode preference block for OpenCode session instructions. */
export function buildCodeModeInstructionBlock(
  proxiedNames: readonly string[],
  openCodeTools: readonly string[] = [],
): string {
  const base =
    "Prefer the `code` MCP server's `execute` tool for read-only workspace discovery (tools.glob, tools.grep), reading 2 or more files or filtering large files (tools.read), and web fetches (tools.webfetch).";
  const openCode =
    openCodeTools.length > 0
      ? ` Read-only OpenCode tools are available under \`tools.opencode\` (${openCodeTools.map((t) => `tools.opencode.${t}`).join(", ")}).`
      : "";
  const websearchRouting = openCodeTools.includes("websearch")
    ? " For web search, use tools.opencode.websearch inside execute for multi-query or search-then-fetch scripts, and native search_web for quick single lookups."
    : "";
  const proxied =
    proxiedNames.length > 0
      ? ` It also reaches proxied read-only OpenCode MCP servers (${proxiedNames.join(", ")}): call await search({ query?, server?, namespace?, tool?, includeSchema?, limit? }) then await tools.<server>.<tool>(args).`
      : "";
  return `${base}${openCode}${websearchRouting}${proxied} Combine independent read-only calls in one script with Promise.allSettled and return a compact JSON-serializable summary. Use native read for single small files and native shell for commands that need external binaries or modify files.`;
}

function scrubUnknownValue(value: unknown, scrub: boolean): unknown {
  if (typeof value === "string") return scrub ? scrubSecrets(value) : value;
  if (Array.isArray(value)) return value.map((item) => scrubUnknownValue(item, scrub));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubUnknownValue(v, scrub);
    }
    return out;
  }
  return value;
}

function truncateStringFields(value: unknown, perFieldCap: number): unknown {
  if (typeof value === "string") {
    return value.length > perFieldCap ? `${value.slice(0, Math.max(0, perFieldCap - TOOL_INPUT_TRUNCATE_SUFFIX.length))}${TOOL_INPUT_TRUNCATE_SUFFIX}` : value;
  }
  if (Array.isArray(value)) return value.map((item) => truncateStringFields(item, perFieldCap));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = truncateStringFields(v, perFieldCap);
    }
    return out;
  }
  return value;
}

export function serializeCappedToolInput(
  normalized: unknown,
  options?: { readonly scrub?: boolean; readonly maxChars?: number },
): string {
  const scrub = options?.scrub ?? true;
  const maxChars = options?.maxChars ?? DEFAULT_TOOL_INPUT_MAX_CHARS;
  const prepared = scrubUnknownValue(normalized ?? {}, scrub);
  const rawJson = JSON.stringify(prepared) ?? "{}";
  if (rawJson.length <= maxChars) return rawJson;

  for (const fieldCap of [Math.max(256, Math.floor(maxChars * 0.75)), 2_048, 1_024, 512, 256, 128]) {
    const shrunk = truncateStringFields(prepared, fieldCap);
    const json = JSON.stringify(shrunk) ?? "{}";
    if (json.length <= maxChars) return json;
  }

  return JSON.stringify({
    truncated: true,
    preview: rawJson.slice(0, Math.max(0, maxChars - 64)),
  });
}

function readExitCodeFromRecord(obj: Record<string, unknown>): number | undefined {
  const code = obj.exitCode ?? obj.exit_code;
  return typeof code === "number" && Number.isFinite(code) ? code : undefined;
}

function readExitCodeFromValue(value: unknown): number | undefined {
  if (typeof value === "string") {
    const t = value.trim();
    if (!t.startsWith("{") || !t.endsWith("}")) return undefined;
    try {
      const parsed = JSON.parse(t);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return readExitCodeFromRecord(parsed as Record<string, unknown>);
      }
    } catch {}
    return undefined;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return readExitCodeFromRecord(value as Record<string, unknown>);
  }
  return undefined;
}

export function extractToolExitCode(update: AcpSessionUpdate, unwrapped?: unknown): number | undefined {
  const fromRawOutput = readExitCodeFromValue(update.rawOutput);
  if (fromRawOutput !== undefined) return fromRawOutput;
  if (Array.isArray(update.content)) {
    for (const block of update.content as any[]) {
      const text =
        block?.type === "text" && typeof block.text === "string"
          ? block.text
          : block?.content?.type === "text" && typeof block.content.text === "string"
            ? block.content.text
            : undefined;
      if (text !== undefined) {
        const fromBlock = readExitCodeFromValue(text);
        if (fromBlock !== undefined) return fromBlock;
      }
    }
  }
  if (typeof unwrapped === "string") {
    const m = /\[exit code:\s*(-?\d+)\]\s*$/.exec(unwrapped.trimEnd());
    if (m?.[1] !== undefined) {
      const parsed = Number(m[1]);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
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

const FORM_ALLOWED_STRING_FORMATS = new Set(["email", "uri", "date", "date-time"]);

export interface FoldedOtherMeta {
  readonly otherKey: string;
  readonly optionValues: ReadonlySet<string>;
  readonly multi: boolean;
}

function extractSchemaOptions(schema: Record<string, unknown> | undefined): Array<{ value: string; label: string; description?: string }> {
  if (!schema || typeof schema !== "object") return [];
  const rawChoices = Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(schema.anyOf) ? schema.anyOf : undefined;
  if (rawChoices) {
    const out: Array<{ value: string; label: string; description?: string }> = [];
    for (const choice of rawChoices) {
      if (!choice || typeof choice !== "object") continue;
      const val = (choice as any).const;
      if (val === undefined || val === null) continue;
      const value = String(val);
      const label = typeof (choice as any).title === "string" && (choice as any).title.trim() ? (choice as any).title.trim() : value;
      const description = typeof (choice as any).description === "string" && (choice as any).description.trim() ? (choice as any).description.trim() : undefined;
      out.push({ value, label, ...(description ? { description } : {}) });
    }
    return out;
  }
  if (Array.isArray(schema.enum)) {
    return schema.enum.filter((v) => v !== undefined && v !== null).map((v) => ({ value: String(v), label: String(v) }));
  }
  return [];
}

/** Maps an ACP `elicitation/create` request into OpenCode `Form.CreatePayload` fields and companion `_other` folding metadata. */
export function mapElicitationToOpenCodeForm(params: AcpElicitationRequestParams): {
  readonly title: string;
  readonly fields: any[];
  readonly foldedOtherKeys: Map<string, FoldedOtherMeta>;
} {
  const title = typeof params.message === "string" && params.message.trim() ? params.message.trim() : "Antigravity Question";
  const schema = params.requestedSchema && typeof params.requestedSchema === "object" ? params.requestedSchema : {};
  const rawProps = schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
    ? (schema.properties as Record<string, any>)
    : {};
  const requiredKeys = new Set<string>(Array.isArray(schema.required) ? schema.required.map(String) : []);
  const propKeys = Object.keys(rawProps);
  const foldedOtherKeys = new Map<string, FoldedOtherMeta>();
  const skippedOtherKeys = new Set<string>();

  for (const key of propKeys) {
    const prop = rawProps[key];
    if (!prop || typeof prop !== "object") continue;
    const otherKey = `${key}_other`;
    const otherProp = rawProps[otherKey];
    if (!otherProp || typeof otherProp !== "object" || otherProp.type !== "string") continue;
    if (prop.type === "string") {
      const opts = extractSchemaOptions(prop);
      if (opts.length > 0) {
        foldedOtherKeys.set(key, { otherKey, optionValues: new Set(opts.map((o) => o.value)), multi: false });
        skippedOtherKeys.add(otherKey);
      }
    } else if (prop.type === "array" && prop.items && typeof prop.items === "object") {
      const opts = extractSchemaOptions(prop.items as Record<string, unknown>);
      if (opts.length > 0) {
        foldedOtherKeys.set(key, { otherKey, optionValues: new Set(opts.map((o) => o.value)), multi: true });
        skippedOtherKeys.add(otherKey);
      }
    }
  }

  const fields: any[] = [];
  for (const key of propKeys) {
    if (skippedOtherKeys.has(key)) continue;
    const prop = rawProps[key];
    if (!prop || typeof prop !== "object") continue;
    const fieldTitle = typeof prop.title === "string" && prop.title.trim() ? prop.title.trim() : key;
    const description = typeof prop.description === "string" && prop.description.trim() ? prop.description.trim() : undefined;
    const base: Record<string, unknown> = {
      key,
      title: fieldTitle,
      ...(description ? { description } : {}),
      ...(requiredKeys.has(key) ? { required: true } : {}),
    };

    if (prop.type === "array" && prop.items && typeof prop.items === "object") {
      const options = extractSchemaOptions(prop.items as Record<string, unknown>);
      if (options.length > 0) {
        const field: Record<string, unknown> = { ...base, type: "multiselect", options };
        if (foldedOtherKeys.has(key)) field.custom = true;
        if (typeof prop.minItems === "number") field.minItems = prop.minItems;
        if (typeof prop.maxItems === "number") field.maxItems = prop.maxItems;
        if (Array.isArray(prop.default)) field.default = prop.default.map(String);
        fields.push(field);
        continue;
      }
    }
    if (prop.type === "boolean") {
      const field: Record<string, unknown> = { ...base, type: "boolean" };
      if (typeof prop.default === "boolean") field.default = prop.default;
      fields.push(field);
      continue;
    }
    if (prop.type === "integer" || prop.type === "number") {
      const field: Record<string, unknown> = { ...base, type: prop.type };
      if (typeof prop.minimum === "number") field.minimum = prop.minimum;
      if (typeof prop.maximum === "number") field.maximum = prop.maximum;
      if (typeof prop.default === "number") field.default = prop.default;
      fields.push(field);
      continue;
    }
    const options = extractSchemaOptions(prop);
    const field: Record<string, unknown> = { ...base, type: "string" };
    if (options.length > 0) {
      field.options = options;
      if (foldedOtherKeys.has(key)) field.custom = true;
    } else {
      if (typeof prop.format === "string" && FORM_ALLOWED_STRING_FORMATS.has(prop.format)) field.format = prop.format;
      if (typeof prop.minLength === "number") field.minLength = prop.minLength;
      if (typeof prop.maxLength === "number") field.maxLength = prop.maxLength;
      if (typeof prop.pattern === "string") field.pattern = prop.pattern;
      if (typeof prop.placeholder === "string") field.placeholder = prop.placeholder;
    }
    if (typeof prop.default === "string") field.default = prop.default;
    fields.push(field);
  }

  if (fields.length === 0) fields.push({ key: "response", type: "string", title });
  return { title, fields, foldedOtherKeys };
}

/** Maps an OpenCode form answer back into ACP elicitation schema keys (splitting custom values into `*_other`). */
export function mapFormAnswerToElicitationContent(
  answer: Record<string, unknown>,
  foldedOtherKeys: ReadonlyMap<string, FoldedOtherMeta>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(answer ?? {})) {
    const fold = foldedOtherKeys.get(key);
    if (!fold) {
      out[key] = val;
      continue;
    }
    if (fold.multi && Array.isArray(val)) {
      const known: string[] = [];
      const custom: string[] = [];
      for (const item of val) {
        const str = String(item);
        if (fold.optionValues.has(str)) known.push(str);
        else if (str.trim()) custom.push(str);
      }
      if (known.length > 0) out[key] = known;
      if (custom.length > 0) out[fold.otherKey] = custom.join(", ");
    } else if (typeof val === "string") {
      if (fold.optionValues.has(val)) out[key] = val;
      else if (val.trim()) out[fold.otherKey] = val;
    } else if (val !== undefined) {
      out[key] = val;
    }
  }
  return out;
}

function extractRawQuestionTexts(raw: unknown): string[] | undefined {
  const list = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>).questions : undefined;
  if (!Array.isArray(list)) return undefined;
  const out: string[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const q = (item as Record<string, unknown>).question;
    if (typeof q === "string" && q.trim()) out.push(q.trim());
  }
  return out.length > 0 ? out : undefined;
}

/** Extracts displayable question/answer entries from OpenCode form fields and raw form answers. */
export function extractQuestionAnswersFromForm(fields: readonly any[], answer: Record<string, unknown>): ResolvedQuestionItem[] {
  const items: ResolvedQuestionItem[] = [];
  for (const field of fields) {
    if (!field || typeof field !== "object") continue;
    const key = typeof field.key === "string" ? field.key : "";
    if (!key) continue;
    const labelByValue = new Map<string, string>();
    if (Array.isArray(field.options)) {
      for (const opt of field.options) {
        if (!opt || typeof opt !== "object") continue;
        if (typeof opt.value === "string") {
          const label = typeof opt.label === "string" && opt.label.trim() ? opt.label.trim() : opt.value;
          labelByValue.set(opt.value, label);
        }
      }
    }
    const raw = answer?.[key];
    const answers: string[] = [];
    if (Array.isArray(raw)) {
      for (const v of raw) {
        const str = String(v).trim();
        if (str) answers.push(labelByValue.get(str) ?? str);
      }
    } else if (typeof raw === "string") {
      const str = raw.trim();
      if (str) answers.push(labelByValue.get(str) ?? str);
    } else if (typeof raw === "boolean" || typeof raw === "number") {
      answers.push(String(raw));
    }
    const question = typeof field.title === "string" && field.title.trim() ? field.title.trim() : key;
    items.push({ question, answers });
  }
  return items;
}

/** Formats answered questions into OpenCode's canonical question tool output string. */
export function formatQuestionToolOutput(items: readonly ResolvedQuestionItem[]): string {
  const pairs = items.map((item) => {
    const q = scrubSecrets(item.question).replace(/\s+/g, " ").trim();
    const a = item.answers.length > 0 ? scrubSecrets(item.answers.join(", ")).replace(/\s+/g, " ").trim() : "Unanswered";
    return `"${q}"="${a}"`;
  });
  return `User has answered your questions: ${pairs.join(", ")}.`;
}

/** Formats answered questions as a Markdown blockquote displayed below the completed question tool row. */
export function formatQuestionAnswersMarkdown(items: readonly ResolvedQuestionItem[]): string {
  if (items.length === 0) return "";
  const clean = (s: string) => scrubSecrets(s).replace(/\r?\n+/g, " ").trim();
  return items
    .map((item) => {
      const q = clean(item.question);
      const rawA = item.answers.length > 0 ? clean(item.answers.join(", ")) : "Unanswered";
      const a = rawA.replace(/\*/g, "\\*");
      return `> ${q}  \n> **${a}**`;
    })
    .join("\n>\n");
}

// OpenCode 2.4.5 ctx.session.form.create omits Location.Service on form.created SSE events, so Desktop drops them until reload.
function createSessionFormViaCli(
  sessionID: string,
  payload: { readonly title: string; readonly fields: unknown[]; readonly metadata: Record<string, unknown> },
): Promise<string | undefined> {
  if (!path.basename(process.execPath).toLowerCase().includes("opencode")) {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["api", "post", `/api/session/${encodeURIComponent(sessionID)}/form`, "--data", JSON.stringify(payload)],
      { cwd: os.tmpdir(), windowsHide: true, timeout: 10_000, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          resolve(undefined);
          return;
        }
        try {
          const parsed = JSON.parse(String(stdout ?? ""));
          const id = parsed?.data?.id ?? parsed?.id;
          resolve(typeof id === "string" && id.trim() ? id.trim() : undefined);
        } catch {
          resolve(undefined);
        }
      },
    );
  });
}

/** ACP session bridge for Antigravity without outer system prompt injection. */
export function isInteractionPermissionRequest(params: AcpPermissionRequestParams): boolean {
  const opts = params.options ?? [];
  if (opts.length === 0) return false;
  if (/^interaction_/i.test(String(params.toolCall?.toolCallId ?? ""))) return true;
  return opts.some((o) => /^interaction_/i.test(o.optionId));
}

/** Merges live discovered models with previously saved models, retaining vanished models as deprecated. */
export function mergeDiscoveredCatalog(
  live: readonly AcpDiscoveredModel[],
  saved: readonly AcpDiscoveredModel[],
  contextLimits?: ReadonlyMap<string, number>,
): readonly AcpDiscoveredModel[] {
  const savedById = new Map<string, AcpDiscoveredModel>();
  for (const m of saved) {
    if (!savedById.has(m.id)) savedById.set(m.id, m);
  }
  const liveIds = new Set(live.map((m) => m.id));
  const merged: AcpDiscoveredModel[] = [];
  for (const m of live) {
    const limit = m.contextLimit ?? contextLimits?.get(m.id) ?? savedById.get(m.id)?.contextLimit;
    merged.push({
      id: m.id,
      name: m.name,
      ...(m.family ? { family: m.family } : {}),
      variants: m.variants,
      defaultAcpModelId: m.defaultAcpModelId,
      ...(limit ? { contextLimit: limit } : {}),
    });
  }
  for (const [id, prev] of savedById) {
    if (liveIds.has(id)) continue;
    const limit = contextLimits?.get(id) ?? prev.contextLimit;
    merged.push({
      id: prev.id,
      name: prev.name,
      ...(prev.family ? { family: prev.family } : {}),
      variants: prev.variants,
      defaultAcpModelId: prev.defaultAcpModelId,
      ...(limit ? { contextLimit: limit } : {}),
      deprecated: true,
    });
  }
  return merged;
}

/** Safely parses a stored catalog payload into validated models, probed thought levels, and context limits. */
export function parseStoredCatalog(raw: unknown): {
  models: AcpDiscoveredModel[];
  probed: Map<string, readonly string[]>;
  contextLimits: Map<string, number>;
} {
  const models: AcpDiscoveredModel[] = [];
  const probed = new Map<string, readonly string[]>();
  const contextLimits = new Map<string, number>();
  if (!raw || typeof raw !== "object") return { models, probed, contextLimits };
  const isArray = Array.isArray(raw);
  const record = raw as Record<string, unknown>;
  if (!isArray && record.contextLimits && typeof record.contextLimits === "object") {
    for (const [modelId, value] of Object.entries(record.contextLimits as Record<string, unknown>)) {
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      const limit = Math.trunc(value);
      if (limit > 0) contextLimits.set(modelId, limit);
    }
  }
  const list = isArray ? (raw as readonly unknown[]) : Array.isArray(record.models) ? (record.models as readonly unknown[]) : [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    if (typeof m.id !== "string" || !m.id.trim() || typeof m.name !== "string" || typeof m.defaultAcpModelId !== "string") continue;
    const rawVars = Array.isArray(m.variants) ? m.variants : [];
    const variants = rawVars
      .filter(
        (v): v is { id: string; acpModelId: string; thoughtLevel?: string } =>
          Boolean(v && typeof v === "object" && typeof (v as any).id === "string" && typeof (v as any).acpModelId === "string"),
      )
      .map((v) => ({
        id: v.id,
        acpModelId: v.acpModelId,
        ...(typeof v.thoughtLevel === "string" ? { thoughtLevel: v.thoughtLevel } : {}),
      }));
    if (typeof m.contextLimit === "number" && Number.isFinite(m.contextLimit)) {
      const stored = Math.trunc(m.contextLimit);
      if (stored > 0 && !contextLimits.has(m.id)) contextLimits.set(m.id, stored);
    }
    const itemLimit =
      typeof m.contextLimit === "number" && Number.isFinite(m.contextLimit) && Math.trunc(m.contextLimit) > 0
        ? Math.trunc(m.contextLimit)
        : contextLimits.get(m.id);
    models.push({
      id: m.id,
      name: m.name,
      ...(typeof m.family === "string" ? { family: m.family } : {}),
      variants,
      defaultAcpModelId: m.defaultAcpModelId,
      ...(itemLimit ? { contextLimit: itemLimit } : {}),
      ...(m.deprecated === true ? { deprecated: true } : {}),
    });
  }
  if (!isArray && record.probed && typeof record.probed === "object") {
    for (const [modelId, levels] of Object.entries(record.probed as Record<string, unknown>)) {
      if (Array.isArray(levels)) {
        probed.set(
          modelId,
          levels.filter((l): l is string => typeof l === "string" && l.trim().length > 0),
        );
      }
    }
  }
  return { models, probed, contextLimits };
}

/** Returns true only when session data carries a real live model list. */
export function hasLiveModelSource(source: { readonly models?: unknown; readonly configOptions?: unknown } | undefined): boolean {
  const models = source?.models as { availableModels?: unknown } | undefined;
  if (Array.isArray(models?.availableModels) && models.availableModels.length > 0) return true;
  return (
    Array.isArray(source?.configOptions) &&
    (source.configOptions as readonly any[]).some((c: any) => c?.id === "model" && Array.isArray(c?.options) && c.options.length > 0)
  );
}

function connectionKey(conn: unknown): string {
  if (!conn || typeof conn !== "object") return "";
  const info = conn as { readonly type?: unknown; readonly id?: unknown; readonly name?: unknown; readonly method?: unknown };
  const parts = [info.type, info.id, info.name, info.method].map((v) => (typeof v === "string" ? v : ""));
  return parts.some((p) => p !== "") ? parts.join("|") : "";
}

export class AgySessionBridge {
  private sessions = new Map<string, BridgeSession>();
  private catalog: readonly AcpDiscoveredModel[] = FALLBACK_MODELS;
  private cooldownsByBucket = new Map<CooldownBucket, CooldownEntry>();
  private tosDisabledState?: { readonly identity: string; readonly reason: string };
  private lastEmittedBlockKey = "none||";
  private lastAuthIdentity?: string;
  private cooldownLoadPromise?: Promise<void>;
  private disposed = false;
  private activeProcs = new Set<AcpProcess>();
  private intentionallyDisposed = new WeakSet<AcpProcess>();
  private reaperTimer?: ReturnType<typeof setInterval>;
  private pendingCommandReplies = new Map<string, { readonly commandText: string; readonly reply: string }>();
  private readonly recentAutoTitles = new Map<string, number>();
  private readonly recentUserRenames = new Map<string, string>();
  private pendingForms = new Map<
    string,
    {
      readonly sessionID: string;
      readonly formID: string;
      readonly resolveAccept: (rawAnswer: Record<string, unknown>) => void;
      readonly resolveCancel: () => void;
      readonly cleanup: () => void;
    }
  >();
  private codeModeWarning?: string;
  private skillBridgeWarning?: string;
  private worktreeBridgeWarning?: string;
  private subagentWarning?: string;
  private quotaBridgeInfo: QuotaBridgeStatusInfo = { enabled: true, active: false };
  private startupWarnings: Array<{ readonly category: string; readonly message: string }> = [];
  private forwardedMcpNames: string[] = [];
  private lastKnownCommandCount?: number;
  private lastAuthSummary?: { readonly method?: string; readonly source: ResolvedBridgeAuth["source"]; readonly connectionLabel?: string; readonly warning?: string; readonly apiKeyFingerprint?: string };
  private activeSourceConnection: unknown = undefined;
  private lastKnownAgyVersion?: string;
  private probedThoughtLevels = new Map<string, readonly string[]>();
  private contextLimitsByModel = new Map<string, number>();
  private catalogHydratedFromSource = false;
  private catalogWriteChain: Promise<void> = Promise.resolve();
  private catalogProbePromise?: Promise<AgyProbeOutcome>;
  private catalogProbeAbort?: AbortController;
  private catalogProbeAuthIdentity?: string;
  private pendingReprobeAfterAbort = false;
  private lastSessionCatalogSource?: { readonly models?: unknown; readonly configOptions?: unknown };
  private pendingPermissions = new Map<symbol, { readonly sessionID: string; readonly cancel: () => void }>();
  private readonly pendingForks = new Map<string, Promise<void>>();
  private activeTurnSlots = 0;
  private turnSlotWaiters: Array<{
    readonly resolve: (release: () => void) => void;
    readonly reject: (err: Error) => void;
    readonly cleanup: () => void;
  }> = [];
  private readonly bridgeOptions: AgyBridgeOptions;
  private readonly codeModeHost?: CodeModeHost;
  private readonly skillBridgeHost?: SkillBridgeHost;
  private readonly worktreeBridgeHost?: WorktreeBridgeHost;
  private readonly locationKey: string;
  private readonly resolveSessionProviderID?: (sessionID: string) => Promise<string | undefined>;
  private readonly disposeAbort = new AbortController();
  private disposePromise?: Promise<void>;
  private createProcFn: (options: AcpProcessOptions) => AcpProcess;
  private readonly resolveBinaryDiagnosticFn: () => AgyBinaryDiagnostic;

  constructor(
    private readonly ctx: BridgeContext,
    private readonly defaultCwd: string,
    options?: AgyBridgeOptions & { readonly createProc?: (options: AcpProcessOptions) => AcpProcess },
  ) {
    this.bridgeOptions = options ?? {};
    this.locationKey = handoverLocationKey(defaultCwd);
    this.resolveSessionProviderID = options?.resolveSessionProviderID;
    if (normalizeCodeModeOptions(options?.codeMode).enabled) {
      this.codeModeHost = new CodeModeHost(
        defaultCwd,
        options?.codeMode,
        () => this.bridgeOptions.getOpenCodeMcpServers?.() ?? [],
        {
          projectID: ctx.location?.project?.id,
          model: ctx.model,
          provider: ctx.provider,
          worktree: ctx.worktree,
          isWebsearchDisabled: options?.isWebsearchDisabled,
          refreshWebsearchDisabled: options?.refreshWebsearchDisabled,
          needsWebsearchRefresh: options?.needsWebsearchRefresh,
          websearch: ctx.websearch,
          permission: ctx.permission,
        },
        (sessionID) => this.sessions.get(sessionID)?.agent,
      );
    }
    if (options?.skills !== false) {
      this.skillBridgeHost = new SkillBridgeHost(
        async (sessionID, cwd) => {
          const session = this.sessions.get(sessionID);
          if (!session?.openCodeSkills?.length) return [];
          const resolved = await resolveOpenCodeSkills(session.openCodeSkills, cwd, { skillApi: this.ctx.skill });
          session.resolvedOpenCodeSkills = resolved;
          return resolved;
        },
        {
          skillApi: this.ctx.skill,
          permission: this.ctx.permission,
          getSessionAgent: (sessionID) => this.sessions.get(sessionID)?.agent,
        },
      );
    }
    if (options?.worktrees !== false) {
      this.worktreeBridgeHost = new WorktreeBridgeHost(
        { projectID: ctx.location?.project?.id, worktree: ctx.worktree, session: ctx.session, permission: ctx.permission },
        (sessionID) => this.sessions.get(sessionID)?.agent,
      );
    }
    this.subagentWarning = options?.subagentWarning;
    this.createProcFn = options?.createProc ?? ((opts) => new AcpProcess(opts));
    this.resolveBinaryDiagnosticFn = options?.resolveBinaryDiagnostic ?? (() => resolveAgyBinaryDiagnostic());
    this.reaperTimer = setInterval(() => void this.reapIdleSessions(), Math.min(SESSION_IDLE_TIMEOUT_MS, 60_000));
    this.reaperTimer.unref?.();
    if (options?.disableHandover !== true) this.adoptHandoverProcesses();
  }

  async refreshCodeModeWebsearchState(directory?: string): Promise<boolean> {
    if (!this.codeModeHost) return false;
    return this.codeModeHost.refreshWebsearchState(directory ?? this.defaultCwd);
  }

  async reconcileCodeModeMcpClients(): Promise<void> {
    if (!this.codeModeHost) return;
    await this.codeModeHost.reconcileProxiedClients();
  }

  invalidateCodeModeMcpTools(serverName?: string): void {
    this.codeModeHost?.invalidateProxiedToolList(serverName);
  }

  private adoptHandoverProcesses(): void {
    const handover = handoverRegistry.get(this.locationKey);
    if (!handover) return;
    handoverRegistry.delete(this.locationKey);
    if (handover.timer) clearTimeout(handover.timer);
    for (const parked of handover.entries) {
      const proc = parked.proc;
      if (proc.isClosed) {
        void proc.dispose(0).catch(() => {});
        continue;
      }
      const s = this.getOrCreateSession(parked.sessionID);
      s.cwd = parked.cwd;
      s.proc = proc;
      s.acpSessionId = undefined;
      s.authIdentity = parked.authIdentity;
      s.lastContextUsed = parked.lastContextUsed;
      s.lastActivityAt = parked.lastActiveAt;
      s.hasPluginHostedMcp = false;
      s.lastMcpSignature = parked.mcpSignature;
      this.activeProcs.add(proc);
      proc.rebindHandlers({
        onUpdate: (_sid, update) => this.handleAcpUpdate(s, update),
        onPermissionRequest: (params) => this.handlePermissionRequest(s, params),
        onElicitationRequest: typeof this.ctx.session?.form?.create === "function" ? (params) => this.handleElicitationRequest(s, params) : undefined,
        onExit: (code, signal, tail) => this.handleProcExit(s, proc, code, signal, tail, false),
      });
    }
  }

  async migrateLegacyIntegrationConnection(): Promise<{ readonly fallbackEnabled: boolean }> {
    const hasEnvGeminiKey = (): boolean =>
      Object.entries(process.env).some(([k, v]) => (process.platform === "win32" ? k.toLowerCase() === "gemini_api_key" : k === "GEMINI_API_KEY") && !!v?.trim());
    const existingConn = await this.ctx.integration?.connection?.active?.(ACP_PROVIDER_ID).catch(() => undefined);
    const migrated = Boolean(await this.ctx.storage.get(INTEGRATION_MIGRATED_STORAGE_KEY).catch(() => undefined));
    if (existingConn) {
      if (!migrated) await this.ctx.storage.set(INTEGRATION_MIGRATED_STORAGE_KEY, true).catch(() => {});
      return { fallbackEnabled: false };
    }
    const explicitAuth = resolveAuthMethodDetailed(this.bridgeOptions.authMethod);
    if (explicitAuth.method === "gemini-api-key" && hasEnvGeminiKey()) {
      this.addStartupWarning("auth", 'Using legacy authMethod "gemini-api-key" with GEMINI_API_KEY env var. Run /connect -> Antigravity Client (ACP) -> Gemini API key to migrate to OpenCode credentials.');
      return { fallbackEnabled: true };
    }
    if (migrated) {
      return { fallbackEnabled: false };
    }
    const rawCatalog = await this.ctx.storage.get(CATALOG_STORAGE_KEY).catch(() => undefined);
    const hasPriorCatalog = Boolean(rawCatalog && typeof rawCatalog === "object");
    const hasExplicitExternal = (explicitAuth.source === "option" || explicitAuth.source === "environment") && explicitAuth.method !== "gemini-api-key";
    if (!hasPriorCatalog && !hasExplicitExternal) {
      await this.ctx.storage.set(INTEGRATION_MIGRATED_STORAGE_KEY, true).catch(() => {});
      return { fallbackEnabled: false };
    }
    const methodID = explicitAuth.method && explicitAuth.method !== "gemini-api-key" ? explicitAuth.method : "oauth-personal";
    if (typeof this.ctx.integration?.connect?.external === "function") {
      try {
        await this.ctx.integration.connect.external({ integrationID: ACP_PROVIDER_ID, methodID, label: "Antigravity CLI" });
      } catch (err) {
        this.addStartupWarning("auth", `Could not auto-migrate existing Antigravity login to /connect (${scrubSecrets(err instanceof Error ? err.message : String(err))}). Run /connect to manage credentials.`);
        return { fallbackEnabled: true };
      }
      await this.ctx.storage.set(INTEGRATION_MIGRATED_STORAGE_KEY, true).catch(() => {});
      return { fallbackEnabled: false };
    }
    return { fallbackEnabled: true };
  }

  getSourceConnection(): unknown {
    return this.activeSourceConnection;
  }

  /**
   * Reports whether the last resolved auth used a Gemini API key connection.
   *
   * @returns `true` for a `gemini-api-key` auth method; subscription, OAuth, and ADC connections return `false`.
   */
  isApiKeyAuth(): boolean {
    return this.lastAuthSummary?.method === "gemini-api-key";
  }

  /**
   * Returns the OpenCode reference provider ID whose pricing catalog matches the last resolved auth method.
   *
   * @returns `"google"` for `gemini-api-key`, `"google-vertex"` for `agent-platform`, or `undefined` for OAuth/cached auth.
   */
  getPricingProviderId(): "google" | "google-vertex" | undefined {
    const method = this.lastAuthSummary?.method;
    if (method === "gemini-api-key") return "google";
    if (method === "agent-platform") return "google-vertex";
    return undefined;
  }

  async resolveAuth(): Promise<ResolvedBridgeAuth> {
    let connection: any;
    try {
      connection = await this.ctx.integration?.connection?.active?.(ACP_PROVIDER_ID);
    } catch {
      connection = undefined;
    }
    if (connection) {
      let credential: any;
      try {
        const resolvedCredential = await this.ctx.integration?.connection?.resolve?.(connection);
        credential = resolvedCredential?.credential ?? resolvedCredential;
      } catch {
        credential = undefined;
      }
      const connectionLabel = typeof connection?.label === "string" && connection.label.trim() ? connection.label.trim() : undefined;
      if (credential?.type === "key" && typeof credential.key === "string" && credential.key.trim().length > 0) {
        const trimmedKey = credential.key.trim();
        const keyFp = createHash("sha256").update(trimmedKey).digest("hex").slice(0, 16);
        const identity = `conn:${String(connection.id ?? connection.name ?? "key")}#key:${keyFp}`;
        this.lastAuthIdentity = identity;
        this.lastAuthSummary = { method: "gemini-api-key", source: "connection", apiKeyFingerprint: keyFp, ...(connectionLabel ? { connectionLabel } : {}) };
        this.activeSourceConnection = connection;
        return { method: "gemini-api-key", source: "connection", apiKey: trimmedKey, identity, connection, ...(connectionLabel ? { connectionLabel } : {}) };
      }
      if (credential?.type === "external" && typeof credential.methodID === "string" && isKnownAcpAuthMethod(credential.methodID)) {
        const identity = `conn:${String(connection.id ?? connection.name ?? credential.methodID)}:${credential.methodID}`;
        this.lastAuthIdentity = identity;
        this.lastAuthSummary = { method: credential.methodID, source: "connection", ...(connectionLabel ? { connectionLabel } : {}) };
        this.activeSourceConnection = connection;
        return { method: credential.methodID, source: "connection", identity, connection, ...(connectionLabel ? { connectionLabel } : {}) };
      }
    }
    this.activeSourceConnection = undefined;
    const detail = resolveAuthMethodDetailed(this.bridgeOptions.authMethod);
    const identity = `${detail.source}:${detail.method ?? "cached"}`;
    this.lastAuthIdentity = identity;
    this.lastAuthSummary = { ...(detail.method ? { method: detail.method } : {}), source: detail.source, ...(detail.warning ? { warning: detail.warning } : {}) };
    return { ...(detail.method ? { method: detail.method } : {}), source: detail.source, identity, ...(detail.warning ? { warning: detail.warning } : {}) };
  }

  async publishConnectionStatus(problem?: { readonly message: string; readonly url?: string }, secrets?: readonly string[]): Promise<void> {
    if (!this.ctx.integration?.connection?.status || !this.ctx.integration?.connection?.active) return;
    let connection: any;
    try {
      connection = await this.ctx.integration?.connection?.active?.(ACP_PROVIDER_ID);
    } catch {
      return;
    }
    if (!connection) return;
    try {
      await this.ctx.integration?.connection?.status?.({
        integrationID: ACP_PROVIDER_ID,
        connection,
        status: problem ? { status: "needs_auth", message: scrubSecrets(problem.message, secrets), ...(problem.url ? { url: problem.url } : {}) } : undefined,
      });
    } catch {}
  }

  async syncConnectionHealth(): Promise<void> {
    const diagnostic = this.resolveBinaryDiagnosticFn();
    if (diagnostic.error) {
      await this.publishConnectionStatus({ message: diagnostic.error, url: ANTIGRAVITY_DOCS_URL });
      return;
    }
    if (!diagnostic.path) {
      await this.publishConnectionStatus({
        message: 'Antigravity CLI ("agy") was not found. Install Antigravity CLI, sign in with "agy", and ensure "agy" is on PATH (or set AGY_BIN).',
        url: ANTIGRAVITY_DOCS_URL,
      });
      return;
    }
    const auth = await this.resolveAuth();
    if (auth.method === "gemini-api-key" && !auth.apiKey) {
      const hasEnvKey = Object.entries(process.env).some(([k, v]) => (process.platform === "win32" ? k.toLowerCase() === "gemini_api_key" : k === "GEMINI_API_KEY") && !!v?.trim());
      if (!hasEnvKey) {
        await this.publishConnectionStatus({ message: "Gemini API key is missing. Connect a Gemini API key via /connect or set GEMINI_API_KEY.", url: GEMINI_API_KEY_URL });
        return;
      }
    }
    const tosDisabled = this.getTosDisabledState(auth.identity);
    if (tosDisabled) {
      await this.publishConnectionStatus({ message: tosDisabled.reason, url: ANTIGRAVITY_TERMS_URL });
      return;
    }
    await this.publishConnectionStatus(undefined);
  }

  /**
   * Re-resolves auth after a credential change, restarts mismatched idle ACP processes, and reloads the
   * provider catalog when the active integration connection changed.
   *
   * @param integrationID Integration that changed; changes for other integrations are ignored.
   * @returns `true` when the provider catalog was reloaded.
   */
  async handleCredentialChanged(integrationID?: string): Promise<boolean> {
    if (integrationID && integrationID !== ACP_PROVIDER_ID) return false;
    const prevIdentity = this.lastAuthIdentity;
    const prevKey = connectionKey(this.activeSourceConnection);
    const prevPricingProvider = this.getPricingProviderId();
    const hadBlock = this.getGlobalBlockState(prevIdentity).kind !== "none";
    const auth = await this.resolveAuth();
    this.tosDisabledState = undefined;
    if (prevIdentity !== undefined && auth.identity !== prevIdentity) {
      this.clearAllBreakers();
    } else {
      this.clearGlobalBreaker();
    }
    this.notifyBlockStateChanged({ force: hadBlock, identity: auth.identity });
    await this.syncConnectionHealth().catch(() => {});
    for (const [sid, s] of [...this.sessions.entries()]) {
      if (s.proc && !s.activeTurn && s.authIdentity !== auth.identity) {
        await this.disposeSessionProcess(sid).catch(() => {});
      }
    }
    const reloaded = connectionKey(auth.connection) !== prevKey || this.getPricingProviderId() !== prevPricingProvider;
    if (reloaded) {
      await this.ctx.provider.reload().catch(() => {});
    }
    const shouldProbe =
      !this.disposed &&
      (integrationID === ACP_PROVIDER_ID || reloaded || auth.identity !== prevIdentity) &&
      (Boolean(auth.connection) || typeof this.ctx.integration?.connection?.active !== "function");
    if (shouldProbe) {
      if (this.catalogProbePromise && this.catalogProbeAuthIdentity && this.catalogProbeAuthIdentity !== auth.identity) {
        this.catalogProbeAbort?.abort(new Error("Credential changed during catalog probe"));
        if (!this.pendingReprobeAfterAbort) {
          this.pendingReprobeAfterAbort = true;
          const stale = this.catalogProbePromise;
          void stale.catch(() => {}).then(() => {
            this.pendingReprobeAfterAbort = false;
            if (!this.disposed) void this.probeCatalogAndHealth({ force: true });
          });
        }
      } else {
        void this.probeCatalogAndHealth({ force: true });
      }
    }
    return reloaded;
  }

  /** Reports whether a real model catalog has already been hydrated from storage or ACP. */
  hasHydratedCatalog(): boolean {
    return this.catalogHydratedFromSource;
  }

  /**
   * Checks whether startup should run the one-shot background catalog/health probe:
   * no persisted catalog yet, an active `agy-client` connection, an existing `agy` binary,
   * and a non-temporary workspace directory.
   */
  canStartEmptyCatalogProbe(): boolean {
    if (this.disposed || this.catalogHydratedFromSource || isTempDirectory(this.defaultCwd)) return false;
    if (!this.activeSourceConnection) return false;
    const diagnostic = this.resolveBinaryDiagnosticFn();
    return Boolean(diagnostic.path && !diagnostic.error);
  }

  /** Runs the one-shot empty-catalog startup probe when all startup preconditions hold. */
  async maybeStartEmptyCatalogProbe(): Promise<AgyProbeOutcome> {
    if (this.disposed) return { status: "skipped", reason: "disposed" };
    if (this.catalogHydratedFromSource) return { status: "skipped", reason: "catalog-hydrated" };
    if (isTempDirectory(this.defaultCwd)) return { status: "skipped", reason: "temp-directory" };
    const diagnostic = this.resolveBinaryDiagnosticFn();
    if (diagnostic.error || !diagnostic.path) {
      return { status: "skipped", reason: diagnostic.error ? "binary-invalid" : "binary-missing" };
    }
    const activeConnection =
      this.activeSourceConnection ??
      (await this.ctx.integration?.connection?.active?.(ACP_PROVIDER_ID).catch(() => undefined));
    if (!activeConnection) return { status: "skipped", reason: "no-active-connection" };
    return this.probeCatalogAndHealth({ force: false });
  }

  /**
   * Runs a single serialized ACP catalog and auth health probe, coalescing concurrent callers
   * so probes never overlap. Never retries automatically and never runs prompts.
   */
  probeCatalogAndHealth(options?: { readonly force?: boolean }): Promise<AgyProbeOutcome> {
    if (this.disposed) return Promise.resolve({ status: "skipped", reason: "disposed" });
    if (this.catalogProbePromise) return this.catalogProbePromise;
    if (!options?.force && this.catalogHydratedFromSource) {
      return Promise.resolve({ status: "skipped", reason: "catalog-hydrated" });
    }
    const abortController = new AbortController();
    const onDispose = () => abortController.abort(new Error("opencode-agy-client plugin was disposed"));
    this.disposeAbort.signal.addEventListener("abort", onDispose, { once: true });
    this.catalogProbeAbort = abortController;

    const run = this.executeCatalogAndHealthProbe(options, abortController.signal).finally(() => {
      this.disposeAbort.signal.removeEventListener("abort", onDispose);
      if (this.catalogProbePromise === run) {
        this.catalogProbePromise = undefined;
        this.catalogProbeAuthIdentity = undefined;
      }
      if (this.catalogProbeAbort === abortController) this.catalogProbeAbort = undefined;
    });
    this.catalogProbePromise = run;
    return run;
  }

  /** Awaits any in-flight catalog probe and queued catalog storage writes. */
  async waitForCatalogProbe(): Promise<void> {
    while (this.catalogProbePromise || this.pendingReprobeAfterAbort) {
      if (this.catalogProbePromise) {
        await this.catalogProbePromise.catch(() => {});
      } else {
        await Promise.resolve();
      }
    }
    await this.catalogWriteChain.catch(() => {});
  }

  private async executeCatalogAndHealthProbe(
    options: { readonly force?: boolean } | undefined,
    signal: AbortSignal,
  ): Promise<AgyProbeOutcome> {
    if (this.disposed || signal.aborted) {
      return { status: "skipped", reason: this.disposed ? "disposed" : "aborted" };
    }
    if (!options?.force && this.catalogHydratedFromSource) {
      return { status: "skipped", reason: "catalog-hydrated" };
    }
    const diagnostic = this.resolveBinaryDiagnosticFn();
    if (diagnostic.error || !diagnostic.path) {
      return { status: "skipped", reason: diagnostic.error ? "binary-invalid" : "binary-missing" };
    }
    const auth = await this.resolveAuth();
    if (this.disposed || signal.aborted) {
      return { status: "skipped", reason: this.disposed ? "disposed" : "aborted" };
    }
    this.catalogProbeAuthIdentity = auth.identity;
    const blocked = await this.checkGlobalBlockReason(auth.identity).catch(() => undefined);
    if (blocked) {
      return { status: "skipped", reason: blocked };
    }
    if (this.disposed || signal.aborted) {
      return { status: "skipped", reason: this.disposed ? "disposed" : "aborted" };
    }
    if (auth.method === "gemini-api-key" && !auth.apiKey) {
      const hasEnvKey = Object.entries(process.env).some(
        ([k, v]) => (process.platform === "win32" ? k.toLowerCase() === "gemini_api_key" : k === "GEMINI_API_KEY") && !!v?.trim(),
      );
      if (!hasEnvKey) {
        const message = "Gemini API key is missing. Connect a Gemini API key via /connect or set GEMINI_API_KEY.";
        await this.publishConnectionStatus({ message, url: GEMINI_API_KEY_URL });
        return { status: "error", reason: message };
      }
    }

    const runner = this.bridgeOptions.probeRunner ?? ((input: AgyProbeInput) => this.runDefaultCatalogAndHealthProbe(input));
    try {
      const probeResult = await runner({
        cwd: this.defaultCwd,
        auth,
        binaryPath: diagnostic.path,
        signal,
      });
      if (this.disposed || signal.aborted) {
        return { status: "skipped", reason: this.disposed ? "disposed" : "aborted" };
      }
      if (this.lastAuthIdentity && this.lastAuthIdentity !== auth.identity) {
        return { status: "skipped", reason: "auth-changed" };
      }
      if (typeof probeResult?.agentVersion === "string" && probeResult.agentVersion.trim()) {
        this.lastKnownAgyVersion = probeResult.agentVersion.trim();
      }
      if (probeResult && hasLiveModelSource(probeResult)) {
        this.updateCatalogFromSessionData(probeResult);
        await this.catalogWriteChain;
      }
      if (!this.disposed && !signal.aborted && (!this.lastAuthIdentity || this.lastAuthIdentity === auth.identity)) {
        await this.syncConnectionHealth().catch(() => {});
      }
      return { status: "ok" };
    } catch (err) {
      if (this.disposed || signal.aborted) {
        return { status: "skipped", reason: this.disposed ? "disposed" : "aborted" };
      }
      if (this.lastAuthIdentity && this.lastAuthIdentity !== auth.identity) {
        return { status: "skipped", reason: "auth-changed" };
      }
      const secrets = auth.apiKey ? [auth.apiKey] : undefined;
      const rawMessage = err instanceof Error ? err.message : String(err);
      const errorMessage = scrubSecrets(rawMessage, secrets);
      if (isTosDisabledError(errorMessage)) {
        this.latchTosDisabled(auth.identity, errorMessage);
        this.tripCircuitBreaker(errorMessage, "global");
      } else if (isGlobalBreakerError(errorMessage)) {
        this.tripCircuitBreaker(errorMessage, "global");
      }
      const statusUrl =
        isTosDisabledError(errorMessage) || /terms of service/i.test(errorMessage)
          ? ANTIGRAVITY_TERMS_URL
          : /gemini_api_key|api key/i.test(errorMessage)
            ? GEMINI_API_KEY_URL
            : ANTIGRAVITY_DOCS_URL;
      await this.publishConnectionStatus({ message: errorMessage, url: statusUrl }, secrets);
      return { status: "error", reason: errorMessage };
    }
  }

  private async runDefaultCatalogAndHealthProbe(input: AgyProbeInput): Promise<AgyProbeResult | undefined> {
    if (this.disposed || input.signal.aborted) return undefined;
    const proc = this.createProcFn({
      binaryPath: input.binaryPath,
      authMethod: input.auth.method,
      apiKey: input.auth.apiKey,
      mcpServers: [],
      onUpdate: () => {},
      onPermissionRequest: async () => ({ outcome: "cancelled" }),
      onElicitationRequest: undefined,
      onExit: () => {},
    });
    this.activeProcs.add(proc);
    const onAbort = () => {
      void proc.dispose(0).catch(() => {});
    };
    input.signal.addEventListener("abort", onAbort, { once: true });
    let acpSessionId: string | undefined;
    try {
      if (this.disposed || input.signal.aborted) return undefined;
      const initRes: any = await proc.initialize();
      const agyVer =
        proc.agentVersion ?? (typeof initRes?.agentInfo?.version === "string" ? initRes.agentInfo.version.trim() : undefined);
      if (this.disposed || input.signal.aborted) return undefined;
      const authed = await proc.authenticateIfConfigured(input.auth.method);
      if (this.disposed || input.signal.aborted) return undefined;
      const res: any = await proc.withAuthRetry(() => proc.newSession(input.cwd), authed);
      acpSessionId = typeof res?.sessionId === "string" && res.sessionId.trim() ? res.sessionId.trim() : undefined;
      return {
        ...(agyVer ? { agentVersion: agyVer } : {}),
        ...(res?.models !== undefined ? { models: res.models } : {}),
        ...(res?.configOptions !== undefined ? { configOptions: res.configOptions } : {}),
      };
    } finally {
      input.signal.removeEventListener("abort", onAbort);
      if (acpSessionId && !proc.isClosed && proc.supportsCloseSession() && !this.disposed && !input.signal.aborted) {
        await proc.closeSession(acpSessionId).catch(() => {});
      }
      this.intentionallyDisposed.add(proc);
      this.activeProcs.delete(proc);
      await proc.dispose(this.disposed || input.signal.aborted ? 0 : 1500).catch(() => {});
    }
  }

  getModels(): readonly AcpDiscoveredModel[] {
    return this.catalog;
  }

  private queueCatalogSync(task: () => Promise<void>): void {
    this.catalogWriteChain = this.catalogWriteChain
      .then(async () => {
        if (this.disposed) return;
        try {
          await task();
        } catch {}
      })
      .catch(() => {});
  }

  /** Loads the persisted model catalog from storage so startup avoids hardcoded fallback lists. */
  async hydrateCatalog(): Promise<void> {
    try {
      const raw = await this.ctx.storage.get(CATALOG_STORAGE_KEY);
      const parsed = parseStoredCatalog(raw);
      for (const [modelId, limit] of parsed.contextLimits) this.contextLimitsByModel.set(modelId, limit);
      for (const [modelId, levels] of parsed.probed) this.probedThoughtLevels.set(modelId, levels);
      if (parsed.models.length > 0) {
        this.catalog = parsed.models;
        this.catalogHydratedFromSource = true;
      }
    } catch {}
  }

  private updateCatalogFromSessionData(sessionResult?: { readonly models?: unknown; readonly configOptions?: unknown }, explicitModelId?: string): void {
    if (sessionResult?.models) {
      this.lastSessionCatalogSource = {
        models: sessionResult.models,
        ...(sessionResult.configOptions !== undefined ? { configOptions: sessionResult.configOptions } : {}),
      };
    } else if (sessionResult?.configOptions) {
      this.lastSessionCatalogSource = {
        models: this.lastSessionCatalogSource?.models,
        configOptions: sessionResult.configOptions,
      };
    }
    const configOptions = Array.isArray(sessionResult?.configOptions) ? sessionResult.configOptions : [];
    const modelOpt = configOptions.find((c: any) => c?.id === "model");
    const thoughtOpt = configOptions.find((c: any) => c?.id === "thought_level");
    const currentModel = explicitModelId ?? (typeof modelOpt?.currentValue === "string" ? modelOpt.currentValue.trim() : undefined);
    let probedUpdated = false;
    if (currentModel && thoughtOpt) {
      const levels = Array.isArray(thoughtOpt.options)
        ? thoughtOpt.options.map((o: any) => String(o?.value ?? "").trim()).filter(Boolean)
        : [];
      const prev = this.probedThoughtLevels.get(currentModel);
      if (JSON.stringify(prev) !== JSON.stringify(levels)) {
        this.probedThoughtLevels.set(currentModel, levels);
        probedUpdated = true;
      }
    }
    const source = this.lastSessionCatalogSource;
    if (!source) return;
    if (!hasLiveModelSource(source)) return;
    this.queueCatalogSync(async () => {
      const stored = parseStoredCatalog(await this.ctx.storage.get(CATALOG_STORAGE_KEY).catch(() => undefined));
      for (const [modelId, limit] of stored.contextLimits) {
        if (!this.contextLimitsByModel.has(modelId)) this.contextLimitsByModel.set(modelId, limit);
      }
      for (const [modelId, levels] of stored.probed) {
        if (!this.probedThoughtLevels.has(modelId)) this.probedThoughtLevels.set(modelId, levels);
      }
      const live = buildModelCatalog(
        source,
        this.probedThoughtLevels.size > 0 ? this.probedThoughtLevels : undefined,
        this.contextLimitsByModel.size > 0 ? this.contextLimitsByModel : undefined,
      );
      if (live.length === 0) return;
      const priorSaved = this.catalogHydratedFromSource ? [...this.catalog, ...stored.models] : stored.models;
      const merged = mergeDiscoveredCatalog(live, priorSaved, this.contextLimitsByModel);
      this.catalogHydratedFromSource = true;
      const catalogChanged = JSON.stringify(merged) !== JSON.stringify(this.catalog);
      this.catalog = merged;
      const probed: Record<string, readonly string[]> = {};
      for (const [k, v] of this.probedThoughtLevels) probed[k] = v;
      const contextLimits: Record<string, number> = {};
      for (const [k, v] of this.contextLimitsByModel) contextLimits[k] = v;
      if (
        probedUpdated ||
        catalogChanged ||
        JSON.stringify(merged) !== JSON.stringify(stored.models) ||
        Object.keys(probed).length !== stored.probed.size ||
        Object.keys(contextLimits).length !== stored.contextLimits.size
      ) {
        await this.ctx.storage.set(CATALOG_STORAGE_KEY, { version: 1, models: merged, probed, contextLimits });
      }
      if (catalogChanged) {
        await this.ctx.provider.reload().catch(() => {});
      }
    });
  }

  private recordModelContextLimit(rawModelId: string | undefined, size: number): void {
    if (typeof rawModelId !== "string" || !rawModelId.trim()) return;
    if (typeof size !== "number" || !Number.isFinite(size)) return;
    const limit = Math.trunc(size);
    if (limit <= 0) return;
    const trimmed = rawModelId.trim();
    const match = this.catalog.find(
      (m) => m.id === trimmed || m.defaultAcpModelId === trimmed || m.variants.some((v) => v.acpModelId === trimmed),
    );
    const baseId = match?.id ?? trimmed;
    const prevKnown = this.contextLimitsByModel.get(baseId);
    if (prevKnown === limit) return;
    const prevEffective = prevKnown ?? defaultContextLimitForModel(baseId);
    this.contextLimitsByModel.set(baseId, limit);
    if (match) {
      this.catalog = this.catalog.map((m) => (m.id === baseId ? { ...m, contextLimit: limit } : m));
    }
    this.queueCatalogSync(async () => {
      const stored = parseStoredCatalog(await this.ctx.storage.get(CATALOG_STORAGE_KEY).catch(() => undefined));
      for (const [modelId, storedLimit] of stored.contextLimits) {
        if (!this.contextLimitsByModel.has(modelId)) this.contextLimitsByModel.set(modelId, storedLimit);
      }
      this.contextLimitsByModel.set(baseId, limit);
      for (const [modelId, levels] of stored.probed) {
        if (!this.probedThoughtLevels.has(modelId)) this.probedThoughtLevels.set(modelId, levels);
      }
      const nextModels: AcpDiscoveredModel[] = this.catalogHydratedFromSource ? [...this.catalog] : [...stored.models];
      const seenIds = new Set(nextModels.map((m) => m.id));
      for (const m of stored.models) {
        if (!seenIds.has(m.id)) {
          nextModels.push(m);
          seenIds.add(m.id);
        }
      }
      const withLimit = nextModels.map((m) => (m.id === baseId ? { ...m, contextLimit: limit } : m));
      const probed: Record<string, readonly string[]> = {};
      for (const [k, v] of this.probedThoughtLevels) probed[k] = v;
      const contextLimits: Record<string, number> = {};
      for (const [k, v] of this.contextLimitsByModel) contextLimits[k] = v;
      await this.ctx.storage.set(CATALOG_STORAGE_KEY, { version: 1, models: withLimit, probed, contextLimits });
    });
    if (match && limit !== prevEffective) {
      void this.ctx.provider.reload().catch(() => {});
    }
  }

  /** Acquires a per-account turn slot up to `MAX_CONCURRENT_ACP_TURNS`. */
  acquireTurnSlot(abortSignal?: AbortSignal): Promise<() => void> {
    if (this.disposed) return Promise.reject(new Error("opencode-agy-client plugin was disposed"));
    if (abortSignal?.aborted) return Promise.reject(new Error("Aborted"));
    const makeRelease = () => {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        this.activeTurnSlots = Math.max(0, this.activeTurnSlots - 1);
        while (this.activeTurnSlots < MAX_CONCURRENT_ACP_TURNS && this.turnSlotWaiters.length > 0) {
          const next = this.turnSlotWaiters.shift()!;
          next.cleanup();
          this.activeTurnSlots += 1;
          next.resolve(makeRelease());
        }
      };
    };
    if (this.activeTurnSlots < MAX_CONCURRENT_ACP_TURNS) {
      this.activeTurnSlots += 1;
      return Promise.resolve(makeRelease());
    }
    return new Promise<() => void>((resolve, reject) => {
      const entry: {
        resolve: (release: () => void) => void;
        reject: (err: Error) => void;
        cleanup: () => void;
      } = {
        resolve,
        reject,
        cleanup: () => {
          if (abortSignal) {
            try {
              abortSignal.removeEventListener("abort", onAbort);
            } catch {}
          }
        },
      };
      const onAbort = () => {
        const idx = this.turnSlotWaiters.indexOf(entry);
        if (idx !== -1) this.turnSlotWaiters.splice(idx, 1);
        entry.cleanup();
        reject(new Error("Aborted"));
      };
      this.turnSlotWaiters.push(entry);
      try {
        abortSignal?.addEventListener("abort", onAbort, { once: true });
      } catch {}
    });
  }

  getAgyVersion(): string | undefined {
    return this.lastKnownAgyVersion;
  }

  setQuotaBridgeInfo(info: QuotaBridgeStatusInfo): void {
    this.quotaBridgeInfo = { ...info };
  }

  addStartupWarning(category: string, message: string): void {
    const cleanMessage = scrubSecrets(message ?? "").replace(/\s*\r?\n\s*/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
    const cleanCategory = scrubSecrets(category ?? "").replace(/\s*\r?\n\s*/g, " ").replace(/\s+/g, " ").trim().slice(0, 50) || "startup";
    if (cleanMessage) this.startupWarnings.push({ category: cleanCategory, message: cleanMessage });
  }

  /** Returns warnings accumulated during bridge startup and background recovery. */
  getStartupWarnings(): ReadonlyArray<{ readonly category: string; readonly message: string }> {
    return this.startupWarnings.map((warning) => ({ ...warning }));
  }

  hasSession(sessionID: string): boolean {
    return this.sessions.has(sessionID);
  }

  /** Counts sessions that currently hold a live ACP process. */
  getActiveSessionCount(): number {
    return this.activeProcs.size;
  }

  setSessionAgent(sessionID: string, agent: string): void {
    const s = this.getOrCreateSession(sessionID);
    if (agent) {
      s.agent = agent;
      s.agentExplicit = true;
    }
  }

  getSessionCwd(sessionID: string): string {
    return this.sessions.get(sessionID)?.cwd ?? this.defaultCwd;
  }

  setSessionInstructions(sessionID: string, instructions: string | undefined): void {
    const s = this.getOrCreateSession(sessionID);
    s.openCodeInstructions = instructions?.trim() || undefined;
  }

  setSessionSkills(sessionID: string, skills: readonly OpenCodeSkillEntry[]): void {
    const s = this.getOrCreateSession(sessionID);
    s.openCodeSkills = skills.length > 0 ? skills : undefined;
    s.resolvedOpenCodeSkills = undefined;
  }

  setSessionDate(sessionID: string, dateText?: string): void {
    const s = this.getOrCreateSession(sessionID);
    s.openCodeDate = dateText?.trim() || undefined;
  }

  private getOrCreateSession(sessionID: string): BridgeSession {
    let s = this.sessions.get(sessionID);
    if (!s) {
      s = { sessionID, cwd: this.defaultCwd, agent: "build", lastActivityAt: Date.now(), lastError: null };
      this.sessions.set(sessionID, s);
    }
    return s;
  }

  private async loadAgentSystem(cwd: string, agentId: string): Promise<string | undefined> {
    const id = agentId.trim();
    if (!id || typeof this.ctx.agent?.get !== "function") return undefined;
    try {
      const res = await this.ctx.agent.get({
        agentID: id,
        ...(cwd ? { location: { directory: cwd } } : {}),
      });
      const entry = res?.data && typeof res.data === "object" ? res.data : res;
      if (!entry || !AGENT_SYSTEM_MODES.has(entry.mode) || typeof entry.system !== "string") return undefined;
      const sys = entry.system.trim();
      return sys ? sys.slice(0, 16_000) : undefined;
    } catch {
      return undefined;
    }
  }

  private isSubagentBrokerEnabled(): boolean {
    return Boolean(this.bridgeOptions.subagentBroker?.isEnabled);
  }

  private isSkillBridgeEnabled(): boolean {
    return Boolean(this.skillBridgeHost?.isEnabled);
  }

  private async revokeSessionCapabilities(sessionID: string): Promise<void> {
    await this.codeModeHost?.revokeSession(sessionID).catch(() => {});
    await this.skillBridgeHost?.revokeSession(sessionID).catch(() => {});
    await this.worktreeBridgeHost?.revokeSession(sessionID).catch(() => {});
    await this.bridgeOptions.subagentBroker?.revokeSession(sessionID).catch(() => {});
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
      s.pendingModelId = undefined;
      s.hasConfigModelOption = undefined;
      s.subagentAttached = undefined;
      s.subagentOmittedForCatalog = undefined;
      s.subagentAgent = undefined;
      s.skillBridgeDesired = undefined;
      s.skillBridgeAttached = undefined;
      s.worktreeBridgeAttached = undefined;
      s.hasPluginHostedMcp = undefined;
      s.lastMcpSignature = undefined;
    }
    if (!proc) return;
    this.intentionallyDisposed.add(proc);
    this.activeProcs.delete(proc);
    if (opts?.closeAcpId && proc.supportsCloseSession()) await proc.closeSession(opts.closeAcpId);
    if (opts?.disposeProc !== false) await proc.dispose(opts?.graceMs).catch(() => {});
  }

  private async buildMcpServers(
    sessionID: string,
    cwd: string,
    includeSubagents = true,
    parentAgent?: string,
    includeSkills = false,
  ): Promise<{
    readonly servers: AcpMcpServer[];
    readonly subagentWarning?: string;
    readonly subagentServerAttached: boolean;
    readonly skillServerAttached: boolean;
    readonly worktreeServerAttached: boolean;
    readonly hasPluginHostedMcp: boolean;
  }> {
    const servers: AcpMcpServer[] = [];
    let subagentWarning = this.bridgeOptions.subagentWarning;
    let subagentServerAttached = false;
    let skillServerAttached = false;
    let worktreeServerAttached = false;
    let hasPluginHostedMcp = false;
    if (this.codeModeHost) {
      try {
        const server = await this.codeModeHost.buildMcpServer(sessionID, cwd);
        this.codeModeWarning = undefined;
        if (server) {
          servers.push(server);
          hasPluginHostedMcp = true;
        }
      } catch (error) {
        this.codeModeWarning = scrubSecrets(error instanceof Error ? error.message : String(error));
        await this.codeModeHost.revokeSession(sessionID).catch(() => {});
      }
    }
    if (this.skillBridgeHost) {
      if (includeSkills) {
        try {
          const server = await this.skillBridgeHost.buildMcpServer(sessionID, cwd);
          this.skillBridgeWarning = undefined;
          if (server) {
            servers.push(server);
            skillServerAttached = true;
            hasPluginHostedMcp = true;
          }
        } catch (error) {
          this.skillBridgeWarning = scrubSecrets(error instanceof Error ? error.message : String(error));
          await this.skillBridgeHost.revokeSession(sessionID).catch(() => {});
        }
      } else {
        this.skillBridgeWarning = undefined;
        await this.skillBridgeHost.revokeSession(sessionID).catch(() => {});
      }
    }
    if (this.worktreeBridgeHost) {
      try {
        const server = await this.worktreeBridgeHost.buildMcpServer(sessionID, cwd);
        this.worktreeBridgeWarning = undefined;
        if (server) {
          servers.push(server);
          worktreeServerAttached = true;
          hasPluginHostedMcp = true;
        }
      } catch (error) {
        this.worktreeBridgeWarning = scrubSecrets(error instanceof Error ? error.message : String(error));
        await this.worktreeBridgeHost.revokeSession(sessionID).catch(() => {});
      }
    }
    if (this.bridgeOptions.subagentBroker) {
      if (includeSubagents) {
        try {
          const server = await this.bridgeOptions.subagentBroker.buildMcpServer(sessionID, cwd, parentAgent);
          subagentWarning = undefined;
          if (server) {
            servers.push(server);
            subagentServerAttached = true;
            hasPluginHostedMcp = true;
          }
        } catch (error) {
          subagentWarning = scrubSecrets(error instanceof Error ? error.message : String(error));
          await this.bridgeOptions.subagentBroker.revokeSession(sessionID).catch(() => {});
        }
      } else {
        subagentWarning = undefined;
        await this.bridgeOptions.subagentBroker.revokeSession(sessionID).catch(() => {});
      }
    }
    if (this.bridgeOptions.getOpenCodeMcpServers) {
      const forwarded = buildForwardedMcpServers(this.bridgeOptions.getOpenCodeMcpServers(), this.bridgeOptions.mcpForward);
      servers.push(...forwarded.servers);
      this.forwardedMcpNames = forwarded.names;
    } else {
      this.forwardedMcpNames = [];
    }
    return { servers, subagentWarning, subagentServerAttached, skillServerAttached, worktreeServerAttached, hasPluginHostedMcp };
  }

  getStatusSnapshot(sessionID?: string): AgyStatusSnapshot {
    const now = Date.now();
    const diag = this.codeModeHost?.getDiagnostics();
    const openCodeTools = this.codeModeHost?.getOpenCodeToolNames() ?? [];
    const proxiedMcps = this.codeModeHost?.getProxiedMcpNames() ?? [];
    const codeMode: AgyStatusSnapshot["bridges"]["codeMode"] = !this.codeModeHost
      ? { state: "disabled" }
      : this.codeModeWarning
        ? { state: "unavailable", warning: scrubSecrets(this.codeModeWarning) }
        : {
            state: "enabled",
            openCodeTools,
            proxiedMcps,
            connectedMcps: diag?.connectedMcps ?? [],
            activeExecutions: diag?.activeExecutions ?? 0,
            ...(this.codeModeHost.nodeBinary ? { workerNode: this.codeModeHost.nodeBinary } : {}),
            ...(this.codeModeHost.workerPath ? { workerPath: this.codeModeHost.workerPath } : {}),
          };

    const skillInfo = this.skillBridgeHost?.getStatusInfo();
    const skills: AgyStatusSnapshot["bridges"]["skills"] = this.skillBridgeWarning
      ? { state: "unavailable", warning: scrubSecrets(this.skillBridgeWarning) }
      : skillInfo?.enabled
        ? { state: "enabled", activeSessions: skillInfo.activeSessions }
        : { state: "disabled" };

    const worktreeInfo = this.worktreeBridgeHost?.getStatusInfo();
    const worktrees: AgyStatusSnapshot["bridges"]["worktrees"] = this.worktreeBridgeWarning
      ? { state: "unavailable", warning: scrubSecrets(this.worktreeBridgeWarning) }
      : worktreeInfo?.enabled
        ? { state: "enabled", tools: worktreeInfo.tools, activeSessions: worktreeInfo.activeSessions }
        : { state: "disabled" };

    const subagentInfo = this.bridgeOptions.subagentBroker?.getStatusInfo();
    const subagents: AgyStatusSnapshot["bridges"]["subagents"] = this.subagentWarning
      ? { state: "unavailable", warning: scrubSecrets(this.subagentWarning) }
      : subagentInfo
        ? {
            state: subagentInfo.state,
            serverName: subagentInfo.serverName,
            activeRuns: subagentInfo.activeRuns,
            maxOutputBytes: subagentInfo.maxOutputBytes,
            modelResolution: subagentInfo.modelResolution,
          }
        : { state: "disabled" };

    const forwardedMcp =
      this.forwardedMcpNames.length > 0
        ? [...this.forwardedMcpNames]
        : this.bridgeOptions.getOpenCodeMcpServers
          ? buildForwardedMcpServers(this.bridgeOptions.getOpenCodeMcpServers(), this.bridgeOptions.mcpForward).names
          : [];

    let agyBinaryPath: string | undefined;
    let agyBinaryError: string | undefined;
    try {
      const diagnostic = resolveAgyBinaryDiagnostic();
      if (diagnostic.error) agyBinaryError = scrubSecrets(diagnostic.error);
      else if (diagnostic.path) agyBinaryPath = diagnostic.path;
    } catch (err) {
      agyBinaryError = scrubSecrets(err instanceof Error ? err.message : String(err));
    }

    let authSummary: {
      method?: string;
      source: ResolvedBridgeAuth["source"];
      connectionLabel?: string;
      warning?: string;
      apiKeyFingerprint?: string;
    };
    if (this.lastAuthSummary) {
      authSummary = this.lastAuthSummary;
    } else {
      try {
        const detail = resolveAuthMethodDetailed(this.bridgeOptions.authMethod);
        authSummary = {
          ...(detail.method ? { method: detail.method } : {}),
          source: detail.source,
          ...(detail.warning ? { warning: detail.warning } : {}),
        };
      } catch {
        authSummary = { source: "cached-login" };
      }
    }

    const lastSeenQuota = getLastSeenAgyQuota({
      authMethod: authSummary.method ?? this.bridgeOptions.authMethod,
      apiKeyFingerprint: authSummary.apiKeyFingerprint,
      nowMs: now,
    });
    const cachedQuota =
      lastSeenQuota && lastSeenQuota.snapshot.buckets.length > 0
        ? { buckets: lastSeenQuota.snapshot.buckets, ageMs: lastSeenQuota.ageMs }
        : undefined;

    const quotaInfo = this.quotaBridgeInfo;
    const quotaFallback = Boolean(
      quotaInfo.fallback ||
        (quotaInfo.requestedPort !== undefined && quotaInfo.port !== undefined && quotaInfo.requestedPort !== quotaInfo.port),
    );

    const deprecated = this.catalog.filter((m) => m.deprecated).length;
    const target = sessionID ? this.sessions.get(sessionID) : this.sessions.size === 1 ? [...this.sessions.values()][0] : undefined;
    let session: AgyStatusSnapshot["session"];
    if (target) {
      let sessionSkills: NonNullable<AgyStatusSnapshot["session"]>["skills"];
      if (this.isSkillBridgeEnabled()) {
        const skillCount = target.resolvedOpenCodeSkills?.length ?? target.openCodeSkills?.length ?? 0;
        if (target.skillBridgeAttached) {
          sessionSkills = { state: "attached", count: skillCount };
        } else if (skillCount > 0) {
          sessionSkills = { state: "detached", count: skillCount };
        } else if (target.skillBridgeDesired === false) {
          sessionSkills = { state: "none", count: 0 };
        }
      }
      const subagentsOmittedReason =
        target.subagentAttached === false && this.isSubagentBrokerEnabled()
          ? ("orchestrator" as const)
          : target.subagentOmittedForCatalog
            ? ("no eligible non-agy-client subagents" as const)
            : undefined;
      const busy = Boolean(target.activeTurn);
      const liveProcess = Boolean(target.proc && !target.proc.isClosed);
      const idleMs = !busy && target.lastActivityAt > 0 ? Math.max(0, now - target.lastActivityAt) : undefined;
      const permissionWaits = (target.permissionWaits ?? []).slice(-3).map((w) => ({
        tool: w.tool,
        durationText: this.formatWaitDuration(w.durationMs),
        outcome: w.outcome,
      }));
      session = {
        sessionID: target.sessionID,
        agent: target.agent,
        ...(target.lastModelId ? { modelId: target.lastModelId } : {}),
        busy,
        liveProcess,
        ...(target.acpSessionId ? { acpSessionId: target.acpSessionId } : {}),
        ...(idleMs !== undefined ? { idleMs } : {}),
        cwd: target.cwd,
        revertStaged: Boolean(target.revertStaged),
        ...(target.lastError ? { lastError: scrubSecrets(target.lastError) } : {}),
        ...(sessionSkills ? { skills: sessionSkills } : {}),
        ...(subagentsOmittedReason ? { subagentsOmittedReason } : {}),
        ...(typeof target.lastContextUsed === "number" ? { contextUsed: target.lastContextUsed } : {}),
        ...(typeof target.lastContextSize === "number" && target.lastContextSize > 0 ? { contextSize: target.lastContextSize } : {}),
        ...(target.lastSteps && target.lastSteps.length > 0 ? { stepsSummary: formatStepsTitle(target.lastSteps) } : {}),
        permissionWaits,
      };
    }

    const cooldowns: Array<{
      readonly bucket: CooldownBucket;
      readonly remainingSec: number;
      readonly reason: string;
      readonly kind?: QuotaErrorKind;
    }> = [];
    for (const bucket of COOLDOWN_BUCKETS) {
      const c = this.cooldownsByBucket.get(bucket);
      if (c && c.until > now) {
        cooldowns.push({
          bucket,
          remainingSec: Math.ceil((c.until - now) / 1000),
          reason: scrubSecrets(c.reason),
          ...(c.kind ? { kind: c.kind } : {}),
        });
      }
    }

    const tosDisabled = this.getTosDisabledState();

    return {
      pluginVersion: PLUGIN_VERSION,
      ...(this.lastKnownAgyVersion ? { agyVersion: this.lastKnownAgyVersion } : {}),
      ...(agyBinaryPath ? { agyBinaryPath } : {}),
      ...(agyBinaryError ? { agyBinaryError } : {}),
      ...(typeof this.lastKnownCommandCount === "number" ? { nativeCommandCount: this.lastKnownCommandCount } : {}),
      auth: {
        ...(authSummary.method ? { method: authSummary.method } : {}),
        source: authSummary.source,
        ...(authSummary.connectionLabel ? { connectionLabel: authSummary.connectionLabel } : {}),
        ...(authSummary.warning ? { warning: scrubSecrets(authSummary.warning) } : {}),
      },
      sessions: {
        tracked: this.sessions.size,
        liveProcesses: this.activeProcs.size,
        activeTurns: this.activeTurnSlots,
        maxConcurrentTurns: MAX_CONCURRENT_ACP_TURNS,
        queuedTurns: this.turnSlotWaiters.length,
      },
      catalog: {
        total: this.catalog.length,
        deprecated,
      },
      ...(cachedQuota ? { cachedQuota } : {}),
      bridges: {
        codeMode,
        skills,
        worktrees,
        subagents,
        forwardedMcp,
        quotaBridge: {
          enabled: quotaInfo.enabled,
          active: quotaInfo.active,
          ...(quotaInfo.url ? { url: quotaInfo.url } : {}),
          fallback: quotaFallback,
        },
      },
      ...(session ? { session } : {}),
      ...(tosDisabled ? { tosDisabled: { reason: tosDisabled.reason } } : {}),
      warnings: this.startupWarnings.map((w) => ({ category: w.category, message: scrubSecrets(w.message) })),
      cooldowns,
    };
  }

  getStatusSummary(sessionID?: string, options?: AgyStatusFormatOptions): string {
    return formatStatusPlain(this.getStatusSnapshot(sessionID), options);
  }

  getStatusMarkdown(sessionID?: string, options?: AgyStatusFormatOptions): string {
    return formatStatusMarkdown(this.getStatusSnapshot(sessionID), options);
  }

  private loadPersistedCooldown(): Promise<void> {
    if (!this.cooldownLoadPromise) {
      this.cooldownLoadPromise = (async () => {
        try {
          const raw = (await this.ctx.storage.get(COOLDOWN_STORAGE_KEY)) as
            | Record<string, { until?: unknown; reason?: unknown; kind?: unknown; retrySeconds?: unknown }>
            | undefined;
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
          const now = Date.now();
          for (const bucket of COOLDOWN_BUCKETS) {
            const val = raw[bucket];
            if (val && typeof val.until === "number" && val.until > now) {
              const existing = this.cooldownsByBucket.get(bucket);
              if (!existing || val.until > existing.until) {
                this.cooldownsByBucket.set(bucket, {
                  until: val.until,
                  reason: typeof val.reason === "string" ? val.reason : "upstream error",
                  ...(isQuotaErrorKind(val.kind) ? { kind: val.kind } : {}),
                  ...(typeof val.retrySeconds === "number" && Number.isFinite(val.retrySeconds) && val.retrySeconds > 0
                    ? { retrySeconds: val.retrySeconds }
                    : {}),
                });
              }
            }
          }
          const loadedBlock = this.getGlobalBlockState();
          if (loadedBlock.kind !== "none") {
            this.lastEmittedBlockKey = `${loadedBlock.kind}|${loadedBlock.untilMs ?? ""}|${loadedBlock.message ?? ""}`;
          }
        } catch {}
      })();
    }
    return this.cooldownLoadPromise;
  }

  private persistCooldowns(now = Date.now()): void {
    const snapshot: Partial<Record<CooldownBucket, CooldownEntry>> = {};
    for (const [k, v] of this.cooldownsByBucket) {
      if (v.until > now) snapshot[k] = v;
      else this.cooldownsByBucket.delete(k);
    }
    void this.ctx.storage.set(COOLDOWN_STORAGE_KEY, snapshot).catch(() => {});
  }

  private tripCircuitBreaker(
    reason: string,
    bucket: CooldownBucket,
    classification?: QuotaErrorClassification,
  ): CooldownEntry {
    const now = Date.now();
    const parsedMs =
      bucket !== "global" &&
      classification?.kind !== "unavailable" &&
      typeof classification?.retrySeconds === "number" &&
      Number.isFinite(classification.retrySeconds) &&
      classification.retrySeconds > 0
        ? Math.round(classification.retrySeconds * 1000)
        : 0;
    const durationMs = Math.min(COOLDOWN_MAX_MS, Math.max(COOLDOWN_MIN_MS, parsedMs));
    const existing = this.cooldownsByBucket.get(bucket);
    const until = existing && existing.until > now ? Math.max(existing.until, now + durationMs) : now + durationMs;
    const trimmed = reason.trim().slice(0, 180);
    const entry: CooldownEntry = {
      until,
      reason: trimmed,
      ...(classification ? { kind: classification.kind } : {}),
      ...(classification?.retrySeconds !== undefined ? { retrySeconds: classification.retrySeconds } : {}),
    };
    this.cooldownsByBucket.set(bucket, entry);
    this.persistCooldowns(now);
    if (bucket === "global") {
      this.notifyBlockStateChanged();
    }
    return entry;
  }

  private latchTosDisabled(identity: string | undefined, reason: string): string {
    const trimmed = scrubSecrets(reason.trim().slice(0, 180));
    const resolvedIdentity = identity ?? this.lastAuthIdentity ?? "default";
    this.tosDisabledState = { identity: resolvedIdentity, reason: trimmed };
    this.notifyBlockStateChanged({ identity: resolvedIdentity });
    return trimmed;
  }

  private clearGlobalBreaker(): void {
    const hadGlobal = this.cooldownsByBucket.delete("global");
    if (!hadGlobal) return;
    this.persistCooldowns();
    this.notifyBlockStateChanged();
  }

  private clearAllBreakers(): void {
    if (this.cooldownsByBucket.size === 0) return;
    const hadGlobal = this.cooldownsByBucket.has("global");
    this.cooldownsByBucket.clear();
    this.persistCooldowns();
    if (hadGlobal) this.notifyBlockStateChanged();
  }

  private notifyBlockStateChanged(options?: { readonly force?: boolean; readonly identity?: string }): void {
    if (this.disposed) return;
    const next = this.getGlobalBlockState(options?.identity);
    const key = `${next.kind}|${next.untilMs ?? ""}|${next.message ?? ""}`;
    if (!options?.force && key === this.lastEmittedBlockKey) return;
    this.lastEmittedBlockKey = key;
    try {
      this.bridgeOptions.onBlockStateChanged?.(next);
    } catch {
      // Never let an RPC event listener error disrupt bridge operations.
    }
  }

  getLastAuthIdentity(): string | undefined {
    return this.lastAuthIdentity;
  }

  getTosDisabledState(identity?: string): { readonly identity: string; readonly reason: string } | undefined {
    if (!this.tosDisabledState) return undefined;
    const active = identity ?? this.lastAuthIdentity;
    if (active && this.tosDisabledState.identity !== "default" && this.tosDisabledState.identity !== active) {
      return undefined;
    }
    return this.tosDisabledState;
  }

  getGlobalBlockState(identity?: string): AgyBlockState {
    const tos = this.getTosDisabledState(identity);
    if (tos) {
      return {
        kind: "tos_disabled",
        message: `Antigravity access is disabled on this account for a Terms of Service violation (${tos.reason}). Switch credentials via /connect (such as Gemini API key or Vertex AI / Agent Platform) or reload after appeal.`,
      };
    }
    const now = Date.now();
    const g = this.cooldownsByBucket.get("global");
    if (g && g.until > now) {
      return {
        kind: "cooldown",
        untilMs: g.until,
        message: `Antigravity global cooldown active (${formatCooldownDuration(Math.ceil((g.until - now) / 1000))} remaining) after upstream API error (${g.reason}).`,
      };
    }
    return { kind: "none" };
  }

  async checkGlobalBlockState(identity?: string): Promise<AgyBlockState> {
    await this.loadPersistedCooldown();
    return this.getGlobalBlockState(identity);
  }

  getGlobalBlockReason(identity?: string): string | undefined {
    return this.getGlobalBlockState(identity).message;
  }

  async checkGlobalBlockReason(identity?: string): Promise<string | undefined> {
    const state = await this.checkGlobalBlockState(identity);
    return state.message;
  }

  private cooldownForModel(modelID: string): (CooldownEntry & { readonly bucket: CooldownBucket }) | undefined {
    const now = Date.now();
    const g = this.cooldownsByBucket.get("global");
    if (g && g.until > now) return { ...g, bucket: "global" };
    const bucket = quotaBucketForModel(modelID);
    const b = this.cooldownsByBucket.get(bucket);
    return b && b.until > now ? { ...b, bucket } : undefined;
  }

  private async ensureAcpSession(
    s: BridgeSession,
    targetModelId?: string,
  ): Promise<{ proc: AcpProcess; acpSessionId: string; sessionState: "live" | "resumed" | "fresh" }> {
    const assertActiveSession = () => {
      if (this.disposed) throw new Error("opencode-agy-client plugin was disposed");
      if (s.deleted || this.sessions.get(s.sessionID) !== s) throw new Error("Session was deleted");
    };
    for (;;) {
      assertActiveSession();
      while (s.startLock) await s.startLock;
      assertActiveSession();
      const auth = await this.resolveAuth();
      assertActiveSession();
      if (s.startLock) continue;

      const knownModelId = targetModelId ?? s.lastModelId;
      const wantSubagentsKnown = knownModelId !== undefined ? this.isSubagentBrokerEnabled() && !isOrchestratorModel(knownModelId) : undefined;
      const wantSkills =
        this.isSkillBridgeEnabled() &&
        (Boolean(s.openCodeSkills?.length) ||
          (typeof this.ctx.permission?.assert === "function" && (await hasManualOpenCodeSkills(s.cwd, this.ctx.skill))));
      assertActiveSession();
      if (s.startLock) continue;
      if (
        s.proc &&
        !s.proc.isClosed &&
        s.acpSessionId &&
        s.authIdentity === auth.identity &&
        s.skillBridgeDesired === wantSkills &&
        (wantSubagentsKnown === undefined || (s.subagentAttached === wantSubagentsKnown && (!wantSubagentsKnown || s.subagentAgent === s.agent)))
      ) {
        return { proc: s.proc, acpSessionId: s.acpSessionId, sessionState: "live" };
      }

      let sessionState: "resumed" | "fresh" = "fresh";
      const startPromise = (async () => {
        let sessionInfoModelId: string | undefined;
        let forkParentId: string | undefined;
        try {
          const rawInfo = await this.ctx.session.get({ sessionID: s.sessionID });
          const info = rawInfo?.data && typeof rawInfo.data === "object" ? rawInfo.data : rawInfo;
          if (!s.agentExplicit && typeof info?.agent === "string" && info.agent.trim()) s.agent = info.agent.trim();
          const dir = info?.location?.directory ?? info?.directory;
          if (typeof dir === "string" && dir) s.cwd = dir;
          const rawModel = info?.model?.id ?? info?.model?.modelID;
          if (typeof rawModel === "string" && rawModel.trim()) sessionInfoModelId = rawModel.trim();
          const forkInfo = info?.fork;
          if (forkInfo?.boundary?.type === "through" && typeof forkInfo?.sessionID === "string" && forkInfo.sessionID.trim()) {
            forkParentId = forkInfo.sessionID.trim();
          }
          const rawTitle = info?.title;
          const rawTitleStr = typeof rawTitle === "string" ? rawTitle : undefined;
          await this.hydrateTitleState(s, rawTitleStr);
          await this.hydratePermissionWaits(s);
          if (!s.userRenamedTitle && s.lastAcpTitle && rawTitleStr?.trim() !== s.lastAcpTitle) {
            this.pushAcpTitle(s, s.lastAcpTitle, true);
          }
        } catch {
          await this.hydrateTitleState(s, undefined).catch(() => {});
          await this.hydratePermissionWaits(s).catch(() => {});
        }

        const includeSubagents = this.isSubagentBrokerEnabled() && !isOrchestratorModel(knownModelId ?? sessionInfoModelId);
        const includeSkills =
          this.isSkillBridgeEnabled() &&
          (Boolean(s.openCodeSkills?.length) ||
            (typeof this.ctx.permission?.assert === "function" && (await hasManualOpenCodeSkills(s.cwd, this.ctx.skill))));
        let warmProc = s.proc && !s.proc.isClosed && !s.acpSessionId && (!s.authIdentity || s.authIdentity === auth.identity) ? s.proc : undefined;
        if (s.proc && !warmProc) {
          await this.disposeSessionProcess(s.sessionID).catch(() => {});
        }

        let disposedByBridge = false;
        let skillServerAttached = false;
        let worktreeServerAttached = false;
        let hasPluginHostedMcp = false;
        let nextMcpSignature = "";
        let proc: AcpProcess;
        try {
          assertActiveSession();
          const mcp = await this.buildMcpServers(s.sessionID, s.cwd, includeSubagents, s.agent, includeSkills);
          assertActiveSession();
          s.subagentOmittedForCatalog = includeSubagents && !mcp.subagentServerAttached && !mcp.subagentWarning;
          skillServerAttached = mcp.skillServerAttached;
          worktreeServerAttached = mcp.worktreeServerAttached;
          hasPluginHostedMcp = mcp.hasPluginHostedMcp;
          nextMcpSignature = computeMcpServersSignature(mcp.servers);
          if (warmProc && s.lastMcpSignature !== nextMcpSignature) {
            // Reusing a running `agy acp` process with changed MCP URLs, headers, or args causes
            // Antigravity to register conflicting servers under `<name>_<8-hex>` suffixes.
            const staleProc = warmProc;
            warmProc = undefined;
            if (s.proc === staleProc) s.proc = undefined;
            s.lastMcpSignature = undefined;
            s.hasPluginHostedMcp = undefined;
            this.intentionallyDisposed.add(staleProc);
            this.activeProcs.delete(staleProc);
            await staleProc.dispose().catch(() => {});
            assertActiveSession();
          }
          proc = warmProc ?? this.createProcFn({
            authMethod: auth.method,
            apiKey: auth.apiKey,
            env: { ...process.env, OPENCODE_SESSION_ID: s.sessionID },
            mcpServers: mcp.servers,
            onUpdate: (_sid, update) => this.handleAcpUpdate(s, update),
            onPermissionRequest: (params) => this.handlePermissionRequest(s, params),
            onElicitationRequest: typeof this.ctx.session?.form?.create === "function" ? (params) => this.handleElicitationRequest(s, params) : undefined,
            onExit: (code, signal, tail) => this.handleProcExit(s, proc, code, signal, tail, disposedByBridge),
          });
          if (warmProc) warmProc.setMcpServers(mcp.servers);
        } catch (err) {
          await this.revokeSessionCapabilities(s.sessionID);
          throw err;
        }
        this.activeProcs.add(proc);

        try {
          const initRes: any = warmProc ? undefined : await proc.initialize();
          const agyVer =
            proc.agentVersion ?? (typeof initRes?.agentInfo?.version === "string" ? initRes.agentInfo.version.trim() : undefined);
          if (agyVer) this.lastKnownAgyVersion = agyVer;
          s.supportsEmbeddedContext = proc.supportsEmbeddedContext();
          s.supportsImage = proc.supportsImage();
          const authed = await proc.authenticateIfConfigured(auth.method);
          const pendingFork = this.pendingForks.get(s.sessionID);
          if (pendingFork) await pendingFork.catch(() => {});
          const storedId = await this.ctx.storage.get(`${STORAGE_KEY_PREFIX}${s.sessionID}`).catch(() => undefined);
          let res: any;
          let resumeFailed = false;
          let forkedFromParentId: string | undefined;
          if (typeof storedId === "string" && storedId && proc.supportsResumeSession()) {
            try {
              res = await proc.withAuthRetry(() => proc.resumeSession(storedId, s.cwd), authed);
            } catch {
              res = undefined;
              resumeFailed = true;
            }
            if (res?.sessionId) sessionState = "resumed";
          } else if (typeof storedId === "string" && storedId && !proc.supportsResumeSession()) {
            resumeFailed = true;
          }
          if (!res?.sessionId && !storedId && forkParentId && proc.supportsForkSession()) {
            const parentAcpId =
              this.sessions.get(forkParentId)?.acpSessionId ??
              (await this.ctx.storage.get(`${STORAGE_KEY_PREFIX}${forkParentId}`).catch(() => undefined));
            if (typeof parentAcpId === "string" && parentAcpId) {
              try {
                res = await proc.withAuthRetry(() => proc.forkSession(parentAcpId, s.cwd), authed);
              } catch {
                res = undefined;
              }
              if (res?.sessionId) {
                sessionState = "resumed";
                forkedFromParentId = forkParentId;
              }
            }
          }
          if (!res?.sessionId) {
            res = await proc.withAuthRetry(() => proc.newSession(s.cwd), authed);
            sessionState = "fresh";
          }
          assertActiveSession();
          s.proc = proc;
          s.authIdentity = auth.identity;
          void this.publishConnectionStatus(undefined);
          s.acpSessionId = String(res.sessionId);
          s.hasConfigModelOption = Array.isArray(res?.configOptions) && res.configOptions.some((c: any) => c?.id === "model");
          if (sessionState === "resumed" && s.injectedAgentInstructions === undefined) {
            const storedAgent = await this.ctx.storage.get(`${AGENT_STORAGE_KEY_PREFIX}${s.sessionID}`).catch(() => undefined);
            if (typeof storedAgent === "string" && storedAgent.trim()) {
              s.injectedAgentInstructions = storedAgent.trim();
            } else if (forkedFromParentId) {
              const inheritedRaw =
                this.sessions.get(forkedFromParentId)?.injectedAgentInstructions ??
                (await this.ctx.storage.get(`${AGENT_STORAGE_KEY_PREFIX}${forkedFromParentId}`).catch(() => undefined));
              if (typeof inheritedRaw === "string" && inheritedRaw.trim()) {
                const inherited = inheritedRaw.trim();
                s.injectedAgentInstructions = inherited;
                void this.ctx.storage.set(`${AGENT_STORAGE_KEY_PREFIX}${s.sessionID}`, inherited).catch(() => {});
              }
            }
          }
          if (sessionState === "resumed" && s.injectedOpenCodeInstructionsHash === undefined) {
            const storedHash = await this.ctx.storage.get(`${INSTRUCTIONS_STORAGE_KEY_PREFIX}${s.sessionID}`).catch(() => undefined);
            if (typeof storedHash === "string" && storedHash.trim()) {
              s.injectedOpenCodeInstructionsHash = storedHash.trim();
            } else if (forkedFromParentId) {
              const inheritedRaw =
                this.sessions.get(forkedFromParentId)?.injectedOpenCodeInstructionsHash ??
                (await this.ctx.storage.get(`${INSTRUCTIONS_STORAGE_KEY_PREFIX}${forkedFromParentId}`).catch(() => undefined));
              if (typeof inheritedRaw === "string" && inheritedRaw.trim()) {
                const inherited = inheritedRaw.trim();
                s.injectedOpenCodeInstructionsHash = inherited;
                void this.ctx.storage.set(`${INSTRUCTIONS_STORAGE_KEY_PREFIX}${s.sessionID}`, inherited).catch(() => {});
              }
            }
          }
          if (sessionState === "resumed" && s.lastOpenCodeDate === undefined) {
            const storedDate = await this.ctx.storage.get(`${DATE_STORAGE_KEY_PREFIX}${s.sessionID}`).catch(() => undefined);
            if (typeof storedDate === "string" && storedDate.trim()) {
              s.lastOpenCodeDate = storedDate.trim();
            } else if (forkedFromParentId) {
              const inheritedRaw =
                this.sessions.get(forkedFromParentId)?.lastOpenCodeDate ??
                (await this.ctx.storage.get(`${DATE_STORAGE_KEY_PREFIX}${forkedFromParentId}`).catch(() => undefined));
              if (typeof inheritedRaw === "string" && inheritedRaw.trim()) {
                const inherited = inheritedRaw.trim();
                s.lastOpenCodeDate = inherited;
                void this.ctx.storage.set(`${DATE_STORAGE_KEY_PREFIX}${s.sessionID}`, inherited).catch(() => {});
              }
            }
          }
          if (sessionState === "resumed" && forkedFromParentId) {
            const parentSession = this.sessions.get(forkedFromParentId);
            const inheritedHistory =
              parentSession?.historyCheckpoints && parentSession.historyCheckpoints.length > 0
                ? { checkpoints: parentSession.historyCheckpoints, interrupted: parentSession.historyInterrupted === true }
                : parseHistoryCheckpoints(
                    await this.ctx.storage.get(`${HISTORY_STORAGE_KEY_PREFIX}${forkedFromParentId}`).catch(() => undefined),
                  );
            if (inheritedHistory.checkpoints.length > 0) {
              s.historyCheckpoints = inheritedHistory.checkpoints;
              s.historyInterrupted = inheritedHistory.interrupted;
              await this.ctx.storage
                .set(`${HISTORY_STORAGE_KEY_PREFIX}${s.sessionID}`, {
                  checkpoints: inheritedHistory.checkpoints,
                  interrupted: inheritedHistory.interrupted,
                })
                .catch(() => {});
            }
          }
          s.subagentAttached = includeSubagents;
          s.subagentAgent = includeSubagents ? s.agent : undefined;
          s.skillBridgeDesired = includeSkills;
          s.skillBridgeAttached = skillServerAttached;
          s.worktreeBridgeAttached = worktreeServerAttached;
          s.hasPluginHostedMcp = hasPluginHostedMcp;
          s.lastMcpSignature = nextMcpSignature;
          s.lastActivityAt = Date.now();
          if (resumeFailed) s.resumeFallbackWarning = "Previous Antigravity ACP session could not be resumed; started a fresh session.";
          const currentModelId = res?.models?.currentModelId;
          s.lastModelId = typeof currentModelId === "string" && currentModelId.trim() ? currentModelId.trim() : undefined;
          s.lastError = null;
          await this.ctx.storage.set(`${STORAGE_KEY_PREFIX}${s.sessionID}`, s.acpSessionId).catch(() => {});

          if (res?.models?.availableModels?.length || res?.configOptions?.length) {
            this.updateCatalogFromSessionData(res);
          }
        } catch (err) {
          disposedByBridge = true;
          if (err instanceof AgyNotFoundError || (err as any)?.acpCode === -32000 || /not found|unauthenticated|sign in|log in|login|gemini_api_key|api key|permission_denied|terms of service/i.test(err instanceof Error ? err.message : String(err))) {
            const errorMessage = err instanceof Error ? err.message : String(err);
            if (isTosDisabledError(errorMessage)) {
              this.latchTosDisabled(auth.identity, errorMessage);
              this.tripCircuitBreaker(errorMessage, "global");
            }
            const statusUrl = /terms of service/i.test(errorMessage) ? ANTIGRAVITY_TERMS_URL : /gemini_api_key|api key/i.test(errorMessage) ? GEMINI_API_KEY_URL : ANTIGRAVITY_DOCS_URL;
            void this.publishConnectionStatus({ message: errorMessage, url: statusUrl }, auth.apiKey ? [auth.apiKey] : undefined);
          }
          await this.revokeSessionCapabilities(s.sessionID);
          await this.clearSessionProc(s, proc);
          throw err;
        }
      })();

      const lock = startPromise.finally(() => {
        if (s.startLock === lock) s.startLock = undefined;
      });
      s.startLock = lock;
      await lock;
      if (s.authIdentity !== auth.identity) continue;
      if (!s.proc || !s.acpSessionId) throw new Error("Failed to establish Antigravity ACP session");
      if (wantSubagentsKnown !== undefined && (s.subagentAttached !== wantSubagentsKnown || (wantSubagentsKnown && s.subagentAgent !== s.agent))) continue;
      if (s.skillBridgeDesired !== wantSkills) continue;
      return { proc: s.proc, acpSessionId: s.acpSessionId, sessionState };
    }
  }

  private async handlePermissionRequest(s: BridgeSession, params: AcpPermissionRequestParams): Promise<AcpPermissionOutcome> {
    const opts = params.options ?? [];
    const allowOpt = opts.find((o) => o.kind === "allow_once") ?? opts.find((o) => o.kind === "allow_always") ?? opts.find((o) => o.optionId.toLowerCase().includes("allow"));
    const denyOpt = opts.find((o) => o.kind === "reject_once") ?? opts.find((o) => o.kind === "reject_always") ?? opts.find((o) => /reject|deny/i.test(o.optionId));

    const rawToolName = String(params.toolCall?.name ?? params.toolCall?.kind ?? "unknown");
    const rawKind = String(params.toolCall?.kind ?? "").toLowerCase();
    const { effectiveName, effectiveInput, unwrapped } = unwrapLazyMcpToolCall(rawToolName, params.toolCall?.rawInput);
    const effectiveInputObj =
      effectiveInput && typeof effectiveInput === "object" && !Array.isArray(effectiveInput)
        ? (effectiveInput as Record<string, unknown>)
        : undefined;
    const codeMode = isCodeModeToolName(effectiveName);
    const skillTool = isOpenCodeSkillToolName(effectiveName);
    const worktreeTool = isOpenCodeWorktreeToolName(effectiveName) ? resolveWorktreeToolKind(effectiveName) : undefined;
    const kindMap: Record<string, string> = { read: "read", search: "read", edit: "edit", delete: "edit", move: "edit", execute: "shell", fetch: "webfetch" };
    const mappedAction = codeMode
      ? "antigravity.opencode_execute"
      : skillTool
        ? "skill"
        : worktreeTool === "remove"
          ? "edit"
          : worktreeTool === "list"
            ? "read"
            : worktreeTool === "create"
              ? "antigravity.opencode_worktree"
              : worktreeTool === "session_move"
                ? "antigravity.opencode_session_move"
                : kindMap[rawKind] ?? `antigravity.${params.toolCall?.kind ?? effectiveName}`;

    const securityWarnings: string[] = [];
    let hasSecurityWarning = false;
    for (const opt of opts) {
      const w = opt._meta?.["agy.security.warning"];
      if (w !== undefined && w !== null && w !== false && w !== "") {
        hasSecurityWarning = true;
      }
      if (typeof w === "string") {
        const trimmedWarning = w.trim();
        if (trimmedWarning && !securityWarnings.includes(trimmedWarning)) {
          securityWarnings.push(trimmedWarning);
        }
      }
    }
    const warningText = securityWarnings.join(" ");

    const rawPermTitle = typeof params.toolCall?.title === "string" ? params.toolCall.title.trim() : "";
    const baseTitle = rawPermTitle && !(unwrapped && GENERIC_CALL_MCP_TITLE_RE.test(rawPermTitle)) ? rawPermTitle : effectiveName;
    const title = warningText ? `${baseTitle} [Security warning: ${warningText}]` : baseTitle;
    if (isInteractionPermissionRequest(params) && typeof this.ctx.session?.form?.create === "function") {
      const outcome = await this.handleElicitationRequest(
        s,
        {
          sessionId: params.sessionId,
          toolCallId: params.toolCall?.toolCallId,
          mode: "form",
          message: title,
          requestedSchema: {
            type: "object",
            required: ["choice"],
            properties: {
              choice: {
                type: "string",
                title: baseTitle,
                oneOf: opts.map((o) => ({
                  const: o.optionId,
                  title: typeof o.name === "string" && o.name.trim() ? o.name.trim() : o.optionId,
                })),
              },
            },
          },
        },
        { recordForQuestionTool: false },
      );
      if (outcome.action === "accept") {
        const choice = typeof outcome.content?.choice === "string" ? outcome.content.choice : "";
        if (opts.some((o) => o.optionId === choice)) return { outcome: "selected", optionId: choice };
      }
      return { outcome: "cancelled" };
    }
    const resources: string[] = [];
    let save: string[] | undefined;
    if (codeMode) {
      resources.push(s.cwd);
      if (!hasSecurityWarning) {
        const scrubbedCwd = scrubSecrets(s.cwd);
        if (scrubbedCwd) save = [scrubbedCwd];
      }
    } else if (skillTool) {
      const requestedId = typeof effectiveInputObj?.id === "string" ? effectiveInputObj.id.trim() : "";
      if (requestedId) {
        const targetNorm = normalizeSkillId(requestedId);
        const matched =
          s.resolvedOpenCodeSkills?.find(
            (skill) =>
              normalizeSkillId(skill.id) === targetNorm ||
              (skill.name !== undefined && normalizeSkillId(skill.name) === targetNorm),
          ) ?? s.openCodeSkills?.find((skill) => normalizeSkillId(skill.id) === targetNorm);
        const resolvedSkillId = matched ? matched.id : requestedId;
        resources.push(resolvedSkillId);
        if (!hasSecurityWarning) {
          const requestedFile = typeof effectiveInputObj?.file === "string" ? effectiveInputObj.file.trim() : "";
          const unsafeSkillFile =
            Boolean(requestedFile) && (PARENT_TRAVERSAL_RE.test(requestedFile) || isSensitiveResource(requestedFile));
          const safeSkillId =
            resolvedSkillId.length > 0 &&
            !/[*?[\]\x00-\x1f\x7f]/.test(resolvedSkillId) &&
            !PARENT_TRAVERSAL_RE.test(resolvedSkillId) &&
            !isSensitiveResource(resolvedSkillId) &&
            scrubSecrets(resolvedSkillId) === resolvedSkillId;
          if (safeSkillId && !unsafeSkillFile) {
            save = [resolvedSkillId];
          }
        }
      } else if (/list$/i.test(effectiveName.trim())) {
        resources.push("list");
        if (!hasSecurityWarning) {
          save = ["list"];
        }
      }
    } else if (worktreeTool) {
      if (worktreeTool === "list") {
        resources.push(s.cwd);
      } else if (worktreeTool === "create") {
        const label = [effectiveInputObj?.name, effectiveInputObj?.branch, effectiveInputObj?.directory]
          .find((value): value is string => typeof value === "string" && value.trim().length > 0);
        resources.push(label ? label.trim() : s.cwd);
      } else {
        const directory = typeof effectiveInputObj?.directory === "string" ? effectiveInputObj.directory.trim() : "";
        resources.push(directory ? resolvePermissionDirectory(directory, s.cwd) : s.cwd);
      }
    } else {
      const locationPaths: string[] = [];
      for (const loc of Array.isArray(params.toolCall?.locations) ? params.toolCall.locations : []) {
        if (loc?.path) {
          resources.push(loc.path);
          locationPaths.push(loc.path);
        }
      }
      const cmd = rawKind === "execute" ? effectiveInputObj?.CommandLine ?? effectiveInputObj?.command : undefined;
      if (typeof cmd === "string" && cmd.trim()) {
        resources.push(cmd.trim());
        if (!hasSecurityWarning && mappedAction === "shell") {
          const rawCmdCwd =
            typeof effectiveInputObj?.Cwd === "string"
              ? effectiveInputObj.Cwd.trim()
              : typeof effectiveInputObj?.cwd === "string"
                ? effectiveInputObj.cwd.trim()
                : "";
          const resolvedSessionCwd = path.resolve(s.cwd);
          const unsafeCmdCwd = Boolean(rawCmdCwd) && isUnsafeWorkspacePath(rawCmdCwd, resolvedSessionCwd);
          const unsafeLocation = locationPaths.some((locPath) => isUnsafeWorkspacePath(locPath, resolvedSessionCwd));
          if (!unsafeCmdCwd && !unsafeLocation) {
            const shellSave = deriveSafeShellSavePattern(cmd, resolvedSessionCwd);
            if (shellSave) save = [shellSave];
          }
        }
      }
    }
    if (resources.length === 0) resources.push(baseTitle);

    const displayName = normalizeToolDisplayName(
      unwrapped ? effectiveName : String(params.toolCall?.name ?? ""),
      typeof params.toolCall?.kind === "string" ? params.toolCall.kind : undefined,
    );
    if (this.disposed) return { outcome: "cancelled" };
    const token = Symbol("acp-permission");
    const assertedAt = Date.now();
    const assertPromise = this.ctx.permission.assert({
      sessionID: s.sessionID,
      agent: s.agent,
      action: mappedAction,
      resources: resources.map((r) => scrubSecrets(r)),
      ...(save && save.length > 0 ? { save } : {}),
      metadata: {
        tool: effectiveName,
        title: scrubSecrets(title),
        ...(warningText ? { securityWarning: warningText } : {}),
        ...(codeMode
          ? { readOnly: true, network: true }
          : { rawInput: scrubUnknownValue(normalizeToolInput(effectiveInput, displayName), true) }),
      },
    });
    return new Promise<AcpPermissionOutcome>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (outcome: AcpPermissionOutcome) => {
        if (settled) return;
        settled = true;
        this.pendingPermissions.delete(token);
        if (timer) clearTimeout(timer);
        const waitOutcome: PermissionWaitLogEntry["outcome"] =
          outcome.outcome === "cancelled"
            ? "cancelled"
            : denyOpt && outcome.optionId === denyOpt.optionId
              ? "denied"
              : "allowed";
        this.recordPermissionWait(s, scrubSecrets(displayName).slice(0, 120), Date.now() - assertedAt, waitOutcome);
        resolve(outcome);
      };
      this.pendingPermissions.set(token, {
        sessionID: s.sessionID,
        cancel: () => finish({ outcome: "cancelled" }),
      });
      timer = setTimeout(() => finish({ outcome: "cancelled" }), REVERSE_REQUEST_TIMEOUT_MS);
      timer.unref?.();
      assertPromise.then(
        () => finish(allowOpt ? { outcome: "selected", optionId: allowOpt.optionId } : { outcome: "cancelled" }),
        () => finish(denyOpt ? { outcome: "selected", optionId: denyOpt.optionId } : { outcome: "cancelled" }),
      );
    });
  }

  private cancelPendingPermissions(sessionID?: string): void {
    for (const entry of [...this.pendingPermissions.values()]) {
      if (!sessionID || entry.sessionID === sessionID) entry.cancel();
    }
  }

  private async handleElicitationRequest(
    s: BridgeSession,
    params: AcpElicitationRequestParams,
    options?: { readonly recordForQuestionTool?: boolean },
  ): Promise<AcpElicitationOutcome> {
    if (this.disposed || typeof this.ctx.session?.form?.create !== "function" || (params.mode && params.mode !== "form")) {
      return { action: "cancel" };
    }
    const { title, fields, foldedOtherKeys } = mapElicitationToOpenCodeForm(params);
    const isQuestionForm = fields.length > 0 && fields.every((f) => f.type === "string" || f.type === "multiselect");
    const recordForQuestionTool = options?.recordForQuestionTool !== false && isQuestionForm;
    const metadata: Record<string, unknown> = {
      kind: isQuestionForm ? "question" : "mcp-elicitation",
      source: ACP_PROVIDER_ID,
      ...(params.toolCallId ? { toolCallId: params.toolCallId } : {}),
    };
    let formID = (await createSessionFormViaCli(s.sessionID, { title, fields, metadata })) ?? "";
    if (!formID) {
      let created: any;
      try {
        created = await this.ctx.session.form.create({
          sessionID: s.sessionID,
          title,
          fields,
          metadata,
        });
      } catch {
        return { action: "cancel" };
      }
      formID = String(created?.id ?? created?.data?.id ?? "");
    }
    if (!formID) return { action: "cancel" };

    return new Promise<AcpElicitationOutcome>((resolve) => {
      let settled = false;
      let pollTimer: ReturnType<typeof setInterval> | undefined;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = undefined;
        }
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
      };
      const recordQuestionOutcome = (result: ResolvedQuestionResult) => {
        if (!recordForQuestionTool || !s.activeTurn) return;
        const callId = typeof params.toolCallId === "string" && params.toolCallId.trim() ? params.toolCallId.trim() : undefined;
        if (callId) s.activeTurn.resolvedQuestionsByCallId.set(callId, result);
        s.activeTurn.resolvedQuestionQueue.push({ callId, resolved: result });
      };
      const settle = (outcome: AcpElicitationOutcome) => {
        if (settled) return;
        settled = true;
        this.pendingForms.delete(formID);
        cleanup();
        resolve(outcome);
      };
      const settleAccept = (rawAnswer: Record<string, unknown>) => {
        if (settled) return;
        recordQuestionOutcome({ action: "accept", items: extractQuestionAnswersFromForm(fields, rawAnswer) });
        settle({ action: "accept", content: mapFormAnswerToElicitationContent(rawAnswer, foldedOtherKeys) });
      };
      const settleCancel = () => {
        if (settled) return;
        recordQuestionOutcome({ action: "cancel", items: [] });
        settle({ action: "cancel" });
      };

      this.pendingForms.set(formID, {
        sessionID: s.sessionID,
        formID,
        resolveAccept: settleAccept,
        resolveCancel: settleCancel,
        cleanup,
      });

      timeoutTimer = setTimeout(() => {
        settleCancel();
        if (typeof this.ctx.session?.form?.cancel === "function") {
          void this.ctx.session.form.cancel({ sessionID: s.sessionID, formID }).catch(() => {});
        }
      }, REVERSE_REQUEST_TIMEOUT_MS);
      timeoutTimer.unref?.();

      if (typeof this.ctx.session?.form?.get === "function") {
        pollTimer = setInterval(() => {
          void this.ctx.session.form!
            .get!({ sessionID: s.sessionID, formID })
            .then((res) => {
              const detail = res?.data ?? res;
              const state = detail?.state;
              if (state?.status === "answered" && state.answer && typeof state.answer === "object") {
                settleAccept(state.answer as Record<string, unknown>);
              } else if (state?.status === "cancelled") {
                settleCancel();
              }
            })
            .catch(() => {});
        }, 3_000);
        pollTimer.unref?.();
      }
    });
  }

  /** Settles a pending OpenCode form created for ACP `elicitation/create` when `form.replied` or `form.cancelled` arrives. */
  handleFormEvent(event: { readonly type: string; readonly data?: Record<string, unknown> }): void {
    const formID = typeof event?.data?.id === "string" ? event.data.id : "";
    if (!formID) return;
    const entry = this.pendingForms.get(formID);
    if (!entry) return;
    if (event.type === "form.replied") {
      const rawAnswer = event.data?.answer && typeof event.data.answer === "object" && !Array.isArray(event.data.answer)
        ? (event.data.answer as Record<string, unknown>)
        : {};
      entry.resolveAccept(rawAnswer);
    } else if (event.type === "form.cancelled") {
      entry.resolveCancel();
    }
  }

  private async cancelPendingForms(sessionID?: string): Promise<void> {
    const targets = [...this.pendingForms.values()].filter((e) => !sessionID || e.sessionID === sessionID);
    if (targets.length === 0) return;
    for (const entry of targets) entry.resolveCancel();
    if (typeof this.ctx.session?.form?.cancel === "function") {
      await Promise.allSettled(targets.map((e) => this.ctx.session.form!.cancel!({ sessionID: e.sessionID, formID: e.formID })));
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
    this.cancelPendingPermissions(s.sessionID);
    void this.cancelPendingForms(s.sessionID);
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
      s.hasConfigModelOption = undefined;
      s.subagentAttached = undefined;
      s.subagentOmittedForCatalog = undefined;
      s.subagentAgent = undefined;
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
    this.cancelPendingPermissions(sessionID);
    await this.cancelPendingForms(sessionID);
    if (!s?.activeTurn) {
      if (s?.cancelWaitLock) await s.cancelWaitLock;
      return;
    }
    const turn = s.activeTurn;
    if (turn.cancelled) {
      if (s.cancelWaitLock) await s.cancelWaitLock;
      return;
    }
    turn.cancelled = true;
    turn.cancelReason = reason;
    const activeProc = s.proc;
    const promptPromise = turn.promptPromise;
    if (!turn.promptInFlight) {
      turn.queueAbortController?.abort();
    } else if (s.proc && !s.proc.isClosed && s.acpSessionId) {
      s.proc.notifyCancel(s.acpSessionId);
    }
    if (promptPromise) {
      const waitPromise = (async () => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          promptPromise.then(() => { settled = true; }, () => { settled = true; }),
          new Promise<void>((resolve) => { timer = setTimeout(resolve, 3_000); }),
        ]);
        if (timer) clearTimeout(timer);
        if (!settled && s.activeTurn === turn) {
          if (turn.promptInFlight && !turn.abortedOnApiError) {
            await this.persistTurnHistoryCheckpoints(s, turn, true);
          }
          if (reason === "Session execution failed") {
            this.finishControllerWithError(turn, new Error(reason));
          } else {
            this.emitFinishTurn(s, turn, "cancelled", "stop", false);
          }
          if (s.activeTurn === turn) s.activeTurn = undefined;
        }
        if (!settled && activeProc && s.proc === activeProc) await this.clearSessionProc(s, activeProc);
      })();
      s.cancelWaitLock = waitPromise;
      try {
        await waitPromise;
      } finally {
        if (s.cancelWaitLock === waitPromise) s.cancelWaitLock = undefined;
      }
    } else if (s.activeTurn === turn) {
      if (reason === "Session execution failed") {
        this.finishControllerWithError(turn, new Error(reason));
      } else {
        this.emitFinishTurn(s, turn, "cancelled", "stop", false);
      }
      if (s.activeTurn === turn) s.activeTurn = undefined;
    }
  }

  async compactSession(sessionID: string): Promise<{ compacted: boolean; summary: string }> {
    if (this.disposed || !sessionID) return { compacted: false, summary: "" };
    await this.loadPersistedCooldown();
    if (this.getGlobalBlockReason()) return { compacted: false, summary: "" };
    const existing = this.sessions.get(sessionID);
    const hasAcpId =
      Boolean(existing?.acpSessionId) ||
      typeof (await this.ctx.storage.get(`${STORAGE_KEY_PREFIX}${sessionID}`).catch(() => undefined)) === "string";
    if (!hasAcpId) return { compacted: false, summary: "" };
    const s = this.getOrCreateSession(sessionID);
    if (s.activeTurn) return { compacted: false, summary: "" };
    if (s.cancelWaitLock) await s.cancelWaitLock;
    const prevContextUsed = s.lastContextUsed;
    try {
      const { proc, acpSessionId } = await this.ensureAcpSession(s);
      if (s.availableCommands && !s.availableCommands.has("compact")) return { compacted: false, summary: "" };
      s.lastContextUsed = undefined;
      const capture: string[] = [];
      s.compactCapture = capture;
      try {
        await proc.prompt(acpSessionId, [{ type: "text", text: "/compact" }]);
      } finally {
        if (s.compactCapture === capture) s.compactCapture = undefined;
      }
      const summary = capture.join("").trim();
      if (summary && ACP_STREAM_API_ERROR_NOTICE_PATTERN.test(summary)) {
        if (s.lastContextUsed === undefined) s.lastContextUsed = prevContextUsed;
        return { compacted: false, summary: "" };
      }
      s.historyCheckpoints = undefined;
      s.historyInterrupted = undefined;
      await this.ctx.storage.remove(`${HISTORY_STORAGE_KEY_PREFIX}${sessionID}`).catch(() => {});
      return { compacted: true, summary: summary || "Antigravity natively compacted the ACP session." };
    } catch {
      if (s.lastContextUsed === undefined) s.lastContextUsed = prevContextUsed;
      return { compacted: false, summary: "" };
    }
  }

  markRevertStaged(sessionID: string, staged: boolean): void {
    if (!sessionID) return;
    if (staged) {
      const s = this.getOrCreateSession(sessionID);
      s.revertStaged = true;
      s.pendingRevertCommitAck = false;
    } else {
      const s = this.sessions.get(sessionID);
      if (s) {
        s.revertStaged = false;
        s.pendingRevertCommitAck = false;
      }
    }
  }

  async handleRevertCommitted(sessionID: string): Promise<void> {
    if (!sessionID) return;
    const s = this.sessions.get(sessionID);
    if (s?.pendingRevertCommitAck) {
      s.pendingRevertCommitAck = false;
      return;
    }
    await this.resetSession(sessionID, { reason: "Session reverted" });
  }

  private async loadHistoryCheckpoints(s: BridgeSession): Promise<PersistedHistoryCheckpoints> {
    if (s.historyCheckpoints !== undefined) {
      return { checkpoints: s.historyCheckpoints, interrupted: s.historyInterrupted === true };
    }
    const raw = await this.ctx.storage.get(`${HISTORY_STORAGE_KEY_PREFIX}${s.sessionID}`).catch(() => undefined);
    const parsed = parseHistoryCheckpoints(raw);
    s.historyCheckpoints = parsed.checkpoints;
    s.historyInterrupted = parsed.interrupted;
    return parsed;
  }

  private saveHistoryCheckpoints(
    s: BridgeSession,
    checkpoints: readonly HistoryCheckpoint[],
    options?: { readonly interrupted?: boolean },
  ): Promise<void> {
    const interrupted = options?.interrupted === true;
    s.historyCheckpoints = checkpoints;
    s.historyInterrupted = interrupted;
    return this.ctx.storage
      .set(`${HISTORY_STORAGE_KEY_PREFIX}${s.sessionID}`, { checkpoints, interrupted })
      .catch(() => {});
  }

  private persistTurnHistoryCheckpoints(s: BridgeSession, turn: ActiveTurn, interrupted: boolean): Promise<void> {
    if (
      turn.historySaved ||
      turn.skipHistorySave ||
      turn.abortedOnApiError ||
      this.disposed ||
      !turn.submittedCheckpoints ||
      turn.submittedCheckpoints.length === 0
    ) {
      return Promise.resolve();
    }
    turn.historySaved = true;
    return this.saveHistoryCheckpoints(s, turn.submittedCheckpoints, { interrupted });
  }

  async resetSession(sessionID: string, options?: { readonly cwd?: string; readonly reason?: string; readonly clearTitle?: boolean; readonly preserveRevertCommitAck?: boolean }): Promise<void> {
    const existing = this.sessions.get(sessionID);
    if (existing?.activeTurn) existing.activeTurn.skipHistorySave = true;
    await this.handleInterrupt(sessionID, options?.reason ?? "Session reset");
    await this.revokeSessionCapabilities(sessionID);
    const s = this.sessions.get(sessionID);
    if (s) {
      this.clearBatchBuffer(s);
      if (options?.cwd) s.cwd = options.cwd;
      await this.clearSessionProc(s, s.proc, { closeAcpId: s.acpSessionId });
      Object.assign(s, {
        availableCommands: undefined,
        ...(options?.clearTitle
          ? {
              lastTitleSent: undefined,
              lastAcpTitle: undefined,
              pendingTitleUpdate: undefined,
              lastAutoTitle: undefined,
              userRenamedTitle: undefined,
            }
          : {}),
        resumeFallbackWarning: undefined,
        subagentOmittedForCatalog: undefined,
        subagentAgent: undefined,
        injectedAgentInstructions: undefined,
        injectedOpenCodeInstructionsHash: undefined,
        lastOpenCodeDate: undefined,
        compactCapture: undefined,
        revertStaged: false,
        historyCheckpoints: undefined,
        historyInterrupted: undefined,
        ...(!options?.preserveRevertCommitAck ? { pendingRevertCommitAck: false } : {}),
        lastContextUsed: undefined,
        lastContextSize: undefined,
        lastSteps: undefined,
        lastStepsSignature: undefined,
        lastError: null,
      });
    }
    await Promise.allSettled([
      this.ctx.storage.remove(`${STORAGE_KEY_PREFIX}${sessionID}`),
      ...(options?.clearTitle ? [this.ctx.storage.remove(`${TITLE_STORAGE_KEY_PREFIX}${sessionID}`)] : []),
      this.ctx.storage.remove(`${AGENT_STORAGE_KEY_PREFIX}${sessionID}`),
      this.ctx.storage.remove(`${INSTRUCTIONS_STORAGE_KEY_PREFIX}${sessionID}`),
      this.ctx.storage.remove(`${DATE_STORAGE_KEY_PREFIX}${sessionID}`),
      this.ctx.storage.remove(`${HISTORY_STORAGE_KEY_PREFIX}${sessionID}`),
    ]);
  }

  async disposeSessionProcess(sessionID: string): Promise<void> {
    await this.handleInterrupt(sessionID, "Session paused");
    await this.revokeSessionCapabilities(sessionID);
    const s = this.sessions.get(sessionID);
    if (s?.proc) await this.clearSessionProc(s, s.proc);
  }

  /** Retires an idle child or temp-workspace session's ACP process immediately while keeping its stored session resumable. */
  async retireIdleChildSession(sessionID: string, backgroundCount = 0): Promise<boolean> {
    if (!sessionID || this.disposed || backgroundCount > 0) return false;
    const s = this.sessions.get(sessionID);
    if (!s?.proc || s.deleted || s.activeTurn || s.startLock || s.bufferedBackgroundResults?.length) return false;
    if (this.bridgeOptions.subagentBroker?.hasActiveRuns(sessionID)) return false;
    if (!isTempDirectory(s.cwd)) {
      const raw = await Promise.resolve(this.ctx.session?.get?.({ sessionID })).catch(() => undefined);
      const info = raw?.data && typeof raw.data === "object" ? raw.data : raw;
      if (typeof info?.parentID !== "string" || !info.parentID.trim()) return false;
    }
    if (
      this.disposed ||
      s.deleted ||
      this.sessions.get(sessionID) !== s ||
      !s.proc ||
      s.activeTurn ||
      s.startLock ||
      s.bufferedBackgroundResults?.length ||
      this.bridgeOptions.subagentBroker?.hasActiveRuns(sessionID)
    ) {
      return false;
    }
    const targetProc = s.proc;
    const retirePromise = (async () => {
      await this.clearSessionProc(s, targetProc);
      await this.revokeSessionCapabilities(sessionID);
    })();
    const lock = retirePromise.finally(() => {
      if (s.startLock === lock) s.startLock = undefined;
    });
    s.startLock = lock;
    await lock;
    return true;
  }

  private async reapIdleSessions(): Promise<void> {
    if (this.disposed) return;
    const now = Date.now();
    for (const s of this.sessions.values()) {
      if (
        !s.activeTurn &&
        !s.startLock &&
        s.proc &&
        !this.bridgeOptions.subagentBroker?.hasActiveRuns(s.sessionID) &&
        now - s.lastActivityAt >= SESSION_IDLE_TIMEOUT_MS
      ) {
        await this.disposeSessionProcess(s.sessionID).catch(() => {});
      }
    }
  }

  private saveTitleState(sessionID: string, patch: StoredTitleState): void {
    if (!sessionID) return;
    const s = this.sessions.get(sessionID);
    if (s) {
      const acpTitle = patch.acpTitle ?? s.lastAcpTitle;
      const autoTitle = patch.autoTitle ?? s.lastAutoTitle;
      const userRenamed = patch.userRenamed ?? s.userRenamedTitle;
      const next: StoredTitleState = {
        ...(acpTitle ? { acpTitle } : {}),
        ...(autoTitle ? { autoTitle } : {}),
        ...(userRenamed ? { userRenamed } : {}),
      };
      void this.ctx.storage.set(`${TITLE_STORAGE_KEY_PREFIX}${sessionID}`, next).catch(() => {});
      return;
    }
    void (async () => {
      const key = `${TITLE_STORAGE_KEY_PREFIX}${sessionID}`;
      const existing = await this.ctx.storage.get(key).catch(() => undefined);
      const hasAcp =
        (existing && typeof existing === "object") ||
        typeof (await this.ctx.storage.get(`${STORAGE_KEY_PREFIX}${sessionID}`).catch(() => undefined)) === "string";
      if (!hasAcp) return;
      const prev = existing && typeof existing === "object" ? (existing as StoredTitleState) : {};
      const acpTitle = patch.acpTitle ?? (typeof prev.acpTitle === "string" ? prev.acpTitle : undefined);
      const autoTitle = patch.autoTitle ?? (typeof prev.autoTitle === "string" ? prev.autoTitle : undefined);
      const userRenamed = patch.userRenamed ?? (typeof prev.userRenamed === "string" ? prev.userRenamed : undefined);
      const next: StoredTitleState = {
        ...(acpTitle ? { acpTitle } : {}),
        ...(autoTitle ? { autoTitle } : {}),
        ...(userRenamed ? { userRenamed } : {}),
      };
      await this.ctx.storage.set(key, next).catch(() => {});
    })();
  }

  async hydrateTitleState(s: BridgeSession, currentSessionTitle?: string): Promise<void> {
    let clearStoredUserRenamed = false;
    const raw = await this.ctx.storage.get(`${TITLE_STORAGE_KEY_PREFIX}${s.sessionID}`).catch(() => undefined);
    if (raw && typeof raw === "object") {
      const stored = raw as Record<string, unknown>;
      if (!s.lastAcpTitle && typeof stored.acpTitle === "string") {
        const storedAcpTitle = stored.acpTitle.trim();
        if (storedAcpTitle && !isDefaultSessionTitle(storedAcpTitle)) {
          s.lastAcpTitle = storedAcpTitle;
          s.lastTitleSent ??= s.lastAcpTitle;
        }
      }
      if (!s.lastAutoTitle && typeof stored.autoTitle === "string" && stored.autoTitle.trim()) {
        s.lastAutoTitle = stored.autoTitle.trim();
      }
      const storedUserRenamed = typeof stored.userRenamed === "string" ? stored.userRenamed.trim() : "";
      if (storedUserRenamed) {
        if (isDefaultSessionTitle(storedUserRenamed) || (s.lastAutoTitle && storedUserRenamed === s.lastAutoTitle)) {
          clearStoredUserRenamed = true;
        } else if (!s.userRenamedTitle) {
          s.userRenamedTitle = storedUserRenamed;
        }
      }
    }
    if (clearStoredUserRenamed) {
      this.saveTitleState(s.sessionID, {});
    }
    const recentRenamed = this.recentUserRenames.get(s.sessionID);
    if (recentRenamed !== undefined) {
      this.recentUserRenames.delete(s.sessionID);
      if (
        !s.userRenamedTitle &&
        recentRenamed &&
        !isDefaultSessionTitle(recentRenamed) &&
        recentRenamed !== s.lastAcpTitle &&
        recentRenamed !== s.lastAutoTitle
      ) {
        s.userRenamedTitle = recentRenamed;
        this.saveTitleState(s.sessionID, { userRenamed: recentRenamed });
      }
    }
    const current = typeof currentSessionTitle === "string" ? currentSessionTitle.trim() : "";
    const autoTs = current ? this.recentAutoTitles.get(current) : undefined;
    if (autoTs !== undefined && Date.now() - autoTs <= 60_000) {
      if (!s.lastAutoTitle) s.lastAutoTitle = current;
      this.saveTitleState(s.sessionID, { autoTitle: current });
    } else if (
      !s.userRenamedTitle &&
      current &&
      !isDefaultSessionTitle(current) &&
      current !== s.lastAcpTitle &&
      current !== s.lastAutoTitle
    ) {
      s.userRenamedTitle = current;
      this.saveTitleState(s.sessionID, { userRenamed: current });
    }
  }

  getKnownAcpTitle(sessionID?: string): string | undefined {
    if (!sessionID) return undefined;
    const s = this.sessions.get(sessionID);
    if (!s || s.userRenamedTitle) return undefined;
    return s.lastAcpTitle ?? s.lastTitleSent;
  }

  markAutoTitle(sessionID: string | undefined, title?: string): void {
    if (typeof title !== "string" || !title.trim()) return;
    const trimmed = title.trim();
    const now = Date.now();
    for (const [key, ts] of this.recentAutoTitles) {
      if (now - ts > 60_000) this.recentAutoTitles.delete(key);
    }
    if (this.recentAutoTitles.size >= 32) {
      const oldestKey = this.recentAutoTitles.keys().next().value;
      if (oldestKey !== undefined) this.recentAutoTitles.delete(oldestKey);
    }
    this.recentAutoTitles.set(trimmed, now);
    if (typeof sessionID === "string" && sessionID) {
      this.getOrCreateSession(sessionID).lastAutoTitle = trimmed;
      this.saveTitleState(sessionID, { autoTitle: trimmed });
    }
  }

  private pushAcpTitle(s: BridgeSession, title: string, force = false): void {
    if (s.userRenamedTitle || !this.ctx.session.update) return;
    if (!force && (s.lastTitleSent === title || s.pendingTitleUpdate === title)) return;
    if (s.pendingTitleUpdate === title) return;
    s.pendingTitleUpdate = title;
    void Promise.resolve(this.ctx.session.update({ sessionID: s.sessionID, title }))
      .then(() => {
        if (s.pendingTitleUpdate === title) s.pendingTitleUpdate = undefined;
        s.lastTitleSent = title;
        this.saveTitleState(s.sessionID, { acpTitle: title });
      })
      .catch(() => {
        if (s.pendingTitleUpdate === title) s.pendingTitleUpdate = undefined;
      });
  }

  handleSessionRenamed(sessionID: string, title?: string): void {
    if (typeof title !== "string" || !title.trim()) return;
    const trimmed = title.trim();
    const s = this.sessions.get(sessionID);
    const autoTs = this.recentAutoTitles.get(trimmed);
    if (autoTs !== undefined && Date.now() - autoTs <= 60_000) {
      const target = this.getOrCreateSession(sessionID);
      target.lastAutoTitle = trimmed;
      this.saveTitleState(sessionID, { autoTitle: trimmed });
      if (!target.userRenamedTitle && target.lastAcpTitle && target.lastAcpTitle !== trimmed) {
        this.pushAcpTitle(target, target.lastAcpTitle, true);
      }
      return;
    }
    if (s) {
      if (s.lastAutoTitle === trimmed) {
        if (!s.userRenamedTitle && s.lastAcpTitle && s.lastAcpTitle !== trimmed) {
          this.pushAcpTitle(s, s.lastAcpTitle, true);
        }
        return;
      }
      if (s.lastTitleSent === trimmed || s.pendingTitleUpdate === trimmed || s.lastAcpTitle === trimmed) return;
      if (isDefaultSessionTitle(trimmed)) return;
      s.userRenamedTitle = trimmed;
      this.recentUserRenames.delete(sessionID);
    }
    if (isDefaultSessionTitle(trimmed)) return;
    if (!s) {
      if (this.recentUserRenames.size >= 64) {
        const oldestKey = this.recentUserRenames.keys().next().value;
        if (oldestKey !== undefined) this.recentUserRenames.delete(oldestKey);
      }
      this.recentUserRenames.set(sessionID, trimmed);
    }
    this.saveTitleState(sessionID, { userRenamed: trimmed });
  }

  async handleSessionMoved(sessionID: string, newDirectory?: string): Promise<void> {
    if (!newDirectory) return;
    const s = this.sessions.get(sessionID);
    if (!s || s.cwd !== newDirectory) await this.resetSession(sessionID, { cwd: newDirectory, reason: "Session moved" });
    if (isPathInsideRoot(path.resolve(this.defaultCwd), path.resolve(newDirectory))) return;
    const tracked = this.sessions.get(sessionID);
    if (!tracked || tracked.activeTurn || tracked.startLock || tracked.proc) return;
    this.sessions.delete(sessionID);
  }

  async handleSessionForked(
    sessionID: string,
    data?: {
      readonly parentID?: string;
      readonly boundary?: { readonly type?: string; readonly messageID?: string };
      readonly cwd?: string;
    },
  ): Promise<void> {
    if (!sessionID || this.disposed || data?.boundary?.type !== "through") return;
    const existingPending = this.pendingForks.get(sessionID);
    if (existingPending) {
      await existingPending.catch(() => {});
      return;
    }
    const existingSession = this.sessions.get(sessionID);
    if (existingSession?.deleted || existingSession?.acpSessionId || existingSession?.proc || existingSession?.startLock) {
      return;
    }
    const parentID = typeof data?.parentID === "string" ? data.parentID.trim() : "";
    if (!parentID || parentID === sessionID) return;
    const parent = this.sessions.get(parentID);
    if (!parent?.proc || parent.proc.isClosed || !parent.acpSessionId || !parent.proc.supportsForkSession()) return;
    const task = (async () => {
      const existingStoredId = await this.ctx.storage.get(`${STORAGE_KEY_PREFIX}${sessionID}`).catch(() => undefined);
      if (typeof existingStoredId === "string" && existingStoredId.trim()) return;
      if (parent?.cancelWaitLock) await parent.cancelWaitLock.catch(() => {});
      if (
        this.disposed ||
        !parent?.proc ||
        parent.proc.isClosed ||
        !parent.acpSessionId ||
        !parent.proc.supportsForkSession()
      ) {
        return;
      }
      const currentSession = this.sessions.get(sessionID);
      if (currentSession?.deleted || currentSession?.acpSessionId || currentSession?.proc || currentSession?.startLock) {
        return;
      }
      let cwd = typeof data?.cwd === "string" && data.cwd.trim() ? data.cwd.trim() : parent.cwd || this.defaultCwd;
      if (!data?.cwd) {
        try {
          const info = await this.ctx.session.get({ sessionID });
          const dir = info?.location?.directory ?? info?.data?.location?.directory ?? info?.directory;
          if (typeof dir === "string" && dir) cwd = dir;
        } catch {}
      }
      try {
        const forked = await parent.proc.forkSession(parent.acpSessionId, cwd);
        if (typeof forked?.sessionId === "string" && forked.sessionId) {
          if (!this.disposed && !this.sessions.get(sessionID)?.acpSessionId && !this.sessions.get(sessionID)?.deleted) {
            await this.ctx.storage.set(`${STORAGE_KEY_PREFIX}${sessionID}`, forked.sessionId).catch(() => {});
            const inheritedAgent =
              parent.injectedAgentInstructions ??
              (await this.ctx.storage.get(`${AGENT_STORAGE_KEY_PREFIX}${parentID}`).catch(() => undefined));
            if (typeof inheritedAgent === "string" && inheritedAgent.trim()) {
              await this.ctx.storage.set(`${AGENT_STORAGE_KEY_PREFIX}${sessionID}`, inheritedAgent.trim()).catch(() => {});
            }
            const inheritedInstructionsHash =
              parent.injectedOpenCodeInstructionsHash ??
              (await this.ctx.storage.get(`${INSTRUCTIONS_STORAGE_KEY_PREFIX}${parentID}`).catch(() => undefined));
            if (typeof inheritedInstructionsHash === "string" && inheritedInstructionsHash.trim()) {
              await this.ctx.storage.set(`${INSTRUCTIONS_STORAGE_KEY_PREFIX}${sessionID}`, inheritedInstructionsHash.trim()).catch(() => {});
            }
            const inheritedDate =
              parent.lastOpenCodeDate ??
              (await this.ctx.storage.get(`${DATE_STORAGE_KEY_PREFIX}${parentID}`).catch(() => undefined));
            if (typeof inheritedDate === "string" && inheritedDate.trim()) {
              await this.ctx.storage.set(`${DATE_STORAGE_KEY_PREFIX}${sessionID}`, inheritedDate.trim()).catch(() => {});
            }
            const inheritedHistory =
              parent.historyCheckpoints && parent.historyCheckpoints.length > 0
                ? { checkpoints: parent.historyCheckpoints, interrupted: parent.historyInterrupted === true }
                : parseHistoryCheckpoints(
                    await this.ctx.storage.get(`${HISTORY_STORAGE_KEY_PREFIX}${parentID}`).catch(() => undefined),
                  );
            if (inheritedHistory.checkpoints.length > 0) {
              await this.ctx.storage
                .set(`${HISTORY_STORAGE_KEY_PREFIX}${sessionID}`, {
                  checkpoints: inheritedHistory.checkpoints,
                  interrupted: inheritedHistory.interrupted,
                })
                .catch(() => {});
            }
          }
          if (parent.proc.supportsCloseSession()) await parent.proc.closeSession(forked.sessionId);
        }
      } catch {}
    })();
    this.pendingForks.set(sessionID, task);
    void task.finally(() => {
      if (this.pendingForks.get(sessionID) === task) this.pendingForks.delete(sessionID);
    });
    await task;
  }

  /** Forks a not-yet-started session from its OpenCode fork parent before the ACP session exists. */
  async ensureLazyForkFromParent(sessionID: string, forkParentID: string): Promise<void> {
    if (!sessionID || !forkParentID || forkParentID === sessionID || this.disposed) return;
    if (this.pendingForks.has(sessionID)) await this.pendingForks.get(sessionID)?.catch(() => {});
    if (this.sessions.get(sessionID)?.acpSessionId) return;
    const storedId = await this.ctx.storage.get(`${STORAGE_KEY_PREFIX}${sessionID}`).catch(() => undefined);
    if (typeof storedId === "string" && storedId.trim()) return;
    await this.handleSessionForked(sessionID, { parentID: forkParentID, boundary: { type: "through" } });
    if (this.pendingForks.has(sessionID)) await this.pendingForks.get(sessionID)?.catch(() => {});
  }

  setPendingCommandReply(sessionID: string, commandName: string, reply: string): void {
    if (!sessionID) return;
    const normalized = commandName.trim().replace(/^\/+/, "");
    if (!normalized) return;
    this.pendingCommandReplies.set(sessionID, { commandText: `/${normalized}`, reply });
  }

  createLocalCommandStream(text: string, sessionID?: string): ReadableStream<any> {
    return this.immediateStream(
      "local_command",
      text,
      sessionID ? this.sessions.get(sessionID)?.lastContextUsed : undefined,
    );
  }

  consumePendingCommandReply(sessionID: string, prompt?: readonly any[]): string | undefined {
    const entry = this.pendingCommandReplies.get(sessionID);
    if (!entry) return undefined;
    if (prompt !== undefined && !matchesPendingCommandPrompt(prompt, entry.commandText)) return undefined;
    this.pendingCommandReplies.delete(sessionID);
    return entry.reply;
  }

  private clearBatchBuffer(s: BridgeSession): string[] {
    if (s.batchFlushTimer) {
      clearTimeout(s.batchFlushTimer);
      s.batchFlushTimer = undefined;
    }
    s.pendingBatchFlush = false;
    const drained = s.bufferedBackgroundResults ? [...s.bufferedBackgroundResults] : [];
    s.bufferedBackgroundResults = undefined;
    return drained;
  }

  private scheduleBatchFlush(s: BridgeSession): void {
    if (s.batchFlushTimer || this.disposed || typeof this.ctx.session?.synthetic !== "function") return;
    s.batchFlushTimer = setTimeout(() => {
      s.batchFlushTimer = undefined;
      if (this.disposed || !s.bufferedBackgroundResults?.length) return;
      s.pendingBatchFlush = true;
      void this.ctx.session
        .synthetic!({
          sessionID: s.sessionID,
          text: BATCH_FLUSH_MARKER,
          description: "opencode-agy-client batch flush",
          resume: true,
        })
        .catch(() => {
          s.pendingBatchFlush = false;
        });
    }, BATCH_COALESCE_MAX_WAIT_MS);
    s.batchFlushTimer.unref?.();
  }

  async deleteSession(sessionID: string): Promise<void> {
    this.pendingCommandReplies.delete(sessionID);
    const s = this.sessions.get(sessionID);
    if (s) s.deleted = true;
    await this.resetSession(sessionID, { reason: "Session deleted", clearTitle: true });
    if (s?.startLock) await s.startLock.catch(() => {});
    if (s?.proc) await this.clearSessionProc(s, s.proc);
    if (this.sessions.get(sessionID) === s) this.sessions.delete(sessionID);
  }

  disposeAll(options?: { readonly allowHandover?: boolean }): Promise<void> {
    const allowHandover = options?.allowHandover === true;
    if (this.disposePromise) {
      if (!allowHandover) {
        return this.disposePromise.then(() => clearReloadHandoverForLocation(this.defaultCwd).catch(() => {}));
      }
      return this.disposePromise;
    }
    this.disposed = true;
    this.pendingReprobeAfterAbort = false;
    this.catalogProbeAbort?.abort(new Error("opencode-agy-client plugin was disposed"));
    this.disposeAbort.abort();
    this.pendingForks.clear();
    this.pendingCommandReplies.clear();
    this.recentAutoTitles.clear();
    this.recentUserRenames.clear();
    for (const waiter of this.turnSlotWaiters.splice(0)) {
      waiter.cleanup();
      waiter.reject(new Error("opencode-agy-client plugin was disposed"));
    }
    this.cancelPendingPermissions();
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = undefined;
    }
    this.disposePromise = (async () => {
      const interruptedSessionIds: string[] = [];
      for (const s of this.sessions.values()) {
        if (s.activeTurn && !s.activeTurn.abortedOnApiError) interruptedSessionIds.push(s.sessionID);
      }
      if (interruptedSessionIds.length > 0) {
        await this.ctx.storage.set(this.interruptedTurnsStorageKey(), { savedAt: Date.now(), sessions: interruptedSessionIds }).catch(() => {});
      }
      const jobs: Promise<void>[] = [];
      if (this.catalogProbePromise) {
        jobs.push(this.catalogProbePromise.then(() => undefined, () => undefined));
      }
      const parked: ParkedProcessEntry[] = [];
      for (const s of this.sessions.values()) {
        this.clearBatchBuffer(s);
        if (s.activeTurn) this.clearToolHeartbeatTimer(s.activeTurn);
        const hadActiveTurn = Boolean(s.activeTurn);
        if (s.activeTurn) {
          const activeTurn = s.activeTurn;
          if (
            activeTurn.promptInFlight &&
            !activeTurn.historySaved &&
            !activeTurn.skipHistorySave &&
            !activeTurn.abortedOnApiError &&
            activeTurn.submittedCheckpoints &&
            activeTurn.submittedCheckpoints.length > 0
          ) {
            activeTurn.historySaved = true;
            jobs.push(this.saveHistoryCheckpoints(s, activeTurn.submittedCheckpoints, { interrupted: true }));
          }
          this.emitFinishTurn(
            s,
            activeTurn,
            "plugin_unloaded",
            "stop",
            true,
            activeTurn.abortedOnApiError
              ? "Plugin unloaded; Antigravity session stopped."
              : "Plugin reloading; Antigravity session will resume automatically.",
          );
        }
        if (s.proc) {
          const { proc, acpSessionId: sid } = s;
          if (hadActiveTurn && !proc.isClosed && sid) proc.notifyCancel(sid);
          if (allowHandover && !hadActiveTurn && !s.startLock && !proc.isClosed && !isTempDirectory(s.cwd) && !s.hasPluginHostedMcp) {
            parked.push({
              sessionID: s.sessionID,
              proc,
              cwd: s.cwd,
              authIdentity: s.authIdentity,
              lastContextUsed: s.lastContextUsed,
              lastActiveAt: s.lastActivityAt,
              mcpSignature: s.lastMcpSignature,
            });
            this.activeProcs.delete(proc);
            s.proc = undefined;
            proc.rebindHandlers({
              onUpdate: () => {},
              onPermissionRequest: async () => ({ outcome: "cancelled" }),
              onElicitationRequest: undefined,
              onExit: () => {},
            });
            continue;
          }
          jobs.push(this.clearSessionProc(s, proc));
        }
      }
      if (parked.length > 0) registerHandover(this.locationKey, parked);
      for (const proc of this.activeProcs) {
        this.intentionallyDisposed.add(proc);
        jobs.push(proc.dispose().catch(() => {}));
      }
      await Promise.allSettled(jobs);
      await this.cancelPendingForms();
      await this.codeModeHost?.dispose().catch(() => {});
      await this.skillBridgeHost?.dispose().catch(() => {});
      await this.worktreeBridgeHost?.dispose().catch(() => {});
      this.activeProcs.clear();
      this.sessions.clear();
    })();
    return this.disposePromise;
  }

  private interruptedTurnsStorageKey(): string {
    const hash = createHash("sha256").update(this.locationKey).digest("hex").slice(0, 16);
    return `${INTERRUPTED_TURNS_STORAGE_KEY}:${hash}`;
  }

  private async waitUnlessDisposed(ms: number): Promise<boolean> {
    if (this.disposed) return false;
    const signal = this.disposeAbort.signal;
    return new Promise<boolean>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let finished = false;
      const finish = (completed: boolean): void => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        signal.removeEventListener("abort", onDispose);
        resolve(completed);
      };
      const onDispose = (): void => finish(false);
      timer = setTimeout(() => finish(true), ms);
      timer.unref?.();
      signal.addEventListener("abort", onDispose, { once: true });
      if (signal.aborted) finish(false);
    });
  }

  private async settleInterruptedSession(sessionID: string, timeoutMs: number): Promise<void> {
    const wait = this.ctx.session.wait;
    if (typeof wait !== "function") return;
    const signal = this.disposeAbort.signal;
    await new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let finished = false;
      const finish = (): void => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        resolve();
      };
      timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      signal.addEventListener("abort", finish, { once: true });
      try {
        Promise.resolve(wait.call(this.ctx.session, { sessionID })).then(finish, finish);
      } catch {
        finish();
      }
      if (signal.aborted) finish();
    });
  }

  /**
   * Resumes Antigravity turns interrupted by a recent plugin unload within the recovery TTL.
   *
   * @param options Optional settle timeout, retry delays, and jitter upper bound.
   * @returns A promise that settles after each recorded session is resumed, skipped, or released back to storage.
   */
  async resumeInterruptedTurns(options?: {
    readonly settleTimeoutMs?: number;
    readonly retryDelaysMs?: readonly number[];
    readonly jitterMaxMs?: number;
  }): Promise<void> {
    if (this.disposed || typeof this.ctx.session?.synthetic !== "function") return;
    const shared = {
      settleTimeoutMs: options?.settleTimeoutMs ?? 10_000,
      retryDelaysMs: options?.retryDelaysMs ?? [500, 1_500],
      jitterMaxMs: options?.jitterMaxMs ?? 500,
    };
    await this.resumeInterruptedTurnsFrom(this.interruptedTurnsStorageKey(), shared);
    if (this.disposed) return;
    await this.resumeInterruptedTurnsFrom(INTERRUPTED_TURNS_STORAGE_KEY, { ...shared, claimLocationKey: this.locationKey });
  }

  private async resumeInterruptedTurnsFrom(
    storageKey: string,
    options: {
      readonly settleTimeoutMs: number;
      readonly retryDelaysMs: readonly number[];
      readonly jitterMaxMs: number;
      readonly claimLocationKey?: string;
    },
  ): Promise<void> {
    const { settleTimeoutMs, retryDelaysMs, jitterMaxMs, claimLocationKey } = options;
    const synthetic = this.ctx.session?.synthetic;
    if (typeof synthetic !== "function") return;
    const raw = (await this.ctx.storage.get(storageKey).catch(() => undefined)) as
      | { savedAt?: unknown; sessions?: unknown }
      | undefined;
    if (!raw || typeof raw !== "object") {
      if (claimLocationKey === undefined) await this.ctx.storage.remove(storageKey).catch(() => {});
      return;
    }
    if (typeof raw.savedAt !== "number" || !Number.isFinite(raw.savedAt) || Date.now() - raw.savedAt > RELOAD_RESUME_TTL_MS) {
      await this.ctx.storage.remove(storageKey).catch(() => {});
      return;
    }
    if (!Array.isArray(raw.sessions)) {
      await this.ctx.storage.remove(storageKey).catch(() => {});
      return;
    }
    const savedAt = raw.savedAt;
    const remaining = new Set(raw.sessions.filter((id): id is string => typeof id === "string" && id.trim().length > 0));
    if (remaining.size === 0) {
      await this.ctx.storage.remove(storageKey).catch(() => {});
      return;
    }
    const persistRemaining = async (): Promise<void> => {
      if (remaining.size === 0) {
        await this.ctx.storage.remove(storageKey).catch(() => {});
        return;
      }
      await this.ctx.storage.set(storageKey, { savedAt, sessions: [...remaining] }).catch(() => {});
    };

    const sessionIds = [...remaining];
    for (let i = 0; i < sessionIds.length; i++) {
      if (this.disposed) return;
      const sessionID = sessionIds[i];
      if (i > 0 && jitterMaxMs > 0) {
        const jitterMs = Math.floor(Math.random() * jitterMaxMs);
        if (jitterMs > 0 && !(await this.waitUnlessDisposed(jitterMs))) return;
        if (this.disposed) return;
      }
      const info = await this.ctx.session.get({ sessionID }).catch(() => undefined);
      const session = info?.data && typeof info.data === "object" ? info.data : info;
      if (claimLocationKey !== undefined) {
        const locatedDirectory = session?.location?.directory ?? session?.directory;
        if (
          typeof locatedDirectory !== "string" ||
          !locatedDirectory.trim() ||
          handoverLocationKey(locatedDirectory) !== claimLocationKey
        ) {
          continue;
        }
      }
      const resolvedProvider = this.resolveSessionProviderID
        ? await this.resolveSessionProviderID(sessionID).catch(() => undefined)
        : undefined;
      const providerID = resolvedProvider ?? session?.model?.providerID ?? info?.model?.providerID;
      if (!session || session.time?.archived || providerID !== ACP_PROVIDER_ID) {
        remaining.delete(sessionID);
        await persistRemaining();
        continue;
      }
      await this.settleInterruptedSession(sessionID, settleTimeoutMs);
      if (this.disposed) return;
      let lastError = "";
      let resumed = false;
      const attempts = 1 + retryDelaysMs.length;
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (this.disposed) return;
        if (Date.now() - savedAt > RELOAD_RESUME_TTL_MS) break;
        try {
          await synthetic.call(this.ctx.session, {
            sessionID,
            text: "[OpenCode plugin reloaded; continue from where you left off.]",
            description: "opencode-agy-client reload resume",
            delivery: "queue",
            resume: true,
          });
          resumed = true;
          break;
        } catch (error) {
          lastError = scrubSecrets(error instanceof Error ? error.message : String(error));
          if (attempt >= attempts - 1) break;
          const retryDelayMs = retryDelaysMs[attempt] ?? 0;
          if (retryDelayMs > 0 && !(await this.waitUnlessDisposed(retryDelayMs))) return;
        }
      }
      if (this.disposed) return;
      remaining.delete(sessionID);
      await persistRemaining();
      if (!resumed) {
        this.addStartupWarning(
          "reload resume",
          `Failed to resume interrupted session ${sessionID}: ${lastError || "unknown error"}`,
        );
      }
    }
  }

  private emitPart(turn: ActiveTurn, part: any): void {
    try {
      turn.controller?.enqueue(part);
    } catch {}
  }

  private emitReasoningNote(turn: ActiveTurn, text: string): void {
    if (!turn.controller) return;
    this.closeOpenBlocks(turn);
    const id = `r_${++turn.partSeq}`;
    const meta = { [ACP_PROVIDER_ID]: { acp: true } };
    this.emitPart(turn, { type: "reasoning-start", id, providerMetadata: meta });
    this.emitPart(turn, { type: "reasoning-delta", id, delta: text });
    this.emitPart(turn, { type: "reasoning-end", id, providerMetadata: meta });
  }

  private clearToolHeartbeatTimer(turn: ActiveTurn): void {
    if (turn.heartbeatTimer) {
      clearInterval(turn.heartbeatTimer);
      turn.heartbeatTimer = undefined;
    }
  }

  private ensureToolHeartbeatTimer(s: BridgeSession, turn: ActiveTurn): void {
    if (turn.heartbeatTimer || this.disposed) return;
    const timer = setInterval(() => this.checkToolHeartbeats(s, turn), TOOL_HEARTBEAT_CHECK_MS);
    timer.unref?.();
    turn.heartbeatTimer = timer;
  }

  private checkToolHeartbeats(s: BridgeSession, turn: ActiveTurn): void {
    if (
      this.disposed ||
      s.activeTurn !== turn ||
      turn.abortedOnApiError ||
      !turn.controller ||
      turn.activeNativeTools.size === 0
    ) {
      this.clearToolHeartbeatTimer(turn);
      return;
    }
    const now = Date.now();
    const due: Array<{ readonly state: ActiveNativeToolState; readonly elapsedMs: number }> = [];
    for (const state of turn.activeNativeTools.values()) {
      if (state.displayName === QUESTION_TOOL_DISPLAY_NAME) continue;
      const elapsedMs = now - state.startedAt;
      if (elapsedMs < TOOL_HEARTBEAT_FIRST_MS) continue;
      if (state.lastHeartbeatAt !== undefined && now - state.lastHeartbeatAt < TOOL_HEARTBEAT_INTERVAL_MS) continue;
      due.push({ state, elapsedMs });
    }
    if (due.length === 0) return;
    for (const entry of due) entry.state.lastHeartbeatAt = now;
    const text = due
      .map((entry) => `${entry.state.displayName} (${Math.round(entry.elapsedMs / 1000)}s elapsed, no update from Antigravity)`)
      .join("; ");
    this.emitReasoningNote(turn, `Tool still running: ${text}.`);
  }

  private formatWaitDuration(durationMs: number): string {
    return durationMs >= 1000 ? `${(durationMs / 1000).toFixed(1)}s` : `${Math.round(durationMs)}ms`;
  }

  private recordPermissionWait(
    s: BridgeSession,
    tool: string,
    durationMs: number,
    outcome: PermissionWaitLogEntry["outcome"],
  ): void {
    const entry: PermissionWaitLogEntry = { tool, durationMs: Math.round(durationMs), outcome };
    const waits = s.permissionWaits ?? [];
    waits.push(entry);
    while (waits.length > PERMISSION_WAIT_LOG_MAX) waits.shift();
    s.permissionWaits = waits;
    if (durationMs >= PERMISSION_WAIT_PERSIST_MIN_MS) {
      void this.ctx.storage.set(`${PERMISSION_WAIT_STORAGE_KEY_PREFIX}${s.sessionID}`, waits).catch(() => {});
    }
    if (durationMs >= PERMISSION_WAIT_PART_MIN_MS && s.activeTurn && !s.activeTurn.abortedOnApiError) {
      this.emitReasoningNote(s.activeTurn, `Permission wait for ${tool}: ${this.formatWaitDuration(durationMs)} (${outcome}).`);
    }
  }

  private async hydratePermissionWaits(s: BridgeSession): Promise<void> {
    if (s.permissionWaits !== undefined) return;
    const raw = await this.ctx.storage.get(`${PERMISSION_WAIT_STORAGE_KEY_PREFIX}${s.sessionID}`).catch(() => undefined);
    if (!Array.isArray(raw)) return;
    const valid: PermissionWaitLogEntry[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const e = item as Record<string, unknown>;
      if (typeof e.tool !== "string" || !e.tool) continue;
      if (typeof e.durationMs !== "number" || !Number.isFinite(e.durationMs) || e.durationMs < 0) continue;
      if (e.outcome !== "allowed" && e.outcome !== "denied" && e.outcome !== "cancelled") continue;
      valid.push({
        tool: e.tool.slice(0, 120),
        durationMs: Math.round(e.durationMs),
        outcome: e.outcome,
      });
    }
    if (valid.length > 0) s.permissionWaits = valid.slice(-PERMISSION_WAIT_LOG_MAX);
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

  private finishControllerWithError(
    turn: ActiveTurn,
    error: Error,
    options?: { readonly rawFinish?: string; readonly local?: boolean; readonly contextUsed?: number },
  ): void {
    const apiError = toUpstreamApiCallError(error);
    this.clearToolHeartbeatTimer(turn);
    this.closeOpenBlocks(turn);
    for (const [toolCallId, state] of turn.activeNativeTools) {
      this.emitPart(turn, {
        type: "tool-result",
        toolCallId,
        toolName: state.displayName,
        result: { status: "error", message: apiError.message },
        isError: true,
        dynamic: true,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      });
    }
    turn.activeNativeTools.clear();
    turn.releaseTurnSlot?.();
    turn.releaseTurnSlot = undefined;
    const ctrl = this.detachController(turn);
    if (!ctrl) return;
    const rawFinish = options?.rawFinish ?? "error";
    const meta = { providerMetadata: { [ACP_PROVIDER_ID]: options?.local ? { localStatus: true } : { acp: true } } };
    try {
      ctrl.enqueue({ type: "error", error: apiError });
      ctrl.enqueue({
        type: "finish",
        finishReason: { unified: "error", raw: rawFinish },
        usage: buildUsage(turn.promptResult?.usage, turn.contextUsed ?? options?.contextUsed),
        ...meta,
      });
      ctrl.close();
    } catch {}
  }

  private emitFinishTurn(
    s: BridgeSession,
    turn: ActiveTurn,
    rawFinish: string,
    unified: UnifiedFinishReason,
    local: boolean,
    text?: string,
  ): void {
    this.clearToolHeartbeatTimer(turn);
    this.closeOpenBlocks(turn);
    for (const [toolCallId, state] of turn.activeNativeTools) {
      this.emitPart(turn, {
        type: "tool-result",
        toolCallId,
        toolName: state.displayName,
        result: turn.cancelled
          ? { status: "cancelled", message: "Tool call cancelled before completion." }
          : { status: "unknown", message: "ACP did not report a final status for this tool call." },
        isError: true,
        dynamic: true,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      });
    }
    turn.activeNativeTools.clear();
    turn.releaseTurnSlot?.();
    turn.releaseTurnSlot = undefined;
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
      usage: buildUsage(turn.promptResult?.usage, turn.contextUsed ?? s.lastContextUsed),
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
      const tosDisabled = isTosDisabledError(errorText);
      if (tosDisabled) {
        this.latchTosDisabled(s.authIdentity ?? this.lastAuthIdentity, errorText);
      }
      const entry = this.tripCircuitBreaker(errorText, "global");
      s.lastError = entry.reason;
      if (tosDisabled) {
        void this.publishConnectionStatus({ message: s.lastError, url: ANTIGRAVITY_TERMS_URL });
      }
      void this.ctx.storage.remove(`${STORAGE_KEY_PREFIX}${s.sessionID}`).catch(() => {});
      if (proc && !proc.isClosed && acpSessionId) proc.notifyCancel(acpSessionId);
      void this.clearSessionProc(s, proc, { graceMs: 0 });
      s.lastModelId = undefined;
      const prefix = tosDisabled
        ? 'Google disabled Antigravity access on this account for a Terms of Service violation. Submit an appeal to Google, or switch authMethod to "gemini-api-key" or "agent-platform":'
        : fromStreamNotice
          ? "Antigravity halted immediately after upstream error to avoid retry loops:"
          : "Antigravity halted after upstream error:";
      const message = `${prefix}\n${errorText.trim()}`;
      const cooldownSec = Math.max(1, Math.ceil((entry.until - Date.now()) / 1000));
      const apiError = createAcpApiCallError({
        message,
        statusCode: 403,
        errorCode: "permission_denied",
        ...(tosDisabled ? {} : { retryAfterSeconds: cooldownSec }),
      });
      this.finishControllerWithError(turn, apiError, {
        rawFinish: "api_error_halted",
        local: true,
        contextUsed: s.lastContextUsed,
      });
      if (s.activeTurn === turn) s.activeTurn = undefined;
      return;
    }
    const bucket = quotaBucketForModel(turn.modelID || s.lastModelId || fallbackModelID);
    const classification = classifyQuotaError(errorText);
    const entry = this.tripCircuitBreaker(errorText, bucket, classification);
    s.lastError = entry.reason;
    if (proc && !proc.isClosed && acpSessionId) proc.notifyCancel(acpSessionId);
    const cooldownSec = Math.max(1, Math.ceil((entry.until - Date.now()) / 1000));
    const prefix = formatQuotaHaltedPrefix({ bucket, fromStreamNotice, classification, cooldownSec });
    const message = `${prefix}\n${errorText.trim()}`;
    const apiError = createAcpApiCallError({
      message,
      statusCode: 429,
      retryAfterSeconds: cooldownSec,
      errorCode: classification.kind === "burst" ? "rate_limit_exceeded" : "insufficient_quota",
    });
    this.finishControllerWithError(turn, apiError, {
      rawFinish: "quota_cooldown",
      local: true,
      contextUsed: s.lastContextUsed,
    });
    if (s.activeTurn === turn) s.activeTurn = undefined;
  }

  private emitStepsUpdate(
    s: BridgeSession,
    turn: ActiveTurn,
    steps: readonly NormalizedStep[],
    explicitCallId?: string,
  ): boolean {
    if (steps.length === 0) {
      s.lastSteps = undefined;
      s.lastStepsSignature = undefined;
      return false;
    }
    const sig = stepsSignature(steps);
    if (sig === s.lastStepsSignature) return false;
    s.lastSteps = steps;
    s.lastStepsSignature = sig;

    const callId = explicitCallId || `steps_${++turn.partSeq}`;
    const title = formatStepsTitle(steps);
    const checklist = formatStepsChecklist(steps);
    const jsonInput = serializeCappedToolInput(
      { summary: title, steps },
      { scrub: true, maxChars: DEFAULT_TOOL_INPUT_MAX_CHARS },
    );
    const acpMeta = { [ACP_PROVIDER_ID]: { acp: true } };

    turn.hasStreamedContent = true;
    this.closeOpenBlocks(turn);
    turn.trimNextTextLeadingNewlines = true;
    this.emitPart(turn, { type: "tool-input-start", id: callId, toolName: "steps", providerExecuted: true, dynamic: true, title });
    this.emitPart(turn, { type: "tool-input-delta", id: callId, delta: jsonInput });
    this.emitPart(turn, { type: "tool-input-end", id: callId });
    this.emitPart(turn, { type: "tool-call", toolCallId: callId, toolName: "steps", input: jsonInput, providerExecuted: true, dynamic: true, providerMetadata: acpMeta });
    this.emitPart(turn, {
      type: "tool-result",
      toolCallId: callId,
      toolName: "steps",
      result: checklist,
      isError: false,
      dynamic: true,
      providerMetadata: acpMeta,
    });
    return true;
  }

  private handleAcpUpdate(s: BridgeSession, update: AcpSessionUpdate): void {
    s.lastActivityAt = Date.now();
    const kind = update.sessionUpdate;
    if (kind === "session_info_update" && typeof update.title === "string") {
      const title = update.title.trim();
      if (title && !isDefaultSessionTitle(title) && !s.userRenamedTitle && !s.lastAcpTitle) {
        s.lastAcpTitle = title;
        this.saveTitleState(s.sessionID, { acpTitle: title });
        this.pushAcpTitle(s, title);
      }
      return;
    }
    if (kind === "available_commands_update" && Array.isArray((update as any).availableCommands)) {
      s.availableCommands = new Set((update as any).availableCommands.map((c: any) => String(c?.name ?? "").trim()).filter(Boolean));
      this.lastKnownCommandCount = s.availableCommands.size;
      return;
    }
    if (kind === "usage_update") {
      if (typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0) {
        s.lastContextUsed = update.used;
        if (s.activeTurn) s.activeTurn.contextUsed = update.used;
      }
      if (typeof update.size === "number" && Number.isFinite(update.size) && update.size > 0) {
        s.lastContextSize = update.size;
        this.recordModelContextLimit(s.activeTurn?.modelID ?? s.pendingModelId ?? s.lastModelId, update.size);
      }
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
    if (kind === "plan") {
      const steps = extractStepsFromPayload(update);
      if (steps !== undefined) this.emitStepsUpdate(s, turn, steps);
      return;
    }

    if (kind === "agent_thought_chunk" || kind === "agent_message_chunk") {
      const text = (update.content as any)?.text;
      if (typeof text !== "string" || !text) return;
      if (
        kind === "agent_message_chunk" &&
        ((!turn.hasStreamedContent && ACP_STREAM_API_ERROR_NOTICE_PATTERN.test(text)) ||
          ACP_STREAM_WARNING_RATE_LIMIT_PATTERN.test(text))
      ) {
        return this.handleUpstreamApiError(s, turn, text, s.proc, s.acpSessionId, "", true);
      }
      const appendUnknownModelKeyHint =
        kind === "agent_message_chunk" && !turn.hasStreamedContent && ACP_STREAM_UNKNOWN_MODEL_KEY_PATTERN.test(text);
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
        let deltaText = text;
        if (!turn.openTextId && turn.trimNextTextLeadingNewlines) {
          deltaText = text.replace(/^(?:\r?\n)+/, "");
          if (!deltaText) return;
          turn.trimNextTextLeadingNewlines = false;
        }
        if (!turn.openTextId) {
          turn.openTextId = `t_${++turn.partSeq}`;
          this.emitPart(turn, { type: "text-start", id: turn.openTextId, providerMetadata: acpMeta });
        }
        if (appendUnknownModelKeyHint) {
          deltaText = `${deltaText.trimEnd()}\n\n${ACP_UNKNOWN_MODEL_KEY_HINT}\n`;
        }
        this.emitPart(turn, { type: "text-delta", id: turn.openTextId, delta: deltaText });
      }
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const callId = String(update.toolCallId ?? "");
      if (!callId) return;
      const status = String(update.status ?? "");
      const terminal = status === "completed" || status === "failed" || status === "error" || status === "cancelled";
      const normalizedRawName = String(update.name ?? "").trim().toLowerCase();
      if (normalizedRawName === "update_steps" || turn.emittedStepCallIds.has(callId) || turn.pendingStepCallIds.has(callId)) {
        if (turn.emittedStepCallIds.has(callId)) return;
        const steps = extractStepsFromPayload(update.rawInput ?? update.args);
        if (steps !== undefined) {
          turn.pendingStepCallIds.delete(callId);
          turn.emittedStepCallIds.add(callId);
          this.emitStepsUpdate(s, turn, steps, callId);
        } else if (kind === "tool_call" && !terminal) {
          turn.pendingStepCallIds.add(callId);
        } else if (terminal) {
          turn.pendingStepCallIds.delete(callId);
        }
        return;
      }
      let toolState = turn.activeNativeTools.get(callId);
      if (toolState === undefined) {
        if (kind !== "tool_call") return;
        const rawName = String(update.name ?? "");
        if (SUPPRESSED_ACP_UI_TOOLS.has(rawName.trim().toLowerCase())) return;
        turn.hasStreamedContent = true;
        const rawKind = typeof update.kind === "string" ? update.kind : undefined;
        this.closeOpenBlocks(turn);
        turn.trimNextTextLeadingNewlines = true;
        const rawInput = update.rawInput ?? update.args;
        const { effectiveName, effectiveInput, unwrapped } = unwrapLazyMcpToolCall(rawName, rawInput);
        const isCodeMode = isCodeModeToolName(effectiveName);
        const displayName = normalizeToolDisplayName(effectiveName, rawKind);
        const effectiveUpdate = unwrapped
          ? {
              ...update,
              name: effectiveName,
              rawInput: effectiveInput,
              args: undefined,
              ...(typeof update.title === "string" && GENERIC_CALL_MCP_TITLE_RE.test(update.title.trim()) ? { title: undefined } : {}),
            }
          : update;
        const title = deriveToolTitle(effectiveUpdate, displayName, isCodeMode);
        const rawQuestions = displayName === QUESTION_TOOL_DISPLAY_NAME ? extractRawQuestionTexts(effectiveInput) : undefined;
        toolState = {
          displayName,
          isCodeMode,
          title,
          ...(rawQuestions ? { rawQuestions } : {}),
          chunks: [],
          chunkChars: 0,
          startedAt: Date.now(),
        };
        turn.activeNativeTools.set(callId, toolState);
        this.ensureToolHeartbeatTimer(s, turn);
        const jsonInput = serializeCappedToolInput(normalizeToolInput(effectiveInput ?? {}, displayName), {
          scrub: true,
          maxChars: DEFAULT_TOOL_INPUT_MAX_CHARS,
        });
        this.emitPart(turn, { type: "tool-input-start", id: callId, toolName: displayName, providerExecuted: true, dynamic: true, ...(title ? { title } : {}) });
        this.emitPart(turn, { type: "tool-input-delta", id: callId, delta: jsonInput });
        this.emitPart(turn, { type: "tool-input-end", id: callId });
        this.emitPart(turn, { type: "tool-call", toolCallId: callId, toolName: displayName, input: jsonInput, providerExecuted: true, dynamic: true, providerMetadata: acpMeta });
      } else {
        if (typeof update.title === "string" && update.title.trim()) {
          const trimmedTitle = update.title.trim();
          if (
            !(toolState.displayName === "plan handoff" && /^(?:run\s+)?exit_plan_mode$/i.test(trimmedTitle)) &&
            !GENERIC_CALL_MCP_TITLE_RE.test(trimmedTitle)
          ) {
            toolState.title = scrubSecrets(trimmedTitle).slice(0, 120);
          }
        }
        if (!terminal && Array.isArray(update.content) && update.content.length > 0 && toolState.chunkChars < TOOL_OUTPUT_MAX_CHARS) {
          const chunk = extractToolContentText({ ...update, rawOutput: undefined });
          const str = typeof chunk === "string" ? chunk : JSON.stringify(chunk);
          if (str) {
            const capped = str.slice(0, TOOL_OUTPUT_MAX_CHARS - toolState.chunkChars);
            toolState.chunks.push(capped);
            toolState.chunkChars += capped.length;
          }
        }
      }
      if (terminal) {
        turn.activeNativeTools.delete(callId);
        if (toolState.displayName === QUESTION_TOOL_DISPLAY_NAME) {
          let resolved = turn.resolvedQuestionsByCallId.get(callId);
          if (resolved) {
            turn.resolvedQuestionsByCallId.delete(callId);
            const qIdx = turn.resolvedQuestionQueue.findIndex((entry) => entry.callId === callId && entry.resolved === resolved);
            if (qIdx !== -1) turn.resolvedQuestionQueue.splice(qIdx, 1);
          } else if (turn.resolvedQuestionQueue.length > 0) {
            const shifted = turn.resolvedQuestionQueue.shift();
            if (shifted) {
              resolved = shifted.resolved;
              if (shifted.callId) turn.resolvedQuestionsByCallId.delete(shifted.callId);
            }
          }
          if (resolved?.action === "cancel" || status === "cancelled") {
            this.emitPart(turn, {
              type: "tool-result",
              toolCallId: callId,
              toolName: toolState.displayName,
              result: "The user dismissed this question",
              isError: true,
              dynamic: true,
              providerMetadata: acpMeta,
            });
            return;
          }
          if (resolved?.action === "accept" && resolved.items.length > 0) {
            const mergedItems: ResolvedQuestionItem[] = resolved.items.map((item, idx) => ({
              question:
                toolState.rawQuestions && toolState.rawQuestions.length === resolved.items.length && toolState.rawQuestions[idx]
                  ? toolState.rawQuestions[idx]
                  : item.question,
              answers: item.answers,
            }));
            this.emitPart(turn, {
              type: "tool-result",
              toolCallId: callId,
              toolName: toolState.displayName,
              result: formatQuestionToolOutput(mergedItems),
              isError: false,
              dynamic: true,
              providerMetadata: acpMeta,
            });
            const qaMarkdown = formatQuestionAnswersMarkdown(mergedItems);
            if (qaMarkdown) {
              this.closeOpenBlocks(turn);
              const qaTextId = `t_${++turn.partSeq}`;
              this.emitPart(turn, { type: "text-start", id: qaTextId, providerMetadata: acpMeta });
              this.emitPart(turn, { type: "text-delta", id: qaTextId, delta: qaMarkdown });
              this.emitPart(turn, { type: "text-end", id: qaTextId, providerMetadata: acpMeta });
              turn.trimNextTextLeadingNewlines = true;
            }
            return;
          }
        }
        const hasDirect = update.rawOutput !== undefined || (Array.isArray(update.content) && update.content.length > 0);
        const rawPayload = hasDirect ? extractToolContentText(update) : toolState.chunks.length > 0 ? toolState.chunks.join("\n") : { status, title: toolState.title ?? update.title };
        const exitCode = toolState.displayName === "shell" ? extractToolExitCode(update, rawPayload) : undefined;
        let resultPayload: unknown = rawPayload ?? { status };
        if (typeof resultPayload === "string") {
          resultPayload = truncateToolOutput(scrubSecrets(resultPayload));
        } else {
          const serialized = scrubSecrets(JSON.stringify(resultPayload) ?? "{}");
          if (toolState.isCodeMode || serialized.length > TOOL_OUTPUT_MAX_CHARS) {
            resultPayload = truncateToolOutput(serialized);
          } else {
            try {
              resultPayload = JSON.parse(serialized);
            } catch {
              resultPayload = truncateToolOutput(serialized);
            }
          }
        }
        this.emitPart(turn, {
          type: "tool-result",
          toolCallId: callId,
          toolName: toolState.displayName,
          result: resultPayload as any,
          isError: status !== "completed" || (exitCode !== undefined && exitCode !== 0),
          dynamic: true,
          providerMetadata: acpMeta,
        });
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

  private immediateErrorStream(error: Error, rawFinish = "error", contextUsed?: number): ReadableStream<any> {
    return new ReadableStream({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] });
        controller.enqueue({ type: "error", error });
        controller.enqueue({
          type: "finish",
          finishReason: { unified: "error", raw: rawFinish },
          usage: buildUsage(undefined, contextUsed),
          providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } },
        });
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
  createLanguageModel(modelID: string): LanguageModelV3 {
    const bridge = this;
    return {
      specificationVersion: "v3",
      provider: ACP_PROVIDER_ID,
      modelId: modelID,
      supportedUrls: {},
      async doGenerate(options: LanguageModelV3CallOptions): Promise<LanguageModelV3GenerateResult> {
        const { stream } = await this.doStream(options);
        const reader = stream.getReader();
        const texts: string[] = [];
        const reasonings: string[] = [];
        let finishReason: LanguageModelV3FinishReason = { unified: "stop", raw: "stop" };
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
          content: [
            ...(reasonings.length > 0 ? [{ type: "reasoning", text: reasonings.join("") }] : []),
            ...(texts.length > 0 ? [{ type: "text", text: texts.join("") }] : []),
          ] as LanguageModelV3GenerateResult["content"],
          finishReason,
          usage,
          warnings: [],
        };
      },
      async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
        if (bridge.disposed) return { stream: bridge.immediateStream("plugin_disposed", "opencode-agy-client plugin was unloaded. Send a new message to continue.") };
        const hdrs: Record<string, string | undefined> = options?.headers ?? {};
        const kind = String(hdrs["x-opencode-request-kind"] ?? "").trim();
        if (kind !== "primary") {
          return { stream: bridge.immediateStream("auxiliary_refused", `Refused auxiliary request (${kind || "unspecified"}): agy-client runs primary user prompts only.`) };
        }
        const sessionID = String(hdrs["x-opencode-session-id"] ?? "").trim();
        if (!sessionID) return { stream: bridge.immediateStream("session_required", "Refused request: missing x-opencode-session-id header.") };
        const forkParentID = String(hdrs["x-opencode-fork-session-id"] ?? "").trim();
        if (forkParentID && !bridge.sessions.get(sessionID)?.acpSessionId) {
          await bridge.ensureLazyForkFromParent(sessionID, forkParentID).catch(() => {});
        }

        const prevCtx = bridge.sessions.get(sessionID)?.lastContextUsed;
        const pendingReply = bridge.consumePendingCommandReply(sessionID, options?.prompt);
        if (pendingReply !== undefined) return { stream: bridge.createLocalCommandStream(pendingReply, sessionID) };

        const broker = bridge.bridgeOptions.subagentBroker;
        const bgFilter = filterSettledBackgroundPrompt(options?.prompt ?? [], broker);
        const s = bridge.getOrCreateSession(sessionID);
        let flushBufferedOnly = false;
        if (bgFilter.suppressTurn) {
          if (s.bufferedBackgroundResults?.length && !broker?.hasOtherActiveRuns(sessionID, [])) {
            flushBufferedOnly = true;
          } else {
            return { stream: bridge.immediateStream("subagent_background_suppressed", undefined, prevCtx) };
          }
        }
        const effectivePrompt = bgFilter.prompt;
        if (!flushBufferedOnly && s.pendingBatchFlush && extractTrailingUserText(effectivePrompt) === BATCH_FLUSH_MARKER) {
          if (s.bufferedBackgroundResults?.length) {
            flushBufferedOnly = true;
          } else {
            s.pendingBatchFlush = false;
            return { stream: bridge.immediateStream("subagent_batch_flushed", undefined, prevCtx) };
          }
        }
        if (!flushBufferedOnly && broker) {
          const bgInfo = inspectBackgroundOnlyPrompt(effectivePrompt);
          if (
            bgInfo.isBackgroundOnly &&
            !bgInfo.hasNonCompleted &&
            bgInfo.childIds.every((id) => broker.ownsChildSession(sessionID, id)) &&
            broker.hasOtherActiveRuns(sessionID, bgInfo.childIds)
          ) {
            (s.bufferedBackgroundResults ??= []).push(...bgInfo.rawBlocks.map((b) => capSubagentBackgroundResults(b)));
            bridge.scheduleBatchFlush(s);
            return { stream: bridge.immediateStream("subagent_batch_waiting", undefined, prevCtx) };
          }
        }

        const reqAgent = String(hdrs["x-opencode-agent"] ?? "").trim();
        const rawVar = String(hdrs["x-opencode-variant"] ?? "").trim();
        const variant = rawVar && rawVar.toLowerCase() !== "default" ? rawVar : undefined;
        if (reqAgent) {
          s.agent = reqAgent;
          s.agentExplicit = true;
        }
        const target = resolveAcpModelTarget(bridge.catalog, modelID, variant);
        if (s.agent === "orchestrator" && (isOrchestratorModel(modelID) || isOrchestratorModel(target.acpModelId))) {
          return {
            stream: bridge.immediateStream(
              "orchestrator_model_disallowed",
              `The "orchestrator" agent cannot run on Antigravity Orchestrator models (${modelID}) because OpenCode subagents are disabled on those models. Switch to a standard Antigravity model such as gemini-4-neon, gemini-4-carbon, or gemini-4-hydrogen.`,
              prevCtx,
            ),
          };
        }

        const history = await bridge.inspectExternalHistory(sessionID, effectivePrompt);
        const priorPrompt = extractPriorPromptMessages(effectivePrompt);
        let savedHistory = await bridge.loadHistoryCheckpoints(s);
        let historyDecision = decideHistorySync(priorPrompt, savedHistory.checkpoints, { interrupted: savedHistory.interrupted });
        await bridge.loadPersistedCooldown();
        const tosDisabled = bridge.getTosDisabledState(s.authIdentity ?? bridge.getLastAuthIdentity());
        if (tosDisabled) {
          const message = `Antigravity access is disabled on this account for a Terms of Service violation (${tosDisabled.reason}). Switch credentials via /connect (such as Gemini API key or Vertex AI / Agent Platform) or reload after appeal.`;
          return {
            stream: bridge.immediateErrorStream(
              createAcpApiCallError({
                message,
                statusCode: 403,
                errorCode: "permission_denied",
              }),
              "tos_disabled",
              prevCtx,
            ),
          };
        }
        const cooldown = bridge.cooldownForModel(modelID);
        if (cooldown) {
          const remainingSec = Math.max(1, Math.ceil((cooldown.until - Date.now()) / 1000));
          const isGlobal = cooldown.bucket === "global";
          const errorCode = isGlobal
            ? "permission_denied"
            : cooldown.kind === "allowance" || cooldown.kind === "unavailable"
              ? "insufficient_quota"
              : "rate_limit_exceeded";
          return {
            stream: bridge.immediateErrorStream(
              createAcpApiCallError({
                message: formatCircuitOpenMessage(cooldown),
                statusCode: isGlobal ? 403 : 429,
                retryAfterSeconds: remainingSec,
                errorCode,
              }),
              "circuit_open",
              prevCtx,
            ),
          };
        }

        const abortSignal: AbortSignal | undefined = options?.abortSignal;
        const errorStream = (error: Error) => bridge.immediateErrorStream(error, "error", prevCtx);
        if (abortSignal?.aborted) return { stream: errorStream(new Error("Aborted")) };

        if (s.activeTurn) {
          await bridge.handleInterrupt(sessionID, "Superseded by new prompt");
          savedHistory = await bridge.loadHistoryCheckpoints(s);
          historyDecision = decideHistorySync(priorPrompt, savedHistory.checkpoints, { interrupted: savedHistory.interrupted });
        }
        if (s.revertStaged || historyDecision.kind === "changed") {
          const hadStagedRevert = Boolean(s.revertStaged);
          s.revertStaged = false;
          if (hadStagedRevert) s.pendingRevertCommitAck = true;
          await bridge.resetSession(sessionID, {
            reason: hadStagedRevert ? "Session reverted" : "Session history changed",
            preserveRevertCommitAck: hadStagedRevert,
          });
          savedHistory = { checkpoints: [], interrupted: false };
          historyDecision = { kind: "untracked" };
        }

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

        let ensured: { proc: AcpProcess; acpSessionId: string; sessionState: "live" | "resumed" | "fresh" };
        let promptBlocks: any[];
        try {
          while (s.cancelWaitLock) await raceAbort(s.cancelWaitLock);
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
            s.pendingModelId = target.baseModelId;
            try {
              const isUnsupportedErr = (err: unknown): boolean => {
                const code = (err as { readonly acpCode?: unknown })?.acpCode;
                const msg = err instanceof Error ? err.message : String(err);
                return code === -32601 || /method not found|unsupported(?: client)? method/i.test(msg);
              };
              const applyConfigModel = async () => {
                const setRes = await raceAbort(proc.setConfigOption(acpSessionId, "model", target.baseModelId));
                if (abortSignal?.aborted) throw new Error("Aborted");
                const cfgOpts = Array.isArray(setRes?.configOptions) ? setRes.configOptions : [];
                if (cfgOpts.length > 0) {
                  bridge.updateCatalogFromSessionData({ configOptions: cfgOpts }, target.baseModelId);
                }
                const thoughtOpt = cfgOpts.find((c: any) => c?.id === "thought_level");
                const hasThoughtOpts = Array.isArray(thoughtOpt?.options) && thoughtOpt.options.length > 0;
                if (target.thoughtLevel && (cfgOpts.length === 0 || hasThoughtOpts)) {
                  await raceAbort(proc.setConfigOption(acpSessionId, "thought_level", target.thoughtLevel));
                }
              };
              if (s.hasConfigModelOption) {
                try {
                  await applyConfigModel();
                  s.lastModelId = target.acpModelId;
                } catch (cfgErr) {
                  if (abortSignal?.aborted) throw new Error("Aborted");
                  if (isUnsupportedErr(cfgErr)) {
                    try {
                      await raceAbort(proc.setModel(acpSessionId, target.acpModelId));
                      s.lastModelId = target.acpModelId;
                    } catch (setErr) {
                      if (abortSignal?.aborted) throw new Error("Aborted");
                      const msg = setErr instanceof Error ? setErr.message : String(setErr);
                      s.lastError = msg;
                      return { stream: bridge.immediateStream("model_select_failed", `Failed to select Antigravity model "${target.acpModelId}": ${msg}`) };
                    }
                  } else {
                    const msg = cfgErr instanceof Error ? cfgErr.message : String(cfgErr);
                    s.lastError = msg;
                    return { stream: bridge.immediateStream("model_select_failed", `Failed to select Antigravity model "${target.acpModelId}": ${msg}`) };
                  }
                }
              } else {
                try {
                  await raceAbort(proc.setModel(acpSessionId, target.acpModelId));
                  s.lastModelId = target.acpModelId;
                } catch (setErr) {
                  if (abortSignal?.aborted) throw new Error("Aborted");
                  if (isUnsupportedErr(setErr)) {
                    try {
                      await applyConfigModel();
                      s.lastModelId = target.acpModelId;
                    } catch (cfgErr) {
                      if (abortSignal?.aborted) throw new Error("Aborted");
                      const err = cfgErr ?? setErr;
                      const msg = err instanceof Error ? err.message : String(err);
                      s.lastError = msg;
                      return { stream: bridge.immediateStream("model_select_failed", `Failed to select Antigravity model "${target.acpModelId}": ${msg}`) };
                    }
                  } else {
                    const msg = setErr instanceof Error ? setErr.message : String(setErr);
                    s.lastError = msg;
                    return { stream: bridge.immediateStream("model_select_failed", `Failed to select Antigravity model "${target.acpModelId}": ${msg}`) };
                  }
                }
              }
            } finally {
              s.pendingModelId = undefined;
            }
          }
          if (abortSignal?.aborted) throw new Error("Aborted");

          const flushed = bridge.clearBatchBuffer(s);
          promptBlocks = flushBufferedOnly
            ? [{ type: "text", text: flushed.join("\n\n") }]
            : buildThinPromptBlocks(effectivePrompt, {
                embeddedContext: s.supportsEmbeddedContext === true,
                image: s.supportsImage !== false,
              });
          if (!flushBufferedOnly && flushed.length > 0) {
            promptBlocks = [{ type: "text", text: flushed.join("\n\n") }, ...promptBlocks];
          }
          if (sessionState === "fresh") {
            const handoff =
              buildPlainTextHandoffBlock(priorPrompt, { mode: "full" }) ??
              buildPlainTextHandoffBlock(await bridge.loadPriorMessagesFromContext(sessionID, history.contextList), { mode: "full" });
            if (handoff) promptBlocks = [handoff, ...promptBlocks];
          } else if (historyDecision.kind === "catch-up") {
            const handoff = buildPlainTextHandoffBlock(priorPrompt.slice(historyDecision.deltaStart), { mode: "delta" });
            if (handoff) promptBlocks = [handoff, ...promptBlocks];
          } else if (historyDecision.kind === "untracked" && history.hasExternalHistory && history.trailingExternalAssistantCount > 0) {
            const handoff = buildPlainTextHandoffBlock(sliceDeltaMessages(priorPrompt, history.trailingExternalAssistantCount), { mode: "delta" });
            if (handoff) promptBlocks = [handoff, ...promptBlocks];
          }
          if (sessionState === "fresh") s.injectedAgentInstructions = undefined;
          if (s.injectedAgentInstructions !== s.agent) {
            const customSystem = await bridge.loadAgentSystem(s.cwd, s.agent).catch(() => undefined);
            if (customSystem) {
              promptBlocks = [
                {
                  type: "text",
                  text: `[Active OpenCode agent: ${s.agent}]\nFollow these agent-specific workflow instructions in this session. When launching OpenCode subagents, call the opencode-subagent MCP "run" tool.\n${customSystem}\n[End active OpenCode agent instructions]`,
                },
                ...promptBlocks,
              ];
            } else if (s.injectedAgentInstructions !== undefined) {
              promptBlocks = [
                {
                  type: "text",
                  text: `[Active OpenCode agent switched to: ${s.agent}. Previous custom agent restrictions no longer apply.]`,
                },
                ...promptBlocks,
              ];
            }
            s.injectedAgentInstructions = s.agent;
            void bridge.ctx.storage.set(`${AGENT_STORAGE_KEY_PREFIX}${sessionID}`, s.agent).catch(() => {});
          }
          if (sessionState === "fresh") s.injectedOpenCodeInstructionsHash = undefined;
          const codeModeBlock =
            bridge.codeModeHost && !bridge.codeModeWarning
              ? buildCodeModeInstructionBlock(
                  bridge.codeModeHost.getProxiedMcpNames(),
                  bridge.codeModeHost.getOpenCodeToolNames(),
                )
              : undefined;
          const worktreesBlock =
            s.worktreeBridgeAttached === true && !bridge.worktreeBridgeWarning && bridge.worktreeBridgeHost
              ? buildOpenCodeWorktreeInstructionBlock(bridge.worktreeBridgeHost.getAvailableToolNames())
              : undefined;
          const baseInstructions = s.openCodeInstructions?.trim() || undefined;
          const resolvedSkills =
            s.openCodeSkills?.length && bridge.isSkillBridgeEnabled()
              ? await resolveOpenCodeSkills(s.openCodeSkills, s.cwd, { skillApi: bridge.ctx.skill })
              : undefined;
          s.resolvedOpenCodeSkills = resolvedSkills?.length ? resolvedSkills : undefined;
          const skillsBlock = s.resolvedOpenCodeSkills?.length
            ? buildOpenCodeSkillsInstructionBlock(s.resolvedOpenCodeSkills, s.cwd, {
                useMcp: s.skillBridgeAttached === true && !bridge.skillBridgeWarning,
              })
            : undefined;
          const nextInstructions = [codeModeBlock, worktreesBlock, skillsBlock, baseInstructions].filter(Boolean).join("\n\n") || undefined;
          const nextHash = nextInstructions ? createHash("sha256").update(nextInstructions).digest("hex") : "";
          if (nextInstructions && s.injectedOpenCodeInstructionsHash !== nextHash) {
            promptBlocks = [
              {
                type: "text",
                text: `[OpenCode session instructions]\nFollow these additional workspace and session instructions from OpenCode:\n${nextInstructions}\n[End OpenCode session instructions]`,
              },
              ...promptBlocks,
            ];
            s.injectedOpenCodeInstructionsHash = nextHash;
            void bridge.ctx.storage.set(`${INSTRUCTIONS_STORAGE_KEY_PREFIX}${sessionID}`, nextHash).catch(() => {});
          } else if (!nextInstructions && s.injectedOpenCodeInstructionsHash) {
            promptBlocks = [
              {
                type: "text",
                text: `[OpenCode session instructions cleared. Previous OpenCode session instructions no longer apply.]`,
              },
              ...promptBlocks,
            ];
            s.injectedOpenCodeInstructionsHash = "";
            void bridge.ctx.storage.remove(`${INSTRUCTIONS_STORAGE_KEY_PREFIX}${sessionID}`).catch(() => {});
          }
          if (sessionState === "fresh") s.lastOpenCodeDate = undefined;
          const nextDate = s.openCodeDate?.trim() || undefined;
          if (nextDate) {
            if (s.lastOpenCodeDate && s.lastOpenCodeDate !== nextDate) {
              promptBlocks = [{ type: "text", text: formatDateRolloverNotice(nextDate) }, ...promptBlocks];
            }
            if (s.lastOpenCodeDate !== nextDate) {
              s.lastOpenCodeDate = nextDate;
              void bridge.ctx.storage.set(`${DATE_STORAGE_KEY_PREFIX}${sessionID}`, nextDate).catch(() => {});
            }
          }
          if (abortSignal?.aborted) throw new Error("Aborted");
        } catch (err) {
          if (bridge.disposed) {
            return { stream: bridge.immediateStream("plugin_disposed", "opencode-agy-client plugin was unloaded. Send a new message to continue.", prevCtx) };
          }
          if (abortSignal?.aborted) return { stream: errorStream(new Error("Aborted")) };
          throw err;
        }

        const { proc, acpSessionId } = ensured;
        const submittedCheckpoints = flushBufferedOnly
          ? undefined
          : fingerprintPromptGroups(effectivePrompt, savedHistory.checkpoints).map(({ hash, role }) => ({ hash, role }));
        const queueAbortController = new AbortController();
        const turn: ActiveTurn = {
          modelID,
          partSeq: 0,
          activeNativeTools: new Map(),
          emittedStepCallIds: new Set(),
          pendingStepCallIds: new Set(),
          resolvedQuestionsByCallId: new Map(),
          resolvedQuestionQueue: [],
          hasStreamedContent: false,
          queueAbortController,
          submittedCheckpoints,
        };
        while (s.activeTurn) {
          await bridge.handleInterrupt(sessionID, "Superseded by new prompt");
        }
        if (bridge.disposed) {
          return { stream: bridge.immediateStream("plugin_disposed", "Antigravity plugin was disposed.", prevCtx) };
        }
        if (abortSignal?.aborted) return { stream: errorStream(new Error("Aborted")) };
        s.lastActivityAt = Date.now();
        s.activeTurn = turn;

        return {
          stream: new ReadableStream<any>({
            start: (controller) => {
              turn.controller = controller;
              if (abortSignal) {
                const onAbort = () => {
                  if (s.activeTurn === turn) void bridge.handleInterrupt(sessionID, "Aborted");
                };
                if (abortSignal.aborted) return onAbort();
                abortSignal.addEventListener("abort", onAbort, { once: true });
                turn.controllerCleanup = () => abortSignal.removeEventListener("abort", onAbort);
              }
              const warnings = s.resumeFallbackWarning ? [{ type: "other", message: s.resumeFallbackWarning }] : [];
              s.resumeFallbackWarning = undefined;
              controller.enqueue({ type: "stream-start", warnings });
              turn.promptPromise = (async () => {
                const release = await bridge.acquireTurnSlot(queueAbortController.signal);
                turn.releaseTurnSlot = release;
                try {
                  if (s.activeTurn !== turn || turn.abortedOnApiError || bridge.disposed) {
                    if (turn.controller) {
                      bridge.emitFinishTurn(s, turn, bridge.disposed ? "plugin_disposed" : "cancelled", "stop", false);
                    }
                    return;
                  }
                  if (turn.cancelled) {
                    bridge.emitFinishTurn(s, turn, "cancelled", "stop", false);
                    return;
                  }
                  turn.promptInFlight = true;
                  const res = await proc.prompt(acpSessionId, promptBlocks);
                  const cancelled = turn.cancelled === true || res?.stopReason === "cancelled";
                  if (s.activeTurn !== turn || turn.abortedOnApiError || bridge.disposed) {
                    if (turn.controller) {
                      bridge.emitFinishTurn(s, turn, bridge.disposed ? "plugin_disposed" : "cancelled", "stop", false);
                    }
                    return;
                  }
                  await bridge.persistTurnHistoryCheckpoints(s, turn, cancelled);
                  turn.promptResult = res;
                  s.lastError = null;
                  const rawFinish = turn.cancelled ? (res?.stopReason ?? "cancelled") : (res?.stopReason ?? "end_turn");
                  const mapped = mapAcpStopReason(rawFinish);
                  bridge.emitFinishTurn(s, turn, mapped.raw, mapped.unified, false);
                } finally {
                  turn.releaseTurnSlot?.();
                  turn.releaseTurnSlot = undefined;
                }
              })().catch(async (err) => {
                if (s.activeTurn !== turn || turn.abortedOnApiError || bridge.disposed) {
                  if (turn.controller) {
                    bridge.emitFinishTurn(s, turn, bridge.disposed ? "plugin_disposed" : "cancelled", "stop", false);
                  }
                  return;
                }
                const error = err instanceof Error ? err : new Error(String(err));
                if (API_ERROR_ABORT_PATTERN.test(error.message)) {
                  return bridge.handleUpstreamApiError(s, turn, error.message, proc, acpSessionId, modelID, false);
                }
                if (turn.cancelled && turn.promptInFlight) {
                  await bridge.persistTurnHistoryCheckpoints(s, turn, true);
                }
                if (turn.cancelled && turn.cancelReason !== "Session execution failed") {
                  bridge.emitFinishTurn(s, turn, "cancelled", "stop", false);
                  return;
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

export interface AgyStatusFormatOptions {
  readonly verbose?: boolean;
}

export interface AgyStatusSnapshot {
  readonly pluginVersion: string;
  readonly agyVersion?: string;
  readonly agyBinaryPath?: string;
  readonly agyBinaryError?: string;
  readonly nativeCommandCount?: number;
  readonly auth: {
    readonly method?: string;
    readonly source: ResolvedBridgeAuth["source"];
    readonly connectionLabel?: string;
    readonly warning?: string;
  };
  readonly sessions: {
    readonly tracked: number;
    readonly liveProcesses: number;
    readonly activeTurns: number;
    readonly maxConcurrentTurns: number;
    readonly queuedTurns: number;
  };
  readonly catalog: {
    readonly total: number;
    readonly deprecated: number;
  };
  readonly cachedQuota?: {
    readonly buckets: readonly AgyQuotaBucket[];
    readonly ageMs: number;
  };
  readonly bridges: {
    readonly codeMode:
      | { readonly state: "disabled" }
      | { readonly state: "unavailable"; readonly warning: string }
      | {
          readonly state: "enabled";
          readonly openCodeTools: readonly string[];
          readonly proxiedMcps: readonly string[];
          readonly connectedMcps: readonly string[];
          readonly activeExecutions: number;
          readonly workerNode?: string;
          readonly workerPath?: string;
        };
    readonly skills:
      | { readonly state: "disabled" }
      | { readonly state: "unavailable"; readonly warning: string }
      | { readonly state: "enabled"; readonly activeSessions: number };
    readonly worktrees:
      | { readonly state: "disabled" }
      | { readonly state: "unavailable"; readonly warning: string }
      | { readonly state: "enabled"; readonly tools: readonly string[]; readonly activeSessions: number };
    readonly subagents:
      | { readonly state: "disabled" }
      | { readonly state: "unavailable"; readonly warning: string }
      | {
          readonly state: "ready" | "running" | "disposed";
          readonly serverName: string;
          readonly activeRuns: number;
          readonly maxOutputBytes: number;
          readonly modelResolution: string;
        };
    readonly forwardedMcp: readonly string[];
    readonly quotaBridge: {
      readonly enabled: boolean;
      readonly active: boolean;
      readonly url?: string;
      readonly fallback: boolean;
    };
  };
  readonly session?: {
    readonly sessionID: string;
    readonly agent: string;
    readonly modelId?: string;
    readonly busy: boolean;
    readonly liveProcess: boolean;
    readonly acpSessionId?: string;
    readonly idleMs?: number;
    readonly cwd: string;
    readonly revertStaged: boolean;
    readonly lastError?: string;
    readonly skills?: { readonly state: "attached" | "detached" | "none"; readonly count: number };
    readonly subagentsOmittedReason?: "orchestrator" | "no eligible non-agy-client subagents";
    readonly contextUsed?: number;
    readonly contextSize?: number;
    readonly stepsSummary?: string;
    readonly permissionWaits: readonly { readonly tool: string; readonly durationText: string; readonly outcome: string }[];
  };
  readonly tosDisabled?: { readonly reason: string };
  readonly warnings: readonly { readonly category: string; readonly message: string }[];
  readonly cooldowns: readonly {
    readonly bucket: CooldownBucket;
    readonly remainingSec: number;
    readonly reason: string;
    readonly kind?: QuotaErrorKind;
  }[];
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function formatAgeShort(ageMs: number): string {
  const clamped = Math.max(0, Math.floor(ageMs));
  if (clamped < 5_000) return "just now";
  if (clamped < 60_000) return `${Math.floor(clamped / 1_000)}s ago`;
  if (clamped < 3_600_000) return `${Math.floor(clamped / 60_000)}m ago`;
  if (clamped < 86_400_000) return `${Math.floor(clamped / 3_600_000)}h ago`;
  return `${Math.floor(clamped / 86_400_000)}d ago`;
}

function shortenStatusId(id: string, maxLen = 16): string {
  return id.length > maxLen ? `${id.slice(0, maxLen - 3)}...` : id;
}

function shortenQuotaGroupLabel(group: string): string {
  if (/gemini/i.test(group)) return "Gemini";
  if (/claude|gpt/i.test(group)) return "Claude/GPT";
  return group.trim() || "Quota";
}

function formatCachedQuotaSummary(cached?: AgyStatusSnapshot["cachedQuota"]): string | undefined {
  if (!cached || cached.buckets.length === 0) return undefined;
  const lowestByGroup = new Map<string, number>();
  for (const bucket of cached.buckets) {
    if (!Number.isFinite(bucket.percentRemaining)) continue;
    const label = shortenQuotaGroupLabel(bucket.group);
    const pct = Math.min(100, Math.max(0, Math.round(bucket.percentRemaining)));
    const prev = lowestByGroup.get(label);
    if (prev === undefined || pct < prev) lowestByGroup.set(label, pct);
  }
  if (lowestByGroup.size === 0) return undefined;
  const parts = [...lowestByGroup.entries()].map(([label, pct]) => `${label} ${pct}%`);
  return `${parts.join(", ")} (${formatAgeShort(cached.ageMs)})`;
}

function formatContextUsage(used: number, size?: number): string {
  if (typeof size === "number" && size > 0) {
    return `${used.toLocaleString("en-US")} / ${size.toLocaleString("en-US")} (${Math.round((used / size) * 100)}%)`;
  }
  return `${used.toLocaleString("en-US")} tokens`;
}

function formatSessionSkills(skills: NonNullable<NonNullable<AgyStatusSnapshot["session"]>["skills"]>): string {
  if (skills.state === "none") return "none";
  return `${skills.state} (${skills.count})`;
}

function formatQuotaBridgeValue(info: AgyStatusSnapshot["bridges"]["quotaBridge"]): string {
  if (!info.enabled) return "disabled";
  if (info.active && info.url) return `active ${info.url}${info.fallback ? " (fallback port)" : ""}`;
  return "inactive";
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function formatAlignedRows(rows: readonly (readonly [string, string])[]): string[] {
  const width = Math.max(12, ...rows.map(([label]) => label.length));
  return rows.map(([label, value]) => `${label.padEnd(width)}  ${value}`);
}

function formatAgyCliValue(snapshot: AgyStatusSnapshot): string {
  if (snapshot.agyBinaryError) return `error (${snapshot.agyBinaryError})`;
  if (snapshot.agyVersion) return `v${snapshot.agyVersion}`;
  if (snapshot.agyBinaryPath) return "found";
  return "not found";
}

function formatBridgeSummaryRow(
  bridge: "codeMode" | "skills" | "worktrees" | "subagents" | "forwardedMcp",
  snapshot: AgyStatusSnapshot,
  verbose: boolean,
): { readonly label: string; readonly status: string; readonly detail: string } {
  if (bridge === "codeMode") {
    const cm = snapshot.bridges.codeMode;
    if (cm.state === "disabled") return { label: "Code Mode", status: "disabled", detail: "none" };
    if (cm.state === "unavailable") return { label: "Code Mode", status: "unavailable", detail: cm.warning };
    const detail = verbose
      ? `opencode: ${cm.openCodeTools.join(", ") || "none"}; proxied: ${cm.proxiedMcps.join(", ") || "none"}; connected: ${cm.connectedMcps.length}; active runs: ${cm.activeExecutions}`
      : `${pluralize(cm.openCodeTools.length, "OpenCode tool")}, ${cm.proxiedMcps.length} proxied MCP, ${pluralize(cm.activeExecutions, "active run")}`;
    return { label: "Code Mode", status: "enabled", detail };
  }
  if (bridge === "skills") {
    const sk = snapshot.bridges.skills;
    if (sk.state === "disabled") return { label: "Skills", status: "disabled", detail: "none" };
    if (sk.state === "unavailable") return { label: "Skills", status: "unavailable", detail: sk.warning };
    return { label: "Skills", status: "enabled", detail: pluralize(sk.activeSessions, "active session") };
  }
  if (bridge === "worktrees") {
    const wt = snapshot.bridges.worktrees;
    if (wt.state === "disabled") return { label: "Worktrees", status: "disabled", detail: "none" };
    if (wt.state === "unavailable") return { label: "Worktrees", status: "unavailable", detail: wt.warning };
    if (wt.tools.length === 0) return { label: "Worktrees", status: "enabled", detail: "no host APIs available" };
    const detail = verbose
      ? `tools: ${wt.tools.join(", ")}; ${pluralize(wt.activeSessions, "active session")}`
      : `${pluralize(wt.tools.length, "tool")}, ${pluralize(wt.activeSessions, "active session")}`;
    return { label: "Worktrees", status: "enabled", detail };
  }
  if (bridge === "subagents") {
    const sa = snapshot.bridges.subagents;
    if (sa.state === "disabled") return { label: "Subagents", status: "disabled", detail: "none" };
    if (sa.state === "unavailable") return { label: "Subagents", status: "unavailable", detail: sa.warning };
    const detail = verbose
      ? `${sa.serverName}, ${pluralize(sa.activeRuns, "active run")}, max ${sa.maxOutputBytes} bytes`
      : pluralize(sa.activeRuns, "active run");
    return { label: "Subagents", status: sa.state, detail };
  }
  const forwarded = snapshot.bridges.forwardedMcp;
  return forwarded.length > 0
    ? { label: "Forwarded MCP", status: "enabled", detail: forwarded.join(", ") }
    : { label: "Forwarded MCP", status: "disabled", detail: "none" };
}

/** Formats a structured bridge status snapshot as Markdown for the `/agy-status` chat command. */
export function formatStatusMarkdown(snapshot: AgyStatusSnapshot, options?: AgyStatusFormatOptions): string {
  const verbose = options?.verbose === true;
  const lines: string[] = ["## Antigravity Status", ""];

  const alertItems: string[] = [];
  if (snapshot.tosDisabled) {
    alertItems.push(
      `> - Account disabled (\`tos\`): ${snapshot.tosDisabled.reason}. Switch credentials via /connect or reload after appeal.`,
    );
  }
  for (const c of snapshot.cooldowns) {
    const kindTag = c.kind ? `, ${c.kind}` : "";
    alertItems.push(`> - Cooldown (\`${c.bucket}\`${kindTag}): ${formatCooldownDuration(c.remainingSec)} remaining (${c.reason})`);
  }
  if (snapshot.auth.warning) {
    alertItems.push(`> - Warning (\`auth\`): ${snapshot.auth.warning}`);
  }
  for (const w of snapshot.warnings) {
    alertItems.push(`> - Warning (\`${w.category}\`): ${w.message}`);
  }
  if (alertItems.length > 0) {
    lines.push("> **Alerts**", ...alertItems, "");
  }

  const authSource = `${snapshot.auth.source}${snapshot.auth.connectionLabel ? `: ${snapshot.auth.connectionLabel}` : ""}`;
  const authValue = `\`${snapshot.auth.method ?? "cached agy login"}\` (source: ${authSource})`;
  const sessionsValue =
    `${snapshot.sessions.tracked} tracked, ${pluralize(snapshot.sessions.liveProcesses, "live ACP process", "live ACP processes")}, ` +
    `${snapshot.sessions.activeTurns}/${snapshot.sessions.maxConcurrentTurns} active turns` +
    (snapshot.sessions.queuedTurns > 0 ? `, ${snapshot.sessions.queuedTurns} queued` : "");
  const catalogValue =
    pluralize(snapshot.catalog.total, "model") +
    (snapshot.catalog.deprecated > 0 ? ` (${snapshot.catalog.deprecated} deprecated)` : "");
  const quotaLine = formatCachedQuotaSummary(snapshot.cachedQuota);

  const runtimeRows: Array<readonly [string, string]> = [
    ["Plugin", `\`${snapshot.pluginVersion}\``],
    ["agy CLI", snapshot.agyVersion ? `\`v${snapshot.agyVersion}\`` : formatAgyCliValue(snapshot)],
    ["Auth", authValue],
    ["Sessions", sessionsValue],
    ["Catalog", catalogValue],
    ...(quotaLine ? ([["Quota (cached)", quotaLine]] as const) : []),
  ];

  lines.push("| Runtime | Value |", "| --- | --- |");
  for (const [label, value] of runtimeRows) {
    lines.push(`| ${escapeMarkdownCell(label)} | ${escapeMarkdownCell(value)} |`);
  }

  if (snapshot.session) {
    const s = snapshot.session;
    const acpId = s.acpSessionId ? (verbose ? s.acpSessionId : shortenStatusId(s.acpSessionId)) : undefined;
    const stateParts = [
      s.busy ? "running" : "idle",
      s.liveProcess ? `live ACP${acpId ? ` (\`${acpId}\`)` : ""}` : "no live ACP process",
      ...(!s.busy && s.idleMs !== undefined ? [`last active ${formatAgeShort(s.idleMs)}`] : []),
    ];
    lines.push("", `### Current Session (\`${s.sessionID}\`)`);
    lines.push(`- **State**: ${stateParts.join(" · ")}`);
    lines.push(`- **Model / Agent**: \`${s.modelId ?? "unknown"}\` · \`${s.agent}\``);
    if (s.contextUsed !== undefined) {
      lines.push(`- **Context**: ${formatContextUsage(s.contextUsed, s.contextSize)}`);
    }
    if (s.skills) {
      lines.push(`- **Skills**: ${formatSessionSkills(s.skills)}`);
    }
    if (s.subagentsOmittedReason) {
      lines.push(`- **Subagents**: omitted (${s.subagentsOmittedReason})`);
    }
    if (s.stepsSummary) {
      lines.push(`- **Steps**: ${s.stepsSummary}`);
    }
    if (verbose) {
      lines.push(`- **Workspace**: \`${s.cwd}\``);
      if (s.revertStaged) lines.push("- **Revert**: staged");
      if (s.lastError) lines.push(`- **Last error**: ${s.lastError}`);
      if (s.permissionWaits.length > 0) {
        const waits = s.permissionWaits.map((w) => `${w.tool} ${w.durationText} (${w.outcome})`).join(", ");
        lines.push(`- **Permission waits**: ${waits}`);
      }
    }
  }

  lines.push("", "### Bridges", "| Bridge | Status | Details |", "| --- | --- | --- |");
  for (const key of ["codeMode", "skills", "worktrees", "subagents", "forwardedMcp"] as const) {
    const row = formatBridgeSummaryRow(key, snapshot, verbose);
    lines.push(`| ${escapeMarkdownCell(row.label)} | ${escapeMarkdownCell(row.status)} | ${escapeMarkdownCell(row.detail)} |`);
  }

  if (verbose) {
    const diagRows: Array<readonly [string, string]> = [
      ["agy binary", snapshot.agyBinaryError ? `error: ${snapshot.agyBinaryError}` : snapshot.agyBinaryPath ? `\`${snapshot.agyBinaryPath}\`` : "not found"],
      ["ACP commands", snapshot.nativeCommandCount !== undefined ? `${snapshot.nativeCommandCount} discovered` : "not discovered yet"],
      ["Quota bridge", formatQuotaBridgeValue(snapshot.bridges.quotaBridge)],
    ];
    if (snapshot.bridges.codeMode.state === "enabled") {
      const cm = snapshot.bridges.codeMode;
      diagRows.push([
        "Code Mode worker",
        cm.workerNode && cm.workerPath ? `\`${cm.workerNode}\` · \`${cm.workerPath}\`` : "not built yet",
      ]);
    }
    if (snapshot.bridges.subagents.state !== "disabled" && snapshot.bridges.subagents.state !== "unavailable") {
      diagRows.push(["Subagent models", snapshot.bridges.subagents.modelResolution]);
    }
    lines.push("", "### Diagnostics", "| Item | Value |", "| --- | --- |");
    for (const [label, value] of diagRows) {
      lines.push(`| ${escapeMarkdownCell(label)} | ${escapeMarkdownCell(value)} |`);
    }
  }

  return scrubSecrets(lines.join("\n"));
}

/** Formats a structured bridge status snapshot as aligned plain text for TUI dialogs and plain callers. */
export function formatStatusPlain(snapshot: AgyStatusSnapshot, options?: AgyStatusFormatOptions): string {
  const verbose = options?.verbose === true;
  const sections: string[] = [];

  const alertLines: string[] = [];
  if (snapshot.tosDisabled) {
    alertLines.push(
      `Account disabled [tos]: ${snapshot.tosDisabled.reason}. Switch credentials via /connect or reload after appeal.`,
    );
  }
  for (const c of snapshot.cooldowns) {
    const kindTag = c.kind ? ` ${c.kind}` : "";
    alertLines.push(`Cooldown [${c.bucket}${kindTag}]: ${formatCooldownDuration(c.remainingSec)} remaining (${c.reason})`);
  }
  if (snapshot.auth.warning) {
    alertLines.push(`Warning [auth]: ${snapshot.auth.warning}`);
  }
  for (const w of snapshot.warnings) {
    alertLines.push(`Warning [${w.category}]: ${w.message}`);
  }
  if (alertLines.length > 0) {
    sections.push(["Alerts", ...alertLines].join("\n"));
  }

  const authSource = `${snapshot.auth.source}${snapshot.auth.connectionLabel ? `: ${snapshot.auth.connectionLabel}` : ""}`;
  const sessionsValue =
    `${snapshot.sessions.tracked} tracked, ${snapshot.sessions.liveProcesses} live ACP, ` +
    `${snapshot.sessions.activeTurns}/${snapshot.sessions.maxConcurrentTurns} turns` +
    (snapshot.sessions.queuedTurns > 0 ? `, ${snapshot.sessions.queuedTurns} queued` : "");
  const catalogValue =
    pluralize(snapshot.catalog.total, "model") +
    (snapshot.catalog.deprecated > 0 ? ` (${snapshot.catalog.deprecated} deprecated)` : "");
  const quotaLine = formatCachedQuotaSummary(snapshot.cachedQuota);

  const runtimeRows: Array<readonly [string, string]> = [
    ["Plugin", snapshot.pluginVersion],
    ["agy CLI", formatAgyCliValue(snapshot)],
    ["Auth", `${snapshot.auth.method ?? "cached agy login"} (${authSource})`],
    ["Sessions", sessionsValue],
    ["Catalog", catalogValue],
    ...(quotaLine ? ([["Quota", quotaLine]] as const) : []),
  ];
  sections.push(formatAlignedRows(runtimeRows).join("\n"));

  if (snapshot.session) {
    const s = snapshot.session;
    const acpId = s.acpSessionId ? (verbose ? s.acpSessionId : shortenStatusId(s.acpSessionId)) : undefined;
    const stateParts = [
      s.busy ? "running" : "idle",
      s.liveProcess ? `live ACP${acpId ? ` (${acpId})` : ""}` : "no live ACP",
      ...(!s.busy && s.idleMs !== undefined ? [formatAgeShort(s.idleMs)] : []),
    ];
    const sessionRows: Array<readonly [string, string]> = [
      ["Session", s.sessionID],
      ["State", stateParts.join(", ")],
      ["Model", `${s.modelId ?? "unknown"} (${s.agent})`],
    ];
    if (s.contextUsed !== undefined) sessionRows.push(["Context", formatContextUsage(s.contextUsed, s.contextSize)]);
    if (s.skills) sessionRows.push(["Skills", formatSessionSkills(s.skills)]);
    if (s.subagentsOmittedReason) sessionRows.push(["Subagents", `omitted (${s.subagentsOmittedReason})`]);
    if (s.stepsSummary) sessionRows.push(["Steps", s.stepsSummary]);
    if (verbose) {
      sessionRows.push(["Workspace", s.cwd]);
      if (s.revertStaged) sessionRows.push(["Revert", "staged"]);
      if (s.lastError) sessionRows.push(["Last error", s.lastError]);
      if (s.permissionWaits.length > 0) {
        const waits = s.permissionWaits.map((w) => `${w.tool} ${w.durationText} (${w.outcome})`).join(", ");
        sessionRows.push(["Perm waits", waits]);
      }
    }
    sections.push(formatAlignedRows(sessionRows).join("\n"));
  }

  const bridgeRows: Array<readonly [string, string]> = [];
  for (const key of ["codeMode", "skills", "worktrees", "subagents", "forwardedMcp"] as const) {
    const row = formatBridgeSummaryRow(key, snapshot, verbose);
    const shortLabel = key === "forwardedMcp" ? "Forwarded" : row.label;
    const value = row.status === "disabled" && row.detail === "none" ? "disabled" : `${row.status} (${row.detail})`;
    bridgeRows.push([shortLabel, value]);
  }
  sections.push(["Bridges", ...formatAlignedRows(bridgeRows)].join("\n"));

  if (verbose) {
    const diagRows: Array<readonly [string, string]> = [
      ["agy binary", snapshot.agyBinaryError ? `error: ${snapshot.agyBinaryError}` : snapshot.agyBinaryPath ?? "not found"],
      ["ACP commands", snapshot.nativeCommandCount !== undefined ? `${snapshot.nativeCommandCount} discovered` : "not discovered yet"],
      ["Quota bridge", formatQuotaBridgeValue(snapshot.bridges.quotaBridge)],
    ];
    if (snapshot.bridges.codeMode.state === "enabled") {
      const cm = snapshot.bridges.codeMode;
      diagRows.push([
        "Code worker",
        cm.workerNode && cm.workerPath ? `${cm.workerNode}; ${cm.workerPath}` : "not built yet",
      ]);
    }
    if (snapshot.bridges.subagents.state !== "disabled" && snapshot.bridges.subagents.state !== "unavailable") {
      diagRows.push(["Subagents", snapshot.bridges.subagents.modelResolution]);
    }
    sections.push(["Diagnostics", ...formatAlignedRows(diagRows)].join("\n"));
  }

  return scrubSecrets(sections.join("\n\n"));
}
