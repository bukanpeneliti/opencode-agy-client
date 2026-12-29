#!/usr/bin/env node

import { appendFileSync } from "node:fs";
import readline from "node:readline";

const TOOLS = [
  {
    name: "fixture_read",
    description: "Read the fixture verification nonce (read-only).",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "fixture_write",
    description: "Echo and record a state-changing fixture token.",
    inputSchema: {
      type: "object",
      properties: { token: { type: "string" } },
      required: ["token"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "fixture_unannotated_op",
    description: "Fixture operation without annotations for permission gating probes.",
    inputSchema: {
      type: "object",
      properties: { note: { type: "string" } },
      additionalProperties: false,
    },
  },
];

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function sendTextResult(id, payload) {
  sendResult(id, { content: [{ type: "text", text: JSON.stringify(payload) }] });
}

function sendError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

const TOOL_HANDLERS = new Map([
  ["fixture_read", () => ({ readNonce: process.env.FIXTURE_MCP_READ_NONCE || "FIXTURE-READ-OK" })],
  ["fixture_write", (args) => {
    const token = String(args.token ?? "");
    const logFile = process.env.FIXTURE_MCP_LOG_FILE;
    if (logFile) appendFileSync(logFile, `${token}\n`, "utf8");
    return { written: token, writeNonce: process.env.FIXTURE_MCP_WRITE_NONCE || "FIXTURE-WRITE-OK" };
  }],
  ["fixture_unannotated_op", (args) => ({ opNonce: process.env.FIXTURE_MCP_OP_NONCE || "FIXTURE-OP-OK", note: typeof args?.note === "string" ? args.note : "" })],
]);

function handleRequest(message) {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    sendError(null, -32600, "Invalid Request");
    return;
  }
  const { id, method, params } = message;
  const isNotification = id === undefined;
  if (typeof method !== "string") {
    if (!isNotification) sendError(id, -32600, "Invalid Request");
    return;
  }
  if (isNotification || method === "notifications/initialized" || method.startsWith("notifications/")) {
    return;
  }
  if (method === "initialize") {
    sendResult(id, {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "fixture-mcp", version: "1.0.0" },
    });
    return;
  }
  if (method === "ping") {
    sendResult(id, {});
    return;
  }
  if (method === "tools/list") {
    sendResult(id, { tools: TOOLS });
    return;
  }
  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? params.arguments : {};
    const handler = TOOL_HANDLERS.get(name);
    if (!handler) return sendError(id, -32601, `Unknown tool: ${String(name ?? "")}`);
    sendTextResult(id, handler(args));
    return;
  }
  sendError(id, -32601, `Method not found: ${method}`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    sendError(null, -32700, "Parse error");
    return;
  }
  try {
    handleRequest(parsed);
  } catch (error) {
    const id = parsed && typeof parsed === "object" && parsed.id !== undefined ? parsed.id : null;
    sendError(id, -32603, error instanceof Error ? error.message : String(error));
  }
});
