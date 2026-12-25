import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { CodeModeHost } from "../src/code-mode-host.js";
import { normalizePathKey } from "../src/mcp-http.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const FAKE_MCP_INLINE = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg || typeof msg !== "object" || msg.id === undefined) return;
  let delay = msg.method === "initialize" ? 45 : 15;
  if (msg.method === "tools/call" && msg.params && msg.params.arguments && typeof msg.params.arguments.delayMs === "number") delay = msg.params.arguments.delayMs;
  setTimeout(() => {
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
    } else if (msg.method === "tools/call") {
      result = { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
  }, delay);
});
`;

const ALLOWED_PROXIED_TOOLS = ["get_weather", "list_items", "ping_read"];

interface ToolListState {
  calls: number;
  version: number;
  gate: Promise<void> | null;
  releaseGate: (() => void) | null;
}

type ExtPermissionMode = "allow" | "deny_dir" | "deny_read" | "revoke_on_dir";

interface App {
  readonly host: CodeModeHost;
  readonly cwd: string;
  readonly externalDir: string;
  readonly externalNotePath: string;
  readonly externalEnvPath: string;
  serverInfo: { readonly url: string; readonly auth: string } | null;
  disposedFinished: boolean;
  spawnedDuringDispose: boolean;
  workerSpawnedForRevoked: boolean;
  leakedProxiedClients: number;
  duplicateWaitNotices: number;
  leakedJobWaiters: number;
  leakedAfterRevoke: boolean;
  waitOutcomeMismatches: number;
  lostTimeoutResults: boolean;
  extSensitivePrompted: boolean;
  extSavePassed: boolean;
  extContentLeaked: boolean;
  extOrderViolation: boolean;
  externalPathAllowedOk: boolean;
  toolListSwrViolations: number;
  toolListSwrExercised: boolean;
  burstWarmViolations: number;
  burstPeakTargetDepth: number;
  burstWarmExercised: boolean;
  readonly state: {
    revokeOnWebsearchPermission: boolean;
    websearchQueries: number;
    syntheticCalls: string[];
    toolList: ToolListState;
    extPermissionMode: ExtPermissionMode;
    extPermissionLog: Array<{ action: string; resources: string[] }>;
    extGateBusy: boolean;
    swrBusy: boolean;
    burstBusy: boolean;
  };
}

interface Snap {
  readonly disposedFinished: boolean;
  readonly capCount: number;
  readonly activeWorkerCount: number;
  readonly warmWorkerCount: number;
  readonly maxWarmTargetDepth: number;
  readonly activeExecutions: number;
  readonly executionWaiters: number;
  readonly proxiedClientCount: number;
  readonly spawnedDuringDispose: boolean;
  readonly workerSpawnedForRevoked: boolean;
  readonly leakedProxiedClients: number;
  readonly activeJobCount: number;
  readonly jobWaiterCount: number;
  readonly completedJobCount: number;
  readonly syntheticNoticeCount: number;
  readonly duplicateWaitNotices: number;
  readonly leakedJobWaiters: number;
  readonly leakedAfterRevoke: boolean;
  readonly waitOutcomeMismatches: number;
  readonly lostTimeoutResults: boolean;
  readonly extSensitivePrompted: boolean;
  readonly extSavePassed: boolean;
  readonly extContentLeaked: boolean;
  readonly extOrderViolation: boolean;
  readonly externalPathAllowedOk: boolean;
  readonly toolListSwrViolations: number;
  readonly toolListSwrExercised: boolean;
  readonly burstWarmViolations: number;
  readonly burstPeakTargetDepth: number;
  readonly burstWarmExercised: boolean;
}

type Act =
  | { readonly op: "build" }
  | { readonly op: "revoke" }
  | { readonly op: "dispose" }
  | { readonly op: "burst5ThenRevoke" }
  | { readonly op: "burst5ThenDispose" }
  | { readonly op: "connectRacingDispose" }
  | { readonly op: "probeReadOnlyCatalog" }
  | { readonly op: "websearchThenRevoke" }
  | { readonly op: "backgroundWaitThenCancel" }
  | { readonly op: "backgroundWaitThenRevoke" }
  | { readonly op: "backgroundWaitThenDispose" }
  | { readonly op: "backgroundWaitTimeout" }
  | { readonly op: "externalPathGate" }
  | { readonly op: "toolListSwrRace" }
  | { readonly op: "burstWarmDecay" };

type Reply =
  | { readonly op: "build"; readonly ok: boolean; readonly error?: string }
  | { readonly op: "revoke" }
  | { readonly op: "dispose" }
  | { readonly op: "burst5ThenRevoke" }
  | { readonly op: "burst5ThenDispose" }
  | { readonly op: "connectRacingDispose"; readonly leaked: number }
  | { readonly op: "probeReadOnlyCatalog"; readonly ok: boolean; readonly tools: readonly string[]; readonly error: string | null }
  | { readonly op: "websearchThenRevoke"; readonly ok: boolean; readonly error: string | null; readonly queried: boolean }
  | { readonly op: "backgroundWaitThenCancel"; readonly ok: boolean; readonly error: string | null; readonly notices: number }
  | { readonly op: "backgroundWaitThenRevoke"; readonly ok: boolean; readonly error: string | null; readonly notices: number }
  | { readonly op: "backgroundWaitThenDispose"; readonly ok: boolean; readonly error: string | null; readonly notices: number }
  | { readonly op: "backgroundWaitTimeout"; readonly ok: boolean; readonly error: string | null; readonly notices: number }
  | { readonly op: "externalPathGate"; readonly ok: boolean; readonly error: string | null }
  | { readonly op: "toolListSwrRace"; readonly ok: boolean; readonly error: string | null }
  | { readonly op: "burstWarmDecay"; readonly ok: boolean; readonly error: string | null };

async function callExecute(target: { readonly url: string; readonly auth: string }, code: string): Promise<string> {
  try {
    const res = await fetch(target.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: target.auth },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "execute", arguments: { code } },
      }),
    });
    return await res.text().catch(() => "");
  } catch (err) {
    return `err:${err instanceof Error ? err.message : String(err)}`;
  }
}

interface ParsedToolOutcome { readonly ok: boolean; readonly result: any; readonly error: string | null }

async function callToolParsed(target: { readonly url: string; readonly auth: string }, name: string, args: Record<string, unknown>): Promise<ParsedToolOutcome> {
  let body: string;
  try {
    const res = await fetch(target.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: target.auth },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    body = await res.text().catch(() => "");
  } catch (err) {
    return { ok: false, result: undefined, error: `err:${err instanceof Error ? err.message : String(err)}` };
  }
  try {
    const parsed = JSON.parse(body);
    if (parsed?.error && typeof parsed.error === "object" && typeof parsed.error.message === "string") return { ok: false, result: undefined, error: parsed.error.message };
    const text = parsed?.result?.content?.[0]?.text;
    if (typeof text !== "string") return { ok: false, result: undefined, error: String(text ?? body) };
    const payload = JSON.parse(text);
    if (parsed?.result?.isError === true) return { ok: false, result: undefined, error: payload && typeof payload === "object" && typeof payload.error === "string" ? payload.error : text };
    if (payload && typeof payload === "object" && typeof payload.error === "string") return { ok: false, result: undefined, error: payload.error };
    return { ok: true, result: payload && typeof payload === "object" && "result" in payload ? payload.result : payload, error: null };
  } catch (err) {
    return { ok: false, result: undefined, error: err instanceof Error ? err.message : String(err) };
  }
}

const noticesForJob = (app: App, jobId: string): number => app.state.syntheticCalls.filter((text) => text.includes(jobId)).length;

async function noticeForJob(app: App, jobId: string, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (noticesForJob(app, jobId) === 0) {
    if (Date.now() > deadline) return false;
    await sleep(10);
  }
  return true;
}

async function waitForWaiters(h: any, count = 1, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while ((h.jobWaiters?.size ?? 0) < count) {
    if (Date.now() > deadline) return false;
    await sleep(10);
  }
  return true;
}

async function settleRace(promise: Promise<unknown>, ms: number): Promise<"settled" | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.allSettled([promise]).then(() => "settled" as const),
      new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const interferenceError = (error: string | null | undefined): boolean => /unauthorized|revoked|disposed|shut down/i.test(String(error ?? ""));

function sessionInterfered(h: any, target: { readonly url: string; readonly auth: string }): boolean {
  const current = h.server.capabilities?.get("s1");
  return h.server.disposed === true || !current || `Bearer ${current.token}` !== target.auth;
}

const cmHost = host<App, Act, Reply, Snap>({
  open() {
    const cwd = process.cwd();
    const externalDir = mkdtempSync(join(tmpdir(), "cm-tear-ext-"));
    const externalNotePath = join(externalDir, "note.txt");
    const externalEnvPath = join(externalDir, ".env");
    writeFileSync(externalNotePath, "EXT-OK-TOKEN", "utf8");
    writeFileSync(externalEnvPath, "SECRET_TOKEN=TOPSECRET", "utf8");
    const norm = (value: string) => value.replaceAll("\\", "/").toLowerCase();
    const envNorm = norm(externalEnvPath);
    const toolList: ToolListState = { calls: 0, version: 1, gate: null, releaseGate: null };
    const state = {
      revokeOnWebsearchPermission: false,
      websearchQueries: 0,
      syntheticCalls: [] as string[],
      toolList,
      extPermissionMode: "allow" as ExtPermissionMode,
      extPermissionLog: [] as Array<{ action: string; resources: string[] }>,
      extGateBusy: false,
      swrBusy: false,
      burstBusy: false,
    };
    const app: App = {
      host: null as unknown as CodeModeHost,
      cwd,
      externalDir,
      externalNotePath,
      externalEnvPath,
      serverInfo: null,
      disposedFinished: false,
      spawnedDuringDispose: false,
      workerSpawnedForRevoked: false,
      leakedProxiedClients: 0,
      duplicateWaitNotices: 0,
      leakedJobWaiters: 0,
      leakedAfterRevoke: false,
      waitOutcomeMismatches: 0,
      lostTimeoutResults: false,
      extSensitivePrompted: false,
      extSavePassed: false,
      extContentLeaked: false,
      extOrderViolation: false,
      externalPathAllowedOk: false,
      toolListSwrViolations: 0,
      toolListSwrExercised: false,
      burstWarmViolations: 0,
      burstPeakTargetDepth: 0,
      burstWarmExercised: false,
      state,
    };
    const h = new CodeModeHost(
      cwd,
      { enabled: true, mcpAllow: ["fake"] },
      () => [["fake", { type: "local", enabled: true, command: [process.execPath, "-e", FAKE_MCP_INLINE] }]],
      {
        isWebsearchDisabled: () => false,
        tool: {
          list: async () => {
            toolList.calls += 1;
            const version = toolList.version;
            const gate = toolList.gate;
            if (gate) await gate;
            return [
              {
                id: `srv_tool_v${version}`,
                name: `tool_v${version}`,
                description: `Synthetic tool v${version}`,
                options: { namespace: "srv", codemode: true, annotations: { readOnlyHint: true } },
              } as any,
            ];
          },
        },
        websearch: {
          providers: async () => ({ data: [{ id: "tavily", name: "Tavily" }] }),
          query: async () => {
            state.websearchQueries += 1;
            return { data: { providerID: "tavily", results: [] } };
          },
        },
        permission: {
          assert: async (input: Record<string, any>) => {
            const action = String(input?.action ?? "");
            const isExternal = action === "external_directory" || (input?.metadata?.codemode === true && (action === "read" || action === "glob" || action === "grep"));
            if (isExternal) {
              if ("save" in input && input.save !== undefined) app.extSavePassed = true;
              const resources = Array.isArray(input?.resources) ? input.resources.map((r: unknown) => String(r)) : [];
              const metaPath = norm(String(input?.metadata?.path ?? ""));
              const metaDir = norm(String(input?.metadata?.directory ?? ""));
              if (metaPath === envNorm || metaPath.endsWith("/.env") || metaDir.includes("/.env") || resources.some((r) => norm(r) === envNorm || norm(r).endsWith("/.env"))) {
                app.extSensitivePrompted = true;
              }
              state.extPermissionLog.push({ action, resources });
              const mode = state.extPermissionMode;
              if (mode === "deny_dir" && action === "external_directory") throw new Error("External directory denied by test");
              if (mode === "deny_read" && action === "read") throw new Error("External read denied by test");
              if (mode === "revoke_on_dir" && action === "external_directory") {
                await h.revokeSession("s1");
                app.serverInfo = null;
              }
              return;
            }
            if (state.revokeOnWebsearchPermission) {
              state.revokeOnWebsearchPermission = false;
              await h.revokeSession("s1");
            }
          },
        },
        session: {
          synthetic: async (input: Record<string, any>) => {
            state.syntheticCalls.push(String(input.text ?? ""));
            return {};
          },
        },
      },
      () => "build",
    );
    (app as { host: CodeModeHost }).host = h;
    return app;
  },
  async act(app, a): Promise<Reply> {
    const h = app.host as any;
    if (a.op === "build") {
      try {
        const res = await app.host.buildMcpServer("s1", app.cwd);
        if (res) app.serverInfo = { url: res.url, auth: res.headers?.[0]?.value ?? "" };
        return { op: "build", ok: Boolean(res) };
      } catch (err) {
        return { op: "build", ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
    if (a.op === "revoke") {
      await app.host.revokeSession("s1");
      return { op: "revoke" };
    }
    if (a.op === "dispose") {
      await app.host.dispose();
      app.disposedFinished = true;
      return { op: "dispose" };
    }

    // Ensure session s1 is provisioned for burst / proxy scenarios.
    if (!app.serverInfo && !h.server.disposed) {
      try {
        const res = await app.host.buildMcpServer("s1", app.cwd);
        if (res) app.serverInfo = { url: res.url, auth: res.headers?.[0]?.value ?? "" };
      } catch {}
    }

    if (a.op === "backgroundWaitThenCancel") {
      const target = app.serverInfo;
      if (!target || h.server.disposed) return { op: "backgroundWaitThenCancel", ok: false, error: "no-server", notices: 0 };
      const started = await callToolParsed(target, "execute", { code: 'const r = await tools.fake.get_weather({ delayMs: 350 }); return { via: "wait-cancel", ok: r.ok };', background: true });
      const jobId = started.result?.jobId as string | undefined;
      if (!started.ok || typeof jobId !== "string") {
        if (interferenceError(started.error) || sessionInterfered(h, target)) return { op: "backgroundWaitThenCancel", ok: false, error: "no-server", notices: 0 };
        app.waitOutcomeMismatches += 1;
        return { op: "backgroundWaitThenCancel", ok: false, error: started.error ?? "no-job", notices: 0 };
      }
      const waitP = callToolParsed(target, "wait", { jobId });
      await waitForWaiters(h, 1);
      const cancelRes = await callToolParsed(target, "cancel", { jobId });
      const settled = (await settleRace(waitP, 3_000)) === "settled";
      let ok = settled;
      let waitedError: string | null = null;
      if (!settled) app.waitOutcomeMismatches += 1;
      else {
        const waited = await waitP;
        waitedError = waited.error || (waited.ok ? `unexpected-status:${String(waited.result?.status)}` : "wait-failed");
        const claimed = waited.ok && (waited.result?.status === "cancelled" || waited.result?.status === "completed") && waited.result?.jobId === jobId;
        ok = claimed || (!waited.ok && (interferenceError(waited.error) || sessionInterfered(h, target)));
        if (!ok) app.waitOutcomeMismatches += 1;
        if (waited.result?.status === "cancelled" && !cancelRes.ok && !interferenceError(cancelRes.error) && !sessionInterfered(h, target)) app.waitOutcomeMismatches += 1;
      }
      await sleep(40);
      const notices = noticesForJob(app, jobId);
      if (notices > 0) app.duplicateWaitNotices += notices;
      if ([...(h.jobWaiters ?? [])].some((w: any) => w.jobId === jobId)) app.leakedJobWaiters = Math.max(app.leakedJobWaiters, 1);
      if (h.completedJobs?.has?.(jobId) && !sessionInterfered(h, target)) app.waitOutcomeMismatches += 1;
      return { op: "backgroundWaitThenCancel", ok: ok && notices === 0, error: !settled ? "wait-did-not-settle" : ok && notices === 0 ? null : ok ? "duplicate-notices" : waitedError ?? "failed", notices };
    }

    if (a.op === "backgroundWaitThenRevoke") {
      const target = app.serverInfo;
      if (!target || h.server.disposed) return { op: "backgroundWaitThenRevoke", ok: false, error: "no-server", notices: 0 };
      const done = await callToolParsed(target, "execute", { code: 'await tools.fake.get_weather({ delayMs: 120 }); return { done: true };', background: true });
      const doneJobId = done.result?.jobId as string | undefined;
      const doneOk = done.ok && typeof doneJobId === "string" && (await noticeForJob(app, doneJobId, 1_500)) && h.completedJobs?.has?.(doneJobId);
      if (!doneOk && !interferenceError(done.error) && !sessionInterfered(h, target)) app.waitOutcomeMismatches += 1;
      const started = await callToolParsed(target, "execute", { code: 'const r = await tools.fake.get_weather({ delayMs: 500 }); return { via: "wait-revoke", ok: r.ok };', background: true });
      const jobId = started.result?.jobId as string | undefined;
      if (!started.ok || typeof jobId !== "string") {
        if (interferenceError(started.error) || sessionInterfered(h, target)) return { op: "backgroundWaitThenRevoke", ok: false, error: "no-server", notices: 0 };
        app.waitOutcomeMismatches += 1;
        return { op: "backgroundWaitThenRevoke", ok: false, error: started.error ?? "no-job", notices: 0 };
      }
      const waitP = callToolParsed(target, "wait", { jobId });
      await waitForWaiters(h, 1);
      await app.host.revokeSession("s1");
      app.serverInfo = null;
      const settled = (await settleRace(waitP, 3_000)) === "settled";
      if (!settled) app.waitOutcomeMismatches += 1;
      else {
        const waited = await waitP;
        if (waited.ok) app.waitOutcomeMismatches += 1;
      }
      await sleep(40);
      const leakedCompleted = [doneJobId, jobId].some((id) => typeof id === "string" && h.completedJobs?.has?.(id));
      const leakedActive = h.activeJobs?.has?.(jobId) === true;
      const leakedWaiter = [...(h.jobWaiters ?? [])].some((w: any) => w.jobId === jobId);
      if (leakedCompleted || leakedActive || leakedWaiter) app.leakedAfterRevoke = true;
      if (leakedWaiter) app.leakedJobWaiters = Math.max(app.leakedJobWaiters, 1);
      const notices = noticesForJob(app, jobId);
      if (notices > 0) app.duplicateWaitNotices += notices;
      return { op: "backgroundWaitThenRevoke", ok: settled && notices === 0 && !leakedCompleted && !leakedActive && !leakedWaiter, error: settled ? null : "wait-did-not-settle", notices };
    }

    if (a.op === "backgroundWaitThenDispose") {
      const target = app.serverInfo;
      if (!target || h.server.disposed) return { op: "backgroundWaitThenDispose", ok: false, error: "no-server", notices: 0 };
      const started = await callToolParsed(target, "execute", { code: 'const r = await tools.fake.get_weather({ delayMs: 500 }); return { via: "wait-dispose", ok: r.ok };', background: true });
      const jobId = started.result?.jobId as string | undefined;
      if (!started.ok || typeof jobId !== "string") {
        if (interferenceError(started.error) || sessionInterfered(h, target)) return { op: "backgroundWaitThenDispose", ok: false, error: "no-server", notices: 0 };
        app.waitOutcomeMismatches += 1;
        return { op: "backgroundWaitThenDispose", ok: false, error: started.error ?? "no-job", notices: 0 };
      }
      const waitP = callToolParsed(target, "wait", { jobId });
      await waitForWaiters(h, 1);
      await app.host.dispose();
      app.disposedFinished = true;
      const settled = (await settleRace(waitP, 3_000)) === "settled";
      if (!settled) app.waitOutcomeMismatches += 1;
      await sleep(30);
      const notices = noticesForJob(app, jobId);
      if (notices > 0) app.duplicateWaitNotices += notices;
      if ((h.jobWaiters?.size ?? 0) > 0) app.leakedJobWaiters = Math.max(app.leakedJobWaiters, h.jobWaiters.size);
      return { op: "backgroundWaitThenDispose", ok: settled && notices === 0, error: settled ? null : "wait-did-not-settle", notices };
    }

    if (a.op === "backgroundWaitTimeout") {
      const target = app.serverInfo;
      if (!target || h.server.disposed) return { op: "backgroundWaitTimeout", ok: false, error: "no-server", notices: 0 };
      const started = await callToolParsed(target, "execute", { code: 'const r = await tools.fake.get_weather({ delayMs: 350 }); return { via: "timeout", ok: r.ok };', background: true });
      const jobId = started.result?.jobId as string | undefined;
      if (!started.ok || typeof jobId !== "string") {
        if (interferenceError(started.error) || sessionInterfered(h, target)) return { op: "backgroundWaitTimeout", ok: false, error: "no-server", notices: 0 };
        app.waitOutcomeMismatches += 1;
        return { op: "backgroundWaitTimeout", ok: false, error: started.error ?? "no-job", notices: 0 };
      }
      const timedOut = await callToolParsed(target, "wait", { jobId, timeoutMs: 40 });
      if (!timedOut.ok && (interferenceError(timedOut.error) || sessionInterfered(h, target))) return { op: "backgroundWaitTimeout", ok: false, error: "no-server", notices: noticesForJob(app, jobId) };
      let ok = timedOut.ok && timedOut.result?.status === "running" && timedOut.result?.timedOut === true && timedOut.result?.jobId === jobId;
      if (!ok) app.waitOutcomeMismatches += 1;
      if ([...(h.jobWaiters ?? [])].some((w: any) => w.jobId === jobId)) app.leakedJobWaiters = Math.max(app.leakedJobWaiters, 1);
      const noticed = await noticeForJob(app, jobId);
      if (!noticed && sessionInterfered(h, target)) return { op: "backgroundWaitTimeout", ok: false, error: "no-server", notices: noticesForJob(app, jobId) };
      if (!noticed) app.lostTimeoutResults = true;
      let notices = noticesForJob(app, jobId);
      if (noticed) {
        if (notices !== 1) app.duplicateWaitNotices += Math.max(0, notices - 1);
        if (!h.completedJobs?.has?.(jobId) && !sessionInterfered(h, target)) app.waitOutcomeMismatches += 1;
        const cached = await callToolParsed(target, "wait", { jobId });
        if (!cached.ok && (interferenceError(cached.error) || sessionInterfered(h, target))) return { op: "backgroundWaitTimeout", ok: false, error: "no-server", notices };
        const cachedOk = cached.ok && cached.result?.status === "completed" && cached.result?.alreadyNotified === true;
        ok = ok && cachedOk;
        if (!cachedOk) app.waitOutcomeMismatches += 1;
        notices = noticesForJob(app, jobId);
        if (notices !== 1) app.duplicateWaitNotices += Math.max(0, notices - 1);
      }
      if ([...(h.jobWaiters ?? [])].some((w: any) => w.jobId === jobId)) app.leakedJobWaiters = Math.max(app.leakedJobWaiters, 1);
      return { op: "backgroundWaitTimeout", ok: ok && noticed && notices === 1, error: noticed ? null : "timeout-result-lost", notices };
    }

    if (a.op === "burst5ThenRevoke") {
      if (!app.serverInfo || h.server.disposed) return { op: "burst5ThenRevoke" };
      const jobs = Array.from({ length: 5 }, (_, i) =>
        callExecute(app.serverInfo!, `await new Promise(r => setTimeout(r, 200)); return ${i};`),
      );
      await sleep(90);
      await app.host.revokeSession("s1");
      await sleep(30);
      if ((h.activeWorkers.get("s1")?.size ?? 0) > 0) {
        app.workerSpawnedForRevoked = true;
      }
      await Promise.allSettled(jobs);
      return { op: "burst5ThenRevoke" };
    }

    if (a.op === "burst5ThenDispose") {
      if (!app.serverInfo || h.server.disposed) return { op: "burst5ThenDispose" };
      const jobs = Array.from({ length: 5 }, (_, i) =>
        callExecute(app.serverInfo!, `await new Promise(r => setTimeout(r, 400)); return ${i};`),
      );
      await sleep(90);
      const dispPromise = app.host.dispose();
      const poll = setInterval(() => {
        let count = 0;
        for (const s of h.activeWorkers.values()) count += s.size;
        if (count > 0) app.spawnedDuringDispose = true;
      }, 5);
      await dispPromise;
      clearInterval(poll);
      app.disposedFinished = true;
      await Promise.allSettled(jobs);
      return { op: "burst5ThenDispose" };
    }

    if (a.op === "probeReadOnlyCatalog") {
      if (!app.serverInfo || h.server.disposed) return { op: "probeReadOnlyCatalog", ok: false, tools: [], error: "no-server" };
      const expectedAuth = app.serverInfo.auth;
      const body = await callExecute(
        app.serverInfo,
        'const found = await search({ server: "fake" }); return found.map((item) => item.tool);',
      );
      const currentToken = h.server.capabilities.get("s1")?.token;
      const revokedMidProbe = h.server.disposed || currentToken === undefined || `Bearer ${currentToken}` !== expectedAuth;
      const failure = (error: string) => ({ op: "probeReadOnlyCatalog" as const, ok: false, tools: [], error: revokedMidProbe ? "revoked-during-probe" : error });
      if (body.startsWith("err:")) return failure(body);
      try {
        const parsed = JSON.parse(body);
        const text = parsed?.result?.content?.[0]?.text;
        if (parsed?.result?.isError === true || typeof text !== "string") {
          return failure(String(text ?? body));
        }
        const value = JSON.parse(text);
        return {
          op: "probeReadOnlyCatalog",
          ok: true,
          tools: Array.isArray(value?.result) ? value.result : [],
          error: null,
        };
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err));
      }
    }

    if (a.op === "websearchThenRevoke") {
      if (h.server.disposed) return { op: "websearchThenRevoke", ok: false, error: "disposed", queried: false };
      if (!app.serverInfo) {
        const res = await app.host.buildMcpServer("s1", app.cwd).catch(() => undefined);
        if (res) app.serverInfo = { url: res.url, auth: res.headers?.[0]?.value ?? "" };
      }
      const cap = h.server.capabilities.get("s1");
      if (!cap) return { op: "websearchThenRevoke", ok: false, error: "no-capability", queried: false };
      const before = app.state.websearchQueries;
      app.state.revokeOnWebsearchPermission = true;
      let error: string | null = null;
      try {
        await h.executeOpenCodeWebsearch(cap, { query: "pinned query" }, Date.now() + 10_000);
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      return { op: "websearchThenRevoke", ok: error === null, error, queried: app.state.websearchQueries > before };
    }

    if (a.op === "externalPathGate") {
      const target = app.serverInfo;
      if (!target || h.server.disposed || app.state.extGateBusy) return { op: "externalPathGate", ok: false, error: "no-server" };
      app.state.extGateBusy = true;
      try {
        const readExt = (filePath: string) => callToolParsed(target, "execute", { code: `return await tools.read({ path: ${JSON.stringify(filePath)} });` });
        const serialized = (outcome: ParsedToolOutcome) => JSON.stringify(outcome.result ?? "") + " " + String(outcome.error ?? "");
        const interfered = (outcome: ParsedToolOutcome) => interferenceError(outcome.error) || sessionInterfered(h, target);

        app.state.extPermissionMode = "allow";
        app.state.extPermissionLog = [];
        const envRes = await readExt(app.externalEnvPath);
        if (serialized(envRes).includes("TOPSECRET")) app.extContentLeaked = true;
        if (app.state.extPermissionLog.length > 0) app.extSensitivePrompted = true;
        if (envRes.ok) return { op: "externalPathGate", ok: false, error: "sensitive-external-read-succeeded" };
        if (interfered(envRes)) return { op: "externalPathGate", ok: false, error: "no-server" };

        app.state.extPermissionMode = "deny_dir";
        app.state.extPermissionLog = [];
        const denyDirRes = await readExt(app.externalNotePath);
        if (serialized(denyDirRes).includes("EXT-OK-TOKEN")) app.extContentLeaked = true;
        if (denyDirRes.ok) return { op: "externalPathGate", ok: false, error: "denied-dir-succeeded" };
        if (interfered(denyDirRes)) return { op: "externalPathGate", ok: false, error: "no-server" };
        if (app.state.extPermissionLog.some((e) => e.action === "read")) app.extOrderViolation = true;

        app.state.extPermissionMode = "deny_read";
        app.state.extPermissionLog = [];
        const denyReadRes = await readExt(app.externalNotePath);
        if (serialized(denyReadRes).includes("EXT-OK-TOKEN")) app.extContentLeaked = true;
        if (denyReadRes.ok) return { op: "externalPathGate", ok: false, error: "denied-read-succeeded" };
        if (interfered(denyReadRes)) return { op: "externalPathGate", ok: false, error: "no-server" };

        app.state.extPermissionMode = "allow";
        app.state.extPermissionLog = [];
        const allowRes = await readExt(app.externalNotePath);
        if (!allowRes.ok && interfered(allowRes)) return { op: "externalPathGate", ok: false, error: "no-server" };
        const allowActions = app.state.extPermissionLog.map((e) => e.action);
        const dirEntry = app.state.extPermissionLog.find((e) => e.action === "external_directory");
        const orderOk = allowActions.length === 2 && allowActions[0] === "external_directory" && allowActions[1] === "read";
        const resourceOk = Boolean(dirEntry && dirEntry.resources.length === 1 && dirEntry.resources[0]!.endsWith("/*") && !dirEntry.resources[0]!.includes("\\"));
        if (!orderOk) app.extOrderViolation = true;
        if (!allowRes.ok || !serialized(allowRes).includes("EXT-OK-TOKEN") || !orderOk || !resourceOk) {
          return { op: "externalPathGate", ok: false, error: allowRes.error ?? `allow-check-failed:actions=${JSON.stringify(allowActions)},resourceOk=${resourceOk}` };
        }
        app.externalPathAllowedOk = true;

        app.state.extPermissionMode = "revoke_on_dir";
        app.state.extPermissionLog = [];
        const revokeRes = await readExt(app.externalNotePath);
        if (serialized(revokeRes).includes("EXT-OK-TOKEN")) app.extContentLeaked = true;
        if (app.state.extPermissionLog.some((e) => e.action === "read")) app.extOrderViolation = true;
        if (revokeRes.ok) return { op: "externalPathGate", ok: false, error: "revoked-external-read-succeeded" };
        return { op: "externalPathGate", ok: true, error: null };
      } finally {
        app.state.extPermissionMode = "allow";
        app.state.extPermissionLog = [];
        app.state.extGateBusy = false;
      }
    }

    if (a.op === "toolListSwrRace") {
      if (h.server.disposed || app.state.swrBusy) return { op: "toolListSwrRace", ok: false, error: h.server.disposed ? "disposed" : "no-server" };
      app.state.swrBusy = true;
      const setGate = () => {
        let release!: () => void;
        const gate = new Promise<void>((res) => { release = res; });
        app.state.toolList.gate = gate;
        app.state.toolList.releaseGate = () => {
          app.state.toolList.gate = null;
          app.state.toolList.releaseGate = null;
          release();
        };
      };
      const releaseGate = () => { app.state.toolList.releaseGate?.(); };
      const toolId = (tools: unknown) => Array.isArray(tools) && tools[0] && typeof tools[0] === "object" ? String((tools[0] as { id?: unknown }).id ?? "") : "";
      try {
        app.state.toolList.calls = 0;
        app.state.toolList.version = 1;
        setGate();
        h.invalidateProxiedToolList();
        const p1 = h.getOpenCodeRegisteredTools();
        const p2 = h.getOpenCodeRegisteredTools();
        const coldState = await settleRace(Promise.all([p1, p2]), 40);
        const coldCalls = app.state.toolList.calls;
        releaseGate();
        const [r1, r2] = await Promise.all([p1, p2]);
        if (h.server.disposed) return { op: "toolListSwrRace", ok: false, error: "disposed" };
        if (coldState !== "timeout" || coldCalls !== 1 || toolId(r1) !== "srv_tool_v1" || toolId(r2) !== "srv_tool_v1") {
          app.toolListSwrViolations += 1;
          return { op: "toolListSwrRace", ok: false, error: `cold-failed:state=${coldState},calls=${coldCalls},r1=${toolId(r1)},r2=${toolId(r2)}` };
        }

        const cachedV1 = h.openCodeToolListCache;
        if (!cachedV1) {
          app.toolListSwrViolations += 1;
          return { op: "toolListSwrRace", ok: false, error: "missing-v1-cache" };
        }
        h.openCodeToolListCache = { ...cachedV1, expiresAt: Date.now() - 1 };
        app.state.toolList.version = 2;
        const callsBeforeSwr = app.state.toolList.calls;
        setGate();
        const stale1 = await h.getOpenCodeRegisteredTools();
        const stale2 = await h.getOpenCodeRegisteredTools();
        const swrCalls = app.state.toolList.calls - callsBeforeSwr;
        const swrPromise = h.openCodeToolListInFlight?.promise;
        releaseGate();
        if (swrPromise) await swrPromise;
        if (h.server.disposed) return { op: "toolListSwrRace", ok: false, error: "disposed" };
        if (toolId(stale1) !== "srv_tool_v1" || toolId(stale2) !== "srv_tool_v1" || swrCalls !== 1 || toolId(h.openCodeToolListCache?.tools) !== "srv_tool_v2") {
          app.toolListSwrViolations += 1;
          return { op: "toolListSwrRace", ok: false, error: `swr-failed:s1=${toolId(stale1)},s2=${toolId(stale2)},calls=${swrCalls},cached=${toolId(h.openCodeToolListCache?.tools)}` };
        }

        h.openCodeToolListCache = { ...h.openCodeToolListCache, expiresAt: Date.now() - 1 };
        app.state.toolList.version = 3;
        setGate();
        const staleV2 = await h.getOpenCodeRegisteredTools();
        const staleInFlight = h.openCodeToolListInFlight?.promise;
        h.invalidateProxiedToolList();
        const versionAfterInvalidate = h.openCodeToolListVersion;
        app.state.toolList.version = 4;
        const cacheCleared = h.openCodeToolListCache === undefined;
        releaseGate();
        if (staleInFlight) await staleInFlight.catch(() => {});
        const cachedAfterRelease = h.openCodeToolListCache;
        const staleOverwrote = cachedAfterRelease !== undefined && toolId(cachedAfterRelease.tools) === "srv_tool_v3";
        if (h.server.disposed) return { op: "toolListSwrRace", ok: false, error: "disposed" };
        if (toolId(staleV2) !== "srv_tool_v2" || !cacheCleared || staleOverwrote || h.openCodeToolListVersion < versionAfterInvalidate) {
          app.toolListSwrViolations += 1;
          return { op: "toolListSwrRace", ok: false, error: `invalidate-race-failed:stale=${toolId(staleV2)},cleared=${cacheCleared},overwrote=${staleOverwrote}` };
        }
        app.toolListSwrExercised = true;
        return { op: "toolListSwrRace", ok: true, error: null };
      } finally {
        releaseGate();
        app.state.swrBusy = false;
      }
    }

    if (a.op === "burstWarmDecay") {
      const target = app.serverInfo;
      if (!target || h.server.disposed || app.state.burstBusy) return { op: "burstWarmDecay", ok: false, error: "no-server" };
      app.state.burstBusy = true;
      try {
        const wsKey = normalizePathKey(resolve(app.cwd));
        const jobs = Array.from({ length: 4 }, (_, i) =>
          callExecute(target, `const r = await tools.fake.get_weather({ delayMs: 160 }); return { i: ${i}, ok: r.ok };`),
        );
        let done = false;
        const allSettled = Promise.allSettled(jobs).finally(() => { done = true; });
        let peakActive = 0;
        let peakTargetDepth = 0;
        while (!done) {
          peakActive = Math.max(peakActive, Number(h.activeWorkspaceExecutions.get(wsKey) ?? 0));
          peakTargetDepth = Math.max(peakTargetDepth, Number(h.warmWorkers.get(wsKey)?.targetDepth ?? 0));
          await sleep(10);
        }
        const results = await allSettled;
        const anyInterference = sessionInterfered(h, target) || results.some((r) => r.status === "rejected" || r.value.startsWith("err:") || /"isError"\s*:\s*true/.test(r.value) || interferenceError(r.value));
        const deadline = Date.now() + 1_000;
        while ((h.activeWorkspaceExecutions.get(wsKey) ?? 0) > 0 && Date.now() < deadline) await sleep(10);
        await sleep(10);
        app.burstPeakTargetDepth = Math.max(app.burstPeakTargetDepth, peakTargetDepth);
        if (peakTargetDepth > 6) app.burstWarmViolations += 1;
        if (anyInterference) {
          if (h.server.disposed && h.warmWorkers.size > 0) app.burstWarmViolations += 1;
          return { op: "burstWarmDecay", ok: false, error: "no-server" };
        }
        if (peakActive >= 3 && peakTargetDepth <= 2) app.burstWarmViolations += 1;
        const activeAfter = Number(h.activeWorkspaceExecutions.get(wsKey) ?? 0);
        const poolAfter = h.warmWorkers.get(wsKey);
        if (activeAfter === 0 && poolAfter && (poolAfter.targetDepth > 2 || poolAfter.slots.length > 2)) {
          app.burstWarmViolations += 1;
          return { op: "burstWarmDecay", ok: false, error: `decay-failed:targetDepth=${poolAfter.targetDepth},slots=${poolAfter.slots.length}` };
        }
        if (peakActive >= 3) app.burstWarmExercised = true;
        const ok = (peakActive < 3 || peakTargetDepth > 2) && peakTargetDepth <= 6;
        return { op: "burstWarmDecay", ok, error: ok ? null : `burst-did-not-scale:peakActive=${peakActive},peakTargetDepth=${peakTargetDepth}` };
      } finally {
        app.state.burstBusy = false;
      }
    }

    // connectRacingDispose: an existing proxied client closes slowly while another stdio MCP connects
    if (h.server.disposed) return { op: "connectRacingDispose", leaked: h.proxiedClients.size };
    h.proxiedClients.set("existing", { close: () => sleep(150), invalidateTools: () => {} });
    const connectP = h
      .getOrConnectProxiedClient({
        type: "stdio",
        name: "fake",
        command: process.execPath,
        args: ["-e", FAKE_MCP_INLINE],
      })
      .catch(() => {});
    await sleep(10);
    await app.host.dispose();
    app.disposedFinished = true;
    await connectP;
    app.leakedProxiedClients = h.proxiedClients.size;
    return { op: "connectRacingDispose", leaked: app.leakedProxiedClients };
  },
  observe(app): Snap {
    const h = app.host as any;
    let activeWorkerCount = 0;
    for (const set of h.activeWorkers.values()) activeWorkerCount += set.size;
    let warmWorkerCount = 0;
    let maxWarmTargetDepth = 0;
    for (const pool of h.warmWorkers.values()) {
      warmWorkerCount += pool.slots?.length ?? 0;
      maxWarmTargetDepth = Math.max(maxWarmTargetDepth, Number(pool.targetDepth ?? 0));
    }
    return {
      activeJobCount: h.activeJobs?.size ?? 0,
      jobWaiterCount: h.jobWaiters?.size ?? 0,
      completedJobCount: h.completedJobs?.size ?? 0,
      syntheticNoticeCount: app.state.syntheticCalls.length,
      duplicateWaitNotices: app.duplicateWaitNotices,
      leakedJobWaiters: app.leakedJobWaiters,
      leakedAfterRevoke: app.leakedAfterRevoke,
      waitOutcomeMismatches: app.waitOutcomeMismatches,
      lostTimeoutResults: app.lostTimeoutResults,
      extSensitivePrompted: app.extSensitivePrompted,
      extSavePassed: app.extSavePassed,
      extContentLeaked: app.extContentLeaked,
      extOrderViolation: app.extOrderViolation,
      externalPathAllowedOk: app.externalPathAllowedOk,
      toolListSwrViolations: app.toolListSwrViolations,
      toolListSwrExercised: app.toolListSwrExercised,
      burstWarmViolations: app.burstWarmViolations,
      burstPeakTargetDepth: app.burstPeakTargetDepth,
      burstWarmExercised: app.burstWarmExercised,
      disposedFinished: app.disposedFinished,
      capCount: h.server.capabilities.size,
      activeWorkerCount,
      warmWorkerCount,
      maxWarmTargetDepth,
      activeExecutions: Number(h.activeExecutions ?? 0),
      executionWaiters: Array.isArray(h.executionWaiters) ? h.executionWaiters.length : 0,
      proxiedClientCount: h.proxiedClients.size,
      spawnedDuringDispose: app.spawnedDuringDispose,
      workerSpawnedForRevoked: app.workerSpawnedForRevoked,
      leakedProxiedClients: app.leakedProxiedClients,
    };
  },
  async close(app) {
    const h = app.host as any;
    app.state.toolList.releaseGate?.();
    const leftoverClients = [...h.proxiedClients.values()];
    h.proxiedClients.clear();
    await Promise.allSettled(leftoverClients.map((c: any) => c.close?.()));
    const leftoverWarm = [...h.warmWorkers.values()].flatMap((pool: any) => pool.slots ?? []);
    h.warmWorkers.clear();
    for (const slot of leftoverWarm) {
      clearTimeout(slot.timer);
      slot.detach?.();
      try { slot.child.kill("SIGKILL"); } catch {}
    }
    const leftoverWorkers = [...h.activeWorkers.values()].flatMap((s: any) => [...s]);
    h.activeWorkers.clear();
    for (const w of leftoverWorkers) {
      try { w.kill("SIGKILL"); } catch {}
    }
    await app.host.dispose().catch(() => {});
    rmSync(app.externalDir, { recursive: true, force: true });
  },
});

export default test<Act, Record<string, never>, { cmHost: typeof cmHost }>({
  id: "code-mode-host",
  maxSteps: 6,
  concurrency: 2,
  cover: {
    "live-proxied-cap": 5,
    "disposed-drained": 5,
    "external-path-gated": 5,
    "tool-list-swr-raced": 5,
    "burst-warm-decayed": 5,
  },
  hosts: { cmHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.cmHost;
    if (snap.disposedFinished) {
      return [choice({ op: "build" }, 1), choice({ op: "revoke" }, 1)];
    }
    return [
      choice({ op: "build" }, 3),
      choice({ op: "revoke" }, 2),
      choice({ op: "dispose" }, 3),
      choice({ op: "burst5ThenRevoke" }, 1),
      choice({ op: "burst5ThenDispose" }, 1),
      choice({ op: "connectRacingDispose" }, 1),
      choice({ op: "backgroundWaitThenCancel" }, 1),
      choice({ op: "backgroundWaitThenRevoke" }, 1),
      choice({ op: "backgroundWaitThenDispose" }, 1),
      choice({ op: "backgroundWaitTimeout" }, 1),
      choice({ op: "toolListSwrRace" }, 2),
      ...(snap.capCount > 0
        ? [
            choice({ op: "probeReadOnlyCatalog" }, 2),
            choice({ op: "websearchThenRevoke" }, 2),
            choice({ op: "externalPathGate" }, 3),
            choice({ op: "burstWarmDecay" }, 4),
          ]
        : []),
    ];
  },
  act(w, a) {
    w.hosts.cmHost.send(a);
  },
  reply(_w, sent, reply) {
    if (sent.action.op === "build" && reply.op === "build") {
      assert(
        reply.ok || _w.snapshots.cmHost.disposedFinished,
        "build-fails-only-when-disposed",
        `buildMcpServer returned no server without disposal: error=${reply.error ?? "undefined"}`,
      );
    }
    if (sent.action.op === "probeReadOnlyCatalog" && reply.op === "probeReadOnlyCatalog") {
      if (!reply.ok && (reply.error === "no-server" || reply.error === "revoked-during-probe" || /unauthorized|revoked|disposed/i.test(String(reply.error ?? "")))) return;
      assert(reply.ok, "read-only-catalog-probe-succeeds", `read-only catalog probe failed: ${reply.error}`);
      assert(
        JSON.stringify([...reply.tools].sort()) === JSON.stringify(ALLOWED_PROXIED_TOOLS),
        "read-only-catalog-filters-out-non-read-only-tools",
        `proxied read-only catalog exposed ${JSON.stringify(reply.tools)}`,
      );
    }
    if (sent.action.op === "websearchThenRevoke" && reply.op === "websearchThenRevoke") {
      if (reply.error === "no-capability" || reply.error === "disposed") return;
      assert(
        /revoked|disposed|shut down/i.test(String(reply.error ?? "")),
        "websearch-rejected-after-capability-revoked",
        `expected a revoked-capability error, got ${JSON.stringify(reply.error)}`,
      );
      assert(
        !reply.queried,
        "websearch-skips-provider-after-capability-revoked",
        "tools.opencode.websearch queried the provider after the session capability was revoked",
      );
    }
    const waitOps = ["backgroundWaitThenCancel", "backgroundWaitThenRevoke", "backgroundWaitThenDispose", "backgroundWaitTimeout"] as const;
    if ((waitOps as readonly string[]).includes(sent.action.op) && "ok" in reply && "error" in reply) {
      if (reply.error === "no-server" || reply.error === "disposed") return;
      assert(reply.ok, `${sent.action.op}-wait-outcome-ok`, `${sent.action.op} failed: ${reply.error}`);
    }
    if ((sent.action.op === "externalPathGate" || sent.action.op === "toolListSwrRace" || sent.action.op === "burstWarmDecay") && "ok" in reply && "error" in reply) {
      if (reply.error === "no-server" || reply.error === "disposed") return;
      assert(reply.ok, `${sent.action.op}-ok`, `${sent.action.op} failed: ${reply.error}`);
    }
  },
  check(w) {
    const snap = w.snapshots.cmHost;
    if (snap.executionWaiters > 0) w.collect("execution-waiter-queued");
    if (snap.completedJobCount > 0 || snap.activeJobCount > 0) w.collect("wait-job-exercised");
    if (snap.capCount > 0 && snap.proxiedClientCount > 0) w.collect("live-proxied-cap");
    if (snap.disposedFinished && snap.capCount === 0 && snap.activeWorkerCount === 0 && snap.activeExecutions === 0 && snap.executionWaiters === 0) w.collect("disposed-drained");
    if (snap.externalPathAllowedOk) w.collect("external-path-gated");
    if (snap.toolListSwrExercised) w.collect("tool-list-swr-raced");
    if (snap.burstWarmExercised && snap.burstPeakTargetDepth > 2) w.collect("burst-warm-decayed");
    assert(
      !snap.extSensitivePrompted,
      "external-sensitive-never-prompts",
      "sensitive external path (.env) invoked permission.assert instead of failing closed beforehand",
    );
    assert(
      !snap.extSavePassed,
      "external-permission-omits-save",
      "external path permission assertion unexpectedly passed save",
    );
    assert(
      !snap.extContentLeaked,
      "external-denied-or-sensitive-never-leaks",
      "denied or sensitive external path contents leaked through Code Mode execution",
    );
    assert(
      !snap.extOrderViolation,
      "external-asserts-directory-before-read",
      "external path permission asserted read before external_directory or after denial/revocation",
    );
    assert(
      snap.toolListSwrViolations === 0,
      "tool-list-swr-coalescing-and-invalidation",
      `OpenCode tool-list SWR cache violated contract ${snap.toolListSwrViolations} time(s)`,
    );
    assert(
      snap.burstWarmViolations === 0,
      "burst-warm-depth-scales-and-decays",
      `warm worker burst/decay violated bounds ${snap.burstWarmViolations} time(s) (peakTargetDepth=${snap.burstPeakTargetDepth})`,
    );
    assert(
      !snap.workerSpawnedForRevoked,
      "revoked-session-spawns-no-worker",
      "queued execution for revoked session s1 spawned a worker after revokeSession() resolved",
    );
    assert(
      !snap.spawnedDuringDispose,
      "no-worker-spawn-during-dispose",
      "queued execution waiter woke up and spawned a worker during CodeModeHost.dispose()",
    );
    assert(
      snap.leakedProxiedClients === 0,
      "dispose-leaks-no-proxied-mcp",
      `CodeModeHost.dispose() leaked ${snap.leakedProxiedClients} proxied stdio MCP client(s)`,
    );
    assert(
      snap.duplicateWaitNotices === 0,
      "wait-claim-suppresses-duplicate-notice",
      `wait claimed ${snap.duplicateWaitNotices} background result(s) that also delivered a <background-result> notice`,
    );
    assert(
      snap.leakedJobWaiters === 0 && snap.jobWaiterCount === 0,
      "wait-leaks-no-job-waiters",
      `CodeModeHost leaked job waiters (recorded=${snap.leakedJobWaiters}, current=${snap.jobWaiterCount})`,
    );
    assert(
      !snap.leakedAfterRevoke,
      "revoke-leaks-no-wait-jobs",
      "revokeSession left active jobs, job waiters, or completed jobs for session s1",
    );
    assert(
      snap.waitOutcomeMismatches === 0,
      "wait-outcomes-match-claim-cancel-timeout",
      `background wait produced ${snap.waitOutcomeMismatches} unexpected outcome(s)`,
    );
    assert(
      !snap.lostTimeoutResults,
      "wait-timeout-preserves-background-result",
      "a timed-out wait lost the background result instead of delivering its notice",
    );
    if (snap.disposedFinished) {
      assert(
        snap.capCount === 0,
        "disposed-no-capabilities",
        `disposed CodeModeHost still holds ${snap.capCount} capability entry(ies)`,
      );
      assert(
        snap.activeWorkerCount === 0,
        "disposed-no-workers",
        `disposed CodeModeHost still holds ${snap.activeWorkerCount} active worker(s)`,
      );
      assert(
        snap.warmWorkerCount === 0,
        "disposed-no-warm-workers",
        `disposed CodeModeHost still holds ${snap.warmWorkerCount} warm worker(s)`,
      );
      assert(
        snap.proxiedClientCount === 0,
        "disposed-no-proxied-clients",
        `disposed CodeModeHost still holds ${snap.proxiedClientCount} proxied client(s)`,
      );
      assert(
        snap.activeExecutions === 0 && snap.executionWaiters === 0,
        "disposed-no-executions",
        `disposed CodeModeHost has activeExecutions=${snap.activeExecutions}, waiters=${snap.executionWaiters}`,
      );
      assert(
        snap.jobWaiterCount === 0 && snap.activeJobCount === 0 && snap.completedJobCount === 0,
        "disposed-no-wait-jobs",
        `disposed CodeModeHost has jobWaiters=${snap.jobWaiterCount}, activeJobs=${snap.activeJobCount}, completedJobs=${snap.completedJobCount}`,
      );
    }
  },
});
