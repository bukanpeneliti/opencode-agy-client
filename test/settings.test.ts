import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { gen, property, type Gen } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";

import plugin from "../src/index.js";
import { clearAgyQuotaCache, fetchAgyQuotaStructured } from "../src/binary.js";
import {
  isGeneratedQuotaBridgeToken,
  isValidQuotaBridgeToken,
  QUOTA_BRIDGE_PORT_ENV,
  QUOTA_BRIDGE_TOKEN_ENV,
  startAgyQuotaBridge,
} from "../src/quota-bridge.js";
import { RESERVED_MCP_NAMES } from "../src/code-mode-config.js";
import { AGY_RPC_EVENT_TYPES, AGY_RPC_ID, AgyRpc, QUOTA_BRIDGE_TOKEN_MIN_LENGTH } from "../src/rpc.js";
import { AgySessionBridge, formatDuplicateConnectionsWarning } from "../src/session-bridge.js";
import {
  DEFAULT_EFFECTIVE_SETTINGS,
  REFRESH_REQUIRED_SETTING_KEYS,
  SETTINGS_MIGRATED_STORAGE_KEY,
  SETTINGS_STORAGE_KEY,
  applyPatchToOverrides,
  applyResetToOverrides,
  areStoredOverridesEqual,
  buildAvailableMcpServers,
  createSettingsMutationQueue,
  diffEffectiveSettings,
  hasLegacyPluginOptions,
  importLegacyPluginOptions,
  mergeEffectiveSettings,
  mergeImportedOverrides,
  pruneEmptyOverrides,
  resolveQuotaBridgePortState,
  resolveQuotaBridgeTokenState,
  sanitizeStoredOverrides,
  toPublicOverrides,
} from "../src/settings-store.js";

interface RpcErrorEnvelope {
  readonly __rpcError: true;
  readonly name: string;
  readonly message: string;
  readonly data: any;
}

function isRpcError(value: unknown): value is RpcErrorEnvelope {
  return Boolean(value && typeof value === "object" && (value as any).__rpcError === true);
}

function createTempWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agy-settings-test-"));
}

async function withMissingAgyBinary<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.AGY_BIN;
  process.env.AGY_BIN = "__nonexistent_agy_binary_for_duplicate_connection_test__";
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = previous;
  }
}

async function getFreeLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error("Could not allocate a free loopback port."));
      });
    });
  });
}

async function setupMockPlugin(params?: {
  readonly options?: Record<string, any>;
  readonly initialStorage?: Record<string, any>;
  readonly mcpConfigEntries?: ReadonlyArray<readonly [string, any]>;
  readonly mcpLiveList?: ReadonlyArray<any>;
  readonly mcpList?: () => Promise<any>;
  readonly directory?: string;
  readonly integrationConnection?: any;
  readonly integrationCredential?: any;
  readonly integrationGet?: (input: any) => any;
  readonly connectExternal?: (input: any) => Promise<any>;
}) {
  const dir = params?.directory ?? createTempWorkspace();
  const storageMap = new Map<string, any>(Object.entries(params?.initialStorage ?? {}));
  let registeredHandlers: Record<string, (input: any, ctx: any) => Promise<any>> = {};
  const emittedEvents: Array<{ readonly type: string; readonly payload: any }> = [];
  let registeredProviderTransform: ((editor: any) => void) | undefined;
  let providerReloadCount = 0;
  let latestProviderEntry: any;
  let connectExternalCalls = 0;
  const integrationMethods: any[] = [];
  const applyProviderTransform = () => {
    if (!registeredProviderTransform) return;
    const entries = new Map<string, any>();
    registeredProviderTransform({
      get: (id: string) => entries.get(id),
      remove: (id: string) => {
        entries.delete(id);
      },
      add: (entry: any) => {
        const id = entry?.info?.id;
        if (typeof id === "string") entries.set(id, entry);
      },
    });
    const entry = entries.get("agy-client");
    if (entry) latestProviderEntry = entry;
  };

  const eventQueue: any[] = [];
  const pendingEventWaiters: Array<(result: IteratorResult<any>) => void> = [];
  const pushEvent = (event: any) => {
    const waiter = pendingEventWaiters.shift();
    if (waiter) waiter({ done: false, value: event });
    else eventQueue.push(event);
  };
  const subscribeEvents = (opts: any): AsyncIterable<any> => {
    const signal: AbortSignal | undefined = opts?.signal;
    const iterator = {
      async next(): Promise<IteratorResult<any>> {
        if (eventQueue.length > 0) return { done: false, value: eventQueue.shift() };
        if (signal?.aborted) return { done: true, value: undefined };
        return await new Promise<IteratorResult<any>>((resolve) => {
          let onAbort: () => void = () => {};
          const waiter = (result: IteratorResult<any>) => {
            signal?.removeEventListener("abort", onAbort);
            resolve(result);
          };
          onAbort = () => {
            const index = pendingEventWaiters.indexOf(waiter);
            if (index !== -1) pendingEventWaiters.splice(index, 1);
            resolve({ done: true, value: undefined });
          };
          pendingEventWaiters.push(waiter);
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
      async return(): Promise<IteratorResult<any>> {
        return { done: true, value: undefined };
      },
    };
    return {
      [Symbol.asyncIterator]() {
        return iterator;
      },
    };
  };

  const mockCtx: any = {
    location: { directory: dir, project: { id: "proj-test" } },
    options: params?.options ?? {},
    storage: {
      get: async (key: string) => {
        const val = storageMap.get(key);
        return val === undefined ? undefined : structuredClone(val);
      },
      set: async (key: string, value: any) => {
        storageMap.set(key, structuredClone(value));
      },
      remove: async (key: string) => {
        storageMap.delete(key);
      },
    },
    mcp: {
      transform: async (fn: (editor: any) => void) => {
        fn({
          list: () => params?.mcpConfigEntries ?? [],
        });
        return { dispose: async () => {} };
      },
      list: async () => (params?.mcpList ? await params.mcpList() : { data: params?.mcpLiveList ?? [] }),
    },
    websearch: {
      transform: async () => ({ dispose: async () => {} }),
    },
    tool: {
      transform: async () => ({ dispose: async () => {} }),
    },
    integration: {
      transform: async (fn: (editor: any) => void) => {
        fn({ update: () => {}, method: { update: ({ method }: any) => { integrationMethods.push(method); } } });
        return { dispose: async () => {} };
      },
      ...(params?.integrationGet ? { get: async (input: any) => await params.integrationGet!(input) } : {}),
      connection: {
        active: async () => params?.integrationConnection,
        resolve: async () => params?.integrationCredential,
        status: async () => {},
      },
      ...(params?.connectExternal
        ? {
            connect: {
              external: async (input: any) => {
                connectExternalCalls += 1;
                return await params.connectExternal!(input);
              },
            },
          }
        : {}),
    },
    provider: {
      transform: async (fn: (editor: any) => void) => {
        registeredProviderTransform = fn;
        applyProviderTransform();
        return { dispose: async () => {} };
      },
      reload: async () => {
        providerReloadCount += 1;
        applyProviderTransform();
      },
    },
    aisdk: {
      hook: async () => {},
    },
    session: {
      hook: async () => {},
      get: async () => undefined,
    },
    permission: {
      assert: async () => {},
    },
    event: {
      subscribe: subscribeEvents,
    },
    command: {
      transform: async () => {},
    },
    rpc: {
      register: async (_def: any, handlers: any) => {
        registeredHandlers = handlers;
        return {
          events: {
            emit: async (type: string, payload: any) => {
              emittedEvents.push({ type, payload: structuredClone(payload) });
            },
          },
          dispose: async () => {},
        };
      },
    },
  };

  const cleanup = await plugin.setup(mockCtx);
  const rpcContext = {
    error: (name: string, message: string, data: any): RpcErrorEnvelope => ({
      __rpcError: true,
      name,
      message,
      data,
    }),
  };

  const callRpc = async (method: string, input: any = {}) => {
    const handler = registeredHandlers[method];
    if (!handler) throw new Error(`RPC method not registered: ${method}`);
    return handler(input, rpcContext);
  };

  return {
    dir,
    storageMap,
    emittedEvents,
    integrationMethods,
    callRpc,
    pushEvent,
    get providerReloadCount() {
      return providerReloadCount;
    },
    get latestProviderEntry() {
      return latestProviderEntry;
    },
    get connectExternalCalls() {
      return connectExternalCalls;
    },
    cleanup: async () => {
      if (typeof cleanup === "function") await cleanup();
      if (!params?.directory) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

const originalQuotaEnvToken = process.env[QUOTA_BRIDGE_TOKEN_ENV];
const originalQuotaEnvPort = process.env[QUOTA_BRIDGE_PORT_ENV];

afterEach(() => {
  if (originalQuotaEnvToken === undefined) {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
  } else {
    process.env[QUOTA_BRIDGE_TOKEN_ENV] = originalQuotaEnvToken;
  }
  if (originalQuotaEnvPort === undefined) {
    delete process.env[QUOTA_BRIDGE_PORT_ENV];
  } else {
    process.env[QUOTA_BRIDGE_PORT_ENV] = originalQuotaEnvPort;
  }
});

describe("reserved MCP server names shared between code-mode config and settings store", () => {
  test("RESERVED_MCP_NAMES holds the canonical 8 entries and settings filtering excludes each one", () => {
    expect(RESERVED_MCP_NAMES.size).toBe(8);
    expect([...RESERVED_MCP_NAMES].sort()).toEqual(["code", "opencode", "opencode-code-mode", "opencode-delegate", "opencode-plugin-tools", "opencode-skill", "opencode-subagent", "opencode-worktree"]);
    const entries = [...RESERVED_MCP_NAMES].map((name) => [name.toUpperCase(), { type: "local", command: ["node", "srv.js"] }] as const);
    entries.push(["realsrv", { type: "local", command: ["node", "srv.js"] }] as const);
    const result = buildAvailableMcpServers(entries as any, []);
    expect(result.map((server) => server.name)).toEqual(["realsrv"]);
  });
});

describe("server settings persistence and RPC handlers", () => {
  test("imports legacy opencode.json(c) options into storage once and reports the legacy notice", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    delete process.env[QUOTA_BRIDGE_PORT_ENV];
    const legacyToken = "l".repeat(32) + "4242";
    const harness = await setupMockPlugin({
      options: {
        tui: false,
        gui: false,
        updates: { autoCheck: false },
        codeMode: { enabled: false, mcpAllow: ["docs"], mcpDeny: ["blocked"] },
        mcpForward: { enabled: false, allow: ["remote-api"], deny: ["deny-me"] },
        skills: false,
        worktrees: false,
        authMethod: "oauth-personal",
        quotaBridge: { enabled: false, port: 43210, token: legacyToken },
      },
    });

    try {
      expect(harness.storageMap.get(SETTINGS_STORAGE_KEY)).toEqual({
        tui: { quotaIndicator: false, sidebar: false, commands: false },
        gui: { quotaPill: "off", commands: false },
        updates: { autoCheck: false },
        codeMode: { enabled: false, mcpAllow: ["docs"], mcpDeny: ["blocked"] },
        skills: false,
        worktrees: false,
        quotaBridge: { enabled: false, port: 43210, token: legacyToken },
        authMethod: "oauth-personal",
        mcpForward: { enabled: false, allow: ["remote-api"], deny: ["deny-me"] },
      });
      expect(harness.storageMap.has(SETTINGS_MIGRATED_STORAGE_KEY)).toBe(true);

      const snap = await harness.callRpc("getSettings");
      expect(snap.effective).toEqual({
        tui: { quotaIndicator: false, sidebar: false, commands: false },
        gui: { quotaPill: "off", commands: false },
        updates: { autoCheck: false },
        codeMode: { enabled: false, mcpAllow: ["docs"], mcpDeny: ["blocked"] },
        skills: false,
        worktrees: false,
        quotaBridge: { enabled: false, port: 43210 },
        authMethod: "oauth-personal",
        mcpForward: { enabled: false, allow: ["remote-api"], deny: ["deny-me"] },
      });
      expect(snap.overrides).toEqual({
        tui: { quotaIndicator: false, sidebar: false, commands: false },
        gui: { quotaPill: "off", commands: false },
        updates: { autoCheck: false },
        codeMode: { enabled: false, mcpAllow: ["docs"], mcpDeny: ["blocked"] },
        skills: false,
        worktrees: false,
        quotaBridge: { enabled: false, port: 43210, hasTokenOverride: true },
        authMethod: "oauth-personal",
        mcpForward: { enabled: false, allow: ["remote-api"], deny: ["deny-me"] },
      });
      expect(snap.quotaBridgeToken).toEqual({
        configured: true,
        source: "storage",
        readOnly: false,
        masked: "••••••••4242",
      });
      expect(snap.quotaBridgePort).toEqual({ port: 43210, source: "storage", readOnly: false });
      expect(snap.legacyOptionsNotice).toContain("were imported into Antigravity Settings");
      expect(JSON.stringify(snap)).not.toContain(legacyToken);

      const status = await harness.callRpc("status");
      expect(status.summary).toContain("Warning [config]");
      expect(status.summary).toContain("were imported into Antigravity Settings");
    } finally {
      await harness.cleanup();
    }
  });

  test("existing saved overrides win over imported legacy options", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    delete process.env[QUOTA_BRIDGE_PORT_ENV];
    const storedToken = "s".repeat(32) + "1111";
    const importedToken = "i".repeat(32) + "2222";
    const harness = await setupMockPlugin({
      options: {
        tui: { commands: false },
        quotaBridge: { token: importedToken, port: 43211 },
      },
      initialStorage: {
        [SETTINGS_STORAGE_KEY]: {
          tui: { commands: true },
          quotaBridge: { token: storedToken },
        },
      },
    });

    try {
      expect(harness.storageMap.get(SETTINGS_STORAGE_KEY)).toEqual({
        tui: { commands: true },
        quotaBridge: { token: storedToken, port: 43211 },
      });
      expect(harness.storageMap.has(SETTINGS_MIGRATED_STORAGE_KEY)).toBe(true);

      const snap = await harness.callRpc("getSettings");
      expect(snap.effective.tui.commands).toBe(true);
      expect(snap.effective.quotaBridge.port).toBe(43211);
      expect(snap.overrides).toEqual({
        tui: { commands: true },
        quotaBridge: { port: 43211, hasTokenOverride: true },
      });
      expect(snap.quotaBridgeToken).toEqual({
        configured: true,
        source: "storage",
        readOnly: false,
        masked: "••••••••1111",
      });
      expect(snap.quotaBridgePort).toEqual({ port: 43211, source: "storage", readOnly: false });
      expect(JSON.stringify(snap)).not.toContain(storedToken);
      expect(JSON.stringify(snap)).not.toContain(importedToken);
    } finally {
      await harness.cleanup();
    }
  });

  test("legacy import is idempotent once the migration marker exists and keeps warning about stale options", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    delete process.env[QUOTA_BRIDGE_PORT_ENV];
    const dir = createTempWorkspace();
    const sharedStorage: Record<string, any> = {};

    const first = await setupMockPlugin({
      directory: dir,
      options: { skills: false, quotaBridge: { port: 43212 } },
      initialStorage: sharedStorage,
    });
    try {
      expect(first.storageMap.get(SETTINGS_STORAGE_KEY)).toEqual({
        skills: false,
        quotaBridge: { port: 43212 },
      });
      for (const [key, value] of first.storageMap.entries()) sharedStorage[key] = value;
    } finally {
      await first.cleanup();
    }

    const second = await setupMockPlugin({
      directory: dir,
      options: { worktrees: false, quotaBridge: { port: 43213 }, codeMode: { enabled: false } },
      initialStorage: sharedStorage,
    });
    try {
      expect(second.storageMap.get(SETTINGS_STORAGE_KEY)).toEqual({
        skills: false,
        quotaBridge: { port: 43212 },
      });
      const snap = await second.callRpc("getSettings");
      expect(snap.effective.skills).toBe(false);
      expect(snap.effective.worktrees).toBe(true);
      expect(snap.effective.codeMode.enabled).toBe(true);
      expect(snap.effective.quotaBridge.port).toBe(43212);
      expect(snap.legacyOptionsNotice).toContain("no longer read");

      const status = await second.callRpc("status");
      expect(status.summary).toContain("Warning [config]");
      expect(status.summary).toContain("no longer read");

      for (const [key, value] of second.storageMap.entries()) sharedStorage[key] = value;
    } finally {
      await second.cleanup();
    }

    const third = await setupMockPlugin({ directory: dir, options: {}, initialStorage: sharedStorage });
    try {
      const snap = await third.callRpc("getSettings");
      expect(snap.legacyOptionsNotice).toBeUndefined();
      const status = await third.callRpc("status");
      expect(status.summary).not.toContain("Warning [config]");
    } finally {
      await third.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    }

    expect(hasLegacyPluginOptions({})).toBe(false);
    expect(hasLegacyPluginOptions(undefined)).toBe(false);
    expect(hasLegacyPluginOptions({ skills: false })).toBe(true);
    expect(DEFAULT_EFFECTIVE_SETTINGS).toEqual(mergeEffectiveSettings({}));
  });

  test("gui.quotaPill validates tri-state modes and normalizes legacy booleans", () => {
    const emptyEnv = () => undefined;
    expect(DEFAULT_EFFECTIVE_SETTINGS.gui.quotaPill).toBe("auto");
    expect(applyPatchToOverrides({}, { gui: { quotaPill: "auto" } }, emptyEnv)).toEqual({ ok: true, next: { gui: { quotaPill: "auto" } } });
    expect(applyPatchToOverrides({}, { gui: { quotaPill: "always" } }, emptyEnv)).toEqual({ ok: true, next: { gui: { quotaPill: "always" } } });
    expect(applyPatchToOverrides({}, { gui: { quotaPill: "off" } }, emptyEnv)).toEqual({ ok: true, next: { gui: { quotaPill: "off" } } });
    expect(applyPatchToOverrides({}, { gui: { quotaPill: true } }, emptyEnv)).toEqual({ ok: true, next: { gui: { quotaPill: "auto" } } });
    expect(applyPatchToOverrides({}, { gui: { quotaPill: false } }, emptyEnv)).toEqual({ ok: true, next: { gui: { quotaPill: "off" } } });
    expect(applyPatchToOverrides({}, { gui: { quotaPill: "invalid" as any } }, emptyEnv)).toEqual({
      ok: false,
      code: "invalid_input",
      message: 'gui.quotaPill must be "auto", "always", or "off".',
    });

    expect(sanitizeStoredOverrides({ gui: { quotaPill: true } })).toEqual({ gui: { quotaPill: "auto" } });
    expect(sanitizeStoredOverrides({ gui: { quotaPill: false } })).toEqual({ gui: { quotaPill: "off" } });
    expect(sanitizeStoredOverrides({ gui: { quotaPill: "always" } })).toEqual({ gui: { quotaPill: "always" } });
    expect(sanitizeStoredOverrides({ gui: { quotaPill: "bogus" } })).toEqual({});

    expect(importLegacyPluginOptions({ gui: { quotaPill: false } }).imported).toEqual({ gui: { quotaPill: "off" } });
    expect(importLegacyPluginOptions({ gui: { quotaPill: "off" } }).imported).toEqual({ gui: { quotaPill: "off" } });
    expect(importLegacyPluginOptions({ gui: { quotaPill: "always" } }).imported).toEqual({ gui: { quotaPill: "always" } });
    expect(importLegacyPluginOptions({ gui: { quotaPill: true } }).imported).toEqual({});
    expect(importLegacyPluginOptions({ gui: { quotaPill: "auto" } }).imported).toEqual({});
    expect(importLegacyPluginOptions({ gui: false }).imported).toEqual({ gui: { quotaPill: "off", commands: false } });
  });

  test("UI-only updates set requiresRefresh: false and resetSettings clears keys, sections, or all overrides", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    delete process.env[QUOTA_BRIDGE_PORT_ENV];
    const harness = await setupMockPlugin({
      initialStorage: {
        [SETTINGS_STORAGE_KEY]: {
          tui: { sidebar: true },
          gui: { quotaPill: "auto" },
          quotaBridge: { enabled: false },
        },
      },
    });

    try {
      const uiUpdate = await harness.callRpc("updateSettings", {
        tui: { sidebar: false, commands: false },
        gui: { quotaPill: "off" },
        updates: { autoCheck: false },
      });
      expect(uiUpdate.requiresRefresh).toBe(false);
      expect(uiUpdate.changedKeys).toEqual(["tui.sidebar", "tui.commands", "gui.quotaPill", "updates.autoCheck"]);

      // Reset a single key
      const resetOne = await harness.callRpc("resetSettings", { keys: ["tui.sidebar"] });
      expect(resetOne.requiresRefresh).toBe(false);
      expect(resetOne.changedKeys).toEqual(["tui.sidebar"]);
      expect(resetOne.effective.tui.sidebar).toBe(true);
      expect(resetOne.effective.tui.commands).toBe(false);
      expect(resetOne.overrides.tui).toEqual({ commands: false });

      // Reset a section
      const resetSection = await harness.callRpc("resetSettings", { sections: ["gui"] });
      expect(resetSection.effective.gui.quotaPill).toBe("auto");
      expect(resetSection.overrides.gui).toBeUndefined();

      // Reset all remaining overrides
      const resetAll = await harness.callRpc("resetSettings", {});
      expect(resetAll.overrides).toEqual({});
      expect(resetAll.effective.tui.commands).toBe(true);
      expect(resetAll.effective.updates.autoCheck).toBe(true);
      expect(harness.storageMap.has("opencode-agy-client:settings:v1")).toBe(false);
    } finally {
      await harness.cleanup();
    }
  });

  test("quotaBridge.port validates, clears to Auto, env-locks, and reconciles the live bridge", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    delete process.env[QUOTA_BRIDGE_PORT_ENV];
    const portA = await getFreeLoopbackPort();
    const portB = await getFreeLoopbackPort();
    expect(portA).not.toBe(portB);
    expect(resolveQuotaBridgePortState({}, undefined)).toEqual({
      info: { port: 0, source: "default", readOnly: false },
      effectivePort: 0,
    });
    expect(resolveQuotaBridgePortState({ quotaBridge: { port: portA } }, undefined)).toEqual({
      info: { port: portA, source: "storage", readOnly: false },
      effectivePort: portA,
    });
    expect(resolveQuotaBridgePortState({}, portB)).toEqual({
      info: { port: portB, source: "env", readOnly: true },
      effectivePort: portB,
    });
    const harness = await setupMockPlugin({});

    try {
      const initial = await harness.callRpc("getSettings");
      expect(initial.effective.quotaBridge).toEqual({ enabled: true, port: 0 });
      expect(initial.quotaBridgePort).toEqual({ port: 0, source: "default", readOnly: false });

      for (const invalid of [70000, 1.5, -1, "4800"]) {
        const bad = await harness.callRpc("updateSettings", { quotaBridge: { port: invalid } });
        expect(isRpcError(bad)).toBe(true);
        if (isRpcError(bad)) expect(bad.data.code).toBe("invalid_port");
      }

      const pinned = await harness.callRpc("updateSettings", { quotaBridge: { port: portA } });
      expect(isRpcError(pinned)).toBe(false);
      expect(pinned.changedKeys).toEqual(["quotaBridge.port"]);
      expect(pinned.effective.quotaBridge).toEqual({ enabled: true, port: portA });
      expect(pinned.quotaBridgePort).toEqual({ port: portA, source: "storage", readOnly: false });
      expect(pinned.overrides.quotaBridge).toEqual({ port: portA });
      const pinnedStatus = await harness.callRpc("status", { verbose: true });
      expect(pinnedStatus.summary).toContain(`http://127.0.0.1:${portA}/quota`);

      const repinned = await harness.callRpc("updateSettings", { quotaBridge: { port: portB } });
      expect(repinned.quotaBridgePort).toEqual({ port: portB, source: "storage", readOnly: false });
      const repinnedStatus = await harness.callRpc("status", { verbose: true });
      expect(repinnedStatus.summary).toContain(`http://127.0.0.1:${portB}/quota`);
      expect(repinnedStatus.summary).not.toContain(`http://127.0.0.1:${portA}/quota`);

      const auto = await harness.callRpc("updateSettings", { quotaBridge: { port: 0 } });
      expect(auto.effective.quotaBridge.port).toBe(0);
      expect(auto.quotaBridgePort).toEqual({ port: 0, source: "default", readOnly: false });
      expect(auto.overrides.quotaBridge).toBeUndefined();

      const rePinned = await harness.callRpc("updateSettings", { quotaBridge: { port: portA } });
      expect(rePinned.effective.quotaBridge.port).toBe(portA);
      const cleared = await harness.callRpc("updateSettings", { quotaBridge: { port: null } });
      expect(cleared.effective.quotaBridge.port).toBe(0);
      expect(cleared.quotaBridgePort).toEqual({ port: 0, source: "default", readOnly: false });

      process.env[QUOTA_BRIDGE_PORT_ENV] = String(portB);
      const envSnap = await harness.callRpc("getSettings");
      expect(envSnap.effective.quotaBridge.port).toBe(portB);
      expect(envSnap.quotaBridgePort).toEqual({ port: portB, source: "env", readOnly: true });
      const locked = await harness.callRpc("updateSettings", { quotaBridge: { port: portA } });
      expect(isRpcError(locked)).toBe(true);
      if (isRpcError(locked)) expect(locked.data.code).toBe("port_env_locked");

      process.env[QUOTA_BRIDGE_PORT_ENV] = "not-a-port";
      const ignoredEnv = await harness.callRpc("getSettings");
      expect(ignoredEnv.quotaBridgePort).toEqual({ port: 0, source: "default", readOnly: false });
    } finally {
      delete process.env[QUOTA_BRIDGE_PORT_ENV];
      await harness.cleanup();
    }
  });

  test("masks quotaBridge.token with env > storage > none precedence and never leaks raw secrets", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const storageToken = "s".repeat(32) + "4321";

    const harness = await setupMockPlugin({
      initialStorage: { [SETTINGS_STORAGE_KEY]: { quotaBridge: { enabled: false } } },
    });

    try {
      const snap1 = await harness.callRpc("getSettings");
      expect(snap1.quotaBridgeToken).toEqual({
        configured: false,
        source: "none",
        readOnly: false,
      });

      const shortErr = await harness.callRpc("updateSettings", { quotaBridge: { token: "too-short" } });
      expect(isRpcError(shortErr)).toBe(true);
      if (isRpcError(shortErr)) {
        expect(shortErr.name).toBe("settings_error");
        expect(shortErr.data.code).toBe("invalid_token");
      }

      const updated = await harness.callRpc("updateSettings", { quotaBridge: { token: storageToken } });
      expect(isRpcError(updated)).toBe(false);
      expect(updated.requiresRefresh).toBe(false);
      expect(updated.changedKeys).toEqual(["quotaBridge.token"]);
      expect(updated.quotaBridgeToken).toEqual({
        configured: true,
        source: "storage",
        readOnly: false,
        masked: "••••••••4321",
      });
      expect(updated.overrides.quotaBridge?.hasTokenOverride).toBe(true);
      expect(JSON.stringify(updated)).not.toContain(storageToken);
      expect(JSON.stringify(harness.emittedEvents)).not.toContain(storageToken);

      const cleared = await harness.callRpc("updateSettings", { quotaBridge: { token: null } });
      expect(cleared.quotaBridgeToken).toEqual({
        configured: false,
        source: "none",
        readOnly: false,
      });
      expect(cleared.overrides.quotaBridge).toEqual({ enabled: false });
    } finally {
      await harness.cleanup();
    }

    // A legacy opencode.json(c) token is imported into storage; no "config" source remains.
    const legacyToken = "c".repeat(32) + "9876";
    const legacyHarness = await setupMockPlugin({
      options: { quotaBridge: { enabled: false, token: legacyToken } },
    });
    try {
      const snap = await legacyHarness.callRpc("getSettings");
      expect(snap.quotaBridgeToken).toEqual({
        configured: true,
        source: "storage",
        readOnly: false,
        masked: "••••••••9876",
      });
      expect(snap.legacyOptionsNotice).toBe("Options from opencode.json(c) were imported into Antigravity Settings. You can remove that options block.");
      expect(JSON.stringify(snap)).not.toContain(legacyToken);
    } finally {
      await legacyHarness.cleanup();
    }

    const envToken = "e".repeat(32) + "abcd";
    process.env[QUOTA_BRIDGE_TOKEN_ENV] = envToken;
    const lockedHarness = await setupMockPlugin({
      initialStorage: { [SETTINGS_STORAGE_KEY]: { quotaBridge: { enabled: false } } },
    });
    try {
      const snap = await lockedHarness.callRpc("getSettings");
      expect(snap.quotaBridgeToken).toEqual({
        configured: true,
        source: "env",
        readOnly: true,
        masked: "••••••••abcd",
      });
      expect(JSON.stringify(snap)).not.toContain(envToken);

      const err = await lockedHarness.callRpc("updateSettings", {
        quotaBridge: { token: storageToken },
      });
      expect(isRpcError(err)).toBe(true);
      if (isRpcError(err)) {
        expect(err.name).toBe("settings_error");
        expect(err.data.code).toBe("token_env_locked");
      }
    } finally {
      await lockedHarness.cleanup();
    }
  });

  test("ephemeral auto-generated quota bridge token is NOT misclassified as env-locked", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const harness = await setupMockPlugin({});
    try {
      // startAgyQuotaBridge wrote an ephemeral token to process.env, but getSettings must still show source: "none", readOnly: false
      const snap = await harness.callRpc("getSettings");
      expect(snap.quotaBridgeToken).toEqual({
        configured: false,
        source: "none",
        readOnly: false,
      });

      const customToken = "x".repeat(32) + "1234";
      const updated = await harness.callRpc("updateSettings", { quotaBridge: { token: customToken } });
      expect(isRpcError(updated)).toBe(false);
      expect(updated.quotaBridgeToken).toEqual({
        configured: true,
        source: "storage",
        readOnly: false,
        masked: "••••••••1234",
      });
    } finally {
      await harness.cleanup();
    }
  });

  test("quotaBridge.enabled toggle starts and stops the loopback HTTP server cleanly", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const token = "q".repeat(32) + "7777";
    const harness = await setupMockPlugin({
      initialStorage: {
        [SETTINGS_STORAGE_KEY]: { quotaBridge: { enabled: false, token } },
      },
    });
    try {
      const statusOff = await harness.callRpc("status", { verbose: true });
      expect(statusOff.summary).toMatch(/Quota bridge\s+disabled/);

      // Enable quota bridge via updateSettings
      const enabledRes = await harness.callRpc("updateSettings", { quotaBridge: { enabled: true } });
      expect(enabledRes.effective.quotaBridge.enabled).toBe(true);
      expect(enabledRes.requiresRefresh).toBe(false);

      const statusOn = await harness.callRpc("status", { verbose: true });
      const urlMatch = statusOn.summary.match(/http:\/\/127\.0\.0\.1:\d+\/quota/);
      expect(urlMatch).not.toBeNull();
      const url = urlMatch![0];

      // Confirm HTTP server is listening and enforces Bearer token
      const unauthRes = await fetch(url);
      expect(unauthRes.status).toBe(401);

      // Disable quota bridge again and confirm server stops cleanly
      const disabledRes = await harness.callRpc("updateSettings", { quotaBridge: { enabled: false } });
      expect(disabledRes.effective.quotaBridge.enabled).toBe(false);
      const statusOffAgain = await harness.callRpc("status", { verbose: true });
      expect(statusOffAgain.summary).toMatch(/Quota bridge\s+disabled/);
    } finally {
      await harness.cleanup();
    }
  });

  test("discovers live MCP servers and excludes internal agy-client servers", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const harness = await setupMockPlugin({
      initialStorage: { [SETTINGS_STORAGE_KEY]: { quotaBridge: { enabled: false } } },
      mcpConfigEntries: [
        ["code", { type: "local", command: ["node", "code.mjs"] }],
        ["opencode-skill", { type: "local", command: ["node", "skill.mjs"] }],
        ["opencode-worktree", { type: "local", command: ["node", "wt.mjs"] }],
        ["opencode-subagent", { type: "local", command: ["node", "sub.mjs"] }],
        ["filesystem", { type: "local", command: ["npx", "mcp-fs"] }],
        ["no-cm", { type: "local", command: ["npx", "mcp-nocm"], codemode: false }],
        ["remote-api", { type: "remote", url: "https://example.com/mcp" }],
        ["oauth-remote", { type: "remote", url: "https://oauth.example.com/mcp", oauth: true }],
        ["remote-no-cm", { type: "remote", url: "https://nocm.example.com/mcp", codemode: false }],
        ["bad-remote", { type: "remote", url: "ftp://example.com/mcp" }],
        ["disabled-srv", { type: "local", command: ["npx", "mcp-off"], disabled: true }],
      ],
      mcpLiveList: [
        { name: "code", status: { status: "connected" } },
        { name: "filesystem", status: { status: "connected" } },
        { name: "remote-api", status: { status: "failed", error: "timeout" } },
        { name: "live-only", status: { status: "pending" } },
      ],
    });

    try {
      const snap = await harness.callRpc("getSettings");
      const names = snap.availableMcpServers.map((s: any) => s.name);
      expect(names).toEqual(["bad-remote", "disabled-srv", "filesystem", "live-only", "no-cm", "oauth-remote", "remote-api", "remote-no-cm"]);

      const byName = new Map<string, any>(snap.availableMcpServers.map((s: any) => [s.name, s]));
      expect(byName.get("filesystem")).toEqual({
        name: "filesystem",
        type: "local",
        status: "connected",
        codeModeEligible: true,
        forwardEligible: true,
      });
      expect(byName.get("no-cm")).toEqual({
        name: "no-cm",
        type: "local",
        status: "unknown",
        codemode: false,
        codeModeEligible: false,
        forwardEligible: true,
      });
      expect(byName.get("remote-api")).toEqual({
        name: "remote-api",
        type: "remote",
        status: "failed",
        codeModeEligible: true,
        forwardEligible: true,
      });
      expect(byName.get("oauth-remote")).toEqual({
        name: "oauth-remote",
        type: "remote",
        status: "unknown",
        codeModeEligible: true,
        forwardEligible: false,
      });
      expect(byName.get("remote-no-cm")).toEqual({
        name: "remote-no-cm",
        type: "remote",
        status: "unknown",
        codemode: false,
        codeModeEligible: false,
        forwardEligible: true,
      });
      expect(byName.get("bad-remote")).toEqual({
        name: "bad-remote",
        type: "remote",
        status: "unknown",
        codeModeEligible: false,
        forwardEligible: false,
      });
      expect(byName.get("disabled-srv")).toEqual({
        name: "disabled-srv",
        type: "local",
        status: "disabled",
        disabled: true,
        codeModeEligible: false,
        forwardEligible: false,
      });
      expect(byName.get("live-only")).toEqual({
        name: "live-only",
        type: "unknown",
        status: "pending",
        codeModeEligible: false,
        forwardEligible: false,
      });
    } finally {
      await harness.cleanup();
    }
  });

  test("validates authMethod and resetSettings inputs with structured settings_error", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const harness = await setupMockPlugin({
      initialStorage: { [SETTINGS_STORAGE_KEY]: { quotaBridge: { enabled: false } } },
    });
    try {
      const badAuth = await harness.callRpc("updateSettings", { authMethod: "invalid-method" });
      expect(isRpcError(badAuth)).toBe(true);
      if (isRpcError(badAuth)) {
        expect(badAuth.data.code).toBe("invalid_auth_method");
      }

      const badSection = await harness.callRpc("resetSettings", { sections: ["nonexistent"] });
      expect(isRpcError(badSection)).toBe(true);
      if (isRpcError(badSection)) {
        expect(badSection.data.code).toBe("invalid_input");
      }

      const badKey = await harness.callRpc("resetSettings", { keys: ["tui.doesNotExist"] });
      expect(isRpcError(badKey)).toBe(true);
      if (isRpcError(badKey)) {
        expect(badKey.data.code).toBe("invalid_input");
      }
    } finally {
      await harness.cleanup();
    }
  });

  test("a saved authMethod override of \"\" wins over an imported legacy authMethod at startup", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const prevGeminiKey = process.env.GEMINI_API_KEY;
    const prevAcpAuth = process.env.ANTIGRAVITY_ACP_AUTH_METHOD;
    delete process.env.GEMINI_API_KEY;
    delete process.env.ANTIGRAVITY_ACP_AUTH_METHOD;
    const harness = await setupMockPlugin({
      options: { authMethod: "gemini-api-key", quotaBridge: { enabled: false } },
      initialStorage: { [SETTINGS_STORAGE_KEY]: { authMethod: "" } },
    });
    try {
      const snap = await harness.callRpc("getSettings");
      expect(snap.effective.authMethod).toBe("");
      expect(snap.overrides.authMethod).toBe("");
      expect(snap.legacyOptionsNotice).toBe("Options from opencode.json(c) were imported into Antigravity Settings. You can remove that options block.");

      const status = await harness.callRpc("status", { verbose: true });
      expect(status.summary).toContain("cached-login");
      expect(status.summary).not.toContain("gemini-api-key");
    } finally {
      await harness.cleanup();
      if (prevGeminiKey !== undefined) process.env.GEMINI_API_KEY = prevGeminiKey;
      if (prevAcpAuth !== undefined) process.env.ANTIGRAVITY_ACP_AUTH_METHOD = prevAcpAuth;
    }
  });

  test("emits settings_changed and bumps updatedAt when a patch adds an override that matches the base value", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const harness = await setupMockPlugin({
      initialStorage: { [SETTINGS_STORAGE_KEY]: { quotaBridge: { enabled: false } } },
    });
    try {
      const before = await harness.callRpc("getSettings");
      expect(before.effective.tui.sidebar).toBe(true);
      expect(before.overrides.tui).toBeUndefined();
      const emittedBefore = harness.emittedEvents.filter((event) => event.type === "settings_changed").length;

      await new Promise((resolve) => setTimeout(resolve, 5));
      const res = await harness.callRpc("updateSettings", { tui: { sidebar: true } });
      expect(res.changedKeys).toEqual([]);
      expect(res.requiresRefresh).toBe(false);
      expect(res.effective.tui.sidebar).toBe(true);
      expect(res.overrides.tui).toEqual({ sidebar: true });
      expect(res.updatedAt).toBeGreaterThan(before.updatedAt);

      const emitted = harness.emittedEvents.filter((event) => event.type === "settings_changed");
      expect(emitted.length).toBe(emittedBefore + 1);
      expect(emitted.at(-1)?.payload.overrides.tui).toEqual({ sidebar: true });

      const repeated = await harness.callRpc("updateSettings", { tui: { sidebar: true } });
      expect(repeated.updatedAt).toBe(res.updatedAt);
      expect(harness.emittedEvents.filter((event) => event.type === "settings_changed").length).toBe(emittedBefore + 1);
    } finally {
      await harness.cleanup();
    }
  });
});

describe("quotaBridge.token strict validation and env-lock alignment", () => {
  test("rejects padded, whitespace-only, and short tokens in legacy options, storage, and update patches", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const valid = "v".repeat(40);
    const padded = `  ${valid}  `;

    expect(isValidQuotaBridgeToken(valid)).toBe(true);
    expect(isValidQuotaBridgeToken("v".repeat(31))).toBe(false);
    expect(isValidQuotaBridgeToken(" ".repeat(40))).toBe(false);
    expect(isValidQuotaBridgeToken(padded)).toBe(false);
    expect(isValidQuotaBridgeToken(`${valid}  `)).toBe(false);
    expect(isValidQuotaBridgeToken(undefined)).toBe(false);

    const paddedImport = importLegacyPluginOptions({ quotaBridge: { token: padded } });
    expect(paddedImport.imported.quotaBridge).toBeUndefined();
    expect(paddedImport.warnings.some((warning) => warning.includes("quotaBridge.token"))).toBe(true);
    const validImport = importLegacyPluginOptions({ quotaBridge: { token: valid } });
    expect(validImport.imported.quotaBridge).toEqual({ token: valid });
    expect(validImport.warnings).toEqual([]);
    expect(sanitizeStoredOverrides({ quotaBridge: { token: padded } }).quotaBridge).toBeUndefined();
    expect(sanitizeStoredOverrides({ quotaBridge: { token: valid } }).quotaBridge).toEqual({ token: valid });

    const paddedPatch = applyPatchToOverrides({}, { quotaBridge: { token: padded } }, () => undefined);
    expect(paddedPatch.ok).toBe(false);
    if (!paddedPatch.ok) {
      expect(paddedPatch.code).toBe("invalid_token");
    }
    const whitespacePatch = applyPatchToOverrides({}, { quotaBridge: { token: " ".repeat(40) } }, () => undefined);
    expect(whitespacePatch.ok).toBe(false);
    if (!whitespacePatch.ok) {
      expect(whitespacePatch.code).toBe("invalid_token");
    }
    const validPatch = applyPatchToOverrides({}, { quotaBridge: { token: valid } }, () => undefined);
    expect(validPatch.ok).toBe(true);
    if (validPatch.ok) {
      expect(validPatch.next.quotaBridge).toEqual({ token: valid });
    }

    const state = resolveQuotaBridgeTokenState({ quotaBridge: { token: padded } }, undefined);
    expect(state.info).toEqual({ configured: false, source: "none", readOnly: false });
    expect(state.effectiveToken).toBeUndefined();
  });

  test("a short or padded OPENCODE_AGY_QUOTA_BRIDGE_TOKEN is ignored instead of locking quotaBridge.token", async () => {
    const storageToken = "s".repeat(40);
    for (const envValue of ["short-env-token", `${"e".repeat(40)}  `, " ".repeat(40)]) {
      process.env[QUOTA_BRIDGE_TOKEN_ENV] = envValue;
      const harness = await setupMockPlugin({
        initialStorage: { [SETTINGS_STORAGE_KEY]: { quotaBridge: { enabled: false } } },
      });
      try {
        const snap = await harness.callRpc("getSettings");
        expect(snap.quotaBridgeToken).toEqual({ configured: false, source: "none", readOnly: false });

        const updated = await harness.callRpc("updateSettings", { quotaBridge: { token: storageToken } });
        expect(isRpcError(updated)).toBe(false);
        expect(updated.quotaBridgeToken).toEqual({
          configured: true,
          source: "storage",
          readOnly: false,
          masked: "••••••••ssss",
        });
      } finally {
        await harness.cleanup();
      }
    }
  });
});

describe("live provider activation on authMethod settings changes", () => {
  const INTEGRATION_MIGRATED_KEY = "opencode-agy-client:integration-migrated:v1";

  test("updateSettings enables and updateSettings/resetSettings disables activation live", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const prevAcpAuth = process.env.ANTIGRAVITY_ACP_AUTH_METHOD;
    const prevGeminiKey = process.env.GEMINI_API_KEY;
    delete process.env.ANTIGRAVITY_ACP_AUTH_METHOD;
    delete process.env.GEMINI_API_KEY;
    const connectCalls: any[] = [];
    const harness = await setupMockPlugin({
      initialStorage: { [SETTINGS_STORAGE_KEY]: { quotaBridge: { enabled: false } } },
      connectExternal: async (input) => {
        connectCalls.push(input);
        throw new Error("connect.external must not be called");
      },
    });
    try {
      expect(harness.latestProviderEntry?.info?.activation).toBe("auto");

      let previousReloads = harness.providerReloadCount;
      const enabled = await harness.callRpc("updateSettings", { authMethod: "oauth-personal" });
      expect(isRpcError(enabled)).toBe(false);
      expect(harness.providerReloadCount).toBeGreaterThan(previousReloads);
      expect(harness.latestProviderEntry?.info?.activation).toBe("enabled");

      previousReloads = harness.providerReloadCount;
      const cleared = await harness.callRpc("updateSettings", { authMethod: "" });
      expect(isRpcError(cleared)).toBe(false);
      expect(harness.providerReloadCount).toBeGreaterThan(previousReloads);
      expect(harness.latestProviderEntry?.info?.activation).toBe("auto");

      previousReloads = harness.providerReloadCount;
      const platform = await harness.callRpc("updateSettings", { authMethod: "agent-platform" });
      expect(isRpcError(platform)).toBe(false);
      expect(harness.providerReloadCount).toBeGreaterThan(previousReloads);
      expect(harness.latestProviderEntry?.info?.activation).toBe("enabled");

      previousReloads = harness.providerReloadCount;
      const reset = await harness.callRpc("resetSettings", { keys: ["authMethod"] });
      expect(isRpcError(reset)).toBe(false);
      expect(harness.providerReloadCount).toBeGreaterThan(previousReloads);
      expect(harness.latestProviderEntry?.info?.activation).toBe("auto");
      expect(harness.connectExternalCalls).toBe(0);
      expect(connectCalls).toEqual([]);
    } finally {
      await harness.cleanup();
      if (prevAcpAuth === undefined) delete process.env.ANTIGRAVITY_ACP_AUTH_METHOD;
      else process.env.ANTIGRAVITY_ACP_AUTH_METHOD = prevAcpAuth;
      if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGeminiKey;
    }
  });

  test("preserves active /connect connection precedence over authMethod settings", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const prevAcpAuth = process.env.ANTIGRAVITY_ACP_AUTH_METHOD;
    const prevGeminiKey = process.env.GEMINI_API_KEY;
    delete process.env.ANTIGRAVITY_ACP_AUTH_METHOD;
    delete process.env.GEMINI_API_KEY;
    const connection = { id: "conn-1", type: "external", methodID: "oauth-personal", label: "Connected Antigravity" };
    const credential = { type: "external", methodID: "oauth-personal" };
    const harness = await setupMockPlugin({
      initialStorage: { [SETTINGS_STORAGE_KEY]: { quotaBridge: { enabled: false } } },
      integrationConnection: connection,
      integrationCredential: credential,
    });
    try {
      expect(harness.latestProviderEntry?.info?.activation).toBe("auto");
      const updated = await harness.callRpc("updateSettings", { authMethod: "oauth-business" });
      expect(isRpcError(updated)).toBe(false);
      expect(updated.effective.authMethod).toBe("oauth-personal");
      expect(harness.latestProviderEntry?.info?.activation).toBe("auto");

      const status = await harness.callRpc("status", { verbose: true });
      expect(status.summary).toContain("oauth-personal (connection: Connected Antigravity)");
      expect(status.summary).not.toContain("oauth-business");
    } finally {
      await harness.cleanup();
      if (prevAcpAuth === undefined) delete process.env.ANTIGRAVITY_ACP_AUTH_METHOD;
      else process.env.ANTIGRAVITY_ACP_AUTH_METHOD = prevAcpAuth;
      if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGeminiKey;
    }
  });

  test("normalizes legacy oauth-business settings and connections while removing it from auth choices", async () => {
    expect(sanitizeStoredOverrides({ authMethod: "oauth-business" })).toEqual({ authMethod: "oauth-personal" });
    expect(importLegacyPluginOptions({ authMethod: "oauth-business" }).imported).toEqual({ authMethod: "oauth-personal" });
    expect(applyPatchToOverrides({}, { authMethod: "oauth-business" }, () => undefined)).toEqual({
      ok: true,
      next: { authMethod: "oauth-personal" },
    });
    const inputAuthSchema = JSON.stringify((AgyRpc as any).methods.updateSettings.input.properties.authMethod);
    const effectiveAuthSchema = JSON.stringify((AgyRpc as any).methods.getSettings.output.properties.effective.properties.authMethod);
    expect(inputAuthSchema).toContain("oauth-business");
    expect(effectiveAuthSchema).not.toContain("oauth-business");

    const harness = await setupMockPlugin({
      initialStorage: { [SETTINGS_STORAGE_KEY]: { authMethod: "oauth-business", quotaBridge: { enabled: false } } },
    });
    try {
      expect(harness.integrationMethods.map((m: any) => m.id ?? `key:${m.label}`)).toEqual([
        "oauth-personal",
        "key:Gemini API key",
        "agent-platform",
      ]);
      const personal = harness.integrationMethods.find((m: any) => m.id === "oauth-personal");
      expect(personal.label).toContain("Work");
      expect(personal.label).toContain("Enterprise");

      const loaded = await harness.callRpc("getSettings");
      expect(loaded.effective.authMethod).toBe("oauth-personal");
      expect(loaded.overrides.authMethod).toBe("oauth-personal");

      const patched = await harness.callRpc("updateSettings", { authMethod: "oauth-business" });
      expect(isRpcError(patched)).toBe(false);
      expect(patched.effective.authMethod).toBe("oauth-personal");
      expect(patched.overrides.authMethod).toBe("oauth-personal");

      const invalid = await harness.callRpc("updateSettings", { authMethod: "oauth-business-v2" });
      expect(isRpcError(invalid)).toBe(true);
    } finally {
      await harness.cleanup();
    }
  });

  test("restores explicit activation on startup when the integration migration marker exists", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const prevAcpAuth = process.env.ANTIGRAVITY_ACP_AUTH_METHOD;
    const prevGeminiKey = process.env.GEMINI_API_KEY;
    delete process.env.ANTIGRAVITY_ACP_AUTH_METHOD;
    delete process.env.GEMINI_API_KEY;
    const explicitHarness = await setupMockPlugin({
      initialStorage: {
        [INTEGRATION_MIGRATED_KEY]: true,
        [SETTINGS_STORAGE_KEY]: { authMethod: "oauth-personal" },
      },
    });
    const emptyHarness = await setupMockPlugin({
      initialStorage: {
        [INTEGRATION_MIGRATED_KEY]: true,
        [SETTINGS_STORAGE_KEY]: {},
      },
    });
    try {
      expect(explicitHarness.latestProviderEntry?.info?.activation).toBe("enabled");
      expect(emptyHarness.latestProviderEntry?.info?.activation).toBe("auto");
    } finally {
      await explicitHarness.cleanup();
      await emptyHarness.cleanup();
      if (prevAcpAuth === undefined) delete process.env.ANTIGRAVITY_ACP_AUTH_METHOD;
      else process.env.ANTIGRAVITY_ACP_AUTH_METHOD = prevAcpAuth;
      if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGeminiKey;
    }
  });
});

describe("formatDuplicateConnectionsWarning", () => {
  test("returns undefined for empty groups or groups with fewer than 2 entries", () => {
    expect(formatDuplicateConnectionsWarning([])).toBeUndefined();
    expect(
      formatDuplicateConnectionsWarning([
        { methodID: "oauth-personal", entries: [] },
        { methodID: "agent-platform", entries: [{ label: "Work", active: true }] },
      ]),
    ).toBeUndefined();
  });

  test("formats a single duplicated method with one active and one unused account", () => {
    expect(
      formatDuplicateConnectionsWarning([
        {
          methodID: "oauth-personal",
          entries: [
            { label: "Antigravity Client (ACP)", active: true },
            { label: "Antigravity Client (ACP) 2", active: false },
          ],
        },
      ]),
    ).toBe(
      'Duplicate Google login (personal, Work, or Enterprise) accounts found ("Antigravity Client (ACP)" active, "Antigravity Client (ACP) 2" unused). Remove "Antigravity Client (ACP) 2" in Provider settings or with /connect.',
    );
  });

  test("formats a single duplicated method with one active and two unused accounts", () => {
    expect(
      formatDuplicateConnectionsWarning([
        {
          methodID: "oauth-personal",
          entries: [
            { label: "Antigravity Client (ACP)", active: true },
            { label: "Antigravity Client (ACP) 2", active: false },
            { label: "Antigravity Client (ACP) 3", active: false },
          ],
        },
      ]),
    ).toBe(
      'Duplicate Google login (personal, Work, or Enterprise) accounts found ("Antigravity Client (ACP)" active; unused: "Antigravity Client (ACP) 2", "Antigravity Client (ACP) 3"). Remove unused accounts in Provider settings or with /connect.',
    );
  });

  test("formats a single duplicated method with no active entries", () => {
    expect(
      formatDuplicateConnectionsWarning([
        {
          methodID: "oauth-personal",
          entries: [
            { label: "Antigravity Client (ACP)", active: false },
            { label: "Antigravity Client (ACP) 2", active: false },
          ],
        },
      ]),
    ).toBe(
      'Duplicate Google login (personal, Work, or Enterprise) accounts found ("Antigravity Client (ACP)", "Antigravity Client (ACP) 2"). Remove extra accounts in Provider settings or with /connect.',
    );
  });

  test("formats multiple duplicated methods into one warning", () => {
    expect(
      formatDuplicateConnectionsWarning([
        {
          methodID: "oauth-personal",
          entries: [
            { label: "Personal", active: true },
            { label: "Personal 2", active: false },
          ],
        },
        {
          methodID: "agent-platform",
          entries: [
            { label: "Vertex", active: false },
            { label: "Vertex 2", active: false },
          ],
        },
      ]),
    ).toBe(
      'Duplicate accounts found: Google login (personal, Work, or Enterprise) ("Personal" active, "Personal 2" unused); Vertex AI / Agent Platform ("Vertex", "Vertex 2"). Remove extra accounts in Provider settings or with /connect.',
    );
    expect(
      formatDuplicateConnectionsWarning([
        {
          methodID: "oauth-business",
          entries: [
            { label: "Legacy", active: true },
            { label: "Legacy 2", active: false },
          ],
        },
      ]),
    ).toBe(
      'Duplicate Google login (personal, Work, or Enterprise) accounts found ("Legacy" active, "Legacy 2" unused). Remove "Legacy 2" in Provider settings or with /connect.',
    );
  });
});

describe("AgySessionBridge.refreshDuplicateConnectionWarning and status snapshots", () => {
  const duplicateWarning =
    'Duplicate Google login (personal, Work, or Enterprise) accounts found ("Antigravity Client (ACP)" active, "Antigravity Client (ACP) 2" unused). Remove "Antigravity Client (ACP) 2" in Provider settings or with /connect.';

  function createDuplicateBridge(params: {
    readonly connections: any[];
    readonly active: () => any;
    readonly resolve: (conn: any) => any;
  }) {
    const dir = createTempWorkspace();
    const resolveCalls: string[] = [];
    const ctx: any = {
      location: { directory: dir, project: { id: "proj-dup" } },
      storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
      session: { get: async () => undefined },
      permission: { assert: async () => {} },
      provider: { reload: async () => {} },
      integration: {
        get: async () => ({ data: { connections: params.connections } }),
        connection: {
          active: async () => params.active(),
          resolve: async (conn: any) => {
            resolveCalls.push(String(conn?.id));
            return await params.resolve(conn);
          },
          status: async () => {},
        },
      },
    };
    const bridge = new AgySessionBridge(ctx, dir, {
      authMethod: "oauth-personal",
      codeMode: { enabled: false },
      skills: false,
      worktrees: false,
      disableHandover: true,
    });
    return { bridge, ctx, dir, resolveCalls };
  }

  async function withDuplicateBridge<T>(
    params: {
      readonly connections: any[];
      readonly active: () => any;
      readonly resolve: (conn: any) => any;
    },
    run: (env: ReturnType<typeof createDuplicateBridge>) => Promise<T>,
  ): Promise<T> {
    const env = createDuplicateBridge(params);
    try {
      return await run(env);
    } finally {
      await env.bridge.disposeAll({ allowHandover: false });
      fs.rmSync(env.dir, { recursive: true, force: true });
    }
  }

  test("returns undefined and skips connection.resolve when fewer than 2 external credential connections exist", async () => {
    const connections = [
      { id: "ext-1", type: "credential", method: "external", label: "Antigravity Client (ACP)" },
      { id: "key-1", type: "credential", method: "key", label: "Gemini API Key" },
      { id: "key-2", type: "credential", method: "key", label: "Gemini API Key 2" },
    ];
    await withDuplicateBridge(
      {
        connections,
        active: () => connections[0],
        resolve: () => ({ type: "external", methodID: "oauth-personal" }),
      },
      async ({ bridge, resolveCalls }) => {
        expect(await bridge.refreshDuplicateConnectionWarning()).toBeUndefined();
        expect(bridge.getDuplicateConnectionWarning()).toBeUndefined();
        expect(resolveCalls).toEqual([]);

        connections.splice(0, connections.length);
        expect(await bridge.refreshDuplicateConnectionWarning()).toBeUndefined();
        expect(resolveCalls).toEqual([]);
      },
    );
  });

  test("returns undefined when two external connections have distinct methodIDs", async () => {
    const connections = [
      { id: "personal-1", type: "credential", method: "external", label: "Personal" },
      { id: "business-1", type: "credential", method: "external", label: "Work" },
    ];
    await withDuplicateBridge(
      {
        connections,
        active: () => connections[0],
        resolve: (conn) => ({
          type: "external",
          methodID: conn.id === "personal-1" ? "oauth-personal" : "agent-platform",
        }),
      },
      async ({ bridge, resolveCalls }) => {
        expect(await bridge.refreshDuplicateConnectionWarning()).toBeUndefined();
        expect(resolveCalls).toEqual(["personal-1", "business-1"]);
        expect(bridge.getStatusSnapshot().warnings).toEqual([]);
        expect(bridge.getStatusMarkdown()).not.toContain("Duplicate Google login");
        expect(bridge.getStatusSummary()).not.toContain("Duplicate Google login");
      },
    );
  });

  test("detects duplicate external connections, prefers the live active connection, and renders the warning in status output", async () => {
    const connections = [
      { id: "conn-active", type: "credential", method: "external", label: "Antigravity Client (ACP)" },
      { id: "conn-dup", type: "credential", method: "external", label: "Antigravity Client (ACP) 2" },
    ];
    let activeConn: any = connections[1];
    await withDuplicateBridge(
      {
        connections,
        active: () => activeConn,
        resolve: () => ({ type: "external", methodID: "oauth-personal" }),
      },
      async ({ bridge }) => {
        await bridge.resolveAuth();
        activeConn = connections[0];
        expect(await bridge.refreshDuplicateConnectionWarning()).toBe(duplicateWarning);
        expect(bridge.getDuplicateConnectionWarning()).toBe(duplicateWarning);
        const snapshot = bridge.getStatusSnapshot();
        expect(snapshot.warnings).toContainEqual({ category: "auth", message: duplicateWarning });
        expect(bridge.getStatusMarkdown()).toContain(duplicateWarning);
        expect(bridge.getStatusSummary()).toContain(duplicateWarning);
      },
    );
  });

  test("falls back to activeSourceConnection when connection.active throws or returns no credential", async () => {
    const connections = [
      { id: "conn-active", type: "credential", method: "external", label: "Antigravity Client (ACP)" },
      { id: "conn-dup", type: "credential", method: "external", label: "Antigravity Client (ACP) 2" },
    ];
    let activeConn: any = connections[0];
    let throwActive = false;
    await withDuplicateBridge(
      {
        connections,
        active: () => {
          if (throwActive) throw new Error("active unavailable");
          return activeConn;
        },
        resolve: () => ({ type: "external", methodID: "oauth-personal" }),
      },
      async ({ bridge }) => {
        await bridge.resolveAuth();
        throwActive = true;
        expect(await bridge.refreshDuplicateConnectionWarning()).toBe(duplicateWarning);

        throwActive = false;
        activeConn = undefined;
        expect(await bridge.refreshDuplicateConnectionWarning()).toBe(duplicateWarning);
      },
    );
  });

  test("clears the warning once the duplicate is removed and warning refresh or handleCredentialChanged runs", async () => {
    const connections = [
      { id: "conn-active", type: "credential", method: "external", label: "Antigravity Client (ACP)" },
      { id: "conn-dup", type: "credential", method: "external", label: "Antigravity Client (ACP) 2" },
    ];
    await withMissingAgyBinary(async () => {
      await withDuplicateBridge(
        {
          connections,
          active: () => connections[0],
          resolve: () => ({ type: "external", methodID: "oauth-personal" }),
        },
        async ({ bridge }) => {
          expect(await bridge.refreshDuplicateConnectionWarning()).toBe(duplicateWarning);
          connections.splice(1, 1);
          expect(await bridge.refreshDuplicateConnectionWarning()).toBeUndefined();
          expect(bridge.getStatusSnapshot().warnings).toEqual([]);
          expect(bridge.getStatusMarkdown()).not.toContain("Duplicate Google login (personal, Work, or Enterprise)");
          expect(bridge.getStatusSummary()).not.toContain("Duplicate Google login (personal, Work, or Enterprise)");

          connections.push({
            id: "conn-dup-2",
            type: "credential",
            method: "external",
            label: "Antigravity Client (ACP) 2",
          });
          expect(await bridge.refreshDuplicateConnectionWarning()).toBe(duplicateWarning);
          connections.splice(1, 1);
          await bridge.handleCredentialChanged("agy-client");
          expect(bridge.getDuplicateConnectionWarning()).toBeUndefined();
          expect(bridge.getStatusSnapshot().warnings).toEqual([]);
        },
      );
    });
  });
});

describe("duplicate external connections plugin wiring", () => {
  const duplicateWarning =
    'Duplicate Google login (personal, Work, or Enterprise) accounts found ("Antigravity Client (ACP)" active, "Antigravity Client (ACP) 2" unused). Remove "Antigravity Client (ACP) 2" in Provider settings or with /connect.';

  test("getSettings and status surface duplicateConnectionsNotice only while duplicates exist", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    delete process.env[QUOTA_BRIDGE_PORT_ENV];
    const connections = [
      { id: "conn-active", type: "credential", method: "external", label: "Antigravity Client (ACP)" },
      { id: "conn-dup", type: "credential", method: "external", label: "Antigravity Client (ACP) 2" },
    ];
    const harness = await setupMockPlugin({
      initialStorage: { [SETTINGS_STORAGE_KEY]: { quotaBridge: { enabled: false } } },
      integrationConnection: connections[0],
      integrationCredential: { type: "external", methodID: "oauth-personal" },
      integrationGet: async () => ({ data: { connections: [...connections] } }),
    });
    try {
      const snap = await harness.callRpc("getSettings");
      expect(snap.duplicateConnectionsNotice).toBe(duplicateWarning);

      const status = await harness.callRpc("status", { verbose: true });
      expect(status.markdown).toContain(duplicateWarning);
      expect(status.summary).toContain(duplicateWarning);

      connections.splice(1, 1);
      const after = await harness.callRpc("getSettings");
      expect(after.duplicateConnectionsNotice).toBeUndefined();
      expect("duplicateConnectionsNotice" in after).toBe(false);

      const afterStatus = await harness.callRpc("status", { verbose: true });
      expect(afterStatus.markdown).not.toContain("Duplicate Google login (personal, Work, or Enterprise)");
      expect(afterStatus.summary).not.toContain("Duplicate Google login (personal, Work, or Enterprise)");
    } finally {
      await harness.cleanup();
    }
  });

  test("credential.updated clears duplicateConnectionsNotice and emits settings_changed", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    delete process.env[QUOTA_BRIDGE_PORT_ENV];
    const connections = [
      { id: "conn-active", type: "credential", method: "external", label: "Antigravity Client (ACP)" },
      { id: "conn-dup", type: "credential", method: "external", label: "Antigravity Client (ACP) 2" },
    ];
    await withMissingAgyBinary(async () => {
      const harness = await setupMockPlugin({
        initialStorage: { [SETTINGS_STORAGE_KEY]: { quotaBridge: { enabled: false } } },
        integrationConnection: connections[0],
        integrationCredential: { type: "external", methodID: "oauth-personal" },
        integrationGet: async () => ({ data: { connections: [...connections] } }),
      });
      try {
        const before = await harness.callRpc("getSettings");
        expect(before.duplicateConnectionsNotice).toBe(duplicateWarning);

        const beforeCount = harness.emittedEvents.filter((event) => event.type === "settings_changed").length;
        connections.splice(1, 1);
        harness.pushEvent({ type: "credential.updated", data: { integrationID: "agy-client" } });

        const deadline = Date.now() + 5000;
        while (harness.emittedEvents.filter((event) => event.type === "settings_changed").length === beforeCount) {
          if (Date.now() > deadline) throw new Error("Timed out waiting for settings_changed after credential.updated");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }

        const emitted = harness.emittedEvents.filter((event) => event.type === "settings_changed");
        const payload = emitted.at(-1)!.payload;
        expect(payload.requiresRefresh).toBe(false);
        expect(payload.changedKeys).toEqual([]);
        expect(payload.duplicateConnectionsNotice).toBeUndefined();

        const after = await harness.callRpc("getSettings");
        expect(after.duplicateConnectionsNotice).toBeUndefined();
        expect("duplicateConnectionsNotice" in after).toBe(false);
      } finally {
        await harness.cleanup();
      }
    });
  });

  test("getSettings runs duplicate-connection refresh concurrently with mcp.list", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    delete process.env[QUOTA_BRIDGE_PORT_ENV];
    let armed = false;
    const order: string[] = [];
    let resolveMcpStarted: () => void = () => {};
    let resolveRefreshStarted: () => void = () => {};
    const mcpStarted = new Promise<void>((resolve) => {
      resolveMcpStarted = resolve;
    });
    const refreshStarted = new Promise<void>((resolve) => {
      resolveRefreshStarted = resolve;
    });
    const harness = await setupMockPlugin({
      initialStorage: { [SETTINGS_STORAGE_KEY]: { quotaBridge: { enabled: false } } },
      mcpList: async () => {
        if (!armed) return { data: [] };
        order.push("mcp:start");
        resolveMcpStarted();
        await refreshStarted;
        order.push("mcp:after-refresh-start");
        return { data: [] };
      },
      integrationGet: async () => {
        if (!armed) return { data: { connections: [] } };
        order.push("refresh:start");
        resolveRefreshStarted();
        await mcpStarted;
        order.push("refresh:after-mcp-start");
        return { data: { connections: [] } };
      },
    });
    try {
      armed = true;
      const snapPromise = harness.callRpc("getSettings");
      const outcome = await Promise.race([
        snapPromise.then((snap) => ({ snap })),
        new Promise<{ readonly timeout: true }>((resolve) => setTimeout(() => resolve({ timeout: true }), 3_000)),
      ]);
      if ("timeout" in outcome) {
        throw new Error("getSettings deadlocked: duplicate-connection refresh and mcp.list were serialized");
      }
      expect(outcome.snap.duplicateConnectionsNotice).toBeUndefined();
      expect(order.indexOf("mcp:start")).toBeGreaterThanOrEqual(0);
      expect(order.indexOf("refresh:start")).toBeGreaterThanOrEqual(0);
      expect(order.indexOf("mcp:start")).toBeLessThan(order.indexOf("refresh:after-mcp-start"));
      expect(order.indexOf("refresh:start")).toBeLessThan(order.indexOf("mcp:after-refresh-start"));
    } finally {
      armed = false;
      resolveMcpStarted();
      resolveRefreshStarted();
      await harness.cleanup();
    }
  });
});

describe("AgySessionBridge.updateRuntimeConfig", () => {
  test("applies bridge, MCP, and authMethod updates to status and new sessions", async () => {
    const dir = createTempWorkspace();
    const mcpServers: Array<readonly [string, any]> = [
      ["alpha", { type: "local", command: ["node", "alpha.mjs"] }],
      ["beta", { type: "local", command: ["node", "beta.mjs"] }],
    ];
    const bridge = new AgySessionBridge(
      {
        location: { directory: dir, project: { id: "proj-1" } },
        storage: {
          get: async () => undefined,
          set: async () => {},
          remove: async () => {},
        },
        session: { get: async () => undefined },
        permission: { assert: async () => {} },
        provider: { reload: async () => {} },
        skill: { list: async () => [] } as any,
        worktree: { list: async () => [] },
      },
      dir,
      {
        authMethod: "oauth-personal",
        codeMode: { enabled: false },
        skills: false,
        worktrees: false,
        mcpForward: { enabled: true, allow: ["alpha"] },
        getOpenCodeMcpServers: () => mcpServers,
        disableHandover: true,
      },
    );

    try {
      const before = bridge.getStatusSnapshot();
      expect(before.bridges.codeMode.state).toBe("disabled");
      expect(before.bridges.skills.state).toBe("disabled");
      expect(before.bridges.worktrees.state).toBe("disabled");
      expect(before.bridges.forwardedMcp).toEqual(["alpha"]);
      expect(before.auth.method).toBe("oauth-personal");

      await bridge.updateRuntimeConfig({
        authMethod: "agent-platform",
        codeMode: { enabled: true, mcpAllow: ["alpha", "beta"], mcpDeny: ["beta"] },
        skills: true,
        worktrees: true,
        mcpForward: { enabled: true, allow: ["beta"] },
      });

      const after = bridge.getStatusSnapshot();
      expect(after.bridges.codeMode.state).toBe("enabled");
      if (after.bridges.codeMode.state === "enabled") {
        expect(after.bridges.codeMode.proxiedMcps).toEqual(["alpha"]);
      }
      expect(after.bridges.skills.state).toBe("enabled");
      expect(after.bridges.worktrees.state).toBe("enabled");
      expect(after.bridges.forwardedMcp).toEqual(["beta"]);
      expect(after.auth.method).toBe("agent-platform");

      // Disabling again updates status cleanly without throwing
      await bridge.updateRuntimeConfig({
        authMethod: undefined,
        codeMode: { enabled: false, mcpAllow: [], mcpDeny: [] },
        skills: false,
        worktrees: false,
        mcpForward: { enabled: false, allow: ["beta"] },
      });
      const disabledAgain = bridge.getStatusSnapshot();
      expect(disabledAgain.bridges.codeMode.state).toBe("disabled");
      expect(disabledAgain.bridges.skills.state).toBe("disabled");
      expect(disabledAgain.bridges.worktrees.state).toBe("disabled");
      expect(disabledAgain.bridges.forwardedMcp).toEqual([]);
    } finally {
      await bridge.disposeAll({ allowHandover: false });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- Slice A #4: resolveQuotaBridgeTokenState & quotaBridge.token validation/masking PBT ---

const shortTokenGen = gen
  .oneOf(gen.int({ min: 5, max: 27 }), gen.constant(27))
  .flatMap((suffixLen) =>
    gen.string({ charset: "alphanumeric", minLength: suffixLen, maxLength: suffixLen }).map((s) => `tok_${s}`),
  );

const validTokenGen = gen
  .oneOf(gen.int({ min: 28, max: 40 }), gen.constant(28))
  .flatMap((suffixLen) =>
    gen.string({ charset: "alphanumeric", minLength: suffixLen, maxLength: suffixLen }).map((s) => `tok_${s}`),
  );

propTest(
  "legacy option import and token validation reject tokens shorter than 32 chars without leaking raw text",
  property(shortTokenGen, (shortToken) => {
    expect(shortToken.trim().length).toBeLessThan(32);

    const legacy = importLegacyPluginOptions({ quotaBridge: { token: shortToken } });
    expect(legacy.imported.quotaBridge).toBeUndefined();
    expect(legacy.warnings.some((warning) => warning.includes("quotaBridge.token"))).toBe(true);
    expect(JSON.stringify(legacy.warnings)).not.toContain(shortToken);

    const sanitized = sanitizeStoredOverrides({ quotaBridge: { token: shortToken } });
    expect(sanitized.quotaBridge?.token).toBeUndefined();

    const patchRes = applyPatchToOverrides({}, { quotaBridge: { token: shortToken } }, () => undefined);
    expect(patchRes.ok).toBe(false);
    if (!patchRes.ok) {
      expect(patchRes.code).toBe("invalid_token");
      expect(patchRes.message).not.toContain(shortToken);
    }

    const resolved = resolveQuotaBridgeTokenState({ quotaBridge: { token: shortToken } }, undefined);
    expect(resolved).toEqual({
      info: {
        configured: false,
        source: "none",
        readOnly: false,
      },
      effectiveToken: undefined,
    });
    expect(JSON.stringify(resolved.info)).not.toContain(shortToken);
  })
    .example(["tok_" + "a".repeat(27)])
    .example(["short-token-1234"]),
);

const optionalValidTokenGen = gen.oneOf(gen.constant<string | undefined>(undefined), validTokenGen);

propTest(
  "legacy option import plus resolveQuotaBridgeTokenState enforces env > storage > none precedence for >=32-char tokens",
  property(
    optionalValidTokenGen,
    optionalValidTokenGen,
    optionalValidTokenGen,
    (envToken, storageToken, legacyToken) => {
      const { imported, warnings } = importLegacyPluginOptions(
        legacyToken ? { quotaBridge: { token: legacyToken } } : {},
      );
      expect(imported.quotaBridge?.token).toBe(legacyToken);
      if (!legacyToken) expect(warnings).toEqual([]);

      const storedOverrides = mergeImportedOverrides(
        storageToken ? { quotaBridge: { token: storageToken } } : {},
        imported,
      );
      const effectiveToken = envToken ?? storageToken ?? legacyToken;
      const publicOverrides = toPublicOverrides(storedOverrides);
      if (effectiveToken && !envToken) {
        expect(publicOverrides.quotaBridge?.hasTokenOverride).toBe(true);
        expect(JSON.stringify(publicOverrides)).not.toContain(effectiveToken);
      }

      const resolved = resolveQuotaBridgeTokenState(storedOverrides, envToken);
      const serializedInfo = JSON.stringify(resolved.info);

      if (envToken) {
        expect(resolved.effectiveToken).toBe(envToken);
        expect(resolved.info).toEqual({
          configured: true,
          source: "env",
          readOnly: true,
          masked: `••••••••${envToken.slice(-4)}`,
        });
        expect(serializedInfo).not.toContain(envToken);
        const lockedPatch = applyPatchToOverrides({}, { quotaBridge: { token: envToken } }, () => envToken);
        expect(lockedPatch.ok).toBe(false);
        if (!lockedPatch.ok) expect(lockedPatch.code).toBe("token_env_locked");
      } else if (effectiveToken) {
        expect(resolved.effectiveToken).toBe(effectiveToken);
        expect(resolved.info).toEqual({
          configured: true,
          source: "storage",
          readOnly: false,
          masked: `••••••••${effectiveToken.slice(-4)}`,
        });
        expect(serializedInfo).not.toContain(effectiveToken);
        const okPatch = applyPatchToOverrides({}, { quotaBridge: { token: effectiveToken } }, () => undefined);
        expect(okPatch.ok).toBe(true);
      } else {
        expect(resolved).toEqual({
          info: {
            configured: false,
            source: "none",
            readOnly: false,
          },
          effectiveToken: undefined,
        });
      }
    },
  )
    .example([undefined, "s".repeat(28) + "1234", "c".repeat(28) + "9876"])
    .example(["e".repeat(28) + "abcd", "s".repeat(28) + "1234", "c".repeat(28) + "9876"])
    .example([undefined, undefined, "c".repeat(28) + "9876"])
    .example([undefined, undefined, undefined]),
);

function quotaErrorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

describe("AgyQuotaBridge pause gate, error callback, and closed suppression", () => {
  const BRIDGE_TEST_TOKEN = "t".repeat(40);
  const MISSING_BINARY_SENTINEL = ["__nonexistent", "binary", "for", "quota-bridge", "test__"].join("_");

  async function withMissingBinary<T>(run: () => Promise<T>): Promise<T> {
    const previous = process.env.AGY_BIN;
    process.env.AGY_BIN = MISSING_BINARY_SENTINEL;
    try {
      return await run();
    } finally {
      if (previous === undefined) {
        delete process.env.AGY_BIN;
      } else {
        process.env.AGY_BIN = previous;
      }
    }
  }

  function authorize(): { readonly headers: Record<string, string> } {
    return { headers: { Authorization: `Bearer ${BRIDGE_TEST_TOKEN}` } };
  }

  test("fails closed with an HTTP 503 pause when getQuotaPauseReason throws synchronously", async () => {
    let versionCalls = 0;
    const handle = await startAgyQuotaBridge({
      getAgyVersion: () => {
        versionCalls += 1;
        return "1.6.0";
      },
      getQuotaPauseReason: () => {
        throw new Error("pause state unavailable");
      },
      token: BRIDGE_TEST_TOKEN,
      port: 0,
      timeoutMs: 200,
      cacheTtlMs: 0,
    });
    try {
      const res = await fetch(handle.url, authorize());
      const body = (await res.json()) as { error?: string };
      expect(res.status).toBe(503);
      expect(body.error).toContain("paused");
      expect(versionCalls).toBe(0);
    } finally {
      await handle.close();
    }
  });

  test("fails closed with an HTTP 503 pause when getQuotaPauseReason rejects asynchronously", async () => {
    let versionCalls = 0;
    const handle = await startAgyQuotaBridge({
      getAgyVersion: () => {
        versionCalls += 1;
        return "1.6.0";
      },
      getQuotaPauseReason: async () => {
        throw new Error("pause state unavailable");
      },
      token: BRIDGE_TEST_TOKEN,
      port: 0,
      timeoutMs: 200,
      cacheTtlMs: 0,
    });
    try {
      const res = await fetch(handle.url, authorize());
      expect(res.status).toBe(503);
      expect(versionCalls).toBe(0);
    } finally {
      await handle.close();
    }
  });

  test("reports quota fetch failures through onQuotaError and survives a throwing callback", async () => {
    const errors: unknown[] = [];
    const handle = await startAgyQuotaBridge({
      getAgyVersion: () => undefined,
      getQuotaPauseReason: () => undefined,
      onQuotaError: (err) => {
        errors.push(err);
      },
      token: BRIDGE_TEST_TOKEN,
      port: 0,
      timeoutMs: 200,
      cacheTtlMs: 0,
    });
    try {
      await withMissingBinary(async () => {
        const res = await fetch(handle.url, authorize());
        expect(res.status).toBe(502);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(errors.length).toBe(1);
        expect(quotaErrorText(errors[0]).length).toBeGreaterThan(0);
      });
    } finally {
      await handle.close();
    }

    const throwingHandle = await startAgyQuotaBridge({
      getAgyVersion: () => undefined,
      getQuotaPauseReason: () => undefined,
      onQuotaError: () => {
        throw new Error("callback exploded");
      },
      token: BRIDGE_TEST_TOKEN,
      port: 0,
      timeoutMs: 200,
      cacheTtlMs: 0,
    });
    try {
      await withMissingBinary(async () => {
        const res = await fetch(throwingHandle.url, authorize());
        expect(res.status).toBe(502);
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    } finally {
      await throwingHandle.close();
    }
  });

  test("re-reads the live authMethod getter on every quota request", async () => {
    const getterCalls: Array<string | undefined> = [];
    let currentMethod: string | undefined = "oauth-personal";
    const handle = await startAgyQuotaBridge({
      getAgyVersion: () => undefined,
      authMethod: "oauth-personal",
      getAuthMethod: () => {
        getterCalls.push(currentMethod);
        return currentMethod;
      },
      getQuotaPauseReason: () => undefined,
      token: BRIDGE_TEST_TOKEN,
      port: 0,
      timeoutMs: 200,
      cacheTtlMs: 0,
    });
    try {
      await withMissingBinary(async () => {
        const first = await fetch(handle.url, authorize());
        expect(first.status).toBe(502);
        currentMethod = "gemini-api-key";
        const second = await fetch(handle.url, authorize());
        expect(second.status).toBe(502);
        expect(getterCalls).toEqual(["oauth-personal", "gemini-api-key"]);
      });
    } finally {
      await handle.close();
    }
  });

  test("suppresses onQuotaError once the bridge is closed", async () => {
    const errors: unknown[] = [];
    let pauseCalls = 0;
    let releasePause: () => void = () => {};
    const pauseGate = new Promise<void>((resolve) => {
      releasePause = resolve;
    });
    const handle = await startAgyQuotaBridge({
      getAgyVersion: () => undefined,
      getQuotaPauseReason: async () => {
        pauseCalls += 1;
        await pauseGate;
        return undefined;
      },
      onQuotaError: (err) => {
        errors.push(err);
      },
      token: BRIDGE_TEST_TOKEN,
      port: 0,
      timeoutMs: 200,
      cacheTtlMs: 0,
    });
    await withMissingBinary(async () => {
      const pending = fetch(handle.url, authorize()).catch(() => undefined);
      for (let i = 0; i < 200 && pauseCalls === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(pauseCalls).toBe(1);
      await handle.close();
      releasePause();
      await pending;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(errors).toEqual([]);
    });
  });
});

describe("startAgyQuotaBridge dedupe", () => {
  const TOKEN = "d".repeat(40);

  test("fires onQuotaFetched once for cached snapshot hits and again for a fresh snapshot", async () => {
    const tempDir = createTempWorkspace();
    const usageScript = [
      'const payload = JSON.stringify({ command: { data: { groups: [{ name: "Gemini", buckets: [{ name: "5 Hour Remaining", remaining_fraction: 0.75, reset_time: "2026-12-12T05:00:00Z" }] }] } } });',
      "process.stdout.write(payload);",
    ].join("\n");
    fs.writeFileSync(path.join(tempDir, "usage"), usageScript, "utf8");
    const previousAgyBin = process.env.AGY_BIN;
    let fetched = 0;
    let handle: Awaited<ReturnType<typeof startAgyQuotaBridge>> | undefined;
    const waitForFetched = async (expected: number) => {
      for (let i = 0; i < 200 && fetched < expected; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    try {
      clearAgyQuotaCache();
      process.env.AGY_BIN = process.execPath;
      handle = await startAgyQuotaBridge({
        getAgyVersion: () => "1.6.0",
        getAuthMethod: () => "gemini-api-key",
        getQuotaPauseReason: () => undefined,
        onQuotaFetched: () => {
          fetched += 1;
        },
        cwd: tempDir,
        token: TOKEN,
        port: 0,
        timeoutMs: 1500,
        cacheTtlMs: 60_000,
      });
      const authorize = { headers: { Authorization: `Bearer ${TOKEN}` } };

      const first = await fetch(handle.url, authorize);
      const firstBody = (await first.json()) as { version?: string; entries?: unknown[] };
      expect(first.status).toBe(200);
      expect(firstBody.version).toBe("quota-v1");
      expect(firstBody.entries).toHaveLength(1);
      await waitForFetched(1);
      expect(fetched).toBe(1);

      const second = await fetch(handle.url, authorize);
      const secondBody = (await second.json()) as { version?: string; entries?: unknown[] };
      expect(second.status).toBe(200);
      expect(secondBody.version).toBe("quota-v1");
      expect(secondBody.entries).toHaveLength(1);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(fetched).toBe(1);

      clearAgyQuotaCache();
      const third = await fetch(handle.url, authorize);
      expect(third.status).toBe(200);
      await waitForFetched(2);
      expect(fetched).toBe(2);
    } finally {
      if (handle) await handle.close().catch(() => {});
      clearAgyQuotaCache();
      if (previousAgyBin === undefined) {
        delete process.env.AGY_BIN;
      } else {
        process.env.AGY_BIN = previousAgyBin;
      }
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("TOS-5: agy usage failures trip the server breaker", () => {
  const QUOTA_429_FAILURE = "RESOURCE_EXHAUSTED (code 429) Individual quota reached";
  const TOS_403_FAILURE = "PERMISSION_DENIED (code 403): account disabled in this account for violation of Terms of Service";

  async function withFakeAgyBinary<T>(run: () => Promise<T>): Promise<T> {
    const previous = process.env.AGY_BIN;
    process.env.AGY_BIN = process.execPath;
    try {
      return await run();
    } finally {
      if (previous === undefined) {
        delete process.env.AGY_BIN;
      } else {
        process.env.AGY_BIN = previous;
      }
    }
  }

  // Seeds the real `agy usage` failure cache through the documented usage-runner seam, so the
  // plugin's unmodified quota fetch path throws this message without spawning a process.
  async function primeAgyUsageFailure(message: string): Promise<void> {
    clearAgyQuotaCache();
    await fetchAgyQuotaStructured({
      cacheTtlMs: 0,
      failureCacheTtlMs: 60_000,
      usageRunner: async () => {
        throw new Error(message);
      },
    }).catch(() => {});
  }

  test("an agy usage 429 failure through rpc.quota trips the breaker and returns the cooldown block", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const harness = await setupMockPlugin({
      initialStorage: { [SETTINGS_STORAGE_KEY]: { quotaBridge: { enabled: false } } },
    });
    try {
      await withFakeAgyBinary(async () => {
        await primeAgyUsageFailure(QUOTA_429_FAILURE);
        const res = await harness.callRpc("quota");
        expect(isRpcError(res)).toBe(true);
        if (!isRpcError(res)) return;
        expect(res.name).toBe("quota_failed");
        expect(res.message).toContain("RESOURCE_EXHAUSTED");
        expect(res.data.kind).toBe("cooldown");
        expect(typeof res.data.untilMs).toBe("number");
        expect(res.data.untilMs).toBeGreaterThan(Date.now());

        const status = await harness.callRpc("status", { verbose: true });
        expect(status.block.kind).toBe("cooldown");
      });
    } finally {
      await harness.cleanup();
      clearAgyQuotaCache();
    }
  });

  test("an agy usage 403 ToS-disabled failure through rpc.quota returns the tos_disabled block", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const harness = await setupMockPlugin({
      initialStorage: { [SETTINGS_STORAGE_KEY]: { quotaBridge: { enabled: false } } },
    });
    try {
      await withFakeAgyBinary(async () => {
        await primeAgyUsageFailure(TOS_403_FAILURE);
        const res = await harness.callRpc("quota");
        expect(isRpcError(res)).toBe(true);
        if (!isRpcError(res)) return;
        expect(res.name).toBe("quota_failed");
        expect(res.message).toContain("Terms of Service");
        expect(res.data.kind).toBe("tos_disabled");
        expect(res.data.untilMs).toBeUndefined();
      });
    } finally {
      await harness.cleanup();
      clearAgyQuotaCache();
    }
  });

  test("a quota-bridge 429 failure trips the breaker through onQuotaError", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const token = "z".repeat(32) + "5150";
    const harness = await setupMockPlugin({
      initialStorage: { [SETTINGS_STORAGE_KEY]: { quotaBridge: { enabled: true, token } } },
    });
    try {
      await withFakeAgyBinary(async () => {
        await primeAgyUsageFailure(QUOTA_429_FAILURE);
        const status = await harness.callRpc("status", { verbose: true });
        const url = status.summary.match(/http:\/\/127\.0\.0\.1:\d+\/quota/)?.[0];
        expect(typeof url).toBe("string");
        if (!url) return;

        const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
        expect(res.status).toBe(502);
        await new Promise((resolve) => setTimeout(resolve, 50));

        const quota = await harness.callRpc("quota");
        expect(isRpcError(quota)).toBe(true);
        if (!isRpcError(quota)) return;
        expect(quota.data.kind).toBe("cooldown");
        expect(quota.message).toContain("cooldown is active");
      });
    } finally {
      await harness.cleanup();
      clearAgyQuotaCache();
    }
  });
});
// --- Track A pure settings-store and RPC contract PBT coverage ---

const TRACK_A_SECTIONS = ["tui", "gui", "updates", "codeMode", "skills", "worktrees", "quotaBridge", "authMethod", "mcpForward"] as const;
const TRACK_A_SETTING_KEYS = [
  "tui.quotaIndicator", "tui.sidebar", "tui.commands", "gui.quotaPill", "gui.commands", "updates.autoCheck",
  "codeMode.enabled", "codeMode.mcpAllow", "codeMode.mcpDeny", "skills", "worktrees",
  "quotaBridge.enabled", "quotaBridge.port", "authMethod", "mcpForward.enabled", "mcpForward.allow", "mcpForward.deny",
] as const;
const TRACK_A_REFRESH_KEYS = [
  "codeMode.enabled", "codeMode.mcpAllow", "codeMode.mcpDeny", "skills", "worktrees", "authMethod",
  "mcpForward.enabled", "mcpForward.allow", "mcpForward.deny",
] as const;
const TRACK_A_KEY_PATHS: Record<string, readonly string[]> = {
  "tui.quotaIndicator": ["tui", "quotaIndicator"], "tui.sidebar": ["tui", "sidebar"], "tui.commands": ["tui", "commands"],
  "gui.quotaPill": ["gui", "quotaPill"], "gui.commands": ["gui", "commands"], "updates.autoCheck": ["updates", "autoCheck"],
  "codeMode.enabled": ["codeMode", "enabled"], "codeMode.mcpAllow": ["codeMode", "mcpAllow"], "codeMode.mcpDeny": ["codeMode", "mcpDeny"],
  skills: ["skills"], worktrees: ["worktrees"], "quotaBridge.enabled": ["quotaBridge", "enabled"],
  "quotaBridge.port": ["quotaBridge", "port"], authMethod: ["authMethod"],
  "mcpForward.enabled": ["mcpForward", "enabled"], "mcpForward.allow": ["mcpForward", "allow"], "mcpForward.deny": ["mcpForward", "deny"],
};
const TRACK_A_SECTION_FIELDS: Record<string, readonly string[]> = {
  tui: ["quotaIndicator", "sidebar", "commands"], gui: ["quotaPill", "commands"], updates: ["autoCheck"],
  codeMode: ["enabled", "mcpAllow", "mcpDeny"], quotaBridge: ["enabled", "port", "token"],
  mcpForward: ["enabled", "allow", "deny"],
};
const TRACK_A_INTERNAL_MCP_SERVERS = ["code", "opencode", "opencode-code-mode", "opencode-skill", "opencode-subagent", "opencode-delegate", "opencode-worktree"];
const TRACK_A_RPC_SECTIONS: readonly string[] = (AgyRpc as any).methods.resetSettings.input.properties.sections.items.enum;

const trackAReadPath = (value: any, key: string): unknown =>
  TRACK_A_KEY_PATHS[key].reduce((current, part) => (current === null || current === undefined ? undefined : current[part]), value);

const trackAOpt = <T>(g: Gen<T>): Gen<T | undefined> => gen.option(g, { nil: undefined });
const trackAConst = <T>(value: T): Gen<unknown> => gen.constant<unknown>(value);

const trackAWord = gen.string({ charset: "alphanumeric", minLength: 1, maxLength: 6 });
const trackAListGen = gen.array(
  gen.oneOf(trackAWord, trackAWord.map((s) => " " + s + " "), trackAWord.map((s) => " " + s), gen.constant("   ")),
  { maxLength: 3 },
);
const trackAValidOverridesGen = gen
  .record({
    tui: trackAOpt(gen.record({ quotaIndicator: trackAOpt(gen.oneOf(gen.constant("auto" as const), gen.bool())), sidebar: trackAOpt(gen.bool()), commands: trackAOpt(gen.bool()) })),
    gui: trackAOpt(gen.record({ quotaPill: trackAOpt(gen.oneOf(gen.constant("auto" as const), gen.constant("always" as const), gen.constant("off" as const), gen.bool())), commands: trackAOpt(gen.bool()) })),
    updates: trackAOpt(gen.record({ autoCheck: trackAOpt(gen.bool()) })),
    codeMode: trackAOpt(gen.record({ enabled: trackAOpt(gen.bool()), mcpAllow: trackAOpt(trackAListGen), mcpDeny: trackAOpt(trackAListGen) })),
    skills: trackAOpt(gen.bool()), worktrees: trackAOpt(gen.bool()),
    quotaBridge: trackAOpt(gen.record({
      enabled: trackAOpt(gen.bool()), port: trackAOpt(gen.oneOf(gen.int({ min: 1, max: 65535 }), gen.constant(0), gen.constant(65536))), token: trackAOpt(validTokenGen),
    })),
    authMethod: trackAOpt(gen.oneOf(gen.constant(""), gen.constant("oauth-personal"), gen.constant("oauth-business"), gen.constant("gemini-api-key"), gen.constant("agent-platform"))),
    mcpForward: trackAOpt(gen.record({ enabled: trackAOpt(gen.bool()), allow: trackAOpt(trackAListGen), deny: trackAOpt(trackAListGen) })),
  })
  .map((raw) => sanitizeStoredOverrides(raw));

const trackAArbitraryJsonGen: Gen<unknown> = gen.recursive(
  gen.oneOf(gen.constant(undefined), gen.constant(null), gen.bool(), gen.int({ min: -1000, max: 70000 }), gen.string({ charset: "alphanumeric", minLength: 0, maxLength: 10 })),
  (self) => gen.oneOf(gen.array(self, { maxLength: 3 }), gen.record({ quotaBridge: self, tui: self, codeMode: self, skills: self, mcpForward: self }), gen.record({ a: self, b: self })),
);

const trackADirtyRpcListGen = gen.oneOf(
  trackAConst(undefined),
  gen.array(gen.oneOf(gen.string({ charset: "alphanumeric", minLength: 0, maxLength: 8 }), gen.int({ min: 0, max: 5 })), { maxLength: 4 }),
  trackAConst("not-an-array"), trackAConst(null),
);
const trackADirtyPortGen = gen.oneOf(
  trackAConst(0), gen.int({ min: 1, max: 65535 }), gen.int({ min: 65536, max: 99999 }), gen.int({ min: -5, max: -1 }),
  trackAConst(1.5), trackAConst("4800"), trackAConst(null),
);
const trackADirtyTokenGen = gen.oneOf(
  trackAConst(undefined), validTokenGen, gen.string({ charset: "alphanumeric", minLength: 1, maxLength: 31 }),
  validTokenGen.map((token) => "  " + token + "  "), trackAConst(12345),
);
const trackADirtyOverridesGen = gen.record({
  tui: gen.oneOf(trackAConst(undefined), trackAConst(null), trackAConst("bad-section"), trackAConst([]), gen.record({
    quotaIndicator: gen.oneOf(trackAConst("auto"), gen.bool(), trackAConst("bogus"), trackAConst(2), trackAConst(null)),
    sidebar: gen.oneOf(gen.bool(), trackAConst("yes"), trackAConst(1), trackAConst(null)),
    commands: gen.oneOf(gen.bool(), trackAConst("no"), trackAConst(0)),
    extraField: gen.constant("drop-me"),
  })),
  gui: gen.oneOf(trackAConst(undefined), trackAConst(null), trackAConst([]), gen.record({
    quotaPill: gen.oneOf(gen.bool(), trackAConst("auto"), trackAConst("always"), trackAConst("off"), trackAConst("true"), trackAConst(0)),
    commands: gen.oneOf(gen.bool(), trackAConst(null)),
    extraField: gen.constant("drop-me"),
  })),
  updates: gen.oneOf(trackAConst(undefined), gen.record({ autoCheck: gen.oneOf(gen.bool(), trackAConst("false"), trackAConst(1)), extraField: gen.constant("drop-me") })),
  codeMode: gen.oneOf(trackAConst(undefined), trackAConst("bad"), gen.record({
    enabled: gen.oneOf(gen.bool(), trackAConst("yes"), trackAConst(0)),
    mcpAllow: trackADirtyRpcListGen, mcpDeny: trackADirtyRpcListGen, extraField: gen.constant(true),
  })),
  skills: gen.oneOf(gen.bool(), trackAConst("false"), trackAConst(0), trackAConst(null)),
  worktrees: gen.oneOf(gen.bool(), trackAConst("true"), trackAConst(1)),
  quotaBridge: gen.oneOf(trackAConst(undefined), trackAConst(null), trackAConst([]), gen.record({
    enabled: gen.oneOf(gen.bool(), trackAConst("false"), trackAConst(0)),
    port: trackADirtyPortGen, token: trackADirtyTokenGen, extraField: gen.constant(true),
  })),
  authMethod: gen.oneOf(
    trackAConst(""), trackAConst("oauth-personal"), trackAConst("oauth-business"), trackAConst("gemini-api-key"),
    trackAConst("agent-platform"), trackAConst(" oauth-personal "), trackAConst("invalid"), trackAConst(7), trackAConst(null),
  ),
  mcpForward: gen.oneOf(trackAConst(undefined), gen.record({
    enabled: gen.oneOf(gen.bool(), trackAConst("no")), allow: trackADirtyRpcListGen, deny: trackADirtyRpcListGen, extraField: gen.constant(true),
  })),
  unknownSection: gen.constant({ enabled: false }),
});

propTest(
  "sanitizeStoredOverrides and pruneEmptyOverrides produce canonical, idempotent overrides for arbitrary inputs",
  property(trackADirtyOverridesGen, trackAArbitraryJsonGen, (dirty, arbitrary) => {
    for (const raw of [dirty, arbitrary]) {
      const sanitized = sanitizeStoredOverrides(raw);
      expect(sanitizeStoredOverrides(sanitized)).toEqual(sanitized);
      expect(pruneEmptyOverrides(sanitized)).toEqual(sanitized);
      expect(areStoredOverridesEqual(sanitized, sanitized)).toBe(true);
      expect(Object.keys(sanitized).every((key) => (TRACK_A_SECTIONS as readonly string[]).includes(key))).toBe(true);
      for (const [section, value] of Object.entries(sanitized)) {
        if (!value || typeof value !== "object" || Array.isArray(value)) continue;
        expect(Object.keys(value).length).toBeGreaterThan(0);
        expect(Object.keys(value).every((field) => TRACK_A_SECTION_FIELDS[section].includes(field))).toBe(true);
      }
      if (sanitized.quotaBridge?.token !== undefined) expect(isValidQuotaBridgeToken(sanitized.quotaBridge.token)).toBe(true);
      if (sanitized.quotaBridge?.port !== undefined) {
        expect(Number.isInteger(sanitized.quotaBridge.port) && sanitized.quotaBridge.port >= 1 && sanitized.quotaBridge.port <= 65535).toBe(true);
      }
      const padded: any = { ...structuredClone(sanitized), unknownSection: { enabled: false }, gui: { ...(sanitized.gui ?? {}), ignoredField: "drop" } };
      if (!Object.hasOwn(sanitized, "tui")) padded.tui = {};
      const pruned = pruneEmptyOverrides(padded);
      expect(pruned).toEqual(sanitized);
      expect(pruneEmptyOverrides(pruned)).toEqual(pruned);
      expect(areStoredOverridesEqual(sanitized, padded)).toBe(true);
      expect(areStoredOverridesEqual(padded, sanitized)).toBe(true);
      if (typeof raw === "object" && raw !== null && !Array.isArray(raw) && (raw as Record<string, unknown>).authMethod === "oauth-business") {
        expect(sanitized.authMethod).toBe("oauth-personal");
      }
    }
  }),
);

const trackAEnvPortGen = trackAOpt(gen.int({ min: 1, max: 65535 }));
const trackATokenOptGen = trackAOpt(validTokenGen);
const trackAEffectiveGen = gen
  .tuple(trackAValidOverridesGen, trackAEnvPortGen)
  .map(([overrides, envPort]) => mergeEffectiveSettings(overrides, envPort));

propTest(
  "mergeEffectiveSettings and resolveQuotaBridgePortState preserve precedence, isolate arrays, and re-merge idempotently",
  property(trackAValidOverridesGen, trackAEnvPortGen, (overrides, envPort) => {
    const effective = mergeEffectiveSettings(overrides, envPort);
    const portState = resolveQuotaBridgePortState(overrides, envPort);
    expect(effective.quotaBridge.port).toBe(portState.effectivePort);
    expect(portState.info).toEqual(
      envPort !== undefined
        ? { port: envPort, source: "env", readOnly: true }
        : overrides.quotaBridge?.port !== undefined && overrides.quotaBridge.port >= 1
          ? { port: overrides.quotaBridge.port, source: "storage", readOnly: false }
          : { port: 0, source: "default", readOnly: false },
    );
    expect(mergeEffectiveSettings(overrides, envPort)).toEqual(effective);
    expect(mergeEffectiveSettings(effective as any, envPort)).toEqual(effective);
    expect(mergeEffectiveSettings(pruneEmptyOverrides(overrides), envPort)).toEqual(effective);
    expect(effective.codeMode.mcpAllow).not.toBe(overrides.codeMode?.mcpAllow);
    expect(effective.codeMode.mcpDeny).not.toBe(overrides.codeMode?.mcpDeny);
    expect(effective.mcpForward.allow).not.toBe(overrides.mcpForward?.allow);
    expect(effective.mcpForward.deny).not.toBe(overrides.mcpForward?.deny);
    const mutated = mergeEffectiveSettings(overrides, envPort);
    mutated.codeMode.mcpAllow.push("__mutated__");
    mutated.mcpForward.deny.push("__mutated__");
    if (overrides.codeMode?.mcpAllow) expect(overrides.codeMode.mcpAllow).not.toContain("__mutated__");
    if (overrides.mcpForward?.deny) expect(overrides.mcpForward.deny).not.toContain("__mutated__");
    expect(mergeEffectiveSettings(overrides, envPort)).toEqual(effective);
    const firstEmpty = mergeEffectiveSettings({}, envPort);
    const secondEmpty = mergeEffectiveSettings({}, envPort);
    firstEmpty.codeMode.mcpAllow.push("__mutated__");
    expect(secondEmpty.codeMode.mcpAllow).toEqual([]);
    expect(DEFAULT_EFFECTIVE_SETTINGS.codeMode.mcpAllow).toEqual([]);
  }),
);

propTest(
  "diffEffectiveSettings is symmetric, ordered by SETTING_FIELDS, and reports quotaBridge.token once",
  property(trackAEffectiveGen, trackAEffectiveGen, trackATokenOptGen, trackATokenOptGen, (prev, next, prevToken, nextToken) => {
    const forward = diffEffectiveSettings(prev, next, prevToken, nextToken);
    const backward = diffEffectiveSettings(next, prev, nextToken, prevToken);
    const expected: string[] = [];
    for (const key of TRACK_A_SETTING_KEYS) {
      if (JSON.stringify(trackAReadPath(prev, key)) !== JSON.stringify(trackAReadPath(next, key))) expected.push(key);
      if (key === "quotaBridge.enabled" && prevToken !== nextToken) expected.push("quotaBridge.token");
    }
    expect(forward).toEqual(expected);
    expect(backward).toEqual(expected);
    expect(forward.filter((key) => key === "quotaBridge.token").length).toBe(prevToken !== nextToken ? 1 : 0);
    expect(new Set(forward).size).toBe(forward.length);
    expect(forward.every((key) => key === "quotaBridge.token" || (TRACK_A_SETTING_KEYS as readonly string[]).includes(key))).toBe(true);
    expect(REFRESH_REQUIRED_SETTING_KEYS.has("quotaBridge.token")).toBe(false);
    expect([...REFRESH_REQUIRED_SETTING_KEYS].sort()).toEqual([...TRACK_A_REFRESH_KEYS].sort());
    expect(diffEffectiveSettings(prev, prev, prevToken, prevToken)).toEqual([]);
  })
    .example([DEFAULT_EFFECTIVE_SETTINGS, DEFAULT_EFFECTIVE_SETTINGS, undefined, "x".repeat(32)])
    .example([
      mergeEffectiveSettings({ skills: false, codeMode: { enabled: false } }, undefined),
      mergeEffectiveSettings({ skills: true, codeMode: { enabled: true } }, 43123),
      undefined,
      undefined,
    ]),
);

const TRACK_A_PATCH_ERROR_CODES = ["token_env_locked", "invalid_token", "port_env_locked", "invalid_port", "invalid_auth_method", "invalid_input"] as const;

const trackAExpectMutation = (result: ReturnType<typeof applyPatchToOverrides>, errorCodes: readonly string[]): void => {
  if (result.ok) {
    expect(result.next).toEqual(pruneEmptyOverrides(result.next)); expect(sanitizeStoredOverrides(result.next)).toEqual(result.next);
  } else {
    expect(Object.keys(result).sort()).toEqual(["code", "message", "ok"]); expect(errorCodes).toContain(result.code); expect(result.message.length).toBeGreaterThan(0);
  }
};

const trackAPatchScalarGen: Gen<unknown> = gen.oneOf(
  gen.bool(), gen.int({ min: -5, max: 70000 }), gen.string({ charset: "alphanumeric", minLength: 0, maxLength: 40 }),
  gen.array(gen.string({ charset: "alphanumeric", minLength: 1, maxLength: 5 }), { maxLength: 3 }), gen.constant(null),
);
const trackAPatchSectionGen = (shape: Gen<unknown>): Gen<unknown> => gen.oneOf(trackAConst(null), trackAConst("bad"), trackAConst([]), shape);
const trackAPatchGen: Gen<unknown> = gen.oneOf(
  trackAConst(null), trackAConst([]), trackAConst("bad-patch"), gen.int({ min: 0, max: 10 }),
  gen.record({
    tui: trackAOpt(trackAPatchSectionGen(gen.record({ quotaIndicator: trackAPatchScalarGen, sidebar: trackAPatchScalarGen, commands: trackAPatchScalarGen }))),
    gui: trackAOpt(trackAPatchSectionGen(gen.record({ quotaPill: trackAPatchScalarGen, commands: trackAPatchScalarGen }))),
    updates: trackAOpt(trackAPatchSectionGen(gen.record({ autoCheck: trackAPatchScalarGen }))),
    codeMode: trackAOpt(trackAPatchSectionGen(gen.record({ enabled: trackAPatchScalarGen, mcpAllow: trackAPatchScalarGen, mcpDeny: trackAPatchScalarGen }))),
    skills: trackAOpt(trackAPatchScalarGen),
    worktrees: trackAOpt(trackAPatchScalarGen),
    quotaBridge: trackAOpt(trackAPatchSectionGen(gen.record({ enabled: trackAPatchScalarGen, port: trackAPatchScalarGen, token: trackAPatchScalarGen }))),
    authMethod: trackAOpt(trackAPatchScalarGen),
    mcpForward: trackAOpt(trackAPatchSectionGen(gen.record({ enabled: trackAPatchScalarGen, allow: trackAPatchScalarGen, deny: trackAPatchScalarGen }))),
  }),
);
const trackALockPatchPortGen = gen.oneOf(
  gen.constant<number | null | undefined>(0), gen.constant<number | null | undefined>(null), gen.constant<number | null | undefined>(70000),
  gen.int({ min: 1, max: 65535 }), gen.constant<number | null | undefined>(undefined),
);
const trackALockPatchTokenGen = gen.oneOf(
  gen.constant<string | null | undefined>(null), gen.constant<string | null | undefined>(""), gen.constant<string | null | undefined>("short"),
  validTokenGen, gen.constant<string | null | undefined>(undefined),
);

propTest(
  "applyPatchToOverrides is atomic, canonical on success, and orders env locks before clears and port before token",
  property(
    trackAValidOverridesGen, trackAPatchGen, trackALockPatchPortGen, trackALockPatchTokenGen, trackATokenOptGen, trackAEnvPortGen,
    (current, patch, portValue, tokenValue, envToken, envPort) => {
      const quotaBridge: Record<string, unknown> = {};
      if (portValue !== undefined) quotaBridge.port = portValue;
      if (tokenValue !== undefined) quotaBridge.token = tokenValue;
      const snapshot = structuredClone(current);
      const results = [
        applyPatchToOverrides(current, patch as any, () => envToken, () => envPort),
        applyPatchToOverrides(current, { quotaBridge } as any, () => envToken, () => envPort),
      ];
      expect(current).toEqual(snapshot);
      for (const result of results) trackAExpectMutation(result, TRACK_A_PATCH_ERROR_CODES);
      const lockResult = results[1];
      const portIsInvalid =
        envPort === undefined && portValue !== undefined && portValue !== null && portValue !== 0 &&
        !(typeof portValue === "number" && Number.isInteger(portValue) && portValue >= 1 && portValue <= 65535);
      const tokenIsInvalid =
        envToken === undefined && tokenValue !== undefined && tokenValue !== null && tokenValue !== "" &&
        !isValidQuotaBridgeToken(tokenValue);
      if (envPort !== undefined && portValue !== undefined) expect(lockResult).toMatchObject({ ok: false, code: "port_env_locked" });
      else if (portIsInvalid) expect(lockResult).toMatchObject({ ok: false, code: "invalid_port" });
      else if (envToken !== undefined && tokenValue !== undefined) expect(lockResult).toMatchObject({ ok: false, code: "token_env_locked" });
      else if (!lockResult.ok) {
        expect(tokenIsInvalid).toBe(true);
        expect(lockResult).toMatchObject({ ok: false, code: "invalid_token" });
      }
    },
  )
    .example([{}, {}, 0, null, "t".repeat(32), undefined])
    .example([{}, {}, null, null, undefined, 43123])
    .example([{}, {}, 70000, "short", "t".repeat(32), 43123])
    .example([{}, {}, 70000, "short", undefined, undefined]),
);

const trackAKeyGen = gen.oneOf(
  gen.constantFrom(...TRACK_A_SETTING_KEYS), gen.constant("quotaBridge.token"), gen.constant("tui"), gen.constant("skills"),
  gen.constant("bad.key"), gen.constant(""), trackAConst(null), gen.int({ min: 0, max: 3 }),
);
const trackAResetInputGen: Gen<unknown> = gen.oneOf(
  trackAConst(undefined), trackAConst(null), trackAConst([]), trackAConst("bad-reset"),
  gen.record({
    sections: trackAOpt(gen.oneOf(
      gen.array(gen.oneOf(gen.constantFrom(...TRACK_A_RPC_SECTIONS), trackAConst("bogus"), gen.int({ min: 0, max: 2 })), { maxLength: 3 }),
      trackAConst("not-array"), trackAConst(123),
    )),
    keys: trackAOpt(gen.oneOf(gen.array(trackAKeyGen, { maxLength: 3 }), trackAConst("not-array"), trackAConst(null))),
  }),
);

propTest(
  "applyResetToOverrides handles section, key, reset-all, and malformed inputs atomically and canonically",
  property(trackAValidOverridesGen, trackAResetInputGen, (randomCurrent, input) => {
    const snapshot = structuredClone(randomCurrent);
    const result = applyResetToOverrides(randomCurrent, input as any);
    expect(randomCurrent).toEqual(snapshot);
    trackAExpectMutation(result, ["invalid_input"]);
    const resetToken = "r".repeat(32), base = { tui: { commands: false, sidebar: false }, quotaBridge: { port: 41234, token: resetToken }, skills: false };
    const baseSnapshot = structuredClone(base);
    const expectReset = (resetInput: unknown, expected: unknown) => {
      const reset = applyResetToOverrides(base, resetInput as any);
      expect(reset.ok).toBe(true); if (reset.ok) expect(reset.next).toEqual(expected);
    };
    expectReset({ keys: ["tui.commands"] }, { tui: { sidebar: false }, quotaBridge: { port: 41234, token: resetToken }, skills: false });
    expectReset({ keys: ["quotaBridge.token"] }, { tui: { commands: false, sidebar: false }, quotaBridge: { port: 41234 }, skills: false });
    expectReset({ keys: ["tui"] }, { quotaBridge: { port: 41234, token: resetToken }, skills: false });
    expectReset({ sections: ["quotaBridge"] }, { tui: { commands: false, sidebar: false }, skills: false });
    expectReset({}, {});
    expectReset(undefined, {});
    expectReset({ sections: "tui", keys: "tui.commands" }, {});
    expectReset({ sections: "tui", keys: ["tui.commands"] }, { tui: { sidebar: false }, quotaBridge: { port: 41234, token: resetToken }, skills: false });
    expectReset({ sections: ["quotaBridge"], keys: "tui.commands" }, { tui: { commands: false, sidebar: false }, skills: false });
    for (const invalid of [{ sections: ["bogus"] }, { keys: ["tui.bogus"] }]) expect(applyResetToOverrides(base, invalid as any)).toMatchObject({ ok: false, code: "invalid_input" });
    expect(base).toEqual(baseSnapshot);
    const randomReset = applyResetToOverrides(randomCurrent, { keys: ["tui.sidebar"] });
    expect(randomReset.ok && randomReset.next.tui?.sidebar === undefined).toBe(true);
  }),
);

const trackAInvalidRawTokenGen = gen.oneOf(
  gen.string({ charset: "alphanumeric", minLength: 1, maxLength: 27 }).map((suffix) => "tok_" + suffix),
  validTokenGen.map((token) => " " + token + " "), validTokenGen.map((token) => token + " "), validTokenGen.map((token) => "  " + token),
  gen.constant(" ".repeat(40)),
);

propTest(
  "importLegacyPluginOptions is total, canonical, and never leaks invalid raw quota bridge tokens in warnings",
  property(trackAArbitraryJsonGen, trackAInvalidRawTokenGen, (raw, rawToken) => {
    const result = importLegacyPluginOptions(raw);
    expect(Array.isArray(result.warnings)).toBe(true);
    expect(result.warnings.every((warning) => typeof warning === "string")).toBe(true);
    expect(result.imported).toEqual(pruneEmptyOverrides(result.imported));
    expect(sanitizeStoredOverrides(result.imported)).toEqual(result.imported);
    expect(mergeImportedOverrides(result.imported, result.imported)).toEqual(result.imported);
    const tokenResult = importLegacyPluginOptions({ quotaBridge: { token: rawToken } });
    expect(tokenResult.imported.quotaBridge?.token).toBeUndefined();
    expect(tokenResult.warnings.some((warning) => warning.includes("quotaBridge.token"))).toBe(true);
    expect(JSON.stringify(tokenResult.warnings)).not.toContain(rawToken);
    expect(tokenResult.warnings.join("\n")).not.toContain(rawToken);
  }),
);

const trackAArbitraryRecordGen = gen.dictionary(gen.string({ charset: "alphanumeric", minLength: 1, maxLength: 8 }), trackAArbitraryJsonGen, { maxLength: 4 });

propTest(
  "mergeImportedOverrides is total, canonical, existing-wins including empty string and false, and clones arrays",
  property(
    trackAValidOverridesGen, trackAValidOverridesGen, trackAArbitraryRecordGen, trackAArbitraryRecordGen,
    (existing, imported, rawExisting, rawImported) => {
      const existingSnapshot = structuredClone(existing), importedSnapshot = structuredClone(imported);
      const merged = mergeImportedOverrides(existing, imported);
      expect(merged).toEqual(pruneEmptyOverrides(merged));
      expect([existing, imported]).toEqual([existingSnapshot, importedSnapshot]);
      for (const section of TRACK_A_SECTIONS) {
        const current = (existing as any)[section], incoming = (imported as any)[section];
        if (["skills", "worktrees", "authMethod"].includes(section)) {
          if (current !== undefined) expect((merged as any)[section]).toBe(current);
          else if (incoming !== undefined) expect((merged as any)[section]).toBe(incoming);
          continue;
        }
        for (const field of TRACK_A_SECTION_FIELDS[section]) {
          if (current?.[field] !== undefined) expect((merged as any)[section]?.[field]).toEqual(current[field]);
          else if (incoming?.[field] !== undefined) expect((merged as any)[section]?.[field]).toEqual(incoming[field]);
        }
      }
      for (const [section, field] of [["codeMode", "mcpAllow"], ["codeMode", "mcpDeny"], ["mcpForward", "allow"], ["mcpForward", "deny"]] as const) {
        const value = (merged as any)[section]?.[field];
        if (value) expect([value === (existing as any)[section]?.[field], value === (imported as any)[section]?.[field]]).toEqual([false, false]);
      }
      const total = mergeImportedOverrides(rawExisting as any, rawImported as any);
      expect(typeof total).toBe("object"); expect(total).not.toBeNull(); expect(Array.isArray(total)).toBe(false); expect(total).toEqual(pruneEmptyOverrides(total));
    },
  )
    .example([
      { authMethod: "", skills: false, tui: { commands: false }, quotaBridge: { token: "a".repeat(32) } },
      { authMethod: "oauth-personal", skills: true, tui: { commands: true, sidebar: false }, quotaBridge: { token: "b".repeat(32), port: 43123 } }, {}, {},
    ])
    .example([{ quotaBridge: { enabled: false, port: 43123 } }, { quotaBridge: { enabled: true, port: 43124, token: "c".repeat(32) } }, {}, {}]),
);

const trackAMcpNameGen = gen.oneOf(
  gen.constantFrom("filesystem", "remote-api", "docs", "alpha", "Beta", "live-only"),
  gen.constantFrom("code", "CODE", "Code", "opencode", "OPENCODE", "opencode-code-mode", "Opencode-Skill", "opencode-subagent", "opencode-delegate", "opencode-worktree"),
  gen.constantFrom(" filesystem ", " code ", " Opencode-Worktree ", "remote-api "),
);
const trackAMcpLocalGen = gen.record({ type: gen.constant("local"), command: gen.tuple(gen.constant("node"), gen.constant("srv.js")) });
const trackAMcpConfigGen: Gen<any> = gen.oneOf(
  trackAMcpLocalGen,
  trackAMcpLocalGen.map((cfg) => ({ ...cfg, disabled: true })),
  trackAMcpLocalGen.map((cfg) => ({ ...cfg, codemode: false })),
  gen.tuple(trackAMcpLocalGen, gen.bool(), gen.bool()).map(([cfg, disabled, codemode]) => ({ ...cfg, disabled, codemode })),
  gen.record({ type: gen.constant("remote"), url: gen.oneOf(gen.constant("https://example.com/mcp"), gen.constant("ftp://example.com/mcp")), oauth: gen.bool() }),
  gen.record({ type: gen.constant("other") }),
);
const trackAMcpConfigEntriesGen = gen.array(gen.tuple(trackAMcpNameGen, trackAMcpConfigGen), { maxLength: 5 });
const trackAMcpStatusGen: Gen<unknown> = gen.oneOf(
  trackAConst("connected"), trackAConst("pending"), trackAConst("disabled"), trackAConst("failed"), trackAConst("needs_auth"), trackAConst("bogus"),
  gen.record({ status: gen.oneOf(gen.constant("connected"), gen.constant("failed"), gen.constant("bogus")) }), trackAConst(undefined),
);
const trackAMcpLiveItemsGen = gen.array(gen.tuple(trackAMcpNameGen, trackAMcpStatusGen).map(([name, status]) => ({ name, status })), { maxLength: 5 });
const trackAMcpLiveListGen = gen.oneOf(trackAMcpLiveItemsGen, trackAMcpLiveItemsGen.map((data) => ({ data })));

propTest(
  "buildAvailableMcpServers excludes internal servers case-insensitively, dedups, sorts, and prefers live status",
  property(trackAMcpConfigEntriesGen, trackAMcpLiveListGen, (configEntries, liveRaw) => {
    const internal = new Set(TRACK_A_INTERNAL_MCP_SERVERS), validStatuses = new Set(["connected", "pending", "disabled", "failed", "needs_auth"]);
    const statusValue = (raw: unknown): string | undefined => {
      const value = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as any).status : raw;
      return typeof value === "string" && validStatuses.has(value) ? value : undefined;
    };
    const configByName = new Map<string, any>();
    for (const [rawName, config] of configEntries) {
      const name = rawName.trim();
      if (name && !internal.has(name.toLowerCase())) configByName.set(name, config);
    }
    const liveItems = Array.isArray(liveRaw) ? liveRaw : liveRaw && typeof liveRaw === "object" && Array.isArray((liveRaw as any).data) ? (liveRaw as any).data : [];
    const statusByName = new Map<string, string>();
    for (const item of liveItems) {
      const name = item && typeof item.name === "string" ? item.name.trim() : "";
      if (name && !internal.has(name.toLowerCase())) statusByName.set(name, statusValue(item.status) ?? "unknown");
    }
    const expectedNames = [...new Set([...configByName.keys(), ...statusByName.keys()])].sort((a, b) => a.localeCompare(b));
    const result = buildAvailableMcpServers(configEntries, liveRaw);
    expect(result.map((server) => server.name)).toEqual(expectedNames);
    for (let index = 1; index < result.length; index += 1) expect(result[index - 1].name.localeCompare(result[index].name)).toBeLessThanOrEqual(0);
    for (const server of result) {
      const config = configByName.get(server.name);
      expect(server.status).toBe(statusByName.get(server.name) ?? (config?.disabled === true ? "disabled" : "unknown"));
      expect(server.type).toBe(config?.type === "local" ? "local" : config?.type === "remote" ? "remote" : "unknown");
      expect(server.disabled).toBe(config?.disabled === true ? true : undefined);
      expect(server.codemode).toBe(typeof config?.codemode === "boolean" ? config.codemode : undefined);
    }
  })
    .example([
      [["filesystem", { type: "local", command: ["node", "fs.js"], disabled: true }], [" CODE ", { type: "local", command: ["node", "code.js"] }], ["filesystem", { type: "local", command: ["node", "fs.js"], disabled: true }]],
      [{ data: [{ name: "FILESYSTEM", status: { status: "connected" } }, { name: "code", status: { status: "failed" } }, { name: "filesystem", status: "failed" }] }],
    ])
    .example([[["remote-api", { type: "remote", url: "https://example.com/mcp" }]], [{ data: [{ name: "remote-api", status: { status: "pending" } }] }]]),
);

test("RPC schemas and settings-store enum contracts stay aligned", () => {
  const def = AgyRpc as any;
  const sections: string[] = def.methods.resetSettings.input.properties.sections.items.enum;
  for (const section of sections) expect(applyResetToOverrides({}, { sections: [section as any] })).toEqual({ ok: true, next: {} });
  expect(applyResetToOverrides({}, { sections: ["__unknown_section__" as any] })).toMatchObject({ ok: false, code: "invalid_input" });
  const patch = (input: any, envToken?: string, envPort?: number) => applyPatchToOverrides({}, input, () => envToken, () => envPort);
  const errors: Array<[string, any]> = [
    ["token_env_locked", patch({ quotaBridge: { token: "short" } }, "e".repeat(32))], ["invalid_token", patch({ quotaBridge: { token: "short" } })],
    ["port_env_locked", patch({ quotaBridge: { port: 43123 } }, undefined, 43124)], ["invalid_port", patch({ quotaBridge: { port: 70000 } })],
    ["invalid_auth_method", patch({ authMethod: "bogus" })], ["invalid_input", patch({ tui: "bad" })],
  ];
  expect(errors.map(([, result]) => (result.ok ? "ok" : result.code))).toEqual(errors.map(([code]) => code));
  const min = QUOTA_BRIDGE_TOKEN_MIN_LENGTH, below = patch({ quotaBridge: { token: "a".repeat(min - 1) } });
  expect([min, isValidQuotaBridgeToken("a".repeat(min)), isValidQuotaBridgeToken("a".repeat(min - 1)), patch({ quotaBridge: { token: "a".repeat(min) } }).ok]).toEqual([32, true, false, true]);
  expect(!below.ok && below.code === "invalid_token" && below.message.includes(String(min))).toBe(true);
  const events = Object.entries(AGY_RPC_EVENT_TYPES);
  for (const [key, eventName] of events) {
    const snake = key.replace(/[A-Z]/g, (letter) => "_" + letter.toLowerCase());
    expect([eventName, Object.hasOwn(def.events, snake)]).toEqual(["rpc." + AGY_RPC_ID + "." + snake, true]);
  }
  expect(Object.keys(def.events).sort()).toEqual(events.map(([, name]) => name.slice(("rpc." + AGY_RPC_ID + ".").length)).sort());
  const statusOutput = def.methods.status.output;
  expect(statusOutput.required).not.toContain("cooldowns");
  expect(statusOutput.properties.cooldowns.type).toBe("array");
  expect(statusOutput.properties.cooldowns.items.required).toEqual(["bucket", "remainingSec", "untilMs", "reason"]);
  expect(statusOutput.properties.cooldowns.items.properties.bucket.enum).toEqual(["global", "claude-gpt", "gemini", "other"]);
  expect(statusOutput.properties.cooldowns.items.properties.kind.enum).toEqual(["allowance", "burst", "unavailable"]);
});

const trackAQueueKindsGen = gen.array(gen.constantFrom("ok", "okAsync", "rejectAsync", "throwSync"), { minLength: 1, maxLength: 6 });

propTest(
  "createSettingsMutationQueue preserves FIFO order, prevents overlap, isolates rejections, and drains all tasks",
  property(trackAQueueKindsGen, async (kinds) => {
    const queue = createSettingsMutationQueue();
    const events: string[] = [];
    let active = 0;
    let maxActive = 0;
    const enter = (index: number) => { active += 1; maxActive = Math.max(maxActive, active); events.push("start:" + index); };
    const leave = (index: number) => { active -= 1; events.push("end:" + index); };
    const tasks = kinds.map((kind, index) =>
      queue.enqueue((() => {
        enter(index);
        if (kind === "throwSync") { leave(index); throw new Error("throw:" + index); }
        if (kind === "ok") { leave(index); return index; }
        return Promise.resolve().then(() => {
          leave(index);
          if (kind === "rejectAsync") throw new Error("reject:" + index);
          return index;
        });
      }) as () => Promise<number>),
    );
    let drainResolved = false;
    const drainPromise = queue.drain().then(() => { drainResolved = true; });
    const settled = await Promise.allSettled(tasks);
    await drainPromise;
    expect([drainResolved, maxActive, active]).toEqual([true, 1, 0]);
    expect(events).toEqual(kinds.flatMap((_, index) => ["start:" + index, "end:" + index]));
    const expected = kinds.map((kind, index) =>
      kind === "ok" || kind === "okAsync"
        ? { status: "fulfilled", value: index }
        : { status: "rejected", isError: true, message: (kind === "throwSync" ? "throw:" : "reject:") + index },
    );
    const actual = settled.map((result) =>
      result.status === "fulfilled"
        ? { status: "fulfilled", value: result.value }
        : { status: "rejected", isError: result.reason instanceof Error, message: (result.reason as Error)?.message },
    );
    expect(actual).toEqual(expected);
    expect(await queue.enqueue(() => Promise.resolve("after-drain"))).toBe("after-drain");
    const fresh = createSettingsMutationQueue();
    await fresh.drain();
    expect(await fresh.enqueue(() => Promise.resolve("fresh"))).toBe("fresh");
  }),
);

test("buildAvailableMcpServers marks live tool namespaces codeModeEligible and non-forwardable", () => {
  const result = buildAvailableMcpServers(
    [
      ["static-off", { type: "remote", url: "https://mcp.example.com/off", codemode: false }],
      ["static-disabled", { type: "local", command: ["node", "off.js"], disabled: true }],
    ],
    { data: [] },
    ["darkline", "browser", "code", "search", "static-off", "static-disabled", "bad/name"],
  );
  expect(result).toEqual([
    {
      name: "browser",
      type: "unknown",
      status: "connected",
      codeModeEligible: true,
      forwardEligible: false,
    },
    {
      name: "darkline",
      type: "unknown",
      status: "connected",
      codeModeEligible: true,
      forwardEligible: false,
    },
    {
      name: "static-disabled",
      type: "local",
      status: "disabled",
      disabled: true,
      codeModeEligible: false,
      forwardEligible: false,
    },
    {
      name: "static-off",
      type: "remote",
      status: "unknown",
      codemode: false,
      codeModeEligible: false,
      forwardEligible: true,
    },
  ]);
});

test("buildAvailableMcpServers excludes reserved dotted namespaces and collapses browser sub-namespaces", () => {
  const result = buildAvailableMcpServers(
    [],
    { data: [] },
    ["opencode.session", "code.internal", "builtin.helpers", "browser", "browser.tabs", "browser.files"],
  );
  expect(result).toEqual([
    {
      name: "browser",
      type: "unknown",
      status: "connected",
      codeModeEligible: true,
      forwardEligible: false,
    },
  ]);
});

describe("multi-workspace quota bridge token isolation and lifecycle escalation", () => {
  test("two plugin workspaces in one process never treat a generated token as an external env override", async () => {
    const prevToken = process.env[QUOTA_BRIDGE_TOKEN_ENV], prevPort = process.env[QUOTA_BRIDGE_PORT_ENV];
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    delete process.env[QUOTA_BRIDGE_PORT_ENV];
    let ws1: Awaited<ReturnType<typeof setupMockPlugin>> | undefined;
    let ws2: Awaited<ReturnType<typeof setupMockPlugin>> | undefined;
    try {
      ws1 = await setupMockPlugin({ initialStorage: {} });
      ws2 = await setupMockPlugin({ initialStorage: {} });
      const snap1 = await ws1.callRpc("getSettings");
      expect(snap1.quotaBridgeToken).toEqual({ configured: false, source: "none", readOnly: false });

      const generated = process.env[QUOTA_BRIDGE_TOKEN_ENV];
      expect(isGeneratedQuotaBridgeToken(generated)).toBe(true);

      const snap2 = await ws2.callRpc("getSettings");
      expect(snap2.quotaBridgeToken).toEqual({ configured: false, source: "none", readOnly: false });

      const secondStored = "m".repeat(32) + "9876";
      const patched2 = await ws2.callRpc("updateSettings", { quotaBridge: { token: secondStored } });
      expect(isRpcError(patched2)).toBe(false);
      expect(patched2.quotaBridgeToken.source).toBe("storage");
      expect(process.env[QUOTA_BRIDGE_TOKEN_ENV]).toBe(generated);

      await ws1.cleanup();
      ws1 = undefined;
      expect(process.env[QUOTA_BRIDGE_TOKEN_ENV]).toBeUndefined();
      expect(isGeneratedQuotaBridgeToken(generated)).toBe(false);

      const afterWs1Close = await ws2.callRpc("getSettings");
      expect(afterWs1Close.quotaBridgeToken).toMatchObject({ configured: true, source: "storage", readOnly: false, masked: "••••••••9876" });
    } finally {
      await ws2?.cleanup().catch(() => {});
      await ws1?.cleanup().catch(() => {});
      if (prevToken === undefined) delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
      else process.env[QUOTA_BRIDGE_TOKEN_ENV] = prevToken;
      if (prevPort === undefined) delete process.env[QUOTA_BRIDGE_PORT_ENV];
      else process.env[QUOTA_BRIDGE_PORT_ENV] = prevPort;
    }
  });

  test("refcounted generated env token survives one bridge closing and never deletes an external env override", async () => {
    const prevToken = process.env[QUOTA_BRIDGE_TOKEN_ENV];
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const handles: Awaited<ReturnType<typeof startAgyQuotaBridge>>[] = [];
    try {
      const b1 = await startAgyQuotaBridge({ getAgyVersion: () => undefined });
      handles.push(b1);
      const generated = b1.token;
      expect(b1.wroteEnvToken).toBe(true);
      expect(process.env[QUOTA_BRIDGE_TOKEN_ENV]).toBe(generated);
      expect(isGeneratedQuotaBridgeToken(generated)).toBe(true);

      // Second workspace reuses the active generated env token without treating it as external.
      const b2 = await startAgyQuotaBridge({ getAgyVersion: () => undefined });
      handles.push(b2);
      expect(b2.token).toBe(generated);
      expect(b2.wroteEnvToken).toBe(true);

      // An explicit external env override takes precedence over the generated token.
      const externalToken = "e".repeat(32) + "4242";
      process.env[QUOTA_BRIDGE_TOKEN_ENV] = externalToken;
      const b3 = await startAgyQuotaBridge({ getAgyVersion: () => undefined });
      handles.push(b3);
      expect(b3.token).toBe(externalToken);
      expect(b3.wroteEnvToken).toBe(false);
      expect(isGeneratedQuotaBridgeToken(externalToken)).toBe(false);

      // Closing workspace 1 leaves workspace 2's active generated token and env value intact.
      await b1.close();
      expect(b2.active).toBe(true);
      expect(isGeneratedQuotaBridgeToken(generated)).toBe(true);

      // Closing workspace 2 drops its generated token refcount without deleting the external env override.
      await b2.close();
      expect(isGeneratedQuotaBridgeToken(generated)).toBe(false);
      expect(process.env[QUOTA_BRIDGE_TOKEN_ENV]).toBe(externalToken);

      await b3.close();
      expect(process.env[QUOTA_BRIDGE_TOKEN_ENV]).toBe(externalToken);

      const unauth = await fetch(b2.url).catch(() => null);
      expect(unauth).toBeNull();
    } finally {
      for (const h of handles) await h.close().catch(() => {});
      if (prevToken === undefined) delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
      else process.env[QUOTA_BRIDGE_TOKEN_ENV] = prevToken;
    }
  });

  test("location.shutdown during reload cleanup drains bounded chains and disposes once", async () => {
    const prevToken = process.env[QUOTA_BRIDGE_TOKEN_ENV];
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const harness = await setupMockPlugin({ initialStorage: { [SETTINGS_STORAGE_KEY]: { quotaBridge: { enabled: false } } } });
    try {
      for (let i = 0; i < 12; i++) {
        harness.pushEvent({ type: "mcp.status.changed", data: { server: `srv-${i % 3}` } });
        harness.pushEvent({ type: "websearch.updated" });
      }
      const startedAt = Date.now();
      const results = await Promise.allSettled([
        harness.cleanup(),
        (async () => {
          harness.pushEvent({ type: "location.shutdown", location: { directory: harness.dir } });
          await new Promise((resolve) => setTimeout(resolve, 100));
        })(),
      ]);
      expect(results.every((r) => r.status === "fulfilled")).toBe(true);
      expect(Date.now() - startedAt).toBeLessThan(3_500);
    } finally {
      if (prevToken === undefined) delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
      else process.env[QUOTA_BRIDGE_TOKEN_ENV] = prevToken;
    }
  });
});
