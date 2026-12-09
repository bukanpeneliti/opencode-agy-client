import path from "node:path";
import { pathToFileURL } from "node:url";
import type { AcpContentBlock } from "./acp-client.js";
import { scrubSecrets } from "./security.mjs";

export const ACP_PROVIDER_ID = "agy-client";
export const PLUGIN_ID = "opencode-agy-client";
export const DEFAULT_HANDOFF_MAX_CHARS = 64_000;
export const DEFAULT_BACKGROUND_RESULT_MAX_BYTES = 32_768;

export const API_ERROR_ABORT_PATTERN =
  /API error \(attempt \d+\)|RESOURCE_EXHAUSTED|Individual quota reached|(?:5-hour\s+(?:third-party\s+)?)?usage limit reached|disabled in this account for violation of Terms of Service|\(code 429\)|\(code 403\)|PERMISSION_DENIED/i;

export const ACP_STREAM_API_ERROR_NOTICE_PATTERN =
  /^\s*(?:⚠\uFE0F?\s*)?(?:API error \(attempt \d+\)|RESOURCE_EXHAUSTED\b|Individual quota reached|(?:5-hour\s+(?:third-party\s+)?)?usage limit reached|[^\n]*disabled in this account for violation of Terms of Service|Error:\s*(?:API error|.*(?:RESOURCE_EXHAUSTED|PERMISSION_DENIED|\(code (?:403|429)\)|Individual quota reached|(?:5-hour\s+(?:third-party\s+)?)?usage limit reached|disabled in this account for violation of Terms of Service)))/i;

export const ACP_STREAM_WARNING_RATE_LIMIT_PATTERN =
  /^\s*⚠\uFE0F?\s*(?:API error \(attempt \d+\):[^\n]*|RESOURCE_EXHAUSTED\s*\(code 429\)[^\n]*|(?:5-hour\s+(?:third-party\s+)?)?usage limit reached[^\n]*|[^\n]*disabled in this account for violation of Terms of Service[^\n]*)\s*$/i;

export type QuotaBucket = "claude-gpt" | "gemini" | "other";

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

/** Derives a short session title locally from the first user message without calling `agy`. */
export function summarizeTitleFromMessages(messages: readonly any[]): string | undefined {
  for (const msg of messages) {
    if (msg?.role !== "user" || !Array.isArray(msg.content)) continue;
    let text = msg.content.filter((p: any) => p?.type === "text" && typeof p.text === "string").map((p: any) => p.text).join(" ");
    const wrapped = /<message>([\s\S]*?)<\/message>/i.exec(text);
    text = wrapped
      ? wrapped[1]
      : text.replace(/^\s*Here is the first message of the conversation:\s*(?:<message>\s*)?/i, "").replace(/<\/message>\s*$/i, "");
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
