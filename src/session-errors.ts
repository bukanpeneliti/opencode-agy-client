import { APICallError, type LanguageModelV3FinishReason } from "@ai-sdk/provider";
import { AcpTimeoutError } from "./acp-client.js";
import { isAbortError, scrubSecrets } from "./binary.js";
import { classifyQuotaError, isGlobalBreakerError, isTosDisabledError, parseQuotaRetrySeconds } from "./prompt-guard.js";

export type UnifiedFinishReason = LanguageModelV3FinishReason["unified"];

const ACP_API_ERROR_URL = "acp://agy";

interface AcpApiCallErrorOptions {
  readonly message: string;
  readonly statusCode: number;
  readonly retryAfterSeconds?: number;
  readonly errorCode?: string;
  readonly cause?: unknown;
}

/** Builds a typed non-retryable `@ai-sdk/provider` `APICallError` for hard upstream ACP failures. */
export function createAcpApiCallError(options: AcpApiCallErrorOptions): APICallError {
  const message = scrubSecrets(options.message).trim() || "Antigravity API error";
  const retryAfterSec = typeof options.retryAfterSeconds === "number" && Number.isFinite(options.retryAfterSeconds) && options.retryAfterSeconds > 0 ? Math.ceil(options.retryAfterSeconds) : undefined;
  return new APICallError({
    message,
    url: ACP_API_ERROR_URL,
    requestBodyValues: {},
    statusCode: options.statusCode,
    responseHeaders: { "content-type": "application/json", ...(retryAfterSec !== undefined ? { "retry-after": String(retryAfterSec) } : {}) },
    responseBody: JSON.stringify({ error: { message, ...(options.errorCode ? { code: options.errorCode } : {}) } }),
    isRetryable: false,
    ...(options.cause !== undefined ? { cause: options.cause } : {}),
  });
}

const CONTEXT_OVERFLOW_RE =
  /(?:prompt|input)\s+is\s+too\s+long|context[_\s-]?length[_\s-]?exceeded|context\s+window\s+exceeded|exceeds\s+(?:the\s+)?(?:model'?s?\s+)?(?:maximum\s+)?context\s+(?:length|window)|input\s+token\s+count.*exceeds|maximum\s+(?:prompt|context)\s+length|token\s+limit\s+exceeded|model_context_window_exceeded|too\s+many\s+tokens(?!\s*(?:per\s+day)?,\s*please\s+wait)|\[400001\]\s*Input tokens\s*\(\d+\)\s*(?:exceed|plus\s+max_tokens)|Input too long.*context limit\s+\d+\s+tokens\s+exceeded/i;
const RATE_EXCLUSION_RE = /rate[_\s-]?limit|too\s+many\s+requests|throttling\s+error|too\s+many\s+tokens\s*,\s*please\s+wait|too\s+many\s+tokens\s+per\s+(?:milliseconds?|seconds?|minutes?|hours?|days?|ms|secs?|mins?|hrs?)|tokens?\s+per\s+(?:milliseconds?|seconds?|minutes?|hours?|days?|ms|secs?|mins?|hrs?)|RESOURCE_EXHAUSTED|\(code\s+429\)|\b429\b/i;

type ErrorMatch = { readonly statusCode: number; readonly errorCode: string; readonly retryAfter?: number };

interface StructuredAcpError {
  readonly statusCode?: number;
  readonly retryAfter?: number;
  readonly signal: string;
  readonly serializedData: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const positiveFiniteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
const validHttpStatusCode = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599 ? value : undefined;

function readStructuredAcpError(error: unknown): StructuredAcpError {
  const rawData = error && (typeof error === "object" || typeof error === "function") ? (error as { acpData?: unknown }).acpData : undefined;
  let data: Record<string, unknown> | undefined;
  if (isRecord(rawData)) data = rawData;
  else if (typeof rawData === "string") {
    try { const parsed: unknown = JSON.parse(rawData); if (isRecord(parsed)) data = parsed; } catch { data = undefined; }
  }
  const nested = data && isRecord(data.error) ? data.error : undefined;
  const statusCode = validHttpStatusCode(data?.statusCode) ?? validHttpStatusCode(data?.status) ?? validHttpStatusCode(nested?.statusCode) ?? validHttpStatusCode(nested?.status);
  const retryAfter = positiveFiniteNumber(data?.retryAfterSeconds) ?? positiveFiniteNumber(data?.retryAfter) ?? positiveFiniteNumber(nested?.retryAfterSeconds) ?? positiveFiniteNumber(nested?.retryAfter);
  let serializedData = "";
  if (typeof rawData === "string") serializedData = rawData.trim();
  else if (rawData !== undefined) {
    try { serializedData = JSON.stringify(rawData) ?? ""; } catch { serializedData = String(rawData); }
  }
  const texts = data ? [data.code, data.status, data.message, nested?.code, nested?.status, nested?.message] : [];
  const codeTexts = texts.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim());
  return { statusCode, retryAfter, signal: [serializedData, ...codeTexts].filter(Boolean).join("\n"), serializedData };
}

const QUOTA_ALLOWANCE_RETRY_SECONDS = 300;

const isAllowanceRetry = (retryAfter?: number): boolean => typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter >= QUOTA_ALLOWANCE_RETRY_SECONDS;

function quota429Match(msg: string, retryAfter?: number): ErrorMatch {
  const isRateLimit = !/NON_RETRYABLE_QUOTA_EXCEEDED/i.test(msg) && !isAllowanceRetry(retryAfter) && classifyQuotaError(msg).kind === "burst";
  return { statusCode: 429, errorCode: isRateLimit ? "rate_limit_exceeded" : "insufficient_quota", ...(retryAfter !== undefined ? { retryAfter } : {}) };
}

function classifySpecificUpstreamError(msg: string, retryAfter?: number): ErrorMatch | undefined {
  if (CONTEXT_OVERFLOW_RE.test(msg) && !RATE_EXCLUSION_RE.test(msg)) return { statusCode: 400, errorCode: "context_length_exceeded" };
  if (isTosDisabledError(msg)) return { statusCode: 403, errorCode: "permission_denied" };
  if (isGlobalBreakerError(msg)) return { statusCode: 403, errorCode: "permission_denied", ...(retryAfter !== undefined ? { retryAfter } : {}) };
  if (/\b413\b|payload\s+too\s+large|request\s+entity\s+too\s+large|request\s+(?:body\s+)?(?:is\s+)?too\s+large/i.test(msg)) return classifyStructuredStatus(413, msg);
  if (/content[_\s-]?policy|content[_\s-]?filter|prohibited_content|moderation_blocked|violating our usage policy|blocked by content filtering/i.test(msg)) return { statusCode: 400, errorCode: "content_policy_violation" };
  if (/\b403\b|\bforbidden\b/i.test(msg)) return classifyStructuredStatus(403, msg, retryAfter);
  if (/\b401\b|\bunauthenticated\b|\bunauthorized\b|invalid\s+api\s+key|api_key_invalid|authentication\s+(?:failed|error|required)|invalid\s+credentials|not\s+logged\s+in|login\s+required|(?:gemini[_\s-]?)?api[_\s-]?key[^\n]{0,40}?\b(?:missing|unset|not\s+set|not\s+configured|required)\b|missing\s+(?:required\s+)?(?:gemini[_\s-]?)?api[_\s-]?key/i.test(msg)) return classifyStructuredStatus(401, msg);
  if (/\b429\b|RESOURCE_EXHAUSTED|NON_RETRYABLE_QUOTA_EXCEEDED|too\s+many\s+requests|rate[_\s-]?limit|quota\s+(?:exceeded|exhausted|reached)|usage\s+limit\s+reached/i.test(msg) || RATE_EXCLUSION_RE.test(msg)) return quota429Match(msg, retryAfter);
  if (/\b503\b|\b529\b|\bUNAVAILABLE\b|overloaded|at\s+capacity|service\s+unavailable|temporarily\s+unavailable/i.test(msg)) return classifyStructuredStatus(/\b529\b/.test(msg) ? 529 : 503, msg, retryAfter);
  if (/\b504\b|\b408\b|DEADLINE_EXCEEDED|gateway\s+timeout|request\s+timed?\s*out/i.test(msg)) return classifyStructuredStatus(/\b408\b/.test(msg) ? 408 : 504, msg);
  if (/\b400\b|\b404\b|INVALID_ARGUMENT|invalid[_\s-]?request|model[_\s-]?not[_\s-]?found|unknown\s+model\s+key/i.test(msg)) {
    const notFound = /\b404\b|model[_\s-]?not[_\s-]?found|unknown\s+model\s+key/i.test(msg);
    return classifyStructuredStatus(notFound ? 404 : 400, msg);
  }
  const status5xx = /\b(50[0-9])\b/.exec(msg);
  return status5xx ? classifyStructuredStatus(Number(status5xx[1]), msg) : undefined;
}

function classifyStructuredStatus(statusCode: number, signal: string, retryAfter?: number): ErrorMatch {
  if (statusCode === 413) return { statusCode: 413, errorCode: "request_too_large" };
  if (statusCode === 403) return { statusCode: 403, errorCode: "permission_denied", ...(retryAfter !== undefined ? { retryAfter } : {}) };
  if (statusCode === 401) return { statusCode: 401, errorCode: "authentication_error" };
  if (statusCode === 429) return quota429Match(signal, retryAfter);
  if (statusCode === 503 || statusCode === 529) return { statusCode, errorCode: "overloaded_error", ...(retryAfter !== undefined ? { retryAfter } : {}) };
  if (statusCode === 408 || statusCode === 504) return { statusCode, errorCode: "server_error" };
  if (statusCode === 404) return { statusCode: 404, errorCode: "model_not_found" };
  return { statusCode, errorCode: statusCode >= 500 ? "server_error" : "invalid_request_error" };
}

function classifyUpstreamError(msg: string, retryAfter?: number, structured?: StructuredAcpError, acpCode?: unknown, isTimeout = false): ErrorMatch {
  const specific = classifySpecificUpstreamError(msg, retryAfter);
  if (specific) return specific;
  if (structured?.statusCode !== undefined) return classifyStructuredStatus(structured.statusCode, msg, retryAfter);
  if (isTimeout) return { statusCode: 504, errorCode: "server_error" };
  if (acpCode === -32800) return { statusCode: 499, errorCode: "request_cancelled" };
  if (acpCode === -32000) return { statusCode: 401, errorCode: "authentication_error" };
  if (acpCode === -32002) return { statusCode: 404, errorCode: "invalid_request_error" };
  if (acpCode === -32602 || acpCode === -32600) return { statusCode: 400, errorCode: "invalid_request_error" };
  return { statusCode: 500, errorCode: "server_error" };
}

/** Converts a raw upstream/ACP error into a typed non-retryable `APICallError` with HTTP status classification. */
export function toUpstreamApiCallError(error: unknown): APICallError {
  if (APICallError.isInstance(error)) {
    const message = scrubSecrets(error.message);
    const responseBody = typeof error.responseBody === "string" ? scrubSecrets(error.responseBody) : error.responseBody;
    if (error.isRetryable === false && typeof error.statusCode === "number" && error.statusCode >= 400 && message === error.message && responseBody === error.responseBody) return error;
    return new APICallError({
      message,
      url: error.url || ACP_API_ERROR_URL,
      requestBodyValues: error.requestBodyValues ?? {},
      statusCode: typeof error.statusCode === "number" && error.statusCode >= 400 ? error.statusCode : 500,
      responseHeaders: error.responseHeaders,
      responseBody,
      isRetryable: false,
      cause: error,
      data: error.data,
    });
  }
  const message = error instanceof Error ? error.message : String(error ?? "Antigravity API error");
  const structured = readStructuredAcpError(error);
  const acpCode = error && (typeof error === "object" || typeof error === "function") ? (error as { acpCode?: unknown }).acpCode : undefined;
  const isTimeout = error instanceof AcpTimeoutError || (typeof error === "object" && error !== null && "acpTimeout" in error && (error as { acpTimeout?: unknown }).acpTimeout === true);
  const signal = structured.signal ? `${message}\n${structured.signal}` : message;
  const retryAfter = structured.retryAfter ?? parseQuotaRetrySeconds(message) ?? (structured.serializedData ? parseQuotaRetrySeconds(structured.serializedData) : undefined);
  const matched = acpCode === -32800 || isAbortError(error) ? { statusCode: 499, errorCode: "request_cancelled" } : classifyUpstreamError(signal, retryAfter, structured, acpCode, isTimeout);
  return createAcpApiCallError({
    message,
    statusCode: matched.statusCode,
    errorCode: matched.errorCode,
    ...(matched.retryAfter !== undefined ? { retryAfterSeconds: matched.retryAfter } : {}),
    cause: error instanceof Error ? error : undefined,
  });
}

const STOP_REASONS: Record<string, UnifiedFinishReason> = {
  max_tokens: "length",
  refusal: "content-filter",
  error: "error",
};

/** Maps an ACP stopReason into an AI SDK v3 unified finish reason while preserving the raw string. */
export function mapAcpStopReason(raw?: string): { readonly unified: UnifiedFinishReason; readonly raw: string } {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  return trimmed ? { unified: (Object.hasOwn(STOP_REASONS, trimmed) ? STOP_REASONS[trimmed] : undefined) ?? "stop", raw: trimmed } : { unified: "stop", raw: "end_turn" };
}
