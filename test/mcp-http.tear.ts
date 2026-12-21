import http from "node:http";
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import {
  LoopbackMcpHttpServer,
  revokeSessionCapability,
  type McpSessionCapability,
} from "../src/mcp-http.js";

type SessionID = "s1" | "s2";
type CallOp = "callActive" | "callStaleToken" | "callWrongToken" | "callBadHost" | "callBadOrigin";

interface App {
  readonly server: LoopbackMcpHttpServer<McpSessionCapability>;
  readonly lastIssued: Map<SessionID, { readonly url: string; readonly token: string }>;
  readonly staleTokens: Map<SessionID, string[]>;
  readonly revokedSessions: Set<SessionID>;
  disposeStarted: boolean;
  disposeFinished: boolean;
  earlyDisposeReturn: boolean;
  sawActive200: boolean;
  sawStale401: boolean;
  sawWrong401: boolean;
  sawBadHost403: boolean;
  sawBadOrigin403: boolean;
  wentThroughRotation: boolean;
}

interface Snap {
  readonly disposed: boolean;
  readonly capCount: number;
  readonly hasS1: boolean;
  readonly hasS2: boolean;
  readonly hasValidLoopbackUrlS1: boolean;
  readonly hasValidLoopbackUrlS2: boolean;
  readonly portBound: boolean;
  readonly serverListening: boolean;
  readonly everRegisteredS1: boolean;
  readonly everRegisteredS2: boolean;
  readonly hasStaleS1: boolean;
  readonly hasStaleS2: boolean;
  readonly revokedS1: boolean;
  readonly revokedS2: boolean;
  readonly disposeFinished: boolean;
  readonly earlyDisposeReturn: boolean;
  readonly sawActive200: boolean;
  readonly sawStale401: boolean;
  readonly sawWrong401: boolean;
  readonly sawBadHost403: boolean;
  readonly sawBadOrigin403: boolean;
  readonly wentThroughRotation: boolean;
}

type Act =
  | { readonly op: "register"; readonly sid: SessionID; readonly rotate: boolean }
  | { readonly op: "callActive"; readonly sid: SessionID }
  | { readonly op: "callStaleToken"; readonly sid: SessionID }
  | { readonly op: "callWrongToken"; readonly sid: SessionID }
  | { readonly op: "callBadHost"; readonly sid: SessionID }
  | { readonly op: "callBadOrigin"; readonly sid: SessionID }
  | { readonly op: "revoke"; readonly sid: SessionID }
  | { readonly op: "dispose" };

interface CallReplyFields {
  readonly status: number | "err";
  readonly disposedDuringCall: boolean;
  readonly capUnchangedThroughout: boolean;
  readonly hadMatchingCapThroughout: boolean;
  readonly hadNoCapThroughout: boolean;
  readonly hasExpectedTools: boolean;
}

type Reply =
  | {
      readonly op: "register";
      readonly sid: SessionID;
      readonly ok: boolean;
      readonly disposedDuringRegister: boolean;
      readonly hasValidLoopbackUrl: boolean;
      readonly reused: boolean;
      readonly rotated: boolean;
      readonly oldTokenStatus: number | "err" | null;
      readonly disposedDuringOldTokenCheck: boolean;
    }
  | ({ readonly op: CallOp; readonly sid: SessionID } & CallReplyFields)
  | { readonly op: "revoke"; readonly sid: SessionID; readonly activeAfter: boolean }
  | { readonly op: "dispose" };

const WRONG_TOKEN = "wrong-token-from-tear";

function isValidLoopbackUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    const port = Number(parsed.port);
    return (
      parsed.protocol === "http:" &&
      parsed.hostname === "127.0.0.1" &&
      Number.isInteger(port) &&
      port > 0 &&
      /^\/mcp\/[^/]+$/.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

function rpcBody(): string {
  return JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
}

async function postWithToken(
  app: App,
  sid: SessionID,
  token: string,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number | "err"; hasExpectedTools: boolean }> {
  const target = app.lastIssued.get(sid);
  if (!target) return { status: "err", hasExpectedTools: false };
  try {
    const res = await fetch(target.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...extraHeaders,
      },
      body: rpcBody(),
    });
    const text = await res.text().catch(() => "");
    let hasExpectedTools = false;
    if (res.status === 200) {
      try {
        const parsed = JSON.parse(text);
        const names: unknown[] = Array.isArray(parsed?.result?.tools)
          ? parsed.result.tools.map((tool: any) => tool?.name)
          : [];
        hasExpectedTools = names.includes("list") && names.includes("load");
      } catch {}
    }
    return { status: res.status, hasExpectedTools };
  } catch {
    return { status: "err", hasExpectedTools: false };
  }
}

async function postWithBadHost(app: App, sid: SessionID, token: string): Promise<number | "err"> {
  const target = app.lastIssued.get(sid);
  if (!target) return "err";
  let port: number;
  try {
    port = Number(new URL(target.url).port);
  } catch {
    return "err";
  }
  if (!Number.isInteger(port) || port <= 0) return "err";
  return new Promise<number | "err">((resolve) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: new URL(target.url).pathname,
        method: "POST",
        headers: {
          Host: "evil.example",
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? "err"));
      },
    );
    req.on("error", () => resolve("err"));
    req.end(rpcBody());
  });
}

async function runCall(app: App, action: Extract<Act, { readonly op: CallOp }>): Promise<Reply> {
  const target = app.lastIssued.get(action.sid)!;
  const sentToken =
    action.op === "callWrongToken"
      ? WRONG_TOKEN
      : action.op === "callStaleToken"
        ? (app.staleTokens.get(action.sid)?.at(-1) ?? WRONG_TOKEN)
        : target.token;
  const capBefore = app.server.capabilities.get(action.sid);
  const disposedBefore = app.server.disposed;
  let outcome: { status: number | "err"; hasExpectedTools: boolean };
  if (action.op === "callBadHost") {
    outcome = { status: await postWithBadHost(app, action.sid, sentToken), hasExpectedTools: false };
  } else if (action.op === "callBadOrigin") {
    outcome = await postWithToken(app, action.sid, sentToken, { Origin: "https://evil.example" });
  } else {
    outcome = await postWithToken(app, action.sid, sentToken);
  }
  const capAfter = app.server.capabilities.get(action.sid);
  const disposedAfter = app.server.disposed;
  const tokenUnchanged = capBefore?.token === capAfter?.token;
  const reply: Reply = {
    op: action.op,
    sid: action.sid,
    status: outcome.status,
    disposedDuringCall: disposedBefore || disposedAfter,
    capUnchangedThroughout: tokenUnchanged,
    hadMatchingCapThroughout:
      !disposedBefore && !disposedAfter && Boolean(sentToken) && capBefore?.token === sentToken && capAfter?.token === sentToken,
    hadNoCapThroughout: capBefore === undefined && capAfter === undefined,
    hasExpectedTools: outcome.hasExpectedTools,
  };
  if (action.op === "callActive" && outcome.status === 200) app.sawActive200 = true;
  if (action.op === "callStaleToken" && outcome.status === 401) app.sawStale401 = true;
  if (action.op === "callWrongToken" && outcome.status === 401) app.sawWrong401 = true;
  if (action.op === "callBadHost" && outcome.status === 403) app.sawBadHost403 = true;
  if (action.op === "callBadOrigin" && outcome.status === 403) app.sawBadOrigin403 = true;
  return reply;
}

const mcpHttpHost = host<App, Act, Reply, Snap>({
  open() {
    const server = new LoopbackMcpHttpServer<McpSessionCapability>({
      label: "tear-mcp-http",
      formatError: (error) => (error instanceof Error ? error.message : String(error)),
      onRpc: async (_cap, message) => {
        if (message.method === "tools/list") return { tools: [{ name: "list" }, { name: "load" }] };
        return { method: message.method };
      },
    });
    return {
      server,
      lastIssued: new Map(),
      staleTokens: new Map(),
      revokedSessions: new Set(),
      disposeStarted: false,
      disposeFinished: false,
      earlyDisposeReturn: false,
      sawActive200: false,
      sawStale401: false,
      sawWrong401: false,
      sawBadHost403: false,
      sawBadOrigin403: false,
      wentThroughRotation: false,
    };
  },
  async act(app, a): Promise<Reply> {
    if (a.op === "register") {
      const disposedBefore = app.server.disposed;
      const previous = app.lastIssued.get(a.sid);
      try {
        const issued = await app.server.issueSessionServer({
          sessionID: a.sid,
          serverName: "tear-mcp-http",
          canReuse: a.rotate ? () => false : undefined,
          onBeforeRotate: a.rotate
            ? async () => {
                await new Promise<void>((resolve) => setImmediate(resolve));
              }
            : undefined,
          create: (base) => base,
        });
        const disposedAfter = app.server.disposed;
        if (!issued) {
          return {
            op: "register",
            sid: a.sid,
            ok: false,
            disposedDuringRegister: disposedBefore || disposedAfter,
            hasValidLoopbackUrl: false,
            reused: false,
            rotated: false,
            oldTokenStatus: null,
            disposedDuringOldTokenCheck: disposedBefore || disposedAfter,
          };
        }
        const token = issued.headers?.[0]?.value?.replace(/^Bearer /, "") ?? "";
        const reused = Boolean(previous && previous.token === token);
        const rotated = Boolean(previous && !reused && token);
        let oldTokenStatus: number | "err" | null = null;
        if (rotated && previous) {
          app.staleTokens.set(a.sid, [...(app.staleTokens.get(a.sid) ?? []), previous.token]);
          app.wentThroughRotation = true;
          // Probe the superseded token against the freshly issued URL.
          app.lastIssued.set(a.sid, { url: issued.url, token });
          const probe = await postWithToken(app, a.sid, previous.token);
          oldTokenStatus = probe.status;
          if (oldTokenStatus === 401) app.sawStale401 = true;
        }
        app.lastIssued.set(a.sid, { url: issued.url, token });
        app.revokedSessions.delete(a.sid);
        return {
          op: "register",
          sid: a.sid,
          ok: true,
          disposedDuringRegister: disposedBefore || disposedAfter,
          hasValidLoopbackUrl: isValidLoopbackUrl(issued.url),
          reused,
          rotated,
          oldTokenStatus,
          disposedDuringOldTokenCheck: app.server.disposed,
        };
      } catch {
        return {
          op: "register",
          sid: a.sid,
          ok: false,
          disposedDuringRegister: disposedBefore || app.server.disposed,
          hasValidLoopbackUrl: false,
          reused: false,
          rotated: false,
          oldTokenStatus: null,
          disposedDuringOldTokenCheck: app.server.disposed,
        };
      }
    }
    if (a.op === "revoke") {
      revokeSessionCapability(app.server, a.sid);
      app.revokedSessions.add(a.sid);
      return { op: "revoke", sid: a.sid, activeAfter: app.server.capabilities.has(a.sid) };
    }
    if (a.op === "dispose") {
      const internal = app.server as unknown as { server?: { listening: boolean } };
      const wasListeningBefore = Boolean(internal.server?.listening);
      app.disposeStarted = true;
      await app.server.dispose();
      if (wasListeningBefore && internal.server?.listening) app.earlyDisposeReturn = true;
      app.disposeFinished = true;
      return { op: "dispose" };
    }
    return runCall(app, a);
  },
  observe(app): Snap {
    const internal = app.server as unknown as {
      boundPort: number;
      server?: { listening: boolean };
    };
    const urlOk = (sid: SessionID): boolean => {
      const target = app.lastIssued.get(sid);
      return target ? isValidLoopbackUrl(target.url) : false;
    };
    return {
      disposed: app.server.disposed,
      capCount: app.server.capabilities.size,
      hasS1: app.server.capabilities.has("s1"),
      hasS2: app.server.capabilities.has("s2"),
      hasValidLoopbackUrlS1: urlOk("s1"),
      hasValidLoopbackUrlS2: urlOk("s2"),
      portBound: Number(internal.boundPort ?? 0) > 0,
      serverListening: Boolean(internal.server?.listening),
      everRegisteredS1: app.lastIssued.has("s1"),
      everRegisteredS2: app.lastIssued.has("s2"),
      hasStaleS1: (app.staleTokens.get("s1")?.length ?? 0) > 0,
      hasStaleS2: (app.staleTokens.get("s2")?.length ?? 0) > 0,
      revokedS1: app.revokedSessions.has("s1"),
      revokedS2: app.revokedSessions.has("s2"),
      disposeFinished: app.disposeFinished,
      earlyDisposeReturn: app.earlyDisposeReturn,
      sawActive200: app.sawActive200,
      sawStale401: app.sawStale401,
      sawWrong401: app.sawWrong401,
      sawBadHost403: app.sawBadHost403,
      sawBadOrigin403: app.sawBadOrigin403,
      wentThroughRotation: app.wentThroughRotation,
    };
  },
  async close(app) {
    await app.server.dispose().catch(() => {});
  },
});

export default test<Act, Record<string, never>, { mcpHttp: typeof mcpHttpHost }>({
  id: "mcp-http-lifecycle",
  maxSteps: 10,
  concurrency: 3,
  cover: {
    "active-200": 5,
    "rotated-401": 5,
    "bad-host-403": 5,
    "bad-origin-403": 5,
    "disposed-closed": 5,
  },
  hosts: { mcpHttp: mcpHttpHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.mcpHttp;
    const opts: Choice<Act>[] = [
      choice({ op: "register", sid: "s1", rotate: false }, 3),
      choice({ op: "register", sid: "s1", rotate: true }, 2),
      choice({ op: "register", sid: "s2", rotate: false }, 2),
      choice({ op: "register", sid: "s2", rotate: true }, 1),
      choice({ op: "revoke", sid: "s1" }, 2),
      choice({ op: "revoke", sid: "s2" }, 1),
      choice({ op: "dispose" }, 2),
    ];
    if (snap.everRegisteredS1) {
      opts.push(choice({ op: "callActive", sid: "s1" }, 3));
      opts.push(choice({ op: "callWrongToken", sid: "s1" }, 1));
      opts.push(choice({ op: "callBadHost", sid: "s1" }, 1));
      opts.push(choice({ op: "callBadOrigin", sid: "s1" }, 1));
      if (snap.hasStaleS1) opts.push(choice({ op: "callStaleToken", sid: "s1" }, 2));
    }
    if (snap.everRegisteredS2) {
      opts.push(choice({ op: "callActive", sid: "s2" }, 2));
      opts.push(choice({ op: "callWrongToken", sid: "s2" }, 1));
      opts.push(choice({ op: "callBadHost", sid: "s2" }, 1));
      opts.push(choice({ op: "callBadOrigin", sid: "s2" }, 1));
      if (snap.hasStaleS2) opts.push(choice({ op: "callStaleToken", sid: "s2" }, 1));
    }
    return opts;
  },
  act(w, a) {
    w.hosts.mcpHttp.send(a);
  },
  reply(_w, sent, reply) {
    if (sent.action.op === "register" && reply.op === "register") {
      assert(
        reply.ok || reply.disposedDuringRegister,
        "register-succeeds-unless-disposed",
        `register failed for ${reply.sid} while not disposed`,
      );
      if (reply.ok) {
        assert(reply.hasValidLoopbackUrl, "register-returns-valid-loopback-url", `register(${reply.sid}) returned an invalid loopback URL`);
        if (reply.rotated && !reply.disposedDuringOldTokenCheck) {
          assert(
            reply.oldTokenStatus === 401,
            "rotated-token-rejected-401",
            `superseded token for ${reply.sid} returned ${reply.oldTokenStatus}, expected 401`,
          );
        }
      }
    }
    if (reply.op === "revoke") {
      assert(!reply.activeAfter, "revoke-removes-capability", `revoke(${reply.sid}) left the capability registered`);
    }
    if (reply.op === "callActive") {
      assert(
        reply.status === 200 || reply.status === 401 || reply.status === "err",
        "call-active-valid-status",
        `unexpected HTTP status for callActive(${reply.sid}): ${reply.status}`,
      );
      if (reply.hadMatchingCapThroughout) {
        assert(
          reply.status === 200 && reply.hasExpectedTools,
          "active-cap-returns-200-tools",
          `expected 200 with tools for active cap ${reply.sid}, got status=${reply.status} hasExpectedTools=${reply.hasExpectedTools}`,
        );
      }
      if (reply.hadNoCapThroughout) {
        const ok = reply.disposedDuringCall ? reply.status === 401 || reply.status === "err" : reply.status === 401;
        assert(ok, "revoked-cap-returns-401", `expected 401 (or err when disposed) for revoked ${reply.sid}, got ${reply.status}`);
      }
    }
    if (reply.op === "callWrongToken" || reply.op === "callStaleToken") {
      const name = reply.op === "callWrongToken" ? "wrong-token-returns-401" : "stale-token-returns-401";
      if (reply.capUnchangedThroughout && !reply.disposedDuringCall) {
        assert(reply.status === 401, name, `expected 401 for ${reply.op}(${reply.sid}), got ${reply.status}`);
      } else if (reply.disposedDuringCall) {
        assert(
          reply.status === 401 || reply.status === "err",
          name,
          `expected 401 or err while disposed for ${reply.op}(${reply.sid}), got ${reply.status}`,
        );
      }
    }
    if (reply.op === "callBadHost") {
      const ok = reply.disposedDuringCall ? reply.status === 403 || reply.status === "err" : reply.status === 403;
      assert(ok, "bad-host-returns-403", `expected 403 (or err when disposed) for bad Host ${reply.sid}, got ${reply.status}`);
    }
    if (reply.op === "callBadOrigin") {
      const ok = reply.disposedDuringCall ? reply.status === 403 || reply.status === "err" : reply.status === 403;
      assert(ok, "bad-origin-returns-403", `expected 403 (or err when disposed) for bad Origin ${reply.sid}, got ${reply.status}`);
    }
  },
  check(w) {
    const snap = w.snapshots.mcpHttp;
    if (snap.sawActive200) w.collect("active-200");
    if (snap.sawStale401) w.collect("rotated-401");
    if (snap.sawBadHost403) w.collect("bad-host-403");
    if (snap.sawBadOrigin403) w.collect("bad-origin-403");
    if (snap.disposeFinished && snap.disposed && !snap.serverListening && !snap.portBound) w.collect("disposed-closed");
    assert(!snap.earlyDisposeReturn, "dispose-waits-for-close", "dispose() returned while the HTTP server was still listening");
    if (snap.everRegisteredS1 && !snap.disposed) {
      assert(snap.hasValidLoopbackUrlS1, "s1-url-is-valid-loopback", "stored s1 URL was not a valid loopback URL");
    }
    if (snap.everRegisteredS2 && !snap.disposed) {
      assert(snap.hasValidLoopbackUrlS2, "s2-url-is-valid-loopback", "stored s2 URL was not a valid loopback URL");
    }
    if (snap.revokedS1 && !snap.disposed) {
      assert(!snap.hasS1, "revoked-s1-capability-removed", "revoke(s1) left the s1 capability registered");
    }
    if (snap.revokedS2 && !snap.disposed) {
      assert(!snap.hasS2, "revoked-s2-capability-removed", "revoke(s2) left the s2 capability registered");
    }
    if (snap.disposeFinished) {
      assert(snap.capCount === 0, "disposed-no-leaked-capabilities", `disposed server still has ${snap.capCount} capabilities`);
      assert(
        !snap.serverListening && !snap.portBound,
        "disposed-server-closed",
        `disposed server still listening=${snap.serverListening} portBound=${snap.portBound}`,
      );
    }
  },
});
