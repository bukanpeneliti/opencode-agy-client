import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { SubagentBroker, type SubagentCapability } from "../src/subagent-broker.js";

type BrokerContext = ConstructorParameters<typeof SubagentBroker>[0];

const DENIED_DESCRIPTION = "deny-this-subagent";

interface ChildState {
  readonly id: string;
  readonly parentID: string;
  readonly agent: string;
  model: { readonly providerID: string; readonly id: string };
  readonly location: { readonly directory: string };
  readonly metadata: Record<string, unknown>;
  readonly permissions: readonly unknown[];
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
  readonly knownChildren: string[];
  readonly driftedChildren: Set<string>;
  maxConcurrentPromptsPerChild: number;
  concurrentPromptChildID: string | null;
  unexpectedRunError: string | null;
  deniedChildCreated: boolean;
  recursiveCapIssued: boolean;
  driftedChildPrompted: boolean;
  agentListFailing: boolean;
  restrictedGotServer: boolean;
}

interface BrokerSnapshot {
  readonly disposed: boolean;
  readonly hooksRegistered: number;
  readonly maxConcurrentPromptsPerChild: number;
  readonly concurrentPromptChildID: string | null;
  readonly unexpectedRunError: string | null;
  readonly deniedChildCreated: boolean;
  readonly recursiveCapIssued: boolean;
  readonly driftedChildPrompted: boolean;
  readonly restrictedGotServer: boolean;
  readonly runsSize: number;
  readonly childRunsSize: number;
  readonly parentRunsSize: number;
  readonly capabilitiesSize: number;
  readonly orphanChildRun: boolean;
  readonly knownChildrenCount: number;
}

type Action =
  | { readonly op: "runNew" }
  | { readonly op: "runDenied" }
  | { readonly op: "continueChild"; readonly childSlot: 0 | 1 }
  | { readonly op: "cancelChild"; readonly childSlot: 0 | 1 }
  | { readonly op: "issueChildCap"; readonly childSlot: 0 | 1 }
  | { readonly op: "driftChildModel"; readonly childSlot: 0 | 1 }
  | { readonly op: "reissueCap"; readonly parentAgent: "build" | "plan" }
  | { readonly op: "parentInterrupt" }
  | { readonly op: "toggleAgentListFault" }
  | { readonly op: "probeRestrictedServer" }
  | { readonly op: "dispose" };

type Reply =
  | { readonly op: "runNew"; readonly ok: boolean; readonly childSessionID: string | null; readonly errorCode: string | null }
  | { readonly op: "runDenied"; readonly ok: boolean; readonly errorCode: string | null }
  | {
      readonly op: "continueChild";
      readonly childSlot: 0 | 1;
      readonly ok: boolean;
      readonly errorCode: string | null;
      readonly wasDriftedBefore: boolean;
    }
  | { readonly op: "cancelChild"; readonly childSlot: 0 | 1; readonly ok: boolean; readonly errorCode: string | null }
  | { readonly op: "issueChildCap"; readonly childSlot: 0 | 1; readonly ok: boolean; readonly errorCode: string | null }
  | { readonly op: "driftChildModel"; readonly childSlot: 0 | 1 }
  | { readonly op: "reissueCap"; readonly parentAgent: "build" | "plan"; readonly ok: boolean; readonly errorCode: string | null }
  | { readonly op: "parentInterrupt" }
  | { readonly op: "toggleAgentListFault" }
  | { readonly op: "probeRestrictedServer" }
  | { readonly op: "dispose" };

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
      async create(input: any): Promise<any> {
        await yieldTick();
        if (input.title === DENIED_DESCRIPTION) {
          app.deniedChildCreated = true;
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
        const child = app.sessions.get(sessionID) as ChildState | undefined;
        if (!child) throw new Error(`session ${sessionID} not found`);
        if (child.model.providerID === "agy-client") {
          app.driftedChildPrompted = true;
        }
        child.inFlightPrompts += 1;
        app.maxConcurrentPromptsPerChild = Math.max(app.maxConcurrentPromptsPerChild, child.inFlightPrompts);
        if (child.inFlightPrompts > 1) app.concurrentPromptChildID = sessionID;
        await yieldTick();
        await yieldTick();
        if (child.outcome !== "interrupted") {
          child.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "ok" }] });
        }
        child.inFlightPrompts -= 1;
        flushWaiters(child);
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
        const child = app.sessions.get(sessionID) as ChildState | undefined;
        if (child) {
          child.outcome = "interrupted";
          flushWaiters(child);
        }
        await yieldTick();
      },
      async remove({ sessionID }: { readonly sessionID: string }): Promise<void> {
        const child = app.sessions.get(sessionID) as ChildState | undefined;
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
        return { data: [{ providerID: "openai", id: "gpt-5.4", type: "chat" }] };
      },
      async default(): Promise<{ data: any }> {
        await yieldTick();
        return { data: { providerID: "openai", id: "gpt-5.4" } };
      },
    },
  };
}

const brokerHost = host<BrokerApp, Action, Reply, BrokerSnapshot>({
  async open(): Promise<BrokerApp> {
    const app: BrokerApp = {
      broker: undefined as unknown as SubagentBroker,
      cap: undefined as unknown as SubagentCapability,
      disposed: false,
      hooksRegistered: 0,
      nextChildId: 0,
      nextRpcId: 0,
      store: new Map(),
      sessions: new Map(),
      knownChildren: [],
      driftedChildren: new Set(),
      maxConcurrentPromptsPerChild: 0,
      concurrentPromptChildID: null,
      unexpectedRunError: null,
      deniedChildCreated: false,
      recursiveCapIssued: false,
      driftedChildPrompted: false,
      agentListFailing: false,
      restrictedGotServer: false,
    };
    app.broker = new SubagentBroker(makeBrokerContext(app), process.cwd());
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

    if (action.op === "runDenied") {
      const outcome = await callTool(app, "run", {
        description: DENIED_DESCRIPTION,
        prompt: "do denied work",
        agent: "explore",
      });
      return { op: "runDenied", ok: outcome.ok, errorCode: outcome.errorCode };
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
      const outcome = await callTool(app, "run", { description: "follow-up", prompt: "more work", sessionID: targetChildID });
      return {
        op: "continueChild",
        childSlot: action.childSlot,
        ok: outcome.ok,
        errorCode: outcome.errorCode,
        wasDriftedBefore,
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
          child.model = { providerID: "agy-client", id: "gemini-4-neon" };
          app.driftedChildren.add(targetChildID);
          await app.broker.handleEvent({
            type: "session.model.selected",
            data: { sessionID: targetChildID, model: child.model },
          });
        }
      }
      return { op: "driftChildModel", childSlot: action.childSlot };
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
      return { op: "probeRestrictedServer" };
    }

    app.disposed = true;
    await app.broker.dispose();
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
      hooksRegistered: app.hooksRegistered,
      maxConcurrentPromptsPerChild: app.maxConcurrentPromptsPerChild,
      concurrentPromptChildID: app.concurrentPromptChildID,
      unexpectedRunError: app.unexpectedRunError,
      deniedChildCreated: app.deniedChildCreated,
      recursiveCapIssued: app.recursiveCapIssued,
      driftedChildPrompted: app.driftedChildPrompted,
      restrictedGotServer: app.restrictedGotServer,
      runsSize: runs.size,
      childRunsSize: childRuns.size,
      parentRunsSize: parentRuns.size,
      capabilitiesSize: broker.mcpServer.capabilities.size,
      orphanChildRun,
      knownChildrenCount: app.knownChildren.length,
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
  hosts: { broker: brokerHost },
  choices(w): Choice<Action>[] {
    const snap = w.snapshots.broker;
    const options: Choice<Action>[] = [
      choice({ op: "runNew" }, 3),
      choice({ op: "runDenied" }, 2),
    ];
    for (const childSlot of [0, 1] as const) {
      if (snap.knownChildrenCount <= childSlot) continue;
      options.push(choice({ op: "continueChild", childSlot }, 3));
      options.push(choice({ op: "continueChild", childSlot }, 3));
      options.push(choice({ op: "cancelChild", childSlot }, 2));
      options.push(choice({ op: "issueChildCap", childSlot }, 1));
      options.push(choice({ op: "driftChildModel", childSlot }, 1));
    }
    options.push(choice({ op: "reissueCap", parentAgent: "build" }, 2));
    options.push(choice({ op: "reissueCap", parentAgent: "plan" }, 2));
    options.push(choice({ op: "parentInterrupt" }, 2));
    options.push(choice({ op: "toggleAgentListFault" }, 2));
    options.push(choice({ op: "probeRestrictedServer" }, 2));
    if (!snap.disposed) options.push(choice({ op: "dispose" }, 1));
    return options;
  },
  async act(w, action) {
    w.hosts.broker.send(action);
  },
  reply(_w, sent, reply) {
    if (sent.action.op === "runDenied" && reply.op === "runDenied") {
      assert(!reply.ok, "denied-run-rejected", "runDenied succeeded despite permission denial");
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
  },
  check(w) {
    const snap = w.snapshots.broker;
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
  },
});
