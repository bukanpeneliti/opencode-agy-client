import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { AgySessionBridge, type BridgeContext } from "../src/session-bridge.js";

type ModelID = "gemini-4-neon" | "claude-sonnet-4-6";
type SessionID = "s1" | "s2" | "s3";

const TITLE_STORAGE_KEY_PREFIX = "opencode-agy-client:title:";

interface FakeProc {
  readonly id: number;
  readonly sessionID: string;
  isClosed: boolean;
  exitEmitted: boolean;
  disposed: boolean;
}

interface LifecycleApp {
  readonly store: Map<string, unknown>;
  bridge: AgySessionBridge;
  disposed: boolean;
  nextProcId: number;
  readonly liveProcs: Map<number, FakeProc>;
  maxConcurrentProcsPerSession: number;
  duplicateSpawnSession: string | null;
  activeForkCount: number;
  maxConcurrentForks: number;
  checkingRevertCommitAckFor: string | null;
  doubleResetOnRevert: boolean;
  readonly lockedTitles: Map<SessionID, string>;
  readonly titleSeqBySession: Map<SessionID, number>;
  readonly inFlightDeleteBySession: Map<SessionID, number>;
  readonly commitChains: Map<SessionID, Promise<void>>;
  lockedTitleLost: boolean;
  titleNotClearedOnDelete: boolean;
  hasDuplicateBatchBuffer: boolean;
  nextIsolatedId: number;
  promptOnClosedProc: boolean;
  promptDuringCrashFinish: string | null;
  reapKilledPrompt: string | null;
  forkResurrected: boolean;
  readonly steerInterrupts: string[];
  steerInboxSeq: number;
  notifyCancelCount: number;
  steerPivotFailures: number;
  steerFailureDetail: string;
  steerChain: Promise<void>;
}

interface LifecycleSnapshot {
  readonly liveCount: number;
  readonly liveBySession: { readonly s1: number; readonly s2: number; readonly s3: number };
  readonly maxConcurrentProcsPerSession: number;
  readonly duplicateSpawnSession: string | null;
  readonly maxConcurrentForks: number;
  readonly doubleResetOnRevert: boolean;
  readonly lockedTitleLost: boolean;
  readonly titleNotClearedOnDelete: boolean;
  readonly hasDuplicateBatchBuffer: boolean;
  readonly promptOnClosedProc: boolean;
  readonly promptDuringCrashFinish: string | null;
  readonly reapKilledPrompt: string | null;
  readonly forkResurrected: boolean;
  readonly disposed: boolean;
  readonly steerPivotFailures: number;
  readonly staleCancelWaitLock: boolean;
  readonly steerFailureDetail: string;
}

type Action =
  | { readonly op: "sendPrompt"; readonly sessionID: SessionID; readonly modelID: ModelID }
  | { readonly op: "reset"; readonly sessionID: SessionID }
  | { readonly op: "interrupt"; readonly sessionID: SessionID }
  | { readonly op: "steerInbox"; readonly sessionID: SessionID }
  | { readonly op: "crashProc"; readonly sessionID: SessionID }
  | { readonly op: "forkSession"; readonly parentID: "s1"; readonly childID: "s3" }
  | { readonly op: "renameSession"; readonly sessionID: SessionID; readonly title: string }
  | { readonly op: "stageRevert"; readonly sessionID: SessionID }
  | { readonly op: "commitRevert"; readonly sessionID: SessionID }
  | { readonly op: "deleteSession"; readonly sessionID: SessionID }
  | { readonly op: "sendSubagentBatch"; readonly sessionID: "s1"; readonly childID: "child-1" | "child-2" }
  | { readonly op: "promptDuringProcReplacement" }
  | { readonly op: "reapVsLivePrompt" }
  | { readonly op: "forkThenDelete" }
  | { readonly op: "dispose" };

type Reply =
  | { readonly op: "sendPrompt"; readonly sessionID: SessionID; readonly modelID: ModelID; readonly rawFinish: string }
  | { readonly op: "reset"; readonly sessionID: SessionID }
  | { readonly op: "interrupt"; readonly sessionID: SessionID }
  | { readonly op: "steerInbox"; readonly sessionID: SessionID }
  | { readonly op: "crashProc"; readonly sessionID: SessionID; readonly crashed: boolean }
  | { readonly op: "forkSession"; readonly parentID: "s1"; readonly childID: "s3" }
  | { readonly op: "renameSession"; readonly sessionID: SessionID; readonly title: string }
  | { readonly op: "stageRevert"; readonly sessionID: SessionID }
  | { readonly op: "commitRevert"; readonly sessionID: SessionID }
  | { readonly op: "deleteSession"; readonly sessionID: SessionID }
  | { readonly op: "sendSubagentBatch"; readonly sessionID: "s1"; readonly childID: "child-1" | "child-2"; readonly rawFinish: string }
  | { readonly op: "promptDuringProcReplacement"; readonly rawFinish: string }
  | { readonly op: "reapVsLivePrompt"; readonly rawFinish: string }
  | { readonly op: "forkThenDelete"; readonly resurrected: boolean }
  | { readonly op: "dispose" };

function yieldTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function runTurn(bridge: AgySessionBridge, sessionID: string, modelID: ModelID, text = "ping", agent = "build"): Promise<string> {
  try {
    const result = await bridge.createLanguageModel(modelID).doStream({
      prompt: [{ role: "user", content: [{ type: "text", text }] }],
      headers: {
        "x-opencode-request-kind": "primary",
        "x-opencode-session-id": sessionID,
        "x-opencode-agent": agent,
      },
    } as any);
    const reader = result.stream.getReader();
    let rawFinish = "missing_finish";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value?.type === "finish") rawFinish = String(value.finishReason?.raw ?? "unknown");
      if (value?.type === "error") rawFinish = `error:${String(value.error?.message ?? value.error).slice(0, 80)}`;
    }
    return rawFinish;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return /Session was deleted|plugin was disposed/i.test(msg) ? "aborted" : `throw:${msg.slice(0, 80)}`;
  }
}

function makeBridgeContext(store: Map<string, unknown>, app: LifecycleApp, crashTargets?: Set<string>): BridgeContext {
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
      async interrupt(input: any): Promise<void> {
        app.steerInterrupts.push(String(input?.sessionID ?? ""));
      },
    },
    agent: {
      async get(): Promise<unknown> {
        await yieldTick();
        if (crashTargets) {
          for (const target of [...crashTargets]) {
            const victim = [...app.liveProcs.values()].find((proc) => proc.sessionID === target && !proc.isClosed);
            if (!victim) continue;
            crashTargets.delete(target);
            (victim as any).crash();
          }
        }
        return undefined;
      },
    },
    skill: {
      async list(): Promise<unknown> {
        // Exercises async hasManualOpenCodeSkills delay racing startLock/dispose.
        await yieldTick();
        return [];
      },
    },
    permission: {
      async assert(): Promise<void> {},
    },
    provider: {
      async reload(): Promise<void> {},
    },
  } as unknown as BridgeContext;
}

function makeFakeSubagentBroker() {
  return {
    isEnabled: true,
    hasActiveRuns: () => false,
    ownsChildSession: (_parentID: string, childID: string) => childID.startsWith("child-"),
    hasOtherActiveRuns: (_parentID: string, completedIds: readonly string[]) => !completedIds.includes("child-pending"),
    consumeSettledChildIds: () => new Set<string>(),
    async buildMcpServer() {
      return undefined;
    },
    async revokeSession() {},
    getStatusInfo: () => undefined,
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
      supportsAudio(): boolean {
        return false;
      },
      supportsSystemPromptAppend(): boolean {
        return false;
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
        app.activeForkCount += 1;
        app.maxConcurrentForks = Math.max(app.maxConcurrentForks, app.activeForkCount);
        try {
          await yieldTick();
          if (proc.isClosed) throw new Error("proc closed");
          return { sessionId: `acp-fork-${id}`, models: { currentModelId: "gemini-4-neon" }, forkedFrom: sessionId };
        } finally {
          app.activeForkCount -= 1;
        }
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
        if (proc.isClosed) {
          app.promptOnClosedProc = true;
          throw new Error("proc closed");
        }
        handlers.onUpdate?.(`acp-${id}`, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "pong" },
        });
        return { stopReason: "end_turn" };
      },
      notifyCancel(): void {
        app.notifyCancelCount += 1;
      },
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
    const store = new Map<string, unknown>();
    const app: LifecycleApp = {
      store,
      bridge: undefined as unknown as AgySessionBridge,
      disposed: false,
      nextProcId: 0,
      liveProcs: new Map(),
      maxConcurrentProcsPerSession: 0,
      duplicateSpawnSession: null,
      activeForkCount: 0,
      maxConcurrentForks: 0,
      checkingRevertCommitAckFor: null,
      doubleResetOnRevert: false,
      lockedTitles: new Map(),
      titleSeqBySession: new Map(),
      inFlightDeleteBySession: new Map(),
      commitChains: new Map(),
      lockedTitleLost: false,
      titleNotClearedOnDelete: false,
      hasDuplicateBatchBuffer: false,
      nextIsolatedId: 0,
      promptOnClosedProc: false,
      promptDuringCrashFinish: null,
      reapKilledPrompt: null,
      forkResurrected: false,
      steerInterrupts: [],
      steerInboxSeq: 0,
      notifyCancelCount: 0,
      steerPivotFailures: 0,
      steerFailureDetail: "",
      steerChain: Promise.resolve(),
    };
    const bridge = new AgySessionBridge(makeBridgeContext(store, app), process.cwd(), {
      codeMode: { enabled: false },
      disableHandover: true,
      subagentBroker: makeFakeSubagentBroker() as any,
      createProc: fakeCreateProc(app),
    });
    const origResetSession = bridge.resetSession.bind(bridge);
    bridge.resetSession = (sessionID, options) => {
      if (app.checkingRevertCommitAckFor === sessionID && options?.reason === "Session reverted") {
        app.doubleResetOnRevert = true;
      }
      return origResetSession(sessionID, options);
    };
    app.bridge = bridge;
    return app;
  },
  async act(app, action) {
    if (action.op === "sendPrompt") {
      let rawFinish = "missing_finish";
      try {
        const result = await app.bridge.createLanguageModel(action.modelID).doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
          headers: {
            "x-opencode-request-kind": "primary",
            "x-opencode-session-id": action.sessionID,
          },
        } as any);
        const reader = result.stream.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value?.type === "finish") rawFinish = String(value.finishReason?.raw ?? "unknown");
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/Session was deleted|plugin was disposed/i.test(msg)) rawFinish = "aborted";
        else throw err;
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

    if (action.op === "steerInbox") {
      const priorSteer = app.steerChain;
      let releaseSteer!: () => void;
      app.steerChain = new Promise<void>((resolve) => {
        releaseSteer = resolve;
      });
      await priorSteer;
      try {
      const sessions = (app.bridge as any).sessions as Map<string, any>;
      const s = sessions.get(action.sessionID);
      if (!app.disposed && s && !s.activeTurn && !s.deleted) {
        const fakeTurn: any = {
          modelID: "gemini-4-neon",
          partSeq: 0,
          activeNativeTools: new Map(),
          emittedStepCallIds: new Set(),
          pendingStepCallIds: new Set(),
          resolvedQuestionsByCallId: new Map(),
          resolvedQuestionQueue: [],
          hasStreamedContent: false,
          promptInFlight: true,
          promptPromise: Promise.resolve({ stopReason: "cancelled" }),
        };
        const interruptsBefore = app.steerInterrupts.length;
        const inboxID = `inbox-steer-${++app.steerInboxSeq}`;
        s.activeTurn = fakeTurn;
        app.bridge.handleInboxEvent({
          type: "session.inbox.enqueued",
          data: { sessionID: action.sessionID, inboxID, item: { type: "user", delivery: "steer" } },
        });
        app.bridge.handleInboxEvent({
          type: "session.inbox.delivered",
          data: { sessionID: action.sessionID, inboxID },
        });
        const pendingAfterDelivered = s.pendingSteerInboxIds?.size ?? 0;
        await yieldTick();
        if (
          app.steerInterrupts.length !== interruptsBefore ||
          fakeTurn.steerPivotFired !== true ||
          fakeTurn.cancelled !== true ||
          typeof fakeTurn.cancelReason !== "string" ||
          pendingAfterDelivered !== 0
        ) {
          app.steerPivotFailures += 1;
          app.steerFailureDetail = `interrupts=${interruptsBefore}->${app.steerInterrupts.length} fired=${fakeTurn.steerPivotFired === true} cancelled=${fakeTurn.cancelled === true} reason=${String(fakeTurn.cancelReason)} pendingAfterDelivered=${pendingAfterDelivered}`;
        }
        s.activeTurn = undefined;
        await yieldTick();

        delete fakeTurn.steerPivotFired;
        fakeTurn.cancelled = undefined;
        fakeTurn.cancelReason = undefined;
        fakeTurn.promptPromise = Promise.resolve({ stopReason: "cancelled" });
        s.activeTurn = fakeTurn;
        const cancelPromise = app.bridge.handleInterrupt(action.sessionID, "Steered by user", { onlyTurn: fakeTurn });
        await cancelPromise;
        if (fakeTurn.cancelled !== true || fakeTurn.cancelReason !== "Steered by user") {
          app.steerPivotFailures += 1;
          app.steerFailureDetail = `cancel cancelled=${fakeTurn.cancelled === true} reason=${String(fakeTurn.cancelReason)} activeEq=${s.activeTurn === fakeTurn}`;
        }
        if (s.activeTurn === fakeTurn) s.activeTurn = undefined;
      }
      return { op: "steerInbox", sessionID: action.sessionID };
      } finally {
        releaseSteer();
      }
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

    if (action.op === "forkSession") {
      await app.bridge.handleSessionForked(action.childID, {
        parentID: action.parentID,
        boundary: { type: "through" },
      });
      return { op: "forkSession", parentID: action.parentID, childID: action.childID };
    }

    if (action.op === "renameSession") {
      const hadSession = ((app.bridge as any).sessions as Map<string, any>).has(action.sessionID);
      app.bridge.handleSessionRenamed(action.sessionID, action.title);
      app.titleSeqBySession.set(action.sessionID, (app.titleSeqBySession.get(action.sessionID) ?? 0) + 1);
      if (hadSession && !app.disposed && (app.inFlightDeleteBySession.get(action.sessionID) ?? 0) === 0) {
        app.lockedTitles.set(action.sessionID, action.title);
      }
      return { op: "renameSession", sessionID: action.sessionID, title: action.title };
    }

    if (action.op === "stageRevert") {
      app.bridge.markRevertStaged(action.sessionID, true);
      return { op: "stageRevert", sessionID: action.sessionID };
    }

    if (action.op === "commitRevert") {
      // One staged revert produces one commit event per session; serialize duplicate sends so the
      // ack watcher below observes a single handleRevertCommitted call at a time.
      const previous = app.commitChains.get(action.sessionID) ?? Promise.resolve();
      const run = previous.then(async () => {
        if (app.disposed || ((app.bridge as any).sessions as Map<string, any>).get(action.sessionID)?.deleted) return;
        const s = (app.bridge as any).sessions.get(action.sessionID);
        const hadPendingAck = Boolean(s?.pendingRevertCommitAck);
        if (hadPendingAck) app.checkingRevertCommitAckFor = action.sessionID;
        try {
          await app.bridge.handleRevertCommitted(action.sessionID);
        } finally {
          if (app.checkingRevertCommitAckFor === action.sessionID) {
            app.checkingRevertCommitAckFor = null;
          }
        }
      });
      app.commitChains.set(action.sessionID, run.catch(() => {}));
      await run;
      return { op: "commitRevert", sessionID: action.sessionID };
    }

    if (action.op === "deleteSession") {
      const seqBefore = app.titleSeqBySession.get(action.sessionID) ?? 0;
      app.inFlightDeleteBySession.set(
        action.sessionID,
        (app.inFlightDeleteBySession.get(action.sessionID) ?? 0) + 1,
      );
      app.lockedTitles.delete(action.sessionID);
      try {
        await app.bridge.deleteSession(action.sessionID);
      } finally {
        const rem = (app.inFlightDeleteBySession.get(action.sessionID) ?? 0) - 1;
        if (rem <= 0) app.inFlightDeleteBySession.delete(action.sessionID);
        else app.inFlightDeleteBySession.set(action.sessionID, rem);
      }
      app.lockedTitles.delete(action.sessionID);
      if ((app.titleSeqBySession.get(action.sessionID) ?? 0) === seqBefore) {
        if (app.store.get(`${TITLE_STORAGE_KEY_PREFIX}${action.sessionID}`) !== undefined) {
          app.titleNotClearedOnDelete = true;
        }
      }
      return { op: "deleteSession", sessionID: action.sessionID };
    }

    if (action.op === "sendSubagentBatch") {
      const bgText = `<background-result kind="subagent" sessionID="${action.childID}" state="completed">done-${action.childID}</background-result>`;
      let rawFinish = "missing_finish";
      try {
        const result = await app.bridge.createLanguageModel("gemini-4-neon").doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: bgText }] }],
          headers: {
            "x-opencode-request-kind": "primary",
            "x-opencode-session-id": action.sessionID,
          },
        } as any);
        const reader = result.stream.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value?.type === "finish") rawFinish = String(value.finishReason?.raw ?? "unknown");
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/Session was deleted|plugin was disposed/i.test(msg)) rawFinish = "aborted";
        else throw err;
      }
      return { op: "sendSubagentBatch", sessionID: action.sessionID, childID: action.childID, rawFinish };
    }

    if (action.op === "promptDuringProcReplacement") {
      const sid = `iso-crash-${++app.nextIsolatedId}`;
      const crashTargets = new Set<string>();
      const isolated = new AgySessionBridge(makeBridgeContext(new Map(), app, crashTargets), process.cwd(), {
        codeMode: { enabled: false },
        disableHandover: true,
        createProc: fakeCreateProc(app),
      });
      const first = await runTurn(isolated, sid, "gemini-4-neon", "first", "build");
      crashTargets.add(sid);
      const second = await runTurn(isolated, sid, "gemini-4-neon", "second", "plan");
      app.promptDuringCrashFinish = crashTargets.size > 0 ? "crash_not_triggered" : second;
      await isolated.disposeAll({ allowHandover: false }).catch(() => {});
      return { op: "promptDuringProcReplacement", rawFinish: `${first}|${second}` };
    }

    if (action.op === "reapVsLivePrompt") {
      const sid = `iso-reap-${++app.nextIsolatedId}`;
      const isolated = new AgySessionBridge(makeBridgeContext(new Map(), app), process.cwd(), {
        codeMode: { enabled: false },
        disableHandover: true,
        subagentBroker: makeFakeSubagentBroker() as any,
        createProc: fakeCreateProc(app),
      });
      await runTurn(isolated, sid, "gemini-4-neon", "warm");
      const sessions = (isolated as any).sessions as Map<string, any>;
      const tracked = sessions.get(sid);
      if (tracked) tracked.lastActivityAt = Date.now() - 16 * 60_000;
      const reapPromise = (isolated as any).reapIdleSessions();
      const finish = await runTurn(isolated, sid, "gemini-4-neon", "live");
      await Promise.allSettled([reapPromise]);
      if (finish !== "end_turn") app.reapKilledPrompt = finish;
      await isolated.disposeAll({ allowHandover: false }).catch(() => {});
      return { op: "reapVsLivePrompt", rawFinish: finish };
    }

    if (action.op === "forkThenDelete") {
      const parentID = `iso-fork-parent-${++app.nextIsolatedId}`;
      const childID = `iso-fork-child-${++app.nextIsolatedId}`;
      const forkStore = new Map<string, unknown>();
      const isolated = new AgySessionBridge(makeBridgeContext(forkStore, app), process.cwd(), {
        codeMode: { enabled: false },
        disableHandover: true,
        createProc: fakeCreateProc(app),
      });
      await runTurn(isolated, parentID, "gemini-4-neon", "parent");
      const forkPromise = isolated.handleSessionForked(childID, { parentID, boundary: { type: "through" } });
      const deletePromise = isolated.deleteSession(childID);
      await Promise.allSettled([forkPromise, deletePromise]);
      await yieldTick();
      await yieldTick();
      const resurrected = forkStore.has(`opencode-agy-client:session:${childID}`);
      if (resurrected) app.forkResurrected = true;
      await isolated.disposeAll({ allowHandover: false }).catch(() => {});
      return { op: "forkThenDelete", resurrected };
    }

    app.disposed = true;
    await app.bridge.disposeAll({ allowHandover: false });
    return { op: "dispose" };
  },
  observe(app): LifecycleSnapshot {
    let s1 = 0;
    let s2 = 0;
    let s3 = 0;
    for (const proc of app.liveProcs.values()) {
      if (proc.sessionID === "s1") s1 += 1;
      else if (proc.sessionID === "s2") s2 += 1;
      else if (proc.sessionID === "s3") s3 += 1;
    }
    if (!app.disposed) {
      for (const [sid, expectedTitle] of app.lockedTitles.entries()) {
        if ((app.inFlightDeleteBySession.get(sid) ?? 0) > 0) continue;
        const stored = app.store.get(`${TITLE_STORAGE_KEY_PREFIX}${sid}`) as { userRenamed?: string } | undefined;
        if (stored?.userRenamed !== expectedTitle) {
          app.lockedTitleLost = true;
        }
      }
    }
    const sessionsMap = (app.bridge as any).sessions as Map<string, any>;
    let staleCancelWaitLock = false;
    for (const s of sessionsMap.values()) {
      const buf = s?.bufferedBackgroundResults;
      if (Array.isArray(buf) && new Set(buf).size !== buf.length) {
        app.hasDuplicateBatchBuffer = true;
      }
      if (s?.cancelWaitLock) staleCancelWaitLock = true;
    }
    return {
      liveCount: app.liveProcs.size,
      liveBySession: { s1, s2, s3 },
      maxConcurrentProcsPerSession: app.maxConcurrentProcsPerSession,
      duplicateSpawnSession: app.duplicateSpawnSession ?? null,
      maxConcurrentForks: app.maxConcurrentForks,
      doubleResetOnRevert: app.doubleResetOnRevert,
      lockedTitleLost: app.lockedTitleLost,
      titleNotClearedOnDelete: app.titleNotClearedOnDelete,
      hasDuplicateBatchBuffer: app.hasDuplicateBatchBuffer,
      promptOnClosedProc: app.promptOnClosedProc,
      promptDuringCrashFinish: app.promptDuringCrashFinish,
      reapKilledPrompt: app.reapKilledPrompt,
      forkResurrected: app.forkResurrected,
      disposed: app.disposed,
      steerPivotFailures: app.steerPivotFailures,
      staleCancelWaitLock,
      steerFailureDetail: app.steerFailureDetail,
    };
  },
  async close(app) {
    await app.bridge.disposeAll({ allowHandover: false });
  },
});

export default test<Action>({
  id: "bridge-lifecycle",
  maxSteps: 18,
  concurrency: 3,
  cover: {
    "prompt-during-replacement-survived": 5,
    "serialized-proc-per-session": 10,
    "serialized-fork": 5,
    "multi-session-live": 10,
    "disposed-clean": 5,
  },
  hosts: { bridge: lifecycleHost },
  choices(w): Choice<Action>[] {
    const snap = w.snapshots.bridge;
    const options: Choice<Action>[] = [];
    for (const sessionID of ["s1", "s2", "s3"] as const) {
      for (const modelID of ["gemini-4-neon", "claude-sonnet-4-6"] as const) {
        options.push(choice({ op: "sendPrompt", sessionID, modelID }, sessionID === "s3" ? 2 : 3));
      }
    }
    for (const sessionID of ["s1", "s2", "s3"] as const) {
      options.push(choice({ op: "reset", sessionID }, 2));
    }
    for (const sessionID of ["s1", "s2"] as const) {
      options.push(choice({ op: "interrupt", sessionID }, 1));
    }
    for (const sessionID of ["s1", "s2", "s3"] as const) {
      options.push(choice({ op: "steerInbox", sessionID }, 1));
    }
    for (const sessionID of ["s1", "s2", "s3"] as const) {
      if (snap.liveBySession[sessionID] > 0) {
        options.push(choice({ op: "crashProc", sessionID }, 1));
      }
    }
    options.push(choice({ op: "forkSession", parentID: "s1", childID: "s3" }, 3));
    options.push(choice({ op: "renameSession", sessionID: "s1", title: "Locked User Title" }, 2));
    options.push(choice({ op: "stageRevert", sessionID: "s1" }, 2));
    options.push(choice({ op: "commitRevert", sessionID: "s1" }, 2));
    options.push(choice({ op: "deleteSession", sessionID: "s1" }, 1));
    options.push(choice({ op: "sendSubagentBatch", sessionID: "s1", childID: "child-1" }, 2));
    options.push(choice({ op: "sendSubagentBatch", sessionID: "s1", childID: "child-2" }, 2));
    options.push(choice({ op: "promptDuringProcReplacement" }, 2));
    options.push(choice({ op: "reapVsLivePrompt" }, 2));
    options.push(choice({ op: "forkThenDelete" }, 2));
    if (!snap.disposed) options.push(choice({ op: "dispose" }, 1));
    return options;
  },
  async act(w, action) {
    w.hosts.bridge.send(action);
  },
  check(w) {
    const snap = w.snapshots.bridge;
    w.collect(String(snap.liveCount), "live-count");
    if (snap.promptDuringCrashFinish === "end_turn") w.collect("prompt-during-replacement-survived");
    if (snap.maxConcurrentProcsPerSession === 1) w.collect("serialized-proc-per-session");
    if (snap.maxConcurrentForks === 1) w.collect("serialized-fork");
    if (snap.liveCount >= 2) w.collect("multi-session-live");
    if (snap.disposed && snap.liveCount === 0) w.collect("disposed-clean");
    assert(
      snap.maxConcurrentProcsPerSession <= 1,
      "at-most-one-proc-per-session",
      `saw ${snap.maxConcurrentProcsPerSession} concurrent ACP process(es) for session ${snap.duplicateSpawnSession ?? "?"} (live now: s1=${snap.liveBySession.s1}, s2=${snap.liveBySession.s2}, s3=${snap.liveBySession.s3})`,
    );
    assert(
      snap.maxConcurrentForks <= 1,
      "serialized-fork-per-child",
      `saw ${snap.maxConcurrentForks} concurrent forkSession calls for child session`,
    );
    assert(
      !snap.doubleResetOnRevert,
      "single-reset-on-staged-revert-commit",
      "handleRevertCommitted triggered a second resetSession after staged revert was already reset on prompt",
    );
    assert(
      !snap.lockedTitleLost,
      "locked-title-preserved-across-revert-and-reset",
      "user-renamed locked title was lost before deleteSession",
    );
    assert(
      !snap.titleNotClearedOnDelete,
      "locked-title-cleared-on-delete-session",
      "deleteSession did not clear the stored user-renamed title",
    );
    assert(
      !snap.hasDuplicateBatchBuffer,
      "subagent-batch-waiting-dedups-buffered-results",
      "duplicate background subagent result blocks accumulated in bufferedBackgroundResults",
    );
    assert(
      !snap.disposed || snap.liveCount === 0,
      "no-live-procs-after-dispose",
      `${snap.liveCount} ACP process(es) still live after disposeAll (s1=${snap.liveBySession.s1}, s2=${snap.liveBySession.s2}, s3=${snap.liveBySession.s3})`,
    );
    assert(
      !snap.promptOnClosedProc,
      "no-prompt-on-closed-proc",
      "a prompt was submitted to an ACP process that had already exited or was replaced",
    );
    assert(
      snap.promptDuringCrashFinish === null || snap.promptDuringCrashFinish === "end_turn",
      "prompt-survives-proc-replacement",
      `a turn prepared against a replaced ACP process finished with ${snap.promptDuringCrashFinish}`,
    );
    assert(
      snap.reapKilledPrompt === null,
      "reap-never-kills-active-turn",
      `reapIdleSessions killed a concurrently started turn: ${snap.reapKilledPrompt}`,
    );
    assert(
      !snap.forkResurrected,
      "fork-tombstone-blocks-resurrection",
      "handleSessionForked wrote ACP session state for a session deleted by deleteSession",
    );
    assert(
      snap.steerPivotFailures === 0,
      "steer-pivot-fires-once-at-idle-boundary",
      `steer inbox on an idle in-flight turn did not cancel ACP directly without an OpenCode interrupt (${snap.steerPivotFailures} failure(s)): ${snap.steerFailureDetail}`,
    );
    assert(
      !snap.staleCancelWaitLock,
      "cancel-wait-lock-clears-after-interrupt",
      "a session still held cancelWaitLock after its actions settled",
    );
  },
});
