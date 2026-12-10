import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { AgySessionBridge, type BridgeContext } from "../src/session-bridge.js";

type ModelID = "gemini-4-neon" | "claude-sonnet-4-6";
type SessionID = "s1" | "s2";

interface FakeProc {
  readonly id: number;
  readonly sessionID: string;
  isClosed: boolean;
  exitEmitted: boolean;
  disposed: boolean;
}

interface LifecycleApp {
  bridge: AgySessionBridge;
  disposed: boolean;
  nextProcId: number;
  readonly liveProcs: Map<number, FakeProc>;
  maxConcurrentProcsPerSession: number;
  duplicateSpawnSession: string | null;
}

interface LifecycleSnapshot {
  readonly liveCount: number;
  readonly liveBySession: { readonly s1: number; readonly s2: number };
  readonly maxConcurrentProcsPerSession: number;
  readonly duplicateSpawnSession: string | null;
  readonly disposed: boolean;
}

type Action =
  | { readonly op: "sendPrompt"; readonly sessionID: SessionID; readonly modelID: ModelID }
  | { readonly op: "reset"; readonly sessionID: SessionID }
  | { readonly op: "interrupt"; readonly sessionID: SessionID }
  | { readonly op: "crashProc"; readonly sessionID: SessionID }
  | { readonly op: "dispose" };

type Reply =
  | { readonly op: "sendPrompt"; readonly sessionID: SessionID; readonly modelID: ModelID; readonly rawFinish: string }
  | { readonly op: "reset"; readonly sessionID: SessionID }
  | { readonly op: "interrupt"; readonly sessionID: SessionID }
  | { readonly op: "crashProc"; readonly sessionID: SessionID; readonly crashed: boolean }
  | { readonly op: "dispose" };

function yieldTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function makeBridgeContext(): BridgeContext {
  const store = new Map<string, unknown>();
  return {
    location: { directory: process.cwd() },
    storage: {
      async get(key: string): Promise<unknown> {
        await yieldTick();
        return store.get(key);
      },
      async set(key: string, value: unknown): Promise<void> {
        store.set(key, value);
      },
      async remove(key: string): Promise<void> {
        store.delete(key);
      },
    },
    session: {
      async get(): Promise<unknown> {
        return undefined;
      },
    },
    permission: {
      async assert(): Promise<void> {},
    },
    provider: {
      async reload(): Promise<void> {},
    },
  };
}

function fakeCreateProc(app: LifecycleApp) {
  return (options: any): any => {
    const id = ++app.nextProcId;
    const sessionID: string = options.env?.OPENCODE_SESSION_ID ?? "";
    const initial = options ?? {};
    const handlers: any = {
      onUpdate: initial.onUpdate,
      onPermissionRequest: initial.onPermissionRequest,
      onElicitationRequest: initial.onElicitationRequest,
      onExit: initial.onExit,
    };

    const proc: FakeProc & Record<string, any> = {
      id,
      sessionID,
      isClosed: false,
      exitEmitted: false,
      disposed: false,

      agentVersion: undefined,

      supportsEmbeddedContext(): boolean {
        return true;
      },
      supportsImage(): boolean {
        return true;
      },
      supportsResumeSession(): boolean {
        return true;
      },
      supportsForkSession(): boolean {
        return true;
      },
      supportsCloseSession(): boolean {
        return true;
      },

      async initialize(): Promise<any> {
        await yieldTick();
        if (proc.isClosed) throw new Error("proc closed");
        return { agentInfo: { version: "1.6.0" } };
      },
      async authenticateIfConfigured(): Promise<boolean> {
        return false;
      },
      async withAuthRetry<T>(fn: () => Promise<T>): Promise<T> {
        return await fn();
      },
      async newSession(): Promise<any> {
        await yieldTick();
        if (proc.isClosed) throw new Error("proc closed");
        return { sessionId: `acp-${id}`, models: { currentModelId: "gemini-4-neon" } };
      },
      async resumeSession(sessionId: string): Promise<any> {
        await yieldTick();
        if (proc.isClosed) throw new Error("proc closed");
        return { sessionId: `acp-${id}`, models: { currentModelId: "gemini-4-neon" }, resumedFrom: sessionId };
      },
      async forkSession(sessionId: string): Promise<any> {
        await yieldTick();
        if (proc.isClosed) throw new Error("proc closed");
        return { sessionId: `acp-${id}`, models: { currentModelId: "gemini-4-neon" }, forkedFrom: sessionId };
      },
      async setConfigOption(): Promise<any> {
        await yieldTick();
        if (proc.isClosed) throw new Error("proc closed");
        return { configOptions: [] };
      },
      async setModel(): Promise<any> {
        await yieldTick();
        if (proc.isClosed) throw new Error("proc closed");
        return {};
      },
      async prompt(_sessionId: string): Promise<any> {
        await yieldTick();
        if (proc.isClosed) throw new Error("proc closed");
        handlers.onUpdate?.(`acp-${id}`, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "pong" },
        });
        return { stopReason: "end_turn" };
      },
      notifyCancel(): void {},
      cancel(): void {},
      async closeSession(): Promise<any> {
        return {};
      },
      setMcpServers(servers: readonly unknown[]): void {
        proc.mcpServers = servers;
      },
      rebindHandlers(next: any): void {
        Object.assign(handlers, next);
      },
      async dispose(): Promise<void> {
        proc.disposed = true;
        proc.isClosed = true;
        app.liveProcs.delete(id);
        if (!proc.exitEmitted) {
          proc.exitEmitted = true;
          handlers.onExit?.(0, null, "");
        }
      },
      crash(): void {
        proc.isClosed = true;
        app.liveProcs.delete(id);
        if (!proc.exitEmitted) {
          proc.exitEmitted = true;
          handlers.onExit?.(1, null, "simulated crash");
        }
      },
    };

    app.liveProcs.set(id, proc);
    let countForSession = 0;
    for (const live of app.liveProcs.values()) {
      if (live.sessionID === sessionID) countForSession += 1;
    }
    app.maxConcurrentProcsPerSession = Math.max(app.maxConcurrentProcsPerSession, countForSession);
    if (countForSession > 1) app.duplicateSpawnSession = sessionID;
    return proc;
  };
}

const lifecycleHost = host<LifecycleApp, Action, Reply, LifecycleSnapshot>({
  open() {
    const app: LifecycleApp = {
      bridge: undefined as unknown as AgySessionBridge,
      disposed: false,
      nextProcId: 0,
      liveProcs: new Map(),
      maxConcurrentProcsPerSession: 0,
      duplicateSpawnSession: null,
    };
    app.bridge = new AgySessionBridge(makeBridgeContext(), process.cwd(), {
      codeMode: { enabled: false },
      disableHandover: true,
      createProc: fakeCreateProc(app),
    });
    return app;
  },
  async act(app, action) {
    if (action.op === "sendPrompt") {
      const result = await app.bridge.createLanguageModel(action.modelID).doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
        headers: {
          "x-opencode-request-kind": "primary",
          "x-opencode-session-id": action.sessionID,
        },
      } as any);
      const reader = result.stream.getReader();
      let rawFinish = "missing_finish";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value?.type === "finish") rawFinish = String(value.finishReason?.raw ?? "unknown");
      }
      return { op: "sendPrompt", sessionID: action.sessionID, modelID: action.modelID, rawFinish };
    }

    if (action.op === "reset") {
      await app.bridge.resetSession(action.sessionID, { reason: "test reset" });
      return { op: "reset", sessionID: action.sessionID };
    }

    if (action.op === "interrupt") {
      await app.bridge.handleInterrupt(action.sessionID, "test interrupt");
      return { op: "interrupt", sessionID: action.sessionID };
    }

    if (action.op === "crashProc") {
      let crashed = false;
      for (const proc of app.liveProcs.values()) {
        if (proc.sessionID === action.sessionID) {
          (proc as any).crash();
          crashed = true;
          break;
        }
      }
      return { op: "crashProc", sessionID: action.sessionID, crashed };
    }

    app.disposed = true;
    await app.bridge.disposeAll({ allowHandover: false });
    return { op: "dispose" };
  },
  observe(app): LifecycleSnapshot {
    let s1 = 0;
    let s2 = 0;
    for (const proc of app.liveProcs.values()) {
      if (proc.sessionID === "s1") s1 += 1;
      else if (proc.sessionID === "s2") s2 += 1;
    }
    return {
      liveCount: app.liveProcs.size,
      liveBySession: { s1, s2 },
      maxConcurrentProcsPerSession: app.maxConcurrentProcsPerSession,
      duplicateSpawnSession: app.duplicateSpawnSession ?? null,
      disposed: app.disposed,
    };
  },
  async close(app) {
    await app.bridge.disposeAll({ allowHandover: false });
  },
});

export default test<Action>({
  id: "bridge-lifecycle",
  maxSteps: 16,
  concurrency: 3,
  hosts: { bridge: lifecycleHost },
  choices(w): Choice<Action>[] {
    const snap = w.snapshots.bridge;
    const options: Choice<Action>[] = [];
    for (const sessionID of ["s1", "s2"] as const) {
      for (const modelID of ["gemini-4-neon", "claude-sonnet-4-6"] as const) {
        options.push(choice({ op: "sendPrompt", sessionID, modelID }, 3));
      }
    }
    for (const sessionID of ["s1", "s2"] as const) {
      options.push(choice({ op: "reset", sessionID }, 2));
    }
    for (const sessionID of ["s1", "s2"] as const) {
      options.push(choice({ op: "interrupt", sessionID }, 2));
    }
    for (const sessionID of ["s1", "s2"] as const) {
      if (snap.liveBySession[sessionID] > 0) {
        options.push(choice({ op: "crashProc", sessionID }, 2));
      }
    }
    if (!snap.disposed) options.push(choice({ op: "dispose" }, 1));
    return options;
  },
  async act(w, action) {
    w.hosts.bridge.send(action);
  },
  check(w) {
    const snap = w.snapshots.bridge;
    assert(
      snap.maxConcurrentProcsPerSession <= 1,
      "at-most-one-proc-per-session",
      `saw ${snap.maxConcurrentProcsPerSession} concurrent ACP process(es) for session ${snap.duplicateSpawnSession ?? "?"} (live now: s1=${snap.liveBySession.s1}, s2=${snap.liveBySession.s2})`,
    );
    assert(
      !snap.disposed || snap.liveCount === 0,
      "no-live-procs-after-dispose",
      `${snap.liveCount} ACP process(es) still live after disposeAll (s1=${snap.liveBySession.s1}, s2=${snap.liveBySession.s2})`,
    );
  },
});
