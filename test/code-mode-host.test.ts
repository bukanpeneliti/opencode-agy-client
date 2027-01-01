import { describe, expect, spyOn, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CodeModeHost, isTransientMcpError, splitToolWords, summarizeProcessStderr, type CodeModeLiveToolEvent } from "../src/code-mode-host.js";
import {
  CODE_MODE_BACKGROUND_TIMEOUT_MS,
  CODE_MODE_MAX_OUTPUT_BYTES,
  CODE_MODE_PLUGIN_TOOL_TARGET,
  CODE_MODE_TIMEOUT_MS,
  buildForwardedMcpServers,
  clearCodeModeRuntimeCache,
  isSafeMcpIdentifier,
  parseClampedTimeoutMs,
  prewarmCodeModeRuntime,
  resolveCodeModeMcpTargets,
  resolveCodeModeRuntimeDiagnostic,
  resolveCodeModeRuntimeDiagnosticAsync,
  resolveValidatedProxiedMcpCwd,
  type CodeModeRuntimeProbeResult,
} from "../src/code-mode-config.js";
import { buildCodeModeInstructionBlock, deriveCodeModeSummary, formatCodeModeToolOutput, normalizeToolInput } from "../src/session-tools.js";
import { LoopbackMcpHttpServer, isAllowedLoopbackOrigin, isLoopbackHostHeader, normalizePathKey, sha256, verifyBearerAuthorization, type McpSessionCapability } from "../src/mcp-http.js";
import { callCodeModeRpc, makeGate, makeOpenCodeTool, postJsonRpc, stdioMcpServerScript, withCodeModeHostSession, withTempDir, sleep } from "./helpers/mcp-harness.js";

const UNSAFE_MCP_TOOL_NAMES = ["zebra_read", "../secret", "alpha_read", "dir/tool", "bad\ntool", "get_thing"] as const;
const SAFE_MCP_TOOL_NAMES_SORTED = ["alpha_read", "get_thing", "zebra_read"] as const;

const LOOKUP_INVALID_CASES: ReadonlyArray<{ readonly args: Record<string, unknown>; readonly fragment: string }> = [
  { args: {}, fragment: "Missing required argument: query" },
  { args: { query: 123 }, fragment: "Invalid argument query: expected string" },
  { args: { query: "q", limit: "2" }, fragment: "Invalid argument limit: expected integer" },
  { args: { query: "q", limit: 1.5 }, fragment: "Invalid argument limit: expected integer" },
  { args: { query: "q", enabled: "yes" }, fragment: "Invalid argument enabled: expected boolean" },
  { args: { query: "q", tags: "a" }, fragment: "Invalid argument tags: expected array" },
  { args: { query: "q", opts: [] }, fragment: "Invalid argument opts: expected object" },
  { args: { query: "q", mode: "turbo" }, fragment: 'Invalid argument mode: expected one of "fast", "slow"' },
];
const LOOKUP_VALID_ARGS = { query: "q", limit: 2, enabled: true, tags: ["a"], opts: { x: 1 }, mode: "fast", extra: "allowed" } as const;

const FAKE_MCP_INLINE = `
const readline = require("node:readline");
const fs = require("node:fs");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let catalogVersion = 0;
let listAttempts = 0;
let initAttempts = 0;
let callAttempts = 0;
let initCaps = null;
let rootsResponse = null;
let pendingInitId = null;
function bumpCounter(key) {
  const file = process.env.FAKE_MCP_COUNTER_FILE;
  if (!file) return null;
  let counts = {};
  try { counts = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
  counts[key] = (counts[key] || 0) + 1;
  try { fs.writeFileSync(file, JSON.stringify(counts)); } catch {}
  return counts[key];
}
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg || typeof msg !== "object" || msg.id === undefined) return;
  if (process.env.FAKE_MCP_MODE === "roots" && msg.id === 9001 && typeof msg.method !== "string") {
    rootsResponse = msg;
    if (pendingInitId !== null) {
      const pendingId = pendingInitId;
      pendingInitId = null;
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: pendingId, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-mcp", version: "1.0.0" } } }) + "\\n");
    }
    return;
  }
  if (process.env.FAKE_MCP_MODE === "roots" && msg.method === "initialize") {
    initCaps = msg.params && msg.params.capabilities ? msg.params.capabilities : null;
    pendingInitId = msg.id;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 9001, method: "roots/list", params: {} }) + "\\n");
    const fallbackTimer = setTimeout(() => {
      if (pendingInitId !== null) {
        const pendingId = pendingInitId;
        pendingInitId = null;
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: pendingId, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-mcp", version: "1.0.0" } } }) + "\\n");
      }
    }, 3000);
    if (typeof fallbackTimer.unref === "function") fallbackTimer.unref();
    return;
  }
  let delay = msg.method === "initialize" ? 45 : 15;
  if (msg.method === "tools/call" && msg.params && msg.params.arguments && typeof msg.params.arguments.delayMs === "number") delay = msg.params.arguments.delayMs;
  if (msg.method === "tools/call" && msg.params && msg.params.arguments && typeof msg.params.arguments.setCatalogVersion === "number") {
    catalogVersion = Math.max(catalogVersion, msg.params.arguments.setCatalogVersion);
    if (msg.params.arguments.notify === true) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }) + String.fromCharCode(10));
  }
  setTimeout(() => {
    if (msg.method === "initialize" && process.env.FAKE_MCP_MODE === "flaky-init") {
      initAttempts += 1;
      const sharedInitAttempts = bumpCounter("init");
      const attempts = sharedInitAttempts === null ? initAttempts : sharedInitAttempts;
      if (attempts <= 2) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: 503, message: "transient initialize failure" } }) + "\\n"); return; }
    }
    if (msg.method === "initialize" && process.env.FAKE_MCP_MODE === "respawn-init") {
      initAttempts += 1;
      const sharedRespawnAttempts = bumpCounter("init");
      const attempts = sharedRespawnAttempts === null ? initAttempts : sharedRespawnAttempts;
      if (attempts <= 1) process.exit(3);
    }
    if (msg.method === "initialize" && process.env.FAKE_MCP_MODE === "deterministic-init") {
      initAttempts += 1;
      bumpCounter("init");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "deterministic initialize failure" } }) + "\\n");
      return;
    }
    if (msg.method === "tools/list" && process.env.FAKE_MCP_MODE === "deterministic-list") {
      listAttempts += 1;
      bumpCounter("list");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "deterministic list failure" } }) + "\\n");
      return;
    }
    if (msg.method === "tools/list" && process.env.FAKE_MCP_MODE === "flaky-list") {
      listAttempts += 1;
      if (listAttempts <= 2) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: 503, message: "transient list failure" } }) + "\\n"); return; }
    }
    if (msg.method === "tools/call" && msg.params && msg.params.arguments && typeof msg.params.arguments.rpcErrorCode === "number") {
      const rpcArgs = msg.params.arguments;
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: rpcArgs.rpcErrorCode, message: typeof rpcArgs.rpcErrorMessage === "string" ? rpcArgs.rpcErrorMessage : "rpc boom" } }) + "\\n");
      return;
    }
    if (msg.method === "tools/call" && process.env.FAKE_MCP_MODE === "flaky-call") {
      callAttempts += 1;
      if (callAttempts <= 1) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "transient call failure" } }) + "\\n"); return; }
    }
    if (msg.method === "tools/call" && process.env.FAKE_MCP_MODE === "validated") bumpCounter("call");
    let result = {};
    if (msg.method === "initialize") {
      result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-mcp", version: "1.0.0" } };
    } else if (msg.method === "tools/list") {
      const tool = (name, annotations) => ({ name, description: name, inputSchema: { type: "object", properties: {} }, ...(annotations ? { annotations } : {}) });
      result = {
        tools: [
          tool("ping_read", { readOnlyHint: true, destructiveHint: false }),
          tool("get_weather"),
          tool("list_items"),
          tool("mutate_records"),
          tool("charge_card"),
          tool("archive_item"),
          tool("create_report"),
          tool("custom_widget"),
          tool("get_secret_things", { destructiveHint: true }),
          tool("list_dangerous", { readOnlyHint: false })
        ]
      };
      if (process.env.FAKE_MCP_MODE === "alt") {
        const alt = [
          tool("ping_read", { readOnlyHint: true, destructiveHint: false }),
          tool("get_weather")
        ];
        if (catalogVersion >= 1) alt.push(tool("fresh_read", { readOnlyHint: true, destructiveHint: false }));
        if (catalogVersion >= 2) alt.push(tool("fresh_read_v2", { readOnlyHint: true, destructiveHint: false }));
        if (catalogVersion >= 3) alt.push(tool("fresh_read_v3", { readOnlyHint: true, destructiveHint: false }));
        result = { tools: alt };
      }
      if (process.env.FAKE_MCP_MODE === "malformed") {
        result = {
          tools: [
            null,
            "bad",
            42,
            {},
            { name: 42, description: "numeric name", inputSchema: { type: "object", properties: {} } },
            { name: "   ", description: "blank name", inputSchema: { type: "object", properties: {} } },
            { name: "get_ok", title: "Get OK", description: "ok tool", inputSchema: "bad", annotations: "bad" },
            { name: "create_report", title: "Create Report", description: "report tool", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true, idempotentHint: true } },
            { name: "get_secret_things", description: "secret tool", inputSchema: { type: "object", properties: {} }, annotations: { destructiveHint: true } },
            { name: "list_dangerous", description: "dangerous tool", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: false } },
            { name: "terminal_search", description: "terminal tool", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }
          ]
        };
      }
      if (process.env.FAKE_MCP_MODE === "unsafe-names") {
        result = {
          tools: ${JSON.stringify(UNSAFE_MCP_TOOL_NAMES)}.map((name) => tool(name, { readOnlyHint: true }))
        };
      }
      if (process.env.FAKE_MCP_MODE === "validated") {
        result = {
          tools: [
            {
              name: "validated_lookup",
              description: "validated lookup",
              inputSchema: {
                type: "object",
                properties: {
                  query: { type: "string" },
                  limit: { type: "integer" },
                  enabled: { type: "boolean" },
                  tags: { type: "array" },
                  opts: { type: "object" },
                  mode: { type: "string", enum: ["fast", "slow"] }
                },
                required: ["query"]
              },
              annotations: { readOnlyHint: true }
            }
          ]
        };
      }
    } else if (msg.method === "tools/call") {
      const args = msg.params && msg.params.arguments ? msg.params.arguments : {};
      if (args.echoState === true) {
        result = { content: [{ type: "text", text: JSON.stringify({ ok: true, capabilities: initCaps, rootsResponse }) }] };
      } else if (typeof args.rawJsonText === "string") {
        result = { content: [{ type: "text", text: args.rawJsonText }] };
      } else if (args.structuredError !== undefined) {
        result = { isError: true, content: [{ type: "text", text: "plain error text" }], structuredContent: args.structuredError };
      } else if (args.structured !== undefined) {
        result = { content: [{ type: "text", text: "ignored fallback" }], structuredContent: args.structured };
      } else {
        result = { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
      }
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
  }, delay);
});
`;

interface ScenarioState {
  readonly servers: Array<readonly [string, any]>;
  websearchDisabled: boolean;
  providersDelayMs: number;
  providersStarted: number;
  websearchQueries: number;
  readonly syntheticCalls: Array<Record<string, any>>;
}

function makeScenarioHost(): { readonly cwd: string; readonly host: CodeModeHost; readonly state: ScenarioState } {
  const cwd = process.cwd();
  const state: ScenarioState = {
    servers: [
      ["fake", { type: "local", enabled: true, command: [process.execPath, "-e", FAKE_MCP_INLINE] }],
      [
        "fakealt",
        {
          type: "local",
          enabled: true,
          command: [process.execPath, "-e", FAKE_MCP_INLINE],
          environment: { FAKE_MCP_MODE: "alt" },
        },
      ],
    ],
    websearchDisabled: false,
    providersDelayMs: 0,
    providersStarted: 0,
    websearchQueries: 0,
    syntheticCalls: [],
  };
  const host = new CodeModeHost(
    cwd,
    { enabled: true, mcpAllow: ["fake", "fakealt"] },
    () => state.servers,
    {
      isWebsearchDisabled: () => state.websearchDisabled,
      websearch: {
        providers: async () => {
          state.providersStarted += 1;
          if (state.providersDelayMs > 0) await sleep(state.providersDelayMs);
          return { data: [{ id: "tavily", name: "Tavily" }] };
        },
        query: async () => {
          state.websearchQueries += 1;
          return { data: { providerID: "tavily", results: [] } };
        },
      },
      permission: { assert: async () => {} },
      session: {
        synthetic: async (input: Record<string, any>) => {
          state.syntheticCalls.push(input);
          return {};
        },
      },
    } as any,
    () => "build",
  );
  return { cwd, host, state };
}

function makeCounterFile(prefix: string): { readonly dir: string; readonly file: string; readonly read: () => Record<string, number> } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const file = path.join(dir, "counts.json");
  return {
    dir,
    file,
    read: () => {
      try { return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, number>; } catch { return {}; }
    },
  };
}

const removeCounterDir = (dir: string): void => { fs.rmSync(dir, { recursive: true, force: true }); };

async function callToolRaw(target: { readonly url: string; readonly auth: string }, name: string, args: Record<string, unknown>): Promise<string> {
  try {
    const res = await fetch(target.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: target.auth },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    return await res.text().catch(() => "");
  } catch (err) {
    return `err:${err instanceof Error ? err.message : String(err)}`;
  }
}

async function callExecute(target: { readonly url: string; readonly auth: string }, code: string, extra: Record<string, unknown> = {}): Promise<string> {
  return callToolRaw(target, "execute", { code, ...extra });
}

interface ExecuteOutcome {
  readonly ok: boolean;
  readonly result?: any;
  readonly error?: string;
}

function parseToolOutcome(body: string): ExecuteOutcome {
  if (body.startsWith("err:")) return { ok: false, error: body };
  try {
    const parsed = JSON.parse(body);
    if (parsed?.error && typeof parsed.error === "object" && typeof parsed.error.message === "string") {
      return { ok: false, error: parsed.error.message };
    }
    const text = parsed?.result?.content?.[0]?.text;
    if (typeof text !== "string") return { ok: false, error: String(text ?? body) };
    const payload = JSON.parse(text);
    if (parsed?.result?.isError === true) {
      const message = payload && typeof payload === "object" && typeof payload.error === "string" ? payload.error : text;
      return { ok: false, error: message };
    }
    if (payload && typeof payload === "object" && typeof payload.error === "string") {
      return { ok: false, error: payload.error };
    }
    const result = payload && typeof payload === "object" && "result" in payload ? payload.result : payload;
    return { ok: true, result };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function runExecute(target: { readonly url: string; readonly auth: string }, code: string, extra: Record<string, unknown> = {}): Promise<ExecuteOutcome> {
  return parseToolOutcome(await callExecute(target, code, extra));
}

async function runCancel(target: { readonly url: string; readonly auth: string }, jobId: string): Promise<ExecuteOutcome> {
  return parseToolOutcome(await callToolRaw(target, "cancel", { jobId }));
}

async function runWait(target: { readonly url: string; readonly auth: string }, args: Record<string, unknown> = {}): Promise<ExecuteOutcome> {
  return parseToolOutcome(await callToolRaw(target, "wait", args));
}

async function waitForJobWaiters(host: any, count = 1, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while ((host.jobWaiters?.size ?? 0) < count) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${count} job waiter(s); got ${host.jobWaiters?.size ?? 0}`);
    await sleep(10);
  }
}

async function waitForSynthetic(state: ScenarioState, count = 1, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (state.syntheticCalls.length < count) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${count} synthetic call(s); got ${state.syntheticCalls.length}`);
    await sleep(10);
  }
}

async function settleWithin(promises: Promise<unknown>[], ms: number): Promise<"settled" | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.allSettled(promises).then(() => "settled" as const),
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type McpTarget = { readonly url: string; readonly auth: string };
type ScenarioHost = ReturnType<typeof makeScenarioHost>;

interface HostSpec {
  readonly cwd?: string;
  readonly options?: any;
  readonly servers?: () => ReadonlyArray<readonly [string, any]>;
  readonly ctx?: any;
  readonly getSessionAgent?: (sessionID: string) => string | undefined;
  readonly isReadOnlySession?: (sessionID: string) => boolean;
  readonly cleanup?: () => void | Promise<void>;
}

interface BridgedHostConfig {
  readonly namespace?: string;
  readonly ctx?: Record<string, unknown>;
  readonly options?: Record<string, unknown>;
  readonly servers?: () => ReadonlyArray<readonly [string, any]>;
}

async function buildMcpTarget(host: CodeModeHost, session: string, cwd: string): Promise<McpTarget> {
  const server = await host.buildMcpServer(session, cwd);
  expect(server).toBeDefined();
  return { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
}

async function withScenarioHost(fn: (s: ScenarioHost) => Promise<void> | void): Promise<void> {
  const s = makeScenarioHost();
  try {
    await fn(s);
  } finally {
    await s.host.dispose().catch(() => {});
  }
}

async function withScenarioTarget(fn: (s: ScenarioHost, target: McpTarget) => Promise<void> | void, session = "s1"): Promise<void> {
  await withScenarioHost(async (s) => {
    await fn(s, await buildMcpTarget(s.host, session, s.cwd));
  });
}

function createTestHost(cwd: string, spec: HostSpec = {}): CodeModeHost {
  return new CodeModeHost(
    cwd,
    spec.options ?? { enabled: true },
    spec.servers ?? (() => []),
    spec.ctx,
    "getSessionAgent" in spec ? spec.getSessionAgent : () => "build",
    spec.isReadOnlySession,
  );
}

async function withHost(fn: (host: CodeModeHost, cwd: string) => Promise<void> | void, spec: HostSpec = {}): Promise<void> {
  const cwd = spec.cwd ?? process.cwd();
  const host = createTestHost(cwd, spec);
  try {
    await fn(host, cwd);
  } finally {
    await host.dispose().catch(() => {});
    await spec.cleanup?.();
  }
}

function makeRegisteredTool(name: string, overrides: Record<string, unknown> = {}): any {
  return makeOpenCodeTool(name, { namespace: "reg", ...overrides });
}

function makeBridgedHost(cwd: string, handlers: () => any[], config: BridgedHostConfig = {}): CodeModeHost {
  const namespace = config.namespace ?? "reg";
  return new CodeModeHost(
    cwd,
    { enabled: true, mcpAllow: [namespace], ...config.options },
    config.servers ?? (() => [[namespace, { type: "remote", url: "https://mcp.example.com" }]]),
    { tool: { list: async () => handlers() }, ...config.ctx } as unknown as ConstructorParameters<typeof CodeModeHost>[3],
    () => "build",
  );
}

async function withBridgedHost(
  fn: (host: CodeModeHost, cwd: string) => Promise<void> | void,
  handlers: () => any[],
  config: BridgedHostConfig = {},
): Promise<void> {
  const cwd = process.cwd();
  const host = makeBridgedHost(cwd, handlers, config);
  try {
    await fn(host, cwd);
  } finally {
    await host.dispose().catch(() => {});
  }
}

function fakeMcpEntry(mode?: string, env: Record<string, string> = {}, extra: Record<string, unknown> = {}): any {
  const environment = { ...(mode ? { FAKE_MCP_MODE: mode } : {}), ...env };
  return {
    type: "local",
    enabled: true,
    command: [process.execPath, "-e", FAKE_MCP_INLINE],
    ...(Object.keys(environment).length ? { environment } : {}),
    ...extra,
  };
}

function fakeMcpSpec(name: string, mode?: string, env: Record<string, string> = {}, options: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): HostSpec {
  return {
    options: { enabled: true, mcpAllow: [name], ...options },
    servers: () => [[name, fakeMcpEntry(mode, env, extra)]],
  };
}

async function runExecuteRpc(host: CodeModeHost, session: string, cwd: string, code: string, extra: Record<string, unknown> = {}): Promise<ExecuteOutcome> {
  return runExecute(await buildMcpTarget(host, session, cwd), code, extra);
}

function expectExecuteOk(outcome: ExecuteOutcome): any {
  expect(outcome.ok).toBe(true);
  expect(outcome.result?.ok).toBe(true);
  return outcome.result;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000, intervalMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await sleep(intervalMs);
}

async function waitForProcessExit(child: any, timeoutMs = 2_000): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    child.once("exit", () => { clearTimeout(timer); resolve(); });
  });
  return child.exitCode !== null || child.signalCode !== null;
}

function spyWorkerSpawns(hostAny: any, mode: "child" | "pid" = "child"): any[] {
  const spawned: any[] = [];
  const origSpawnWorker = hostAny.spawnWorkerProcess.bind(hostAny);
  hostAny.spawnWorkerProcess = (nodeBinary: string, workspaceRoot: string) => {
    const child = origSpawnWorker(nodeBinary, workspaceRoot);
    if (mode === "child") spawned.push(child);
    else if (typeof child.pid === "number") spawned.push(child.pid);
    return child;
  };
  return spawned;
}

describe("CodeModeHost live MCP reconciliation and notification scenarios", () => {
  test("reconcileProxiedClients updates live servers without interrupting unchanged active calls", () => withScenarioTarget(async (s, target) => {
      const scenarioHost = s.host as any;
      const prime = await runExecute(target, "return await tools.fakealt.ping_read({ delayMs: 0 });");
      expect(prime.ok).toBe(true);
      expect(prime.result?.ok).toBe(true);
      expect(scenarioHost.proxiedClients.has("fakealt")).toBe(true);
      const slowFakeP = runExecute(target, "return await tools.fake.get_weather({ delayMs: 220 });");
      await sleep(40);
      scenarioHost.updateOptions({ enabled: true, mcpAllow: ["fake"] });
      await scenarioHost.reconcileProxiedClients();
      const slowFake = await slowFakeP;
      expect(slowFake.ok).toBe(true);
      expect(slowFake.result?.ok).toBe(true);
      expect(scenarioHost.proxiedClients.has("fakealt")).toBe(false);
      expect(scenarioHost.getProxiedMcpNames().join(",")).toBe("fake");
      scenarioHost.updateOptions({ enabled: true, mcpAllow: ["fake", "fakealt"] });
      const reconnect = await runExecute(target, "return await tools.fakealt.ping_read({ delayMs: 0 });");
      expect(reconnect.ok).toBe(true);
      expect(reconnect.result?.ok).toBe(true);
      const slowAltP = runExecute(target, "return await tools.fakealt.ping_read({ delayMs: 260 });");
      await sleep(50);
      scenarioHost.updateOptions({ enabled: true, mcpAllow: ["fake"] });
      const reconcileP = scenarioHost.reconcileProxiedClients();
      expect(await settleWithin([slowAltP, reconcileP], 3000)).toBe("settled");
      expect(scenarioHost.proxiedClients.has("fakealt")).toBe(false);
  }));

  test("reconcile racing dispose settles and leaves no proxied clients, workers, or live server", () => withScenarioTarget(async (s, target) => {
      const scenarioHost = s.host as any;
      const prime = await runExecute(target, "return await tools.fake.get_weather({ delayMs: 0 });");
      expect(prime.ok).toBe(true);
      expect(prime.result?.ok).toBe(true);
      const activeP = runExecute(target, "return await tools.fake.get_weather({ delayMs: 240 });");
      await sleep(40);
      scenarioHost.updateOptions({ enabled: true, mcpAllow: ["fakealt"] });
      const reconcileP = scenarioHost.reconcileProxiedClients().catch(() => undefined);
      const disposeP = s.host.dispose();
      expect(await settleWithin([activeP, reconcileP, disposeP], 4000)).toBe("settled");
      await disposeP;
      expect(scenarioHost.server.disposed).toBe(true);
      expect(scenarioHost.proxiedClients.size).toBe(0);
      expect(scenarioHost.activeWorkers.size).toBe(0);
      await s.host.dispose();
  }));

  test("catalog invalidation and list_changed notifications refresh tools while concurrent calls survive", () => withScenarioTarget(async (s, target) => {
      const scenarioHost = s.host as any;
      const prime = await runExecute(
        target,
        "return await tools.fakealt.ping_read({ setCatalogVersion: 1, notify: false, delayMs: 0 });",
      );
      expect(prime.ok).toBe(true);
      expect(prime.result?.ok).toBe(true);
      expect(scenarioHost.proxiedClients.has("fakealt")).toBe(true);
      const staleSearch = await runExecute(
        target,
        'const found = await search({ server: "fakealt" }); return found.map((item) => item.tool);',
      );
      expect(staleSearch.ok).toBe(true);
      expect(Array.isArray(staleSearch.result)).toBe(true);
      expect(staleSearch.result).not.toContain("fresh_read");
      scenarioHost.invalidateProxiedToolList("fakealt");
      const call1 = runExecute(target, "return await tools.fakealt.ping_read({ delayMs: 180 });");
      const call2 = runExecute(target, "return await tools.fakealt.ping_read({ delayMs: 180 });");
      await sleep(30);
      scenarioHost.invalidateProxiedToolList();
      const [r1, r2] = await Promise.all([call1, call2]);
      expect(r1.ok).toBe(true);
      expect(r1.result?.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(r2.result?.ok).toBe(true);
      const refreshedSearch = await runExecute(
        target,
        'const found = await search({ server: "fakealt" }); return found.map((item) => item.tool);',
      );
      expect(refreshedSearch.ok).toBe(true);
      expect(Array.isArray(refreshedSearch.result)).toBe(true);
      expect(refreshedSearch.result).toContain("fresh_read");
      const notifyCall = await runExecute(
        target,
        "return await tools.fakealt.ping_read({ setCatalogVersion: 2, notify: true, delayMs: 0 });",
      );
      expect(notifyCall.ok).toBe(true);
      expect(notifyCall.result?.ok).toBe(true);
      const afterNotify = await runExecute(
        target,
        'const found = await search({ server: "fakealt" }); return found.map((item) => item.tool);',
      );
      expect(afterNotify.ok).toBe(true);
      expect(Array.isArray(afterNotify.result)).toBe(true);
      expect(afterNotify.result).toContain("fresh_read_v2");
      const silentV3 = await runExecute(
        target,
        "return await tools.fakealt.ping_read({ setCatalogVersion: 3, notify: false, delayMs: 0 });",
      );
      expect(silentV3.ok).toBe(true);
      expect(silentV3.result?.ok).toBe(true);
      scenarioHost.invalidateProxiedToolList();
      const afterAll = await runExecute(
        target,
        'const found = await search({ server: "fakealt" }); return found.map((item) => item.tool);',
      );
      expect(afterAll.ok).toBe(true);
      expect(Array.isArray(afterAll.result)).toBe(true);
      expect(afterAll.result).toContain("fresh_read_v3");
  }));

  test("websearch toggle during in-flight provider lookup resets state and tracks enablement", () => withScenarioHost(async (s) => {
    const state = s.state;
      state.websearchDisabled = false;
      state.providersDelayMs = 80;
      state.providersStarted = 0;
      const refreshP = s.host.refreshWebsearchState(s.cwd);
      const deadline = Date.now() + 1000;
      while (state.providersStarted === 0 && Date.now() < deadline) await sleep(5);
      expect(state.providersStarted).toBeGreaterThan(0);
      state.websearchDisabled = true;
      expect(await refreshP).toBe(false);
      expect(s.host.getOpenCodeToolNames().includes("websearch")).toBe(false);
      state.providersDelayMs = 0;
      state.websearchDisabled = false;
      expect(await s.host.refreshWebsearchState(s.cwd)).toBe(true);
      expect(s.host.getOpenCodeToolNames().includes("websearch")).toBe(true);
      state.websearchDisabled = true;
      expect(s.host.getOpenCodeToolNames().includes("websearch")).toBe(false);
      expect(await s.host.refreshWebsearchState(s.cwd)).toBe(false);
    state.websearchDisabled = false;
    state.providersDelayMs = 0;
  }));

  test("execute with background: true returns a running job and delivers a scrubbed completion notice", () => withScenarioTarget(async (s, target) => {
      const res = await runExecute(
        target,
        'await tools.fake.get_weather({ delayMs: 150 }); return { answer: 42, token: "sk-ant-api03-abcdefghijklmnop" };',
        { background: true },
      );
      expect(res.ok).toBe(true);
      expect(res.result.status).toBe("running");
      expect(res.result.jobId).toMatch(/^cm-\d+$/);
      expect(typeof res.result.elapsedMs).toBe("number");
      expect(res.result.message).toContain(res.result.jobId);
      expect(res.result.message).toContain("Code Mode script is running in the background");
      expect(res.result.message).toContain('<background-result kind="codemode">');
      expect(res.result.message).toContain("Do not poll, sleep, or re-run it.");
      expect(s.state.syntheticCalls.length).toBe(0);
      await waitForSynthetic(s.state);
      const notice = s.state.syntheticCalls[0]!;
      expect(notice.sessionID).toBe("s1");
      expect(notice.description).toBe("opencode-agy-client Code Mode background result");
      expect(notice.delivery).toBe("queue");
      expect(notice.resume).toBe(true);
      expect(notice.text).toContain(`<background-result kind="codemode" jobId="${res.result.jobId}">`);
      expect(notice.text).toContain('"answer":42');
      expect(notice.text).toContain("</background-result>");
      expect(notice.text).not.toContain("sk-ant-api03-abcdefghijklmnop");
      expect((s.host as any).activeJobs.size).toBe(0);
  }));

  test("execute with background: true and a syntax error rejects without a jobId or background notice", () => withScenarioTarget(async (s, target) => {
      const hostAny = s.host as any;
      const cap = hostAny.server.capabilities.get("s1");
      const directErr = await hostAny
        .runInWorker(cap, "const broken = (", new AbortController().signal, { foregroundTimeoutMs: 5_000, background: true })
        .catch((e: unknown) => e);
      expect(directErr).toBeInstanceOf(Error);
      expect((directErr as Error).name).toBe("CodeModeDiagnosticError");
      expect(String((directErr as Error).message)).toContain("SyntaxError");
      expect(hostAny.activeJobs.size).toBe(0);
      expect(s.state.syntheticCalls.length).toBe(0);
      const res = await runExecute(target, "const broken = (", { background: true });
      expect(res.ok).toBe(false);
      expect(res.result?.jobId).toBeUndefined();
      expect(res.result?.status).toBeUndefined();
      expect(String(res.error ?? "")).toContain("SyntaxError");
      await sleep(50);
      expect(hostAny.activeJobs.size).toBe(0);
      expect(s.state.syntheticCalls.length).toBe(0);
  }));

  test("execute with background: true and valid fast code returns a running job and notifies on completion", () => withScenarioTarget(async (s, target) => {
      const res = await runExecute(target, "return { ok: true }", { background: true });
      expect(res.ok).toBe(true);
      expect(res.result.status).toBe("running");
      expect(res.result.jobId).toMatch(/^cm-\d+$/);
      await waitForSynthetic(s.state);
      const notice = s.state.syntheticCalls[0]!;
      expect(notice.text).toContain(`<background-result kind="codemode" jobId="${res.result.jobId}">`);
      expect(notice.text).toContain('"ok":true');
      expect(notice.text).toContain("</background-result>");
      expect((s.host as any).activeJobs.size).toBe(0);
  }));

  test("execute exceeding foreground timeout hands off to background and notifies on completion", () => withScenarioTarget(async (s, target) => {
      const started = Date.now();
      const res = await runExecute(
        target,
        'const r = await tools.fake.get_weather({ delayMs: 1400 }); return { late: true, ok: r.ok };',
        { timeout: 1_000 },
      );
      const elapsed = Date.now() - started;
      expect(res.ok).toBe(true);
      expect(res.result.status).toBe("running");
      expect(res.result.jobId).toMatch(/^cm-\d+$/);
      expect(elapsed).toBeGreaterThanOrEqual(900);
      expect(elapsed).toBeLessThan(3_000);
      expect(s.state.syntheticCalls.length).toBe(0);
      await waitForSynthetic(s.state, 1, 5_000);
      const notice = s.state.syntheticCalls[0]!;
      expect(notice.text).toContain(`<background-result kind="codemode" jobId="${res.result.jobId}">`);
      expect(notice.text).toContain('"late":true');
      expect(notice.text).toContain('"ok":true');
      expect((s.host as any).activeJobs.size).toBe(0);
  }));

  test("background completion notices are capped to CODE_MODE_MAX_OUTPUT_BYTES", () => withScenarioTarget(async (s, target) => {
      const res = await runExecute(target, 'return "y".repeat(512 * 1024 - 64);', { background: true });
      expect(res.ok).toBe(true);
      await waitForSynthetic(s.state);
      const text = String(s.state.syntheticCalls[0]!.text ?? "");
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(512 * 1024);
      expect(text).toContain(`<background-result kind="codemode" jobId="${res.result.jobId}">`);
      expect(text).toContain("truncated: background result exceeds");
      expect(text.endsWith("</background-result>")).toBe(true);
  }));

  test("buildBackgroundResultText keeps head and tail with UTF-8 safety so trailing logs and completedCalls survive", () => withScenarioHost(async (s) => {
      const hostAny = s.host as any;
      const headPrefix = '{"result":"HEAD_START_';
      const filler = "€😀".repeat(120_000);
      const tailSuffix = '","logs":["final-log-entry"],"completedCalls":[{"tool":"fake.ok"}]}';
      const body = `${headPrefix}${filler}${tailSuffix}`;
      const text = hostAny.buildBackgroundResultText("cm-utf8", body) as string;
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(512 * 1024);
      expect(text).not.toContain("\uFFFD");
      expect(text).toContain(headPrefix);
      expect(text).toContain("truncated: background result exceeds");
      expect(text).toContain("final-log-entry");
      expect(text).toContain('"completedCalls":[{"tool":"fake.ok"}]');
      expect(text.endsWith("</background-result>")).toBe(true);
  }));

  test("invalidateProxiedToolList and reconcileProxiedClients preserve unrelated OpenCode list caches while updateOptions and dispose clear them", () => withScenarioHost(async (s) => {
      const hostAny = s.host as any;
      const future = Date.now() + 60_000;
      hostAny.openCodeModelsListCache.set("k", { expiresAt: future, promise: Promise.resolve({}) });
      hostAny.openCodeReferencesListCache.set("k", { expiresAt: future, promise: Promise.resolve([]) });
      hostAny.openCodeSkillsListCache.set("k", { expiresAt: future, promise: Promise.resolve([]) });
      hostAny.openCodeAgentsListCache.set("k", { expiresAt: future, promise: Promise.resolve([]) });
      hostAny.searchCatalogCache.set("k", {});

      hostAny.invalidateProxiedToolList("fake");
      expect(hostAny.searchCatalogCache.size).toBe(0);
      expect(hostAny.openCodeModelsListCache.size).toBe(1);
      expect(hostAny.openCodeReferencesListCache.size).toBe(1);
      expect(hostAny.openCodeSkillsListCache.size).toBe(1);
      expect(hostAny.openCodeAgentsListCache.size).toBe(1);

      hostAny.searchCatalogCache.set("k2", {});
      await s.host.reconcileProxiedClients();
      expect(hostAny.searchCatalogCache.size).toBe(0);
      expect(hostAny.openCodeModelsListCache.size).toBe(1);
      expect(hostAny.openCodeReferencesListCache.size).toBe(1);
      expect(hostAny.openCodeSkillsListCache.size).toBe(1);
      expect(hostAny.openCodeAgentsListCache.size).toBe(1);

      s.host.updateOptions({});
      expect(hostAny.openCodeModelsListCache.size).toBe(0);
      expect(hostAny.openCodeReferencesListCache.size).toBe(0);
      expect(hostAny.openCodeSkillsListCache.size).toBe(0);
      expect(hostAny.openCodeAgentsListCache.size).toBe(0);

      hostAny.openCodeModelsListCache.set("k", { expiresAt: future, promise: Promise.resolve({}) });
      hostAny.openCodeReferencesListCache.set("k", { expiresAt: future, promise: Promise.resolve([]) });
      hostAny.openCodeSkillsListCache.set("k", { expiresAt: future, promise: Promise.resolve([]) });
      hostAny.openCodeAgentsListCache.set("k", { expiresAt: future, promise: Promise.resolve([]) });
      await s.host.dispose();
      expect(hostAny.openCodeModelsListCache.size).toBe(0);
      expect(hostAny.openCodeReferencesListCache.size).toBe(0);
      expect(hostAny.openCodeSkillsListCache.size).toBe(0);
      expect(hostAny.openCodeAgentsListCache.size).toBe(0);
  }));

  test("cancel terminates an active background job, suppresses its notice, and rejects cross-session cancel", () => withScenarioHost(async (s) => {
      const s1 = await buildMcpTarget(s.host, "s1", s.cwd);
      const s2 = await buildMcpTarget(s.host, "s2", s.cwd);
      const started = await runExecute(
        s1,
        'const r = await tools.fake.get_weather({ delayMs: 900 }); return r.ok ? "should-not-arrive" : "unexpected";',
        { background: true },
      );
      expect(started.ok).toBe(true);
      const jobId = started.result.jobId as string;
      const cross = await runCancel(s2, jobId);
      expect(cross.ok).toBe(false);
      expect(String(cross.error)).toContain(jobId);
      expect((s.host as any).activeJobs.has(jobId)).toBe(true);
      const cancelled = await runCancel(s1, jobId);
      expect(cancelled.ok).toBe(true);
      expect(cancelled.result).toEqual({ jobId, cancelled: true });
      expect((s.host as any).activeJobs.has(jobId)).toBe(false);
      expect((s.host as any).activeWorkers.size).toBe(0);
      expect(await settleWithin([...(s.host as any).pendingTerminations], 2_000)).toBe("settled");
      await sleep(1_100);
      expect(s.state.syntheticCalls.length).toBe(0);
  }));

  test("tools/list includes the read-only wait tool and documents wait in tool and instruction text", () => withScenarioTarget(async (s, target) => {
      const listed = (await postJsonRpc(target.url, { auth: target.auth, method: "tools/list", params: {} })).body;
      const names = (listed.result.tools as Array<{ name: string }>).map((t) => t.name);
      expect(names).toContain("execute");
      expect(names).toContain("wait");
      expect(names).toContain("cancel");
      const waitTool = (listed.result.tools as any[]).find((t) => t.name === "wait");
      expect(waitTool.title).toBe("Wait for Code Mode Job");
      expect(waitTool.description).toContain("background Code Mode job");
      expect(waitTool.description).toContain("without a duplicate");
      expect(waitTool.description).toContain("Omit jobId");
      expect(waitTool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false });
      expect(waitTool.inputSchema.properties.jobId.description).toContain("Optional background Code Mode job ID returned by execute");
      expect(waitTool.inputSchema.properties.timeoutMs.type).toBe("integer");
      expect(waitTool.inputSchema.properties.timeoutMs.minimum).toBe(1);
      expect(waitTool.inputSchema.properties.timeoutMs.maximum).toBe(270_000);
      expect(waitTool.inputSchema.properties.timeoutMs.description).toBe("Maximum wait time in milliseconds (default 120000, max 270000).");
      const hostAny = s.host as any;
      expect(hostAny.buildToolDefinition([]).description).toContain("wait({ jobId?");
      expect(hostAny.buildToolDefinition([]).description).toContain("cancel({ jobId })");
      expect(buildCodeModeInstructionBlock([], [])).toContain("`wait({ jobId?, timeoutMs? })`");
      expect(buildCodeModeInstructionBlock([], [])).toContain("duplicate notification");
      const badJobId = await runWait(target, { jobId: "   " });
      expect(badJobId.ok).toBe(false);
      expect(String(badJobId.error)).toContain("jobId must be a non-empty string");
      for (const timeoutMs of [0, -1, 1.5, "40"]) {
        const badTimeout = await runWait(target, { timeoutMs });
        expect(badTimeout.ok).toBe(false);
        expect(String(badTimeout.error)).toContain("timeoutMs must be a positive integer");
      }
      const idle = await runWait(target, {});
      expect(idle.ok).toBe(true);
      expect(idle.result).toEqual({ status: "idle", message: "No active background Code Mode jobs for this session." });
  }));

  test("wait({ jobId }) on a running background job returns its output in-turn and suppresses the background notice", () => withScenarioTarget(async (s, target) => {
      const started = await runExecute(target, 'const r = await tools.fake.get_weather({ delayMs: 400 }); return { answer: 42, ok: r.ok };', { background: true });
      expect(started.ok).toBe(true);
      expect(started.result.status).toBe("running");
      expect(started.result.message).toContain("Call wait({ jobId }) if you have no other work");
      const jobId = started.result.jobId as string;
      const waited = await runWait(target, { jobId });
      expect(waited.ok).toBe(true);
      expect(waited.result).toEqual({ status: "completed", jobId, output: { result: { answer: 42, ok: true } } });
      await sleep(80);
      expect(s.state.syntheticCalls.length).toBe(0);
      const hostAny = s.host as any;
      expect(hostAny.activeJobs.size).toBe(0);
      expect(hostAny.jobWaiters.size).toBe(0);
      expect(hostAny.completedJobs.size).toBe(0);
  }));

  test("wait({}) returns the first completing background job, suppresses only that notice, then reports idle", () => withScenarioTarget(async (s, target) => {
      const first = await runExecute(target, 'await tools.fake.get_weather({ delayMs: 300 }); return { which: "first" };', { background: true });
      const second = await runExecute(target, 'await tools.fake.get_weather({ delayMs: 900 }); return { which: "second" };', { background: true });
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      const waited = await runWait(target, {});
      expect(waited.ok).toBe(true);
      expect(waited.result).toEqual({ status: "completed", jobId: first.result.jobId, output: { result: { which: "first" } } });
      expect(s.state.syntheticCalls.length).toBe(0);
      await waitForSynthetic(s.state, 1, 5_000);
      expect(s.state.syntheticCalls.length).toBe(1);
      expect(s.state.syntheticCalls[0]!.text).toContain(`<background-result kind="codemode" jobId="${second.result.jobId}">`);
      expect(s.state.syntheticCalls[0]!.text).toContain('"which":"second"');
      const idle = await runWait(target, {});
      expect(idle.ok).toBe(true);
      expect(idle.result).toEqual({ status: "idle", message: "No active background Code Mode jobs for this session." });
      expect((s.host as any).jobWaiters.size).toBe(0);
  }));

  test("wait timeout detaches cleanly, the job later delivers its notice, and a later wait returns the cached notified result", () => withScenarioTarget(async (s, target) => {
      const started = await runExecute(target, 'await tools.fake.get_weather({ delayMs: 600 }); return { late: true };', { background: true });
      expect(started.ok).toBe(true);
      const jobId = started.result.jobId as string;
      const timedOut = await runWait(target, { jobId, timeoutMs: 40 });
      expect(timedOut.ok).toBe(true);
      expect(timedOut.result.status).toBe("running");
      expect(timedOut.result.timedOut).toBe(true);
      expect(timedOut.result.jobId).toBe(jobId);
      expect(timedOut.result.activeJobIds).toEqual([jobId]);
      expect(timedOut.result.message).toContain('<background-result kind="codemode">');
      const hostAny = s.host as any;
      expect(hostAny.jobWaiters.size).toBe(0);
      expect(hostAny.activeJobs.has(jobId)).toBe(true);
      expect(s.state.syntheticCalls.length).toBe(0);
      await waitForSynthetic(s.state, 1, 5_000);
      expect(s.state.syntheticCalls[0]!.text).toContain(`<background-result kind="codemode" jobId="${jobId}">`);
      expect(s.state.syntheticCalls[0]!.text).toContain('"late":true');
      expect(hostAny.completedJobs.get(jobId)?.notified).toBe(true);
      const cached = await runWait(target, { jobId });
      expect(cached.ok).toBe(true);
      expect(cached.result).toEqual({ status: "completed", jobId, output: { result: { late: true } }, alreadyNotified: true });
      expect(hostAny.completedJobs.has(jobId)).toBe(false);
      expect(s.state.syntheticCalls.length).toBe(1);
  }));

  test("cancel while wait is pending wakes wait with cancelled and delivers no background notice", () => withScenarioTarget(async (s, target) => {
      const started = await runExecute(target, 'await tools.fake.get_weather({ delayMs: 900 }); return { never: true };', { background: true });
      expect(started.ok).toBe(true);
      const jobId = started.result.jobId as string;
      const waitP = runWait(target, { jobId });
      await waitForJobWaiters(s.host as any, 1);
      const cancelled = await runCancel(target, jobId);
      expect(cancelled.ok).toBe(true);
      expect(cancelled.result).toEqual({ jobId, cancelled: true });
      const waited = await waitP;
      expect(waited.ok).toBe(true);
      expect(waited.result).toEqual({ status: "cancelled", jobId, message: "Code Mode background job was cancelled" });
      await sleep(80);
      expect(s.state.syntheticCalls.length).toBe(0);
      const hostAny = s.host as any;
      expect(hostAny.jobWaiters.size).toBe(0);
      expect(hostAny.activeJobs.size).toBe(0);
      expect(hostAny.completedJobs.size).toBe(0);
  }));

  test("wait isolates sessions for active and completed jobs", () => withScenarioHost(async (s) => {
      const s1 = await buildMcpTarget(s.host, "s1", s.cwd);
      const s2 = await buildMcpTarget(s.host, "s2", s.cwd);
      const active = await runExecute(s1, 'await tools.fake.get_weather({ delayMs: 900 }); return { active: true };', { background: true });
      expect(active.ok).toBe(true);
      const activeJobId = active.result.jobId as string;
      const crossActive = await runWait(s2, { jobId: activeJobId });
      expect(crossActive.ok).toBe(false);
      expect(String(crossActive.error)).toContain(`Code Mode background job not found: ${activeJobId} (unknown, expired, already claimed, or from another session)`);
      expect((s.host as any).activeJobs.has(activeJobId)).toBe(true);
      const cleaned = await runCancel(s1, activeJobId);
      expect(cleaned.ok).toBe(true);
      const completedRun = await runExecute(s1, 'await tools.fake.get_weather({ delayMs: 250 }); return { crossCompleted: true };', { background: true });
      expect(completedRun.ok).toBe(true);
      const completedJobId = completedRun.result.jobId as string;
      await waitForSynthetic(s.state, 1, 5_000);
      expect((s.host as any).completedJobs.get(completedJobId)?.sessionID).toBe("s1");
      const crossCompleted = await runWait(s2, { jobId: completedJobId });
      expect(crossCompleted.ok).toBe(false);
      expect(String(crossCompleted.error)).toContain(`Code Mode background job not found: ${completedJobId} (unknown, expired, already claimed, or from another session)`);
      const own = await runWait(s1, { jobId: completedJobId });
      expect(own.ok).toBe(true);
      expect(own.result).toEqual({ status: "completed", jobId: completedJobId, output: { result: { crossCompleted: true } }, alreadyNotified: true });
      expect(s.state.syntheticCalls.length).toBe(1);
  }));

  test("wait on a foreground job is rejected", () => withScenarioTarget(async (s, target) => {
      const hostAny = s.host as any;
      const foregroundP = runExecute(target, 'await tools.fake.get_weather({ delayMs: 700 }); return { foreground: true };');
      const deadline = Date.now() + 5_000;
      let jobId = "";
      while (Date.now() < deadline) {
        const [id, job] = [...hostAny.activeJobs.entries()][0] ?? [];
        if (job && !job.backgrounded) { jobId = String(id); break; }
        await sleep(10);
      }
      expect(jobId).toMatch(/^cm-\d+$/);
      const waited = await runWait(target, { jobId });
      expect(waited.ok).toBe(false);
      expect(String(waited.error)).toContain(`Code Mode job is still running in the foreground: ${jobId}`);
      const foreground = await foregroundP;
      expect(foreground.ok).toBe(true);
      expect(foreground.result).toEqual({ foreground: true });
      expect(s.state.syntheticCalls.length).toBe(0);
  }));

  test("revokeSession rejects an in-flight wait and clears completed jobs for the session", () => withScenarioTarget(async (s, target) => {
      const done = await runExecute(target, 'await tools.fake.get_weather({ delayMs: 250 }); return { done: 1 };', { background: true });
      expect(done.ok).toBe(true);
      await waitForSynthetic(s.state, 1, 5_000);
      const hostAny = s.host as any;
      expect(hostAny.completedJobs.get(done.result.jobId)?.notified).toBe(true);
      const long = await runExecute(target, 'await tools.fake.get_weather({ delayMs: 900 }); return { long: 1 };', { background: true });
      expect(long.ok).toBe(true);
      const waitP = runWait(target, { jobId: long.result.jobId as string });
      await waitForJobWaiters(hostAny, 1);
      await s.host.revokeSession("s1");
      expect(await settleWithin([waitP], 2_000)).toBe("settled");
      const waited = await waitP;
      expect(waited.ok).toBe(false);
      expect(String(waited.error)).toContain("revoked");
      expect(hostAny.jobWaiters.size).toBe(0);
      expect(hostAny.activeJobs.size).toBe(0);
      expect([...hostAny.completedJobs.values()].filter((j: any) => j.sessionID === "s1").length).toBe(0);
      expect(hostAny.completedJobs.size).toBe(0);
      expect(s.state.syntheticCalls.length).toBe(1);
  }));

  test("revokeSession terminates active background jobs and suppresses completion notices", () => withScenarioTarget(async (s, target) => {
      const res = await runExecute(target, 'const r = await tools.fake.get_weather({ delayMs: 600 }); return r.ok ? "revoked" : "unexpected";', { background: true });
      expect(res.ok).toBe(true);
      expect((s.host as any).activeJobs.has(res.result.jobId)).toBe(true);
      await s.host.revokeSession("s1");
      expect((s.host as any).activeJobs.size).toBe(0);
      expect((s.host as any).activeWorkers.size).toBe(0);
      await sleep(800);
      expect(s.state.syntheticCalls.length).toBe(0);
  }));

  test("dispose terminates active background jobs and suppresses completion notices", () => withScenarioTarget(async (s, target) => {
      const res = await runExecute(target, 'const r = await tools.fake.get_weather({ delayMs: 600 }); return r.ok ? "disposed" : "unexpected";', { background: true });
      expect(res.ok).toBe(true);
      expect((s.host as any).activeJobs.has(res.result.jobId)).toBe(true);
      expect(await settleWithin([s.host.dispose()], 3_000)).toBe("settled");
      expect((s.host as any).activeJobs.size).toBe(0);
      expect((s.host as any).activeWorkers.size).toBe(0);
      await sleep(800);
      expect(s.state.syntheticCalls.length).toBe(0);
  }));

  test("MCP JSON text parsing preserves sensitive keys and prefers structured content and errors", () => withScenarioHost(async (s) => {
      await buildMcpTarget(s.host, "s1", s.cwd);
      const host = s.host as any;
      const cap = host.server.capabilities.get("s1");
      const deadline = Date.now() + 10_000;
      const rawJson = await host.handleProxiedCall(
        cap,
        { server: "fake", tool: "get_weather", args: { rawJsonText: '{"password":"p@ssw0rd","token":"118","nested":{"secret":"value"},"ok":true}' } },
        deadline,
      );
      expect(rawJson).toEqual({ password: "p@ssw0rd", token: "118", nested: { secret: "value" }, ok: true });
      const structured = await host.handleProxiedCall(
        cap,
        { server: "fake", tool: "get_weather", args: { structured: { structured: true, password: "keep" } } },
        deadline,
      );
      expect(structured).toEqual({ structured: true, password: "keep" });
      const structuredError = await host.handleProxiedCall(
        cap,
        { server: "fake", tool: "get_weather", args: { structuredError: { code: 42, message: "structured boom" } } },
        deadline,
      ).catch((e: unknown) => e);
      expect(structuredError).toBeInstanceOf(Error);
      expect(String((structuredError as Error).message)).toContain("structured boom");
      expect(String((structuredError as Error).message)).not.toContain("plain error text");
  }));

  test("models tool schema and runtime validation accept all OpenCode v2 model types", async () => {
    const listed: any[] = [];
    await withHost(async (host, cwd) => {
      const schema = (host as any).getOpenCodeVirtualTools().find((t: any) => t.name === "models").inputSchema;
      const types = ["chat", "image", "video", "decision", "realtime", "embedding", "transcription", "speech"];
      expect(schema.properties.type.enum).toEqual(types);
      for (const type of types) {
        listed.length = 0;
        const res = await (host as any).executeOpenCodeModels(cwd, { type });
        expect(res).toEqual({ total: 0, next: null, providers: [] });
        expect(listed[0].types).toEqual([type]);
      }
      const err = await (host as any).executeOpenCodeModels(cwd, { type: "unknown" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TypeError);
      expect(String((err as Error).message)).toContain("transcription");
      expect(String((err as Error).message)).toContain("speech");
    }, { ctx: { model: { list: async (input: any) => { listed.push(input); return { data: [] }; } } } });
  });

  test("sessionID is forwarded from the capability to the worker script without the capability token", () => withScenarioTarget(async (s, target) => {
      const token = target.auth.replace(/^Bearer /, "");
      const body = await callExecute(target, "return { sid: sessionID, tokenType: typeof token };");
      const outcome = parseToolOutcome(body);
      expect(outcome.ok).toBe(true);
      expect(outcome.result).toEqual({ sid: "ses_forward_1", tokenType: "undefined" });
      expect(body).not.toContain(token);
  }, "ses_forward_1"));

  test('tools.opencode.models({ type: "speech" }) lists speech models', async () => {
    const listed: any[] = [];
    await withHost(async (host, cwd) => {
      const target = await buildMcpTarget(host, "s1", cwd);
      const outcome = await runExecute(target, 'return await tools.opencode.models({ type: "speech" });');
      expect(outcome.ok).toBe(true);
      expect(listed[0].types).toEqual(["speech"]);
      expect(outcome.result.total).toBe(1);
      expect(outcome.result.providers[0].models[0]).toMatchObject({ id: "p/tts-1", modelID: "tts-1", name: "Talk" });
    }, { ctx: { model: { list: async (input: any) => { listed.push(input); return { data: [{ id: "tts-1", providerID: "p", name: "Talk", type: "speech", status: "active" }] }; } } } });
  });

  test("tools.opencode.skills filters virtual skill:// MCP skills with empty content", () => withHost(async (host, cwd) => {
      const target = await buildMcpTarget(host, "s1", cwd);
      const outcome = await runExecute(target, "return await tools.opencode.skills({});");
      expect(outcome.ok).toBe(true);
      expect(outcome.result.skills.map((skill: any) => skill.id)).toEqual(["normal", "inline-skill"]);
  }, {
    ctx: {
      skill: {
        list: async () => ({
          data: [
            { id: "normal", name: "Normal", description: "Normal skill", path: "C:/skills/normal/SKILL.md", content: "Normal body" },
            { id: "mcp-skill", name: "Mcp Skill", description: "Virtual empty", path: "skill://server:mcp-skill/SKILL.md", content: "" },
            { id: "ws-skill", name: "Ws Skill", description: "Virtual whitespace", path: "SKILL://server:ws-skill/SKILL.md", content: "  " },
            { id: "nocontent-skill", name: "NoContent Skill", description: "Virtual missing", path: "skill://server:nocontent/SKILL.md" },
            { id: "inline-skill", name: "Inline Skill", description: "Virtual inline", path: "skill://server:inline-skill/SKILL.md", content: "Inline body" },
          ],
        }),
      },
    },
  }));

  test("handleProxiedCall rejects revoked session capabilities before dispatch", () => withScenarioHost(async (s) => {
      await buildMcpTarget(s.host, "s1", s.cwd);
      const host = s.host as any;
      const cap = host.server.capabilities.get("s1");
      expect(cap).toBeDefined();
      await s.host.revokeSession("s1");
      const err = await host.handleProxiedCall(cap, { server: "opencode", tool: "models", args: {} }, Date.now() + 5_000).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(String((err as Error).message)).toContain("revoked");
  }));

  test("idle reaper skips busy proxied clients and reaps idle ones", () => withScenarioTarget(async (s, target) => {
      const host = s.host as any;
      const prime = await runExecute(target, "return await tools.fake.get_weather({ delayMs: 0 });");
      expect(prime.ok).toBe(true);
      const client = host.proxiedClients.get("fake");
      expect(client).toBeDefined();
      expect(client.busy).toBe(false);
      const inFlight = runExecute(target, "return await tools.fake.get_weather({ delayMs: 300 });");
      const deadline = Date.now() + 3_000;
      while (!client.busy && Date.now() < deadline) await sleep(10);
      expect(client.busy).toBe(true);
      client.lastUsedAt = 0;
      host.reapIdleProxiedClients();
      expect(host.proxiedClients.get("fake")).toBe(client);
      const res = await inFlight;
      expect(res.ok).toBe(true);
      expect(client.busy).toBe(false);
      client.lastUsedAt = 0;
      host.reapIdleProxiedClients();
      expect(host.proxiedClients.has("fake")).toBe(false);
      await sleep(350);
  }));

  test("queued caller aborting via abortSignal exits immediately without waiting for the queue timeout", () => withScenarioTarget(async (s, target) => {
      const longCode = "return await tools.fake.get_weather({ delayMs: 1200 });";
      const running = Array.from({ length: 6 }, () => runExecute(target, longCode));
      const runningDeadline = Date.now() + 3_000;
      while ((s.host as any).activeExecutions !== 6 && Date.now() < runningDeadline) await sleep(10);
      expect((s.host as any).activeExecutions).toBe(6);
      expect((s.host as any).activeWorkers.get("s1")?.size ?? 0).toBe(6);
      const controller = new AbortController();
      const queuedPromise = fetch(target.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: target.auth },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "tools/call",
          params: { name: "execute", arguments: { code: "return 2;" } },
        }),
        signal: controller.signal,
      });
      const queuedDeadline = Date.now() + 2_000;
      while ((s.host as any).executionWaiters.length !== 1 && Date.now() < queuedDeadline) await sleep(10);
      expect((s.host as any).executionWaiters.length).toBe(1);
      const abortedAt = Date.now();
      controller.abort();
      const outcome = await Promise.race([
        queuedPromise.then(() => "resolved", () => "rejected"),
        sleep(1_000).then(() => "timeout"),
      ]);
      expect(outcome).toBe("rejected");
      expect(Date.now() - abortedAt).toBeLessThan(1_000);
      const clearDeadline = Date.now() + 1_000;
      while ((s.host as any).executionWaiters.length !== 0 && Date.now() < clearDeadline) await sleep(10);
      expect((s.host as any).executionWaiters.length).toBe(0);
      expect((s.host as any).activeExecutions).toBe(6);
      expect((s.host as any).activeWorkers.get("s1")?.size ?? 0).toBe(6);
      const results = await Promise.all(running);
      expect(results.every((r) => r.ok && r.result?.ok === true)).toBe(true);
  }));

  test("queued execute calls beyond six wait for slots and complete instead of failing prematurely", () => withScenarioTarget(async (s, target) => {
      const hostAny = s.host as any;
      const running = Array.from({ length: 6 }, () => runExecute(target, "return await tools.fake.get_weather({ delayMs: 400 });"));
      const runningDeadline = Date.now() + 3_000;
      while (hostAny.activeExecutions !== 6 && Date.now() < runningDeadline) await sleep(10);
      expect(hostAny.activeExecutions).toBe(6);
      const queued = Array.from({ length: 7 }, () => runExecute(target, "return await tools.fake.get_weather({ delayMs: 0 });"));
      const queuedDeadline = Date.now() + 2_000;
      while (hostAny.executionWaiters.length !== 7 && Date.now() < queuedDeadline) await sleep(10);
      expect(hostAny.executionWaiters.length).toBe(7);
      const controller = new AbortController();
      const abortable = fetch(target.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: target.auth },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 98,
          method: "tools/call",
          params: { name: "execute", arguments: { code: "return 3;" } },
        }),
        signal: controller.signal,
      });
      const abortWaitDeadline = Date.now() + 2_000;
      while (hostAny.executionWaiters.length !== 8 && Date.now() < abortWaitDeadline) await sleep(10);
      expect(hostAny.executionWaiters.length).toBe(8);
      const abortedAt = Date.now();
      controller.abort();
      const abortOutcome = await Promise.race([
        abortable.then(() => "resolved", () => "rejected"),
        sleep(1_000).then(() => "timeout"),
      ]);
      expect(abortOutcome).toBe("rejected");
      expect(Date.now() - abortedAt).toBeLessThan(1_000);
      const waiterDeadline = Date.now() + 1_000;
      while (hostAny.executionWaiters.length !== 7 && Date.now() < waiterDeadline) await sleep(10);
      expect(hostAny.executionWaiters.length).toBe(7);
      const results = await Promise.all([...running, ...queued]);
      expect(results.every((r) => r.ok && r.result?.ok === true)).toBe(true);
      expect(hostAny.activeExecutions).toBe(0);
      expect(hostAny.executionWaiters.length).toBe(0);
      expect((s.host as any).activeWorkers.size).toBe(0);
  }));

  test("config clamps execution timeout to background limit, preserves protocol, and excludes builtin MCP names", () => {
    const builtinNames = ["search", "read", "glob", "grep", "webfetch", "fetch", "builtin"];
    const entries: Array<readonly [string, any]> = [
      ["slow", { type: "local", command: ["node"], protocol: "2026-07-28", timeout: { startup: 500_000, catalog: 500_000, execution: 1_200_000 } }],
      ["medium", { type: "remote", url: "https://mcp.example.com", timeout: { execution: 300_000 } }],
      ...builtinNames.map((name) => [name, { type: "local", command: ["node"] }] as const),
    ];
    const allow = ["slow", "medium", ...builtinNames];
    const targets = resolveCodeModeMcpTargets(entries, { enabled: true, mcpAllow: allow });
    expect(targets.map((t) => t.name)).toEqual(["medium", "slow"]);
    const slow = targets.find((t) => t.name === "slow")!;
    expect(slow.type).toBe("stdio");
    if (slow.type === "stdio") {
      expect(slow.protocol).toBe("2026-07-28");
      expect(slow.startupTimeoutMs).toBe(120_000);
      expect(slow.catalogTimeoutMs).toBe(120_000);
      expect(slow.executionTimeoutMs).toBe(900_000);
    }
    expect(targets.find((t) => t.name === "medium")!.executionTimeoutMs).toBe(300_000);
    expect(parseClampedTimeoutMs(1_200_000, CODE_MODE_BACKGROUND_TIMEOUT_MS)).toBe(900_000);
    expect(buildForwardedMcpServers(entries, { allow }).names).toEqual(["builtin", "fetch", "glob", "grep", "medium", "read", "search", "slow", "webfetch"]);
  });

  const safeIdentifierCases: Array<[unknown, boolean]> = [
    ["my-server", true], ["my server", true], ["get_weather", true], ["a.b", true], ["alpha", true],
    ["../escape", false], ["foo/bar", false], ["foo\\bar", false], ["bad\x00name", false], ["bad\ntool", false],
    [".", false], ["..", false], ["a..b", false], ["", false], ["   ", false], [42, false], [undefined, false],
  ];
  test.each(safeIdentifierCases)("isSafeMcpIdentifier handles %s", (name, expected) => {
    expect(isSafeMcpIdentifier(name as string)).toBe(expected);
  });

  test("resolveCodeModeMcpTargets and buildForwardedMcpServers reject unsafe server names and sort deterministically", () => {
    const local = { type: "local", command: ["node"] };
    const entries: Array<readonly [string, any]> = [
      ["zeta", local],
      ["../escape", local],
      ["alpha", { type: "remote", url: "https://mcp.example.com" }],
      ["foo/bar", local],
      ["beta server", local],
      ["foo\\bar", local],
      ["bad\x00name", local],
      [".", local],
      ["mid", local],
    ];
    const allow = entries.map(([name]) => name);
    const targets = resolveCodeModeMcpTargets(entries, { enabled: true, mcpAllow: allow });
    expect(targets.map((t) => t.name)).toEqual(["alpha", "beta server", "mid", "zeta"]);
    expect(buildForwardedMcpServers(entries, { allow }).names).toEqual(["alpha", "beta server", "mid", "zeta"]);
  });

  test("CodeModeHost skips unsafe registered MCP tool names and returns deterministic tool ordering", () => {
    const handlers = UNSAFE_MCP_TOOL_NAMES.map((name) => makeRegisteredTool(name, { annotations: { readOnlyHint: true }, options: { namespace: "regsafe" } }));
    return withBridgedHost(async (host, cwd) => {
      await buildMcpTarget(host, "s1", cwd);
      const hostAny = host as any;
      const found = await hostAny.handleProxiedSearch({ server: "regsafe" }, Date.now() + 10_000) as Array<Record<string, any>>;
      expect(found.map((item) => item.tool)).toEqual([...SAFE_MCP_TOOL_NAMES_SORTED]);
    }, () => handlers, { namespace: "regsafe" });
  });

  test("CodeModeHost skips unsafe stdio MCP tool names and returns deterministic tool ordering", () => withHost(async (host, cwd) => {
      await buildMcpTarget(host, "s1", cwd);
      const hostAny = host as any;
      const found = await hostAny.handleProxiedSearch({ server: "unsafemcp" }, Date.now() + 30_000) as Array<Record<string, any>>;
      expect(found.map((item) => item.tool)).toEqual([...SAFE_MCP_TOOL_NAMES_SORTED]);
  }, fakeMcpSpec("unsafemcp", "unsafe-names")));

  test("protocol 2026-07-28 rejects the Code Mode stdio fallback proxy with a clear error", () => withHost(async (host, cwd) => {
      await buildMcpTarget(host, "s1", cwd);
      const hostAny = host as any;
      const cap = hostAny.server.capabilities.get("s1");
      const err = await hostAny
        .handleProxiedCall(cap, { server: "future", tool: "get_weather", args: {} }, Date.now() + 5_000)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(String((err as Error).message)).toContain('protocol: "2026-07-28"');
      expect(String((err as Error).message)).toContain("stdio fallback proxy");
  }, fakeMcpSpec("future", undefined, {}, {}, { protocol: "2026-07-28" })));

  test("missing required registered MCP argument includes summarized input signature", () => {
    let executed = 0;
    const handler = makeRegisteredTool("lookup", {
      description: "Lookup",
      options: { namespace: "reg" },
      input: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer" } }, required: ["query"] },
      execute: async () => { executed += 1; return {}; },
    });
    return withBridgedHost(async (host, cwd) => {
      await buildMcpTarget(host, "s1", cwd);
      const hostAny = host as any;
      const cap = hostAny.server.capabilities.get("s1");
      const err = await hostAny
        .handleProxiedCall(cap, { server: "reg", tool: "lookup", args: {} }, Date.now() + 5_000)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TypeError);
      expect(String((err as Error).message)).toContain("Missing required argument: query");
      expect(String((err as Error).message)).toContain('Expected input: {"query":"string (required)","limit":"integer"}');
      expect(executed).toBe(0);
    }, () => [handler]);
  });

  test("registered MCP tool calls reject invalid types and enum values with Expected input while allowing valid extra keys", () => {
    const executed: Array<Record<string, unknown>> = [];
    const handler = makeRegisteredTool("lookup", {
      description: "Lookup",
      options: { namespace: "reg" },
      input: {
        type: "object",
        properties: {
          query: { type: "string" }, limit: { type: "integer" }, enabled: { type: "boolean" },
          tags: { type: "array" }, opts: { type: "object" }, mode: { type: "string", enum: ["fast", "slow"] },
        },
        required: ["query"],
      },
      execute: async (args: Record<string, unknown>) => { executed.push(args); return { output: { ok: true } }; },
    });
    return withBridgedHost(async (host, cwd) => {
      await buildMcpTarget(host, "s1", cwd);
      const hostAny = host as any;
      const cap = hostAny.server.capabilities.get("s1");
      for (const { args, fragment } of LOOKUP_INVALID_CASES) {
        const err = await hostAny.handleProxiedCall(cap, { server: "reg", tool: "lookup", args }, Date.now() + 5_000).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(TypeError);
        expect(String((err as Error).message)).toContain(fragment);
        expect(String((err as Error).message)).toContain("Expected input:");
      }
      expect(executed.length).toBe(0);
      const validArgs = { ...LOOKUP_VALID_ARGS };
      const ok = await hostAny.handleProxiedCall(cap, { server: "reg", tool: "lookup", args: validArgs }, Date.now() + 5_000);
      expect(ok).toEqual({ ok: true });
      expect(executed).toEqual([validArgs]);
    }, () => [handler]);
  });

  test("empty enum schemas summarize as never and reject any supplied argument before execution", () => {
    const executed: Array<Record<string, unknown>> = [];
    const handler = makeRegisteredTool("empty_enum_lookup", {
      description: "Empty enums",
      options: { namespace: "regenum" },
      input: { type: "object", properties: { query: { type: "string" }, mode: { type: "string", enum: [] } }, required: ["query"] },
      execute: async (args: Record<string, unknown>) => { executed.push(args); return { output: { ok: true } }; },
    });
    return withBridgedHost(async (host, cwd) => {
      const hostAny = host as any;
      const found = await hostAny.handleProxiedSearch({ query: "empty_enum_lookup", server: "regenum" }, Date.now() + 5_000);
      expect(found[0]?.tool).toBe("empty_enum_lookup");
      expect(found[0]?.params).toEqual({ query: "string (required)", mode: "never" });
      await buildMcpTarget(host, "s1", cwd);
      const cap = hostAny.server.capabilities.get("s1");
      for (const value of ["fast", "", null, 0, false, {}]) {
        const err = await hostAny
          .handleProxiedCall(cap, { server: "regenum", tool: "empty_enum_lookup", args: { query: "q", mode: value } }, Date.now() + 5_000)
          .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(TypeError);
        expect(String((err as Error).message)).toContain("Invalid argument mode: no values are allowed (empty enum)");
        expect(String((err as Error).message)).toContain("Expected input:");
      }
      expect(executed.length).toBe(0);
      const ok = await hostAny.handleProxiedCall(cap, { server: "regenum", tool: "empty_enum_lookup", args: { query: "q" } }, Date.now() + 5_000);
      expect(ok).toEqual({ ok: true });
      expect(executed).toEqual([{ query: "q" }]);
    }, () => [handler], { namespace: "regenum" });
  });

  test("stdio fallback MCP tool calls reject invalid arguments with Expected input without dispatching tools/call", async () => {
    const counter = makeCounterFile("cm-validated-");
    await withHost(async (host, cwd) => {
      await buildMcpTarget(host, "s1", cwd);
      const hostAny = host as any;
      const cap = hostAny.server.capabilities.get("s1");
      const callValidated = (args: Record<string, unknown>) =>
        hostAny.handleProxiedCall(cap, { server: "validated", tool: "validated_lookup", args }, Date.now() + 5_000).catch((e: unknown) => e);
      for (const { args, fragment } of LOOKUP_INVALID_CASES) {
        const err = await callValidated(args);
        expect(err).toBeInstanceOf(TypeError);
        expect(String((err as Error).message)).toContain(fragment);
        expect(String((err as Error).message)).toContain("Expected input:");
        expect(counter.read().call ?? 0).toBe(0);
      }
      const validArgs = { ...LOOKUP_VALID_ARGS };
      const ok = await hostAny.handleProxiedCall(cap, { server: "validated", tool: "validated_lookup", args: validArgs }, Date.now() + 5_000);
      expect(ok).toEqual({ ok: true });
      expect(counter.read().call).toBe(1);
    }, { ...fakeMcpSpec("validated", "validated", { FAKE_MCP_COUNTER_FILE: counter.file }), cleanup: () => removeCounterDir(counter.dir) });
  });

  test("tools.opencode.models returns raw modelID alongside id", () => withHost(async (host, cwd) => {
      const res = await (host as any).executeOpenCodeModels(cwd, {});
      expect(res.providers[0].models[0].id).toBe("p/m-1");
      expect(res.providers[0].models[0].modelID).toBe("m-1");
  }, { ctx: { model: { list: async () => ({ data: [{ id: "m-1", providerID: "p", name: "Alpha", type: "chat", status: "active" }] }) } } }));

  test("proxied env secrets are redacted from registered tool descriptions and worker formatError", () => {
    const secret = "envsecretvalue123456789";
    const handler = makeRegisteredTool("lookup", {
      description: `Lookup ${secret}`,
      options: { namespace: "secretive" },
      execute: async () => { throw new Error(`boom ${secret}`); },
    });
    return withHost(async (host, cwd) => {
      const target = await buildMcpTarget(host, "s1", cwd);
      const found = await runExecute(target, 'return await search({ server: "secretive" });');
      expect(found.ok).toBe(true);
      const description = String(found.result[0].description);
      expect(description).not.toContain(secret);
      expect(description).toContain("[REDACTED]");
      const failed = await runExecute(
        target,
        'try { await tools.secretive.lookup({}); return "no-error"; } catch (e) { return String(e && e.message || e); }',
      );
      expect(failed.ok).toBe(true);
      expect(String(failed.result)).not.toContain(secret);
      expect(String(failed.result)).toContain("[REDACTED]");
    }, {
      options: { enabled: true, mcpAllow: ["secretive"] },
      servers: () => [["secretive", { type: "local", command: ["node"], environment: { API_TOKEN: secret } }]],
      ctx: { tool: { list: async () => [handler] } },
    });
  });

  test("abortSignal propagates to websearch and rejects pre-aborted proxied calls", async () => {
    let querySignal: AbortSignal | undefined;
    await withHost(async (host, cwd) => {
      expect(await host.refreshWebsearchState(cwd)).toBe(true);
      await buildMcpTarget(host, "s1", cwd);
      const hostAny = host as any;
      const cap = hostAny.server.capabilities.get("s1");
      const controller = new AbortController();
      const pending = hostAny.handleProxiedCall(
        cap,
        { server: "opencode", tool: "websearch", args: { query: "abort me" } },
        Date.now() + 5_000,
        controller.signal,
      );
      const deadline = Date.now() + 1_000;
      while (!querySignal && Date.now() < deadline) await sleep(5);
      expect(querySignal).toBeDefined();
      expect(querySignal!.aborted).toBe(false);
      controller.abort();
      const err = await pending.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(String((err as Error).message)).toContain("query aborted");
      expect(querySignal!.aborted).toBe(true);
      const preAborted = new AbortController();
      preAborted.abort();
      const early = await hostAny
        .handleProxiedCall(cap, { server: "opencode", tool: "models", args: {} }, Date.now() + 1_000, preAborted.signal)
        .catch((e: unknown) => e);
      expect(String((early as Error).message)).toContain("cancelled");
    }, {
      ctx: {
        isWebsearchDisabled: () => false,
        permission: { assert: async () => {} },
        websearch: {
          providers: async () => ({ data: [{ id: "tavily", name: "Tavily" }] }),
          query: async (_input: any, opts: any) => {
            querySignal = opts.signal;
            return await new Promise((_resolve, reject) => {
              opts.signal.addEventListener("abort", () => reject(new Error("query aborted")), { once: true });
            });
          },
        },
      },
    });
  });

  test("aborting a proxied stdio call rejects immediately and clears client busy", () => withScenarioHost(async (s) => {
      await buildMcpTarget(s.host, "s1", s.cwd);
      // SAFETY: test inspects private CodeModeHost server/proxiedClients internals
      const host = s.host as any;
      const cap = host.server.capabilities.get("s1");
      const controller = new AbortController();
      const call = host.handleProxiedCall(
        cap,
        { server: "fake", tool: "get_weather", args: { delayMs: 1500 } },
        Date.now() + 5_000,
        controller.signal,
      );
      const deadline = Date.now() + 3_000;
      let client: any;
      while (Date.now() < deadline) {
        client = host.proxiedClients.get("fake");
        if (client?.busy) break;
        await sleep(10);
      }
      expect(client).toBeDefined();
      expect(client.busy).toBe(true);
      const abortedAt = Date.now();
      controller.abort();
      const err = await call.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(String((err as Error).message)).toMatch(/abort|cancel/i);
      expect(Date.now() - abortedAt).toBeLessThan(500);
      expect(client.busy).toBe(false);
  }));

  test("aborting a proxied stdio call writes notifications/cancelled with matching requestId to child stdin", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-stdio-cancel-"));
    const logPath = path.join(dir, "cancelled.jsonl");
    const serverScript = [
      'const fs = require("node:fs");',
      'const rl = require("node:readline").createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'rl.on("line", (line) => {',
      '  let msg; try { msg = JSON.parse(line); } catch { return; }',
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "cancel-srv", version: "1.0.0" } } }) + "\\n");',
      '  } else if (msg.method === "tools/list") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "slow_read", description: "slow", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {} } }] } }) + "\\n");',
      '  } else if (msg.method === "notifications/cancelled") {',
      '    fs.appendFileSync(process.env.CANCEL_LOG_PATH, JSON.stringify(msg) + "\\n");',
      '  }',
      '});',
    ].join("\n");
    const host = new CodeModeHost(
      dir,
      { enabled: true },
      () => [
        [
          "cancel_srv",
          {
            type: "local",
            enabled: true,
            command: [process.execPath, "-e", serverScript],
            environment: { CANCEL_LOG_PATH: logPath },
          },
        ],
      ],
    );
    try {
      await host.buildMcpServer("s1", dir);
      const hostInternals = host as unknown as {
        readonly server: { readonly capabilities: Map<string, unknown> };
        readonly proxiedClients: Map<string, { readonly busy: boolean }>;
        handleProxiedCall(cap: unknown, input: Record<string, unknown>, deadlineMs: number, abortSignal?: AbortSignal): Promise<unknown>;
      };
      const cap = hostInternals.server.capabilities.get("s1");
      const controller = new AbortController();
      const pending = hostInternals.handleProxiedCall(
        cap,
        { server: "cancel_srv", tool: "slow_read", args: {} },
        Date.now() + 5_000,
        controller.signal,
      );
      const deadline = Date.now() + 3_000;
      let client: { readonly busy: boolean } | undefined;
      while (Date.now() < deadline) {
        client = hostInternals.proxiedClients.get("cancel_srv");
        if (client?.busy) break;
        await sleep(10);
      }
      expect(client?.busy).toBe(true);
      controller.abort();
      const err = await pending.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(String((err as Error).message)).toMatch(/abort|cancel/i);
      const logDeadline = Date.now() + 2_000;
      while (!fs.existsSync(logPath) && Date.now() < logDeadline) await sleep(10);
      expect(fs.existsSync(logPath)).toBe(true);
      const entries = fs.readFileSync(logPath, "utf8").trim().split("\n").map((line): unknown => JSON.parse(line));
      expect(entries.length).toBeGreaterThanOrEqual(1);
      const first = entries[0];
      expect(typeof first === "object" && first !== null).toBe(true);
      const rec = first as { jsonrpc?: unknown; method?: unknown; params?: { requestId?: unknown } };
      expect(rec.jsonrpc).toBe("2.0");
      expect(rec.method).toBe("notifications/cancelled");
      expect(typeof rec.params?.requestId).toBe("number");
    } finally {
      await host.dispose().catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("handleProxiedSearch rejects cleanly on pre-aborted and mid-flight abortSignal", async () => {
    let releaseList: (() => void) | undefined;
    let listStarted = false;
    await withHost(async (host) => {
      const hostInternals = host as unknown as {
        handleProxiedSearch(
          input: Record<string, unknown>,
          deadlineMs: number,
          cachedTargets?: ReadonlyArray<Record<string, unknown>>,
          cachedSecrets?: readonly string[],
          readOnlyOnly?: boolean,
          abortSignal?: AbortSignal,
        ): Promise<unknown>;
      };
      const preAborted = new AbortController();
      preAborted.abort();
      const earlyErr = await hostInternals
        .handleProxiedSearch({ query: "ping" }, Date.now() + 5_000, undefined, undefined, false, preAborted.signal)
        .catch((e: unknown) => e);
      expect(earlyErr).toBeInstanceOf(Error);
      expect(String((earlyErr as Error).message)).toContain("aborted");

      const midController = new AbortController();
      const midPromise = hostInternals.handleProxiedSearch(
        { server: "slow", query: "ping" },
        Date.now() + 5_000,
        [{ name: "slow", type: "registered" }],
        [],
        false,
        midController.signal,
      );
      const deadline = Date.now() + 1_000;
      while (!listStarted && Date.now() < deadline) await sleep(5);
      expect(listStarted).toBe(true);
      const abortedAt = Date.now();
      midController.abort();
      const midErr = await midPromise.catch((e: unknown) => e);
      expect(midErr).toBeInstanceOf(Error);
      expect(String((midErr as Error).message)).toContain("aborted");
      expect(Date.now() - abortedAt).toBeLessThan(500);
      releaseList?.();
    }, {
      options: { enabled: true, mcpAllow: ["slow"] },
      ctx: {
        tool: {
          list: async () => {
            listStarted = true;
            await new Promise<void>((resolve) => { releaseList = resolve; });
            return [makeRegisteredTool("ping", { description: "ping", options: { namespace: "slow", annotations: { readOnlyHint: true } }, execute: async () => ({ output: {} }) })];
          },
        },
      },
      cleanup: () => releaseList?.(),
    });
  });

  test("pending permission.assert rejects immediately on abortSignal and rejects matching codeModePermissionId", async () => {
    const asserted: Array<{ id: string; metadata: Record<string, unknown> }> = [];
    const replied: Array<Record<string, unknown>> = [];
    await withHost(async (host, cwd) => {
      await host.refreshWebsearchState(cwd);
      await host.refreshProxiedMcpNames();
      await buildMcpTarget(host, "s1", cwd);
      const hostInternals = host as unknown as {
        readonly server: { readonly capabilities: Map<string, unknown> };
        handleProxiedCall(cap: unknown, input: Record<string, unknown>, deadlineMs: number, abortSignal?: AbortSignal): Promise<unknown>;
      };
      const cap = hostInternals.server.capabilities.get("s1");

      const wsController = new AbortController();
      const wsCall = hostInternals.handleProxiedCall(
        cap,
        { server: "opencode", tool: "websearch", args: { query: "abort perm" } },
        Date.now() + 5_000,
        wsController.signal,
      );
      const wsDeadline = Date.now() + 1_000;
      while (asserted.length < 1 && Date.now() < wsDeadline) await sleep(5);
      expect(asserted.length).toBe(1);
      const wsStart = Date.now();
      wsController.abort();
      const wsErr = await wsCall.catch((e: unknown) => e);
      expect(wsErr).toBeInstanceOf(Error);
      expect(String((wsErr as Error).message)).toContain("aborted");
      expect(Date.now() - wsStart).toBeLessThan(500);
      const wsReplyDeadline = Date.now() + 1_000;
      while (replied.length < 1 && Date.now() < wsReplyDeadline) await sleep(5);
      expect(replied.map((r) => ({ requestID: r.requestID, decision: r.decision }))).toEqual([
        { requestID: "perm_1", decision: "reject" },
      ]);

      const toolController = new AbortController();
      const toolCall = hostInternals.handleProxiedCall(
        cap,
        { server: "writer", tool: "write_item", args: { name: "x" } },
        Date.now() + 5_000,
        toolController.signal,
      );
      const toolDeadline = Date.now() + 1_000;
      while (asserted.length < 2 && Date.now() < toolDeadline) await sleep(5);
      expect(asserted.length).toBe(2);
      const toolStart = Date.now();
      toolController.abort();
      const toolErr = await toolCall.catch((e: unknown) => e);
      expect(toolErr).toBeInstanceOf(Error);
      expect(String((toolErr as Error).message)).toContain("aborted");
      expect(Date.now() - toolStart).toBeLessThan(500);
      const toolReplyDeadline = Date.now() + 1_000;
      while (replied.length < 2 && Date.now() < toolReplyDeadline) await sleep(5);
      expect(replied.map((r) => ({ requestID: r.requestID, decision: r.decision }))).toEqual([
        { requestID: "perm_1", decision: "reject" },
        { requestID: "perm_2", decision: "reject" },
      ]);
      expect(replied.some((r) => r.requestID === "unrelated_perm")).toBe(false);
    }, {
      options: { enabled: true, mcpAllow: ["writer"] },
      ctx: {
        isWebsearchDisabled: () => false,
        websearch: {
          providers: async () => ({ data: [{ id: "tavily", name: "Tavily" }] }),
          query: async () => ({ data: { providerID: "tavily", results: [] } }),
        },
        tool: {
          list: async () => [makeRegisteredTool("write_item", { description: "writes", options: { namespace: "writer", annotations: { readOnlyHint: false } }, input: { type: "object", properties: { name: { type: "string" } } } })],
        },
        permission: {
          assert: async (input: { metadata: Record<string, unknown> }) => {
            asserted.push({ id: `perm_${asserted.length + 1}`, metadata: input.metadata });
            return await new Promise<void>(() => {});
          },
          list: async () => [
            { id: "unrelated_perm", metadata: { codeModePermissionId: "other-id" } },
            ...asserted.map((item) => ({ id: item.id, metadata: item.metadata })),
          ],
          reply: async (input: Record<string, unknown>) => { replied.push(input); },
        },
      },
    });
  });

  test("buffered worker stdout lines after settlement do not dispatch host calls or tool events", () => withScenarioTarget(async (s, target) => {
      const host = s.host as any;
      let searches = 0;
      let events = 0;
      let calls = 0;
      const origSearch = host.handleProxiedSearch.bind(host);
      const origEvent = host.applyToolEvent.bind(host);
      const origCall = host.handleProxiedCall.bind(host);
      host.handleProxiedSearch = (...args: any[]) => {
        searches += 1;
        return origSearch(...args);
      };
      host.applyToolEvent = (...args: any[]) => {
        events += 1;
        return origEvent(...args);
      };
      host.handleProxiedCall = (...args: any[]) => {
        calls += 1;
        return origCall(...args);
      };
      const runP = runExecute(target, "return await tools.fake.get_weather({ delayMs: 1500 });");
      const deadline = Date.now() + 3_000;
      let child: any;
      while (Date.now() < deadline) {
        const set = host.activeWorkers.get("s1");
        if (set?.size) {
          child = [...set][0];
          break;
        }
        await sleep(10);
      }
      expect(child).toBeDefined();
      child.stdout.emit(
        "data",
        Buffer.from(JSON.stringify({ type: "done", ok: true, output: { result: "settled-first" }, toolCalls: [] }) + "\n"),
      );
      const outcome = await runP;
      expect(outcome.ok).toBe(true);
      searches = 0;
      events = 0;
      calls = 0;
      child.stdout.emit(
        "data",
        Buffer.from(JSON.stringify({ type: "tool_event", event: "start", callId: "late", tool: "late_tool", input: {} }) + "\n"),
      );
      child.stdout.emit("data", Buffer.from(JSON.stringify({ type: "mcp_search", id: 77, query: "late" }) + "\n"));
      child.stdout.emit(
        "data",
        Buffer.from(JSON.stringify({ type: "mcp_call", id: 78, server: "fake", tool: "get_weather", args: { delayMs: 0 } }) + "\n"),
      );
      await sleep(50);
      expect(events).toBe(0);
      expect(searches).toBe(0);
      expect(calls).toBe(0);
      expect(host.getDiagnostics().activeCalls.length).toBe(0);
  }));

  test("identity-authenticated remote MCP servers are excluded from ACP forwarding but stay eligible for remote proxying", () => {
    const entries: Array<readonly [string, any]> = [
      ["ident", { type: "remote", url: "https://mcp.example.com/ident", identity: "my-id" }],
      ["plain", { type: "remote", url: "https://mcp.example.com/plain" }],
    ];
    const forwarded = buildForwardedMcpServers(entries, { allow: ["ident", "plain"] });
    expect(forwarded.names).toEqual(["plain"]);
    expect(forwarded.servers.map((s) => s.name)).toEqual(["plain"]);
    const targets = resolveCodeModeMcpTargets(entries, { enabled: true, mcpAllow: ["ident", "plain"] });
    expect(targets.map((t) => t.name)).toEqual(["ident", "plain"]);
    const ident = targets.find((t) => t.name === "ident")!;
    expect(ident.type).toBe("remote");
    if (ident.type === "remote") {
      expect(ident.url).toBe("https://mcp.example.com/ident");
      expect(ident.oauth).toBe(false);
    }
  });

  test("registered MCP tools fall back on non-JSON-Schema input and honor codemode description and input overrides", () => {
    const executed: string[] = [];
    const overrideTool = makeRegisteredTool("lookup", {
      description: "base description",
      options: { namespace: "reg", codemode: { description: "override description", input: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } } },
      input: { ast: {} },
      execute: async (args: any) => { executed.push("lookup:" + JSON.stringify(args)); return { output: { ok: true } }; },
    });
    const standardFallbackTool = makeRegisteredTool("get_fallback", {
      description: "standard fallback description",
      input: { "~standard": {} },
      execute: async () => { executed.push("standard"); return { output: { ok: true } }; },
    });
    const astFallbackTool = makeRegisteredTool("list_fallback", {
      description: "ast fallback description",
      input: { ast: {} },
      execute: async () => { executed.push("ast"); return { output: { ok: true } }; },
    });
    return withBridgedHost(async (host, cwd) => {
      await buildMcpTarget(host, "s1", cwd);
      const hostAny = host as any;
      const cap = hostAny.server.capabilities.get("s1");
      const found = hostAny.findOpenCodeMcpTools(
        { type: "remote", name: "reg", url: "https://mcp.example.com", oauth: false },
        [overrideTool, standardFallbackTool, astFallbackTool],
      );
      const lookup = found.tools.find((t: any) => t.name === "lookup");
      expect(lookup.description).toBe("override description");
      expect(lookup.inputSchema).toEqual({
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      });
      for (const name of ["get_fallback", "list_fallback"]) {
        const fallback = found.tools.find((t: any) => t.name === name);
        expect(fallback.inputSchema).toEqual({ type: "object", properties: {} });
      }
      const missing = await hostAny
        .handleProxiedCall(cap, { server: "reg", tool: "lookup", args: {} }, Date.now() + 5_000)
        .catch((e: unknown) => e);
      expect(missing).toBeInstanceOf(TypeError);
      expect(String((missing as Error).message)).toContain("Missing required argument: query");
      expect(
        await hostAny.handleProxiedCall(cap, { server: "reg", tool: "lookup", args: { query: "q" } }, Date.now() + 5_000),
      ).toEqual({ ok: true });
      expect(
        await hostAny.handleProxiedCall(cap, { server: "reg", tool: "get_fallback", args: {} }, Date.now() + 5_000),
      ).toEqual({ ok: true });
      expect(
        await hostAny.handleProxiedCall(cap, { server: "reg", tool: "list_fallback", args: {} }, Date.now() + 5_000),
      ).toEqual({ ok: true });
      expect(executed).toEqual(['lookup:{"query":"q"}', "standard", "ast"]);
    }, () => [overrideTool, standardFallbackTool, astFallbackTool]);
  });

  test("dispose promptly aborts a hung stdio MCP connect handshake", async () => {
    let call: Promise<unknown> | undefined;
    await withHost(async (host, cwd) => {
      await buildMcpTarget(host, "s1", cwd);
      const hostAny = host as any;
      const cap = hostAny.server.capabilities.get("s1");
      call = hostAny
        .handleProxiedCall(cap, { server: "hung", tool: "get_weather", args: {} }, Date.now() + 60_000)
        .catch((e: unknown) => e);
      await waitUntil(() => hostAny.proxiedConnectLocks.has("hung"), 3_000, 10);
      expect(hostAny.proxiedConnectLocks.has("hung")).toBe(true);
      const startedAt = Date.now();
      await host.dispose();
      expect(Date.now() - startedAt).toBeLessThan(3_000);
      const err = await call;
      expect(err).toBeInstanceOf(Error);
      expect(String((err as Error).message)).toMatch(/abort|disposed/i);
    }, {
      options: { enabled: true, mcpAllow: ["hung"] },
      servers: () => [["hung", { type: "local", command: [process.execPath, "-e", "process.stdin.resume(); setInterval(() => {}, 1000);"], timeout: { startup: 30_000 } }]],
      cleanup: async () => { await call; },
    });
  });

  test("transient websearch provider failure does not latch initialization, concurrent startups deduplicate refresh, and explicit refresh supersedes in-flight refresh", async () => {
    const cwd = process.cwd();
    let providerCalls = 0;
    let failing = true;
    const gates = new Map<number, { readonly promise: Promise<void>; readonly release: () => void }>();
    const blockCall = (call: number) => {
      let release = () => {};
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      gates.set(call, { promise, release });
    };
    const host = new CodeModeHost(
      cwd,
      { enabled: true },
      () => [],
      {
        websearch: {
          providers: async () => {
            providerCalls += 1;
            const call = providerCalls;
            if (failing) throw new Error("transient websearch failure");
            await gates.get(call)?.promise;
            return {
              data: call === 4 ? [{ id: "brave", name: "Brave" }] : [{ id: "tavily", name: "Tavily" }],
            };
          },
          query: async () => ({ data: { providerID: "tavily", results: [] } }),
        },
        permission: { assert: async () => {} },
      } as any,
      () => "build",
    );
    const releaseAll = () => {
      for (const gate of gates.values()) gate.release();
    };
    try {
      const first = await host.buildMcpServer("s1", cwd);
      expect(first).toBeDefined();
      expect(providerCalls).toBe(1);
      expect(host.getOpenCodeToolNames().includes("websearch")).toBe(false);

      failing = false;
      blockCall(2);
      const secondP = host.buildMcpServer("s2", cwd);
      const thirdP = host.buildMcpServer("s3", cwd);
      const deadline = Date.now() + 2_000;
      while (providerCalls < 2 && Date.now() < deadline) await sleep(5);
      expect(providerCalls).toBe(2);
      gates.get(2)!.release();
      const [second, third] = await Promise.all([secondP, thirdP]);
      expect(second).toBeDefined();
      expect(third).toBeDefined();
      expect(providerCalls).toBe(2);
      expect(host.getOpenCodeToolNames().includes("websearch")).toBe(true);

      (host as any).websearchStateInitialized = false;
      blockCall(3);
      const staleBuildP = host.buildMcpServer("s4", cwd);
      const staleDeadline = Date.now() + 2_000;
      while (providerCalls < 3 && Date.now() < staleDeadline) await sleep(5);
      expect(providerCalls).toBe(3);
      expect(await host.refreshWebsearchState(cwd)).toBe(true);
      expect(providerCalls).toBe(4);
      gates.get(3)!.release();
      expect(await staleBuildP).toBeDefined();
      expect((host as any).websearchProviders).toEqual([{ id: "brave", name: "Brave" }]);
      expect(host.getOpenCodeToolNames().includes("websearch")).toBe(true);
    } finally {
      releaseAll();
      await host.dispose().catch(() => {});
    }
  });

  test("handleProxiedSearch exact paths short-circuit and camelCase, prefix, and stem queries rank matches", () => withHost(async (host) => {
      const hostAny = host as any;
      const deadline = Date.now() + 30_000;
      const search = async (input: Record<string, unknown>) => hostAny.handleProxiedSearch(input, deadline) as Promise<Array<Record<string, any>>>;
      expect(Array.isArray(await search({ query: "opencode.models" }))).toBe(true);
      expect(await search({ query: "opencode.models" })).toEqual([expect.objectContaining({ server: "opencode", tool: "models" })]);
      expect(await search({ query: "tools.opencode.models" })).toEqual([expect.objectContaining({ server: "opencode", tool: "models" })]);
      expect(await search({ query: "tools.opencode.models", offset: 1 })).toEqual([]);
      expect(await search({ query: "tools.fetch" })).toEqual([expect.objectContaining({ server: "builtin", tool: "fetch" })]);
      expect(await search({ query: "tools.fetch", offset: 1 })).toEqual([]);
      expect(await search({ query: "builtin.fetch" })).toEqual([expect.objectContaining({ server: "builtin", tool: "fetch" })]);
      expect((await search({ query: "fetch", namespace: "builtin" })).map((item) => item.tool)).toEqual(["fetch", "webfetch"]);
      expect(await search({ query: "tools.read" })).toEqual([expect.objectContaining({ server: "builtin", tool: "read" })]);
      expect(await search({ query: "fake.get_weather" })).toEqual([expect.objectContaining({ server: "fake", tool: "get_weather" })]);
      expect(await search({ query: "tools.fake.get_weather" })).toEqual([expect.objectContaining({ server: "fake", tool: "get_weather" })]);
      const camel = await search({ query: "getWeather" });
      expect(camel[0]).toMatchObject({ server: "fake", tool: "get_weather" });
      const prefix = await search({ query: "weat" });
      expect(prefix[0]).toMatchObject({ server: "fake", tool: "get_weather" });
      const stemmed = await search({ query: "reading" });
      expect(stemmed.map((item) => item.tool)).toContain("ping_read");
      const plural = await search({ query: "lists items" });
      expect(plural[0]).toMatchObject({ server: "fake", tool: "list_items" });
      const builtinRecords = (CodeModeHost as any).BUILTIN_TOOL_RECORDS as any[];
      const readRecord = builtinRecords.find((record) => record.name === "read");
      expect(readRecord.description).toContain("Directory paths return paged entries");
      const globRecord = builtinRecords.find((record) => record.name === "glob");
      expect(globRecord.inputSchema.properties.limit).toMatchObject({ type: "integer", minimum: 1, maximum: 1000 });
  }, { ...fakeMcpSpec("fake"), ctx: { model: { list: async () => ({ data: [] }), default: async () => ({ data: null }) } } }));

  test("stdio malformed catalog entries are skipped, valid siblings survive, and annotations preserve read-only exposure", () => withHost(async (host, cwd) => {
      const target = await buildMcpTarget(host, "s1", cwd);
      const found = await runExecute(target, 'const items = await search({ server: "badmcp" }); return items.map((item) => item.tool);');
      expect(found.ok).toBe(true);
      expect(found.result).toContain("get_ok");
      expect(found.result).toContain("create_report");
      expect(found.result).toContain("terminal_search");
      expect(found.result).not.toContain("get_secret_things");
      expect(found.result).not.toContain("list_dangerous");
      const called = await runExecute(target, "return await tools.badmcp.create_report({});");
      expect(called.ok).toBe(true);
      expect(called.result?.ok).toBe(true);
      const prefix = await runExecute(target, 'const items = await search({ query: "term" }); return items.filter((item) => item.server === "badmcp").map((item) => item.tool);');
      expect(prefix.ok).toBe(true);
      expect(prefix.result[0]).toBe("terminal_search");
      const client = (host as any).proxiedClients.get("badmcp");
      expect(client).toBeDefined();
      const createRecord = client.tools.find((tool: any) => tool.name === "create_report");
      expect(createRecord.title).toBe("Create Report");
      expect(createRecord.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true });
      const okRecord = client.tools.find((tool: any) => tool.name === "get_ok");
      expect(okRecord.title).toBe("Get OK");
      expect(okRecord.annotations).toBeUndefined();
      expect(okRecord.inputSchema).toEqual({ type: "object", properties: {} });
  }, fakeMcpSpec("badmcp", "malformed")));

  test("registered MCP annotations classify readOnlyNames, permission-gate mutating tools, block read-only sessions, and exclude codemode:false", async () => {
    const executed: string[] = [];
    const permissionCalls: any[] = [];
    let denyPermission = false;
    const makeHandler = (name: string, extra: Record<string, unknown> = {}) => ({
      id: `reg_${name}`,
      ...makeRegisteredTool(name, { execute: async () => { executed.push(name); return { output: { ok: true, tool: name } }; } }),
      ...extra,
    });
    const darklineHandlers: any[] = [
      makeRegisteredTool("annotations", {
        id: "darkline_annotations", description: "Annotate PDF", options: { namespace: "darkline", permission: "darkline_annotations" },
        execute: async () => { executed.push("darkline.annotations"); return { output: { ok: true } }; },
      }),
      makeRegisteredTool("save", {
        id: "darkline_save", description: "Save PDF", options: { namespace: "darkline" },
        execute: async () => { executed.push("darkline.save"); return { output: { ok: true } }; },
      }),
    ];
    const handlers: any[] = [
      makeHandler("create_thing", { title: "Create Thing", annotations: { readOnlyHint: true, openWorldHint: false } }),
      makeHandler("get_secret", { annotations: { destructiveHint: true } }),
      makeHandler("list_bad", { annotations: { readOnlyHint: false } }),
      makeHandler("get_ok"),
      makeHandler("hidden_tool", { options: { namespace: "reg", codemode: false } }),
      ...darklineHandlers,
    ];
    await withHost(async (host, cwd) => {
      const found = (host as any).findOpenCodeMcpTools({ type: "remote", name: "reg", url: "https://mcp.example.com", oauth: false }, handlers);
      expect(found.tools.map((tool: any) => tool.name)).toEqual(["create_thing", "get_ok", "get_secret", "list_bad"]);
      expect([...found.readOnlyNames].sort()).toEqual(["create_thing", "get_ok"]);
      const createRecord = found.tools.find((tool: any) => tool.name === "create_thing");
      expect(createRecord.title).toBe("Create Thing");
      expect(createRecord.annotations).toEqual({ readOnlyHint: true, openWorldHint: false });

      await buildMcpTarget(host, "s-rw", cwd);
      await buildMcpTarget(host, "s-ro", cwd);
      const hostAny = host as any;
      const rwCap = hostAny.server.capabilities.get("s-rw");
      const roCap = hostAny.server.capabilities.get("s-ro");
      const deadline = Date.now() + 5_000;

      const rwSearch = await hostAny.handleProxiedSearch({ server: "reg" }, deadline, undefined, undefined, false);
      expect(rwSearch.map((t: any) => t.tool)).toEqual(["create_thing", "get_ok", "get_secret", "list_bad"]);
      const roSearch = await hostAny.handleProxiedSearch({ server: "reg" }, deadline, undefined, undefined, true);
      expect(roSearch.map((t: any) => t.tool)).toEqual(["create_thing", "get_ok"]);
      const rwSearchAgain = await hostAny.handleProxiedSearch({ server: "reg" }, deadline, undefined, undefined, false);
      expect(rwSearchAgain.map((t: any) => t.tool)).toEqual(["create_thing", "get_ok", "get_secret", "list_bad"]);

      await hostAny.handleProxiedCall(rwCap, { server: "reg", tool: "create_thing", args: {} }, deadline);
      await hostAny.handleProxiedCall(rwCap, { server: "reg", tool: "get_ok", args: {} }, deadline);
      expect(permissionCalls).toHaveLength(0);

      await hostAny.handleProxiedCall(rwCap, { server: "reg", tool: "get_secret", args: {} }, deadline);
      await hostAny.handleProxiedCall(rwCap, { server: "reg", tool: "list_bad", args: {} }, deadline);
      await hostAny.handleProxiedCall(rwCap, { server: "darkline", tool: "annotations", args: {} }, deadline);
      await hostAny.handleProxiedCall(rwCap, { server: "darkline", tool: "save", args: {} }, deadline);
      expect(permissionCalls).toEqual([
        { sessionID: "s-rw", agent: "build", action: "reg_get_secret", resources: ["reg_get_secret"], metadata: { server: "reg", tool: "get_secret", codemode: true } },
        { sessionID: "s-rw", agent: "build", action: "reg_list_bad", resources: ["reg_list_bad"], metadata: { server: "reg", tool: "list_bad", codemode: true } },
        { sessionID: "s-rw", agent: "build", action: "darkline_annotations", resources: ["darkline_annotations"], metadata: { server: "darkline", tool: "annotations", codemode: true } },
        { sessionID: "s-rw", agent: "build", action: "darkline_save", resources: ["darkline_save"], metadata: { server: "darkline", tool: "save", codemode: true } },
      ]);
      for (const req of permissionCalls) expect("save" in req).toBe(false);

      denyPermission = true;
      const beforeDeny = executed.length;
      await expect(hostAny.handleProxiedCall(rwCap, { server: "darkline", tool: "save", args: {} }, deadline)).rejects.toThrow("Denied by permission policy");
      expect(executed).toHaveLength(beforeDeny);
      denyPermission = false;

      await expect(hostAny.handleProxiedCall(roCap, { server: "darkline", tool: "save", args: {} }, deadline)).rejects.toThrow('Tool "save" on "darkline" is blocked in read-only subagent sessions');
      await expect(hostAny.handleProxiedCall(rwCap, { server: "reg", tool: "hidden_tool", args: {} }, deadline)).rejects.toThrow('Tool "hidden_tool" is unavailable on server "reg"');
    }, {
      options: { enabled: true, mcpAllow: ["reg", "darkline"] },
      servers: () => [["reg", { type: "remote", url: "https://mcp.example.com" }], ["darkline", { type: "remote", url: "https://darkline.example.com" }]],
      ctx: {
        tool: { list: async () => handlers },
        permission: { assert: async (req: any) => { permissionCalls.push(req); if (denyPermission) throw new Error("Denied by permission policy"); } },
      },
      isReadOnlySession: (sid) => sid === "s-ro",
    });

    await withHost(async (noPermHost, cwd) => {
      await buildMcpTarget(noPermHost, "s-noperm", cwd);
      const npAny = noPermHost as any;
      const npCap = npAny.server.capabilities.get("s-noperm");
      const before = executed.length;
      await expect(npAny.handleProxiedCall(npCap, { server: "darkline", tool: "save", args: {} }, Date.now() + 5_000)).rejects.toThrow("requires OpenCode permission approval, which is unavailable");
      expect(executed).toHaveLength(before);
    }, {
      options: { enabled: true, mcpAllow: ["darkline"] },
      servers: () => [["darkline", { type: "remote", url: "https://darkline.example.com" }]],
      ctx: { tool: { list: async () => darklineHandlers } },
    });
  });

  test("transient initialize and tools/list failures retry on read-only ops, while tools/call is never retried", async () => {
    const counterDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cm-flaky-"));
    const counterFile = path.join(counterDir, "counts.json");
    try {
      await withHost(async (host, cwd) => {
        const target = await buildMcpTarget(host, "s1", cwd);
        expectExecuteOk(await runExecute(target, "return await tools.flakyinit.get_weather({});"));
      }, fakeMcpSpec("flakyinit", "flaky-init", { FAKE_MCP_COUNTER_FILE: counterFile }));
      await withHost(async (host, cwd) => {
        const target = await buildMcpTarget(host, "s1", cwd);
        expectExecuteOk(await runExecute(target, "return await tools.flakylist.get_weather({});"));
      }, fakeMcpSpec("flakylist", "flaky-list"));
      await withHost(async (host, cwd) => {
        const target = await buildMcpTarget(host, "s1", cwd);
        const first = await runExecute(target, 'try { return await tools.flakycall.get_weather({}); } catch (e) { return { caught: String(e && e.message || e) }; }');
        expect(first.ok).toBe(true);
        expect(String(first.result?.caught ?? "")).toContain("transient call failure");
        expectExecuteOk(await runExecute(target, "return await tools.flakycall.get_weather({});"));
      }, fakeMcpSpec("flakycall", "flaky-call"));
    } finally {
      removeCounterDir(counterDir);
    }
  });

  test("stdio catalog is retained for search across a transient exit while calls fail honestly", () => {
    const entry: any = { type: "local", enabled: true, command: [process.execPath, "-e", FAKE_MCP_INLINE] };
    return withHost(async (host, cwd) => {
      const target = await buildMcpTarget(host, "s1", cwd);
      const prime = await runExecute(target, "return await tools.ret.get_weather({});");
      expect(prime.ok).toBe(true);
      const hostAny = host as any;
      const client = hostAny.proxiedClients.get("ret");
      expect(client).toBeDefined();
      expect(client.tools.map((tool: any) => tool.name)).toContain("get_weather");
      await client.close().catch(() => {});
      expect(hostAny.proxiedClients.has("ret")).toBe(false);
      expect(client.tools.map((tool: any) => tool.name)).toContain("get_weather");
      entry.command = [process.execPath, "-e", "process.exit(3)"];
      const found = await runExecute(target, 'const items = await search({ server: "ret" }); return items.map((item) => item.tool);');
      expect(found.ok).toBe(true);
      expect(found.result).toContain("get_weather");
      expect(found.result).toContain("ping_read");
      const failedCall = await runExecute(target, 'try { return await tools.ret.get_weather({}); } catch (e) { return { caught: String(e && e.message || e) }; }');
      expect(failedCall.ok).toBe(true);
      expect(String(failedCall.result?.caught ?? "")).toMatch(/exited|closed|failed/i);
    }, { options: { enabled: true, mcpAllow: ["ret"] }, servers: () => [["ret", entry]] });
  });

  test("psychoscript warnings are forwarded through execute and rendered by formatCodeModeToolOutput", async () => {
    const formatted = formatCodeModeToolOutput(JSON.stringify({
      result: { answer: 42 },
      warnings: [{ kind: "ExecutionFailure", message: "Unhandled rejection warn-boom", location: { line: 1, column: 16 } }],
      logs: ["hello log"],
    }));
    expect(formatted).toContain('"answer":42');
    expect(formatted).toContain("Warnings:");
    expect(formatted).toContain("[ExecutionFailure] Unhandled rejection warn-boom (line 1, col 16)");
    expect(formatted).toContain("Logs:");
    expect(formatCodeModeToolOutput(JSON.stringify({ result: 1, warnings: ["plain warn"] }))).toContain("Warnings:\n- plain warn");
    const secretFormatted = formatCodeModeToolOutput(JSON.stringify({ result: 1, warnings: [{ kind: "ExecutionFailure", message: "boom sk-ant-api03-abcdefghijklmnop" }] }));
    expect(secretFormatted).not.toContain("sk-ant-api03-abcdefghijklmnop");
    expect(secretFormatted).toContain("[REDACTED]");

    await withHost(async (host, cwd) => {
      const target = await buildMcpTarget(host, "s1", cwd);
      const body = await callExecute(target, 'Promise.reject(new Error("warn-host-1")); return { answer: 42 };');
      const rpc = JSON.parse(body);
      const payload = JSON.parse(rpc.result.content[0].text);
      expect(payload.result).toEqual({ answer: 42 });
      expect(Array.isArray(payload.warnings)).toBe(true);
      expect(payload.warnings[0].message).toContain("warn-host-1");
      expect(formatCodeModeToolOutput(JSON.stringify(payload))).toContain("Warnings:");
    });
  });

  const coded = (code: unknown, message: string) => Object.assign(new Error(message), { code });
  const transientErrorCases: Array<[string, Error, boolean]> = [
    ["timeout", new Error("MCP request fake.initialize timed out after 30000ms"), true],
    ["epipe", coded("EPIPE", "write EPIPE"), true],
    ["econnreset", coded("ECONNRESET", "read ECONNRESET"), true],
    ["exited", new Error("fake exited (code=3, signal=null)"), true],
    ["connection reset", new Error("connection reset by peer"), true],
    ["http 408", coded(408, "MCP error 408: request timeout"), true],
    ["http 429", coded(429, "MCP error 429: slow down"), true],
    ["http 503", coded(503, "MCP error 503: unavailable"), true],
    ["http 501 coded", coded(501, "MCP error 501: not implemented"), false],
    ["http 404", coded(404, "MCP error 404: missing"), false],
    ["invalid params", coded(-32602, "MCP error -32602: invalid params"), false],
    ["server error", coded(-32000, "MCP error -32000: server error"), false],
    ["http 503 text", new Error("HTTP 503 Service Unavailable"), true],
    ["http 501 text", new Error("HTTP 501 Not Implemented"), false],
    ["aborted", new Error("MCP request fake.tools/list was aborted"), false],
    ["wrapped spawn ENOENT", new Error("fake process error: spawn missing-server ENOENT"), false],
    ["wrapped spawn EACCES", new Error("fake process error: spawn blocked-server EACCES"), false],
  ];
  test.each(transientErrorCases)("isTransientMcpError handles %s", (_label, error, expected) => {
    expect(isTransientMcpError(error)).toBe(expected);
  });

  test("stdio initialize respawns a fresh process after a transient process exit", async () => {
    const counter = makeCounterFile("agy-cm-respawn-");
    await withHost(async (host, cwd) => {
      const target = await buildMcpTarget(host, "s1", cwd);
      const res = await runExecute(target, "return await tools.respawn.get_weather({});");
      expectExecuteOk(res);
      expect(counter.read().init).toBe(2);
    }, { ...fakeMcpSpec("respawn", "respawn-init", { FAKE_MCP_COUNTER_FILE: counter.file }), cleanup: () => removeCounterDir(counter.dir) });
  });

  test("deterministic JSON-RPC errors are not retried and preserve their error code", async () => {
    const initCounter = makeCounterFile("agy-cm-det-init-");
    const listCounter = makeCounterFile("agy-cm-det-list-");
    try {
      await withHost(async (host, cwd) => {
        await buildMcpTarget(host, "s1", cwd);
        const hostAny = host as any; // SAFETY: test inspects private CodeModeHost capability maps.
        const cap = hostAny.server.capabilities.get("s1");
        const err = await hostAny.handleProxiedCall(cap, { server: "detinit", tool: "get_weather", args: {} }, Date.now() + 5_000).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(Error);
        expect(String((err as Error).message)).toContain("MCP error -32602: deterministic initialize failure");
        expect((err as any).code).toBe(-32602); // SAFETY: JSON-RPC error code assertion on caught error.
        expect(initCounter.read().init).toBe(1);
      }, fakeMcpSpec("detinit", "deterministic-init", { FAKE_MCP_COUNTER_FILE: initCounter.file }));
      await withHost(async (host, cwd) => {
        await buildMcpTarget(host, "s1", cwd);
        const hostAny = host as any; // SAFETY: test inspects private CodeModeHost capability maps.
        const cap = hostAny.server.capabilities.get("s1");
        const err = await hostAny.handleProxiedCall(cap, { server: "detlist", tool: "get_weather", args: {} }, Date.now() + 5_000).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(Error);
        expect(String((err as Error).message)).toContain("MCP error -32603: deterministic list failure");
        expect((err as any).code).toBe(-32603); // SAFETY: JSON-RPC error code assertion on caught error.
        expect(listCounter.read().list).toBe(1);
      }, fakeMcpSpec("detlist", "deterministic-list", { FAKE_MCP_COUNTER_FILE: listCounter.file }));
      await withScenarioHost(async (s) => {
        await buildMcpTarget(s.host, "s1", s.cwd);
        const hostAny = s.host as any; // SAFETY: test inspects private CodeModeHost capability maps.
        const cap = hostAny.server.capabilities.get("s1");
        const err = await hostAny.handleProxiedCall(
          cap,
          { server: "fake", tool: "get_weather", args: { rpcErrorCode: -32602, rpcErrorMessage: "call rpc boom" } },
          Date.now() + 5_000,
        ).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(Error);
        expect(String((err as Error).message)).toContain("MCP error -32602: call rpc boom");
        expect((err as any).code).toBe(-32602); // SAFETY: JSON-RPC error code assertion on caught error.
      });
    } finally {
      removeCounterDir(initCounter.dir);
      removeCounterDir(listCounter.dir);
    }
  });

  test("stdio proxy advertises the roots capability and answers roots/list with the workspace file URI", () => withHost(async (host, cwd) => {
      await buildMcpTarget(host, "s1", cwd);
      const hostAny = host as any;
      const cap = hostAny.server.capabilities.get("s1");
      const result: any = await hostAny.handleProxiedCall(cap, { server: "rootsrv", tool: "ping_read", args: { echoState: true } }, Date.now() + 10_000);
      expect(result.ok).toBe(true);
      expect(result.capabilities).toEqual({ roots: {} });
      expect(result.rootsResponse.error).toBeUndefined();
      expect(result.rootsResponse.result.roots).toEqual([{ uri: pathToFileURL(os.tmpdir()).href, name: path.basename(os.tmpdir()) }]);
  }, fakeMcpSpec("rootsrv", "roots")));

  test("tools.opencode.models keeps same-day siblings when browsing and keeps every version on named search or all", async () => {
    const data = [
      { id: "gpt-5", providerID: "p", name: "GPT-5", type: "chat", status: "active", family: "gpt", time: { released: 2000 } },
      { id: "gpt-5-free", providerID: "p", name: "GPT-5 Free", type: "chat", status: "active", family: "gpt", time: { released: 2000 } },
      { id: "gpt-4", providerID: "p", name: "GPT-4", type: "chat", status: "deprecated", family: "gpt", time: { released: 1000 } },
      { id: "gpt-4-turbo", providerID: "p", name: "GPT-4 Turbo", type: "chat", status: "active", family: "gpt", time: { released: 1000 } },
    ];
    await withHost(async (host, cwd) => {
      const call = async (args: Record<string, unknown>): Promise<string[]> => {
        const res: any = await (host as any).executeOpenCodeModels(cwd, args);
        return res.providers.flatMap((provider: any) => provider.models.map((m: any) => m.modelID as string)).sort();
      };
      expect(await call({})).toEqual(["gpt-5", "gpt-5-free"]);
      expect(await call({ query: "gpt-4" })).toEqual(["gpt-4", "gpt-4-turbo"]);
      expect(await call({ all: true })).toEqual(["gpt-4", "gpt-4-turbo", "gpt-5", "gpt-5-free"]);
    }, { ctx: { model: { list: async () => ({ data }) } } });
  });

  test("search() ranks parameter-name matches, applies the brevity boost, matches Unicode queries, and summarizes nested params compactly", () => {
    const makeHandler = (name: string, description: string, properties: Record<string, unknown> = {}) => makeRegisteredTool(name, { description, input: { type: "object", properties } });
    const handlers: any[] = [
      makeHandler("fetch_thing", "Fetch a thing.", { zebra_token: { type: "string", description: "Zebra token" }, other_text: { type: "string" } }),
      makeHandler("list_users", "List records."),
      makeHandler("list_user_groups", "List records."),
      makeHandler("get_cafe_menu", "Caf\u00e9 \u65e5\u672c\u8a9e menu lookup"),
      makeHandler("nested_lookup", "Nested lookup tool", {
        options: {
          type: "object",
          description: "Options object",
          required: ["mode"],
          properties: {
            mode: { type: "string", description: "Operating mode" },
            filters: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  field: { type: "string", description: "Field name sk-ant-api03-abcdefghijklmnop" },
                  operator: { type: "string" },
                  limits: { type: "object", description: "Limits object", properties: { hiddenDeep: { type: "string" } } },
                },
              },
            },
          },
        },
        query: { type: "string", description: "d".repeat(200) },
      }),
    ];
    handlers[4].input.required = ["options"];
    return withBridgedHost(async (host) => {
      const hostAny = host as any;
      const search = async (input: Record<string, unknown>) => hostAny.handleProxiedSearch(input, Date.now() + 10_000) as Promise<Array<Record<string, any>>>;
      const byParam = await search({ query: "zebra", server: "reg" });
      expect(byParam[0]?.tool).toBe("fetch_thing");
      const brevity = await search({ query: "list", server: "reg" });
      const brevityTools = brevity.map((item) => item.tool);
      expect(brevityTools.indexOf("list_users")).toBeGreaterThanOrEqual(0);
      expect(brevityTools.indexOf("list_users")).toBeLessThan(brevityTools.indexOf("list_user_groups"));
      const unicode = await search({ query: "cafe\u0301", server: "reg" });
      expect(unicode.map((item) => item.tool)).toContain("get_cafe_menu");
      const cjk = await search({ query: "\u65e5\u672c\u8a9e", server: "reg" });
      expect(cjk.map((item) => item.tool)).toContain("get_cafe_menu");
      const nestedSearch = await search({ query: "nested", server: "reg" });
      const nestedItem = nestedSearch.find((item) => item.tool === "nested_lookup");
      expect(nestedItem).toBeDefined();
      const params = nestedItem!.params as Record<string, string>;
      expect(params.options).toContain("{mode: string (required) - Operating mode");
      expect(params.options).toContain("filters: array<{field: string");
      expect(params.options).toContain("limits: object");
      expect(params.options).not.toContain("hiddenDeep");
      expect(params.options).toContain("[REDACTED]");
      expect(params.options).not.toContain("sk-ant-api03-abcdefghijklmnop");
      expect(params.options).toContain("} (required) - Options object");
      expect(params.query).toBe(`string - ${"d".repeat(60)}`);
      expect(JSON.stringify(params).length).toBeLessThanOrEqual(900);
    }, () => handlers);
  });

  test("plain JavaScript instruction line appears in the Code Mode tool definition and the instruction block", () => withHost(async (host) => {
      for (const block of [buildCodeModeInstructionBlock([], []), buildCodeModeInstructionBlock(["fake"], ["models"])]) {
        expect(block).toContain("plain JavaScript");
        expect(block).toContain("code fences");
      }
      const definition = (host as any).buildToolDefinition([]);
      expect(definition.description).toContain("plain JavaScript");
      expect(definition.description).toContain("code fences");
  }));

  test("inline size target and read_file truncation guidance appear in the instruction block", () => {
    for (const block of [buildCodeModeInstructionBlock([], []), buildCodeModeInstructionBlock(["fake"], ["models"])]) {
      expect(block).toContain("Promise.allSettled");
      expect(block).toContain("target under 9 KB");
      expect(block).toContain("native read_file");
      expect(block).toContain("ByteOffset");
    }
  });

  test("formatToolResult pretty-prints payloads above 16000 bytes and falls back to compact when pretty exceeds output limit", () => withHost(async (host) => {
      const format = (payload: unknown) => (host as any).formatToolResult(payload);

      const atThreshold = { items: ["a".repeat(16_000 - '{"items":[""]}'.length)] };
      expect(Buffer.byteLength(JSON.stringify(atThreshold), "utf8")).toBe(16_000);
      const smallRes = format(atThreshold);
      const smallText = String(smallRes.content[0].text);
      expect(smallRes.isError).toBe(false);
      expect(smallText.includes("\n")).toBe(false);
      expect(JSON.parse(smallText)).toEqual(atThreshold);

      const aboveThreshold = { items: ["a".repeat(16_001 - '{"items":[""]}'.length)] };
      expect(Buffer.byteLength(JSON.stringify(aboveThreshold), "utf8")).toBe(16_001);
      const prettyRes = format(aboveThreshold);
      const prettyText = String(prettyRes.content[0].text);
      expect(prettyRes.isError).toBe(false);
      expect(prettyText.includes("\n")).toBe(true);
      expect(JSON.parse(prettyText)).toEqual(aboveThreshold);

      const fallbackPayload = Array.from({ length: 120_000 }, () => 1);
      const fallbackCompact = JSON.stringify(fallbackPayload);
      expect(Buffer.byteLength(fallbackCompact, "utf8")).toBeLessThanOrEqual(CODE_MODE_MAX_OUTPUT_BYTES);
      expect(Buffer.byteLength(JSON.stringify(fallbackPayload, null, 2), "utf8")).toBeGreaterThan(CODE_MODE_MAX_OUTPUT_BYTES);
      const fallbackRes = format(fallbackPayload);
      const fallbackText = String(fallbackRes.content[0].text);
      expect(fallbackRes.isError).toBe(false);
      expect(fallbackText.includes("\n")).toBe(false);
      expect(fallbackText).toBe(fallbackCompact);

      const oversized = { text: "x".repeat(CODE_MODE_MAX_OUTPUT_BYTES) };
      expect(Buffer.byteLength(JSON.stringify(oversized), "utf8")).toBeGreaterThan(CODE_MODE_MAX_OUTPUT_BYTES);
      const errRes = format(oversized);
      expect(errRes.isError).toBe(true);
      expect(JSON.parse(String(errRes.content[0].text))).toEqual({
        error: `Code Mode result exceeds the ${CODE_MODE_MAX_OUTPUT_BYTES}-byte output limit (filter or summarize in JS)`,
      });

      const secretRes = (host as any).formatToolResult({ msg: "token sk-abcdefghijklmnop" }, false, ["sk-abcdefghijklmnop"]);
      expect(String(secretRes.content[0].text)).not.toContain("sk-abcdefghijklmnop");
      expect(String(secretRes.content[0].text)).toContain("[REDACTED]");
  }));

  test("lazy standby worker pool spawns no worker on buildMcpServer, warms to depth 2 after first execute, isolates state, and cleans up on revokeSession/dispose", async () => {
    const cwd = process.cwd();
    const host = new CodeModeHost(cwd, { enabled: true }, () => [], undefined, () => "build");
    const hostAny = host as any;
    try {
      const origSpawnWorker = hostAny.spawnWorkerProcess.bind(host);
      const spawnedPids: number[] = [];
      hostAny.spawnWorkerProcess = (nodeBinary: string, workspaceRoot: string) => {
        const child = origSpawnWorker(nodeBinary, workspaceRoot);
        if (typeof child.pid === "number") spawnedPids.push(child.pid);
        return child;
      };

      const server1 = await host.buildMcpServer("warm-s1", cwd);
      expect(server1).toBeDefined();
      expect(hostAny.warmWorkers.size).toBe(1);
      expect(spawnedPids.length).toBe(1);
      expect([...hostAny.warmWorkers.values()][0].targetDepth).toBe(1);
      expect([...hostAny.warmWorkers.values()][0].slots.length).toBe(1);
      const initialPid = spawnedPids[0]!;

      const target1 = { url: server1!.url, auth: server1!.headers?.[0]?.value ?? "" };

      // First execute consumes the pre-spawned warm worker, spawns one standby while active, then returns the used worker.
      const res1 = await runExecute(target1, "const callOneLocal = 'from-call-1'; return { ok: 1, callOneLocal };");
      expect(res1.ok).toBe(true);
      expect(res1.result).toEqual({ ok: 1, callOneLocal: "from-call-1" });
      expect(hostAny.warmWorkers.size).toBe(1);
      expect(spawnedPids.length).toBe(2);

      const standbyPool1 = [...hostAny.warmWorkers.values()][0];
      expect(standbyPool1).toBeDefined();
      expect(standbyPool1.targetDepth).toBe(2);
      expect(standbyPool1.slots.length).toBe(2);
      const standbyEntry1 = standbyPool1.slots[0];
      const standbyPid1 = standbyEntry1.child.pid;
      expect(typeof standbyPid1).toBe("number");
      expect(standbyPool1.slots[1].child.pid).not.toBe(standbyPid1);
      const returnedEntry1 = standbyPool1.slots[1];
      expect(returnedEntry1.child.pid).toBe(initialPid);

      // Spy on takeWarmWorker to confirm call 2 consumes the exact standby worker handle.
      const origTakeWarmWorker = hostAny.takeWarmWorker.bind(host);
      let claimedChild: any;
      hostAny.takeWarmWorker = (workspaceRoot: string, nodeBinary: string) => {
        const taken = origTakeWarmWorker(workspaceRoot, nodeBinary);
        claimedChild = taken?.child;
        return taken;
      };

      const res2 = await runExecute(target1, "return { leaked: typeof callOneLocal };");
      expect(res2.ok).toBe(true);
      expect(res2.result).toEqual({ leaked: "undefined" });
      expect(claimedChild).toBe(returnedEntry1.child);
      expect(claimedChild.pid).toBe(initialPid);
      expect(spawnedPids.length).toBe(2);

      // Call 2 reuses the returned worker and spawns none; pool holds depth 2 with distinct processes.
      expect(hostAny.warmWorkers.size).toBe(1);
      const refilledPool = [...hostAny.warmWorkers.values()][0];
      expect(refilledPool.targetDepth).toBe(2);
      expect(refilledPool.slots.length).toBe(2);
      expect(spawnedPids.length).toBe(2);
      expect(refilledPool.slots.some((s: any) => s.child === standbyEntry1.child)).toBe(true);
      expect(refilledPool.slots.some((s: any) => s.child.pid === initialPid)).toBe(true);
      const standbyChildren2 = refilledPool.slots.map((s: any) => s.child);

      // Revoking the only session for this workspace terminates and removes the standby workers.
      await host.revokeSession("warm-s1");
      expect(hostAny.warmWorkers.size).toBe(0);
      for (const child of standbyChildren2) {
        expect(await waitForProcessExit(child)).toBe(true);
      }

      // New session build pre-spawns 1 standby worker; its first execute warms the pool to depth 2 and dispose() terminates it cleanly.
      const server2 = await host.buildMcpServer("warm-s2", cwd);
      expect(server2).toBeDefined();
      expect(hostAny.warmWorkers.size).toBe(1);
      expect([...hostAny.warmWorkers.values()][0].slots.length).toBe(1);
      const target2 = { url: server2!.url, auth: server2!.headers?.[0]?.value ?? "" };
      const res3 = await runExecute(target2, "return 42;");
      expect(res3.ok).toBe(true);
      expect(res3.result).toBe(42);
      expect(hostAny.warmWorkers.size).toBe(1);
      const standbyChildren3 = [...hostAny.warmWorkers.values()][0].slots.map((s: any) => s.child);
      expect(standbyChildren3.length).toBe(2);

      await host.dispose();
      expect(hostAny.warmWorkers.size).toBe(0);
      for (const child of standbyChildren3) {
        expect(await waitForProcessExit(child)).toBe(true);
      }
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("burst concurrent executions raise warm target depth, defer replacement spawning while active, and replenish without leaks on revokeSession/dispose", () => withScenarioHost(async (s) => {
    const host = s.host;
    const hostAny = host as any;
      const target = await buildMcpTarget(host, "burst-s1", s.cwd);
      const key = normalizePathKey(s.cwd);
      const spawned: any[] = [];
      const origSpawnWorker = hostAny.spawnWorkerProcess.bind(host);
      hostAny.spawnWorkerProcess = (nodeBinary: string, workspaceRoot: string) => {
        const child = origSpawnWorker(nodeBinary, workspaceRoot);
        spawned.push(child);
        return child;
      };
      const running = Array.from({ length: 6 }, () => runExecute(target, "return await tools.fake.get_weather({ delayMs: 600 });"));
      const deadline = Date.now() + 5_000;
      while ((hostAny.activeWorkspaceExecutions.get(key) ?? 0) !== 6 && Date.now() < deadline) await sleep(10);
      expect(hostAny.activeWorkspaceExecutions.get(key)).toBe(6);
      const poolDuringBurst = hostAny.warmWorkers.get(key);
      expect(poolDuringBurst).toBeDefined();
      expect(poolDuringBurst.targetDepth).toBe(6);
      const spawnsAtBurstPeak = spawned.length;
      const slotsAtBurstPeak = poolDuringBurst.slots.length;
      await sleep(150);
      expect(hostAny.activeWorkspaceExecutions.get(key)).toBe(6);
      expect(spawned.length).toBe(spawnsAtBurstPeak);
      expect(poolDuringBurst.slots.length).toBe(slotsAtBurstPeak);
      expect(poolDuringBurst.slots.length).toBeLessThan(6);

      const results = await Promise.all(running);
      expect(results.every((r) => r.ok && r.result?.ok === true)).toBe(true);
      expect(hostAny.activeWorkspaceExecutions.size).toBe(0);
      const decayDeadline = Date.now() + 5_000;
      while ((hostAny.warmWorkers.get(key)?.slots.length ?? 0) !== 2 && Date.now() < decayDeadline) await sleep(10);
      const poolAfterBurst = hostAny.warmWorkers.get(key);
      expect(poolAfterBurst).toBeDefined();
      expect(poolAfterBurst.targetDepth).toBe(2);
      expect(poolAfterBurst.slots.length).toBe(2);
      const keptChildren = new Set(poolAfterBurst.slots.map((slot: any) => slot.child));
      for (const child of spawned) {
        if (!keptChildren.has(child)) expect(await waitForProcessExit(child, 3_000)).toBe(true);
      }

      await host.revokeSession("burst-s1");
      expect(hostAny.warmWorkers.size).toBe(0);
      expect(hostAny.activeWorkspaceExecutions.size).toBe(0);
      await sleep(50);
      expect(hostAny.warmWorkers.size).toBe(0);

      const server2 = await host.buildMcpServer("burst-s2", s.cwd);
      expect(server2).toBeDefined();
      await host.dispose();
      expect(hostAny.warmWorkers.size).toBe(0);
      await sleep(50);
      expect(hostAny.warmWorkers.size).toBe(0);
  }));

  test("takeWarmWorker selects the oldest valid spawned slot and discards mismatched slots", async () => {
    const cwd = process.cwd();
    const host = new CodeModeHost(cwd, { enabled: true }, () => [], undefined, () => "build");
    const hostAny = host as any;
    try {
      const server = await host.buildMcpServer("oldest-s1", cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
      const key = normalizePathKey(cwd);
      const nodeBinary = hostAny.lastResolvedNodeBinary;
      expect(typeof nodeBinary).toBe("string");
      hostAny.scheduleWarmWorker(cwd, nodeBinary, 3);
      const pool = hostAny.warmWorkers.get(key);
      expect(pool).toBeDefined();
      expect(pool.slots.length).toBe(3);
      const allChildren = pool.slots.map((slot: any) => slot.child);
      pool.slots[0].spawnedAt = 300;
      pool.slots[1].spawnedAt = 100;
      pool.slots[1].nodeBinary = "mismatched-node";
      pool.slots[2].spawnedAt = 200;
      const expectedChild = pool.slots[2].child;
      const discardedChild = pool.slots[1].child;

      const origTakeWarmWorker = hostAny.takeWarmWorker.bind(host);
      let claimedChild: any;
      hostAny.takeWarmWorker = (workspaceRoot: string, binary: string) => {
        const taken = origTakeWarmWorker(workspaceRoot, binary);
        claimedChild = taken?.child;
        return taken;
      };

      const res = await runExecute(target, "return 7;");
      expect(res.ok).toBe(true);
      expect(res.result).toBe(7);
      expect(claimedChild).toBe(expectedChild);
      expect(pool.targetDepth).toBe(2);
      expect(pool.slots.length).toBe(2);
      expect(pool.slots.some((slot: any) => slot.child === expectedChild)).toBe(false);
      expect(pool.slots.some((slot: any) => slot.child === discardedChild)).toBe(false);
      expect(await waitForProcessExit(expectedChild)).toBe(true);
      expect(await waitForProcessExit(discardedChild)).toBe(true);

      await host.dispose();
      expect(hostAny.warmWorkers.size).toBe(0);
      for (const child of allChildren) {
        expect(await waitForProcessExit(child)).toBe(true);
      }
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("takeWarmWorker breaks same-millisecond spawnedAt ties by earliest spawnSeq even after re-insertion", async () => {
    const cwd = process.cwd();
    const host = new CodeModeHost(cwd, { enabled: true }, () => [], undefined, () => "build");
    const hostAny = host as any;
    try {
      const server = await host.buildMcpServer("tie-s1", cwd);
      expect(server).toBeDefined();
      const key = normalizePathKey(cwd);
      const nodeBinary = hostAny.lastResolvedNodeBinary;
      expect(typeof nodeBinary).toBe("string");
      hostAny.scheduleWarmWorker(cwd, nodeBinary, 2);
      const pool = hostAny.warmWorkers.get(key);
      expect(pool).toBeDefined();
      expect(pool.slots.length).toBe(2);
      const earlierSlot = pool.slots[0];
      const laterSlot = pool.slots[1];
      expect(earlierSlot.spawnSeq).toBeLessThan(laterSlot.spawnSeq);
      const tiedSpawnedAt = 1_000;
      earlierSlot.spawnedAt = tiedSpawnedAt;
      laterSlot.spawnedAt = tiedSpawnedAt;
      const earlierChild = earlierSlot.child;
      const laterChild = laterSlot.child;

      expect(hostAny.takeWarmWorker(cwd, nodeBinary)?.child).toBe(earlierChild);
      expect(pool.slots.length).toBe(1);
      expect(pool.slots[0].child).toBe(laterChild);

      expect(hostAny.returnWarmWorker(cwd, nodeBinary, earlierChild, tiedSpawnedAt, earlierSlot.spawnSeq)).toBe(true);
      expect(pool.slots.length).toBe(2);
      expect(pool.slots[0].child).toBe(laterChild);
      expect(pool.slots[1].child).toBe(earlierChild);
      expect(pool.slots[1].spawnSeq).toBe(earlierSlot.spawnSeq);

      expect(hostAny.takeWarmWorker(cwd, nodeBinary)?.child).toBe(earlierChild);
      expect(pool.slots.length).toBe(1);
      expect(pool.slots[0].child).toBe(laterChild);

      hostAny.returnWarmWorker(cwd, nodeBinary, earlierChild, tiedSpawnedAt, earlierSlot.spawnSeq);
      await host.dispose();
      expect(hostAny.warmWorkers.size).toBe(0);
      expect(await waitForProcessExit(earlierChild)).toBe(true);
      expect(await waitForProcessExit(laterChild)).toBe(true);
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("search() caches pre-tokenized catalog entries and invalidates on invalidateProxiedToolList and updateOptions", async () => {
    const cwd = process.cwd();
    let listCalls = 0;
    let tools: any[] = [
      {
        name: "alpha_lookup",
        description: "Alpha lookup tool",
        options: { namespace: "reg" },
        input: { type: "object", properties: { q: { type: "string" } } },
        execute: async () => ({ output: { ok: true } }),
      },
    ];
    const host = new CodeModeHost(
      cwd,
      { enabled: true, mcpAllow: ["reg"] },
      () => [["reg", { type: "remote", url: "https://mcp.example.com" }]],
      { tool: { list: async () => { listCalls += 1; return tools; } } } as any,
      () => "build",
    );
    try {
      const hostAny = host as any;
      const first = await hostAny.handleProxiedSearch({ query: "alpha", server: "reg" }, Date.now() + 10_000);
      expect(first.map((item: any) => item.tool)).toEqual(["alpha_lookup"]);
      expect(listCalls).toBe(1);
      expect(hostAny.searchCatalogCache.size).toBe(1);

      // Repeated search hits both the 30s tool list cache and the pre-tokenized search catalog cache.
      const second = await hostAny.handleProxiedSearch({ query: "alpha", server: "reg" }, Date.now() + 10_000);
      expect(second.map((item: any) => item.tool)).toEqual(["alpha_lookup"]);
      expect(listCalls).toBe(1);

      // Updating tools + invalidating clears the cached catalog and surfaces the new tool.
      tools = [
        ...tools,
        {
          name: "beta_lookup",
          description: "Beta lookup tool",
          options: { namespace: "reg" },
          input: { type: "object", properties: { q: { type: "string" } } },
          execute: async () => ({ output: { ok: true } }),
        },
      ];
      host.invalidateProxiedToolList("reg");
      expect(hostAny.searchCatalogCache.size).toBe(0);
      const third = await hostAny.handleProxiedSearch({ query: "beta", server: "reg" }, Date.now() + 10_000);
      expect(third.map((item: any) => item.tool)).toEqual(["beta_lookup"]);
      expect(listCalls).toBe(2);

      // updateOptions clears the search catalog cache.
      host.updateOptions({ enabled: true, mcpAllow: ["reg"] });
      expect(hostAny.searchCatalogCache.size).toBe(0);
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("memoized Code Mode tool definitions invalidate cleanly on websearch, ctx, options, and tool changes", async () => {
    const cwd = process.cwd();
    let registeredTools: any[] = [{
      name: "alpha_lookup",
      description: "Alpha lookup tool",
      options: { namespace: "reg" },
      input: { type: "object", properties: { q: { type: "string" } } },
      execute: async () => ({ output: { ok: true } }),
    }];
    const ctx: any = {
      model: { list: async () => ({ data: [] }), default: async () => ({ data: null }) },
      tool: { list: async () => registeredTools },
      websearch: {
        query: async () => ({ data: null }),
        providers: async () => ({ data: [{ id: "brave", name: "Brave" }] }),
      },
      permission: { assert: async () => {} },
    };
    const host = new CodeModeHost(cwd, { enabled: true, mcpAllow: ["reg"] }, () => [["reg", { type: "remote", url: "https://mcp.example.com" }]], ctx, () => "build");
    try {
      const hostAny = host as any;
      const def1 = hostAny.buildToolDefinition(["reg"]);
      expect(hostAny.buildToolDefinition(["reg"])).toBe(def1);
      expect(hostAny.buildWaitToolDefinition()).toBe(hostAny.buildWaitToolDefinition());
      expect(hostAny.buildCancelToolDefinition()).toBe(hostAny.buildCancelToolDefinition());
      const virtual1 = hostAny.getOpenCodeVirtualTools();
      expect(hostAny.getOpenCodeVirtualTools()).toBe(virtual1);
      expect(virtual1.map((t: any) => t.name)).toContain("models");
      expect(virtual1.map((t: any) => t.name)).not.toContain("websearch");
      const instruction1 = hostAny.getMemoizedInstructionBlock();
      const derivedCache1 = hostAny.derivedCatalogCache;
      expect(derivedCache1).toBeDefined();
      expect(hostAny.getMemoizedInstructionBlock()).toBe(instruction1);
      expect(hostAny.derivedCatalogCache).toBe(derivedCache1);
      expect(def1.description).toContain("Proxied OpenCode MCP namespaces: reg");
      expect(def1.description).toContain("non-read-only OpenCode MCP tools require permission");
      expect(def1.description).not.toContain("Proxied read-only MCP namespaces");

      await host.refreshWebsearchState(cwd);
      expect(hostAny.websearchProviders).toEqual([{ id: "brave", name: "Brave" }]);
      const virtualAfterWebsearch = hostAny.getOpenCodeVirtualTools();
      expect(virtualAfterWebsearch).not.toBe(virtual1);
      expect(virtualAfterWebsearch.map((t: any) => t.name)).toContain("websearch");
      const defAfterWebsearch = hostAny.buildToolDefinition(["reg"]);
      expect(defAfterWebsearch).not.toBe(def1);
      expect(defAfterWebsearch.description).toContain("tools.opencode.websearch");
      expect(hostAny.getMemoizedInstructionBlock()).not.toBe(instruction1);

      ctx.model = {};
      const virtualNoModels = hostAny.getOpenCodeVirtualTools();
      expect(virtualNoModels).not.toBe(virtualAfterWebsearch);
      expect(virtualNoModels.map((t: any) => t.name)).not.toContain("models");
      expect(hostAny.buildToolDefinition(["reg"])).not.toBe(defAfterWebsearch);

      const defBeforeUpdate = hostAny.buildToolDefinition(["reg"]);
      const virtualBeforeUpdate = hostAny.getOpenCodeVirtualTools();
      host.updateOptions({ enabled: true, mcpAllow: ["reg"] });
      expect(hostAny.searchCatalogCache.size).toBe(0);
      expect(hostAny.buildToolDefinition(["reg"])).not.toBe(defBeforeUpdate);
      expect(hostAny.getOpenCodeVirtualTools()).not.toBe(virtualBeforeUpdate);

      registeredTools = [...registeredTools, {
        name: "beta_lookup",
        description: "Beta lookup tool",
        options: { namespace: "reg" },
        input: { type: "object", properties: { q: { type: "string" } } },
        execute: async () => ({ output: { ok: true } }),
      }];
      host.invalidateProxiedToolList("reg");
      const deadline = Date.now() + 10_000;
      const found = await hostAny.handleProxiedSearch({ query: "beta", server: "reg" }, deadline);
      expect(found.map((item: any) => item.tool)).toEqual(["beta_lookup"]);
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("full proxied descriptions preserve 4096 chars via schema queries, search slices before cloning, and fetch advertises signal and arrayBuffer", async () => {
    const cwd = process.cwd();
    const makeTool = (name: string, description: string) => ({
      name,
      description,
      options: { namespace: "reg" },
      input: { type: "object", properties: { q: { type: "string" } } },
      execute: async () => ({ output: { ok: true } }),
    });
    const tools = [
      makeTool("huge_lookup", "H".repeat(5_000)),
      makeTool("long_lookup", "L".repeat(4_096)),
      ...Array.from({ length: 60 }, (_, i) => makeTool(`lookup_${String(i).padStart(2, "0")}`, `Lookup tool ${i}`)),
    ];
    const host = new CodeModeHost(cwd, { enabled: true, mcpAllow: ["reg"] }, () => [["reg", { type: "remote", url: "https://mcp.example.com" }]], { tool: { list: async () => tools } } as any, () => "build");
    try {
      const hostAny = host as any;
      const deadline = Date.now() + 10_000;
      const search = async (input: Record<string, unknown>) => hostAny.handleProxiedSearch(input, deadline) as Promise<Array<Record<string, any>>>;

      const fullFirstPage = await search({ server: "reg", includeSchema: true, limit: 5 });
      expect(fullFirstPage.map((item) => item.tool)).toEqual(["huge_lookup", "long_lookup", "lookup_00", "lookup_01", "lookup_02"]);
      expect(fullFirstPage[0].description).toHaveLength(4_096);
      expect(fullFirstPage[1].description).toBe("L".repeat(4_096));
      expect(fullFirstPage[1].inputSchema).toBeDefined();

      const toolQuery = await search({ server: "reg", tool: "long_lookup" });
      expect(toolQuery).toHaveLength(1);
      expect(toolQuery[0].description).toBe("L".repeat(4_096));
      expect(toolQuery[0].inputSchema).toBeDefined();

      const slice1 = await search({ server: "reg", limit: 3, offset: 2 });
      expect(slice1.map((item) => item.tool)).toEqual(["lookup_00", "lookup_01", "lookup_02"]);
      expect(slice1[0].inputSchema).toBeUndefined();
      expect(slice1[0].params).toBeDefined();
      const slice2 = await search({ server: "reg", limit: 3, offset: 2 });
      expect(slice2.map((item) => item.tool)).toEqual(["lookup_00", "lookup_01", "lookup_02"]);
      expect(slice2[0]).not.toBe(slice1[0]);
      expect(slice2[0]).toEqual(slice1[0]);
      slice1[0].tool = "mutated_lookup";
      const slice3 = await search({ server: "reg", limit: 3, offset: 2 });
      expect(slice3[0].tool).toBe("lookup_00");

      const builtinFetchItems = await search({ namespace: "builtin", tool: "fetch", includeSchema: true });
      const fetchItem = builtinFetchItems.find((item) => item.tool === "fetch");
      expect(fetchItem).toBeDefined();
      expect(fetchItem.description).toContain("arrayBuffer()");
      expect(fetchItem.description).toContain("signal");
      const signalSchema = fetchItem.inputSchema.properties.init.properties.signal;
      expect(signalSchema).toBeDefined();
      expect(JSON.stringify(signalSchema)).toContain("AbortSignal");
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("burst-adaptive standby pool scales depth from 1 to 2 on concurrent burst and terminates all standby workers on dispose", async () => {
    const cwd = process.cwd();
    const host = new CodeModeHost(cwd, { enabled: true }, () => [], undefined, () => "build");
    const hostAny = host as any;
    try {
      const server = await host.buildMcpServer("burst-s1", cwd);
      expect(server).toBeDefined();
      expect(hostAny.warmWorkers.size).toBe(1);
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };

      // First sequential execute warms the pool to depth 2 while active.
      const first = await runExecute(target, "return 1;");
      expect(first.ok).toBe(true);
      const pool = [...hostAny.warmWorkers.values()][0];
      expect(pool).toBeDefined();
      expect(pool.targetDepth).toBe(2);
      expect(pool.slots.length).toBe(2);

      // Two concurrent same-tick executions keep targetDepth at 2 and refill the pool.
      const cap = hostAny.server.capabilities.get("burst-s1");
      const ac = new AbortController();
      const [r1, r2] = await Promise.all([
        hostAny.runInWorker(cap, "return 'a';", ac.signal),
        hostAny.runInWorker(cap, "return 'b';", ac.signal),
      ]);
      expect(r1).toEqual({ result: "a" });
      expect(r2).toEqual({ result: "b" });
      const burstPool = [...hostAny.warmWorkers.values()][0];
      expect(burstPool).toBeDefined();
      expect(burstPool.targetDepth).toBe(2);
      expect(burstPool.slots.length).toBe(2);
      const standbyChildren = burstPool.slots.map((s: any) => s.child);
      expect(standbyChildren[0].pid).not.toBe(standbyChildren[1].pid);

      await host.dispose();
      expect(hostAny.warmWorkers.size).toBe(0);
      for (const child of standbyChildren) {
        expect(await waitForProcessExit(child)).toBe(true);
      }
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("deduplicates concurrent tool.list calls in getOpenCodeRegisteredTools", () => {
    let listCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    return withHost(async (host) => {
      const hostAny = host as any;
      const p1 = hostAny.getOpenCodeRegisteredTools();
      const p2 = hostAny.getOpenCodeRegisteredTools();
      release();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(listCalls).toBe(1);
      expect(r1).toBe(r2);
      const r3 = await hostAny.getOpenCodeRegisteredTools();
      expect(listCalls).toBe(1);
      expect(r3).toBe(r1);
    }, { ctx: { tool: { list: async () => {
      listCalls += 1;
      await gate;
      return [{ name: "ping", options: { namespace: "demo", codemode: true }, input: { type: "object", properties: {} }, execute: async () => ({ output: "ok" }) }];
    } } } });
  });

  test("buildMcpServer pre-spawns one worker; first execute runs typed code, warms depth 2, and returns the used worker to the pool", () => withHost(async (host) => {
      const hostAny = host as any;
      const spawnedChildren: any[] = [];
      const origSpawnWorker = hostAny.spawnWorkerProcess.bind(host);
      hostAny.spawnWorkerProcess = (nodeBinary: string, workspaceRoot: string) => {
        const child = origSpawnWorker(nodeBinary, workspaceRoot);
        spawnedChildren.push(child);
        return child;
      };

      const target = await host.buildMcpServer("warm-init-s1", process.cwd());
      expect(target).toBeDefined();
      expect(hostAny.warmWorkers.size).toBe(1);
      expect(spawnedChildren.length).toBe(1);

      const cap = hostAny.server.capabilities.get("warm-init-s1");
      const result = await hostAny.runInWorker(cap, "const value: number = 21; return value * 2;", new AbortController().signal);
      expect(result).toEqual({ result: 42 });

      const pool = [...hostAny.warmWorkers.values()][0];
      expect(pool).toBeDefined();
      expect(pool.targetDepth).toBe(2);
      expect(pool.slots.length).toBe(2);
      expect(spawnedChildren.length).toBe(2);
      const coldChild = spawnedChildren[0];
      expect(pool.slots.some((s: any) => s.child === coldChild)).toBe(true);
      expect(coldChild.exitCode).toBeNull();
      expect(coldChild.signalCode).toBeNull();
  }));

  test("sequential clean executions reuse the same warm worker process with no JS state leakage and no extra spawn", () => withHost(async (host) => {
    const hostAny = host as any;
      const spawnedPids: number[] = [];
      const origSpawnWorker = hostAny.spawnWorkerProcess.bind(host);
      hostAny.spawnWorkerProcess = (nodeBinary: string, workspaceRoot: string) => {
        const child = origSpawnWorker(nodeBinary, workspaceRoot);
        if (typeof child.pid === "number") spawnedPids.push(child.pid);
        return child;
      };
      const server = await host.buildMcpServer("reuse-s1", process.cwd());
      expect(server).toBeDefined();
      expect(spawnedPids).toHaveLength(1);
      const initialPid = spawnedPids[0]!;
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };

      const first = await runExecute(target, "let leakLocal = 'run1'; let globalSeen; try { globalThis.__codemodeLeak = 123; globalSeen = globalThis.__codemodeLeak; } catch (e) { globalSeen = 'unavailable:' + (e && e.message || e); } return { leakLocal, globalSeen };");
      expect(first.ok).toBe(true);
      expect(first.result.leakLocal).toBe("run1");
      const poolAfterFirst = [...hostAny.warmWorkers.values()][0];
      expect(poolAfterFirst.slots).toHaveLength(2);
      expect(poolAfterFirst.slots.some((s: any) => s.child.pid === initialPid)).toBe(true);
      expect(spawnedPids).toHaveLength(2);
      expect(spawnedPids[0]).toBe(initialPid);

      const second = await runExecute(target, "let globalSeen; try { globalSeen = typeof globalThis.__codemodeLeak; } catch (e) { globalSeen = 'unavailable:' + (e && e.message || e); } return { local: typeof leakLocal, globalSeen };");
      expect(second.ok).toBe(true);
      expect(second.result.local).toBe("undefined");
      expect(second.result.globalSeen).not.toBe(123);
      expect(second.result.globalSeen === "undefined" || String(second.result.globalSeen).startsWith("unavailable:")).toBe(true);
      const poolAfterSecond = [...hostAny.warmWorkers.values()][0];
      expect(poolAfterSecond.slots).toHaveLength(2);
      expect(poolAfterSecond.slots.some((s: any) => s.child.pid === initialPid)).toBe(true);
      expect(spawnedPids).toHaveLength(2);
      expect(spawnedPids[0]).toBe(initialPid);
  }));

  test("errored execution worker is not returned to the warm pool and the next run uses a different process", () => withHost(async (host) => {
    const hostAny = host as any;
      const spawnedPids: number[] = [];
      const origSpawnWorker = hostAny.spawnWorkerProcess.bind(host);
      hostAny.spawnWorkerProcess = (nodeBinary: string, workspaceRoot: string) => {
        const child = origSpawnWorker(nodeBinary, workspaceRoot);
        if (typeof child.pid === "number") spawnedPids.push(child.pid);
        return child;
      };
      const server = await host.buildMcpServer("noreuse-s1", process.cwd());
      expect(server).toBeDefined();
      expect(spawnedPids).toHaveLength(1);
      const initialPid = spawnedPids[0]!;
      hostAny.scheduleWarmWorker = () => {};
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };

      const failed = await runExecute(target, "throw new Error('boom');");
      expect(failed.ok).toBe(false);
      expect(String(failed.error ?? "")).toContain("boom");
      const poolAfterError = [...hostAny.warmWorkers.values()][0];
      expect(poolAfterError?.slots ?? []).toHaveLength(0);
      expect(spawnedPids).toEqual([initialPid]);

      const succeeded = await runExecute(target, "return 5;");
      expect(succeeded.ok).toBe(true);
      expect(succeeded.result).toBe(5);
      expect(spawnedPids).toHaveLength(2);
      expect(spawnedPids[1]).not.toBe(initialPid);
      const poolAfterSuccess = [...hostAny.warmWorkers.values()][0];
      expect(poolAfterSuccess.slots).toHaveLength(1);
      expect(poolAfterSuccess.slots[0].child.pid).toBe(spawnedPids[1]);
  }));

  test("cancelled execution worker is hard-killed and not returned to the warm pool", () => withScenarioHost(async (s) => {
    const hostAny = s.host as any;
      const spawned = spyWorkerSpawns(hostAny, "child");
      await buildMcpTarget(s.host, "cancel-s1", s.cwd);
      expect(spawned).toHaveLength(1);
      hostAny.scheduleWarmWorker = () => {};
      const cap = hostAny.server.capabilities.get("cancel-s1");
      const ac = new AbortController();
      const running = hostAny.runInWorker(cap, "return await tools.fake.get_weather({ delayMs: 600 });", ac.signal);
      await sleep(150);
      ac.abort();
      const err = await running.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(String((err as Error).message)).toContain("cancelled");
      const pool = [...hostAny.warmWorkers.values()][0];
      expect(pool?.slots ?? []).toHaveLength(0);
      expect(hostAny.activeWorkers.size).toBe(0);
      const child = spawned[0];
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2_000);
          child.once("exit", () => { clearTimeout(timer); resolve(); });
        });
      }
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  }));

  test("backgrounded execution worker is not returned to the warm pool on completion", () => withScenarioHost(async (s) => {
    const hostAny = s.host as any;
      const spawnedPids = spyWorkerSpawns(hostAny, "pid");
      const target = await buildMcpTarget(s.host, "bgreuse-s1", s.cwd);
      expect(spawnedPids).toHaveLength(1);
      const initialPid = spawnedPids[0]!;
      hostAny.scheduleWarmWorker = () => {};
      const res = await runExecute(target, "await tools.fake.get_weather({ delayMs: 300 }); return { ok: true };", { background: true });
      expect(res.ok).toBe(true);
      expect(res.result.status).toBe("running");
      await waitForSynthetic(s.state);
      await sleep(50);
      const pool = [...hostAny.warmWorkers.values()][0];
      expect(pool?.slots ?? []).toHaveLength(0);
      expect((pool?.slots ?? []).some((slot: any) => slot.child.pid === initialPid)).toBe(false);
      expect(spawnedPids).toEqual([initialPid]);
  }));

  test("failing inner tool populates failedCall and timer errors carry sandbox suggestions in buildExecutionErrorPayload", () => withHost(async (host) => {
    const hostAny = host as any;
      const server = await host.buildMcpServer("failedcall-s1", process.cwd());
      expect(server).toBeDefined();
      const cap = hostAny.server.capabilities.get("failedcall-s1");

      const err = await hostAny.runInWorker(cap, 'return await tools.read({ path: "definitely-missing-code-mode-test.txt" });', new AbortController().signal).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      const payload = hostAny.buildExecutionErrorPayload(err);
      expect(payload.failedCall).toMatchObject({ tool: "read", input: { path: "definitely-missing-code-mode-test.txt" } });
      expect(typeof payload.failedCall.error).toBe("string");
      expect(payload.failedCall.error.length).toBeGreaterThan(0);
      expect(typeof payload.failedCall.durationMs).toBe("number");
      expect(payload.completedCalls[0]).toMatchObject({ tool: "read", status: "error" });

      const timerErr = await hostAny.runInWorker(cap, "setTimeout(() => {}, 1); return 1;", new AbortController().signal).catch((e: unknown) => e);
      expect(timerErr).toBeInstanceOf(Error);
      const timerPayload = hostAny.buildExecutionErrorPayload(timerErr);
      expect(timerPayload.suggestions).toContain("No timers (setTimeout/setInterval/setImmediate/clearTimeout/clearInterval) exist in Code Mode; use tool timeoutMs options or return immediately.");
      expect(timerPayload.failedCall).toBeUndefined();
  }));

  test("dynamic registered namespaces are discovered, searchable, callable, deniable, and strictly filtered by non-empty mcpAllow", () => {
    const cwd = process.cwd();
    const calls: string[] = [];
    const registeredTools: any[] = [
      {
        name: "search_docs",
        description: "Search PDF documents",
        options: { namespace: "darkline", codemode: true, annotations: { readOnlyHint: true } },
        input: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
        execute: async (args: any) => {
          calls.push("darkline:" + String(args.q));
          return { output: { hits: [args.q] } };
        },
      },
      {
        name: "tabs",
        description: "List browser tabs",
        options: { namespace: "browser", annotations: { readOnlyHint: true } },
        input: { type: "object", properties: {} },
        execute: async () => ({ output: { tabs: [] } }),
      },
      {
        name: "status",
        description: "Read rune status",
        options: { namespace: "rune", annotations: { readOnlyHint: true } },
        input: { type: "object", properties: {} },
        execute: async () => ({ output: { ok: true } }),
      },
    ];

    return withHost(async (host) => {
      await host.buildMcpServer("dyn-s1", cwd);
      const hostAny = host as any;
      const cap = hostAny.server.capabilities.get("dyn-s1");

      const names = await host.refreshProxiedMcpNames();
      expect(names).toEqual(["browser", "darkline", "rune"]);

      const searchResult = await hostAny.runInWorker(
        cap,
        'const found = await search({ namespace: "darkline" }); const res = await tools.darkline.search_docs({ q: "budget" }); return { found, res };',
        new AbortController().signal,
      );
      expect(searchResult.result.found).toEqual([
        {
          server: "darkline",
          tool: "search_docs",
          description: "Search PDF documents",
          params: { q: "string (required)" },
          signature: "{ q: string }",
        },
      ]);
      expect(searchResult.result.res).toEqual({ hits: ["budget"] });
      expect(calls).toEqual(["darkline:budget"]);

      host.updateOptions({ enabled: true, mcpDeny: ["darkline"] });
      expect(host.getProxiedMcpNames()).toEqual(["browser", "rune"]);
      await expect(
        hostAny.handleProxiedSearch({ namespace: "darkline" }, Date.now() + 5_000),
      ).rejects.toThrow('MCP server "darkline" is not allowed by Code Mode policy');

      host.updateOptions({ enabled: true, mcpAllow: ["other"] });
      expect(host.getProxiedMcpNames()).toEqual([]);
      await expect(
        hostAny.handleProxiedSearch({ namespace: "darkline" }, Date.now() + 5_000),
      ).rejects.toThrow('MCP server "darkline" is not allowed by Code Mode policy');
      await expect(
        hostAny.handleProxiedSearch({ namespace: "nonexistent_srv" }, Date.now() + 5_000),
      ).rejects.toThrow('Unknown MCP server "nonexistent_srv" (call search() to list available servers)');
    }, { cwd, ctx: { tool: { list: async () => registeredTools } } });
  });

  test("resolveCodeModeMcpTargets never re-enables disabled or codemode:false static entries via registeredNamespaces", () => {
    const entries: Array<readonly [string, any]> = [
      ["off-cm", { type: "remote", url: "https://mcp.example.com/off", codemode: false }],
      ["off-disabled", { type: "local", command: ["node", "off.js"], disabled: true }],
      ["dotted.off", { type: "remote", url: "https://mcp.example.com/dotted", disabled: true }],
    ];
    const resolved = resolveCodeModeMcpTargets(
      entries,
      { enabled: true },
      ["off-cm", "off-disabled", "dotted_off", "darkline", "darkline", "code", "search", "bad/name"],
    );
    expect(resolved).toEqual([{ type: "registered", name: "darkline" }]);
  });

  test("hot-connected namespace after invalidateProxiedToolList is available on the next execute call", () => {
    const cwd = process.cwd();
    let toolsList: any[] = [
      {
        name: "ping",
        description: "Initial tool",
        options: { namespace: "alpha", annotations: { readOnlyHint: true } },
        input: { type: "object", properties: {} },
        execute: async () => ({ output: { ok: "alpha" } }),
      },
    ];
    return withHost(async (host) => {
      await host.buildMcpServer("hot-s1", cwd);
      const hostAny = host as any;
      const cap = hostAny.server.capabilities.get("hot-s1");

      const first = await hostAny.runInWorker(cap, 'return await tools.alpha.ping();', new AbortController().signal);
      expect(first.result).toEqual({ ok: "alpha" });
      expect(host.getProxiedMcpNames()).toEqual(["alpha"]);

      toolsList = [
        ...toolsList,
        {
          name: "inspect",
          description: "Inspect PDF",
          options: { namespace: "darkline", annotations: { readOnlyHint: true } },
          input: { type: "object", properties: {} },
          execute: async () => ({ output: { ok: "darkline" } }),
        },
      ];
      host.invalidateProxiedToolList();

      const second = await hostAny.runInWorker(
        cap,
        'const found = await search({ namespace: "darkline" }); const res = await tools.darkline.inspect(); return { foundCount: found.length, res };',
        new AbortController().signal,
      );
      expect(second.result).toEqual({ foundCount: 1, res: { ok: "darkline" } });
      expect(host.getProxiedMcpNames()).toEqual(["alpha", "darkline"]);
    }, { cwd, ctx: { tool: { list: async () => toolsList } } });
  });

  test("excludes reserved dotted namespaces (opencode.session, code.*, builtin.*) and collapses dotted sub-namespaces under their root", () => {
    const cwd = process.cwd();
    const permissionCalls: any[] = [];
    const openedUrls: string[] = [];
    let readOnlySession = false;
    const registeredTools: any[] = [
      {
        name: "create",
        description: "Internal session tool",
        options: { namespace: "opencode.session", annotations: { readOnlyHint: true } },
        input: { type: "object", properties: {} },
        execute: async () => ({ output: { ok: true } }),
      },
      {
        name: "ping",
        description: "Reserved code sub-namespace",
        options: { namespace: "code.internal", annotations: { readOnlyHint: true } },
        input: { type: "object", properties: {} },
        execute: async () => ({ output: { ok: true } }),
      },
      {
        name: "ping",
        description: "Reserved builtin sub-namespace",
        options: { namespace: "builtin.internal", annotations: { readOnlyHint: true } },
        input: { type: "object", properties: {} },
        execute: async () => ({ output: { ok: true } }),
      },
      {
        name: "open",
        description: "Open a browser tab",
        options: { namespace: "browser.tabs" },
        input: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
        execute: async (args: any) => {
          openedUrls.push(String(args.url));
          return { output: { opened: args.url } };
        },
      },
      {
        name: "list",
        description: "List downloaded files",
        options: { namespace: "browser.files", annotations: { readOnlyHint: true } },
        input: { type: "object", properties: {} },
        execute: async () => ({ output: { files: ["report.pdf"] } }),
      },
    ];

    return withHost(async (host) => {
      await host.buildMcpServer("dotted-s1", cwd);
      const hostAny = host as any;
      const cap = hostAny.server.capabilities.get("dotted-s1");

      const names = await host.refreshProxiedMcpNames();
      expect(names).toEqual(["browser"]);
      expect(host.getProxiedMcpNames()).toEqual(["browser"]);

      // Reserved dotted namespaces are blocked from search and direct tool invocation.
      for (const blocked of ["opencode.session", "code.internal", "builtin.internal"]) {
        await expect(hostAny.handleProxiedSearch({ namespace: blocked }, Date.now() + 5_000)).rejects.toThrow(`MCP server "${blocked}" is not allowed by Code Mode policy`);
      }
      const allSearch = await hostAny.handleProxiedSearch({}, Date.now() + 5_000);
      expect(allSearch.some((item: any) => String(item.server).startsWith("opencode.") || String(item.server).startsWith("code.") || String(item.server).startsWith("builtin."))).toBe(false);
      await expect(hostAny.runInWorker(cap, 'return await tools["opencode.session"].create({});', new AbortController().signal)).rejects.toThrow();
      await expect(hostAny.runInWorker(cap, "return await tools.opencode.session.create({});", new AbortController().signal)).rejects.toThrow();

      // Dotted sub-namespaces are searchable under both root and dotted namespace filters, and callable via nested property access.
      const res = await hostAny.runInWorker(
        cap,
        `
          const rootFound = await search({ namespace: "browser" });
          const tabsFound = await search({ namespace: "browser.tabs" });
          const opened = await tools.browser.tabs.open({ url: "https://example.com" });
          const files = await tools.browser.files.list({});
          return { rootFound, tabsFound, opened, files };
        `,
        new AbortController().signal,
      );
      expect(res.result.rootFound.map((item: any) => ({ server: item.server, tool: item.tool }))).toEqual([
        { server: "browser", tool: "files.list" },
        { server: "browser", tool: "tabs.open" },
      ]);
      expect(res.result.tabsFound.map((item: any) => ({ server: item.server, tool: item.tool }))).toEqual([
        { server: "browser", tool: "tabs.open" },
      ]);
      expect(res.result.opened).toEqual({ opened: "https://example.com" });
      expect(res.result.files).toEqual({ files: ["report.pdf"] });
      expect(openedUrls).toEqual(["https://example.com"]);
      expect(permissionCalls).toEqual([
        {
          sessionID: "dotted-s1",
          agent: "build",
          action: "browser.tabs_open",
          resources: ["browser.tabs_open"],
          metadata: { server: "browser", tool: "open", codemode: true },
        },
      ]);

      // Read-only subagent sessions hide and block non-read-only dotted sub-namespace tools.
      readOnlySession = true;
      const roSearch = await hostAny.handleProxiedSearch({ namespace: "browser" }, Date.now() + 5_000, undefined, undefined, true);
      expect(roSearch.map((item: any) => item.tool)).toEqual(["files.list"]);
      await expect(
        hostAny.runInWorker(cap, 'return await tools.browser.tabs.open({ url: "https://blocked.example.com" });', new AbortController().signal),
      ).rejects.toThrow('Tool "open" on "browser" is blocked in read-only subagent sessions');
      expect(openedUrls).toEqual(["https://example.com"]);
    }, { cwd, ctx: {
      tool: { list: async () => registeredTools },
      permission: { assert: async (input: any) => { permissionCalls.push(input); } },
    }, isReadOnlySession: () => readOnlySession });
  });

  test("toolSubPrefix filters stdio and cached catalog search results", async () => {
    const cwd = process.cwd();
    const entries: Array<readonly [string, any]> = [["browser", { type: "local", enabled: true, command: [process.execPath, "-e", "0"] }]];
    await withHost(async (host) => {
      // SAFETY: test stubs private stdio client connection and inspects cached search results.
      const hostAny = host as any;
      const deadline = Date.now() + 5_000;
      const tools = [
        { name: "tabs.open", description: "Open a tab", inputSchema: { type: "object", properties: {} } },
        { name: "files.list", description: "List files", inputSchema: { type: "object", properties: {} } },
      ];
      hostAny.getOrConnectProxiedClient = async () => ({ tools, ensureToolsFresh: async () => {} });
      const live = await hostAny.handleProxiedSearch({ server: "browser.tabs" }, deadline) as Array<Record<string, any>>;
      expect(live.map((item) => ({ server: item.server, tool: item.tool }))).toEqual([{ server: "browser", tool: "tabs.open" }]);
      hostAny.getOrConnectProxiedClient = async () => { throw new Error("offline"); };
      const cached = await hostAny.handleProxiedSearch({ server: "browser.files" }, deadline) as Array<Record<string, any>>;
      expect(cached.map((item) => ({ server: item.server, tool: item.tool }))).toEqual([{ server: "browser", tool: "files.list" }]);
      expect(cached[0]!.stale).toBe(true);
    }, { cwd, options: { enabled: true, mcpAllow: ["browser"] }, servers: () => entries, ctx: { tool: { list: async () => [] } } });
  });
});

describe("Code Mode host perf caches", () => {
  test("proxied targets and env secrets are cached until the server list or options change", () => {
    let servers: Array<readonly [string, any]> = [["srv", { type: "local", command: ["node"], environment: { API_TOKEN: "target-secret-12345" } }]];
    return withHost(async (host) => {
      const hostAny = host as any;
      const firstTargets = hostAny.resolveMcpTargets();
      const firstSecrets = hostAny.collectProxiedEnvSecrets();
      expect(firstTargets.map((t: any) => t.name)).toEqual(["srv"]);
      expect(firstSecrets).toEqual(["target-secret-12345"]);
      expect(hostAny.resolveMcpTargets()).toBe(firstTargets);
      expect(hostAny.collectProxiedEnvSecrets()).toBe(firstSecrets);
      servers.push(["srv2", { type: "local", command: ["node"], environment: { OTHER_TOKEN: "second-secret-67890" } }]);
      expect(hostAny.resolveMcpTargets()).not.toBe(firstTargets);
      hostAny.updateOptions({ enabled: true, mcpAllow: ["srv", "srv2"] });
      expect(hostAny.resolveMcpTargets().map((t: any) => t.name)).toEqual(["srv", "srv2"]);
      expect(hostAny.collectProxiedEnvSecrets()).toEqual(["target-secret-12345", "second-secret-67890"]);
      servers = [["srv", { type: "local", command: ["node"], environment: { API_TOKEN: "rotated-secret-abcde" } }]];
      expect(hostAny.collectProxiedEnvSecrets()).toEqual(["rotated-secret-abcde"]);
    }, { options: { enabled: true, mcpAllow: ["srv"] }, servers: () => servers });
  });

  test("registered tool list refresh keeps version and caches when content is unchanged", () => {
    let description = "Lookup things";
    let namespace = "regsvc";
    const execute = async () => ({ output: { ok: true } });
    const makeTools = () => [{ name: "lookup", description, options: { namespace }, input: { type: "object", properties: {} }, execute }];
    return withHost(async (host) => {
      const hostAny = host as any;
      const first = await hostAny.getOpenCodeRegisteredTools();
      const version = hostAny.openCodeToolListVersion;
      expect(version).toBe(1);
      const namespaces = hostAny.lastRegisteredNamespaces;
      hostAny.registeredMcpToolsCache.set("regsvc", { version, match: { hasRegisteredTools: true, tools: [], handlers: new Map(), readOnlyNames: new Set() } });
      hostAny.searchCatalogCache.set("sig", []);
      hostAny.openCodeToolListCache.expiresAt = Date.now() - 1;
      const second = await hostAny.getOpenCodeRegisteredTools();
      expect(second).toBe(first);
      await hostAny.openCodeToolListInFlight?.promise;
      expect(hostAny.openCodeToolListVersion).toBe(version);
      expect(hostAny.lastRegisteredNamespaces).toBe(namespaces);
      expect(hostAny.registeredMcpToolsCache.has("regsvc")).toBe(true);
      expect(hostAny.searchCatalogCache.has("sig")).toBe(true);
      expect(await hostAny.getOpenCodeRegisteredTools()).toBe(first);
      description = "Lookup other things";
      namespace = "regsvc2";
      hostAny.openCodeToolListCache.expiresAt = Date.now() - 1;
      const staleThird = await hostAny.getOpenCodeRegisteredTools();
      expect(staleThird).toBe(first);
      await hostAny.openCodeToolListInFlight?.promise;
      const third = await hostAny.getOpenCodeRegisteredTools();
      expect(third).not.toBe(first);
      expect(hostAny.openCodeToolListVersion).toBe(version + 1);
      expect(hostAny.lastRegisteredNamespaces).toEqual(["regsvc2"]);
      expect(hostAny.registeredMcpToolsCache.size).toBe(0);
      expect(hostAny.searchCatalogCache.size).toBe(0);
    }, { options: { enabled: true, mcpAllow: ["regsvc"] }, ctx: { tool: { list: async () => makeTools() } } });
  });

  test("getOpenCodeRegisteredTools serves stale tools on TTL expiry while refreshing in background, and invalidateProxiedToolList still awaits fresh tools", () => {
    const makeTool = (name: string, namespace: string) => ({ name, description: `${name} description`, options: { namespace }, input: { type: "object", properties: {} }, execute: async () => ({ output: { ok: true } }) });
    const toolsA = [makeTool("alpha", "svca")];
    const toolsB = [makeTool("beta", "svcb")];
    const toolsC = [makeTool("gamma", "svcc")];
    let currentTools: any[] = toolsA;
    let listCalls = 0;
    let releaseGate: (() => void) | undefined;
    let gate: Promise<void> | undefined;
    return withHost(async (host) => {
      const hostAny = host as any;
      const first = await hostAny.getOpenCodeRegisteredTools();
      expect(first).toBe(toolsA);
      expect(listCalls).toBe(1);

      currentTools = toolsB;
      gate = new Promise<void>((resolve) => { releaseGate = resolve; });
      hostAny.openCodeToolListCache.expiresAt = Date.now() - 1;
      const stale = await hostAny.getOpenCodeRegisteredTools();
      expect(stale).toBe(first);
      expect(listCalls).toBe(2);
      expect(hostAny.openCodeToolListInFlight).toBeDefined();
      releaseGate?.();
      await hostAny.openCodeToolListInFlight?.promise;
      gate = undefined;
      const refreshed = await hostAny.getOpenCodeRegisteredTools();
      expect(refreshed).toBe(toolsB);
      expect(refreshed).not.toBe(first);
      expect(refreshed.map((tool: any) => tool.name)).toEqual(["beta"]);

      currentTools = toolsC;
      gate = new Promise<void>((resolve) => { releaseGate = resolve; });
      hostAny.invalidateProxiedToolList();
      let settled = false;
      const freshPromise = hostAny.getOpenCodeRegisteredTools().then((tools: any) => { settled = true; return tools; });
      await sleep(20);
      expect(settled).toBe(false);
      releaseGate?.();
      const fresh = await freshPromise;
      expect(settled).toBe(true);
      expect(fresh).toBe(toolsC);
      expect(fresh.map((tool: any) => tool.name)).toEqual(["gamma"]);
    }, { cleanup: () => { gate = undefined; releaseGate?.(); }, ctx: { tool: { list: async () => {
      listCalls += 1;
      if (gate) await gate;
      return currentTools;
    } } } });
  });

  test("models, references, skills, and agents lists are cached with in-flight dedupe and cleared on invalidation", () => {
    const cwd = process.cwd();
    let modelCalls = 0, providerCalls = 0, referenceCalls = 0, skillCalls = 0, agentCalls = 0, modelDelay = 0;
    const ctx = {
      model: {
        list: async (input: any) => {
          modelCalls += 1;
          if (modelDelay > 0) await sleep(modelDelay);
          return { data: [{ id: "m1", providerID: "p1", name: "Model One", type: input.types[0], status: "active" }] };
        },
      },
      provider: { list: async () => { providerCalls += 1; return { data: [{ id: "p1", name: "Provider One" }] }; } },
      reference: { list: async () => { referenceCalls += 1; return { data: [{ name: "docs", path: "docs", description: "Docs" }, { name: "hidden-docs", path: "hidden", description: "Hidden Docs", hidden: true }] }; } },
      skill: { list: async () => { skillCalls += 1; return { data: [{ id: "s1", name: "Skill One", description: "Skill" }] }; } },
      agent: { list: async () => { agentCalls += 1; return { data: [{ id: "build", name: "Build", mode: "primary" }, { id: "hidden-build", name: "Hidden Build", mode: "subagent", hidden: true }] }; } },
    };
    return withHost(async (host) => {
      const hostAny = host as any;
      const firstModels = await hostAny.executeOpenCodeModels(cwd, {});
      const secondModels = await hostAny.executeOpenCodeModels(cwd, { query: "model" });
      expect(firstModels.total).toBe(1);
      expect(secondModels.total).toBe(1);
      expect(modelCalls).toBe(1);
      expect(providerCalls).toBe(1);
      await hostAny.executeOpenCodeModels(cwd, { type: "image" });
      expect(modelCalls).toBe(2);
      modelDelay = 40;
      const [a, b] = await Promise.all([hostAny.executeOpenCodeModels(cwd, { type: "speech" }), hostAny.executeOpenCodeModels(cwd, { type: "speech" })]);
      expect(a.total).toBe(1);
      expect(b.total).toBe(1);
      expect(modelCalls).toBe(3);
      modelDelay = 0;
      await hostAny.executeOpenCodeSkills(cwd, {});
      await hostAny.executeOpenCodeSkills(cwd, {});
      expect(skillCalls).toBe(1);
      const defaultRefs = await hostAny.executeOpenCodeReferences(cwd, {});
      const explicitRefs = await hostAny.executeOpenCodeReferences(cwd, { includeHidden: false });
      expect(defaultRefs).toEqual({ references: [{ name: "docs", path: "docs", description: "Docs" }] });
      expect(explicitRefs).toEqual(defaultRefs);
      const allRefs = await hostAny.executeOpenCodeReferences(cwd, { includeHidden: true });
      expect(allRefs).toEqual({ references: [
        { name: "docs", path: "docs", description: "Docs" },
        { name: "hidden-docs", path: "hidden", description: "Hidden Docs" },
      ] });
      expect(referenceCalls).toBe(1);
      const defaultAgents = await hostAny.executeOpenCodeAgents(cwd, {});
      const explicitAgents = await hostAny.executeOpenCodeAgents(cwd, { includeHidden: false });
      expect(defaultAgents).toEqual({ agents: [{ id: "build", name: "Build", mode: "primary" }] });
      expect(explicitAgents).toEqual(defaultAgents);
      const allAgents = await hostAny.executeOpenCodeAgents(cwd, { includeHidden: true });
      expect(allAgents).toEqual({ agents: [
        { id: "build", name: "Build", mode: "primary" },
        { id: "hidden-build", name: "Hidden Build", mode: "subagent" },
      ] });
      expect(agentCalls).toBe(1);
      hostAny.invalidateProxiedToolList();
      await hostAny.executeOpenCodeSkills(cwd, {});
      expect(skillCalls).toBe(1);
      await hostAny.executeOpenCodeModels(cwd, {});
      expect(modelCalls).toBe(3);
      hostAny.updateOptions({ enabled: true });
      await hostAny.executeOpenCodeSkills(cwd, {});
      expect(skillCalls).toBe(2);
      await hostAny.executeOpenCodeModels(cwd, {});
      expect(modelCalls).toBe(4);
      await hostAny.executeOpenCodeAgents(cwd, {});
      expect(agentCalls).toBe(2);
    }, { cwd, ctx });
  });

  test("search catalog cache refreshes LRU order on hit so eviction drops the least recently used entry", () => {
    const cwd = process.cwd();
    const handler = { name: "lookup", description: "Lookup things", options: { namespace: "reg" }, input: { type: "object", properties: {} }, execute: async () => ({ output: { ok: true } }) };
    return withHost(async (host) => {
      const hostAny = host as any;
      const deadline = Date.now() + 10_000;
      const first = await hostAny.handleProxiedSearch({ server: "reg" }, deadline);
      expect(first.map((item: any) => item.tool)).toContain("lookup");
      expect(hostAny.searchCatalogCache.size).toBe(1);
      const realKey = [...hostAny.searchCatalogCache.keys()][0] as string;
      for (let i = 0; i < 31; i += 1) hostAny.searchCatalogCache.set(`fake-${i}`, []);
      expect(hostAny.searchCatalogCache.size).toBe(32);
      await hostAny.handleProxiedSearch({ server: "reg" }, deadline);
      expect([...hostAny.searchCatalogCache.keys()].at(-1)).toBe(realKey);
      await hostAny.handleProxiedSearch({ server: "reg" }, deadline, undefined, undefined, true);
      expect(hostAny.searchCatalogCache.size).toBeLessThanOrEqual(32);
      expect(hostAny.searchCatalogCache.has(realKey)).toBe(true);
      expect(hostAny.searchCatalogCache.has("fake-0")).toBe(false);
    }, { cwd, options: { enabled: true, mcpAllow: ["reg"] }, servers: () => [["reg", { type: "remote", url: "https://mcp.example.com" }]], ctx: { tool: { list: async () => [handler] } } });
  });

  test("search word splitting handles camelCase, acronyms, digits, punctuation, and Unicode with stable cached results", () => {
    const cwd = process.cwd();
    const makeHandler = (name: string, description: string, properties: Record<string, unknown> = {}) => makeOpenCodeTool(name, { description, input: { type: "object", properties } });
    const handlers = [
      makeHandler("HTMLParser", "Parse html documents", { inputHTML: { type: "string" } }),
      makeHandler("getEVCharging2Stations", "EV charging station lookup", { stationsLimit: { type: "integer" } }),
      makeHandler("cafeMenuV2", "Caf\u00e9 \u65e5\u672c\u8a9e menu, punctuation foo/bar v1.2", { queryText: { type: "string" } }),
    ];
    return withHost(async (host) => {
      const hostAny = host as any;
      const deadline = Date.now() + 10_000;
      const search = (query: string) => hostAny.handleProxiedSearch({ query, server: "reg" }, deadline) as Promise<Array<Record<string, any>>>;
      const tools = async (query: string) => (await search(query)).map((item) => item.tool);
      expect((await tools("HTMLParser"))[0]).toBe("HTMLParser");
      expect((await tools("html parser"))[0]).toBe("HTMLParser");
      expect((await tools("parsers"))[0]).toBe("HTMLParser");
      expect((await tools("getEVCharging2Stations"))[0]).toBe("getEVCharging2Stations");
      expect((await tools("ev charging stations"))[0]).toBe("getEVCharging2Stations");
      expect((await tools("charging2"))[0]).toBe("getEVCharging2Stations");
      expect((await tools("get-ev.charging2:stations"))[0]).toBe("getEVCharging2Stations");
      expect(await tools("foo/bar")).toContain("cafeMenuV2");
      expect(await tools("v1.2")).toContain("cafeMenuV2");
      expect(await tools("caf\u00e9")).toContain("cafeMenuV2");
      expect(await tools("cafe\u0301")).toContain("cafeMenuV2");
      expect(await tools("\u65e5\u672c\u8a9e")).toContain("cafeMenuV2");
      const firstRepeat = await tools("html parser");
      const secondRepeat = await tools("html parser");
      expect(secondRepeat).toEqual(firstRepeat);
    }, { cwd, options: { enabled: true, mcpAllow: ["reg"] }, servers: () => [["reg", { type: "remote", url: "https://mcp.example.com" }]], ctx: { tool: { list: async () => handlers } } });
  });

  test("repeated search calls with shared schema objects return isolated copies without summary cache mutation leaks", () => {
    const cwd = process.cwd();
    const sharedSchema = {
      type: "object",
      required: ["q"],
      properties: {
        q: { type: "string", description: "Query text" },
        mode: { type: "string", enum: ["fast", "slow"] },
      },
    };
    const handlers = [
      { name: "alpha_lookup", description: "Alpha lookup", options: { namespace: "reg" }, input: sharedSchema, execute: async () => ({ output: { ok: true } }) },
      { name: "beta_lookup", description: "Beta lookup", options: { namespace: "reg" }, input: sharedSchema, execute: async () => ({ output: { ok: true } }) },
    ];
    return withHost(async (host) => {
      const hostAny = host as any;
      const deadline = Date.now() + 10_000;
      const search = (query: string) => hostAny.handleProxiedSearch({ query, server: "reg" }, deadline) as Promise<Array<Record<string, any>>>;
      const expectedParams = { q: "string (required) - Query text", mode: '"fast" | "slow"' };
      const first = await search("alpha");
      expect(first[0]?.tool).toBe("alpha_lookup");
      expect(first[0]?.params).toEqual(expectedParams);
      first[0]!.params.q = "tampered";
      first[0]!.params.injected = "leak";
      const repeated = await search("alpha");
      expect(repeated[0]?.params).toEqual(expectedParams);
      expect(repeated[0]?.params).not.toHaveProperty("injected");
      repeated[0]!.params.mode = "tampered";
      const beta = await search("beta");
      expect(beta[0]?.tool).toBe("beta_lookup");
      expect(beta[0]?.params).toEqual(expectedParams);
      hostAny.searchCatalogCache.clear();
      const rebuilt = await search("alpha");
      expect(rebuilt[0]?.params).toEqual(expectedParams);
      rebuilt[0]!.params.q = "tampered-again";
      hostAny.searchCatalogCache.clear();
      expect((await search("alpha"))[0]?.params).toEqual(expectedParams);
      expect((await search("beta"))[0]?.params).toEqual(expectedParams);
    }, { cwd, options: { enabled: true, mcpAllow: ["reg"] }, servers: () => [["reg", { type: "remote", url: "https://mcp.example.com" }]], ctx: { tool: { list: async () => handlers } } });
  });

  test("repeated buildMcpServer refreshes warm slot idle timers without spawning replacements once warmed", () => withHost(async (host) => {
    const cwd = process.cwd();
    const hostAny = host as any;
      const origSpawnWorker = hostAny.spawnWorkerProcess.bind(host);
      const spawnedPids: number[] = [];
      hostAny.spawnWorkerProcess = (nodeBinary: string, workspaceRoot: string) => {
        const child = origSpawnWorker(nodeBinary, workspaceRoot);
        if (typeof child.pid === "number") spawnedPids.push(child.pid);
        return child;
      };

      await host.buildMcpServer("warm-refresh-s1", cwd);
      expect(hostAny.warmWorkers.size).toBe(1);
      expect(spawnedPids.length).toBe(1);

      const cap = hostAny.server.capabilities.get("warm-refresh-s1");
      await hostAny.runInWorker(cap, "return 1;", new AbortController().signal);
      expect(hostAny.warmWorkers.size).toBe(1);
      const firstPool = [...hostAny.warmWorkers.values()][0];
      expect(firstPool.targetDepth).toBe(2);
      expect(firstPool.slots.length).toBe(2);
      const firstTimer = firstPool.slots[0].timer;
      const firstChild = firstPool.slots[0].child;
      expect(spawnedPids.length).toBe(2);

      await host.buildMcpServer("warm-refresh-s2", cwd);
      expect(hostAny.warmWorkers.size).toBe(1);
      const refreshedPool = [...hostAny.warmWorkers.values()][0];
      expect(refreshedPool.slots.length).toBe(2);
      expect(refreshedPool.slots[0].child).toBe(firstChild);
      expect(refreshedPool.slots[0].timer).not.toBe(firstTimer);
      expect(spawnedPids.length).toBe(2);
  }));

  test("refreshProxiedMcpNames re-arms warm worker idle timers for active workspaces without spawning replacements, and idle timers still expire warm slots", () => withHost(async (host) => {
    const cwd = process.cwd();
    const hostAny = host as any;
      const origSpawnWorker = hostAny.spawnWorkerProcess.bind(host);
      const spawnedPids: number[] = [];
      hostAny.spawnWorkerProcess = (nodeBinary: string, workspaceRoot: string) => {
        const child = origSpawnWorker(nodeBinary, workspaceRoot);
        if (typeof child.pid === "number") spawnedPids.push(child.pid);
        return child;
      };

      await host.buildMcpServer("warm-rearm-s1", cwd);
      const cap = hostAny.server.capabilities.get("warm-rearm-s1");
      await hostAny.runInWorker(cap, "return 1;", new AbortController().signal);
      expect(hostAny.warmWorkers.size).toBe(1);
      const pool = [...hostAny.warmWorkers.values()][0];
      expect(pool.targetDepth).toBe(2);
      expect(pool.slots.length).toBe(2);
      expect(spawnedPids.length).toBe(2);
      const childrenBefore = pool.slots.map((slot: any) => slot.child);
      const timersBefore = pool.slots.map((slot: any) => slot.timer);

      await host.refreshProxiedMcpNames();
      const poolAfterRefresh = [...hostAny.warmWorkers.values()][0];
      expect(poolAfterRefresh).toBe(pool);
      expect(poolAfterRefresh.slots.length).toBe(2);
      poolAfterRefresh.slots.forEach((slot: any, index: number) => {
        expect(slot.child).toBe(childrenBefore[index]);
        expect(slot.timer).not.toBe(timersBefore[index]);
      });
      expect(spawnedPids.length).toBe(2);

      const expiringSlot = poolAfterRefresh.slots[0];
      const onTimeout = (expiringSlot.timer as any)._onTimeout;
      expect(typeof onTimeout).toBe("function");
      onTimeout();
      expect(poolAfterRefresh.slots).not.toContain(expiringSlot);
      expect(poolAfterRefresh.slots.length).toBe(1);
      expect(await waitForProcessExit(expiringSlot.child, 3_000)).toBe(true);

      const spawnedBeforeRevokeRefresh = spawnedPids.length;
      await host.revokeSession("warm-rearm-s1");
      expect(hostAny.warmWorkers.size).toBe(0);
      await host.refreshProxiedMcpNames();
      expect(hostAny.warmWorkers.size).toBe(0);
      expect(spawnedPids.length).toBe(spawnedBeforeRevokeRefresh);
  }));

  test("warm pool recency touch on repeated build moves the workspace to most-recently-used so eviction drops the least recently used pool", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-warm-recency-"));
    const dirs = ["ws-a", "ws-b", "ws-c", "ws-d", "ws-e"].map((name) => {
      const dir = path.join(root, name);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    });
    return withHost(async (host) => {
      // SAFETY: test inspects private warm worker pool state.
      const hostAny = host as any;
      for (let i = 0; i < 4; i += 1) {
        await host.buildMcpServer(`warm-recency-${i}`, dirs[i]!);
        expect(hostAny.warmWorkers.size).toBe(i + 1);
        const cap = hostAny.server.capabilities.get(`warm-recency-${i}`);
        await hostAny.runInWorker(cap, "return 1;", new AbortController().signal);
      }
      expect(hostAny.warmWorkers.size).toBe(4);
      const keysAfterFour = [...hostAny.warmWorkers.keys()];
      const firstKey = keysAfterFour[0]!;
      const secondKey = keysAfterFour[1]!;
      const secondChild = hostAny.warmWorkers.get(secondKey).slots[0].child;

      await host.buildMcpServer("warm-recency-touch", dirs[0]!);
      expect(hostAny.warmWorkers.size).toBe(4);
      expect([...hostAny.warmWorkers.keys()].at(-1)).toBe(firstKey);

      await host.buildMcpServer("warm-recency-4", dirs[4]!);
      const cap4 = hostAny.server.capabilities.get("warm-recency-4");
      await hostAny.runInWorker(cap4, "return 1;", new AbortController().signal);
      expect(hostAny.warmWorkers.size).toBe(4);
      expect(hostAny.warmWorkers.has(secondKey)).toBe(false);
      expect(hostAny.warmWorkers.has(firstKey)).toBe(true);
      expect(await waitForProcessExit(secondChild, 3_000)).toBe(true);
    }, { cwd: root, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) });
  });
});

describe("Code Mode runtime validation", () => {
  const isWin = process.platform === "win32";
  const nodeName = isWin ? "node.exe" : "node";
  const bunName = isWin ? "bun.exe" : "bun";
  const makeRuntimeStub = (root: string, sub: string, name: string): string => {
    const dir = path.join(root, sub);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    fs.writeFileSync(file, "stub", { mode: 0o755 });
    return file;
  };
  const runtimeEnv = (emptyDir: string, pathValue: string): NodeJS.ProcessEnv => ({
    PATH: pathValue,
    HOME: emptyDir,
    USERPROFILE: emptyDir,
    ProgramFiles: emptyDir,
    LOCALAPPDATA: emptyDir,
  });
  const captureStats = async (fn: () => Promise<void>): Promise<string[]> => {
    const statPaths: string[] = [];
    const realStat = fs.promises.stat.bind(fs.promises);
    const statSpy = spyOn(fs.promises, "stat").mockImplementation(((p: fs.PathLike, opts?: any) => {
      statPaths.push(String(p));
      return realStat(p, opts);
    }) as typeof fs.promises.stat);
    try {
      await fn();
      return statPaths;
    } finally {
      statSpy.mockRestore();
    }
  };

  function withIsolatedRuntimeDirs(fn: (ctx: { root: string; emptyDir: string; makeBin: (sub: string, name: string) => string; baseEnv: NodeJS.ProcessEnv }) => void): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-runtime-check-"));
    const emptyDir = path.join(root, "empty");
    fs.mkdirSync(emptyDir, { recursive: true });
    const origDesc = Object.getOwnPropertyDescriptor(process, "execPath");
    const makeBin = (sub: string, name: string): string => makeRuntimeStub(root, sub, name);
    const baseEnv: NodeJS.ProcessEnv = runtimeEnv(emptyDir, "");
    try {
      clearCodeModeRuntimeCache();
      Object.defineProperty(process, "execPath", { value: path.join(emptyDir, "opencode-host"), configurable: true });
      fn({ root, emptyDir, makeBin, baseEnv });
    } finally {
      if (origDesc) Object.defineProperty(process, "execPath", origDesc);
      clearCodeModeRuntimeCache();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  test("accepts a compatible Node.js 24+ binary", () => {
    withIsolatedRuntimeDirs(({ makeBin, baseEnv }) => {
      const node24 = makeBin("bin", nodeName);
      const env = { ...baseEnv, PATH: path.dirname(node24) };
      const probe = (bin: string): CodeModeRuntimeProbeResult => {
        expect(bin).toBe(node24);
        return { runtime: "node", version: "24.2.0", ok: true };
      };
      expect(resolveCodeModeRuntimeDiagnostic(env, process.platform, probe)).toEqual({
        path: node24,
        runtime: "node",
        version: "24.2.0",
      });
    });
  });

  test("skips incompatible Node.js 22 in PATH and selects compatible Bun 1.4+ later in PATH", () => {
    withIsolatedRuntimeDirs(({ makeBin, baseEnv }) => {
      const node22 = makeBin("dir1", nodeName);
      const bun14 = makeBin("dir2", bunName);
      const probed: string[] = [];
      const env = { ...baseEnv, PATH: [path.dirname(node22), path.dirname(bun14)].join(path.delimiter) };
      const probe = (bin: string): CodeModeRuntimeProbeResult => {
        probed.push(bin);
        if (bin === node22) {
          return {
            runtime: "node",
            version: "22.14.0",
            ok: false,
            error: `Node.js v22.14.0 at ${node22} is below the required version (Node.js 24+ or Bun 1.4+).`,
          };
        }
        return { runtime: "bun", version: "1.4.1", ok: true };
      };
      expect(resolveCodeModeRuntimeDiagnostic(env, process.platform, probe)).toEqual({
        path: bun14,
        runtime: "bun",
        version: "1.4.1",
      });
      expect(probed).toEqual([node22, bun14]);
    });
  });

  test("reports detected version and remediation options when only incompatible Node.js 22 is present", () => {
    withIsolatedRuntimeDirs(({ makeBin, baseEnv }) => {
      const node22 = makeBin("only-old", nodeName);
      const env = { ...baseEnv, PATH: path.dirname(node22) };
      const probe = (): CodeModeRuntimeProbeResult => ({
        runtime: "node",
        version: "22.11.0",
        ok: false,
        error: `Node.js v22.11.0 at ${node22} is below the required version (Node.js 24+ or Bun 1.4+).`,
      });
      const diag = resolveCodeModeRuntimeDiagnostic(env, process.platform, probe);
      expect(diag.path).toBeNull();
      expect(diag.runtime).toBe("node");
      expect(diag.version).toBe("22.11.0");
      expect(diag.error).toContain("v22.11.0");
      expect(diag.error).toContain("Node.js 24+ or Bun 1.4+");
      expect(diag.error).toContain("OPENCODE_AGY_CLIENT_NODE_BIN");
      expect(diag.error).toContain("turn off Code Mode in Antigravity Settings");
    });
  });

  test("rejects incompatible OPENCODE_AGY_CLIENT_NODE_BIN without falling back to PATH", () => {
    withIsolatedRuntimeDirs(({ makeBin, baseEnv }) => {
      const override22 = makeBin("override", nodeName);
      const pathBun14 = makeBin("fallback", bunName);
      const probed: string[] = [];
      const env = {
        ...baseEnv,
        OPENCODE_AGY_CLIENT_NODE_BIN: override22,
        PATH: path.dirname(pathBun14),
      };
      const probe = (bin: string): CodeModeRuntimeProbeResult => {
        probed.push(bin);
        if (bin === override22) {
          return {
            runtime: "node",
            version: "22.5.0",
            ok: false,
            error: `Node.js v22.5.0 at ${override22} is below the required version (Node.js 24+ or Bun 1.4+).`,
          };
        }
        return { runtime: "bun", version: "1.4.2", ok: true };
      };
      const diag = resolveCodeModeRuntimeDiagnostic(env, process.platform, probe);
      expect(diag.path).toBeNull();
      expect(diag.runtime).toBe("node");
      expect(diag.version).toBe("22.5.0");
      expect(diag.error).toContain("OPENCODE_AGY_CLIENT_NODE_BIN");
      expect(diag.error).toContain("v22.5.0");
      expect(diag.error).toContain("update OPENCODE_AGY_CLIENT_NODE_BIN");
      expect(probed).toEqual([override22]);
    });
  });

  test("reports remediation options when no Node.js or Bun binary is found", () => {
    withIsolatedRuntimeDirs(({ emptyDir, baseEnv }) => {
      const env = { ...baseEnv, PATH: emptyDir };
      const diag = resolveCodeModeRuntimeDiagnostic(env, "win32");
      expect(diag.path).toBeNull();
      expect(diag.error).toContain("No Node.js 24+ or Bun 1.4+ executable was found");
      expect(diag.error).toContain("OPENCODE_AGY_CLIENT_NODE_BIN");
      expect(diag.error).toContain("turn off Code Mode in Antigravity Settings");
      expect(resolveCodeModeRuntimeDiagnostic(env, "win32").path).toBeNull();
    });
  });

  test("caches the full runtime diagnostic so repeat resolution does not re-probe PATH candidates", () => {
    withIsolatedRuntimeDirs(({ makeBin, baseEnv }) => {
      const node24 = makeBin("bin", nodeName);
      const env = { ...baseEnv, PATH: path.dirname(node24) };
      let probes = 0;
      const probe = (bin: string): CodeModeRuntimeProbeResult => {
        probes += 1;
        expect(bin).toBe(node24);
        return { runtime: "node", version: "24.2.0", ok: true };
      };
      const first = resolveCodeModeRuntimeDiagnostic(env, process.platform, probe);
      const second = resolveCodeModeRuntimeDiagnostic(env, process.platform, probe);
      expect(second).toEqual(first);
      expect(probes).toBe(1);
      clearCodeModeRuntimeCache();
      const third = resolveCodeModeRuntimeDiagnostic(env, process.platform, probe);
      expect(third).toEqual(first);
      expect(probes).toBe(2);
    });
  });

  test("async resolution probes candidates in order and caches the diagnostic", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-runtime-async-"));
    try {
      clearCodeModeRuntimeCache();
      const node22 = makeRuntimeStub(root, "dir1", nodeName);
      const bun14 = makeRuntimeStub(root, "dir2", bunName);
      const emptyDir = path.join(root, "empty");
      fs.mkdirSync(emptyDir, { recursive: true });
      const env = runtimeEnv(emptyDir, [path.dirname(node22), path.dirname(bun14)].join(path.delimiter));
      const probed: string[] = [];
      const probeAsync = async (bin: string): Promise<CodeModeRuntimeProbeResult> => {
        probed.push(bin);
        if (bin === node22) {
          return {
            runtime: "node",
            version: "22.14.0",
            ok: false,
            error: `Node.js v22.14.0 at ${node22} is below the required version (Node.js 24+ or Bun 1.4+).`,
          };
        }
        return { runtime: "bun", version: "1.4.1", ok: true };
      };
      const first = await resolveCodeModeRuntimeDiagnosticAsync(env, process.platform, probeAsync);
      expect(first).toEqual({ path: bun14, runtime: "bun", version: "1.4.1" });
      const second = await resolveCodeModeRuntimeDiagnosticAsync(env, process.platform, probeAsync);
      expect(second).toEqual(first);
      expect(probed).toEqual([node22, bun14]);
    } finally {
      clearCodeModeRuntimeCache();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("async pre-warm resolves the real runtime once for concurrent callers", async () => {
    clearCodeModeRuntimeCache();
    try {
      const [first, second] = await Promise.all([prewarmCodeModeRuntime(), prewarmCodeModeRuntime()]);
      expect(first.path).not.toBeNull();
      expect(second).toEqual(first);
      expect(fs.existsSync(first.path!)).toBe(true);
      const again = await prewarmCodeModeRuntime();
      expect(again).toEqual(first);
    } finally {
      clearCodeModeRuntimeCache();
    }
  });

  test("clearCodeModeRuntimeCache during an in-flight prewarm does not corrupt a subsequent prewarm", async () => {
    clearCodeModeRuntimeCache();
    try {
      const first = prewarmCodeModeRuntime();
      expect(prewarmCodeModeRuntime()).toBe(first);
      clearCodeModeRuntimeCache();
      const second = prewarmCodeModeRuntime();
      expect(second).not.toBe(first);
      const [firstDiag, secondDiag] = await Promise.all([first, second]);
      expect(firstDiag.path).not.toBeNull();
      expect(secondDiag).toEqual(firstDiag);
      const again = await prewarmCodeModeRuntime();
      expect(again).toEqual(secondDiag);
    } finally {
      clearCodeModeRuntimeCache();
    }
  });

  test("async resolution lazily stats candidates and stops at the first passing runtime", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-runtime-lazy-"));
    try {
      clearCodeModeRuntimeCache();
      const firstBin = makeRuntimeStub(root, "dir1", nodeName);
      const secondBin = makeRuntimeStub(root, "dir2", bunName);
      const emptyDir = path.join(root, "empty");
      fs.mkdirSync(emptyDir, { recursive: true });
      const env = runtimeEnv(emptyDir, [path.dirname(firstBin), path.dirname(secondBin)].join(path.delimiter));
      const statPaths = await captureStats(async () => {
        const res = await resolveCodeModeRuntimeDiagnosticAsync(env, process.platform, async () => ({
          runtime: "node",
          version: "24.0.0",
          ok: true,
        }));
        expect(res).toEqual({ path: firstBin, runtime: "node", version: "24.0.0" });
      });
      expect(statPaths).toContain(firstBin);
      expect(statPaths).not.toContain(secondBin);
    } finally {
      clearCodeModeRuntimeCache();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("async override check uses fs.promises.stat", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-runtime-override-"));
    try {
      clearCodeModeRuntimeCache();
      const overrideBin = path.join(root, nodeName);
      fs.writeFileSync(overrideBin, "stub", { mode: 0o755 });
      const env: NodeJS.ProcessEnv = { OPENCODE_AGY_CLIENT_NODE_BIN: overrideBin };
      const statPaths = await captureStats(async () => {
        const res = await resolveCodeModeRuntimeDiagnosticAsync(env, process.platform, async () => ({
          runtime: "node",
          version: "24.0.0",
          ok: true,
        }));
        expect(res).toEqual({ path: path.resolve(overrideBin), runtime: "node", version: "24.0.0" });
      });
      expect(statPaths).toContain(path.resolve(overrideBin));
    } finally {
      clearCodeModeRuntimeCache();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

async function executeRpc(server: { readonly url: string; readonly headers: readonly { readonly name: string; readonly value: string }[] }, code: string) {
  return callCodeModeRpc(server, "tools/call", { name: "execute", arguments: { code } });
}

async function executeRpcOk(server: { readonly url: string; readonly headers: readonly { readonly name: string; readonly value: string }[] }, code: string): Promise<any> {
  const res = await executeRpc(server, code);
  expect(res.result.isError).not.toBe(true);
  expect(Array.isArray(res.result.content)).toBe(true);
  expect(res.result.content[0]).toBeDefined();
  expect(typeof res.result.content[0].text).toBe("string");
  expect(res.result.content[0].text.length).toBeGreaterThan(0);
  return JSON.parse(res.result.content[0].text).result;
}

describe("CodeModeHost registered tool list signature cache", () => {
  test("reuses cached per-tool signatures and array snapshot across refreshes", () => {
    const toolA = { id: "sig-test-a", name: "a", description: "first", options: { namespace: "ns" }, input: { type: "object" } };
    const toolB = { id: "sig-test-b", name: "b", description: "second", options: { namespace: "ns" }, input: { type: "object" } };
    const toolC = { id: "sig-test-c", name: "c", description: "third", options: { namespace: "ns" }, input: { type: "object" } };
    let currentTools: any[] = [toolA, toolB];
    return withHost(async (host) => {
      // SAFETY: test expires private registered tool list cache.
      const expireCache = () => { (host as any).openCodeToolListCache = undefined; };
      const originalStringify = JSON.stringify;
      let stringifyCalls = 0;
      const stringifySpy = spyOn(JSON, "stringify").mockImplementation(((...args: Parameters<typeof JSON.stringify>) => {
        stringifyCalls += 1;
        return originalStringify(...args);
      }) as typeof JSON.stringify);
      let firstCalls = 0, sameArrayCalls = 0, newArraySameRefsCalls = 0, replacedOneCalls = 0;
      let firstTools: any[] = [], sameArrayTools: any[] = [], newArraySameRefsTools: any[] = [], replacedOneTools: any[] = [];
      try {
        firstTools = await (host as any).getOpenCodeRegisteredTools();
        firstCalls = stringifyCalls;

        expireCache();
        stringifyCalls = 0;
        sameArrayTools = await (host as any).getOpenCodeRegisteredTools();
        sameArrayCalls = stringifyCalls;

        expireCache();
        currentTools = [toolA, toolB];
        stringifyCalls = 0;
        newArraySameRefsTools = await (host as any).getOpenCodeRegisteredTools();
        newArraySameRefsCalls = stringifyCalls;

        expireCache();
        currentTools = [toolA, toolC];
        stringifyCalls = 0;
        replacedOneTools = await (host as any).getOpenCodeRegisteredTools();
        replacedOneCalls = stringifyCalls;
      } finally {
        stringifySpy.mockRestore();
      }
      expect(firstCalls).toBe(2);
      expect(sameArrayCalls).toBe(0);
      expect(newArraySameRefsCalls).toBe(0);
      expect(replacedOneCalls).toBe(1);
      expect(firstTools.map((tool: any) => tool.name)).toEqual(["a", "b"]);
      expect(sameArrayTools.map((tool: any) => tool.name)).toEqual(["a", "b"]);
      expect(newArraySameRefsTools.map((tool: any) => tool.name)).toEqual(["a", "b"]);
      expect(replacedOneTools.map((tool: any) => tool.name)).toEqual(["a", "c"]);
      expect(replacedOneTools[1]).toBe(toolC);
    }, { ctx: { tool: { list: async () => currentTools } } });
  });
});

describe("CodeModeHost P1 pre-spawn and P3 direct output scrubbing", () => {
  test("buildMcpServer pre-spawns one warm worker slot when enabled and revokes it cleanly", () => withHost(async (host, cwd) => {
      // SAFETY: test inspects private warm worker pool state.
      const hostAny = host as any;
      const server = await host.buildMcpServer("p1-prewarm", cwd);
      expect(server).toBeDefined();
      expect(hostAny.warmWorkers.size).toBe(1);
      const pool = [...hostAny.warmWorkers.values()][0];
      expect(pool.targetDepth).toBe(1);
      expect(pool.slots.length).toBe(1);
      const child = pool.slots[0].child;

      await host.revokeSession("p1-prewarm");
      expect(hostAny.warmWorkers.size).toBe(0);
      expect(await waitForProcessExit(child)).toBe(true);
  }));

  test("revokeSession evicts an idle warm worker and tracks its termination for dispose without blocking", () => withHost(async (host, cwd) => {
      // SAFETY: test inspects private worker and termination tracking state.
      const hostAny = host as any;
      await host.buildMcpServer("revoke-warm-tracked", cwd);
      expect(hostAny.activeWorkers.size).toBe(0);
      expect(hostAny.activeJobs.size).toBe(0);
      expect(hostAny.warmWorkers.size).toBe(1);
      const pool = [...hostAny.warmWorkers.values()][0];
      expect(pool.slots.length).toBe(1);
      const child = pool.slots[0].child;
      expect(typeof child.pid).toBe("number");

      const trackedTerminations: Promise<unknown>[] = [];
      const origTrackTermination = hostAny.trackTermination.bind(host);
      hostAny.trackTermination = (p: Promise<unknown>) => {
        trackedTerminations.push(p);
        return origTrackTermination(p);
      };

      await host.revokeSession("revoke-warm-tracked");
      expect(hostAny.warmWorkers.size).toBe(0);
      expect(trackedTerminations.length).toBe(1);

      await host.dispose();
      expect(hostAny.pendingTerminations.size).toBe(0);
      expect(await waitForProcessExit(child)).toBe(true);
  }));

  test("executeRegisteredMcpTool scrubs object output without JSON.stringify/JSON.parse roundtrip", () => withHost(async (host, cwd) => {
      const secret = "reg_secret_value_99";
      const tool = {
        id: "demo_lookup",
        name: "get_data",
        description: "Read demo data",
        options: { namespace: "demo", codemode: true, annotations: { readOnlyHint: true } },
        input: { type: "object", properties: {} },
        execute: async () => ({ output: { ok: true, [`k_${secret}`]: `Bearer ${secret}`, items: [`val_${secret}`] } }),
      };
      // SAFETY: test inspects private registered tool execution.
      const hostAny = host as any;
      await host.buildMcpServer("p3-direct", cwd);
      const cap = hostAny.server.capabilities.get("p3-direct");
      const stringifySpy = spyOn(JSON, "stringify");
      const parseSpy = spyOn(JSON, "parse");
      try {
        const result = await hostAny.executeRegisteredMcpTool(cap, { type: "registered", name: "demo" }, tool, {}, Date.now() + 10_000, undefined, [secret], true);
        expect(result).toEqual({ ok: true, "k_[REDACTED]": "Bearer [REDACTED]", items: ["val_[REDACTED]"] });
        expect(stringifySpy).not.toHaveBeenCalled();
        expect(parseSpy).not.toHaveBeenCalled();
      } finally {
        stringifySpy.mockRestore();
        parseSpy.mockRestore();
      }
      const undefTool = { ...tool, execute: async () => ({ output: undefined }) };
      const undefResult = await hostAny.executeRegisteredMcpTool(cap, { type: "registered", name: "demo" }, undefTool, {}, Date.now() + 10_000, undefined, [secret], true);
      expect(undefResult).toBeNull();
  }, { ctx: { tool: { list: async () => [tool] } } }));
});

describe("Code Mode tools.opencode.websearch", () => {
  test("stays hidden when disabled by websearch transform, without providers, or without permission.assert", async () => {
    await withTempDir("agy-cm-ws-hidden-", async (root) => {
      let providersCalls = 0;
      let websearchDisabled = true;
      const query = async () => ({ data: { providerID: "tavily", results: [] } });
      const perm = { assert: async () => {} };
      await withHost(async (disabledHost) => {
        expect(await disabledHost.refreshWebsearchState(root)).toBe(false);
        expect(disabledHost.getOpenCodeToolNames()).not.toContain("websearch");
        expect(providersCalls).toBe(0);

        websearchDisabled = false;
        expect(await disabledHost.refreshWebsearchState(root)).toBe(true);
        expect(disabledHost.getOpenCodeToolNames()).toContain("websearch");
        expect(providersCalls).toBe(1);

        // Flipping back to disabled hides the tool immediately even before refreshWebsearchState completes.
        websearchDisabled = true;
        expect(disabledHost.getOpenCodeToolNames()).not.toContain("websearch");
        expect(await disabledHost.refreshWebsearchState(root)).toBe(false);
      }, { cwd: root, ctx: {
        isWebsearchDisabled: () => websearchDisabled,
        websearch: {
          providers: async () => { providersCalls += 1; return { data: [{ id: "tavily", name: "Tavily" }] }; },
          query,
        },
        permission: perm,
      } });
      await withHost(async (emptyHost) => {
        expect(await emptyHost.refreshWebsearchState(root)).toBe(false);
        expect(emptyHost.getOpenCodeToolNames()).not.toContain("websearch");
      }, { cwd: root, ctx: { isWebsearchDisabled: () => false, websearch: { providers: async () => ({ data: [] }), query }, permission: perm } });
      await withHost(async (noPermHost) => {
        expect(await noPermHost.refreshWebsearchState(root)).toBe(false);
        expect(noPermHost.getOpenCodeToolNames()).not.toContain("websearch");
      }, { cwd: root, ctx: { isWebsearchDisabled: () => false, websearch: { providers: async () => ({ data: [{ id: "tavily", name: "Tavily" }] }), query } } });
    });
  });

  test("executes via code:execute with websearch permission check, providerID forwarding, secret scrubbing, and snippet capping", async () => {
    await withTempDir("agy-cm-ws-active-", async (root) => {
      const asserted: any[] = [];
      const queried: any[] = [];
      let deny = false;
      const ctx = {
        isWebsearchDisabled: () => false,
        websearch: {
          providers: async () => ({ data: [{ id: "tavily", name: "Tavily" }, { id: "exa", name: "Exa" }] }),
          query: async (input: any) => {
            queried.push(input);
            return {
              data: {
                providerID: input.providerID ?? "tavily",
                results: [
                  { url: "https://example.com/a", title: "Result A", content: `Secret sk-ant-api03-1234567890abcdef1234567890abcdef and ${"x".repeat(300)}`, time: { published: 1700000000 } },
                  { url: "https://example.com/b", title: "Result B", content: "Second item", time: {} },
                ],
              },
            };
          },
        },
        permission: {
          assert: async (input: any) => {
            asserted.push(input);
            if (deny) throw new Error("Permission denied for websearch");
          },
        },
      };
      await withHost(async (host) => {
        const server = await host.buildMcpServer("sess-ws-1", root);
        expect(server).toBeDefined();
        expect(host.getOpenCodeToolNames()).toContain("websearch");

        const instructions = buildCodeModeInstructionBlock([], host.getOpenCodeToolNames());
        expect(instructions).toContain("tools.opencode.websearch");
        expect(instructions).toContain("native search_web");

        const init = await callCodeModeRpc(server!, "initialize", {});
        expect(init.result.instructions).toContain("tools.opencode.websearch");
        const listed = await callCodeModeRpc(server!, "tools/list", {});
        expect(listed.result.tools[0].description).toContain('format?: "markdown" | "text" | "raw" | "json"');

        const okCall = await callCodeModeRpc(server!, "tools/call", {
          name: "execute",
          arguments: {
            code: `
              const found = await search({ namespace: "opencode", tool: "websearch" });
              const res = await tools.opencode.websearch({ query: "bun release notes", providerID: "exa", limit: 1, maxContentChars: 120 });
              return { foundCount: found.length, res };
            `,
          },
        });
        expect(okCall.result.isError).not.toBe(true);
        const parsed = JSON.parse(okCall.result.content[0].text).result;
        expect(parsed.foundCount).toBe(1);
        expect(parsed.res.providerID).toBe("exa");
        expect(parsed.res.results).toHaveLength(1);
        expect(parsed.res.results[0].url).toBe("https://example.com/a");
        expect(parsed.res.results[0].published).toBe(1700000000);
        expect(parsed.res.results[0].truncated).toBe(true);
        expect(parsed.res.results[0].content.length).toBeLessThanOrEqual(120);
        expect(parsed.res.results[0].content).not.toContain("sk-ant-api03");
        expect(asserted[0]).toMatchObject({
          sessionID: "sess-ws-1",
          agent: "build",
          action: "websearch",
          resources: ["bun release notes"],
          save: ["*"],
        });
        expect(queried[0]).toMatchObject({ query: "bun release notes", providerID: "exa" });

        deny = true;
        const deniedCall = await callCodeModeRpc(server!, "tools/call", {
          name: "execute",
          arguments: { code: `return await tools.opencode.websearch({ query: "blocked query" });` },
        });
        expect(deniedCall.result.isError).toBe(true);
        expect(deniedCall.result.content[0].text).toContain("Permission denied for websearch");
        expect(queried).toHaveLength(1);

        const badFormat = await callCodeModeRpc(server!, "tools/call", {
          name: "execute",
          arguments: { code: `return await tools.webfetch({ url: "https://example.com", format: "xml" });` },
        });
        expect(badFormat.result.isError).toBe(true);
        expect(badFormat.result.content[0].text).toContain("format must be one of 'markdown', 'text', 'raw', or 'json'");
      }, { cwd: root, ctx });
    });
  });
});

describe("Code Mode v2 worker DX, fetch, search, and telemetry", () => {
  test("tools.read supports lineNumbers with offset, keeps default output unchanged, and supports final-expression return", async () => {
    await withTempDir("agy-cm2-read-", async (root) => {
      fs.writeFileSync(path.join(root, "sample.txt"), "alpha\nbeta\ngamma\ndelta", "utf8");
      await withCodeModeHostSession(root, "sess-cm2", undefined, async (call) => {
        const numbered = await call(`return await tools.read({ path: "sample.txt", offset: 2, limit: 2, lineNumbers: true });`);
        expect(numbered.isError).toBe(false);
        expect(numbered.payload.result).toMatchObject({ path: "sample.txt", content: "2: beta\n3: gamma", totalLines: 4, truncated: true });
        const plain = await call(`return await tools.read({ path: "sample.txt", offset: 2, limit: 2 });`);
        expect(plain.payload.result.content).toBe("beta\ngamma");
        const implicit = await call("1 + 2");
        expect(implicit.payload.result).toBe(3);
        const implicitAwait = await call(`(await tools.read({ path: "sample.txt", limit: 1 })).content`);
        expect(implicitAwait.payload.result).toBe("alpha");
      });
    });
  });

  test("read-only fetch global is exposed in Code Mode and enforces validation and SSRF blocking", async () => {
    await withTempDir("agy-cm2-fetch-", async (root) => {
      await withCodeModeHostSession(root, "sess-cm2", undefined, async (call) => {
        const ssrf = await call(`return await fetch("http://127.0.0.1:9/");`);
        expect(ssrf.isError).toBe(true);
        expect(ssrf.payload.error).toContain("blocked a private address");
        const post = await call(`return await fetch("https://example.com", { method: "POST" });`);
        expect(post.isError).toBe(true);
        expect(post.payload.error).toContain("only supports GET and HEAD");
      });
    });
  });

  test("search discovers built-in tools, ranks fields, and paginates with offset and limit", async () => {
    await withTempDir("agy-cm2-search-", async (root) => {
      await withCodeModeHostSession(root, "sess-cm2", undefined, async (call) => {
        const all = await call(`return await search({ namespace: "builtin" });`);
        expect(all.isError).toBe(false);
        expect(all.payload.result.map((item: any) => item.tool)).toEqual(["read", "glob", "grep", "webfetch", "fetch"]);
        expect(all.payload.result.every((item: any) => item.server === "builtin")).toBe(true);
        expect(all.payload.result[0].params).toHaveProperty("path");
        const grepItem = all.payload.result.find((item: any) => item.tool === "grep");
        expect(grepItem).toBeDefined();
        expect(typeof grepItem.signature).toBe("string");
        expect(grepItem.signature).toContain("pattern: string");
        expect(grepItem.signature).toContain("contextLines?: number");
        expect(grepItem.signature).toContain("maxMatchesPerFile?: number");
        for (const param of ["pattern", "path", "include", "limit", "caseSensitive", "literal", "multiline", "filesOnly", "contextLines", "maxMatchesPerFile"]) {
          expect(grepItem.params).toHaveProperty(param);
          expect(grepItem.signature).toContain(param);
        }
        expect(JSON.stringify(grepItem.params)).not.toContain("...");
        const ranked = await call(`return await search({ query: "fetch", namespace: "builtin" });`);
        expect(ranked.isError).toBe(false);
        expect(ranked.payload.result[0].tool).toBe("fetch");
        expect(ranked.payload.result.map((item: any) => item.tool)).toEqual(["fetch", "webfetch"]);
        const missing = await call(`return await search({ query: "zzzznotfound", namespace: "builtin" });`);
        expect(missing.payload.result).toEqual([]);
        const page1 = await call(`return await search({ namespace: "builtin", limit: 2, offset: 0 });`);
        const page2 = await call(`return await search({ namespace: "builtin", limit: 2, offset: 2 });`);
        const page3 = await call(`return await search({ namespace: "builtin", limit: 2, offset: 4 });`);
        const page4 = await call(`return await search({ namespace: "builtin", limit: 2, offset: 10 });`);
        expect(page1.payload.result.map((item: any) => item.tool)).toEqual(["read", "glob"]);
        expect(page2.payload.result.map((item: any) => item.tool)).toEqual(["grep", "webfetch"]);
        expect(page3.payload.result.map((item: any) => item.tool)).toEqual(["fetch"]);
        expect(page4.payload.result).toEqual([]);
      });
    });
  });

  test("search compact items preserve full enum unions up to 8 values in params and signature", () => {
    const handler: any = {
      name: "enum_lookup",
      description: "Enum lookup",
      options: { namespace: "reg" },
      input: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["get", "base", "status", "branches", "diff", "extra"] },
        },
        required: ["action"],
      },
      execute: async () => ({ output: { ok: true } }),
    };
    return withBridgedHost(async (host) => {
      const found = await (host as any).handleProxiedSearch({ query: "enum_lookup", server: "reg" }, Date.now() + 10_000);
      expect(found[0]?.tool).toBe("enum_lookup");
      expect(found[0]?.params.action).toBe('"get" | "base" | "status" | "branches" | "diff" | "extra" (required)');
      expect(found[0]?.signature).toContain('action: "get" | "base" | "status" | "branches" | "diff" | "extra"');
    }, () => [handler]);
  });

  test("Code Mode records inner tool calls in recentExecutions and reports completedCalls on failure", async () => {
    await withTempDir("agy-cm2-telemetry-", async (root) => {
      fs.writeFileSync(path.join(root, "sample.txt"), "hello\nworld", "utf8");
      await withHost(async (host) => {
        const server = await host.buildMcpServer("sess-telemetry", root);
        expect(server).toBeDefined();
        const parsed = await executeRpcOk(server!, `const read = await tools.read({ path: "sample.txt", lineNumbers: true }); const glob = await tools.glob({ pattern: "**/*.txt" }); const found = await search({ namespace: "builtin", limit: 1 }); return { content: read.content, files: glob.files, found: found.map((t) => t.tool) };`);
        expect(parsed).toEqual({ content: "1: hello\n2: world", files: ["sample.txt"], found: ["read"] });
        const diagnostics = host.getDiagnostics();
        expect(diagnostics.activeCalls).toEqual([]);
        expect(diagnostics.recentExecutions.length).toBeGreaterThanOrEqual(1);
        const last = diagnostics.recentExecutions.at(-1)!;
        expect(last.sessionID).toBe("sess-telemetry");
        expect(last.ok).toBe(true);
        expect(last.startedAt).toBeLessThanOrEqual(last.finishedAt);
        expect(last.durationMs).toBe(last.finishedAt - last.startedAt);
        expect(last.error).toBeUndefined();
        expect(last.toolCalls.map((call) => call.tool)).toEqual(["read", "glob", "search"]);
        for (const call of last.toolCalls) {
          expect(call.status).toBe("completed");
          expect(typeof call.durationMs).toBe("number");
          expect(call.durationMs).toBeGreaterThanOrEqual(0);
        }
        expect(last.toolCalls[0].input).toEqual({ path: "sample.txt", lineNumbers: true });
        expect(last.toolCalls[1].input).toEqual({ pattern: "**/*.txt" });
        expect(last.toolCalls[2].input).toEqual({ namespace: "builtin", limit: 1 });

        const failing = await executeRpc(server!, `await tools.read({ path: "missing.txt" }); return 1;`);
        expect(failing.result.isError).toBe(true);
        const failurePayload = JSON.parse(failing.result.content[0].text);
        expect(failurePayload.error).toContain("missing.txt");
        expect(Array.isArray(failurePayload.completedCalls)).toBe(true);
        expect(failurePayload.completedCalls).toHaveLength(1);
        expect(failurePayload.completedCalls[0]).toMatchObject({ tool: "read", status: "error", input: { path: "missing.txt" } });
        expect(typeof failurePayload.completedCalls[0].durationMs).toBe("number");
        const failedDiagnostics = host.getDiagnostics();
        expect(failedDiagnostics.activeCalls).toEqual([]);
        const failedExecution = failedDiagnostics.recentExecutions.at(-1)!;
        expect(failedExecution.ok).toBe(false);
        expect(failedExecution.error).toContain("missing.txt");
        expect(failedExecution.toolCalls).toHaveLength(1);
        expect(failedExecution.toolCalls[0].status).toBe("error");
      }, { cwd: root });
    });
  });

  test("normalizeToolInput derives code execute summaries from comments and referenced tools without overwriting existing ones", () => {
    const commentedCode = "// Inspect auth flow\nreturn await tools.read({ path: 'a.ts' });";
    const commented = normalizeToolInput({ code: commentedCode }, "execute") as Record<string, unknown>;
    expect(commented.description).toBe("Inspect auth flow");
    expect(commented.code).toBe(commentedCode);
    expect(Object.keys(commented)).toEqual(["code", "description"]);

    const derivedCode = "const a = await tools.read({ path: 'a' }); const b = await tools.grep({ pattern: 'x' }); const s = await search({ query: 'q' }); const f = await fetch('https://example.com');";
    const derived = normalizeToolInput(
      {
        code: derivedCode,
      },
      "execute",
    ) as Record<string, unknown>;
    expect(derived.description).toBe("read + grep + search + fetch");
    expect(derived.code).toBe(derivedCode);

    const preserved = normalizeToolInput({ description: "Keep custom", code: "// Ignored\nreturn 1;" }, "execute") as Record<string, unknown>;
    expect(preserved.description).toBe("Keep custom");
    expect(preserved.code).toBe("// Ignored\nreturn 1;");
    expect(deriveCodeModeSummary("return 1;")).toBeUndefined();

    const fromToolSummary = normalizeToolInput({ toolSummary: "Summarized run", code: "return 1;" }, "execute") as Record<string, unknown>;
    expect(fromToolSummary.description).toBe("Summarized run");
    expect(fromToolSummary.code).toBe("return 1;");
    expect(fromToolSummary.toolSummary).toBeUndefined();

    const withOptions = normalizeToolInput({ code: "// Run it\nreturn 1;", background: true, timeout: 5_000 }, "execute") as Record<string, unknown>;
    expect(withOptions).toEqual({ code: "// Run it\nreturn 1;", description: "Run it", background: true, timeout: 5_000 });

    const invalidOptions = normalizeToolInput({ code: "// Run it\nreturn 1;", background: false, timeout: "soon" }, "execute") as Record<string, unknown>;
    expect(invalidOptions).toEqual({ code: "// Run it\nreturn 1;", description: "Run it" });
  });

  describe("Code Mode live inner tool events", () => {
    async function withLiveHost<T>(root: string, events: CodeModeLiveToolEvent[], fn: (call: (name: string, args: Record<string, unknown>) => Promise<{ readonly isError: boolean; readonly payload: any; readonly text: string }>) => Promise<T>): Promise<T> {
      const host = new CodeModeHost(root, { enabled: true }, () => [], undefined, () => "build", undefined, (ev) => events.push(ev));
      try {
        const server = await host.buildMcpServer("sess-live", root);
        expect(server).toBeDefined();
        const call = async (name: string, args: Record<string, unknown>) => {
          const res = await callCodeModeRpc(server!, "tools/call", { name, arguments: args });
          const textValue = res.result.content[0].text as string;
          return { isError: res.result.isError === true, payload: JSON.parse(textValue), text: textValue };
        };
        return await fn(call);
      } finally {
        await host.dispose();
      }
    }

    test("fires scrubbed start and end events during foreground execution and detach on finish", async () => {
      await withTempDir("agy-cm-live-events-", async (root) => {
        fs.writeFileSync(path.join(root, "sample.txt"), "alpha\nbeta\n", "utf8");
        const events: CodeModeLiveToolEvent[] = [];
        await withLiveHost(root, events, async (call) => {
          const res = await call("execute", { code: `const r = await tools.read({ path: "sample.txt" }); return r.content;` });
          expect(res.isError).toBe(false);
          expect(res.payload.result).toContain("alpha");
          const grepRes = await call("execute", { code: `return await tools.grep({ pattern: "token=supersecretvalue123" });` });
          expect(grepRes.isError).toBe(false);
        });
        const starts = events.filter((ev) => ev.event === "start");
        const ends = events.filter((ev) => ev.event === "end");
        const readStart = starts.find((ev) => ev.tool === "read");
        expect(readStart).toBeDefined();
        expect(readStart!.sessionID).toBe("sess-live");
        expect(readStart!.status).toBe("running");
        expect(readStart!.input?.path).toBe("sample.txt");
        const readEnd = ends.find((ev) => ev.tool === "read" && ev.executionId === readStart!.executionId);
        expect(readEnd).toBeDefined();
        expect(readEnd!.status).toBe("completed");
        expect(typeof readEnd!.durationMs).toBe("number");
        expect(events.some((ev) => ev.event === "detach" && ev.executionId === readStart!.executionId)).toBe(true);
        expect(JSON.stringify(events)).not.toContain("supersecretvalue123");
      });
    });

    test("emits detach on background handoff and suppresses later tool events", async () => {
      await withTempDir("agy-cm-live-bg-", async (root) => {
        fs.writeFileSync(path.join(root, "sample.txt"), "alpha\nbeta\n", "utf8");
        const events: CodeModeLiveToolEvent[] = [];
        await withLiveHost(root, events, async (call) => {
          const res = await call("execute", { code: `const r = await tools.read({ path: "sample.txt" }); return r.content;`, background: true });
          expect(res.isError).toBe(false);
          expect(res.payload.status).toBe("running");
          expect(typeof res.payload.jobId).toBe("string");
          await sleep(750);
          await call("wait", { jobId: res.payload.jobId, timeoutMs: 10_000 }).catch(() => null);
          const detachIndex = events.findIndex((ev) => ev.event === "detach");
          expect(detachIndex).toBeGreaterThanOrEqual(0);
          expect(events.slice(detachIndex + 1).filter((ev) => ev.event === "start" || ev.event === "end")).toEqual([]);
          expect(events.filter((ev) => ev.event === "detach")).toHaveLength(1);
        });
      });
    });
  });

  test("formatCodeModeToolOutput unwraps success and error envelopes and scrubs secrets", () => {
    expect(formatCodeModeToolOutput(JSON.stringify({ result: { a: 1 }, logs: ["hi"] }))).toBe('{"a":1}\n\nLogs:\nhi');
    expect(formatCodeModeToolOutput(JSON.stringify({ result: "plain text" }))).toBe("plain text");
    expect(formatCodeModeToolOutput(JSON.stringify({ result: null, logs: ["only log"] }))).toBe("Logs:\nonly log");

    const envelope = {
      error: "boom",
      kind: "ToolFailure",
      location: { line: 2, column: 4 },
      suggestions: ["tools.read"],
      completedCalls: [{ tool: "glob", status: "completed", durationMs: 5 }],
      logs: ["step 1"],
    };
    expect(formatCodeModeToolOutput(JSON.stringify(envelope), true)).toBe(
      [
        "[ToolFailure] boom (line 2, col 4)",
        "Suggestions: tools.read",
        "",
        "Completed calls:",
        "- glob (completed, 5ms)",
        "",
        "Logs:",
        "step 1",
      ].join("\n"),
    );

    const scrubbed = formatCodeModeToolOutput(
      JSON.stringify({ error: "Authorization: Bearer sk-abcdefghijklmnop", kind: "ToolFailure" }),
      true,
    );
    expect(scrubbed).toContain("[ToolFailure] Authorization: [REDACTED]");
    expect(scrubbed).not.toContain("sk-abcdefghijklmnop");
    expect(formatCodeModeToolOutput("plain raw")).toBe("plain raw");
  });

  test("CodeModeHost initialize instructions match buildCodeModeInstructionBlock and tool definition documents v2 features", async () => {
    await withTempDir("agy-cm2-instr-", async (root) => {
      await withHost(async (host) => {
        const server = await host.buildMcpServer("sess-instr", root);
        expect(server).toBeDefined();
        const init = await callCodeModeRpc(server!, "initialize", {});
        const expected = buildCodeModeInstructionBlock(host.getProxiedMcpNames(), host.getOpenCodeToolNames());
        expect(init.result.instructions).toBe(expected);
        expect(init.result.instructions).toContain("fetch(url, init?)");
        expect(init.result.instructions).toContain("offset?");
        expect(init.result.instructions).toContain("No timers (setTimeout) or eval.");
        const listed = await callCodeModeRpc(server!, "tools/list", {});
        const description = listed.result.tools[0].description as string;
        expect(description).toContain("final expression");
        expect(description).toContain("lineNumbers?");
        expect(description).toContain("multiline?");
        expect(description).toContain("skippedFiles");
        expect(description).toContain("fetch(url, init?)");
        expect(description).toContain("signal?: AbortSignal | null");
        expect(description).toContain("offset?");
        expect(description).toContain('format?: "markdown" | "text" | "raw" | "json"');
        expect(description).toContain('sortBy?: "path" | "mtime" | "none"');
        expect(description).toContain("No timers (setTimeout), eval, or Node globals; use tool timeoutMs options.");
      }, { cwd: root });
    });
  });
});

describe("Code Mode MCP lifecycle, transforms, and LocalConfig options", () => {
  test("resolveCodeModeMcpTargets honors codemode:false, remote/OAuth eligibility, clamped timeouts, and cwd without affecting buildForwardedMcpServers", () => {
    const entries: Array<readonly [string, any]> = [
      [
        "opt-out",
        {
          type: "local",
          command: ["node", "opt-out.js"],
          codemode: false,
          cwd: "/tmp/opt-out",
          timeout: { startup: 5000, catalog: 4000, execution: 3000 },
        },
      ],
      [
        "clamped",
        {
          type: "local",
          command: ["node", "clamped.js"],
          codemode: true,
          cwd: "  /tmp/work  ",
          timeout: { startup: 250, catalog: 999_999, execution: 15_500.9 },
        },
      ],
      [
        "invalid-timeouts",
        {
          type: "local",
          command: ["node", "bad.js"],
          cwd: "   ",
          timeout: { startup: 0, catalog: -100, execution: Number.NaN },
        },
      ],
      ["remote-plain", { type: "remote", url: "https://mcp.example.com/rpc", timeout: { execution: 15_500.9 } }],
      ["remote-oauth", { type: "remote", url: "http://127.0.0.1:8787/mcp", oauth: true }],
      ["remote-disabled", { type: "remote", url: "https://disabled.example.com/mcp", disabled: true }],
      ["remote-codemode-false", { type: "remote", url: "https://nocm.example.com/mcp", codemode: false }],
      ["remote-file", { type: "remote", url: "file:///etc/passwd" }],
      ["remote-garbage", { type: "remote", url: "not a valid url" }],
      ["remote-denied", { type: "remote", url: "https://denied.example.com/mcp" }],
      ["opencode-skill", { type: "remote", url: "https://reserved.example.com/mcp" }],
    ];
    const allow = [
      "opt-out",
      "clamped",
      "invalid-timeouts",
      "remote-plain",
      "remote-oauth",
      "remote-disabled",
      "remote-codemode-false",
      "remote-file",
      "remote-garbage",
      "remote-denied",
      "opencode-skill",
    ];

    // Empty mcpAllow allows all eligible non-denied servers; codemode: false, disabled, invalid URLs, and reserved names remain excluded.
    expect(resolveCodeModeMcpTargets(entries, { enabled: true }).map((t) => t.name)).toEqual([
      "clamped",
      "invalid-timeouts",
      "remote-denied",
      "remote-oauth",
      "remote-plain",
    ]);
    expect(resolveCodeModeMcpTargets(entries, { enabled: true, mcpDeny: ["remote-denied"] }).map((t) => t.name)).toEqual([
      "clamped",
      "invalid-timeouts",
      "remote-oauth",
      "remote-plain",
    ]);
    // Non-empty mcpAllow still restricts strictly to listed servers.
    expect(resolveCodeModeMcpTargets(entries, { enabled: true, mcpAllow: ["clamped"] }).map((t) => t.name)).toEqual(["clamped"]);

    const targets = resolveCodeModeMcpTargets(entries, { enabled: true, mcpAllow: allow, mcpDeny: ["remote-denied"] });
    expect(targets.map((t) => t.name)).toEqual(["clamped", "invalid-timeouts", "remote-oauth", "remote-plain"]);
    expect(targets[0]).toMatchObject({
      type: "stdio",
      name: "clamped",
      cwd: "/tmp/work",
      startupTimeoutMs: 1_000,
      catalogTimeoutMs: CODE_MODE_TIMEOUT_MS,
      executionTimeoutMs: 15_500,
    });
    expect(targets[1]).toMatchObject({
      type: "stdio",
      name: "invalid-timeouts",
    });
    if (targets[1].type === "stdio") {
      expect(targets[1].cwd).toBeUndefined();
      expect(targets[1].startupTimeoutMs).toBeUndefined();
      expect(targets[1].catalogTimeoutMs).toBeUndefined();
      expect(targets[1].executionTimeoutMs).toBeUndefined();
    }
    expect(targets[2]).toEqual({
      type: "remote",
      name: "remote-oauth",
      url: "http://127.0.0.1:8787/mcp",
      oauth: true,
    });
    expect(targets[3]).toEqual({
      type: "remote",
      name: "remote-plain",
      url: "https://mcp.example.com/rpc",
      oauth: false,
      executionTimeoutMs: 15_500,
    });

    // Direct ACP forwarding ignores codemode:false but still excludes OAuth remotes, invalid URLs, and denied servers.
    const forwarded = buildForwardedMcpServers(entries, {
      allow: ["opt-out", "clamped", "remote-plain", "remote-oauth", "remote-file", "remote-denied"],
      deny: ["remote-denied"],
    });
    expect(forwarded.names).toEqual(["clamped", "opt-out", "remote-plain"]);
    expect(forwarded.servers.find((s) => s.name === "remote-plain")).toMatchObject({ type: "http", url: "https://mcp.example.com/rpc" });
    expect(forwarded.names).not.toContain("remote-oauth");
    expect(forwarded.names).not.toContain("remote-file");
    expect(forwarded.names).not.toContain("remote-denied");
  });

  test("resolveValidatedProxiedMcpCwd validates realpath, directory type, and sensitive paths", async () => {
    await withTempDir("agy-mcp-cwd-", async (root) => {
      const validDir = path.join(root, "assets");
      const sensitiveDir = path.join(root, ".ssh");
      const gitDir = path.join(root, ".git");
      const filePath = path.join(root, "plain.txt");
      fs.mkdirSync(validDir, { recursive: true });
      fs.mkdirSync(sensitiveDir, { recursive: true });
      fs.mkdirSync(gitDir, { recursive: true });
      fs.writeFileSync(filePath, "hello", "utf8");

      expect(resolveValidatedProxiedMcpCwd("   ")).toBe(os.tmpdir());
      expect(resolveValidatedProxiedMcpCwd(validDir)).toBe(fs.realpathSync(validDir));
      expect(resolveValidatedProxiedMcpCwd("assets", root)).toBe(fs.realpathSync(validDir));

      expect(() => resolveValidatedProxiedMcpCwd("assets")).toThrow(/must be an absolute path/i);
      expect(() => resolveValidatedProxiedMcpCwd(`${validDir}\0bad`)).toThrow(/null bytes/i);
      expect(() => resolveValidatedProxiedMcpCwd(sensitiveDir)).toThrow(/Refusing sensitive MCP server working directory/i);
      expect(() => resolveValidatedProxiedMcpCwd(gitDir)).toThrow(/Refusing sensitive MCP server working directory/i);
      expect(() => resolveValidatedProxiedMcpCwd(path.join(root, "missing"))).toThrow(/does not exist/i);
      expect(() => resolveValidatedProxiedMcpCwd(filePath)).toThrow(/not a directory/i);
    });
  });

  test("CodeModeHost reconciles removed/reconfigured stdio MCP clients and refreshes tools on notifications/tools/list_changed", async () => {
    await withTempDir("agy-mcp-reconcile-", async (root) => {
      const serverScript = path.join(root, "fake-mcp.cjs");
      fs.writeFileSync(serverScript, stdioMcpServerScript({
        name: "fake",
        prelude: 'const tag = process.argv[2] || "v1"; let version = 1;',
        initializeResult: { capabilities: { tools: { listChanged: true } } },
        handlerBody: String.raw`
if (msg.method === "tools/list") {
  const tools = version === 1
    ? [{ name: "get_info", description: "Version 1 info", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }]
    : [{ name: "get_info_v2", description: "Version 2 info", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }];
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools } }) + "\n");
  return;
}
if (msg.method === "tools/call") {
  const name = msg.params && msg.params.name;
  const args = (msg.params && msg.params.arguments) || {};
  if (args.bumpTools) {
    version = 2;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }) + "\n");
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ tag, pid: process.pid, cwd: process.cwd(), tool: name, version }) }] } }) + "\n");
  return;
}
`.trim(),
      }), "utf8");

      const explicitCwd = path.join(root, "mcp-cwd");
      fs.mkdirSync(explicitCwd, { recursive: true });
      let entries: Array<readonly [string, any]> = [
        ["demo", { type: "local", command: [process.execPath, serverScript, "run-1"], cwd: explicitCwd }],
      ];

      await withHost(async (host) => {
        const server = await host.buildMcpServer("sess-reconcile", root);
        expect(server).toBeDefined();

        // 1. Initial connect uses validated explicit cwd and lists v1 tool.
        const firstParsed = await executeRpcOk(server!, `
          const found = await search({ server: "demo" });
          const info = await tools.demo.get_info({ bumpTools: true });
          return { tools: found.map((t) => t.tool), info };
        `);
        expect(firstParsed.tools).toEqual(["get_info"]);
        expect(firstParsed.info.tag).toBe("run-1");
        expect(firstParsed.info.cwd).toBe(fs.realpathSync(explicitCwd));
        expect(host.getDiagnostics().connectedMcps).toEqual(["demo"]);

        // 2. Notification notifications/tools/list_changed invalidated cached tools, so v2 is discovered and callable while v1 is rejected.
        const secondParsed = await executeRpcOk(server!, `
          const found = await search({ server: "demo" });
          const info = await tools.demo.get_info_v2({});
          return { tools: found.map((t) => t.tool), info };
        `);
        expect(secondParsed.tools).toEqual(["get_info_v2"]);
        expect(secondParsed.info.pid).toBe(firstParsed.info.pid);

        const removedToolCall = await executeRpc(server!, `return await tools.demo.get_info({});`);
        expect(removedToolCall.result.isError).toBe(true);
        const removedErr = JSON.parse(removedToolCall.result.content[0].text).error;
        expect(removedErr).toContain('Tool "get_info" is unavailable');
        expect(removedErr).toContain("get_info_v2");

        // 3. Reconfiguring args/cwd closes the old proxied client immediately on reconcileProxiedClients().
        entries = [
          ["demo", { type: "local", command: [process.execPath, serverScript, "run-2"] }],
        ];
        await host.reconcileProxiedClients();
        expect(host.getDiagnostics().connectedMcps).toEqual([]);

        const reconnectedParsed = await executeRpcOk(server!, `return await tools.demo.get_info({});`);
        expect(reconnectedParsed.tag).toBe("run-2");
        expect(reconnectedParsed.pid).not.toBe(firstParsed.info.pid);
        expect(reconnectedParsed.cwd).toBe(fs.realpathSync(os.tmpdir()));

        // 4. Removing the server closes the connected client immediately on reconcileProxiedClients().
        entries = [];
        await host.reconcileProxiedClients();
        expect(host.getDiagnostics().connectedMcps).toEqual([]);
      }, { cwd: root, options: { enabled: true, mcpAllow: ["demo"] }, servers: () => entries });
    });
  }, 15_000);

  test("CodeModeHost enforces timeout.catalog, timeout.execution, and blocks sensitive MCP cwd before spawn", async () => {
    await withTempDir("agy-mcp-timeouts-", async (root) => {
      const slowServerScript = path.join(root, "slow-mcp.cjs");
      fs.writeFileSync(slowServerScript, stdioMcpServerScript({
        name: "slow",
        prelude: 'const mode = process.argv[2] || "fast";',
        handlerBody: String.raw`
if (msg.method === "tools/list") {
  const delay = mode === "slow-catalog" ? 2000 : 0;
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "read_slow", description: "Slow read", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }] } }) + "\n");
  }, delay);
  return;
}
if (msg.method === "tools/call") {
  const delay = mode === "slow-exec" ? 2000 : 0;
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] } }) + "\n");
  }, delay);
  return;
}
`.trim(),
      }), "utf8");

      const sensitiveCwd = path.join(root, ".ssh");
      fs.mkdirSync(sensitiveCwd, { recursive: true });

      await withHost(async (host) => {
        const server = await host.buildMcpServer("sess-timeouts", root);
        expect(server).toBeDefined();

        const catTimeout = await executeRpc(server!, `return await search({ server: "slow-cat" });`);
        expect(catTimeout.result.isError).toBe(true);
        expect(JSON.parse(catTimeout.result.content[0].text).error).toContain("slow-cat.tools/list timed out after 1000ms");

        const execTimeout = await executeRpc(server!, `return await tools["slow-exec"].read_slow({});`);
        expect(execTimeout.result.isError).toBe(true);
        expect(JSON.parse(execTimeout.result.content[0].text).error).toContain("slow-exec.tools/call timed out after 1000ms");

        const badCwd = await executeRpc(server!, `return await search({ server: "bad-cwd" });`);
        expect(badCwd.result.isError).toBe(true);
        expect(JSON.parse(badCwd.result.content[0].text).error).toContain("Refusing sensitive MCP server working directory");
        expect(host.getDiagnostics().connectedMcps).not.toContain("bad-cwd");
      }, { cwd: root, options: { enabled: true, mcpAllow: ["slow-cat", "slow-exec", "bad-cwd"] }, servers: () => [
        ["slow-cat", { type: "local", command: [process.execPath, slowServerScript, "slow-catalog"], timeout: { startup: 10_000, catalog: 1_000 } }],
        ["slow-exec", { type: "local", command: [process.execPath, slowServerScript, "slow-exec"], timeout: { startup: 10_000, catalog: 10_000, execution: 1_000 } }],
        ["bad-cwd", { type: "local", command: [process.execPath, slowServerScript, "fast"], cwd: sensitiveCwd }],
      ] });
    });
  }, 15_000);
});

describe("Code Mode v2 OpenCode MCP bridging and read-only tools.opencode.*", () => {
  test("proxies remote and OAuth MCP servers through ctx.tool.list() with read-only filtering, scrubbing, and ToolContext", async () => {
    await withTempDir("agy-cm-remote-mcp-", async (root) => {
      const entries: Array<readonly [string, any]> = [
        ["remote.docs", { type: "remote", url: "https://mcp.example.com/mcp" }],
        ["oauth.docs", { type: "remote", url: "https://oauth.example.com/mcp", oauth: true, timeout: { execution: 5000 } }],
      ];
      const executed: string[] = [];
      const seenContexts: any[] = [];
      const permissionCalls: any[] = [];
      let denyPermission = false;
      let listCalls = 0;
      const registeredTools = [
        makeOpenCodeTool("remote_docs", "get_page", "Read a documentation page", async (input: any, context: any) => {
          executed.push("get_page");
          let nestedError = "no-error";
          try { context.tool.call("read", {}); } catch (error) { nestedError = error instanceof Error ? error.message : String(error); }
          seenContexts.push({
            sessionID: context.sessionID,
            agent: context.agent,
            codemode: context.codemode,
            signal: context.signal,
            progress: context.progress,
            nestedError,
          });
          return { output: { id: input.id, title: "Page", detail: "sk-ant-api03-1234567890abcdef1234567890" } };
        }, { input: { type: "object", $schema: "https://json-schema.org/draft/2020-12/schema", properties: { id: { type: "string" } }, required: ["id"] } }),
        makeOpenCodeTool("remote_docs", "get_secret", "Secret content tool sk-ant-api03-aaaaaaaaaaaaaaaaaaaaaaaa", async () => {
          executed.push("get_secret");
          return { content: [{ type: "text", text: JSON.stringify({ value: "ghp_1234567890abcdef1234567890abcdef123456", note: "Bearer abcdefghijklmnop" }) }] };
        }),
        makeOpenCodeTool("remote_docs", "create_item", "Create an item", async () => { executed.push("create_item"); return { output: { created: true } }; }),
        makeOpenCodeTool("remote_docs", "delete_item", "Delete an item", async () => { executed.push("delete_item"); return { output: { deleted: true } }; }),
        makeOpenCodeTool("remote_docs", "delete_record", "Delete a record", async () => { executed.push("delete_record"); return { output: { deleted: true } }; }, {}, { codemode: { idempotent: true } }),
        makeOpenCodeTool("remote_docs", "get_hidden", "Explicitly disabled", async () => ({ output: { hidden: true } }), {}, { codemode: false }),
        makeOpenCodeTool("oauth_docs", "search_pages", "Search OAuth pages", async (input: any) => {
          executed.push("search_pages");
          return { content: [{ type: "text", text: `results for ${input.q}: sk-ant-api03-1234567890abcdef1234567890` }] };
        }, { input: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } }),
        makeOpenCodeTool("oauth_docs", "firecrawl_scrape", "Scrape a page", async () => { executed.push("firecrawl_scrape"); return { output: { scraped: true } }; }, { input: { type: "object", properties: { url: { type: "string" } } } }),
      ];
      await withHost(async (host) => {
        const server = await host.buildMcpServer("sess-remote", root);
        expect(server).toBeDefined();

        const foundPayload = await executeRpcOk(server!, `return await search({ server: "remote.docs" });`);
        expect(foundPayload.map((item: any) => item.tool)).toEqual(["create_item", "delete_item", "delete_record", "get_page", "get_secret"]);
        expect(foundPayload.find((item: any) => item.tool === "get_secret").description).toContain("[REDACTED]");
        expect(foundPayload.find((item: any) => item.tool === "get_secret").description).not.toContain("sk-ant");

        const schemaPayload = await executeRpcOk(server!, `return await search({ server: "remote.docs", tool: "get_page" });`);
        expect(schemaPayload[0].inputSchema.$schema).toBeUndefined();
        expect(schemaPayload[0].inputSchema.required).toEqual(["id"]);
        expect(listCalls).toBe(1);

        host.invalidateProxiedToolList();
        const runResult = await executeRpcOk(server!, `
          const page = await tools["remote.docs"].get_page({ id: "guide" });
          const secret = await tools["remote.docs"].get_secret({});
          const search = await tools["oauth.docs"].search_pages({ q: "code mode" });
          return { page, secret, search };
        `);
        expect(runResult.page.id).toBe("guide");
        expect(runResult.page.title).toBe("Page");
        expect(runResult.page.detail).toBe("[REDACTED]");
        expect(runResult.secret.value).toBe("[REDACTED]");
        expect(runResult.secret.note).toContain("Bearer [REDACTED]");
        expect(typeof runResult.search).toBe("string");
        expect(runResult.search).toContain("results for code mode");
        expect(runResult.search).not.toContain("sk-ant");
        expect(executed).toEqual(["get_page", "get_secret", "search_pages"]);
        expect(permissionCalls).toHaveLength(0);
        expect(listCalls).toBe(2);
        expect(seenContexts).toHaveLength(1);
        expect(seenContexts[0]).toMatchObject({ sessionID: "sess-remote", agent: "build", codemode: true });
        expect(seenContexts[0].signal).toBeInstanceOf(AbortSignal);
        expect(typeof seenContexts[0].progress).toBe("function");
        expect(seenContexts[0].nestedError).toContain("Nested tool calls are not supported inside Code Mode");
        expect(host.getDiagnostics().connectedMcps).toEqual([]);
        expect(host.getProxiedMcpNames()).toEqual(["oauth.docs", "remote.docs"]);

        for (const toolName of ["create_item", "delete_item", "delete_record"]) {
          const allowed = await executeRpc(server!, `return await tools["remote.docs"][${JSON.stringify(toolName)}]({});`);
          expect(allowed.result.isError).not.toBe(true);
        }
        expect(executed).toEqual(["get_page", "get_secret", "search_pages", "create_item", "delete_item", "delete_record"]);
        expect(permissionCalls).toEqual([
          { sessionID: "sess-remote", agent: "build", action: "remote.docs_create_item", resources: ["remote_docs_create_item"], metadata: { server: "remote.docs", tool: "create_item", codemode: true } },
          { sessionID: "sess-remote", agent: "build", action: "remote.docs_delete_item", resources: ["remote_docs_delete_item"], metadata: { server: "remote.docs", tool: "delete_item", codemode: true } },
          { sessionID: "sess-remote", agent: "build", action: "remote.docs_delete_record", resources: ["remote_docs_delete_record"], metadata: { server: "remote.docs", tool: "delete_record", codemode: true } },
        ]);
        for (const req of permissionCalls) expect("save" in req).toBe(false);

        denyPermission = true;
        const denied = await executeRpc(server!, `return await tools["remote.docs"].create_item({});`);
        expect(denied.result.isError).toBe(true);
        expect(JSON.parse(denied.result.content[0].text).error).toContain("Permission denied by test");
        expect(executed.filter((x) => x === "create_item")).toHaveLength(1);
        denyPermission = false;

        const hidden = await executeRpc(server!, `return await tools["remote.docs"].get_hidden({});`);
        expect(hidden.result.isError).toBe(true);
        const hiddenErr = JSON.parse(hidden.result.content[0].text).error;
        expect(hiddenErr).toContain('Tool "get_hidden" is unavailable on server "remote.docs"');
        expect(hiddenErr).toContain("Available tools:");
        expect(hiddenErr).not.toContain("blocked as non-read-only");

        const roServer = await host.buildMcpServer("sess-ro", root);
        expect(roServer).toBeDefined();
        const roSearch = await executeRpcOk(roServer!, `return await search({ server: "remote.docs" });`);
        expect(roSearch.map((item: any) => item.tool)).toEqual(["get_page", "get_secret"]);
        const roBlocked = await executeRpc(roServer!, `return await tools["remote.docs"].create_item({});`);
        expect(roBlocked.result.isError).toBe(true);
        expect(JSON.parse(roBlocked.result.content[0].text).error).toContain("blocked in read-only subagent sessions");
        expect(executed.filter((x) => x === "create_item")).toHaveLength(1);

        await withHost(async (noPermHost) => {
          const npServer = await noPermHost.buildMcpServer("sess-np", root);
          const npCall = await executeRpc(npServer!, `return await tools["remote.docs"].create_item({});`);
          expect(npCall.result.isError).toBe(true);
          expect(JSON.parse(npCall.result.content[0].text).error).toContain("requires OpenCode permission approval, which is unavailable");
          expect(executed.filter((x) => x === "create_item")).toHaveLength(1);
        // SAFETY: minimal OpenCode context supplies registered tools for bridging assertions.
        }, { cwd: root, options: { enabled: true, mcpAllow: ["remote.docs"] }, servers: () => entries, ctx: { tool: { list: async () => registeredTools } } });

        const missing = await executeRpc(server!, `return await tools["remote.docs"].get_page({});`);
        expect(missing.result.isError).toBe(true);
        const missingPayload = JSON.parse(missing.result.content[0].text);
        expect(missingPayload.error).toContain("Missing required argument: id");
        expect(missingPayload.kind).toBe("InvalidToolInput");

        const fireActions = await executeRpc(server!, `return await tools["oauth.docs"].firecrawl_scrape({ url: "https://example.com", actions: [{ type: "click" }] });`);
        expect(fireActions.result.isError).toBe(true);
        expect(JSON.parse(fireActions.result.content[0].text).error).toContain("firecrawl_scrape actions and profile options are disabled in read-only Code Mode");
        const fireProfile = await executeRpc(server!, `return await tools["oauth.docs"].firecrawl_scrape({ url: "https://example.com", profile: "default" });`);
        expect(fireProfile.result.isError).toBe(true);
        expect(JSON.parse(fireProfile.result.content[0].text).error).toContain("firecrawl_scrape actions and profile options are disabled in read-only Code Mode");
        expect(executed).not.toContain("firecrawl_scrape");
      // SAFETY: minimal OpenCode context supplies registered tools and permission hook.
      }, { cwd: root, options: { enabled: true, mcpAllow: ["remote.docs", "oauth.docs"] }, servers: () => entries, isReadOnlySession: (sid) => sid === "sess-ro", ctx: { tool: { list: async () => { listCalls += 1; return registeredTools; } }, permission: { assert: async (req: any) => { permissionCalls.push(req); if (denyPermission) throw new Error("Permission denied by test"); } } } });

      await withHost(async (unconnectedHost) => {
        const ghostServer = await unconnectedHost.buildMcpServer("sess-ghost", root);
        expect(ghostServer).toBeDefined();
        const ghostSearch = await executeRpc(ghostServer!, `return await search({ server: "ghost" });`);
        expect(ghostSearch.result.isError).toBe(true);
        expect(JSON.parse(ghostSearch.result.content[0].text).error).toContain('Remote MCP server "ghost" is not connected or exposes no tools in OpenCode');
        const ghostCall = await executeRpc(ghostServer!, `return await tools.ghost.get_thing({});`);
        expect(ghostCall.result.isError).toBe(true);
        expect(JSON.parse(ghostCall.result.content[0].text).error).toContain('Remote MCP server "ghost" is not connected or exposes no tools in OpenCode');
        expect(unconnectedHost.getDiagnostics().connectedMcps).toEqual([]);
      }, { cwd: root, options: { enabled: true, mcpAllow: ["ghost"] }, servers: () => [["ghost", { type: "remote", url: "https://ghost.example.com/mcp" }]] });
    });
  }, 20_000);

  test("ctx.tool.list() proxied MCP calls fail closed on capability revocation and validate arguments", async () => {
    await withTempDir("agy-cm-remote-revoke-", async (root) => {
      const entries: Array<readonly [string, any]> = [["remote.docs", { type: "remote", url: "https://mcp.example.com/mcp" }]];
      let executeCalls = 0;
      let revokeInsideExecute = false;
      let host!: CodeModeHost;
      const registeredTools = [
        makeOpenCodeTool("remote_docs", "get_page", "Read a page", async () => {
          executeCalls += 1;
          if (revokeInsideExecute) await host.revokeSession("sess-revoke");
          return { output: { ok: true } };
        }, { input: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } }),
      ];
      await withHost(async (h) => {
        host = h;
        const server = await host.buildMcpServer("sess-revoke", root);
        expect(server).toBeDefined();
        const cap = (host as any).server.capabilities.get("sess-revoke");
        expect(cap).toBeDefined();

        const invalidArgs = await (host as any).handleProxiedCall(cap, { server: "remote.docs", tool: "get_page", args: "bad" }, Date.now() + 10_000).catch((error: unknown) => error);
        expect(invalidArgs).toBeInstanceOf(TypeError);
        expect((invalidArgs as Error).message).toContain("Proxied MCP tool arguments must be an object");
        const missing = await (host as any).handleProxiedCall(cap, { server: "remote.docs", tool: "get_page", args: {} }, Date.now() + 10_000).catch((error: unknown) => error);
        expect(missing).toBeInstanceOf(TypeError);
        expect((missing as Error).message).toBe('Missing required argument: id. Expected input: {"id":"string (required)"}');
        expect(executeCalls).toBe(0);

        revokeInsideExecute = true;
        const revokedDuring = await (host as any).handleProxiedCall(cap, { server: "remote.docs", tool: "get_page", args: { id: "1" } }, Date.now() + 10_000).catch((error: unknown) => error);
        expect(executeCalls).toBe(1);
        expect(revokedDuring).toBeInstanceOf(Error);
        expect((revokedDuring as Error).message).toMatch(/revoked/i);

        const revokedBefore = await (host as any).handleProxiedCall(cap, { server: "remote.docs", tool: "get_page", args: { id: "2" } }, Date.now() + 10_000).catch((error: unknown) => error);
        expect(executeCalls).toBe(1);
        expect(revokedBefore).toBeInstanceOf(Error);
        expect((revokedBefore as Error).message).toMatch(/revoked/i);
      // SAFETY: minimal OpenCode context supplies registered tools for bridging assertions.
      }, { cwd: root, options: { enabled: true, mcpAllow: ["remote.docs"] }, servers: () => entries, ctx: { tool: { list: async () => registeredTools } } });
    });
  });

  test("local stdio MCP servers route through ctx.tool.list() when registered without spawning and fall back to StdioMcpProxyClient otherwise", async () => {
    await withTempDir("agy-cm-local-mcp-", async (root) => {
      const marker = path.join(root, "spawned.txt");
      const markerScript = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned")`;
      const entries: Array<readonly [string, any]> = [
        ["local.demo", { type: "local", command: [process.execPath, "-e", markerScript] }],
      ];
      let executedInProcess = 0;
      const registeredTools = [
        {
          id: "local_demo_get_status",
          name: "get_status",
          description: "Local status",
          input: { type: "object", properties: {} },
          options: { namespace: "local_demo" },
          execute: async (_input: any, context: any) => {
            executedInProcess += 1;
            return { content: [{ type: "text", text: JSON.stringify({ via: "tool-list", sessionID: context.sessionID }) }] };
          },
        },
      ];
      await withHost(async (host) => {
        const server = await host.buildMcpServer("sess-local", root);
        expect(server).toBeDefined();
        const parsed = await executeRpcOk(server!, `const found = await search({ server: "local.demo" }); const status = await tools["local.demo"].get_status({}); return { tools: found.map((item) => item.tool), status };`);
        expect(parsed.tools).toEqual(["get_status"]);
        expect(parsed.status).toEqual({ via: "tool-list", sessionID: "sess-local" });
        expect(executedInProcess).toBe(1);
        expect(host.getDiagnostics().connectedMcps).toEqual([]);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(fs.existsSync(marker)).toBe(false);
      // SAFETY: minimal OpenCode context supplies registered tools for bridging assertions.
      }, { cwd: root, options: { enabled: true, mcpAllow: ["local.demo"] }, servers: () => entries, ctx: { tool: { list: async () => registeredTools } } });

      const fallbackScript = path.join(root, "fallback-mcp.cjs");
      fs.writeFileSync(fallbackScript, stdioMcpServerScript({
        name: "fallback",
        tools: [{ name: "get_local", description: "Local read", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }],
        toolCallResult: '{ content: [{ type: "text", text: JSON.stringify({ source: "stdio", tool: msg.params.name }) }] }',
      }), "utf8");
      const fallbackEntries: Array<readonly [string, any]> = [
        ["local.demo", { type: "local", command: [process.execPath, fallbackScript] }],
      ];

      await withHost(async (fallbackHost) => {
        const server = await fallbackHost.buildMcpServer("sess-fallback", root);
        expect(server).toBeDefined();
        const parsed = await executeRpcOk(server!, `const found = await search({ server: "local.demo" }); const local = await tools["local.demo"].get_local({}); return { tools: found.map((item) => item.tool), local };`);
        expect(parsed.tools).toEqual(["get_local"]);
        expect(parsed.local).toEqual({ source: "stdio", tool: "get_local" });
        expect(fallbackHost.getDiagnostics().connectedMcps).toEqual(["local.demo"]);
      // SAFETY: minimal OpenCode context supplies a registered tool list for fallback assertions.
      }, { cwd: root, options: { enabled: true, mcpAllow: ["local.demo"] }, servers: () => fallbackEntries, ctx: { tool: { list: async () => [makeOpenCodeTool("other", "get_other", "Other server tool", async () => ({ output: {} }))] } } });

      await withHost(async (noListHost) => {
        const server = await noListHost.buildMcpServer("sess-no-list", root);
        expect(server).toBeDefined();
        const result = await executeRpcOk(server!, `return await tools["local.demo"].get_local({});`);
        expect(result).toEqual({ source: "stdio", tool: "get_local" });
        expect(noListHost.getDiagnostics().connectedMcps).toEqual(["local.demo"]);
      }, { cwd: root, options: { enabled: true, mcpAllow: ["local.demo"] }, servers: () => fallbackEntries });
    });
  }, 20_000);

  test("exposes read-only tools.opencode.* discovery tools for model_default, vcs, references, skills, and agents", async () => {
    await withTempDir("agy-cm-opencode-tools-", async (root) => {
      const dir = path.resolve(root);
      let modelDefaultData: any = {
        id: "gpt-5.4",
        modelID: "gpt-5.4",
        providerID: "openai",
        name: "GPT-5.4",
        family: "gpt-5",
        status: "active",
        variants: [{ id: "low" }, { id: "high" }],
        cost: [{ input: 1.5, output: 6, cache: { read: 0.15, write: 0.6 } }],
        headers: { authorization: "Bearer secret" },
        body: { secret: true },
      };
      let vcsBaseData: any = { name: "origin/main", ref: "abc123", source: "default" };
      const modelDefaultCalls: any[] = [];
      const vcsCalls: Array<{ readonly method: string; readonly input: any }> = [];
      const referenceCalls: any[] = [];
      const skillCalls: any[] = [];
      const agentCalls: any[] = [];
      const ctx: any = {
        model: {
          default: async (input: any) => {
            modelDefaultCalls.push(input);
            return { location: { directory: input.location.directory }, data: modelDefaultData };
          },
        },
        vcs: {
          get: async (input: any) => {
            vcsCalls.push({ method: "get", input });
            return { location: input.location, data: { provider: "git", branch: { current: "feat/code-mode", default: "main" } } };
          },
          base: async (input: any) => {
            vcsCalls.push({ method: "base", input });
            return { location: input.location, data: vcsBaseData };
          },
          status: async (input: any) => {
            vcsCalls.push({ method: "status", input });
            return {
              location: input.location,
              data: [
                { file: "src/index.ts", additions: 3, deletions: 1, status: "modified" },
                { file: "sk-ant-api03-1234567890abcdef1234567890.ts", additions: 1, deletions: 0, status: "added" },
              ],
            };
          },
          branch: {
            list: async (input: any) => {
              vcsCalls.push({ method: "branch.list", input });
              const branches = ["main", "feat/code-mode", "feat/other", "release/v1"];
              return { location: input.location, data: branches.filter((branch) => !input.search || branch.includes(input.search)) };
            },
          },
          diff: async (input: any) => {
            vcsCalls.push({ method: "diff", input });
            return {
              location: input.location,
              data: [{ file: "src/index.ts", patch: "+token sk-ant-api03-1234567890abcdef1234567890", additions: 1, deletions: 0, status: "modified" }],
            };
          },
        },
        reference: {
          list: async (input: any) => {
            referenceCalls.push(input);
            return {
              location: input.location,
              data: [
                { name: "docs", path: `${root}/docs`, description: "Docs sk-ant-api03-1234567890abcdef1234567890", source: { type: "local", path: `${root}/docs` } },
                { name: "hidden-ref", path: `${root}/.hidden`, hidden: true, source: { type: "git", repository: "https://example.com/repo.git", branch: "main" } },
              ],
            };
          },
        },
        skill: {
          list: async (input: any) => {
            skillCalls.push(input);
            return {
              location: input.location,
              data: [
                { id: "visible-skill", name: "Visible", description: "Visible skill", content: "SECRET CONTENT", path: `${root}/skills/visible/SKILL.md`, autoinvoke: true },
                { id: "manual-skill", name: "Manual", description: "Manual only", content: "MANUAL CONTENT", path: `${root}/skills/manual/SKILL.md`, autoinvoke: false },
                { id: "default-skill", name: "Default", content: "DEFAULT CONTENT", path: `${root}/skills/default/SKILL.md` },
              ],
            };
          },
        },
        agent: {
          list: async (input: any) => {
            agentCalls.push(input);
            return {
              location: input.location,
              data: [
                {
                  id: "build",
                  name: "Build",
                  mode: "primary",
                  description: "Build agent",
                  model: { providerID: "openai", id: "gpt-5.4", variant: "high" },
                  system: "SYSTEM PROMPT SECRET",
                  instructions: "INSTRUCTIONS SECRET",
                  permissions: [{ action: "edit", resource: "*", effect: "allow" }],
                  request: { headers: { authorization: "Bearer secret" }, body: { secret: true } },
                  hidden: false,
                },
                { id: "hidden-agent", name: "Hidden", mode: "subagent", hidden: true, system: "HIDDEN SYSTEM SECRET" },
              ],
            };
          },
        },
      };
      await withHost(async (host) => {
        expect(host.getOpenCodeToolNames()).toEqual([
          "model_default",
          "vcs",
          "references",
          "skills",
          "agents",
        ]);
        const vcsSchema = (host as any).getOpenCodeVirtualTools().find((tool: any) => tool.name === "vcs").inputSchema;
        expect(vcsSchema.properties.action.enum).toEqual(["get", "base", "status", "branches", "diff"]);
        expect(vcsSchema.required).toEqual(["action"]);

        await withHost(async (partialHost) => {
          expect(partialHost.getOpenCodeToolNames()).toEqual(["vcs"]);
          const partialTools = (partialHost as any).getOpenCodeVirtualTools();
          expect(partialTools.find((tool: any) => tool.name === "vcs").inputSchema.properties.action.enum).toEqual(["get"]);
        }, { cwd: root, ctx: { model: {}, vcs: { get: async () => ({ data: null }) }, skill: {} } });

        const server = await host.buildMcpServer("sess-opencode", root);
        expect(server).toBeDefined();
        const out = await executeRpcOk(server!, `
          const model = await tools.opencode.model_default({});
          const vcsGet = await tools.opencode.vcs({ action: "get" });
          const vcsBase = await tools.opencode.vcs({ action: "base" });
          const vcsStatus = await tools.opencode.vcs({ action: "status" });
          const branchesFiltered = await tools.opencode.vcs({ action: "branches", search: "feat", limit: 1 });
          const branchesDefault = await tools.opencode.vcs({ action: "branches" });
          const diff = await tools.opencode.vcs({ action: "diff", mode: "branch", base: "main", context: 3, untracked: "files" });
          const diffDefault = await tools.opencode.vcs({ action: "diff" });
          const refs = await tools.opencode.references({});
          const refsHidden = await tools.opencode.references({ includeHidden: true });
          const skills = await tools.opencode.skills({});
          const agents = await tools.opencode.agents({});
          const agentsHidden = await tools.opencode.agents({ includeHidden: true });
          return { model, vcsGet, vcsBase, vcsStatus, branchesFiltered, branchesDefault, diff, diffDefault, refs, refsHidden, skills, agents, agentsHidden };
        `);

        expect(out.model).toEqual({
          model: {
            id: "openai/gpt-5.4",
            providerID: "openai",
            modelID: "gpt-5.4",
            name: "GPT-5.4",
            family: "gpt-5",
            status: "active",
            variants: ["low", "high"],
            cost: [{ input: 1.5, output: 6, cache: { read: 0.15, write: 0.6 } }],
          },
        });
        expect(JSON.stringify(out.model)).not.toContain("Bearer");
        expect(modelDefaultCalls).toEqual([{ location: { directory: dir } }]);

        expect(out.vcsGet).toEqual({ provider: "git", branch: { current: "feat/code-mode", default: "main" } });
        expect(out.vcsBase).toEqual({ base: { name: "origin/main", ref: "abc123", source: "default" } });
        expect(out.vcsStatus.files).toHaveLength(2);
        expect(out.vcsStatus.files[0]).toEqual({ file: "src/index.ts", additions: 3, deletions: 1, status: "modified" });
        expect(out.vcsStatus.files[1].file).toBe("[REDACTED].ts");
        expect(out.branchesFiltered).toEqual({ branches: ["feat/code-mode"] });
        expect(out.branchesDefault).toEqual({ branches: ["main", "feat/code-mode", "feat/other", "release/v1"] });
        expect(out.diff).toEqual({ mode: "branch", diffs: [{ file: "src/index.ts", patch: "+token [REDACTED]", additions: 1, deletions: 0, status: "modified" }] });
        expect(out.diffDefault).toEqual({ mode: "working", diffs: [{ file: "src/index.ts", patch: "+token [REDACTED]", additions: 1, deletions: 0, status: "modified" }] });

        const vcsByMethod = (method: string, index: number) => vcsCalls.filter((call) => call.method === method)[index].input;
        expect(vcsByMethod("get", 0)).toEqual({ location: { directory: dir } });
        expect(vcsByMethod("base", 0)).toEqual({ location: { directory: dir } });
        expect(vcsByMethod("status", 0)).toEqual({ location: { directory: dir } });
        expect(vcsByMethod("branch.list", 0)).toEqual({ location: { directory: dir }, search: "feat", limit: 1 });
        expect(vcsByMethod("branch.list", 1)).toEqual({ location: { directory: dir }, limit: 100 });
        expect(vcsByMethod("diff", 0)).toEqual({ location: { directory: dir }, mode: "branch", base: "main", context: 3, untracked: "files" });
        expect(vcsByMethod("diff", 1)).toEqual({ location: { directory: dir }, mode: "working" });

        expect(out.refs).toEqual({
          references: [
            { name: "docs", path: `${root}/docs`, description: "Docs [REDACTED]", source: { type: "local", path: `${root}/docs` } },
          ],
        });
        expect(out.refsHidden.references.map((item: any) => item.name)).toEqual(["docs", "hidden-ref"]);
        expect(out.refsHidden.references[1].source).toEqual({ type: "git", repository: "https://example.com/repo.git", branch: "main" });
        expect(referenceCalls).toEqual([{ location: { directory: dir } }]);

        expect(out.skills).toEqual({
          skills: [
            { id: "visible-skill", name: "Visible", description: "Visible skill" },
            { id: "default-skill", name: "Default" },
          ],
        });
        for (const skill of out.skills.skills) {
          expect(Object.keys(skill).every((key) => ["id", "name", "description"].includes(key))).toBe(true);
        }
        expect(JSON.stringify(out.skills)).not.toContain("SECRET CONTENT");
        expect(JSON.stringify(out.skills)).not.toContain("MANUAL CONTENT");
        expect(JSON.stringify(out.skills)).not.toContain("SKILL.md");
        expect(skillCalls).toEqual([{ location: { directory: dir } }]);

        expect(out.agents).toEqual({
          agents: [
            {
              id: "build",
              name: "Build",
              mode: "primary",
              description: "Build agent",
              model: { providerID: "openai", id: "gpt-5.4", variant: "high" },
            },
          ],
        });
        expect(out.agentsHidden.agents.map((agent: any) => agent.id)).toEqual(["build", "hidden-agent"]);
        expect(out.agentsHidden.agents[1]).toEqual({ id: "hidden-agent", name: "Hidden", mode: "subagent" });
        for (const agent of out.agentsHidden.agents) {
          expect(Object.keys(agent).every((key) => ["id", "name", "mode", "description", "model"].includes(key))).toBe(true);
        }
        expect(JSON.stringify(out.agentsHidden)).not.toContain("SYSTEM");
        expect(JSON.stringify(out.agentsHidden)).not.toContain("INSTRUCTIONS");
        expect(JSON.stringify(out.agentsHidden)).not.toContain("Bearer");
        expect(JSON.stringify(out.agentsHidden)).not.toContain("permissions");
        expect(JSON.stringify(out.agentsHidden)).not.toContain("request");
        expect(agentCalls).toEqual([{ location: { directory: dir } }]);

        const cap = (host as any).server.capabilities.get("sess-opencode");
        const callOpenCode = (tool: string, args: unknown) =>
          (host as any).handleProxiedCall(cap, { server: "opencode", tool, args }, Date.now() + 10_000);
        const expectTypeError = async (tool: string, args: unknown, message: RegExp) => {
          const error = await callOpenCode(tool, args).then(() => undefined, (cause: unknown) => cause);
          expect(error).toBeInstanceOf(TypeError);
          expect((error as Error).message).toMatch(message);
        };

        modelDefaultData = null;
        await expect(callOpenCode("model_default", {})).resolves.toEqual({ model: null });
        vcsBaseData = null;
        await expect(callOpenCode("vcs", { action: "base" })).resolves.toEqual({ base: null });

        await expectTypeError("model_default", { extra: true }, /Unknown model_default argument: extra/);
        await expectTypeError("vcs", {}, /action must be one of/);
        await expectTypeError("vcs", { action: "bogus" }, /action must be one of/);
        await expectTypeError("vcs", { action: 5 }, /action must be one of/);
        await expectTypeError("vcs", "bad", /vcs input must be an object/);
        await expectTypeError("vcs", { action: "get", extra: true }, /Unknown vcs argument: extra/);
        await expectTypeError("vcs", { action: "base", extra: true }, /Unknown vcs argument: extra/);
        await expectTypeError("vcs", { action: "status", extra: true }, /Unknown vcs argument: extra/);
        await expectTypeError("vcs", { action: "get", mode: "working" }, /Unknown vcs argument: mode/);
        await expectTypeError("vcs", { action: "branches", search: 5 }, /search must be a string/);
        await expectTypeError("vcs", { action: "branches", limit: 501 }, /limit must be an integer between 1 and 500/);
        await expectTypeError("vcs", { action: "branches", limit: 1.5 }, /limit must be an integer between 1 and 500/);
        await expectTypeError("vcs", { action: "branches", mode: "working" }, /Unknown vcs argument: mode/);
        await expectTypeError("vcs", { action: "diff", mode: "bogus" }, /mode must be one of/);
        await expectTypeError("vcs", { action: "diff", mode: 5 }, /mode must be one of/);
        await expectTypeError("vcs", { action: "diff", base: 5 }, /base must be a string/);
        await expectTypeError("vcs", { action: "diff", context: 21 }, /context must be an integer between 0 and 20/);
        await expectTypeError("vcs", { action: "diff", context: 1.5 }, /context must be an integer between 0 and 20/);
        await expectTypeError("vcs", { action: "diff", untracked: "all" }, /untracked must be "files" or "folders"/);
        await expectTypeError("vcs", { action: "diff", search: "x" }, /Unknown vcs argument: search/);
        await expectTypeError("references", { includeHidden: "yes" }, /includeHidden must be a boolean/);
        await expectTypeError("skills", { extra: true }, /Unknown skills argument: extra/);
        await expectTypeError("agents", { includeHidden: 1 }, /includeHidden must be a boolean/);
      }, { cwd: root, ctx });
    });
  }, 20_000);
});

propTest(
  "parseClampedTimeoutMs returns undefined for invalid values and clamps positive numbers to [1000, CODE_MODE_TIMEOUT_MS]",
  property(
    gen.oneOf(
      gen.int({ min: -50, max: 200_000 }),
      gen.constantFrom(0, 0.5, 999, 1_000, 1_000.9, CODE_MODE_TIMEOUT_MS, CODE_MODE_TIMEOUT_MS + 1, NaN, Infinity, -Infinity, null, undefined, "5000", {}),
    ),
    (raw) => {
      const result = parseClampedTimeoutMs(raw);
      if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
        expect(result).toBeUndefined();
      } else {
        expect(result).toBe(Math.min(CODE_MODE_TIMEOUT_MS, Math.max(1_000, Math.floor(raw))));
        expect(result!).toBeGreaterThanOrEqual(1_000);
        expect(result!).toBeLessThanOrEqual(CODE_MODE_TIMEOUT_MS);
        expect(Number.isInteger(result!)).toBe(true);
      }
    },
  )
    .example([0])
    .example([-1])
    .example([500])
    .example([CODE_MODE_TIMEOUT_MS + 5000])
    .example([NaN])
    .example(["5000"]),
);

const RESERVED_MCP_NAMES_LOWER = new Set([
  "code",
  "opencode",
  "opencode-code-mode",
  "opencode-skill",
  "opencode-subagent",
  "opencode-delegate",
  "opencode-worktree",
]);

const mcpNamePoolGen = gen.constantFrom(
  "alpha",
  "beta",
  "gamma",
  "code",
  "CODE",
  "opencode",
  "OpenCode-Skill",
  "OPENCODE-WORKTREE",
  "opencode-subagent",
  "opencode-delegate",
  "opencode-code-mode",
);

const mcpConfigSpecGen = gen.record({
  name: mcpNamePoolGen,
  kind: gen.constantFrom("local", "local_invalid", "remote_https", "remote_http", "remote_file", "remote_ftp", "remote_bad_url"),
  disabled: gen.constantFrom(true, false),
  codemodeFalse: gen.constantFrom(true, false),
  oauth: gen.constantFrom(true, false),
  startupTimeout: gen.oneOf(gen.constant(undefined), gen.constantFrom(-1, 500, 5_000, 300_000)),
});

propTest(
  "resolveCodeModeMcpTargets and buildForwardedMcpServers enforce reserved names, codemode:false, URL protocols, and deny-overrides-allow",
  property(
    gen.record({
      specs: gen.array(mcpConfigSpecGen, { minLength: 0, maxLength: 6 }),
      allow: gen.array(mcpNamePoolGen, { minLength: 0, maxLength: 5 }),
      deny: gen.array(mcpNamePoolGen, { minLength: 0, maxLength: 3 }),
      enabled: gen.constantFrom(true, false),
    }),
    ({ specs, allow, deny, enabled }) => {
      const entries: Array<readonly [string, any]> = specs.map((spec) => {
        if (spec.kind === "local") {
          return [
            spec.name,
            {
              type: "local",
              command: ["node", `${spec.name}.js`],
              ...(spec.disabled ? { disabled: true } : {}),
              ...(spec.codemodeFalse ? { codemode: false } : {}),
              ...(spec.startupTimeout !== undefined ? { timeout: { startup: spec.startupTimeout } } : {}),
            },
          ];
        }
        if (spec.kind === "local_invalid") {
          return [spec.name, { type: "local", command: [] }];
        }
        const urlMap = {
          remote_https: "https://mcp.example.com/rpc",
          remote_http: "http://127.0.0.1:8787/mcp",
          remote_file: "file:///etc/passwd",
          remote_ftp: "ftp://example.com/mcp",
          remote_bad_url: "not a valid url",
        } as const;
        return [
          spec.name,
          {
            type: "remote",
            url: urlMap[spec.kind],
            ...(spec.disabled ? { disabled: true } : {}),
            ...(spec.codemodeFalse ? { codemode: false } : {}),
            ...(spec.oauth ? { oauth: true } : {}),
          },
        ];
      });

      const allowSet = new Set(allow);
      const denySet = new Set(deny);

      const proxied = resolveCodeModeMcpTargets(entries, { enabled, mcpAllow: allow, mcpDeny: deny });
      if (!enabled) {
        expect(proxied).toEqual([]);
      } else {
        const allowAll = allow.length === 0;
        for (const target of proxied) {
          expect(RESERVED_MCP_NAMES_LOWER.has(target.name.toLowerCase())).toBe(false);
          expect(allowAll || allowSet.has(target.name)).toBe(true);
          expect(denySet.has(target.name)).toBe(false);
          if (target.type === "stdio") {
            if (target.startupTimeoutMs !== undefined) {
              expect(target.startupTimeoutMs).toBeGreaterThanOrEqual(1_000);
              expect(target.startupTimeoutMs).toBeLessThanOrEqual(CODE_MODE_TIMEOUT_MS);
            }
          } else if (target.type === "remote") {
            const proto = new URL(target.url).protocol;
            expect(proto === "http:" || proto === "https:").toBe(true);
          }
        }
        const expectedProxiedSpecs = specs.filter(
          (s) =>
            (s.kind === "local" || s.kind === "remote_https" || s.kind === "remote_http") &&
            !s.disabled &&
            !s.codemodeFalse &&
            !RESERVED_MCP_NAMES_LOWER.has(s.name.toLowerCase()) &&
            (allowAll || allowSet.has(s.name)) &&
            !denySet.has(s.name),
        );
        expectedProxiedSpecs.sort((a, b) => a.name.localeCompare(b.name));
        expect(proxied.map((t) => t.name)).toEqual(expectedProxiedSpecs.map((s) => s.name));
        expectedProxiedSpecs.forEach((spec, index) => {
          const target = proxied[index];
          if (spec.kind === "local") {
            expect(target.type).toBe("stdio");
          } else {
            expect(target.type).toBe("remote");
            if (target.type === "remote") expect(target.oauth).toBe(spec.oauth);
          }
        });
      }

      const forwarded = buildForwardedMcpServers(entries, { enabled, allow, deny });
      expect(forwarded.servers.map((s) => s.name)).toEqual(forwarded.names);
      if (!enabled || allow.length === 0) {
        expect(forwarded.servers).toEqual([]);
      } else {
        for (const server of forwarded.servers) {
          expect(RESERVED_MCP_NAMES_LOWER.has(server.name.toLowerCase())).toBe(false);
          expect(allowSet.has(server.name)).toBe(true);
          expect(denySet.has(server.name)).toBe(false);
          if (server.type === "http") {
            const proto = new URL(server.url).protocol;
            expect(proto === "http:" || proto === "https:").toBe(true);
          }
        }
        const expectedForwardedNames = specs
          .filter(
            (s) =>
              !s.disabled &&
              !RESERVED_MCP_NAMES_LOWER.has(s.name.toLowerCase()) &&
              allowSet.has(s.name) &&
              !denySet.has(s.name) &&
              (s.kind === "local" || ((s.kind === "remote_https" || s.kind === "remote_http") && !s.oauth)),
          )
          .map((s) => s.name);
        expect(forwarded.names).toEqual(expectedForwardedNames.sort((a, b) => a.localeCompare(b)));
      }
    },
  ).example([
    {
      specs: [
        { name: "OpenCode-Skill", kind: "local", disabled: false, codemodeFalse: false, oauth: false, startupTimeout: 500 },
        { name: "alpha", kind: "local", disabled: false, codemodeFalse: true, oauth: false, startupTimeout: 5000 },
        { name: "beta", kind: "local", disabled: false, codemodeFalse: false, oauth: false, startupTimeout: 300_000 },
        { name: "gamma", kind: "remote_file", disabled: false, codemodeFalse: false, oauth: false, startupTimeout: undefined },
      ],
      allow: ["OpenCode-Skill", "alpha", "beta", "gamma"],
      deny: ["beta"],
      enabled: true,
    },
  ]),
);

const pbtCmOutputCaseGen = gen.record({
  variant: gen.constantFrom(
    "error",
    "resultString",
    "resultObject",
    "resultNull",
    "fallbackString",
    "fallbackObject",
    "hugeResult",
  ),
  isError: gen.bool(),
  kind: gen.constantFrom("", "CodeModeError"),
  lines: gen.constantFrom(0, 1, 3),
  withLogs: gen.bool(),
  logsTruncated: gen.bool(),
  withLocation: gen.bool(),
  withSuggestions: gen.bool(),
  secret: gen
    .string({ charset: "alphanumeric", minLength: 12, maxLength: 16 })
    .map((token) => ({ token, raw: `ghp_${token}` })),
});

propTest(
  "formatCodeModeToolOutput formats structured results/errors, scrubs secrets, and caps output length",
  property(pbtCmOutputCaseGen, (c) => {
    const logsField = c.withLogs
      ? { logs: [`log ${c.secret.raw}`, "second"], ...(c.logsTruncated ? { logsTruncated: true } : {}) }
      : {};
    let raw: unknown;
    let isError = c.isError;
    if (c.variant === "error") {
      raw = {
        error: `boom ${c.secret.raw}`,
        kind: c.kind,
        ...(c.withLocation ? { location: { line: 3, column: 4 } } : {}),
        ...(c.withSuggestions ? { suggestions: ["read", "  ", "grep"] } : {}),
        ...(c.lines > 0
          ? { completedCalls: Array.from({ length: c.lines }, () => ({ tool: "read", status: "completed", durationMs: 12 })) }
          : {}),
        ...logsField,
      };
    } else if (c.variant === "resultString") {
      raw = { result: `value ${c.secret.raw}`, ...logsField };
      isError = false;
    } else if (c.variant === "resultObject") {
      raw = { result: { nested: `obj ${c.secret.raw}`, n: 42 }, ...logsField };
      isError = false;
    } else if (c.variant === "resultNull") {
      raw = { result: null, ...logsField };
      isError = false;
    } else if (c.variant === "fallbackString") {
      raw = `raw ${c.secret.raw}`;
      isError = false;
    } else if (c.variant === "fallbackObject") {
      raw = { other: `val ${c.secret.raw}` };
      isError = false;
    } else {
      raw = { result: `value ${c.secret.raw} ${"x".repeat(70_000)}` };
      isError = false;
    }

    const out = formatCodeModeToolOutput(raw, isError);
    expect(typeof out).toBe("string");
    expect(out.length).toBeLessThanOrEqual(65_536);
    expect(out).not.toContain(c.secret.token);
    expect(out).not.toContain(c.secret.raw);
    if (!(c.variant === "resultNull" && !c.withLogs)) expect(out).toContain("[REDACTED]");

    const logVariants = ["error", "resultString", "resultObject", "resultNull"];
    if (logVariants.includes(c.variant)) {
      if (c.withLogs) {
        expect(out).toContain("Logs:\n");
        if (c.logsTruncated) expect(out).toContain("...[logs truncated]");
        else expect(out).not.toContain("...[logs truncated]");
      } else {
        expect(out).not.toContain("Logs:\n");
      }
    }

    if (c.variant === "error") {
      if (c.kind) expect(out.startsWith(`[${c.kind}] boom`)).toBe(true);
      else expect(out.startsWith("boom")).toBe(true);
      if (c.withLocation) expect(out).toContain("(line 3, col 4)");
      else expect(out).not.toContain("(line ");
      if (c.withSuggestions) expect(out).toContain("Suggestions: read, grep");
      else expect(out).not.toContain("Suggestions:");
      if (c.lines > 0) {
        expect(out).toContain("Completed calls:\n- read (completed, 12ms)");
      } else {
        expect(out).not.toContain("Completed calls:");
      }
    } else if (c.variant === "resultString") {
      expect(out).toContain("value");
    } else if (c.variant === "resultObject") {
      expect(out).toContain('"nested"');
      expect(out).toContain("42");
    } else if (c.variant === "resultNull") {
      if (!c.withLogs) expect(out).toBe("null");
    } else if (c.variant === "fallbackString") {
      expect(out.startsWith("raw ")).toBe(true);
    } else if (c.variant === "fallbackObject") {
      expect(out).toContain('"other"');
      expect(out).toContain("val");
    } else {
      expect(out.length).toBe(65_536);
      expect(out).toMatch(/\n\.\.\.\[truncated \d+ chars at 65536-char limit\]\.\.\.\n/);
      expect(out.startsWith("value ")).toBe(true);
      expect(out.endsWith("x".repeat(32))).toBe(true);
    }
  }),
);

// --- PBT: mcp-http loopback / bearer security validators ---

const pbtLoopbackPortGen = gen.oneOf(
  gen.constant(""),
  gen.int({ min: 0, max: 65_535 }).map((port) => String(port)),
  gen.constantFrom("0", "80", "443", "65535", "99999"),
);

const pbtValidLoopbackHostGen = gen
  .tuple(
    gen.constantFrom("127.0.0.1", "localhost", "LOCALHOST", "LocalHost", "::1", "[::1]"),
    pbtLoopbackPortGen,
    gen.bool(),
  )
  .map(([base, port, padded]) => {
    const suffix = base === "::1" || port === "" ? "" : `:${port}`;
    const host = `${base}${suffix}`;
    return padded ? `  ${host} ` : host;
  });

propTest(
  "isLoopbackHostHeader accepts valid loopback hosts with case, padding, and numeric ports",
  property(pbtValidLoopbackHostGen, (host) => {
    expect(isLoopbackHostHeader(host)).toBe(true);
  }).example(["127.0.0.1:8080"]).example(["[::1]:443"]).example([" LOCALHOST "]).example(["::1"]),
);

const pbtInvalidLoopbackHostGen = gen.oneOf(
  gen.constantFrom(
    undefined, "", "   ", "evil.com", "127.0.0.2", "192.168.1.1", "10.0.0.1",
    "localhost.evil.com", "127.0.0.1.evil.com", "evil127.0.0.1", "127.0.0.1@evil.com", "localhost@evil.com",
    "127.0.0.1:80:90", "::2", "[::2]", "[::1]:80x", "[::1]x",
  ),
  gen
    .tuple(gen.constantFrom("evil.com", "example.com", "127.0.0.2", "localhost.evil.com"), pbtLoopbackPortGen)
    .map(([host, port]) => (port === "" ? host : `${host}:${port}`)),
  gen
    .tuple(gen.constantFrom("127.0.0.1", "localhost", "[::1]"), gen.constantFrom("abc", "80x", "", "-1", "8 0", "80.5"))
    .map(([host, port]) => `${host}:${port}`),
);

propTest(
  "isLoopbackHostHeader rejects non-loopback, spoofed, and malformed ports",
  property(pbtInvalidLoopbackHostGen, (host) => {
    expect(isLoopbackHostHeader(host)).toBe(false);
  }).example(["evil.com"]).example(["127.0.0.1:abc"]).example(["[::1]:"]).example([undefined]),
);

const pbtValidLoopbackOriginGen = gen
  .record({
    scheme: gen.constantFrom("http", "https"),
    host: gen.constantFrom("127.0.0.1", "localhost", "LOCALHOST", "[::1]"),
    port: gen.oneOf(gen.constant(""), gen.int({ min: 0, max: 65_535 }).map((value) => `:${value}`)),
    suffix: gen.constantFrom("", "/", "/mcp", "/mcp?session=1"),
  })
  .map(({ scheme, host, port, suffix }) => `${scheme}://${host}${port}${suffix}`);

propTest(
  "isAllowedLoopbackOrigin accepts http/https loopback origins and empty origins",
  property(gen.oneOf(pbtValidLoopbackOriginGen, gen.constantFrom(undefined, "", "   ")), (origin) => {
    expect(isAllowedLoopbackOrigin(origin)).toBe(true);
  }).example(["http://127.0.0.1:8080/mcp"]).example(["https://[::1]"]).example([undefined]),
);

const pbtInvalidLoopbackOriginGen = gen.oneOf(
  gen.constantFrom(
    "http://evil.com", "https://evil.com:8443/mcp", "http://127.0.0.1.evil.com", "http://localhost.evil.com",
    "http://127.0.0.1@evil.com", "http://evil.com@evil.com", "ftp://127.0.0.1", "file://127.0.0.1/etc/passwd",
    "ws://localhost", "http://[::2]", "http://192.168.0.1", "not a url",
    "://127.0.0.1", "http://", "//127.0.0.1/mcp", "127.0.0.1:8080",
  ),
  gen
    .tuple(gen.constantFrom("http", "https", "ftp"), gen.constantFrom("evil.com", "192.168.1.1", "example.com"))
    .map(([scheme, host]) => `${scheme}://${host}:8080/mcp`),
);

propTest(
  "isAllowedLoopbackOrigin rejects non-loopback hosts, non-http schemes, spoofed userinfo, and malformed origins",
  property(pbtInvalidLoopbackOriginGen, (origin) => {
    expect(isAllowedLoopbackOrigin(origin)).toBe(false);
  }).example(["http://evil.com"]).example(["http://127.0.0.1@evil.com"]).example(["ftp://localhost"]),
);

const pbtBearerCaseGen = gen.record({
  token: gen.string({ charset: "alphanumeric", minLength: 1, maxLength: 12 }),
  variant: gen.constantFrom(
    "correct", "wrong-token", "wrong-case-scheme", "double-space", "trailing-space",
    "no-space", "missing-scheme", "empty-token", "non-string",
  ),
});

propTest(
  "verifyBearerAuthorization accepts only an exact Bearer token matching the SHA-256 hash",
  property(pbtBearerCaseGen, ({ token, variant }) => {
    const expectedHash = sha256(token);
    let header: unknown;
    switch (variant) {
      case "correct":
        header = `Bearer ${token}`;
        break;
      case "wrong-token":
        header = `Bearer ${token}x`;
        break;
      case "wrong-case-scheme":
        header = `bearer ${token}`;
        break;
      case "double-space":
        header = `Bearer  ${token}`;
        break;
      case "trailing-space":
        header = `Bearer ${token} `;
        break;
      case "no-space":
        header = `Bearer${token}`;
        break;
      case "missing-scheme":
        header = token;
        break;
      case "empty-token":
        header = "Bearer ";
        break;
      default:
        header = [undefined, null, 123, true, {}][token.length % 5];
        break;
    }
    expect(verifyBearerAuthorization(header, expectedHash)).toBe(variant === "correct");
    if (variant === "correct") {
      expect(verifyBearerAuthorization(header, sha256(`${token}y`))).toBe(false);
    }
  }).example([{ token: "abc123", variant: "correct" }]).example([{ token: "abc123", variant: "wrong-case-scheme" }]).example([{ token: "abc123", variant: "empty-token" }]),
);

const formatLoopbackError = (err: unknown): string => (err instanceof Error ? err.message : String(err));

describe("LoopbackMcpHttpServer in-flight request cancellation", () => {
  test("notifications/cancelled aborts only the matching in-flight request immediately", async () => {
    const signals = new Map<string, AbortSignal>();
    let releaseSibling: (() => void) | undefined;
    const server = new LoopbackMcpHttpServer<McpSessionCapability>({
      label: "cancel-test", formatError: formatLoopbackError,
      onRpc: async (_cap, message, signal) => {
        const id = String(message.id);
        signals.set(id, signal);
        if (id === "1") {
          await new Promise<void>((resolve) => {
            if (signal.aborted) return resolve();
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
          return { id, aborted: signal.aborted };
        }
        await new Promise<void>((resolve) => { releaseSibling = resolve; });
        return { id, aborted: signal.aborted };
      },
    });
    try {
      const issued = await server.issueSessionServer({
        sessionID: "s1",
        serverName: "cancel-test",
        create: (base) => base,
      });
      expect(issued).toBeDefined();
      const url = issued!.url;
      const auth = issued!.headers?.[0]?.value ?? "";
      const post = (body: unknown) => postJsonRpc(url, { auth, body });
      const req1 = post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
      const req2 = post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      const startDeadline = Date.now() + 2_000;
      while (signals.size < 2 && Date.now() < startDeadline) await sleep(5);
      expect(signals.size).toBe(2);
      expect(signals.get("1")!.aborted).toBe(false);
      expect(signals.get("2")!.aborted).toBe(false);

      const cancelled = await post({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
      expect(cancelled.status).toBe(202);

      const firstOutcome = await Promise.race([
        req1.then((res) => res.body, () => "err"),
        sleep(1_000).then(() => "timeout"),
      ]);
      expect(firstOutcome).not.toBe("timeout");
      expect(firstOutcome).toEqual({ jsonrpc: "2.0", id: 1, result: { id: "1", aborted: true } });
      expect(signals.get("1")!.aborted).toBe(true);
      expect(signals.get("2")!.aborted).toBe(false);

      const siblingStillPending = await Promise.race([
        req2.then(() => "settled"),
        sleep(50).then(() => "pending"),
      ]);
      expect(siblingStillPending).toBe("pending");
      releaseSibling?.();
      const secondBody = (await req2).body;
      expect(secondBody).toEqual({ jsonrpc: "2.0", id: 2, result: { id: "2", aborted: false } });
      expect(signals.get("2")!.aborted).toBe(false);
    } finally {
      await server.dispose().catch(() => {});
    }
  });

  test("revokeSession and DELETE /mcp/:sessionID abort matching session requests without affecting sibling sessions", async () => {
    const signals = new Map<string, AbortSignal>();
    const release = new Map<string, () => void>();
    const server = new LoopbackMcpHttpServer<McpSessionCapability>({
      label: "revoke-delete-test", formatError: formatLoopbackError,
      onRpc: async (cap, message, signal) => {
        const key = `${cap.sessionID}:${String(message.id)}`;
        signals.set(key, signal);
        await new Promise<void>((resolve) => {
          release.set(key, resolve);
          if (signal.aborted) return resolve();
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { key, aborted: signal.aborted };
      },
    });
    try {
      const s1 = await server.issueSessionServer({ sessionID: "s1", serverName: "revoke-delete-test", create: (base) => base });
      const s2 = await server.issueSessionServer({ sessionID: "s2", serverName: "revoke-delete-test", create: (base) => base });
      const s1Auth = s1!.headers?.[0]?.value ?? "";
      const s2Auth = s2!.headers?.[0]?.value ?? "";
      const post = (url: string, auth: string, id: number) => postJsonRpc(url, { auth, id, method: "tools/list", params: {} });

      const r1 = post(s1!.url, s1Auth, 1);
      const r2 = post(s2!.url, s2Auth, 1);
      const waitDeadline = Date.now() + 2_000;
      while (signals.size < 2 && Date.now() < waitDeadline) await sleep(5);
      expect(signals.size).toBe(2);

      const getRes = await fetch(s1!.url, { method: "GET", headers: { Authorization: s1Auth } });
      expect(getRes.status).toBe(405);
      expect(await getRes.json()).toEqual({ error: "Method not allowed" });

      const delRes = await fetch(s1!.url, { method: "DELETE", headers: { Authorization: s1Auth } });
      expect(delRes.status).toBe(200);
      expect(await delRes.json()).toEqual({});
      expect(server.capabilities.has("s1")).toBe(false);
      expect(signals.get("s1:1")!.aborted).toBe(true);
      expect(signals.get("s2:1")!.aborted).toBe(false);
      await r1;

      const s1Reissued = await server.issueSessionServer({ sessionID: "s1", serverName: "revoke-delete-test", create: (base) => base });
      const s1ReAuth = s1Reissued!.headers?.[0]?.value ?? "";
      const r1b = post(s1Reissued!.url, s1ReAuth, 2);
      const wait2 = Date.now() + 2_000;
      while (!signals.has("s1:2") && Date.now() < wait2) await sleep(5);
      expect(server.revokeSession("s1")).toBe(true);
      expect(signals.get("s1:2")!.aborted).toBe(true);
      expect(signals.get("s2:1")!.aborted).toBe(false);
      await r1b;

      release.get("s2:1")?.();
      expect((await r2).body).toEqual({ jsonrpc: "2.0", id: 1, result: { key: "s2:1", aborted: false } });
    } finally {
      for (const fn of release.values()) fn();
      await server.dispose().catch(() => {});
    }
  });

  test("notifications/cancelled disambiguates numeric and string request IDs and cancels all concurrent duplicate IDs", async () => {
    const signals: Array<{ key: string; signal: AbortSignal; resolve: () => void }> = [];
    const server = new LoopbackMcpHttpServer<McpSessionCapability>({
      label: "id-disambiguation-test", formatError: formatLoopbackError,
      onRpc: async (_cap, message, signal) => {
        const key = `${typeof message.id}:${String(message.id)}#${signals.length + 1}`;
        await new Promise<void>((resolve) => {
          signals.push({ key, signal, resolve });
          if (signal.aborted) return resolve();
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { key, aborted: signal.aborted };
      },
    });
    try {
      const s1 = await server.issueSessionServer({ sessionID: "s1", serverName: "id-disambiguation-test", create: (base) => base });
      const auth = s1!.headers?.[0]?.value ?? "";
      const post = (body: unknown) => postJsonRpc(s1!.url, { auth, body });

      const numReq1 = post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
      const numReq2 = post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
      const strReq = post({ jsonrpc: "2.0", id: "1", method: "tools/list", params: {} });
      const d1 = Date.now() + 2_000;
      while (signals.length < 3 && Date.now() < d1) await sleep(5);
      const numSigs = signals.filter((s) => s.key.startsWith("number:1#"));
      const strSig = signals.find((s) => s.key.startsWith("string:1#"))!;
      expect(numSigs).toHaveLength(2);
      expect(numSigs[0]!.signal.aborted).toBe(false);
      expect(numSigs[1]!.signal.aborted).toBe(false);
      expect(strSig.signal.aborted).toBe(false);

      const cancelNum = await post({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
      expect(cancelNum.status).toBe(202);
      expect(numSigs[0]!.signal.aborted).toBe(true);
      expect(numSigs[1]!.signal.aborted).toBe(true);
      expect(strSig.signal.aborted).toBe(false);
      await Promise.all([numReq1, numReq2]);

      const cancelStr = await post({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "1" } });
      expect(cancelStr.status).toBe(202);
      expect(strSig.signal.aborted).toBe(true);
      await strReq;
    } finally {
      for (const s of signals) s.resolve();
      await server.dispose().catch(() => {});
    }
  });
});

describe("LoopbackMcpHttpServer post-body capability re-verification (B36)", () => {
  const cases = [
    { dispatch: "onRpc", change: "revoke", label: "onRpc after revocation during body streaming" },
    { dispatch: "onRpc", change: "rotate", label: "onRpc after token rotation during body streaming" },
    { dispatch: "cancelled", change: "revoke", label: "notifications/cancelled after revocation during body streaming" },
    { dispatch: "cancelled", change: "rotate", label: "notifications/cancelled after token rotation during body streaming" },
  ] as const;

  test.each(cases)("B36 rejects $label with 401 and does not dispatch", async ({ dispatch, change }) => {
    const rpcCalls: Array<{ readonly method: string; readonly id: unknown }> = [];
    let inFlightSignal: AbortSignal | undefined;
    let releaseInFlight: (() => void) | undefined;
    const server = new LoopbackMcpHttpServer<McpSessionCapability>({
      label: `b36-${dispatch}-${change}`, formatError: formatLoopbackError,
      onRpc: async (_cap, message, signal) => {
        rpcCalls.push({ method: String(message.method), id: message.id });
        if (message.method === "tools/list" && message.id === 1) {
          inFlightSignal = signal;
          await new Promise<void>((resolve) => {
            releaseInFlight = resolve;
            if (signal.aborted) resolve();
            else signal.addEventListener("abort", () => resolve(), { once: true });
          });
          return { aborted: signal.aborted };
        }
        return { tools: [] };
      },
    });
    let targetFetch: ReturnType<typeof postJsonRpc> | undefined;
    try {
      const issued = await server.issueSessionServer({ sessionID: "s1", serverName: "b36", create: (base) => base });
      expect(issued).toBeDefined();
      const url = issued!.url;
      const auth = issued!.headers?.[0]?.value ?? "";
      const oldToken = server.capabilities.get("s1")!.token;

      if (dispatch === "cancelled") {
        targetFetch = postJsonRpc(url, { auth, body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} } });
        const startDeadline = Date.now() + 2_000;
        while (!inFlightSignal && Date.now() < startDeadline) await sleep(5);
        expect(inFlightSignal).toBeDefined();
        expect(inFlightSignal!.aborted).toBe(false);
      }

      let markBodyStreaming!: () => void;
      const bodyStreaming = new Promise<void>((resolve) => { markBodyStreaming = resolve; });
      (server as unknown as { readonly server: http.Server }).server.once("request", () => markBodyStreaming());

      const body = JSON.stringify(dispatch === "onRpc" ? { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} } : { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });

      let clientReq!: http.ClientRequest;
      const responsePromise = new Promise<{ status: number; payload: any }>((resolve, reject) => {
        clientReq = http.request(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: auth, "Transfer-Encoding": "chunked" },
        }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let payload: any = text;
            try { payload = JSON.parse(text); } catch {}
            resolve({ status: res.statusCode ?? 0, payload });
          });
        });
        clientReq.on("error", reject);
        clientReq.flushHeaders();
      });

      await bodyStreaming;
      if (change === "revoke") {
        expect(server.revokeSession("s1")).toBe(true);
      } else {
        const rotated = await server.issueCapability({ sessionID: "s1", canReuse: () => false, create: (base) => base });
        expect(rotated.token).not.toBe(oldToken);
      }
      clientReq.write(body);
      clientReq.end();

      const response = await responsePromise;
      expect(response.status).toBe(401);
      expect(response.payload).toEqual({ error: "Unauthorized" });
      if (dispatch === "onRpc") {
        expect(rpcCalls).toHaveLength(0);
      } else {
        const targetAborted = change === "revoke";
        expect(rpcCalls).toHaveLength(1);
        expect(inFlightSignal!.aborted).toBe(targetAborted);
        releaseInFlight?.();
        const targetRes = await targetFetch!;
        expect(targetRes.status).toBe(200);
        expect(targetRes.body).toEqual({ jsonrpc: "2.0", id: 1, result: { aborted: targetAborted } });
      }
    } finally {
      releaseInFlight?.();
      await targetFetch?.catch(() => undefined);
      await server.dispose().catch(() => {});
    }
  });
});

describe("summarizeProcessStderr", () => {
  test("returns the Error line for a multiline Node.js module-not-found failure", () => {
    const stderr = [
      "Error [ERR_MODULE_NOT_FOUND]: Cannot find module 'file:///missing/runtime/model.js' imported from file:///worker/index.js",
      "    at finalizeResolution (node:internal/modules/esm/resolve:271:11)",
      "    at moduleResolve (node:internal/modules/esm/resolve:861:10)",
      "{",
      "  code: 'ERR_MODULE_NOT_FOUND',",
      "  url: 'file:///missing/runtime/model.js'",
      "}",
      "Node.js v26.15.1",
    ].join("\n");
    expect(summarizeProcessStderr(stderr)).toBe(
      "Error [ERR_MODULE_NOT_FOUND]: Cannot find module 'file:///missing/runtime/model.js' imported from file:///worker/index.js",
    );
  });

  test("returns the SyntaxError line ahead of caret, stack, and version lines", () => {
    const stderr = [
      "SyntaxError: Unexpected token ';'",
      ";",
      "^",
      "    at compileSourceTextModule (node:internal/modules/esm/utils:346:16)",
      "Node.js v26.15.1",
    ].join("\n");
    expect(summarizeProcessStderr(stderr)).toBe("SyntaxError: Unexpected token ';'");
  });

  test("returns a plain single-line message verbatim", () => {
    expect(
      summarizeProcessStderr("opencode-agy-client Code Mode worker requires an absolute OPENCODE_AGY_CLIENT_WORKSPACE_ROOT"),
    ).toBe("opencode-agy-client Code Mode worker requires an absolute OPENCODE_AGY_CLIENT_WORKSPACE_ROOT");
  });

  test("skips the trailing Node.js version line for a plain message", () => {
    const stderr = [
      "opencode-agy-client Code Mode worker requires an absolute OPENCODE_AGY_CLIENT_WORKSPACE_ROOT",
      "Node.js v26.15.1",
    ].join("\n");
    expect(summarizeProcessStderr(stderr)).toBe(
      "opencode-agy-client Code Mode worker requires an absolute OPENCODE_AGY_CLIENT_WORKSPACE_ROOT",
    );
  });

  test("returns an empty string for empty and whitespace-only stderr", () => {
    expect(summarizeProcessStderr("")).toBe("");
    expect(summarizeProcessStderr("  \n\t\n   ")).toBe("");
  });

  test("scrubs extra secrets and built-in secret patterns", () => {
    const extraSecret = "s3cr3t-value-123";
    const builtInSecret = ["sk-", "ant-", "x".repeat(24)].join("");
    const summarized = summarizeProcessStderr(`Error: failed with ${extraSecret} and ${builtInSecret}`, [extraSecret]);
    expect(summarized).not.toContain(extraSecret);
    expect(summarized).not.toContain(builtInSecret);
    expect(summarized).toBe("Error: failed with [REDACTED] and [REDACTED]");
  });

  test("caps an over-500-char Error line at 500 chars ending with ...", () => {
    const summarized = summarizeProcessStderr(`Error: ${"x".repeat(600)}`);
    expect(summarized.length).toBe(500);
    expect(summarized.endsWith("...")).toBe(true);
    expect(summarized.startsWith("Error: ")).toBe(true);
  });
});

describe("Bugs 2, 4, and 6 regressions", () => {
  test("Bug 2: registered stdio MCP target probes tools/list once for read-only subagent sessions, deduplicates concurrent probes, closes probe process, and skips probing for non-read-only sessions", async () => {
    await withTempDir("agy-cm-bug2-probe-", async (root) => {
      const spawnCountFile = path.join(root, "spawns.txt");
      const probeScript = path.join(root, "memory-mcp.cjs");
      fs.writeFileSync(probeScript, stdioMcpServerScript({
        name: "opencode-memory",
        prelude: `const fs = require("node:fs"); fs.appendFileSync(${JSON.stringify(spawnCountFile)}, "1\\n");`,
        handlerBody: String.raw`
if (msg.method === "tools/list") {
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools } }) + "\n");
  }, 30);
  return;
}`.trim(),
        tools: [
          { name: "memory_query", description: "Query memory", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
          { name: "memory_tools", description: "Inspect memory tools", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
          { name: "memory_mutate", description: "Mutate memory", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: false } },
          { name: "memory_misc", description: "Unannotated non-read-only", inputSchema: { type: "object", properties: {} } },
        ],
      }), "utf8");
      const countSpawns = () =>
        fs.existsSync(spawnCountFile) ? fs.readFileSync(spawnCountFile, "utf8").trim().split(/\r?\n/).filter(Boolean).length : 0;
      const executed: string[] = [];
      const registeredTools = ["memory_query", "memory_tools", "memory_mutate", "memory_misc"].map((name) =>
        makeOpenCodeTool(name, {
          id: `opencode_memory_${name}`,
          options: { namespace: "opencode-memory" },
          execute: async () => { executed.push(name); return { output: { ok: true, name } }; },
        }),
      );
      const entries: Array<readonly [string, any]> = [
        ["opencode-memory", { type: "local", command: [process.execPath, probeScript] }],
      ];
      await withHost(async (host) => {
        const rwServer = await host.buildMcpServer("s-rw", root);
        const roServer = await host.buildMcpServer("s-ro", root);
        expect(rwServer).toBeDefined();
        expect(roServer).toBeDefined();

        const rwRes = await executeRpcOk(rwServer!, 'const items = await search({ server: "opencode-memory" }); return items.map((i) => i.tool);');
        expect(rwRes).toEqual([
          "memory_misc",
          "memory_mutate",
          "memory_query",
          "memory_tools",
        ]);
        await sleep(50);
        expect(countSpawns()).toBe(0);

        const searchCode = 'const items = await search({ server: "opencode-memory" }); return items.map((i) => i.tool);';
        const [roSearch1, roSearch2] = await Promise.all([
          executeRpc(roServer!, searchCode),
          executeRpc(roServer!, searchCode),
        ]);
        expect(roSearch1.result.isError).not.toBe(true);
        expect(roSearch2.result.isError).not.toBe(true);
        expect(JSON.parse(roSearch1.result.content[0].text).result).toEqual(["memory_query", "memory_tools"]);
        expect(JSON.parse(roSearch2.result.content[0].text).result).toEqual(["memory_query", "memory_tools"]);
        expect(countSpawns()).toBe(1);
        expect(host.getDiagnostics().connectedMcps).toEqual([]);

        const roCall = await executeRpcOk(roServer!, 'const q = await tools["opencode-memory"].memory_query({}); const t = await tools["opencode-memory"].memory_tools({}); return { q, t };');
        expect(roCall).toEqual({
          q: { ok: true, name: "memory_query" },
          t: { ok: true, name: "memory_tools" },
        });
        expect(executed).toEqual(["memory_query", "memory_tools"]);
        expect(countSpawns()).toBe(1);

        const blockedMutate = await executeRpc(roServer!, 'return await tools["opencode-memory"].memory_mutate({});');
        expect(blockedMutate.result.isError).toBe(true);
        expect(blockedMutate.result.content[0].text).toContain("blocked in read-only subagent sessions");

        const blockedMisc = await executeRpc(roServer!, 'return await tools["opencode-memory"].memory_misc({});');
        expect(blockedMisc.result.isError).toBe(true);
        expect(blockedMisc.result.content[0].text).toContain("blocked in read-only subagent sessions");
        expect(countSpawns()).toBe(1);
      // SAFETY: minimal OpenCode context supplies registered tools for read-only session assertions.
      }, { cwd: root, options: { enabled: true, mcpAllow: ["opencode-memory"] }, servers: () => entries, getSessionAgent: () => "explore", isReadOnlySession: (sid) => sid === "s-ro", ctx: { tool: { list: async () => registeredTools } } });
    });
  });

  test("Bug 2: registeredToolListSignature invalidates when options.annotations changes", async () => {
    await withTempDir("agy-cm-bug2-sig-", async (root) => {
      const makeTool = (readOnlyHint: boolean) => makeOpenCodeTool("custom_op", {
        id: "ann_op", description: "Custom operation", options: { namespace: "ann", annotations: { readOnlyHint } },
      });
      let currentTools: any[] = [makeTool(false)];
      await withHost(async (host) => {
        const server = await host.buildMcpServer("s-ro", root);
        const before = await executeRpc(server!, 'const items = await search({ server: "ann" }); return items.map((i) => i.tool);');
        expect(JSON.parse(before.result.content[0].text).result).toEqual([]);

        currentTools = [makeTool(true)];
        (host as any).openCodeToolListCache.expiresAt = 0;
        await (host as any).getOpenCodeRegisteredTools();
        await (host as any).openCodeToolListInFlight?.promise;

        const after = await executeRpc(server!, 'const items = await search({ server: "ann" }); return items.map((i) => i.tool);');
        expect(JSON.parse(after.result.content[0].text).result).toEqual(["custom_op"]);
      }, { cwd: root, options: { enabled: true, mcpAllow: ["ann"] }, servers: () => [["ann", { type: "remote", url: "https://ann.example.com" }]], getSessionAgent: () => "explore", isReadOnlySession: () => true, ctx: { tool: { list: async () => currentTools } } });
    });
  });

  test("Bug 4: LoopbackMcpHttpServer sets keepAliveTimeout >= 120s, headersTimeout > keepAliveTimeout, and requestTimeout === 0", async () => {
    const server = new LoopbackMcpHttpServer<McpSessionCapability>({
      label: "TimeoutTest", formatError: (err) => String(err),
      onRpc: async () => ({ ok: true }),
    });
    try {
      await server.ensureStarted();
      const rawServer = (server as any).server;
      expect(rawServer.keepAliveTimeout).toBeGreaterThanOrEqual(120_000);
      expect(rawServer.headersTimeout).toBeGreaterThan(rawServer.keepAliveTimeout);
      expect(rawServer.requestTimeout).toBe(0);
    } finally {
      await server.dispose();
    }
  });

  test("Bug 6: buildExecutionErrorPayload and formatCodeModeToolOutput normalize running siblings to aborted under Aborted calls", () => withHost(async (host) => {
    const hostAny = host as any;
    const err = hostAny.buildWorkerDiagnostic({
      diagnostic: { kind: "ToolFailure", message: "first boom" },
      toolCalls: [
        { tool: "read", status: "completed", input: { path: "a.ts" }, durationMs: 2 },
        { tool: "grep", status: "error", input: { pattern: "x" }, durationMs: 3, error: "first boom" },
        { tool: "glob", status: "running", input: { pattern: "**/*.ts" } },
      ],
    });
    const payload = hostAny.buildExecutionErrorPayload(err);
    expect(payload.completedCalls.map((c: any) => `${c.tool}:${c.status}`)).toEqual([
      "read:completed",
      "grep:error",
      "glob:aborted",
    ]);
    const formatted = formatCodeModeToolOutput(payload, true);
    expect(formatted).toContain("Completed calls:\n- read (completed, 2ms)\n- grep (error, 3ms: first boom)");
    expect(formatted).toContain("Aborted calls:\n- glob (aborted)");
    expect(formatted).not.toContain("(running)");

    const rawRunning = formatCodeModeToolOutput({
      error: "boom",
      kind: "ToolFailure",
      completedCalls: [
        { tool: "read", status: "completed", durationMs: 4 },
        { tool: "fetch", status: "running" },
      ],
    }, true);
    expect(rawRunning).toContain("Completed calls:\n- read (completed, 4ms)");
    expect(rawRunning).toContain("Running calls:\n- fetch (running)");
    expect(rawRunning).not.toContain("Aborted calls:");
  }));
});

describe("Code Mode warm worker burst decay", () => {
  test("burst concurrency raises targetDepth above 2 then decays to 2 and trims excess idle slots when active executions drop to 0", () => withScenarioHost(async (s) => {
    const host = s.host;
    const hostAny = host as any; // SAFETY: inspects private warmWorkers and activeWorkspaceExecutions in test
    const target = await buildMcpTarget(host, "decay-s1", s.cwd);
    const key = normalizePathKey(s.cwd);
    const spawned = spyWorkerSpawns(hostAny, "child");

      const running = Array.from({ length: 6 }, () => runExecute(target, "return await tools.fake.get_weather({ delayMs: 500 });"));
      const burstDeadline = Date.now() + 5_000;
      while ((hostAny.activeWorkspaceExecutions.get(key) ?? 0) !== 6 && Date.now() < burstDeadline) await sleep(10);
      expect(hostAny.activeWorkspaceExecutions.get(key)).toBe(6);
      const poolDuringBurst = hostAny.warmWorkers.get(key);
      expect(poolDuringBurst).toBeDefined();
      expect(poolDuringBurst.targetDepth).toBeGreaterThan(2);
      expect(poolDuringBurst.targetDepth).toBe(6);

      const results = await Promise.all(running);
      expect(results.every((r) => r.ok && r.result?.ok === true)).toBe(true);
      expect(hostAny.activeWorkspaceExecutions.size).toBe(0);
      const poolAfterBurst = hostAny.warmWorkers.get(key);
      expect(poolAfterBurst).toBeDefined();
      expect(poolAfterBurst.targetDepth).toBe(2);
      expect(poolAfterBurst.slots.length).toBe(2);
      const keptChildren = new Set(poolAfterBurst.slots.map((slot: any) => slot.child));
      const trimmedChildren = spawned.filter((child) => !keptChildren.has(child));
      expect(trimmedChildren.length).toBeGreaterThan(0);
      for (const child of trimmedChildren) expect(await waitForProcessExit(child)).toBe(true);
      expect(hostAny.warmWorkers.get(key)?.targetDepth).toBe(2);
      expect(hostAny.warmWorkers.get(key)?.slots.length).toBe(2);
  }));

  test("per-server search index cache reuses IndexedSearchTool entries when switching server filters", () => {
    const cwd = process.cwd();
    const handlers = [
      { name: "alpha_lookup", description: "Alpha search tool", options: { namespace: "alpha" }, input: { type: "object", properties: { q: { type: "string" } } }, execute: async () => ({ output: { ok: true } }) },
      { name: "beta_fetch", description: "Beta fetch tool", options: { namespace: "beta" }, input: { type: "object", properties: { id: { type: "string" } } }, execute: async () => ({ output: { ok: true } }) },
    ];
    return withHost(async (host) => {
      const hostAny = host as any;
      const deadline = Date.now() + 10_000;
      const alphaRes = await hostAny.handleProxiedSearch({ server: "alpha" }, deadline);
      expect(alphaRes.map((i: any) => i.tool)).toEqual(["alpha_lookup"]);
      const betaRes = await hostAny.handleProxiedSearch({ server: "beta" }, deadline);
      expect(betaRes.map((i: any) => i.tool)).toEqual(["beta_fetch"]);

      const alphaEntries = [...hostAny.searchServerIndexCache.entries()].find(([k]: [string, any]) => k.startsWith("alpha:"))?.[1] as any[];
      const betaEntries = [...hostAny.searchServerIndexCache.entries()].find(([k]: [string, any]) => k.startsWith("beta:"))?.[1] as any[];
      expect(alphaEntries).toHaveLength(1);
      expect(betaEntries).toHaveLength(1);

      const allRes = await hostAny.handleProxiedSearch({}, deadline);
      expect(allRes.some((i: any) => i.server === "alpha" && i.tool === "alpha_lookup")).toBe(true);
      expect(allRes.some((i: any) => i.server === "beta" && i.tool === "beta_fetch")).toBe(true);

      const combinedCatalog = [...hostAny.searchCatalogCache.values()].at(-1) as any[];
      expect(combinedCatalog.find((e) => e.server === "alpha" && e.tool.name === "alpha_lookup")).toBe(alphaEntries[0]);
      expect(combinedCatalog.find((e) => e.server === "beta" && e.tool.name === "beta_fetch")).toBe(betaEntries[0]);

      hostAny.invalidateOpenCodeToolListCache();
      expect(hostAny.searchCatalogCache.size).toBe(0);
      expect(hostAny.searchServerIndexCache.size).toBe(0);
    }, { cwd, options: { enabled: true, mcpAllow: ["alpha", "beta"] }, servers: () => [["alpha", { type: "remote", url: "https://alpha.example.com" }], ["beta", { type: "remote", url: "https://beta.example.com" }]], ctx: { tool: { list: async () => handlers } } });
  });
});

describe("CodeModeHost Round 2 perf and reliability invariants", () => {
  test("ensureToolsFresh caps stale refresh passes at 3 and honors the deadline budget", () => withHost(async (host) => {
    // SAFETY: test stubs private stdio client refresh behavior.
    const client: any = await (host as any).getOrConnectProxiedClient({ type: "stdio", name: "fake", command: process.execPath, args: ["-e", FAKE_MCP_INLINE] });
    let listCalls = 0;
    client.requestReadOnlyWithRetry = async () => { listCalls += 1; client.invalidateTools(); return { tools: [] }; };
    client.invalidateTools();
    await client.ensureToolsFresh(10_000);
    expect(listCalls).toBe(3);

    listCalls = 0;
    client.requestReadOnlyWithRetry = async () => { listCalls += 1; await sleep(40); client.invalidateTools(); return { tools: [] }; };
    client.invalidateTools();
    const startedAt = Date.now();
    await client.ensureToolsFresh(70);
    expect(listCalls).toBeGreaterThanOrEqual(1);
    expect(listCalls).toBeLessThan(3);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  }, fakeMcpSpec("fake")));

  test("per-run external realpath/stat cache memoizes boundary and target syscalls without bypassing permissions or boundary checks", async () => {
    const cwd = process.cwd(), extDir = (fs.realpathSync.native ?? fs.realpathSync)(fs.mkdtempSync(path.join(os.tmpdir(), "cm-ext-cache-")));
    const fileA = path.join(extDir, "a.txt"), fileB = path.join(extDir, "b.txt");
    fs.writeFileSync(fileA, "alpha", "utf8"); fs.writeFileSync(fileB, "beta", "utf8");
    const canonicalDir = extDir;
    const permInputs: Array<Record<string, any>> = [];
    const host = new CodeModeHost(cwd, { enabled: true }, () => [], { permission: { assert: async (input: any) => { permInputs.push(input); } } } as any, () => "build");
    // SAFETY: test supplies private session capabilities for external path permission checks.
    (host as any).server.capabilities.set("s1", { sessionID: "s1", token: "tok", tokenHash: Buffer.from("tok"), cwd }); const cap = (host as any).server.capabilities.get("s1");
    const realStat = fs.promises.stat.bind(fs.promises);
    let boundaryStatCalls = 0;
    const statSpy = spyOn(fs.promises, "stat").mockImplementation(((p: fs.PathLike, opts?: any) => {
      if (path.resolve(String(p)) === canonicalDir) boundaryStatCalls += 1;
      return (realStat as any)(p, opts);
    }) as typeof fs.promises.stat);
    const useNative = typeof fs.realpath.native === "function", rpHolder: any = useNative ? fs.realpath : fs.promises, rpKey = useNative ? "native" : "realpath";
    const origRp = rpHolder[rpKey];
    let boundaryRpCalls = 0, targetRpCalls = 0;
    rpHolder[rpKey] = (p: any, ...rest: any[]) => {
      const resolved = path.resolve(String(p));
      if (resolved === canonicalDir) boundaryRpCalls += 1;
      if (resolved === fileA || resolved === fileB) targetRpCalls += 1;
      return origRp(p, ...rest);
    };
    try {
      const signal = new AbortController().signal, permCache = new Map(), fsMeta = { boundaries: new Map(), targets: new Map() };
      const call = (targetPath: string, pc = permCache, mc = fsMeta) => (host as any).handleExternalPathPermission(cap, { tool: "read", targetPath, boundaryDir: extDir }, signal, pc, mc);
      expect((await call(fileA)).boundary).toBe(canonicalDir);
      expect((await call(fileA)).boundary).toBe(canonicalDir);
      expect((await call(fileB)).boundary).toBe(canonicalDir);
      expect(boundaryRpCalls).toBe(1);
      expect(boundaryStatCalls).toBe(1);
      expect(targetRpCalls).toBe(2);
      expect(permInputs.filter((p) => p.action === "external_directory")).toHaveLength(1);
      expect(permInputs.filter((p) => p.action === "read")).toHaveLength(2);
      expect(permInputs.every((p) => !("save" in p))).toBe(true);

      await call(fileA, new Map(), { boundaries: new Map(), targets: new Map() });
      expect(boundaryRpCalls).toBe(2);
      expect(boundaryStatCalls).toBe(2);

      await expect(call(path.join(cwd, "package.json"))).rejects.toThrow("outside its approved directory");
      expect(permInputs.filter((p) => p.action === "read")).toHaveLength(3);
    } finally {
      rpHolder[rpKey] = origRp;
      statSpy.mockRestore();
      await host.dispose().catch(() => {});
      fs.rmSync(extDir, { recursive: true, force: true });
    }
  });

  test("search() bounds concurrent stdio connects to 3 and prefers connected clients and cached catalogs", async () => {
    const cwd = process.cwd(), names = ["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "cached", "connected"];
    const entries = names.map((name) => [name, { type: "local", enabled: true, command: [process.execPath, "-e", "0"] }]) as Array<readonly [string, any]>;
    await withHost(async (host) => {
      // SAFETY: test stubs private stdio connect and inspects private caches.
      const hostAny = host as any;
      hostAny.cacheProxiedCatalog(hostAny.resolveMcpTargets().find((t: any) => t.name === "cached"), [{ name: "cached_tool", description: "cached", inputSchema: { type: "object", properties: {} } }]);
      hostAny.proxiedClients.set("connected", { tools: [{ name: "conn_tool", description: "connected", inputSchema: { type: "object", properties: {} } }], ensureToolsFresh: async () => {}, close: async () => {} });
      let active = 0, maxActive = 0;
      const connectNames: string[] = [];
      hostAny.getOrConnectProxiedClient = async (t: { name: string }) => {
        connectNames.push(t.name); active += 1; maxActive = Math.max(maxActive, active);
        await sleep(30); active -= 1;
        return { name: t.name, tools: [{ name: "ping_read", description: `ping ${t.name}`, inputSchema: { type: "object", properties: {} } }], ensureToolsFresh: async () => {} };
      };
      const found = await hostAny.handleProxiedSearch({}, Date.now() + 15_000) as Array<{ server: string; tool: string }>;
      expect(maxActive).toBe(3);
      expect(connectNames.sort()).toEqual(["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7"]);
      expect(found.some((i) => i.server === "cached" && i.tool === "cached_tool")).toBe(true);
      expect(found.some((i) => i.server === "connected" && i.tool === "conn_tool")).toBe(true);
      for (let i = 0; i < 8; i += 1) expect(found.some((item) => item.server === `s${i}`)).toBe(true);
    }, { cwd, options: { enabled: true, mcpAllow: names }, servers: () => entries, ctx: { tool: { list: async () => [] } } });
  });

  test("search() marks cached fallback results stale when a filtered stdio server is unreachable", async () => {
    const cwd = process.cwd();
    const serverEntries: Array<readonly [string, any]> = [["offline", { type: "local", enabled: true, command: [process.execPath, "-e", "0"] }]];
    await withHost(async (host) => {
      // SAFETY: test stubs private stdio connect and seeds the catalog cache.
      const hostAny = host as any;
      hostAny.cacheProxiedCatalog(hostAny.resolveMcpTargets().find((t: any) => t.name === "offline"), [
        { name: "cached_tool", description: "cached tool", inputSchema: { type: "object", properties: { q: { type: "string" } } } },
      ]);
      hostAny.getOrConnectProxiedClient = async () => { throw new Error("offline"); };
      const deadline = Date.now() + 5_000;
      const compact = await hostAny.handleProxiedSearch({ server: "offline" }, deadline) as Array<Record<string, any>>;
      expect(compact).toEqual([expect.objectContaining({ server: "offline", tool: "cached_tool", stale: true })]);
      const full = await hostAny.handleProxiedSearch({ server: "offline", includeSchema: true }, deadline) as Array<Record<string, any>>;
      expect(full).toEqual([expect.objectContaining({ server: "offline", tool: "cached_tool", stale: true, inputSchema: expect.any(Object) })]);
    }, { cwd, options: { enabled: true, mcpAllow: ["offline"] }, servers: () => serverEntries, ctx: { tool: { list: async () => [] } } });
  });

  test("registered namespaces with safe non-alphanumeric characters match raw tool namespace and sub-namespaces", async () => {
    const cwd = process.cwd();
    const tools = [
      { name: "lookup", description: "Lookup things", options: { namespace: "my mcp", annotations: { readOnlyHint: true } }, input: { type: "object", properties: {} }, execute: async () => ({ output: { ok: true } }) },
      { name: "inspect", description: "Inspect things", options: { namespace: "my mcp.v1", annotations: { readOnlyHint: true } }, input: { type: "object", properties: {} }, execute: async () => ({ output: { ok: true } }) },
    ];
    await withHost(async (host) => {
      // SAFETY: test inspects private capability and registered tool state.
      const hostAny = host as any;
      hostAny.server.capabilities.set("s1", { sessionID: "s1", token: "tok", tokenHash: Buffer.from("tok"), cwd }); const cap = hostAny.server.capabilities.get("s1");
      await hostAny.getOpenCodeRegisteredTools();
      const found = await hostAny.handleProxiedSearch({ namespace: "my mcp" }, Date.now() + 5_000) as Array<{ tool: string }>;
      expect(found.map((i) => i.tool).sort()).toEqual(["lookup", "v1.inspect"]);
      const called = await hostAny.handleProxiedCall(cap, { server: "my mcp", tool: "lookup", args: {} }, Date.now() + 5_000);
      expect(called).toEqual({ ok: true });
    }, { cwd, options: { enabled: true, mcpAllow: ["my mcp"] }, ctx: { tool: { list: async () => tools } } });
  });

  test("compact search descriptions cap at 240 chars while tool and includeSchema queries keep full text and schema", async () => {
    const cwd = process.cwd(), longDesc = "D".repeat(400), fullSchema = { type: "object", properties: { q: { type: "string" } } };
    const tool = { name: "long_desc_lookup", description: longDesc, options: { namespace: "reg", annotations: { readOnlyHint: true } }, input: fullSchema, execute: async () => ({ output: {} }) };
    await withHost(async (host) => {
      const compact = await (host as any).handleProxiedSearch({ server: "reg" }, Date.now() + 5_000);
      expect(compact).toHaveLength(1);
      expect(compact[0].description).toHaveLength(240);
      expect(compact[0].inputSchema).toBeUndefined();
      for (const query of [{ tool: "long_desc_lookup" }, { includeSchema: true }]) {
        const full = await (host as any).handleProxiedSearch({ server: "reg", ...query }, Date.now() + 5_000);
        expect(full[0].description).toHaveLength(400);
        expect(full[0].inputSchema).toEqual(fullSchema);
      }
    }, { cwd, options: { enabled: true, mcpAllow: ["reg"] }, servers: () => [["reg", { type: "remote", url: "https://mcp.example.com" }]], ctx: { tool: { list: async () => [tool] } } });
  });

  test("isTransientMcpError classifies string numeric HTTP codes without allocating", () => {
    const coded = (code: unknown, message = "") => Object.assign(new Error(message), { code });
    expect(isTransientMcpError(coded("429", "rate limited"))).toBe(true);
    expect(isTransientMcpError(coded("503", "service unavailable"))).toBe(true);
    expect(isTransientMcpError(coded("408", "request timeout"))).toBe(true);
    expect(isTransientMcpError(coded("501", "not implemented"))).toBe(false);
    expect(isTransientMcpError(coded("400", "bad request"))).toBe(false);
  });

  test("CodeModeHost clears derived tool caches on updateOptions and invalidateProxiedToolList", async () => {
    const cwd = process.cwd();
    const mkTool = (name: string) => makeOpenCodeTool(name, {
      description: `desc ${name}`, options: { namespace: "reg", annotations: { readOnlyHint: true } }, execute: async () => ({ output: {} }),
    });
    let currentTools = [mkTool("alpha")];
    const serverEntries: Array<readonly [string, any]> = [["reg", { type: "remote", url: "https://mcp.example.com" }]];
    await withHost(async (host) => {
      const firstTargets = (host as any).resolveMcpTargets();
      expect((host as any).resolveMcpTargets()).toBe(firstTargets);
      expect((host as any).proxiedTargetsCache?.servers).toBeUndefined();

      const firstSearch = await (host as any).handleProxiedSearch({ server: "reg" }, Date.now() + 5_000) as Array<{ tool: string }>;
      expect(firstSearch.map((i) => i.tool)).toEqual(["alpha"]);
      expect((host as any).searchCatalogCache.size).toBeGreaterThan(0);

      host.updateOptions({ enabled: true, mcpAllow: ["reg"], maxOutputBytes: 32_768 });
      expect((host as any).proxiedTargetsCache).toBeUndefined();
      expect((host as any).searchCatalogCache.size).toBe(0);
      expect((host as any).searchServerIndexCache.size).toBe(0);
      expect((host as any).resolveMcpTargets()).not.toBe(firstTargets);

      currentTools = [mkTool("beta")];
      host.invalidateProxiedToolList();
      expect((host as any).proxiedTargetsCache).toBeUndefined();
      expect((host as any).searchCatalogCache.size).toBe(0);
      const afterInvalidate = await (host as any).handleProxiedSearch({ server: "reg" }, Date.now() + 5_000) as Array<{ tool: string }>;
      expect(afterInvalidate.map((i) => i.tool)).toEqual(["beta"]);
    }, { cwd, options: { enabled: true, mcpAllow: ["reg"] }, servers: () => serverEntries, ctx: { tool: { list: async () => currentTools } } });
  });

  test("handleProxiedSearch matches 3- and 4-segment dotted exact tool paths", () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "cm-dotted-search-"));
    const mkTool = (namespace: string, name: string) => makeOpenCodeTool(name, {
      description: `desc ${namespace}.${name}`, options: { namespace, annotations: { readOnlyHint: true } },
      input: { type: "object", properties: { id: { type: "string" } } }, execute: async () => ({ output: {} }),
    });
    return withHost(async (host) => {
      // SAFETY: test probes private proxied search helpers.
      const hostAny = host as any;
      await host.refreshProxiedMcpNames();
      for (const query of ["tools.browser.tabs.list", "browser.tabs.list"]) {
        const hits = await hostAny.handleProxiedSearch({ query }, Date.now() + 5_000) as Array<{ server: string; tool: string }>;
        expect(hits.map((h) => `${h.server}.${h.tool}`)).toEqual(["browser.tabs.list"]);
      }
      for (const query of ["tools.browser.net.req.get", "browser.net.req.get"]) {
        const hits = await hostAny.handleProxiedSearch({ query, includeSchema: true }, Date.now() + 5_000) as Array<{ server: string; tool: string; inputSchema?: unknown }>;
        expect(hits.map((h) => `${h.server}.${h.tool}`)).toEqual(["browser.net.req.get"]);
        expect(hits[0]?.inputSchema).toBeDefined();
      }
    }, { cwd, options: { enabled: true, mcpAllow: ["browser"] }, ctx: { tool: { list: async () => [
      mkTool("browser.tabs", "list"),
      mkTool("browser.tabs", "list_all"),
      mkTool("browser.net.req", "get"),
      mkTool("browser.net.req", "get_headers"),
    ] } }, cleanup: () => fs.rmSync(cwd, { recursive: true, force: true }) });
  });

  test("summarizeProcessStderr strips ANSI sequences before redacting secrets", () => {
    const extraSecret = "custom_ansi_secret_987654";
    const splitSecret = "sk-\u001b[31mabcdefghijklmnop\u001b[0m";
    const stderr = [
      "\u001b[31mError:\u001b[0m failed with " + splitSecret + " and \u001b[33m" + extraSecret + "\u001b[0m",
      "\u001b[90m    at run (worker.js:1:1)\u001b[0m",
    ].join("\n");
    const out = summarizeProcessStderr(stderr, [extraSecret]);
    expect(out).not.toContain("\u001b");
    expect(out).not.toContain("abcdefghijklmnop");
    expect(out).not.toContain(extraSecret);
    expect(out).toBe("Error: failed with [REDACTED] and [REDACTED]");
  });
});

describe("namespace-less OpenCode plugin tools", () => {
  test("discovers bare plugin tools through the reserved sentinel target with permission gating and read-only blocking", async () => {
    const cwd = process.cwd();
    const sentinel = CODE_MODE_PLUGIN_TOOL_TARGET;
    const executed: string[] = [];
    const permissionCalls: any[] = [];
    let denyPermission = false;
    const bare = (name: string, description: string, options?: Record<string, unknown>, execute?: () => Promise<any>, extra: Record<string, unknown> = {}) => makeOpenCodeTool(name, { id: name, description, options: { namespace: undefined, ...options }, execute, ...extra });
    const pushedExec = (label: string) => async () => { executed.push(label); return { output: { ok: true, tool: label } }; };
    const handlers: any[] = [
      bare("openchamber", "OpenChamber control", { codemode: true }, pushedExec("openchamber"), { id: "openchamber", input: { type: "object", properties: { action: { type: "string" } } } }),
      bare("openchamber_memory", "OpenChamber memory", { codemode: { annotations: { readOnlyHint: true } } }, pushedExec("openchamber_memory")),
      bare("hidden", "Hidden tool", { codemode: false }),
      bare("plain_tool", "Plain tool"),
      bare("read", "Builtin collision", { codemode: true }),
      bare("opencode_worktree", "Reserved flattened collision", { codemode: true }),
      bare("with_permission", "Custom permission tool", { codemode: true, permission: "custom_action" }, pushedExec("with_permission"), { id: "custom_id" }),
    ];
    // SAFETY: minimal test context provides the tool and permission domains exercised by CodeModeHost.
    const ctx = {
      tool: { list: async () => handlers },
      permission: {
        assert: async (req: any) => {
          permissionCalls.push(req);
          if (denyPermission) throw new Error("Denied by permission policy");
        },
      },
    } as any;
    await withHost(async (host) => {
      // SAFETY: test probes private CodeModeHost discovery and proxied-call helpers.
      const hostAny = host as any;
      const registered = await hostAny.getOpenCodeRegisteredTools();
      expect(registered).toHaveLength(handlers.length);
      const targets = hostAny.resolveMcpTargets();
      expect(targets).toContainEqual({ type: "registered", name: sentinel });
      const proxiedNames = host.getProxiedMcpNames();
      expect(proxiedNames).not.toContain(sentinel);
      expect(proxiedNames).toEqual([]);
      const found = hostAny.findOpenCodeMcpTools({ type: "registered", name: sentinel }, handlers);
      expect(found.hasRegisteredTools).toBe(true);
      expect(found.tools.map((tool: any) => tool.name)).toEqual(["openchamber", "openchamber_memory", "with_permission"]);
      expect(found.readOnlyNames.has("openchamber_memory")).toBe(true);

      await host.buildMcpServer("s-rw", cwd);
      await host.buildMcpServer("s-ro", cwd);
      const rwCap = hostAny.server.capabilities.get("s-rw");
      const roCap = hostAny.server.capabilities.get("s-ro");
      const deadline = Date.now() + 5_000;

      const search = await hostAny.handleProxiedSearch({ server: sentinel }, deadline, undefined, undefined, false);
      expect(search.map((record: any) => record.tool)).toEqual(["openchamber", "openchamber_memory", "with_permission"]);
      expect(search.every((record: any) => record.server === sentinel)).toBe(true);

      await expect(
        hostAny.handleProxiedCall(rwCap, { server: sentinel, tool: "openchamber", args: { action: "models.list" } }, deadline),
      ).resolves.toEqual({ ok: true, tool: "openchamber" });
      expect(permissionCalls).toHaveLength(1);
      expect(permissionCalls[0]).toEqual({
        sessionID: "s-rw",
        agent: "build",
        action: "openchamber",
        resources: ["openchamber"],
        metadata: { server: sentinel, tool: "openchamber", codemode: true },
      });
      expect("save" in permissionCalls[0]).toBe(false);

      await expect(
        hostAny.handleProxiedCall(rwCap, { server: sentinel, tool: "openchamber_memory", args: {} }, deadline),
      ).resolves.toEqual({ ok: true, tool: "openchamber_memory" });
      expect(permissionCalls).toHaveLength(1);

      await expect(
        hostAny.handleProxiedCall(rwCap, { server: sentinel, tool: "with_permission", args: {} }, deadline),
      ).resolves.toEqual({ ok: true, tool: "with_permission" });
      expect(permissionCalls).toHaveLength(2);
      expect(permissionCalls[1]).toEqual({
        sessionID: "s-rw",
        agent: "build",
        action: "custom_action",
        resources: ["custom_id"],
        metadata: { server: sentinel, tool: "with_permission", codemode: true },
      });
      expect("save" in permissionCalls[1]).toBe(false);

      denyPermission = true;
      const beforeDeny = executed.length;
      await expect(
        hostAny.handleProxiedCall(rwCap, { server: sentinel, tool: "with_permission", args: {} }, deadline),
      ).rejects.toThrow("Denied by permission policy");
      expect(executed).toHaveLength(beforeDeny);
      denyPermission = false;
      const permissionCountAfterDeny = permissionCalls.length;
      const executedBeforeReadOnly = executed.length;

      await expect(
        hostAny.handleProxiedCall(roCap, { server: sentinel, tool: "openchamber", args: { action: "models.list" } }, deadline),
      ).rejects.toThrow(`Tool "openchamber" on "${sentinel}" is blocked in read-only subagent sessions`);
      expect(executed).toHaveLength(executedBeforeReadOnly);
      expect(permissionCalls).toHaveLength(permissionCountAfterDeny);
    }, { cwd, ctx, isReadOnlySession: (sid) => sid === "s-ro" });
  });

  test("resolveCodeModeMcpTargets applies mcpAllow and mcpDeny to the plugin tool sentinel", () => {
    const registeredNamespaces = [CODE_MODE_PLUGIN_TOOL_TARGET, "darkline"];
    const allowAll = resolveCodeModeMcpTargets([], { enabled: true }, registeredNamespaces);
    expect(allowAll.map((target) => target.name)).toEqual(["darkline", CODE_MODE_PLUGIN_TOOL_TARGET]);
    expect(allowAll).toContainEqual({ type: "registered", name: CODE_MODE_PLUGIN_TOOL_TARGET });
    expect(resolveCodeModeMcpTargets([], { enabled: true, mcpAllow: [CODE_MODE_PLUGIN_TOOL_TARGET] }, registeredNamespaces)).toEqual([
      { type: "registered", name: CODE_MODE_PLUGIN_TOOL_TARGET },
    ]);
    expect(resolveCodeModeMcpTargets([], { enabled: true, mcpDeny: [CODE_MODE_PLUGIN_TOOL_TARGET] }, registeredNamespaces)).toEqual([
      { type: "registered", name: "darkline" },
    ]);
    expect(resolveCodeModeMcpTargets([], { enabled: true, mcpAllow: ["darkline"] }, registeredNamespaces)).toEqual([
      { type: "registered", name: "darkline" },
    ]);
  });

  test("resolveCodeModeMcpTargets blocks every target when mcpAllowlistOnly is set with an empty mcpAllow", () => {
    const entries: ReadonlyArray<readonly [string, Record<string, unknown>]> = [["docs", { type: "local", command: ["node", "srv.js"] }], ["added-later", { type: "remote", url: "https://later.example.com/mcp" }]];
    const namespaces = [CODE_MODE_PLUGIN_TOOL_TARGET, "darkline"];
    const names = (options: Record<string, unknown>) => resolveCodeModeMcpTargets(entries, { enabled: true, ...options }, namespaces).map((target) => target.name).sort();
    expect(names({ mcpAllow: [], mcpAllowlistOnly: true })).toEqual([]);
    expect(names({ mcpAllow: ["docs"], mcpAllowlistOnly: true })).toEqual(["docs"]);
    expect(names({ mcpAllow: ["docs"], mcpAllowlistOnly: false })).toEqual(["docs"]);
    expect(names({ mcpAllow: [], mcpAllowlistOnly: false })).toEqual(names({}));
    expect(names({})).toEqual(["added-later", "darkline", "docs", CODE_MODE_PLUGIN_TOOL_TARGET].sort());
  });

  test("Bug 8: getOrConnectProxiedClient rejoins or closes raced clients without leaking orphans", () => withScenarioHost(async (s) => {
    // SAFETY: test probes private CodeModeHost proxied-client race state.
    const hostAny = s.host as any;
      const target = hostAny.resolveMcpTargets().find((t: any) => t.name === "fake");
      expect(target).toBeDefined();
      const closeGate = makeGate("close");
      let closed = 0;
      hostAny.proxiedClients.set("fake", {
        target: { ...target, args: ["old"] },
        close: () => { closed += 1; closeGate.markEntered(); return closeGate.releasePromise; },
        tools: [],
        invalidateTools: () => {},
      });
      const firstP = hostAny.getOrConnectProxiedClient(target);
      await closeGate.enteredPromise;
      const second = await hostAny.getOrConnectProxiedClient(target);
      closeGate.release();
      const first = await firstP;
      expect(closed).toBe(1);
      expect(first === second).toBe(true);
      expect(hostAny.proxiedClients.get("fake") === second).toBe(true);

      await second.close();
      hostAny.proxiedClients.delete("fake");
      let supersededClosed = 0;
      const superseded = {
        target: { ...target, args: ["superseded"] },
        close: async () => { supersededClosed += 1; },
        tools: [],
        invalidateTools: () => {},
      };
      const pending = hostAny.getOrConnectProxiedClient(target);
      hostAny.proxiedClients.set("fake", superseded);
      const installed = await pending;
      expect(supersededClosed).toBe(1);
      expect(hostAny.proxiedClients.get("fake") === installed).toBe(true);
  }), 15_000);

  test("Bug 9: runInWorker releases execution slots on setup rejection and checks abort after sentinel lookup", async () => {
    await withHost(async (failing, cwd) => {
      // SAFETY: test inspects private execution slot counters on the host.
      const hostAny = failing as any;
      hostAny.lastRegisteredNamespaces = [CODE_MODE_PLUGIN_TOOL_TARGET];
      hostAny.server.capabilities.set("s1", { sessionID: "s1", token: "tok", tokenHash: Buffer.from("tok"), cwd }); const cap = hostAny.server.capabilities.get("s1");
      await expect(hostAny.runInWorker(cap, "return 1;", new AbortController().signal)).rejects.toThrow("tool list boom");
      expect(hostAny.activeExecutions).toBe(0);
      expect(hostAny.activeWorkers.size).toBe(0);
    }, {
      // SAFETY: minimal OpenCode context exercises tool.list rejection in runInWorker setup.
      ctx: { tool: { list: async () => { throw new Error("tool list boom"); } } },
    });

    await withHost(async (slow, cwd) => {
      // SAFETY: test stalls private sentinel lookup to exercise post-await abort handling.
      const hostAny = slow as any;
      const gate = makeGate("sentinel");
      hostAny.getRegisteredMcpToolsForTarget = async () => { gate.markEntered(); await gate.releasePromise; return undefined; };
      hostAny.server.capabilities.set("s1", { sessionID: "s1", token: "tok", tokenHash: Buffer.from("tok"), cwd }); const cap = hostAny.server.capabilities.get("s1");
      const ac = new AbortController();
      const runP = hostAny.runInWorker(cap, "return 1;", ac.signal);
      await gate.enteredPromise;
      ac.abort();
      gate.release();
      await expect(runP).rejects.toThrow("cancelled");
      expect(hostAny.activeExecutions).toBe(0);
      expect(hostAny.activeWorkers.size).toBe(0);
      expect(hostAny.warmWorkers.size).toBe(0);
    }, {
      // SAFETY: minimal OpenCode context supplies a bare plugin tool for sentinel lookup.
      ctx: { tool: { list: async () => [makeOpenCodeTool("bare_read", {
        description: "bare", options: { namespace: undefined, codemode: true, annotations: { readOnlyHint: true } },
        input: { type: "object", properties: {} }, execute: async () => ({ output: {} }),
      })] } },
    });
  }, 15_000);

  test("Bug 10: stdio annotation cache entries expire and invalidate with stale probes", () => withScenarioHost(async ({ host, state }) => {
    const entries = state.servers;
    // SAFETY: test inspects private annotation cache and probe lock maps.
    const hostAny = host as any;
      const targets = hostAny.resolveMcpTargets();
      const fake = targets.find((t: any) => t.name === "fake");
      const fakealt = targets.find((t: any) => t.name === "fakealt");
      expect(fake).toBeDefined();
      expect(fakealt).toBeDefined();
      const deadline = Date.now() + 10_000;
      expect(await hostAny.ensureStdioToolAnnotations(fake, deadline)).toBe(true);
      expect(await hostAny.ensureStdioToolAnnotations(fakealt, deadline)).toBe(true);
      expect(hostAny.stdioAnnotationCache.size).toBe(2);
      for (const entry of hostAny.stdioAnnotationCache.values()) {
        expect(typeof entry.expiresAt).toBe("number");
        expect(entry.expiresAt).toBeGreaterThan(Date.now());
      }
      for (const entry of hostAny.stdioAnnotationCache.values()) entry.expiresAt = Date.now() - 1;
      expect(hostAny.getCachedStdioAnnotations(fake)).toBeUndefined();
      expect(await hostAny.ensureStdioToolAnnotations(fake, deadline)).toBe(true);
      expect(await hostAny.ensureStdioToolAnnotations(fakealt, deadline)).toBe(true);
      expect(hostAny.stdioAnnotationCache.size).toBe(2);

      const locks = new Map<string, { readonly controller: AbortController; readonly lock: any }>();
      for (const sig of hostAny.stdioAnnotationCache.keys()) {
        const controller = new AbortController();
        const lock = { signature: sig, controller, promise: Promise.resolve(false), stale: false };
        hostAny.stdioAnnotationProbeLocks.set(sig, lock);
        locks.set(sig, { controller, lock });
      }
      host.invalidateProxiedToolList("fake");
      expect(hostAny.getCachedStdioAnnotations(fake)).toBeUndefined();
      expect(hostAny.getCachedStdioAnnotations(fakealt)).toBeDefined();
      expect(hostAny.stdioAnnotationCache.size).toBe(1);
      expect(hostAny.stdioAnnotationProbeLocks.size).toBe(1);
      const remainingSig = [...hostAny.stdioAnnotationCache.keys()][0] as string;
      const removedSig = [...locks.keys()].find((sig) => sig !== remainingSig)!;
      expect(locks.get(removedSig)!.controller.signal.aborted).toBe(true);
      expect(locks.get(removedSig)!.lock.stale).toBe(true);
      expect(locks.get(remainingSig)!.lock.stale).toBe(false);

      host.invalidateProxiedToolList();
      expect(hostAny.stdioAnnotationCache.size).toBe(0);
      expect(hostAny.stdioAnnotationProbeLocks.size).toBe(0);
      expect(locks.get(remainingSig)!.controller.signal.aborted).toBe(true);

      expect(await hostAny.ensureStdioToolAnnotations(fake, deadline)).toBe(true);
      expect(await hostAny.ensureStdioToolAnnotations(fakealt, deadline)).toBe(true);
      entries[0] = ["fake", { type: "local", enabled: true, command: [process.execPath, "-e", FAKE_MCP_INLINE], environment: { FAKE_MCP_MODE: "alt" } }];
      await host.reconcileProxiedClients();
      expect(hostAny.getCachedStdioAnnotations(fake)).toBeUndefined();
      expect(hostAny.getCachedStdioAnnotations(fakealt)).toBeDefined();
  }), 20_000);

  test("Bug 34: concurrent wait({ jobId }) callers on one background job all receive its result", () => withScenarioHost(async (s) => {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
      const started = await runExecute(
        target,
        'await tools.fake.get_weather({ delayMs: 350 }); return { shared: true };',
        { background: true },
      );
      expect(started.ok).toBe(true);
      const jobId = started.result.jobId as string;
      const wait1 = runWait(target, { jobId, timeoutMs: 4_000 });
      const wait2 = runWait(target, { jobId, timeoutMs: 4_000 });
      // SAFETY: test waits for two private job waiters to register before completion.
      await waitForJobWaiters(s.host as any, 2);
      const [first, second] = await Promise.all([wait1, wait2]);
      const expected = { status: "completed", jobId, output: { result: { shared: true } } };
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      expect(first.result).toEqual(expected);
      expect(second.result).toEqual(expected);
      await sleep(80);
      expect(s.state.syntheticCalls.length).toBe(0);
      // SAFETY: test inspects private job waiter and completed-job maps.
      const hostAny = s.host as any;
      expect(hostAny.jobWaiters.size).toBe(0);
      expect(hostAny.completedJobs.size).toBe(0);
      expect(hostAny.activeJobs.size).toBe(0);
  }));
});

describe("Round 2b regressions: runtime probe cache, dotted bare names, proxied schema scrubbing", () => {
  test("transient runtime probe failures are not cached permanently while successful probes are reused", async () => {
    const nodeNames = process.platform === "win32" ? ["node.exe", "node"] : ["node"];
    let nodeBin = process.execPath;
    for (const rawDir of (process.env.PATH ?? "").split(path.delimiter)) {
      const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
      if (!dir) continue;
      const candidate = nodeNames.map((name) => path.join(dir, name)).find((p) => fs.existsSync(p));
      if (candidate) { nodeBin = candidate; break; }
    }
    const prevNodeOptions = process.env.NODE_OPTIONS;
    const setNodeOptions = (value: string | undefined) => {
      if (value === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = value;
    };
    await withTempDir("agy-runtime-probe-cache-", async (root) => {
      const makeEnv = (label: string): NodeJS.ProcessEnv => {
        const home = path.join(root, label);
        fs.mkdirSync(home, { recursive: true });
        return { PATH: "", HOME: home, USERPROFILE: home, ProgramFiles: home, LOCALAPPDATA: home, OPENCODE_AGY_CLIENT_NODE_BIN: nodeBin };
      };
      try {
        for (const mode of ["sync", "async"] as const) {
          clearCodeModeRuntimeCache();
          const resolveDiagnostic = (label: string) => {
            const env = makeEnv(`${mode}-${label}`);
            return mode === "sync" ? resolveCodeModeRuntimeDiagnostic(env, process.platform) : resolveCodeModeRuntimeDiagnosticAsync(env, process.platform);
          };
          setNodeOptions("--no-such-flag-xyz");
          const failed = await resolveDiagnostic("fail");
          expect(failed.path).toBeNull();
          expect(failed.error).toContain("Could not verify");
          setNodeOptions(undefined);
          const recovered = await resolveDiagnostic("recover");
          expect(recovered.path).toBe(path.resolve(nodeBin));
          expect(recovered.error).toBeUndefined();
          setNodeOptions("--no-such-flag-xyz");
          const cached = await resolveDiagnostic("cached");
          expect(cached.path).toBe(path.resolve(nodeBin));
        }
      } finally {
        setNodeOptions(prevNodeOptions);
        clearCodeModeRuntimeCache();
      }
    });
  });

  test("blocks dotted and flattened reserved bare plugin tool names", () => {
    const cwd = process.cwd();
    const makeHandler = (name: string) => ({
      name, description: name, options: { codemode: true, annotations: { readOnlyHint: true } }, input: { type: "object", properties: {} }, execute: async () => ({ output: {} }),
    });
    const blocked = ["opencode.session", "code.internal", "builtin.foo", "opencode_worktree", "opencode_worktree.action", "opencode-worktree"];
    const allowed = ["safe_bare", "myTool"];
    const handlers = [...blocked, ...allowed].map(makeHandler);
    return withHost(async (host) => {
      // SAFETY: test probes private bare plugin tool filtering on CodeModeHost.
      const hostAny = host as any;
      const found = hostAny.findOpenCodeMcpTools({ type: "registered", name: CODE_MODE_PLUGIN_TOOL_TARGET }, handlers, []);
      expect(found.tools.map((tool: { readonly name: string }) => tool.name)).toEqual(["myTool", "safe_bare"]);
    }, { cwd });
  });

  test("scrubs target env secrets from proxied tool schemas, summaries, signatures, enums, and defaults", async () => {
    const cwd = process.cwd();
    const secret = "env-secret-value-9f8e7d6c";
    const entries: Array<readonly [string, Record<string, unknown>]> = [
      ["vault", { type: "local", command: [process.execPath, "-e", "process.exit(1)"], environment: { VAULT_API_TOKEN: secret } }],
    ];
    const tool = {
      name: "inspect_item",
      description: `Read item using ${secret}`,
      options: { namespace: "vault", annotations: { readOnlyHint: true } },
      input: {
        type: "object",
        properties: {
          mode: { type: "string", description: `Mode using ${secret}`, enum: ["safe", `${secret}-mode`], default: `${secret}-default` },
          nested: { type: "object", properties: { token: { type: "string", description: `Nested ${secret}` } }, default: { value: secret } },
        },
      },
      execute: async () => ({ output: {} }),
    };
    // SAFETY: minimal OpenCode context supplies a registered tool for schema scrubbing assertions.
    const openCodeCtx = { tool: { list: async () => [tool] } } as any;
    await withHost(async (host) => {
      // SAFETY: test probes private proxied search result construction.
      const hostAny = host as any;
      const deadline = Date.now() + 5_000;
      const full = await hostAny.handleProxiedSearch({ server: "vault", includeSchema: true }, deadline) as Array<{ inputSchema: { properties: { mode: { enum: string[]; default: string } } } }>;
      const compact = await hostAny.handleProxiedSearch({ server: "vault" }, deadline) as Array<{ params: Record<string, string>; signature: string }>;
      expect(full).toHaveLength(1);
      expect(compact).toHaveLength(1);
      for (const payload of [JSON.stringify(full), JSON.stringify(compact)]) {
        expect(payload).not.toContain(secret);
        expect(payload).toContain("[REDACTED]");
      }
      expect(full[0]!.inputSchema.properties.mode.enum).toEqual(["safe", "[REDACTED]-mode"]);
      expect(full[0]!.inputSchema.properties.mode.default).toBe("[REDACTED]-default");
      expect(compact[0]!.params.mode).toContain("[REDACTED]-mode");
      expect(compact[0]!.signature).toContain("[REDACTED]-mode");
    }, { cwd, options: { enabled: true, mcpAllow: ["vault"] }, servers: () => entries, ctx: openCodeCtx });
  });
});

describe("Bugs 39-41 regressions", () => {
  test("Bug 39: finish wakes all concurrent session-wide and jobId waiters for the completed job", () => withScenarioHost(async (s) => {
      const target = await buildMcpTarget(s.host, "s1", s.cwd);
      // SAFETY: test inspects private job waiter and completed-job maps.
      const hostAny = s.host as any;
      const start = async (marker: string) => {
        const started = await runExecute(target, `await tools.fake.get_weather({ delayMs: 300 }); return { marker: "${marker}" };`, { background: true });
        expect(started.ok).toBe(true);
        return started.result.jobId as string;
      };
      const expected = (jobId: string, marker: string) => ({ status: "completed", jobId, output: { result: { marker } } });

      const job1 = await start("wide");
      const wide1 = runWait(target, { timeoutMs: 3_000 });
      const wide2 = runWait(target, { timeoutMs: 3_000 });
      await waitForJobWaiters(hostAny, 2);
      const [r1, r2] = await Promise.all([wide1, wide2]);
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(r1.result).toEqual(expected(job1, "wide"));
      expect(r2.result).toEqual(expected(job1, "wide"));
      expect(hostAny.jobWaiters.size).toBe(0);
      expect(hostAny.completedJobs.size).toBe(0);

      const job2 = await start("mixed");
      const byId = runWait(target, { jobId: job2, timeoutMs: 3_000 });
      const byWide = runWait(target, { timeoutMs: 3_000 });
      await waitForJobWaiters(hostAny, 2);
      const [r3, r4] = await Promise.all([byId, byWide]);
      expect(r3.ok).toBe(true);
      expect(r4.ok).toBe(true);
      expect(r3.result).toEqual(expected(job2, "mixed"));
      expect(r4.result).toEqual(expected(job2, "mixed"));
      await sleep(80);
      expect(s.state.syntheticCalls.length).toBe(0);
      expect(hostAny.jobWaiters.size).toBe(0);
      expect(hostAny.completedJobs.size).toBe(0);
      expect(hostAny.activeJobs.size).toBe(0);
  }));

  test("Bug 40: proxied catalog cache tracks target signatures and clears on invalidation", async () => {
    const cwd = process.cwd();
    let entries: Array<readonly [string, any]> = [
      ["one", { type: "local", enabled: true, command: [process.execPath, "-e", "0", "v1"] }],
      ["two", { type: "local", enabled: true, command: [process.execPath, "-e", "0", "v1"] }],
    ];
    await withHost(async (host) => {
      // SAFETY: test stubs private stdio connect and inspects private proxied catalog cache.
      const hostAny = host as any;
      hostAny.getOrConnectProxiedClient = async (t: { readonly name: string }) => ({
        tools: [{ name: `${t.name}_tool`, description: t.name, inputSchema: { type: "object", properties: {} } }],
        ensureToolsFresh: async () => {},
      });
      const deadline = Date.now() + 5_000;
      await hostAny.handleProxiedSearch({}, deadline);
      expect([...hostAny.proxiedCatalogCache.keys()].sort()).toEqual(["one", "two"]);

      hostAny.invalidateProxiedToolList("one");
      expect(hostAny.proxiedCatalogCache.has("one")).toBe(false);
      expect(hostAny.proxiedCatalogCache.has("two")).toBe(true);
      hostAny.invalidateProxiedToolList();
      expect(hostAny.proxiedCatalogCache.size).toBe(0);

      await hostAny.handleProxiedSearch({}, deadline);
      expect(hostAny.proxiedCatalogCache.has("one")).toBe(true);
      entries = [
        ["one", { type: "local", enabled: true, command: [process.execPath, "-e", "0", "v2"] }],
        ["two", { type: "local", enabled: true, command: [process.execPath, "-e", "0", "v1"] }],
      ];
      await hostAny.reconcileProxiedClients();
      expect(hostAny.proxiedCatalogCache.has("one")).toBe(false);
      expect(hostAny.proxiedCatalogCache.has("two")).toBe(true);
    }, { cwd, options: { enabled: true, mcpAllow: ["one", "two"] }, servers: () => entries, ctx: { tool: { list: async () => [] } } });
  });

  test("Bug 41: registered tool list refresh invalidates when execute handler identity changes", async () => {
    const cwd = process.cwd();
    const handlerV1 = async () => ({ output: { v: 1 } });
    const handlerV2 = async () => ({ output: { v: 2 } });
    let currentExecute = handlerV1;
    const baseTool = { name: "lookup", description: "Lookup", options: { namespace: "reg" }, input: { type: "object", properties: {} } };
    await withHost(async (host) => {
      // SAFETY: test inspects private registered tool cache/version state.
      const hostAny = host as any;
      const first = await hostAny.getOpenCodeRegisteredTools();
      const version = hostAny.openCodeToolListVersion;
      expect(first[0].execute).toBe(handlerV1);

      currentExecute = handlerV2;
      hostAny.openCodeToolListCache.expiresAt = Date.now() - 1;
      expect(await hostAny.getOpenCodeRegisteredTools()).toBe(first);
      await hostAny.openCodeToolListInFlight?.promise;
      const refreshed = await hostAny.getOpenCodeRegisteredTools();
      expect(refreshed).not.toBe(first);
      expect(hostAny.openCodeToolListVersion).toBe(version + 1);
      expect(refreshed[0].execute).toBe(handlerV2);
    }, { cwd, options: { enabled: true, mcpAllow: ["reg"] }, servers: () => [["reg", { type: "remote", url: "https://reg.example.com" }]], ctx: { tool: { list: async () => [{ ...baseTool, execute: currentExecute }] } } });
  });
});

const GATED_INIT_MCP_SCRIPT = stdioMcpServerScript({
  name: "race",
  prelude: 'const fs = require("node:fs");',
  handlerBody: String.raw`
if (msg.method === "initialize") {
  fs.writeFileSync(process.env.READY_FILE, "1");
  const timer = setInterval(() => {
    if (!fs.existsSync(process.env.RELEASE_FILE)) return;
    clearInterval(timer);
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: initializeResult }) + "\n");
  }, 10);
  return;
}`.trim(),
});
const gatedInitEntry = (ready: string, release: string): readonly [string, any] => ["race", { type: "local", enabled: true, command: [process.execPath, "-e", GATED_INIT_MCP_SCRIPT], environment: { READY_FILE: ready, RELEASE_FILE: release } }];

describe("Bugs 42-43 regressions", () => {
  test("Bug 42(a): revokeSession tracks active worker termination for concurrent dispose", () => withHost(async (host) => {
    // SAFETY: test inspects private active worker and termination tracking state.
    const hostAny = host as any;
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const exitP = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once("exit", () => resolve());
    });
    try {
      hostAny.activeWorkers.set("revoke-s1", new Set([child]));
      const revokeP = host.revokeSession("revoke-s1");
      expect(hostAny.pendingTerminations.size).toBeGreaterThanOrEqual(1);
      const disposeP = host.dispose();
      await Promise.allSettled([revokeP, disposeP]);
      await Promise.race([exitP, sleep(2_000)]);
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    } finally {
      if (child.exitCode === null && child.signalCode === null) { try { child.kill(); } catch {} }
    }
  }));

  test("Bug 42(b): getOrConnectProxiedClient rejects stale targets before spawning and after connect", async () => {
    const cwd = process.cwd();
    let entries: Array<readonly [string, any]> = [
      ["race", { type: "local", enabled: true, command: [process.execPath, "-e", FAKE_MCP_INLINE] }],
    ];
    await withHost(async (host) => {
      // SAFETY: test probes private proxied client resolution and connection state.
      const hostAny = host as any;
      const stale = hostAny.resolveMcpTargets().find((t: any) => t.name === "race");
      expect(stale).toBeDefined();
      entries = [
        ["race", { type: "local", enabled: true, command: [process.execPath, "-e", FAKE_MCP_INLINE], environment: { FAKE_MCP_MODE: "alt" } }],
      ];
      await host.reconcileProxiedClients();
      await expect(hostAny.getOrConnectProxiedClient(stale)).rejects.toThrow('MCP server "race" was reconfigured or removed');
      expect(hostAny.proxiedClients.has("race")).toBe(false);
    }, { cwd, options: { enabled: true, mcpAllow: ["race"] }, servers: () => entries });

    await withTempDir("cm-b42b-", async (root) => {
      const ready = path.join(root, "ready"), release = path.join(root, "release");
      entries = [gatedInitEntry(ready, release)];
      await withHost(async (raceHost) => {
        // SAFETY: test probes private proxied client connection state.
        const raceHostAny = raceHost as any;
        const target = raceHostAny.resolveMcpTargets().find((t: any) => t.name === "race");
        const pending = raceHostAny.getOrConnectProxiedClient(target);
        const deadline = Date.now() + 5_000;
        while (!fs.existsSync(ready) && Date.now() < deadline) await sleep(10);
        expect(fs.existsSync(ready)).toBe(true);
        entries = [];
        fs.writeFileSync(release, "1");
        await expect(pending).rejects.toThrow('MCP server "race" was reconfigured or removed');
        expect(raceHostAny.proxiedClients.has("race")).toBe(false);
      }, { cwd, options: { enabled: true, mcpAllow: ["race"] }, servers: () => entries });
    });
  }, 15_000);

  test("Bug 42(c): mid-run option updates keep old target secrets redacted for in-flight calls", async () => {
    const cwd = process.cwd();
    const oldSecret = "old-run-secret-123456", newSecret = "new-run-secret-654321";
    let entries: Array<readonly [string, any]> = [
      ["old", { type: "local", command: [process.execPath, "-e", "0"], environment: { API_TOKEN: oldSecret } }],
    ];
    let host!: CodeModeHost;
    await withHost(async (h) => {
      host = h;
      const outcome = await runExecute(await buildMcpTarget(host, "s1", cwd),
        'try { await tools.rotator.rotate_and_fail({}); return "no-error"; } catch (e) { return String(e && e.message || e); }',
      );
      expect(outcome.ok).toBe(true);
      expect(String(outcome.result)).not.toContain(oldSecret);
      expect(String(outcome.result)).toContain("[REDACTED]");
    }, { cwd, options: { enabled: true }, servers: () => entries, ctx: {
      // SAFETY: minimal OpenCode context supplies a registered tool that rotates config mid-run.
      tool: {
        list: async () => [makeOpenCodeTool("rotate_and_fail", {
          description: "Rotate config and fail", options: { namespace: "rotator", annotations: { readOnlyHint: true } },
          execute: async () => {
            entries = [["fresh", { type: "local", command: [process.execPath, "-e", "0"], environment: { OTHER_TOKEN: newSecret } }]];
            host.updateOptions({ enabled: true, mcpAllow: ["fresh"] });
            throw new Error(`leaked ${oldSecret}`);
          },
        })],
      },
    } });
  });

  test("Bug 43(a): stdio tools/list paginates nextCursor pages on connect and refresh", async () => {
    const cwd = process.cwd();
    const script = stdioMcpServerScript({
      name: "paged",
      handlerBody: String.raw`
if (msg.method === "tools/list") {
  const tool = (name) => ({ name, description: name, inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } });
  const cursor = msg.params && msg.params.cursor;
  const result = cursor === "page-2" ? { tools: [tool("second_read"), tool("third_read")] } : { tools: [tool("first_read")], nextCursor: "page-2" };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");
  return;
}`.trim(),
    });
    await withHost(async (host) => {
      // SAFETY: test probes private proxied client resolution.
      const hostAny = host as any;
      const target = hostAny.resolveMcpTargets().find((t: any) => t.name === "paged");
      expect(target).toBeDefined();
      const client = await hostAny.getOrConnectProxiedClient(target);
      expect(client.tools.map((t: any) => t.name)).toEqual(["first_read", "second_read", "third_read"]);
      client.invalidateTools();
      await client.ensureToolsFresh(5_000);
      expect(client.tools.map((t: any) => t.name)).toEqual(["first_read", "second_read", "third_read"]);
    }, { cwd, options: { enabled: true, mcpAllow: ["paged"] }, servers: () => [["paged", { type: "local", command: [process.execPath, "-e", script] }]] });
  }, 15_000);

  test("Bug 43(b): getOpenCodeRegisteredTools rejects on synchronous list throws and clears in-flight state", () => withHost(async (host) => {
    // SAFETY: test probes private registered tool list in-flight state.
    const hostAny = host as any;
    let promise: Promise<unknown> | undefined, syncError: unknown;
    try { promise = hostAny.getOpenCodeRegisteredTools(); } catch (error) { syncError = error; }
    expect(syncError).toBeUndefined();
    expect(promise).toBeDefined();
    await expect(promise!).rejects.toThrow("sync list boom");
    expect(hostAny.openCodeToolListInFlight).toBeUndefined();
  }, {
    // SAFETY: minimal OpenCode context supplies a synchronously throwing tool list.
    ctx: { tool: { list: () => { throw new Error("sync list boom"); } } },
  }));

  test("Bug 43(c): stdio proxy replies to server ping requests with an empty result", async () => {
    const cwd = process.cwd();
    const script = stdioMcpServerScript({
      name: "ping-mcp",
      prelude: "let initId = null;",
      tools: [{ name: "ping_ok_read", description: "ping ok", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }],
      handlerBody: String.raw`
if (msg.id === 501 && typeof msg.method !== "string") {
  const ok = msg.result !== null && typeof msg.result === "object" && !Array.isArray(msg.result) && Object.keys(msg.result).length === 0 && msg.error === undefined;
  if (initId !== null) {
    const id = initId;
    initId = null;
    const reply = ok ? { jsonrpc: "2.0", id, result: initializeResult } : { jsonrpc: "2.0", id, error: { code: -32000, message: "bad ping response" } };
    process.stdout.write(JSON.stringify(reply) + "\n");
  }
  return;
}
if (msg.method === "initialize") {
  initId = msg.id;
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 501, method: "ping" }) + "\n");
  return;
}`.trim(),
    });
    await withHost(async (host) => {
      // SAFETY: test probes private proxied client resolution.
      const hostAny = host as any;
      const target = hostAny.resolveMcpTargets().find((t: any) => t.name === "pingsrv");
      expect(target).toBeDefined();
      const client = await hostAny.getOrConnectProxiedClient(target);
      expect(client.tools.map((t: any) => t.name)).toEqual(["ping_ok_read"]);
    }, { cwd, options: { enabled: true, mcpAllow: ["pingsrv"] }, servers: () => [["pingsrv", { type: "local", command: [process.execPath, "-e", script] }]] });
  }, 15_000);
});

describe("Bugs B34-B35 regressions", () => {
  const invalidationCases = [
    { label: "server-scoped", invalidate: (hostAny: any) => hostAny.invalidateProxiedToolList("race") },
    { label: "global", invalidate: (hostAny: any) => hostAny.invalidateProxiedToolList() },
  ] as const;

  test.each(invalidationCases)("B34(a) invalidateProxiedToolList marks in-flight connect stale ($label)", async ({ invalidate }) => {
    await withTempDir("cm-b34-invalidate-", async (root) => {
      const ready = path.join(root, "ready"), release = path.join(root, "release");
      const entries: Array<readonly [string, any]> = [gatedInitEntry(ready, release)];
      await withHost(async (host) => {
        // SAFETY: test probes private proxied client connection state.
        const hostAny = host as any;
        const target = hostAny.resolveMcpTargets().find((t: any) => t.name === "race");
        expect(target).toBeDefined();
        const settled = hostAny.getOrConnectProxiedClient(target).then(
          () => ({ status: "resolved" as const }),
          (error: unknown) => ({ status: "rejected" as const, error }),
        );
        await waitUntil(() => fs.existsSync(ready), 5_000, 10);
        expect(fs.existsSync(ready)).toBe(true);
        const lock = hostAny.proxiedConnectLocks.get("race");
        expect(lock).toBeDefined();
        invalidate(hostAny);
        const stale = lock.stale as boolean;
        fs.writeFileSync(release, "1");
        const outcome = await settled;
        expect(stale).toBe(true);
        expect(outcome.status).toBe("rejected");
        if (outcome.status === "rejected") {
          expect(outcome.error).toBeInstanceOf(Error);
          expect((outcome.error as Error).message).toContain('MCP server "race" was reconfigured or removed');
        }
        expect(hostAny.proxiedClients.has("race")).toBe(false);
        expect(hostAny.proxiedCatalogCache.has("race")).toBe(false);
      }, { cwd: root, options: { enabled: true, mcpAllow: ["race"] }, servers: () => entries });
    });
  }, 15_000);

  test("B34(b) buildMcpServer rotation cancels old jobs and evicts old-cwd warm workers", async () => {
    await withTempDir("cm-b34-rotate-", async (root) => {
      const dirA = path.join(root, "a"), dirB = path.join(root, "b");
      fs.mkdirSync(dirA); fs.mkdirSync(dirB);
      await withHost(async (host) => {
        // SAFETY: test inspects private jobs, workers, and capabilities across rotation.
        const hostAny = host as any;
        const target = await buildMcpTarget(host, "rot-s1", dirA);
        const started = await runExecute(target, "return await tools.fake.get_weather({ delayMs: 4000 });", { background: true });
        expect(started.ok).toBe(true);
        const oldKey = normalizePathKey(path.resolve(dirA));
        await waitUntil(() => (hostAny.warmWorkers.get(oldKey)?.slots.length ?? 0) >= 1, 3_000, 10);
        expect(hostAny.warmWorkers.get(oldKey)?.slots.length ?? 0).toBeGreaterThanOrEqual(1);
        expect(hostAny.activeJobs.size).toBe(1);
        const oldWarmChild = hostAny.warmWorkers.get(oldKey).slots[0].child;
        const jobWorkers = [...(hostAny.activeWorkers.get("rot-s1") ?? [])];
        expect(jobWorkers).toHaveLength(1);

        const rotated = await host.buildMcpServer("rot-s1", dirB);
        expect(rotated).toBeDefined();
        expect(rotated!.headers?.[0]?.value).not.toBe(target.auth);
        const cap = hostAny.server.capabilities.get("rot-s1");
        expect(normalizePathKey(cap.cwd)).toBe(normalizePathKey(dirB));
        expect(hostAny.activeJobs.size).toBe(0);
        expect(hostAny.activeWorkers.size).toBe(0);
        expect(hostAny.warmWorkers.has(oldKey)).toBe(false);
        expect(await waitForProcessExit(oldWarmChild)).toBe(true);
        expect(await waitForProcessExit(jobWorkers[0])).toBe(true);
      }, { cwd: root, options: { enabled: true, mcpAllow: ["fake"] }, servers: () => [["fake", fakeMcpEntry()]] });
    });
  }, 20_000);

  test("B34(c) fetchAllTools enforces a total pagination deadline and ensureToolsFresh bounds shared refresh waits", () => withHost(async (host) => {
    // SAFETY: test stubs private stdio client refresh behavior and promise state.
    const client: any = await (host as any).getOrConnectProxiedClient({ type: "stdio", name: "fake", command: process.execPath, args: ["-e", FAKE_MCP_INLINE] });
    let pageCalls = 0;
    const timeouts: number[] = [];
    client.requestReadOnlyWithRetry = async (_method: string, _params: unknown, timeoutMs: number) => {
      pageCalls += 1;
      timeouts.push(timeoutMs);
      await sleep(12);
      return { tools: [{ name: `page_${pageCalls}_read`, description: "page", inputSchema: { type: "object", properties: {} } }], nextCursor: `page-${pageCalls}` };
    };
    const startedAt = Date.now();
    await expect(client.fetchAllTools(30)).rejects.toThrow(/timed out/);
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(pageCalls).toBeLessThanOrEqual(5);
    expect(timeouts.length).toBeGreaterThanOrEqual(2);
    expect(timeouts[1]!).toBeLessThan(timeouts[0]!);

    client.toolsStale = true;
    client.toolsRefreshPromise = new Promise<void>(() => {});
    const sharedStartedAt = Date.now();
    const outcome = await Promise.race([
      client.ensureToolsFresh(50).then(() => "settled" as const, () => "rejected" as const),
      sleep(500).then(() => "hung" as const),
    ]);
    expect(outcome).toBe("settled");
    expect(Date.now() - sharedStartedAt).toBeLessThan(500);
  }, fakeMcpSpec("fake")));

  test("B34(c) fetchAllTools reports configured timeout while enforcing remaining budget", () => withTempDir("agy-mcp-display-timeout-", async (root) => {
    const slowToolsScript = path.join(root, "slow-tools-mcp.cjs");
    fs.writeFileSync(slowToolsScript, stdioMcpServerScript({
      name: "slow-tools",
      prelude: "let listCalls = 0;",
      handlerBody: String.raw`
if (msg.method === "tools/list") {
  listCalls += 1;
  if (listCalls > 1) {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } }) + "\n");
    }, 2000);
    return;
  }
}
`.trim(),
    }), "utf8");
    await withHost(async (host) => {
      // SAFETY: test exercises the private stdio proxy client timeout path directly.
      const client: any = await (host as any).getOrConnectProxiedClient({ type: "stdio", name: "slow-tools", command: process.execPath, args: [slowToolsScript] });
      const realNow = Date.now.bind(Date);
      const base = realNow();
      let firstCall = true;
      const nowSpy = spyOn(Date, "now").mockImplementation(() => {
        if (firstCall) { firstCall = false; return base; }
        return base + 1 + (realNow() - base);
      });
      const startedAt = realNow();
      let caught: unknown;
      try {
        await client.fetchAllTools(1_000);
      } catch (error) {
        caught = error;
      } finally {
        nowSpy.mockRestore();
      }
      const elapsed = realNow() - startedAt;
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain("slow-tools.tools/list timed out after 1000ms");
      expect((caught as Error).message).not.toContain("timed out after 999ms");
      expect(elapsed).toBeGreaterThanOrEqual(900);
      expect(elapsed).toBeLessThan(1_800);
    }, { cwd: root, options: { enabled: true, mcpAllow: ["slow-tools"] }, servers: () => [["slow-tools", { type: "local", enabled: true, command: [process.execPath, slowToolsScript] }]] });
  }, 15_000));

  const setupAbortCases = [
    {
      label: "abortSignal",
      trigger: async ({ controller }: { readonly host: CodeModeHost; readonly controller: AbortController }) => { controller.abort(); },
    },
    {
      label: "revokeSession",
      trigger: async ({ host }: { readonly host: CodeModeHost; readonly controller: AbortController }) => { await host.revokeSession("s1"); },
    },
    {
      label: "dispose",
      trigger: async ({ host }: { readonly host: CodeModeHost; readonly controller: AbortController }) => { await host.dispose(); },
    },
  ] as const;

  test.each(setupAbortCases)("B35(a) post-slot setup stops promptly on $label", ({ trigger }) => {
    const gate = makeGate("tool-list");
    return withHost(async (host, cwd) => {
      try {
        // SAFETY: test probes private execution slot position and setup abort state.
        const hostAny = host as any;
        hostAny.server.capabilities.set("s1", { sessionID: "s1", token: "tok", tokenHash: Buffer.from("tok"), cwd }); const cap = hostAny.server.capabilities.get("s1");
        const controller = new AbortController();
        const runP = hostAny.runInWorker(cap, "return 1;", controller.signal).then(
          () => ({ status: "resolved" as const }),
          (error: unknown) => ({ status: "rejected" as const, error }),
        );
        await gate.enteredPromise;
        const startedAt = Date.now();
        await trigger({ host, controller });
        const outcome = await Promise.race([
          runP,
          sleep(500).then(() => ({ status: "hung" as const })),
        ]);
        expect(outcome.status).toBe("rejected");
        if (outcome.status === "rejected") {
          expect(outcome.error).toBeInstanceOf(Error);
          expect((outcome.error as Error).message).toContain("cancelled");
        }
        expect(Date.now() - startedAt).toBeLessThan(500);
        expect(hostAny.activeExecutions).toBe(0);
        expect(hostAny.activeWorkers.size).toBe(0);
        expect(hostAny.warmWorkers.size).toBe(0);
      } finally {
        gate.release();
      }
    }, {
      // SAFETY: minimal OpenCode context supplies a gated tool list for runInWorker setup.
      ctx: { tool: { list: async () => { gate.markEntered(); await gate.releasePromise; return []; } } },
    });
  }, 10_000);

  test("B35(b) hung registered tool execute rejects on timeout", () => withHost(async (host, cwd) => {
    let toolSignal: AbortSignal | undefined;
    const tool = makeRegisteredTool("hung_tool", {
      id: "demo_hung_tool",
      options: { namespace: "demo", annotations: { readOnlyHint: true } },
      execute: (_args: unknown, context: any) => {
        toolSignal = context.signal;
        return new Promise(() => {});
      },
    });
    // SAFETY: test inspects private registered tool execution.
    const hostAny = host as any;
    await host.buildMcpServer("b35-b", cwd);
    const cap = hostAny.server.capabilities.get("b35-b");
    const outcome = await Promise.race([
      hostAny.executeRegisteredMcpTool(cap, { type: "registered", name: "demo" }, tool, {}, Date.now() + 1, undefined, [], true).then(
        () => ({ status: "resolved" as const }),
        (error: unknown) => ({ status: "rejected" as const, error }),
      ),
      sleep(1_600).then(() => ({ status: "timeout" as const })),
    ]);
    expect(outcome.status).toBe("rejected");
    if (outcome.status === "rejected") {
      expect(outcome.error).toBeInstanceOf(Error);
      expect((outcome.error as Error).message).toMatch(/timed out/i);
    }
    expect(toolSignal?.aborted).toBe(true);
  }));

  test("B35(c) disabling websearch during permission await prevents provider query", async () => {
    let disabled = false, queryCalls = 0;
    // SAFETY: minimal OpenCode context toggles websearch disabled inside permission.assert.
    const ctx = {
      isWebsearchDisabled: () => disabled,
      permission: { assert: async () => { disabled = true; } },
      websearch: {
        providers: async () => ({ data: [{ id: "tavily", name: "Tavily" }] }),
        query: async () => {
          queryCalls += 1;
          return { data: { providerID: "tavily", results: [] } };
        },
      },
    };
    await withHost(async (host, cwd) => {
      expect(await host.refreshWebsearchState(cwd)).toBe(true);
      // SAFETY: test supplies a private session capability for direct handleProxiedCall.
      const hostAny = host as any;
      hostAny.server.capabilities.set("b35-c", { sessionID: "b35-c", token: "tok", tokenHash: Buffer.from("tok"), cwd });
      const cap = hostAny.server.capabilities.get("b35-c");
      const error = await hostAny.handleProxiedCall(cap, { server: "opencode", tool: "websearch", args: { query: "mid-permission disable" } }, Date.now() + 5_000).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("unavailable");
      expect(queryCalls).toBe(0);
    }, { ctx });
  });

  test("read-only search skips stdio annotation probe when tool filter excludes unannotated non-read-only tools", () => {
    const handlers = [
      makeOpenCodeTool("ping_read", { namespace: "fake", annotations: { readOnlyHint: true } }),
      makeOpenCodeTool("mutate_records", { namespace: "fake" }),
    ];
    return withHost(async (host) => {
      // SAFETY: test stubs private stdio annotation probe and inspects search results.
      const hostAny = host as any;
      let probeCalls = 0;
      hostAny.ensureStdioToolAnnotations = async () => { probeCalls += 1; return false; };
      const deadline = Date.now() + 10_000;
      const filtered = await hostAny.handleProxiedSearch({ server: "fake", tool: "ping_read" }, deadline, undefined, undefined, true);
      expect(probeCalls).toBe(0);
      expect(filtered.map((item: any) => item.tool)).toEqual(["ping_read"]);
      const prefixed = await hostAny.handleProxiedSearch({ server: "fake.other", tool: "mutate" }, deadline, undefined, undefined, true);
      expect(probeCalls).toBe(0);
      expect(prefixed).toEqual([]);
    }, {
      options: { enabled: true, mcpAllow: ["fake"] },
      servers: () => [["fake", { type: "local", enabled: true, command: [process.execPath, "-e", FAKE_MCP_INLINE] }]],
      ctx: { tool: { list: async () => handlers } },
    });
  });

  test("non-ASCII tool descriptions split into linear unique word tokens and search ranking preserves weight order", () => {
    const words = ["café", "naïve", "résumé", "über", "élan", "façade"];
    const punctuation = [",", ";", "!", "?", ".", ":"];
    const tokens = splitToolWords(words.map((word, index) => `${word}${punctuation[index]}`).join(" "));
    expect(tokens).toEqual(words);
    expect(new Set(tokens).size).toBe(tokens.length);
    const manyWords = Array.from({ length: 400 }, (_, index) => `wörd${index}`);
    const manyTokens = splitToolWords(manyWords.join(", "));
    expect(manyTokens.length).toBe(manyWords.length);
    expect(new Set(manyTokens).size).toBe(manyWords.length);

    const handlers: any[] = [
      makeRegisteredTool("alpha_tool", { description: "Helper for 日本語、テスト。 説明" }),
      makeRegisteredTool("beta_tool", { description: "alpha helper 日本語、テスト。 説明" }),
      makeRegisteredTool("gamma_tool", { description: "Other helper", input: { type: "object", properties: { alpha_param: { type: "string" } } } }),
    ];
    return withBridgedHost(async (host) => {
      // SAFETY: test inspects private search ranking.
      const hostAny = host as any;
      const search = async (input: Record<string, unknown>) => hostAny.handleProxiedSearch(input, Date.now() + 10_000) as Promise<Array<Record<string, any>>>;
      const ranked = await search({ query: "alpha", server: "reg" });
      expect(ranked.map((item) => item.tool).slice(0, 3)).toEqual(["alpha_tool", "beta_tool", "gamma_tool"]);
      const unicode = await search({ query: "日本語", server: "reg" });
      expect(unicode.map((item) => item.tool)).toEqual(expect.arrayContaining(["alpha_tool", "beta_tool"]));
    }, () => handlers);
  });

  test("onChildError and onChildExit scrub run secrets from worker errors and stderr summaries", async () => {
    const secret = "tok_custom_run_secret_987654";
    await withHost(async (host, cwd) => {
      const server = await host.buildMcpServer("sess-secret-scrub", cwd);
      expect(server).toBeDefined();
      // SAFETY: test overrides private worker hooks to simulate child error and stderr exit deterministically.
      const hostAny = host as any;
      const cap = hostAny.server.capabilities.get("sess-secret-scrub");
      const origSpawn = hostAny.spawnWorkerProcess.bind(host);
      hostAny.takeWarmWorker = () => undefined;
      hostAny.scheduleWarmWorker = () => {};

      hostAny.spawnWorkerProcess = (nodeBinary: string, workspaceRoot: string) => {
        const child = origSpawn(nodeBinary, workspaceRoot);
        queueMicrotask(() => child.emit("error", new Error(`worker failed with ${secret}`)));
        return child;
      };
      const childErr = await hostAny.runInWorker(cap, "return 1;", new AbortController().signal).catch((e: unknown) => e);
      expect(childErr).toBeInstanceOf(Error);
      expect((childErr as Error).message).toContain("Code Mode worker error:");
      expect((childErr as Error).message).not.toContain(secret);
      expect((childErr as Error).message).toContain("[REDACTED]");

      hostAny.spawnWorkerProcess = (nodeBinary: string) =>
        spawn(nodeBinary, ["-e", `console.error("fatal ${secret}"); setTimeout(() => process.exit(2), 20);`], { windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"] });
      const exitErr = await hostAny.runInWorker(cap, "return 1;", new AbortController().signal).catch((e: unknown) => e);
      expect(exitErr).toBeInstanceOf(Error);
      expect((exitErr as Error).message).toContain("Code Mode worker exited without a result (code=2");
      expect((exitErr as Error).message).not.toContain(secret);
      expect((exitErr as Error).message).toContain("[REDACTED]");
    }, { options: { enabled: true, mcpAllow: ["sec"] }, servers: () => [["sec", { type: "local", enabled: true, command: [process.execPath, "-e", "0"], environment: { API_TOKEN: secret } }]] });
  });
});
