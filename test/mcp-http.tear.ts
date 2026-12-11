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
}

interface Snap {
  readonly disposed: boolean;
  readonly capCount: number;
  readonly hasS1: boolean;
  readonly hasS2: boolean;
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
  | { readonly op: "dispose" };

type Reply =
  | { readonly op: "build"; readonly sid: SessionID; readonly ok: boolean; readonly url?: string; readonly error?: string }
  | { readonly op: "revoke"; readonly sid: SessionID }
  | { readonly op: "callList"; readonly sid: SessionID; readonly status: number | "err" }
  | { readonly op: "dispose" };

const skillHost = host<App, Act, Reply, Snap>({
  open() {
    const cwd = process.cwd();
    const h = new SkillBridgeHost(
      async () => [{ id: "demo", description: "demo skill", content: "# Demo" }],
      { enabled: true },
    );
    return {
      host: h,
      cwd,
      disposeStarted: false,
      disposeFinished: false,
      earlyDisposeReturn: false,
      buildReturnedBadUrl: null,
      lastServerBySession: new Map(),
    };
  },
  async act(app, a): Promise<Reply> {
    if (a.op === "build") {
      try {
        const res = await app.host.buildMcpServer(a.sid, app.cwd);
        if (res) {
          const auth = res.headers?.[0]?.value ?? "";
          app.lastServerBySession.set(a.sid, { url: res.url, auth });
          if (res.url.includes(":0/")) app.buildReturnedBadUrl = res.url;
        }
        return { op: "build", sid: a.sid, ok: true, url: res?.url };
      } catch (err) {
        return { op: "build", sid: a.sid, ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
    if (a.op === "revoke") {
      await app.host.revokeSession(a.sid);
      return { op: "revoke", sid: a.sid };
    }
    if (a.op === "callList") {
      const target = app.lastServerBySession.get(a.sid);
      if (!target) return { op: "callList", sid: a.sid, status: "err" };
      try {
        const res = await fetch(target.url, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: target.auth },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        });
        await res.text().catch(() => {});
        return { op: "callList", sid: a.sid, status: res.status };
      } catch {
        return { op: "callList", sid: a.sid, status: "err" };
      }
    }
    const internal = (app.host as any).httpServer;
    const serverBefore = internal?.server;
    app.disposeStarted = true;
    await app.host.dispose();
    if (serverBefore?.listening || internal?.server?.listening) {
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
    if (snap.hasS1) opts.push(choice({ op: "callList", sid: "s1" }, 2));
    if (snap.hasS2) opts.push(choice({ op: "callList", sid: "s2" }, 1));
    return opts;
  },
  act(w, a) {
    w.hosts.skillHost.send(a);
  },
  reply(_w, sent, reply) {
    if (sent.action.op === "build" && reply.op === "build" && !reply.ok) {
      assert(
        !/not started/i.test(reply.error ?? ""),
        "build-no-not-started-error",
        `buildMcpServer threw unexpected 'not started' error during race: ${reply.error}`,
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
