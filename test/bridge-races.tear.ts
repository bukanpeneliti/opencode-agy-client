import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { AgySessionBridge, COOLDOWN_MIN_MS, type BridgeContext } from "../src/session-bridge.js";

const COOLDOWN_KEY = "opencode-agy-client:cooldowns:v1";
const TOS_DISABLED_ERROR =
  "Google Antigravity is disabled in this account for violation of Terms of Service (code 403)";
const QUOTA_429_ERROR = "RESOURCE_EXHAUSTED (code 429): RetryDelay: 120s";

type CooldownBucket = "none" | "gemini" | "global" | "claude-gpt";
type ModelID = "gemini-4-neon" | "claude-sonnet-4-6";
type SessionID = "s1" | "s2";
type ConnID = "conn-a" | "conn-b";

interface CooldownApp {
  readonly store: Map<string, unknown>;
  bridge: AgySessionBridge;
  activeConnId: ConnID;
  activeCooldownBucket: CooldownBucket;
  tosLatchedForConn: ConnID | null;
  tosTriggerInFlight: number;
  establish429InFlight: number;
  quota429Bucket: CooldownBucket;
  session429Untripped: number;
  tosUntripped: number;
  session429Bypassed: number;
  session429Spawns: number;
  usageFailureMismatch: string | null;
  procSpawns: number;
  procSpawnsDuringCooldown: number;
  procSpawnsDuringTos: number;
  backgroundProbeSpawnsDuringCooldown: number;
  backgroundProbeSpawnsDuringTos: number;
  bypassedRequests: number;
  tosBypassedRequests: number;
  tosClearedWithoutIdentityChange: boolean;
  tosRemainedAfterIdentitySwitch: boolean;
  cleanGenerateInFlight: number;
  warmSlotsParkedCount: number;
  warmSlotsLeakedOnGlobalBlock: boolean;
  warmSlotsLeakedOnTos: boolean;
  warmSlotsLeakedOnCredentialSwitch: boolean;
  reconcileClearedGlobalOrTos: number;
  reconcileClearedPrematurely: number;
  reconcileFailedToClear: number;
  reconcileClearedCount: number;
  readonly inFlightUncoveredBySession: Map<string, number>;
  readonly inFlightNonTosBySession: Map<string, number>;
}

interface CooldownSnapshot {
  readonly activeConnId: ConnID;
  readonly activeCooldownBucket: CooldownBucket;
  readonly tosLatchedForConn: ConnID | null;
  readonly quota429Bucket: CooldownBucket;
  readonly session429Untripped: number;
  readonly tosUntripped: number;
  readonly session429Bypassed: number;
  readonly session429Spawns: number;
  readonly usageFailureMismatch: string | null;
  readonly procSpawnsDuringCooldown: number;
  readonly procSpawnsDuringTos: number;
  readonly backgroundProbeSpawnsDuringCooldown: number;
  readonly backgroundProbeSpawnsDuringTos: number;
  readonly liveTosDisabled: boolean;
  readonly liveBlockKind: string;
  readonly bypassedRequests: number;
  readonly tosBypassedRequests: number;
  readonly tosClearedWithoutIdentityChange: boolean;
  readonly tosRemainedAfterIdentitySwitch: boolean;
  readonly warmSlotsParkedCount: number;
  readonly warmSlotsLeakedOnGlobalBlock: boolean;
  readonly warmSlotsLeakedOnTos: boolean;
  readonly warmSlotsLeakedOnCredentialSwitch: boolean;
  readonly reconcileClearedGlobalOrTos: number;
  readonly reconcileClearedPrematurely: number;
  readonly reconcileFailedToClear: number;
  readonly reconcileClearedCount: number;
}

type Action =
  | { readonly op: "seedAndReload"; readonly bucket: "gemini" | "global" }
  | { readonly op: "sendPrompt"; readonly sessionID: SessionID; readonly modelID: ModelID }
  | { readonly op: "clearCooldown" }
  | { readonly op: "triggerTosDisable"; readonly sessionID: SessionID; readonly modelID: ModelID }
  | { readonly op: "expireCooldownPast60s" }
  | { readonly op: "switchCredential"; readonly target: ConnID; readonly integrationID: "agy-client" | "other-provider" }
  | { readonly op: "establishQuota429"; readonly sessionID: SessionID; readonly modelID: ModelID }
  | { readonly op: "recordUsageFailure"; readonly kind: "quota" | "tos" }
  | { readonly op: "parkWarmSlots" }
  | {
      readonly op: "reconcileQuota";
      readonly bucket: "gemini" | "claude-gpt";
      readonly mode: "positive-past-floor" | "positive-inside-floor" | "partial-zero";
    };

type Reply =
  | { readonly op: "seedAndReload"; readonly bucket: "gemini" | "global" }
  | {
      readonly op: "sendPrompt";
      readonly sessionID: SessionID;
      readonly modelID: ModelID;
      readonly rawFinish: string;
      readonly errorStatusCode?: number;
      readonly errorIsRetryable?: boolean;
    }
  | { readonly op: "clearCooldown" }
  | { readonly op: "triggerTosDisable"; readonly sessionID: SessionID; readonly modelID: ModelID; readonly rawFinish: string }
  | { readonly op: "expireCooldownPast60s"; readonly blockKind: string }
  | { readonly op: "switchCredential"; readonly target: ConnID; readonly integrationID: "agy-client" | "other-provider"; readonly blockKind: string }
  | { readonly op: "establishQuota429"; readonly sessionID: SessionID; readonly modelID: ModelID; readonly rawFinish: string }
  | { readonly op: "recordUsageFailure"; readonly kind: "quota" | "tos"; readonly blockKind: string }
  | { readonly op: "parkWarmSlots"; readonly parkedWarm: boolean; readonly parkedBtw: boolean }
  | {
      readonly op: "reconcileQuota";
      readonly bucket: "gemini" | "claude-gpt";
      readonly mode: "positive-past-floor" | "positive-inside-floor" | "partial-zero";
      readonly cleared: readonly string[];
    };

function cooldownCovers(bucket: CooldownBucket, modelID: ModelID): boolean {
  if (bucket === "global") return true;
  if (bucket === "gemini") return modelID.includes("gemini");
  if (bucket === "claude-gpt") return !modelID.includes("gemini");
  return false;
}

function makeBridgeContext(app: CooldownApp): BridgeContext {
  return {
    location: { directory: process.cwd() },
    storage: {
      async get(key: string): Promise<unknown> {
        await new Promise<void>((resolve) => setImmediate(resolve));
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
    integration: {
      connection: {
        async active(integrationID: string): Promise<unknown> {
          if (integrationID !== "agy-client") return undefined;
          return { id: app.activeConnId, name: app.activeConnId };
        },
        async resolve(conn: { readonly id?: string }): Promise<unknown> {
          return { credential: { type: "external", methodID: "oauth-personal", connectionID: conn?.id ?? app.activeConnId } };
        },
      },
      credential: {
        async resolve(connectionID: string): Promise<unknown> {
          return { credential: { type: "external", methodID: "oauth-personal", connectionID } };
        },
      },
    },
  } as unknown as BridgeContext;
}

function makeParkableProc(app: CooldownApp, options: any, acpPrefix: string): any {
  const handlers: any = {
    onUpdate: options?.onUpdate,
    onPermissionRequest: options?.onPermissionRequest,
    onElicitationRequest: options?.onElicitationRequest,
    onExit: options?.onExit,
  };
  let newSessionCalls = 0;
  const maybeThrowInjected = (atPromptOrClaimed: boolean) => {
    if (acpPrefix === "btw" || !atPromptOrClaimed) return;
    if (app.establish429InFlight > 0) throw new Error(QUOTA_429_ERROR);
    if (app.tosTriggerInFlight > 0) throw new Error(TOS_DISABLED_ERROR);
  };
  const proc: Record<string, any> = {
    isClosed: false,
    disposed: false,
    agentVersion: "1.6.0",
    dispose: async () => {
      proc.disposed = true;
      proc.isClosed = true;
      handlers.onExit?.(0, null, "");
    },
    initialize: async () => ({ agentInfo: { version: "1.6.0" } }),
    authenticateIfConfigured: async () => false,
    withAuthRetry: async <T>(fn: () => Promise<T>): Promise<T> => await fn(),
    newSession: async () => {
      newSessionCalls += 1;
      maybeThrowInjected(newSessionCalls >= 2);
      return { sessionId: acpPrefix, models: { availableModels: [] } };
    },
    forkSession: async () => ({ sessionId: `${acpPrefix}-fork`, models: { availableModels: [] } }),
    setConfigOption: async () => ({ configOptions: [] }),
    setModel: async () => ({}),
    prompt: async () => {
      maybeThrowInjected(true);
      handlers.onUpdate?.(acpPrefix, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "ok" },
      });
      return { stopReason: "end_turn" };
    },
    notifyCancel: () => {},
    cancel: () => {},
    closeSession: async () => ({}),
    setMcpServers: () => {},
    rebindHandlers: (next: any) => {
      Object.assign(handlers, next);
    },
    supportsCloseSession: () => true,
    supportsEmbeddedContext: () => true,
    supportsImage: () => true,
    supportsAudio: () => false,
    supportsSystemPromptAppend: () => false,
    supportsResumeSession: () => true,
    supportsForkSession: () => true,
  };
  return proc;
}

function fakeCreateProc(app: CooldownApp) {
  return (options: { readonly env?: NodeJS.ProcessEnv; readonly onExit?: unknown }): any => {
    const sessionID = options?.env?.OPENCODE_SESSION_ID ?? "";
    if (!sessionID) {
      const liveBlockKind = app.bridge?.getGlobalBlockState?.().kind;
      if (liveBlockKind === "cooldown") app.backgroundProbeSpawnsDuringCooldown += 1;
      if (app.bridge?.getTosDisabledState?.()) app.backgroundProbeSpawnsDuringTos += 1;
      return makeParkableProc(app, options, "probe");
    }
    if (options?.onExit === undefined && app.cleanGenerateInFlight > 0) {
      return makeParkableProc(app, options, "btw");
    }
    app.procSpawns += 1;
    if (app.activeCooldownBucket === "global" && app.tosTriggerInFlight === 0) {
      app.procSpawnsDuringCooldown += 1;
    } else if (
      app.activeCooldownBucket !== "none" &&
      app.tosTriggerInFlight === 0 &&
      (app.inFlightUncoveredBySession.get(sessionID) ?? 0) <= 0
    ) {
      app.procSpawnsDuringCooldown += 1;
    }
    if (
      app.tosLatchedForConn === app.activeConnId &&
      app.tosTriggerInFlight === 0 &&
      (app.inFlightNonTosBySession.get(sessionID) ?? 0) <= 0
    ) {
      app.procSpawnsDuringTos += 1;
    }
    const throwTos = app.tosTriggerInFlight > 0;
    const throw429 = app.establish429InFlight > 0;
    return {
      isClosed: true,
      dispose: async () => {},
      initialize: async () => {
        if (throw429) throw new Error(QUOTA_429_ERROR);
        throw new Error(throwTos ? TOS_DISABLED_ERROR : "fake-proc-called");
      },
    };
  };
}

function makeBridge(app: CooldownApp): AgySessionBridge {
  return new AgySessionBridge(makeBridgeContext(app), process.cwd(), {
    codeMode: { enabled: false },
    disableHandover: true,
    resolveBinaryDiagnostic: () => ({ path: "agy", error: null }),
    createProc: fakeCreateProc(app),
  });
}

function checkParkedDisposed(bridge: AgySessionBridge, prevWarm: any, prevBtw: any): boolean {
  const curWarm = (bridge as any).warmProc?.proc;
  const curBtw = (bridge as any).btwWarmProc?.proc;
  if (prevWarm && (!prevWarm.disposed || curWarm === prevWarm)) return true;
  if (prevBtw && (!prevBtw.disposed || curBtw === prevBtw)) return true;
  return false;
}

function seedCooldown(store: Map<string, unknown>, bucket: "gemini" | "global"): void {
  const now = Date.now();
  store.set(COOLDOWN_KEY, {
    [bucket]: { until: now + 600_000, startedAt: now, reason: "RESOURCE_EXHAUSTED (code 429)" },
  });
}

const cooldownHost = host<CooldownApp, Action, Reply, CooldownSnapshot>({
  open() {
    const store = new Map<string, unknown>();
    const app: CooldownApp = {
      store,
      bridge: undefined as unknown as AgySessionBridge,
      activeConnId: "conn-a",
      activeCooldownBucket: "none",
      tosLatchedForConn: null,
      tosTriggerInFlight: 0,
      establish429InFlight: 0,
      quota429Bucket: "none",
      session429Untripped: 0,
      tosUntripped: 0,
      session429Bypassed: 0,
      session429Spawns: 0,
      usageFailureMismatch: null,
      procSpawns: 0,
      procSpawnsDuringCooldown: 0,
      procSpawnsDuringTos: 0,
      backgroundProbeSpawnsDuringCooldown: 0,
      backgroundProbeSpawnsDuringTos: 0,
      bypassedRequests: 0,
      tosBypassedRequests: 0,
      tosClearedWithoutIdentityChange: false,
      tosRemainedAfterIdentitySwitch: false,
      cleanGenerateInFlight: 0,
      warmSlotsParkedCount: 0,
      warmSlotsLeakedOnGlobalBlock: false,
      warmSlotsLeakedOnTos: false,
      warmSlotsLeakedOnCredentialSwitch: false,
      reconcileClearedGlobalOrTos: 0,
      reconcileClearedPrematurely: 0,
      reconcileFailedToClear: 0,
      reconcileClearedCount: 0,
      inFlightUncoveredBySession: new Map(),
      inFlightNonTosBySession: new Map(),
    };
    app.bridge = makeBridge(app);
    return app;
  },
  async act(app, action): Promise<Reply> {
    if (action.op === "seedAndReload") {
      await app.bridge.disposeAll({ allowHandover: false });
      seedCooldown(app.store, action.bucket);
      app.activeCooldownBucket = action.bucket;
      app.tosLatchedForConn = null;
      app.quota429Bucket = "none";
      app.bridge = makeBridge(app);
      return { op: "seedAndReload", bucket: action.bucket };
    }

    if (action.op === "clearCooldown") {
      await app.bridge.disposeAll({ allowHandover: false });
      app.store.delete(COOLDOWN_KEY);
      app.activeCooldownBucket = "none";
      app.tosLatchedForConn = null;
      app.quota429Bucket = "none";
      app.bridge = makeBridge(app);
      return { op: "clearCooldown" };
    }

    if (action.op === "reconcileQuota") {
      const bridge = app.bridge;
      const connAtStart = app.activeConnId;
      await (bridge as any).loadPersistedCooldown();
      if ((bridge as any).disposed === true || app.bridge !== bridge || app.activeConnId !== connAtStart) {
        return { op: "reconcileQuota", bucket: action.bucket, mode: action.mode, cleared: [] };
      }
      const blockBefore = bridge.getGlobalBlockState();
      const tosBefore = blockBefore.kind === "tos_disabled" || app.tosLatchedForConn === app.activeConnId;
      const globalBefore = blockBefore.kind !== "none" || app.activeCooldownBucket === "global";
      const map = (bridge as any).cooldownsByBucket as Map<string, { until: number; reason: string; kind?: string; startedAt?: number }>;
      const entry = map.get(action.bucket);
      const startedAt = entry?.startedAt ?? Date.now();
      const group = action.bucket === "gemini" ? "Gemini" : "Claude and GPT";
      const nowMs =
        action.mode === "positive-inside-floor"
          ? startedAt + Math.floor(COOLDOWN_MIN_MS / 2)
          : startedAt + COOLDOWN_MIN_MS + 1_000;
      const activeNonUnavailableBefore =
        entry !== undefined && entry.until > nowMs && entry.kind !== "unavailable";
      const rows =
        action.mode === "partial-zero"
          ? [
              { group, window: "5h", percentRemaining: 95 },
              { group, window: "Weekly", percentRemaining: 0 },
            ]
          : [
              { group, window: "5h", percentRemaining: 95 },
              { group, window: "Weekly", percentRemaining: 95 },
            ];
      const cleared = bridge.reconcileCooldownsFromQuota(rows, { fetchedAtMs: nowMs, nowMs });
      const blockAfter = bridge.getGlobalBlockState();
      if (globalBefore || tosBefore) {
        if (cleared.length > 0 || (blockBefore.kind !== "none" && blockAfter.kind === "none")) {
          app.reconcileClearedGlobalOrTos += 1;
        }
      }
      if (
        (action.mode === "positive-inside-floor" || action.mode === "partial-zero") &&
        cleared.includes(action.bucket)
      ) {
        app.reconcileClearedPrematurely += 1;
      }
      if (
        action.mode === "positive-past-floor" &&
        activeNonUnavailableBefore &&
        !globalBefore &&
        !tosBefore
      ) {
        const stillActive = bridge.getActiveCooldowns(nowMs).some((c) => c.bucket === action.bucket);
        if (stillActive) app.reconcileFailedToClear += 1;
      }
      if (cleared.includes(action.bucket)) {
        app.reconcileClearedCount += 1;
        if (app.activeCooldownBucket === action.bucket) app.activeCooldownBucket = "none";
        if (app.quota429Bucket === action.bucket) app.quota429Bucket = "none";
      }
      return { op: "reconcileQuota", bucket: action.bucket, mode: action.mode, cleared };
    }

    if (action.op === "parkWarmSlots") {
      const bridge = app.bridge;
      app.cleanGenerateInFlight += 1;
      try {
        await bridge.probeCatalogAndHealth({ force: true }).catch(() => {});
        const result = await bridge.createLanguageModel("gemini-4-neon").doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "btw" }] }],
          headers: {
            "x-opencode-request-kind": "generate",
            "x-opencode-session-id": "s1",
          },
        } as any);
        const reader = result.stream.getReader();
        for (;;) {
          const { done } = await reader.read();
          if (done) break;
        }
      } catch {}
      finally {
        app.cleanGenerateInFlight -= 1;
      }
      const parkedWarm = Boolean((bridge as any).warmProc?.proc);
      const parkedBtw = Boolean((bridge as any).btwWarmProc?.proc);
      if (parkedWarm && parkedBtw) app.warmSlotsParkedCount += 1;
      return { op: "parkWarmSlots", parkedWarm, parkedBtw };
    }

    if (action.op === "recordUsageFailure") {
      const bridge = app.bridge;
      const prevWarm = (bridge as any).warmProc?.proc;
      const prevBtw = (bridge as any).btwWarmProc?.proc;
      const error =
        action.kind === "tos"
          ? new Error(TOS_DISABLED_ERROR)
          : new Error(QUOTA_429_ERROR);
      const block = bridge.recordUsageFailure(error);
      if ((bridge as any).disposed === true) {
        return { op: "recordUsageFailure", kind: action.kind, blockKind: "plugin_disposed" };
      }
      const cooldowns = (bridge as any).cooldownsByBucket as Map<string, unknown>;
      const tripped = action.kind === "tos" ? block.kind === "tos_disabled" : cooldowns.has("global");
      if (!tripped) {
        app.usageFailureMismatch = `${action.kind} => ${block.kind}`;
      }
      if (block.kind === "tos_disabled") {
        app.tosLatchedForConn = app.activeConnId;
        app.activeCooldownBucket = "global";
        if (checkParkedDisposed(bridge, prevWarm, prevBtw)) app.warmSlotsLeakedOnTos = true;
      } else if (block.kind === "cooldown") {
        app.activeCooldownBucket = "global";
        if (checkParkedDisposed(bridge, prevWarm, prevBtw)) app.warmSlotsLeakedOnGlobalBlock = true;
      }
      return { op: "recordUsageFailure", kind: action.kind, blockKind: block.kind };
    }

    if (action.op === "establishQuota429") {
      const bridge = app.bridge;
      const bucket: CooldownBucket = action.modelID.includes("gemini") ? "gemini" : "claude-gpt";
      app.establish429InFlight += 1;
      let rawFinish = "missing_finish";
      try {
        const result = await bridge.createLanguageModel(action.modelID).doStream({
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
        const status = (err as { readonly statusCode?: number })?.statusCode;
        rawFinish = status ? `api_error_${status}` : "error";
      } finally {
        app.establish429InFlight -= 1;
      }
      if ((bridge as any).disposed === true) {
        return { op: "establishQuota429", sessionID: action.sessionID, modelID: action.modelID, rawFinish: "plugin_disposed" };
      }
      if (rawFinish === "circuit_open" || rawFinish === "tos_disabled" || rawFinish === "plugin_disposed") {
        return { op: "establishQuota429", sessionID: action.sessionID, modelID: action.modelID, rawFinish };
      }
      const cooldowns = (bridge as any).cooldownsByBucket as Map<string, unknown>;
      if (!cooldowns.has(bucket)) app.session429Untripped += 1;
      app.quota429Bucket = bucket;
      return { op: "establishQuota429", sessionID: action.sessionID, modelID: action.modelID, rawFinish };
    }

    if (action.op === "triggerTosDisable") {
      const bridge = app.bridge;
      const connAtStart = app.activeConnId;
      const prevWarm = (bridge as any).warmProc?.proc;
      const prevBtw = (bridge as any).btwWarmProc?.proc;
      app.tosTriggerInFlight += 1;
      let rawFinish = "missing_finish";
      try {
        const result = await bridge.createLanguageModel(action.modelID).doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
          headers: {
            "x-opencode-request-kind": "primary",
            "x-opencode-session-id": action.sessionID,
          },
        } as any);
        const reader = result.stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value?.type === "finish") rawFinish = String(value.finishReason?.raw ?? "unknown");
          if (value?.type === "error") {
            const status = (value.error as { readonly statusCode?: unknown })?.statusCode;
            rawFinish = typeof status === "number" ? `api_error_${status}` : "error";
          }
        }
      } catch (err) {
        const status = (err as { readonly statusCode?: unknown })?.statusCode;
        rawFinish = typeof status === "number" ? `api_error_${status}` : "error";
      } finally {
        app.tosTriggerInFlight -= 1;
      }
      if (app.bridge === bridge && bridge.getTosDisabledState() && app.activeConnId === connAtStart) {
        app.tosLatchedForConn = connAtStart;
        app.activeCooldownBucket = "global";
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (checkParkedDisposed(bridge, prevWarm, prevBtw)) app.warmSlotsLeakedOnTos = true;
      } else if (
        app.bridge === bridge &&
        app.activeConnId === connAtStart &&
        (bridge as any).disposed !== true &&
        !bridge.getTosDisabledState() &&
        (rawFinish === "api_error_403" || rawFinish === "error")
      ) {
        app.tosUntripped += 1;
      }
      return { op: "triggerTosDisable", sessionID: action.sessionID, modelID: action.modelID, rawFinish };
    }

    if (action.op === "expireCooldownPast60s") {
      // Simulate >60s passing so the 60s global/bucket cooldown expires while the ToS latch must stay active.
      const map = (app.bridge as any).cooldownsByBucket as Map<string, { until: number; reason: string }>;
      for (const [bucket, entry] of map.entries()) {
        map.set(bucket, { ...entry, until: Date.now() - 1_000 });
      }
      app.store.delete(COOLDOWN_KEY);
      app.activeCooldownBucket = "none";
      const block = app.bridge.getGlobalBlockState();
      if (app.tosLatchedForConn === app.activeConnId && block.kind !== "tos_disabled") {
        app.tosClearedWithoutIdentityChange = true;
      }
      return { op: "expireCooldownPast60s", blockKind: block.kind };
    }

    if (action.op === "switchCredential") {
      if (action.integrationID === "other-provider") {
        await app.bridge.handleCredentialChanged("other-provider");
        const block = app.bridge.getGlobalBlockState();
        if (app.tosLatchedForConn === app.activeConnId && block.kind !== "tos_disabled") {
          app.tosClearedWithoutIdentityChange = true;
        }
        return { op: "switchCredential", target: action.target, integrationID: action.integrationID, blockKind: block.kind };
      }
      const prevConn = app.activeConnId;
      const bridge = app.bridge;
      const prevWarm = (bridge as any).warmProc?.proc;
      const prevBtw = (bridge as any).btwWarmProc?.proc;
      app.activeConnId = action.target;
      if (action.target !== prevConn) {
        app.tosLatchedForConn = null;
        app.activeCooldownBucket = "none";
        app.quota429Bucket = "none";
      }
      await bridge.handleCredentialChanged("agy-client");
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (action.target !== prevConn && checkParkedDisposed(bridge, prevWarm, prevBtw)) {
        app.warmSlotsLeakedOnCredentialSwitch = true;
      }
      const block = bridge.getGlobalBlockState();
      if (block.kind === "none") {
        app.tosLatchedForConn = null;
        app.activeCooldownBucket = "none";
        app.quota429Bucket = "none";
      }
      const tosAfterSwitch = bridge.getTosDisabledState();
      if (
        action.target !== prevConn &&
        app.tosTriggerInFlight === 0 &&
        tosAfterSwitch !== undefined &&
        !tosAfterSwitch.identity.includes(action.target)
      ) {
        app.tosRemainedAfterIdentitySwitch = true;
      }
      return { op: "switchCredential", target: action.target, integrationID: action.integrationID, blockKind: block.kind };
    }

    const coveredAtStart = cooldownCovers(app.activeCooldownBucket, action.modelID);
    const tosActiveAtStart = app.tosLatchedForConn === app.activeConnId;
    const quota429CoveredAtStart = cooldownCovers(app.quota429Bucket, action.modelID);
    const spawnsBefore = app.procSpawns;
    if (!coveredAtStart) {
      app.inFlightUncoveredBySession.set(
        action.sessionID,
        (app.inFlightUncoveredBySession.get(action.sessionID) ?? 0) + 1,
      );
    }
    if (!tosActiveAtStart) {
      app.inFlightNonTosBySession.set(
        action.sessionID,
        (app.inFlightNonTosBySession.get(action.sessionID) ?? 0) + 1,
      );
    }
    let rawFinish = "missing_finish";
    let errorStatusCode: number | undefined;
    let errorIsRetryable: boolean | undefined;
    const captureError = (err: unknown) => {
      const status = (err as { readonly statusCode?: unknown })?.statusCode;
      const retryable = (err as { readonly isRetryable?: unknown })?.isRetryable;
      errorStatusCode = typeof status === "number" ? status : undefined;
      errorIsRetryable = typeof retryable === "boolean" ? retryable : undefined;
      rawFinish = errorStatusCode !== undefined ? `api_error_${errorStatusCode}` : "error";
    };
    try {
      const result = await app.bridge.createLanguageModel(action.modelID).doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
        headers: {
          "x-opencode-request-kind": "primary",
          "x-opencode-session-id": action.sessionID,
        },
      } as any);
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value?.type === "finish") rawFinish = String(value.finishReason?.raw ?? "unknown");
        if (value?.type === "error") captureError(value.error);
      }
    } catch (err) {
      captureError(err);
    } finally {
      if (!coveredAtStart) {
        const remaining = (app.inFlightUncoveredBySession.get(action.sessionID) ?? 0) - 1;
        if (remaining <= 0) {
          app.inFlightUncoveredBySession.delete(action.sessionID);
        } else {
          app.inFlightUncoveredBySession.set(action.sessionID, remaining);
        }
      }
      if (!tosActiveAtStart) {
        const remaining = (app.inFlightNonTosBySession.get(action.sessionID) ?? 0) - 1;
        if (remaining <= 0) {
          app.inFlightNonTosBySession.delete(action.sessionID);
        } else {
          app.inFlightNonTosBySession.set(action.sessionID, remaining);
        }
      }
    }
    const coveredAtEnd = cooldownCovers(app.activeCooldownBucket, action.modelID);
    const tosActiveAtEnd = app.tosLatchedForConn === app.activeConnId;
    const blockedFinish =
      rawFinish === "circuit_open" ||
      rawFinish === "tos_disabled" ||
      rawFinish === "plugin_disposed" ||
      (errorStatusCode !== undefined && errorIsRetryable === false);
    if (coveredAtStart && coveredAtEnd && !blockedFinish) {
      app.bypassedRequests += 1;
    }
    if (tosActiveAtStart && tosActiveAtEnd && !blockedFinish) {
      app.tosBypassedRequests += 1;
    }
    if (quota429CoveredAtStart && app.quota429Bucket !== "none") {
      if (!blockedFinish) {
        app.session429Bypassed += 1;
      }
      if (app.procSpawns > spawnsBefore) app.session429Spawns += 1;
    }
    return { op: "sendPrompt", sessionID: action.sessionID, modelID: action.modelID, rawFinish, errorStatusCode, errorIsRetryable };
  },
  observe(app): CooldownSnapshot {
    return {
      activeConnId: app.activeConnId,
      activeCooldownBucket: app.activeCooldownBucket,
      tosLatchedForConn: app.tosLatchedForConn,
      quota429Bucket: app.quota429Bucket,
      session429Untripped: app.session429Untripped,
      tosUntripped: app.tosUntripped,
      session429Bypassed: app.session429Bypassed,
      session429Spawns: app.session429Spawns,
      usageFailureMismatch: app.usageFailureMismatch,
      procSpawnsDuringCooldown: app.procSpawnsDuringCooldown,
      procSpawnsDuringTos: app.procSpawnsDuringTos,
      backgroundProbeSpawnsDuringCooldown: app.backgroundProbeSpawnsDuringCooldown,
      backgroundProbeSpawnsDuringTos: app.backgroundProbeSpawnsDuringTos,
      liveTosDisabled: app.bridge?.getTosDisabledState?.() !== undefined,
      liveBlockKind: app.bridge?.getGlobalBlockState?.().kind ?? "none",
      bypassedRequests: app.bypassedRequests,
      tosBypassedRequests: app.tosBypassedRequests,
      tosClearedWithoutIdentityChange: app.tosClearedWithoutIdentityChange,
      tosRemainedAfterIdentitySwitch: app.tosRemainedAfterIdentitySwitch,
      warmSlotsParkedCount: app.warmSlotsParkedCount,
      warmSlotsLeakedOnGlobalBlock: app.warmSlotsLeakedOnGlobalBlock,
      warmSlotsLeakedOnTos: app.warmSlotsLeakedOnTos,
      warmSlotsLeakedOnCredentialSwitch: app.warmSlotsLeakedOnCredentialSwitch,
      reconcileClearedGlobalOrTos: app.reconcileClearedGlobalOrTos,
      reconcileClearedPrematurely: app.reconcileClearedPrematurely,
      reconcileFailedToClear: app.reconcileFailedToClear,
      reconcileClearedCount: app.reconcileClearedCount,
    };
  },
  async close(app) {
    await app.bridge.disposeAll({ allowHandover: false });
  },
});

export default test<Action>({
  id: "cooldown-circuit-breaker",
  maxSteps: 12,
  concurrency: 2,
  cover: {
    "tos-latch-active": 5,
    "tos-latch-past-60s": 2,
    "session-429-bucket": 5,
    "quota-reconciled": 5,
  },
  hosts: { bridge: cooldownHost },
  choices(w): Choice<Action>[] {
    const snap = w.snapshots.bridge;
    if (snap.activeCooldownBucket === "none" && snap.tosLatchedForConn === null) {
      const options: Choice<Action>[] = [
        choice({ op: "parkWarmSlots" }, 3),
        choice({ op: "seedAndReload", bucket: "gemini" }, 2),
        choice({ op: "seedAndReload", bucket: "global" }, 1),
        choice({ op: "triggerTosDisable", sessionID: "s1", modelID: "gemini-4-neon" }, 3),
        choice({ op: "establishQuota429", sessionID: "s2", modelID: "gemini-4-neon" }, 3),
        choice({ op: "recordUsageFailure", kind: "quota" }, 2),
        choice({ op: "recordUsageFailure", kind: "tos" }, 2),
        choice({ op: "switchCredential", target: snap.activeConnId === "conn-a" ? "conn-b" : "conn-a", integrationID: "agy-client" }, 2),
      ];
      if (snap.quota429Bucket === "gemini" || snap.quota429Bucket === "claude-gpt") {
        options.push(choice({ op: "reconcileQuota", bucket: snap.quota429Bucket, mode: "positive-past-floor" }, 3));
        options.push(choice({ op: "reconcileQuota", bucket: snap.quota429Bucket, mode: "positive-inside-floor" }, 2));
        options.push(choice({ op: "reconcileQuota", bucket: snap.quota429Bucket, mode: "partial-zero" }, 2));
      }
      return options;
    }
    const options: Choice<Action>[] = [];
    for (const sessionID of ["s1", "s2"] as const) {
      for (const modelID of ["gemini-4-neon", "claude-sonnet-4-6"] as const) {
        const blocked =
          snap.tosLatchedForConn !== null ||
          cooldownCovers(snap.activeCooldownBucket, modelID) ||
          cooldownCovers(snap.quota429Bucket, modelID);
        options.push(choice({ op: "sendPrompt", sessionID, modelID }, blocked ? 3 : 1));
      }
    }
    const reconcileBucket: "gemini" | "claude-gpt" =
      snap.activeCooldownBucket === "claude-gpt" || snap.quota429Bucket === "claude-gpt"
        ? "claude-gpt"
        : "gemini";
    options.push(choice({ op: "reconcileQuota", bucket: reconcileBucket, mode: "positive-past-floor" }, 3));
    options.push(choice({ op: "reconcileQuota", bucket: reconcileBucket, mode: "positive-inside-floor" }, 2));
    options.push(choice({ op: "reconcileQuota", bucket: reconcileBucket, mode: "partial-zero" }, 2));
    if (snap.tosLatchedForConn !== null) {
      options.push(choice({ op: "expireCooldownPast60s" }, 3));
      const otherConn: ConnID = snap.activeConnId === "conn-a" ? "conn-b" : "conn-a";
      options.push(choice({ op: "switchCredential", target: snap.activeConnId, integrationID: "other-provider" }, 2));
      options.push(choice({ op: "switchCredential", target: snap.activeConnId, integrationID: "agy-client" }, 1));
      options.push(choice({ op: "switchCredential", target: otherConn, integrationID: "agy-client" }, 2));
    }
    options.push(choice({ op: "clearCooldown" }, 1));
    return options;
  },
  async act(w, action) {
    w.hosts.bridge.send(action);
  },
  reply(_w, sent, reply) {
    if (sent.action.op === "sendPrompt" && reply.op === "sendPrompt" && reply.errorStatusCode !== undefined) {
      assert(
        reply.errorIsRetryable === false,
        "blocked-errors-non-retryable",
        `blocked sendPrompt error ${reply.errorStatusCode} was retryable=${String(reply.errorIsRetryable)}`,
      );
    }
  },
  check(w) {
    const snap = w.snapshots.bridge;
    w.collect(snap.activeCooldownBucket, "cooldown-bucket");
    w.collect(snap.activeConnId, "conn-id");
    if (snap.tosLatchedForConn !== null) w.collect("tos-latch-active");
    if (snap.liveTosDisabled) w.collect("tos-latch-active");
    if (snap.tosLatchedForConn === snap.activeConnId) {
      assert(snap.liveTosDisabled, "live-tos-latch-matches-harness", "harness ToS latch active but live bridge has no ToS disable state");
      assert(snap.liveBlockKind === "tos_disabled", "live-block-kind-is-tos", `live block kind was ${snap.liveBlockKind} while harness ToS latch active`);
    }
    if (snap.tosLatchedForConn !== null && snap.activeCooldownBucket === "none") w.collect("tos-latch-past-60s");
    if (snap.quota429Bucket !== "none" && snap.activeCooldownBucket === "none") w.collect("session-429-bucket");
    if (snap.warmSlotsParkedCount > 0) w.collect("warm-slots-parked");
    if (snap.reconcileClearedCount > 0) w.collect("quota-reconciled");
    assert(
      snap.reconcileClearedGlobalOrTos === 0,
      "reconcile-preserves-global-and-tos-blocks",
      `${snap.reconcileClearedGlobalOrTos} quota reconciliation(s) cleared a global cooldown or ToS latch`,
    );
    assert(
      snap.reconcileClearedPrematurely === 0,
      "reconcile-respects-floor-and-zero-windows",
      `${snap.reconcileClearedPrematurely} quota reconciliation(s) cleared a cooldown inside the floor or with a zero window`,
    );
    assert(
      snap.reconcileFailedToClear === 0,
      "reconcile-clears-positive-past-floor-bucket",
      `${snap.reconcileFailedToClear} positive past-floor quota reconciliation(s) failed to clear an active bucket cooldown`,
    );
    assert(
      snap.bypassedRequests === 0,
      "cooldown-blocks-all-covered-requests",
      `${snap.bypassedRequests} covered request(s) bypassed the active ${snap.activeCooldownBucket} cooldown`,
    );
    assert(
      snap.procSpawnsDuringCooldown === 0,
      "no-proc-spawn-during-cooldown",
      `${snap.procSpawnsDuringCooldown} ACP process spawn(s) started while covered by the active ${snap.activeCooldownBucket} cooldown`,
    );
    assert(
      snap.tosBypassedRequests === 0,
      "tos-latch-blocks-all-requests",
      `${snap.tosBypassedRequests} request(s) bypassed the active ToS disable latch`,
    );
    assert(
      snap.procSpawnsDuringTos === 0,
      "no-proc-spawn-during-tos-latch",
      `${snap.procSpawnsDuringTos} ACP process spawn(s) started while ToS disable latch was active`,
    );
    assert(
      !snap.tosClearedWithoutIdentityChange,
      "tos-latch-survives-past-60s-cooldown",
      "ToS disable latch cleared without an auth identity change",
    );
    assert(
      !snap.tosRemainedAfterIdentitySwitch,
      "tos-latch-clears-on-credential-switch",
      "ToS disable latch remained active after switching agy-client credentials",
    );
    assert(
      snap.session429Untripped === 0,
      "session-establishment-429-trips-model-cooldown",
      `${snap.session429Untripped} session-establishment 429 failure(s) did not trip the model cooldown breaker`,
    );
    assert(
      snap.session429Bypassed === 0,
      "session-429-cooldown-blocks-covered-requests",
      `${snap.session429Bypassed} request(s) bypassed the model cooldown tripped by a session-establishment 429`,
    );
    assert(
      snap.session429Spawns === 0,
      "session-429-cooldown-blocks-proc-spawns",
      `${snap.session429Spawns} ACP process spawn(s) started while a session-establishment 429 cooldown covered the model`,
    );
    assert(
      snap.usageFailureMismatch === null,
      "record-usage-failure-classifies-403-429",
      `recordUsageFailure returned an unexpected block state: ${snap.usageFailureMismatch ?? ""}`,
    );
    assert(
      snap.tosUntripped === 0,
      "tos-disable-trips-latch",
      `${snap.tosUntripped} ToS disable failure(s) did not trip the live ToS latch`,
    );
    assert(
      snap.backgroundProbeSpawnsDuringCooldown === 0,
      "no-background-probe-during-cooldown",
      `${snap.backgroundProbeSpawnsDuringCooldown} background probe spawn(s) started during a live global cooldown`,
    );
    assert(
      snap.backgroundProbeSpawnsDuringTos === 0,
      "no-background-probe-during-tos-latch",
      `${snap.backgroundProbeSpawnsDuringTos} background probe spawn(s) started during a live ToS latch`,
    );
    assert(
      !snap.warmSlotsLeakedOnGlobalBlock,
      "warm-slots-cleared-on-global-block",
      "warmProc or btwWarmProc remained live after global cooldown breaker tripped",
    );
    assert(
      !snap.warmSlotsLeakedOnTos,
      "warm-slots-cleared-on-tos-latch",
      "warmProc or btwWarmProc remained live after ToS disable latch tripped",
    );
    assert(
      !snap.warmSlotsLeakedOnCredentialSwitch,
      "warm-slots-cleared-on-credential-switch",
      "warmProc or btwWarmProc remained live after switching agy-client credential identity",
    );
  },
});
