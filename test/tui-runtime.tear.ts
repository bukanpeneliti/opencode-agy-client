import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { mock } from "bun:test";

// Fake TUI host modules, mirroring test/tui.test.ts. Registered before the
// dynamic import below so src/tui.tsx loads against plain-object JSX and
// synchronous solid signals instead of the real @opentui runtime.
mock.module("@opentui/core", () => ({
  SyntaxStyle: {
    fromStyles: () => ({ destroy() {} }),
  },
}));
mock.module("@opentui/solid", () => ({
  useTerminalDimensions: () => () => ({ width: 80, height: 40 }),
}));
mock.module("solid-js", () => ({
  Show: () => null,
  For: () => null,
  createComponent: () => null,
  createContext: () => ({}),
  useContext: () => undefined,
  createSignal: <T,>(initial: T) => {
    let value = initial;
    return [() => value, (next: T | ((v: T) => T)) => { value = typeof next === "function" ? (next as (v: T) => T)(value) : next; }];
  },
  createEffect: (fn: () => void) => { fn(); },
  createMemo: <T,>(fn: () => T) => fn,
  createRoot: (fn: (dispose: () => void) => unknown) => fn(() => {}),
}));
const jsx = (type: unknown, props: Record<string, unknown> | null) => ({ type, props: props ?? {} });
const jsxRuntime = { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: "Fragment" };
mock.module("@opentui/solid/jsx-runtime", () => jsxRuntime);
mock.module("@opentui/solid/jsx-dev-runtime", () => jsxRuntime);

const plugin: any = (await import("../src/tui.tsx")).default;

const NOW = 1_700_000_000_000;
const SESSION_ID = "sess-1";
const COOLDOWN_UNTIL = NOW + 60_000;
const COOLDOWN_MESSAGE = "Rate limited; retry later.";
const TOS_MESSAGE = "Account disabled for a Terms of Service violation.";
const NETWORK_MESSAGE = "Network glitch";
const AUTO_ON_TITLE = "Antigravity: Automatic update checks (On)";

function settingsPayload(autoCheck: boolean) {
  return {
    effective: {
      tui: { quotaIndicator: true, sidebar: true, commands: true },
      updates: { autoCheck },
    },
    overrides: {},
    availableMcpServers: [],
    updatedAt: NOW,
  };
}

function quotaEntries(percent: number) {
  return [{ name: "gemini", label: "Gemini", percentRemaining: percent }];
}

async function flushMicrotasks(times = 80) {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

interface FakeTimer {
  fn: () => void;
  delay: number;
  cleared: boolean;
  fired: boolean;
  unref(): void;
}

interface PendingQuota {
  readonly id: number;
  readonly epoch: number;
  readonly kind: "background" | "command";
  resolve(value: any): void;
  reject(error: any): void;
}

interface PendingStatus {
  resolve(value: any): void;
  reject(error: any): void;
}

interface TuiApp {
  slots: any[];
  layers: any[];
  toasts: any[];
  attentions: any[];
  dialogShows: Array<() => any>;
  handlers: Map<string, Set<(event: any) => void>>;
  timers: FakeTimer[];
  pendingQuota: PendingQuota[];
  pendingStatus: PendingStatus[];
  quotaMemory: any;
  cleanup: (() => void) | undefined;
  disposed: boolean;
  slotCleanups: number;
  quotaCalls: number;
  statusCalls: number;
  getSettingsCalls: number;
  updateSettingsCalls: number;
  nextQuotaRequestId: number;
  latestCommandId: number;
  epoch: number;
  nextQuotaKind: "background" | "command";
  statusGateArmed: boolean;
  updateOutcome: "valid" | "invalid";
  serverAutoCheck: boolean;
  staleIgnoredTotal: number;
  blockTransitionsTotal: number;
  reconnectsTotal: number;
  queue: Promise<void>;
  restoreClock(): void;
}

interface TuiSnap {
  readonly disposed: boolean;
  readonly entriesLabel: string;
  readonly entriesCount: number;
  readonly entriesPercent: number | null;
  readonly blockKind: "none" | "cooldown" | "tos_disabled";
  readonly blockMessage: string | null;
  readonly alertText: string | null;
  readonly badgePctText: string | null;
  readonly badgeIsAlert: boolean;
  readonly homeAlertText: string | null;
  readonly sidebarVisible: boolean;
  readonly composerBannerKind: string | null;
  readonly autoCheckOn: boolean;
  readonly quotaCalls: number;
  readonly statusCalls: number;
  readonly getSettingsCalls: number;
  readonly updateSettingsCalls: number;
  readonly pendingQuotaCount: number;
  readonly pendingStatusCount: number;
  readonly activeReconnectTimers: number;
  readonly activeTimers: number;
  readonly listenersTotal: number;
  readonly slotCleanups: number;
  readonly dialogShows: number;
  readonly toasts: number;
  readonly errorToasts: number;
  readonly attentions: number;
  readonly staleIgnoredTotal: number;
  readonly blockTransitionsTotal: number;
  readonly reconnectsTotal: number;
}

type BlockKind = "none" | "cooldown" | "tos_disabled";
type ErrorKind = "network" | "cooldown" | "tos_disabled";

type Act =
  | { readonly op: "quotaCommand" }
  | { readonly op: "rpcQuotaReply"; readonly which: "oldest" | "newest"; readonly percent: number }
  | { readonly op: "rpcQuotaError"; readonly which: "oldest" | "newest"; readonly kind: ErrorKind }
  | { readonly op: "sseQuotaUpdated"; readonly percent: number }
  | { readonly op: "sseStateChanged"; readonly blockKind: BlockKind }
  | { readonly op: "sseSettingsChanged"; readonly autoCheck: boolean }
  | { readonly op: "settingsMutation"; readonly valid: boolean }
  | { readonly op: "serverReconnect" }
  | { readonly op: "fireReconnectTimer" }
  | { readonly op: "resolveStatus" }
  | { readonly op: "dispose" };

interface TuiReply {
  readonly op: string;
  readonly before?: TuiSnap;
  readonly after?: TuiSnap;
  readonly skipped?: string;
  readonly requestId?: number;
  readonly percent?: number;
  readonly flightKind?: string;
  readonly staleQuota?: boolean;
  readonly staleDialog?: boolean;
  readonly errorKind?: string;
  readonly quotaCallsDelta?: number;
  readonly firedTimer?: boolean;
  readonly syncInFlightAtFire?: boolean;
  readonly quotaCreated?: boolean;
  readonly valid?: boolean;
}

function blockPayload(kind: BlockKind) {
  if (kind === "cooldown") return { kind: "cooldown", untilMs: COOLDOWN_UNTIL, message: COOLDOWN_MESSAGE };
  if (kind === "tos_disabled") return { kind: "tos_disabled", message: TOS_MESSAGE };
  return { kind: "none" };
}

function blockMessage(kind: BlockKind): string | null {
  if (kind === "cooldown") return COOLDOWN_MESSAGE;
  if (kind === "tos_disabled") return TOS_MESSAGE;
  return null;
}

function slotWhen(app: TuiApp, append: string, input?: any): any {
  const claim = app.slots.find((entry) => entry.append === append);
  if (!claim || typeof claim.render !== "function") return undefined;
  const tree = claim.render(input);
  return tree && typeof tree === "object" ? tree.props?.when : undefined;
}

function snap(app: TuiApp): TuiSnap {
  const memory = app.quotaMemory ?? { entries: [] };
  const entries: any[] = Array.isArray(memory.entries) ? memory.entries : [];
  const block = memory.block && typeof memory.block === "object" ? memory.block : undefined;
  const blockKind = (block?.kind === "cooldown" || block?.kind === "tos_disabled" ? block.kind : "none") as TuiSnap["blockKind"];
  const badge = slotWhen(app, "prompt.footer", {}) as any;
  const homeAlert = slotWhen(app, "home.footer.status") as any;
  const sidebar = slotWhen(app, "sidebar.content", {}) as any;
  const banner = slotWhen(app, "session.composer.top") as any;
  const autoCommand = app.layers
    .find((layer) => layer.mode === "global")?.commands?.find((c: any) => c.id === "agy-client.update.auto");
  let listenersTotal = 0;
  for (const set of app.handlers.values()) listenersTotal += set.size;
  return {
    disposed: app.disposed,
    entriesLabel: entries.map((entry) => `${entry.name}:${entry.percentRemaining}`).join(","),
    entriesCount: entries.length,
    entriesPercent: entries.length > 0 && typeof entries[0]?.percentRemaining === "number" ? entries[0].percentRemaining : null,
    blockKind,
    blockMessage: typeof block?.message === "string" ? block.message : null,
    alertText: typeof memory.alert === "string" ? memory.alert : null,
    badgePctText: typeof badge?.pctText === "string" ? badge.pctText : null,
    badgeIsAlert: badge?.isAlert === true,
    homeAlertText: typeof homeAlert?.text === "string" ? homeAlert.text : null,
    sidebarVisible: sidebar !== undefined && sidebar !== null,
    composerBannerKind: typeof banner?.kind === "string" ? banner.kind : null,
    autoCheckOn: autoCommand ? autoCommand.title === AUTO_ON_TITLE : false,
    quotaCalls: app.quotaCalls,
    statusCalls: app.statusCalls,
    getSettingsCalls: app.getSettingsCalls,
    updateSettingsCalls: app.updateSettingsCalls,
    pendingQuotaCount: app.pendingQuota.length,
    pendingStatusCount: app.pendingStatus.length,
    activeReconnectTimers: app.timers.filter((timer) => timer.delay === 2_000 && !timer.cleared && !timer.fired).length,
    activeTimers: app.timers.filter((timer) => !timer.cleared && !timer.fired).length,
    listenersTotal,
    slotCleanups: app.slotCleanups,
    dialogShows: app.dialogShows.length,
    toasts: app.toasts.length,
    errorToasts: app.toasts.filter((toast) => toast.variant === "error").length,
    attentions: app.attentions.length,
    staleIgnoredTotal: app.staleIgnoredTotal,
    blockTransitionsTotal: app.blockTransitionsTotal,
    reconnectsTotal: app.reconnectsTotal,
  };
}

function enqueue<T>(app: TuiApp, fn: () => Promise<T>): Promise<T> {
  const next = app.queue.then(fn, fn);
  app.queue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function emit(app: TuiApp, type: string, event: any) {
  const set = app.handlers.get(type);
  if (!set) return;
  for (const handler of [...set]) handler(event);
}

function globalCommand(app: TuiApp, id: string) {
  return app.layers.find((layer) => layer.mode === "global")?.commands?.find((c: any) => c.id === id);
}

function quotaErrorPayload(kind: ErrorKind) {
  if (kind === "cooldown") return { data: { kind: "cooldown", untilMs: COOLDOWN_UNTIL, message: COOLDOWN_MESSAGE } };
  if (kind === "tos_disabled") return { data: { kind: "tos_disabled", message: TOS_MESSAGE } };
  return new Error(NETWORK_MESSAGE);
}

const tuiHost = host<TuiApp, Act, TuiReply, TuiSnap>({
  async open() {
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const realDateNow = Date.now;

    const app: TuiApp = {
      slots: [],
      layers: [],
      toasts: [],
      attentions: [],
      dialogShows: [],
      handlers: new Map(),
      timers: [],
      pendingQuota: [],
      pendingStatus: [],
      quotaMemory: undefined,
      cleanup: undefined,
      disposed: false,
      slotCleanups: 0,
      quotaCalls: 0,
      statusCalls: 0,
      getSettingsCalls: 0,
      updateSettingsCalls: 0,
      nextQuotaRequestId: 0,
      latestCommandId: 0,
      epoch: 0,
      nextQuotaKind: "background",
      statusGateArmed: false,
      updateOutcome: "valid",
      serverAutoCheck: false,
      staleIgnoredTotal: 0,
      blockTransitionsTotal: 0,
      reconnectsTotal: 0,
      queue: Promise.resolve(),
      restoreClock() {
        globalThis.setTimeout = realSetTimeout;
        globalThis.clearTimeout = realClearTimeout;
        Date.now = realDateNow;
      },
    };

    // Deterministic clock and timers for the whole trial: Date.now is pinned
    // and setTimeout only registers the callback for an explicit fire action.
    Date.now = () => NOW;
    globalThis.setTimeout = ((fn: (...args: any[]) => void, delay?: number, ...args: any[]) => {
      const timer: FakeTimer = {
        fn: () => { timer.fired = true; fn(...args); },
        delay: delay ?? 0,
        cleared: false,
        fired: false,
        unref() {},
      };
      app.timers.push(timer);
      return timer as any;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle: any) => {
      if (handle && typeof handle === "object") (handle as FakeTimer).cleared = true;
    }) as typeof clearTimeout;

    const rpc: Record<string, (...args: any[]) => Promise<any>> = {
      status: () => {
        app.statusCalls += 1;
        if (app.statusGateArmed) {
          return new Promise((resolve, reject) => {
            app.pendingStatus.push({ resolve, reject });
          });
        }
        return Promise.resolve({ summary: "ok" });
      },
      getSettings: async () => {
        app.getSettingsCalls += 1;
        return settingsPayload(app.serverAutoCheck);
      },
      quota: () => {
        app.quotaCalls += 1;
        const id = ++app.nextQuotaRequestId;
        const kind = app.nextQuotaKind;
        if (kind === "command") app.latestCommandId = id;
        return new Promise((resolve, reject) => {
          app.pendingQuota.push({ id, epoch: app.epoch, kind, resolve, reject });
        });
      },
      reset: async () => ({ reset: true }),
      updateSettings: async (patch: any) => {
        app.updateSettingsCalls += 1;
        if (app.updateOutcome === "invalid") throw new Error("Settings storage unavailable.");
        const autoCheck = patch?.updates && typeof patch.updates.autoCheck === "boolean" ? patch.updates.autoCheck : app.serverAutoCheck;
        app.serverAutoCheck = autoCheck;
        return settingsPayload(autoCheck);
      },
      resetSettings: async () => settingsPayload(false),
    };

    const context: any = {
      themeMode: "dark",
      attention: {
        notify: async (opts: any) => { app.attentions.push(opts); return { ok: true }; },
      },
      theme: {
        text: { base: "#fff", muted: "#888", feedback: { error: { base: "#f00" }, warning: { base: "#ff0" } }, action: { primary: { focused: "#fff" } } },
        markdown: { heading: "#0ff", code: "#0f0", blockQuote: "#00f", emphasis: "#e11", listItem: "#111", linkText: "#17a", link: "#1ab" },
        background: { action: { primary: { focused: "#333" } } },
      },
      renderer: { nativeScene: { scene: true }, width: 80, height: 40, idle: () => Promise.resolve() },
      client: {
        rpc: () => rpc,
        plugin: { list: async () => ({ data: [] }), check: async () => ({}), update: async () => ({}) },
      },
      data: {
        on: (type: string, handler: (event: any) => void) => {
          let set = app.handlers.get(type);
          if (!set) { set = new Set(); app.handlers.set(type, set); }
          set.add(handler);
          return () => { set.delete(handler); };
        },
        location: { default: () => ({ directory: "/work" }) },
        session: { get: () => undefined },
        listen: () => () => {},
      },
      ui: {
        slot: (claim: any) => { app.slots.push(claim); return () => { app.slotCleanups += 1; }; },
        dialog: {
          show: (render: () => any) => { app.dialogShows.push(render); },
          set: () => {},
          clear: () => {},
          select: async () => undefined,
          prompt: async () => undefined,
          confirm: async () => false,
        },
        toast: { show: (opts: any) => { app.toasts.push(opts); } },
        model: { current: () => ({ providerID: "agy-client", modelID: "gemini-3" }) },
        router: { current: () => ({ type: "session", sessionID: SESSION_ID }) },
      },
      keymap: { layer: (factory: () => any) => { app.layers.push(factory()); } },
      storage: {
        store: (_key: string, { initial }: any) => {
          const state = { ...initial };
          return [state, async (mutate: (d: any) => void) => { mutate(state); }];
        },
        memory: (_key: string, { initial }: any) => {
          app.quotaMemory = initial;
          return [initial, (mutate: (d: any) => void) => { mutate(initial); }];
        },
      },
    };

    app.cleanup = await plugin.setup(context);
    await flushMicrotasks();
    return app;
  },
  act(app, action): Promise<TuiReply> {
    return enqueue(app, async () => {
      const op = action.op;
      const before = snap(app);

      if (op === "dispose") {
        if (!app.disposed) {
          app.epoch += 1;
          app.disposed = true;
          try { app.cleanup?.(); } catch {}
        }
        await flushMicrotasks(20);
        return { op, before, after: snap(app) };
      }

      if (before.disposed) {
        if (op === "rpcQuotaReply") {
          if (app.pendingQuota.length === 0) return { op, before, after: snap(app), skipped: "missing" };
          const entry = app.pendingQuota[0]!;
          app.pendingQuota.splice(0, 1);
          entry.resolve({ text: "late", entries: quotaEntries(action.percent) });
          await flushMicrotasks();
          return { op, before, after: snap(app), skipped: "disposed", requestId: entry.id, percent: action.percent, flightKind: entry.kind };
        }
        if (op === "rpcQuotaError") {
          if (app.pendingQuota.length === 0) return { op, before, after: snap(app), skipped: "missing" };
          const entry = app.pendingQuota[0]!;
          app.pendingQuota.splice(0, 1);
          entry.reject(quotaErrorPayload(action.kind));
          await flushMicrotasks();
          return { op, before, after: snap(app), skipped: "disposed", requestId: entry.id, errorKind: action.kind, flightKind: entry.kind };
        }
        if (op === "resolveStatus") {
          const pending = app.pendingStatus.shift();
          if (!pending) return { op, before, after: snap(app), skipped: "missing" };
          pending.resolve({ summary: "ok" });
          await flushMicrotasks();
          return { op, before, after: snap(app), skipped: "disposed" };
        }
        if (op === "sseStateChanged") {
          emit(app, "rpc.agy-client.state_changed", { data: blockPayload(action.blockKind) });
          await flushMicrotasks(20);
          return { op, before, after: snap(app), skipped: "disposed" };
        }
        if (op === "sseQuotaUpdated") {
          emit(app, "rpc.agy-client.quota_updated", { data: { entries: quotaEntries(action.percent), updatedAt: NOW } });
          await flushMicrotasks(20);
          return { op, before, after: snap(app), skipped: "disposed" };
        }
        if (op === "sseSettingsChanged") {
          emit(app, "rpc.agy-client.settings_changed", { data: settingsPayload(action.autoCheck) });
          await flushMicrotasks(20);
          return { op, before, after: snap(app), skipped: "disposed" };
        }
        if (op === "serverReconnect") {
          emit(app, "server.connected", {});
          await flushMicrotasks(20);
          return { op, before, after: snap(app), skipped: "disposed" };
        }
        return { op, before, after: before, skipped: "disposed" };
      }

      if (op === "quotaCommand") {
        const command = globalCommand(app, "agy-client.quota");
        if (!command) return { op, before, after: before, skipped: "missing" };
        app.nextQuotaKind = "command";
        try { command.run(); } finally { app.nextQuotaKind = "background"; }
        await flushMicrotasks();
        return { op, before, after: snap(app) };
      }

      if (op === "rpcQuotaReply") {
        if (app.pendingQuota.length === 0) return { op, before, after: before, skipped: "missing" };
        const idx = action.which === "newest" ? app.pendingQuota.length - 1 : 0;
        const entry = app.pendingQuota.splice(idx, 1)[0]!;
        const staleQuota = entry.id !== app.nextQuotaRequestId || entry.epoch !== app.epoch;
        const staleDialog = entry.kind === "command" && entry.id !== app.latestCommandId;
        entry.resolve({ text: "manual", entries: quotaEntries(action.percent) });
        await flushMicrotasks();
        let after = snap(app);
        if (staleQuota && after.entriesLabel === before.entriesLabel && after.blockKind === before.blockKind && after.alertText === before.alertText) {
          app.staleIgnoredTotal += 1;
          after = snap(app);
        }
        return { op, before, after, requestId: entry.id, percent: action.percent, flightKind: entry.kind, staleQuota, staleDialog };
      }

      if (op === "rpcQuotaError") {
        if (app.pendingQuota.length === 0) return { op, before, after: before, skipped: "missing" };
        const idx = action.which === "newest" ? app.pendingQuota.length - 1 : 0;
        const entry = app.pendingQuota.splice(idx, 1)[0]!;
        const staleQuota = entry.id !== app.nextQuotaRequestId || entry.epoch !== app.epoch;
        const staleDialog = entry.kind === "command" && entry.id !== app.latestCommandId;
        entry.reject(quotaErrorPayload(action.kind));
        await flushMicrotasks();
        let after = snap(app);
        if (staleQuota && after.entriesLabel === before.entriesLabel && after.blockKind === before.blockKind && after.alertText === before.alertText) {
          app.staleIgnoredTotal += 1;
          after = snap(app);
        }
        return { op, before, after, requestId: entry.id, errorKind: action.kind, flightKind: entry.kind, staleQuota, staleDialog };
      }

      if (op === "sseQuotaUpdated") {
        app.epoch += 1;
        emit(app, "rpc.agy-client.quota_updated", { data: { entries: quotaEntries(action.percent), updatedAt: NOW } });
        await flushMicrotasks(40);
        return { op, before, after: snap(app), percent: action.percent };
      }

      if (op === "sseStateChanged") {
        app.epoch += 1;
        const callsBefore = app.quotaCalls;
        emit(app, "rpc.agy-client.state_changed", { data: blockPayload(action.blockKind) });
        await flushMicrotasks(40);
        let after = snap(app);
        if (after.blockKind !== before.blockKind) {
          app.blockTransitionsTotal += 1;
          after = snap(app);
        }
        return { op, before, after, quotaCallsDelta: app.quotaCalls - callsBefore };
      }

      if (op === "sseSettingsChanged") {
        app.serverAutoCheck = action.autoCheck;
        emit(app, "rpc.agy-client.settings_changed", { data: settingsPayload(action.autoCheck) });
        await flushMicrotasks(40);
        return { op, before, after: snap(app) };
      }

      if (op === "settingsMutation") {
        const command = globalCommand(app, "agy-client.update.auto");
        if (!command) return { op, before, after: before, skipped: "missing" };
        app.updateOutcome = action.valid ? "valid" : "invalid";
        const result = command.run();
        if (result && typeof result.then === "function") await result;
        await flushMicrotasks(40);
        return { op, before, after: snap(app), valid: action.valid };
      }

      if (op === "serverReconnect") {
        emit(app, "server.connected", {});
        await flushMicrotasks(20);
        let after = snap(app);
        if (after.activeReconnectTimers === 1) {
          app.reconnectsTotal += 1;
          after = snap(app);
        }
        return { op, before, after };
      }

      if (op === "fireReconnectTimer") {
        const timer = [...app.timers].reverse().find((candidate) => candidate.delay === 2_000 && !candidate.cleared && !candidate.fired);
        if (!timer) return { op, before, after: before, skipped: "missing", firedTimer: false };
        const syncInFlightAtFire = app.pendingStatus.length > 0;
        app.statusGateArmed = true;
        timer.fn();
        app.statusGateArmed = false;
        await flushMicrotasks(40);
        return { op, before, after: snap(app), firedTimer: true, syncInFlightAtFire };
      }

      // resolveStatus
      const pending = app.pendingStatus.shift();
      if (!pending) return { op, before, after: before, skipped: "missing" };
      const quotaIdBefore = app.nextQuotaRequestId;
      pending.resolve({ summary: "ok" });
      await flushMicrotasks();
      return { op, before, after: snap(app), quotaCreated: app.nextQuotaRequestId > quotaIdBefore };
    });
  },
  observe(app): TuiSnap {
    return snap(app);
  },
  async close(app) {
    if (!app.disposed) {
      app.disposed = true;
      try { app.cleanup?.(); } catch {}
      await flushMicrotasks(10);
    }
    app.restoreClock();
  },
});

function coreUnchanged(before: TuiSnap, after: TuiSnap): boolean {
  return (
    before.entriesLabel === after.entriesLabel &&
    before.blockKind === after.blockKind &&
    before.alertText === after.alertText &&
    before.dialogShows === after.dialogShows &&
    before.toasts === after.toasts &&
    before.attentions === after.attentions &&
    before.autoCheckOn === after.autoCheckOn
  );
}

export default test<Act, Record<string, never>, { tui: typeof tuiHost }>({
  id: "tui-runtime",
  maxSteps: 12,
  concurrency: 2,
  cover: {
    "stale-reply-ignored": 2,
    "block-transition": 5,
    "reconnect": 5,
    "disposed": 5,
  },
  hosts: { tui: tuiHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const s = w.snapshots.tui;
    if (s.disposed) {
      const choices: Choice<Act>[] = [
        choice<Act>({ op: "dispose" }, 1),
        choice<Act>({ op: "sseStateChanged", blockKind: "cooldown" }, 2),
        choice<Act>({ op: "sseStateChanged", blockKind: "none" }, 1),
        choice<Act>({ op: "sseQuotaUpdated", percent: 60 }, 2),
        choice<Act>({ op: "sseSettingsChanged", autoCheck: true }, 1),
        choice<Act>({ op: "serverReconnect" }, 2),
        choice<Act>({ op: "quotaCommand" }, 1),
        choice<Act>({ op: "settingsMutation", valid: true }, 1),
      ];
      if (s.pendingQuotaCount > 0) {
        choices.push(
          choice<Act>({ op: "rpcQuotaReply", which: "oldest", percent: 80 }, 4),
          choice<Act>({ op: "rpcQuotaError", which: "oldest", kind: "network" }, 2),
        );
      }
      if (s.pendingStatusCount > 0) choices.push(choice<Act>({ op: "resolveStatus" }, 4));
      return choices;
    }
    const choices: Choice<Act>[] = [
      choice<Act>({ op: "quotaCommand" }, 3),
      choice<Act>({ op: "sseQuotaUpdated", percent: 60 }, 2),
      choice<Act>({ op: "sseQuotaUpdated", percent: 30 }, 1),
      choice<Act>({ op: "sseStateChanged", blockKind: "none" }, 2),
      choice<Act>({ op: "sseStateChanged", blockKind: "cooldown" }, 3),
      choice<Act>({ op: "sseStateChanged", blockKind: "tos_disabled" }, 1),
      choice<Act>({ op: "sseSettingsChanged", autoCheck: true }, 2),
      choice<Act>({ op: "sseSettingsChanged", autoCheck: false }, 2),
      choice<Act>({ op: "settingsMutation", valid: true }, 2),
      choice<Act>({ op: "settingsMutation", valid: false }, 1),
      choice<Act>({ op: "serverReconnect" }, 3),
      choice<Act>({ op: "dispose" }, 2),
    ];
    if (s.activeReconnectTimers > 0) choices.push(choice<Act>({ op: "fireReconnectTimer" }, 3));
    if (s.pendingStatusCount > 0) choices.push(choice<Act>({ op: "resolveStatus" }, 3));
    if (s.pendingQuotaCount > 0) {
      choices.push(
        choice<Act>({ op: "rpcQuotaReply", which: "oldest", percent: 20 }, 2),
        choice<Act>({ op: "rpcQuotaReply", which: "newest", percent: 80 }, 3),
        choice<Act>({ op: "rpcQuotaReply", which: "oldest", percent: 80 }, 2),
        choice<Act>({ op: "rpcQuotaReply", which: "newest", percent: 20 }, 1),
        choice<Act>({ op: "rpcQuotaError", which: "oldest", kind: "network" }, 2),
        choice<Act>({ op: "rpcQuotaError", which: "newest", kind: "network" }, 1),
        choice<Act>({ op: "rpcQuotaError", which: "oldest", kind: "cooldown" }, 1),
        choice<Act>({ op: "rpcQuotaError", which: "newest", kind: "tos_disabled" }, 1),
      );
    }
    return choices;
  },
  act(w, action) {
    w.hosts.tui.send(action);
  },
  reply(_w, sent, raw) {
    const reply = raw as TuiReply;
    const before = reply.before;
    const after = reply.after;
    if (!before || !after) return;
    const action = sent.action;

    if (reply.skipped === "missing") {
      assert(coreUnchanged(before, after), "missing-flight-is-noop", action.op + " changed core state with no flight to settle");
      return;
    }

    if (before.disposed && action.op !== "dispose") {
      assert(coreUnchanged(before, after), "disposed-runtime-is-inert", action.op + " changed state after dispose");
      assert(after.listenersTotal === 0, "disposed-runtime-keeps-listeners-gone", "listenersTotal=" + String(after.listenersTotal));
      return;
    }

    if (action.op === "dispose") {
      assert(after.disposed === true, "dispose-marks-disposed", "disposed flag not set");
      assert(after.listenersTotal === 0, "dispose-unsubscribes-listeners", "listenersTotal=" + String(after.listenersTotal));
      assert(after.activeTimers === 0, "dispose-clears-timers", "activeTimers=" + String(after.activeTimers));
      if (!before.disposed) {
        assert(after.slotCleanups === 4, "dispose-cleans-slots", "slotCleanups=" + String(after.slotCleanups));
        assert(coreUnchanged(before, after), "dispose-keeps-quota-state", "dispose changed quota state");
      }
      return;
    }

    if (action.op === "quotaCommand") {
      assert(after.quotaCalls === before.quotaCalls + 1, "quota-command-calls-rpc", "quotaCalls delta " + String(after.quotaCalls - before.quotaCalls));
      assert(after.pendingQuotaCount === before.pendingQuotaCount + 1, "quota-command-flight-pending", "pendingQuota delta " + String(after.pendingQuotaCount - before.pendingQuotaCount));
      assert(after.dialogShows === before.dialogShows && after.toasts === before.toasts, "quota-command-waits-for-reply", "command settled before its reply");
      return;
    }

    if (action.op === "rpcQuotaReply") {
      const dialogDelta = after.dialogShows - before.dialogShows;
      const expectedDialog = reply.flightKind === "command" && reply.staleDialog !== true ? 1 : 0;
      assert(dialogDelta === expectedDialog, "quota-reply-dialog-guard", "dialog delta " + String(dialogDelta) + " expected " + String(expectedDialog));
      assert(after.toasts === before.toasts, "quota-reply-does-not-toast", "quota reply toasted");
      if (reply.staleQuota === true) {
        assert(
          after.entriesLabel === before.entriesLabel && after.blockKind === before.blockKind && after.alertText === before.alertText,
          "stale-quota-reply-ignored",
          "stale reply changed state: before=" + JSON.stringify([before.entriesLabel, before.blockKind, before.alertText]) +
            " after=" + JSON.stringify([after.entriesLabel, after.blockKind, after.alertText]),
        );
      } else {
        assert(after.entriesLabel === "gemini:" + String(action.percent), "latest-quota-reply-applies", "entries=" + after.entriesLabel);
        if (before.blockKind === "tos_disabled") {
          assert(after.blockKind === "tos_disabled" && after.alertText === before.alertText, "latest-quota-reply-preserves-tos", "tos latch lost");
        } else {
          assert(after.blockKind === "none" && after.alertText === null, "latest-quota-reply-clears-block", "block=" + after.blockKind + " alert=" + String(after.alertText));
        }
      }
      return;
    }

    if (action.op === "rpcQuotaError") {
      const dialogDelta = after.dialogShows - before.dialogShows;
      const toastDelta = after.toasts - before.toasts;
      const expectedToast = reply.flightKind === "command" && reply.staleDialog !== true ? 1 : 0;
      assert(dialogDelta === 0, "quota-error-opens-no-dialog", "dialog delta " + String(dialogDelta));
      if (reply.staleQuota === true && reply.staleDialog === true) {
        assert(coreUnchanged(before, after), "stale-quota-error-ignored", "stale error changed state");
        return;
      }
      if (reply.staleQuota === true) {
        assert(
          after.entriesLabel === before.entriesLabel && after.blockKind === before.blockKind && after.alertText === before.alertText,
          "stale-quota-error-keeps-state",
          "stale error changed quota state",
        );
        assert(toastDelta === expectedToast, "stale-quota-command-error-toasts", "toast delta " + String(toastDelta));
        return;
      }
      assert(after.entriesLabel === before.entriesLabel, "quota-error-keeps-entries", "entries changed on error");
      if (action.kind === "network") {
        if (before.blockKind !== "none") {
          assert(after.blockKind === before.blockKind && after.alertText === before.alertText, "network-error-preserves-active-block", "network error changed block/alert");
        } else {
          assert(after.blockKind === "none" && after.alertText === NETWORK_MESSAGE, "network-error-sets-alert", "alert=" + String(after.alertText));
        }
      } else {
        assert(after.blockKind === action.kind, "quota-error-block-applies", "blockKind=" + after.blockKind);
        assert(after.alertText === blockMessage(action.kind), "quota-error-block-alert", "alert=" + String(after.alertText));
      }
      assert(toastDelta === expectedToast, "quota-error-toast-guard", "toast delta " + String(toastDelta) + " expected " + String(expectedToast));
      return;
    }

    if (action.op === "sseQuotaUpdated") {
      assert(after.entriesLabel === "gemini:" + String(action.percent), "quota-event-applies-entries", "entries=" + after.entriesLabel);
      if (before.blockKind === "tos_disabled") {
        assert(after.blockKind === "tos_disabled" && after.alertText === before.alertText, "quota-event-preserves-tos-latch", "quota event cleared tos latch");
      } else {
        assert(after.blockKind === "none" && after.alertText === null, "quota-event-clears-block-and-alert", "block=" + after.blockKind + " alert=" + String(after.alertText));
      }
      assert(after.toasts === before.toasts && after.dialogShows === before.dialogShows && after.attentions === before.attentions, "quota-event-is-quiet", "quota event toasted/dialogued");
      return;
    }

    if (action.op === "sseStateChanged") {
      const expectedBlock = blockMessage(action.blockKind);
      assert(after.blockKind === action.blockKind, "state-change-applies-block", "blockKind=" + after.blockKind + " expected " + action.blockKind);
      assert(after.alertText === expectedBlock, "state-change-applies-alert", "alert=" + String(after.alertText));
      const wasBlocked = before.blockKind !== "none";
      const isBlocked = action.blockKind !== "none";
      if (wasBlocked !== isBlocked) {
        assert(after.toasts === before.toasts + 1 && after.attentions === before.attentions + 1, "state-transition-notifies-once", "toasts=" + String(after.toasts - before.toasts) + " attentions=" + String(after.attentions - before.attentions));
      } else {
        assert(after.toasts === before.toasts && after.attentions === before.attentions, "state-repeat-is-quiet", "repeated block state notified");
      }
      if (wasBlocked && !isBlocked) {
        assert(reply.quotaCallsDelta === 1, "state-resume-refreshes-quota", "quota delta " + String(reply.quotaCallsDelta));
      } else if (isBlocked) {
        assert(reply.quotaCallsDelta === 0, "state-block-skips-quota-refresh", "quota delta " + String(reply.quotaCallsDelta));
      } else {
        // none -> none: scheduleQuotaPoll refreshes only when lastRefreshedAt
        // was zeroed (reconnect sync start), otherwise it arms the poll timer.
        assert(reply.quotaCallsDelta === 0 || reply.quotaCallsDelta === 1, "state-none-poll-schedule-bounded", "quota delta " + String(reply.quotaCallsDelta));
      }
      assert(after.dialogShows === before.dialogShows, "state-change-opens-no-dialog", "dialog delta " + String(after.dialogShows - before.dialogShows));
      return;
    }

    if (action.op === "sseSettingsChanged") {
      assert(after.autoCheckOn === action.autoCheck, "settings-event-applies-auto-check", "autoCheckOn=" + String(after.autoCheckOn));
      assert(after.quotaCalls === before.quotaCalls, "settings-event-skips-quota-refresh", "settings event triggered quota call");
      assert(
        after.entriesLabel === before.entriesLabel && after.blockKind === before.blockKind && after.alertText === before.alertText,
        "settings-event-keeps-quota-state",
        "settings event changed quota state",
      );
      assert(after.toasts === before.toasts && after.dialogShows === before.dialogShows, "settings-event-is-quiet", "settings event toasted");
      return;
    }

    if (action.op === "settingsMutation") {
      assert(after.updateSettingsCalls === before.updateSettingsCalls + 1, "settings-mutation-calls-rpc", "updateSettings delta " + String(after.updateSettingsCalls - before.updateSettingsCalls));
      if (action.valid) {
        assert(after.autoCheckOn === !before.autoCheckOn, "settings-mutation-toggles-auto-check", "autoCheckOn=" + String(after.autoCheckOn) + " before=" + String(before.autoCheckOn));
        assert(after.toasts === before.toasts + 1 && after.errorToasts === before.errorToasts, "settings-mutation-toasts", "toast delta " + String(after.toasts - before.toasts));
      } else {
        assert(after.autoCheckOn === before.autoCheckOn, "failed-settings-mutation-preserves", "autoCheckOn changed on failed save");
        assert(after.errorToasts === before.errorToasts + 1, "failed-settings-mutation-toasts-error", "error toast delta " + String(after.errorToasts - before.errorToasts));
      }
      return;
    }

    if (action.op === "serverReconnect") {
      assert(after.activeReconnectTimers === 1, "reconnect-schedules-one-timer", "activeReconnectTimers=" + String(after.activeReconnectTimers));
      assert(after.statusCalls === before.statusCalls, "reconnect-emit-defers-sync", "status called before debounce fired");
      assert(
        after.entriesLabel === before.entriesLabel && after.blockKind === before.blockKind && after.alertText === before.alertText,
        "reconnect-emit-keeps-state",
        "reconnect emit changed quota state",
      );
      return;
    }

    if (action.op === "fireReconnectTimer") {
      if (reply.firedTimer !== true) {
        assert(coreUnchanged(before, after), "missing-reconnect-timer-is-noop", "unchanged expected");
        return;
      }
      if (reply.syncInFlightAtFire === true) {
        assert(after.statusCalls === before.statusCalls, "reconnect-inflight-coalesces", "second sync called status while first in flight");
        assert(after.pendingStatusCount === before.pendingStatusCount, "reconnect-inflight-keeps-status-flight", "pending status changed while in flight");
      } else {
        assert(after.statusCalls === before.statusCalls + 1, "reconnect-sync-calls-status", "statusCalls delta " + String(after.statusCalls - before.statusCalls));
        assert(after.pendingStatusCount === before.pendingStatusCount + 1, "reconnect-status-flight-pending", "pendingStatus=" + String(after.pendingStatusCount));
      }
      assert(
        after.entriesLabel === before.entriesLabel && after.blockKind === before.blockKind && after.alertText === before.alertText,
        "reconnect-fire-keeps-state",
        "timer fire changed quota state",
      );
      return;
    }

    if (action.op === "resolveStatus") {
      assert(after.pendingStatusCount === before.pendingStatusCount - 1, "status-reply-clears-pending", "pendingStatus=" + String(after.pendingStatusCount));
      assert(reply.quotaCreated === true, "reconnect-status-restarts-quota", "status reply did not start quota refresh");
      assert(after.quotaCalls === before.quotaCalls + 1, "reconnect-status-quota-call", "quotaCalls delta " + String(after.quotaCalls - before.quotaCalls));
      assert(
        after.entriesLabel === before.entriesLabel && after.blockKind === before.blockKind && after.alertText === before.alertText,
        "status-reply-keeps-quota-state",
        "status reply changed quota state",
      );
      assert(after.toasts === before.toasts && after.dialogShows === before.dialogShows, "status-reply-is-quiet", "status reply toasted");
      return;
    }
  },
  check(w) {
    const s = w.snapshots.tui;
    if (s.staleIgnoredTotal > 0) w.collect("stale-reply-ignored");
    if (s.blockTransitionsTotal > 0) w.collect("block-transition");
    if (s.reconnectsTotal > 0) w.collect("reconnect");
    if (s.disposed) w.collect("disposed");
    const blocked = s.blockKind !== "none";
    assert((s.homeAlertText !== null) === blocked, "home-alert-matches-block", "blockKind=" + s.blockKind + " home=" + String(s.homeAlertText));
    assert((s.composerBannerKind === "blocked") === blocked, "composer-banner-matches-block", "blockKind=" + s.blockKind + " banner=" + String(s.composerBannerKind));
    if (blocked) {
      assert(s.alertText !== null && s.alertText === s.blockMessage, "block-alert-matches-message", "alert=" + String(s.alertText) + " blockMessage=" + String(s.blockMessage));
      assert(s.badgeIsAlert === true, "badge-alerts-while-blocked", "badgeIsAlert=false while blocked");
      assert(s.badgePctText === (s.blockKind === "tos_disabled" ? " disabled" : " paused"), "badge-block-label", "pctText=" + String(s.badgePctText));
    } else if (s.entriesCount > 0) {
      assert(s.badgeIsAlert === false && s.badgePctText === " " + String(s.entriesPercent) + "%", "badge-matches-entries", "pctText=" + String(s.badgePctText) + " entriesPercent=" + String(s.entriesPercent));
    } else {
      assert(s.badgePctText === null, "badge-empty-without-entries", "pctText=" + String(s.badgePctText));
    }
    assert(
      s.sidebarVisible === (s.entriesCount > 0 || blocked || s.alertText !== null),
      "sidebar-matches-quota-state",
      "sidebarVisible=" + String(s.sidebarVisible) + " entries=" + String(s.entriesCount) + " block=" + s.blockKind + " alert=" + String(s.alertText),
    );
    if (s.disposed) {
      assert(s.listenersTotal === 0, "quiet-disposed-has-no-listeners", "listenersTotal=" + String(s.listenersTotal));
      assert(s.activeTimers === 0, "quiet-disposed-has-no-timers", "activeTimers=" + String(s.activeTimers));
    }
  },
});
