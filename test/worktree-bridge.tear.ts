import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizePathKey } from "../src/mcp-http.js";
import { WorktreeBridgeHost, type OpenCodeWorktreeHostContext } from "../src/worktree-bridge.js";

type SessionID = "s1" | "s2";
type CwdMode = "base" | "case" | "trailing" | "other";
type RemoveTarget = "recorded" | "unrecorded" | "cwd";
type PermissionMode = "allow" | "deny";
type MoveTarget = "valid" | "missing" | "file" | "sensitive";

type Action =
  | { readonly op: "buildServer"; readonly sid: SessionID; readonly cwdMode: CwdMode }
  | { readonly op: "list"; readonly sid: SessionID; readonly refresh: boolean }
  | { readonly op: "create"; readonly sid: SessionID; readonly name: "feat-a" | "feat-b" }
  | {
      readonly op: "remove";
      readonly sid: SessionID;
      readonly target: RemoveTarget;
      readonly force: boolean;
      readonly permission: PermissionMode;
      readonly fault: boolean;
    }
  | { readonly op: "sessionMove"; readonly sid: SessionID; readonly target: MoveTarget }
  | { readonly op: "revokeSession"; readonly sid: SessionID }
  | { readonly op: "dispose" };

interface ToolReply {
  readonly op: "list" | "create" | "remove" | "sessionMove";
  readonly sid: SessionID;
  readonly sessionActiveAtStart: boolean;
  readonly status: number | "err";
  readonly resultKind: "ok" | "toolError" | "rpcError" | "httpError" | "networkError" | "internalError";
  readonly text: string;
  readonly interruptedBy?: "revokeSession" | "dispose";
  readonly refreshDelta: number;
  readonly createDelta: number;
  readonly moveDelta: number;
  readonly permissionDelta: number;
  readonly removeDelta: number;
  readonly overlappedRemove: boolean;
}

type Reply =
  | {
      readonly op: "buildServer";
      readonly sid: SessionID;
      readonly ok: boolean;
      readonly disposedAtStart: boolean;
      readonly disposedAtEnd: boolean;
      readonly reused: boolean;
      readonly expectedReuse: boolean;
      readonly oldTokenStatus: number | "err" | null;
      readonly rotated: boolean;
    }
  | ToolReply
  | { readonly op: "revokeSession"; readonly sid: SessionID; readonly activeAfter: boolean }
  | {
      readonly op: "dispose";
      readonly clean: boolean;
      readonly activeSessions: number;
      readonly listening: boolean;
      readonly boundPort: number;
      readonly disposedFlag: boolean;
      readonly enabled: boolean;
    };

interface Gate {
  readonly kind: string;
  markEntered(): void;
  readonly enteredPromise: Promise<void>;
  release(): void;
  readonly releasePromise: Promise<void>;
}

function makeGate(kind: string): Gate {
  let markEntered!: () => void;
  let release!: () => void;
  const enteredPromise = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  const releasePromise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { kind, markEntered: () => markEntered(), enteredPromise, release: () => release(), releasePromise };
}

interface ListBarrier {
  wait(): Promise<void>;
}

interface App {
  readonly host: WorktreeBridgeHost;
  readonly root: string;
  readonly workspaceDir: string;
  readonly altCwd: string;
  readonly recordedAllowDir: string;
  readonly recordedDenyDir: string;
  readonly recordedFaultDir: string;
  readonly unrecordedDir: string;
  readonly moveValidDir: string;
  readonly moveFile: string;
  readonly sensitiveDir: string;
  readonly recorded: Map<string, string>;
  readonly lastServer: Map<SessionID, { readonly url: string; readonly token: string; readonly cwdKey: string; readonly tokenHash: Buffer }>;
  disposed: boolean;
  disposeFinished: boolean;
  disposeResult: { clean: boolean; activeSessions: number; listening: boolean; boundPort: number; disposedFlag: boolean; enabled: boolean } | null;
  createCalls: number;
  refreshCalls: number;
  moveCalls: number;
  invalidMoveCalls: number;
  permissionCalls: number;
  badPermissionCalls: number;
  removeCalls: number;
  duplicateRemoves: number;
  overlappedRemoves: number;
  deniedRemoveCalls: number;
  readonly removeCallsByDir: Map<string, number>;
  readonly activeRemoveCalls: Map<string, Set<{ overlapped: boolean }>>;
  gate: Gate | null;
  readonly stageGate: { readonly stage: "skills" | "permission"; readonly gate: Gate } | null;
  listBarrier: ListBarrier | null;
  unexpectedErrors: string[];
}

interface Snap {
  readonly disposed: boolean;
  readonly disposeFinished: boolean;
  readonly disposeClean: boolean;
  readonly enabled: boolean;
  readonly activeSessions: number;
  readonly activeS1: boolean;
  readonly activeS2: boolean;
  readonly everBuiltS1: boolean;
  readonly everBuiltS2: boolean;
  readonly recordedAllowAvailable: boolean;
  readonly recordedFaultAvailable: boolean;
  readonly duplicateRemoves: number;
  readonly createCalls: number;
  readonly validMoveCalls: number;
  readonly overlappedRemoves: number;
  readonly deniedPermissionCalls: number;
  readonly deniedRemoveCalls: number;
  readonly unrecordedRemoveCalls: number;
  readonly cwdRemoveCalls: number;
  readonly badPermissionCalls: number;
  readonly invalidMoveCalls: number;
  readonly unexpectedErrors: string;
}

const WORKSPACE_PREFIX = "tear-worktree-bridge-";

const worktreeHost = host<App, Action, Reply, Snap>({
  open() {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), WORKSPACE_PREFIX)));
    const workspaceDir = path.join(root, "workspace");
    const altCwd = path.join(root, "alt-cwd");
    const recordedAllowDir = path.join(root, "recorded-allow");
    const recordedDenyDir = path.join(root, "recorded-deny");
    const recordedFaultDir = path.join(root, "recorded-fault");
    const unrecordedDir = path.join(root, "unrecorded-wk");
    const moveValidDir = path.join(root, "move-valid");
    const moveFile = path.join(root, "move-file.txt");
    const sensitiveDir = path.join(root, ".ssh");
    for (const dir of [workspaceDir, altCwd, recordedAllowDir, recordedDenyDir, recordedFaultDir, unrecordedDir, moveValidDir, sensitiveDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(moveFile, "not a directory\n", "utf8");

    const app: App = {
      host: null as unknown as WorktreeBridgeHost,
      root,
      workspaceDir,
      altCwd,
      recordedAllowDir,
      recordedDenyDir,
      recordedFaultDir,
      unrecordedDir,
      moveValidDir,
      moveFile,
      sensitiveDir,
      recorded: new Map(
        [workspaceDir, recordedAllowDir, recordedDenyDir, recordedFaultDir].map((dir) => [normalizePathKey(dir), dir]),
      ),
      lastServer: new Map(),
      disposed: false,
      disposeFinished: false,
      disposeResult: null,
      createCalls: 0,
      refreshCalls: 0,
      moveCalls: 0,
      invalidMoveCalls: 0,
      permissionCalls: 0,
      badPermissionCalls: 0,
      removeCalls: 0,
      duplicateRemoves: 0,
      overlappedRemoves: 0,
      deniedRemoveCalls: 0,
      removeCallsByDir: new Map(),
      activeRemoveCalls: new Map(),
      gate: null,
      stageGate: null,
      listBarrier: null,
      unexpectedErrors: [],
    };

    const ctx: OpenCodeWorktreeHostContext = {
      projectID: "proj_worktree_tear",
      worktree: {
        list: async () => {
          if (app.gate && app.gate.kind === "list") {
            const gate = app.gate;
            gate.markEntered();
            await gate.releasePromise;
          }
          const barrier = app.listBarrier;
          if (barrier) {
            await barrier.wait();
          }
          return Array.from(app.recorded.values()).map((directory) => ({ directory }));
        },
        refresh: async () => {
          app.refreshCalls += 1;
        },
        create: async () => {
          app.createCalls += 1;
          if (app.gate && app.gate.kind === "create") {
            const gate = app.gate;
            gate.markEntered();
            await gate.releasePromise;
          }
          return { directory: path.join(root, "created-wt") };
        },
        remove: async (input: { directory: string; force: boolean }) => {
          app.removeCalls += 1;
          const key = normalizePathKey(input.directory);
          app.removeCallsByDir.set(key, (app.removeCallsByDir.get(key) ?? 0) + 1);
          if (app.gate && app.gate.kind === "remove") {
            const gate = app.gate;
            gate.markEntered();
            await gate.releasePromise;
          }
          const faultKey = normalizePathKey(recordedFaultDir);
          if (key === faultKey && !input.force) {
            throw Object.assign(new Error("WorktreeError"), {
              _tag: "WorktreeError",
              name: "WorktreeError",
              data: { message: "Worktree has uncommitted changes", forceRequired: true },
            });
          }
          const existing = app.recorded.get(key);
          if (!existing) {
            app.duplicateRemoves += 1;
            return;
          }
          app.recorded.delete(key);
        },
      },
      session: {
        move: async (input: { sessionID: string; directory: string; delivery: string }) => {
          app.moveCalls += 1;
          if (normalizePathKey(input.directory) !== normalizePathKey(moveValidDir)) {
            app.invalidMoveCalls += 1;
          }
          if (app.gate && app.gate.kind === "sessionMove") {
            const gate = app.gate;
            gate.markEntered();
            await gate.releasePromise;
          }
        },
      },
      permission: {
        assert: async (request: { action?: string; resources?: readonly string[]; save?: readonly string[] }) => {
          app.permissionCalls += 1;
          const resource = request.resources?.[0] ?? "";
          const key = normalizePathKey(resource);
          if (request.save !== undefined) {
            app.badPermissionCalls += 1;
          }
          if (request.action === "edit") {
            const allowedDirs = new Set([
              normalizePathKey(recordedAllowDir),
              normalizePathKey(recordedFaultDir),
              normalizePathKey(recordedDenyDir),
            ]);
            if (!allowedDirs.has(key)) {
              app.badPermissionCalls += 1;
            }
            if (key === normalizePathKey(recordedDenyDir)) {
              app.deniedRemoveCalls += 1;
              throw new Error("permission denied by test");
            }
          } else if (request.action === "external_directory") {
            if (key !== normalizePathKey(moveValidDir)) {
              app.badPermissionCalls += 1;
            }
          } else {
            app.badPermissionCalls += 1;
          }
        },
      },
    };
    app.host = new WorktreeBridgeHost(ctx, (sessionID) => (sessionID === "s1" ? "build" : "plan"));
    return app;
  },

  async act(app, action) {
    return runAction(app, action);
  },

  async round(app, actions) {
    if (actions.length <= 1) {
      return Promise.all(actions.map((action) => runAction(app, action)));
    }
    if (actions.some((action) => action.op === "buildServer")) {
      const replies: Reply[] = [];
      for (const action of actions) {
        replies.push(await runAction(app, action));
      }
      return replies;
    }
    if (actions.length === 2) {
      if (actions.every((action) => isConcurrentRemoveCandidate(app, action))) {
        const bothActive = actions.every((action) => action.op === "remove" && sessionActive(app, action.sid));
        if (bothActive) {
          app.listBarrier = makeListBarrier(2);
        }
        try {
          return await Promise.all(actions.map((action) => runAction(app, action)));
        } finally {
          app.listBarrier = null;
        }
      }
      const interruptIndex = actions.findIndex((action) => action.op === "revokeSession" || action.op === "dispose");
      if (interruptIndex >= 0) {
        const otherIndex = interruptIndex === 0 ? 1 : 0;
        const opAction = actions[otherIndex]!;
        const interruptAction = actions[interruptIndex]!;
        const affectsOp =
          interruptAction.op === "dispose" ||
          (interruptAction.op === "revokeSession" && opAction.op !== "revokeSession" && opAction.op !== "dispose" && interruptAction.sid === opAction.sid);
        if (affectsOp && opAction.op !== "revokeSession" && opAction.op !== "dispose") {
          const gateKind = gateKindForAction(app, opAction);
          if (gateKind && sessionActive(app, opAction.sid)) {
            const gate = makeGate(gateKind);
            app.gate = gate;
            const opPromise = runAction(app, opAction).then((reply) => ({
              ...reply,
              interruptedBy: interruptAction.op as "revokeSession" | "dispose",
            }));
            const opSettled = opPromise.then(() => false);
            const entered = await Promise.race([
              gate.enteredPromise.then(() => true),
              opSettled,
              new Promise<boolean>((resolve) => {
                const timer = setTimeout(() => resolve(false), 400);
                timer.unref?.();
              }),
            ]);
            let interruptReply: Reply;
            try {
              interruptReply = await runAction(app, interruptAction);
            } finally {
              if (app.gate === gate) app.gate = null;
              gate.release();
            }
            const opReply = await opPromise;
            const replies: Reply[] = [];
            replies[otherIndex] = opReply;
            replies[interruptIndex] = interruptReply;
            if (!entered) {
              app.unexpectedErrors.push(`gate ${gateKind} did not enter before interrupt ${interruptAction.op}`);
            }
            return replies;
          }
          const replies: Reply[] = [];
          for (const action of actions) {
            replies.push(await runAction(app, action));
          }
          return replies;
        }
      }
    }
    return Promise.all(actions.map((action) => runAction(app, action)));
  },

  observe(app): Snap {
    const internal = (app.host as any).server;
    const status = app.host.getStatusInfo();
    const caps: Map<string, unknown> = internal.capabilities;
    return {
      disposed: app.disposed,
      disposeFinished: app.disposeFinished,
      disposeClean: app.disposeResult?.clean ?? false,
      enabled: status.enabled,
      activeSessions: status.activeSessions,
      activeS1: caps.has("s1"),
      activeS2: caps.has("s2"),
      everBuiltS1: app.lastServer.has("s1"),
      everBuiltS2: app.lastServer.has("s2"),
      recordedAllowAvailable: app.recorded.has(normalizePathKey(app.recordedAllowDir)),
      recordedFaultAvailable: app.recorded.has(normalizePathKey(app.recordedFaultDir)),
      duplicateRemoves: app.duplicateRemoves,
      createCalls: app.createCalls,
      validMoveCalls: app.moveCalls,
      overlappedRemoves: app.overlappedRemoves,
      deniedPermissionCalls: app.deniedRemoveCalls,
      deniedRemoveCalls: app.removeCallsByDir.get(normalizePathKey(app.recordedDenyDir)) ?? 0,
      unrecordedRemoveCalls: app.removeCallsByDir.get(normalizePathKey(app.unrecordedDir)) ?? 0,
      cwdRemoveCalls: app.removeCallsByDir.get(normalizePathKey(app.workspaceDir)) ?? 0,
      badPermissionCalls: app.badPermissionCalls,
      invalidMoveCalls: app.invalidMoveCalls,
      unexpectedErrors: app.unexpectedErrors.join("; "),
    };
  },

  async close(app) {
    try {
      app.gate?.release();
      app.listBarrier = null;
      await app.host.dispose().catch(() => {});
    } finally {
      fs.rmSync(app.root, { recursive: true, force: true });
    }
  },
});

function makeListBarrier(expected: number): ListBarrier {
  let arrived = 0;
  let released = false;
  const waiters: Array<() => void> = [];
  const releaseAll = () => {
    if (released) return;
    released = true;
    for (const resolve of waiters.splice(0)) resolve();
  };
  return {
    wait() {
      if (released) return Promise.resolve();
      arrived += 1;
      if (arrived >= expected) {
        releaseAll();
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        waiters.push(resolve);
        const timer = setTimeout(() => {
          const index = waiters.indexOf(resolve);
          if (index >= 0) waiters.splice(index, 1);
          resolve();
        }, 150);
        timer.unref?.();
      });
    },
  };
}

function sessionActive(app: App, sid: SessionID): boolean {
  const internal = (app.host as any).server;
  if (internal.disposed) return false;
  const cap = internal.capabilities.get(sid);
  const target = app.lastServer.get(sid);
  return Boolean(cap && target && cap.token === target.token);
}

function cwdForMode(app: App, mode: CwdMode): string {
  if (mode === "base") return app.workspaceDir;
  if (mode === "other") return app.altCwd;
  if (mode === "trailing") return `${app.workspaceDir}${path.sep}`;
  const base = app.workspaceDir;
  if (process.platform !== "win32") return `${base}${path.sep}`;
  const upper = base.toUpperCase();
  return upper === base ? `${base}${path.sep}` : upper;
}

function targetDirectoryFor(app: App, action: Extract<Action, { op: "remove" }>): string {
  if (action.target === "unrecorded") return app.unrecordedDir;
  if (action.target === "cwd") return app.workspaceDir;
  if (action.permission === "deny") return app.recordedDenyDir;
  return action.fault ? app.recordedFaultDir : app.recordedAllowDir;
}

function isConcurrentRemoveCandidate(app: App, action: Action): boolean {
  return (
    action.op === "remove" &&
    action.target === "recorded" &&
    action.permission === "allow" &&
    !action.fault &&
    app.recorded.has(normalizePathKey(app.recordedAllowDir))
  );
}

function gateKindForAction(app: App, action: Action): string | null {
  if (action.op === "create") return "create";
  if (action.op === "list") return "list";
  if (action.op === "remove") {
    if (action.target === "recorded" && action.permission === "allow") {
      return app.recorded.has(normalizePathKey(targetDirectoryFor(app, action))) ? "remove" : "list";
    }
    return "list";
  }
  if (action.op === "sessionMove") return action.target === "valid" ? "sessionMove" : null;
  return null;
}

function normalizeTmpText(app: App, text: string): string {
  let out = text.split(app.root).join("<TMP_ROOT>");
  const forwardRoot = app.root.replace(/\\/g, "/");
  if (forwardRoot !== app.root) out = out.split(forwardRoot).join("<TMP_ROOT>");
  return out.replace(/tear-worktree-bridge-[A-Za-z0-9_-]+/g, "tear-worktree-bridge-TMP");
}

async function rawToolCall(
  app: App,
  sid: SessionID,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ status: number | "err"; resultKind: ToolReply["resultKind"]; text: string }> {
  const target = app.lastServer.get(sid);
  if (!target) return { status: "err", resultKind: "networkError", text: "no server built for session" };
  try {
    const response = await fetch(target.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${target.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: toolName, arguments: args } }),
      signal: AbortSignal.timeout(4000),
    });
    const raw = await response.text().catch(() => "");
    if (response.status !== 200) return { status: response.status, resultKind: "httpError", text: normalizeTmpText(app, raw) };
    let parsed: any;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { status: response.status, resultKind: "httpError", text: normalizeTmpText(app, raw) };
    }
    if (parsed?.error) {
      return {
        status: response.status,
        resultKind: "rpcError",
        text: normalizeTmpText(app, String(parsed.error.message ?? JSON.stringify(parsed.error))),
      };
    }
    const result = parsed?.result;
    if (result && typeof result === "object" && Array.isArray(result.content)) {
      const text = normalizeTmpText(
        app,
        result.content.map((part: any) => (typeof part?.text === "string" ? part.text : "")).join("\n"),
      );
      return { status: response.status, resultKind: result.isError === true ? "toolError" : "ok", text };
    }
    return { status: response.status, resultKind: "httpError", text: raw };
  } catch {
    return { status: "err", resultKind: "networkError", text: "network-error" };
  }
}

async function checkOldTokenStatus(app: App, target: { url: string; token: string }): Promise<number | "err"> {
  try {
    const response = await fetch(target.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${target.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      signal: AbortSignal.timeout(4000),
    });
    await response.text().catch(() => "");
    return response.status;
  } catch {
    return "err";
  }
}

async function runAction(app: App, action: Action): Promise<Reply> {
  if (action.op === "buildServer") {
    const disposedAtStart = app.disposed;
    const internal = (app.host as any).server;
    const activeBefore = Boolean(!internal.disposed && internal.capabilities.has(action.sid));
    const cwd = cwdForMode(app, action.cwdMode);
    const normalizedCwdKey = normalizePathKey(cwd);
    const previous = app.lastServer.get(action.sid);
    const expectedReuse = Boolean(previous && activeBefore && normalizePathKey(previous.cwdKey) === normalizedCwdKey);
    let server;
    try {
      server = await app.host.buildMcpServer(action.sid, cwd);
    } catch (error) {
      app.unexpectedErrors.push(`build threw: ${error instanceof Error ? error.message : String(error)}`);
      return {
        op: "buildServer",
        sid: action.sid,
        ok: false,
        disposedAtStart,
        disposedAtEnd: app.disposed || Boolean(internal.disposed),
        reused: false,
        expectedReuse,
        oldTokenStatus: null,
        rotated: false,
      };
    }
    const disposedAtEnd = app.disposed || Boolean((app.host as any).server.disposed);
    if (!server) {
      return {
        op: "buildServer",
        sid: action.sid,
        ok: false,
        disposedAtStart,
        disposedAtEnd,
        reused: false,
        expectedReuse,
        oldTokenStatus: null,
        rotated: false,
      };
    }
    const token = server.headers?.[0]?.value?.replace(/^Bearer /, "") ?? "";
    const reused = Boolean(previous && previous.token === token);
    let oldTokenStatus: number | "err" | null = null;
    if (previous && !reused) {
      oldTokenStatus = await checkOldTokenStatus(app, previous);
    }
    const cap = (app.host as any).server.capabilities.get(action.sid);
    app.lastServer.set(action.sid, {
      url: server.url,
      token,
      cwdKey: path.resolve(cwd),
      tokenHash: cap?.tokenHash ?? Buffer.alloc(0),
    });
    return {
      op: "buildServer",
      sid: action.sid,
      ok: true,
      disposedAtStart,
      disposedAtEnd,
      reused,
      expectedReuse,
      oldTokenStatus,
      rotated: Boolean(previous && previous.token !== token),
    };
  }

  if (action.op === "revokeSession") {
    await app.host.revokeSession(action.sid);
    const caps: Map<string, unknown> = (app.host as any).server.capabilities;
    return { op: "revokeSession", sid: action.sid, activeAfter: caps.has(action.sid) };
  }

  if (action.op === "dispose") {
    app.disposed = true;
    await app.host.dispose();
    const internal = (app.host as any).server;
    const status = app.host.getStatusInfo();
    const listening = Boolean(internal.server?.listening);
    const boundPort = Number(internal.boundPort ?? 0);
    const disposedFlag = Boolean(internal.disposed);
    const clean = !listening && boundPort === 0 && disposedFlag;
    app.disposeFinished = true;
    app.disposeResult = {
      clean,
      activeSessions: status.activeSessions,
      listening,
      boundPort,
      disposedFlag,
      enabled: status.enabled,
    };
    return { op: "dispose", ...app.disposeResult };
  }

  const sessionActiveAtStart = sessionActive(app, action.sid);
  const before = {
    refresh: app.refreshCalls,
    create: app.createCalls,
    move: app.moveCalls,
    permission: app.permissionCalls,
    remove: app.removeCalls,
  };
  let toolName: string;
  let args: Record<string, unknown>;
  if (action.op === "list") {
    toolName = "worktree_list";
    args = { refresh: action.refresh };
  } else if (action.op === "create") {
    toolName = "worktree_create";
    args = { name: action.name };
  } else if (action.op === "remove") {
    toolName = "worktree_remove";
    args = { directory: targetDirectoryFor(app, action), force: action.force };
  } else {
    toolName = "session_move";
    const directory =
      action.target === "valid"
        ? app.moveValidDir
        : action.target === "missing"
          ? path.join(app.root, "missing-destination")
          : action.target === "file"
            ? app.moveFile
            : app.sensitiveDir;
    args = { directory };
  }
  let removeOverlap: { readonly key: string; readonly entry: { overlapped: boolean } } | undefined;
  if (action.op === "remove") {
    const key = normalizePathKey(targetDirectoryFor(app, action));
    const entry = { overlapped: false };
    const active = app.activeRemoveCalls.get(key) ?? new Set<{ overlapped: boolean }>();
    for (const peer of active) {
      peer.overlapped = true;
      entry.overlapped = true;
    }
    active.add(entry);
    app.activeRemoveCalls.set(key, active);
    removeOverlap = { key, entry };
  }
  let result: Awaited<ReturnType<typeof rawToolCall>>;
  try {
    result = await rawToolCall(app, action.sid, toolName, args);
  } finally {
    if (removeOverlap) {
      if (removeOverlap.entry.overlapped) app.overlappedRemoves += 1;
      const active = app.activeRemoveCalls.get(removeOverlap.key);
      active?.delete(removeOverlap.entry);
      if (active && active.size === 0) app.activeRemoveCalls.delete(removeOverlap.key);
    }
  }
  return {
    op: action.op,
    sid: action.sid,
    sessionActiveAtStart,
    status: result.status,
    resultKind: result.resultKind,
    text: normalizeTmpText(app, result.text),
    refreshDelta: app.refreshCalls - before.refresh,
    createDelta: app.createCalls - before.create,
    moveDelta: app.moveCalls - before.move,
    permissionDelta: app.permissionCalls - before.permission,
    removeDelta: app.removeCalls - before.remove,
    overlappedRemove: removeOverlap?.entry.overlapped === true,
  };
}

function parseJsonText(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export default test<Action, Record<string, never>, { worktree: typeof worktreeHost }>({
  id: "worktree-bridge",
  maxSteps: 12,
  concurrency: 2,
  cover: {
    create: 5,
    "session-move": 5,
    "concurrent-remove": 5,
    "denied-remove": 5,
  },
  hosts: { worktree: worktreeHost },
  state: () => ({}),
  choices(w): Choice<Action>[] {
    const snap = w.snapshots.worktree;
    const opts: Choice<Action>[] = [
      choice({ op: "buildServer", sid: "s1", cwdMode: "base" }, 4),
      choice({ op: "buildServer", sid: "s1", cwdMode: "trailing" }, 2),
      choice({ op: "buildServer", sid: "s1", cwdMode: "case" }, 2),
      choice({ op: "buildServer", sid: "s2", cwdMode: "base" }, 2),
      choice({ op: "buildServer", sid: "s2", cwdMode: "other" }, 1),
      choice({ op: "revokeSession", sid: "s1" }, 3),
      choice({ op: "revokeSession", sid: "s2" }, 2),
      choice({ op: "dispose" }, 2),
    ];
    if (snap.everBuiltS1 || snap.everBuiltS2) {
      const sessions: SessionID[] = [];
      if (snap.everBuiltS1) sessions.push("s1");
      if (snap.everBuiltS2) sessions.push("s2");
      for (const sid of sessions) {
        opts.push(choice({ op: "list", sid, refresh: false }, 1));
        opts.push(choice({ op: "list", sid, refresh: true }, sid === "s1" ? 2 : 1));
        if (sid === "s1") {
          opts.push(choice({ op: "create", sid, name: "feat-a" }, 2));
          opts.push(choice({ op: "create", sid, name: "feat-b" }, 1));
          opts.push(choice({ op: "remove", sid, target: "unrecorded", force: false, permission: "allow", fault: false }, 2));
          opts.push(choice({ op: "remove", sid, target: "cwd", force: false, permission: "allow", fault: false }, 2));
          opts.push(
            choice({ op: "remove", sid, target: "recorded", force: false, permission: "deny", fault: false }, 2),
          );
          opts.push(
            choice({ op: "remove", sid, target: "recorded", force: true, permission: "deny", fault: false }, 1),
          );
          if (snap.recordedAllowAvailable) {
            opts.push(
              choice({ op: "remove", sid, target: "recorded", force: false, permission: "allow", fault: false }, 5),
            );
            opts.push(
              choice({ op: "remove", sid, target: "recorded", force: true, permission: "allow", fault: false }, 1),
            );
          }
          if (snap.recordedFaultAvailable) {
            opts.push(
              choice({ op: "remove", sid, target: "recorded", force: false, permission: "allow", fault: true }, 3),
            );
            opts.push(
              choice({ op: "remove", sid, target: "recorded", force: true, permission: "allow", fault: true }, 2),
            );
          }
          opts.push(choice({ op: "sessionMove", sid, target: "valid" }, 3));
          opts.push(choice({ op: "sessionMove", sid, target: "missing" }, 1));
          opts.push(choice({ op: "sessionMove", sid, target: "file" }, 1));
          opts.push(choice({ op: "sessionMove", sid, target: "sensitive" }, 1));
        }
      }
    }
    return opts;
  },
  act(w, action) {
    w.hosts.worktree.send(action);
  },
  reply(_w, sent, rawReply) {
    const action = sent.action;
    const reply = rawReply as Reply;
    assert(reply.op === action.op, "reply-op-matches-action", `sent ${action.op} but got reply ${reply.op}`);
    if (action.op === "buildServer" && reply.op === "buildServer") {
      if (reply.disposedAtStart) {
        assert(!reply.ok, "build-after-dispose-returns-undefined", `build after dispose succeeded: ${JSON.stringify(reply)}`);
      }
      if (!reply.ok) {
        assert(reply.disposedAtEnd, "build-undefined-only-when-disposed", `build failed while enabled: ${JSON.stringify(reply)}`);
      }
      if (reply.ok) {
        assert(
          reply.reused === reply.expectedReuse,
          "build-reuses-token-per-normalized-cwd",
          `sid=${action.sid} cwd=${action.cwdMode} reused=${reply.reused} expected=${reply.expectedReuse}`,
        );
        if (reply.rotated) {
          assert(
            reply.oldTokenStatus === 401,
            "build-rotation-invalidates-old-token",
            `old token status ${reply.oldTokenStatus} for sid=${action.sid} cwd=${action.cwdMode}`,
          );
        }
      }
    }
    if (action.op === "revokeSession" && reply.op === "revokeSession") {
      assert(!reply.activeAfter, "revoke-removes-capability", `session ${action.sid} still active after revoke`);
    }
    if (
      (action.op === "list" || action.op === "create" || action.op === "remove" || action.op === "sessionMove") &&
      reply.op !== "buildServer" &&
      reply.op !== "revokeSession" &&
      reply.op !== "dispose"
    ) {
      const toolReply = reply as ToolReply;
      if (!toolReply.sessionActiveAtStart || toolReply.interruptedBy) {
        assert(
          toolReply.resultKind !== "ok",
          "revoked-or-disposed-capability-rejects-call",
          `${action.op} ${JSON.stringify(action)} succeeded after ${toolReply.interruptedBy ?? "revocation/disposal"}: ${toolReply.text}`,
        );
        return;
      }
      if (toolReply.resultKind === "httpError" && toolReply.status === 401) {
        assert(
          toolReply.text.includes("Unauthorized"),
          "rotated-token-rejects-in-flight-call",
          `unexpected 401 body: ${toolReply.text}`,
        );
        return;
      }
      if (action.op === "list") {
        assert(toolReply.resultKind === "ok", "worktree-list-active-success", `list failed: ${toolReply.resultKind} ${toolReply.text}`);
        const payload = parseJsonText(toolReply.text);
        assert(Array.isArray(payload?.worktrees), "worktree-list-returns-worktrees-array", `unexpected payload: ${toolReply.text}`);
        const directories = (payload.worktrees as any[]).map((entry) => entry?.directory);
        assert(
          directories.every((directory) => typeof directory === "string" && directory.length > 0),
          "worktree-list-entries-have-directories",
          `list entries missing directories: ${toolReply.text}`,
        );
        assert(new Set(directories).size === directories.length, "worktree-list-entries-unique", `duplicate directories in list: ${toolReply.text}`);
        if (action.refresh) {
          assert(toolReply.refreshDelta >= 1, "worktree-list-refresh-requested", `refresh list recorded refreshDelta=${toolReply.refreshDelta}`);
        }
      }
      if (action.op === "create") {
        assert(toolReply.resultKind === "ok", "worktree-create-success", `create failed: ${toolReply.resultKind} ${toolReply.text}`);
        const payload = parseJsonText(toolReply.text);
        assert(typeof payload?.directory === "string" && payload.directory.length > 0, "worktree-create-returns-directory", toolReply.text);
        assert(
          typeof payload?.directory === "string" && payload.directory.endsWith("created-wt"),
          "worktree-create-returns-created-directory",
          `unexpected created directory: ${toolReply.text}`,
        );
        assert(toolReply.createDelta >= 1, "worktree-create-recorded", `create recorded createDelta=${toolReply.createDelta}`);
      }
      if (action.op === "sessionMove") {
        if (action.target === "valid") {
          assert(
            toolReply.resultKind === "ok",
            "session-move-valid-success",
            `valid move failed: ${toolReply.resultKind} ${toolReply.text}`,
          );
          assert(toolReply.moveDelta >= 1, "session-move-recorded", `valid move recorded moveDelta=${toolReply.moveDelta}`);
          const payload = parseJsonText(toolReply.text);
          assert(payload?.sessionID === action.sid, "session-move-scoped-to-session", toolReply.text);
          assert(payload?.applied === "after_turn", "session-move-queued-after-turn", toolReply.text);
          assert(
            typeof payload?.note === "string" && payload.note.includes("queued"),
            "session-move-returns-queue-note",
            toolReply.text,
          );
        } else {
          assert(
            toolReply.resultKind === "toolError",
            "session-move-invalid-rejected",
            `invalid move ${action.target} not rejected: ${toolReply.resultKind} ${toolReply.text}`,
          );
          const expectedFragment =
            action.target === "missing"
              ? "does not exist"
              : action.target === "file"
                ? "is not a directory"
                : "Refused sensitive destination";
          assert(
            toolReply.text.includes(expectedFragment),
            "session-move-invalid-error-message",
            `expected ${expectedFragment} in ${toolReply.text}`,
          );
        }
      }
      if (action.op === "remove") {
        if (
          toolReply.resultKind === "toolError" &&
          toolReply.overlappedRemove === true &&
          toolReply.text.startsWith('Worktree "') &&
          toolReply.text.endsWith('" is already being removed.')
        ) {
          return;
        }
        if (action.target === "unrecorded") {
          assert(toolReply.resultKind === "toolError", "worktree-remove-unrecorded-rejected", toolReply.text);
          assert(
            toolReply.text.includes("not a recorded OpenCode worktree"),
            "worktree-remove-unrecorded-message",
            toolReply.text,
          );
        } else if (action.target === "cwd") {
          assert(toolReply.resultKind === "toolError", "worktree-remove-cwd-rejected", toolReply.text);
          assert(
            toolReply.text.includes("session_move") && toolReply.text.includes("works inside it"),
            "worktree-remove-cwd-message",
            toolReply.text,
          );
        } else if (action.permission === "deny") {
          assert(toolReply.resultKind === "toolError", "worktree-remove-denied-rejected", toolReply.text);
          assert(toolReply.text.includes("was not approved"), "worktree-remove-denied-message", toolReply.text);
          assert(toolReply.permissionDelta >= 1, "worktree-remove-denied-requested-permission", `denied remove recorded permissionDelta=${toolReply.permissionDelta}`);
        } else if (action.fault && !action.force) {
          assert(toolReply.resultKind === "toolError", "worktree-remove-force-required-rejected", toolReply.text);
          assert(
            toolReply.text.includes("forceRequired: true") && toolReply.text.includes("force: true"),
            "worktree-remove-force-required-message",
            toolReply.text,
          );
          assert(toolReply.removeDelta >= 1, "worktree-remove-force-required-attempted-remove", `force-required remove recorded removeDelta=${toolReply.removeDelta}`);
          assert(toolReply.permissionDelta >= 1, "worktree-remove-force-required-requested-permission", `force-required remove recorded permissionDelta=${toolReply.permissionDelta}`);
        } else {
          assert(toolReply.resultKind === "ok", "worktree-remove-allowed-success", `remove failed: ${toolReply.resultKind} ${toolReply.text}`);
          const payload = parseJsonText(toolReply.text);
          assert(payload?.removed === true, "worktree-remove-returns-removed", toolReply.text);
          assert(payload?.force === action.force, "worktree-remove-echoes-force", toolReply.text);
          assert(toolReply.removeDelta >= 1, "worktree-remove-recorded", `allowed remove recorded removeDelta=${toolReply.removeDelta}`);
          assert(toolReply.permissionDelta >= 1, "worktree-remove-requested-permission", `allowed remove recorded permissionDelta=${toolReply.permissionDelta}`);
        }
      }
    }
  },
  check(w) {
    const snap = w.snapshots.worktree;
    if (snap.createCalls > 0) w.collect("create");
    if (snap.validMoveCalls > 0) w.collect("session-move");
    if (snap.overlappedRemoves > 0) w.collect("concurrent-remove");
    if (snap.deniedPermissionCalls > 0) w.collect("denied-remove");
    assert(snap.unexpectedErrors === "", "host-coordination-no-unexpected-errors", snap.unexpectedErrors);
    assert(
      snap.deniedRemoveCalls === 0,
      "denied-permission-never-removes",
      `denied worktree was removed ${snap.deniedRemoveCalls} time(s)`,
    );
    assert(
      snap.unrecordedRemoveCalls === 0,
      "unrecorded-remove-never-mutates",
      `unrecorded worktree remove called ${snap.unrecordedRemoveCalls} time(s)`,
    );
    assert(
      snap.cwdRemoveCalls === 0,
      "cwd-remove-never-mutates",
      `current-directory worktree remove called ${snap.cwdRemoveCalls} time(s)`,
    );
    assert(
      snap.badPermissionCalls === 0,
      "permission-only-requested-for-valid-targets",
      `unexpected permission request ${snap.badPermissionCalls} time(s)`,
    );
    assert(
      snap.invalidMoveCalls === 0,
      "invalid-session-move-never-invokes-move",
      `session move called ${snap.invalidMoveCalls} time(s) for invalid targets`,
    );
    assert(
      snap.duplicateRemoves === 0,
      "concurrent-remove-does-not-duplicate-host-remove",
      `host worktree.remove called again for already-removed worktree ${snap.duplicateRemoves} time(s)`,
    );
    if (snap.disposeFinished) {
      assert(snap.disposeClean, "dispose-closes-server-cleanly", "dispose result was not clean");
      assert(snap.enabled === false, "dispose-disables-host", "host status still enabled after dispose");
      assert(
        snap.activeSessions === 0 && !snap.activeS1 && !snap.activeS2,
        "dispose-leaks-zero-active-sessions",
        `activeSessions=${snap.activeSessions} activeS1=${snap.activeS1} activeS2=${snap.activeS2}`,
      );
    }
    if (snap.disposed) {
      assert(
        snap.activeSessions === 0 && !snap.activeS1 && !snap.activeS2,
        "disposed-host-holds-no-capabilities",
        `activeSessions=${snap.activeSessions}`,
      );
    }
  },
});