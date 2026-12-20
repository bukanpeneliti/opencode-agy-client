import { describe, expect, test } from "bun:test";
import {
  ACP_PROVIDER_ID,
  buildPlainTextHandoffBlock,
  fingerprintPromptGroups,
  flagAcpToolErrors,
  sanitizeForNonAcpModel,
} from "../src/prompt-guard.js";

const abortedValue = { error: { type: "aborted", message: "Permission rejected" } };

describe("flagAcpToolErrors", () => {
  test("flags error results on assistant and tool messages and leaves normal results untouched", () => {
    const normalPart = { type: "tool-result", toolCallId: "call-1", toolName: "read", result: { type: "text", value: "ok" } };
    const errorPart = { type: "tool-result", toolCallId: "call-2", toolName: "bash", result: { type: "error", value: "exit 1" } };
    const abortedPart = { type: "tool-result", toolCallId: "call-3", toolName: "bash", result: { type: "error", value: abortedValue } };
    const existingPart = {
      type: "tool-result",
      toolCallId: "call-4",
      toolName: "bash",
      result: { type: "error", value: "denied" },
      providerMetadata: { [ACP_PROVIDER_ID]: { sessionID: "session-1" } },
    };
    const legacyPart = { type: "tool-result", toolCallId: "call-5", toolName: "bash", output: { type: "error-json", value: { code: 2 } } };
    const userText = { type: "text", text: "run the tests" };
    const userMessage = { role: "user", content: [userText] };
    const messages: any[] = [
      { role: "assistant", content: [normalPart, errorPart, abortedPart] },
      { role: "tool", content: [existingPart] },
      { role: "assistant", content: [legacyPart] },
      userMessage,
    ];

    flagAcpToolErrors(messages);

    expect(messages[0].content[0]).toBe(normalPart);
    expect(messages[0].content[1].providerMetadata).toEqual({ [ACP_PROVIDER_ID]: { toolError: true, toolAborted: false } });
    expect(messages[0].content[2].providerMetadata).toEqual({ [ACP_PROVIDER_ID]: { toolError: true, toolAborted: true } });
    expect(messages[1].content[0].providerMetadata).toEqual({
      [ACP_PROVIDER_ID]: { sessionID: "session-1", toolError: true, toolAborted: false },
    });
    expect(messages[2].content[0].providerMetadata).toEqual({ [ACP_PROVIDER_ID]: { toolError: true, toolAborted: false } });
    expect(messages[3]).toBe(userMessage);
    expect(messages[3].content[0]).toBe(userText);
  });

  test("keeps non-error tool results unflagged and preserves surrounding text parts", () => {
    const textPart = { type: "text", text: "let me check" };
    const resultPart = { type: "tool-result", toolCallId: "call-1", toolName: "read", result: { type: "json", value: { ok: true } } };
    const messages: any[] = [{ role: "assistant", content: [textPart, resultPart] }];

    flagAcpToolErrors(messages);

    expect(messages[0].content[0]).toBe(textPart);
    expect(messages[0].content[1]).toBe(resultPart);
    expect(messages[0].content[1].providerMetadata).toBeUndefined();
  });
});

describe("plain-text handoff tool result labels", () => {
  test("preserves the result, error, and aborted distinction from provider metadata", () => {
    const messages: any[] = [
      { role: "user", content: [{ type: "text", text: "run the tests" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Running the suite." },
          { type: "tool-result", toolCallId: "call-1", toolName: "bash", result: { type: "text", value: "all green" } },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-2",
            toolName: "bash",
            result: { type: "error", value: "exit 1" },
            providerMetadata: { [ACP_PROVIDER_ID]: { toolError: true, toolAborted: false } },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-3",
            toolName: "bash",
            result: { type: "error", value: abortedValue },
            providerOptions: { [ACP_PROVIDER_ID]: { toolError: true, toolAborted: true } },
          },
        ],
      },
    ];

    const block = buildPlainTextHandoffBlock(messages, { mode: "full" }) as { text: string };
    const text = block.text;
    const lines = text.split("\n");

    expect(lines).toContain("[Historical user]: run the tests");
    expect(text).toContain("[result] tool `bash`: all green");
    expect(text).toContain("[error] tool `bash`: exit 1");
    expect(text).toContain('[aborted] tool `bash`: {"error":{"type":"aborted","message":"Permission rejected"}}');
    expect(lines.filter((line) => line.includes("[error]"))).toHaveLength(1);
    expect(lines.filter((line) => line.includes("[aborted]"))).toHaveLength(1);
  });

  test("falls back to result shape when metadata flags are absent", () => {
    const messages: any[] = [
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "call-1", toolName: "bash", result: { type: "error", value: "plain failure" } },
          { type: "tool-result", toolCallId: "call-2", toolName: "bash", result: { type: "error", value: abortedValue } },
        ],
      },
    ];

    const block = buildPlainTextHandoffBlock(messages, { mode: "full" }) as { text: string };
    expect(block.text).toContain("[error] tool `bash`: plain failure");
    expect(block.text).toContain("[aborted] tool `bash`");
  });
});

describe("non-ACP model sanitization", () => {
  test("labels ACP tool errors and strips agy-client metadata", () => {
    const messages: any[] = [
      {
        role: "assistant",
        providerMetadata: { [ACP_PROVIDER_ID]: { sessionID: "session-1" } },
        content: [
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "bash",
            input: { command: "bun test" },
            providerExecuted: true,
            providerMetadata: { [ACP_PROVIDER_ID]: { sessionID: "session-1" } },
          },
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "bash",
            result: { type: "error", value: "boom" },
            providerExecuted: true,
            providerMetadata: { [ACP_PROVIDER_ID]: { toolError: true, toolAborted: false } },
          },
          {
            type: "tool-result",
            toolCallId: "call-2",
            toolName: "bash",
            result: { type: "error", value: abortedValue },
            providerExecuted: true,
            providerMetadata: { [ACP_PROVIDER_ID]: { toolError: true, toolAborted: true } },
          },
          {
            type: "tool-result",
            toolCallId: "call-3",
            toolName: "read",
            result: { type: "text", value: "ok" },
            providerExecuted: true,
            providerMetadata: { [ACP_PROVIDER_ID]: { sessionID: "session-1" } },
          },
        ],
      },
    ];

    sanitizeForNonAcpModel(messages);

    const content = messages[0].content as any[];
    expect(content.every((part) => part.type === "text" && part.providerMetadata === undefined)).toBe(true);
    const text = content.map((part) => part.text).join("\n");
    expect(text).toContain("[Antigravity tool `bash` error: boom]");
    expect(text).toContain('[Antigravity tool `bash` aborted: {"error":{"type":"aborted","message":"Permission rejected"}}]');
    expect(text).toContain("[Antigravity tool `read` result: ok]");
    expect(JSON.stringify(content)).not.toContain(ACP_PROVIDER_ID);
  });

  test("rewrites canonical v2 id/name tool-call and embedded tool-result parts without providerMetadata", () => {
    const messages: any[] = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            id: "call-v2-1",
            name: "read_file",
            input: { path: "README.md" },
          },
          {
            type: "tool-result",
            id: "call-v2-1",
            name: "read_file",
            output: { type: "text", value: "hello world" },
          },
        ],
      },
    ];

    sanitizeForNonAcpModel(messages);

    const content = messages[0].content as any[];
    expect(content).toHaveLength(1);
    expect(content[0].type).toBe("text");
    expect(content[0].text).toContain("[Antigravity tool call `read_file`: {\"path\":\"README.md\"}]");
    expect(content[0].text).toContain("[Antigravity tool `read_file` result: hello world]");
    expect(content[0].text).not.toContain("tool-call");
  });

  test("leaves non-embedded v2 tool-call parts untouched when providerMetadata is absent", () => {
    const toolCall = {
      type: "tool-call",
      id: "call-ext-1",
      name: "read",
      input: { path: "package.json" },
    };
    const toolResult = {
      type: "tool-result",
      id: "call-ext-1",
      name: "read",
      output: { type: "text", value: "{}" },
    };
    const messages: any[] = [
      { role: "assistant", content: [toolCall] },
      { role: "tool", content: [toolResult] },
    ];

    sanitizeForNonAcpModel(messages);

    expect(messages[0].content).toEqual([toolCall]);
    expect(messages[1].content).toEqual([toolResult]);
  });
});

describe("history hashing", () => {
  test("keeps canonical group hashes stable after tool error flags are added", () => {
    const messages: any[] = [
      { role: "user", content: [{ type: "text", text: "run the tests" }] },
      {
        role: "assistant",
        providerMetadata: { [ACP_PROVIDER_ID]: { sessionID: "session-1" } },
        content: [
          { type: "text", text: "Running the suite." },
          { type: "tool-call", toolCallId: "call-1", toolName: "bash", input: { command: "bun test" } },
          { type: "tool-result", toolCallId: "call-1", toolName: "bash", result: { type: "error", value: abortedValue } },
        ],
      },
    ];

    const before = fingerprintPromptGroups(messages).map((group) => group.hash);
    flagAcpToolErrors(messages);
    const after = fingerprintPromptGroups(messages).map((group) => group.hash);

    expect(after).toEqual(before);
    expect(fingerprintPromptGroups(messages).map((group) => group.hash)).toEqual(after);
  });
});
