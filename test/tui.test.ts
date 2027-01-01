import { describe, expect, test } from "bun:test";
import { AGY_RPC_EVENT_TYPES } from "../src/rpc-events.js";
import { QUOTA_REFRESH_INTERVAL_MS, SESSION_RESET_TOAST_MESSAGE, filterSelectOptions } from "../src/tui-helpers.js";
import { createFakeTuiContext, deferred, findAll, flushMicrotasks, globalCommand, registerTuiModuleMocks } from "./helpers/tui-harness.ts";

const { core: coreState, solid: solidState } = registerTuiModuleMocks();
const { default: plugin } = await import("../src/tui.tsx");

const baseStatus = { summary: "ok", tui: { enabled: true, commands: true, quotaIndicator: false, sidebar: true } };
const baseSettings = { effective: { tui: { quotaIndicator: false, sidebar: true, commands: true }, updates: { autoCheck: false } }, overrides: {}, availableMcpServers: [], updatedAt: 1 };
const sessionRouter = { type: "session", sessionID: "sess-1" };
function createHarness(router: any = { type: "home" }) {
  const rpc: Record<string, (...args: any[]) => Promise<any>> = {
    status: async () => baseStatus, getSettings: async () => baseSettings, quota: async () => ({ text: "", entries: [] }),
    reset: async (input: any) => ({ reset: true, sessionID: input?.sessionID }), updateSettings: async () => baseSettings, resetSettings: async () => baseSettings,
  };
  const h = createFakeTuiContext({ router, rpc });
  const handlers = {
    get(type: string) {
      const set = h.handlers.get(type);
      return set ? [...set] : undefined;
    },
  };
  return { ...h, handlers };
}
type Harness = ReturnType<typeof createHarness>;
type FakeTimers = ReturnType<typeof installFakeTimers>;
type FakeClock = ReturnType<typeof installFakeClock>;
function installResizeTracking(h: Harness) {
  const resizeHandlers = new Set<(width?: unknown, height?: unknown) => void>();
  const counts = { on: 0, off: 0 };
  h.context.renderer.width = 80;
  h.context.renderer.height = 40;
  h.context.renderer.on = (event: string, handler: (width?: unknown, height?: unknown) => void) => { if (event === "resize") { counts.on += 1; resizeHandlers.add(handler); } };
  h.context.renderer.off = (event: string, handler: (width?: unknown, height?: unknown) => void) => { if (event === "resize") { counts.off += 1; resizeHandlers.delete(handler); } };
  return {
    resizeHandlers,
    counts,
    resize: (width: number, height: number) => {
      for (const handler of [...resizeHandlers]) handler(width, height);
    },
  };
}
function installFakeTimers() {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const timers: Array<{ fn: () => void; delay: number; cleared: boolean }> = [];
  globalThis.setTimeout = ((fn: any, delay?: number) => {
    const timer = { fn: () => fn(), delay: delay ?? 0, cleared: false };
    const inner = timer.fn;
    timer.fn = () => { timer.cleared = true; inner(); };
    timers.push(timer);
    return timer as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle: any) => { if (handle && typeof handle === "object") handle.cleared = true; }) as typeof clearTimeout;
  return {
    timers,
    pending: () => timers.filter((timer) => !timer.cleared),
    restore: () => { globalThis.setTimeout = realSetTimeout; globalThis.clearTimeout = realClearTimeout; },
  };
}
function installFakeClock() {
  const fakeTimers = installFakeTimers();
  const realDateNow = Date.now;
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  let now = realDateNow();
  Date.now = () => now;
  const intervals: Array<{ fn: () => void; delay: number; cleared: boolean; unrefCalls: number; unref: () => void }> = [];
  globalThis.setInterval = ((fn: () => void, delay?: number) => {
    const handle = { fn: () => fn(), delay: delay ?? 0, cleared: false, unrefCalls: 0, unref() { handle.unrefCalls += 1; } };
    intervals.push(handle);
    return handle as unknown as ReturnType<typeof setInterval>;
  }) as unknown as typeof setInterval;
  globalThis.clearInterval = ((handle: unknown) => {
    if (handle && typeof handle === "object") (handle as { cleared: boolean }).cleared = true;
  }) as unknown as typeof clearInterval;
  return {
    now: () => now,
    setNow: (value: number) => { now = value; },
    timers: fakeTimers.timers,
    intervals,
    restore: () => { Date.now = realDateNow; globalThis.setInterval = realSetInterval; globalThis.clearInterval = realClearInterval; fakeTimers.restore(); },
  };
}
function captureTimeouts(delay: number) {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let scheduled: (() => void) | undefined;
  globalThis.setTimeout = ((fn: any, ms?: number) => {
    if (ms === delay) scheduled = () => fn();
    return { unref: () => {} } as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = (() => {}) as typeof clearTimeout;
  return {
    getScheduled: () => scheduled,
    restore: () => { globalThis.setTimeout = realSetTimeout; globalThis.clearTimeout = realClearTimeout; },
  };
}
function captureQuotaMemory(h: Harness) {
  const captured: { current: any } = { current: undefined };
  const origMemory = h.context.storage.memory;
  h.context.storage.memory = (key: string, opts: any) => {
    if (key !== "agy-quota-indicator") return origMemory(key, opts);
    captured.current = opts.initial;
    return [opts.initial, (mutate: (d: any) => void) => { mutate(opts.initial); }];
  };
  return captured;
}
function installQuotaMemory(h: Harness, initial?: any) {
  const stored: { entries: any[]; alert: string | undefined; block: any } = initial ?? { entries: [], alert: undefined, block: undefined };
  let updates = 0;
  const origMemory = h.context.storage.memory;
  h.context.storage.memory = (key: string, opts: any) => {
    if (key === "agy-quota-indicator") return [stored, (mutate: (d: any) => void) => { updates += 1; mutate(stored); }];
    return origMemory(key, opts);
  };
  return { stored, get updates() { return updates; } };
}
function emitState(h: Harness, data: any) { h.handlers.get(AGY_RPC_EVENT_TYPES.stateChanged)?.[0]?.({ data }); }
function emitQuotaUpdated(h: Harness, entries: any[], updatedAt = Date.now()) { h.handlers.get(AGY_RPC_EVENT_TYPES.quotaUpdated)?.[0]?.({ data: { entries, updatedAt } }); }
function emitSettings(h: Harness, data: any) { h.handlers.get(AGY_RPC_EVENT_TYPES.settingsChanged)?.[0]?.({ data }); }
function emitSettingsAll(h: Harness, data: any) {
  for (const handler of h.handlers.get(AGY_RPC_EVENT_TYPES.settingsChanged) ?? []) handler({ type: AGY_RPC_EVENT_TYPES.settingsChanged, data });
}
function createSettingsDialogDriver(h: Harness, selections: Array<string | undefined>, promptInputs: Array<string | undefined> = []) {
  const patches: any[] = [];
  const selectOpts: any[] = [];
  const promptOpts: any[] = [];
  let promptCalls = 0;
  h.rpc.updateSettings = async (patch: any) => { patches.push(patch); return baseSettings; };
  h.context.ui.dialog.prompt = async (opts: any) => { promptCalls += 1; promptOpts.push(opts); return promptInputs.shift(); };
  h.context.ui.dialog.select = async (opts: any) => { selectOpts.push(opts); return selections.shift(); };
  return { patches, selectOpts, promptOpts, get promptCalls() { return promptCalls; } };
}
type TuiTestOptions = {
  flush?: number;
  setup?: (h: Harness, clock: FakeClock, timers: FakeTimers) => void;
  before?: (h: Harness) => (() => void) | void;
  after?: (h: Harness, clock: FakeClock, timers: FakeTimers) => Promise<void> | void;
  clock?: boolean;
  timers?: boolean;
  autoCleanup?: boolean;
};
async function runTui(
  router: any,
  opts: TuiTestOptions,
  body: (h: Harness, cleanup: () => void, clock: FakeClock, timers: FakeTimers) => Promise<void> | void,
) {
  const clock = opts.clock ? installFakeClock() : undefined;
  const timers = opts.timers ? installFakeTimers() : undefined;
  const h = createHarness(router);
  const restore = opts.before?.(h);
  opts.setup?.(h, clock!, timers!);
  let cleanup: (() => void) | undefined;
  try {
    cleanup = await plugin.setup(h.context);
    await body(h, cleanup, clock!, timers!);
  } finally {
    restore?.();
    if (opts.autoCleanup !== false) cleanup?.();
    clock?.restore();
    timers?.restore();
    await flushMicrotasks(opts.flush ?? 10);
    await opts.after?.(h, clock!, timers!);
  }
}
function tuiTest(
  name: string,
  router: any,
  body: (h: Harness, cleanup: () => void, clock: FakeClock, timers: FakeTimers) => Promise<void> | void,
  opts: TuiTestOptions = {},
) {
  test(name, () => runTui(router, opts, body));
}

describe("src/tui.tsx", () => {
  tuiTest("setup registers slots, global commands with runs, and defers markdown syntax style until the first markdown dialog", undefined, async (h) => {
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
  }, { flush: 1, setup: () => { coreState.calls = []; coreState.styles = []; } });
  tuiTest("cleanup idles renderer and destroys style, suppressing an in-flight status RPC", undefined, async (h, cleanup) => {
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
  }, { autoCleanup: false, flush: 0, setup: () => { coreState.calls = []; coreState.styles = []; } });
  tuiTest("status renders markdown with terminal-height maxHeight; refresh and session_reset toasts carry sessionID", sessionRouter, async (h) => {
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
  }, { flush: 1, setup: (h) => { h.context.renderer.width = 80; h.context.renderer.height = 40; } });
  {
    let track!: ReturnType<typeof installResizeTracking>;
    tuiTest("terminal resize listener is shared across dialogs, updates dialog height, and detaches on dispose", undefined, async (h) => {
      const { resizeHandlers, counts, resize } = track;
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
    }, { flush: 1, setup: (h) => { track = installResizeTracking(h); },
      after: () => {
        expect(track.resizeHandlers.size).toBe(0);
        expect(track.counts.off).toBe(1);
      } });
  }
  {
    let track!: ReturnType<typeof installResizeTracking>;
    tuiTest("showTextDialog scrollbox maxHeight and PageUp/PageDown fallback track terminal resize within the same dialog render", undefined, async (h) => {
      const { resizeHandlers, resize } = track;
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
    }, { flush: 1, setup: (h) => { track = installResizeTracking(h); },
      after: () => { expect(track.resizeHandlers.size).toBe(0); },
    });
  }
  test.each([[1], [2]])("setup failure on slot %s creates no markdown style and runs prior slot cleanups", async (failAt) => {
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
  });
  tuiTest("quota bridge port 0 and empty submit null with automatic toast", undefined, async (h) => {
    const d = createSettingsDialogDriver(h, ["quotaBridge.port", "quotaBridge.port", undefined], ["0", ""]);
    await globalCommand(h, "agy-client.settings").run();
    expect(d.patches).toEqual([{ quotaBridge: { port: null } }, { quotaBridge: { port: null } }]);
    expect(d.promptOpts).toHaveLength(2);
    for (const opts of d.promptOpts) {
      expect(opts).toMatchObject({ title: "Quota bridge port", description: "Enter a port from 1 to 65535, or leave empty (or 0) for an automatic port.", value: "", placeholder: "Automatic" });
    }
    const messages = h.toasts.map((t: any) => t.message);
    expect(messages.filter((message: string) => message === "Quota bridge port set to automatic.")).toHaveLength(2);
    expect(messages).not.toContain("Quota bridge port set to null.");
  }, { flush: 1 });
  tuiTest("settings dialog keeps env-locked rows visible and shows read-only token toast without prompt", undefined, async (h) => {
    const d = createSettingsDialogDriver(h, ["quotaBridge.token", undefined]);
    await globalCommand(h, "agy-client.settings").run();
    const options = d.selectOpts[0].options;
    const option = (value: string) => options.find((entry: any) => entry.value === value);
    expect(option("quotaBridge.port")).toBeDefined();
    expect(option("quotaBridge.token")).toBeDefined();
    expect(option("quotaBridge.port")).not.toHaveProperty("disabled");
    expect(option("quotaBridge.token")).not.toHaveProperty("disabled");
    expect(option("tui.sidebar")).not.toHaveProperty("disabled");
    expect(d.promptCalls).toBe(0);
    expect(h.toasts).toContainEqual(expect.objectContaining({ title: "Quota bridge token", message: "Read-only while OPENCODE_AGY_QUOTA_BRIDGE_TOKEN is set. Unset that variable to edit it here.", variant: "info" }));
  }, { flush: 1, setup: (h) => {
      h.rpc.getSettings = async () => ({
        ...baseSettings,
        quotaBridgePort: { port: 47922, source: "env", readOnly: true },
        quotaBridgeToken: { configured: true, source: "env", readOnly: true, masked: "1234" },
      });
    } });
  tuiTest("settings dialog resets currentRow after running refresh.now", sessionRouter, async (h) => {
    emitSettings(h, { effective: baseSettings.effective, overrides: {}, requiresRefresh: true });
    const picks: Array<string | undefined> = ["refresh.now", undefined];
    const currents: Array<string | undefined> = [];
    h.context.ui.dialog.select = async (opts: any) => { currents.push(opts.current); return picks.shift(); };
    await globalCommand(h, "agy-client.settings").run();
    expect(currents).toEqual([undefined, undefined]);
    expect(h.toasts.some((t: any) => t.variant === "success" && t.sessionID === "sess-1")).toBe(true);
  }, { flush: 1 });
  {
    const available = [
      { name: "alpha", type: "local", status: "connected", codeModeEligible: true, forwardEligible: true },
      { name: "docs", type: "local", status: "connected", codeModeEligible: true, forwardEligible: true },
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
    tuiTest("MCP picker re-reads the latest settings snapshot after settings_changed", undefined, async (h) => {
      const patches: any[] = [];
      h.rpc.updateSettings = async (patch: any) => { patches.push(patch); return { ...initialSettings }; };
      const selections: Array<string | undefined> = ["codeMode.mcpServers", "docs", undefined, undefined];
      let firedSettingsChanged = false;
      h.context.ui.dialog.select = async (opts: any) => {
        const value = selections.shift();
        if (opts.title === "Code Mode MCP servers" && !firedSettingsChanged) {
          firedSettingsChanged = true;
          emitSettingsAll(h, updatedSettings);
        }
        return value;
      };
      await globalCommand(h, "agy-client.settings").run();
      // Latest snapshot allows only docs; toggling it off empties the allowlist but keeps allowlist mode on.
      expect(patches).toEqual([{ codeMode: { mcpAllow: [], mcpDeny: ["docs"], mcpAllowlistOnly: true } }]);
    }, { flush: 1, setup: (h) => { h.rpc.getSettings = async () => initialSettings; },
    });
  }
  {
    const available = [
      { name: "docs", type: "local", status: "connected", codeModeEligible: true, forwardEligible: true },
      { name: "remote-api", type: "remote", status: "connected", codeModeEligible: false, forwardEligible: true },
      { name: "local-only", type: "local", status: "connected", codeModeEligible: true, forwardEligible: false },
    ];
    const rows: Array<[string, any, Array<string | undefined>, any[], any?]> = [
      ["denies implicitly-on Code Mode server", {}, ["codeMode.mcpServers", "docs", undefined, undefined], [{ codeMode: { mcpAllow: [], mcpDeny: ["docs"] } }]],
      ["allows explicit Code Mode server", { codeMode: { mcpAllow: ["other"] } }, ["codeMode.mcpServers", "docs", undefined, undefined], [{ codeMode: { mcpAllow: ["other", "docs"], mcpDeny: [], mcpAllowlistOnly: true } }]],
      ["allows a server from an empty allowlist", { codeMode: { mcpAllowlistOnly: true } }, ["codeMode.mcpServers", "docs", undefined, undefined], [{ codeMode: { mcpAllow: ["docs"], mcpDeny: [], mcpAllowlistOnly: true } }]],
      ["allows all Code Mode servers", { codeMode: { mcpAllowlistOnly: true } }, ["codeMode.mcpServers", " allow-all", undefined, undefined], [{ codeMode: { mcpAllow: [], mcpDeny: [], mcpAllowlistOnly: false } }]],
      ["enables forwarding opt-in", {}, ["mcpForward.servers", "docs", undefined, undefined], [{ mcpForward: { allow: ["docs"], deny: [] } }]],
      ["disables forwarding opt-in", { mcpForward: { allow: ["docs"] } }, ["mcpForward.servers", "docs", undefined, undefined], [{ mcpForward: { allow: [], deny: [] } }]],
      ["removes stale Code Mode entries", { codeMode: { mcpAllow: ["ghost"], mcpDeny: ["ghost"] } }, ["codeMode.mcpServers", "ghost", undefined, undefined], [{ codeMode: { mcpAllow: [], mcpDeny: [], mcpAllowlistOnly: true } }]],
      ["removes stale forwarding entries", { mcpForward: { allow: ["ghost"], deny: ["ghost"] } }, ["mcpForward.servers", "ghost", undefined, undefined], [{ mcpForward: { allow: [], deny: [] } }]],
      ["toasts ineligible Code Mode server", {}, ["codeMode.mcpServers", "remote-api", undefined, undefined], [], { title: "Code Mode MCP servers", message: "remote-api cannot run in Code Mode (remote · connected · cannot run in Code Mode).", variant: "info" }],
      ["toasts ineligible forwarding server", {}, ["mcpForward.servers", "local-only", undefined, undefined], [], { title: "MCP forwarding servers", message: "local-only cannot be forwarded (local · connected · cannot be forwarded).", variant: "info" }],
    ];
    test.each(rows)("MCP picker %s", async (_label, effectivePatch, picks, expectedPatches, toast) => {
      await runTui(undefined, { flush: 1, setup: (h) => {
          h.rpc.getSettings = async () => ({
            ...baseSettings,
            effective: {
              ...baseSettings.effective,
              codeMode: { enabled: true, mcpAllow: [], mcpDeny: [], ...(effectivePatch.codeMode ?? {}) },
              mcpForward: { enabled: true, allow: [], deny: [], ...(effectivePatch.mcpForward ?? {}) },
            },
            availableMcpServers: available,
          });
        },
      }, async (h) => {
        const d = createSettingsDialogDriver(h, [...picks]);
        await globalCommand(h, "agy-client.settings").run();
        expect(d.patches).toEqual(expectedPatches);
        if (toast) expect(h.toasts).toContainEqual(expect.objectContaining(toast));
      });
    });
  }
  tuiTest("MCP picker keeps Allow all servers reachable after a stale-only removal with no known servers", undefined, async (h) => {
    let codeMode: Record<string, any> = { enabled: true, mcpAllow: ["ghost"], mcpDeny: [] };
    const d = createSettingsDialogDriver(h, ["codeMode.mcpServers", "ghost", " allow-all", undefined]);
    h.rpc.updateSettings = async (patch: any) => {
      d.patches.push(patch);
      codeMode = { ...codeMode, ...patch.codeMode };
      return { ...baseSettings, effective: { ...baseSettings.effective, codeMode } };
    };
    await globalCommand(h, "agy-client.settings").run();
    expect(d.patches).toEqual([
      { codeMode: { mcpAllow: [], mcpDeny: [], mcpAllowlistOnly: true } },
      { codeMode: { mcpAllow: [], mcpDeny: [], mcpAllowlistOnly: false } },
    ]);
    const pickers = d.selectOpts.filter((opts) => opts.title === "Code Mode MCP servers");
    expect(pickers.map((opts) => opts.options.map((option: any) => option.value))).toEqual([["ghost", " allow-all"], [" allow-all"]]);
  }, { flush: 1, setup: (h) => {
      h.rpc.getSettings = async () => ({ ...baseSettings, effective: { ...baseSettings.effective, codeMode: { enabled: true, mcpAllow: ["ghost"], mcpDeny: [] } } });
    } });
  tuiTest("MCP picker Allow all servers clears mcpDeny and turns previously denied servers back on", undefined, async (h) => {
    const available = [
      { name: "fs", type: "local", status: "connected", codeModeEligible: true, forwardEligible: true },
      { name: "gh", type: "local", status: "connected", codeModeEligible: true, forwardEligible: true },
    ];
    let codeMode: Record<string, any> = { enabled: true, mcpAllow: ["fs"], mcpDeny: [], mcpAllowlistOnly: false };
    const snapshot = () => ({ ...baseSettings, effective: { ...baseSettings.effective, codeMode }, availableMcpServers: available });
    const patches: any[] = [];
    h.rpc.getSettings = async () => snapshot();
    h.rpc.updateSettings = async (patch: any) => { patches.push(patch); codeMode = { ...codeMode, ...patch.codeMode }; return snapshot(); };
    const selections: Array<string | undefined> = ["codeMode.mcpServers", "fs", " allow-all", undefined];
    const selectOpts: any[] = [];
    h.context.ui.dialog.select = async (opts: any) => { selectOpts.push(opts); return selections.shift(); };
    await globalCommand(h, "agy-client.settings").run();
    expect(patches).toEqual([
      { codeMode: { mcpAllow: [], mcpDeny: ["fs"], mcpAllowlistOnly: true } },
      { codeMode: { mcpAllow: [], mcpDeny: [], mcpAllowlistOnly: false } },
    ]);
    const pickers = selectOpts.filter((opts) => opts.title === "Code Mode MCP servers");
    expect(pickers.map((opts) => opts.options.map((option: any) => option.title))).toEqual([
      ["[x] fs", "[ ] gh", "Allow all servers"],
      ["[ ] fs", "[ ] gh", "Allow all servers"],
      ["[x] fs", "[x] gh"],
    ]);
  }, { flush: 1 });
  tuiTest("nested select dialogs pass a description on every option and main rows carry no override asterisk", undefined, async (h) => {
    const selections: Array<string | undefined> = ["gui.quotaPill", undefined, "tui.quotaIndicator", undefined, "authMethod", undefined, undefined];
    const d = createSettingsDialogDriver(h, selections);
    await globalCommand(h, "agy-client.settings").run();
    const mainOpts = d.selectOpts.filter((opts) => opts.title === "Antigravity Settings");
    const nestedOpts = new Map(d.selectOpts.filter((opts) => opts.title !== "Antigravity Settings").map((opts) => [opts.title, opts]));
    expect(mainOpts.length).toBeGreaterThan(0);
    for (const opts of mainOpts) {
      for (const option of opts.options) expect(String(option.title).endsWith(" *")).toBe(false);
      expect(opts.options.map((option: any) => option.value)).toContain("codeMode.mcpServers");
      expect(opts.options.map((option: any) => option.value)).toContain("mcpForward.servers");
      expect(opts.options.map((option: any) => option.value)).not.toContain("reset.all");
    }
    const byTitle = (title: string) => nestedOpts.get(title)?.options;
    expect(byTitle("Desktop quota pill")).toEqual([
      { value: "auto", title: "Auto", description: "Show the quota pill only when using an Antigravity model." }, { value: "always", title: "Always", description: "Show the quota pill for all models." }, { value: "off", title: "Off", description: "Hide the quota pill." },
    ]);
    expect(byTitle("TUI quota badge")).toEqual([
      { value: "auto", title: "Auto", description: "Show the quota badge in the footer, and hide it when opencode-quota is active." }, { value: "true", title: "Always", description: "Show the quota badge in the footer even when opencode-quota is active." }, { value: "false", title: "Off", description: "Hide the quota badge in the footer." },
    ]);
    const authOptions = byTitle("Fallback sign-in method");
    expect(authOptions.map((option: any) => option.value)).toEqual(["", "oauth-personal", "gemini-api-key", "agent-platform"]);
    for (const options of [byTitle("Desktop quota pill"), byTitle("TUI quota badge"), authOptions]) {
      expect(options.length).toBeGreaterThan(0);
      for (const option of options) expect(String(option.description ?? "").trim().length).toBeGreaterThan(0);
    }
  }, { flush: 1, setup: (h) => { h.rpc.getSettings = async () => ({ ...baseSettings, overrides: { tui: { sidebar: false }, gui: { quotaPill: "always" } } }); },
  });
  tuiTest("Antigravity Settings dialog.select options include footer and omit category so OpenCode renders row values", undefined, async (h) => {
    const d = createSettingsDialogDriver(h, []);
    await globalCommand(h, "agy-client.settings").run();
    const mainOpts = d.selectOpts.filter((opts) => opts.title === "Antigravity Settings");
    expect(mainOpts.length).toBeGreaterThan(0);
    for (const opts of mainOpts) {
      expect(opts.options.length).toBeGreaterThan(0);
      for (const option of opts.options) {
        expect("category" in option).toBe(false);
        expect("footer" in option).toBe(true);
        expect(typeof option.footer).toBe("string");
      }
    }
  }, { flush: 1 });
  tuiTest("ctrl+r in the settings dialog still triggers confirmAndResetAll", undefined, async (h) => {
    let resetCalls = 0;
    h.rpc.resetSettings = async () => { resetCalls += 1; return baseSettings; };
    const confirmOpts: any[] = [];
    h.context.ui.dialog.confirm = async (opts: any) => { confirmOpts.push(opts); return true; };
    let calls = 0;
    h.context.ui.dialog.select = async (opts: any) => {
      calls += 1;
      if (calls === 1) {
        expect(opts.actions).toEqual([expect.objectContaining({ bind: "ctrl+r", title: "Reset all", side: "right", selection: "none" })]);
        opts.actions[0].onTrigger();
      }
      return undefined;
    };
    await globalCommand(h, "agy-client.settings").run();
    expect(confirmOpts).toEqual([expect.objectContaining({ title: "Reset Antigravity Settings" })]);
    expect(resetCalls).toBe(1);
    expect(h.toasts).toContainEqual(expect.objectContaining({ title: "Antigravity Settings", message: "Settings reset to defaults.", variant: "success" }));
  }, { flush: 1, setup: (h) => { h.rpc.getSettings = async () => ({ ...baseSettings, overrides: { gui: { quotaPill: "always" } } }); },
  });
  tuiTest("superseded runQuota responses do not open dialogs or error toasts", undefined, async (h) => {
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
  }, { flush: 1 });
  test("style cleanup tolerates throwing destroy and idle", async () => {
    const runCase = async (rejectIdle: boolean) => {
      coreState.calls = []; coreState.styles = [];
      const h = createHarness();
      const cleanup = await plugin.setup(h.context);
      await flushMicrotasks(25);
      await globalCommand(h, "agy-client.status").run();
      await flushMicrotasks(25);
      const style = coreState.styles[0]!;
      let destroys = 0;
      style.destroy = () => { destroys += 1; throw new Error("destroy boom"); };
      if (rejectIdle) {
        h.context.renderer.idle = () => Promise.reject(new Error("idle reject"));
        cleanup();
        await flushMicrotasks(10);
      } else {
        h.context.renderer.idle = () => { throw new Error("idle boom"); };
        expect(() => cleanup()).not.toThrow();
      }
      expect(destroys).toBe(1);
    };
    await runCase(false);
    await runCase(true);
  });
  tuiTest("reconnect sync debounces, serializes in-flight runs, and skips quota refresh when offline", undefined, async (h) => {
    const ft = installFakeTimers();
    try {
      h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" });
      let statusCalls = 0;
      const status = deferred<any>();
      h.rpc.status = () => { statusCalls += 1; return status.promise; };
      let quotaCalls = 0;
      h.rpc.quota = async () => { quotaCalls += 1; return { text: "", entries: [] }; };
      const reconnect = h.handlers.get("server.connected")?.[0];
      expect(reconnect).toBeDefined();
      reconnect!(); reconnect!(); reconnect!();
      const active = ft.pending();
      expect(active).toHaveLength(1);
      expect(active[0]!.delay).toBe(2_000);
      active[0]!.fn();
      await Promise.resolve();
      expect(statusCalls).toBe(1);
      reconnect!();
      const second = ft.pending();
      expect(second).toHaveLength(1);
      second[0]!.fn();
      await Promise.resolve();
      expect(statusCalls).toBe(1);
      status.reject(new Error("offline"));
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(quotaCalls).toBe(0);
    } finally { ft.restore(); }
  }, { flush: 1 });
  {
    let listCalls = 0;
    let failList = true;
    tuiTest("quota plugin check retries after transient plugin.list failure on reconnect", undefined, async (h) => {
      const timeouts = captureTimeouts(2_000);
      try {
        await flushMicrotasks(30);
        const callsAfterSetup = listCalls;
        expect(callsAfterSetup).toBe(2);
        failList = false;
        h.rpc.getSettings = async () => { throw new Error("settings offline"); };
        h.handlers.get("server.connected")?.[0]?.();
        const debounce = timeouts.getScheduled();
        expect(debounce).toBeDefined();
        debounce!();
        await flushMicrotasks(25);
        expect(listCalls).toBe(callsAfterSetup + 1);
      } finally { timeouts.restore(); }
    }, { flush: 1, setup: (h) => {
        h.rpc.status = async () => ({ ...baseStatus, tui: { ...baseStatus.tui, quotaIndicator: true } });
        h.rpc.getSettings = async () => ({ ...baseSettings, effective: { ...baseSettings.effective, tui: { ...baseSettings.effective.tui, quotaIndicator: true } } });
        h.context.client.plugin.list = async () => {
          listCalls += 1;
          if (failList) throw new Error("transient list failure");
          return { data: [{ id: "opencode-quota", source: { type: "package", target: "opencode-quota@1.0.0" }, state: { status: "active" } }] };
        };
      } });
  }
  {
    let quota: ReturnType<typeof captureQuotaMemory>;
    tuiTest("manual quota dialog survives quota_updated in flight and only a newer dialog request supersedes it", undefined, async (h) => {
      const pending: Array<ReturnType<typeof deferred<any>>> = [];
      h.rpc.quota = () => { const d = deferred<any>(); pending.push(d); return d.promise; };
      const firstRun = globalCommand(h, "agy-client.quota").run();
      expect(pending).toHaveLength(1);
      emitQuotaUpdated(h, [{ name: "claude", label: "Claude", percentRemaining: 40 }], Date.now());
      pending[0]!.resolve({ text: "first manual quota", entries: [{ name: "gemini", label: "Gemini", percentRemaining: 70 }] });
      await firstRun;
      expect(quota.current.entries.map((entry: any) => entry.name)).toEqual(["claude"]);
      expect(h.dialogShows).toHaveLength(1);
      expect(h.dialogSets.at(-1)).toMatchObject({ size: "large", centered: true });
      const firstTexts = findAll(h.dialogShows[0]!(), "text").map((node) => node.props.children);
      expect(firstTexts).toContain("Antigravity Quota");
      expect(firstTexts.join("\n")).toContain("Gemini");
      expect(firstTexts.join("\n")).toContain("70%");
      const olderRun = globalCommand(h, "agy-client.quota").run();
      const newerRun = globalCommand(h, "agy-client.quota").run();
      expect(pending).toHaveLength(3);
      pending[2]!.resolve({ text: "latest manual quota", entries: [{ name: "gemini", label: "Gemini", percentRemaining: 80 }] });
      await newerRun;
      expect(h.dialogShows).toHaveLength(2);
      expect(quota.current.entries.map((entry: any) => entry.name)).toEqual(["gemini"]);
      pending[1]!.resolve({ text: "superseded manual quota", entries: [{ name: "gemini", label: "Gemini", percentRemaining: 60 }] });
      await olderRun;
      expect(h.dialogShows).toHaveLength(2);
      expect(quota.current.entries.map((entry: any) => entry.name)).toEqual(["gemini"]);
      expect(quota.current.entries[0].percentRemaining).toBe(80);
      expect(h.toasts).toHaveLength(0);
    }, { flush: 1, setup: (h) => { quota = captureQuotaMemory(h); } });
  }
  {
    let quota: ReturnType<typeof captureQuotaMemory>;
    tuiTest("runQuota generic RPC error preserves active tos_disabled block and keeps polling paused", undefined, async (h, _cleanup, _clock, timers) => {
      await flushMicrotasks(25);
      let quotaCalls = 0;
      h.rpc.quota = async () => { quotaCalls += 1; throw new Error("Network glitch"); };
      await globalCommand(h, "agy-client.quota").run();
      expect(quotaCalls).toBe(1);
      expect(quota.current.block).toEqual({ kind: "tos_disabled", message: "Account disabled for Terms of Service violation." });
      expect(quota.current.alert).toBe("Account disabled for Terms of Service violation.");
      expect(h.toasts.at(-1)).toMatchObject({ title: "Antigravity Quota", message: "Network glitch", variant: "error" });
      timers.pending().at(-1)?.fn();
      await flushMicrotasks(10);
      expect(quotaCalls).toBe(1);
      expect(timers.pending()).toHaveLength(0);
    }, { timers: true, setup: (h) => {
        quota = captureQuotaMemory(h);
        h.rpc.status = async () => ({ ...baseStatus, block: { kind: "tos_disabled", message: "Account disabled for Terms of Service violation." } });
        h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" });
      } });
  }
  {
    let quota: ReturnType<typeof captureQuotaMemory>;
    const cooldownBlock = { kind: "cooldown" as const, untilMs: Date.now() + 60_000, message: "Rate limited; retry later." };
    tuiTest("refreshQuota generic RPC error preserves active cooldown block and keeps polling paused", undefined, async (h, _cleanup, _clock, timers) => {
      await flushMicrotasks(25);
      h.rpc.status = async () => ({ ...baseStatus });
      const pending = deferred<any>();
      let quotaCalls = 0;
      h.rpc.quota = () => { quotaCalls += 1; return pending.promise; };
      h.handlers.get("server.connected")?.[0]?.();
      const debounce = timers.timers.filter((timer) => !timer.cleared && timer.delay === 2_000).at(-1);
      expect(debounce).toBeDefined();
      debounce!.fn();
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(quotaCalls).toBe(1);
      pending.reject(new Error("Network glitch"));
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(quota.current.block).toEqual(cooldownBlock);
      expect(quota.current.alert).toBe("Rate limited; retry later.");
      expect(h.toasts).toHaveLength(0);
      const wake = timers.pending().at(-1);
      expect(wake).toBeDefined();
      expect(wake!.delay).toBeLessThanOrEqual(60_000);
      wake!.fn();
      await flushMicrotasks(10);
      expect(quotaCalls).toBe(1);
    }, { timers: true, setup: (h) => {
        quota = captureQuotaMemory(h);
        h.rpc.status = async () => ({ ...baseStatus, block: cooldownBlock });
        h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" });
      } });
  }
  tuiTest("settings dialog uses latest snapshot after settings_changed arrives while select is awaiting", undefined, async (h) => {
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
      if (!fired) { fired = true; emitSettingsAll(h, updatedSettings); }
      return selections.shift();
    };
    await globalCommand(h, "agy-client.settings").run();
    expect(patches).toEqual([{ tui: { sidebar: true } }]);
  }, { flush: 1 });
  tuiTest("settings dialog opens immediately from the cached snapshot and refreshes settings in the background", undefined, async (h) => {
    await flushMicrotasks(25);
    const refresh = deferred<any>();
    let settingsCalls = 0;
    h.rpc.getSettings = () => {
      settingsCalls += 1;
      return refresh.promise;
    };
    const selectOpts: any[] = [];
    const selectGates: Array<ReturnType<typeof deferred<any>>> = [];
    h.context.ui.dialog.select = (opts: any) => {
      selectOpts.push(opts);
      const gate = deferred<any>();
      selectGates.push(gate);
      return gate.promise;
    };
    const patches: any[] = [];
    h.rpc.updateSettings = async (patch: any) => { patches.push(patch); return baseSettings; };
    const run = globalCommand(h, "agy-client.settings").run();
    expect(selectOpts).toHaveLength(1);
    expect(settingsCalls).toBe(1);
    expect(selectOpts[0]!.options.find((option: any) => option.value === "tui.sidebar")?.footer).toBe("On");

    const updated = {
      ...baseSettings,
      effective: { ...baseSettings.effective, tui: { ...baseSettings.effective.tui, sidebar: false } },
      updatedAt: 2,
    };
    refresh.resolve(updated);
    await flushMicrotasks(10);
    selectGates[0]!.resolve("tui.sidebar");
    await flushMicrotasks(10);
    expect(selectOpts).toHaveLength(2);
    expect(selectGates).toHaveLength(2);
    selectGates[1]!.resolve(undefined);
    await run;
    expect(patches).toEqual([{ tui: { sidebar: true } }]);
  }, { flush: 1 });
  tuiTest("stale background settings refresh responses are ignored after the dialog closes", undefined, async (h) => {
    await flushMicrotasks(25);
    const stale = deferred<any>();
    h.rpc.getSettings = () => stale.promise;
    h.context.ui.dialog.select = async () => undefined;
    await globalCommand(h, "agy-client.settings").run();

    h.rpc.getSettings = () => new Promise(() => {});
    const patches: any[] = [];
    h.rpc.updateSettings = async (patch: any) => { patches.push(patch); return baseSettings; };
    const selectOpts: any[] = [];
    const selectGates: Array<ReturnType<typeof deferred<any>>> = [];
    h.context.ui.dialog.select = (opts: any) => {
      selectOpts.push(opts);
      const gate = deferred<any>();
      selectGates.push(gate);
      return gate.promise;
    };
    const run = globalCommand(h, "agy-client.settings").run();
    expect(selectOpts).toHaveLength(1);
    stale.resolve({
      ...baseSettings,
      effective: { ...baseSettings.effective, tui: { ...baseSettings.effective.tui, sidebar: false } },
      updatedAt: 2,
    });
    await flushMicrotasks(10);
    selectGates[0]!.resolve("tui.sidebar");
    await flushMicrotasks(10);
    expect(selectOpts).toHaveLength(2);
    selectGates[1]!.resolve(undefined);
    await run;
    expect(patches).toEqual([{ tui: { sidebar: false } }]);
  }, { flush: 1 });
  {
    let settings!: ReturnType<typeof deferred<any>>;
    tuiTest("settings dialog cold open awaits getSettings when no cached snapshot exists", undefined, async (h) => {
      const selectOpts: any[] = [];
      h.context.ui.dialog.select = async (opts: any) => { selectOpts.push(opts); return undefined; };
      const run = globalCommand(h, "agy-client.settings").run();
      await flushMicrotasks(10);
      expect(selectOpts).toHaveLength(0);
      settings.resolve(baseSettings);
      await run;
      expect(selectOpts).toHaveLength(1);
    }, { flush: 1, setup: (h) => {
        settings = deferred<any>();
        h.rpc.status = () => new Promise(() => {});
        h.rpc.getSettings = () => settings.promise;
      } });
  }
  tuiTest("quota bridge token rejects whitespace-only input and clears only empty input", undefined, async (h) => {
    const d = createSettingsDialogDriver(h, ["quotaBridge.token", "quotaBridge.token", undefined], ["   ", ""]);
    await globalCommand(h, "agy-client.settings").run();
    expect(d.patches).toEqual([{ quotaBridge: { token: null } }]);
    expect(h.toasts).toContainEqual(expect.objectContaining({ title: "Quota bridge token", message: "Remove spaces or whitespace at the start or end of the token.", variant: "error" }));
  }, { flush: 1 });
  {
    let clears = 0;
    tuiTest("settings dialog Reset all action (ctrl+r) clears the dialog when triggered", undefined, async (h) => {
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
    }, { flush: 1, setup: (h) => { h.context.ui.dialog.clear = () => { clears += 1; }; } });
  }
  tuiTest("opening Antigravity Settings warns about duplicate Antigravity connections", undefined, async (h) => {
    const notice = "Duplicate Antigravity accounts detected; using the first.";
    h.context.ui.dialog.select = async () => undefined;
    await globalCommand(h, "agy-client.settings").run();
    expect(h.toasts).toContainEqual(expect.objectContaining({ title: "Antigravity Settings", message: notice, variant: "warning" }));
  }, { flush: 1, setup: (h) => { h.rpc.getSettings = async () => ({ ...baseSettings, duplicateConnectionsNotice: "Duplicate Antigravity accounts detected; using the first." }); },
  });
  tuiTest("block transitions carry sessionID on the toast and notify attention with error/done sounds, swallowing rejections", sessionRouter, async (h) => {
    emitState(h, { kind: "cooldown", untilMs: Date.now() + 60_000, message: "Rate limited; retry later." });
    expect(h.toasts.at(-1)).toEqual({ title: "Antigravity paused", message: "Antigravity requests and quota checks are paused during cooldown.", variant: "warning", sessionID: "sess-1" });
    expect(h.attentions.at(-1)).toEqual({ title: "Antigravity paused", message: "Antigravity requests and quota checks are paused during cooldown.", notification: { when: "blurred" }, sound: { name: "error", when: "always" } });
    emitState(h, { kind: "none" });
    expect(h.toasts.at(-1)).toMatchObject({ title: "Antigravity resumed", variant: "success", sessionID: "sess-1" });
    expect(h.attentions.at(-1)).toEqual({ title: "Antigravity resumed", message: "Antigravity requests and quota checks are active again.", notification: { when: "blurred" }, sound: { name: "done", when: "always" } });
    h.context.attention.notify = async (opts: any) => { h.attentions.push(opts); throw new Error("attention boom"); };
    expect(() => emitState(h, { kind: "tos_disabled", message: "Account disabled for a Terms of Service violation." })).not.toThrow();
    await flushMicrotasks();
    expect(h.attentions.at(-1)?.sound).toEqual({ name: "error", when: "always" });
  }, { flush: 15 });
  tuiTest("manual status refresh surfaces block transition toast and attention notice", sessionRouter, async (h) => {
    await flushMicrotasks(25);
    h.rpc.status = async () => ({ ...baseStatus, block: { kind: "cooldown", untilMs: Date.now() + 60_000, message: "Rate limited; retry later." } });
    await globalCommand(h, "agy-client.status").run();
    expect(h.toasts.at(-1)).toEqual({ title: "Antigravity paused", message: "Antigravity requests and quota checks are paused during cooldown.", variant: "warning", sessionID: "sess-1" });
    expect(h.attentions.at(-1)).toEqual({ title: "Antigravity paused", message: "Antigravity requests and quota checks are paused during cooldown.", notification: { when: "blurred" }, sound: { name: "error", when: "always" } });
  }, { flush: 15 });
  {
    let timeouts!: ReturnType<typeof captureTimeouts>;
    tuiTest("automatic update availability notifies attention blurred with a done sound", undefined, async (h) => {
      await flushMicrotasks(30);
      const scheduled = timeouts.getScheduled();
      expect(scheduled).toBeDefined();
      scheduled!();
      await flushMicrotasks(20);
      const message = 'Antigravity plugin update available (0.9.0). Run "Antigravity: Check for updates" to install.';
      expect(h.toasts).toContainEqual(expect.objectContaining({ title: "Antigravity Update Available", message, variant: "info", duration: 8000 }));
      expect(h.attentions.at(-1)).toEqual({ title: "Antigravity Update Available", message, notification: { when: "blurred" }, sound: { name: "done", when: "always" } });
      expect(h.attentions.at(-1)?.sound?.name).not.toBe("error");
    }, { flush: 15, before: () => { timeouts = captureTimeouts(1500); return () => timeouts.restore(); }, setup: (h) => {
        const pluginEntry = (outdated: boolean, version: string) => ({
          id: "opencode-agy-client", source: { type: "package", target: "opencode-agy-client@0.8.0", version, outdated, updating: false }, state: { status: "active" },
        });
        h.rpc.getSettings = async () => ({ ...baseSettings, effective: { ...baseSettings.effective, updates: { autoCheck: true } } });
        h.context.client.plugin.list = async () => ({ data: [pluginEntry(false, "0.8.0")] });
        h.context.client.plugin.check = async () => ({ data: [pluginEntry(true, "0.9.0")] });
      } });
  }
  tuiTest("prompt.footer hides a non-alert badge in shell mode and when showDetails is false, but always shows alerts", sessionRouter, async (h) => {
    emitQuotaUpdated(h, [{ name: "gemini", label: "Gemini", percentRemaining: 80 }], 123);
    const claim = h.slots.find((entry) => entry.append === "prompt.footer");
    expect(claim).toBeDefined();
    const whenFor = (input: any) => claim.render(input)?.props?.when;
    expect(whenFor({ mode: "normal", showDetails: true })).toMatchObject({ pctText: " 80%" });
    expect(whenFor({ mode: "shell", showDetails: true })).toBeUndefined();
    expect(whenFor({ mode: "normal", showDetails: false })).toBeUndefined();
    expect(whenFor(undefined)).toMatchObject({ pctText: " 80%" });
    emitState(h, { kind: "cooldown", untilMs: Date.now() + 60_000, message: "Rate limited; retry later." });
    expect(whenFor({ mode: "shell", showDetails: false })).toMatchObject({ isAlert: true, pctText: " paused" });
    expect(whenFor({ mode: "shell", showDetails: true })).toMatchObject({ isAlert: true });
  }, { flush: 15, setup: (h) => {
      h.rpc.status = async () => ({ ...baseStatus, tui: { ...baseStatus.tui, quotaIndicator: true } });
      h.rpc.getSettings = async () => ({ ...baseSettings, effective: { ...baseSettings.effective, tui: { ...baseSettings.effective.tui, quotaIndicator: true } } });
      h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" });
    } });
  tuiTest("home.footer.status renders a single-line alert only while a block is active", undefined, async (h) => {
    const claim = h.slots.find((entry) => entry.append === "home.footer.status");
    expect(claim).toBeDefined();
    expect(claim.render()?.props?.when).toBeUndefined();
    emitState(h, { kind: "cooldown", untilMs: Date.now() + 60_000, message: "Rate limited; retry later." });
    const alert = claim.render()?.props?.when;
    expect(alert).toMatchObject({ level: "warn" });
    expect(alert.text).toBe("Rate limited; retry later.");
    expect(alert.text).not.toContain("\n");
    emitState(h, { kind: "none" });
    expect(claim.render()?.props?.when).toBeUndefined();
    emitState(h, { kind: "cooldown", untilMs: Date.now() - 1000, message: "Expired cooldown." });
    expect(claim.render()?.props?.when).toBeUndefined();
  }, { flush: 15 });
  tuiTest("markdown style rebuilds on same-mode token swap and themeMode change, destroys old styles, and dialogs use the latest style", undefined, async (h) => {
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
  }, { flush: 20, setup: () => { coreState.calls = []; coreState.styles = []; solidState.effects = []; },
    after: () => {
      expect(coreState.styles[2]?.destroyCount).toBe(1);
      expect(coreState.styles[0]?.destroyCount).toBe(1);
      expect(coreState.styles[1]?.destroyCount).toBe(1);
    } });
  tuiTest("markdown styles fall back to boolean attributes when theme markdown tokens are absent", undefined, async (h) => {
    await flushMicrotasks(25);
    expect(coreState.calls).toHaveLength(0);
    await globalCommand(h, "agy-client.status").run();
    await flushMicrotasks(25);
    expect(coreState.calls).toHaveLength(1);
    expect(coreState.calls[0]?.styles["markup.heading"]).toEqual({ bold: true });
    expect(coreState.calls[0]?.styles["markup.heading"]).not.toHaveProperty("fg");
    expect(coreState.calls[0]?.styles["markup.raw.inline"]).toEqual({ dim: true });
  }, { flush: 15, setup: (h) => { coreState.calls = []; coreState.styles = []; h.context.theme.markdown = {}; },
  });
  tuiTest("settings and MCP selects pass filterSelectOptions as search and set large size before the select await resolves", undefined, async (h) => {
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
      if (opts.title === "Code Mode MCP servers") { mcpOpts = opts; return mcpPending.promise; }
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
  }, { flush: 15, setup: (h) => {
      const available = [
        { name: "docs", type: "local", status: "connected", codeModeEligible: true, forwardEligible: true },
        { name: "remote-api", type: "remote", status: "connected", codeModeEligible: false, forwardEligible: true },
      ];
      h.rpc.getSettings = async () => ({
        ...baseSettings,
        effective: { ...baseSettings.effective, codeMode: { enabled: true, mcpAllow: [], mcpDeny: [] } },
        availableMcpServers: available,
      });
    } });
  {
    const statusPending = deferred<any>();
    const settingsPending = deferred<any>();
    tuiTest("setup registers commands and slots while initial RPCs are still pending and adds no legacy settings command ids", undefined, async (h) => {
      expect(h.slots).toHaveLength(4);
      expect(h.layers.find((layer) => layer.mode === "global")?.commands).toHaveLength(7);
      expect(h.layers.find((layer) => layer.mode === "global").commands.some((c: any) => String(c.id).includes("agy-settings") || String(c.id).includes("antigravity-settings"))).toBe(false);
      statusPending.resolve(baseStatus);
      settingsPending.resolve(baseSettings);
      await flushMicrotasks(25);
    }, { setup: (h) => { h.rpc.status = () => statusPending.promise; h.rpc.getSettings = () => settingsPending.promise; },
    });
  }
  {
    const prefs: any = { lastCheckedAt: 0, updateAvailable: true };
    let listCalls = 0;
    tuiTest("plugin.updated re-checks opencode-quota and clears stale updateAvailable", undefined, async (h, cleanup) => {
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
    }, { setup: (h) => {
        h.context.storage.store = () => [prefs, async (mutate: (d: any) => void) => { mutate(prefs); }];
        h.rpc.status = async () => ({ ...baseStatus, tui: { ...baseStatus.tui, quotaIndicator: "auto" } });
        h.rpc.getSettings = async () => ({ ...baseSettings, effective: { ...baseSettings.effective, tui: { ...baseSettings.effective.tui, quotaIndicator: "auto" } } });
        h.context.client.plugin.list = async () => { listCalls += 1; return { data: [] }; };
      } });
  }
  {
    const surfaceCalls: string[] = [];
    tuiTest("showTextDialog uses dialog surface tokens while prompt.footer slots keep base tokens", sessionRouter, async (h) => {
      await flushMicrotasks(25);
      emitQuotaUpdated(h, [{ name: "gemini", label: "Gemini", percentRemaining: 80 }], 123);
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
    }, { setup: (h) => {
        h.rpc.status = async () => ({ ...baseStatus, tui: { ...baseStatus.tui, quotaIndicator: true } });
        h.rpc.getSettings = async () => ({ ...baseSettings, effective: { ...baseSettings.effective, tui: { ...baseSettings.effective.tui, quotaIndicator: true } } });
        h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" });
        h.context.theme.surface = (name: string) => {
          surfaceCalls.push(name);
          return {
            text: { base: "#dlg-base", muted: "#dlg-muted", action: { primary: { focused: "#dlg-fg" } } },
            background: { action: { primary: { focused: "#dlg-bg" } } },
          };
        };
      } });
  }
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
      expect(findAll(tree, "text").map((node: any) => node.props.children)).toContain("Clipboard copy unavailable in this terminal.");
    } finally { cleanup2(); await flushMicrotasks(10); }
  });
  {
    let resize!: ReturnType<typeof installResizeTracking>["resize"];
    tuiTest("prompt.footer badge compacts for narrow terminals at 64, 44..63, and below 44 columns", sessionRouter, async (h) => {
      await flushMicrotasks(25);
      const resetBase = Math.floor(Date.now() / 60_000) * 60_000;
      emitQuotaUpdated(h, [{ name: "gemini", label: "Gemini", percentRemaining: 40, resetTimeIso: new Date(resetBase + 5 * 24 * 60 * 60_000 + 3 * 60 * 60_000 + 30 * 60_000).toISOString() }], 123);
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
    }, { setup: (h) => {
        resize = installResizeTracking(h).resize;
        h.rpc.status = async () => ({ ...baseStatus, tui: { ...baseStatus.tui, quotaIndicator: true } });
        h.rpc.getSettings = async () => ({ ...baseSettings, effective: { ...baseSettings.effective, tui: { ...baseSettings.effective.tui, quotaIndicator: true } } });
        h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" });
      } });
  }
  tuiTest("sidebar rows and home footer alert text use wrapMode none with truncate", undefined, async (h) => {
    await flushMicrotasks(25);
    emitQuotaUpdated(h, [{ name: "gemini", label: "Gemini", percentRemaining: 40 }], 123);
    emitState(h, { kind: "cooldown", untilMs: Date.now() + 60_000, message: "Rate limited; retry later." });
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
  }, { setup: (h) => { h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" }); } });
  {
    const prefs: any = { lastCheckedAt: 0 };
    const pluginEntry = { id: "opencode-agy-client", source: { type: "package", target: "opencode-agy-client@0.8.0", version: "0.8.0", outdated: false, updating: false }, state: { status: "active" } };
    tuiTest("durable updateAvailable from older prefs without the key is tolerated and clears after an up-to-date check", undefined, async (h) => {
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
    }, { setup: (h) => {
        h.context.storage.store = () => [prefs, async (mutate: (d: any) => void) => { mutate(prefs); }];
        h.context.client.plugin.list = async () => ({ data: [pluginEntry] });
        h.context.client.plugin.check = async () => ({ data: [pluginEntry] });
      } });
  }
  tuiTest("Refresh command is suggested only while requiresRefresh is true", sessionRouter, async (h) => {
    await flushMicrotasks(25);
    const refreshCommand = globalCommand(h, "agy-client.refresh");
    expect(refreshCommand.suggested).toBe(false);
    emitSettings(h, { effective: baseSettings.effective, overrides: {}, requiresRefresh: true });
    expect(refreshCommand.suggested).toBe(true);
    await refreshCommand.run();
    await flushMicrotasks(10);
    expect(refreshCommand.suggested).toBe(false);
  }, { flush: 10 });
  {
    const prefs: any = { lastCheckedAt: 0, updateAvailable: false };
    let model: any = { providerID: "other", modelID: "gpt-5" };
    let statusCalls = 0;
    let resetCalls = 0;
    tuiTest("session.composer.top returns a reactive Show node whose when is null normally, gates blocked on the agy model, and prioritizes blocked over refresh and update", sessionRouter, async (h) => {
      await flushMicrotasks(30);
      const claim = h.slots.find((entry) => entry.append === "session.composer.top");
      expect(claim).toBeDefined();
      const initialShow = claim.render({ sessionID: "sess-1" });
      expect(initialShow?.props?.when).toBeNull();
      expect(typeof initialShow?.props?.children).toBe("function");
      emitState(h, { kind: "cooldown", untilMs: Date.now() + 60_000, message: "Rate limited; retry later." });
      emitSettings(h, { effective: baseSettings.effective, overrides: {}, requiresRefresh: true });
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
      emitState(h, { kind: "none" });
      expect(claim.render({ sessionID: "sess-1" })?.props?.when).toMatchObject({ kind: "refresh" });
    }, { setup: (h) => {
        h.context.storage.store = () => [prefs, async (mutate: (d: any) => void) => { mutate(prefs); }];
        h.context.ui.model.current = () => model;
        h.rpc.status = async () => { statusCalls += 1; return { ...baseStatus, markdown: "## Status" }; };
        h.rpc.reset = async () => { resetCalls += 1; return { reset: true }; };
      } });
  }
  {
    const prefs: any = { lastCheckedAt: 0, updateAvailable: true };
    const resetInputs: any[] = [];
    let listCalls = 0;
    tuiTest("session.composer.top refresh and update banners run their click actions and return to a null when when normal", sessionRouter, async (h) => {
      await flushMicrotasks(30);
      const claim = h.slots.find((entry) => entry.append === "session.composer.top");
      expect(claim.render({ sessionID: "sess-1" })?.props?.when).toMatchObject({ kind: "update" });
      emitSettings(h, { effective: baseSettings.effective, overrides: {}, requiresRefresh: true });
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
    }, { setup: (h) => {
        h.context.storage.store = () => [prefs, async (mutate: (d: any) => void) => { mutate(prefs); }];
        h.rpc.reset = async (input: any) => { resetInputs.push(input); return { reset: true, sessionID: input?.sessionID }; };
        h.context.client.plugin.list = async () => { listCalls += 1; return { data: [] }; };
      } });
  }
  {
    let resolveStatus!: (value: any) => void;
    let statusResolved = false;
    let getSettingsCalledBeforeStatusResolved = false;
    tuiTest("startup dispatches rpc.status and rpc.getSettings concurrently", sessionRouter, async () => {
      await flushMicrotasks(10);
      expect(getSettingsCalledBeforeStatusResolved).toBe(true);
      resolveStatus({ tui: {} });
      await flushMicrotasks(20);
    }, { setup: (h) => {
        h.rpc.status = () => new Promise((resolve) => { resolveStatus = (value) => { statusResolved = true; resolve(value); }; });
        const originalGetSettings = h.rpc.getSettings;
        h.rpc.getSettings = async (input: any) => {
          if (!statusResolved) getSettingsCalledBeforeStatusResolved = true;
          return originalGetSettings(input);
        };
      } });
  }
  {
    const resizeHandlers: Array<(width?: unknown, height?: unknown) => void> = [];
    const statusCalls: Array<{ input: any; opts: any }> = [];
    const settingsCalls: Array<{ input: any; opts: any }> = [];
    let quota!: ReturnType<typeof installQuotaMemory>;
    tuiTest("resize handler skips identical dimensions and hydrateInitialState passes location options without redundant inactive writes", sessionRouter, async (h) => {
      await flushMicrotasks(20);
      expect(statusCalls[0]?.opts).toEqual({ location: { directory: "/custom" } });
      expect(settingsCalls[0]?.opts).toEqual({ location: { directory: "/custom" } });
      expect(quota.updates).toBe(0);
      expect(quota.stored.block).toBeUndefined();
      expect(quota.stored.alert).toBeUndefined();
      expect(resizeHandlers).toHaveLength(1);
      resizeHandlers[0]!(100, 30);
      resizeHandlers[0]!(120, 40);
      const updateAuto = globalCommand(h, "agy-client.update.auto");
      const titleDesc = Object.getOwnPropertyDescriptor(updateAuto, "title");
      expect(typeof titleDesc?.get).toBe("function");
      expect(updateAuto.title).toContain("Off");
    }, { setup: (h) => {
        h.context.renderer.width = 100;
        h.context.renderer.height = 30;
        h.context.renderer.on = (event: string, handler: (width?: unknown, height?: unknown) => void) => {
          if (event === "resize") resizeHandlers.push(handler);
        };
        quota = installQuotaMemory(h);
        h.rpc.status = async (input: any, opts: any) => { statusCalls.push({ input, opts }); return baseStatus; };
        h.rpc.getSettings = async (input: any, opts: any) => { settingsCalls.push({ input, opts }); return baseSettings; };
        h.context.data.session.get = (id: string) => (id === "sess-1" ? { location: { directory: "/custom" } } : undefined);
      } });
  }
  test.each([
    ["tos_disabled", () => ({ kind: "tos_disabled", message: "stale" })],
    ["cooldown", () => ({ kind: "cooldown", untilMs: Date.now() + 60_000, message: "Antigravity cooldown active." })],
  ] as Array<[string, () => any]>)("hydrateInitialState clears stale memory block and alert for %s", async (_kind, makeBlock) => {
    let quota!: ReturnType<typeof installQuotaMemory>;
    await runTui(undefined, {
      setup: (h) => {
        quota = installQuotaMemory(h, { entries: [], alert: "stale alert", block: makeBlock() });
        h.rpc.status = async () => ({ ...baseStatus, block: { kind: "none" } });
      },
    }, async () => {
      await flushMicrotasks(20);
      expect(quota.updates).toBe(1);
      expect(quota.stored.block).toBeUndefined();
      expect(quota.stored.alert).toBeUndefined();
    });
  });
  {
    let quotaCalls = 0;
    tuiTest("background quota polling waits for hydrated settings and manual quota still runs immediately", sessionRouter, async (h) => {
      await flushMicrotasks(25);
      expect(quotaCalls).toBe(0);
      await globalCommand(h, "agy-client.quota").run();
      await flushMicrotasks(10);
      expect(quotaCalls).toBe(1);
      expect(h.dialogShows).toHaveLength(1);
    }, { setup: (h) => {
        h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" });
        h.rpc.quota = async () => { quotaCalls += 1; return { text: "", entries: [] }; };
        h.rpc.getSettings = async () => ({ ...baseSettings, effective: { ...baseSettings.effective, tui: { quotaIndicator: false, sidebar: false, commands: true } } });
      } });
  }
  {
    let quotaCalls = 0;
    tuiTest("runQuota error restores the quota polling timer and clears the previous wake", undefined, async (h, _cleanup, _clock, timers) => {
      await flushMicrotasks(25);
      expect(quotaCalls).toBe(1);
      const pendingBefore = timers.pending();
      expect(pendingBefore).toHaveLength(1);
      const previousWake = pendingBefore[0]!;
      await globalCommand(h, "agy-client.quota").run();
      await flushMicrotasks(10);
      expect(quotaCalls).toBe(2);
      expect(h.toasts.at(-1)).toMatchObject({ title: "Antigravity Quota", message: "Network glitch", variant: "error" });
      expect(previousWake.cleared).toBe(true);
      const pendingAfter = timers.pending();
      expect(pendingAfter).toHaveLength(1);
      expect(pendingAfter[0]).not.toBe(previousWake);
      expect(pendingAfter[0]!.delay).toBeGreaterThan(0);
      expect(pendingAfter[0]!.delay).toBeLessThanOrEqual(300_000);
    }, { timers: true, setup: (h) => {
        h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" });
        h.rpc.quota = async () => {
          quotaCalls += 1;
          if (quotaCalls === 1) return { text: "", entries: [] };
          throw new Error("Network glitch");
        };
      } });
  }
  tuiTest("settings_changed tracks requiresRefresh independently of content signature dedupe", sessionRouter, async (h) => {
    await flushMicrotasks(25);
    const banner = (): any => h.slots.find((slot: any) => slot.append === "session.composer.top")!.render().props.when;
    expect(banner()).toBeNull();
    const eventPayload = { effective: baseSettings.effective, overrides: {}, requiresRefresh: true, changedKeys: ["tui.sidebar"] };
    emitSettings(h, { ...eventPayload, updatedAt: 101 });
    expect(banner()).toMatchObject({ kind: "refresh" });
    await globalCommand(h, "agy-client.refresh").run();
    await flushMicrotasks(10);
    expect(banner()).toBeNull();
    emitSettings(h, { ...eventPayload, updatedAt: 999, requiresRefresh: false, changedKeys: [] });
    expect(banner()).toBeNull();
    emitSettings(h, { ...eventPayload, updatedAt: 1000, changedKeys: ["tui.commands"] });
    expect(banner()).toMatchObject({ kind: "refresh" });
  }, { flush: 10 });
  {
    let headingReads = 0;
    const headingToken: Record<string, string> = {};
    Object.defineProperty(headingToken, "color", { enumerable: true, get: () => { headingReads += 1; return "#abc"; } });
    tuiTest("markdown style loads lazily on the first markdown dialog and rebuilds only for new token references", undefined, async (h) => {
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
    }, { setup: (h) => {
        coreState.calls = []; coreState.styles = []; solidState.effects = [];
        h.context.theme.markdown.heading = headingToken;
      } });
  }
  {
    let quotaCalls = 0;
    tuiTest("consolidated quota trigger schedules one wake, pauses under cooldown and ToS, and resumes cleanly", undefined, async (h, _cleanup, _clock, timers) => {
      await flushMicrotasks(25);
      expect(quotaCalls).toBe(1);
      expect(timers.pending()).toHaveLength(1);
      expect(timers.pending()[0]!.delay).toBeGreaterThan(0);
      expect(timers.pending()[0]!.delay).toBeLessThanOrEqual(300_000);
      timers.pending().at(-1)?.fn();
      await flushMicrotasks(10);
      expect(quotaCalls).toBe(1);
      expect(timers.pending()).toHaveLength(1);
      emitState(h, { kind: "cooldown", untilMs: Date.now() + 60_000, message: "Rate limited; retry later." });
      await flushMicrotasks(10);
      expect(timers.pending()).toHaveLength(1);
      expect(timers.pending()[0]!.delay).toBeLessThanOrEqual(60_000);
      timers.pending().at(-1)?.fn();
      await flushMicrotasks(10);
      expect(quotaCalls).toBe(1);
      emitState(h, { kind: "none" });
      await flushMicrotasks(25);
      expect(quotaCalls).toBe(2);
      expect(timers.pending()).toHaveLength(1);
      expect(timers.pending()[0]!.delay).toBeLessThanOrEqual(300_000);
      emitState(h, { kind: "tos_disabled", message: "Account disabled for Terms of Service violation." });
      await flushMicrotasks(10);
      expect(quotaCalls).toBe(2);
      expect(timers.pending()).toHaveLength(0);
      emitState(h, { kind: "none" });
      await flushMicrotasks(25);
      expect(quotaCalls).toBe(3);
      expect(timers.pending()).toHaveLength(1);
      expect(timers.pending()[0]!.delay).toBeLessThanOrEqual(300_000);
    }, { timers: true, setup: (h) => {
        h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" });
        h.rpc.quota = async () => { quotaCalls += 1; return { text: "", entries: [] }; };
      } });
  }
  {
    let model: any = { providerID: "agy-client", modelID: "gemini-3" };
    let quotaCalls = 0;
    tuiTest("cooldown expiry timer stays armed on inactive surfaces while quota polling keeps paused", undefined, async (h, _cleanup, _clock, timers) => {
      await flushMicrotasks(25);
      expect(quotaCalls).toBe(1);
      const quotaEffect = solidState.effects[0]!;
      expect(quotaEffect).toBeDefined();
      emitState(h, { kind: "cooldown", untilMs: Date.now() + 60_000, message: "Rate limited; retry later." });
      await flushMicrotasks(10);
      expect(timers.pending()).toHaveLength(1);
      expect(timers.pending()[0]!.delay).toBeGreaterThan(0);
      expect(timers.pending()[0]!.delay).toBeLessThanOrEqual(60_000);
      model = { providerID: "other", modelID: "gpt-5" };
      quotaEffect();
      await flushMicrotasks(10);
      expect(quotaCalls).toBe(1);
      expect(timers.pending()).toHaveLength(1);
      expect(timers.pending()[0]!.delay).toBeGreaterThan(0);
      expect(timers.pending()[0]!.delay).toBeLessThanOrEqual(60_000);
      emitSettings(h, { effective: { ...baseSettings.effective, tui: { quotaIndicator: false, sidebar: false, commands: true } }, overrides: {}, requiresRefresh: false });
      quotaEffect();
      await flushMicrotasks(10);
      expect(quotaCalls).toBe(1);
      expect(timers.pending()).toHaveLength(1);
      expect(timers.pending()[0]!.delay).toBeGreaterThan(0);
      expect(timers.pending()[0]!.delay).toBeLessThanOrEqual(60_000);
      model = { providerID: "agy-client", modelID: "gemini-3" };
      quotaEffect();
      await flushMicrotasks(10);
      expect(quotaCalls).toBe(1);
      expect(timers.pending()).toHaveLength(1);
      expect(timers.pending()[0]!.delay).toBeGreaterThan(0);
      expect(timers.pending()[0]!.delay).toBeLessThanOrEqual(60_000);
    }, { timers: true, setup: (h) => {
        solidState.effects = [];
        h.context.ui.model.current = () => model;
        h.rpc.quota = async () => { quotaCalls += 1; return { text: "", entries: [] }; };
      } });
  }
  test("showTextDialog clears copy timers on close, onClose, and unmount without retaining closed dialog cleanups", async () => {
    const h = createHarness();
    h.context.renderer.height = 40;
    h.context.renderer.copyToClipboardOSC52 = () => true;
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    let nextTimerId = 1;
    const clearedIds: number[] = [], activeIds = new Set<number>();
    globalThis.setTimeout = ((fn: any, delay?: number) => {
      if (delay === 2000) { const id = nextTimerId++; activeIds.add(id); return { id, unref() {} } as unknown as ReturnType<typeof setTimeout>; }
      return realSetTimeout(fn, delay);
    }) as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((handle: any) => { if (handle && typeof handle.id === "number") { clearedIds.push(handle.id); activeIds.delete(handle.id); return; } realClearTimeout(handle); }) as unknown as typeof clearTimeout;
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
      cleanup(); globalThis.setTimeout = realSetTimeout; globalThis.clearTimeout = realClearTimeout;
      await flushMicrotasks(10);
    }
    expect(activeIds.size).toBe(0);
    expect(clearedIds).toHaveLength(7);
  });
  {
    let quota!: ReturnType<typeof installQuotaMemory>;
    tuiTest("quota_updated reuses stored entry identities and skips store writes when entries, block, and alert are unchanged", sessionRouter, async (h) => {
      await flushMicrotasks(25);
      const entries = [
        { name: "gemini", label: "Gemini", percentRemaining: 40, resetTimeIso: new Date(Date.now() + 3_600_000).toISOString() },
        { name: "claude", label: "Claude", percentRemaining: 70, window: "weekly" },
      ];
      const emitQuota = () => emitQuotaUpdated(h, entries, Date.now());
      emitQuota();
      const firstEntries = quota.stored.entries;
      const firstEntry = firstEntries[0];
      expect(quota.updates).toBe(1);
      expect(firstEntries).not.toBe(entries);
      expect(firstEntry).not.toBe(entries[0]);
      emitQuota();
      expect(quota.updates).toBe(1);
      expect(quota.stored.entries).toBe(firstEntries);
      expect(quota.stored.entries[0]).toBe(firstEntry);
      emitState(h, { kind: "cooldown", untilMs: Date.now() + 60_000, message: "Rate limited; retry later." });
      expect(quota.updates).toBe(2);
      expect(quota.stored.entries).toBe(firstEntries);
      expect(quota.stored.entries[0]).toBe(firstEntry);
    }, { setup: (h) => { quota = installQuotaMemory(h); } });
  }
  test.each([["stale", true], ["fresh", false]])("hydrateInitialState refetches stale quota_updated from hydration and skips fresh quota_updated (%s)", async (_label, stale) => {
    let settingsPending!: ReturnType<typeof deferred<any>>;
    let quotaCalls = 0;
    await runTui(sessionRouter, { setup: (h) => {
        h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" });
        h.rpc.status = async () => ({ ...baseStatus, tui: { ...baseStatus.tui, quotaIndicator: true } });
        settingsPending = deferred<any>();
        h.rpc.getSettings = () => settingsPending.promise;
        h.rpc.quota = async () => { quotaCalls += 1; return { text: "", entries: [] }; };
      } }, async (h) => {
      await flushMicrotasks(5);
      emitQuotaUpdated(h, [{ name: "gemini", label: "Gemini", percentRemaining: 80 }], stale ? Date.now() - 600_000 : Date.now());
      settingsPending.resolve({ ...baseSettings, effective: { ...baseSettings.effective, tui: { ...baseSettings.effective.tui, quotaIndicator: true } } });
      await flushMicrotasks(25);
      expect(quotaCalls).toBe(stale ? 1 : 0);
    });
  });
  test.each([["active", false], ["inactive", true]])("expired cooldown clears home alert and composer banner on poll wakeup (%s)", async (_label, inactive) => {
    let quota!: ReturnType<typeof captureQuotaMemory>;
    let cooldownBlock: any;
    const pending = deferred<any>();
    let quotaCalls = 0;
    await runTui(sessionRouter, { clock: true, setup: (h, clock) => {
        quota = captureQuotaMemory(h);
        cooldownBlock = { kind: "cooldown", untilMs: clock.now() + 60_000, message: "Rate limited; retry later." };
        h.rpc.status = async () => ({
          ...baseStatus,
          block: cooldownBlock,
          ...(inactive ? { tui: { ...baseStatus.tui, quotaIndicator: false, sidebar: false } } : {}),
        });
        if (inactive) {
          h.rpc.getSettings = async () => ({ ...baseSettings, effective: { ...baseSettings.effective, tui: { quotaIndicator: false, sidebar: false, commands: true } } });
        }
        h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" });
        if (inactive) h.rpc.quota = async () => { quotaCalls += 1; return { text: "", entries: [] }; };
      } }, async (h, _cleanup, clock) => {
      await flushMicrotasks(25);
      if (inactive) expect(quotaCalls).toBe(0);
      expect(quota.current.block).toEqual(cooldownBlock);
      const homeSlot = h.slots.find((s) => s.append === "home.footer.status")!;
      const bannerSlot = h.slots.find((s) => s.append === "session.composer.top")!;
      expect(homeSlot.render({}).props.when).toBeDefined();
      expect(bannerSlot.render({}).props.when).toMatchObject({ kind: "blocked" });
      if (!inactive) h.rpc.quota = () => { quotaCalls += 1; return pending.promise; };
      const wake = clock.timers.filter((t) => !t.cleared && t.delay > 0 && t.delay <= 60_000).at(-1);
      expect(wake).toBeDefined();
      clock.setNow(cooldownBlock.untilMs);
      wake!.fn();
      await flushMicrotasks(inactive ? 10 : 5);
      expect(quotaCalls).toBe(inactive ? 0 : 1);
      expect(quota.current.block).toBeUndefined();
      expect(quota.current.alert).toBeUndefined();
      expect(homeSlot.render({}).props.when).toBeUndefined();
      expect(bannerSlot.render({}).props.when).toBeFalsy();
      if (!inactive) { pending.resolve({ text: "", entries: [] }); await flushMicrotasks(10); }
    });
  });
  tuiTest("quota countdown ticker updates relative text every 60 seconds only while timed data exists", sessionRouter, async (h, cleanup, clock) => {
    await flushMicrotasks(25);
    const activeIntervals = () => clock.intervals.filter((item) => !item.cleared);
    expect(activeIntervals()).toHaveLength(0);
    const resetTimeIso = new Date(clock.now() + 2 * 3_600_000 + 30 * 60_000).toISOString();
    emitQuotaUpdated(h, [{ name: "gemini", label: "Gemini", percentRemaining: 40, resetTimeIso }], clock.now());
    expect(activeIntervals()).toHaveLength(1);
    expect(activeIntervals()[0]!.delay).toBe(60_000);
    expect(activeIntervals()[0]!.unrefCalls).toBe(1);
    const sidebarClaim = h.slots.find((entry) => entry.append === "sidebar.content")!;
    const badgeClaim = h.slots.find((entry) => entry.append === "prompt.footer")!;
    const sidebarReset = () => sidebarClaim.render({}).props.when.rows[0].resetText;
    const badgeReset = () => badgeClaim.render({ mode: "normal", showDetails: true }).props.when.resetText;
    expect(sidebarReset()).toBe("in 2h 30m");
    expect(badgeReset()).toBe(" · 2h30m");
    clock.setNow(clock.now() + 3_600_000);
    expect(sidebarReset()).toBe("in 2h 30m");
    expect(badgeReset()).toBe(" · 2h30m");
    activeIntervals()[0]!.fn();
    expect(sidebarReset()).toBe("in 1h 30m");
    expect(badgeReset()).toBe(" · 1h30m");
    emitQuotaUpdated(h, [{ name: "gemini", label: "Gemini", percentRemaining: 40 }], clock.now());
    expect(activeIntervals()).toHaveLength(0);
    expect(clock.intervals).toHaveLength(1);
    emitState(h, { kind: "cooldown", untilMs: clock.now() + 60_000, message: "Rate limited; retry later." });
    expect(activeIntervals()).toHaveLength(1);
    expect(clock.intervals).toHaveLength(2);
    expect(activeIntervals()[0]!.unrefCalls).toBe(1);
    cleanup();
    expect(activeIntervals()).toHaveLength(0);
  }, { clock: true, setup: (h) => {
      h.rpc.status = async () => ({ ...baseStatus, tui: { ...baseStatus.tui, quotaIndicator: true, sidebar: true } });
      h.rpc.getSettings = async () => ({ ...baseSettings, effective: { ...baseSettings.effective, tui: { ...baseSettings.effective.tui, quotaIndicator: true, sidebar: true } } });
      h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" });
    } });
  tuiTest("quota countdown ticker idles for expired or invalid resetTimeIso and stops when reset passes", sessionRouter, async (h, _cleanup, clock) => {
    await flushMicrotasks(25);
    const activeIntervals = () => clock.intervals.filter((item) => !item.cleared);
    const base = clock.now();
    emitQuotaUpdated(h, [{ name: "gemini", label: "Gemini", percentRemaining: 40, resetTimeIso: new Date(base - 60_000).toISOString() }], base);
    expect(activeIntervals()).toHaveLength(0);
    emitQuotaUpdated(h, [{ name: "gemini", label: "Gemini", percentRemaining: 40, resetTimeIso: "not-a-date" }], base);
    expect(activeIntervals()).toHaveLength(0);
    const resetAt = base + 120_000;
    emitQuotaUpdated(h, [{ name: "gemini", label: "Gemini", percentRemaining: 40, resetTimeIso: new Date(resetAt).toISOString() }], base);
    expect(activeIntervals()).toHaveLength(1);
    clock.setNow(resetAt);
    activeIntervals()[0]!.fn();
    expect(activeIntervals()).toHaveLength(0);
  }, { clock: true, setup: (h) => {
      h.rpc.status = async () => ({ ...baseStatus, tui: { ...baseStatus.tui, quotaIndicator: true, sidebar: true } });
      h.rpc.getSettings = async () => ({ ...baseSettings, effective: { ...baseSettings.effective, tui: { ...baseSettings.effective.tui, quotaIndicator: true, sidebar: true } } });
      h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" });
    } });
  {
    let quotaCalls = 0;
    let startNow = 0;
    let cooldownBlock: any;
    tuiTest("cooldown wake-up refreshes immediately after a pre-cooldown success and a mid-cooldown fetch error", sessionRouter, async (h, _cleanup, clock) => {
      await flushMicrotasks(25);
      expect(quotaCalls).toBe(1);
      emitState(h, { kind: "cooldown", ...cooldownBlock });
      await flushMicrotasks(10);
      clock.setNow(startNow + 55_000);
      await globalCommand(h, "agy-client.quota").run();
      await flushMicrotasks(10);
      expect(quotaCalls).toBe(2);
      const callsBeforeWake = quotaCalls;
      const wake = clock.timers.filter((t) => !t.cleared && t.delay > 0 && t.delay <= 60_000).at(-1);
      expect(wake).toBeDefined();
      clock.setNow(cooldownBlock.untilMs);
      wake!.fn();
      await flushMicrotasks(15);
      expect(quotaCalls).toBe(callsBeforeWake + 1);
    }, { clock: true, setup: (h, clock) => {
        h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" });
        startNow = clock.now();
        cooldownBlock = { kind: "cooldown" as const, untilMs: startNow + 60_000, message: "Rate limited; retry later." };
        h.rpc.quota = async () => {
          quotaCalls += 1;
          if (quotaCalls === 2) throw new Error("socket hangup");
          return { text: "", entries: [{ name: "gemini", label: "Gemini", percentRemaining: 55 }] };
        };
      } });
  }
  tuiTest("requiresRefresh clears only on requiresRefresh false with non-empty or missing changedKeys", sessionRouter, async (h) => {
    await flushMicrotasks(25);
    const banner = (): any => h.slots.find((slot: any) => slot.append === "session.composer.top")!.render().props.when;
    const refreshCommand = globalCommand(h, "agy-client.refresh");
    const emit = (requiresRefresh: boolean, changedKeys?: string[]) => emitSettings(h, {
      effective: baseSettings.effective, overrides: {}, requiresRefresh, ...(changedKeys !== undefined ? { changedKeys } : {}),
    });
    emit(true, ["tui.sidebar"]);
    expect(banner()).toMatchObject({ kind: "refresh" });
    expect(refreshCommand.suggested).toBe(true);
    emit(false, []);
    expect(banner()).toMatchObject({ kind: "refresh" });
    emit(false, ["tui.sidebar"]);
    expect(banner()).toBeNull();
    expect(refreshCommand.suggested).toBe(false);
    emit(true, ["tui.sidebar"]);
    expect(banner()).toMatchObject({ kind: "refresh" });
    h.rpc.updateSettings = async () => ({ ...baseSettings, requiresRefresh: false, changedKeys: ["updates.autoCheck"] });
    await globalCommand(h, "agy-client.update.auto").run();
    expect(banner()).toBeNull();
    expect(refreshCommand.suggested).toBe(false);
  }, { flush: 10 });
  {
    let quota: ReturnType<typeof captureQuotaMemory>;
    const pendingStatus = deferred<any>();
    tuiTest("hydrateInitialState does not overwrite a newer state_changed push when slow rpc.status resolves", sessionRouter, async (h) => {
      await flushMicrotasks(5);
      const pushedBlock = { kind: "cooldown" as const, untilMs: Date.now() + 45_000, message: "Pushed cooldown." };
      emitState(h, pushedBlock);
      pendingStatus.resolve({ ...baseStatus, block: { kind: "none" } });
      await flushMicrotasks(20);
      expect(quota.current.block).toEqual(pushedBlock);
      expect(quota.current.alert).toBe("Pushed cooldown.");
    }, { setup: (h) => { quota = captureQuotaMemory(h); h.rpc.status = () => pendingStatus.promise; } });
  }
  tuiTest("runStatus schedules a cooldown wake timer when the quota surface is inactive", undefined, async (h, _cleanup, clock) => {
    await flushMicrotasks(25);
    const cooldownBlock = { kind: "cooldown" as const, untilMs: clock.now() + 60_000, message: "Rate limited; retry later." };
    h.rpc.status = async () => ({ ...baseStatus, block: cooldownBlock });
    await globalCommand(h, "agy-client.status").run();
    await flushMicrotasks(10);
    const wake = clock.timers.filter((timer) => !timer.cleared && timer.delay > 0 && timer.delay <= 60_000).at(-1);
    expect(wake).toBeDefined();
    expect(wake!.delay).toBe(60_000);
  }, { clock: true, setup: (h) => {
      h.context.ui.model.current = () => ({ providerID: "agy-client", modelID: "gemini-3" });
      const inactiveTui = { ...baseStatus.tui, quotaIndicator: false, sidebar: false };
      h.rpc.status = async () => ({ ...baseStatus, tui: inactiveTui });
      h.rpc.getSettings = async () => ({ ...baseSettings, effective: { ...baseSettings.effective, tui: { ...baseSettings.effective.tui, quotaIndicator: false, sidebar: false } } });
    } });
  tuiTest("home.footer.status tracks nowTick and clears after the clock advances past a cooldown untilMs", undefined, async (h, _cleanup, clock) => {
    await flushMicrotasks(25);
    const cooldownBlock = { kind: "cooldown" as const, untilMs: clock.now() + 60_000, message: "Rate limited; retry later." };
    emitState(h, cooldownBlock);
    const homeSlot = h.slots.find((entry) => entry.append === "home.footer.status")!;
    expect(homeSlot.render({}).props.when).toMatchObject({ level: "warn", text: "Rate limited; retry later." });
    const ticker = clock.intervals.filter((item) => !item.cleared && item.delay === 60_000).at(-1);
    expect(ticker).toBeDefined();
    clock.setNow(cooldownBlock.untilMs + 1);
    expect(homeSlot.render({}).props.when).toBeDefined();
    ticker!.fn();
    expect(homeSlot.render({}).props.when).toBeUndefined();
  }, { clock: true });
  {
    const hydrateLocalCases = ["runStatus", "quotaError", "quotaSuccess", "reconnect"] as const;
    test.each(hydrateLocalCases)("B39 hydration ignores slow status after local %s block mutation", async (mode) => {
      let quota!: ReturnType<typeof installQuotaMemory>;
      let clockNow = Date.now();
      let oldBlock: any;
      let statusCalls = 0;
      const hydration = deferred<any>();
      const freshBlock = () => ({ kind: "cooldown" as const, untilMs: clockNow + 60_000, message: "Fresh cooldown." });
      await runTui(sessionRouter, { clock: true, setup: (h, clock) => {
        clockNow = clock.now();
        oldBlock = { kind: "cooldown" as const, untilMs: clockNow + 30_000, message: "Old cooldown." };
        quota = installQuotaMemory(h, mode === "quotaSuccess" ? { entries: [], alert: oldBlock.message, block: oldBlock } : undefined);
        h.rpc.status = () => {
          statusCalls += 1;
          return statusCalls === 1 ? hydration.promise : Promise.resolve({ ...baseStatus, block: freshBlock() });
        };
        h.rpc.quota = async () => {
          if (mode === "quotaError") throw { message: "Fresh cooldown.", data: freshBlock() };
          return { text: "", entries: [{ name: "gemini", label: "Gemini", percentRemaining: 50 }] };
        };
      } }, async (h, _cleanup, clock) => {
        await flushMicrotasks(5);
        if (mode === "runStatus") {
          await globalCommand(h, "agy-client.status").run();
        } else if (mode === "quotaError" || mode === "quotaSuccess") {
          await globalCommand(h, "agy-client.quota").run();
        } else {
          h.handlers.get("server.connected")?.[0]?.();
          await flushMicrotasks(5);
          const debounce = clock.timers.filter((timer) => !timer.cleared && timer.delay === 2_000).at(-1);
          expect(debounce).toBeDefined();
          debounce!.fn();
        }
        await flushMicrotasks(15);
        const expectFresh = () => {
          if (mode === "quotaSuccess") {
            expect(quota.stored.block).toBeUndefined();
            expect(quota.stored.alert).toBeUndefined();
            expect(quota.stored.entries[0]?.percentRemaining).toBe(50);
          } else if (mode === "quotaError") {
            expect(quota.stored.block).toMatchObject({ kind: "cooldown", message: "Fresh cooldown." });
            expect(quota.stored.alert).toBe("Fresh cooldown.");
          } else {
            expect(quota.stored.block).toEqual(freshBlock());
            expect(quota.stored.alert).toBe("Fresh cooldown.");
          }
        };
        expectFresh();
        hydration.resolve({ ...baseStatus, block: mode === "quotaSuccess" ? oldBlock : { kind: "none" } });
        await flushMicrotasks(20);
        expectFresh();
      });
    });
  }
  test.each([
    ["untilMs-less cooldown", { kind: "cooldown", message: "Rate limited; retry later." }, false, 0],
    ["infinite cooldown", { kind: "cooldown", untilMs: Infinity, message: "Rate limited; retry later." }, false, 0],
    ["finite cooldown", { kind: "cooldown", untilMs: 60_000, message: "Rate limited; retry later." }, true, 60_000],
  ])("B39 quota timers are bounded for %s", async (_label, template: any, expectTicker, expectWakeDelay) => {
    await runTui(sessionRouter, { clock: true }, async (h, _cleanup, clock) => {
      await flushMicrotasks(25);
      const block = { ...template, ...(typeof template.untilMs === "number" && Number.isFinite(template.untilMs) ? { untilMs: clock.now() + template.untilMs } : {}) };
      emitState(h, block);
      const activeIntervals = () => clock.intervals.filter((item) => !item.cleared && item.delay === 60_000);
      const pendingWakes = () => clock.timers.filter((timer) => !timer.cleared && timer.delay > 0);
      expect(activeIntervals().length).toBe(expectTicker ? 1 : 0);
      expect(pendingWakes().map((timer) => timer.delay)).toEqual(expectWakeDelay === 0 ? [] : [expectWakeDelay]);
      if (expectTicker) {
        clock.setNow(block.untilMs + 1);
        activeIntervals()[0]!.fn();
        expect(activeIntervals().length).toBe(0);
      }
    });
  });
  test("B39 bounded cooldown wake re-arms until expiry without clearing the block early", async () => {
    await runTui(sessionRouter, { clock: true }, async (h, _cleanup, clock) => {
      await flushMicrotasks(25);
      const untilMs = clock.now() + 6 * QUOTA_REFRESH_INTERVAL_MS;
      emitState(h, { kind: "cooldown", untilMs, message: "Rate limited; retry later." });
      const pendingWakes = () => clock.timers.filter((timer) => !timer.cleared && timer.delay > 0);
      let wake = pendingWakes().at(-1);
      expect(wake).toBeDefined();
      expect(wake!.delay).toBe(QUOTA_REFRESH_INTERVAL_MS);
      clock.setNow(clock.now() + QUOTA_REFRESH_INTERVAL_MS);
      wake!.fn();
      await flushMicrotasks(10);
      wake = pendingWakes().at(-1);
      expect(wake).toBeDefined();
      expect(wake!.delay).toBe(QUOTA_REFRESH_INTERVAL_MS);
      const homeSlot = h.slots.find((entry) => entry.append === "home.footer.status")!;
      expect(homeSlot.render({}).props.when).toMatchObject({ text: "Rate limited; retry later." });
    });
  });
});
