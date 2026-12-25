import { mock } from "bun:test";

export interface TuiMockState {
  core: {
    calls: Array<{ styles: Record<string, unknown>; scene: unknown }>;
    styles: Array<{ destroyCount: number; destroy: () => void }>;
  };
  solid: {
    effects: Array<() => void>;
  };
  reset(): void;
}

let cachedMockState: TuiMockState | undefined;

export function registerTuiModuleMocks(): TuiMockState {
  if (cachedMockState) return cachedMockState;
  const state: TuiMockState = {
    core: {
      calls: [],
      styles: [],
    },
    solid: {
      effects: [],
    },
    reset() {
      state.core.calls = [];
      state.core.styles = [];
      state.solid.effects = [];
    },
  };
  mock.module("@opentui/core", () => ({
    SyntaxStyle: {
      fromStyles(styles: Record<string, unknown>, scene: unknown) {
        const style = {
          destroyCount: 0,
          destroy() {
            style.destroyCount += 1;
          },
        };
        state.core.calls.push({ styles, scene });
        state.core.styles.push(style);
        return style;
      },
    },
  }));
  mock.module("solid-js", () => ({
    Show: () => null,
    For: () => null,
    createComponent: () => null,
    createContext: () => ({}),
    useContext: () => undefined,
    createSignal: <T,>(initial: T) => {
      let value = initial;
      return [
        () => value,
        (next: T | ((v: T) => T)) => {
          value = typeof next === "function" ? (next as (v: T) => T)(value) : next;
        },
      ];
    },
    createEffect: (fn: () => void) => {
      state.solid.effects.push(fn);
      fn();
    },
    createMemo: <T,>(fn: () => T) => fn,
    createRoot: (fn: (dispose: () => void) => unknown) => fn(() => {}),
  }));
  const jsx = (type: unknown, props: Record<string, unknown> | null) => ({ type, props: props ?? {} });
  const jsxRuntime = { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: "Fragment" };
  mock.module("@opentui/solid/jsx-runtime", () => jsxRuntime);
  mock.module("@opentui/solid/jsx-dev-runtime", () => jsxRuntime);
  cachedMockState = state;
  return state;
}

export interface FakeTuiContextOptions {
  router?: any;
  model?: () => any;
  rpc?: Record<string, (...args: any[]) => Promise<any>>;
  renderer?: Record<string, any>;
  attentionResult?: any;
  onSlotCleanup?: () => void;
  onMemoryInit?: (initial: any) => void;
  clientPlugin?: {
    list: (...args: any[]) => Promise<any>;
    check: (...args: any[]) => Promise<any>;
    update: (...args: any[]) => Promise<any>;
  };
}

export function createFakeTuiContext(options: FakeTuiContextOptions = {}) {
  const slots: any[] = [];
  const layers: any[] = [];
  const toasts: any[] = [];
  const attentions: any[] = [];
  const dialogShows: Array<() => any> = [];
  const dialogCloses: Array<(() => void) | undefined> = [];
  const dialogSets: any[] = [];
  const handlers = new Map<string, Set<(event: any) => void>>();
  let idleCalls = 0;
  let slotCleanups = 0;
  const rpc: Record<string, (...args: any[]) => Promise<any>> = options.rpc ?? {};
  const nativeScene = { scene: true };
  const renderer: any = {
    nativeScene,
    height: 12,
    idle: () => {
      idleCalls += 1;
      return Promise.resolve();
    },
    ...(options.renderer ?? {}),
  };
  const router = options.router ?? { type: "home" };
  const model = options.model ?? (() => undefined);
  const attentionResult = options.attentionResult ?? { ok: true, notification: true, sound: true };
  const clientPlugin = options.clientPlugin ?? {
    list: async () => ({ data: [] }),
    check: async () => ({}),
    update: async () => ({}),
  };

  const context: any = {
    themeMode: "dark",
    attention: {
      notify: async (opts: any) => {
        attentions.push(opts);
        return attentionResult;
      },
    },
    theme: {
      text: {
        base: "#fff",
        muted: "#888",
        feedback: { error: { base: "#f00" }, warning: { base: "#ff0" } },
        action: { primary: { focused: "#fff" } },
      },
      markdown: {
        heading: "#0ff",
        code: "#0f0",
        blockQuote: "#00f",
        emphasis: "#e11",
        listItem: "#111",
        linkText: "#17a",
        link: "#1ab",
      },
      background: { action: { primary: { focused: "#333" } } },
    },
    renderer,
    client: {
      rpc: () => rpc,
      plugin: clientPlugin,
    },
    data: {
      on: (type: string, handler: (event: any) => void) => {
        let set = handlers.get(type);
        if (!set) {
          set = new Set();
          handlers.set(type, set);
        }
        set.add(handler);
        return () => {
          set.delete(handler);
        };
      },
      location: { default: () => ({ directory: "/work" }) },
      session: { get: () => undefined },
      listen: () => () => {},
    },
    ui: {
      slot: (claim: any) => {
        slots.push(claim);
        return () => {
          slotCleanups += 1;
          options.onSlotCleanup?.();
        };
      },
      dialog: {
        show: (render: () => any, onClose?: () => void) => {
          dialogShows.push(render);
          dialogCloses.push(onClose);
        },
        set: (opts: any) => {
          dialogSets.push(opts);
        },
        clear: () => {},
        select: async (_opts: any) => undefined,
        prompt: async (_opts: any) => undefined,
        confirm: async (_opts: any) => false,
      },
      toast: {
        show: (opts: any) => {
          toasts.push(opts);
        },
      },
      model: { current: model },
      router: { current: () => router },
    },
    keymap: {
      layer: (factory: () => any) => {
        layers.push(factory());
      },
    },
    storage: {
      store: (_key: string, { initial }: any) => {
        const state = { ...initial };
        return [
          state,
          async (mutate: (d: any) => void) => {
            mutate(state);
          },
        ];
      },
      memory: (_key: string, { initial }: any) => {
        options.onMemoryInit?.(initial);
        return [
          initial,
          (mutate: (d: any) => void) => {
            mutate(initial);
          },
        ];
      },
    },
  };

  return {
    context,
    rpc,
    slots,
    layers,
    toasts,
    attentions,
    dialogShows,
    dialogCloses,
    dialogSets,
    handlers,
    nativeScene: renderer.nativeScene,
    getIdleCalls: () => idleCalls,
    getSlotCleanups: () => slotCleanups,
  };
}

export async function flushMicrotasks(count = 15) {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
}

export function globalCommand(h: { layers: any[] }, id: string) {
  return h.layers.find((layer) => layer.mode === "global")?.commands?.find((c: any) => c.id === id);
}

export function findAll(node: any, type: string): any[] {
  if (!node || typeof node !== "object") return [];
  const children = node.props?.children;
  return [
    ...(node.type === type ? [node] : []),
    ...(Array.isArray(children) ? children : [children]).flatMap((child: any) => findAll(child, type)),
  ];
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
