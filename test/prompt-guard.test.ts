import { describe, expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { createNdjsonLineParser } from "../src/mcp-http.js";
import {
  buildPlainTextHandoffBlock,
  canonicalJson,
  capSubagentBackgroundResults,
  classifyQuotaError,
  decideHistorySync,
  fingerprintPromptGroups,
  formatCooldownDuration,
  parseQuotaRetrySeconds,
} from "../src/prompt-guard.js";
import { isSensitiveRelativePath } from "../src/security.mjs";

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
  const partialAssistantNoMarker = { role: "assistant", content: [{ type: "text", text: "partial reply before cancel" }] };
  const secondPartialAssistantNoMarker = { role: "assistant", content: [{ type: "text", text: "second partial chunk" }] };
  const savedAfterUser1 = fingerprintPromptGroups([user1]).map(({ hash, role }) => ({ hash, role }));

  test("continues cleanly over trailing unmarked partial assistant replies when interrupted is true", () => {
    expect(decideHistorySync([user1, partialAssistantNoMarker], savedAfterUser1)).toEqual({
      kind: "catch-up",
      deltaStart: 1,
    });
    expect(
      decideHistorySync([user1, partialAssistantNoMarker], savedAfterUser1, { interrupted: true }),
    ).toEqual({ kind: "continue" });
    expect(
      decideHistorySync(
        [user1, partialAssistantNoMarker, secondPartialAssistantNoMarker],
        savedAfterUser1,
        { interrupted: true },
      ),
    ).toEqual({ kind: "continue" });
  });

  test("returns delta catch-up starting after skipped partial reply when an external model answered later", () => {
    const prior = [
      user1,
      partialAssistantNoMarker,
      { role: "user", content: [{ type: "text", text: "external question" }] },
      { role: "assistant", content: [{ type: "text", text: "external model reply" }] },
    ];
    expect(decideHistorySync(prior, savedAfterUser1, { interrupted: true })).toEqual({
      kind: "catch-up",
      deltaStart: 2,
    });
  });

  test("does not blindly skip interrupted partial assistant messages containing tool-call parts", () => {
    const partialWithToolCall = {
      role: "assistant",
      content: [
        { type: "text", text: "running tool..." },
        { type: "tool-call", toolCallId: "tc_1", toolName: "read", input: { path: "README.md" } },
      ],
    };
    const acpPartialWithMatchedTool = {
      role: "assistant",
      providerMetadata: { "agy-client": { acp: true } },
      content: [
        { type: "tool-call", toolCallId: "tc_2", toolName: "read", input: { path: "README.md" }, providerExecuted: true },
        { type: "tool-result", toolCallId: "tc_2", toolName: "read", output: { status: "cancelled" } },
      ],
    };
    const withSeparateToolResult = [
      user1,
      partialWithToolCall,
      { role: "tool", content: [{ type: "tool-result", toolCallId: "tc_1", toolName: "read", output: "ok" }] },
    ];

    expect(decideHistorySync([user1, partialWithToolCall], savedAfterUser1, { interrupted: true })).toEqual({
      kind: "changed",
    });
    expect(decideHistorySync(withSeparateToolResult, savedAfterUser1, { interrupted: true })).toEqual({
      kind: "changed",
    });
    expect(decideHistorySync([user1, acpPartialWithMatchedTool], savedAfterUser1, { interrupted: true })).toEqual({
      kind: "changed",
    });
  });

  test("keeps changed behavior when prefix changed or contains an unmatched tool call", () => {
    const editedUser1 = { role: "user", content: [{ type: "text", text: "first prompt edited" }] };
    expect(
      decideHistorySync([editedUser1, partialAssistantNoMarker], savedAfterUser1, { interrupted: true }),
    ).toEqual({ kind: "changed" });

    const prefixWithUnmatchedTool = [
      user1,
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "tc_unmatched", toolName: "read", input: {} }],
      },
      { role: "user", content: [{ type: "text", text: "follow up" }] },
    ];
    const savedWithUnmatched = fingerprintPromptGroups(prefixWithUnmatchedTool).map(({ hash, role }) => ({ hash, role }));
    expect(
      decideHistorySync([...prefixWithUnmatchedTool, partialAssistantNoMarker], savedWithUnmatched, { interrupted: true }),
    ).toEqual({ kind: "changed" });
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

const adsTemplate = gen.constantFrom(
  "file.txt:.env",
  ".env:$DATA",
  "src/app.ts:id_rsa",
  "dir:.ssh/file.txt",
  "notes.txt:secret.pem",
);

const adsCase = adsTemplate.flatMap((template) =>
  gen
    .tuple(
      gen.array(gen.bool(), { minLength: template.length, maxLength: template.length }),
      gen.constantFrom("/", "\\"),
    )
    .map(([mask, separator]) =>
      [...template]
        .map((char, index) => (mask[index] ? char.toUpperCase() : char.toLowerCase()))
        .join("")
        .replaceAll("/", separator),
    ),
);

propTest(
  "isSensitiveRelativePath detects NTFS alternate data stream credential paths",
  property(adsCase, (relativePath) => {
    expect(isSensitiveRelativePath(relativePath)).toBe(true);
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

    expect(
      classifyQuotaError(
        "Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: gemini-2.5-pro. Please retry in 10s.",
        fixedNow,
      ),
    ).toEqual({ kind: "unavailable", retrySeconds: 10 });

    expect(
      classifyQuotaError("This model is not available on your current plan. Upgrade to a paid tier.", fixedNow),
    ).toEqual({ kind: "unavailable" });

    expect(classifyQuotaError("5-hour usage limit reached. Please retry in 5h18m24s.", fixedNow)).toEqual({
      kind: "allowance",
      retrySeconds: 19_104,
    });

    expect(classifyQuotaError("5-hour usage limit reached", fixedNow)).toEqual({
      kind: "allowance",
    });

    expect(classifyQuotaError("Individual quota reached", fixedNow)).toEqual({
      kind: "allowance",
    });

    expect(classifyQuotaError("RESOURCE_EXHAUSTED (code 429): RetryDelay: 19104s", fixedNow)).toEqual({
      kind: "allowance",
      retrySeconds: 19_104,
    });

    expect(
      classifyQuotaError("Quota exceeded for quota metric 'Generate Content API requests per minute'. Retry in 15s.", fixedNow),
    ).toEqual({ kind: "burst", retrySeconds: 15 });

    expect(classifyQuotaError("Too many requests (code 429), try again in 120s", fixedNow)).toEqual({
      kind: "burst",
      retrySeconds: 120,
    });

    expect(classifyQuotaError("API error (attempt 1): RESOURCE_EXHAUSTED (code 429)", fixedNow)).toEqual({
      kind: "burst",
    });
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
