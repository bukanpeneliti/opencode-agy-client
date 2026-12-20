import { describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CodeModeHost, isTransientMcpError } from "../src/code-mode-host.js";
import {
  CODE_MODE_BACKGROUND_TIMEOUT_MS,
  CODE_MODE_MAX_OUTPUT_BYTES,
  buildForwardedMcpServers,
  clearCodeModeRuntimeCache,
  isSafeMcpIdentifier,
  parseClampedTimeoutMs,
  prewarmCodeModeRuntime,
  resolveCodeModeMcpTargets,
  resolveCodeModeRuntimeDiagnostic,
  resolveCodeModeRuntimeDiagnosticAsync,
  resolveNodeBinary,
  type CodeModeRuntimeProbeResult,
} from "../src/code-mode-config.js";
import { buildCodeModeInstructionBlock, formatCodeModeToolOutput } from "../src/session-tools.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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
          tools: [
            tool("zebra_read", { readOnlyHint: true }),
            tool("../secret", { readOnlyHint: true }),
            tool("alpha_read", { readOnlyHint: true }),
            tool("dir/tool", { readOnlyHint: true }),
            tool("bad\\ntool", { readOnlyHint: true }),
            tool("get_thing", { readOnlyHint: true })
          ]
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

async function callRpcRaw(target: { readonly url: string; readonly auth: string }, method: string, params: Record<string, unknown> = {}): Promise<any> {
  const res = await fetch(target.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: target.auth },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return JSON.parse(await res.text());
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

describe("CodeModeHost live MCP reconciliation and notification scenarios", () => {
  test("reconcileProxiedClients updates live servers without interrupting unchanged active calls", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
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
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("reconcile racing dispose settles and leaves no proxied clients, workers, or live server", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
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
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("catalog invalidation and list_changed notifications refresh tools while concurrent calls survive", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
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
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("websearch toggle during in-flight provider lookup resets state and tracks enablement", async () => {
    const s = makeScenarioHost();
    const state = s.state;
    try {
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
    } finally {
      state.websearchDisabled = false;
      state.providersDelayMs = 0;
      await s.host.dispose().catch(() => {});
    }
  });

  test("execute with background: true returns a running job and delivers a scrubbed completion notice", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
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
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("execute with background: true and a syntax error rejects without a jobId or background notice", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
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
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("execute with background: true and valid fast code returns a running job and notifies on completion", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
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
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("execute exceeding foreground timeout hands off to background and notifies on completion", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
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
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("background completion notices are capped to CODE_MODE_MAX_OUTPUT_BYTES", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
      const res = await runExecute(target, 'return "y".repeat(512 * 1024 - 64);', { background: true });
      expect(res.ok).toBe(true);
      await waitForSynthetic(s.state);
      const text = String(s.state.syntheticCalls[0]!.text ?? "");
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(512 * 1024);
      expect(text).toContain(`<background-result kind="codemode" jobId="${res.result.jobId}">`);
      expect(text).toContain("truncated: background result exceeds");
      expect(text.endsWith("</background-result>")).toBe(true);
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("buildBackgroundResultText keeps head and tail with UTF-8 safety so trailing logs and completedCalls survive", () => {
    const s = makeScenarioHost();
    try {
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
    } finally {
      void s.host.dispose().catch(() => {});
    }
  });

  test("invalidateProxiedToolList and reconcileProxiedClients preserve unrelated OpenCode list caches while updateOptions and dispose clear them", async () => {
    const s = makeScenarioHost();
    try {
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
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("cancel terminates an active background job, suppresses its notice, and rejects cross-session cancel", async () => {
    const s = makeScenarioHost();
    try {
      const s1Server = await s.host.buildMcpServer("s1", s.cwd);
      const s2Server = await s.host.buildMcpServer("s2", s.cwd);
      expect(s1Server).toBeDefined();
      expect(s2Server).toBeDefined();
      const s1 = { url: s1Server!.url, auth: s1Server!.headers?.[0]?.value ?? "" };
      const s2 = { url: s2Server!.url, auth: s2Server!.headers?.[0]?.value ?? "" };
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
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("tools/list includes the read-only wait tool and documents wait in tool and instruction text", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
      const listed = await callRpcRaw(target, "tools/list", {});
      const names = (listed.result.tools as Array<{ name: string }>).map((t) => t.name);
      expect(names).toContain("execute");
      expect(names).toContain("wait");
      expect(names).toContain("cancel");
      const waitTool = (listed.result.tools as any[]).find((t) => t.name === "wait");
      expect(waitTool.title).toBe("Wait for Code Mode Job");
      expect(waitTool.description).toContain("Wait for a background Code Mode job belonging to this session to finish and return its result in-turn without a duplicate <background-result> notification.");
      expect(waitTool.description).toContain("Omit jobId to wait for the next active background Code Mode job in this session.");
      expect(waitTool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false });
      expect(waitTool.inputSchema.properties.jobId.description).toContain("Optional background Code Mode job ID returned by execute");
      expect(waitTool.inputSchema.properties.timeoutMs.type).toBe("integer");
      expect(waitTool.inputSchema.properties.timeoutMs.minimum).toBe(1);
      expect(waitTool.inputSchema.properties.timeoutMs.maximum).toBe(270_000);
      expect(waitTool.inputSchema.properties.timeoutMs.description).toBe("Maximum wait time in milliseconds (default 120000, max 270000).");
      const hostAny = s.host as any;
      expect(hostAny.buildToolDefinition([]).description).toContain("Background jobs can be awaited with wait({ jobId?, timeoutMs? }) (which claims the result without a duplicate notice) or stopped with cancel({ jobId }).");
      expect(buildCodeModeInstructionBlock([], [])).toContain("can be awaited in-turn with `wait({ jobId?, timeoutMs? })` (suppressing the duplicate notification)");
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
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("wait({ jobId }) on a running background job returns its output in-turn and suppresses the background notice", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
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
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("wait({}) returns the first completing background job, suppresses only that notice, then reports idle", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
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
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("wait timeout detaches cleanly, the job later delivers its notice, and a later wait returns the cached notified result", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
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
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("cancel while wait is pending wakes wait with cancelled and delivers no background notice", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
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
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("wait isolates sessions for active and completed jobs", async () => {
    const s = makeScenarioHost();
    try {
      const s1Server = await s.host.buildMcpServer("s1", s.cwd);
      const s2Server = await s.host.buildMcpServer("s2", s.cwd);
      expect(s1Server).toBeDefined();
      expect(s2Server).toBeDefined();
      const s1 = { url: s1Server!.url, auth: s1Server!.headers?.[0]?.value ?? "" };
      const s2 = { url: s2Server!.url, auth: s2Server!.headers?.[0]?.value ?? "" };
      const active = await runExecute(s1, 'await tools.fake.get_weather({ delayMs: 900 }); return { active: true };', { background: true });
      expect(active.ok).toBe(true);
      const activeJobId = active.result.jobId as string;
      const crossActive = await runWait(s2, { jobId: activeJobId });
      expect(crossActive.ok).toBe(false);
      expect(String(crossActive.error)).toContain(`Code Mode background job not found: ${activeJobId}`);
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
      expect(String(crossCompleted.error)).toContain(`Code Mode background job not found: ${completedJobId}`);
      const own = await runWait(s1, { jobId: completedJobId });
      expect(own.ok).toBe(true);
      expect(own.result).toEqual({ status: "completed", jobId: completedJobId, output: { result: { crossCompleted: true } }, alreadyNotified: true });
      expect(s.state.syntheticCalls.length).toBe(1);
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("wait on a foreground job is rejected", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
      const hostAny = s.host as any;
      const foregroundP = runExecute(target, 'await tools.fake.get_weather({ delayMs: 700 }); return { foreground: true };');
      const deadline = Date.now() + 5_000;
      let jobId = "";
      while (Date.now() < deadline) {
        const job = [...hostAny.activeJobs.values()][0];
        if (job && !job.backgrounded) { jobId = job.jobId as string; break; }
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
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("revokeSession rejects an in-flight wait and clears completed jobs for the session", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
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
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("revokeSession terminates active background jobs and suppresses completion notices", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
      const res = await runExecute(target, 'const r = await tools.fake.get_weather({ delayMs: 600 }); return r.ok ? "revoked" : "unexpected";', { background: true });
      expect(res.ok).toBe(true);
      expect((s.host as any).activeJobs.has(res.result.jobId)).toBe(true);
      await s.host.revokeSession("s1");
      expect((s.host as any).activeJobs.size).toBe(0);
      expect((s.host as any).activeWorkers.size).toBe(0);
      await sleep(800);
      expect(s.state.syntheticCalls.length).toBe(0);
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("dispose terminates active background jobs and suppresses completion notices", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
      const res = await runExecute(target, 'const r = await tools.fake.get_weather({ delayMs: 600 }); return r.ok ? "disposed" : "unexpected";', { background: true });
      expect(res.ok).toBe(true);
      expect((s.host as any).activeJobs.has(res.result.jobId)).toBe(true);
      expect(await settleWithin([s.host.dispose()], 3_000)).toBe("settled");
      expect((s.host as any).activeJobs.size).toBe(0);
      expect((s.host as any).activeWorkers.size).toBe(0);
      await sleep(800);
      expect(s.state.syntheticCalls.length).toBe(0);
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("MCP JSON text parsing preserves sensitive keys and prefers structured content and errors", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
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
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("models tool schema and runtime validation accept all OpenCode v2 model types", async () => {
    const cwd = process.cwd();
    const listed: any[] = [];
    const host = new CodeModeHost(
      cwd,
      { enabled: true },
      () => [],
      { model: { list: async (input: any) => { listed.push(input); return { data: [] }; } } } as any,
      () => "build",
    );
    try {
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
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("sessionID is forwarded from the capability to the worker script without the capability token", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("ses_forward_1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
      const token = target.auth.replace(/^Bearer /, "");
      const body = await callExecute(target, "return { sid: sessionID, tokenType: typeof token };");
      const outcome = parseToolOutcome(body);
      expect(outcome.ok).toBe(true);
      expect(outcome.result).toEqual({ sid: "ses_forward_1", tokenType: "undefined" });
      expect(body).not.toContain(token);
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test('tools.opencode.models({ type: "speech" }) lists speech models', async () => {
    const cwd = process.cwd();
    const listed: any[] = [];
    const host = new CodeModeHost(
      cwd,
      { enabled: true },
      () => [],
      {
        model: {
          list: async (input: any) => {
            listed.push(input);
            return { data: [{ id: "tts-1", providerID: "p", name: "Talk", type: "speech", status: "active" }] };
          },
        },
      } as any,
      () => "build",
    );
    try {
      const server = await host.buildMcpServer("s1", cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
      const outcome = await runExecute(target, 'return await tools.opencode.models({ type: "speech" });');
      expect(outcome.ok).toBe(true);
      expect(listed[0].types).toEqual(["speech"]);
      expect(outcome.result.total).toBe(1);
      expect(outcome.result.providers[0].models[0]).toMatchObject({ id: "p/tts-1", modelID: "tts-1", name: "Talk" });
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("tools.opencode.skills filters virtual skill:// MCP skills with empty content", async () => {
    const cwd = process.cwd();
    const host = new CodeModeHost(
      cwd,
      { enabled: true },
      () => [],
      {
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
      } as any,
      () => "build",
    );
    try {
      const server = await host.buildMcpServer("s1", cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
      const outcome = await runExecute(target, "return await tools.opencode.skills({});");
      expect(outcome.ok).toBe(true);
      expect(outcome.result.skills.map((skill: any) => skill.id)).toEqual(["normal", "inline-skill"]);
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("handleProxiedCall rejects revoked session capabilities before dispatch", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const host = s.host as any;
      const cap = host.server.capabilities.get("s1");
      expect(cap).toBeDefined();
      await s.host.revokeSession("s1");
      const err = await host.handleProxiedCall(cap, { server: "opencode", tool: "models", args: {} }, Date.now() + 5_000).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(String((err as Error).message)).toContain("revoked");
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("idle reaper skips busy proxied clients and reaps idle ones", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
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
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("queued caller aborting via abortSignal exits immediately without waiting for the queue timeout", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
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
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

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

  test("isSafeMcpIdentifier rejects unsafe names and accepts normal names with spaces or hyphens", () => {
    for (const name of ["my-server", "my server", "get_weather", "a.b", "alpha"]) {
      expect(isSafeMcpIdentifier(name)).toBe(true);
    }
    for (const name of ["../escape", "foo/bar", "foo\\bar", "bad\x00name", "bad\ntool", ".", "..", "a..b", "", "   "]) {
      expect(isSafeMcpIdentifier(name)).toBe(false);
    }
    expect(isSafeMcpIdentifier(42 as any)).toBe(false);
    expect(isSafeMcpIdentifier(undefined as any)).toBe(false);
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

  test("CodeModeHost skips unsafe registered MCP tool names and returns deterministic tool ordering", async () => {
    const cwd = process.cwd();
    const makeHandler = (name: string) => ({
      name,
      description: name,
      annotations: { readOnlyHint: true },
      options: { namespace: "regsafe" },
      input: { type: "object", properties: {} },
      execute: async () => ({ output: { ok: true } }),
    });
    const handlers: any[] = [
      makeHandler("zebra_read"),
      makeHandler("../secret"),
      makeHandler("alpha_read"),
      makeHandler("dir/tool"),
      makeHandler("bad\ntool"),
      makeHandler("get_thing"),
    ];
    const host = new CodeModeHost(
      cwd,
      { enabled: true, mcpAllow: ["regsafe"] },
      () => [["regsafe", { type: "remote", url: "https://mcp.example.com" }]],
      { tool: { list: async () => handlers } } as any,
      () => "build",
    );
    try {
      const server = await host.buildMcpServer("s1", cwd);
      expect(server).toBeDefined();
      const hostAny = host as any;
      const found = await hostAny.handleProxiedSearch({ server: "regsafe" }, Date.now() + 10_000) as Array<Record<string, any>>;
      expect(found.map((item) => item.tool)).toEqual(["alpha_read", "get_thing", "zebra_read"]);
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("CodeModeHost skips unsafe stdio MCP tool names and returns deterministic tool ordering", async () => {
    const cwd = process.cwd();
    const host = new CodeModeHost(
      cwd,
      { enabled: true, mcpAllow: ["unsafemcp"] },
      () => [["unsafemcp", { type: "local", enabled: true, command: [process.execPath, "-e", FAKE_MCP_INLINE], environment: { FAKE_MCP_MODE: "unsafe-names" } }]],
      undefined,
      () => "build",
    );
    try {
      const server = await host.buildMcpServer("s1", cwd);
      expect(server).toBeDefined();
      const hostAny = host as any;
      const found = await hostAny.handleProxiedSearch({ server: "unsafemcp" }, Date.now() + 30_000) as Array<Record<string, any>>;
      expect(found.map((item) => item.tool)).toEqual(["alpha_read", "get_thing", "zebra_read"]);
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("protocol 2026-07-28 rejects the Code Mode stdio fallback proxy with a clear error", async () => {
    const cwd = process.cwd();
    const host = new CodeModeHost(
      cwd,
      { enabled: true, mcpAllow: ["future"] },
      () => [["future", { type: "local", command: [process.execPath, "-e", FAKE_MCP_INLINE], protocol: "2026-07-28" }]],
      undefined,
      () => "build",
    );
    try {
      const server = await host.buildMcpServer("s1", cwd);
      expect(server).toBeDefined();
      const hostAny = host as any;
      const cap = hostAny.server.capabilities.get("s1");
      const err = await hostAny
        .handleProxiedCall(cap, { server: "future", tool: "get_weather", args: {} }, Date.now() + 5_000)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(String((err as Error).message)).toContain('protocol: "2026-07-28"');
      expect(String((err as Error).message)).toContain("stdio fallback proxy");
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("missing required registered MCP argument includes summarized input signature", async () => {
    const cwd = process.cwd();
    let executed = 0;
    const handler: any = {
      name: "lookup",
      description: "Lookup",
      options: { namespace: "reg" },
      input: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer" } }, required: ["query"] },
      execute: async () => {
        executed += 1;
        return {};
      },
    };
    const host = new CodeModeHost(
      cwd,
      { enabled: true, mcpAllow: ["reg"] },
      () => [["reg", { type: "remote", url: "https://mcp.example.com" }]],
      { tool: { list: async () => [handler] } } as any,
      () => "build",
    );
    try {
      const server = await host.buildMcpServer("s1", cwd);
      expect(server).toBeDefined();
      const hostAny = host as any;
      const cap = hostAny.server.capabilities.get("s1");
      const err = await hostAny
        .handleProxiedCall(cap, { server: "reg", tool: "lookup", args: {} }, Date.now() + 5_000)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TypeError);
      expect(String((err as Error).message)).toContain("Missing required argument: query");
      expect(String((err as Error).message)).toContain('Expected input: {"query":"string (required)","limit":"integer"}');
      expect(executed).toBe(0);
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("registered MCP tool calls reject invalid types and enum values with Expected input while allowing valid extra keys", async () => {
    const cwd = process.cwd();
    const executed: Array<Record<string, unknown>> = [];
    const handler: any = {
      name: "lookup",
      description: "Lookup",
      options: { namespace: "reg" },
      input: {
        type: "object",
        properties: {
          query: { type: "string" },
          limit: { type: "integer" },
          enabled: { type: "boolean" },
          tags: { type: "array" },
          opts: { type: "object" },
          mode: { type: "string", enum: ["fast", "slow"] },
        },
        required: ["query"],
      },
      execute: async (args: Record<string, unknown>) => {
        executed.push(args);
        return { output: { ok: true } };
      },
    };
    const host = new CodeModeHost(
      cwd,
      { enabled: true, mcpAllow: ["reg"] },
      () => [["reg", { type: "remote", url: "https://mcp.example.com" }]],
      { tool: { list: async () => [handler] } } as any,
      () => "build",
    );
    try {
      const server = await host.buildMcpServer("s1", cwd);
      expect(server).toBeDefined();
      const hostAny = host as any;
      const cap = hostAny.server.capabilities.get("s1");
      const invalidCases: Array<{ readonly args: Record<string, unknown>; readonly fragment: string }> = [
        { args: {}, fragment: "Missing required argument: query" },
        { args: { query: 123 }, fragment: "Invalid argument query: expected string" },
        { args: { query: "q", limit: "2" }, fragment: "Invalid argument limit: expected integer" },
        { args: { query: "q", limit: 1.5 }, fragment: "Invalid argument limit: expected integer" },
        { args: { query: "q", enabled: "yes" }, fragment: "Invalid argument enabled: expected boolean" },
        { args: { query: "q", tags: "a" }, fragment: "Invalid argument tags: expected array" },
        { args: { query: "q", opts: [] }, fragment: "Invalid argument opts: expected object" },
        { args: { query: "q", mode: "turbo" }, fragment: 'Invalid argument mode: expected one of "fast", "slow"' },
      ];
      for (const { args, fragment } of invalidCases) {
        const err = await hostAny.handleProxiedCall(cap, { server: "reg", tool: "lookup", args }, Date.now() + 5_000).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(TypeError);
        expect(String((err as Error).message)).toContain(fragment);
        expect(String((err as Error).message)).toContain("Expected input:");
      }
      expect(executed.length).toBe(0);
      const validArgs = { query: "q", limit: 2, enabled: true, tags: ["a"], opts: { x: 1 }, mode: "fast", extra: "allowed" };
      const ok = await hostAny.handleProxiedCall(cap, { server: "reg", tool: "lookup", args: validArgs }, Date.now() + 5_000);
      expect(ok).toEqual({ ok: true });
      expect(executed).toEqual([validArgs]);
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("stdio fallback MCP tool calls reject invalid arguments with Expected input without dispatching tools/call", async () => {
    const counter = makeCounterFile("cm-validated-");
    const cwd = process.cwd();
    const host = new CodeModeHost(
      cwd,
      { enabled: true, mcpAllow: ["validated"] },
      () => [["validated", { type: "local", enabled: true, command: [process.execPath, "-e", FAKE_MCP_INLINE], environment: { FAKE_MCP_MODE: "validated", FAKE_MCP_COUNTER_FILE: counter.file } }]],
      undefined,
      () => "build",
    );
    try {
      const server = await host.buildMcpServer("s1", cwd);
      expect(server).toBeDefined();
      const hostAny = host as any;
      const cap = hostAny.server.capabilities.get("s1");
      const callValidated = (args: Record<string, unknown>) =>
        hostAny.handleProxiedCall(cap, { server: "validated", tool: "validated_lookup", args }, Date.now() + 5_000).catch((e: unknown) => e);
      const invalidCases: Array<{ readonly args: Record<string, unknown>; readonly fragment: string }> = [
        { args: {}, fragment: "Missing required argument: query" },
        { args: { query: "q", limit: "2" }, fragment: "Invalid argument limit: expected integer" },
        { args: { query: "q", enabled: "yes" }, fragment: "Invalid argument enabled: expected boolean" },
        { args: { query: "q", tags: "a" }, fragment: "Invalid argument tags: expected array" },
        { args: { query: "q", opts: [] }, fragment: "Invalid argument opts: expected object" },
        { args: { query: "q", mode: "turbo" }, fragment: 'Invalid argument mode: expected one of "fast", "slow"' },
      ];
      for (const { args, fragment } of invalidCases) {
        const err = await callValidated(args);
        expect(err).toBeInstanceOf(TypeError);
        expect(String((err as Error).message)).toContain(fragment);
        expect(String((err as Error).message)).toContain("Expected input:");
        expect(counter.read().call ?? 0).toBe(0);
      }
      const validArgs = { query: "q", limit: 2, enabled: true, tags: ["a"], opts: { x: 1 }, mode: "fast", extra: "allowed" };
      const ok = await hostAny.handleProxiedCall(cap, { server: "validated", tool: "validated_lookup", args: validArgs }, Date.now() + 5_000);
      expect(ok).toEqual({ ok: true });
      expect(counter.read().call).toBe(1);
    } finally {
      await host.dispose().catch(() => {});
      removeCounterDir(counter.dir);
    }
  });

  test("tools.opencode.models returns raw modelID alongside id", async () => {
    const cwd = process.cwd();
    const host = new CodeModeHost(
      cwd,
      { enabled: true },
      () => [],
      { model: { list: async () => ({ data: [{ id: "m-1", providerID: "p", name: "Alpha", type: "chat", status: "active" }] }) } } as any,
      () => "build",
    );
    try {
      const res = await (host as any).executeOpenCodeModels(cwd, {});
      expect(res.providers[0].models[0].id).toBe("p/m-1");
      expect(res.providers[0].models[0].modelID).toBe("m-1");
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("proxied env secrets are redacted from registered tool descriptions and worker formatError", async () => {
    const secret = "envsecretvalue123456789";
    const handler: any = {
      name: "lookup",
      description: `Lookup ${secret}`,
      options: { namespace: "secretive" },
      input: { type: "object", properties: {} },
      execute: async () => {
        throw new Error(`boom ${secret}`);
      },
    };
    const cwd = process.cwd();
    const host = new CodeModeHost(
      cwd,
      { enabled: true, mcpAllow: ["secretive"] },
      () => [["secretive", { type: "local", command: ["node"], environment: { API_TOKEN: secret } }]],
      { tool: { list: async () => [handler] } } as any,
      () => "build",
    );
    try {
      const server = await host.buildMcpServer("s1", cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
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
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("abortSignal propagates to websearch and rejects pre-aborted proxied calls", async () => {
    const cwd = process.cwd();
    let querySignal: AbortSignal | undefined;
    const host = new CodeModeHost(
      cwd,
      { enabled: true },
      () => [],
      {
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
      } as any,
      () => "build",
    );
    try {
      expect(await host.refreshWebsearchState(cwd)).toBe(true);
      const server = await host.buildMcpServer("s1", cwd);
      expect(server).toBeDefined();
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
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("aborting a proxied stdio call rejects immediately and clears client busy", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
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
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("buffered worker stdout lines after settlement do not dispatch host calls or tool events", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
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
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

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

  test("registered MCP tools fall back on non-JSON-Schema input and honor codemode description and input overrides", async () => {
    const cwd = process.cwd();
    const executed: string[] = [];
    const overrideTool: any = {
      name: "lookup",
      description: "base description",
      options: {
        namespace: "reg",
        codemode: {
          description: "override description",
          input: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
        },
      },
      input: { ast: {} },
      execute: async (args: any) => {
        executed.push("lookup:" + JSON.stringify(args));
        return { output: { ok: true } };
      },
    };
    const standardFallbackTool: any = {
      name: "get_fallback",
      description: "standard fallback description",
      options: { namespace: "reg" },
      input: { "~standard": {} },
      execute: async () => {
        executed.push("standard");
        return { output: { ok: true } };
      },
    };
    const astFallbackTool: any = {
      name: "list_fallback",
      description: "ast fallback description",
      options: { namespace: "reg" },
      input: { ast: {} },
      execute: async () => {
        executed.push("ast");
        return { output: { ok: true } };
      },
    };
    const host = new CodeModeHost(
      cwd,
      { enabled: true, mcpAllow: ["reg"] },
      () => [["reg", { type: "remote", url: "https://mcp.example.com" }]],
      { tool: { list: async () => [overrideTool, standardFallbackTool, astFallbackTool] } } as any,
      () => "build",
    );
    try {
      const server = await host.buildMcpServer("s1", cwd);
      expect(server).toBeDefined();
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
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("dispose promptly aborts a hung stdio MCP connect handshake", async () => {
    const cwd = process.cwd();
    const host = new CodeModeHost(
      cwd,
      { enabled: true, mcpAllow: ["hung"] },
      () => [["hung", { type: "local", command: [process.execPath, "-e", "process.stdin.resume(); setInterval(() => {}, 1000);"], timeout: { startup: 30_000 } }]],
      undefined,
      () => "build",
    );
    let call: Promise<unknown> | undefined;
    try {
      const server = await host.buildMcpServer("s1", cwd);
      expect(server).toBeDefined();
      const hostAny = host as any;
      const cap = hostAny.server.capabilities.get("s1");
      call = hostAny
        .handleProxiedCall(cap, { server: "hung", tool: "get_weather", args: {} }, Date.now() + 60_000)
        .catch((e: unknown) => e);
      const deadline = Date.now() + 3_000;
      while (!hostAny.proxiedConnectLocks.has("hung") && Date.now() < deadline) await sleep(10);
      expect(hostAny.proxiedConnectLocks.has("hung")).toBe(true);
      const startedAt = Date.now();
      await host.dispose();
      expect(Date.now() - startedAt).toBeLessThan(3_000);
      const err = await call;
      expect(err).toBeInstanceOf(Error);
      expect(String((err as Error).message)).toMatch(/abort|disposed/i);
    } finally {
      await host.dispose().catch(() => {});
      await call;
    }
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

  test("handleProxiedSearch exact paths short-circuit and camelCase, prefix, and stem queries rank matches", async () => {
    const cwd = process.cwd();
    const host = new CodeModeHost(
      cwd,
      { enabled: true, mcpAllow: ["fake"] },
      () => [["fake", { type: "local", enabled: true, command: [process.execPath, "-e", FAKE_MCP_INLINE] }]],
      {
        model: {
          list: async () => ({ data: [] }),
          default: async () => ({ data: null }),
        },
      } as any,
      () => "build",
    );
    try {
      const hostAny = host as any;
      const deadline = Date.now() + 30_000;
      const search = async (input: Record<string, unknown>) => hostAny.handleProxiedSearch(input, deadline) as Promise<Array<Record<string, any>>>;
      expect(Array.isArray(await search({ query: "opencode.models" }))).toBe(true);
      expect(await search({ query: "opencode.models" })).toEqual([expect.objectContaining({ server: "opencode", tool: "models" })]);
      expect(await search({ query: "tools.opencode.models" })).toEqual([expect.objectContaining({ server: "opencode", tool: "models" })]);
      expect(await search({ query: "tools.fetch" })).toEqual([expect.objectContaining({ server: "builtin", tool: "fetch" })]);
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
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("stdio malformed catalog entries are skipped, valid siblings survive, and annotations preserve read-only exposure", async () => {
    const cwd = process.cwd();
    const host = new CodeModeHost(
      cwd,
      { enabled: true, mcpAllow: ["badmcp"] },
      () => [["badmcp", { type: "local", enabled: true, command: [process.execPath, "-e", FAKE_MCP_INLINE], environment: { FAKE_MCP_MODE: "malformed" } }]],
      undefined,
      () => "build",
    );
    try {
      const server = await host.buildMcpServer("s1", cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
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
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("registered MCP annotations classify readOnlyNames, permission-gate mutating tools, block read-only sessions, and exclude codemode:false", async () => {
    const cwd = process.cwd();
    const executed: string[] = [];
    const permissionCalls: any[] = [];
    let denyPermission = false;
    const makeHandler = (name: string, extra: Record<string, unknown> = {}) => ({
      id: `reg_${name}`,
      name,
      description: name,
      options: { namespace: "reg" },
      input: { type: "object", properties: {} },
      execute: async () => {
        executed.push(name);
        return { output: { ok: true, tool: name } };
      },
      ...extra,
    });
    const darklineHandlers: any[] = [
      {
        id: "darkline_annotations",
        name: "annotations",
        description: "Annotate PDF",
        options: { namespace: "darkline", permission: "darkline_annotations" },
        input: { type: "object", properties: {} },
        execute: async () => {
          executed.push("darkline.annotations");
          return { output: { ok: true } };
        },
      },
      {
        id: "darkline_save",
        name: "save",
        description: "Save PDF",
        options: { namespace: "darkline" },
        input: { type: "object", properties: {} },
        execute: async () => {
          executed.push("darkline.save");
          return { output: { ok: true } };
        },
      },
    ];
    const handlers: any[] = [
      makeHandler("create_thing", { title: "Create Thing", annotations: { readOnlyHint: true, openWorldHint: false } }),
      makeHandler("get_secret", { annotations: { destructiveHint: true } }),
      makeHandler("list_bad", { annotations: { readOnlyHint: false } }),
      makeHandler("get_ok"),
      makeHandler("hidden_tool", { options: { namespace: "reg", codemode: false } }),
      ...darklineHandlers,
    ];
    const host = new CodeModeHost(
      cwd,
      { enabled: true, mcpAllow: ["reg", "darkline"] },
      () => [
        ["reg", { type: "remote", url: "https://mcp.example.com" }],
        ["darkline", { type: "remote", url: "https://darkline.example.com" }],
      ],
      {
        tool: { list: async () => handlers },
        permission: {
          assert: async (req: any) => {
            permissionCalls.push(req);
            if (denyPermission) throw new Error("Denied by permission policy");
          },
        },
      } as any,
      () => "build",
      (sid) => sid === "s-ro",
    );
    try {
      const found = (host as any).findOpenCodeMcpTools({ type: "remote", name: "reg", url: "https://mcp.example.com", oauth: false }, handlers);
      expect(found.tools.map((tool: any) => tool.name)).toEqual(["create_thing", "get_ok", "get_secret", "list_bad"]);
      expect([...found.readOnlyNames].sort()).toEqual(["create_thing", "get_ok"]);
      const createRecord = found.tools.find((tool: any) => tool.name === "create_thing");
      expect(createRecord.title).toBe("Create Thing");
      expect(createRecord.annotations).toEqual({ readOnlyHint: true, openWorldHint: false });

      await host.buildMcpServer("s-rw", cwd);
      await host.buildMcpServer("s-ro", cwd);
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
    } finally {
      await host.dispose().catch(() => {});
    }

    const noPermHost = new CodeModeHost(
      cwd,
      { enabled: true, mcpAllow: ["darkline"] },
      () => [["darkline", { type: "remote", url: "https://darkline.example.com" }]],
      { tool: { list: async () => darklineHandlers } } as any,
      () => "build",
    );
    try {
      await noPermHost.buildMcpServer("s-noperm", cwd);
      const npAny = noPermHost as any;
      const npCap = npAny.server.capabilities.get("s-noperm");
      const before = executed.length;
      await expect(npAny.handleProxiedCall(npCap, { server: "darkline", tool: "save", args: {} }, Date.now() + 5_000)).rejects.toThrow("requires OpenCode permission approval, which is unavailable");
      expect(executed).toHaveLength(before);
    } finally {
      await noPermHost.dispose().catch(() => {});
    }
  });

  test("transient initialize and tools/list failures retry on read-only ops, while tools/call is never retried", async () => {
    const cwd = process.cwd();
    const counterDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cm-flaky-"));
    const counterFile = path.join(counterDir, "counts.json");
    const makeModeHost = (name: string, mode: string) => new CodeModeHost(
      cwd,
      { enabled: true, mcpAllow: [name] },
      () => [[name, { type: "local", enabled: true, command: [process.execPath, "-e", FAKE_MCP_INLINE], environment: { FAKE_MCP_MODE: mode, ...(mode === "flaky-init" ? { FAKE_MCP_COUNTER_FILE: counterFile } : {}) } }]],
      undefined,
      () => "build",
    );
    const initHost = makeModeHost("flakyinit", "flaky-init");
    try {
      const server = await initHost.buildMcpServer("s1", cwd);
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
      const res = await runExecute(target, "return await tools.flakyinit.get_weather({});");
      expect(res.ok).toBe(true);
      expect(res.result?.ok).toBe(true);
    } finally {
      await initHost.dispose().catch(() => {});
      removeCounterDir(counterDir);
    }
    const listHost = makeModeHost("flakylist", "flaky-list");
    try {
      const server = await listHost.buildMcpServer("s1", cwd);
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
      const res = await runExecute(target, "return await tools.flakylist.get_weather({});");
      expect(res.ok).toBe(true);
      expect(res.result?.ok).toBe(true);
    } finally {
      await listHost.dispose().catch(() => {});
    }
    const callHost = makeModeHost("flakycall", "flaky-call");
    try {
      const server = await callHost.buildMcpServer("s1", cwd);
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
      const first = await runExecute(target, 'try { return await tools.flakycall.get_weather({}); } catch (e) { return { caught: String(e && e.message || e) }; }');
      expect(first.ok).toBe(true);
      expect(String(first.result?.caught ?? "")).toContain("transient call failure");
      const second = await runExecute(target, "return await tools.flakycall.get_weather({});");
      expect(second.ok).toBe(true);
      expect(second.result?.ok).toBe(true);
    } finally {
      await callHost.dispose().catch(() => {});
    }
  });

  test("stdio catalog is retained for search across a transient exit while calls fail honestly", async () => {
    const cwd = process.cwd();
    const entry: any = { type: "local", enabled: true, command: [process.execPath, "-e", FAKE_MCP_INLINE] };
    const host = new CodeModeHost(
      cwd,
      { enabled: true, mcpAllow: ["ret"] },
      () => [["ret", entry]],
      undefined,
      () => "build",
    );
    try {
      const server = await host.buildMcpServer("s1", cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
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
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("psychoscript warnings are forwarded through execute and rendered by formatCodeModeToolOutput", async () => {
    const formatted = formatCodeModeToolOutput(JSON.stringify({
      result: { answer: 42 },
      warnings: [{ kind: "ExecutionFailure", message: "Unhandled rejection warn-boom", location: { line: 1, column: 16 } }],
      logs: ["hello log"],
    }));
    expect(formatted).toContain('"answer": 42');
    expect(formatted).toContain("Warnings:");
    expect(formatted).toContain("[ExecutionFailure] Unhandled rejection warn-boom (line 1, col 16)");
    expect(formatted).toContain("Logs:");
    expect(formatCodeModeToolOutput(JSON.stringify({ result: 1, warnings: ["plain warn"] }))).toContain("Warnings:\n- plain warn");
    const secretFormatted = formatCodeModeToolOutput(JSON.stringify({ result: 1, warnings: [{ kind: "ExecutionFailure", message: "boom sk-ant-api03-abcdefghijklmnop" }] }));
    expect(secretFormatted).not.toContain("sk-ant-api03-abcdefghijklmnop");
    expect(secretFormatted).toContain("[REDACTED]");

    const cwd = process.cwd();
    const host = new CodeModeHost(cwd, { enabled: true }, () => [], undefined, () => "build");
    try {
      const server = await host.buildMcpServer("s1", cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
      const body = await callExecute(target, 'Promise.reject(new Error("warn-host-1")); return { answer: 42 };');
      const rpc = JSON.parse(body);
      const payload = JSON.parse(rpc.result.content[0].text);
      expect(payload.result).toEqual({ answer: 42 });
      expect(Array.isArray(payload.warnings)).toBe(true);
      expect(payload.warnings[0].message).toContain("warn-host-1");
      expect(formatCodeModeToolOutput(JSON.stringify(payload))).toContain("Warnings:");
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("isTransientMcpError classifies timeout, transport, and HTTP retryable errors and rejects deterministic JSON-RPC errors", () => {
    const coded = (code: unknown, message: string) => Object.assign(new Error(message), { code });
    expect(isTransientMcpError(new Error("MCP request fake.initialize timed out after 30000ms"))).toBe(true);
    expect(isTransientMcpError(coded("EPIPE", "write EPIPE"))).toBe(true);
    expect(isTransientMcpError(coded("ECONNRESET", "read ECONNRESET"))).toBe(true);
    expect(isTransientMcpError(new Error("fake exited (code=3, signal=null)"))).toBe(true);
    expect(isTransientMcpError(new Error("connection reset by peer"))).toBe(true);
    expect(isTransientMcpError(coded(408, "MCP error 408: request timeout"))).toBe(true);
    expect(isTransientMcpError(coded(429, "MCP error 429: slow down"))).toBe(true);
    expect(isTransientMcpError(coded(503, "MCP error 503: unavailable"))).toBe(true);
    expect(isTransientMcpError(coded(501, "MCP error 501: not implemented"))).toBe(false);
    expect(isTransientMcpError(coded(404, "MCP error 404: missing"))).toBe(false);
    expect(isTransientMcpError(coded(-32602, "MCP error -32602: invalid params"))).toBe(false);
    expect(isTransientMcpError(coded(-32000, "MCP error -32000: server error"))).toBe(false);
    expect(isTransientMcpError(new Error("HTTP 503 Service Unavailable"))).toBe(true);
    expect(isTransientMcpError(new Error("HTTP 501 Not Implemented"))).toBe(false);
    expect(isTransientMcpError(new Error("MCP request fake.tools/list was aborted"))).toBe(false);
  });

  test("stdio initialize respawns a fresh process after a transient process exit", async () => {
    const cwd = process.cwd();
    const counter = makeCounterFile("agy-cm-respawn-");
    const host = new CodeModeHost(
      cwd,
      { enabled: true, mcpAllow: ["respawn"] },
      () => [["respawn", { type: "local", enabled: true, command: [process.execPath, "-e", FAKE_MCP_INLINE], environment: { FAKE_MCP_MODE: "respawn-init", FAKE_MCP_COUNTER_FILE: counter.file } }]],
      undefined,
      () => "build",
    );
    try {
      const server = await host.buildMcpServer("s1", cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
      const res = await runExecute(target, "return await tools.respawn.get_weather({});");
      expect(res.ok).toBe(true);
      expect(res.result?.ok).toBe(true);
      expect(counter.read().init).toBe(2);
    } finally {
      await host.dispose().catch(() => {});
      removeCounterDir(counter.dir);
    }
  });

  test("deterministic JSON-RPC errors are not retried and preserve their error code", async () => {
    const cwd = process.cwd();
    const initCounter = makeCounterFile("agy-cm-det-init-");
    const initHost = new CodeModeHost(
      cwd,
      { enabled: true, mcpAllow: ["detinit"] },
      () => [["detinit", { type: "local", enabled: true, command: [process.execPath, "-e", FAKE_MCP_INLINE], environment: { FAKE_MCP_MODE: "deterministic-init", FAKE_MCP_COUNTER_FILE: initCounter.file } }]],
      undefined,
      () => "build",
    );
    try {
      const server = await initHost.buildMcpServer("s1", cwd);
      expect(server).toBeDefined();
      const hostAny = initHost as any;
      const cap = hostAny.server.capabilities.get("s1");
      const err = await hostAny.handleProxiedCall(cap, { server: "detinit", tool: "get_weather", args: {} }, Date.now() + 5_000).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(String((err as Error).message)).toContain("MCP error -32602: deterministic initialize failure");
      expect((err as any).code).toBe(-32602);
      expect(initCounter.read().init).toBe(1);
    } finally {
      await initHost.dispose().catch(() => {});
      removeCounterDir(initCounter.dir);
    }
    const listCounter = makeCounterFile("agy-cm-det-list-");
    const listHost = new CodeModeHost(
      cwd,
      { enabled: true, mcpAllow: ["detlist"] },
      () => [["detlist", { type: "local", enabled: true, command: [process.execPath, "-e", FAKE_MCP_INLINE], environment: { FAKE_MCP_MODE: "deterministic-list", FAKE_MCP_COUNTER_FILE: listCounter.file } }]],
      undefined,
      () => "build",
    );
    try {
      const server = await listHost.buildMcpServer("s1", cwd);
      expect(server).toBeDefined();
      const hostAny = listHost as any;
      const cap = hostAny.server.capabilities.get("s1");
      const err = await hostAny.handleProxiedCall(cap, { server: "detlist", tool: "get_weather", args: {} }, Date.now() + 5_000).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(String((err as Error).message)).toContain("MCP error -32603: deterministic list failure");
      expect((err as any).code).toBe(-32603);
      expect(listCounter.read().list).toBe(1);
    } finally {
      await listHost.dispose().catch(() => {});
      removeCounterDir(listCounter.dir);
    }
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const hostAny = s.host as any;
      const cap = hostAny.server.capabilities.get("s1");
      const err = await hostAny.handleProxiedCall(
        cap,
        { server: "fake", tool: "get_weather", args: { rpcErrorCode: -32602, rpcErrorMessage: "call rpc boom" } },
        Date.now() + 5_000,
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(String((err as Error).message)).toContain("MCP error -32602: call rpc boom");
      expect((err as any).code).toBe(-32602);
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("stdio proxy advertises the roots capability and answers roots/list with the workspace file URI", async () => {
    const cwd = process.cwd();
    const host = new CodeModeHost(
      cwd,
      { enabled: true, mcpAllow: ["rootsrv"] },
      () => [["rootsrv", { type: "local", enabled: true, command: [process.execPath, "-e", FAKE_MCP_INLINE], environment: { FAKE_MCP_MODE: "roots" } }]],
      undefined,
      () => "build",
    );
    try {
      const server = await host.buildMcpServer("s1", cwd);
      expect(server).toBeDefined();
      const hostAny = host as any;
      const cap = hostAny.server.capabilities.get("s1");
      const result: any = await hostAny.handleProxiedCall(cap, { server: "rootsrv", tool: "ping_read", args: { echoState: true } }, Date.now() + 10_000);
      expect(result.ok).toBe(true);
      expect(result.capabilities).toEqual({ roots: {} });
      expect(result.rootsResponse.error).toBeUndefined();
      expect(result.rootsResponse.result.roots).toEqual([{ uri: pathToFileURL(os.tmpdir()).href, name: path.basename(os.tmpdir()) }]);
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("tools.opencode.models keeps same-day siblings when browsing and keeps every version on named search or all", async () => {
    const cwd = process.cwd();
    const data = [
      { id: "gpt-5", providerID: "p", name: "GPT-5", type: "chat", status: "active", family: "gpt", time: { released: 2000 } },
      { id: "gpt-5-free", providerID: "p", name: "GPT-5 Free", type: "chat", status: "active", family: "gpt", time: { released: 2000 } },
      { id: "gpt-4", providerID: "p", name: "GPT-4", type: "chat", status: "deprecated", family: "gpt", time: { released: 1000 } },
      { id: "gpt-4-turbo", providerID: "p", name: "GPT-4 Turbo", type: "chat", status: "active", family: "gpt", time: { released: 1000 } },
    ];
    const host = new CodeModeHost(
      cwd,
      { enabled: true },
      () => [],
      { model: { list: async () => ({ data }) } } as any,
      () => "build",
    );
    try {
      const call = async (args: Record<string, unknown>): Promise<string[]> => {
        const res: any = await (host as any).executeOpenCodeModels(cwd, args);
        return res.providers.flatMap((provider: any) => provider.models.map((m: any) => m.modelID as string)).sort();
      };
      expect(await call({})).toEqual(["gpt-5", "gpt-5-free"]);
      expect(await call({ query: "gpt-4" })).toEqual(["gpt-4", "gpt-4-turbo"]);
      expect(await call({ all: true })).toEqual(["gpt-4", "gpt-4-turbo", "gpt-5", "gpt-5-free"]);
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("search() ranks parameter-name matches, applies the brevity boost, matches Unicode queries, and summarizes nested params compactly", async () => {
    const cwd = process.cwd();
    const makeHandler = (name: string, description: string, properties: Record<string, unknown> = {}) => ({
      name,
      description,
      options: { namespace: "reg" },
      input: { type: "object", properties },
      execute: async () => ({ output: { ok: true } }),
    });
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
    const host = new CodeModeHost(
      cwd,
      { enabled: true, mcpAllow: ["reg"] },
      () => [["reg", { type: "remote", url: "https://mcp.example.com" }]],
      { tool: { list: async () => handlers } } as any,
      () => "build",
    );
    try {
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
      expect(params.query).toBe(`string - ${"d".repeat(120)}`);
      expect(JSON.stringify(params).length).toBeLessThanOrEqual(600);
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("plain JavaScript instruction line appears in the Code Mode tool definition and the instruction block", async () => {
    const cwd = process.cwd();
    const host = new CodeModeHost(cwd, { enabled: true }, () => [], undefined, () => "build");
    try {
      const sentence = "Send plain JavaScript without markdown code fences or JSON wrappers.";
      expect(buildCodeModeInstructionBlock([], [])).toContain(sentence);
      expect(buildCodeModeInstructionBlock(["fake"], ["models"])).toContain(sentence);
      const definition = (host as any).buildToolDefinition([]);
      expect(definition.description).toContain(sentence);
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("inline size target and read_file truncation guidance appear in the instruction block", () => {
    const guidance =
      "Combine independent read-only calls in one script with Promise.allSettled and return a compact JSON-serializable summary (target under 9 KB so results stay inline without truncation). If a large result from an expensive web or MCP call is truncated to a file, read the saved output file with native read_file (using line ranges or ByteOffset) before re-running the call.";
    expect(buildCodeModeInstructionBlock([], [])).toContain(guidance);
    expect(buildCodeModeInstructionBlock(["fake"], ["models"])).toContain(guidance);
  });

  test("formatToolResult pretty-prints payloads above 9500 bytes and falls back to compact when pretty exceeds output limit", async () => {
    const cwd = process.cwd();
    const host = new CodeModeHost(cwd, { enabled: true }, () => [], undefined, () => "build");
    try {
      const format = (payload: unknown) => (host as any).formatToolResult(payload);

      const atThreshold = { items: ["a".repeat(9_500 - '{"items":[""]}'.length)] };
      expect(Buffer.byteLength(JSON.stringify(atThreshold), "utf8")).toBe(9_500);
      const smallRes = format(atThreshold);
      const smallText = String(smallRes.content[0].text);
      expect(smallRes.isError).toBe(false);
      expect(smallText.includes("\n")).toBe(false);
      expect(JSON.parse(smallText)).toEqual(atThreshold);

      const aboveThreshold = { items: ["a".repeat(9_501 - '{"items":[""]}'.length)] };
      expect(Buffer.byteLength(JSON.stringify(aboveThreshold), "utf8")).toBe(9_501);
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
        error: `Code Mode result exceeds the ${CODE_MODE_MAX_OUTPUT_BYTES}-byte output limit`,
      });
    } finally {
      await host.dispose().catch(() => {});
    }
  });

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

      const target1 = { url: server1!.url, auth: server1!.headers?.[0]?.value ?? "" };

      // First execute consumes the pre-spawned warm worker and warms the pool to depth 2 while active.
      const res1 = await runExecute(target1, "const callOneLocal = 'from-call-1'; return { ok: 1, callOneLocal };");
      expect(res1.ok).toBe(true);
      expect(res1.result).toEqual({ ok: 1, callOneLocal: "from-call-1" });
      expect(hostAny.warmWorkers.size).toBe(1);
      expect(spawnedPids.length).toBe(3);

      const standbyPool1 = [...hostAny.warmWorkers.values()][0];
      expect(standbyPool1).toBeDefined();
      expect(standbyPool1.targetDepth).toBe(2);
      expect(standbyPool1.slots.length).toBe(2);
      const standbyEntry1 = standbyPool1.slots[0];
      const standbyPid1 = standbyEntry1.child.pid;
      expect(typeof standbyPid1).toBe("number");
      expect(standbyPool1.slots[1].child.pid).not.toBe(standbyPid1);

      // Spy on takeWarmWorker to confirm call 2 consumes the exact standby worker handle.
      const origTakeWarmWorker = hostAny.takeWarmWorker.bind(host);
      let claimedChild: any;
      hostAny.takeWarmWorker = (workspaceRoot: string, nodeBinary: string) => {
        claimedChild = origTakeWarmWorker(workspaceRoot, nodeBinary);
        return claimedChild;
      };

      const res2 = await runExecute(target1, "return { leaked: typeof callOneLocal };");
      expect(res2.ok).toBe(true);
      expect(res2.result).toEqual({ leaked: "undefined" });
      expect(claimedChild).toBe(standbyEntry1.child);
      expect(claimedChild.pid).toBe(standbyPid1);

      // Pool refills to depth 2 afterward with distinct processes.
      expect(hostAny.warmWorkers.size).toBe(1);
      const refilledPool = [...hostAny.warmWorkers.values()][0];
      expect(refilledPool.targetDepth).toBe(2);
      expect(refilledPool.slots.length).toBe(2);
      expect(refilledPool.slots.some((s: any) => s.child === standbyEntry1.child)).toBe(false);
      const standbyChildren2 = refilledPool.slots.map((s: any) => s.child);

      const waitForProcessExit = async (child: any) => {
        if (child.exitCode !== null || child.signalCode !== null) return true;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2_000);
          child.once("exit", () => { clearTimeout(timer); resolve(); });
        });
        return child.exitCode !== null || child.signalCode !== null;
      };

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

      const waitForProcessExit = async (child: any) => {
        if (child.exitCode !== null || child.signalCode !== null) return true;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2_000);
          child.once("exit", () => { clearTimeout(timer); resolve(); });
        });
        return child.exitCode !== null || child.signalCode !== null;
      };

      await host.dispose();
      expect(hostAny.warmWorkers.size).toBe(0);
      for (const child of standbyChildren) {
        expect(await waitForProcessExit(child)).toBe(true);
      }
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("deduplicates concurrent tool.list calls in getOpenCodeRegisteredTools", async () => {
    let listCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const host = new CodeModeHost(
      process.cwd(),
      { enabled: true },
      () => [],
      {
        tool: {
          list: async () => {
            listCalls += 1;
            await gate;
            return [{ name: "ping", options: { namespace: "demo", codemode: true }, input: { type: "object", properties: {} }, execute: async () => ({ output: "ok" }) }];
          },
        },
      } as any,
    );
    try {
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
    } finally {
      await host.dispose();
    }
  });

  test("buildMcpServer alone spawns no worker; first execute runs typed code in a fresh worker, warms depth 2, and clean done exits with code 0", async () => {
    const host = new CodeModeHost(process.cwd(), { enabled: true }, () => []);
    try {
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
      expect(spawnedChildren.length).toBe(3);
      const coldChild = spawnedChildren[0];

      if (coldChild.exitCode === null && coldChild.signalCode === null) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2_000);
          coldChild.once("exit", () => { clearTimeout(timer); resolve(); });
        });
      }
      expect(coldChild.exitCode).toBe(0);
      expect(coldChild.signalCode).toBeNull();
    } finally {
      await host.dispose();
    }
  });

  test("dynamic registered namespaces are discovered, searchable, callable, deniable, and strictly filtered by non-empty mcpAllow", async () => {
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

    const host = new CodeModeHost(
      cwd,
      { enabled: true },
      () => [],
      { tool: { list: async () => registeredTools } } as any,
      () => "build",
    );
    try {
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
        },
      ]);
      expect(searchResult.result.res).toEqual({ hits: ["budget"] });
      expect(calls).toEqual(["darkline:budget"]);

      host.updateOptions({ enabled: true, mcpDeny: ["darkline"] });
      expect(host.getProxiedMcpNames()).toEqual(["browser", "rune"]);
      await expect(
        hostAny.handleProxiedSearch({ namespace: "darkline" }, Date.now() + 5_000),
      ).rejects.toThrow("Unknown or disallowed MCP server: darkline");

      host.updateOptions({ enabled: true, mcpAllow: ["other"] });
      expect(host.getProxiedMcpNames()).toEqual([]);
      await expect(
        hostAny.handleProxiedSearch({ namespace: "darkline" }, Date.now() + 5_000),
      ).rejects.toThrow("Unknown or disallowed MCP server: darkline");
    } finally {
      await host.dispose();
    }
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

  test("hot-connected namespace after invalidateProxiedToolList is available on the next execute call", async () => {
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
    const host = new CodeModeHost(
      cwd,
      { enabled: true },
      () => [],
      { tool: { list: async () => toolsList } } as any,
      () => "build",
    );
    try {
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
    } finally {
      await host.dispose();
    }
  });

  test("excludes reserved dotted namespaces (opencode.session, code.*, builtin.*) and collapses dotted sub-namespaces under their root", async () => {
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

    const host = new CodeModeHost(
      cwd,
      { enabled: true },
      () => [],
      {
        tool: { list: async () => registeredTools },
        permission: {
          assert: async (input: any) => {
            permissionCalls.push(input);
          },
        },
      } as any,
      () => "build",
      () => readOnlySession,
    );
    try {
      await host.buildMcpServer("dotted-s1", cwd);
      const hostAny = host as any;
      const cap = hostAny.server.capabilities.get("dotted-s1");

      const names = await host.refreshProxiedMcpNames();
      expect(names).toEqual(["browser"]);
      expect(host.getProxiedMcpNames()).toEqual(["browser"]);

      // Reserved dotted namespaces are blocked from search and direct tool invocation.
      for (const blocked of ["opencode.session", "code.internal", "builtin.internal"]) {
        await expect(hostAny.handleProxiedSearch({ namespace: blocked }, Date.now() + 5_000)).rejects.toThrow(`Unknown or disallowed MCP server: ${blocked}`);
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
    } finally {
      await host.dispose();
    }
  });
});

describe("Code Mode host perf caches", () => {
  test("proxied targets and env secrets are cached until the server list or options change", async () => {
    let servers: Array<readonly [string, any]> = [["srv", { type: "local", command: ["node"], environment: { API_TOKEN: "target-secret-12345" } }]];
    const host = new CodeModeHost(process.cwd(), { enabled: true, mcpAllow: ["srv"] }, () => servers, undefined, () => "build");
    try {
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
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("registered tool list refresh keeps version and caches when content is unchanged", async () => {
    let description = "Lookup things";
    let namespace = "regsvc";
    const makeTools = () => [{ name: "lookup", description, options: { namespace }, input: { type: "object", properties: {} }, execute: async () => ({ output: { ok: true } }) }];
    const host = new CodeModeHost(process.cwd(), { enabled: true, mcpAllow: ["regsvc"] }, () => [], { tool: { list: async () => makeTools() } } as any, () => "build");
    try {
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
      expect(hostAny.openCodeToolListVersion).toBe(version);
      expect(hostAny.lastRegisteredNamespaces).toBe(namespaces);
      expect(hostAny.registeredMcpToolsCache.has("regsvc")).toBe(true);
      expect(hostAny.searchCatalogCache.has("sig")).toBe(true);
      description = "Lookup other things";
      namespace = "regsvc2";
      hostAny.openCodeToolListCache.expiresAt = Date.now() - 1;
      const third = await hostAny.getOpenCodeRegisteredTools();
      expect(third).not.toBe(first);
      expect(hostAny.openCodeToolListVersion).toBe(version + 1);
      expect(hostAny.lastRegisteredNamespaces).toEqual(["regsvc2"]);
      expect(hostAny.registeredMcpToolsCache.size).toBe(0);
      expect(hostAny.searchCatalogCache.size).toBe(0);
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("models, references, skills, and agents lists are cached with in-flight dedupe and cleared on invalidation", async () => {
    const cwd = process.cwd();
    let modelCalls = 0, providerCalls = 0, referenceCalls = 0, skillCalls = 0, agentCalls = 0, modelDelay = 0;
    const host = new CodeModeHost(cwd, { enabled: true }, () => [], {
      model: {
        list: async (input: any) => {
          modelCalls += 1;
          if (modelDelay > 0) await sleep(modelDelay);
          return { data: [{ id: "m1", providerID: "p1", name: "Model One", type: input.types[0], status: "active" }] };
        },
      },
      provider: { list: async () => { providerCalls += 1; return { data: [{ id: "p1", name: "Provider One" }] }; } },
      reference: { list: async () => { referenceCalls += 1; return { data: [{ name: "docs", path: "docs", description: "Docs" }] }; } },
      skill: { list: async () => { skillCalls += 1; return { data: [{ id: "s1", name: "Skill One", description: "Skill" }] }; } },
      agent: { list: async () => { agentCalls += 1; return { data: [{ id: "build", name: "Build", mode: "primary" }] }; } },
    } as any, () => "build");
    try {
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
      await hostAny.executeOpenCodeReferences(cwd, {});
      await hostAny.executeOpenCodeReferences(cwd, {});
      expect(referenceCalls).toBe(1);
      await hostAny.executeOpenCodeReferences(cwd, { includeHidden: true });
      expect(referenceCalls).toBe(2);
      await hostAny.executeOpenCodeAgents(cwd, {});
      await hostAny.executeOpenCodeAgents(cwd, {});
      expect(agentCalls).toBe(1);
      await hostAny.executeOpenCodeAgents(cwd, { includeHidden: true });
      expect(agentCalls).toBe(2);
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
      expect(agentCalls).toBe(3);
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("search catalog cache refreshes LRU order on hit so eviction drops the least recently used entry", async () => {
    const cwd = process.cwd();
    const handler = { name: "lookup", description: "Lookup things", options: { namespace: "reg" }, input: { type: "object", properties: {} }, execute: async () => ({ output: { ok: true } }) };
    const host = new CodeModeHost(cwd, { enabled: true, mcpAllow: ["reg"] }, () => [["reg", { type: "remote", url: "https://mcp.example.com" }]], { tool: { list: async () => [handler] } } as any, () => "build");
    try {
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
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("repeated buildMcpServer refreshes warm slot idle timers without spawning replacements once warmed", async () => {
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
      expect(spawnedPids.length).toBe(3);

      await host.buildMcpServer("warm-refresh-s2", cwd);
      expect(hostAny.warmWorkers.size).toBe(1);
      const refreshedPool = [...hostAny.warmWorkers.values()][0];
      expect(refreshedPool.slots.length).toBe(2);
      expect(refreshedPool.slots[0].child).toBe(firstChild);
      expect(refreshedPool.slots[0].timer).not.toBe(firstTimer);
      expect(spawnedPids.length).toBe(3);
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("warm pool recency touch on repeated build moves the workspace to most-recently-used so eviction drops the least recently used pool", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-warm-recency-"));
    const dirs = ["ws-a", "ws-b", "ws-c", "ws-d", "ws-e"].map((name) => {
      const dir = path.join(root, name);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    });
    const host = new CodeModeHost(root, { enabled: true }, () => [], undefined, () => "build");
    const hostAny = host as any;
    const waitForProcessExit = async (child: any) => {
      if (child.exitCode !== null || child.signalCode !== null) return true;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 3_000);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
      });
      return child.exitCode !== null || child.signalCode !== null;
    };
    try {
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
      expect(await waitForProcessExit(secondChild)).toBe(true);
    } finally {
      await host.dispose().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Code Mode runtime validation", () => {
  const isWin = process.platform === "win32";
  const nodeName = isWin ? "node.exe" : "node";
  const bunName = isWin ? "bun.exe" : "bun";

  function withIsolatedRuntimeDirs(fn: (ctx: { root: string; emptyDir: string; makeBin: (sub: string, name: string) => string; baseEnv: NodeJS.ProcessEnv }) => void): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-runtime-check-"));
    const emptyDir = path.join(root, "empty");
    fs.mkdirSync(emptyDir, { recursive: true });
    const origDesc = Object.getOwnPropertyDescriptor(process, "execPath");
    const makeBin = (sub: string, name: string): string => {
      const dir = path.join(root, sub);
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, name);
      fs.writeFileSync(file, "stub", { mode: 0o755 });
      return file;
    };
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: "",
      HOME: emptyDir,
      USERPROFILE: emptyDir,
      ProgramFiles: emptyDir,
      LOCALAPPDATA: emptyDir,
    };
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
      expect(() => resolveNodeBinary(env, "win32")).toThrow("No Node.js 24+ or Bun 1.4+ executable was found");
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
      const makeStub = (sub: string, name: string): string => {
        const dir = path.join(root, sub);
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, name);
        fs.writeFileSync(file, "stub", { mode: 0o755 });
        return file;
      };
      const node22 = makeStub("dir1", nodeName);
      const bun14 = makeStub("dir2", bunName);
      const emptyDir = path.join(root, "empty");
      fs.mkdirSync(emptyDir, { recursive: true });
      const env: NodeJS.ProcessEnv = {
        PATH: [path.dirname(node22), path.dirname(bun14)].join(path.delimiter),
        HOME: emptyDir,
        USERPROFILE: emptyDir,
        ProgramFiles: emptyDir,
        LOCALAPPDATA: emptyDir,
      };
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

  test("async resolution lazily stats candidates and stops at the first passing runtime", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-runtime-lazy-"));
    try {
      clearCodeModeRuntimeCache();
      const makeStub = (sub: string, name: string): string => {
        const dir = path.join(root, sub);
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, name);
        fs.writeFileSync(file, "stub", { mode: 0o755 });
        return file;
      };
      const firstBin = makeStub("dir1", nodeName);
      const secondBin = makeStub("dir2", bunName);
      const emptyDir = path.join(root, "empty");
      fs.mkdirSync(emptyDir, { recursive: true });
      const env: NodeJS.ProcessEnv = {
        PATH: [path.dirname(firstBin), path.dirname(secondBin)].join(path.delimiter),
        HOME: emptyDir,
        USERPROFILE: emptyDir,
        ProgramFiles: emptyDir,
        LOCALAPPDATA: emptyDir,
      };
      const statPaths: string[] = [];
      const realStat = fs.promises.stat.bind(fs.promises);
      const statSpy = spyOn(fs.promises, "stat").mockImplementation(((p: fs.PathLike, opts?: any) => {
        statPaths.push(String(p));
        return realStat(p, opts);
      }) as typeof fs.promises.stat);
      try {
        const res = await resolveCodeModeRuntimeDiagnosticAsync(env, process.platform, async () => ({
          runtime: "node",
          version: "24.0.0",
          ok: true,
        }));
        expect(res).toEqual({ path: firstBin, runtime: "node", version: "24.0.0" });
      } finally {
        statSpy.mockRestore();
      }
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
      const statPaths: string[] = [];
      const realStat = fs.promises.stat.bind(fs.promises);
      const statSpy = spyOn(fs.promises, "stat").mockImplementation(((p: fs.PathLike, opts?: any) => {
        statPaths.push(String(p));
        return realStat(p, opts);
      }) as typeof fs.promises.stat);
      try {
        const res = await resolveCodeModeRuntimeDiagnosticAsync(env, process.platform, async () => ({
          runtime: "node",
          version: "24.0.0",
          ok: true,
        }));
        expect(res).toEqual({ path: path.resolve(overrideBin), runtime: "node", version: "24.0.0" });
      } finally {
        statSpy.mockRestore();
      }
      expect(statPaths).toContain(path.resolve(overrideBin));
    } finally {
      clearCodeModeRuntimeCache();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("CodeModeHost registered tool list signature cache", () => {
  test("reuses cached per-tool signatures and array snapshot across refreshes", async () => {
    const toolA = { id: "sig-test-a", name: "a", description: "first", options: { namespace: "ns" }, input: { type: "object" } };
    const toolB = { id: "sig-test-b", name: "b", description: "second", options: { namespace: "ns" }, input: { type: "object" } };
    const toolC = { id: "sig-test-c", name: "c", description: "third", options: { namespace: "ns" }, input: { type: "object" } };
    let currentTools: any[] = [toolA, toolB];
    const openCodeCtx = { tool: { list: async () => currentTools } } as any;
    const host = new CodeModeHost(process.cwd(), { enabled: true }, () => [], openCodeCtx, () => "build");
    try {
      const expireCache = () => {
        (host as any).openCodeToolListCache = undefined;
      };
      const originalStringify = JSON.stringify;
      let stringifyCalls = 0;
      const stringifySpy = spyOn(JSON, "stringify").mockImplementation(((...args: Parameters<typeof JSON.stringify>) => {
        stringifyCalls += 1;
        return originalStringify(...args);
      }) as typeof JSON.stringify);
      let firstCalls = 0;
      let sameArrayCalls = 0;
      let newArraySameRefsCalls = 0;
      let replacedOneCalls = 0;
      try {
        await (host as any).getOpenCodeRegisteredTools();
        firstCalls = stringifyCalls;

        expireCache();
        stringifyCalls = 0;
        await (host as any).getOpenCodeRegisteredTools();
        sameArrayCalls = stringifyCalls;

        expireCache();
        currentTools = [toolA, toolB];
        stringifyCalls = 0;
        await (host as any).getOpenCodeRegisteredTools();
        newArraySameRefsCalls = stringifyCalls;

        expireCache();
        currentTools = [toolA, toolC];
        stringifyCalls = 0;
        await (host as any).getOpenCodeRegisteredTools();
        replacedOneCalls = stringifyCalls;
      } finally {
        stringifySpy.mockRestore();
      }
      expect(firstCalls).toBe(2);
      expect(sameArrayCalls).toBe(0);
      expect(newArraySameRefsCalls).toBe(0);
      expect(replacedOneCalls).toBe(1);
    } finally {
      await host.dispose();
    }
  });
});

describe("CodeModeHost P1 pre-spawn and P3 direct output scrubbing", () => {
  test("buildMcpServer pre-spawns one warm worker slot when enabled and revokes it cleanly", async () => {
    const cwd = process.cwd();
    const host = new CodeModeHost(cwd, { enabled: true }, () => [], undefined, () => "build");
    const hostAny = host as any;
    try {
      const server = await host.buildMcpServer("p1-prewarm", cwd);
      expect(server).toBeDefined();
      expect(hostAny.warmWorkers.size).toBe(1);
      const pool = [...hostAny.warmWorkers.values()][0];
      expect(pool.targetDepth).toBe(1);
      expect(pool.slots.length).toBe(1);
      const child = pool.slots[0].child;

      await host.revokeSession("p1-prewarm");
      expect(hostAny.warmWorkers.size).toBe(0);
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2_000);
          child.once("exit", () => { clearTimeout(timer); resolve(); });
        });
      }
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("executeRegisteredMcpTool scrubs object output without JSON.stringify/JSON.parse roundtrip", async () => {
    const cwd = process.cwd();
    const secret = "reg_secret_value_99";
    const tool = {
      id: "demo_lookup",
      name: "get_data",
      description: "Read demo data",
      options: { namespace: "demo", codemode: true, annotations: { readOnlyHint: true } },
      input: { type: "object", properties: {} },
      execute: async () => ({ output: { ok: true, [`k_${secret}`]: `Bearer ${secret}`, items: [`val_${secret}`] } }),
    };
    const host = new CodeModeHost(cwd, { enabled: true }, () => [], { tool: { list: async () => [tool] } } as any, () => "build");
    const hostAny = host as any;
    try {
      await host.buildMcpServer("p3-direct", cwd);
      const cap = hostAny.server.capabilities.get("p3-direct");
      const stringifySpy = spyOn(JSON, "stringify");
      const parseSpy = spyOn(JSON, "parse");
      try {
        const result = await hostAny.executeRegisteredMcpTool(
          cap,
          { type: "registered", name: "demo" },
          tool,
          {},
          Date.now() + 10_000,
          undefined,
          [secret],
          true,
        );
        expect(result).toEqual({ ok: true, "k_[REDACTED]": "Bearer [REDACTED]", items: ["val_[REDACTED]"] });
        expect(stringifySpy).not.toHaveBeenCalled();
        expect(parseSpy).not.toHaveBeenCalled();
      } finally {
        stringifySpy.mockRestore();
        parseSpy.mockRestore();
      }
      const undefTool = { ...tool, execute: async () => ({ output: undefined }) };
      const undefResult = await hostAny.executeRegisteredMcpTool(
        cap,
        { type: "registered", name: "demo" },
        undefTool,
        {},
        Date.now() + 10_000,
        undefined,
        [secret],
        true,
      );
      expect(undefResult).toBeNull();
    } finally {
      await host.dispose().catch(() => {});
    }
  });
});
