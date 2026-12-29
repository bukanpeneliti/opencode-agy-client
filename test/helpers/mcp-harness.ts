import { expect } from "bun:test";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { CodeModeHost } from "../../src/code-mode-host.js";

export function withTempDir<T>(prefix: string, fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const cleanup = () => { fs.rmSync(dir, { recursive: true, force: true }); };
  try {
    return Promise.resolve(fn(dir)).finally(cleanup);
  } catch (err) {
    cleanup();
    throw err;
  }
}

export async function callCodeModeRpc(
  server: { readonly url: string; readonly headers: readonly { readonly name: string; readonly value: string }[] },
  method: string,
  params?: unknown,
) {
  const token = server.headers[0]!.value.replace(/^Bearer /, "");
  const res = await fetch(server.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as any;
}

export async function withCodeModeHostSession<T>(
  root: string,
  sessionKey: string,
  permissionAssert: ((req: any) => Promise<void> | void) | undefined,
  fn: (call: (code: string) => Promise<{ readonly isError: boolean; readonly payload: any; readonly text: string }>) => Promise<T>,
): Promise<T> {
  const host = permissionAssert === undefined
    ? new CodeModeHost(root, { enabled: true }, () => [])
    : new CodeModeHost(root, { enabled: true }, () => [], { permission: { assert: permissionAssert } } as any);
  try {
    const server = await host.buildMcpServer(sessionKey, root);
    expect(server).toBeDefined();
    const call = async (code: string) => {
      const res = await callCodeModeRpc(server!, "tools/call", { name: "execute", arguments: { code } });
      const textValue = res.result.content[0].text as string;
      return { isError: res.result.isError === true, payload: JSON.parse(textValue), text: textValue };
    };
    return await fn(call);
  } finally {
    await host.dispose();
  }
}

export function errorCodeOf(error: unknown): string {
  if (typeof error === "object" && error !== null && typeof (error as any).code === "string") return (error as any).code;
  return error instanceof Error ? error.message : String(error);
}

export async function callSubagentTool(
  target: { readonly broker: any; readonly cap: any; nextRpcId: number },
  name: "run" | "cancel",
  args: Record<string, unknown>,
): Promise<{ readonly ok: boolean; readonly childSessionID: string | null; readonly errorCode: string | null }> {
  try {
    const result = (await target.broker.handleMcpRpc(
      target.cap,
      { jsonrpc: "2.0", id: ++target.nextRpcId, method: "tools/call", params: { name, arguments: args } },
      new AbortController().signal,
    )) as { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
    const text = Array.isArray(result?.content)
      ? result.content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n")
      : "";
    if (result?.isError) {
      let code = "MCP_ERROR";
      try {
        const parsed = JSON.parse(text);
        if (typeof parsed?.error?.code === "string") code = parsed.error.code;
      } catch {}
      return { ok: false, childSessionID: null, errorCode: code };
    }
    const match = /\[subagent session: ([^ |\]]+)/.exec(text);
    return { ok: true, childSessionID: match ? match[1] : null, errorCode: null };
  } catch (error) {
    return { ok: false, childSessionID: null, errorCode: errorCodeOf(error) };
  }
}

export function yieldTick(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

export function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

export function flushWaiters(child: { waiters: (() => void)[] }): void {
  for (const resolve of child.waiters.splice(0)) resolve();
}

export function makeSubagentRunRecord(overrides: Record<string, unknown> = {}) {
  return {
    parentSessionID: "p1",
    parentCwd: process.cwd(),
    agent: "explore",
    model: { providerID: "openai", id: "gpt-5.4" },
    readOnly: true,
    ...overrides,
  };
}

export function makeSubagentChildState(overrides: Record<string, unknown> = {}) {
  return {
    parentID: "p1",
    agent: "explore",
    model: { providerID: "openai", id: "gpt-5.4" },
    location: { directory: process.cwd() },
    permissions: [],
    messages: [],
    waiters: [],
    inFlightPrompts: 0,
    ...overrides,
  };
}

export const jsonUsage = (group: string) =>
  JSON.stringify({
    command: {
      data: {
        groups: [
          {
            name: group,
            buckets: [{ name: "5 Hour Remaining", remaining_fraction: 0.75, reset_time: "2026-12-12T05:00:00Z" }],
          },
        ],
      },
    },
  });

export interface Gate {
  readonly kind: string;
  markEntered(): void;
  readonly enteredPromise: Promise<void>;
  release(): void;
  readonly releasePromise: Promise<void>;
}

export function makeGate(kind: string): Gate {
  let markEntered!: () => void;
  let release!: () => void;
  const enteredPromise = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  const releasePromise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { kind, markEntered: () => markEntered(), enteredPromise, release: () => release(), releasePromise };
}

export async function callMcpRpc(url: string, token: string, method: string, params?: unknown) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

export function isMcpSessionActive(
  internal: any,
  lastServer: Map<string, { readonly token: string }>,
  sid: string,
): boolean {
  if (internal.disposed) return false;
  const cap = internal.capabilities.get(sid);
  const target = lastServer.get(sid);
  return Boolean(cap && target && cap.token === target.token);
}

export function normalizeMcpTmpText(root: string, text: string, tempPrefix: string): string {
  let out = text.split(root).join("<TMP_ROOT>");
  const forwardRoot = root.replace(/\\/g, "/");
  if (forwardRoot !== root) out = out.split(forwardRoot).join("<TMP_ROOT>");
  const pattern = new RegExp(`${tempPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[A-Za-z0-9_-]+`, "g");
  return out.replace(pattern, `${tempPrefix}TMP`);
}

type McpToolResultKind = "ok" | "toolError" | "rpcError" | "httpError" | "networkError";

export async function rawMcpToolCall(
  target: { readonly url: string; readonly token: string } | undefined,
  toolName: string,
  args: Record<string, unknown>,
  normalizeText: (text: string) => string,
  missingTargetText: string,
): Promise<{ status: number | "err"; resultKind: McpToolResultKind; text: string }> {
  if (!target) return { status: "err", resultKind: "networkError", text: missingTargetText };
  try {
    const response = await fetch(target.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${target.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: toolName, arguments: args } }),
      signal: AbortSignal.timeout(4000),
    });
    const raw = await response.text().catch(() => "");
    if (response.status !== 200) return { status: response.status, resultKind: "httpError", text: normalizeText(raw) };
    let parsed: any;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { status: response.status, resultKind: "httpError", text: normalizeText(raw) };
    }
    if (parsed?.error) {
      return {
        status: response.status,
        resultKind: "rpcError",
        text: normalizeText(String(parsed.error.message ?? JSON.stringify(parsed.error))),
      };
    }
    const result = parsed?.result;
    if (result && typeof result === "object" && Array.isArray(result.content)) {
      const text = normalizeText(
        result.content.map((part: any) => (typeof part?.text === "string" ? part.text : "")).join("\n"),
      );
      return { status: response.status, resultKind: result.isError === true ? "toolError" : "ok", text };
    }
    return { status: response.status, resultKind: "httpError", text: raw };
  } catch {
    return { status: "err", resultKind: "networkError", text: "network-error" };
  }
}

async function checkOldTokenStatus(target: { url: string; token: string }): Promise<number | "err"> {
  try {
    const response = await fetch(target.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${target.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      signal: AbortSignal.timeout(4000),
    });
    await response.text().catch(() => {});
    return response.status;
  } catch {
    return "err";
  }
}

export function parseJsonText(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

interface McpBuildServerReply<SID extends string = string> {
  readonly op: "buildServer";
  readonly sid: SID;
  readonly ok: boolean;
  readonly disposedAtStart: boolean;
  readonly disposedAtEnd: boolean;
  readonly reused: boolean;
  readonly expectedReuse: boolean;
  readonly oldTokenStatus: number | "err" | null;
  readonly rotated: boolean;
}

export async function runMcpBuildServerAction<SID extends string>(options: {
  readonly sid: SID;
  readonly disposedAtStart: boolean;
  readonly getDisposed: () => boolean;
  readonly getInternal: () => any;
  readonly previous: { readonly url: string; readonly token: string } | undefined;
  readonly expectedReuse: boolean;
  readonly build: () => Promise<{ readonly url: string; readonly headers?: readonly { readonly value: string }[] } | undefined>;
  readonly onThrow: (error: unknown) => void;
  readonly onSuccess: (server: { readonly url: string }, token: string, tokenHash: Buffer) => void;
}): Promise<McpBuildServerReply<SID>> {
  const internal = options.getInternal();
  let server;
  try {
    server = await options.build();
  } catch (error) {
    options.onThrow(error);
    return {
      op: "buildServer",
      sid: options.sid,
      ok: false,
      disposedAtStart: options.disposedAtStart,
      disposedAtEnd: options.getDisposed() || Boolean(internal.disposed),
      reused: false,
      expectedReuse: options.expectedReuse,
      oldTokenStatus: null,
      rotated: false,
    };
  }
  const disposedAtEnd = options.getDisposed() || Boolean(options.getInternal().disposed);
  if (!server) {
    return {
      op: "buildServer",
      sid: options.sid,
      ok: false,
      disposedAtStart: options.disposedAtStart,
      disposedAtEnd,
      reused: false,
      expectedReuse: options.expectedReuse,
      oldTokenStatus: null,
      rotated: false,
    };
  }
  const token = server.headers?.[0]?.value?.replace(/^Bearer /, "") ?? "";
  const reused = Boolean(options.previous && options.previous.token === token);
  let oldTokenStatus: number | "err" | null = null;
  if (options.previous && !reused) {
    oldTokenStatus = await checkOldTokenStatus(options.previous);
  }
  const cap = options.getInternal().capabilities.get(options.sid);
  options.onSuccess(server, token, cap?.tokenHash ?? Buffer.alloc(0));
  return {
    op: "buildServer",
    sid: options.sid,
    ok: true,
    disposedAtStart: options.disposedAtStart,
    disposedAtEnd,
    reused,
    expectedReuse: options.expectedReuse,
    oldTokenStatus,
    rotated: Boolean(options.previous && options.previous.token !== token),
  };
}

export async function runMcpRevokeSessionAction<SID extends string>(
  host: { revokeSession(sid: SID): Promise<void> },
  getInternal: () => any,
  sid: SID,
): Promise<{ readonly op: "revokeSession"; readonly sid: SID; readonly activeAfter: boolean }> {
  await host.revokeSession(sid);
  const caps: Map<string, unknown> = getInternal().capabilities;
  return { op: "revokeSession", sid, activeAfter: caps.has(sid) };
}

interface McpDisposeResult {
  readonly clean: boolean;
  readonly activeSessions: number;
  readonly listening: boolean;
  readonly boundPort: number;
  readonly disposedFlag: boolean;
  readonly enabled: boolean;
}

export async function runMcpDisposeAction(
  host: { dispose(): Promise<void>; getStatusInfo(): { readonly activeSessions: number; readonly enabled: boolean } },
  getInternal: () => any,
): Promise<McpDisposeResult> {
  const serverBefore = getInternal()?.server;
  await host.dispose();
  const internal = getInternal();
  const status = host.getStatusInfo();
  const listening = Boolean(serverBefore?.listening || internal.server?.listening);
  const boundPort = Number(internal.boundPort ?? 0);
  const disposedFlag = Boolean(internal.disposed);
  const clean = !listening && boundPort === 0 && disposedFlag;
  return {
    clean,
    activeSessions: status.activeSessions,
    listening,
    boundPort,
    disposedFlag,
    enabled: status.enabled,
  };
}

export interface StdioMcpServerScriptOptions {
  readonly name?: string;
  readonly version?: string;
  readonly protocolVersion?: string;
  readonly tools?: ReadonlyArray<Record<string, unknown> | string>;
  readonly prelude?: string;
  readonly handlerBody?: string;
  readonly initializeResult?: Record<string, unknown>;
  readonly toolCallResult?: unknown;
}

export function stdioMcpServerScript(options: StdioMcpServerScriptOptions = {}): string {
  const tools = (options.tools ?? []).map((tool) =>
    typeof tool === "string"
      ? { name: tool, description: tool, inputSchema: { type: "object", properties: {} } }
      : tool,
  );
  const initializeResult = {
    protocolVersion: options.protocolVersion ?? "2025-06-18",
    capabilities: { tools: {} },
    serverInfo: { name: options.name ?? "fake-mcp", version: options.version ?? "1.0.0" },
    ...(options.initializeResult ?? {}),
  };
  const callResult =
    options.toolCallResult === undefined
      ? '{ content: [{ type: "text", text: JSON.stringify({ ok: true, tool: msg.params && msg.params.name }) }] }'
      : typeof options.toolCallResult === "string"
        ? options.toolCallResult
        : JSON.stringify(options.toolCallResult);
  const handlerLines = options.handlerBody
    ? options.handlerBody.split(/\r?\n/).map((line) => `  ${line}`)
    : [];
  return [
    'const readline = require("node:readline");',
    ...(options.prelude ? [options.prelude] : []),
    'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
    `const initializeResult = ${JSON.stringify(initializeResult)};`,
    `const tools = ${JSON.stringify(tools)};`,
    'rl.on("line", (line) => {',
    "  let msg;",
    "  try { msg = JSON.parse(line); } catch { return; }",
    '  if (!msg || typeof msg !== "object" || msg.id === undefined) return;',
    ...handlerLines,
    "  let result;",
    '  if (msg.method === "initialize") {',
    "    result = initializeResult;",
    '  } else if (msg.method === "tools/list") {',
    "    result = { tools };",
    '  } else if (msg.method === "tools/call") {',
    `    result = ${callResult};`,
    "  }",
    '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");',
    "});",
  ].join("\n");
}

export async function withLoopbackServer<T>(
  handler: http.RequestListener,
  run: (port: number, server: http.Server) => Promise<T> | T,
): Promise<T> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected TCP server address");
  try {
    return await run(address.port, server);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

export interface PostJsonRpcOptions {
  readonly method?: string;
  readonly params?: unknown;
  readonly id?: number | string | null;
  readonly token?: string;
  readonly auth?: string;
  readonly headers?: Record<string, string>;
  readonly timeoutMs?: number;
  readonly body?: Record<string, unknown>;
}

export async function postJsonRpc<T = any>(
  url: string,
  options: PostJsonRpcOptions = {},
): Promise<{ readonly status: number; readonly headers: Headers; readonly text: string; readonly body: T }> {
  const auth = options.auth ?? (options.token !== undefined ? `Bearer ${options.token}` : undefined);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(auth ? { Authorization: auth } : {}),
      ...(options.headers ?? {}),
    },
    body: JSON.stringify(
      options.body ?? {
        jsonrpc: "2.0",
        id: options.id === undefined ? 1 : options.id,
        method: options.method ?? "tools/list",
        ...(options.params !== undefined ? { params: options.params } : {}),
      },
    ),
    ...(options.timeoutMs !== undefined ? { signal: AbortSignal.timeout(options.timeoutMs) } : {}),
  });
  const text = await response.text();
  const body: T = text ? JSON.parse(text) : (undefined as T);
  return { status: response.status, headers: response.headers, text, body };
}

export function makeOpenCodeTool(name: string, overrides?: Record<string, any>): Record<string, any>;
export function makeOpenCodeTool(
  namespace: string,
  name: string,
  description: string,
  execute?: (input: any, context: any) => any,
  extra?: Record<string, any>,
  extraOptions?: Record<string, any>,
): Record<string, any>;
export function makeOpenCodeTool(
  first: string,
  second: string | Record<string, any> = {},
  description?: string,
  execute?: (input: any, context: any) => any,
  extra: Record<string, any> = {},
  extraOptions: Record<string, any> = {},
): Record<string, any> {
  if (typeof second === "string") {
    const namespace = first;
    const name = second;
    return {
      id: `${namespace}_${name}`,
      name,
      description: description ?? name,
      input: { type: "object", properties: {} },
      options: { namespace, ...extraOptions },
      execute: execute ?? (async () => ({ output: { ok: true } })),
      ...extra,
    };
  }
  const {
    namespace = "reg",
    id = `${namespace}_${first}`,
    description: desc = first,
    input = { type: "object", properties: {} },
    options = {},
    execute: fn = async () => ({ output: { ok: true } }),
    ...rest
  } = second;
  return {
    id,
    name: first,
    description: desc,
    input,
    options: { namespace, ...options },
    execute: fn,
    ...rest,
  };
}

export function makeTrackedSubagentChildState(overrides: Record<string, any> = {}) {
  const {
    id = "child-1",
    parentID = "p1",
    parentSessionID,
    agent = "explore",
    model = { providerID: "openai", id: "gpt-5.4" },
    runID = `${id}-run`,
    description,
    metadata,
    time,
    inFlightPrompts = 1,
    ...rest
  } = overrides;
  const resolvedParentID = parentSessionID ?? parentID;
  const child: Record<string, any> = makeSubagentChildState({
    id,
    parentID: resolvedParentID,
    agent,
    model,
    metadata: metadata ?? {
      opencodeAgyClientSubagent: {
        parentSessionID: resolvedParentID,
        agent,
        runID,
        model: `${model.providerID}/${model.id}`,
        ...(description !== undefined ? { description } : {}),
      },
    },
    time: time ?? { busy: Date.now() - 1_000, idle: Date.now() - 2_000 },
    inFlightPrompts,
    ...rest,
  });
  child.complete = (text = "done", options: { readonly finish?: string } = {}) => {
    child.messages.push({ type: "assistant", finish: options.finish ?? "stop", content: [{ type: "text", text }] });
    child.inFlightPrompts = 0;
    flushWaiters(child);
  };
  return child;
}

export async function callSubagentRaw(
  target: {
    readonly broker?: { handleMcpRpc(cap: any, message: unknown, signal: AbortSignal): Promise<any> };
    handleMcpRpc?(cap: any, message: unknown, signal: AbortSignal): Promise<any>;
    nextRpcId?: number;
  },
  cap: any,
  name: "run" | "cancel",
  args: Record<string, unknown>,
  options: { readonly id?: number; readonly signal?: AbortSignal } = {},
) {
  const broker = target.broker ?? target;
  if (typeof broker.handleMcpRpc !== "function") throw new TypeError("callSubagentRaw requires a broker with handleMcpRpc");
  const id = options.id ?? (target.nextRpcId = (target.nextRpcId ?? 0) + 1);
  return await broker.handleMcpRpc(
    cap,
    { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } },
    options.signal ?? new AbortController().signal,
  );
}

export function gateMethodOnce(
  target: Record<string, unknown>,
  method: string,
  gate: Gate,
  when: (...args: any[]) => boolean = () => true,
): void {
  const original = target[method];
  if (typeof original !== "function") throw new TypeError(`Expected ${method} to be a function`);
  const originalFn = original as (...args: any[]) => unknown;
  let gated = false;
  target[method] = async function (this: unknown, ...args: any[]) {
    if (!gated && when(...args)) {
      gated = true;
      gate.markEntered();
      await gate.releasePromise;
    }
    return await originalFn.apply(this, args);
  };
}
