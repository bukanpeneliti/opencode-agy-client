import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { AgySessionBridge, type BridgeContext } from "../src/session-bridge.js";

const COOLDOWN_KEY = "opencode-agy-client:cooldowns:v1";

type CooldownBucket = "none" | "gemini" | "global";
type ModelID = "gemini-4-neon" | "claude-sonnet-4-6";
type SessionID = "s1" | "s2";

interface CooldownApp {
  readonly store: Map<string, unknown>;
  bridge: AgySessionBridge;
  activeCooldownBucket: CooldownBucket;
  procSpawns: number;
  procSpawnsDuringCooldown: number;
  bypassedRequests: number;
  readonly inFlightUncoveredBySession: Map<string, number>;
}

interface CooldownSnapshot {
  readonly activeCooldownBucket: CooldownBucket;
  readonly procSpawnsDuringCooldown: number;
  readonly bypassedRequests: number;
}

type Action =
  | { readonly op: "seedAndReload"; readonly bucket: "gemini" | "global" }
  | { readonly op: "sendPrompt"; readonly sessionID: SessionID; readonly modelID: ModelID }
  | { readonly op: "clearCooldown" };

type Reply =
  | { readonly op: "seedAndReload"; readonly bucket: "gemini" | "global" }
  | { readonly op: "sendPrompt"; readonly sessionID: SessionID; readonly modelID: ModelID; readonly rawFinish: string }
  | { readonly op: "clearCooldown" };

function cooldownCovers(bucket: CooldownBucket, modelID: ModelID): boolean {
  if (bucket === "global") return true;
  if (bucket === "gemini") return modelID.includes("gemini");
  return false;
}

function makeBridgeContext(store: Map<string, unknown>): BridgeContext {
  return {
    location: { directory: process.cwd() },
    storage: {
      async get(key: string): Promise<unknown> {
        await new Promise<void>((resolve) => setImmediate(resolve));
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

function fakeCreateProc(app: CooldownApp) {
  return (options: { readonly env?: NodeJS.ProcessEnv }): any => {
    app.procSpawns += 1;
    const sessionID = options?.env?.OPENCODE_SESSION_ID ?? "";
    if (app.activeCooldownBucket === "global") {
      app.procSpawnsDuringCooldown += 1;
    } else if (
      app.activeCooldownBucket !== "none" &&
      (app.inFlightUncoveredBySession.get(sessionID) ?? 0) <= 0
    ) {
      app.procSpawnsDuringCooldown += 1;
    }
    return {
      isClosed: true,
      dispose: async () => {},
      initialize: async () => {
        throw new Error("fake-proc-called");
      },
    };
  };
}

function makeBridge(app: CooldownApp): AgySessionBridge {
  return new AgySessionBridge(makeBridgeContext(app.store), process.cwd(), {
    codeMode: { enabled: false },
    disableHandover: true,
    createProc: fakeCreateProc(app),
  });
}

function seedCooldown(store: Map<string, unknown>, bucket: "gemini" | "global"): void {
  store.set(COOLDOWN_KEY, {
    [bucket]: { until: Date.now() + 600_000, reason: "RESOURCE_EXHAUSTED (code 429)" },
  });
}

const cooldownHost = host<CooldownApp, Action, Reply, CooldownSnapshot>({
  open() {
    const store = new Map<string, unknown>();
    const app: CooldownApp = {
      store,
      bridge: undefined as unknown as AgySessionBridge,
      activeCooldownBucket: "none",
      procSpawns: 0,
      procSpawnsDuringCooldown: 0,
      bypassedRequests: 0,
      inFlightUncoveredBySession: new Map(),
    };
    app.bridge = makeBridge(app);
    return app;
  },
  async act(app, action): Promise<Reply> {
    if (action.op === "seedAndReload") {
      await app.bridge.disposeAll({ allowHandover: false });
      seedCooldown(app.store, action.bucket);
      app.activeCooldownBucket = action.bucket;
      app.bridge = makeBridge(app);
      return { op: "seedAndReload", bucket: action.bucket };
    }

    if (action.op === "clearCooldown") {
      await app.bridge.disposeAll({ allowHandover: false });
      app.store.delete(COOLDOWN_KEY);
      app.activeCooldownBucket = "none";
      app.bridge = makeBridge(app);
      return { op: "clearCooldown" };
    }

    const covered = cooldownCovers(app.activeCooldownBucket, action.modelID);
    if (!covered) {
      app.inFlightUncoveredBySession.set(
        action.sessionID,
        (app.inFlightUncoveredBySession.get(action.sessionID) ?? 0) + 1,
      );
    }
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
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value?.type === "finish") rawFinish = String(value.finishReason?.raw ?? "unknown");
      }
    } catch {
      rawFinish = "error";
    } finally {
      if (!covered) {
        const remaining = (app.inFlightUncoveredBySession.get(action.sessionID) ?? 0) - 1;
        if (remaining <= 0) {
          app.inFlightUncoveredBySession.delete(action.sessionID);
        } else {
          app.inFlightUncoveredBySession.set(action.sessionID, remaining);
        }
      }
    }
    if (
      cooldownCovers(app.activeCooldownBucket, action.modelID) &&
      rawFinish !== "circuit_open" &&
      rawFinish !== "plugin_disposed"
    ) {
      app.bypassedRequests += 1;
    }
    return { op: "sendPrompt", sessionID: action.sessionID, modelID: action.modelID, rawFinish };
  },
  observe(app): CooldownSnapshot {
    return {
      activeCooldownBucket: app.activeCooldownBucket,
      procSpawnsDuringCooldown: app.procSpawnsDuringCooldown,
      bypassedRequests: app.bypassedRequests,
    };
  },
  async close(app) {
    await app.bridge.disposeAll({ allowHandover: false });
  },
});

export default test<Action>({
  id: "cooldown-circuit-breaker",
  maxSteps: 10,
  concurrency: 2,
  hosts: { bridge: cooldownHost },
  choices(w): Choice<Action>[] {
    const snap = w.snapshots.bridge;
    if (snap.activeCooldownBucket === "none") {
      return [choice({ op: "seedAndReload", bucket: "gemini" }, 2), choice({ op: "seedAndReload", bucket: "global" }, 1)];
    }
    const options: Choice<Action>[] = [];
    for (const sessionID of ["s1", "s2"] as const) {
      for (const modelID of ["gemini-4-neon", "claude-sonnet-4-6"] as const) {
        options.push(
          choice({ op: "sendPrompt", sessionID, modelID }, cooldownCovers(snap.activeCooldownBucket, modelID) ? 3 : 1),
        );
      }
    }
    options.push(choice({ op: "clearCooldown" }, 1));
    return options;
  },
  async act(w, action) {
    w.hosts.bridge.send(action);
  },
  check(w) {
    const snap = w.snapshots.bridge;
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
  },
});
