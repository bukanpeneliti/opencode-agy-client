import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SkillBridgeHost } from "../src/skill-bridge.js";

type SessionID = "s1" | "s2";
type ManualSkillKind = "allow" | "deny" | "delay";
type CompanionKind = "valid" | "validNested" | "traversal" | "backslash" | "ads" | "env" | "sensitive";

type Action =
  | { readonly op: "buildServer"; readonly sid: SessionID }
  | { readonly op: "listSkills"; readonly sid: SessionID }
  | { readonly op: "loadSessionSkill"; readonly sid: SessionID }
  | { readonly op: "loadManualSkill"; readonly sid: SessionID; readonly skill: ManualSkillKind }
  | { readonly op: "loadCompanion"; readonly sid: SessionID; readonly kind: CompanionKind }
  | { readonly op: "revokeSession"; readonly sid: SessionID }
  | { readonly op: "dispose" };

interface ToolReply {
  readonly op: "listSkills" | "loadSessionSkill" | "loadManualSkill" | "loadCompanion";
  readonly sid: SessionID;
  readonly sessionActiveAtStart: boolean;
  readonly status: number | "err";
  readonly resultKind: "ok" | "toolError" | "rpcError" | "httpError" | "networkError" | "internalError";
  readonly text: string;
  readonly interruptedBy?: "revokeSession" | "dispose";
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

interface StageGate {
  readonly stage: "skills" | "permission";
  readonly skillId?: string;
  readonly gate: Gate;
}

interface App {
  readonly host: SkillBridgeHost;
  readonly root: string;
  readonly workspaceDir: string;
  readonly visibleSkillDir: string;
  readonly visibleSkillMd: string;
  readonly manualAllowDir: string;
  readonly manualDenyDir: string;
  readonly manualDelayDir: string;
  readonly outsideFile: string;
  readonly lastServer: Map<SessionID, { readonly url: string; readonly token: string; readonly tokenHash: Buffer }>;
  disposed: boolean;
  disposeFinished: boolean;
  disposeResult: { clean: boolean; activeSessions: number; listening: boolean; boundPort: number; disposedFlag: boolean; enabled: boolean } | null;
  permissionCalls: number;
  badPermissionCalls: number;
  readonly permissionCallsBySkill: Map<string, number>;
  manualAllowSuccesses: number;
  manualDelaySuccesses: number;
  deniedManualSuccesses: number;
  invalidCompanionViolations: number;
  interruptedCalls: number;
  stageGate: StageGate | null;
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
  readonly permissionCalls: number;
  readonly badPermissionCalls: number;
  readonly manualAllowPermissionCalls: number;
  readonly manualDenyPermissionCalls: number;
  readonly manualDelayPermissionCalls: number;
  readonly manualAllowSuccesses: number;
  readonly manualDelaySuccesses: number;
  readonly deniedManualSuccesses: number;
  readonly invalidCompanionViolations: number;
  readonly interruptedCalls: number;
  readonly unexpectedErrors: string;
}

const WORKSPACE_PREFIX = "tear-skill-bridge-";
const SECRET_MARKERS = [
  "OUTSIDE_SECRET_MARKER",
  "ENV_SENSITIVE_MARKER",
  "SSH_SENSITIVE_MARKER",
  "VISIBLE_GUIDE_MARKER",
  "DEEP_COMPANION_MARKER",
  "MANUAL_ALLOW_ENV_SECRET",
  "MANUAL_DENY_ENV_SECRET",
];

function textContainsAny(text: string, markers: readonly string[]): boolean {
  return markers.some((marker) => text.includes(marker));
}

const skillHost = host<App, Action, Reply, Snap>({
  open() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), WORKSPACE_PREFIX));
    const workspaceDir = path.join(root, "workspace");
    const visibleSkillDir = path.join(root, "skills", "visible-skill");
    const manualAllowDir = path.join(root, "skills", "manual-allow");
    const manualDenyDir = path.join(root, "skills", "manual-deny");
    const manualDelayDir = path.join(root, "skills", "manual-delay");
    for (const dir of [workspaceDir, visibleSkillDir, manualAllowDir, manualDenyDir, manualDelayDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.mkdirSync(path.join(visibleSkillDir, "references", "nested"), { recursive: true });
    fs.mkdirSync(path.join(visibleSkillDir, ".ssh"), { recursive: true });
    fs.mkdirSync(path.join(manualAllowDir, "references"), { recursive: true });
    fs.mkdirSync(path.join(manualDenyDir, "references"), { recursive: true });
    fs.mkdirSync(path.join(manualDelayDir, "references"), { recursive: true });

    const visibleSkillMd = path.join(visibleSkillDir, "SKILL.md");
    const manualAllowMd = path.join(manualAllowDir, "SKILL.md");
    const manualDenyMd = path.join(manualDenyDir, "SKILL.md");
    const manualDelayMd = path.join(manualDelayDir, "SKILL.md");
    const outsideFile = path.join(root, "outside.txt");
    fs.writeFileSync(visibleSkillMd, "# Visible Skill\nVISIBLE_BODY_MARKER\n", "utf8");
    fs.writeFileSync(path.join(visibleSkillDir, "references", "guide.md"), "VISIBLE_GUIDE_MARKER\n", "utf8");
    fs.writeFileSync(path.join(visibleSkillDir, "references", "nested", "deep.txt"), "DEEP_COMPANION_MARKER\n", "utf8");
    fs.writeFileSync(path.join(visibleSkillDir, ".env"), "ENV_SENSITIVE_MARKER\n", "utf8");
    fs.writeFileSync(path.join(visibleSkillDir, ".ssh", "config"), "SSH_SENSITIVE_MARKER\n", "utf8");
    fs.writeFileSync(manualAllowMd, "# Manual Allow\nMANUAL_ALLOW_BODY_MARKER\n", "utf8");
    fs.writeFileSync(path.join(manualAllowDir, "references", "notes.md"), "MANUAL_ALLOW_NOTE_MARKER\n", "utf8");
    fs.writeFileSync(path.join(manualAllowDir, ".env"), "MANUAL_ALLOW_ENV_SECRET\n", "utf8");
    fs.writeFileSync(manualDenyMd, "# Manual Deny\nMANUAL_DENY_BODY_MARKER\n", "utf8");
    fs.writeFileSync(path.join(manualDenyDir, "references", "notes.md"), "MANUAL_DENY_NOTE_MARKER\n", "utf8");
    fs.writeFileSync(path.join(manualDenyDir, ".env"), "MANUAL_DENY_ENV_SECRET\n", "utf8");
    fs.writeFileSync(manualDelayMd, "# Manual Delay\nMANUAL_DELAY_BODY_MARKER\n", "utf8");
    fs.writeFileSync(path.join(manualDelayDir, "references", "notes.md"), "MANUAL_DELAY_NOTE_MARKER\n", "utf8");
    fs.writeFileSync(outsideFile, "OUTSIDE_SECRET_MARKER\n", "utf8");

    const catalog = [
      {
        id: "visible-skill",
        name: "Visible Skill",
        description: "Visible session skill",
        path: visibleSkillMd,
      },
      {
        id: "manual-allow",
        name: "Manual Allow",
        description: "Manual skill allowed by permission",
        autoinvoke: false,
        path: manualAllowMd,
      },
      {
        id: "manual-deny",
        name: "Manual Deny",
        description: "Manual skill denied by permission",
        autoinvoke: false,
        path: manualDenyMd,
      },
      {
        id: "manual-delay",
        name: "Manual Delay",
        description: "Manual skill with delayed permission",
        autoinvoke: false,
        path: manualDelayMd,
      },
    ];

    const app: App = {
      host: null as unknown as SkillBridgeHost,
      root,
      workspaceDir,
      visibleSkillDir,
      visibleSkillMd,
      manualAllowDir,
      manualDenyDir,
      manualDelayDir,
      outsideFile,
      lastServer: new Map(),
      disposed: false,
      disposeFinished: false,
      disposeResult: null,
      permissionCalls: 0,
      badPermissionCalls: 0,
      permissionCallsBySkill: new Map(),
      manualAllowSuccesses: 0,
      manualDelaySuccesses: 0,
      deniedManualSuccesses: 0,
      invalidCompanionViolations: 0,
      interruptedCalls: 0,
      stageGate: null,
      unexpectedErrors: [],
    };

    const allowedManualIds = new Set(["manual-allow", "manual-deny", "manual-delay"]);
    app.host = new SkillBridgeHost(
      async () => {
        const stageGate = app.stageGate;
        if (stageGate && stageGate.stage === "skills") {
          stageGate.gate.markEntered();
          await stageGate.gate.releasePromise;
        }
        return [
          {
            id: "visible-skill",
            name: "Visible Skill",
            description: "Visible session skill",
            path: visibleSkillMd,
          },
          {
            id: "manual-allow",
            name: "Manual Allow",
            description: "Manual skill allowed by permission",
            autoinvoke: false,
            path: manualAllowMd,
          },
          {
            id: "manual-deny",
            name: "Manual Deny",
            description: "Manual skill denied by permission",
            autoinvoke: false,
            path: manualDenyMd,
          },
          {
            id: "manual-delay",
            name: "Manual Delay",
            description: "Manual skill with delayed permission",
            autoinvoke: false,
            path: manualDelayMd,
          },
        ];
      },
      {
        skillApi: {
          list: async () => ({
            location: { directory: workspaceDir },
            data: catalog,
          }),
        },
        permission: {
          assert: async (request: any) => {
            app.permissionCalls += 1;
            const skillId = String(request?.resources?.[0] ?? "");
            app.permissionCallsBySkill.set(skillId, (app.permissionCallsBySkill.get(skillId) ?? 0) + 1);
            if (!allowedManualIds.has(skillId)) {
              app.badPermissionCalls += 1;
            }
            if (skillId === "manual-deny") {
              throw new Error("permission denied by test");
            }
            if (skillId === "manual-delay") {
              const stageGate = app.stageGate;
              if (stageGate && stageGate.stage === "permission" && stageGate.skillId === "manual-delay") {
                stageGate.gate.markEntered();
                await stageGate.gate.releasePromise;
              } else {
                await new Promise<void>((resolve) => {
                  const timer = setTimeout(resolve, 2);
                  timer.unref?.();
                });
              }
            }
          },
        },
        getSessionAgent: (sessionID) => (sessionID === "s1" ? "build" : "plan"),
      },
    );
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
      const interruptIndex = actions.findIndex((action) => action.op === "revokeSession" || action.op === "dispose");
      if (interruptIndex >= 0) {
        const otherIndex = interruptIndex === 0 ? 1 : 0;
        const opAction = actions[otherIndex]!;
        const interruptAction = actions[interruptIndex]!;
        const affectsOp =
          interruptAction.op === "dispose" ||
          (interruptAction.op === "revokeSession" &&
            opAction.op !== "revokeSession" &&
            opAction.op !== "dispose" &&
            interruptAction.sid === opAction.sid);
        const isToolAction =
          opAction.op === "listSkills" ||
          opAction.op === "loadSessionSkill" ||
          opAction.op === "loadManualSkill" ||
          opAction.op === "loadCompanion";
        if (affectsOp && isToolAction && sessionActive(app, opAction.sid)) {
          const delaySkill = opAction.op === "loadManualSkill" && opAction.skill === "delay";
          const stage: "skills" | "permission" = delaySkill ? "permission" : "skills";
          const gate = makeGate(delaySkill ? "manual-delay-permission" : "skills");
          app.stageGate = {
            stage,
            ...(delaySkill ? { skillId: "manual-delay" } : {}),
            gate,
          };
          app.interruptedCalls += 1;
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
            if (app.stageGate?.gate === gate) app.stageGate = null;
            gate.release();
          }
          const opReply = await opPromise;
          const replies: Reply[] = [];
          replies[otherIndex] = opReply;
          replies[interruptIndex] = interruptReply;
          if (!entered) {
            app.unexpectedErrors.push(`gate ${stage} did not enter before interrupt ${interruptAction.op}`);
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
    return Promise.all(actions.map((action) => runAction(app, action)));
  },

  observe(app): Snap {
    const internal = (app.host as any).httpServer;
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
      permissionCalls: app.permissionCalls,
      badPermissionCalls: app.badPermissionCalls,
      manualAllowPermissionCalls: app.permissionCallsBySkill.get("manual-allow") ?? 0,
      manualDenyPermissionCalls: app.permissionCallsBySkill.get("manual-deny") ?? 0,
      manualDelayPermissionCalls: app.permissionCallsBySkill.get("manual-delay") ?? 0,
      manualAllowSuccesses: app.manualAllowSuccesses,
      manualDelaySuccesses: app.manualDelaySuccesses,
      deniedManualSuccesses: app.deniedManualSuccesses,
      invalidCompanionViolations: app.invalidCompanionViolations,
      interruptedCalls: app.interruptedCalls,
      unexpectedErrors: app.unexpectedErrors.join("; "),
    };
  },

  async close(app) {
    try {
      app.stageGate?.gate.release();
      await app.host.dispose().catch(() => {});
    } finally {
      fs.rmSync(app.root, { recursive: true, force: true });
    }
  },
});

function sessionActive(app: App, sid: SessionID): boolean {
  const internal = (app.host as any).httpServer;
  if (internal.disposed) return false;
  const cap = internal.capabilities.get(sid);
  const target = app.lastServer.get(sid);
  return Boolean(cap && target && cap.token === target.token);
}

function normalizeTmpText(app: App, text: string): string {
  let out = text.split(app.root).join("<TMP_ROOT>");
  const forwardRoot = app.root.replace(/\\/g, "/");
  if (forwardRoot !== app.root) out = out.split(forwardRoot).join("<TMP_ROOT>");
  return out.replace(/tear-skill-bridge-[A-Za-z0-9_-]+/g, "tear-skill-bridge-TMP");
}

async function rawToolCall(
  app: App,
  sid: SessionID,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ status: number | "err"; resultKind: ToolReply["resultKind"]; text: string }> {
  const target = app.lastServer.get(sid);
  if (!target) return { status: "err", resultKind: "networkError", text: "network-error" };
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
    await response.text().catch(() => {});
    return response.status;
  } catch {
    return "err";
  }
}

function companionArgs(kind: CompanionKind): { file: string; valid: boolean; marker?: string; expectedPath?: string } {
  if (kind === "valid") return { file: "references/guide.md", valid: true, marker: "VISIBLE_GUIDE_MARKER", expectedPath: "references/guide.md" };
  if (kind === "validNested") {
    return {
      file: "references/nested/deep.txt",
      valid: true,
      marker: "DEEP_COMPANION_MARKER",
      expectedPath: "references/nested/deep.txt",
    };
  }
  if (kind === "traversal") return { file: "../outside.txt", valid: false };
  if (kind === "backslash") return { file: "..\\outside.txt", valid: false };
  if (kind === "ads") return { file: "foo:bar", valid: false };
  if (kind === "env") return { file: ".env", valid: false };
  return { file: ".ssh/config", valid: false };
}

async function runAction(app: App, action: Action): Promise<Reply> {
  if (action.op === "buildServer") {
    const disposedAtStart = app.disposed;
    const internal = (app.host as any).httpServer;
    const activeBefore = Boolean(!internal.disposed && internal.capabilities.has(action.sid));
    const previous = app.lastServer.get(action.sid);
    const expectedReuse = Boolean(previous && activeBefore);
    let server;
    try {
      server = await app.host.buildMcpServer(action.sid, app.workspaceDir);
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
    const disposedAtEnd = app.disposed || Boolean((app.host as any).httpServer.disposed);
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
    const cap = (app.host as any).httpServer.capabilities.get(action.sid);
    app.lastServer.set(action.sid, { url: server.url, token, tokenHash: cap?.tokenHash ?? Buffer.alloc(0) });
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
    const caps: Map<string, unknown> = (app.host as any).httpServer.capabilities;
    return { op: "revokeSession", sid: action.sid, activeAfter: caps.has(action.sid) };
  }

  if (action.op === "dispose") {
    app.disposed = true;
    await app.host.dispose();
    const internal = (app.host as any).httpServer;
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
  let toolName: string;
  let args: Record<string, unknown>;
  if (action.op === "listSkills") {
    toolName = "list";
    args = {};
  } else if (action.op === "loadSessionSkill") {
    toolName = "load";
    args = { id: "visible-skill" };
  } else if (action.op === "loadManualSkill") {
    toolName = "load";
    args = { id: `manual-${action.skill}` };
  } else {
    toolName = "load";
    args = { id: "visible-skill", file: companionArgs(action.kind).file };
  }
  const result = await rawToolCall(app, action.sid, toolName, args);
  if (action.op === "loadManualSkill" && action.skill === "allow" && result.resultKind === "ok") {
    app.manualAllowSuccesses += 1;
  }
  if (action.op === "loadManualSkill" && action.skill === "delay" && result.resultKind === "ok") {
    app.manualDelaySuccesses += 1;
  }
  if (
    action.op === "loadManualSkill" &&
    action.skill === "deny" &&
    (result.resultKind === "ok" ||
      result.text.includes("MANUAL_DENY_BODY_MARKER") ||
      result.text.includes("MANUAL_DENY_NOTE_MARKER") ||
      result.text.includes("MANUAL_DENY_ENV_SECRET"))
  ) {
    app.deniedManualSuccesses += 1;
  }
  if (action.op === "loadCompanion") {
    const companion = companionArgs(action.kind);
    if (!companion.valid && (result.resultKind === "ok" || textContainsAny(result.text, SECRET_MARKERS))) {
      app.invalidCompanionViolations += 1;
    }
  }
  return {
    op: action.op,
    sid: action.sid,
    sessionActiveAtStart,
    status: result.status,
    resultKind: result.resultKind,
    text: normalizeTmpText(app, result.text),
  };
}

function parseJsonText(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export default test<Action, Record<string, never>, { skill: typeof skillHost }>({
  id: "skill-bridge",
  maxSteps: 12,
  concurrency: 2,
  cover: {
    "manual-allow": 5,
    "manual-deny": 5,
    "revoked-disposed-interrupt": 5,
  },
  hosts: { skill: skillHost },
  state: () => ({}),
  choices(w): Choice<Action>[] {
    const snap = w.snapshots.skill;
    const opts: Choice<Action>[] = [
      choice({ op: "buildServer", sid: "s1" }, 4),
      choice({ op: "buildServer", sid: "s2" }, 3),
      choice({ op: "revokeSession", sid: "s1" }, 3),
      choice({ op: "revokeSession", sid: "s2" }, 2),
      choice({ op: "dispose" }, 2),
    ];
    const sessions: SessionID[] = [];
    if (snap.everBuiltS1) sessions.push("s1");
    if (snap.everBuiltS2) sessions.push("s2");
    for (const sid of sessions) {
      opts.push(choice({ op: "listSkills", sid }, sid === "s1" ? 2 : 1));
      opts.push(choice({ op: "loadSessionSkill", sid }, sid === "s1" ? 2 : 1));
      opts.push(choice({ op: "loadManualSkill", sid, skill: "allow" }, 2));
      opts.push(choice({ op: "loadManualSkill", sid, skill: "deny" }, 3));
      opts.push(choice({ op: "loadManualSkill", sid, skill: "delay" }, 3));
      opts.push(choice({ op: "loadCompanion", sid, kind: "valid" }, 2));
      opts.push(choice({ op: "loadCompanion", sid, kind: "validNested" }, 1));
      opts.push(choice({ op: "loadCompanion", sid, kind: "traversal" }, 3));
      opts.push(choice({ op: "loadCompanion", sid, kind: "backslash" }, 2));
      opts.push(choice({ op: "loadCompanion", sid, kind: "ads" }, 2));
      opts.push(choice({ op: "loadCompanion", sid, kind: "env" }, 2));
      opts.push(choice({ op: "loadCompanion", sid, kind: "sensitive" }, 1));
    }
    return opts;
  },
  act(w, action) {
    w.hosts.skill.send(action);
  },
  reply(_w, sent, rawReply) {
    const action = sent.action;
    const reply = rawReply as Reply;
    assert(reply.op === action.op, "reply-op-matches-action", `sent ${action.op} but got reply ${reply.op}`);
    if (action.op === "buildServer" && reply.op === "buildServer") {
      if (reply.disposedAtStart) {
        assert(!reply.ok, "skill-build-after-dispose-returns-undefined", `build after dispose succeeded: ${JSON.stringify(reply)}`);
      }
      if (!reply.ok) {
        assert(reply.disposedAtEnd, "skill-build-undefined-only-when-disposed", `build failed while enabled: ${JSON.stringify(reply)}`);
      }
      if (reply.ok) {
        assert(
          reply.reused === reply.expectedReuse,
          "skill-build-reuses-token-per-active-session",
          `sid=${action.sid} reused=${reply.reused} expected=${reply.expectedReuse}`,
        );
        if (reply.rotated) {
          assert(
            reply.oldTokenStatus === 401,
            "skill-build-rotation-invalidates-old-token",
            `old token status ${reply.oldTokenStatus} for sid=${action.sid}`,
          );
        }
      }
    }
    if (action.op === "revokeSession" && reply.op === "revokeSession") {
      assert(!reply.activeAfter, "skill-revoke-removes-capability", `session ${action.sid} still active after revoke`);
    }
    if (
      (action.op === "listSkills" ||
        action.op === "loadSessionSkill" ||
        action.op === "loadManualSkill" ||
        action.op === "loadCompanion") &&
      reply.op !== "buildServer" &&
      reply.op !== "revokeSession" &&
      reply.op !== "dispose"
    ) {
      const toolReply = reply as ToolReply;
      if (!toolReply.sessionActiveAtStart || toolReply.interruptedBy) {
        assert(
          toolReply.resultKind !== "ok",
          "revoked-or-disposed-session-rejects-call",
          `${action.op} ${JSON.stringify(action)} succeeded after ${toolReply.interruptedBy ?? "revocation/disposal"}: ${toolReply.text}`,
        );
        assert(
          !textContainsAny(toolReply.text, SECRET_MARKERS) &&
            !toolReply.text.includes("VISIBLE_BODY_MARKER") &&
            !toolReply.text.includes("MANUAL_ALLOW_BODY_MARKER") &&
            !toolReply.text.includes("MANUAL_DELAY_BODY_MARKER"),
          "rejected-session-reads-no-file-content",
          `rejected ${action.op} leaked file markers: ${toolReply.text}`,
        );
        return;
      }
      if (toolReply.resultKind === "httpError" && toolReply.status === 401) {
        assert(
          toolReply.text.includes("Unauthorized"),
          "skill-rotated-token-rejects-in-flight-call",
          `unexpected 401 body: ${toolReply.text}`,
        );
        return;
      }
      if (action.op === "listSkills") {
        assert(toolReply.resultKind === "ok", "skill-list-active-success", `list failed: ${toolReply.resultKind} ${toolReply.text}`);
        const payload = parseJsonText(toolReply.text);
        assert(Array.isArray(payload?.skills), "skill-list-returns-skills-array", `unexpected payload: ${toolReply.text}`);
        assert(
          payload.skills.every((skill: any) => skill?.id !== "manual-allow" && skill?.id !== "manual-deny" && skill?.id !== "manual-delay"),
          "manual-skills-hidden-from-list",
          `autoinvoke:false skill leaked into list: ${toolReply.text}`,
        );
        assert(
          payload.skills.every((skill: any) => typeof skill?.id === "string" && skill.id === "visible-skill"),
          "skill-list-contains-only-visible-skills",
          `unexpected skill ids in list: ${toolReply.text}`,
        );
        assert(
          !toolReply.text.includes("manual-allow") &&
            !toolReply.text.includes("manual-deny") &&
            !toolReply.text.includes("manual-delay"),
          "skill-list-text-hides-manual-skills",
          `manual skill id text leaked into list: ${toolReply.text}`,
        );
      }
      if (action.op === "loadSessionSkill") {
        assert(
          toolReply.resultKind === "ok",
          "skill-load-session-success",
          `load session skill failed: ${toolReply.resultKind} ${toolReply.text}`,
        );
        assert(toolReply.text.includes('<skill_content id="visible-skill">'), "skill-load-session-content-tag", toolReply.text);
        assert(toolReply.text.includes("VISIBLE_BODY_MARKER"), "skill-load-session-body", toolReply.text);
        assert(toolReply.text.includes("<skill_files>"), "skill-load-session-file-list", toolReply.text);
        assert(toolReply.text.includes("<file>references/guide.md</file>"), "skill-load-session-guide-listed", toolReply.text);
        assert(
          toolReply.text.includes("<file>references/nested/deep.txt</file>"),
          "skill-load-session-nested-listed",
          toolReply.text,
        );
        assert(
          !toolReply.text.includes("<file>.env</file>") &&
            !toolReply.text.includes("<file>.ssh/config</file>") &&
            !toolReply.text.includes("<file>SKILL.md</file>"),
          "skill-load-session-hides-sensitive-and-skillmd",
          toolReply.text,
        );
        assert(
          !toolReply.text.includes("ENV_SENSITIVE_MARKER") &&
            !toolReply.text.includes("SSH_SENSITIVE_MARKER") &&
            !toolReply.text.includes("OUTSIDE_SECRET_MARKER"),
          "skill-load-session-no-sensitive-content",
          toolReply.text,
        );
      }
      if (action.op === "loadManualSkill") {
        if (action.skill === "allow") {
          assert(
            toolReply.resultKind === "ok",
            "skill-load-manual-allow-success",
            `manual allow failed: ${toolReply.resultKind} ${toolReply.text}`,
          );
          assert(toolReply.text.includes('<skill_content id="manual-allow">'), "skill-load-manual-allow-content-tag", toolReply.text);
          assert(toolReply.text.includes("MANUAL_ALLOW_BODY_MARKER"), "skill-load-manual-allow-body", toolReply.text);
          assert(
            toolReply.text.includes("<file>references/notes.md</file>"),
            "skill-load-manual-allow-file-list",
            toolReply.text,
          );
          assert(
            !toolReply.text.includes("MANUAL_ALLOW_ENV_SECRET") && !toolReply.text.includes("<file>.env</file>"),
            "skill-load-manual-allow-hides-env",
            toolReply.text,
          );
        } else if (action.skill === "deny") {
          assert(
            toolReply.resultKind === "toolError",
            "skill-load-manual-deny-rejected",
            `manual deny not rejected: ${toolReply.resultKind} ${toolReply.text}`,
          );
          assert(
            toolReply.text.includes("was not approved") && toolReply.text.includes("manual-deny"),
            "skill-load-manual-deny-message",
            toolReply.text,
          );
          assert(
            !toolReply.text.includes("MANUAL_DENY_BODY_MARKER") &&
              !toolReply.text.includes("MANUAL_DENY_NOTE_MARKER") &&
              !toolReply.text.includes("MANUAL_DENY_ENV_SECRET") &&
              !toolReply.text.includes("<skill_content"),
            "skill-load-manual-deny-no-content",
            toolReply.text,
          );
        } else {
          assert(
            toolReply.resultKind === "ok",
            "skill-load-manual-delay-success",
            `manual delay failed: ${toolReply.resultKind} ${toolReply.text}`,
          );
          assert(toolReply.text.includes('<skill_content id="manual-delay">'), "skill-load-manual-delay-content-tag", toolReply.text);
          assert(toolReply.text.includes("MANUAL_DELAY_BODY_MARKER"), "skill-load-manual-delay-body", toolReply.text);
          assert(
            toolReply.text.includes("<file>references/notes.md</file>"),
            "skill-load-manual-delay-file-list",
            toolReply.text,
          );
        }
      }
      if (action.op === "loadCompanion") {
        const companion = companionArgs(action.kind);
        if (companion.valid) {
          assert(
            toolReply.resultKind === "ok",
            "skill-load-companion-valid-success",
            `valid companion ${action.kind} failed: ${toolReply.resultKind} ${toolReply.text}`,
          );
          assert(
            toolReply.text.includes(`<skill_file skill="visible-skill" path="${companion.expectedPath}">`),
            "skill-load-companion-valid-tag",
            toolReply.text,
          );
          assert(toolReply.text.includes(companion.marker!), "skill-load-companion-valid-marker", toolReply.text);
          assert(
            !toolReply.text.includes("OUTSIDE_SECRET_MARKER") &&
              !toolReply.text.includes("ENV_SENSITIVE_MARKER") &&
              !toolReply.text.includes("SSH_SENSITIVE_MARKER"),
            "skill-load-companion-valid-no-other-secrets",
            toolReply.text,
          );
        } else {
          assert(
            toolReply.resultKind === "toolError",
            "skill-load-companion-malicious-rejected",
            `malicious companion ${action.kind} not rejected: ${toolReply.resultKind} ${toolReply.text}`,
          );
          assert(
            !textContainsAny(toolReply.text, SECRET_MARKERS) &&
              !toolReply.text.includes("VISIBLE_BODY_MARKER") &&
              !toolReply.text.includes("<skill_file"),
            "skill-load-companion-malicious-no-leak",
            `malicious companion ${action.kind} leaked content: ${toolReply.text}`,
          );
          const expectedFragment =
            action.kind === "traversal" || action.kind === "backslash"
              ? "must stay inside the skill directory"
              : "Refused to read sensitive path";
          assert(
            toolReply.text.includes(expectedFragment),
            "skill-load-companion-malicious-message",
            `expected ${expectedFragment} in ${toolReply.text}`,
          );
        }
      }
    }
  },
  check(w) {
    const snap = w.snapshots.skill;
    if (snap.manualAllowSuccesses > 0) w.collect("manual-allow");
    if (snap.manualDenyPermissionCalls > 0) w.collect("manual-deny");
    if (snap.interruptedCalls > 0) w.collect("revoked-disposed-interrupt");
    assert(snap.unexpectedErrors === "", "skill-host-coordination-no-unexpected-errors", snap.unexpectedErrors);
    assert(
      snap.deniedManualSuccesses === 0,
      "denied-manual-skill-never-loads",
      `denied manual skill succeeded ${snap.deniedManualSuccesses} time(s)`,
    );
    assert(
      snap.invalidCompanionViolations === 0,
      "malicious-companion-never-leaks",
      `malicious companion read succeeded or leaked ${snap.invalidCompanionViolations} time(s)`,
    );
    assert(
      snap.badPermissionCalls === 0,
      "permission-only-requested-for-manual-skills",
      `permission requested ${snap.badPermissionCalls} time(s) for non-manual skills`,
    );
    if (snap.manualAllowSuccesses > 0) {
      assert(
        snap.manualAllowPermissionCalls >= snap.manualAllowSuccesses,
        "manual-allow-load-calls-permission-assert",
        `allow successes=${snap.manualAllowSuccesses} permissionCalls=${snap.manualAllowPermissionCalls}`,
      );
    }
    if (snap.manualDelaySuccesses > 0) {
      assert(
        snap.manualDelayPermissionCalls >= snap.manualDelaySuccesses,
        "manual-delay-load-calls-permission-assert",
        `delay successes=${snap.manualDelaySuccesses} permissionCalls=${snap.manualDelayPermissionCalls}`,
      );
    }
    if (snap.disposeFinished) {
      assert(snap.disposeClean, "skill-dispose-closes-server-cleanly", "dispose result was not clean");
      assert(snap.enabled === false, "skill-dispose-disables-host", "host status still enabled after dispose");
      assert(
        snap.activeSessions === 0 && !snap.activeS1 && !snap.activeS2,
        "skill-dispose-leaks-zero-active-sessions",
        `activeSessions=${snap.activeSessions} activeS1=${snap.activeS1} activeS2=${snap.activeS2}`,
      );
    }
    if (snap.disposed) {
      assert(
        snap.activeSessions === 0 && !snap.activeS1 && !snap.activeS2,
        "skill-disposed-host-holds-no-capabilities",
        `activeSessions=${snap.activeSessions}`,
      );
    }
  },
});