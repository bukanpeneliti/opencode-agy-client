import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { SkillBridgeHost } from "../src/skill-bridge.js";

type SessionID = "s1" | "s2";

interface App {
  readonly host: SkillBridgeHost;
  readonly cwd: string;
  disposeStarted: boolean;
  disposeFinished: boolean;
  earlyDisposeReturn: boolean;
  buildReturnedBadUrl: string | null;
  readonly lastServerBySession: Map<SessionID, { readonly url: string; readonly auth: string }>;
  readonly revokedSessions: Set<SessionID>;
}

interface Snap {
  readonly disposed: boolean;
  readonly capCount: number;
  readonly hasS1: boolean;
  readonly hasS2: boolean;
  readonly revokedS1: boolean;
  readonly revokedS2: boolean;
  readonly everBuiltS1: boolean;
  readonly everBuiltS2: boolean;
  readonly boundPort: number;
  readonly serverListening: boolean;
  readonly disposeFinished: boolean;
  readonly earlyDisposeReturn: boolean;
  readonly buildReturnedBadUrl: string | null;
}

type Act =
  | { readonly op: "build"; readonly sid: SessionID }
  | { readonly op: "revoke"; readonly sid: SessionID }
  | { readonly op: "callList"; readonly sid: SessionID }
  | { readonly op: "callUnauthorized"; readonly sid: SessionID }
  | { readonly op: "dispose" };

type Reply =
  | { readonly op: "build"; readonly sid: SessionID; readonly ok: boolean; readonly disposed: boolean; readonly url?: string; readonly error?: string }
  | { readonly op: "revoke"; readonly sid: SessionID }
  | {
      readonly op: "callList";
      readonly sid: SessionID;
      readonly status: number | "err";
      readonly hadMatchingCapThroughout: boolean;
      readonly hadNoCapThroughout: boolean;
      readonly disposedDuringCall: boolean;
      readonly hasExpectedTools: boolean;
    }
  | {
      readonly op: "callUnauthorized";
      readonly sid: SessionID;
      readonly status: number | "err";
      readonly disposedDuringCall: boolean;
    }
  | { readonly op: "dispose" };

const skillHost = host<App, Act, Reply, Snap>({
  open() {
    const cwd = process.cwd();
    const h = new SkillBridgeHost(
      async () => [{ id: "demo", description: "demo skill", content: "# Demo" }],
    );
    return {
      host: h,
      cwd,
      disposeStarted: false,
      disposeFinished: false,
      earlyDisposeReturn: false,
      buildReturnedBadUrl: null,
      lastServerBySession: new Map(),
      revokedSessions: new Set(),
    };
  },
  async act(app, a): Promise<Reply> {
    if (a.op === "build") {
      const disposedBefore = Boolean((app.host as any).httpServer?.disposed);
      try {
        const res = await app.host.buildMcpServer(a.sid, app.cwd);
        const disposedAfter = Boolean((app.host as any).httpServer?.disposed);
        if (res) {
          const auth = res.headers?.[0]?.value ?? "";
          app.lastServerBySession.set(a.sid, { url: res.url, auth });
          app.revokedSessions.delete(a.sid);
          if (res.url.includes(":0/")) app.buildReturnedBadUrl = res.url;
        }
        return { op: "build", sid: a.sid, ok: res !== undefined, disposed: disposedBefore || disposedAfter, url: res?.url };
      } catch (err) {
        const disposedAfter = Boolean((app.host as any).httpServer?.disposed);
        return {
          op: "build",
          sid: a.sid,
          ok: false,
          disposed: disposedBefore || disposedAfter,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
    if (a.op === "revoke") {
      await app.host.revokeSession(a.sid);
      app.revokedSessions.add(a.sid);
      return { op: "revoke", sid: a.sid };
    }
    if (a.op === "callList") {
      const target = app.lastServerBySession.get(a.sid)!;
      const internal = (app.host as any).httpServer;
      const sentToken = target.auth.startsWith("Bearer ") ? target.auth.slice(7) : "";
      const capBefore = internal.capabilities.get(a.sid);
      const disposedBefore = Boolean(internal.disposed);
      try {
        const res = await fetch(target.url, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: target.auth },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        });
        const bodyText = await res.text().catch(() => "");
        let hasExpectedTools = false;
        if (res.status === 200) {
          try {
            const parsed = JSON.parse(bodyText);
            const names: unknown[] = Array.isArray(parsed?.result?.tools)
              ? parsed.result.tools.map((tool: any) => tool?.name)
              : [];
            hasExpectedTools = names.includes("list") && names.includes("load");
          } catch {}
        }
        const capAfter = internal.capabilities.get(a.sid);
        const disposedAfter = Boolean(internal.disposed);
        const hadMatchingCapThroughout =
          !disposedBefore &&
          !disposedAfter &&
          Boolean(sentToken) &&
          capBefore?.token === sentToken &&
          capAfter?.token === sentToken;
        const hadNoCapThroughout = capBefore === undefined && capAfter === undefined;
        return {
          op: "callList",
          sid: a.sid,
          status: res.status,
          hadMatchingCapThroughout,
          hadNoCapThroughout,
          disposedDuringCall: disposedBefore || disposedAfter,
          hasExpectedTools,
        };
      } catch {
        const capAfter = internal.capabilities.get(a.sid);
        const disposedAfter = Boolean(internal.disposed);
        const hadMatchingCapThroughout =
          !disposedBefore &&
          !disposedAfter &&
          Boolean(sentToken) &&
          capBefore?.token === sentToken &&
          capAfter?.token === sentToken;
        const hadNoCapThroughout = capBefore === undefined && capAfter === undefined;
        return {
          op: "callList",
          sid: a.sid,
          status: "err",
          hadMatchingCapThroughout,
          hadNoCapThroughout,
          disposedDuringCall: disposedBefore || disposedAfter,
          hasExpectedTools: false,
        };
      }
    }
    if (a.op === "callUnauthorized") {
      const target = app.lastServerBySession.get(a.sid)!;
      const internal = (app.host as any).httpServer;
      const disposedBefore = Boolean(internal.disposed);
      try {
        const res = await fetch(target.url, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer wrong-token" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        });
        await res.text().catch(() => {});
        const disposedAfter = Boolean(internal.disposed);
        return {
          op: "callUnauthorized",
          sid: a.sid,
          status: res.status,
          disposedDuringCall: disposedBefore || disposedAfter,
        };
      } catch {
        const disposedAfter = Boolean(internal.disposed);
        return {
          op: "callUnauthorized",
          sid: a.sid,
          status: "err",
          disposedDuringCall: disposedBefore || disposedAfter,
        };
      }
    }
    const internal = (app.host as any).httpServer;
    const serverBefore = internal?.server;
    const wasListeningBefore = Boolean(serverBefore?.listening);
    app.disposeStarted = true;
    await app.host.dispose();
    if (wasListeningBefore && serverBefore?.listening) {
      app.earlyDisposeReturn = true;
    }
    app.disposeFinished = true;
    return { op: "dispose" };
  },
  observe(app): Snap {
    const internal = (app.host as any).httpServer;
    return {
      disposed: Boolean(internal.disposed),
      capCount: internal.capabilities.size,
      hasS1: internal.capabilities.has("s1"),
      hasS2: internal.capabilities.has("s2"),
      revokedS1: app.revokedSessions.has("s1"),
      revokedS2: app.revokedSessions.has("s2"),
      everBuiltS1: app.lastServerBySession.has("s1"),
      everBuiltS2: app.lastServerBySession.has("s2"),
      boundPort: Number(internal.boundPort ?? 0),
      serverListening: Boolean(internal.server?.listening),
      disposeFinished: app.disposeFinished,
      earlyDisposeReturn: app.earlyDisposeReturn,
      buildReturnedBadUrl: app.buildReturnedBadUrl,
    };
  },
  async close(app) {
    await app.host.dispose().catch(() => {});
  },
});

export default test<Act, Record<string, never>, { skillHost: typeof skillHost }>({
  id: "mcp-http-lifecycle",
  maxSteps: 10,
  concurrency: 3,
  hosts: { skillHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.skillHost;
    const opts: Choice<Act>[] = [
      choice({ op: "build", sid: "s1" }, 3),
      choice({ op: "build", sid: "s2" }, 2),
      choice({ op: "revoke", sid: "s1" }, 2),
      choice({ op: "revoke", sid: "s2" }, 1),
      choice({ op: "dispose" }, 2),
    ];
    if (snap.everBuiltS1) {
      opts.push(choice({ op: "callList", sid: "s1" }, 2));
      opts.push(choice({ op: "callUnauthorized", sid: "s1" }, 1));
    }
    if (snap.everBuiltS2) {
      opts.push(choice({ op: "callList", sid: "s2" }, 1));
      opts.push(choice({ op: "callUnauthorized", sid: "s2" }, 1));
    }
    return opts;
  },
  act(w, a) {
    w.hosts.skillHost.send(a);
  },
  reply(_w, sent, reply) {
    if (sent.action.op === "build" && reply.op === "build") {
      assert(
        reply.ok || reply.disposed,
        "build-succeeds-unless-disposed",
        `buildMcpServer failed for ${reply.sid} while not disposed: ${reply.error ?? "returned undefined"}`,
      );
    }
    if (sent.action.op === "callList" && reply.op === "callList") {
      assert(
        reply.status === 200 || reply.status === 401 || reply.status === "err",
        "call-list-valid-status",
        `unexpected HTTP status for callList(${reply.sid}): ${reply.status}`,
      );
      if (reply.hadMatchingCapThroughout) {
        assert(
          reply.status === 200 && reply.hasExpectedTools,
          "active-cap-returns-200-tools",
          `expected 200 with list and load tools for active cap ${reply.sid}, got status=${reply.status} hasExpectedTools=${reply.hasExpectedTools}`,
        );
      }
      if (reply.hadNoCapThroughout) {
        const revokedOk = reply.disposedDuringCall
          ? reply.status === 401 || reply.status === "err"
          : reply.status === 401;
        assert(
          revokedOk,
          "revoked-cap-returns-401",
          `expected 401 (or err when disposed) for revoked ${reply.sid}, got ${reply.status}`,
        );
      }
    }
    if (sent.action.op === "callUnauthorized" && reply.op === "callUnauthorized") {
      const ok = reply.disposedDuringCall
        ? reply.status === 401 || reply.status === "err"
        : reply.status === 401;
      assert(
        ok,
        "wrong-token-returns-401",
        `expected 401 (or err when disposed) for unauthorized ${reply.sid}, got ${reply.status}`,
      );
    }
  },
  check(w) {
    const snap = w.snapshots.skillHost;
    assert(
      snap.buildReturnedBadUrl === null,
      "no-port-zero-url",
      `buildMcpServer returned port-0 URL: ${snap.buildReturnedBadUrl}`,
    );
    assert(
      !snap.earlyDisposeReturn,
      "dispose-waits-for-close",
      "dispose() returned while underlying HTTP server was still listening",
    );
    if (snap.revokedS1 && !snap.disposed) {
      assert(!snap.hasS1, "revoked-s1-capability-removed", "revoke(s1) left s1 capability registered");
    }
    if (snap.revokedS2 && !snap.disposed) {
      assert(!snap.hasS2, "revoked-s2-capability-removed", "revoke(s2) left s2 capability registered");
    }
    if (snap.disposeFinished) {
      assert(
        snap.capCount === 0,
        "disposed-no-leaked-capabilities",
        `disposed SkillBridgeHost still has ${snap.capCount} capabilities`,
      );
      assert(
        !snap.serverListening && snap.boundPort === 0,
        "disposed-server-closed",
        `disposed server still listening=${snap.serverListening} boundPort=${snap.boundPort}`,
      );
    }
  },
});
