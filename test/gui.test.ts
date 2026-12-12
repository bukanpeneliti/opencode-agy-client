import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Host } from "@opencode/plugin/host";
import { Rpc } from "@opencode/plugin/rpc";
import {
  GUI_PROVIDER_ID,
  buildComposerPillView,
  buildQuotaRequestKey,
  combineAbortSignals,
  formatGuiPillLabel,
  formatGuiQuotaRowDetail,
  parseQuotaRequestKey,
  parseQuotaResponse,
  parseStatusResponse,
  quotaLevelToPillTone,
  resolveGuiOptions,
  resolveGuiRpcTarget,
  resolveGuiSessionDirectory,
  selectServerQuotaEntries,
} from "../src/gui-helpers.js";
import type { QuotaEntryLike } from "../src/tui-helpers.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bundlePath = path.join(repoRoot, "src", "gui-experimental.cjs");
const modulesPath = path.join(repoRoot, "node_modules", "@opencode", "plugin", "dist", "gui", "modules.js");

const SAMPLE_ENTRIES: readonly QuotaEntryLike[] = [
  {
    name: "gemini-3-pro",
    label: "Gemini 3 Pro",
    percentRemaining: 84.6,
    resetTimeIso: "2026-12-12T06:30:00.000Z",
  },
  {
    name: "claude-sonnet",
    label: "Claude / GPT",
    percentRemaining: 28,
    resetTimeIso: "2026-12-12T04:45:00.000Z",
  },
];

const NOW_MS = Date.parse("2026-12-12T04:15:00.000Z");

describe("GUI pure helpers", () => {
  test("resolveGuiOptions normalizes defaults and boolean flags", () => {
    expect(resolveGuiOptions(undefined)).toEqual({ enabled: true, commands: true, quotaPill: true });
    expect(resolveGuiOptions({ gui: false })).toEqual({ enabled: false, commands: false, quotaPill: false });
    expect(resolveGuiOptions({ gui: { enabled: false, commands: true, quotaPill: true } })).toEqual({
      enabled: false,
      commands: false,
      quotaPill: false,
    });
    expect(resolveGuiOptions({ gui: { commands: false } })).toEqual({
      enabled: true,
      commands: false,
      quotaPill: true,
    });
    expect(resolveGuiOptions({ gui: { quotaPill: false } })).toEqual({
      enabled: true,
      commands: true,
      quotaPill: false,
    });
  });

  test("resolveGuiSessionDirectory prefers location.directory over session.directory", () => {
    expect(
      resolveGuiSessionDirectory({
        directory: "D:\\fallback",
        location: { directory: "D:\\worktree\\branch" },
      }),
    ).toBe("D:\\worktree\\branch");
    expect(resolveGuiSessionDirectory({ directory: "  D:\\repo  " })).toBe("D:\\repo");
    expect(resolveGuiSessionDirectory({ directory: "   " })).toBeUndefined();
    expect(resolveGuiSessionDirectory(undefined)).toBeUndefined();
  });

  test("resolveGuiRpcTarget scopes client, sessionID, location, and signal", () => {
    const fallbackClient = { tag: "fallback" } as any;
    const remoteClient = { tag: "remote" } as any;
    const ac = new AbortController();

    const scoped = resolveGuiRpcTarget(
      {
        id: "ses_123",
        directory: "D:\\repo",
        location: { directory: "D:\\repo-wt" },
        server: { id: "ssh:dev", client: remoteClient },
      },
      fallbackClient,
      ac.signal,
    );
    expect(scoped.client).toBe(remoteClient);
    expect(scoped.serverId).toBe("ssh:dev");
    expect(scoped.sessionID).toBe("ses_123");
    expect(scoped.directory).toBe("D:\\repo-wt");
    expect(scoped.options).toEqual({
      location: { directory: "D:\\repo-wt" },
      signal: ac.signal,
    });

    const home = resolveGuiRpcTarget(undefined, fallbackClient);
    expect(home.client).toBe(fallbackClient);
    expect(home.serverId).toBe("default");
    expect(home.sessionID).toBeUndefined();
    expect(home.options).toBeUndefined();
  });

  test("buildQuotaRequestKey and parseQuotaRequestKey round-trip Windows paths and gate by provider", () => {
    expect(buildQuotaRequestKey("anthropic", "sidecar", "D:\\repo", 0)).toBeUndefined();
    const key = buildQuotaRequestKey(GUI_PROVIDER_ID, "sidecar", "C:\\Users\\dev\\proj", 3);
    expect(typeof key).toBe("string");
    expect(parseQuotaRequestKey(key!)).toEqual({
      serverId: "sidecar",
      directory: "C:\\Users\\dev\\proj",
      refreshTick: 3,
    });
  });

  test("selectServerQuotaEntries isolates servers and prefers newer timestamps", () => {
    const fetched = { serverId: "sidecar", entries: [SAMPLE_ENTRIES[0]], updatedAt: 100 };
    const manual = { serverId: "sidecar", entries: [SAMPLE_ENTRIES[1]], updatedAt: 200 };
    const other = { serverId: "remote", entries: [SAMPLE_ENTRIES[1]], updatedAt: 999 };

    expect(selectServerQuotaEntries("sidecar", fetched, manual)).toEqual([SAMPLE_ENTRIES[1]]);
    expect(selectServerQuotaEntries("sidecar", fetched, other)).toEqual([SAMPLE_ENTRIES[0]]);
    expect(selectServerQuotaEntries("unknown", fetched, manual)).toEqual([]);
  });

  test("parseStatusResponse and parseQuotaResponse handle valid and malformed payloads", () => {
    expect(parseStatusResponse({ summary: "Bridge ready" })).toEqual({ summary: "Bridge ready" });
    expect(parseStatusResponse({})).toEqual({ summary: "No Antigravity status summary returned." });

    const parsed = parseQuotaResponse({
      text: "Fallback",
      entries: [
        SAMPLE_ENTRIES[0],
        { name: "bad", label: "Bad", percentRemaining: Number.NaN },
        null,
      ],
    });
    expect(parsed.text).toBe("Fallback");
    expect(parsed.entries).toEqual([SAMPLE_ENTRIES[0]]);
  });

  test("combineAbortSignals propagates abort from any source signal", () => {
    const a = new AbortController();
    const b = new AbortController();
    const combined = combineAbortSignals(a.signal, b.signal);
    expect(combined).toBeDefined();
    expect(combined!.aborted).toBe(false);
    b.abort();
    expect(combined!.aborted).toBe(true);
  });

  test("buildComposerPillView hides for non-agy models and formats quota, tones, and actions for agy-client", () => {
    const calls: string[] = [];
    const actions = {
      showStatus: () => calls.push("status"),
      showVerboseStatus: () => calls.push("verbose"),
      showQuota: () => calls.push("quota"),
      refreshSession: () => calls.push("refresh"),
    };

    expect(
      buildComposerPillView({
        providerID: "anthropic",
        modelID: "claude-sonnet-4-5",
        entries: SAMPLE_ENTRIES,
        loading: false,
        hasError: false,
        nowMs: NOW_MS,
        actions,
      }),
    ).toBeUndefined();

    const geminiView = buildComposerPillView({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: false,
      nowMs: NOW_MS,
      actions,
    });
    expect(geminiView).toBeDefined();
    expect(geminiView!.label).toBe("AGY 85% · 2h15m");
    expect(geminiView!.icon).toBe("status");
    expect(geminiView!.tone).toBe("success");
    expect(geminiView!.title).toBe("Antigravity");
    expect(geminiView!.rows?.map((r) => r.label)).toEqual([
      "Show status",
      "Show verbose status",
      "Show quota",
      "Refresh ACP session",
    ]);
    expect(geminiView!.rows?.[2]?.detail).toBe("85% · 2h15m");
    for (const row of geminiView!.rows ?? []) {
      row.run?.();
    }
    expect(calls).toEqual(["status", "verbose", "quota", "refresh"]);

    const claudeView = buildComposerPillView({
      providerID: GUI_PROVIDER_ID,
      modelID: "claude-sonnet-4-5",
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: false,
      nowMs: NOW_MS,
      actions,
    });
    expect(claudeView!.label).toBe("AGY 28% · 30m");
    expect(claudeView!.tone).toBe("warning");
    expect(claudeView!.icon).toBe("warning");

    const lowView = buildComposerPillView({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: [{ name: "gemini", label: "Gemini", percentRemaining: 10 }],
      loading: false,
      hasError: false,
      nowMs: NOW_MS,
      actions,
    });
    expect(lowView!.tone).toBe("danger");
    expect(lowView!.icon).toBe("circle-exclamation");
    expect(quotaLevelToPillTone("ok")).toBe("success");
    expect(quotaLevelToPillTone("warn")).toBe("warning");
    expect(quotaLevelToPillTone("low")).toBe("danger");
    expect(
      formatGuiPillLabel({
        prefix: "AGY ",
        filled: "████░",
        empty: "░",
        pctText: " 80%",
        resetText: "",
        level: "ok",
      }),
    ).toBe("AGY 80%");
    expect(
      formatGuiQuotaRowDetail({
        prefix: "AGY ",
        filled: "████░",
        empty: "░",
        pctText: " 80%",
        resetText: " · 1h5m",
        level: "ok",
      }),
    ).toBe("80% · 1h5m");

    const loadingView = buildComposerPillView({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: [],
      loading: true,
      hasError: false,
      actions,
    });
    expect(loadingView!.label).toBe("AGY …");
    expect(loadingView!.rows?.[2]?.detail).toBe("loading…");

    const errorView = buildComposerPillView({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: [],
      loading: false,
      hasError: true,
      actions,
    });
    expect(errorView!.label).toBe("AGY");
    expect(errorView!.tone).toBe("warning");
    expect(errorView!.icon).toBe("warning");
    expect(errorView!.rows?.[2]?.detail).toBe("unavailable");
  });
});

describe("GUI entrypoint bundle and runtime contract", () => {
  test("Host.resolve discovers ./gui-experimental as a CommonJS bundle with only allowed externals", async () => {
    const resolved = Host.resolve({ directory: repoRoot });
    expect(resolved.gui).toBeDefined();
    const resolvedPath = resolved.gui!.startsWith("file:") ? fileURLToPath(resolved.gui!) : path.resolve(resolved.gui!);
    expect(path.resolve(resolvedPath)).toBe(path.resolve(bundlePath));

    const { pluginSharedModules, pluginWindowModules } = await import(pathToFileURL(modulesPath).href);
    const allowed = new Set([...pluginSharedModules, ...pluginWindowModules]);
    const code = readFileSync(bundlePath, "utf8");
    const required = [...code.matchAll(/\brequire\((["'])([^"']+)\1\)/g)].map((m) => m[2]);
    expect(required.length).toBeGreaterThan(0);
    for (const spec of required) {
      expect(allowed.has(spec)).toBe(true);
    }
  });

  test("evaluated CJS bundle registers commands and ComposerPill synchronously and scopes RPC calls", async () => {
    const code = readFileSync(bundlePath, "utf8");

    const CommandToken = { kind: "registry", id: "command" };
    const ComposerPillToken = { kind: "registry", id: "composer-pill" };

    type KeyedHook = {
      source: () => unknown;
      fn: (value: unknown) => void;
      otherwise?: () => void;
      lastKey: unknown;
    };
    type LatestHook = {
      source: () => unknown;
      fetch: (value: unknown, signal: AbortSignal) => Promise<unknown>;
      state: { latest: unknown; loading: boolean; error: unknown };
      controller?: AbortController;
      lastKey: unknown;
    };

    const keyedHooks: KeyedHook[] = [];
    const latestHooks: LatestHook[] = [];

    const mockGuiSdk = {
      Plugin: { define: (def: unknown) => def },
      Command: CommandToken,
      ComposerPill: ComposerPillToken,
      createKeyed(source: () => unknown, fn: (value: unknown) => void, options?: { otherwise?: () => void }) {
        const hook: KeyedHook = { source, fn, otherwise: options?.otherwise, lastKey: Symbol("init") };
        keyedHooks.push(hook);
      },
      createLatest(source: () => unknown, fetch: (value: unknown, signal: AbortSignal) => Promise<unknown>) {
        const state = { latest: undefined as unknown, loading: false, error: undefined as unknown };
        const hook: LatestHook = { source, fetch, state, lastKey: Symbol("init") };
        latestHooks.push(hook);
        return state;
      },
    };

    async function flushReactive(): Promise<void> {
      for (const hook of keyedHooks) {
        const next = hook.source();
        if (next === hook.lastKey) continue;
        hook.lastKey = next;
        if (next === undefined || next === null || next === false) {
          hook.otherwise?.();
        } else {
          hook.fn(next);
        }
      }
      for (const hook of latestHooks) {
        const next = hook.source();
        if (next === hook.lastKey) continue;
        hook.lastKey = next;
        hook.controller?.abort();
        if (next === undefined || next === null || next === false) {
          hook.state.loading = false;
          hook.state.error = undefined;
          continue;
        }
        const controller = new AbortController();
        hook.controller = controller;
        hook.state.loading = true;
        hook.state.error = undefined;
        try {
          const result = await hook.fetch(next, controller.signal);
          if (!controller.signal.aborted) {
            hook.state.latest = result;
            hook.state.loading = false;
          }
        } catch (err) {
          if (!controller.signal.aborted) {
            hook.state.error = err;
            hook.state.loading = false;
          }
        }
      }
    }

    const fakeModule = { exports: {} as Record<string, any> };
    const fakeRequire = (id: string) => {
      if (id === "@opencode/plugin/gui") return mockGuiSdk;
      if (id === "@opencode/plugin/rpc") return { Rpc };
      throw new Error(`Unexpected require in GUI bundle: ${id}`);
    };
    new Function("require", "exports", "module", code)(fakeRequire, fakeModule.exports, fakeModule);

    const pluginDef = fakeModule.exports.default;
    expect(typeof pluginDef?.setup).toBe("function");

    const rpcCalls: Array<{ server: string; method: string; input: unknown; options: unknown }> = [];
    let unsubscribedCount = 0;
    let quotaEventHandler: (() => void) | undefined;

    function makeMockClient(server: string, failQuota = false) {
      return {
        rpc: () => ({
          status: async (input: unknown, options: unknown) => {
            rpcCalls.push({ server, method: "status", input, options });
            return { summary: `Status for ${server} (verbose=${Boolean((input as any)?.verbose)})` };
          },
          quota: async (input: unknown, options: unknown) => {
            rpcCalls.push({ server, method: "quota", input, options });
            if (failQuota) throw new Error("quota cooldown active");
            return { text: "Quota text", entries: SAMPLE_ENTRIES };
          },
          reset: async (input: unknown, options: unknown) => {
            rpcCalls.push({ server, method: "reset", input, options });
            return { reset: true, sessionID: (input as any).sessionID };
          },
          events: {
            on: (_event: string, handler: () => void) => {
              quotaEventHandler = handler;
              return () => {
                unsubscribedCount += 1;
              };
            },
          },
        }),
      };
    }

    const sidecarClient = makeMockClient("sidecar");
    const remoteClient = makeMockClient("remote");

    let currentModel: { providerID: string; modelID: string } | undefined = {
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
    };
    let currentSession: any = {
      id: "ses_gui_1",
      key: "remote\nses_gui_1",
      directory: "D:\\remote\\repo",
      location: { directory: "D:\\remote\\wt" },
      server: { id: "remote", client: remoteClient },
    };
    const currentScreen = {
      composer: {
        model: () => currentModel,
      },
    };

    const commands: any[] = [];
    const pills: any[] = [];
    const alerts: any[] = [];
    const toasts: any[] = [];
    const memoryStores = new Map<string, any>();
    const pluginAbort = new AbortController();

    const ctx = {
      id: "opencode-agy-client",
      options: {},
      signal: pluginAbort.signal,
      client: sidecarClient,
      sessions: { current: () => currentSession, list: () => (currentSession ? [currentSession] : []) },
      screen: { current: () => (currentSession ? currentScreen : undefined) },
      servers: {
        list: () => ["sidecar", "remote"],
        get: (id: string) =>
          id === "remote"
            ? { id: "remote", client: remoteClient }
            : id === "sidecar"
              ? { id: "sidecar", client: sidecarClient }
              : undefined,
      },
      storage: {
        memory: (key: string, { initial }: { initial: any }) => {
          if (!memoryStores.has(key)) memoryStores.set(key, structuredClone(initial));
          const store = memoryStores.get(key);
          return [store, (mutate: (draft: any) => void) => mutate(store)] as const;
        },
      },
      dialogs: {
        alert: async (opts: unknown) => {
          alerts.push(opts);
        },
      },
      toast: {
        show: (opts: unknown) => {
          toasts.push(opts);
          return { dismiss: () => {} };
        },
      },
      add: (registry: any, item: any) => {
        if (registry === CommandToken) commands.push(item);
        if (registry === ComposerPillToken) pills.push(item);
        return () => {};
      },
    };

    const cleanup = pluginDef.setup(ctx);
    // setup MUST be synchronous (never return a Promise / thenable)
    expect(cleanup === undefined || typeof cleanup === "function").toBe(true);
    expect(typeof (cleanup as any)?.then).not.toBe("function");

    expect(commands.map((c) => c.title)).toEqual([
      "Antigravity: Show status",
      "Antigravity: Show verbose status",
      "Antigravity: Show quota",
      "Antigravity: Refresh ACP session",
    ]);
    expect(pills.length).toBe(1);

    // Trigger reactive createLatest + createKeyed
    await flushReactive();
    expect(rpcCalls.some((c) => c.server === "remote" && c.method === "quota")).toBe(true);
    expect(quotaEventHandler).toBeDefined();

    // ComposerPill renders quota badge for agy-client/* and hides for other providers
    const pillView = pills[0].show({ session: currentSession, screen: currentScreen });
    expect(pillView).toBeDefined();
    expect(pillView.label).toContain("AGY 85%");
    expect(pillView.rows.map((r: any) => r.label)).toEqual([
      "Show status",
      "Show verbose status",
      "Show quota",
      "Refresh ACP session",
    ]);

    currentModel = { providerID: "openai", modelID: "gpt-5" };
    expect(pills[0].show({ session: currentSession, screen: currentScreen })).toBeUndefined();
    await flushReactive();
    expect(unsubscribedCount).toBe(1);

    // Run all 4 registered commands against the routed session
    currentModel = { providerID: GUI_PROVIDER_ID, modelID: "gemini-3-pro" };
    await commands[0].run();
    await commands[1].run();
    await commands[2].run();
    await commands[3].run();

    expect(alerts[0]).toEqual({ title: "Antigravity Status", description: "Status for remote (verbose=false)" });
    expect(alerts[1]).toEqual({
      title: "Antigravity Status (Verbose)",
      description: "Status for remote (verbose=true)",
    });
    expect(alerts[2].title).toBe("Antigravity Quota");
    expect(alerts[2].description).toContain("Gemini 3 Pro");
    expect(toasts[0].title).toBe("Antigravity ACP session refreshed");
    expect(toasts[0].variant).toBe("success");

    const statusCall = rpcCalls.find((c) => c.method === "status");
    expect(statusCall?.server).toBe("remote");
    expect(statusCall?.input).toEqual({ sessionID: "ses_gui_1" });
    expect((statusCall?.options as any)?.location).toEqual({ directory: "D:\\remote\\wt" });
    expect((statusCall?.options as any)?.signal).toBe(pluginAbort.signal);

    // Refresh with no active session warns instead of calling reset
    currentSession = undefined;
    await commands[3].run();
    expect(toasts[1].description).toContain("Open a session first");
    expect(toasts[1].icon).toBe("warning");

    // Status on Home falls back to ctx.client (sidecar)
    await commands[0].run();
    expect(alerts[3]).toEqual({ title: "Antigravity Status", description: "Status for sidecar (verbose=false)" });

    // RPC error displays error toast unless ctx.signal is already aborted
    const failingClient = makeMockClient("failing", true);
    currentSession = {
      id: "ses_fail_1",
      key: "failing\nses_fail_1",
      directory: "D:\\failing\\repo",
      location: { directory: "D:\\failing\\repo" },
      server: { id: "failing", client: failingClient },
    };
    const toastCountBeforeErr = toasts.length;
    await commands[2].run();
    expect(toasts.length).toBe(toastCountBeforeErr + 1);
    expect(toasts[toastCountBeforeErr]).toEqual({
      title: "Antigravity Quota",
      description: "quota cooldown active",
      variant: "error",
    });

    // Aborted plugin signal suppresses error toasts
    pluginAbort.abort();
    await commands[2].run();
    expect(toasts.length).toBe(toastCountBeforeErr + 1);

    // Cleanup tears down any active timer/subscription cleanly
    if (typeof cleanup === "function") cleanup();

    // gui: false disables command and pill registration
    const disabledCommands: any[] = [];
    const disabledPills: any[] = [];
    pluginDef.setup({
      ...ctx,
      options: { gui: false },
      add: (registry: any, item: any) => {
        if (registry === CommandToken) disabledCommands.push(item);
        if (registry === ComposerPillToken) disabledPills.push(item);
        return () => {};
      },
    });
    expect(disabledCommands).toEqual([]);
    expect(disabledPills).toEqual([]);
  });
});
