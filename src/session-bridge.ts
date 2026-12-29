import crypto, { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3FinishReason, LanguageModelV3GenerateResult, LanguageModelV3StreamResult } from "@ai-sdk/provider";
import type { Plugin } from "@opencode/plugin";
import {
  AcpProcess, buildModelCatalog, resolveAcpModelTarget,
  type AcpDiscoveredModel, type AcpElicitationOutcome, type AcpElicitationRequestParams, type AcpPermissionOutcome,
  type AcpPermissionRequestParams, type AcpProcessOptions, type AcpPromptResult, type AcpSessionUpdate,
} from "./acp-client.js";
import { abortError, AgyNotFoundError, getLastSeenAgyQuota, hasEnvGeminiApiKey, isAbortError, isKnownAcpAuthMethod, normalizeAcpAuthMethod, resolveAgyBinaryDiagnostic, resolveAgyBinaryDiagnosticAsync, resolveAuthMethodDetailed, scrubSecrets, type AgyBinaryDiagnostic, type AgyQuotaBucket, type AgyQuotaSnapshot } from "./binary.js";
import { buildForwardedMcpServers, normalizeCodeModeOptions, prewarmCodeModeRuntime, resolveCodeModeRuntimeDiagnostic, resolveCodeModeRuntimeDiagnosticAsync, type AcpMcpServer, type CodeModeOptions, type CodeModeRuntimeDiagnostic, type McpForwardOptions } from "./code-mode-config.js";
import { CodeModeHost, type CodeModeLiveToolEvent } from "./code-mode-host.js";
import { normalizePathKey, setBoundedMapEntry } from "./mcp-http.js";
import { isPathInsideRoot, isSensitiveResource, scrubDeepValue, utf8SafePrefixEnd } from "./security.mjs";
import { WorktreeBridgeHost, buildOpenCodeWorktreeInstructionBlock, isOpenCodeWorktreeToolName } from "./worktree-bridge.js";
import {
  SkillBridgeHost, buildOpenCodeSkillsInstructionBlockAsync, isOpenCodeSkillToolName,
  normalizeSkillId, resolveOpenCodeSkills, type OpenCodeSkillEntry, type ResolvedOpenCodeSkill,
} from "./skill-bridge.js";
import type { AgyBlockState, AgyCooldownInfo } from "./rpc.js";
import type { SubagentBroker } from "./subagent-broker.js";
import {
  ACP_PROVIDER_ID, ACP_STREAM_API_ERROR_NOTICE_PATTERN, ACP_STREAM_UNKNOWN_MODEL_KEY_PATTERN,
  ACP_UNKNOWN_MODEL_KEY_HINT, API_ERROR_ABORT_PATTERN, buildHistoryCheckpointWindow, buildPlainTextHandoffBlock, buildThinPromptBlocks,
  canonicalJson, capHistoryWindowAtToolBoundary, capSubagentBackgroundResults, classifyQuotaError, defaultContextLimitForModel,
  decideHistorySync, extendPromptGroupFingerprints, extractPriorPromptMessages, extractTrailingUserMessages, fingerprintPromptGroups, formatCooldownDuration, FULL_HANDOFF_MAX_CHARS, HISTORY_CHECKPOINT_MAX_PERSISTED,
  hasNonAcpAssistantHistory, isAcpStreamApiErrorNotice, isAuthFailureText, isGlobalBreakerError, isLocalStatusMessage, isOrchestratorModel, isQuotaFailureError, isTosDisabledError, PLUGIN_VERSION, quotaBucketForModel,
  sliceDeltaMessages, type HistoryCheckpoint, type PersistedHistoryWindow, type QuotaBucket, type QuotaErrorClassification, type QuotaErrorKind,
} from "./prompt-guard.js";
import { createAcpApiCallError, mapAcpStopReason, toUpstreamApiCallError, type UnifiedFinishReason } from "./session-errors.js";
import {
  PARENT_TRAVERSAL_RE, PERMISSION_CONTINUE_PREFIX, buildPermissionContinuationPrompt, buildPermissionStopNotice,
  canonicalizePluginMcpToolName, classifyPermissionAssertError, deriveSafeShellSavePattern, isCodeModeToolName, isUnsafeWorkspacePath,
  resolvePermissionDirectory, resolveWorktreeToolKind, type RecordedPermissionDenial,
} from "./session-permissions.js";
import {
  DEFAULT_TOOL_INPUT_MAX_CHARS, GENERIC_CALL_MCP_TITLE_RE, QUESTION_TOOL_DISPLAY_NAME, SUPPRESSED_ACP_UI_TOOLS, TOOL_OUTPUT_MAX_CHARS,
  buildCodeModeInstructionBlock, deriveCodeModeSummary, deriveToolTitle, extractEditPermissionMetadata, extractStepsFromPayload, extractToolContentText, extractToolExitCode, extractToolResult,
  formatCodeModeToolOutput, formatStepsChecklist, formatStepsTitle, joinHeadTailWithCap, mapCodeModeInnerToolName, normalizeToolDisplayName, normalizeToolInput, scrubAndTruncateToolOutput, scrubUnknownValueBounded,
  serializeCappedToolInput, stepsSignature, toOpenCodeTodos, truncateToolOutput, unwrapLazyMcpToolCall, type NormalizedStep,
} from "./session-tools.js";
import {
  extractQuestionAnswersFromForm, extractRawQuestionTexts, formatQuestionAnswersMarkdown, formatQuestionToolOutput,
  isInteractionPermissionRequest, mapElicitationToOpenCodeForm, mapFormAnswerToElicitationContent, type ResolvedQuestionItem,
} from "./session-forms.js";
import { formatStatusMarkdown, formatStatusPlain, type AgyStatusFormatOptions, type AgyStatusSnapshot } from "./session-status.js";

export type BridgeContext = Pick<Plugin.Context, "location" | "session" | "permission" | "provider" | "model" | "worktree" | "integration" | "agent" | "websearch" | "skill" | "tool" | "vcs" | "reference"> & {
  readonly storage: Omit<Plugin.Context["storage"], "set"> & { set(key: string, value: unknown): Promise<void> };
};
interface ResolvedBridgeAuth {
  readonly method?: string; readonly source: "connection" | "option" | "environment" | "cached-login";
  readonly apiKey?: string; readonly identity: string; readonly connection?: any; readonly connectionLabel?: string; readonly warning?: string;
}
interface AgyProbeResult { readonly agentVersion?: string; readonly models?: unknown; readonly configOptions?: unknown; readonly tier?: string; }
interface AgyProbeInput { readonly cwd: string; readonly auth: ResolvedBridgeAuth; readonly binaryPath: string; readonly signal: AbortSignal; }
type AgyProbeOutcome = { readonly status: "ok" | "skipped" | "error"; readonly reason?: string };

interface AgyBridgeOptions {
  readonly authMethod?: string; readonly codeMode?: CodeModeOptions; readonly mcpForward?: McpForwardOptions;
  readonly getOpenCodeMcpServers?: () => ReadonlyArray<readonly [string, any]>;
  readonly isWebsearchDisabled?: () => boolean; readonly isTodoToolEnabled?: () => boolean;
  readonly subagentBroker?: SubagentBroker; readonly subagentWarning?: string;
  readonly batchFlushGraceMs?: number;
  readonly skills?: boolean; readonly worktrees?: boolean; readonly disableHandover?: boolean;
  readonly deferredShutdownCloseMs?: number;
  readonly resolveSessionProviderID?: (sessionID: string) => Promise<string | undefined>;
  readonly probeRunner?: (input: AgyProbeInput) => Promise<AgyProbeResult | undefined>;
  readonly resolveBinaryDiagnostic?: () => AgyBinaryDiagnostic | Promise<AgyBinaryDiagnostic>;
  readonly warmProcIdleMs?: number;
  readonly resolveCodeModeRuntimeDiagnostic?: () => CodeModeRuntimeDiagnostic;
  readonly onBlockStateChanged?: (state: AgyBlockState) => void;
  readonly fetchQuotaForRecovery?: (input: {
    readonly auth?: { readonly method?: string; readonly apiKey?: string; readonly identity?: string };
    readonly signal?: AbortSignal;
    readonly timeoutMs: number;
  }) => Promise<AgyQuotaSnapshot>;
  readonly quotaRecoveryCheckIntervalMs?: number;
  readonly btwTimeoutMs?: number;
  readonly reloadDisposalWaitMs?: number;
  readonly resumeRetryDelayMs?: number;
  readonly cancelSettleTimeoutMs?: number;
}
interface QuotaBridgeStatusInfo { readonly enabled: boolean; readonly active: boolean; readonly port?: number; readonly url?: string; readonly requestedPort?: number; readonly fallback?: boolean; }
interface PermissionWaitLogEntry { readonly tool: string; readonly durationMs: number; readonly outcome: "allowed" | "denied" | "cancelled"; }
interface ResolvedQuestionResult { readonly action: "accept" | "cancel"; readonly items: readonly ResolvedQuestionItem[]; }
type PromptGroupFingerprint = ReturnType<typeof fingerprintPromptGroups>[number];
interface ActiveNativeToolState {
  readonly displayName: string; readonly isCodeMode: boolean; title?: string; readonly rawQuestions?: readonly string[];
  readonly chunks: string[]; chunkChars: number; readonly tailChunks: string[]; tailHeadIndex: number; tailChars: number; droppedChunkChars: number;
  rawNonTerminalContents?: Array<readonly unknown[]>; rawNonTerminalBytes?: number;
  readonly startedAt: number; lastHeartbeatAt?: number;
}
interface ActiveTurn {
  readonly modelID: string; controller?: ReadableStreamDefaultController<any>; controllerCleanup?: () => void;
  openTextId?: string; openReasoningId?: string; partSeq: number;
  readonly activeNativeTools: Map<string, ActiveNativeToolState>;
  codeModeExecutions: Map<string, { count: number; open: Map<string, string> }>;
  readonly emittedStepCallIds: Set<string>; readonly pendingStepCallIds: Set<string>;
  readonly resolvedQuestionsByCallId: Map<string, ResolvedQuestionResult>;
  readonly resolvedQuestionQueue: Array<{ readonly callId?: string; readonly resolved: ResolvedQuestionResult }>;
  hasStreamedContent: boolean; hasVisibleOutput?: boolean; hasVisibleTextInOpenBlock?: boolean; trimNextTextLeadingNewlines?: boolean; promptPromise?: Promise<void>;
  heartbeatTimer?: ReturnType<typeof setInterval>; promptInFlight?: boolean;
  cancelled?: boolean; cancelReason?: string; abortedOnApiError?: boolean; steerPivotFired?: boolean; steerPivotPendingAfterGate?: boolean;
  submittedHistory?: PersistedHistoryWindow;
  historySaved?: boolean; skipHistorySave?: boolean; promptResult?: AcpPromptResult; contextUsed?: number;
  streamPending?: { readonly kind: "reasoning" | "text"; text: string }; streamFlushQueued?: boolean;
  lastPermissionDenial?: RecordedPermissionDenial; hasTextAfterLastPermissionDenial?: boolean; emittedToolCall?: boolean;
  deferredShutdownCloser?: boolean; pendingContextBaseline?: { readonly used: number; readonly modelId?: string } | null;
}
interface BridgeSession {
  readonly sessionID: string; cwd: string; agent: string; agentExplicit?: boolean; lastActivityAt: number;
  acpSessionId?: string; knownAcpSessionIds?: string[]; proc?: AcpProcess; authIdentity?: string; lastModelId?: string; pendingModelId?: string; lastAppliedThoughtLevel?: string;
  hasConfigModelOption?: boolean; lastBaseModelId?: string; lastServerThoughtLevel?: string; hasConfigThoughtOption?: boolean; isChildSession?: boolean; isReadOnlySubagentChild?: boolean;
  subagentAttached?: boolean; subagentDesired?: boolean; subagentOmittedForCatalog?: boolean; subagentAgent?: string;
  skillBridgeDesired?: boolean; skillBridgeAttached?: boolean; codeModeDesired?: boolean; worktreeBridgeDesired?: boolean; worktreeBridgeAttached?: boolean;
  hasPluginHostedMcp?: boolean; lastMcpSignature?: string; eagerMcpServers?: readonly string[]; injectedAgentInstructions?: string; injectedAgentInstructionsHash?: string;
  openCodeInstructions?: string; openCodeSkills?: readonly OpenCodeSkillEntry[]; openCodeSkillsSignature?: string; resolvedOpenCodeSkills?: readonly ResolvedOpenCodeSkill[]; resolvedOpenCodeSkillsGeneration?: number; resolvedOpenCodeSkillsCwd?: string;
  cachedInstructions?: { readonly text?: string; readonly hash: string; readonly baseText?: string; readonly baseHash: string; readonly baseChunkHashes: readonly string[]; readonly bridgeText?: string; readonly bridgeHash: string };
  injectedOpenCodeInstructionsHash?: string; injectedBaseInstructionsHash?: string; injectedBridgeInstructionsHash?: string; injectedBaseChunkHashes?: readonly string[]; systemPromptAppendedHash?: string; systemPromptAppendedBaseHash?: string; systemPromptAppendedBridgeHash?: string; systemPromptAppendedBaseChunkHashes?: readonly string[]; systemPromptAppendedAgent?: string; systemPromptAppendedAgentHash?: string; openCodeDate?: string; lastOpenCodeDate?: string;
  bufferedBackgroundResults?: string[]; batchFlushTimer?: ReturnType<typeof setTimeout>; pendingBatchFlush?: boolean;
  deferredRestartWaiting?: boolean; deferredRestartNoticeText?: string; deferredRestartTimer?: ReturnType<typeof setTimeout>; bypassNextRestartSubagentWait?: boolean;
  availableCommands?: ReadonlySet<string>; supportsEmbeddedContext?: boolean; supportsImage?: boolean;
  supportsAudio?: boolean; supportsSystemPromptAppend?: boolean;
  lastError: string | null; lastTitleSent?: string; lastAcpTitle?: string; pendingTitleUpdate?: string;
  lastAutoTitle?: string; userRenamedTitle?: string; resumeFallbackWarning?: string;
  revertStaged?: boolean; pendingRevertCommitAck?: boolean;
  historyCheckpoints?: readonly HistoryCheckpoint[]; historyInterrupted?: boolean; pendingHistorySave?: Promise<void>;
  historyPrefix?: { readonly count: number; readonly digest: string; readonly messages: number };
  capturedPriorGroups?: { readonly prompt: readonly any[]; readonly groups: readonly PromptGroupFingerprint[]; readonly summarized?: boolean; readonly prefixLength?: number };
  suppressedBackgroundCounts?: ReadonlyMap<string, number>;
  compactCapture?: string[]; activeTurn?: ActiveTurn;
  pendingSilentCompactionInstructionReplay?: boolean;
  preparingTurn?: { readonly abortSignal?: AbortSignal; cancelled: boolean; cleanup?: () => void };
  startLock?: Promise<void>; cancelWaitLock?: Promise<void>;
  pendingSteerInboxIds?: Set<string>; queuedPromptInboxIds?: Set<string>; ignoredInboxIds?: Set<string>;
  sessionOpLock?: Promise<void>;
  deleted?: boolean; lastContextUsed?: number; lastContextSize?: number; lastPositiveContextUsed?: number; lastPositiveContextModelId?: string; lastSteps?: readonly NormalizedStep[];
  lastStepsSignature?: string; permissionWaits?: PermissionWaitLogEntry[]; permissionAutoContinuesInUserTurn?: number;
}

interface StoredSystemPromptInstructions {
  readonly hash: string;
  readonly baseHash?: string;
  readonly bridgeHash?: string;
  readonly baseChunkHashes?: readonly string[];
}

type CooldownBucket = QuotaBucket | "global";
interface CooldownEntry {
  readonly until: number;
  readonly reason: string;
  readonly kind?: QuotaErrorKind;
  readonly retrySeconds?: number;
  readonly startedAt?: number;
  readonly lastQuotaCheckAt?: number;
}
export const COOLDOWN_MIN_MS = 60_000, COOLDOWN_MAX_MS = 24 * 60 * 60 * 1000;
export const QUOTA_RECOVERY_PROBE_INTERVAL_MS = 5 * 60_000;
const NON_GLOBAL_COOLDOWN_BUCKETS: readonly QuotaBucket[] = ["claude-gpt", "gemini", "other"];
const quotaBucketForAgyQuotaRow = (bucket: AgyQuotaBucket): QuotaBucket => quotaBucketForModel(`${bucket.group} ${bucket.window}`);
const MAX_STREAMED_CODE_MODE_INNER_CALLS = 10;
const SILENT_COMPACTION_MIN_PREV_TOKENS = 64_000;
const SILENT_COMPACTION_MIN_DROP_TOKENS = 32_000;
const SILENT_COMPACTION_MAX_RATIO = 0.7;
const MAX_PATTERN_SECRET_LEN = 128;

const MAX_DEFERRED_DIFF_CHUNKS = 32, MAX_DEFERRED_DIFF_BYTES = 256 * 1024, RESUME_PRECHECK_CONCURRENCY = 4;
const contentByteSize = (content: readonly unknown[]): number => {
  let n = 0; for (const b of content) { if (!b || typeof b !== "object") { n += 16; continue; } n += 32; for (const v of Object.values(b)) if (typeof v === "string") n += v.length; }
  return n;
};
function parseInterruptedTurnsRecord(raw: unknown, now: number) {
  const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
  const savedAt = typeof rec?.savedAt === "number" && Number.isFinite(rec.savedAt) ? rec.savedAt : undefined;
  const updatedAt = typeof rec?.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : undefined;
  const reason: "reload" | "shutdown" | undefined = rec?.reason === "shutdown" ? "shutdown" : rec?.reason === "reload" ? "reload" : undefined;
  const ttlMs = reason === "shutdown" ? SHUTDOWN_RESUME_TTL_MS : RELOAD_RESUME_TTL_MS;
  const ttlAnchor = updatedAt ?? savedAt;
  const hasSessionsArray = Array.isArray(rec?.sessions);
  const sessions = hasSessionsArray ? (rec!.sessions as unknown[]).filter((id): id is string => typeof id === "string" && Boolean(id.trim())) : [];
  const valid = hasSessionsArray && savedAt !== undefined && ttlAnchor !== undefined && now - ttlAnchor <= ttlMs;
  return { savedAt, updatedAt, reason, ttlAnchor, ttlMs, sessions, hasSessionsArray, valid };
}
function appendToolChunk(toolState: ActiveNativeToolState, str: string): void {
  const headLimit = Math.floor(TOOL_OUTPUT_MAX_CHARS / 2);
  const tailLimit = TOOL_OUTPUT_MAX_CHARS - headLimit;
  let remainder = toolState.chunkChars > 0 ? `\n${str}` : str;
  if (toolState.chunkChars < headLimit) {
    const take = Math.min(remainder.length, headLimit - toolState.chunkChars);
    toolState.chunks.push(remainder.slice(0, take));
    toolState.chunkChars += take;
    remainder = remainder.slice(take);
  }
  if (remainder.length === 0) return;
  if (remainder.length >= tailLimit) {
    toolState.droppedChunkChars += toolState.tailChars + (remainder.length - tailLimit);
    toolState.tailChunks.length = 0;
    toolState.tailHeadIndex = 0;
    toolState.tailChunks.push(remainder.slice(remainder.length - tailLimit));
    toolState.tailChars = tailLimit;
    return;
  }
  toolState.tailChunks.push(remainder);
  toolState.tailChars += remainder.length;
  while (toolState.tailChars > tailLimit && toolState.tailHeadIndex < toolState.tailChunks.length) {
    const excess = toolState.tailChars - tailLimit;
    const head = toolState.tailChunks[toolState.tailHeadIndex]!;
    if (head.length <= excess) {
      toolState.tailChunks[toolState.tailHeadIndex] = "";
      toolState.tailHeadIndex += 1;
      toolState.tailChars -= head.length;
      toolState.droppedChunkChars += head.length;
    } else {
      toolState.tailChunks[toolState.tailHeadIndex] = head.slice(excess);
      toolState.tailChars -= excess;
      toolState.droppedChunkChars += excess;
    }
  }
  if (toolState.tailHeadIndex > 64 && toolState.tailHeadIndex * 2 >= toolState.tailChunks.length) {
    toolState.tailChunks.splice(0, toolState.tailHeadIndex);
    toolState.tailHeadIndex = 0;
  }
}
function flushRawToolContent(toolState: ActiveNativeToolState, content: readonly unknown[]): void {
  const chunk = extractToolContentText({ sessionUpdate: "tool_call_update", content }, { includeRawOutput: false, parseStructured: false });
  const str = typeof chunk === "string" ? chunk : JSON.stringify(chunk);
  if (str) appendToolChunk(toolState, str);
}

const KNOWN_ACP_SESSION_IDS_MAX = 16;

const KEY_PREFIX = {
  session: "opencode-agy-client:session:", knownSessions: "opencode-agy-client:known-sessions:", title: "opencode-agy-client:title:", agent: "opencode-agy-client:agent:", agentHash: "opencode-agy-client:agent-hash:", systemPromptAgent: "opencode-agy-client:system-prompt-agent:", systemPromptAgentHash: "opencode-agy-client:system-prompt-agent-hash:",
  instructions: "opencode-agy-client:instructions:", instructionsBase: "opencode-agy-client:instructions-base:", instructionsBridge: "opencode-agy-client:instructions-bridge:", instructionsBaseChunks: "opencode-agy-client:instructions-base-chunks:", systemPromptInstructions: "opencode-agy-client:system-prompt-instructions:", date: "opencode-agy-client:date:", history: "opencode-agy-client:history:",
  contextBaseline: "opencode-agy-client:context-baseline:",
  suppressedBg: "opencode-agy-client:suppressed-bg:",
  permWait: "opencode-agy-client:permission-waits:", catalogConn: "opencode-agy-client:catalog-connection:v1:",
} as const;
const SESSION_STRING_FIELDS = [["injectedAgentInstructions", KEY_PREFIX.agent], ["injectedAgentInstructionsHash", KEY_PREFIX.agentHash], ["systemPromptAppendedAgent", KEY_PREFIX.systemPromptAgent], ["systemPromptAppendedAgentHash", KEY_PREFIX.systemPromptAgentHash], ["injectedOpenCodeInstructionsHash", KEY_PREFIX.instructions], ["injectedBaseInstructionsHash", KEY_PREFIX.instructionsBase], ["injectedBridgeInstructionsHash", KEY_PREFIX.instructionsBridge], ["lastOpenCodeDate", KEY_PREFIX.date]] as const;
const SESSION_KEY_PREFIXES: readonly string[] = [KEY_PREFIX.session, KEY_PREFIX.knownSessions, KEY_PREFIX.title, KEY_PREFIX.agent, KEY_PREFIX.agentHash, KEY_PREFIX.systemPromptAgent, KEY_PREFIX.systemPromptAgentHash, KEY_PREFIX.instructions, KEY_PREFIX.instructionsBase, KEY_PREFIX.instructionsBridge, KEY_PREFIX.instructionsBaseChunks, KEY_PREFIX.systemPromptInstructions, KEY_PREFIX.date, KEY_PREFIX.history, KEY_PREFIX.contextBaseline, KEY_PREFIX.suppressedBg, KEY_PREFIX.permWait];
const ORPHAN_SWEEP_MAX_PAGES = 20, ORPHAN_SWEEP_PAGE_SIZE = 1000, ORPHAN_SWEEP_DEFER_MS = 5_000, ORPHAN_SWEEP_CONCURRENCY = 4, AUTH_CACHE_TTL_MS = 60_000;
export const ORPHAN_SWEEP_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const ORPHAN_SWEEP_STORAGE_KEY = "opencode-agy-client:orphan-sweep:v1";
const ORPHAN_SWEEP_MARKER_VERSION = 1;
const parseOrphanSweepMarker = (raw: unknown): number | undefined => {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (raw && typeof raw === "object") {
    const sweptAt = (raw as { readonly sweptAt?: unknown }).sweptAt;
    if (typeof sweptAt === "number" && Number.isFinite(sweptAt)) return sweptAt;
  }
  return undefined;
};
const CATALOG_STORAGE_KEY = "opencode-agy-client:catalog:v1", INTEGRATION_MIGRATED_STORAGE_KEY = "opencode-agy-client:integration-migrated:v1";
export const CATALOG_REFRESH_TTL_MS = 6 * 60 * 60 * 1000;
const STALE_CATALOG_PROBE_DEFER_MS = 2_500;
const TEARDOWN_CLOSE_SESSION_TIMEOUT_MS = 500;
const TEARDOWN_DISPOSE_GRACE_MS = 500;
const COOLDOWN_STORAGE_KEY = "opencode-agy-client:cooldowns:v1", INTERRUPTED_TURNS_STORAGE_KEY = "opencode-agy-client:interrupted-turns";
const RELOAD_RESUME_TTL_MS = 60_000, SHUTDOWN_RESUME_TTL_MS = 10 * 60_000;
const DEFAULT_RESUME_RETRY_DELAYS_MS = [500, 1_500, 3_000, 5_000] as const;
const BATCH_IDLE_FLUSH_GRACE_MS = 1_500, BATCH_FLUSH_MARKER = "[opencode-agy-client:batch-flush]";
const REVERSE_REQUEST_TIMEOUT_MS = 5 * 60_000, TOOL_HEARTBEAT_FIRST_MS = 60_000, TOOL_HEARTBEAT_INTERVAL_MS = 60_000;
const TOOL_HEARTBEAT_CHECK_MS = 15_000, PERMISSION_WAIT_LOG_MAX = 50, RELOAD_HANDOVER_MS = 10_000, RELOAD_DISPOSAL_WAIT_MS = 5_000, RESUME_RETRY_DELAY_MS = 400, DEFERRED_SHUTDOWN_CLOSE_MS = 5_000, SESSION_IDLE_TIMEOUT_MS = 15 * 60_000;
const FORM_FALLBACK_POLL_MS = 15_000, COMPACT_TIMEOUT_MS = 90_000, WARM_PROC_IDLE_MS = 90_000, BINARY_DIAGNOSTIC_CACHE_TTL_MS = 30_000;
const BTW_MAX_QUEUED_PER_SESSION = 3;
const DEFAULT_BTW_TIMEOUT_MS = 120_000;
const COOLDOWN_BUCKETS: readonly CooldownBucket[] = ["global", "claude-gpt", "gemini", "other"];
const ANTIGRAVITY_DOCS_URL = "https://antigravity.google/docs/faq", ANTIGRAVITY_TERMS_URL = "https://antigravity.google/terms", GEMINI_API_KEY_URL = "https://aistudio.google.com/apikey";
const ACP_META = { [ACP_PROVIDER_ID]: { acp: true } } as const;
const LOCAL_META = { providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } } } as const;

const wrapOpenCodeInstructions = (body: string) =>
  `[OpenCode session instructions]\nFollow these additional workspace and session instructions from OpenCode:\n${body}\n[End OpenCode session instructions]`;

const wrapActiveAgentInstructions = (agent: string, customSys: string, includeSubagents = true) =>
  `[Active OpenCode agent: ${agent}]\nFollow these agent-specific workflow instructions in this session.${includeSubagents ? ' When launching OpenCode subagents, call the opencode-subagent MCP "run" tool.' : ""}\n${customSys}\n[End active OpenCode agent instructions]`;

const statusUrlForMessage = (msg: string) =>
  /terms of service/i.test(msg) ? ANTIGRAVITY_TERMS_URL : /gemini_api_key|api key/i.test(msg) ? GEMINI_API_KEY_URL : ANTIGRAVITY_DOCS_URL;

function formatQuotaHaltedPrefix(opts: { readonly bucket: QuotaBucket; readonly fromStreamNotice: boolean; readonly classification: QuotaErrorClassification; readonly cooldownSec: number }): string {
  const { bucket, fromStreamNotice, classification, cooldownSec } = opts, cd = formatCooldownDuration(cooldownSec), verb = fromStreamNotice ? "Antigravity stopped this turn" : "Antigravity stopped";
  if (classification.kind === "unavailable") return `${verb}: ${bucket} model is unavailable or out of quota (cooldown ${cd}). Switch models or connect an API key with /connect:`;
  if (classification.kind === "allowance") {
    if (classification.retrySeconds === undefined) return `${verb}: ${bucket} quota limit reached (cooldown ${cd}). Switch to another model group or wait for the quota window to reset:`;
    const rst = formatCooldownDuration(classification.retrySeconds);
    return `${verb}: ${bucket} quota limit reached (${rst === cd ? `resets in ${rst}` : `resets in ${rst}, cooldown ${cd}`}). Switch to another model group or switch accounts with /connect:`;
  }
  const retryStr = classification.retrySeconds !== undefined ? formatCooldownDuration(classification.retrySeconds) : undefined;
  return `${verb}: ${bucket} rate limit reached (${retryStr && retryStr !== cd ? `cooldown ${cd}, retry in ${retryStr}` : `cooldown ${cd}`}):`;
}

const formatTosDisabledMessage = (reason: string): string => `Google disabled Antigravity on this account for a Terms of Service violation (${reason}). Switch accounts or API keys with /connect, or reload after appeal.`;
const codeModeRuntimeError = (rt: CodeModeRuntimeDiagnostic): string | undefined => (!rt.path && rt.error ? scrubSecrets(rt.error) : undefined);

function formatCircuitOpenMessage(cd: CooldownEntry & { readonly bucket: CooldownBucket }, nowMs = Date.now()): string {
  const rem = formatCooldownDuration(Math.max(1, Math.ceil((cd.until - nowMs) / 1000)));
  if (cd.bucket === "global") return `Antigravity cooldown is active (${rem} left) after an API error (${cd.reason}).`;
  if (cd.kind === "unavailable") return `Antigravity ${cd.bucket} cooldown is active (${rem} left): model unavailable or out of quota (${cd.reason}). Switch models or connect an API key with /connect.`;
  if (cd.kind === "allowance") {
    const cap = cd.retrySeconds !== undefined && cd.retrySeconds > COOLDOWN_MAX_MS / 1000 ? `; quota resets in ${formatCooldownDuration(cd.retrySeconds)}` : "";
    return `Antigravity ${cd.bucket} quota cooldown is active (${rem} left${cap}) after an error (${cd.reason}). Switch to another model group or switch accounts with /connect.`;
  }
  return `Antigravity ${cd.bucket} cooldown is active (${rem} left) after an API error (${cd.reason}).`;
}

interface WarmProcEntry { proc: AcpProcess; cwd: string; authKey: string; timer?: ReturnType<typeof setTimeout>; }
interface BtwWarmProcEntry extends WarmProcEntry { sessionID: string; authed: boolean; }
interface WarmProcSlotMap { warmProc: WarmProcEntry; btwWarmProc: BtwWarmProcEntry; }
interface ParkedProcessEntry {
  readonly sessionID: string; readonly proc: AcpProcess; readonly cwd: string; readonly authIdentity?: string;
  readonly lastContextUsed?: number; readonly lastActiveAt: number; readonly mcpSignature?: string;
}
const computeMcpServersSignature = (servers: readonly AcpMcpServer[]) => createHash("sha256").update(JSON.stringify(servers)).digest("hex");
const handoverRegistry = new Map<string, { readonly entries: ParkedProcessEntry[]; timer?: ReturnType<typeof setTimeout>; readonly dispose: () => Promise<void> }>();
const activeDisposalsByLocation = new Map<string, Promise<void>>();

const canonicalPathForCompare = (dir: string): string => {
  const resolved = path.resolve(dir);
  let canonical = resolved;
  try { canonical = fs.realpathSync.native(resolved); } catch {}
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
};
const canonicalPathForCompareAsync = async (dir: string): Promise<string> => {
  const resolved = path.resolve(dir);
  let canonical = resolved;
  try {
    canonical = await fs.promises.realpath(resolved);
  } catch {
    const parent = path.dirname(resolved);
    if (parent !== resolved) {
      try {
        canonical = path.join(await fs.promises.realpath(parent), path.basename(resolved));
      } catch {}
    }
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
};
export const handoverLocationKey = (dir: string) => canonicalPathForCompare(dir);
let cachedTmpDirRaw: string | undefined;
let cachedTmpDirCanonical: string | undefined;
const canonicalTmpDir = (): string => {
  const raw = os.tmpdir();
  if (cachedTmpDirCanonical === undefined || cachedTmpDirRaw !== raw) {
    cachedTmpDirRaw = raw;
    cachedTmpDirCanonical = canonicalPathForCompare(raw);
  }
  return cachedTmpDirCanonical;
};
const tempDirectoryCache = new Map<string, boolean>();
export const isTempDirectory = (dir?: string) => {
  if (typeof dir !== "string" || !dir.trim()) return false;
  const key = dir.trim(), cached = tempDirectoryCache.get(key);
  if (cached !== undefined) return cached;
  const result = isPathInsideRoot(canonicalTmpDir(), canonicalPathForCompare(key));
  setBoundedMapEntry(tempDirectoryCache, key, result, 128);
  return result;
};

function registerHandover(locationKey: string, entries: ParkedProcessEntry[]): void {
  const prior = handoverRegistry.get(locationKey);
  handoverRegistry.delete(locationKey);
  if (prior) void prior.dispose();
  const entry: { readonly entries: ParkedProcessEntry[]; timer?: ReturnType<typeof setTimeout>; readonly dispose: () => Promise<void> } = {
    entries, dispose: async () => { clearTimeout(entry.timer); await Promise.allSettled(entries.map((p) => p.proc.dispose())); },
  };
  entry.timer = setTimeout(() => { if (handoverRegistry.get(locationKey) === entry) handoverRegistry.delete(locationKey); void entry.dispose(); }, RELOAD_HANDOVER_MS);
  entry.timer.unref?.();
  handoverRegistry.set(locationKey, entry);
}

export async function clearReloadHandoverForLocation(dir: string): Promise<void> {
  if (!dir.trim()) return;
  const key = handoverLocationKey(dir), entry = handoverRegistry.get(key);
  if (entry) { handoverRegistry.delete(key); await entry.dispose(); }
}

interface DeferredShutdownCloser { readonly close: () => void; readonly cancel: () => void; }
interface ReloadCoordinator {
  readonly deferredShutdownClosers: Map<string, Set<DeferredShutdownCloser>>;
  readonly activeBridges: Map<string, Set<() => void>>;
}
const RELOAD_COORDINATOR_SYMBOL = Symbol.for("opencode-agy-client.reloadCoordinator.v1");
function getReloadCoordinator(): ReloadCoordinator {
  const g = globalThis as Record<symbol, unknown>;
  let coord = g[RELOAD_COORDINATOR_SYMBOL] as ReloadCoordinator | undefined;
  if (!coord) {
    coord = { deferredShutdownClosers: new Map(), activeBridges: new Map() };
    g[RELOAD_COORDINATOR_SYMBOL] = coord;
  }
  return coord;
}
function flushDeferredShutdownTurns(locationKey: string): void {
  const { deferredShutdownClosers } = getReloadCoordinator();
  const set = deferredShutdownClosers.get(locationKey);
  if (!set || set.size === 0) return;
  const entries = [...set];
  deferredShutdownClosers.delete(locationKey);
  for (const entry of entries) { try { entry.close(); } catch {} }
}
export function clearDeferredShutdownTurns(dir?: string): void {
  const { deferredShutdownClosers } = getReloadCoordinator();
  if (typeof dir === "string" && dir.trim()) {
    const key = handoverLocationKey(dir), set = deferredShutdownClosers.get(key);
    if (!set) return;
    const entries = [...set];
    deferredShutdownClosers.delete(key);
    for (const entry of entries) { try { entry.cancel(); } catch {} }
    return;
  }
  const all: DeferredShutdownCloser[] = [];
  for (const set of deferredShutdownClosers.values()) all.push(...set);
  deferredShutdownClosers.clear();
  for (const entry of all) { try { entry.cancel(); } catch {} }
}
function notifyLiveBridgesForLocation(locationKey: string): void {
  const callbacks = getReloadCoordinator().activeBridges.get(locationKey);
  if (!callbacks || callbacks.size === 0) return;
  for (const cb of [...callbacks]) { try { cb(); } catch {} }
}

export async function clearReloadHandoverRegistry(): Promise<void> {
  clearDeferredShutdownTurns();
  const entries = [...handoverRegistry.values()];
  handoverRegistry.clear();
  await Promise.allSettled(entries.map((e) => e.dispose()));
}

interface PersistedHistoryCheckpoints {
  readonly checkpoints: readonly HistoryCheckpoint[]; readonly interrupted: boolean;
  readonly prefixCount?: number; readonly prefixDigest?: string; readonly prefixMessages?: number;
}
const posInt = (raw: unknown) => (typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0);
const parseHistoryCheckpointEntries = (raw: unknown): HistoryCheckpoint[] =>
  !Array.isArray(raw) ? [] : raw.slice(-HISTORY_CHECKPOINT_MAX_PERSISTED).flatMap((e: any) => e && typeof e === "object" && typeof e.hash === "string" && e.hash && (e.role === "user" || e.role === "assistant" || e.role === "tool") ? [{ hash: e.hash, role: e.role as HistoryCheckpoint["role"] }] : []);

export function parseHistoryCheckpoints(raw: unknown): PersistedHistoryCheckpoints {
  if (Array.isArray(raw)) return { checkpoints: parseHistoryCheckpointEntries(raw), interrupted: false };
  if (!raw || typeof raw !== "object") return { checkpoints: [], interrupted: false };
  const obj = raw as Record<string, unknown>, checkpoints = parseHistoryCheckpointEntries(obj.checkpoints);
  const prefixCount = posInt(obj.prefixCount), prefixMessages = posInt(obj.prefixMessages), prefixDigest = typeof obj.prefixDigest === "string" ? obj.prefixDigest.trim() : "";
  return { checkpoints, interrupted: checkpoints.length > 0 && obj.interrupted === true, ...(prefixCount > 0 && prefixMessages > 0 && prefixDigest ? { prefixCount, prefixDigest, prefixMessages } : {}) };
}

const SUPPRESSED_BG_MAX = 64;

function parseSuppressedBackgroundCounts(raw: unknown): Map<string, number> {
  const out = new Map<string, number>();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key.trim()) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    const count = Math.trunc(value);
    if (count > 0) out.set(key, count);
  }
  while (out.size > SUPPRESSED_BG_MAX) {
    const oldest = out.keys().next().value;
    if (oldest === undefined) break;
    out.delete(oldest);
  }
  return out;
}

function sameCountMap(a: ReadonlyMap<string, number> | undefined, b: ReadonlyMap<string, number>): boolean {
  if (!a) return b.size === 0;
  if (a.size !== b.size) return false;
  for (const [key, value] of a) if (b.get(key) !== value) return false;
  return true;
}

const SKIPPED_CORE_INSTRUCTIONS = new Set(["core/date", "core/environment", "core/codemode", "core/codemode-agents", "core/skill-guidance", "core/secrets"]);
const FILE_BACKED_CORE_INSTRUCTIONS = new Set(["core/instructions", "core/cwd-instructions"]);

const INSTRUCTION_RULE_CACHE_TTL_MS = 30_000;
const INSTRUCTION_RULE_CACHE_MAX = 64;
const EXTRACTED_INSTRUCTIONS_CACHE_MAX = 64;
const EXTRACTED_INSTRUCTIONS_MEMO_MAX = 8;
interface PreReadRuleFile { readonly buf: Buffer; readonly readBytes: number; readonly fileSize: number; }
interface NativeRuleCacheEntry {
  readonly paths: ReadonlySet<string>;
  prefetchedFiles?: Map<string, PreReadRuleFile>;
  sectionHashes?: ReadonlySet<string>;
  sectionHashesPromise?: Promise<ReadonlySet<string>>;
  readonly checkedAt: number;
}
type ExtractedInstructionsMemoEntry = { readonly cwd: string | undefined; readonly homeDir: string; readonly includeMcpGuidance: boolean; readonly generation: number; readonly priority: readonly string[]; readonly coreItems: readonly { readonly fileBacked: boolean; readonly text: string }[]; readonly value: string | undefined; readonly checkedAt: number };
let instructionRuleCacheGeneration = 0;
const nativeRuleCache = new Map<string, NativeRuleCacheEntry>();
const nativeRuleRefreshInFlight = new Map<string, number>();
const nativeRuleScanInFlight = new Map<string, Promise<NativeRuleCacheEntry>>();
const extractedInstructionsCache = new Map<string, { readonly value: string | undefined; readonly checkedAt: number }>();
const lastExtractedInstructionsMemo = new Map<string, ExtractedInstructionsMemoEntry>();

/** Clears cached Antigravity native rule paths, section hashes, and extracted instruction deduplication results. */
export function clearInstructionRuleCache(): void {
  instructionRuleCacheGeneration += 1;
  nativeRuleCache.clear();
  nativeRuleRefreshInFlight.clear();
  nativeRuleScanInFlight.clear();
  extractedInstructionsCache.clear();
  lastExtractedInstructionsMemo.clear();
}

async function collectAlwaysOnRuleDirAsync(dirPath: string, out: Set<string>, prefetched: Map<string, PreReadRuleFile>): Promise<void> {
  let entries: fs.Dirent[];
  try { entries = await fs.promises.readdir(dirPath, { withFileTypes: true }); } catch { return; }
  const paths = await Promise.all(entries.filter((e) => e.name.toLowerCase().endsWith(".md")).map(async (entry): Promise<string | undefined> => {
    const full = path.join(dirPath, entry.name);
    try {
      const stat = await fs.promises.stat(full);
      if (!stat.isFile()) return undefined;
      const handle = await fs.promises.open(full, "r");
      try {
        const buf = Buffer.alloc(Math.min(stat.size, ANTIGRAVITY_NATIVE_RULE_MAX_BYTES));
        const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
        const head = buf.subarray(0, Math.min(bytesRead, 2048)).toString("utf8").replace(/^\uFEFF/, "");
        const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(head);
        if (fm && !/^\s*trigger\s*:\s*["']?always_on["']?\s*$/im.test(fm[1])) return undefined;
        const canonical = await canonicalPathForCompareAsync(full);
        if (canonical) prefetched.set(canonical, { buf, readBytes: bytesRead, fileSize: stat.size });
        return canonical;
      } finally { await handle.close(); }
    } catch { return undefined; }
  }));
  for (const p of paths) if (p) out.add(p);
}

async function addExistingRuleFilesAsync(files: readonly string[], out: Set<string>): Promise<void> {
  const paths = await Promise.all(files.map(async (f): Promise<string | undefined> => {
    try { return (await fs.promises.stat(f)).isFile() ? canonicalPathForCompareAsync(f) : undefined; } catch { return undefined; }
  }));
  for (const p of paths) if (p) out.add(p);
}

async function collectWorkspaceRuleDirsAsync(cwd: string): Promise<string[]> {
  const start = path.resolve(cwd), visited: string[] = [];
  for (let cur = start;;) {
    visited.push(cur);
    try {
      await fs.promises.access(path.join(cur, ".git"));
      return visited;
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) return [start];
    cur = parent;
  }
}

async function scanNativeRulePathsAsync(cwd: string | undefined, homeDir: string): Promise<{ readonly paths: ReadonlySet<string>; readonly prefetched: Map<string, PreReadRuleFile> }> {
  const out = new Set<string>();
  const prefetched = new Map<string, PreReadRuleFile>();
  const jobs: Array<Promise<void>> = [];
  if (cwd) {
    const dirs = await collectWorkspaceRuleDirsAsync(cwd);
    for (const d of dirs) {
      jobs.push(
        addExistingRuleFilesAsync(["AGENTS.md", "GEMINI.md", path.join(".agents", "AGENTS.md"), path.join(".agents", "GEMINI.md")].map((r) => path.join(d, r)), out),
        collectAlwaysOnRuleDirAsync(path.join(d, ".agents", "rules"), out, prefetched),
        collectAlwaysOnRuleDirAsync(path.join(d, ".agent", "rules"), out, prefetched),
      );
    }
  }
  if (homeDir) {
    jobs.push(
      addExistingRuleFilesAsync(["AGENTS.md", "GEMINI.md"].flatMap((f) => [path.join(homeDir, ".gemini", f), path.join(homeDir, ".gemini", "config", f)]), out),
      collectAlwaysOnRuleDirAsync(path.join(homeDir, ".gemini", "config", "rules"), out, prefetched),
      (async () => {
        const pluginsDir = path.join(homeDir, ".gemini", "config", "plugins");
        try {
          const entries = await fs.promises.readdir(pluginsDir, { withFileTypes: true });
          await Promise.all(
            entries
              .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
              .map((entry) => collectAlwaysOnRuleDirAsync(path.join(pluginsDir, entry.name, "rules"), out, prefetched)),
          );
        } catch {}
      })(),
    );
  }
  await Promise.all(jobs);
  return { paths: out, prefetched };
}

function refreshNativeRuleCacheEntryAsync(key: string, cwd: string | undefined, homeDir: string, gen: number): void {
  if (nativeRuleRefreshInFlight.has(key)) return;
  nativeRuleRefreshInFlight.set(key, gen);
  void scanNativeRulePathsAsync(cwd, homeDir)
    .then(async ({ paths, prefetched }) => {
      if (instructionRuleCacheGeneration !== gen) return;
      const sectionHashes = await collectNativeRuleSectionHashesAsync(paths, prefetched);
      if (instructionRuleCacheGeneration !== gen) return;
      setBoundedMapEntry(nativeRuleCache, key, { paths, sectionHashes, checkedAt: Date.now() }, INSTRUCTION_RULE_CACHE_MAX);
    })
    .catch(() => {})
    .finally(() => {
      if (nativeRuleRefreshInFlight.get(key) === gen) nativeRuleRefreshInFlight.delete(key);
    });
}

async function getNativeRuleCacheEntryAsync(cwd: string | undefined, homeDir: string): Promise<NativeRuleCacheEntry> {
  const key = `${cwd ?? ""}\0${homeDir}`;
  const now = Date.now();
  const gen = instructionRuleCacheGeneration;
  const cached = nativeRuleCache.get(key);
  if (cached) {
    if (now - cached.checkedAt >= INSTRUCTION_RULE_CACHE_TTL_MS) {
      refreshNativeRuleCacheEntryAsync(key, cwd, homeDir, gen);
    }
    return cached;
  }
  const inflightKey = `${gen}\0${key}`;
  const inflight = nativeRuleScanInFlight.get(inflightKey);
  if (inflight) return inflight;
  const promise = scanNativeRulePathsAsync(cwd, homeDir)
    .then(({ paths, prefetched }) => {
      const entry: NativeRuleCacheEntry = { paths, prefetchedFiles: prefetched, checkedAt: Date.now() };
      if (instructionRuleCacheGeneration === gen) {
        setBoundedMapEntry(nativeRuleCache, key, entry, INSTRUCTION_RULE_CACHE_MAX);
      }
      return entry;
    })
    .finally(() => {
      if (nativeRuleScanInFlight.get(inflightKey) === promise) nativeRuleScanInFlight.delete(inflightKey);
    });
  nativeRuleScanInFlight.set(inflightKey, promise);
  return promise;
}

export const ANTIGRAVITY_NATIVE_RULE_MAX_BYTES = 24_000;
export const ANTIGRAVITY_NATIVE_RULE_OVERLAP_BYTES = 1_000;
export const OPENCODE_INSTRUCTIONS_MAX_CHARS = 32_000;
const OPENCODE_INSTRUCTIONS_TRUNCATION_NOTICE = "\n\n[OpenCode instructions truncated to 32,000 chars]";

const normalizeRuleText = (text: string): string => text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim();
const hashNormalizedText = (text: string): string => createHash("sha256").update(text).digest("hex");
const hashAgentSystemText = (text: string | undefined): string | undefined => {
  const trimmed = text?.trim();
  return trimmed ? hashNormalizedText(trimmed) : undefined;
};

interface MarkdownFenceState { char: string | undefined; len: number; }
function updateMarkdownFenceState(line: string, state: MarkdownFenceState): void {
  const m = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
  if (!m) return;
  if (!state.char) { state.char = m[0]; state.len = m.length; }
  else if (m[0] === state.char && m.length >= state.len) { state.char = undefined; state.len = 0; }
}

function splitMarkdownSections(body: string): { readonly preamble: string; readonly sections: readonly string[] } {
  const lines = body.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
  const fenceState: MarkdownFenceState = { char: undefined, len: 0 };
  const preambleLines: string[] = [];
  const sections: string[] = [];
  let currentSection: string[] | undefined;
  for (const line of lines) {
    updateMarkdownFenceState(line, fenceState);
    if (!fenceState.char && /^#{1,6}[ \t]+\S/.test(line)) {
      if (currentSection) {
        const joined = currentSection.join("\n").trim();
        if (joined) sections.push(joined);
      }
      currentSection = [line];
      continue;
    }
    if (currentSection) currentSection.push(line);
    else preambleLines.push(line);
  }
  if (currentSection) {
    const joined = currentSection.join("\n").trim();
    if (joined) sections.push(joined);
  }
  return { preamble: preambleLines.join("\n").trim(), sections };
}

function extractRuleSectionHashesFromBuffer(buf: Buffer, readBytes: number, fileSize: number, hashes: Set<string>): void {
  const end = fileSize > ANTIGRAVITY_NATIVE_RULE_MAX_BYTES ? utf8SafePrefixEnd(buf, readBytes) : readBytes;
  const raw = buf.subarray(0, end).toString("utf8").replace(/^\uFEFF/, "");
  const stripped = raw.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "");
  const normalizedBody = normalizeRuleText(stripped);
  if (!normalizedBody) return;
  hashes.add(hashNormalizedText(normalizedBody));
  const { preamble, sections } = splitMarkdownSections(normalizedBody);
  if (preamble) hashes.add(hashNormalizedText(preamble));
  for (const section of sections) hashes.add(hashNormalizedText(section));
}

async function collectNativeRuleSectionHashesAsync(nativeRulePaths: ReadonlySet<string>, prefetched?: ReadonlyMap<string, PreReadRuleFile>): Promise<ReadonlySet<string>> {
  const hashes = new Set<string>();
  await Promise.all(
    [...nativeRulePaths].map(async (filePath) => {
      const cached = prefetched?.get(filePath);
      if (cached) { extractRuleSectionHashesFromBuffer(cached.buf, cached.readBytes, cached.fileSize, hashes); return; }
      try {
        const stat = await fs.promises.stat(filePath);
        if (!stat.isFile()) return;
        const handle = await fs.promises.open(filePath, "r");
        let end: number;
        let buf: Buffer;
        try {
          buf = Buffer.alloc(Math.min(stat.size, ANTIGRAVITY_NATIVE_RULE_MAX_BYTES));
          const read = await handle.read(buf, 0, buf.length, 0);
          end = read.bytesRead;
        } finally { await handle.close(); }
        extractRuleSectionHashesFromBuffer(buf, end, stat.size, hashes);
      } catch {}
    }),
  );
  return hashes;
}

async function getNativeRuleSectionHashesAsync(entry: NativeRuleCacheEntry): Promise<ReadonlySet<string>> {
  if (entry.sectionHashes) return entry.sectionHashes;
  if (entry.sectionHashesPromise) return entry.sectionHashesPromise;
  const promise = collectNativeRuleSectionHashesAsync(entry.paths, entry.prefetchedFiles)
    .then((hashes) => {
      entry.sectionHashes = hashes;
      entry.prefetchedFiles = undefined;
      return hashes;
    })
    .finally(() => {
      if (entry.sectionHashesPromise === promise) entry.sectionHashesPromise = undefined;
    });
  entry.sectionHashesPromise = promise;
  return promise;
}

function deduplicateMarkdownSections(body: string, rawPath: string, nativeSectionHashes: ReadonlySet<string>): string {
  if (nativeSectionHashes.size === 0) return `Instructions from: ${rawPath}\n${body}`;
  const normalizedBody = normalizeRuleText(body);
  if (!normalizedBody || nativeSectionHashes.has(hashNormalizedText(normalizedBody))) return "";
  const { preamble, sections } = splitMarkdownSections(body);
  if (sections.length === 0) return `Instructions from: ${rawPath}\n${body}`;
  const keptParts: string[] = [];
  let dropped = false;
  if (preamble) {
    if (nativeSectionHashes.has(hashNormalizedText(preamble))) dropped = true;
    else keptParts.push(preamble);
  }
  for (const section of sections) {
    if (nativeSectionHashes.has(hashNormalizedText(section))) dropped = true;
    else keptParts.push(section);
  }
  if (!dropped) return `Instructions from: ${rawPath}\n${body}`;
  if (keptParts.length === 0) return "";
  return `Instructions from: ${rawPath} (sections not already in Antigravity native rules):\n${keptParts.join("\n\n")}`;
}

function extractNativeRuleTailContinuation(body: string, rawPath: string): string | undefined {
  const buf = Buffer.from(body, "utf8");
  if (buf.length <= ANTIGRAVITY_NATIVE_RULE_MAX_BYTES) return undefined;
  const rawStart = Math.max(0, ANTIGRAVITY_NATIVE_RULE_MAX_BYTES - ANTIGRAVITY_NATIVE_RULE_OVERLAP_BYTES);
  const lineBreak = buf.lastIndexOf(0x0a, rawStart);
  let start = lineBreak >= 0 ? lineBreak + 1 : rawStart;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  const tail = buf.subarray(start).toString("utf8").trimStart();
  return tail ? `Continuation of ${rawPath} (truncated by Antigravity native rule loader):\n${tail}` : undefined;
}

function resolveInstructionChunkPath(rawPath: string, cwd: string | undefined, homeDir: string): string {
  return rawPath.startsWith("~/") || rawPath.startsWith("~\\")
    ? path.join(homeDir, rawPath.slice(2))
    : path.isAbsolute(rawPath) ? path.resolve(rawPath) : cwd ? path.resolve(cwd, rawPath) : path.resolve(rawPath);
}

async function deduplicateFileBackedInstructionsAsync(
  text: string,
  nativeRulePaths: ReadonlySet<string>,
  cwd: string | undefined,
  homeDir: string,
  getNativeSectionHashesAsync: () => Promise<ReadonlySet<string>>,
): Promise<string> {
  if (nativeRulePaths.size === 0 || !text.includes("Instructions from: ")) return text;
  const kept = await Promise.all(text.split(/\n\n(?=Instructions from: )/).map(async (chunk): Promise<string> => {
    const trimmed = chunk.trim();
    if (!trimmed) return "";
    const nl = trimmed.indexOf("\n"), firstLine = nl === -1 ? trimmed : trimmed.slice(0, nl), rawPath = firstLine.startsWith("Instructions from: ") ? firstLine.slice(19).trim() : "";
    if (!rawPath) return trimmed;
    if (!nativeRulePaths.has(await canonicalPathForCompareAsync(resolveInstructionChunkPath(rawPath, cwd, homeDir)))) {
      return nl !== -1 ? deduplicateMarkdownSections(trimmed.slice(nl + 1), rawPath, await getNativeSectionHashesAsync()) : trimmed;
    }
    return nl !== -1 ? extractNativeRuleTailContinuation(trimmed.slice(nl + 1), rawPath) ?? "" : "";
  }));
  return kept.filter(Boolean).join("\n\n").trim();
}

const SYSTEM_UPDATE_CONTENT_RE = /<system-update>\r?\n([\s\S]*?)\r?\n<\/system-update>/g;
const LATE_INSTRUCTION_SPLIT_RE = /\r?\n\r?\n(?=Instructions from: )/;
const unescapeSystemUpdate = (text: string): string =>
  text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

const NON_FILE_SYSTEM_UPDATE_HEADER_PATTERNS: readonly RegExp[] = [
  /^Today's date\b/,
  /^Here is some useful information about the environment\b/,
  /^The environment you are running in is now:/,
  /^Prefer .+ over generic system temporary directories\b/,
  /^The server temporary directory\b.*no longer applies\b/,
  /^No Code Mode tools\b/,
  /^Code Mode catalog updated\./,
  /^The `execute` tool is no longer available\./,
  /^agent\(\) and agent\.start\(\) are no longer available\b/,
  /^<mcp_instructions>/,
  /^The available MCP server instructions\b/,
  /^New MCP server instructions\b/,
  /^The following MCP server instructions\b/,
  /^Instructions for the following MCP servers are no longer available:/,
  /^MCP server instructions are no longer available\./,
  /^Project references provide\b/,
  /^Project reference guidance is no longer available\./,
  /^The available references\b/,
  /^New references\b/,
  /^The following references\b/,
  /^Skills provide specialized instructions\b/,
  /^Skill guidance is no longer available\./,
  /^The available skills\b/,
  /^New skills\b/,
  /^The following skills\b/,
  /^The following skill IDs are no longer available\b/,
  /^Other machines are available:/,
  /^These machines can't be used\b/,
  /^Other machines are no longer available\./,
  /^The available machines\b/,
  /^<context key="/,
  /^The context under "/,
  /^You are the .+ agent\./,
  /^Your instructions as the .+ agent changed\b/,
  /^You are no longer the .+ agent\b/,
];

const isNonFileSystemUpdateHeader = (line: string): boolean =>
  NON_FILE_SYSTEM_UPDATE_HEADER_PATTERNS.some((re) => re.test(line));

type ParsedFileInstructionEvent =
  | { readonly kind: "replace"; readonly rawPath: string; readonly header?: string; readonly body: string; readonly isCwd?: boolean }
  | { readonly kind: "diff"; readonly rawPath: string; readonly body: string }
  | { readonly kind: "remove"; readonly rawPath: string }
  | { readonly kind: "clear-all" }
  | { readonly kind: "clear-cwd" };

type FoldedInstructionEntry =
  | { readonly kind: "replace"; readonly rawPath: string; readonly header?: string; readonly body: string; readonly diffs: string[] }
  | { readonly kind: "diff"; readonly rawPath: string; readonly diffs: string[] }
  | { readonly kind: "remove"; readonly rawPath: string };

function parseSystemUpdateFileInstructionEvents(rawBody: string): ParsedFileInstructionEvent[] {
  const lines = rawBody.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
  const events: ParsedFileInstructionEvent[] = [];
  let fenceChar: string | undefined;
  let fenceLen = 0;
  let atBoundary = true;
  type OpenSection =
    | { readonly kind: "replace"; readonly rawPath: string; readonly header?: string; readonly isCwd?: boolean; readonly lines: string[] }
    | { readonly kind: "diff"; readonly rawPath: string; readonly lines: string[] };
  let open: OpenSection | undefined;

  const flushOpen = () => {
    if (!open) return;
    const body = open.lines.join("\n").replace(/\n+$/, "");
    if (open.kind === "replace") {
      events.push({ kind: "replace", rawPath: open.rawPath, ...(open.header ? { header: open.header } : {}), body, ...(open.isCwd ? { isCwd: true } : {}) });
    } else if (body.trim()) {
      events.push({ kind: "diff", rawPath: open.rawPath, body });
    }
    open = undefined;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!fenceChar && atBoundary && trimmed !== "") {
      const next = lines[i + 1];
      const nextIns = next !== undefined ? /^Instructions from:[ \t]+(.+)$/.exec(next) : null;
      const header = /^New instructions apply from:[ \t]*$/.test(line) ? "New instructions apply from:"
        : /^The instructions changed:[ \t]*$/.test(line) ? "The instructions changed:" : undefined;
      const diff = /^The instructions from (.+) changed\. Here's the diff:[ \t]*$/.exec(line);
      const remove = /^The instructions from (.+) no longer apply\.[ \t]*$/.exec(line);
      const bare = /^Instructions from:[ \t]+(.+)$/.exec(line);
      const clear = /^Previously loaded instructions no longer apply\.[ \t]*$/.test(line) ? "clear-all" as const
        : /^The previous working directory instructions no longer apply\.[ \t]*$/.test(line) ? "clear-cwd" as const : undefined;
      if ((header && nextIns) || diff || remove || bare || clear || isNonFileSystemUpdateHeader(line)) {
        flushOpen();
        atBoundary = false;
        if (header && nextIns) { open = { kind: "replace", rawPath: nextIns[1]!.trim(), header, lines: [] }; i += 1; }
        else if (diff) open = { kind: "diff", rawPath: diff[1]!.trim(), lines: [] };
        else if (remove) events.push({ kind: "remove", rawPath: remove[1]!.trim() });
        else if (bare) open = { kind: "replace", rawPath: bare[1]!.trim(), isCwd: true, lines: [] };
        else if (clear) events.push({ kind: clear });
        continue;
      }
    }

    const fenceState: MarkdownFenceState = { char: fenceChar, len: fenceLen };
    updateMarkdownFenceState(line, fenceState); fenceChar = fenceState.char; fenceLen = fenceState.len;
    if (open) open.lines.push(line);
    atBoundary = !fenceChar && trimmed === "";
  }
  flushOpen();
  return events;
}

function parsePromptFileInstructionEvents(msgs: readonly any[]): ParsedFileInstructionEvent[] {
  const events: ParsedFileInstructionEvent[] = [];
  for (const msg of msgs) {
    if (msg?.role !== "user") continue;
    const texts = typeof msg.content === "string"
      ? [msg.content]
      : Array.isArray(msg.content)
        ? msg.content.flatMap((part: any) => (part?.type === "text" && typeof part.text === "string" ? [part.text] : []))
        : [];
    for (const text of texts) {
      let matchedSystemUpdate = false;
      SYSTEM_UPDATE_CONTENT_RE.lastIndex = 0;
      for (const match of text.matchAll(SYSTEM_UPDATE_CONTENT_RE)) {
        matchedSystemUpdate = true;
        events.push(...parseSystemUpdateFileInstructionEvents(unescapeSystemUpdate(match[1]!)));
      }
      if (matchedSystemUpdate) continue;
      const trimmed = text.trim();
      if (!trimmed.startsWith("Instructions from: ") || trimmed.startsWith("[OpenCode session instructions]")) continue;
      for (const chunk of trimmed.split(LATE_INSTRUCTION_SPLIT_RE)) {
        const clean = chunk.trim(), nl = clean.indexOf("\n"), firstLine = nl === -1 ? clean : clean.slice(0, nl);
        if (!firstLine.startsWith("Instructions from: ")) continue;
        const rawPath = firstLine.slice(19).trim();
        if (!rawPath) continue;
        events.push({ kind: "replace", rawPath, body: nl === -1 ? "" : clean.slice(nl + 1).replace(/\r\n/g, "\n") });
      }
    }
  }
  return events;
}

async function instructionKeyForPathAsync(rawPath: string, cwd: string | undefined, homeDir: string): Promise<string> {
  if (/^https?:\/\//i.test(rawPath)) return rawPath;
  return canonicalPathForCompareAsync(resolveInstructionChunkPath(rawPath, cwd, homeDir));
}

async function extractSilentCompactionFileInstructionReplayAsync(
  priorPrompt: readonly any[],
  trailingPrompt: readonly any[],
  cwd: string | undefined,
  homeDir: string,
): Promise<string | undefined> {
  const priorEvents = parsePromptFileInstructionEvents(priorPrompt);
  if (priorEvents.length === 0) return undefined;
  const trailingEvents = parsePromptFileInstructionEvents(extractTrailingUserMessages(trailingPrompt));
  const eventKey = (ev: ParsedFileInstructionEvent): Promise<string | undefined> =>
    ev.kind === "clear-all" || ev.kind === "clear-cwd" ? Promise.resolve(undefined) : instructionKeyForPathAsync(ev.rawPath, cwd, homeDir);
  const [priorKeys, trailingKeys] = await Promise.all([Promise.all(priorEvents.map(eventKey)), Promise.all(trailingEvents.map(eventKey))]);

  const entries = new Map<string, FoldedInstructionEntry>();
  const cwdKeys = new Set<string>();
  const dropCwdEntries = () => { for (const key of cwdKeys) entries.delete(key); cwdKeys.clear(); };
  let clearAllNotice = false, clearCwdNotice = false;
  for (const [i, ev] of priorEvents.entries()) {
    if (ev.kind === "clear-all") { entries.clear(); cwdKeys.clear(); clearAllNotice = true; continue; }
    if (ev.kind === "clear-cwd") { dropCwdEntries(); clearCwdNotice = true; continue; }
    const key = priorKeys[i]!;
    if (ev.kind === "replace") {
      entries.delete(key); entries.set(key, { kind: "replace", rawPath: ev.rawPath, ...(ev.header ? { header: ev.header } : {}), body: ev.body, diffs: [] });
      if (ev.isCwd) cwdKeys.add(key); else cwdKeys.delete(key);
      clearAllNotice = false; if (ev.isCwd) clearCwdNotice = false;
    } else if (ev.kind === "remove") { entries.delete(key); entries.set(key, { kind: "remove", rawPath: ev.rawPath }); }
    else {
      const existing = entries.get(key);
      if (existing && existing.kind !== "remove") existing.diffs.push(ev.body);
      else { entries.delete(key); entries.set(key, { kind: "diff", rawPath: ev.rawPath, diffs: [ev.body] }); }
    }
  }
  for (const [i, ev] of trailingEvents.entries()) {
    if (ev.kind === "clear-all") { entries.clear(); cwdKeys.clear(); continue; }
    if (ev.kind === "clear-cwd") { dropCwdEntries(); continue; }
    if ((ev.kind === "replace" || ev.kind === "remove") && trailingKeys[i] !== undefined) {
      entries.delete(trailingKeys[i]!);
      cwdKeys.delete(trailingKeys[i]!);
    }
  }

  const nativeEntry = await getNativeRuleCacheEntryAsync(cwd, homeDir);
  const parts: string[] = [];
  if (clearAllNotice) parts.push("Previously loaded instructions no longer apply.");
  if (clearCwdNotice) parts.push("The previous working directory instructions no longer apply.");
  const entryParts = await Promise.all([...entries].map(async ([key, entry]): Promise<string[]> => {
    const isNative = nativeEntry.paths.has(key), out: string[] = [];
    if (entry.kind === "remove") { if (!isNative) out.push(`The instructions from ${entry.rawPath} no longer apply.`); return out; }
    const sectionHashes = entry.kind === "replace" && entry.body && !isNative ? await getNativeRuleSectionHashesAsync(nativeEntry) : undefined;
    const dropDiff = isNative && entry.diffs.length > 0 && !/^https?:\/\//i.test(entry.rawPath)
      ? await fs.promises.stat(resolveInstructionChunkPath(entry.rawPath, cwd, homeDir)).then((st) => st.isFile() && st.size <= ANTIGRAVITY_NATIVE_RULE_MAX_BYTES, () => false)
      : false;
    if (entry.kind === "replace") {
      if (isNative) {
        const continuation = entry.body ? extractNativeRuleTailContinuation(entry.body, entry.rawPath) : undefined;
        if (continuation) out.push(entry.header ? `${entry.header}\n${continuation}` : continuation);
      } else {
        const deduped = sectionHashes !== undefined ? deduplicateMarkdownSections(entry.body, entry.rawPath, sectionHashes) : `Instructions from: ${entry.rawPath}`;
        if (deduped) out.push(entry.header ? `${entry.header}\n${deduped}` : deduped);
      }
    }
    if (!dropDiff) for (const diff of entry.diffs) out.push(`The instructions from ${entry.rawPath} changed. Here's the diff:\n${diff}`);
    return out;
  }));
  for (const group of entryParts) parts.push(...group);

  const formatted = formatOpenCodeInstructions(parts);
  if (!formatted) return undefined;
  return `[OpenCode instruction updates re-applied after compaction]\n${formatted}\n[End OpenCode instruction updates]`;
}

interface ParsedOpenCodeInstructions {
  readonly cwd: string | undefined;
  readonly homeDir: string;
  readonly includeMcpGuidance: boolean;
  readonly priority: readonly string[];
  readonly coreItems: readonly { readonly fileBacked: boolean; readonly text: string }[];
  readonly hasFileBacked: boolean;
}

function formatOpenCodeInstructions(parts: readonly string[]): string | undefined {
  const joined = parts.join("\n\n").trim();
  if (!joined) return undefined;
  if (joined.length <= OPENCODE_INSTRUCTIONS_MAX_CHARS) return joined;
  const budget = OPENCODE_INSTRUCTIONS_MAX_CHARS - OPENCODE_INSTRUCTIONS_TRUNCATION_NOTICE.length;
  return `${joined.slice(0, budget).trimEnd()}${OPENCODE_INSTRUCTIONS_TRUNCATION_NOTICE}`;
}

function parseOpenCodeInstructions(
  system: unknown,
  options?: { readonly cwd?: string; readonly homeDir?: string; readonly includeMcpGuidance?: boolean },
): ParsedOpenCodeInstructions | undefined {
  if (!Array.isArray(system) || system.length <= 1) return undefined;
  const cwd = typeof options?.cwd === "string" && options.cwd.trim() ? options.cwd.trim() : undefined;
  const homeDir = typeof options?.homeDir === "string" && options.homeDir.trim() ? options.homeDir.trim() : os.homedir();
  const includeMcpGuidance = options?.includeMcpGuidance !== false;
  const priority: string[] = [];
  const coreItems: Array<{ readonly fileBacked: boolean; readonly text: string }> = [];
  let hasFileBacked = false;
  for (const part of system.slice(1) as readonly any[]) {
    const entries = part?.metadata?.experimental?.instructions;
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        const text = typeof entry?.text === "string" ? entry.text.trim() : "";
        if (!text) continue;
        const key = typeof entry?.key === "string" ? entry.key : "";
        if (!key.startsWith("core/")) priority.push(text);
        else if (!SKIPPED_CORE_INSTRUCTIONS.has(key) && (includeMcpGuidance || key !== "core/mcp-guidance")) {
          const fileBacked = FILE_BACKED_CORE_INSTRUCTIONS.has(key);
          if (fileBacked) hasFileBacked = true;
          coreItems.push({ fileBacked, text });
        }
      }
    } else if (typeof part?.text === "string" && part.text.trim()) priority.push(part.text.trim());
  }
  return { cwd, homeDir, includeMcpGuidance, priority, coreItems, hasFileBacked };
}

const buildExtractedInstructionsMemoKey = (p: ParsedOpenCodeInstructions, gen: number) => `${p.cwd ?? ""}\0${p.homeDir}\0${p.includeMcpGuidance ? 1 : 0}\0${gen}\0${p.priority.length}\0${p.coreItems.length}\0${p.priority[0]?.length ?? 0}\0${p.coreItems[0]?.text.length ?? 0}\0${p.coreItems[p.coreItems.length - 1]?.text.length ?? 0}`;

function matchesExtractedInstructionsMemo(memo: ExtractedInstructionsMemoEntry | undefined, parsed: ParsedOpenCodeInstructions, gen: number, now: number): memo is ExtractedInstructionsMemoEntry {
  return Boolean(
    memo && now - memo.checkedAt < INSTRUCTION_RULE_CACHE_TTL_MS && memo.generation === gen
    && memo.cwd === parsed.cwd && memo.homeDir === parsed.homeDir && memo.includeMcpGuidance === parsed.includeMcpGuidance
    && memo.priority.length === parsed.priority.length && memo.coreItems.length === parsed.coreItems.length
    && memo.priority.every((text, i) => text === parsed.priority[i])
    && memo.coreItems.every((item, i) => item.fileBacked === parsed.coreItems[i].fileBacked && item.text === parsed.coreItems[i].text),
  );
}

function buildExtractedInstructionsKey(parsed: ParsedOpenCodeInstructions, gen: number): string {
  const rawHash = hashNormalizedText(JSON.stringify([parsed.priority, parsed.coreItems.map((item) => [item.fileBacked ? 1 : 0, item.text])]));
  return `${parsed.cwd ?? ""}\0${parsed.homeDir}\0${parsed.includeMcpGuidance ? 1 : 0}\0${rawHash}\0${gen}`;
}

export async function extractOpenCodeInstructionsAsync(
  system: unknown,
  options?: { readonly cwd?: string; readonly homeDir?: string; readonly includeMcpGuidance?: boolean },
): Promise<string | undefined> {
  const parsed = parseOpenCodeInstructions(system, options);
  if (!parsed) return undefined;
  if (!parsed.hasFileBacked) return formatOpenCodeInstructions([...parsed.priority, ...parsed.coreItems.map((item) => item.text)]);

  const now = Date.now();
  const gen = instructionRuleCacheGeneration;
  const memoKey = buildExtractedInstructionsMemoKey(parsed, gen), memo = lastExtractedInstructionsMemo.get(memoKey);
  if (matchesExtractedInstructionsMemo(memo, parsed, gen, now)) { lastExtractedInstructionsMemo.delete(memoKey); lastExtractedInstructionsMemo.set(memoKey, memo); return memo.value; }
  const extKey = buildExtractedInstructionsKey(parsed, gen);
  const cached = extractedInstructionsCache.get(extKey);
  if (cached && now - cached.checkedAt < INSTRUCTION_RULE_CACHE_TTL_MS) {
    setBoundedMapEntry(lastExtractedInstructionsMemo, memoKey, { cwd: parsed.cwd, homeDir: parsed.homeDir, includeMcpGuidance: parsed.includeMcpGuidance, generation: gen, priority: parsed.priority, coreItems: parsed.coreItems, value: cached.value, checkedAt: now }, EXTRACTED_INSTRUCTIONS_MEMO_MAX);
    return cached.value;
  }

  const ruleEntry = await getNativeRuleCacheEntryAsync(parsed.cwd, parsed.homeDir);
  const getNativeSectionHashesAsync = () => getNativeRuleSectionHashesAsync(ruleEntry);
  const core: string[] = [];
  for (const item of parsed.coreItems) {
    const out = item.fileBacked
      ? await deduplicateFileBackedInstructionsAsync(item.text, ruleEntry.paths, parsed.cwd, parsed.homeDir, getNativeSectionHashesAsync)
      : item.text;
    if (out) core.push(out);
  }
  const value = formatOpenCodeInstructions([...parsed.priority, ...core]);
  if (instructionRuleCacheGeneration === gen) {
    const storedAt = Date.now();
    setBoundedMapEntry(extractedInstructionsCache, extKey, { value, checkedAt: storedAt }, EXTRACTED_INSTRUCTIONS_CACHE_MAX);
    setBoundedMapEntry(lastExtractedInstructionsMemo, memoKey, { cwd: parsed.cwd, homeDir: parsed.homeDir, includeMcpGuidance: parsed.includeMcpGuidance, generation: gen, priority: parsed.priority, coreItems: parsed.coreItems, value, checkedAt: storedAt }, EXTRACTED_INSTRUCTIONS_MEMO_MAX);
  }
  return value;
}

function splitBaseInstructionChunks(baseText: string): string[] {
  const trimmed = baseText.trim();
  if (!trimmed) return [];
  const chunks: string[] = [];
  for (const segment of trimmed.split(/\n\n(?=Instructions from: |Continuation of )/)) {
    const seg = segment.trim();
    if (!seg) continue;
    if (seg.startsWith("Instructions from: ") || seg.startsWith("Continuation of ")) {
      chunks.push(seg);
    } else {
      for (const part of seg.split(/\n\n+/)) {
        const p = part.trim();
        if (p) chunks.push(p);
      }
    }
  }
  return chunks;
}

function computeBaseInstructionDelta(
  baseText: string | undefined,
  previousChunkHashes: readonly string[] | undefined,
  precomputedChunkHashes?: readonly string[],
): { readonly deltaText?: string; readonly chunkHashes: readonly string[] } {
  const trimmed = baseText?.trim();
  if (!trimmed) return { chunkHashes: [] };
  if (precomputedChunkHashes && previousChunkHashes && previousChunkHashes.length > 0) {
    const prevSet = new Set(previousChunkHashes);
    if (precomputedChunkHashes.every((h) => prevSet.has(h))) {
      return { chunkHashes: precomputedChunkHashes };
    }
  }
  const chunks = splitBaseInstructionChunks(trimmed);
  const chunkHashes = precomputedChunkHashes && precomputedChunkHashes.length === chunks.length
    ? precomputedChunkHashes
    : chunks.map((chunk) => hashNormalizedText(chunk));
  if (!previousChunkHashes || previousChunkHashes.length === 0) return { deltaText: trimmed, chunkHashes };
  const prevSet = new Set(previousChunkHashes);
  const changed = chunks.filter((_, idx) => !prevSet.has(chunkHashes[idx]));
  return { ...(changed.length > 0 ? { deltaText: changed.join("\n\n").trim() } : {}), chunkHashes };
}

function buildInstructionDeltaBody(
  ins: { readonly text?: string; readonly baseText?: string; readonly hash: string; readonly baseHash: string; readonly bridgeText?: string; readonly bridgeHash: string; readonly baseChunkHashes: readonly string[] },
  prev: { readonly fullHash?: string; readonly baseHash?: string; readonly bridgeHash?: string; readonly baseChunkHashes?: readonly string[] },
): { readonly body?: string; readonly baseUnchanged: boolean } {
  const baseUnchanged = Boolean(prev.baseHash && ins.baseHash && prev.baseHash === ins.baseHash);
  if (!ins.text || prev.fullHash === ins.hash) return { baseUnchanged };
  if (!prev.fullHash) return { body: ins.text, baseUnchanged };
  const bridgeChanged = Boolean(ins.bridgeText && (!prev.bridgeHash || prev.bridgeHash !== ins.bridgeHash));
  const basePart = baseUnchanged ? undefined : computeBaseInstructionDelta(ins.baseText, prev.baseChunkHashes, ins.baseChunkHashes).deltaText;
  return { body: [bridgeChanged ? ins.bridgeText : undefined, basePart].filter(Boolean).join("\n\n") || undefined, baseUnchanged };
}
function countTrailingExternalAssistants(prior: readonly any[]): number {
  let count = 0;
  for (let i = prior.length - 1; i >= 0; i--) {
    const m = prior[i];
    if (!m || m.role !== "assistant" || !Array.isArray(m.content) || m.content.length === 0 || isLocalStatusMessage(m)) continue;
    if (hasNonAcpAssistantHistory([m])) count++; else break;
  }
  return count;
}
const finishReasonFor = (unified: UnifiedFinishReason, raw: string, hasToolCall: boolean) => ({ unified: unified === "tool-calls" && !hasToolCall ? ("stop" as const) : unified, raw });
const catalogJsonCache = new WeakMap<object, string>();
const catalogJsonOf = (models: readonly AcpDiscoveredModel[]): string => {
  const hit = catalogJsonCache.get(models); if (hit !== undefined) return hit;
  const json = JSON.stringify(models); catalogJsonCache.set(models, json); return json;
};

function parseStoredStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

export function extractOpenCodeDate(system: unknown): string | undefined {
  if (!Array.isArray(system) || system.length <= 1) return undefined;
  for (const part of system.slice(1) as readonly any[]) {
    for (const entry of Array.isArray(part?.metadata?.experimental?.instructions) ? part.metadata.experimental.instructions : []) {
      if (entry?.key !== "core/date" || typeof entry?.text !== "string") continue;
      const text = entry.text.replace(/\s+/g, " ").trim().slice(0, 120);
      if (text) return text;
    }
  }
  return undefined;
}

export const ACP_TURN_CONTEXT_KEYS = { agent: "agent", agentSystem: "agentSystem", instructions: "instructions", skills: "skills", date: "date" } as const;
export interface AcpTurnContext { readonly agent?: string; readonly agentSystem?: string; readonly instructions?: string; readonly skills?: readonly OpenCodeSkillEntry[]; readonly date?: string; }
export interface AgentSystemApi { get?(input: { readonly agentID: string; readonly location?: { readonly directory: string } }): Promise<any>; }

const isAcpTextSpace = (code: number): boolean =>
  code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0b || code === 0x0c || code === 0x0d || code === 0xa0 || code === 0x1680
  || (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff;
const readAcpTextOpt = (v: unknown, max: number): string | undefined => {
  if (typeof v !== "string") return undefined;
  let start = 0, end = v.length;
  while (start < end && isAcpTextSpace(v.charCodeAt(start))) start++;
  while (end > start && isAcpTextSpace(v.charCodeAt(end - 1))) end--;
  if (start >= end) return undefined;
  return end - start <= max ? (start === 0 && end === v.length ? v : v.slice(start, end)) : v.slice(start, start + max);
};
function readAcpSkillOpts(val: unknown): OpenCodeSkillEntry[] | undefined {
  if (!Array.isArray(val)) return undefined;
  const seen = new Set<string>(), out: OpenCodeSkillEntry[] = [];
  for (const entry of val) {
    const id = readAcpTextOpt((entry as any)?.id, 200);
    if (!id || seen.has(id)) continue;
    seen.add(id); out.push({ id, description: readAcpTextOpt((entry as any)?.description, 4_000) ?? "" });
    if (out.length >= 200) break;
  }
  return out.length > 0 ? out : undefined;
}
function skillEntriesSignature(entries: readonly OpenCodeSkillEntry[]): string {
  return JSON.stringify(entries.map((sk) => [sk.id, sk.description]));
}

export function writeAcpTurnContext(options: unknown, ctx: AcpTurnContext): void {
  if (!options || typeof options !== "object") return;
  const bag = options as Record<string, unknown>;
  for (const [k, v] of [
    [ACP_TURN_CONTEXT_KEYS.agent, readAcpTextOpt(ctx.agent, 200)],
    [ACP_TURN_CONTEXT_KEYS.agentSystem, readAcpTextOpt(ctx.agentSystem, 64_000)],
    [ACP_TURN_CONTEXT_KEYS.instructions, readAcpTextOpt(ctx.instructions, 64_000)],
    [ACP_TURN_CONTEXT_KEYS.skills, readAcpSkillOpts(ctx.skills)],
    [ACP_TURN_CONTEXT_KEYS.date, readAcpTextOpt(ctx.date, 240)],
  ] as const) if (v !== undefined) bag[k] = v;
}

export function readAcpTurnContext(providerOptions: unknown): AcpTurnContext {
  const raw = providerOptions && typeof providerOptions === "object" ? (providerOptions as Record<string, unknown>)[ACP_PROVIDER_ID] : undefined;
  if (!raw || typeof raw !== "object") return {};
  const bag = raw as Record<string, unknown>;
  const agent = readAcpTextOpt(bag[ACP_TURN_CONTEXT_KEYS.agent], 200), agentSystem = readAcpTextOpt(bag[ACP_TURN_CONTEXT_KEYS.agentSystem], 64_000);
  const instructions = readAcpTextOpt(bag[ACP_TURN_CONTEXT_KEYS.instructions], 64_000), skills = readAcpSkillOpts(bag[ACP_TURN_CONTEXT_KEYS.skills]), date = readAcpTextOpt(bag[ACP_TURN_CONTEXT_KEYS.date], 240);
  return { ...(agent ? { agent } : {}), ...(agentSystem ? { agentSystem } : {}), ...(instructions ? { instructions } : {}), ...(skills ? { skills } : {}), ...(date ? { date } : {}) };
}

export const isPromptTextAlreadyContained = (text: string | undefined, container: string | undefined): boolean =>
  Boolean((text ?? "").replace(/\s+/g, " ").trim()) && (container ?? "").replace(/\s+/g, " ").includes((text ?? "").replace(/\s+/g, " ").trim());

const AGENT_SYSTEM_CACHE_MAX = 64;
let agentSystemCacheGeneration = 0;
const agentSystemCaches = new WeakMap<AgentSystemApi, Map<string, { readonly value: string | undefined; readonly gen: number }>>();

/** Invalidates all cached `resolveAgentSystem` entries. */
export function invalidateAgentSystemCache(): void {
  agentSystemCacheGeneration += 1;
}

export async function resolveAgentSystem(agentApi: AgentSystemApi | undefined, agentID: string, cwd?: string): Promise<string | undefined> {
  const id = agentID.trim();
  if (!id || typeof agentApi?.get !== "function") return undefined;
  const key = `${id}\0${cwd ?? ""}`;
  const generation = agentSystemCacheGeneration;
  let perApi = agentSystemCaches.get(agentApi);
  if (perApi) {
    const cached = perApi.get(key);
    if (cached && cached.gen === generation) return cached.value;
  }
  try {
    const res = await agentApi.get({ agentID: id, ...(cwd ? { location: { directory: cwd } } : {}) });
    const entry = res?.data && typeof res.data === "object" ? res.data : res;
    const value = entry && ["primary", "subagent", "all"].includes(entry.mode) && typeof entry.system === "string" && entry.system.trim()
      ? entry.system.trim().slice(0, 64_000)
      : undefined;
    if (generation === agentSystemCacheGeneration) {
      if (!perApi) {
        perApi = new Map();
        agentSystemCaches.set(agentApi, perApi);
      }
      setBoundedMapEntry(perApi, key, { value, gen: generation }, AGENT_SYSTEM_CACHE_MAX);
    }
    return value;
  } catch { return undefined; }
}

const asNum = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const pickNum = (r: Record<string, unknown> | undefined, ...keys: string[]) => keys.map((k) => asNum(r?.[k])).find((v) => v !== undefined);
export function buildUsage(raw?: AcpPromptResult["usage"], activeContextUsed?: number) {
  const r = raw as Record<string, unknown> | undefined;
  const rawInput = pickNum(r, "inputTokens", "input_tokens"), rawOutput = pickNum(r, "outputTokens", "output_tokens");
  const rawTotal = pickNum(r, "totalTokens", "total_tokens"), rawCR = pickNum(r, "cachedReadTokens", "cached_read_tokens"), rawCW = pickNum(r, "cachedWriteTokens", "cached_write_tokens");
  const rawReasoning = pickNum(r, "thoughtTokens", "thought_tokens", "thinkingTokens", "thinking_tokens");
  let inputTotal = rawInput ?? (rawTotal !== undefined && rawOutput !== undefined ? Math.max(0, rawTotal - rawOutput) : undefined);
  let cacheRead = rawCR, cacheWrite = rawCW, noCache: number | undefined;
  const cachedSum = (cacheRead ?? 0) + (cacheWrite ?? 0);
  if (rawInput !== undefined && cachedSum > 0 && (rawInput < cachedSum || (rawTotal !== undefined && rawOutput !== undefined && Math.abs(rawInput + cachedSum + rawOutput - rawTotal) < Math.abs(rawInput + rawOutput - rawTotal)))) {
    noCache = rawInput; inputTotal = rawInput + cachedSum;
  } else if (inputTotal !== undefined) {
    cacheRead = rawCR !== undefined ? Math.min(rawCR, inputTotal) : undefined;
    cacheWrite = rawCW !== undefined ? Math.min(rawCW, Math.max(0, inputTotal - (cacheRead ?? 0))) : undefined;
    noCache = Math.max(0, inputTotal - (cacheRead ?? 0) - (cacheWrite ?? 0));
  }
  const rawInputTotal = inputTotal;
  let reasoning = rawReasoning;
  const foldedOutput = rawOutput !== undefined && reasoning !== undefined && rawOutput < reasoning ? rawOutput + reasoning : undefined;
  let outputTotal = foldedOutput ?? rawOutput ?? reasoning;
  let text = foldedOutput !== undefined ? rawOutput : outputTotal === undefined ? undefined : Math.max(0, outputTotal - (reasoning ?? 0));
  const rawOutputTotal = outputTotal;
  const ctxUsed = typeof activeContextUsed === "number" && Number.isFinite(activeContextUsed) && activeContextUsed > 0 ? Math.round(activeContextUsed) : undefined;
  const scaleCachesInto = (total: number, rawBase: number) => {
    if (cacheRead !== undefined || cacheWrite !== undefined) {
      const scale = total / rawBase;
      cacheRead = cacheRead !== undefined ? Math.min(total, Math.round(cacheRead * scale)) : undefined;
      cacheWrite = cacheWrite !== undefined ? Math.min(Math.max(0, total - (cacheRead ?? 0)), Math.round(cacheWrite * scale)) : undefined;
      noCache = Math.max(0, total - (cacheRead ?? 0) - (cacheWrite ?? 0));
    } else {
      cacheRead = cacheWrite = undefined;
      noCache = total;
    }
  };
  if (ctxUsed !== undefined) {
    if (rawInputTotal !== undefined && rawInputTotal > 0 && rawOutputTotal !== undefined && rawOutputTotal > 0) {
      const scale = ctxUsed / (rawInputTotal + rawOutputTotal);
      outputTotal = Math.min(ctxUsed, Math.round(rawOutputTotal * scale));
      inputTotal = ctxUsed - outputTotal;
      scaleCachesInto(inputTotal, rawInputTotal);
      reasoning = reasoning !== undefined ? Math.min(outputTotal, Math.round(reasoning * (outputTotal / rawOutputTotal))) : undefined;
      text = reasoning !== undefined ? Math.max(0, outputTotal - reasoning) : outputTotal;
    } else if (rawInputTotal !== undefined && rawInputTotal > 0) {
      inputTotal = ctxUsed;
      scaleCachesInto(ctxUsed, rawInputTotal);
    } else if (rawOutputTotal !== undefined && rawOutputTotal > 0) {
      const fits = rawOutputTotal <= ctxUsed;
      inputTotal = fits ? ctxUsed - rawOutputTotal : ctxUsed;
      noCache = inputTotal;
      cacheRead = cacheWrite = undefined;
      if (!fits) { outputTotal = 0; text = 0; reasoning = reasoning !== undefined ? 0 : undefined; }
    } else {
      inputTotal = ctxUsed;
      noCache = ctxUsed;
      cacheRead = cacheWrite = undefined;
    }
  }
  return { inputTokens: { total: inputTotal, noCache, cacheRead, cacheWrite }, outputTokens: { total: outputTotal, text, reasoning } };
}

/** Converts raw ACP prompt usage into `TokenUsage.Info` counts, or `undefined` when ACP omitted all usage fields. */
export function buildTokenUsage(raw?: AcpPromptResult["usage"]): { readonly input: number; readonly output: number; readonly reasoning: number; readonly cache: { readonly read: number; readonly write: number } } | undefined {
  const usage = buildUsage(raw), { noCache, cacheRead, cacheWrite } = usage.inputTokens, { text, reasoning } = usage.outputTokens;
  if (noCache === undefined && cacheRead === undefined && cacheWrite === undefined && text === undefined && reasoning === undefined) return undefined;
  return { input: noCache ?? 0, output: text ?? 0, reasoning: reasoning ?? 0, cache: { read: cacheRead ?? 0, write: cacheWrite ?? 0 } };
}

const SUBAGENT_BG_RESULT_RE = /<background-result\b([^>]*)>[\s\S]*?<\/background-result>/g;
const BG_ATTR_RE = /\b([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const isDefaultSessionTitle = (t: string) => /^(?:\(?untitled\)?|(?:new|child)\s+session(?:\s*-\s*\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)?)$/i.test(t.trim());

function parseBgAttrs(attrText: string): { kind?: string; sessionID?: string; state?: string; description?: string } {
  const out: Record<string, string> = {};
  BG_ATTR_RE.lastIndex = 0;
  for (const m of attrText.matchAll(BG_ATTR_RE)) out[m[1]] = (m[2] ?? m[3] ?? "").trim();
  return out;
}

const msgText = (msg: any) => typeof msg?.content === "string" ? msg.content.trim()
  : Array.isArray(msg?.content) ? msg.content.flatMap((p: any) => (p?.type === "text" && typeof p.text === "string" ? [p.text] : [])).join("\n").trim() : "";
const SYSTEM_UPDATE_BLOCK_RE = /<system-update\b[^>]*>[\s\S]*?<\/system-update>/gi;
const stripSystemUpdateBlocks = (text: string) => text.replace(SYSTEM_UPDATE_BLOCK_RE, "").trim();

function matchesPendingCommandPrompt(prompt: readonly any[], commandText: string): boolean {
  const trailing = extractTrailingUserMessages(prompt);
  if (trailing.length === 0) return false;
  if (trailing.map(msgText).join("\n").trim() === commandText || msgText(trailing[trailing.length - 1]) === commandText) return true;
  const lastContent = trailing[trailing.length - 1]?.content;
  if (!Array.isArray(lastContent)) return false;
  const parts = lastContent.filter((p: any) => p != null && !(p?.type === "text" && typeof p.text === "string" && !p.text.trim()));
  if (parts.length < 2 || !parts.every((p: any) => p?.type === "text" && typeof p.text === "string")) return false;
  const texts = parts.map((p: any) => p.text.trim());
  return texts[texts.length - 1] === commandText && texts.slice(0, -1).every((t: string) => /^<system-update\b[\s\S]*<\/system-update>$/i.test(t));
}

function inspectBackgroundOnlyPrompt(prompt: readonly any[], trailing = extractTrailingUserMessages(prompt)) {
  if (trailing.length === 0) return { isBackgroundOnly: false, childIds: [] as string[], hasNonCompleted: false, rawBlocks: [] as string[] };
  const childIds: string[] = [], rawBlocks: string[] = [];
  let hasNonCompleted = false, hasOther = false;
  const scan = (txt: string) => {
    const rem = txt.replace(SUBAGENT_BG_RESULT_RE, (full, attrsText: string) => {
      const a = parseBgAttrs(attrsText ?? "");
      if (a.kind !== "subagent" || !a.sessionID) { hasOther = true; return full; }
      childIds.push(a.sessionID); rawBlocks.push(full);
      if (a.state !== "completed") hasNonCompleted = true;
      return "";
    });
    if (stripSystemUpdateBlocks(rem)) hasOther = true;
  };
  for (const m of trailing) {
    if (typeof m?.content === "string") scan(m.content);
    else if (!Array.isArray(m?.content)) hasOther = true;
    else for (const p of m.content) if (p?.type === "text" && typeof p.text === "string") scan(p.text); else if (p) hasOther = true;
  }
  return { isBackgroundOnly: !hasOther && rawBlocks.length > 0 && childIds.length > 0, childIds: [...new Set(childIds)], hasNonCompleted, rawBlocks };
}

const OPENCODE_SESSION_ID_RE = /^ses_[A-Za-z0-9]{20,32}$/;

function formatTaskLinkBullets(
  tasks: ReadonlyArray<{ readonly sessionID?: string; readonly agent?: string; readonly description?: string }>,
  totalCount: number,
): string[] {
  const items = tasks.flatMap((task) => {
    if (typeof task.sessionID === "string" && OPENCODE_SESSION_ID_RE.test(task.sessionID)) return [`> - \`${task.sessionID}\``];
    const rawTitle = typeof task.description === "string" && task.description.trim() ? task.description : task.agent;
    const collapsed = typeof rawTitle === "string" ? rawTitle.replace(/\s+/g, " ").trim() : "";
    if (!collapsed) return [];
    const chars = Array.from(collapsed);
    const safeTitle = (chars.length > 60 ? `${chars.slice(0, 59).join("")}…` : collapsed).replace(/([\\`*_[\]<>#~|!$])/g, "\\$1");
    return [`> - ${safeTitle}`];
  });
  if (items.length === 0) return [];
  const visible = items.slice(0, 5);
  if (totalCount > visible.length) visible.push(`> - + ${totalCount - visible.length} more`);
  return visible;
}

function formatTaskBullets(
  header: string,
  tasks: ReadonlyArray<{ readonly sessionID?: string; readonly agent?: string; readonly description?: string }>,
  totalCount = tasks.length,
): string {
  const bullets = formatTaskLinkBullets(tasks, totalCount);
  return bullets.length > 0 ? [header, ">", ...bullets].join("\n") : header;
}

function formatSubagentBatchWaitingStatus(
  finished: number,
  remainingCount: number,
  runningTasks: ReadonlyArray<{ readonly sessionID?: string; readonly agent?: string; readonly description?: string }>,
): string {
  return formatTaskBullets(`> **Background tasks** · \`${finished} done\` · \`${remainingCount} running\``, runningTasks, remainingCount);
}

const RESTART_RESUME_NOTICE_PREFIX = "The server restarted while you were working";
const RELOAD_RESUME_NOTICE_TEXT = "[OpenCode plugin reloaded; continue from where you left off.]";

function isRestartOrReloadResumePrompt(prompt: readonly any[], trailing = extractTrailingUserMessages(prompt)): boolean {
  if (trailing.length === 0) return false;
  let found = false;
  for (const m of trailing) {
    if (Array.isArray(m?.content) && m.content.some((p: any) => p?.type !== "text")) return false;
    const raw = msgText(m);
    if (raw.includes("<background-result")) return false;
    const stripped = stripSystemUpdateBlocks(raw).trim();
    if (!stripped) continue;
    if (stripped.startsWith(RESTART_RESUME_NOTICE_PREFIX) || stripped === RELOAD_RESUME_NOTICE_TEXT) found = true;
    else return false;
  }
  return found;
}

function formatSubagentRestartWaitingStatus(
  tasks: ReadonlyArray<{ readonly sessionID?: string; readonly description?: string }>,
): string {
  return formatTaskBullets(`> **${tasks.length === 1 ? "Background task" : "Background tasks"}** · \`${tasks.length} running\``, tasks);
}

const SUPPRESSED_BG_META = {
  reload: ["resuming", "Interrupted by a plugin reload or server restart; resuming automatically."],
  active: ["running", "Still running in the background."],
  cancelled: ["cancelled", "Cancelled earlier."],
  duplicate: ["already shown", "Update was already shown above."],
} as const;

function formatSuppressedBackgroundStatus(
  reason: "reload" | "active" | "cancelled" | "duplicate" | undefined,
  suppressedTasks: ReadonlyArray<{ readonly sessionID?: string; readonly agent?: string; readonly description?: string }> = [],
): string {
  const [badge, detail] = SUPPRESSED_BG_META[reason ?? "duplicate"];
  const label = suppressedTasks.length > 1 ? "Background tasks" : "Background task";
  return formatTaskBullets(`> **${label}** · \`${badge}\`\n> ${detail}`, suppressedTasks);
}

function filterSettledBackgroundPrompt(
  prompt: readonly any[],
  broker?: SubagentBroker,
  priorSuppressed?: ReadonlyMap<string, number>,
): {
  readonly suppressTurn: boolean;
  readonly suppressedReason?: "reload" | "active" | "cancelled" | "duplicate";
  readonly prompt: readonly any[];
  readonly nextSuppressedCounts: ReadonlyMap<string, number>;
  readonly suppressedTasks: ReadonlyArray<{ readonly sessionID: string; readonly description?: string }>;
} {
  const isPromptArray = Array.isArray(prompt);
  const trailing = isPromptArray ? extractTrailingUserMessages(prompt) : [];
  const trailingSet = new Set<any>(trailing);
  const ids: string[] = [];
  const cancelledIds = new Set<string>();
  const lastTerminalIdx = new Map<string, number>();
  const cancelledIndices = new Map<string, number[]>();
  let scanIdx = 0;
  for (const m of trailing) {
    const scan = (text: string) => {
      SUBAGENT_BG_RESULT_RE.lastIndex = 0;
      for (const match of text.matchAll(SUBAGENT_BG_RESULT_RE)) {
        const a = parseBgAttrs(match[1] ?? "");
        if (a.kind !== "subagent" || !a.sessionID) continue;
        ids.push(a.sessionID);
        if (a.state === "cancelled") {
          cancelledIds.add(a.sessionID);
          const arr = cancelledIndices.get(a.sessionID) ?? [];
          arr.push(scanIdx);
          cancelledIndices.set(a.sessionID, arr);
        } else if (a.state === "completed" || a.state === "error") {
          lastTerminalIdx.set(a.sessionID, scanIdx);
        }
        scanIdx += 1;
      }
    };
    if (typeof m?.content === "string") scan(m.content);
    else if (Array.isArray(m?.content)) for (const p of m.content) if (p?.type === "text" && typeof p.text === "string" && p.text) scan(p.text);
  }
  let hasSupersededCancelled = false;
  for (const [sid, termIdx] of lastTerminalIdx) {
    if ((cancelledIndices.get(sid) ?? []).some((idx) => idx < termIdx)) { hasSupersededCancelled = true; break; }
  }
  const hasPrior = Boolean(priorSuppressed && priorSuppressed.size > 0);
  if (ids.length === 0 && !hasPrior && !hasSupersededCancelled) return { suppressTurn: false, prompt, nextSuppressedCounts: new Map(), suppressedTasks: [] };
  const settled = broker && ids.length > 0 ? broker.consumeSettledChildIds([...new Set(ids)]) : new Set<string>();
  const suppressedCancelled = new Set<string>();
  const suppressedCancelledReasons = new Map<string, "reload" | "active" | "cancelled">();
  if (broker && cancelledIds.size > 0) {
    for (const id of cancelledIds) {
      if (settled.has(id)) continue;
      const reason = broker.cancelledNoticeSuppressionReason(id);
      if (reason) { suppressedCancelledReasons.set(id, reason); suppressedCancelled.add(id); }
    }
  }
  if (settled.size === 0 && suppressedCancelled.size === 0 && !hasPrior && !hasSupersededCancelled) return { suppressTurn: false, prompt, nextSuppressedCounts: new Map(), suppressedTasks: [] };

  const remainingQuota = new Map(priorSuppressed ?? []);
  const nextCounts = new Map<string, number>();
  const suppressedTasks: Array<{ readonly sessionID: string; readonly description?: string }> = [];
  const suppressedTaskIds = new Set<string>();
  const recordSuppressedTask = (sessionID: string, description?: string) => {
    if (suppressedTaskIds.has(sessionID)) return;
    suppressedTaskIds.add(sessionID);
    suppressedTasks.push({ sessionID, ...(description ? { description } : {}) });
  };
  let strippedInTrailing = false;
  let hasRemainingTrailing = false;
  let sawReload = false;
  let sawActive = false;
  let sawCancelled = false;
  let replaceIdx = 0;
  const suppress = (sessionID: string, description: string | undefined, k: string, isTrailing: boolean, reason?: "reload" | "active" | "cancelled"): string => {
    nextCounts.set(k, (nextCounts.get(k) ?? 0) + 1);
    if (isTrailing) { strippedInTrailing = true; recordSuppressedTask(sessionID, description); }
    if (reason === "reload") sawReload = true;
    else if (reason === "active") sawActive = true;
    else if (reason === "cancelled") sawCancelled = true;
    return "";
  };
  const replaceBlocks = (text: string, isTrailing: boolean): string => {
    SUBAGENT_BG_RESULT_RE.lastIndex = 0;
    return text.replace(SUBAGENT_BG_RESULT_RE, (full: string, attrText: string) => {
      const a = parseBgAttrs(attrText ?? "");
      if (a.kind !== "subagent" || !a.sessionID) return full;
      const sid = a.sessionID, currentReplaceIdx = isTrailing ? replaceIdx++ : -1;
      const k = `${sid}:${a.state ?? ""}`;
      const q = remainingQuota.get(k) ?? 0;
      if (q > 0) {
        remainingQuota.set(k, q - 1);
        return suppress(sid, a.description, k, isTrailing);
      }
      if (isTrailing && a.state === "cancelled" && (lastTerminalIdx.get(sid) ?? -1) > currentReplaceIdx) {
        return suppress(sid, a.description, k, true, "cancelled");
      }
      if (isTrailing && (settled.has(sid) || (a.state === "cancelled" && suppressedCancelled.has(sid)))) {
        const reason = a.state === "cancelled" && suppressedCancelled.has(sid) ? suppressedCancelledReasons.get(sid) ?? "cancelled" : undefined;
        return suppress(sid, a.description, k, true, reason);
      }
      return full;
    });
  };

  const filtered = isPromptArray ? prompt.map((msg) => {
    if (msg?.role !== "user") return msg;
    const isTrailing = trailingSet.has(msg);
    if (typeof msg?.content === "string") {
      const cleaned = replaceBlocks(msg.content, isTrailing).trim();
      if (isTrailing && stripSystemUpdateBlocks(cleaned)) hasRemainingTrailing = true;
      return { ...msg, content: cleaned };
    }
    if (Array.isArray(msg?.content)) {
      const nextContent: any[] = [];
      for (const part of msg.content) {
        if (part?.type === "text" && typeof part.text === "string") {
          const cleaned = replaceBlocks(part.text, isTrailing).trim();
          if (cleaned) {
            if (isTrailing && stripSystemUpdateBlocks(cleaned)) hasRemainingTrailing = true;
            nextContent.push({ ...part, text: cleaned });
          }
        } else if (part) {
          if (isTrailing) hasRemainingTrailing = true;
          nextContent.push(part);
        }
      }
      return { ...msg, content: nextContent };
    }
    if (isTrailing) hasRemainingTrailing = true;
    return msg;
  }) : prompt;

  while (nextCounts.size > SUPPRESSED_BG_MAX) {
    const oldest = nextCounts.keys().next().value;
    if (oldest === undefined) break;
    nextCounts.delete(oldest);
  }
  const suppressTurn = strippedInTrailing && !hasRemainingTrailing;
  const suppressedReason = suppressTurn
    ? (sawReload ? "reload" : sawActive ? "active" : sawCancelled ? "cancelled" : "duplicate")
    : undefined;
  return {
    suppressTurn,
    ...(suppressedReason ? { suppressedReason } : {}),
    prompt: filtered,
    nextSuppressedCounts: nextCounts,
    suppressedTasks,
  };
}

function mergeDiscoveredCatalog(live: readonly AcpDiscoveredModel[], saved: readonly AcpDiscoveredModel[], limits?: ReadonlyMap<string, number>): readonly AcpDiscoveredModel[] {
  const savedById = new Map<string, AcpDiscoveredModel>(saved.map((m) => [m.id, m] as const)), liveIds = new Set(live.map((m) => m.id));
  const toEntry = (m: AcpDiscoveredModel, limit: number | undefined, deprecated?: boolean): AcpDiscoveredModel => ({
    id: m.id, name: m.name, ...(m.family ? { family: m.family } : {}), variants: m.variants,
    defaultAcpModelId: m.defaultAcpModelId, ...(limit ? { contextLimit: limit } : {}), ...(deprecated ? { deprecated: true } : {}),
  });
  return [
    ...live.map((m) => toEntry(m, m.contextLimit ?? limits?.get(m.id) ?? savedById.get(m.id)?.contextLimit)),
    ...[...savedById.entries()].filter(([id]) => !liveIds.has(id)).map(([id, prev]) => toEntry(prev, limits?.get(id) ?? prev.contextLimit, true)),
  ];
}

function parseStoredCatalog(raw: unknown) {
  const models: AcpDiscoveredModel[] = [], probed = new Map<string, readonly string[]>(), contextLimits = new Map<string, number>();
  if (!raw || typeof raw !== "object") return { models, probed, contextLimits, updatedAt: undefined as number | undefined };
  const isArr = Array.isArray(raw), rec = raw as Record<string, unknown>;
  const updatedAt = !isArr && typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) && rec.updatedAt > 0 ? Math.trunc(rec.updatedAt) : undefined;
  if (!isArr && rec.contextLimits && typeof rec.contextLimits === "object") {
    for (const [id, v] of Object.entries(rec.contextLimits as Record<string, unknown>)) if (posInt(v) > 0) contextLimits.set(id, posInt(v));
  }
  for (const item of isArr ? (raw as readonly unknown[]) : Array.isArray(rec.models) ? rec.models : []) {
    if (!item || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    if (typeof m.id !== "string" || !m.id.trim() || typeof m.name !== "string" || typeof m.defaultAcpModelId !== "string") continue;
    const variants = (Array.isArray(m.variants) ? m.variants : [])
      .filter((v): v is { id: string; acpModelId: string; thoughtLevel?: string } => Boolean(v && typeof v === "object" && typeof (v as any).id === "string" && typeof (v as any).acpModelId === "string"))
      .map((v) => ({ id: v.id, acpModelId: v.acpModelId, ...(typeof v.thoughtLevel === "string" ? { thoughtLevel: v.thoughtLevel } : {}) }));
    const storedLimit = posInt(m.contextLimit);
    if (storedLimit > 0 && !contextLimits.has(m.id)) contextLimits.set(m.id, storedLimit);
    const itemLimit = storedLimit > 0 ? storedLimit : contextLimits.get(m.id);
    models.push({ id: m.id, name: m.name, ...(typeof m.family === "string" ? { family: m.family } : {}), variants, defaultAcpModelId: m.defaultAcpModelId, ...(itemLimit ? { contextLimit: itemLimit } : {}), ...(m.deprecated === true ? { deprecated: true } : {}) });
  }
  if (!isArr && rec.probed && typeof rec.probed === "object") {
    for (const [id, levels] of Object.entries(rec.probed as Record<string, unknown>)) if (Array.isArray(levels)) probed.set(id, levels.filter((l): l is string => typeof l === "string" && Boolean(l.trim())));
  }
  return { models, probed, contextLimits, updatedAt };
}

const hasLiveModelSource = (src: { readonly models?: unknown; readonly configOptions?: unknown } | undefined) =>
  (Array.isArray((src?.models as any)?.availableModels) && (src!.models as any).availableModels.length > 0) ||
  (Array.isArray(src?.configOptions) && (src!.configOptions as readonly any[]).some((c) => c?.id === "model" && Array.isArray(c?.options) && c.options.length > 0));
const extractAccountTier = (res: any): string | undefined => {
  const raw = res?._meta?.antigravity?.tier?.name;
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
};

const connectionKey = (conn: unknown) => {
  if (!conn || typeof conn !== "object") return "";
  const i = conn as Record<string, unknown>, parts = ["type", "id", "name", "label", "method"].map((k) => (typeof i[k] === "string" ? (i[k] as string) : ""));
  return parts.some(Boolean) ? parts.join("|") : "";
};
const catalogConnStorageKey = (key: string) => `${KEY_PREFIX.catalogConn}${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;

const DUPLICATE_METHOD_LABELS = new Map<string, string>([
  ["oauth-personal", "Google login (personal, Work, or Enterprise)"], ["agent-platform", "Vertex AI / Agent Platform"],
]);
const PERMISSION_WT_ACTIONS = new Map<string, string>([["remove", "edit"], ["list", "read"], ["create", "antigravity.opencode_worktree"], ["session_move", "antigravity.opencode_session_move"]]);
const PERMISSION_KIND_ACTIONS = new Map<string, string>([["read", "read"], ["search", "read"], ["edit", "edit"], ["delete", "edit"], ["move", "edit"], ["execute", "shell"], ["fetch", "webfetch"]]);
const methodLabel = (id: string) => DUPLICATE_METHOD_LABELS.get(normalizeAcpAuthMethod(id)) ?? id;

function raceAbortWithSignal<T>(promise: Promise<T>, signal?: AbortSignal, useSignalReason = false): Promise<T> {
  if (!signal) return promise;
  const reason = () => (useSignalReason ? abortError(signal) : new Error("Aborted"));
  if (signal.aborted) return Promise.reject(reason());
  return new Promise<T>((res, rej) => { const onA = () => rej(reason()); signal.addEventListener("abort", onA, { once: true }); promise.then((v) => { signal.removeEventListener("abort", onA); res(v); }, (e) => { signal.removeEventListener("abort", onA); rej(e); }); });
}

type AbortableRaceOutcome<T> = { readonly status: "fulfilled"; readonly value: T } | { readonly status: "rejected"; readonly error: unknown } | { readonly status: "timeout" | "aborted" };

function awaitAbortableRace<T>(promise: Promise<T> | undefined, signal: AbortSignal | undefined, timeoutMs?: number): Promise<AbortableRaceOutcome<T>> {
  if (signal?.aborted) return Promise.resolve({ status: "aborted" });
  return new Promise<AbortableRaceOutcome<T>>((resolve) => {
    let done = false, timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => finish({ status: "aborted" });
    const finish = (outcome: AbortableRaceOutcome<T>) => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    if (timeoutMs !== undefined) { timer = setTimeout(() => finish({ status: "timeout" }), timeoutMs); timer.unref?.(); }
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) { finish({ status: "aborted" }); return; }
    promise?.then((value) => finish({ status: "fulfilled", value }), (error: unknown) => finish({ status: "rejected", error }));
  });
}

const SESSION_NOT_FOUND_RE = /\bnot\s*found\b|does\s+not\s+exist|no\s+such\s+session|unknown\s+session|\b404\b/i;
const isHttpNotFoundStatus = (value: unknown): boolean => value === 404 || value === "404";

const isSessionNotFoundError = (err: unknown): boolean => {
  if (!err || typeof err !== "object") return typeof err === "string" && SESSION_NOT_FOUND_RE.test(err);
  const rec = err as Record<string, unknown>;
  if (
    isHttpNotFoundStatus(rec.status) || isHttpNotFoundStatus(rec.statusCode) || isHttpNotFoundStatus(rec.code)
    || isHttpNotFoundStatus(rec.acpCode) || rec.code === "NOT_FOUND" || rec._tag === "SessionNotFoundError"
    || rec._tag === "Session.NotFoundError" || rec.name === "SessionNotFoundError"
  ) return true;
  const msg = err instanceof Error ? err.message : typeof rec.message === "string" ? rec.message : String(err ?? "");
  return SESSION_NOT_FOUND_RE.test(msg);
};
const PLUGIN_RELOADING_NOTICE = "> **Antigravity** · `reloading`\n> Plugin is reloading; this session will resume automatically.";
const PLUGIN_RELOADED_NOTICE = "> **Antigravity** · `reloaded`\n> Plugin reloaded. Send a new message to continue.";
const PLUGIN_UNLOADED_NOTICE = "> **Antigravity** · `stopped`\n> Plugin unloaded; this session stopped.";
const RELOAD_NOTICE_TEXTS = new Set([
  PLUGIN_RELOADING_NOTICE,
  PLUGIN_RELOADED_NOTICE,
  "Plugin reloading; Antigravity session will resume automatically.",
  "Antigravity plugin reloaded. Send a new message to continue.",
]);
const isPostSaveTurnActivity = (msg: unknown, savedAt: number): boolean => {
  if (!msg || typeof msg !== "object") return false;
  const rec = msg as Record<string, unknown>;
  const time = rec.time && typeof rec.time === "object" ? (rec.time as Record<string, unknown>) : undefined;
  if (typeof time?.created !== "number" || !Number.isFinite(time.created) || time.created <= savedAt) return false;
  if (rec.type === "user") return true;
  if (rec.type === "assistant") {
    if (Array.isArray(rec.content) && rec.content.length > 0) {
      let hasToolCall = false;
      const texts: string[] = [];
      for (const part of rec.content) {
        if (!part || typeof part !== "object") continue;
        const p = part as Record<string, unknown>;
        if (p.type === "tool-call" || p.type === "tool_call" || p.type === "tool") { hasToolCall = true; break; }
        if (typeof p.text === "string") texts.push(p.text);
      }
      if (!hasToolCall && RELOAD_NOTICE_TEXTS.has(texts.join("").trim())) return false;
    } else if (typeof rec.text === "string" && RELOAD_NOTICE_TEXTS.has(rec.text.trim())) return false;
    return true;
  }
  if (rec.type === "synthetic") {
    if (rec.description === "opencode-agy-client reload resume") return true;
    if (typeof rec.text === "string" && (rec.text.includes("The server restarted while you were working") || rec.text.includes("[OpenCode plugin reloaded;"))) return true;
  }
  return false;
};
export function formatDuplicateConnectionsWarning(
  groups: readonly { readonly methodID: string; readonly entries: readonly { readonly label: string; readonly active: boolean }[] }[],
): string | undefined {
  const dupGroups = groups.filter((g) => g.entries.length >= 2);
  if (dupGroups.length === 0) return undefined;
  const q = (label: string) => JSON.stringify(scrubSecrets(label).replace(/\s+/g, " ").trim());
  const describeGroup = (g: (typeof dupGroups)[number]) => {
    const active = g.entries.find((e) => e.active);
    const unused = g.entries.filter((e) => !e.active);
    if (active && unused.length === 1) return { detail: `${q(active.label)} active, ${q(unused[0].label)} unused`, removeTarget: q(unused[0].label) };
    if (active && unused.length > 1) return { detail: `${q(active.label)} active; unused: ${unused.map((e) => q(e.label)).join(", ")}`, removeTarget: "unused accounts" };
    return { detail: g.entries.map((e) => q(e.label)).join(", "), removeTarget: "extra accounts" };
  };
  if (dupGroups.length === 1) {
    const g = dupGroups[0], { detail, removeTarget } = describeGroup(g);
    return scrubSecrets(`Duplicate ${methodLabel(g.methodID)} accounts found (${detail}). Remove ${removeTarget} in Provider settings or with /connect.`);
  }
  const parts = dupGroups.map((g) => `${methodLabel(g.methodID)} (${describeGroup(g).detail})`);
  return scrubSecrets(`Duplicate accounts found: ${parts.join("; ")}. Remove extra accounts in Provider settings or with /connect.`);
}

function normalizeKnownAcpSessionIds(items: readonly unknown[], exclude?: string): string[] {
  const seen = new Set<string>();
  return items.flatMap((item) => {
    if (typeof item !== "string") return [];
    const id = item.trim();
    if (!id || id === exclude || seen.has(id)) return [];
    seen.add(id);
    return [id];
  });
}

export class AgySessionBridge {
  private sessions = new Map<string, BridgeSession>();
  private catalog: readonly AcpDiscoveredModel[] = [];
  private cooldownsByBucket = new Map<CooldownBucket, CooldownEntry>();
  private quotaRecoveryProbeByBucket = new Map<QuotaBucket, Promise<void>>();
  private tosDisabledState?: { readonly identity: string; readonly reason: string };
  private authStatusReported = false;
  private orphanSweepPromise?: Promise<void>;
  private orphanSweepTimer?: ReturnType<typeof setTimeout>;
  private lastEmittedBlockKey = "none||";
  private lastAuthIdentity?: string;
  private authGeneration = 0;
  private cachedAuth?: { readonly value: ResolvedBridgeAuth; readonly at: number };
  private cooldownLoadPromise?: Promise<void>;
  private cooldownLoadIdentity?: string;
  private persistedCooldownIdentity?: string;
  private disposed = false;
  private activeProcs = new Set<AcpProcess>();
  private intentionallyDisposed = new WeakSet<AcpProcess>();
  private reaperTimer?: ReturnType<typeof setInterval>;
  private pendingCommandReplies = new Map<string, { readonly commandText: string; readonly reply: string }>();
  private readonly recentAutoTitles = new Map<string, number>();
  private readonly recentUserRenames = new Map<string, string>();
  private pendingForms = new Map<string, { readonly sessionID: string; readonly formID: string; readonly resolveAccept: (raw: Record<string, unknown>) => void; readonly resolveCancel: () => void; readonly cleanup: () => void }>();
  private codeModeWarning?: string;
  private skillBridgeWarning?: string;
  private worktreeBridgeWarning?: string;
  private subagentWarning?: string;
  private quotaBridgeInfo: QuotaBridgeStatusInfo = { enabled: true, active: false };
  private startupWarnings: Array<{ readonly category: string; readonly message: string }> = [];
  private duplicateConnectionWarning?: string;
  private duplicateConnectionWarningInFlight?: Promise<string | undefined>;
  private forwardedMcpNames: string[] = [];
  private lastKnownCommandCount?: number;
  private lastAuthSummary?: { readonly method?: string; readonly source: ResolvedBridgeAuth["source"]; readonly connectionLabel?: string; readonly warning?: string; readonly apiKeyFingerprint?: string };
  private activeSourceConnection: unknown = undefined;
  private lastKnownAgyVersion?: string;
  private lastKnownAccountTier?: string;
  private probedThoughtLevels = new Map<string, readonly string[]>();
  private readonly probedDefaultThoughtLevels = new Map<string, string>();
  private contextLimitsByModel = new Map<string, number>();
  private catalogHydratedFromSource = false;
  private catalogUpdatedAt?: number;
  private catalogWriteChain: Promise<void> = Promise.resolve();
  private catalogProbePromise?: Promise<AgyProbeOutcome>;
  private catalogProbeAbort?: AbortController;
  private catalogProbeAuthIdentity?: string;
  private catalogProbeConnectionKey?: string;
  private staleCatalogProbeTimer?: ReturnType<typeof setTimeout>;
  private pendingCatalogReprobe = false;
  private warmProc?: WarmProcEntry;
  private btwWarmProc?: BtwWarmProcEntry;
  private cachedBinaryDiagnostic?: { diagnostic: AgyBinaryDiagnostic; at: number };
  private binaryDiagnosticPromise?: Promise<AgyBinaryDiagnostic>;
  private skillCatalogGeneration = 0;
  private readonly pendingTeardowns = new Set<Promise<void>>();
  private readonly teardownProcs = new Set<AcpProcess>();
  private catalogAppliedSnapshot?: string;
  private catalogReloadChain: Promise<void> = Promise.resolve();
  private readonly connectionCatalogCache = new Map<string, readonly AcpDiscoveredModel[]>();
  private lastSessionCatalogSource?: { readonly models?: unknown; readonly configOptions?: unknown };
  private lastCatalogSourceSignature?: string;
  private lastCatalogSourceConnKey?: string;
  private lastCatalogSourceSyncedAt?: number;
  private pendingPermissions = new Map<symbol, { readonly sessionID: string; readonly acpPermissionId: string; readonly cancel: () => void }>();
  private readonly manualOpenCodeSkillsCache = new Map<string, { readonly value: boolean; readonly at: number; readonly gen: number }>();
  private readonly pendingForks = new Map<string, Promise<void>>();
  private readonly sessionResetEpochs = new Map<string, number>();
  private readonly deletedSessionIds = new Set<string>();
  private readonly explicitlyCancelledIds = new Set<string>();
  private readonly shutdownInterruptedIds = new Set<string>();
  private readonly btwChains = new Map<string, Promise<void>>();
  private readonly btwQueuedCounts = new Map<string, number>();
  private disposedForShutdown = false;
  private persistedInterruptedIds = new Set<string>();
  private storedInterruptedTurnIdsByKey = new Map<string, Set<string>>();
  private loadedInterruptedTurnKeys = new Set<string>();
  private persistedInterruptedReason: "reload" | "shutdown" = "reload";
  private interruptedTurnsPersistenceChain: Promise<void> = Promise.resolve();
  private integrationMigrationMigrated?: boolean;
  private codeModeRuntimePrewarmed = false;
  private resumeChain: Promise<void> = Promise.resolve();
  private lateResumeCallback?: () => void;
  private bridgeOptions: AgyBridgeOptions;
  private codeModeEnabled: boolean;
  private skillsEnabled: boolean;
  private worktreesEnabled: boolean;
  private codeModeHost?: CodeModeHost;
  private skillBridgeHost?: SkillBridgeHost;
  private worktreeBridgeHost?: WorktreeBridgeHost;
  private readonly locationKey: string;
  private readonly interruptedTurnsKey: string;
  private readonly isDefaultCwdTemp: boolean;
  private readonly resolveSessionProviderID?: (sessionID: string) => Promise<string | undefined>;
  private readonly disposeAbort = new AbortController();
  private readonly cancelSettleTimeoutMs: number;
  private disposePromise?: Promise<void>;
  private createProcFn: (options: AcpProcessOptions) => AcpProcess;
  private readonly resolveBinaryDiagnosticFn: () => AgyBinaryDiagnostic;
  private readonly resolveCodeModeRuntimeFn: () => CodeModeRuntimeDiagnostic;
  private readonly hasInjectedResolveCodeModeRuntimeDiagnostic: boolean;
  private cachedCodeModeRuntimeDiagnostic?: { readonly diagnostic: CodeModeRuntimeDiagnostic; readonly at: number };
  private codeModeRuntimeDiagnosticPromise?: Promise<void>;

  constructor(
    private readonly ctx: BridgeContext,
    private readonly defaultCwd: string,
    options?: AgyBridgeOptions & { readonly createProc?: (options: AcpProcessOptions) => AcpProcess },
  ) {
    this.bridgeOptions = options ?? {};
    this.bridgeOptions.subagentBroker?.setOnParentRunsDrained?.((parentSessionID) => { this.notifySubagentRunsDrained(parentSessionID); });
    this.isDefaultCwdTemp = isTempDirectory(defaultCwd);
    this.locationKey = handoverLocationKey(defaultCwd);
    this.interruptedTurnsKey = `${INTERRUPTED_TURNS_STORAGE_KEY}:${createHash("sha256").update(this.locationKey).digest("hex").slice(0, 16)}`;
    flushDeferredShutdownTurns(this.locationKey);
    const { activeBridges } = getReloadCoordinator();
    let liveSet = activeBridges.get(this.locationKey);
    if (!liveSet) { liveSet = new Set(); activeBridges.set(this.locationKey, liveSet); }
    this.lateResumeCallback = () => { if (!this.disposed) void this.scheduleResumeInterruptedTurns(); };
    liveSet.add(this.lateResumeCallback);
    this.resolveSessionProviderID = options?.resolveSessionProviderID;
    this.cancelSettleTimeoutMs = typeof options?.cancelSettleTimeoutMs === "number" && Number.isFinite(options.cancelSettleTimeoutMs) && options.cancelSettleTimeoutMs > 0
      ? options.cancelSettleTimeoutMs
      : 3_000;
    this.codeModeEnabled = normalizeCodeModeOptions(options?.codeMode).enabled;
    this.skillsEnabled = options?.skills !== false;
    this.worktreesEnabled = options?.worktrees !== false;
    if (this.codeModeEnabled) this.ensureCodeModeHost();
    if (this.skillsEnabled) this.ensureSkillBridgeHost();
    if (this.worktreesEnabled) this.ensureWorktreeBridgeHost();
    this.subagentWarning = options?.subagentWarning;
    this.createProcFn = options?.createProc ?? ((opts) => new AcpProcess(opts));
    this.resolveBinaryDiagnosticFn = () => resolveAgyBinaryDiagnostic();
    if (!options?.resolveBinaryDiagnostic) void this.resolveBinaryDiagnosticAsync().catch(() => {});
    this.resolveCodeModeRuntimeFn = options?.resolveCodeModeRuntimeDiagnostic ?? (() => resolveCodeModeRuntimeDiagnostic());
    this.hasInjectedResolveCodeModeRuntimeDiagnostic = options?.resolveCodeModeRuntimeDiagnostic !== undefined;
    if (options?.disableHandover !== true) this.adoptHandoverProcesses();
  }

  private syncReaperTimer(): void {
    if (!this.disposed && (this.sessions.size > 0 || this.activeProcs.size > 0)) {
      if (!this.reaperTimer) {
        this.reaperTimer = setInterval(() => void this.reapIdleSessions(), Math.min(SESSION_IDLE_TIMEOUT_MS, 60_000));
        this.reaperTimer.unref?.();
      }
    } else if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = undefined;
    }
  }
  private addActiveProc(proc: AcpProcess): void { this.activeProcs.add(proc); this.syncReaperTimer(); }
  private deleteActiveProc(proc: AcpProcess): void { this.activeProcs.delete(proc); this.syncReaperTimer(); }

  private storeGet = <T = unknown>(key: string): Promise<T | undefined> => this.ctx.storage.get(key).catch(() => undefined);
  private storeSet = (key: string, val: unknown): Promise<void> => this.ctx.storage.set(key, val).catch(() => {});
  private storeDel = (key: string): Promise<void> => this.ctx.storage.remove(key).catch(() => {});
  private clearSessionKeys = (sid: string, prefixes: readonly string[]) => Promise.allSettled(prefixes.map((p) => this.storeDel(`${p}${sid}`)));
  private async withSessionLock<T>(s: BridgeSession, fn: () => Promise<T>): Promise<T> {
    let out!: T;
    const lock = fn().then((v) => { out = v; }).finally(() => { if (s.startLock === lock) s.startLock = undefined; });
    await (s.startLock = lock);
    return out;
  }

  private ensureCodeModeHost(): CodeModeHost {
    return (this.codeModeHost ??= new CodeModeHost(
      this.defaultCwd, this.bridgeOptions.codeMode, () => this.bridgeOptions.getOpenCodeMcpServers?.() ?? [],
      { projectID: this.ctx.location?.project?.id, model: this.ctx.model, provider: this.ctx.provider, worktree: this.ctx.worktree, isWebsearchDisabled: this.bridgeOptions.isWebsearchDisabled, websearch: this.ctx.websearch, permission: this.ctx.permission, tool: this.ctx.tool, vcs: this.ctx.vcs, reference: this.ctx.reference, skill: this.ctx.skill, agent: this.ctx.agent, session: this.ctx.session },
      (sid) => this.sessions.get(sid)?.agent,
      (sid) => Boolean(this.sessions.get(sid)?.isReadOnlySubagentChild || this.bridgeOptions.subagentBroker?.isReadOnlyChildSession?.(sid)),
      (ev) => this.handleCodeModeToolEvent(ev),
    ));
  }
  private ensureSkillBridgeHost(): SkillBridgeHost {
    return (this.skillBridgeHost ??= new SkillBridgeHost(
      async (sid, cwd) => {
        const s = this.sessions.get(sid);
        if (!s?.openCodeSkills?.length) return [];
        return this.resolveSessionSkillsCached(s, s.openCodeSkills, cwd);
      },
      { skillApi: this.ctx.skill, permission: this.ctx.permission, getSessionAgent: (sid) => this.sessions.get(sid)?.agent },
    ));
  }
  private ensureWorktreeBridgeHost(): WorktreeBridgeHost {
    return (this.worktreeBridgeHost ??= new WorktreeBridgeHost(
      { projectID: this.ctx.location?.project?.id, worktree: this.ctx.worktree, session: this.ctx.session, permission: this.ctx.permission },
      (sid) => this.sessions.get(sid)?.agent,
    ));
  }

  private async revokeHostSessions(host: { readonly revokeSession: (id: string) => Promise<void> }, staleField: "codeModeDesired" | "skillBridgeDesired" | "worktreeBridgeDesired"): Promise<void> {
    for (const s of this.sessions.values()) s[staleField] = undefined;
    await Promise.all([...this.sessions.keys()].map((sid) => Promise.resolve(host.revokeSession?.(sid)).catch(() => {})));
  }

  async updateRuntimeConfig(next: { readonly authMethod?: string; readonly codeMode?: CodeModeOptions; readonly mcpForward?: McpForwardOptions; readonly skills?: boolean; readonly worktrees?: boolean }): Promise<void> {
    if (this.bridgeOptions.authMethod !== next.authMethod) { this.lastAuthSummary = undefined; this.lastKnownAccountTier = undefined; this.invalidateAuthCache(); void this.disposeWarmProc(); void this.disposeBtwWarmProc(); }
    if (JSON.stringify(this.bridgeOptions.mcpForward ?? null) !== JSON.stringify(next.mcpForward ?? null)) this.forwardedMcpNames = [];
    this.bridgeOptions = { ...this.bridgeOptions, ...next };
    this.codeModeEnabled = normalizeCodeModeOptions(next.codeMode).enabled;
    const codeHost = this.codeModeEnabled ? this.ensureCodeModeHost() : this.codeModeHost;
    if (codeHost) {
      codeHost.updateOptions(next.codeMode); await Promise.resolve(codeHost.reconcileProxiedClients?.()).catch(() => {});
      if (!this.codeModeEnabled) await this.revokeHostSessions(codeHost, "codeModeDesired");
    }
    if ((this.skillsEnabled = next.skills !== false)) this.ensureSkillBridgeHost();
    else if (this.skillBridgeHost) await this.revokeHostSessions(this.skillBridgeHost, "skillBridgeDesired");
    if ((this.worktreesEnabled = next.worktrees !== false)) this.ensureWorktreeBridgeHost();
    else if (this.worktreeBridgeHost) await this.revokeHostSessions(this.worktreeBridgeHost, "worktreeBridgeDesired");
  }

  refreshCodeModeWebsearchState = (dir = this.defaultCwd) => this.codeModeEnabled && this.codeModeHost ? this.codeModeHost.refreshWebsearchState(dir) : Promise.resolve(false);
  reconcileCodeModeMcpClients = async () => { await this.codeModeHost?.reconcileProxiedClients(); };
  invalidateCodeModeMcpTools = (name?: string) => { this.codeModeHost?.invalidateProxiedToolList(name); };

  private bindProcHandlers(s: BridgeSession, proc: AcpProcess, getDisposedByBridge: () => boolean) {
    proc.rebindHandlers({
      onUpdate: (_sid, u) => this.handleAcpUpdate(s, u), onPermissionRequest: (p) => this.handlePermissionRequest(s, p),
      onElicitationRequest: (p) => this.handleElicitationRequest(s, p), onExit: (code, signal, tail) => this.handleProcExit(s, proc, code, signal, tail, getDisposedByBridge()),
    });
  }

  private applyCaps(s: BridgeSession, p: AcpProcess, agyVer = p.agentVersion): void {
    if (agyVer) this.lastKnownAgyVersion = agyVer;
    s.supportsEmbeddedContext = p.supportsEmbeddedContext(); s.supportsImage = p.supportsImage();
    s.supportsAudio = p.supportsAudio(); s.supportsSystemPromptAppend = p.supportsSystemPromptAppend();
  }

  private adoptHandoverProcesses(): void {
    const handover = handoverRegistry.get(this.locationKey);
    if (!handover) return;
    handoverRegistry.delete(this.locationKey);
    clearTimeout(handover.timer);
    for (const p of handover.entries) {
      if (p.proc.isClosed) { void p.proc.dispose(0).catch(() => {}); continue; }
      const s = this.getOrCreateSession(p.sessionID);
      Object.assign(s, { cwd: p.cwd, proc: p.proc, acpSessionId: undefined, authIdentity: p.authIdentity, lastContextUsed: p.lastContextUsed, lastActivityAt: p.lastActiveAt, hasPluginHostedMcp: false, lastMcpSignature: p.mcpSignature });
      this.addActiveProc(p.proc);
      this.bindProcHandlers(s, p.proc, () => false);
    }
  }

  private hasExplicitFallbackAuth(auth?: { readonly source?: string; readonly method?: string }): boolean {
    const resolved = auth ?? resolveAuthMethodDetailed(this.bridgeOptions.authMethod);
    if (!resolved.method || !(resolved.source === "option" || resolved.source === "environment") || !isKnownAcpAuthMethod(resolved.method)) return false;
    return resolved.method !== "gemini-api-key" || hasEnvGeminiApiKey();
  }

  async resolveProviderFallbackActivation(): Promise<boolean> {
    const existingConn = await this.ctx.integration?.connection?.active?.(ACP_PROVIDER_ID).catch(() => undefined);
    return !existingConn && this.hasExplicitFallbackAuth();
  }

  async migrateLegacyIntegrationConnection(options?: { readonly activeConnection?: any }): Promise<{ readonly fallbackEnabled: boolean }> {
    const existingConn = options && "activeConnection" in options
      ? options.activeConnection
      : await this.ctx.integration?.connection?.active?.(ACP_PROVIDER_ID).catch(() => undefined);
    const isMigrated = async () => this.integrationMigrationMigrated ??= Boolean(await this.storeGet(INTEGRATION_MIGRATED_STORAGE_KEY));
    const persistMigrated = async () => { this.integrationMigrationMigrated = true; await this.storeSet(INTEGRATION_MIGRATED_STORAGE_KEY, true); };
    if (existingConn) { if (!(await isMigrated())) await persistMigrated(); return { fallbackEnabled: false }; }
    const explicitAuth = resolveAuthMethodDetailed(this.bridgeOptions.authMethod);
    if (explicitAuth.method === "gemini-api-key" && hasEnvGeminiApiKey()) {
      this.addStartupWarning("auth", 'Using GEMINI_API_KEY with legacy authMethod. Run /connect -> Antigravity Client (ACP) -> Gemini API key to save it in OpenCode.');
      return { fallbackEnabled: true };
    }
    if (await isMigrated()) {
      const explicitKnownNonKey =
        (explicitAuth.source === "option" || explicitAuth.source === "environment") &&
        explicitAuth.method !== undefined &&
        explicitAuth.method !== "gemini-api-key" &&
        isKnownAcpAuthMethod(explicitAuth.method);
      return { fallbackEnabled: explicitKnownNonKey };
    }
    const rawCatalog = await this.storeGet(CATALOG_STORAGE_KEY), hasPrior = Boolean(rawCatalog && typeof rawCatalog === "object");
    const hasExplicitExt = (explicitAuth.source === "option" || explicitAuth.source === "environment") && explicitAuth.method !== "gemini-api-key";
    if (!hasPrior && !hasExplicitExt) { await persistMigrated(); return { fallbackEnabled: false }; }
    if (typeof this.ctx.integration?.connect?.external !== "function") return { fallbackEnabled: true };
    try {
      await this.ctx.integration.connect.external({ integrationID: ACP_PROVIDER_ID, methodID: explicitAuth.method && explicitAuth.method !== "gemini-api-key" ? explicitAuth.method : "oauth-personal", label: "Antigravity CLI" });
      await persistMigrated();
      return { fallbackEnabled: false };
    } catch (err) {
      this.addStartupWarning("auth", `Could not import your Antigravity login (${scrubSecrets(err instanceof Error ? err.message : String(err))}). Run /connect to sign in.`);
      return { fallbackEnabled: true };
    }
  }

  getSourceConnection = () => this.activeSourceConnection;
  isApiKeyAuth = () => this.lastAuthSummary?.method === "gemini-api-key";
  getPricingProviderId = (): "google" | "google-vertex" | undefined =>
    this.lastAuthSummary?.method === "gemini-api-key" ? "google" : this.lastAuthSummary?.method === "agent-platform" ? "google-vertex" : undefined;

  private recordAuthIdentity(identity: string): void {
    if (this.lastAuthIdentity !== undefined && this.lastAuthIdentity !== identity) this.lastKnownAccountTier = undefined;
    this.lastAuthIdentity = identity;
  }

  invalidateAuthCache(): void {
    this.authGeneration += 1;
    this.cachedAuth = undefined;
  }

  async resolveAuth(options?: { readonly bypassCache?: boolean; readonly activeConnection?: any }): Promise<ResolvedBridgeAuth> {
    if (!options?.bypassCache && this.cachedAuth && Date.now() - this.cachedAuth.at < AUTH_CACHE_TTL_MS) return this.cachedAuth.value;
    const generation = ++this.authGeneration;
    const cache = (resolved: ResolvedBridgeAuth): ResolvedBridgeAuth => {
      if (generation === this.authGeneration) this.cachedAuth = { value: resolved, at: Date.now() };
      return resolved;
    };
    const commit = (identity: string, connection: unknown, summary: { readonly method?: string; readonly source: ResolvedBridgeAuth["source"]; readonly connectionLabel?: string; readonly warning?: string; readonly apiKeyFingerprint?: string }): void => {
      if (generation !== this.authGeneration) return;
      this.recordAuthIdentity(identity);
      this.activeSourceConnection = connection;
      this.lastAuthSummary = summary;
    };
    let conn: any;
    if (options && "activeConnection" in options) conn = options.activeConnection;
    else { try { conn = await this.ctx.integration?.connection?.active?.(ACP_PROVIDER_ID); } catch {} }
    if (conn) {
      let cred: any;
      try { const res: any = await this.ctx.integration?.connection?.resolve?.(conn); cred = res?.credential ?? res; } catch {}
      const label = typeof conn?.label === "string" && conn.label.trim() ? conn.label.trim() : undefined;
      if (cred?.type === "key" && typeof cred.key === "string" && cred.key.trim()) {
        const key = cred.key.trim(), fp = createHash("sha256").update(key).digest("hex").slice(0, 16), identity = `conn:${String(conn.id ?? conn.name ?? "key")}#key:${fp}`;
        commit(identity, conn, { method: "gemini-api-key", source: "connection", apiKeyFingerprint: fp, ...(label ? { connectionLabel: label } : {}) });
        return cache({ method: "gemini-api-key", source: "connection", apiKey: key, identity, connection: conn, ...(label ? { connectionLabel: label } : {}) });
      }
      const connMethod = cred?.type === "external" && typeof cred.methodID === "string" ? normalizeAcpAuthMethod(cred.methodID) : "";
      if (isKnownAcpAuthMethod(connMethod)) {
        const identity = `conn:${String(conn.id ?? conn.name ?? connMethod)}:${connMethod}`;
        commit(identity, conn, { method: connMethod, source: "connection", ...(label ? { connectionLabel: label } : {}) });
        return cache({ method: connMethod, source: "connection", identity, connection: conn, ...(label ? { connectionLabel: label } : {}) });
      }
    }
    const d = resolveAuthMethodDetailed(this.bridgeOptions.authMethod), identity = `${d.source}:${d.method ?? "cached"}`;
    commit(identity, undefined, { ...(d.method ? { method: d.method } : {}), source: d.source, ...(d.warning ? { warning: d.warning } : {}) });
    return cache({ ...(d.method ? { method: d.method } : {}), source: d.source, identity, ...(d.warning ? { warning: d.warning } : {}) });
  }

  getDuplicateConnectionWarning = (): string | undefined => this.duplicateConnectionWarning;

  async refreshDuplicateConnectionWarning(options?: { readonly activeConnection?: any }): Promise<string | undefined> {
    if (this.duplicateConnectionWarningInFlight) return this.duplicateConnectionWarningInFlight;
    const pending = this.refreshDuplicateConnectionWarningUnchecked(options);
    this.duplicateConnectionWarningInFlight = pending;
    try {
      return await pending;
    } finally {
      if (this.duplicateConnectionWarningInFlight === pending) this.duplicateConnectionWarningInFlight = undefined;
    }
  }

  private async refreshDuplicateConnectionWarningUnchecked(options?: { readonly activeConnection?: any }): Promise<string | undefined> {
    if (typeof this.ctx.integration?.get !== "function" || typeof this.ctx.integration?.connection?.resolve !== "function") {
      this.duplicateConnectionWarning = undefined;
      return undefined;
    }
    let res: any;
    try {
      res = await this.ctx.integration.get({ integrationID: ACP_PROVIDER_ID });
    } catch {
      return this.duplicateConnectionWarning;
    }
    const info = res?.data ?? res;
    const connections: any[] = Array.isArray(info?.connections) ? info.connections : [];
    const externalConns = connections.filter((c) => c && c.type === "credential" && c.method === "external");
    if (externalConns.length < 2) {
      this.duplicateConnectionWarning = undefined;
      return undefined;
    }
    const src = this.activeSourceConnection as any;
    let activeConn: any;
    if (options && "activeConnection" in options) activeConn = options.activeConnection;
    else { try { activeConn = await this.ctx.integration?.connection?.active?.(ACP_PROVIDER_ID); } catch {} }
    const activeId: string | undefined =
      activeConn?.type === "credential" && typeof activeConn.id === "string"
        ? activeConn.id
        : src?.type === "credential" && typeof src.id === "string"
          ? src.id
          : undefined;
    const byMethod = new Map<string, Array<{ readonly label: string; readonly active: boolean }>>();
    const resolvedConns = await Promise.all(externalConns.map(async (conn) => {
      try {
        const r: any = await this.ctx.integration.connection.resolve(conn);
        const cred = r?.credential ?? r;
        if (cred?.type === "external" && typeof cred.methodID === "string" && cred.methodID.trim()) {
          const methodID = cred.methodID.trim();
          const label = typeof conn.label === "string" && conn.label.trim()
            ? conn.label.trim()
            : typeof conn.id === "string" && conn.id.trim() ? conn.id.trim() : methodID;
          return { methodID, entry: { label, active: activeId !== undefined && conn.id === activeId } };
        }
      } catch {}
      return undefined;
    }));
    for (const resolvedConn of resolvedConns) {
      if (!resolvedConn) continue;
      const existing = byMethod.get(resolvedConn.methodID);
      if (existing) existing.push(resolvedConn.entry);
      else byMethod.set(resolvedConn.methodID, [resolvedConn.entry]);
    }
    const warning = formatDuplicateConnectionsWarning(
      [...byMethod.entries()].map(([methodID, entries]) => ({ methodID, entries })),
    );
    this.duplicateConnectionWarning = warning;
    return warning;
  }

  private reportAuthConnectionStatus(message: string, secrets?: readonly string[]): void {
    this.authStatusReported = true;
    void this.publishConnectionStatus({ message, url: statusUrlForMessage(message) }, secrets);
  }

  private clearAuthConnectionStatus(): void {
    if (!this.authStatusReported) return;
    this.authStatusReported = false;
    void this.publishConnectionStatus(undefined);
  }

  private async publishConnectionStatus(problem?: { readonly message: string; readonly url?: string }, secrets?: readonly string[], options?: { readonly activeConnection?: any }): Promise<void> {
    if (!this.ctx.integration?.connection?.status || !this.ctx.integration?.connection?.active) return;
    let connection: any;
    if (options && "activeConnection" in options) connection = options.activeConnection;
    else { try { connection = await this.ctx.integration.connection.active(ACP_PROVIDER_ID); } catch { return; } }
    if (!connection) return;
    try {
      await this.ctx.integration.connection.status({
        integrationID: ACP_PROVIDER_ID, connection,
        status: problem ? { status: "needs_auth", message: scrubSecrets(problem.message, this.activeAuthSecrets(secrets)), ...(problem.url ? { url: problem.url } : {}) } : undefined,
      });
    } catch {}
  }

  private resolveBinaryDiagnosticSync(): AgyBinaryDiagnostic {
    const injected = this.bridgeOptions.resolveBinaryDiagnostic;
    if (injected) {
      const res = injected();
      return res instanceof Promise ? (this.cachedBinaryDiagnostic?.diagnostic ?? { path: null, error: null }) : res;
    }
    const cached = this.cachedBinaryDiagnostic;
    if (cached && Date.now() - cached.at < BINARY_DIAGNOSTIC_CACHE_TTL_MS) return cached.diagnostic;
    return this.resolveBinaryDiagnosticFn();
  }

  private resolveBinaryDiagnosticAsync(): Promise<AgyBinaryDiagnostic> {
    if (this.binaryDiagnosticPromise) return this.binaryDiagnosticPromise;
    const injected = this.bridgeOptions.resolveBinaryDiagnostic;
    const run = (async (): Promise<AgyBinaryDiagnostic> => {
      const diagnostic = injected ? await injected() : await resolveAgyBinaryDiagnosticAsync();
      this.cachedBinaryDiagnostic = { diagnostic, at: Date.now() };
      return diagnostic;
    })();
    let tracked: Promise<AgyBinaryDiagnostic>;
    tracked = run.finally(() => { if (this.binaryDiagnosticPromise === tracked) this.binaryDiagnosticPromise = undefined; });
    this.binaryDiagnosticPromise = tracked;
    return tracked;
  }

  async syncConnectionHealth(options?: { readonly activeConnection?: any }): Promise<void> {
    const diag = await this.resolveBinaryDiagnosticAsync();
    if (diag.error) { await this.publishConnectionStatus({ message: diag.error, url: ANTIGRAVITY_DOCS_URL }, undefined, options); return; }
    if (!diag.path) { await this.publishConnectionStatus({ message: 'Antigravity CLI ("agy") was not found. Install it, sign in with "agy", and add "agy" to PATH, set AGY_BIN, or run "opencode service set env AGY_BIN <path>".', url: ANTIGRAVITY_DOCS_URL }, undefined, options); return; }
    const auth = await this.resolveAuth(options);
    if (auth.method === "gemini-api-key" && !auth.apiKey && !hasEnvGeminiApiKey()) {
      await this.publishConnectionStatus({ message: "Gemini API key is missing. Add a key with /connect or set GEMINI_API_KEY.", url: GEMINI_API_KEY_URL }, undefined, options);
      return;
    }
    const tos = this.getTosDisabledState(auth.identity);
    if (!tos) this.authStatusReported = false;
    await this.publishConnectionStatus(tos ? { message: tos.reason, url: ANTIGRAVITY_TERMS_URL } : undefined, undefined, options);
  }

  async handleCredentialChanged(integrationID?: string): Promise<boolean> {
    if (integrationID && integrationID !== ACP_PROVIDER_ID) return false;
    this.authGeneration += 1;
    await this.loadPersistedCooldown();
    const prevId = this.lastAuthIdentity, prevKey = this.activeConnectionKey(), hadBlock = this.getGlobalBlockState(prevId).kind !== "none";
    const auth = await this.resolveAuth({ bypassCache: true });
    const isCurrentAuth = () => this.lastAuthIdentity === auth.identity;
    if (!isCurrentAuth()) return false;
    const warmBinaryPath = (await this.resolveBinaryDiagnosticAsync()).path ?? undefined;
    if (!isCurrentAuth()) return false;
    if (this.warmProc && this.warmProc.authKey !== this.warmProcAuthKey(auth, warmBinaryPath)) void this.disposeWarmProc();
    if (this.btwWarmProc && this.btwWarmProc.authKey !== this.warmProcAuthKey(auth, warmBinaryPath)) void this.disposeBtwWarmProc();
    await this.refreshDuplicateConnectionWarning().catch(() => {});
    if (!isCurrentAuth()) return false;
    if (!this.tosDisabledState || this.tosDisabledState.identity !== auth.identity) this.tosDisabledState = undefined;
    const effectivePrevId = prevId ?? this.persistedCooldownIdentity;
    if (effectivePrevId !== undefined && auth.identity !== effectivePrevId) this.clearAllBreakers(); else this.clearGlobalBreaker();
    await this.loadPersistedCooldown();
    if (!isCurrentAuth()) return false;
    this.notifyBlockStateChanged({ force: hadBlock, identity: auth.identity });
    const activeKey = this.activeConnectionKey();
    if (activeKey !== prevKey) {
      const cached = await this.loadConnectionCatalog(activeKey);
      if (!isCurrentAuth()) return false;
      if (this.activeConnectionKey() === activeKey) {
        if (cached) { this.catalog = cached; this.catalogHydratedFromSource = true; }
        else { this.catalog = []; this.catalogHydratedFromSource = false; this.catalogUpdatedAt = undefined; }
      }
    }
    await this.syncConnectionHealth().catch(() => {});
    if (!isCurrentAuth()) return false;
    for (const [sid, s] of [...this.sessions.entries()]) {
      if (s.proc && !s.activeTurn && s.authIdentity !== auth.identity) {
        await this.disposeSessionProcessLocked(sid, () => { const c = this.sessions.get(sid); return Boolean(c?.proc) && !c?.activeTurn && c?.authIdentity !== auth.identity && isCurrentAuth(); }).catch(() => {});
      }
    }
    if (!isCurrentAuth()) return false;
    const reloaded = await this.reloadIfChanged();
    if (!isCurrentAuth()) return false;
    if (!this.disposed && (integrationID === ACP_PROVIDER_ID || reloaded || auth.identity !== prevId) && (Boolean(auth.connection) || this.hasExplicitFallbackAuth(auth) || typeof this.ctx.integration?.connection?.active !== "function")) {
      const prevMismatch = this.catalogProbePromise !== undefined && (this.catalogProbeAuthIdentity !== undefined ? this.catalogProbeAuthIdentity !== auth.identity : this.catalogProbeConnectionKey !== undefined && this.catalogProbeConnectionKey !== activeKey);
      if (prevMismatch) this.abortCatalogProbe("Credential changed during catalog probe");
      else void this.probeCatalogAndHealth({ force: true });
    }
    return reloaded;
  }

  markCatalogApplied = () => { this.catalogAppliedSnapshot = this.effectiveCatalogSnapshot(); };

  async reloadIfChanged(): Promise<boolean> {
    if (this.disposed || this.effectiveCatalogSnapshot() === this.catalogAppliedSnapshot) return false;
    const run = this.catalogReloadChain.then(async () => {
      if (this.disposed) return false;
      const pending = this.effectiveCatalogSnapshot();
      if (pending === this.catalogAppliedSnapshot) return false;
      await this.ctx.provider.reload();
      this.catalogAppliedSnapshot = pending;
      return true;
    });
    this.catalogReloadChain = run.then(() => undefined, () => undefined);
    return run.catch(() => false);
  }

  private activeConnectionKey = () => connectionKey(this.activeSourceConnection);
  private effectiveCatalogSnapshot = () => canonicalJson({
    connection: this.activeConnectionKey(), pricing: this.getPricingProviderId() ?? "",
    models: [...this.catalog].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  });

  private async loadConnectionCatalog(key: string): Promise<readonly AcpDiscoveredModel[] | undefined> {
    if (!key) return undefined;
    const cached = this.connectionCatalogCache.get(key);
    if (cached) return cached;
    const parsed = parseStoredCatalog(await this.storeGet(catalogConnStorageKey(key)));
    if (parsed.models.length === 0) return undefined;
    this.connectionCatalogCache.set(key, parsed.models);
    return parsed.models;
  }

  private rememberConnectionCatalog(key: string, models: readonly AcpDiscoveredModel[], updatedAt?: number): void {
    if (!key || models.length === 0) return;
    const prev = this.connectionCatalogCache.get(key);
    this.connectionCatalogCache.set(key, models);
    if (!prev || canonicalJson(prev) !== canonicalJson(models)) this.queueCatalogSync(() => this.ctx.storage.set(catalogConnStorageKey(key), { version: 1, models, ...(updatedAt !== undefined ? { updatedAt } : {}) }));
  }

  private abortCatalogProbe(reason: string): void {
    const stale = this.catalogProbePromise;
    this.catalogProbeAbort?.abort(new Error(reason));
    if (stale) this.scheduleCatalogReprobe(stale);
  }

  private scheduleCatalogReprobe(stale?: Promise<AgyProbeOutcome>): void {
    if (this.disposed || this.pendingCatalogReprobe) return;
    this.pendingCatalogReprobe = true;
    void Promise.resolve(stale ?? this.catalogProbePromise).catch(() => {}).then(() => {
      this.pendingCatalogReprobe = false;
      if (!this.disposed) void this.probeCatalogAndHealth({ force: true });
    });
  }

  private catalogProbeStaleReason = (auth: ResolvedBridgeAuth, probeConnKey: string) =>
    this.lastAuthIdentity && this.lastAuthIdentity !== auth.identity ? "auth-changed" : this.activeConnectionKey() !== probeConnKey ? "connection-changed" : undefined;

  hasHydratedCatalog = () => this.catalogHydratedFromSource;
  isCatalogStale = (now = Date.now()) => !this.catalogHydratedFromSource || this.catalogUpdatedAt === undefined || (now - this.catalogUpdatedAt) >= CATALOG_REFRESH_TTL_MS;
  canStartEmptyCatalogProbe = () => !this.disposed && (!this.catalogHydratedFromSource || this.isCatalogStale()) && !this.isDefaultCwdTemp && (Boolean(this.activeSourceConnection) || this.hasExplicitFallbackAuth()) && Boolean((() => { const d = this.resolveBinaryDiagnosticSync(); return d.path && !d.error; })());

  async maybeStartEmptyCatalogProbe(): Promise<AgyProbeOutcome> {
    if (this.disposed) return { status: "skipped", reason: "disposed" };
    if (this.catalogHydratedFromSource && !this.isCatalogStale()) return { status: "skipped", reason: "catalog-hydrated" };
    if (this.isDefaultCwdTemp) return { status: "skipped", reason: "temp-directory" };
    const diag = await this.resolveBinaryDiagnosticAsync();
    if (diag.error || !diag.path) return { status: "skipped", reason: diag.error ? "binary-invalid" : "binary-missing" };
    const activeConn = this.activeSourceConnection ?? (await this.ctx.integration?.connection?.active?.(ACP_PROVIDER_ID).catch(() => undefined));
    return (activeConn || this.hasExplicitFallbackAuth()) ? this.probeCatalogAndHealth({ force: this.catalogHydratedFromSource }) : { status: "skipped", reason: "no-active-connection" };
  }

  private cancelStaleCatalogProbeTimer(): void {
    if (this.staleCatalogProbeTimer) {
      clearTimeout(this.staleCatalogProbeTimer);
      this.staleCatalogProbeTimer = undefined;
    }
  }

  scheduleStaleCatalogProbe(deferMs = STALE_CATALOG_PROBE_DEFER_MS): void {
    if (this.disposed || this.staleCatalogProbeTimer || this.catalogProbePromise) return;
    if (!this.catalogHydratedFromSource || !this.isCatalogStale()) return;
    const timer = setTimeout(() => {
      if (this.staleCatalogProbeTimer === timer) this.staleCatalogProbeTimer = undefined;
      if (!this.disposed && this.catalogHydratedFromSource && this.isCatalogStale()) {
        void this.maybeStartEmptyCatalogProbe().catch(() => {});
      }
    }, deferMs);
    timer.unref?.();
    this.staleCatalogProbeTimer = timer;
  }

  probeCatalogAndHealth(options?: { readonly force?: boolean }): Promise<AgyProbeOutcome> {
    if (this.disposed) return Promise.resolve({ status: "skipped", reason: "disposed" });
    this.cancelStaleCatalogProbeTimer();
    if (this.catalogProbePromise) return this.catalogProbePromise;
    if (!options?.force && this.catalogHydratedFromSource) return Promise.resolve({ status: "skipped", reason: "catalog-hydrated" });
    const ac = new AbortController(), onDispose = () => ac.abort(new Error("opencode-agy-client plugin was disposed"));
    this.disposeAbort.signal.addEventListener("abort", onDispose, { once: true });
    this.catalogProbeAbort = ac;
    const run = this.executeCatalogAndHealthProbe(options, ac.signal).finally(() => {
      this.disposeAbort.signal.removeEventListener("abort", onDispose);
      if (this.catalogProbePromise === run) this.catalogProbePromise = this.catalogProbeAuthIdentity = this.catalogProbeConnectionKey = undefined;
      if (this.catalogProbeAbort === ac) this.catalogProbeAbort = undefined;
    });
    return (this.catalogProbePromise = run);
  }

  async waitForCatalogProbe(): Promise<void> {
    while (this.catalogProbePromise || this.pendingCatalogReprobe) {
      if (this.catalogProbePromise) await this.catalogProbePromise.catch(() => {}); else await Promise.resolve();
    }
    await this.catalogWriteChain.catch(() => {});
  }

  private async executeCatalogAndHealthProbe(options: { readonly force?: boolean } | undefined, signal: AbortSignal): Promise<AgyProbeOutcome> {
    const skipped = (): AgyProbeOutcome => ({ status: "skipped", reason: this.disposed ? "disposed" : "aborted" });
    if (this.disposed || signal.aborted) return skipped();
    if (!options?.force && this.catalogHydratedFromSource) return { status: "skipped", reason: "catalog-hydrated" };
    const diag = await this.resolveBinaryDiagnosticAsync();
    if (diag.error || !diag.path) return { status: "skipped", reason: diag.error ? "binary-invalid" : "binary-missing" };
    const auth = await this.resolveAuth();
    if (this.disposed || signal.aborted) return skipped();
    this.catalogProbeAuthIdentity = auth.identity;
    const probeConnKey = (this.catalogProbeConnectionKey = this.activeConnectionKey());
    const blocked = await this.checkGlobalBlockReason(auth.identity).catch(() => undefined);
    if (blocked) return { status: "skipped", reason: blocked };
    if (this.disposed || signal.aborted) return skipped();
    if (auth.method === "gemini-api-key" && !auth.apiKey && !hasEnvGeminiApiKey()) {
      const msg = "Gemini API key is missing. Add a key with /connect or set GEMINI_API_KEY.";
      await this.publishConnectionStatus({ message: msg, url: GEMINI_API_KEY_URL });
      return { status: "error", reason: msg };
    }
    const runner = this.bridgeOptions.probeRunner ?? ((i: AgyProbeInput) => this.runDefaultCatalogAndHealthProbe(i));
    try {
      const res = await runner({ cwd: this.defaultCwd, auth, binaryPath: diag.path, signal });
      if (this.disposed || signal.aborted) return skipped();
      const stale = this.catalogProbeStaleReason(auth, probeConnKey);
      if (stale) { this.scheduleCatalogReprobe(); return { status: "skipped", reason: stale }; }
      if (typeof res?.agentVersion === "string" && res.agentVersion.trim()) this.lastKnownAgyVersion = res.agentVersion.trim();
      if (typeof res?.tier === "string" && res.tier.trim()) this.lastKnownAccountTier = res.tier.trim();
      if (res && hasLiveModelSource(res)) { this.updateCatalogFromSessionData(res, undefined, probeConnKey); await this.catalogWriteChain; }
      if (!this.disposed && !signal.aborted && (!this.lastAuthIdentity || this.lastAuthIdentity === auth.identity)) await this.syncConnectionHealth().catch(() => {});
      return { status: "ok" };
    } catch (err) {
      if (this.disposed || signal.aborted) return skipped();
      const stale = this.catalogProbeStaleReason(auth, probeConnKey);
      if (stale) { this.scheduleCatalogReprobe(); return { status: "skipped", reason: stale }; }
      const secrets = this.activeAuthSecrets(auth.apiKey), errorMessage = scrubSecrets(err instanceof Error ? err.message : String(err), secrets);
      if (isTosDisabledError(errorMessage)) { this.latchTosDisabled(auth.identity, errorMessage); this.tripCircuitBreaker(errorMessage, "global"); }
      else if (isGlobalBreakerError(errorMessage)) this.tripCircuitBreaker(errorMessage, "global");
      await this.publishConnectionStatus({ message: errorMessage, url: statusUrlForMessage(errorMessage) }, secrets);
      return { status: "error", reason: errorMessage };
    }
  }

  private warmProcAuthKey(auth: ResolvedBridgeAuth, binaryPath?: string): string {
    const fp = auth.apiKey ? createHash("sha256").update(auth.apiKey).digest("hex").slice(0, 16) : "";
    return [auth.identity, auth.method ?? "", fp, binaryPath ?? ""].join("\0");
  }
  private activeAuthSecrets(extra?: string | readonly string[]): readonly string[] | undefined {
    const secrets: string[] = [], cachedKey = this.cachedAuth?.value.apiKey;
    if (cachedKey) secrets.push(cachedKey);
    const envKey = (process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY)?.trim();
    if (envKey) secrets.push(envKey);
    for (const value of typeof extra === "string" ? [extra] : extra ?? []) {
      if (typeof value === "string" && value && !secrets.includes(value)) secrets.push(value);
    }
    return secrets.length > 0 ? secrets : undefined;
  }

  private scrubError(err: unknown, secrets: readonly string[] | undefined = this.activeAuthSecrets()): Error {
    const rawMessage = err instanceof Error ? err.message : String(err ?? "");
    const message = scrubSecrets(rawMessage, secrets);
    if (!(err instanceof Error)) return new Error(message);
    const rawResponseBodyValue = (err as unknown as { readonly responseBody?: unknown }).responseBody;
    const rawResponseBody = typeof rawResponseBodyValue === "string" ? rawResponseBodyValue : undefined;
    const responseBody = rawResponseBody === undefined ? undefined : scrubSecrets(rawResponseBody, secrets);
    if (message === err.message && responseBody === rawResponseBody) return err;
    const copy = Object.create(Object.getPrototypeOf(err)) as Error;
    for (const key of Object.getOwnPropertyNames(err)) {
      const desc = Object.getOwnPropertyDescriptor(err, key);
      if (!desc) continue;
      if ((key === "message" || key === "stack") && typeof desc.value === "string") desc.value = scrubSecrets(desc.value, secrets);
      if (key === "responseBody" && typeof desc.value === "string") desc.value = scrubSecrets(desc.value, secrets);
      Object.defineProperty(copy, key, desc);
    }
    if (!Object.prototype.hasOwnProperty.call(copy, "message")) copy.message = message;
    return copy;
  }

  private getSlot<K extends keyof WarmProcSlotMap>(slot: K): WarmProcSlotMap[K] | undefined {
    return (slot === "warmProc" ? this.warmProc : this.btwWarmProc) as WarmProcSlotMap[K] | undefined;
  }
  private setSlot<K extends keyof WarmProcSlotMap>(slot: K, entry: WarmProcSlotMap[K] | undefined): void {
    if (slot === "warmProc") this.warmProc = entry;
    else this.btwWarmProc = entry as BtwWarmProcEntry | undefined;
  }

  private disposeSlotProc(slot: keyof WarmProcSlotMap, graceMs = 0): Promise<void> {
    const entry = this.getSlot(slot);
    if (!entry) return Promise.resolve();
    this.setSlot(slot, undefined);
    if (entry.timer) clearTimeout(entry.timer);
    this.intentionallyDisposed.add(entry.proc);
    this.deleteActiveProc(entry.proc);
    return entry.proc.dispose(graceMs).catch(() => {});
  }

  private parkSlotProc<K extends keyof WarmProcSlotMap>(
    slot: K,
    entry: WarmProcSlotMap[K],
    onElicitationRequest: (() => Promise<{ action: "cancel" }>) | undefined,
  ): void {
    if (this.getSlot(slot)) void this.disposeSlotProc(slot);
    const idleMs = this.bridgeOptions.warmProcIdleMs ?? WARM_PROC_IDLE_MS;
    if (idleMs > 0) {
      entry.timer = setTimeout(() => { if (this.getSlot(slot) === entry) void this.disposeSlotProc(slot); }, idleMs);
      entry.timer.unref?.();
    }
    try {
      entry.proc.rebindHandlers({
        onUpdate: () => {}, onPermissionRequest: async () => ({ outcome: "cancelled" }), onElicitationRequest,
        onExit: () => { if (this.getSlot(slot) === entry) void this.disposeSlotProc(slot); },
      });
    } catch {}
    this.setSlot(slot, entry);
  }

  private claimSlotProc<K extends keyof WarmProcSlotMap>(
    slot: K,
    matches: (entry: WarmProcSlotMap[K]) => boolean,
  ): WarmProcSlotMap[K] | undefined {
    const entry = this.getSlot(slot);
    if (!entry) return undefined;
    if (entry.proc.isClosed || !matches(entry)) {
      void this.disposeSlotProc(slot);
      return undefined;
    }
    this.setSlot(slot, undefined);
    if (entry.timer) clearTimeout(entry.timer);
    this.intentionallyDisposed.delete(entry.proc);
    return entry;
  }

  private disposeWarmProc(graceMs = 0): Promise<void> { return this.disposeSlotProc("warmProc", graceMs); }
  private disposeBtwWarmProc(graceMs = 0): Promise<void> { return this.disposeSlotProc("btwWarmProc", graceMs); }
  private async parkWarmProc(proc: AcpProcess, cwd: string, authKey: string, authIdentity: string): Promise<void> {
    const normCwd = await canonicalPathForCompareAsync(cwd);
    this.deleteActiveProc(proc);
    if (!proc.isClosed && !this.disposed && this.getGlobalBlockState(authIdentity).kind === "none") this.parkSlotProc("warmProc", { proc, cwd: normCwd, authKey }, undefined);
    else { this.intentionallyDisposed.add(proc); await proc.dispose(0).catch(() => {}); }
  }
  private async parkBtwWarmProc(proc: AcpProcess, sessionID: string, cwd: string, authKey: string, authed: boolean, authIdentity: string): Promise<void> {
    const normCwd = await canonicalPathForCompareAsync(cwd);
    this.deleteActiveProc(proc);
    if (!proc.isClosed && !this.disposed && !this.disposeAbort.signal.aborted && this.getGlobalBlockState(authIdentity).kind === "none") this.parkSlotProc("btwWarmProc", { proc, sessionID, cwd: normCwd, authKey, authed }, async () => ({ action: "cancel" }));
    else { this.intentionallyDisposed.add(proc); await proc.dispose(0).catch(() => {}); }
  }
  private async claimWarmProc(auth: ResolvedBridgeAuth, cwd: string, binaryPath?: string): Promise<{ proc: AcpProcess; canonicalCwd: string } | undefined> {
    const normCwd = await canonicalPathForCompareAsync(cwd), key = this.warmProcAuthKey(auth, binaryPath);
    const entry = this.claimSlotProc("warmProc", (e) => e.cwd === normCwd && e.authKey === key);
    if (!entry) return undefined;
    this.addActiveProc(entry.proc);
    return { proc: entry.proc, canonicalCwd: normCwd };
  }
  private async claimBtwWarmProc(sessionID: string, cwd: string, authKey: string): Promise<{ proc: AcpProcess; authed: boolean } | undefined> {
    const normCwd = await canonicalPathForCompareAsync(cwd), entry = this.claimSlotProc("btwWarmProc", (e) => e.sessionID === sessionID && e.cwd === normCwd && e.authKey === authKey);
    if (!entry) return undefined;
    this.addActiveProc(entry.proc);
    return { proc: entry.proc, authed: entry.authed };
  }

  private async runDefaultCatalogAndHealthProbe(input: AgyProbeInput): Promise<AgyProbeResult | undefined> {
    if (this.disposed || input.signal.aborted) return undefined;
    const proc = this.createProcFn({ binaryPath: input.binaryPath, authMethod: input.auth.method, apiKey: input.auth.apiKey, mcpServers: [], onUpdate: () => {}, onPermissionRequest: async () => ({ outcome: "cancelled" }), onElicitationRequest: async () => ({ action: "cancel" }), onExit: () => {} });
    this.addActiveProc(proc);
    const onAbort = () => void proc.dispose(0).catch(() => {});
    input.signal.addEventListener("abort", onAbort, { once: true });
    let acpSid: string | undefined, probeOk = false;
    try {
      if (this.disposed || input.signal.aborted) return undefined;
      const initRes: any = await proc.initialize(), ver = proc.agentVersion ?? (typeof initRes?.agentInfo?.version === "string" ? initRes.agentInfo.version.trim() : undefined);
      if (this.disposed || input.signal.aborted) return undefined;
      const authed = await proc.authenticateIfConfigured(input.auth.method);
      if (this.disposed || input.signal.aborted) return undefined;
      const res: any = await proc.withAuthRetry(() => proc.newSession(input.cwd), authed);
      acpSid = typeof res?.sessionId === "string" && res.sessionId.trim() ? res.sessionId.trim() : undefined;
      const tier = extractAccountTier(res);
      probeOk = true;
      return { ...(ver ? { agentVersion: ver } : {}), ...(res?.models !== undefined ? { models: res.models } : {}), ...(res?.configOptions !== undefined ? { configOptions: res.configOptions } : {}), ...(tier ? { tier } : {}) };
    } catch (err) {
      if (!this.disposed && !input.signal.aborted && typeof proc.agentVersion === "string" && proc.agentVersion.trim()) this.lastKnownAgyVersion = proc.agentVersion.trim();
      throw err;
    } finally {
      input.signal.removeEventListener("abort", onAbort);
      let closeOk = !acpSid;
      if (acpSid && !proc.isClosed && proc.supportsCloseSession() && !this.disposed && !input.signal.aborted) {
        try {
          const closeRes = await proc.closeSession(acpSid, TEARDOWN_CLOSE_SESSION_TIMEOUT_MS);
          closeOk = !proc.isClosed && closeRes !== false;
        } catch {
          closeOk = false;
        }
      }
      const canPark = probeOk && closeOk && !this.disposed && !input.signal.aborted && !proc.isClosed && this.getGlobalBlockState(input.auth.identity).kind === "none";
      if (canPark) {
        await this.parkWarmProc(proc, input.cwd, this.warmProcAuthKey(input.auth, input.binaryPath), input.auth.identity);
      } else {
        this.intentionallyDisposed.add(proc); this.deleteActiveProc(proc);
        await proc.dispose(this.disposed || input.signal.aborted ? 0 : 1500).catch(() => {});
      }
    }
  }

  getModels = () => this.catalog;
  private queueCatalogSync = (task: () => Promise<void>) => {
    this.catalogWriteChain = this.catalogWriteChain.then(async () => { if (!this.disposed) { try { await task(); } catch {} } }).catch(() => {});
  };

  async hydrateCatalog(): Promise<void> {
    const parsed = parseStoredCatalog(await this.storeGet(CATALOG_STORAGE_KEY));
    for (const [id, l] of parsed.contextLimits) this.contextLimitsByModel.set(id, l);
    for (const [id, lv] of parsed.probed) this.probedThoughtLevels.set(id, lv);
    if (parsed.models.length > 0) { this.catalog = parsed.models; this.catalogHydratedFromSource = true; this.catalogUpdatedAt = parsed.updatedAt; }
    if (!this.disposeAbort.signal.aborted && !this.orphanSweepPromise && !this.orphanSweepTimer) {
      const timer = setTimeout(() => {
        if (this.orphanSweepTimer === timer) this.orphanSweepTimer = undefined;
        if (!this.disposeAbort.signal.aborted) void this.sweepOrphanStorageKeys({ respectCooldown: true });
      }, ORPHAN_SWEEP_DEFER_MS);
      timer.unref?.();
      this.orphanSweepTimer = timer;
    }
  }

  /** Runs the one-time bounded orphan storage sweep. Fail-open: any ambiguity keeps stored keys. */
  sweepOrphanStorageKeys = (options?: { readonly respectCooldown?: boolean }): Promise<void> => {
    if (this.orphanSweepTimer) { clearTimeout(this.orphanSweepTimer); this.orphanSweepTimer = undefined; }
    if (options?.respectCooldown) return this.sweepOrphanStorageKeysWithCooldown();
    return (this.orphanSweepPromise ??= this.runOrphanStorageSweepAndRecord());
  };

  private async sweepOrphanStorageKeysWithCooldown(): Promise<void> {
    if (this.orphanSweepPromise) return this.orphanSweepPromise;
    const sweptAt = parseOrphanSweepMarker(await this.storeGet<unknown>(ORPHAN_SWEEP_STORAGE_KEY));
    if (this.orphanSweepPromise) return this.orphanSweepPromise;
    if (this.disposeAbort.signal.aborted) return;
    if (sweptAt !== undefined && Date.now() - sweptAt < ORPHAN_SWEEP_COOLDOWN_MS) return;
    return (this.orphanSweepPromise ??= this.runOrphanStorageSweepAndRecord());
  }

  private async runOrphanStorageSweepAndRecord(): Promise<void> {
    await this.runOrphanStorageSweep().catch(() => {});
    if (!this.disposeAbort.signal.aborted) await this.storeSet(ORPHAN_SWEEP_STORAGE_KEY, { sweptAt: Date.now(), version: ORPHAN_SWEEP_MARKER_VERSION });
  }

  private async scanStorageKeys(prefix: string, signal: AbortSignal): Promise<string[]> {
    const scan = this.ctx.storage.scan;
    if (!scan || signal.aborted) return [];
    const keys: string[] = [];
    let after: string | undefined;
    for (let page = 0; page < ORPHAN_SWEEP_MAX_PAGES && !signal.aborted; page++) {
      let res: any;
      try { res = await scan.call(this.ctx.storage, { prefix, ...(after ? { after } : {}), limit: ORPHAN_SWEEP_PAGE_SIZE }); }
      catch { break; }
      const entries = Array.isArray(res?.entries) ? res.entries : [];
      for (const entry of entries) {
        const key = typeof entry?.key === "string" ? entry.key : typeof entry === "string" ? entry : "";
        if (key.startsWith(prefix) && key.length > prefix.length) keys.push(key);
      }
      after = typeof res?.next === "string" && res.next ? res.next : undefined;
      if (!after || entries.length === 0) break;
    }
    return keys;
  }

  private async sessionConfirmedMissing(sessionID: string): Promise<boolean> {
    if (this.disposeAbort.signal.aborted) return false;
    try {
      const info = await this.ctx.session.get({ sessionID }, { signal: this.disposeAbort.signal });
      return info === undefined || info === null;
    } catch (err) {
      if (this.disposeAbort.signal.aborted) return false;
      return isSessionNotFoundError(err);
    }
  }

  private async validCatalogStorageKeys(signal: AbortSignal): Promise<Set<string> | undefined> {
    if (typeof this.ctx.integration?.get !== "function") return undefined;
    let res: any;
    try { res = await this.ctx.integration.get({ integrationID: ACP_PROVIDER_ID }); } catch { return undefined; }
    if (signal.aborted) return undefined;
    const info = res?.data ?? res;
    if (!info || typeof info !== "object" || !Array.isArray(info.connections)) return undefined;
    const valid = new Set<string>();
    const addConnection = (conn: unknown) => { const key = connectionKey(conn); if (key) valid.add(catalogConnStorageKey(key)); };
    for (const conn of info.connections) addConnection(conn);
    addConnection(this.activeSourceConnection);
    for (const key of this.connectionCatalogCache.keys()) if (key) valid.add(catalogConnStorageKey(key));
    try { addConnection(await this.ctx.integration?.connection?.active?.(ACP_PROVIDER_ID)); } catch {}
    return signal.aborted ? undefined : valid;
  }

  private async runOrphanStorageSweep(): Promise<void> {
    const signal = this.disposeAbort.signal;
    if (signal.aborted || !this.ctx.storage.scan) return;
    try {
      const allKeys = await this.scanStorageKeys("opencode-agy-client:", signal);
      if (signal.aborted) return;
      const keysBySession = new Map<string, string[]>();
      const catalogConnKeys: string[] = [];
      for (const key of allKeys) {
        if (key.startsWith(KEY_PREFIX.catalogConn) && key.length > KEY_PREFIX.catalogConn.length) {
          catalogConnKeys.push(key);
          continue;
        }
        for (const prefix of SESSION_KEY_PREFIXES) {
          if (key.startsWith(prefix) && key.length > prefix.length) {
            const sessionID = key.slice(prefix.length);
            const grouped = keysBySession.get(sessionID);
            if (grouped) grouped.push(key);
            else keysBySession.set(sessionID, [key]);
            break;
          }
        }
      }
      const candidates = [...keysBySession.entries()].filter(([sessionID]) => !this.sessions.has(sessionID));
      let nextIdx = 0;
      const workerCount = Math.min(ORPHAN_SWEEP_CONCURRENCY, candidates.length);
      await Promise.all(Array.from({ length: workerCount }, async () => {
        while (!signal.aborted) {
          const idx = nextIdx++;
          if (idx >= candidates.length) break;
          const [sessionID, keys] = candidates[idx];
          if (this.sessions.has(sessionID)) continue;
          if (!(await this.sessionConfirmedMissing(sessionID))) continue;
          if (signal.aborted) return;
          await Promise.all(keys.map((key) => this.storeDel(key)));
        }
      }));
      if (signal.aborted || catalogConnKeys.length === 0) return;
      const valid = await this.validCatalogStorageKeys(signal);
      if (!valid || signal.aborted) return;
      await Promise.all(catalogConnKeys.filter((key) => !valid.has(key)).map((key) => this.storeDel(key)));
    } catch {}
  }

  private syncCatalogToStorage(computeNext: (s: ReturnType<typeof parseStoredCatalog>) => { readonly models: readonly AcpDiscoveredModel[]; readonly shouldWrite: boolean; readonly reload?: boolean; readonly updatedAt?: number } | undefined): void {
    this.queueCatalogSync(async () => {
      const stored = parseStoredCatalog(await this.storeGet(CATALOG_STORAGE_KEY));
      for (const [id, l] of stored.contextLimits) if (!this.contextLimitsByModel.has(id)) this.contextLimitsByModel.set(id, l);
      for (const [id, lv] of stored.probed) if (!this.probedThoughtLevels.has(id)) this.probedThoughtLevels.set(id, lv);
      const next = computeNext(stored);
      if (!next) return;
      if (next.shouldWrite) {
        const nextUpdatedAt = next.updatedAt ?? stored.updatedAt;
        await this.ctx.storage.set(CATALOG_STORAGE_KEY, { version: 1, models: next.models, probed: Object.fromEntries(this.probedThoughtLevels), contextLimits: Object.fromEntries(this.contextLimitsByModel), ...(nextUpdatedAt !== undefined ? { updatedAt: nextUpdatedAt } : {}) });
      }
      if (next.reload) await this.reloadIfChanged();
    });
  }

  private updateCatalogFromSessionData(res?: { readonly models?: unknown; readonly configOptions?: unknown }, explicitModelId?: string, expectedConnKey?: string): void {
    if (res?.models) this.lastSessionCatalogSource = { models: res.models, ...(res.configOptions !== undefined ? { configOptions: res.configOptions } : {}) };
    else if (res?.configOptions) this.lastSessionCatalogSource = { models: this.lastSessionCatalogSource?.models, configOptions: res.configOptions };
    const opts = Array.isArray(res?.configOptions) ? res.configOptions : [], modelOpt = opts.find((c: any) => c?.id === "model"), thoughtOpt = opts.find((c: any) => c?.id === "thought_level");
    const curModel = explicitModelId ?? (typeof modelOpt?.currentValue === "string" ? modelOpt.currentValue.trim() : undefined);
    let probedUpdated = false;
    let curThought = "";
    if (curModel && thoughtOpt) {
      const levels = Array.isArray(thoughtOpt.options) ? thoughtOpt.options.map((o: any) => String(o?.value ?? "").trim()).filter(Boolean) : [];
      if (JSON.stringify(this.probedThoughtLevels.get(curModel)) !== JSON.stringify(levels)) { this.probedThoughtLevels.set(curModel, levels); probedUpdated = true; }
      curThought = typeof thoughtOpt.currentValue === "string" ? thoughtOpt.currentValue.trim().toLowerCase() : "";
      if (curThought && (levels.length === 0 || levels.includes(curThought)) && this.probedDefaultThoughtLevels.get(curModel) !== curThought) { this.probedDefaultThoughtLevels.set(curModel, curThought); probedUpdated = true; }
    }
    if (curModel && !curThought) {
      const currentModelId = typeof (res?.models as any)?.currentModelId === "string" ? (res!.models as any).currentModelId.trim() : "";
      if (currentModelId.startsWith(`${curModel}-`)) {
        const suffix = currentModelId.slice(curModel.length + 1).trim().toLowerCase();
        if (suffix && this.probedDefaultThoughtLevels.get(curModel) !== suffix) { this.probedDefaultThoughtLevels.set(curModel, suffix); probedUpdated = true; }
      }
    }
    const source = this.lastSessionCatalogSource;
    if (!source || !hasLiveModelSource(source)) return;
    const connKey = this.activeConnectionKey();
    const now = Date.now();
    const rawSig = JSON.stringify({ models: source.models ?? null, configOptions: source.configOptions ?? null });
    if (
      !probedUpdated
      && this.catalogHydratedFromSource
      && this.lastCatalogSourceSignature === rawSig
      && this.lastCatalogSourceConnKey === connKey
      && this.lastCatalogSourceSyncedAt !== undefined
      && (now - this.lastCatalogSourceSyncedAt) < CATALOG_REFRESH_TTL_MS
      && (expectedConnKey === undefined || connKey === expectedConnKey)
    ) {
      return;
    }
    if (expectedConnKey === undefined || connKey === expectedConnKey) {
      this.lastCatalogSourceSignature = rawSig;
      this.lastCatalogSourceConnKey = connKey;
      this.lastCatalogSourceSyncedAt = now;
    }
    this.syncCatalogToStorage((stored) => {
      if (expectedConnKey !== undefined && this.activeConnectionKey() !== expectedConnKey) return undefined;
      const live = buildModelCatalog(source, this.probedThoughtLevels.size > 0 ? this.probedThoughtLevels : undefined, this.contextLimitsByModel.size > 0 ? this.contextLimitsByModel : undefined, this.probedDefaultThoughtLevels.size > 0 ? this.probedDefaultThoughtLevels : undefined);
      if (live.length === 0) {
        if (this.lastCatalogSourceSignature === rawSig) this.lastCatalogSourceSignature = undefined;
        return undefined;
      }
      const merged = mergeDiscoveredCatalog(live, this.catalogHydratedFromSource ? [...this.catalog, ...stored.models] : stored.models, this.contextLimitsByModel);
      this.catalogHydratedFromSource = true;
      this.catalogUpdatedAt = now;
      this.cancelStaleCatalogProbeTimer();
      const mergedJson = JSON.stringify(merged), catalogChanged = mergedJson !== catalogJsonOf(this.catalog);
      catalogJsonCache.set(merged, mergedJson); this.catalog = merged;
      const cachedConn = this.connectionCatalogCache.get(connKey);
      this.rememberConnectionCatalog(connKey, cachedConn?.length ? mergeDiscoveredCatalog(live, cachedConn, this.contextLimitsByModel) : live, now);
      const shouldWrite = probedUpdated || catalogChanged || mergedJson !== JSON.stringify(stored.models) || this.probedThoughtLevels.size !== stored.probed.size || this.contextLimitsByModel.size !== stored.contextLimits.size || stored.updatedAt === undefined || (now - stored.updatedAt) >= CATALOG_REFRESH_TTL_MS;
      return { models: merged, shouldWrite, reload: catalogChanged, updatedAt: now };
    });
  }

  private recordModelContextLimit(rawModelId: string | undefined, size: number): void {
    const limit = typeof rawModelId === "string" && rawModelId.trim() ? posInt(size) : 0;
    if (!limit) return;
    const trimmed = rawModelId!.trim(), match = this.catalog.find((m) => m.id === trimmed || m.defaultAcpModelId === trimmed || m.variants.some((v) => v.acpModelId === trimmed));
    const baseId = match?.id ?? trimmed, prev = this.contextLimitsByModel.get(baseId);
    if (prev === limit) return;
    const prevEff = prev ?? defaultContextLimitForModel(baseId);
    this.contextLimitsByModel.set(baseId, limit);
    this.lastCatalogSourceSignature = undefined;
    if (match) this.catalog = this.catalog.map((m) => (m.id === baseId ? { ...m, contextLimit: limit } : m));
    this.syncCatalogToStorage((stored) => {
      this.contextLimitsByModel.set(baseId, limit);
      const next: AcpDiscoveredModel[] = this.catalogHydratedFromSource ? [...this.catalog] : [...stored.models], seen = new Set(next.map((m) => m.id));
      for (const m of stored.models) if (!seen.has(m.id)) { next.push(m); seen.add(m.id); }
      return { models: next.map((m) => (m.id === baseId ? { ...m, contextLimit: limit } : m)), shouldWrite: true };
    });
    if (match && limit !== prevEff) void this.reloadIfChanged();
  }

  getAgyVersion = () => this.lastKnownAgyVersion;
  setQuotaBridgeInfo = (info: QuotaBridgeStatusInfo) => { this.quotaBridgeInfo = { ...info }; };
  addStartupWarning(category: string, message: string): void {
    const cleanMsg = scrubSecrets(message ?? "").replace(/\s+/g, " ").trim().slice(0, 200), cleanCat = scrubSecrets(category ?? "").replace(/\s+/g, " ").trim().slice(0, 50) || "startup";
    if (cleanMsg) this.startupWarnings.push({ category: cleanCat, message: cleanMsg });
  }
  getStartupWarnings = () => this.startupWarnings.map((w) => ({ ...w }));
  hasSession = (sid: string) => this.sessions.has(sid);
  getActiveSessionCount = () => this.activeProcs.size;
  setSessionAgent(sid: string, agent: string) { const s = this.getOrCreateSession(sid); if (agent) { s.agent = agent; s.agentExplicit = true; } }
  getSessionCwd = (sid: string) => this.sessions.get(sid)?.cwd ?? this.defaultCwd;
  setSessionInstructions = (sid: string, ins: string | undefined) => { this.getOrCreateSession(sid).openCodeInstructions = ins?.trim() || undefined; };
  private getSkillCatalogGeneration = (): number =>
    this.skillCatalogGeneration + (this.skillBridgeHost ? this.skillBridgeHost.getCatalogGeneration() : 0);
  private clearSessionSkills(s: BridgeSession, includeEntries = false): void {
    s.resolvedOpenCodeSkills = s.resolvedOpenCodeSkillsGeneration = s.resolvedOpenCodeSkillsCwd = undefined;
    if (includeEntries) s.openCodeSkillsSignature = s.openCodeSkills = undefined;
  }
  setSessionSkills(sid: string, skills: readonly OpenCodeSkillEntry[]) {
    const s = this.getOrCreateSession(sid);
    if (skills.length === 0) { this.clearSessionSkills(s, true); return; }
    const nextSig = skillEntriesSignature(skills);
    const gen = this.getSkillCatalogGeneration();
    const unchanged = s.openCodeSkillsSignature === nextSig && s.resolvedOpenCodeSkillsGeneration === gen;
    s.openCodeSkills = skills;
    s.openCodeSkillsSignature = nextSig;
    if (!unchanged) this.clearSessionSkills(s);
  }
  private async resolveSessionSkillsCached(s: BridgeSession, entries: readonly OpenCodeSkillEntry[], cwd: string, precomputedSig?: string): Promise<readonly ResolvedOpenCodeSkill[]> {
    if (entries.length === 0) return [];
    const gen = this.getSkillCatalogGeneration();
    const sig = precomputedSig ?? (entries === s.openCodeSkills && s.openCodeSkillsSignature !== undefined
      ? s.openCodeSkillsSignature
      : skillEntriesSignature(entries));
    if (s.resolvedOpenCodeSkills !== undefined && s.openCodeSkillsSignature === sig && s.resolvedOpenCodeSkillsGeneration === gen && s.resolvedOpenCodeSkillsCwd === cwd) {
      return s.resolvedOpenCodeSkills;
    }
    const host = this.skillBridgeHost, listCatalog = host ? (dir: string) => host.listCatalogSkillsCached(dir) : undefined;
    const resolved = await resolveOpenCodeSkills(entries, cwd, { skillApi: this.ctx.skill, ...(listCatalog ? { listCatalog } : {}) });
    if (this.getSkillCatalogGeneration() === gen && (!s.openCodeSkillsSignature || s.openCodeSkillsSignature === sig)) {
      s.resolvedOpenCodeSkills = resolved.length > 0 ? resolved : undefined;
      s.resolvedOpenCodeSkillsGeneration = resolved.length > 0 ? gen : undefined;
      s.resolvedOpenCodeSkillsCwd = resolved.length > 0 ? cwd : undefined;
    }
    return resolved;
  }
  setSessionDate = (sid: string, d?: string) => { this.getOrCreateSession(sid).openCodeDate = d?.trim() || undefined; };

  private getOrCreateSession = (sid: string): BridgeSession =>
    this.sessions.get(sid) ?? (() => { const s: BridgeSession = { sessionID: sid, cwd: this.defaultCwd, agent: "build", lastActivityAt: Date.now(), lastError: null }; this.sessions.set(sid, s); this.syncReaperTimer(); return s; })();
  private loadAgentSystem = (cwd: string, id: string) => resolveAgentSystem(this.ctx.agent, id, cwd);
  private sessionStoredTurnContext(s: BridgeSession): AcpTurnContext {
    return {
      ...(s.agent ? { agent: s.agent } : {}), ...(s.openCodeInstructions ? { instructions: s.openCodeInstructions } : {}),
      ...(s.openCodeSkills ? { skills: s.openCodeSkills } : {}), ...(s.openCodeDate ? { date: s.openCodeDate } : {}),
    };
  }
  private async computeSessionInstructions(
    s: BridgeSession,
    turnCtx?: AcpTurnContext,
    storedCtx?: AcpTurnContext,
    bridgeFlags?: { readonly worktreeBridgeAttached?: boolean; readonly skillBridgeAttached?: boolean },
  ): Promise<{ readonly text?: string; readonly hash: string; readonly baseText?: string; readonly baseHash: string; readonly baseChunkHashes: readonly string[]; readonly bridgeText?: string; readonly bridgeHash: string }> {
    const wtAttached = bridgeFlags?.worktreeBridgeAttached ?? (s.worktreeBridgeAttached === true);
    const skAttached = bridgeFlags?.skillBridgeAttached ?? (s.skillBridgeAttached === true);
    const needsMcpRefresh = Boolean(this.codeModeEnabled && this.codeModeHost && !this.codeModeWarning);
    const skillsTurn = turnCtx?.skills ?? storedCtx?.skills;
    const skillsGenBefore = this.getSkillCatalogGeneration();
    const skillsSig = skillsTurn?.length
      ? (skillsTurn === s.openCodeSkills && s.openCodeSkillsSignature !== undefined ? s.openCodeSkillsSignature : skillEntriesSignature(skillsTurn))
      : undefined;
    const needsSkills = Boolean(skillsTurn?.length && this.isSkillBridgeEnabled());
    const [proxiedMcpNames, resolvedSk] = await Promise.all([
      needsMcpRefresh ? this.codeModeHost!.refreshProxiedMcpNames() : Promise.resolve(undefined),
      needsSkills
        ? this.resolveSessionSkillsCached(s, skillsTurn!, s.cwd, skillsSig)
        : Promise.resolve(undefined),
    ]);
    const codeBlock = proxiedMcpNames && this.codeModeHost ? buildCodeModeInstructionBlock(proxiedMcpNames, this.codeModeHost.getOpenCodeToolNames()) : undefined;
    const wtBlock = wtAttached && this.worktreesEnabled && !this.worktreeBridgeWarning && this.worktreeBridgeHost ? buildOpenCodeWorktreeInstructionBlock(this.worktreeBridgeHost.getAvailableToolNames()) : undefined;
    const stableSkillsSig = skillsSig !== undefined && s.openCodeSkillsSignature === skillsSig && this.getSkillCatalogGeneration() === skillsGenBefore ? skillsSig : undefined;
    const skBlock = resolvedSk?.length
      ? await buildOpenCodeSkillsInstructionBlockAsync(resolvedSk, s.cwd, {
          useMcp: skAttached && !this.skillBridgeWarning,
          catalogGen: this.getSkillCatalogGeneration(),
          ...(stableSkillsSig !== undefined ? { signature: stableSkillsSig } : {}),
        })
      : undefined;
    const bridgeText = [codeBlock, wtBlock, skBlock].filter(Boolean).join("\n\n") || undefined;
    const baseText = (turnCtx?.instructions ?? storedCtx?.instructions)?.trim() || undefined;
    const cached = s.cachedInstructions;
    if (cached && cached.baseText === baseText && cached.bridgeText === bridgeText) return cached;
    const text = [bridgeText, baseText].filter(Boolean).join("\n\n") || undefined;
    const hash = text ? hashNormalizedText(text) : "";
    const baseHash = baseText ? hashNormalizedText(baseText) : "";
    let cachedBaseChunkHashes: readonly string[] | undefined;
    const bridgeHash = bridgeText ? hashNormalizedText(bridgeText) : "";
    const entry = {
      ...(text ? { text } : {}),
      hash,
      ...(baseText ? { baseText } : {}),
      baseHash,
      get baseChunkHashes(): readonly string[] {
        return (cachedBaseChunkHashes ??= baseText ? splitBaseInstructionChunks(baseText).map((c) => hashNormalizedText(c)) : []);
      },
      ...(bridgeText ? { bridgeText } : {}),
      bridgeHash,
    };
    s.cachedInstructions = entry;
    return entry;
  }
  private isSubagentBrokerEnabled = () => Boolean(this.bridgeOptions.subagentBroker?.isEnabled);
  private isSkillBridgeEnabled = () => this.skillsEnabled && Boolean(this.skillBridgeHost?.isEnabled);

  private async revokeSessionCapabilities(sid: string, options?: { readonly preserveSubagentRuns?: boolean }): Promise<void> {
    for (const h of [this.codeModeHost, this.skillBridgeHost, this.worktreeBridgeHost]) await h?.revokeSession(sid).catch(() => {});
    await this.bridgeOptions.subagentBroker?.revokeSession(sid, options?.preserveSubagentRuns ? { cancelActiveRuns: false } : undefined).catch(() => {});
  }

  private recordSessionConfigOptions(s: BridgeSession, res?: { readonly models?: any; readonly configOptions?: any }): void {
    const cfgOpts = Array.isArray(res?.configOptions) ? res.configOptions : [];
    const modelOpt = cfgOpts.find((c: any) => c?.id === "model");
    const thoughtOpt = cfgOpts.find((c: any) => c?.id === "thought_level");
    if (modelOpt) {
      s.hasConfigModelOption = true;
      if (typeof modelOpt.currentValue === "string" && modelOpt.currentValue.trim()) s.lastBaseModelId = modelOpt.currentValue.trim();
    }
    if (thoughtOpt) {
      s.hasConfigThoughtOption = Array.isArray(thoughtOpt.options) && thoughtOpt.options.length > 0;
      if (typeof thoughtOpt.currentValue === "string" && thoughtOpt.currentValue.trim()) s.lastServerThoughtLevel = thoughtOpt.currentValue.trim().toLowerCase();
    }
  }

  private resetSessionProcFields(s: BridgeSession, proc?: AcpProcess): void {
    if (!proc || s.proc === proc) {
      Object.assign(s, {
        proc: undefined, acpSessionId: undefined, authIdentity: undefined, lastModelId: undefined, pendingModelId: undefined, lastAppliedThoughtLevel: undefined,
        supportsAudio: undefined, supportsSystemPromptAppend: undefined, systemPromptAppendedHash: undefined, systemPromptAppendedBaseHash: undefined, systemPromptAppendedBridgeHash: undefined, systemPromptAppendedBaseChunkHashes: undefined, systemPromptAppendedAgent: undefined, systemPromptAppendedAgentHash: undefined, lastPositiveContextUsed: undefined, lastPositiveContextModelId: undefined,
        hasConfigModelOption: undefined, lastBaseModelId: undefined, lastServerThoughtLevel: undefined, hasConfigThoughtOption: undefined,
        subagentAttached: undefined, subagentDesired: undefined, subagentOmittedForCatalog: undefined, subagentAgent: undefined,
        skillBridgeDesired: undefined, skillBridgeAttached: undefined, codeModeDesired: undefined, worktreeBridgeDesired: undefined, worktreeBridgeAttached: undefined, hasPluginHostedMcp: undefined, lastMcpSignature: undefined, eagerMcpServers: undefined,
      });
    }
  }

  private trackBackgroundTeardown(proc: AcpProcess, promise: Promise<void>): void {
    this.teardownProcs.add(proc);
    this.pendingTeardowns.add(promise);
    void promise.finally(() => {
      this.teardownProcs.delete(proc);
      this.pendingTeardowns.delete(promise);
    });
  }

  private async clearSessionProc(s: BridgeSession, proc: AcpProcess | undefined, opts?: { readonly graceMs?: number; readonly closeAcpId?: string; readonly closeTimeoutMs?: number; readonly disposeProc?: boolean }): Promise<void> {
    this.resetSessionProcFields(s, proc);
    if (!proc) return;
    this.intentionallyDisposed.add(proc); this.deleteActiveProc(proc);
    if (opts?.closeAcpId && proc.supportsCloseSession()) await proc.closeSession(opts.closeAcpId, opts.closeTimeoutMs ?? TEARDOWN_CLOSE_SESSION_TIMEOUT_MS);
    if (opts?.disposeProc !== false) await proc.dispose(opts?.graceMs).catch(() => {});
  }

  private async buildMcpServers(sessionID: string, cwd: string, includeSubagents = true, parentAgent?: string, includeSkills = false, includeWorktrees = true, includeMcpForward = true, activeModelID?: string) {
    if (this.codeModeEnabled && this.codeModeHost && !this.codeModeRuntimePrewarmed) {
      this.codeModeRuntimePrewarmed = true;
      void prewarmCodeModeRuntime().catch(() => {});
    }
    const servers: AcpMcpServer[] = [], eagerServerNames: string[] = [];
    let subagentWarning = this.bridgeOptions.subagentWarning, hasPluginHostedMcp = false;
    type AttachResult = { readonly srv?: AcpMcpServer; readonly attached: boolean };
    const attach = async (host: { readonly revokeSession: (id: string) => Promise<void> } | undefined, include: boolean, build: () => Promise<AcpMcpServer | undefined>, setW: (w: string | undefined) => void): Promise<AttachResult> => {
      if (!host) return { attached: false };
      if (!include) { setW(undefined); await host.revokeSession(sessionID).catch(() => {}); return { attached: false }; }
      try {
        const srv = await build(); setW(undefined);
        return srv ? { srv, attached: true } : { attached: false };
      } catch (err) { setW(scrubSecrets(err instanceof Error ? err.message : String(err))); await host.revokeSession(sessionID).catch(() => {}); return { attached: false }; }
    };
    const [codeRes, skillRes, worktreeRes, subagentRes] = await Promise.all([
      attach(this.codeModeHost, this.codeModeEnabled, () => this.codeModeHost!.buildMcpServer(sessionID, cwd), (w) => { this.codeModeWarning = w; }),
      attach(this.skillBridgeHost, this.skillsEnabled && includeSkills, () => this.skillBridgeHost!.buildMcpServer(sessionID, cwd), (w) => { this.skillBridgeWarning = w; }),
      attach(this.worktreeBridgeHost, this.worktreesEnabled && includeWorktrees, () => this.worktreeBridgeHost!.buildMcpServer(sessionID, cwd), (w) => { this.worktreeBridgeWarning = w; }),
      attach(this.bridgeOptions.subagentBroker, includeSubagents, () => this.bridgeOptions.subagentBroker!.buildMcpServer(sessionID, cwd, parentAgent, activeModelID), (w) => { subagentWarning = w ?? this.bridgeOptions.subagentWarning; this.subagentWarning = subagentWarning ? scrubSecrets(subagentWarning) : undefined; }),
    ]);
    for (const res of [codeRes, skillRes, worktreeRes, subagentRes]) {
      if (res.srv) { servers.push(res.srv); eagerServerNames.push(res.srv.name); hasPluginHostedMcp = true; }
    }
    if (includeMcpForward && this.bridgeOptions.getOpenCodeMcpServers) {
      const fwd = buildForwardedMcpServers(this.bridgeOptions.getOpenCodeMcpServers(), this.bridgeOptions.mcpForward);
      servers.push(...fwd.servers); this.forwardedMcpNames = fwd.names;
    } else if (includeMcpForward) this.forwardedMcpNames = [];
    this.subagentWarning = subagentWarning ? scrubSecrets(subagentWarning) : undefined;
    return { servers, eagerServerNames: eagerServerNames as readonly string[], subagentWarning, subagentServerAttached: subagentRes.attached, skillServerAttached: skillRes.attached, worktreeServerAttached: worktreeRes.attached, hasPluginHostedMcp };
  }

  private refreshCodeModeRuntimeDiagnosticAsync(): Promise<void> {
    this.codeModeRuntimeDiagnosticPromise ??= resolveCodeModeRuntimeDiagnosticAsync()
      .then((diagnostic) => { this.cachedCodeModeRuntimeDiagnostic = { diagnostic, at: Date.now() }; })
      .catch(() => {})
      .finally(() => { this.codeModeRuntimeDiagnosticPromise = undefined; });
    return this.codeModeRuntimeDiagnosticPromise;
  }

  getStatusSnapshot(sessionID?: string): AgyStatusSnapshot {
    const now = Date.now(), diag = this.codeModeEnabled ? this.codeModeHost?.getDiagnostics() : undefined;
    let codeMode: AgyStatusSnapshot["bridges"]["codeMode"];
    if (!this.codeModeEnabled || !this.codeModeHost) {
      codeMode = { state: "disabled" };
    } else if (this.codeModeWarning) {
      codeMode = { state: "unavailable", warning: scrubSecrets(this.codeModeWarning) };
    } else {
      const runtimeError = !this.codeModeHost.nodeBinary ? (() => {
        if (this.hasInjectedResolveCodeModeRuntimeDiagnostic) {
          try { return codeModeRuntimeError(this.resolveCodeModeRuntimeFn()); }
          catch (err) { return scrubSecrets(err instanceof Error ? err.message : String(err)); }
        }
        const cached = this.cachedCodeModeRuntimeDiagnostic;
        if (cached && Date.now() - cached.at < 60_000) return codeModeRuntimeError(cached.diagnostic);
        void this.refreshCodeModeRuntimeDiagnosticAsync();
        return undefined;
      })() : undefined;
      codeMode = runtimeError
        ? { state: "unavailable", warning: runtimeError }
        : {
            state: "enabled", openCodeTools: this.codeModeHost.getOpenCodeToolNames(), proxiedMcps: this.codeModeHost.getProxiedMcpNames(),
            connectedMcps: diag?.connectedMcps ?? [], activeExecutions: diag?.activeExecutions ?? 0,
            ...(diag?.activeCalls?.length ? { activeCalls: diag.activeCalls.slice(0, 10).map((call) => ({ tool: call.tool, status: call.status, ...(call.durationMs !== undefined ? { durationMs: call.durationMs } : {}) })) } : {}),
            ...(diag?.recentExecutions?.length ? { recentExecutions: diag.recentExecutions.slice(-5).map((r) => ({ ok: r.ok, durationMs: r.durationMs, tools: [...new Set(r.toolCalls.map((c) => c.tool))].slice(0, 6), ...(r.error ? { error: r.error.slice(0, 120) } : {}) })) } : {}),
            ...(this.codeModeHost.nodeBinary ? { workerNode: this.codeModeHost.nodeBinary } : {}), ...(this.codeModeHost.workerPath ? { workerPath: this.codeModeHost.workerPath } : {}),
          };
    }
    const skInfo = this.skillsEnabled ? this.skillBridgeHost?.getStatusInfo() : undefined, wtInfo = this.worktreesEnabled ? this.worktreeBridgeHost?.getStatusInfo() : undefined;
    const skills: AgyStatusSnapshot["bridges"]["skills"] = !this.skillsEnabled ? { state: "disabled" } : this.skillBridgeWarning ? { state: "unavailable", warning: scrubSecrets(this.skillBridgeWarning) } : skInfo?.enabled ? { state: "enabled", activeSessions: skInfo.activeSessions } : { state: "disabled" };
    const worktrees: AgyStatusSnapshot["bridges"]["worktrees"] = !this.worktreesEnabled ? { state: "disabled" } : this.worktreeBridgeWarning ? { state: "unavailable", warning: scrubSecrets(this.worktreeBridgeWarning) } : wtInfo?.enabled ? { state: "enabled", tools: wtInfo.tools, activeSessions: wtInfo.activeSessions } : { state: "disabled" };
    const saInfo = this.bridgeOptions.subagentBroker?.getStatusInfo();
    const subagents: AgyStatusSnapshot["bridges"]["subagents"] = this.subagentWarning ? { state: "unavailable", warning: scrubSecrets(this.subagentWarning) } : saInfo ? { ...saInfo } : { state: "disabled" };
    const forwardedMcp = this.forwardedMcpNames.length > 0 ? [...this.forwardedMcpNames] : this.bridgeOptions.getOpenCodeMcpServers ? buildForwardedMcpServers(this.bridgeOptions.getOpenCodeMcpServers(), this.bridgeOptions.mcpForward).names : [];

    let agyBinaryPath: string | undefined, agyBinaryError: string | undefined;
    try { const d = this.resolveBinaryDiagnosticSync(); if (d.error) agyBinaryError = scrubSecrets(d.error); else if (d.path) agyBinaryPath = d.path; }
    catch (err) { agyBinaryError = scrubSecrets(err instanceof Error ? err.message : String(err)); }

    let authSummary = this.lastAuthSummary;
    if (!authSummary) {
      try { const d = resolveAuthMethodDetailed(this.bridgeOptions.authMethod); authSummary = { ...(d.method ? { method: d.method } : {}), source: d.source, ...(d.warning ? { warning: d.warning } : {}) }; }
      catch { authSummary = { source: "cached-login" }; }
    }
    const lastQuota = getLastSeenAgyQuota({ ...(agyBinaryPath ? { binary: agyBinaryPath } : {}), authMethod: authSummary.method ?? this.bridgeOptions.authMethod, apiKeyFingerprint: authSummary.apiKeyFingerprint, nowMs: now });
    const cachedQuota = lastQuota && lastQuota.snapshot.buckets.length > 0 ? { buckets: lastQuota.snapshot.buckets, ageMs: lastQuota.ageMs } : undefined;
    const qInfo = this.quotaBridgeInfo, target = sessionID ? this.sessions.get(sessionID) : this.sessions.size === 1 ? [...this.sessions.values()][0] : undefined;
    let session: AgyStatusSnapshot["session"];
    if (target) {
      const skCount = target.resolvedOpenCodeSkills?.length ?? target.openCodeSkills?.length ?? 0;
      const sessionSkills = !this.isSkillBridgeEnabled() ? undefined : target.skillBridgeAttached ? { state: "attached" as const, count: skCount } : skCount > 0 ? { state: "detached" as const, count: skCount } : target.skillBridgeDesired === false ? { state: "none" as const, count: 0 } : undefined;
      const busy = Boolean(target.activeTurn), idleMs = !busy && target.lastActivityAt > 0 ? Math.max(0, now - target.lastActivityAt) : undefined;
      const subagentsOmittedReason = this.isSubagentBrokerEnabled() && target.isChildSession
        ? ("child session" as const)
        : target.subagentOmittedForCatalog
          ? ("no eligible subagents" as const)
          : target.subagentDesired === false && this.isSubagentBrokerEnabled()
            ? ("orchestrator" as const)
            : undefined;
      session = {
        sessionID: target.sessionID, agent: target.agent, ...(target.lastModelId ? { modelId: target.lastModelId } : {}),
        busy, liveProcess: Boolean(target.proc && !target.proc.isClosed), ...(target.acpSessionId ? { acpSessionId: target.acpSessionId } : {}), ...(idleMs !== undefined ? { idleMs } : {}),
        cwd: target.cwd, revertStaged: Boolean(target.revertStaged), ...(target.lastError ? { lastError: scrubSecrets(target.lastError, this.activeAuthSecrets()) } : {}),
        ...(sessionSkills ? { skills: sessionSkills } : {}), ...(subagentsOmittedReason ? { subagentsOmittedReason } : {}),
        ...(typeof target.lastContextUsed === "number" ? { contextUsed: target.lastContextUsed } : {}),
        ...(typeof target.lastContextSize === "number" && target.lastContextSize > 0 ? { contextSize: target.lastContextSize } : {}),
        ...(target.lastSteps?.length ? { stepsSummary: formatStepsTitle(target.lastSteps) } : {}),
        permissionWaits: (target.permissionWaits ?? []).slice(-3).map((w) => ({ tool: w.tool, durationText: this.formatWaitDuration(w.durationMs), outcome: w.outcome })),
      };
    }
    const cooldowns = this.getActiveCooldowns(now);
    const tosDisabled = this.getTosDisabledState();
    const apiKeyMissing = authSummary.method === "gemini-api-key" && !authSummary.apiKeyFingerprint && !hasEnvGeminiApiKey();
    const activeTurns = [...this.sessions.values()].filter((sess) => Boolean(sess.activeTurn)).length;
    return {
      pluginVersion: PLUGIN_VERSION, ...(this.lastKnownAgyVersion ? { agyVersion: this.lastKnownAgyVersion } : {}),
      ...(agyBinaryPath ? { agyBinaryPath } : {}), ...(agyBinaryError ? { agyBinaryError } : {}),
      ...(typeof this.lastKnownCommandCount === "number" ? { nativeCommandCount: this.lastKnownCommandCount } : {}),
      auth: { ...(authSummary.method ? { method: authSummary.method } : {}), source: authSummary.source, ...(authSummary.connectionLabel ? { connectionLabel: authSummary.connectionLabel } : {}), ...(this.lastKnownAccountTier ? { tier: this.lastKnownAccountTier } : {}), ...(authSummary.warning ? { warning: scrubSecrets(authSummary.warning) } : {}), ...(apiKeyMissing ? { apiKeyMissing: true } : {}) },
      sessions: { tracked: this.sessions.size, liveProcesses: this.activeProcs.size, activeTurns },
      catalog: { total: this.catalog.length, deprecated: this.catalog.filter((m) => m.deprecated).length },
      ...(cachedQuota ? { cachedQuota } : {}),
      bridges: { codeMode, skills, worktrees, subagents, forwardedMcp, quotaBridge: { enabled: qInfo.enabled, active: qInfo.active, ...(qInfo.url ? { url: qInfo.url } : {}), fallback: Boolean(qInfo.fallback || (qInfo.requestedPort !== undefined && qInfo.port !== undefined && qInfo.requestedPort !== qInfo.port)) } },
      ...(session ? { session } : {}), ...(tosDisabled ? { tosDisabled: { reason: tosDisabled.reason } } : {}),
      warnings: [...this.startupWarnings.map((w) => ({ category: w.category, message: scrubSecrets(w.message) })), ...(this.duplicateConnectionWarning ? [{ category: "auth", message: scrubSecrets(this.duplicateConnectionWarning) }] : [])], cooldowns,
    };
  }

  getStatusSummary = (sid?: string, opts?: AgyStatusFormatOptions) => formatStatusPlain(this.getStatusSnapshot(sid), opts);
  getStatusMarkdown = (sid?: string, opts?: AgyStatusFormatOptions) => formatStatusMarkdown(this.getStatusSnapshot(sid), opts);
  getStatusFormatted = (sid?: string, opts?: AgyStatusFormatOptions): { readonly summary: string; readonly markdown: string } => {
    const snap = this.getStatusSnapshot(sid);
    return { summary: formatStatusPlain(snap, opts), markdown: formatStatusMarkdown(snap, opts) };
  };

  private loadPersistedCooldown = (): Promise<void> => {
    const identity = this.lastAuthIdentity;
    if (this.cooldownLoadPromise && this.cooldownLoadIdentity === identity) return this.cooldownLoadPromise;
    this.cooldownLoadIdentity = identity;
    return (this.cooldownLoadPromise = (async () => {
      const raw = await this.storeGet<Record<string, any>>(COOLDOWN_STORAGE_KEY);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      const persistedId = typeof raw.identity === "string" && raw.identity.trim() ? raw.identity.trim() : undefined;
      if (persistedId !== undefined && this.lastAuthIdentity !== undefined && persistedId !== this.lastAuthIdentity) return;
      if (persistedId !== undefined) this.persistedCooldownIdentity = persistedId;
      const now = Date.now();
      for (const bucket of COOLDOWN_BUCKETS) {
        const val = raw[bucket], existing = this.cooldownsByBucket.get(bucket);
        if (val && typeof val.until === "number" && val.until > now && (!existing || val.until > existing.until)) {
          this.cooldownsByBucket.set(bucket, {
            until: val.until, reason: typeof val.reason === "string" ? val.reason : "upstream error",
            ...(val.kind === "unavailable" || val.kind === "allowance" || val.kind === "burst" ? { kind: val.kind } : {}),
            ...(typeof val.retrySeconds === "number" && Number.isFinite(val.retrySeconds) && val.retrySeconds > 0 ? { retrySeconds: val.retrySeconds } : {}),
            ...(typeof val.startedAt === "number" && Number.isFinite(val.startedAt) && val.startedAt > 0 ? { startedAt: val.startedAt } : {}),
            ...(typeof val.lastQuotaCheckAt === "number" && Number.isFinite(val.lastQuotaCheckAt) && val.lastQuotaCheckAt > 0 ? { lastQuotaCheckAt: val.lastQuotaCheckAt } : {}),
          });
        }
      }
      const loaded = this.getGlobalBlockState();
      if (loaded.kind !== "none") this.lastEmittedBlockKey = `${loaded.kind}|${loaded.untilMs ?? ""}|${loaded.message ?? ""}`;
    })());
  };

  private persistCooldowns(now = Date.now()): void {
    const snap: Record<string, unknown> = {};
    for (const [k, v] of this.cooldownsByBucket) if (v.until > now) snap[k] = v; else this.cooldownsByBucket.delete(k);
    if (Object.keys(snap).length > 0) {
      const id = this.lastAuthIdentity ?? this.persistedCooldownIdentity;
      if (id !== undefined) snap.identity = id;
    }
    void this.storeSet(COOLDOWN_STORAGE_KEY, snap);
  }

  private tripCircuitBreaker(reason: string, bucket: CooldownBucket, c?: QuotaErrorClassification): CooldownEntry {
    if (this.lastAuthIdentity) this.persistedCooldownIdentity = this.lastAuthIdentity;
    const now = Date.now(), parsedMs = bucket !== "global" && c?.kind !== "unavailable" && typeof c?.retrySeconds === "number" && Number.isFinite(c.retrySeconds) && c.retrySeconds > 0 ? Math.round(c.retrySeconds * 1000) : 0;
    const durationMs = Math.min(COOLDOWN_MAX_MS, Math.max(COOLDOWN_MIN_MS, parsedMs)), existing = this.cooldownsByBucket.get(bucket);
    const entry: CooldownEntry = {
      until: existing && existing.until > now ? Math.max(existing.until, now + durationMs) : now + durationMs,
      reason: scrubSecrets(reason, this.activeAuthSecrets()).trim().slice(0, 180),
      startedAt: now,
      ...(c ? { kind: c.kind } : {}),
      ...(c?.retrySeconds !== undefined ? { retrySeconds: c.retrySeconds } : {}),
    };
    this.cooldownsByBucket.set(bucket, entry); this.persistCooldowns(now);
    if (bucket === "global") { void this.disposeWarmProc(); void this.disposeBtwWarmProc(); this.notifyBlockStateChanged(); }
    return entry;
  }

  private latchTosDisabled(identity: string | undefined, reason: string): string {
    const trimmed = scrubSecrets(reason, this.activeAuthSecrets()).trim().slice(0, 180), resolvedId = identity ?? this.lastAuthIdentity ?? "default";
    this.tosDisabledState = { identity: resolvedId, reason: trimmed }; void this.disposeWarmProc(); void this.disposeBtwWarmProc(); this.notifyBlockStateChanged({ identity: resolvedId });
    return trimmed;
  }

  private clearGlobalBreaker() { if (this.cooldownsByBucket.delete("global")) { this.persistCooldowns(); this.notifyBlockStateChanged(); } }
  private clearAllBreakers() { this.persistedCooldownIdentity = undefined; if (this.cooldownsByBucket.size > 0) { const hadG = this.cooldownsByBucket.has("global"); this.cooldownsByBucket.clear(); this.persistCooldowns(); if (hadG) this.notifyBlockStateChanged(); } }

  private notifyBlockStateChanged(options?: { readonly force?: boolean; readonly identity?: string }): void {
    if (this.disposed) return;
    const next = this.getGlobalBlockState(options?.identity), key = `${next.kind}|${next.untilMs ?? ""}|${next.message ?? ""}`;
    if (!options?.force && key === this.lastEmittedBlockKey) return;
    this.lastEmittedBlockKey = key;
    try { this.bridgeOptions.onBlockStateChanged?.(next); } catch {}
  }

  getLastAuthIdentity = () => this.lastAuthIdentity;
  getTosDisabledState(identity?: string) {
    if (!this.tosDisabledState) return undefined;
    const active = identity ?? this.lastAuthIdentity;
    return active && this.tosDisabledState.identity !== "default" && this.tosDisabledState.identity !== active ? undefined : this.tosDisabledState;
  }

  getGlobalBlockState(identity?: string): AgyBlockState {
    const tos = this.getTosDisabledState(identity);
    if (tos) return { kind: "tos_disabled", message: formatTosDisabledMessage(tos.reason) };
    const now = Date.now(), g = this.cooldownsByBucket.get("global");
    return g && g.until > now ? { kind: "cooldown", untilMs: g.until, message: formatCircuitOpenMessage({ ...g, bucket: "global" }, now) } : { kind: "none" };
  }
  async checkGlobalBlockState(identity?: string) { await this.loadPersistedCooldown(); return this.getGlobalBlockState(identity); }
  getGlobalBlockReason = (identity?: string) => this.getGlobalBlockState(identity).message;
  async checkGlobalBlockReason(identity?: string) { return (await this.checkGlobalBlockState(identity)).message; }
  recordUsageFailure = (err: unknown, auth?: { readonly authMethod?: string; readonly apiKey?: string; readonly identity?: string }) =>
    this.recordUpstreamFailure(err instanceof Error ? err.message : String(err ?? ""), { quotaBucket: "global", secrets: auth?.apiKey ? [auth.apiKey] : undefined, identity: auth?.identity });

  private recordUpstreamFailure(errorText: string, options?: { readonly modelID?: string; readonly quotaBucket?: CooldownBucket; readonly secrets?: readonly string[]; readonly identity?: string }): AgyBlockState {
    const text = scrubSecrets(errorText ?? "", this.activeAuthSecrets(options?.secrets)).trim();
    if (this.disposed || !text) return this.getGlobalBlockState();
    if (options?.identity !== undefined && this.lastAuthIdentity !== undefined && options.identity !== this.lastAuthIdentity) return this.getGlobalBlockState();
    if (isTosDisabledError(text)) { this.latchTosDisabled(options?.identity ?? this.lastAuthIdentity, text); this.tripCircuitBreaker(text, "global"); }
    else if (isGlobalBreakerError(text)) this.tripCircuitBreaker(text, "global");
    else if (isQuotaFailureError(text)) this.tripCircuitBreaker(text, options?.quotaBucket ?? quotaBucketForModel(options?.modelID ?? ""), classifyQuotaError(text));
    else if (isAuthFailureText(text)) { this.reportAuthConnectionStatus(text, options?.secrets); return this.getGlobalBlockState(); }
    else return this.getGlobalBlockState();
    this.notifyBlockStateChanged();
    return this.getGlobalBlockState();
  }

  getActiveCooldowns(now = Date.now()): readonly AgyCooldownInfo[] {
    return COOLDOWN_BUCKETS.flatMap((bucket) => {
      const c = this.cooldownsByBucket.get(bucket);
      return c && c.until > now
        ? [{ bucket, remainingSec: Math.max(1, Math.ceil((c.until - now) / 1000)), untilMs: c.until, reason: scrubSecrets(c.reason), ...(c.kind ? { kind: c.kind } : {}) }]
        : [];
    });
  }

  needsFreshQuotaForCooldownReconciliation(lastSeenFetchedAtMs?: number, now = Date.now()): boolean {
    if (this.getGlobalBlockState().kind !== "none") return false;
    return NON_GLOBAL_COOLDOWN_BUCKETS.some((bucket) => {
      const c = this.cooldownsByBucket.get(bucket);
      if (!c || c.until <= now || c.kind === "unavailable") return false;
      const pastFloor = c.startedAt === undefined || now >= c.startedAt + COOLDOWN_MIN_MS;
      const staleSnapshot = lastSeenFetchedAtMs === undefined || (c.startedAt !== undefined && lastSeenFetchedAtMs < c.startedAt + COOLDOWN_MIN_MS);
      return pastFloor && staleSnapshot;
    });
  }

  reconcileCooldownsFromQuota(
    buckets: readonly AgyQuotaBucket[],
    options?: { readonly fetchedAtMs?: number; readonly nowMs?: number },
  ): readonly QuotaBucket[] {
    if (this.getGlobalBlockState().kind !== "none") return [];
    const now = options?.nowMs ?? Date.now();
    const fetchedAtMs = options?.fetchedAtMs;
    const grouped = new Map<QuotaBucket, AgyQuotaBucket[]>();
    for (const row of buckets) {
      const bucket = quotaBucketForAgyQuotaRow(row);
      let list = grouped.get(bucket);
      if (!list) { list = []; grouped.set(bucket, list); }
      list.push(row);
    }
    const cleared: QuotaBucket[] = [];
    for (const bucket of NON_GLOBAL_COOLDOWN_BUCKETS) {
      const c = this.cooldownsByBucket.get(bucket);
      if (!c || c.until <= now || c.kind === "unavailable") continue;
      if (c.startedAt !== undefined) {
        const floorAt = c.startedAt + COOLDOWN_MIN_MS;
        if (now < floorAt || fetchedAtMs === undefined || fetchedAtMs < floorAt) continue;
      }
      const matching = grouped.get(bucket) ?? [];
      if (matching.length > 0 && matching.every((b) => Number.isFinite(b.percentRemaining) && b.percentRemaining > 0)) {
        this.cooldownsByBucket.delete(bucket);
        cleared.push(bucket);
      }
    }
    if (cleared.length > 0) this.persistCooldowns(now);
    return cleared;
  }

  private async maybeRecoverBucketCooldown(
    modelID: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<(CooldownEntry & { readonly bucket: CooldownBucket }) | undefined> {
    if (options?.signal?.aborted) return undefined;
    const initial = this.cooldownForModel(modelID);
    if (!initial) return undefined;
    if (
      initial.bucket === "global"
      || initial.kind === "unavailable"
      || this.getGlobalBlockState().kind !== "none"
      || !this.bridgeOptions.fetchQuotaForRecovery
    ) {
      return initial;
    }
    const bucket = initial.bucket;
    let probe = this.quotaRecoveryProbeByBucket.get(bucket);
    if (!probe) {
      const now = Date.now();
      const intervalMs = this.bridgeOptions.quotaRecoveryCheckIntervalMs ?? QUOTA_RECOVERY_PROBE_INTERVAL_MS;
      if (initial.startedAt !== undefined && now < initial.startedAt + COOLDOWN_MIN_MS) return initial;
      if (initial.lastQuotaCheckAt !== undefined && now - initial.lastQuotaCheckAt < intervalMs) return initial;
      probe = (async () => {
        try {
          const auth = await this.resolveAuth().catch(() => undefined);
          if (this.disposed) return;
          if (this.getGlobalBlockState(auth?.identity).kind !== "none") return;
          const current = this.cooldownsByBucket.get(bucket);
          const stampAt = Date.now();
          if (!current || current.until <= stampAt || current.kind === "unavailable") return;
          this.cooldownsByBucket.set(bucket, { ...current, lastQuotaCheckAt: stampAt });
          this.persistCooldowns(stampAt);
          try {
            const snap = await this.bridgeOptions.fetchQuotaForRecovery!({
              auth,
              signal: this.disposeAbort.signal,
              timeoutMs: 10_000,
            });
            if (this.disposed) return;
            if (auth?.identity && this.lastAuthIdentity && auth.identity !== this.lastAuthIdentity) return;
            this.reconcileCooldownsFromQuota(snap.buckets, { fetchedAtMs: snap.fetchedAtMs ?? Date.now() });
          } catch (err) {
            if (this.disposed || this.disposeAbort.signal.aborted || isAbortError(err)) return;
            this.recordUsageFailure(err, { authMethod: auth?.method, apiKey: auth?.apiKey, identity: auth?.identity });
          }
        } finally {
          if (this.quotaRecoveryProbeByBucket.get(bucket) === probe) {
            this.quotaRecoveryProbeByBucket.delete(bucket);
          }
        }
      })();
      this.quotaRecoveryProbeByBucket.set(bucket, probe);
    }
    await awaitAbortableRace(probe, options?.signal);
    if (options?.signal?.aborted) return undefined;
    return this.cooldownForModel(modelID);
  }

  private cooldownForModel(modelID: string): (CooldownEntry & { readonly bucket: CooldownBucket }) | undefined {
    const now = Date.now(), g = this.cooldownsByBucket.get("global");
    if (g && g.until > now) return { ...g, bucket: "global" };
    const bucket = quotaBucketForModel(modelID), b = this.cooldownsByBucket.get(bucket);
    return b && b.until > now ? { ...b, bucket } : undefined;
  }

  getModelBlockReason(modelID: string): string | undefined {
    const tos = this.getTosDisabledState(this.getLastAuthIdentity());
    if (tos) return formatTosDisabledMessage(tos.reason);
    const cooldown = this.cooldownForModel(modelID);
    return cooldown ? formatCircuitOpenMessage(cooldown) : undefined;
  }

  getAcpSessionId(sessionID: string): string | undefined {
    if (!sessionID) return undefined;
    return this.sessions.get(sessionID)?.acpSessionId;
  }

  getAcpSessionIds(sessionID: string): readonly string[] {
    const s = sessionID ? this.sessions.get(sessionID) : undefined;
    if (!s) return [];
    const ids = s.knownAcpSessionIds ? [...s.knownAcpSessionIds] : [];
    if (s.acpSessionId && !ids.includes(s.acpSessionId)) ids.push(s.acpSessionId);
    return ids;
  }

  private async loadStoredKnownAcpSessionIds(sessionID: string): Promise<string[]> {
    const raw = await this.storeGet<unknown>(`${KEY_PREFIX.knownSessions}${sessionID}`);
    return Array.isArray(raw) ? normalizeKnownAcpSessionIds(raw).slice(-KNOWN_ACP_SESSION_IDS_MAX) : [];
  }

  private async recordKnownAcpSessionId(s: BridgeSession, acpSessionId: string, existing?: readonly string[]): Promise<void> {
    const id = acpSessionId.trim();
    if (!id) return;
    const next = normalizeKnownAcpSessionIds([...(existing ?? []), ...(s.knownAcpSessionIds ?? [])], id);
    next.push(id);
    while (next.length > KNOWN_ACP_SESSION_IDS_MAX) next.shift();
    s.knownAcpSessionIds = next;
    await this.storeSet(`${KEY_PREFIX.knownSessions}${s.sessionID}`, next).catch(() => {});
  }

  invalidateManualSkillsCache = () => {
    this.manualOpenCodeSkillsCache.clear();
    this.invalidateSkillCache();
  };
  invalidateSkillCache = () => {
    this.skillCatalogGeneration += 1;
    this.manualOpenCodeSkillsCache.clear();
    this.skillBridgeHost?.invalidateSkillCache();
  };
  clearInstructionRuleCache = () => { clearInstructionRuleCache(); };
  invalidateAgentSystemCache = () => { invalidateAgentSystemCache(); };

  private async hasManualOpenCodeSkillsCached(cwd: string): Promise<boolean> {
    const key = normalizePathKey(path.resolve(cwd));
    const now = Date.now();
    const gen = this.getSkillCatalogGeneration();
    const cached = this.manualOpenCodeSkillsCache.get(key);
    if (cached && cached.gen === gen && now - cached.at < 30_000) return cached.value;
    let value: boolean;
    try { value = this.skillBridgeHost ? (await this.skillBridgeHost.listCatalogSkillsCached(cwd)).some((sk) => sk.autoinvoke === false) : false; }
    catch { return false; }
    if (this.getSkillCatalogGeneration() === gen) {
      this.manualOpenCodeSkillsCache.set(key, { value, at: Date.now(), gen });
    }
    return value;
  }

  private isPromptTargetStale = (s: BridgeSession, proc: AcpProcess, sid: string) =>
    this.disposed || s.deleted === true || proc.isClosed || s.proc !== proc || s.acpSessionId !== sid;

  private async shouldEnableSkillBridge(s: BridgeSession): Promise<boolean> {
    return this.isSkillBridgeEnabled() && (Boolean(s.openCodeSkills?.length) || (await this.hasManualOpenCodeSkillsCached(s.cwd)));
  }
  private isBrokerChildSession(sessionID: string, metadata?: unknown): boolean {
    return Boolean(this.bridgeOptions.subagentBroker?.isChildSession?.(sessionID) || (metadata && typeof metadata === "object" && Object.prototype.hasOwnProperty.call(metadata, "opencodeAgyClientSubagent")));
  }

  private async ensureAcpSession(s: BridgeSession, targetModelId?: string, turnCtx?: AcpTurnContext, storedCtx?: AcpTurnContext, options?: { readonly preserveActiveTurn?: boolean; readonly signal?: AbortSignal }): Promise<{
    proc: AcpProcess;
    acpSessionId: string;
    sessionState: "live" | "resumed" | "fresh";
    computedInstructions?: Awaited<ReturnType<AgySessionBridge["computeSessionInstructions"]>>;
  }> {
    const setupAbort = new AbortController();
    const onDisposeAbort = () => setupAbort.abort(this.disposeAbort.signal.reason);
    const onOptionAbort = () => setupAbort.abort(options?.signal?.reason);
    const listenAbort = (sig: AbortSignal, fn: () => void) => { if (sig.aborted) fn(); else sig.addEventListener("abort", fn, { once: true }); };
    listenAbort(this.disposeAbort.signal, onDisposeAbort);
    if (options?.signal) listenAbort(options.signal, onOptionAbort);
    const assertActive = () => {
      if (this.disposed) throw new Error("opencode-agy-client plugin was disposed");
      if (options?.signal?.aborted) throw abortError(options.signal);
      if (s.deleted || this.sessions.get(s.sessionID) !== s) throw new Error("Session was deleted");
    };
    try {
    for (;;) {
      assertActive();
      while (s.startLock) await raceAbortWithSignal(s.startLock, setupAbort.signal, true);
      assertActive();
      const auth = await this.resolveAuth();
      assertActive();
      if (s.startLock) continue;
      const authConnKey = connectionKey(auth.connection);
      const knownModelId = targetModelId ?? s.lastModelId;
      const knownChild = s.isChildSession === true || this.isBrokerChildSession(s.sessionID);
      const wantSub = knownChild ? false : knownModelId !== undefined ? this.isSubagentBrokerEnabled() && !isOrchestratorModel(knownModelId) : undefined;
      const wantSk = await this.shouldEnableSkillBridge(s);
      const wantWt = this.worktreesEnabled && !s.isChildSession;
      assertActive();
      if (s.startLock) continue;
      if (s.proc && !s.proc.isClosed && s.acpSessionId && s.authIdentity === auth.identity && s.codeModeDesired === this.codeModeEnabled && s.worktreeBridgeDesired === wantWt && s.skillBridgeDesired === wantSk && (wantSub === undefined || (s.subagentDesired === wantSub && (!wantSub || (s.subagentAgent === s.agent && (s.subagentAttached === true || s.subagentOmittedForCatalog === true)))))) {
        return { proc: s.proc, acpSessionId: s.acpSessionId, sessionState: "live" };
      }

      let sessionState: "resumed" | "fresh" = "fresh";
      let computedInstructions: Awaited<ReturnType<AgySessionBridge["computeSessionInstructions"]>> | undefined;
      let subagentDesired = false;
      let authSwitchedDuringSetup = false;
      await this.withSessionLock(s, async () => {
        let infoModelId: string | undefined, forkParentId: string | undefined, infoIsChild = false, infoIsReadOnlyChild = false;
        let warmProc = s.proc && !s.proc.isClosed && !s.acpSessionId && (!s.authIdentity || s.authIdentity === auth.identity) ? s.proc : undefined;
        if (s.proc && !warmProc) {
          if (options?.preserveActiveTurn) {
            await this.revokeSessionCapabilities(s.sessionID, { preserveSubagentRuns: true }).catch(() => {});
            if (s.proc) await this.clearSessionProc(s, s.proc).catch(() => {});
          } else await this.disposeSessionProcess(s.sessionID, { preserveSubagentRuns: true }).catch(() => {});
        }

        let disposedByBridge = false, subagentAttached = false, skillAttached = false, worktreeAttached = false, hasPluginMcp = false, nextMcpSig = "", proc: AcpProcess | undefined = warmProc, eagerServerNames: readonly string[] = [];
        const claimedWarm = !warmProc && !s.proc ? await this.claimWarmProc(auth, s.cwd, (await this.resolveBinaryDiagnosticAsync()).path ?? undefined) : undefined;
        const claimedWarmProc = claimedWarm?.proc, claimedWarmCwd = claimedWarm?.canonicalCwd;
        if (claimedWarmProc) proc = claimedWarmProc;
        let includeSub = false, includeSk = false;

        const spawnAndInit = (initialMcpServers: readonly AcpMcpServer[]) => {
          this.cancelStaleCatalogProbeTimer();
          const p = this.createProcFn({
            authMethod: auth.method, apiKey: auth.apiKey, env: { OPENCODE_SESSION_ID: s.sessionID }, mcpServers: initialMcpServers,
            onUpdate: (_sid, u) => this.handleAcpUpdate(s, u), onPermissionRequest: (req) => this.handlePermissionRequest(s, req),
            onElicitationRequest: (req) => this.handleElicitationRequest(s, req), onExit: (code, sig, tail) => this.handleProcExit(s, p, code, sig, tail, disposedByBridge),
          });
          proc = p; this.addActiveProc(p);
          return (async () => {
            try {
              const initRes = await raceAbortWithSignal(p.initialize(), setupAbort.signal, true) as { readonly agentInfo?: { readonly version?: unknown } } | undefined;
              const agyVer = p.agentVersion ?? (typeof initRes?.agentInfo?.version === "string" ? initRes.agentInfo.version.trim() : undefined);
              this.applyCaps(s, p, agyVer);
              return { authed: await raceAbortWithSignal(p.authenticateIfConfigured(auth.method), setupAbort.signal, true) };
            } catch (err) {
              if (typeof p.agentVersion === "string" && p.agentVersion.trim()) this.lastKnownAgyVersion = p.agentVersion.trim();
              throw err;
            }
          })();
        };

        const runPrep = async () => {
          const permWaitPromise = this.hydratePermissionWaits(s);
          void permWaitPromise.catch(() => {});
          try {
            const info = await this.ctx.session.get({ sessionID: s.sessionID }, { signal: setupAbort.signal });
            if (!s.agentExplicit && typeof info?.agent === "string" && info.agent.trim()) s.agent = info.agent.trim();
            if (typeof info?.location?.directory === "string" && info.location.directory) s.cwd = info.location.directory;
            if (typeof info?.model?.id === "string" && info.model.id.trim()) infoModelId = info.model.id.trim();
            if (info?.fork?.boundary?.type === "through" && typeof info?.fork?.sessionID === "string" && info.fork.sessionID.trim()) forkParentId = info.fork.sessionID.trim();
            const hasSubMeta = Boolean(info?.metadata && typeof info.metadata === "object" && Object.prototype.hasOwnProperty.call(info.metadata, "opencodeAgyClientSubagent"));
            const rawSubMeta = hasSubMeta ? (info!.metadata as Record<string, unknown>).opencodeAgyClientSubagent : undefined;
            infoIsChild = Boolean((typeof info?.parentID === "string" && info.parentID.trim()) || hasSubMeta);
            const metaReadOnly = Boolean(rawSubMeta && typeof rawSubMeta === "object" && (rawSubMeta as Record<string, unknown>).readOnly === true);
            const infoAgent = typeof info?.agent === "string" ? info.agent.trim() : "";
            infoIsReadOnlyChild = Boolean(metaReadOnly || (infoIsChild && infoAgent === "explore"));
            const rawTitle = typeof info?.title === "string" ? info.title : undefined;
            await Promise.all([this.hydrateTitleState(s, rawTitle, forkParentId), permWaitPromise]);
            if (!s.userRenamedTitle && s.lastAcpTitle && rawTitle?.trim() !== s.lastAcpTitle) this.pushAcpTitle(s, s.lastAcpTitle, true);
          } catch { await Promise.allSettled([this.hydrateTitleState(s, undefined, forkParentId), permWaitPromise.catch(() => this.hydratePermissionWaits(s))]); }

          s.isChildSession = Boolean(s.isChildSession || infoIsChild || this.isBrokerChildSession(s.sessionID));
          const isBrokerReadOnlyChild = Boolean(this.bridgeOptions.subagentBroker?.isReadOnlyChildSession?.(s.sessionID));
          s.isReadOnlySubagentChild = Boolean(s.isReadOnlySubagentChild || infoIsReadOnlyChild || isBrokerReadOnlyChild);
          const resolvedModelId = knownModelId ?? infoModelId;
          includeSub = !s.isChildSession && this.isSubagentBrokerEnabled() && !isOrchestratorModel(resolvedModelId);
          const includeWorktrees = !s.isChildSession, includeMcpForward = !s.isReadOnlySubagentChild;
          includeSk = await this.shouldEnableSkillBridge(s);
          assertActive();
          let mcp: Awaited<ReturnType<AgySessionBridge["buildMcpServers"]>>;
          try { mcp = await this.buildMcpServers(s.sessionID, s.cwd, includeSub, s.agent, includeSk, includeWorktrees, includeMcpForward, resolvedModelId); }
          catch (err) { await this.revokeSessionCapabilities(s.sessionID, { preserveSubagentRuns: true }).catch(() => {}); throw err; }
          if (setupAbort.signal.aborted || this.disposed || s.deleted || this.sessions.get(s.sessionID) !== s) await this.revokeSessionCapabilities(s.sessionID, { preserveSubagentRuns: true }).catch(() => {});
          assertActive();
          s.subagentOmittedForCatalog = includeSub && !mcp.subagentServerAttached && !mcp.subagentWarning;
          subagentAttached = mcp.subagentServerAttached;
          subagentDesired = includeSub;
          skillAttached = mcp.skillServerAttached; worktreeAttached = mcp.worktreeServerAttached; hasPluginMcp = mcp.hasPluginHostedMcp;
          eagerServerNames = mcp.eagerServerNames;
          nextMcpSig = computeMcpServersSignature(mcp.servers);

          await this.pendingForks.get(s.sessionID)?.catch(() => {});
          const effectiveStoredCtx = storedCtx ?? this.sessionStoredTurnContext(s);
          const activeAgent = turnCtx?.agent || (s.agentExplicit ? s.agent : undefined) || effectiveStoredCtx.agent || s.agent;
          const baseIns = (turnCtx?.instructions ?? effectiveStoredCtx.instructions)?.trim() || undefined;
          const [storedId, storedKnownIds, ins] = await Promise.all([
            this.storeGet<string>(`${KEY_PREFIX.session}${s.sessionID}`),
            this.loadStoredKnownAcpSessionIds(s.sessionID),
            this.computeSessionInstructions(s, turnCtx, effectiveStoredCtx, { worktreeBridgeAttached: worktreeAttached, skillBridgeAttached: skillAttached }),
          ]);
          const hashSourceId = typeof storedId === "string" && storedId ? s.sessionID : forkParentId;
          const prefetchOwnResumeKeys = typeof storedId === "string" && Boolean(storedId);
          const hashSourceSess = hashSourceId ? this.sessions.get(hashSourceId) : undefined;
          const [storedFullInsHash, storedBaseInsHash, storedBridgeInsHash, storedBaseChunkHashes, storedSourceAgent, prefetchedDate, storedSourceAgentHash, storedSourceSysPromptAgent, storedSourceSysPromptAgentHash, prefetchedContextBaseline, storedSourceSysPromptIns] = hashSourceId
            ? await Promise.all([
                this.resolveStoredSessionString(hashSourceId, KEY_PREFIX.instructions, hashSourceSess?.injectedOpenCodeInstructionsHash),
                this.resolveStoredSessionString(hashSourceId, KEY_PREFIX.instructionsBase, hashSourceSess?.injectedBaseInstructionsHash),
                this.resolveStoredSessionString(hashSourceId, KEY_PREFIX.instructionsBridge, hashSourceSess?.injectedBridgeInstructionsHash),
                this.resolveStoredBaseChunkHashes(hashSourceId, hashSourceSess?.injectedBaseChunkHashes),
                this.resolveStoredSessionString(hashSourceId, KEY_PREFIX.agent, hashSourceSess?.injectedAgentInstructions),
                prefetchOwnResumeKeys ? this.resolveStoredSessionString(s.sessionID, KEY_PREFIX.date) : Promise.resolve(undefined),
                this.resolveStoredSessionString(hashSourceId, KEY_PREFIX.agentHash, hashSourceSess?.injectedAgentInstructionsHash),
                this.resolveStoredSessionString(hashSourceId, KEY_PREFIX.systemPromptAgent, hashSourceSess?.systemPromptAppendedAgent),
                this.resolveStoredSessionString(hashSourceId, KEY_PREFIX.systemPromptAgentHash, hashSourceSess?.systemPromptAppendedAgentHash),
                prefetchOwnResumeKeys ? this.storeGet<unknown>(`${KEY_PREFIX.contextBaseline}${s.sessionID}`).catch(() => undefined) : Promise.resolve(undefined),
                this.resolveStoredSystemPromptInstructions(hashSourceId, hashSourceSess?.systemPromptAppendedHash ? { hash: hashSourceSess.systemPromptAppendedHash, baseHash: hashSourceSess.systemPromptAppendedBaseHash, bridgeHash: hashSourceSess.systemPromptAppendedBridgeHash, baseChunkHashes: hashSourceSess.systemPromptAppendedBaseChunkHashes } : undefined),
              ])
            : [undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined];
          const prefetchedAgent = prefetchOwnResumeKeys ? storedSourceAgent : undefined;
          const prefetchedAgentHash = prefetchOwnResumeKeys ? storedSourceAgentHash : undefined;
          return { mcp, storedId, storedKnownIds, storedFullInsHash, storedBaseInsHash, storedBridgeInsHash, storedBaseChunkHashes, prefetchOwnResumeKeys, prefetchedAgent, prefetchedAgentHash, prefetchedDate, prefetchedContextBaseline, ins, activeAgent, baseIns, storedSourceAgent, storedSourceAgentHash, storedSourceSysPromptAgent, storedSourceSysPromptAgentHash, storedSourceSysPromptIns };
        };

        try {
          assertActive();
          const pendingDisposal = activeDisposalsByLocation.get(this.locationKey);
          if (pendingDisposal) {
            await awaitAbortableRace(pendingDisposal, setupAbort.signal, Math.max(0, this.bridgeOptions.reloadDisposalWaitMs ?? RELOAD_DISPOSAL_WAIT_MS));
            assertActive();
          }
          let authed: boolean;
          let prepRes: Awaited<ReturnType<typeof runPrep>>;
          if (!warmProc && !claimedWarmProc) {
            const coldStartPromise = spawnAndInit([]);
            const prepPromise = raceAbortWithSignal(runPrep(), setupAbort.signal, true);
            const [coldRes, pRes] = await Promise.allSettled([coldStartPromise, prepPromise]);
            if (pRes.status === "rejected") throw pRes.reason;
            if (coldRes.status === "rejected") throw coldRes.reason;
            assertActive();
            prepRes = pRes.value;
            authed = coldRes.value.authed;
            proc!.setMcpServers(prepRes.mcp.servers);
          } else if (claimedWarmProc) {
            prepRes = await raceAbortWithSignal(runPrep(), setupAbort.signal, true);
            assertActive();
            if (await canonicalPathForCompareAsync(s.cwd) !== claimedWarmCwd) {
              const stale = claimedWarmProc; proc = undefined; this.intentionallyDisposed.add(stale); this.deleteActiveProc(stale); void stale.dispose(0).catch(() => {});
              assertActive();
              authed = (await spawnAndInit(prepRes.mcp.servers)).authed;
            } else {
              this.bindProcHandlers(s, claimedWarmProc, () => disposedByBridge);
              claimedWarmProc.setMcpServers(prepRes.mcp.servers); this.addActiveProc(claimedWarmProc); this.applyCaps(s, claimedWarmProc);
              authed = true;
            }
          } else {
            prepRes = await raceAbortWithSignal(runPrep(), setupAbort.signal, true);
            assertActive();
            if (s.lastMcpSignature !== nextMcpSig) {
              const stale = warmProc; warmProc = undefined; proc = undefined;
              if (s.proc === stale) s.proc = undefined;
              s.lastMcpSignature = s.hasPluginHostedMcp = undefined;
              this.intentionallyDisposed.add(stale); this.deleteActiveProc(stale); await stale.dispose(0).catch(() => {});
              assertActive();
              authed = (await spawnAndInit(prepRes.mcp.servers)).authed;
            } else {
              warmProc.setMcpServers(prepRes.mcp.servers); this.addActiveProc(warmProc); this.applyCaps(s, warmProc);
              authed = await raceAbortWithSignal(warmProc.authenticateIfConfigured(auth.method), setupAbort.signal, true);
            }
          }
          if (!proc) throw new Error("Failed to establish Antigravity ACP process");
          const { storedId, storedKnownIds, storedFullInsHash, storedBaseInsHash, storedBridgeInsHash, storedBaseChunkHashes, prefetchOwnResumeKeys, prefetchedAgent, prefetchedAgentHash, prefetchedDate, prefetchedContextBaseline, ins, activeAgent, baseIns, storedSourceAgent, storedSourceAgentHash, storedSourceSysPromptAgent, storedSourceSysPromptAgentHash, storedSourceSysPromptIns } = prepRes;
          computedInstructions = ins;
          let agentAppendBlock: string | undefined;
          let nextAgentHash: string | undefined;
          if (s.supportsSystemPromptAppend) {
            const customAgentSys = turnCtx?.agentSystem !== undefined
              ? turnCtx.agentSystem
              : await this.loadAgentSystem(s.cwd, activeAgent).catch(() => undefined);
            const customContained = Boolean(customAgentSys && isPromptTextAlreadyContained(customAgentSys, baseIns));
            if (customAgentSys && !customContained) {
              agentAppendBlock = wrapActiveAgentInstructions(activeAgent, customAgentSys, subagentAttached);
            }
            nextAgentHash = customAgentSys && !customContained ? hashAgentSystemText(customAgentSys) : undefined;
          }
          const agentPromptChangedOnResume = Boolean(nextAgentHash && storedSourceAgentHash && storedSourceAgentHash !== nextAgentHash);
          assertActive();
          const buildMeta = (instructionsBody?: string, agentBlock?: string) => {
            const meta: Record<string, unknown> = {};
            if (eagerServerNames.length > 0) meta.eagerMcpServers = [...eagerServerNames];
            const parts = [instructionsBody ? wrapOpenCodeInstructions(instructionsBody) : undefined, agentBlock].filter((v): v is string => Boolean(v));
            if (parts.length > 0) meta.systemPrompt = { append: parts.join("\n\n") };
            return Object.keys(meta).length > 0 ? { antigravity: meta } : undefined;
          };
          const newAgentAppendBlock = s.supportsSystemPromptAppend ? agentAppendBlock : undefined;
          const newSessionMeta = buildMeta(s.supportsSystemPromptAppend ? ins.text : undefined, newAgentAppendBlock);
          const resumeDelta = buildInstructionDeltaBody(ins, { fullHash: storedFullInsHash, baseHash: storedBaseInsHash, bridgeHash: storedBridgeInsHash, baseChunkHashes: storedBaseChunkHashes });
          const resumeAppendBody = s.supportsSystemPromptAppend ? resumeDelta.body : undefined;
          const resumeAgentAppendBlock = s.supportsSystemPromptAppend && agentAppendBlock && (storedSourceAgent !== activeAgent || agentPromptChangedOnResume)
            ? agentAppendBlock
            : undefined;
          const resumeSessionMeta = buildMeta(resumeAppendBody, resumeAgentAppendBlock);
          let res: any, resumeFailed = false, forkedFromParentId: string | undefined;
          if (typeof storedId === "string" && storedId && proc.supportsResumeSession()) {
            const resumeRetryDelayMs = Math.max(0, this.bridgeOptions.resumeRetryDelayMs ?? RESUME_RETRY_DELAY_MS);
            for (let attempt = 0; attempt < 2; attempt++) {
              let shouldRetry = false;
              try { res = await raceAbortWithSignal(proc.withAuthRetry(() => proc!.resumeSession(storedId, s.cwd, resumeSessionMeta, setupAbort.signal), authed), setupAbort.signal, true); if (!res?.sessionId) shouldRetry = true; }
              catch (err) { res = undefined; shouldRetry = this.isRetryableResumeError(err); }
              if (!shouldRetry || attempt > 0 || setupAbort.signal.aborted || proc.isClosed) break;
              const waited = resumeRetryDelayMs > 0 ? (await awaitAbortableRace(undefined, setupAbort.signal, resumeRetryDelayMs)).status === "timeout" : !this.disposed && !setupAbort.signal.aborted;
              if (!waited || setupAbort.signal.aborted || proc.isClosed) break;
            }
            assertActive();
            if (res?.sessionId) { sessionState = "resumed"; resumeFailed = false; }
            else resumeFailed = true;
          } else if (typeof storedId === "string" && storedId && !proc.supportsResumeSession()) resumeFailed = true;
          if (!res?.sessionId && !storedId && forkParentId && proc.supportsForkSession()) {
            const parentAcpId = this.sessions.get(forkParentId)?.acpSessionId ?? (await this.storeGet<string>(`${KEY_PREFIX.session}${forkParentId}`));
            if (typeof parentAcpId === "string" && parentAcpId) {
              try { res = await raceAbortWithSignal(proc.withAuthRetry(() => proc.forkSession(parentAcpId, s.cwd, resumeSessionMeta, setupAbort.signal), authed), setupAbort.signal, true); } catch { res = undefined; }
              assertActive();
              if (res?.sessionId) { sessionState = "resumed"; forkedFromParentId = forkParentId; }
            }
          }
          if (!res?.sessionId) {
            res = await raceAbortWithSignal(proc.withAuthRetry(() => proc.newSession(s.cwd, newSessionMeta, setupAbort.signal), authed), setupAbort.signal, true); sessionState = "fresh";
          }
          const tier = extractAccountTier(res);
          if (tier) this.lastKnownAccountTier = tier;
          assertActive();
          if (this.lastAuthIdentity !== undefined && this.lastAuthIdentity !== auth.identity) {
            authSwitchedDuringSetup = true;
            await this.revokeSessionCapabilities(s.sessionID, { preserveSubagentRuns: true }).catch(() => {});
            await this.clearSessionProc(s, proc).catch(() => {});
            return;
          }
          s.proc = proc; s.authIdentity = auth.identity; this.authStatusReported = false; void this.publishConnectionStatus(undefined);
          s.acpSessionId = String(res.sessionId); this.deletedSessionIds.delete(s.sessionID);
          await this.recordKnownAcpSessionId(s, s.acpSessionId, [...storedKnownIds, ...(typeof storedId === "string" && storedId ? [storedId] : [])]);
          s.hasConfigModelOption = false; this.recordSessionConfigOptions(s, res);
          if (sessionState === "resumed") {
            const reusedOwnHashes = Boolean(typeof storedId === "string" && storedId && !forkedFromParentId);
            if (reusedOwnHashes) {
              if (s.injectedOpenCodeInstructionsHash === undefined && storedFullInsHash) s.injectedOpenCodeInstructionsHash = storedFullInsHash;
              if (s.injectedBaseInstructionsHash === undefined && storedBaseInsHash) s.injectedBaseInstructionsHash = storedBaseInsHash;
              if (s.injectedBridgeInstructionsHash === undefined && storedBridgeInsHash) s.injectedBridgeInstructionsHash = storedBridgeInsHash;
              if (s.injectedBaseChunkHashes === undefined && storedBaseChunkHashes?.length) s.injectedBaseChunkHashes = storedBaseChunkHashes;
              if (s.lastPositiveContextUsed === undefined && prefetchedContextBaseline && typeof prefetchedContextBaseline === "object") {
                const rawUsed = (prefetchedContextBaseline as Record<string, unknown>).used;
                const rawModelId = (prefetchedContextBaseline as Record<string, unknown>).modelId;
                if (typeof rawUsed === "number" && Number.isFinite(rawUsed) && rawUsed > 0 && typeof rawModelId === "string" && rawModelId.trim()) {
                  s.lastPositiveContextUsed = rawUsed;
                  s.lastPositiveContextModelId = rawModelId.trim();
                }
              }
            }
            const remaining: Array<Promise<void>> = [];
            const prefetchedByField: Record<string, string | undefined> = { injectedAgentInstructions: prefetchedAgent, injectedAgentInstructionsHash: prefetchedAgentHash, lastOpenCodeDate: prefetchedDate };
            for (const [field, prefix] of SESSION_STRING_FIELDS) {
              if (field === "systemPromptAppendedAgent" || field === "systemPromptAppendedAgentHash") continue;
              const pre = prefetchedByField[field], isOwn = field in prefetchedByField;
              if ((reusedOwnHashes && !isOwn) || s[field] !== undefined) continue;
              if (pre) s[field] = pre;
              else if (!isOwn || !prefetchOwnResumeKeys) remaining.push(this.resolveStoredSessionString(s.sessionID, prefix).then((v) => { if (v) s[field] = v; }));
            }
            if (!reusedOwnHashes && s.injectedBaseChunkHashes === undefined) remaining.push(this.resolveStoredBaseChunkHashes(s.sessionID).then((chunks) => { if (chunks?.length) s.injectedBaseChunkHashes = chunks; }));
            if (remaining.length > 0) await Promise.all(remaining);
            if (forkedFromParentId) await this.inheritForkedSessionState(s.sessionID, forkedFromParentId, s);
          } else if (sessionState === "fresh") {
            s.lastPositiveContextUsed = undefined;
            s.lastPositiveContextModelId = undefined;
            void this.storeDel(`${KEY_PREFIX.contextBaseline}${s.sessionID}`);
          }
          const appendedAgentBlock = sessionState === "fresh" ? newAgentAppendBlock : resumeAgentAppendBlock;
          if (appendedAgentBlock) this.persistAgentState(s, activeAgent, nextAgentHash, true);
          else if (sessionState === "resumed" && s.supportsSystemPromptAppend && storedSourceSysPromptAgent) {
            s.systemPromptAppendedAgent = storedSourceSysPromptAgent;
            s.systemPromptAppendedAgentHash = storedSourceSysPromptAgentHash ?? (storedSourceSysPromptAgent === activeAgent ? (storedSourceAgentHash ?? nextAgentHash) : undefined);
            if (storedSourceSysPromptAgent === activeAgent && s.injectedAgentInstructionsHash === undefined && (storedSourceAgentHash ?? nextAgentHash)) s.injectedAgentInstructionsHash = storedSourceAgentHash ?? nextAgentHash;
          } else {
            s.systemPromptAppendedAgent = undefined; s.systemPromptAppendedAgentHash = undefined;
            if (sessionState === "fresh") { void this.storeDel(`${KEY_PREFIX.systemPromptAgent}${s.sessionID}`); void this.storeDel(`${KEY_PREFIX.systemPromptAgentHash}${s.sessionID}`); }
          }
          if (s.supportsSystemPromptAppend && ins.text) {
            const baseUnchanged = resumeDelta.baseUnchanged, keepStored = sessionState !== "fresh" && !resumeAppendBody && Boolean(storedSourceSysPromptIns);
            const src = keepStored ? storedSourceSysPromptIns! : ins;
            s.systemPromptAppendedHash = src.hash; s.systemPromptAppendedBaseHash = src.baseHash; s.systemPromptAppendedBridgeHash = src.bridgeHash; s.systemPromptAppendedBaseChunkHashes = src.baseChunkHashes;
            if (!keepStored) void this.storeSet(`${KEY_PREFIX.systemPromptInstructions}${s.sessionID}`, { hash: ins.hash, ...(ins.baseHash ? { baseHash: ins.baseHash } : {}), ...(ins.bridgeHash ? { bridgeHash: ins.bridgeHash } : {}), ...(ins.baseChunkHashes.length > 0 ? { baseChunkHashes: [...ins.baseChunkHashes] } : {}) });
            this.persistInstructionHashes(s, ins, !baseUnchanged || !(s.injectedBaseChunkHashes?.length || storedBaseChunkHashes?.length));
          } else {
            s.systemPromptAppendedHash = s.systemPromptAppendedBaseHash = s.systemPromptAppendedBridgeHash = s.systemPromptAppendedBaseChunkHashes = undefined;
            if (sessionState === "fresh") void this.storeDel(`${KEY_PREFIX.systemPromptInstructions}${s.sessionID}`);
          }
          Object.assign(s, { subagentAttached, subagentDesired, subagentAgent: includeSub ? s.agent : undefined, skillBridgeDesired: includeSk, skillBridgeAttached: skillAttached, codeModeDesired: this.codeModeEnabled, worktreeBridgeDesired: this.worktreesEnabled && !s.isChildSession, worktreeBridgeAttached: worktreeAttached, hasPluginHostedMcp: hasPluginMcp, lastMcpSignature: nextMcpSig, eagerMcpServers: [...eagerServerNames], lastActivityAt: Date.now(), lastError: null });
          if (resumeFailed) s.resumeFallbackWarning = "Could not resume the previous Antigravity session. Started a new session.";
          s.lastModelId = typeof res?.models?.currentModelId === "string" && res.models.currentModelId.trim() ? res.models.currentModelId.trim() : undefined;
          s.lastAppliedThoughtLevel = undefined;
          void this.storeSet(`${KEY_PREFIX.session}${s.sessionID}`, s.acpSessionId).catch(() => {});
          if (res?.models?.availableModels?.length || res?.configOptions?.length) this.updateCatalogFromSessionData(res, undefined, authConnKey);
        } catch (err) {
          disposedByBridge = true;
          const secrets = this.activeAuthSecrets(auth.apiKey);
          const msg = scrubSecrets(err instanceof Error ? err.message : String(err), secrets);
          const acpCode = (err as { acpCode?: unknown } | null)?.acpCode;
          const aborted = Boolean(options?.signal?.aborted) || isAbortError(err);
          if (!aborted && (err instanceof AgyNotFoundError || acpCode === -32000 || isTosDisabledError(msg) || isGlobalBreakerError(msg) || isQuotaFailureError(msg) || /not found|unauthenticated|sign in|log in|login|gemini_api_key|api key|permission_denied|terms of service/i.test(msg))) {
            this.recordUpstreamFailure(msg, { modelID: knownModelId ?? infoModelId ?? s.lastModelId, secrets, identity: auth.identity });
            if (!this.lastAuthIdentity || this.lastAuthIdentity === auth.identity) void this.publishConnectionStatus({ message: msg, url: statusUrlForMessage(msg) }, secrets);
          }
          if (!aborted && acpCode === -32000) this.invalidateAuthCache();
          await this.revokeSessionCapabilities(s.sessionID, { preserveSubagentRuns: true });
          if (proc) await this.clearSessionProc(s, proc);
          throw this.scrubError(err, secrets);
        }
      });
      if (authSwitchedDuringSetup) continue;
      if (this.lastAuthIdentity !== undefined && this.lastAuthIdentity !== auth.identity) {
        if (s.proc && s.authIdentity === auth.identity) await this.clearSessionProc(s, s.proc).catch(() => {});
        continue;
      }
      if (s.authIdentity !== auth.identity) continue;
      if (!s.proc || !s.acpSessionId) throw new Error("Failed to establish Antigravity ACP session");
      const effectiveWantSub = s.isChildSession ? false : wantSub;
      if (effectiveWantSub !== undefined && (subagentDesired !== effectiveWantSub || (effectiveWantSub && s.subagentAgent !== s.agent))) continue;
      if (s.codeModeDesired !== this.codeModeEnabled || s.worktreeBridgeDesired !== (this.worktreesEnabled && !s.isChildSession)) continue;
      if (s.skillBridgeDesired !== wantSk) continue;
      return { proc: s.proc, acpSessionId: s.acpSessionId, sessionState, computedInstructions };
    }
    } finally {
      this.disposeAbort.signal.removeEventListener("abort", onDisposeAbort);
      options?.signal?.removeEventListener("abort", onOptionAbort);
    }
  }

  private async handlePermissionRequest(s: BridgeSession, params: AcpPermissionRequestParams): Promise<AcpPermissionOutcome> {
    if (this.disposed || s.activeTurn?.cancelled) return { outcome: "cancelled" };
    const opts = params.options ?? [];
    const allowOpt = opts.find((o) => o.kind === "allow_once") ?? opts.find((o) => !o.kind && o.optionId.toLowerCase().includes("allow") && !/always/i.test(o.optionId));
    const denyOpt = opts.find((o) => o.kind === "reject_once") ?? opts.find((o) => !o.kind && /reject|deny/i.test(o.optionId) && !/always/i.test(o.optionId));
    const rawTool = String(params.toolCall?.name ?? params.toolCall?.kind ?? "unknown"), rawKind = String(params.toolCall?.kind ?? "").toLowerCase();
    const { effectiveName, effectiveInput, unwrapped } = unwrapLazyMcpToolCall(rawTool, params.toolCall?.rawInput);
    const inputObj = effectiveInput && typeof effectiveInput === "object" && !Array.isArray(effectiveInput) ? (effectiveInput as Record<string, unknown>) : undefined;
    const codeMode = isCodeModeToolName(effectiveName) || /^(?:antigravity\.)?(?:mcp_)?code_cancel$/i.test(canonicalizePluginMcpToolName(effectiveName)), skillTool = isOpenCodeSkillToolName(effectiveName);
    const wtTool = isOpenCodeWorktreeToolName(effectiveName) ? resolveWorktreeToolKind(effectiveName) : undefined;
    const displayName = normalizeToolDisplayName(unwrapped ? effectiveName : String(params.toolCall?.name ?? ""), typeof params.toolCall?.kind === "string" ? params.toolCall.kind : undefined);
    const normalizedInput = codeMode ? undefined : normalizeToolInput(effectiveInput, displayName);
    const normalizedObj = normalizedInput && typeof normalizedInput === "object" && !Array.isArray(normalizedInput) ? (normalizedInput as Record<string, unknown>) : undefined;
    const mappedAction = codeMode
      ? "antigravity.opencode_execute"
      : skillTool
        ? "skill"
        : wtTool
          ? PERMISSION_WT_ACTIONS.get(wtTool)!
          : displayName === "grep" ? "grep" : displayName === "glob" ? "glob"
            : PERMISSION_KIND_ACTIONS.get(rawKind) ?? `antigravity.${params.toolCall?.kind ?? effectiveName}`;

    const secrets = this.activeAuthSecrets(), warnings: string[] = [];
    let hasWarning = false;
    for (const o of opts) {
      const w = o._meta?.["agy.security.warning"];
      if (w !== undefined && w !== null && w !== false && w !== "") hasWarning = true;
      if (typeof w === "string" && w.trim()) {
        const scrubbed = scrubSecrets(w.trim(), secrets);
        if (!warnings.includes(scrubbed)) warnings.push(scrubbed);
      }
    }
    const warningText = warnings.join(" "), rawPermTitle = typeof params.toolCall?.title === "string" ? params.toolCall.title.trim() : "";
    const baseTitle = scrubSecrets(rawPermTitle && !(unwrapped && GENERIC_CALL_MCP_TITLE_RE.test(rawPermTitle)) ? rawPermTitle : effectiveName, secrets);
    const title = scrubSecrets(warningText ? `${baseTitle} [Security warning: ${warningText}]` : baseTitle, secrets);
    if (isInteractionPermissionRequest(params)) {
      const res = await this.handleElicitationRequest(s, {
        sessionId: params.sessionId, toolCallId: params.toolCall?.toolCallId, mode: "form", message: title,
        requestedSchema: { type: "object", required: ["choice"], properties: { choice: { type: "string", title: baseTitle, oneOf: opts.map((o) => ({ const: o.optionId, title: typeof o.name === "string" && o.name.trim() ? o.name.trim() : o.optionId })) } } },
      }, { recordForQuestionTool: false });
      const choice = res.action === "accept" && typeof res.content?.choice === "string" ? res.content.choice : "";
      if ((s.activeTurn?.activeNativeTools.size ?? 0) === 0) this.maybeTriggerSteerPivot(s.sessionID);
      return choice && opts.some((o) => o.optionId === choice) ? { outcome: "selected", optionId: choice } : { outcome: "cancelled" };
    }

    const resources: string[] = [];
    let save: string[] | undefined;
    let resourceIsTitle = false;
    let permPath: string | undefined;
    let permInclude: string | string[] | undefined;
    if (codeMode) {
      resources.push(s.cwd);
      const safe = !hasWarning ? scrubSecrets(s.cwd, secrets) : "";
      if (safe) save = [safe];
    } else if (skillTool) {
      const reqId = typeof inputObj?.id === "string" ? inputObj.id.trim() : "";
      if (reqId) {
        const norm = normalizeSkillId(reqId);
        const matched = s.resolvedOpenCodeSkills?.find((sk) => normalizeSkillId(sk.id) === norm || (sk.name !== undefined && normalizeSkillId(sk.name) === norm)) ?? s.openCodeSkills?.find((sk) => normalizeSkillId(sk.id) === norm);
        const resolvedId = matched ? matched.id : reqId;
        resources.push(resolvedId);
        const reqFile = typeof inputObj?.file === "string" ? inputObj.file.trim() : "";
        if (!hasWarning && resolvedId && !/[*?[\]\x00-\x1f\x7f]/.test(resolvedId) && !PARENT_TRAVERSAL_RE.test(resolvedId) && !isSensitiveResource(resolvedId) && scrubSecrets(resolvedId, secrets) === resolvedId && (!reqFile || (!PARENT_TRAVERSAL_RE.test(reqFile) && !isSensitiveResource(reqFile)))) save = [resolvedId];
      } else if (/list$/i.test(effectiveName.trim())) { resources.push("list"); if (!hasWarning) save = ["list"]; }
    } else if (wtTool) {
      resources.push(
        wtTool === "list" ? s.cwd
          : wtTool === "create" ? ([inputObj?.name, inputObj?.branch, inputObj?.directory].find((v): v is string => typeof v === "string" && Boolean(v.trim())) ?? s.cwd).trim()
            : (typeof inputObj?.directory === "string" && inputObj.directory.trim() ? resolvePermissionDirectory(inputObj.directory.trim(), s.cwd) : s.cwd),
      );
    } else {
      const locs = (Array.isArray(params.toolCall?.locations) ? params.toolCall.locations : []).flatMap((l) => (l?.path ? [l.path] : []));
      if (mappedAction === "grep" || mappedAction === "glob") {
        permPath = locs.find((p) => isSensitiveResource(p))
          ?? (typeof normalizedObj?.path === "string" && normalizedObj.path.trim() ? normalizedObj.path.trim() : undefined) ?? locs[0];
        const pattern = typeof normalizedObj?.pattern === "string" ? normalizedObj.pattern.trim() : "";
        if (pattern) resources.push(pattern); else if (mappedAction === "glob" && permPath) resources.push(permPath);
        if (mappedAction === "grep") {
          if (typeof normalizedObj?.include === "string" && normalizedObj.include.trim()) permInclude = normalizedObj.include.trim();
          else if (Array.isArray(inputObj?.Includes)) {
            const list = inputObj.Includes.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean);
            permInclude = list.length === 1 ? list[0] : list.length > 1 ? list : undefined;
          }
        }
      } else {
        resources.push(...locs);
        const cmd = rawKind === "execute" ? inputObj?.CommandLine ?? inputObj?.command : undefined;
        if (typeof cmd === "string" && cmd.trim()) {
          resources.push(cmd.trim());
          if (!hasWarning && mappedAction === "shell") {
            const cmdCwd = typeof inputObj?.Cwd === "string" ? inputObj.Cwd.trim() : typeof inputObj?.cwd === "string" ? inputObj.cwd.trim() : "", rootCwd = path.resolve(s.cwd);
            if ((!cmdCwd || !isUnsafeWorkspacePath(cmdCwd, rootCwd)) && !locs.some((p) => isUnsafeWorkspacePath(p, rootCwd))) {
              const pat = deriveSafeShellSavePattern(cmd, rootCwd);
              if (pat) save = [pat];
            }
          }
        }
        if (resources.length === 0) {
          if ((mappedAction === "read" || mappedAction === "edit") && typeof normalizedObj?.path === "string" && normalizedObj.path.trim()) {
            resources.push(normalizedObj.path.trim());
          } else if (mappedAction === "webfetch" && typeof normalizedObj?.url === "string" && normalizedObj.url.trim()) {
            resources.push(normalizedObj.url.trim());
          }
        }
      }
    }
    if (resources.length === 0) {
      resources.push(baseTitle);
      resourceIsTitle = true;
    }

    if (this.disposed || s.activeTurn?.cancelled) return { outcome: "cancelled" };
    const token = Symbol("acp-permission"), assertedAt = Date.now();
    const acpPermissionId = crypto.randomUUID();
    const editMeta = mappedAction === "edit" && !wtTool ? extractEditPermissionMetadata(params.toolCall) : undefined;
    const safeEditMeta = editMeta ? {
      ...(editMeta.filepath ? { filepath: scrubSecrets(editMeta.filepath, secrets) } : {}),
      ...(editMeta.diff ? { diff: scrubSecrets(editMeta.diff, secrets) } : {}),
    } : undefined;
    const scrubbedInput = codeMode ? undefined : scrubUnknownValueBounded(scrubDeepValue(normalizedInput, secrets));
    const inputMap = scrubbedInput && typeof scrubbedInput === "object" && !Array.isArray(scrubbedInput) ? scrubbedInput : undefined;
    const assertP = this.ctx.permission.assert({
      sessionID: s.sessionID, agent: s.agent, action: mappedAction, resources: resources.map((r) => scrubSecrets(r, secrets)), ...(save?.length ? { save } : {}),
      metadata: {
        tool: effectiveName,
        title: scrubSecrets(title, secrets),
        acpPermissionId,
        ...(warningText ? { securityWarning: scrubSecrets(warningText, secrets) } : {}),
        ...(permPath ? { path: scrubSecrets(permPath, secrets) } : {}),
        ...(permInclude !== undefined ? { include: typeof permInclude === "string" ? scrubSecrets(permInclude, secrets) : permInclude.map((v) => scrubSecrets(v, secrets)) } : {}),
        ...(resourceIsTitle ? { resourceIsTitle: true } : {}),
        ...(codeMode ? { readOnly: true, network: true } : { rawInput: scrubbedInput, ...(inputMap ? { input: inputMap } : {}) }),
        ...(safeEditMeta ?? {}),
      },
    });
    return new Promise<AcpPermissionOutcome>((resolve) => {
      let settled = false, timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (outcome: AcpPermissionOutcome) => {
        if (settled) return;
        settled = true; this.pendingPermissions.delete(token); clearTimeout(timer);
        this.recordPermissionWait(s, scrubSecrets(displayName, secrets).slice(0, 120), Date.now() - assertedAt, outcome.outcome === "cancelled" ? "cancelled" : denyOpt && outcome.optionId === denyOpt.optionId ? "denied" : "allowed");
        resolve(outcome);
        if ((s.activeTurn?.activeNativeTools.size ?? 0) === 0) this.maybeTriggerSteerPivot(s.sessionID);
      };
      this.pendingPermissions.set(token, { sessionID: s.sessionID, acpPermissionId, cancel: () => finish({ outcome: "cancelled" }) });
      timer = setTimeout(() => {
        void this.rejectPendingPermissions(s.sessionID, "Permission request timed out", [acpPermissionId]);
        finish({ outcome: "cancelled" });
      }, REVERSE_REQUEST_TIMEOUT_MS);
      timer.unref?.();
      assertP.then(
        () => finish(allowOpt ? { outcome: "selected", optionId: allowOpt.optionId } : { outcome: "cancelled" }),
        (err: unknown) => {
          if (settled) return;
          const classified = classifyPermissionAssertError(err);
          if (s.activeTurn) {
            const existingDenial = s.activeTurn.lastPermissionDenial;
            const keepExisting = Boolean(
              existingDenial
              && (existingDenial.kind === "blocked" || existingDenial.kind === "corrected")
              && !s.activeTurn.hasTextAfterLastPermissionDenial
              && classified.kind !== "blocked"
              && classified.kind !== "corrected",
            );
            if (!keepExisting) {
              s.activeTurn.lastPermissionDenial = {
                kind: classified.kind, action: mappedAction, tool: scrubSecrets(displayName, secrets).slice(0, 120),
                ...(resources[0] ? { resource: scrubSecrets(resources[0], secrets).slice(0, 240) } : {}), ...(s.agent ? { agent: s.agent } : {}), ...(classified.message ? { message: scrubSecrets(classified.message, secrets) } : {}),
              };
              s.activeTurn.hasTextAfterLastPermissionDenial = false;
            }
          }
          finish(denyOpt ? { outcome: "selected", optionId: denyOpt.optionId } : { outcome: "cancelled" });
        },
      );
    });
  }

  private cancelPendingPermissions(sid?: string): string[] {
    const ownedIds: string[] = [];
    for (const e of [...this.pendingPermissions.values()]) if (!sid || e.sessionID === sid) { ownedIds.push(e.acpPermissionId); e.cancel(); }
    return ownedIds;
  }
  private async cancelSessionPermissionsAndForms(sessionID: string, reason: string): Promise<void> {
    const ownedIds = this.cancelPendingPermissions(sessionID);
    await Promise.all([ownedIds.length > 0 ? this.rejectPendingPermissions(sessionID, reason, ownedIds) : Promise.resolve(), this.cancelPendingForms(sessionID)]);
  }

  private async handleElicitationRequest(s: BridgeSession, params: AcpElicitationRequestParams, options?: { readonly recordForQuestionTool?: boolean }): Promise<AcpElicitationOutcome> {
    if (this.disposed || s.activeTurn?.cancelled || (params.mode && params.mode !== "form")) { if ((s.activeTurn?.activeNativeTools.size ?? 0) === 0) this.maybeTriggerSteerPivot(s.sessionID); return { action: "cancel" }; }
    const { title, fields, foldedOtherKeys } = mapElicitationToOpenCodeForm(params), isQ = fields.length > 0 && fields.every((f) => f.type === "string" || f.type === "multiselect"), recQ = options?.recordForQuestionTool !== false && isQ;
    let created: any;
    try { created = await this.ctx.session.form.create({ sessionID: s.sessionID, title, fields: fields as any, metadata: { kind: isQ ? "question" : "mcp-elicitation", source: ACP_PROVIDER_ID, ...(params.toolCallId ? { toolCallId: params.toolCallId } : {}) } as any }, { signal: this.disposeAbort.signal }); } catch { if ((s.activeTurn?.activeNativeTools.size ?? 0) === 0) this.maybeTriggerSteerPivot(s.sessionID); return { action: "cancel" }; }
    const formID = String(created?.id ?? "");
    if (!formID) { if ((s.activeTurn?.activeNativeTools.size ?? 0) === 0) this.maybeTriggerSteerPivot(s.sessionID); return { action: "cancel" }; }
    if (this.disposed || s.activeTurn?.cancelled) { await this.ctx.session.form.cancel({ sessionID: s.sessionID, formID, message: this.disposed ? "Session disposed" : "Turn cancelled" }).catch(() => {}); if ((s.activeTurn?.activeNativeTools.size ?? 0) === 0) this.maybeTriggerSteerPivot(s.sessionID); return { action: "cancel" }; }
    return new Promise<AcpElicitationOutcome>((resolve) => {
      let settled = false, pollTimer: ReturnType<typeof setInterval> | undefined, timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => { clearInterval(pollTimer); clearTimeout(timeoutTimer); pollTimer = timeoutTimer = undefined; };
      const recordQ = (r: ResolvedQuestionResult) => {
        if (!recQ || !s.activeTurn) return;
        const callId = typeof params.toolCallId === "string" && params.toolCallId.trim() ? params.toolCallId.trim() : undefined;
        if (callId) s.activeTurn.resolvedQuestionsByCallId.set(callId, r);
        s.activeTurn.resolvedQuestionQueue.push({ callId, resolved: r });
      };
      const settle = (outcome: AcpElicitationOutcome) => { if (!settled) { settled = true; this.pendingForms.delete(formID); cleanup(); resolve(outcome); if ((s.activeTurn?.activeNativeTools.size ?? 0) === 0) this.maybeTriggerSteerPivot(s.sessionID); } };
      const settleAccept = (raw: Record<string, unknown>) => { if (!settled) { recordQ({ action: "accept", items: extractQuestionAnswersFromForm(fields, raw) }); settle({ action: "accept", content: mapFormAnswerToElicitationContent(raw, foldedOtherKeys) }); } };
      const settleCancel = () => { if (!settled) { recordQ({ action: "cancel", items: [] }); settle({ action: "cancel" }); } };
      this.pendingForms.set(formID, { sessionID: s.sessionID, formID, resolveAccept: settleAccept, resolveCancel: settleCancel, cleanup });
      timeoutTimer = setTimeout(() => { settleCancel(); void this.ctx.session.form.cancel({ sessionID: s.sessionID, formID }).catch(() => {}); }, REVERSE_REQUEST_TIMEOUT_MS);
      timeoutTimer.unref?.();
      pollTimer = setInterval(() => {
        void this.ctx.session.form.get({ sessionID: s.sessionID, formID }, { signal: this.disposeAbort.signal }).then((d) => {
          if (d?.state?.status === "answered" && d.state.answer && typeof d.state.answer === "object") settleAccept(d.state.answer as Record<string, unknown>);
          else if (d?.state?.status === "cancelled") settleCancel();
        }).catch(() => {});
      }, FORM_FALLBACK_POLL_MS);
      pollTimer.unref?.();
    });
  }

  handleFormEvent(event: { readonly type: string; readonly data?: Record<string, unknown> }): void {
    const formID = typeof event?.data?.id === "string" ? event.data.id : "", entry = formID ? this.pendingForms.get(formID) : undefined;
    if (!entry) return;
    if (event.type === "form.replied") entry.resolveAccept(event.data?.answer && typeof event.data.answer === "object" && !Array.isArray(event.data.answer) ? (event.data.answer as Record<string, unknown>) : {});
    else if (event.type === "form.cancelled") entry.resolveCancel();
  }

  private async cancelPendingForms(sid?: string): Promise<void> {
    const targets = [...this.pendingForms.values()].filter((e) => !sid || e.sessionID === sid);
    for (const e of targets) e.resolveCancel();
    if (targets.length > 0) await Promise.allSettled(targets.map((e) => this.ctx.session.form.cancel({ sessionID: e.sessionID, formID: e.formID })));
  }

  private handleProcExit(s: BridgeSession, proc: AcpProcess, code: number | null, signal: NodeJS.Signals | null, tail: string, disposedByBridge: boolean): void {
    this.deleteActiveProc(proc);
    if (disposedByBridge || this.disposed || this.intentionallyDisposed.has(proc) || (s.proc && s.proc !== proc)) return;
    s.lastError = scrubSecrets(`agy acp exited (code=${code}, signal=${signal})${tail ? `: ${tail.split("\n").at(-1)}` : ""}`, this.activeAuthSecrets());
    this.resetSessionProcFields(s, proc); void this.revokeSessionCapabilities(s.sessionID, { preserveSubagentRuns: true });
    const ownedPermissionIds = [...this.pendingPermissions.values()].filter((e) => e.sessionID === s.sessionID).map((e) => e.acpPermissionId);
    this.cancelPendingPermissions(s.sessionID); void this.cancelPendingForms(s.sessionID);
    if (ownedPermissionIds.length > 0) void this.rejectPendingPermissions(s.sessionID, "Antigravity process exited", ownedPermissionIds);
    if (s.activeTurn) { this.finishControllerWithError(s, s.activeTurn, new Error(s.lastError)); s.activeTurn = undefined; }
  }

  private async rejectPendingPermissions(sessionID: string, reason: string, acpPermissionIds?: readonly string[]): Promise<void> {
    if (acpPermissionIds && acpPermissionIds.length === 0) return;
    try {
      const owned = acpPermissionIds ? new Set(acpPermissionIds) : undefined, pending = await this.ctx.permission.list({ sessionID });
      const targets = (Array.isArray(pending) ? pending : []).filter((req) => { const aid = req?.metadata?.acpPermissionId; return Boolean(req?.id) && (!owned || (typeof aid === "string" && owned.has(aid))); });
      await Promise.all(targets.map((req) => this.ctx.permission.reply({ sessionID, requestID: req.id, decision: "reject", message: reason }).catch(() => {})));
    } catch {}
  }

  private rememberIgnoredInboxId(s: BridgeSession, inboxID: string): void {
    const ignored = (s.ignoredInboxIds ??= new Set());
    ignored.add(inboxID);
    while (ignored.size > 64) {
      const oldest = ignored.values().next().value;
      if (oldest === undefined) break;
      ignored.delete(oldest);
    }
  }

  private setInboxDelivery(s: BridgeSession, inboxID: string, delivery: string | undefined): void {
    if (delivery === "steer") { (s.pendingSteerInboxIds ??= new Set()).add(inboxID); s.queuedPromptInboxIds?.delete(inboxID); }
    else if (delivery === "queue") { (s.queuedPromptInboxIds ??= new Set()).add(inboxID); s.pendingSteerInboxIds?.delete(inboxID); }
  }

  handlePromptAdmitted(input: { readonly sessionID?: string; readonly messageID?: string; readonly delivery?: string }): void {
    if (!input.sessionID || !input.messageID || !this.hasSession(input.sessionID)) return;
    const s = this.sessions.get(input.sessionID);
    if (!s) return;
    if (!s.activeTurn) {
      s.pendingSteerInboxIds?.delete(input.messageID);
      s.queuedPromptInboxIds?.delete(input.messageID);
      this.rememberIgnoredInboxId(s, input.messageID);
      return;
    }
    if (input.delivery === "steer" || input.delivery === "queue") {
      this.setInboxDelivery(s, input.messageID, input.delivery);
      s.ignoredInboxIds?.delete(input.messageID);
    }
  }

  handleInboxEvent(evt: any): void {
    const sid = evt?.data?.sessionID;
    if (typeof sid !== "string" || !sid || !this.hasSession(sid)) return;
    const s = this.sessions.get(sid);
    if (!s) return;
    const inboxID = typeof evt?.data?.inboxID === "string" && evt.data.inboxID ? evt.data.inboxID : undefined;
    if (evt.type === "session.inbox.enqueued") {
      const itemType = evt?.data?.item?.type;
      if (!inboxID || (itemType !== "user" && itemType !== "prompt")) return;
      if (s.ignoredInboxIds?.has(inboxID)) return;
      this.setInboxDelivery(s, inboxID, evt?.data?.item?.delivery);
      return;
    }
    if (evt.type === "session.inbox.delivery.changed") {
      if (!inboxID) return;
      const delivery = evt?.data?.delivery;
      if (delivery === "steer" && (s.queuedPromptInboxIds?.has(inboxID) || s.pendingSteerInboxIds?.has(inboxID))) {
        this.setInboxDelivery(s, inboxID, delivery);
      } else if (delivery === "queue" && s.pendingSteerInboxIds?.has(inboxID)) {
        this.setInboxDelivery(s, inboxID, delivery);
        if ((s.pendingSteerInboxIds?.size ?? 0) === 0 && s.activeTurn) s.activeTurn.steerPivotPendingAfterGate = false;
      }
      return;
    }
    if (evt.type === "session.inbox.delivered" || evt.type === "session.inbox.cancelled") {
      if (!inboxID) return;
      s.pendingSteerInboxIds?.delete(inboxID);
      s.queuedPromptInboxIds?.delete(inboxID);
      this.rememberIgnoredInboxId(s, inboxID);
      if ((s.pendingSteerInboxIds?.size ?? 0) === 0 && s.activeTurn) s.activeTurn.steerPivotPendingAfterGate = false;
    }
  }

  private maybeTriggerSteerPivot(sessionID: string, options?: { readonly atToolBoundary?: boolean }): void {
    if (this.disposed) return;
    const s = this.sessions.get(sessionID), turn = s?.activeTurn;
    if (!s || !turn) return;
    if (turn.promptInFlight !== true || turn.cancelled || turn.abortedOnApiError || turn.steerPivotFired) return;
    if ((s.pendingSteerInboxIds?.size ?? 0) === 0) {
      turn.steerPivotPendingAfterGate = false;
      return;
    }
    if (turn.activeNativeTools.size !== 0) return;
    const atBoundary = options?.atToolBoundary === true || turn.steerPivotPendingAfterGate === true;
    if (!atBoundary) return;
    for (const e of this.pendingPermissions.values()) if (e.sessionID === sessionID) { turn.steerPivotPendingAfterGate = true; return; }
    for (const e of this.pendingForms.values()) if (e.sessionID === sessionID) { turn.steerPivotPendingAfterGate = true; return; }
    turn.steerPivotPendingAfterGate = false;
    turn.steerPivotFired = true;
    void Promise.resolve().then(() => this.handleInterrupt(sessionID, "Steered by user", { onlyTurn: turn })).catch(() => {});
  }

  private abortTurnController(turn: ActiveTurn, reason?: unknown): void {
    turn.controllerCleanup?.();
    turn.controllerCleanup = undefined;
    const controller = turn.controller;
    turn.controller = undefined;
    if (!controller) return;
    const err = reason instanceof Error && reason.name === "AbortError"
      ? reason
      : Object.assign(new Error(typeof reason === "string" && reason ? reason : "Step interrupted"), { name: "AbortError" });
    try { controller.error(err); } catch {}
  }

  async handleShutdownInterrupt(sessionID: string): Promise<void> {
    if (!sessionID || !this.hasSession(sessionID)) return;
    this.shutdownInterruptedIds.add(sessionID);
    await this.persistInterruptedTurns({ reason: "shutdown", extraSessionIds: [sessionID] });
  }

  async handleInterrupt(sessionID: string, reason = "Cancelled", options?: { readonly onlyTurn?: ActiveTurn }): Promise<void> {
    const s = this.sessions.get(sessionID);
    const isDirectUserStop = !options?.onlyTurn && (reason === "Interrupted by user" || reason === "Stream cancelled" || reason === "Cancelled");
    if (isDirectUserStop && s?.preparingTurn) s.preparingTurn.cancelled = true;
    if (options?.onlyTurn && s?.activeTurn !== options.onlyTurn) {
      if (options.onlyTurn.cancelled && s?.cancelWaitLock) await s.cancelWaitLock;
      return;
    }
    if (this.shutdownInterruptedIds.has(sessionID) && reason === "Aborted" && !options?.onlyTurn) {
      const turn = s?.activeTurn;
      if (turn && s) {
        if (turn.promptInFlight && s.proc && !s.proc.isClosed && s.acpSessionId) s.proc.notifyCancel(s.acpSessionId);
        this.abortTurnController(turn, "Step interrupted");
        await this.persistTurnHistoryCheckpoints(s, turn, true);
        if (s.activeTurn === turn) { s.activeTurn = undefined; this.retryDrainedBatchFlush(s); }
      }
      await this.cancelSessionPermissionsAndForms(sessionID, reason);
      return;
    }
    if (isDirectUserStop) this.shutdownInterruptedIds.delete(sessionID);
    const shouldClearPersisted = reason === "Interrupted by user" || reason === "Stream cancelled";
    if (shouldClearPersisted) this.markExplicitlyCancelled(sessionID);
    if (!s?.activeTurn) {
      await this.cancelSessionPermissionsAndForms(sessionID, reason);
      if (shouldClearPersisted) await this.clearPersistedInterruptedTurn(sessionID).catch(() => {});
      if (s?.cancelWaitLock) await s.cancelWaitLock;
      return;
    }
    if (s.activeTurn.cancelled) {
      if (isDirectUserStop) s.activeTurn.steerPivotFired = false;
      if (shouldClearPersisted) await this.clearPersistedInterruptedTurn(sessionID).catch(() => {});
      if (s.cancelWaitLock) await s.cancelWaitLock;
      return;
    }
    const turn = s.activeTurn, activeProc = s.proc, promptPromise = turn.promptPromise;
    turn.cancelled = true; turn.cancelReason = reason;
    if (turn.promptInFlight && s.proc && !s.proc.isClosed && s.acpSessionId) s.proc.notifyCancel(s.acpSessionId);
    const finishCancelled = () => {
      if (reason === "Session execution failed") this.finishControllerWithError(s, turn, new Error(reason));
      else this.emitFinishTurn(s, turn, "cancelled", "stop", false);
      if (s.activeTurn === turn) s.activeTurn = undefined;
    };
    const waitPromise = (async () => {
      await this.cancelSessionPermissionsAndForms(sessionID, reason);
      if (shouldClearPersisted) await this.clearPersistedInterruptedTurn(sessionID).catch(() => {});
      if (!promptPromise) { if (s.activeTurn === turn) finishCancelled(); return; }
      const settled = await this.waitForPromptSettle(promptPromise);
      if (!settled && s.activeTurn === turn) { if (turn.promptInFlight && !turn.abortedOnApiError) await this.persistTurnHistoryCheckpoints(s, turn, true); finishCancelled(); }
      if (!settled && activeProc && s.proc === activeProc) await this.clearSessionProc(s, activeProc);
    })();
    s.cancelWaitLock = waitPromise;
    try { await waitPromise; } finally { if (s.cancelWaitLock === waitPromise) s.cancelWaitLock = undefined; }
  }

  private isRetryableResumeError(err: unknown): boolean {
    if (this.disposeAbort.signal.aborted) return false;
    if (err instanceof AgyNotFoundError) return false;
    const e = err as { name?: unknown; acpCode?: unknown; acpTimeout?: unknown } | null | undefined;
    if (e?.name === "AbortError") return false;
    if (e?.acpTimeout === true) return true;
    const acpCode = typeof e?.acpCode === "number" ? e.acpCode : undefined;
    if (acpCode === -32000 || acpCode === -32002 || acpCode === -32600 || acpCode === -32601 || acpCode === -32602 || acpCode === -32800) return false;
    const msg = err instanceof Error ? err.message : String(err ?? "");
    if (isTosDisabledError(msg) || isGlobalBreakerError(msg) || isQuotaFailureError(msg) || isAuthFailureText(msg)) return false;
    if (/ACP request .* aborted|\bplugin was disposed\b|\bsession was deleted\b/i.test(msg)) return false;
    if (/\bsession\b[^\n]{0,40}\b(?:not found|does not exist|unknown|invalid|expired)\b|\bmethod not found\b|\binvalid params\b|\bunsupported\b/i.test(msg)) return false;
    return true;
  }

  private async rollbackPostCompactionState(s: BridgeSession, options?: { readonly preserveContextBaseline?: boolean }): Promise<void> {
    const agentInSystemPrompt = Boolean(s.systemPromptAppendedAgent && s.injectedAgentInstructions === s.systemPromptAppendedAgent && (!s.systemPromptAppendedAgentHash || !s.injectedAgentInstructionsHash || s.injectedAgentInstructionsHash === s.systemPromptAppendedAgentHash));
    const instructionsInSystemPrompt = Boolean(s.systemPromptAppendedHash && s.injectedOpenCodeInstructionsHash === s.systemPromptAppendedHash);
    s.historyCheckpoints = s.historyInterrupted = s.historyPrefix = s.capturedPriorGroups = undefined;
    const keysToClear: string[] = [KEY_PREFIX.history];
    if (!options?.preserveContextBaseline) keysToClear.push(KEY_PREFIX.contextBaseline);
    if (!agentInSystemPrompt) {
      s.injectedAgentInstructions = s.systemPromptAppendedAgent;
      s.injectedAgentInstructionsHash = s.systemPromptAppendedAgent ? s.systemPromptAppendedAgentHash : undefined;
      if (!s.systemPromptAppendedAgent) keysToClear.push(KEY_PREFIX.agent, KEY_PREFIX.agentHash, KEY_PREFIX.systemPromptAgent, KEY_PREFIX.systemPromptAgentHash);
    }
    if (!instructionsInSystemPrompt) {
      if (!s.systemPromptAppendedHash) {
        s.injectedOpenCodeInstructionsHash = s.injectedBaseInstructionsHash = s.injectedBridgeInstructionsHash = s.injectedBaseChunkHashes = undefined;
        keysToClear.push(KEY_PREFIX.instructions, KEY_PREFIX.instructionsBase, KEY_PREFIX.instructionsBridge, KEY_PREFIX.instructionsBaseChunks);
      } else {
        s.injectedOpenCodeInstructionsHash = s.systemPromptAppendedHash;
        s.injectedBaseInstructionsHash = s.systemPromptAppendedBaseHash;
        s.injectedBridgeInstructionsHash = s.systemPromptAppendedBridgeHash;
        s.injectedBaseChunkHashes = s.systemPromptAppendedBaseChunkHashes;
      }
    }
    await this.clearSessionKeys(s.sessionID, keysToClear);
    const sid = s.sessionID;
    if (!agentInSystemPrompt && s.systemPromptAppendedAgent) {
      await Promise.all([this.setOrDelStored(KEY_PREFIX.agent, sid, s.systemPromptAppendedAgent), this.setOrDelStored(KEY_PREFIX.agentHash, sid, s.systemPromptAppendedAgentHash)]);
    }
    if (!instructionsInSystemPrompt && s.systemPromptAppendedHash) {
      await Promise.all([
        this.setOrDelStored(KEY_PREFIX.instructions, sid, s.systemPromptAppendedHash), this.setOrDelStored(KEY_PREFIX.instructionsBase, sid, s.systemPromptAppendedBaseHash),
        this.setOrDelStored(KEY_PREFIX.instructionsBridge, sid, s.systemPromptAppendedBridgeHash), this.setOrDelStored(KEY_PREFIX.instructionsBaseChunks, sid, s.systemPromptAppendedBaseChunkHashes),
      ]);
    }
  }

  async compactSession(sessionID: string, options?: { readonly modelID?: string }): Promise<{ compacted: boolean; summary: string; reason?: string; tokens?: ReturnType<typeof buildTokenUsage> }> {
    if (this.disposed || !sessionID) return { compacted: false, summary: "" };
    await this.loadPersistedCooldown();
    if (this.getGlobalBlockReason()) return { compacted: false, summary: "" };
    const existing = this.sessions.get(sessionID);
    if (!existing?.acpSessionId && typeof (await this.storeGet(`${KEY_PREFIX.session}${sessionID}`)) !== "string") return { compacted: false, summary: "" };
    const s = this.getOrCreateSession(sessionID);
    if (s.activeTurn || s.sessionOpLock) return { compacted: false, summary: "" };
    if (s.cancelWaitLock) await s.cancelWaitLock;
    if (s.activeTurn || s.sessionOpLock) return { compacted: false, summary: "" };
    const requestedModelId = typeof options?.modelID === "string" && options.modelID.trim() ? options.modelID.trim() : undefined;
    const prevUsed = s.lastContextUsed, modelId = requestedModelId ?? s.lastModelId;
    if (modelId && this.cooldownForModel(modelId)) return { compacted: false, summary: "" };
    let failureIdentity = s.authIdentity ?? this.lastAuthIdentity;
    let failureSecrets = this.activeAuthSecrets();
    let releaseSessionOpLock!: () => void;
    const sessionOpLock = new Promise<void>((resolve) => { releaseSessionOpLock = resolve; });
    s.sessionOpLock = sessionOpLock;
    try {
    try {
      const { proc, acpSessionId, sessionState } = await this.ensureAcpSession(s);
      if (s.authIdentity && s.authIdentity !== failureIdentity) {
        failureIdentity = s.authIdentity;
        failureSecrets = this.activeAuthSecrets() ?? failureSecrets;
      }
      if (sessionState === "fresh") {
        await this.clearSessionProc(s, proc, { closeAcpId: acpSessionId });
        await this.storeDel(`${KEY_PREFIX.session}${sessionID}`);
        if (s.lastContextUsed === undefined) s.lastContextUsed = prevUsed;
        return { compacted: false, summary: "", reason: "Previous Antigravity session could not be resumed for native compaction." };
      }
      const effectiveModelId = s.lastModelId ?? modelId;
      if (this.getGlobalBlockReason() || (effectiveModelId && this.cooldownForModel(effectiveModelId))) return { compacted: false, summary: "" };
      if (s.availableCommands && !s.availableCommands.has("compact")) return { compacted: false, summary: "" };
      s.lastContextUsed = undefined;
      const capture: string[] = []; s.compactCapture = capture;
      let promptResult: AcpPromptResult | undefined;
      try {
        const promptPromise = proc.prompt(acpSessionId, [{ type: "text", text: "/compact" }], { timeoutMs: COMPACT_TIMEOUT_MS });
        const outcome = await awaitAbortableRace(promptPromise, this.disposeAbort.signal, COMPACT_TIMEOUT_MS);
        if (outcome.status === "fulfilled") promptResult = outcome.value;
        const timedOut = outcome.status === "timeout" || (outcome.status === "rejected" && (outcome.error as any)?.acpTimeout === true);
        if (timedOut || outcome.status === "aborted") {
          if (!proc.isClosed) proc.notifyCancel(acpSessionId);
          const settled = await this.waitForPromptSettle(promptPromise);
          if (!settled && s.proc === proc) await this.clearSessionProc(s, proc);
          if (s.lastContextUsed === undefined) s.lastContextUsed = prevUsed;
          return { compacted: false, summary: "", reason: timedOut ? "Antigravity /compact timed out" : "Antigravity /compact aborted" };
        }
        if (outcome.status === "rejected") throw outcome.error;
      } finally { if (s.compactCapture === capture) s.compactCapture = undefined; }
      const summary = capture.join("").trim();
      if (summary && ACP_STREAM_API_ERROR_NOTICE_PATTERN.test(summary)) {
        this.recordUpstreamFailure(summary, { modelID: s.lastModelId ?? modelId, secrets: failureSecrets, identity: failureIdentity });
        if (s.lastContextUsed === undefined) s.lastContextUsed = prevUsed;
        return { compacted: false, summary: "" };
      }
      await this.rollbackPostCompactionState(s);
      s.pendingSilentCompactionInstructionReplay = undefined;
      s.lastPositiveContextUsed = undefined;
      s.lastPositiveContextModelId = undefined;
      const tokens = buildTokenUsage(promptResult?.usage);
      this.clearAuthConnectionStatus();
      return { compacted: true, summary: summary || "Antigravity natively compacted the ACP session.", ...(tokens ? { tokens } : {}) };
    } catch (err) {
      if (!isAbortError(err)) this.recordUpstreamFailure(err instanceof Error ? err.message : String(err), { modelID: s.lastModelId ?? modelId, secrets: failureSecrets, identity: failureIdentity });
      if (s.lastContextUsed === undefined) s.lastContextUsed = prevUsed;
      return { compacted: false, summary: "" };
    }
    } finally {
      if (s.sessionOpLock === sessionOpLock) s.sessionOpLock = undefined;
      releaseSessionOpLock();
    }
  }

  markRevertStaged(sessionID: string, staged: boolean): void {
    const s = sessionID ? (staged ? this.getOrCreateSession(sessionID) : this.sessions.get(sessionID)) : undefined;
    if (s) { s.revertStaged = staged; s.pendingRevertCommitAck = false; }
  }
  async handleRevertCommitted(sessionID: string): Promise<void> {
    if (!sessionID) return;
    const s = this.sessions.get(sessionID);
    if (s?.pendingRevertCommitAck) { s.pendingRevertCommitAck = false; return; }
    await this.resetSession(sessionID, { reason: "Session reverted", clearSuppressedBg: true });
  }

  private async loadHistoryCheckpoints(s: BridgeSession): Promise<PersistedHistoryCheckpoints> {
    if (s.historyCheckpoints !== undefined) {
      const p = s.historyPrefix;
      return { checkpoints: s.historyCheckpoints, interrupted: s.historyInterrupted === true, ...(p ? { prefixCount: p.count, prefixDigest: p.digest, prefixMessages: p.messages } : {}) };
    }
    const parsed = parseHistoryCheckpoints(await this.storeGet(`${KEY_PREFIX.history}${s.sessionID}`));
    s.historyCheckpoints = parsed.checkpoints; s.historyInterrupted = parsed.interrupted;
    s.historyPrefix = parsed.prefixCount && parsed.prefixDigest && parsed.prefixMessages ? { count: parsed.prefixCount, digest: parsed.prefixDigest, messages: parsed.prefixMessages } : undefined;
    return parsed;
  }

  private saveHistoryCheckpoints(s: BridgeSession, window: PersistedHistoryWindow, options?: { readonly interrupted?: boolean }): Promise<void> {
    const interrupted = options?.interrupted === true;
    s.historyCheckpoints = window.checkpoints; s.historyInterrupted = interrupted;
    s.historyPrefix = window.prefixCount > 0 && window.prefixDigest && window.prefixMessages > 0 ? { count: window.prefixCount, digest: window.prefixDigest, messages: window.prefixMessages } : undefined;
    return this.storeSet(`${KEY_PREFIX.history}${s.sessionID}`, { checkpoints: window.checkpoints, interrupted, ...(s.historyPrefix ? { prefixCount: s.historyPrefix.count, prefixDigest: s.historyPrefix.digest, prefixMessages: s.historyPrefix.messages } : {}) });
  }

  private async loadSuppressedBackgroundCounts(s: BridgeSession): Promise<ReadonlyMap<string, number>> {
    if (s.suppressedBackgroundCounts !== undefined) return s.suppressedBackgroundCounts;
    const parsed = parseSuppressedBackgroundCounts(await this.storeGet(`${KEY_PREFIX.suppressedBg}${s.sessionID}`));
    s.suppressedBackgroundCounts = parsed;
    return parsed;
  }

  private async saveSuppressedBackgroundCounts(s: BridgeSession, next: ReadonlyMap<string, number>): Promise<void> {
    const capped = new Map(next);
    while (capped.size > SUPPRESSED_BG_MAX) {
      const oldest = capped.keys().next().value;
      if (oldest === undefined) break;
      capped.delete(oldest);
    }
    if (s.suppressedBackgroundCounts && sameCountMap(s.suppressedBackgroundCounts, capped)) return;
    s.suppressedBackgroundCounts = new Map(capped);
    if (capped.size === 0) await this.storeDel(`${KEY_PREFIX.suppressedBg}${s.sessionID}`);
    else await this.storeSet(`${KEY_PREFIX.suppressedBg}${s.sessionID}`, Object.fromEntries(capped));
  }

  private persistTurnHistoryCheckpoints = (s: BridgeSession, turn: ActiveTurn, interrupted: boolean): Promise<void> => {
    if (turn.historySaved || turn.skipHistorySave || turn.abortedOnApiError || this.disposed || !turn.submittedHistory?.checkpoints.length) return Promise.resolve();
    turn.historySaved = true;
    const raw = this.saveHistoryCheckpoints(s, turn.submittedHistory, { interrupted });
    const tracked = raw.catch(() => {});
    s.pendingHistorySave = tracked;
    void tracked.finally(() => { if (s.pendingHistorySave === tracked) s.pendingHistorySave = undefined; });
    return raw;
  };

  private async flushPendingHistorySave(s: BridgeSession | undefined): Promise<void> {
    const pending = s?.pendingHistorySave;
    if (!pending || !s) return;
    s.pendingHistorySave = undefined;
    await pending.catch(() => {});
  }

  private sessionResetEpoch(sessionID: string): number {
    return this.sessionResetEpochs.get(sessionID) ?? 0;
  }

  private bumpSessionResetEpoch(sessionID: string): number {
    const next = this.sessionResetEpoch(sessionID) + 1;
    this.sessionResetEpochs.set(sessionID, next);
    if (this.sessionResetEpochs.size > 1024) {
      const oldest = this.sessionResetEpochs.keys().next().value;
      if (oldest !== undefined) this.sessionResetEpochs.delete(oldest);
    }
    return next;
  }

  async resetSession(sessionID: string, options?: { readonly cwd?: string; readonly reason?: string; readonly clearTitle?: boolean; readonly preserveRevertCommitAck?: boolean; readonly clearSuppressedBg?: boolean; readonly overlapTeardown?: boolean; readonly preserveSubagentRuns?: boolean; readonly preserveBatchBuffer?: boolean }): Promise<void> {
    this.bumpSessionResetEpoch(sessionID);
    const existing = this.sessions.get(sessionID);
    if (existing?.activeTurn) existing.activeTurn.skipHistorySave = true;
    await this.flushPendingHistorySave(existing);
    await this.handleInterrupt(sessionID, options?.reason ?? "Session reset");
    await this.flushPendingHistorySave(this.sessions.get(sessionID));
    await this.revokeSessionCapabilities(sessionID, { preserveSubagentRuns: options?.preserveSubagentRuns });
    const s = this.sessions.get(sessionID);
    if (s) {
      if (options?.preserveBatchBuffer) { clearTimeout(s.batchFlushTimer); s.batchFlushTimer = undefined; s.pendingBatchFlush = false; }
      else this.clearBatchBuffer(s);
      this.clearDeferredRestartWaiting(s);
      if (options?.cwd) s.cwd = options.cwd;
      const oldProc = s.proc, oldAcpId = s.acpSessionId;
      if (options?.overlapTeardown && oldProc) {
        this.resetSessionProcFields(s, oldProc);
        this.intentionallyDisposed.add(oldProc); this.deleteActiveProc(oldProc);
        try {
          oldProc.rebindHandlers({
            onUpdate: () => {},
            onPermissionRequest: async () => ({ outcome: "cancelled" }),
            onElicitationRequest: async () => ({ action: "cancel" }),
            onExit: () => {},
          });
        } catch {}
        const teardown = (async () => {
          if (oldAcpId && oldProc.supportsCloseSession()) await oldProc.closeSession(oldAcpId, TEARDOWN_CLOSE_SESSION_TIMEOUT_MS).catch(() => {});
          await oldProc.dispose(TEARDOWN_DISPOSE_GRACE_MS).catch(() => {});
        })();
        this.trackBackgroundTeardown(oldProc, teardown);
      } else {
        await this.clearSessionProc(s, oldProc, { closeAcpId: oldAcpId });
      }
      Object.assign(s, {
        availableCommands: undefined, resumeFallbackWarning: undefined, subagentDesired: undefined, subagentOmittedForCatalog: undefined, subagentAgent: undefined,
        injectedAgentInstructions: undefined, injectedAgentInstructionsHash: undefined, injectedOpenCodeInstructionsHash: undefined, injectedBaseInstructionsHash: undefined, injectedBridgeInstructionsHash: undefined, injectedBaseChunkHashes: undefined, systemPromptAppendedHash: undefined, systemPromptAppendedBaseHash: undefined, systemPromptAppendedBridgeHash: undefined, systemPromptAppendedBaseChunkHashes: undefined, systemPromptAppendedAgent: undefined, systemPromptAppendedAgentHash: undefined, lastPositiveContextUsed: undefined, lastPositiveContextModelId: undefined, pendingSilentCompactionInstructionReplay: undefined, resolvedOpenCodeSkills: undefined, resolvedOpenCodeSkillsGeneration: undefined, resolvedOpenCodeSkillsCwd: undefined, lastOpenCodeDate: undefined, compactCapture: undefined,
        revertStaged: false, historyCheckpoints: undefined, historyInterrupted: undefined, historyPrefix: undefined, capturedPriorGroups: undefined,
        lastContextUsed: undefined, lastContextSize: undefined, lastSteps: undefined, lastStepsSignature: undefined, permissionAutoContinuesInUserTurn: 0, lastError: null,
        ...(!options?.preserveRevertCommitAck ? { pendingRevertCommitAck: false } : {}),
        ...(options?.clearTitle || options?.clearSuppressedBg ? { suppressedBackgroundCounts: undefined } : {}),
        ...(options?.clearTitle ? { knownAcpSessionIds: undefined, lastTitleSent: undefined, lastAcpTitle: undefined, pendingTitleUpdate: undefined, lastAutoTitle: undefined, userRenamedTitle: undefined } : {}),
      });
    }
    await this.clearSessionKeys(sessionID, [KEY_PREFIX.session, ...(options?.clearTitle ? [KEY_PREFIX.knownSessions, KEY_PREFIX.title] : []), ...(options?.clearTitle || options?.clearSuppressedBg ? [KEY_PREFIX.suppressedBg] : []), KEY_PREFIX.agent, KEY_PREFIX.agentHash, KEY_PREFIX.systemPromptAgent, KEY_PREFIX.systemPromptAgentHash, KEY_PREFIX.instructions, KEY_PREFIX.instructionsBase, KEY_PREFIX.instructionsBridge, KEY_PREFIX.instructionsBaseChunks, KEY_PREFIX.systemPromptInstructions, KEY_PREFIX.date, KEY_PREFIX.history, KEY_PREFIX.contextBaseline, ...(options?.clearTitle ? [KEY_PREFIX.permWait] : [])]);
  }

  async disposeSessionProcess(sessionID: string, options?: { readonly guard?: () => boolean; readonly preserveSubagentRuns?: boolean }): Promise<void> {
    await this.handleInterrupt(sessionID, "Session paused");
    if (options?.guard && !options.guard()) return;
    await this.revokeSessionCapabilities(sessionID, { preserveSubagentRuns: options?.preserveSubagentRuns });
    if (options?.guard && !options.guard()) return;
    const s = this.sessions.get(sessionID);
    if (s?.proc) await this.clearSessionProc(s, s.proc);
  }

  private async disposeSessionProcessLocked(sessionID: string, shouldDispose: () => boolean): Promise<boolean> {
    const s = this.sessions.get(sessionID);
    if (!s || s.deleted || s.startLock || !shouldDispose()) return false;
    return this.withSessionLock(s, async () => {
      if (this.disposed || s.deleted || this.sessions.get(sessionID) !== s || s.activeTurn || !s.proc || !shouldDispose()) return false;
      await this.disposeSessionProcess(sessionID, { guard: shouldDispose });
      return true;
    });
  }

  private isSessionIdle = (sid: string) => {
    const s = this.sessions.get(sid);
    return Boolean(s && !s.activeTurn && !s.sessionOpLock && s.proc && !this.bridgeOptions.subagentBroker?.hasActiveRuns(sid) && Date.now() - s.lastActivityAt >= SESSION_IDLE_TIMEOUT_MS);
  };

  async retireIdleChildSession(sessionID: string, backgroundCount = 0): Promise<boolean> {
    if (!sessionID || this.disposed || backgroundCount > 0) return false;
    const canRetire = (s?: BridgeSession) => Boolean(
      s?.proc && !s.deleted && !s.activeTurn && !s.sessionOpLock && !s.preparingTurn && !s.startLock && !s.deferredRestartWaiting && !s.pendingBatchFlush && !s.batchFlushTimer && !s.bufferedBackgroundResults?.length && !this.bridgeOptions.subagentBroker?.hasActiveRuns(sessionID),
    );
    const s = this.sessions.get(sessionID);
    if (s?.isChildSession === false) return false;
    if (!canRetire(s)) return false;
    if (!isTempDirectory(s!.cwd)) {
      const info = await Promise.resolve(this.ctx.session.get({ sessionID }, { signal: this.disposeAbort.signal })).catch(() => undefined);
      if (typeof info?.parentID !== "string" || !info.parentID.trim()) return false;
    }
    if (this.disposed || this.sessions.get(sessionID) !== s || !canRetire(s)) return false;
    const targetProc = s!.proc!;
    return this.withSessionLock(s!, async () => {
      if (this.disposed || this.sessions.get(sessionID) !== s || s!.proc !== targetProc || !canRetire(s)) return false;
      await this.clearSessionProc(s!, targetProc);
      await this.revokeSessionCapabilities(sessionID);
      return true;
    });
  }

  private async reapIdleSessions(): Promise<void> {
    if (this.disposed) return;
    for (const s of [...this.sessions.values()]) {
      if (!this.isSessionIdle(s.sessionID) || s!.startLock || s!.sessionOpLock) continue;
      const reaped = await this.disposeSessionProcessLocked(s.sessionID, () => this.isSessionIdle(s.sessionID)).catch(() => false);
      const after = this.sessions.get(s.sessionID);
      if (reaped && after && !after.proc && !after.activeTurn) after.capturedPriorGroups = undefined;
    }
  }

  private async resolveParentTitleState(parentID: string): Promise<{ readonly acpTitle?: string; readonly autoTitle?: string; readonly userRenamed?: string } | undefined> {
    const mem = this.sessions.get(parentID);
    const stored = await this.storeGet<Record<string, unknown>>(`${KEY_PREFIX.title}${parentID}`);
    const pick = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;
    const acpTitle = pick(mem?.lastAcpTitle) ?? pick(stored?.acpTitle);
    const autoTitle = pick(mem?.lastAutoTitle) ?? pick(stored?.autoTitle);
    const userRenamed = pick(mem?.userRenamedTitle) ?? pick(stored?.userRenamed);
    if (!acpTitle && !autoTitle && !userRenamed) return undefined;
    return { ...(acpTitle ? { acpTitle } : {}), ...(autoTitle ? { autoTitle } : {}), ...(userRenamed ? { userRenamed } : {}) };
  }

  private async inheritParentTitleState(parentID: string, apply: (patch: { readonly userRenamed?: string; readonly autoTitle?: string }) => Promise<void> | void): Promise<void> {
    const parentTitle = await this.resolveParentTitleState(parentID);
    if (parentTitle?.userRenamed) await apply({ userRenamed: parentTitle.userRenamed });
    else if (parentTitle?.acpTitle || parentTitle?.autoTitle) await apply({ autoTitle: parentTitle.acpTitle || parentTitle.autoTitle! });
  }

  private saveTitleState(sid: string, patch: { readonly acpTitle?: string; readonly autoTitle?: string; readonly userRenamed?: string }): void {
    if (!sid) return;
    const liveSession = this.sessions.get(sid);
    if (this.deletedSessionIds.has(sid) && !(liveSession && !liveSession.deleted)) return;
    const buildNext = (acp?: string, auto?: string, user?: string) => ({ ...(acp ? { acpTitle: acp } : {}), ...(auto ? { autoTitle: auto } : {}), ...(user ? { userRenamed: user } : {}) });
    const s = this.sessions.get(sid);
    if (s) { void this.storeSet(`${KEY_PREFIX.title}${sid}`, buildNext(patch.acpTitle ?? s.lastAcpTitle, patch.autoTitle ?? s.lastAutoTitle, patch.userRenamed ?? s.userRenamedTitle)); return; }
    void (async () => {
      const key = `${KEY_PREFIX.title}${sid}`, ex = await this.storeGet<Record<string, unknown>>(key);
      if (!((ex && typeof ex === "object") || typeof (await this.storeGet(`${KEY_PREFIX.session}${sid}`)) === "string")) return;
      if (this.deletedSessionIds.has(sid)) return;
      const p = ex && typeof ex === "object" ? ex : {};
      await this.storeSet(key, buildNext(patch.acpTitle ?? (typeof p.acpTitle === "string" ? p.acpTitle : undefined), patch.autoTitle ?? (typeof p.autoTitle === "string" ? p.autoTitle : undefined), patch.userRenamed ?? (typeof p.userRenamed === "string" ? p.userRenamed : undefined)));
    })();
  }

  async hydrateTitleState(s: BridgeSession, currentTitle?: string, forkParentId?: string): Promise<void> {
    const raw = await this.storeGet<Record<string, unknown>>(`${KEY_PREFIX.title}${s.sessionID}`);
    let clearStored = false;
    if (raw && typeof raw === "object") {
      const acp = typeof raw.acpTitle === "string" ? raw.acpTitle.trim() : "", auto = typeof raw.autoTitle === "string" ? raw.autoTitle.trim() : "", user = typeof raw.userRenamed === "string" ? raw.userRenamed.trim() : "";
      if (!s.lastAcpTitle && acp && !isDefaultSessionTitle(acp)) { s.lastAcpTitle = acp; s.lastTitleSent ??= acp; }
      if (!s.lastAutoTitle && auto) s.lastAutoTitle = auto;
      if (user) { if (isDefaultSessionTitle(user) || (s.lastAutoTitle && user === s.lastAutoTitle)) clearStored = true; else s.userRenamedTitle ??= user; }
    }
    if (clearStored) this.saveTitleState(s.sessionID, {});
    if (!raw && forkParentId && !s.userRenamedTitle && !s.lastAcpTitle && !s.lastAutoTitle) {
      await this.inheritParentTitleState(forkParentId, (patch) => {
        if (patch.userRenamed) s.userRenamedTitle = patch.userRenamed;
        else if (patch.autoTitle) s.lastAutoTitle = patch.autoTitle;
        this.saveTitleState(s.sessionID, patch);
      });
    }
    const isCustom = (t: string) => Boolean(t && !isDefaultSessionTitle(t) && t !== s.lastAcpTitle && t !== s.lastAutoTitle);
    const recent = this.recentUserRenames.get(s.sessionID);
    if (recent !== undefined) { this.recentUserRenames.delete(s.sessionID); if (!s.userRenamedTitle && isCustom(recent)) { s.userRenamedTitle = recent; this.saveTitleState(s.sessionID, { userRenamed: recent }); } }
    const cur = typeof currentTitle === "string" ? currentTitle.trim() : "", autoTs = cur ? (this.recentAutoTitles.get(`${s.sessionID}\0${cur}`) ?? this.recentAutoTitles.get(cur)) : undefined;
    if (autoTs !== undefined && Date.now() - autoTs <= 60_000) { s.lastAutoTitle ??= cur; this.saveTitleState(s.sessionID, { autoTitle: cur }); }
    else if (!s.userRenamedTitle && isCustom(cur)) { s.userRenamedTitle = cur; this.saveTitleState(s.sessionID, { userRenamed: cur }); }
  }

  getKnownAcpTitle = (sid?: string) => { const s = sid ? this.sessions.get(sid) : undefined; return s && !s.userRenamedTitle ? (s.lastAcpTitle ?? s.lastTitleSent) : undefined; };

  markAutoTitle(sessionID: string | undefined, title?: string): void {
    const trimmed = typeof title === "string" ? title.trim() : "";
    if (!trimmed) return;
    const now = Date.now();
    for (const [k, ts] of this.recentAutoTitles) if (now - ts > 60_000) this.recentAutoTitles.delete(k);
    if (this.recentAutoTitles.size >= 32) this.recentAutoTitles.delete(this.recentAutoTitles.keys().next().value!);
    const mapKey = sessionID ? `${sessionID}\0${trimmed}` : trimmed;
    this.recentAutoTitles.set(mapKey, now);
    if (sessionID) { this.getOrCreateSession(sessionID).lastAutoTitle = trimmed; this.saveTitleState(sessionID, { autoTitle: trimmed }); }
  }

  private pushAcpTitle(s: BridgeSession, title: string, force = false): void {
    if (s.userRenamedTitle || s.pendingTitleUpdate === title || (!force && s.lastTitleSent === title)) return;
    s.pendingTitleUpdate = title;
    try {
      void Promise.resolve(this.ctx.session.update({ sessionID: s.sessionID, title }, { signal: this.disposeAbort.signal })).then(() => {
        if (s.pendingTitleUpdate === title) s.pendingTitleUpdate = undefined;
        if (this.deletedSessionIds.has(s.sessionID) || s.deleted) return;
        if (s.userRenamedTitle) { void Promise.resolve(this.ctx.session.update({ sessionID: s.sessionID, title: s.userRenamedTitle }, { signal: this.disposeAbort.signal })).catch(() => {}); return; }
        s.lastTitleSent = title; this.saveTitleState(s.sessionID, { acpTitle: title });
      }, () => { if (s.pendingTitleUpdate === title) s.pendingTitleUpdate = undefined; });
    } catch { s.pendingTitleUpdate = undefined; }
  }

  handleSessionRenamed(sessionID: string, title?: string): void {
    const trimmed = typeof title === "string" ? title.trim() : "";
    if (!trimmed) return;
    const s = this.sessions.get(sessionID), autoTs = this.recentAutoTitles.get(`${sessionID}\0${trimmed}`) ?? this.recentAutoTitles.get(trimmed);
    if (autoTs !== undefined && Date.now() - autoTs <= 60_000) {
      const target = this.getOrCreateSession(sessionID);
      target.lastAutoTitle = trimmed; this.saveTitleState(sessionID, { autoTitle: trimmed });
      if (!target.userRenamedTitle && target.lastAcpTitle && target.lastAcpTitle !== trimmed) this.pushAcpTitle(target, target.lastAcpTitle, true);
      return;
    }
    if (s) {
      if (s.lastAutoTitle === trimmed) { if (!s.userRenamedTitle && s.lastAcpTitle && s.lastAcpTitle !== trimmed) this.pushAcpTitle(s, s.lastAcpTitle, true); return; }
      if (s.lastTitleSent === trimmed || s.pendingTitleUpdate === trimmed || s.lastAcpTitle === trimmed || isDefaultSessionTitle(trimmed)) return;
      s.userRenamedTitle = trimmed; this.recentUserRenames.delete(sessionID);
    } else {
      if (isDefaultSessionTitle(trimmed)) return;
      if (this.recentUserRenames.size >= 64) this.recentUserRenames.delete(this.recentUserRenames.keys().next().value!);
      this.recentUserRenames.set(sessionID, trimmed);
    }
    this.saveTitleState(sessionID, { userRenamed: trimmed });
  }

  async handleSessionMoved(sessionID: string, newDirectory?: string): Promise<void> {
    if (!newDirectory) return;
    this.bumpSessionResetEpoch(sessionID);
    const s = this.sessions.get(sessionID);
    if (!s || s.cwd !== newDirectory) await this.resetSession(sessionID, { cwd: newDirectory, reason: "Session moved" });
    if (isPathInsideRoot(path.resolve(this.defaultCwd), path.resolve(newDirectory))) return;
    const tracked = this.sessions.get(sessionID);
    if (tracked && !tracked.activeTurn && !tracked.startLock && !tracked.proc) { this.sessions.delete(sessionID); this.syncReaperTimer(); }
  }

  async handleSessionForked(sessionID: string, data?: { readonly parentID?: string; readonly boundary?: { readonly type?: string; readonly messageID?: string }; readonly cwd?: string }): Promise<void> {
    if (!sessionID || this.disposed || data?.boundary?.type !== "through" || this.deletedSessionIds.has(sessionID)) return;
    if (this.pendingForks.has(sessionID)) { await this.pendingForks.get(sessionID)!.catch(() => {}); return; }
    const existing = this.sessions.get(sessionID);
    if (existing?.deleted || existing?.acpSessionId || existing?.proc || existing?.startLock) return;
    const parentID = typeof data?.parentID === "string" ? data.parentID.trim() : "", parent = parentID && parentID !== sessionID ? this.sessions.get(parentID) : undefined;
    if (!parent?.proc || parent.proc.isClosed || !parent.acpSessionId || !parent.proc.supportsForkSession()) return;
    const forkEpoch = this.sessionResetEpoch(sessionID);
    const task = (async () => {
      if (typeof (await this.storeGet(`${KEY_PREFIX.session}${sessionID}`)) === "string") return;
      while (parent.cancelWaitLock || parent.sessionOpLock) {
        if (parent.cancelWaitLock) await parent.cancelWaitLock.catch(() => {});
        if (parent.sessionOpLock) await parent.sessionOpLock.catch(() => {});
      }
      const cur = this.sessions.get(sessionID);
      if (this.disposed || this.deletedSessionIds.has(sessionID) || !parent.proc || parent.proc.isClosed || !parent.acpSessionId || !parent.proc.supportsForkSession() || cur?.deleted || cur?.acpSessionId || cur?.proc || cur?.startLock) return;
      let releaseSessionOpLock!: () => void;
      const sessionOpLock = new Promise<void>((resolve) => { releaseSessionOpLock = resolve; });
      parent.sessionOpLock = sessionOpLock;
      let forkedId: string | undefined;
      try {
        let cwd = typeof data?.cwd === "string" && data.cwd.trim() ? data.cwd.trim() : parent.cwd || this.defaultCwd;
        if (!data?.cwd) { try { const info = await this.ctx.session.get({ sessionID }, { signal: this.disposeAbort.signal }); if (info?.location?.directory) cwd = info.location.directory; } catch {} }
        const eager = parent.eagerMcpServers ?? [];
        const forked = await parent.proc.forkSession(parent.acpSessionId, cwd, eager.length > 0 ? { antigravity: { eagerMcpServers: [...eager] } } : undefined);
        if (typeof forked?.sessionId === "string" && forked.sessionId) {
          const forkedSessionId = forked.sessionId;
          if (!this.deletedSessionIds.has(sessionID)) forkedId = forkedSessionId;
          if (parent.proc.supportsCloseSession()) await parent.proc.closeSession(forkedSessionId).catch(() => {});
        }
      } catch {} finally {
        if (parent.sessionOpLock === sessionOpLock) parent.sessionOpLock = undefined;
        releaseSessionOpLock();
      }
      const currentFork = () => !this.disposed
        && this.sessionResetEpoch(sessionID) === forkEpoch
        && !this.deletedSessionIds.has(sessionID)
        && !this.sessions.get(sessionID)?.acpSessionId
        && !this.sessions.get(sessionID)?.deleted;
      if (forkedId && currentFork()) {
        await Promise.all([
          (async () => { if (currentFork()) await this.storeSet(`${KEY_PREFIX.session}${sessionID}`, forkedId); })(),
          this.inheritForkedSessionState(sessionID, parentID, undefined, currentFork),
        ]);
      }
    })();
    this.pendingForks.set(sessionID, task);
    void task.finally(() => { if (this.pendingForks.get(sessionID) === task) this.pendingForks.delete(sessionID); });
    await task;
  }

  async ensureLazyForkFromParent(sessionID: string, forkParentID: string): Promise<void> {
    if (!sessionID || !forkParentID || forkParentID === sessionID || this.disposed || this.deletedSessionIds.has(sessionID)) return;
    if (this.pendingForks.has(sessionID)) await this.pendingForks.get(sessionID)?.catch(() => {});
    if (this.sessions.get(sessionID)?.acpSessionId || typeof (await this.storeGet(`${KEY_PREFIX.session}${sessionID}`)) === "string") return;
    await this.handleSessionForked(sessionID, { parentID: forkParentID, boundary: { type: "through" } });
    if (this.pendingForks.has(sessionID)) await this.pendingForks.get(sessionID)?.catch(() => {});
  }

  private setOrDelStored(prefix: string, sid: string, value: string | readonly string[] | undefined): Promise<void> {
    return value && (typeof value === "string" || value.length > 0) ? this.storeSet(`${prefix}${sid}`, typeof value === "string" ? value : [...value]) : this.storeDel(`${prefix}${sid}`);
  }
  private persistAgentState(s: BridgeSession, agent: string, hash: string, includeSystemPrompt = false): void {
    s.injectedAgentInstructions = agent;
    s.injectedAgentInstructionsHash = hash;
    this.setOrDelStored(KEY_PREFIX.agent, s.sessionID, agent);
    this.setOrDelStored(KEY_PREFIX.agentHash, s.sessionID, hash);
    if (includeSystemPrompt) {
      s.systemPromptAppendedAgent = agent;
      s.systemPromptAppendedAgentHash = hash;
      this.setOrDelStored(KEY_PREFIX.systemPromptAgent, s.sessionID, agent);
      this.setOrDelStored(KEY_PREFIX.systemPromptAgentHash, s.sessionID, hash);
    }
  }
  private persistInstructionHashes(
    s: BridgeSession,
    ins: { readonly hash: string; readonly baseHash: string; readonly bridgeHash: string; readonly baseChunkHashes: readonly string[] } | undefined,
    updateChunks: boolean,
  ): void {
    s.injectedOpenCodeInstructionsHash = ins?.hash ?? "";
    s.injectedBaseInstructionsHash = ins?.baseHash ?? "";
    s.injectedBridgeInstructionsHash = ins?.bridgeHash ?? "";
    this.setOrDelStored(KEY_PREFIX.instructions, s.sessionID, ins?.hash);
    this.setOrDelStored(KEY_PREFIX.instructionsBase, s.sessionID, ins?.baseHash);
    this.setOrDelStored(KEY_PREFIX.instructionsBridge, s.sessionID, ins?.bridgeHash);
    if (updateChunks) {
      const nextChunks = ins?.baseChunkHashes;
      s.injectedBaseChunkHashes = ins ? nextChunks : undefined;
      this.setOrDelStored(KEY_PREFIX.instructionsBaseChunks, s.sessionID, nextChunks);
    }
  }
  private async resolveStoredSessionString(sid: string, prefix: string, inMem?: string): Promise<string | undefined> {
    const raw = inMem ?? (await this.storeGet(`${prefix}${sid}`));
    return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
  }

  private async resolveStoredSystemPromptInstructions(sessionID: string, fallback?: StoredSystemPromptInstructions): Promise<StoredSystemPromptInstructions | undefined> {
    const raw: unknown = fallback ?? (await this.storeGet(`${KEY_PREFIX.systemPromptInstructions}${sessionID}`));
    if (!raw || typeof raw !== "object") return undefined;
    const rec = raw as Record<string, unknown>;
    if (typeof rec.hash !== "string" || !rec.hash.trim()) return undefined;
    const baseHash = typeof rec.baseHash === "string" && rec.baseHash.trim() ? rec.baseHash.trim() : undefined;
    const bridgeHash = typeof rec.bridgeHash === "string" && rec.bridgeHash.trim() ? rec.bridgeHash.trim() : undefined;
    const baseChunkHashes = parseStoredStringArray(rec.baseChunkHashes);
    return { hash: rec.hash.trim(), ...(baseHash ? { baseHash } : {}), ...(bridgeHash ? { bridgeHash } : {}), ...(baseChunkHashes?.length ? { baseChunkHashes } : {}) };
  }

  private async resolveStoredBaseChunkHashes(sessionID: string, inMem?: readonly string[]): Promise<readonly string[] | undefined> {
    if (inMem !== undefined) return inMem;
    const cur = this.sessions.get(sessionID)?.injectedBaseChunkHashes;
    if (cur !== undefined) return cur;
    return parseStoredStringArray(await this.storeGet(`${KEY_PREFIX.instructionsBaseChunks}${sessionID}`));
  }

  private async inheritForkedSessionState(childID: string, parentID: string, target?: BridgeSession, guard?: () => boolean): Promise<void> {
    const stillValid = () => !this.deletedSessionIds.has(childID) && (!guard || guard());
    if (!stillValid()) return;
    const parent = this.sessions.get(parentID), setField = (key: string, value: unknown) => { if (target) (target as any)[key] = value; };
    await Promise.all([
      ...SESSION_STRING_FIELDS.map(async ([field, prefix]) => {
        if (target?.[field] !== undefined) return;
        const inherited = await this.resolveStoredSessionString(parentID, prefix, parent?.[field]);
        if (!stillValid()) return;
        if (inherited) { setField(field, inherited); await this.storeSet(`${prefix}${childID}`, inherited); }
      }),
      (async () => {
        if (target?.injectedBaseChunkHashes !== undefined) return;
        const chunks = await this.resolveStoredBaseChunkHashes(parentID, parent?.injectedBaseChunkHashes);
        if (!stillValid()) return;
        if (chunks?.length) { setField("injectedBaseChunkHashes", chunks); await this.storeSet(`${KEY_PREFIX.instructionsBaseChunks}${childID}`, [...chunks]); }
      })(),
      (async () => {
        if (target?.systemPromptAppendedHash !== undefined) return;
        const sysIns = await this.resolveStoredSystemPromptInstructions(parentID, parent?.systemPromptAppendedHash ? { hash: parent.systemPromptAppendedHash, baseHash: parent.systemPromptAppendedBaseHash, bridgeHash: parent.systemPromptAppendedBridgeHash, baseChunkHashes: parent.systemPromptAppendedBaseChunkHashes } : undefined);
        if (!stillValid() || !sysIns?.hash) return;
        const persisted = { hash: sysIns.hash, ...(sysIns.baseHash ? { baseHash: sysIns.baseHash } : {}), ...(sysIns.bridgeHash ? { bridgeHash: sysIns.bridgeHash } : {}), ...(sysIns.baseChunkHashes?.length ? { baseChunkHashes: [...sysIns.baseChunkHashes] } : {}) };
        if (target) Object.assign(target, { systemPromptAppendedHash: sysIns.hash, systemPromptAppendedBaseHash: sysIns.baseHash, systemPromptAppendedBridgeHash: sysIns.bridgeHash, systemPromptAppendedBaseChunkHashes: sysIns.baseChunkHashes });
        await this.storeSet(`${KEY_PREFIX.systemPromptInstructions}${childID}`, persisted);
      })(),
      (async () => {
        const existingTitle = await this.storeGet<Record<string, unknown>>(`${KEY_PREFIX.title}${childID}`);
        if (!stillValid()) return;
        if (target?.userRenamedTitle || target?.lastAcpTitle || target?.lastAutoTitle || (existingTitle && typeof existingTitle === "object" && (typeof existingTitle.userRenamed === "string" && existingTitle.userRenamed.trim() || typeof existingTitle.acpTitle === "string" && existingTitle.acpTitle.trim() || typeof existingTitle.autoTitle === "string" && existingTitle.autoTitle.trim()))) return;
        await this.inheritParentTitleState(parentID, async (patch) => {
          if (!stillValid()) return;
          if (patch.userRenamed) setField("userRenamedTitle", patch.userRenamed);
          else if (patch.autoTitle) setField("lastAutoTitle", patch.autoTitle);
          await this.storeSet(`${KEY_PREFIX.title}${childID}`, patch);
        });
      })(),
      (async () => {
        const hist = parent?.historyCheckpoints?.length
          ? { checkpoints: parent.historyCheckpoints, interrupted: parent.historyInterrupted === true, ...(parent.historyPrefix ? { prefixCount: parent.historyPrefix.count, prefixDigest: parent.historyPrefix.digest, prefixMessages: parent.historyPrefix.messages } : {}) }
          : parseHistoryCheckpoints(await this.storeGet(`${KEY_PREFIX.history}${parentID}`));
        if (!stillValid() || hist.checkpoints.length === 0) return;
        const pfx = hist.prefixCount && hist.prefixDigest && hist.prefixMessages ? { count: hist.prefixCount, digest: hist.prefixDigest, messages: hist.prefixMessages } : undefined;
        if (target) Object.assign(target, { historyCheckpoints: hist.checkpoints, historyInterrupted: hist.interrupted, historyPrefix: pfx, capturedPriorGroups: undefined });
        await this.storeSet(`${KEY_PREFIX.history}${childID}`, { checkpoints: hist.checkpoints, interrupted: hist.interrupted, ...(pfx ? { prefixCount: pfx.count, prefixDigest: pfx.digest, prefixMessages: pfx.messages } : {}) });
      })(),
    ]);
  }

  setPendingCommandReply(sessionID: string, commandName: string, reply: string): void {
    const norm = commandName.trim().replace(/^\/+/, "");
    if (sessionID && norm) this.pendingCommandReplies.set(sessionID, { commandText: `/${norm}`, reply });
  }
  consumePendingCommandReply(sessionID: string, prompt?: readonly any[]): string | undefined {
    const entry = this.pendingCommandReplies.get(sessionID);
    if (!entry || (prompt !== undefined && !matchesPendingCommandPrompt(prompt, entry.commandText))) return undefined;
    this.pendingCommandReplies.delete(sessionID);
    return entry.reply;
  }

  private clearBatchBuffer(s: BridgeSession): string[] {
    clearTimeout(s.batchFlushTimer); s.batchFlushTimer = undefined; s.pendingBatchFlush = false;
    const drained = s.bufferedBackgroundResults ? [...s.bufferedBackgroundResults] : [];
    s.bufferedBackgroundResults = undefined;
    return drained;
  }
  private clearDeferredRestartWaiting(s: BridgeSession): void {
    s.deferredRestartWaiting = false;
    s.deferredRestartNoticeText = undefined;
    if (s.deferredRestartTimer) { clearTimeout(s.deferredRestartTimer); s.deferredRestartTimer = undefined; }
  }

  private scheduleDeferredRestartFallback(s: BridgeSession): void {
    if (this.disposed || !s.deferredRestartWaiting || s.deferredRestartTimer) return;
    const delayMs = Math.max(0, this.bridgeOptions.batchFlushGraceMs ?? BATCH_IDLE_FLUSH_GRACE_MS);
    s.deferredRestartTimer = setTimeout(() => {
      s.deferredRestartTimer = undefined;
      void (async () => {
        if (this.disposed || !s.deferredRestartWaiting || s.activeTurn || this.bridgeOptions.subagentBroker?.hasActiveRuns?.(s.sessionID)) return;
        if (typeof this.bridgeOptions.subagentBroker?.reconcileActiveRuns === "function") {
          await this.bridgeOptions.subagentBroker.reconcileActiveRuns(s.sessionID).catch(() => {});
        }
        if (this.disposed || !s.deferredRestartWaiting || s.activeTurn || this.bridgeOptions.subagentBroker?.hasActiveRuns?.(s.sessionID)) return;
        const noticeText = s.deferredRestartNoticeText || "The server restarted while you were working. Continue from where you left off without repeating completed work.";
        try {
          await this.ctx.session.synthetic({ sessionID: s.sessionID, text: noticeText, delivery: "queue", resume: true }, { signal: this.disposeAbort.signal });
        } catch { return; }
        if (this.disposed || s.deleted || !s.deferredRestartWaiting) return;
        s.deferredRestartWaiting = false;
        s.deferredRestartNoticeText = undefined;
        s.bypassNextRestartSubagentWait = true;
      })();
    }, delayMs);
    s.deferredRestartTimer.unref?.();
  }

  notifySubagentRunsDrained(parentSessionID: string): void {
    if (this.disposed) return;
    const s = this.sessions.get(parentSessionID);
    if (!s || s.deleted) return;
    if (s.bufferedBackgroundResults?.length) {
      if (s.pendingBatchFlush || s.batchFlushTimer) return;
      if (this.bridgeOptions.subagentBroker?.hasActiveRuns?.(parentSessionID)) return;
      const graceMs = Math.max(0, this.bridgeOptions.batchFlushGraceMs ?? BATCH_IDLE_FLUSH_GRACE_MS);
      const trigger = () => {
        s.batchFlushTimer = undefined;
        if (this.disposed || s.deleted || !s.bufferedBackgroundResults?.length || s.pendingBatchFlush || s.activeTurn) return;
        if (this.bridgeOptions.subagentBroker?.hasActiveRuns?.(parentSessionID)) return;
        s.pendingBatchFlush = true;
        void this.ctx.session.synthetic({ sessionID: s.sessionID, text: BATCH_FLUSH_MARKER, resume: true }, { signal: this.disposeAbort.signal }).catch(() => { s.pendingBatchFlush = false; });
      };
      if (graceMs === 0) { trigger(); return; }
      s.batchFlushTimer = setTimeout(trigger, graceMs);
      s.batchFlushTimer.unref?.();
      return;
    }
    if (s.deferredRestartWaiting) this.scheduleDeferredRestartFallback(s);
  }

  async deleteSession(sessionID: string): Promise<void> {
    this.shutdownInterruptedIds.delete(sessionID);
    this.pendingCommandReplies.delete(sessionID);
    this.deletedSessionIds.delete(sessionID); this.deletedSessionIds.add(sessionID);
    while (this.deletedSessionIds.size > 512) this.deletedSessionIds.delete(this.deletedSessionIds.values().next().value!);
    const s = this.sessions.get(sessionID);
    if (s) { s.deleted = true; s.pendingSteerInboxIds = undefined; s.queuedPromptInboxIds = undefined; s.ignoredInboxIds = undefined; this.clearDeferredRestartWaiting(s); }
    await this.pendingForks.get(sessionID)?.catch(() => {});
    await this.resetSession(sessionID, { reason: "Session deleted", clearTitle: true });
    await this.pendingForks.get(sessionID)?.catch(() => {});
    if (s?.startLock) await s.startLock.catch(() => {});
    if (s?.proc) await this.clearSessionProc(s, s.proc);
    if (this.sessions.get(sessionID) === s) { this.sessions.delete(sessionID); this.syncReaperTimer(); }
  }

  private markExplicitlyCancelled(sessionID: string): void {
    if (!sessionID) return;
    this.explicitlyCancelledIds.delete(sessionID);
    this.explicitlyCancelledIds.add(sessionID);
    while (this.explicitlyCancelledIds.size > 512) this.explicitlyCancelledIds.delete(this.explicitlyCancelledIds.values().next().value!);
    this.persistedInterruptedIds.delete(sessionID);
  }

  private cacheStoredInterruptedTurnIds(key: string, ids: Iterable<string>): void {
    this.storedInterruptedTurnIdsByKey.set(key, new Set(ids));
    this.loadedInterruptedTurnKeys.add(key);
  }

  private async ensureStoredInterruptedTurnIdsLoaded(): Promise<void> {
    const keys = [this.interruptedTurnsStorageKey(), INTERRUPTED_TURNS_STORAGE_KEY].filter((key) => !this.loadedInterruptedTurnKeys.has(key));
    if (keys.length === 0) return;
    const now = Date.now();
    const raws = await Promise.all(keys.map((key) => this.storeGet(key)));
    keys.forEach((key, index) => { if (!this.loadedInterruptedTurnKeys.has(key)) this.cacheStoredInterruptedTurnIds(key, parseInterruptedTurnsRecord(raws[index], now).sessions); });
  }

  private isStoredInterruptedTurn(sessionID: string): boolean {
    for (const ids of this.storedInterruptedTurnIdsByKey.values()) if (ids.has(sessionID)) return true;
    return false;
  }

  private enqueueInterruptedTurnsPersistence(task: () => Promise<void>): Promise<void> {
    const run = this.interruptedTurnsPersistenceChain.then(() => task(), () => task());
    this.interruptedTurnsPersistenceChain = run.then(() => undefined, () => undefined);
    return run;
  }

  async clearPersistedInterruptedTurn(sessionID: string): Promise<void> {
    if (!sessionID) return;
    const hasActiveSession = this.sessions.has(sessionID);
    const trackedPersisted = this.persistedInterruptedIds.has(sessionID) || this.isStoredInterruptedTurn(sessionID);
    this.markExplicitlyCancelled(sessionID);
    await this.enqueueInterruptedTurnsPersistence(async () => {
      if (!hasActiveSession && !trackedPersisted) {
        await this.ensureStoredInterruptedTurnIdsLoaded();
        if (!this.isStoredInterruptedTurn(sessionID)) return;
      }
      const keys = [this.interruptedTurnsStorageKey(), INTERRUPTED_TURNS_STORAGE_KEY], now = Date.now();
      const raws = await Promise.all(keys.map((key) => this.storeGet(key)));
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i], parsed = parseInterruptedTurnsRecord(raws[i], now);
        if (!parsed.hasSessionsArray) { this.cacheStoredInterruptedTurnIds(key, []); continue; }
        if (!parsed.sessions.includes(sessionID)) { this.cacheStoredInterruptedTurnIds(key, parsed.sessions); continue; }
        const filtered = parsed.sessions.filter((id) => id !== sessionID);
        this.cacheStoredInterruptedTurnIds(key, filtered);
        if (filtered.length === 0) await this.storeDel(key);
        else await this.storeSet(key, { ...(parsed.savedAt !== undefined ? { savedAt: parsed.savedAt } : {}), ...(parsed.updatedAt !== undefined ? { updatedAt: parsed.updatedAt } : {}), ...(parsed.reason ? { reason: parsed.reason } : {}), sessions: filtered });
      }
    });
  }

  async persistInterruptedTurns(options?: { readonly reason?: "reload" | "shutdown"; readonly extraSessionIds?: readonly string[]; readonly onlyExtra?: boolean }): Promise<void> {
    await this.enqueueInterruptedTurnsPersistence(async () => {
      const onlyExtra = options?.onlyExtra === true;
      const activeIds = onlyExtra ? [] : [...this.sessions.values()]
        .filter((s) => !this.bridgeOptions.subagentBroker?.isChildSession?.(s.sessionID) && ((s.activeTurn && !s.activeTurn.abortedOnApiError && !(s.activeTurn.cancelled && !s.activeTurn.steerPivotFired)) || (s.preparingTurn && !s.preparingTurn.cancelled && !s.preparingTurn.abortSignal?.aborted) || (s.deferredRestartWaiting === true && !s.deleted && !this.explicitlyCancelledIds.has(s.sessionID))))
        .map((s) => s.sessionID);
      for (const rawId of options?.extraSessionIds ?? []) {
        const id = typeof rawId === "string" ? rawId.trim() : "";
        if (!id || this.explicitlyCancelledIds.has(id) || this.bridgeOptions.subagentBroker?.isChildSession?.(id)) continue;
        const local = this.sessions.get(id), at = local?.activeTurn;
        if ((at && (at.abortedOnApiError || (at.cancelled && !at.steerPivotFired))) || local?.preparingTurn?.cancelled) continue;
        activeIds.push(id);
      }
      const key = this.interruptedTurnsStorageKey(), now = Date.now();
      const existing = parseInterruptedTurnsRecord(await this.storeGet(key), now);
      const existingSessions = existing.valid ? existing.sessions.filter((id) => !this.explicitlyCancelledIds.has(id)) : [];
      if (!onlyExtra) for (const id of activeIds) this.persistedInterruptedIds.add(id);
      const merged = new Set<string>(onlyExtra ? [...existingSessions, ...activeIds] : [...existingSessions, ...this.persistedInterruptedIds]);
      for (const id of this.explicitlyCancelledIds) merged.delete(id);
      const nextReason: "reload" | "shutdown" = options?.reason === "shutdown" || this.persistedInterruptedReason === "shutdown" || (existing.valid && existing.reason === "shutdown") ? "shutdown" : "reload";
      this.persistedInterruptedReason = nextReason;
      if (merged.size === 0) {
        await this.storeDel(key);
        if (this.loadedInterruptedTurnKeys.has(key)) this.storedInterruptedTurnIdsByKey.set(key, new Set());
        return;
      }
      if (existing.valid && existing.reason === nextReason && existingSessions.length === merged.size && existingSessions.every((id) => merged.has(id))) {
        if (this.loadedInterruptedTurnKeys.has(key)) this.storedInterruptedTurnIdsByKey.set(key, new Set(merged));
        return;
      }
      const savedAt = existing.valid && existing.savedAt !== undefined ? Math.min(existing.savedAt, now) : now;
      const payload: Record<string, unknown> = { savedAt, reason: nextReason, sessions: [...merged], ...(existing.valid && existing.savedAt !== undefined && existing.savedAt < now ? { updatedAt: now } : {}) };
      await this.storeSet(key, payload);
      if (this.loadedInterruptedTurnKeys.has(key)) this.storedInterruptedTurnIdsByKey.set(key, new Set(merged));
    });
  }

  disposeAll(options?: { readonly allowHandover?: boolean; readonly reason?: "reload" | "shutdown" }): Promise<void> {
    const allowHandover = options?.allowHandover === true;
    const isShutdown = options?.reason === "shutdown";
    if (this.disposePromise) return allowHandover ? this.disposePromise : this.disposePromise.then(() => clearReloadHandoverForLocation(this.defaultCwd).catch(() => {}));
    if (isShutdown) this.disposedForShutdown = true;
    this.disposed = true; this.pendingCatalogReprobe = false;
    this.bridgeOptions.subagentBroker?.setOnParentRunsDrained?.(undefined);
    if (this.lateResumeCallback) {
      const { activeBridges } = getReloadCoordinator(), set = activeBridges.get(this.locationKey);
      set?.delete(this.lateResumeCallback);
      if (set?.size === 0) activeBridges.delete(this.locationKey);
      this.lateResumeCallback = undefined;
    }
    this.catalogProbeAbort?.abort(new Error("opencode-agy-client plugin was disposed")); this.disposeAbort.abort();
    for (const m of [this.manualOpenCodeSkillsCache, this.pendingForks, this.deletedSessionIds, this.pendingCommandReplies, this.recentAutoTitles, this.recentUserRenames] as const) m.clear();
    const pendingPermissionSessionIds = new Set([...this.pendingPermissions.values()].map((e) => e.sessionID));
    this.cancelPendingPermissions(); clearInterval(this.reaperTimer); this.reaperTimer = undefined;
    if (this.orphanSweepTimer) { clearTimeout(this.orphanSweepTimer); this.orphanSweepTimer = undefined; }
    this.cancelStaleCatalogProbeTimer();
    this.invalidateAuthCache();
    const warmDispose = this.disposeWarmProc();
    const btwWarmDispose = this.disposeBtwWarmProc();
    const disposalKey = this.locationKey;
    const prevDisposal = activeDisposalsByLocation.get(disposalKey);
    this.disposePromise = (async () => {
      await this.persistInterruptedTurns({ reason: isShutdown ? "shutdown" : "reload" });
      const jobs: Promise<void>[] = this.catalogProbePromise ? [this.catalogProbePromise.then(() => undefined, () => undefined)] : [];
      jobs.push(warmDispose, btwWarmDispose);
      for (const sid of pendingPermissionSessionIds) jobs.push(this.rejectPendingPermissions(sid, "opencode-agy-client plugin was disposed").catch(() => {}));
      const parked: ParkedProcessEntry[] = [];
      for (const s of this.sessions.values()) {
        await this.flushPendingHistorySave(s);
        this.clearBatchBuffer(s);
        this.clearDeferredRestartWaiting(s);
        const turn = s.activeTurn;
        if (turn) {
          this.clearToolHeartbeatTimer(turn);
          if (turn.promptInFlight && !turn.historySaved && !turn.skipHistorySave && !turn.abortedOnApiError && turn.submittedHistory?.checkpoints.length) { turn.historySaved = true; jobs.push(this.saveHistoryCheckpoints(s, turn.submittedHistory, { interrupted: true })); }
          const notice = turn.abortedOnApiError || (turn.cancelled && !turn.steerPivotFired) ? PLUGIN_UNLOADED_NOTICE : PLUGIN_RELOADING_NOTICE;
          if (this.shutdownInterruptedIds.has(s.sessionID)) {
            if (s.activeTurn === turn) s.activeTurn = undefined;
            this.abortTurnController(turn, "Step interrupted");
          } else if (isShutdown) {
            if (s.activeTurn === turn) s.activeTurn = undefined;
            const { deferredShutdownClosers } = getReloadCoordinator();
            let set = deferredShutdownClosers.get(this.locationKey);
            if (!set) { set = new Set(); deferredShutdownClosers.set(this.locationKey, set); }
            let settled = false, timer: ReturnType<typeof setTimeout> | undefined;
            turn.deferredShutdownCloser = true;
            const settle = (after: () => void): void => {
              if (settled) return;
              settled = true; clearTimeout(timer);
              set?.delete(entry); if (set?.size === 0) deferredShutdownClosers.delete(this.locationKey);
              turn.deferredShutdownCloser = false; after();
            };
            const entry: DeferredShutdownCloser = {
              close: () => settle(() => { this.emitFinishTurn(s, turn, "plugin_unloaded", "stop", true, notice); }),
              cancel: () => settle(() => { this.abortTurnController(turn, "Step interrupted"); }),
            };
            set.add(entry);
            timer = setTimeout(entry.close, Math.max(0, this.bridgeOptions.deferredShutdownCloseMs ?? DEFERRED_SHUTDOWN_CLOSE_MS));
            timer.unref?.();
          } else {
            this.emitFinishTurn(s, turn, "plugin_unloaded", "stop", true, notice);
          }
        }
        if (s.proc) {
          const { proc, acpSessionId: sid } = s;
          if (turn && !proc.isClosed && sid) proc.notifyCancel(sid);
          if (allowHandover && !turn && !s.startLock && !proc.isClosed && !isTempDirectory(s.cwd) && !s.hasPluginHostedMcp) {
            parked.push({ sessionID: s.sessionID, proc, cwd: s.cwd, authIdentity: s.authIdentity, lastContextUsed: s.lastContextUsed, lastActiveAt: s.lastActivityAt, mcpSignature: s.lastMcpSignature });
            this.deleteActiveProc(proc); s.proc = undefined;
            proc.rebindHandlers({ onUpdate: () => {}, onPermissionRequest: async () => ({ outcome: "cancelled" }), onElicitationRequest: undefined, onExit: () => {} });
            continue;
          }
          jobs.push(this.clearSessionProc(s, proc));
        }
      }
      if (parked.length > 0) registerHandover(this.locationKey, parked);
      for (const proc of this.activeProcs) { this.intentionallyDisposed.add(proc); jobs.push(proc.dispose().catch(() => {})); }
      for (const proc of this.teardownProcs) jobs.push(proc.dispose(0).catch(() => {}));
      for (const td of this.pendingTeardowns) jobs.push(td);
      await Promise.allSettled(jobs); await this.cancelPendingForms();
      for (const host of [this.codeModeHost, this.skillBridgeHost, this.worktreeBridgeHost]) await host?.dispose().catch(() => {});
      this.activeProcs.clear(); this.sessions.clear();
      this.shutdownInterruptedIds.clear();
    })();
    const trackedDisposal = (prevDisposal ? prevDisposal.then(() => this.disposePromise, () => this.disposePromise) : this.disposePromise).then(() => {}, () => {});
    activeDisposalsByLocation.set(disposalKey, trackedDisposal);
    void trackedDisposal.finally(() => {
      if (activeDisposalsByLocation.get(disposalKey) === trackedDisposal) activeDisposalsByLocation.delete(disposalKey);
    });
    return this.disposePromise;
  }

  private interruptedTurnsStorageKey = () => this.interruptedTurnsKey;

  private waitAbortable(ms: number, runPromise?: () => Promise<unknown>): Promise<boolean> {
    if (this.disposed || this.disposeAbort.signal.aborted) return Promise.resolve(false);
    if (!runPromise) return awaitAbortableRace(undefined, this.disposeAbort.signal, ms).then((r) => r.status === "timeout");
    let promise: Promise<unknown>;
    try { promise = Promise.resolve(runPromise()); } catch { return Promise.resolve(true); }
    return awaitAbortableRace(promise, this.disposeAbort.signal, ms).then((r) => r.status === "fulfilled" || r.status === "rejected");
  }

  scheduleResumeInterruptedTurns(options?: { readonly settleTimeoutMs?: number; readonly retryDelaysMs?: readonly number[]; readonly jitterMaxMs?: number }): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const next = this.resumeChain.then(() => (this.disposed ? undefined : this.resumeInterruptedTurns(options))).catch(() => {});
    this.resumeChain = next;
    return next;
  }

  async resumeInterruptedTurns(options?: { readonly settleTimeoutMs?: number; readonly retryDelaysMs?: readonly number[]; readonly jitterMaxMs?: number }): Promise<void> {
    if (this.disposed) return;
    const shared = { settleTimeoutMs: options?.settleTimeoutMs ?? 10_000, retryDelaysMs: options?.retryDelaysMs ?? DEFAULT_RESUME_RETRY_DELAYS_MS, jitterMaxMs: options?.jitterMaxMs ?? 500 };
    await this.resumeInterruptedTurnsFrom(this.interruptedTurnsStorageKey(), shared);
    if (!this.disposed) await this.resumeInterruptedTurnsFrom(INTERRUPTED_TURNS_STORAGE_KEY, { ...shared, claimLocationKey: this.locationKey });
  }

  private async resumeInterruptedTurnsFrom(storageKey: string, opts: { readonly settleTimeoutMs: number; readonly retryDelaysMs: readonly number[]; readonly jitterMaxMs: number; readonly claimLocationKey?: string }): Promise<void> {
    const raw = await this.storeGet(storageKey);
    const parsed = parseInterruptedTurnsRecord(raw, Date.now());
    this.cacheStoredInterruptedTurnIds(storageKey, parsed.sessions);
    const { reason, ttlMs, updatedAt, ttlAnchor } = parsed;
    if (!parsed.valid || parsed.savedAt === undefined || ttlAnchor === undefined) {
      if (raw || opts.claimLocationKey === undefined) await this.storeDel(storageKey);
      return;
    }
    const savedAt = parsed.savedAt, remaining = new Set(parsed.sessions), attempts = 1 + opts.retryDelaysMs.length;
    const persist = () => {
      this.storedInterruptedTurnIdsByKey.set(storageKey, new Set(remaining));
      return remaining.size === 0 ? this.storeDel(storageKey) : this.storeSet(storageKey, { savedAt, ...(updatedAt !== undefined ? { updatedAt } : {}), ...(reason ? { reason } : {}), sessions: [...remaining] });
    };
    if (remaining.size === 0) { await this.storeDel(storageKey); return; }
    const ttlExpired = () => Date.now() - ttlAnchor > ttlMs, ids = [...remaining], dropIds = new Set<string>(), readySet = new Set<string>();
    const precheckOne = async (sessionID: string): Promise<void> => {
      let session: any, prov: string | undefined, lookupDone = false, notFound = false, lastLookupError = "";
      for (let a = 0; a < attempts && !this.disposed && !ttlExpired(); a++) {
        try {
          session = await this.ctx.session.get({ sessionID }, { signal: this.disposeAbort.signal });
          if (session === undefined || session === null) { notFound = true; lookupDone = true; break; }
          if (opts.claimLocationKey !== undefined) {
            const dir = session?.location?.directory ?? (session as any)?.directory;
            if (typeof dir !== "string" || !dir.trim() || handoverLocationKey(dir) !== opts.claimLocationKey) return;
          }
          prov = (this.resolveSessionProviderID ? await this.resolveSessionProviderID(sessionID) : undefined) ?? session?.model?.providerID;
          lookupDone = true; break;
        } catch (err) {
          if (isSessionNotFoundError(err)) { notFound = true; lookupDone = true; break; }
          lastLookupError = scrubSecrets(err instanceof Error ? err.message : String(err));
          if (a < attempts - 1 && opts.retryDelaysMs[a] > 0 && !(await this.waitAbortable(opts.retryDelaysMs[a]))) return;
        }
      }
      if (this.disposed || ttlExpired()) return;
      if (!lookupDone) { dropIds.add(sessionID); this.addStartupWarning("reload resume", `Failed to inspect interrupted session ${sessionID}: ${lastLookupError || "unknown error"}`); return; }
      const isBrokerChild = this.isBrokerChildSession(sessionID, session?.metadata);
      const live = this.sessions.get(sessionID);
      if (notFound || !session || session.time?.archived || prov !== ACP_PROVIDER_ID || isBrokerChild || live?.activeTurn || (live && live.lastActivityAt > savedAt)) { dropIds.add(sessionID); return; }
      await this.waitAbortable(opts.settleTimeoutMs, () => this.ctx.session.wait({ sessionID }, { signal: this.disposeAbort.signal }));
      if (this.disposed || ttlExpired()) return;
      const liveAfter = this.sessions.get(sessionID);
      if (liveAfter?.activeTurn || (liveAfter && liveAfter.lastActivityAt > savedAt)) { dropIds.add(sessionID); return; }
      try { const ctxMsgs = await this.ctx.session.context({ sessionID }, { signal: this.disposeAbort.signal }).catch(() => undefined); if (Array.isArray(ctxMsgs) && ctxMsgs.some((m) => isPostSaveTurnActivity(m, savedAt))) { dropIds.add(sessionID); return; } }
      catch {}
      if (this.bridgeOptions.subagentBroker) {
        await this.bridgeOptions.subagentBroker.reconcileActiveRuns?.(sessionID).catch(() => {});
        if (this.disposed || ttlExpired()) return;
        if ((this.bridgeOptions.subagentBroker.listActiveRuns?.(sessionID)?.length ?? 0) > 0) {
          const liveSess = this.getOrCreateSession(sessionID), notice = reason === "shutdown" ? "The server restarted while you were working. Continue from where you left off without repeating completed work." : "[OpenCode plugin reloaded; continue from where you left off.]";
          this.clearDeferredRestartWaiting(liveSess); liveSess.deferredRestartWaiting = true; liveSess.deferredRestartNoticeText = notice; dropIds.add(sessionID); return;
        }
      }
      readySet.add(sessionID);
    };
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(RESUME_PRECHECK_CONCURRENCY, ids.length) }, async () => { while (!this.disposed && !ttlExpired() && cursor < ids.length) await precheckOne(ids[cursor++]!); }));
    for (const id of dropIds) remaining.delete(id);
    if (dropIds.size > 0) await persist();

    for (const [i, sessionID] of ids.filter((id) => readySet.has(id)).entries()) {
      if (this.disposed || ttlExpired()) {
        await persist();
        return;
      }
      if (i > 0 && opts.jitterMaxMs > 0) {
        const j = Math.floor(Math.random() * opts.jitterMaxMs);
        if (j > 0 && !(await this.waitAbortable(j))) return;
      }
      let lastError = "", resumed = false;
      for (let a = 0; a < attempts && !this.disposed && !ttlExpired(); a++) {
        try {
          const payload = reason === "shutdown"
            ? { text: "The server restarted while you were working. Continue from where you left off without repeating completed work.", description: "Continuing after restart" }
            : { text: "[OpenCode plugin reloaded; continue from where you left off.]", description: "opencode-agy-client reload resume" };
          await this.ctx.session.synthetic({ sessionID, ...payload, delivery: "queue", resume: true }, { signal: this.disposeAbort.signal });
          resumed = true; break;
        } catch (err) {
          lastError = scrubSecrets(err instanceof Error ? err.message : String(err));
          if (a < attempts - 1 && opts.retryDelaysMs[a] > 0 && !(await this.waitAbortable(opts.retryDelaysMs[a]))) break;
        }
      }
      if (this.disposed || (ttlExpired() && !resumed)) return;
      remaining.delete(sessionID);
      await persist();
      if (!resumed) this.addStartupWarning("reload resume", `Failed to resume interrupted session ${sessionID}: ${lastError || "unknown error"}`);
    }
    await persist();
  }

  private emitPart(turn: ActiveTurn, part: any) { try { turn.controller?.enqueue(part); } catch {} }
  private flushStreamDelta(turn: ActiveTurn): void {
    const pending = turn.streamPending;
    if (!pending) return;
    turn.streamPending = undefined;
    if (pending.kind === "reasoning") { if (turn.openReasoningId) this.emitPart(turn, { type: "reasoning-delta", id: turn.openReasoningId, delta: pending.text }); }
    else if (turn.openTextId) {
      if (pending.text.trim() !== "") turn.hasVisibleOutput = true;
      this.emitPart(turn, { type: "text-delta", id: turn.openTextId, delta: pending.text });
    }
  }
  private bufferStreamDelta(turn: ActiveTurn, kind: "reasoning" | "text", text: string): void {
    const pending = turn.streamPending;
    if (pending?.kind === kind) pending.text += text;
    else {
      this.flushStreamDelta(turn);
      turn.streamPending = { kind, text };
    }
    if (!turn.streamFlushQueued) {
      turn.streamFlushQueued = true;
      queueMicrotask(() => { turn.streamFlushQueued = false; this.flushStreamDelta(turn); });
    }
  }
  private emitTextBlock(turn: ActiveTurn, text: string, meta: { readonly providerMetadata: Record<string, any> } = { providerMetadata: ACP_META }): void {
    if (text.trim() !== "") turn.hasVisibleOutput = true;
    const id = `t_${++turn.partSeq}`;
    this.emitPart(turn, { type: "text-start", id, ...meta });
    this.emitPart(turn, { type: "text-delta", id, delta: text });
    this.emitPart(turn, { type: "text-end", id, ...meta });
  }
  private emitToolCall(turn: ActiveTurn, id: string, toolName: string, input: string, title?: string): void {
    turn.hasVisibleOutput = true; turn.emittedToolCall = true;
    this.emitPart(turn, { type: "tool-input-start", id, toolName, providerExecuted: true, dynamic: true, ...(title ? { title } : {}) });
    this.emitPart(turn, { type: "tool-input-delta", id, delta: input });
    this.emitPart(turn, { type: "tool-input-end", id });
    this.emitPart(turn, { type: "tool-call", toolCallId: id, toolName, input, providerExecuted: true, dynamic: true, providerMetadata: ACP_META });
  }
  private emitToolResult(turn: ActiveTurn, toolCallId: string, toolName: string, result: unknown, isError: boolean): void {
    const wireResult = !isError && typeof result === "string" ? { type: "text", value: result } : result;
    this.emitPart(turn, { type: "tool-result", toolCallId, toolName, result: wireResult, isError, dynamic: true, providerMetadata: ACP_META });
  }
  private handleCodeModeToolEvent(ev: CodeModeLiveToolEvent): void {
    const s = this.sessions.get(ev.sessionID);
    const turn = s?.activeTurn;
    if (!turn || !turn.controller || turn.cancelled || turn.abortedOnApiError) return;
    const executions = (turn.codeModeExecutions ??= new Map());
    if (ev.event === "detach") {
      const state = executions.get(ev.executionId);
      if (!state) return;
      executions.delete(ev.executionId);
      for (const [syntheticId, openToolName] of state.open) {
        this.emitToolResult(turn, syntheticId, openToolName, scrubAndTruncateToolOutput(ev.error || "Continued in background"), Boolean(ev.error));
      }
      return;
    }
    if (typeof ev.callId !== "number" || !ev.tool) return;
    const syntheticId = `cm_${ev.executionId}_${ev.callId}`;
    const toolName = mapCodeModeInnerToolName(ev.tool);
    if (ev.event === "start") {
      let state = executions.get(ev.executionId);
      if (!state) { state = { count: 0, open: new Map() }; executions.set(ev.executionId, state); }
      if (state.open.has(syntheticId) || state.count >= MAX_STREAMED_CODE_MODE_INNER_CALLS) return;
      state.count += 1;
      state.open.set(syntheticId, toolName);
      this.closeOpenBlocks(turn);
      const rawInput = ev.input ?? {};
      const normalizedInput = toolName === "codemode_search" && typeof rawInput.server === "string" && rawInput.server.trim() && !(typeof rawInput.namespace === "string" && rawInput.namespace.trim())
        ? { ...rawInput, namespace: rawInput.server.trim() }
        : rawInput;
      const inputJson = serializeCappedToolInput(normalizedInput, { scrub: true, maxChars: 2_048 });
      this.emitToolCall(turn, syntheticId, toolName, inputJson);
      return;
    }
    const state = executions.get(ev.executionId);
    if (!state || !state.open.has(syntheticId)) return;
    const openToolName = state.open.get(syntheticId)!;
    state.open.delete(syntheticId);
    const isErr = ev.status === "error";
    const text = isErr ? (ev.error || "Tool call failed") : ev.durationMs !== undefined ? `Completed in ${ev.durationMs}ms` : "Completed";
    this.emitToolResult(turn, syntheticId, openToolName, scrubAndTruncateToolOutput(text), isErr);
  }
  private emitReasoningNote(turn: ActiveTurn, text: string): void {
    if (!turn.controller) return;
    this.closeOpenBlocks(turn);
    const id = `r_${++turn.partSeq}`;
    this.emitPart(turn, { type: "reasoning-start", id, providerMetadata: ACP_META });
    this.emitPart(turn, { type: "reasoning-delta", id, delta: text });
    this.emitPart(turn, { type: "reasoning-end", id, providerMetadata: ACP_META });
  }

  private clearToolHeartbeatTimer(t: ActiveTurn) { clearInterval(t.heartbeatTimer); t.heartbeatTimer = undefined; }
  private ensureToolHeartbeatTimer(s: BridgeSession, t: ActiveTurn) { if (!t.heartbeatTimer && !this.disposed) (t.heartbeatTimer = setInterval(() => this.checkToolHeartbeats(s, t), TOOL_HEARTBEAT_CHECK_MS)).unref?.(); }
  private checkToolHeartbeats(s: BridgeSession, t: ActiveTurn): void {
    if (this.disposed || s.activeTurn !== t || t.abortedOnApiError || !t.controller || t.activeNativeTools.size === 0) { this.clearToolHeartbeatTimer(t); return; }
    const now = Date.now(), due = [...t.activeNativeTools.values()].filter((st) => st.displayName !== QUESTION_TOOL_DISPLAY_NAME && now - st.startedAt >= TOOL_HEARTBEAT_FIRST_MS && (st.lastHeartbeatAt === undefined || now - st.lastHeartbeatAt >= TOOL_HEARTBEAT_INTERVAL_MS));
    if (due.length === 0) return;
    for (const st of due) st.lastHeartbeatAt = now;
    this.emitReasoningNote(t, `Tool still running: ${due.map((st) => `${st.displayName} (${Math.round((now - st.startedAt) / 1000)}s elapsed, no update from Antigravity)`).join("; ")}.`);
  }

  private formatWaitDuration = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`);
  private recordPermissionWait(s: BridgeSession, tool: string, durationMs: number, outcome: PermissionWaitLogEntry["outcome"]): void {
    const waits = (s.permissionWaits ??= []);
    waits.push({ tool, durationMs: Math.round(durationMs), outcome });
    while (waits.length > PERMISSION_WAIT_LOG_MAX) waits.shift();
    if (durationMs >= 1_000) void this.storeSet(`${KEY_PREFIX.permWait}${s.sessionID}`, waits);
    if (durationMs >= 30_000 && s.activeTurn && !s.activeTurn.abortedOnApiError) this.emitReasoningNote(s.activeTurn, `Permission wait for ${tool}: ${this.formatWaitDuration(durationMs)} (${outcome}).`);
  }
  private async hydratePermissionWaits(s: BridgeSession): Promise<void> {
    if (s.permissionWaits !== undefined) return;
    const raw = await this.storeGet(`${KEY_PREFIX.permWait}${s.sessionID}`);
    if (!Array.isArray(raw)) return;
    const valid = raw.flatMap((item: any) =>
      item && typeof item === "object" && typeof item.tool === "string" && item.tool && typeof item.durationMs === "number" && Number.isFinite(item.durationMs) && item.durationMs >= 0 && (item.outcome === "allowed" || item.outcome === "denied" || item.outcome === "cancelled")
        ? [{ tool: item.tool.slice(0, 120), durationMs: Math.round(item.durationMs), outcome: item.outcome as PermissionWaitLogEntry["outcome"] }]
        : [],
    );
    if (valid.length > 0) s.permissionWaits = valid.slice(-PERMISSION_WAIT_LOG_MAX);
  }

  private detachController(t: ActiveTurn) { const c = t.controller; t.controller = undefined; t.controllerCleanup?.(); t.controllerCleanup = undefined; return c; }
  private closeOpenBlocks(t: ActiveTurn, only?: "reasoning" | "text"): void {
    const pending = t.streamPending;
    if (pending && (only === undefined || pending.kind === only)) this.flushStreamDelta(t);
    if (only !== "text" && t.openReasoningId) { this.emitPart(t, { type: "reasoning-end", id: t.openReasoningId, providerMetadata: ACP_META }); t.openReasoningId = undefined; }
    if (only !== "reasoning") {
      t.hasVisibleTextInOpenBlock = false;
      if (t.openTextId) { this.emitPart(t, { type: "text-end", id: t.openTextId, providerMetadata: ACP_META }); t.openTextId = undefined; }
    }
  }
  private closePendingToolsOnAbort(t: ActiveTurn, makeResult: () => unknown): void {
    this.clearToolHeartbeatTimer(t); this.closeOpenBlocks(t);
    if (t.codeModeExecutions) {
      for (const state of t.codeModeExecutions.values()) {
        for (const [syntheticId, toolName] of state.open) {
          this.emitToolResult(t, syntheticId, toolName, makeResult(), true);
        }
      }
      t.codeModeExecutions.clear();
    }
    for (const [toolCallId, st] of t.activeNativeTools) this.emitToolResult(t, toolCallId, st.displayName, makeResult(), true);
    t.activeNativeTools.clear();
  }

  private flushContextBaseline(s: BridgeSession, t: ActiveTurn): void {
    const pending = t.pendingContextBaseline;
    if (pending === undefined) return;
    t.pendingContextBaseline = undefined;
    if (pending === null) void this.storeDel(`${KEY_PREFIX.contextBaseline}${s.sessionID}`);
    else void this.storeSet(`${KEY_PREFIX.contextBaseline}${s.sessionID}`, pending);
  }

  private finishControllerWithError(s: BridgeSession, t: ActiveTurn, error: Error, opts?: { readonly rawFinish?: string; readonly local?: boolean; readonly contextUsed?: number }): void {
    this.flushContextBaseline(s, t);
    const apiError = toUpstreamApiCallError(error);
    if (apiError.statusCode === 401) this.reportAuthConnectionStatus(apiError.message);
    this.closePendingToolsOnAbort(t, () => ({ status: "error", message: apiError.message }));
    const ctrl = this.detachController(t);
    if (!ctrl) return;
    try {
      ctrl.enqueue({ type: "error", error: apiError });
      ctrl.enqueue({ type: "finish", finishReason: finishReasonFor("error", opts?.rawFinish ?? "error", t.emittedToolCall === true), usage: buildUsage(t.promptResult?.usage, t.contextUsed ?? opts?.contextUsed), ...(opts?.local ? LOCAL_META : { providerMetadata: ACP_META }) });
      ctrl.close();
    } catch {}
  }

  private emitFinishTurn(s: BridgeSession, t: ActiveTurn, rawFinish: string, unified: UnifiedFinishReason, local: boolean, text?: string): void {
    this.flushContextBaseline(s, t);
    this.closePendingToolsOnAbort(t, () => t.cancelled ? { status: "cancelled", message: "Tool call cancelled before completion." } : { status: "unknown", message: "ACP did not report a final status for this tool call." });
    const meta = local ? LOCAL_META : { providerMetadata: ACP_META };
    if (text !== undefined) this.emitTextBlock(t, text, meta);
    const rawUsage = buildUsage(t.promptResult?.usage, t.contextUsed ?? s.lastContextUsed);
    const hasUsage = rawUsage.inputTokens.total !== undefined || rawUsage.inputTokens.noCache !== undefined || rawUsage.inputTokens.cacheRead !== undefined || rawUsage.inputTokens.cacheWrite !== undefined || rawUsage.outputTokens.total !== undefined || rawUsage.outputTokens.text !== undefined || rawUsage.outputTokens.reasoning !== undefined;
    const usage = !hasUsage && unified !== "error" ? { inputTokens: { total: 0, noCache: 0, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 0, text: 0, reasoning: undefined } } : rawUsage;
    this.emitPart(t, { type: "finish", finishReason: finishReasonFor(unified, rawFinish, t.emittedToolCall === true), usage, ...meta });
    try { this.detachController(t)?.close(); } catch {}
    if (s.activeTurn === t) {
      s.activeTurn = undefined;
      this.retryDrainedBatchFlush(s);
    }
  }

  private retryDrainedBatchFlush(s: BridgeSession): void {
    if (!this.disposed && !s.deleted && s.bufferedBackgroundResults?.length && !s.pendingBatchFlush && !s.batchFlushTimer && !this.bridgeOptions.subagentBroker?.hasActiveRuns(s.sessionID)) {
      this.notifySubagentRunsDrained(s.sessionID);
    }
  }

  private waitForPromptSettle(promptPromise: Promise<unknown>, timeoutMs = this.cancelSettleTimeoutMs): Promise<boolean> {
    return awaitAbortableRace(promptPromise, this.disposeAbort.signal, timeoutMs).then((r) => r.status === "fulfilled" || r.status === "rejected");
  }

  private handleUpstreamApiError(s: BridgeSession, t: ActiveTurn, errorText: string, proc: AcpProcess | undefined, acpSid: string | undefined, fallbackModelID: string, fromStreamNotice: boolean): void {
    t.abortedOnApiError = true;
    const errorIdentity = s.authIdentity ?? this.lastAuthIdentity;
    const staleIdentity = Boolean(this.lastAuthIdentity && errorIdentity && errorIdentity !== this.lastAuthIdentity);
    const safeErrorText = scrubSecrets(errorText, this.activeAuthSecrets());
    if (isGlobalBreakerError(safeErrorText)) {
      const tosDisabled = isTosDisabledError(safeErrorText);
      let entry: CooldownEntry | undefined;
      if (!staleIdentity) {
        if (tosDisabled) this.latchTosDisabled(s.authIdentity ?? this.lastAuthIdentity, safeErrorText);
        entry = this.tripCircuitBreaker(safeErrorText, "global"); s.lastError = entry.reason;
        if (tosDisabled) void this.publishConnectionStatus({ message: s.lastError, url: ANTIGRAVITY_TERMS_URL });
      }
      void this.storeDel(`${KEY_PREFIX.session}${s.sessionID}`);
      if (proc && !proc.isClosed && acpSid) proc.notifyCancel(acpSid);
      void this.clearSessionProc(s, proc, { graceMs: 0 }); s.lastModelId = undefined;
      const prefix = tosDisabled ? 'Google disabled Antigravity on this account for a Terms of Service violation. Appeal to Google, or switch accounts or API keys with /connect:' : "Antigravity stopped after an upstream error:";
      const cdSec = entry ? Math.max(1, Math.ceil((entry.until - Date.now()) / 1000)) : undefined;
      this.finishControllerWithError(s, t, createAcpApiCallError({ message: `${prefix}\n${safeErrorText.trim()}`, statusCode: 403, errorCode: "permission_denied", ...(tosDisabled || cdSec === undefined ? {} : { retryAfterSeconds: cdSec }) }), { rawFinish: "api_error_halted", local: true, contextUsed: s.lastContextUsed });
      if (s.activeTurn === t) { s.activeTurn = undefined; this.retryDrainedBatchFlush(s); }
      return;
    }
    const bucket = quotaBucketForModel(t.modelID || s.lastModelId || fallbackModelID), cls = classifyQuotaError(safeErrorText);
    const entry = staleIdentity ? undefined : this.tripCircuitBreaker(safeErrorText, bucket, cls);
    if (entry) s.lastError = entry.reason;
    if (proc && !proc.isClosed && acpSid) proc.notifyCancel(acpSid);
    const cdSec = entry ? Math.max(1, Math.ceil((entry.until - Date.now()) / 1000)) : Math.max(1, Math.ceil(COOLDOWN_MIN_MS / 1000));
    this.finishControllerWithError(s, t, createAcpApiCallError({ message: `${formatQuotaHaltedPrefix({ bucket, fromStreamNotice, classification: cls, cooldownSec: cdSec })}\n${safeErrorText.trim()}`, statusCode: 429, retryAfterSeconds: cdSec, errorCode: cls.kind === "burst" ? "rate_limit_exceeded" : "insufficient_quota" }), { rawFinish: "quota_cooldown", local: true, contextUsed: s.lastContextUsed });
    if (s.activeTurn === t) { s.activeTurn = undefined; this.retryDrainedBatchFlush(s); }
    const promptPromise = t.promptPromise;
    if (fromStreamNotice && proc && !proc.isClosed && promptPromise) {
      const prevLock = s.cancelWaitLock;
      const waitPromise = (async () => {
        try {
          if (prevLock) await prevLock.catch(() => {});
          const settled = await this.waitForPromptSettle(promptPromise);
          if (!settled && !this.disposed && s.proc === proc && !proc.isClosed) {
            await this.clearSessionProc(s, proc);
          }
        } finally {
          if (s.cancelWaitLock === waitPromise) s.cancelWaitLock = undefined;
        }
      })();
      s.cancelWaitLock = waitPromise;
    }
  }

  private emitStepsUpdate(s: BridgeSession, turn: ActiveTurn, steps: readonly NormalizedStep[], explicitCallId?: string): boolean {
    if (steps.length === 0) { s.lastSteps = s.lastStepsSignature = undefined; return false; }
    const sig = stepsSignature(steps);
    if (sig === s.lastStepsSignature) return false;
    s.lastSteps = steps; s.lastStepsSignature = sig;
    const useTodo = this.bridgeOptions.isTodoToolEnabled?.() === true, toolName = useTodo ? "todowrite" : "steps", callId = explicitCallId || `${toolName}_${++turn.partSeq}`;
    const title = formatStepsTitle(steps), todos = useTodo ? toOpenCodeTodos(steps) : undefined;
    const jsonInput = serializeCappedToolInput(todos === undefined ? { description: title, steps } : { todos }, { scrub: true, maxChars: DEFAULT_TOOL_INPUT_MAX_CHARS });
    turn.hasStreamedContent = true; this.closeOpenBlocks(turn); turn.trimNextTextLeadingNewlines = true;
    this.emitToolCall(turn, callId, toolName, jsonInput, title);
    this.emitToolResult(turn, callId, toolName, todos === undefined ? formatStepsChecklist(steps) : { todos }, false);
    return true;
  }

  private handleAcpUpdate(s: BridgeSession, update: AcpSessionUpdate): void {
    s.lastActivityAt = Date.now();
    const kind = update.sessionUpdate;
    if (kind === "session_info_update" && typeof update.title === "string") {
      const title = update.title.trim();
      if (title && !isDefaultSessionTitle(title) && !s.userRenamedTitle && !s.lastAcpTitle) { s.lastAcpTitle = title; this.saveTitleState(s.sessionID, { acpTitle: title }); this.pushAcpTitle(s, title); }
      return;
    }
    if (kind === "available_commands_update" && Array.isArray((update as any).availableCommands)) {
      s.availableCommands = new Set((update as any).availableCommands.map((c: any) => String(c?.name ?? "").trim()).filter(Boolean));
      this.lastKnownCommandCount = s.availableCommands.size;
      return;
    }
    if (kind === "compaction_update") {
      if (update.status === "completed") {
        s.lastPositiveContextUsed = undefined;
        s.lastPositiveContextModelId = undefined;
        s.pendingSilentCompactionInstructionReplay = true;
        void this.rollbackPostCompactionState(s).catch(() => {});
      }
      return;
    }
    if (kind === "usage_update") {
      if (typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0) { s.lastContextUsed = update.used; if (s.activeTurn) s.activeTurn.contextUsed = update.used; }
      if (typeof update.size === "number" && Number.isFinite(update.size) && update.size > 0) { s.lastContextSize = update.size; this.recordModelContextLimit(s.activeTurn?.modelID ?? s.pendingModelId ?? s.lastModelId, update.size); }
      if (typeof update.used === "number" && Number.isFinite(update.used) && update.used > 0 && !s.compactCapture) {
        const turn = s.activeTurn, usageModelId = turn?.modelID ?? s.pendingModelId ?? s.lastModelId;
        const prevUsed = s.lastPositiveContextUsed, prevModelId = s.lastPositiveContextModelId;
        let triggeredSilentCompaction = false;
        if (prevUsed !== undefined && prevModelId === usageModelId && prevUsed >= SILENT_COMPACTION_MIN_PREV_TOKENS && prevUsed - update.used >= SILENT_COMPACTION_MIN_DROP_TOKENS && update.used <= prevUsed * SILENT_COMPACTION_MAX_RATIO) {
          triggeredSilentCompaction = true; s.pendingSilentCompactionInstructionReplay = true;
          void this.rollbackPostCompactionState(s, { preserveContextBaseline: Boolean(usageModelId) }).catch(() => {});
        }
        s.lastPositiveContextUsed = update.used; s.lastPositiveContextModelId = usageModelId;
        if (usageModelId && (prevUsed !== update.used || prevModelId !== usageModelId)) {
          const baseline = { used: update.used, modelId: usageModelId };
          if (turn) turn.pendingContextBaseline = baseline; else void this.storeSet(`${KEY_PREFIX.contextBaseline}${s.sessionID}`, baseline);
        } else if (triggeredSilentCompaction && !usageModelId) {
          if (turn) turn.pendingContextBaseline = null; else void this.storeDel(`${KEY_PREFIX.contextBaseline}${s.sessionID}`);
        }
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
    if (turn.cancelled && kind !== "tool_call" && kind !== "tool_call_update") return;
    if (kind === "plan") { const steps = extractStepsFromPayload(update); if (steps !== undefined) this.emitStepsUpdate(s, turn, steps); return; }

    if (kind === "agent_thought_chunk" || kind === "agent_message_chunk") {
      const text = (update.content as any)?.text;
      if (typeof text !== "string" || !text) return;
      if (kind === "agent_message_chunk" && isAcpStreamApiErrorNotice(text, { hasStreamedContent: turn.hasStreamedContent, hasVisibleTextInOpenBlock: Boolean(turn.hasVisibleTextInOpenBlock) })) {
        return this.handleUpstreamApiError(s, turn, text, s.proc, s.acpSessionId, "", true);
      }
      const addHint = kind === "agent_message_chunk" && !turn.hasStreamedContent && ACP_STREAM_UNKNOWN_MODEL_KEY_PATTERN.test(text);
      if (kind === "agent_message_chunk" && text.trim()) turn.hasTextAfterLastPermissionDenial = true;
      turn.hasStreamedContent = true;
      if (kind === "agent_thought_chunk") {
        this.closeOpenBlocks(turn, "text");
        if (!turn.openReasoningId) this.emitPart(turn, { type: "reasoning-start", id: (turn.openReasoningId = `r_${++turn.partSeq}`), providerMetadata: ACP_META });
        this.bufferStreamDelta(turn, "reasoning", text);
      } else {
        this.closeOpenBlocks(turn, "reasoning");
        let delta = text;
        if (!turn.openTextId && turn.trimNextTextLeadingNewlines) { delta = text.replace(/^(?:\r?\n)+/, ""); if (!delta) return; turn.trimNextTextLeadingNewlines = false; }
        if (!turn.openTextId) this.emitPart(turn, { type: "text-start", id: (turn.openTextId = `t_${++turn.partSeq}`), providerMetadata: ACP_META });
        if (delta.trim() !== "") {
          turn.hasVisibleOutput = true;
          turn.hasVisibleTextInOpenBlock = true;
        }
        if (addHint) {
          this.flushStreamDelta(turn);
          this.emitPart(turn, { type: "text-delta", id: turn.openTextId, delta: `${delta.trimEnd()}\n\n${ACP_UNKNOWN_MODEL_KEY_HINT}\n` });
        } else this.bufferStreamDelta(turn, "text", delta);
      }
      return;
    }

    if (kind !== "tool_call" && kind !== "tool_call_update") return;
    this.flushStreamDelta(turn);
    const callId = String(update.toolCallId ?? "");
    if (!callId) return;
    const status = String(update.status ?? ""), terminal = status === "completed" || status === "failed" || status === "error" || status === "cancelled";
    if (String(update.name ?? "").trim().toLowerCase() === "update_steps" || turn.emittedStepCallIds.has(callId) || turn.pendingStepCallIds.has(callId)) {
      if (turn.cancelled) return;
      if (turn.emittedStepCallIds.has(callId)) return;
      const steps = extractStepsFromPayload(update.rawInput ?? update.args);
      if (steps !== undefined) { turn.pendingStepCallIds.delete(callId); turn.emittedStepCallIds.add(callId); this.emitStepsUpdate(s, turn, steps, callId); }
      else if (kind === "tool_call" && !terminal) turn.pendingStepCallIds.add(callId);
      else if (terminal) turn.pendingStepCallIds.delete(callId);
      return;
    }

    let toolState = turn.activeNativeTools.get(callId);
    if (turn.cancelled && !toolState) return;
    if (!toolState) {
      if (kind !== "tool_call") return;
      const rawName = String(update.name ?? "");
      if (SUPPRESSED_ACP_UI_TOOLS.has(rawName.trim().toLowerCase())) return;
      turn.hasStreamedContent = true; this.closeOpenBlocks(turn); turn.trimNextTextLeadingNewlines = true;
      const { effectiveName, effectiveInput, unwrapped } = unwrapLazyMcpToolCall(rawName, update.rawInput ?? update.args);
      const isCodeMode = isCodeModeToolName(effectiveName), displayName = normalizeToolDisplayName(effectiveName, typeof update.kind === "string" ? update.kind : undefined);
      const effectiveUpdate = unwrapped ? { ...update, name: effectiveName, rawInput: effectiveInput, args: undefined, ...(typeof update.title === "string" && GENERIC_CALL_MCP_TITLE_RE.test(update.title.trim()) ? { title: undefined } : {}) } : update;
      const rawTitleInput = effectiveUpdate.rawInput ?? effectiveUpdate.args;
      const titleCode = isCodeMode && rawTitleInput && typeof rawTitleInput === "object" && !Array.isArray(rawTitleInput) ? (rawTitleInput as Record<string, unknown>).code : undefined;
      const inputCode = effectiveInput && typeof effectiveInput === "object" && !Array.isArray(effectiveInput) ? (effectiveInput as Record<string, unknown>).code : undefined;
      const codeModeSummary = isCodeMode && typeof titleCode === "string" && titleCode === inputCode ? deriveCodeModeSummary(titleCode) ?? null : undefined;
      const title = deriveToolTitle(effectiveUpdate, displayName, isCodeMode, codeModeSummary), rawQuestions = displayName === QUESTION_TOOL_DISPLAY_NAME ? extractRawQuestionTexts(effectiveInput) : undefined;
      toolState = { displayName, isCodeMode, title, ...(rawQuestions ? { rawQuestions } : {}), chunks: [], chunkChars: 0, tailChunks: [], tailHeadIndex: 0, tailChars: 0, droppedChunkChars: 0, startedAt: Date.now() };
      turn.activeNativeTools.set(callId, toolState); turn.steerPivotPendingAfterGate = false; this.ensureToolHeartbeatTimer(s, turn);
      this.emitToolCall(turn, callId, displayName, serializeCappedToolInput(normalizeToolInput(effectiveInput ?? {}, displayName, codeModeSummary), { scrub: true, maxChars: DEFAULT_TOOL_INPUT_MAX_CHARS }), title);
    } else {
      if (typeof update.title === "string" && update.title.trim()) {
        const tTitle = update.title.trim();
        if (!(toolState.displayName === "plan handoff" && /^(?:run\s+)?exit_plan_mode$/i.test(tTitle)) && !GENERIC_CALL_MCP_TITLE_RE.test(tTitle)) toolState.title = scrubSecrets(tTitle).slice(0, 120);
      }
      if (!terminal && Array.isArray(update.content) && update.content.length > 0) {
        const hasDiff = (update.content as any[]).some((b) => b?.type === "diff");
        if (hasDiff || toolState.rawNonTerminalContents) {
          const buf = (toolState.rawNonTerminalContents ??= []);
          buf.push(update.content);
          toolState.rawNonTerminalBytes = (toolState.rawNonTerminalBytes ?? 0) + contentByteSize(update.content);
          while (buf.length > 0 && (buf.length > MAX_DEFERRED_DIFF_CHUNKS || (toolState.rawNonTerminalBytes ?? 0) > MAX_DEFERRED_DIFF_BYTES)) {
            const evicted = buf.shift()!;
            toolState.rawNonTerminalBytes = Math.max(0, (toolState.rawNonTerminalBytes ?? 0) - contentByteSize(evicted));
            flushRawToolContent(toolState, evicted);
          }
        } else {
          flushRawToolContent(toolState, update.content);
        }
      }
    }

    if (!terminal) return;
    turn.activeNativeTools.delete(callId);
    if (toolState.displayName === QUESTION_TOOL_DISPLAY_NAME) {
      let resolved = turn.resolvedQuestionsByCallId.get(callId);
      if (resolved) {
        turn.resolvedQuestionsByCallId.delete(callId);
        const qi = turn.resolvedQuestionQueue.findIndex((e) => e.callId === callId && e.resolved === resolved);
        if (qi !== -1) turn.resolvedQuestionQueue.splice(qi, 1);
      } else if (turn.resolvedQuestionQueue.length > 0) {
        const shifted = turn.resolvedQuestionQueue.shift();
        if (shifted) { resolved = shifted.resolved; if (shifted.callId) turn.resolvedQuestionsByCallId.delete(shifted.callId); }
      }
      if (resolved?.action === "cancel" || status === "cancelled") { this.emitToolResult(turn, callId, toolState.displayName, "The user dismissed this question", true); if (turn.activeNativeTools.size === 0) this.maybeTriggerSteerPivot(s.sessionID, { atToolBoundary: true }); return; }
      if (resolved?.action === "accept" && resolved.items.length > 0) {
        const mergedItems: ResolvedQuestionItem[] = resolved.items.map((item, idx) => ({
          question: toolState.rawQuestions && toolState.rawQuestions.length === resolved.items.length && toolState.rawQuestions[idx] ? toolState.rawQuestions[idx] : item.question,
          answers: item.answers,
        }));
        this.emitToolResult(turn, callId, toolState.displayName, formatQuestionToolOutput(mergedItems), false);
        const qaMd = formatQuestionAnswersMarkdown(mergedItems);
        if (qaMd) { this.closeOpenBlocks(turn); this.emitTextBlock(turn, qaMd); turn.trimNextTextLeadingNewlines = true; }
        if (turn.activeNativeTools.size === 0) this.maybeTriggerSteerPivot(s.sessionID, { atToolBoundary: true });
        return;
      }
    }

    const hasRawOutput = update.rawOutput !== undefined && update.rawOutput !== null;
    const hasDirect = hasRawOutput || (Array.isArray(update.content) && update.content.length > 0);
    const getStreamedOutput = (): string | undefined => {
      if (toolState.rawNonTerminalContents) {
        const pending = toolState.rawNonTerminalContents;
        toolState.rawNonTerminalContents = undefined; toolState.rawNonTerminalBytes = 0;
        for (const content of pending) flushRawToolContent(toolState, content);
      }
      if (toolState.chunks.length === 0 && toolState.tailHeadIndex >= toolState.tailChunks.length) return undefined;
      const tailText = toolState.tailHeadIndex > 0 ? toolState.tailChunks.slice(toolState.tailHeadIndex).join("") : toolState.tailChunks.join("");
      return toolState.droppedChunkChars > 0 ? joinHeadTailWithCap(toolState.chunks.join(""), tailText, toolState.droppedChunkChars) : `${toolState.chunks.join("")}${tailText}`;
    };
    const fallbackTitle = toolState.title ?? update.title;
    const extracted = hasDirect ? extractToolResult(update) : undefined;
    const directOutput = extracted ? extracted.output : undefined;
    const rawPayload = directOutput !== null && directOutput !== undefined ? directOutput : (getStreamedOutput() ?? { status, title: fallbackTitle });
    const exitCode = toolState.displayName === "shell" ? extractToolExitCode(update, rawPayload, extracted) : undefined;
    const isErr = status !== "completed" || (exitCode !== undefined && exitCode !== 0);
    let resultPayload: unknown = rawPayload ?? { status };
    if (isErr && typeof resultPayload === "string" && resultPayload.trim() === "") {
      const streamedOutput = hasDirect ? getStreamedOutput() : undefined;
      if (streamedOutput !== undefined && streamedOutput.trim() !== "") resultPayload = streamedOutput;
      else resultPayload = typeof fallbackTitle === "string" && fallbackTitle.trim() !== "" ? `Tool execution ${status}: ${fallbackTitle.trim()}` : `Tool execution ${status}`;
    }
    toolState.rawNonTerminalContents = undefined; toolState.rawNonTerminalBytes = 0;
    if (toolState.isCodeMode) resultPayload = formatCodeModeToolOutput(resultPayload, isErr);
    else if (typeof resultPayload === "string") {
      resultPayload = scrubAndTruncateToolOutput(resultPayload);
    }
    else {
      const scrubbedPayload = scrubDeepValue(resultPayload);
      const scrubbedJson = JSON.stringify(scrubbedPayload) ?? "{}";
      resultPayload = scrubbedJson.length > TOOL_OUTPUT_MAX_CHARS ? truncateToolOutput(scrubbedJson) : scrubbedPayload;
    }
    this.emitToolResult(turn, callId, toolState.displayName, resultPayload, isErr);
    if (turn.activeNativeTools.size === 0) this.maybeTriggerSteerPivot(s.sessionID, { atToolBoundary: true });
  }

  private immediateStream(rawFinish: string, text?: string): ReadableStream<any> {
    return new ReadableStream({
      start: (c) => {
        c.enqueue({ type: "stream-start", warnings: [] });
        if (text !== undefined && text.length > 0) { c.enqueue({ type: "text-start", id: "t_1", ...LOCAL_META }); c.enqueue({ type: "text-delta", id: "t_1", delta: text }); c.enqueue({ type: "text-end", id: "t_1", ...LOCAL_META }); }
        c.enqueue({ type: "finish", finishReason: finishReasonFor("stop", rawFinish, false), usage: buildUsage(), ...LOCAL_META });
        c.close();
      },
    });
  }

  private immediateErrorStream(error: Error, rawFinish = "error"): ReadableStream<any> {
    return new ReadableStream({
      start: (c) => {
        c.enqueue({ type: "stream-start", warnings: [] }); c.enqueue({ type: "error", error });
        c.enqueue({ type: "finish", finishReason: { unified: "error", raw: rawFinish }, usage: buildUsage(), ...LOCAL_META });
        c.close();
      },
    });
  }

  private async inspectExternalHistory(sessionID: string, prompt: readonly any[], sessionState?: "live" | "resumed" | "fresh"): Promise<{ hasExternalHistory: boolean; trailingExternalAssistantCount: number; contextList?: ReadonlyArray<any> }> {
    if (!hasNonAcpAssistantHistory(prompt)) return { hasExternalHistory: false, trailingExternalAssistantCount: 0 };
    const priorPromptMessages = extractPriorPromptMessages(prompt);
    if (sessionState === "live") {
      const trailingExternal = countTrailingExternalAssistants(priorPromptMessages);
      if (trailingExternal === 0) return { hasExternalHistory: false, trailingExternalAssistantCount: 0 };
    }
    let contextList: ReadonlyArray<any> | undefined;
    try {
      const list = await this.ctx.session.context({ sessionID }, { signal: this.disposeAbort.signal });
      if (list) {
        contextList = list;
        const assistants = list.filter((m: any) => m?.type === "assistant" && !isLocalStatusMessage(m)), isAgy = (m: any) => m.native?.[ACP_PROVIDER_ID]?.acp === true || m.native?.acp === true || m.model?.providerID === ACP_PROVIDER_ID;
        if (assistants.length > 0) {
          if (!assistants.some((m: any) => !isAgy(m))) return { hasExternalHistory: false, trailingExternalAssistantCount: 0, contextList };
          let count = 0;
          for (let i = assistants.length - 1; i >= 0 && !isAgy(assistants[i]); i--) count++;
          return { hasExternalHistory: true, trailingExternalAssistantCount: count, contextList };
        }
      }
    } catch {}
    return { hasExternalHistory: true, trailingExternalAssistantCount: countTrailingExternalAssistants(priorPromptMessages), contextList };
  }

  private async loadPriorMessagesFromContext(sessionID: string, preloaded?: ReadonlyArray<any>, suppressedCounts?: ReadonlyMap<string, number>): Promise<any[]> {
    let list = preloaded;
    if (!list) { try { list = await this.ctx.session.context({ sessionID }, { signal: this.disposeAbort.signal }); } catch { return []; } }
    const mapped = list.flatMap((m: any) =>
      !m || typeof m !== "object" ? [] : m.type === "user" && !isLocalStatusMessage(m) && typeof m.text === "string" && m.text.trim() ? [{ role: "user", content: m.text }]
        : m.type === "assistant" && !isLocalStatusMessage(m) && Array.isArray(m.content) && m.content.length > 0 ? [{ role: "assistant", content: m.content }] : [],
    );
    return extractPriorPromptMessages(suppressedCounts && suppressedCounts.size > 0 ? filterSettledBackgroundPrompt(mapped, undefined, suppressedCounts).prompt : mapped);
  }

  private async assembleTurnContextBlocks(
    s: BridgeSession, sessionID: string, agentForTurn: string, turnCtx: AcpTurnContext, storedCtx: AcpTurnContext,
    sessionState: "live" | "resumed" | "fresh", historyDecision: ReturnType<typeof decideHistorySync>, history: { hasExternalHistory: boolean; trailingExternalAssistantCount: number; contextList?: ReadonlyArray<any> },
    priorPrompt: readonly any[], effectivePrompt: readonly any[], flushBufferedOnly: boolean,
    precomputedIns?: Awaited<ReturnType<AgySessionBridge["computeSessionInstructions"]>>,
    reconciledSubagents?: boolean,
    deferredRestartFlushNotice?: string,
    abortSignal?: AbortSignal,
  ) {
    const flushed = s.bufferedBackgroundResults ? [...s.bufferedBackgroundResults] : [];
    const flushedSet = flushed.length > 0 ? new Set(flushed) : undefined;
    const stripFlushedBackgroundResults = (msgs: readonly any[], set: ReadonlySet<string>): any[] => {
      const stripText = (text: string) => {
        if (!text.includes("<background-result")) return { text, stripped: false };
        let stripped = false;
        SUBAGENT_BG_RESULT_RE.lastIndex = 0;
        return { text: text.replace(SUBAGENT_BG_RESULT_RE, (full) => (set.has(capSubagentBackgroundResults(full)) ? ((stripped = true), "") : full)), stripped };
      };
      const out: any[] = [];
      for (const msg of msgs) {
        if (msg?.role !== "user") { out.push(msg); continue; }
        if (typeof msg.content === "string") {
          const r = stripText(msg.content), cleaned = r.stripped ? r.text.trim() : "";
          if (!r.stripped) out.push(msg); else if (cleaned) out.push({ ...msg, content: cleaned });
          continue;
        }
        if (!Array.isArray(msg.content)) { out.push(msg); continue; }
        let changed = false;
        const nextContent = msg.content.flatMap((part: any) => {
          if (part?.type !== "text" || typeof part.text !== "string") return [part];
          const r = stripText(part.text);
          if (!r.stripped) return [part];
          changed = true;
          const cleaned = r.text.trim();
          return cleaned ? [{ ...part, text: cleaned }] : [];
        });
        if (!changed) out.push(msg); else if (nextContent.length > 0) out.push({ ...msg, content: nextContent });
      }
      return out;
    };
    let blocks: any[] = flushBufferedOnly ? [{ type: "text", text: flushed.join("\n\n") }] : buildThinPromptBlocks(effectivePrompt, { embeddedContext: s.supportsEmbeddedContext === true, image: s.supportsImage !== false, audio: s.supportsAudio === true });
    if (!flushBufferedOnly && flushed.length > 0) {
      const present = new Set<string>();
      for (const b of blocks) if (b?.type === "text" && typeof b.text === "string" && b.text.includes("<background-result")) {
        SUBAGENT_BG_RESULT_RE.lastIndex = 0;
        for (const m of b.text.matchAll(SUBAGENT_BG_RESULT_RE)) { present.add(m[0]); present.add(capSubagentBackgroundResults(m[0])); }
      }
      const remaining = flushed.filter((b) => !present.has(b));
      if (remaining.length > 0) blocks = [{ type: "text", text: remaining.join("\n\n") }, ...blocks];
    }
    if (deferredRestartFlushNotice && (flushBufferedOnly || flushed.length > 0)) blocks = [{ type: "text", text: deferredRestartFlushNotice }, ...blocks];
    const filterFlushed = (msgs: readonly any[]) => (flushedSet ? stripFlushedBackgroundResults(msgs, flushedSet) : msgs);
    const handoff = sessionState === "fresh"
      ? (buildPlainTextHandoffBlock(filterFlushed(priorPrompt), { mode: "full", maxChars: FULL_HANDOFF_MAX_CHARS }) ?? buildPlainTextHandoffBlock(filterFlushed(await this.loadPriorMessagesFromContext(sessionID, history.contextList, s.suppressedBackgroundCounts)), { mode: "full", maxChars: FULL_HANDOFF_MAX_CHARS }))
      : historyDecision.kind === "catch-up" ? buildPlainTextHandoffBlock(filterFlushed(priorPrompt.slice(historyDecision.deltaStart)), { mode: "delta" })
        : historyDecision.kind === "untracked" && history.hasExternalHistory && history.trailingExternalAssistantCount > 0 ? buildPlainTextHandoffBlock(filterFlushed(sliceDeltaMessages(priorPrompt, history.trailingExternalAssistantCount)), { mode: "delta" }) : undefined;
    if (handoff) blocks = [handoff, ...blocks];
    const isRestartResumePrompt = extractTrailingUserMessages(effectivePrompt).some((m) => msgText(m).includes("The server restarted while you were working"));
    if (sessionState === "resumed" || sessionState === "fresh" || isRestartResumePrompt) {
      if (!reconciledSubagents) await this.bridgeOptions.subagentBroker?.reconcileActiveRuns?.(sessionID).catch(() => {});
      const activeRuns = this.bridgeOptions.subagentBroker?.listActiveRuns?.(sessionID) ?? [];
      if (activeRuns.length > 0) {
        const list = activeRuns.map((r) => `- ${r.sessionID} (${r.agent}): ${r.description}`).join("\n");
        blocks = [{ type: "text", text: `[OpenCode active subagents: ${activeRuns.length} running]\nAntigravity server-restart notices apply only to Antigravity native subagents and background tasks. These OpenCode subagents are still running in OpenCode and will notify this session via <background-result kind="subagent"> when idle. Wait for their results and do not launch duplicates; use opencode-subagent cancel only if you need to stop one:\n${list}\n[End OpenCode active subagents]` }, ...blocks];
      }
    }

    const shouldReplaySilentCompaction = Boolean(s.pendingSilentCompactionInstructionReplay);
    const freshStateReset = sessionState === "fresh";
    const resetFreshInstructionHashes = freshStateReset && !s.systemPromptAppendedHash;
    const baseInjectedAgentInstructions = freshStateReset ? s.systemPromptAppendedAgent : s.injectedAgentInstructions;
    const baseInjectedAgentInstructionsHash = freshStateReset
      ? (s.systemPromptAppendedAgent ? s.systemPromptAppendedAgentHash : undefined)
      : s.injectedAgentInstructionsHash;
    const baseLastOpenCodeDate = freshStateReset ? undefined : s.lastOpenCodeDate;
    const baseInjectedOpenCodeInstructionsHash = resetFreshInstructionHashes ? undefined : s.injectedOpenCodeInstructionsHash;
    const baseInjectedBaseInstructionsHash = resetFreshInstructionHashes ? undefined : s.injectedBaseInstructionsHash;
    const baseInjectedBridgeInstructionsHash = resetFreshInstructionHashes ? undefined : s.injectedBridgeInstructionsHash;
    const baseInjectedBaseChunkHashes = resetFreshInstructionHashes ? undefined : s.injectedBaseChunkHashes;
    const baseIns = (turnCtx.instructions ?? storedCtx.instructions)?.trim() || undefined;
    const needAgentCheck = baseInjectedAgentInstructions !== agentForTurn || turnCtx.agentSystem !== undefined || baseInjectedAgentInstructionsHash !== undefined;
    let agentStateUpdate: { readonly kind: "persist"; readonly hash: string | undefined } | { readonly kind: "hash"; readonly hash: string } | undefined;
    if (needAgentCheck) {
      const customSys = turnCtx.agentSystem ?? (await this.loadAgentSystem(s.cwd, agentForTurn).catch(() => undefined));
      const contained = Boolean(customSys && isPromptTextAlreadyContained(customSys, baseIns));
      const nextAgentHash = customSys && !contained ? hashAgentSystemText(customSys) : undefined;
      const sameAgent = baseInjectedAgentInstructions === agentForTurn;
      const promptAdded = Boolean(sameAgent && nextAgentHash && !baseInjectedAgentInstructionsHash);
      const promptUpdated = Boolean(sameAgent && nextAgentHash && baseInjectedAgentInstructionsHash && baseInjectedAgentInstructionsHash !== nextAgentHash);
      const promptRemoved = Boolean(sameAgent && !nextAgentHash && baseInjectedAgentInstructionsHash && !contained);
      if (!sameAgent || promptAdded || promptUpdated || promptRemoved) {
        if (customSys && !contained) {
          blocks = [{ type: "text", text: wrapActiveAgentInstructions(agentForTurn, customSys, s.subagentAttached === true) }, ...blocks];
        } else if (!customSys && baseInjectedAgentInstructions !== undefined) {
          blocks = [{ type: "text", text: `[Active OpenCode agent switched to: ${agentForTurn}. Previous custom agent restrictions no longer apply.]` }, ...blocks];
        }
        agentStateUpdate = { kind: "persist", hash: nextAgentHash };
      }
    }

    const ins = precomputedIns ?? (await this.computeSessionInstructions(s, turnCtx, storedCtx));
    const nextIns = ins.text, nextHash = ins.hash;
    let instructionStateUpdate: { readonly ins: typeof ins | undefined; readonly updateChunks: boolean } | undefined;
    if (nextIns && baseInjectedOpenCodeInstructionsHash !== nextHash) {
      const delta = buildInstructionDeltaBody(ins, { fullHash: baseInjectedOpenCodeInstructionsHash, baseHash: baseInjectedBaseInstructionsHash, bridgeHash: baseInjectedBridgeInstructionsHash, baseChunkHashes: baseInjectedBaseChunkHashes });
      if (delta.body) blocks = [{ type: "text", text: wrapOpenCodeInstructions(delta.body) }, ...blocks];
      instructionStateUpdate = { ins, updateChunks: !delta.baseUnchanged || !baseInjectedBaseChunkHashes?.length };
    } else if (!nextIns && baseInjectedOpenCodeInstructionsHash) {
      blocks = [{ type: "text", text: "[OpenCode session instructions cleared. Previous OpenCode session instructions no longer apply.]" }, ...blocks];
      instructionStateUpdate = { ins: undefined, updateChunks: true };
    }
    const nextDate = (turnCtx.date ?? storedCtx.date)?.trim() || undefined;
    let dateStateUpdate: string | undefined;
    if (nextDate) {
      if (baseLastOpenCodeDate && baseLastOpenCodeDate !== nextDate) blocks = [{ type: "text", text: `[Current date updated: ${nextDate}]` }, ...blocks];
      if (baseLastOpenCodeDate !== nextDate) dateStateUpdate = nextDate;
    }
    if (shouldReplaySilentCompaction && sessionState !== "fresh" && !flushBufferedOnly) {
      const replayBlock = await extractSilentCompactionFileInstructionReplayAsync(priorPrompt, effectivePrompt, s.cwd, os.homedir());
      if (replayBlock) blocks = [{ type: "text", text: replayBlock }, ...blocks];
    }
    if (abortSignal?.aborted) return blocks;
    clearTimeout(s.batchFlushTimer); s.batchFlushTimer = undefined; s.pendingBatchFlush = false;
    if (s.bufferedBackgroundResults) {
      const remaining = flushedSet ? s.bufferedBackgroundResults.filter((item) => !flushedSet.has(item)) : s.bufferedBackgroundResults;
      s.bufferedBackgroundResults = remaining.length > 0 ? remaining : undefined;
    }
    if (sessionState === "fresh") {
      s.pendingSilentCompactionInstructionReplay = undefined;
      s.injectedAgentInstructions = s.systemPromptAppendedAgent;
      s.injectedAgentInstructionsHash = s.systemPromptAppendedAgent ? s.systemPromptAppendedAgentHash : undefined;
      s.lastOpenCodeDate = undefined;
      if (!s.systemPromptAppendedHash) s.injectedOpenCodeInstructionsHash = s.injectedBaseInstructionsHash = s.injectedBridgeInstructionsHash = s.injectedBaseChunkHashes = undefined;
    } else if (shouldReplaySilentCompaction && !flushBufferedOnly) {
      s.pendingSilentCompactionInstructionReplay = undefined;
    }
    if (agentStateUpdate) {
      if (agentStateUpdate.kind === "persist") {
        this.persistAgentState(s, agentForTurn, agentStateUpdate.hash);
      } else {
        s.injectedAgentInstructionsHash = agentStateUpdate.hash;
        void this.storeSet(`${KEY_PREFIX.agentHash}${sessionID}`, agentStateUpdate.hash);
      }
    }
    if (instructionStateUpdate) this.persistInstructionHashes(s, instructionStateUpdate.ins, instructionStateUpdate.updateChunks);
    if (dateStateUpdate) {
      s.lastOpenCodeDate = dateStateUpdate;
      void this.storeSet(`${KEY_PREFIX.date}${sessionID}`, dateStateUpdate);
    }
    return blocks;
  }

  private async applyModelSelection(s: BridgeSession, proc: AcpProcess, acpSessionId: string, target: ReturnType<typeof resolveAcpModelTarget>, raceAbort: <T>(p: Promise<T>) => Promise<T>, abortSignal?: AbortSignal): Promise<string | undefined> {
    const expectedConnKey = this.activeConnectionKey();
    if (s.lastModelId === target.acpModelId && s.lastAppliedThoughtLevel === target.thoughtLevel) return undefined;
    if (s.hasConfigModelOption && s.lastBaseModelId === target.baseModelId) {
      if (target.thoughtLevel === undefined && s.lastAppliedThoughtLevel === undefined) {
        s.lastModelId = target.acpModelId;
        return undefined;
      }
      if (target.thoughtLevel !== undefined && s.lastServerThoughtLevel === target.thoughtLevel) {
        s.lastModelId = target.acpModelId;
        s.lastAppliedThoughtLevel = target.thoughtLevel;
        return undefined;
      }
    }
    s.pendingModelId = target.baseModelId;
    try {
      const applyCfg = async () => {
        const needModelSet = s.lastBaseModelId !== target.baseModelId
          || (target.thoughtLevel === undefined && s.lastAppliedThoughtLevel !== undefined)
          || (target.thoughtLevel !== undefined && !s.hasConfigThoughtOption);
        let cfgOpts: any[] = [];
        if (needModelSet) {
          const setRes = await raceAbort(proc.setConfigOption(acpSessionId, "model", target.baseModelId, abortSignal));
          if (abortSignal?.aborted) throw new Error("Aborted");
          cfgOpts = Array.isArray(setRes?.configOptions) ? setRes.configOptions : [];
          s.lastBaseModelId = target.baseModelId;
          if (cfgOpts.length > 0) {
            this.updateCatalogFromSessionData({ configOptions: cfgOpts }, target.baseModelId, expectedConnKey);
            this.recordSessionConfigOptions(s, { configOptions: cfgOpts });
          } else {
            s.lastServerThoughtLevel = undefined;
          }
        }
        const thOpt = cfgOpts.find((c: any) => c?.id === "thought_level");
        const thoughtSupported = cfgOpts.length > 0
          ? Array.isArray(thOpt?.options) && thOpt.options.length > 0
          : (needModelSet ? true : s.hasConfigThoughtOption === true);
        if (target.thoughtLevel && thoughtSupported && s.lastServerThoughtLevel !== target.thoughtLevel) {
          const thRes = await raceAbort(proc.setConfigOption(acpSessionId, "thought_level", target.thoughtLevel, abortSignal));
          s.lastServerThoughtLevel = target.thoughtLevel;
          if (Array.isArray(thRes?.configOptions) && thRes.configOptions.length > 0) this.recordSessionConfigOptions(s, { configOptions: thRes.configOptions });
        }
      };
      const applyLeg = () => raceAbort(proc.setModel(acpSessionId, target.acpModelId, abortSignal));
      const [pFn, fFn] = s.hasConfigModelOption ? [applyCfg, applyLeg] : [applyLeg, applyCfg];
      const failMsg = (err: unknown) => { const msg = scrubSecrets(err instanceof Error ? err.message : String(err), this.activeAuthSecrets()); s.lastError = msg; return `Failed to select Antigravity model "${target.acpModelId}": ${msg}`; };
      try { await pFn(); s.lastModelId = target.acpModelId; s.lastAppliedThoughtLevel = target.thoughtLevel; return undefined; }
      catch (pErr) {
        if (abortSignal?.aborted) throw new Error("Aborted");
        if ((pErr as any)?.acpCode !== -32601 && !/method not found|unsupported(?: client)? method/i.test(pErr instanceof Error ? pErr.message : String(pErr))) return failMsg(pErr);
        try { await fFn(); s.lastModelId = target.acpModelId; s.lastAppliedThoughtLevel = target.thoughtLevel; return undefined; } catch (fErr) { if (abortSignal?.aborted) throw new Error("Aborted"); return failMsg(fErr ?? pErr); }
      }
    } finally { s.pendingModelId = undefined; }
  }

  private modelSelectionFailure(responseText: string): { readonly error: Error; readonly rawFinish: string } | undefined {
    if (!isTosDisabledError(responseText) && !isGlobalBreakerError(responseText) && !isQuotaFailureError(responseText)) return undefined;
    const rawFinish = isTosDisabledError(responseText) || isGlobalBreakerError(responseText) ? "api_error_halted" : "quota_cooldown";
    return { error: toUpstreamApiCallError(new Error(responseText)), rawFinish };
  }

  private async runEphemeralGenerate(args: {
    readonly sessionID: string;
    readonly modelID: string;
    readonly headers: Record<string, string | undefined>;
    readonly prompt: readonly any[];
    readonly abortSignal?: AbortSignal;
  }): Promise<LanguageModelV3StreamResult> {
    const { sessionID, modelID, headers, prompt, abortSignal } = args;
    await this.loadPersistedCooldown();
    if (this.disposed) return { stream: this.immediateStream("plugin_disposed", PLUGIN_RELOADED_NOTICE) };
    if (abortSignal?.aborted) return { stream: this.immediateErrorStream(new Error("Aborted"), "error") };
    const tosDisabled = this.getTosDisabledState(this.sessions.get(sessionID)?.authIdentity ?? this.lastAuthIdentity);
    if (tosDisabled) return { stream: this.immediateErrorStream(new Error(formatTosDisabledMessage(tosDisabled.reason)), "tos_disabled") };
    const cooldown = await this.maybeRecoverBucketCooldown(modelID, { signal: abortSignal });
    if (abortSignal?.aborted) return { stream: this.immediateErrorStream(new Error("Aborted"), "error") };
    if (cooldown) return { stream: this.immediateErrorStream(new Error(formatCircuitOpenMessage(cooldown)), "circuit_open") };
    if ((this.btwQueuedCounts.get(sessionID) ?? 0) >= BTW_MAX_QUEUED_PER_SESSION) return { stream: this.immediateErrorStream(new Error("Too many concurrent side questions for this session. Wait for one to finish and try again."), "btw_queue_full") };

    const prev = this.btwChains.get(sessionID) ?? Promise.resolve();
    let releaseSlot!: () => void;
    const slotPromise = new Promise<void>((resolve) => { releaseSlot = resolve; });
    const chained = prev.then(() => slotPromise, () => slotPromise);
    this.btwChains.set(sessionID, chained);
    this.btwQueuedCounts.set(sessionID, (this.btwQueuedCounts.get(sessionID) ?? 0) + 1);
    let slotReleased = false;
    const releaseQueueSlot = () => {
      if (slotReleased) return;
      slotReleased = true; releaseSlot();
      const next = (this.btwQueuedCounts.get(sessionID) ?? 1) - 1;
      if (next <= 0) { this.btwQueuedCounts.delete(sessionID); if (this.btwChains.get(sessionID) === chained) this.btwChains.delete(sessionID); }
      else this.btwQueuedCounts.set(sessionID, next);
    };

    const btwTimeoutMs = this.bridgeOptions.btwTimeoutMs ?? DEFAULT_BTW_TIMEOUT_MS;
    const combinedAbort = new AbortController();
    const stream = new ReadableStream<any>({
      start: (controller) => {
        void (async () => {
          let closed = false;
          const safeEnqueue = (chunk: any) => { if (!closed) { try { controller.enqueue(chunk); } catch { closed = true; } } };
          safeEnqueue({ type: "stream-start", warnings: [] });
          let proc: AcpProcess | undefined, acpSessionId: string | undefined, btwOk = false, btwAuthed = false;
          let btwAuthKey = "", btwCwd = "", btwAuthIdentity: string | undefined, secrets: readonly string[] | undefined;
          let btwHasStreamedContent = false, btwHasVisibleText = false, btwStreamError: string | undefined;
          let textStarted = false, textCarry = "", carryWindow = MAX_PATTERN_SECRET_LEN + 64, prompting = false;
          let isLocalGateRefusal = false;
          const textId = "t_1";
          const emitTextDelta = (delta: string) => {
            if (delta) { if (!textStarted) { textStarted = true; safeEnqueue({ type: "text-start", id: textId }); } safeEnqueue({ type: "text-delta", id: textId, delta }); }
          };
          const flushTextCarry = () => { const rest = textCarry; textCarry = ""; if (rest) emitTextDelta(scrubSecrets(rest, secrets)); };
          let timedOut = false;
          let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
          const onDisposeAbort = () => combinedAbort.abort(new Error("Plugin disposed"));
          const onExternalAbort = () => combinedAbort.abort(abortSignal?.reason instanceof Error ? abortSignal.reason : new Error("Aborted"));
          const onCombinedAbort = () => {
            if (proc && acpSessionId && !proc.isClosed) { try { proc.notifyCancel(acpSessionId); } catch {} }
            if (proc) void proc.dispose().catch(() => {});
          };
          if (this.disposeAbort.signal.aborted) combinedAbort.abort(new Error("Plugin disposed"));
          else this.disposeAbort.signal.addEventListener("abort", onDisposeAbort, { once: true });
          if (abortSignal) {
            if (abortSignal.aborted) onExternalAbort();
            else abortSignal.addEventListener("abort", onExternalAbort, { once: true });
          }
          const raceAbort = <T>(p: Promise<T>): Promise<T> => raceAbortWithSignal(p, combinedAbort.signal, true);
          try {
            await raceAbort(prev);
            if (Number.isFinite(btwTimeoutMs) && btwTimeoutMs > 0) {
              timeoutTimer = setTimeout(() => { timedOut = true; combinedAbort.abort(new Error(`Side question timed out after ${btwTimeoutMs}ms`)); }, btwTimeoutMs);
              timeoutTimer.unref?.();
            }
            if (this.disposed) throw new Error("Plugin disposed");
            if (abortSignal?.aborted) throw new Error("Aborted");
            const tosAfterQueue = this.getTosDisabledState(this.sessions.get(sessionID)?.authIdentity ?? this.lastAuthIdentity);
            if (tosAfterQueue) { isLocalGateRefusal = true; throw new Error(formatTosDisabledMessage(tosAfterQueue.reason)); }
            const cooldownAfterQueue = await this.maybeRecoverBucketCooldown(modelID, { signal: combinedAbort.signal });
            if (combinedAbort.signal.aborted) throw new Error("Aborted");
            if (cooldownAfterQueue) { isLocalGateRefusal = true; throw new Error(formatCircuitOpenMessage(cooldownAfterQueue)); }
            const auth = await raceAbort(this.resolveAuth());
            secrets = this.activeAuthSecrets(auth.apiKey);
            carryWindow = Math.max(secrets?.reduce((m, s) => Math.max(m, s.length), 0) ?? 0, MAX_PATTERN_SECRET_LEN) + 64;
            btwAuthIdentity = auth.identity;
            const tosAfterAuth = this.getTosDisabledState(auth.identity ?? this.lastAuthIdentity);
            if (tosAfterAuth) { isLocalGateRefusal = true; throw new Error(formatTosDisabledMessage(tosAfterAuth.reason)); }
            const rawVar = String(headers["x-opencode-variant"] ?? "").trim();
            const variant = rawVar && rawVar.toLowerCase() !== "default" ? rawVar : undefined;
            const target = resolveAcpModelTarget(this.catalog, modelID, variant);
            const parent = this.sessions.get(sessionID);
            const parentBusy = Boolean(parent?.activeTurn || parent?.preparingTurn || parent?.startLock);
            let parentAcpId = parent?.acpSessionId?.trim() || undefined;
            if (!parentAcpId) { const raw = await raceAbort(this.storeGet<string>(`${KEY_PREFIX.session}${sessionID}`).catch(() => undefined)); parentAcpId = (typeof raw === "string" ? raw : "").trim() || undefined; }
            let cwd = parent?.cwd;
            if (!cwd) {
              try {
                const info: any = await raceAbort(this.ctx.session.get({ sessionID }, { signal: combinedAbort.signal }).catch(() => undefined));
                if (typeof info?.location?.directory === "string" && info.location.directory) cwd = info.location.directory;
              } catch {}
            }
            if (!cwd) cwd = this.defaultCwd;
            btwCwd = cwd;
            btwAuthKey = this.warmProcAuthKey(auth, (await this.resolveBinaryDiagnosticAsync()).path ?? undefined);

            const btwOnUpdate = (sid: any, u: any) => {
              if (closed || !prompting || (sid && acpSessionId && sid !== acpSessionId) || u.sessionUpdate !== "agent_message_chunk") return;
              const content: any = u.content;
              if (!content || Array.isArray(content) || content.type !== "text" || typeof content.text !== "string" || content.text.length === 0) return;
              if (isAcpStreamApiErrorNotice(content.text, { hasStreamedContent: btwHasStreamedContent, hasVisibleTextInOpenBlock: btwHasVisibleText })) {
                btwStreamError ??= content.text;
                return;
              }
              if (content.text.trim()) btwHasVisibleText = true;
              btwHasStreamedContent = true;
              textCarry += content.text;
              if (textCarry.length <= carryWindow) return;
              const cut = textCarry.length - carryWindow, rawHead = textCarry.slice(0, cut), rawTail = textCarry.slice(cut);
              const headScrubbed = scrubSecrets(rawHead, secrets);
              if (scrubSecrets(textCarry, secrets) !== headScrubbed + scrubSecrets(rawTail, secrets)) return;
              textCarry = rawTail; emitTextDelta(headScrubbed);
            };
            const claimedBtw = await this.claimBtwWarmProc(sessionID, cwd, btwAuthKey);
            if (claimedBtw) {
              proc = claimedBtw.proc; btwAuthed = claimedBtw.authed;
              try { proc.rebindHandlers({ onUpdate: btwOnUpdate, onPermissionRequest: async () => ({ outcome: "cancelled" }), onElicitationRequest: async () => ({ action: "cancel" }), onExit: () => {} }); } catch {}
            } else {
              proc = this.createProcFn({
                authMethod: auth.method, apiKey: auth.apiKey, env: { OPENCODE_SESSION_ID: sessionID }, mcpServers: [], onUpdate: btwOnUpdate,
                onPermissionRequest: async () => ({ outcome: "cancelled" }), onElicitationRequest: async () => ({ action: "cancel" }),
              });
              this.addActiveProc(proc);
            }
            combinedAbort.signal.addEventListener("abort", onCombinedAbort);
            if (combinedAbort.signal.aborted) onCombinedAbort();
            if (!claimedBtw) {
              await raceAbort(proc.initialize());
              btwAuthed = await raceAbort(proc.authenticateIfConfigured(auth.method));
            }

            let sessionRes: any;
            let usedFork = false;
            if (!parentBusy && parentAcpId && proc.supportsForkSession()) {
              try {
                sessionRes = await raceAbort(proc.withAuthRetry(() => proc.forkSession(parentAcpId, cwd, undefined, combinedAbort.signal), btwAuthed));
                if (sessionRes?.sessionId) { acpSessionId = String(sessionRes.sessionId); usedFork = true; }
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                if (combinedAbort.signal.aborted || this.disposed || this.disposeAbort.signal.aborted || abortSignal?.aborted || isTosDisabledError(msg) || isQuotaFailureError(msg) || isGlobalBreakerError(msg)) throw err;
                sessionRes = undefined;
              }
            }
            if (!acpSessionId) {
              sessionRes = await raceAbort(proc.withAuthRetry(() => proc.newSession(cwd, undefined, combinedAbort.signal), btwAuthed));
              if (!sessionRes?.sessionId) throw new Error("Antigravity did not return a session id for the side question.");
              acpSessionId = String(sessionRes.sessionId);
            }

            const ephemeralSession: BridgeSession = { sessionID, cwd, agent: parent?.agent ?? "build", lastActivityAt: Date.now(), lastError: null };
            if (sessionRes) this.recordSessionConfigOptions(ephemeralSession, sessionRes);
            const modelErr = await this.applyModelSelection(ephemeralSession, proc, acpSessionId, target, raceAbort, combinedAbort.signal);
            if (modelErr) throw new Error(modelErr);

            let blocks = buildThinPromptBlocks(prompt, { embeddedContext: proc.supportsEmbeddedContext(), image: proc.supportsImage(), audio: proc.supportsAudio() });
            const priorPrompt = extractPriorPromptMessages(prompt);
            let handoff: ReturnType<typeof buildPlainTextHandoffBlock>;
            if (!usedFork) {
              handoff = buildPlainTextHandoffBlock(priorPrompt, { mode: "full" });
            } else if (priorPrompt.length > 0) {
              const history = await raceAbort(this.inspectExternalHistory(sessionID, prompt, "resumed"));
              if (history.hasExternalHistory && history.trailingExternalAssistantCount > 0) {
                handoff = buildPlainTextHandoffBlock(sliceDeltaMessages(priorPrompt, history.trailingExternalAssistantCount), { mode: "delta" });
              }
            }
            if (handoff) blocks = [handoff, ...blocks];

            let promptRes: any;
            prompting = true;
            try { promptRes = await raceAbort(proc.prompt(acpSessionId, blocks, { signal: combinedAbort.signal, timeoutMs: btwTimeoutMs })); }
            finally { prompting = false; }
            if (btwStreamError !== undefined) throw new Error(btwStreamError);
            flushTextCarry();
            if (textStarted) safeEnqueue({ type: "text-end", id: textId });
            const mapped = mapAcpStopReason(promptRes?.stopReason);
            btwOk = mapped.unified === "stop";
            safeEnqueue({ type: "finish", finishReason: { unified: mapped.unified, raw: mapped.raw }, usage: buildUsage(promptRes?.usage) });
          } catch (err) {
            const rawMsg = err instanceof Error ? err.message : String(err ?? "");
            const catchSecrets = this.activeAuthSecrets(secrets);
            const safeMessage = scrubSecrets(timedOut ? `Side question timed out after ${btwTimeoutMs}ms` : rawMsg, catchSecrets) || "Antigravity side question failed";
            if (!isLocalGateRefusal && (isTosDisabledError(safeMessage) || isQuotaFailureError(safeMessage) || isGlobalBreakerError(safeMessage))) {
              try { this.recordUpstreamFailure(safeMessage, { modelID, secrets: catchSecrets, identity: btwAuthIdentity }); } catch {}
            }
            flushTextCarry();
            if (textStarted) safeEnqueue({ type: "text-end", id: textId });
            safeEnqueue({ type: "error", error: new Error(safeMessage) });
            safeEnqueue({ type: "finish", finishReason: { unified: "error", raw: "error" }, usage: buildUsage() });
          } finally {
            if (timeoutTimer) clearTimeout(timeoutTimer);
            releaseQueueSlot();
            try { this.disposeAbort.signal.removeEventListener("abort", onDisposeAbort); } catch {}
            try { abortSignal?.removeEventListener("abort", onExternalAbort); } catch {}
            try { combinedAbort.signal.removeEventListener("abort", onCombinedAbort); } catch {}
            if (proc) {
              let closeOk = !acpSessionId;
              try {
                if (acpSessionId && !proc.isClosed && proc.supportsCloseSession()) { const closeRes = await proc.closeSession(acpSessionId); closeOk = !proc.isClosed && closeRes !== false; }
                else if (acpSessionId) closeOk = false;
              } catch { closeOk = false; }
              const canParkBtw = btwOk && closeOk && !this.disposed && !this.disposeAbort.signal.aborted && !combinedAbort.signal.aborted && !proc.isClosed && btwAuthIdentity !== undefined && this.getGlobalBlockState(btwAuthIdentity).kind === "none";
              if (canParkBtw) await this.parkBtwWarmProc(proc, sessionID, btwCwd, btwAuthKey, btwAuthed, btwAuthIdentity);
              else { this.intentionallyDisposed.add(proc); this.deleteActiveProc(proc); await proc.dispose().catch(() => {}); }
            }
            closed = true;
            try { controller.close(); } catch {}
          }
        })();
      },
      cancel: () => { combinedAbort.abort(new Error("Stream cancelled")); },
    });
    return { stream };
  }

  createLanguageModel(modelID: string): LanguageModelV3 {
    const bridge = this;
    return {
      specificationVersion: "v3", provider: ACP_PROVIDER_ID, modelId: modelID, supportedUrls: {},
      async doGenerate(options: LanguageModelV3CallOptions): Promise<LanguageModelV3GenerateResult> {
        const { stream } = await this.doStream(options), reader = stream.getReader(), texts: string[] = [], reasonings: string[] = [];
        const warnings: LanguageModelV3GenerateResult["warnings"] = [];
        let finishReason: LanguageModelV3FinishReason = { unified: "stop", raw: "stop" }, usage = buildUsage();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value.type === "stream-start" && Array.isArray(value.warnings)) warnings.push(...value.warnings);
            else if (value.type === "text-delta") texts.push(value.delta);
            else if (value.type === "reasoning-delta") reasonings.push(value.delta);
            else if (value.type === "finish") { finishReason = value.finishReason; usage = value.usage; }
            else if (value.type === "error") throw value.error;
          }
        } catch (err) { try { await reader.cancel(err); } catch {} throw err; }
        finally { reader.releaseLock(); }
        return {
          content: [...(reasonings.length ? [{ type: "reasoning", text: reasonings.join("") }] : []), ...(texts.length ? [{ type: "text", text: texts.join("") }] : [])] as LanguageModelV3GenerateResult["content"],
          finishReason, usage, warnings,
        };
      },
      async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
        const hdrs: Record<string, string | undefined> = options?.headers ?? {}, kind = String(hdrs["x-opencode-request-kind"] ?? "").trim();
        const sessionID = String(hdrs["x-opencode-session-id"] ?? "").trim();
        const abortSignal: AbortSignal | undefined = options?.abortSignal;
        if (kind === "primary" && sessionID && !abortSignal?.aborted) { bridge.explicitlyCancelledIds.delete(sessionID); bridge.shutdownInterruptedIds.delete(sessionID); }
        if (bridge.disposed) {
          if (kind === "primary" && sessionID && !abortSignal?.aborted && !bridge.bridgeOptions.subagentBroker?.isChildSession?.(sessionID)) {
            await bridge.persistInterruptedTurns({ reason: bridge.persistedInterruptedReason, extraSessionIds: [sessionID], onlyExtra: true }).catch(() => {});
            notifyLiveBridgesForLocation(bridge.locationKey);
            return { stream: bridge.immediateStream("plugin_disposed", PLUGIN_RELOADING_NOTICE) };
          }
          return { stream: bridge.immediateStream("plugin_disposed", PLUGIN_RELOADED_NOTICE) };
        }
        if (kind === "generate") {
          if (!sessionID) return { stream: bridge.immediateStream("session_required", "Refused request: missing x-opencode-session-id header.") };
          return bridge.runEphemeralGenerate({ sessionID, modelID, headers: hdrs, prompt: options?.prompt ?? [], abortSignal });
        }
        if (!kind) {
          return { stream: bridge.immediateErrorStream(createAcpApiCallError({ message: "Stateless and unhooked background requests are not supported on agy-client: Antigravity runs interactive OpenCode session messages only.", statusCode: 400, errorCode: "invalid_request_error" }), "auxiliary_refused") };
        }
        if (kind !== "primary") return { stream: bridge.immediateStream("auxiliary_refused", `Blocked background request (${kind}): Antigravity runs user messages only.`) };
        if (!sessionID) return { stream: bridge.immediateStream("session_required", "Refused request: missing x-opencode-session-id header.") };

        const rawTrailingText = msgText(extractTrailingUserMessages(options?.prompt ?? []).at(-1));
        const clearRefusedMarkerFlush = (targetSession?: BridgeSession): void => {
          const target = targetSession ?? bridge.sessions.get(sessionID);
          if (target?.pendingBatchFlush && rawTrailingText === BATCH_FLUSH_MARKER) target.pendingBatchFlush = false;
        };
        const pendingReply = bridge.consumePendingCommandReply(sessionID, options?.prompt);
        if (pendingReply !== undefined) {
          clearRefusedMarkerFlush();
          return { stream: bridge.immediateStream("local_command", pendingReply) };
        }

        await bridge.loadPersistedCooldown();
        if (abortSignal?.aborted) { clearRefusedMarkerFlush(); return { stream: bridge.immediateErrorStream(new Error("Aborted"), "error") }; }
        const tosSession = bridge.sessions.get(sessionID), lastAuthId = bridge.getLastAuthIdentity();
        const tosDisabled = bridge.getTosDisabledState(tosSession?.proc && !tosSession.proc.isClosed && tosSession.authIdentity && (!lastAuthId || tosSession.authIdentity === lastAuthId) ? tosSession.authIdentity : lastAuthId);
        if (tosDisabled) { clearRefusedMarkerFlush(); return { stream: bridge.immediateErrorStream(createAcpApiCallError({ message: formatTosDisabledMessage(tosDisabled.reason), statusCode: 403, errorCode: "permission_denied" }), "tos_disabled") }; }
        const cooldown = await bridge.maybeRecoverBucketCooldown(modelID, { signal: abortSignal });
        if (abortSignal?.aborted) { clearRefusedMarkerFlush(); return { stream: bridge.immediateErrorStream(new Error("Aborted"), "error") }; }
        if (cooldown) {
          clearRefusedMarkerFlush();
          const isG = cooldown.bucket === "global", code = isG ? "permission_denied" : cooldown.kind === "allowance" || cooldown.kind === "unavailable" ? "insufficient_quota" : "rate_limit_exceeded";
          return { stream: bridge.immediateErrorStream(createAcpApiCallError({ message: formatCircuitOpenMessage(cooldown), statusCode: isG ? 403 : 429, retryAfterSeconds: Math.max(1, Math.ceil((cooldown.until - Date.now()) / 1000)), errorCode: code }), "circuit_open") };
        }

        const turnContext = readAcpTurnContext(options?.providerOptions);
        const forkParentID = String(hdrs["x-opencode-fork-session-id"] ?? "").trim();
        if (forkParentID && !bridge.sessions.get(sessionID)?.acpSessionId) await bridge.ensureLazyForkFromParent(sessionID, forkParentID).catch(() => {});

        const broker = bridge.bridgeOptions.subagentBroker, s = bridge.getOrCreateSession(sessionID), storedCtx = bridge.sessionStoredTurnContext(s);
        let reconciledSubagentsThisTurn = false;
        const priorSuppressed = await bridge.loadSuppressedBackgroundCounts(s);
        const bgFilter = filterSettledBackgroundPrompt(options?.prompt ?? [], broker, priorSuppressed);
        await bridge.saveSuppressedBackgroundCounts(s, bgFilter.nextSuppressedCounts);
        let flushBufferedOnly = false;
        if (bgFilter.suppressTurn) {
          if (s.bufferedBackgroundResults?.length && !broker?.hasOtherActiveRuns(sessionID, [])) flushBufferedOnly = true;
          else {
            clearRefusedMarkerFlush(s);
            return { stream: bridge.immediateStream("subagent_background_suppressed", formatSuppressedBackgroundStatus(bgFilter.suppressedReason, bgFilter.suppressedTasks)) };
          }
        }
        const effectivePrompt = bgFilter.prompt;
        const trailingUserMessages = extractTrailingUserMessages(effectivePrompt);
        const lastTrailingText = msgText(trailingUserMessages.at(-1));
        if (!flushBufferedOnly && s.pendingBatchFlush && lastTrailingText === BATCH_FLUSH_MARKER) {
          if (s.bufferedBackgroundResults?.length) flushBufferedOnly = true;
          else { s.pendingBatchFlush = false; return { stream: bridge.immediateStream("subagent_batch_flushed", formatSuppressedBackgroundStatus("duplicate")) }; }
        }
        if (!flushBufferedOnly && broker) {
          const bg = inspectBackgroundOnlyPrompt(effectivePrompt, trailingUserMessages);
          if (bg.isBackgroundOnly && !bg.hasNonCompleted && bg.childIds.every((id) => broker.ownsChildSession(sessionID, id))) {
            const hasList = typeof broker.listOtherActiveRuns === "function";
            const otherRuns = hasList ? broker.listOtherActiveRuns(sessionID, bg.childIds) : [];
            const remainingCount = hasList
              ? otherRuns.length
              : typeof broker.countOtherActiveRuns === "function"
                ? broker.countOtherActiveRuns(sessionID, bg.childIds)
                : (broker.hasOtherActiveRuns(sessionID, bg.childIds) ? 1 : 0);
            if (remainingCount > 0) {
              const buf = (s.bufferedBackgroundResults ??= []), seen = new Set(buf);
              for (const raw of bg.rawBlocks) { const cap = capSubagentBackgroundResults(raw); if (!seen.has(cap)) { seen.add(cap); buf.push(cap); } }
              const finished = buf.length;
              clearRefusedMarkerFlush(s);
              return { stream: bridge.immediateStream("subagent_batch_waiting", formatSubagentBatchWaitingStatus(finished, remainingCount, otherRuns)) };
            }
          }
        }
        const isRestartOnly = isRestartOrReloadResumePrompt(effectivePrompt, trailingUserMessages);
        const bypassRestartWait = s.bypassNextRestartSubagentWait === true;
        if (bypassRestartWait) s.bypassNextRestartSubagentWait = false;
        if (!flushBufferedOnly && broker && isRestartOnly && !bypassRestartWait) {
          reconciledSubagentsThisTurn = true;
          const pendingSubagents: ReadonlyArray<{ readonly sessionID: string; readonly agent: string; readonly description: string }> = typeof broker.findPendingParentSubagentWork === "function"
            ? await broker.findPendingParentSubagentWork(sessionID, { prompt: effectivePrompt, sinceMs: s.lastActivityAt || undefined }).catch(() => [])
            : (await broker.reconcileActiveRuns?.(sessionID).catch(() => {}), broker.listActiveRuns?.(sessionID) ?? []);
          if (pendingSubagents.length > 0) {
            bridge.clearDeferredRestartWaiting(s);
            s.deferredRestartWaiting = true;
            s.deferredRestartNoticeText = lastTrailingText;
            if (!broker.hasActiveRuns?.(sessionID)) bridge.scheduleDeferredRestartFallback(s);
            clearRefusedMarkerFlush(s);
            return { stream: bridge.immediateStream("subagent_restart_waiting", formatSubagentRestartWaitingStatus(pendingSubagents)) };
          }
          bridge.clearDeferredRestartWaiting(s);
        }
        const deferredRestartFlushNotice = lastTrailingText === BATCH_FLUSH_MARKER && s.deferredRestartWaiting
          ? (s.deferredRestartNoticeText || "The server restarted while you were working. Continue from where you left off without repeating completed work.")
          : undefined;
        if (!isRestartOnly) bridge.clearDeferredRestartWaiting(s);
        const permissionContinueTurn = lastTrailingText.startsWith(PERMISSION_CONTINUE_PREFIX);
        if (!permissionContinueTurn && lastTrailingText !== BATCH_FLUSH_MARKER) s.permissionAutoContinuesInUserTurn = 0;

        const reqAgent = String(hdrs["x-opencode-agent"] ?? "").trim(), rawVar = String(hdrs["x-opencode-variant"] ?? "").trim();
        const variant = rawVar && rawVar.toLowerCase() !== "default" ? rawVar : undefined, agentForTurn = turnContext.agent || reqAgent || storedCtx.agent || s.agent;
        if (turnContext.agent || reqAgent) { s.agent = agentForTurn; s.agentExplicit = true; }
        const target = resolveAcpModelTarget(bridge.catalog, modelID, variant);
        if (agentForTurn === "orchestrator" && (isOrchestratorModel(modelID) || isOrchestratorModel(target.acpModelId))) {
          clearRefusedMarkerFlush(s);
          return { stream: bridge.immediateStream("orchestrator_model_disallowed", `The "orchestrator" agent cannot use ${modelID} because OpenCode subagents are disabled on Orchestrator models. Switch to gemini-4-neon, gemini-4-carbon, or gemini-4-hydrogen.`) };
        }

        const priorPrompt = extractPriorPromptMessages(effectivePrompt);
        const priorGroupsCache = new WeakMap<object, ReturnType<typeof fingerprintPromptGroups>>();
        let fullPriorGroups: ReturnType<typeof fingerprintPromptGroups> | undefined;
        let capturedPriorGroups: { readonly summarized: boolean; readonly checkpoints?: readonly HistoryCheckpoint[]; readonly groups: ReturnType<typeof fingerprintPromptGroups> } | undefined;
        const canReuseCachedPriorGroups = (cached: NonNullable<BridgeSession["capturedPriorGroups"]>, summarized: boolean, prefix: readonly HistoryCheckpoint[]): boolean => {
          if ((cached.summarized === true) !== summarized) return false;
          if (summarized) return true;
          const limit = Math.min(cached.groups.length, prefix.length);
          for (let i = 0; i < limit; i++) if (cached.groups[i].hash !== prefix[i].hash || cached.groups[i].role !== prefix[i].role) return false;
          return cached.groups.length <= prefix.length || (cached.prefixLength ?? 0) <= prefix.length;
        };
        const evalDecision = (sh: PersistedHistoryCheckpoints) => {
          const opts = { interrupted: sh.interrupted, prefixCount: sh.prefixCount, prefixDigest: sh.prefixDigest, prefixMessages: sh.prefixMessages };
          if (!sh.prefixCount && sh.checkpoints.length > 0) {
            let groups = priorGroupsCache.get(sh.checkpoints);
            if (!groups) {
              const cached = s.capturedPriorGroups;
              groups = cached && canReuseCachedPriorGroups(cached, false, sh.checkpoints) ? extendPromptGroupFingerprints(priorPrompt, cached.prompt, cached.groups, sh.checkpoints) : fingerprintPromptGroups(priorPrompt, sh.checkpoints);
              priorGroupsCache.set(sh.checkpoints, groups);
            }
            capturedPriorGroups = { summarized: false, checkpoints: sh.checkpoints, groups };
            return decideHistorySync(priorPrompt, sh.checkpoints, { ...opts, groups });
          }
          if (posInt(sh.prefixCount) > 0 && sh.checkpoints.length > 0) {
            if (!fullPriorGroups) {
              const cached = s.capturedPriorGroups;
              fullPriorGroups = cached && canReuseCachedPriorGroups(cached, true, []) ? extendPromptGroupFingerprints(priorPrompt, cached.prompt, cached.groups, []) : fingerprintPromptGroups(priorPrompt, []);
            }
            capturedPriorGroups = { summarized: true, groups: fullPriorGroups };
            return decideHistorySync(priorPrompt, sh.checkpoints, { ...opts, fullGroups: fullPriorGroups });
          }
          capturedPriorGroups = undefined;
          return decideHistorySync(priorPrompt, sh.checkpoints, { ...opts });
        };
        await bridge.flushPendingHistorySave(s);
        let savedHistory = await bridge.loadHistoryCheckpoints(s), historyDecision = evalDecision(savedHistory);

        const errorStream = (err: Error) => bridge.immediateErrorStream(err, "error");
        if (abortSignal?.aborted) { clearRefusedMarkerFlush(s); return { stream: errorStream(new Error("Aborted")) }; }
        const prep = { abortSignal, cancelled: Boolean(abortSignal?.aborted), cleanup: undefined as (() => void) | undefined };
        if (abortSignal && !abortSignal.aborted) {
          const onPrepAbort = () => { if (!bridge.disposed) prep.cancelled = true; };
          abortSignal.addEventListener("abort", onPrepAbort, { once: true });
          prep.cleanup = () => abortSignal.removeEventListener("abort", onPrepAbort);
        }
        s.preparingTurn = prep;
        const clearPreparing = () => { prep.cleanup?.(); prep.cleanup = undefined; if (s.preparingTurn === prep) s.preparingTurn = undefined; };
        const handleDisposedDuringPrep = async (): Promise<LanguageModelV3StreamResult> => {
          const wasUserCancelled = prep.cancelled;
          clearPreparing();
          clearRefusedMarkerFlush(s);
          if (!wasUserCancelled && !bridge.bridgeOptions.subagentBroker?.isChildSession?.(sessionID)) {
            await bridge.persistInterruptedTurns({ reason: bridge.persistedInterruptedReason, extraSessionIds: [sessionID], onlyExtra: true }).catch(() => {});
            notifyLiveBridgesForLocation(bridge.locationKey);
            return { stream: bridge.immediateStream("plugin_disposed", PLUGIN_RELOADING_NOTICE) };
          }
          return wasUserCancelled || abortSignal?.aborted ? { stream: errorStream(new Error("Aborted")) } : { stream: bridge.immediateStream("plugin_disposed", PLUGIN_RELOADED_NOTICE) };
        };
        if (s.activeTurn) { await bridge.handleInterrupt(sessionID, "Superseded by new prompt"); historyDecision = evalDecision(savedHistory = await bridge.loadHistoryCheckpoints(s)); }
        let historyRebuilt = false;
        if (s.revertStaged || historyDecision.kind === "changed") {
          const hadRev = Boolean(s.revertStaged), carried = permissionContinueTurn ? s.permissionAutoContinuesInUserTurn : undefined;
          historyRebuilt = true; s.revertStaged = false;
          if (hadRev) s.pendingRevertCommitAck = true;
          await bridge.resetSession(sessionID, { reason: hadRev ? "Session reverted" : "Session history changed", preserveRevertCommitAck: hadRev, clearSuppressedBg: hadRev, overlapTeardown: !hadRev, preserveSubagentRuns: !hadRev, preserveBatchBuffer: flushBufferedOnly });
          if (permissionContinueTurn) s.permissionAutoContinuesInUserTurn = carried;
          savedHistory = { checkpoints: [], interrupted: false }; historyDecision = { kind: "untracked" };
        }

        const raceAbort = <T>(p: Promise<T>) => raceAbortWithSignal(p, abortSignal);

        let ensured: {
          proc: AcpProcess;
          acpSessionId: string;
          sessionState: "live" | "resumed" | "fresh";
          computedInstructions?: Awaited<ReturnType<AgySessionBridge["computeSessionInstructions"]>>;
        }, promptBlocks: any[];
        try {
          while (s.cancelWaitLock) await raceAbort(s.cancelWaitLock);
          while (s.sessionOpLock) await raceAbort(s.sessionOpLock);
          if (abortSignal?.aborted) throw new Error("Aborted");
          try { ensured = await bridge.ensureAcpSession(s, target.acpModelId, turnContext, storedCtx, { signal: abortSignal }); }
          catch (err) {
            if (abortSignal?.aborted) throw err;
            const secrets = bridge.activeAuthSecrets(), msg = scrubSecrets(err instanceof Error ? err.message : String(err), secrets);
            if (err instanceof AgyNotFoundError || (err as NodeJS.ErrnoException)?.code === "ENOENT") { clearPreparing(); s.lastError = msg; clearRefusedMarkerFlush(s); return { stream: bridge.immediateStream("agy_unavailable", msg) }; }
            if (/Session was deleted|plugin was disposed/i.test(msg)) throw bridge.scrubError(err, secrets);
            throw toUpstreamApiCallError(bridge.scrubError(err, secrets));
          }
          if (abortSignal?.aborted) throw new Error("Aborted");
          const modelErr = await bridge.applyModelSelection(s, ensured.proc, ensured.acpSessionId, target, raceAbort, abortSignal);
          if (modelErr) {
            clearPreparing();
            const secrets = bridge.activeAuthSecrets(), safeModelErr = scrubSecrets(modelErr, secrets);
            s.lastError = safeModelErr;
            bridge.recordUpstreamFailure(safeModelErr, { modelID, secrets, identity: s.authIdentity });
            const failure = bridge.modelSelectionFailure(safeModelErr);
            clearRefusedMarkerFlush(s);
            if (failure) return { stream: bridge.immediateErrorStream(failure.error, failure.rawFinish) };
            return { stream: bridge.immediateStream("model_select_failed", safeModelErr) };
          }
          if (abortSignal?.aborted) throw new Error("Aborted");
          const history = await raceAbort(bridge.inspectExternalHistory(sessionID, effectivePrompt, ensured.sessionState));
          if (abortSignal?.aborted) throw new Error("Aborted");
          promptBlocks = await raceAbort(bridge.assembleTurnContextBlocks(s, sessionID, agentForTurn, turnContext, storedCtx, ensured.sessionState, historyDecision, history, priorPrompt, effectivePrompt, flushBufferedOnly, ensured.computedInstructions, reconciledSubagentsThisTurn, deferredRestartFlushNotice, abortSignal));
          if (abortSignal?.aborted) throw new Error("Aborted");
        } catch (err) {
          if (bridge.disposed) return handleDisposedDuringPrep();
          clearPreparing();
          clearRefusedMarkerFlush(s);
          if (abortSignal?.aborted) return { stream: errorStream(new Error("Aborted")) };
          throw toUpstreamApiCallError(bridge.scrubError(err, bridge.activeAuthSecrets()));
        }

        let liveProc = ensured.proc, liveAcpSid = ensured.acpSessionId;
        const pfxSaved = savedHistory.prefixCount ? [] : savedHistory.checkpoints;
        const isSummarized = Boolean(savedHistory.prefixCount);
        const priorGroupsForEffective = isSummarized
          ? (capturedPriorGroups?.summarized ? capturedPriorGroups.groups : undefined)
          : (capturedPriorGroups && !capturedPriorGroups.summarized && capturedPriorGroups.checkpoints === pfxSaved ? capturedPriorGroups.groups : undefined);
        const promptGroups = priorGroupsForEffective ? extendPromptGroupFingerprints(effectivePrompt, priorPrompt, priorGroupsForEffective, pfxSaved) : fingerprintPromptGroups(effectivePrompt, pfxSaved);
        let leadSys = 0;
        while (promptGroups.length > 0 && leadSys < effectivePrompt.length && effectivePrompt[leadSys]?.role === "system") leadSys++;
        s.capturedPriorGroups = promptGroups.length > 0 ? {
          prompt: leadSys > 0 ? effectivePrompt.slice(leadSys) : effectivePrompt,
          groups: leadSys > 0 ? promptGroups.map(({ hash, role, start, end }) => ({ hash, role, start: start - leadSys, end: end - leadSys })) : promptGroups,
          summarized: isSummarized, prefixLength: pfxSaved.length,
        } : undefined;
        const rebuilt = buildHistoryCheckpointWindow(effectivePrompt, { savedPrefix: pfxSaved, groups: promptGroups });
        const submittedHistory = flushBufferedOnly ? undefined : historyRebuilt || ensured.sessionState === "fresh" ? capHistoryWindowAtToolBoundary(effectivePrompt, rebuilt, { savedPrefix: pfxSaved, groups: promptGroups }) : rebuilt;
        const turn: ActiveTurn = {
          modelID, partSeq: 0, activeNativeTools: new Map(), codeModeExecutions: new Map(), emittedStepCallIds: new Set(), pendingStepCallIds: new Set(),
          resolvedQuestionsByCallId: new Map(), resolvedQuestionQueue: [], hasStreamedContent: false,
          submittedHistory,
        };
        while (s.activeTurn) await bridge.handleInterrupt(sessionID, "Superseded by new prompt");
        if (bridge.disposed) return handleDisposedDuringPrep();
        if (abortSignal?.aborted) { clearPreparing(); clearRefusedMarkerFlush(s); return { stream: errorStream(new Error("Aborted")) }; }
        s.lastActivityAt = Date.now();
        if (s.pendingSteerInboxIds?.size) {
          for (const id of s.pendingSteerInboxIds) bridge.rememberIgnoredInboxId(s, id);
          s.pendingSteerInboxIds.clear();
        }
        s.activeTurn = turn;
        clearPreparing();

        return {
          stream: new ReadableStream<any>({
            start: (controller) => {
              turn.controller = controller;
              const warnings = s.resumeFallbackWarning ? [{ type: "other", message: s.resumeFallbackWarning }] : [];
              s.resumeFallbackWarning = undefined;
              controller.enqueue({ type: "stream-start", warnings });
              if (abortSignal) {
                const onA = () => { if (s.activeTurn === turn) void bridge.handleInterrupt(sessionID, "Aborted"); };
                if (abortSignal.aborted) return onA();
                abortSignal.addEventListener("abort", onA, { once: true });
                turn.controllerCleanup = () => abortSignal.removeEventListener("abort", onA);
              }
              const finishCancelledTurn = (rawFinish = "cancelled") => {
                const local = !turn.hasVisibleOutput && !abortSignal?.aborted;
                bridge.emitFinishTurn(s, turn, rawFinish, "stop", local, local ? "Antigravity stopped before producing a response." : undefined);
              };
              const finishInterruptedTurn = () => {
                if (bridge.shutdownInterruptedIds.has(sessionID)) { bridge.abortTurnController(turn, "Step interrupted"); return; }
                if (bridge.disposed && bridge.disposedForShutdown) {
                  if (!turn.deferredShutdownCloser) bridge.abortTurnController(turn, "Step interrupted");
                  return;
                }
                if (!turn.controller) return;
                if (bridge.disposed) {
                  const local = !turn.hasVisibleOutput && !abortSignal?.aborted;
                  bridge.emitFinishTurn(s, turn, "plugin_disposed", "stop", local, local ? PLUGIN_RELOADING_NOTICE : undefined);
                  return;
                }
                finishCancelledTurn("cancelled");
              };
              turn.promptPromise = (async () => {
                if (s.activeTurn !== turn || turn.abortedOnApiError || bridge.disposed || turn.cancelled) { finishInterruptedTurn(); return; }
                if (bridge.isPromptTargetStale(s, liveProc, liveAcpSid)) {
                  const revived = await bridge.ensureAcpSession(s, target.acpModelId, turnContext, storedCtx, { preserveActiveTurn: true, signal: abortSignal }).catch(() => undefined);
                  if (bridge.disposed || turn.cancelled || abortSignal?.aborted || s.activeTurn !== turn) { finishInterruptedTurn(); return; }
                  if (!revived || revived.proc.isClosed) {
                    const msg = "The Antigravity session ended before this turn started. Send your message again."; s.lastError = msg;
                    bridge.finishControllerWithError(s, turn, createAcpApiCallError({ message: msg, statusCode: 500, errorCode: "session_replaced" }), { rawFinish: "session_replaced", local: true, contextUsed: s.lastContextUsed });
                    if (s.activeTurn === turn) { s.activeTurn = undefined; bridge.retryDrainedBatchFlush(s); }
                    return;
                  }
                  liveProc = revived.proc; liveAcpSid = revived.acpSessionId;
                  if (revived.sessionState === "fresh") { const h = buildPlainTextHandoffBlock(priorPrompt, { mode: "full", maxChars: FULL_HANDOFF_MAX_CHARS }); if (h) promptBlocks = [h, ...promptBlocks]; }
                  let modelErr: string | undefined;
                  try { modelErr = await bridge.applyModelSelection(s, liveProc, liveAcpSid, target, raceAbort, abortSignal); }
                  catch (err) { if (!(turn.cancelled || abortSignal?.aborted)) throw err; }
                  if (turn.cancelled || abortSignal?.aborted) { finishInterruptedTurn(); return; }
                  if (modelErr) {
                    if (s.activeTurn !== turn || turn.abortedOnApiError || bridge.disposed) { finishInterruptedTurn(); return; }
                    const secrets = bridge.activeAuthSecrets(), safeModelErr = scrubSecrets(modelErr, secrets);
                    s.lastError = safeModelErr;
                    bridge.recordUpstreamFailure(safeModelErr, { modelID, secrets, identity: s.authIdentity });
                    const failure = bridge.modelSelectionFailure(safeModelErr);
                    if (failure) {
                      bridge.finishControllerWithError(s, turn, failure.error, { rawFinish: failure.rawFinish, local: true, contextUsed: s.lastContextUsed });
                      if (s.activeTurn === turn) { s.activeTurn = undefined; bridge.retryDrainedBatchFlush(s); }
                      return;
                    }
                    bridge.emitFinishTurn(s, turn, "model_select_failed", "stop", true, safeModelErr); return;
                  }
                }
                turn.promptInFlight = true;
                const promptCall = liveProc.prompt(liveAcpSid, promptBlocks);
                const res = await promptCall, cancelled = turn.cancelled === true || res?.stopReason === "cancelled";
                if (s.activeTurn !== turn || turn.abortedOnApiError || bridge.disposed) { finishInterruptedTurn(); return; }
                void bridge.persistTurnHistoryCheckpoints(s, turn, cancelled);
                turn.promptResult = res; s.lastError = null;
                if (!cancelled) bridge.clearAuthConnectionStatus();
                const rawFinish = turn.cancelled ? (res?.stopReason ?? "cancelled") : (res?.stopReason ?? "end_turn"), mapped = mapAcpStopReason(rawFinish), denial = turn.lastPermissionDenial;
                if (denial && (denial.kind === "blocked" || denial.kind === "corrected") && !turn.hasTextAfterLastPermissionDenial && !turn.cancelled && !turn.abortedOnApiError && !bridge.disposed && (mapped.unified === "stop" || rawFinish === "end_turn")) {
                  if (!bridge.getGlobalBlockReason() && !bridge.cooldownForModel(modelID) && (s.permissionAutoContinuesInUserTurn ?? 0) < 1) {
                    s.permissionAutoContinuesInUserTurn = (s.permissionAutoContinuesInUserTurn ?? 0) + 1;
                    if (!turn.hasVisibleOutput) { bridge.closeOpenBlocks(turn); bridge.emitTextBlock(turn, "Permission request was declined; continuing automatically with another approach.", LOCAL_META); }
                    bridge.emitFinishTurn(s, turn, mapped.raw, mapped.unified, false);
                    void Promise.resolve().then(() => bridge.ctx.session.synthetic({
                      sessionID, text: buildPermissionContinuationPrompt(denial),
                      description: denial.kind === "corrected" ? "opencode-agy-client permission feedback" : "opencode-agy-client permission policy recovery",
                      delivery: "queue", resume: true,
                    }, { signal: bridge.disposeAbort.signal })).catch(() => {});
                  } else bridge.emitFinishTurn(s, turn, mapped.raw, mapped.unified, false, buildPermissionStopNotice(denial));
                } else if (mapped.raw === "cancelled") finishCancelledTurn(mapped.raw);
                else bridge.emitFinishTurn(s, turn, mapped.raw, mapped.unified, false);
              })().catch(async (err) => {
                if (s.activeTurn !== turn || turn.abortedOnApiError || bridge.disposed) { finishInterruptedTurn(); return; }
                const isAcpCancelled = (err as { acpCode?: unknown } | null)?.acpCode === -32800;
                const error = bridge.scrubError(err, bridge.activeAuthSecrets());
                if (!isAcpCancelled && (API_ERROR_ABORT_PATTERN.test(error.message) || isQuotaFailureError(error.message) || isGlobalBreakerError(error.message))) return bridge.handleUpstreamApiError(s, turn, error.message, liveProc, liveAcpSid, modelID, false);
                if ((turn.cancelled || isAcpCancelled) && turn.promptInFlight) await bridge.persistTurnHistoryCheckpoints(s, turn, true);
                if (isAcpCancelled || (turn.cancelled && turn.cancelReason !== "Session execution failed")) { finishCancelledTurn("cancelled"); return; }
                s.lastError = error.message; bridge.finishControllerWithError(s, turn, error);
                if (s.activeTurn === turn) { s.activeTurn = undefined; bridge.retryDrainedBatchFlush(s); }
              });
            },
            cancel: () => { if (s.activeTurn === turn) void bridge.handleInterrupt(sessionID, "Stream cancelled"); },
          }),
        };
      },
    };
  }
}


