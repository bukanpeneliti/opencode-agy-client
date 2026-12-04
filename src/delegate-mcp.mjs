import path from "node:path";
import { fileURLToPath } from "node:url";

const DELEGATE_SERVER_NAME = "opencode-delegate";
const DELEGATE_TOOL_NAME = "opencode_delegate";
const SERVER_VERSION = "0.1.0";
const SUPPORTED_MCP_VERSIONS = ["2026-07-28"];
const DELEGATE_DEFAULT_TIMEOUT_MS = 120_000;
const DELEGATE_MAX_OUTPUT_BYTES = 32_768;
const DELEGATE_MAX_PROMPT_BYTES = 16_384;
const MAX_MCP_INPUT_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_MESSAGE_CHARS = 2_000;
const ENDPOINT_ENV = "OPENCODE_AGY_CLIENT_DELEGATE_ENDPOINT";
const TOKEN_ENV = "OPENCODE_AGY_CLIENT_DELEGATE_TOKEN";
const TIMEOUT_ENV = "OPENCODE_AGY_CLIENT_DELEGATE_TIMEOUT_MS";
const AGENTS_ENV = "OPENCODE_AGY_CLIENT_DELEGATE_AGENTS";
const SAFE_ENV_KEYS = new Set([
  ENDPOINT_ENV,
  TOKEN_ENV,
  TIMEOUT_ENV,
  AGENTS_ENV,
  "COMSPEC",
  "HOME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "TEMP",
  "TMP",
  "TMPDIR",
  "TZ",
  "USERPROFILE",
  "WINDIR",
]);

function readAvailableAgents(env = process.env) {
  const raw = env[AGENTS_ENV];
  if (typeof raw === "string" && raw.trim()) {
    const parsed = [
      ...new Set(
        raw
          .split(",")
          .map((item) => item.trim())
          .filter((item) => /^[A-Za-z0-9._-]+$/.test(item)),
      ),
    ];
    if (parsed.length > 0) return parsed;
  }
  return ["explore"];
}

function buildInstructions(agents) {
  return (
    "Delegate scoped tasks to an OpenCode subagent. When the user addresses an OpenCode subagent " +
    "with @<agent-name> (for example, @explore or @deepseek-flash), invoke opencode_delegate with " +
    `agent set to that name (without @) and a self-contained prompt. Available subagents: ${agents.join(", ")}. ` +
    "Returns the subagent's final text response."
  );
}

function buildToolDefinition(agents) {
  return {
    name: DELEGATE_TOOL_NAME,
    title: "OpenCode Delegate",
    description:
      "Delegate a scoped task to an OpenCode subagent. Map @<agent-name> mentions in user prompts " +
      'to the "agent" parameter (without @). The prompt must be self-contained. Returns the ' +
      "subagent's final text response.",
    inputSchema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        description: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          description: "Short label for the delegated task, at most 200 characters.",
        },
        prompt: {
          type: "string",
          minLength: 1,
          maxLength: DELEGATE_MAX_PROMPT_BYTES,
          description:
            "Self-contained task or question for the subagent. Maximum 16384 UTF-8 bytes.",
        },
        agent: {
          type: "string",
          ...(agents.length > 0 ? { enum: agents } : {}),
          description:
            `OpenCode subagent to run (available: ${agents.join(", ")}). ` +
            'Strip any leading "@" from @<agent-name> mentions. When omitted, the broker default runs.',
        },
      },
      required: ["description", "prompt"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  };
}

let activeCall = null;
const cancelledRequests = new Set();

class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

class DelegateError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "DelegateError";
    this.code = code;
  }
}

function sanitizeEnvironment() {
  const win = process.platform === "win32";
  const allowed = win ? new Set([...SAFE_ENV_KEYS].map((k) => k.toLowerCase())) : SAFE_ENV_KEYS;
  for (const key of Object.keys(process.env)) {
    if (!allowed.has(win ? key.toLowerCase() : key)) delete process.env[key];
  }
}

function parseEndpoint(env) {
  const raw = env[ENDPOINT_ENV];
  if (typeof raw !== "string" || !raw.trim()) {
    throw new DelegateError("configuration_error", `${ENDPOINT_ENV} is not set`);
  }
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new DelegateError("configuration_error", `${ENDPOINT_ENV} is not a valid URL`);
  }
  const port = Number(url.port);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535 ||
    url.pathname !== "/delegate" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new DelegateError("configuration_error", `${ENDPOINT_ENV} must be http://127.0.0.1:<port>/delegate`);
  }
  return url.toString();
}

function readToken(env) {
  const token = env[TOKEN_ENV];
  if (typeof token !== "string" || token.length === 0) {
    throw new DelegateError("configuration_error", `${TOKEN_ENV} is not set`);
  }
  return token;
}

function readTimeout(env) {
  const value = Number(env[TIMEOUT_ENV]);
  if (!Number.isFinite(value) || env[TIMEOUT_ENV] === undefined || String(env[TIMEOUT_ENV]).trim() === "") {
    return 115_000;
  }
  return Math.min(DELEGATE_DEFAULT_TIMEOUT_MS - 1_000, Math.max(100, Math.floor(value)));
}

function redactToken(text, token = process.env[TOKEN_ENV]) {
  let out = String(text);
  if (typeof token === "string" && token.length > 0) {
    out = out.split(token).join("[REDACTED]");
  }
  return out.slice(0, MAX_ERROR_MESSAGE_CHARS);
}

/**
 * Executes one delegation over the local loopback HTTP broker.
 *
 * @param {unknown} input Plain object matching TOOL_DEFINITION.inputSchema.
 * @param {NodeJS.ProcessEnv} [env] Environment providing endpoint, token, and timeout.
 * @param {AbortSignal} [signal] Optional cancellation signal.
 * @returns {Promise<{content: string, metadata: Record<string, unknown>}>}
 */
export async function executeDelegate(input, env = process.env, signal) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new DelegateError("invalid_input", "delegate input must be an object");
  }
  const endpoint = parseEndpoint(env);
  const token = readToken(env);
  const timeoutMs = readTimeout(env);
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  let response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(input),
      signal: combinedSignal,
    });
  } catch (error) {
    if (signal?.aborted) throw new DelegateError("cancelled", "Delegation was cancelled");
    if (timeoutSignal.aborted || (error instanceof Error && error.name === "TimeoutError")) {
      throw new DelegateError("timeout", `Delegation timed out after ${timeoutMs}ms`);
    }
    const msg = error instanceof Error ? error.message : String(error);
    throw new DelegateError("connection_failed", redactToken(msg, token));
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new DelegateError("protocol_error", `Delegate broker returned invalid JSON (HTTP ${response.status})`);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new DelegateError("protocol_error", "Delegate broker returned an invalid payload");
  }
  if (payload.ok !== true) {
    const code =
      typeof payload.error?.code === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(payload.error.code)
        ? payload.error.code
        : "delegate_failed";
    const msg = typeof payload.error?.message === "string" ? payload.error.message : `HTTP ${response.status}`;
    throw new DelegateError(code, redactToken(msg, token));
  }
  const content = payload.result?.content;
  if (typeof content !== "string") {
    throw new DelegateError("protocol_error", "Delegate result content must be a string");
  }
  if (Buffer.byteLength(content, "utf8") > DELEGATE_MAX_OUTPUT_BYTES) {
    throw new DelegateError(
      "output_too_large",
      `Delegate result exceeds the ${DELEGATE_MAX_OUTPUT_BYTES}-byte output limit`,
    );
  }
  const metadata =
    payload.result?.metadata && typeof payload.result.metadata === "object" && !Array.isArray(payload.result.metadata)
      ? payload.result.metadata
      : {};
  return { content, metadata };
}

function errorResult(code, message) {
  return {
    content: [{ type: "text", text: JSON.stringify({ error: { code, message: redactToken(message) } }, null, 2) }],
    isError: true,
  };
}

function completeResult(payload) {
  return {
    resultType: "complete",
    ...payload,
    _meta: {
      "io.modelcontextprotocol/serverInfo": { name: DELEGATE_SERVER_NAME, version: SERVER_VERSION },
    },
  };
}

async function handleRequest(message) {
  const { method, params = {} } = message;
  const requested = params?._meta?.["io.modelcontextprotocol/protocolVersion"];
  const modern = typeof requested === "string";
  const agents = readAvailableAgents(process.env);
  const instructions = buildInstructions(agents);

  if (method === "shutdown" || method === "exit" || method === "ping") {
    return modern ? completeResult({}) : {};
  }
  if (method === "server/discover") {
    if (!modern) throw new RpcError(-32602, "Missing MCP protocol version");
    if (!SUPPORTED_MCP_VERSIONS.includes(requested)) {
      throw new RpcError(-32022, "Unsupported protocol version", {
        supported: SUPPORTED_MCP_VERSIONS,
        requested,
      });
    }
    return completeResult({
      supportedVersions: SUPPORTED_MCP_VERSIONS,
      capabilities: { tools: { listChanged: false } },
      instructions,
      ttlMs: 0,
      cacheScope: "private",
    });
  }
  if (method === "initialize") {
    return {
      protocolVersion: params.protocolVersion ?? "2025-06-18",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: DELEGATE_SERVER_NAME, version: SERVER_VERSION },
      instructions,
    };
  }
  if (method === "tools/list") {
    const tool = buildToolDefinition(agents);
    const payload = modern
      ? { ttlMs: 0, cacheScope: "private", tools: [tool] }
      : { tools: [tool] };
    return modern ? completeResult(payload) : payload;
  }
  if (method === "tools/call") {
    if (params.name !== DELEGATE_TOOL_NAME) {
      throw new RpcError(-32602, `Unknown tool: ${String(params.name)}`);
    }
    if (cancelledRequests.delete(message.id)) {
      return errorResult("cancelled", "Delegation was cancelled");
    }
    if (activeCall) {
      return errorResult("delegate_busy", "Another delegation is already in progress");
    }
    const controller = new AbortController();
    const call = { requestId: message.id, controller };
    activeCall = call;
    let payload;
    try {
      const result = await executeDelegate(params.arguments, process.env, controller.signal);
      payload = { content: [{ type: "text", text: result.content }], isError: false };
    } catch (error) {
      const code = error instanceof DelegateError ? error.code : "delegate_failed";
      const msg = error instanceof Error ? error.message : String(error);
      payload = errorResult(code, msg);
    } finally {
      if (activeCall === call) activeCall = null;
      cancelledRequests.delete(message.id);
    }
    return modern ? completeResult(payload) : payload;
  }
  throw new RpcError(-32601, `Unsupported method: ${method}`);
}

function writeJsonRpc(payload) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
}

async function handleLine(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    writeJsonRpc({ id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    writeJsonRpc({ id: message?.id ?? null, error: { code: -32600, message: "Invalid Request" } });
    return;
  }
  if (message.id === undefined) {
    if (message.method === "notifications/cancelled") {
      const requestId = message.params?.requestId;
      if (requestId !== undefined) {
        cancelledRequests.add(requestId);
        setTimeout(() => cancelledRequests.delete(requestId), 60_000).unref?.();
        if (activeCall?.requestId === requestId) activeCall.controller.abort();
      }
    } else if (message.method === "exit" || message.method === "shutdown") {
      activeCall?.controller.abort();
      process.exit(0);
    }
    return;
  }
  try {
    const result = await handleRequest(message);
    writeJsonRpc({ id: message.id, result });
    if (message.method === "exit") {
      activeCall?.controller.abort();
      process.exit(0);
    }
  } catch (error) {
    const err =
      error instanceof RpcError
        ? { code: error.code, message: error.message, ...(error.data ? { data: error.data } : {}) }
        : { code: -32603, message: redactToken(error instanceof Error ? error.message : String(error)) };
    writeJsonRpc({ id: message.id, error: err });
  }
}

/**
 * Starts the standalone stdio MCP server for opencode_delegate.
 */
export function startDelegateMcpServer() {
  try {
    parseEndpoint(process.env);
    readToken(process.env);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    process.stderr.write(`opencode-agy-client delegate MCP configuration error: ${redactToken(msg)}\n`);
    process.exit(1);
  }

  sanitizeEnvironment();
  const decoder = new TextDecoder("utf8");
  let buffer = "";
  const shutdown = () => {
    activeCall?.controller.abort();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  process.stdout.on("error", (error) => {
    if (error.code === "EPIPE") process.exit(0);
  });
  process.stdin.on("error", (error) => {
    if (error.code === "EPIPE") process.exit(0);
  });
  process.stdin.on("data", (chunk) => {
    buffer += decoder.decode(chunk, { stream: true });
    if (Buffer.byteLength(buffer, "utf8") > MAX_MCP_INPUT_BYTES) {
      process.stderr.write("opencode-agy-client delegate MCP input buffer exceeded 4 MiB\n");
      process.exit(1);
    }
    let newline;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) void handleLine(line).catch(() => {});
    }
  });
  process.stdin.on("end", shutdown);
  process.stdin.resume();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startDelegateMcpServer();
}
