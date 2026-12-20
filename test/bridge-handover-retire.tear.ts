import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import {
  AgySessionBridge,
  clearReloadHandoverForLocation,
  clearReloadHandoverRegistry,
  type BridgeContext,
} from "../src/session-bridge.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const yieldTick = () => new Promise<void>((r) => setImmediate(r));

interface FakeProc {
  readonly id: number;
  readonly bridgeId: number;
  isClosed: boolean;
  disposed: boolean;
  staleMcpEpoch: boolean;
}

interface BridgeApp {
  bridge: AgySessionBridge;
  mainBridgeId: number;
  nextBridgeId: number;
  mcpEpoch: number;
  readonly cwd: string;
  readonly store: Map<string, unknown>;
  nextProcId: number;
  readonly procs: Map<number, FakeProc>;
  readonly disposedBridgeIds: Set<number>;
  spawnedAfterDispose: number | null;
  retireKilledPrompt: string | null;
  reusedStaleMcpProc: number | null;
  expectedResumeAcpId: string | null;
  missedResumeAfterMcpRotation: boolean;
  shutDown: boolean;
  turnCountS1: number;
}

interface Snap {
  readonly shutDown: boolean;
  readonly liveProcCount: number;
  readonly orphanProcCount: number;
  readonly spawnedAfterDispose: number | null;
  readonly retireKilledPrompt: string | null;
  readonly reusedStaleMcpProc: number | null;
  readonly missedResumeAfterMcpRotation: boolean;
}

type Act =
  | { readonly op: "prompt" }
  | { readonly op: "deleteSession" }
  | { readonly op: "reload" }
  | { readonly op: "reloadWithRotatedMcp" }
  | { readonly op: "shutdown" }
  | { readonly op: "promptMidStartDispose" }
  | { readonly op: "retireVsLivePrompt" };

type Reply = { readonly op: string; readonly detail?: string };

const SESSION_STORAGE_KEY_S1 = "opencode-agy-client:session:s1";

function makeCtx(app: BridgeApp, sessionDelayMs = 0): BridgeContext {
  return {
    location: { directory: app.cwd },
    storage: {
      async get(key: string): Promise<unknown> {
        await yieldTick();
        return app.store.get(key);
      },
      async set(key: string, value: unknown): Promise<void> {
        app.store.set(key, value);
      },
      async remove(key: string): Promise<void> {
        app.store.delete(key);
      },
    },
    session: {
      async get(input: { readonly sessionID: string }): Promise<unknown> {
        if (sessionDelayMs > 0) await sleep(sessionDelayMs);
        else await yieldTick();
        return { id: input.sessionID, parentID: "parent-root", location: { directory: app.cwd } };
      },
    },
    permission: { async assert(): Promise<void> {} },
    provider: { async reload(): Promise<void> {} },
  };
}

function makeCreateProc(app: BridgeApp, ownerBridgeId: number, promptDelayMs = 0) {
  return (options: any): any => {
    const id = ++app.nextProcId;
    if (app.disposedBridgeIds.has(ownerBridgeId)) {
      app.spawnedAfterDispose = id;
    }
    const handlers: any = {
      onUpdate: options?.onUpdate,
      onPermissionRequest: options?.onPermissionRequest,
      onElicitationRequest: options?.onElicitationRequest,
      onExit: options?.onExit,
    };
    const proc: FakeProc & Record<string, any> = {
      id,
      bridgeId: ownerBridgeId,
      isClosed: false,
      disposed: false,
      staleMcpEpoch: false,
      agentVersion: "1.6.0",
      supportsEmbeddedContext: () => true,
      supportsImage: () => true,
      supportsAudio: () => false,
      supportsSystemPromptAppend: () => false,
      supportsResumeSession: () => true,
      supportsForkSession: () => true,
      supportsCloseSession: () => true,
      async initialize() {
        await yieldTick();
        if (proc.isClosed) throw new Error("proc closed");
        return { agentInfo: { version: "1.6.0" } };
      },
      async authenticateIfConfigured() { return false; },
      async withAuthRetry<T>(fn: () => Promise<T>): Promise<T> { return await fn(); },
      async newSession() {
        await yieldTick();
        if (proc.isClosed) throw new Error("proc closed");
        if (
          ownerBridgeId === app.mainBridgeId &&
          app.expectedResumeAcpId !== null &&
          app.store.get(SESSION_STORAGE_KEY_S1) === app.expectedResumeAcpId
        ) {
          app.missedResumeAfterMcpRotation = true;
        }
        return { sessionId: `acp-${id}`, models: { currentModelId: "gemini-4-neon" } };
      },
      async resumeSession(sessionId: string) {
        await yieldTick();
        if (proc.isClosed) throw new Error("proc closed");
        if (ownerBridgeId === app.mainBridgeId && app.expectedResumeAcpId !== null) {
          if (sessionId !== app.expectedResumeAcpId && app.store.get(SESSION_STORAGE_KEY_S1) === app.expectedResumeAcpId) {
            app.missedResumeAfterMcpRotation = true;
          }
          app.expectedResumeAcpId = null;
        }
        return { sessionId: sessionId || `acp-${id}`, models: { currentModelId: "gemini-4-neon" } };
      },
      async forkSession() {
        await yieldTick();
        return { sessionId: `acp-fork-${id}`, models: { currentModelId: "gemini-4-neon" } };
      },
      async setConfigOption() { await yieldTick(); return { configOptions: [] }; },
      async setModel() { await yieldTick(); return {}; },
      async prompt(sessionId: string) {
        if (proc.staleMcpEpoch) {
          app.reusedStaleMcpProc = proc.id;
        }
        if (promptDelayMs > 0) await sleep(promptDelayMs);
        else await yieldTick();
        if (proc.isClosed) throw new Error("proc closed mid-prompt");
        handlers.onUpdate?.(sessionId || `acp-${id}`, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
        return { stopReason: "end_turn" };
      },
      notifyCancel() {},
      async closeSession() { await yieldTick(); },
      rebindHandlers(next: any) { Object.assign(handlers, next); },
      setMcpServers() {},
      async dispose() {
        if (proc.disposed) return;
        proc.isClosed = true;
        proc.disposed = true;
        await yieldTick();
        handlers.onExit?.(0, null, "");
      },
    };
    app.procs.set(id, proc);
    return proc;
  };
}

function createBridge(
  app: BridgeApp,
  opts?: { sessionDelayMs?: number; promptDelayMs?: number; slowRevokeBroker?: boolean; disableHandover?: boolean; mcpEpoch?: number },
): { readonly bridge: AgySessionBridge; readonly id: number } {
  const id = ++app.nextBridgeId;
  const epoch = opts?.mcpEpoch ?? app.mcpEpoch;
  const fakeBroker = opts?.slowRevokeBroker
    ? {
        isEnabled: true,
        hasActiveRuns: () => false,
        ownsChildSession: () => false,
        hasOtherActiveRuns: () => false,
        consumeSettledChildIds: () => new Set<string>(),
        async buildMcpServer() {
          return {
            type: "http",
            name: "opencode-subagent",
            url: `http://127.0.0.1:${4000 + epoch}/mcp/s1`,
            headers: [{ name: "Authorization", value: `Bearer tok-${epoch}` }],
          };
        },
        async revokeSession() { await sleep(30); },
      }
    : {
        isEnabled: true,
        hasActiveRuns: () => false,
        ownsChildSession: () => false,
        hasOtherActiveRuns: () => false,
        consumeSettledChildIds: () => new Set<string>(),
        async buildMcpServer() {
          return {
            type: "http",
            name: "opencode-subagent",
            url: `http://127.0.0.1:${4000 + epoch}/mcp/s1`,
            headers: [{ name: "Authorization", value: `Bearer tok-${epoch}` }],
          };
        },
        async revokeSession() {},
      };
  const bridge = new AgySessionBridge(makeCtx(app, opts?.sessionDelayMs), app.cwd, {
    codeMode: false,
    skills: false,
    ...(opts?.disableHandover ? { disableHandover: true } : {}),
    subagentBroker: fakeBroker as any,
    createProc: makeCreateProc(app, id, opts?.promptDelayMs),
  });
  return { bridge, id };
}

async function runPrompt(bridge: AgySessionBridge, sessionID: string, historyTurns: number): Promise<string> {
  const prompt: any[] = [];
  for (let i = 0; i < historyTurns; i++) {
    prompt.push({ role: "user", content: [{ type: "text", text: `turn-${i}` }] });
    prompt.push({ role: "assistant", content: [{ type: "text", text: "ok" }] });
  }
  prompt.push({ role: "user", content: [{ type: "text", text: `turn-${historyTurns}` }] });
  const model = bridge.createLanguageModel("gemini-4-neon");
  const { stream } = await model.doStream({
    prompt,
    headers: { "x-opencode-session-id": sessionID, "x-opencode-request-kind": "primary", "x-opencode-agent": "build" },
  } as any);
  const reader = stream.getReader();
  let finish = "none";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value?.type === "finish") finish = String(value.finishReason?.raw ?? value.finishReason?.unified ?? "unknown");
      if (value?.type === "error") return `stream_error:${String(value.error?.message ?? value.error)}`;
    }
  } catch (err) {
    return `throw:${err instanceof Error ? err.message : String(err)}`;
  }
  return finish;
}

const lifecycleHost = host<BridgeApp, Act, Reply, Snap>({
  async open() {
    await clearReloadHandoverRegistry();
    const app: BridgeApp = {
      bridge: null as any,
      mainBridgeId: 0,
      nextBridgeId: 0,
      mcpEpoch: 1,
      cwd: process.cwd(),
      store: new Map(),
      nextProcId: 0,
      procs: new Map(),
      disposedBridgeIds: new Set(),
      spawnedAfterDispose: null,
      retireKilledPrompt: null,
      reusedStaleMcpProc: null,
      expectedResumeAcpId: null,
      missedResumeAfterMcpRotation: false,
      shutDown: false,
      turnCountS1: 0,
    };
    const initial = createBridge(app);
    app.bridge = initial.bridge;
    app.mainBridgeId = initial.id;
    return app;
  },
  async act(app, a): Promise<Reply> {
    if (a.op === "prompt") {
      const finish = await runPrompt(app.bridge, "s1", app.turnCountS1).catch((e) => `err:${e}`);
      if (finish === "end_turn") app.turnCountS1 += 1;
      return { op: a.op, detail: finish };
    }
    if (a.op === "deleteSession") {
      app.expectedResumeAcpId = null;
      await app.bridge.deleteSession("s1");
      app.turnCountS1 = 0;
      return { op: a.op };
    }
    if (a.op === "reload") {
      const oldBridge = app.bridge;
      const oldId = app.mainBridgeId;
      app.disposedBridgeIds.add(oldId);
      await oldBridge.disposeAll({ allowHandover: true });
      if (app.bridge === oldBridge) {
        const next = createBridge(app);
        app.bridge = next.bridge;
        app.mainBridgeId = next.id;
        app.shutDown = false;
      }
      return { op: a.op };
    }
    if (a.op === "reloadWithRotatedMcp") {
      const oldBridge = app.bridge;
      const oldId = app.mainBridgeId;
      const savedAcpId = app.store.get(SESSION_STORAGE_KEY_S1);
      app.disposedBridgeIds.add(oldId);
      for (const p of app.procs.values()) {
        if (p.bridgeId === oldId && !p.disposed) {
          p.staleMcpEpoch = true;
        }
      }
      app.mcpEpoch += 1;
      await oldBridge.disposeAll({ allowHandover: true });
      if (app.bridge === oldBridge) {
        if (typeof savedAcpId === "string" && savedAcpId && app.store.get(SESSION_STORAGE_KEY_S1) === savedAcpId) {
          app.expectedResumeAcpId = savedAcpId;
        }
        const next = createBridge(app, { mcpEpoch: app.mcpEpoch });
        app.bridge = next.bridge;
        app.mainBridgeId = next.id;
        app.shutDown = false;
      }
      return { op: a.op, detail: `epoch=${app.mcpEpoch}` };
    }
    if (a.op === "shutdown") {
      const oldBridge = app.bridge;
      app.disposedBridgeIds.add(app.mainBridgeId);
      app.expectedResumeAcpId = null;
      app.shutDown = true;
      await oldBridge.disposeAll({ allowHandover: false });
      await clearReloadHandoverForLocation(app.cwd);
      return { op: a.op };
    }
    if (a.op === "promptMidStartDispose") {
      // Isolated bridge with slow session.get so disposeAll lands between resolveAuth and createProcFn
      const { bridge: slowBridge, id: slowId } = createBridge(app, { sessionDelayMs: 25, disableHandover: true });
      const p = runPrompt(slowBridge, "s2", 0).catch((e) => `err:${e}`);
      await sleep(8);
      app.disposedBridgeIds.add(slowId);
      await slowBridge.disposeAll({ allowHandover: false });
      const res = await p;
      return { op: a.op, detail: res };
    }
    // retireVsLivePrompt: isolated bridge with slow revokeSessionCapabilities racing a 2nd-turn prompt
    const { bridge: b, id: bId } = createBridge(app, { promptDelayMs: 50, slowRevokeBroker: true, disableHandover: true });
    await runPrompt(b, "s1", 0);
    const retireP = b.retireIdleChildSession("s1", 0);
    await sleep(8);
    const promptP = runPrompt(b, "s1", 1);
    const [retired, finish] = await Promise.all([retireP, promptP]);
    if (retired && finish !== "end_turn") {
      app.retireKilledPrompt = finish;
    }
    app.disposedBridgeIds.add(bId);
    await b.disposeAll({ allowHandover: false });
    return { op: a.op, detail: `retired=${retired},finish=${finish}` };
  },
  observe(app): Snap {
    const sessionsMap = (app.bridge as any).sessions as Map<string, any>;
    const sessionProcs = new Set<any>();
    for (const s of sessionsMap.values()) {
      if (s?.proc) sessionProcs.add(s.proc);
    }
    let liveProcCount = 0;
    let orphanProcCount = 0;
    for (const p of app.procs.values()) {
      if (!p.disposed) {
        liveProcCount += 1;
        if (!sessionProcs.has(p)) orphanProcCount += 1;
      }
    }
    return {
      shutDown: app.shutDown,
      liveProcCount,
      orphanProcCount,
      spawnedAfterDispose: app.spawnedAfterDispose,
      retireKilledPrompt: app.retireKilledPrompt,
      reusedStaleMcpProc: app.reusedStaleMcpProc,
      missedResumeAfterMcpRotation: app.missedResumeAfterMcpRotation,
    };
  },
  async close(app) {
    await app.bridge.disposeAll({ allowHandover: false }).catch(() => {});
    await clearReloadHandoverRegistry();
  },
});

export default test<Act, Record<string, never>, { lifecycleHost: typeof lifecycleHost }>({
  id: "bridge-handover-retire",
  maxSteps: 8,
  concurrency: 2,
  cover: {
    "parked-proc-live": 10,
    "shutdown-clean": 5,
  },
  hosts: { lifecycleHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.lifecycleHost;
    if (snap.shutDown) {
      return [choice({ op: "reload" }, 2), choice({ op: "reloadWithRotatedMcp" }, 1)];
    }
    return [
      choice({ op: "prompt" }, 4),
      choice({ op: "deleteSession" }, 2),
      choice({ op: "reload" }, 2),
      choice({ op: "reloadWithRotatedMcp" }, 3),
      choice({ op: "shutdown" }, 1),
      choice({ op: "promptMidStartDispose" }, 1),
      choice({ op: "retireVsLivePrompt" }, 1),
    ];
  },
  act(w, a) {
    w.hosts.lifecycleHost.send(a);
  },
  check(w) {
    const snap = w.snapshots.lifecycleHost;
    w.collect(String(snap.liveProcCount), "live-procs");
    if (!snap.shutDown && snap.liveProcCount > 0) w.collect("parked-proc-live");
    if (snap.shutDown && snap.liveProcCount === 0) w.collect("shutdown-clean");
    assert(
      snap.spawnedAfterDispose === null,
      "no-spawn-after-dispose",
      `disposed bridge spawned new ACP process #${snap.spawnedAfterDispose}`,
    );
    assert(
      snap.retireKilledPrompt === null,
      "retire-never-kills-active-turn",
      `retireIdleChildSession killed a concurrently started active turn: ${snap.retireKilledPrompt}`,
    );
    assert(
      snap.reusedStaleMcpProc === null,
      "rotated-mcp-discards-parked-proc",
      `parked ACP process #${snap.reusedStaleMcpProc} was reused after loopback MCP URL/token rotation`,
    );
    assert(
      !snap.missedResumeAfterMcpRotation,
      "rotated-mcp-still-resumes-acp-session",
      "bridge started a fresh ACP session instead of resuming the saved ACP session ID after rotated MCP reload",
    );
    assert(
      snap.orphanProcCount === 0,
      "no-orphan-procs",
      `${snap.orphanProcCount} live proc(s) not attached to any session in active bridge`,
    );
    if (snap.shutDown) {
      assert(
        snap.liveProcCount === 0,
        "shutdown-disposes-all-procs",
        `shutdown left ${snap.liveProcCount} live proc(s)`,
      );
    }
  },
});
