import { describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { SubagentBroker, clearResolveResourcePathCache, hasSensitiveShellToken, isAgyCommand, isBlockedSubagentName, isChildStepOutputPath, resolveResourcePath, resolveResourcePathAsync, resolveResourcePathCacheSize, type SubagentCapability } from "../src/subagent-broker.js";
import plugin from "../src/index.js";

function withPluginServices(ctx: any) {
  return {
    mcp: { transform: async () => ({ dispose: async () => {} }) },
    websearch: { transform: async () => ({ dispose: async () => {} }) },
    tool: { transform: async () => ({ dispose: async () => {} }) },
    integration: {
      transform: async () => ({ dispose: async () => {} }),
      connection: { active: async () => undefined, resolve: async () => undefined, status: async () => {} },
    },
    command: { transform: async () => ({ dispose: async () => {} }) },
    ...ctx,
  };
}

function withTempDir<T>(prefix: string, fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

interface ReloadTestStorage {
  readonly data: Map<string, unknown>;
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

function createReloadTestStorage(): ReloadTestStorage {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async (key) => data.get(key),
    set: async (key, value) => {
      data.set(key, value);
    },
    remove: async (key) => {
      data.delete(key);
    },
  };
}

type BrokerContext = ConstructorParameters<typeof SubagentBroker>[0];

interface ChildState {
  readonly id: string;
  readonly parentID: string;
  agent: string;
  title?: string;
  model: { readonly providerID: string; readonly id: string };
  readonly location: { readonly directory: string };
  metadata: Record<string, unknown>;
  readonly permissions: readonly unknown[];
  inFlightPrompts: number;
  readonly messages: any[];
  readonly waiters: (() => void)[];
  time?: { readonly busy?: number; readonly idle?: number; readonly created?: number; readonly updated?: number; readonly archived?: number };
  outcome?: "succeeded" | "failed" | "interrupted";
}

interface ToolOutcome {
  readonly ok: boolean;
  readonly childSessionID: string | null;
  readonly errorCode: string | null;
}

type HookSlot = "evaluate" | "context" | "experimental.idle" | "beforeTool";

interface BrokerHarness {
  broker: SubagentBroker;
  cap: SubagentCapability;
  readonly store: Map<string, unknown>;
  readonly sessions: Map<string, any>;
  readonly removedChildIDs: Set<string>;
  readonly seededResumeChildIDs: Set<string>;
  readonly promptedSeededChildIDs: Set<string>;
  readonly sessionUpdateCalls: Array<any>;
  driftedChildPrompted: boolean;
  nextChildId: number;
  nextRpcId: number;
  childPromptGate?: Promise<void>;
  readonly hookRefs: Partial<Record<HookSlot, (event: any) => any>>;
  activeHooks: number;
}

function yieldTick(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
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

async function callTool(harness: BrokerHarness, name: "run" | "cancel", args: Record<string, unknown>): Promise<ToolOutcome> {
  try {
    const result = (await (harness.broker as any).handleMcpRpc(
      harness.cap,
      { jsonrpc: "2.0", id: ++harness.nextRpcId, method: "tools/call", params: { name, arguments: args } },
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

interface HarnessOptions {
  readonly root?: string;
  readonly agents?: readonly any[];
  readonly models?: readonly any[];
  readonly defaultModel?: any;
  readonly checkAgyModelBlocked?: (modelID: string) => string | undefined;
  readonly getChildAcpSessionID?: (sessionID: string) => string | undefined;
  readonly homeDir?: string;
  readonly onParentRunsDrained?: (parentSessionID: string) => void;
  readonly onPermissionAssert?: () => void;
}

function makeBrokerContext(harness: BrokerHarness, root = process.cwd(), options: HarnessOptions = {}): BrokerContext {
  harness.sessions.set("p1", {
    id: "p1",
    agent: "build",
    model: { providerID: "agy-client", id: "gemini-4-neon" },
    location: { directory: root },
    permissions: [],
  });

  const registerHook = (slot: HookSlot, cb?: (event: any) => any) => {
    harness.activeHooks += 1;
    let active = true;
    if (typeof cb === "function") harness.hookRefs[slot] = cb;
    return {
      dispose() {
        if (active) {
          active = false;
          harness.activeHooks -= 1;
          if (harness.hookRefs[slot] === cb) delete harness.hookRefs[slot];
        }
      },
    };
  };

  const runChildPrompt = async (sessionID: string): Promise<void> => {
    const child = harness.sessions.get(sessionID) as ChildState | undefined;
    if (!child) throw new Error(`session ${sessionID} not found`);
    if (harness.seededResumeChildIDs.has(sessionID)) harness.promptedSeededChildIDs.add(sessionID);
    const recorded = (child.metadata as any)?.opencodeAgyClientSubagent?.model;
    const live = `${child.model.providerID}/${child.model.id}${(child.model as any).variant ? `#${(child.model as any).variant}` : ""}`;
    if ((child.model.providerID === "agy-client" && /orchestrator/i.test(child.model.id)) || (typeof recorded === "string" && recorded !== live)) {
      harness.driftedChildPrompted = true;
    }
    child.inFlightPrompts += 1;
    if (harness.childPromptGate) await harness.childPromptGate;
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
        return harness.store.get(key);
      },
      async set(key: string, value: unknown): Promise<void> {
        harness.store.set(key, value);
      },
      async remove(key: string): Promise<void> {
        harness.store.delete(key);
      },
    },
    session: {
      async get({ sessionID }: { readonly sessionID: string }): Promise<any> {
        await yieldTick();
        return harness.sessions.get(sessionID);
      },
      async create(input: any): Promise<any> {
        await yieldTick();
        const id = `c${++harness.nextChildId}`;
        const child: ChildState = {
          id,
          parentID: input.parentID,
          agent: input.agent,
          title: typeof input.title === "string" ? input.title : undefined,
          model: input.model,
          location: { directory: root },
          metadata: input.metadata ?? {},
          permissions: Array.isArray(input.permissions) ? input.permissions : [],
          inFlightPrompts: 0,
          messages: [],
          waiters: [],
        };
        harness.sessions.set(id, child);
        return {
          id: child.id,
          parentID: child.parentID,
          agent: child.agent,
          title: child.title,
          model: child.model,
          location: child.location,
          metadata: child.metadata,
          permissions: child.permissions,
        };
      },
      async update(input: any): Promise<void> {
        await yieldTick();
        harness.sessionUpdateCalls.push(input);
        const child = harness.sessions.get(input?.sessionID) as ChildState | undefined;
        if (!child) return;
        if (typeof input.title === "string") child.title = input.title;
        if (input.metadata && typeof input.metadata === "object") child.metadata = { ...input.metadata };
      },
      async prompt({ sessionID }: { readonly sessionID: string }): Promise<void> {
        await runChildPrompt(sessionID);
      },
      async synthetic({ sessionID }: { readonly sessionID: string }): Promise<void> {
        await runChildPrompt(sessionID);
      },
      async wait({ sessionID }: { readonly sessionID: string }): Promise<void> {
        const child = harness.sessions.get(sessionID) as ChildState | undefined;
        if (child && child.inFlightPrompts > 0) {
          await new Promise<void>((resolve) => child.waiters.push(resolve));
          return;
        }
        await yieldTick();
      },
      async context({ sessionID }: { readonly sessionID: string }): Promise<any[]> {
        await yieldTick();
        const child = harness.sessions.get(sessionID) as ChildState | undefined;
        return child ? [...child.messages] : [];
      },
      async interrupt({ sessionID }: { readonly sessionID: string }): Promise<void> {
        const child = harness.sessions.get(sessionID) as ChildState | undefined;
        if (child) {
          child.outcome = "interrupted";
          flushWaiters(child);
        }
        await yieldTick();
      },
      async remove({ sessionID }: { readonly sessionID: string }): Promise<void> {
        harness.removedChildIDs.add(sessionID);
        const child = harness.sessions.get(sessionID) as ChildState | undefined;
        harness.sessions.delete(sessionID);
        if (child) flushWaiters(child);
        await yieldTick();
      },
      hook: async (name?: string, cb?: (event: any) => any) => registerHook((name === "experimental.idle" ? "experimental.idle" : "context") as HookSlot, cb),
    },
    permission: {
      async assert(): Promise<void> {
        options.onPermissionAssert?.();
        await yieldTick();
      },
      async list(): Promise<any[]> {
        await yieldTick();
        return [];
      },
      async reply(): Promise<void> {
        await yieldTick();
      },
      hook: async (_name?: string, cb?: (event: any) => any) => registerHook("evaluate", cb),
    },
    tool: {
      hook: async (_name?: string, cb?: (event: any) => any) => registerHook("beforeTool", cb),
    },
    agent: {
      async list(): Promise<{ data: any[] }> {
        await yieldTick();
        return {
          data: options.agents
            ? [...options.agents]
            : [
                {
                  id: "explore",
                  mode: "subagent",
                  model: { providerID: "openai", id: "gpt-5.4" },
                  permissions: [{ action: "edit", resource: "*", effect: "deny" }],
                },
                { id: "general", mode: "subagent", permissions: [] },
                { id: "build", mode: "primary", permissions: [] },
              ],
        };
      },
    },
    model: {
      async list(): Promise<{ data: any[] }> {
        await yieldTick();
        return {
          data: options.models
            ? [...options.models]
            : [{ providerID: "openai", id: "gpt-5.4", type: "chat" }],
        };
      },
      async default(): Promise<{ data: any }> {
        await yieldTick();
        return {
          data: "defaultModel" in options ? options.defaultModel : { providerID: "openai", id: "gpt-5.4" },
        };
      },
    },
  } as unknown as BrokerContext;
}

function createHarness(rootOrOpts: string | HarnessOptions = process.cwd()): BrokerHarness {
  const options: HarnessOptions = typeof rootOrOpts === "string" ? { root: rootOrOpts } : rootOrOpts;
  const root = options.root ?? process.cwd();
  const harness: BrokerHarness = {
    broker: undefined as unknown as SubagentBroker,
    cap: undefined as unknown as SubagentCapability,
    store: new Map(),
    sessions: new Map(),
    removedChildIDs: new Set(),
    seededResumeChildIDs: new Set(),
    promptedSeededChildIDs: new Set(),
    sessionUpdateCalls: [],
    driftedChildPrompted: false,
    nextChildId: 0,
    nextRpcId: 0,
    hookRefs: {},
    activeHooks: 0,
  };
  harness.broker = new SubagentBroker(makeBrokerContext(harness, root, options), root, {
    ...(options.checkAgyModelBlocked ? { checkAgyModelBlocked: options.checkAgyModelBlocked } : {}),
    ...(options.getChildAcpSessionID ? { getChildAcpSessionID: options.getChildAcpSessionID } : {}),
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.onParentRunsDrained ? { onParentRunsDrained: options.onParentRunsDrained } : {}),
  });
  return harness;
}

async function activeChildID(harness: BrokerHarness): Promise<string> {
  const deadline = Date.now() + 2000;
  while ((harness.broker as any).childRuns.size === 0 && Date.now() < deadline) await yieldTick();
  const childID = [...((harness.broker as any).childRuns.keys() as Iterable<string>)][0];
  expect(typeof childID).toBe("string");
  expect(childID.length).toBeGreaterThan(0);
  return childID;
}

async function runParentEventCase(kind: "forked" | "failed" | "deleted" | "archived" | "moved"): Promise<void> {
  const harness = createHarness();
  let releaseGate = () => {};
  let activeRun: Promise<ToolOutcome> | undefined;
  try {
    await harness.broker.start();
    harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
    harness.childPromptGate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    activeRun = callTool(harness, "run", { description: `parent event ${kind}`, prompt: "do work", agent: "explore" });
    const childID = await activeChildID(harness);
    const forkID = `forked-${kind}`;
    const event =
      kind === "forked"
        ? { type: "session.forked", data: { sessionID: forkID, parentID: childID } }
        : kind === "failed"
          ? { type: "session.execution.failed", data: { sessionID: "p1" } }
          : { type: `session.${kind}`, data: { sessionID: "p1" } };
    const eventP = harness.broker.handleEvent(event);
    releaseGate();
    harness.childPromptGate = undefined;
    const [outcome] = await Promise.all([activeRun, eventP]);
    const expectedCode = kind === "forked" ? "CHILD_FORKED" : kind === "failed" ? "PARENT_FAILED" : "REVOKED";
    expect(outcome.errorCode).toBe(expectedCode);
    if (kind === "forked") {
      expect(harness.removedChildIDs.has(forkID)).toBe(true);
    }
    if (kind === "failed") {
      expect((harness.broker as any).mcpServer.capabilities.has("p1")).toBe(true);
    } else if (kind === "deleted" || kind === "archived" || kind === "moved") {
      expect((harness.broker as any).mcpServer.capabilities.has("p1")).toBe(false);
    }
  } finally {
    releaseGate();
    harness.childPromptGate = undefined;
    await (activeRun ?? Promise.resolve()).catch(() => undefined);
    await harness.broker.dispose();
    expect(harness.activeHooks).toBe(0);
  }
}

describe("SubagentBroker node tests", () => {
  test("cancels an active child run with AGENT_DRIFT on session.agent.selected drift", async () => {
    const harness = createHarness();
    let releaseGate = () => {};
    let activeRun: Promise<ToolOutcome> | undefined;
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      harness.childPromptGate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      activeRun = callTool(harness, "run", { description: "drift event task", prompt: "do work", agent: "explore" });
      const childID = await activeChildID(harness);
      const child = harness.sessions.get(childID) as ChildState | undefined;
      expect(child).toBeDefined();
      child!.agent = "general";
      const eventP = harness.broker.handleEvent({
        type: "session.agent.selected",
        data: { sessionID: childID, agent: "general" },
      });
      releaseGate();
      harness.childPromptGate = undefined;
      const [outcome] = await Promise.all([activeRun, eventP]);
      expect(outcome.errorCode).toBe("AGENT_DRIFT");
      expect(harness.sessions.get(childID)?.outcome).toBe("interrupted");
    } finally {
      releaseGate();
      harness.childPromptGate = undefined;
      await (activeRun ?? Promise.resolve()).catch(() => undefined);
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("registered hook callbacks enforce child restrictions and workspace rules", async () => {
    const harness = createHarness();
    let releaseGate = () => {};
    let activeRun: Promise<ToolOutcome> | undefined;
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      harness.childPromptGate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      activeRun = callTool(harness, "run", { description: "hook probe task", prompt: "do work", agent: "explore" });
      const childID = await activeChildID(harness);
      const evaluate = harness.hookRefs.evaluate;
      const prepareContext = harness.hookRefs.context;
      const beforeTool = harness.hookRefs.beforeTool;
      expect(typeof evaluate).toBe("function");
      expect(typeof prepareContext).toBe("function");
      expect(typeof beforeTool).toBe("function");

      const childSubagentEvent: any = { sessionID: childID, action: "opencode_agy_client.subagent", effect: undefined };
      await evaluate!(childSubagentEvent);
      expect(childSubagentEvent.effect).toBe("deny");
      expect(String(childSubagentEvent.message ?? "")).toMatch(/cannot start another subagent/);

      const readonlyEditEvent: any = { sessionID: childID, action: "edit", resources: ["src/index.ts"], effect: undefined };
      await evaluate!(readonlyEditEvent);
      expect(readonlyEditEvent.effect).toBe("deny");
      expect(String(readonlyEditEvent.message ?? "")).toMatch(/read-only OpenCode subagent/);

      const sensitiveShellEvent: any = { sessionID: childID, action: "shell", resources: ["cat .env"], metadata: { path: ".env" }, effect: undefined };
      await evaluate!(sensitiveShellEvent);
      expect(sensitiveShellEvent.effect).toBe("deny");
      expect(String(sensitiveShellEvent.message ?? "")).toMatch(/credential or secret paths/);

      const allowedReadEvent: any = { sessionID: childID, action: "read", resources: ["README.md"], effect: undefined };
      await evaluate!(allowedReadEvent);
      expect(allowedReadEvent.effect).toBe("allow");

      const parentSubagentEvent: any = {
        sessionID: "p1",
        action: "opencode_agy_client.subagent",
        metadata: { description: "probe" },
        effect: undefined,
      };
      await evaluate!(parentSubagentEvent);
      expect(parentSubagentEvent.effect).toBe("ask");
      expect(String(parentSubagentEvent.message ?? "")).toMatch(/Approve one OpenCode subagent/);
      expect(String(parentSubagentEvent.message ?? "")).toContain("probe");

      const contextEvent: any = {
        sessionID: childID,
        tools: {
          read: {},
          edit: {},
          write: {},
          shell: {},
          glob: {},
          "mcp_opencode-subagent_run": {},
          "mcp_opencode-worktree_worktree_create": {},
        },
      };
      prepareContext!(contextEvent);
      expect(Object.keys(contextEvent.tools).sort()).toEqual(["glob", "read", "shell"]);

      await expect(beforeTool!({ sessionID: childID, tool: "edit", args: {} })).rejects.toThrow(
        /disabled for read-only OpenCode subagent sessions/,
      );
      await expect(
        beforeTool!({ sessionID: childID, tool: "mcp_custom", info: { options: { namespace: "opencode-subagent" } } }),
      ).rejects.toThrow(/disabled for OpenCode subagent sessions/);
      await expect(beforeTool!({ sessionID: childID, tool: "shell", args: { command: "agy status" } })).rejects.toThrow(/cannot invoke agy/);
      await expect(beforeTool!({ sessionID: childID, tool: "shell", args: { command: "cat .env" } })).rejects.toThrow(
        /credential or secret paths/,
      );
      await expect(beforeTool!({ sessionID: childID, tool: "read", args: { path: ".env" } })).rejects.toThrow(
        /credential or secret paths/,
      );
      await expect(beforeTool!({ sessionID: childID, tool: "read", args: { path: "README.md" } })).resolves.toBeUndefined();
      await expect(beforeTool!({ sessionID: "p1", tool: "edit", args: { path: ".env" } })).resolves.toBeUndefined();

      releaseGate();
      harness.childPromptGate = undefined;
      const outcome = await activeRun;
      expect(outcome.ok).toBe(true);
    } finally {
      releaseGate();
      harness.childPromptGate = undefined;
      await (activeRun ?? Promise.resolve()).catch(() => undefined);
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("child hooks block flattened opencode_worktree tools for writable and read-only children", async () => {
    for (const agent of ["general", "explore"] as const) {
      const harness = createHarness();
      let releaseGate = () => {};
      let activeRun: Promise<ToolOutcome> | undefined;
      try {
        await harness.broker.start();
        harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
        harness.childPromptGate = new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
        activeRun = callTool(harness, "run", { description: `worktree guard ${agent}`, prompt: "do work", agent });
        const childID = await activeChildID(harness);
        const evaluate = harness.hookRefs.evaluate;
        const prepareContext = harness.hookRefs.context;
        const beforeTool = harness.hookRefs.beforeTool;
        expect(typeof evaluate).toBe("function");
        expect(typeof prepareContext).toBe("function");
        expect(typeof beforeTool).toBe("function");

        const contextEvent: any = {
          sessionID: childID,
          tools: {
            read: {},
            opencode_worktree_remove: {},
            "antigravity.opencode_worktree_remove": {},
          },
        };
        prepareContext!(contextEvent);
        expect(Object.keys(contextEvent.tools)).toEqual(["read"]);

        for (const tool of ["opencode_worktree_remove", "antigravity.opencode_worktree_remove"]) {
          await expect(beforeTool!({ sessionID: childID, tool, args: {} })).rejects.toThrow(/disabled for OpenCode subagent sessions/);
          const permEvent: any = { sessionID: childID, action: tool, resources: [], effect: undefined };
          await evaluate!(permEvent);
          expect(permEvent.effect).toBe("deny");
        }

        releaseGate();
        harness.childPromptGate = undefined;
        expect((await activeRun).ok).toBe(true);
      } finally {
        releaseGate();
        harness.childPromptGate = undefined;
        await (activeRun ?? Promise.resolve()).catch(() => undefined);
        await harness.broker.dispose();
        expect(harness.activeHooks).toBe(0);
      }
    }
  });

  test("follow-up run persists new title and subagent metadata on the reused child session", async () => {
    const harness = createHarness();
    let releaseGate = () => {};
    let roundTwo: Promise<ToolOutcome> | undefined;
    let freshBroker: SubagentBroker | undefined;
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      const roundOne = await callTool(harness, "run", { description: "round one task", prompt: "first prompt", agent: "explore" });
      expect(roundOne.ok).toBe(true);
      expect(roundOne.childSessionID).toBeTruthy();
      const childID = roundOne.childSessionID!;
      const drainDeadline = Date.now() + 2000;
      while (harness.broker.hasActiveRuns("p1") && Date.now() < drainDeadline) await yieldTick();
      expect(harness.broker.hasActiveRuns("p1")).toBe(false);
      expect(harness.sessionUpdateCalls).toHaveLength(0);

      const child = harness.sessions.get(childID) as ChildState;
      expect(child).toBeDefined();
      const roundOneMeta = child.metadata.opencodeAgyClientSubagent as any;
      expect(roundOneMeta.description).toBe("round one task");
      expect(typeof roundOneMeta.runID).toBe("string");
      expect(roundOneMeta.runID.length).toBeGreaterThan(0);
      expect(typeof roundOneMeta.promptHash).toBe("string");
      expect(roundOneMeta.promptHash.length).toBeGreaterThan(0);
      child.metadata.unrelatedKey = "keep-me";

      harness.childPromptGate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      roundTwo = callTool(harness, "run", { description: "round two task", prompt: "second prompt", sessionID: childID });
      const updateDeadline = Date.now() + 2000;
      while (harness.sessionUpdateCalls.length === 0 && Date.now() < updateDeadline) await yieldTick();
      expect(harness.sessionUpdateCalls).toHaveLength(1);
      const updateInput = harness.sessionUpdateCalls[0]!;
      expect(updateInput.sessionID).toBe(childID);
      expect(updateInput.title).toBe("round two task");
      const updatedMeta = updateInput.metadata.opencodeAgyClientSubagent;
      expect(updatedMeta.description).toBe("round two task");
      expect(updatedMeta.parentSessionID).toBe("p1");
      expect(updatedMeta.agent).toBe("explore");
      expect(updatedMeta.runID).not.toBe(roundOneMeta.runID);
      expect("promptHash" in updatedMeta).toBe(false);
      expect(updateInput.metadata.unrelatedKey).toBe("keep-me");
      expect(child.title).toBe("round two task");
      expect((child.metadata.opencodeAgyClientSubagent as any).description).toBe("round two task");
      expect("promptHash" in (child.metadata.opencodeAgyClientSubagent as any)).toBe(false);
      expect(child.metadata.unrelatedKey).toBe("keep-me");

      freshBroker = new SubagentBroker(makeBrokerContext(harness, process.cwd()), process.cwd());
      const freshCtx: any = (freshBroker as any).ctx;
      (harness.sessions.get(childID) as ChildState).time = { busy: Date.now() - 1_000 };
      expect(typeof freshCtx.session.active).not.toBe("function");
      freshCtx.session.list = async () => ({ data: [harness.sessions.get(childID)] });
      await freshBroker.start();
      await freshBroker.reconcileActiveRuns("p1");
      expect(freshBroker.listActiveRuns("p1")).toEqual([{ sessionID: childID, agent: "explore", description: "round two task" }]);

      releaseGate();
      harness.childPromptGate = undefined;
      expect((await roundTwo).ok).toBe(true);
      const freshDrainDeadline = Date.now() + 2000;
      while (freshBroker.hasActiveRuns("p1") && Date.now() < freshDrainDeadline) await yieldTick();
      expect(freshBroker.hasActiveRuns("p1")).toBe(false);
    } finally {
      releaseGate();
      harness.childPromptGate = undefined;
      await (roundTwo ?? Promise.resolve()).catch(() => undefined);
      await freshBroker?.dispose().catch(() => undefined);
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("parent lifecycle events cancel or revoke active child runs cleanly", async () => {
    for (const kind of ["forked", "failed", "deleted", "archived", "moved"] as const) {
      await runParentEventCase(kind);
    }
  });

  test("restoreInterruptedRuns resumes a persisted compatible child run", async () => {
    const harness = createHarness();
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      const childSessionID = "resume-positive";
      harness.sessions.set(childSessionID, {
        id: childSessionID,
        parentID: "p1",
        agent: "explore",
        model: { providerID: "openai", id: "gpt-5.4" },
        location: { directory: process.cwd() },
        metadata: {
          opencodeAgyClientSubagent: { parentSessionID: "p1", agent: "explore", runID: "resume-positive-run" },
        },
        permissions: [],
        messages: [],
        waiters: [],
        inFlightPrompts: 0,
      });
      harness.seededResumeChildIDs.add(childSessionID);
      const storageKey = (harness.broker as any).interruptedRunsStorageKey() as string;
      harness.store.set(storageKey, {
        savedAt: Date.now(),
        runs: [
          {
            runID: "resume-positive-run",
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
      await harness.broker.restoreInterruptedRuns();
      await yieldTick();
      await yieldTick();
      const deadline = Date.now() + 2000;
      while (harness.broker.hasActiveRuns("p1") && Date.now() < deadline) await yieldTick();
      expect(harness.promptedSeededChildIDs.has(childSessionID)).toBe(true);
      expect(harness.driftedChildPrompted).toBe(false);
      expect(harness.store.has(storageKey)).toBe(false);
      const child = harness.sessions.get(childSessionID) as ChildState | undefined;
      expect(child).toBeDefined();
      expect(Array.isArray(child!.messages)).toBe(true);
      expect(child!.messages.some((message: any) => message?.type === "assistant")).toBe(true);
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("model variant change from an unvaried expected model triggers MODEL_DRIFT", async () => {
    const harness = createHarness();
    let releaseGate = () => {};
    let activeRun: Promise<ToolOutcome> | undefined;
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      harness.childPromptGate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      activeRun = callTool(harness, "run", { description: "variant drift task", prompt: "do work", agent: "explore" });
      const childID = await activeChildID(harness);
      const eventP = harness.broker.handleEvent({
        type: "session.model.selected",
        data: { sessionID: childID, model: { providerID: "openai", id: "gpt-5.4", variant: "high" } },
      });
      releaseGate();
      harness.childPromptGate = undefined;
      const [outcome] = await Promise.all([activeRun, eventP]);
      expect(outcome.errorCode).toBe("MODEL_DRIFT");
    } finally {
      releaseGate();
      harness.childPromptGate = undefined;
      await (activeRun ?? Promise.resolve()).catch(() => undefined);
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("child delete, fork, move, and revert events classify finished runs as cancelled", async () => {
    for (const kind of ["deleted", "forked", "moved", "reverted"] as const) {
      const harness = createHarness();
      let releaseGate = () => {};
      let activeRun: Promise<ToolOutcome> | undefined;
      try {
        await harness.broker.start();
        harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
        harness.childPromptGate = new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
        activeRun = callTool(harness, "run", { description: `child ${kind} task`, prompt: "do work", agent: "explore" });
        const childID = await activeChildID(harness);
        releaseGate();
        harness.childPromptGate = undefined;
        const outcome = await activeRun;
        activeRun = undefined;
        expect(outcome.ok).toBe(true);
        const event =
          kind === "deleted"
            ? { type: "session.deleted", data: { sessionID: childID } }
            : kind === "forked"
              ? { type: "session.forked", data: { sessionID: `forked-${childID}`, parentID: childID } }
              : kind === "moved"
                ? { type: "session.moved", data: { sessionID: childID } }
                : { type: "session.revert.committed", data: { sessionID: childID } };
        await harness.broker.handleEvent(event);
        const deadline = Date.now() + 2000;
        while (!(harness.broker as any).completedRuns.get(childID) && Date.now() < deadline) await yieldTick();
        expect((harness.broker as any).completedRuns.get(childID)?.status).toBe("cancelled");
      } finally {
        releaseGate();
        harness.childPromptGate = undefined;
        await (activeRun ?? Promise.resolve()).catch(() => undefined);
        await harness.broker.dispose();
        expect(harness.activeHooks).toBe(0);
      }
    }
  });

  test("startup hook registration failure disposes earlier registered hooks", async () => {
    for (const failing of ["context", "beforeTool"] as const) {
      const harness = createHarness();
      const ctx = makeBrokerContext(harness) as any;
      if (failing === "context") ctx.session.hook = async () => { throw new Error("hook registration failed"); };
      else ctx.tool.hook = async () => { throw new Error("hook registration failed"); };
      const broker = new SubagentBroker(ctx, process.cwd());
      try {
        await expect(broker.start()).rejects.toThrow("hook registration failed");
        expect(harness.activeHooks).toBe(0);
      } finally {
        await broker.dispose();
        expect(harness.activeHooks).toBe(0);
      }
    }
  });

  test("restoreInterruptedRuns clears reload cancellation suppression when resume delivery fails", async () => {
    const harness = createHarness();
    const ctx = makeBrokerContext(harness) as any;
    ctx.session.synthetic = async () => {
      throw new Error("resume delivery failed");
    };
    const broker = new SubagentBroker(ctx, process.cwd());
    try {
      const childSessionID = "resume-error";
      harness.sessions.set(childSessionID, {
        id: childSessionID,
        parentID: "p1",
        agent: "explore",
        model: { providerID: "openai", id: "gpt-5.4" },
        location: { directory: process.cwd() },
        metadata: {
          opencodeAgyClientSubagent: { parentSessionID: "p1", agent: "explore", runID: "resume-error-run" },
        },
        permissions: [],
        messages: [],
        waiters: [],
        inFlightPrompts: 0,
      });
      const storageKey = (broker as any).interruptedRunsStorageKey() as string;
      harness.store.set(storageKey, {
        savedAt: Date.now(),
        runs: [
          {
            runID: "resume-error-run",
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
      await broker.restoreInterruptedRuns();
      expect((broker as any).reloadCancelledChildren.has(childSessionID)).toBe(false);
      expect(broker.shouldSuppressCancelledNotice(childSessionID)).toBe(false);
      expect(broker.hasActiveRuns("p1")).toBe(false);
    } finally {
      await broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("buildMcpServer returns undefined when the broker disposes before capability issuance", async () => {
    const harness = createHarness();
    try {
      await harness.broker.start();
      const originalStart = harness.broker.start.bind(harness.broker);
      (harness.broker as any).start = async () => {
        await originalStart();
        await harness.broker.dispose();
      };
      const server = await harness.broker.buildMcpServer("p1", process.cwd(), "build");
      expect(server).toBeUndefined();
      expect(harness.broker.isEnabled).toBe(false);
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("beforeTool blocks workspace symlinks resolving into .git", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-subagent-gitdir-"));
    const harness = createHarness(root);
    let releaseGate = () => {};
    let activeRun: Promise<ToolOutcome> | undefined;
    try {
      const gitDir = path.join(root, ".git");
      fs.mkdirSync(gitDir, { recursive: true });
      fs.writeFileSync(path.join(gitDir, "config"), "[core]\n", "utf8");
      fs.symlinkSync(gitDir, path.join(root, "gitlink"), "junction");
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", root, "build");
      harness.childPromptGate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      activeRun = callTool(harness, "run", { description: "git link task", prompt: "do work", agent: "explore" });
      const childID = await activeChildID(harness);
      const beforeTool = harness.hookRefs.beforeTool;
      expect(typeof beforeTool).toBe("function");
      await expect(beforeTool!({ sessionID: childID, tool: "read", args: { path: "gitlink/config" } })).rejects.toThrow(
        /credential or secret files/,
      );
      releaseGate();
      harness.childPromptGate = undefined;
      const outcome = await activeRun;
      expect(outcome.ok).toBe(true);
    } finally {
      releaseGate();
      harness.childPromptGate = undefined;
      await (activeRun ?? Promise.resolve()).catch(() => undefined);
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("waitForChild surfaces the last assistant error from child context on failed outcome", async () => {
    const harness = createHarness();
    const childID = "failed-child";
    harness.sessions.set(childID, {
      id: childID,
      parentID: "p1",
      agent: "explore",
      model: { providerID: "openai", id: "gpt-5.4" },
      location: { directory: process.cwd() },
      metadata: {},
      permissions: [],
      inFlightPrompts: 0,
      waiters: [],
      outcome: "failed",
      messages: [
        { type: "assistant", error: { message: "earlier failure" } },
        { type: "assistant", error: { message: "assistant failure detail" } },
      ],
    });
    try {
      const run = { agent: "explore", model: { providerID: "openai", id: "gpt-5.4" }, controller: new AbortController() };
      await expect((harness.broker as any).waitForChild(run, childID, 0)).rejects.toThrow("assistant failure detail");
    } finally {
      await harness.broker.dispose();
    }
  });

  test("isBlockedSubagentName blocks flattened opencode_session prefixes and preserves allowed tools", () => {
    for (const name of [
      "opencode_session_create",
      "mcp_opencode_session_prompt",
      "opencode_session_get",
      "opencode-session_create",
      "mcp_opencode-session_prompt",
      "opencode_session:create",
      "opencode_session/create",
      "opencode-session:create",
      "opencode-session/create",
    ]) {
      expect(isBlockedSubagentName(name)).toBe(true);
    }
    expect(isBlockedSubagentName("create", "opencode_session")).toBe(true);
    expect(isBlockedSubagentName("create", "opencode-session")).toBe(true);
    for (const allowed of ["code", "skill", "read", "grep", "glob", "list", "search", "find", "edit", "write"]) {
      expect(isBlockedSubagentName(allowed)).toBe(false);
    }
  });

  test("waitForChild skips session.context while session.get stamp is unchanged and fetches again after it changes", async () => {
    const harness = createHarness();
    const ctx: any = (harness.broker as any).ctx;
    const childID = "poll-child";
    let getCalls = 0;
    let contextCalls = 0;
    let stamp = 1000;
    let messages: any[] = [{ type: "assistant", finish: "tool-calls", content: [{ type: "text", text: "partial" }] }];
    harness.sessions.set(childID, {
      id: childID,
      parentID: "p1",
      agent: "explore",
      model: { providerID: "openai", id: "gpt-5.4" },
      location: { directory: process.cwd() },
      metadata: {},
      permissions: [],
      time: { updated: stamp },
    });
    ctx.session.wait = async () => {};
    ctx.session.get = async () => {
      getCalls += 1;
      if (getCalls >= 4) {
        stamp = 2000;
        messages = [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "done-text" }] }];
      }
      return { ...harness.sessions.get(childID), time: { updated: stamp } };
    };
    ctx.session.context = async () => {
      contextCalls += 1;
      return messages;
    };
    try {
      const run: any = {
        agent: "explore",
        model: { providerID: "openai", id: "gpt-5.4" },
        controller: new AbortController(),
        backgroundJobs: new Map(),
        activeJobs: new Map(),
        persistentShellIds: new Set(),
        awaitingBackground: false,
      };
      const text = await (harness.broker as any).waitForChild(run, childID, 0);
      expect(text).toBe("done-text");
      expect(getCalls).toBe(4);
      expect(contextCalls).toBe(2);
    } finally {
      await harness.broker.dispose();
    }
  });

  test("completeBackgroundRun marks whitespace-only and ANSI/control-only output as failed and visible or secret-only output as completed", async () => {
    const harness = createHarness();
    try {
      const broker: any = harness.broker;
      const cases: ReadonlyArray<{ readonly name: string; readonly text: string; readonly expectedStatus: string; readonly expectedSucceeded: boolean }> = [
        { name: "whitespace", text: "  \n\t\r\n  ", expectedStatus: "failed", expectedSucceeded: false },
        { name: "ansi-control", text: "\u001b[31m\u0000\u0007\u001b]title\u0007\u001b[0m \u001f\u007f", expectedStatus: "failed", expectedSucceeded: false },
        { name: "visible", text: "visible result", expectedStatus: "completed", expectedSucceeded: true },
        { name: "secret-only", text: "secret-token-value", expectedStatus: "completed", expectedSucceeded: true },
      ];
      for (const item of cases) {
        const childID = `empty-check-${item.name}`;
        broker.waitForChild = async () => item.text;
        const run: any = {
          runID: `empty-check-run-${item.name}`,
          parentSessionID: "p1",
          parentAgent: "build",
          parentCwd: process.cwd(),
          description: "empty check task",
          agent: "explore",
          model: { providerID: "openai", id: "gpt-5.4" },
          readOnly: true,
          autoAllowedByParentAgent: false,
          controller: new AbortController(),
          backgroundJobs: new Map(),
          activeJobs: new Map(),
          persistentShellIds: new Set(),
          awaitingBackground: false,
          detached: false,
          succeeded: false,
          childSettled: true,
          childSessionID: childID,
        };
        await broker.completeBackgroundRun(run, childID, 0, "secret-token-value");
        expect(run.succeeded).toBe(item.expectedSucceeded);
        expect(broker.completedRuns.get(childID)?.status).toBe(item.expectedStatus);
      }
      const outward = broker.formatMcpErrorResult("EMPTY_RESPONSE", "failed with secret-token-value inside", "secret-token-value");
      const outwardText = (outward.content as Array<{ text?: string }>).map((part) => part.text ?? "").join("\n");
      expect(outwardText).not.toContain("secret-token-value");
      expect(outwardText).toContain("[REDACTED]");
    } finally {
      await harness.broker.dispose();
    }
  });

  test("beforeTool blocks read-only permission options and wildcard secret globs", async () => {
    const harness = createHarness();
    let releaseGate = () => {};
    let activeRun: Promise<ToolOutcome> | undefined;
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      harness.childPromptGate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      activeRun = callTool(harness, "run", { description: "readonly guard task", prompt: "do work", agent: "explore" });
      const childID = await activeChildID(harness);
      const beforeTool = harness.hookRefs.beforeTool;
      expect(typeof beforeTool).toBe("function");
      await expect(
        beforeTool!({ sessionID: childID, tool: "custom_tool", info: { options: { permission: "edit" } }, args: {} }),
      ).rejects.toThrow(/disabled for read-only OpenCode subagent sessions/);
      await expect(
        beforeTool!({ sessionID: childID, tool: "custom_tool", info: { options: { permission: "write" } }, args: {} }),
      ).rejects.toThrow(/disabled for read-only OpenCode subagent sessions/);
      for (const command of ["cat *.env", "cat foo/*.env", "cat *credentials*", "cat *id_rsa*", "cat .git*"]) {
        await expect(beforeTool!({ sessionID: childID, tool: "shell", args: { command } })).rejects.toThrow(/credential or secret paths/);
      }
      releaseGate();
      harness.childPromptGate = undefined;
      const outcome = await activeRun;
      expect(outcome.ok).toBe(true);
    } finally {
      releaseGate();
      harness.childPromptGate = undefined;
      await (activeRun ?? Promise.resolve()).catch(() => undefined);
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("isAgyCommand detects quoted agy paths containing spaces", () => {
    for (const command of [
      '"C:\\Program Files\\agy.exe" status',
      '& "C:\\Program Files\\agy.exe" status',
      'cmd /c "C:\\Program Files\\agy.exe" status',
      "& 'C:\\Program Files\\agy.exe'",
    ]) {
      expect(isAgyCommand(command)).toBe(true);
    }
    expect(isAgyCommand('echo "C:\\Program Files\\agy.exe"')).toBe(false);
  });

  test("isAgyCommand ignores quoted regex and text while catching wrappers and substitutions", () => {
    for (const command of [
      'rg "foo|agy acp"',
      'rg "(agy|acp)"',
      "rg 'foo; agy status'",
      'memory_db.py logs --match "location still held|agy acp exited|code=66"',
      'echo "agy --version"',
      "echo '$(agy --version)'",
      "echo '`agy --version`'",
      "bash -c 'rg \"foo|agy status\"'",
    ]) {
      expect(isAgyCommand(command)).toBe(false);
    }
    for (const command of [
      "agy --version",
      "FOO=1 agy status",
      "env FOO=1 agy status",
      "echo x | agy status",
      "(agy status)",
      '& "C:/Program Files/agy.exe" status',
      'bash -c "agy --version"',
      "sh -c 'agy status'",
      'bash -lc "echo hi && agy status"',
      'cmd /c "agy --version"',
      'pwsh -NoProfile -Command "agy --version"',
      'echo "$(agy --version)"',
      "echo `agy --version`",
      "Start-Process agy",
      'Start-Process -FilePath "C:\\bin\\agy.exe"',
      "Start-Process -FilePath=agy",
      'Start-Process -FilePath:"C:\\bin\\agy.exe"',
    ]) {
      expect(isAgyCommand(command)).toBe(true);
    }
  });

  test("dispose during session.create removes the orphaned child session", async () => {
    const harness = createHarness();
    const ctx = makeBrokerContext(harness) as any;
    const originalCreate = ctx.session.create.bind(ctx.session);
    const broker = new SubagentBroker(ctx, process.cwd());
    let createdID = "";
    ctx.session.create = async (input: any) => {
      const child = await originalCreate(input);
      createdID = child.id;
      await broker.dispose();
      return child;
    };
    harness.broker = broker;
    try {
      await broker.start();
      harness.cap = await broker.issueCapability("p1", process.cwd(), "build");
      const outcome = await callTool(harness, "run", { description: "dispose race", prompt: "do work", agent: "explore" });
      expect(outcome.ok).toBe(false);
      expect(outcome.errorCode).toBe("DISPOSED");
      expect(createdID).not.toBe("");
      expect(harness.removedChildIDs.has(createdID)).toBe(true);
      expect(harness.sessions.has(createdID)).toBe(false);
    } finally {
      await broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("already-aborted HTTP signal cancels the run with SHIM_DISCONNECTED", async () => {
    const harness = createHarness();
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      const controller = new AbortController();
      controller.abort();
      const result = (await (harness.broker as any).handleMcpRpc(
        harness.cap,
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "run", arguments: { description: "aborted signal", prompt: "do work", agent: "explore" } },
        },
        controller.signal,
      )) as { isError?: boolean; content?: Array<{ text?: string }> };
      expect(result.isError).toBe(true);
      const error = JSON.parse(result.content?.[0]?.text ?? "{}").error;
      expect(error.code).toBe("SHIM_DISCONNECTED");
      expect([...harness.sessions.keys()].filter((id) => id !== "p1")).toEqual([]);
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("transient startup failure leaves the broker retryable", async () => {
    const harness = createHarness();
    const ctx = makeBrokerContext(harness) as any;
    const originalToolHook = ctx.tool.hook;
    let failOnce = true;
    ctx.tool.hook = async (...args: any[]) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("hook registration failed");
      }
      return originalToolHook(...args);
    };
    const broker = new SubagentBroker(ctx, process.cwd());
    try {
      await expect(broker.start()).rejects.toThrow("hook registration failed");
      expect((broker as any).mcpServer.disposed).toBe(false);
      expect(harness.activeHooks).toBe(0);
      await broker.start();
      expect(broker.isEnabled).toBe(true);
      expect(broker.getStatusInfo().state).toBe("running");
    } finally {
      await broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("restoreInterruptedRuns preserves the stored record when storage.get fails transiently", async () => {
    const harness = createHarness();
    const ctx = makeBrokerContext(harness) as any;
    const broker = new SubagentBroker(ctx, process.cwd());
    const storageKey = (broker as any).interruptedRunsStorageKey() as string;
    const record = {
      savedAt: Date.now(),
      runs: [
        {
          runID: "read-fail-run",
          parentSessionID: "p1",
          childSessionID: "read-fail-child",
          parentCwd: process.cwd(),
          description: "task",
          agent: "explore",
          model: { providerID: "openai", id: "gpt-5.4" },
          readOnly: true,
        },
      ],
    };
    harness.store.set(storageKey, record);
    const originalGet = ctx.storage.get;
    let failed = false;
    ctx.storage.get = async (key: string) => {
      if (key === storageKey && !failed) {
        failed = true;
        throw new Error("transient storage read failure");
      }
      return originalGet(key);
    };
    let removeCalls = 0;
    const originalRemove = ctx.storage.remove;
    ctx.storage.remove = async (key: string) => {
      removeCalls += 1;
      return originalRemove(key);
    };
    try {
      await broker.restoreInterruptedRuns();
      expect(failed).toBe(true);
      expect(removeCalls).toBe(0);
      expect(harness.store.get(storageKey)).toEqual(record);
      expect(broker.hasActiveRuns("p1")).toBe(false);
    } finally {
      await broker.dispose();
    }
  });

  test("restoreInterruptedRuns rejects orchestrator, derived, and out-of-workspace parents", async () => {
    const outside = path.dirname(process.cwd());
    const cases: Array<{ name: string; mutate: (parent: any, run: any) => void }> = [
      { name: "orchestrator", mutate: (parent) => { parent.model = { providerID: "agy-client", id: "gemini-4-orchestrator" }; } },
      { name: "subagent", mutate: (parent) => { parent.parentID = "root-session"; } },
      { name: "derived-metadata", mutate: (parent) => { parent.metadata = { opencodeAgyClientSubagent: { parentSessionID: "root-session" } }; } },
      { name: "out-of-workspace-location", mutate: (parent) => { parent.location = { directory: outside }; } },
      { name: "out-of-workspace-cwd", mutate: (_parent, run) => { run.parentCwd = outside; } },
    ];
    for (const item of cases) {
      const harness = createHarness();
      const childSessionID = "resume-rejected";
      harness.sessions.set(childSessionID, {
        id: childSessionID,
        parentID: "p1",
        agent: "explore",
        model: { providerID: "openai", id: "gpt-5.4" },
        location: { directory: process.cwd() },
        metadata: {
          opencodeAgyClientSubagent: { parentSessionID: "p1", agent: "explore", runID: "resume-rejected-run" },
        },
        permissions: [],
        messages: [],
        waiters: [],
        inFlightPrompts: 0,
      });
      harness.seededResumeChildIDs.add(childSessionID);
      const record = {
        savedAt: Date.now(),
        runs: [
          {
            runID: "resume-rejected-run",
            parentSessionID: "p1",
            childSessionID,
            parentCwd: process.cwd(),
            description: "resumed task",
            agent: "explore",
            model: { providerID: "openai", id: "gpt-5.4" },
            readOnly: true,
          },
        ],
      };
      item.mutate(harness.sessions.get("p1"), record.runs[0]);
      const storageKey = (harness.broker as any).interruptedRunsStorageKey() as string;
      harness.store.set(storageKey, record);
      try {
        await harness.broker.restoreInterruptedRuns();
        expect(harness.promptedSeededChildIDs.has(childSessionID)).toBe(false);
        expect(harness.broker.hasActiveRuns("p1")).toBe(false);
        expect(harness.store.has(storageKey)).toBe(false);
      } finally {
        await harness.broker.dispose();
        expect(harness.activeHooks).toBe(0);
      }
    }
  });

  test("beforeTool blocks opencode.session namespace tools and dot-prefixed names", async () => {
    const harness = createHarness();
    let releaseGate = () => {};
    let activeRun: Promise<ToolOutcome> | undefined;
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      harness.childPromptGate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      activeRun = callTool(harness, "run", { description: "session guard task", prompt: "do work", agent: "explore" });
      const childID = await activeChildID(harness);
      const beforeTool = harness.hookRefs.beforeTool;
      expect(typeof beforeTool).toBe("function");
      await expect(
        beforeTool!({ sessionID: childID, tool: "mcp_custom", info: { options: { namespace: "opencode.session" } }, args: {} }),
      ).rejects.toThrow(/disabled for OpenCode subagent sessions/);
      await expect(beforeTool!({ sessionID: childID, tool: "opencode.session.create", args: {} })).rejects.toThrow(
        /disabled for OpenCode subagent sessions/,
      );
      await expect(beforeTool!({ sessionID: childID, tool: "opencode.session.prompt", args: {} })).rejects.toThrow(
        /disabled for OpenCode subagent sessions/,
      );
      releaseGate();
      harness.childPromptGate = undefined;
      const outcome = await activeRun;
      expect(outcome.ok).toBe(true);
    } finally {
      releaseGate();
      harness.childPromptGate = undefined;
      await (activeRun ?? Promise.resolve()).catch(() => undefined);
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("MCP initialize instructions clarify Antigravity restart notices apply only to native subagents", async () => {
    const harness = createHarness();
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      const result = (await (harness.broker as any).handleMcpRpc(
        harness.cap,
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
        new AbortController().signal,
      )) as { instructions?: string };
      expect(result.instructions).toContain("Antigravity server-restart notices apply only to Antigravity native subagents");
      expect(result.instructions).toContain("auto-resume across plugin reloads");
      expect(result.instructions).toContain("do not launch duplicate runs");
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("listActiveRuns exposes hydrated reload runs before restore and the handed-off run without duplicates", async () => {
    const harness = createHarness();
    const childSessionID = "resume-visible-child";
    const storageKey = (harness.broker as any).interruptedRunsStorageKey() as string;
    harness.store.set(storageKey, {
      savedAt: Date.now(),
      runs: [
        {
          runID: "resume-visible-run",
          parentSessionID: "p1",
          childSessionID,
          parentCwd: process.cwd(),
          description: "visible resumed task",
          agent: "explore",
          model: { providerID: "openai", id: "gpt-5.4" },
          readOnly: true,
        },
      ],
    });
    harness.sessions.set(childSessionID, {
      id: childSessionID,
      parentID: "p1",
      agent: "explore",
      model: { providerID: "openai", id: "gpt-5.4" },
      location: { directory: process.cwd() },
      metadata: {
        opencodeAgyClientSubagent: { parentSessionID: "p1", agent: "explore", runID: "resume-visible-run" },
      },
      permissions: [],
      messages: [],
      waiters: [],
      inFlightPrompts: 0,
    });
    harness.seededResumeChildIDs.add(childSessionID);
    try {
      await harness.broker.start();
      await harness.broker.hydrateReloadCancelledChildren();
      expect(harness.broker.listActiveRuns("p1")).toEqual([
        { sessionID: childSessionID, agent: "explore", description: "visible resumed task" },
      ]);
      expect(harness.broker.listActiveRuns("other-parent")).toEqual([]);

      await harness.broker.restoreInterruptedRuns();
      expect(harness.broker.listActiveRuns("p1").map((r) => r.sessionID)).toEqual([childSessionID]);
      expect(harness.promptedSeededChildIDs.has(childSessionID)).toBe(true);

      const deadline = Date.now() + 2000;
      while (harness.broker.hasActiveRuns("p1") && Date.now() < deadline) await yieldTick();
      expect(harness.broker.hasActiveRuns("p1")).toBe(false);
      expect(harness.broker.listActiveRuns("p1")).toEqual([]);
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("listActiveRuns clears pending reload runs on resume failure, skipped restore, and dispose", async () => {
    {
      const harness = createHarness();
      const ctx = makeBrokerContext(harness) as any;
      ctx.session.synthetic = async () => {
        throw new Error("resume delivery failed");
      };
      const broker = new SubagentBroker(ctx, process.cwd());
      const childSessionID = "resume-fail-visible";
      const storageKey = (broker as any).interruptedRunsStorageKey() as string;
      harness.store.set(storageKey, {
        savedAt: Date.now(),
        runs: [
          {
            runID: "resume-fail-visible-run",
            parentSessionID: "p1",
            childSessionID,
            parentCwd: process.cwd(),
            description: "failing resumed task",
            agent: "explore",
            model: { providerID: "openai", id: "gpt-5.4" },
            readOnly: true,
          },
        ],
      });
      harness.sessions.set(childSessionID, {
        id: childSessionID,
        parentID: "p1",
        agent: "explore",
        model: { providerID: "openai", id: "gpt-5.4" },
        location: { directory: process.cwd() },
        metadata: {
          opencodeAgyClientSubagent: { parentSessionID: "p1", agent: "explore", runID: "resume-fail-visible-run" },
        },
        permissions: [],
        messages: [],
        waiters: [],
        inFlightPrompts: 0,
      });
      try {
        await broker.start();
        await broker.hydrateReloadCancelledChildren();
        expect(broker.listActiveRuns("p1").map((r) => r.sessionID)).toEqual([childSessionID]);
        await broker.restoreInterruptedRuns();
        expect(broker.listActiveRuns("p1")).toEqual([]);
        expect(broker.hasActiveRuns("p1")).toBe(false);
      } finally {
        await broker.dispose();
        expect(harness.activeHooks).toBe(0);
      }
    }
    {
      const harness = createHarness();
      const childSessionID = "resume-skip-visible";
      const storageKey = (harness.broker as any).interruptedRunsStorageKey() as string;
      harness.store.set(storageKey, {
        savedAt: Date.now(),
        runs: [
          {
            runID: "resume-skip-visible-run",
            parentSessionID: "p1",
            childSessionID,
            parentCwd: process.cwd(),
            description: "skipped resumed task",
            agent: "explore",
            model: { providerID: "openai", id: "gpt-5.4" },
            readOnly: true,
          },
        ],
      });
      try {
        await harness.broker.start();
        await harness.broker.hydrateReloadCancelledChildren();
        expect(harness.broker.listActiveRuns("p1").map((r) => r.sessionID)).toEqual([childSessionID]);
        await harness.broker.restoreInterruptedRuns();
        expect(harness.broker.listActiveRuns("p1")).toEqual([]);
        expect(harness.store.has(storageKey)).toBe(false);
      } finally {
        await harness.broker.dispose();
        expect(harness.activeHooks).toBe(0);
      }
    }
    {
      const harness = createHarness();
      const childSessionID = "resume-dispose-visible";
      const storageKey = (harness.broker as any).interruptedRunsStorageKey() as string;
      harness.store.set(storageKey, {
        savedAt: Date.now(),
        runs: [
          {
            runID: "resume-dispose-visible-run",
            parentSessionID: "p1",
            childSessionID,
            parentCwd: process.cwd(),
            description: "disposed resumed task",
            agent: "explore",
            model: { providerID: "openai", id: "gpt-5.4" },
            readOnly: true,
          },
        ],
      });
      try {
        await harness.broker.hydrateReloadCancelledChildren();
        expect(harness.broker.listActiveRuns("p1").map((r) => r.sessionID)).toEqual([childSessionID]);
        await harness.broker.dispose();
        expect(harness.broker.listActiveRuns("p1")).toEqual([]);
      } finally {
        await harness.broker.dispose();
        expect(harness.activeHooks).toBe(0);
      }
    }
  });

  test("listActiveRuns retains shutdown-persisted pending runs past the 60-second reload window", async () => {
    const harness = createHarness();
    const childSessionID = "shutdown-visible-child";
    try {
      await harness.broker.start();
      (harness.broker as any).pendingReloadRuns.set(childSessionID, {
        parentSessionID: "p1",
        sessionID: childSessionID,
        agent: "explore",
        description: "shutdown persisted task",
        savedAt: Date.now() - 120_000,
      });
      expect(harness.broker.listActiveRuns("p1")).toEqual([
        { sessionID: childSessionID, agent: "explore", description: "shutdown persisted task" },
      ]);
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("reconcileActiveRuns attaches a running OpenCode child, preserves readOnly, and delivers completion", async () => {
    const drained: string[] = [];
    const harness = createHarness({ onParentRunsDrained: (parentSessionID) => drained.push(parentSessionID) });
    const childSessionID = "reconcile-running-child";
    const child: ChildState = {
      id: childSessionID,
      parentID: "p1",
      agent: "explore",
      title: "Reconciled task title",
      model: { providerID: "openai", id: "gpt-5.4" },
      location: { directory: process.cwd() },
      metadata: {
        opencodeAgyClientSubagent: {
          runID: "reconciled-run",
          parentSessionID: "p1",
          agent: "explore",
          model: "openai/gpt-5.4",
          description: "reconciled task",
          readOnly: true,
          promptHash: "prompt-hash-1",
        },
      },
      permissions: [],
      time: { busy: Date.now() - 1_000 },
      inFlightPrompts: 1,
      messages: [],
      waiters: [],
    } as ChildState;
    harness.sessions.set(childSessionID, child);
    const unownedChildID = "reconcile-unowned-child";
    const unownedChild = {
      id: unownedChildID,
      parentID: "p1",
      agent: "explore",
      title: "Unowned running child",
      model: { providerID: "openai", id: "gpt-5.4" },
      location: { directory: process.cwd() },
      metadata: {},
      time: { busy: Date.now() - 1_000 },
      permissions: [],
    };
    const outsideChildID = "reconcile-outside-child";
    const outsideChild = {
      id: outsideChildID,
      parentID: "p1",
      agent: "explore",
      title: "Out-of-workspace running child",
      model: { providerID: "openai", id: "gpt-5.4" },
      location: { directory: path.resolve(process.cwd(), "..") },
      metadata: {
        opencodeAgyClientSubagent: {
          runID: "reconciled-outside-run",
          parentSessionID: "p1",
          agent: "explore",
          model: "openai/gpt-5.4",
          description: "outside task",
        },
      },
      time: { busy: Date.now() - 1_000 },
      permissions: [],
    };
    const ctx = (harness.broker as any).ctx;
    let listCalls = 0;
    expect(typeof ctx.session.active).not.toBe("function");
    ctx.session.list = async (input: any) => {
      listCalls += 1;
      expect(input).toEqual({ parentID: "p1", archived: false, limit: 50 });
      return { data: [child, unownedChild, outsideChild] };
    };
    try {
      await harness.broker.start();
      const first = harness.broker.reconcileActiveRuns("p1");
      const second = harness.broker.reconcileActiveRuns("p1");
      await Promise.all([first, second]);
      expect(typeof ctx.session.active).not.toBe("function");
      expect(listCalls).toBe(1);
      expect(harness.broker.hasActiveRuns("p1")).toBe(true);
      expect(harness.broker.listActiveRuns("p1")).toEqual([
        { sessionID: childSessionID, agent: "explore", description: "reconciled task" },
      ]);
      expect(harness.broker.isChildSession(unownedChildID)).toBe(false);
      expect(harness.broker.isChildSession(outsideChildID)).toBe(false);
      expect(harness.broker.isReadOnlyChildSession(childSessionID)).toBe(true);
      const run = (harness.broker as any).childRuns.get(childSessionID);
      expect(run.promptDispatched).toBe(true);
      expect(run.promptHash).toBe("prompt-hash-1");
      expect(run.readOnly).toBe(true);

      await harness.broker.reconcileActiveRuns("p1");
      expect(harness.broker.listActiveRuns("p1")).toHaveLength(1);

      child.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "reconciled done" }] });
      child.inFlightPrompts = 0;
      flushWaiters(child);
      const deadline = Date.now() + 2000;
      while (harness.broker.hasActiveRuns("p1") && Date.now() < deadline) await yieldTick();
      expect(harness.broker.hasActiveRuns("p1")).toBe(false);
      expect(drained).toEqual(["p1"]);
      expect((harness.broker as any).completedRuns.get(childSessionID)?.status).toBe("completed");
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("duplicate-launch guard blocks duplicates, allows distinct parallel runs, and allows relaunch after cancel", async () => {
    {
      const harness = createHarness();
      let releaseGate = () => {};
      let firstRun: Promise<ToolOutcome> | undefined;
      try {
        await harness.broker.start();
        harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
        harness.childPromptGate = new Promise<void>((resolve) => { releaseGate = resolve; });
        firstRun = callTool(harness, "run", { description: "  Check   Logs  ", prompt: "first prompt", agent: "explore" });
        await activeChildID(harness);
        const dup = await callTool(harness, "run", { description: "check logs", prompt: "different prompt", agent: "explore" });
        expect(dup.ok).toBe(false);
        expect(dup.errorCode).toBe("DUPLICATE_ACTIVE_RUN");
        releaseGate();
        harness.childPromptGate = undefined;
        expect((await firstRun).ok).toBe(true);
      } finally {
        releaseGate();
        harness.childPromptGate = undefined;
        await (firstRun ?? Promise.resolve()).catch(() => undefined);
        await harness.broker.dispose();
        expect(harness.activeHooks).toBe(0);
      }
    }
    {
      const harness = createHarness();
      let releaseGate = () => {};
      let firstRun: Promise<ToolOutcome> | undefined;
      try {
        await harness.broker.start();
        harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
        harness.childPromptGate = new Promise<void>((resolve) => { releaseGate = resolve; });
        firstRun = callTool(harness, "run", { description: "task one", prompt: " identical prompt ", agent: "explore" });
        await activeChildID(harness);
        const dup = await callTool(harness, "run", { description: "task two", prompt: "identical prompt", agent: "explore" });
        expect(dup.ok).toBe(false);
        expect(dup.errorCode).toBe("DUPLICATE_ACTIVE_RUN");
        releaseGate();
        harness.childPromptGate = undefined;
        expect((await firstRun).ok).toBe(true);
      } finally {
        releaseGate();
        harness.childPromptGate = undefined;
        await (firstRun ?? Promise.resolve()).catch(() => undefined);
        await harness.broker.dispose();
        expect(harness.activeHooks).toBe(0);
      }
    }
    {
      const harness = createHarness();
      let releaseGate = () => {};
      let firstRun: Promise<ToolOutcome> | undefined;
      let secondRun: Promise<ToolOutcome> | undefined;
      try {
        await harness.broker.start();
        harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
        harness.childPromptGate = new Promise<void>((resolve) => { releaseGate = resolve; });
        const settled: ToolOutcome[] = [];
        firstRun = callTool(harness, "run", { description: "same tick task", prompt: "same tick prompt", agent: "explore" });
        secondRun = callTool(harness, "run", { description: "same tick task", prompt: "same tick prompt", agent: "explore" });
        firstRun.then((outcome) => settled.push(outcome));
        secondRun.then((outcome) => settled.push(outcome));
        const deadline = Date.now() + 1000;
        while (settled.length === 0 && Date.now() < deadline) await yieldTick();
        expect(settled).toHaveLength(1);
        expect(settled[0]!.ok).toBe(false);
        expect(settled[0]!.errorCode).toBe("DUPLICATE_ACTIVE_RUN");
        releaseGate();
        harness.childPromptGate = undefined;
        const outcomes = await Promise.all([firstRun, secondRun]);
        expect(outcomes.filter((o) => o.ok)).toHaveLength(1);
        expect(outcomes.filter((o) => !o.ok)[0]!.errorCode).toBe("DUPLICATE_ACTIVE_RUN");
      } finally {
        releaseGate();
        harness.childPromptGate = undefined;
        await (firstRun ?? Promise.resolve()).catch(() => undefined);
        await (secondRun ?? Promise.resolve()).catch(() => undefined);
        await harness.broker.dispose();
        expect(harness.activeHooks).toBe(0);
      }
    }
    {
      const harness = createHarness();
      let releaseGate = () => {};
      let firstRun: Promise<ToolOutcome> | undefined;
      let secondRun: Promise<ToolOutcome> | undefined;
      try {
        await harness.broker.start();
        harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
        harness.childPromptGate = new Promise<void>((resolve) => { releaseGate = resolve; });
        firstRun = callTool(harness, "run", { description: "parallel A", prompt: "prompt A", agent: "explore" });
        secondRun = callTool(harness, "run", { description: "parallel B", prompt: "prompt B", agent: "explore" });
        const deadline = Date.now() + 1000;
        while ((harness.broker as any).childRuns.size < 2 && Date.now() < deadline) await yieldTick();
        expect((harness.broker as any).childRuns.size).toBe(2);
        releaseGate();
        harness.childPromptGate = undefined;
        const [first, second] = await Promise.all([firstRun, secondRun]);
        expect(first.ok).toBe(true);
        expect(second.ok).toBe(true);
        expect(first.childSessionID).toBeTruthy();
        expect(second.childSessionID).toBeTruthy();
        expect(first.childSessionID).not.toBe(second.childSessionID);
      } finally {
        releaseGate();
        harness.childPromptGate = undefined;
        await (firstRun ?? Promise.resolve()).catch(() => undefined);
        await (secondRun ?? Promise.resolve()).catch(() => undefined);
        await harness.broker.dispose();
        expect(harness.activeHooks).toBe(0);
      }
    }
    {
      const harness = createHarness();
      try {
        await harness.broker.start();
        harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
        const first = await callTool(harness, "run", { description: "cancel relaunch task", prompt: "relaunch prompt", agent: "explore" });
        expect(first.ok).toBe(true);
        const childID = first.childSessionID!;
        harness.hookRefs["experimental.idle"]?.({
          sessionID: childID,
          background: [{ kind: "shell", sessionID: childID, shellID: "sh_relaunch", command: "sleep 30" }],
        });
        await delay(25);
        expect(harness.broker.hasActiveRuns("p1")).toBe(true);
        const cancelled = await callTool(harness, "cancel", { sessionID: childID });
        expect(cancelled.ok).toBe(true);
        const relaunched = await callTool(harness, "run", { description: "cancel relaunch task", prompt: "relaunch prompt", agent: "explore" });
        expect(relaunched.ok).toBe(true);
        expect(relaunched.childSessionID).toBeTruthy();
        expect(relaunched.childSessionID).not.toBe(childID);
      } finally {
        await harness.broker.dispose();
        expect(harness.activeHooks).toBe(0);
      }
    }
  });

  test("run treats empty optional model, sessionID, and agent as omitted while cancel stays strict", async () => {
    const harness = createHarness();
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      const validated = (harness.broker as any).validateInput({
        action: "run",
        description: "blank optionals task",
        prompt: "do work",
        model: "",
        sessionID: "",
        agent: "   ",
      });
      expect(validated).toMatchObject({ action: "run", agent: undefined, model: undefined, sessionID: undefined });
      expect(() => (harness.broker as any).validateInput({ action: "cancel", sessionID: "" })).toThrow(
        "sessionID must be a valid OpenCode session ID",
      );
      const outcome = await callTool(harness, "run", {
        description: "blank optionals task",
        prompt: "do work",
        model: "",
        sessionID: "",
        agent: "   ",
      });
      expect(outcome.ok).toBe(true);
      expect(outcome.errorCode).toBeNull();
      expect(typeof outcome.childSessionID).toBe("string");
      expect(outcome.childSessionID!.length).toBeGreaterThan(0);
      const cancelOutcome = await callTool(harness, "cancel", { sessionID: "" });
      expect(cancelOutcome.ok).toBe(false);
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("run rejects explicit non-chat and unknown models with MODEL_INVALID when the chat list is available", async () => {
    const harness = createHarness();
    try {
      const ctx: any = (harness.broker as any).ctx;
      ctx.model.list = async () => ({
        data: [
          { providerID: "openai", id: "gpt-5.4", type: "chat", variants: ["high", "low"] },
          { providerID: "openai", id: "text-embedding-3-small", type: "embedding" },
        ],
      });
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");

      const nonChat = await callTool(harness, "run", {
        description: "non-chat model task",
        prompt: "do work",
        agent: "general",
        model: "openai/text-embedding-3-small",
      });
      expect(nonChat.ok).toBe(false);
      expect(nonChat.errorCode).toBe("MODEL_INVALID");
      expect(nonChat.childSessionID).toBeNull();
      expect((harness.broker as any).childRuns.size).toBe(0);

      const unknown = await callTool(harness, "run", {
        description: "unknown model task",
        prompt: "do work",
        agent: "general",
        model: "anthropic/claude-nonexistent",
      });
      expect(unknown.ok).toBe(false);
      expect(unknown.errorCode).toBe("MODEL_INVALID");
      expect((harness.broker as any).childRuns.size).toBe(0);
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("run rejects an unknown variant for a chat model that declares variants, and accepts a valid chat model with variant", async () => {
    const harness = createHarness();
    try {
      const ctx: any = (harness.broker as any).ctx;
      ctx.model.list = async () => ({
        data: [{ providerID: "openai", id: "gpt-5.4", type: "chat", variants: ["high", "low"] }],
      });
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");

      const badVariant = await callTool(harness, "run", {
        description: "bad variant task",
        prompt: "do work",
        agent: "general",
        model: "openai/gpt-5.4#medium",
      });
      expect(badVariant.ok).toBe(false);
      expect(badVariant.errorCode).toBe("MODEL_INVALID");
      expect((harness.broker as any).childRuns.size).toBe(0);

      const valid = await callTool(harness, "run", {
        description: "valid variant task",
        prompt: "do work",
        agent: "general",
        model: "openai/gpt-5.4#high",
      });
      expect(valid.ok).toBe(true);
      expect(valid.errorCode).toBeNull();
      expect(typeof valid.childSessionID).toBe("string");
      const child = harness.sessions.get(valid.childSessionID!) as ChildState | undefined;
      expect(child?.model).toEqual({ providerID: "openai", id: "gpt-5.4", variant: "high" });
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("run fails open for an explicit model when the chat model list is empty or unavailable", async () => {
    for (const mode of ["empty", "fails"] as const) {
      const harness = createHarness();
      try {
        const ctx: any = (harness.broker as any).ctx;
        ctx.model.list = async () => {
          if (mode === "fails") throw new Error("model list unavailable");
          return { data: [] };
        };
        await harness.broker.start();
        harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
        const outcome = await callTool(harness, "run", {
          description: `fail open ${mode} task`,
          prompt: "do work",
          agent: "general",
          model: "anthropic/claude-nonexistent",
        });
        expect(outcome.ok).toBe(true);
        expect(outcome.errorCode).toBeNull();
        expect(typeof outcome.childSessionID).toBe("string");
      } finally {
        await harness.broker.dispose();
        expect(harness.activeHooks).toBe(0);
      }
    }
  });

  test("keeps run, security hooks, and cancel active while child waits on a background shell, without stalling siblings", async () => {
    const harness = createHarness();
    const ctx: any = (harness.broker as any).ctx;
    let promptCount = 0;
    ctx.session.prompt = async ({ sessionID }: { readonly sessionID: string }) => {
      promptCount += 1;
      const child = harness.sessions.get(sessionID) as ChildState;
      child.inFlightPrompts += 1;
      await yieldTick();
      if (promptCount === 1) {
        child.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "round 1 interim" }] });
      } else {
        child.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "round 2 final" }] });
      }
      child.inFlightPrompts -= 1;
      for (const resolve of child.waiters.splice(0)) resolve();
    };
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      const first = await callTool(harness, "run", {
        description: "explore with bg shell",
        prompt: "inspect",
        agent: "explore",
      });
      expect(first.ok).toBe(true);
      const childID = first.childSessionID!;
      await yieldTick();

      harness.hookRefs["experimental.idle"]?.({
        sessionID: childID,
        background: [{ kind: "shell", sessionID: childID, shellID: "sh_1", command: "gh api ..." }],
      });
      await harness.broker.handleEvent({
        type: "experimental.job.updated",
        data: { info: { id: "job_sh_1", sessionID: childID, kind: "shell", status: "running", shellID: "sh_1", command: "gh api ..." } },
      });
      await delay(25);

      expect(harness.broker.hasActiveRuns("p1")).toBe(true);
      expect(harness.broker.listActiveRuns("p1").map((r) => r.sessionID)).toEqual([childID]);
      expect(harness.broker.hasOtherActiveRuns("p1", ["other-child"])).toBe(false);

      const permEvent: any = { sessionID: childID, action: "edit", resources: ["foo.ts"] };
      await harness.hookRefs.evaluate?.(permEvent);
      expect(permEvent.effect).toBe("deny");
      await expect(harness.hookRefs.beforeTool?.({ sessionID: childID, tool: "shell", args: { command: "agy status" } })).rejects.toThrow("cannot invoke agy");

      const second = await callTool(harness, "run", {
        description: "parallel sibling",
        prompt: "other work",
        agent: "explore",
      });
      expect(second.ok).toBe(true);
      const siblingID = second.childSessionID!;
      await delay(50);
      expect(harness.broker.hasOtherActiveRuns("p1", [siblingID])).toBe(false);

      await harness.broker.handleEvent({
        type: "experimental.job.updated",
        data: { info: { id: "job_sh_1", sessionID: childID, kind: "shell", status: "completed", shellID: "sh_1", command: "gh api ..." } },
      });
      const child = harness.sessions.get(childID) as ChildState;
      child.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "round 2 final" }] });
      harness.hookRefs["experimental.idle"]?.({ sessionID: childID, background: [] });

      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && harness.broker.hasActiveRuns("p1")) await delay(20);
      expect(harness.broker.hasActiveRuns("p1")).toBe(false);
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("cancel succeeds with detached-shell warning when child is awaiting background shell", async () => {
    const harness = createHarness();
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      const started = await callTool(harness, "run", {
        description: "child with shell",
        prompt: "run shell",
        agent: "explore",
      });
      const childID = started.childSessionID!;
      harness.hookRefs["experimental.idle"]?.({
        sessionID: childID,
        background: [{ kind: "shell", sessionID: childID, shellID: "sh_2", command: "sleep 60" }],
      });
      await delay(25);
      expect(harness.broker.hasActiveRuns("p1")).toBe(true);

      const res = (await (harness.broker as any).handleMcpRpc(
        harness.cap,
        { jsonrpc: "2.0", id: ++harness.nextRpcId, method: "tools/call", params: { name: "cancel", arguments: { sessionID: childID } } },
        new AbortController().signal,
      )) as { content: Array<{ text: string }>; isError?: boolean };
      expect(res.isError).toBe(false);
      expect(res.content[0]!.text).toContain(`Cancelled OpenCode subagent child session "${childID}"`);
      expect(res.content[0]!.text).toContain("detached background shell job");
      expect(harness.broker.hasActiveRuns("p1")).toBe(false);
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("resolves cleanly when child background job is cancelled without a second turn or is marked persistent", async () => {
    for (const mode of ["cancelled", "persistent"] as const) {
      const harness = createHarness();
      try {
        await harness.broker.start();
        harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
        const started = await callTool(harness, "run", {
          description: `child ${mode} job`,
          prompt: "work",
          agent: "explore",
        });
        const childID = started.childSessionID!;
        harness.hookRefs["experimental.idle"]?.({
          sessionID: childID,
          background: [{ kind: "shell", sessionID: childID, shellID: `sh_${mode}`, command: "task" }],
        });
        await delay(25);
        expect(harness.broker.hasActiveRuns("p1")).toBe(true);

        await harness.broker.handleEvent({
          type: "experimental.job.updated",
          data: {
            info: {
              id: `job_${mode}`,
              sessionID: childID,
              kind: "shell",
              status: mode === "cancelled" ? "cancelled" : "running",
              shellID: `sh_${mode}`,
              ...(mode === "persistent" ? { persistent: true } : {}),
            },
          },
        });
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline && harness.broker.hasActiveRuns("p1")) await delay(20);
        expect(harness.broker.hasActiveRuns("p1")).toBe(false);
        expect((harness.broker as any).completedRuns.get(childID)?.status).toBe("completed");
      } finally {
        await harness.broker.dispose();
        expect(harness.activeHooks).toBe(0);
      }
    }
  });

  test("reload restoreInterruptedRuns keeps awaitingBackground child hooked without interrupting or injecting resume prompt", async () => {
    const harness = createHarness();
    let resumedSyntheticCount = 0;
    const ctx: any = (harness.broker as any).ctx;
    ctx.session.synthetic = async () => {
      resumedSyntheticCount += 1;
    };
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      const started = await callTool(harness, "run", {
        description: "reload bg shell",
        prompt: "work",
        agent: "explore",
      });
      const childID = started.childSessionID!;
      harness.hookRefs["experimental.idle"]?.({
        sessionID: childID,
        background: [{ kind: "shell", sessionID: childID, shellID: "sh_reload", command: "sleep" }],
      });
      await delay(25);

      await harness.broker.dispose();
      const childBeforeRestore = harness.sessions.get(childID) as ChildState;
      expect(childBeforeRestore.outcome).toBeUndefined();

      const reloaded = new SubagentBroker(ctx, process.cwd());
      try {
        await reloaded.restoreInterruptedRuns();
        await delay(25);
        expect(resumedSyntheticCount).toBe(0);
        expect(reloaded.hasActiveRuns("p1")).toBe(true);
        expect(reloaded.hasOtherActiveRuns("p1", ["other"])).toBe(false);
        const permEvent: any = { sessionID: childID, action: "edit", resources: ["foo.ts"] };
        await harness.hookRefs.evaluate?.(permEvent);
        expect(permEvent.effect).toBe("deny");

        await reloaded.handleEvent({
          type: "experimental.job.updated",
          data: {
            info: {
              id: "job_reload",
              sessionID: childID,
              kind: "shell",
              status: "completed",
              shellID: "sh_reload",
              command: "sleep",
            },
          },
        });
        const child = harness.sessions.get(childID) as ChildState;
        child.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "round 2 after reload" }] });
        harness.hookRefs["experimental.idle"]?.({ sessionID: childID, background: [] });

        const deadline = Date.now() + 2000;
        while (Date.now() < deadline && reloaded.hasActiveRuns("p1")) await delay(20);
        expect(reloaded.hasActiveRuns("p1")).toBe(false);
        expect(reloaded.shouldSuppressCancelledNotice(childID)).toBe(false);
        expect((reloaded as any).completedRuns.get(childID)?.status).toBe("completed");
      } finally {
        await reloaded.dispose();
      }
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("ignores parent session.execution.interrupted with reason=shutdown while user or omitted reason still cancels active runs", async () => {
    for (const reason of [undefined, "user"] as const) {
      const harness = createHarness();
      let releaseGate = () => {};
      let activeRun: Promise<ToolOutcome> | undefined;
      try {
        await harness.broker.start();
        harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
        harness.childPromptGate = new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
        activeRun = callTool(harness, "run", {
          description: `parent interrupt ${reason ?? "omitted"}`,
          prompt: "do work",
          agent: "explore",
        });
        const childID = await activeChildID(harness);

        await harness.broker.handleEvent({
          type: "session.execution.interrupted",
          data: { sessionID: "p1", reason: "shutdown" },
        });
        expect(harness.broker.hasActiveRuns("p1")).toBe(true);
        expect(harness.sessions.get(childID)?.outcome).toBeUndefined();

        const eventP = harness.broker.handleEvent({
          type: "session.execution.interrupted",
          data: reason ? { sessionID: "p1", reason } : { sessionID: "p1" },
        });
        releaseGate();
        harness.childPromptGate = undefined;
        const [outcome] = await Promise.all([activeRun, eventP]);
        expect(outcome.errorCode).toBe("PARENT_INTERRUPTED");
        expect(harness.broker.hasActiveRuns("p1")).toBe(false);
        expect(harness.sessions.get(childID)?.outcome).toBe("interrupted");
      } finally {
        releaseGate();
        harness.childPromptGate = undefined;
        await (activeRun ?? Promise.resolve()).catch(() => undefined);
        await harness.broker.dispose();
        expect(harness.activeHooks).toBe(0);
      }
    }
  });

  test("subagent instructions document state=running interim reports", async () => {
    const harness = createHarness();
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      const res = (await (harness.broker as any).handleMcpRpc(
        harness.cap,
        { jsonrpc: "2.0", id: ++harness.nextRpcId, method: "initialize", params: {} },
        new AbortController().signal,
      )) as { instructions?: string };
      expect(res.instructions).toContain('state="running"');
      expect(res.instructions).toContain('wait for state="completed"');
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("summons agy-client configured, default, and explicit-override subagents while rejecting orchestrator models", async () => {
    const harness = createHarness({
      agents: [
        { id: "build", mode: "primary", permissions: [] },
        { id: "agy-reader", mode: "subagent", model: { providerID: "agy-client", id: "gemini-4-neon", variant: "high" }, permissions: [{ action: "edit", resource: "*", effect: "deny" }] },
        { id: "agy-orch", mode: "subagent", model: { providerID: "agy-client", id: "gemini-pro-orchestrator-neon" }, permissions: [] },
        { id: "general", mode: "subagent", permissions: [] },
      ],
      models: [
        { providerID: "agy-client", id: "gemini-4-neon", type: "chat", variants: ["low", "high"] },
        { providerID: "agy-client", id: "gemini-4-hydrogen", type: "chat", variants: ["low", "medium"] },
        { providerID: "agy-client", id: "gemini-pro-orchestrator-neon", type: "chat", variants: ["high"] },
      ],
      defaultModel: { providerID: "agy-client", id: "gemini-4-hydrogen" },
    });
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");

      const listRes = (await (harness.broker as any).handleMcpRpc(
        harness.cap,
        { jsonrpc: "2.0", id: ++harness.nextRpcId, method: "tools/list", params: {} },
        new AbortController().signal,
      )) as { tools: Array<{ inputSchema: { properties: { agent: { enum?: string[] } } } }> };
      const agentEnum = listRes.tools[0].inputSchema.properties.agent.enum ?? [];
      expect(agentEnum).toContain("agy-reader");
      expect(agentEnum).toContain("general");
      expect(agentEnum).not.toContain("agy-orch");

      const configuredRun = await callTool(harness, "run", { description: "configured agy child", prompt: "inspect", agent: "agy-reader" });
      expect(configuredRun.ok).toBe(true);
      const deadline1 = Date.now() + 2000;
      while (harness.broker.hasActiveRuns("p1") && Date.now() < deadline1) await yieldTick();
      expect(harness.sessions.get(configuredRun.childSessionID!)?.model).toEqual({ providerID: "agy-client", id: "gemini-4-neon", variant: "high" });

      const defaultRun = await callTool(harness, "run", { description: "default agy child", prompt: "inspect", agent: "general" });
      expect(defaultRun.ok).toBe(true);
      const deadline2 = Date.now() + 2000;
      while (harness.broker.hasActiveRuns("p1") && Date.now() < deadline2) await yieldTick();
      expect(harness.sessions.get(defaultRun.childSessionID!)?.model).toEqual({ providerID: "agy-client", id: "gemini-4-hydrogen" });

      const overrideRun = await callTool(harness, "run", { description: "override agy child", prompt: "inspect", agent: "general", model: "agy-client/gemini-4-neon#low" });
      expect(overrideRun.ok).toBe(true);
      const deadline3 = Date.now() + 2000;
      while (harness.broker.hasActiveRuns("p1") && Date.now() < deadline3) await yieldTick();
      expect(harness.sessions.get(overrideRun.childSessionID!)?.model).toEqual({ providerID: "agy-client", id: "gemini-4-neon", variant: "low" });

      const orchReject = await callTool(harness, "run", { description: "orch child", prompt: "inspect", agent: "general", model: "agy-client/gemini-pro-orchestrator-neon" });
      expect(orchReject).toEqual({ ok: false, childSessionID: null, errorCode: "MODEL_INVALID" });
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("treats orchestrator default model as unset and blocks orchestrator drift and restore", async () => {
    const harness = createHarness({
      agents: [
        { id: "build", mode: "primary", permissions: [] },
        { id: "general", mode: "subagent", permissions: [] },
      ],
      models: [
        { providerID: "agy-client", id: "gemini-4-neon", type: "chat" },
        { providerID: "agy-client", id: "gemini-pro-orchestrator", type: "chat" },
      ],
      defaultModel: { providerID: "agy-client", id: "gemini-pro-orchestrator" },
    });
    let releaseGate = () => {};
    let activeRun: Promise<ToolOutcome> | undefined;
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");

      const initRes = (await (harness.broker as any).handleMcpRpc(
        harness.cap,
        { jsonrpc: "2.0", id: ++harness.nextRpcId, method: "initialize", params: {} },
        new AbortController().signal,
      )) as { instructions?: string };
      expect(initRes.instructions).toContain("- general [requires model]");

      const missingModel = await callTool(harness, "run", { description: "missing", prompt: "inspect", agent: "general" });
      expect(missingModel).toEqual({ ok: false, childSessionID: null, errorCode: "MODEL_REQUIRED" });

      const persistedOrchId = "resume-orch-blocked";
      harness.sessions.set(persistedOrchId, {
        id: persistedOrchId,
        parentID: "p1",
        agent: "general",
        model: { providerID: "agy-client", id: "gemini-pro-orchestrator" },
        location: { directory: process.cwd() },
        metadata: { opencodeAgyClientSubagent: { parentSessionID: "p1", agent: "general", runID: "r-orch" } },
        permissions: [],
        messages: [],
        waiters: [],
        inFlightPrompts: 0,
      });
      harness.seededResumeChildIDs.add(persistedOrchId);
      const storageKey = (harness.broker as any).interruptedRunsStorageKey() as string;
      harness.store.set(storageKey, {
        savedAt: Date.now(),
        runs: [{
          runID: "r-orch",
          parentSessionID: "p1",
          childSessionID: persistedOrchId,
          parentCwd: process.cwd(),
          description: "orch resume",
          agent: "general",
          model: { providerID: "agy-client", id: "gemini-pro-orchestrator" },
          readOnly: false,
        }],
      });
      await harness.broker.restoreInterruptedRuns();
      expect(harness.promptedSeededChildIDs.has(persistedOrchId)).toBe(false);
      expect(harness.store.has(storageKey)).toBe(false);

      harness.childPromptGate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      activeRun = callTool(harness, "run", { description: "valid child", prompt: "inspect", agent: "general", model: "agy-client/gemini-4-neon" });
      const cid = await activeChildID(harness);
      const eventP = harness.broker.handleEvent({
        type: "session.model.selected",
        data: { sessionID: cid, model: { providerID: "agy-client", id: "gemini-pro-orchestrator-neon" } },
      });
      releaseGate();
      harness.childPromptGate = undefined;
      const [outcome] = await Promise.all([activeRun, eventP]);
      expect(outcome.ok).toBe(false);
      expect(outcome.errorCode).toBe("MODEL_DRIFT");
      expect(harness.broker.hasActiveRuns("p1")).toBe(false);
    } finally {
      releaseGate();
      harness.childPromptGate = undefined;
      await (activeRun ?? Promise.resolve()).catch(() => undefined);
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("checkAgyModelBlocked fails fast with MODEL_BLOCKED before approval while leaving non-agy children untouched", async () => {
    let approvalAssertCalls = 0;
    const harness = createHarness({
      agents: [
        { id: "build", mode: "primary", permissions: [] },
        { id: "general", mode: "subagent", permissions: [] },
      ],
      models: [
        { providerID: "agy-client", id: "gemini-4-neon", type: "chat" },
        { providerID: "openai", id: "gpt-5.4", type: "chat" },
      ],
      checkAgyModelBlocked: (modelID) => (modelID.includes("gemini") ? "cooldown active" : undefined),
      onPermissionAssert: () => {
        approvalAssertCalls += 1;
      },
    });
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");

      const blocked = await callTool(harness, "run", { description: "blocked agy", prompt: "inspect", agent: "general", model: "agy-client/gemini-4-neon" });
      expect(blocked).toEqual({ ok: false, childSessionID: null, errorCode: "MODEL_BLOCKED" });
      expect(approvalAssertCalls).toBe(0);
      expect(harness.sessions.size).toBe(1);

      const nonAgy = await callTool(harness, "run", { description: "allowed openai", prompt: "inspect", agent: "general", model: "openai/gpt-5.4" });
      expect(nonAgy.ok).toBe(true);
      expect(approvalAssertCalls).toBe(1);
      const deadline = Date.now() + 2000;
      while (harness.broker.hasActiveRuns("p1") && Date.now() < deadline) await yieldTick();
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("evaluatePermission narrows antigravity.* blocking for agy-client children and exposes child helpers + reload restore", async () => {
    const harness = createHarness({
      agents: [
        { id: "build", mode: "primary", permissions: [] },
        { id: "explore", mode: "subagent", model: { providerID: "agy-client", id: "gemini-4-neon" }, permissions: [{ action: "edit", resource: "*", effect: "deny" }] },
        { id: "non-agy", mode: "subagent", model: { providerID: "openai", id: "gpt-5.4" }, permissions: [] },
      ],
      models: [
        { providerID: "agy-client", id: "gemini-4-neon", type: "chat" },
        { providerID: "openai", id: "gpt-5.4", type: "chat" },
      ],
    });
    let releaseGate = () => {};
    let agyRun: Promise<ToolOutcome> | undefined;
    let nonAgyRun: Promise<ToolOutcome> | undefined;
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      harness.childPromptGate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      agyRun = callTool(harness, "run", { description: "agy ro child", prompt: "inspect", agent: "explore" });
      const agyChildId = await activeChildID(harness);
      expect(harness.broker.isChildSession(agyChildId)).toBe(true);
      expect(harness.broker.isReadOnlyChildSession(agyChildId)).toBe(true);

      const evaluate = harness.hookRefs.evaluate!;
      const allowCodeMode: any = { sessionID: agyChildId, action: "antigravity.opencode_execute", effect: undefined };
      await evaluate(allowCodeMode);
      expect(allowCodeMode.effect).toBeUndefined();

      for (const blockedAction of [
        "antigravity.opencode_worktree",
        "antigravity.opencode_session_move",
        "antigravity.invoke_subagent",
        "antigravity.define_subagent",
        "antigravity.manage_subagents",
        "antigravity.swarm",
        "antigravity.subagent",
        "antigravity.run_workflow",
        "antigravity.mcp_opencode-subagent_deadbeef_run",
        "opencode_agy_client.subagent",
      ]) {
        const evt: any = { sessionID: agyChildId, action: blockedAction, effect: undefined };
        await evaluate(evt);
        expect(evt.effect).toBe("deny");
      }

      const metaBlocked: any = { sessionID: agyChildId, action: "antigravity.other", metadata: { tool: "invoke_subagent" }, effect: undefined };
      await evaluate(metaBlocked);
      expect(metaBlocked.effect).toBe("deny");

      const metaRoEdit: any = { sessionID: agyChildId, action: "antigravity.other", metadata: { tool: "write_file" }, effect: undefined };
      await evaluate(metaRoEdit);
      expect(metaRoEdit.effect).toBe("deny");

      const roEdit: any = { sessionID: agyChildId, action: "edit", resources: ["src/index.ts"], effect: undefined };
      await evaluate(roEdit);
      expect(roEdit.effect).toBe("deny");

      const agyShell: any = { sessionID: agyChildId, action: "shell", resources: ["agy status"], effect: undefined };
      await evaluate(agyShell);
      expect(agyShell.effect).toBe("deny");

      const sensRead: any = { sessionID: agyChildId, action: "read", resources: [".env"], effect: undefined };
      await evaluate(sensRead);
      expect(sensRead.effect).toBe("deny");

      nonAgyRun = callTool(harness, "run", { description: "non-agy child", prompt: "inspect", agent: "non-agy" });
      const deadlineNonAgy = Date.now() + 2000;
      while ((harness.broker as any).childRuns.size < 2 && Date.now() < deadlineNonAgy) await yieldTick();
      const nonAgyId = [...((harness.broker as any).childRuns.keys() as Iterable<string>)].find((id) => id !== agyChildId)!;
      expect(harness.broker.isChildSession(nonAgyId)).toBe(true);
      expect(harness.broker.isReadOnlyChildSession(nonAgyId)).toBe(false);
      const nonAgyAntigravity: any = { sessionID: nonAgyId, action: "antigravity.opencode_execute", effect: undefined };
      await evaluate(nonAgyAntigravity);
      expect(nonAgyAntigravity.effect).toBe("deny");

      releaseGate();
      harness.childPromptGate = undefined;
      await Promise.all([agyRun, nonAgyRun]);
      const settleDeadline = Date.now() + 2000;
      while (harness.broker.hasActiveRuns("p1") && Date.now() < settleDeadline) await yieldTick();

      const persistedAgyId = "resume-agy-ok";
      harness.sessions.set(persistedAgyId, {
        id: persistedAgyId,
        parentID: "p1",
        agent: "explore",
        model: { providerID: "agy-client", id: "gemini-4-neon" },
        location: { directory: process.cwd() },
        metadata: { opencodeAgyClientSubagent: { parentSessionID: "p1", agent: "explore", runID: "r-agy-ok", model: "agy-client/gemini-4-neon" } },
        permissions: [],
        messages: [],
        waiters: [],
        inFlightPrompts: 0,
      });
      harness.seededResumeChildIDs.add(persistedAgyId);
      const storageKey = (harness.broker as any).interruptedRunsStorageKey() as string;
      harness.store.set(storageKey, {
        savedAt: Date.now(),
        runs: [{
          runID: "r-agy-ok",
          parentSessionID: "p1",
          childSessionID: persistedAgyId,
          parentCwd: process.cwd(),
          description: "resumed agy child",
          agent: "explore",
          model: { providerID: "agy-client", id: "gemini-4-neon" },
          readOnly: true,
        }],
      });
      await harness.broker.hydrateReloadCancelledChildren();
      expect(harness.broker.isChildSession(persistedAgyId)).toBe(true);
      await harness.broker.restoreInterruptedRuns();
      const restoreDeadline = Date.now() + 2000;
      while (harness.broker.hasActiveRuns("p1") && Date.now() < restoreDeadline) await yieldTick();
      expect(harness.promptedSeededChildIDs.has(persistedAgyId)).toBe(true);
      expect(harness.driftedChildPrompted).toBe(false);
      expect(harness.store.has(storageKey)).toBe(false);
    } finally {
      releaseGate();
      harness.childPromptGate = undefined;
      await Promise.allSettled([agyRun ?? Promise.resolve(), nonAgyRun ?? Promise.resolve()]);
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("ignores child session.execution.interrupted with reason=shutdown while user or omitted reason still cancels it", async () => {
    for (const reason of [undefined, "user"] as const) {
      const harness = createHarness();
      let releaseGate = () => {};
      let activeRun: Promise<ToolOutcome> | undefined;
      try {
        await harness.broker.start();
        harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
        harness.childPromptGate = new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
        activeRun = callTool(harness, "run", {
          description: `child interrupt ${reason ?? "omitted"}`,
          prompt: "do work",
          agent: "explore",
        });
        const childID = await activeChildID(harness);

        await harness.broker.handleEvent({
          type: "session.execution.interrupted",
          data: { sessionID: childID, reason: "shutdown" },
        });
        expect(harness.broker.hasActiveRuns("p1")).toBe(true);
        expect(harness.sessions.get(childID)?.outcome).toBeUndefined();

        const eventP = harness.broker.handleEvent({
          type: "session.execution.interrupted",
          data: reason ? { sessionID: childID, reason } : { sessionID: childID },
        });
        releaseGate();
        harness.childPromptGate = undefined;
        const [outcome] = await Promise.all([activeRun, eventP]);
        expect(outcome.errorCode).toBe("CHILD_INTERRUPTED");
        expect(harness.broker.hasActiveRuns("p1")).toBe(false);
      } finally {
        releaseGate();
        harness.childPromptGate = undefined;
        await (activeRun ?? Promise.resolve()).catch(() => undefined);
        await harness.broker.dispose();
        expect(harness.activeHooks).toBe(0);
      }
    }
  });

  test("dispose with reason=shutdown persists awaitingBackground runs and restores them within the 10-minute shutdown TTL", async () => {
    const harness = createHarness();
    let resumedSyntheticCount = 0;
    const ctx: any = (harness.broker as any).ctx;
    ctx.session.synthetic = async () => {
      resumedSyntheticCount += 1;
    };
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      const started = await callTool(harness, "run", {
        description: "shutdown bg shell",
        prompt: "work",
        agent: "explore",
      });
      const childID = started.childSessionID!;
      harness.hookRefs["experimental.idle"]?.({
        sessionID: childID,
        background: [{ kind: "shell", sessionID: childID, shellID: "sh_shutdown", command: "sleep" }],
      });
      await delay(25);

      await harness.broker.dispose({ reason: "shutdown" });
      const storageKey = (harness.broker as any).interruptedRunsStorageKey() as string;
      const stored = harness.store.get(storageKey) as any;
      expect(stored?.reason).toBe("shutdown");
      expect(Array.isArray(stored?.runs)).toBe(true);
      expect(stored.runs.length).toBe(1);
      expect(stored.runs[0]?.awaitingBackground).toBe(true);

      // Simulate 5 minutes elapsed (past 60s reload TTL, within 10-minute shutdown TTL)
      harness.store.set(storageKey, { ...stored, savedAt: Date.now() - 5 * 60_000 });

      const reloaded = new SubagentBroker(ctx, process.cwd());
      try {
        await reloaded.restoreInterruptedRuns();
        await delay(25);
        expect(resumedSyntheticCount).toBe(0);
        expect(reloaded.hasActiveRuns("p1")).toBe(true);
      } finally {
        await reloaded.dispose();
      }
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("dispose reload detaches active non-agy-client child without interrupt and restore adopts it without wait stall", async () => {
    const harness = createHarness();
    const ctx: any = (harness.broker as any).ctx;
    let releaseDisposeWait = () => {};
    const disposeWaitGate = new Promise<void>((resolve) => {
      releaseDisposeWait = resolve;
    });
    let waitStartedResolve = () => {};
    const waitStarted = new Promise<void>((resolve) => {
      waitStartedResolve = resolve;
    });
    let phase: "dispose" | "restore" = "dispose";
    let restoreWaitCalls = 0;
    let releaseRestoreWait = () => {};
    const restoreWaitGate = new Promise<void>((resolve) => {
      releaseRestoreWait = resolve;
    });
    let interruptCalls = 0;
    const originalInterrupt = ctx.session.interrupt.bind(ctx.session);
    ctx.session.interrupt = async (input: any) => {
      interruptCalls += 1;
      return originalInterrupt(input);
    };
    ctx.session.wait = async ({ sessionID }: { sessionID: string }) => {
      const child = harness.sessions.get(sessionID) as ChildState | undefined;
      if (!child) return;
      if (phase === "dispose") {
        if (child.outcome === "interrupted") return;
        waitStartedResolve();
        await disposeWaitGate;
        return;
      }
      restoreWaitCalls += 1;
      await restoreWaitGate;
    };
    let activeRun: Promise<ToolOutcome> | undefined;
    let reloaded: SubagentBroker | undefined;
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      activeRun = callTool(harness, "run", { description: "detached task", prompt: "work", agent: "explore" });
      await waitStarted;
      const childID = await activeChildID(harness);
      const storageKey = (harness.broker as any).interruptedRunsStorageKey() as string;

      await harness.broker.dispose({ reason: "reload" });
      expect(interruptCalls).toBe(0);
      const child = harness.sessions.get(childID) as ChildState;
      expect(child.outcome).toBeUndefined();
      expect((harness.broker as any).reloadCancelledChildren.has(childID)).toBe(false);
      const stored = harness.store.get(storageKey) as any;
      expect(stored?.reason).toBe("reload");
      expect(stored?.runs.map((item: any) => item.childSessionID)).toEqual([childID]);
      expect(stored?.runs[0]?.awaitingBackground).toBeUndefined();

      const now = Date.now();
      child.time = { created: now - 60_000, updated: now, busy: now - 100, idle: now - 5_000 };
      phase = "restore";
      const syntheticCalls: any[] = [];
      ctx.session.synthetic = async (input: any) => {
        syntheticCalls.push(input);
      };
      reloaded = new SubagentBroker(ctx, process.cwd());
      const restoreStartedAt = Date.now();
      await reloaded.restoreInterruptedRuns();
      expect(Date.now() - restoreStartedAt).toBeLessThan(1_500);
      expect(restoreWaitCalls).toBe(1);
      expect(syntheticCalls).toEqual([]);
      expect(reloaded.hasActiveRuns("p1")).toBe(true);
      expect(harness.store.has(storageKey)).toBe(false);

      const finishedAt = Date.now();
      child.time = { created: now - 60_000, updated: finishedAt, busy: now - 100, idle: finishedAt };
      releaseRestoreWait();
      const deadline = Date.now() + 2_000;
      while (reloaded.hasActiveRuns("p1") && Date.now() < deadline) await yieldTick();
      expect(reloaded.hasActiveRuns("p1")).toBe(false);
      expect((reloaded as any).completedRuns.get(childID)?.status).toBe("completed");
    } finally {
      releaseDisposeWait();
      releaseRestoreWait();
      await (activeRun ?? Promise.resolve()).catch(() => undefined);
      await reloaded?.dispose().catch(() => undefined);
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("dispose shutdown interrupts active non-agy-client child and persists shutdown reason", async () => {
    const harness = createHarness();
    const ctx: any = (harness.broker as any).ctx;
    let releaseDisposeWait = () => {};
    const disposeWaitGate = new Promise<void>((resolve) => {
      releaseDisposeWait = resolve;
    });
    let waitStartedResolve = () => {};
    const waitStarted = new Promise<void>((resolve) => {
      waitStartedResolve = resolve;
    });
    let interruptCalls = 0;
    const originalInterrupt = ctx.session.interrupt.bind(ctx.session);
    ctx.session.interrupt = async (input: any) => {
      interruptCalls += 1;
      return originalInterrupt(input);
    };
    ctx.session.wait = async ({ sessionID }: { sessionID: string }) => {
      const child = harness.sessions.get(sessionID) as ChildState | undefined;
      if (!child || child.outcome === "interrupted") return;
      waitStartedResolve();
      await disposeWaitGate;
    };
    let activeRun: Promise<ToolOutcome> | undefined;
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      activeRun = callTool(harness, "run", { description: "shutdown task", prompt: "work", agent: "explore" });
      await waitStarted;
      const childID = await activeChildID(harness);
      const storageKey = (harness.broker as any).interruptedRunsStorageKey() as string;

      await harness.broker.dispose({ reason: "shutdown" });
      expect(interruptCalls).toBe(1);
      const child = harness.sessions.get(childID) as ChildState;
      expect(child.outcome).toBe("interrupted");
      expect((harness.broker as any).reloadCancelledChildren.has(childID)).toBe(true);
      const stored = harness.store.get(storageKey) as any;
      expect(stored?.reason).toBe("shutdown");
      expect(stored?.runs.map((item: any) => item.childSessionID)).toEqual([childID]);
    } finally {
      releaseDisposeWait();
      await (activeRun ?? Promise.resolve()).catch(() => undefined);
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("dispose reload interrupts active agy-client child and marks it reload-cancelled", async () => {
    const harness = createHarness({
      models: [{ providerID: "agy-client", id: "gemini-4-neon", type: "chat" }],
    });
    const ctx: any = (harness.broker as any).ctx;
    let releaseDisposeWait = () => {};
    const disposeWaitGate = new Promise<void>((resolve) => {
      releaseDisposeWait = resolve;
    });
    let waitStartedResolve = () => {};
    const waitStarted = new Promise<void>((resolve) => {
      waitStartedResolve = resolve;
    });
    let interruptCalls = 0;
    const originalInterrupt = ctx.session.interrupt.bind(ctx.session);
    ctx.session.interrupt = async (input: any) => {
      interruptCalls += 1;
      return originalInterrupt(input);
    };
    ctx.session.wait = async ({ sessionID }: { sessionID: string }) => {
      const child = harness.sessions.get(sessionID) as ChildState | undefined;
      if (!child || child.outcome === "interrupted") return;
      waitStartedResolve();
      await disposeWaitGate;
    };
    let activeRun: Promise<ToolOutcome> | undefined;
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      activeRun = callTool(harness, "run", {
        description: "agy reload task",
        prompt: "work",
        agent: "explore",
        model: "agy-client/gemini-4-neon",
      });
      await waitStarted;
      const childID = await activeChildID(harness);
      const storageKey = (harness.broker as any).interruptedRunsStorageKey() as string;

      await harness.broker.dispose({ reason: "reload" });
      expect(interruptCalls).toBe(1);
      const child = harness.sessions.get(childID) as ChildState;
      expect(child.outcome).toBe("interrupted");
      expect((harness.broker as any).reloadCancelledChildren.has(childID)).toBe(true);
      const stored = harness.store.get(storageKey) as any;
      expect(stored?.reason).toBe("reload");
      expect(stored?.runs.map((item: any) => item.childSessionID)).toEqual([childID]);
    } finally {
      releaseDisposeWait();
      await (activeRun ?? Promise.resolve()).catch(() => undefined);
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("cascading reloads preserve prior persisted runs both with 0 new runs and when merging a new active run", async () => {
    // Case 1: Broker B boots and disposes with 0 new active runs
    {
      const harness = createHarness();
      const ctx: any = (harness.broker as any).ctx;
      const resumedIDs: string[] = [];
      ctx.session.synthetic = async ({ sessionID }: { sessionID: string }) => {
        resumedIDs.push(sessionID);
      };
      try {
        await harness.broker.start();
        harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
        const started = await callTool(harness, "run", { description: "child1", prompt: "work", agent: "explore" });
        const child1 = started.childSessionID!;
        await harness.broker.dispose({ reason: "reload" });

        const brokerB = new SubagentBroker(ctx, process.cwd());
        await brokerB.start();
        await brokerB.dispose({ reason: "reload" });

        const brokerC = new SubagentBroker(ctx, process.cwd());
        try {
          await brokerC.restoreInterruptedRuns();
          expect(resumedIDs).toEqual([child1]);
        } finally {
          await brokerC.dispose();
        }
      } finally {
        await harness.broker.dispose();
        expect(harness.activeHooks).toBe(0);
      }
    }

    // Case 2: Broker B boots, starts child2, and disposes before restoreInterruptedRuns runs
    {
      const harness = createHarness();
      const ctx: any = (harness.broker as any).ctx;
      const resumedIDs: string[] = [];
      ctx.session.synthetic = async ({ sessionID }: { sessionID: string }) => {
        resumedIDs.push(sessionID);
      };
      try {
        await harness.broker.start();
        harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
        const started1 = await callTool(harness, "run", { description: "child1", prompt: "work", agent: "explore" });
        const child1 = started1.childSessionID!;
        await harness.broker.dispose({ reason: "reload" });

        const brokerB = new SubagentBroker(ctx, process.cwd());
        await brokerB.start();
        const capB = await brokerB.issueCapability("p1", process.cwd(), "build");
        const started2 = await callTool({ ...harness, broker: brokerB, cap: capB }, "run", { description: "child2", prompt: "work2", agent: "explore" });
        const child2 = started2.childSessionID!;
        await brokerB.dispose({ reason: "reload" });

        const brokerC = new SubagentBroker(ctx, process.cwd());
        try {
          await brokerC.restoreInterruptedRuns();
          expect(resumedIDs.sort()).toEqual([child1, child2].sort());
        } finally {
          await brokerC.dispose();
        }
      } finally {
        await harness.broker.dispose();
        expect(harness.activeHooks).toBe(0);
      }
    }
  });

  test("dispose during pending ctx.session.prompt does not persist unprompted child for reload resume", async () => {
    const harness = createHarness();
    let releaseGate = () => {};
    let activeRun: Promise<ToolOutcome> | undefined;
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      harness.childPromptGate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      activeRun = callTool(harness, "run", { description: "launch race", prompt: "work", agent: "explore" });
      await activeChildID(harness);

      const storageKey = (harness.broker as any).interruptedRunsStorageKey() as string;
      const disposeP = harness.broker.dispose({ reason: "reload" });
      releaseGate();
      harness.childPromptGate = undefined;
      await Promise.allSettled([activeRun, disposeP]);

      expect(harness.store.has(storageKey)).toBe(false);
    } finally {
      releaseGate();
      harness.childPromptGate = undefined;
      await (activeRun ?? Promise.resolve()).catch(() => undefined);
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("deliberate parent stop during post-reload window drops persisted child runs before restoreInterruptedRuns", async () => {
    const harness = createHarness();
    const ctx: any = (harness.broker as any).ctx;
    let resumedCount = 0;
    ctx.session.synthetic = async () => {
      resumedCount += 1;
    };
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      const started = await callTool(harness, "run", { description: "child to drop", prompt: "work", agent: "explore" });
      const childID = started.childSessionID!;
      await harness.broker.dispose({ reason: "reload" });

      const storageKey = (harness.broker as any).interruptedRunsStorageKey() as string;
      expect(harness.store.has(storageKey)).toBe(true);

      const reloaded = new SubagentBroker(ctx, process.cwd());
      try {
        await reloaded.hydrateReloadCancelledChildren();
        expect(reloaded.isChildSession(childID)).toBe(true);

        await reloaded.handleEvent({
          type: "session.execution.interrupted",
          data: { sessionID: "p1", reason: "user" },
        });
        expect(harness.store.has(storageKey)).toBe(false);
        expect(reloaded.isChildSession(childID)).toBe(false);

        await reloaded.restoreInterruptedRuns();
        expect(resumedCount).toBe(0);
        expect(reloaded.hasActiveRuns("p1")).toBe(false);
      } finally {
        await reloaded.dispose();
      }
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("agy-client child session can read own Antigravity step outputs while other .gemini paths and edits stay denied", async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-step-out-"));
    const homeDir = path.join(tmpBase, "Home With Spaces");
    const workspaceDir = path.join(tmpBase, "workspace");
    const acpId = "11111111-2222-4333-8444-555555555555";
    const otherAcpId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

    const cliStepsDir = path.join(homeDir, ".gemini", "antigravity-cli", "brain", acpId, ".system_generated", "steps", "15");
    const appStepsDir = path.join(homeDir, ".gemini", "antigravity", "brain", acpId, ".system_generated", "steps", "15");
    const otherStepsDir = path.join(homeDir, ".gemini", "antigravity-cli", "brain", otherAcpId, ".system_generated", "steps", "15");
    const ownLogsDir = path.join(homeDir, ".gemini", "antigravity-cli", "brain", acpId, "logs");
    const ownScratchDir = path.join(homeDir, ".gemini", "antigravity-cli", "brain", acpId, "scratch");
    const geminiDir = path.join(homeDir, ".gemini");

    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(cliStepsDir, { recursive: true });
    fs.mkdirSync(appStepsDir, { recursive: true });
    fs.mkdirSync(otherStepsDir, { recursive: true });
    fs.mkdirSync(ownLogsDir, { recursive: true });
    fs.mkdirSync(ownScratchDir, { recursive: true });

    const ownCliOutput = path.join(cliStepsDir, "output.txt");
    const ownAppOutput = path.join(appStepsDir, "output.txt");
    const otherOutput = path.join(otherStepsDir, "output.txt");
    const ownTranscript = path.join(ownLogsDir, "transcript.jsonl");
    const ownScratch = path.join(ownScratchDir, "tmp.txt");
    const oauthCreds = path.join(geminiDir, "oauth_creds.json");
    const stepEnv = path.join(cliStepsDir, ".env");

    fs.writeFileSync(ownCliOutput, "truncated output\n");
    fs.writeFileSync(ownAppOutput, "app truncated output\n");
    fs.writeFileSync(otherOutput, "other output\n");
    fs.writeFileSync(ownTranscript, "{}\n");
    fs.writeFileSync(ownScratch, "scratch\n");
    fs.writeFileSync(oauthCreds, "{\"secret\":true}\n");
    fs.writeFileSync(stepEnv, "SECRET=1\n");

    const ownCliFileUri = pathToFileURL(ownCliOutput).href;
    const traversalPath = path.join(cliStepsDir, "..", "..", "..", "logs", "transcript.jsonl");
    const encodedTraversalUri = `${pathToFileURL(cliStepsDir).href}/%2e%2e/%2e%2e/%2e%2e/logs/transcript.jsonl`;
    const wildcardPath = path.join(homeDir, ".gemini", "antigravity-cli", "brain", acpId, ".system_generated", "steps", "*", "output.txt");
    const adsPath = `${ownCliOutput}:$DATA`;

    let symlinkLeakPath: string | undefined;
    try {
      const candidate = path.join(cliStepsDir, "leak.txt");
      fs.symlinkSync(oauthCreds, candidate, "file");
      symlinkLeakPath = candidate;
    } catch {
      try {
        const junctionDir = path.join(cliStepsDir, "gemini-junction");
        fs.symlinkSync(geminiDir, junctionDir, "junction");
        symlinkLeakPath = path.join(junctionDir, "oauth_creds.json");
      } catch {
        symlinkLeakPath = undefined;
      }
    }

    const harness = createHarness({
      root: workspaceDir,
      homeDir,
      defaultModel: { providerID: "agy-client", id: "gemini-3-flash" },
      agents: [{ id: "general", name: "general", mode: "subagent", permission: [] }],
      getChildAcpSessionID: (sid) => (sid ? acpId : undefined),
    });

    let releaseGate = () => {};
    let activeRun: Promise<ToolOutcome> | undefined;
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", workspaceDir, "build");
      harness.childPromptGate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      activeRun = callTool(harness, "run", { description: "agy child", prompt: "inspect", agent: "general" });
      const childID = await activeChildID(harness);

      const evaluate = harness.hookRefs.evaluate!;
      const beforeTool = harness.hookRefs.beforeTool!;
      expect(typeof evaluate).toBe("function");
      expect(typeof beforeTool).toBe("function");

      // Allowed reads: antigravity-cli, antigravity, file:/// URI, homeDir with spaces
      for (const allowedPath of [ownCliOutput, ownAppOutput, ownCliFileUri]) {
        const ev: any = { sessionID: childID, action: "read", resources: [allowedPath], effect: "ask" };
        await evaluate(ev);
        expect(ev.effect).toBe("allow");
        await expect(beforeTool({ sessionID: childID, tool: "read", args: { path: allowedPath } })).resolves.toBeUndefined();
        await expect(beforeTool({ sessionID: childID, tool: "read_file", args: { file_path: allowedPath } })).resolves.toBeUndefined();
      }

      // Allowed shell commands targeting own step output
      for (const cmd of [
        `Get-Content "${ownCliOutput}"`,
        `cat "${ownCliOutput}"`,
        `python script.py --file="${ownCliOutput}"`,
      ]) {
        const ev: any = { sessionID: childID, action: "shell", resources: [cmd], effect: "ask" };
        await evaluate(ev);
        expect(ev.effect).not.toBe("deny");
        await expect(beforeTool({ sessionID: childID, tool: "shell", args: { command: cmd } })).resolves.toBeUndefined();
      }

      // Denied edits/writes targeting own step output
      for (const writeAction of ["edit", "write", "write_file", "edit_file"]) {
        const ev: any = { sessionID: childID, action: writeAction, resources: [ownCliOutput], effect: "ask" };
        await evaluate(ev);
        expect(ev.effect).toBe("deny");
        await expect(beforeTool({ sessionID: childID, tool: writeAction, args: { path: ownCliOutput } })).rejects.toThrow(
          /credential or secret/,
        );
      }

      // Denied paths in both evaluatePermission and beforeTool
      const deniedPaths = [
        otherOutput,
        ownTranscript,
        ownScratch,
        oauthCreds,
        traversalPath,
        encodedTraversalUri,
        wildcardPath,
        adsPath,
        stepEnv,
        ...(symlinkLeakPath ? [symlinkLeakPath] : []),
      ];
      for (const deniedPath of deniedPaths) {
        expect(isChildStepOutputPath(workspaceDir, deniedPath, acpId, homeDir)).toBe(false);
        const ev: any = { sessionID: childID, action: "read", resources: [deniedPath], effect: "ask" };
        await evaluate(ev);
        expect(ev.effect).toBe("deny");
        await expect(beforeTool({ sessionID: childID, tool: "read", args: { path: deniedPath } })).rejects.toThrow(
          /credential or secret/,
        );
      }

      // Denied compound shell command accessing both own step output and oauth_creds.json
      const compoundCmd = `cat "${ownCliOutput}" && cat "${oauthCreds}"`;
      const compoundEv: any = { sessionID: childID, action: "shell", resources: [compoundCmd], effect: "ask" };
      await evaluate(compoundEv);
      expect(compoundEv.effect).toBe("deny");
      await expect(beforeTool({ sessionID: childID, tool: "shell", args: { command: compoundCmd } })).rejects.toThrow(
        /credential or secret/,
      );

      releaseGate();
      harness.childPromptGate = undefined;
      await activeRun;
    } finally {
      releaseGate();
      harness.childPromptGate = undefined;
      await (activeRun ?? Promise.resolve()).catch(() => undefined);
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  test("non-agy-client child model cannot read Antigravity step outputs even when getChildAcpSessionID returns an ID", async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-step-nonagy-"));
    const homeDir = path.join(tmpBase, "home");
    const workspaceDir = path.join(tmpBase, "workspace");
    const acpId = "11111111-2222-4333-8444-555555555555";
    const cliStepsDir = path.join(homeDir, ".gemini", "antigravity-cli", "brain", acpId, ".system_generated", "steps", "15");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(cliStepsDir, { recursive: true });
    const ownCliOutput = path.join(cliStepsDir, "output.txt");
    fs.writeFileSync(ownCliOutput, "truncated output\n");

    const harness = createHarness({
      root: workspaceDir,
      homeDir,
      defaultModel: { providerID: "openai", id: "gpt-5" },
      agents: [{ id: "general", name: "general", mode: "subagent", permission: [] }],
      getChildAcpSessionID: () => acpId,
    });

    let releaseGate = () => {};
    let activeRun: Promise<ToolOutcome> | undefined;
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", workspaceDir, "build");
      harness.childPromptGate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      activeRun = callTool(harness, "run", { description: "openai child", prompt: "inspect", agent: "general" });
      const childID = await activeChildID(harness);

      const evaluate = harness.hookRefs.evaluate!;
      const beforeTool = harness.hookRefs.beforeTool!;

      const ev: any = { sessionID: childID, action: "read", resources: [ownCliOutput], effect: "ask" };
      await evaluate(ev);
      expect(ev.effect).toBe("deny");
      await expect(beforeTool({ sessionID: childID, tool: "read", args: { path: ownCliOutput } })).rejects.toThrow(
        /credential or secret/,
      );

      releaseGate();
      harness.childPromptGate = undefined;
      await activeRun;
    } finally {
      releaseGate();
      harness.childPromptGate = undefined;
      await (activeRun ?? Promise.resolve()).catch(() => undefined);
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  test("waitForChild does not invoke ctx.session.context twice on a failed child outcome", async () => {
    const harness = createHarness();
    const ctx: any = (harness.broker as any).ctx;
    let contextCalls = 0;
    const origContext = ctx.session.context;
    ctx.session.context = async (input: { readonly sessionID: string }) => {
      contextCalls += 1;
      return origContext(input);
    };
    ctx.session.prompt = async ({ sessionID }: { readonly sessionID: string }) => {
      const child = harness.sessions.get(sessionID) as ChildState;
      child.inFlightPrompts += 1;
      await yieldTick();
      child.outcome = "failed";
      child.error = "child boom";
      child.inFlightPrompts -= 1;
      for (const resolve of child.waiters.splice(0)) resolve();
    };
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      const started = await callTool(harness, "run", {
        description: "failing child",
        prompt: "fail now",
        agent: "explore",
      });
      expect(started.ok).toBe(true);
      await delay(50);
      expect(contextCalls).toBe(1);
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("hasSensitiveShellToken allows non-sensitive port placeholder URLs while blocking sensitive ones", () => {
    expect(hasSensitiveShellToken('pwsh -File verify.ps1 -ServerUrl "http://127.0.0.1:$port"')).toBe(false);
    expect(hasSensitiveShellToken('pwsh -File verify.ps1 -ServerUrl "http://127.0.0.1:$port?token=abc"')).toBe(true);
    expect(hasSensitiveShellToken('pwsh -File verify.ps1 -ServerUrl "http://user:pass@127.0.0.1:$port"')).toBe(true);
  });

  test("hasSensitiveShellToken exempts search patterns while blocking sensitive paths and substitutions", () => {
    for (const command of [
      'rg "credential"',
      'rg "foo credential bar"',
      'rg "cannot access credential or secret paths"',
      'rg "credential|secret" src/',
      'grep -e "secret_key" src/index.ts',
      'memory_db.py logs --match "credential|secret|token"',
      'git grep "oauth_creds" src/',
      'rg -- "-pattern" src/index.ts',
    ]) {
      expect(hasSensitiveShellToken(command)).toBe(false);
    }
    for (const command of [
      "cat .env",
      'cat ".env"',
      'rg "foo" .env',
      'rg "credential" ~/.ssh/id_rsa',
      'rg -g "*credentials*" foo',
      "grep -f .env foo",
      "cat *credentials*",
      "cat .git/config",
      "FOO=.env echo hi",
      'echo "$(cat .env)"',
      'bash -c "cat .env"',
      `node -e "fs.readFileSync('.env')"`,
      `python -c "open('.env').read()"`,
      `rg -- "-pattern" .env`,
      "echo '$(cat .env)'",
    ]) {
      expect(hasSensitiveShellToken(command)).toBe(true);
    }
  });

  test("discoverAgentCatalog runs agent.list in parallel with model calls and deduplicates cold-cache fan-out", async () => {
    const order: string[] = [];
    let agentListCalls = 0;
    let releaseModels!: () => void;
    const modelGate = new Promise<void>((resolve) => { releaseModels = resolve; });
    const harness = createHarness();
    const ctx = (harness.broker as any).ctx;
    ctx.model.default = async () => {
      order.push("model.default:start");
      await modelGate;
      return { data: { providerID: "openai", id: "gpt-4o" } };
    };
    ctx.model.list = async () => {
      order.push("model.list:start");
      await modelGate;
      return { data: [{ providerID: "openai", id: "gpt-4o", type: "chat" }] };
    };
    ctx.agent.list = async () => {
      agentListCalls += 1;
      order.push("agent.list:start");
      return { data: [{ id: "explore", mode: "subagent", description: "Explore" }] };
    };
    try {
      const p1 = (harness.broker as any).discoverAgentCatalog(process.cwd());
      const p2 = (harness.broker as any).discoverAgentCatalog(process.cwd());
      await delay(10);
      expect(order).toContain("agent.list:start");
      expect(agentListCalls).toBe(1);
      releaseModels();
      const [c1, c2] = await Promise.all([p1, p2]);
      expect(c1).toBe(c2);
      expect(c1.subagents.has("explore")).toBe(true);
    } finally {
      await harness.broker.dispose();
    }
  });

  test("isChildStepOutputPath rejects non-matching paths and accepts valid cached step output paths", () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-step-root-"));
    try {
      const acpId = "abcd1234-ef56-7890";
      const stepDir = path.join(tmpHome, ".gemini", "antigravity-cli", "brain", acpId, ".system_generated", "steps");
      fs.mkdirSync(stepDir, { recursive: true });
      const validFile = path.join(stepDir, "output.txt");
      fs.writeFileSync(validFile, "ok", "utf8");
      expect(isChildStepOutputPath(process.cwd(), path.join(process.cwd(), "src", "index.ts"), acpId, tmpHome)).toBe(false);
      expect(isChildStepOutputPath(process.cwd(), validFile, acpId, tmpHome)).toBe(true);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test("resolveResourcePath caches canonicalization briefly, refreshes after clear, and stays bounded", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-resource-cache-"));
    const realA = path.join(root, "real-a");
    const realB = path.join(root, "real-b");
    const link = path.join(root, "link");
    fs.mkdirSync(realA, { recursive: true });
    fs.mkdirSync(realB, { recursive: true });
    fs.symlinkSync(realA, link, process.platform === "win32" ? "junction" : "dir");
    try {
      clearResolveResourcePathCache();
      const resource = path.join(link, "file.txt");
      const first = resolveResourcePath(root, resource);
      expect(first).toBe(path.join(fs.realpathSync.native(realA), "file.txt"));
      expect(resolveResourcePath(root, resource)).toBe(first);

      if (process.platform === "win32") fs.rmdirSync(link);
      else fs.unlinkSync(link);
      fs.symlinkSync(realB, link, process.platform === "win32" ? "junction" : "dir");
      // Within the short TTL the cached resolution still points at real-a.
      expect(resolveResourcePath(root, resource)).toBe(first);
      clearResolveResourcePathCache();
      expect(resolveResourcePath(root, resource)).toBe(path.join(fs.realpathSync.native(realB), "file.txt"));

      clearResolveResourcePathCache();
      for (let i = 0; i < 300; i += 1) resolveResourcePath(root, path.join(root, `missing-${i}.txt`));
      expect(resolveResourcePathCacheSize()).toBeLessThanOrEqual(256);
      expect(resolveResourcePathCacheSize()).toBeGreaterThan(0);
    } finally {
      clearResolveResourcePathCache();
      try { if (process.platform === "win32") fs.rmdirSync(link); else fs.unlinkSync(link); } catch {}
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("start registers hooks in parallel and disposes partial registrations when one hook fails", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-hook-parallel-"));
    const started: string[] = [];
    const disposed: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const registration = (name: string) => ({
      dispose() {
        disposed.push(name);
      },
    });
    const makeCtx = (failTool: boolean): BrokerContext =>
      ({
        session: {
          hook: async (name?: string) => {
            started.push(`session:${name ?? "context"}`);
            if (!failTool && name !== "experimental.idle") await gate;
            return registration(`session:${name ?? "context"}`);
          },
          get: async () => undefined,
          create: async () => undefined,
          prompt: async () => {},
          context: async () => [],
          wait: async () => {},
          interrupt: async () => {},
          remove: async () => {},
        },
        permission: {
          hook: async () => {
            started.push("permission:evaluate");
            if (!failTool) await gate;
            return registration("permission:evaluate");
          },
          assert: async () => {},
          list: async () => [],
          reply: async () => {},
        },
        tool: {
          hook: async () => {
            started.push("tool:execute.before");
            if (failTool) throw new Error("tool hook boom");
            await gate;
            return registration("tool:execute.before");
          },
        },
        agent: { list: async () => ({ data: [] }) },
        model: { list: async () => ({ data: [] }), default: async () => ({ data: undefined }) },
      }) as unknown as BrokerContext;

    try {
      const broker = new SubagentBroker(makeCtx(false), root);
      const starting = broker.start();
      await delay(30);
      // All four registrations began before the gate was released.
      expect([...started].sort()).toEqual(["permission:evaluate", "session:context", "session:experimental.idle", "tool:execute.before"]);
      release();
      await starting;
      expect(broker.getStatusInfo().state).toBe("running");
      await broker.dispose();
      expect([...disposed].sort()).toEqual(["permission:evaluate", "session:context", "session:experimental.idle", "tool:execute.before"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }

    const root2 = fs.mkdtempSync(path.join(os.tmpdir(), "agy-hook-fail-"));
    started.length = 0;
    disposed.length = 0;
    try {
      const failing = new SubagentBroker(makeCtx(true), root2);
      await expect(failing.start()).rejects.toThrow("tool hook boom");
      expect(disposed).toEqual(expect.arrayContaining(["permission:evaluate", "session:context"]));
      await failing.dispose();
    } finally {
      fs.rmSync(root2, { recursive: true, force: true });
    }
  });

  test("resolveValidatedParent and discoverAgentCatalog avoid sync realpathSync.native calls", async () => {
    const root = process.cwd();
    const harness = createHarness(root);
    const realpathSpy = spyOn(fs.realpathSync, "native");
    try {
      const parent = await (harness.broker as any).resolveValidatedParent("p1", root, "build");
      expect(parent.resolvedAgent).toBe("build");
      expect(parent.boundCwd).toBe(await fs.promises.realpath(root));
      expect(realpathSpy).not.toHaveBeenCalled();

      const c1 = await (harness.broker as any).discoverAgentCatalog(root);
      const c2 = await (harness.broker as any).discoverAgentCatalog(root);
      expect(c1).toBe(c2);
      expect(realpathSpy).not.toHaveBeenCalled();
    } finally {
      realpathSpy.mockRestore();
      await harness.broker.dispose();
    }
  });
});


describe('SubagentBroker mode: "all" and session.agent.selected drift', () => {
  async function callSubagentMcp(
    server: { readonly url: string; readonly headers: readonly { readonly name: string; readonly value: string }[] },
    method: string,
    params?: unknown,
  ) {
    const res = await fetch(server.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: server.headers[0]!.value,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  }

  test('supports mode: "all" agents for child discovery and parent subagent permission policies', async () => {
    await withTempDir("agy-subagent-mode-all-", async (root) => {
      const sessions = new Map<string, any>([
        ["p-build", { id: "p-build", agent: "build", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory: root } }],
        ["p-restricted", { id: "p-restricted", agent: "restricted-all", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory: root } }],
        ["p-denied", { id: "p-denied", agent: "denied-all", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory: root } }],
      ]);
      const permissionEffects: Array<{ agent: string; target: string; effect?: string }> = [];
      let evaluateHook: ((event: any) => void | Promise<void>) | undefined;
      let nextChild = 0;

      const ctx: any = {
        session: {
          get: async ({ sessionID }: { sessionID: string }) => sessions.get(sessionID),
          create: async (input: any) => {
            const id = `child-${++nextChild}`;
            const child = {
              id,
              parentID: input.parentID,
              agent: input.agent,
              model: input.model,
              location: { directory: root },
              metadata: input.metadata ?? {},
              permissions: input.permissions ?? [],
            };
            sessions.set(id, child);
            return child;
          },
          prompt: async () => {},
          wait: async () => {},
          context: async () => [],
          interrupt: async () => {},
          remove: async () => {},
          hook: async () => ({ dispose: () => {} }),
        },
        permission: {
          assert: async (req: any) => {
            const event: any = {
              sessionID: req.sessionID,
              action: req.action,
              resources: req.resources,
              metadata: req.metadata,
              effect: undefined,
            };
            await evaluateHook?.(event);
            permissionEffects.push({ agent: req.agent, target: req.resources?.[0], effect: event.effect });
          },
          list: async () => [],
          reply: async () => {},
          hook: async (name: string, cb: (event: any) => void | Promise<void>) => {
            if (name === "evaluate") evaluateHook = cb;
            return { dispose: () => {} };
          },
        },
        tool: {
          hook: async () => ({ dispose: () => {} }),
        },
        agent: {
          list: async () => ({
            data: [
              { id: "build", mode: "primary", model: { providerID: "openai", id: "gpt-5.4" }, permissions: [] },
              { id: "explore", mode: "subagent", model: { providerID: "openai", id: "gpt-5.4" }, permissions: [{ action: "edit", resource: "*", effect: "deny" }] },
              { id: "reviewer", mode: "all", description: "Code reviewer", model: { providerID: "openai", id: "gpt-5.4" }, permissions: [] },
              { id: "agy-only", mode: "all", model: { providerID: "agy-client", id: "gemini-3-pro" }, permissions: [] },
              { id: "agy-orchestrator-only", mode: "all", model: { providerID: "agy-client", id: "gemini-pro-orchestrator-neon" }, permissions: [] },
              { id: "hidden-all", mode: "all", hidden: true, model: { providerID: "openai", id: "gpt-5.4" }, permissions: [] },
              {
                id: "restricted-all",
                mode: "all",
                model: { providerID: "openai", id: "gpt-5.4" },
                permissions: [
                  { action: "subagent", resource: "explore", effect: "deny" },
                  { action: "subagent", resource: "reviewer", effect: "allow" },
                ],
              },
              {
                id: "denied-all",
                mode: "all",
                model: { providerID: "openai", id: "gpt-5.4" },
                permissions: [{ action: "subagent", resource: "*", effect: "deny" }],
              },
            ],
          }),
        },
        model: {
          list: async () => ({ data: [{ providerID: "openai", id: "gpt-5.4", type: "chat" }] }),
          default: async () => ({ data: { providerID: "openai", id: "gpt-5.4" } }),
        },
      };

      const broker = new SubagentBroker(ctx, root);
      try {
        const buildServer = await broker.buildMcpServer("p-build", root, "build");
        expect(buildServer).toBeDefined();
        const buildTools = await callSubagentMcp(buildServer!, "tools/list");
        const buildAgentEnum: string[] = buildTools.body.result.tools[0].inputSchema.properties.agent.enum;
        expect(buildAgentEnum).toContain("explore");
        expect(buildAgentEnum).toContain("reviewer");
        expect(buildAgentEnum).toContain("restricted-all");
        expect(buildAgentEnum).not.toContain("build");
        expect(buildAgentEnum).toContain("agy-only");
        expect(buildAgentEnum).not.toContain("agy-orchestrator-only");
        expect(buildAgentEnum).not.toContain("hidden-all");

        const restrictedServer = await broker.buildMcpServer("p-restricted", root, "restricted-all");
        expect(restrictedServer).toBeDefined();
        const restrictedTools = await callSubagentMcp(restrictedServer!, "tools/list");
        const restrictedAgentEnum: string[] = restrictedTools.body.result.tools[0].inputSchema.properties.agent.enum;
        expect(restrictedAgentEnum).not.toContain("explore");
        expect(restrictedAgentEnum).toContain("reviewer");

        const runRes = await callSubagentMcp(restrictedServer!, "tools/call", {
          name: "run",
          arguments: { description: "Review patch", prompt: "Check diff", agent: "reviewer" },
        });
        expect(runRes.status).toBe(200);
        expect(runRes.body.result.isError).toBe(false);
        expect(permissionEffects).toEqual([{ agent: "restricted-all", target: "reviewer", effect: "allow" }]);

        const buildRunRes = await callSubagentMcp(buildServer!, "tools/call", {
          name: "run",
          arguments: { description: "Review from build", prompt: "Check diff", agent: "reviewer" },
        });
        expect(buildRunRes.status).toBe(200);
        expect(buildRunRes.body.result.isError).toBe(false);
        expect(permissionEffects.at(-1)).toEqual({ agent: "build", target: "reviewer", effect: "ask" });

        const deniedServer = await broker.buildMcpServer("p-denied", root, "denied-all");
        expect(deniedServer).toBeUndefined();
      } finally {
        await broker.dispose();
      }
    });
  });

  test('plugin subscribes to "session.agent.selected" and SubagentBroker aborts child runs on real-time AGENT_DRIFT', async () => {
    await withTempDir("agy-subagent-agent-drift-", async (root) => {
      const subscribedTypes: string[][] = [];
      const storage = createReloadTestStorage();
      const pluginCtx: any = {
        location: { directory: root, project: { id: "proj_agent_drift" } },
        options: {
          quotaBridge: { enabled: false },
          codeMode: { enabled: false },
          skills: false,
          worktrees: false,
        },
        storage,
        provider: {
          transform: async (fn: (editor: any) => void) => {
            fn({ get: () => undefined, remove: () => {}, add: () => {} });
          },
          reload: async () => {},
        },
        aisdk: { hook: async () => {} },
        session: { hook: async () => {}, get: async () => ({}) },
        event: {
          subscribe: ({ types, signal }: { types: string[]; signal?: AbortSignal }) => {
            subscribedTypes.push(types);
            return {
              async *[Symbol.asyncIterator]() {
                if (signal?.aborted) return;
                await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
              },
            };
          },
        },
      };

      const cleanup = await plugin.setup(withPluginServices(pluginCtx));
      try {
        expect(subscribedTypes.length).toBeGreaterThan(0);
        expect(subscribedTypes[0]).toContain("session.agent.selected");
      } finally {
        await cleanup?.();
      }

      const sessions = new Map<string, any>([
        ["p1", { id: "p1", agent: "build", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory: root } }],
      ]);
      const interrupted: string[] = [];
      let releaseChildWait!: () => void;
      const childWaitPromise = new Promise<void>((resolve) => {
        releaseChildWait = resolve;
      });
      const brokerCtx: any = {
        session: {
          get: async ({ sessionID }: { sessionID: string }) => sessions.get(sessionID),
          create: async (input: any) => {
            const child = {
              id: "child-drift-1",
              parentID: input.parentID,
              agent: input.agent,
              model: input.model,
              location: { directory: root },
              metadata: input.metadata ?? {},
              permissions: input.permissions ?? [],
            };
            sessions.set(child.id, child);
            return child;
          },
          prompt: async () => {},
          wait: async () => childWaitPromise,
          context: async () => [],
          interrupt: async ({ sessionID }: { sessionID: string }) => {
            interrupted.push(sessionID);
            releaseChildWait();
          },
          remove: async () => {},
          hook: async () => ({ dispose: () => {} }),
        },
        permission: {
          assert: async () => {},
          list: async () => [],
          reply: async () => {},
          hook: async () => ({ dispose: () => {} }),
        },
        tool: { hook: async () => ({ dispose: () => {} }) },
        agent: {
          list: async () => ({
            data: [
              { id: "build", mode: "primary", permissions: [] },
              { id: "reviewer", mode: "all", model: { providerID: "openai", id: "gpt-5.4" }, permissions: [] },
            ],
          }),
        },
        model: {
          list: async () => ({ data: [{ providerID: "openai", id: "gpt-5.4", type: "chat" }] }),
          default: async () => ({ data: { providerID: "openai", id: "gpt-5.4" } }),
        },
      };

      const broker = new SubagentBroker(brokerCtx, root);
      try {
        const server = await broker.buildMcpServer("p1", root, "build");
        expect(server).toBeDefined();
        const runRes = await callSubagentMcp(server!, "tools/call", {
          name: "run",
          arguments: { description: "Review code", prompt: "Inspect module", agent: "reviewer" },
        });
        expect(runRes.body.result.isError).toBe(false);
        expect(broker.hasActiveRuns("p1")).toBe(true);

        // Same agent does not trigger drift
        await broker.handleEvent({
          type: "session.agent.selected",
          data: { sessionID: "child-drift-1", agent: "reviewer" },
        });
        expect(interrupted).toEqual([]);
        expect(broker.hasActiveRuns("p1")).toBe(true);

        // Switching child away from configured agent aborts immediately with AGENT_DRIFT
        await broker.handleEvent({
          type: "session.agent.selected",
          data: { sessionID: "child-drift-1", agent: "build", previous: "reviewer" },
        });
        expect(interrupted).toEqual(["child-drift-1"]);
      } finally {
        releaseChildWait();
        await broker.dispose();
      }
    });
  });

  test('AGENT_DRIFT and AGENT_NOT_ALLOWED errors name the expected and observed agents with a recovery hint', async () => {
    await withTempDir("agy-subagent-drift-messages-", async (root) => {
      const sessions = new Map<string, any>([
        ["p1", { id: "p1", agent: "build", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory: root } }],
        [
          "child-drifted",
          {
            id: "child-drifted",
            parentID: "p1",
            agent: "explore",
            model: { providerID: "openai", id: "gpt-5.4" },
            location: { directory: root },
            metadata: { opencodeAgyClientSubagent: { parentSessionID: "p1", agent: "reviewer", model: "openai/gpt-5.4" } },
          },
        ],
        [
          "child-renamed",
          {
            id: "child-renamed",
            parentID: "p1",
            agent: "reviewer",
            model: { providerID: "openai", id: "gpt-5.4" },
            location: { directory: root },
            metadata: { opencodeAgyClientSubagent: { parentSessionID: "p1", agent: "reviewer", model: "openai/gpt-5.4" } },
          },
        ],
      ]);
      let createAgentOverride: string | undefined;
      let nextChild = 0;

      const ctx: any = {
        session: {
          get: async ({ sessionID }: { sessionID: string }) => sessions.get(sessionID),
          create: async (input: any) => {
            const child = {
              id: `child-created-${++nextChild}`,
              parentID: input.parentID,
              agent: createAgentOverride ?? input.agent,
              model: input.model,
              location: { directory: root },
              metadata: input.metadata ?? {},
              permissions: input.permissions ?? [],
            };
            sessions.set(child.id, child);
            return child;
          },
          prompt: async () => {},
          wait: async () => {},
          context: async () => [],
          interrupt: async () => {},
          remove: async () => {},
          hook: async () => ({ dispose: () => {} }),
        },
        permission: {
          assert: async () => {},
          list: async () => [],
          reply: async () => {},
          hook: async () => ({ dispose: () => {} }),
        },
        tool: { hook: async () => ({ dispose: () => {} }) },
        agent: {
          list: async () => ({
            data: [
              { id: "build", mode: "primary", model: { providerID: "openai", id: "gpt-5.4" }, permissions: [] },
              { id: "explore", mode: "subagent", model: { providerID: "openai", id: "gpt-5.4" }, permissions: [] },
              { id: "reviewer", mode: "subagent", model: { providerID: "openai", id: "gpt-5.4" }, permissions: [] },
            ],
          }),
        },
        model: {
          list: async () => ({ data: [{ providerID: "openai", id: "gpt-5.4", type: "chat" }] }),
          default: async () => ({ data: { providerID: "openai", id: "gpt-5.4" } }),
        },
      };

      const broker = new SubagentBroker(ctx, root);
      try {
        const server = await broker.buildMcpServer("p1", root, "build");
        expect(server).toBeDefined();

        const unknownRes = await callSubagentMcp(server!, "tools/call", {
          name: "run",
          arguments: { description: "Unknown agent", prompt: "Inspect module", agent: "ghost" },
        });
        expect(unknownRes.body.result.isError).toBe(true);
        const unknownError = JSON.parse(unknownRes.body.result.content[0].text).error;
        expect(unknownError.code).toBe("AGENT_NOT_ALLOWED");
        expect(unknownError.message).toContain('Subagent agent "ghost" is not an allowed subagent');
        expect(unknownError.message).toContain("(available: explore, reviewer)");
        expect(unknownError.message).toContain('Retry with one of the available agents, or start a fresh subagent session if "ghost" was renamed.');

        const mismatchRes = await callSubagentMcp(server!, "tools/call", {
          name: "run",
          arguments: { description: "Mismatched agent", prompt: "Inspect module", sessionID: "child-renamed", agent: "explore" },
        });
        expect(mismatchRes.body.result.isError).toBe(true);
        const mismatchError = JSON.parse(mismatchRes.body.result.content[0].text).error;
        expect(mismatchError.code).toBe("AGENT_NOT_ALLOWED");
        expect(mismatchError.message).toContain('Requested agent "explore" does not match existing subagent session agent "reviewer"');
        expect(mismatchError.message).toContain('Retry with agent "reviewer", or start a fresh subagent session after an agent rename.');

        const recordedDriftRes = await callSubagentMcp(server!, "tools/call", {
          name: "run",
          arguments: { description: "Recorded drift", prompt: "Inspect module", sessionID: "child-drifted" },
        });
        expect(recordedDriftRes.body.result.isError).toBe(true);
        const recordedDriftError = JSON.parse(recordedDriftRes.body.result.content[0].text).error;
        expect(recordedDriftError.code).toBe("AGENT_DRIFT");
        expect(recordedDriftError.message).toBe('OpenCode subagent child switched from "reviewer" to "explore"');

        createAgentOverride = "build";
        const createdDriftRes = await callSubagentMcp(server!, "tools/call", {
          name: "run",
          arguments: { description: "Created drift", prompt: "Inspect module", agent: "reviewer" },
        });
        expect(createdDriftRes.body.result.isError).toBe(true);
        const createdDriftError = JSON.parse(createdDriftRes.body.result.content[0].text).error;
        expect(createdDriftError.code).toBe("AGENT_DRIFT");
        expect(createdDriftError.message).toBe('OpenCode subagent child switched from "reviewer" to "build"');

        createAgentOverride = "";
        const clearedAgentRes = await callSubagentMcp(server!, "tools/call", {
          name: "run",
          arguments: { description: "Cleared agent", prompt: "Inspect module", agent: "reviewer" },
        });
        expect(clearedAgentRes.body.result.isError).toBe(true);
        const clearedAgentError = JSON.parse(clearedAgentRes.body.result.content[0].text).error;
        expect(clearedAgentError.code).toBe("AGENT_DRIFT");
        expect(clearedAgentError.message).toBe('OpenCode subagent child switched from "reviewer" to "none"');
      } finally {
        await broker.dispose();
      }
    });
  });
});

describe("SubagentBroker regression: dispose race, settled cancel, and reload restore", () => {
  async function callBrokerMcp(
    server: { readonly url: string; readonly headers: readonly { readonly name: string; readonly value: string }[] },
    method: string,
    params?: unknown,
  ) {
    const res = await fetch(server.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: server.headers[0]!.value,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  }

  async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) await delay(5);
  }

  function createBrokerContext(options: {
    readonly root: string;
    readonly storage: ReloadTestStorage;
    readonly sessions: Map<string, any>;
    readonly nextChildID: () => string;
    readonly wait: (input: { sessionID: string }) => Promise<void>;
    readonly context: (input: { sessionID: string }) => Promise<any[]>;
    readonly remove?: (sessionID: string) => Promise<void> | void;
    readonly interrupt?: (input: { sessionID: string }) => Promise<void> | void;
    readonly synthetic?: (input: any) => Promise<void> | void;
    readonly permissionList?: () => Promise<any[]>;
  }): any {
    return {
      storage: options.storage,
      session: {
        get: async ({ sessionID }: { sessionID: string }) => options.sessions.get(sessionID),
        create: async (input: any) => {
          const child = {
            id: options.nextChildID(),
            parentID: input.parentID,
            agent: input.agent,
            model: input.model,
            location: { directory: options.root },
            metadata: input.metadata ?? {},
            permissions: input.permissions ?? [],
          };
          options.sessions.set(child.id, child);
          return child;
        },
        prompt: async () => {},
        wait: async (input: { sessionID: string }) => {
          await options.wait(input);
        },
        context: async (input: { sessionID: string }) => options.context(input),
        interrupt: async (input: { sessionID: string }) => {
          await options.interrupt?.(input);
        },
        remove: async ({ sessionID }: { sessionID: string }) => {
          await options.remove?.(sessionID);
          options.sessions.delete(sessionID);
        },
        synthetic: async (input: any) => {
          await options.synthetic?.(input);
        },
        hook: async () => ({ dispose: () => {} }),
      },
      permission: {
        assert: async () => {},
        list: async () => (options.permissionList ? await options.permissionList() : []),
        reply: async () => {},
        hook: async () => ({ dispose: () => {} }),
      },
      tool: { hook: async () => ({ dispose: () => {} }) },
      agent: {
        list: async () => ({
          data: [
            { id: "build", mode: "primary", model: { providerID: "openai", id: "gpt-5.4" }, permissions: [] },
            { id: "reviewer", mode: "all", model: { providerID: "openai", id: "gpt-5.4" }, permissions: [] },
          ],
        }),
      },
      model: {
        list: async () => ({ data: [{ providerID: "openai", id: "gpt-5.4", type: "chat" }] }),
        default: async () => ({ data: { providerID: "openai", id: "gpt-5.4" } }),
      },
    };
  }

  test("dispose race preserves the child session and lets a reloaded broker restore the interrupted run", async () => {
    await withTempDir("agy-subagent-dispose-race-", async (root) => {
      const storage = createReloadTestStorage();
      const sessions = new Map<string, any>([
        ["p1", { id: "p1", agent: "build", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory: root }, permissions: [] }],
      ]);
      const removeCalls: string[] = [];
      const synthetic: any[] = [];
      let interrupted = false;
      let releaseWait: (() => void) | undefined;
      const waitGate = new Promise<void>((resolve) => {
        releaseWait = resolve;
      });
      const childID = "child-dispose-race";
      let reloadedSyntheticDelivered = false;

      const ctx = createBrokerContext({
        root,
        storage,
        sessions,
        nextChildID: () => childID,
        wait: async ({ sessionID }) => {
          if (sessionID === childID && !interrupted) await waitGate;
        },
        interrupt: async ({ sessionID }) => {
          if (sessionID === childID) {
            interrupted = true;
            releaseWait?.();
          }
        },
        remove: (sessionID) => {
          removeCalls.push(sessionID);
        },
        context: async () => [],
        permissionList: async () => {
          await new Promise<void>((resolve) => setImmediate(resolve));
          return [];
        },
      });

      const broker = new SubagentBroker(ctx, root);
      try {
        const server = await broker.buildMcpServer("p1", root, "build");
        expect(server).toBeDefined();
        const runRes = await callBrokerMcp(server!, "tools/call", {
          name: "run",
          arguments: { description: "Background task", prompt: "Inspect module", agent: "reviewer" },
        });
        expect(runRes.status).toBe(200);
        expect(runRes.body.result.isError).toBe(false);
        expect(broker.hasActiveRuns("p1")).toBe(true);

        await broker.dispose();
      } finally {
        releaseWait?.();
      }

      expect(removeCalls).toEqual([]);
      const persistedEntry = [...storage.data.entries()].find(([key]) => key.startsWith("opencode-agy-client:interrupted-subagents:"));
      expect(persistedEntry).toBeDefined();
      const persisted = persistedEntry![1] as { savedAt?: number; runs?: Array<{ childSessionID?: string }> };
      expect(typeof persisted.savedAt).toBe("number");
      expect(persisted.runs?.map((item) => item.childSessionID)).toEqual([childID]);
      expect(sessions.has(childID)).toBe(true);

      const reloadCtx = createBrokerContext({
        root,
        storage,
        sessions,
        nextChildID: () => "unused-child",
        wait: async ({ sessionID }) => {
          if (sessionID === childID && !interrupted) await waitGate;
        },
        context: async () =>
          reloadedSyntheticDelivered
            ? [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "resumed done" }] }]
            : [],
        synthetic: async (input) => {
          reloadedSyntheticDelivered = true;
          synthetic.push(input);
        },
      });
      const reloaded = new SubagentBroker(reloadCtx, root);
      try {
        await reloaded.hydrateReloadCancelledChildren();
        await reloaded.restoreInterruptedRuns();
        expect(synthetic).toEqual([
          {
            sessionID: childID,
            text: "[OpenCode plugin reloaded; continue your subagent task from where you left off.]",
            description: "opencode-agy-client subagent reload resume",
            delivery: "queue",
            resume: true,
          },
        ]);
        await waitUntil(() => !reloaded.hasActiveRuns("p1"));
      } finally {
        await reloaded.dispose();
      }
    });
  });

  test("settled non-dispose cancel preserves the child session and removals happen only when the child stays unsettled", async () => {
    await withTempDir("agy-subagent-settled-cancel-", async (root) => {
      const storage = createReloadTestStorage();
      const sessions = new Map<string, any>([
        ["p1", { id: "p1", agent: "build", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory: root }, permissions: [] }],
      ]);
      const removeCalls: string[] = [];
      let interrupted = false;
      let releaseWait: (() => void) | undefined;
      const waitGate = new Promise<void>((resolve) => {
        releaseWait = resolve;
      });
      const childID = "child-settled-cancel";
      const ctx = createBrokerContext({
        root,
        storage,
        sessions,
        nextChildID: () => childID,
        wait: async ({ sessionID }) => {
          if (sessionID === childID && !interrupted) await waitGate;
        },
        interrupt: async ({ sessionID }) => {
          if (sessionID === childID) {
            interrupted = true;
            releaseWait?.();
          }
        },
        remove: (sessionID) => {
          removeCalls.push(sessionID);
        },
        context: async () => [],
        permissionList: async () => {
          await new Promise<void>((resolve) => setImmediate(resolve));
          return [];
        },
      });
      const broker = new SubagentBroker(ctx, root);
      try {
        const server = await broker.buildMcpServer("p1", root, "build");
        expect(server).toBeDefined();
        const runRes = await callBrokerMcp(server!, "tools/call", {
          name: "run",
          arguments: { description: "Background task", prompt: "Inspect module", agent: "reviewer" },
        });
        expect(runRes.body.result.isError).toBe(false);
        const cancelRes = await callBrokerMcp(server!, "tools/call", {
          name: "cancel",
          arguments: { sessionID: childID },
        });
        expect(cancelRes.status).toBe(200);
        expect(cancelRes.body.result.isError).toBe(false);
      } finally {
        releaseWait?.();
        await broker.dispose();
      }
      expect(removeCalls).toEqual([]);
      expect(sessions.has(childID)).toBe(true);
    });

    await withTempDir("agy-subagent-unsettled-cancel-", async (root) => {
      const storage = createReloadTestStorage();
      const sessions = new Map<string, any>([
        ["p1", { id: "p1", agent: "build", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory: root }, permissions: [] }],
      ]);
      const removeCalls: string[] = [];
      let phase: "pending" | "unsettled" = "pending";
      let releaseWait: (() => void) | undefined;
      const waitGate = new Promise<void>((resolve) => {
        releaseWait = resolve;
      });
      const childID = "child-unsettled-cancel";
      const ctx = createBrokerContext({
        root,
        storage,
        sessions,
        nextChildID: () => childID,
        wait: async ({ sessionID }) => {
          if (sessionID !== childID) return;
          if (phase === "pending") await waitGate;
          if (phase === "unsettled") throw new Error("child did not settle");
        },
        interrupt: async ({ sessionID }) => {
          if (sessionID === childID) {
            phase = "unsettled";
            releaseWait?.();
          }
        },
        remove: (sessionID) => {
          removeCalls.push(sessionID);
        },
        context: async () => [],
      });
      const broker = new SubagentBroker(ctx, root);
      try {
        const server = await broker.buildMcpServer("p1", root, "build");
        expect(server).toBeDefined();
        const runRes = await callBrokerMcp(server!, "tools/call", {
          name: "run",
          arguments: { description: "Background task", prompt: "Inspect module", agent: "reviewer" },
        });
        expect(runRes.body.result.isError).toBe(false);
        const cancelRes = await callBrokerMcp(server!, "tools/call", {
          name: "cancel",
          arguments: { sessionID: childID },
        });
        expect(cancelRes.status).toBe(200);
        expect(cancelRes.body.result.isError).toBe(false);
      } finally {
        releaseWait?.();
        await broker.dispose();
      }
      expect(removeCalls).toEqual([childID]);
    });
  });

  test("finishRun keeps reload cancellation suppression once a restored child run succeeds", async () => {
    await withTempDir("agy-subagent-restore-success-", async (root) => {
      const storage = createReloadTestStorage();
      const parentID = "p1";
      const childID = "child-restored-success";
      const model = { providerID: "openai", id: "gpt-5.4" };
      const sessions = new Map<string, any>([
        [parentID, { id: parentID, agent: "build", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory: root }, permissions: [] }],
        [
          childID,
          {
            id: childID,
            parentID,
            agent: "reviewer",
            model,
            location: { directory: root },
            metadata: { opencodeAgyClientSubagent: { parentSessionID: parentID, agent: "reviewer", model: "openai/gpt-5.4" } },
          },
        ],
      ]);
      storage.data.set("opencode-agy-client:interrupted-subagents", {
        savedAt: Date.now(),
        runs: [
          {
            runID: "run-restored-success",
            parentSessionID: parentID,
            childSessionID: childID,
            parentCwd: root,
            description: "Restored task",
            agent: "reviewer",
            model,
            readOnly: false,
          },
        ],
      });
      let syntheticDelivered = false;
      const ctx = createBrokerContext({
        root,
        storage,
        sessions,
        nextChildID: () => "unused-child",
        wait: async () => {},
        context: async () =>
          syntheticDelivered
            ? [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "restored done" }] }]
            : [],
        synthetic: async () => {
          syntheticDelivered = true;
        },
      });
      const broker = new SubagentBroker(ctx, root);
      try {
        await broker.hydrateReloadCancelledChildren();
        expect(broker.cancelledNoticeSuppressionReason(childID)).toBe("reload");
        expect(broker.shouldSuppressCancelledNotice(childID)).toBe(true);
        await broker.restoreInterruptedRuns();
        await waitUntil(() => !broker.hasActiveRuns(parentID));
        expect(syntheticDelivered).toBe(true);
        expect(broker.hasActiveRuns(parentID)).toBe(false);
        expect(broker.cancelledNoticeSuppressionReason(childID)).toBe("reload");
        expect(broker.shouldSuppressCancelledNotice(childID)).toBe(true);
      } finally {
        await broker.dispose();
      }
    });
  });

  test("reload cancellation suppression survives past 60s and a second reload via persisted storage after interrupted runs are removed", async () => {
    await withTempDir("agy-subagent-reload-persist-", async (root) => {
      const storage = createReloadTestStorage();
      const parentID = "p1";
      const childID = "child-reload-persist";
      const model = { providerID: "openai", id: "gpt-5.4" };
      const sessions = new Map<string, any>([
        [parentID, { id: parentID, agent: "build", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory: root }, permissions: [] }],
        [
          childID,
          {
            id: childID,
            parentID,
            agent: "reviewer",
            model,
            location: { directory: root },
            metadata: { opencodeAgyClientSubagent: { parentSessionID: parentID, agent: "reviewer", model: "openai/gpt-5.4" } },
          },
        ],
      ]);
      storage.data.set("opencode-agy-client:interrupted-subagents", {
        savedAt: Date.now(),
        runs: [
          {
            runID: "run-reload-persist",
            parentSessionID: parentID,
            childSessionID: childID,
            parentCwd: root,
            description: "Restored task",
            agent: "reviewer",
            model,
            readOnly: false,
          },
        ],
      });
      let syntheticDelivered = false;
      const ctx = createBrokerContext({
        root,
        storage,
        sessions,
        nextChildID: () => "unused-child",
        wait: async () => {},
        context: async () =>
          syntheticDelivered
            ? [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "restored done" }] }]
            : [],
        synthetic: async () => {
          syntheticDelivered = true;
        },
      });
      const broker = new SubagentBroker(ctx, root);
      let reloaded: SubagentBroker | undefined;
      try {
        await broker.hydrateReloadCancelledChildren();
        expect(broker.cancelledNoticeSuppressionReason(childID)).toBe("reload");
        await broker.restoreInterruptedRuns();
        await waitUntil(() => !broker.hasActiveRuns(parentID));
        expect(syntheticDelivered).toBe(true);
        expect(broker.cancelledNoticeSuppressionReason(childID)).toBe("reload");
        expect(storage.data.has("opencode-agy-client:interrupted-subagents")).toBe(false);
        (broker as any).reloadCancelledChildren.set(childID, Date.now() - 120_000);
        await (broker as any).persistReloadCancelledChildren();
        expect(broker.cancelledNoticeSuppressionReason(childID)).toBe("reload");
        expect(broker.shouldSuppressCancelledNotice(childID)).toBe(true);
        await broker.dispose();

        reloaded = new SubagentBroker(ctx, root);
        await reloaded.hydrateReloadCancelledChildren();
        expect(reloaded.cancelledNoticeSuppressionReason(childID)).toBe("reload");
        expect(reloaded.shouldSuppressCancelledNotice(childID)).toBe(true);
      } finally {
        await broker.dispose().catch(() => {});
        await reloaded?.dispose().catch(() => {});
      }
    });
  });

  test("starting a brand-new follow-up run clears stale reload suppression for that child", async () => {
    await withTempDir("agy-subagent-reload-followup-", async (root) => {
      const storage = createReloadTestStorage();
      const parentID = "p1";
      const childID = "child-reload-followup";
      const model = { providerID: "openai", id: "gpt-5.4" };
      const sessions = new Map<string, any>([
        [parentID, { id: parentID, agent: "build", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory: root }, permissions: [] }],
        [
          childID,
          {
            id: childID,
            parentID,
            agent: "reviewer",
            model,
            location: { directory: root },
            metadata: { opencodeAgyClientSubagent: { parentSessionID: parentID, agent: "reviewer", model: "openai/gpt-5.4" } },
          },
        ],
      ]);
      storage.data.set("opencode-agy-client:interrupted-subagents", {
        savedAt: Date.now(),
        runs: [
          {
            runID: "run-reload-followup",
            parentSessionID: parentID,
            childSessionID: childID,
            parentCwd: root,
            description: "Restored task",
            agent: "reviewer",
            model,
            readOnly: false,
          },
        ],
      });
      let syntheticDelivered = false;
      let followupPrompted = false;
      let phase: "restore" | "followup" = "restore";
      let releaseWait: (() => void) | undefined;
      const waitGate = new Promise<void>((resolve) => {
        releaseWait = resolve;
      });
      const ctx = createBrokerContext({
        root,
        storage,
        sessions,
        nextChildID: () => "unused-child",
        wait: async ({ sessionID }) => {
          if (sessionID === childID && phase === "followup") await waitGate;
        },
        context: async () => {
          if (!syntheticDelivered) return [];
          if (followupPrompted) {
            return [
              { type: "assistant", finish: "stop", content: [{ type: "text", text: "restored done" }] },
              { type: "assistant", finish: "stop", content: [{ type: "text", text: "followup done" }] },
            ];
          }
          return [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "restored done" }] }];
        },
        synthetic: async () => {
          syntheticDelivered = true;
        },
      });
      ctx.session.prompt = async () => {
        followupPrompted = true;
      };
      const broker = new SubagentBroker(ctx, root);
      try {
        await broker.hydrateReloadCancelledChildren();
        await broker.restoreInterruptedRuns();
        await waitUntil(() => !broker.hasActiveRuns(parentID));
        expect(broker.cancelledNoticeSuppressionReason(childID)).toBe("reload");

        phase = "followup";
        const server = await broker.buildMcpServer(parentID, root, "build");
        expect(server).toBeDefined();
        const runRes = await callBrokerMcp(server!, "tools/call", {
          name: "run",
          arguments: { description: "Follow-up task", prompt: "Continue round two", agent: "reviewer", sessionID: childID },
        });
        expect(runRes.body.result.isError).toBe(false);
        await waitUntil(() => broker.hasActiveRuns(parentID));
        expect(broker.hasActiveRuns(parentID)).toBe(true);
        expect((broker as any).reloadCancelledChildren.has(childID)).toBe(false);
        expect(broker.cancelledNoticeSuppressionReason(childID)).toBe("active");
        releaseWait?.();
        await waitUntil(() => !broker.hasActiveRuns(parentID));
        expect(broker.hasActiveRuns(parentID)).toBe(false);
        expect(broker.cancelledNoticeSuppressionReason(childID)).toBeUndefined();
        expect(broker.shouldSuppressCancelledNotice(childID)).toBe(false);
      } finally {
        releaseWait?.();
        await broker.dispose();
      }
    });
  });

  test("cancelledNoticeSuppressionReason returns active while running and undefined after completion", async () => {
    await withTempDir("agy-subagent-suppress-active-", async (root) => {
      const storage = createReloadTestStorage();
      const parentID = "p1";
      const childID = "child-active-suppress";
      const sessions = new Map<string, any>([
        [parentID, { id: parentID, agent: "build", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory: root }, permissions: [] }],
      ]);
      let releaseWait: (() => void) | undefined;
      const waitGate = new Promise<void>((resolve) => {
        releaseWait = resolve;
      });
      const ctx = createBrokerContext({
        root,
        storage,
        sessions,
        nextChildID: () => childID,
        wait: async ({ sessionID }) => {
          if (sessionID === childID) await waitGate;
        },
        context: async () => [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "done" }] }],
      });
      const broker = new SubagentBroker(ctx, root);
      try {
        const server = await broker.buildMcpServer(parentID, root, "build");
        expect(server).toBeDefined();
        const runRes = await callBrokerMcp(server!, "tools/call", {
          name: "run",
          arguments: { description: "Background task", prompt: "Inspect module", agent: "reviewer" },
        });
        expect(runRes.body.result.isError).toBe(false);
        expect(broker.cancelledNoticeSuppressionReason(childID)).toBe("active");
        expect(broker.shouldSuppressCancelledNotice(childID)).toBe(true);
        releaseWait?.();
        await waitUntil(() => !broker.hasActiveRuns(parentID));
        expect(broker.cancelledNoticeSuppressionReason(childID)).toBeUndefined();
        expect(broker.shouldSuppressCancelledNotice(childID)).toBe(false);
      } finally {
        releaseWait?.();
        await broker.dispose();
      }
    });
  });

  test("findPendingParentSubagentWork returns actively running children via reconcile and listActiveRuns", async () => {
    await withTempDir("agy-subagent-pending-active-", async (root) => {
      const storage = createReloadTestStorage();
      const parentID = "p1";
      const childID = "child-pending-active";
      const sessions = new Map<string, any>([
        [parentID, { id: parentID, agent: "build", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory: root }, permissions: [] }],
      ]);
      let releaseWait: (() => void) | undefined;
      const waitGate = new Promise<void>((resolve) => {
        releaseWait = resolve;
      });
      const ctx = createBrokerContext({
        root,
        storage,
        sessions,
        nextChildID: () => childID,
        wait: async ({ sessionID }) => {
          if (sessionID === childID) await waitGate;
        },
        context: async () => [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "done" }] }],
      });
      const broker = new SubagentBroker(ctx, root);
      try {
        const server = await broker.buildMcpServer(parentID, root, "build");
        const runRes = await callBrokerMcp(server!, "tools/call", {
          name: "run",
          arguments: { description: "Active pending task", prompt: "Inspect module", agent: "reviewer" },
        });
        expect(runRes.body.result.isError).toBe(false);
        expect(broker.hasActiveRuns(parentID)).toBe(true);
        ctx.session.list = async () => ({ data: [sessions.get(childID)] });
        const pendingChild = sessions.get(childID);
        if (pendingChild) pendingChild.time = { busy: Date.now() - 1_000 };
        expect(typeof (ctx.session as any).active).not.toBe("function");
        const pending = await broker.findPendingParentSubagentWork(parentID);
        expect(pending).toEqual([{ sessionID: childID, agent: "reviewer", description: "Active pending task" }]);
        releaseWait?.();
        await waitUntil(() => !broker.hasActiveRuns(parentID));
      } finally {
        releaseWait?.();
        await broker.dispose();
      }
    });
  });

  test("findPendingParentSubagentWork returns a recently idle owned child with an undelivered background result", async () => {
    await withTempDir("agy-subagent-pending-idle-", async (root) => {
      const storage = createReloadTestStorage();
      const parentID = "p1";
      const childID = "child-pending-idle";
      const now = Date.now();
      const parentMsgs = [{ type: "assistant", time: { created: now - 5_000 }, content: [{ type: "text", text: "working" }] }];
      const sessions = new Map<string, any>([
        [parentID, { id: parentID, agent: "build", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory: root }, permissions: [] }],
        [
          childID,
          {
            id: childID,
            parentID,
            agent: "reviewer",
            title: "Recent child title",
            model: { providerID: "openai", id: "gpt-5.4" },
            location: { directory: root },
            metadata: { opencodeAgyClientSubagent: { parentSessionID: parentID, agent: "reviewer", description: "Recent task", model: "openai/gpt-5.4" } },
            time: { idle: now - 1_000, updated: now - 1_000 },
          },
        ],
      ]);
      const ctx = createBrokerContext({
        root,
        storage,
        sessions,
        nextChildID: () => "unused-child",
        wait: async () => {},
        context: async ({ sessionID }) => (sessionID === parentID ? parentMsgs : []),
      });
      ctx.session.list = async () => ({ data: [sessions.get(childID)] });
      expect(typeof (ctx.session as any).active).not.toBe("function");
      const broker = new SubagentBroker(ctx, root);
      try {
        const pending = await broker.findPendingParentSubagentWork(parentID);
        expect(pending).toEqual([{ sessionID: childID, agent: "reviewer", description: "Recent task" }]);
      } finally {
        await broker.dispose();
      }
    });
  });

  test("findPendingParentSubagentWork excludes delivered, stale, and pre-last-assistant children", async () => {
    await withTempDir("agy-subagent-pending-excluded-", async (root) => {
      const storage = createReloadTestStorage();
      const parentID = "p1";
      const now = Date.now();
      const deliveredID = "child-pending-delivered";
      const staleID = "child-pending-stale";
      const earlyID = "child-pending-early";
      const makeChild = (id: string, idle: number) => ({
        id,
        parentID,
        agent: "reviewer",
        title: `Title ${id}`,
        model: { providerID: "openai", id: "gpt-5.4" },
        location: { directory: root },
        metadata: { opencodeAgyClientSubagent: { parentSessionID: parentID, agent: "reviewer", description: `Task ${id}`, model: "openai/gpt-5.4" } },
        time: { idle, updated: idle },
      });
      const children = [makeChild(deliveredID, now - 1_000), makeChild(staleID, now - 120_000), makeChild(earlyID, now - 8_000)];
      const sessions = new Map<string, any>([
        [parentID, { id: parentID, agent: "build", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory: root }, permissions: [] }],
        ...children.map((child) => [child.id, child] as const),
      ]);
      let parentMsgs: any[] = [
        { type: "assistant", time: { created: now - 5_000 }, content: [{ type: "text", text: "working" }] },
        { type: "user", text: `<background-result kind="subagent" sessionID="${deliveredID}" state="completed">done</background-result>` },
      ];
      const ctx = createBrokerContext({
        root,
        storage,
        sessions,
        nextChildID: () => "unused-child",
        wait: async () => {},
        context: async ({ sessionID }) => (sessionID === parentID ? parentMsgs : []),
      });
      ctx.session.list = async () => ({ data: children });
      expect(typeof (ctx.session as any).active).not.toBe("function");
      const broker = new SubagentBroker(ctx, root);
      try {
        expect(await broker.findPendingParentSubagentWork(parentID)).toEqual([]);
        parentMsgs = [{ type: "assistant", time: { created: now - 5_000 }, content: [{ type: "text", text: "working" }] }];
        const promptDelivered = await broker.findPendingParentSubagentWork(parentID, {
          prompt: [{ role: "user", content: [{ type: "text", text: `<background-result kind="subagent" sessionID="${deliveredID}" state="completed">done</background-result>` }] }],
        });
        expect(promptDelivered).toEqual([]);
      } finally {
        await broker.dispose();
      }
    });
  });

  test("findPendingParentSubagentWork lists once and reconcileActiveRuns fetches parent info once for multiple running children", async () => {
    await withTempDir("agy-subagent-ipc-dedupe-", async (root) => {
      const parentID = "p1";
      const childID = "child-ipc-dedupe";
      const now = Date.now();
      const sessions = new Map<string, any>([
        [parentID, { id: parentID, agent: "build", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory: root }, permissions: [] }],
        [
          childID,
          {
            id: childID,
            parentID,
            agent: "reviewer",
            title: "Idle child title",
            model: { providerID: "openai", id: "gpt-5.4" },
            location: { directory: root },
            metadata: { opencodeAgyClientSubagent: { parentSessionID: parentID, agent: "reviewer", description: "Idle task", model: "openai/gpt-5.4" } },
            time: { idle: now - 1_000, updated: now - 1_000 },
          },
        ],
      ]);
      const ctx = createBrokerContext({
        root,
        storage: createReloadTestStorage(),
        sessions,
        nextChildID: () => "unused-child",
        wait: async () => {},
        context: async () => [],
      });
      let listCalls = 0;
      ctx.session.list = async () => {
        listCalls += 1;
        return { data: [sessions.get(childID)] };
      };
      expect(typeof (ctx.session as any).active).not.toBe("function");
      const broker = new SubagentBroker(ctx, root);
      try {
        const pending = await broker.findPendingParentSubagentWork(parentID);
        expect(pending).toEqual([{ sessionID: childID, agent: "reviewer", description: "Idle task" }]);
        expect(listCalls).toBe(1);
        expect(typeof (ctx.session as any).active).not.toBe("function");
      } finally {
        await broker.dispose();
      }
    });

    const harness = createHarness();
    const ids = ["reconcile-multi-1", "reconcile-multi-2"];
    const makeChild = (id: string) => ({
      id,
      parentID: "p1",
      agent: "explore",
      title: `Title ${id}`,
      model: { providerID: "openai", id: "gpt-5.4" },
      location: { directory: process.cwd() },
      metadata: {
        opencodeAgyClientSubagent: {
          parentSessionID: "p1",
          agent: "explore",
          model: "openai/gpt-5.4",
          description: `Task ${id}`,
        },
      },
      permissions: [],
      time: { busy: Date.now() - 1_000 },
      inFlightPrompts: 1,
      messages: [],
      waiters: [],
    }) as ChildState;
    const children = ids.map(makeChild);
    for (const child of children) harness.sessions.set(child.id, child);
    const ctx = (harness.broker as any).ctx;
    let parentGetCalls = 0;
    const originalGet = ctx.session.get.bind(ctx.session);
    ctx.session.get = async (input: { readonly sessionID: string }) => {
      if (input.sessionID === "p1") parentGetCalls += 1;
      return originalGet(input);
    };
    expect(typeof ctx.session.active).not.toBe("function");
    ctx.session.list = async () => ({ data: children });
    try {
      await harness.broker.start();
      await harness.broker.reconcileActiveRuns("p1");
      expect(parentGetCalls).toBe(1);
      expect(harness.broker.listActiveRuns("p1")).toHaveLength(2);
      for (const child of children) {
        child.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "done" }] });
        child.inFlightPrompts = 0;
        flushWaiters(child);
      }
      const deadline = Date.now() + 2_000;
      while (harness.broker.hasActiveRuns("p1") && Date.now() < deadline) await yieldTick();
      expect(harness.broker.hasActiveRuns("p1")).toBe(false);
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("reconcileActiveRuns adopts busy children without session.active (fresh, reused, settled)", async () => {
    await withTempDir("agy-subagent-no-active-", async (root) => {
      const storage = createReloadTestStorage();
      const parentID = "p1";
      const freshID = "child-no-active-fresh";
      const reusedID = "ses_d5ac4c363ffeRawyg873Al17Vs";
      const settledID = "child-no-active-settled";
      const now = Date.now();
      const makeChild = (id: string, description: string, time: Record<string, number>) => ({
        id,
        parentID,
        agent: "reviewer",
        title: description,
        model: { providerID: "openai", id: "gpt-5.4" },
        location: { directory: root },
        metadata: { opencodeAgyClientSubagent: { parentSessionID: parentID, agent: "reviewer", description, model: "openai/gpt-5.4" } },
        time: { created: now - 300_000, updated: now, ...time },
        permissions: [],
      });
      const fresh = makeChild(freshID, "Fresh busy task", { busy: now - 5_000 });
      const reused = makeChild(reusedID, "Reused busy task", { busy: now - 5_000, idle: now - 260_000 });
      const settled = makeChild(settledID, "Settled idle task", { busy: now - 200_000, idle: now - 180_000 });
      const children = [fresh, reused, settled];
      const sessions = new Map<string, any>([
        [parentID, { id: parentID, agent: "build", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory: root }, permissions: [] }],
        ...children.map((child) => [child.id, child] as const),
      ]);
      let releaseWait: (() => void) | undefined;
      const waitGate = new Promise<void>((resolve) => {
        releaseWait = resolve;
      });
      let childDone = false;
      const ctx = createBrokerContext({
        root,
        storage,
        sessions,
        nextChildID: () => "unused-child",
        wait: async ({ sessionID }) => {
          if (sessionID !== parentID && !childDone) await waitGate;
        },
        context: async ({ sessionID }) => (sessionID === parentID ? [] : childDone ? [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "done" }] }] : []),
      });
      ctx.session.list = async () => ({ data: children });
      // Production plugin API (@opencode/plugin v2.6.7) has no session.active method.
      expect(typeof (ctx.session as any).active).not.toBe("function");
      const broker = new SubagentBroker(ctx, root);
      try {
        await broker.reconcileActiveRuns(parentID);
        const expected = [
          { sessionID: freshID, agent: "reviewer", description: "Fresh busy task" },
          { sessionID: reusedID, agent: "reviewer", description: "Reused busy task" },
        ];
        expect(broker.listActiveRuns(parentID)).toEqual(expected);
        expect(await broker.findPendingParentSubagentWork(parentID)).toEqual(expected);
        childDone = true;
        releaseWait?.();
        await waitUntil(() => !broker.hasActiveRuns(parentID));
        expect(broker.hasActiveRuns(parentID)).toBe(false);
      } finally {
        childDone = true;
        releaseWait?.();
        await broker.dispose();
      }
    });
  });

  test("reconcileActiveRuns adopts only time.busy children and ignores time.idle children without session.active", async () => {
    const harness = createHarness();
    const now = Date.now();
    const busyID = "reconcile-strict-busy";
    const busyAfterIdleID = "reconcile-strict-busy-after-idle";
    const idleID = "reconcile-strict-idle";
    const settledID = "reconcile-strict-settled";
    const makeChild = (id: string, description: string, time?: Record<string, number>) => ({
      id,
      parentID: "p1",
      agent: "explore",
      title: description,
      model: { providerID: "openai", id: "gpt-5.4" },
      location: { directory: process.cwd() },
      metadata: {
        opencodeAgyClientSubagent: {
          runID: `${id}-run`,
          parentSessionID: "p1",
          agent: "explore",
          description,
          model: "openai/gpt-5.4",
        },
      },
      permissions: [],
      time,
      inFlightPrompts: 1,
      messages: [],
      waiters: [],
    }) as ChildState;
    const busyChild = makeChild(busyID, "Busy only task", { busy: now - 1_000 });
    const busyAfterIdleChild = makeChild(busyAfterIdleID, "Busy after idle task", { busy: now - 1_000, idle: now - 260_000 });
    const idleChild = makeChild(idleID, "Idle only task", { idle: now - 1_000 });
    const settledChild = makeChild(settledID, "Settled task", { busy: now - 200_000, idle: now - 100_000 });
    const children = [busyChild, busyAfterIdleChild, idleChild, settledChild];
    for (const child of children) harness.sessions.set(child.id, child);
    const ctx = (harness.broker as any).ctx;
    expect(typeof ctx.session.active).not.toBe("function");
    ctx.session.list = async () => ({ data: children });
    try {
      await harness.broker.start();
      await harness.broker.reconcileActiveRuns("p1");
      expect(typeof ctx.session.active).not.toBe("function");
      expect(harness.broker.listActiveRuns("p1")).toEqual([
        { sessionID: busyID, agent: "explore", description: "Busy only task" },
        { sessionID: busyAfterIdleID, agent: "explore", description: "Busy after idle task" },
      ]);
      expect(harness.broker.isChildSession(busyID)).toBe(true);
      expect(harness.broker.isChildSession(busyAfterIdleID)).toBe(true);
      expect(harness.broker.isChildSession(idleID)).toBe(false);
      expect(harness.broker.isChildSession(settledID)).toBe(false);
      for (const child of [busyChild, busyAfterIdleChild]) {
        child.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "done" }] });
        child.inFlightPrompts = 0;
        flushWaiters(child);
      }
      const deadline = Date.now() + 2_000;
      while (harness.broker.hasActiveRuns("p1") && Date.now() < deadline) await yieldTick();
      expect(harness.broker.hasActiveRuns("p1")).toBe(false);
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("findPendingParentSubagentWork awaits in-flight hydration so stored pending runs are visible", async () => {
    await withTempDir("agy-subagent-hydrate-await-", async (root) => {
      const storage = createReloadTestStorage();
      const parentID = "p1";
      const childID = "child-hydrate-pending";
      const sessions = new Map<string, any>([
        [parentID, { id: parentID, agent: "build", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory: root }, permissions: [] }],
      ]);
      const ctx = createBrokerContext({
        root,
        storage,
        sessions,
        nextChildID: () => "unused-child",
        wait: async () => {},
        context: async () => [],
      });
      ctx.session.list = async () => ({ data: [] });
      const broker = new SubagentBroker(ctx, root);
      try {
        const storageKey = (broker as any).interruptedRunsStorageKey() as string;
        await storage.set(storageKey, {
          savedAt: Date.now(),
          runs: [
            {
              parentSessionID: parentID,
              childSessionID: childID,
              parentCwd: root,
              agent: "explore",
              description: "Hydrated task",
              model: { providerID: "openai", id: "gpt-5.4" },
              readOnly: true,
            },
          ],
        });
        const originalGet = storage.get.bind(storage);
        storage.get = async (key: string) => {
          await delay(30);
          return originalGet(key);
        };
        const hydratePromise = broker.hydrateReloadCancelledChildren();
        const pending = await broker.findPendingParentSubagentWork(parentID);
        await hydratePromise;
        expect(pending).toEqual([{ sessionID: childID, agent: "explore", description: "Hydrated task" }]);
      } finally {
        await broker.dispose();
      }
    });
  });

  test("hydrateReloadCancelledChildrenInternal applies reload-cancelled, workspace, then legacy interrupted runs in deterministic order", async () => {
    await withTempDir("agy-subagent-hydrate-parallel-", async (root) => {
      const storage = createReloadTestStorage();
      const parentID = "p1";
      const reloadChildID = "child-hydrate-reload";
      const workspaceChildID = "child-hydrate-workspace";
      const legacyChildID = "child-hydrate-legacy";
      const sharedChildID = "child-hydrate-shared";
      const outsideChildID = "child-hydrate-outside";
      const now = Date.now();
      const sessions = new Map<string, any>([
        [parentID, { id: parentID, agent: "build", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory: root }, permissions: [] }],
      ]);
      const ctx = createBrokerContext({
        root,
        storage,
        sessions,
        nextChildID: () => "unused-child",
        wait: async () => {},
        context: async () => [],
      });
      ctx.session.list = async () => ({ data: [] });
      const broker = new SubagentBroker(ctx, root);
      try {
        const reloadKey = (broker as any).reloadCancelledStorageKey() as string;
        const workspaceKey = (broker as any).interruptedRunsStorageKey() as string;
        await storage.set(reloadKey, { savedAt: now, entries: [[reloadChildID, now]] });
        const makeRun = (childSessionID: string, description: string, parentCwd: string = root) => ({
          parentSessionID: parentID,
          childSessionID,
          parentCwd,
          agent: "explore",
          description,
          model: "openai/gpt-5.4",
          readOnly: true,
        });
        await storage.set(workspaceKey, {
          savedAt: now,
          runs: [makeRun(workspaceChildID, "Workspace task"), makeRun(sharedChildID, "Shared workspace task")],
        });
        await storage.set("opencode-agy-client:interrupted-subagents", {
          savedAt: now,
          runs: [
            makeRun(legacyChildID, "Legacy task"),
            makeRun(sharedChildID, "Shared legacy task"),
            makeRun(outsideChildID, "Outside task", path.resolve(root, "..")),
          ],
        });
        await broker.hydrateReloadCancelledChildren();
        const brokerAny = broker as any;
        expect(brokerAny.reloadCancelledChildren.has(reloadChildID)).toBe(true);
        expect(brokerAny.reloadCancelledChildren.has(workspaceChildID)).toBe(true);
        expect(brokerAny.reloadCancelledChildren.has(legacyChildID)).toBe(true);
        expect(brokerAny.reloadCancelledChildren.has(sharedChildID)).toBe(true);
        expect(brokerAny.reloadCancelledChildren.has(outsideChildID)).toBe(false);
        expect(broker.listActiveRuns(parentID)).toEqual([
          { sessionID: workspaceChildID, agent: "explore", description: "Workspace task" },
          { sessionID: sharedChildID, agent: "explore", description: "Shared legacy task" },
          { sessionID: legacyChildID, agent: "explore", description: "Legacy task" },
        ]);
      } finally {
        await broker.dispose();
      }
    });
  });

  test("restoreInterruptedRuns adopts an already-running child without a reload synthetic", async () => {
    const harness = createHarness();
    const ctx: any = (harness.broker as any).ctx;
    const syntheticCalls: any[] = [];
    ctx.session.synthetic = async (input: any) => {
      syntheticCalls.push(input);
    };
    ctx.session.wait = async () => {};
    try {
      const childSessionID = "resume-already-running";
      const now = Date.now();
      harness.sessions.set(childSessionID, {
        id: childSessionID,
        parentID: "p1",
        agent: "explore",
        model: { providerID: "openai", id: "gpt-5.4" },
        location: { directory: process.cwd() },
        metadata: { opencodeAgyClientSubagent: { parentSessionID: "p1", agent: "explore", runID: "resume-already-running-run" } },
        permissions: [],
        messages: [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "done" }] }],
        waiters: [],
        inFlightPrompts: 0,
        time: { created: now - 300_000, updated: now, busy: now - 5_000, idle: now - 260_000 },
      });
      const storageKey = (harness.broker as any).interruptedRunsStorageKey() as string;
      harness.store.set(storageKey, {
        savedAt: now - 10_000,
        runs: [
          {
            runID: "resume-already-running-run",
            parentSessionID: "p1",
            childSessionID,
            parentCwd: process.cwd(),
            description: "already running task",
            agent: "explore",
            model: { providerID: "openai", id: "gpt-5.4" },
            readOnly: true,
          },
        ],
      });
      await harness.broker.restoreInterruptedRuns();
      expect(syntheticCalls).toEqual([]);
      expect(harness.store.has(storageKey)).toBe(false);
      await waitUntil(() => !harness.broker.hasActiveRuns("p1"));
      expect(harness.broker.hasActiveRuns("p1")).toBe(false);
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("restoreInterruptedRuns skips the reload synthetic when the child already succeeded after savedAt", async () => {
    const harness = createHarness();
    const ctx: any = (harness.broker as any).ctx;
    const syntheticCalls: any[] = [];
    ctx.session.synthetic = async (input: any) => {
      syntheticCalls.push(input);
    };
    ctx.session.wait = async () => {};
    try {
      const childSessionID = "resume-already-succeeded";
      const now = Date.now();
      harness.sessions.set(childSessionID, {
        id: childSessionID,
        parentID: "p1",
        agent: "explore",
        model: { providerID: "openai", id: "gpt-5.4" },
        location: { directory: process.cwd() },
        metadata: { opencodeAgyClientSubagent: { parentSessionID: "p1", agent: "explore", runID: "resume-already-succeeded-run" } },
        permissions: [],
        messages: [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "done" }] }],
        waiters: [],
        inFlightPrompts: 0,
        outcome: "succeeded",
        time: { created: now - 300_000, updated: now, busy: now - 20_000, idle: now - 5_000 },
      });
      const storageKey = (harness.broker as any).interruptedRunsStorageKey() as string;
      harness.store.set(storageKey, {
        savedAt: now - 10_000,
        runs: [
          {
            runID: "resume-already-succeeded-run",
            parentSessionID: "p1",
            childSessionID,
            parentCwd: process.cwd(),
            description: "already succeeded task",
            agent: "explore",
            model: { providerID: "openai", id: "gpt-5.4" },
            readOnly: true,
          },
        ],
      });
      await harness.broker.restoreInterruptedRuns();
      expect(syntheticCalls).toEqual([]);
      expect(harness.store.has(storageKey)).toBe(false);
      expect(harness.broker.hasActiveRuns("p1")).toBe(false);
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("restoreInterruptedRuns ignores stale pre-reload interrupted outcome until resumed turn starts and completes without second interrupt", async () => {
    await withTempDir("agy-subagent-stale-outcome-", async (root) => {
      const storage = createReloadTestStorage();
      const parentID = "p1";
      const childID = "child-stale-outcome";
      const model = { providerID: "openai", id: "gpt-5.4" };
      const preIdleAt = Date.now() - 5_000;
      const sessions = new Map<string, any>([
        [parentID, { id: parentID, agent: "build", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory: root }, permissions: [] }],
        [
          childID,
          {
            id: childID,
            parentID,
            agent: "reviewer",
            model,
            outcome: "interrupted",
            time: { created: preIdleAt - 100, updated: preIdleAt, idle: preIdleAt },
            location: { directory: root },
            metadata: { opencodeAgyClientSubagent: { parentSessionID: parentID, agent: "reviewer", model: "openai/gpt-5.4" } },
          },
        ],
      ]);
      storage.data.set("opencode-agy-client:interrupted-subagents", {
        savedAt: preIdleAt - 50,
        runs: [
          {
            runID: "run-stale-outcome",
            parentSessionID: parentID,
            childSessionID: childID,
            parentCwd: root,
            description: "Stale interrupted resume",
            agent: "reviewer",
            model,
            readOnly: false,
          },
        ],
      });
      let getCount = 0;
      let syntheticDelivered = false;
      let interruptCalls = 0;
      const ctx = createBrokerContext({
        root,
        storage,
        sessions,
        nextChildID: () => "unused-child",
        wait: async () => {},
        context: async () =>
          syntheticDelivered && getCount >= 3
            ? [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "resumed ok" }] }]
            : [],
        synthetic: async () => {
          syntheticDelivered = true;
        },
      });
      const origGet = ctx.session.get.bind(ctx.session);
      ctx.session.get = async (args: any) => {
        if (args.sessionID === childID && syntheticDelivered) {
          getCount += 1;
          if (getCount >= 3) {
            sessions.set(childID, {
              ...sessions.get(childID),
              outcome: "succeeded",
              time: { created: 900, busy: preIdleAt + 100, updated: preIdleAt + 200, idle: preIdleAt + 200 },
            });
          }
        }
        return origGet(args);
      };
      ctx.session.interrupt = async () => {
        interruptCalls += 1;
      };
      const broker = new SubagentBroker(ctx, root);
      try {
        await broker.hydrateReloadCancelledChildren();
        await broker.restoreInterruptedRuns();
        await waitUntil(() => !broker.hasActiveRuns(parentID));
        expect(syntheticDelivered).toBe(true);
        expect(interruptCalls).toBe(0);
        expect((broker as any).completedRuns.get(childID)?.status).toBe("completed");
      } finally {
        await broker.dispose();
      }
    });
  });

  test("waitForChild marks already-idle interrupted and failed children settled without issuing a second interrupt", async () => {
    for (const outcome of ["interrupted", "failed"] as const) {
      await withTempDir(`agy-subagent-idle-${outcome}-`, async (root) => {
        const storage = createReloadTestStorage();
        const parentID = "p1";
        const childID = `child-idle-${outcome}`;
        const model = { providerID: "openai", id: "gpt-5.4" };
        const sessions = new Map<string, any>([
          [parentID, { id: parentID, agent: "build", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory: root }, permissions: [] }],
          [
            childID,
            {
              id: childID,
              parentID,
              agent: "reviewer",
              model,
              outcome,
              error: `child ${outcome}`,
              time: { created: 100, busy: 200, idle: 300, updated: 300 },
              location: { directory: root },
              metadata: { opencodeAgyClientSubagent: { parentSessionID: parentID, agent: "reviewer", model: "openai/gpt-5.4" } },
            },
          ],
        ]);
        let interruptCalls = 0;
        const ctx = createBrokerContext({
          root,
          storage,
          sessions,
          nextChildID: () => "unused-child",
          wait: async () => {},
          context: async () => [],
        });
        ctx.session.interrupt = async () => {
          interruptCalls += 1;
        };
        const broker = new SubagentBroker(ctx, root);
        try {
          const run = (broker as any).beginRun(
            { parentSessionID: parentID, parentAgent: "build", cwd: root },
            `idle ${outcome}`,
            { id: "reviewer", model, readOnly: false, description: "" },
            { childSessionID: childID, continueSessionID: childID },
          );
          await (broker as any).completeBackgroundRun(run, childID, 0, "");
          expect(run.childSettled).toBe(true);
          expect(interruptCalls).toBe(0);
        } finally {
          await broker.dispose();
        }
      });
    }
  });

  test("post-reload session.execution.interrupted echo preserves reloadCancelledChildren and pending reload run while parent interrupt drops them", async () => {
    await withTempDir("agy-subagent-reload-echo-", async (root) => {
      const storage = createReloadTestStorage();
      const parentID = "p1";
      const childID = "child-echo";
      const model = { providerID: "openai", id: "gpt-5.4" };
      const storageKey = (new SubagentBroker(createBrokerContext({ root, storage, sessions: new Map(), nextChildID: () => "x" }), root) as any).interruptedRunsStorageKey() as string;
      const sessions = new Map<string, any>([
        [parentID, { id: parentID, agent: "build", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory: root }, permissions: [] }],
        [
          childID,
          {
            id: childID,
            parentID,
            agent: "reviewer",
            model,
            location: { directory: root },
            metadata: { opencodeAgyClientSubagent: { parentSessionID: parentID, agent: "reviewer", model: "openai/gpt-5.4" } },
          },
        ],
      ]);
      storage.data.set(storageKey, {
        savedAt: Date.now(),
        runs: [
          {
            runID: "run-echo",
            parentSessionID: parentID,
            childSessionID: childID,
            parentCwd: root,
            description: "Echo task",
            agent: "reviewer",
            model,
            readOnly: false,
          },
        ],
      });
      const ctx = createBrokerContext({
        root,
        storage,
        sessions,
        nextChildID: () => "unused-child",
        wait: async () => {},
        context: async () => [],
      });
      const broker = new SubagentBroker(ctx, root);
      try {
        await broker.hydrateReloadCancelledChildren();
        expect(broker.cancelledNoticeSuppressionReason(childID)).toBe("reload");
        expect(broker.isChildSession(childID)).toBe(true);

        await broker.handleEvent({
          type: "session.execution.interrupted",
          data: { sessionID: childID, reason: "user" },
        });
        expect(broker.cancelledNoticeSuppressionReason(childID)).toBe("reload");
        expect(broker.isChildSession(childID)).toBe(true);
        expect(storage.data.has(storageKey)).toBe(true);

        await broker.handleEvent({
          type: "session.execution.interrupted",
          data: { sessionID: parentID, reason: "user" },
        });
        expect(broker.isChildSession(childID)).toBe(false);
        expect(storage.data.has(storageKey)).toBe(false);
      } finally {
        await broker.dispose();
      }
    });
  });

  test("hasSensitiveShellToken allows embedded pwsh and python step-output scripts while blocking mixed sensitive paths", async () => {
    await withTempDir("agy-subagent-embedded-step-", async (root) => {
      const fakeHome = path.join(root, "home");
      const acpId = "acp-session-123";
      const otherId = "acp-session-999";
      const stepFile = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", acpId, ".system_generated", "steps", "12", "output.txt");
      const pyStepFile = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", acpId, ".system_generated", "steps", "43", "output.txt");
      const otherStepFile = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", otherId, ".system_generated", "steps", "1", "output.txt");
      const oauthFile = path.join(fakeHome, ".gemini", "oauth_creds.json");
      fs.mkdirSync(path.dirname(stepFile), { recursive: true });
      fs.mkdirSync(path.dirname(pyStepFile), { recursive: true });
      fs.mkdirSync(path.dirname(otherStepFile), { recursive: true });
      fs.writeFileSync(stepFile, "ok");
      fs.writeFileSync(pyStepFile, "ok");
      fs.writeFileSync(otherStepFile, "no");
      fs.writeFileSync(oauthFile, "{}");

      const isAllowed = (candidate: string) => isChildStepOutputPath(root, candidate, acpId, fakeHome);
      const pwshCmd = `pwsh -NoProfile -Command "$raw = Get-Content -Raw '${stepFile}'"`;
      const pyEscapedPath = pyStepFile.replace(/\\/g, "\\\\");
      const pythonCmd = `python -c "path = r\\"${pyEscapedPath}\\""`;

      expect(hasSensitiveShellToken(pwshCmd, isAllowed)).toBe(false);
      expect(hasSensitiveShellToken(pythonCmd, isAllowed)).toBe(false);
      expect(hasSensitiveShellToken(`python -c 'path = r"${pyEscapedPath}"'`, isAllowed)).toBe(false);
      expect(hasSensitiveShellToken(`python -c 'path = f"${pyEscapedPath}"'`, isAllowed)).toBe(false);
      expect(hasSensitiveShellToken(`pwsh -NoProfile -Command "$a = Get-Content -Raw '${stepFile}'; $b = Get-Content '${oauthFile}'"`, isAllowed)).toBe(true);
      expect(hasSensitiveShellToken(`python -c "a = r\\"${pyEscapedPath}\\"; b = open('.env').read()"`, isAllowed)).toBe(true);
      expect(hasSensitiveShellToken(`python -c "a = r\\"${pyEscapedPath}\\"; b = r\\"${otherStepFile.replace(/\\/g, "\\\\")}\\""`, isAllowed)).toBe(true);
      expect(hasSensitiveShellToken(`python -c "a = r\\"${pyStepFile.replace("steps", "steps/../steps").replace(/\\/g, "\\\\")}\\""`, isAllowed)).toBe(true);
    });
  });

  test("childStepOutputMatcher accepts step outputs from both prior and current acpSessionIds", async () => {
    await withTempDir("agy-subagent-multi-acp-", async (root) => {
      const fakeHome = path.join(root, "home");
      const prevId = "acp-prev-001";
      const currId = "acp-curr-002";
      const otherId = "acp-other-003";
      const prevFile = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", prevId, ".system_generated", "steps", "4", "output.txt");
      const currFile = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", currId, ".system_generated", "steps", "8", "output.txt");
      const otherFile = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", otherId, ".system_generated", "steps", "1", "output.txt");
      fs.mkdirSync(path.dirname(prevFile), { recursive: true });
      fs.mkdirSync(path.dirname(currFile), { recursive: true });
      fs.mkdirSync(path.dirname(otherFile), { recursive: true });
      fs.writeFileSync(prevFile, "prev");
      fs.writeFileSync(currFile, "curr");
      fs.writeFileSync(otherFile, "other");

      const broker = new SubagentBroker(
        createBrokerContext({ root, storage: createReloadTestStorage(), sessions: new Map(), nextChildID: () => "x" }),
        root,
        {
          homeDir: fakeHome,
          getChildAcpSessionID: () => currId,
          getChildAcpSessionIDs: () => [prevId, currId],
        },
      );
      try {
        const matcher = (broker as any).childStepOutputMatcher({
          childSessionID: "child-multi",
          parentCwd: root,
          model: { providerID: "agy-client", id: "gemini-3-pro" },
        }) as (candidate: string) => boolean;
        expect(matcher(prevFile)).toBe(true);
        expect(matcher(currFile)).toBe(true);
        expect(matcher(otherFile)).toBe(false);
      } finally {
        await broker.dispose();
      }
    });
  });
});

describe("SubagentBroker parent drain notifications", () => {
  const waitUntil = async (predicate: () => boolean, timeoutMs = 2_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) await yieldTick();
  };

  const installControllableChildren = (harness: BrokerHarness) => {
    const ctx: any = (harness.broker as any).ctx;
    const waitResolvers = new Map<string, () => void>();
    ctx.session.prompt = async () => {};
    ctx.session.wait = async ({ sessionID }: { readonly sessionID: string }) => {
      await new Promise<void>((resolve) => {
        waitResolvers.set(sessionID, resolve);
      });
    };
    const finishChild = async (childID: string) => {
      const child = harness.sessions.get(childID) as ChildState;
      child.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "finished" }] });
      await waitUntil(() => waitResolvers.has(childID));
      const resolve = waitResolvers.get(childID);
      waitResolvers.delete(childID);
      resolve?.();
    };
    return { finishChild };
  };

  test("countOtherActiveRuns counts active siblings excluding completed, settled, and awaitingBackground runs", async () => {
    const harness = createHarness();
    const { finishChild } = installControllableChildren(harness);
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      const started: string[] = [];
      for (const label of ["a", "b", "c", "d"]) {
        const outcome = await callTool(harness, "run", { description: `count sibling ${label}`, prompt: `work ${label}`, agent: "explore" });
        expect(outcome.ok).toBe(true);
        started.push(outcome.childSessionID!);
      }
      const [a, b, c, d] = started as [string, string, string, string];
      expect(harness.broker.countOtherActiveRuns("p1", [])).toBe(4);
      expect(harness.broker.countOtherActiveRuns("p1", [a])).toBe(3);
      expect(harness.broker.countOtherActiveRuns("p1", [a, b])).toBe(2);
      expect(harness.broker.countOtherActiveRuns("p1", [a, b, c, d])).toBe(0);
      expect(harness.broker.countOtherActiveRuns("other-parent", [])).toBe(0);
      expect(harness.broker.hasOtherActiveRuns("p1", [a, b])).toBe(true);
      expect(harness.broker.hasOtherActiveRuns("p1", [a, b, c, d])).toBe(false);

      harness.hookRefs["experimental.idle"]?.({
        sessionID: c,
        background: [{ kind: "shell", sessionID: c, shellID: "sh_count", command: "sleep 1" }],
      });
      expect(harness.broker.countOtherActiveRuns("p1", [])).toBe(3);
      expect(harness.broker.countOtherActiveRuns("p1", [a, b])).toBe(1);

      const runForD = [...((harness.broker as any).runs.values() as Iterable<any>)].find((r) => r.childSessionID === d);
      expect(runForD).toBeDefined();
      runForD.childSettled = true;
      expect(harness.broker.countOtherActiveRuns("p1", [])).toBe(2);
      expect(harness.broker.countOtherActiveRuns("p1", [a])).toBe(1);
      expect(harness.broker.countOtherActiveRuns("p1", [a, b])).toBe(0);
      expect(harness.broker.hasOtherActiveRuns("p1", [a, b])).toBe(false);

      for (const id of started) await finishChild(id);
      await waitUntil(() => !harness.broker.hasActiveRuns("p1"));
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("listOtherActiveRuns lists active siblings matching countOtherActiveRuns including runs without a child session yet", async () => {
    const harness = createHarness();
    const { finishChild } = installControllableChildren(harness);
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      const started: Array<{ readonly sessionID: string; readonly agent: string; readonly description: string }> = [];
      for (const label of ["a", "b", "c", "d"]) {
        const description = `list sibling ${label}`;
        const outcome = await callTool(harness, "run", { description, prompt: `work ${label}`, agent: "explore" });
        expect(outcome.ok).toBe(true);
        started.push({ sessionID: outcome.childSessionID!, agent: "explore", description });
      }
      const [a, b, c, d] = started as [
        { readonly sessionID: string; readonly agent: string; readonly description: string },
        { readonly sessionID: string; readonly agent: string; readonly description: string },
        { readonly sessionID: string; readonly agent: string; readonly description: string },
        { readonly sessionID: string; readonly agent: string; readonly description: string },
      ];
      const expectMatchesCount = (
        completed: readonly string[],
        expected: ReadonlyArray<{ readonly sessionID?: string; readonly agent: string; readonly description: string }>,
      ) => {
        const listed = harness.broker.listOtherActiveRuns("p1", completed);
        expect(listed).toEqual(expected);
        expect(listed.length).toBe(harness.broker.countOtherActiveRuns("p1", completed));
      };

      expectMatchesCount([], [a, b, c, d]);
      expectMatchesCount([a.sessionID], [b, c, d]);
      expectMatchesCount([a.sessionID, b.sessionID], [c, d]);
      expectMatchesCount([a.sessionID, b.sessionID, c.sessionID, d.sessionID], []);
      expect(harness.broker.listOtherActiveRuns("other-parent", [])).toEqual([]);
      expect(harness.broker.countOtherActiveRuns("other-parent", [])).toBe(0);

      const runForC = [...((harness.broker as any).runs.values() as Iterable<any>)].find((r) => r.childSessionID === c.sessionID);
      expect(runForC).toBeDefined();
      runForC.awaitingBackground = true;
      expectMatchesCount([], [a, b, d]);
      expectMatchesCount([a.sessionID, b.sessionID], [d]);

      const runForD = [...((harness.broker as any).runs.values() as Iterable<any>)].find((r) => r.childSessionID === d.sessionID);
      expect(runForD).toBeDefined();
      runForD.childSettled = true;
      expectMatchesCount([], [a, b]);
      expectMatchesCount([a.sessionID], [b]);
      expectMatchesCount([a.sessionID, b.sessionID], []);

      const pendingRun = (harness.broker as any).beginRun(
        { parentSessionID: "p1", parentAgent: "build", cwd: process.cwd() },
        "pending sibling",
        { id: "general", model: { providerID: "openai", id: "gpt-5.4" }, readOnly: false, description: "general" },
      );
      expect(pendingRun.childSessionID).toBeUndefined();
      const withPending = harness.broker.listOtherActiveRuns("p1", []);
      expect(withPending).toEqual([a, b, { agent: "general", description: "pending sibling" }]);
      expect(withPending.length).toBe(harness.broker.countOtherActiveRuns("p1", []));
      expect("sessionID" in withPending[2]).toBe(false);
      (harness.broker as any).finishRun(pendingRun);
      expectMatchesCount([], [a, b]);

      const runForA = [...((harness.broker as any).runs.values() as Iterable<any>)].find((r) => r.childSessionID === a.sessionID);
      expect(runForA).toBeDefined();
      await finishChild(a.sessionID);
      await waitUntil(() => !(harness.broker as any).runs.has(runForA.runID));
      expect((harness.broker as any).runs.has(runForA.runID)).toBe(false);
      expectMatchesCount([], [b]);

      runForC.awaitingBackground = false;
      for (const id of [b.sessionID, c.sessionID, d.sessionID]) await finishChild(id);
      await waitUntil(() => !harness.broker.hasActiveRuns("p1"));
      expect(harness.broker.hasActiveRuns("p1")).toBe(false);
      expectMatchesCount([], []);
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("notifies onParentRunsDrained only when the last active run for a parent finishes, including setter replacement", async () => {
    const drained: string[] = [];
    const harness = createHarness({ onParentRunsDrained: (parentID) => drained.push(parentID) });
    const { finishChild } = installControllableChildren(harness);
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      const first = await callTool(harness, "run", { description: "drain sibling one", prompt: "work one", agent: "explore" });
      const second = await callTool(harness, "run", { description: "drain sibling two", prompt: "work two", agent: "explore" });
      expect(first.ok && second.ok).toBe(true);
      const firstID = first.childSessionID!;
      const secondID = second.childSessionID!;
      expect(harness.broker.countOtherActiveRuns("p1", [])).toBe(2);

      await finishChild(firstID);
      await waitUntil(() => !(harness.broker as any).childRuns.has(firstID));
      expect(harness.broker.hasActiveRuns("p1")).toBe(true);
      expect(drained).toEqual([]);

      await finishChild(secondID);
      await waitUntil(() => drained.length > 0);
      expect(drained).toEqual(["p1"]);
      expect(harness.broker.hasActiveRuns("p1")).toBe(false);

      const setterDrained: string[] = [];
      harness.broker.setOnParentRunsDrained((parentID) => setterDrained.push(parentID));
      const third = await callTool(harness, "run", { description: "drain sibling three", prompt: "work three", agent: "explore" });
      expect(third.ok).toBe(true);
      await finishChild(third.childSessionID!);
      await waitUntil(() => setterDrained.length > 0);
      expect(setterDrained).toEqual(["p1"]);
      expect(drained).toEqual(["p1"]);

      harness.broker.setOnParentRunsDrained(undefined);
      const fourth = await callTool(harness, "run", { description: "drain sibling four", prompt: "work four", agent: "explore" });
      expect(fourth.ok).toBe(true);
      await finishChild(fourth.childSessionID!);
      await waitUntil(() => !harness.broker.hasActiveRuns("p1"));
      expect(setterDrained).toEqual(["p1"]);
      expect(drained).toEqual(["p1"]);
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("does not notify onParentRunsDrained when dispose tears down active runs", async () => {
    const drained: string[] = [];
    const harness = createHarness({ onParentRunsDrained: (parentID) => drained.push(parentID) });
    let releaseGate = () => {};
    let activeRun: Promise<ToolOutcome> | undefined;
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      harness.childPromptGate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      activeRun = callTool(harness, "run", { description: "dispose drain sibling", prompt: "work", agent: "explore" });
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline && (harness.broker as any).childRuns.size === 0) await yieldTick();
      expect(harness.broker.hasActiveRuns("p1")).toBe(true);

      const disposePromise = harness.broker.dispose();
      releaseGate();
      harness.childPromptGate = undefined;
      await disposePromise;
      await activeRun;
      expect(drained).toEqual([]);
    } finally {
      releaseGate();
      harness.childPromptGate = undefined;
      await (activeRun ?? Promise.resolve()).catch(() => undefined);
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("auto-allowed subagent launch revalidates parent once while prompted launch revalidates twice", async () => {
    const countLaunchCalls = async (permissions: readonly any[]): Promise<{ readonly parentGets: number; readonly permissionAsserts: number }> => {
      let permissionAsserts = 0;
      const harness = createHarness({
        agents: [
          { id: "build", mode: "primary", permissions },
          { id: "reviewer", mode: "subagent", description: "Code reviewer", model: { providerID: "openai", id: "gpt-5.4" }, permissions: [] },
        ],
        models: [{ providerID: "openai", id: "gpt-5.4", type: "chat" }],
        onPermissionAssert: () => { permissionAsserts += 1; },
      });
      let activeRun: Promise<ToolOutcome> | undefined;
      try {
        await harness.broker.start();
        harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
        const ctx = (harness.broker as any).ctx;
        const originalGet = ctx.session.get.bind(ctx.session);
        let parentGets = 0;
        ctx.session.get = async (input: any) => {
          if (input?.sessionID === "p1") parentGets += 1;
          return originalGet(input);
        };
        activeRun = callTool(harness, "run", { description: "review patch", prompt: "Check diff", agent: "reviewer" });
        const outcome = await activeRun;
        expect(outcome.ok).toBe(true);
        return { parentGets, permissionAsserts };
      } finally {
        await (activeRun ?? Promise.resolve()).catch(() => undefined);
        await harness.broker.dispose();
        expect(harness.activeHooks).toBe(0);
      }
    };

    expect(await countLaunchCalls([{ action: "subagent", resource: "reviewer", effect: "allow" }])).toEqual({ parentGets: 1, permissionAsserts: 1 });
    expect(await countLaunchCalls([])).toEqual({ parentGets: 2, permissionAsserts: 1 });
  });

  test("resolveResourcePathAsync matches sync resolution for workspace, external, and symlink paths and shares cache clearing and bounds", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-resource-async-"));
    const workspace = path.join(root, "workspace");
    const external = path.join(root, "external");
    const linkTarget = path.join(root, "link-target");
    const link = path.join(root, "link");
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(external, { recursive: true });
    fs.mkdirSync(linkTarget, { recursive: true });
    fs.symlinkSync(linkTarget, link, process.platform === "win32" ? "junction" : "dir");
    try {
      const cases: ReadonlyArray<readonly [string, string]> = [
        [workspace, path.join("src", "file.ts")],
        [workspace, external],
        [workspace, path.join(link, "nested", "file.txt")],
      ];
      for (const [cwd, resource] of cases) {
        clearResolveResourcePathCache();
        const expected = resolveResourcePath(cwd, resource);
        clearResolveResourcePathCache();
        await expect(resolveResourcePathAsync(cwd, resource)).resolves.toBe(expected);
      }

      clearResolveResourcePathCache();
      const syncRealpath = spyOn(fs.realpathSync, "native");
      try {
        const asyncValue = await resolveResourcePathAsync(workspace, path.join(link, "async-only.txt"));
        expect(syncRealpath).not.toHaveBeenCalled();
        expect(resolveResourcePathCacheSize()).toBe(1);
        clearResolveResourcePathCache();
        expect(resolveResourcePathCacheSize()).toBe(0);
        expect(resolveResourcePath(workspace, path.join(link, "async-only.txt"))).toBe(asyncValue);
      } finally {
        syncRealpath.mockRestore();
      }

      clearResolveResourcePathCache();
      const cachedValue = await resolveResourcePathAsync(workspace, path.join(link, "shared.txt"));
      expect(resolveResourcePathCacheSize()).toBe(1);
      expect(resolveResourcePath(workspace, path.join(link, "shared.txt"))).toBe(cachedValue);
      expect(resolveResourcePathCacheSize()).toBe(1);
      for (let i = 0; i < 300; i += 1) {
        await resolveResourcePathAsync(workspace, path.join(workspace, `missing-async-${i}.txt`));
      }
      expect(resolveResourcePathCacheSize()).toBeLessThanOrEqual(256);
      expect(resolveResourcePathCacheSize()).toBeGreaterThan(0);
      clearResolveResourcePathCache();
      expect(resolveResourcePathCacheSize()).toBe(0);
    } finally {
      clearResolveResourcePathCache();
      try { if (process.platform === "win32") fs.rmdirSync(link); else fs.unlinkSync(link); } catch {}
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("grep/websearch permission exemptions and glob/include wildcard secret blocking", async () => {
    const harness = createHarness();
    let releaseGate = () => {};
    let activeRun: Promise<ToolOutcome> | undefined;
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      harness.childPromptGate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      activeRun = callTool(harness, "run", { description: "grep glob websearch regression", prompt: "do work", agent: "explore" });
      const childID = await activeChildID(harness);
      const evaluate = harness.hookRefs.evaluate!;
      const beforeTool = harness.hookRefs.beforeTool!;

      for (const tc of [
        { resources: ["process\\.env"], metadata: { path: "src" } },
        { resources: ["process\\.env\\.[A-Z_]+"], metadata: {} },
        { resources: ["/api/v1"], metadata: { path: "src" } },
        { resources: ["foo/../bar"], metadata: { path: "src" } },
        { resources: ["process\\.env"], metadata: { path: "src", include: "*.ts" } },
      ]) {
        const event: any = { sessionID: childID, action: "grep", resources: tc.resources, metadata: tc.metadata, effect: undefined };
        await evaluate(event);
        expect(event.effect).toBe("allow");
      }

      const grepOutsideEvent: any = {
        sessionID: childID,
        action: "grep",
        resources: ["process\\.env"],
        metadata: { path: "../outside" },
        effect: undefined,
      };
      await evaluate(grepOutsideEvent);
      expect(grepOutsideEvent.effect).toBeUndefined();

      for (const metadata of [
        { path: ".env" },
        { path: ".git/config" },
        { path: "src", include: "*.env" },
        { path: "src", include: ".git*" },
        { path: "src", include: "*credentials*" },
        { path: "src", include: "**/.env" },
      ]) {
        const event: any = { sessionID: childID, action: "grep", resources: ["foo"], metadata, effect: undefined };
        await evaluate(event);
        expect(event.effect).toBe("deny");
        expect(String(event.message ?? "")).toMatch(/credential or secret paths/);
      }

      for (const pattern of ["*.env", "foo/*.env", "*credentials*", ".git*", "**/.env"]) {
        const event: any = { sessionID: childID, action: "glob", resources: [pattern], metadata: {}, effect: undefined };
        await evaluate(event);
        expect(event.effect).toBe("deny");
        expect(String(event.message ?? "")).toMatch(/credential or secret paths/);
      }

      for (const metadata of [{ path: "src" }, {}]) {
        const event: any = { sessionID: childID, action: "glob", resources: ["src/**/*.ts"], metadata, effect: undefined };
        await evaluate(event);
        expect(event.effect).toBe("allow");
      }

      for (const query of ["process\\.env", "credentials"]) {
        const event: any = { sessionID: childID, action: "websearch", resources: [query], metadata: {}, effect: undefined };
        await evaluate(event);
        expect(event.effect).toBeUndefined();
      }

      await expect(
        beforeTool({ sessionID: childID, tool: "grep", args: { pattern: "process\\.env", path: "src", include: "*.ts" } }),
      ).resolves.toBeUndefined();

      for (const args of [
        { pattern: "foo", path: ".env" },
        { pattern: "foo", path: ".git/config" },
        { pattern: "foo", include: "*.env" },
        { pattern: "foo", include: ".git*" },
        { pattern: "foo", include: "*credentials*" },
      ]) {
        await expect(beforeTool({ sessionID: childID, tool: "grep", args })).rejects.toThrow(/credential or secret/);
      }

      for (const pattern of ["*.env", "foo/*.env", "*credentials*", ".git*"]) {
        await expect(beforeTool({ sessionID: childID, tool: "glob", args: { pattern } })).rejects.toThrow(/credential or secret/);
      }

      await expect(
        beforeTool({ sessionID: childID, tool: "glob", args: { pattern: "src/**/*.ts", path: "src" } }),
      ).resolves.toBeUndefined();

      const titleNoPathEvent: any = {
        sessionID: childID,
        action: "read",
        resources: ["Inspect process\\.env"],
        metadata: { resourceIsTitle: true },
        effect: undefined,
      };
      await evaluate(titleNoPathEvent);
      expect(titleNoPathEvent.effect).toBeUndefined();

      const titleSensitivePathEvent: any = {
        sessionID: childID,
        action: "read",
        resources: ["Inspect process\\.env"],
        metadata: { resourceIsTitle: true, path: ".env" },
        effect: undefined,
      };
      await evaluate(titleSensitivePathEvent);
      expect(titleSensitivePathEvent.effect).toBe("deny");
      expect(String(titleSensitivePathEvent.message ?? "")).toMatch(/credential or secret paths/);

      const titleSafePathEvent: any = {
        sessionID: childID,
        action: "read",
        resources: ["Inspect process\\.env"],
        metadata: { resourceIsTitle: true, path: "src/index.ts" },
        effect: undefined,
      };
      await evaluate(titleSafePathEvent);
      expect(titleSafePathEvent.effect).toBe("allow");

      const grepIncludeArrayEvent: any = {
        sessionID: childID,
        action: "grep",
        resources: ["foo"],
        metadata: { path: "src", include: [".env", "*.ts"] },
        effect: undefined,
      };
      await evaluate(grepIncludeArrayEvent);
      expect(grepIncludeArrayEvent.effect).toBe("deny");
      expect(String(grepIncludeArrayEvent.message ?? "")).toMatch(/credential or secret paths/);

      releaseGate();
      harness.childPromptGate = undefined;
      const outcome = await activeRun;
      expect(outcome.ok).toBe(true);
    } finally {
      releaseGate();
      harness.childPromptGate = undefined;
      await (activeRun ?? Promise.resolve()).catch(() => undefined);
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });
});
