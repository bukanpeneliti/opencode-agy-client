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
  lastRejection?: string;
}

interface TurnSlotsSnapshot {
  readonly activeIds: readonly number[];
  readonly releasedIds: readonly number[];
  readonly queuedIds: readonly number[];
  readonly fifoViolations: number;
  readonly disposed: boolean;
}

type Action =
  | { readonly op: "acquire" }
  | { readonly op: "release"; readonly id: number }
  | { readonly op: "abort"; readonly id: number }
  | { readonly op: "dispose" };

type Reply =
  | { readonly op: "acquire"; readonly id: number; readonly outcome: "acquired" | "queued" | "rejected" }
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
    };
  },
  async act(app, action) {
    if (action.op === "acquire") {
      const id = ++app.nextId;
      const ac = new AbortController();
      const entry: TurnSlotWaiter = { id, ac };
      let settled: "acquired" | "rejected" | undefined;
      app.queued.push(entry);
      app.bridge.acquireTurnSlot(ac.signal).then(
        (release) => {
          const pos = app.queued.indexOf(entry);
          if (pos > 0) app.fifoViolations += 1;
          if (pos !== -1) app.queued.splice(pos, 1);
          app.active.set(id, release);
          settled = "acquired";
        },
        (error: unknown) => {
          const pos = app.queued.indexOf(entry);
          if (pos !== -1) app.queued.splice(pos, 1);
          app.lastRejection = String(error);
          settled = "rejected";
        },
      );
      await flushMicrotasks();
      return { op: "acquire", id, outcome: settled ?? "queued" };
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
    return {
      activeIds: [...app.active.keys()],
      releasedIds: [...app.releasedHandles.keys()],
      queuedIds: app.queued.map((q) => q.id),
      fifoViolations: app.fifoViolations,
      disposed: app.disposed,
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
    const options: Choice<Action>[] = [choice({ op: "acquire" }, 3)];
    const activeId = snap.activeIds[0];
    if (activeId !== undefined) options.push(choice({ op: "release", id: activeId }, 2));
    const releasedId = snap.releasedIds[0];
    if (releasedId !== undefined) options.push(choice({ op: "release", id: releasedId }, 1));
    const queuedId = snap.queuedIds[0];
    if (queuedId !== undefined) options.push(choice({ op: "abort", id: queuedId }, 2));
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
      snap.disposed || snap.queuedIds.length === 0 || snap.activeIds.length === MAX_SLOTS,
      "no-starvation",
      `queued ids ${snap.queuedIds.join(",")} with only ${snap.activeIds.length} active slots`,
    );
    expect(snap.fifoViolations, "fifo-order").toEqual(0);
    assert(
      !snap.disposed || snap.queuedIds.length === 0,
      "disposed-drains-queue",
      `queued ids ${snap.queuedIds.join(",")} after dispose`,
    );
  },
});
