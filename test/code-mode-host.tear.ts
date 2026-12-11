import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { CodeModeHost } from "../src/code-mode-host.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const FAKE_MCP_INLINE = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg || typeof msg !== "object" || msg.id === undefined) return;
  const delay = msg.method === "initialize" ? 45 : 15;
  setTimeout(() => {
    let result = {};
    if (msg.method === "initialize") {
      result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-mcp", version: "1.0.0" } };
    } else if (msg.method === "tools/list") {
      result = { tools: [{ name: "ping_read", description: "Read-only ping", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true, destructiveHint: false } }] };
    } else if (msg.method === "tools/call") {
      result = { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
  }, delay);
});
`;

interface App {
  readonly host: CodeModeHost;
  readonly cwd: string;
  serverInfo: { readonly url: string; readonly auth: string } | null;
  disposedFinished: boolean;
  spawnedDuringDispose: boolean;
  workerSpawnedForRevoked: boolean;
  leakedProxiedClients: number;
}

interface Snap {
  readonly disposedFinished: boolean;
  readonly capCount: number;
  readonly activeWorkerCount: number;
  readonly activeExecutions: number;
  readonly executionWaiters: number;
  readonly proxiedClientCount: number;
  readonly spawnedDuringDispose: boolean;
  readonly workerSpawnedForRevoked: boolean;
  readonly leakedProxiedClients: number;
}

type Act =
  | { readonly op: "build" }
  | { readonly op: "revoke" }
  | { readonly op: "dispose" }
  | { readonly op: "burst5ThenRevoke" }
  | { readonly op: "burst5ThenDispose" }
  | { readonly op: "connectRacingDispose" };

type Reply =
  | { readonly op: "build"; readonly ok: boolean; readonly error?: string }
  | { readonly op: "revoke" }
  | { readonly op: "dispose" }
  | { readonly op: "burst5ThenRevoke" }
  | { readonly op: "burst5ThenDispose" }
  | { readonly op: "connectRacingDispose"; readonly leaked: number };

async function callExecute(target: { readonly url: string; readonly auth: string }, code: string): Promise<string> {
  try {
    const res = await fetch(target.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: target.auth },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "execute", arguments: { code } },
      }),
    });
    return await res.text().catch(() => "");
  } catch (err) {
    return `err:${err instanceof Error ? err.message : String(err)}`;
  }
}

const cmHost = host<App, Act, Reply, Snap>({
  open() {
    const cwd = process.cwd();
    const h = new CodeModeHost(
      cwd,
      { enabled: true, mcpAllow: ["fake"] },
      () => [["fake", { type: "local", enabled: true, command: [process.execPath, "-e", FAKE_MCP_INLINE] }]],
    );
    return {
      host: h,
      cwd,
      serverInfo: null,
      disposedFinished: false,
      spawnedDuringDispose: false,
      workerSpawnedForRevoked: false,
      leakedProxiedClients: 0,
    };
  },
  async act(app, a): Promise<Reply> {
    const h = app.host as any;
    if (a.op === "build") {
      try {
        const res = await app.host.buildMcpServer("s1", app.cwd);
        if (res) app.serverInfo = { url: res.url, auth: res.headers?.[0]?.value ?? "" };
        return { op: "build", ok: true };
      } catch (err) {
        return { op: "build", ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
    if (a.op === "revoke") {
      await app.host.revokeSession("s1");
      return { op: "revoke" };
    }
    if (a.op === "dispose") {
      await app.host.dispose();
      app.disposedFinished = true;
      return { op: "dispose" };
    }

    // Ensure session s1 is provisioned for burst / proxy scenarios.
    if (!app.serverInfo && !h.server.disposed) {
      try {
        const res = await app.host.buildMcpServer("s1", app.cwd);
        if (res) app.serverInfo = { url: res.url, auth: res.headers?.[0]?.value ?? "" };
      } catch {}
    }

    if (a.op === "burst5ThenRevoke") {
      if (!app.serverInfo || h.server.disposed) return { op: "burst5ThenRevoke" };
      const jobs = Array.from({ length: 5 }, (_, i) =>
        callExecute(app.serverInfo!, `await new Promise(r => setTimeout(r, 200)); return ${i};`),
      );
      await sleep(90);
      await app.host.revokeSession("s1");
      await sleep(30);
      if ((h.activeWorkers.get("s1")?.size ?? 0) > 0) {
        app.workerSpawnedForRevoked = true;
      }
      await Promise.allSettled(jobs);
      return { op: "burst5ThenRevoke" };
    }

    if (a.op === "burst5ThenDispose") {
      if (!app.serverInfo || h.server.disposed) return { op: "burst5ThenDispose" };
      const jobs = Array.from({ length: 5 }, (_, i) =>
        callExecute(app.serverInfo!, `await new Promise(r => setTimeout(r, 400)); return ${i};`),
      );
      await sleep(90);
      const dispPromise = app.host.dispose();
      const poll = setInterval(() => {
        let count = 0;
        for (const s of h.activeWorkers.values()) count += s.size;
        if (count > 0) app.spawnedDuringDispose = true;
      }, 5);
      await dispPromise;
      clearInterval(poll);
      app.disposedFinished = true;
      await Promise.allSettled(jobs);
      return { op: "burst5ThenDispose" };
    }

    // connectRacingDispose: an existing proxied client closes slowly while another stdio MCP connects
    if (h.server.disposed) return { op: "connectRacingDispose", leaked: h.proxiedClients.size };
    h.proxiedClients.set("existing", { close: () => sleep(150) });
    const connectP = h
      .getOrConnectProxiedClient({
        type: "stdio",
        name: "fake",
        command: process.execPath,
        args: ["-e", FAKE_MCP_INLINE],
      })
      .catch(() => {});
    await sleep(10);
    await app.host.dispose();
    app.disposedFinished = true;
    await connectP;
    app.leakedProxiedClients = h.proxiedClients.size;
    return { op: "connectRacingDispose", leaked: app.leakedProxiedClients };
  },
  observe(app): Snap {
    const h = app.host as any;
    let activeWorkerCount = 0;
    for (const set of h.activeWorkers.values()) activeWorkerCount += set.size;
    return {
      disposedFinished: app.disposedFinished,
      capCount: h.server.capabilities.size,
      activeWorkerCount,
      activeExecutions: Number(h.activeExecutions ?? 0),
      executionWaiters: Array.isArray(h.executionWaiters) ? h.executionWaiters.length : 0,
      proxiedClientCount: h.proxiedClients.size,
      spawnedDuringDispose: app.spawnedDuringDispose,
      workerSpawnedForRevoked: app.workerSpawnedForRevoked,
      leakedProxiedClients: app.leakedProxiedClients,
    };
  },
  async close(app) {
    const h = app.host as any;
    const leftoverClients = [...h.proxiedClients.values()];
    h.proxiedClients.clear();
    await Promise.allSettled(leftoverClients.map((c: any) => c.close?.()));
    const leftoverWorkers = [...h.activeWorkers.values()].flatMap((s: any) => [...s]);
    h.activeWorkers.clear();
    for (const w of leftoverWorkers) {
      try { w.kill("SIGKILL"); } catch {}
    }
    await app.host.dispose().catch(() => {});
  },
});

export default test<Act, Record<string, never>, { cmHost: typeof cmHost }>({
  id: "code-mode-host",
  maxSteps: 3,
  concurrency: 2,
  hosts: { cmHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.cmHost;
    if (snap.disposedFinished) {
      return [choice({ op: "build" }, 1), choice({ op: "revoke" }, 1)];
    }
    return [
      choice({ op: "build" }, 3),
      choice({ op: "revoke" }, 2),
      choice({ op: "dispose" }, 3),
      choice({ op: "burst5ThenRevoke" }, 1),
      choice({ op: "burst5ThenDispose" }, 1),
      choice({ op: "connectRacingDispose" }, 1),
    ];
  },
  act(w, a) {
    w.hosts.cmHost.send(a);
  },
  check(w) {
    const snap = w.snapshots.cmHost;
    assert(
      !snap.workerSpawnedForRevoked,
      "revoked-session-spawns-no-worker",
      "queued execution for revoked session s1 spawned a worker after revokeSession() resolved",
    );
    assert(
      !snap.spawnedDuringDispose,
      "no-worker-spawn-during-dispose",
      "queued execution waiter woke up and spawned a worker during CodeModeHost.dispose()",
    );
    assert(
      snap.leakedProxiedClients === 0,
      "dispose-leaks-no-proxied-mcp",
      `CodeModeHost.dispose() leaked ${snap.leakedProxiedClients} proxied stdio MCP client(s)`,
    );
    if (snap.disposedFinished) {
      assert(
        snap.capCount === 0,
        "disposed-no-capabilities",
        `disposed CodeModeHost still holds ${snap.capCount} capability entry(ies)`,
      );
      assert(
        snap.activeWorkerCount === 0,
        "disposed-no-workers",
        `disposed CodeModeHost still holds ${snap.activeWorkerCount} active worker(s)`,
      );
      assert(
        snap.proxiedClientCount === 0,
        "disposed-no-proxied-clients",
        `disposed CodeModeHost still holds ${snap.proxiedClientCount} proxied client(s)`,
      );
      assert(
        snap.activeExecutions === 0 && snap.executionWaiters === 0,
        "disposed-no-executions",
        `disposed CodeModeHost has activeExecutions=${snap.activeExecutions}, waiters=${snap.executionWaiters}`,
      );
    }
  },
});
