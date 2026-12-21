import http from "node:http";
import net from "node:net";
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { startAgyQuotaBridge, type AgyQuotaBridgeHandle } from "../src/quota-bridge.js";

const VALID_TOKEN = "q".repeat(40);
const FAKE_MISSING_AGY_BIN = "__nonexistent_agy_binary_for_tear_test__";

interface App {
  readonly handle: AgyQuotaBridgeHandle;
  readonly sockets: Set<net.Socket>;
  readonly prevAgyBin: string | undefined;
  globalBlocked: boolean;
  pauseThrows: boolean;
  unblockedGrants: number;
  fetchCalledWhileBlocked: number;
  closeStarted: boolean;
  firstCloseDone: boolean;
  closeTimedOut: boolean;
  blocked503s: number;
  providerThrow503s: number;
  fetchThrow502s: number;
}

interface Snap {
  readonly fetchCalledWhileBlocked: number;
  readonly closeStarted: boolean;
  readonly firstCloseDone: boolean;
  readonly closeTimedOut: boolean;
  readonly blocked503s: number;
  readonly providerThrow503s: number;
  readonly fetchThrow502s: number;
  readonly active: boolean;
}

type Act =
  | { readonly op: "openPartialConn" }
  | { readonly op: "toggleGlobalBlock" }
  | { readonly op: "togglePauseThrow" }
  | { readonly op: "reqAuthorized" }
  | { readonly op: "close" };

type Reply =
  | { readonly op: "openPartialConn" }
  | { readonly op: "toggleGlobalBlock"; readonly globalBlocked: boolean }
  | { readonly op: "togglePauseThrow"; readonly pauseThrows: boolean }
  | {
      readonly op: "reqAuthorized";
      readonly status: number | "err";
      readonly error: string | undefined;
      readonly blockedBefore: boolean;
      readonly blockedAfter: boolean;
      readonly pauseThrowsBefore: boolean;
      readonly pauseThrowsAfter: boolean;
    }
  | { readonly op: "close"; readonly timedOut: boolean };

async function probeRejectionsOnce(handle: AgyQuotaBridgeHandle): Promise<void> {
  const check = async (label: string, status: number, error: string | undefined, wantStatus: number, wantError: string) => {
    assert(status === wantStatus, `rejection-${label}-status`, `expected ${wantStatus}, got ${status}`);
    assert(error === wantError, `rejection-${label}-body`, `expected error "${wantError}", got "${error}"`);
  };
  const parseError = (text: string): string | undefined => {
    try {
      const parsed = JSON.parse(text) as { error?: unknown };
      return typeof parsed.error === "string" ? parsed.error : undefined;
    } catch {
      return undefined;
    }
  };
  {
    const res = await fetch(handle.url, { headers: { Authorization: "Bearer wrong" } });
    await check("unauthorized", res.status, parseError(await res.text().catch(() => "")), 401, "Unauthorized");
  }
  {
    const res = await fetch(handle.url, {
      headers: { Authorization: `Bearer ${VALID_TOKEN}`, Origin: "https://evil.example" },
    });
    await check("bad-origin", res.status, parseError(await res.text().catch(() => "")), 403, "Forbidden origin");
  }
  {
    const badHost = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: handle.port,
          path: "/quota",
          method: "GET",
          headers: { Host: "evil.example", Authorization: `Bearer ${VALID_TOKEN}` },
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            text += chunk;
          });
          res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
        },
      );
      req.on("error", reject);
      req.end();
    });
    await check("bad-host", badHost.status, parseError(badHost.text), 403, "Forbidden host");
  }
  {
    const res = await fetch(handle.url, { method: "POST", headers: { Authorization: `Bearer ${VALID_TOKEN}` } });
    await check("wrong-method", res.status, parseError(await res.text().catch(() => "")), 405, "Method not allowed");
  }
}

const quotaHost = host<App, Act, Reply, Snap>({
  async open() {
    const prevAgyBin = process.env.AGY_BIN;
    process.env.AGY_BIN = FAKE_MISSING_AGY_BIN;
    const app: App = {
      handle: undefined as unknown as AgyQuotaBridgeHandle,
      sockets: new Set(),
      prevAgyBin,
      globalBlocked: false,
      pauseThrows: false,
      unblockedGrants: 0,
      fetchCalledWhileBlocked: 0,
      closeStarted: false,
      firstCloseDone: false,
      closeTimedOut: false,
      blocked503s: 0,
      providerThrow503s: 0,
      fetchThrow502s: 0,
    };
    const handle = await startAgyQuotaBridge({
      getAgyVersion: () => {
        if (app.unblockedGrants <= 0) {
          app.fetchCalledWhileBlocked += 1;
        } else {
          app.unblockedGrants -= 1;
        }
        return "1.6.0";
      },
      getQuotaPauseReason: () => {
        if (app.pauseThrows) {
          throw new Error("pause state unavailable");
        }
        if (app.globalBlocked) {
          return "Antigravity global cooldown active (55s remaining) after upstream API error (PERMISSION_DENIED).";
        }
        app.unblockedGrants += 1;
        return undefined;
      },
      token: VALID_TOKEN,
      port: 0,
      timeoutMs: 200,
    });
    (app as { handle: AgyQuotaBridgeHandle }).handle = handle;
    await probeRejectionsOnce(handle);
    return app;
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
    if (a.op === "toggleGlobalBlock") {
      app.globalBlocked = !app.globalBlocked;
      return { op: "toggleGlobalBlock", globalBlocked: app.globalBlocked };
    }
    if (a.op === "togglePauseThrow") {
      app.pauseThrows = !app.pauseThrows;
      return { op: "togglePauseThrow", pauseThrows: app.pauseThrows };
    }
    if (a.op === "reqAuthorized") {
      const blockedBefore = app.globalBlocked;
      const pauseThrowsBefore = app.pauseThrows;
      const parseError = (text: string): string | undefined => {
        try {
          const parsed = JSON.parse(text) as { error?: unknown };
          return typeof parsed.error === "string" ? parsed.error : undefined;
        } catch {
          return undefined;
        }
      };
      try {
        const res = await fetch(app.handle.url, {
          headers: { Authorization: `Bearer ${VALID_TOKEN}` },
        });
        const error = parseError(await res.text().catch(() => ""));
        if (res.status === 503 && app.globalBlocked && !app.pauseThrows) app.blocked503s += 1;
        if (res.status === 503 && app.pauseThrows) app.providerThrow503s += 1;
        if (res.status === 502 && !app.globalBlocked && !app.pauseThrows) app.fetchThrow502s += 1;
        return {
          op: "reqAuthorized",
          status: res.status,
          error,
          blockedBefore,
          blockedAfter: app.globalBlocked,
          pauseThrowsBefore,
          pauseThrowsAfter: app.pauseThrows,
        };
      } catch {
        return {
          op: "reqAuthorized",
          status: "err",
          error: undefined,
          blockedBefore,
          blockedAfter: app.globalBlocked,
          pauseThrowsBefore,
          pauseThrowsAfter: app.pauseThrows,
        };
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
    }
    return { op: "close", timedOut: outcome === "timeout" };
  },
  observe(app): Snap {
    return {
      fetchCalledWhileBlocked: app.fetchCalledWhileBlocked,
      closeStarted: app.closeStarted,
      firstCloseDone: app.firstCloseDone,
      closeTimedOut: app.closeTimedOut,
      blocked503s: app.blocked503s,
      providerThrow503s: app.providerThrow503s,
      fetchThrow502s: app.fetchThrow502s,
      active: app.handle.active,
    };
  },
  async close(app) {
    for (const s of app.sockets) s.destroy();
    await app.handle.close().catch(() => {});
    if (app.prevAgyBin === undefined) {
      delete process.env.AGY_BIN;
    } else {
      process.env.AGY_BIN = app.prevAgyBin;
    }
  },
});

export default test<Act, Record<string, never>, { quotaHost: typeof quotaHost }>({
  id: "quota-bridge-close",
  maxSteps: 8,
  concurrency: 2,
  cover: {
    "blocked-503": 5,
    "provider-throw-503": 5,
    "fetch-throw-502": 5,
    closed: 5,
  },
  hosts: { quotaHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.quotaHost;
    if (snap.firstCloseDone) return [choice({ op: "close" }, 1)];
    return [
      choice({ op: "openPartialConn" }, 2),
      choice({ op: "toggleGlobalBlock" }, 3),
      choice({ op: "togglePauseThrow" }, 3),
      choice({ op: "reqAuthorized" }, 4),
      choice({ op: "close" }, 2),
    ];
  },
  act(w, a) {
    w.hosts.quotaHost.send(a);
  },
  reply(w, sent, reply) {
    const snap = w.snapshots.quotaHost;
    if (sent.action.op === "reqAuthorized" && reply.op === "reqAuthorized") {
      const assertBody = (id: string, marker: RegExp | "non-empty") => {
        if (reply.status === "err") return;
        const ok = marker === "non-empty" ? Boolean(reply.error?.trim()) : marker.test(reply.error ?? "");
        assert(ok, id, `unexpected error body for status ${reply.status}: ${JSON.stringify(reply.error)}`);
      };
      if (reply.pauseThrowsBefore && reply.pauseThrowsAfter) {
        const ok = snap.closeStarted ? reply.status === 503 || reply.status === "err" : reply.status === 503;
        assert(
          ok,
          "throwing-pause-provider-fails-closed",
          `expected 503 while getQuotaPauseReason threw, got ${reply.status}`,
        );
        assertBody("throwing-pause-provider-body", /Quota bridge paused/);
      } else if (reply.pauseThrowsBefore !== reply.pauseThrowsAfter) {
        const ok = snap.closeStarted
          ? reply.status === 503 || reply.status === 502 || reply.status === "err"
          : reply.status === 503 || reply.status === 502;
        assert(
          ok,
          "pause-provider-toggle-returns-503-or-502",
          `expected 503 or 502 during pause-provider toggle, got ${reply.status}`,
        );
        if (reply.status === 503) assertBody("pause-provider-toggle-503-body", /Quota bridge paused|global cooldown/);
        else if (reply.status === 502) assertBody("pause-provider-toggle-502-body", "non-empty");
      } else if (reply.blockedBefore && reply.blockedAfter) {
        const ok = snap.closeStarted ? reply.status === 503 || reply.status === "err" : reply.status === 503;
        assert(ok, "global-block-returns-503", `expected 503 while globally blocked, got ${reply.status}`);
        assertBody("global-block-503-body", /global cooldown active/);
      } else if (!reply.blockedBefore && !reply.blockedAfter) {
        const ok = snap.closeStarted ? reply.status === 502 || reply.status === "err" : reply.status === 502;
        assert(ok, "unblocked-recovers-past-pause-gate", `expected 502 (reached fetchQuota) when unblocked, got ${reply.status}`);
        assertBody("unblocked-502-body", "non-empty");
      } else {
        const ok = snap.closeStarted
          ? reply.status === 503 || reply.status === 502 || reply.status === "err"
          : reply.status === 503 || reply.status === 502;
        assert(ok, "toggled-block-returns-503-or-502", `expected 503 or 502 during block toggle, got ${reply.status}`);
        if (reply.status === 503) assertBody("toggled-block-503-body", /Quota bridge paused|global cooldown/);
        else if (reply.status === 502) assertBody("toggled-block-502-body", "non-empty");
      }
    }
  },
  check(w) {
    const snap = w.snapshots.quotaHost;
    if (snap.blocked503s > 0) w.collect("blocked-503");
    if (snap.providerThrow503s > 0) w.collect("provider-throw-503");
    if (snap.fetchThrow502s > 0) w.collect("fetch-throw-502");
    if (snap.firstCloseDone) w.collect("closed");
    assert(
      snap.fetchCalledWhileBlocked === 0,
      "no-fetch-quota-while-blocked",
      `fetchAgyQuotaStructured was invoked ${snap.fetchCalledWhileBlocked} time(s) while global block was active`,
    );
    assert(
      !snap.closeTimedOut,
      "close-does-not-hang-on-open-socket",
      "AgyQuotaBridgeHandle.close() hung with an open/partial HTTP connection",
    );
    if (snap.firstCloseDone) {
      assert(!snap.active, "active-false-after-close", "handle.active remained true after close()");
    }
  },
});
