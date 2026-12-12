import { describe, expect, test } from "bun:test";
import { AGY_RPC_EVENT_TYPES } from "../src/rpc.js";
import {
  createQuotaSequenceGuard,
  extractBlockStateFromRpcError,
  formatCompactCooldown,
  formatQuotaBadge,
  formatQuotaSidebar,
  isBlockActive,
  parseBlockState,
  parseQuotaUpdatedEventData,
  subscribeAgyRpcEvents,
  subscribeServerReconnect,
  type AgyBlockState,
  type QuotaEntryLike,
  type QuotaUpdatedEventPayload,
} from "../src/tui-helpers.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("createQuotaSequenceGuard", () => {
  test("issues strictly monotonic tokens and only accepts the latest claim", () => {
    const guard = createQuotaSequenceGuard();
    expect(guard.current()).toBe(0);
    expect(guard.isLatest(0)).toBe(false);
    expect(guard.isLatest(-1)).toBe(false);

    const first = guard.next();
    expect(first).toBe(1);
    expect(guard.current()).toBe(1);
    expect(guard.isLatest(first)).toBe(true);

    const second = guard.next();
    expect(second).toBe(2);
    expect(guard.isLatest(first)).toBe(false);
    expect(guard.isLatest(second)).toBe(true);

    guard.invalidate();
    expect(guard.current()).toBe(3);
    expect(guard.isLatest(second)).toBe(false);
    expect(guard.isLatest(first)).toBe(false);

    const third = guard.next();
    expect(third).toBe(4);
    expect(guard.isLatest(third)).toBe(true);
  });

  test("discards older slow quota reply when a newer refresh or command resolves first", async () => {
    const guard = createQuotaSequenceGuard();
    const applied: QuotaEntryLike[][] = [];
    const slowRefresh = deferred<QuotaEntryLike[]>();
    const fastRunQuota = deferred<QuotaEntryLike[]>();

    const startFetch = (pending: Promise<QuotaEntryLike[]>) => {
      const seq = guard.next();
      return pending.then((entries) => {
        if (guard.isLatest(seq)) {
          applied.push(entries);
        }
      });
    };

    const p1 = startFetch(slowRefresh.promise);
    const p2 = startFetch(fastRunQuota.promise);

    const newerEntries: QuotaEntryLike[] = [{ name: "gemini", label: "Gemini", percentRemaining: 80 }];
    const staleEntries: QuotaEntryLike[] = [{ name: "gemini", label: "Gemini", percentRemaining: 20 }];

    fastRunQuota.resolve(newerEntries);
    await p2;
    expect(applied).toEqual([newerEntries]);

    slowRefresh.resolve(staleEntries);
    await p1;
    expect(applied).toEqual([newerEntries]);
  });

  test("discards in-flight replies after teardown invalidation", async () => {
    const guard = createQuotaSequenceGuard();
    const applied: QuotaEntryLike[][] = [];
    const inFlight = deferred<QuotaEntryLike[]>();

    const seq = guard.next();
    const done = inFlight.promise.then((entries) => {
      if (guard.isLatest(seq)) {
        applied.push(entries);
      }
    });

    guard.invalidate();
    inFlight.resolve([{ name: "claude", label: "Claude", percentRemaining: 50 }]);
    await done;

    expect(applied).toEqual([]);
  });
});

describe("subscribeServerReconnect", () => {
  test("subscribes to server.connected, triggers callback on reconnect, and cleans up idempotently", () => {
    const handlers = new Map<string, Set<() => void>>();
    let unsubCalls = 0;

    const data = {
      on(type: "server.connected", handler: () => void) {
        let set = handlers.get(type);
        if (!set) {
          set = new Set();
          handlers.set(type, set);
        }
        set.add(handler);
        return () => {
          unsubCalls += 1;
          set?.delete(handler);
        };
      },
    };

    let reconnects = 0;
    const cleanup = subscribeServerReconnect(data, () => {
      reconnects += 1;
    });

    const registered = [...(handlers.get("server.connected") ?? [])];
    expect(registered).toHaveLength(1);

    registered[0]!();
    registered[0]!();
    expect(reconnects).toBe(2);

    cleanup();
    cleanup();
    expect(unsubCalls).toBe(1);
    expect(handlers.get("server.connected")?.size ?? 0).toBe(0);

    // Even if a misbehaving host invokes a cached reference after unsubscribe, it must not fire.
    registered[0]!();
    expect(reconnects).toBe(2);
  });

  test("returns a safe no-op cleanup when context.data or context.data.on is unavailable", () => {
    let calls = 0;
    const cleanupUndefined = subscribeServerReconnect(undefined, () => {
      calls += 1;
    });
    const cleanupMissingOn = subscribeServerReconnect({}, () => {
      calls += 1;
    });
    const cleanupVoidUnsub = subscribeServerReconnect(
      {
        on(_type, handler) {
          handler();
        },
      },
      () => {
        calls += 1;
      },
    );

    expect(calls).toBe(1);
    expect(() => cleanupUndefined()).not.toThrow();
    expect(() => cleanupMissingOn()).not.toThrow();
    expect(() => cleanupVoidUnsub()).not.toThrow();
  });
});

describe("structured RPC events and block state helpers", () => {
  test("parseQuotaUpdatedEventData extracts snapshots and ignores count-only legacy payloads", () => {
    expect(parseQuotaUpdatedEventData({ data: { count: 2 } })).toBeUndefined();

    const parsed = parseQuotaUpdatedEventData({
      type: AGY_RPC_EVENT_TYPES.quotaUpdated,
      data: {
        count: 1,
        text: "Gemini 5h: 80%",
        entries: [
          { name: "Gemini 5h", label: "Gemini 5h", percentRemaining: 80 },
          { name: "Bad", label: "Bad", percentRemaining: Number.NaN },
        ],
        updatedAt: 1_700_000_000_000,
      },
    });
    expect(parsed).toEqual({
      entries: [{ name: "Gemini 5h", label: "Gemini 5h", percentRemaining: 80 }],
      text: "Gemini 5h: 80%",
      updatedAt: 1_700_000_000_000,
    });
  });

  test("parseBlockState, isBlockActive, extractBlockStateFromRpcError, and formatCompactCooldown", () => {
    const now = 1_000_000;
    expect(parseBlockState({ kind: "none" })).toEqual({ kind: "none" });
    expect(parseBlockState({ data: { kind: "cooldown", untilMs: now + 90_000, message: "line1\nline2" } })).toEqual({
      kind: "cooldown",
      untilMs: now + 90_000,
      message: "line1 line2",
    });
    expect(parseBlockState({ kind: "unknown" })).toBeUndefined();

    expect(isBlockActive({ kind: "none" }, now)).toBe(false);
    expect(isBlockActive({ kind: "tos_disabled", message: "disabled" }, now)).toBe(true);
    expect(isBlockActive({ kind: "cooldown", untilMs: now + 5_000 }, now)).toBe(true);
    expect(isBlockActive({ kind: "cooldown", untilMs: now }, now)).toBe(false);
    expect(isBlockActive({ kind: "cooldown", untilMs: now - 1 }, now)).toBe(false);

    expect(formatCompactCooldown(now + 45_000, now)).toBe(" · 45s");
    expect(formatCompactCooldown(now + 120_000, now)).toBe(" · 2m");
    expect(formatCompactCooldown(now + 3_900_000, now)).toBe(" · 1h5m");
    expect(formatCompactCooldown(now - 10, now)).toBe("");

    expect(
      extractBlockStateFromRpcError({
        type: "quota_failed",
        message: "Antigravity global cooldown active",
        data: { kind: "cooldown", untilMs: now + 60_000, message: "Antigravity global cooldown active" },
      }),
    ).toEqual({
      kind: "cooldown",
      untilMs: now + 60_000,
      message: "Antigravity global cooldown active",
    });

    expect(
      extractBlockStateFromRpcError({
        type: "quota_failed",
        message: "ToS disabled",
        data: { kind: "tos_disabled", message: "ToS disabled" },
      }),
    ).toEqual({
      kind: "tos_disabled",
      message: "ToS disabled",
    });

    // Legacy server fallback without structured data.kind
    expect(extractBlockStateFromRpcError(new Error("Account disabled for violation of Terms of Service"))).toEqual({
      kind: "tos_disabled",
      message: "Account disabled for violation of Terms of Service",
    });
    expect(extractBlockStateFromRpcError(new Error("429 cooldown active"))).toEqual({
      kind: "cooldown",
      message: "429 cooldown active",
    });
    expect(extractBlockStateFromRpcError(new Error("agy binary not found"))).toEqual({
      kind: "none",
      message: "agy binary not found",
    });
  });

  test("formatQuotaBadge gives cooldown/ToS alerts priority over stale cached quota and hides expired cooldowns", () => {
    const now = 1_000_000;
    const cached: readonly QuotaEntryLike[] = [{ name: "gemini", label: "Gemini 5h", percentRemaining: 80 }];

    const normal = formatQuotaBadge(cached, "gemini-3-pro", now);
    expect(normal?.level).toBe("ok");
    expect(normal?.pctText).toBe(" 80%");

    const cooldown = formatQuotaBadge(cached, "gemini-3-pro", now, {
      block: { kind: "cooldown", untilMs: now + 120_000, message: "Antigravity global cooldown active" },
      alert: "Antigravity global cooldown active",
    });
    expect(cooldown).toEqual({
      prefix: "AGY",
      filled: "",
      empty: "",
      pctText: " paused",
      resetText: " · 2m",
      level: "warn",
    });

    const tos = formatQuotaBadge(cached, "gemini-3-pro", now, {
      block: { kind: "tos_disabled", message: "Account disabled" },
      alert: "Account disabled",
    });
    expect(tos).toEqual({
      prefix: "AGY",
      filled: "",
      empty: "",
      pctText: " disabled",
      resetText: "",
      level: "low",
    });

    // Works even when no cached entries exist yet
    const tosEmpty = formatQuotaBadge([], "gemini-3-pro", now, {
      block: { kind: "tos_disabled", message: "Account disabled" },
    });
    expect(tosEmpty?.pctText).toBe(" disabled");
    expect(tosEmpty?.level).toBe("low");

    // Once cooldown untilMs has elapsed, falls back to cached quota (never stays stuck on paused)
    const expired = formatQuotaBadge(cached, "gemini-3-pro", now + 125_000, {
      block: { kind: "cooldown", untilMs: now + 120_000, message: "Antigravity global cooldown active" },
      alert: "Antigravity global cooldown active",
    });
    expect(expired?.level).toBe("ok");
    expect(expired?.pctText).toBe(" 80%");

    // Sidebar also hides expired structured cooldown alert
    const sidebarExpired = formatQuotaSidebar(cached, {
      block: { kind: "cooldown", untilMs: now + 120_000, message: "Antigravity global cooldown active" },
      alert: "Antigravity global cooldown active",
      nowMs: now + 125_000,
    });
    expect(sidebarExpired?.alert).toBeUndefined();
    expect(sidebarExpired?.rows).toHaveLength(1);
  });

  test("subscribeAgyRpcEvents routes quota_updated and state_changed over shared data.on and data.listen", () => {
    const handlersByType = new Map<string, Set<(event: any) => void>>();
    let unsubCount = 0;

    const dataOn = {
      on(type: string, handler: (event: any) => void) {
        let set = handlersByType.get(type);
        if (!set) {
          set = new Set();
          handlersByType.set(type, set);
        }
        set.add(handler);
        return () => {
          unsubCount += 1;
          set?.delete(handler);
        };
      },
    };

    const quotaUpdates: QuotaUpdatedEventPayload[] = [];
    const stateUpdates: AgyBlockState[] = [];
    const disposeOn = subscribeAgyRpcEvents(dataOn, {
      onQuotaUpdated: (p) => quotaUpdates.push(p),
      onStateChanged: (s) => stateUpdates.push(s),
    });

    expect(handlersByType.has(AGY_RPC_EVENT_TYPES.quotaUpdated)).toBe(true);
    expect(handlersByType.has(AGY_RPC_EVENT_TYPES.stateChanged)).toBe(true);

    for (const h of handlersByType.get(AGY_RPC_EVENT_TYPES.quotaUpdated) ?? []) {
      h({
        type: AGY_RPC_EVENT_TYPES.quotaUpdated,
        data: {
          count: 1,
          text: "Gemini 5h: 75%",
          entries: [{ name: "Gemini 5h", label: "Gemini 5h", percentRemaining: 75 }],
          updatedAt: 42,
        },
      });
    }
    for (const h of handlersByType.get(AGY_RPC_EVENT_TYPES.stateChanged) ?? []) {
      h({
        type: AGY_RPC_EVENT_TYPES.stateChanged,
        data: { kind: "cooldown", untilMs: 99_000, message: "cooldown" },
      });
    }

    expect(quotaUpdates).toHaveLength(1);
    expect(quotaUpdates[0]!.entries[0]!.percentRemaining).toBe(75);
    expect(stateUpdates).toEqual([{ kind: "cooldown", untilMs: 99_000, message: "cooldown" }]);

    disposeOn();
    disposeOn();
    expect(unsubCount).toBe(2);

    // Fallback to data.listen when data.on is absent
    let listenHandler: ((event: { name?: string; details?: any }) => void) | undefined;
    const listenStates: AgyBlockState[] = [];
    const disposeListen = subscribeAgyRpcEvents(
      {
        listen(handler) {
          listenHandler = handler;
          return () => {
            listenHandler = undefined;
          };
        },
      },
      { onStateChanged: (s) => listenStates.push(s) },
    );

    listenHandler?.({
      name: AGY_RPC_EVENT_TYPES.stateChanged,
      details: { type: AGY_RPC_EVENT_TYPES.stateChanged, data: { kind: "none" } },
    });
    expect(listenStates).toEqual([{ kind: "none" }]);

    disposeListen();
    expect(listenHandler).toBeUndefined();
  });
});
