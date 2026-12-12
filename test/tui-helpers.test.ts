import { describe, expect, test } from "bun:test";
import {
  createQuotaSequenceGuard,
  subscribeServerReconnect,
  type QuotaEntryLike,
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
