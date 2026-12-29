import { AgySessionBridge } from "../../src/session-bridge.js";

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
