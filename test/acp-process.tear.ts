import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { AcpProcess } from "../src/acp-client.js";

const ECHO_TEXT = "hi 🚀 café";

// Offline NDJSON child: one process.execPath -e invocation, no files, no network.
const FAKE_CHILD_SCRIPT = `
const held = [];
const write = (chunk) => process.stdout.write(chunk);

function line(value) {
  return JSON.stringify(value) + "\\n";
}

function reply(message, splitUtf8) {
  const bytes = Buffer.from(line(message), "utf8");
  if (splitUtf8 !== true) {
    write(bytes);
    return;
  }
  const rocket = Buffer.from("\\u{1F680}", "utf8");
  const at = bytes.indexOf(rocket);
  const cut = at === -1 ? Math.max(1, Math.floor(bytes.length / 2)) : at + 2;
  write(bytes.subarray(0, cut));
  setImmediate(() => write(bytes.subarray(cut)));
}

function handle(message) {
  if (!message || typeof message !== "object") return;
  const params = message.params && typeof message.params === "object" ? message.params : {};
  if (message.method === "test/echo") {
    reply({ jsonrpc: "2.0", id: message.id, result: { echo: params.text } }, params.splitUtf8);
    return;
  }
  if (message.method === "test/hold") {
    held.push(message.id);
    return;
  }
  if (message.method === "test/hang") {
    return;
  }
  if (message.method === "test/flushReverse") {
    const ids = held.splice(0).reverse();
    for (const id of ids) reply({ jsonrpc: "2.0", id: id, result: { flushed: id } });
    if (params.duplicate === true && ids.length > 0) {
      reply({ jsonrpc: "2.0", id: ids[0], result: { flushed: ids[0], duplicate: true } });
    }
    reply({ jsonrpc: "2.0", id: message.id, result: { flushed: ids.length } });
    return;
  }
  if (message.method === "test/emitNoise") {
    if (params.kind === "null") write("null\\n");
    else if (params.kind === "number") write("42\\n");
    else if (params.kind === "array") write("[]\\n");
    else if (params.kind === "badPermOptions") {
      write(line({ jsonrpc: "2.0", id: 999, method: "session/request_permission", params: { options: "not-an-array" } }));
    }
    reply({ jsonrpc: "2.0", id: message.id, result: { emitted: params.kind } });
    return;
  }
  if (message.method === "test/crash") {
    process.exit(1);
  }
}

let buffered = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffered += chunk;
  let newline = buffered.indexOf("\\n");
  while (newline !== -1) {
    const text = buffered.slice(0, newline);
    buffered = buffered.slice(newline + 1);
    newline = buffered.indexOf("\\n");
    if (!text.trim()) continue;
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      continue;
    }
    handle(message);
  }
});
process.stdin.on("end", () => process.exit(0));
`;

type NoiseKind = "null" | "number" | "array" | "badPermOptions";

type Action =
  | { readonly op: "echo"; readonly splitUtf8: boolean }
  | { readonly op: "holdAndAbort" }
  | { readonly op: "holdAndTimeout" }
  | { readonly op: "hold" }
  | { readonly op: "flushReverse"; readonly duplicate: boolean }
  | { readonly op: "emitNoise"; readonly kind: NoiseKind }
  | { readonly op: "crashChild" }
  | { readonly op: "disposeNow" };

interface AcpApp {
  readonly proc: AcpProcess;
  disposed: boolean;
  crashed: boolean;
  exitCount: number;
  inFlightRequests: number;
  doubleSettledCount: number;
}

interface AcpSnapshot {
  readonly disposed: boolean;
  readonly crashed: boolean;
  readonly isClosed: boolean;
  readonly exitCount: number;
  readonly pendingSize: number;
  readonly inFlightRequests: number;
  readonly doubleSettledCount: number;
}

function yieldTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function track<T>(app: AcpApp, promise: Promise<T>): Promise<T> {
  app.inFlightRequests += 1;
  let settled = 0;
  return promise
    .then(
      (value) => {
        settled += 1;
        if (settled > 1) app.doubleSettledCount += 1;
        return value;
      },
      (error) => {
        settled += 1;
        if (settled > 1) app.doubleSettledCount += 1;
        throw error;
      },
    )
    .finally(() => {
      app.inFlightRequests -= 1;
    });
}

const acpHost = host<AcpApp, Action, void, AcpSnapshot>({
  open() {
    const app: AcpApp = {
      proc: undefined as unknown as AcpProcess,
      disposed: false,
      crashed: false,
      exitCount: 0,
      inFlightRequests: 0,
      doubleSettledCount: 0,
    };
    app.proc = new AcpProcess({
      cwd: process.cwd(),
      command: process.execPath,
      args: ["-e", FAKE_CHILD_SCRIPT],
      onUpdate: () => {},
      onExit: () => {
        app.exitCount += 1;
      },
    });
    return app;
  },
  async act(app, action) {
    if (action.op === "echo") {
      let result: any;
      try {
        result = await track(app, app.proc.request("test/echo", { text: ECHO_TEXT, splitUtf8: action.splitUtf8 }, 3000));
      } catch {
        return;
      }
      assert(
        result?.echo === ECHO_TEXT,
        "echo-roundtrip",
        `echo mismatch (splitUtf8=${action.splitUtf8}): ${JSON.stringify(result?.echo)}`,
      );
      return;
    }

    if (action.op === "holdAndAbort") {
      const ac = new AbortController();
      const settled = track(app, app.proc.request("test/hang", {}, 3000, ac.signal)).then(
        () => "resolved" as const,
        () => "rejected" as const,
      );
      await yieldTick();
      ac.abort(new Error("model-test abort"));
      const outcome = await settled;
      assert(outcome === "rejected", "abort-rejects", "aborted test/hang request resolved");
      return;
    }

    if (action.op === "holdAndTimeout") {
      let outcome: "resolved" | "rejected" = "resolved";
      try {
        await track(app, app.proc.request("test/hang", {}, 25));
      } catch {
        outcome = "rejected";
      }
      assert(outcome === "rejected", "timeout-rejects", "test/hang request without a reply resolved");
      return;
    }

    if (action.op === "hold") {
      let result: any;
      try {
        result = await track(app, app.proc.request("test/hold", {}, 150));
      } catch {
        return;
      }
      assert(result?.flushed !== undefined, "hold-flush-result", `test/hold resolved without a flush payload: ${JSON.stringify(result)}`);
      return;
    }

    if (action.op === "flushReverse") {
      let result: any;
      try {
        result = await track(app, app.proc.request("test/flushReverse", { duplicate: action.duplicate }, 3000));
      } catch {
        return;
      }
      assert(
        typeof result?.flushed === "number",
        "flush-reverse-ack",
        `test/flushReverse resolved with unexpected payload: ${JSON.stringify(result)}`,
      );
      return;
    }

    if (action.op === "emitNoise") {
      let result: any;
      try {
        result = await track(app, app.proc.request("test/emitNoise", { kind: action.kind }, 3000));
      } catch {
        return;
      }
      assert(
        result?.emitted === action.kind,
        "emit-noise-ack",
        `test/emitNoise(${action.kind}) resolved with unexpected payload: ${JSON.stringify(result)}`,
      );
      return;
    }

    if (action.op === "crashChild") {
      app.crashed = true;
      let outcome: "resolved" | "rejected" = "resolved";
      try {
        await track(app, app.proc.request("test/crash", {}, 3000));
      } catch {
        outcome = "rejected";
      }
      assert(outcome === "rejected", "crash-rejects-pending", "test/crash request unexpectedly resolved");
      return;
    }

    app.disposed = true;
    await app.proc.dispose(0);
  },
  observe(app): AcpSnapshot {
    return {
      disposed: app.disposed,
      crashed: app.crashed,
      isClosed: app.proc.isClosed,
      exitCount: app.exitCount,
      pendingSize: (app.proc as any).pending.size,
      inFlightRequests: app.inFlightRequests,
      doubleSettledCount: app.doubleSettledCount,
    };
  },
  async close(app) {
    await app.proc.dispose(0);
  },
});

export default test<Action>({
  id: "acp-process",
  maxSteps: 10,
  concurrency: 3,
  hosts: { acp: acpHost },
  choices(w): Choice<Action>[] {
    const snap = w.snapshots.acp;
    if (snap.disposed || snap.crashed) return [];
    return [
      choice({ op: "echo", splitUtf8: false }, 3),
      choice({ op: "echo", splitUtf8: true }, 4),
      choice({ op: "holdAndAbort" }, 2),
      choice({ op: "holdAndTimeout" }, 2),
      choice({ op: "hold" }, 3),
      choice({ op: "flushReverse", duplicate: false }, 3),
      choice({ op: "flushReverse", duplicate: true }, 2),
      choice({ op: "emitNoise", kind: "null" }, 2),
      choice({ op: "emitNoise", kind: "number" }, 2),
      choice({ op: "emitNoise", kind: "array" }, 2),
      choice({ op: "emitNoise", kind: "badPermOptions" }, 3),
      choice({ op: "crashChild" }, 1),
      choice({ op: "disposeNow" }, 1),
    ];
  },
  async act(w, action) {
    w.hosts.acp.send(action);
  },
  check(w) {
    const snap = w.snapshots.acp;
    assert(
      snap.inFlightRequests === 0 && snap.pendingSize === 0,
      "no-pending-at-rest",
      `${snap.inFlightRequests} in-flight request(s) and ${snap.pendingSize} pending RPC entr(ies) at quiet`,
    );
    assert(
      snap.doubleSettledCount === 0,
      "no-double-settlement",
      `${snap.doubleSettledCount} RPC request(s) settled more than once`,
    );
    assert(
      snap.exitCount <= 1,
      "exit-notified-at-most-once",
      `onExit fired ${snap.exitCount} times for one AcpProcess`,
    );
    assert(!snap.crashed || snap.isClosed, "closed-after-crash", "AcpProcess reports open after child crash");
    assert(
      !snap.crashed || snap.disposed || snap.exitCount === 1,
      "exit-notified-on-crash",
      `expected 1 onExit callback after child crash, got ${snap.exitCount}`,
    );
    assert(!snap.disposed || snap.isClosed, "closed-after-dispose", "AcpProcess reports open after dispose");
    assert(!snap.disposed || snap.pendingSize === 0, "no-pending-after-dispose", `${snap.pendingSize} pending RPC entr(ies) after dispose`);
  },
});
