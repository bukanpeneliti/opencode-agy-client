import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, "..");
const runeInitPath = path.join(repoRoot, "src", "rune", "init.js");
const runeRequire = createRequire(import.meta.url);
const helpers = runeRequire("../src/rune/helpers.js") as Record<string, any>;

const NOW = 1_700_000_000_000;
const PROVIDER_ID = "agy-client";
const SESSION_ID = "s2";
const COOLDOWN_MS = 45_000;
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

function rpcOutput(output: unknown) {
  return { ok: true, json: { output } };
}

function makeNode(type: string, props: Record<string, any>, children: any[] = []) {
  return { type, props, children };
}

function collectNodes(node: any): any[] {
  if (node === undefined || node === null || typeof node !== "object") return [];
  const out = [node];
  for (const child of node.children ?? []) out.push(...collectNodes(child));
  return out;
}

function findByKey(tree: any, key: string) {
  const node = collectNodes(tree).find((candidate) => candidate.props && candidate.props.key === key);
  if (!node) throw new Error('node with key ' + JSON.stringify(key) + ' not found');
  return node;
}

async function flushMicrotasks(times = 120) {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

function effectiveSettings(patch: Record<string, any> = {}) {
  return {
    tui: { quotaIndicator: "auto", sidebar: true, commands: true, ...(patch.tui ?? {}) },
    gui: { quotaPill: "auto", commands: true, ...(patch.gui ?? {}) },
    updates: { autoCheck: true, ...(patch.updates ?? {}) },
    codeMode: { enabled: true, mcpAllow: [], mcpDeny: [], ...(patch.codeMode ?? {}) },
    skills: patch.skills ?? true,
    worktrees: patch.worktrees ?? true,
    quotaBridge: { enabled: true, port: 0, ...(patch.quotaBridge ?? {}) },
    authMethod: patch.authMethod ?? "",
    mcpForward: { enabled: false, allow: [], deny: [], ...(patch.mcpForward ?? {}) },
  };
}

function settingsPayload(options: Record<string, any> = {}) {
  const payload: Record<string, any> = {
    effective: effectiveSettings(options.effective),
    overrides: options.overrides ?? {},
    quotaBridgeToken: options.quotaBridgeToken ?? { configured: false, source: "none", readOnly: false },
    quotaBridgePort: options.quotaBridgePort ?? { port: 0, source: "default", readOnly: false },
    availableMcpServers: options.availableMcpServers ?? [],
    updatedAt: options.updatedAt ?? NOW,
  };
  if (options.legacyOptionsNotice !== undefined) payload.legacyOptionsNotice = options.legacyOptionsNotice;
  if (options.requiresRefresh !== undefined) payload.requiresRefresh = options.requiresRefresh;
  if (options.changedKeys !== undefined) payload.changedKeys = options.changedKeys;
  return payload;
}

interface TaskHandle {
  kind: "spawn" | "delay";
  seconds?: number;
  run?: () => void;
  cancelled: boolean;
  fired: boolean;
  auto?: boolean;
  cancel(): void;
}

function createRuneHarness(options: { pluginList?: any[]; checkedPluginList?: any[] } = {}) {
  const rpcCalls: { rpcId: string; method: string; input: any; options: any }[] = [];
  const rpcHandlers = new Map<string, (input: any, options: any) => Promise<any>>();
  const toasts: { level: string; args: any[] }[] = [];
  const toastShows: any[] = [];
  const dialogOpens: { id: string; data: any }[] = [];
  const confirmCalls: any[] = [];
  const copied: string[] = [];
  const disconnected: string[] = [];
  const settingsPages: any[] = [];
  const composerPills: any[] = [];
  const popoverCloses: string[] = [];
  const commands: any[] = [];
  const dialogs: any[] = [];
  const memoCalls: { key: string; version: string }[] = [];
  const signals: { fireCount: number }[] = [];
  const taskHandles: TaskHandle[] = [];
  const taskWaits: number[] = [];
  const storeApis = new Map<string, { Get(): any; Set(next: any): void }>();
  const storeMemories = new Map<string, { Get(): any; Set(next: any): void }>();
  const hostDisconnects: Array<() => void> = [];
  const requestCalls: { method: string; path: string; body: any }[] = [];
  const sessions: { routed: any; byId: Map<string, any> } = { routed: undefined, byId: new Map() };
  const listeners = new Map<string, Set<any>>();
  let disposingHandler: (() => void) | undefined;
  let disposedFlag = false;
  let disposeInvocations = 0;

  function addListener(type: string, handler: any) {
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

  function createSignal() {
    const signal = {
      fireCount: 0,
      Fire() {
        signal.fireCount += 1;
      },
      Version() {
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

  const task = {
    spawn(run: () => Promise<void>) {
      const handle: TaskHandle = {
        kind: "spawn",
        cancelled: false,
        fired: false,
        cancel() {
          handle.cancelled = true;
        },
      };
      taskHandles.push(handle);
      void Promise.resolve()
        .then(run)
        .catch(() => {});
      return handle;
    },
    wait(seconds: number) {
      taskWaits.push(seconds);
      return new Promise(() => {});
    },
    delay(seconds: number, callback: () => void) {
      const handle: TaskHandle = {
        kind: "delay",
        seconds,
        run: callback,
        cancelled: false,
        fired: false,
        cancel() {
          handle.cancelled = true;
        },
      };
      taskHandles.push(handle);
      return handle;
    },
  };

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
          let active = true;
          const disconnect = () => {
            if (!active) return;
            active = false;
            remove();
            disconnected.push("routed-changed");
          };
          hostDisconnects.push(disconnect);
          return { Disconnect: disconnect };
        },
      },
    },
    Server: {
      async RpcAsync(rpcId: string, method: string, input: any, opts: any) {
        rpcCalls.push({ rpcId, method, input, options: opts });
        const handler = rpcHandlers.get(method);
        return handler ? await handler(input, opts) : rpcOutput({});
      },
      async RequestAsync(method: string, reqPath: string, body: any) {
        requestCalls.push({ method, path: reqPath, body });
        const location = { directory: "C:\\\\ws" };
        if (method === "POST" && reqPath.startsWith("/api/plugin/check")) {
          return { ok: true, json: { location, data: options.checkedPluginList ?? [] } };
        }
        if (method === "POST" && reqPath.startsWith("/api/plugin/update")) {
          return { ok: true, json: { location } };
        }
        if (method === "GET" && reqPath.startsWith("/api/plugin")) {
          return { ok: true, json: { location, data: options.pluginList ?? [] } };
        }
        throw new Error("unexpected RequestAsync " + method + " " + reqPath);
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
          let active = true;
          const disconnect = () => {
            if (!active) return;
            active = false;
            remove();
            disconnected.push("connected");
          };
          hostDisconnects.push(disconnect);
          return { Disconnect: disconnect };
        },
      },
    },
    Store: {
      Value(name: string, defaults: any) {
        if (!storeApis.has(name)) {
          let value = { ...defaults };
          storeApis.set(name, {
            Get() {
              return value;
            },
            Set(next: any) {
              value = next;
            },
          });
        }
        return storeApis.get(name);
      },
      Memory(name: string, defaults: any) {
        if (!storeMemories.has(name)) {
          let value = defaults && typeof defaults === "object" ? structuredClone(defaults) : defaults;
          storeMemories.set(name, {
            Get() {
              return value;
            },
            Set(next: any) {
              value = next;
            },
          });
        }
        return storeMemories.get(name);
      },
    },
    Toast: {
      Success(...args: any[]) {
        toasts.push({ level: "success", args });
      },
      Error(...args: any[]) {
        toasts.push({ level: "error", args });
      },
      Info(...args: any[]) {
        toasts.push({ level: "info", args });
      },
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
        return true;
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
        return NOW;
      },
      CopyText(text: string) {
        copied.push(text);
      },
    },
  };

  const ui: Record<string, any> = {
    switch: (props: any) => makeNode("switch", props),
    button: (props: any) => makeNode("button", props),
    select: (props: any) => makeNode("select", props),
    field: (props: any) => makeNode("field", props),
    loader: (props: any) => makeNode("loader", props),
    markdown: (props: any) => makeNode("markdown", props),
    dialogHeader: (props: any) => makeNode("dialogHeader", props),
    text: (text: string, props: any = {}) => makeNode("text", { ...props, text }),
    settingsRow: (props: any, child?: any) => makeNode("settingsRow", props, child === undefined ? [] : [child]),
    settingsList: (props: any, rows: any[] = []) => makeNode("settingsList", props, rows),
    col: (props: any, children: any[] = []) => makeNode("col", props, children),
    row: (props: any, children: any[] = []) => makeNode("row", props, children),
    code: (props: any) => makeNode("code", props),
    icon: (name: string, props: any = {}) => makeNode("icon", { ...props, name }),
    divider: (props: any) => makeNode("divider", props),
    badge: (props: any) => makeNode("badge", props),
    progressCircle: (props: any) => makeNode("progressCircle", props),
    each: (items: any[], _key: (item: any, index: number) => string, _version: (item: any, index: number) => string, render: (item: any, index: number) => any) =>
      items.map((item, index) => render(item, index)),
  };

  const view = {
    dark: false,
    Memo: (key: string, version: string, fn: () => any) => {
      memoCalls.push({ key, version: String(version) });
      return fn();
    },
  };

  const ctx = {
    services,
    GetService(name: string) {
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
    const moduleObject: { exports: any } = { exports: {} };
    const pluginModule = { defineWindow: (setup: (value: any) => void) => ({ setup }) };
    const fakeRequire = (specifier: string) => {
      if (specifier === "@opencode/plugin") return pluginModule;
      if (specifier === "@opencode/ui") return ui;
      if (specifier === "./helpers.js") return helpers;
      throw new Error('unexpected require(' + JSON.stringify(specifier) + ')');
    };
    const load = new Function("require", "module", "exports", "task", readFileSync(runeInitPath, "utf8"));
    load(fakeRequire, moduleObject, moduleObject.exports, task);
    const window = moduleObject.exports;
    window.setup(ctx);
    const firstDelay = taskHandles.find((handle) => handle.kind === "delay");
    if (firstDelay) firstDelay.auto = true;
    return window;
  }

  function emit(name: string, data: any) {
    const event = { type: name, data };
    for (const [type, set] of [...listeners.entries()]) {
      if (type === name || (type.endsWith(".") && name.startsWith(type))) {
        for (const handler of [...set]) handler(event);
      }
    }
  }

  function emitRoutedChanged() {
    for (const handler of [...(listeners.get("routed-changed") ?? [])]) handler();
  }

  function setConnected(value: boolean) {
    for (const handler of [...(listeners.get("connected") ?? [])]) handler(value);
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

  return {
    boot,
    view,
    ui,
    memoCalls,
    rpcCalls,
    rpcHandlers,
    toasts,
    toastShows,
    requestCalls,
    dialogOpens,
    confirmCalls,
    copied,
    disconnected,
    settingsPages,
    composerPills,
    commands,
    dialogs,
    taskHandles,
    taskWaits,
    sessions,
    emit,
    emitRoutedChanged,
    setConnected,
    listenerCounts,
    dispose() {
      disposedFlag = true;
      disposeInvocations += 1;
      if (disposingHandler) disposingHandler();
      for (const disconnect of hostDisconnects.splice(0)) disconnect();
    },
    isDisposed() {
      return disposedFlag;
    },
    storeValue(name: string) {
      const api = storeApis.get(name);
      return api ? api.Get() : undefined;
    },
    memoryValue(name: string) {
      const api = storeMemories.get(name);
      return api ? api.Get() : undefined;
    },
  };
}

type RuneHarness = ReturnType<typeof createRuneHarness>;

interface PendingQuota {
  readonly id: number;
  readonly epoch: number;
  manual?: boolean;
  dialog?: boolean;
  resolve(value: any): void;
  reject(error: any): void;
}

interface RuneApp {
  h: RuneHarness;
  pendingQuota: PendingQuota[];
  nextQuotaRequestId: number;
  backgroundQuotaId: number | null;
  quotaInvalidations: number;
  connectedState: boolean;
  deferredAutoUpdate: boolean;
  updateOutcome: "valid" | "invalid";
  resetOutcome: "valid" | "invalid";
  queue: Promise<void>;
}

interface RuneSnap {
  readonly disposed: boolean;
  readonly pillVisible: boolean;
  readonly pillLabel: string | null;
  readonly pillTone: string | null;
  readonly pillTitle: string | null;
  readonly pillBlocked: "none" | "cooldown" | "tos_disabled";
  readonly pillPercent: number | null;
  readonly pillAlert: string | null;
  readonly backgroundQuotaInFlight: boolean;
  readonly prefsAutoCheck: boolean;
  readonly settingsSwitchChecked: boolean | null;
  readonly lastCheckedAt: number;
  readonly quotaUpdatedAt: number;
  readonly pendingQuotaCount: number;
  readonly quotaRpcCalls: number;
  readonly getSettingsCalls: number;
  readonly updateSettingsCalls: number;
  readonly resetSettingsCalls: number;
  readonly pluginRequestCalls: number;
  readonly activeTaskHandles: number;
  readonly pendingRetryTimers: number;
  readonly pendingAutoTimer: boolean;
  readonly retryScheduledTotal: number;
  readonly rpcEventListeners: number;
  readonly otherListeners: number;
  readonly totalListeners: number;
  readonly toasts: number;
  readonly errorToasts: number;
  readonly toastShows: number;
  readonly confirmCalls: number;
  readonly settingsDesktopMemoVersion: string | null;
  readonly settingsCodeModeMemoVersion: string | null;
  readonly settingsBridgeMemoVersion: string | null;
}

type BlockKind = "none" | "cooldown" | "tos_disabled";
type ErrorKind = "429" | "403" | "network";

type Act =
  | { readonly op: "rpcQuotaReply"; readonly which: "oldest" | "newest"; readonly percent: number }
  | { readonly op: "rpcQuotaError"; readonly which: "oldest" | "newest"; readonly kind: ErrorKind }
  | { readonly op: "sseQuotaUpdated"; readonly percent: number }
  | { readonly op: "sseStateChanged"; readonly blockKind: BlockKind }
  | { readonly op: "sseSettingsChanged"; readonly autoCheck: boolean }
  | { readonly op: "serverConnected"; readonly value: boolean }
  | { readonly op: "routedChanged" }
  | { readonly op: "settingsSave"; readonly valid: boolean }
  | { readonly op: "settingsReset"; readonly valid: boolean }
  | { readonly op: "manualQuotaClick" }
  | { readonly op: "dialogQuotaClick" }
  | { readonly op: "editorToggle" }
  | { readonly op: "autoUpdateTick" }
  | { readonly op: "dispose" };

interface RuneReply {
  readonly op: string;
  readonly before?: RuneSnap;
  readonly after?: RuneSnap;
  readonly skipped?: string;
  readonly requestId?: number;
  readonly percent?: number;
  readonly which?: string;
  readonly errorKind?: string;
  readonly autoFired?: boolean;
  readonly retryFired?: number;
  readonly stale?: boolean;
  readonly beforeConnected?: boolean;
  readonly deferredAutoUpdate?: boolean;
  readonly value?: boolean;
  readonly portInvalidVisible?: boolean;
  readonly editorValue?: string;
  readonly flightManual?: boolean;
  readonly flightDialog?: boolean;
}

function observePill(h: RuneHarness) {
  const pill = h.composerPills[0];
  if (!pill) return { visible: false, label: null, tone: null, title: null, blocked: "none" as const, percent: null, alert: null };
  const capsule = pill.show({ sessionId: SESSION_ID });
  if (!capsule) return { visible: false, label: null, tone: null, title: null, blocked: "none" as const, percent: null, alert: null };
  const label = String(capsule.label ?? "");
  const tone = typeof capsule.tone === "string" ? capsule.tone : null;
  const title = typeof capsule.title === "string" ? capsule.title : null;
  const menu = typeof pill.renderMenu === "function" ? pill.renderMenu(h.view, { sessionId: SESSION_ID }) : null;
  const menuNodes = collectNodes(menu);
  const alertRow = menuNodes.find((node) => node.props && node.props.key === "agy-pill-row-alert");
  const alertTextNode = alertRow ? collectNodes(alertRow).find((node) => node.type === "text" && typeof node.props?.text === "string") : undefined;
  const bucketRow = menuNodes.find((node) => node.props && node.props.key === "agy-pill-row-bucket-0");
  const progressNode = bucketRow ? collectNodes(bucketRow).find((node) => node.type === "progressCircle" && typeof node.props?.percentage === "number") : undefined;
  const badgeNode = alertRow ? collectNodes(alertRow).find((node) => node.type === "badge" && typeof node.props?.text === "string") : undefined;
  const badgeText = typeof badgeNode?.props?.text === "string" ? badgeNode.props.text : "";
  const blocked = badgeText === "ToS" ? "tos_disabled" : badgeText.startsWith("paused") ? "cooldown" : "none";
  return {
    visible: true,
    label,
    tone,
    title,
    blocked: blocked as "none" | "cooldown" | "tos_disabled",
    percent: progressNode ? progressNode.props.percentage : null,
    alert: alertTextNode ? alertTextNode.props.text : null,
  };
}

function settingsSwitchChecked(h: RuneHarness): boolean | null {
  const page = h.settingsPages[0];
  if (!page) return null;
  try {
    const tree = page.render(h.view);
    const node = findByKey(tree, "agy-updates-auto-check-switch");
    return typeof node.props.checked === "boolean" ? node.props.checked : null;
  } catch {
    return null;
  }
}

function snap(app: RuneApp): RuneSnap {
  const h = app.h;
  const pill = observePill(h);
  const prefs = h.storeValue("update-prefs") ?? { autoCheck: true, lastCheckedAt: 0 };
  const counts = {
    quota: h.rpcCalls.filter((c) => c.method === "quota").length,
    getSettings: h.rpcCalls.filter((c) => c.method === "getSettings").length,
    updateSettings: h.rpcCalls.filter((c) => c.method === "updateSettings").length,
    resetSettings: h.rpcCalls.filter((c) => c.method === "resetSettings").length,
  };
  const listeners = h.listenerCounts();
  const delays = h.taskHandles.filter((handle) => handle.kind === "delay");
  const autoHandle = delays.find((handle) => handle.auto === true);
  const retries = delays.filter((handle) => handle.auto !== true && handle.seconds !== 2.5);
  const lastMemoVersion = (key: string) => {
    const calls = h.memoCalls.filter((call: { key: string }) => call.key === key);
    return calls.length > 0 ? calls[calls.length - 1]!.version : null;
  };
  return {
    disposed: h.isDisposed(),
    pillVisible: pill.visible,
    pillLabel: pill.label,
    pillTone: pill.tone,
    pillTitle: pill.title,
    pillBlocked: pill.blocked,
    pillPercent: pill.percent,
    pillAlert: pill.alert,
    backgroundQuotaInFlight: app.backgroundQuotaId !== null,
    prefsAutoCheck: prefs.autoCheck !== false,
    settingsSwitchChecked: settingsSwitchChecked(h),
    lastCheckedAt: typeof prefs.lastCheckedAt === "number" ? prefs.lastCheckedAt : 0,
    quotaUpdatedAt: typeof h.memoryValue("agy-quota-state-v1")?.quotaUpdatedAt === "number" ? h.memoryValue("agy-quota-state-v1").quotaUpdatedAt : 0,
    pendingQuotaCount: app.pendingQuota.length,
    quotaRpcCalls: counts.quota,
    getSettingsCalls: counts.getSettings,
    updateSettingsCalls: counts.updateSettings,
    resetSettingsCalls: counts.resetSettings,
    pluginRequestCalls: h.requestCalls.length,
    activeTaskHandles: h.taskHandles.filter((handle) => !handle.cancelled && !handle.fired).length,
    pendingRetryTimers: retries.filter((handle) => !handle.cancelled && !handle.fired).length,
    pendingAutoTimer: Boolean(autoHandle && !autoHandle.cancelled && !autoHandle.fired),
    retryScheduledTotal: retries.length,
    rpcEventListeners: listeners.rpc,
    otherListeners: listeners.other,
    totalListeners: listeners.total,
    toasts: h.toasts.length,
    errorToasts: h.toasts.filter((toast) => toast.level === "error").length,
    toastShows: h.toastShows.length,
    confirmCalls: h.confirmCalls.length,
    settingsDesktopMemoVersion: lastMemoVersion("agy-settings-desktop-tui-section"),
    settingsCodeModeMemoVersion: lastMemoVersion("agy-settings-code-mode-section"),
    settingsBridgeMemoVersion: lastMemoVersion("agy-settings-quota-bridge-section"),
  };
}

function enqueue<T>(app: RuneApp, fn: () => Promise<T>): Promise<T> {
  const next = app.queue.then(fn, fn);
  app.queue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function quotaErrorPayload(kind: ErrorKind) {
  if (kind === "429") {
    return {
      type: "quota_failed",
      message: "RESOURCE_EXHAUSTED (code 429): cooldown",
      data: { kind: "cooldown", untilMs: NOW + COOLDOWN_MS, message: "Antigravity cooldown active." },
    };
  }
  if (kind === "403") {
    return {
      type: "quota_failed",
      message: "Terms of Service violation (code 403)",
      data: { kind: "tos_disabled", message: "Antigravity access is disabled on this account for a Terms of Service violation." },
    };
  }
  return { type: "rpc.plugin", message: "RPC is unavailable: agy-client" };
}

const runeHost = host<RuneApp, Act, RuneReply, RuneSnap>({
  async open() {
    const h = createRuneHarness({
      pluginList: [{ id: "opencode-agy-client", source: { type: "package", target: "opencode-agy-client" } }],
      checkedPluginList: [
        {
          id: "opencode-agy-client",
          source: { type: "package", target: "opencode-agy-client", version: "9.9.9", outdated: true },
        },
      ],
    });
    h.sessions.routed = { id: SESSION_ID, providerId: PROVIDER_ID, modelId: "gemini-2.5-pro", directory: "C:\\\\ws" };
    h.sessions.byId.set(SESSION_ID, h.sessions.routed);
    const app: RuneApp = {
      h,
      pendingQuota: [],
      nextQuotaRequestId: 0,
      backgroundQuotaId: null,
      quotaInvalidations: 0,
      connectedState: true,
      deferredAutoUpdate: false,
      updateOutcome: "valid",
      resetOutcome: "valid",
      queue: Promise.resolve(),
    };
    h.rpcHandlers.set("getSettings", async () => rpcOutput(settingsPayload()));
    h.rpcHandlers.set("quota", () =>
      new Promise((resolve, reject) => {
        app.pendingQuota.push({ id: ++app.nextQuotaRequestId, epoch: app.quotaInvalidations, resolve, reject });
      }),
    );
    h.rpcHandlers.set("updateSettings", async (input: any) => {
      if (app.updateOutcome === "invalid") {
        throw { type: "settings_error", data: { code: "storage_failed", message: "Settings storage is unavailable." } };
      }
      const autoCheck = input && input.updates && typeof input.updates.autoCheck === "boolean" ? input.updates.autoCheck : true;
      return rpcOutput(settingsPayload({ effective: { updates: { autoCheck } }, overrides: { updates: { autoCheck } } }));
    });
    h.rpcHandlers.set("resetSettings", async () => {
      if (app.resetOutcome === "invalid") {
        throw { type: "settings_error", data: { code: "storage_failed", message: "Settings storage is unavailable." } };
      }
      return rpcOutput(settingsPayload({ effective: { updates: { autoCheck: true } }, overrides: {} }));
    });
    h.boot();
    await flushMicrotasks(140);
    if (app.pendingQuota.length > 0) {
      app.backgroundQuotaId = app.pendingQuota[app.pendingQuota.length - 1]!.id;
    }
    return app;
  },
  act(app, action): Promise<RuneReply> {
    return enqueue(app, async () => {
      const op = action.op;
      const before = snap(app);

      if (action.op === "dispose") {
        app.quotaInvalidations += 1;
        app.backgroundQuotaId = null;
        app.h.dispose();
        const after = snap(app);
        assert(after.disposed === true, "dispose-marks-disposed", "harness disposed flag not set");
        return { op, before, after };
      }

      if (before.disposed) {
        if (action.op === "sseQuotaUpdated") {
          app.h.emit("rpc.agy-client.quota_updated", {
            entries: [{ name: "gemini", label: "Gemini", percentRemaining: action.percent }],
            text: "Gemini " + action.percent + "%",
            updatedAt: NOW,
          });
          await flushMicrotasks(20);
          return { op, before, after: snap(app) };
        }
        if (action.op === "sseStateChanged") {
          const block =
            action.blockKind === "cooldown"
              ? { kind: "cooldown", untilMs: NOW + COOLDOWN_MS, message: "Antigravity cooldown active." }
              : action.blockKind === "tos_disabled"
                ? { kind: "tos_disabled", message: "Antigravity access is disabled on this account for a Terms of Service violation." }
                : { kind: "none" };
          app.h.emit("rpc.agy-client.state_changed", block);
          await flushMicrotasks(20);
          return { op, before, after: snap(app) };
        }
        if (action.op === "sseSettingsChanged") {
          app.h.emit("rpc.agy-client.settings_changed", settingsPayload({ effective: { updates: { autoCheck: action.autoCheck } }, changedKeys: ["updates.autoCheck"] }));
          await flushMicrotasks(20);
          return { op, before, after: snap(app) };
        }
        if (action.op === "serverConnected") {
          const beforeConnected = app.connectedState;
          app.connectedState = action.value;
          app.h.setConnected(action.value);
          await flushMicrotasks(20);
          return { op, before, after: snap(app), beforeConnected, value: action.value };
        }
        if (action.op === "routedChanged") {
          app.h.emitRoutedChanged();
          await flushMicrotasks(20);
          return { op, before, after: snap(app) };
        }
        return { op, before, after: before, skipped: "disposed" };
      }

      if (action.op === "rpcQuotaReply") {
        if (app.pendingQuota.length === 0) return { op, before, after: before, skipped: "missing" };
        const idx = action.which === "newest" ? app.pendingQuota.length - 1 : 0;
        const entry = app.pendingQuota.splice(idx, 1)[0]!;
        const requestId = entry.id;
        const stale = entry.id !== app.nextQuotaRequestId || entry.epoch !== app.quotaInvalidations;
        if (entry.id === app.backgroundQuotaId) app.backgroundQuotaId = null;
        entry.resolve(
          rpcOutput({
            entries: [{ name: "gemini", label: "Gemini", percentRemaining: action.percent }],
            text: "Gemini " + action.percent + "%",
          }),
        );
        await flushMicrotasks(140);
        const after = snap(app);
        return { op, before, after, requestId, percent: action.percent, which: action.which, stale };
      }

      if (action.op === "rpcQuotaError") {
        if (app.pendingQuota.length === 0) return { op, before, after: before, skipped: "missing" };
        const idx = action.which === "newest" ? app.pendingQuota.length - 1 : 0;
        const entry = app.pendingQuota.splice(idx, 1)[0]!;
        const stale = entry.id !== app.nextQuotaRequestId || entry.epoch !== app.quotaInvalidations;
        if (entry.id === app.backgroundQuotaId) app.backgroundQuotaId = null;
        entry.reject(quotaErrorPayload(action.kind));
        await flushMicrotasks(140);
        const after = snap(app);
        return { op, before, after, requestId: entry.id, errorKind: action.kind, which: action.which, stale, flightManual: entry.manual === true, flightDialog: entry.dialog === true };
      }

      if (action.op === "sseQuotaUpdated") {
        app.quotaInvalidations += 1;
        app.backgroundQuotaId = null;
        app.h.emit("rpc.agy-client.quota_updated", {
          entries: [{ name: "gemini", label: "Gemini", percentRemaining: action.percent }],
          text: "Gemini " + action.percent + "%",
          updatedAt: NOW,
        });
        await flushMicrotasks(40);
        return { op, before, after: snap(app), percent: action.percent };
      }

      if (action.op === "sseStateChanged") {
        const block =
          action.blockKind === "cooldown"
            ? { kind: "cooldown", untilMs: NOW + COOLDOWN_MS, message: "Antigravity cooldown active." }
            : action.blockKind === "tos_disabled"
              ? { kind: "tos_disabled", message: "Antigravity access is disabled on this account for a Terms of Service violation." }
              : { kind: "none" };
        app.quotaInvalidations += 1;
        app.backgroundQuotaId = null;
        const prevQuotaId = app.nextQuotaRequestId;
        app.h.emit("rpc.agy-client.state_changed", block);
        await flushMicrotasks(140);
        if (app.nextQuotaRequestId > prevQuotaId) {
          app.backgroundQuotaId = app.nextQuotaRequestId;
        }
        return { op, before, after: snap(app) };
      }

      if (action.op === "sseSettingsChanged") {
        app.h.emit(
          "rpc.agy-client.settings_changed",
          settingsPayload({ effective: { updates: { autoCheck: action.autoCheck } }, changedKeys: ["updates.autoCheck"] }),
        );
        await flushMicrotasks(60);
        return { op, before, after: snap(app), value: action.autoCheck };
      }

      if (action.op === "serverConnected") {
        const beforeConnected = app.connectedState;
        const deferredAutoUpdate = app.deferredAutoUpdate;
        const prevQuotaId = app.nextQuotaRequestId;
        app.connectedState = action.value;
        if (!action.value) {
          app.quotaInvalidations += 1;
          app.backgroundQuotaId = null;
        } else if (!beforeConnected) {
          app.backgroundQuotaId = null;
        }
        if (action.value === true && app.deferredAutoUpdate) {
          app.deferredAutoUpdate = false;
        }
        app.h.setConnected(action.value);
        await flushMicrotasks(140);
        if (!beforeConnected && action.value && app.nextQuotaRequestId > prevQuotaId) {
          app.backgroundQuotaId = app.nextQuotaRequestId;
        }
        return { op, before, after: snap(app), beforeConnected, deferredAutoUpdate, value: action.value };
      }

      if (action.op === "routedChanged") {
        const quotaFresh = before.quotaUpdatedAt > 0 && NOW - before.quotaUpdatedAt < 60_000;
        const coalesced = !quotaFresh && before.pillBlocked === "none" && app.backgroundQuotaId !== null;
        if (!quotaFresh && !coalesced) app.quotaInvalidations += 1;
        const prevQuotaId = app.nextQuotaRequestId;
        app.h.emitRoutedChanged();
        await flushMicrotasks(140);
        if (app.nextQuotaRequestId > prevQuotaId) {
          app.backgroundQuotaId = app.nextQuotaRequestId;
        }
        return { op, before, after: snap(app) };
      }

      if (action.op === "settingsSave") {
        app.updateOutcome = action.valid ? "valid" : "invalid";
        const command = app.h.commands.find((candidate) => candidate.id === "update.auto");
        if (command) {
          const result = command.run();
          if (result && typeof result.then === "function") await result;
        }
        await flushMicrotasks(140);
        return { op, before, after: snap(app), value: action.valid };
      }

      if (action.op === "settingsReset") {
        app.resetOutcome = action.valid ? "valid" : "invalid";
        const page = app.h.settingsPages[0];
        if (page) {
          const tree = page.renderActions(app.h.view);
          const button = findByKey(tree, "agy-settings-reset-button");
          button.props.onPress();
        }
        await flushMicrotasks(140);
        return { op, before, after: snap(app), value: action.valid };
      }

      if (action.op === "manualQuotaClick") {
        const pill = app.h.composerPills[0];
        if (!pill) return { op, before, after: before, skipped: "missing" };
        const prevQuotaId = app.nextQuotaRequestId;
        let clicked = false;
        try {
          const menu = pill.renderMenu(app.h.view, { sessionId: SESSION_ID });
          const node = findByKey(menu, "agy-pill-action-quota");
          node.props.onPress();
          clicked = true;
        } catch {
          clicked = false;
        }
        if (!clicked) return { op, before, after: before, skipped: "missing" };
        await flushMicrotasks(140);
        if (app.nextQuotaRequestId > prevQuotaId) {
          app.backgroundQuotaId = app.nextQuotaRequestId;
        }
        const flightId = app.backgroundQuotaId;
        const flightEntry = flightId === null ? undefined : app.pendingQuota.find((entry) => entry.id === flightId);
        if (flightEntry && before.pillBlocked === "none") flightEntry.manual = true;
        return { op, before, after: snap(app) };
      }

      if (action.op === "dialogQuotaClick") {
        const command = app.h.commands.find((candidate) => candidate.id === "quota");
        if (!command) return { op, before, after: before, skipped: "missing" };
        const prevQuotaId = app.nextQuotaRequestId;
        command.run();
        await flushMicrotasks(140);
        if (app.nextQuotaRequestId > prevQuotaId) {
          app.backgroundQuotaId = app.nextQuotaRequestId;
        }
        const flightId = app.backgroundQuotaId;
        const flightEntry = flightId === null ? undefined : app.pendingQuota.find((entry) => entry.id === flightId);
        if (flightEntry && before.pillBlocked === "none") flightEntry.dialog = true;
        return { op, before, after: snap(app) };
      }

      if (action.op === "editorToggle") {
        const page = app.h.settingsPages[0];
        if (!page) return { op, before, after: before, skipped: "missing" };
        let field: any;
        try {
          field = findByKey(page.render(app.h.view), "agy-quota-bridge-port-field");
        } catch {
          return { op, before, after: before, skipped: "missing" };
        }
        const nextValue = field.props.editor.Text() === "70000" ? "8080" : "70000";
        field.props.editor.SetText(nextValue);
        const tree = page.render(app.h.view);
        const texts = collectNodes(tree).filter((node) => node.type === "text").map((node) => node.props.text);
        const portInvalidVisible = texts.includes("Enter a whole number from 1 to 65535, or leave empty for automatic.");
        await flushMicrotasks(20);
        return { op, before, after: snap(app), portInvalidVisible, editorValue: nextValue };
      }

      // autoUpdateTick
      const autoHandle = app.h.taskHandles.find((handle) => handle.kind === "delay" && handle.auto === true);
      const beforeConnected = app.connectedState;
      let autoFired = false;
      if (autoHandle && !autoHandle.cancelled && !autoHandle.fired) {
        autoHandle.fired = true;
        autoFired = true;
        autoHandle.run?.();
      }
      if (
        autoFired &&
        !beforeConnected &&
        before.prefsAutoCheck &&
        !(before.lastCheckedAt > 0 && NOW - before.lastCheckedAt < UPDATE_CHECK_INTERVAL_MS)
      ) {
        app.deferredAutoUpdate = true;
      }
      let retryFired = 0;
      const prevQuotaId = app.nextQuotaRequestId;
      const retryHandles = app.h.taskHandles.filter((handle) => handle.kind === "delay" && handle.auto !== true && handle.seconds !== 2.5);
      for (const handle of retryHandles) {
        if (!handle.cancelled && !handle.fired) {
          handle.fired = true;
          retryFired += 1;
          handle.run?.();
        }
      }
      await flushMicrotasks(180);
      if (retryFired > 0 && app.nextQuotaRequestId > prevQuotaId) {
        app.backgroundQuotaId = app.nextQuotaRequestId;
      }
      return { op, before, after: snap(app), autoFired, retryFired, beforeConnected };
    });
  },
  observe(app): RuneSnap {
    return snap(app);
  },
  async close(app) {
    app.h.dispose();
    app.pendingQuota.length = 0;
  },
});

export default test<Act, Record<string, never>, { rune: typeof runeHost }>({
  id: "rune-runtime",
  maxSteps: 12,
  concurrency: 2,
  cover: {
    "blocked-pill-active": 5,
    "disposed-drained": 5,
  },
  hosts: { rune: runeHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const s = w.snapshots.rune;
    if (s.disposed) {
      return [
        choice<Act>({ op: "dispose" }, 1),
        choice<Act>({ op: "sseQuotaUpdated", percent: 30 }, 2),
        choice<Act>({ op: "sseStateChanged", blockKind: "cooldown" }, 2),
        choice<Act>({ op: "sseSettingsChanged", autoCheck: true }, 1),
        choice<Act>({ op: "serverConnected", value: false }, 1),
        choice<Act>({ op: "serverConnected", value: true }, 1),
        choice<Act>({ op: "routedChanged" }, 2),
        choice<Act>({ op: "manualQuotaClick" }, 1),
        choice<Act>({ op: "dialogQuotaClick" }, 1),
        choice<Act>({ op: "editorToggle" }, 1),
      ];
    }
    const choices: Choice<Act>[] = [
      choice<Act>({ op: "sseQuotaUpdated", percent: 60 }, 2),
      choice<Act>({ op: "sseStateChanged", blockKind: "none" }, 1),
      choice<Act>({ op: "sseStateChanged", blockKind: "cooldown" }, 2),
      choice<Act>({ op: "sseStateChanged", blockKind: "tos_disabled" }, 1),
      choice<Act>({ op: "sseSettingsChanged", autoCheck: true }, 2),
      choice<Act>({ op: "sseSettingsChanged", autoCheck: false }, 2),
      choice<Act>({ op: "serverConnected", value: false }, 2),
      choice<Act>({ op: "serverConnected", value: true }, 2),
      choice<Act>({ op: "routedChanged" }, 3),
      choice<Act>({ op: "settingsSave", valid: true }, 2),
      choice<Act>({ op: "settingsSave", valid: false }, 2),
      choice<Act>({ op: "settingsReset", valid: true }, 1),
      choice<Act>({ op: "settingsReset", valid: false }, 1),
      choice<Act>({ op: "manualQuotaClick" }, 2),
      choice<Act>({ op: "dialogQuotaClick" }, 1),
      choice<Act>({ op: "editorToggle" }, 2),
      choice<Act>({ op: "autoUpdateTick" }, 2),
      choice<Act>({ op: "dispose" }, 2),
    ];
    if (s.pendingQuotaCount > 0) {
      choices.push(
        choice<Act>({ op: "rpcQuotaReply", which: "oldest", percent: 20 }, 3),
        choice<Act>({ op: "rpcQuotaReply", which: "newest", percent: 80 }, 3),
        choice<Act>({ op: "rpcQuotaReply", which: "oldest", percent: 80 }, 2),
        choice<Act>({ op: "rpcQuotaReply", which: "newest", percent: 20 }, 2),
        choice<Act>({ op: "rpcQuotaError", which: "oldest", kind: "429" }, 1),
        choice<Act>({ op: "rpcQuotaError", which: "newest", kind: "403" }, 1),
        choice<Act>({ op: "rpcQuotaError", which: "oldest", kind: "network" }, 2),
        choice<Act>({ op: "rpcQuotaError", which: "newest", kind: "network" }, 2),
      );
    }
    return choices;
  },
  act(w, action) {
    w.hosts.rune.send(action);
  },
  reply(_w, sent, raw) {
    const reply = raw as RuneReply;
    const before = reply.before;
    const after = reply.after;
    if (!before || !after) return;
    const action = sent.action;

    if (reply.skipped === "disposed" || reply.skipped === "missing") {
      assert(JSON.stringify(before) === JSON.stringify(after), "disposed-or-missing-action-is-noop", action.op + " changed state");
      return;
    }

    if (before.disposed && action.op !== "dispose") {
      assert(JSON.stringify(before) === JSON.stringify(after), "disposed-runtime-is-inert", action.op + " changed state after dispose");
      return;
    }

    if (action.op === "rpcQuotaReply") {
      const requestId = reply.requestId!;
      const stale = reply.stale === true;
      if (!after.pillVisible) return;
      if (stale) {
        const unchanged =
          before.pillLabel === after.pillLabel &&
          before.pillPercent === after.pillPercent &&
          before.pillBlocked === after.pillBlocked &&
          before.pillAlert === after.pillAlert;
        assert(
          unchanged,
          "stale-quota-reply-never-overwrites",
          "stale quota reply changed pill state: before=" + JSON.stringify([before.pillLabel, before.pillPercent, before.pillBlocked, before.pillAlert]) +
            " after=" + JSON.stringify([after.pillLabel, after.pillPercent, after.pillBlocked, after.pillAlert]),
        );
      } else {
        assert(
          after.pillPercent === action.percent && after.pillBlocked === "none" && after.pillAlert === null,
          "latest-quota-reply-applies",
          "latest quota request #" + String(requestId) + " expected percent " + String(action.percent) +
            " got " + JSON.stringify([after.pillLabel, after.pillPercent, after.pillBlocked, after.pillAlert]),
        );
      }
      assert(after.pendingQuotaCount === before.pendingQuotaCount - 1, "quota-reply-clears-pending", "pending quota count " + String(after.pendingQuotaCount));
    }

    if (action.op === "rpcQuotaError") {
      const retriesDelta = after.retryScheduledTotal - before.retryScheduledTotal;
      const toastDelta = after.toasts - before.toasts;
      if (reply.stale === true) {
        const unchanged =
          before.pillLabel === after.pillLabel &&
          before.pillPercent === after.pillPercent &&
          before.pillBlocked === after.pillBlocked &&
          before.pillAlert === after.pillAlert;
        assert(
          unchanged,
          "stale-quota-error-never-overwrites",
          "stale quota error changed pill state: before=" + JSON.stringify([before.pillLabel, before.pillPercent, before.pillBlocked, before.pillAlert]) +
            " after=" + JSON.stringify([after.pillLabel, after.pillPercent, after.pillBlocked, after.pillAlert]),
        );
        assert(retriesDelta === 0, "stale-quota-error-skips-retry", "stale quota error scheduled " + String(retriesDelta) + " retry timer(s)");
        assert(after.pendingQuotaCount === before.pendingQuotaCount - 1, "quota-error-clears-pending", "pending quota count " + String(after.pendingQuotaCount));
        return;
      }
      if (action.kind === "429") {
        assert(after.pillBlocked === "cooldown", "quota-error-429-sets-cooldown", "pillBlocked=" + after.pillBlocked);
      } else if (action.kind === "403") {
        assert(after.pillBlocked === "tos_disabled", "quota-error-403-sets-tos", "pillBlocked=" + after.pillBlocked);
      } else {
        assert(after.pillBlocked === before.pillBlocked, "quota-network-error-preserves-block", "network error changed block");
        if (after.pillBlocked === "none" && (reply.flightManual === true || reply.flightDialog === true)) {
          assert(retriesDelta === 0, "manual-dialog-quota-error-skips-retry", "manual/dialog network error scheduled " + String(retriesDelta) + " retry timer(s)");
          assert(toastDelta === 1, "manual-dialog-quota-error-toasts-once", "toast delta " + String(toastDelta));
          if (reply.flightManual === true) {
            assert(after.pillAlert === "RPC is unavailable: agy-client", "manual-quota-error-surfaces-alert", "unexpected generic alert " + String(after.pillAlert));
          } else {
            assert(after.pillAlert === null, "dialog-quota-error-clears-alert", "unexpected generic alert " + String(after.pillAlert));
          }
        } else if (retriesDelta > 0) {
          assert(
            toastDelta === 0 && after.pillAlert === before.pillAlert,
            "transient-quota-error-retries-quietly",
            "retry path raised toast/alert: delta=" + String(toastDelta) + " alert=" + String(after.pillAlert),
          );
        } else {
          assert(
            after.pillAlert === "RPC is unavailable: agy-client",
            "exhausted-quota-retries-surface-alert",
            "unexpected generic alert " + String(after.pillAlert),
          );
        }
      }
      assert(after.pillBlocked === "none" || retriesDelta === 0, "block-state-pauses-retry-scheduling", "blocked quota error scheduled " + String(retriesDelta) + " retry timer(s)");
      assert(after.pendingQuotaCount === before.pendingQuotaCount - 1, "quota-error-clears-pending", "pending quota count " + String(after.pendingQuotaCount));
    }

    if (action.op === "sseQuotaUpdated") {
      if (before.pillBlocked === "tos_disabled") {
        assert(
          after.pillBlocked === "tos_disabled" && after.pillAlert !== null,
          "quota-event-preserves-tos-latch",
          "quota update cleared tos_disabled latch",
        );
      } else {
        assert(after.pillBlocked === "none" && after.pillAlert === null, "quota-event-clears-block-alert", "quota update left block/alert");
      }
      assert(after.pillPercent === action.percent, "quota-event-applies-percent", "pillPercent=" + String(after.pillPercent));
      assert(after.toasts === before.toasts, "quota-event-does-not-toast", "quota update toasted");
    }

    if (action.op === "sseStateChanged") {
      assert(after.pillBlocked === action.blockKind, "state-change-updates-block", "pillBlocked=" + after.pillBlocked + " expected " + action.blockKind);
      const wasBlocked = before.pillBlocked !== "none";
      if (action.blockKind === "none") {
        if (wasBlocked) {
          assert(after.toasts === before.toasts + 1, "state-clear-toasts-resume", "expected 1 resume toast, delta " + String(after.toasts - before.toasts));
          assert(after.quotaRpcCalls === before.quotaRpcCalls + 1, "state-clear-refreshes-quota", "expected 1 quota call, delta " + String(after.quotaRpcCalls - before.quotaRpcCalls));
          assert(after.pendingQuotaCount === before.pendingQuotaCount + 1, "state-clear-refresh-pending", "expected pending quota +1");
        } else {
          assert(after.toasts === before.toasts && after.quotaRpcCalls === before.quotaRpcCalls, "state-none-when-unblocked-is-noop", "unexpected toast/quota on none->none");
        }
      } else if (!wasBlocked) {
        assert(after.toasts === before.toasts + 1, "state-block-toasts-once", "expected 1 block toast, delta " + String(after.toasts - before.toasts));
        assert(after.quotaRpcCalls === before.quotaRpcCalls, "state-block-skips-quota-refresh", "blocking triggered quota refresh");
      } else {
        assert(after.toasts === before.toasts, "state-reblock-does-not-retost", "repeated block state toasted again");
        assert(after.quotaRpcCalls === before.quotaRpcCalls, "state-block-skips-quota-refresh", "blocking triggered quota refresh");
      }
    }

    if (action.op === "sseSettingsChanged") {
      assert(after.prefsAutoCheck === action.autoCheck, "settings-event-syncs-pref", "prefsAutoCheck=" + String(after.prefsAutoCheck));
      assert(after.settingsSwitchChecked === action.autoCheck, "settings-event-syncs-view", "view switch checked=" + String(after.settingsSwitchChecked));
      assert(after.pillVisible === before.pillVisible, "settings-event-keeps-pill-visibility", "pill visibility changed");
      assert(after.quotaRpcCalls === before.quotaRpcCalls, "settings-event-skips-quota-refresh", "settings event triggered quota call");
    }

    if (action.op === "serverConnected") {
      if (action.value === true && reply.deferredAutoUpdate === true) {
        const expectedAttempt = before.prefsAutoCheck === true && !(before.lastCheckedAt > 0 && NOW - before.lastCheckedAt < UPDATE_CHECK_INTERVAL_MS);
        assert(
          after.pluginRequestCalls - before.pluginRequestCalls === (expectedAttempt ? 2 : 0),
          "server-reconnect-flushes-deferred-auto-check",
          "plugin request delta " + String(after.pluginRequestCalls - before.pluginRequestCalls) + " expectedAttempt=" + String(expectedAttempt),
        );
        if (expectedAttempt) {
          assert(after.lastCheckedAt === NOW, "server-reconnect-records-last-checked", "lastCheckedAt=" + String(after.lastCheckedAt));
          assert(after.toastShows === before.toastShows + 1, "server-reconnect-outdated-toast", "toastShows delta " + String(after.toastShows - before.toastShows));
        }
      } else {
        assert(
          after.pluginRequestCalls === before.pluginRequestCalls,
          "server-reconnect-skips-unscheduled-auto-check",
          "plugin request delta " + String(after.pluginRequestCalls - before.pluginRequestCalls),
        );
      }
      const wasDisconnected = reply.beforeConnected === false;
      const reconnecting = wasDisconnected && action.value === true;
      if (reconnecting) {
        assert(after.getSettingsCalls === before.getSettingsCalls + 1, "server-reconnect-loads-settings", "getSettings delta " + String(after.getSettingsCalls - before.getSettingsCalls));
        if (before.pillBlocked !== "none") {
          assert(after.quotaRpcCalls === before.quotaRpcCalls, "block-state-pauses-polling", "reconnect fetched quota while blocked");
        } else {
          assert(after.quotaRpcCalls === before.quotaRpcCalls + 1, "server-reconnect-refreshes-quota", "quota delta " + String(after.quotaRpcCalls - before.quotaRpcCalls));
          assert(after.pendingQuotaCount === before.pendingQuotaCount + 1, "server-reconnect-quota-pending", "pending quota count mismatch");
        }
      } else {
        assert(after.getSettingsCalls === before.getSettingsCalls && after.quotaRpcCalls === before.quotaRpcCalls, "server-connected-no-transition-is-noop", "unexpected rpc calls on connected transition");
      }
    }

    if (action.op === "routedChanged") {
      if (before.pillBlocked !== "none") {
        assert(after.quotaRpcCalls === before.quotaRpcCalls && after.pendingQuotaCount === before.pendingQuotaCount, "block-state-pauses-polling", "routedChanged polled quota while blocked");
      } else if (before.quotaUpdatedAt > 0 && NOW - before.quotaUpdatedAt < 60_000) {
        assert(after.quotaRpcCalls === before.quotaRpcCalls && after.pendingQuotaCount === before.pendingQuotaCount, "routed-changed-skips-fresh-quota", "routedChanged polled fresh quota");
      } else if (before.backgroundQuotaInFlight) {
        assert(after.quotaRpcCalls === before.quotaRpcCalls && after.pendingQuotaCount === before.pendingQuotaCount, "routed-changed-coalesces-in-flight-quota", "routedChanged duplicated an in-flight quota RPC");
      } else {
        assert(after.quotaRpcCalls === before.quotaRpcCalls + 1, "routed-changed-refreshes-quota", "quota delta " + String(after.quotaRpcCalls - before.quotaRpcCalls));
        assert(after.pendingQuotaCount === before.pendingQuotaCount + 1, "routed-changed-quota-pending", "pending quota count mismatch");
      }
    }

    if (action.op === "settingsSave") {
      const expected = action.valid ? !before.prefsAutoCheck : before.prefsAutoCheck;
      assert(after.prefsAutoCheck === expected, action.valid ? "settings-save-toggles-auto-check" : "failed-settings-save-preserves-committed", "prefsAutoCheck=" + String(after.prefsAutoCheck) + " expected " + String(expected));
      assert(after.settingsSwitchChecked === expected, action.valid ? "settings-save-updates-view" : "failed-settings-save-preserves-view", "view checked=" + String(after.settingsSwitchChecked) + " expected " + String(expected));
      assert(after.updateSettingsCalls === before.updateSettingsCalls + 1, "settings-save-calls-rpc", "updateSettings delta " + String(after.updateSettingsCalls - before.updateSettingsCalls));
      if (action.valid) {
        assert(after.toasts === before.toasts + 1 && after.errorToasts === before.errorToasts, "settings-save-toasts-success", "unexpected toast delta " + String(after.toasts - before.toasts));
      } else {
        assert(after.errorToasts === before.errorToasts + 1, "failed-settings-save-toasts-error", "error toast delta " + String(after.errorToasts - before.errorToasts));
      }
    }

    if (action.op === "settingsReset") {
      const expected = action.valid ? true : before.prefsAutoCheck;
      assert(after.confirmCalls === before.confirmCalls + 1, "settings-reset-confirms", "confirm delta " + String(after.confirmCalls - before.confirmCalls));
      assert(after.resetSettingsCalls === before.resetSettingsCalls + 1, "settings-reset-calls-rpc", "resetSettings delta " + String(after.resetSettingsCalls - before.resetSettingsCalls));
      assert(after.prefsAutoCheck === expected, action.valid ? "settings-reset-restores-defaults" : "failed-settings-reset-preserves-committed", "prefsAutoCheck=" + String(after.prefsAutoCheck) + " expected " + String(expected));
      assert(after.settingsSwitchChecked === expected, action.valid ? "settings-reset-updates-view" : "failed-settings-reset-preserves-view", "view checked=" + String(after.settingsSwitchChecked) + " expected " + String(expected));
      if (action.valid) {
        assert(after.errorToasts === before.errorToasts, "settings-reset-no-error-toast", "reset success produced error toast");
      } else {
        assert(after.errorToasts === before.errorToasts + 1, "failed-settings-reset-toasts-error", "error toast delta " + String(after.errorToasts - before.errorToasts));
      }
    }

    if (action.op === "manualQuotaClick" || action.op === "dialogQuotaClick") {
      const label = action.op === "manualQuotaClick" ? "manual-quota" : "dialog-quota";
      if (before.pillBlocked !== "none") {
        assert(after.quotaRpcCalls === before.quotaRpcCalls && after.pendingQuotaCount === before.pendingQuotaCount, label + "-block-gates-quota", label + " issued a quota RPC while blocked");
      } else if (before.backgroundQuotaInFlight) {
        assert(after.quotaRpcCalls === before.quotaRpcCalls && after.pendingQuotaCount === before.pendingQuotaCount, label + "-reuses-in-flight-quota", label + " duplicated an in-flight quota RPC");
      } else {
        assert(after.quotaRpcCalls === before.quotaRpcCalls + 1, label + "-starts-quota-flight", "quota delta " + String(after.quotaRpcCalls - before.quotaRpcCalls));
        assert(after.pendingQuotaCount === before.pendingQuotaCount + 1, label + "-quota-pending", "pending quota count mismatch");
      }
    }

    if (action.op === "editorToggle") {
      assert(
        after.settingsDesktopMemoVersion === before.settingsDesktopMemoVersion,
        "editor-edit-keeps-main-memo",
        "desktop memo version changed on editor edit: " + String(before.settingsDesktopMemoVersion) + " -> " + String(after.settingsDesktopMemoVersion),
      );
      assert(
        after.settingsCodeModeMemoVersion === before.settingsCodeModeMemoVersion,
        "editor-edit-keeps-mcp-memo",
        "code-mode memo version changed on editor edit: " + String(before.settingsCodeModeMemoVersion) + " -> " + String(after.settingsCodeModeMemoVersion),
      );
      assert(
        after.settingsBridgeMemoVersion !== before.settingsBridgeMemoVersion,
        "editor-edit-rebuilds-bridge-memo",
        "bridge memo version unchanged on editor edit: " + String(before.settingsBridgeMemoVersion),
      );
      assert(
        reply.portInvalidVisible === (reply.editorValue === "70000"),
        "editor-edit-updates-validation",
        "portInvalidVisible=" + String(reply.portInvalidVisible) + " editorValue=" + String(reply.editorValue),
      );
    }

    if (action.op === "autoUpdateTick") {
      if (reply.autoFired) {
        const expectedAttempt = before.prefsAutoCheck === true && !(before.lastCheckedAt > 0 && NOW - before.lastCheckedAt < UPDATE_CHECK_INTERVAL_MS);
        const requestDelta = after.pluginRequestCalls - before.pluginRequestCalls;
        if (reply.beforeConnected === false) {
          assert(requestDelta === 0, "auto-check-deferred-while-offline", "auto check request delta " + String(requestDelta) + " while offline");
          assert(after.errorToasts === before.errorToasts, "auto-check-offline-no-error-toast", "offline auto check toasted an error");
        } else {
          assert(requestDelta === (expectedAttempt ? 2 : 0), "auto-check-24h-throttle", "auto check request delta " + String(requestDelta) + " expectedAttempt=" + String(expectedAttempt));
          if (expectedAttempt) {
            assert(after.lastCheckedAt === NOW, "auto-check-records-last-checked", "lastCheckedAt=" + String(after.lastCheckedAt));
            assert(after.toastShows === before.toastShows + 1, "auto-check-outdated-toast", "toastShows delta " + String(after.toastShows - before.toastShows));
          }
        }
      }
      const retryFired = reply.retryFired ?? 0;
      if (retryFired > 0) {
        if (before.pillBlocked !== "none") {
          assert(after.quotaRpcCalls === before.quotaRpcCalls, "block-state-pauses-retry-timers", "retry timer polled quota while blocked");
        } else {
          assert(after.quotaRpcCalls > before.quotaRpcCalls, "retry-timer-runs-when-unblocked", "unblocked retry timer did not fetch quota");
        }
      }
      assert(after.updateSettingsCalls === before.updateSettingsCalls && after.resetSettingsCalls === before.resetSettingsCalls, "auto-update-tick-does-not-save-settings", "auto tick mutated settings");
    }
  },
  check(w) {
    const s = w.snapshots.rune;
    w.collect(s.pillBlocked, "pill-blocked");
    if (s.pendingQuotaCount >= 2) w.collect("overlapping-quota-generations");
    if (s.pillBlocked !== "none") w.collect("blocked-pill-active");
    if (s.pillBlocked !== "none" && s.pendingRetryTimers > 0) w.collect("blocked-with-retry-timers");
    if (s.disposed && s.activeTaskHandles === 0 && s.pendingRetryTimers === 0 && !s.pendingAutoTimer && s.totalListeners === 0) w.collect("disposed-drained");
    assert(s.settingsSwitchChecked !== null && s.prefsAutoCheck === s.settingsSwitchChecked, "settings-store-matches-view", "prefs=" + String(s.prefsAutoCheck) + " view=" + String(s.settingsSwitchChecked));
    assert(
      s.pillBlocked === "cooldown"
        ? s.pillLabel !== null && s.pillLabel.startsWith("AGY paused") && s.pillTone === "warning" && s.pillTitle === "Antigravity"
        : s.pillBlocked === "tos_disabled"
          ? s.pillLabel === "AGY disabled" && s.pillTone === "danger" && s.pillTitle === "Antigravity"
          : s.pillLabel !== null && !s.pillLabel.startsWith("AGY paused") && s.pillLabel !== "AGY disabled" && (!s.pillVisible || s.pillTitle === "Antigravity"),
      "pill-block-state-consistent",
      "pillBlocked=" + s.pillBlocked + " label=" + JSON.stringify(s.pillLabel) + " tone=" + JSON.stringify(s.pillTone) + " title=" + JSON.stringify(s.pillTitle),
    );
    assert(s.activeTaskHandles >= 1 || s.disposed, "polling-task-active-before-dispose", "expected active polling task handle");
    if (s.disposed) {
      assert(s.activeTaskHandles === 0, "dispose-cancels-active-tasks", "active handles after dispose: " + String(s.activeTaskHandles));
      assert(s.pendingRetryTimers === 0, "dispose-cancels-retry-timers", "pending retry timers after dispose: " + String(s.pendingRetryTimers));
      assert(s.pendingAutoTimer === false, "dispose-cancels-auto-timer", "auto update timer remained after dispose");
      assert(s.rpcEventListeners === 0, "dispose-unsubscribes-rpc-events", "RPC listeners remain after dispose: " + String(s.rpcEventListeners));
      assert(s.totalListeners === 0, "dispose-unsubscribes-all-listeners", "listeners remain after dispose: " + String(s.totalListeners));
    }
  },
});
