import path from "node:path";
import { pathToFileURL } from "node:url";
import type { AcpContentBlock } from "./acp-client.js";
import { scrubSecrets } from "./binary.js";

export const ACP_PROVIDER_ID = "opencode-agy-client";
export const DEFAULT_HANDOFF_MAX_CHARS = 16_000;

export const API_ERROR_ABORT_PATTERN =
  /API error \(attempt \d+\)|RESOURCE_EXHAUSTED|Individual quota reached|\(code 429\)|\(code 403\)|PERMISSION_DENIED/i;

export const ACP_STREAM_API_ERROR_NOTICE_PATTERN =
  /^\s*(?:API error \(attempt \d+\)|Error:\s*(?:API error|.*(?:RESOURCE_EXHAUSTED|PERMISSION_DENIED|\(code (?:403|429)\)|Individual quota reached)))/i;

export type QuotaBucket = "claude-gpt" | "gemini" | "other";

export function isGlobalBreakerError(message: string): boolean {
  return /\(code 403\)|PERMISSION_DENIED/i.test(message);
}

/**
 * Returns true when the given Antigravity model ID represents an Orchestrator model.
 */
export function isOrchestratorModel(modelID?: string): boolean {
  return typeof modelID === "string" && /orchestrator/i.test(modelID);
}

export function quotaBucketForModel(modelID: string): QuotaBucket {
  const id = (modelID ?? "").toLowerCase();
  if (id.includes("claude") || id.includes("gpt")) return "claude-gpt";
  if (id.includes("gemini") || isOrchestratorModel(id)) return "gemini";
  return "other";
}

const KNOWN_PATH_PREFIXES = [
  "/tmp/",
  "/var/",
  "/home/",
  "/Users/",
  "/etc/",
  "/usr/",
  "/opt/",
  "./",
  "../",
  "~/",
] as const;

function isInlineBase64(data: string): boolean {
  if (data.length < 32 || data.length % 4 !== 0) return false;
  if (/\s/.test(data)) return false;
  if (data.includes("://")) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(data)) return false;
  if (data.includes("\\")) return false;
  for (const prefix of KNOWN_PATH_PREFIXES) {
    if (data.startsWith(prefix)) return false;
  }
  if (data.startsWith("/") && !data.startsWith("/9j/")) {
    const rest = data.slice(1);
    if (rest.includes("/")) {
      const segments = data.split("/").filter(Boolean);
      if (
        segments.length >= 2 &&
        segments.every((seg) => /^[A-Za-z0-9_.\-]+$/.test(seg)) &&
        !/[+=]/.test(data)
      ) {
        return false;
      }
    }
  }
  return /^[A-Za-z0-9+/]*={0,2}$/.test(data);
}

function fileDataToBase64(data: unknown): string | undefined {
  if (data instanceof Uint8Array) {
    return Buffer.from(data).toString("base64");
  }
  if (typeof data === "string") {
    if (data.startsWith("data:")) {
      const match = /^data:[^;]+;base64,(.*)$/s.exec(data);
      if (!match) return undefined;
      const payload = match[1];
      if (!payload || payload.length === 0) return undefined;
      if (/\s/.test(payload) || payload.length % 4 !== 0) return undefined;
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) return undefined;
      return payload;
    }
    if (isInlineBase64(data)) return data;
  }
  return undefined;
}

const MAX_EMBEDDED_TEXT_BYTES = 64 * 1024;
const MAX_EMBEDDED_PDF_BASE64_CHARS = 14_000_000;

function localPathToFileUri(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /\r|\n/.test(trimmed)) return undefined;
  if (trimmed.startsWith("data:") || trimmed.includes("://")) return undefined;
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) {
    return new URL(`file:///${path.win32.normalize(trimmed).replace(/\\/g, "/").split("/").map(encodeURIComponent).join("/").replace(/^([a-zA-Z])%3A/i, "$1:")}`).href;
  }
  if (trimmed.startsWith("/") && !trimmed.startsWith("//") && !trimmed.startsWith("/9j/") && !isInlineBase64(trimmed)) {
    if (process.platform !== "win32") {
      return pathToFileURL(trimmed).href;
    }
    const encoded = trimmed
      .split("/")
      .map((seg, i) => (i === 0 ? "" : encodeURIComponent(seg)))
      .join("/");
    return `file://${encoded}`;
  }
  return undefined;
}

function isTextLikeMediaType(mediaType: unknown): boolean {
  if (typeof mediaType !== "string") return false;
  const mime = mediaType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!mime) return false;
  if (mime.startsWith("text/")) return true;
  if (
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/yaml" ||
    mime === "application/x-yaml" ||
    mime === "application/javascript" ||
    mime === "application/typescript"
  ) {
    return true;
  }
  return mime.endsWith("+json") || mime.endsWith("+xml");
}

function fileDataToText(data: unknown): string | undefined {
  if (data instanceof Uint8Array) {
    const slice = data.byteLength > MAX_EMBEDDED_TEXT_BYTES
      ? data.subarray(0, MAX_EMBEDDED_TEXT_BYTES)
      : data;
    const text = Buffer.from(slice).toString("utf8");
    return text.length > 0 ? text : undefined;
  }
  if (typeof data === "string" && data.length > 0) {
    if (data.startsWith("data:")) {
      const b64Match = /^data:[^;]+;base64,(.*)$/s.exec(data);
      if (b64Match?.[1]) {
        const decoded = Buffer.from(b64Match[1], "base64");
        const slice = decoded.byteLength > MAX_EMBEDDED_TEXT_BYTES
          ? decoded.subarray(0, MAX_EMBEDDED_TEXT_BYTES)
          : decoded;
        const text = slice.toString("utf8");
        return text.length > 0 ? text : undefined;
      }
      const comma = data.indexOf(",");
      if (comma !== -1) {
        const raw = data.slice(comma + 1);
        return raw.length > 0 ? raw.slice(0, MAX_EMBEDDED_TEXT_BYTES) : undefined;
      }
      return undefined;
    }
    return data.length > MAX_EMBEDDED_TEXT_BYTES ? data.slice(0, MAX_EMBEDDED_TEXT_BYTES) : data;
  }
  return undefined;
}

/**
 * Returns the trailing contiguous non-system user messages from a prompt array.
 */
export function extractTrailingUserMessages(prompt: readonly any[]): any[] {
  const nonSystem = prompt.filter((m) => m?.role !== "system");
  let firstTrailingUserIdx = nonSystem.length;
  while (firstTrailingUserIdx > 0 && nonSystem[firstTrailingUserIdx - 1]?.role === "user") {
    firstTrailingUserIdx--;
  }
  return firstTrailingUserIdx < nonSystem.length ? nonSystem.slice(firstTrailingUserIdx) : [];
}

/**
 * Extracts trailing user messages' text, images, and optional embedded resources; never includes system messages or prior turns.
 */
export function buildThinPromptBlocks(
  prompt: readonly any[],
  options?: { readonly embeddedContext?: boolean },
): AcpContentBlock[] {
  const trailingUserMsgs = extractTrailingUserMessages(prompt);
  if (trailingUserMsgs.length === 0) {
    return [{ type: "text", text: "Continue." }];
  }
  const allowEmbedded = options?.embeddedContext !== false;
  const blocks: AcpContentBlock[] = [];

  for (const userMsg of trailingUserMsgs) {
    if (!userMsg || !Array.isArray(userMsg.content)) continue;
    for (const part of userMsg.content) {
      if (part?.type === "text" && typeof part.text === "string") {
        if (part.text.length > 0) {
          blocks.push({ type: "text", text: part.text });
        }
      } else if (part?.type === "file") {
        const b64 = fileDataToBase64(part.data);
        const rawMime =
          typeof part.mediaType === "string"
            ? part.mediaType.split(";")[0]?.trim().toLowerCase() ?? ""
            : "";
        const rawUri =
          typeof part.data === "string" && part.data.startsWith("file://")
            ? part.data
            : typeof part.url === "string" && part.url.startsWith("file://")
              ? part.url
              : localPathToFileUri(part.data) ?? localPathToFileUri(part.url);
        if (typeof part.mediaType === "string" && part.mediaType.startsWith("image/") && b64) {
          blocks.push({ type: "image", data: b64, mimeType: part.mediaType });
        } else if (allowEmbedded && rawUri) {
          blocks.push({
            type: "resource_link",
            uri: rawUri,
            ...(typeof part.filename === "string" ? { name: part.filename } : {}),
            ...(typeof part.mediaType === "string" ? { mimeType: part.mediaType } : {}),
          });
        } else if (
          allowEmbedded &&
          rawMime === "application/pdf" &&
          b64 &&
          b64.length <= MAX_EMBEDDED_PDF_BASE64_CHARS
        ) {
          blocks.push({
            type: "resource",
            resource: {
              uri: `file:///${encodeURIComponent(String(part.filename ?? "document.pdf"))}`,
              mimeType: "application/pdf",
              blob: b64,
            },
          });
        } else if (allowEmbedded && isTextLikeMediaType(part.mediaType)) {
          const text = fileDataToText(part.data);
          if (text) {
            blocks.push({
              type: "resource",
              resource: {
                uri: `file:///${encodeURIComponent(String(part.filename ?? "attachment"))}`,
                mimeType: part.mediaType,
                text,
              },
            });
            continue;
          }
          blocks.push({
            type: "text",
            text: `[Attached file: ${part.filename ?? "file"} (${part.mediaType ?? "unknown"})]`,
          });
        } else {
          blocks.push({
            type: "text",
            text: `[Attached file: ${part.filename ?? "file"} (${part.mediaType ?? "unknown"})]`,
          });
        }
      }
    }
  }

  if (blocks.length === 0) {
    blocks.push({ type: "text", text: "Continue." });
  }
  return blocks;
}

function hasAcpMarker(msg: any): boolean {
  if (!msg || msg.role !== "assistant") return false;
  if (msg.providerOptions && ACP_PROVIDER_ID in msg.providerOptions) return true;
  if (msg.providerMetadata && ACP_PROVIDER_ID in msg.providerMetadata) return true;
  if (!Array.isArray(msg.content)) return false;
  return msg.content.some((part: any) => {
    if (!part || typeof part !== "object") return false;
    if (part.providerOptions && ACP_PROVIDER_ID in part.providerOptions) return true;
    return !!(part.providerMetadata && ACP_PROVIDER_ID in part.providerMetadata);
  });
}

function isLocalStatusMeta(holder: any): boolean {
  if (!holder || typeof holder !== "object") return false;
  const direct = holder[ACP_PROVIDER_ID];
  if (direct && typeof direct === "object" && direct.localStatus === true) return true;
  const meta =
    holder.providerMetadata?.[ACP_PROVIDER_ID] ??
    holder.providerOptions?.[ACP_PROVIDER_ID] ??
    holder.metadata?.[ACP_PROVIDER_ID];
  return !!meta && typeof meta === "object" && meta.localStatus === true;
}

function isLocalStatusMessage(msg: any): boolean {
  if (isLocalStatusMeta(msg)) return true;
  if (Array.isArray(msg?.content)) {
    for (const part of msg.content) {
      if (isLocalStatusMeta(part)) return true;
      if (part?.type === "compaction" && part?.provider === ACP_PROVIDER_ID) return true;
    }
  }
  return false;
}

/**
 * Returns true if any non-local assistant message in the prompt was produced by another provider.
 */
export function hasNonAcpAssistantHistory(prompt: readonly any[]): boolean {
  for (const msg of prompt) {
    if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    if (msg.content.length === 0) continue;
    if (isLocalStatusMessage(msg)) continue;
    if (!hasAcpMarker(msg)) return true;
  }
  return false;
}

/**
 * Returns all non-system messages prior to the trailing contiguous user messages.
 */
export function extractPriorPromptMessages(prompt: readonly any[]): any[] {
  const nonSystem = prompt.filter((m) => m?.role !== "system");
  const trailingCount = extractTrailingUserMessages(nonSystem).length;
  return nonSystem.slice(0, nonSystem.length - trailingCount);
}

/**
 * Slices only the trailing external-provider turns from prior prompt history.
 */
export function sliceDeltaMessages(
  priorPrompt: readonly any[],
  trailingExternalAssistantCount: number,
): any[] {
  if (trailingExternalAssistantCount <= 0) return [];
  const assistantIndices: number[] = [];
  for (let i = 0; i < priorPrompt.length; i++) {
    const msg = priorPrompt[i];
    if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    if (msg.content.length === 0) continue;
    if (isLocalStatusMessage(msg)) continue;
    assistantIndices.push(i);
  }
  if (assistantIndices.length === 0) return [];
  const targetPos = Math.max(0, assistantIndices.length - trailingExternalAssistantCount);
  let startIdx = assistantIndices[targetPos];
  while (startIdx > 0 && priorPrompt[startIdx - 1]?.role === "user") {
    startIdx--;
  }
  return priorPrompt.slice(startIdx);
}

function extractPlainTextFromHandoffMessage(msg: any): string {
  if (!msg || (msg.role !== "user" && msg.role !== "assistant")) return "";
  if (isLocalStatusMessage(msg)) return "";
  if (typeof msg.content === "string") {
    return scrubSecrets(msg.content).trim();
  }
  if (!Array.isArray(msg.content)) return "";
  const chunks: string[] = [];
  for (const part of msg.content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" && typeof part.text === "string" && part.text.length > 0) {
      chunks.push(part.text);
    } else if (msg.role === "user" && part.type === "file") {
      chunks.push(`[Attached file: ${String(part.filename ?? "file")}]`);
    }
  }
  return scrubSecrets(chunks.join("\n")).trim();
}

function truncateHandoffEntry(text: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  if (text.length <= maxLen) return text;
  const suffix = "... [truncated]";
  if (maxLen <= suffix.length) return text.slice(0, maxLen);
  return `${text.slice(0, maxLen - suffix.length)}${suffix}`;
}

/**
 * Formats prior user and assistant text turns into a capped plain-text ACP handoff block.
 */
export function buildPlainTextHandoffBlock(
  messages: readonly any[],
  options: { readonly mode: "delta" | "full"; readonly maxChars?: number },
): AcpContentBlock | undefined {
  const entries: string[] = [];
  for (const msg of messages) {
    const text = extractPlainTextFromHandoffMessage(msg);
    if (!text) continue;
    const label = msg.role === "user" ? "Historical user" : "Historical assistant";
    entries.push(`[${label}]: ${text}`);
  }
  if (entries.length === 0) return undefined;

  const header =
    options.mode === "delta"
      ? "[Context from external-provider turns since your last Antigravity reply (plain text only)]"
      : "[Conversation handoff from earlier turns in this OpenCode session (plain text only)]";
  const footer =
    options.mode === "delta" ? "[End external-provider context]" : "[End conversation handoff]";

  const maxChars = Math.max(
    header.length + footer.length + 32,
    Math.floor(options.maxChars ?? DEFAULT_HANDOFF_MAX_CHARS),
  );
  const bodyBudget = maxChars - (header.length + footer.length + 2);
  const fullBody = entries.join("\n");

  let body: string;
  if (fullBody.length <= bodyBudget) {
    body = fullBody;
  } else if (entries.length === 1) {
    body = truncateHandoffEntry(entries[0], bodyBudget);
  } else if (options.mode === "full") {
    const marker = "[... earlier turns omitted to stay within handoff budget ...]";
    const headCap = Math.max(1, Math.floor(bodyBudget * 0.25));
    const head = truncateHandoffEntry(entries[0], headCap);
    const tailBudget = bodyBudget - head.length - 1 - marker.length - 1;
    if (tailBudget <= 20) {
      body = truncateHandoffEntry(entries[entries.length - 1], bodyBudget);
    } else {
      const tail: string[] = [];
      let tailLen = 0;
      let firstTailIdx = entries.length;
      for (let i = entries.length - 1; i >= 1; i--) {
        const entry = entries[i];
        const addLen = (tail.length > 0 ? 1 : 0) + entry.length;
        if (tailLen + addLen <= tailBudget) {
          tail.unshift(entry);
          tailLen += addLen;
          firstTailIdx = i;
        } else {
          if (tail.length === 0) {
            tail.unshift(truncateHandoffEntry(entry, tailBudget));
            firstTailIdx = i;
          }
          break;
        }
      }
      body =
        firstTailIdx > 1
          ? [head, marker, ...tail].join("\n")
          : [head, ...tail].join("\n");
    }
  } else {
    const marker = "[... earlier external turns omitted to stay within handoff budget ...]";
    const tailBudget = bodyBudget - marker.length - 1;
    if (tailBudget <= 20) {
      body = truncateHandoffEntry(entries[entries.length - 1], bodyBudget);
    } else {
      const tail: string[] = [];
      let tailLen = 0;
      let firstTailIdx = entries.length;
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        const addLen = (tail.length > 0 ? 1 : 0) + entry.length;
        if (tailLen + addLen <= tailBudget) {
          tail.unshift(entry);
          tailLen += addLen;
          firstTailIdx = i;
        } else {
          if (tail.length === 0) {
            tail.unshift(truncateHandoffEntry(entry, tailBudget));
            firstTailIdx = i;
          }
          break;
        }
      }
      body = firstTailIdx > 0 ? [marker, ...tail].join("\n") : tail.join("\n");
    }
  }

  return {
    type: "text",
    text: `${header}\n${body}\n${footer}`,
  };
}

function mergeAdjacentTextParts(parts: any[]): any[] {
  const out: any[] = [];
  for (const part of parts) {
    const prev = out[out.length - 1];
    if (
      part?.type === "text" &&
      prev?.type === "text" &&
      !part.providerMetadata &&
      !prev.providerMetadata
    ) {
      out[out.length - 1] = {
        ...prev,
        text: `${prev.text}\n${part.text}`,
      };
    } else {
      out.push(part);
    }
  }
  return out;
}

function stringifyCompact(value: unknown, maxLen = 2000): string {
  const raw = typeof value === "string" ? value : (() => {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  })();
  if (raw.length <= maxLen) return raw;
  return `${raw.slice(0, maxLen)}\n... [truncated ${raw.length - maxLen} chars]`;
}

function summarizeToolResultValue(result: any): string {
  if (!result || typeof result !== "object") return stringifyCompact(result);
  if (result.type === "content" && Array.isArray(result.value)) {
    return result.value
      .map((item: any) =>
        item?.type === "text"
          ? String(item.text ?? "")
          : `[file ${item?.mime ?? ""} ${item?.name ?? ""}]`,
      )
      .join("\n");
  }
  if ("value" in result) return stringifyCompact(result.value, 6000);
  return stringifyCompact(result, 6000);
}

/**
 * Rewrites compaction, effort, and provider media ref parts before OpenCode serializes history for ACP.
 */
export function sanitizeForAcpModel(messages: any[]): void {
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || !Array.isArray(msg.content)) continue;

    let changed = false;
    const nextContent: any[] = [];
    for (const part of msg.content) {
      if (!part || typeof part !== "object") {
        nextContent.push(part);
        continue;
      }
      if (part.type === "compaction") {
        changed = true;
        const isLocalCompaction =
          part.provider === ACP_PROVIDER_ID || isLocalStatusMeta(msg);
        nextContent.push({
          type: "text",
          text: part.text
            ? `[Prior conversation summary]\n${String(part.text)}`
            : "[Prior conversation checkpoint]",
          ...(isLocalCompaction
            ? { providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } } }
            : {}),
        });
        continue;
      }
      if (part.type === "effort") {
        changed = true;
        continue;
      }
      if (part.type === "media" && part.media?.source?.type === "ref") {
        changed = true;
        nextContent.push({
          type: "text",
          text: `[Provider media ref ${String(part.media.source.provider ?? "")}:${String(part.media.source.id ?? "")}]`,
        });
        continue;
      }
      nextContent.push(part);
    }

    if (changed) {
      const merged = mergeAdjacentTextParts(nextContent);
      messages[i] =
        msg.role === "assistant" && merged.length === 0
          ? { ...msg, content: [{ type: "text", text: "[Prior assistant step]" }] }
          : { ...msg, content: merged };
    }
  }
}

/**
 * Rewrites Antigravity providerExecuted `acp_*` tool parts into plain text when switching to a non-ACP model.
 */
export function sanitizeForNonAcpModel(messages: any[]): void {
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;

    let changed = false;
    const nextContent: any[] = [];
    for (const part of msg.content) {
      if (!part || typeof part !== "object") {
        nextContent.push(part);
        continue;
      }
      const isAcpHosted =
        (part.type === "tool-call" || part.type === "tool-result") &&
        part.providerExecuted === true &&
        (Boolean(part.providerMetadata?.[ACP_PROVIDER_ID]) ||
          String(part.name ?? "").startsWith("acp_"));

      if (isAcpHosted) {
        changed = true;
        if (part.type === "tool-call") {
          nextContent.push({
            type: "text",
            text: `[Antigravity tool call \`${part.name}\`: ${stringifyCompact(part.input, 1200)}]`,
          });
        } else {
          nextContent.push({
            type: "text",
            text: `[Antigravity tool \`${part.name}\` result: ${summarizeToolResultValue(part.result)}]`,
          });
        }
        continue;
      }
      nextContent.push(part);
    }

    if (changed) {
      const merged = mergeAdjacentTextParts(nextContent);
      messages[i] =
        merged.length > 0
          ? { ...msg, content: merged }
          : {
              ...msg,
              content: [
                {
                  type: "text",
                  text: "[Antigravity turn completed]",
                },
              ],
            };
    }
  }
}

/**
 * Extracts normalized text from the first user message in a prompt array.
 */
export function extractFirstUserMessageText(
  messages: readonly any[],
  maxChars?: number,
): string | undefined {
  for (const msg of messages) {
    if (msg?.role !== "user" || !Array.isArray(msg.content)) continue;
    let text = msg.content
      .filter((p: any) => p?.type === "text" && typeof p.text === "string")
      .map((p: any) => p.text)
      .join(" ");
    const wrapped = /<message>([\s\S]*?)<\/message>/i.exec(text);
    if (wrapped) {
      text = wrapped[1];
    } else {
      text = text
        .replace(/^\s*Here is the first message of the conversation:\s*(?:<message>\s*)?/i, "")
        .replace(/<\/message>\s*$/i, "");
    }
    text = text.replace(/\s+/g, " ").trim();
    if (!text) continue;
    return typeof maxChars === "number" && maxChars > 0 ? text.slice(0, maxChars) : text;
  }
  return undefined;
}

/**
 * Derives a short session title locally from the first user message without calling `agy`.
 */
export function summarizeTitleFromMessages(messages: readonly any[]): string | undefined {
  const text = extractFirstUserMessageText(messages);
  if (!text) return undefined;
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}
