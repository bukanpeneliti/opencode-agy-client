import { spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { AgySessionBridge } from "../../src/session-bridge.js";
import plugin from "../../src/index.js";
import { SETTINGS_MIGRATED_STORAGE_KEY, SETTINGS_STORAGE_KEY } from "../../src/settings-store.js";
import { withTempDir } from "./mcp-harness.js";

export { makeGate } from "./mcp-harness.js";
export type { Gate } from "./mcp-harness.js";

type BridgeContext = ConstructorParameters<typeof AgySessionBridge>[0];

export interface ReloadTestStorage {
  readonly data: Map<string, unknown>;
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

export function createReloadTestStorage(options?: {
  readonly data?: Map<string, unknown>;
  readonly beforeGet?: () => Promise<void>;
}): ReloadTestStorage {
  const data = options?.data ?? new Map<string, unknown>();
  const beforeGet = options?.beforeGet;
  return {
    data,
    get: async (key) => {
      if (beforeGet) await beforeGet();
      return structuredClone(data.get(key));
    },
    set: async (key, value) => {
      data.set(key, structuredClone(value));
    },
    remove: async (key) => {
      data.delete(key);
    },
  };
}

export function createReloadTestBridge(options: {
  readonly directory: string;
  readonly storage: ReloadTestStorage;
  readonly session: Record<string, unknown>;
  readonly resolveSessionProviderID?: (sessionID: string) => Promise<string | undefined>;
  readonly deferredShutdownCloseMs?: number;
}): AgySessionBridge {
  const ctx = {
    location: { directory: options.directory, project: { id: "proj_reload" } },
    storage: options.storage,
    permission: { assert: async () => {} },
    provider: { reload: async () => {} },
    session: options.session,
  } as any;
  return new AgySessionBridge(ctx, options.directory, {
    disableHandover: true,
    codeMode: { enabled: false },
    skills: false,
    worktrees: false,
    ...(options.resolveSessionProviderID ? { resolveSessionProviderID: options.resolveSessionProviderID } : {}),
    ...(options.deferredShutdownCloseMs !== undefined ? { deferredShutdownCloseMs: options.deferredShutdownCloseMs } : {}),
  } as any);
}

/**
 * Fills the OpenCode v2 plugin services a partial test context omits, so `plugin.setup`
 * always receives the transforms a real v2.6.7 host provides.
 */
export function withPluginServices(ctx: any) {
  const transformStub = (editor: () => any) => async (callback: (draft: any) => unknown) => {
    await callback(editor());
    return { dispose: async () => {} };
  };
  const integrationEditor = () => {
    const integrations = new Map<string, any>();
    const methods: any[] = [];
    return {
      get: (id: string) => integrations.get(id),
      list: () => [...integrations.entries()],
      update(id: string, update: (draft: any) => void) {
        const draft = integrations.get(id) ?? { id };
        update(draft);
        integrations.set(id, draft);
        return draft;
      },
      remove: (id: string) => {
        integrations.delete(id);
      },
      method: {
        update(entry: any) {
          methods.push(entry);
          return entry;
        },
        remove: (id: string) => {
          const index = methods.findIndex((entry) => entry?.method?.id === id);
          if (index >= 0) methods.splice(index, 1);
        },
      },
    };
  };
  return {
    mcp: {
      transform: transformStub(() => ({
        list: () => [],
        get: () => undefined,
        update: (_name: string, update: (draft: any) => void) => {
          const draft: any = {};
          update(draft);
          return draft;
        },
        remove: () => {},
      })),
    },
    websearch: { transform: transformStub(() => ({ default: { get: () => undefined, set: () => {} } })) },
    tool: {
      transform: transformStub(() => ({
        list: () => [],
        get: () => undefined,
        add: () => {},
        remove: () => {},
      })),
    },
    integration: {
      transform: transformStub(integrationEditor),
      connection: { active: async () => undefined, resolve: async () => undefined, status: async () => {} },
    },
    command: {
      transform: transformStub(() => ({
        add: (entry: any) => entry,
        list: () => [],
        remove: () => {},
      })),
    },
    ...ctx,
  };
}

export async function drainStream(stream: ReadableStream<any>): Promise<any[]> {
  const chunks: any[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return chunks;
}

export async function drainStreamSummary(
  stream: ReadableStream<any>,
): Promise<{ readonly text: string; readonly rawFinish?: string; readonly unifiedFinish?: string; readonly error?: unknown }> {
  const items = await drainStream(stream);
  const chunks: string[] = [];
  let rawFinish: string | undefined;
  let unifiedFinish: string | undefined;
  let error: unknown;
  for (const value of items) {
    if (value?.type === "text-delta" && typeof value.delta === "string") chunks.push(value.delta);
    if (value?.type === "error") error = value.error;
    if (value?.type === "finish") {
      rawFinish = value.finishReason?.raw;
      unifiedFinish = value.finishReason?.unified;
    }
  }
  return { text: chunks.join(""), rawFinish, unifiedFinish, error };
}

interface TearBridgeContextOptions {
  readonly store: Map<string, unknown>;
  readonly beforeGet?: () => Promise<void>;
  readonly directory?: string;
  readonly session?: Record<string, unknown>;
  readonly agent?: Record<string, unknown>;
  readonly skill?: Record<string, unknown>;
  readonly permission?: Record<string, unknown>;
  readonly provider?: Record<string, unknown>;
  readonly integration?: Record<string, unknown>;
}

export function createTearBridgeContext(options: TearBridgeContextOptions): BridgeContext {
  const storage = createReloadTestStorage({ data: options.store, beforeGet: options.beforeGet });
  return {
    location: { directory: options.directory ?? process.cwd() },
    storage: { get: storage.get, set: storage.set, remove: storage.remove },
    session: options.session ?? { async get(): Promise<unknown> { return undefined; } },
    permission: options.permission ?? { async assert(): Promise<void> {} },
    provider: options.provider ?? { async reload(): Promise<void> {} },
    ...(options.agent ? { agent: options.agent } : {}),
    ...(options.skill ? { skill: options.skill } : {}),
    ...(options.integration ? { integration: options.integration } : {}),
  } as unknown as BridgeContext;
}

export function createFakeAcpHandlers(options: any) {
  return {
    onUpdate: options?.onUpdate,
    onPermissionRequest: options?.onPermissionRequest,
    onElicitationRequest: options?.onElicitationRequest,
    onExit: options?.onExit,
  };
}

export function createFakeAcpCapabilities() {
  return {
    supportsEmbeddedContext: () => true,
    supportsImage: () => true,
    supportsAudio: () => false,
    supportsSystemPromptAppend: () => false,
    supportsResumeSession: () => true,
    supportsForkSession: () => true,
    supportsCloseSession: () => true,
  };
}

export function makeFakeAcpProc(overrides: Record<string, any> = {}) {
  const proc: Record<string, any> = {
    isClosed: false,
    agentVersion: "1.6.0",
    ...createFakeAcpCapabilities(),
    initialize: async () => ({ agentInfo: { version: "1.6.0" } }),
    authenticateIfConfigured: async () => false,
    withAuthRetry: async <T,>(fn: () => Promise<T>) => await fn(),
    setConfigOption: async () => ({ configOptions: [] }),
    setModel: async () => ({}),
    notifyCancel: () => {},
    closeSession: async () => {},
    rebindHandlers: () => {},
    setMcpServers: () => {},
    dispose: async () => { proc.isClosed = true; },
    ...overrides,
  };
  return proc;
}

export function makeTestActiveTurn(overrides: Record<string, unknown> = {}) {
  return {
    modelID: "gemini-4-neon",
    partSeq: 0,
    activeNativeTools: new Map(),
    codeModeExecutions: new Map(),
    emittedStepCallIds: new Set(),
    pendingStepCallIds: new Set(),
    resolvedQuestionsByCallId: new Map(),
    resolvedQuestionQueue: [],
    hasStreamedContent: false,
    ...overrides,
  };
}

const DISABLED_BRIDGE_OPTIONS = { disableHandover: true, codeMode: { enabled: false }, skills: false, worktrees: false };

function createHarnessBridge(
  directory: string,
  options: {
    readonly projectID?: string;
    readonly storage?: ReloadTestStorage;
    readonly session?: Record<string, unknown>;
    readonly permission?: Record<string, unknown>;
    readonly integration?: Record<string, unknown>;
    readonly ctx?: Record<string, unknown>;
    readonly bridgeOptions?: Record<string, unknown>;
  } = {},
): AgySessionBridge {
  const storage = options.storage ?? createReloadTestStorage();
  const ctx = {
    location: { directory, project: { id: options.projectID ?? "proj_test" } },
    storage,
    permission: options.permission ?? { assert: async () => {} },
    provider: { reload: async () => {} },
    session: options.session ?? { get: async () => ({}) },
    ...(options.integration ? { integration: options.integration } : {}),
    ...(options.ctx ?? {}),
  } as unknown as BridgeContext;
  return new AgySessionBridge(ctx, directory, {
    ...DISABLED_BRIDGE_OPTIONS,
    ...(options.bridgeOptions ?? {}),
  } as unknown as ConstructorParameters<typeof AgySessionBridge>[2]);
}

export async function withBridgeHarness<T>(
  prefix: string,
  create: (directory: string) => T | Promise<T>,
  run: (directory: string, harness: T) => Promise<void> | void,
): Promise<void> {
  await withTempDir(prefix, async (directory) => {
    const harness = await create(directory);
    await run(directory, harness);
  });
}

export async function withTempBridge<T extends { disposeAll(options?: { allowHandover?: boolean }): unknown }>(
  prefix: string,
  create: (directory: string) => T | Promise<T>,
  fn: (bridge: T, directory: string) => Promise<void> | void,
): Promise<void> {
  await withTempDir(prefix, async (directory) => {
    const bridge = await create(directory);
    try {
      await fn(bridge, directory);
    } finally {
      await bridge.disposeAll({ allowHandover: false });
    }
  });
}

export interface FakeAcpProcFactoryContext {
  readonly index: number;
  readonly procOptions: Record<string, any>;
  readonly handlers: Record<string, any>;
}

export interface FakeAcpProcFactoryOptions {
  readonly modelId?: string;
  readonly promptText?: string;
  readonly agentVersion?: string;
  readonly overrides?: Record<string, any> | ((context: FakeAcpProcFactoryContext) => Record<string, any>);
  readonly decorate?: (proc: Record<string, any>, context: FakeAcpProcFactoryContext) => void;
}

export function fakeAcpProcFactory(options: FakeAcpProcFactoryOptions = {}) {
  const procs: Record<string, any>[] = [];
  const procOptionsList: Record<string, any>[] = [];
  let seq = 0;
  const createProc = (procOptions: Record<string, any> = {}) => {
    const index = ++seq;
    const handlers = {
      onUpdate: procOptions.onUpdate,
      onPermissionRequest: procOptions.onPermissionRequest,
      onElicitationRequest: procOptions.onElicitationRequest,
      onExit: procOptions.onExit,
    };
    const modelId = options.modelId ?? "gemini-4-neon";
    const context: FakeAcpProcFactoryContext = { index, procOptions, handlers };
    const custom = typeof options.overrides === "function" ? options.overrides(context) : options.overrides ?? {};
    const proc: Record<string, any> = makeFakeAcpProc({
      agentVersion: options.agentVersion ?? "1.6.0",
      newSession: async () => ({ sessionId: `acp-${index}`, models: { currentModelId: modelId } }),
      resumeSession: async (sessionId: string) => ({ sessionId, models: { currentModelId: modelId } }),
      forkSession: async () => ({ sessionId: `acp-fork-${index}`, models: { currentModelId: modelId } }),
      prompt: async (sessionId: string) => {
        handlers.onUpdate?.(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: options.promptText ?? "Completed" },
        });
        return { stopReason: "end_turn" };
      },
      rebindHandlers: (next: Record<string, any>) => Object.assign(handlers, next),
      dispose: async () => {
        if (proc.isClosed) return;
        proc.isClosed = true;
        handlers.onExit?.(0, null, "");
      },
      ...custom,
    });
    options.decorate?.(proc, context);
    procs.push(proc);
    procOptionsList.push(procOptions);
    return proc;
  };
  return { procs, procOptions: procOptionsList, createProc };
}

export function makeStubAcpProc(overrides: Record<string, any> = {}) {
  const proc: Record<string, any> = {
    alive: true,
    isClosed: false,
    supportsCloseSession: () => false,
    initialize: async () => ({ agentInfo: { version: "1.6.0" } }),
    authenticateIfConfigured: async () => false,
    withAuthRetry: async <T,>(fn: () => Promise<T>) => await fn(),
    setModel: async () => ({}),
    setConfigOption: async () => ({ configOptions: [] }),
    notifyCancel: () => {},
    closeSession: async () => {},
    rebindHandlers: () => {},
    setMcpServers: () => {},
    stop: async () => {},
    dispose: async () => {
      proc.isClosed = true;
      proc.alive = false;
    },
    prompt: async () => ({ stopReason: "end_turn" }),
    ...overrides,
  };
  return proc;
}

export interface FakeSubagentBrokerOptions {
  readonly owned?: Iterable<string>;
  readonly active?: Set<string>;
  readonly readOnly?: Iterable<string>;
  readonly suppressed?: Set<string>;
  readonly reasons?: Map<string, string | undefined>;
  readonly settled?: Set<string>;
  readonly pending?: Map<string, ReadonlyArray<{ readonly sessionID: string; readonly agent: string; readonly description: string }>>;
  readonly enabled?: boolean;
  readonly extra?: Record<string, any>;
}

export function makeFakeSubagentBroker(options: FakeSubagentBrokerOptions = {}) {
  const owned = new Set(options.owned ?? []);
  const active = options.active ?? new Set<string>();
  const settled = options.settled ?? new Set<string>();
  const readOnly = new Set(options.readOnly ?? []);
  const pendingBySession = new Map<string, ReadonlyArray<{ readonly sessionID: string; readonly agent: string; readonly description: string }>>(options.pending ?? []);
  let onParentRunsDrained: ((parentID: string) => void) | undefined;
  const ownsChildSession = (_parentID: string, childID: string) => owned.has(childID);
  const activeOther = (exclude: readonly string[]) => [...active].filter((id) => !exclude.includes(id));
  return {
    isEnabled: options.enabled ?? true,
    ownsChildSession,
    isChildSession: (childID: string) => owned.has(childID),
    isReadOnlyChildSession: (childID: string) => readOnly.has(childID),
    hasActiveRuns: (parentID: string) => (pendingBySession.get(parentID)?.length ?? 0) > 0 || active.size > 0,
    hasOtherActiveRuns: (_parentID: string, exclude: readonly string[]) => activeOther(exclude).length > 0,
    countOtherActiveRuns: (_parentID: string, exclude: readonly string[]) => activeOther(exclude).length,
    consumeSettledChildIds: (ids?: readonly string[]) => {
      if (!ids) return new Set<string>();
      const hit = new Set<string>();
      for (const id of ids) if (settled.delete(id)) hit.add(id);
      return hit;
    },
    cancelledNoticeSuppressionReason: (childID: string) =>
      options.reasons ? options.reasons.get(childID) : options.suppressed?.has(childID) ? "cancelled" : undefined,
    findPendingParentSubagentWork: async (parentID: string) => pendingBySession.get(parentID) ?? [],
    reconcileActiveRuns: async () => {},
    listActiveRuns: (parentID: string) => pendingBySession.get(parentID) ?? [],
    listOtherActiveRuns: (_parentID: string, exclude: readonly string[]) =>
      activeOther(exclude).map((id) => ({ sessionID: id, agent: "explore", description: id })),
    setOnParentRunsDrained(callback?: (parentID: string) => void) {
      onParentRunsDrained = callback;
    },
    setPending(parentID: string, items: ReadonlyArray<{ readonly sessionID: string; readonly agent: string; readonly description: string }>) {
      if (items.length === 0) pendingBySession.delete(parentID);
      else pendingBySession.set(parentID, items);
    },
    triggerDrain(parentID: string) {
      onParentRunsDrained?.(parentID);
    },
    buildMcpServer: async () => undefined,
    revokeSession: async () => {},
    getStatusInfo: () => undefined,
    dispose: async () => {},
    ...(options.extra ?? {}),
  };
}

export function installFakeTurnController(
  turn: Record<string, any>,
  options: { readonly onEnqueue?: (part: any) => void; readonly enqueue?: (part: any) => void; readonly error?: (err: unknown) => void; readonly close?: () => void } = {},
) {
  const enqueued: any[] = [];
  const errors: unknown[] = [];
  let closed = false;
  let closeCalls = 0;
  const controller = {
    enqueue(part: any) {
      enqueued.push(part);
      options.onEnqueue?.(part);
      options.enqueue?.(part);
    },
    error(err: unknown) {
      errors.push(err);
      options.error?.(err);
    },
    close() {
      closed = true;
      closeCalls += 1;
      options.close?.();
    },
  };
  turn.controller = controller;
  return {
    enqueued,
    errors,
    controller,
    get closed() {
      return closed;
    },
    get closeCalls() {
      return closeCalls;
    },
  };
}

export interface StreamTurnOptions {
  readonly prompt?: unknown;
  readonly agent?: string;
  readonly variant?: string;
  readonly kind?: string;
  readonly providerOptions?: Record<string, unknown>;
}

export async function streamTurn(
  model: { doStream: (input: never) => Promise<{ stream: ReadableStream<any> }> },
  sessionID: string,
  options: StreamTurnOptions = {},
) {
  const headers: Record<string, string> = {
    "x-opencode-session-id": sessionID,
    "x-opencode-request-kind": options.kind ?? "primary",
    "x-opencode-agent": options.agent ?? "build",
    ...(options.variant ? { "x-opencode-variant": options.variant } : {}),
  };
  const input: Record<string, unknown> = {
    prompt: options.prompt ?? [{ role: "user", content: [{ type: "text", text: "Run the turn context test" }] }],
    headers,
  };
  if (options.providerOptions) input.providerOptions = options.providerOptions;
  const { stream } = await model.doStream(input as never);
  return drainStream(stream);
}

export interface CompleteSteerPivotToolOptions {
  readonly name?: string;
  readonly title?: string;
  readonly rawInput?: Record<string, unknown>;
  readonly rawOutput?: string;
  readonly status?: string;
}

export function completeSteerPivotTool(
  bridge: AgySessionBridge,
  session: unknown,
  toolCallId = "tc_steer_pivot",
  options: CompleteSteerPivotToolOptions = {},
): void {
  const handler = bridge as unknown as { handleAcpUpdate(target: unknown, update: Record<string, unknown>): void };
  handler.handleAcpUpdate(session, {
    sessionUpdate: "tool_call",
    toolCallId,
    name: options.name ?? "read",
    title: options.title ?? "Read README.md",
    rawInput: options.rawInput ?? { path: "README.md" },
  });
  handler.handleAcpUpdate(session, {
    sessionUpdate: "tool_call_update",
    toolCallId,
    status: options.status ?? "completed",
    rawOutput: options.rawOutput ?? "tool done",
  });
}

export interface MockEventQueue {
  push(event: any): void;
  close(): void;
  subscribe(options?: { readonly signal?: AbortSignal }): AsyncIterable<any>;
}

function createMockEventQueue(): MockEventQueue {
  const queued: any[] = [];
  const waiters = new Set<() => void>();
  let closed = false;
  const wake = () => {
    for (const resolve of [...waiters]) resolve();
    waiters.clear();
  };
  return {
    push(event: any) {
      queued.push(event);
      wake();
    },
    close() {
      closed = true;
      wake();
    },
    subscribe({ signal }: { readonly signal?: AbortSignal } = {}) {
      const onAbort = () => {
        closed = true;
        wake();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      return {
        async *[Symbol.asyncIterator]() {
          while (!closed && !signal?.aborted) {
            if (queued.length > 0) {
              yield queued.shift();
              continue;
            }
            await new Promise<void>((resolve) => {
              waiters.add(resolve);
              if (closed || signal?.aborted) wake();
            });
          }
        },
      };
    },
  };
}

export interface EventQueuePluginOptions {
  readonly directory: string;
  readonly storage?: ReloadTestStorage;
  readonly projectID?: string;
  readonly eventQueue?: MockEventQueue;
  readonly sessionsById?: Record<string, unknown>;
  readonly sessionGet?: (input: { readonly sessionID: string }) => unknown | Promise<unknown>;
  readonly settings?: Record<string, unknown>;
  readonly onForkHookRegister?: () => void | Promise<void>;
  readonly ctx?: Record<string, unknown>;
}

export interface EventQueuePluginHandle {
  readonly directory: string;
  readonly storage: ReloadTestStorage;
  readonly eventQueue: MockEventQueue;
  readonly sessionHooks: Map<string, Array<(input: any) => any>>;
  readonly ctx: Record<string, any>;
  readonly bridge: AgySessionBridge | undefined;
  dispose(): Promise<void>;
}

export async function withEventQueuePlugin<T>(
  options: EventQueuePluginOptions,
  fn: (handle: EventQueuePluginHandle) => Promise<T> | T,
): Promise<T> {
  const storage = options.storage ?? createReloadTestStorage();
  if (!storage.data.has(SETTINGS_STORAGE_KEY)) {
    storage.data.set(SETTINGS_STORAGE_KEY, {
      codeMode: { enabled: false },
      skills: false,
      worktrees: false,
      quotaBridge: { enabled: false },
      ...(options.settings ?? {}),
    });
  }
  storage.data.set(SETTINGS_MIGRATED_STORAGE_KEY, { migratedAt: 0, version: 1 });
  const eventQueue = options.eventQueue ?? createMockEventQueue();
  const sessionHooks = new Map<string, Array<(input: any) => any>>();
  const getSession = options.sessionGet
    ? options.sessionGet
    : options.sessionsById
      ? (input: { readonly sessionID: string }) => options.sessionsById![input.sessionID]
      : (input: { readonly sessionID: string }) => ({ id: input.sessionID, location: { directory: options.directory } });
  const ctx: Record<string, any> = {
    location: { directory: options.directory, project: { id: options.projectID ?? "proj_test" } },
    options: {},
    storage,
    provider: {
      transform: async (callback: (editor: any) => void) => {
        const providers = new Map<string, any>();
        callback({
          get: (id: string) => providers.get(id),
          add: (entry: any) => providers.set(entry?.info?.id, entry),
          remove: (id: string) => providers.delete(id),
        });
      },
      reload: async () => {},
    },
    aisdk: { hook: async () => ({ dispose: async () => {} }) },
    session: {
      get: async (input: { readonly sessionID: string }) => await getSession(input),
      hook: async (name: string, callback: (input: any) => any) => {
        if (name === "fork" && options.onForkHookRegister) await options.onForkHookRegister();
        const list = sessionHooks.get(name) ?? [];
        list.push(callback);
        sessionHooks.set(name, list);
        return { dispose: async () => {} };
      },
    },
    event: { subscribe: (opts: { readonly signal?: AbortSignal } = {}) => eventQueue.subscribe(opts) },
    agent: { list: async () => ({ data: [] }), get: async () => undefined },
    model: { default: async () => undefined, list: async () => ({ data: [] }) },
    ...(options.ctx ?? {}),
  };
  let bridge: AgySessionBridge | undefined;
  const hydrateSpy = spyOn(AgySessionBridge.prototype, "hydrateCatalog").mockImplementation(async function (this: AgySessionBridge) {
    bridge = this;
  });
  let disposeHook: (() => Promise<void>) | undefined;
  let cleaned = false;
  const dispose = async () => {
    if (cleaned) return;
    cleaned = true;
    hydrateSpy.mockRestore();
    try {
      await disposeHook?.();
    } catch {}
    eventQueue.close();
  };
  const handle: EventQueuePluginHandle = {
    directory: options.directory,
    storage,
    eventQueue,
    sessionHooks,
    ctx,
    get bridge() {
      return bridge;
    },
    dispose,
  };
  try {
    disposeHook = (await plugin.setup(withPluginServices(ctx) as never)) as unknown as (() => Promise<void>) | undefined;
    const result = await fn(handle);
    await dispose();
    return result;
  } catch (error) {
    await dispose();
    throw error;
  }
}

export interface StaleRevivalStats {
  spawnCount: number;
  firstProcPrompts: number;
  secondProcPrompts: number;
  procs: Record<string, any>[];
}

export interface StaleRevivalBridgeOptions {
  readonly projectID?: string;
  readonly storage?: ReloadTestStorage;
  readonly firstModelId?: string;
  readonly revivedModelId?: string;
  readonly revivedText?: string;
  readonly reviveFailure?: string | Error;
  readonly bridgeOptions?: Record<string, unknown>;
  readonly ctx?: Record<string, unknown>;
}

export async function withStaleRevivalBridge<T>(
  prefix: string,
  run: (handle: {
    readonly bridge: AgySessionBridge;
    readonly directory: string;
    readonly storage: ReloadTestStorage;
    readonly stats: StaleRevivalStats;
  }) => Promise<T> | T,
  options: StaleRevivalBridgeOptions = {},
): Promise<T> {
  return await withTempDir(prefix, async (directory) => {
    const storage = options.storage ?? createReloadTestStorage();
    const stats: StaleRevivalStats = { spawnCount: 0, firstProcPrompts: 0, secondProcPrompts: 0, procs: [] };
    const firstModelId = options.firstModelId ?? "gemini-4-pro-high";
    const revivedModelId = options.revivedModelId ?? "gemini-4-neon";
    const failure = options.reviveFailure;
    const revivalError = () => (failure instanceof Error ? failure : new Error(failure));
    const createProc = (procOptions: Record<string, any> = {}) => {
      const index = ++stats.spawnCount;
      let onUpdate = procOptions.onUpdate;
      const proc: Record<string, any> = makeFakeAcpProc({
        rebindHandlers: (next: Record<string, any>) => {
          onUpdate = next?.onUpdate ?? onUpdate;
        },
        newSession: async () => ({
          sessionId: `acp_revive_${index}`,
          models: { currentModelId: index === 1 ? firstModelId : revivedModelId },
        }),
        setConfigOption: async () => {
          if (index > 1 && failure !== undefined) throw revivalError();
          return { configOptions: [] };
        },
        setModel: async () => {
          if (index === 1) {
            proc.isClosed = true;
            return {};
          }
          if (failure !== undefined) throw revivalError();
          return {};
        },
        prompt: async (sessionId: string) => {
          if (index === 1) {
            stats.firstProcPrompts += 1;
            return { stopReason: "end_turn" };
          }
          stats.secondProcPrompts += 1;
          onUpdate?.(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: options.revivedText ?? "revived response" },
          });
          return { stopReason: "end_turn" };
        },
      });
      stats.procs.push(proc);
      return proc;
    };
    const bridge = createHarnessBridge(directory, {
      projectID: options.projectID ?? "proj_stale_revival",
      storage,
      ctx: options.ctx,
      bridgeOptions: {
        resolveBinaryDiagnostic: () => ({ path: "agy", error: null }),
        createProc,
        ...(options.bridgeOptions ?? {}),
      },
    });
    try {
      return await run({ bridge, directory, storage, stats });
    } finally {
      await bridge.disposeAll({ allowHandover: false });
    }
  });
}

export interface PermissionAssertScenarioOptions {
  readonly prefix?: string;
  readonly directory?: string;
  readonly projectID?: string;
  readonly sessionID?: string;
  readonly agent?: string;
  readonly storage?: ReloadTestStorage;
  readonly session?: Record<string, unknown>;
  readonly sessionGet?: (input: any) => unknown | Promise<unknown>;
  readonly ctx?: Record<string, unknown>;
  readonly bridgeOptions?: Record<string, unknown>;
  readonly rejection?: unknown | ((request: any) => unknown);
  readonly onAssert?: (request: any) => void | Promise<void>;
  readonly permissionOptions?: readonly Record<string, unknown>[];
}

export interface PermissionAssertScenario {
  readonly bridge: AgySessionBridge;
  readonly session: any;
  readonly asserted: any[];
  readonly directory: string;
  readonly storage: ReloadTestStorage;
  readonly permissionOptions: readonly Record<string, unknown>[];
  runPermission(toolCall: Record<string, unknown>, options?: readonly Record<string, unknown>[], sessionId?: string): Promise<any>;
}

export async function runPermissionAssertScenario<T>(
  options: PermissionAssertScenarioOptions,
  fn: (scenario: PermissionAssertScenario) => Promise<T> | T,
): Promise<T> {
  const execute = async (directory: string) => {
    const storage = options.storage ?? createReloadTestStorage();
    const asserted: any[] = [];
    const permissionOptions = options.permissionOptions ?? [
      { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
      { optionId: "reject_once", kind: "reject_once", name: "Reject" },
    ];
    const bridge = createHarnessBridge(directory, {
      projectID: options.projectID ?? "proj_permission_assert",
      storage,
      session: options.session ?? { get: options.sessionGet ?? (async () => ({ data: { id: options.sessionID ?? "ses_permission_assert" } })) },
      permission: {
        assert: async (request: any) => {
          asserted.push(request);
          await options.onAssert?.(request);
          const rejection = typeof options.rejection === "function" ? options.rejection(request) : options.rejection;
          if (rejection !== undefined) throw rejection;
        },
        list: async () => [],
        reply: async () => {},
      },
      ctx: options.ctx,
      bridgeOptions: options.bridgeOptions,
    });
    try {
      const sessionID = options.sessionID ?? "ses_permission_assert";
      const session = (bridge as unknown as { getOrCreateSession(id: string): any }).getOrCreateSession(sessionID);
      session.cwd = directory;
      session.agent = options.agent ?? "build";
      const runPermission = async (
        toolCall: Record<string, unknown>,
        permissionOptionsOverride: readonly Record<string, unknown>[] = permissionOptions,
        acpSessionId = `acp-${sessionID}`,
      ) => {
        const handler = bridge as unknown as { handlePermissionRequest(target: unknown, input: Record<string, unknown>): Promise<any> };
        return await handler.handlePermissionRequest(session, {
          sessionId: acpSessionId,
          options: [...permissionOptionsOverride],
          toolCall,
        });
      };
      return await fn({ bridge, session, asserted, directory, storage, permissionOptions, runPermission });
    } finally {
      await bridge.disposeAll({ allowHandover: false });
    }
  };
  return options.directory ? await execute(options.directory) : await withTempDir(options.prefix ?? "agy-perm-assert-", execute);
}

export function runToolResultScenario(
  bridge: AgySessionBridge,
  sessionID: string,
  updates: readonly Record<string, unknown>[],
  options: { readonly turnPatch?: Record<string, unknown>; readonly keepActiveTurn?: boolean } = {},
): { readonly parts: any[]; readonly session: any } {
  const session = (bridge as unknown as { getOrCreateSession(id: string): any }).getOrCreateSession(sessionID);
  const parts: any[] = [];
  session.activeTurn = makeTestActiveTurn({
    modelID: "gemini-4-neon",
    controller: { enqueue: (part: any) => parts.push(part), close: () => {} },
    codeModeExecutions: new Map(),
    ...(options.turnPatch ?? {}),
  });
  const handler = bridge as unknown as { handleAcpUpdate(target: unknown, update: Record<string, unknown>): void };
  for (const update of updates) handler.handleAcpUpdate(session, update);
  if (!options.keepActiveTurn) session.activeTurn = undefined;
  return { parts, session };
}

export interface NativeRuleFixture {
  readonly root: string;
  readonly repoRoot: string;
  readonly homeDir: string;
  readonly rootAgents: string;
  writeRule(relativePath: string, body: string): string;
  instructionsFrom(filePath: string, body?: string): { readonly key: "core/instructions"; readonly text: string };
  system(entries: ReadonlyArray<Record<string, unknown>>, baseText?: string): any[];
}

export function createNativeRuleFixture(
  root: string,
  options: { readonly rootAgentsPath?: string; readonly rootAgentsBody?: string } = {},
): NativeRuleFixture {
  const repoRoot = path.join(root, "repo");
  const homeDir = path.join(root, "home");
  fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  const rootAgents = path.join(repoRoot, options.rootAgentsPath ?? "AGENTS.md");
  if (options.rootAgentsBody !== undefined) {
    fs.mkdirSync(path.dirname(rootAgents), { recursive: true });
    fs.writeFileSync(rootAgents, options.rootAgentsBody, "utf8");
  }
  const writeRule = (relativePath: string, body: string): string => {
    const filePath = path.isAbsolute(relativePath) ? relativePath : path.join(repoRoot, relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, body, "utf8");
    return filePath;
  };
  const instructionsFrom = (filePath: string, body?: string) => ({
    key: "core/instructions" as const,
    text: `Instructions from: ${filePath}\n${body ?? fs.readFileSync(filePath, "utf8")}`,
  });
  const system = (entries: ReadonlyArray<Record<string, unknown>>, baseText = "base") => [
    { text: baseText },
    { metadata: { experimental: { instructions: entries } } },
  ];
  return { root, repoRoot, homeDir, rootAgents, writeRule, instructionsFrom, system };
}
