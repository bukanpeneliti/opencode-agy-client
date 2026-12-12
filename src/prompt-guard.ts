import { createHash } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { AcpContentBlock } from "./acp-client.js";
import { scrubSecrets } from "./security.mjs";

export const ACP_PROVIDER_ID = "agy-client";
export const PLUGIN_ID = "opencode-agy-client";
export const PLUGIN_VERSION = "0.6.1";
export const DEFAULT_HANDOFF_MAX_CHARS = 64_000;
export const DEFAULT_BACKGROUND_RESULT_MAX_BYTES = 32_768;

export const API_ERROR_ABORT_PATTERN =
  /API error \(attempt \d+\)|RESOURCE_EXHAUSTED|Individual quota reached|(?:5-hour\s+(?:third-party\s+)?)?usage limit reached|disabled in this account for violation of Terms of Service|\(code 429\)|\(code 403\)|PERMISSION_DENIED/i;

export const ACP_STREAM_API_ERROR_NOTICE_PATTERN =
  /^\s*(?:⚠\uFE0F?\s*)?(?:API error \(attempt \d+\)|RESOURCE_EXHAUSTED\b|Individual quota reached|(?:5-hour\s+(?:third-party\s+)?)?usage limit reached|[^\n]*disabled in this account for violation of Terms of Service|Error:\s*(?:API error|.*(?:RESOURCE_EXHAUSTED|PERMISSION_DENIED|\(code (?:403|429)\)|Individual quota reached|(?:5-hour\s+(?:third-party\s+)?)?usage limit reached|disabled in this account for violation of Terms of Service)))/i;

export const ACP_STREAM_WARNING_RATE_LIMIT_PATTERN =
  /^\s*⚠\uFE0F?\s*(?:API error \(attempt \d+\):[^\n]*|RESOURCE_EXHAUSTED\s*\(code 429\)[^\n]*|(?:5-hour\s+(?:third-party\s+)?)?usage limit reached[^\n]*|[^\n]*disabled in this account for violation of Terms of Service[^\n]*)\s*$/i;

export const ACP_STREAM_UNKNOWN_MODEL_KEY_PATTERN = /^\s*⚠\uFE0F?\s*failed to construct executor:\s*unknown model key\b/i;

export const ACP_UNKNOWN_MODEL_KEY_HINT = "Antigravity could not resolve the model key for this ACP session. Run `/agy-refresh` to start a fresh ACP session (your OpenCode chat stays intact and recent turns are handed off automatically, up to 64 KB), then resend your message. If the error persists, switch models or update `agy`.";

export type QuotaBucket = "claude-gpt" | "gemini" | "other";

export interface HistoryCheckpoint {
  readonly hash: string;
  readonly role: "user" | "assistant" | "tool";
}

export interface HistoryGroup extends HistoryCheckpoint {
  readonly start: number;
  readonly end: number;
}

export type HistorySyncDecision =
  | { readonly kind: "untracked" }
  | { readonly kind: "continue" }
  | { readonly kind: "catch-up"; readonly deltaStart: number }
  | { readonly kind: "changed" };

export function defaultContextLimitForModel(modelID: string): number {
  return (modelID ?? "").toLowerCase().includes("claude") ? 1_000_000 : 1_048_576;
}

export const TOS_DISABLED_PATTERN = /disabled in this account for violation of Terms of Service/i;

export const isTosDisabledError = (message: string): boolean => TOS_DISABLED_PATTERN.test(message);

export const isGlobalBreakerError = (message: string): boolean =>
  /\(code 403\)|PERMISSION_DENIED/i.test(message) || isTosDisabledError(message);

/** Returns true when the given Antigravity model ID represents an Orchestrator model. */
export const isOrchestratorModel = (modelID?: string): boolean => typeof modelID === "string" && /orchestrator/i.test(modelID);

export function quotaBucketForModel(modelID: string): QuotaBucket {
  const id = (modelID ?? "").toLowerCase();
  if (id.includes("claude") || id.includes("gpt")) return "claude-gpt";
  if (id.includes("gemini") || isOrchestratorModel(id)) return "gemini";
  return "other";
}

export type QuotaErrorKind = "unavailable" | "allowance" | "burst";

export interface QuotaErrorClassification {
  readonly kind: QuotaErrorKind;
  readonly retrySeconds?: number;
}

const DURATION_UNIT_SECONDS: Readonly<Record<string, { readonly scale: number; readonly group: string }>> = {
  d: { scale: 86_400, group: "d" },
  day: { scale: 86_400, group: "d" },
  days: { scale: 86_400, group: "d" },
  h: { scale: 3_600, group: "h" },
  hr: { scale: 3_600, group: "h" },
  hrs: { scale: 3_600, group: "h" },
  hour: { scale: 3_600, group: "h" },
  hours: { scale: 3_600, group: "h" },
  m: { scale: 60, group: "m" },
  min: { scale: 60, group: "m" },
  mins: { scale: 60, group: "m" },
  minute: { scale: 60, group: "m" },
  minutes: { scale: 60, group: "m" },
  s: { scale: 1, group: "s" },
  sec: { scale: 1, group: "s" },
  secs: { scale: 1, group: "s" },
  second: { scale: 1, group: "s" },
  seconds: { scale: 1, group: "s" },
  ms: { scale: 0.001, group: "ms" },
  msec: { scale: 0.001, group: "ms" },
  msecs: { scale: 0.001, group: "ms" },
  millisecond: { scale: 0.001, group: "ms" },
  milliseconds: { scale: 0.001, group: "ms" },
};

const DURATION_TOKEN_SOURCE =
  "\\d+(?:\\.\\d+)?\\s*(?:milliseconds?|msecs?|ms|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-zA-Z])";
const COMPOUND_DURATION_SOURCE = `${DURATION_TOKEN_SOURCE}(?:(?:\\s*,\\s*|\\s+and\\s+|\\s*)${DURATION_TOKEN_SOURCE}){0,4}`;
const DURATION_TOKEN_RE =
  /(\d+(?:\.\d+)?)\s*(milliseconds?|msecs?|ms|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-zA-Z])/gi;

const STRUCTURED_RETRY_DELAY_RE = new RegExp(
  `["']?\\bretry[-_ ]?(?:delay|after)["']?\\s*[:=]\\s*["']?(${COMPOUND_DURATION_SOURCE}|\\d+(?:\\.\\d+)?(?![a-zA-Z0-9-]))["']?`,
  "gi",
);
const EXPLICIT_RETRY_PHRASE_RE = new RegExp(
  `\\b(?:please\\s+)?(?:retry|try\\s+again|resets?|resetting|available|cooldown|wait(?:ing)?)\\s*(?:in|after|for|:)?\\s*(${COMPOUND_DURATION_SOURCE})`,
  "gi",
);
const PREPOSITION_DURATION_RE = new RegExp(`\\b(?:in|after)\\s+(${COMPOUND_DURATION_SOURCE})`, "gi");
const ISO_TIMESTAMP_SOURCE = "\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:?\\d{2})";
const CONTEXTUAL_ISO_TIMESTAMP_RE = new RegExp(
  `(?:reset(?:s|ting|Time(?:Stamp)?)?|quotaResetTimeStamp|retry(?:At|[-_ ]?at|[-_ ]?after)?|available(?:\\s+at)?|until)["']?\\s*(?:at|[:=])?\\s*["']?(${ISO_TIMESTAMP_SOURCE})`,
  "gi",
);
const ANY_ISO_TIMESTAMP_RE = new RegExp(`(${ISO_TIMESTAMP_SOURCE})`, "g");

const QUOTA_UNAVAILABLE_PATTERN =
  /\blimit\s*:\s*0\b|\bzero[- ]quota\b|\bquota\s+(?:is\s+)?0\b|\bno\s+(?:remaining\s+)?quota\s+(?:available|allocated|granted)\b|\bmodel_not_available\b|\bmodel\b[^\n.]{0,80}\b(?:not\s+available|unavailable|not\s+supported|not\s+enabled|restricted)\b|\b(?:not\s+available|unavailable)\s+(?:on|for|in)\s+(?:your|this)\s+(?:plan|tier|account|region|subscription)\b|\b(?:tier\s+upgrade|upgrade\s+(?:to|your)\s+(?:a\s+)?(?:paid|pro|ultra|higher|plan|tier)|requires?\s+(?:a\s+)?(?:paid|pro|ultra|billing|upgrade)|enable\s+billing|billing\s+(?:account\s+)?required)\b|\bfree\s+tier\b[^\n.]{0,80}\b(?:not\s+available|unavailable|restricted|unsupported)\b/i;

const QUOTA_LONG_ALLOWANCE_PATTERN =
  /(?:5-hour\s+(?:third-party\s+)?)?usage\s+limit\s+reached|individual\s+quota\s+reached|\b(?:daily|weekly|hourly|monthly|plan|account|model)\s+(?:quota|limit|allowance)\s+(?:reached|exceeded|exhausted)\b|\b(?:allowance|credits?)\s+(?:exhausted|exceeded|reached)\b|\bout\s+of\s+(?:quota|credits?|allowance)\b|\bQUOTA_EXHAUSTED\b/i;

const QUOTA_BURST_PATTERN =
  /\b(?:per\s+(?:minute|second)|requests?\s+per\s+min(?:ute)?|tokens?\s+per\s+min(?:ute)?|RPM|TPM|QPM|QPS|RequestsPerMinute|TokensPerMinute|too\s+many\s+requests|rate\s+limit(?:ed)?|burst)\b/i;

const QUOTA_GENERIC_ALLOWANCE_PATTERN =
  /\bquota\s+(?:exhausted|depleted|exceeded|reached|will\s+reset|resets?)\b|\b(?:resets?\s+(?:in|at)|will\s+reset)\b/i;

const LONG_RETRY_ALLOWANCE_THRESHOLD_SEC = 300;

function parseDurationFragment(raw: string): number | undefined {
  let total = 0;
  let matched = false;
  const seenGroups = new Set<string>();
  DURATION_TOKEN_RE.lastIndex = 0;
  for (const match of raw.matchAll(DURATION_TOKEN_RE)) {
    const value = Number(match[1]);
    const unitInfo = DURATION_UNIT_SECONDS[match[2].toLowerCase()];
    if (!Number.isFinite(value) || !unitInfo) continue;
    if (seenGroups.has(unitInfo.group)) break;
    seenGroups.add(unitInfo.group);
    total += value * unitInfo.scale;
    matched = true;
  }
  if (!matched || !Number.isFinite(total) || total <= 0) return undefined;
  return Math.ceil(total);
}

/**
 * Parses an explicit retry or quota reset duration (in seconds) from an upstream Google/ACP error message.
 *
 * Supports structured fields (`retryDelay`, `Retry-After`), natural-language compound durations
 * (`retry in 5h18m24s`, `resets in 2h 15m`, `try again in 120s`, `in 45m`), and future ISO-8601 timestamps.
 */
export function parseQuotaRetrySeconds(text: string, nowMs = Date.now()): number | undefined {
  if (typeof text !== "string" || !text.trim()) return undefined;

  STRUCTURED_RETRY_DELAY_RE.lastIndex = 0;
  for (const match of text.matchAll(STRUCTURED_RETRY_DELAY_RE)) {
    const raw = match[1]?.trim() ?? "";
    if (!raw) continue;
    const parsed = /[a-zA-Z]/.test(raw) ? parseDurationFragment(raw) : Math.ceil(Number(raw));
    if (typeof parsed === "number" && Number.isFinite(parsed) && parsed > 0) return parsed;
  }

  EXPLICIT_RETRY_PHRASE_RE.lastIndex = 0;
  for (const match of text.matchAll(EXPLICIT_RETRY_PHRASE_RE)) {
    const parsed = parseDurationFragment(match[1] ?? "");
    if (parsed !== undefined) return parsed;
  }

  PREPOSITION_DURATION_RE.lastIndex = 0;
  for (const match of text.matchAll(PREPOSITION_DURATION_RE)) {
    const parsed = parseDurationFragment(match[1] ?? "");
    if (parsed !== undefined) return parsed;
  }

  for (const re of [CONTEXTUAL_ISO_TIMESTAMP_RE, ANY_ISO_TIMESTAMP_RE]) {
    re.lastIndex = 0;
    for (const match of text.matchAll(re)) {
      const ts = Date.parse(match[1] ?? "");
      if (!Number.isFinite(ts) || ts <= nowMs) continue;
      const deltaSec = Math.ceil((ts - nowMs) / 1000);
      if (deltaSec > 0) return deltaSec;
    }
  }

  return undefined;
}

/**
 * Classifies a Google/ACP 429 or quota error into `unavailable` (zero-quota/tier-restricted model),
 * `allowance` (quota/usage-limit exhaustion or long reset window), or `burst` (short rate limit).
 */
export function classifyQuotaError(text: string, nowMs = Date.now()): QuotaErrorClassification {
  const normalized = typeof text === "string" ? text : "";
  const retrySeconds = parseQuotaRetrySeconds(normalized, nowMs);
  const withRetry = (kind: QuotaErrorKind): QuotaErrorClassification =>
    retrySeconds !== undefined ? { kind, retrySeconds } : { kind };

  if (QUOTA_UNAVAILABLE_PATTERN.test(normalized)) return withRetry("unavailable");
  if (retrySeconds !== undefined && retrySeconds >= LONG_RETRY_ALLOWANCE_THRESHOLD_SEC) return withRetry("allowance");
  if (QUOTA_LONG_ALLOWANCE_PATTERN.test(normalized)) return withRetry("allowance");
  if (QUOTA_BURST_PATTERN.test(normalized)) return withRetry("burst");
  if (QUOTA_GENERIC_ALLOWANCE_PATTERN.test(normalized)) return withRetry("allowance");
  return withRetry("burst");
}

/** Formats a cooldown or quota reset duration in seconds into a concise human-readable string (e.g. `60s`, `45m`, `5h 18m`, `1d 2h`). */
export function formatCooldownDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0s";
  const total = Math.ceil(seconds);
  if (total <= 60) return `${total}s`;
  if (total < 3_600) {
    const mins = Math.floor(total / 60);
    const secs = total % 60;
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  }
  if (total < 86_400) {
    const hours = Math.floor(total / 3_600);
    const mins = Math.floor((total % 3_600) / 60);
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}

const MAX_EMBEDDED_TEXT_BYTES = 64 * 1024;
const MAX_EMBEDDED_PDF_BASE64_CHARS = 14_000_000;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

function fileDataToBase64(data: unknown): string | undefined {
  if (data instanceof Uint8Array) return Buffer.from(data).toString("base64");
  if (typeof data !== "string" || !data) return undefined;
  if (data.startsWith("data:")) {
    const payload = /^data:[^;]+;base64,(.*)$/s.exec(data)?.[1];
    return payload && payload.length % 4 === 0 && !/\s/.test(payload) && BASE64_PATTERN.test(payload) ? payload : undefined;
  }
  if (data.length >= 32 && data.length % 4 === 0 && !/[\s:\\]|^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(data)) {
    if (data.startsWith("/") && !data.startsWith("/9j/")) return undefined;
    if (BASE64_PATTERN.test(data)) return data;
  }
  return undefined;
}

function localPathToFileUri(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /\r|\n/.test(trimmed) || trimmed.startsWith("data:") || trimmed.includes("://")) return undefined;
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) return pathToFileURL(path.win32.normalize(trimmed)).href;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//") && !trimmed.startsWith("/9j/")) {
    return process.platform !== "win32" ? pathToFileURL(trimmed).href : `file://${encodeURI(trimmed)}`;
  }
  return undefined;
}

function isTextLikeMediaType(mediaType: unknown): boolean {
  if (typeof mediaType !== "string") return false;
  const mime = mediaType.split(";")[0]?.trim().toLowerCase() ?? "";
  return (
    mime.startsWith("text/") ||
    mime.endsWith("+json") ||
    mime.endsWith("+xml") ||
    /^application\/(?:json|xml|(?:x-)?yaml|javascript|typescript)$/.test(mime)
  );
}

function fileDataToText(data: unknown): string | undefined {
  if (data instanceof Uint8Array) {
    const text = Buffer.from(data.subarray(0, MAX_EMBEDDED_TEXT_BYTES)).toString("utf8");
    return text || undefined;
  }
  if (typeof data !== "string" || !data) return undefined;
  if (data.startsWith("data:")) {
    const b64 = /^data:[^;]+;base64,(.*)$/s.exec(data)?.[1];
    if (b64) {
      return Buffer.from(b64, "base64").subarray(0, MAX_EMBEDDED_TEXT_BYTES).toString("utf8") || undefined;
    }
    const comma = data.indexOf(",");
    return comma !== -1 ? data.slice(comma + 1, comma + 1 + MAX_EMBEDDED_TEXT_BYTES) || undefined : undefined;
  }
  return data.slice(0, MAX_EMBEDDED_TEXT_BYTES);
}

/** Returns the trailing contiguous non-system user messages from a prompt array. */
export function extractTrailingUserMessages(prompt: readonly any[]): any[] {
  const nonSystem = prompt.filter((m) => m?.role !== "system");
  let idx = nonSystem.length;
  while (idx > 0 && nonSystem[idx - 1]?.role === "user") idx--;
  return nonSystem.slice(idx);
}

/** Caps oversized `<background-result kind="subagent">` blocks while preserving child session pointers. */
export function capSubagentBackgroundResults(text: string, maxBytes = DEFAULT_BACKGROUND_RESULT_MAX_BYTES): string {
  if (!text.includes("<background-result")) return text;
  const re = /<background-result\b([^>]*)>([\s\S]*?)<\/background-result>/g;
  return text.replace(re, (full, attrText: string, body: string) => {
    const kindMatch = /\bkind\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(attrText);
    const kind = (kindMatch?.[1] ?? kindMatch?.[2] ?? "").trim();
    if (kind !== "subagent") return full;
    if (Buffer.byteLength(body, "utf8") <= maxBytes) return full;
    const idMatch = /\bsessionID\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(attrText);
    const sessionID = (idMatch?.[1] ?? idMatch?.[2] ?? "").trim();
    const footer = `\n... [truncated to ${maxBytes} bytes; full output remains in OpenCode child session ${sessionID || "unknown"}]\n`;
    const footerBytes = Buffer.byteLength(footer, "utf8");
    const budget = Math.max(0, maxBytes - footerBytes);
    let trimmed = Buffer.from(body, "utf8").subarray(0, budget).toString("utf8");
    while (Buffer.byteLength(trimmed, "utf8") > budget) trimmed = trimmed.slice(0, -1);
    trimmed = trimmed.replace(/\uFFFD+$/u, "");
    return `<background-result${attrText}>${trimmed}${footer}</background-result>`;
  });
}

/** Extracts trailing user messages' text, images, and optional embedded resources; excludes system/prior turns. */
export function buildThinPromptBlocks(
  prompt: readonly any[],
  options?: { readonly embeddedContext?: boolean; readonly image?: boolean },
): AcpContentBlock[] {
  const allowEmbedded = options?.embeddedContext !== false;
  const allowImage = options?.image !== false;
  const blocks: AcpContentBlock[] = [];
  for (const userMsg of extractTrailingUserMessages(prompt)) {
    if (!Array.isArray(userMsg?.content)) continue;
    for (const part of userMsg.content) {
      if (part?.type === "text" && typeof part.text === "string" && part.text.length > 0) {
        blocks.push({ type: "text", text: capSubagentBackgroundResults(part.text) });
        continue;
      }
      if (part?.type !== "file") continue;
      const b64 = fileDataToBase64(part.data);
      const rawMime = typeof part.mediaType === "string" ? part.mediaType.split(";")[0]?.trim().toLowerCase() ?? "" : "";
      const rawUri =
        typeof part.data === "string" && part.data.startsWith("file://")
          ? part.data
          : typeof part.url === "string" && part.url.startsWith("file://")
            ? part.url
            : localPathToFileUri(part.data) ?? localPathToFileUri(part.url);
      if (allowImage && typeof part.mediaType === "string" && part.mediaType.startsWith("image/") && b64) {
        blocks.push({ type: "image", data: b64, mimeType: part.mediaType });
      } else if (allowEmbedded && rawUri) {
        blocks.push({
          type: "resource_link",
          uri: rawUri,
          ...(typeof part.filename === "string" ? { name: part.filename } : {}),
          ...(typeof part.mediaType === "string" ? { mimeType: part.mediaType } : {}),
        });
      } else if (allowEmbedded && rawMime === "application/pdf" && b64 && b64.length <= MAX_EMBEDDED_PDF_BASE64_CHARS) {
        blocks.push({
          type: "resource",
          resource: { uri: `file:///${encodeURIComponent(String(part.filename ?? "document.pdf"))}`, mimeType: "application/pdf", blob: b64 },
        });
      } else if (allowEmbedded && isTextLikeMediaType(part.mediaType)) {
        const text = fileDataToText(part.data);
        if (text) {
          blocks.push({
            type: "resource",
            resource: { uri: `file:///${encodeURIComponent(String(part.filename ?? "attachment"))}`, mimeType: part.mediaType, text },
          });
          continue;
        }
        blocks.push({ type: "text", text: `[Attached file: ${part.filename ?? "file"} (${part.mediaType ?? "unknown"})]` });
      } else {
        blocks.push({ type: "text", text: `[Attached file: ${part.filename ?? "file"} (${part.mediaType ?? "unknown"})]` });
      }
    }
  }
  return blocks.length > 0 ? blocks : [{ type: "text", text: "Continue." }];
}

const hasAcpMeta = (obj: any): boolean => {
  if (!obj || typeof obj !== "object") return false;
  for (const bag of [obj.providerMetadata, obj.providerOptions, obj.metadata, obj.native]) {
    if (!bag || typeof bag !== "object") continue;
    if (ACP_PROVIDER_ID in bag || bag.acp === true) return true;
  }
  return obj.model?.providerID === ACP_PROVIDER_ID || obj.providerID === ACP_PROVIDER_ID;
};

const hasAcpMarker = (msg: any): boolean =>
  msg?.role === "assistant" && (hasAcpMeta(msg) || (Array.isArray(msg.content) && msg.content.some(hasAcpMeta)));

const isLocalStatusMeta = (holder: any): boolean =>
  Boolean(
    holder &&
      typeof holder === "object" &&
      (holder[ACP_PROVIDER_ID]?.localStatus === true ||
        (holder.providerMetadata?.[ACP_PROVIDER_ID] ?? holder.providerOptions?.[ACP_PROVIDER_ID] ?? holder.metadata?.[ACP_PROVIDER_ID])?.localStatus === true),
  );

const isLocalStatusMessage = (msg: any): boolean =>
  isLocalStatusMeta(msg) ||
  (Array.isArray(msg?.content) && msg.content.some((p: any) => isLocalStatusMeta(p) || (p?.type === "compaction" && p?.provider === ACP_PROVIDER_ID)));

/** Returns true if any non-local assistant message in the prompt was produced by another provider. */
export const hasNonAcpAssistantHistory = (prompt: readonly any[]): boolean =>
  prompt.some(
    (msg) => msg?.role === "assistant" && Array.isArray(msg.content) && msg.content.length > 0 && !isLocalStatusMessage(msg) && !hasAcpMarker(msg),
  );

/** Returns all non-system messages prior to the trailing contiguous user messages. */
export function extractPriorPromptMessages(prompt: readonly any[]): any[] {
  const nonSystem = prompt.filter((m) => m?.role !== "system");
  return nonSystem.slice(0, nonSystem.length - extractTrailingUserMessages(nonSystem).length);
}

/** Slices only the trailing external-provider turns from prior prompt history. */
export function sliceDeltaMessages(priorPrompt: readonly any[], trailingExternalAssistantCount: number): any[] {
  if (trailingExternalAssistantCount <= 0) return [];
  const indices: number[] = [];
  priorPrompt.forEach((msg, i) => {
    if (msg?.role === "assistant" && Array.isArray(msg.content) && msg.content.length > 0 && !isLocalStatusMessage(msg)) {
      indices.push(i);
    }
  });
  if (indices.length === 0) return [];
  let startIdx = indices[Math.max(0, indices.length - trailingExternalAssistantCount)];
  while (startIdx > 0 && priorPrompt[startIdx - 1]?.role === "user") startIdx--;
  return priorPrompt.slice(startIdx);
}

function canonicalJsonInner(value: unknown, seen: Set<object>): string | undefined {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null";
  if (typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "bigint") return JSON.stringify(String(value));
  if (typeof value === "undefined" || typeof value === "function" || typeof value === "symbol") return undefined;
  if (value instanceof URL) return JSON.stringify(value.href);
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (value instanceof Uint8Array) return JSON.stringify(Buffer.from(value).toString("base64"));
  if (value instanceof ArrayBuffer) return JSON.stringify(Buffer.from(new Uint8Array(value)).toString("base64"));
  if (typeof value !== "object") return undefined;
  if (seen.has(value)) return JSON.stringify("[Circular]");
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => canonicalJsonInner(item, seen) ?? "null").join(",")}]`;
    }
    const keys = Object.keys(value).sort();
    const entries: string[] = [];
    for (const key of keys) {
      const encoded = canonicalJsonInner((value as Record<string, unknown>)[key], seen);
      if (encoded !== undefined) entries.push(`${JSON.stringify(key)}:${encoded}`);
    }
    return `{${entries.join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

/** Serializes a value as deterministic JSON with sorted object keys. */
export function canonicalJson(value: unknown): string {
  return canonicalJsonInner(value, new Set()) ?? "null";
}

/** Returns the SHA-256 hex digest of the canonical JSON encoding of a value. */
export function sha256Hex(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function stripProviderOptions(value: unknown, seen: Set<object> = new Set()): unknown {
  if (Array.isArray(value)) {
    if (seen.has(value)) return value;
    seen.add(value);
    try {
      return value.map((item) => stripProviderOptions(item, seen));
    } finally {
      seen.delete(value);
    }
  }
  if (value && typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    if (seen.has(value)) return value;
    seen.add(value);
    try {
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
        if (key !== "providerOptions") out[key] = stripProviderOptions(val, seen);
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return value;
}

function normalizeFileData(data: unknown): unknown {
  if (data instanceof URL) return data.href;
  if (data instanceof Uint8Array) return Buffer.from(data).toString("base64");
  if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data)).toString("base64");
  return data ?? null;
}

/** Returns the visible, hashable parts of a prompt message. */
export function visibleMessageParts(msg: any): unknown[] {
  if (!msg || typeof msg !== "object") return [];
  if (typeof msg.content === "string") return msg.content ? [{ type: "text", text: msg.content }] : [];
  if (!Array.isArray(msg.content)) return [];
  const out: unknown[] = [];
  let textBuffer = "";
  const flushText = (): void => {
    if (textBuffer) {
      out.push({ type: "text", text: textBuffer });
      textBuffer = "";
    }
  };
  for (const part of msg.content) {
    if (typeof part === "string") {
      textBuffer += part;
      continue;
    }
    if (!part || typeof part !== "object") continue;
    switch (part.type) {
      case "reasoning":
        continue;
      case "text":
        if (typeof part.text === "string") textBuffer += part.text;
        else if (typeof part.content === "string") textBuffer += part.content;
        continue;
      case "file":
      case "image":
        flushText();
        out.push({
          type: "file",
          mediaType: part.mediaType ?? part.mimeType ?? null,
          filename: part.filename ?? null,
          data: normalizeFileData(part.data ?? part.file ?? part.url ?? part.source),
        });
        continue;
      case "tool-call":
        flushText();
        out.push({
          type: "tool-call",
          id: part.toolCallId ?? part.id ?? null,
          name: part.toolName ?? part.name ?? null,
          input: part.input ?? part.args ?? part.arguments ?? null,
        });
        continue;
      case "tool-result":
        flushText();
        out.push({
          type: "tool-result",
          id: part.toolCallId ?? part.id ?? null,
          name: part.toolName ?? part.name ?? null,
          output: stripProviderOptions(part.output ?? part.result ?? null),
        });
        continue;
      default:
        continue;
    }
  }
  flushText();
  return out;
}

/** Returns true for an OpenCode tool-media attachment user message. */
export function isToolMediaMessage(msg: any): boolean {
  if (!msg || msg.role !== "user" || !Array.isArray(msg.content) || msg.content.length < 2) return false;
  const first = msg.content[0];
  if (!first || first.type !== "text" || typeof first.text !== "string") return false;
  if (!first.text.trim().startsWith("Attached media from tool result:")) return false;
  return msg.content.slice(1).every((part: any) => part?.type === "file");
}

function groupHash(role: HistoryCheckpoint["role"], members: readonly unknown[]): string {
  const sorted = [...members].sort((a, b) => {
    const left = canonicalJson(a);
    const right = canonicalJson(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  return sha256Hex({ role, members: sorted });
}

/** Fingerprints a prompt into ordered history groups, using prefix checkpoints to preserve user boundaries. */
export function fingerprintPromptGroups(prompt: readonly any[], prefix: readonly HistoryCheckpoint[] = []): HistoryGroup[] {
  interface MutableGroup {
    hash: string;
    role: HistoryCheckpoint["role"];
    start: number;
    end: number;
    members: unknown[][];
  }
  const groups: MutableGroup[] = [];
  const isSkipped = (msg: any): boolean =>
    !msg ||
    typeof msg !== "object" ||
    msg.role === "system" ||
    (msg.role !== "user" && msg.role !== "assistant" && msg.role !== "tool") ||
    isLocalStatusMessage(msg);
  let i = 0;
  while (i < prompt.length) {
    const msg = prompt[i] as any;
    if (isSkipped(msg)) {
      i++;
      continue;
    }
    const parts = visibleMessageParts(msg);
    if (parts.length === 0) {
      i++;
      continue;
    }
    const role = msg.role as HistoryCheckpoint["role"];
    if (role === "user" && isToolMediaMessage(msg) && groups.length > 0 && groups[groups.length - 1].role === "tool") {
      const group = groups[groups.length - 1];
      group.members.push(parts.filter((part: any) => part?.type === "file"));
      group.end = i + 1;
      group.hash = groupHash(group.role, group.members);
      i++;
      continue;
    }
    if (role === "user") {
      const start = i;
      const members: unknown[][] = [];
      let end = i + 1;
      let hash = "";
      while (i < prompt.length) {
        const current = prompt[i] as any;
        if (isSkipped(current)) {
          i++;
          continue;
        }
        if (current.role !== "user") break;
        if (members.length > 0 && isToolMediaMessage(current)) break;
        const currentParts = visibleMessageParts(current);
        if (currentParts.length === 0) {
          i++;
          continue;
        }
        members.push(currentParts);
        end = i + 1;
        i++;
        hash = groupHash("user", members);
        const expected = prefix[groups.length];
        if (expected && expected.role === "user" && expected.hash === hash) break;
      }
      groups.push({ hash: hash || groupHash("user", members), role: "user", start, end, members });
      continue;
    }
    groups.push({ hash: groupHash(role, [parts]), role, start: i, end: i + 1, members: [parts] });
    i++;
  }
  return groups.map(({ hash, role, start, end }) => ({ hash, role, start, end }));
}

/** Reports whether any `tool-call` part in the prompt slice has no matching `tool-result`. */
export function hasUnmatchedToolCall(messages: readonly any[]): boolean {
  const pending = new Set<string>();
  for (const msg of messages) {
    if (!Array.isArray(msg?.content)) continue;
    for (const part of msg.content) {
      if (part?.type === "tool-call" && typeof part.toolCallId === "string") pending.add(part.toolCallId);
      else if (part?.type === "tool-result" && typeof part.toolCallId === "string") pending.delete(part.toolCallId);
    }
  }
  return pending.size > 0;
}

const hasToolCallPart = (msg: any): boolean =>
  Array.isArray(msg?.content) && msg.content.some((part: any) => part?.type === "tool-call");

/** Decides whether live ACP history matches persisted checkpoints or needs delta catch-up. */
export function decideHistorySync(
  priorPrompt: readonly any[],
  saved: readonly HistoryCheckpoint[],
  options?: { readonly interrupted?: boolean },
): HistorySyncDecision {
  if (!Array.isArray(saved) || saved.length === 0) return { kind: "untracked" };
  const priorGroups = fingerprintPromptGroups(priorPrompt, saved);
  if (priorGroups.length < saved.length) return { kind: "changed" };
  for (let idx = 0; idx < saved.length; idx++) {
    if (priorGroups[idx].hash !== saved[idx].hash || priorGroups[idx].role !== saved[idx].role) return { kind: "changed" };
  }
  const matchedEnd = priorGroups[saved.length - 1]?.end ?? 0;
  if (matchedEnd > 0 && hasUnmatchedToolCall(priorPrompt.slice(0, matchedEnd))) return { kind: "changed" };
  const interrupted = options?.interrupted === true;
  let idx = saved.length;
  while (idx < priorGroups.length && priorGroups[idx].role === "assistant") {
    const slice = priorPrompt.slice(priorGroups[idx].start, priorGroups[idx].end);
    const nonLocal = slice.filter((msg: any) => !isLocalStatusMessage(msg));
    if (interrupted) {
      if (nonLocal.some(hasToolCallPart)) return { kind: "changed" };
      idx++;
      continue;
    }
    if (!nonLocal.every((msg: any) => hasAcpMarker(msg))) break;
    idx++;
  }
  if (idx >= priorGroups.length) {
    return hasUnmatchedToolCall(priorPrompt) ? { kind: "changed" } : { kind: "continue" };
  }
  return { kind: "catch-up", deltaStart: priorGroups[idx].start };
}

function extractPlainTextFromHandoffMessage(msg: any): string {
  if (!msg || (msg.role !== "user" && msg.role !== "assistant") || isLocalStatusMessage(msg)) return "";
  if (typeof msg.content === "string") return scrubSecrets(msg.content).trim();
  if (!Array.isArray(msg.content)) return "";
  const chunks: string[] = [];
  for (const part of msg.content) {
    if (part?.type === "text" && typeof part.text === "string" && part.text) chunks.push(part.text);
    else if (msg.role === "user" && part?.type === "file") chunks.push(`[Attached file: ${String(part.filename ?? "file")}]`);
  }
  return scrubSecrets(chunks.join("\n")).trim();
}

function truncateHandoffEntry(text: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  if (text.length <= maxLen) return text;
  const suffix = "... [truncated]";
  return maxLen <= suffix.length ? text.slice(0, maxLen) : `${text.slice(0, maxLen - suffix.length)}${suffix}`;
}

function fitTailEntries(entries: readonly string[], startBound: number, budget: number): { tail: string[]; omitted: boolean } {
  const tail: string[] = [];
  let tailLen = 0;
  let firstIdx = entries.length;
  for (let i = entries.length - 1; i >= startBound; i--) {
    const addLen = (tail.length > 0 ? 1 : 0) + entries[i].length;
    if (tailLen + addLen <= budget) {
      tail.unshift(entries[i]);
      tailLen += addLen;
      firstIdx = i;
    } else {
      if (tail.length === 0) {
        tail.unshift(truncateHandoffEntry(entries[i], budget));
        firstIdx = i;
      }
      break;
    }
  }
  return { tail, omitted: firstIdx > startBound };
}

/** Formats prior user and assistant text turns into a capped plain-text ACP handoff block. */
export function buildPlainTextHandoffBlock(
  messages: readonly any[],
  options: { readonly mode: "delta" | "full"; readonly maxChars?: number },
): AcpContentBlock | undefined {
  const entries = messages
    .map((m) => {
      const text = extractPlainTextFromHandoffMessage(m);
      return text ? `[${m.role === "user" ? "Historical user" : "Historical assistant"}]: ${text}` : "";
    })
    .filter(Boolean);
  if (entries.length === 0) return undefined;

  const isDelta = options.mode === "delta";
  const header = isDelta
    ? "[Context from external-provider turns since your last Antigravity reply (plain text only)]"
    : "[Conversation handoff from earlier turns in this OpenCode session (plain text only)]";
  const footer = isDelta ? "[End external-provider context]" : "[End conversation handoff]";
  const maxChars = Math.max(header.length + footer.length + 32, Math.floor(options.maxChars ?? DEFAULT_HANDOFF_MAX_CHARS));
  const bodyBudget = maxChars - (header.length + footer.length + 2);
  const fullBody = entries.join("\n");

  let body: string;
  if (fullBody.length <= bodyBudget) {
    body = fullBody;
  } else if (entries.length === 1) {
    body = truncateHandoffEntry(entries[0], bodyBudget);
  } else if (isDelta) {
    const marker = "[... earlier external turns omitted to stay within handoff budget ...]";
    const tailBudget = bodyBudget - marker.length - 1;
    if (tailBudget <= 20) body = truncateHandoffEntry(entries[entries.length - 1], bodyBudget);
    else {
      const { tail, omitted } = fitTailEntries(entries, 0, tailBudget);
      body = (omitted ? [marker, ...tail] : tail).join("\n");
    }
  } else {
    const marker = "[... earlier turns omitted to stay within handoff budget ...]";
    const head = truncateHandoffEntry(entries[0], Math.max(1, Math.floor(bodyBudget * 0.25)));
    const tailBudget = bodyBudget - head.length - marker.length - 2;
    if (tailBudget <= 20) body = truncateHandoffEntry(entries[entries.length - 1], bodyBudget);
    else {
      const { tail, omitted } = fitTailEntries(entries, 1, tailBudget);
      body = (omitted ? [head, marker, ...tail] : [head, ...tail]).join("\n");
    }
  }
  return { type: "text", text: `${header}\n${body}\n${footer}` };
}

function mergeAdjacentTextParts(parts: any[]): any[] {
  const out: any[] = [];
  for (const part of parts) {
    const prev = out[out.length - 1];
    if (part?.type === "text" && prev?.type === "text" && !part.providerMetadata && !prev.providerMetadata) {
      out[out.length - 1] = { ...prev, text: `${prev.text}\n${part.text}` };
    } else {
      out.push(part);
    }
  }
  return out;
}

function stringifyCompact(value: unknown, maxLen = 2000): string {
  const raw = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  return raw.length <= maxLen ? raw : `${raw.slice(0, maxLen)}\n... [truncated ${raw.length - maxLen} chars]`;
}

function summarizeToolResultValue(result: any): string {
  if (!result || typeof result !== "object") return stringifyCompact(result);
  if (result.type === "content" && Array.isArray(result.value)) {
    return result.value
      .map((item: any) => (item?.type === "text" ? String(item.text ?? "") : `[file ${item?.mime ?? ""} ${item?.name ?? ""}]`))
      .join("\n");
  }
  return stringifyCompact("value" in result ? result.value : result, 6000);
}

/** Rewrites compaction, effort, and provider media ref parts before OpenCode serializes history for ACP. */
export function sanitizeForAcpModel(messages: any[]): void {
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!Array.isArray(msg?.content)) continue;
    let changed = false;
    const nextContent: any[] = [];
    for (const part of msg.content) {
      if (!part || typeof part !== "object") {
        nextContent.push(part);
      } else if (part.type === "compaction") {
        changed = true;
        const local = part.provider === ACP_PROVIDER_ID || isLocalStatusMeta(msg);
        nextContent.push({
          type: "text",
          text: part.text ? `[Prior conversation summary]\n${String(part.text)}` : "[Prior conversation checkpoint]",
          ...(local ? { providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } } } : {}),
        });
      } else if (part.type === "effort") {
        changed = true;
      } else if (part.type === "media" && part.media?.source?.type === "ref") {
        changed = true;
        nextContent.push({ type: "text", text: `[Provider media ref ${String(part.media.source.provider ?? "")}:${String(part.media.source.id ?? "")}]` });
      } else {
        nextContent.push(part);
      }
    }
    if (changed) {
      const merged = mergeAdjacentTextParts(nextContent);
      messages[i] = msg.role === "assistant" && merged.length === 0 ? { ...msg, content: [{ type: "text", text: "[Prior assistant step]" }] } : { ...msg, content: merged };
    }
  }
}

/** Rewrites Antigravity providerExecuted tool parts into plain text when switching to a non-ACP model. */
export function sanitizeForNonAcpModel(messages: any[]): void {
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    const msgIsAcp = hasAcpMeta(msg) || msg.content.some(hasAcpMeta);
    const embeddedResultIds = new Set<string>();
    for (const p of msg.content) {
      if (p?.type === "tool-result" && typeof p.toolCallId === "string") embeddedResultIds.add(p.toolCallId);
    }
    const rewrittenCallIds = new Set<string>();
    let changed = false;
    const nextContent: any[] = [];
    for (const part of msg.content) {
      if (!part || typeof part !== "object") {
        nextContent.push(part);
        continue;
      }
      const toolName = String(part.toolName ?? part.name ?? "tool");
      const callId = typeof part.toolCallId === "string" ? part.toolCallId : undefined;
      const isAcpToolCall =
        part.type === "tool-call" &&
        (part.providerExecuted === true || Boolean(callId && embeddedResultIds.has(callId))) &&
        (hasAcpMeta(part) || msgIsAcp || toolName.startsWith("acp_") || Boolean(callId && embeddedResultIds.has(callId)));
      const isAcpToolResult =
        part.type === "tool-result" &&
        (hasAcpMeta(part) || msgIsAcp || toolName.startsWith("acp_") || Boolean(callId && rewrittenCallIds.has(callId)) || part.providerExecuted === true || embeddedResultIds.size > 0);
      if (isAcpToolCall) {
        changed = true;
        if (callId) rewrittenCallIds.add(callId);
        nextContent.push({
          type: "text",
          text: scrubSecrets(`[Antigravity tool call \`${toolName}\`: ${stringifyCompact(part.input ?? part.args, 1200)}]`),
        });
      } else if (isAcpToolResult) {
        changed = true;
        nextContent.push({
          type: "text",
          text: scrubSecrets(`[Antigravity tool \`${toolName}\` result: ${summarizeToolResultValue(part.result ?? part.output ?? part.content)}]`),
        });
      } else {
        nextContent.push(part);
      }
    }
    if (changed) {
      const merged = mergeAdjacentTextParts(nextContent);
      messages[i] = merged.length > 0 ? { ...msg, content: merged } : { ...msg, content: [{ type: "text", text: "[Antigravity turn completed]" }] };
    }
  }
}

/** Extracts a concise candidate string from an OpenCode `<conversation>` title-regeneration block. */
function extractConversationTitleSource(body: string): string {
  const normalized = body.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return "";
  const origMatch = /(?:^|\n)\s*Original request:\s*([\s\S]*?)(?=\n\s*Recent conversation:|$)/i.exec(normalized);
  if (origMatch) {
    const orig = origMatch[1].replace(/\s+/g, " ").trim();
    if (orig) return orig;
  }
  const recentMatch = /(?:^|\n)\s*Recent conversation:\s*([\s\S]*)$/i.exec(normalized);
  const recentBody = recentMatch ? recentMatch[1] : normalized;
  const userTurnMatch = /(?:^|\n)\s*User:\s*([^\n]+)/i.exec(recentBody);
  if (userTurnMatch) {
    const firstUser = userTurnMatch[1].replace(/\s+/g, " ").trim();
    if (firstUser) return firstUser;
  }
  return recentBody.replace(/^(?:User|Assistant):\s*/i, "").replace(/\s+/g, " ").trim();
}

/** Derives a short session title locally from the first user message or `<conversation>` prompt without calling `agy`. */
export function summarizeTitleFromMessages(messages: readonly any[]): string | undefined {
  for (const msg of messages) {
    if (msg?.role !== "user") continue;
    let text =
      typeof msg.content === "string"
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content.filter((p: any) => p?.type === "text" && typeof p.text === "string").map((p: any) => p.text).join(" ")
          : "";
    if (!text) continue;
    const msgIdx = text.search(/<message>/i);
    const convIdx = text.search(/<conversation>/i);
    const isConversationPrompt =
      /^\s*Here is the conversation so far:/i.test(text) ||
      (convIdx !== -1 && !/^\s*Here is the first message of the conversation:/i.test(text) && (msgIdx === -1 || convIdx < msgIdx));
    if (isConversationPrompt) {
      const wrappedConv = /<conversation>([\s\S]*?)<\/conversation>/i.exec(text);
      const convBody = wrappedConv
        ? wrappedConv[1]
        : text.replace(/^\s*Here is the conversation so far:\s*(?:<conversation>\s*)?/i, "").replace(/<\/conversation>\s*$/i, "");
      text = extractConversationTitleSource(convBody);
    } else {
      const wrapped = /<message>([\s\S]*?)<\/message>/i.exec(text);
      text = wrapped
        ? wrapped[1]
        : text.replace(/^\s*Here is the first message of the conversation:\s*(?:<message>\s*)?/i, "").replace(/<\/message>\s*$/i, "");
    }
    text = text.replace(/\s+/g, " ").trim();
    if (text) {
      if (text.length <= 60) return text;
      const slice = text.slice(0, 57);
      const lastSpace = slice.lastIndexOf(" ");
      const head = (lastSpace >= 24 ? slice.slice(0, lastSpace) : slice).replace(/[\s,.;:!?-]+$/, "");
      return `${head || slice.trimEnd()}...`;
    }
  }
  return undefined;
}
