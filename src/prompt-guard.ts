import { createHash } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { AcpContentBlock } from "./acp-client.js";
import { scrubSecrets, trimUtf8, truncateMiddleUtf8 } from "./security.mjs";

export const ACP_PROVIDER_ID = "agy-client";
export const PLUGIN_ID = "opencode-agy-client";
export const PLUGIN_VERSION = "0.12.7";
export const DEFAULT_HANDOFF_MAX_CHARS = 64_000;
export const FULL_HANDOFF_MAX_CHARS = 128_000;
export const MAX_ACP_PROMPT_BYTES = 131_072;
const DEFAULT_BACKGROUND_RESULT_MAX_BYTES = 32_768;

export const API_ERROR_ABORT_PATTERN =
  /API error \(attempt \d+\)|RESOURCE_EXHAUSTED|Individual quota reached|(?:5-hour\s+(?:third-party\s+)?)?usage limit reached|disabled in this account for violation of Terms of Service|\(code 429\)|\(code 403\)|PERMISSION_DENIED/i;
export const ACP_STREAM_API_ERROR_NOTICE_PATTERN =
  /^\s*(?:⚠\uFE0F?\s*)?(?:API error \(attempt \d+\)|RESOURCE_EXHAUSTED\b|Individual quota reached|(?:5-hour\s+(?:third-party\s+)?)?usage limit reached|[^\n]*disabled in this account for violation of Terms of Service|Error:\s*(?:API error|.*(?:RESOURCE_EXHAUSTED|PERMISSION_DENIED|\(code (?:403|429)\)|Individual quota reached|(?:5-hour\s+(?:third-party\s+)?)?usage limit reached|disabled in this account for violation of Terms of Service)))/i;
const ACP_STREAM_WARNING_RATE_LIMIT_PATTERN =
  /^\s*⚠\uFE0F?\s*(?:API error \(attempt \d+\):[^\n]*|RESOURCE_EXHAUSTED\s*\(code 429\)[^\n]*|(?:5-hour\s+(?:third-party\s+)?)?usage limit reached[^\n]*|[^\n]*disabled in this account for violation of Terms of Service[^\n]*)\s*$/i;
export function isAcpStreamApiErrorNotice(
  text: string,
  opts: { readonly hasStreamedContent: boolean; readonly hasVisibleTextInOpenBlock: boolean },
): boolean {
  if (typeof text !== "string" || !text || /`\s*$/.test(text)) return false;
  if (!opts.hasStreamedContent && ACP_STREAM_API_ERROR_NOTICE_PATTERN.test(text)) return true;
  if (!opts.hasVisibleTextInOpenBlock && ACP_STREAM_WARNING_RATE_LIMIT_PATTERN.test(text)) return true;
  return false;
}
export const ACP_STREAM_UNKNOWN_MODEL_KEY_PATTERN = /^\s*⚠\uFE0F?\s*failed to construct executor:\s*unknown model key\b/i;
export const ACP_UNKNOWN_MODEL_KEY_HINT =
  "Antigravity could not find the model for this session. Run `/agy-refresh` and send your message again. OpenCode keeps your chat history. If this error repeats, switch models or update `agy`.";

export type QuotaBucket = "claude-gpt" | "gemini" | "other";
export interface HistoryCheckpoint { readonly hash: string; readonly role: "user" | "assistant" | "tool"; }
interface HistoryGroup extends HistoryCheckpoint { readonly start: number; readonly end: number; }
type HistorySyncDecision = { readonly kind: "untracked" | "continue" | "changed" } | { readonly kind: "catch-up"; readonly deltaStart: number };

export const defaultContextLimitForModel = (modelID: string): number => ((modelID ?? "").toLowerCase().includes("claude") ? 1_000_000 : 1_048_576);
const TOS_DISABLED_PATTERN = /disabled in this account for violation of Terms of Service/i, ORCHESTRATOR_MODEL_RE = /orchestrator/i, GLOBAL_BREAKER_RE = /\(code 403\)|PERMISSION_DENIED/i;
const QUOTA_FAILURE_RE = /\(code 429\)|\b429\b|RESOURCE_EXHAUSTED|NON_RETRYABLE_QUOTA_EXCEEDED|quota[\s_-]*(?:exceeded|exhausted|reached|unavailable)|rate[\s_-]*limit|too\s+many\s+requests|usage\s+limit\s+reached|throttl/i, AUTH_FAILURE_RE = /\b401\b|unauthenticated|unauthorized|invalid\s+(?:gemini\s+)?api\s+key|api[_-]?key[_-]?invalid|gemini_api_key|api\s+key\s+(?:is\s+)?(?:missing|invalid|required)|authentication\s+(?:failed|error|required)|authentication_error|invalid\s+credentials|credentials?\s+(?:expired|invalid)|token\s+(?:expired|invalid)|expired\s+(?:token|credentials|login|session|authentication)|not\s+logged\s+in|login\s+(?:required|expired)|sign[\s-]?in\s+(?:required|again)|please\s+(?:sign|log)\s+in|run\s+\/logout\s+to\s+sign\s+in|sign\s+in\s+with\s+another\s+account|(?:gemini[_\s-]?)?api[_\s-]?key[^\n]{0,40}?\b(?:missing|unset|not\s+set|not\s+configured|required)\b|missing\s+(?:required\s+)?(?:gemini[_\s-]?)?api[_\s-]?key/i;
export const isTosDisabledError = (message: string): boolean => TOS_DISABLED_PATTERN.test(message);
export const isGlobalBreakerError = (message: string): boolean => GLOBAL_BREAKER_RE.test(message) || isTosDisabledError(message);
export const isQuotaFailureError = (message: string): boolean => typeof message === "string" && QUOTA_FAILURE_RE.test(message);
/** Identifies 401 authentication and expired-login failures while excluding quota and rate-limit errors. */
export const isAuthFailureText = (message: string): boolean => typeof message === "string" && !isQuotaFailureError(message) && AUTH_FAILURE_RE.test(message);
export const isOrchestratorModel = (modelID?: string): boolean => typeof modelID === "string" && ORCHESTRATOR_MODEL_RE.test(modelID);
export function quotaBucketForModel(modelID: string): QuotaBucket {
  const id = (modelID ?? "").toLowerCase();
  return id.includes("claude") || id.includes("gpt") ? "claude-gpt" : id.includes("gemini") || isOrchestratorModel(id) ? "gemini" : "other";
}

export type QuotaErrorKind = "unavailable" | "allowance" | "burst";
export interface QuotaErrorClassification { readonly kind: QuotaErrorKind; readonly retrySeconds?: number; }

const DURATION_UNIT_SECONDS: Readonly<Record<string, { readonly scale: number; readonly group: string }>> = {
  day: { scale: 86_400, group: "d" }, days: { scale: 86_400, group: "d" }, d: { scale: 86_400, group: "d" },
  hr: { scale: 3_600, group: "h" }, hrs: { scale: 3_600, group: "h" }, hour: { scale: 3_600, group: "h" }, hours: { scale: 3_600, group: "h" }, h: { scale: 3_600, group: "h" },
  min: { scale: 60, group: "m" }, mins: { scale: 60, group: "m" }, minute: { scale: 60, group: "m" }, minutes: { scale: 60, group: "m" }, m: { scale: 60, group: "m" },
  sec: { scale: 1, group: "s" }, secs: { scale: 1, group: "s" }, second: { scale: 1, group: "s" }, seconds: { scale: 1, group: "s" }, s: { scale: 1, group: "s" },
  msec: { scale: 0.001, group: "ms" }, msecs: { scale: 0.001, group: "ms" }, millisecond: { scale: 0.001, group: "ms" }, milliseconds: { scale: 0.001, group: "ms" }, ms: { scale: 0.001, group: "ms" },
};

const DUR_TOK = "\\d+(?:\\.\\d+)?\\s*(?:milliseconds?|msecs?|ms|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-zA-Z])";
const COMP_DUR = `${DUR_TOK}(?:(?:\\s*,\\s*|\\s+and\\s+|\\s*)${DUR_TOK}){0,4}`;
const DURATION_TOKEN_RE = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(milliseconds?|msecs?|ms|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-zA-Z])`, "gi");
const STRUCTURED_RETRY_DELAY_RE = new RegExp(`["']?\\bretry[-_ ]?(?:delay|after)["']?\\s*[:=]\\s*["']?(${COMP_DUR}|\\d+(?:\\.\\d+)?(?![a-zA-Z0-9-]))["']?`, "gi");
const EXPLICIT_RETRY_PHRASE_RE = new RegExp(`\\b(?:please\\s+)?(?:retry|try\\s+again|resets?|resetting|available|cooldown|wait(?:ing)?)\\s*(?:in|after|for|:)?\\s*(${COMP_DUR})`, "gi");
const PREPOSITION_DURATION_RE = new RegExp(`\\b(?:in|after)\\s+(${COMP_DUR})`, "gi");
const ISO_TS = "\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:?\\d{2})";
const CONTEXTUAL_ISO_RE = new RegExp(`(?:reset(?:s|ting|Time(?:Stamp)?)?|quotaResetTimeStamp|retry(?:At|[-_ ]?at|[-_ ]?after)?|available(?:\\s+at)?|until)["']?\\s*(?:at|[:=])?\\s*["']?(${ISO_TS})`, "gi");
const ANY_ISO_RE = new RegExp(`(${ISO_TS})`, "g");

const QUOTA_UNAVAILABLE_RE = /\blimit\s*:\s*0\b|\bzero[- ]quota\b|\bquota\s+(?:is\s+)?0\b|\bno\s+(?:remaining\s+)?quota\s+(?:available|allocated|granted)\b|\bmodel_not_available\b|\bmodel\b[^\n.]{0,80}\b(?:not\s+available|unavailable|not\s+supported|not\s+enabled|restricted)\b|\b(?:not\s+available|unavailable)\s+(?:on|for|in)\s+(?:your|this)\s+(?:plan|tier|account|region|subscription)\b|\b(?:tier\s+upgrade|upgrade\s+(?:to|your)\s+(?:a\s+)?(?:paid|pro|ultra|higher|plan|tier)|requires?\s+(?:a\s+)?(?:paid|pro|ultra|billing|upgrade)|enable\s+billing|billing\s+(?:account\s+)?required)\b|\bfree\s+tier\b[^\n.]{0,80}\b(?:not\s+available|unavailable|restricted|unsupported)\b/i;
const QUOTA_LONG_RE = /(?:5-hour\s+(?:third-party\s+)?)?usage\s+limit\s+reached|individual\s+quota\s+reached|\b(?:daily|weekly|hourly|monthly|plan|account|model)\s+(?:quota|limit|allowance)\s+(?:reached|exceeded|exhausted)\b|\b(?:allowance|credits?)\s+(?:exhausted|exceeded|reached)\b|\bout\s+of\s+(?:quota|credits?|allowance)\b|\b(?:NON_RETRYABLE_QUOTA_EXCEEDED|QUOTA_EXHAUSTED)\b|\bthird-party\s+quota\s+(?:reached|exceeded|exhausted)\b/i;
const QUOTA_BURST_RE = /\b(?:per\s+(?:minute|second)|requests?\s+per\s+min(?:ute)?|tokens?\s+per\s+min(?:ute)?|RPM|TPM|QPM|QPS|RequestsPerMinute|TokensPerMinute|too\s+many\s+requests|rate\s+limit(?:ed)?|burst)\b/i;
const QUOTA_GENERIC_RE = /\bquota\s+(?:exhausted|depleted|exceeded|reached|will\s+reset|resets?)\b|\b(?:resets?\s+(?:in|at)|will\s+reset)\b/i;

function parseDurationFragment(raw: string): number | undefined {
  let total = 0, matched = false;
  const seen = new Set<string>();
  for (const m of raw.matchAll(DURATION_TOKEN_RE)) {
    const val = Number(m[1]), info = DURATION_UNIT_SECONDS[m[2].toLowerCase()];
    if (!Number.isFinite(val) || !info) continue;
    if (seen.has(info.group)) break;
    seen.add(info.group);
    total += val * info.scale;
    matched = true;
  }
  return matched && Number.isFinite(total) && total > 0 ? Math.ceil(total) : undefined;
}

function firstIsoSeconds(re: RegExp, text: string, nowMs: number): number | undefined {
  for (const m of text.matchAll(re)) {
    const ts = Date.parse(m[1] ?? "");
    if (Number.isFinite(ts) && ts > nowMs) { const sec = Math.ceil((ts - nowMs) / 1000); if (sec > 0) return sec; }
  }
  return undefined;
}

function firstDurationSeconds(re: RegExp, text: string): number | undefined {
  for (const m of text.matchAll(re)) { const p = parseDurationFragment(m[1] ?? ""); if (p !== undefined) return p; }
  return undefined;
}

/** Parses an explicit retry or quota reset duration (in seconds) from an upstream Google/ACP error message. */
export function parseQuotaRetrySeconds(text: string, nowMs = Date.now()): number | undefined {
  if (typeof text !== "string" || !text.trim()) return undefined;
  for (const m of text.matchAll(STRUCTURED_RETRY_DELAY_RE)) {
    const raw = m[1]?.trim() ?? "";
    const parsed = raw ? (/[a-zA-Z]/.test(raw) ? parseDurationFragment(raw) : Math.ceil(Number(raw))) : undefined;
    if (typeof parsed === "number" && Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return (
    firstIsoSeconds(CONTEXTUAL_ISO_RE, text, nowMs) ??
    firstDurationSeconds(EXPLICIT_RETRY_PHRASE_RE, text) ??
    firstDurationSeconds(PREPOSITION_DURATION_RE, text) ??
    firstIsoSeconds(ANY_ISO_RE, text, nowMs)
  );
}

/** Classifies a Google/ACP 429 or quota error into `unavailable`, `allowance`, or `burst`. */
export function classifyQuotaError(text: string, nowMs = Date.now(), retrySeconds?: number | null): QuotaErrorClassification {
  const normalized = typeof text === "string" ? text : "", parsedRetry = retrySeconds === undefined ? parseQuotaRetrySeconds(normalized, nowMs) : retrySeconds ?? undefined;
  const res = (kind: QuotaErrorKind): QuotaErrorClassification => (parsedRetry !== undefined ? { kind, retrySeconds: parsedRetry } : { kind });
  if (QUOTA_UNAVAILABLE_RE.test(normalized)) return res("unavailable");
  if (parsedRetry !== undefined && parsedRetry >= 300) return res("allowance");
  if (QUOTA_LONG_RE.test(normalized)) return res("allowance");
  if (QUOTA_BURST_RE.test(normalized)) return res("burst");
  return res(QUOTA_GENERIC_RE.test(normalized) ? "allowance" : "burst");
}

/** Formats a cooldown duration in seconds into a concise human-readable string. */
export function formatCooldownDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0s";
  const t = Math.ceil(seconds);
  if (t <= 60) return `${t}s`;
  if (t < 3_600) { const s = t % 60; return s > 0 ? `${Math.floor(t / 60)}m ${s}s` : `${Math.floor(t / 60)}m`; }
  if (t < 86_400) { const m = Math.floor((t % 3_600) / 60); return m > 0 ? `${Math.floor(t / 3_600)}h ${m}m` : `${Math.floor(t / 3_600)}h`; }
  const h = Math.floor((t % 86_400) / 3_600);
  return h > 0 ? `${Math.floor(t / 86_400)}d ${h}h` : `${Math.floor(t / 86_400)}d`;
}

const MAX_EMBEDDED_TEXT_BYTES = 64 * 1024, BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const MAX_EMBEDDED_MEDIA_BASE64_CHARS = 28_000_000;
const MAX_TOTAL_INLINE_MEDIA_BASE64_CHARS = 42_000_000;
const DATA_B64_RE = /^data:[^;,]*(?:;[^;,=]+=[^;,]+)*;base64,(.*)$/is;

function fileDataToBase64(data: unknown, maxBase64Chars = MAX_EMBEDDED_MEDIA_BASE64_CHARS): string | undefined {
  const limit = Math.min(MAX_EMBEDDED_MEDIA_BASE64_CHARS, maxBase64Chars);
  if (limit <= 0) return undefined;
  if (data instanceof Uint8Array) {
    if (data.byteLength > Math.floor(limit / 4) * 3) return undefined;
    return Buffer.from(data).toString("base64");
  }
  if (typeof data !== "string" || !data) return undefined;
  if (data.startsWith("data:")) {
    const p = DATA_B64_RE.exec(data)?.[1];
    return p && p.length <= limit && p.length % 4 === 0 && !/\s/.test(p) && BASE64_RE.test(p) ? p : undefined;
  }
  if (data.length >= 32 && data.length <= limit && data.length % 4 === 0 && !/[\s:\\]|^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(data)) {
    return (!data.startsWith("/") || data.startsWith("/9j/")) && BASE64_RE.test(data) ? data : undefined;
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
  return mime.startsWith("text/") || mime.endsWith("+json") || mime.endsWith("+xml") || /^application\/(?:json|xml|(?:x-)?yaml|javascript|typescript)$/.test(mime);
}

function fileDataToText(data: unknown): string | undefined {
  if (data instanceof Uint8Array) return Buffer.from(data.subarray(0, MAX_EMBEDDED_TEXT_BYTES)).toString("utf8") || undefined;
  if (typeof data !== "string" || !data) return undefined;
  if (data.startsWith("data:")) {
    const b64 = DATA_B64_RE.exec(data)?.[1];
    if (b64) return Buffer.from(b64, "base64").subarray(0, MAX_EMBEDDED_TEXT_BYTES).toString("utf8") || undefined;
    const comma = data.indexOf(",");
    return comma !== -1 ? data.slice(comma + 1, comma + 1 + MAX_EMBEDDED_TEXT_BYTES) || undefined : undefined;
  }
  return data.slice(0, MAX_EMBEDDED_TEXT_BYTES);
}

/** Returns the trailing contiguous non-system user messages from a prompt array. */
export function extractTrailingUserMessages(prompt: readonly any[]): any[] {
  const out: any[] = [];
  for (let i = prompt.length - 1; i >= 0; i--) {
    const msg = prompt[i];
    if (msg?.role === "system") continue;
    if (msg?.role === "user") { out.push(msg); continue; }
    break;
  }
  out.reverse();
  return out;
}

const STILL_RUNNING_MARKER = "\n\nBackground work still running:\n";
export const BACKGROUND_RESULT_RE = /<background-result\b([^>]*)>([\s\S]*?)<\/background-result>/g;
const BACKGROUND_RESULT_OPEN_TAG_RE = /<background-result\b([^>]*)>/g;
const BACKGROUND_ATTR_RE = /\b([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

/** Parses `<background-result>` tag attributes into trimmed fields. */
export function parseBackgroundResultAttrs(attrs: string): { readonly kind: string; readonly sessionID: string; readonly state: string; readonly description?: string } {
  const values: Record<string, string> = {};
  for (const m of attrs.matchAll(BACKGROUND_ATTR_RE)) values[m[1]] = (m[2] ?? m[3] ?? "").trim();
  return {
    kind: values.kind ?? "",
    sessionID: values.sessionID ?? "",
    state: values.state ?? "",
    ...(values.description !== undefined ? { description: values.description } : {}),
  };
}

export function parseBackgroundResultTags(text: string): Array<{ readonly kind: string; readonly sessionID: string; readonly state: string }> {
  if (!text || !text.includes("<background-result")) return [];
  BACKGROUND_RESULT_OPEN_TAG_RE.lastIndex = 0;
  return Array.from(text.matchAll(BACKGROUND_RESULT_OPEN_TAG_RE), (m) => {
    const { kind, sessionID, state } = parseBackgroundResultAttrs(m[1] ?? "");
    return { kind, sessionID, state };
  });
}

function transformSubagentBackgroundResults(text: string, capBytes?: number, annotateRunning = false): string {
  if (!text.includes("<background-result")) return text;
  return text.replace(BACKGROUND_RESULT_RE, (full, attrs: string, body: string) => {
    const { kind, sessionID, state } = parseBackgroundResultAttrs(attrs);
    if (kind !== "subagent") return full;
    let nextBody = body, sid: string | undefined;
    if (capBytes !== undefined && Buffer.byteLength(nextBody, "utf8") > capBytes) {
      sid = sessionID;
      const marker = sid ? `\n... [truncated to ${capBytes} bytes; full output remains in OpenCode child session ${sid}]\n` : `\n... [truncated to ${capBytes} bytes]\n`;
      const avail = Math.max(0, capBytes - Buffer.byteLength(marker, "utf8"));
      const idx = nextBody.lastIndexOf(STILL_RUNNING_MARKER);
      if (idx >= 0) {
        const still = nextBody.slice(idx), maxStill = Math.min(avail, Math.max(Math.floor(avail / 3), 2048));
        const suffix = "\n... [truncated]";
        const preserved = Buffer.byteLength(still, "utf8") <= maxStill
          ? still
          : maxStill >= Buffer.byteLength(STILL_RUNNING_MARKER, "utf8") + Buffer.byteLength(suffix, "utf8") + 16
            ? `${trimUtf8(still, maxStill - Buffer.byteLength(suffix, "utf8")).replace(/\n+$/, "")}${suffix}`
            : "";
        nextBody = `${truncateMiddleUtf8(nextBody.slice(0, idx), Math.max(0, capBytes - Buffer.byteLength(preserved, "utf8")), marker)}${preserved}`;
      } else nextBody = truncateMiddleUtf8(nextBody, capBytes, marker);
    }
    if (annotateRunning && state === "running" && !nextBody.includes("[STATUS: STILL RUNNING:")) {
      const resolvedSid = sid ?? sessionID;
      const idx = nextBody.lastIndexOf(STILL_RUNNING_MARKER);
      const lines = idx >= 0
        ? nextBody.slice(idx + STILL_RUNNING_MARKER.length).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && l !== "... [truncated]")
        : [];
      const items = lines.slice(0, 3).map((l) => (l.length > 180 ? `${l.slice(0, 177)}...` : l));
      if (lines.length > 3) items.push(`- ... (+${lines.length - 3} more)`);
      const summary = items.length > 0 ? `\n${items.join("\n")}` : "";
      const notice = resolvedSid
        ? `\n[STATUS: STILL RUNNING: Subagent ${resolvedSid} has not finished; background work is still active.${summary}\nWait for a later <background-result kind="subagent" sessionID="${resolvedSid}" state="completed"> message before treating this subagent as finished, or call cancel with sessionID "${resolvedSid}" if this interim output is already sufficient.]\n\n`
        : `\n[STATUS: STILL RUNNING: Subagent has not finished; background work is still active.${summary}\nWait for a completion message before treating this subagent as finished.]\n\n`;
      nextBody = `${notice}${nextBody.replace(/^\n+/, "")}`;
    }
    return nextBody === body ? full : `<background-result${attrs}>${nextBody}</background-result>`;
  });
}

/** Caps oversized `<background-result kind="subagent">` blocks while preserving child session pointers, trailing conclusions, and any still-running list. */
export const capSubagentBackgroundResults = (text: string, maxBytes = DEFAULT_BACKGROUND_RESULT_MAX_BYTES): string =>
  transformSubagentBackgroundResults(text, maxBytes);

const ATTACHED_SKILL_CONTENT_RE = /^\s*<skill_content\b[^>]*>[\s\S]*<\/skill_content>\s*$/i;
const INLINE_SKILL_CONTENT_RE = /<skill_content\b[^>]*>[\s\S]*?<\/skill_content>/gi;

/** Extracts trailing user messages' text, images, audio, video, and optional embedded resources; excludes system/prior turns. */
export function buildThinPromptBlocks(prompt: readonly any[], options?: { readonly embeddedContext?: boolean; readonly image?: boolean; readonly audio?: boolean }): AcpContentBlock[] {
  const allowEmbedded = options?.embeddedContext !== false, allowImage = options?.image !== false;
  const blocks: AcpContentBlock[] = [];
  let totalInlineMediaBase64Chars = 0;
  for (const userMsg of extractTrailingUserMessages(prompt)) {
    if (!Array.isArray(userMsg?.content)) continue;
    const msgBlocks: AcpContentBlock[] = [];
    const deferredSkillBlocks: AcpContentBlock[] = [];
    let lastNonSkillTextIdx = -1;
    for (const part of userMsg.content) {
      if (part?.type === "text" && typeof part.text === "string" && part.text.length > 0) {
        const text = transformSubagentBackgroundResults(part.text, DEFAULT_BACKGROUND_RESULT_MAX_BYTES, true);
        if (ATTACHED_SKILL_CONTENT_RE.test(text)) {
          deferredSkillBlocks.push({ type: "text", text });
        } else {
          lastNonSkillTextIdx = msgBlocks.length;
          msgBlocks.push({ type: "text", text });
        }
        continue;
      }
      if (part?.type !== "file") continue;
      const b64 = fileDataToBase64(part.data, MAX_TOTAL_INLINE_MEDIA_BASE64_CHARS - totalInlineMediaBase64Chars);
      const rawMime = typeof part.mediaType === "string" ? part.mediaType.split(";")[0]?.trim().toLowerCase() ?? "" : "";
      const rawUri = typeof part.data === "string" && part.data.startsWith("file://") ? part.data
        : typeof part.url === "string" && part.url.startsWith("file://") ? part.url
          : localPathToFileUri(part.data) ?? localPathToFileUri(part.url);
      const inlineFits = b64 !== undefined && b64.length <= MAX_EMBEDDED_MEDIA_BASE64_CHARS && totalInlineMediaBase64Chars + b64.length <= MAX_TOTAL_INLINE_MEDIA_BASE64_CHARS;
      if (allowImage && typeof part.mediaType === "string" && part.mediaType.startsWith("image/") && b64 && inlineFits) {
        totalInlineMediaBase64Chars += b64.length;
        msgBlocks.push({ type: "image", data: b64, mimeType: part.mediaType });
      } else if (rawMime.startsWith("audio/") && b64 && inlineFits) {
        if (options?.audio === true) { totalInlineMediaBase64Chars += b64.length; msgBlocks.push({ type: "audio", data: b64, mimeType: part.mediaType }); }
        else if (allowEmbedded) { totalInlineMediaBase64Chars += b64.length; msgBlocks.push({ type: "resource", resource: { uri: `file:///${encodeURIComponent(String(part.filename ?? "audio"))}`, mimeType: part.mediaType, blob: b64 } }); }
        else msgBlocks.push({ type: "text", text: `[Attached file omitted (unsupported format): ${part.filename ?? "file"} (${part.mediaType ?? "unknown"})]` });
      } else if (rawMime.startsWith("video/") && allowEmbedded && b64 && inlineFits) {
        totalInlineMediaBase64Chars += b64.length;
        msgBlocks.push({ type: "resource", resource: { uri: `file:///${encodeURIComponent(String(part.filename ?? "video"))}`, mimeType: part.mediaType, blob: b64 } });
      } else if (allowEmbedded && rawUri) {
        msgBlocks.push({ type: "resource_link", uri: rawUri, ...(typeof part.filename === "string" ? { name: part.filename } : {}), ...(typeof part.mediaType === "string" ? { mimeType: part.mediaType } : {}) });
      } else if (allowEmbedded && rawMime === "application/pdf" && b64 && inlineFits) {
        totalInlineMediaBase64Chars += b64.length;
        msgBlocks.push({ type: "resource", resource: { uri: `file:///${encodeURIComponent(String(part.filename ?? "document.pdf"))}`, mimeType: "application/pdf", blob: b64 } });
      } else {
        const text = allowEmbedded && isTextLikeMediaType(part.mediaType) ? fileDataToText(part.data) : undefined;
        if (text) msgBlocks.push({ type: "resource", resource: { uri: `file:///${encodeURIComponent(String(part.filename ?? "attachment"))}`, mimeType: part.mediaType, text } });
        else {
          const comma = typeof part.data === "string" && part.data.startsWith("data:") ? part.data.indexOf(",") : -1;
          const rawB64Len = part.data instanceof Uint8Array
            ? Math.ceil(part.data.byteLength / 3) * 4
            : comma !== -1 && part.data.slice(0, comma).includes(";base64")
              ? part.data.length - comma - 1
              : typeof part.data === "string" && part.data.length >= 32 && !/[\s:\\]|^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(part.data)
                ? part.data.length
                : 0;
          const isSupportedInline = (allowImage && rawMime.startsWith("image/")) || rawMime.startsWith("audio/") || (allowEmbedded && (rawMime.startsWith("video/") || rawMime === "application/pdf"));
          const remainingInline = MAX_TOTAL_INLINE_MEDIA_BASE64_CHARS - totalInlineMediaBase64Chars;
          const reason = (b64 !== undefined && !inlineFits) || (isSupportedInline && rawB64Len > Math.min(MAX_EMBEDDED_MEDIA_BASE64_CHARS, remainingInline))
            ? "exceeds size limit"
            : "unsupported format";
          msgBlocks.push({ type: "text", text: `[Attached file omitted (${reason}): ${part.filename ?? "file"} (${part.mediaType ?? "unknown"})]` });
        }
      }
    }
    if (deferredSkillBlocks.length > 0) {
      msgBlocks.splice(lastNonSkillTextIdx + 1, 0, ...deferredSkillBlocks);
    }
    blocks.push(...msgBlocks);
  }
  return blocks.length > 0 ? blocks : [{ type: "text", text: "Continue." }];
}

const acpMetaBag = (b: any): boolean => Boolean(b && typeof b === "object" && (ACP_PROVIDER_ID in b || b.acp === true));
const hasAcpMeta = (obj: any): boolean =>
  Boolean(obj && typeof obj === "object" && (acpMetaBag(obj.providerMetadata) || acpMetaBag(obj.providerOptions) || acpMetaBag(obj.metadata) || acpMetaBag(obj.native) || obj.model?.providerID === ACP_PROVIDER_ID || obj.providerID === ACP_PROVIDER_ID));
const hasAcpMarker = (msg: any) => msg?.role === "assistant" && (hasAcpMeta(msg) || (Array.isArray(msg.content) && msg.content.some(hasAcpMeta)));
const isLocalStatusMeta = (h: any): boolean => {
  if (!h || typeof h !== "object") return false;
  for (const b of [h, h.native, h.metadata]) if (b?.[ACP_PROVIDER_ID]?.localStatus === true) return true;
  if (h.native?.localStatus === true) return true;
  return (h.providerMetadata?.[ACP_PROVIDER_ID] ?? h.providerOptions?.[ACP_PROVIDER_ID])?.localStatus === true;
};
export const isLocalStatusMessage = (msg: any) => isLocalStatusMeta(msg) || (Array.isArray(msg?.content) && msg.content.some((p: any) => isLocalStatusMeta(p) || (p?.type === "compaction" && p?.provider === ACP_PROVIDER_ID)));

export const hasNonAcpAssistantHistory = (prompt: readonly any[]) =>
  prompt.some((m) => m?.role === "assistant" && Array.isArray(m.content) && m.content.length > 0 && !isLocalStatusMessage(m) && !hasAcpMarker(m));

export function extractPriorPromptMessages(prompt: readonly any[]) {
  let end = prompt.length;
  while (end > 0 && (prompt[end - 1]?.role === "system" || prompt[end - 1]?.role === "user")) end--;
  const out: any[] = [];
  for (let i = 0; i < end; i++) if (prompt[i]?.role !== "system") out.push(prompt[i]);
  return out;
}

export function sliceDeltaMessages(priorPrompt: readonly any[], count: number) {
  if (count <= 0) return [];
  const indices = priorPrompt.flatMap((m, i) => (m?.role === "assistant" && Array.isArray(m.content) && m.content.length > 0 && !isLocalStatusMessage(m) ? [i] : []));
  if (indices.length === 0) return [];
  let start = indices[Math.max(0, indices.length - count)];
  while (start > 0 && priorPrompt[start - 1]?.role === "user") start--;
  return priorPrompt.slice(start);
}

function canonicalJsonInner(value: unknown, seen: Set<object>, omitProviderOptions = false): string | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null";
  if (typeof value === "bigint") return JSON.stringify(String(value));
  if (value instanceof URL) return JSON.stringify(value.href);
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
    return JSON.stringify(Buffer.from(value instanceof Uint8Array ? value : new Uint8Array(value)).toString("base64"));
  }
  if (!value || typeof value !== "object") return undefined;
  if (seen.has(value)) return JSON.stringify("[Circular]");
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items: string[] = new Array(value.length);
      for (let i = 0; i < value.length; i++) {
        items[i] = canonicalJsonInner(value[i], seen, omitProviderOptions) ?? "null";
      }
      return `[${items.join(",")}]`;
    }
    const keys = Object.keys(value).sort();
    const proto = omitProviderOptions ? Object.getPrototypeOf(value) : undefined;
    const skipProviderOptions = omitProviderOptions && (proto === Object.prototype || proto === null);
    const entries: string[] = [];
    const record = value as Record<string, unknown>;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (skipProviderOptions && k === "providerOptions") continue;
      const enc = canonicalJsonInner(record[k], seen, skipProviderOptions);
      if (enc !== undefined) entries.push(`${JSON.stringify(k)}:${enc}`);
    }
    return `{${entries.join(",")}}`;
  } finally { seen.delete(value); }
}

export const canonicalJson = (value: unknown) => canonicalJsonInner(value, new Set(), false) ?? "null";
const canonicalJsonWithoutProviderOptions = (value: unknown) => canonicalJsonInner(value, new Set(), true) ?? "null";
const sha256Hex = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");

const acpFlagsFrom = (b: any): Record<string, unknown> | undefined => (b?.[ACP_PROVIDER_ID] && typeof b[ACP_PROVIDER_ID] === "object" ? b[ACP_PROVIDER_ID] : undefined);
const readAcpToolFlags = (part: any): Record<string, unknown> | undefined => acpFlagsFrom(part?.providerMetadata) ?? acpFlagsFrom(part?.providerOptions) ?? acpFlagsFrom(part?.metadata) ?? acpFlagsFrom(part?.native);
const toolResultPayload = (part: any) => part?.result ?? part?.output ?? part?.content;
const ERROR_TOOL_RESULT_TYPES = new Set(["error", "error-text", "error-json"]);
const isErrorToolResult = (part: any) => ERROR_TOOL_RESULT_TYPES.has(toolResultPayload(part)?.type);
const isAbortedToolResult = (part: any) => {
  const p = toolResultPayload(part), v = p && typeof p === "object" && "value" in p ? p.value : p;
  return Boolean(v && typeof v === "object" && v.error?.type === "aborted");
};
const toolResultStatus = (part: any): "result" | "error" | "aborted" => {
  const f = readAcpToolFlags(part);
  return f?.toolAborted === true || isAbortedToolResult(part) ? "aborted" : f?.toolError === true || isErrorToolResult(part) ? "error" : "result";
};

/** Marks failed or aborted ACP tool-result parts in `providerMetadata` before upstream output flattening. */
export function flagAcpToolErrors(messages: any[]): void {
  rewriteMsgContents(messages, (msg) => {
    let next: any[] | undefined;
    for (let i = 0; i < msg.content.length; i++) {
      const part = msg.content[i];
      if (!part || part.type !== "tool-result" || !isErrorToolResult(part)) continue;
      const existingFlags = readAcpToolFlags(part), aborted = isAbortedToolResult(part);
      if (existingFlags?.toolError === true && existingFlags.toolAborted === aborted) continue;
      next ??= msg.content.slice();
      next[i] = { ...part, providerMetadata: { ...(part.providerMetadata && typeof part.providerMetadata === "object" ? part.providerMetadata : {}), [ACP_PROVIDER_ID]: { ...(existingFlags ?? {}), toolError: true, toolAborted: aborted } } };
    }
    return next;
  });
}

const normalizeFileData = (data: unknown) => data instanceof URL ? data.href : data instanceof Uint8Array ? Buffer.from(data).toString("base64") : data instanceof ArrayBuffer ? Buffer.from(new Uint8Array(data)).toString("base64") : (data ?? null);

function computeVisibleParts(content: unknown): unknown[] {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  const out: unknown[] = [];
  let textBuf = "";
  const flush = () => { if (textBuf) { out.push({ type: "text", text: textBuf }); textBuf = ""; } };
  for (const part of content) {
    if (typeof part === "string") { textBuf += part; continue; }
    if (!part || typeof part !== "object" || part.type === "reasoning") continue;
    if (part.type === "text") { textBuf += typeof part.text === "string" ? part.text : ""; continue; }
    flush();
    if (part.type === "file" || part.type === "image") out.push({ type: "file", mediaType: part.mediaType ?? part.mimeType ?? null, filename: part.filename ?? null, data: normalizeFileData(part.data ?? part.file ?? part.url ?? part.source) });
    else if (part.type === "tool-call") out.push({ type: "tool-call", id: part.toolCallId ?? part.id ?? null, name: part.toolName ?? part.name ?? null, input: part.input ?? part.args ?? part.arguments ?? null });
    else if (part.type === "tool-result") out.push({ type: "tool-result", id: part.toolCallId ?? part.id ?? null, name: part.toolName ?? part.name ?? null, output: part.output ?? part.result ?? null });
  }
  flush();
  return out;
}

interface VisiblePartsMemoEntry { readonly role: unknown; readonly content: unknown; readonly length: number; readonly refs: readonly unknown[] | undefined; readonly parts: unknown[]; }
const visiblePartsMemo = new WeakMap<object, VisiblePartsMemoEntry>();
const canonicalPartsMemo = new WeakMap<object, string>();

const canonicalParts = (parts: unknown[]): string => {
  const hit = canonicalPartsMemo.get(parts);
  if (hit !== undefined) return hit;
  const canonical = canonicalJsonWithoutProviderOptions(parts);
  canonicalPartsMemo.set(parts, canonical);
  return canonical;
};

/** Memoized visible parts: a hit requires identical role, content identity, array length, and element identities, so element replacement or growth recomputes. */
function visibleMessageParts(msg: any): unknown[] {
  if (!msg || typeof msg !== "object") return [];
  const content: unknown = msg.content;
  const entry = visiblePartsMemo.get(msg);
  if (entry && entry.role === msg.role && entry.content === content) {
    if (!Array.isArray(content)) return entry.parts;
    if (content.length === entry.length && entry.refs && entry.refs.every((ref, i) => ref === content[i])) return entry.parts;
  }
  const parts = computeVisibleParts(content);
  visiblePartsMemo.set(msg, { role: msg.role, content, length: Array.isArray(content) ? content.length : -1, refs: Array.isArray(content) ? content.slice() : undefined, parts });
  return parts;
}

const isToolMediaMessage = (msg: any) => {
  const c = msg?.content;
  if (msg?.role !== "user" || !Array.isArray(c) || c.length < 2 || c[0]?.type !== "text" || typeof c[0]?.text !== "string" || !c[0].text.trim().startsWith("Attached media from tool result:")) return false;
  for (let i = 1; i < c.length; i++) if (c[i]?.type !== "file") return false; return true;
};

const CANONICAL_MEMBERS_PREFIX = '{"members":[';
const canonicalMembersSuffix = (role: HistoryCheckpoint["role"]) => `],"role":${JSON.stringify(role)}}`;
const framedCanonicalMember = (member: string, separator: boolean) => `${separator ? "," : ""}${member}`;
const hashSortedCanonicalMembers = (role: HistoryCheckpoint["role"], sortedCanonical: readonly string[]): string => {
  const hasher = createHash("sha256").update(CANONICAL_MEMBERS_PREFIX);
  for (let i = 0; i < sortedCanonical.length; i++) hasher.update(framedCanonicalMember(sortedCanonical[i], i > 0));
  return hasher.update(canonicalMembersSuffix(role)).digest("hex");
};

const USER_GROUP_MEMBER_COUNTS = new Map<string, number>();
const MAX_USER_GROUP_MEMBER_COUNTS = 4096;
const rememberUserGroupMemberCount = (hash: string, count: number): void => {
  if (count < 1) return;
  if (!USER_GROUP_MEMBER_COUNTS.has(hash) && USER_GROUP_MEMBER_COUNTS.size >= MAX_USER_GROUP_MEMBER_COUNTS) {
    const oldest = USER_GROUP_MEMBER_COUNTS.keys().next().value;
    if (oldest !== undefined) USER_GROUP_MEMBER_COUNTS.delete(oldest);
  }
  USER_GROUP_MEMBER_COUNTS.set(hash, count);
};

const groupHash = (role: HistoryCheckpoint["role"], members: readonly unknown[]): string => {
  const sortedCanonical = members.map((member) => canonicalParts(member as unknown[])).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const hash = hashSortedCanonicalMembers(role, sortedCanonical);
  if (role === "user") rememberUserGroupMemberCount(hash, members.length);
  return hash;
};

class SortedUserGroupHasher {
  private readonly sorted: string[] = [];
  private readonly states: ReturnType<typeof createHash>[] = [createHash("sha256").update(CANONICAL_MEMBERS_PREFIX)];

  add(canonical: string): string {
    let lo = 0, hi = this.sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.sorted[mid] < canonical) lo = mid + 1;
      else hi = mid;
    }
    this.sorted.splice(lo, 0, canonical);
    let hasher = this.states[lo].copy();
    hasher.update(framedCanonicalMember(canonical, lo > 0));
    this.states[lo + 1] = hasher;
    for (let i = lo + 1; i < this.sorted.length; i++) {
      hasher = this.states[i].copy();
      hasher.update(framedCanonicalMember(this.sorted[i], true));
      this.states[i + 1] = hasher;
    }
    return hasher.copy().update(canonicalMembersSuffix("user")).digest("hex");
  }
}

const isSkippedHistoryMsg = (msg: any) =>
  !msg || typeof msg !== "object" || (msg.role !== "user" && msg.role !== "assistant" && msg.role !== "tool") || isLocalStatusMessage(msg);

/** Fingerprints a prompt into ordered history groups, using prefix checkpoints to preserve user boundaries. */
export function fingerprintPromptGroups(prompt: readonly any[], prefix: readonly HistoryCheckpoint[] = []): HistoryGroup[] {
  const groups: Array<{ hash: string; role: HistoryCheckpoint["role"]; start: number; end: number; members: unknown[][] }> = [];
  for (let i = 0; i < prompt.length;) {
    const msg = prompt[i];
    if (isSkippedHistoryMsg(msg)) { i++; continue; }
    const parts = visibleMessageParts(msg);
    if (parts.length === 0) { i++; continue; }
    const role = msg.role as HistoryCheckpoint["role"];
    if (role === "user" && isToolMediaMessage(msg) && groups.length > 0 && groups[groups.length - 1].role === "tool") {
      const g = groups[groups.length - 1];
      g.members.push(parts.filter((p: any) => p?.type === "file"));
      g.end = ++i;
      g.hash = groupHash(g.role, g.members);
      continue;
    }
    if (role === "user") {
      const start = i, checkPrefix = prefix[groups.length]?.role === "user" ? prefix[groups.length] : undefined;
      const userMembers: unknown[][] = [parts];
      let end = ++i, hash = "", matchedPrefix = false;
      const ends = [end];
      const collectUserMembers = (limit = Infinity): void => {
        while (userMembers.length < limit && i < prompt.length) {
          const cur = prompt[i];
          if (isSkippedHistoryMsg(cur)) { i++; continue; }
          if (cur.role !== "user" || isToolMediaMessage(cur)) break;
          const cp = visibleMessageParts(cur);
          if (cp.length === 0) { i++; continue; }
          end = ++i;
          userMembers.push(cp);
          ends.push(end);
        }
      };
      if (!checkPrefix) {
        collectUserMembers();
        hash = groupHash("user", userMembers);
      } else {
        const knownCount = USER_GROUP_MEMBER_COUNTS.get(checkPrefix.hash);
        if (knownCount === undefined || knownCount === 1) {
          hash = groupHash("user", userMembers);
          matchedPrefix = checkPrefix.hash === hash;
        }
        if (!matchedPrefix && knownCount !== undefined) {
          if (knownCount > 1) {
            collectUserMembers(knownCount);
            if (userMembers.length === knownCount) {
              hash = groupHash("user", userMembers);
              matchedPrefix = checkPrefix.hash === hash;
            }
          }
          if (!matchedPrefix) {
            collectUserMembers();
            hash = groupHash("user", userMembers);
          }
        } else if (!matchedPrefix) {
          collectUserMembers();
          if (userMembers.length > 1) {
            hash = groupHash("user", userMembers);
            if (checkPrefix.hash !== hash) {
              const sortedHasher = new SortedUserGroupHasher();
              for (let j = 0; j < userMembers.length - 1; j++) {
                const candidate = sortedHasher.add(canonicalParts(userMembers[j]));
                if (j === 0) continue;
                if (candidate === checkPrefix.hash) {
                  rememberUserGroupMemberCount(candidate, j + 1);
                  hash = candidate;
                  end = ends[j];
                  i = ends[j];
                  matchedPrefix = true;
                  break;
                }
              }
            }
          }
        }
      }
      groups.push({ hash, role: "user", start, end, members: userMembers });
      continue;
    }
    groups.push({ hash: groupHash(role, [parts]), role, start: i, end: ++i, members: [parts] });
  }
  return groups.map(({ hash, role, start, end }) => ({ hash, role, start, end }));
}

const shiftHistoryGroups = (groups: readonly HistoryGroup[], delta: number): HistoryGroup[] =>
  groups.map(({ hash, role, start, end }) => ({ hash, role, start: start + delta, end: end + delta }));

function arePromptMessagesEquivalent(a: any, b: any): boolean {
  if (a === b) return true;
  try {
    const aSkipped = isSkippedHistoryMsg(a), bSkipped = isSkippedHistoryMsg(b);
    if (aSkipped || bSkipped) return aSkipped && bSkipped;
    if (a?.role !== b?.role) return false;
    if (isToolMediaMessage(a) !== isToolMediaMessage(b)) return false;
    const aParts = visibleMessageParts(a), bParts = visibleMessageParts(b);
    if (aParts.length !== bParts.length) return false;
    const aCanon = canonicalParts(aParts);
    return aCanon === canonicalParts(bParts) && !aCanon.includes("[Circular]");
  } catch { return false; }
}

/** Reuses `priorGroups` for a reference-equal prior prefix and fingerprints only the appended tail. Falls back to a full fingerprint when the tail would merge into the last prior group. */
export function extendPromptGroupFingerprints(
  effectivePrompt: readonly any[],
  priorPrompt: readonly any[],
  priorGroups: readonly HistoryGroup[] | undefined,
  savedPrefix: readonly HistoryCheckpoint[] = [],
): HistoryGroup[] {
  if (!priorGroups || effectivePrompt.length < priorPrompt.length) return fingerprintPromptGroups(effectivePrompt, savedPrefix);
  let offset = 0;
  while (offset < effectivePrompt.length && effectivePrompt[offset]?.role === "system") offset++;
  if (effectivePrompt.length < offset + priorPrompt.length) return fingerprintPromptGroups(effectivePrompt, savedPrefix);
  for (let i = 0; i < priorPrompt.length; i++) {
    const effectiveMsg = effectivePrompt[offset + i];
    if (effectiveMsg === priorPrompt[i]) continue;
    if (!arePromptMessagesEquivalent(effectiveMsg, priorPrompt[i])) return fingerprintPromptGroups(effectivePrompt, savedPrefix);
  }
  if (priorGroups.some((g) => g.start < 0 || g.end < g.start || g.end > priorPrompt.length)) return fingerprintPromptGroups(effectivePrompt, savedPrefix);
  const tailStart = offset + priorPrompt.length;
  const lastPrior = priorGroups[priorGroups.length - 1];
  if (lastPrior) {
    let firstTrailing: any;
    for (let i = tailStart; i < effectivePrompt.length; i++) {
      const msg = effectivePrompt[i];
      if (isSkippedHistoryMsg(msg)) continue;
      if (visibleMessageParts(msg).length === 0) continue;
      firstTrailing = msg;
      break;
    }
    if (firstTrailing && ((lastPrior.role === "tool" && isToolMediaMessage(firstTrailing)) || (lastPrior.role === "user" && firstTrailing.role === "user"))) {
      return fingerprintPromptGroups(effectivePrompt, savedPrefix);
    }
  }
  return [...shiftHistoryGroups(priorGroups, offset), ...shiftHistoryGroups(fingerprintPromptGroups(effectivePrompt.slice(tailStart), savedPrefix.slice(priorGroups.length)), tailStart)];
}

export const HISTORY_CHECKPOINT_MAX_PERSISTED = 512;
export interface PersistedHistoryWindow { readonly checkpoints: readonly HistoryCheckpoint[]; readonly prefixCount: number; readonly prefixDigest: string; readonly prefixMessages: number; }

function pushEligibleMessage(out: Array<{ index: number; hash: string }>, prompt: readonly any[], index: number): void {
  const msg = prompt[index];
  if (isSkippedHistoryMsg(msg)) return;
  const parts = visibleMessageParts(msg);
  if (parts.length > 0) out.push({ index, hash: groupHash(msg.role, [parts]) });
}

function collectEligiblePromptMessages(prompt: readonly any[], maxCount?: number): Array<{ index: number; hash: string }> {
  const cap = typeof maxCount === "number" && Number.isFinite(maxCount) && maxCount > 0 ? Math.trunc(maxCount) : Infinity;
  const out: Array<{ index: number; hash: string }> = [];
  for (let i = 0; i < prompt.length && out.length < cap; i++) pushEligibleMessage(out, prompt, i);
  return out;
}

function collectEligibleFromGroups(prompt: readonly any[], groups: readonly HistoryGroup[], maxCount: number, groupLimit = groups.length): Array<{ index: number; hash: string }> {
  const out: Array<{ index: number; hash: string }> = [], limit = Math.min(groupLimit, groups.length);
  for (let i = 0; i < limit && out.length < maxCount; i++) {
    const g = groups[i];
    if (g.end - g.start === 1) out.push({ index: g.start, hash: g.hash });
    else for (let j = g.start; j < g.end && out.length < maxCount; j++) pushEligibleMessage(out, prompt, j);
  }
  return out;
}

function sliceGroupsFromOffset(groups: readonly HistoryGroup[], offset: number, promptLength: number): HistoryGroup[] | undefined {
  if (offset >= promptLength) return [];
  let k = 0;
  while (k < groups.length && groups[k].end <= offset) k++;
  if (k === groups.length) return [];
  if (groups[k].start < offset) return undefined;
  return shiftHistoryGroups(groups.slice(k), -offset);
}

export function buildHistoryCheckpointWindow(prompt: readonly any[], options?: { readonly savedPrefix?: readonly HistoryCheckpoint[]; readonly maxEntries?: number; readonly groups?: readonly HistoryGroup[] }): PersistedHistoryWindow {
  const groups = options?.groups ?? fingerprintPromptGroups(prompt, options?.savedPrefix ?? []), checkpoints = groups.map(({ hash, role }) => ({ hash, role }));
  const maxEntries = Math.max(1, Math.trunc(options?.maxEntries ?? HISTORY_CHECKPOINT_MAX_PERSISTED));
  if (checkpoints.length <= maxEntries) return { checkpoints, prefixCount: 0, prefixDigest: "", prefixMessages: 0 };
  const prefixCount = checkpoints.length - maxEntries, prefixHashes = collectEligibleFromGroups(prompt, groups, Infinity, prefixCount).map((e) => e.hash);
  return { checkpoints: checkpoints.slice(prefixCount), prefixCount, prefixDigest: sha256Hex({ messages: prefixHashes }), prefixMessages: prefixHashes.length };
}

function applyToolCallBalance(pending: Set<string>, messages: readonly any[], startIndex = 0, endIndex = messages.length): void {
  const limit = Math.min(endIndex, messages.length);
  for (let i = Math.max(0, startIndex); i < limit; i++) {
    const m = messages[i];
    for (const p of Array.isArray(m?.content) ? m.content : []) {
      if (p?.type === "tool-call" && typeof p.toolCallId === "string") pending.add(p.toolCallId);
      else if (p?.type === "tool-result" && typeof p.toolCallId === "string") pending.delete(p.toolCallId);
    }
  }
}
const hasUnmatchedToolCall = (msgs: readonly any[], endIndex = msgs.length, startIndex = 0) => { const p = new Set<string>(); applyToolCallBalance(p, msgs, startIndex, endIndex); return p.size > 0; };

function isSyntheticAbortedToolResult(part: any): boolean {
  const raw = part?.output ?? part?.result;
  const val = raw && typeof raw === "object" && "value" in raw ? raw.value : raw;
  return Boolean(
    (val && typeof val === "object" && (val.status === "cancelled" || val.status === "unknown")) ||
    (typeof val === "string" && (val.includes("Tool call cancelled before completion.") || val.includes("ACP did not report a final status for this tool call.")))
  );
}

function hasUnsafeInterruptedToolCalls(messages: readonly any[]): boolean {
  for (const m of messages) {
    if (!Array.isArray(m?.content) || !m.content.some((p: any) => p?.type === "tool-call")) continue;
    if (!hasAcpMarker(m)) return true;
    const results = new Map<string, any>();
    for (const p of m.content) if (p?.type === "tool-result" && typeof p.toolCallId === "string" && p.toolCallId) results.set(p.toolCallId, p);
    for (const tc of m.content) {
      if (tc?.type !== "tool-call") continue;
      if (typeof tc.toolCallId !== "string" || !tc.toolCallId) return true;
      const tr = results.get(tc.toolCallId);
      if (!tr || isSyntheticAbortedToolResult(tr)) return true;
    }
  }
  return false;
}

export const posInt = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0);

/** Decides whether live ACP history matches persisted checkpoints or needs delta catch-up. */
export function decideHistorySync(
  priorPrompt: readonly any[],
  saved: readonly HistoryCheckpoint[],
  options?: { readonly interrupted?: boolean; readonly prefixCount?: number; readonly prefixDigest?: string; readonly prefixMessages?: number; readonly groups?: readonly HistoryGroup[]; readonly fullGroups?: readonly HistoryGroup[] },
): HistorySyncDecision {
  if (!Array.isArray(saved) || saved.length === 0) return { kind: "untracked" };
  const summarized = posInt(options?.prefixCount) > 0, prefixMessages = posInt(options?.prefixMessages);
  let groupOffset = 0;
  if (summarized) {
    const digest = typeof options?.prefixDigest === "string" ? options.prefixDigest.trim() : "";
    const eligible = digest && prefixMessages > 0
      ? (options?.fullGroups
        ? collectEligibleFromGroups(priorPrompt, options.fullGroups, prefixMessages + 1)
        : collectEligiblePromptMessages(priorPrompt, prefixMessages + 1))
      : [];
    if (!digest || prefixMessages <= 0 || eligible.length < prefixMessages || sha256Hex({ messages: eligible.slice(0, prefixMessages).map((e) => e.hash) }) !== digest) return { kind: "changed" };
    groupOffset = eligible[prefixMessages]?.index ?? priorPrompt.length;
  }
  const scoped = summarized ? priorPrompt.slice(groupOffset) : priorPrompt;
  const groups = options?.groups
    ?? (summarized && options?.fullGroups ? sliceGroupsFromOffset(options.fullGroups, groupOffset, priorPrompt.length) : undefined)
    ?? fingerprintPromptGroups(scoped, summarized ? [] : saved);
  if (groups.length < saved.length || saved.some((c, i) => groups[i].hash !== c.hash || groups[i].role !== c.role)) return { kind: "changed" };
  const matchedEnd = groupOffset + (groups[saved.length - 1]?.end ?? 0);
  if (matchedEnd > 0 && hasUnmatchedToolCall(priorPrompt, matchedEnd)) return { kind: "changed" };
  let idx = saved.length;
  while (idx < groups.length && groups[idx].role === "assistant") {
    const nonLocal = scoped.slice(groups[idx].start, groups[idx].end).filter((m: any) => !isLocalStatusMessage(m));
    if (options?.interrupted) { if (hasUnsafeInterruptedToolCalls(nonLocal)) return { kind: "changed" }; }
    else if (!nonLocal.every((m: any) => hasAcpMarker(m))) break;
    idx++;
  }
  if (idx >= groups.length) return matchedEnd >= priorPrompt.length || !hasUnmatchedToolCall(priorPrompt, priorPrompt.length, matchedEnd) ? { kind: "continue" } : { kind: "changed" };
  const deltaStart = groupOffset + groups[idx].start;
  if (deltaStart <= matchedEnd) return { kind: "catch-up", deltaStart };
  return hasUnmatchedToolCall(priorPrompt, deltaStart, matchedEnd) ? { kind: "changed" } : { kind: "catch-up", deltaStart };
}

interface SafeSyncBoundary { readonly start: number; readonly matchedGroups: number; readonly history: readonly HistoryCheckpoint[]; }

export function findSafeSyncBoundary(prompt: readonly any[], saved: readonly HistoryCheckpoint[], options?: { readonly includeFinalUserGroup?: boolean; readonly groups?: readonly HistoryGroup[] }): SafeSyncBoundary | undefined {
  if (!Array.isArray(saved) || saved.length === 0) return undefined;
  const groups = options?.groups ?? fingerprintPromptGroups(prompt, saved), pending = new Set<string>();
  let bestMatch = 0, bestStart = 0;
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i], cp = saved[i];
    if (options?.includeFinalUserGroup !== true && i === groups.length - 1 && g.role === "user") break;
    if (!cp || cp.hash !== g.hash || cp.role !== g.role) break;
    applyToolCallBalance(pending, prompt, g.start, g.end);
    if (pending.size === 0) { bestMatch = i + 1; bestStart = g.end; }
  }
  return bestMatch > 0 ? { start: bestStart, matchedGroups: bestMatch, history: saved.slice(0, bestMatch) } : undefined;
}

export function capHistoryWindowAtToolBoundary(prompt: readonly any[], window: PersistedHistoryWindow, options?: { readonly savedPrefix?: readonly HistoryCheckpoint[]; readonly groups?: readonly HistoryGroup[] }): PersistedHistoryWindow {
  const savedPrefix = options?.savedPrefix ?? [], groups = options?.groups ?? fingerprintPromptGroups(prompt, savedPrefix);
  if (groups.length === 0) return window;
  const safe = findSafeSyncBoundary(prompt, groups, { includeFinalUserGroup: true, groups });
  if (!safe || safe.matchedGroups >= groups.length) return window;
  return buildHistoryCheckpointWindow(prompt.slice(0, safe.start), { savedPrefix, groups: groups.slice(0, safe.matchedGroups) });
}

const HANDOFF_TRUNC_SUFFIX = "... [truncated]";
const truncateWithSuffix = (text: string, max: number, suffix: string, measure: (s: string) => number, trim: (s: string, n: number) => string, reserve = true): string =>
  measure(text) <= max ? text
    : reserve && max <= 0 ? ""
      : reserve && max <= measure(suffix) ? trim(text, max)
        : `${trim(text, reserve ? max - measure(suffix) : max)}${suffix}`;
const truncateHandoff = (text: string, maxLen: number) => truncateWithSuffix(text, maxLen, HANDOFF_TRUNC_SUFFIX, (s) => s.length, (s, n) => s.slice(0, n));
const truncateHandoffUtf8 = (text: string, maxBytes: number): string => truncateWithSuffix(text, maxBytes, HANDOFF_TRUNC_SUFFIX, (s) => Buffer.byteLength(s, "utf8"), trimUtf8);
const truncateWithCount = (raw: string, maxLen: number) => truncateWithSuffix(raw, maxLen, `\n... [truncated ${raw.length - maxLen} chars]`, (s) => s.length, (s, n) => s.slice(0, n), false);
const stringifyCompact = (v: unknown, maxLen = 2000) => truncateWithCount(typeof v === "string" ? v : JSON.stringify(v) ?? String(v), maxLen);
function summarizeToolResultValue(result: any, maxLen = 6000): string {
  if (!result || typeof result !== "object") return stringifyCompact(result, maxLen);
  if (result.type === "content" && Array.isArray(result.value)) {
    const txt = result.value.map((x: any) => (x?.type === "text" ? String(x.text ?? "") : `[file ${x?.mime ?? ""} ${x?.name ?? ""}]`)).join("\n");
    return truncateWithCount(txt, maxLen);
  }
  return stringifyCompact("value" in result ? result.value : result, maxLen);
}

/** Measures UTF-8 bytes of text-bearing ACP prompt blocks including `"\n\n"` inter-block separators. */
export function measureAcpPromptTextBytes(blocks: readonly AcpContentBlock[]): number {
  let bytes = 0;
  let count = 0;
  for (const b of blocks) {
    if (b.type === "text") {
      bytes += Buffer.byteLength(b.text, "utf8");
      count += 1;
    } else if (b.type === "resource" && typeof b.resource?.text === "string") {
      bytes += Buffer.byteLength(b.resource.text, "utf8");
      count += 1;
    }
  }
  return bytes + (count > 1 ? (count - 1) * 2 : 0);
}

/** Returns remaining UTF-8 byte budget for a prepended handoff block after reserving mandatory prompt blocks. */
export function remainingHandoffByteBudget(
  mandatoryBlocks: readonly AcpContentBlock[],
  options?: { readonly maxPromptBytes?: number; readonly maxHandoffBytes?: number },
): number {
  const envelope = Math.max(0, Math.floor(options?.maxPromptBytes ?? MAX_ACP_PROMPT_BYTES));
  const hasTextBlock = mandatoryBlocks.some((b) => b.type === "text" || (b.type === "resource" && typeof b.resource?.text === "string"));
  const mandatoryBytes = measureAcpPromptTextBytes(mandatoryBlocks) + (hasTextBlock ? 2 : 0);
  const raw = envelope - mandatoryBytes;
  const capped = options?.maxHandoffBytes !== undefined ? Math.min(raw, Math.floor(options.maxHandoffBytes)) : raw;
  return Math.max(0, capped);
}

/** Extracts trimmed summary text from an OpenCode user compaction checkpoint message. */
export function extractCompactionCheckpointText(msg: any): string | undefined {
  let raw = "";
  if (typeof msg?.content === "string") raw = msg.content;
  else if (Array.isArray(msg?.content)) {
    raw = msg.content
      .filter((p: any) => p?.type === "text" && typeof p.text === "string")
      .map((p: any) => p.text)
      .join("\n");
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const match = /<summary>\s*([\s\S]*?)\s*<\/summary>/i.exec(trimmed);
  const extracted = match ? match[1].trim() : trimmed;
  return extracted || undefined;
}

function fitTailEntries(
  entries: readonly string[],
  start: number,
  budget: number,
  measure: (text: string) => number,
  truncate: (text: string, maxLen: number) => string,
) {
  const tail: string[] = [];
  let len = 0, first = entries.length, truncatedLast = false;
  for (let i = entries.length - 1; i >= start; i--) {
    const add = (tail.length > 0 ? 1 : 0) + measure(entries[i]);
    if (len + add <= budget) { tail.unshift(entries[i]); len += add; first = i; }
    else { if (tail.length === 0) { tail.unshift(truncate(entries[i], budget)); first = i; truncatedLast = true; } break; }
  }
  return { tail, omitted: first > start, truncatedLast };
}

/** Formats prior user and assistant text turns into a capped plain-text ACP handoff block. */
export function buildPlainTextHandoffBlock(
  messages: readonly any[],
  options: { readonly mode: "delta" | "full"; readonly maxChars?: number; readonly maxBytes?: number },
): AcpContentBlock | undefined {
  const isDelta = options.mode === "delta";
  const header = isDelta ? "[Context from external-provider turns since your last Antigravity reply (plain text only)]" : "[Conversation handoff from earlier turns in this OpenCode session (plain text only)]";
  const footer = isDelta ? "[End external-provider context]" : "[End conversation handoff]";
  const marker = isDelta ? "[... earlier external turns omitted to stay within handoff budget ...]" : "[... earlier turns omitted to stay within handoff budget ...]";
  const useBytes = options.maxBytes !== undefined;
  const measure = useBytes ? (s: string) => Buffer.byteLength(s, "utf8") : (s: string) => s.length;
  const truncate = useBytes ? truncateHandoffUtf8 : truncateHandoff;
  const headerLen = measure(header), footerLen = measure(footer), markerLen = measure(marker);
  let budget: number;
  if (useBytes) {
    const effectiveMaxBytes = options.maxChars !== undefined
      ? Math.min(Math.floor(options.maxBytes!), Math.floor(options.maxChars))
      : Math.floor(options.maxBytes!);
    if (!Number.isFinite(effectiveMaxBytes) || effectiveMaxBytes < headerLen + footerLen + 32) return undefined;
    budget = effectiveMaxBytes - (headerLen + footerLen + 2);
  } else {
    budget = Math.max(headerLen + footerLen + 32, Math.floor(options.maxChars ?? DEFAULT_HANDOFF_MAX_CHARS)) - (headerLen + footerLen + 2);
  }
  const rendered = new Map<number, string>();
  const renderEntry = (index: number): string => {
    const cached = rendered.get(index);
    if (cached !== undefined) return cached;
    const m = messages[index];
    let entry = "";
    if (m && (m.role === "user" || m.role === "assistant" || m.role === "tool") && !isLocalStatusMessage(m)) {
      let text = "";
      if (typeof m.content === "string") text = scrubSecrets(m.content).trim();
      else if (Array.isArray(m.content)) {
        text = scrubSecrets(m.content.flatMap((p: any) => {
          if (p?.type === "text" && typeof p.text === "string" && p.text) return [p.text];
          if (p?.type === "tool-result") {
            const summary = summarizeToolResultValue(toolResultPayload(p), 1200).trim();
            return [`[${toolResultStatus(p)}] tool \`${String(p?.toolName ?? p?.name ?? "tool")}\`${summary ? `: ${summary}` : ""}`];
          }
          return m.role === "user" && p?.type === "file" ? [`[Attached file: ${String(p.filename ?? "file")}]`] : [];
        }).join("\n")).trim();
      }
      entry = text ? `[${m.role === "user" ? "Historical user" : m.role === "tool" ? "Historical tool" : "Historical assistant"}]: ${text}` : "";
    }
    rendered.set(index, entry);
    return entry;
  };
  const findFirstNonEmpty = (): { index: number; text: string } | undefined => {
    for (let i = 0; i < messages.length; i++) {
      const text = renderEntry(i);
      if (text) return { index: i, text };
    }
    return undefined;
  };
  const suffix: Array<{ index: number; text: string }> = [];
  let suffixLength = 0, stoppedEarly = false;
  for (let index = messages.length - 1; index >= 0; index--) {
    const text = renderEntry(index);
    if (!text) continue;
    suffixLength += (suffix.length > 0 ? 1 : 0) + measure(text);
    suffix.push({ index, text });
    if (suffixLength > budget) { stoppedEarly = true; break; }
  }
  suffix.reverse();
  if (suffix.length === 0) return undefined;
  const texts = suffix.map((entry) => entry.text), lastText = texts[texts.length - 1];
  const block = (body: string): AcpContentBlock => ({ type: "text", text: `${header}\n${body}\n${footer}` });
  const withMarker = (head: string | undefined, tail: readonly string[], omitted: boolean) => [...(head === undefined ? [] : [head]), ...(omitted ? [marker] : []), ...tail].join("\n");
  if (!stoppedEarly) return block(texts.join("\n"));
  const soleFirst = suffix.length === 1 ? findFirstNonEmpty() : undefined;
  if (soleFirst && soleFirst.index === suffix[0].index) return block(truncate(texts[0], budget));
  if (isDelta) {
    const tb = budget - (markerLen + 1);
    return block(tb <= 20 ? truncate(lastText, budget) : withMarker(undefined, fitTailEntries(texts, 0, tb, measure, truncate).tail, true));
  }
  const first = soleFirst ?? findFirstNonEmpty();
  if (!first) return undefined;
  const head = truncate(first.text, Math.max(1, Math.floor(budget * 0.25)));
  const tb = budget - (measure(head) + markerLen + 2);
  if (tb <= 20) return block(truncate(lastText, budget));
  if (first.index === suffix[0].index) {
    const { tail, omitted } = fitTailEntries(texts, 1, tb, measure, truncate);
    return block(withMarker(head, tail, omitted));
  }
  const { tail, truncatedLast } = fitTailEntries(texts, 0, tb, measure, truncate);
  let omitted = true;
  if (truncatedLast && texts.length === 1) {
    omitted = false;
    for (let i = suffix[0].index - 1; i > first.index; i--) if (renderEntry(i)) { omitted = true; break; }
  }
  return block(withMarker(head, tail, omitted));
}

function mergeAdjacentTextParts(parts: any[]): any[] {
  const out: any[] = [];
  for (const part of parts) {
    const prev = out[out.length - 1];
    if (part?.type === "text" && prev?.type === "text" && !part.providerMetadata && !prev.providerMetadata) {
      out[out.length - 1] = { ...prev, text: `${prev.text}\n${part.text}` };
    } else out.push(part);
  }
  return out;
}

function rewriteMsgContents(messages: any[], transform: (msg: any) => any[] | undefined): void {
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!Array.isArray(msg?.content)) continue;
    const next = transform(msg);
    if (next) messages[i] = { ...msg, content: next };
  }
}

/** Rewrites compaction, effort, and provider media ref parts before OpenCode serializes history for ACP. */
export function sanitizeForAcpModel(messages: any[]): void {
  rewriteMsgContents(messages, (msg) => {
    let next: any[] | undefined;
    for (let i = 0; i < msg.content.length; i++) {
      const p = msg.content[i];
      if (p?.type === "compaction") {
        next ??= msg.content.slice(0, i);
        const local = p.provider === ACP_PROVIDER_ID || isLocalStatusMeta(msg);
        const summary = p.text ? `[Prior conversation summary]\n${String(p.text)}` : "[Prior conversation checkpoint]";
        next.push({ type: "text", text: local ? summary : scrubSecrets(summary), ...(local ? { providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } } } : {}) });
      } else if (p?.type === "effort") {
        next ??= msg.content.slice(0, i);
      } else if (p?.type === "media" && p.media?.source?.type === "ref") {
        next ??= msg.content.slice(0, i);
        next.push({ type: "text", text: `[Provider media ref ${String(p.media.source.provider ?? "")}:${String(p.media.source.id ?? "")}]` });
      } else if (next) next.push(p);
    }
    if (!next) return undefined;
    const merged = mergeAdjacentTextParts(next);
    return msg.role === "assistant" && merged.length === 0 ? [{ type: "text", text: "[Prior assistant step]" }] : merged;
  });
}

const nonAcpToolCallTextCache = new WeakMap<object, string>();
const nonAcpToolResultTextCache = new WeakMap<object, string>();
const cachedToolPartText = (cache: WeakMap<object, string>, part: any, build: () => string) => {
  let text = cache.get(part);
  if (text === undefined) { text = scrubSecrets(build()); cache.set(part, text); }
  return { type: "text", text };
};

/** Rewrites Antigravity providerExecuted tool parts into plain text when switching to a non-ACP model. */
export function sanitizeForNonAcpModel(messages: any[]): void {
  rewriteMsgContents(messages, (msg) => {
    if (msg.role !== "assistant") return undefined;
    if (!msg.content.some((p: any) => p?.type === "tool-call" || p?.type === "tool-result")) return undefined;
    const msgIsAcp = hasAcpMeta(msg) || msg.content.some(hasAcpMeta);
    const readCallId = (p: any): string | undefined =>
      typeof p?.toolCallId === "string" ? p.toolCallId : typeof p?.id === "string" ? p.id : undefined;
    const embeddedIds = new Set<string>(msg.content.flatMap((p: any) => {
      if (p?.type !== "tool-result") return [];
      const id = readCallId(p);
      return id ? [id] : [];
    }));
    const rewrittenIds = new Set<string>();
    let changed = false;
    const next = msg.content.map((p: any) => {
      if (!p || typeof p !== "object") return p;
      const name = String(p.toolName ?? p.name ?? "tool"), callId = readCallId(p);
      if (p.type === "tool-call" && (p.providerExecuted === true || Boolean(callId && embeddedIds.has(callId))) && (hasAcpMeta(p) || msgIsAcp || name.startsWith("acp_") || Boolean(callId && embeddedIds.has(callId)))) {
        changed = true;
        if (callId) rewrittenIds.add(callId);
        return cachedToolPartText(nonAcpToolCallTextCache, p, () => `[Antigravity tool call \`${name}\`: ${stringifyCompact(p.input ?? p.args, 1200)}]`);
      }
      if (p.type === "tool-result" && (hasAcpMeta(p) || msgIsAcp || name.startsWith("acp_") || Boolean(callId && rewrittenIds.has(callId)))) {
        changed = true;
        return cachedToolPartText(nonAcpToolResultTextCache, p, () => `[Antigravity tool \`${name}\` ${toolResultStatus(p)}: ${summarizeToolResultValue(toolResultPayload(p))}]`);
      }
      return p;
    });
    if (!changed) return undefined;
    const merged = mergeAdjacentTextParts(next);
    return merged.length > 0 ? merged : [{ type: "text", text: "[Prior Antigravity turn]" }];
  });
}

function extractConversationTitleSource(body: string): string {
  const norm = body.replace(/\r\n?/g, "\n").trim();
  if (!norm) return "";
  const orig = /(?:^|\n)\s*Original request:\s*([\s\S]*?)(?=\n\s*Recent conversation:|$)/i.exec(norm)?.[1].replace(/\s+/g, " ").trim();
  if (orig) return orig;
  const recent = /(?:^|\n)\s*Recent conversation:\s*([\s\S]*)$/i.exec(norm)?.[1] ?? norm;
  const user = /(?:^|\n)\s*User:\s*([^\n]+)/i.exec(recent)?.[1].replace(/\s+/g, " ").trim();
  return user || recent.replace(/^(?:User|Assistant):\s*/i, "").replace(/\s+/g, " ").trim();
}

/** Derives a short session title locally from the first user message or `<conversation>` prompt without calling `agy`. */
export function summarizeTitleFromMessages(messages: readonly any[]): string | undefined {
  for (const msg of messages) {
    if (msg?.role !== "user") continue;
    let text = "";
    if (typeof msg.content === "string") {
      text = msg.content;
    } else if (Array.isArray(msg.content)) {
      const textParts = msg.content.flatMap((p: any) => (p?.type === "text" && typeof p.text === "string" && p.text.trim().length > 0 ? [p.text as string] : []));
      const nonSkillParts = textParts.filter((part) => !ATTACHED_SKILL_CONTENT_RE.test(part));
      text = (nonSkillParts.length > 0 ? nonSkillParts : textParts).join(" ");
    }
    if (!text) continue;
    const msgIdx = text.search(/<message>/i), convIdx = text.search(/<conversation>/i);
    if (/^\s*Here is the conversation so far:/i.test(text) || (convIdx !== -1 && !/^\s*Here is the first message of the conversation:/i.test(text) && (msgIdx === -1 || convIdx < msgIdx))) {
      const wrapped = /<conversation>([\s\S]*?)<\/conversation>/i.exec(text)?.[1];
      text = extractConversationTitleSource(wrapped ?? text.replace(/^\s*Here is the conversation so far:\s*(?:<conversation>\s*)?/i, "").replace(/<\/conversation>\s*$/i, ""));
    } else {
      text = /<message>([\s\S]*?)<\/message>/i.exec(text)?.[1] ?? text.replace(/^\s*Here is the first message of the conversation:\s*(?:<message>\s*)?/i, "").replace(/<\/message>\s*$/i, "");
    }
    if (/<skill_content\b/i.test(text)) {
      const withoutSkill = text.replace(INLINE_SKILL_CONTENT_RE, " ").replace(/\s+/g, " ").trim();
      if (withoutSkill) text = withoutSkill;
    }
    text = text.replace(/\s+/g, " ").trim();
    if (!text) continue;
    text = scrubSecrets(text);
    if (!text) continue;
    if (text.length <= 60) return text;
    const slice = text.slice(0, 57), lastSpace = slice.lastIndexOf(" ");
    return `${(lastSpace >= 24 ? slice.slice(0, lastSpace) : slice).replace(/[\s,.;:!?-]+$/, "") || slice.trimEnd()}...`;
  }
  return undefined;
}
