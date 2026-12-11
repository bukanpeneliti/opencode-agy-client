import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { AgySessionBridge, type BridgeContext } from "../src/session-bridge.js";

const MAX_SLOTS = 3;

interface TurnSlotWaiter {
  readonly id: number;
  readonly ac: AbortController;
}

interface TurnSlotsApp {
  readonly bridge: AgySessionBridge;
  nextId: number;
  readonly active: Map<number, () => void>;
  readonly releasedHandles: Map<number, () => void>;
  readonly queued: TurnSlotWaiter[];
  fifoViolations: number;
  disposed: boolean;
  unexpectedRejection: string | null;
  acquiredAfterDispose: boolean;
  preAbortedAcquired: boolean;
}

interface TurnSlotsSnapshot {
  readonly activeIds: readonly number[];
  readonly releasedIds: readonly number[];
  readonly queuedIds: readonly number[];
  readonly bridgeActiveCount: number;
  readonly bridgeQueuedCount: number;
  readonly fifoViolations: number;
  readonly disposed: boolean;
  readonly unexpectedRejection: string | null;
  readonly acquiredAfterDispose: boolean;
  readonly preAbortedAcquired: boolean;
}

type Action =
  | { readonly op: "acquire" }
  | { readonly op: "acquirePreAborted" }
  | { readonly op: "release"; readonly id: number }
  | { readonly op: "abort"; readonly id: number }
  | { readonly op: "dispose" };

type Reply =
  | { readonly op: "acquire"; readonly id: number; readonly outcome: "acquired" | "queued" | "rejected"; readonly error?: string }
  | { readonly op: "acquirePreAborted"; readonly outcome: "acquired" | "rejected"; readonly error?: string }
  | { readonly op: "release"; readonly id: number; readonly mode: "active" | "double" | "noop" }
  | { readonly op: "abort"; readonly id: number }
  | { readonly op: "dispose" };

function makeBridgeContext(): BridgeContext {
  const store = new Map<string, unknown>();
  return {
    location: { directory: process.cwd() },
    storage: {
      async get(key: string): Promise<unknown> {
        return store.get(key);
      },
      async set(key: string, value: unknown): Promise<void> {
        store.set(key, value);
      },
      async remove(key: string): Promise<void> {
        store.delete(key);
      },
    },
    session: {
      async get(): Promise<unknown> {
        return undefined;
      },
    },
    permission: {
      async assert(): Promise<void> {},
    },
    provider: {
      async reload(): Promise<void> {},
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

const slotHost = host<TurnSlotsApp, Action, Reply, TurnSlotsSnapshot>({
  open() {
    const bridge = new AgySessionBridge(makeBridgeContext(), process.cwd(), {
      codeMode: { enabled: false },
      disableHandover: true,
    });
    return {
      bridge,
      nextId: 0,
      active: new Map<number, () => void>(),
      releasedHandles: new Map<number, () => void>(),
      queued: [],
      fifoViolations: 0,
      disposed: false,
      unexpectedRejection: null,
      acquiredAfterDispose: false,
      preAbortedAcquired: false,
    };
  },
  async act(app, action) {
    if (action.op === "acquire") {
      const id = ++app.nextId;
      const ac = new AbortController();
      const entry: TurnSlotWaiter = { id, ac };
      const wasDisposedBefore = app.disposed;
      let settled: "acquired" | "rejected" | undefined;
      let rejectionMessage: string | undefined;
      app.queued.push(entry);
      app.bridge.acquireTurnSlot(ac.signal).then(
        (release) => {
          const pos = app.queued.indexOf(entry);
          if (pos > 0) app.fifoViolations += 1;
          if (pos !== -1) app.queued.splice(pos, 1);
          app.active.set(id, release);
          if (wasDisposedBefore) app.acquiredAfterDispose = true;
          settled = "acquired";
        },
        (error: unknown) => {
          const pos = app.queued.indexOf(entry);
          if (pos !== -1) app.queued.splice(pos, 1);
          rejectionMessage = error instanceof Error ? error.message : String(error);
          const expectedAbort = entry.ac.signal.aborted && /aborted/i.test(rejectionMessage);
          const expectedDispose = app.disposed && /disposed/i.test(rejectionMessage);
          if (!expectedAbort && !expectedDispose) {
            app.unexpectedRejection ??= `id=${id} aborted=${entry.ac.signal.aborted} disposed=${app.disposed}: ${rejectionMessage}`;
          }
          settled = "rejected";
        },
      );
      await flushMicrotasks();
      return { op: "acquire", id, outcome: settled ?? "queued", error: rejectionMessage };
    }

    if (action.op === "acquirePreAborted") {
      const ac = new AbortController();
      ac.abort();
      try {
        const release = await app.bridge.acquireTurnSlot(ac.signal);
        app.preAbortedAcquired = true;
        release();
        return { op: "acquirePreAborted", outcome: "acquired" };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/aborted|disposed/i.test(message)) {
          app.unexpectedRejection ??= `preAborted: ${message}`;
        }
        return { op: "acquirePreAborted", outcome: "rejected", error: message };
      }
    }

    if (action.op === "release") {
      const held = app.active.get(action.id);
      if (held) {
        app.active.delete(action.id);
        app.releasedHandles.set(action.id, held);
        held();
        await flushMicrotasks();
        return { op: "release", id: action.id, mode: "active" };
      }
      const alreadyReleased = app.releasedHandles.get(action.id);
      if (alreadyReleased) {
        alreadyReleased();
        await flushMicrotasks();
        return { op: "release", id: action.id, mode: "double" };
      }
      return { op: "release", id: action.id, mode: "noop" };
    }

    if (action.op === "abort") {
      const waiter = app.queued.find((q) => q.id === action.id);
      if (waiter) waiter.ac.abort();
      await flushMicrotasks();
      return { op: "abort", id: action.id };
    }

    app.disposed = true;
    await app.bridge.disposeAll({ allowHandover: false });
    await flushMicrotasks();
    return { op: "dispose" };
  },
  observe(app): TurnSlotsSnapshot {
    const internal = app.bridge as any;
    return {
      activeIds: [...app.active.keys()],
      releasedIds: [...app.releasedHandles.keys()],
      queuedIds: app.queued.map((q) => q.id),
      bridgeActiveCount: Number(internal.activeTurnSlots ?? 0),
      bridgeQueuedCount: Array.isArray(internal.turnSlotWaiters) ? internal.turnSlotWaiters.length : -1,
      fifoViolations: app.fifoViolations,
      disposed: app.disposed,
      unexpectedRejection: app.unexpectedRejection,
      acquiredAfterDispose: app.acquiredAfterDispose,
      preAbortedAcquired: app.preAbortedAcquired,
    };
  },
  async close(app) {
    await app.bridge.disposeAll({ allowHandover: false });
  },
});

export default test<Action>({
  id: "turn-slots",
  maxSteps: 12,
  concurrency: 2,
  hosts: { slots: slotHost },
  choices(w): Choice<Action>[] {
    const snap = w.snapshots.slots;
    const options: Choice<Action>[] = [
      choice({ op: "acquire" }, 3),
      choice({ op: "acquirePreAborted" }, 1),
    ];
    const firstActive = snap.activeIds[0];
    if (firstActive !== undefined) options.push(choice({ op: "release", id: firstActive }, 2));
    const lastActive = snap.activeIds[snap.activeIds.length - 1];
    if (lastActive !== undefined && lastActive !== firstActive) {
      options.push(choice({ op: "release", id: lastActive }, 2));
    }
    const firstReleased = snap.releasedIds[0];
    if (firstReleased !== undefined) options.push(choice({ op: "release", id: firstReleased }, 1));
    const lastReleased = snap.releasedIds[snap.releasedIds.length - 1];
    if (lastReleased !== undefined && lastReleased !== firstReleased) {
      options.push(choice({ op: "release", id: lastReleased }, 1));
    }
    const firstQueued = snap.queuedIds[0];
    if (firstQueued !== undefined) options.push(choice({ op: "abort", id: firstQueued }, 2));
    const middleQueued = snap.queuedIds.length > 2 ? snap.queuedIds[1] : undefined;
    if (middleQueued !== undefined) options.push(choice({ op: "abort", id: middleQueued }, 2));
    const lastQueued = snap.queuedIds[snap.queuedIds.length - 1];
    if (lastQueued !== undefined && lastQueued !== firstQueued) {
      options.push(choice({ op: "abort", id: lastQueued }, 2));
    }
    if (!snap.disposed) options.push(choice({ op: "dispose" }, 1));
    return options;
  },
  async act(w, action) {
    w.hosts.slots.send(action);
  },
  check(w) {
    const snap = w.snapshots.slots;
    assert(
      snap.activeIds.length <= MAX_SLOTS,
      "max-concurrent-slots",
      `active slot ids ${snap.activeIds.join(",")} exceed ${MAX_SLOTS}`,
    );
    assert(
      snap.bridgeActiveCount === snap.activeIds.length,
      "active-count-matches-bridge",
      `bridge activeTurnSlots=${snap.bridgeActiveCount} != observed ${snap.activeIds.length}`,
    );
    assert(
      snap.bridgeQueuedCount === snap.queuedIds.length,
      "queued-count-matches-bridge",
      `bridge turnSlotWaiters=${snap.bridgeQueuedCount} != observed ${snap.queuedIds.length}`,
    );
    assert(
      snap.disposed || snap.queuedIds.length === 0 || snap.activeIds.length === MAX_SLOTS,
      "no-starvation",
      `queued ids ${snap.queuedIds.join(",")} with only ${snap.activeIds.length} active slots`,
    );
    expect(snap.fifoViolations, "fifo-order").toEqual(0);
    assert(
      snap.unexpectedRejection === null,
      "rejections-match-abort-or-dispose",
      `unexpected acquireTurnSlot rejection: ${snap.unexpectedRejection}`,
    );
    assert(
      !snap.acquiredAfterDispose,
      "no-acquire-after-dispose",
      "acquireTurnSlot resolved after bridge was disposed",
    );
    assert(
      !snap.preAbortedAcquired,
      "pre-aborted-signal-rejects",
      "acquireTurnSlot resolved for an already-aborted AbortSignal",
    );
    assert(
      !snap.disposed || snap.queuedIds.length === 0,
      "disposed-drains-queue",
      `queued ids ${snap.queuedIds.join(",")} after dispose`,
    );
  },
});
