import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { SubagentBroker, type SubagentCapability } from "../src/subagent-broker.js";

type BrokerContext = ConstructorParameters<typeof SubagentBroker>[0];

const DENIED_DESCRIPTION = "deny-this-subagent";

interface ChildState {
  readonly id: string;
  readonly parentID: string;
  agent: string;
  title?: string;
  model: { readonly providerID: string; readonly id: string };
  readonly location: { readonly directory: string };
  readonly metadata: Record<string, unknown>;
  readonly permissions: readonly unknown[];
  time?: { busy?: number; idle?: number; updated?: number; archived?: number };
  inFlightPrompts: number;
  readonly messages: any[];
  readonly waiters: (() => void)[];
  outcome?: "succeeded" | "failed" | "interrupted";
}

interface BrokerApp {
  broker: SubagentBroker;
  cap: SubagentCapability;
  disposed: boolean;
  hooksRegistered: number;
  nextChildId: number;
  nextRpcId: number;
  readonly store: Map<string, unknown>;
  readonly sessions: Map<string, any>;
  readonly removedChildIDs: Set<string>;
  readonly interruptedChildIDs: Set<string>;
  readonly childPromptCounts: Map<string, number>;
  readonly drainedParents: string[];
  holdChildPrompts: boolean;
  readonly persistedBeforeDisposeChildIDs: Set<string>;
  removedPersistedChildID: string | null;
  removedSettledChildID: string | null;
  readonly knownChildren: string[];
  readonly driftedChildren: Set<string>;
  readonly agentDriftedChildren: Set<string>;
  readonly seededResumeChildIDs: Set<string>;
  readonly promptedSeededChildIDs: Set<string>;
  maxConcurrentPromptsPerChild: number;
  concurrentPromptChildID: string | null;
  unexpectedRunError: string | null;
  deniedChildCreated: boolean;
  orchestratorChildCreated: boolean;
  recursiveCapIssued: boolean;
  driftedChildPrompted: boolean;
  agentListFailing: boolean;
  restrictedGotServer: boolean;
  revokeDuringDiscover: boolean;
  reconcileBusyChildOk: boolean;
  reconcileBusyChildIssue: string | null;
  reloadDetachOk: boolean;
  shutdownInterruptOk: boolean;
  disposeReasonIssue: string | null;
  restoreBusyChildOk: boolean;
  restoreBusyChildIssue: string | null;
}

interface BrokerSnapshot {
  readonly disposed: boolean;
  readonly hooksRegistered: number;
  readonly maxConcurrentPromptsPerChild: number;
  readonly concurrentPromptChildID: string | null;
  readonly unexpectedRunError: string | null;
  readonly deniedChildCreated: boolean;
  readonly orchestratorChildCreated: boolean;
  readonly recursiveCapIssued: boolean;
  readonly driftedChildPrompted: boolean;
  readonly restrictedGotServer: boolean;
  readonly runsSize: number;
  readonly childRunsSize: number;
  readonly parentRunsSize: number;
  readonly capabilitiesSize: number;
  readonly orphanChildRun: boolean;
  readonly knownChildrenCount: number;
  readonly removedPersistedChildID: string | null;
  readonly removedSettledChildID: string | null;
  readonly reconcileBusyChildOk: boolean;
  readonly reconcileBusyChildIssue: string | null;
  readonly reloadDetachOk: boolean;
  readonly shutdownInterruptOk: boolean;
  readonly disposeReasonIssue: string | null;
  readonly restoreBusyChildOk: boolean;
  readonly restoreBusyChildIssue: string | null;
}

type Action =
  | { readonly op: "runNew" }
  | { readonly op: "runNewAgy" }
  | { readonly op: "runOrchestratorRejected" }
  | { readonly op: "runDenied" }
  | { readonly op: "runDuringRevoke" }
  | { readonly op: "seedDriftedResumeAgent" }
  | { readonly op: "seedDriftedResumeModel" }
  | { readonly op: "restoreInterrupted" }
  | { readonly op: "reconcileBusyChild" }
  | { readonly op: "disposeReloadVsShutdown"; readonly reason: "reload" | "shutdown" }
  | { readonly op: "restoreBusyChildNoDuplicateResume" }
  | { readonly op: "continueChild"; readonly childSlot: 0 | 1 }
  | { readonly op: "cancelChild"; readonly childSlot: 0 | 1 }
  | { readonly op: "issueChildCap"; readonly childSlot: 0 | 1 }
  | { readonly op: "driftChildModel"; readonly childSlot: 0 | 1 }
  | { readonly op: "driftChildAgent"; readonly childSlot: 0 | 1 }
  | { readonly op: "reissueCap"; readonly parentAgent: "build" | "plan" }
  | { readonly op: "parentInterrupt" }
  | { readonly op: "toggleAgentListFault" }
  | { readonly op: "probeRestrictedServer" }
  | { readonly op: "dispose" }
  | { readonly op: "reloadAfterDispose" };

type Reply =
  | { readonly op: "runNew"; readonly ok: boolean; readonly childSessionID: string | null; readonly errorCode: string | null }
  | { readonly op: "runNewAgy"; readonly ok: boolean; readonly childSessionID: string | null; readonly errorCode: string | null }
  | { readonly op: "runOrchestratorRejected"; readonly ok: boolean; readonly errorCode: string | null }
  | { readonly op: "runDenied"; readonly ok: boolean; readonly errorCode: string | null }
  | {
      readonly op: "runDuringRevoke";
      readonly ok: boolean;
      readonly errorCode: string | null;
      readonly childSessionID: string | null;
      readonly childCreated: boolean;
      readonly usedRevoke: boolean;
    }
  | { readonly op: "seedDriftedResumeAgent"; readonly childSessionID: string }
  | { readonly op: "seedDriftedResumeModel"; readonly childSessionID: string }
  | {
      readonly op: "restoreInterrupted";
      readonly prompted: readonly string[];
      readonly stored: boolean;
      readonly seededCount: number;
      readonly promptedSeededCount: number;
    }
  | { readonly op: "reconcileBusyChild"; readonly ok: boolean }
  | { readonly op: "disposeReloadVsShutdown"; readonly reason: "reload" | "shutdown"; readonly ok: boolean }
  | { readonly op: "restoreBusyChildNoDuplicateResume"; readonly ok: boolean }
  | {
      readonly op: "continueChild";
      readonly childSlot: 0 | 1;
      readonly ok: boolean;
      readonly errorCode: string | null;
      readonly wasDriftedBefore: boolean;
      readonly wasAgentDriftedBefore: boolean;
    }
  | { readonly op: "cancelChild"; readonly childSlot: 0 | 1; readonly ok: boolean; readonly errorCode: string | null }
  | { readonly op: "issueChildCap"; readonly childSlot: 0 | 1; readonly ok: boolean; readonly errorCode: string | null }
  | { readonly op: "driftChildModel"; readonly childSlot: 0 | 1 }
  | { readonly op: "driftChildAgent"; readonly childSlot: 0 | 1 }
  | { readonly op: "reissueCap"; readonly parentAgent: "build" | "plan"; readonly ok: boolean; readonly errorCode: string | null }
  | { readonly op: "parentInterrupt" }
  | { readonly op: "toggleAgentListFault" }
  | { readonly op: "probeRestrictedServer"; readonly gotServer: boolean }
  | { readonly op: "dispose" }
  | { readonly op: "reloadAfterDispose"; readonly restoredCount: number; readonly expectedCount: number };

function yieldTick(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

function flushWaiters(child: ChildState): void {
  for (const resolve of child.waiters.splice(0)) resolve();
}

function errorCodeOf(error: unknown): string {
  if (typeof error === "object" && error !== null && typeof (error as any).code === "string") {
    return (error as any).code;
  }
  return error instanceof Error ? error.message : String(error);
}

interface ToolOutcome {
  readonly ok: boolean;
  readonly childSessionID: string | null;
  readonly errorCode: string | null;
}

async function callTool(app: BrokerApp, name: "run" | "cancel", args: Record<string, unknown>): Promise<ToolOutcome> {
  try {
    const result = (await (app.broker as any).handleMcpRpc(
      app.cap,
      { jsonrpc: "2.0", id: ++app.nextRpcId, method: "tools/call", params: { name, arguments: args } },
      new AbortController().signal,
    )) as { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
    const text = Array.isArray(result?.content)
      ? result.content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n")
      : "";
    if (result?.isError) {
      let code = "MCP_ERROR";
      try {
        const parsed = JSON.parse(text);
        if (typeof parsed?.error?.code === "string") code = parsed.error.code;
      } catch {}
      return { ok: false, childSessionID: null, errorCode: code };
    }
    const match = /\[subagent session: ([^ |\]]+)/.exec(text);
    return { ok: true, childSessionID: match ? match[1] : null, errorCode: null };
  } catch (error) {
    return { ok: false, childSessionID: null, errorCode: errorCodeOf(error) };
  }
}

function makeBrokerContext(app: BrokerApp): BrokerContext {
  app.sessions.set("p1", {
    id: "p1",
    agent: "build",
    model: { providerID: "agy-client", id: "gemini-4-neon" },
    location: { directory: process.cwd() },
    permissions: [],
  });
  app.sessions.set("p2", {
    id: "p2",
    agent: "restricted",
    model: { providerID: "agy-client", id: "gemini-4-neon" },
    location: { directory: process.cwd() },
    permissions: [],
  });

  const registerHook = async () => {
    app.hooksRegistered += 1;
    let active = true;
    return {
      dispose() {
        if (active) {
          active = false;
          app.hooksRegistered -= 1;
        }
      },
    };
  };

  const runChildPrompt = async (sessionID: string): Promise<void> => {
    const child = app.sessions.get(sessionID) as ChildState | undefined;
    if (!child) throw new Error(`session ${sessionID} not found`);
    app.childPromptCounts.set(sessionID, (app.childPromptCounts.get(sessionID) ?? 0) + 1);
    if (app.seededResumeChildIDs.has(sessionID)) app.promptedSeededChildIDs.add(sessionID);
    const recordedModel = (child.metadata as any)?.opencodeAgyClientSubagent?.model;
    const liveModelStr = `${child.model.providerID}/${child.model.id}${(child.model as any).variant ? `#${(child.model as any).variant}` : ""}`;
    if (
      app.driftedChildren.has(sessionID) ||
      (child.model.providerID === "agy-client" && /orchestrator/i.test(child.model.id)) ||
      (typeof recordedModel === "string" && recordedModel !== liveModelStr)
    ) {
      app.driftedChildPrompted = true;
    }
    child.inFlightPrompts += 1;
    app.maxConcurrentPromptsPerChild = Math.max(app.maxConcurrentPromptsPerChild, child.inFlightPrompts);
    if (child.inFlightPrompts > 1) app.concurrentPromptChildID = sessionID;
    if (app.holdChildPrompts) {
      return;
    }
    await yieldTick();
    await yieldTick();
    if (child.outcome !== "interrupted") {
      child.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "ok" }] });
    }
    child.inFlightPrompts -= 1;
    flushWaiters(child);
  };

  return {
    storage: {
      async get(key: string): Promise<unknown> {
        await yieldTick();
        return app.store.get(key);
      },
      async set(key: string, value: unknown): Promise<void> {
        app.store.set(key, value);
      },
      async remove(key: string): Promise<void> {
        app.store.delete(key);
      },
    },
    session: {
      async get({ sessionID }: { readonly sessionID: string }): Promise<any> {
        await yieldTick();
        return app.sessions.get(sessionID);
      },
      async list(input?: { readonly parentID?: string; readonly archived?: boolean; readonly limit?: number }): Promise<any[]> {
        await yieldTick();
        const out: any[] = [];
        for (const sess of app.sessions.values()) {
          if (input?.parentID && sess.parentID !== input.parentID) continue;
          if (input?.archived === false && sess.time?.archived) continue;
          out.push({
            id: sess.id,
            parentID: sess.parentID,
            agent: sess.agent,
            model: sess.model,
            location: sess.location,
            title: sess.title,
            time: sess.time,
            metadata: sess.metadata,
          });
          if (typeof input?.limit === "number" && out.length >= input.limit) break;
        }
        return out;
      },
      async create(input: any): Promise<any> {
        await yieldTick();
        if (input.title === DENIED_DESCRIPTION) {
          app.deniedChildCreated = true;
        }
        if (input?.model?.providerID === "agy-client" && /orchestrator/i.test(String(input?.model?.id ?? ""))) {
          app.orchestratorChildCreated = true;
        }
        const id = `c${++app.nextChildId}`;
        const child: ChildState = {
          id,
          parentID: input.parentID,
          agent: input.agent,
          model: input.model,
          location: { directory: process.cwd() },
          metadata: input.metadata ?? {},
          permissions: Array.isArray(input.permissions) ? input.permissions : [],
          inFlightPrompts: 0,
          messages: [],
          waiters: [],
        };
        app.sessions.set(id, child);
        app.knownChildren.push(id);
        return {
          id: child.id,
          parentID: child.parentID,
          agent: child.agent,
          model: child.model,
          location: child.location,
          metadata: child.metadata,
          permissions: child.permissions,
        };
      },
      async prompt({ sessionID }: { readonly sessionID: string }): Promise<void> {
        await runChildPrompt(sessionID);
      },
      async synthetic({ sessionID }: { readonly sessionID: string }): Promise<void> {
        await runChildPrompt(sessionID);
      },
      async wait({ sessionID }: { readonly sessionID: string }): Promise<void> {
        const child = app.sessions.get(sessionID) as ChildState | undefined;
        if (child && child.inFlightPrompts > 0) {
          await new Promise<void>((resolve) => child.waiters.push(resolve));
          return;
        }
        await yieldTick();
      },
      async context({ sessionID }: { readonly sessionID: string }): Promise<any[]> {
        await yieldTick();
        const child = app.sessions.get(sessionID) as ChildState | undefined;
        return child ? [...child.messages] : [];
      },
      async interrupt({ sessionID }: { readonly sessionID: string }): Promise<void> {
        app.interruptedChildIDs.add(sessionID);
        const child = app.sessions.get(sessionID) as ChildState | undefined;
        if (child) {
          child.outcome = "interrupted";
          if (app.holdChildPrompts) child.inFlightPrompts = 0;
          flushWaiters(child);
        }
        await yieldTick();
      },
      async remove({ sessionID }: { readonly sessionID: string }): Promise<void> {
        app.removedChildIDs.add(sessionID);
        const child = app.sessions.get(sessionID) as ChildState | undefined;
        if (app.persistedBeforeDisposeChildIDs.has(sessionID)) {
          app.removedPersistedChildID ??= sessionID;
        }
        if (child && (child.inFlightPrompts === 0 || child.waiters.length === 0)) {
          app.removedSettledChildID ??= sessionID;
        }
        app.sessions.delete(sessionID);
        if (child) flushWaiters(child);
        await yieldTick();
      },
      hook: async () => registerHook(),
    },
    permission: {
      async assert(input?: { readonly metadata?: Record<string, unknown> }): Promise<void> {
        await yieldTick();
        if (input?.metadata?.description === DENIED_DESCRIPTION) {
          throw new Error("User denied subagent approval");
        }
      },
      async list(): Promise<any[]> {
        await yieldTick();
        return [];
      },
      async reply(): Promise<void> {
        await yieldTick();
      },
      hook: async () => registerHook(),
    },
    tool: {
      hook: async () => registerHook(),
    },
    agent: {
      async list(): Promise<{ data: any[] }> {
        await yieldTick();
        if (app.agentListFailing) {
          throw new Error("agent registry unavailable");
        }
        if (app.revokeDuringDiscover) {
          app.revokeDuringDiscover = false;
          await app.broker.revokeSession("p1");
        }
        return {
          data: [
            {
              id: "explore",
              mode: "subagent",
              model: { providerID: "openai", id: "gpt-5.4" },
              permissions: [{ action: "edit", resource: "*", effect: "deny" }],
            },
            { id: "general", mode: "subagent", permissions: [] },
            { id: "build", mode: "primary", permissions: [] },
            { id: "plan", mode: "primary", permissions: [] },
            {
              id: "restricted",
              mode: "primary",
              permissions: [{ action: "subagent", resource: "*", effect: "deny" }],
            },
          ],
        };
      },
    },
    model: {
      async list(): Promise<{ data: any[] }> {
        await yieldTick();
        return {
          data: [
            { providerID: "openai", id: "gpt-5.4", type: "chat" },
            { providerID: "agy-client", id: "gemini-4-neon", type: "chat", variants: ["low", "high"] },
            { providerID: "agy-client", id: "gemini-pro-orchestrator-neon", type: "chat" },
          ],
        };
      },
      async default(): Promise<{ data: any }> {
        await yieldTick();
        return { data: { providerID: "openai", id: "gpt-5.4" } };
      },
    },
  };
}

function createBrokerApp(): BrokerApp {
  const app: BrokerApp = {
    broker: undefined as unknown as SubagentBroker,
    cap: undefined as unknown as SubagentCapability,
    disposed: false,
    hooksRegistered: 0,
    nextChildId: 0,
    nextRpcId: 0,
    store: new Map(),
    sessions: new Map(),
    removedChildIDs: new Set(),
    interruptedChildIDs: new Set(),
    childPromptCounts: new Map(),
    drainedParents: [],
    holdChildPrompts: false,
    persistedBeforeDisposeChildIDs: new Set(),
    removedPersistedChildID: null,
    removedSettledChildID: null,
    knownChildren: [],
    driftedChildren: new Set(),
    agentDriftedChildren: new Set(),
    seededResumeChildIDs: new Set(),
    promptedSeededChildIDs: new Set(),
    maxConcurrentPromptsPerChild: 0,
    concurrentPromptChildID: null,
    unexpectedRunError: null,
    deniedChildCreated: false,
    orchestratorChildCreated: false,
    recursiveCapIssued: false,
    driftedChildPrompted: false,
    agentListFailing: false,
    restrictedGotServer: false,
    revokeDuringDiscover: false,
    reconcileBusyChildOk: false,
    reconcileBusyChildIssue: null,
    reloadDetachOk: false,
    shutdownInterruptOk: false,
    disposeReasonIssue: null,
    restoreBusyChildOk: false,
    restoreBusyChildIssue: null,
  };
  app.broker = new SubagentBroker(makeBrokerContext(app), process.cwd());
  app.broker.setOnParentRunsDrained((parentID) => {
    app.drainedParents.push(parentID);
  });
  return app;
}

const brokerHost = host<BrokerApp, Action, Reply, BrokerSnapshot>({
  async open(): Promise<BrokerApp> {
    const app = createBrokerApp();
    await app.broker.start();
    app.cap = await app.broker.issueCapability("p1", process.cwd(), "build");
    return app;
  },
  async act(app, action): Promise<Reply> {
    if (action.op === "runNew") {
      const faultBefore = app.agentListFailing;
      const outcome = await callTool(app, "run", { description: "task", prompt: "do work", agent: "explore" });
      if (
        !faultBefore &&
        !app.agentListFailing &&
        !outcome.ok &&
        (outcome.errorCode === "MODEL_REQUIRED" || outcome.errorCode === "AGENT_NOT_FOUND")
      ) {
        app.unexpectedRunError ??= outcome.errorCode;
      }
      return { op: "runNew", ok: outcome.ok, childSessionID: outcome.childSessionID, errorCode: outcome.errorCode };
    }

    if (action.op === "runNewAgy") {
      const faultBefore = app.agentListFailing;
      const outcome = await callTool(app, "run", {
        description: "agy task",
        prompt: "do agy work",
        agent: "explore",
        model: "agy-client/gemini-4-neon",
      });
      if (
        !faultBefore &&
        !app.agentListFailing &&
        !outcome.ok &&
        (outcome.errorCode === "MODEL_INVALID" || outcome.errorCode === "MODEL_REQUIRED" || outcome.errorCode === "AGENT_NOT_FOUND")
      ) {
        app.unexpectedRunError ??= outcome.errorCode;
      }
      return { op: "runNewAgy", ok: outcome.ok, childSessionID: outcome.childSessionID, errorCode: outcome.errorCode };
    }

    if (action.op === "runOrchestratorRejected") {
      const outcome = await callTool(app, "run", {
        description: "orch task",
        prompt: "do orch work",
        agent: "explore",
        model: "agy-client/gemini-pro-orchestrator-neon",
      });
      return { op: "runOrchestratorRejected", ok: outcome.ok, errorCode: outcome.errorCode };
    }

    if (action.op === "runDenied") {
      const outcome = await callTool(app, "run", {
        description: DENIED_DESCRIPTION,
        prompt: "do denied work",
        agent: "explore",
      });
      return { op: "runDenied", ok: outcome.ok, errorCode: outcome.errorCode };
    }

    if (action.op === "runDuringRevoke") {
      const local = createBrokerApp();
      try {
        await local.broker.start();
        local.cap = await local.broker.issueCapability("p1", process.cwd(), "build");
        const before = local.knownChildren.length;
        local.revokeDuringDiscover = true;
        const outcome = await callTool(local, "run", { description: "race task", prompt: "do work", agent: "explore" });
        return {
          op: "runDuringRevoke",
          ok: outcome.ok,
          errorCode: outcome.errorCode,
          childSessionID: outcome.childSessionID,
          childCreated: local.knownChildren.length > before,
          usedRevoke: !local.revokeDuringDiscover,
        };
      } finally {
        await local.broker.dispose();
      }
    }

    if (action.op === "seedDriftedResumeAgent" || action.op === "seedDriftedResumeModel") {
      const childSessionID = `resume-${action.op}`;
      const liveAgent = action.op === "seedDriftedResumeAgent" ? "general" : "explore";
      const liveModel =
        action.op === "seedDriftedResumeModel"
          ? { providerID: "agy-client", id: "gemini-pro-orchestrator-neon" }
          : { providerID: "openai", id: "gpt-5.4" };
      app.sessions.set(childSessionID, {
        id: childSessionID,
        parentID: "p1",
        agent: liveAgent,
        model: liveModel,
        location: { directory: process.cwd() },
        metadata: { opencodeAgyClientSubagent: { parentSessionID: "p1", agent: "explore", runID: "resume-run", model: "openai/gpt-5.4" } },
        permissions: [],
        messages: [],
        waiters: [],
        inFlightPrompts: 0,
      });
      app.seededResumeChildIDs.add(childSessionID);
      const storageKey = (app.broker as any).interruptedRunsStorageKey() as string;
      const existing = app.store.get(storageKey) as { savedAt?: number; runs?: unknown[] } | undefined;
      const runs = Array.isArray(existing?.runs) ? existing.runs : [];
      app.store.set(storageKey, {
        savedAt: Date.now(),
        runs: [
          ...runs.filter((item: any) => item?.childSessionID !== childSessionID),
          {
            runID: "resume-run",
            parentSessionID: "p1",
            childSessionID,
            parentCwd: process.cwd(),
            description: "resumed task",
            agent: "explore",
            model: { providerID: "openai", id: "gpt-5.4" },
            readOnly: true,
          },
        ],
      });
      return { op: action.op, childSessionID };
    }

    if (action.op === "reconcileBusyChild") {
      const local = createBrokerApp();
      const childID = "busy-reconcile-c1";
      const busyTs = Date.now();
      const child: ChildState = {
        id: childID,
        parentID: "p1",
        agent: "explore",
        title: "busy child task",
        model: { providerID: "openai", id: "gpt-5.4" },
        location: { directory: process.cwd() },
        metadata: {
          opencodeAgyClientSubagent: {
            parentSessionID: "p1",
            agent: "explore",
            runID: "reconcile-run-1",
            model: "openai/gpt-5.4",
            description: "busy child task",
          },
        },
        permissions: [],
        time: { busy: busyTs },
        inFlightPrompts: 1,
        messages: [],
        waiters: [],
      };
      try {
        await local.broker.start();
        local.sessions.set(childID, child);
        await local.broker.reconcileActiveRuns("p1");
        const pending = await local.broker.findPendingParentSubagentWork("p1");
        const adopted = (local.broker as any).childRuns.has(childID) && local.broker.hasActiveRuns("p1");
        const foundPending = pending.some((p) => p.sessionID === childID);
        const promptsBeforeIdle = local.childPromptCounts.get(childID) ?? 0;
        if (!adopted || !foundPending || promptsBeforeIdle !== 0) {
          app.reconcileBusyChildIssue ??= `adopted=${adopted} foundPending=${foundPending} prompts=${promptsBeforeIdle}`;
          return { op: "reconcileBusyChild", ok: false };
        }
        child.time = { busy: busyTs, idle: busyTs + 1 };
        child.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "done" }] });
        child.inFlightPrompts = 0;
        flushWaiters(child);
        const drainDeadline = Date.now() + 1_000;
        while (!local.drainedParents.includes("p1") && Date.now() < drainDeadline) {
          await new Promise<void>((resolve) => setTimeout(resolve, 5));
        }
        if (!local.drainedParents.includes("p1") || local.broker.hasActiveRuns("p1")) {
          app.reconcileBusyChildIssue ??= `drain missing drained=${local.drainedParents.join(",")} active=${local.broker.hasActiveRuns("p1")}`;
          return { op: "reconcileBusyChild", ok: false };
        }
        app.reconcileBusyChildOk = true;
        return { op: "reconcileBusyChild", ok: true };
      } finally {
        child.inFlightPrompts = 0;
        flushWaiters(child);
        await local.broker.dispose();
      }
    }

    if (action.op === "disposeReloadVsShutdown") {
      const local = createBrokerApp();
      local.holdChildPrompts = true;
      try {
        await local.broker.start();
        local.cap = await local.broker.issueCapability("p1", process.cwd(), "build");
        const nonAgyRun = callTool(local, "run", {
          description: "openai task",
          prompt: "do openai work",
          agent: "explore",
          model: "openai/gpt-5.4",
        });
        const agyRun = callTool(local, "run", {
          description: "agy task",
          prompt: "do agy work",
          agent: "explore",
          model: "agy-client/gemini-4-neon",
        });
        const flightDeadline = Date.now() + 2_000;
        while (Date.now() < flightDeadline) {
          const runs = [...((local.broker as any).runs as Map<string, any>).values()];
          if (runs.length >= 2 && runs.every((r: any) => r.promptDispatched === true)) break;
          await new Promise<void>((resolve) => setTimeout(resolve, 5));
        }
        const nonAgyChild = local.knownChildren
          .map((id) => local.sessions.get(id) as ChildState | undefined)
          .find((c) => c?.model.providerID === "openai");
        const agyChild = local.knownChildren
          .map((id) => local.sessions.get(id) as ChildState | undefined)
          .find((c) => c?.model.providerID === "agy-client");
        const activeRuns = [...((local.broker as any).runs as Map<string, any>).values()];
        if (!nonAgyChild || !agyChild || activeRuns.length < 2 || !activeRuns.every((r: any) => r.promptDispatched === true)) {
          app.disposeReasonIssue ??= `children did not enter flight reason=${action.reason} known=${local.knownChildren.length} runs=${activeRuns.length} dispatched=${activeRuns.filter((r: any) => r.promptDispatched).length}`;
          return { op: "disposeReloadVsShutdown", reason: action.reason, ok: false };
        }
        await local.broker.dispose({ reason: action.reason });
        const nonAgyInterrupted = local.interruptedChildIDs.has(nonAgyChild.id);
        const reloadCancelledRec = local.store.get((local.broker as any).reloadCancelledStorageKey()) as { entries?: Array<[string, number]> } | undefined;
        const reloadCancelledIds = new Set((reloadCancelledRec?.entries ?? []).map(([id]) => id));
        const interruptedRec = local.store.get((local.broker as any).interruptedRunsStorageKey()) as { runs?: Array<{ childSessionID?: string }> } | undefined;
        const persistedIds = new Set((interruptedRec?.runs ?? []).map((r) => r.childSessionID).filter((v): v is string => typeof v === "string"));
        if (action.reason === "reload") {
          if (nonAgyInterrupted || reloadCancelledIds.has(nonAgyChild.id) || !persistedIds.has(agyChild.id)) {
            app.disposeReasonIssue ??= `reload mismatch nonAgyInterrupted=${nonAgyInterrupted} nonAgyCancelled=${reloadCancelledIds.has(nonAgyChild.id)} agyPersisted=${persistedIds.has(agyChild.id)}`;
            return { op: "disposeReloadVsShutdown", reason: action.reason, ok: false };
          }
          app.reloadDetachOk = true;
        } else {
          if (!nonAgyInterrupted) {
            app.disposeReasonIssue ??= `shutdown did not interrupt non-agy child ${nonAgyChild.id}`;
            return { op: "disposeReloadVsShutdown", reason: action.reason, ok: false };
          }
          app.shutdownInterruptOk = true;
        }
        for (const id of local.knownChildren) {
          const c = local.sessions.get(id) as ChildState | undefined;
          if (c) {
            c.inFlightPrompts = 0;
            flushWaiters(c);
          }
        }
        await Promise.allSettled([nonAgyRun, agyRun]);
        return { op: "disposeReloadVsShutdown", reason: action.reason, ok: true };
      } finally {
        for (const id of local.knownChildren) {
          const c = local.sessions.get(id) as ChildState | undefined;
          if (c) {
            c.inFlightPrompts = 0;
            flushWaiters(c);
          }
        }
        await local.broker.dispose();
      }
    }

    if (action.op === "restoreBusyChildNoDuplicateResume") {
      const local = createBrokerApp();
      const childID = "busy-restore-c1";
      const busyTs = Date.now();
      const child: ChildState = {
        id: childID,
        parentID: "p1",
        agent: "explore",
        title: "busy restored task",
        model: { providerID: "openai", id: "gpt-5.4" },
        location: { directory: process.cwd() },
        metadata: {
          opencodeAgyClientSubagent: {
            parentSessionID: "p1",
            agent: "explore",
            runID: "restore-busy-run",
            model: "openai/gpt-5.4",
            description: "busy restored task",
          },
        },
        permissions: [],
        time: { busy: busyTs, idle: busyTs - 10 },
        inFlightPrompts: 1,
        messages: [],
        waiters: [],
      };
      try {
        local.sessions.set(childID, child);
        local.seededResumeChildIDs.add(childID);
        const storageKey = (local.broker as any).interruptedRunsStorageKey() as string;
        local.store.set(storageKey, {
          savedAt: busyTs - 5,
          reason: "reload",
          runs: [
            {
              runID: "restore-busy-run",
              parentSessionID: "p1",
              childSessionID: childID,
              parentCwd: process.cwd(),
              description: "busy restored task",
              agent: "explore",
              model: { providerID: "openai", id: "gpt-5.4" },
              readOnly: true,
            },
          ],
        });
        await Promise.all([
          local.broker.hydrateReloadCancelledChildren(),
          local.broker.restoreInterruptedRuns(),
        ]);
        const prompted = local.promptedSeededChildIDs.has(childID) || (local.childPromptCounts.get(childID) ?? 0) > 0;
        const attached = (local.broker as any).childRuns.has(childID);
        if (prompted || !attached) {
          app.restoreBusyChildIssue ??= `prompted=${prompted} attached=${attached}`;
          return { op: "restoreBusyChildNoDuplicateResume", ok: false };
        }
        app.restoreBusyChildOk = true;
        return { op: "restoreBusyChildNoDuplicateResume", ok: true };
      } finally {
        child.inFlightPrompts = 0;
        flushWaiters(child);
        await local.broker.dispose();
      }
    }

    if (action.op === "restoreInterrupted") {
      try {
        await app.broker.restoreInterruptedRuns();
      } catch (error) {
        if (!app.disposed) throw error;
      }
      const storageKey = (app.broker as any).interruptedRunsStorageKey() as string;
      const prompted = [...app.promptedSeededChildIDs];
      return {
        op: "restoreInterrupted",
        prompted,
        stored: app.store.has(storageKey),
        seededCount: app.seededResumeChildIDs.size,
        promptedSeededCount: prompted.filter((childSessionID) => app.seededResumeChildIDs.has(childSessionID)).length,
      };
    }

    if (action.op === "continueChild") {
      const targetChildID = app.knownChildren[action.childSlot];
      if (!targetChildID) {
        return {
          op: "continueChild",
          childSlot: action.childSlot,
          ok: false,
          errorCode: "NO_CHILD",
          wasDriftedBefore: false,
        };
      }
      const wasDriftedBefore = app.driftedChildren.has(targetChildID);
      const wasAgentDriftedBefore = app.agentDriftedChildren.has(targetChildID);
      const outcome = await callTool(app, "run", { description: "follow-up", prompt: "more work", sessionID: targetChildID });
      return {
        op: "continueChild",
        childSlot: action.childSlot,
        ok: outcome.ok,
        errorCode: outcome.errorCode,
        wasDriftedBefore,
        wasAgentDriftedBefore,
      };
    }

    if (action.op === "cancelChild") {
      const targetChildID = app.knownChildren[action.childSlot];
      if (!targetChildID) {
        return { op: "cancelChild", childSlot: action.childSlot, ok: false, errorCode: "NO_CHILD" };
      }
      const outcome = await callTool(app, "cancel", { sessionID: targetChildID });
      return { op: "cancelChild", childSlot: action.childSlot, ok: outcome.ok, errorCode: outcome.errorCode };
    }

    if (action.op === "issueChildCap") {
      const targetChildID = app.knownChildren[action.childSlot];
      if (!targetChildID) {
        return { op: "issueChildCap", childSlot: action.childSlot, ok: false, errorCode: "NO_CHILD" };
      }
      try {
        await app.broker.issueCapability(targetChildID, process.cwd(), "explore");
        app.recursiveCapIssued = true;
        return { op: "issueChildCap", childSlot: action.childSlot, ok: true, errorCode: null };
      } catch (error) {
        return { op: "issueChildCap", childSlot: action.childSlot, ok: false, errorCode: errorCodeOf(error) };
      }
    }

    if (action.op === "driftChildModel") {
      const targetChildID = app.knownChildren[action.childSlot];
      if (targetChildID) {
        const child = app.sessions.get(targetChildID) as ChildState | undefined;
        if (child) {
          child.model = { providerID: "agy-client", id: "gemini-pro-orchestrator-neon" };
          app.driftedChildren.add(targetChildID);
          await app.broker.handleEvent({
            type: "session.model.selected",
            data: { sessionID: targetChildID, model: child.model },
          });
        }
      }
      return { op: "driftChildModel", childSlot: action.childSlot };
    }

    if (action.op === "driftChildAgent") {
      const targetChildID = app.knownChildren[action.childSlot];
      if (targetChildID) {
        const child = app.sessions.get(targetChildID) as ChildState | undefined;
        if (child) {
          child.agent = "general";
          app.agentDriftedChildren.add(targetChildID);
        }
      }
      return { op: "driftChildAgent", childSlot: action.childSlot };
    }

    if (action.op === "reissueCap") {
      try {
        app.cap = await app.broker.issueCapability("p1", process.cwd(), action.parentAgent);
        return { op: "reissueCap", parentAgent: action.parentAgent, ok: true, errorCode: null };
      } catch (error) {
        return { op: "reissueCap", parentAgent: action.parentAgent, ok: false, errorCode: errorCodeOf(error) };
      }
    }

    if (action.op === "parentInterrupt") {
      await app.broker.handleEvent({ type: "session.execution.interrupted", data: { sessionID: "p1" } });
      return { op: "parentInterrupt" };
    }

    if (action.op === "toggleAgentListFault") {
      app.agentListFailing = !app.agentListFailing;
      await app.broker.handleEvent({ type: "agent.updated" });
      return { op: "toggleAgentListFault" };
    }

    if (action.op === "probeRestrictedServer") {
      const server = await app.broker.buildMcpServer("p2", process.cwd(), "restricted");
      if (server !== undefined) {
        app.restrictedGotServer = true;
      }
      return { op: "probeRestrictedServer", gotServer: server !== undefined };
    }

    if (action.op === "reloadAfterDispose") {
      let restoredCount = 0;
      let expectedCount = 0;
      try {
        for (const childSessionID of app.persistedBeforeDisposeChildIDs) {
          if (!app.sessions.has(childSessionID)) app.removedPersistedChildID ??= childSessionID;
        }
        app.broker = new SubagentBroker(makeBrokerContext(app), process.cwd());
        app.disposed = false;
        await app.broker.hydrateReloadCancelledChildren();
        await app.broker.start();
        app.cap = await app.broker.issueCapability("p1", process.cwd(), "build");
        await app.broker.restoreInterruptedRuns();
        for (const childSessionID of app.persistedBeforeDisposeChildIDs) {
          if (!app.sessions.has(childSessionID)) app.removedPersistedChildID ??= childSessionID;
        }
        expectedCount = app.persistedBeforeDisposeChildIDs.size;
        restoredCount = [...app.persistedBeforeDisposeChildIDs].filter((childSessionID) => app.sessions.has(childSessionID)).length;
        app.persistedBeforeDisposeChildIDs.clear();
      } catch (error) {
        if (!app.disposed) throw error;
      }
      return { op: "reloadAfterDispose", restoredCount, expectedCount };
    }

    app.disposed = true;
    await app.broker.dispose();
    const storageKey = (app.broker as any).interruptedRunsStorageKey() as string;
    const record = app.store.get(storageKey) as { runs?: unknown[] } | undefined;
    const runs = Array.isArray(record?.runs) ? record.runs : [];
    for (const item of runs) {
      if (!item || typeof item !== "object") continue;
      const run = item as any;
      const childSessionID = run.childSessionID;
      if (typeof childSessionID !== "string" || !childSessionID) continue;
      const child = app.sessions.get(childSessionID) as ChildState | undefined;
      const drifted =
        child !== undefined &&
        (child.parentID !== run.parentSessionID ||
          child.agent !== run.agent ||
          !run.model ||
          child.model.providerID !== run.model.providerID ||
          child.model.id !== run.model.id);
      if (drifted) continue;
      app.persistedBeforeDisposeChildIDs.add(childSessionID);
      if (!app.sessions.has(childSessionID) || app.removedChildIDs.has(childSessionID)) {
        app.removedPersistedChildID ??= childSessionID;
      }
    }
    return { op: "dispose" };
  },
  observe(app): BrokerSnapshot {
    const broker = app.broker as any;
    const runs = broker.runs as Map<string, any>;
    const childRuns = broker.childRuns as Map<string, any>;
    const parentRuns = broker.parentRuns as Map<string, Set<string>>;
    let orphanChildRun = false;
    for (const run of childRuns.values()) {
      if (!runs.has(run.runID)) orphanChildRun = true;
    }
    for (const runIDs of parentRuns.values()) {
      for (const runID of runIDs) {
        if (!runs.has(runID)) orphanChildRun = true;
      }
    }
    return {
      disposed: app.disposed,
      removedPersistedChildID: app.removedPersistedChildID,
      removedSettledChildID: app.removedSettledChildID,
      hooksRegistered: app.hooksRegistered,
      maxConcurrentPromptsPerChild: app.maxConcurrentPromptsPerChild,
      concurrentPromptChildID: app.concurrentPromptChildID,
      unexpectedRunError: app.unexpectedRunError,
      deniedChildCreated: app.deniedChildCreated,
      orchestratorChildCreated: app.orchestratorChildCreated,
      recursiveCapIssued: app.recursiveCapIssued,
      driftedChildPrompted: app.driftedChildPrompted,
      restrictedGotServer: app.restrictedGotServer,
      runsSize: runs.size,
      childRunsSize: childRuns.size,
      parentRunsSize: parentRuns.size,
      capabilitiesSize: broker.mcpServer.capabilities.size,
      orphanChildRun,
      knownChildrenCount: app.knownChildren.length,
      reconcileBusyChildOk: app.reconcileBusyChildOk,
      reconcileBusyChildIssue: app.reconcileBusyChildIssue,
      reloadDetachOk: app.reloadDetachOk,
      shutdownInterruptOk: app.shutdownInterruptOk,
      disposeReasonIssue: app.disposeReasonIssue,
      restoreBusyChildOk: app.restoreBusyChildOk,
      restoreBusyChildIssue: app.restoreBusyChildIssue,
    };
  },
  async close(app): Promise<void> {
    await app.broker.dispose();
  },
});

export default test<Action, undefined, { broker: typeof brokerHost }>({
  id: "subagent-broker",
  maxSteps: 16,
  concurrency: 3,
  cover: {
    "two-children-known": 5,
    "serialized-child-prompts": 10,
    "disposed-drained": 5,
  },
  hosts: { broker: brokerHost },
  choices(w): Choice<Action>[] {
    const snap = w.snapshots.broker;
    const options: Choice<Action>[] = [
      choice({ op: "runNew" }, 3),
      choice({ op: "runNewAgy" }, 3),
      choice({ op: "runOrchestratorRejected" }, 2),
      choice({ op: "runDenied" }, 2),
    ];
    for (const childSlot of [0, 1] as const) {
      if (snap.knownChildrenCount <= childSlot) continue;
      options.push(choice({ op: "continueChild", childSlot }, 3));
      options.push(choice({ op: "cancelChild", childSlot }, 2));
      options.push(choice({ op: "issueChildCap", childSlot }, 1));
      options.push(choice({ op: "driftChildModel", childSlot }, 1));
      options.push(choice({ op: "driftChildAgent", childSlot }, 1));
    }
    options.push(choice({ op: "runDuringRevoke" }, 2));
    options.push(choice({ op: "seedDriftedResumeAgent" }, 2));
    options.push(choice({ op: "seedDriftedResumeModel" }, 2));
    options.push(choice({ op: "restoreInterrupted" }, 3));
    options.push(choice({ op: "reconcileBusyChild" }, 2));
    options.push(choice({ op: "disposeReloadVsShutdown", reason: "reload" }, 2));
    options.push(choice({ op: "disposeReloadVsShutdown", reason: "shutdown" }, 2));
    options.push(choice({ op: "restoreBusyChildNoDuplicateResume" }, 2));
    options.push(choice({ op: "reissueCap", parentAgent: "build" }, 2));
    options.push(choice({ op: "reissueCap", parentAgent: "plan" }, 2));
    options.push(choice({ op: "parentInterrupt" }, 2));
    options.push(choice({ op: "toggleAgentListFault" }, 2));
    options.push(choice({ op: "probeRestrictedServer" }, 2));
    if (!snap.disposed) options.push(choice({ op: "dispose" }, 1));
    if (snap.disposed) options.push(choice({ op: "reloadAfterDispose" }, 3));
    return options;
  },
  async act(w, action) {
    w.hosts.broker.send(action);
  },
  reply(_w, sent, reply) {
    if (sent.action.op === "runDenied" && reply.op === "runDenied") {
      assert(!reply.ok, "denied-run-rejected", "runDenied succeeded despite permission denial");
    }
    if (sent.action.op === "runOrchestratorRejected" && reply.op === "runOrchestratorRejected") {
      assert(
        !reply.ok && (reply.errorCode === "MODEL_INVALID" || reply.errorCode === "DISPOSED"),
        "orchestrator-child-model-rejected",
        `expected MODEL_INVALID or DISPOSED for orchestrator child model, got ok=${reply.ok} code=${reply.errorCode}`,
      );
    }
    if (sent.action.op === "runDuringRevoke" && reply.op === "runDuringRevoke") {
      assert(reply.usedRevoke, "revoke-during-discover-race-exercised", "agent catalog stayed cached, so the revoke race never ran");
      assert(
        !reply.ok && reply.errorCode === "REVOKED",
        "revoked-capability-rejects-child-run",
        `expected REVOKED for a capability revoked during discovery, got ok=${reply.ok} code=${reply.errorCode}`,
      );
      assert(
        reply.childSessionID === null && !reply.childCreated,
        "revoked-capability-creates-no-child",
        "a child session was created for a capability revoked during discovery",
      );
    }
    if (sent.action.op === "runNew" && reply.op === "runNew") {
      if (reply.ok) {
        assert(
          typeof reply.childSessionID === "string" && reply.childSessionID.length > 0 && reply.errorCode === null,
          "run-new-success-returns-child-session",
          `runNew reported ok without a child session: ${JSON.stringify(reply)}`,
        );
      } else {
        assert(
          typeof reply.errorCode === "string" && reply.errorCode.length > 0,
          "run-new-failure-carries-error-code",
          `runNew failed without an error code: ${JSON.stringify(reply)}`,
        );
      }
    }
    if (sent.action.op === "runNewAgy" && reply.op === "runNewAgy") {
      if (reply.ok) {
        assert(
          typeof reply.childSessionID === "string" && reply.childSessionID.length > 0 && reply.errorCode === null,
          "run-new-agy-success-returns-child-session",
          `runNewAgy reported ok without a child session: ${JSON.stringify(reply)}`,
        );
      } else {
        assert(
          typeof reply.errorCode === "string" && reply.errorCode.length > 0,
          "run-new-agy-failure-carries-error-code",
          `runNewAgy failed without an error code: ${JSON.stringify(reply)}`,
        );
      }
    }
    if (sent.action.op === "cancelChild" && reply.op === "cancelChild") {
      assert(reply.childSlot === sent.action.childSlot, "cancel-child-slot-echoes-action", `cancelChild slot ${reply.childSlot} != sent slot ${sent.action.childSlot}`);
      if (reply.errorCode !== "NO_CHILD") {
        if (reply.ok) {
          assert(reply.errorCode === null, "cancel-child-success-has-no-error-code", `cancelChild ok with errorCode ${reply.errorCode}`);
        } else {
          assert(
            typeof reply.errorCode === "string" && reply.errorCode.length > 0,
            "cancel-child-failure-carries-error-code",
            `cancelChild failed without an error code: ${JSON.stringify(reply)}`,
          );
        }
      }
    }
    if (sent.action.op === "driftChildModel" && reply.op === "driftChildModel") {
      assert(reply.childSlot === sent.action.childSlot, "drift-child-model-slot-echoes-action", `driftChildModel slot ${reply.childSlot} != sent slot ${sent.action.childSlot}`);
    }
    if (sent.action.op === "driftChildAgent" && reply.op === "driftChildAgent") {
      assert(reply.childSlot === sent.action.childSlot, "drift-child-agent-slot-echoes-action", `driftChildAgent slot ${reply.childSlot} != sent slot ${sent.action.childSlot}`);
    }
    if (sent.action.op === "probeRestrictedServer" && reply.op === "probeRestrictedServer") {
      assert(!reply.gotServer, "restricted-agent-probe-gets-no-server", "buildMcpServer returned a server for the restricted primary agent");
    }
    if (sent.action.op === "restoreInterrupted" && reply.op === "restoreInterrupted") {
      assert(
        reply.promptedSeededCount === 0,
        "drifted-restored-child-not-prompted",
        `reload resume prompted ${reply.promptedSeededCount} seeded drifted child session(s) of ${reply.seededCount} seeded: ${reply.prompted.join(", ")}`,
      );
    }
    if (sent.action.op === "issueChildCap" && reply.op === "issueChildCap" && reply.errorCode !== "NO_CHILD") {
      assert(
        !reply.ok && (reply.errorCode === "DEPTH_LIMIT" || reply.errorCode === "DISPOSED"),
        "recursive-child-cap-rejected",
        `expected DEPTH_LIMIT or DISPOSED for child capability, got ok=${reply.ok} code=${reply.errorCode}`,
      );
    }
    if (sent.action.op === "continueChild" && reply.op === "continueChild" && reply.wasDriftedBefore) {
      assert(
        !reply.ok,
        "drifted-child-cannot-continue",
        `continueChild succeeded on drifted child slot ${reply.childSlot}`,
      );
    }
    if (sent.action.op === "continueChild" && reply.op === "continueChild" && reply.wasAgentDriftedBefore) {
      assert(
        !reply.ok && (reply.errorCode === "AGENT_DRIFT" || reply.errorCode === "BUSY" || reply.errorCode === "DISPOSED"),
        "agent-drifted-child-cannot-continue",
        `expected AGENT_DRIFT, BUSY, or DISPOSED on agent-drifted child slot ${reply.childSlot}, got ok=${reply.ok} code=${reply.errorCode}`,
      );
    }
    if (sent.action.op === "reloadAfterDispose" && reply.op === "reloadAfterDispose") {
      assert(
        reply.restoredCount === reply.expectedCount,
        "reload-after-dispose-restores-persisted-children",
        `restored ${reply.restoredCount} of ${reply.expectedCount} persisted child session(s) on reload`,
      );
    }
  },
  check(w) {
    const snap = w.snapshots.broker;
    if (snap.knownChildrenCount >= 2) w.collect("two-children-known");
    if (snap.maxConcurrentPromptsPerChild === 1) w.collect("serialized-child-prompts");
    if (snap.childRunsSize > 0 && snap.parentRunsSize > 0) w.collect("active-parent-child-runs");
    if (snap.disposed && snap.runsSize === 0 && snap.childRunsSize === 0 && snap.parentRunsSize === 0 && snap.capabilitiesSize === 0 && snap.hooksRegistered === 0) w.collect("disposed-drained");
    if (snap.reconcileBusyChildOk) w.collect("reconcile-busy-child");
    if (snap.reloadDetachOk) w.collect("reload-detach-non-agy");
    if (snap.shutdownInterruptOk) w.collect("shutdown-interrupt-non-agy");
    if (snap.restoreBusyChildOk) w.collect("restore-busy-child-no-dup");
    assert(
      snap.unexpectedRunError === null,
      "run-new-resolves-configured-subagent",
      `runNew failed with unexpected catalog/model error: ${snap.unexpectedRunError}`,
    );
    assert(
      !snap.deniedChildCreated,
      "denied-run-never-creates-child",
      "session.create was called for a subagent run whose approval was denied",
    );
    assert(
      !snap.orchestratorChildCreated,
      "orchestrator-run-never-creates-child",
      "session.create was called for an Antigravity Orchestrator subagent model",
    );
    assert(
      !snap.recursiveCapIssued,
      "no-recursive-child-capability",
      "issueCapability succeeded for a derived child session",
    );
    assert(
      !snap.driftedChildPrompted,
      "no-prompt-on-drifted-agy-model",
      "session.prompt ran on a child session whose model drifted to agy-client",
    );
    assert(
      snap.maxConcurrentPromptsPerChild <= 1,
      "at-most-one-concurrent-prompt-per-child",
      `saw ${snap.maxConcurrentPromptsPerChild} concurrent prompt(s) for child ${snap.concurrentPromptChildID ?? "?"}`,
    );
    assert(
      !snap.disposed || (snap.runsSize === 0 && snap.childRunsSize === 0 && snap.parentRunsSize === 0),
      "no-active-runs-after-dispose",
      `${snap.runsSize} run(s), ${snap.childRunsSize} child run(s), ${snap.parentRunsSize} parent run(s) after dispose`,
    );
    assert(
      !snap.disposed || snap.capabilitiesSize === 0,
      "no-capabilities-after-dispose",
      `${snap.capabilitiesSize} capability(ies) registered after dispose`,
    );
    assert(
      !snap.disposed || snap.hooksRegistered === 0,
      "no-hooks-after-dispose",
      `${snap.hooksRegistered} hook(s) registered after dispose`,
    );
    assert(
      !snap.orphanChildRun && snap.childRunsSize <= snap.runsSize,
      "consistent-run-maps",
      `orphan child run: ${snap.orphanChildRun}; childRuns=${snap.childRunsSize}, runs=${snap.runsSize}, parentRuns=${snap.parentRunsSize}`,
    );
    assert(
      !snap.restrictedGotServer,
      "restricted-agent-never-gets-subagent-server",
      "buildMcpServer returned an MCP server for restricted primary agent (or during ctx.agent.list() failure)",
    );
    assert(
      snap.removedPersistedChildID === null,
      "persisted-children-survive-dispose",
      `persisted interrupted child session was removed or missing: ${snap.removedPersistedChildID}`,
    );
    assert(
      snap.removedSettledChildID === null,
      "settled-child-never-removed",
      `session.remove was called for a settled child session: ${snap.removedSettledChildID}`,
    );
    assert(
      snap.reconcileBusyChildIssue === null,
      "reconcile-busy-child-adopts-and-drains",
      `reconcileBusyChild failed: ${snap.reconcileBusyChildIssue ?? ""}`,
    );
    assert(
      snap.disposeReasonIssue === null,
      "dispose-reload-detaches-non-agy-shutdown-interrupts",
      `disposeReloadVsShutdown failed: ${snap.disposeReasonIssue ?? ""}`,
    );
    assert(
      snap.restoreBusyChildIssue === null,
      "restore-busy-child-attaches-without-duplicate-resume",
      `restoreBusyChildNoDuplicateResume failed: ${snap.restoreBusyChildIssue ?? ""}`,
    );
  },
});
