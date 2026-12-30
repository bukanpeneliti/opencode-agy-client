import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { APICallError } from "@ai-sdk/provider";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { AcpProcess } from "../src/acp-client.js";
import { createNdjsonLineParser } from "../src/mcp-http.js";
import {
  annotateRunningSubagentResults,
  buildHistoryCheckpointWindow,
  buildPlainTextHandoffBlock,
  buildThinPromptBlocks,
  canonicalJson,
  capHistoryWindowAtToolBoundary,
  capSubagentBackgroundResults,
  classifyQuotaError,
  decideHistorySync,
  extendPromptGroupFingerprints,
  extractCompactionCheckpointText,
  extractPriorPromptMessages,
  extractTrailingUserMessages,
  findSafeSyncBoundary,
  fingerprintPromptGroups,
  flagAcpToolErrors,
  formatCooldownDuration,
  FULL_HANDOFF_MAX_CHARS,
  hasNonAcpAssistantHistory,
  isAcpStreamApiErrorNotice,
  isAuthFailureText,
  isGlobalBreakerError,
  isQuotaFailureError,
  isTosDisabledError,
  MAX_ACP_PROMPT_BYTES,
  measureAcpPromptTextBytes,
  parseQuotaRetrySeconds,
  remainingHandoffByteBudget,
  sanitizeForAcpModel,
  sanitizeForNonAcpModel,
  sliceDeltaMessages,
  summarizeTitleFromMessages,
} from "../src/prompt-guard.js";
import {
  AgyNotFoundError,
  buildAgySpawnEnv,
  clearAgyBinaryCache,
  clearAgyQuotaCache,
  fetchAgyQuotaStructured,
  getLastSeenAgyQuota,
  getLastSeenAgyQuotaAsync,
  isKnownAcpAuthMethod,
  normalizeAcpAuthMethod,
  normalizeQuotaWindow,
  resolveAgyBinary,
  resolveAgyBinaryAsync,
  resolveAgyBinaryDiagnostic,
  resolveAgyBinaryDiagnosticAsync,
  resolveAuthMethodDetailed,
  resolveExplicitAcpAuthMethod,
  shouldFallbackToPlainAgyUsage,
} from "../src/binary.js";
import {
  PERMISSION_CONTINUE_PREFIX,
  buildPermissionContinuationPrompt,
  buildPermissionStopNotice,
  classifyPermissionAssertError,
} from "../src/session-permissions.js";
import {
  deriveCodeModeSummary,
  deriveToolTitle,
  normalizeToolInput,
  scrubUnknownValueBounded,
  serializeCappedToolInput,
} from "../src/session-tools.js";
import {
  createAcpApiCallError,
  mapAcpStopReason,
  toUpstreamApiCallError,
  type UnifiedFinishReason,
} from "../src/session-errors.js";
import { jsonUsage, withTempDir } from "./helpers/mcp-harness.js";

const textPart = (text: string) => ({ type: "text", text });
const userMessage = (text: string) => ({ role: "user", content: [textPart(text)] });
const acpAssistant = (content: any[]) => ({
  role: "assistant",
  providerMetadata: { "agy-client": { acp: true } },
  content,
});
const acpReplyText = (text: string) => acpAssistant([textPart(text)]);
const systemMessage = (text: string) => ({ role: "system", content: [textPart(text)] });
const toolCallPart = (toolCallId: string) => ({
  type: "tool-call",
  toolCallId,
  toolName: "read",
  input: { path: `${toolCallId}.ts` },
  providerExecuted: true,
});
const toolResultMessage = (toolCallId: string) => ({
  role: "tool",
  content: [{ type: "tool-result", toolCallId, toolName: "read", output: { status: "ok" } }],
});
const savedCheckpoints = (prompt: readonly any[]) =>
  fingerprintPromptGroups(prompt).map(({ hash, role }) => ({ hash, role }));
const mediaPrompt = (filename: string, mediaType: string, data: string) => ({
  role: "user",
  content: [{ type: "file", mediaType, filename, data }],
});
const buildHistoryPrompt = (
  turns: number,
  ops: { system?: string; userText?: (i: number) => string; assistantText?: (i: number) => string; assistant?: (text: string) => any } = {},
) => {
  const prompt: any[] = ops.system === undefined ? [] : [systemMessage(ops.system)];
  const assistant = ops.assistant ?? acpReplyText;
  const userText = ops.userText ?? ((i) => `turn-${i}`);
  const assistantText = ops.assistantText ?? ((i) => `reply-${i}`);
  for (let i = 0; i < turns; i++) prompt.push(userMessage(userText(i)), assistant(assistantText(i)));
  return prompt;
};

const ndjsonFragment = gen.constantFrom(
  "hello",
  "café",
  "cafe\u0301",
  "日本語",
  "🚀",
  "⚠️",
  '{"path":"a/b.json"}',
  "id=42",
);

const ndjsonLine = gen
  .array(ndjsonFragment, { minLength: 1, maxLength: 4 })
  .map((fragments) => fragments.join(" "));

const ndjsonCase = gen
  .tuple(
    gen.array(ndjsonLine, { minLength: 1, maxLength: 6 }),
    gen.constantFrom("\n", "\r\n"),
    gen.constantFrom("whole", "cuts", "bytewise"),
    gen.array(gen.int({ min: 1, max: 300 }), { minLength: 1, maxLength: 8 }),
  )
  .map(([lines, separator, mode, rawCuts]) => ({ lines, separator, mode, rawCuts }));

propTest(
  "createNdjsonLineParser reconstructs lines across arbitrary UTF-8 byte splits",
  property(ndjsonCase, ({ lines, separator, mode, rawCuts }) => {
    const bytes = Buffer.from(`${lines.join(separator)}\n`, "utf8");
    const boundaries =
      mode === "whole"
        ? []
        : mode === "bytewise"
          ? Array.from({ length: bytes.length - 1 }, (_, index) => index + 1)
          : [...new Set(rawCuts.filter((cut) => cut > 0 && cut < bytes.length))].sort((a, b) => a - b);
    const received: string[] = [];
    const parser = createNdjsonLineParser((line) => received.push(line));
    let start = 0;
    for (const end of [...boundaries, bytes.length]) {
      parser.push(bytes.subarray(start, end));
      start = end;
    }
    expect(received).toEqual(lines.map((line) => line.trim()));
  }),
);

describe("createNdjsonLineParser byte limits", () => {
  test("drains complete lines before enforcing maxBytes and measures UTF-8 bytes", () => {
    const received: string[] = [];
    let overflows = 0;
    const parser = createNdjsonLineParser((line) => received.push(line), {
      maxBytes: 10,
      onOverflow: () => {
        overflows += 1;
      },
    });

    parser.push(Buffer.from("aaaa\nbbbb\ncccc\n", "utf8"));
    expect(received).toEqual(["aaaa", "bbbb", "cccc"]);
    expect(overflows).toBe(0);

    received.length = 0;
    parser.push(Buffer.from("ééééé\n", "utf8"));
    expect(received).toEqual(["ééééé"]);
    expect(overflows).toBe(0);

    parser.push(Buffer.from("éééééé\n", "utf8"));
    expect(received).toEqual(["ééééé"]);
    expect(overflows).toBe(1);

    received.length = 0;
    parser.push(Buffer.from("12345678901", "utf8"));
    expect(received).toEqual([]);
    expect(overflows).toBe(2);

    parser.push(Buffer.from("\nok\n", "utf8"));
    expect(received).toEqual(["ok"]);
    expect(overflows).toBe(2);
  });
});

const handoffWord = gen.constantFrom(
  "alpha",
  "beta",
  "gamma",
  "note:",
  "value=42",
  "(see",
  "docs)",
  "日本語",
  "🚀",
  "café",
  "line\nbreak",
);

const handoffSecret = gen
  .tuple(
    gen.string({ charset: "alphanumeric", minLength: 8, maxLength: 12 }),
    gen.constantFrom("ghp_", "Bearer ", "password=", "token="),
  )
  .map(([token, prefix]) => ({ token, text: `${prefix}${token}` }));

const handoffPiece = gen.oneOf(
  handoffWord.map((text) => ({ text, secret: undefined as string | undefined })),
  handoffSecret.map(({ token, text }) => ({ text, secret: token })),
);

const handoffMessage = gen
  .tuple(gen.constantFrom("user", "assistant"), gen.array(handoffPiece, { minLength: 1, maxLength: 4 }))
  .map(([role, pieces]) => ({
    role,
    content: [{ type: "text", text: pieces.map((piece) => piece.text).join(" ") }],
    secrets: pieces.flatMap((piece) => (piece.secret === undefined ? [] : [piece.secret])),
  }));

const handoffCase = gen
  .tuple(
    gen.array(handoffMessage, { minLength: 1, maxLength: 6 }),
    gen.constantFrom("delta", "full"),
    gen.constantFrom(0, 120, 260, 500, 1000),
  )
  .map(([messages, mode, maxChars]) => ({ messages, mode, maxChars }));

propTest(
  "buildPlainTextHandoffBlock respects the character budget and scrubs credentials",
  property(handoffCase, ({ messages, mode, maxChars }) => {
    const block = buildPlainTextHandoffBlock(messages, { mode, maxChars }) as { text: string } | undefined;
    expect(block).toBeDefined();
    const text = block!.text;
    const header =
      mode === "delta"
        ? "[Context from external-provider turns since your last Antigravity reply (plain text only)]"
        : "[Conversation handoff from earlier turns in this OpenCode session (plain text only)]";
    const footer = mode === "delta" ? "[End external-provider context]" : "[End conversation handoff]";
    expect(text.length).toBeLessThanOrEqual(Math.max(header.length + footer.length + 32, Math.floor(maxChars)));
    for (const message of messages) {
      for (const secret of message.secrets) expect(text).not.toContain(secret);
    }
  }),
);

const backgroundChar = gen.constantFrom("a", "Z", "0", " ", "\n", "🚀", "é");

const backgroundCase = gen
  .tuple(gen.array(backgroundChar, { minLength: 600, maxLength: 1200 }), gen.constantFrom(200, 300, 500))
  .map(([chars, maxBytes]) => ({ body: chars.join(""), maxBytes }));

propTest(
  "capSubagentBackgroundResults caps subagent bodies and leaves other kinds untouched",
  property(backgroundCase, ({ body, maxBytes }) => {
    const subagent = `<background-result kind="subagent" sessionID="s1">${body}</background-result>`;
    const shell = `<background-result kind="shell">${body}</background-result>`;
    const out = capSubagentBackgroundResults(`before\n${subagent}\nafter ${shell}`, maxBytes);
    const inner = /<background-result\b[^>]*>([\s\S]*?)<\/background-result>/.exec(out)?.[1] ?? "";
    expect(Buffer.byteLength(inner, "utf8")).toBeLessThanOrEqual(maxBytes);
    expect(out).not.toContain("\uFFFD");
    expect(out).toContain(shell);
    expect(capSubagentBackgroundResults(shell, maxBytes)).toBe(shell);
  }),
);

const historyText = gen.constantFrom("alpha", "beta 🚀", "日本語", "café", "42", "line\nbreak");

const historyCase = gen
  .tuple(gen.array(historyText, { minLength: 1, maxLength: 4 }), historyText)
  .map(([texts, appended]) => {
    const prior: any[] = [];
    for (const [index, text] of texts.entries()) {
      prior.push({ role: "user", content: [{ type: "text", text: `user ${index} ${text}` }] });
      prior.push({
        role: "assistant",
        providerMetadata: { "agy-client": { sessionID: `s${index}` } },
        content: [{ type: "text", text: `assistant ${index} reply` }],
      });
    }
    return { prior, appended };
  });

propTest(
  "decideHistorySync continues exact checkpoints, catches up appended turns, and detects edits",
  property(historyCase, ({ prior, appended }) => {
    const saved = fingerprintPromptGroups(prior).map(({ hash, role }) => ({ hash, role }));
    expect(saved.length).toBeGreaterThan(0);
    expect(decideHistorySync(prior, saved)).toEqual({ kind: "continue" });

    const extended = [
      ...prior,
      { role: "user", content: [{ type: "text", text: `follow-up ${appended}` }] },
      { role: "assistant", content: [{ type: "text", text: "external provider reply" }] },
    ];
    const appendedDecision = decideHistorySync(extended, saved);
    expect(appendedDecision.kind).toBe("catch-up");
    if (appendedDecision.kind === "catch-up") {
      expect(appendedDecision.deltaStart).toBeGreaterThanOrEqual(0);
      expect(appendedDecision.deltaStart).toBeLessThan(extended.length);
      expect(appendedDecision.deltaStart).toBe(prior.length);
    }

    const mutated = prior.map((message, index) =>
      index === 0 ? { ...message, content: [{ type: "text", text: `${message.content[0].text} edited` }] } : message,
    );
    expect(decideHistorySync(mutated, saved)).toEqual({ kind: "changed" });
  }),
);

describe("decideHistorySync interrupted turn handling", () => {
  const user1 = { role: "user", content: [{ type: "text", text: "first prompt" }] };
  const savedAfterUser1 = fingerprintPromptGroups([user1]).map(({ hash, role }) => ({ hash, role }));

  test("continues interrupted ACP turns whose inline tool calls all completed and resets on synthetic aborts", () => {
    const acpAssistantWith = (content: any[]) => ({
      role: "assistant",
      providerMetadata: { "agy-client": { acp: true } },
      content,
    });
    const completedPlain = acpAssistantWith([
      { type: "tool-call", toolCallId: "tc_plain", toolName: "read", input: { path: "README.md" }, providerExecuted: true },
      { type: "tool-result", toolCallId: "tc_plain", toolName: "read", output: { status: "completed", ok: true } },
    ]);
    const completedWrapped = acpAssistantWith([
      { type: "tool-call", toolCallId: "tc_wrapped", toolName: "subagent", input: {}, providerExecuted: true },
      { type: "tool-result", toolCallId: "tc_wrapped", toolName: "subagent", output: { type: "json", value: { sessionID: "ses_child" } } },
    ]);

    expect(decideHistorySync([user1, completedPlain], savedAfterUser1, { interrupted: true })).toEqual({
      kind: "continue",
    });
    expect(decideHistorySync([user1, completedWrapped], savedAfterUser1, { interrupted: true })).toEqual({
      kind: "continue",
    });
    expect(
      decideHistorySync(
        [
          user1,
          completedPlain,
          { role: "user", content: [{ type: "text", text: "external question" }] },
          { role: "assistant", content: [{ type: "text", text: "external model reply" }] },
        ],
        savedAfterUser1,
        { interrupted: true },
      ),
    ).toEqual({ kind: "catch-up", deltaStart: 2 });

    const cancelledWrapped = acpAssistantWith([
      { type: "tool-call", toolCallId: "tc_cancel", toolName: "read", input: { path: "README.md" }, providerExecuted: true },
      {
        type: "tool-result",
        toolCallId: "tc_cancel",
        toolName: "read",
        output: { type: "json", value: { status: "cancelled", message: "Tool call cancelled before completion." } },
      },
    ]);
    const unknownWrapped = acpAssistantWith([
      { type: "tool-call", toolCallId: "tc_unknown", toolName: "read", input: { path: "README.md" }, providerExecuted: true },
      {
        type: "tool-result",
        toolCallId: "tc_unknown",
        toolName: "read",
        output: {
          type: "json",
          value: { status: "unknown", message: "ACP did not report a final status for this tool call." },
        },
      },
    ]);
    const mixedCompletedAndCancelled = acpAssistantWith([
      { type: "tool-call", toolCallId: "tc_ok", toolName: "read", input: { path: "README.md" }, providerExecuted: true },
      { type: "tool-call", toolCallId: "tc_cancel", toolName: "read", input: { path: "README.md" }, providerExecuted: true },
      { type: "tool-result", toolCallId: "tc_ok", toolName: "read", output: { status: "completed", ok: true } },
      { type: "tool-result", toolCallId: "tc_cancel", toolName: "read", output: { status: "cancelled" } },
    ]);
    const mixedCompletedAndUnmatched = acpAssistantWith([
      { type: "tool-call", toolCallId: "tc_ok", toolName: "read", input: { path: "README.md" }, providerExecuted: true },
      { type: "tool-call", toolCallId: "tc_missing", toolName: "read", input: { path: "README.md" }, providerExecuted: true },
      { type: "tool-result", toolCallId: "tc_ok", toolName: "read", output: { status: "completed", ok: true } },
    ]);

    for (const message of [cancelledWrapped, unknownWrapped, mixedCompletedAndCancelled, mixedCompletedAndUnmatched]) {
      expect(decideHistorySync([user1, message], savedAfterUser1, { interrupted: true })).toEqual({ kind: "changed" });
    }
  });
});

describe("findSafeSyncBoundary", () => {
  const user1 = userMessage("read both files");
  const assistantCalls = acpAssistant([toolCallPart("tc_a"), toolCallPart("tc_b")]);
  const toolA = toolResultMessage("tc_a");
  const toolB = toolResultMessage("tc_b");
  const assistantReply = acpAssistant([{ type: "text", text: "read both" }]);
  const history = [user1, assistantCalls, toolA, toolB, assistantReply];
  const saved = savedCheckpoints(history);

  test("advances only once a tool-result closes every pending tool-call", () => {
    expect(findSafeSyncBoundary([user1], saved)).toBeUndefined();
    expect(findSafeSyncBoundary([user1, assistantCalls], saved)).toEqual({
      start: 1,
      matchedGroups: 1,
      history: saved.slice(0, 1),
    });
    expect(findSafeSyncBoundary([user1, assistantCalls, toolA], saved)?.matchedGroups).toBe(1);
    expect(findSafeSyncBoundary([user1, assistantCalls, toolA, toolB], saved)).toEqual({
      start: 4,
      matchedGroups: 4,
      history: saved.slice(0, 4),
    });
    expect(findSafeSyncBoundary(history, saved)?.matchedGroups).toBe(5);
  });

  test("keeps a trailing resubmitted identical user group outside the boundary", () => {
    const prior = [user1, assistantReply];
    const priorSaved = savedCheckpoints(prior);
    const resent = [user1, assistantReply, user1];
    expect(findSafeSyncBoundary(resent, priorSaved)).toEqual({
      start: 2,
      matchedGroups: 2,
      history: priorSaved,
    });
    expect(findSafeSyncBoundary([user1], savedCheckpoints([user1]))).toBeUndefined();
    expect(
      findSafeSyncBoundary(resent, savedCheckpoints(resent), { includeFinalUserGroup: true })?.matchedGroups,
    ).toBe(3);
  });

  test("stops at the first checkpoint that no longer matches, including role changes", () => {
    const edited = [userMessage("read one file"), ...history.slice(1)];
    expect(findSafeSyncBoundary(edited, saved)).toBeUndefined();
    expect(findSafeSyncBoundary(history, saved.slice(1))).toBeUndefined();
    expect(findSafeSyncBoundary(history, [])).toBeUndefined();
  });
});

const balancedHistoryCase = gen
  .tuple(gen.array(gen.bool(), { minLength: 1, maxLength: 5 }), gen.bool())
  .map(([toolFlags, resubmittedUser]) => {
    const prompt: any[] = [];
    for (const [index, hasTool] of toolFlags.entries()) {
      prompt.push(userMessage(`turn ${index}`));
      if (hasTool) {
        prompt.push(acpAssistant([toolCallPart(`tc_${index}`)]));
        prompt.push(toolResultMessage(`tc_${index}`));
      } else {
        prompt.push(acpAssistant([{ type: "text", text: `reply ${index}` }]));
      }
    }
    if (resubmittedUser) prompt.push(userMessage(`turn ${toolFlags.length}`));
    return { prompt, saved: savedCheckpoints(prompt) };
  });

propTest(
  "findSafeSyncBoundary returns a structural checkpoint prefix and keeps a final user group outside it",
  property(balancedHistoryCase, ({ prompt, saved }) => {
    const groups = fingerprintPromptGroups(prompt);
    const boundary = findSafeSyncBoundary(prompt, saved);
    if (groups[groups.length - 1].role === "user") {
      expect(boundary?.matchedGroups).toBe(groups.length - 1);
    } else {
      expect(boundary?.matchedGroups).toBe(groups.length);
    }
    if (boundary) {
      expect(boundary.history).toEqual(saved.slice(0, boundary.matchedGroups));
      expect(boundary.start).toBe(groups[boundary.matchedGroups - 1].end);
    }
  }),
);

describe("tool-boundary history safety", () => {
  test("decideHistorySync returns changed when catch-up would start after an unmatched tool-call", () => {
    const user1 = userMessage("run the tool");
    const saved = savedCheckpoints([user1]);
    const assistantCall = acpAssistant([toolCallPart("tc_1")]);
    expect(decideHistorySync([user1, assistantCall, toolResultMessage("tc_1")], saved)).toEqual({ kind: "changed" });

    const paired = acpAssistant([toolCallPart("tc_2"), { type: "tool-result", toolCallId: "tc_2", toolName: "read", output: "ok" }]);
    const externalReply = { role: "assistant", content: [{ type: "text", text: "external answer" }] };
    expect(decideHistorySync([user1, paired, externalReply], saved)).toEqual({ kind: "catch-up", deltaStart: 2 });
  });

  test("capHistoryWindowAtToolBoundary drops groups past the last closed tool pair", () => {
    const user1 = userMessage("reverted turn");
    const assistantCalls = acpAssistant([toolCallPart("tc_a"), toolCallPart("tc_b")]);
    const toolA = toolResultMessage("tc_a");
    const user2 = userMessage("next turn");
    const dangling = [user1, assistantCalls, toolA, user2];
    expect(capHistoryWindowAtToolBoundary(dangling, buildHistoryCheckpointWindow(dangling))).toEqual({
      checkpoints: savedCheckpoints([user1]),
      prefixCount: 0,
      prefixDigest: "",
      prefixMessages: 0,
    });

    const closed = [user1, assistantCalls, toolA, toolResultMessage("tc_b"), user2];
    expect(capHistoryWindowAtToolBoundary(closed, buildHistoryCheckpointWindow(closed))).toEqual(
      buildHistoryCheckpointWindow(closed),
    );
  });

  test("capHistoryWindowAtToolBoundary keeps bounded windows and saved user boundaries intact", () => {
    const prompt = buildHistoryPrompt(700);
    const window = buildHistoryCheckpointWindow(prompt);
    expect(window.prefixCount).toBeGreaterThan(0);
    expect(capHistoryWindowAtToolBoundary(prompt, window)).toEqual(window);
  });
});

const canonicalKey = gen.constantFrom("alpha", "beta", "gamma", "delta", "epsilon", "zeta");

const canonicalPrimitive = gen.oneOf(
  gen.int({ min: -1000, max: 1000 }),
  gen.constantFrom("text", "café", "日本語", "🚀", ""),
  gen.bool(),
  gen.constant(null),
);

const canonicalValue = gen.oneOf(
  canonicalPrimitive,
  gen.array(canonicalPrimitive, { minLength: 0, maxLength: 3 }),
  gen.dictionary(canonicalKey, canonicalPrimitive, { minLength: 0, maxLength: 3 }),
);

const canonicalObject = gen.dictionary(canonicalKey, canonicalValue, { minLength: 1, maxLength: 4 });

function reverseKeyOrder(value: any): any {
  if (Array.isArray(value)) return value.map(reverseKeyOrder);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).reverse()) out[key] = reverseKeyOrder(value[key]);
    return out;
  }
  return value;
}

propTest(
  "canonicalJson ignores key insertion order and marks circular references",
  property(gen.tuple(canonicalObject, gen.constantFrom("object", "array")), ([value, circularShape]) => {
    const reversed = reverseKeyOrder(value);
    expect(Object.keys(reversed)).toEqual(Object.keys(value).reverse());
    expect(canonicalJson(reversed)).toBe(canonicalJson(value));

    const circular: any = circularShape === "object" ? { beta: 2, alpha: 1, ...value } : [1, value];
    if (circularShape === "object") circular.self = circular;
    else circular.push(circular);
    let serialized = "";
    expect(() => {
      serialized = canonicalJson(circular);
    }).not.toThrow();
    expect(serialized).toContain("[Circular]");
  }),
);

describe("quota error parsing, classification, and cooldown duration formatting", () => {
  test("parseQuotaRetrySeconds parses Google/ACP durations, RetryDelay fields, and ISO timestamps", () => {
    const fixedNow = Date.parse("2026-12-12T03:00:00.000Z");

    expect(parseQuotaRetrySeconds("RESOURCE_EXHAUSTED (code 429): Please retry in 5h18m24s.", fixedNow)).toBe(19_104);
    expect(parseQuotaRetrySeconds('{"retryDelay": "19104s"}', fixedNow)).toBe(19_104);
    expect(parseQuotaRetrySeconds("RetryDelay: 19104s", fixedNow)).toBe(19_104);
    expect(parseQuotaRetrySeconds('{"retryDelay": "19104.2s"}', fixedNow)).toBe(19_105);
    expect(parseQuotaRetrySeconds("Retry-After: 120", fixedNow)).toBe(120);
    expect(parseQuotaRetrySeconds("Quota resets in 2h 15m.", fixedNow)).toBe(8_100);
    expect(parseQuotaRetrySeconds("Too many requests, try again in 120s", fixedNow)).toBe(120);
    expect(parseQuotaRetrySeconds("Rate limit reached (in 45m)", fixedNow)).toBe(2_700);
    expect(parseQuotaRetrySeconds("Quota resets in 1d 2h 30m 15s", fixedNow)).toBe(95_415);
    expect(parseQuotaRetrySeconds("Please wait 1 hour, 30 minutes and 10 seconds", fixedNow)).toBe(5_410);
    expect(parseQuotaRetrySeconds("Your quota will reset after 5h 18m 24s.", fixedNow)).toBe(19_104);
    expect(parseQuotaRetrySeconds("Quota resets at 2026-12-12T08:18:24Z", fixedNow)).toBe(19_104);
    expect(parseQuotaRetrySeconds('"quotaResetTimeStamp": "2026-12-12T04:30:00.000Z"', fixedNow)).toBe(5_400);
    expect(parseQuotaRetrySeconds("Retry-After: 2026-12-12T03:05:00Z", fixedNow)).toBe(300);
    // Explicit absolute reset timestamps win over stale relative duration prose in the same message.
    expect(
      parseQuotaRetrySeconds(
        "You have reached your 5-hour usage limit. It will reset in 5h18m24s. Resets at 2026-12-12T03:30:00Z",
        fixedNow,
      ),
    ).toBe(1_800);
    expect(
      parseQuotaRetrySeconds("Quota exceeded. Retry in 2h 15m (quotaResetTimeStamp: 2026-12-12T03:10:00Z)", fixedNow),
    ).toBe(600);

    // Non-duration or past/zero strings return undefined instead of fabricating a duration.
    expect(parseQuotaRetrySeconds("5-hour usage limit reached", fixedNow)).toBeUndefined();
    expect(parseQuotaRetrySeconds("API error (attempt 2): RESOURCE_EXHAUSTED (code 429)", fixedNow)).toBeUndefined();
    expect(parseQuotaRetrySeconds("RetryDelay: 0s", fixedNow)).toBeUndefined();
    expect(parseQuotaRetrySeconds("Quota resets at 2026-12-12T02:00:00Z", fixedNow)).toBeUndefined();
    expect(parseQuotaRetrySeconds("[2026-12-12T03:00:00Z] Error: rate limited in 3 attempts", fixedNow)).toBeUndefined();
    // Falls through zero retryDelay to a valid subsequent reset timestamp.
    expect(
      parseQuotaRetrySeconds('"retryDelay": "0s", "quotaResetTimeStamp": "2026-12-12T04:00:00Z"', fixedNow),
    ).toBe(3_600);
  });

  test("classifyQuotaError distinguishes unavailable/zero-quota, allowance, and burst errors", () => {
    const fixedNow = Date.parse("2026-12-12T03:00:00.000Z");
    const cases: Array<[string, Record<string, unknown>]> = [
      ["Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: gemini-2.5-pro. Please retry in 10s.", { kind: "unavailable", retrySeconds: 10 }],
      ["This model is not available on your current plan. Upgrade to a paid tier.", { kind: "unavailable" }],
      ["5-hour usage limit reached. Please retry in 5h18m24s.", { kind: "allowance", retrySeconds: 19_104 }],
      ["5-hour usage limit reached", { kind: "allowance" }],
      ["Individual quota reached", { kind: "allowance" }],
      ["third-party quota reached", { kind: "allowance" }],
      ["rate limit: third-party quota reached", { kind: "allowance" }],
      ["RESOURCE_EXHAUSTED (code 429): RetryDelay: 19104s", { kind: "allowance", retrySeconds: 19_104 }],
      ["Quota exceeded for quota metric 'Generate Content API requests per minute'. Retry in 15s.", { kind: "burst", retrySeconds: 15 }],
      ["Too many requests (code 429), try again in 120s", { kind: "burst", retrySeconds: 120 }],
      ["API error (attempt 1): RESOURCE_EXHAUSTED (code 429)", { kind: "burst" }],
    ];
    for (const [text, expected] of cases) expect(classifyQuotaError(text, fixedNow)).toEqual(expected);
  });

  test("formatCooldownDuration produces readable compact durations", () => {
    expect(formatCooldownDuration(0)).toBe("0s");
    expect(formatCooldownDuration(-10)).toBe("0s");
    expect(formatCooldownDuration(42)).toBe("42s");
    expect(formatCooldownDuration(60)).toBe("60s");
    expect(formatCooldownDuration(90)).toBe("1m 30s");
    expect(formatCooldownDuration(120)).toBe("2m");
    expect(formatCooldownDuration(2_700)).toBe("45m");
    expect(formatCooldownDuration(3_600)).toBe("1h");
    expect(formatCooldownDuration(8_100)).toBe("2h 15m");
    expect(formatCooldownDuration(19_104)).toBe("5h 18m");
    expect(formatCooldownDuration(86_400)).toBe("1d");
    expect(formatCooldownDuration(93_600)).toBe("1d 2h");
  });
});

describe("usage failure classification", () => {
  test("isQuotaFailureError separates 429/quota failures from 403/ToS and local errors", () => {
    for (const text of [
      "RESOURCE_EXHAUSTED (code 429): RetryDelay: 120s",
      "API error (attempt 2): too many requests",
      "Individual quota reached",
      "5-hour usage limit reached",
      "Quota exceeded for metric: generate_content_free_tier_requests",
      "rate limited",
    ]) {
      expect(isQuotaFailureError(text)).toBe(true);
    }
    for (const text of [
      "disabled in this account for violation of Terms of Service (code 403)",
      "PERMISSION_DENIED (code 403): quota project denied",
      "Antigravity CLI (\"agy\") was not found",
      "agy usage --json exited with code 1",
      "",
    ]) {
      expect(isQuotaFailureError(text)).toBe(false);
    }
  });

  test("isAuthFailureText identifies 401 and expired-login failures while excluding quota errors", () => {
    for (const text of [
      "401 UNAUTHENTICATED: invalid api key",
      "UNAUTHENTICATED: token expired",
      "Authentication failed: credentials expired",
      "login required: please sign in again",
      "GEMINI_API_KEY is missing",
      "api_key_invalid",
      "Your account is not eligible. Run /logout to sign in with another account.",
    ]) {
      expect(isAuthFailureText(text)).toBe(true);
    }
    expect(isAuthFailureText("third-party quota reached. Run /logout to sign in with another account.")).toBe(false);
    for (const text of [
      "RESOURCE_EXHAUSTED (code 429): quota exceeded",
      "429 too many requests",
      "401 quota exceeded for metric requests_per_minute",
      "disabled in this account for violation of Terms of Service (code 403)",
      "Antigravity CLI (\"agy\") was not found",
      "unknown model key",
      "",
    ]) {
      expect(isAuthFailureText(text)).toBe(false);
    }
  });
});

describe("bounded history checkpoints", () => {
  const acpReply = (text: string) => ({
    role: "assistant",
    content: [{ type: "text", text, providerOptions: { "agy-client": { acp: true } } }],
  });
  const externalReply = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
  const buildPrompt = (turns: number) => buildHistoryPrompt(turns, { assistant: acpReply });
  const optionsFor = (window: { prefixCount: number; prefixDigest: string; prefixMessages: number }) => ({
    interrupted: false, prefixCount: window.prefixCount, prefixDigest: window.prefixDigest, prefixMessages: window.prefixMessages,
  });

  test("sessions with more than 512 groups round-trip without duplicate catch-up handoffs", () => {
    const prompt = buildPrompt(700);
    const window = buildHistoryCheckpointWindow(prompt, { savedPrefix: [] });
    expect(window.checkpoints.length).toBe(512);
    expect(window.prefixCount).toBe(1_400 - 512);
    expect(window.prefixMessages).toBeGreaterThan(0);
    expect(window.prefixDigest).toMatch(/^[0-9a-f]{64}$/);

    // Reload: only the persisted window survives, then the ACP reply for the last turn arrives.
    const priorPrompt = [...prompt, acpReply("final")];
    const decision = decideHistorySync(priorPrompt, window.checkpoints, optionsFor(window));
    expect(decision).toEqual({ kind: "continue" });
  });

  test("bounded checkpoints still detect prefix edits and external tail turns", () => {
    const prompt = buildPrompt(600);
    const window = buildHistoryCheckpointWindow(prompt, { savedPrefix: [] });
    const options = optionsFor(window);

    const priorPrompt = [...prompt, acpReply("final")];
    const edited = [...priorPrompt];
    edited[0] = { role: "user", content: [{ type: "text", text: "tampered" }] };
    expect(decideHistorySync(edited, window.checkpoints, options)).toEqual({ kind: "changed" });

    const external = [...priorPrompt, externalReply("external turn")];
    expect(decideHistorySync(external, window.checkpoints, options)).toEqual({
      kind: "catch-up",
      deltaStart: priorPrompt.length,
    });
  });

  test("under-cap prompts keep the full checkpoint list and prefix grouping", () => {
    const prompt = buildPrompt(4);
    const window = buildHistoryCheckpointWindow(prompt, { savedPrefix: [] });
    expect(window).toEqual({
      checkpoints: fingerprintPromptGroups(prompt).map(({ hash, role }) => ({ hash, role })),
      prefixCount: 0,
      prefixDigest: "",
      prefixMessages: 0,
    });
    expect(decideHistorySync([...prompt, acpReply("final")], window.checkpoints, {})).toEqual({ kind: "continue" });
  });

  test("bounded checkpoints stay aligned when system messages are filtered between turns", () => {
    const prompt = [
      { role: "system", content: [{ type: "text", text: "system prompt" }] },
      ...buildPrompt(600),
    ];
    const window = buildHistoryCheckpointWindow(prompt, { savedPrefix: [] });
    const nextTurn = [...prompt, acpReply("final"), { role: "user", content: [{ type: "text", text: "next" }] }];
    const priorPrompt = extractPriorPromptMessages(nextTurn);
    expect(decideHistorySync(priorPrompt, window.checkpoints, optionsFor(window))).toEqual({ kind: "continue" });
  });
});

describe("capped tool input serialization", () => {
  test("truncation fallback always honors the maxChars bound", () => {
    const payloads = [
      { text: '"'.repeat(4_000) },
      { text: "\\".repeat(4_000) },
      { text: "\u0000".repeat(4_000) },
      { text: "😀".repeat(2_000) },
      { a: "x".repeat(6_000), b: "y".repeat(6_000) },
    ];
    for (const maxChars of [2, 8, 17, 18, 19, 31, 32, 33, 64, 100, 512, 8_192]) {
      for (const payload of payloads) {
        const serialized = serializeCappedToolInput(payload, { maxChars });
        expect(serialized.length).toBeLessThanOrEqual(maxChars);
        expect(() => JSON.parse(serialized)).not.toThrow();
      }
    }
  });
});

describe("agy usage quota fetch fallbacks", () => {
  test("only an unsupported --json flag justifies a second plain usage spawn", () => {
    expect(shouldFallbackToPlainAgyUsage(new Error('agy usage --json exited with code 1\nunknown flag: --json'))).toBe(true);
    expect(shouldFallbackToPlainAgyUsage(new Error("flag provided but not defined: -json"))).toBe(true);
    expect(shouldFallbackToPlainAgyUsage(new Error("agy usage --json exited with code 1\nRESOURCE_EXHAUSTED (code 429)"))).toBe(false);
    expect(shouldFallbackToPlainAgyUsage(new Error("agy usage --json exited with code 1\nPermission denied (code 403)"))).toBe(false);
    expect(shouldFallbackToPlainAgyUsage(new Error("agy usage --json terminated by signal SIGTERM"))).toBe(false);
    expect(shouldFallbackToPlainAgyUsage(new Error("agy usage --json exited with code 1\nunauthenticated: sign in"))).toBe(false);
    expect(shouldFallbackToPlainAgyUsage(new Error("agy usage --json stdout exceeded 1048576 bytes"))).toBe(false);
  });

  test("failed usage polls are negatively cached and cleared by clearAgyQuotaCache", async () => {
    const { fetchAgyQuotaStructured } = await import("../src/binary.js");
    const previousAgyBin = process.env.AGY_BIN;
    process.env.AGY_BIN = process.execPath;
    let spawns = 0;
    const usageRunner = async (args: readonly string[]): Promise<string> => {
      spawns += 1;
      if (args.includes("--json")) throw new Error("agy usage --json exited with code 1\nRESOURCE_EXHAUSTED (code 429)");
      throw new Error("plain usage must not be spawned for a quota failure");
    };
    try {
      clearAgyQuotaCache();
      await expect(fetchAgyQuotaStructured({ usageRunner })).rejects.toThrow(/RESOURCE_EXHAUSTED/);
      expect(spawns).toBe(1);
      // A sequential poll within the negative TTL must not spawn again.
      await expect(fetchAgyQuotaStructured({ usageRunner })).rejects.toThrow(/RESOURCE_EXHAUSTED/);
      expect(spawns).toBe(1);
      clearAgyQuotaCache();
      await expect(fetchAgyQuotaStructured({ usageRunner })).rejects.toThrow(/RESOURCE_EXHAUSTED/);
      expect(spawns).toBe(2);
    } finally {
      clearAgyQuotaCache();
      if (previousAgyBin === undefined) delete process.env.AGY_BIN;
      else process.env.AGY_BIN = previousAgyBin;
    }
  });
});

const FIXED_QUOTA_NOW_MS = Date.parse("2026-12-12T03:00:00.000Z");

const compoundDurationCase = gen
  .tuple(
    gen.int({ min: 0, max: 3 }),
    gen.int({ min: 0, max: 5 }),
    gen.int({ min: 0, max: 5 }),
    gen.int({ min: 0, max: 5 }),
    gen.constantFrom("", " ", ", ", " and "),
    gen.constantFrom(
      "Please retry in ",
      "Quota resets in ",
      "Try again after ",
      "Rate limit reached in ",
      "RetryDelay: ",
      '{"retryDelay": "',
    ),
  )
  .map(([days, hours, mins, rawSecs, sep, prefix]) => {
    const secs = days === 0 && hours === 0 && mins === 0 && rawSecs === 0 ? 1 : rawSecs;
    const parts: string[] = [];
    if (days > 0) parts.push(`${days}d`);
    if (hours > 0) parts.push(`${hours}h`);
    if (mins > 0) parts.push(`${mins}m`);
    if (secs > 0) parts.push(`${secs}s`);
    const suffix = prefix.startsWith("{") ? '"}' : ".";
    const expected = days * 86_400 + hours * 3_600 + mins * 60 + secs;
    return { text: `${prefix}${parts.join(sep)}${suffix}`, expected: expected as number | undefined };
  });

const structuredNumericRetryCase = gen
  .tuple(
    gen.int({ min: 1, max: 600 }),
    gen.constantFrom(0, 0.2, 0.75),
    gen.constantFrom("Retry-After: ", "RetryDelay: ", '{"retryDelay": "'),
  )
  .map(([whole, frac, prefix]) => {
    const total = whole + frac;
    const expected = Math.ceil(total);
    if (prefix === '{"retryDelay": "') {
      return { text: `${prefix}${total}s"}`, expected: expected as number | undefined };
    }
    if (prefix === "RetryDelay: ") {
      return { text: `${prefix}${total}s`, expected: expected as number | undefined };
    }
    return { text: `${prefix}${whole}`, expected: whole as number | undefined };
  });

const futureIsoRetryCase = gen
  .tuple(
    gen.oneOf(gen.constantFrom(1, 59, 60, 300, 3_600, 19_104), gen.int({ min: 1, max: 10_000 })),
    gen.constantFrom("Quota resets at ", '"quotaResetTimeStamp": "', "Retry-After: ", ""),
  )
  .map(([deltaSec, prefix]) => {
    const iso = new Date(FIXED_QUOTA_NOW_MS + deltaSec * 1000).toISOString();
    const suffix = prefix.endsWith('"') ? '"' : "";
    return { text: `${prefix}${iso}${suffix}`, expected: deltaSec as number | undefined };
  });

const nonDurationRetryCase = gen.oneOf(
  gen
    .constantFrom(
      "",
      "   ",
      "5-hour usage limit reached",
      "API error (attempt 2): RESOURCE_EXHAUSTED (code 429)",
      "RetryDelay: 0s",
      "Retry-After: 0",
      "Please retry in 0s",
      "[2026-12-12T03:00:00Z] Error: rate limited in 3 attempts",
    )
    .map((text) => ({ text, expected: undefined as number | undefined })),
  gen.int({ min: 0, max: 3_600 }).map((pastSec) => ({
    text: `Quota resets at ${new Date(FIXED_QUOTA_NOW_MS - pastSec * 1000).toISOString()}`,
    expected: undefined as number | undefined,
  })),
);

const quotaRetryCase = gen.oneOf(
  compoundDurationCase,
  structuredNumericRetryCase,
  futureIsoRetryCase,
  nonDurationRetryCase,
);

propTest(
  "parseQuotaRetrySeconds parses durations, structured delays, and future ISO timestamps, and rejects zero/past/non-duration text",
  property(quotaRetryCase, ({ text, expected }) => {
    expect(parseQuotaRetrySeconds(text, FIXED_QUOTA_NOW_MS)).toBe(expected);
  })
    .example([{ text: "RESOURCE_EXHAUSTED (code 429): Please retry in 5h18m24s.", expected: 19_104 }])
    .example([{ text: '{"retryDelay": "19104.2s"}', expected: 19_105 }])
    .example([{ text: '"retryDelay": "0s", "quotaResetTimeStamp": "2026-12-12T04:00:00Z"', expected: 3_600 }])
    .example([{ text: "5-hour usage limit reached", expected: undefined }])
    .example([{ text: "Quota resets at 2026-12-12T02:00:00Z", expected: undefined }]),
);

const quotaClassifyCase = gen.oneOf(
  gen
    .tuple(
      gen.constantFrom(
        "Quota exceeded for metric: free_tier_requests, limit: 0, model: gemini-2.5-pro.",
        "This model is not available on your current plan. Upgrade to a paid tier.",
        "model_not_available: zero-quota on this account",
      ),
      gen.constantFrom("", " Please retry in 10s.", " Too many requests. Retry in 600s."),
    )
    .map(([base, tail]) => ({ text: `${base}${tail}`, expectedKind: "unavailable" as const })),
  gen
    .tuple(
      gen.constantFrom(
        "5-hour usage limit reached",
        "Individual quota reached",
        "Daily quota exceeded",
        "QUOTA_EXHAUSTED",
      ),
      gen.constantFrom("", ". Please retry in 15s.", ". Please retry in 5h18m24s."),
    )
    .map(([base, tail]) => ({ text: `${base}${tail}`, expectedKind: "allowance" as const })),
  gen
    .tuple(
      gen.constantFrom("RESOURCE_EXHAUSTED (code 429)", "Too many requests (code 429)", "Rate limited"),
      gen.int({ min: 300, max: 3_600 }),
    )
    .map(([base, sec]) => ({ text: `${base}: RetryDelay: ${sec}s`, expectedKind: "allowance" as const })),
  gen
    .tuple(
      gen.constantFrom(
        "Quota exceeded for quota metric 'requests per minute'",
        "Too many requests (code 429)",
        "API error (attempt 1): RESOURCE_EXHAUSTED (code 429)",
      ),
      gen.oneOf(gen.constant(""), gen.int({ min: 1, max: 299 }).map((sec) => `. Retry in ${sec}s.`)),
    )
    .map(([base, tail]) => ({ text: `${base}${tail}`, expectedKind: "burst" as const })),
);

propTest(
  "classifyQuotaError partitions unavailable, allowance, and burst errors and preserves retrySeconds",
  property(quotaClassifyCase, ({ text, expectedKind }) => {
    const result = classifyQuotaError(text, FIXED_QUOTA_NOW_MS);
    const expectedRetry = parseQuotaRetrySeconds(text, FIXED_QUOTA_NOW_MS);
    expect(result.kind).toBe(expectedKind);
    expect(result.retrySeconds).toBe(expectedRetry);
    expect("retrySeconds" in result).toBe(expectedRetry !== undefined);
  })
    .example([{ text: "Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: gemini-2.5-pro. Please retry in 10s.", expectedKind: "unavailable" }])
    .example([{ text: "5-hour usage limit reached. Please retry in 5h18m24s.", expectedKind: "allowance" }])
    .example([{ text: "RESOURCE_EXHAUSTED (code 429): RetryDelay: 19104s", expectedKind: "allowance" }])
    .example([{ text: "Too many requests (code 429), try again in 120s", expectedKind: "burst" }]),
);

const breakerMessageCase = gen.oneOf(
  gen
    .tuple(
      gen.constantFrom("", "API error: ", "PERMISSION_DENIED: "),
      gen.constantFrom("disabled in this account for violation of Terms of Service", "DISABLED IN THIS ACCOUNT FOR VIOLATION OF TERMS OF SERVICE"),
      gen.constantFrom("", " (code 403)", " — contact support"),
    )
    .map(([pre, core, post]) => ({ message: `${pre}${core}${post}`, expectedTos: true, expectedGlobal: true })),
  gen
    .tuple(
      gen.constantFrom("API error ", "Upstream "),
      gen.constantFrom("(code 403)", "PERMISSION_DENIED", "permission_denied"),
      gen.constantFrom("", ": access denied"),
    )
    .map(([pre, core, post]) => ({ message: `${pre}${core}${post}`, expectedTos: false, expectedGlobal: true })),
  gen
    .constantFrom("RESOURCE_EXHAUSTED (code 429)", "5-hour usage limit reached", "Rate limit exceeded", "Temporary 503 failure", "")
    .map((message) => ({ message, expectedTos: false, expectedGlobal: false })),
);

propTest(
  "isTosDisabledError and isGlobalBreakerError partition ToS, 403/PERMISSION_DENIED, and non-breaker messages",
  property(breakerMessageCase, ({ message, expectedTos, expectedGlobal }) => {
    const isTos = isTosDisabledError(message);
    const isGlobal = isGlobalBreakerError(message);
    expect(isTos).toBe(expectedTos);
    expect(isGlobal).toBe(expectedGlobal);
    if (isTos) expect(isGlobal).toBe(true);
  })
    .example([{ message: "Antigravity has been disabled in this account for violation of Terms of Service", expectedTos: true, expectedGlobal: true }])
    .example([{ message: "API error (attempt 1): PERMISSION_DENIED (code 403)", expectedTos: false, expectedGlobal: true }])
    .example([{ message: "RESOURCE_EXHAUSTED (code 429)", expectedTos: false, expectedGlobal: false }]),
);

const cooldownSecondsGen = gen.oneOf(
  gen.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -100, -0.5, 0, 0.1, 0.9, 1, 59, 60, 61, 120, 3_599, 3_600, 3_660, 86_399, 86_400, 90_000),
  gen.int({ min: 1, max: 200_000 }),
);

propTest(
  "formatCooldownDuration never emits NaN and formats compact durations consistently across all boundaries",
  property(cooldownSecondsGen, (seconds) => {
    const out = formatCooldownDuration(seconds);
    expect(out).not.toContain("NaN");
    expect(out).not.toContain("Infinity");
    expect(out).not.toContain("-");
    if (!Number.isFinite(seconds) || seconds <= 0) {
      expect(out).toBe("0s");
      return;
    }
    const total = Math.ceil(seconds);
    if (total <= 60) {
      expect(out).toBe(`${total}s`);
    } else if (total < 3_600) {
      expect(out).toMatch(/^\d+m(?: \d+s)?$/);
      expect(parseQuotaRetrySeconds(`retry in ${out}`, FIXED_QUOTA_NOW_MS)).toBe(total);
    } else if (total < 86_400) {
      expect(out).toMatch(/^\d+h(?: \d+m)?$/);
      const expectedHours = Math.floor(total / 3_600);
      const expectedMins = Math.floor((total % 3_600) / 60);
      expect(out).toBe(expectedMins > 0 ? `${expectedHours}h ${expectedMins}m` : `${expectedHours}h`);
    } else {
      expect(out).toMatch(/^\d+d(?: \d+h)?$/);
      const expectedDays = Math.floor(total / 86_400);
      const expectedHours = Math.floor((total % 86_400) / 3_600);
      expect(out).toBe(expectedHours > 0 ? `${expectedDays}d ${expectedHours}h` : `${expectedDays}d`);
    }
  })
    .example([0])
    .example([-10])
    .example([Number.NaN])
    .example([60])
    .example([61])
    .example([3_600])
    .example([19_104])
    .example([86_400]),
);

const titleWord = gen.constantFrom(
  "fix",
  "audit",
  "session",
  "bridge",
  "quota",
  "retry,",
  "fallback:",
  "timeout;",
  "check!",
  "ready?",
  "step-",
  "done.",
  "café",
  "日本語",
);

const titlePhrase = gen
  .array(titleWord, { minLength: 1, maxLength: 14 })
  .map((words) => words.join(" "));

const titleCase = gen.oneOf(
  gen
    .tuple(titlePhrase, gen.constantFrom("string", "parts"), gen.bool())
    .map(([phrase, contentShape, includeLeadingNonUser]) => {
      const userMsg =
        contentShape === "string"
          ? { role: "user", content: `  ${phrase.replaceAll(" ", "  \n ")}  ` }
          : { role: "user", content: [{ type: "text", text: phrase }] };
      const messages = includeLeadingNonUser
        ? [{ role: "system", content: "You are helpful." }, { role: "assistant", content: "ignored" }, userMsg]
        : [userMsg];
      return { messages, expectedSource: phrase.replace(/\s+/g, " ").trim() as string | undefined };
    }),
  gen
    .tuple(titlePhrase, gen.bool())
    .map(([phrase, withLeadIn]) => ({
      messages: [
        {
          role: "user",
          content: withLeadIn
            ? `Here is the first message of the conversation:\n<message>\n${phrase}\n</message>`
            : `<message>${phrase}</message>`,
        },
      ],
      expectedSource: phrase.replace(/\s+/g, " ").trim() as string | undefined,
    })),
  gen
    .tuple(titlePhrase, titlePhrase, gen.bool())
    .map(([orig, recentUser, withLeadIn]) => ({
      messages: [
        {
          role: "user",
          content: `${withLeadIn ? "Here is the conversation so far:\n" : ""}<conversation>\nOriginal request: ${orig}\nRecent conversation:\nUser: ${recentUser}\nAssistant: Done.\n</conversation>`,
        },
      ],
      expectedSource: orig.replace(/\s+/g, " ").trim() as string | undefined,
    })),
  gen
    .tuple(titlePhrase, gen.bool())
    .map(([recentUser, withLeadIn]) => ({
      messages: [
        {
          role: "user",
          content: `${withLeadIn ? "Here is the conversation so far:\n" : ""}<conversation>\nRecent conversation:\nAssistant: Ready.\nUser: ${recentUser}\n</conversation>`,
        },
      ],
      expectedSource: recentUser.replace(/\s+/g, " ").trim() as string | undefined,
    })),
  gen
    .constantFrom(
      [],
      [{ role: "system", content: "sys" }],
      [{ role: "assistant", content: "hello" }],
      [{ role: "user", content: "   \n\t  " }],
      [{ role: "user", content: "<conversation>\n   \n</conversation>" }],
      [{ role: "user", content: [{ type: "file", filename: "a.txt" }] }],
    )
    .map((messages) => ({ messages, expectedSource: undefined as string | undefined })),
);

propTest(
  "summarizeTitleFromMessages unwraps conversation/message prompts, trims cleanly at word boundaries, and returns undefined on blank inputs",
  property(titleCase, ({ messages, expectedSource }) => {
    const title = summarizeTitleFromMessages(messages);
    if (expectedSource === undefined) {
      expect(title).toBeUndefined();
      return;
    }
    expect(title).toBeDefined();
    const actual = title!;
    expect(actual.length).toBeGreaterThan(0);
    expect(actual.length).toBeLessThanOrEqual(60);
    expect(actual).toBe(actual.trim());
    expect(actual).not.toMatch(/[\r\n]|\s{2,}/);
    expect(actual).not.toContain("<conversation>");
    expect(actual).not.toContain("</conversation>");
    expect(actual).not.toContain("<message>");
    expect(actual).not.toContain("</message>");
    expect(actual).not.toContain("Original request:");

    if (expectedSource.length <= 60) {
      expect(actual).toBe(expectedSource);
    } else {
      expect(actual.endsWith("...")).toBe(true);
      const head = actual.slice(0, -3);
      expect(head.length).toBeGreaterThan(0);
      expect(head).not.toMatch(/[\s,.;:!?-]$/);
      const slice = expectedSource.slice(0, 57);
      const lastSpace = slice.lastIndexOf(" ");
      const expectedHead = (lastSpace >= 24 ? slice.slice(0, lastSpace) : slice).replace(/[\s,.;:!?-]+$/, "");
      expect(actual).toBe(`${expectedHead || slice.trimEnd()}...`);
    }
  })
    .example([
      {
        messages: [
          {
            role: "user",
            content:
              "Here is the conversation so far:\n<conversation>\nOriginal request: Investigate intermittent authentication timeout, retry, and fallback behavior in session bridge\nRecent conversation:\nUser: follow up\n</conversation>",
          },
        ],
        expectedSource:
          "Investigate intermittent authentication timeout, retry, and fallback behavior in session bridge",
      },
    ])
    .example([
      {
        messages: [{ role: "user", content: "<conversation>\n   \n</conversation>" }],
        expectedSource: undefined,
      },
    ]),
);

const VALID_UNIFIED_FINISH_REASONS = new Set<UnifiedFinishReason>(["stop", "length", "content-filter", "error", "other"]);

const stopReasonInput = gen.oneOf(
  gen.constant(undefined as string | undefined),
  gen.constantFrom("", "   ", "\t\n"),
  gen.constantFrom("end_turn", "cancelled", "max_turn_requests", "max_tokens", "refusal", "error"),
  gen
    .constantFrom("end_turn", "cancelled", "max_tokens", "refusal", "error", "custom_stop")
    .map((reason) => `  ${reason}  `),
  gen.string({ maxLength: 24 }),
);

propTest(
  "mapAcpStopReason is total over arbitrary strings and returns a valid UnifiedFinishReason",
  property(stopReasonInput, (raw) => {
    const mapped = mapAcpStopReason(raw);
    expect(VALID_UNIFIED_FINISH_REASONS.has(mapped.unified)).toBe(true);
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed) {
      expect(mapped).toEqual({ unified: "stop", raw: "end_turn" });
      return;
    }
    expect(mapped.raw).toBe(trimmed);
    if (trimmed === "max_tokens") expect(mapped.unified).toBe("length");
    else if (trimmed === "refusal") expect(mapped.unified).toBe("content-filter");
    else if (trimmed === "error") expect(mapped.unified).toBe("error");
    else expect(mapped.unified).toBe("stop");
  })
    .example([undefined])
    .example(["   "])
    .example(["max_tokens"])
    .example(["refusal"])
    .example(["error"])
    .example(["cancelled"])
    .example(["unknown_reason"]),
);

const upstreamSecretGen = gen
  .tuple(
    gen.constantFrom("ghp_", "Bearer ", "sk-", "AIza"),
    gen.string({ charset: "alphanumeric", minLength: 24, maxLength: 32 }),
  )
  .map(([prefix, body]) => ({ full: `${prefix}${body}`, secret: body }));

const upstreamErrorSpec = (template: string, statusCode: number, errorCode: string, expectNoRetryAfter = false) => ({
  template,
  statusCode,
  errorCode,
  expectNoRetryAfter,
});
const upstreamErrorSpecGen = gen.constantFrom(
  upstreamErrorSpec("prompt is too long for this model", 400, "context_length_exceeded"),
  upstreamErrorSpec("413 payload too large", 413, "request_too_large"),
  upstreamErrorSpec("Request blocked by content filtering", 400, "content_policy_violation"),
  upstreamErrorSpec("disabled in this account for violation of Terms of Service. Retry in 60s.", 403, "permission_denied", true),
  upstreamErrorSpec("PERMISSION_DENIED (code 403)", 403, "permission_denied"),
  upstreamErrorSpec("401 unauthenticated: invalid api key", 401, "authentication_error"),
  upstreamErrorSpec("RESOURCE_EXHAUSTED (code 429): Too many requests, retry in 15s", 429, "rate_limit_exceeded"),
  upstreamErrorSpec("429 5-hour usage limit reached, retry in 600s", 429, "insufficient_quota"),
  upstreamErrorSpec("503 service unavailable", 503, "overloaded_error"),
  upstreamErrorSpec("529 overloaded", 529, "overloaded_error"),
  upstreamErrorSpec("504 gateway timeout", 504, "server_error"),
  upstreamErrorSpec("404 unknown model key", 404, "model_not_found"),
  upstreamErrorSpec("400 INVALID_ARGUMENT", 400, "invalid_request_error"),
  upstreamErrorSpec("upstream 502 failure", 502, "server_error"),
  upstreamErrorSpec("unexpected upstream failure", 500, "server_error"),
);

const upstreamErrorCase = gen
  .tuple(
    upstreamErrorSpecGen,
    upstreamSecretGen,
    gen.constantFrom("error", "string", "retryable-api-error", "non-retryable-api-error"),
    gen.constantFrom(undefined, -5, 0, Number.NaN, 12.2),
  )
  .map(([spec, secret, wrapper, directRetryAfter]) => ({ spec, secret, wrapper, directRetryAfter }));

propTest(
  "toUpstreamApiCallError and createAcpApiCallError always return non-retryable APICallError and scrub embedded secrets",
  property(upstreamErrorCase, ({ spec, secret, wrapper, directRetryAfter }) => {
    const rawMessage = `${spec.template} (${secret.full})`;
    if (wrapper === "retryable-api-error") {
      const input = new APICallError({
        message: spec.template,
        url: "acp://agy",
        requestBodyValues: {},
        statusCode: 200,
        isRetryable: true,
      });
      const out = toUpstreamApiCallError(input);
      expect(APICallError.isInstance(out)).toBe(true);
      expect(out.isRetryable).toBe(false);
      expect(out.statusCode).toBe(500);
      expect(out.cause).toBe(input);
      return;
    }
    if (wrapper === "non-retryable-api-error") {
      const input = createAcpApiCallError({
        message: rawMessage,
        statusCode: spec.statusCode,
        errorCode: spec.errorCode,
        retryAfterSeconds: directRetryAfter,
      });
      expect(input.isRetryable).toBe(false);
      expect(input.message).not.toContain(secret.secret);
      expect(input.responseBody ?? "").not.toContain(secret.secret);
      if (typeof directRetryAfter === "number" && Number.isFinite(directRetryAfter) && directRetryAfter > 0) {
        expect(input.responseHeaders?.["retry-after"]).toBe(String(Math.ceil(directRetryAfter)));
      } else {
        expect(input.responseHeaders?.["retry-after"]).toBeUndefined();
      }
      expect(toUpstreamApiCallError(input)).toBe(input);
      return;
    }

    const input = wrapper === "error" ? new Error(rawMessage) : rawMessage;
    const out = toUpstreamApiCallError(input);
    expect(APICallError.isInstance(out)).toBe(true);
    expect(out.isRetryable).toBe(false);
    expect(out.statusCode).toBe(spec.statusCode);
    expect(out.message).not.toContain(secret.secret);
    expect(out.responseBody ?? "").not.toContain(secret.secret);
    const parsedBody = JSON.parse(out.responseBody ?? "{}") as { error?: { code?: string; message?: string } };
    expect(parsedBody.error?.code).toBe(spec.errorCode);
    if (spec.expectNoRetryAfter) {
      expect(out.responseHeaders?.["retry-after"]).toBeUndefined();
    }
  })
    .example([{
      spec: upstreamErrorSpec("disabled in this account for violation of Terms of Service. Retry in 60s.", 403, "permission_denied", true),
      secret: { full: "Bearer SuperSecretToken1234567890abcd", secret: "SuperSecretToken1234567890abcd" },
      wrapper: "error",
      directRetryAfter: undefined,
    }])
    .example([{
      spec: upstreamErrorSpec("RESOURCE_EXHAUSTED (code 429): Too many requests, retry in 15s", 429, "rate_limit_exceeded"),
      secret: { full: "ghp_1234567890abcdef1234567890abcd", secret: "1234567890abcdef1234567890abcd" },
      wrapper: "non-retryable-api-error",
      directRetryAfter: 15.2,
    }]),
);

const interruptedHistoryCase = gen
  .tuple(
    gen.array(historyText, { minLength: 1, maxLength: 3 }),
    gen.array(historyText, { minLength: 1, maxLength: 3 }),
    gen.constantFrom(
      "trailing-text-only",
      "external-after-partial",
      "partial-with-unmatched-tool-call",
      "partial-with-matched-acp-tool",
      "partial-with-completed-acp-tool",
      "partial-with-separate-tool-result",
      "unmatched-tool-in-prefix",
      "mutated-prefix",
    ),
  )
  .map(([prefixTexts, partialTexts, scenario]) => ({ prefixTexts, partialTexts, scenario }));

propTest(
  "decideHistorySync handles interrupted partial assistant turns, external catch-up, and tool-call safety",
  property(interruptedHistoryCase, ({ prefixTexts, partialTexts, scenario }) => {
    const prefix: any[] = [];
    for (const [index, text] of prefixTexts.entries()) {
      prefix.push({ role: "user", content: [{ type: "text", text: `turn ${index}: ${text}` }] });
      if (index < prefixTexts.length - 1) {
        prefix.push({
          role: "assistant",
          providerMetadata: { "agy-client": { sessionID: `s${index}` } },
          content: [{ type: "text", text: `reply ${index}` }],
        });
      }
    }
    const partials = partialTexts.map((text, index) => ({
      role: "assistant",
      content: [{ type: "text", text: `partial ${index}: ${text}` }],
    }));

    if (scenario === "unmatched-tool-in-prefix") {
      const prefixWithUnmatched = [
        ...prefix,
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "tc_unmatched", toolName: "read", input: { path: "a.ts" } }],
        },
        { role: "user", content: [{ type: "text", text: "follow up" }] },
      ];
      const saved = fingerprintPromptGroups(prefixWithUnmatched).map(({ hash, role }) => ({ hash, role }));
      expect(decideHistorySync([...prefixWithUnmatched, ...partials], saved, { interrupted: true })).toEqual({
        kind: "changed",
      });
      return;
    }

    const saved = fingerprintPromptGroups(prefix).map(({ hash, role }) => ({ hash, role }));

    if (scenario === "trailing-text-only") {
      expect(decideHistorySync([...prefix, ...partials], saved, { interrupted: true })).toEqual({ kind: "continue" });
      expect(decideHistorySync([...prefix, ...partials], saved)).toEqual({
        kind: "catch-up",
        deltaStart: prefix.length,
      });
      return;
    }

    if (scenario === "external-after-partial") {
      const prior = [
        ...prefix,
        ...partials,
        { role: "user", content: [{ type: "text", text: "external follow-up" }] },
        { role: "assistant", content: [{ type: "text", text: "external reply" }] },
      ];
      expect(decideHistorySync(prior, saved, { interrupted: true })).toEqual({
        kind: "catch-up",
        deltaStart: prefix.length + partials.length,
      });
      return;
    }

    if (scenario === "partial-with-unmatched-tool-call") {
      const partialWithTool = {
        role: "assistant",
        content: [
          { type: "text", text: "running tool..." },
          { type: "tool-call", toolCallId: "tc_1", toolName: "read", input: { path: "README.md" } },
        ],
      };
      expect(decideHistorySync([...prefix, partialWithTool], saved, { interrupted: true })).toEqual({
        kind: "changed",
      });
      return;
    }

    if (scenario === "partial-with-matched-acp-tool") {
      const acpPartialWithMatchedTool = {
        role: "assistant",
        providerMetadata: { "agy-client": { acp: true } },
        content: [
          { type: "tool-call", toolCallId: "tc_2", toolName: "read", input: { path: "README.md" }, providerExecuted: true },
          { type: "tool-result", toolCallId: "tc_2", toolName: "read", output: { status: "cancelled" } },
        ],
      };
      expect(decideHistorySync([...prefix, acpPartialWithMatchedTool], saved, { interrupted: true })).toEqual({
        kind: "changed",
      });
      return;
    }

    if (scenario === "partial-with-completed-acp-tool") {
      const acpPartialWithCompletedTool = {
        role: "assistant",
        providerMetadata: { "agy-client": { acp: true } },
        content: [
          { type: "tool-call", toolCallId: "tc_4", toolName: "read", input: { path: "README.md" }, providerExecuted: true },
          { type: "tool-result", toolCallId: "tc_4", toolName: "read", output: { status: "completed", ok: true } },
        ],
      };
      expect(decideHistorySync([...prefix, acpPartialWithCompletedTool], saved, { interrupted: true })).toEqual({
        kind: "continue",
      });
      return;
    }

    if (scenario === "partial-with-separate-tool-result") {
      const prior = [
        ...prefix,
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "tc_3", toolName: "read", input: { path: "README.md" } }],
        },
        { role: "tool", content: [{ type: "tool-result", toolCallId: "tc_3", toolName: "read", output: "ok" }] },
      ];
      expect(decideHistorySync(prior, saved, { interrupted: true })).toEqual({ kind: "changed" });
      return;
    }

    const mutated = prefix.map((msg, index) =>
      index === 0 ? { ...msg, content: [{ type: "text", text: `${msg.content[0].text} edited` }] } : msg,
    );
    expect(decideHistorySync([...mutated, ...partials], saved, { interrupted: true })).toEqual({ kind: "changed" });
  })
    .example([{ prefixTexts: ["first prompt"], partialTexts: ["partial reply before cancel"], scenario: "trailing-text-only" }])
    .example([{ prefixTexts: ["first prompt"], partialTexts: ["partial reply"], scenario: "external-after-partial" }])
    .example([{ prefixTexts: ["first prompt"], partialTexts: ["partial reply"], scenario: "partial-with-unmatched-tool-call" }])
    .example([{ prefixTexts: ["first prompt"], partialTexts: ["partial reply"], scenario: "partial-with-completed-acp-tool" }])
    .example([{ prefixTexts: ["first prompt"], partialTexts: ["partial reply"], scenario: "unmatched-tool-in-prefix" }]),
);

const permissionTagGen = gen.constantFrom(
  "BlockedError",
  "CorrectedError",
  "DeclinedError",
  "Tool.Error",
  "Permission.BlockedError",
  "Permission.CorrectedError",
  "Permission.DeclinedError",
  "UnknownError",
);

const permissionSecretGen = gen
  .tuple(gen.string({ charset: "alphanumeric", minLength: 12, maxLength: 16 }), gen.constantFrom("ghp_", "sk-"))
  .map(([token, prefix]) => ({ token, raw: `${prefix}${token}` }));

const permissionArbitraryGen = gen.oneOf(
  gen.constant(undefined),
  gen.constant(null),
  gen.bool(),
  gen.int({ min: -100, max: 100 }),
  gen.constantFrom("", "  ", "BlockedError", "Permission.CorrectedError", "plain"),
  gen.array(
    gen.oneOf(gen.constant(undefined), gen.constant(null), gen.int({ min: -5, max: 5 }), gen.constantFrom("x", "DeclinedError")),
    { minLength: 0, maxLength: 3 },
  ),
  gen.record({
    _tag: gen.constantFrom("BlockedError", "Permission.CorrectedError", "Permission.DeclinedError", "Other", ""),
    name: gen.constantFrom("BlockedError", "CorrectedError", "DeclinedError", "Error", ""),
    message: gen.constantFrom("", "  ", "denied", "token=ghp_abcdef1234567890"),
  }),
);

propTest(
  "classifyPermissionAssertError is total, respects the 3-level cause depth cap with cycles, and scrubs/caps messages",
  property(
    gen.record({
      mode: gen.constantFrom("arbitrary", "chain"),
      arbitrary: permissionArbitraryGen,
      tag: permissionTagGen,
      useName: gen.bool(),
      tagDepth: gen.int({ min: 0, max: 4 }),
      cyclic: gen.bool(),
      padLen: gen.int({ min: 0, max: 650 }),
      secret: permissionSecretGen,
    }),
    ({ mode, arbitrary, tag, useName, tagDepth, cyclic, padLen, secret }) => {
      if (mode === "arbitrary") {
        const result = classifyPermissionAssertError(arbitrary);
        expect(["blocked", "corrected", "declined"]).toContain(result.kind);
        if (result.message !== undefined) {
          expect(result.message).toBe(result.message.trim());
          expect(result.message.length).toBeLessThanOrEqual(500);
          expect(result.message).not.toContain("ghp_abcdef1234567890");
        }
        return;
      }

      const rawField = `  prefix ${secret.raw} ${"x".repeat(padLen)}  `;
      const root: Record<string, unknown> = {};
      let node = root;
      for (let depth = 1; depth <= tagDepth; depth++) {
        const child: Record<string, unknown> = {};
        node.cause = child;
        node = child;
      }
      node[useName ? "name" : "_tag"] = tag;
      const normalized = tag.replace(/^.*\./, "").trim();
      if (normalized === "BlockedError") node.reason = rawField;
      else if (normalized === "CorrectedError") node.feedback = rawField;
      else node.message = rawField;
      if (cyclic) node.cause = root;

      const result = classifyPermissionAssertError(root);
      const recognized =
        tagDepth <= 2
          ? ({ BlockedError: "blocked", CorrectedError: "corrected", DeclinedError: "declined" } as const)[
              normalized as "BlockedError" | "CorrectedError" | "DeclinedError"
            ]
          : undefined;
      if (recognized === undefined || recognized === "declined") {
        expect(result).toEqual({ kind: "declined" });
        return;
      }
      expect(result.kind).toBe(recognized);
      expect(result.message).toBeDefined();
      expect(result.message!.startsWith("prefix [REDACTED]")).toBe(true);
      expect(result.message!.length).toBeLessThanOrEqual(500);
      expect(result.message).toBe(result.message!.trim());
      expect(result.message).not.toContain(secret.token);
      expect(result.message).not.toContain(secret.raw);
    },
  )
    .example([
      {
        mode: "arbitrary",
        arbitrary: undefined,
        tag: "BlockedError",
        useName: false,
        tagDepth: 0,
        cyclic: true,
        padLen: 0,
        secret: { token: "abcdef123456", raw: "ghp_abcdef123456" },
      },
    ])
    .example([
      {
        mode: "chain",
        arbitrary: null,
        tag: "Permission.CorrectedError",
        useName: false,
        tagDepth: 2,
        cyclic: true,
        padLen: 650,
        secret: { token: "abcdef123456", raw: "ghp_abcdef123456" },
      },
    ]),
);

const permissionBuilderCaseGen = gen.record({
  kind: gen.constantFrom("blocked", "corrected", "declined"),
  action: gen.constantFrom("", "   ", "edit", " edit ", "run tests", "line1\nline2"),
  tool: gen.constantFrom("", "  ", "read", " read ", "shell", "line1\nline2"),
  hasResource: gen.bool(),
  resource: gen.constantFrom("", "   ", "src/app.ts", "a|b\nc"),
  hasAgent: gen.bool(),
  agent: gen.constantFrom("", "   ", "build"),
  hasMessage: gen.bool(),
  message: gen.constantFrom("", "  ", "Use staging", "line1\nline2"),
  secret: permissionSecretGen,
  secretSlot: gen.constantFrom("none", "action", "tool", "resource", "agent", "message"),
  padLen: gen.constantFrom(0, 520),
});

propTest(
  "buildPermissionContinuationPrompt and buildPermissionStopNotice apply kind branches, fallbacks, and secret scrubbing",
  property(permissionBuilderCaseGen, (c) => {
    let action = c.action;
    let tool = c.tool;
    let resource: string | undefined = c.hasResource ? c.resource : undefined;
    let agent: string | undefined = c.hasAgent ? c.agent : undefined;
    let message: string | undefined = c.hasMessage ? c.message : undefined;
    const longSecret = `  marker ${c.secret.raw} ${"z".repeat(c.padLen)}  `;
    if (c.secretSlot === "action") action = longSecret;
    else if (c.secretSlot === "tool") tool = longSecret;
    else if (c.secretSlot === "resource") resource = longSecret;
    else if (c.secretSlot === "agent") agent = longSecret;
    else if (c.secretSlot === "message") message = longSecret;

    const denial = {
      kind: c.kind,
      action,
      tool,
      ...(resource !== undefined ? { resource } : {}),
      ...(agent !== undefined ? { agent } : {}),
      ...(message !== undefined ? { message } : {}),
    };
    const prompt = buildPermissionContinuationPrompt(denial);
    const notice = buildPermissionStopNotice(denial);

    expect(prompt.startsWith(PERMISSION_CONTINUE_PREFIX)).toBe(true);
    for (const text of [prompt, notice]) {
      expect(typeof text).toBe("string");
      expect(text).not.toContain(c.secret.token);
      expect(text).not.toContain(c.secret.raw);
    }
    expect(notice).toContain("Antigravity stopped this turn.");
    expect(notice).toContain("Send a follow-up message to continue or switch agents.");

    const fragment = (slot: string, value: string | undefined) =>
      value === undefined ? "" : slot === c.secretSlot ? "marker [REDACTED]" : value.trim();
    const actionFragment = fragment("action", action);
    const toolFragment = fragment("tool", tool);
    const resourceFragment = fragment("resource", resource);
    const agentFragment = fragment("agent", agent);
    const messageFragment = fragment("message", message);

    if (!actionFragment) {
      expect(prompt).toContain("the requested action");
      expect(notice).toContain("the requested action");
    } else {
      expect(prompt).toContain(actionFragment);
      expect(notice).toContain(actionFragment);
      if (c.kind === "corrected") expect(prompt).toContain(`for action ${actionFragment} `);
      else expect(prompt).toContain(`denied ${actionFragment} `);
    }
    if (!toolFragment) expect(prompt).toContain("tool unknown");
    else expect(prompt).toContain(`tool ${toolFragment}`);
    if (resourceFragment) {
      expect(prompt).toContain(`, target ${resourceFragment}`);
      expect(notice).toContain(`(${resourceFragment}`);
    } else {
      expect(prompt).not.toContain(", target ");
    }
    if (agentFragment) {
      expect(notice).toContain(` Active agent: ${agentFragment}`);
      if (c.kind === "corrected") expect(prompt).not.toContain(", active agent ");
      else expect(prompt).toContain(`, active agent ${agentFragment}`);
    } else {
      expect(prompt).not.toContain(", active agent ");
    }

    if (c.kind === "corrected") {
      expect(prompt).toContain("The user rejected permission for action");
      expect(prompt).toContain("Follow the user's feedback and continue the task");
      expect(notice).toContain("The user rejected permission for ");
      if (messageFragment) {
        expect(prompt).toContain(`with feedback: ${messageFragment}`);
        expect(notice).toContain(` Reason: ${messageFragment}`);
      } else {
        expect(prompt).toContain("without feedback");
        expect(notice).not.toContain(" Reason: ");
      }
    } else {
      expect(prompt).toContain("OpenCode's permission policy denied");
      expect(prompt).toContain("Do not repeat or circumvent");
      expect(notice).toContain("OpenCode's permission policy denied ");
      if (messageFragment) {
        expect(prompt).toContain(`with reason: ${messageFragment}`);
        expect(notice).toContain(` Reason: ${messageFragment}`);
      } else {
        expect(prompt).not.toContain("with reason:");
        expect(notice).not.toContain(" Reason: ");
      }
    }
  }),
);

const thinPartSpecGen = gen.constantFrom(
  { kind: "text", text: "alpha" },
  { kind: "text", text: "beta 🚀" },
  { kind: "text", text: "" },
  { kind: "text", text: "  spaced  " },
  { kind: "other", text: "ignored part" },
);

const thinPromptCaseGen = gen.record({
  systemBefore: gen.int({ min: 0, max: 2 }),
  priorTurns: gen.int({ min: 0, max: 3 }),
  trailingUsers: gen.array(gen.array(thinPartSpecGen, { minLength: 0, maxLength: 3 }), { minLength: 0, maxLength: 3 }),
  trailingSystem: gen.bool(),
});

propTest(
  "buildThinPromptBlocks emits only trailing user text blocks (or Continue) and ignores prior/system turns",
  property(thinPromptCaseGen, ({ systemBefore, priorTurns, trailingUsers, trailingSystem }) => {
    const prompt: any[] = [];
    for (let i = 0; i < systemBefore; i++) {
      prompt.push({ role: "system", content: [{ type: "text", text: `system-${i}` }] });
    }
    for (let i = 0; i < priorTurns; i++) {
      prompt.push({ role: "user", content: [{ type: "text", text: `prior-user-${i}` }] });
      prompt.push({ role: "assistant", content: [{ type: "text", text: `prior-assistant-${i}` }] });
    }
    for (const parts of trailingUsers) {
      prompt.push({
        role: "user",
        content: parts.map((part) => (part.kind === "text" ? { type: "text", text: part.text } : { type: "reasoning", text: part.text })),
      });
    }
    if (trailingSystem) prompt.push({ role: "system", content: [{ type: "text", text: "trailing-system" }] });

    const before = JSON.stringify(prompt);
    const blocks = buildThinPromptBlocks(prompt);
    expect(JSON.stringify(prompt)).toBe(before);

    const expectedTexts = trailingUsers.flatMap((parts) =>
      parts.filter((part) => part.kind === "text" && part.text.length > 0).map((part) => part.text),
    );
    if (expectedTexts.length === 0) {
      expect(blocks).toEqual([{ type: "text", text: "Continue." }]);
    } else {
      expect(blocks).toEqual(expectedTexts.map((text) => ({ type: "text", text })));
    }
    for (const block of blocks) {
      const text = (block as any).text ?? "";
      expect(text).not.toContain("prior-user-");
      expect(text).not.toContain("prior-assistant-");
      expect(text).not.toContain("system-");
      expect(text).not.toContain("trailing-system");
    }
  }),
);

test("buildThinPromptBlocks supports inline audio, embedded audio/video resources, and oversized media placeholders", () => {
  const audioPrompt = [mediaPrompt("clip.mp3", "audio/mpeg", "data:audio/mpeg;base64,QUJDRA==")];
  expect(buildThinPromptBlocks(audioPrompt, { audio: true })).toEqual([
    { type: "audio", data: "QUJDRA==", mimeType: "audio/mpeg" },
  ]);
  expect(buildThinPromptBlocks(audioPrompt)).toEqual([
    {
      type: "resource",
      resource: { uri: "file:///clip.mp3", mimeType: "audio/mpeg", blob: "QUJDRA==" },
    },
  ]);
  expect(buildThinPromptBlocks(audioPrompt, { audio: true, embeddedContext: false })).toEqual([
    { type: "audio", data: "QUJDRA==", mimeType: "audio/mpeg" },
  ]);

  const videoPrompt = [mediaPrompt("movie.mp4", "video/mp4", "data:video/mp4;base64,RUZHSA==")];
  expect(buildThinPromptBlocks(videoPrompt, { embeddedContext: true })).toEqual([
    {
      type: "resource",
      resource: { uri: "file:///movie.mp4", mimeType: "video/mp4", blob: "RUZHSA==" },
    },
  ]);

  const oversized = `data:audio/mpeg;base64,${"A".repeat(28_000_004)}`;
  expect(buildThinPromptBlocks([mediaPrompt("large.mp3", "audio/mpeg", oversized)], { audio: true })).toEqual([
    { type: "text", text: "[Attached file: large.mp3 (audio/mpeg)]" },
  ]);
});

test("buildThinPromptBlocks accepts 15 MiB inline PDF, audio, and video under ACP media caps", () => {
  const payload = "A".repeat(20_971_520);
  const pdf = buildThinPromptBlocks([mediaPrompt("big.pdf", "application/pdf", `data:application/pdf;base64,${payload}`)]);
  expect(pdf).toHaveLength(1);
  expect(pdf[0]?.type).toBe("resource");
  expect((pdf[0] as { resource: { blob?: string } }).resource.blob?.length).toBe(20_971_520);

  const audio = buildThinPromptBlocks([mediaPrompt("big.mp3", "audio/mpeg", `data:audio/mpeg;base64,${payload}`)], { audio: true });
  expect(audio).toHaveLength(1);
  expect(audio[0]?.type).toBe("audio");
  expect((audio[0] as { data?: string }).data?.length).toBe(20_971_520);

  const video = buildThinPromptBlocks([mediaPrompt("big.mp4", "video/mp4", `data:video/mp4;base64,${payload}`)]);
  expect(video).toHaveLength(1);
  expect(video[0]?.type).toBe("resource");
  expect((video[0] as { resource: { blob?: string } }).resource.blob?.length).toBe(20_971_520);
});

test("buildThinPromptBlocks rejects single inline image and PDF over the per-item ACP cap with a notice", () => {
  const payload = "A".repeat(28_000_004);
  for (const [filename, mediaType] of [["big.png", "image/png"], ["big.pdf", "application/pdf"]]) {
    const prompt = mediaPrompt(filename, mediaType, `data:${mediaType};base64,${payload}`);
    expect(buildThinPromptBlocks([prompt])).toEqual([
      { type: "text", text: `[Attached file: ${filename} (${mediaType})]` },
    ]);
  }
});

test("buildThinPromptBlocks caps cumulative inline media at the total ACP budget with a notice", () => {
  const payload = "A".repeat(20_971_520);
  const imageParts = ["one.png", "two.png", "three.png"].map(
    (filename) => mediaPrompt(filename, "image/png", `data:image/png;base64,${payload}`).content[0],
  );
  const blocks = buildThinPromptBlocks([{ role: "user", content: imageParts }]);
  expect(blocks).toHaveLength(3);
  expect(blocks[0]?.type).toBe("image");
  expect(blocks[1]?.type).toBe("image");
  expect(blocks[2]).toEqual({ type: "text", text: "[Attached file: three.png (image/png)]" });
});

test("buildThinPromptBlocks places attached <skill_content> blocks after non-skill user text while preserving non-skill ordering", () => {
  const skill1 = '<skill_content name="alpha">\n# Alpha\nInstructions\n</skill_content>';
  const skill2 = '  <skill_content name="beta">\n# Beta\nMore\n</skill_content>  ';
  const userText = { type: "text", text: "Fix the session title bug" };
  const filePart = { type: "file", mediaType: "text/plain", filename: "note.txt", data: "hello" };
  const inlineMention = { type: "text", text: 'Explain how <skill_content name="alpha">body</skill_content> tags work' };

  expect(buildThinPromptBlocks([{ role: "user", content: [{ type: "text", text: skill1 }, userText] }])).toEqual([
    { type: "text", text: "Fix the session title bug" },
    { type: "text", text: skill1 },
  ]);

  expect(buildThinPromptBlocks([{ role: "user", content: [{ type: "text", text: skill1 }, { type: "text", text: skill2 }, userText, filePart] }])).toEqual([
    { type: "text", text: "Fix the session title bug" },
    { type: "text", text: skill1 },
    { type: "text", text: skill2 },
    { type: "resource", resource: { uri: "file:///note.txt", mimeType: "text/plain", text: "hello" } },
  ]);

  expect(buildThinPromptBlocks([{ role: "user", content: [{ type: "text", text: skill1 }] }])).toEqual([
    { type: "text", text: skill1 },
  ]);

  expect(buildThinPromptBlocks([{ role: "user", content: [filePart, userText] }])).toEqual([
    { type: "resource", resource: { uri: "file:///note.txt", mimeType: "text/plain", text: "hello" } },
    { type: "text", text: "Fix the session title bug" },
  ]);

  expect(buildThinPromptBlocks([{ role: "user", content: [inlineMention, { type: "text", text: skill1 }] }])).toEqual([
    { type: "text", text: inlineMention.text },
    { type: "text", text: skill1 },
  ]);
});

test("native localStatus assistant messages are excluded from non-ACP history and delta slicing", () => {
  const localNative = {
    role: "assistant",
    native: { "agy-client": { localStatus: true } },
    content: [{ type: "text", text: "Antigravity status" }],
  };
  const nonLocalNative = {
    role: "assistant",
    providerMetadata: { "other-provider": { keep: true } },
    content: [{ type: "text", text: "Answer" }],
  };
  const user = { role: "user", content: [{ type: "text", text: "Hi" }] };

  expect(hasNonAcpAssistantHistory([user, localNative])).toBe(false);
  expect(hasNonAcpAssistantHistory([user, nonLocalNative])).toBe(true);
  expect(sliceDeltaMessages([user, localNative], 1)).toEqual([]);
  expect(sliceDeltaMessages([user, localNative, nonLocalNative], 1)).toEqual([nonLocalNative]);
});

const deltaMessageSpecGen = gen.record({
  role: gen.constantFrom("user", "assistant", "system"),
  variant: gen.constantFrom("text", "empty", "localMeta", "localCompaction", "nonString"),
  text: gen.constantFrom("a", "b", "note"),
});

propTest(
  "sliceDeltaMessages respects count bounds, eligible assistant filtering, and user-boundary retreat",
  property(
    gen.record({
      specs: gen.array(deltaMessageSpecGen, { minLength: 0, maxLength: 9 }),
      count: gen.int({ min: -1, max: 6 }),
    }),
    ({ specs, count }) => {
      const prior = specs.map((spec) => {
        if (spec.variant === "empty") return { role: spec.role, content: [] };
        if (spec.variant === "nonString") return { role: spec.role, content: "string-content" };
        if (spec.variant === "localMeta") {
          return {
            role: spec.role,
            providerMetadata: { "agy-client": { localStatus: true } },
            content: [{ type: "text", text: spec.text }],
          };
        }
        if (spec.variant === "localCompaction") {
          return {
            role: spec.role,
            content: [{ type: "compaction", provider: "agy-client", text: spec.text }],
          };
        }
        return { role: spec.role, content: [{ type: "text", text: spec.text }] };
      });
      const eligible = prior.flatMap((msg, index) =>
        msg.role === "assistant" &&
        Array.isArray(msg.content) &&
        msg.content.length > 0 &&
        !(msg as any).providerMetadata?.["agy-client"]?.localStatus &&
        !(Array.isArray(msg.content) && msg.content.some((p: any) => p?.provider === "agy-client"))
          ? [index]
          : [],
      );
      let expected: any[] = [];
      if (count > 0 && eligible.length > 0) {
        let start = eligible[Math.max(0, eligible.length - count)];
        while (start > 0 && prior[start - 1]?.role === "user") start--;
        expected = prior.slice(start);
      }
      expect(sliceDeltaMessages(prior, count)).toEqual(expected);
    },
  ),
);

const acpSanitizePartSpecGen = gen.oneOf(
  gen.constant({ type: "text", text: "alpha" }),
  gen.constant({ type: "text", text: "beta" }),
  gen.constant({ type: "compaction", provider: "agy-client", text: "summary" }),
  gen.constant({ type: "compaction", provider: "other", text: "" }),
  gen.constant({ type: "effort", text: "high" }),
  gen.constant({ type: "media", media: { source: { type: "ref", provider: "gemini", id: "id-1" } } }),
  gen.constant({ type: "media", media: { source: { type: "base64", data: "abc" } } }),
  gen.constant({ type: "tool-call", toolCallId: "tc1", toolName: "read", input: { path: "a" } }),
);

propTest(
  "sanitizeForAcpModel is idempotent and leaves no compaction, effort, or media-ref parts",
  property(
    gen.record({
      messages: gen.array(
        gen.record({
          role: gen.constantFrom("user", "assistant", "tool", "system"),
          localMeta: gen.bool(),
          parts: gen.array(acpSanitizePartSpecGen, { minLength: 0, maxLength: 4 }),
        }),
        { minLength: 0, maxLength: 4 },
      ),
    }),
    ({ messages: specs }) => {
      const messages: any[] = specs.map((spec) => ({
        role: spec.role,
        ...(spec.localMeta ? { providerMetadata: { "agy-client": { localStatus: true } } } : {}),
        content: spec.parts.map((part) => JSON.parse(JSON.stringify(part))),
      }));
      const originalAssistantNonEmpty = messages.map((m) => m.role === "assistant" && m.content.length > 0);
      sanitizeForAcpModel(messages);
      const afterFirst = JSON.parse(JSON.stringify(messages));
      sanitizeForAcpModel(messages);
      expect(messages).toEqual(afterFirst);
      for (const msg of messages) {
        if (!Array.isArray(msg.content)) continue;
        for (const part of msg.content) {
          expect(part?.type).not.toBe("compaction");
          expect(part?.type).not.toBe("effort");
          expect(part?.type === "media" && part.media?.source?.type === "ref").toBe(false);
        }
      }
      messages.forEach((msg, index) => {
        if (originalAssistantNonEmpty[index]) expect(msg.content.length).toBeGreaterThan(0);
      });
    },
  ),
);

propTest(
  "sanitizeForNonAcpModel is idempotent, rewrites and scrubs ACP tool parts, and leaves external messages intact",
  property(
    gen.record({
      acpToolName: gen.constantFrom("read", "acp_custom", "mcp_custom"),
      resultKind: gen.constantFrom("text", "error", "aborted"),
      includeExtraText: gen.bool(),
      secret: permissionSecretGen,
    }),
    ({ acpToolName, resultKind, includeExtraText, secret }) => {
      const callId = "tc_1";
      const payload =
        resultKind === "text"
          ? { type: "text", value: `out ${secret.raw}` }
          : resultKind === "error"
            ? { type: "error", value: `fail ${secret.raw}` }
            : { type: "error", value: { error: { type: "aborted" }, detail: `abort ${secret.raw}` } };
      const userMsg = { role: "user", content: [{ type: "text", text: "user note" }] };
      const acpMsg = {
        role: "assistant",
        providerMetadata: { "agy-client": { acp: true } },
        content: [
          ...(includeExtraText ? [{ type: "text", text: "before" }] : []),
          { type: "tool-call", toolCallId: callId, toolName: acpToolName, providerExecuted: true, input: { note: `note ${secret.raw}` } },
          { type: "tool-result", toolCallId: callId, toolName: acpToolName, output: payload },
        ],
      };
      const externalMsg = {
        role: "assistant",
        content: [
          { type: "text", text: "external text" },
          { type: "tool-call", toolCallId: "ext-1", toolName: "read", input: { path: "README.md" } },
        ],
      };
      const originalExternal = JSON.parse(JSON.stringify(externalMsg));
      const messages: any[] = [userMsg, acpMsg, externalMsg];
      sanitizeForNonAcpModel(messages);
      const afterFirst = JSON.parse(JSON.stringify(messages));
      sanitizeForNonAcpModel(messages);
      expect(messages).toEqual(afterFirst);
      expect(messages[0]).toEqual(userMsg);
      expect(messages[2]).toEqual(originalExternal);

      const rewritten = messages[1];
      expect(rewritten.content.every((part: any) => part.type === "text")).toBe(true);
      const joined = rewritten.content.map((part: any) => part.text).join("\n");
      const expectedStatus = resultKind === "text" ? "result" : resultKind === "error" ? "error" : "aborted";
      expect(joined).toContain(`[Antigravity tool call \`${acpToolName}\`: `);
      expect(joined).toContain(`[Antigravity tool \`${acpToolName}\` ${expectedStatus}: `);
      expect(joined).not.toContain(secret.token);
      expect(joined).not.toContain(secret.raw);
      expect(joined).toContain("[REDACTED]");
    },
  ),
);

describe("sanitizeForNonAcpModel v2 tool-call shapes", () => {
  test("rewrites canonical v2 id/name tool-call and embedded tool-result parts without providerMetadata", () => {
    const messages: any[] = [{
      role: "assistant",
      content: [
        { type: "tool-call", id: "call-v2-1", name: "read_file", input: { path: "README.md" } },
        { type: "tool-result", id: "call-v2-1", name: "read_file", output: { type: "text", value: "hello world" } },
      ],
    }];

    sanitizeForNonAcpModel(messages);

    const content = messages[0].content as any[];
    expect(content).toHaveLength(1);
    expect(content[0].type).toBe("text");
    expect(content[0].text).toContain("[Antigravity tool call `read_file`: {\"path\":\"README.md\"}]");
    expect(content[0].text).toContain("[Antigravity tool `read_file` result: hello world]");
    expect(content[0].text).not.toContain("tool-call");
  });

  test("leaves non-embedded v2 tool-call parts untouched when providerMetadata is absent", () => {
    const toolCall = { type: "tool-call", id: "call-ext-1", name: "read", input: { path: "package.json" } };
    const toolResult = { type: "tool-result", id: "call-ext-1", name: "read", output: { type: "text", value: "{}" } };
    const messages: any[] = [
      { role: "assistant", content: [toolCall] },
      { role: "tool", content: [toolResult] },
    ];

    sanitizeForNonAcpModel(messages);

    expect(messages[0].content).toEqual([toolCall]);
    expect(messages[1].content).toEqual([toolResult]);
  });

  test("returns identical rewritten text across repeated calls over the same historical tool parts", () => {
    const tokenSecret = `ghp_${"D".repeat(24)}`;
    const toolCallPart = { type: "tool-call", toolCallId: "call-memo-1", toolName: "acp_read", providerExecuted: true, input: { path: "src/example.ts", auth: `token=${tokenSecret}` } };
    const toolResultPart = { type: "tool-result", toolCallId: "call-memo-1", toolName: "acp_read", output: { type: "text", value: `const key = "${tokenSecret}";\nok` } };
    const historyMsg = { role: "assistant", content: [toolCallPart, toolResultPart] };
    const firstPass = [historyMsg];
    const secondPass = [historyMsg];
    const thirdPass = [{ role: "assistant", content: [toolCallPart, toolResultPart] }];

    sanitizeForNonAcpModel(firstPass);
    sanitizeForNonAcpModel(secondPass);
    sanitizeForNonAcpModel(thirdPass);

    expect(secondPass).toEqual(firstPass);
    expect(thirdPass).toEqual(firstPass);
    const text = firstPass[0].content[0].text as string;
    expect(text).toContain("[Antigravity tool call `acp_read`: ");
    expect(text).toContain("[Antigravity tool `acp_read` result: ");
    expect(text).not.toContain(tokenSecret);
    expect(text).toContain("[REDACTED]");
  });
});

const acpToolPartSpecGen = gen.record({
  kind: gen.constantFrom("tool-result", "tool-call", "text"),
  field: gen.constantFrom("result", "output", "content"),
  payloadKind: gen.constantFrom("error", "error-text", "error-json", "json", "text", "content"),
  aborted: gen.bool(),
  existingFlag: gen.bool(),
  errText: gen.constantFrom("boom", "failed"),
});

propTest(
  "flagAcpToolErrors marks only error tool-results with toolError/toolAborted, preserves flags, and is idempotent",
  property(gen.array(acpToolPartSpecGen, { minLength: 0, maxLength: 5 }), (specs) => {
    const errorKinds = new Set(["error", "error-text", "error-json"]);
    const expected: Array<{ isError: boolean; aborted: boolean }> = [];
    const parts = specs.map((spec) => {
      const isError = errorKinds.has(spec.payloadKind);
      const aborted = isError && spec.aborted;
      expected.push({ isError, aborted });
      const payload = !isError
        ? spec.payloadKind === "json"
          ? { type: "json", value: { ok: true } }
          : spec.payloadKind === "text"
            ? { type: "text", value: "ok" }
            : { type: "content", value: [{ type: "text", text: "ok" }] }
        : aborted
          ? { type: spec.payloadKind, value: { error: { type: "aborted" }, detail: spec.errText } }
          : spec.payloadKind === "error-text"
            ? { type: "error-text", value: spec.errText }
            : { type: spec.payloadKind, value: { error: { type: "failed" } } };
      if (spec.kind === "tool-result") {
        return {
          type: "tool-result",
          toolCallId: "tc-1",
          toolName: "read",
          [spec.field]: payload,
          ...(spec.existingFlag
            ? { providerMetadata: { "other-provider": { keep: true }, "agy-client": { localStatus: true } } }
            : {}),
        };
      }
      if (spec.kind === "tool-call") {
        return { type: "tool-call", toolCallId: "tc-1", toolName: "read", input: { path: "a" } };
      }
      return { type: "text", text: "plain" };
    });
    const originalParts = JSON.parse(JSON.stringify(parts));
    const messages: any[] = [{ role: "assistant", content: parts }];
    flagAcpToolErrors(messages);
    const afterFirst = JSON.parse(JSON.stringify(messages));
    flagAcpToolErrors(messages);
    expect(messages).toEqual(afterFirst);
    parts.forEach((_originalPart, index) => {
      const after = messages[0].content[index];
      if (specs[index].kind === "tool-result" && expected[index].isError) {
        expect(after.providerMetadata?.["agy-client"]?.toolError).toBe(true);
        expect(after.providerMetadata?.["agy-client"]?.toolAborted).toBe(expected[index].aborted);
        if (specs[index].existingFlag) {
          expect(after.providerMetadata?.["other-provider"]?.keep).toBe(true);
          expect(after.providerMetadata?.["agy-client"]?.localStatus).toBe(true);
        }
      } else {
        expect(after).toEqual(originalParts[index]);
      }
    });
  }),
);

const summarizedHistoryCase = gen
  .tuple(
    gen.int({ min: 3, max: 7 }),
    gen.int({ min: 1, max: 3 }),
    gen.bool(),
    gen.constantFrom(
      "valid",
      "continueTail",
      "externalTail",
      "mutatePrefix",
      "mutateWindow",
      "badDigest",
      "zeroPrefixMessages",
      "oversizedPrefixMessages",
      "emptySaved",
    ),
    gen.constantFrom("alpha", "beta", "gamma"),
  )
  .map(([turns, maxEntries, withSystem, scenario, marker]) => ({ turns, maxEntries, withSystem, scenario, marker }));

propTest(
  "decideHistorySync summarized-prefix branch verifies digest stability, catches edits, and handles external tails",
  property(summarizedHistoryCase, ({ turns, maxEntries, withSystem, scenario, marker }) => {
    const prompt = buildHistoryPrompt(turns, {
      system: withSystem ? "system base" : undefined,
      userText: (i) => `${marker} user ${i}`,
      assistantText: (i) => `${marker} reply ${i}`,
    });
    const window = buildHistoryCheckpointWindow(prompt, { savedPrefix: [], maxEntries });
    expect(window.prefixCount).toBe(2 * turns - maxEntries);
    expect(window.prefixCount).toBeGreaterThan(0);
    expect(window.checkpoints.length).toBe(maxEntries);
    expect(window.prefixDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(window.prefixMessages).toBe(window.prefixCount);
    const options = {
      interrupted: false,
      prefixCount: window.prefixCount,
      prefixDigest: window.prefixDigest,
      prefixMessages: window.prefixMessages,
    };

    if (scenario === "valid") {
      expect(decideHistorySync(prompt, window.checkpoints, options)).toEqual({ kind: "continue" });
      return;
    }
    if (scenario === "continueTail") {
      const extended = [
        ...prompt,
        { role: "assistant", providerMetadata: { "agy-client": { acp: true } }, content: [{ type: "text", text: "extra acp" }] },
      ];
      expect(decideHistorySync(extended, window.checkpoints, options)).toEqual({ kind: "continue" });
      return;
    }
    if (scenario === "externalTail") {
      const extended = [
        ...prompt,
        { role: "user", content: [{ type: "text", text: "external user" }] },
        { role: "assistant", content: [{ type: "text", text: "external reply" }] },
      ];
      expect(decideHistorySync(extended, window.checkpoints, options)).toEqual({ kind: "catch-up", deltaStart: prompt.length });
      return;
    }
    if (scenario === "mutatePrefix") {
      const userIndex = withSystem ? 1 : 0;
      const mutated = prompt.map((msg, index) =>
        index === userIndex ? { ...msg, content: [{ type: "text", text: "tampered" }] } : msg,
      );
      expect(decideHistorySync(mutated, window.checkpoints, options)).toEqual({ kind: "changed" });
      return;
    }
    if (scenario === "mutateWindow") {
      const mutated = prompt.map((msg, index) =>
        index === prompt.length - 1 ? { ...msg, content: [{ type: "text", text: "changed reply" }] } : msg,
      );
      expect(decideHistorySync(mutated, window.checkpoints, options)).toEqual({ kind: "changed" });
      return;
    }
    if (scenario === "badDigest") {
      const badDigest = options.prefixDigest.slice(0, -1) + (options.prefixDigest.endsWith("0") ? "1" : "0");
      expect(decideHistorySync(prompt, window.checkpoints, { ...options, prefixDigest: badDigest })).toEqual({ kind: "changed" });
      return;
    }
    if (scenario === "zeroPrefixMessages") {
      expect(decideHistorySync(prompt, window.checkpoints, { ...options, prefixMessages: 0 })).toEqual({ kind: "changed" });
      return;
    }
    if (scenario === "oversizedPrefixMessages") {
      expect(decideHistorySync(prompt, window.checkpoints, { ...options, prefixMessages: 2 * turns + 1 })).toEqual({
        kind: "changed",
      });
      return;
    }
    expect(decideHistorySync(prompt, [], options)).toEqual({ kind: "untracked" });
  }),
);

const capBlockSpecGen = gen.record({
  userCount: gen.int({ min: 1, max: 3 }),
  userLabel: gen.constantFrom("u-a", "u-b", "u-c"),
  assistantTool: gen.constantFrom("none", "closed", "dangling"),
});

propTest(
  "capHistoryWindowAtToolBoundary honors savedPrefix grouping and truncates at the last closed tool boundary",
  property(
    gen.record({
      blocks: gen.array(capBlockSpecGen, { minLength: 1, maxLength: 3 }),
      useSavedPrefix: gen.bool(),
      maxEntries: gen.int({ min: 1, max: 4 }),
    }),
    ({ blocks, useSavedPrefix, maxEntries }) => {
      const prompt: any[] = [];
      let danglingAssistantIndex = -1;
      blocks.forEach((block, blockIndex) => {
        for (let i = 0; i < block.userCount; i++) {
          prompt.push({ role: "user", content: [{ type: "text", text: `${block.userLabel}-${blockIndex}-${i}` }] });
        }
        let content: any[];
        if (block.assistantTool === "none") {
          content = [{ type: "text", text: `reply-${blockIndex}` }];
        } else if (block.assistantTool === "closed") {
          const id = `tc-${blockIndex}`;
          content = [
            { type: "tool-call", toolCallId: id, toolName: "read", input: { path: "a" } },
            { type: "tool-result", toolCallId: id, toolName: "read", output: { type: "text", value: "ok" } },
          ];
        } else {
          content = [{ type: "tool-call", toolCallId: `tc-${blockIndex}`, toolName: "read", input: { path: "a" } }];
          if (danglingAssistantIndex === -1) danglingAssistantIndex = prompt.length;
        }
        prompt.push({ role: "assistant", providerMetadata: { "agy-client": { acp: true } }, content });
      });
      const savedPrefix = useSavedPrefix
        ? fingerprintPromptGroups([prompt[0]]).map(({ hash, role }) => ({ hash, role }))
        : [];
      const window = buildHistoryCheckpointWindow(prompt, { savedPrefix, maxEntries });
      const result = capHistoryWindowAtToolBoundary(prompt, window, { savedPrefix });
      if (danglingAssistantIndex === -1) {
        expect(result).toEqual(window);
      } else {
        const expectedPrefix = prompt.slice(0, danglingAssistantIndex);
        const expected = buildHistoryCheckpointWindow(expectedPrefix, { savedPrefix });
        expect(result).toEqual(expected);
        const allGroups = fingerprintPromptGroups(prompt, savedPrefix);
        expect(result.checkpoints.length).toBeLessThan(allGroups.length);
      }
      expect(result.checkpoints.length).toBeLessThanOrEqual(fingerprintPromptGroups(prompt, savedPrefix).length);
    },
  ),
);

const retryAfterBoundaryGen = gen.oneOf(
  gen.constant(undefined as number | undefined),
  gen.constantFrom(
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    0,
    -0,
    -1,
    -0.5,
    Number.MIN_VALUE,
    1e-9,
    0.0001,
    0.5,
    0.999999,
    1,
    1.000001,
    1.5,
    2,
    59,
    59.0001,
    60,
    60.5,
    120.2,
    3_599.9,
    3_600,
    86_400,
    1e21,
    Number.MAX_VALUE,
  ),
  gen.int({ min: 1, max: 100_000 }).map((n) => n / 100),
);

propTest(
  "createAcpApiCallError emits retry-after only for finite positive seconds using ceil boundaries and scrubs messages",
  property(
    gen.record({
      message: gen.constantFrom("", "   ", "  Rate limited  ", "denied token=ghp_1234567890abcdef123456", "Bearer abcdef1234567890"),
      statusCode: gen.constantFrom(400, 401, 403, 429, 500, 503),
      errorCode: gen.constantFrom(undefined, "", "rate_limit_exceeded", "permission_denied"),
      retryAfterSeconds: retryAfterBoundaryGen,
    }),
    ({ message, statusCode, errorCode, retryAfterSeconds }) => {
      const err = createAcpApiCallError({
        message,
        statusCode,
        retryAfterSeconds,
        ...(errorCode !== undefined ? { errorCode } : {}),
      });
      expect(err.isRetryable).toBe(false);
      expect(err.statusCode).toBe(statusCode);
      expect(err.message.length).toBeGreaterThan(0);
      expect(err.message).toBe(err.message.trim());
      expect(err.message).not.toContain("ghp_1234567890abcdef123456");
      expect(err.message).not.toContain("abcdef1234567890");
      if (message.trim() === "") expect(err.message).toBe("Antigravity API error");
      else if (message === "  Rate limited  ") expect(err.message).toBe("Rate limited");

      const retryHeader = err.responseHeaders?.["retry-after"];
      const valid = typeof retryAfterSeconds === "number" && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0;
      expect(retryHeader).toBe(valid ? String(Math.ceil(retryAfterSeconds as number)) : undefined);

      const body = JSON.parse(err.responseBody ?? "{}");
      expect(body.error?.message).toBe(err.message);
      if (errorCode) expect(body.error?.code).toBe(errorCode);
      else expect(body.error?.code).toBeUndefined();
    },
  ),
);

describe("subagent background-result capping and state=running banner", () => {
  test("capSubagentBackgroundResults preserves trailing mainBody conclusions and still-running list within budget", () => {
    const head = "HEAD_MARKER\n";
    const middle = "Report line 🚀 café\n".repeat(3_500);
    const conclusion = "\nCONCLUSION_FINAL: Verified all 4 checks passed.\n";
    const tail = "\n\nBackground work still running:\n- shell (sh_123): gh api repos/anomalyco/opencode/git/trees/dev\n- codemode (cm-1)\n";
    const block = `<background-result kind="subagent" sessionID="ses_child_run" state="running">${head}${middle}${conclusion}${tail}</background-result>`;
    const out = capSubagentBackgroundResults(block, 6_000);
    const inner = /<background-result\b[^>]*>([\s\S]*?)<\/background-result>/.exec(out)?.[1] ?? "";
    expect(Buffer.byteLength(inner, "utf8")).toBeLessThanOrEqual(6_000);
    expect(out).not.toContain("\uFFFD");
    expect(out).toContain("HEAD_MARKER");
    expect(out).toContain("CONCLUSION_FINAL: Verified all 4 checks passed.");
    expect(out).toContain("Background work still running:");
    expect(out).toContain("shell (sh_123): gh api repos/anomalyco/opencode/git/trees/dev");
    expect(out).toContain("full output remains in OpenCode child session ses_child_run");
    expect(out.indexOf("full output remains in OpenCode child session ses_child_run")).toBeLessThan(
      out.indexOf("CONCLUSION_FINAL: Verified all 4 checks passed."),
    );
  });

  test("annotateRunningSubagentResults prepends top-of-block status banner only for running subagent notices and is idempotent", () => {
    const running =
      '<background-result kind="subagent" sessionID="ses_abc" state="running" description="Audit">\n' +
      "Interim findings.\n\nBackground work still running:\n" +
      "- shell (sh_1): job one\n" +
      "- shell (sh_2): job two\n" +
      "- shell (sh_3): job three\n" +
      "- shell (sh_4): job four\n" +
      "</background-result>";
    const annotated = annotateRunningSubagentResults(running);
    expect(annotated.indexOf("[STATUS: STILL RUNNING: Subagent ses_abc has not finished; background work is still active.")).toBeLessThan(annotated.indexOf("Interim findings."));
    expect(annotated).toContain("- shell (sh_1): job one");
    expect(annotated).toContain("- shell (sh_3): job three");
    expect(annotated).toContain("- ... (+1 more)");
    expect(annotated).toContain('Wait for a later <background-result kind="subagent" sessionID="ses_abc" state="completed">');
    expect(annotateRunningSubagentResults(annotated)).toBe(annotated);

    for (const unchanged of [
      '<background-result kind="subagent" sessionID="ses_abc" state="completed">Final answer.</background-result>',
      '<background-result kind="subagent" sessionID="ses_abc" state="cancelled">Subagent cancelled</background-result>',
      '<background-result kind="subagent" sessionID="ses_abc" state="error">Failed</background-result>',
      '<background-result kind="shell" id="sh_1" state="running">out</background-result>',
    ]) {
      expect(annotateRunningSubagentResults(unchanged)).toBe(unchanged);
    }
  });

  test("buildThinPromptBlocks caps oversized state=running notice first while keeping the running banner and list", () => {
    const mainBody = "Long interim line\n".repeat(4_000);
    const tail = "\n\nBackground work still running:\n- shell (sh_slow): long-running script\n";
    const text = `<background-result kind="subagent" sessionID="ses_long" state="running">${mainBody}${tail}</background-result>`;
    const blocks = buildThinPromptBlocks([{ role: "user", content: [{ type: "text", text }] }]);
    expect(blocks).toHaveLength(1);
    const out = (blocks[0] as { type: "text"; text: string }).text;
    expect(out).toContain("[STATUS: STILL RUNNING: Subagent ses_long has not finished; background work is still active.");
    expect(out).toContain("- shell (sh_slow): long-running script");
    expect(out).toContain("Background work still running:");
    expect(out).toContain("full output remains in OpenCode child session ses_long");
    expect(out.length).toBeLessThan(35_000);
  });
});

const writeAgyFile = (dir: string, name = "agy.exe") => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, name.endsWith(".cmd") ? "@echo off\r\n" : "");
  return file;
};
const windowsLookupEnv = (root: string, pathValue: string, pathext: string | false = ".EXE", extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  PATH: pathValue,
  ...(pathext === false ? {} : { PATHEXT: pathext }),
  LOCALAPPDATA: path.join(root, "empty-local"),
  USERPROFILE: path.join(root, "empty-home"),
  HOME: path.join(root, "empty-home"),
  ...extra,
});
const withAgyBinaryTempDir = async (prefix: string, run: (root: string) => unknown) => {
  clearAgyBinaryCache();
  await withTempDir(prefix, async (root) => {
    try { await run(root); } finally { clearAgyBinaryCache(); }
  });
};

const withWindowsAgyEnv = async (
  prefix: string,
  run: (ctx: {
    dir: (name: string) => string;
    env: (pathValue: string, extra?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
    clock: { advance: (ms: number) => void };
  }) => unknown,
) => {
  clearAgyBinaryCache();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  const emptyHome = path.join(root, "empty-home");
  fs.mkdirSync(emptyHome, { recursive: true });
  fs.mkdirSync(path.join(root, "empty-local"), { recursive: true });
  const dir = (name: string) => {
    const value = path.join(root, name);
    fs.mkdirSync(value, { recursive: true });
    return value;
  };
  const env = (pathValue: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv =>
    windowsLookupEnv(root, pathValue, ".EXE", extra);
  try {
    await run({ dir, env, clock: { advance: (ms: number) => { now += ms; } } });
  } finally {
    Date.now = realNow;
    clearAgyBinaryCache();
    fs.rmSync(root, { recursive: true, force: true });
  }
};

describe("resolveAgyBinary memoization and Windows early exit", () => {
  test("returns first Windows agy.exe immediately, memoizes positive hits within the TTL, and rescans after invalidation", async () => {
    await withWindowsAgyEnv("agy-bin-cache-", ({ dir, env }) => {
      const dir1 = dir("dir1");
      const dir2 = dir("dir2");
      const exe1 = writeAgyFile(dir1);
      const exe2 = writeAgyFile(dir2);
      const winEnv = env(`${dir1}${path.delimiter}${dir2}`, { PATHEXT: ".EXE;.CMD" });
      expect(resolveAgyBinary(winEnv, "win32")).toBe(exe1);
      expect(resolveAgyBinaryDiagnostic(winEnv, "win32")).toEqual({ path: exe1, error: null });
      fs.unlinkSync(exe1);
      clearAgyBinaryCache();
      expect(resolveAgyBinary(winEnv, "win32")).toBe(exe2);
    });
  });

  test("caches negative lookup results for 5s and clears immediately via clearAgyBinaryCache", async () => {
    await withWindowsAgyEnv("agy-bin-neg-", ({ dir, env, clock }) => {
      const binDir = dir("bin");
      const winEnv = env(binDir);
      expect(resolveAgyBinaryDiagnostic(winEnv, "win32")).toEqual({ path: null, error: null });
      const exe = writeAgyFile(binDir);
      clock.advance(4_999);
      expect(resolveAgyBinaryDiagnostic(winEnv, "win32")).toEqual({ path: null, error: null });
      clearAgyBinaryCache();
      expect(resolveAgyBinaryDiagnostic(winEnv, "win32")).toEqual({ path: exe, error: null });
      fs.unlinkSync(exe);
      clearAgyBinaryCache();
      expect(resolveAgyBinaryDiagnostic(winEnv, "win32")).toEqual({ path: null, error: null });
      fs.writeFileSync(exe, "");
      clock.advance(4_999);
      expect(resolveAgyBinaryDiagnostic(winEnv, "win32")).toEqual({ path: null, error: null });
      clock.advance(1);
      expect(resolveAgyBinaryDiagnostic(winEnv, "win32")).toEqual({ path: exe, error: null });
    });
  });

  test("short-circuits Windows native tiers before shims, extensionless fallback, and shim diagnostic", async () => {
    await withWindowsAgyEnv("agy-bin-tiers-", async ({ dir, env }) => {
      const dir1 = dir("shim-first");
      const dir2 = dir("other-native");
      writeAgyFile(dir1, "agy.cmd");
      const barePath = writeAgyFile(dir1, "agy");
      const comPath = writeAgyFile(dir2, "agy.com");
      const winEnv = env(`${dir1}${path.delimiter}${dir2}`, { PATHEXT: ".CMD;.EXE;.COM" });
      expect(resolveAgyBinaryDiagnostic(winEnv, "win32")).toEqual({ path: comPath, error: null });
      await expect(resolveAgyBinaryDiagnosticAsync(winEnv, "win32")).resolves.toEqual({ path: comPath, error: null });
      fs.unlinkSync(comPath);
      clearAgyBinaryCache();
      expect(resolveAgyBinaryDiagnostic(winEnv, "win32")).toEqual({ path: barePath, error: null });
      await expect(resolveAgyBinaryDiagnosticAsync(winEnv, "win32")).resolves.toEqual({ path: barePath, error: null });
      fs.unlinkSync(barePath);
      clearAgyBinaryCache();
      const shimOnly = resolveAgyBinaryDiagnostic(winEnv, "win32");
      expect(shimOnly.path).toBeNull();
      expect(shimOnly.error).toContain("Found an agy shim");
      await expect(resolveAgyBinaryDiagnosticAsync(winEnv, "win32")).resolves.toEqual(shimOnly);
    });
  });
});

describe("legacy oauth-business normalization in binary auth helpers", () => {
  test("normalizes option and ANTIGRAVITY_ACP_AUTH_METHOD values to oauth-personal and strips conflicting env keys", () => {
    expect(isKnownAcpAuthMethod("oauth-business")).toBe(false);
    expect(isKnownAcpAuthMethod("oauth-personal")).toBe(true);
    expect(normalizeAcpAuthMethod("  oauth-business ")).toBe("oauth-personal");
    expect(normalizeAcpAuthMethod("oauth-personal")).toBe("oauth-personal");
    expect(resolveExplicitAcpAuthMethod({}, "oauth-business", "linux")).toBe("oauth-personal");
    expect(resolveExplicitAcpAuthMethod({ ANTIGRAVITY_ACP_AUTH_METHOD: " oauth-business " }, undefined, "linux")).toBe("oauth-personal");
    expect(resolveExplicitAcpAuthMethod({ antigravity_acp_auth_method: "oauth-business" }, undefined, "win32")).toBe("oauth-personal");
    expect(resolveExplicitAcpAuthMethod({ antigravity_acp_auth_method: "oauth-business" }, undefined, "linux")).toBeUndefined();
    expect(resolveAuthMethodDetailed("oauth-business", {}, "linux")).toEqual({ method: "oauth-personal", source: "option" });
    expect(resolveAuthMethodDetailed("bogus-method", { ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-business" }, "linux")).toEqual({
      method: "oauth-personal",
      source: "environment",
      warning: 'Unknown sign-in method "bogus-method". Using saved Antigravity login.',
    });
    const scrubbed = buildAgySpawnEnv(
      { PATH: "/bin", GEMINI_API_KEY: "secret-key", GOOGLE_API_KEY: "google-key", GOOGLE_APPLICATION_CREDENTIALS: "/tmp/creds.json" },
      "linux",
      "oauth-business",
    );
    expect(scrubbed.PATH).toBe("/bin");
    expect(scrubbed.GEMINI_API_KEY).toBeUndefined();
    expect(scrubbed.GOOGLE_API_KEY).toBeUndefined();
    expect(scrubbed.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
  });
});

describe("resolveAgyBinaryDiagnosticAsync memoization, in-flight dedupe, and Windows .exe precedence", () => {
  test("resolves async, reuses the shared cache, dedupes in-flight calls, and clears caches and in-flight entries", async () => {
    await withWindowsAgyEnv("agy-bin-async-", async ({ dir, env }) => {
      const dir1 = dir("dir1");
      const dir2 = dir("dir2");
      const exe1 = writeAgyFile(dir1);
      const exe2 = writeAgyFile(dir2);
      const winEnv = env(`${dir1}${path.delimiter}${dir2}`, { PATHEXT: ".EXE;.CMD" });
      const first = resolveAgyBinaryDiagnosticAsync(winEnv, "win32");
      const second = resolveAgyBinaryDiagnosticAsync(winEnv, "win32");
      expect(second).toBe(first);
      await expect(first).resolves.toEqual({ path: exe1, error: null });
      await expect(resolveAgyBinaryAsync(winEnv, "win32")).resolves.toBe(exe1);
      fs.unlinkSync(exe1);
      await expect(resolveAgyBinaryDiagnosticAsync(winEnv, "win32")).resolves.toEqual({ path: exe1, error: null });
      expect(resolveAgyBinaryDiagnostic(winEnv, "win32")).toEqual({ path: exe1, error: null });
      clearAgyBinaryCache();
      await expect(resolveAgyBinaryAsync(winEnv, "win32")).resolves.toBe(exe2);
    });
  });

  test("clearAgyBinaryCache drops an in-flight async lookup so a new lookup starts fresh", async () => {
    await withWindowsAgyEnv("agy-bin-async-clear-", async ({ dir, env }) => {
      const winEnv = env(dir("bin"));
      const staleLookup = resolveAgyBinaryDiagnosticAsync(winEnv, "win32");
      clearAgyBinaryCache();
      const freshLookup = resolveAgyBinaryDiagnosticAsync(winEnv, "win32");
      expect(freshLookup).not.toBe(staleLookup);
      await expect(freshLookup).resolves.toEqual({ path: null, error: null });
      await staleLookup;
    });
  });

  test("prefers a later Windows agy.exe over an earlier shim, and caches negative async lookups", async () => {
    await withWindowsAgyEnv("agy-bin-async-exe-", async ({ dir, env, clock }) => {
      const shimDir = dir("shim");
      const binDir = dir("bin");
      writeAgyFile(shimDir, "agy.cmd");
      const exe = writeAgyFile(binDir);
      const winEnv = env(`${shimDir}${path.delimiter}${binDir}`, { PATHEXT: ".EXE;.CMD" });
      await expect(resolveAgyBinaryDiagnosticAsync(winEnv, "win32")).resolves.toEqual({ path: exe, error: null });
      expect(resolveAgyBinaryDiagnostic(winEnv, "win32")).toEqual({ path: exe, error: null });
      clearAgyBinaryCache();
      fs.unlinkSync(exe);
      const negativeEnv = env(binDir, { PATHEXT: ".EXE;.CMD" });
      await expect(resolveAgyBinaryDiagnosticAsync(negativeEnv, "win32")).resolves.toEqual({ path: null, error: null });
      fs.writeFileSync(exe, "");
      clock.advance(4_999);
      await expect(resolveAgyBinaryDiagnosticAsync(negativeEnv, "win32")).resolves.toEqual({ path: null, error: null });
      clock.advance(1);
      await expect(resolveAgyBinaryDiagnosticAsync(negativeEnv, "win32")).resolves.toEqual({ path: exe, error: null });
    });
  });

  test("expires positive cache at 30s TTL for sync and async lookups after unlink", async () => {
    await withWindowsAgyEnv("agy-bin-pos-ttl-", async ({ dir, env, clock }) => {
      const binDir = dir("bin");
      const exe = writeAgyFile(binDir);
      const winEnv = env(binDir);
      expect(resolveAgyBinaryDiagnostic(winEnv, "win32")).toEqual({ path: exe, error: null });
      fs.unlinkSync(exe);
      clock.advance(29_999);
      expect(resolveAgyBinaryDiagnostic(winEnv, "win32")).toEqual({ path: exe, error: null });
      clock.advance(1);
      expect(resolveAgyBinaryDiagnostic(winEnv, "win32")).toEqual({ path: null, error: null });
      clearAgyBinaryCache();
      fs.writeFileSync(exe, "");
      await expect(resolveAgyBinaryDiagnosticAsync(winEnv, "win32")).resolves.toEqual({ path: exe, error: null });
      fs.unlinkSync(exe);
      clock.advance(29_999);
      await expect(resolveAgyBinaryDiagnosticAsync(winEnv, "win32")).resolves.toEqual({ path: exe, error: null });
      clock.advance(1);
      await expect(resolveAgyBinaryDiagnosticAsync(winEnv, "win32")).resolves.toEqual({ path: null, error: null });
    });
  });

  test("refreshes checkedAt on expired-TTL fast-path re-stat without rescanning higher-priority PATH", async () => {
    await withWindowsAgyEnv("agy-bin-restat-", async ({ dir, env, clock }) => {
      const highDir = dir("high");
      const lowDir = dir("low");
      const highExe = path.join(highDir, "agy.exe");
      const lowExe = writeAgyFile(lowDir);
      const winEnv = env(`${highDir}${path.delimiter}${lowDir}`);
      expect(resolveAgyBinaryDiagnostic(winEnv, "win32")).toEqual({ path: lowExe, error: null });
      writeAgyFile(highDir);
      clock.advance(30_000);
      expect(resolveAgyBinaryDiagnostic(winEnv, "win32")).toEqual({ path: lowExe, error: null });
      fs.unlinkSync(lowExe);
      clock.advance(29_999);
      expect(resolveAgyBinaryDiagnostic(winEnv, "win32")).toEqual({ path: lowExe, error: null });
      clock.advance(1);
      expect(resolveAgyBinaryDiagnostic(winEnv, "win32")).toEqual({ path: highExe, error: null });
      clearAgyBinaryCache();
      fs.unlinkSync(highExe);
      fs.writeFileSync(lowExe, "");
      await expect(resolveAgyBinaryDiagnosticAsync(winEnv, "win32")).resolves.toEqual({ path: lowExe, error: null });
      writeAgyFile(highDir);
      clock.advance(30_000);
      await expect(resolveAgyBinaryDiagnosticAsync(winEnv, "win32")).resolves.toEqual({ path: lowExe, error: null });
      fs.unlinkSync(lowExe);
      clock.advance(29_999);
      await expect(resolveAgyBinaryDiagnosticAsync(winEnv, "win32")).resolves.toEqual({ path: lowExe, error: null });
      clock.advance(1);
      await expect(resolveAgyBinaryDiagnosticAsync(winEnv, "win32")).resolves.toEqual({ path: highExe, error: null });
    });
  });

  test("caches AGY_BIN overrides, reports AGY_BIN diagnostic on expired miss, and shares in-flight async lookups with sync", async () => {
    await withWindowsAgyEnv("agy-bin-override-", async ({ dir, env, clock }) => {
      const overrideDir = dir("override");
      const onPathDir = dir("onpath");
      const overrideExe = path.join(overrideDir, "agy.exe");
      const winEnv = env(onPathDir, { AGY_BIN: overrideExe });
      writeAgyFile(overrideDir);
      expect(resolveAgyBinaryDiagnostic(winEnv, "win32")).toEqual({ path: overrideExe, error: null });
      fs.unlinkSync(overrideExe);
      clock.advance(29_999);
      expect(resolveAgyBinaryDiagnostic(winEnv, "win32")).toEqual({ path: overrideExe, error: null });
      clock.advance(1);
      const syncMiss = resolveAgyBinaryDiagnostic(winEnv, "win32");
      expect(syncMiss.path).toBeNull();
      expect(syncMiss.error).toContain("AGY_BIN");
      clearAgyBinaryCache();
      fs.writeFileSync(overrideExe, "");
      expect(resolveAgyBinaryDiagnostic(winEnv, "win32")).toEqual({ path: overrideExe, error: null });
      clock.advance(30_000);
      await expect(resolveAgyBinaryDiagnosticAsync(winEnv, "win32")).resolves.toEqual({ path: overrideExe, error: null });
      fs.unlinkSync(overrideExe);
      clock.advance(30_000);
      const asyncMiss = await resolveAgyBinaryDiagnosticAsync(winEnv, "win32");
      expect(asyncMiss.path).toBeNull();
      expect(asyncMiss.error).toContain("AGY_BIN");
      clearAgyBinaryCache();
      fs.writeFileSync(overrideExe, "");
      const p1 = resolveAgyBinaryDiagnosticAsync(winEnv, "win32");
      const p2 = resolveAgyBinaryDiagnosticAsync(winEnv, "win32");
      expect(p2).toBe(p1);
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toEqual({ path: overrideExe, error: null });
      expect(r2).toEqual({ path: overrideExe, error: null });
      fs.unlinkSync(overrideExe);
      expect(resolveAgyBinaryDiagnostic(winEnv, "win32")).toEqual({ path: overrideExe, error: null });
    });
  });

  test("hands off sync negative cache entries to async lookup at the 5s expiry boundary", async () => {
    await withWindowsAgyEnv("agy-bin-neg-handoff-", async ({ dir, env, clock }) => {
      const binDir = dir("bin");
      const exe = path.join(binDir, "agy.exe");
      const winEnv = env(binDir);
      expect(resolveAgyBinaryDiagnostic(winEnv, "win32")).toEqual({ path: null, error: null });
      writeAgyFile(binDir);
      clock.advance(4_999);
      await expect(resolveAgyBinaryDiagnosticAsync(winEnv, "win32")).resolves.toEqual({ path: null, error: null });
      clock.advance(1);
      await expect(resolveAgyBinaryDiagnosticAsync(winEnv, "win32")).resolves.toEqual({ path: exe, error: null });
    });
  });
});

describe("fetchAgyQuotaStructured stale-while-revalidate", () => {
  const swrRequest = (authMethod: string, now: () => number, usageRunner: NonNullable<QuotaOptions["usageRunner"]>, extra: Partial<QuotaOptions> = {}): QuotaOptions => ({
    authMethod, cacheTtlMs: 60_000, staleWhileRevalidateMs: 120_000, nowMs: now, usageRunner, ...extra,
  });

  test("returns stale snapshot immediately within window and triggers single-flight background refresh", async () => {
    clearAgyQuotaCache();
    let now = 1_000_000;
    let calls = 0;
    let resolveBg!: (value: string) => void;
    const bgPromise = new Promise<string>((resolve) => {
      resolveBg = resolve;
    });

    const usageRunner = async () => {
      calls += 1;
      if (calls === 1) {
        return "Gemini\t5h\t80%\n";
      }
      return bgPromise;
    };

    const request = swrRequest("swr-test-1", () => now, usageRunner);
    const first = await fetchAgyQuotaStructured(request);
    expect(first.buckets[0]?.percentRemaining).toBe(80);
    expect(calls).toBe(1);

    // Advance past TTL (60s) but inside SWR window (60s + 120s)
    now += 90_000;
    const stale1 = await fetchAgyQuotaStructured(request);
    expect(stale1.buckets[0]?.percentRemaining).toBe(80);
    expect(calls).toBe(2);

    // Second concurrent call within SWR window coalesces and does not spawn another refresh
    const stale2 = await fetchAgyQuotaStructured(request);
    expect(stale2.buckets[0]?.percentRemaining).toBe(80);
    expect(calls).toBe(2);

    // Complete background refresh and verify cache is updated
    resolveBg("Gemini\t5h\t65%\n");
    await new Promise((r) => setTimeout(r, 10));

    const fresh = await fetchAgyQuotaStructured(request);
    expect(fresh.buckets[0]?.percentRemaining).toBe(65);
    expect(calls).toBe(2);
    clearAgyQuotaCache();
  });

  test("respects canBackgroundRefresh returning false and forceRefresh bypassing stale window", async () => {
    clearAgyQuotaCache();
    let now = 2_000_000;
    let calls = 0;
    const usageRunner = async () => {
      calls += 1;
      return `Gemini\t5h\t${calls === 1 ? 90 : 50}%\n`;
    };

    const request = swrRequest("swr-test-2", () => now, usageRunner);
    const initial = await fetchAgyQuotaStructured(request);
    expect(initial.buckets[0]?.percentRemaining).toBe(90);
    expect(calls).toBe(1);

    // Advance into SWR window with canBackgroundRefresh: () => false -> zero background spawn
    now += 90_000;
    const paused = await fetchAgyQuotaStructured({ ...request, canBackgroundRefresh: () => false });
    expect(paused.buckets[0]?.percentRemaining).toBe(90);
    expect(calls).toBe(1);

    // forceRefresh: true bypasses stale window and fetches fresh synchronously
    const forced = await fetchAgyQuotaStructured({ ...request, forceRefresh: true });
    expect(forced.buckets[0]?.percentRemaining).toBe(50);
    expect(calls).toBe(2);
    clearAgyQuotaCache();
  });
});

describe("groupHash single-canonical digests and incremental fingerprint extension", () => {
  const legacyGroupHash = (role: string, members: readonly unknown[]): string => {
    const keyed = members.map((member) => [canonicalJson(member), member] as const);
    keyed.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return createHash("sha256").update(canonicalJson({ role, members: keyed.map(([, member]) => member) })).digest("hex");
  };
  const directGroupHash = (role: string, members: readonly unknown[]): string => {
    const sortedCanonical = members.map((member) => canonicalJson(member)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return createHash("sha256").update(`{"members":[${sortedCanonical.join(",")}],"role":${JSON.stringify(role)}}`).digest("hex");
  };
  const membersFor = (texts: readonly string[]) => texts.map((text) => [{ type: "text", text }]);

  test("group hashes are bit-for-bit identical to the legacy sha256Hex({role, members}) digest across roles and nested keys", () => {
    const nestedInput = { z: 1, nested: { b: 2, a: [{ y: true, x: null }] }, a: "first" };
    const nestedInputReversed = { a: "first", nested: { a: [{ x: null, y: true }], b: 2 }, z: 1 };
    const toolOutput = { status: "ok", nested: { b: 1, a: 2 } };
    const cases: Array<{ prompt: any[]; role: string; members: unknown[][] }> = [
      { prompt: [userMessage("alpha")], role: "user", members: [[{ type: "text", text: "alpha" }]] },
      {
        prompt: [{ role: "assistant", content: [{ type: "tool-call", toolCallId: "tc_nested", toolName: "read", input: nestedInput }] }],
        role: "assistant",
        members: [[{ type: "tool-call", id: "tc_nested", name: "read", input: nestedInput }]],
      },
      {
        prompt: [{ role: "tool", content: [{ type: "tool-result", toolCallId: "tc_tool", toolName: "read", output: toolOutput }] }],
        role: "tool",
        members: [[{ type: "tool-result", id: "tc_tool", name: "read", output: toolOutput }]],
      },
    ];
    for (const { prompt, role, members } of cases) {
      expect(fingerprintPromptGroups(prompt)).toEqual([{ hash: legacyGroupHash(role, members), role, start: 0, end: 1 }]);
    }
    const reversedNested = [{ role: "assistant", content: [{ type: "tool-call", toolCallId: "tc_nested", toolName: "read", input: nestedInputReversed }] }];
    expect(fingerprintPromptGroups(reversedNested)).toEqual(fingerprintPromptGroups(cases[1].prompt));
  });

  test("multi-member user group hashes sort members by canonical JSON regardless of message order", () => {
    const second = userMessage("second");
    const alpha = userMessage("alpha");
    const members = [[{ type: "text", text: "second" }], [{ type: "text", text: "alpha" }]];
    expect(fingerprintPromptGroups([second, alpha])).toEqual([{ hash: legacyGroupHash("user", members), role: "user", start: 0, end: 2 }]);
    expect(fingerprintPromptGroups([alpha, second])[0]?.hash).toBe(legacyGroupHash("user", members));
  });

  test("consecutive user groups match canonical hashes for k=1, k=5, and k=60 without a saved prefix", () => {
    for (const k of [1, 5, 60]) {
      const texts = Array.from({ length: k }, (_, i) => `u-${String(k - 1 - i).padStart(2, "0")}`);
      const prompt = texts.map((text) => userMessage(text));
      const members = membersFor(texts);
      const expectedHash = legacyGroupHash("user", members);
      expect(directGroupHash("user", members)).toBe(expectedHash);
      const expected = [{ hash: expectedHash, role: "user", start: 0, end: k }];
      expect(fingerprintPromptGroups(prompt)).toEqual(expected);
      expect(fingerprintPromptGroups(prompt, [])).toEqual(expected);
    }
  });

  test("consecutive user groups match canonical hashes with unsorted and duplicate members and a non-matching saved prefix", () => {
    const texts = ["zebra", "alpha", "zebra", "middle", "alpha", "zebra"];
    const prompt = texts.map((text) => userMessage(text));
    const members = membersFor(texts);
    const expectedHash = legacyGroupHash("user", members);
    expect(directGroupHash("user", members)).toBe(expectedHash);
    const expected = [{ hash: expectedHash, role: "user", start: 0, end: texts.length }];
    expect(fingerprintPromptGroups(prompt)).toEqual(expected);
    expect(fingerprintPromptGroups([...texts].reverse().map((text) => userMessage(text)))).toEqual(expected);
    expect(fingerprintPromptGroups(prompt, [{ hash: "0".repeat(64), role: "user" }])).toEqual(expected);
    expect(fingerprintPromptGroups(prompt, [{ hash: expectedHash, role: "assistant" }])).toEqual(expected);
  });

  test("a saved user prefix that splits a consecutive run mid-way preserves both group hashes", () => {
    const texts = ["zebra", "alpha", "zebra", "middle", "alpha"];
    const prompt = texts.map((text) => userMessage(text));
    const firstMembers = membersFor(texts.slice(0, 2));
    const restMembers = membersFor(texts.slice(2));
    const firstHash = legacyGroupHash("user", firstMembers);
    expect(directGroupHash("user", firstMembers)).toBe(firstHash);
    expect(fingerprintPromptGroups(prompt, [{ hash: firstHash, role: "user" }])).toEqual([
      { hash: firstHash, role: "user", start: 0, end: 2 },
      { hash: legacyGroupHash("user", restMembers), role: "user", start: 2, end: texts.length },
    ]);
  });

  test("decideHistorySync with saved=[] and fullGroups supplied returns untracked", () => {
    const prompt = [userMessage("one"), userMessage("two")];
    const fullGroups = fingerprintPromptGroups(prompt);
    expect(decideHistorySync(prompt, [], { fullGroups })).toEqual({ kind: "untracked" });
  });

  const toolMediaUser = {
    role: "user",
    content: [
      { type: "text", text: "Attached media from tool result: shot.png" },
      { type: "file", mediaType: "image/png", filename: "shot.png", data: "abcd" },
    ],
  };

  test("incremental append matches a full fingerprint across trailing shapes, system placements, and fallbacks", () => {
    const replyPrior = () => [userMessage("first"), acpReplyText("reply")];
    const first = userMessage("first");
    type Groups = ReturnType<typeof fingerprintPromptGroups>;
    type Case = {
      prior: () => unknown[];
      effective: (prior: any[]) => unknown[];
      savedPrefix?: () => Array<{ hash: string; role: string }>;
      check?: (extended: Groups, priorGroups: Groups, effective: unknown[]) => void;
    };
    const cases: Case[] = [
      {
        prior: replyPrior,
        effective: (prior) => [...prior, userMessage("next")],
        check: (extended, priorGroups, effective) => {
          expect(extended.slice(0, priorGroups.length)).toEqual(priorGroups);
          expect(extended[extended.length - 1]).toMatchObject({ role: "user", start: 2, end: effective.length });
        },
      },
      {
        prior: replyPrior,
        effective: (prior) => [...prior, userMessage("second"), userMessage("third")],
        check: (extended, priorGroups, effective) => {
          expect(extended).toHaveLength(priorGroups.length + 1);
          expect(extended[extended.length - 1]).toMatchObject({ role: "user", start: 2, end: effective.length });
        },
      },
      {
        prior: () => [userMessage("run tool"), acpAssistant([toolCallPart("tc_media")]), toolResultMessage("tc_media")],
        effective: (prior) => [...prior, toolMediaUser],
        check: (extended, priorGroups, effective) => {
          expect(extended).toHaveLength(priorGroups.length);
          expect(extended[extended.length - 1]?.hash).not.toBe(priorGroups[priorGroups.length - 1]?.hash);
          expect(extended[extended.length - 1]).toMatchObject({ role: "tool", end: effective.length });
        },
      },
      {
        prior: () => [userMessage("one")],
        effective: (prior) => [prior[0], userMessage("two"), userMessage("three")],
        check: (extended, _priorGroups, effective) => {
          expect(extended).toEqual([{ ...fingerprintPromptGroups(effective)[0], start: 0, end: 3 }]);
        },
      },
      {
        prior: replyPrior,
        effective: (prior) => [...prior, toolMediaUser, userMessage("after media")],
        check: (extended, _priorGroups, effective) => {
          expect(extended[extended.length - 1]).toMatchObject({ role: "user", start: 2, end: effective.length });
        },
      },
      { prior: replyPrior, effective: (prior) => [userMessage("first"), prior[1], userMessage("next")] },
      { prior: replyPrior, effective: (prior) => [userMessage("edited"), prior[1], userMessage("next")] },
      { prior: replyPrior, effective: (prior) => [prior[0]] },
      {
        prior: () => [first, userMessage("second"), acpReplyText("reply")],
        effective: (prior) => [...prior, userMessage("third")],
        savedPrefix: () => savedCheckpoints([first]),
        check: (_extended, priorGroups) => {
          expect(priorGroups).toHaveLength(3);
        },
      },
      {
        prior: replyPrior,
        effective: (prior) => [systemMessage("system prompt"), ...prior, userMessage("next")],
        check: (extended, priorGroups) => {
          expect(extended.slice(0, priorGroups.length)).toEqual(
            priorGroups.map((g) => ({ ...g, start: g.start + 1, end: g.end + 1 })),
          );
          expect(extended[extended.length - 1]).toMatchObject({ role: "user", start: 3, end: 4 });
        },
      },
      {
        prior: replyPrior,
        effective: (prior) => [systemMessage("system one"), systemMessage("system two"), ...prior, userMessage("next")],
        check: (extended, priorGroups) => {
          expect(extended.slice(0, priorGroups.length)).toEqual(
            priorGroups.map((g) => ({ ...g, start: g.start + 2, end: g.end + 2 })),
          );
          expect(extended[extended.length - 1]).toMatchObject({ role: "user", start: 4, end: 5 });
        },
      },
      {
        prior: replyPrior,
        effective: (prior) => [systemMessage("system prompt"), prior[0], systemMessage("mid system"), prior[1], userMessage("next")],
      },
      {
        prior: replyPrior,
        effective: (prior) => [systemMessage("system prompt"), userMessage("first"), prior[1], userMessage("next")],
      },
    ];
    for (const c of cases) {
      const prior = c.prior();
      const savedPrefix = c.savedPrefix?.();
      const effective = c.effective(prior);
      const priorGroups = fingerprintPromptGroups(prior, savedPrefix);
      const extended = extendPromptGroupFingerprints(effective, prior, priorGroups, savedPrefix);
      expect(extended).toEqual(fingerprintPromptGroups(effective, savedPrefix));
      c.check?.(extended, priorGroups, effective);
    }
  });

  test("incremental append reuses prior groups without re-fingerprinting prior messages when leading system messages are present", () => {
    let contentReads = 0;
    const counted = (role: string, content: any[]) => {
      const msg: any = { role };
      Object.defineProperty(msg, "content", {
        enumerable: true,
        get: () => {
          contentReads++;
          return content;
        },
      });
      return msg;
    };
    const system = { role: "system", content: [{ type: "text", text: "system prompt" }] };
    const prior = [
      counted("user", [{ type: "text", text: "first" }]),
      counted("assistant", [{ type: "text", text: "reply" }]),
    ];
    const priorGroups = fingerprintPromptGroups(prior);
    contentReads = 0;
    const effective = [system, ...prior, userMessage("next")];
    const extended = extendPromptGroupFingerprints(effective, prior, priorGroups);
    expect(contentReads).toBe(0);
    expect(extended.slice(0, priorGroups.length)).toEqual(
      priorGroups.map((g) => ({ ...g, start: g.start + 1, end: g.end + 1 })),
    );
    expect(extended).toEqual(fingerprintPromptGroups(effective));
  });

  test("fresh structuredClone objects reuse prior groups without recomputing prefix hashes", () => {
    const prior = [
      userMessage("first"),
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "tc_clone", toolName: "read", input: { path: "a.ts", flags: { b: 2, a: 1 } } }],
      },
      toolResultMessage("tc_clone"),
      acpAssistant([{ type: "text", text: "reply" }]),
    ];
    const priorGroups = fingerprintPromptGroups(prior);
    const tamperedHash = "f".repeat(64);
    const tamperedGroups = priorGroups.map((g, i) => (i === 0 ? { ...g, hash: tamperedHash } : g));
    // structuredClone simulates OpenCode reconstructing fresh message/part objects from the database on every turn.
    const effective = [...structuredClone(prior), userMessage("next")];
    const extended = extendPromptGroupFingerprints(effective, prior, tamperedGroups);
    // The tampered prefix hash survives only when the structural-equivalence path reuses priorGroups.
    expect(extended[0]?.hash).toBe(tamperedHash);
    expect(extended.slice(1)).toEqual(fingerprintPromptGroups(effective).slice(1));
    expect(extendPromptGroupFingerprints(effective, prior, priorGroups)).toEqual(fingerprintPromptGroups(effective));
  });

  test("structuredClone equivalence ignores providerOptions-only diffs and reordered keys but detects single-field and tool-result edits", () => {
    const prior = [
      userMessage("first"),
      {
        role: "assistant",
        content: [{
          type: "tool-call",
          toolCallId: "tc_diff",
          toolName: "read",
          input: { path: "a.ts", providerOptions: { opt: 1 }, nested: { b: 2, a: 1 } },
        }],
      },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "tc_diff", toolName: "read", output: { status: "ok", providerOptions: { opt: 1 } } }] },
      acpAssistant([{ type: "text", text: "reply" }]),
    ];
    const priorGroups = fingerprintPromptGroups(prior);
    const tamperedHash = "e".repeat(64);
    const tamperedGroups = priorGroups.map((g, i) => (i === 0 ? { ...g, hash: tamperedHash } : g));

    const providerOnly = structuredClone(prior);
    providerOnly[1].content[0].input.providerOptions = { opt: 999 };
    providerOnly[1].content[0].input.nested = { a: 1, b: 2 };
    (providerOnly[2].content[0].output as any).providerOptions = { opt: 999 };
    (providerOnly[1].content[0] as any).providerOptions = { anything: true };
    const reused = extendPromptGroupFingerprints([...providerOnly, userMessage("next")], prior, tamperedGroups);
    expect(reused[0]?.hash).toBe(tamperedHash);
    expect(reused).toEqual(fingerprintPromptGroups([...providerOnly, userMessage("next")]).map((g, i) => (i === 0 ? { ...g, hash: tamperedHash } : g)));

    const editedText = structuredClone(prior);
    editedText[0].content[0].text = "first edited";
    const textEffective = [...editedText, userMessage("next")];
    expect(extendPromptGroupFingerprints(textEffective, prior, tamperedGroups)).toEqual(fingerprintPromptGroups(textEffective));

    const editedToolResult = structuredClone(prior);
    editedToolResult[2].content[0].output = { status: "changed", providerOptions: { opt: 1 } };
    const toolEffective = [...editedToolResult, userMessage("next")];
    expect(extendPromptGroupFingerprints(toolEffective, prior, tamperedGroups)).toEqual(fingerprintPromptGroups(toolEffective));
  });

  test("fresh-object equivalence handles Date, URL, byte, bigint, and non-finite values and falls back on cyclic inputs", () => {
    const priorInput: any = {
      when: new Date("2026-01-02T03:04:05.000Z"),
      link: new URL("https://example.com/a?b=1"),
      bytes: new Uint8Array([1, 2, 3]),
      big: 42n,
      ratio: NaN,
      limit: Infinity,
      signedZero: -0,
    };
    const prior = [
      userMessage("first"),
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "tc_vals", toolName: "read", input: priorInput }] },
    ];
    const priorGroups = fingerprintPromptGroups(prior);
    const tamperedHash = "d".repeat(64);
    const tamperedGroups = priorGroups.map((g, i) => (i === priorGroups.length - 1 ? { ...g, hash: tamperedHash } : g));
    const freshInput: any = {
      signedZero: 0,
      limit: -Infinity,
      ratio: NaN,
      big: 42n,
      bytes: new Uint8Array([1, 2, 3]),
      link: new URL("https://example.com/a?b=1"),
      when: new Date("2026-01-02T03:04:05.000Z"),
    };
    const effective = [
      structuredClone(prior[0]),
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "tc_vals", toolName: "read", input: freshInput }] },
      userMessage("next"),
    ];
    const extended = extendPromptGroupFingerprints(effective, prior, tamperedGroups);
    expect(extended[extended.length - 2]?.hash).toBe(tamperedHash);
    expect(extendPromptGroupFingerprints(effective, prior, priorGroups)).toEqual(fingerprintPromptGroups(effective));

    const cyclicInput: any = { path: "a.ts" };
    cyclicInput.self = cyclicInput;
    const cyclicPrior = [
      userMessage("first"),
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "tc_cyc", toolName: "read", input: cyclicInput }] },
    ];
    const cyclicGroups = fingerprintPromptGroups(cyclicPrior);
    const cyclicFreshInput: any = { path: "a.ts" };
    cyclicFreshInput.self = cyclicFreshInput;
    const cyclicEffective = [
      userMessage("first"),
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "tc_cyc", toolName: "read", input: cyclicFreshInput }] },
      userMessage("next"),
    ];
    expect(extendPromptGroupFingerprints(cyclicEffective, cyclicPrior, cyclicGroups)).toEqual(fingerprintPromptGroups(cyclicEffective));
  });

  test("memoized fingerprinting preserves hashes for recreated objects, leading system, and boundary tool-media merging", () => {
    const prior = [userMessage("run tool"), acpAssistant([toolCallPart("tc_memo")]), toolResultMessage("tc_memo"), acpAssistant([{ type: "text", text: "done" }])];
    const savedPrefix = fingerprintPromptGroups([prior[0]]).map(({ hash, role }) => ({ hash, role }));
    const priorGroups = fingerprintPromptGroups(prior, savedPrefix);
    const system = { role: "system", content: [{ type: "text", text: "sys" }] };
    const effective = [system, ...structuredClone(prior), toolMediaUser, userMessage("after media")];
    const extended = extendPromptGroupFingerprints(effective, prior, priorGroups, savedPrefix);
    expect(extended).toEqual(fingerprintPromptGroups(effective, savedPrefix));
    // Repeated fingerprints over identical references stay byte-identical (memo hits).
    expect(fingerprintPromptGroups(prior, savedPrefix)).toEqual(priorGroups);
    expect(fingerprintPromptGroups(effective, savedPrefix)).toEqual(extended);
  });

  test("memoized visible parts recompute after element replacement or content growth on the same message object", () => {
    const msg: any = userMessage("alpha");
    const firstHash = fingerprintPromptGroups([msg])[0]?.hash;
    expect(fingerprintPromptGroups([msg])[0]?.hash).toBe(firstHash);
    msg.content[0] = { type: "text", text: "beta" };
    const replacedHash = fingerprintPromptGroups([msg])[0]?.hash;
    expect(replacedHash).not.toBe(firstHash);
    msg.content.push({ type: "text", text: " gamma" });
    expect(fingerprintPromptGroups([msg])[0]?.hash).not.toBe(replacedHash);
    expect(fingerprintPromptGroups([userMessage("beta gamma")])[0]?.hash).toBe(fingerprintPromptGroups([msg])[0]?.hash);
  });

  test("extend over identical references matches full fingerprint parity after repeated prior fingerprinting", () => {
    const prior = [userMessage("one"), userMessage("two"), acpAssistant([{ type: "text", text: "reply" }])];
    const priorGroups = fingerprintPromptGroups(prior);
    expect(fingerprintPromptGroups(prior)).toEqual(priorGroups);
    const effective = [...prior, userMessage("three")];
    expect(extendPromptGroupFingerprints(effective, prior, priorGroups)).toEqual(fingerprintPromptGroups(effective));
    expect(extendPromptGroupFingerprints(effective, prior, priorGroups)).toEqual(extendPromptGroupFingerprints(effective, prior, priorGroups));
  });
});

describe("buildPlainTextHandoffBlock backward assembly", () => {
  const FULL_HEADER = "[Conversation handoff from earlier turns in this OpenCode session (plain text only)]";
  const FULL_FOOTER = "[End conversation handoff]";
  const FULL_MARKER = "[... earlier turns omitted to stay within handoff budget ...]";
  const DELTA_HEADER = "[Context from external-provider turns since your last Antigravity reply (plain text only)]";
  const DELTA_FOOTER = "[End external-provider context]";
  const DELTA_MARKER = "[... earlier external turns omitted to stay within handoff budget ...]";
  const render = (messages: any[], options: { mode: "full" | "delta"; maxChars?: number }) =>
    (buildPlainTextHandoffBlock(messages, options) as { text: string }).text;
  const fullMax = (body: number) => FULL_HEADER.length + FULL_FOOTER.length + body;
  const deltaMax = (body: number) => DELTA_HEADER.length + DELTA_FOOTER.length + body;

  test("fits-all output is unchanged", () => {
    expect(render([userMessage("hello"), acpReplyText("hi there")], { mode: "full" })).toBe(
      `${FULL_HEADER}\n[Historical user]: hello\n[Historical assistant]: hi there\n${FULL_FOOTER}`,
    );
  });

  test("single-entry overflow truncates the sole entry to the budget", () => {
    const maxChars = 200;
    const budget = maxChars - (DELTA_HEADER.length + DELTA_FOOTER.length + 2);
    const entry = `[Historical user]: ${"a".repeat(500)}`;
    expect(render([userMessage("a".repeat(500))], { mode: "delta", maxChars })).toBe(
      `${DELTA_HEADER}\n${entry.slice(0, budget - "... [truncated]".length)}... [truncated]\n${DELTA_FOOTER}`,
    );
  });

  test("full mode keeps the head entry and the fitting tail with the omission marker", () => {
    const headEntry = "[Historical user]: HEAD";
    const middleText = "m".repeat(80);
    const tailEntry = "[Historical user]: TAIL";
    const messages = [userMessage("HEAD"), acpReplyText(middleText), acpReplyText(middleText), userMessage("TAIL")];
    expect(render(messages, { mode: "full", maxChars: fullMax(162) })).toBe(
      `${FULL_HEADER}\n${[headEntry, FULL_MARKER, tailEntry].join("\n")}\n${FULL_FOOTER}`,
    );
  });

  test("delta mode keeps only the fitting tail with the omission marker", () => {
    const tailEntry = "[Historical user]: TAIL";
    const messages = [userMessage("OLD"), acpReplyText("m".repeat(80)), userMessage("TAIL")];
    expect(render(messages, { mode: "delta", maxChars: deltaMax(142) })).toBe(
      `${DELTA_HEADER}\n${[DELTA_MARKER, tailEntry].join("\n")}\n${DELTA_FOOTER}`,
    );
  });

  test("tb <= 20 falls back to truncating the last entry to the whole budget", () => {
    const lastEntry = `[Historical assistant]: ${"L".repeat(100)}`;
    const messages = [userMessage("first entry"), acpReplyText("L".repeat(100))];
    const expectedBody = `${lastEntry.slice(0, 48 - "... [truncated]".length)}... [truncated]`;
    expect(render(messages, { mode: "full", maxChars: fullMax(50) })).toBe(`${FULL_HEADER}\n${expectedBody}\n${FULL_FOOTER}`);
    expect(render(messages, { mode: "delta", maxChars: deltaMax(50) })).toBe(`${DELTA_HEADER}\n${expectedBody}\n${DELTA_FOOTER}`);
  });

  test("huge histories do not render discarded middle messages", () => {
    const reads = new Array<number>(200).fill(0);
    const messages = Array.from({ length: 200 }, (_, i) => {
      const message: any = { role: "user" };
      Object.defineProperty(message, "content", { enumerable: true, get: () => { reads[i] += 1; return `message-${i} ${"x".repeat(40)}`; } });
      return message;
    });
    const text = render(messages, { mode: "full", maxChars: fullMax(302) });
    expect(reads[0]).toBeGreaterThan(0);
    expect(reads[199]).toBeGreaterThan(0);
    expect(reads[100]).toBe(0);
    expect(text).toContain("message-0");
    expect(text).toContain("message-199");
    expect(text).toContain(FULL_MARKER);
    expect(text).not.toContain("message-100");
  });

  test("FULL_HANDOFF_MAX_CHARS is 128_000 and full mode retains >64k while capping at 128k", () => {
    expect(FULL_HANDOFF_MAX_CHARS).toBe(128_000);
    expect(MAX_ACP_PROMPT_BYTES).toBe(131_072);
    const mediumMessages = [userMessage(`START-${"a".repeat(30_000)}`), acpReplyText(`MIDDLE-${"b".repeat(40_000)}`), userMessage(`END-${"c".repeat(30_000)}`)];
    const medium = render(mediumMessages, { mode: "full", maxChars: FULL_HANDOFF_MAX_CHARS });
    expect(medium.length).toBeGreaterThan(64_000);
    expect(medium).toContain("MIDDLE-");
    expect(medium).not.toContain(FULL_MARKER);
    const largeMessages = [userMessage(`HEAD-${"h".repeat(120_000)}`), acpReplyText(`DROP-${"d".repeat(120_000)}`), userMessage(`TAIL-${"t".repeat(120_000)}`)];
    const large = render(largeMessages, { mode: "full", maxChars: FULL_HANDOFF_MAX_CHARS });
    expect(large.length).toBeLessThanOrEqual(FULL_HANDOFF_MAX_CHARS);
    expect(large).toContain(FULL_MARKER);
  });
});

describe("summarized history checkpoint prefix reuse", () => {
  const toolMediaMsg = (name: string) => ({ role: "user", content: [textPart(`Attached media from tool result: ${name}`), mediaPrompt(name, "image/png", "abcd").content[0]] });
  const localStatusMsg = (text: string) => ({ role: "assistant", providerMetadata: { "agy-client": { localStatus: true } }, content: [textPart(text)] });
  const systemMsg = systemMessage;
  const emptyMsg = { role: "assistant", content: [] };

  test("buildHistoryCheckpointWindow with precomputed groups matches ungrouped computation across prefix shapes", () => {
    const singlePrompt = buildHistoryPrompt(12, { userText: (i) => `u-${i}`, assistantText: (i) => `a-${i}` });
    const mergedUsersPrompt: any[] = [
      userMessage("u-a"),
      userMessage("u-b"),
      userMessage("u-c"),
      acpAssistant([{ type: "text", text: "reply-0" }]),
      userMessage("u-d"),
      userMessage("u-e"),
      acpAssistant([{ type: "text", text: "reply-1" }]),
      userMessage("u-f"),
      acpAssistant([{ type: "text", text: "reply-2" }]),
    ];
    const toolMediaPrompt: any[] = [
      userMessage("run-0"),
      acpAssistant([toolCallPart("tc_0")]),
      toolResultMessage("tc_0"),
      toolMediaMsg("shot0.png"),
      acpAssistant([toolCallPart("tc_1")]),
      toolResultMessage("tc_1"),
      toolMediaMsg("shot1.png"),
      acpAssistant([{ type: "text", text: "done" }]),
    ];
    const interleavedPrompt: any[] = [
      systemMsg("sys-0"),
      userMessage("u-0"),
      localStatusMsg("status-0"),
      emptyMsg,
      userMessage("u-0b"),
      systemMsg("sys-1"),
      acpAssistant([toolCallPart("tc_0")]),
      localStatusMsg("status-1"),
      toolResultMessage("tc_0"),
      emptyMsg,
      toolMediaMsg("shot.png"),
      acpAssistant([{ type: "text", text: "reply-final" }]),
      userMessage("u-tail"),
    ];

    const cases: Array<{ name: string; prompt: any[]; maxEntries: number }> = [
      { name: "single-message >maxEntries", prompt: singlePrompt, maxEntries: 5 },
      { name: "merged consecutive users in prefix", prompt: mergedUsersPrompt, maxEntries: 2 },
      { name: "merged tool + tool-media in prefix", prompt: toolMediaPrompt, maxEntries: 2 },
      { name: "interleaved system/empty/localStatus in prefix", prompt: interleavedPrompt, maxEntries: 2 },
    ];

    for (const c of cases) {
      const groups = fingerprintPromptGroups(c.prompt, []);
      const withoutGroups = buildHistoryCheckpointWindow(c.prompt, { maxEntries: c.maxEntries });
      const withGroups = buildHistoryCheckpointWindow(c.prompt, { maxEntries: c.maxEntries, groups });
      expect(withoutGroups.prefixCount, c.name).toBeGreaterThan(0);
      expect(withGroups, c.name).toEqual(withoutGroups);
    }
  });

  test("decideHistorySync with fullGroups matches without fullGroups across continue, catch-up, changed, merged groups, and offsets", () => {
    const basePrompt: any[] = [
      systemMsg("sys-0"),
      userMessage("u-0a"),
      userMessage("u-0b"),
      localStatusMsg("status-0"),
      acpAssistant([toolCallPart("tc_0")]),
      toolResultMessage("tc_0"),
      toolMediaMsg("shot0.png"),
      emptyMsg,
      acpAssistant([{ type: "text", text: "a-1" }]),
      userMessage("u-2"),
      acpAssistant([{ type: "text", text: "a-2" }]),
      userMessage("u-3"),
      acpAssistant([{ type: "text", text: "a-3" }]),
    ];
    const saved = buildHistoryCheckpointWindow(basePrompt, { maxEntries: 3 });
    expect(saved.prefixCount).toBeGreaterThan(0);

    const assertMatches = (label: string, prompt: readonly any[], win: typeof saved, extra?: { interrupted?: boolean }) => {
      const fullGroups = fingerprintPromptGroups(prompt, []);
      const expected = decideHistorySync(prompt, win.checkpoints, {
        interrupted: extra?.interrupted,
        prefixCount: win.prefixCount,
        prefixDigest: win.prefixDigest,
        prefixMessages: win.prefixMessages,
      });
      const actual = decideHistorySync(prompt, win.checkpoints, {
        interrupted: extra?.interrupted,
        prefixCount: win.prefixCount,
        prefixDigest: win.prefixDigest,
        prefixMessages: win.prefixMessages,
        fullGroups,
      });
      expect(actual, label).toEqual(expected);
      return actual;
    };

    expect(assertMatches("continue", basePrompt, saved)).toEqual({ kind: "continue" });

    const extended = [
      ...basePrompt,
      userMessage("follow-up"),
      { role: "assistant", content: [{ type: "text", text: "external reply" }] },
    ];
    expect(assertMatches("catch-up", extended, saved)).toEqual({ kind: "catch-up", deltaStart: basePrompt.length });

    expect(assertMatches("bad prefix digest", basePrompt, { ...saved, prefixDigest: "0".repeat(64) })).toEqual({ kind: "changed" });

    const mutatedPrefix = basePrompt.map((m, i) => (i === 1 ? userMessage("u-0a edited") : m));
    expect(assertMatches("mutated prefix", mutatedPrefix, saved)).toEqual({ kind: "changed" });

    const mutatedTail = basePrompt.map((m, i) => (i === basePrompt.length - 1 ? acpAssistant([{ type: "text", text: "a-3 edited" }]) : m));
    expect(assertMatches("mutated tail", mutatedTail, saved)).toEqual({ kind: "changed" });

    // groupOffset landing at priorPrompt.length
    const prefixOnlyPrompt = basePrompt.slice(0, 7);
    const prefixOnlySaved = buildHistoryCheckpointWindow(basePrompt, { maxEntries: 3 });
    expect(assertMatches("groupOffset at priorPrompt.length", prefixOnlyPrompt, prefixOnlySaved)).toEqual({ kind: "changed" });

    // groupOffset landing mid-group (between two merged user messages)
    const midGroupPrompt: any[] = [
      userMessage("m-0"),
      acpAssistant([{ type: "text", text: "r-0" }]),
      userMessage("m-1a"),
      userMessage("m-1b"),
      acpAssistant([{ type: "text", text: "r-1" }]),
    ];
    const midGroups = fingerprintPromptGroups(midGroupPrompt, []);
    const prefixHashes = [midGroups[0].hash, midGroups[1].hash, fingerprintPromptGroups([midGroupPrompt[2]])[0].hash];
    const midSaved = {
      checkpoints: fingerprintPromptGroups(midGroupPrompt.slice(3)).map(({ hash, role }) => ({ hash, role })),
      prefixCount: 2,
      prefixMessages: prefixHashes.length,
      prefixDigest: createHash("sha256").update(canonicalJson({ messages: prefixHashes })).digest("hex"),
    };
    expect(assertMatches("groupOffset mid-group fallback", midGroupPrompt, midSaved)).toEqual({ kind: "continue" });

    // groupOffset landing mid-group inside a merged tool + tool-media pair
    const midToolPrompt: any[] = [
      userMessage("t-0"),
      acpAssistant([toolCallPart("tc_mid")]),
      toolResultMessage("tc_mid"),
      toolMediaMsg("mid.png"),
      acpAssistant([{ type: "text", text: "after-mid" }]),
    ];
    const midToolGroups = fingerprintPromptGroups(midToolPrompt, []);
    const toolPrefixHashes = [
      midToolGroups[0].hash,
      midToolGroups[1].hash,
      fingerprintPromptGroups([midToolPrompt[2]])[0].hash,
    ];
    const midToolSaved = {
      checkpoints: fingerprintPromptGroups(midToolPrompt.slice(3)).map(({ hash, role }) => ({ hash, role })),
      prefixCount: 2,
      prefixMessages: toolPrefixHashes.length,
      prefixDigest: createHash("sha256").update(canonicalJson({ messages: toolPrefixHashes })).digest("hex"),
    };
    expect(assertMatches("groupOffset mid-tool-media fallback", midToolPrompt, midToolSaved)).toEqual({ kind: "continue" });
  });

  test("decideHistorySync without fullGroups stops reading after prefixMessages + 1 eligible messages", () => {
    const prompt = buildHistoryPrompt(6, { userText: (i) => `u-${i}`, assistantText: (i) => `a-${i}` });
    const saved = buildHistoryCheckpointWindow(prompt, { maxEntries: 2 });
    expect(saved.prefixMessages).toBe(10);

    let trailingReads = 0;
    const spied = prompt.map((msg, idx) => {
      if (idx !== prompt.length - 1) return msg;
      const wrapped: any = { role: msg.role };
      Object.defineProperty(wrapped, "content", {
        enumerable: true,
        get: () => {
          trailingReads++;
          return msg.content;
        },
      });
      return wrapped;
    });

    const decision = decideHistorySync(spied, saved.checkpoints, {
      prefixCount: saved.prefixCount,
      prefixDigest: "f".repeat(64),
      prefixMessages: saved.prefixMessages,
    });
    expect(decision).toEqual({ kind: "changed" });
    expect(trailingReads).toBe(0);
  });
});

describe("canonicalJsonWithoutProviderOptions and user-group prefix splitting", () => {
  test("fingerprintPromptGroups and decideHistorySync ignore providerOptions in tool-result outputs including rich and circular values", () => {
    const buildOutput = (includeProviderOptions: boolean) => {
      const nullProto: Record<string, unknown> = Object.create(null);
      nullProto.flag = true;
      const circular: Record<string, unknown> = { label: "cycle-node" };
      circular.self = circular;
      const nestedArray: unknown[] = [
        { item: 1, url: new URL("https://example.com/a?x=1") },
        new Date("2026-12-01T00:00:00.000Z"),
        new Uint8Array([1, 2, 3, 4]),
        new Uint8Array([5, 6]).buffer,
      ];
      const output: Record<string, unknown> = {
        ok: true,
        nullProto,
        circular,
        nested: { list: nestedArray, count: 4 },
      };
      if (includeProviderOptions) {
        output.providerOptions = { "agy-client": { top: true }, extra: circular };
        nullProto.providerOptions = { fromNullProto: 1 };
        circular.providerOptions = { fromCircular: true };
        (output.nested as Record<string, unknown>).providerOptions = { fromNested: "yes" };
        (nestedArray[0] as Record<string, unknown>).providerOptions = { fromArray: [1, 2] };
      }
      return output;
    };

    const promptWithout = [
      userMessage("run tool"),
      acpAssistant([toolCallPart("tc_rich")]),
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "tc_rich", toolName: "read", output: buildOutput(false) }],
      },
      acpAssistant([{ type: "text", text: "done" }]),
    ];
    const promptWith = [
      userMessage("run tool"),
      acpAssistant([toolCallPart("tc_rich")]),
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "tc_rich", toolName: "read", output: buildOutput(true) }],
      },
      acpAssistant([{ type: "text", text: "done" }]),
    ];

    const groupsWithout = fingerprintPromptGroups(promptWithout);
    const groupsWith = fingerprintPromptGroups(promptWith);
    expect(groupsWith).toEqual(groupsWithout);
    expect(decideHistorySync(promptWith, savedCheckpoints(promptWithout))).toEqual({ kind: "continue" });
    expect(decideHistorySync(promptWithout, savedCheckpoints(promptWith))).toEqual({ kind: "continue" });

    // Non-plain class instances preserve providerOptions (matching prior stripProviderOptions prototype check).
    class CustomOutput {
      providerOptions: Record<string, unknown>;
      nested: Record<string, unknown>;
      constructor(tag: string) {
        this.providerOptions = { tag };
        this.nested = { providerOptions: { nestedTag: tag }, ok: true };
      }
    }
    const customPromptA = [
      { role: "tool", content: [{ type: "tool-result", toolCallId: "tc_c", toolName: "read", output: new CustomOutput("a") }] },
    ];
    const customPromptB = [
      { role: "tool", content: [{ type: "tool-result", toolCallId: "tc_c", toolName: "read", output: new CustomOutput("b") }] },
    ];
    expect(fingerprintPromptGroups(customPromptA)[0]?.hash).not.toBe(fingerprintPromptGroups(customPromptB)[0]?.hash);
    expect(decideHistorySync(customPromptB, savedCheckpoints(customPromptA))).toEqual({ kind: "changed" });
  });

  test("exported canonicalJson retains providerOptions at top level, nested objects, arrays, and null-prototype objects", () => {
    const nullProto: Record<string, unknown> = Object.create(null);
    nullProto.providerOptions = { nullProto: true };
    nullProto.a = 1;
    const value = {
      b: 1,
      providerOptions: { top: "kept" },
      nested: { z: 2, providerOptions: { inner: 3 }, list: [{ providerOptions: { arr: 4 }, ok: true }] },
      nullProto,
      a: 2,
    };
    expect(canonicalJson(value)).toBe(
      '{"a":2,"b":1,"nested":{"list":[{"ok":true,"providerOptions":{"arr":4}}],"providerOptions":{"inner":3},"z":2},"nullProto":{"a":1,"providerOptions":{"nullProto":true}},"providerOptions":{"top":"kept"}}',
    );
  });

  test("user-group prefix splitting handles 1st message, middle message, and multi-message groups with interleaved skipped/empty messages", () => {
    const sys = { role: "system", content: [{ type: "text", text: "sys" }] };
    const localStatus = {
      role: "assistant",
      providerMetadata: { "agy-client": { localStatus: true } },
      content: [{ type: "text", text: "status" }],
    };
    const emptyUser = { role: "user", content: [] };
    const u1 = userMessage("u1");
    const u2 = userMessage("u2");
    const u3 = userMessage("u3");
    const u4 = userMessage("u4");
    const reply = acpAssistant([{ type: "text", text: "reply" }]);

    // Indices: 0:sys, 1:emptyUser, 2:u1, 3:sys, 4:localStatus, 5:emptyUser, 6:u2, 7:localStatus, 8:u3, 9:emptyUser, 10:u4, 11:reply
    const prompt = [sys, emptyUser, u1, sys, localStatus, emptyUser, u2, localStatus, u3, emptyUser, u4, reply];
    const hashOf = (msgs: readonly any[]) => fingerprintPromptGroups(msgs)[0]!.hash;

    const h1 = hashOf([u1]);
    const h12 = hashOf([u1, u2]);
    const h23 = hashOf([u2, u3]);
    const h234 = hashOf([u2, u3, u4]);
    const h34 = hashOf([u3, u4]);
    const h4 = hashOf([u4]);
    const h1234 = hashOf([u1, u2, u3, u4]);
    const hReply = hashOf([reply]);

    // Split on 1st user message: must stop at index 3 without consuming following skipped/empty messages or u2.
    expect(fingerprintPromptGroups(prompt, [{ hash: h1, role: "user" }])).toEqual([
      { hash: h1, role: "user", start: 2, end: 3 },
      { hash: h234, role: "user", start: 6, end: 11 },
      { hash: hReply, role: "assistant", start: 11, end: 12 },
    ]);

    // Split on middle message: group 0 spans u1..u2 (including skipped/empty between them), group 1 spans u3..u4.
    expect(fingerprintPromptGroups(prompt, [{ hash: h12, role: "user" }])).toEqual([
      { hash: h12, role: "user", start: 2, end: 7 },
      { hash: h34, role: "user", start: 8, end: 11 },
      { hash: hReply, role: "assistant", start: 11, end: 12 },
    ]);

    // Chained multi-message splits: [u1], [u2, u3], [u4], [reply].
    expect(
      fingerprintPromptGroups(prompt, [
        { hash: h1, role: "user" },
        { hash: h23, role: "user" },
      ]),
    ).toEqual([
      { hash: h1, role: "user", start: 2, end: 3 },
      { hash: h23, role: "user", start: 6, end: 9 },
      { hash: h4, role: "user", start: 10, end: 11 },
      { hash: hReply, role: "assistant", start: 11, end: 12 },
    ]);

    // Non-matching prefix falls back to merging all contiguous user messages identically to no prefix.
    const unsplit = [
      { hash: h1234, role: "user", start: 2, end: 11 },
      { hash: hReply, role: "assistant", start: 11, end: 12 },
    ];
    expect(fingerprintPromptGroups(prompt)).toEqual(unsplit);
    expect(fingerprintPromptGroups(prompt, [{ hash: "0".repeat(64), role: "user" }])).toEqual(unsplit);

    // Leading tool-media user message without a prior tool group starts a user group, and a subsequent tool-media user breaks it.
    const toolMediaUser = {
      role: "user",
      content: [
        { type: "text", text: "Attached media from tool result: shot.png" },
        { type: "file", mediaType: "image/png", filename: "shot.png", data: "abcd" },
      ],
    };
    expect(fingerprintPromptGroups([toolMediaUser, u1])).toEqual([
      { hash: hashOf([toolMediaUser, u1]), role: "user", start: 0, end: 2 },
    ]);
    expect(fingerprintPromptGroups([u1, toolMediaUser])).toEqual([
      { hash: h1, role: "user", start: 0, end: 1 },
      { hash: hashOf([toolMediaUser]), role: "user", start: 1, end: 2 },
    ]);

    // First user message content is parsed once (no duplicate visibleMessageParts call when entering user group).
    let contentReads = 0;
    const spiedFirst: any = { role: "user" };
    Object.defineProperty(spiedFirst, "content", {
      enumerable: true,
      get: () => {
        contentReads++;
        return u1.content;
      },
    });
    const spiedResult = fingerprintPromptGroups([spiedFirst, u2], [{ hash: h1, role: "user" }]);
    expect(spiedResult).toEqual([
      { hash: h1, role: "user", start: 0, end: 1 },
      { hash: hashOf([u2]), role: "user", start: 1, end: 2 },
    ]);
    // 2 reads in isLocalStatusMessage + 3 in visibleMessageParts + 2 in isToolMediaMessage (down from 12 with duplicate first-message parsing).
    expect(contentReads).toBeLessThanOrEqual(7);
  });
});

describe("createNdjsonLineParser large single-line streaming", () => {
  test("parses a multi-MB single line across small chunks with UTF-8 multi-byte splits and enforces maxBytes", () => {
    const chunkPayload = "é".repeat(512); // 1024 UTF-8 bytes per chunk
    const chunks = 2_200; // ~2.2 MB total
    const rawLine = chunkPayload.repeat(chunks);
    const fullBytes = Buffer.from(`${rawLine}\n`, "utf8");
    const received: string[] = [];
    const parser = createNdjsonLineParser((line) => received.push(line));
    // Push in odd-sized slices to split multi-byte UTF-8 sequences across chunks.
    const step = 1_023;
    for (let i = 0; i < fullBytes.length; i += step) {
      parser.push(fullBytes.subarray(i, Math.min(i + step, fullBytes.length)));
    }
    expect(received).toHaveLength(1);
    expect(received[0]).toBe(rawLine);

    let overflows = 0;
    const boundedLines: string[] = [];
    const bounded = createNdjsonLineParser((line) => boundedLines.push(line), {
      maxBytes: 2_000,
      onOverflow: () => {
        overflows += 1;
      },
    });
    bounded.push(fullBytes.subarray(0, 1_500));
    expect(overflows).toBe(0);
    bounded.push(fullBytes.subarray(1_500, 2_500));
    expect(overflows).toBe(1);
    bounded.push(Buffer.from('\n{"after":true}\n', "utf8"));
    expect(boundedLines).toEqual(['{"after":true}']);
  });
});

describe("decideHistorySync slice-free tool-call boundary checks", () => {
  test("avoids slicing priorPrompt for prefix and delta unmatched tool-call checks", () => {
    const u1 = userMessage("u1");
    const a1 = acpAssistant([{ type: "tool-call", toolCallId: "tc-1", toolName: "read", input: {} }]);
    const tr1 = { role: "tool", content: [{ type: "tool-result", toolCallId: "tc-1", output: { type: "text", value: "ok" } }] };
    const a2 = acpAssistant([{ type: "text", text: "done-1" }]);
    const u2 = userMessage("u2");
    const a3 = acpAssistant([{ type: "tool-call", toolCallId: "tc-2", toolName: "read", input: {} }]);
    const base = [u1, a1, tr1, a2];
    const saved = buildHistoryCheckpointWindow(base);

    const wrapNoPrefixSlice = (arr: any[]) => {
      let prefixSliceCalls = 0;
      const origSlice = arr.slice.bind(arr);
      Object.defineProperty(arr, "slice", {
        value: (start?: number, end?: number) => {
          if (start === 0 && end !== undefined) prefixSliceCalls += 1;
          return origSlice(start, end);
        },
      });
      return { arr, getPrefixSliceCalls: () => prefixSliceCalls };
    };

    const cont = wrapNoPrefixSlice([...base]);
    expect(decideHistorySync(cont.arr, saved.checkpoints)).toEqual({ kind: "continue" });
    expect(cont.getPrefixSliceCalls()).toBe(0);

    const catchUp = wrapNoPrefixSlice([...base, u2]);
    expect(decideHistorySync(catchUp.arr, saved.checkpoints)).toEqual({ kind: "catch-up", deltaStart: base.length });
    expect(catchUp.getPrefixSliceCalls()).toBe(0);

    const pendingInDelta = wrapNoPrefixSlice([...base, a3, u2]);
    expect(decideHistorySync(pendingInDelta.arr, saved.checkpoints)).toEqual({ kind: "changed" });
    expect(pendingInDelta.getPrefixSliceCalls()).toBe(0);

    const a4 = acpAssistant([{ type: "tool-call", toolCallId: "tc-2", toolName: "read", input: {} }, { type: "tool-result", toolCallId: "tc-2", output: { type: "text", value: "ok2" } }]);
    const balancedTrailing = wrapNoPrefixSlice([...base, a4]);
    expect(decideHistorySync(balancedTrailing.arr, saved.checkpoints)).toEqual({ kind: "continue" });
    expect(balancedTrailing.getPrefixSliceCalls()).toBe(0);

    const pendingAtEnd = wrapNoPrefixSlice([...base, a3]);
    expect(decideHistorySync(pendingAtEnd.arr, saved.checkpoints)).toEqual({ kind: "changed" });
    expect(pendingAtEnd.getPrefixSliceCalls()).toBe(0);

    const pendingInPrefix = [u1, a1];
    const prefixSaved = buildHistoryCheckpointWindow(pendingInPrefix);
    const prefixWrapped = wrapNoPrefixSlice([...pendingInPrefix]);
    expect(decideHistorySync(prefixWrapped.arr, prefixSaved.checkpoints)).toEqual({ kind: "changed" });
    expect(prefixWrapped.getPrefixSliceCalls()).toBe(0);
  });
});

describe("summarizeTitleFromMessages local title extraction", () => {
  const titleOf = (content: any) => summarizeTitleFromMessages([{ role: "user", content }]);
  const textTitle = (text: string) => titleOf([{ type: "text", text }]);

  test("parses standard <message> prompts and OpenCode v2 <conversation> regeneration prompts cleanly", () => {
    expect(textTitle("Here is the first message of the conversation:\n<message>\nFix OAuth redirect loop\n</message>")).toBe("Fix OAuth redirect loop");
    expect(textTitle("Here is the conversation so far:\n<conversation>\nOriginal request:\nRefactor session bridge error handling\n\nRecent conversation:\nUser: Refactor session bridge error handling\nAssistant: Sure, updating session-bridge.ts now.\n</conversation>")).toBe(
      "Refactor session bridge error handling",
    );
    expect(textTitle("<conversation>\nOriginal request:\nFix line 1\nand line 2\n\nRecent conversation:\nUser: Follow-up detail\n</conversation>")).toBe("Fix line 1 and line 2");
    expect(textTitle("Here is the conversation so far:\n<conversation>\nOriginal request:\nUnclosed conversation prompt for title refresh\n\nRecent conversation:\nUser: More context")).toBe(
      "Unclosed conversation prompt for title refresh",
    );
    expect(textTitle("Here is the conversation so far:\n<conversation>\nRecent conversation:\nUser: Investigate flaky tear model tests\nAssistant: Looking at the seed now.\n</conversation>")).toBe(
      "Investigate flaky tear model tests",
    );
    expect(textTitle("Here is the conversation so far:\n<conversation>\nOriginal request:\nParse <message> wrapper cleanly\n\nRecent conversation:\nUser: Done\n</conversation>")).toBe(
      "Parse <message> wrapper cleanly",
    );
    expect(textTitle("Here is the first message of the conversation:\n<message>\nHandle <conversation> tag in parser\n</message>")).toBe("Handle <conversation> tag in parser");
    const longTitle = textTitle("Here is the conversation so far:\n<conversation>\nOriginal request:\nImplement typed APICallError classification across all hard upstream failure paths in session bridge\n\nRecent conversation:\nUser: Thanks\n</conversation>");
    expect(longTitle).toBeDefined();
    expect(longTitle!.length).toBeLessThanOrEqual(60);
    expect(longTitle!.endsWith("...")).toBe(true);
    expect(longTitle).not.toContain("Here is the conversation so far");
    expect(longTitle).not.toContain("<conversation>");
  });

  test("ignores attached <skill_content> blocks in multi-part and single-string messages while keeping skill-only fallbacks", () => {
    const skill1 = '<skill_content name="docx">\n# DOCX skill\nLong guide\n</skill_content>';
    const skill2 = '<skill_content name="xlsx">\n# XLSX skill\nTable guide\n</skill_content>';
    expect(titleOf([{ type: "text", text: skill1 }, { type: "text", text: "Summarize Q4 budget report" }])).toBe("Summarize Q4 budget report");
    const skillOnlyMulti = titleOf([{ type: "text", text: "   " }, { type: "text", text: skill1 }, { type: "text", text: skill2 }]);
    expect(skillOnlyMulti).toBeDefined();
    expect(skillOnlyMulti!.length).toBeGreaterThan(0);
    expect(skillOnlyMulti!.length).toBeLessThanOrEqual(60);
    expect(titleOf(`Here is the first message of the conversation:\n<message>\n${skill1}\nDraft release notes\n</message>`)).toBe("Draft release notes");
    expect(
      titleOf(`Here is the conversation so far:\n<conversation>\nOriginal request:\n${skill1}\nAudit auth callback flow\n\nRecent conversation:\nUser: Audit auth callback flow\n</conversation>`),
    ).toBe("Audit auth callback flow");
    expect(titleOf(`${skill1}\nFix Windows path escaping`)).toBe("Fix Windows path escaping");
    const skillOnlySingle = titleOf(skill1);
    expect(skillOnlySingle).toBeDefined();
    expect(skillOnlySingle!.length).toBeGreaterThan(0);
    expect(skillOnlySingle!.length).toBeLessThanOrEqual(60);
  });
});

describe("typed APICallError emission for hard upstream failures", () => {
  const classificationCases: Array<[string, string, number, { responseCode?: string; retryAfter?: string | null; isInstance?: boolean }]> = [
    ["overflow", "INVALID_ARGUMENT: input token count exceeds the maximum allowed context length", 400, { responseCode: "context_length_exceeded", isInstance: true }],
    ["payload", "HTTP 413 Payload Too Large", 413, {}],
    ["auth", "401 UNAUTHENTICATED: invalid api key", 401, { responseCode: "authentication_error" }],
    ["tos", "Antigravity is disabled in this account for violation of Terms of Service.", 403, { retryAfter: null }],
    ["overloaded", "503 UNAVAILABLE: model overloaded, please retry in 45s", 503, { retryAfter: "45" }],
    ["crash", "agy acp exited (code=1, signal=null): crashed in 5s", 500, { retryAfter: null }],
  ];
  test.each(classificationCases)("toUpstreamApiCallError classifies %s failures as non-retryable APICallError", (_name, message, statusCode, extra) => {
    const out = toUpstreamApiCallError(new Error(message));
    if (extra.isInstance) expect(APICallError.isInstance(out)).toBe(true);
    expect(out.statusCode).toBe(statusCode);
    expect(out.isRetryable).toBe(false);
    if (extra.responseCode) expect(out.responseBody).toContain(extra.responseCode);
    if (extra.retryAfter === null) expect(out.responseHeaders?.["retry-after"]).toBeUndefined();
    else if (extra.retryAfter !== undefined) expect(out.responseHeaders?.["retry-after"]).toBe(extra.retryAfter);
  });

  test("coerces retryable APICallError inputs and scrubs secrets", () => {
    const coerced = toUpstreamApiCallError(new APICallError({ message: "upstream 429", url: "acp://agy", requestBodyValues: {}, statusCode: 429, isRetryable: true }));
    expect(coerced.statusCode).toBe(429);
    expect(coerced.isRetryable).toBe(false);
    const scrubbed = createAcpApiCallError({ message: "Authorization: Bearer sk-secret-token-1234567890 failed", statusCode: 401, errorCode: "authentication_error" });
    expect(scrubbed.message).not.toContain("sk-secret-token-1234567890");
    expect(scrubbed.responseBody).not.toContain("sk-secret-token-1234567890");
  });
});

describe("OpenCode v2 permission rejection continuation", () => {
  test.each([
    [
      "classifies Tool.Error wrapping Permission.BlockedError as blocked with the policy reason",
      { _tag: "Tool.Error", message: "Permission denied: edit", error: { _tag: "Permission.BlockedError", message: "Permission denied: edit" } },
      "blocked",
      "Permission denied: edit",
    ],
    [
      "classifies Tool.Error wrapping Permission.CorrectedError as corrected with the feedback",
      { _tag: "Tool.Error", message: "Use staging", error: { _tag: "Permission.CorrectedError", feedback: "Use staging" } },
      "corrected",
      "Use staging",
    ],
  ])("%s", (_name, input, kind, message) => {
    const classified = classifyPermissionAssertError(input);
    expect(classified.kind).toBe(kind);
    expect(classified.message).toBe(message);
  });

  test("fails closed to declined for unknown errors", () => {
    expect(classifyPermissionAssertError(new Error("boom"))).toEqual({ kind: "declined" });
    expect(classifyPermissionAssertError(undefined)).toEqual({ kind: "declined" });
  });
});

const pbtCappedStringGen = gen.oneOf(
  gen.constantFrom(
    "plain",
    'quote"back\\slash',
    "ghp_1234567890abcdef123456",
    "line1\nline2",
    "😀".repeat(2_000),
    "x".repeat(6_000),
  ),
  gen
    .tuple(gen.constantFrom("a", '"', "\\", "é", "🚀"), gen.int({ min: 1, max: 600 }))
    .map(([ch, count]) => ch.repeat(count)),
);

const pbtCappedPayloadGen = gen.oneOf(
  pbtCappedStringGen,
  gen.record({ text: pbtCappedStringGen, nested: gen.record({ value: pbtCappedStringGen }) }),
  gen.array(pbtCappedStringGen, { minLength: 0, maxLength: 4 }),
  gen.record({ a: pbtCappedStringGen, b: pbtCappedStringGen }),
);

propTest(
  "serializeCappedToolInput honors maxChars, yields valid JSON when maxChars >= 2, and scrubs secrets by default",
  property(
    gen.record({
      payload: pbtCappedPayloadGen,
      maxChars: gen.oneOf(
        gen.constantFrom(0, 1, 2, 8, 17, 18, 19, 31, 32, 33, 64, 100, 128, 255, 256, 512, 1024, 2048, 8192, 65_536),
        gen.int({ min: 0, max: 4_096 }),
      ),
      scrubMode: gen.constantFrom("default", "true", "false"),
    }),
    ({ payload, maxChars, scrubMode }) => {
      const max = Math.max(0, Math.trunc(maxChars));
      const options = { maxChars, ...(scrubMode === "default" ? {} : { scrub: scrubMode === "true" }) };
      const out = serializeCappedToolInput(payload, options);
      expect(typeof out).toBe("string");
      expect(out.length).toBeLessThanOrEqual(max);
      if (max >= 2) expect(() => JSON.parse(out)).not.toThrow();
      else expect(out).toBe("");
      const scrubEffective = scrubMode !== "false";
      if (scrubEffective) expect(out).not.toContain("ghp_1234567890abcdef123456");
      if (!scrubEffective && JSON.stringify(payload).length <= max) {
        expect(out).toBe(JSON.stringify(payload));
      }
      expect(serializeCappedToolInput(payload, options)).toBe(out);
    },
  ),
);

type QuotaOptions = NonNullable<Parameters<typeof fetchAgyQuotaStructured>[0]>;
const quotaRequest = (overrides: Record<string, unknown>): QuotaOptions =>
  ({ authMethod: "oauth-personal", agyVersion: "1.6.0", ...overrides }) as QuotaOptions;
const abortRejection = (promise: Promise<unknown>) => promise.then(() => undefined, (err) => err);
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
};
const useProcessExecPathAgyBin = () => {
  let prevAgyBin: string | undefined;
  beforeEach(() => {
    prevAgyBin = process.env.AGY_BIN;
    process.env.AGY_BIN = process.execPath;
    clearAgyQuotaCache();
  });
  afterEach(() => {
    clearAgyQuotaCache();
    if (prevAgyBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = prevAgyBin;
  });
};

describe("binary quota cache", () => {
  useProcessExecPathAgyBin();

  test("caches successes and failures until TTL expiry and never caches AgyNotFoundError", async () => {
    let now = 1_000_000;
    let calls = 0;
    const base = quotaRequest({ apiKey: "alpha-key", cacheTtlMs: 1000, failureCacheTtlMs: 500, nowMs: () => now });
    const runner = async () => { calls += 1; return jsonUsage("Gemini"); };
    const first = await fetchAgyQuotaStructured({ ...base, usageRunner: runner });
    expect(first.buckets).toEqual([{ group: "Gemini", window: "5 Hour", percentRemaining: 75, resetTimeIso: "2026-12-12T05:00:00.000Z" }]);
    expect(await fetchAgyQuotaStructured({ ...base, usageRunner: runner })).toBe(first);
    expect(calls).toBe(1);
    now += 1000;
    await fetchAgyQuotaStructured({ ...base, usageRunner: runner });
    expect(calls).toBe(2);

    clearAgyQuotaCache();
    let failCalls = 0;
    const failBase = { ...base, apiKey: "beta-key", usageRunner: async () => { failCalls += 1; throw new Error("RESOURCE_EXHAUSTED (code 429)"); } };
    await expect(fetchAgyQuotaStructured(failBase)).rejects.toThrow("RESOURCE_EXHAUSTED (code 429)");
    await expect(fetchAgyQuotaStructured(failBase)).rejects.toThrow("RESOURCE_EXHAUSTED (code 429)");
    expect(failCalls).toBe(1);
    now += 500;
    await expect(fetchAgyQuotaStructured(failBase)).rejects.toThrow("RESOURCE_EXHAUSTED (code 429)");
    expect(failCalls).toBe(2);

    clearAgyQuotaCache();
    let notFoundCalls = 0;
    const notFoundBase = { ...base, apiKey: "gamma-key", usageRunner: async () => { notFoundCalls += 1; throw new AgyNotFoundError("agy"); } };
    await expect(fetchAgyQuotaStructured(notFoundBase)).rejects.toBeInstanceOf(AgyNotFoundError);
    await expect(fetchAgyQuotaStructured(notFoundBase)).rejects.toBeInstanceOf(AgyNotFoundError);
    expect(notFoundCalls).toBe(2);
  });

  test("pre-aborted signal rejects without invoking usageRunner or caching failure", async () => {
    let calls = 0;
    const base = quotaRequest({
      apiKey: "pre-aborted-key", cacheTtlMs: 0, failureCacheTtlMs: 10_000, nowMs: () => 5_000,
      usageRunner: async () => { calls += 1; return jsonUsage("Gemini"); },
    });
    const controller = new AbortController();
    controller.abort();
    const rejection = await abortRejection(fetchAgyQuotaStructured({ ...base, signal: controller.signal }));
    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).name).toBe("AbortError");
    expect(calls).toBe(0);
    const snapshot = await fetchAgyQuotaStructured(base);
    expect(calls).toBe(1);
    expect(snapshot.buckets[0].group).toBe("Gemini");
  });

  test("aborting one coalesced caller rejects it while the remaining caller resolves", async () => {
    const { promise: gate, resolve: release } = deferred();
    let calls = 0;
    const base = quotaRequest({
      apiKey: "coalesced-abort-key", cacheTtlMs: 0, failureCacheTtlMs: 10_000, nowMs: () => 6_000,
      usageRunner: async () => { calls += 1; await gate; return jsonUsage("Gemini"); },
    });
    const controller = new AbortController();
    const first = fetchAgyQuotaStructured({ ...base, signal: controller.signal });
    const second = fetchAgyQuotaStructured(base);
    controller.abort();
    const rejection = await abortRejection(first);
    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).name).toBe("AbortError");
    expect(calls).toBe(1);
    release();
    const snapshot = await second;
    expect(calls).toBe(1);
    expect(snapshot.buckets[0].group).toBe("Gemini");
  });

  test("coalesces concurrent fetches and isolates cache and last-seen keys by auth and fingerprint", async () => {
    let now = 2_000_000;
    const { promise: gate, resolve: release } = deferred();
    let coalescedCalls = 0;
    const coalescedBase = quotaRequest({
      apiKey: "alpha-key", cacheTtlMs: 5000, nowMs: () => now,
      usageRunner: async () => { coalescedCalls += 1; await gate; return jsonUsage("Gemini"); },
    });
    const p1 = fetchAgyQuotaStructured(coalescedBase);
    const p2 = fetchAgyQuotaStructured(coalescedBase);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(coalescedCalls).toBe(1);
    expect(r2).toBe(r1);

    clearAgyQuotaCache();
    let seq = 0;
    const isolatedBase = quotaRequest({ cacheTtlMs: 5000, nowMs: () => now, usageRunner: async () => jsonUsage(`Gemini #${++seq}`) });
    const authA = await fetchAgyQuotaStructured({ ...isolatedBase, apiKey: "alpha-key" });
    expect(await fetchAgyQuotaStructured({ ...isolatedBase, apiKey: "alpha-key" })).toBe(authA);
    const authB = await fetchAgyQuotaStructured({ ...isolatedBase, authMethod: "gemini-api-key", apiKey: "alpha-key" });
    const keyB = await fetchAgyQuotaStructured({ ...isolatedBase, apiKey: "beta-key" });
    expect(seq).toBe(3);
    expect(authA.buckets[0].group).toBe("Gemini #1");
    expect(authB.buckets[0].group).toBe("Gemini #2");
    expect(keyB.buckets[0].group).toBe("Gemini #3");
    const lastSeen = (authMethod: string, apiKey: string) =>
      getLastSeenAgyQuota({ authMethod, apiKey, nowMs: now, maxAgeMs: 1000 })?.snapshot;
    expect(lastSeen("oauth-personal", "alpha-key")).toBe(authA);
    expect(lastSeen("gemini-api-key", "alpha-key")).toBe(authB);
    expect(lastSeen("oauth-personal", "beta-key")).toBe(keyB);
    expect(getLastSeenAgyQuota({ authMethod: "oauth-personal", apiKeyFingerprint: "other-fp", nowMs: now, maxAgeMs: 1000 })).toBeUndefined();
  });

  test("falls back from --json to plain TSV on unsupported flag errors", async () => {
    const calls: string[][] = [];
    const usageRunner = async (args: readonly string[]) => {
      calls.push([...args]);
      if (args.includes("--json")) throw new Error("unknown flag: --json");
      return "Gemini\t5 Hour Remaining\t42\t2026-12-12T05:00:00Z\n";
    };
    const snapshot = await fetchAgyQuotaStructured({ authMethod: "oauth-personal", agyVersion: "1.6.0", cacheTtlMs: 0, nowMs: () => 1_000, usageRunner });
    expect(calls).toEqual([["usage", "--json"], ["usage"]]);
    expect(snapshot.buckets).toEqual([{ group: "Gemini", window: "5 Hour", percentRemaining: 42, resetTimeIso: "2026-12-12T05:00:00.000Z" }]);
  });

  test("parses counted and unavailable buckets into text while leaving metered buckets unchanged", async () => {
    const payload = JSON.stringify({ command: { data: { groups: [
      { name: "Gemini", buckets: [{ name: "5 Hour Remaining", remaining_fraction: 0.5, reset_time: "2026-12-12T05:00:00Z" }] },
      { name: "Claude", buckets: [{ name: "Weekly Remaining", remaining_amount: 5, reset_time: "2026-12-19T05:00:00Z" }, { name: "5 Hour Remaining" }] },
    ] } } });
    const snapshot = await fetchAgyQuotaStructured(quotaRequest({
      apiKey: "counted-key", agyVersion: "1.5.29", cacheTtlMs: 0, nowMs: () => 1_000, usageRunner: async () => payload,
    }));
    expect(snapshot.buckets).toEqual([
      { group: "Gemini", window: "5 Hour", percentRemaining: 50, resetTimeIso: "2026-12-12T05:00:00.000Z" },
    ]);
    expect(snapshot.text).toContain("## Antigravity Quota");
    expect(snapshot.text).toContain("| Gemini | 5 Hour | 50% |");
    expect(snapshot.text).toContain("| Claude | Weekly | 5 remaining |");
    expect(snapshot.text).toContain("| Claude | 5 Hour | Unavailable |");
  });

  test("renders informational-only plans and non-TSV response text as a readable quota section", async () => {
    const infoPayload = JSON.stringify({ command: { data: { groups: [
      { name: "Workspace", description: "Workspace plan includes managed model access.", buckets: [] },
    ] } } });
    const infoSnapshot = await fetchAgyQuotaStructured(quotaRequest({
      apiKey: "info-key", agyVersion: "1.5.29", cacheTtlMs: 0, nowMs: () => 2_000, usageRunner: async () => infoPayload,
    }));
    expect(infoSnapshot.buckets).toEqual([]);
    expect(infoSnapshot.text).toContain("## Antigravity Quota");
    expect(infoSnapshot.text).toContain("### Workspace");
    expect(infoSnapshot.text).toContain("Workspace plan includes managed model access.");
    expect(infoSnapshot.text).not.toContain("No Antigravity quota data available.");

    const responseSnapshot = await fetchAgyQuotaStructured(quotaRequest({
      apiKey: "response-key", agyVersion: "1.5.29", cacheTtlMs: 0, nowMs: () => 3_000,
      usageRunner: async () => JSON.stringify({ response: "Team plan: unlimited standard usage." }),
    }));
    expect(responseSnapshot.buckets).toEqual([]);
    expect(responseSnapshot.text).toContain("## Antigravity Quota");
    expect(responseSnapshot.text).toContain("Team plan: unlimited standard usage.");
  });

  test("getLastSeenAgyQuota honors maxAgeMs and evicts stale entries", async () => {
    const now = 3_000_000;
    await fetchAgyQuotaStructured({ authMethod: "oauth-personal", apiKey: "alpha-key", agyVersion: "1.6.0", usageRunner: async () => jsonUsage("Gemini"), nowMs: () => now });
    const fresh = getLastSeenAgyQuota({ authMethod: "oauth-personal", apiKey: "alpha-key", nowMs: now + 1000, maxAgeMs: 1000 });
    expect(fresh?.fetchedAtMs).toBe(now);
    expect(fresh?.ageMs).toBe(1000);
    expect(getLastSeenAgyQuota({ authMethod: "oauth-personal", apiKey: "alpha-key", nowMs: now + 1001, maxAgeMs: 1000 })).toBeUndefined();
    expect(getLastSeenAgyQuota({ authMethod: "oauth-personal", apiKey: "alpha-key", nowMs: now + 500, maxAgeMs: 1000 })).toBeUndefined();
  });
});

describe("server polish shell and push hooks", () => {
  test("searchWindowsPathForAgy deduplicates normalized PATH directories and matches PATHEXT case-insensitively", async () => {
    await withAgyBinaryTempDir("agy-win-path-dedup-", async (root) => {
      const binDir = path.join(root, "BinDir");
      fs.mkdirSync(binDir, { recursive: true });
      const statSpy = spyOn(fs, "statSync");
      const env = windowsLookupEnv(root, `${binDir}${path.delimiter}${binDir}${path.sep}${path.delimiter}${binDir.toLowerCase()}`, false, { pathext: ".exe;.cmd" });
      try {
        expect(resolveAgyBinaryDiagnostic(env, "win32")).toEqual({ path: null, error: null });
        const checkedInBin = statSpy.mock.calls.filter(([p]) => String(p).toLowerCase().startsWith(binDir.toLowerCase()));
        expect(checkedInBin.length).toBe(4);
      } finally {
        statSpy.mockRestore();
      }
    });
  });

  test("resolveAgyBinaryDiagnostic memoizes positive hits within the TTL without re-statting", async () => {
    await withAgyBinaryTempDir("agy-bin-ttl-", async (root) => {
      const binDir = path.join(root, "bin");
      fs.mkdirSync(binDir, { recursive: true });
      const exe = path.join(binDir, "agy.exe");
      fs.writeFileSync(exe, "");
      const env = windowsLookupEnv(root, binDir);
      expect(resolveAgyBinaryDiagnostic(env, "win32")).toEqual({ path: exe, error: null });
      fs.unlinkSync(exe);
      expect(resolveAgyBinaryDiagnostic(env, "win32")).toEqual({ path: exe, error: null });
      clearAgyBinaryCache();
      expect(resolveAgyBinaryDiagnostic(env, "win32")).toEqual({ path: null, error: null });
    });
  });

  test("resolveAgyBinaryDiagnostic resolves POSIX ~/.local/bin and HOMEBREW_PREFIX fallbacks with isolated cache keys", async () => {
    await withAgyBinaryTempDir("agy-bin-posix-", async (root) => {
      const homeA = path.join(root, "home-a");
      const homeAgy = path.join(homeA, ".local", "bin", "agy");
      const brewB = path.join(root, "brew-b");
      const brewAgy = path.join(brewB, "bin", "agy");
      const emptyHome = path.join(root, "empty-home");
      fs.mkdirSync(path.dirname(homeAgy), { recursive: true });
      fs.mkdirSync(path.dirname(brewAgy), { recursive: true });
      fs.mkdirSync(emptyHome, { recursive: true });
      fs.writeFileSync(homeAgy, "");
      fs.writeFileSync(brewAgy, "");
      if (process.platform !== "win32") {
        fs.chmodSync(homeAgy, 0o755);
        fs.chmodSync(brewAgy, 0o755);
      }
      expect(resolveAgyBinaryDiagnostic({ PATH: "", HOME: homeA }, "darwin")).toEqual({ path: homeAgy, error: null });
      expect(resolveAgyBinaryDiagnostic({ PATH: "", HOME: emptyHome, HOMEBREW_PREFIX: brewB }, "darwin")).toEqual({ path: brewAgy, error: null });
      expect(resolveAgyBinaryDiagnostic({ PATH: "", HOME: emptyHome, HOMEBREW_PREFIX: brewB }, "linux")).toEqual({ path: brewAgy, error: null });
      if (process.platform !== "win32") {
        const nonExecHome = path.join(root, "non-exec-home");
        const nonExecAgy = path.join(nonExecHome, ".local", "bin", "agy");
        fs.mkdirSync(path.dirname(nonExecAgy), { recursive: true });
        fs.writeFileSync(nonExecAgy, "");
        fs.chmodSync(nonExecAgy, 0o644);
        expect(resolveAgyBinaryDiagnostic({ PATH: "", HOME: nonExecHome, HOMEBREW_PREFIX: brewB }, "linux")).toEqual({ path: brewAgy, error: null });
      }
    });
  });

  test("resolveAgyBinaryDiagnostic rejects Windows .cmd shim when native agy.exe is absent", async () => {
    await withAgyBinaryTempDir("agy-bin-win-shim-", async (root) => {
      const shimDir = path.join(root, "shim");
      const emptyDir = path.join(root, "empty");
      const shimPath = path.join(shimDir, "agy.cmd");
      fs.mkdirSync(shimDir, { recursive: true });
      fs.mkdirSync(emptyDir, { recursive: true });
      fs.writeFileSync(shimPath, "@echo off\r\n");
      const diagnostic = resolveAgyBinaryDiagnostic({ PATH: shimDir, HOME: emptyDir, USERPROFILE: emptyDir, LOCALAPPDATA: emptyDir }, "win32");
      expect(diagnostic.path).toBeNull();
      expect(diagnostic.error).toContain("native agy.exe");
      expect(diagnostic.error).toContain(shimPath);
    });
  });

  test("AgyNotFoundError includes opencode service set env AGY_BIN guidance", () => {
    const message = new AgyNotFoundError("agy").message;
    expect(message).toContain("opencode service set env AGY_BIN <path>");
    expect(message).toContain("set AGY_BIN");
  });
});

// --- PBT: binary quota parsers via fetchAgyQuotaStructured with a stub usageRunner ---

let pbtBinaryRunSeq = 0;

const pbtUsageGroupGen = gen.constantFrom("Gemini", "Claude / GPT", "Other Group");
const pbtUsageWindowGen = gen.constantFrom("5 Hour Remaining", "Weekly Remaining", "Custom Remaining", "Plain Window");
const pbtStripRemainingSuffix = (value: string) => value.replace(/\s+Remaining$/i, "");

const pbtJsonUsageCaseGen = gen
  .record({
    group: pbtUsageGroupGen,
    window: pbtUsageWindowGen,
    fractionPercent: gen.int({ min: -20, max: 120 }),
    reset: gen.oneOf(gen.constant(undefined), gen.constant("2026-12-12T05:00:00Z")),
  })
  .map((c) => ({
    kind: "json" as const,
    group: c.group,
    window: c.window,
    fractionPercent: c.fractionPercent,
    reset: c.reset,
    payload: JSON.stringify({
      command: {
        data: {
          groups: [
            {
              name: c.group,
              buckets: [
                {
                  name: c.window,
                  remaining_fraction: c.fractionPercent / 100,
                  ...(c.reset !== undefined ? { reset_time: c.reset } : {}),
                },
              ],
            },
          ],
        },
      },
    }),
  }));

const pbtTsvRowGen = gen.record({
  group: pbtUsageGroupGen,
  window: pbtUsageWindowGen,
  pct: gen.int({ min: -20, max: 120 }),
  reset: gen.oneOf(gen.constant(undefined), gen.constant("2026-12-12T05:00:00Z"), gen.constant("not-a-date")),
});

const pbtTsvUsageCaseGen = gen
  .record({ rows: gen.array(pbtTsvRowGen, { minLength: 1, maxLength: 3 }) })
  .map((c) => ({
    kind: "tsv" as const,
    rows: c.rows,
    payload: `${c.rows.map((row) => `${row.group}\t${row.window}\t${row.pct}\t${row.reset ?? ""}`).join("\n")}\n`,
  }));

const pbtRawUsageCaseGen = gen.oneOf(
  gen.string({ maxLength: 48 }).map((text) => ({ kind: "raw" as const, text })),
  gen
    .constantFrom(
      "{",
      '{"command":',
      '{"response":"plain text response"}',
      '{"command":{"data":{"groups":[]}}}',
      '{"command":{"data":{"groups":[{"name":"G","buckets":[{"name":"W","remaining_fraction":"x"}]}]}}}',
      "Gemini\t5 Hour\tnope\t\n",
      "\t\t\n",
      "123",
      "",
      "not json at all",
    )
    .map((text) => ({ kind: "raw" as const, text })),
);

const pbtBinaryUsageCaseGen = gen.oneOf(pbtJsonUsageCaseGen, pbtTsvUsageCaseGen, pbtRawUsageCaseGen);

propTest(
  "fetchAgyQuotaStructured never throws unhandled parser errors on arbitrary usage output and parses valid JSON/TSV rows to finite percents in [0, 100]",
  property(pbtBinaryUsageCaseGen, async (c) => {
    const previousAgyBin = process.env.AGY_BIN;
    process.env.AGY_BIN = process.execPath;
    clearAgyBinaryCache();
    clearAgyQuotaCache();
    try {
      const payload = c.kind === "raw" ? c.text : c.payload;
      const calls: string[][] = [];
      const snapshot = await fetchAgyQuotaStructured({
        authMethod: "oauth-personal",
        apiKey: `pbt-binary-${++pbtBinaryRunSeq}`,
        agyVersion: c.kind === "tsv" ? "1.5.21" : "1.6.0",
        cacheTtlMs: 0,
        failureCacheTtlMs: 0,
        nowMs: () => FIXED_QUOTA_NOW_MS,
        usageRunner: async (args: readonly string[]) => {
          calls.push([...args]);
          return payload;
        },
      });
      expect(Array.isArray(snapshot.buckets)).toBe(true);
      for (const bucket of snapshot.buckets) {
        expect(typeof bucket.group).toBe("string");
        expect(typeof bucket.window).toBe("string");
        expect(Number.isFinite(bucket.percentRemaining)).toBe(true);
        expect(Number.isInteger(bucket.percentRemaining)).toBe(true);
        expect(bucket.percentRemaining).toBeGreaterThanOrEqual(0);
        expect(bucket.percentRemaining).toBeLessThanOrEqual(100);
      }
      if (snapshot.text !== undefined) expect(typeof snapshot.text).toBe("string");

      if (c.kind === "json") {
        const expectedPct = Math.round(Math.max(0, Math.min(1, c.fractionPercent / 100)) * 100);
        expect(calls).toEqual([["usage", "--json"]]);
        expect(snapshot.buckets).toHaveLength(1);
        expect(snapshot.buckets[0].group).toBe(c.group);
        expect(snapshot.buckets[0].group.length).toBeGreaterThan(0);
        expect(snapshot.buckets[0].window).toBe(pbtStripRemainingSuffix(c.window));
        expect(snapshot.buckets[0].percentRemaining).toBe(expectedPct);
        if (c.reset !== undefined) expect(snapshot.buckets[0].resetTimeIso).toBe(new Date(c.reset).toISOString());
        else expect(snapshot.buckets[0].resetTimeIso).toBeUndefined();
        expect(snapshot.text).toContain("## Antigravity Quota");
        expect(snapshot.text).toContain(`${expectedPct}%`);
      } else if (c.kind === "tsv") {
        expect(calls).toEqual([["usage"]]);
        expect(snapshot.buckets).toHaveLength(c.rows.length);
        c.rows.forEach((row, index) => {
          const bucket = snapshot.buckets[index];
          expect(bucket.group).toBe(row.group);
          expect(bucket.group.length).toBeGreaterThan(0);
          expect(bucket.window).toBe(pbtStripRemainingSuffix(row.window));
          expect(bucket.percentRemaining).toBe(Math.round(Math.max(0, Math.min(100, row.pct))));
          if (row.reset === "2026-12-12T05:00:00Z") expect(bucket.resetTimeIso).toBe(new Date(row.reset).toISOString());
          else expect(bucket.resetTimeIso).toBeUndefined();
        });
      }
    } finally {
      clearAgyQuotaCache();
      clearAgyBinaryCache();
      if (previousAgyBin === undefined) delete process.env.AGY_BIN;
      else process.env.AGY_BIN = previousAgyBin;
    }
  }).example([
    {
      kind: "json",
      group: "Gemini",
      window: "5 Hour Remaining",
      fractionPercent: 75,
      reset: "2026-12-12T05:00:00Z",
      payload:
        '{"command":{"data":{"groups":[{"name":"Gemini","buckets":[{"name":"5 Hour Remaining","remaining_fraction":0.75,"reset_time":"2026-12-12T05:00:00Z"}]}]}}}',
    },
  ]),
);

describe("core performance and classification regressions", () => {
  test("extractTrailingUserMessages scans trailing non-system user messages and skips interspersed systems", () => {
    const sys1 = { role: "system", content: "s1" };
    const u1 = { role: "user", content: "u1" };
    const u2 = { role: "user", content: "u2" };
    const a1 = { role: "assistant", content: "a1" };
    const allUsers = extractTrailingUserMessages([sys1, u1, { role: "system", content: "s2" }, u2]);
    expect(allUsers).toEqual([u1, u2]);
    expect(allUsers[0]).toBe(u1);
    expect(allUsers[1]).toBe(u2);
    expect(extractTrailingUserMessages([u1, a1, { role: "system", content: "s3" }, u2, sys1])).toEqual([u2]);
    expect(extractTrailingUserMessages([u1, a1, sys1])).toEqual([]);
    expect(extractTrailingUserMessages([])).toEqual([]);
  });

  test("flagAcpToolErrors and sanitizeForAcpModel preserve identities when unchanged and copy-on-write when changed", () => {
    const textPart = { type: "text", text: "plain" };
    const unchangedMsg = { role: "user", content: [textPart] };
    const messages = [unchangedMsg];
    flagAcpToolErrors(messages);
    sanitizeForAcpModel(messages);
    expect(messages[0]).toBe(unchangedMsg);
    expect(messages[0].content).toBe(unchangedMsg.content);
    expect(messages[0].content[0]).toBe(textPart);

    const sibling = { type: "text", text: "keep" };
    const errorPart = {
      type: "tool-result",
      toolCallId: "tc_1",
      toolName: "read",
      result: { type: "error", value: { error: { type: "failed" } } },
    };
    const flaggedMsg = { role: "assistant", content: [sibling, errorPart] };
    const flaggedMessages = [flaggedMsg];
    flagAcpToolErrors(flaggedMessages);
    expect(flaggedMessages[0]).not.toBe(flaggedMsg);
    expect(flaggedMessages[0].content).not.toBe(flaggedMsg.content);
    expect(flaggedMessages[0].content[0]).toBe(sibling);
    expect(flaggedMessages[0].content[1]).not.toBe(errorPart);
    expect(flaggedMessages[0].content[1].providerMetadata["agy-client"]).toEqual({ toolError: true, toolAborted: false });
    expect(errorPart.providerMetadata).toBeUndefined();
    expect(flaggedMsg.content[1]).toBe(errorPart);

    const onceFlagged = flaggedMessages[0];
    flagAcpToolErrors(flaggedMessages);
    expect(flaggedMessages[0]).toBe(onceFlagged);
    expect(flaggedMessages[0].content).toBe(onceFlagged.content);

    const keepPart = { type: "text", text: "before" };
    const filePart = { type: "file", mediaType: "image/png", data: "abc" };
    const compactionPart = { type: "compaction", strategy: "summary", text: "old summary" };
    const sanitizeMsg = { role: "assistant", content: [keepPart, filePart, compactionPart] };
    const originalContent = sanitizeMsg.content;
    const sanitizeMessages = [sanitizeMsg];
    sanitizeForAcpModel(sanitizeMessages);
    expect(sanitizeMessages[0]).not.toBe(sanitizeMsg);
    expect(sanitizeMessages[0].content).not.toBe(originalContent);
    expect(sanitizeMsg.content).toBe(originalContent);
    expect(sanitizeMessages[0].content[0]).toBe(keepPart);
    expect(sanitizeMessages[0].content[1]).toBe(filePart);
    expect(sanitizeMessages[0].content[2]).toEqual({ type: "text", text: "[Prior conversation summary]\nold summary" });
    expect(originalContent[2]).toBe(compactionPart);
  });

  test("toUpstreamApiCallError classifies ACP -32002 as a non-retryable 404 invalid request", () => {
    const err = Object.assign(new Error("session not found"), { acpCode: -32002 });
    const out = toUpstreamApiCallError(err);
    expect(APICallError.isInstance(out)).toBe(true);
    expect(out.statusCode).toBe(404);
    expect(out.isRetryable).toBe(false);
    expect(out.responseBody).toContain("invalid_request_error");
  });

  test("resolveAgyBinaryDiagnosticAsync probes PATH candidates in parallel and keeps priority order", async () => {
    await withTempDir("agy-bin-async-parallel-", async (root) => {
      clearAgyBinaryCache();
      const dir1 = path.join(root, "one");
      const dir2 = path.join(root, "two");
      const empty = path.join(root, "empty");
      fs.mkdirSync(dir1);
      fs.mkdirSync(dir2);
      fs.mkdirSync(empty);
      const exe2 = path.join(dir2, "agy.exe");
      const firstPath = path.join(dir1, "agy.exe");
      fs.writeFileSync(exe2, "");
      const env: NodeJS.ProcessEnv = {
        PATH: `${dir1}${path.delimiter}${dir2}`,
        PATHEXT: ".EXE;.CMD",
        LOCALAPPDATA: empty,
        USERPROFILE: empty,
        HOME: empty,
      };
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
      const realStat = fs.promises.stat.bind(fs.promises);
      const started = new Set<string>();
      const statSpy = spyOn(fs.promises, "stat").mockImplementation(((p: fs.PathLike, opts?: any) => {
        const s = String(p);
        if (s === firstPath || s === exe2) started.add(s);
        if (s === firstPath) return firstGate.then(() => realStat(p, opts));
        return realStat(p, opts);
      }) as typeof fs.promises.stat);
      try {
        const lookup = resolveAgyBinaryDiagnosticAsync(env, "win32");
        const deadline = Date.now() + 500;
        while ((!started.has(firstPath) || !started.has(exe2)) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        expect(started.has(firstPath)).toBe(true);
        expect(started.has(exe2)).toBe(true);
        releaseFirst();
        await expect(lookup).resolves.toEqual({ path: exe2, error: null });

        fs.writeFileSync(firstPath, "");
        clearAgyBinaryCache();
        await expect(resolveAgyBinaryDiagnosticAsync(env, "win32")).resolves.toEqual({ path: firstPath, error: null });
      } finally {
        releaseFirst();
        statSpy.mockRestore();
        clearAgyBinaryCache();
      }
    });
  });

  test("findSafeSyncBoundary and capHistoryWindowAtToolBoundary preserve multi-group balance parity", () => {
    const prompt: any[] = [
      { role: "user", content: [{ type: "text", text: "u1" }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "t1", toolName: "read", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "t1", toolName: "read", output: { type: "text", value: "ok" } }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "t2", toolName: "read", input: {} }] },
      { role: "user", content: [{ type: "text", text: "u2" }] },
    ];
    const groups = fingerprintPromptGroups(prompt);
    const saved = groups.map(({ hash, role }) => ({ hash, role }));
    expect(findSafeSyncBoundary(prompt, saved, { groups })).toEqual({
      start: groups[2].end,
      matchedGroups: 3,
      history: saved.slice(0, 3),
    });
    expect(findSafeSyncBoundary(prompt, saved, { includeFinalUserGroup: true, groups })).toEqual({
      start: groups[2].end,
      matchedGroups: 3,
      history: saved.slice(0, 3),
    });
    const fullWin = buildHistoryCheckpointWindow(prompt, { groups });
    const capped = capHistoryWindowAtToolBoundary(prompt, fullWin, { groups });
    expect(capped.checkpoints).toEqual(saved.slice(0, 3));
  });

  test("getLastSeenAgyQuotaAsync resolves binary without sync call and quota caches stay bounded at 16", async () => {
    clearAgyQuotaCache();
    let now = 5_000;
    const tsv = (label: string) => `${label}\t5 Hour Remaining\t80\t2026-12-12T05:00:00Z\n`;
    const request = quotaRequest({ authMethod: "gemini-api-key", agyVersion: "1.5.0", nowMs: () => now });
    for (let i = 0; i < 20; i++) {
      now += 10;
      await fetchAgyQuotaStructured({ ...request, apiKey: `key-${i}`, usageRunner: async () => tsv(`G${i}`) });
    }
    const lastSeen = (apiKey: string) => getLastSeenAgyQuotaAsync({ authMethod: "gemini-api-key", apiKey, nowMs: now, maxAgeMs: 60_000 });
    const oldest = await lastSeen("key-0");
    const newest = await lastSeen("key-19");
    expect(oldest).toBeUndefined();
    expect(newest?.snapshot.buckets[0]?.group).toBe("G19");

    let refetchedOldest = false;
    await fetchAgyQuotaStructured({ ...request, apiKey: "key-0", usageRunner: async () => { refetchedOldest = true; return tsv("G0-fresh"); } });
    expect(refetchedOldest).toBe(true);

    for (let i = 0; i < 20; i++) {
      await expect(fetchAgyQuotaStructured({ ...request, apiKey: `fail-${i}`, usageRunner: async () => { throw new Error(`err-${i}`); } })).rejects.toThrow(`err-${i}`);
    }
    await expect(fetchAgyQuotaStructured({ ...request, apiKey: "fail-0", usageRunner: async () => { throw new Error("err-0-fresh"); } })).rejects.toThrow("err-0-fresh");

    const explicit = await getLastSeenAgyQuotaAsync({ binary: "missing-binary-for-test", authMethod: "gemini-api-key", apiKey: "key-19", nowMs: now, maxAgeMs: 60_000 });
    expect(explicit).toBeUndefined();

    const syncSpy = spyOn(fs, "statSync");
    try {
      const hit = await lastSeen("key-19");
      expect(hit?.snapshot.buckets[0]?.group).toBe("G19");
      expect(syncSpy).not.toHaveBeenCalled();
    } finally {
      syncSpy.mockRestore();
      clearAgyQuotaCache();
    }
  });
});

describe("isAcpStreamApiErrorNotice", () => {
  const rateLimitLine = "⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).";

  test("matches genuine notices at turn start and outside open visible text blocks", () => {
    expect(isAcpStreamApiErrorNotice(rateLimitLine, { hasStreamedContent: false, hasVisibleTextInOpenBlock: false })).toBe(true);
    expect(isAcpStreamApiErrorNotice(rateLimitLine, { hasStreamedContent: true, hasVisibleTextInOpenBlock: false })).toBe(true);
    expect(isAcpStreamApiErrorNotice("⚠ 5-hour usage limit reached", { hasStreamedContent: true, hasVisibleTextInOpenBlock: false })).toBe(true);
    expect(isAcpStreamApiErrorNotice("⚠ Account disabled in this account for violation of Terms of Service", { hasStreamedContent: true, hasVisibleTextInOpenBlock: false })).toBe(true);
  });

  test("rejects inline code spans, fenced quotes, prose quotes, and trailing backticks", () => {
    expect(isAcpStreamApiErrorNotice(`${rateLimitLine}\``, { hasStreamedContent: true, hasVisibleTextInOpenBlock: true })).toBe(false);
    expect(isAcpStreamApiErrorNotice(rateLimitLine, { hasStreamedContent: true, hasVisibleTextInOpenBlock: true })).toBe(false);
    expect(isAcpStreamApiErrorNotice(`${rateLimitLine}\``, { hasStreamedContent: true, hasVisibleTextInOpenBlock: false })).toBe(false);
    expect(isAcpStreamApiErrorNotice(`${rateLimitLine}\`  \n`, { hasStreamedContent: false, hasVisibleTextInOpenBlock: false })).toBe(false);
    expect(isAcpStreamApiErrorNotice("", { hasStreamedContent: false, hasVisibleTextInOpenBlock: false })).toBe(false);
  });
});

describe("bridges perf and parity regressions", () => {
  test("classifies NON_RETRYABLE_QUOTA_EXCEEDED as quota failure and allowance bucket", () => {
    expect(isQuotaFailureError("NON_RETRYABLE_QUOTA_EXCEEDED")).toBe(true);
    expect(isQuotaFailureError("upstream error: non_retryable_quota_exceeded")).toBe(true);
    expect(classifyQuotaError("NON_RETRYABLE_QUOTA_EXCEEDED")).toEqual({ kind: "allowance" });
    expect(classifyQuotaError("NON_RETRYABLE_QUOTA_EXCEEDED: retry in 10s")).toEqual({
      kind: "allowance",
      retrySeconds: 10,
    });
  });

  test("buildThinPromptBlocks caps oversized running subagent background results and prepends banner in one pass", () => {
    const body = `${"x".repeat(40_000)}\n\nBackground work still running:\n- shell: pytest\n`;
    const raw = `<background-result kind="subagent" sessionID="ses_child_1" state="running">${body}</background-result>`;
    const blocks = buildThinPromptBlocks([{ role: "user", content: [{ type: "text", text: raw }] }]);
    expect(blocks).toHaveLength(1);
    const out = (blocks[0] as { type: "text"; text: string }).text;
    const expected = annotateRunningSubagentResults(capSubagentBackgroundResults(raw));
    expect(out).toBe(expected);
    expect(out).toContain("[STATUS: STILL RUNNING: Subagent ses_child_1");
    expect(out).toContain("[truncated to 32768 bytes; full output remains in OpenCode child session ses_child_1]");
  });

  test("buildPlainTextHandoffBlock delta mode preserves single-entry truncation and falls back to marker for non-first single suffix", () => {
    const single = [{ role: "user", content: [{ type: "text", text: "a".repeat(500) }] }];
    const singleBlock = buildPlainTextHandoffBlock(single, { mode: "delta", maxChars: 220 }) as { text: string };
    expect(singleBlock.text).not.toContain("earlier external turns omitted");
    expect(singleBlock.text.length).toBeLessThanOrEqual(220);

    const multi = [
      { role: "user", content: [{ type: "text", text: "first turn context" }] },
      { role: "user", content: [{ type: "text", text: "b".repeat(500) }] },
    ];
    const multiBlock = buildPlainTextHandoffBlock(multi, { mode: "delta", maxChars: 280 }) as { text: string };
    expect(multiBlock.text).toContain("earlier external turns omitted");
  });
});

describe("acp core and binary regression fixes", () => {
  test("AcpProcess authenticate resolves process env under partial overlay and honors explicit gemini-api-key", async () => {
    const script = `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "authenticate") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { methodId: msg.params.methodId } }) + "\\n");
    }
  }
});
`;
    const savedKey = process.env.GEMINI_API_KEY;
    const savedMethod = process.env.ANTIGRAVITY_ACP_AUTH_METHOD;
    let proc: AcpProcess | undefined;
    try {
      process.env.GEMINI_API_KEY = "process-key";
      process.env.ANTIGRAVITY_ACP_AUTH_METHOD = "gemini-api-key";
      proc = new AcpProcess({ command: process.execPath, args: ["-e", script], env: { OPENCODE_SESSION_ID: "partial-overlay" } });
      expect(await proc.authenticate()).toEqual({ methodId: "gemini-api-key" });
      expect(await proc.authenticateIfConfigured()).toBe(true);
      expect(await proc.authenticate("gemini-api-key")).toEqual({ methodId: "gemini-api-key" });
    } finally {
      await proc?.dispose(0);
      if (savedKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = savedKey;
      if (savedMethod === undefined) delete process.env.ANTIGRAVITY_ACP_AUTH_METHOD;
      else process.env.ANTIGRAVITY_ACP_AUTH_METHOD = savedMethod;
    }
  });

  test("buildAgySpawnEnv resolves auth method from merged env overrides", () => {
    const cases = [
      {
        name: "override enables gemini-api-key and keeps overlay key",
        source: { ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-personal", GEMINI_API_KEY: "source-key" },
        overrides: { ANTIGRAVITY_ACP_AUTH_METHOD: "gemini-api-key", GEMINI_API_KEY: "overlay-key" },
        platform: "linux" as const,
        expectedKey: "overlay-key",
      },
      {
        name: "override selects oauth-personal and strips source key",
        source: { ANTIGRAVITY_ACP_AUTH_METHOD: "gemini-api-key", GEMINI_API_KEY: "source-key" },
        overrides: { ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-personal" },
        platform: "linux" as const,
        expectedKey: undefined,
      },
      {
        name: "win32 override strips lowercase key",
        source: { ANTIGRAVITY_ACP_AUTH_METHOD: "gemini-api-key", gemini_api_key: "source-key" },
        overrides: { ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-personal" },
        platform: "win32" as const,
        expectedKey: undefined,
      },
    ];
    for (const c of cases) {
      const env = buildAgySpawnEnv(c.source, c.platform, undefined, undefined, c.overrides);
      expect({ name: c.name, key: env.GEMINI_API_KEY ?? env.gemini_api_key }).toEqual({ name: c.name, key: c.expectedKey });
    }
  });

  test("normalizeQuotaWindow anchors 5h matching against larger numbers", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["5 Hour Remaining", "5h"],
      ["5h", "5h"],
      ["five hour Remaining", "5h"],
      ["15 hours Remaining", "15 hours"],
      ["15h", "15h"],
      ["Weekly", "Weekly"],
    ];
    for (const [input, expected] of cases) expect({ input, window: normalizeQuotaWindow(input) }).toEqual({ input, window: expected });
  });
});

describe("binary quota cache generation guards", () => {
  useProcessExecPathAgyBin();

  test("clearAgyQuotaCache detaches in-flight fetches so new callers start fresh", async () => {
    await resolveAgyBinaryAsync();
    const base = quotaRequest({ apiKey: "gen-key", cacheTtlMs: 60_000, failureCacheTtlMs: 60_000, nowMs: () => 4_000_000 });
    const gate = deferred();
    const started = deferred();
    const stale = fetchAgyQuotaStructured({ ...base, usageRunner: async () => { started.resolve(); await gate.promise; return jsonUsage("Stale"); } });
    await started.promise;
    clearAgyQuotaCache();
    let freshCalls = 0;
    const fresh = fetchAgyQuotaStructured({ ...base, usageRunner: async () => { freshCalls += 1; return jsonUsage("Fresh"); } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    gate.resolve();
    const [staleSnap, freshSnap] = await Promise.all([stale, fresh]);
    expect(freshCalls).toBe(1);
    expect(staleSnap.buckets[0]?.group).toBe("Stale");
    expect(freshSnap.buckets[0]?.group).toBe("Fresh");
  });

  test("stale success and failure completions do not repopulate cleared quota caches", async () => {
    await resolveAgyBinaryAsync();
    const base = quotaRequest({ cacheTtlMs: 60_000, failureCacheTtlMs: 60_000, nowMs: () => 5_000_000 });
    const successGate = deferred();
    const successStarted = deferred();
    const staleSuccess = fetchAgyQuotaStructured({ ...base, apiKey: "stale-success", usageRunner: async () => { successStarted.resolve(); await successGate.promise; return jsonUsage("StaleSuccess"); } });
    await successStarted.promise;
    clearAgyQuotaCache();
    successGate.resolve();
    expect((await staleSuccess).buckets[0]?.group).toBe("StaleSuccess");
    expect(getLastSeenAgyQuota({ authMethod: "oauth-personal", apiKey: "stale-success", nowMs: 5_000_000, maxAgeMs: 60_000 })).toBeUndefined();
    let freshSuccessCalls = 0;
    const freshSuccess = await fetchAgyQuotaStructured({ ...base, apiKey: "stale-success", usageRunner: async () => { freshSuccessCalls += 1; return jsonUsage("FreshSuccess"); } });
    expect(freshSuccessCalls).toBe(1);
    expect(freshSuccess.buckets[0]?.group).toBe("FreshSuccess");

    clearAgyQuotaCache();
    const failGate = deferred();
    const failStarted = deferred();
    const staleFail = fetchAgyQuotaStructured({ ...base, apiKey: "stale-fail", usageRunner: async () => { failStarted.resolve(); await failGate.promise; throw new Error("stale failure"); } });
    await failStarted.promise;
    clearAgyQuotaCache();
    failGate.resolve();
    await expect(staleFail).rejects.toThrow("stale failure");
    expect(getLastSeenAgyQuota({ authMethod: "oauth-personal", apiKey: "stale-fail", nowMs: 5_000_000, maxAgeMs: 60_000 })).toBeUndefined();
    let freshFailCalls = 0;
    await expect(fetchAgyQuotaStructured({ ...base, apiKey: "stale-fail", usageRunner: async () => { freshFailCalls += 1; throw new Error("fresh failure"); } })).rejects.toThrow("fresh failure");
    expect(freshFailCalls).toBe(1);
  });
});

describe("session-tools secret key scrubbing and code mode summary hardening", () => {
  const githubSecret = `ghp_${"a".repeat(16)}`;
  const skSecret = `sk-proj-${"b".repeat(16)}`;

  test("object keys are scrubbed in serializeCappedToolInput and scrubUnknownValueBounded without mutating input", () => {
    const parseJsonObject = (text: string): Record<string, unknown> => {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("expected JSON object");
      return parsed as Record<string, unknown>;
    };
    const input = { first: 1, [githubSecret]: "value", nested: { [githubSecret]: [{ [githubSecret]: githubSecret }, "tail"] } };
    const before = JSON.stringify(input);
    const expected = { first: 1, "[REDACTED]": "value", nested: { "[REDACTED]": [{ "[REDACTED]": "[REDACTED]" }, "tail"] } };
    const runners: ReadonlyArray<readonly [string, (value: unknown) => unknown]> = [
      ["serializeCappedToolInput", (value) => parseJsonObject(serializeCappedToolInput(value))],
      ["scrubUnknownValueBounded", scrubUnknownValueBounded],
    ];
    for (const [name, run] of runners) {
      const out = run(input) as Record<string, unknown>;
      expect({ name, out }).toEqual({ name, out: expected });
      expect({ name, keys: Object.keys(out) }).toEqual({ name, keys: ["first", "[REDACTED]", "nested"] });
      expect(JSON.stringify(input)).toBe(before);
    }
  });

  test("normalizeToolInput treats Object prototype property names as unknown display names", () => {
    const cases: ReadonlyArray<readonly [string, Record<string, unknown>, Record<string, unknown>]> = [
      ["constructor", { a: 1 }, { a: 1 }],
      ["toString", { a: 1 }, { a: 1 }],
      ["__proto__", { a: 1 }, { a: 1 }],
      ["constructor", { Path: "src/app.ts", CommandLine: "echo hi", IsDaemon: true }, { path: "src/app.ts", command: "echo hi", IsDaemon: true }],
    ];
    for (const [displayName, raw, expected] of cases) {
      const before = JSON.stringify(raw);
      expect({ displayName, out: normalizeToolInput(raw, displayName) }).toEqual({ displayName, out: expected });
      expect(JSON.stringify(raw)).toBe(before);
    }
  });

  test("deriveCodeModeSummary scrubs and caps call-derived and comment summaries", () => {
    const longName = "tool_".repeat(30);
    const cases: ReadonlyArray<readonly [string, string | undefined]> = [
      [`// ${githubSecret} ${"c".repeat(150)}`, `[REDACTED] ${"c".repeat(109)}`],
      [`tools["${skSecret}"]()`, "[REDACTED]"],
      [`tools["${longName}"]()`, longName.slice(0, 120)],
      ["tools.read(); tools.grep()", "read + grep"],
      [`tools.read(); tools["${skSecret}"]()`, "read + [REDACTED]"],
    ];
    for (const [code, expected] of cases) {
      const summary = deriveCodeModeSummary(code);
      expect({ code, summary }).toEqual({ code, summary: expected });
      if (summary !== undefined) expect(summary.length).toBeLessThanOrEqual(120);
    }
    expect(deriveToolTitle({ sessionUpdate: "tool_call", rawInput: { code: `tools["${skSecret}"]()` } }, "execute", true)).toBe("[REDACTED]");
  });
});

describe("upstream error and data URL regressions (B16/B17/B18)", () => {
  test("toUpstreamApiCallError scrubs existing APICallError message and responseBody while preserving clean non-retryable identity", () => {
    const secret = `sk-proj-${"z".repeat(16)}`;
    for (const retryable of [false, true]) {
      const input = new APICallError({
        message: `upstream failure ${secret}`,
        url: "https://upstream.example/v1/chat",
        requestBodyValues: { model: "test-model" },
        statusCode: retryable ? 200 : 429,
        responseHeaders: { "x-test": "1" },
        responseBody: `body ${secret}`,
        isRetryable: retryable,
        data: { detail: "preserved" },
      });
      const out = toUpstreamApiCallError(input);
      expect({
        retryable,
        isApiCallError: APICallError.isInstance(out),
        statusCode: out.statusCode,
        isRetryable: out.isRetryable,
        hasSecretInMessage: out.message.includes(secret),
        hasSecretInBody: (out.responseBody ?? "").includes(secret),
        sameInstance: out === input,
        causeIsInput: out.cause === input,
        url: out.url,
        requestBodyValues: out.requestBodyValues,
        responseHeaders: out.responseHeaders,
        data: out.data,
      }).toEqual({
        retryable,
        isApiCallError: true,
        statusCode: retryable ? 500 : 429,
        isRetryable: false,
        hasSecretInMessage: false,
        hasSecretInBody: false,
        sameInstance: false,
        causeIsInput: true,
        url: "https://upstream.example/v1/chat",
        requestBodyValues: { model: "test-model" },
        responseHeaders: { "x-test": "1" },
        data: { detail: "preserved" },
      });
    }
    const clean = new APICallError({
      message: "clean non-retryable failure",
      url: "acp://agy",
      requestBodyValues: {},
      statusCode: 400,
      isRetryable: false,
    });
    expect(toUpstreamApiCallError(clean)).toBe(clean);
  });

  test("toUpstreamApiCallError classifies token-rate overflows, allowance retryAfter, and missing API keys", () => {
    const responseErrorCode = (error: APICallError): unknown => {
      const parsed: unknown = JSON.parse(error.responseBody ?? "{}");
      if (!parsed || typeof parsed !== "object" || !("error" in parsed)) return undefined;
      const bodyError = parsed.error;
      return bodyError && typeof bodyError === "object" && "code" in bodyError ? bodyError.code : undefined;
    };
    const messageCases: ReadonlyArray<readonly [string, number, string]> = [
      ["RESOURCE_EXHAUSTED (code 429): too many tokens per minute", 429, "rate_limit_exceeded"],
      ["RESOURCE_EXHAUSTED (code 429): too many tokens per second", 429, "rate_limit_exceeded"],
      ["RESOURCE_EXHAUSTED: too many tokens per hour", 429, "rate_limit_exceeded"],
      ["too many tokens per day, please wait", 429, "rate_limit_exceeded"],
      ["too many tokens per minute", 429, "rate_limit_exceeded"],
      ["GEMINI_API_KEY is missing", 401, "authentication_error"],
      ["API key is not set", 401, "authentication_error"],
      ["API key required", 401, "authentication_error"],
      ["Missing required API key", 401, "authentication_error"],
    ];
    for (const [message, statusCode, errorCode] of messageCases) {
      const out = toUpstreamApiCallError(new Error(message));
      expect({ message, statusCode: out.statusCode, errorCode: responseErrorCode(out) }).toEqual({ message, statusCode, errorCode });
    }
    const structuredCases: ReadonlyArray<readonly [string, number, number, string]> = [
      ["Too many requests", 7200, 429, "insufficient_quota"],
      ["upstream temporary failure", 300, 429, "insufficient_quota"],
      ["Too many requests", 299, 429, "rate_limit_exceeded"],
    ];
    for (const [message, retryAfterSeconds, statusCode, errorCode] of structuredCases) {
      const out = toUpstreamApiCallError(Object.assign(new Error(message), { acpData: { statusCode: 429, retryAfterSeconds } }));
      expect({
        message,
        retryAfterSeconds,
        statusCode: out.statusCode,
        errorCode: responseErrorCode(out),
        retryAfter: out.responseHeaders?.["retry-after"],
      }).toEqual({ message, retryAfterSeconds, statusCode, errorCode, retryAfter: String(retryAfterSeconds) });
    }
  });

  test("buildThinPromptBlocks decodes parameterized and bare-media base64 data URLs", () => {
    const textCases: ReadonlyArray<readonly [string, string]> = [
      ["hello.txt", "data:text/plain;charset=utf-8;base64,SGVsbG8="],
      ["bare.txt", "data:;base64,SGVsbG8="],
      ["upper.txt", "data:text/plain;charset=utf-8;BASE64,SGVsbG8="],
    ];
    for (const [filename, data] of textCases) {
      const blocks = buildThinPromptBlocks([{ role: "user", content: [{ type: "file", mediaType: "text/plain", filename, data }] }]);
      expect({ filename, data, blocks }).toEqual({
        filename,
        data,
        blocks: [{ type: "resource", resource: { uri: `file:///${filename}`, mimeType: "text/plain", text: "Hello" } }],
      });
    }
    const mediaCases: ReadonlyArray<readonly [string, string, string, { readonly audio?: boolean }, unknown]> = [
      ["file.png", "image/png", "data:image/png;name=clip.png;base64,QUJDRA==", {}, { type: "image", data: "QUJDRA==", mimeType: "image/png" }],
      ["file.png", "image/png", "data:image/png;charset=utf-8;BASE64,QUJDRA==", {}, { type: "image", data: "QUJDRA==", mimeType: "image/png" }],
      ["clip.mp3", "audio/mpeg", "data:audio/mpeg;charset=utf-8;base64,QUJDRA==", { audio: true }, { type: "audio", data: "QUJDRA==", mimeType: "audio/mpeg" }],
      ["doc.pdf", "application/pdf", "data:application/pdf;name=doc.pdf;base64,QUJDRA==", {}, { type: "resource", resource: { uri: "file:///doc.pdf", mimeType: "application/pdf", blob: "QUJDRA==" } }],
    ];
    for (const [filename, mediaType, data, options, expected] of mediaCases) {
      const blocks = buildThinPromptBlocks([{ role: "user", content: [{ type: "file", mediaType, filename, data }] }], options);
      expect({ filename, mediaType, data, blocks }).toEqual({ filename, mediaType, data, blocks: [expected] });
    }
  });
});

describe("AcpProcess closeSession failure signal", () => {
  test("returns false when session/close rejects or times out and returns the result on success", async () => {
    const script = `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method !== "session/close") continue;
    if (msg.params.sessionId === "hang") continue;
    const reply = msg.params.sessionId === "fail"
      ? { jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "close failed" } }
      : { jsonrpc: "2.0", id: msg.id, result: { closed: msg.params.sessionId } };
    process.stdout.write(JSON.stringify(reply) + "\\n");
  }
});
`;
    const proc = new AcpProcess({ command: process.execPath, args: ["-e", script] });
    try {
      await expect(proc.closeSession("fail", 500)).resolves.toBe(false);
      await expect(proc.closeSession("hang", 50)).resolves.toBe(false);
      await expect(proc.closeSession("ok", 500)).resolves.toEqual({ closed: "ok" });
    } finally {
      await proc.dispose(0);
    }
  });
});

describe("B5 and B15 acp/binary regressions", () => {
  const snapshotEnv = (keys: readonly string[]) => {
    const saved = keys.map((key) => [key, process.env[key]] as const);
    return () => {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    };
  };

  const acpSecretCases = [
    { name: "process env fallback", source: "process" as const, apiKey: undefined },
    { name: "options env overlay fallback", source: "overlay" as const, apiKey: undefined },
    { name: "explicit apiKey with GOOGLE_API_KEY fallback", source: "process" as const, apiKey: "explicit-acp-secret-12345" },
  ];
  test.each(acpSecretCases)("AcpProcess scrubs env-fallback API keys ($name)", async (c) => {
    const restore = snapshotEnv(["GEMINI_API_KEY", "GOOGLE_API_KEY"]);
    const geminiKey = `gemini-fallback-secret-${c.source}-12345`;
    const googleKey = `google-fallback-secret-${c.source}-67890`;
    const expectedSecrets = [c.apiKey ?? geminiKey, googleKey];
    const script = `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "echo") {
      const keys = [process.env.GEMINI_API_KEY, process.env.GOOGLE_API_KEY].join(" ");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "echo " + keys, data: { leaked: keys } } }) + "\\n");
    } else if (msg.method === "crash") {
      process.stderr.write("stderr " + process.env.GEMINI_API_KEY + " " + process.env.GOOGLE_API_KEY + "\\n");
      process.exit(1);
    }
  }
});
`;
    let exitTail: string | undefined;
    let proc: AcpProcess | undefined;
    try {
      if (c.source === "process") {
        process.env.GEMINI_API_KEY = geminiKey;
        process.env.GOOGLE_API_KEY = googleKey;
      } else {
        delete process.env.GEMINI_API_KEY;
        delete process.env.GOOGLE_API_KEY;
      }
      proc = new AcpProcess({
        command: process.execPath,
        args: ["-e", script],
        authMethod: "gemini-api-key",
        ...(c.apiKey === undefined ? {} : { apiKey: c.apiKey }),
        env: c.source === "process" ? {} : { GEMINI_API_KEY: geminiKey, GOOGLE_API_KEY: googleKey },
        onExit: (_code, _signal, tail) => {
          exitTail = tail;
        },
      });
      const rpcErr = await proc.request("echo", {}, 3000).then(() => undefined, (err: unknown) => err);
      expect(rpcErr).toBeInstanceOf(Error);
      for (const secret of expectedSecrets) {
        expect((rpcErr as Error).message).not.toContain(secret);
        expect(JSON.stringify((rpcErr as { readonly acpData?: unknown }).acpData)).not.toContain(secret);
      }
      const crashErr = await proc.request("crash", {}, 3000).then(() => undefined, (err: unknown) => err);
      expect(crashErr).toBeInstanceOf(Error);
      for (const secret of expectedSecrets) expect((crashErr as Error).message).not.toContain(secret);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(exitTail).toBeDefined();
      for (const secret of expectedSecrets) expect(exitTail).not.toContain(secret);
      expect(exitTail).toContain("[REDACTED]");
    } finally {
      await proc?.dispose(0);
      restore();
    }
  });

  const quotaSecretCases = [
    { name: "process env GEMINI_API_KEY fallback", apiKey: undefined, envKeys: ["GEMINI_API_KEY"] as const },
    { name: "process env GOOGLE_API_KEY fallback", apiKey: undefined, envKeys: ["GOOGLE_API_KEY"] as const },
    { name: "explicit apiKey with GOOGLE_API_KEY fallback", apiKey: "explicit-quota-secret-12345", envKeys: ["GOOGLE_API_KEY"] as const },
  ];
  test.each(quotaSecretCases)("fetchAgyQuotaStructured scrubs env-fallback API keys in quota errors and stdout ($name)", async (c) => {
    const restore = snapshotEnv(["GEMINI_API_KEY", "GOOGLE_API_KEY", "AGY_BIN"]);
    const geminiKey = "gemini-quota-fallback-secret-12345";
    const googleKey = "google-quota-fallback-secret-67890";
    const secrets = [...(c.apiKey === undefined ? [] : [c.apiKey]), ...c.envKeys.map((key) => (key === "GEMINI_API_KEY" ? geminiKey : googleKey))];
    try {
      delete process.env.GEMINI_API_KEY;
      delete process.env.GOOGLE_API_KEY;
      process.env.AGY_BIN = process.execPath;
      for (const key of c.envKeys) process.env[key] = key === "GEMINI_API_KEY" ? geminiKey : googleKey;
      clearAgyBinaryCache();
      clearAgyQuotaCache();
      await withTempDir("agy-quota-secret-", async (dir) => {
        const usagePath = path.join(dir, "usage");
        const options = {
          authMethod: "gemini-api-key",
          ...(c.apiKey === undefined ? {} : { apiKey: c.apiKey }),
          cwd: dir,
          agyVersion: "1.6.0",
          cacheTtlMs: 0,
          failureCacheTtlMs: 0,
          nowMs: () => 1_000_000,
        };
        fs.writeFileSync(usagePath, `process.stderr.write("quota failure " + (process.env.GEMINI_API_KEY || "") + " " + (process.env.GOOGLE_API_KEY || "") + "\\n");\nprocess.exit(1);\n`);
        const error = await fetchAgyQuotaStructured(options).then(() => undefined, (err: unknown) => err);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain("exited with code 1");
        for (const secret of secrets) expect((error as Error).message).not.toContain(secret);

        fs.writeFileSync(usagePath, `process.stdout.write(JSON.stringify({ command: { data: { groups: [{ name: "Workspace", description: "quota leak " + (process.env.GEMINI_API_KEY || "") + " " + (process.env.GOOGLE_API_KEY || ""), buckets: [] }] } } }));\n`);
        const snapshot = await fetchAgyQuotaStructured({ ...options, nowMs: () => 2_000_000 });
        expect(snapshot.text).toBeDefined();
        for (const secret of secrets) expect(snapshot.text).not.toContain(secret);
        expect(snapshot.text).toContain("[REDACTED]");
      });
    } finally {
      clearAgyQuotaCache();
      clearAgyBinaryCache();
      restore();
    }
  });

  test("fetchAgyQuotaStructured rejects when caller aborts during async binary resolution", async () => {
    const restore = snapshotEnv(["AGY_BIN"]);
    try {
      process.env.AGY_BIN = process.execPath;
      clearAgyBinaryCache();
      clearAgyQuotaCache();
      const controller = new AbortController();
      let calls = 0;
      const promise = fetchAgyQuotaStructured({
        authMethod: "oauth-personal",
        cacheTtlMs: 0,
        failureCacheTtlMs: 5_000,
        nowMs: () => 1_000,
        usageRunner: async () => {
          calls += 1;
          return jsonUsage("Gemini");
        },
        signal: controller.signal,
      });
      controller.abort();
      const rejection = await abortRejection(promise);
      expect(rejection).toBeInstanceOf(Error);
      expect((rejection as Error).name).toBe("AbortError");
      expect(calls).toBe(0);
    } finally {
      clearAgyQuotaCache();
      clearAgyBinaryCache();
      restore();
    }
  });

  test("fetchAgyQuotaStructured serves SWR lastSeen before returning a cached failure", async () => {
    const restore = snapshotEnv(["AGY_BIN"]);
    try {
      process.env.AGY_BIN = process.execPath;
      clearAgyBinaryCache();
      clearAgyQuotaCache();
      let now = 10_000_000;
      let calls = 0;
      const bgStarted = deferred();
      const bgGate = deferred();
      const request = quotaRequest({
        authMethod: "oauth-personal",
        apiKey: "swr-failure-key",
        cacheTtlMs: 60_000,
        failureCacheTtlMs: 5_000,
        staleWhileRevalidateMs: 120_000,
        nowMs: () => now,
        usageRunner: async () => {
          calls += 1;
          if (calls === 1) return jsonUsage("Gemini");
          bgStarted.resolve();
          await bgGate.promise;
          throw new Error("cached quota failure");
        },
      });
      const first = await fetchAgyQuotaStructured(request);
      expect(first.buckets[0]?.group).toBe("Gemini");
      now += 90_000;
      const stale = await fetchAgyQuotaStructured(request);
      expect(stale).toBe(first);
      expect(calls).toBe(2);
      await bgStarted.promise;
      bgGate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 10));
      const fallback = await fetchAgyQuotaStructured(request);
      expect(fallback).toBe(first);
      expect(calls).toBe(2);
    } finally {
      clearAgyQuotaCache();
      clearAgyBinaryCache();
      restore();
    }
  });
});

describe("B30/B31 prompt scrubbing and structured upstream error regressions", () => {
  const compactionCases: ReadonlyArray<readonly [string, string | undefined, string, string]> = [
    ["GitHub token", "other", "Token ghp_1234567890abcdef123456 found", "ghp_1234567890abcdef123456"],
    ["sk key", undefined, "Rotate sk-proj-abcdefghijklmnop1234 soon", "sk-proj-abcdefghijklmnop1234"],
  ];
  test.each(compactionCases)("B30 sanitizeForAcpModel scrubs %s in non-ACP compaction summaries", (_name, provider, text, secret) => {
    const messages: any[] = [{ role: "assistant", content: [{ type: "compaction", provider, text }] }];
    sanitizeForAcpModel(messages);
    const out: string = messages[0].content[0].text;
    expect(out).toContain("[Prior conversation summary]\n");
    expect(out).not.toContain(secret);
    expect(out).toContain("[REDACTED]");
  });

  const titleSecretCases: ReadonlyArray<readonly [string, string, string]> = [
    ["plain GitHub token", "Rotate ghp_1234567890abcdef123456 now", "ghp_1234567890abcdef123456"],
    ["Bearer token in message wrapper", "Here is the first message of the conversation:\n<message>\nDebug Bearer secretToken1234567890 now\n</message>", "secretToken1234567890"],
    ["sk key in conversation wrapper", "Here is the conversation so far:\n<conversation>\nOriginal request: Use sk-proj-abcdefghijklmnop1234 for sync\n\nRecent conversation:\nUser: Thanks\n</conversation>", "sk-proj-abcdefghijklmnop1234"],
  ];
  test.each(titleSecretCases)("B30 summarizeTitleFromMessages scrubs %s from auto-titles", (_name, prompt, secret) => {
    const title = summarizeTitleFromMessages([{ role: "user", content: [{ type: "text", text: prompt }] }]);
    expect(title).toBeDefined();
    expect(title).not.toContain(secret);
    expect(title).toContain("[REDACTED]");
    expect(title!.length).toBeLessThanOrEqual(60);
  });

  const responseErrorCode = (error: APICallError): unknown => {
    const parsed: unknown = JSON.parse(error.responseBody ?? "{}");
    if (!parsed || typeof parsed !== "object" || !("error" in parsed)) return undefined;
    const bodyError = parsed.error;
    return bodyError && typeof bodyError === "object" && "code" in bodyError ? bodyError.code : undefined;
  };
  const jsonAcpDataCases: ReadonlyArray<readonly [string, string, string, number, string, string | undefined]> = [
    ["top-level allowance JSON", JSON.stringify({ statusCode: 429, retryAfterSeconds: 7200 }), "Too many requests", 429, "insufficient_quota", "7200"],
    ["nested allowance JSON", JSON.stringify({ error: { status: 429, retryAfterSeconds: 300 } }), "upstream temporary failure", 429, "insufficient_quota", "300"],
    ["short retry JSON", JSON.stringify({ statusCode: 429, retryAfterSeconds: 299 }), "Too many requests", 429, "rate_limit_exceeded", "299"],
    ["malformed JSON", "{not-json", "Too many requests", 429, "rate_limit_exceeded", undefined],
    ["non-object JSON", "42", "Too many requests", 429, "rate_limit_exceeded", undefined],
  ];
  test.each(jsonAcpDataCases)("B31 toUpstreamApiCallError parses %s acpData safely", (_name, acpData, message, statusCode, errorCode, retryAfter) => {
    const out = toUpstreamApiCallError(Object.assign(new Error(message), { acpData }));
    expect({
      statusCode: out.statusCode,
      isRetryable: out.isRetryable,
      errorCode: responseErrorCode(out),
      retryAfter: out.responseHeaders?.["retry-after"],
    }).toEqual({ statusCode, isRetryable: false, errorCode, retryAfter });
  });

  const tokenLimitCases: ReadonlyArray<readonly [string]> = [
    ["too many tokens, please wait"],
    ["Too many tokens, please wait"],
    ["TOO MANY TOKENS, PLEASE WAIT"],
  ];
  test.each(tokenLimitCases)("B31 toUpstreamApiCallError classifies %s as 429 rate_limit_exceeded", (message) => {
    const out = toUpstreamApiCallError(new Error(message));
    expect({
      statusCode: out.statusCode,
      isRetryable: out.isRetryable,
      errorCode: responseErrorCode(out),
    }).toEqual({ statusCode: 429, isRetryable: false, errorCode: "rate_limit_exceeded" });
  });
});

describe("Issue #9 UTF-8 handoff byte budgets and compaction checkpoint extraction", () => {
  const hasLoneSurrogate = (text: string): boolean => {
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = text.charCodeAt(i + 1);
        if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
        i += 1;
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        return true;
      }
    }
    return false;
  };

  test.each([
    ["ASCII", "a", 240],
    ["3-byte CJK", "中", 240],
    ["3-byte CJK odd byte cap", "中", 241],
    ["4-byte emoji", "🚀", 240],
    ["4-byte emoji off-by-1", "🚀", 241],
    ["4-byte emoji off-by-2", "🚀", 242],
    ["4-byte emoji off-by-3", "🚀", 243],
  ])("buildPlainTextHandoffBlock enforces maxBytes on %s without splitting code points", (_label, unit, maxBytes) => {
    const block = buildPlainTextHandoffBlock(
      [userMessage(unit.repeat(200)), acpReplyText(unit.repeat(200))],
      { mode: "full", maxBytes },
    ) as { type: "text"; text: string } | undefined;
    expect(block).toBeDefined();
    expect(Buffer.byteLength(block!.text, "utf8")).toBeLessThanOrEqual(maxBytes);
    expect(hasLoneSurrogate(block!.text)).toBe(false);
    expect(Buffer.from(block!.text, "utf8").toString("utf8")).toBe(block!.text);
  });

  test("buildPlainTextHandoffBlock returns undefined when maxBytes is below header + footer + 32", () => {
    const fullHeader = "[Conversation handoff from earlier turns in this OpenCode session (plain text only)]";
    const fullFooter = "[End conversation handoff]";
    const deltaHeader = "[Context from external-provider turns since your last Antigravity reply (plain text only)]";
    const deltaFooter = "[End external-provider context]";
    const fullMin = Buffer.byteLength(fullHeader, "utf8") + Buffer.byteLength(fullFooter, "utf8") + 32;
    const deltaMin = Buffer.byteLength(deltaHeader, "utf8") + Buffer.byteLength(deltaFooter, "utf8") + 32;
    const messages = [userMessage("hello"), acpReplyText("world")];

    expect(buildPlainTextHandoffBlock(messages, { mode: "full", maxBytes: 0 })).toBeUndefined();
    expect(buildPlainTextHandoffBlock(messages, { mode: "full", maxBytes: -10 })).toBeUndefined();
    expect(buildPlainTextHandoffBlock(messages, { mode: "full", maxBytes: fullMin - 1 })).toBeUndefined();
    expect(buildPlainTextHandoffBlock(messages, { mode: "full", maxBytes: fullMin })).toBeDefined();
    expect(buildPlainTextHandoffBlock(messages, { mode: "delta", maxBytes: deltaMin - 1 })).toBeUndefined();
    expect(buildPlainTextHandoffBlock(messages, { mode: "delta", maxBytes: deltaMin })).toBeDefined();
  });

  test("measureAcpPromptTextBytes counts text and text-resource blocks plus separators while ignoring binary media", () => {
    const blocks = [
      { type: "text" as const, text: "abc" },
      { type: "image" as const, mimeType: "image/png", data: "AAAA".repeat(100) },
      { type: "resource" as const, resource: { uri: "file:///a.txt", text: "中" } },
      { type: "audio" as const, mimeType: "audio/wav", data: "BBBB".repeat(100) },
      { type: "text" as const, text: "🚀" },
    ];
    expect(measureAcpPromptTextBytes(blocks)).toBe(3 + 3 + 4 + 4);
    expect(measureAcpPromptTextBytes([{ type: "image", mimeType: "image/png", data: "AAAA" }])).toBe(0);
    expect(measureAcpPromptTextBytes([{ type: "text", text: "" }])).toBe(0);
  });

  test("remainingHandoffByteBudget reserves separator bytes for empty text blocks and clamps at zero", () => {
    expect(remainingHandoffByteBudget([{ type: "text", text: "" }], { maxPromptBytes: 500 })).toBe(498);
    expect(remainingHandoffByteBudget([{ type: "resource", resource: { uri: "file:///empty", text: "" } }], { maxPromptBytes: 500 })).toBe(498);
    expect(remainingHandoffByteBudget([{ type: "image", mimeType: "image/png", data: "AAAA" }], { maxPromptBytes: 500 })).toBe(500);
    expect(remainingHandoffByteBudget([], { maxPromptBytes: 500 })).toBe(500);
    expect(remainingHandoffByteBudget([{ type: "text", text: "a".repeat(500) }], { maxPromptBytes: 500 })).toBe(0);
    expect(remainingHandoffByteBudget([{ type: "text", text: "a".repeat(700) }], { maxPromptBytes: 500 })).toBe(0);
    expect(remainingHandoffByteBudget([{ type: "text", text: "a".repeat(10) }], { maxPromptBytes: 500, maxHandoffBytes: 200 })).toBe(200);
  });

  const blockGen = gen.oneOf(
    gen.constantFrom("", "hello", "中文测试", "🚀✨").map((text) => ({ type: "text" as const, text })),
    gen.int({ min: 0, max: 300 }).map((n) => ({ type: "text" as const, text: "x".repeat(n) })),
    gen.constantFrom("", "ctx", "中🚀").map((text) => ({ type: "resource" as const, resource: { uri: "file:///ctx", text } })),
    gen.constant({ type: "image" as const, mimeType: "image/png", data: "AAAA" }),
    gen.constant({ type: "audio" as const, mimeType: "audio/wav", data: "BBBB" }),
  );
  const envelopeCase = gen.tuple(
    gen.array(blockGen, { minLength: 0, maxLength: 5 }),
    gen.constantFrom("full" as const, "delta" as const),
    gen.constantFrom(200, 350, 800, MAX_ACP_PROMPT_BYTES),
  );
  propTest(
    "handoff built from remainingHandoffByteBudget always fits within the prompt byte envelope",
    property(envelopeCase, ([mandatory, mode, envelope]) => {
      const budget = remainingHandoffByteBudget(mandatory, { maxPromptBytes: envelope, maxHandoffBytes: FULL_HANDOFF_MAX_CHARS });
      const handoff = buildPlainTextHandoffBlock(
        [userMessage("HEAD 中 🚀 ".repeat(40)), acpReplyText("TAIL 中 🚀 ".repeat(40))],
        { mode, maxBytes: budget },
      );
      if (handoff && measureAcpPromptTextBytes(mandatory) <= envelope) {
        expect(measureAcpPromptTextBytes([handoff, ...mandatory])).toBeLessThanOrEqual(envelope);
      }
      if (handoff && handoff.type === "text") {
        expect(hasLoneSurrogate(handoff.text)).toBe(false);
        expect(Buffer.from(handoff.text, "utf8").toString("utf8")).toBe(handoff.text);
      }
    }),
  );

  test("extractCompactionCheckpointText parses summary tags, falls back to trimmed raw text, and rejects blanks", () => {
    expect(extractCompactionCheckpointText({
      role: "user",
      content: "<conversation-checkpoint>\n<summary>\n  Kept decision A.\n  Kept decision B.  \n</summary>\n</conversation-checkpoint>",
    })).toBe("Kept decision A.\n  Kept decision B.");
    expect(extractCompactionCheckpointText({
      role: "user",
      content: [{ type: "text", text: "Prefix " }, { type: "text", text: "<summary>Part summary</summary>" }],
    })).toBe("Part summary");
    expect(extractCompactionCheckpointText({
      role: "user",
      content: "  Plain checkpoint text without tags.  ",
    })).toBe("Plain checkpoint text without tags.");
    expect(extractCompactionCheckpointText({ role: "user", content: "   \n\t  " })).toBeUndefined();
    expect(extractCompactionCheckpointText({ role: "user", content: "<summary>   </summary>" })).toBeUndefined();
    expect(extractCompactionCheckpointText({ role: "user", content: [{ type: "image", data: "AAAA" }] })).toBeUndefined();
    expect(extractCompactionCheckpointText(null)).toBeUndefined();
  });
});
