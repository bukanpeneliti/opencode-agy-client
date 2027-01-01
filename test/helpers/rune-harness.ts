import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const helpersDir = path.dirname(fileURLToPath(import.meta.url));
const runeDir = path.resolve(helpersDir, "../..", "src", "rune");
const runeInitPath = path.join(runeDir, "init.js");
const runeHelpersPath = path.join(runeDir, "helpers.js");
const runeRequire = createRequire(import.meta.url);

export const RUNE_NOW = 1_700_000_000_000;
export const RUNE_PROVIDER_ID = "agy-client";

interface RuneTaskHandle {
  kind: "spawn" | "delay";
  seconds?: number;
  run?: () => void;
  cancelled: boolean;
  fired: boolean;
  auto?: boolean;
  cancel(): void;
}

export interface RuneHarnessOptions {
  confirmResult?: boolean;
  pluginList?: any[];
  pluginListResult?: { ok: boolean; status?: number; json?: any; text?: string; error?: string };
  checkedPluginList?: any[];
  copyThrows?: boolean;
  updateResult?: boolean;
  serverKey?: string;
  hostServices?: boolean;
  models?: any[];
  isLive?: boolean;
  i18nDate?: (ms: number, style: string) => string;
  i18nNumber?: (value: number, format?: any) => string;
  localeId?: string;
  themeId?: string;
  themeDark?: boolean;
  markFirstDelayAuto?: boolean;
  stringifyMemoVersion?: boolean;
  strictRpc?: boolean;
  workspaceDirectory?: string;
}

export function isPollDelayHandle(handle: { readonly kind: string; readonly seconds?: number }): boolean {
  return handle.kind === "delay" && typeof handle.seconds === "number" && Number.isInteger(handle.seconds);
}

export function loadRuneHelpers(): Record<string, any> {
  return runeRequire(runeHelpersPath) as Record<string, any>;
}

const runeHelpers = loadRuneHelpers();

function makeNode(type: string, props: Record<string, any>, children: any[] = []) {
  return { type, props, children };
}

export function collectNodes(node: any): any[] {
  if (node === undefined || node === null || typeof node !== "object") return [];
  const out = [node];
  for (const child of node.children ?? []) out.push(...collectNodes(child));
  return out;
}

export function findByKey(tree: any, key: string) {
  const node = collectNodes(tree).find((candidate) => candidate.props && candidate.props.key === key);
  if (!node) throw new Error(`node with key ${JSON.stringify(key)} not found`);
  return node;
}

export function rpcOutput(output: unknown) {
  return { ok: true, json: { output } };
}

export async function flushMicrotasks(times = 50) {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

function effectiveSettings(patch: Record<string, any> = {}) {
  return {
    tui: { quotaIndicator: "auto", sidebar: true, commands: true, ...(patch.tui ?? {}) },
    gui: { quotaPill: "auto", commands: true, ...(patch.gui ?? {}) },
    updates: { autoCheck: true, ...(patch.updates ?? {}) },
    codeMode: { enabled: true, mcpAllow: [], mcpDeny: [], mcpAllowlistOnly: false, ...(patch.codeMode ?? {}) },
    skills: patch.skills ?? true,
    worktrees: patch.worktrees ?? true,
    quotaBridge: { enabled: true, port: 0, ...(patch.quotaBridge ?? {}) },
    authMethod: patch.authMethod ?? "",
    mcpForward: { enabled: false, allow: [], deny: [], ...(patch.mcpForward ?? {}) },
  };
}

export function settingsPayload(options: Record<string, any> = {}, now = RUNE_NOW) {
  const payload: Record<string, any> = {
    effective: effectiveSettings(options.effective),
    overrides: options.overrides ?? {},
    quotaBridgeToken: options.quotaBridgeToken ?? { configured: false, source: "none", readOnly: false },
    quotaBridgePort: options.quotaBridgePort ?? { port: 0, source: "default", readOnly: false },
    availableMcpServers: options.availableMcpServers ?? [],
    updatedAt: options.updatedAt ?? now,
  };
  if (options.legacyOptionsNotice !== undefined) payload.legacyOptionsNotice = options.legacyOptionsNotice;
  if (options.duplicateConnectionsNotice !== undefined) payload.duplicateConnectionsNotice = options.duplicateConnectionsNotice;
  if (options.requiresRefresh !== undefined) payload.requiresRefresh = options.requiresRefresh;
  if (options.changedKeys !== undefined) payload.changedKeys = options.changedKeys;
  return payload;
}

export function createRuneHarness(options: RuneHarnessOptions = {}) {
  const confirmResult = options.confirmResult !== false;
  const workspaceDirectory = options.workspaceDirectory ?? "C:\\ws";
  const rpcCalls: { rpcId: string; method: string; input: any; options: any }[] = [];
  const rpcHandlers = new Map<string, (input: any, options: any) => Promise<any>>();
  const strictRpc = options.strictRpc !== false;
  rpcHandlers.set("reset", async () => rpcOutput({}));
  const toasts: { level: string; args: any[] }[] = [];
  const toastShows: { spec: any; dismissed: boolean; Dismiss(): void }[] = [];
  const dialogOpens: { id: string; data: any }[] = [];
  const confirmCalls: any[] = [];
  const copied: string[] = [];
  const listeners = new Map<string, Set<Function>>();
  const disconnected: string[] = [];
  const settingsPages: any[] = [];
  const composerPills: any[] = [];
  const titlebarItems: any[] = [];
  const titlebarContributions: { refreshCount: number; Refresh(): void }[] = [];
  const popoverCloses: string[] = [];
  const commands: any[] = [];
  const dialogs: any[] = [];
  const signals: { fireCount: number; versionReads: number }[] = [];
  const taskHandles: RuneTaskHandle[] = [];
  const taskWaits: number[] = [];
  const taskErrors: unknown[] = [];
  let settledTaskSpawns = 0;
  const memoCache = new Map<string, { version: unknown; value: unknown }>();
  const storeApis = new Map<string, { Get(): any; Set(next: any): void }>();
  const storeMemories = new Map<string, { Get(): any; Set(next: any): void }>();
  const storeMemorySetCounts = new Map<string, number>();
  const hostDisconnects: Array<() => void> = [];
  const requestCalls: { method: string; path: string; body: any; options: any }[] = [];
  const memoCalls: { key: string; version: string }[] = [];
  const sessions: { routed: any; byId: Map<string, any> } = { routed: undefined, byId: new Map() };
  const serverState: { current: string; changedHandler: (() => void) | undefined } = {
    current: options.serverKey ?? "",
    changedHandler: undefined,
  };
  let disposingHandler: (() => void) | undefined;
  let disposedFlag = false;
  const modelBadgesCalls: any[][] = [];
  const notifications: any[] = [];
  const i18nDateCalls: { ms: number; style: string }[] = [];
  const i18nNumberCalls: { value: number; format: any }[] = [];
  const waitResolvers: Array<() => void> = [];
  let serverLive = options.isLive !== false;
  let nowMs = RUNE_NOW;
  let modelList: any[] = options.models ?? [
    { providerId: RUNE_PROVIDER_ID, modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro", free: false, paid: false },
    { providerId: "opencode", modelId: "gpt-5", name: "GPT-5", free: false, paid: false },
  ];
  let modelListCalls = 0;
  let modelsChangedHandler: (() => void) | undefined;
  let visibilityHandler: ((visible: boolean) => void) | undefined;
  let composerPickerHandler: ((kind: string) => void) | undefined;
  let localeId = options.localeId ?? "en";
  let themeId = options.themeId ?? "default";
  let themeDark = options.themeDark === true;

  function addListener(type: string, handler: Function) {
    let set = listeners.get(type);
    if (!set) {
      set = new Set();
      listeners.set(type, set);
    }
    set.add(handler);
    return () => {
      set!.delete(handler);
    };
  }

  function emitListeners(type: string, ...args: any[]) {
    for (const handler of [...(listeners.get(type) ?? [])]) handler(...args);
  }

  function trackHostConnection(name: string, remove: () => void) {
    let active = true;
    const close = (record: boolean) => {
      if (!active) return;
      active = false;
      remove();
      if (record) disconnected.push(name);
    };
    hostDisconnects.push(() => close(false));
    return { Disconnect: () => close(true) };
  }

  function createSignal() {
    const signal = {
      fireCount: 0,
      versionReads: 0,
      Fire() {
        signal.fireCount += 1;
      },
      Version() {
        signal.versionReads += 1;
        return signal.fireCount;
      },
    };
    signals.push(signal);
    return signal;
  }

  function createEditor(initial: string) {
    let text = initial;
    let version = 0;
    return {
      SetText(next: string) {
        text = next;
        version += 1;
      },
      Text() {
        return text;
      },
      Version() {
        return version;
      },
      Focused() {
        return false;
      },
    };
  }

  function createTaskHandle(kind: RuneTaskHandle["kind"], fields: { seconds?: number; run?: () => void } = {}): RuneTaskHandle {
    const handle: RuneTaskHandle = {
      kind,
      ...fields,
      cancelled: false,
      fired: false,
      cancel() {
        handle.cancelled = true;
      },
    };
    taskHandles.push(handle);
    return handle;
  }

  const task = {
    spawn(run: () => Promise<void>) {
      const handle = createTaskHandle("spawn");
      void Promise.resolve()
        .then(run)
        .catch((error) => {
          taskErrors.push(error);
        })
        .then(() => {
          settledTaskSpawns += 1;
        });
      return handle;
    },
    wait(seconds: number) {
      taskWaits.push(seconds);
      return new Promise<void>((resolve) => {
        waitResolvers.push(resolve);
      });
    },
    delay(seconds: number, callback: () => void) {
      return createTaskHandle("delay", { seconds, run: callback });
    },
  };

  function mapSlot(store: Map<string, { Get(): any; Set(next: any): void }>, name: string, init: () => any, onSet?: () => void) {
    if (!store.has(name)) {
      let value = init();
      store.set(name, {
        Get: () => value,
        Set: (next: any) => {
          onSet?.();
          value = next;
        },
      });
    }
    return store.get(name);
  }

  const toastLevel = (level: string) => (...args: any[]) => { toasts.push({ level, args }); };

  const services: Record<string, any> = {
    Sessions: {
      Routed() {
        return sessions.routed;
      },
      Get(id: string) {
        return sessions.byId.get(id);
      },
      RoutedChanged: {
        Connect(handler: () => void) {
          const remove = addListener("routed-changed", handler);
          return trackHostConnection("routed-changed", remove);
        },
      },
      Changed: {
        Connect(handler: (updated: any) => void) {
          const remove = addListener("session-changed", handler);
          return trackHostConnection("session-changed", remove);
        },
      },
    },
    Server: {
      IsLive() {
        return serverLive;
      },
      async RpcAsync(rpcId: string, method: string, input: any, opts: any) {
        rpcCalls.push({ rpcId, method, input, options: opts });
        const handler = rpcHandlers.get(method);
        if (!handler) {
          if (strictRpc) throw new Error(`Rune harness has no handler for RPC method "${method}"`);
          return rpcOutput({});
        }
        return await handler(input, opts);
      },
      async RequestAsync(method: string, reqPath: string, body: any, opts: any) {
        requestCalls.push({ method, path: reqPath, body, options: opts });
        const location = { directory: workspaceDirectory };
        if (method === "POST" && reqPath.startsWith("/api/plugin/check")) {
          return { ok: true, json: { location, data: options.checkedPluginList ?? [] } };
        }
        if (method === "POST" && reqPath.startsWith("/api/plugin/update")) {
          return options.updateResult === false
            ? { ok: false, status: 500, json: {}, error: "" }
            : { ok: true, json: { location } };
        }
        if (method === "GET" && reqPath.startsWith("/api/plugin")) {
          return options.pluginListResult ?? { ok: true, json: { location, data: options.pluginList ?? [] } };
        }
        throw new Error(`unexpected RequestAsync ${method} ${reqPath}`);
      },
      OnEvent(eventName: string) {
        return {
          Connect(handler: (event: any) => void) {
            const remove = addListener(eventName, handler);
            return {
              Disconnect() {
                remove();
                disconnected.push(eventName);
              },
            };
          },
        };
      },
      Connected: {
        Connect(handler: (connected: boolean) => void) {
          const remove = addListener("connected", handler);
          return trackHostConnection("connected", remove);
        },
      },
    },
    Store: {
      Value(name: string, defaults: any) {
        return mapSlot(storeApis, name, () => ({ ...defaults }));
      },
      Memory(name: string, defaults: any) {
        const init = () => (defaults && typeof defaults === "object" ? structuredClone(defaults) : defaults);
        return mapSlot(storeMemories, name, init, () => storeMemorySetCounts.set(name, (storeMemorySetCounts.get(name) ?? 0) + 1));
      },
    },
    Toast: {
      Success: toastLevel("success"),
      Error: toastLevel("error"),
      Info: toastLevel("info"),
      Show(spec: any) {
        const handle = {
          spec,
          dismissed: false,
          Dismiss() {
            handle.dismissed = true;
          },
        };
        toastShows.push(handle);
        return handle;
      },
    },
    Dialog: {
      async ConfirmAsync(input: any) {
        confirmCalls.push(input);
        return confirmResult;
      },
      Open(id: string, data: any) {
        dialogOpens.push({ id, data });
      },
      Close() {},
    },
    Popover: {
      Close() {
        popoverCloses.push("closed");
      },
    },
    System: {
      Now() {
        return nowMs;
      },
      UtcOffset() {
        return 0;
      },
      CopyText(text: string) {
        if (options.copyThrows === true) throw new Error("Clipboard unavailable.");
        copied.push(text);
      },
    },
  };

  if (options.serverKey !== undefined) {
    services.Servers = {
      Current() {
        return serverState.current;
      },
      Changed: {
        Connect(handler: () => void) {
          serverState.changedHandler = handler;
          return trackHostConnection("servers-changed", () => {
            if (serverState.changedHandler === handler) serverState.changedHandler = undefined;
          });
        },
      },
    };
  }

  if (options.hostServices === true) {
    services.Models = {
      List() {
        modelListCalls += 1;
        return modelList;
      },
      SetBadges(badges: any[]) {
        modelBadgesCalls.push(badges.map((badge) => ({ ...badge })));
      },
      Changed: {
        Connect(handler: () => void) {
          modelsChangedHandler = handler;
          return trackHostConnection("models-changed", () => {
            if (modelsChangedHandler === handler) modelsChangedHandler = undefined;
          });
        },
      },
    };
    services.App = {
      VisibilityChanged: {
        Connect(handler: (visible: boolean) => void) {
          visibilityHandler = handler;
          return trackHostConnection("app-visibility", () => {
            if (visibilityHandler === handler) visibilityHandler = undefined;
          });
        },
      },
    };
    services.Notifications = {
      Notify(spec: any) {
        notifications.push(spec);
      },
    };
    services.Composer = {
      PickerChanged: {
        Connect(handler: (kind: string) => void) {
          composerPickerHandler = handler;
          return trackHostConnection("composer-picker", () => {
            if (composerPickerHandler === handler) composerPickerHandler = undefined;
          });
        },
      },
    };
    services.Theme = {
      Current() {
        return { id: themeId, name: themeId, scheme: themeDark ? "dark" : "light" };
      },
    };
    services.I18n = {
      Locale() {
        return { id: localeId, tag: localeId, name: localeId, direction: "ltr" };
      },
      Date(ms: number, style: string) {
        i18nDateCalls.push({ ms, style });
        return options.i18nDate ? options.i18nDate(ms, style) : `DATE[${style}]${ms}`;
      },
      Number(value: number, format?: any) {
        i18nNumberCalls.push({ value, format });
        return options.i18nNumber ? options.i18nNumber(value, format) : format?.style === "percent" ? `${Math.round(value * 100)}%` : String(value);
      },
    };
  }

  function assertNoTaskErrors() {
    if (taskErrors.length === 0) return;
    const details = taskErrors
      .map((error) => (error instanceof Error ? error.message : typeof error === "string" ? error : JSON.stringify(error) ?? String(error)))
      .join("; ");
    throw new AggregateError([...taskErrors], `Rune harness task failed (${taskErrors.length}): ${details}`);
  }

  const eachCache = new Map<string, { version: string; node: any }>();
  const simpleNodeTypes = ["switch", "button", "select", "field", "loader", "markdown", "dialogHeader", "code", "divider", "badge", "progressCircle"];
  const ui: Record<string, any> = {
    ...Object.fromEntries(simpleNodeTypes.map((type) => [type, (props: any) => makeNode(type, props)] as const)),
    text: (text: string, props: any = {}) => makeNode("text", { ...props, text }),
    settingsRow: (props: any, child?: any) => makeNode("settingsRow", props, child === undefined ? [] : [child]),
    settingsList: (props: any, rows: any[] = []) => makeNode("settingsList", props, rows),
    col: (props: any, children: any[] = []) => makeNode("col", props, children),
    row: (props: any, children: any[] = []) => makeNode("row", props, children),
    icon: (name: string, props: any = {}) => makeNode("icon", { ...props, name }),
    each: (items: any[], key: (item: any, index: number) => string, version: (item: any, index: number) => string, render: (item: any, index: number) => any) =>
      items.map((item, index) => {
        const cacheKey = String(key(item, index));
        const nextVersion = version(item, index);
        const cached = eachCache.get(cacheKey);
        if (!cached || cached.version !== nextVersion) eachCache.set(cacheKey, { version: nextVersion, node: render(item, index) });
        return eachCache.get(cacheKey)!.node;
      }),
  };

  const getServiceCalls: string[] = [];
  const lazyServiceReads: string[] = [];
  const view = {
    get dark() {
      return themeDark;
    },
    Memo: (key: string, version: string, fn: () => any) => {
      memoCalls.push({ key, version: options.stringifyMemoVersion ? String(version) : version });
      const cached = memoCache.get(key);
      if (cached && cached.version === version) return cached.value;
      const value = fn();
      memoCache.set(key, { version, value });
      return value;
    },
  };

  const lazyServices = new Proxy(services, {
    get(target, prop) {
      if (typeof prop === "string") lazyServiceReads.push(prop);
      return target[prop as string];
    },
  });

  const ctx = {
    services: lazyServices,
    GetService(name: string) {
      getServiceCalls.push(name);
      return services[name];
    },
    CreateSignal: createSignal,
    CreateEditor: createEditor,
    AddSettingsPage(page: any) {
      settingsPages.push(page);
    },
    AddComposerPill(pill: any) {
      composerPills.push(pill);
    },
    AddTitlebarItem(spec: any) {
      titlebarItems.push(spec);
      const contribution = {
        refreshCount: 0,
        Refresh() {
          contribution.refreshCount += 1;
        },
      };
      titlebarContributions.push(contribution);
      return contribution;
    },
    AddCommand(command: any) {
      commands.push(command);
    },
    AddDialog(dialog: any) {
      dialogs.push(dialog);
    },
    Disposing: {
      Connect(handler: () => void) {
        disposingHandler = handler;
        return { Disconnect() {} };
      },
    },
  };

  function boot() {
    memoCache.clear();
    const moduleObject: { exports: any } = { exports: {} };
    const pluginModule = { defineWindow: (setup: (value: any) => void) => ({ setup }) };
    const fakeRequire = (specifier: string) => {
      if (specifier === "@opencode/plugin") return pluginModule;
      if (specifier === "@opencode/ui") return ui;
      if (specifier === "./helpers.js") return runeHelpers;
      throw new Error(`unexpected require(${JSON.stringify(specifier)})`);
    };
    const load = new Function("require", "module", "exports", "task", readFileSync(runeInitPath, "utf8"));
    load(fakeRequire, moduleObject, moduleObject.exports, task);
    const window = moduleObject.exports;
    window.setup(ctx);
    if (options.markFirstDelayAuto) {
      const firstDelay = taskHandles.find((handle) => handle.kind === "delay");
      if (firstDelay) firstDelay.auto = true;
    }
    return window;
  }

  function listenerCounts() {
    let total = 0;
    let rpc = 0;
    let other = 0;
    for (const [type, set] of listeners.entries()) {
      total += set.size;
      if (type.startsWith("rpc.")) rpc += set.size;
      else other += set.size;
    }
    return { total, rpc, other };
  }

  function getMemory(name: string) {
    const api = storeMemories.get(name);
    return api ? api.Get() : undefined;
  }

  return {
    boot,
    view,
    ui,
    rpcCalls,
    rpcHandlers,
    toasts,
    toastShows,
    requestCalls,
    memoCalls,
    dialogOpens,
    confirmCalls,
    copied,
    disconnected,
    settingsPages,
    composerPills,
    titlebarItems,
    titlebarContributions,
    popoverCloses,
    commands,
    dialogs,
    task,
    taskHandles,
    taskWaits,
    taskSpawnsSettled: () => settledTaskSpawns,
    taskErrors,
    assertNoTaskErrors,
    sessions,
    modelBadgesCalls,
    modelListCallCount: () => modelListCalls,
    notifications,
    i18nDateCalls,
    i18nNumberCalls,
    getServiceCalls,
    lazyServiceReads,
    listenerCounts,
    eventSubscriptions: () => [...listeners.entries()].filter(([, set]) => set.size > 0).map(([key]) => key),
    emit(name: string, data: any, serverId?: string) {
      const event = serverId === undefined ? { type: name, data } : { type: name, data, serverId };
      for (const [type, set] of [...listeners.entries()]) {
        if (type === name || (type.endsWith(".") && name.startsWith(type))) {
          for (const handler of [...set]) handler(event);
        }
      }
    },
    switchServer(value: string) {
      serverState.current = value;
      if (serverState.changedHandler) serverState.changedHandler();
    },
    setServerKeyWithoutChanged(value: string) {
      serverState.current = value;
    },
    emitRoutedChanged: () => emitListeners("routed-changed"),
    emitSessionChanged: (session: any) => emitListeners("session-changed", session),
    setConnected: (value: boolean) => emitListeners("connected", value),
    setServerLive(value: boolean) {
      serverLive = value;
    },
    setModels(next: any[]) {
      modelList = next;
    },
    emitModelsChanged() {
      if (modelsChangedHandler) modelsChangedHandler();
    },
    emitVisibility(visible: boolean) {
      if (visibilityHandler) visibilityHandler(visible);
    },
    emitPickerChanged(kind: string) {
      if (composerPickerHandler) composerPickerHandler(kind);
    },
    setNow(next: number) {
      nowMs = next;
    },
    setLocale(next: string) {
      localeId = next;
    },
    setTheme(next: { id?: string; dark?: boolean }) {
      if (next.id !== undefined) themeId = next.id;
      if (next.dark !== undefined) themeDark = next.dark;
    },
    async advancePoll() {
      const poll = taskHandles.find((handle) => isPollDelayHandle(handle) && !handle.cancelled && !handle.fired);
      if (poll) {
        poll.fired = true;
        poll.run?.();
      } else {
        const resolve = waitResolvers.shift();
        if (resolve) resolve();
      }
      await flushMicrotasks(50);
    },
    dispose(includeHostCleanup = true) {
      disposedFlag = true;
      memoCache.clear();
      if (disposingHandler) disposingHandler();
      if (includeHostCleanup) for (const disconnect of hostDisconnects.splice(0)) disconnect();
      assertNoTaskErrors();
    },
    isDisposed() {
      return disposedFlag;
    },
    signalFires() {
      return signals.reduce((total, signal) => total + signal.fireCount, 0);
    },
    versionReads() {
      return signals.reduce((total, signal) => total + signal.versionReads, 0);
    },
    storeValue(name: string) {
      const api = storeApis.get(name);
      return api ? api.Get() : undefined;
    },
    storeMemory: getMemory,
    memoryValue: getMemory,
    storeMemorySets(name: string) {
      return storeMemorySetCounts.get(name) ?? 0;
    },
  };
}

export interface RuneQuotaEntry {
  readonly name: string;
  readonly label: string;
  readonly percentRemaining: number;
  readonly resetTimeIso?: string;
  readonly [key: string]: any;
}

export function quotaEntry(
  name = "gemini-2.5-pro",
  label = name === "gemini-2.5-pro" ? "Gemini 2.5 Pro" : name,
  percentRemaining = 82,
  extra: Record<string, any> = {},
): RuneQuotaEntry {
  return { name, label, percentRemaining, ...extra };
}

export interface BootQuotaHarnessOptions extends RuneHarnessOptions {
  readonly settings?: Record<string, any>;
  readonly quota?: { readonly entries?: readonly RuneQuotaEntry[]; readonly text?: string; readonly updatedAt?: number } | ((harness: RuneHarness) => unknown | Promise<unknown>);
  readonly entries?: readonly RuneQuotaEntry[];
  readonly text?: string;
  readonly routeSession?:
    | boolean
    | string
    | {
        readonly id?: string;
        readonly providerId?: string;
        readonly modelId?: string;
        readonly directory?: string;
      };
  readonly boot?: boolean;
}

export async function bootQuotaHarness(options: BootQuotaHarnessOptions = {}): Promise<RuneHarness> {
  const { settings, quota, entries, text, routeSession = true, boot = true, ...harnessOptions } = options;
  const harness = createRuneHarness(harnessOptions);
  harness.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload(settings ?? {})));
  harness.rpcHandlers.set("quota", async () => {
    if (typeof quota === "function") return rpcOutput(await quota(harness));
    const payload = quota ?? { entries: entries ?? [quotaEntry()], text: text ?? "" };
    return rpcOutput(payload);
  });
  if (routeSession !== false) {
    const route = routeSession === true ? {} : typeof routeSession === "string" ? { id: routeSession } : routeSession;
    const id = route.id ?? "s2";
    const session = {
      id,
      providerId: route.providerId ?? RUNE_PROVIDER_ID,
      modelId: route.modelId ?? "gemini-2.5-pro",
      directory: route.directory ?? "C:\\ws",
    };
    harness.sessions.routed = session;
    harness.sessions.byId.set(id, session);
  }
  if (boot) {
    harness.boot();
    await flushMicrotasks();
  }
  return harness;
}

export type RuneHarness = ReturnType<typeof createRuneHarness>;
