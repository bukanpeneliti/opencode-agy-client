import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Host } from "@opencode/plugin/host";
import { Rpc } from "@opencode/plugin/rpc";
import { AGY_RPC_EVENT_TYPES } from "../src/rpc.js";
import {
  GUI_PROVIDER_ID,
  buildComposerPillView,
  buildQuotaRequestKey,
  combineAbortSignals,
  formatGuiPillLabel,
  formatGuiQuotaRowDetail,
  isSameGuiServerConnection,
  parseQuotaRequestKey,
  parseQuotaResponse,
  parseStatusResponse,
  quotaLevelToPillTone,
  resolveGuiOptions,
  resolveGuiRpcTarget,
  resolveGuiServerConnection,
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

  test("resolveGuiServerConnection gates on server.connected === true and tracks client/data identity", () => {
    const fallbackClient = { tag: "fallback" } as any;
    const clientA = { tag: "clientA" } as any;
    const clientB = { tag: "clientB" } as any;
    const dataA = { on: () => () => {} };
    const dataB = { on: () => () => {} };

    const disconnectedServers = {
      get: (id: string) => (id === "sidecar" ? { id: "sidecar", connected: false, client: clientA, data: dataA } : undefined),
    };
    const session = {
      id: "ses_1",
      server: { id: "sidecar", connected: true, client: clientA, data: dataA },
    };

    // Live registry disconnected overrides stale session.server
    expect(resolveGuiServerConnection(session, disconnectedServers, fallbackClient)).toBeUndefined();

    const connectedServersA = {
      get: (id: string) => (id === "sidecar" ? { id: "sidecar", connected: true, client: clientA, data: dataA } : undefined),
    };
    const connectedServersB = {
      get: (id: string) => (id === "sidecar" ? { id: "sidecar", connected: true, client: clientB, data: dataB } : undefined),
    };

    const connA1 = resolveGuiServerConnection(session, connectedServersA, fallbackClient)!;
    const connA2 = resolveGuiServerConnection(session, connectedServersA, fallbackClient)!;
    const connB = resolveGuiServerConnection(session, connectedServersB, fallbackClient)!;

    expect(connA1.connected).toBe(true);
    expect(connA1.client).toBe(clientA);
    expect(isSameGuiServerConnection(connA1, connA2)).toBe(true);
    expect(isSameGuiServerConnection(connA1, connB)).toBe(false);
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

  test("selectServerQuotaEntries isolates servers and prefers newer timestamps across fetched, manual, and pushed", () => {
    const fetched = { serverId: "sidecar", entries: [SAMPLE_ENTRIES[0]], updatedAt: 100 };
    const manual = { serverId: "sidecar", entries: [SAMPLE_ENTRIES[1]], updatedAt: 200 };
    const pushed = { serverId: "sidecar", entries: SAMPLE_ENTRIES, updatedAt: 300 };
    const other = { serverId: "remote", entries: [SAMPLE_ENTRIES[1]], updatedAt: 999 };

    expect(selectServerQuotaEntries("sidecar", fetched, manual)).toEqual([SAMPLE_ENTRIES[1]]);
    expect(selectServerQuotaEntries("sidecar", fetched, manual, pushed)).toEqual(SAMPLE_ENTRIES);
    expect(selectServerQuotaEntries("sidecar", fetched, other)).toEqual([SAMPLE_ENTRIES[0]]);
    expect(selectServerQuotaEntries("unknown", fetched, manual, pushed)).toEqual([]);
  });

  test("parseStatusResponse and parseQuotaResponse handle summary, markdown, block, and malformed payloads", () => {
    expect(
      parseStatusResponse({
        summary: "Bridge ready",
        markdown: "## Status\n- Ready",
        block: { kind: "cooldown", untilMs: NOW_MS + 60_000, message: "Cooldown active" },
      }),
    ).toEqual({
      summary: "Bridge ready",
      markdown: "## Status\n- Ready",
      block: { kind: "cooldown", untilMs: NOW_MS + 60_000, message: "Cooldown active" },
    });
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

  test("buildComposerPillView formats per-bucket rows, actions, and escalates cooldown/ToS alerts over stale quota", () => {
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
    expect(geminiView!.rows?.map((r) => r.id)).toEqual([
      "bucket-0",
      "bucket-1",
      "status",
      "status-verbose",
      "quota",
      "refresh",
    ]);
    // Per-bucket rows are read-only (no run handler) with per-bucket tone and detail
    expect(geminiView!.rows?.[0]).toEqual({
      id: "bucket-0",
      label: "Gemini 3 Pro",
      icon: "status",
      tone: "success",
      detail: "85% · 2h15m",
    });
    expect(geminiView!.rows?.[1]).toEqual({
      id: "bucket-1",
      label: "Claude / GPT",
      icon: "warning",
      tone: "warning",
      detail: "28% · 30m",
    });
    expect(geminiView!.rows?.[4]?.detail).toBe("85% · 2h15m");
    for (const row of geminiView!.rows ?? []) {
      row.run?.();
    }
    expect(calls).toEqual(["status", "verbose", "quota", "refresh"]);

    // Cooldown alert overrides stale 85% green quota on capsule and prepends read-only alert row
    const cooldownView = buildComposerPillView({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: true,
      block: {
        kind: "cooldown",
        untilMs: NOW_MS + 5 * 60_000,
        message: "Antigravity global cooldown active (5m remaining).",
      },
      alert: "Antigravity global cooldown active (5m remaining).",
      nowMs: NOW_MS,
      actions,
    });
    expect(cooldownView!.label).toBe("AGY paused · 5m");
    expect(cooldownView!.tone).toBe("warning");
    expect(cooldownView!.icon).toBe("warning");
    expect(cooldownView!.rows?.[0]).toEqual({
      id: "alert",
      label: "Antigravity global cooldown active (5m remaining).",
      icon: "warning",
      tone: "warning",
      detail: "paused · 5m",
    });
    expect(cooldownView!.rows?.[0]?.run).toBeUndefined();
    expect(cooldownView!.rows?.find((r) => r.id === "quota")?.detail).toBe("paused · 5m");

    // ToS disable alert overrides stale 85% green quota with danger tone and ToS alert row
    const tosView = buildComposerPillView({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: true,
      block: {
        kind: "tos_disabled",
        message: "Antigravity access is disabled on this account for a Terms of Service violation.",
      },
      nowMs: NOW_MS,
      actions,
    });
    expect(tosView!.label).toBe("AGY disabled");
    expect(tosView!.tone).toBe("danger");
    expect(tosView!.icon).toBe("circle-exclamation");
    expect(tosView!.rows?.[0]).toEqual({
      id: "alert",
      label: "Antigravity access is disabled on this account for a Terms of Service violation.",
      icon: "circle-exclamation",
      tone: "danger",
      detail: "ToS",
    });
    expect(tosView!.rows?.find((r) => r.id === "quota")?.detail).toBe("disabled");

    // Expired cooldown does NOT mask quota
    const expiredCooldownView = buildComposerPillView({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: false,
      block: {
        kind: "cooldown",
        untilMs: NOW_MS - 1_000,
        message: "Old cooldown",
      },
      nowMs: NOW_MS,
      actions,
    });
    expect(expiredCooldownView!.label).toBe("AGY 85% · 2h15m");
    expect(expiredCooldownView!.tone).toBe("success");
    expect(expiredCooldownView!.rows?.some((r) => r.id === "alert")).toBe(false);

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
    expect(loadingView!.rows?.find((r) => r.id === "quota")?.detail).toBe("loading…");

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
    expect(errorView!.rows?.find((r) => r.id === "quota")?.detail).toBe("unavailable");
  });
});

describe("GUI entrypoint bundle and runtime contract", () => {
  test("Host.resolve discovers ./gui-experimental as a CommonJS bundle with only allowed externals including solid-js", async () => {
    const resolved = Host.resolve({ directory: repoRoot });
    expect(resolved.gui).toBeDefined();
    const resolvedPath = resolved.gui!.startsWith("file:") ? fileURLToPath(resolved.gui!) : path.resolve(resolved.gui!);
    expect(path.resolve(resolvedPath)).toBe(path.resolve(bundlePath));

    const { pluginSharedModules, pluginWindowModules } = await import(pathToFileURL(modulesPath).href);
    const allowed = new Set([...pluginSharedModules, ...pluginWindowModules]);
    const code = readFileSync(bundlePath, "utf8");
    const required = [...new Set([...code.matchAll(/\brequire\((["'])([^"']+)\1\)/g)].map((m) => m[2]))].sort();
    expect(required).toEqual(["@opencode/plugin/gui", "@opencode/plugin/rpc", "solid-js"]);
    for (const spec of required) {
      expect(allowed.has(spec)).toBe(true);
    }
  });

  test("evaluated CJS bundle uses data stream, reconnect-aware createKeyed, in-memory quota push, block pausing, and scrollable modals with Copy", async () => {
    const code = readFileSync(bundlePath, "utf8");

    const CommandToken = { kind: "registry", id: "command" };
    const ComposerPillToken = { kind: "registry", id: "composer-pill" };

    type KeyedHook = {
      source: () => unknown;
      fn: (value: unknown) => void;
      otherwise?: () => void;
      equals?: (prev: unknown, next: unknown) => boolean;
      lastKey: unknown;
      hasKey: boolean;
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
      createKeyed(
        source: () => unknown,
        fn: (value: unknown) => void,
        options?: { otherwise?: () => void; equals?: (prev: unknown, next: unknown) => boolean },
      ) {
        const hook: KeyedHook = {
          source,
          fn,
          otherwise: options?.otherwise,
          equals: options?.equals,
          lastKey: undefined,
          hasKey: false,
        };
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
        const isActive = next !== undefined && next !== null && next !== false;
        if (!isActive) {
          if (hook.hasKey) {
            hook.hasKey = false;
            hook.lastKey = undefined;
            hook.otherwise?.();
          }
          continue;
        }
        if (hook.hasKey && (hook.lastKey === next || hook.equals?.(hook.lastKey, next))) {
          continue;
        }
        hook.hasKey = true;
        hook.lastKey = next;
        hook.fn(next);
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
      if (id === "solid-js") {
        return {
          createComponent: (Comp: (props: any) => any, props: any) => Comp(props),
        };
      }
      throw new Error(`Unexpected require in GUI bundle: ${id}`);
    };
    new Function("require", "exports", "module", code)(fakeRequire, fakeModule.exports, fakeModule);

    const pluginDef = fakeModule.exports.default;
    expect(typeof pluginDef?.setup).toBe("function");

    const rpcCalls: Array<{ server: string; method: string; input: unknown; options: unknown }> = [];
    let legacyEventsOnCalls = 0;

    function makeMockData() {
      const listeners = new Map<string, Set<(event: any) => void>>();
      let unsubCount = 0;
      return {
        listeners,
        get unsubCount() {
          return unsubCount;
        },
        emit(type: string, event: any) {
          for (const handler of listeners.get(type) ?? []) {
            handler(event);
          }
        },
        on(type: string, handler: (event: any) => void) {
          let set = listeners.get(type);
          if (!set) {
            set = new Set();
            listeners.set(type, set);
          }
          set.add(handler);
          return () => {
            unsubCount += 1;
            set?.delete(handler);
          };
        },
      };
    }

    function makeMockClient(server: string, options?: { failQuota?: unknown; statusBlock?: unknown }) {
      return {
        rpc: () => ({
          status: async (input: unknown, callOptions: unknown) => {
            rpcCalls.push({ server, method: "status", input, options: callOptions });
            const verbose = Boolean((input as any)?.verbose);
            return {
              summary: `Status for ${server} (verbose=${verbose})`,
              markdown: `## Status for ${server}\n- verbose: \`${verbose}\``,
              ...(options?.statusBlock ? { block: options.statusBlock } : { block: { kind: "none" } }),
            };
          },
          quota: async (input: unknown, callOptions: unknown) => {
            rpcCalls.push({ server, method: "quota", input, options: callOptions });
            if (options?.failQuota) throw options.failQuota;
            return { text: "Quota text", entries: SAMPLE_ENTRIES };
          },
          reset: async (input: unknown, callOptions: unknown) => {
            rpcCalls.push({ server, method: "reset", input, options: callOptions });
            return { reset: true, sessionID: (input as any).sessionID };
          },
          events: {
            on: () => {
              legacyEventsOnCalls += 1;
              return () => {};
            },
          },
        }),
      };
    }

    const sidecarData = makeMockData();
    const remoteData = makeMockData();
    const sidecarClient = makeMockClient("sidecar");
    const remoteClient = makeMockClient("remote");

    let remoteConnected = true;
    let liveRemoteClient = remoteClient;
    let liveRemoteData = remoteData;

    let currentModel: { providerID: string; modelID: string } | undefined = {
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
    };
    let currentSession: any = {
      id: "ses_gui_1",
      key: "remote\nses_gui_1",
      directory: "D:\\remote\\repo",
      location: { directory: "D:\\remote\\wt" },
      server: { id: "remote", connected: true, client: remoteClient, data: remoteData },
    };
    const currentScreen = {
      composer: {
        model: () => currentModel,
      },
    };

    const commands: any[] = [];
    const pills: any[] = [];
    const alerts: any[] = [];
    const openedDialogs: Array<{ tree: any; closed: boolean }> = [];
    const copiedTexts: string[] = [];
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
            ? { id: "remote", connected: remoteConnected, client: liveRemoteClient, data: liveRemoteData }
            : id === "sidecar"
              ? { id: "sidecar", connected: true, client: sidecarClient, data: sidecarData }
              : undefined,
      },
      storage: {
        memory: (key: string, { initial }: { initial: any }) => {
          if (!memoryStores.has(key)) memoryStores.set(key, structuredClone(initial));
          const store = memoryStores.get(key);
          return [store, (mutate: (draft: any) => void) => mutate(store)] as const;
        },
      },
      system: {
        copy: async (text: string) => {
          copiedTexts.push(text);
        },
      },
      ui: {
        Dialog: (props: any) => ({
          kind: "Dialog",
          title: props.title,
          size: props.size,
          children: props.children,
          footer: props.footer,
        }),
        Markdown: (props: any) => ({ kind: "Markdown", text: props.text }),
        Code: (props: any) => ({ kind: "Code", content: props.content, language: props.language }),
        Button: (props: any) => ({
          kind: "Button",
          variant: props.variant,
          icon: props.icon,
          autofocus: props.autofocus,
          children: props.children,
          onClick: props.onClick,
        }),
      },
      dialogs: {
        open: (render: (handle: { close: () => void }) => any) => {
          const entry = { tree: undefined as any, closed: false };
          const handle = {
            close: () => {
              entry.closed = true;
            },
          };
          entry.tree = render(handle);
          openedDialogs.push(entry);
          return handle;
        },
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
    expect(rpcCalls.filter((c) => c.server === "remote" && c.method === "quota")).toHaveLength(1);
    // Must NEVER open raw rpc.events.on; must use shared server.data stream
    expect(legacyEventsOnCalls).toBe(0);
    expect(remoteData.listeners.has(AGY_RPC_EVENT_TYPES.quotaUpdated)).toBe(true);
    expect(remoteData.listeners.has(AGY_RPC_EVENT_TYPES.stateChanged)).toBe(true);

    // Server-pushed quota_updated updates pill in-memory with ZERO echo rpc.quota() calls
    const quotaCallsBeforePush = rpcCalls.filter((c) => c.method === "quota").length;
    remoteData.emit(AGY_RPC_EVENT_TYPES.quotaUpdated, {
      type: AGY_RPC_EVENT_TYPES.quotaUpdated,
      data: {
        count: 1,
        text: "Gemini 3 Pro: 62%",
        entries: [{ name: "gemini-3-pro", label: "Gemini 3 Pro", percentRemaining: 62 }],
        updatedAt: Date.now() + 10_000,
      },
    });
    await flushReactive();
    expect(rpcCalls.filter((c) => c.method === "quota").length).toBe(quotaCallsBeforePush);

    const pillAfterPush = pills[0].show({ session: currentSession, screen: currentScreen });
    expect(pillAfterPush.label).toBe("AGY 62%");
    expect(pillAfterPush.rows.some((r: any) => r.id === "bucket-0" && r.label === "Gemini 3 Pro" && r.detail === "62%")).toBe(true);

    // state_changed ToS block immediately overrides cached 62% pill and pauses quota polling
    remoteData.emit(AGY_RPC_EVENT_TYPES.stateChanged, {
      type: AGY_RPC_EVENT_TYPES.stateChanged,
      data: { kind: "tos_disabled", message: "Antigravity disabled for ToS violation." },
    });
    await flushReactive();
    const pillWhileTos = pills[0].show({ session: currentSession, screen: currentScreen });
    expect(pillWhileTos.label).toBe("AGY disabled");
    expect(pillWhileTos.tone).toBe("danger");
    expect(pillWhileTos.rows[0].id).toBe("alert");
    expect(pillWhileTos.rows[0].detail).toBe("ToS");

    // Clearing state_changed resumes and triggers one fresh quota fetch
    const quotaCallsBeforeClear = rpcCalls.filter((c) => c.method === "quota").length;
    remoteData.emit(AGY_RPC_EVENT_TYPES.stateChanged, {
      type: AGY_RPC_EVENT_TYPES.stateChanged,
      data: { kind: "none" },
    });
    await flushReactive();
    expect(rpcCalls.filter((c) => c.method === "quota").length).toBe(quotaCallsBeforeClear + 1);

    // Disconnecting server tears down subscriptions; reconnecting with a new client re-subscribes & refetches
    const unsubBeforeDisconnect = remoteData.unsubCount;
    remoteConnected = false;
    await flushReactive();
    expect(remoteData.unsubCount).toBeGreaterThan(unsubBeforeDisconnect);

    const quotaCallsWhileDisconnected = rpcCalls.filter((c) => c.method === "quota").length;
    const remoteClient2 = makeMockClient("remote-v2");
    const remoteData2 = makeMockData();
    liveRemoteClient = remoteClient2;
    liveRemoteData = remoteData2;
    remoteConnected = true;
    await flushReactive();
    // Flush once more after syncServerAfterReconnect resolves status()
    await Promise.resolve();
    await flushReactive();
    expect(remoteData2.listeners.has(AGY_RPC_EVENT_TYPES.quotaUpdated)).toBe(true);
    expect(rpcCalls.filter((c) => c.server === "remote-v2" && c.method === "quota").length).toBeGreaterThanOrEqual(1);
    expect(rpcCalls.filter((c) => c.method === "quota").length).toBeGreaterThan(quotaCallsWhileDisconnected);

    // Restore remoteClient for command assertions
    liveRemoteClient = remoteClient;
    liveRemoteData = remoteData;

    // Switching to non-agy model hides pill and tears down subscription
    currentModel = { providerID: "openai", modelID: "gpt-5" };
    expect(pills[0].show({ session: currentSession, screen: currentScreen })).toBeUndefined();
    await flushReactive();

    // Run all 4 registered commands and verify scrollable Dialog + Markdown / Code + Copy + Close
    currentModel = { providerID: GUI_PROVIDER_ID, modelID: "gemini-3-pro" };
    await commands[0].run();
    await commands[1].run();
    await commands[2].run();
    await commands[3].run();

    expect(alerts).toEqual([]);
    expect(openedDialogs).toHaveLength(3);

    // Normal status modal: large + Markdown + Copy + Close
    const statusModal = openedDialogs[0]!;
    expect(statusModal.tree.kind).toBe("Dialog");
    expect(statusModal.tree.title).toBe("Antigravity Status");
    expect(statusModal.tree.size).toBe("large");
    expect(statusModal.tree.children).toEqual({
      kind: "Markdown",
      text: "## Status for remote\n- verbose: `false`",
    });
    expect(statusModal.tree.footer.map((b: any) => b.children)).toEqual(["Copy", "Close"]);
    statusModal.tree.footer[0].onClick();
    await Promise.resolve();
    expect(copiedTexts[0]).toBe("## Status for remote\n- verbose: `false`");
    statusModal.tree.footer[1].onClick();
    expect(statusModal.closed).toBe(true);

    // Verbose status modal: x-large + Markdown
    expect(openedDialogs[1]!.tree.title).toBe("Antigravity Status (Verbose)");
    expect(openedDialogs[1]!.tree.size).toBe("x-large");
    expect(openedDialogs[1]!.tree.children.kind).toBe("Markdown");

    // Quota modal: large + Code (aligned monospace bars) + Copy + Close
    const quotaModal = openedDialogs[2]!;
    expect(quotaModal.tree.title).toBe("Antigravity Quota");
    expect(quotaModal.tree.size).toBe("large");
    expect(quotaModal.tree.children.kind).toBe("Code");
    expect(quotaModal.tree.children.language).toBe("text");
    expect(quotaModal.tree.children.content).toContain("Gemini 3 Pro");
    quotaModal.tree.footer[0].onClick();
    await Promise.resolve();
    expect(copiedTexts[1]).toContain("Gemini 3 Pro");

    expect(toasts.some((t) => t.title === "Antigravity ACP session refreshed" && t.variant === "success")).toBe(true);

    const statusCall = rpcCalls.find((c) => c.server === "remote" && c.method === "status" && (c.input as any)?.sessionID);
    expect(statusCall?.input).toEqual({ sessionID: "ses_gui_1" });
    expect((statusCall?.options as any)?.location).toEqual({ directory: "D:\\remote\\wt" });
    expect((statusCall?.options as any)?.signal).toBe(pluginAbort.signal);

    // Refresh with no active session warns instead of calling reset
    currentSession = undefined;
    await commands[3].run();
    expect(toasts.some((t) => t.description?.includes("Open a session first") && t.icon === "warning")).toBe(true);

    // Status on Home falls back to ctx.client (sidecar)
    await commands[0].run();
    expect(openedDialogs[3]!.tree.children.text).toBe("## Status for sidecar\n- verbose: `false`");

    // Structured quota_failed error records cooldown block and displays error toast
    const failingClient = makeMockClient("failing", {
      failQuota: {
        type: "quota_failed",
        message: "quota cooldown active",
        data: { kind: "cooldown", untilMs: Date.now() + 120_000, message: "quota cooldown active" },
      },
    });
    currentSession = {
      id: "ses_fail_1",
      key: "failing\nses_fail_1",
      directory: "D:\\failing\\repo",
      location: { directory: "D:\\failing\\repo" },
      server: { id: "failing", connected: true, client: failingClient },
    };
    const toastCountBeforeErr = toasts.length;
    await commands[2].run();
    expect(toasts.length).toBe(toastCountBeforeErr + 1);
    expect(toasts[toastCountBeforeErr]).toEqual({
      title: "Antigravity Quota",
      description: "quota cooldown active",
      variant: "error",
    });
    const failingPill = pills[0].show({ session: currentSession, screen: currentScreen });
    expect(failingPill.label).toContain("AGY paused");
    expect(failingPill.tone).toBe("warning");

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
