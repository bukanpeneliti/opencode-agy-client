import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { createNdjsonLineParser } from "../src/mcp-http.js";
import {
  buildPlainTextHandoffBlock,
  canonicalJson,
  capSubagentBackgroundResults,
  decideHistorySync,
  fingerprintPromptGroups,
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
