import { describe, expect, mock, test } from "bun:test";
import { AGY_RPC_EVENT_TYPES } from "../src/rpc-events.js";
import { SESSION_RESET_TOAST_MESSAGE, filterSelectOptions } from "../src/tui-helpers.js";

const coreState = { calls: [] as Array<{ styles: Record<string, unknown>; scene: unknown }>, styles: [] as Array<{ destroyCount: number; destroy: () => void }> };
mock.module("@opentui/core", () => ({
  SyntaxStyle: {
    fromStyles(styles: Record<string, unknown>, scene: unknown) {
      const style = { destroyCount: 0, destroy() { style.destroyCount += 1; } };
      coreState.calls.push({ styles, scene });
      coreState.styles.push(style);
      return style;
    },
  },
}));
const solidState = { effects: [] as Array<() => void> };
mock.module("solid-js", () => ({
  Show: () => null, For: () => null, createComponent: () => null, createContext: () => ({}), useContext: () => undefined,
  createSignal: <T,>(initial: T) => {
    let value = initial;
    return [() => value, (next: T | ((v: T) => T)) => { value = typeof next === "function" ? (next as (v: T) => T)(value) : next; }];
  },
  createEffect: (fn: () => void) => { solidState.effects.push(fn); fn(); },
  createMemo: <T,>(fn: () => T) => fn,
  createRoot: (fn: (dispose: () => void) => unknown) => fn(() => {}),
}));
const jsx = (type: unknown, props: Record<string, unknown> | null) => ({ type, props: props ?? {} });
const jsxRuntime = { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: "Fragment" };
mock.module("@opentui/solid/jsx-runtime", () => jsxRuntime);
mock.module("@opentui/solid/jsx-dev-runtime", () => jsxRuntime);
const { default: plugin } = await import("../src/tui.tsx");

const baseStatus = { summary: "ok", tui: { enabled: true, commands: true, quotaIndicator: false, sidebar: true } };
const baseSettings = { effective: { tui: { quotaIndicator: false, sidebar: true, commands: true }, updates: { autoCheck: false } }, overrides: {}, availableMcpServers: [], updatedAt: 1 };

function findAll(node: any, type: string): any[] {
  if (!node || typeof node !== "object") return [];
  const children = node.props?.children;
  return [...(node.type === type ? [node] : []), ...(Array.isArray(children) ? children : [children]).flatMap((child: any) => findAll(child, type))];
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function globalCommand(h: ReturnType<typeof createHarness>, id: string) {
  return h.layers.find((layer) => layer.mode === "global").commands.find((c: any) => c.id === id);
}

function installResizeTracking(h: ReturnType<typeof createHarness>) {
  const resizeHandlers = new Set<(width?: unknown, height?: unknown) => void>();
  const counts = { on: 0, off: 0 };
  h.context.renderer.width = 80;
  h.context.renderer.height = 40;
  h.context.renderer.on = (event: string, handler: (width?: unknown, height?: unknown) => void) => {
    if (event === "resize") { counts.on += 1; resizeHandlers.add(handler); }
  };
  h.context.renderer.off = (event: string, handler: (width?: unknown, height?: unknown) => void) => {
    if (event === "resize") { counts.off += 1; resizeHandlers.delete(handler); }
  };
  return {
    resizeHandlers,
    counts,
    resize: (width: number, height: number) => {
      for (const handler of [...resizeHandlers]) handler(width, height);
    },
  };
}

async function flushMicrotasks(count = 15) {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
}

function createHarness(router: any = { type: "home" }) {
  const slots: any[] = [], layers: any[] = [], toasts: any[] = [], attentions: any[] = [], dialogShows: Array<() => any> = [], dialogCloses: Array<(() => void) | undefined> = [], dialogSets: any[] = [];
  const handlers = new Map<string, Array<(event: any) => void>>();
  let idleCalls = 0;
  const rpc: Record<string, (...args: any[]) => Promise<any>> = {
    status: async () => baseStatus, getSettings: async () => baseSettings, quota: async () => ({ text: "", entries: [] }),
    reset: async (input: any) => ({ reset: true, sessionID: input?.sessionID }), updateSettings: async () => baseSettings, resetSettings: async () => baseSettings,
  };
  const nativeScene = { scene: true };
  const context: any = {
    themeMode: "dark",
    attention: { notify: async (opts: any) => { attentions.push(opts); return { ok: true, notification: true, sound: true }; } },
    theme: {
      text: { base: "#fff", muted: "#888", feedback: { error: { base: "#f00" }, warning: { base: "#ff0" } }, action: { primary: { focused: "#fff" } } },
      markdown: { heading: "#0ff", code: "#0f0", blockQuote: "#00f", emphasis: "#e11", listItem: "#111", linkText: "#17a", link: "#1ab" }, background: { action: { primary: { focused: "#333" } } },
    },
    renderer: { nativeScene, height: 12, idle: () => { idleCalls += 1; return Promise.resolve(); } },
    client: { rpc: () => rpc, plugin: { list: async () => ({ data: [] }), check: async () => ({}), update: async () => ({}) } },
    data: {
      on: (type: string, handler: (event: any) => void) => { handlers.set(type, [...(handlers.get(type) ?? []), handler]); return () => {}; },
      location: { default: () => ({ directory: "/work" }) }, session: { get: () => undefined }, listen: () => () => {},
    },
    ui: {
      slot: (claim: any) => { slots.push(claim); return () => {}; },
      dialog: {
        show: (render: () => any, onClose?: () => void) => { dialogShows.push(render); dialogCloses.push(onClose); }, set: (opts: any) => { dialogSets.push(opts); }, clear: () => {},
        select: async (_opts: any) => undefined, prompt: async (_opts: any) => undefined, confirm: async (_opts: any) => false,
      },
      toast: { show: (opts: any) => { toasts.push(opts); } }, model: { current: () => undefined }, router: { current: () => router },
    },
    keymap: { layer: (factory: () => any) => { layers.push(factory()); } },
    storage: {
      store: (_key: string, { initial }: any) => { const state = { ...initial }; return [state, async (mutate: (d: any) => void) => { mutate(state); }]; },
      memory: (_key: string, { initial }: any) => [initial, (mutate: (d: any) => void) => { mutate(initial); }],
    },
  };
  return { context, rpc, slots, layers, toasts, attentions, dialogShows, dialogCloses, dialogSets, handlers, nativeScene, getIdleCalls: () => idleCalls };
}

describe("src/tui.tsx", () => {
  test("setup registers slots, global commands with runs, and defers markdown syntax style until the first markdown dialog", async () => {
    coreState.calls = []; coreState.styles = [];
    const h = createHarness();
    const cleanup = await plugin.setup(h.context);
    try {
      await flushMicrotasks(25);
      expect(h.slots.map((claim) => claim.append).sort()).toEqual(["home.footer.status", "prompt.footer", "session.composer.top", "sidebar.content"]);
      const globalLayer = h.layers.find((layer) => layer.mode === "global");
      expect(globalLayer).toBeDefined();
      const expectedCommands: Array<[string, string]> = [
        ["agy-client.settings", "Configure Antigravity settings, quota display, and updates"],
        ["agy-client.status", "Show Antigravity connection and session status"],
        ["agy-client.status.verbose", "Show detailed Antigravity diagnostics and session state"],
        ["agy-client.quota", "Show remaining Antigravity model quota"],
        ["agy-client.refresh", "Restart the Antigravity session and keep your chat history"],
        ["agy-client.update.check", "Check for Antigravity plugin updates on npm"],
        ["agy-client.update.auto", "Turn daily Antigravity plugin update checks on or off"],
      ];
      expect(globalLayer.commands.map((c: any) => c.id).toSorted()).toEqual(expectedCommands.map(([id]) => id).toSorted());
      for (const [id, description] of expectedCommands) {
        const command = globalLayer.commands.find((c: any) => c.id === id);
        expect(command).toBeDefined();
        expect(typeof command.run).toBe("function");
        expect(command).not.toHaveProperty("slash");
        expect(command.description).toBe(description);
      }
      expect(coreState.calls).toHaveLength(0);
      await globalLayer.commands.find((c: any) => c.id === "agy-client.status").run();
      await flushMicrotasks(25);
      expect(coreState.calls).toHaveLength(1);
      expect(coreState.calls[0]?.scene).toBe(h.nativeScene);
      expect(coreState.calls[0]?.styles["markup.heading"]).toEqual({ bold: true, fg: "#0ff" });
      expect(coreState.calls[0]?.styles["markup.raw.inline"]).toEqual({ dim: true, fg: "#0f0" });
      expect(coreState.calls[0]?.styles["markup.italic"]).toEqual({ italic: true, fg: "#e11" });
      expect(coreState.calls[0]?.styles["markup.list"]).toEqual({ dim: true, fg: "#111" });
      expect(coreState.calls[0]?.styles["markup.link.label"]).toEqual({ underline: true, fg: "#17a" });
      expect(coreState.calls[0]?.styles["markup.link"]).toEqual({ underline: true, fg: "#1ab" });
    } finally { cleanup(); await Promise.resolve(); }
  });

  test("cleanup idles renderer and destroys style, suppressing an in-flight status RPC", async () => {
    coreState.calls = []; coreState.styles = [];
    const h = createHarness();
    const cleanup = await plugin.setup(h.context);
    await flushMicrotasks(25);
    await globalCommand(h, "agy-client.status").run();
    await flushMicrotasks(25);
    expect(coreState.styles).toHaveLength(1);
    const statusCommand = h.layers.find((layer) => layer.mode === "global").commands.find((c: any) => c.id === "agy-client.status");
    let resolveStatus!: (value: any) => void;
    h.rpc.status = () => new Promise((resolve) => { resolveStatus = resolve; });
    const run = statusCommand.run();
    cleanup();
    resolveStatus({ summary: "late", markdown: "# late" });
    await run;
    await flushMicrotasks(10);
    expect(h.getIdleCalls()).toBe(1);
    expect(coreState.styles[0]?.destroyCount).toBe(1);
    expect(h.dialogShows).toHaveLength(1);
    expect(h.toasts).toHaveLength(0);
  });

  test("status renders markdown with terminal-height maxHeight; refresh and session_reset toasts carry sessionID", async () => {
    coreState.calls = []; coreState.styles = [];
    const h = createHarness({ type: "session", sessionID: "sess-1" });
    h.context.renderer.width = 80;
    h.context.renderer.height = 40;
    const cleanup = await plugin.setup(h.context);
    try {
      await flushMicrotasks(25);
      h.rpc.status = async () => ({ ...baseStatus, markdown: "## Status\nBody" });
      const commands = new Map(h.layers.find((layer) => layer.mode === "global").commands.map((c: any) => [c.id, c]));
      await commands.get("agy-client.status").run();
      expect(h.dialogShows).toHaveLength(1);
      expect(h.dialogSets.at(-1)).toMatchObject({ size: "large", centered: true });
      const tree = h.dialogShows[0]!();
      expect(findAll(tree, "markdown")).toHaveLength(1);
      expect(findAll(tree, "markdown")[0].props.content).toBe("## Status\nBody");
      expect(findAll(tree, "scrollbox")[0]?.props.maxHeight).toBe(32);
      await commands.get("agy-client.refresh").run();
      expect(h.toasts.at(-1)).toMatchObject({ variant: "success", sessionID: "sess-1" });
      h.handlers.get(AGY_RPC_EVENT_TYPES.sessionReset)?.[0]?.({ data: { sessionID: "sess-1" } });
      expect(h.toasts.at(-1)).toMatchObject({ title: "Antigravity", message: SESSION_RESET_TOAST_MESSAGE, variant: "info", sessionID: "sess-1" });
    } finally { cleanup(); await Promise.resolve(); }
  });

  test("terminal resize listener is shared across dialogs, updates dialog height, and detaches on dispose", async () => {
    const h = createHarness();
    const { resizeHandlers, counts, resize } = installResizeTracking(h);
    const cleanup = await plugin.setup(h.context);
    try {
      expect(counts.on).toBe(1);
      expect(resizeHandlers.size).toBe(1);
      h.rpc.status = async () => ({ ...baseStatus, markdown: "## Status\nBody" });
      const commands = new Map(h.layers.find((layer) => layer.mode === "global").commands.map((c: any) => [c.id, c]));
      await commands.get("agy-client.status").run();
      await commands.get("agy-client.quota").run();
      await commands.get("agy-client.status").run();
      expect(counts.on).toBe(1);
      expect(resizeHandlers.size).toBe(1);
      expect(h.dialogShows.length).toBe(3);
      expect(findAll(h.dialogShows[0]!(), "scrollbox")[0]?.props.maxHeight).toBe(32);
      resize(100, 50);
      expect(findAll(h.dialogShows.at(-1)!(), "scrollbox")[0]?.props.maxHeight).toBe(42);
      expect(counts.on).toBe(1);
    } finally {
      cleanup();
      await Promise.resolve();
    }
    expect(resizeHandlers.size).toBe(0);
    expect(counts.off).toBe(1);
  });

  test("showTextDialog scrollbox maxHeight and PageUp/PageDown fallback track terminal resize within the same dialog render", async () => {
    const h = createHarness();
    const { resizeHandlers, resize } = installResizeTracking(h);
    const cleanup = await plugin.setup(h.context);
    try {
      h.rpc.status = async () => ({ ...baseStatus, markdown: "## Status\nBody" });
      await globalCommand(h, "agy-client.status").run();
      const tree = h.dialogShows.at(-1)!();
      expect(findAll(tree, "scrollbox")[0]?.props.maxHeight).toBe(32);
      const deltas: number[] = [];
      findAll(tree, "scrollbox")[0].props.ref({ scrollBy: (d: number) => deltas.push(d), scrollHeight: 999 });
      const modal = h.layers.filter((layer) => layer.mode === "modal").at(-1);
      modal.commands.find((c: any) => c.bind === "pageup").run();
      modal.commands.find((c: any) => c.bind === "pagedown").run();
      expect(deltas).toEqual([-32, 32]);
      resize(100, 50);
      modal.commands.find((c: any) => c.bind === "pageup").run();
      modal.commands.find((c: any) => c.bind === "pagedown").run();
      expect(deltas).toEqual([-32, 32, -42, 42]);
      expect(findAll(h.dialogShows.at(-1)!(), "scrollbox")[0]?.props.maxHeight).toBe(42);
      const viewportTree = h.dialogShows.at(-1)!();
      findAll(viewportTree, "scrollbox")[0].props.ref({ scrollBy: (d: number) => deltas.push(d), viewportHeight: 25, scrollHeight: 999 });
      const viewportModal = h.layers.filter((layer) => layer.mode === "modal").at(-1);
      viewportModal.commands.find((c: any) => c.bind === "pageup").run();
      viewportModal.commands.find((c: any) => c.bind === "pagedown").run();
      expect(deltas).toEqual([-32, 32, -42, 42, -25, 25]);
      resize(80, 20);
      expect(findAll(h.dialogShows.at(-1)!(), "scrollbox")[0]?.props.maxHeight).toBe(12);
      expect(resizeHandlers.size).toBe(1);
    } finally {
      cleanup();
      await Promise.resolve();
    }
    expect(resizeHandlers.size).toBe(0);
  });

  test("setup failure on the first or second slot creates no markdown style and runs prior slot cleanups", async () => {
    for (const failAt of [1, 2]) {
      coreState.calls = []; coreState.styles = [];
      const h = createHarness();
      const slotCleanups: number[] = [];
      let slotCount = 0;
      h.context.ui.slot = () => {
        slotCount += 1;
        if (slotCount === failAt) throw new Error("slot boom");
        const slotNumber = slotCount;
        return () => { slotCleanups.push(slotNumber); };
      };
      await expect(plugin.setup(h.context)).rejects.toThrow("slot boom");
      await flushMicrotasks(25);
      expect(slotCleanups).toEqual(failAt === 1 ? [] : [1]);
      expect(coreState.calls).toHaveLength(0);
      expect(coreState.styles).toHaveLength(0);
    }
  });

  test("quota bridge port 0 and empty submit null with automatic toast", async () => {
    const h = createHarness();
    const cleanup = await plugin.setup(h.context);
    try {
      const patches: any[] = [];
      h.rpc.updateSettings = async (patch: any) => { patches.push(patch); return baseSettings; };
      const selections: Array<string | undefined> = ["quotaBridge.port", "quotaBridge.port", undefined];
      h.context.ui.dialog.select = async (_opts: any) => selections.shift();
      const rawInputs = ["0", ""];
      const promptOpts: any[] = [];
      h.context.ui.dialog.prompt = async (opts: any) => { promptOpts.push(opts); return rawInputs.shift(); };
      await globalCommand(h, "agy-client.settings").run();
      expect(patches).toEqual([{ quotaBridge: { port: null } }, { quotaBridge: { port: null } }]);
      expect(promptOpts).toHaveLength(2);
      for (const opts of promptOpts) {
        expect(opts).toMatchObject({
          title: "Quota bridge port",
          description: "Enter a port from 1 to 65535, or leave empty for an automatic port.",
          value: "",
          placeholder: "Automatic",
        });
      }
      const messages = h.toasts.map((t: any) => t.message);
      expect(messages.filter((message: string) => message === "Quota bridge port set to automatic.")).toHaveLength(2);
      expect(messages).not.toContain("Quota bridge port set to null.");
    } finally { cleanup(); await Promise.resolve(); }
  });

  test("settings dialog keeps env-locked rows visible and shows read-only token toast without prompt", async () => {
    const h = createHarness();
    h.rpc.getSettings = async () => ({
      ...baseSettings,
      quotaBridgePort: { port: 47922, source: "env", readOnly: true },
      quotaBridgeToken: { configured: true, source: "env", readOnly: true, masked: "1234" },
    });
    const cleanup = await plugin.setup(h.context);
    try {
      let seenOptions: any[] = [];
      const picks: Array<string | undefined> = ["quotaBridge.token", undefined];
      h.context.ui.dialog.select = async (opts: any) => { if (seenOptions.length === 0) seenOptions = opts.options; return picks.shift(); };
      let promptCalls = 0;
      h.context.ui.dialog.prompt = async () => { promptCalls += 1; return undefined; };
      await globalCommand(h, "agy-client.settings").run();
      const option = (value: string) => seenOptions.find((entry) => entry.value === value);
      expect(option("quotaBridge.port")).toBeDefined();
      expect(option("quotaBridge.token")).toBeDefined();
      expect(option("quotaBridge.port")).not.toHaveProperty("disabled");
      expect(option("quotaBridge.token")).not.toHaveProperty("disabled");
      expect(option("tui.sidebar")).not.toHaveProperty("disabled");
      expect(promptCalls).toBe(0);
      expect(h.toasts).toContainEqual(expect.objectContaining({
        title: "Quota bridge token",
        message: "Read-only while OPENCODE_AGY_QUOTA_BRIDGE_TOKEN is set.",
        variant: "info",
      }));
    } finally { cleanup(); await Promise.resolve(); }
  });

  test("settings dialog resets currentRow after running refresh.now", async () => {
    const h = createHarness({ type: "session", sessionID: "sess-1" });
    const cleanup = await plugin.setup(h.context);
    try {
      h.handlers.get(AGY_RPC_EVENT_TYPES.settingsChanged)?.[0]?.({
        data: { effective: baseSettings.effective, overrides: {}, requiresRefresh: true },
      });
      const currents: Array<string | undefined> = [];
      const picks: Array<string | undefined> = ["refresh.now", undefined];
      h.context.ui.dialog.select = async (opts: any) => { currents.push(opts.current); return picks.shift(); };
      await globalCommand(h, "agy-client.settings").run();
      expect(currents).toEqual([undefined, undefined]);
      expect(h.toasts.some((t: any) => t.variant === "success" && t.sessionID === "sess-1")).toBe(true);
    } finally { cleanup(); await Promise.resolve(); }
  });

  test("MCP picker re-reads the latest settings snapshot after settings_changed", async () => {
    const h = createHarness();
    const available = [
      { name: "alpha", type: "local", status: "connected", codeModeEligible: true },
      { name: "docs", type: "local", status: "connected", codeModeEligible: true },
    ];
    const initialSettings = {
      ...baseSettings,
      effective: { ...baseSettings.effective, codeMode: { enabled: true, mcpAllow: ["alpha"], mcpDeny: [] } },
      availableMcpServers: available,
    };
    const updatedSettings = {
      effective: { ...baseSettings.effective, codeMode: { enabled: true, mcpAllow: ["docs"], mcpDeny: [] } },
      overrides: {},
      availableMcpServers: available,
    };
    h.rpc.getSettings = async () => initialSettings;
    const cleanup = await plugin.setup(h.context);
    try {
      const patches: any[] = [];
      h.rpc.updateSettings = async (patch: any) => { patches.push(patch); return { ...initialSettings }; };
      const selections: Array<string | undefined> = ["codeMode.mcpServers", "docs", undefined, undefined];
      let firedSettingsChanged = false;
      h.context.ui.dialog.select = async (opts: any) => {
        const value = selections.shift();
        if (opts.title === "Code Mode MCP servers" && !firedSettingsChanged) {
          firedSettingsChanged = true;
          for (const handler of h.handlers.get(AGY_RPC_EVENT_TYPES.settingsChanged) ?? []) {
            handler({ type: AGY_RPC_EVENT_TYPES.settingsChanged, data: updatedSettings });
          }
        }
        return value;
      };
      await globalCommand(h, "agy-client.settings").run();
      // Latest snapshot allows only docs; toggling it off clears the allow and writes a deny.
      expect(patches).toEqual([{ codeMode: { mcpAllow: [], mcpDeny: ["docs"] } }]);
    } finally { cleanup(); await Promise.resolve(); }
  });

  test("MCP picker toggles Code Mode and forwarding servers on and off, removes stale entries, and toasts ineligible servers", async () => {
    const available = [
      { name: "docs", type: "local", status: "connected", codeModeEligible: true, forwardEligible: true },
      { name: "remote-api", type: "remote", status: "connected", codeModeEligible: false, forwardEligible: true },
      { name: "local-only", type: "local", status: "connected", codeModeEligible: true, forwardEligible: false },
    ];
    async function runPicker(effectivePatch: any, picks: Array<string | undefined>) {
      const h = createHarness();
      h.rpc.getSettings = async () => ({
        ...baseSettings,
        effective: {
          ...baseSettings.effective,
          codeMode: { enabled: true, mcpAllow: [], mcpDeny: [], ...(effectivePatch.codeMode ?? {}) },
          mcpForward: { enabled: true, allow: [], deny: [], ...(effectivePatch.mcpForward ?? {}) },
        },
        availableMcpServers: available,
      });
      const cleanup = await plugin.setup(h.context);
      const patches: any[] = [];
      h.rpc.updateSettings = async (patch: any) => { patches.push(patch); return baseSettings; };
      h.context.ui.dialog.select = async (_opts: any) => picks.shift();
      try {
        await globalCommand(h, "agy-client.settings").run();
      } finally { cleanup(); await Promise.resolve(); }
      return { h, patches };
    }

    // Code Mode normal mode: toggling an implicitly-on server off writes a deny.
    expect((await runPicker({}, ["codeMode.mcpServers", "docs", undefined, undefined])).patches).toEqual([
      { codeMode: { mcpAllow: [], mcpDeny: ["docs"] } },
    ]);
    // Code Mode explicit allowlist: toggling a server on writes an allow.
    expect((await runPicker({ codeMode: { mcpAllow: ["other"] } }, ["codeMode.mcpServers", "docs", undefined, undefined])).patches).toEqual([
      { codeMode: { mcpAllow: ["other", "docs"], mcpDeny: [] } },
    ]);
    // MCP forwarding opt-in: toggling on and off commits allow-list changes.
    expect((await runPicker({}, ["mcpForward.servers", "docs", undefined, undefined])).patches).toEqual([
      { mcpForward: { allow: ["docs"], deny: [] } },
    ]);
    expect((await runPicker({ mcpForward: { allow: ["docs"] } }, ["mcpForward.servers", "docs", undefined, undefined])).patches).toEqual([
      { mcpForward: { allow: [], deny: [] } },
    ]);
    // Stale entries are removed from both lists.
    expect((await runPicker({ codeMode: { mcpAllow: ["ghost"], mcpDeny: ["ghost"] } }, ["codeMode.mcpServers", "ghost", undefined, undefined])).patches).toEqual([
      { codeMode: { mcpAllow: [], mcpDeny: [] } },
    ]);
    expect((await runPicker({ mcpForward: { allow: ["ghost"], deny: ["ghost"] } }, ["mcpForward.servers", "ghost", undefined, undefined])).patches).toEqual([
      { mcpForward: { allow: [], deny: [] } },
    ]);
    // Ineligible servers toast and commit nothing.
    const ineligible = await runPicker({}, ["codeMode.mcpServers", "remote-api", undefined, undefined]);
    expect(ineligible.patches).toEqual([]);
    expect(ineligible.h.toasts).toContainEqual(expect.objectContaining({
      title: "Code Mode MCP servers",
      message: "remote-api cannot run in Code Mode.",
      variant: "info",
    }));
    const ineligibleForward = await runPicker({}, ["mcpForward.servers", "local-only", undefined, undefined]);
    expect(ineligibleForward.patches).toEqual([]);
    expect(ineligibleForward.h.toasts).toContainEqual(expect.objectContaining({
      title: "MCP forwarding servers",
      message: "local-only cannot be forwarded.",
      variant: "info",
    }));
  });

  test("nested select dialogs pass a description on every option and main rows carry no override asterisk", async () => {
    const h = createHarness();
    h.rpc.getSettings = async () => ({
      ...baseSettings,
      overrides: { tui: { sidebar: false }, gui: { quotaPill: "always" } },
    });
    const cleanup = await plugin.setup(h.context);
    try {
      const mainOpts: any[] = [];
      const nestedOpts = new Map<string, any>();
      const selections: Array<string | undefined> = [
        "gui.quotaPill", undefined,
        "tui.quotaIndicator", undefined,
        "authMethod", undefined,
        undefined,
      ];
      h.context.ui.dialog.select = async (opts: any) => {
        if (opts.title === "Antigravity Settings") mainOpts.push(opts);
        else nestedOpts.set(opts.title, opts);
        return selections.shift();
      };
      await globalCommand(h, "agy-client.settings").run();

      expect(mainOpts.length).toBeGreaterThan(0);
      for (const opts of mainOpts) {
        for (const option of opts.options) expect(String(option.title).endsWith(" *")).toBe(false);
        expect(opts.options.map((option: any) => option.value)).toContain("codeMode.mcpServers");
        expect(opts.options.map((option: any) => option.value)).toContain("mcpForward.servers");
        expect(opts.options.map((option: any) => option.value)).not.toContain("reset.all");
      }
      const byTitle = (title: string) => nestedOpts.get(title)?.options;
      expect(byTitle("Desktop quota pill")).toEqual([
        { value: "auto", title: "Auto", description: "Show the quota pill only when using an Antigravity model." },
        { value: "always", title: "Always", description: "Show the quota pill for all models." },
        { value: "off", title: "Off", description: "Hide the quota pill." },
      ]);
      expect(byTitle("TUI quota badge")).toEqual([
        { value: "auto", title: "Auto", description: "Show the quota badge in the footer, and hide it when opencode-quota is active." },
        { value: "true", title: "Always", description: "Show the quota badge in the footer even when opencode-quota is active." },
        { value: "false", title: "Off", description: "Hide the quota badge in the footer." },
      ]);
      const authOptions = byTitle("Fallback sign-in method");
      expect(authOptions.map((option: any) => option.value)).toEqual(["", "oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"]);
      for (const options of [byTitle("Desktop quota pill"), byTitle("TUI quota badge"), authOptions]) {
        expect(options.length).toBeGreaterThan(0);
        for (const option of options) expect(String(option.description ?? "").trim().length).toBeGreaterThan(0);
      }
    } finally { cleanup(); await Promise.resolve(); }
  });

  test("Antigravity Settings dialog.select options include footer and omit category so OpenCode renders row values", async () => {
    const h = createHarness();
    const cleanup = await plugin.setup(h.context);
    try {
      const mainOpts: any[] = [];
      h.context.ui.dialog.select = async (opts: any) => {
        if (opts.title === "Antigravity Settings") mainOpts.push(opts);
        return undefined;
      };
      await globalCommand(h, "agy-client.settings").run();
      expect(mainOpts.length).toBeGreaterThan(0);
      for (const opts of mainOpts) {
        expect(opts.options.length).toBeGreaterThan(0);
        for (const option of opts.options) {
          expect("category" in option).toBe(false);
          expect("footer" in option).toBe(true);
          expect(typeof option.footer).toBe("string");
        }
      }
    } finally { cleanup(); await Promise.resolve(); }
  });

  test("ctrl+r in the settings dialog still triggers confirmAndResetAll", async () => {
    const h = createHarness();
    h.rpc.getSettings = async () => ({ ...baseSettings, overrides: { gui: { quotaPill: "always" } } });
    const cleanup = await plugin.setup(h.context);
    try {
      let resetCalls = 0;
      h.rpc.resetSettings = async () => { resetCalls += 1; return baseSettings; };
      const confirmOpts: any[] = [];
      h.context.ui.dialog.confirm = async (opts: any) => { confirmOpts.push(opts); return true; };
      let calls = 0;
      h.context.ui.dialog.select = async (opts: any) => {
        calls += 1;
        if (calls === 1) {
          expect(opts.actions).toEqual([
            expect.objectContaining({ bind: "ctrl+r", title: "Reset all", side: "right", selection: "none" }),
          ]);
          opts.actions[0].onTrigger();
        }
        return undefined;
      };
      await globalCommand(h, "agy-client.settings").run();
      expect(confirmOpts).toEqual([expect.objectContaining({ title: "Reset Antigravity Settings" })]);
      expect(resetCalls).toBe(1);
      expect(h.toasts).toContainEqual(expect.objectContaining({ title: "Antigravity Settings", message: "Settings reset to defaults.", variant: "success" }));
    } finally { cleanup(); await Promise.resolve(); }
  });

  test("superseded runQuota responses do not open dialogs or error toasts", async () => {
    const h = createHarness();
    const cleanup = await plugin.setup(h.context);
    try {
      const pending: Array<ReturnType<typeof deferred<any>>> = [];
      h.rpc.quota = () => { const d = deferred<any>(); pending.push(d); return d.promise; };
      const command = globalCommand(h, "agy-client.quota");
      const runs = [command.run(), command.run(), command.run()];
      expect(pending).toHaveLength(3);
      pending[2]!.resolve({ text: "latest", entries: [] });
      await runs[2];
      expect(h.dialogShows).toHaveLength(1);
      pending[0]!.resolve({ text: "stale success", entries: [] });
      await runs[0];
      pending[1]!.reject(new Error("stale failure"));
      await runs[1];
      expect(h.dialogShows).toHaveLength(1);
      expect(h.toasts).toHaveLength(0);
    } finally { cleanup(); await Promise.resolve(); }
  });



  test("style cleanup tolerates throwing destroy and idle", async () => {
    coreState.calls = []; coreState.styles = [];
    const h = createHarness();
    const cleanup = await plugin.setup(h.context);
    await flushMicrotasks(25);
    await globalCommand(h, "agy-client.status").run();
    await flushMicrotasks(25);
    const style = coreState.styles[0]!;
    let destroys = 0;
    style.destroy = () => { destroys += 1; throw new Error("destroy boom"); };
    h.context.renderer.idle = () => { throw new Error("idle boom"); };
    expect(() => cleanup()).not.toThrow();
    expect(destroys).toBe(1);

    coreState.calls = []; coreState.styles = [];
    const h2 = createHarness();
    const cleanup2 = await plugin.setup(h2.context);
    await flushMicrotasks(25);
    await globalCommand(h2, "agy-client.status").run();
    await flushMicrotasks(25);
    const style2 = coreState.styles[0]!;
    let destroys2 = 0;
    style2.destroy = () => { destroys2 += 1; throw new Error("destroy boom"); };
    h2.context.renderer.idle = () => Promise.reject(new Error("idle reject"));
    cleanup2();
    await flushMicrotasks(10);
    expect(destroys2).toBe(1);
  });

  test("reconnect sync debounces, serializes in-flight runs, and skips quota refresh when offline", async () => {
    const h = createHarness();
    const cleanup = await plugin.setup(h.context);
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    try {
      h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" });
      let statusCalls = 0;
      const status = deferred<any>();
      h.rpc.status = () => { statusCalls += 1; return status.promise; };
      let quotaCalls = 0;
      h.rpc.quota = async () => { quotaCalls += 1; return { text: "", entries: [] }; };
      const timers: Array<{ fn: () => void; delay: number; cleared: boolean }> = [];
      globalThis.setTimeout = ((fn: any, delay?: number) => {
        const timer = { fn: () => { timer.cleared = true; fn(); }, delay: delay ?? 0, cleared: false };
        timers.push(timer);
        return timer as any;
      }) as typeof setTimeout;
      globalThis.clearTimeout = ((handle: any) => { if (handle && typeof handle === "object") handle.cleared = true; }) as typeof clearTimeout;
      const reconnect = h.handlers.get("server.connected")?.[0];
      expect(reconnect).toBeDefined();
      reconnect!(); reconnect!(); reconnect!();
      const active = timers.filter((timer) => !timer.cleared);
      expect(active).toHaveLength(1);
      expect(active[0]!.delay).toBe(2_000);
      active[0]!.fn();
      await Promise.resolve();
      expect(statusCalls).toBe(1);
      reconnect!();
      const second = timers.filter((timer) => !timer.cleared);
      expect(second).toHaveLength(1);
      second[0]!.fn();
      await Promise.resolve();
      expect(statusCalls).toBe(1);
      status.reject(new Error("offline"));
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(quotaCalls).toBe(0);
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      cleanup();
      await Promise.resolve();
    }
  });

  test("quota plugin check retries after transient plugin.list failure on reconnect", async () => {
    const h = createHarness();
    const quotaSettings = {
      ...baseSettings,
      effective: { ...baseSettings.effective, tui: { ...baseSettings.effective.tui, quotaIndicator: true } },
    };
    h.rpc.status = async () => ({ ...baseStatus, tui: { ...baseStatus.tui, quotaIndicator: true } });
    h.rpc.getSettings = async () => quotaSettings;
    let listCalls = 0;
    let failList = true;
    h.context.client.plugin.list = async () => {
      listCalls += 1;
      if (failList) throw new Error("transient list failure");
      return { data: [{ id: "opencode-quota", source: { type: "package", target: "opencode-quota@1.0.0" }, state: { status: "active" } }] };
    };
    const cleanup = await plugin.setup(h.context);
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    try {
      await flushMicrotasks(30);
      const callsAfterSetup = listCalls;
      expect(callsAfterSetup).toBe(2);
      failList = false;
      h.rpc.getSettings = async () => { throw new Error("settings offline"); };
      let debounce: (() => void) | undefined;
      globalThis.setTimeout = ((fn: any, delay?: number) => {
        if (delay === 2_000) debounce = () => fn();
        return { unref: () => {} } as any;
      }) as typeof setTimeout;
      globalThis.clearTimeout = (() => {}) as typeof clearTimeout;
      h.handlers.get("server.connected")?.[0]?.();
      expect(debounce).toBeDefined();
      debounce!();
      await flushMicrotasks(25);
      expect(listCalls).toBe(callsAfterSetup + 1);
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      cleanup();
      await Promise.resolve();
    }
  });

  test("runQuota opens dialog when quota_updated arrives while rpc.quota is in flight", async () => {
    const h = createHarness();
    let quotaMemory: any;
    h.context.storage.memory = (_key: string, { initial }: any) => {
      quotaMemory = initial;
      return [initial, (mutate: (d: any) => void) => { mutate(initial); }];
    };
    const cleanup = await plugin.setup(h.context);
    try {
      const pending = deferred<any>();
      h.rpc.quota = () => pending.promise;
      const run = globalCommand(h, "agy-client.quota").run();
      h.handlers.get(AGY_RPC_EVENT_TYPES.quotaUpdated)?.[0]?.({
        data: {
          entries: [{ name: "claude", label: "Claude", percentRemaining: 40 }],
          updatedAt: 123,
        },
      });
      pending.resolve({
        text: "manual quota",
        entries: [{ name: "gemini", label: "Gemini", percentRemaining: 70 }],
      });
      await run;
      expect(h.dialogShows).toHaveLength(1);
      expect(h.dialogSets.at(-1)).toMatchObject({ size: "large", centered: true });
      const texts = findAll(h.dialogShows[0]!(), "text").map((node) => node.props.children);
      expect(texts).toContain("Antigravity Quota");
      expect(quotaMemory.entries.map((entry: any) => entry.name)).toEqual(["claude"]);
      expect(h.toasts).toHaveLength(0);
    } finally { cleanup(); await Promise.resolve(); }
  });

  test("runQuota generic RPC error preserves active tos_disabled block and keeps polling paused", async () => {
    const h = createHarness();
    let quotaMemory: any;
    h.context.storage.memory = (_key: string, { initial }: any) => {
      quotaMemory = initial;
      return [initial, (mutate: (d: any) => void) => { mutate(initial); }];
    };
    h.rpc.status = async () => ({
      ...baseStatus,
      block: { kind: "tos_disabled", message: "Account disabled for Terms of Service violation." },
    });
    h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" });
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const timers: Array<{ fn: () => void; delay: number; cleared: boolean }> = [];
    globalThis.setTimeout = ((fn: any, delay?: number) => {
      const timer = { fn: () => fn(), delay: delay ?? 0, cleared: false };
      const innerFn = timer.fn;
      timer.fn = () => { timer.cleared = true; innerFn(); };
      timers.push(timer);
      return timer as any;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle: any) => { if (handle && typeof handle === "object") handle.cleared = true; }) as typeof clearTimeout;
    const cleanup = await plugin.setup(h.context);
    try {
      await flushMicrotasks(25);
      let quotaCalls = 0;
      h.rpc.quota = async () => { quotaCalls += 1; throw new Error("Network glitch"); };
      await globalCommand(h, "agy-client.quota").run();
      expect(quotaCalls).toBe(1);
      expect(quotaMemory.block).toEqual({ kind: "tos_disabled", message: "Account disabled for Terms of Service violation." });
      expect(quotaMemory.alert).toBe("Account disabled for Terms of Service violation.");
      expect(h.toasts.at(-1)).toMatchObject({ title: "Antigravity Quota", message: "Network glitch", variant: "error" });
      timers.filter((timer) => !timer.cleared).at(-1)?.fn();
      await flushMicrotasks(10);
      expect(quotaCalls).toBe(1);
      expect(timers.filter((timer) => !timer.cleared)).toHaveLength(0);
    } finally {
      cleanup();
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      await flushMicrotasks(10);
    }
  });

  test("refreshQuota generic RPC error preserves active cooldown block and keeps polling paused", async () => {
    const h = createHarness();
    let quotaMemory: any;
    h.context.storage.memory = (_key: string, { initial }: any) => {
      quotaMemory = initial;
      return [initial, (mutate: (d: any) => void) => { mutate(initial); }];
    };
    const cooldownBlock = { kind: "cooldown" as const, untilMs: Date.now() + 60_000, message: "Rate limited; retry later." };
    h.rpc.status = async () => ({ ...baseStatus, block: cooldownBlock });
    h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" });
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const timers: Array<{ fn: () => void; delay: number; cleared: boolean }> = [];
    globalThis.setTimeout = ((fn: any, delay?: number) => {
      const timer = { fn: () => fn(), delay: delay ?? 0, cleared: false };
      const innerFn = timer.fn;
      timer.fn = () => { timer.cleared = true; innerFn(); };
      timers.push(timer);
      return timer as any;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle: any) => { if (handle && typeof handle === "object") handle.cleared = true; }) as typeof clearTimeout;
    const cleanup = await plugin.setup(h.context);
    try {
      await flushMicrotasks(25);
      h.rpc.status = async () => ({ ...baseStatus });
      const pending = deferred<any>();
      let quotaCalls = 0;
      h.rpc.quota = () => { quotaCalls += 1; return pending.promise; };
      h.handlers.get("server.connected")?.[0]?.();
      const debounce = timers.filter((timer) => !timer.cleared && timer.delay === 2_000).at(-1);
      expect(debounce).toBeDefined();
      debounce!.fn();
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(quotaCalls).toBe(1);
      pending.reject(new Error("Network glitch"));
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(quotaMemory.block).toEqual(cooldownBlock);
      expect(quotaMemory.alert).toBe("Rate limited; retry later.");
      expect(h.toasts).toHaveLength(0);
      const wake = timers.filter((timer) => !timer.cleared).at(-1);
      expect(wake).toBeDefined();
      expect(wake!.delay).toBeLessThanOrEqual(60_000);
      wake!.fn();
      await flushMicrotasks(10);
      expect(quotaCalls).toBe(1);
    } finally {
      cleanup();
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      await flushMicrotasks(10);
    }
  });

  test("settings dialog uses latest snapshot after settings_changed arrives while select is awaiting", async () => {
    const h = createHarness();
    const cleanup = await plugin.setup(h.context);
    try {
      const patches: any[] = [];
      h.rpc.updateSettings = async (patch: any) => { patches.push(patch); return baseSettings; };
      const updatedSettings = {
        ...baseSettings,
        effective: { ...baseSettings.effective, tui: { ...baseSettings.effective.tui, sidebar: false } },
        updatedAt: 2,
      };
      const selections: Array<string | undefined> = ["tui.sidebar", undefined];
      let fired = false;
      h.context.ui.dialog.select = async () => {
        if (!fired) {
          fired = true;
          for (const handler of h.handlers.get(AGY_RPC_EVENT_TYPES.settingsChanged) ?? []) {
            handler({ type: AGY_RPC_EVENT_TYPES.settingsChanged, data: updatedSettings });
          }
        }
        return selections.shift();
      };
      await globalCommand(h, "agy-client.settings").run();
      expect(patches).toEqual([{ tui: { sidebar: true } }]);
    } finally { cleanup(); await Promise.resolve(); }
  });

  test("quota bridge token rejects whitespace-only input and clears only empty input", async () => {
    const h = createHarness();
    const cleanup = await plugin.setup(h.context);
    try {
      const patches: any[] = [];
      h.rpc.updateSettings = async (patch: any) => { patches.push(patch); return baseSettings; };
      const selections: Array<string | undefined> = ["quotaBridge.token", "quotaBridge.token", undefined];
      h.context.ui.dialog.select = async () => selections.shift();
      const rawInputs = ["   ", ""];
      h.context.ui.dialog.prompt = async () => rawInputs.shift();
      await globalCommand(h, "agy-client.settings").run();
      expect(patches).toEqual([{ quotaBridge: { token: null } }]);
      expect(h.toasts).toContainEqual(expect.objectContaining({
        title: "Quota bridge token",
        message: "Remove spaces at the start or end of the token.",
        variant: "error",
      }));
    } finally { cleanup(); await Promise.resolve(); }
  });

  test("settings dialog Reset all action (ctrl+r) clears the dialog when triggered", async () => {
    const h = createHarness();
    let clears = 0;
    h.context.ui.dialog.clear = () => { clears += 1; };
    const cleanup = await plugin.setup(h.context);
    try {
      let actions: any[] = [];
      h.context.ui.dialog.select = async (opts: any) => {
        if (opts.title === "Antigravity Settings") actions = opts.actions;
        return undefined;
      };
      await globalCommand(h, "agy-client.settings").run();
      expect(actions).toHaveLength(1);
      expect(actions[0]).toMatchObject({ bind: "ctrl+r", title: "Reset all", side: "right", selection: "none" });
      expect(typeof actions[0].onTrigger).toBe("function");
      actions[0].onTrigger();
      expect(clears).toBe(1);
    } finally { cleanup(); await Promise.resolve(); }
  });

  test("opening Antigravity Settings warns about duplicate Antigravity connections", async () => {
    const h = createHarness();
    const notice = "Duplicate Antigravity accounts detected; using the first.";
    h.rpc.getSettings = async () => ({
      ...baseSettings,
      duplicateConnectionsNotice: notice,
    });
    const cleanup = await plugin.setup(h.context);
    try {
      h.context.ui.dialog.select = async () => undefined;
      await globalCommand(h, "agy-client.settings").run();
      expect(h.toasts).toContainEqual(expect.objectContaining({
        title: "Antigravity Settings",
        message: notice,
        variant: "warning",
      }));
    } finally { cleanup(); await Promise.resolve(); }
  });

  test("block transitions carry sessionID on the toast and notify attention with error/done sounds, swallowing rejections", async () => {
    const h = createHarness({ type: "session", sessionID: "sess-1" });
    const cleanup = await plugin.setup(h.context);
    try {
      h.handlers.get(AGY_RPC_EVENT_TYPES.stateChanged)?.[0]?.({
        data: { kind: "cooldown", untilMs: Date.now() + 60_000, message: "Rate limited; retry later." },
      });
      expect(h.toasts.at(-1)).toEqual({
        title: "Antigravity paused",
        message: "Antigravity quota is paused during cooldown.",
        variant: "warning",
        sessionID: "sess-1",
      });
      expect(h.attentions.at(-1)).toEqual({
        title: "Antigravity paused",
        message: "Antigravity quota is paused during cooldown.",
        notification: { when: "blurred" },
        sound: { name: "error", when: "always" },
      });
      h.handlers.get(AGY_RPC_EVENT_TYPES.stateChanged)?.[0]?.({ data: { kind: "none" } });
      expect(h.toasts.at(-1)).toMatchObject({
        title: "Antigravity resumed",
        variant: "success",
        sessionID: "sess-1",
      });
      expect(h.attentions.at(-1)).toEqual({
        title: "Antigravity resumed",
        message: "Antigravity quota checks are active again.",
        notification: { when: "blurred" },
        sound: { name: "done", when: "always" },
      });
      h.context.attention.notify = async (opts: any) => { h.attentions.push(opts); throw new Error("attention boom"); };
      expect(() =>
        h.handlers.get(AGY_RPC_EVENT_TYPES.stateChanged)?.[0]?.({
          data: { kind: "tos_disabled", message: "Account disabled for a Terms of Service violation." },
        }),
      ).not.toThrow();
      await flushMicrotasks();
      expect(h.attentions.at(-1)?.sound).toEqual({ name: "error", when: "always" });
    } finally { cleanup(); await flushMicrotasks(); }
  });

  test("automatic update availability notifies attention blurred with a done sound", async () => {
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    let scheduled: (() => void) | undefined;
    globalThis.setTimeout = ((fn: any, delay?: number) => {
      if (delay === 1500) scheduled = () => fn();
      return { unref: () => {} } as any;
    }) as typeof setTimeout;
    globalThis.clearTimeout = (() => {}) as typeof clearTimeout;
    const h = createHarness();
    h.rpc.getSettings = async () => ({
      ...baseSettings,
      effective: { ...baseSettings.effective, updates: { autoCheck: true } },
    });
    const pluginEntry = (outdated: boolean, version: string) => ({
      id: "opencode-agy-client",
      source: { type: "package", target: "opencode-agy-client@0.8.0", version, outdated, updating: false },
      state: { status: "active" },
    });
    h.context.client.plugin.list = async () => ({ data: [pluginEntry(false, "0.8.0")] });
    h.context.client.plugin.check = async () => ({ data: [pluginEntry(true, "0.9.0")] });
    let cleanup: (() => void) | undefined;
    try {
      cleanup = await plugin.setup(h.context);
      await flushMicrotasks(30);
      expect(scheduled).toBeDefined();
      scheduled!();
      await flushMicrotasks(20);
      const message = 'Update available for Antigravity plugin (current: 0.9.0). Run "Antigravity: Check for updates" to install.';
      expect(h.toasts).toContainEqual(expect.objectContaining({ title: "Antigravity Update Available", message, variant: "info", duration: 8000 }));
      expect(h.attentions.at(-1)).toEqual({
        title: "Antigravity Update Available",
        message,
        notification: { when: "blurred" },
        sound: { name: "done", when: "always" },
      });
      expect(h.attentions.at(-1)?.sound?.name).not.toBe("error");
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      cleanup?.();
      await flushMicrotasks();
    }
  });

  test("prompt.footer hides a non-alert badge in shell mode and when showDetails is false, but always shows alerts", async () => {
    const h = createHarness({ type: "session", sessionID: "sess-1" });
    h.rpc.status = async () => ({ ...baseStatus, tui: { ...baseStatus.tui, quotaIndicator: true } });
    h.rpc.getSettings = async () => ({
      ...baseSettings,
      effective: { ...baseSettings.effective, tui: { ...baseSettings.effective.tui, quotaIndicator: true } },
    });
    h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" });
    const cleanup = await plugin.setup(h.context);
    try {
      h.handlers.get(AGY_RPC_EVENT_TYPES.quotaUpdated)?.[0]?.({
        data: { entries: [{ name: "gemini", label: "Gemini", percentRemaining: 80 }], updatedAt: 123 },
      });
      const claim = h.slots.find((entry) => entry.append === "prompt.footer");
      expect(claim).toBeDefined();
      const whenFor = (input: any) => claim.render(input)?.props?.when;
      expect(whenFor({ mode: "normal", showDetails: true })).toMatchObject({ pctText: " 80%" });
      expect(whenFor({ mode: "shell", showDetails: true })).toBeUndefined();
      expect(whenFor({ mode: "normal", showDetails: false })).toBeUndefined();
      expect(whenFor(undefined)).toMatchObject({ pctText: " 80%" });
      h.handlers.get(AGY_RPC_EVENT_TYPES.stateChanged)?.[0]?.({
        data: { kind: "cooldown", untilMs: Date.now() + 60_000, message: "Rate limited; retry later." },
      });
      expect(whenFor({ mode: "shell", showDetails: false })).toMatchObject({ isAlert: true, pctText: " paused" });
      expect(whenFor({ mode: "shell", showDetails: true })).toMatchObject({ isAlert: true });
    } finally { cleanup(); await flushMicrotasks(); }
  });

  test("home.footer.status renders a single-line alert only while a block is active", async () => {
    const h = createHarness();
    const cleanup = await plugin.setup(h.context);
    try {
      const claim = h.slots.find((entry) => entry.append === "home.footer.status");
      expect(claim).toBeDefined();
      expect(claim.render()?.props?.when).toBeUndefined();
      h.handlers.get(AGY_RPC_EVENT_TYPES.stateChanged)?.[0]?.({
        data: { kind: "cooldown", untilMs: Date.now() + 60_000, message: "Rate limited; retry later." },
      });
      const alert = claim.render()?.props?.when;
      expect(alert).toMatchObject({ level: "warn" });
      expect(alert.text).toBe("Rate limited; retry later.");
      expect(alert.text).not.toContain("\n");
      h.handlers.get(AGY_RPC_EVENT_TYPES.stateChanged)?.[0]?.({ data: { kind: "none" } });
      expect(claim.render()?.props?.when).toBeUndefined();
      h.handlers.get(AGY_RPC_EVENT_TYPES.stateChanged)?.[0]?.({
        data: { kind: "cooldown", untilMs: Date.now() - 1000, message: "Expired cooldown." },
      });
      expect(claim.render()?.props?.when).toBeUndefined();
    } finally { cleanup(); await flushMicrotasks(); }
  });

  test("markdown style rebuilds on same-mode token swap and themeMode change, destroys old styles, and dialogs use the latest style", async () => {
    coreState.calls = []; coreState.styles = []; solidState.effects = [];
    const h = createHarness();
    const cleanup = await plugin.setup(h.context);
    try {
      await flushMicrotasks(25);
      expect(coreState.calls).toHaveLength(0);
      await globalCommand(h, "agy-client.status").run();
      await flushMicrotasks(25);
      expect(coreState.calls).toHaveLength(1);
      expect(coreState.calls[0]?.styles["markup.heading"]).toEqual({ bold: true, fg: "#0ff" });
      const markdownEffect = solidState.effects.at(-1);
      expect(markdownEffect).toBeDefined();
      h.context.theme.markdown.heading = "#newheading";
      h.context.theme.markdown.code = "#newcode";
      markdownEffect!();
      await flushMicrotasks(20);
      expect(coreState.calls).toHaveLength(2);
      expect(coreState.calls[1]?.styles["markup.heading"]).toEqual({ bold: true, fg: "#newheading" });
      expect(coreState.calls[1]?.styles["markup.raw.inline"]).toEqual({ dim: true, fg: "#newcode" });
      expect(coreState.styles[0]?.destroyCount).toBe(1);
      expect(coreState.styles[1]?.destroyCount).toBe(0);
      h.context.themeMode = "light";
      h.context.theme.markdown.heading = "#f00";
      h.context.theme.markdown.code = "#0a0";
      markdownEffect!();
      await flushMicrotasks(20);
      expect(coreState.calls).toHaveLength(3);
      expect(coreState.calls[2]?.styles["markup.heading"]).toEqual({ bold: true, fg: "#f00" });
      expect(coreState.calls[2]?.styles["markup.raw.inline"]).toEqual({ dim: true, fg: "#0a0" });
      expect(coreState.styles[1]?.destroyCount).toBe(1);
      expect(coreState.styles[2]?.destroyCount).toBe(0);
      h.rpc.status = async () => ({ ...baseStatus, markdown: "## Status\nBody" });
      await globalCommand(h, "agy-client.status").run();
      const tree = h.dialogShows.at(-1)!();
      expect(findAll(tree, "markdown")[0]?.props.syntaxStyle).toBe(coreState.styles[2]);
    } finally {
      cleanup();
      await flushMicrotasks(20);
    }
    expect(coreState.styles[2]?.destroyCount).toBe(1);
    expect(coreState.styles[0]?.destroyCount).toBe(1);
    expect(coreState.styles[1]?.destroyCount).toBe(1);
  });

  test("markdown styles fall back to boolean attributes when theme markdown tokens are absent", async () => {
    coreState.calls = []; coreState.styles = [];
    const h = createHarness();
    h.context.theme.markdown = {};
    const cleanup = await plugin.setup(h.context);
    try {
      await flushMicrotasks(25);
      expect(coreState.calls).toHaveLength(0);
      await globalCommand(h, "agy-client.status").run();
      await flushMicrotasks(25);
      expect(coreState.calls).toHaveLength(1);
      expect(coreState.calls[0]?.styles["markup.heading"]).toEqual({ bold: true });
      expect(coreState.calls[0]?.styles["markup.heading"]).not.toHaveProperty("fg");
      expect(coreState.calls[0]?.styles["markup.raw.inline"]).toEqual({ dim: true });
    } finally { cleanup(); await flushMicrotasks(); }
  });

  test("settings and MCP selects pass filterSelectOptions as search and set large size before the select await resolves", async () => {
    const h = createHarness();
    const available = [
      { name: "docs", type: "local", status: "connected", codeModeEligible: true, forwardEligible: true },
      { name: "remote-api", type: "remote", status: "connected", codeModeEligible: false, forwardEligible: true },
    ];
    h.rpc.getSettings = async () => ({
      ...baseSettings,
      effective: { ...baseSettings.effective, codeMode: { enabled: true, mcpAllow: [], mcpDeny: [] } },
      availableMcpServers: available,
    });
    const cleanup = await plugin.setup(h.context);
    try {
      const settingsPending = deferred<any>();
      const mcpPending = deferred<any>();
      let settingsCalls = 0;
      let settingsOpts: any;
      let mcpOpts: any;
      h.context.ui.dialog.select = (opts: any) => {
        if (opts.title === "Antigravity Settings") {
          settingsCalls += 1;
          settingsOpts = opts;
          return settingsCalls === 1 ? settingsPending.promise : Promise.resolve(undefined);
        }
        if (opts.title === "Code Mode MCP servers") {
          mcpOpts = opts;
          return mcpPending.promise;
        }
        return Promise.resolve(undefined);
      };
      const run = globalCommand(h, "agy-client.settings").run();
      await flushMicrotasks(20);
      expect(settingsOpts).toBeDefined();
      expect(settingsOpts.search).toBe(filterSelectOptions);
      expect(settingsOpts.search("quota bridge", settingsOpts.options).map((option: any) => option.value)).toContain("quotaBridge.port");
      expect(settingsOpts.search("updates", settingsOpts.options).map((option: any) => option.value)).toContain("updates.autoCheck");
      expect(h.dialogSets).toContainEqual({ size: "large" });
      settingsPending.resolve("codeMode.mcpServers");
      await flushMicrotasks(25);
      expect(mcpOpts).toBeDefined();
      expect(mcpOpts.search).toBe(filterSelectOptions);
      expect(mcpOpts.options.map((option: any) => option.value)).toEqual(["docs", "remote-api"]);
      expect(mcpOpts.options.every((option: any) => !("disabled" in option))).toBe(true);
      expect(mcpOpts.options.map((option: any) => option.footer)).toEqual(["On", "Off"]);
      expect(mcpOpts.search("cannot run in code mode", mcpOpts.options).map((option: any) => option.value)).toEqual(["remote-api"]);
      expect(h.dialogSets.filter((entry) => entry.size === "large")).toHaveLength(2);
      mcpPending.resolve(undefined);
      await run;
    } finally { cleanup(); await flushMicrotasks(); }
  });

  test("setup registers commands and slots while initial RPCs are still pending and adds no legacy settings command ids", async () => {
    const h = createHarness();
    const statusPending = deferred<any>();
    const settingsPending = deferred<any>();
    h.rpc.status = () => statusPending.promise;
    h.rpc.getSettings = () => settingsPending.promise;
    const cleanup = await plugin.setup(h.context);
    try {
      expect(h.slots).toHaveLength(4);
      expect(h.layers.find((layer) => layer.mode === "global")?.commands).toHaveLength(7);
      expect(h.layers.find((layer) => layer.mode === "global").commands.some((c: any) => String(c.id).includes("agy-settings") || String(c.id).includes("antigravity-settings"))).toBe(false);
      statusPending.resolve(baseStatus);
      settingsPending.resolve(baseSettings);
      await flushMicrotasks(25);
    } finally { cleanup(); await flushMicrotasks(10); }
  });

  test("plugin.updated re-checks opencode-quota and clears stale updateAvailable", async () => {
    const h = createHarness();
    const prefs: any = { lastCheckedAt: 0, updateAvailable: true };
    h.context.storage.store = () => [prefs, async (mutate: (d: any) => void) => { mutate(prefs); }];
    h.rpc.status = async () => ({ ...baseStatus, tui: { ...baseStatus.tui, quotaIndicator: "auto" } });
    h.rpc.getSettings = async () => ({ ...baseSettings, effective: { ...baseSettings.effective, tui: { ...baseSettings.effective.tui, quotaIndicator: "auto" } } });
    let listCalls = 0;
    h.context.client.plugin.list = async () => { listCalls += 1; return { data: [] }; };
    const cleanup = await plugin.setup(h.context);
    try {
      await flushMicrotasks(30);
      const callsAfterSetup = listCalls;
      expect(callsAfterSetup).toBe(1);
      const updateCommand = globalCommand(h, "agy-client.update.check");
      expect(updateCommand.title).toBe("Antigravity: Check for updates (update available)");
      expect(updateCommand.suggested).toBe(true);
      const handler = h.handlers.get("plugin.updated")?.[0];
      expect(handler).toBeDefined();
      handler!({});
      expect(prefs.updateAvailable).toBe(false);
      await flushMicrotasks(25);
      expect(listCalls).toBe(callsAfterSetup + 1);
      expect(updateCommand.title).toBe("Antigravity: Check for updates");
      expect(updateCommand.suggested).toBe(false);
      cleanup();
      prefs.updateAvailable = true;
      const callsBeforeStale = listCalls;
      handler!({});
      await flushMicrotasks(10);
      expect(prefs.updateAvailable).toBe(true);
      expect(listCalls).toBe(callsBeforeStale);
    } finally { cleanup(); await flushMicrotasks(10); }
  });

  test("showTextDialog uses dialog surface tokens while prompt.footer slots keep base tokens", async () => {
    const h = createHarness({ type: "session", sessionID: "sess-1" });
    h.rpc.status = async () => ({ ...baseStatus, tui: { ...baseStatus.tui, quotaIndicator: true } });
    h.rpc.getSettings = async () => ({ ...baseSettings, effective: { ...baseSettings.effective, tui: { ...baseSettings.effective.tui, quotaIndicator: true } } });
    h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" });
    const surfaceCalls: string[] = [];
    h.context.theme.surface = (name: string) => {
      surfaceCalls.push(name);
      return {
        text: { base: "#dlg-base", muted: "#dlg-muted", action: { primary: { focused: "#dlg-fg" } } },
        background: { action: { primary: { focused: "#dlg-bg" } } },
      };
    };
    const cleanup = await plugin.setup(h.context);
    try {
      await flushMicrotasks(25);
      h.handlers.get(AGY_RPC_EVENT_TYPES.quotaUpdated)?.[0]?.({ data: { entries: [{ name: "gemini", label: "Gemini", percentRemaining: 80 }], updatedAt: 123 } });
      const promptClaim = h.slots.find((entry) => entry.append === "prompt.footer");
      const promptShow = promptClaim.render({ mode: "normal", showDetails: true });
      const promptInner = promptShow.props.children(() => promptShow.props.when);
      const promptTextColors = findAll(promptInner, "text").map((node: any) => node.props.fg);
      expect(promptTextColors).toContain("#888");
      expect(promptTextColors).not.toContain("#dlg-muted");

      h.rpc.status = async () => ({ ...baseStatus, markdown: "## Status\nBody" });
      await globalCommand(h, "agy-client.status").run();
      expect(surfaceCalls).toContain("dialog");
      const tree = h.dialogShows.at(-1)!();
      const titleNode = findAll(tree, "text").find((node: any) => node.props.children === "Antigravity Status");
      expect(titleNode?.props.fg).toBe("#dlg-base");
      expect(findAll(tree, "markdown")[0]?.props.fg).toBe("#dlg-muted");
      const okBox = findAll(tree, "box").find((node: any) => node.props.backgroundColor === "#dlg-bg");
      expect(okBox).toBeDefined();
      expect(findAll(okBox, "text")[0]?.props.fg).toBe("#dlg-fg");
    } finally { cleanup(); await flushMicrotasks(10); }
  });


  test("dialog c copies NUL-stripped text with Copied feedback, falls back when unsupported, and clears feedback on close", async () => {
    const h = createHarness();
    h.context.renderer.height = 40;
    const copied: string[] = [];
    h.context.renderer.copyToClipboardOSC52 = (text: string) => { copied.push(text); return true; };
    const cleanup = await plugin.setup(h.context);
    try {
      await flushMicrotasks(25);
      h.rpc.status = async () => ({ ...baseStatus, markdown: "alpha\0beta\0gamma" });
      await globalCommand(h, "agy-client.status").run();
      let tree = h.dialogShows.at(-1)!();
      expect(tree).toBeDefined();
      let modal = h.layers.filter((layer) => layer.mode === "modal").at(-1);
      modal.commands.find((c: any) => c.bind === "c").run();
      expect(copied).toEqual(["alphabetagamma"]);
      tree = h.dialogShows.at(-1)!();
      expect(findAll(tree, "text").map((node: any) => node.props.children)).toContain("Copied");
      modal = h.layers.filter((layer) => layer.mode === "modal").at(-1);
      modal.commands.find((c: any) => c.bind === "return").run();
      tree = h.dialogShows.at(-1)!();
      expect(findAll(tree, "text").map((node: any) => node.props.children)).not.toContain("Copied");
    } finally { cleanup(); await flushMicrotasks(10); }

    const h2 = createHarness();
    const cleanup2 = await plugin.setup(h2.context);
    try {
      await flushMicrotasks(25);
      h2.rpc.status = async () => ({ ...baseStatus, markdown: "body" });
      await globalCommand(h2, "agy-client.status").run();
      h2.dialogShows.at(-1)!();
      const modal = h2.layers.filter((layer) => layer.mode === "modal").at(-1);
      modal.commands.find((c: any) => c.bind === "c").run();
      const tree = h2.dialogShows.at(-1)!();
      expect(findAll(tree, "text").map((node: any) => node.props.children)).toContain("Copy unavailable");
    } finally { cleanup2(); await flushMicrotasks(10); }
  });


  test("prompt.footer badge compacts for narrow terminals at 64, 44..63, and below 44 columns", async () => {
    const h = createHarness({ type: "session", sessionID: "sess-1" });
    const { resize } = installResizeTracking(h);
    h.rpc.status = async () => ({ ...baseStatus, tui: { ...baseStatus.tui, quotaIndicator: true } });
    h.rpc.getSettings = async () => ({ ...baseSettings, effective: { ...baseSettings.effective, tui: { ...baseSettings.effective.tui, quotaIndicator: true } } });
    h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" });
    const cleanup = await plugin.setup(h.context);
    try {
      await flushMicrotasks(25);
      const resetBase = Math.floor(Date.now() / 60_000) * 60_000;
      h.handlers.get(AGY_RPC_EVENT_TYPES.quotaUpdated)?.[0]?.({
        data: { entries: [{ name: "gemini", label: "Gemini", percentRemaining: 40, resetTimeIso: new Date(resetBase + 5 * 24 * 60 * 60_000 + 3 * 60 * 60_000 + 30 * 60_000).toISOString() }], updatedAt: 123 },
      });
      const claim = h.slots.find((entry) => entry.append === "prompt.footer");
      const whenFor = () => claim.render({ mode: "normal", showDetails: true })?.props?.when;
      expect(whenFor()).toMatchObject({ prefix: "AGY ", filled: "██", empty: "░░░", pctText: " 40%", resetText: " · 5d3h" });
      resize(64, 40);
      expect(whenFor()).toMatchObject({ prefix: "AGY ", filled: "██", empty: "░░░", pctText: " 40%", resetText: " · 5d3h" });
      resize(63, 40);
      expect(whenFor()).toMatchObject({ prefix: "AGY ", resetText: "" });
      resize(44, 40);
      expect(whenFor()).toMatchObject({ prefix: "AGY ", resetText: "" });
      resize(43, 40);
      expect(whenFor()).toMatchObject({ prefix: "", resetText: "", pctText: " 40%" });
    } finally { cleanup(); await flushMicrotasks(10); }
  });

  test("sidebar rows and home footer alert text use wrapMode none with truncate", async () => {
    const h = createHarness();
    h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" });
    const cleanup = await plugin.setup(h.context);
    try {
      await flushMicrotasks(25);
      h.handlers.get(AGY_RPC_EVENT_TYPES.quotaUpdated)?.[0]?.({ data: { entries: [{ name: "gemini", label: "Gemini", percentRemaining: 40 }], updatedAt: 123 } });
      h.handlers.get(AGY_RPC_EVENT_TYPES.stateChanged)?.[0]?.({ data: { kind: "cooldown", untilMs: Date.now() + 60_000, message: "Rate limited; retry later." } });

      const homeClaim = h.slots.find((entry) => entry.append === "home.footer.status");
      const homeShow = homeClaim.render();
      const homeAlertNode = homeShow.props.children(() => homeShow.props.when);
      expect(homeAlertNode.props).toMatchObject({ wrapMode: "none", truncate: true });

      const sidebarClaim = h.slots.find((entry) => entry.append === "sidebar.content");
      const sidebarShow = sidebarClaim.render({ sessionID: "sess-1" });
      const view = sidebarShow.props.when;
      expect(view).toBeDefined();
      const sidebarTree = sidebarShow.props.children(() => view);
      const collect = (node: any, out: any[] = []): any[] => {
        if (!node || typeof node !== "object") return out;
        out.push(node);
        const children = node.props?.children;
        for (const child of Array.isArray(children) ? children : [children]) collect(child, out);
        return out;
      };
      const forNode = collect(sidebarTree).find((node: any) => Array.isArray(node.props?.each));
      expect(forNode).toBeDefined();
      const rowTree = forNode.props.children(view.rows[0]);
      const rowTexts = findAll(rowTree, "text");
      expect(rowTexts.length).toBeGreaterThan(0);
      for (const textNode of rowTexts) expect(textNode.props).toMatchObject({ wrapMode: "none", truncate: true });
      const alertShow = collect(sidebarTree).find((node: any) => node.props?.when === view.alert);
      const alertTree = alertShow.props.children(() => view.alert);
      expect(findAll(alertTree, "text")[0]?.props).toMatchObject({ wrapMode: "none", truncate: true });
    } finally { cleanup(); await flushMicrotasks(10); }
  });

  test("durable updateAvailable from older prefs without the key is tolerated and clears after an up-to-date check", async () => {
    const h = createHarness();
    const prefs: any = { lastCheckedAt: 0 };
    h.context.storage.store = () => [prefs, async (mutate: (d: any) => void) => { mutate(prefs); }];
    const pluginEntry = { id: "opencode-agy-client", source: { type: "package", target: "opencode-agy-client@0.8.0", version: "0.8.0", outdated: false, updating: false }, state: { status: "active" } };
    h.context.client.plugin.list = async () => ({ data: [pluginEntry] });
    h.context.client.plugin.check = async () => ({ data: [pluginEntry] });
    const cleanup = await plugin.setup(h.context);
    try {
      await flushMicrotasks(25);
      const updateCommand = globalCommand(h, "agy-client.update.check");
      expect(updateCommand.title).toBe("Antigravity: Check for updates");
      expect(updateCommand.suggested).toBe(false);
      prefs.updateAvailable = true;
      expect(updateCommand.title).toBe("Antigravity: Check for updates (update available)");
      expect(updateCommand.suggested).toBe(true);
      await updateCommand.run();
      await flushMicrotasks(10);
      expect(prefs.updateAvailable).toBe(false);
      expect(updateCommand.title).toBe("Antigravity: Check for updates");
      expect(updateCommand.suggested).toBe(false);
    } finally { cleanup(); await flushMicrotasks(10); }
  });

  test("Refresh command is suggested only while requiresRefresh is true", async () => {
    const h = createHarness({ type: "session", sessionID: "sess-1" });
    const cleanup = await plugin.setup(h.context);
    try {
      await flushMicrotasks(25);
      const refreshCommand = globalCommand(h, "agy-client.refresh");
      expect(refreshCommand.suggested).toBe(false);
      h.handlers.get(AGY_RPC_EVENT_TYPES.settingsChanged)?.[0]?.({ data: { effective: baseSettings.effective, overrides: {}, requiresRefresh: true } });
      expect(refreshCommand.suggested).toBe(true);
      await refreshCommand.run();
      await flushMicrotasks(10);
      expect(refreshCommand.suggested).toBe(false);
    } finally { cleanup(); await flushMicrotasks(10); }
  });

  test("session.composer.top returns a reactive Show node whose when is null normally, gates blocked on the agy model, and prioritizes blocked over refresh and update", async () => {
    const h = createHarness({ type: "session", sessionID: "sess-1" });
    const prefs: any = { lastCheckedAt: 0, updateAvailable: false };
    h.context.storage.store = () => [prefs, async (mutate: (d: any) => void) => { mutate(prefs); }];
    let model: any = { providerID: "other", modelID: "gpt-5" };
    h.context.ui.model.current = () => model;
    let statusCalls = 0;
    let resetCalls = 0;
    h.rpc.status = async () => { statusCalls += 1; return { ...baseStatus, markdown: "## Status" }; };
    h.rpc.reset = async () => { resetCalls += 1; return { reset: true }; };
    const cleanup = await plugin.setup(h.context);
    try {
      await flushMicrotasks(30);
      const claim = h.slots.find((entry) => entry.append === "session.composer.top");
      expect(claim).toBeDefined();
      const initialShow = claim.render({ sessionID: "sess-1" });
      expect(initialShow?.props?.when).toBeNull();
      expect(typeof initialShow?.props?.children).toBe("function");
      h.handlers.get(AGY_RPC_EVENT_TYPES.stateChanged)?.[0]?.({ data: { kind: "cooldown", untilMs: Date.now() + 60_000, message: "Rate limited; retry later." } });
      h.handlers.get(AGY_RPC_EVENT_TYPES.settingsChanged)?.[0]?.({ data: { effective: baseSettings.effective, overrides: {}, requiresRefresh: true } });
      prefs.updateAvailable = true;
      const gatedShow = claim.render({ sessionID: "sess-1" });
      expect(gatedShow.props.when).toMatchObject({ kind: "refresh" });
      expect(gatedShow.props.when.text).toContain("settings changed");
      const gated = gatedShow.props.children(() => gatedShow.props.when);
      expect(findAll(gated, "text")[0]?.props.children).toContain("settings changed");
      model = { providerID: "agy-client", modelID: "gemini-3" };
      const blockedShow = claim.render({ sessionID: "sess-1" });
      expect(blockedShow.props.when).toMatchObject({ kind: "blocked" });
      const blocked = blockedShow.props.children(() => blockedShow.props.when);
      const blockedText = findAll(blocked, "text")[0];
      expect(blockedText?.props.children).toContain("Rate limited");
      expect(blockedText?.props).toMatchObject({ wrapMode: "none", truncate: true });
      const statusBaseline = statusCalls;
      const dialogsBaseline = h.dialogShows.length;
      blocked.props.onMouseUp();
      await flushMicrotasks(25);
      expect(statusCalls).toBe(statusBaseline + 1);
      expect(h.dialogShows.length).toBe(dialogsBaseline + 1);
      expect(resetCalls).toBe(0);
      h.handlers.get(AGY_RPC_EVENT_TYPES.stateChanged)?.[0]?.({ data: { kind: "none" } });
      expect(claim.render({ sessionID: "sess-1" })?.props?.when).toMatchObject({ kind: "refresh" });
    } finally { cleanup(); await flushMicrotasks(10); }
  });

  test("session.composer.top refresh and update banners run their click actions and return to a null when when normal", async () => {
    const h = createHarness({ type: "session", sessionID: "sess-1" });
    const prefs: any = { lastCheckedAt: 0, updateAvailable: true };
    h.context.storage.store = () => [prefs, async (mutate: (d: any) => void) => { mutate(prefs); }];
    const resetInputs: any[] = [];
    h.rpc.reset = async (input: any) => { resetInputs.push(input); return { reset: true, sessionID: input?.sessionID }; };
    let listCalls = 0;
    h.context.client.plugin.list = async () => { listCalls += 1; return { data: [] }; };
    const cleanup = await plugin.setup(h.context);
    try {
      await flushMicrotasks(30);
      const claim = h.slots.find((entry) => entry.append === "session.composer.top");
      expect(claim.render({ sessionID: "sess-1" })?.props?.when).toMatchObject({ kind: "update" });
      h.handlers.get(AGY_RPC_EVENT_TYPES.settingsChanged)?.[0]?.({ data: { effective: baseSettings.effective, overrides: {}, requiresRefresh: true } });
      const refreshShow = claim.render({ sessionID: "sess-1" });
      expect(refreshShow.props.when).toMatchObject({ kind: "refresh" });
      const refreshBanner = refreshShow.props.children(() => refreshShow.props.when);
      expect(findAll(refreshBanner, "text")[0]?.props.children).toContain("settings changed");
      refreshBanner.props.onMouseUp();
      await flushMicrotasks(25);
      expect(resetInputs).toEqual([{ sessionID: "sess-1" }]);

      const updateShow = claim.render({ sessionID: "sess-1" });
      expect(updateShow.props.when).toMatchObject({ kind: "update" });
      const updateBanner = updateShow.props.children(() => updateShow.props.when);
      expect(findAll(updateBanner, "text")[0]?.props.children).toContain("update available");
      const listBaseline = listCalls;
      updateBanner.props.onMouseUp();
      await flushMicrotasks(25);
      expect(listCalls).toBeGreaterThan(listBaseline);
      expect(prefs.updateAvailable).toBe(false);
      expect(claim.render({ sessionID: "sess-1" })?.props?.when).toBeNull();
      expect(typeof claim.render({ sessionID: "sess-1" })?.props?.children).toBe("function");
    } finally { cleanup(); await flushMicrotasks(10); }
  });

  test("startup dispatches rpc.status and rpc.getSettings concurrently", async () => {
    const h = createHarness({ type: "session", sessionID: "sess-1" });
    let resolveStatus!: (value: any) => void;
    let statusResolved = false;
    let getSettingsCalledBeforeStatusResolved = false;
    h.rpc.status = () => new Promise((resolve) => {
      resolveStatus = (value) => {
        statusResolved = true;
        resolve(value);
      };
    });
    const originalGetSettings = h.rpc.getSettings;
    h.rpc.getSettings = async (input: any) => {
      if (!statusResolved) getSettingsCalledBeforeStatusResolved = true;
      return originalGetSettings(input);
    };
    const cleanup = await plugin.setup(h.context);
    try {
      await flushMicrotasks(10);
      expect(getSettingsCalledBeforeStatusResolved).toBe(true);
      resolveStatus({ tui: {} });
      await flushMicrotasks(20);
    } finally { cleanup(); await flushMicrotasks(10); }
  });

  test("resize handler skips identical dimensions and hydrateInitialState passes location options without redundant inactive writes", async () => {
    const h = createHarness({ type: "session", sessionID: "sess-1" });
    const resizeHandlers: Array<(width?: unknown, height?: unknown) => void> = [];
    h.context.renderer.width = 100;
    h.context.renderer.height = 30;
    h.context.renderer.on = (event: string, handler: (width?: unknown, height?: unknown) => void) => {
      if (event === "resize") resizeHandlers.push(handler);
    };
    const statusCalls: Array<{ input: any; opts: any }> = [];
    const settingsCalls: Array<{ input: any; opts: any }> = [];
    let quotaUpdates = 0;
    const origMemory = h.context.storage.memory;
    const storedQuota = { entries: [] as any[], alert: undefined as string | undefined, block: undefined as any };
    h.context.storage.memory = (key: string, opts: any) => {
      if (key === "agy-quota-indicator") {
        return [storedQuota, (mutate: (d: any) => void) => { quotaUpdates += 1; mutate(storedQuota); }];
      }
      return origMemory(key, opts);
    };
    h.rpc.status = async (input: any, opts: any) => {
      statusCalls.push({ input, opts });
      return baseStatus;
    };
    h.rpc.getSettings = async (input: any, opts: any) => {
      settingsCalls.push({ input, opts });
      return baseSettings;
    };
    h.context.data.session.get = (id: string) => (id === "sess-1" ? { location: { directory: "/custom" } } : undefined);

    const cleanup = await plugin.setup(h.context);
    try {
      await flushMicrotasks(20);
      expect(statusCalls[0]?.opts).toEqual({ location: { directory: "/custom" } });
      expect(settingsCalls[0]?.opts).toEqual({ location: { directory: "/custom" } });
      expect(quotaUpdates).toBe(0);
      expect(storedQuota.block).toBeUndefined();
      expect(storedQuota.alert).toBeUndefined();

      expect(resizeHandlers).toHaveLength(1);
      resizeHandlers[0]!(100, 30);
      resizeHandlers[0]!(120, 40);

      const updateAuto = globalCommand(h, "agy-client.update.auto");
      const titleDesc = Object.getOwnPropertyDescriptor(updateAuto, "title");
      expect(typeof titleDesc?.get).toBe("function");
      expect(updateAuto.title).toContain("Off");
    } finally { cleanup(); await flushMicrotasks(10); }
  });

  test("hydrateInitialState clears stale memory block and alert when status reports kind none", async () => {
    for (const staleBlock of [
      { kind: "tos_disabled", message: "stale" },
      { kind: "cooldown", untilMs: Date.now() + 60_000, message: "Antigravity cooldown active." },
    ]) {
      const h = createHarness({ type: "home" });
      const storedQuota = {
        entries: [] as any[],
        alert: "stale alert" as string | undefined,
        block: staleBlock as any,
      };
      let quotaUpdates = 0;
      const origMemory = h.context.storage.memory;
      h.context.storage.memory = (key: string, opts: any) => {
        if (key === "agy-quota-indicator") {
          return [storedQuota, (mutate: (d: any) => void) => { quotaUpdates += 1; mutate(storedQuota); }];
        }
        return origMemory(key, opts);
      };
      h.rpc.status = async () => ({ ...baseStatus, block: { kind: "none" } });
      const cleanup = await plugin.setup(h.context);
      try {
        await flushMicrotasks(20);
        expect(quotaUpdates).toBe(1);
        expect(storedQuota.block).toBeUndefined();
        expect(storedQuota.alert).toBeUndefined();
      } finally { cleanup(); await flushMicrotasks(10); }
    }
  });

  test("background quota polling waits for hydrated settings and manual quota still runs immediately", async () => {
    const h = createHarness({ type: "session", sessionID: "sess-1" });
    h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" });
    let quotaCalls = 0;
    h.rpc.quota = async () => { quotaCalls += 1; return { text: "", entries: [] }; };
    h.rpc.getSettings = async () => ({
      ...baseSettings,
      effective: { ...baseSettings.effective, tui: { quotaIndicator: false, sidebar: false, commands: true } },
    });
    const cleanup = await plugin.setup(h.context);
    try {
      await flushMicrotasks(25);
      expect(quotaCalls).toBe(0);
      await globalCommand(h, "agy-client.quota").run();
      await flushMicrotasks(10);
      expect(quotaCalls).toBe(1);
      expect(h.dialogShows).toHaveLength(1);
    } finally { cleanup(); await flushMicrotasks(10); }
  });

  test("runQuota error restores the quota polling timer and clears the previous wake", async () => {
    const h = createHarness();
    h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" });
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const timers: Array<{ fn: () => void; delay: number; cleared: boolean }> = [];
    globalThis.setTimeout = ((fn: any, delay?: number) => {
      const timer = { fn: () => { timer.cleared = true; fn(); }, delay: delay ?? 0, cleared: false };
      timers.push(timer);
      return timer as any;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle: any) => { if (handle && typeof handle === "object") handle.cleared = true; }) as typeof clearTimeout;
    let quotaCalls = 0;
    h.rpc.quota = async () => {
      quotaCalls += 1;
      if (quotaCalls === 1) return { text: "", entries: [] };
      throw new Error("Network glitch");
    };
    const cleanup = await plugin.setup(h.context);
    try {
      await flushMicrotasks(25);
      expect(quotaCalls).toBe(1);
      const pendingBefore = timers.filter((timer) => !timer.cleared);
      expect(pendingBefore).toHaveLength(1);
      const previousWake = pendingBefore[0]!;
      await globalCommand(h, "agy-client.quota").run();
      await flushMicrotasks(10);
      expect(quotaCalls).toBe(2);
      expect(h.toasts.at(-1)).toMatchObject({ title: "Antigravity Quota", message: "Network glitch", variant: "error" });
      expect(previousWake.cleared).toBe(true);
      const pendingAfter = timers.filter((timer) => !timer.cleared);
      expect(pendingAfter).toHaveLength(1);
      expect(pendingAfter[0]).not.toBe(previousWake);
      expect(pendingAfter[0]!.delay).toBeGreaterThan(0);
      expect(pendingAfter[0]!.delay).toBeLessThanOrEqual(300_000);
    } finally {
      cleanup();
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      await flushMicrotasks(10);
    }
  });

  test("duplicate settings_changed content skips reapplying requiresRefresh while changed content reapplies", async () => {
    const h = createHarness({ type: "session", sessionID: "sess-1" });
    const cleanup = await plugin.setup(h.context);
    try {
      await flushMicrotasks(25);
      const banner = () => h.slots.find((slot: any) => slot.append === "session.composer.top")!.render().props.when as any;
      expect(banner()).toBeNull();
      const eventPayload = { effective: baseSettings.effective, overrides: {}, requiresRefresh: true, changedKeys: ["tui.sidebar"] };
      h.handlers.get(AGY_RPC_EVENT_TYPES.settingsChanged)?.[0]?.({ data: { ...eventPayload, updatedAt: 101 } });
      expect(banner()).toMatchObject({ kind: "refresh" });
      await globalCommand(h, "agy-client.refresh").run();
      await flushMicrotasks(10);
      expect(banner()).toBeNull();
      h.handlers.get(AGY_RPC_EVENT_TYPES.settingsChanged)?.[0]?.({ data: { ...eventPayload, updatedAt: 999 } });
      expect(banner()).toBeNull();
      h.handlers.get(AGY_RPC_EVENT_TYPES.settingsChanged)?.[0]?.({
        data: { effective: baseSettings.effective, overrides: {}, requiresRefresh: true, changedKeys: ["tui.commands"] },
      });
      expect(banner()).toMatchObject({ kind: "refresh" });
    } finally { cleanup(); await flushMicrotasks(10); }
  });

  test("markdown style loads lazily on the first markdown dialog and rebuilds only for new token references", async () => {
    coreState.calls = []; coreState.styles = []; solidState.effects = [];
    const h = createHarness();
    let headingReads = 0;
    const headingToken: Record<string, string> = {};
    Object.defineProperty(headingToken, "color", { enumerable: true, get: () => { headingReads += 1; return "#abc"; } });
    h.context.theme.markdown.heading = headingToken;
    const cleanup = await plugin.setup(h.context);
    try {
      await flushMicrotasks(25);
      expect(coreState.calls).toHaveLength(0);
      await globalCommand(h, "agy-client.quota").run();
      await flushMicrotasks(10);
      expect(coreState.calls).toHaveLength(0);
      expect(findAll(h.dialogShows.at(-1)!(), "markdown")).toHaveLength(0);
      solidState.effects.at(-1)!();
      await flushMicrotasks(10);
      expect(coreState.calls).toHaveLength(0);
      h.rpc.status = async () => ({ ...baseStatus, markdown: "## Status\nBody" });
      await globalCommand(h, "agy-client.status").run();
      await flushMicrotasks(10);
      expect(coreState.calls).toHaveLength(1);
      expect(coreState.calls[0]?.styles["markup.heading"]).toEqual({ bold: true, fg: { color: "#abc" } });
      const tree = h.dialogShows.at(-1)!();
      expect(findAll(tree, "markdown")).toHaveLength(1);
      expect(findAll(tree, "markdown")[0]?.props.syntaxStyle).toBe(coreState.styles[0]);
      await globalCommand(h, "agy-client.status").run();
      await flushMicrotasks(10);
      expect(coreState.calls).toHaveLength(1);
      const readsAfterLoad = headingReads;
      expect(readsAfterLoad).toBeGreaterThan(0);
      const markdownEffect = solidState.effects.at(-1)!;
      markdownEffect();
      markdownEffect();
      await flushMicrotasks(10);
      expect(headingReads).toBe(readsAfterLoad);
      expect(coreState.calls).toHaveLength(1);
      h.context.theme.markdown.heading = { color: "#def" };
      markdownEffect();
      await flushMicrotasks(10);
      expect(coreState.calls).toHaveLength(2);
      expect(coreState.calls[1]?.styles["markup.heading"]).toEqual({ bold: true, fg: { color: "#def" } });
    } finally { cleanup(); await flushMicrotasks(10); }
  });

  test("consolidated quota trigger schedules one wake, pauses under cooldown and ToS, and resumes cleanly", async () => {
    const h = createHarness();
    h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" });
    let quotaCalls = 0;
    h.rpc.quota = async () => { quotaCalls += 1; return { text: "", entries: [] }; };
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const timers: Array<{ fn: () => void; delay: number; cleared: boolean }> = [];
    globalThis.setTimeout = ((fn: any, delay?: number) => {
      const timer = { fn: () => fn(), delay: delay ?? 0, cleared: false };
      const innerFn = timer.fn;
      timer.fn = () => { timer.cleared = true; innerFn(); };
      timers.push(timer);
      return timer as any;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle: any) => { if (handle && typeof handle === "object") handle.cleared = true; }) as typeof clearTimeout;
    const pendingWakes = () => timers.filter((timer) => !timer.cleared);
    const fireLatestWake = () => pendingWakes().at(-1)?.fn();
    const cleanup = await plugin.setup(h.context);
    try {
      await flushMicrotasks(25);
      expect(quotaCalls).toBe(1);
      expect(pendingWakes()).toHaveLength(1);
      expect(pendingWakes()[0]!.delay).toBeGreaterThan(0);
      expect(pendingWakes()[0]!.delay).toBeLessThanOrEqual(300_000);
      fireLatestWake();
      await flushMicrotasks(10);
      expect(quotaCalls).toBe(1);
      expect(pendingWakes()).toHaveLength(1);
      h.handlers.get(AGY_RPC_EVENT_TYPES.stateChanged)?.[0]?.({
        data: { kind: "cooldown", untilMs: Date.now() + 60_000, message: "Rate limited; retry later." },
      });
      await flushMicrotasks(10);
      expect(pendingWakes()).toHaveLength(1);
      expect(pendingWakes()[0]!.delay).toBeLessThanOrEqual(60_000);
      fireLatestWake();
      await flushMicrotasks(10);
      expect(quotaCalls).toBe(1);
      h.handlers.get(AGY_RPC_EVENT_TYPES.stateChanged)?.[0]?.({ data: { kind: "none" } });
      await flushMicrotasks(25);
      expect(quotaCalls).toBe(2);
      expect(pendingWakes()).toHaveLength(1);
      expect(pendingWakes()[0]!.delay).toBeLessThanOrEqual(300_000);
      h.handlers.get(AGY_RPC_EVENT_TYPES.stateChanged)?.[0]?.({
        data: { kind: "tos_disabled", message: "Account disabled for Terms of Service violation." },
      });
      await flushMicrotasks(10);
      expect(quotaCalls).toBe(2);
      expect(pendingWakes()).toHaveLength(0);
      h.handlers.get(AGY_RPC_EVENT_TYPES.stateChanged)?.[0]?.({ data: { kind: "none" } });
      await flushMicrotasks(25);
      expect(quotaCalls).toBe(3);
      expect(pendingWakes()).toHaveLength(1);
      expect(pendingWakes()[0]!.delay).toBeLessThanOrEqual(300_000);
    } finally {
      cleanup();
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      await flushMicrotasks(10);
    }
  });


  test("cooldown wake-up arms only while the agy model is active on an active quota surface", async () => {
    solidState.effects = [];
    const h = createHarness();
    let model: any = { providerID: "agy-client", modelID: "gemini-3" };
    h.context.ui.model.current = () => model;
    let quotaCalls = 0;
    h.rpc.quota = async () => { quotaCalls += 1; return { text: "", entries: [] }; };
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const timers: Array<{ fn: () => void; delay: number; cleared: boolean }> = [];
    globalThis.setTimeout = ((fn: any, delay?: number) => {
      const timer = { fn: () => fn(), delay: delay ?? 0, cleared: false };
      const innerFn = timer.fn;
      timer.fn = () => { timer.cleared = true; innerFn(); };
      timers.push(timer);
      return timer as any;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle: any) => { if (handle && typeof handle === "object") handle.cleared = true; }) as typeof clearTimeout;
    const pendingWakes = () => timers.filter((timer) => !timer.cleared);
    const cleanup = await plugin.setup(h.context);
    try {
      await flushMicrotasks(25);
      expect(quotaCalls).toBe(1);
      const quotaEffect = solidState.effects[0]!;
      expect(quotaEffect).toBeDefined();
      h.handlers.get(AGY_RPC_EVENT_TYPES.stateChanged)?.[0]?.({
        data: { kind: "cooldown", untilMs: Date.now() + 60_000, message: "Rate limited; retry later." },
      });
      await flushMicrotasks(10);
      expect(pendingWakes()).toHaveLength(1);
      expect(pendingWakes()[0]!.delay).toBeGreaterThan(0);
      expect(pendingWakes()[0]!.delay).toBeLessThanOrEqual(60_000);
      model = { providerID: "other", modelID: "gpt-5" };
      quotaEffect();
      await flushMicrotasks(10);
      expect(quotaCalls).toBe(1);
      expect(pendingWakes()).toHaveLength(0);
      model = { providerID: "agy-client", modelID: "gemini-3" };
      quotaEffect();
      await flushMicrotasks(10);
      expect(pendingWakes()).toHaveLength(1);
      expect(pendingWakes()[0]!.delay).toBeGreaterThan(0);
      expect(pendingWakes()[0]!.delay).toBeLessThanOrEqual(60_000);
      h.handlers.get(AGY_RPC_EVENT_TYPES.settingsChanged)?.[0]?.({
        data: { effective: { ...baseSettings.effective, tui: { quotaIndicator: false, sidebar: false, commands: true } }, overrides: {}, requiresRefresh: false },
      });
      quotaEffect();
      await flushMicrotasks(10);
      expect(pendingWakes()).toHaveLength(0);
      h.handlers.get(AGY_RPC_EVENT_TYPES.settingsChanged)?.[0]?.({
        data: { effective: { ...baseSettings.effective, tui: { quotaIndicator: false, sidebar: true, commands: true } }, overrides: {}, requiresRefresh: false },
      });
      quotaEffect();
      await flushMicrotasks(10);
      expect(pendingWakes()).toHaveLength(1);
      expect(pendingWakes()[0]!.delay).toBeGreaterThan(0);
      expect(pendingWakes()[0]!.delay).toBeLessThanOrEqual(60_000);
      expect(quotaCalls).toBe(1);
    } finally {
      cleanup();
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      await flushMicrotasks(10);
    }
  });

  test("showTextDialog clears copy timers on close, onClose, and unmount without retaining closed dialog cleanups", async () => {
    const h = createHarness();
    h.context.renderer.height = 40;
    h.context.renderer.copyToClipboardOSC52 = () => true;
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    let nextTimerId = 1;
    const clearedIds: number[] = [];
    const activeIds = new Set<number>();
    globalThis.setTimeout = (((_fn: any, delay?: number) => {
      if (delay === 2000) {
        const id = nextTimerId++;
        activeIds.add(id);
        return { id, unref() {} } as any;
      }
      return realSetTimeout(_fn, delay);
    }) as any);
    globalThis.clearTimeout = (((handle: any) => {
      if (handle && typeof handle.id === "number") {
        clearedIds.push(handle.id);
        activeIds.delete(handle.id);
        return;
      }
      realClearTimeout(handle);
    }) as any);

    const cleanup = await plugin.setup(h.context);
    try {
      await flushMicrotasks(25);
      h.rpc.status = async () => ({ ...baseStatus, markdown: "body" });

      for (let i = 0; i < 5; i += 1) {
        await globalCommand(h, "agy-client.status").run();
        h.dialogShows.at(-1)!();
        const modal = h.layers.filter((layer) => layer.mode === "modal").at(-1);
        modal.commands.find((c: any) => c.bind === "c").run();
        if (i % 2 === 0) modal.commands.find((c: any) => c.bind === "return").run();
        else h.dialogCloses.at(-1)!?.();
      }
      expect(clearedIds).toHaveLength(5);
      expect(activeIds.size).toBe(0);

      // Copy twice in one open dialog; unmount must still clear the latest timer.
      await globalCommand(h, "agy-client.status").run();
      h.dialogShows.at(-1)!();
      const openModal = h.layers.filter((layer) => layer.mode === "modal").at(-1);
      openModal.commands.find((c: any) => c.bind === "c").run();
      openModal.commands.find((c: any) => c.bind === "c").run();
      expect(activeIds.size).toBe(1);
    } finally {
      cleanup();
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      await flushMicrotasks(10);
    }
    expect(activeIds.size).toBe(0);
    expect(clearedIds).toHaveLength(7);
  });

  test("quota_updated reuses stored entry identities and skips store writes when entries, block, and alert are unchanged", async () => {
    const h = createHarness({ type: "session", sessionID: "sess-1" });
    const storedQuota = { entries: [] as any[], alert: undefined as string | undefined, block: undefined as any };
    let quotaUpdates = 0;
    const origMemory = h.context.storage.memory;
    h.context.storage.memory = (key: string, opts: any) => {
      if (key === "agy-quota-indicator") {
        return [storedQuota, (mutate: (d: any) => void) => { quotaUpdates += 1; mutate(storedQuota); }];
      }
      return origMemory(key, opts);
    };
    const cleanup = await plugin.setup(h.context);
    try {
      await flushMicrotasks(25);
      const entries = [
        { name: "gemini", label: "Gemini", percentRemaining: 40, resetTimeIso: new Date(Date.now() + 3_600_000).toISOString() },
        { name: "claude", label: "Claude", percentRemaining: 70, window: "weekly" },
      ];
      const emitQuota = () => h.handlers.get(AGY_RPC_EVENT_TYPES.quotaUpdated)?.[0]?.({ data: { entries, updatedAt: Date.now() } });
      emitQuota();
      const firstEntries = storedQuota.entries;
      const firstEntry = firstEntries[0];
      expect(quotaUpdates).toBe(1);
      expect(firstEntries).not.toBe(entries);
      expect(firstEntry).not.toBe(entries[0]);

      emitQuota();
      expect(quotaUpdates).toBe(1);
      expect(storedQuota.entries).toBe(firstEntries);
      expect(storedQuota.entries[0]).toBe(firstEntry);

      h.handlers.get(AGY_RPC_EVENT_TYPES.stateChanged)?.[0]?.({
        data: { kind: "cooldown", untilMs: Date.now() + 60_000, message: "Rate limited; retry later." },
      });
      expect(quotaUpdates).toBe(2);
      expect(storedQuota.entries).toBe(firstEntries);
      expect(storedQuota.entries[0]).toBe(firstEntry);
    } finally { cleanup(); await flushMicrotasks(10); }
  });

  test("hydrateInitialState skips an immediate quota RPC when quota_updated arrived during hydration", async () => {
    const h = createHarness({ type: "session", sessionID: "sess-1" });
    h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" });
    h.rpc.status = async () => ({ ...baseStatus, tui: { ...baseStatus.tui, quotaIndicator: true } });
    const settingsPending = deferred<any>();
    h.rpc.getSettings = () => settingsPending.promise;
    let quotaCalls = 0;
    h.rpc.quota = async () => { quotaCalls += 1; return { text: "", entries: [] }; };
    const cleanup = await plugin.setup(h.context);
    try {
      await flushMicrotasks(5);
      h.handlers.get(AGY_RPC_EVENT_TYPES.quotaUpdated)?.[0]?.({
        data: {
          entries: [{ name: "gemini", label: "Gemini", percentRemaining: 80 }],
          updatedAt: Date.now() - 600_000,
        },
      });
      settingsPending.resolve({
        ...baseSettings,
        effective: { ...baseSettings.effective, tui: { ...baseSettings.effective.tui, quotaIndicator: true } },
      });
      await flushMicrotasks(25);
      expect(quotaCalls).toBe(0);
    } finally { cleanup(); await flushMicrotasks(10); }
  });
});
