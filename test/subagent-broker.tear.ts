import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { SubagentBroker, type SubagentCapability } from "../src/subagent-broker.js";
import { callSubagentTool, errorCodeOf, flushWaiters, makeGate, makeSubagentChildState, makeSubagentRunRecord, yieldTick } from "./helpers/mcp-harness.js";

type BrokerContext = ConstructorParameters<typeof SubagentBroker>[0];
type BrokerInternals = {
  readonly runs: { readonly size: number };
  readonly childRuns: { has(id: string): boolean };
  readonly interruptedRunsStorageKey: () => string;
};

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

const UNSETTLED_GUARD_SCENARIOS = ["cancel", "preserve", "deleteRace", "reconcile", "restore", "expiry"] as const;
type UnsettledGuardScenario = (typeof UNSETTLED_GUARD_SCENARIOS)[number];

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
  restoreShutdownAwaitingBgOk: boolean;
  restoreShutdownAwaitingBgIssue: string | null;
  permissionSyncIssue: string | null;
  parentSwitchOrchestratorOk: boolean;
  parentSwitchOrchestratorIssue: string | null;
  revokeCapOnlyPreservesRunsOk: boolean;
  revokeCapOnlyPreservesRunsIssue: string | null;
  restoredParentLifecycleOk: boolean;
  restoredParentLifecycleIssue: string | null;
  unsetModelAttachIssue: string | null;
  readonly unsettledGuardOk: Set<UnsettledGuardScenario>;
  unsettledGuardIssue: string | null;
  activeInterruptedWrites: number;
  maxConcurrentInterruptedWrites: number;
  discoveryFaultIssue: string | null;
  discoveryFaultProbes: number;
  discoveryFaultEpoch: number;
  unsetModelAttachActive: boolean;
  readonly hookRefs: Partial<Record<"evaluate" | "context" | "beforeTool", (event: any) => any>>;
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
  readonly restoreShutdownAwaitingBgOk: boolean;
  readonly restoreShutdownAwaitingBgIssue: string | null;
  readonly permissionSyncIssue: string | null;
  readonly parentSwitchOrchestratorOk: boolean;
  readonly parentSwitchOrchestratorIssue: string | null;
  readonly revokeCapOnlyPreservesRunsOk: boolean;
  readonly revokeCapOnlyPreservesRunsIssue: string | null;
  readonly restoredParentLifecycleOk: boolean;
  readonly restoredParentLifecycleIssue: string | null;
  readonly unsetModelAttachIssue: string | null;
  readonly unsettledGuardOk: readonly UnsettledGuardScenario[];
  readonly unsettledGuardIssue: string | null;
  readonly unsettledGuardsSize: number;
  readonly maxConcurrentInterruptedWrites: number;
  readonly discoveryFaultIssue: string | null;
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
  | { readonly op: "restoreShutdownAwaitingBg" }
  | { readonly op: "syncParentPermissions" }
  | { readonly op: "parentSwitchOrchestrator" }
  | { readonly op: "revokeCapOnlyPreservesActiveRuns" }
  | { readonly op: "restoredParentLifecycleWithoutCap" }
  | { readonly op: "unsettledGuard"; readonly scenario: UnsettledGuardScenario }
  | { readonly op: "continueChild"; readonly childSlot: 0 | 1 }
  | { readonly op: "cancelChild"; readonly childSlot: 0 | 1 }
  | { readonly op: "issueChildCap"; readonly childSlot: 0 | 1 }
  | { readonly op: "driftChildModel"; readonly childSlot: 0 | 1 }
  | { readonly op: "driftChildAgent"; readonly childSlot: 0 | 1 }
  | { readonly op: "reissueCap"; readonly parentAgent: "build" | "plan" }
  | { readonly op: "parentInterrupt" }
  | { readonly op: "toggleAgentListFault" }
  | { readonly op: "probeRestrictedServer" }
  | { readonly op: "probeDiscoveryFaultServer" }
  | { readonly op: "probeUnsetModelParentAttach" }
  | { readonly op: "persistInterrupted" }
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
  | { readonly op: "restoreShutdownAwaitingBg"; readonly ok: boolean }
  | { readonly op: "syncParentPermissions"; readonly ok: boolean }
  | { readonly op: "parentSwitchOrchestrator"; readonly ok: boolean }
  | { readonly op: "revokeCapOnlyPreservesActiveRuns"; readonly ok: boolean }
  | { readonly op: "restoredParentLifecycleWithoutCap"; readonly ok: boolean }
  | { readonly op: "unsettledGuard"; readonly scenario: UnsettledGuardScenario; readonly ok: boolean }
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
  | { readonly op: "probeDiscoveryFaultServer"; readonly ok: boolean }
  | { readonly op: "probeUnsetModelParentAttach"; readonly ok: boolean }
  | { readonly op: "persistInterrupted"; readonly ok: boolean }
  | { readonly op: "dispose" }
  | { readonly op: "reloadAfterDispose"; readonly restoredCount: number; readonly expectedCount: number };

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
  app.sessions.set("p3", {
    id: "p3",
    agent: "build",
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
        if (!key.startsWith("opencode-agy-client:interrupted-subagents")) {
          app.store.set(key, value);
          return;
        }
        app.activeInterruptedWrites += 1;
        app.maxConcurrentInterruptedWrites = Math.max(app.maxConcurrentInterruptedWrites, app.activeInterruptedWrites);
        try {
          await yieldTick();
          app.store.set(key, value);
        } finally {
          app.activeInterruptedWrites -= 1;
        }
      },
      async remove(key: string): Promise<void> {
        if (!key.startsWith("opencode-agy-client:interrupted-subagents")) {
          app.store.delete(key);
          return;
        }
        app.activeInterruptedWrites += 1;
        app.maxConcurrentInterruptedWrites = Math.max(app.maxConcurrentInterruptedWrites, app.activeInterruptedWrites);
        try {
          await yieldTick();
          app.store.delete(key);
        } finally {
          app.activeInterruptedWrites -= 1;
        }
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
      async update(input: any): Promise<void> {
        await yieldTick();
        const child = app.sessions.get(input.sessionID);
        if (child && Array.isArray(input.permissions)) child.permissions = input.permissions;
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
      hook: async (name?: string, cb?: (event: any) => any) => {
        if (name === "context" && cb) app.hookRefs.context = cb;
        return registerHook();
      },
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
      hook: async (_name?: string, cb?: (event: any) => any) => {
        if (cb) app.hookRefs.evaluate = cb;
        return registerHook();
      },
    },
    tool: {
      hook: async (_name?: string, cb?: (event: any) => any) => {
        if (cb) app.hookRefs.beforeTool = cb;
        return registerHook();
      },
    },
    agent: {
      async list(): Promise<{ data: any[] }> {
        await yieldTick();
        if (app.agentListFailing || app.discoveryFaultProbes > 0) {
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
    restoreShutdownAwaitingBgOk: false,
    restoreShutdownAwaitingBgIssue: null,
    permissionSyncIssue: null,
    parentSwitchOrchestratorOk: false,
    parentSwitchOrchestratorIssue: null,
    revokeCapOnlyPreservesRunsOk: false,
    revokeCapOnlyPreservesRunsIssue: null,
    restoredParentLifecycleOk: false,
    restoredParentLifecycleIssue: null,
    unsetModelAttachIssue: null,
    unsettledGuardOk: new Set(),
    unsettledGuardIssue: null,
    activeInterruptedWrites: 0,
    maxConcurrentInterruptedWrites: 0,
    discoveryFaultIssue: null,
    discoveryFaultProbes: 0,
    discoveryFaultEpoch: 0,
    unsetModelAttachActive: false,
    hookRefs: {},
  };
  app.broker = new SubagentBroker(makeBrokerContext(app), process.cwd());
  app.broker.setOnParentRunsDrained((parentID) => {
    app.drainedParents.push(parentID);
  });
  return app;
}

/** Drives one child through a failed settle on an isolated broker; returns a failure description, or null when guards behaved. */
async function probeUnsettledGuard(scenario: UnsettledGuardScenario): Promise<string | null> {
  const local = createBrokerApp();
  local.holdChildPrompts = true;
  // SAFETY: tear probe reads private guard state and swaps session fakes on this isolated broker.
  const broker: any = local.broker;
  const session = broker.ctx.session;
  const originalWait = session.wait;
  const originalRemove = session.remove;
  const settleGate = makeGate("unsettled-settle");
  let holdSettle = false;
  let cancelP: Promise<unknown> | undefined;
  const guardIssue = async (childID: string, expected: boolean): Promise<string | null> => {
    const event: any = { sessionID: childID, action: "edit", resources: ["src/index.ts"], effect: undefined };
    await local.hookRefs.evaluate!(event);
    let toolBlocked = false;
    try { await local.hookRefs.beforeTool!({ sessionID: childID, tool: "edit", args: { path: "src/index.ts" } }); } catch { toolBlocked = true; }
    const seen = { child: local.broker.isChildSession(childID), readOnly: local.broker.isReadOnlyChildSession(childID), denied: event.effect === "deny", toolBlocked };
    return Object.values(seen).every((value) => value === expected) ? null : `expected guarded=${expected}, saw ${JSON.stringify(seen)}`;
  };
  try {
    await local.broker.start();
    local.cap = await local.broker.issueCapability("p1", process.cwd(), "build");
    const started = await callSubagentTool(local, "run", { description: "unsettled task", prompt: "work", agent: "explore" });
    const childID = started.childSessionID;
    if (!started.ok || !childID) return `child did not start: ${started.errorCode}`;
    const run = broker.childRuns.get(childID);
    if (!run) return "started child has no active run";
    session.wait = async () => {
      if (holdSettle) { settleGate.markEntered(); await settleGate.releasePromise; }
      throw new Error("child did not settle");
    };
    session.remove = async () => { throw new Error("child could not be removed"); };

    if (scenario === "deleteRace") {
      holdSettle = true;
      cancelP = callSubagentTool(local, "cancel", { sessionID: childID });
      await settleGate.enteredPromise;
      const deleteP = local.broker.handleEvent({ type: "session.deleted", data: { sessionID: childID } });
      settleGate.release();
      await Promise.all([cancelP, deleteP]);
      return guardIssue(childID, false);
    }

    if (scenario === "preserve") await broker.cancelRun(run, "CANCELLED", "cancelled", { removeIfUnsettled: false });
    // A cancel requested through the tool marks the child settled, which makes restore skip it on purpose.
    else if (scenario === "restore") await broker.cancelRun(run, "PARENT_FAILED", "Parent session failed");
    else await callSubagentTool(local, "cancel", { sessionID: childID });
    if (broker.childRuns.has(childID)) return "cancelled run is still active";
    const retained = await guardIssue(childID, true);
    if (retained) return retained;
    if (!local.broker.ownsChildSession("p1", childID)) return "parent lost ownership of the unsettled child";

    if (scenario === "expiry") {
      const guard = broker.unsettledChildGuards.get(childID);
      broker.unsettledChildGuards.set(childID, { ...guard, retainedAt: guard.retainedAt - 24 * 60 * 60_000 });
      return guardIssue(childID, false);
    }

    if (scenario === "reconcile" || scenario === "restore") {
      session.wait = originalWait;
      session.remove = originalRemove;
      const child = local.sessions.get(childID) as ChildState;
      const now = Date.now();
      child.outcome = undefined;
      child.inFlightPrompts = 1;
      child.time = { busy: now, idle: now - 10 };
      if (scenario === "reconcile") await local.broker.reconcileActiveRuns("p1");
      else {
        local.store.set(broker.interruptedRunsStorageKey(), {
          savedAt: now - 5, reason: "reload",
          runs: [makeSubagentRunRecord({ runID: "unsettled-restore-run", childSessionID: childID, description: "unsettled task" })],
        });
        await local.broker.restoreInterruptedRuns();
      }
      if (!broker.childRuns.has(childID)) return "busy child was not adopted";
      if (broker.unsettledChildGuards.has(childID)) return "adoption kept the stale guard";
      child.time = { busy: now, idle: now + 1 };
      child.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "done" }] });
      child.inFlightPrompts = 0;
      flushWaiters(child);
      const deadline = Date.now() + 1_000;
      while (broker.childRuns.has(childID) && Date.now() < deadline) await new Promise<void>((resolve) => setTimeout(resolve, 5));
      return guardIssue(childID, false);
    }

    await local.broker.handleEvent({ type: "session.deleted", data: { sessionID: childID } });
    return guardIssue(childID, false);
  } finally {
    settleGate.release();
    await cancelP?.catch(() => undefined);
    session.wait = originalWait;
    session.remove = originalRemove;
    await local.broker.dispose();
  }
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
      const outcome = await callSubagentTool(app, "run", { description: "task", prompt: "do work", agent: "explore" });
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
      const outcome = await callSubagentTool(app, "run", {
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
      const outcome = await callSubagentTool(app, "run", {
        description: "orch task",
        prompt: "do orch work",
        agent: "explore",
        model: "agy-client/gemini-pro-orchestrator-neon",
      });
      return { op: "runOrchestratorRejected", ok: outcome.ok, errorCode: outcome.errorCode };
    }

    if (action.op === "runDenied") {
      const outcome = await callSubagentTool(app, "run", {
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
        const outcome = await callSubagentTool(local, "run", { description: "race task", prompt: "do work", agent: "explore" });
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
          makeSubagentRunRecord({ runID: "resume-run", childSessionID, description: "resumed task" }),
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
        const broker: any = local.broker;
        const adopted = broker.childRuns.has(childID) && local.broker.hasActiveRuns("p1");
        const foundPending = pending.some((p) => p.sessionID === childID);
        const promptsBeforeIdle = local.childPromptCounts.get(childID) ?? 0;
        const readOnly = broker.childRuns.get(childID)?.readOnly === true && local.broker.isReadOnlyChildSession(childID);
        if (!adopted || !foundPending || promptsBeforeIdle !== 0 || !readOnly) {
          app.reconcileBusyChildIssue ??= `adopted=${adopted} foundPending=${foundPending} prompts=${promptsBeforeIdle} readOnly=${readOnly}`;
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
        const nonAgyRun = callSubagentTool(local, "run", {
          description: "openai task",
          prompt: "do openai work",
          agent: "explore",
          model: "openai/gpt-5.4",
        });
        const agyRun = callSubagentTool(local, "run", {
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
      const child = makeSubagentChildState({
        id: childID,
        title: "busy restored task",
        metadata: { opencodeAgyClientSubagent: { parentSessionID: "p1", agent: "explore", runID: "restore-busy-run", model: "openai/gpt-5.4", description: "busy restored task" } },
        time: { busy: busyTs, idle: busyTs - 10 },
        inFlightPrompts: 1,
      }) as ChildState;
      const broker: any = local.broker;
      const ctx: any = broker.ctx;
      const originalGet = ctx.session.get.bind(ctx.session);
      let holdRestore = false;
      const restoreGate = makeGate("restore");
      ctx.session.get = async (input: any) => {
        if (holdRestore && input.sessionID === childID) {
          holdRestore = false;
          restoreGate.markEntered();
          await restoreGate.releasePromise;
        }
        return originalGet(input);
      };
      let restoreP: Promise<void> | undefined;
      try {
        local.sessions.set(childID, child);
        local.seededResumeChildIDs.add(childID);
        const storageKey = broker.interruptedRunsStorageKey() as string;
        local.store.set(storageKey, {
          savedAt: busyTs - 5,
          reason: "reload",
          runs: [
            makeSubagentRunRecord({ runID: "restore-busy-run", childSessionID: childID, agent: "explore", readOnly: false, description: "busy restored task" }),
          ],
        });
        await local.broker.start();
        await local.broker.hydrateReloadCancelledChildren();
        const pending = broker.pendingReloadRuns.has(childID) as boolean;
        holdRestore = true;
        restoreP = local.broker.restoreInterruptedRuns();
        await restoreGate.enteredPromise;
        const evaluate = local.hookRefs.evaluate;
        const prepare = local.hookRefs.context;
        const beforeTool = local.hookRefs.beforeTool;
        let denied = false;
        let stripped = false;
        let editBlocked = false;
        let agyBlocked = false;
        let sensitiveBlocked = false;
        try {
          if (evaluate) {
            const event: any = { sessionID: childID, action: "edit", resources: ["src/index.ts"], effect: undefined };
            await evaluate(event);
            denied = event.effect === "deny";
          }
          if (prepare) {
            const event: any = { sessionID: childID, tools: { edit: {}, read: {} } };
            prepare(event);
            stripped = Object.keys(event.tools).length === 1 && "read" in event.tools;
          }
          if (beforeTool) {
            try { await beforeTool({ sessionID: childID, tool: "edit", args: { path: "src/index.ts" } }); } catch { editBlocked = true; }
            try { await beforeTool({ sessionID: childID, tool: "shell", args: { command: "agy status" } }); } catch { agyBlocked = true; }
            try { await beforeTool({ sessionID: childID, tool: "shell", args: { command: "cat .env" } }); } catch { sensitiveBlocked = true; }
          }
        } catch {}
        restoreGate.release();
        await restoreP;
        const prompted = local.promptedSeededChildIDs.has(childID) || (local.childPromptCounts.get(childID) ?? 0) > 0;
        const attached = broker.childRuns.has(childID);
        const readOnly = broker.childRuns.get(childID)?.readOnly === true && local.broker.isReadOnlyChildSession(childID);
        if (!pending || !denied || !stripped || !editBlocked || !agyBlocked || !sensitiveBlocked || !readOnly || prompted || !attached) {
          app.restoreBusyChildIssue ??= `pending=${pending} denied=${denied} stripped=${stripped} editBlocked=${editBlocked} agyBlocked=${agyBlocked} sensitiveBlocked=${sensitiveBlocked} readOnly=${readOnly} prompted=${prompted} attached=${attached}`;
          return { op: "restoreBusyChildNoDuplicateResume", ok: false };
        }
        app.restoreBusyChildOk = true;
        return { op: "restoreBusyChildNoDuplicateResume", ok: true };
      } finally {
        holdRestore = false;
        restoreGate.release();
        await (restoreP ?? Promise.resolve()).catch(() => undefined);
        child.inFlightPrompts = 0;
        flushWaiters(child);
        await local.broker.dispose();
      }
    }

    if (action.op === "parentSwitchOrchestrator") {
      const local = createBrokerApp();
      local.holdChildPrompts = true;
      try {
        await local.broker.start();
        local.cap = await local.broker.issueCapability("p1", process.cwd(), "build");
        const started = await callSubagentTool(local, "run", {
          description: "orch revoke task",
          prompt: "work",
          agent: "explore",
        });
        const childID = started.childSessionID;
        const hadCap = (local.broker as any).mcpServer.capabilities.has("p1") as boolean;
        const activeBefore = local.broker.hasActiveRuns("p1");
        await local.broker.handleEvent({
          type: "session.model.selected",
          data: { sessionID: "p1", model: { providerID: "agy-client", id: "orchestrator-neon" } },
        });
        const hasCapAfter = (local.broker as any).mcpServer.capabilities.has("p1") as boolean;
        const activeAfter = local.broker.hasActiveRuns("p1");
        const interrupted = childID ? local.interruptedChildIDs.has(childID) : false;
        if (!started.ok || !childID || !hadCap || !activeBefore || hasCapAfter || activeAfter || !interrupted) {
          app.parentSwitchOrchestratorIssue ??= `ok=${started.ok} code=${started.errorCode} hadCap=${hadCap} activeBefore=${activeBefore} hasCapAfter=${hasCapAfter} activeAfter=${activeAfter} interrupted=${interrupted}`;
          return { op: "parentSwitchOrchestrator", ok: false };
        }
        app.parentSwitchOrchestratorOk = true;
        return { op: "parentSwitchOrchestrator", ok: true };
      } finally {
        local.holdChildPrompts = false;
        await local.broker.dispose();
      }
    }

    if (action.op === "revokeCapOnlyPreservesActiveRuns") {
      const local = createBrokerApp();
      local.holdChildPrompts = true;
      try {
        await local.broker.start();
        const firstCap = await local.broker.issueCapability("p1", process.cwd(), "build");
        local.cap = firstCap;
        const started = await callSubagentTool(local, "run", {
          description: "cap-only revoke task",
          prompt: "work",
          agent: "explore",
        });
        const childID = started.childSessionID;
        const activeBefore = local.broker.hasActiveRuns("p1");
        await local.broker.revokeSession("p1", { cancelActiveRuns: false });
        const brokerInternal = local.broker as unknown as { mcpServer: { capabilities: Map<string, unknown> } };
        const hasCapAfterRevoke = brokerInternal.mcpServer.capabilities.has("p1");
        const activeAfterRevoke = local.broker.hasActiveRuns("p1");
        const interruptedAfterRevoke = childID ? local.interruptedChildIDs.has(childID) : false;

        const rebuiltCap = await local.broker.issueCapability("p1", process.cwd(), "build");
        const rotatedCap = await local.broker.issueCapability("p1", process.cwd(), "plan");
        const tokenRotated = rotatedCap.token !== rebuiltCap.token;
        const activeAfterRotate = local.broker.hasActiveRuns("p1");
        const interruptedAfterRotate = childID ? local.interruptedChildIDs.has(childID) : false;

        await local.broker.revokeSession("p1");
        const hasCapAfterTerminal = brokerInternal.mcpServer.capabilities.has("p1");
        const activeAfterTerminal = local.broker.hasActiveRuns("p1");
        const interruptedAfterTerminal = childID ? local.interruptedChildIDs.has(childID) : false;

        if (
          !started.ok ||
          !childID ||
          !activeBefore ||
          hasCapAfterRevoke ||
          !activeAfterRevoke ||
          interruptedAfterRevoke ||
          !tokenRotated ||
          !activeAfterRotate ||
          interruptedAfterRotate ||
          hasCapAfterTerminal ||
          activeAfterTerminal ||
          !interruptedAfterTerminal
        ) {
          app.revokeCapOnlyPreservesRunsIssue ??= `ok=${started.ok} activeBefore=${activeBefore} hasCapAfterRevoke=${hasCapAfterRevoke} activeAfterRevoke=${activeAfterRevoke} intRevoke=${interruptedAfterRevoke} tokenRotated=${tokenRotated} activeAfterRotate=${activeAfterRotate} intRotate=${interruptedAfterRotate} hasCapAfterTerm=${hasCapAfterTerminal} activeAfterTerm=${activeAfterTerminal} intTerm=${interruptedAfterTerminal}`;
          return { op: "revokeCapOnlyPreservesActiveRuns", ok: false };
        }
        app.revokeCapOnlyPreservesRunsOk = true;
        return { op: "revokeCapOnlyPreservesActiveRuns", ok: true };
      } finally {
        local.holdChildPrompts = false;
        await local.broker.dispose();
      }
    }

    if (action.op === "restoredParentLifecycleWithoutCap") {
      for (const eventType of ["session.execution.interrupted", "session.deleted"] as const) {
        const local = createBrokerApp();
        local.holdChildPrompts = true;
        const childID = `restored-lc-${eventType === "session.deleted" ? "del" : "int"}`;
        const runID = `restored-lc-run-${eventType === "session.deleted" ? "del" : "int"}`;
        const busyTs = Date.now();
        const child: ChildState = {
          id: childID,
          parentID: "p1",
          agent: "explore",
          title: "restored lifecycle task",
          model: { providerID: "openai", id: "gpt-5.4" },
          location: { directory: process.cwd() },
          metadata: {
            opencodeAgyClientSubagent: {
              parentSessionID: "p1",
              agent: "explore",
              runID,
              model: "openai/gpt-5.4",
              description: "restored lifecycle task",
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
          const storageKey = (local.broker as any).interruptedRunsStorageKey() as string;
          local.store.set(storageKey, {
            savedAt: busyTs - 5,
            reason: "reload",
            runs: [
              makeSubagentRunRecord({ runID, childSessionID: childID, description: "restored lifecycle task" }),
            ],
          });
          await Promise.all([
            local.broker.hydrateReloadCancelledChildren(),
            local.broker.restoreInterruptedRuns(),
          ]);
          const hasCap = (local.broker as any).mcpServer.capabilities.has("p1") as boolean;
          const activeBefore = local.broker.hasActiveRuns("p1");
          await local.broker.handleEvent({ type: eventType, data: { sessionID: "p1" } });
          const activeAfter = local.broker.hasActiveRuns("p1");
          const childAttachedAfter = (local.broker as any).childRuns.has(childID) as boolean;
          const interrupted = local.interruptedChildIDs.has(childID);
          if (hasCap || !activeBefore || activeAfter || childAttachedAfter || !interrupted) {
            app.restoredParentLifecycleIssue ??= `event=${eventType} hasCap=${hasCap} activeBefore=${activeBefore} activeAfter=${activeAfter} childAttachedAfter=${childAttachedAfter} interrupted=${interrupted}`;
            return { op: "restoredParentLifecycleWithoutCap", ok: false };
          }
        } finally {
          child.inFlightPrompts = 0;
          flushWaiters(child);
          await local.broker.dispose();
        }
      }
      app.restoredParentLifecycleOk = true;
      return { op: "restoredParentLifecycleWithoutCap", ok: true };
    }

    if (action.op === "syncParentPermissions") {
      const local = createBrokerApp();
      const internals = local.broker as unknown as BrokerInternals;
      const childID = "permission-sync-c1";
      const child = makeSubagentChildState({
        id: childID,
        metadata: { opencodeAgyClientSubagent: { parentSessionID: "p1", agent: "explore", runID: "permission-sync-run", model: "openai/gpt-5.4" } },
        permissions: [{ action: "read", resource: "stale/**", effect: "deny" }],
      });
      try {
        await local.broker.start();
        local.cap = await local.broker.issueCapability("p1", process.cwd(), "build");
        local.sessions.set(childID, child);
        const parent = local.sessions.get("p1");
        parent.permissions = [{ action: "read", resource: "continued/**", effect: "deny" }];
        const outcome = await callSubagentTool(local, "run", { description: "follow-up", prompt: "more work", sessionID: childID });
        const continued = JSON.stringify(local.sessions.get(childID).permissions);
        if (!outcome.ok || continued !== JSON.stringify(parent.permissions)) {
          app.permissionSyncIssue ??= `continuation ok=${outcome.ok} code=${outcome.errorCode} permissions=${continued}`;
        }
        const deadline = Date.now() + 1_000;
        while (internals.runs.size > 0 && Date.now() < deadline) {
          await new Promise<void>((resolve) => setTimeout(resolve, 5));
        }
        parent.permissions = [{ action: "read", resource: "resumed/**", effect: "deny" }];
        const storageKey = internals.interruptedRunsStorageKey();
        local.store.set(storageKey, {
          savedAt: Date.now(),
          runs: [makeSubagentRunRecord({ runID: "permission-sync-run", childSessionID: childID, description: "resumed task" })],
        });
        await local.broker.restoreInterruptedRuns();
        const resumed = JSON.stringify(local.sessions.get(childID).permissions);
        const promptCount = local.childPromptCounts.get(childID) ?? 0;
        if (resumed !== JSON.stringify(parent.permissions) || promptCount !== 2) {
          app.permissionSyncIssue ??= `resume promptCount=${promptCount} permissions=${resumed}`;
        }
        parent.permissions = [{ action: "shell", resource: "*", effect: "deny" }];
        const adoptedIDs = ["permission-sync-busy", "permission-sync-background"];
        for (const id of adoptedIDs) {
          const busy = id === "permission-sync-busy";
          local.sessions.set(id, makeSubagentChildState({
            id,
            metadata: { opencodeAgyClientSubagent: { parentSessionID: "p1", agent: "explore", runID: `${id}-run`, model: "openai/gpt-5.4" } },
            permissions: [{ action: "shell", resource: "*", effect: "allow" }],
            time: busy ? { busy: Date.now() } : { idle: Date.now() - 1_000 },
            inFlightPrompts: busy ? 1 : 0,
          }));
        }
        local.store.set(storageKey, {
          savedAt: Date.now(),
          reason: "reload",
          runs: adoptedIDs.map((id) => makeSubagentRunRecord({
            runID: `${id}-run`, childSessionID: id, description: id,
            ...(id === "permission-sync-background" ? { awaitingBackground: true, priorAssistantCount: 0, backgroundJobs: [["shell:sh_1", { kind: "shell", label: "sleep", shellID: "sh_1" }]] } : {}),
          })),
        });
        await local.broker.restoreInterruptedRuns();
        for (const id of adoptedIDs) {
          const adopted = JSON.stringify(local.sessions.get(id).permissions);
          const attached = internals.childRuns.has(id);
          if (adopted !== JSON.stringify(parent.permissions) || !attached || local.childPromptCounts.has(id)) {
            app.permissionSyncIssue ??= `adopted ${id} attached=${attached} prompted=${local.childPromptCounts.has(id)} permissions=${adopted}`;
          }
        }
        return { op: "syncParentPermissions", ok: app.permissionSyncIssue === null };
      } finally {
        await local.broker.dispose();
      }
    }

    if (action.op === "unsettledGuard") {
      const issue = await probeUnsettledGuard(action.scenario);
      if (issue) app.unsettledGuardIssue ??= `${action.scenario}: ${issue}`;
      else app.unsettledGuardOk.add(action.scenario);
      return { op: "unsettledGuard", scenario: action.scenario, ok: issue === null };
    }

    if (action.op === "restoreShutdownAwaitingBg") {
      const local = createBrokerApp();
      const childID = "shutdown-bg-c1";
      const savedAt = Date.now() - 5 * 60_000;
      let capturedText = "";
      const localCtx = (local.broker as any).ctx;
      const originalSynthetic = localCtx.session.synthetic.bind(localCtx.session);
      localCtx.session.synthetic = async (input: any) => {
        capturedText = String(input?.text ?? "");
        return originalSynthetic(input);
      };
      const child: ChildState = {
        id: childID,
        parentID: "p1",
        agent: "explore",
        title: "shutdown bg task",
        model: { providerID: "openai", id: "gpt-5.4" },
        location: { directory: process.cwd() },
        metadata: {
          opencodeAgyClientSubagent: {
            parentSessionID: "p1",
            agent: "explore",
            runID: "restore-shutdown-bg-run",
            model: "openai/gpt-5.4",
            description: "shutdown bg task",
          },
        },
        permissions: [],
        time: { idle: savedAt - 10 },
        inFlightPrompts: 0,
        messages: [],
        waiters: [],
      };
      try {
        local.sessions.set(childID, child);
        const storageKey = (local.broker as any).interruptedRunsStorageKey() as string;
        local.store.set(storageKey, {
          savedAt,
          reason: "shutdown",
          runs: [
            {
              ...makeSubagentRunRecord({ runID: "restore-shutdown-bg-run", childSessionID: childID, description: "shutdown bg task" }),
              awaitingBackground: true,
              backgroundJobs: [["shell:sh_tear_shutdown", { kind: "shell", label: "sleep", shellID: "sh_tear_shutdown" }]],
            },
          ],
        });
        await local.broker.restoreInterruptedRuns();
        const deadline = Date.now() + 1_000;
        while ((local.broker as any).runs.size > 0 && Date.now() < deadline) {
          await new Promise<void>((resolve) => setTimeout(resolve, 5));
        }
        const promptCount = local.childPromptCounts.get(childID) ?? 0;
        const remainingRuns = (local.broker as any).runs.size as number;
        if (promptCount !== 1 || !capturedText.includes("background jobs were terminated") || remainingRuns !== 0) {
          app.restoreShutdownAwaitingBgIssue ??= `promptCount=${promptCount} remainingRuns=${remainingRuns} text=${capturedText}`;
          return { op: "restoreShutdownAwaitingBg", ok: false };
        }
        app.restoreShutdownAwaitingBgOk = true;
        return { op: "restoreShutdownAwaitingBg", ok: true };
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
      const outcome = await callSubagentTool(app, "run", { description: "follow-up", prompt: "more work", sessionID: targetChildID });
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
      const outcome = await callSubagentTool(app, "cancel", { sessionID: targetChildID });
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
      app.discoveryFaultEpoch += 1;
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

    if (action.op === "probeDiscoveryFaultServer") {
      const broker = app.broker;
      if (app.disposed || !broker.isEnabled) return { op: "probeDiscoveryFaultServer", ok: true };
      const mcp = (broker as any).mcpServer as { capabilities: Map<string, unknown> };
      let ok = false;
      app.discoveryFaultProbes += 1;
      app.discoveryFaultEpoch += 1;
      try {
        await broker.issueCapability("p3", process.cwd(), "build");
        await broker.handleEvent({ type: "agent.updated" });
        const server = await broker.buildMcpServer("p3", process.cwd(), "build");
        const hasCapAfter = mcp.capabilities.has("p3");
        ok = app.disposed || !broker.isEnabled || broker !== app.broker || (server === undefined && hasCapAfter);
      } catch {
        ok = app.disposed || !broker.isEnabled;
      } finally {
        app.discoveryFaultProbes -= 1;
        await broker.handleEvent({ type: "agent.updated" }).catch(() => {});
      }
      if (!ok && !app.discoveryFaultIssue) app.discoveryFaultIssue = "discovery fault revoked p3 capability or returned a server";
      return { op: "probeDiscoveryFaultServer", ok };
    }

    if (action.op === "probeUnsetModelParentAttach") {
      const broker = app.broker;
      const unavailable = () => app.disposed || !broker.isEnabled || broker !== app.broker || app.agentListFailing;
      if (unavailable() || app.discoveryFaultProbes > 0 || app.unsetModelAttachActive) {
        return { op: "probeUnsetModelParentAttach", ok: true };
      }
      const epoch = app.discoveryFaultEpoch;
      const transient = () => app.discoveryFaultProbes > 0 || app.discoveryFaultEpoch !== epoch;
      const fail = (message: string): { readonly op: "probeUnsetModelParentAttach"; readonly ok: boolean } => {
        if (unavailable() || transient()) return { op: "probeUnsetModelParentAttach", ok: true };
        app.unsetModelAttachIssue ??= message;
        return { op: "probeUnsetModelParentAttach", ok: false };
      };
      const buildServer = async (modelID: string) => {
        let server: Awaited<ReturnType<SubagentBroker["buildMcpServer"]>> | undefined = undefined;
        for (let attempt = 0; attempt < 20; attempt += 1) {
          if (unavailable() || transient()) return { skipped: true, server: undefined };
          server = await broker.buildMcpServer("p-unset", process.cwd(), "build", modelID);
          if (server !== undefined) return { skipped: false, server };
          if (unavailable() || transient()) return { skipped: true, server: undefined };
          await yieldTick();
        }
        return { skipped: false, server };
      };
      // SAFETY: tear probe inspects private mcpServer capabilities map to verify activeTurnModelID storage.
      const mcp = (broker as any).mcpServer as { capabilities: Map<string, SubagentCapability> };
      let childID: string | null = null;
      let rpcId = 0;
      app.unsetModelAttachActive = true;
      try {
        app.sessions.set("p-unset", {
          id: "p-unset",
          agent: "build",
          model: undefined,
          location: { directory: process.cwd() },
          permissions: [],
        });
        const first = await buildServer("gemini-4-neon");
        if (first.skipped) return { op: "probeUnsetModelParentAttach", ok: true };
        const cap = mcp.capabilities.get("p-unset");
        if (first.server === undefined || cap?.activeTurnModelID !== "gemini-4-neon") {
          return fail(`server=${first.server !== undefined} activeTurnModelID=${String(cap?.activeTurnModelID)}`);
        }
        const target = { broker, cap, nextRpcId: rpcId };
        const outcome = await callSubagentTool(target, "run", { description: "unset model attach task", prompt: "do work", agent: "explore" });
        rpcId = target.nextRpcId;
        childID = outcome.childSessionID;
        if (!outcome.ok) return fail(`runOk=${outcome.ok} code=${outcome.errorCode}`);
        const child = childID ? (app.sessions.get(childID) as ChildState | undefined) : undefined;
        if (child) {
          child.inFlightPrompts = 0;
          flushWaiters(child);
        }
        let unsupportedCode = "RESOLVED";
        try {
          await broker.buildMcpServer("p-unset", process.cwd(), "build", "gemini-pro-orchestrator-neon");
        } catch (error) {
          unsupportedCode = errorCodeOf(error);
        }
        if (unsupportedCode !== "MODEL_UNSUPPORTED") return fail(`orchestratorCode=${unsupportedCode}`);
        const reattach = await buildServer("gemini-4-neon");
        if (reattach.skipped) return { op: "probeUnsetModelParentAttach", ok: true };
        const reCap = mcp.capabilities.get("p-unset");
        if (reattach.server === undefined || !reCap) {
          return fail(`reattachServer=${reattach.server !== undefined} reCap=${Boolean(reCap)}`);
        }
        const parent = app.sessions.get("p-unset");
        if (!parent) return fail("p-unset session missing before model mutation");
        parent.model = { providerID: "openai", id: "gpt-5.4" };
        const mismatchTarget = { broker, cap: reCap, nextRpcId: rpcId };
        const mismatch = await callSubagentTool(mismatchTarget, "run", { description: "unset model mismatch task", prompt: "do work", agent: "explore" });
        rpcId = mismatchTarget.nextRpcId;
        if (mismatch.ok || mismatch.errorCode !== "PROVIDER_MISMATCH") {
          return fail(`mismatchOk=${mismatch.ok} mismatchCode=${mismatch.errorCode}`);
        }
        return { op: "probeUnsetModelParentAttach", ok: true };
      } catch (error) {
        return fail(`threw=${errorCodeOf(error)}`);
      } finally {
        if (childID) {
          const child = app.sessions.get(childID) as ChildState | undefined;
          if (child) {
            child.inFlightPrompts = 0;
            flushWaiters(child);
          }
        }
        await broker.revokeSession("p-unset").catch(() => {});
        if (childID) {
          const childIndex = app.knownChildren.indexOf(childID);
          if (childIndex >= 0) app.knownChildren.splice(childIndex, 1);
          app.sessions.delete(childID);
        }
        app.sessions.delete("p-unset");
        app.unsetModelAttachActive = false;
      }
    }

    if (action.op === "persistInterrupted") {
      try {
        await app.broker.persistInterruptedRuns({ reason: app.nextChildId % 2 === 0 ? "reload" : "shutdown" });
        return { op: "persistInterrupted", ok: true };
      } catch {
        return { op: "persistInterrupted", ok: false };
      }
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
      restoreShutdownAwaitingBgOk: app.restoreShutdownAwaitingBgOk,
      restoreShutdownAwaitingBgIssue: app.restoreShutdownAwaitingBgIssue,
      permissionSyncIssue: app.permissionSyncIssue,
      parentSwitchOrchestratorOk: app.parentSwitchOrchestratorOk,
      parentSwitchOrchestratorIssue: app.parentSwitchOrchestratorIssue,
      revokeCapOnlyPreservesRunsOk: app.revokeCapOnlyPreservesRunsOk,
      revokeCapOnlyPreservesRunsIssue: app.revokeCapOnlyPreservesRunsIssue,
      restoredParentLifecycleOk: app.restoredParentLifecycleOk,
      restoredParentLifecycleIssue: app.restoredParentLifecycleIssue,
      unsetModelAttachIssue: app.unsetModelAttachIssue,
      unsettledGuardOk: [...app.unsettledGuardOk],
      unsettledGuardIssue: app.unsettledGuardIssue,
      unsettledGuardsSize: broker.unsettledChildGuards.size,
      maxConcurrentInterruptedWrites: app.maxConcurrentInterruptedWrites,
      discoveryFaultIssue: app.discoveryFaultIssue,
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
    options.push(choice({ op: "restoreShutdownAwaitingBg" }, 2));
    options.push(choice({ op: "syncParentPermissions" }, 2));
    options.push(choice({ op: "parentSwitchOrchestrator" }, 2));
    options.push(choice({ op: "revokeCapOnlyPreservesActiveRuns" }, 2));
    options.push(choice({ op: "restoredParentLifecycleWithoutCap" }, 2));
    for (const scenario of UNSETTLED_GUARD_SCENARIOS) options.push(choice({ op: "unsettledGuard", scenario }, 1));
    options.push(choice({ op: "reissueCap", parentAgent: "build" }, 2));
    options.push(choice({ op: "reissueCap", parentAgent: "plan" }, 2));
    options.push(choice({ op: "parentInterrupt" }, 2));
    options.push(choice({ op: "toggleAgentListFault" }, 2));
    options.push(choice({ op: "probeRestrictedServer" }, 2));
    if (!snap.disposed) {
      options.push(choice({ op: "probeDiscoveryFaultServer" }, 2));
      options.push(choice({ op: "probeUnsetModelParentAttach" }, 2));
      options.push(choice({ op: "persistInterrupted" }, 3));
    }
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
    if (sent.action.op === "probeDiscoveryFaultServer" && reply.op === "probeDiscoveryFaultServer") {
      assert(reply.ok, "discovery-fault-does-not-revoke", "discovery failure during buildMcpServer revoked an active capability or running subagent");
    }
    if (sent.action.op === "probeUnsetModelParentAttach" && reply.op === "probeUnsetModelParentAttach") {
      assert(reply.ok, "unset-model-parent-attach-probe-succeeds", "probeUnsetModelParentAttach failed to exercise unset-model parent attach");
    }
    if (sent.action.op === "persistInterrupted" && reply.op === "persistInterrupted") {
      assert(reply.ok, "persist-interrupted-runs-resolves", "persistInterruptedRuns rejected during concurrent execution");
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
    if (snap.restoreShutdownAwaitingBgOk) w.collect("restore-shutdown-awaiting-bg");
    if (snap.parentSwitchOrchestratorOk) w.collect("parent-switch-orchestrator");
    if (snap.revokeCapOnlyPreservesRunsOk) w.collect("revoke-cap-only-preserves-runs");
    if (snap.restoredParentLifecycleOk) w.collect("restored-parent-lifecycle-without-cap");
    for (const scenario of snap.unsettledGuardOk) w.collect(`unsettled-guard-${scenario}`);
    assert(
      snap.unsettledGuardIssue === null,
      "unsettled-child-guard-lifecycle",
      `unsettledGuard failed: ${snap.unsettledGuardIssue ?? ""}`,
    );
    assert(
      snap.unsettledGuardsSize <= 100 && (!snap.disposed || snap.unsettledGuardsSize === 0),
      "unsettled-guards-bounded",
      `${snap.unsettledGuardsSize} unsettled guard(s) retained (disposed=${snap.disposed})`,
    );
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
      snap.maxConcurrentInterruptedWrites <= 1,
      "interrupted-storage-writes-serialized",
      `interrupted storage writes overlapped: maxConcurrentInterruptedWrites=${snap.maxConcurrentInterruptedWrites}`,
    );
    assert(
      snap.discoveryFaultIssue === null,
      "discovery-fault-never-revokes-healthy-runs",
      `discovery fault non-revocation failed: ${snap.discoveryFaultIssue ?? ""}`,
    );
    assert(
      snap.restoreBusyChildIssue === null,
      "restore-busy-child-attaches-without-duplicate-resume",
      `restoreBusyChildNoDuplicateResume failed: ${snap.restoreBusyChildIssue ?? ""}`,
    );
    assert(
      snap.restoreShutdownAwaitingBgIssue === null,
      "restore-shutdown-awaiting-bg-resumes-and-settles",
      `restoreShutdownAwaitingBg failed: ${snap.restoreShutdownAwaitingBgIssue ?? ""}`,
    );
    assert(
      snap.permissionSyncIssue === null,
      "child-permissions-follow-parent-on-continue-and-resume",
      `syncParentPermissions failed: ${snap.permissionSyncIssue ?? ""}`,
    );
    assert(
      snap.parentSwitchOrchestratorIssue === null,
      "parent-switch-orchestrator-revokes-cap-and-runs",
      `parentSwitchOrchestrator failed: ${snap.parentSwitchOrchestratorIssue ?? ""}`,
    );
    assert(
      snap.revokeCapOnlyPreservesRunsIssue === null,
      "revoke-cap-only-preserves-active-runs",
      `revokeCapOnlyPreservesActiveRuns failed: ${snap.revokeCapOnlyPreservesRunsIssue ?? ""}`,
    );
    assert(
      snap.restoredParentLifecycleIssue === null,
      "restored-parent-lifecycle-cancels-without-cap",
      `restoredParentLifecycleWithoutCap failed: ${snap.restoredParentLifecycleIssue ?? ""}`,
    );
    assert(
      snap.unsetModelAttachIssue === null,
      "unset-model-parent-attaches-with-turn-model",
      `unsetModelParentAttach failed: ${snap.unsetModelAttachIssue ?? ""}`,
    );
  },
});
