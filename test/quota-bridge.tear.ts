import net from "node:net";
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { startAgyQuotaBridge, type AgyQuotaBridgeHandle } from "../src/quota-bridge.js";

const VALID_TOKEN = "q".repeat(40);

interface App {
  readonly handle: AgyQuotaBridgeHandle;
  readonly sockets: Set<net.Socket>;
  closeStarted: boolean;
  firstCloseDone: boolean;
  closeTimedOut: boolean;
  secondCloseReturnedEarly: boolean;
}

interface Snap {
  readonly closeStarted: boolean;
  readonly firstCloseDone: boolean;
  readonly closeTimedOut: boolean;
  readonly secondCloseReturnedEarly: boolean;
  readonly active: boolean;
}

type Act =
  | { readonly op: "openPartialConn" }
  | { readonly op: "reqUnauthorized" }
  | { readonly op: "reqBadOrigin" }
  | { readonly op: "reqWrongMethod" }
  | { readonly op: "close" };

type Reply =
  | { readonly op: "openPartialConn" }
  | { readonly op: "reqUnauthorized"; readonly status: number | "err" }
  | { readonly op: "reqBadOrigin"; readonly status: number | "err" }
  | { readonly op: "reqWrongMethod"; readonly status: number | "err" }
  | { readonly op: "close"; readonly timedOut: boolean };

const quotaHost = host<App, Act, Reply, Snap>({
  async open() {
    const handle = await startAgyQuotaBridge({
      getAgyVersion: () => "1.6.0",
      token: VALID_TOKEN,
      port: 0,
      timeoutMs: 200,
    });
    return {
      handle,
      sockets: new Set(),
      closeStarted: false,
      firstCloseDone: false,
      closeTimedOut: false,
      secondCloseReturnedEarly: false,
    };
  },
  async act(app, a): Promise<Reply> {
    if (a.op === "openPartialConn") {
      await new Promise<void>((resolve) => {
        const sock = net.createConnection({ host: "127.0.0.1", port: app.handle.port }, () => {
          sock.write(`GET /quota HTTP/1.1\r\nHost: 127.0.0.1:${app.handle.port}\r\n`);
          resolve();
        });
        sock.on("error", () => resolve());
        sock.on("close", () => app.sockets.delete(sock));
        app.sockets.add(sock);
      });
      return { op: "openPartialConn" };
    }
    if (a.op === "reqUnauthorized") {
      try {
        const res = await fetch(app.handle.url, { headers: { Authorization: "Bearer wrong" } });
        await res.text().catch(() => {});
        return { op: "reqUnauthorized", status: res.status };
      } catch {
        return { op: "reqUnauthorized", status: "err" };
      }
    }
    if (a.op === "reqBadOrigin") {
      try {
        const res = await fetch(app.handle.url, {
          headers: { Authorization: `Bearer ${VALID_TOKEN}`, Origin: "https://evil.example" },
        });
        await res.text().catch(() => {});
        return { op: "reqBadOrigin", status: res.status };
      } catch {
        return { op: "reqBadOrigin", status: "err" };
      }
    }
    if (a.op === "reqWrongMethod") {
      try {
        const res = await fetch(app.handle.url, {
          method: "POST",
          headers: { Authorization: `Bearer ${VALID_TOKEN}` },
        });
        await res.text().catch(() => {});
        return { op: "reqWrongMethod", status: res.status };
      } catch {
        return { op: "reqWrongMethod", status: "err" };
      }
    }
    const isSecond = app.closeStarted;
    app.closeStarted = true;
    const closePromise = app.handle.close().then(() => {
      if (!isSecond) app.firstCloseDone = true;
      return "closed" as const;
    });
    const outcome = await Promise.race([
      closePromise,
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 1_500)),
    ]);
    if (outcome === "timeout") {
      app.closeTimedOut = true;
      for (const s of app.sockets) s.destroy();
      await closePromise;
    } else if (isSecond && !app.firstCloseDone) {
      app.secondCloseReturnedEarly = true;
    }
    return { op: "close", timedOut: outcome === "timeout" };
  },
  observe(app): Snap {
    return {
      closeStarted: app.closeStarted,
      firstCloseDone: app.firstCloseDone,
      closeTimedOut: app.closeTimedOut,
      secondCloseReturnedEarly: app.secondCloseReturnedEarly,
      active: app.handle.active,
    };
  },
  async close(app) {
    for (const s of app.sockets) s.destroy();
    await app.handle.close().catch(() => {});
  },
});

export default test<Act, Record<string, never>, { quotaHost: typeof quotaHost }>({
  id: "quota-bridge-close",
  maxSteps: 6,
  concurrency: 2,
  hosts: { quotaHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.quotaHost;
    if (snap.firstCloseDone) return [choice({ op: "close" }, 1)];
    return [
      choice({ op: "openPartialConn" }, 3),
      choice({ op: "reqUnauthorized" }, 2),
      choice({ op: "reqBadOrigin" }, 2),
      choice({ op: "reqWrongMethod" }, 2),
      choice({ op: "close" }, 3),
    ];
  },
  act(w, a) {
    w.hosts.quotaHost.send(a);
  },
  reply(w, sent, reply) {
    const snap = w.snapshots.quotaHost;
    if (sent.action.op === "reqUnauthorized" && reply.op === "reqUnauthorized") {
      const ok = snap.closeStarted ? reply.status === 401 || reply.status === "err" : reply.status === 401;
      assert(ok, "unauthorized-returns-401", `expected 401 (or err during close), got ${reply.status}`);
    }
    if (sent.action.op === "reqBadOrigin" && reply.op === "reqBadOrigin") {
      const ok = snap.closeStarted ? reply.status === 403 || reply.status === "err" : reply.status === 403;
      assert(ok, "bad-origin-returns-403", `expected 403 (or err during close), got ${reply.status}`);
    }
    if (sent.action.op === "reqWrongMethod" && reply.op === "reqWrongMethod") {
      const ok = snap.closeStarted ? reply.status === 405 || reply.status === "err" : reply.status === 405;
      assert(ok, "wrong-method-returns-405", `expected 405 (or err during close), got ${reply.status}`);
    }
  },
  check(w) {
    const snap = w.snapshots.quotaHost;
    assert(
      !snap.closeTimedOut,
      "close-does-not-hang-on-open-socket",
      "AgyQuotaBridgeHandle.close() hung with an open/partial HTTP connection",
    );
    assert(
      !snap.secondCloseReturnedEarly,
      "concurrent-close-waits",
      "second concurrent close() returned before first close() completed",
    );
    if (snap.firstCloseDone) {
      assert(!snap.active, "active-false-after-close", "handle.active remained true after close()");
    }
  },
});
