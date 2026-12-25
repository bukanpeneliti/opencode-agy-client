import { APICallError, type LanguageModelV3FinishReason } from "@ai-sdk/provider";
import { scrubSecrets } from "./binary.js";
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
  const retryAfterSec =
    typeof options.retryAfterSeconds === "number" && Number.isFinite(options.retryAfterSeconds) && options.retryAfterSeconds > 0
      ? Math.ceil(options.retryAfterSeconds)
      : undefined;
  return new APICallError({
    message,
    url: ACP_API_ERROR_URL,
    requestBodyValues: {},
    statusCode: options.statusCode,
    responseHeaders: {
      "content-type": "application/json",
      ...(retryAfterSec !== undefined ? { "retry-after": String(retryAfterSec) } : {}),
    },
    responseBody: JSON.stringify({ error: { message, ...(options.errorCode ? { code: options.errorCode } : {}) } }),
    isRetryable: false,
    ...(options.cause !== undefined ? { cause: options.cause } : {}),
  });
}

const CONTEXT_OVERFLOW_RE =
  /(?:prompt|input)\s+is\s+too\s+long|context[_\s-]?length[_\s-]?exceeded|context\s+window\s+exceeded|exceeds\s+(?:the\s+)?(?:model'?s?\s+)?(?:maximum\s+)?context\s+(?:length|window)|input\s+token\s+count.*exceeds|maximum\s+(?:prompt|context)\s+length|token\s+limit\s+exceeded|model_context_window_exceeded|too\s+many\s+tokens(?!\s*(?:per\s+day)?,\s*please\s+wait)/i;
const RATE_EXCLUSION_RE = /rate[_\s-]?limit|too\s+many\s+requests|throttling\s+error/i;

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
  const data = isRecord(rawData) ? rawData : undefined;
  const nestedError = data && isRecord(data.error) ? data.error : undefined;
  const statusCode = validHttpStatusCode(data?.statusCode) ?? validHttpStatusCode(data?.status) ?? validHttpStatusCode(nestedError?.statusCode) ?? validHttpStatusCode(nestedError?.status);
  const retryAfter = positiveFiniteNumber(data?.retryAfterSeconds) ?? positiveFiniteNumber(data?.retryAfter) ?? positiveFiniteNumber(nestedError?.retryAfterSeconds) ?? positiveFiniteNumber(nestedError?.retryAfter);
  let serializedData = "";
  if (typeof rawData === "string") serializedData = rawData.trim();
  else if (rawData !== undefined) {
    try { serializedData = JSON.stringify(rawData) ?? ""; } catch { serializedData = String(rawData); }
  }
  const codeTexts: string[] = [];
  const addText = (value: unknown) => { if (typeof value === "string" && value.trim()) codeTexts.push(value.trim()); };
  if (data) {
    addText(data.code); addText(data.status); addText(data.message);
    if (nestedError) { addText(nestedError.code); addText(nestedError.status); addText(nestedError.message); }
  }
  return {
    statusCode,
    retryAfter,
    signal: [serializedData, ...codeTexts].filter(Boolean).join("\n"),
    serializedData,
  };
}

function classifySpecificUpstreamError(msg: string, retryAfter?: number): ErrorMatch | undefined {
  if (CONTEXT_OVERFLOW_RE.test(msg) && !RATE_EXCLUSION_RE.test(msg)) {
    return { statusCode: 400, errorCode: "context_length_exceeded" };
  }
  if (isTosDisabledError(msg)) {
    return { statusCode: 403, errorCode: "permission_denied" };
  }
  if (isGlobalBreakerError(msg)) {
    return { statusCode: 403, errorCode: "permission_denied", ...(retryAfter !== undefined ? { retryAfter } : {}) };
  }
  if (/\b413\b|payload\s+too\s+large|request\s+entity\s+too\s+large|request\s+(?:body\s+)?(?:is\s+)?too\s+large/i.test(msg)) {
    return { statusCode: 413, errorCode: "request_too_large" };
  }
  if (/content[_\s-]?policy|content[_\s-]?filter|prohibited_content|moderation_blocked|violating our usage policy|blocked by content filtering/i.test(msg)) {
    return { statusCode: 400, errorCode: "content_policy_violation" };
  }
  if (/\b403\b|\bforbidden\b/i.test(msg)) {
    return { statusCode: 403, errorCode: "permission_denied", ...(retryAfter !== undefined ? { retryAfter } : {}) };
  }
  if (/\b401\b|\bunauthenticated\b|\bunauthorized\b|invalid\s+api\s+key|api_key_invalid|authentication\s+(?:failed|error|required)|invalid\s+credentials|not\s+logged\s+in|login\s+required/i.test(msg)) {
    return { statusCode: 401, errorCode: "authentication_error" };
  }
  if (/\b429\b|RESOURCE_EXHAUSTED|too\s+many\s+requests|rate[_\s-]?limit|quota\s+(?:exceeded|exhausted|reached)|usage\s+limit\s+reached/i.test(msg)) {
    return { statusCode: 429, errorCode: classifyQuotaError(msg).kind === "burst" ? "rate_limit_exceeded" : "insufficient_quota", ...(retryAfter !== undefined ? { retryAfter } : {}) };
  }
  if (/\b503\b|\b529\b|\bUNAVAILABLE\b|overloaded|at\s+capacity|service\s+unavailable|temporarily\s+unavailable/i.test(msg)) {
    return { statusCode: /\b529\b/.test(msg) ? 529 : 503, errorCode: "overloaded_error", ...(retryAfter !== undefined ? { retryAfter } : {}) };
  }
  if (/\b504\b|\b408\b|DEADLINE_EXCEEDED|gateway\s+timeout|request\s+timed?\s*out/i.test(msg)) {
    return { statusCode: /\b408\b/.test(msg) ? 408 : 504, errorCode: "server_error" };
  }
  if (/\b400\b|\b404\b|INVALID_ARGUMENT|invalid[_\s-]?request|model[_\s-]?not[_\s-]?found|unknown\s+model\s+key/i.test(msg)) {
    const notFound = /\b404\b|model[_\s-]?not[_\s-]?found|unknown\s+model\s+key/i.test(msg);
    return { statusCode: notFound ? 404 : 400, errorCode: notFound ? "model_not_found" : "invalid_request_error" };
  }
  const status5xx = /\b(50[0-9])\b/.exec(msg);
  return status5xx ? { statusCode: Number(status5xx[1]), errorCode: "server_error" } : undefined;
}

function classifyStructuredStatus(statusCode: number, signal: string, retryAfter?: number): ErrorMatch {
  if (statusCode === 413) return { statusCode: 413, errorCode: "request_too_large" };
  if (statusCode === 403) return { statusCode: 403, errorCode: "permission_denied", ...(retryAfter !== undefined ? { retryAfter } : {}) };
  if (statusCode === 401) return { statusCode: 401, errorCode: "authentication_error" };
  if (statusCode === 429) return { statusCode: 429, errorCode: classifyQuotaError(signal).kind === "burst" ? "rate_limit_exceeded" : "insufficient_quota", ...(retryAfter !== undefined ? { retryAfter } : {}) };
  if (statusCode === 503 || statusCode === 529) return { statusCode, errorCode: "overloaded_error", ...(retryAfter !== undefined ? { retryAfter } : {}) };
  if (statusCode === 408 || statusCode === 504) return { statusCode, errorCode: "server_error" };
  if (statusCode === 404) return { statusCode: 404, errorCode: "model_not_found" };
  return { statusCode, errorCode: statusCode >= 500 ? "server_error" : "invalid_request_error" };
}

function classifyUpstreamError(msg: string, retryAfter?: number, structured?: StructuredAcpError, acpCode?: unknown): ErrorMatch {
  const specific = classifySpecificUpstreamError(msg, retryAfter);
  if (specific) return specific;
  if (structured?.statusCode !== undefined) return classifyStructuredStatus(structured.statusCode, msg, retryAfter);
  if (acpCode === -32000) return { statusCode: 401, errorCode: "authentication_error" };
  if (acpCode === -32002) return { statusCode: 404, errorCode: "invalid_request_error" };
  if (acpCode === -32602 || acpCode === -32600) return { statusCode: 400, errorCode: "invalid_request_error" };
  return { statusCode: 500, errorCode: "server_error" };
}

/** Converts a raw upstream/ACP error into a typed non-retryable `APICallError` with HTTP status classification. */
export function toUpstreamApiCallError(error: unknown): APICallError {
  if (APICallError.isInstance(error)) {
    if (error.isRetryable === false && typeof error.statusCode === "number" && error.statusCode >= 400) return error;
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
  const message = error instanceof Error ? error.message : String(error ?? "Antigravity API error");
  const structured = readStructuredAcpError(error);
  const acpCode = error && (typeof error === "object" || typeof error === "function") ? (error as { acpCode?: unknown }).acpCode : undefined;
  const signal = structured.signal ? `${message}\n${structured.signal}` : message;
  const retryAfter = structured.retryAfter ?? parseQuotaRetrySeconds(message) ?? (structured.serializedData ? parseQuotaRetrySeconds(structured.serializedData) : undefined);
  const matched = classifyUpstreamError(signal, retryAfter, structured, acpCode);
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
  return trimmed ? { unified: STOP_REASONS[trimmed] ?? "stop", raw: trimmed } : { unified: "stop", raw: "end_turn" };
}
