import { describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { SubagentBroker, clearResolveResourcePathCache, hasSensitiveShellToken, isAgyCommand, isBlockedSubagentName, isChildStepOutputPath, resolveResourcePath, resolveResourcePathAsync, resolveResourcePathCacheSize, type SubagentCapability } from "../src/subagent-broker.js";
import { LoopbackMcpHttpServer, assertCapabilityActive, mcpErrorResult, mcpJsonResult, setBoundedMapEntry, type McpSessionCapability } from "../src/mcp-http.js";
import plugin from "../src/index.js";
import { createReloadTestStorage, withPluginServices } from "./helpers/bridge-harness.js";
import {
  callSubagentRaw,
  callSubagentTool,
  flushWaiters,
  gateMethodOnce,
  makeGate,
  makeSubagentChildState,
  makeSubagentRunRecord,
  makeTrackedSubagentChildState,
  postJsonRpc,
  sleep as delay,
  withTempDir,
  yieldTick,
} from "./helpers/mcp-harness.js";

type BrokerContext = ConstructorParameters<typeof SubagentBroker>[0];

function callSubagentMcp(
  server: { readonly url: string; readonly headers: readonly { readonly name: string; readonly value: string }[] },
  method: string,
  params?: unknown,
) {
  return postJsonRpc(server.url, { auth: server.headers[0]!.value, method, params });
}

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
  readonly resolveSessionProviderID?: (sessionID: string) => Promise<string | undefined>;
}

function makeBrokerContext(harness: BrokerHarness, root = process.cwd(), options: HarnessOptions = {}): any {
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
        if (Array.isArray(input.permissions)) child.permissions = input.permissions;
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
  };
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
    ...(options.resolveSessionProviderID ? { resolveSessionProviderID: options.resolveSessionProviderID } : {}),
  });
  return harness;
}

async function activeChildID(harness: BrokerHarness): Promise<string> {
  const deadline = Date.now() + 2000;
  while (brokerInternals(harness.broker).childRuns.size === 0 && Date.now() < deadline) await yieldTick();
  const childID = [...(brokerInternals(harness.broker).childRuns.keys() as Iterable<string>)][0];
  expect(typeof childID).toBe("string");
  expect(childID.length).toBeGreaterThan(0);
  return childID;
}

function brokerInternals(broker: SubagentBroker): any {
  return broker as any; // SAFETY: tests inspect private broker state and harness-only helpers.
}

function ctxOf(broker: SubagentBroker): any {
  return brokerInternals(broker).ctx;
}

function interruptedKey(broker: SubagentBroker): string {
  return brokerInternals(broker).interruptedRunsStorageKey() as string;
}

function subagentMeta(child: ChildState): any {
  return child.metadata.opencodeAgyClientSubagent;
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2000, tick: () => Promise<void> = yieldTick): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await tick();
}

interface GatedRun {
  readonly harness: BrokerHarness;
  readonly childID: string;
  readonly run: Promise<ToolOutcome>;
  release(): void;
}

interface GatedRunOptions {
  readonly harness?: BrokerHarness;
  readonly capRoot?: string;
  readonly configure?: (ctx: any, harness: BrokerHarness) => void;
}

async function withGatedChildRun(
  args: Record<string, unknown>,
  body: (run: GatedRun) => Promise<void>,
  options: GatedRunOptions = {},
): Promise<void> {
  const harness = options.harness ?? createHarness(options.capRoot);
  options.configure?.(ctxOf(harness.broker), harness);
  let releaseGate = () => {};
  let activeRun: Promise<ToolOutcome> | undefined;
  try {
    await harness.broker.start();
    harness.cap = await harness.broker.issueCapability("p1", options.capRoot ?? process.cwd(), "build");
    harness.childPromptGate = new Promise<void>((resolve) => { releaseGate = resolve; });
    activeRun = callSubagentTool(harness, "run", args);
    const childID = await activeChildID(harness);
    await body({ harness, childID, run: activeRun, release() { releaseGate(); harness.childPromptGate = undefined; } });
  } finally {
    releaseGate();
    harness.childPromptGate = undefined;
    await (activeRun ?? Promise.resolve()).catch(() => undefined);
    await harness.broker.dispose();
    expect(harness.activeHooks).toBe(0);
  }
}

async function withGatedRuns(
  runsArgs: Array<Record<string, unknown>>,
  body: (ctx: { readonly harness: BrokerHarness; readonly runs: Promise<ToolOutcome>[]; release(): void }) => Promise<void>,
  options: GatedRunOptions = {},
): Promise<void> {
  const harness = options.harness ?? createHarness(options.capRoot);
  options.configure?.(ctxOf(harness.broker), harness);
  let releaseGate = () => {};
  const runs: Promise<ToolOutcome>[] = [];
  try {
    await harness.broker.start();
    harness.cap = await harness.broker.issueCapability("p1", options.capRoot ?? process.cwd(), "build");
    harness.childPromptGate = new Promise<void>((resolve) => { releaseGate = resolve; });
    for (const args of runsArgs) runs.push(callSubagentTool(harness, "run", args));
    await body({ harness, runs, release() { releaseGate(); harness.childPromptGate = undefined; } });
  } finally {
    releaseGate();
    harness.childPromptGate = undefined;
    await Promise.allSettled(runs);
    await harness.broker.dispose();
    expect(harness.activeHooks).toBe(0);
  }
}

async function withBrokerHarness(
  body: (harness: BrokerHarness, ctx: any) => Promise<void>,
  options: string | HarnessOptions = process.cwd(),
  configure?: (ctx: any, harness: BrokerHarness) => void,
): Promise<void> {
  const harness = createHarness(options);
  const root = typeof options === "string" ? options : options.root ?? process.cwd();
  const ctx = ctxOf(harness.broker);
  configure?.(ctx, harness);
  try {
    await harness.broker.start();
    harness.cap = await harness.broker.issueCapability("p1", root, "build");
    await body(harness, ctx);
  } finally {
    await harness.broker.dispose();
    expect(harness.activeHooks).toBe(0);
  }
}

async function withHarness(
  body: (harness: BrokerHarness, ctx: any) => Promise<void>,
  options: string | HarnessOptions = process.cwd(),
): Promise<void> {
  const harness = createHarness(options);
  const ctx = ctxOf(harness.broker);
  try {
    await body(harness, ctx);
  } finally {
    await harness.broker.dispose();
    expect(harness.activeHooks).toBe(0);
  }
}

function seedResumeChild(harness: BrokerHarness, childID: string, runID: string, extra: { readonly agent?: string; readonly model?: any; readonly metadata?: Record<string, unknown>; readonly state?: Record<string, unknown> } = {}): void {
  harness.sessions.set(childID, makeSubagentChildState({
    id: childID,
    ...(extra.model ? { model: extra.model } : {}),
    metadata: extra.metadata ?? {
      opencodeAgyClientSubagent: { parentSessionID: "p1", agent: extra.agent ?? "explore", runID, ...(extra.model ? { model: `${extra.model.providerID}/${extra.model.id}` } : {}) },
    },
    ...extra.state,
  }));
  harness.seededResumeChildIDs.add(childID);
}

function seedInterruptedRuns(harness: BrokerHarness, broker: SubagentBroker, runs: Array<Record<string, unknown>>, extra: { readonly savedAt?: number; readonly reason?: string } = {}): string {
  const key = interruptedKey(broker);
  harness.store.set(key, { savedAt: extra.savedAt ?? Date.now(), ...(extra.reason ? { reason: extra.reason } : {}), runs: runs.map((run) => makeSubagentRunRecord(run)) });
  return key;
}

async function runParentEventCase(kind: "forked" | "failed" | "deleted" | "archived" | "moved"): Promise<void> {
  await withGatedChildRun({ description: `parent event ${kind}`, prompt: "do work", agent: "explore" }, async ({ harness, childID, run, release }) => {
    const forkID = `forked-${kind}`;
    const event =
      kind === "forked"
        ? { type: "session.forked", data: { sessionID: forkID, parentID: childID } }
        : kind === "failed"
          ? { type: "session.execution.failed", data: { sessionID: "p1" } }
          : { type: `session.${kind}`, data: { sessionID: "p1" } };
    const eventP = harness.broker.handleEvent(event);
    release();
    const [outcome] = await Promise.all([run, eventP]);
    const expectedCode = kind === "forked" ? "CHILD_FORKED" : kind === "failed" ? "PARENT_FAILED" : "REVOKED";
    expect(outcome.errorCode).toBe(expectedCode);
    if (kind === "forked") expect(harness.removedChildIDs.has(forkID)).toBe(true);
    if (kind === "failed") {
      expect(brokerInternals(harness.broker).mcpServer.capabilities.has("p1")).toBe(true);
    } else if (kind === "deleted" || kind === "archived" || kind === "moved") {
      expect(brokerInternals(harness.broker).mcpServer.capabilities.has("p1")).toBe(false);
    }
  });
}

describe("SubagentBroker node tests", () => {
  test("a newly delegated writable child receives the parent session rules", async () => {
    const permissions = [
      { action: "edit", resource: "protected/**", effect: "deny" },
      { action: "subagent", resource: "explore", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
    ];
    await withBrokerHarness(async (harness) => {
      const result = await callSubagentTool(harness, "run", { description: "Check inherited policy", prompt: "Read the README", agent: "general" });
      expect(result.ok).toBe(true);
      const child = [...harness.sessions.values()].find((session) => session.parentID === "p1");
      expect(child?.metadata?.opencodeAgyClientSubagent?.readOnly).toBe(false);
      expect(child?.permissions).toEqual([{ action: "read", resource: "*", effect: "allow" }]);
    }, process.cwd(), (_ctx, harness) => {
      harness.sessions.get("p1")!.permissions = permissions;
    });
  });

  test("continuing a writable child reapplies parent denials before dispatch", async () => {
    await withBrokerHarness(async (harness) => {
      const childID = "writable-child";
      const saved = { action: "read", resource: "docs/**", effect: "allow" };
      const childDeny = { action: "edit", resource: "docs/private/**", effect: "deny" };
      const parentRules = [
        { action: "edit", resource: "protected/**", effect: "deny" },
        { action: "edit", resource: "docs/**", effect: "allow" },
      ];
      seedResumeChild(harness, childID, "previous-run", {
        agent: "general",
        state: { agent: "general", permissions: [saved, childDeny], time: { idle: Date.now() } },
      });
      harness.sessions.get("p1")!.permissions = parentRules;

      for (const description of ["Continue reading", "Check the docs"]) {
        const result = await callSubagentTool(harness, "run", { description, prompt: description, sessionID: childID });
        expect(result).toMatchObject({ ok: true });
        expect(harness.sessions.get(childID)?.permissions).toEqual([{ action: "edit", resource: "docs/**", effect: "allow" }]);
        await waitForCondition(() => !harness.broker.hasActiveRuns("p1"));
      }
      expect(harness.sessionUpdateCalls.filter((input) => input.permissions)).toHaveLength(2);
    });
  });

  test("continuing a subagent clears denies the parent no longer has", async () => {
    await withBrokerHarness(async (harness) => {
      seedResumeChild(harness, "cleared-child", "previous-run", { state: { permissions: [{ action: "read", resource: "docs/**", effect: "deny" }], time: { idle: Date.now() } } });
      const result = await callSubagentTool(harness, "run", { description: "Retry", prompt: "Read the docs", sessionID: "cleared-child" });
      expect(result).toMatchObject({ ok: true });
      expect(harness.sessions.get("cleared-child")?.permissions).toEqual([]);
    });
  });

  test("continuing a subagent applies a newly added ask rule", async () => {
    await withBrokerHarness(async (harness) => {
      const ask = { action: "shell", resource: "*", effect: "ask" };
      seedResumeChild(harness, "ask-child", "previous-run", { agent: "general", state: { agent: "general", time: { idle: Date.now() } } });
      harness.sessions.get("p1")!.permissions = [ask];
      const result = await callSubagentTool(harness, "run", { description: "Retry", prompt: "Run the check", sessionID: "ask-child" });
      expect(result).toMatchObject({ ok: true });
      expect(harness.sessions.get("ask-child")?.permissions).toEqual([ask]);
    });
  });

  test("inherited rules normalize mixed-case effects and drop non-object rules", async () => {
    await withBrokerHarness(async (harness) => {
      const result = await callSubagentTool(harness, "run", { description: "Mixed case", prompt: "Read the README", agent: "general" });
      expect(result.ok).toBe(true);
      const child = [...harness.sessions.values()].find((session) => session.parentID === "p1");
      expect(child?.permissions).toEqual([
        { action: "read", resource: "private/**", effect: "deny" },
        { action: "shell", resource: "*", effect: "ask" },
      ]);
    }, process.cwd(), (_ctx, harness) => {
      harness.sessions.get("p1")!.permissions = [
        null,
        "deny",
        { action: "Edit", resource: "*", effect: "Deny" },
        { action: "read", resource: "private/**", effect: "DENY" },
        { action: "shell", resource: "*", effect: "Ask" },
      ];
    });
  });

  test("continuing without session.update fails only when permissions differ", async () => {
    await withBrokerHarness(async (harness) => {
      seedResumeChild(harness, "no-update-child", "previous-run", { state: { time: { idle: Date.now() } } });
      const unchanged = await callSubagentTool(harness, "run", { description: "Same rules", prompt: "Continue", sessionID: "no-update-child" });
      expect(unchanged).toMatchObject({ ok: true });
      await waitForCondition(() => !harness.broker.hasActiveRuns("p1"));
      const messageCount = harness.sessions.get("no-update-child")!.messages.length;

      harness.sessions.get("p1")!.permissions = [{ action: "read", resource: "*", effect: "deny" }];
      const changed = await callSubagentTool(harness, "run", { description: "New rules", prompt: "Continue", sessionID: "no-update-child" });
      expect(changed).toMatchObject({ ok: false, errorCode: "CHILD_FAILED" });
      expect(harness.sessions.get("no-update-child")!.messages).toHaveLength(messageCount);
      expect(harness.removedChildIDs.has("no-update-child")).toBe(false);
    }, process.cwd(), (ctx) => {
      delete ctx.session.update;
    });
  });

  test("a rejected permission update fails the continuation before dispatch and keeps the child", async () => {
    await withBrokerHarness(async (harness) => {
      seedResumeChild(harness, "rejected-child", "previous-run", { state: { time: { idle: Date.now() } } });
      harness.sessions.get("p1")!.permissions = [{ action: "read", resource: "*", effect: "deny" }];
      const result = await callSubagentTool(harness, "run", { description: "Retry", prompt: "Continue", sessionID: "rejected-child" });
      expect(result).toMatchObject({ ok: false, errorCode: "CHILD_FAILED" });
      expect(harness.sessions.get("rejected-child")!.messages).toHaveLength(0);
      expect(harness.removedChildIDs.has("rejected-child")).toBe(false);
      expect(harness.broker.hasActiveRuns("p1")).toBe(false);
    }, process.cwd(), (ctx) => {
      ctx.session.update = async () => {
        throw new Error("update rejected");
      };
    });
  });

  test("a rejected permission update on resume keeps reload cancellation suppression", async () => {
    await withBrokerHarness(async (harness) => {
      seedResumeChild(harness, "resume-rejected", "resume-rejected-run");
      harness.sessions.get("p1")!.permissions = [{ action: "read", resource: "*", effect: "deny" }];
      seedInterruptedRuns(harness, harness.broker, [{ runID: "resume-rejected-run", childSessionID: "resume-rejected", description: "resumed task" }]);
      await harness.broker.restoreInterruptedRuns();
      expect(harness.promptedSeededChildIDs.has("resume-rejected")).toBe(false);
      expect(harness.removedChildIDs.has("resume-rejected")).toBe(false);
      expect(harness.broker.shouldSuppressCancelledNotice("resume-rejected")).toBe(true);
      expect(harness.broker.hasActiveRuns("p1")).toBe(false);
    }, process.cwd(), (ctx) => {
      ctx.session.update = async () => {
        throw new Error("update rejected");
      };
    });
  });

  const shellDeny = { action: "shell", resource: "*", effect: "deny" };
  const shellAllow = { action: "shell", resource: "*", effect: "allow" };
  const adoptedCases = [
    { name: "busy", agent: "general", busy: true, record: {} },
    { name: "awaiting-background", agent: "general", busy: false, record: { awaitingBackground: true, priorAssistantCount: 0, backgroundJobs: [["shell:sh_1", { kind: "shell", label: "sleep", shellID: "sh_1" }]] } },
  ] as const;

  const seedAdoptedChild = (harness: BrokerHarness, item: (typeof adoptedCases)[number]): string => {
    const childID = `adopted-${item.name}`;
    const now = Date.now();
    seedResumeChild(harness, childID, `${childID}-run`, {
      agent: item.agent,
      state: { agent: item.agent, permissions: [shellAllow], time: item.busy ? { busy: now } : { idle: now - 1_000 }, inFlightPrompts: item.busy ? 1 : 0 },
    });
    seedInterruptedRuns(harness, harness.broker, [{ runID: `${childID}-run`, childSessionID: childID, agent: item.agent, readOnly: false, description: "adopted task", ...item.record }], { reason: "reload" });
    return childID;
  };

  for (const item of adoptedCases) {
    test(`restoreInterruptedRuns applies current parent rules to an adopted ${item.name} child`, async () => {
      await withBrokerHarness(async (harness) => {
        const childID = seedAdoptedChild(harness, item);
        harness.sessions.get("p1")!.permissions = [shellDeny, { action: "edit", resource: "*", effect: "deny" }, { action: "subagent", resource: "*", effect: "deny" }];
        await harness.broker.restoreInterruptedRuns();
        expect(harness.sessions.get(childID)!.permissions).toEqual([shellDeny]);
        expect(harness.broker.hasActiveRuns("p1")).toBe(true);
        expect(harness.sessions.get(childID)!.outcome).toBeUndefined();
        expect(harness.promptedSeededChildIDs.has(childID)).toBe(false);
      });
    });

    for (const failure of ["update", "parent read"] as const) {
      test(`restoreInterruptedRuns stops an adopted ${item.name} child when the ${failure} fails`, async () => {
        await withBrokerHarness(async (harness, ctx) => {
          const childID = seedAdoptedChild(harness, item);
          harness.sessions.get("p1")!.permissions = [shellDeny];
          if (failure === "update") ctx.session.update = async () => { throw new Error("update rejected"); };
          else {
            const originalGet = ctx.session.get;
            let parentReads = 0;
            ctx.session.get = async (input: { readonly sessionID: string }) => {
              if (input.sessionID === "p1" && ++parentReads > 1) throw new Error("parent unavailable");
              return originalGet(input);
            };
          }
          const interrupted: string[] = [];
          const originalInterrupt = ctx.session.interrupt;
          ctx.session.interrupt = async (input: { readonly sessionID: string }) => {
            interrupted.push(input.sessionID);
            harness.sessions.get(input.sessionID)!.inFlightPrompts = 0;
            await harness.broker.handleEvent({ type: "session.execution.interrupted", data: { sessionID: input.sessionID } });
            return originalInterrupt(input);
          };
          await harness.broker.restoreInterruptedRuns();
          expect(interrupted).toEqual([childID]);
          expect(harness.broker.hasActiveRuns("p1")).toBe(false);
          expect(harness.removedChildIDs.has(childID)).toBe(false);
          expect(harness.promptedSeededChildIDs.has(childID)).toBe(false);
          expect(harness.broker.shouldSuppressCancelledNotice(childID)).toBe(true);
          await waitForCondition(() => brokerInternals(harness.broker).completedRuns.has(childID));
          expect(brokerInternals(harness.broker).completedRuns.get(childID)?.status).toBe("failed");
        });
      });
    }
  }

  test("restoreInterruptedRuns applies a parent deny added while an earlier child is awaited", async () => {
    await withBrokerHarness(async (harness, ctx) => {
      for (const id of ["stale-first", "stale-second"]) seedResumeChild(harness, id, `${id}-run`, { state: { permissions: [shellAllow] } });
      harness.sessions.get("p1")!.permissions = [shellAllow];
      seedInterruptedRuns(harness, harness.broker, ["stale-first", "stale-second"].map((id) => ({ runID: `${id}-run`, childSessionID: id, description: id })));
      const originalWait = ctx.session.wait;
      ctx.session.wait = async (input: { readonly sessionID: string }) => {
        // Replace the parent instead of mutating it, so snapshots taken earlier keep the old rules.
        if (input.sessionID === "stale-first") harness.sessions.set("p1", { ...harness.sessions.get("p1"), permissions: [shellDeny] });
        return originalWait(input);
      };
      await harness.broker.restoreInterruptedRuns();
      for (const id of ["stale-first", "stale-second"]) {
        expect(harness.sessions.get(id)!.permissions).toEqual([shellDeny]);
        expect(harness.promptedSeededChildIDs.has(id)).toBe(true);
      }
    });
  });

  test("reconcileActiveRuns applies current parent rules when listed children omit permissions", async () => {
    await withBrokerHarness(async (harness, ctx) => {
      const childID = seedAdoptedChild(harness, adoptedCases[0]);
      const { permissions: _omitted, ...listed } = harness.sessions.get(childID)!;
      ctx.session.list = async () => ({ data: [listed] });
      await harness.broker.reconcileActiveRuns("p1");
      expect(harness.broker.hasActiveRuns("p1")).toBe(true);
      expect(harness.sessions.get(childID)!.permissions).toEqual([]);
    });
  });

  test("reconcileActiveRuns updates a listed child when get fails and parent rules derive to empty", async () => {
    await withBrokerHarness(async (harness, ctx) => {
      const childID = seedAdoptedChild(harness, adoptedCases[0]);
      const { permissions: _omitted, ...listed } = harness.sessions.get(childID)!;
      harness.sessions.get("p1")!.permissions = [{ action: "edit", resource: "*", effect: "deny" }];
      const originalGet = ctx.session.get;
      ctx.session.get = async (input: { readonly sessionID: string }) => {
        if (input.sessionID === childID) throw new Error("child unavailable");
        return originalGet(input);
      };
      ctx.session.list = async () => ({ data: [listed] });
      await harness.broker.reconcileActiveRuns("p1");
      expect(harness.broker.hasActiveRuns("p1")).toBe(true);
      expect(harness.sessions.get(childID)!.permissions).toEqual([]);
      expect(harness.sessionUpdateCalls).toEqual([{ sessionID: childID, permissions: [] }]);
    });
  });

  test("cancels an active child run with AGENT_DRIFT on session.agent.selected drift", async () => {
    await withGatedChildRun({ description: "drift event task", prompt: "do work", agent: "explore" }, async ({ harness, childID, run, release }) => {
      const child = harness.sessions.get(childID) as ChildState | undefined;
      expect(child).toBeDefined();
      child!.agent = "general";
      const eventP = harness.broker.handleEvent({ type: "session.agent.selected", data: { sessionID: childID, agent: "general" } });
      release();
      const [outcome] = await Promise.all([run, eventP]);
      expect(outcome.errorCode).toBe("AGENT_DRIFT");
      expect(harness.sessions.get(childID)?.outcome).toBe("interrupted");
    });
  });

  test("asks OpenCode for the native subagent action with the target agent as resource", async () => {
    await withBrokerHarness(async (harness, ctx) => {
      const requests: any[] = [];
      // Stands in for an agent rule such as `opencode_*` deny.
      ctx.permission.assert = async (request: any) => {
        requests.push(request);
        if (String(request.action).startsWith("opencode_")) throw new Error(`Permission denied: ${request.action}`);
      };
      const outcome = await callSubagentTool(harness, "run", { description: "native action", prompt: "inspect", agent: "explore" });
      expect(outcome.ok).toBe(true);
      expect(requests).toHaveLength(1);
      expect(requests[0].action).toBe("subagent");
      expect(requests[0].resources).toEqual(["explore"]);
      expect(requests[0].save).toEqual(["explore"]);
      expect(typeof requests[0].metadata?.runID).toBe("string");
    });
  });

  test("evaluatePermission leaves native subagent requests and OpenCode decisions untouched", async () => {
    await withGatedChildRun({ description: "scope probe", prompt: "do work", agent: "explore" }, async ({ harness, run, release }) => {
      const evaluate = harness.hookRefs.evaluate!;
      const [runID, active] = [...brokerInternals(harness.broker).runs.entries()][0] as [string, any];
      for (const metadata of [undefined, { runID: "not-a-broker-run" }]) {
        for (const effect of ["ask", "allow"]) {
          const native: any = { sessionID: "p1", action: "subagent", resources: ["general"], metadata, effect };
          await evaluate(native);
          expect(native.effect).toBe(effect);
          expect(native.message).toBeUndefined();
        }
      }
      const otherSession: any = { sessionID: "p2", action: "subagent", metadata: { runID }, effect: "ask" };
      await evaluate(otherSession);
      expect(otherSession.message).toBeUndefined();

      active.askedUserForApproval = false;
      const allowed: any = { sessionID: "p1", action: "subagent", metadata: { runID }, effect: "allow" };
      await evaluate(allowed);
      expect(allowed.effect).toBe("allow");
      expect(active.askedUserForApproval).toBe(false);

      const autoAllowedRun: any = { ...active, autoAllowedByParentAgent: true };
      brokerInternals(harness.broker).runs.set(runID, autoAllowedRun);
      const asked: any = { sessionID: "p1", action: "subagent", metadata: { runID }, effect: "ask" };
      await evaluate(asked);
      expect(asked.effect).toBe("ask");
      expect(autoAllowedRun.askedUserForApproval).toBe(true);
      brokerInternals(harness.broker).runs.set(runID, active);

      release();
      expect((await run).ok).toBe(true);
    });
  });

  const legacy = (effect: string, resource = "*", action = "opencode_agy_client.subagent") => ({ action, resource, effect });
  const legacyCases = [
    { name: "an agent deny", agent: [legacy("deny")], session: [], blocked: true },
    { name: "an agent deny with a session allow", agent: [legacy("deny")], session: [legacy("allow")], blocked: true },
    { name: "an agent deny with a session ask", agent: [legacy("deny")], session: [legacy("ask")], blocked: true },
    { name: "a session deny", agent: [], session: [legacy("deny")], blocked: true },
    { name: "a wildcard action deny", agent: [legacy("deny", "*", "opencode_*")], session: [], blocked: false },
  ];
  for (const item of legacyCases) {
    test(`${item.blocked ? "blocks" : "does not block"} a launch on ${item.name} under the old permission name`, async () => {
      const harness = createHarness({
        agents: [
          { id: "build", mode: "primary", permissions: item.agent },
          { id: "explore", mode: "subagent", model: { providerID: "openai", id: "gpt-5.4" }, permissions: [] },
        ],
      });
      try {
        harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
        harness.sessions.get("p1")!.permissions = item.session;
        let asserted = 0;
        ctxOf(harness.broker).permission.assert = async () => { asserted += 1; };
        const outcome = await callSubagentTool(harness, "run", { description: "legacy rule", prompt: "inspect", agent: "explore" });
        expect(outcome.ok).toBe(!item.blocked);
        if (item.blocked) expect(outcome.errorCode).toBe("APPROVAL_DENIED");
        expect(asserted).toBe(item.blocked ? 0 : 1);
      } finally {
        await harness.broker.dispose();
      }
    });
  }

  test("fails closed when the agent catalog becomes unavailable before launch", async () => {
    await withBrokerHarness(async (harness, ctx) => {
      const reconcile = harness.broker.reconcileActiveRuns.bind(harness.broker);
      spyOn(harness.broker, "reconcileActiveRuns").mockImplementationOnce(async (parentSessionID) => {
        await reconcile(parentSessionID);
        ctx.agent.list = async () => { throw new Error("transient agent registry outage"); };
        await harness.broker.handleEvent({ type: "agent.updated" });
      });
      const assertPermission = spyOn(ctx.permission, "assert");
      const createChild = spyOn(ctx.session, "create");

      const result = await callSubagentRaw(brokerInternals(harness.broker), harness.cap, "run", {
        description: "catalog lookup failure", prompt: "inspect", agent: "explore",
      }, { id: ++harness.nextRpcId });

      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text)).toEqual({
        error: { code: "APPROVAL_DENIED", message: "Unable to verify subagent permissions" },
      });
      expect(assertPermission).not.toHaveBeenCalled();
      expect(createChild).not.toHaveBeenCalled();
    });
  });

  test("registered hook callbacks enforce child restrictions and workspace rules", async () => {
    await withGatedChildRun({ description: "hook probe task", prompt: "do work", agent: "explore" }, async ({ harness, childID, run, release }) => {
      const evaluate = harness.hookRefs.evaluate;
      const prepareContext = harness.hookRefs.context;
      const beforeTool = harness.hookRefs.beforeTool;
      expect(typeof evaluate).toBe("function");
      expect(typeof prepareContext).toBe("function");
      expect(typeof beforeTool).toBe("function");

      const childSubagentEvent: any = { sessionID: childID, action: "subagent", effect: "allow" };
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

      const runID = [...brokerInternals(harness.broker).runs.keys()][0];
      const parentSubagentEvent: any = { sessionID: "p1", action: "subagent", metadata: { runID, description: "probe" }, effect: "ask" };
      await evaluate!(parentSubagentEvent);
      expect(parentSubagentEvent.effect).toBe("ask");
      expect(String(parentSubagentEvent.message ?? "")).toMatch(/Approve one OpenCode subagent/);
      expect(String(parentSubagentEvent.message ?? "")).toContain("probe");

      const contextEvent: any = {
        sessionID: childID,
        tools: { read: {}, edit: {}, write: {}, shell: {}, glob: {}, "mcp_opencode-subagent_run": {}, "mcp_opencode-worktree_worktree_create": {} },
      };
      prepareContext!(contextEvent);
      expect(Object.keys(contextEvent.tools).sort()).toEqual(["glob", "read", "shell"]);

      await expect(beforeTool!({ sessionID: childID, tool: "edit", args: {} })).rejects.toThrow(/blocked for read-only OpenCode subagent sessions/);
      await expect(beforeTool!({ sessionID: childID, tool: "mcp_custom", info: { options: { namespace: "opencode-subagent" } } })).rejects.toThrow(/blocked by subagent safety policy/);
      await expect(beforeTool!({ sessionID: childID, tool: "shell", args: { command: "agy status" } })).rejects.toThrow(/cannot invoke agy/);
      await expect(beforeTool!({ sessionID: childID, tool: "shell", args: { command: "cat .env" } })).rejects.toThrow(/credential or secret paths/);
      await expect(beforeTool!({ sessionID: childID, tool: "read", args: { path: ".env" } })).rejects.toThrow(/credential or secret paths/);
      await expect(beforeTool!({ sessionID: childID, tool: "read", args: { path: "README.md" } })).resolves.toBeUndefined();
      await expect(beforeTool!({ sessionID: "p1", tool: "edit", args: { path: ".env" } })).resolves.toBeUndefined();

      release();
      expect((await run).ok).toBe(true);
    });
  });

  test("child hooks block flattened opencode_worktree tools for writable and read-only children", async () => {
    for (const agent of ["general", "explore"] as const) {
      await withGatedChildRun({ description: `worktree guard ${agent}`, prompt: "do work", agent }, async ({ harness, childID, run, release }) => {
        const evaluate = harness.hookRefs.evaluate;
        const prepareContext = harness.hookRefs.context;
        const beforeTool = harness.hookRefs.beforeTool;
        expect(typeof evaluate).toBe("function");
        expect(typeof prepareContext).toBe("function");
        expect(typeof beforeTool).toBe("function");

        const contextEvent: any = { sessionID: childID, tools: { read: {}, opencode_worktree_remove: {}, "antigravity.opencode_worktree_remove": {} } };
        prepareContext!(contextEvent);
        expect(Object.keys(contextEvent.tools)).toEqual(["read"]);

        for (const tool of ["opencode_worktree_remove", "antigravity.opencode_worktree_remove"]) {
          await expect(beforeTool!({ sessionID: childID, tool, args: {} })).rejects.toThrow(/blocked by subagent safety policy/);
          const permEvent: any = { sessionID: childID, action: tool, resources: [], effect: undefined };
          await evaluate!(permEvent);
          expect(permEvent.effect).toBe("deny");
        }
        release();
        expect((await run).ok).toBe(true);
      });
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
      const roundOne = await callSubagentTool(harness, "run", { description: "round one task", prompt: "first prompt", agent: "explore" });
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
      roundTwo = callSubagentTool(harness, "run", { description: "round two task", prompt: "second prompt", sessionID: childID });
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

  test("restoreInterruptedRuns resumes a persisted compatible child run with current parent denials", async () => {
    await withBrokerHarness(async (harness) => {
      const childSessionID = "resume-positive";
      seedResumeChild(harness, childSessionID, "resume-positive-run");
      const denial = { action: "edit", resource: "protected/**", effect: "deny" };
      harness.sessions.get("p1")!.permissions = [denial];
      const storageKey = seedInterruptedRuns(harness, harness.broker, [{ runID: "resume-positive-run", childSessionID, description: "resumed task" }]);
      await harness.broker.restoreInterruptedRuns();
      await yieldTick();
      await yieldTick();
      await waitForCondition(() => !harness.broker.hasActiveRuns("p1"));
      expect(harness.promptedSeededChildIDs.has(childSessionID)).toBe(true);
      expect(harness.driftedChildPrompted).toBe(false);
      expect(harness.store.has(storageKey)).toBe(false);
      const child = harness.sessions.get(childSessionID) as ChildState | undefined;
      expect(child).toBeDefined();
      expect(child!.permissions).toEqual([denial]);
      expect(Array.isArray(child!.messages)).toBe(true);
      expect(child!.messages.some((message: any) => message?.type === "assistant")).toBe(true);
    });
  });

  test("model variant change from an unvaried expected model triggers MODEL_DRIFT", async () => {
    await withGatedChildRun({ description: "variant drift task", prompt: "do work", agent: "explore" }, async ({ harness, childID, run, release }) => {
      const eventP = harness.broker.handleEvent({ type: "session.model.selected", data: { sessionID: childID, model: { providerID: "openai", id: "gpt-5.4", variant: "high" } } });
      release();
      const [outcome] = await Promise.all([run, eventP]);
      expect(outcome.errorCode).toBe("MODEL_DRIFT");
    });
  });

  test("child delete, fork, move, and revert events classify finished runs as cancelled", async () => {
    for (const kind of ["deleted", "forked", "moved", "reverted"] as const) {
      await withGatedChildRun({ description: `child ${kind} task`, prompt: "do work", agent: "explore" }, async ({ harness, childID, run, release }) => {
        release();
        expect((await run).ok).toBe(true);
        const event =
          kind === "deleted"
            ? { type: "session.deleted", data: { sessionID: childID } }
            : kind === "forked"
              ? { type: "session.forked", data: { sessionID: `forked-${childID}`, parentID: childID } }
              : kind === "moved"
                ? { type: "session.moved", data: { sessionID: childID } }
                : { type: "session.revert.committed", data: { sessionID: childID } };
        await harness.broker.handleEvent(event);
        await waitForCondition(() => Boolean(brokerInternals(harness.broker).completedRuns.get(childID)));
        expect(brokerInternals(harness.broker).completedRuns.get(childID)?.status).toBe("cancelled");
      });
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
    const ctx = makeBrokerContext(harness);
    ctx.session.synthetic = async () => {
      throw new Error("resume delivery failed");
    };
    const broker = new SubagentBroker(ctx, process.cwd());
    try {
      const childSessionID = "resume-error";
      seedResumeChild(harness, childSessionID, "resume-error-run");
      seedInterruptedRuns(harness, broker, [{ runID: "resume-error-run", childSessionID, description: "resumed task" }]);
      await broker.restoreInterruptedRuns();
      expect(brokerInternals(broker).reloadCancelledChildren.has(childSessionID)).toBe(false);
      expect(broker.shouldSuppressCancelledNotice(childSessionID)).toBe(false);
      expect(broker.hasActiveRuns("p1")).toBe(false);
    } finally {
      await broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("buildMcpServer returns undefined when the broker disposes before capability issuance", async () => {
    await withHarness(async (harness) => {
      await harness.broker.start();
      const originalStart = harness.broker.start.bind(harness.broker);
      brokerInternals(harness.broker).start = async () => {
        await originalStart();
        await harness.broker.dispose();
      };
      const server = await harness.broker.buildMcpServer("p1", process.cwd(), "build");
      expect(server).toBeUndefined();
      expect(harness.broker.isEnabled).toBe(false);
    });
  });

  test("beforeTool blocks workspace symlinks resolving into .git", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-subagent-gitdir-"));
    try {
      const gitDir = path.join(root, ".git");
      fs.mkdirSync(gitDir, { recursive: true });
      fs.writeFileSync(path.join(gitDir, "config"), "[core]\n", "utf8");
      fs.symlinkSync(gitDir, path.join(root, "gitlink"), "junction");
      const harness = createHarness(root);
      await withGatedChildRun({ description: "git link task", prompt: "do work", agent: "explore" }, async ({ harness, childID, run, release }) => {
        const beforeTool = harness.hookRefs.beforeTool;
        expect(typeof beforeTool).toBe("function");
        await expect(beforeTool!({ sessionID: childID, tool: "read", args: { path: "gitlink/config" } })).rejects.toThrow(/credential or secret paths/);
        release();
        expect((await run).ok).toBe(true);
      }, { harness, capRoot: root });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("waitForChild surfaces the last assistant error from child context on failed outcome", async () => {
    await withHarness(async (harness) => {
      const childID = "failed-child";
      harness.sessions.set(childID, {
        id: childID, parentID: "p1", agent: "explore", model: { providerID: "openai", id: "gpt-5.4" }, location: { directory: process.cwd() },
        metadata: {}, permissions: [], inFlightPrompts: 0, waiters: [], outcome: "failed",
        messages: [{ type: "assistant", error: { message: "earlier failure" } }, { type: "assistant", error: { message: "assistant failure detail" } }],
      });
      const run = { agent: "explore", model: { providerID: "openai", id: "gpt-5.4" }, controller: new AbortController() };
      await expect(brokerInternals(harness.broker).waitForChild(run, childID, 0)).rejects.toThrow("assistant failure detail");
    });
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
    await withHarness(async (harness, ctx) => {
      const childID = "poll-child";
      let getCalls = 0;
      let contextCalls = 0;
      let stamp = 1000;
      let messages: any[] = [{ type: "assistant", finish: "tool-calls", content: [{ type: "text", text: "partial" }] }];
      harness.sessions.set(childID, {
        id: childID, parentID: "p1", agent: "explore", model: { providerID: "openai", id: "gpt-5.4" }, location: { directory: process.cwd() }, metadata: {}, permissions: [], time: { updated: stamp },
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
      ctx.session.context = async () => { contextCalls += 1; return messages; };
      const run: any = { agent: "explore", model: { providerID: "openai", id: "gpt-5.4" }, controller: new AbortController(), backgroundJobs: new Map(), activeJobs: new Map(), persistentShellIds: new Set(), awaitingBackground: false };
      const text = await brokerInternals(harness.broker).waitForChild(run, childID, 0);
      expect(text).toBe("done-text");
      expect(getCalls).toBe(4);
      expect(contextCalls).toBe(2);
    });
  });

  test("completeBackgroundRun marks whitespace-only and ANSI/control-only output as failed and visible or secret-only output as completed", async () => {
    await withHarness(async (harness) => {
      const broker = brokerInternals(harness.broker);
      const cases: ReadonlyArray<{ readonly name: string; readonly text: string; readonly expectedStatus: string; readonly expectedSucceeded: boolean }> = [
        { name: "whitespace", text: "  \n\t\r\n  ", expectedStatus: "failed", expectedSucceeded: false },
        { name: "ansi-control", text: "\u001b[31m\u0000\u0007\u001b]title\u0007\u001b[0m \u001f\u007f", expectedStatus: "failed", expectedSucceeded: false },
        { name: "visible", text: "visible result", expectedStatus: "completed", expectedSucceeded: true },
        { name: "secret-only", text: "secret-token-value", expectedStatus: "completed", expectedSucceeded: true },
      ];
      for (const item of cases) {
        const childID = `empty-check-${item.name}`;
        broker.waitForChild = async () => item.text;
        const run: any = makeSubagentRunRecord({ runID: `empty-check-run-${item.name}`, parentAgent: "build", description: "empty check task", autoAllowedByParentAgent: false, controller: new AbortController(), backgroundJobs: new Map(), activeJobs: new Map(), persistentShellIds: new Set(), awaitingBackground: false, detached: false, succeeded: false, childSettled: true, childSessionID: childID });
        await broker.completeBackgroundRun(run, childID, 0, "secret-token-value");
        expect(run.succeeded).toBe(item.expectedSucceeded);
        expect(broker.completedRuns.get(childID)?.status).toBe(item.expectedStatus);
      }
      const outward = broker.formatMcpErrorResult("EMPTY_RESPONSE", "failed with secret-token-value inside", "secret-token-value");
      const outwardText = (outward.content as Array<{ text?: string }>).map((part) => part.text ?? "").join("\n");
      expect(outwardText).not.toContain("secret-token-value");
      expect(outwardText).toContain("[REDACTED]");
    });
  });

  test("beforeTool blocks read-only permission options and wildcard secret globs", async () => {
    await withGatedChildRun({ description: "readonly guard task", prompt: "do work", agent: "explore" }, async ({ harness, childID, run, release }) => {
      const beforeTool = harness.hookRefs.beforeTool;
      expect(typeof beforeTool).toBe("function");
      await expect(beforeTool!({ sessionID: childID, tool: "custom_tool", info: { options: { permission: "edit" } }, args: {} })).rejects.toThrow(/blocked for read-only OpenCode subagent sessions/);
      await expect(beforeTool!({ sessionID: childID, tool: "custom_tool", info: { options: { permission: "write" } }, args: {} })).rejects.toThrow(/blocked for read-only OpenCode subagent sessions/);
      for (const command of ["cat *.env", "cat foo/*.env", "cat *credentials*", "cat *id_rsa*", "cat .git*"]) {
        await expect(beforeTool!({ sessionID: childID, tool: "shell", args: { command } })).rejects.toThrow(/credential or secret paths/);
      }
      release();
      expect((await run).ok).toBe(true);
    });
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
    await withHarness(async (harness) => {
      const ctx = makeBrokerContext(harness);
      const originalCreate = ctx.session.create.bind(ctx.session);
      const broker = new SubagentBroker(ctx, process.cwd());
      let createdID = "";
      ctx.session.create = async (input: any) => { const child = await originalCreate(input); createdID = child.id; await broker.dispose(); return child; };
      harness.broker = broker;
      try {
        await broker.start();
        harness.cap = await broker.issueCapability("p1", process.cwd(), "build");
        const outcome = await callSubagentTool(harness, "run", { description: "dispose race", prompt: "do work", agent: "explore" });
        expect(outcome.ok).toBe(false);
        expect(outcome.errorCode).toBe("DISPOSED");
        expect(createdID).not.toBe("");
        expect(harness.removedChildIDs.has(createdID)).toBe(true);
        expect(harness.sessions.has(createdID)).toBe(false);
      } finally {
        await broker.dispose();
      }
    });
  });

  test("already-aborted HTTP signal cancels the run with SHIM_DISCONNECTED", async () => {
    await withBrokerHarness(async (harness) => {
      const controller = new AbortController();
      controller.abort();
      const result = (await brokerInternals(harness.broker).handleMcpRpc(
        harness.cap,
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "run", arguments: { description: "aborted signal", prompt: "do work", agent: "explore" } } },
        controller.signal,
      )) as { isError?: boolean; content?: Array<{ text?: string }> };
      expect(result.isError).toBe(true);
      const error = JSON.parse(result.content?.[0]?.text ?? "{}").error;
      expect(error.code).toBe("SHIM_DISCONNECTED");
      expect([...harness.sessions.keys()].filter((id) => id !== "p1")).toEqual([]);
    });
  });

  test("transient startup failure leaves the broker retryable", async () => {
    const harness = createHarness();
    const ctx = makeBrokerContext(harness);
    const originalToolHook = ctx.tool.hook;
    let failOnce = true;
    ctx.tool.hook = async (...args: any[]) => {
      if (failOnce) { failOnce = false; throw new Error("hook registration failed"); }
      return originalToolHook(...args);
    };
    const broker = new SubagentBroker(ctx, process.cwd());
    try {
      await expect(broker.start()).rejects.toThrow("hook registration failed");
      expect(brokerInternals(broker).mcpServer.disposed).toBe(false);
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
    await withHarness(async (harness, ctx) => {
      const broker = harness.broker;
      const storageKey = interruptedKey(broker);
      const record = { savedAt: Date.now(), runs: [makeSubagentRunRecord({ runID: "read-fail-run", childSessionID: "read-fail-child", description: "task" })] };
      harness.store.set(storageKey, record);
      const originalGet = ctx.storage.get;
      let failed = false;
      ctx.storage.get = async (key: string) => {
        if (key === storageKey && !failed) { failed = true; throw new Error("transient storage read failure"); }
        return originalGet(key);
      };
      let removeCalls = 0;
      const originalRemove = ctx.storage.remove;
      ctx.storage.remove = async (key: string) => { removeCalls += 1; return originalRemove(key); };
      await broker.restoreInterruptedRuns();
      expect(failed).toBe(true);
      expect(removeCalls).toBe(0);
      expect(harness.store.get(storageKey)).toEqual(record);
      expect(broker.hasActiveRuns("p1")).toBe(false);
    });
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
      await withHarness(async (harness) => {
        const childSessionID = "resume-rejected";
        seedResumeChild(harness, childSessionID, "resume-rejected-run");
        const record = { savedAt: Date.now(), runs: [makeSubagentRunRecord({ runID: "resume-rejected-run", childSessionID, description: "resumed task" })] };
        item.mutate(harness.sessions.get("p1"), record.runs[0]);
        const storageKey = interruptedKey(harness.broker);
        harness.store.set(storageKey, record);
        await harness.broker.restoreInterruptedRuns();
        expect(harness.promptedSeededChildIDs.has(childSessionID)).toBe(false);
        expect(harness.broker.hasActiveRuns("p1")).toBe(false);
        expect(harness.store.has(storageKey)).toBe(false);
      });
    }
  });

  test("beforeTool blocks opencode.session namespace tools and dot-prefixed names", async () => {
    await withGatedChildRun({ description: "session guard task", prompt: "do work", agent: "explore" }, async ({ harness, childID, run, release }) => {
      const beforeTool = harness.hookRefs.beforeTool;
      expect(typeof beforeTool).toBe("function");
      await expect(beforeTool!({ sessionID: childID, tool: "mcp_custom", info: { options: { namespace: "opencode.session" } }, args: {} })).rejects.toThrow(/blocked by subagent safety policy/);
      await expect(beforeTool!({ sessionID: childID, tool: "opencode.session.create", args: {} })).rejects.toThrow(/blocked by subagent safety policy/);
      await expect(beforeTool!({ sessionID: childID, tool: "opencode.session.prompt", args: {} })).rejects.toThrow(/blocked by subagent safety policy/);
      release();
      expect((await run).ok).toBe(true);
    });
  });

  test("MCP initialize instructions clarify Antigravity restart notices apply only to native subagents", async () => {
    await withBrokerHarness(async (harness) => {
      const result = (await brokerInternals(harness.broker).handleMcpRpc(
        harness.cap,
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
        new AbortController().signal,
      )) as { instructions?: string };
      expect(result.instructions).toContain("Antigravity server-restart notices apply only to Antigravity native subagents");
      expect(result.instructions).toContain("auto-resume across plugin reloads");
      expect(result.instructions).toContain("do not launch duplicate runs");
    });
  });

  test("listActiveRuns exposes hydrated reload runs before restore and the handed-off run without duplicates", async () => {
    const childSessionID = "resume-visible-child";
    await withBrokerHarness(async (harness) => {
      await harness.broker.hydrateReloadCancelledChildren();
      expect(harness.broker.listActiveRuns("p1")).toEqual([{ sessionID: childSessionID, agent: "explore", description: "visible resumed task" }]);
      expect(harness.broker.listActiveRuns("other-parent")).toEqual([]);
      await harness.broker.restoreInterruptedRuns();
      expect(harness.broker.listActiveRuns("p1").map((r) => r.sessionID)).toEqual([childSessionID]);
      expect(harness.promptedSeededChildIDs.has(childSessionID)).toBe(true);
      await waitForCondition(() => !harness.broker.hasActiveRuns("p1"));
      expect(harness.broker.hasActiveRuns("p1")).toBe(false);
      expect(harness.broker.listActiveRuns("p1")).toEqual([]);
    }, process.cwd(), (_ctx, harness) => {
      seedResumeChild(harness, childSessionID, "resume-visible-run");
      seedInterruptedRuns(harness, harness.broker, [{ runID: "resume-visible-run", childSessionID, description: "visible resumed task" }]);
    });
  });

  test("listActiveRuns clears pending reload runs on resume failure, skipped restore, and dispose", async () => {
    {
      const childSessionID = "resume-fail-visible";
      await withHarness(async (harness, ctx) => {
        ctx.session.synthetic = async () => {
          throw new Error("resume delivery failed");
        };
        const broker = harness.broker;
        seedResumeChild(harness, childSessionID, "resume-fail-visible-run");
        seedInterruptedRuns(harness, broker, [{ runID: "resume-fail-visible-run", childSessionID, description: "failing resumed task" }]);
        await broker.start();
        await broker.hydrateReloadCancelledChildren();
        expect(broker.listActiveRuns("p1").map((r) => r.sessionID)).toEqual([childSessionID]);
        await broker.restoreInterruptedRuns();
        expect(broker.listActiveRuns("p1")).toEqual([]);
        expect(broker.hasActiveRuns("p1")).toBe(false);
      });
    }
    {
      const childSessionID = "resume-skip-visible";
      await withBrokerHarness(async (harness) => {
        const storageKey = interruptedKey(harness.broker);
        await harness.broker.hydrateReloadCancelledChildren();
        expect(harness.broker.listActiveRuns("p1").map((r) => r.sessionID)).toEqual([childSessionID]);
        await harness.broker.restoreInterruptedRuns();
        expect(harness.broker.listActiveRuns("p1")).toEqual([]);
        expect(harness.store.has(storageKey)).toBe(false);
      }, process.cwd(), (_ctx, harness) => {
        seedInterruptedRuns(harness, harness.broker, [{ runID: "resume-skip-visible-run", childSessionID, description: "skipped resumed task" }]);
      });
    }
    {
      const childSessionID = "resume-dispose-visible";
      await withHarness(async (harness) => {
        seedInterruptedRuns(harness, harness.broker, [{ runID: "resume-dispose-visible-run", childSessionID, description: "disposed resumed task" }]);
        await harness.broker.hydrateReloadCancelledChildren();
        expect(harness.broker.listActiveRuns("p1").map((r) => r.sessionID)).toEqual([childSessionID]);
        await harness.broker.dispose();
        expect(harness.broker.listActiveRuns("p1")).toEqual([]);
      });
    }
  });

  test("listActiveRuns retains shutdown-persisted pending runs past the 60-second reload window", async () => {
    await withBrokerHarness(async (harness) => {
      const childSessionID = "shutdown-visible-child";
      brokerInternals(harness.broker).pendingReloadRuns.set(childSessionID, {
        parentSessionID: "p1", sessionID: childSessionID, agent: "explore", description: "shutdown persisted task", savedAt: Date.now() - 120_000,
      });
      expect(harness.broker.listActiveRuns("p1")).toEqual([{ sessionID: childSessionID, agent: "explore", description: "shutdown persisted task" }]);
    });
  });

  test("reconcileActiveRuns attaches a running OpenCode child, preserves readOnly, and delivers completion", async () => {
    const drained: string[] = [];
    const childSessionID = "reconcile-running-child";
    const unownedChildID = "reconcile-unowned-child";
    const outsideChildID = "reconcile-outside-child";
    const child = makeSubagentChildState({
      id: childSessionID, agent: "explore", title: "Reconciled task title",
      metadata: { opencodeAgyClientSubagent: { runID: "reconciled-run", parentSessionID: "p1", agent: "explore", model: "openai/gpt-5.4", description: "reconciled task", readOnly: true, promptHash: "prompt-hash-1" } },
      time: { busy: Date.now() - 1_000 }, inFlightPrompts: 1,
    }) as ChildState;
    const unownedChild = makeSubagentChildState({ id: unownedChildID, agent: "explore", title: "Unowned running child", metadata: {}, time: { busy: Date.now() - 1_000 } });
    const outsideChild = makeSubagentChildState({
      id: outsideChildID, agent: "explore", title: "Out-of-workspace running child", location: { directory: path.resolve(process.cwd(), "..") },
      metadata: { opencodeAgyClientSubagent: { runID: "reconciled-outside-run", parentSessionID: "p1", agent: "explore", model: "openai/gpt-5.4", description: "outside task" } },
      time: { busy: Date.now() - 1_000 },
    });
    let listCalls = 0;
    await withBrokerHarness(async (harness, ctx) => {
      const first = harness.broker.reconcileActiveRuns("p1");
      const second = harness.broker.reconcileActiveRuns("p1");
      await Promise.all([first, second]);
      expect(typeof ctx.session.active).not.toBe("function");
      expect(listCalls).toBe(1);
      expect(harness.broker.hasActiveRuns("p1")).toBe(true);
      expect(harness.broker.listActiveRuns("p1")).toEqual([{ sessionID: childSessionID, agent: "explore", description: "reconciled task" }]);
      expect(harness.broker.isChildSession(unownedChildID)).toBe(false);
      expect(harness.broker.isChildSession(outsideChildID)).toBe(false);
      expect(harness.broker.isReadOnlyChildSession(childSessionID)).toBe(true);
      const run = brokerInternals(harness.broker).childRuns.get(childSessionID);
      expect(run.promptDispatched).toBe(true);
      expect(run.promptHash).toBe("prompt-hash-1");
      expect(run.readOnly).toBe(true);
      await harness.broker.reconcileActiveRuns("p1");
      expect(harness.broker.listActiveRuns("p1")).toHaveLength(1);
      child.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "reconciled done" }] });
      child.inFlightPrompts = 0;
      flushWaiters(child);
      await waitForCondition(() => !harness.broker.hasActiveRuns("p1"));
      expect(harness.broker.hasActiveRuns("p1")).toBe(false);
      expect(drained).toEqual(["p1"]);
      expect(brokerInternals(harness.broker).completedRuns.get(childSessionID)?.status).toBe("completed");
    }, { onParentRunsDrained: (parentSessionID) => drained.push(parentSessionID) }, (ctx, harness) => {
      harness.sessions.set(childSessionID, child);
      expect(typeof ctx.session.active).not.toBe("function");
      ctx.session.list = async (input: any) => {
        listCalls += 1;
        expect(input).toEqual({ parentID: "p1", archived: false, limit: 50 });
        return { data: [child, unownedChild, outsideChild] };
      };
    });
  });

  test("duplicate-launch guard blocks duplicates, allows distinct parallel runs, and allows relaunch after cancel", async () => {
    for (const item of [
      { firstDesc: "  Check   Logs  ", firstPrompt: "first prompt", dupDesc: "check logs", dupPrompt: "different prompt" },
      { firstDesc: "task one", firstPrompt: " identical prompt ", dupDesc: "task two", dupPrompt: "identical prompt" },
    ] as const) {
      await withGatedChildRun({ description: item.firstDesc, prompt: item.firstPrompt, agent: "explore" }, async ({ harness, run, release }) => {
        const dup = await callSubagentTool(harness, "run", { description: item.dupDesc, prompt: item.dupPrompt, agent: "explore" });
        expect(dup.ok).toBe(false);
        expect(dup.errorCode).toBe("DUPLICATE_ACTIVE_RUN");
        release();
        expect((await run).ok).toBe(true);
      });
    }
    await withGatedRuns(
      [
        { description: "same tick task", prompt: "same tick prompt", agent: "explore" },
        { description: "same tick task", prompt: "same tick prompt", agent: "explore" },
      ],
      async ({ runs, release }) => {
        const settled: ToolOutcome[] = [];
        for (const run of runs) run.then((outcome) => settled.push(outcome));
        await waitForCondition(() => settled.length > 0, 1000);
        expect(settled).toHaveLength(1);
        expect(settled[0]!.ok).toBe(false);
        expect(settled[0]!.errorCode).toBe("DUPLICATE_ACTIVE_RUN");
        release();
        const outcomes = await Promise.all(runs);
        expect(outcomes.filter((o) => o.ok)).toHaveLength(1);
        expect(outcomes.filter((o) => !o.ok)[0]!.errorCode).toBe("DUPLICATE_ACTIVE_RUN");
      },
    );
    await withGatedRuns(
      [
        { description: "parallel A", prompt: "prompt A", agent: "explore" },
        { description: "parallel B", prompt: "prompt B", agent: "explore" },
      ],
      async ({ harness, runs, release }) => {
        await waitForCondition(() => brokerInternals(harness.broker).childRuns.size >= 2, 1000);
        expect(brokerInternals(harness.broker).childRuns.size).toBe(2);
        release();
        const [first, second] = await Promise.all(runs);
        expect(first.ok).toBe(true);
        expect(second.ok).toBe(true);
        expect(first.childSessionID).toBeTruthy();
        expect(second.childSessionID).toBeTruthy();
        expect(first.childSessionID).not.toBe(second.childSessionID);
      },
    );
    await withBrokerHarness(async (harness) => {
      const first = await callSubagentTool(harness, "run", { description: "cancel relaunch task", prompt: "relaunch prompt", agent: "explore" });
      expect(first.ok).toBe(true);
      const childID = first.childSessionID!;
      harness.hookRefs["experimental.idle"]?.({ sessionID: childID, background: [{ kind: "shell", sessionID: childID, shellID: "sh_relaunch", command: "sleep 30" }] });
      await delay(25);
      expect(harness.broker.hasActiveRuns("p1")).toBe(true);
      const cancelled = await callSubagentTool(harness, "cancel", { sessionID: childID });
      expect(cancelled.ok).toBe(true);
      const relaunched = await callSubagentTool(harness, "run", { description: "cancel relaunch task", prompt: "relaunch prompt", agent: "explore" });
      expect(relaunched.ok).toBe(true);
      expect(relaunched.childSessionID).toBeTruthy();
      expect(relaunched.childSessionID).not.toBe(childID);
    });
  });

  test("run treats empty optional model, sessionID, and agent as omitted while cancel stays strict", async () => {
    await withBrokerHarness(async (harness) => {
      const validated = brokerInternals(harness.broker).validateInput({ action: "run", description: "blank optionals task", prompt: "do work", model: "", sessionID: "", agent: "   " });
      expect(validated).toMatchObject({ action: "run", agent: undefined, model: undefined, sessionID: undefined });
      expect(() => brokerInternals(harness.broker).validateInput({ action: "cancel", sessionID: "" })).toThrow("sessionID must be a valid OpenCode session ID");
      const outcome = await callSubagentTool(harness, "run", { description: "blank optionals task", prompt: "do work", model: "", sessionID: "", agent: "   " });
      expect(outcome.ok).toBe(true);
      expect(outcome.errorCode).toBeNull();
      expect(typeof outcome.childSessionID).toBe("string");
      expect(outcome.childSessionID!.length).toBeGreaterThan(0);
      const cancelOutcome = await callSubagentTool(harness, "cancel", { sessionID: "" });
      expect(cancelOutcome.ok).toBe(false);
    });
  });

  test("run rejects explicit non-chat and unknown models with MODEL_INVALID when the chat list is available", async () => {
    await withBrokerHarness(async (harness) => {
      const nonChat = await callSubagentTool(harness, "run", { description: "non-chat model task", prompt: "do work", agent: "general", model: "openai/text-embedding-3-small" });
      expect(nonChat.ok).toBe(false);
      expect(nonChat.errorCode).toBe("MODEL_INVALID");
      expect(nonChat.childSessionID).toBeNull();
      expect(brokerInternals(harness.broker).childRuns.size).toBe(0);
      const unknown = await callSubagentTool(harness, "run", { description: "unknown model task", prompt: "do work", agent: "general", model: "anthropic/claude-nonexistent" });
      expect(unknown.ok).toBe(false);
      expect(unknown.errorCode).toBe("MODEL_INVALID");
      expect(brokerInternals(harness.broker).childRuns.size).toBe(0);
    }, process.cwd(), (ctx) => {
      ctx.model.list = async () => ({
        data: [{ providerID: "openai", id: "gpt-5.4", type: "chat", variants: ["high", "low"] }, { providerID: "openai", id: "text-embedding-3-small", type: "embedding" }],
      });
    });
  });

  test("run rejects an unknown variant for a chat model that declares variants, and accepts a valid chat model with variant", async () => {
    await withBrokerHarness(async (harness) => {
      const badVariant = await callSubagentTool(harness, "run", { description: "bad variant task", prompt: "do work", agent: "general", model: "openai/gpt-5.4#medium" });
      expect(badVariant.ok).toBe(false);
      expect(badVariant.errorCode).toBe("MODEL_INVALID");
      expect(brokerInternals(harness.broker).childRuns.size).toBe(0);
      const valid = await callSubagentTool(harness, "run", { description: "valid variant task", prompt: "do work", agent: "general", model: "openai/gpt-5.4#high" });
      expect(valid.ok).toBe(true);
      expect(valid.errorCode).toBeNull();
      expect(typeof valid.childSessionID).toBe("string");
      const child = harness.sessions.get(valid.childSessionID!) as ChildState | undefined;
      expect(child?.model).toEqual({ providerID: "openai", id: "gpt-5.4", variant: "high" });
    }, process.cwd(), (ctx) => {
      ctx.model.list = async () => ({ data: [{ providerID: "openai", id: "gpt-5.4", type: "chat", variants: ["high", "low"] }] });
    });
  });

  test("run fails open for an explicit model when the chat model list is empty or unavailable", async () => {
    for (const mode of ["empty", "fails"] as const) {
      await withBrokerHarness(async (harness) => {
        const outcome = await callSubagentTool(harness, "run", { description: `fail open ${mode} task`, prompt: "do work", agent: "general", model: "anthropic/claude-nonexistent" });
        expect(outcome.ok).toBe(true);
        expect(outcome.errorCode).toBeNull();
        expect(typeof outcome.childSessionID).toBe("string");
      }, process.cwd(), (ctx) => {
        ctx.model.list = async () => {
          if (mode === "fails") throw new Error("model list unavailable");
          return { data: [] };
        };
      });
    }
  });

  test("keeps run, security hooks, and cancel active while child waits on a background shell, without stalling siblings", async () => {
    let promptCount = 0;
    await withBrokerHarness(async (harness) => {
      const first = await callSubagentTool(harness, "run", { description: "explore with bg shell", prompt: "inspect", agent: "explore" });
      expect(first.ok).toBe(true);
      const childID = first.childSessionID!;
      await yieldTick();
      harness.hookRefs["experimental.idle"]?.({ sessionID: childID, background: [{ kind: "shell", sessionID: childID, shellID: "sh_1", command: "gh api ..." }] });
      await harness.broker.handleEvent({ type: "experimental.job.updated", data: { info: { id: "job_sh_1", sessionID: childID, kind: "shell", status: "running", shellID: "sh_1", command: "gh api ..." } } });
      await delay(25);
      expect(harness.broker.hasActiveRuns("p1")).toBe(true);
      expect(harness.broker.listActiveRuns("p1").map((r) => r.sessionID)).toEqual([childID]);
      expect(harness.broker.hasOtherActiveRuns("p1", ["other-child"])).toBe(false);

      const permEvent: any = { sessionID: childID, action: "edit", resources: ["foo.ts"] };
      await harness.hookRefs.evaluate?.(permEvent);
      expect(permEvent.effect).toBe("deny");
      await expect(harness.hookRefs.beforeTool?.({ sessionID: childID, tool: "shell", args: { command: "agy status" } })).rejects.toThrow("cannot invoke agy");

      const second = await callSubagentTool(harness, "run", { description: "parallel sibling", prompt: "other work", agent: "explore" });
      expect(second.ok).toBe(true);
      const siblingID = second.childSessionID!;
      await delay(50);
      expect(harness.broker.hasOtherActiveRuns("p1", [siblingID])).toBe(false);

      await harness.broker.handleEvent({ type: "experimental.job.updated", data: { info: { id: "job_sh_1", sessionID: childID, kind: "shell", status: "completed", shellID: "sh_1", command: "gh api ..." } } });
      const child = harness.sessions.get(childID) as ChildState;
      child.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "round 2 final" }] });
      harness.hookRefs["experimental.idle"]?.({ sessionID: childID, background: [] });
      await waitForCondition(() => !harness.broker.hasActiveRuns("p1"), 2000, () => delay(20));
      expect(harness.broker.hasActiveRuns("p1")).toBe(false);
    }, process.cwd(), (ctx, harness) => {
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
    });
  });

  test("cancel succeeds with detached-shell warning when child is awaiting background shell", async () => {
    await withBrokerHarness(async (harness) => {
      const started = await callSubagentTool(harness, "run", { description: "child with shell", prompt: "run shell", agent: "explore" });
      const childID = started.childSessionID!;
      harness.hookRefs["experimental.idle"]?.({ sessionID: childID, background: [{ kind: "shell", sessionID: childID, shellID: "sh_2", command: "sleep 60" }] });
      await delay(25);
      expect(harness.broker.hasActiveRuns("p1")).toBe(true);
      const res = (await brokerInternals(harness.broker).handleMcpRpc(
        harness.cap,
        { jsonrpc: "2.0", id: ++harness.nextRpcId, method: "tools/call", params: { name: "cancel", arguments: { sessionID: childID } } },
        new AbortController().signal,
      )) as { content: Array<{ text: string }>; isError?: boolean };
      expect(res.isError).toBe(false);
      expect(res.content[0]!.text).toContain(`Cancelled OpenCode subagent child session "${childID}"`);
      expect(res.content[0]!.text).toContain("detached background shell job");
      expect(harness.broker.hasActiveRuns("p1")).toBe(false);
    });
  });

  test("resolves cleanly when child background job is cancelled without a second turn or is marked persistent", async () => {
    for (const mode of ["cancelled", "persistent"] as const) {
      await withBrokerHarness(async (harness) => {
        const started = await callSubagentTool(harness, "run", { description: `child ${mode} job`, prompt: "work", agent: "explore" });
        const childID = started.childSessionID!;
        harness.hookRefs["experimental.idle"]?.({ sessionID: childID, background: [{ kind: "shell", sessionID: childID, shellID: `sh_${mode}`, command: "task" }] });
        await delay(25);
        expect(harness.broker.hasActiveRuns("p1")).toBe(true);
        await harness.broker.handleEvent({
          type: "experimental.job.updated",
          data: { info: { id: `job_${mode}`, sessionID: childID, kind: "shell", status: mode === "cancelled" ? "cancelled" : "running", shellID: `sh_${mode}`, ...(mode === "persistent" ? { persistent: true } : {}) } },
        });
        await waitForCondition(() => !harness.broker.hasActiveRuns("p1"), 2000, () => delay(20));
        expect(harness.broker.hasActiveRuns("p1")).toBe(false);
        expect(brokerInternals(harness.broker).completedRuns.get(childID)?.status).toBe("completed");
      });
    }
  });

  test("reload restoreInterruptedRuns keeps awaitingBackground child hooked without interrupting or injecting resume prompt", async () => {
    await withHarness(async (harness, ctx) => {
      let resumedSyntheticCount = 0;
      ctx.session.synthetic = async () => {
        resumedSyntheticCount += 1;
      };
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      const started = await callSubagentTool(harness, "run", { description: "reload bg shell", prompt: "work", agent: "explore" });
      const childID = started.childSessionID!;
      harness.hookRefs["experimental.idle"]?.({ sessionID: childID, background: [{ kind: "shell", sessionID: childID, shellID: "sh_reload", command: "sleep" }] });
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
        await reloaded.handleEvent({ type: "experimental.job.updated", data: { info: { id: "job_reload", sessionID: childID, kind: "shell", status: "completed", shellID: "sh_reload", command: "sleep" } } });
        const child = harness.sessions.get(childID) as ChildState;
        child.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "round 2 after reload" }] });
        harness.hookRefs["experimental.idle"]?.({ sessionID: childID, background: [] });
        await waitForCondition(() => !reloaded.hasActiveRuns("p1"), 2000, () => delay(20));
        expect(reloaded.hasActiveRuns("p1")).toBe(false);
        expect(reloaded.shouldSuppressCancelledNotice(childID)).toBe(false);
        expect(brokerInternals(reloaded).completedRuns.get(childID)?.status).toBe("completed");
      } finally {
        await reloaded.dispose();
      }
    });
  });

  test("ignores parent session.execution.interrupted with reason=shutdown while user or omitted reason still cancels active runs", async () => {
    for (const reason of [undefined, "user"] as const) {
      await withGatedChildRun({ description: `parent interrupt ${reason ?? "omitted"}`, prompt: "do work", agent: "explore" }, async ({ harness, childID, run, release }) => {
        await harness.broker.handleEvent({ type: "session.execution.interrupted", data: { sessionID: "p1", reason: "shutdown" } });
        expect(harness.broker.hasActiveRuns("p1")).toBe(true);
        expect(harness.sessions.get(childID)?.outcome).toBeUndefined();
        const eventP = harness.broker.handleEvent({ type: "session.execution.interrupted", data: reason ? { sessionID: "p1", reason } : { sessionID: "p1" } });
        release();
        const [outcome] = await Promise.all([run, eventP]);
        expect(outcome.errorCode).toBe("PARENT_INTERRUPTED");
        expect(harness.broker.hasActiveRuns("p1")).toBe(false);
        expect(harness.sessions.get(childID)?.outcome).toBe("interrupted");
      });
    }
  });

  test("subagent instructions document state=running interim reports", async () => {
    await withBrokerHarness(async (harness) => {
      const res = (await brokerInternals(harness.broker).handleMcpRpc(harness.cap, { jsonrpc: "2.0", id: ++harness.nextRpcId, method: "initialize", params: {} }, new AbortController().signal)) as { instructions?: string };
      expect(res.instructions).toContain('state="running"');
      expect(res.instructions).toContain('wait for state="completed"');
    });
  });

  test("summons agy-client configured, default, and explicit-override subagents while rejecting orchestrator models", async () => {
    const harnessOptions: HarnessOptions = {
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
    };
    await withBrokerHarness(async (harness) => {
      const listRes = (await brokerInternals(harness.broker).handleMcpRpc(
        harness.cap,
        { jsonrpc: "2.0", id: ++harness.nextRpcId, method: "tools/list", params: {} },
        new AbortController().signal,
      )) as { tools: Array<{ inputSchema: { properties: { agent: { enum?: string[] } } } }> };
      const agentEnum = listRes.tools[0].inputSchema.properties.agent.enum ?? [];
      expect(agentEnum).toContain("agy-reader");
      expect(agentEnum).toContain("general");
      expect(agentEnum).not.toContain("agy-orch");
      for (const item of [
        { desc: "configured agy child", args: { agent: "agy-reader" }, expected: { providerID: "agy-client", id: "gemini-4-neon", variant: "high" } },
        { desc: "default agy child", args: { agent: "general" }, expected: { providerID: "agy-client", id: "gemini-4-hydrogen" } },
        { desc: "override agy child", args: { agent: "general", model: "agy-client/gemini-4-neon#low" }, expected: { providerID: "agy-client", id: "gemini-4-neon", variant: "low" } },
      ]) {
        const res = await callSubagentTool(harness, "run", { description: item.desc, prompt: "inspect", ...item.args });
        expect(res.ok).toBe(true);
        await waitForCondition(() => !harness.broker.hasActiveRuns("p1"));
        expect(harness.sessions.get(res.childSessionID!)?.model).toEqual(item.expected);
      }
      const orchReject = await callSubagentTool(harness, "run", { description: "orch child", prompt: "inspect", agent: "general", model: "agy-client/gemini-pro-orchestrator-neon" });
      expect(orchReject).toEqual({ ok: false, childSessionID: null, errorCode: "MODEL_INVALID" });
    }, harnessOptions);
  });

  test("treats orchestrator default model as unset and blocks orchestrator drift and restore", async () => {
    const harnessOptions: HarnessOptions = {
      agents: [{ id: "build", mode: "primary", permissions: [] }, { id: "general", mode: "subagent", permissions: [] }],
      models: [{ providerID: "agy-client", id: "gemini-4-neon", type: "chat" }, { providerID: "agy-client", id: "gemini-pro-orchestrator", type: "chat" }],
      defaultModel: { providerID: "agy-client", id: "gemini-pro-orchestrator" },
    };
    await withHarness(async (harness) => {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      const initRes = (await brokerInternals(harness.broker).handleMcpRpc(harness.cap, { jsonrpc: "2.0", id: ++harness.nextRpcId, method: "initialize", params: {} }, new AbortController().signal)) as { instructions?: string };
      expect(initRes.instructions).toContain("- general [requires model]");
      const missingModel = await callSubagentTool(harness, "run", { description: "missing", prompt: "inspect", agent: "general" });
      expect(missingModel).toEqual({ ok: false, childSessionID: null, errorCode: "MODEL_REQUIRED" });
      const persistedOrchId = "resume-orch-blocked";
      seedResumeChild(harness, persistedOrchId, "r-orch", {
        agent: "general", model: { providerID: "agy-client", id: "gemini-pro-orchestrator" },
        metadata: { opencodeAgyClientSubagent: { parentSessionID: "p1", agent: "general", runID: "r-orch" } },
      });
      const storageKey = seedInterruptedRuns(harness, harness.broker, [{ runID: "r-orch", childSessionID: persistedOrchId, description: "orch resume", agent: "general", model: { providerID: "agy-client", id: "gemini-pro-orchestrator" }, readOnly: false }]);
      await harness.broker.restoreInterruptedRuns();
      expect(harness.promptedSeededChildIDs.has(persistedOrchId)).toBe(false);
      expect(harness.store.has(storageKey)).toBe(false);
      let releaseGate = () => {};
      let activeRun: Promise<ToolOutcome> | undefined;
      try {
        harness.childPromptGate = new Promise<void>((resolve) => { releaseGate = resolve; });
        activeRun = callSubagentTool(harness, "run", { description: "valid child", prompt: "inspect", agent: "general", model: "agy-client/gemini-4-neon" });
        const cid = await activeChildID(harness);
        const eventP = harness.broker.handleEvent({ type: "session.model.selected", data: { sessionID: cid, model: { providerID: "agy-client", id: "gemini-pro-orchestrator-neon" } } });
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
      }
    }, harnessOptions);
  });

  test("checkAgyModelBlocked fails fast with MODEL_BLOCKED before approval while leaving non-agy children untouched", async () => {
    let approvalAssertCalls = 0;
    const harnessOptions: HarnessOptions = {
      agents: [{ id: "build", mode: "primary", permissions: [] }, { id: "general", mode: "subagent", permissions: [] }],
      models: [{ providerID: "agy-client", id: "gemini-4-neon", type: "chat" }, { providerID: "openai", id: "gpt-5.4", type: "chat" }],
      checkAgyModelBlocked: (modelID) => (modelID.includes("gemini") ? "cooldown active" : undefined),
      onPermissionAssert: () => {
        approvalAssertCalls += 1;
      },
    };
    await withBrokerHarness(async (harness) => {
      const blocked = await callSubagentTool(harness, "run", { description: "blocked agy", prompt: "inspect", agent: "general", model: "agy-client/gemini-4-neon" });
      expect(blocked).toEqual({ ok: false, childSessionID: null, errorCode: "MODEL_BLOCKED" });
      expect(approvalAssertCalls).toBe(0);
      expect(harness.sessions.size).toBe(1);
      const nonAgy = await callSubagentTool(harness, "run", { description: "allowed openai", prompt: "inspect", agent: "general", model: "openai/gpt-5.4" });
      expect(nonAgy.ok).toBe(true);
      expect(approvalAssertCalls).toBe(1);
      await waitForCondition(() => !harness.broker.hasActiveRuns("p1"));
    }, harnessOptions);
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
    await withGatedChildRun(
      { description: "agy ro child", prompt: "inspect", agent: "explore" },
      async ({ harness, childID: agyChildId, run, release }) => {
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
          "subagent",
        ]) {
          const evt: any = { sessionID: agyChildId, action: blockedAction, effect: undefined };
          await evaluate(evt);
          expect(evt.effect).toBe("deny");
        }

        for (const [action, metadata] of [
          ["antigravity.other", { tool: "invoke_subagent" }],
          ["antigravity.other", { tool: "write_file" }],
          ["edit", undefined],
          ["shell", undefined],
          ["read", undefined],
        ] as const) {
          const evt: any = {
            sessionID: agyChildId,
            action,
            ...(metadata ? { metadata } : {}),
            ...(action === "edit" ? { resources: ["src/index.ts"] } : action === "shell" ? { resources: ["agy status"] } : action === "read" ? { resources: [".env"] } : {}),
            effect: undefined,
          };
          await evaluate(evt);
          expect(evt.effect).toBe("deny");
        }

        const nonAgyRun = callSubagentTool(harness, "run", { description: "non-agy child", prompt: "inspect", agent: "non-agy" });
        await waitForCondition(() => brokerInternals(harness.broker).childRuns.size >= 2);
        const nonAgyId = [...(brokerInternals(harness.broker).childRuns.keys() as Iterable<string>)].find((id) => id !== agyChildId)!;
        expect(harness.broker.isChildSession(nonAgyId)).toBe(true);
        expect(harness.broker.isReadOnlyChildSession(nonAgyId)).toBe(false);
        const nonAgyAntigravity: any = { sessionID: nonAgyId, action: "antigravity.opencode_execute", effect: undefined };
        await evaluate(nonAgyAntigravity);
        expect(nonAgyAntigravity.effect).toBe("deny");

        release();
        await Promise.all([run, nonAgyRun]);
        await waitForCondition(() => !harness.broker.hasActiveRuns("p1"));

        const persistedAgyId = "resume-agy-ok";
        seedResumeChild(harness, persistedAgyId, "r-agy-ok", {
          agent: "explore",
          model: { providerID: "agy-client", id: "gemini-4-neon" },
        });
        const storageKey = seedInterruptedRuns(harness, harness.broker, [{
          runID: "r-agy-ok",
          childSessionID: persistedAgyId,
          description: "resumed agy child",
          model: { providerID: "agy-client", id: "gemini-4-neon" },
        }]);
        await harness.broker.hydrateReloadCancelledChildren();
        expect(harness.broker.isChildSession(persistedAgyId)).toBe(true);
        await harness.broker.restoreInterruptedRuns();
        await waitForCondition(() => !harness.broker.hasActiveRuns("p1"));
        expect(harness.promptedSeededChildIDs.has(persistedAgyId)).toBe(true);
        expect(harness.driftedChildPrompted).toBe(false);
        expect(harness.store.has(storageKey)).toBe(false);
      },
      { harness },
    );
  });

  test("ignores child session.execution.interrupted with reason=shutdown while user or omitted reason still cancels it", async () => {
    for (const reason of [undefined, "user"] as const) {
      await withGatedChildRun(
        { description: `child interrupt ${reason ?? "omitted"}`, prompt: "do work", agent: "explore" },
        async ({ harness, childID, run, release }) => {
          await harness.broker.handleEvent({ type: "session.execution.interrupted", data: { sessionID: childID, reason: "shutdown" } });
          expect(harness.broker.hasActiveRuns("p1")).toBe(true);
          expect(harness.sessions.get(childID)?.outcome).toBeUndefined();

          const eventP = harness.broker.handleEvent({
            type: "session.execution.interrupted",
            data: reason ? { sessionID: childID, reason } : { sessionID: childID },
          });
          release();
          const [outcome] = await Promise.all([run, eventP]);
          expect(outcome.errorCode).toBe("CHILD_INTERRUPTED");
          expect(harness.broker.hasActiveRuns("p1")).toBe(false);
        },
      );
    }
  });

  test("dispose with reason=shutdown persists awaitingBackground runs and restores them within the 10-minute shutdown TTL", async () => {
    let resumedSyntheticCount = 0;
    let resumedSyntheticText = "";
    await withBrokerHarness(async (harness) => {
      const started = await callSubagentTool(harness, "run", { description: "shutdown bg shell", prompt: "work", agent: "explore" });
      const childID = started.childSessionID!;
      harness.hookRefs["experimental.idle"]?.({
        sessionID: childID,
        background: [{ kind: "shell", sessionID: childID, shellID: "sh_shutdown", command: "sleep" }],
      });
      await delay(25);

      await harness.broker.dispose({ reason: "shutdown" });
      const storageKey = interruptedKey(harness.broker);
      const stored = harness.store.get(storageKey) as any;
      expect(stored?.reason).toBe("shutdown");
      expect(Array.isArray(stored?.runs)).toBe(true);
      expect(stored.runs.length).toBe(1);
      expect(stored.runs[0]?.awaitingBackground).toBe(true);

      // Simulate 5 minutes elapsed (past 60s reload TTL, within 10-minute shutdown TTL)
      harness.store.set(storageKey, { ...stored, savedAt: Date.now() - 5 * 60_000 });

      const reloaded = new SubagentBroker(ctxOf(harness.broker), process.cwd());
      try {
        await reloaded.restoreInterruptedRuns();
        await delay(25);
        expect(resumedSyntheticCount).toBe(1);
        expect(resumedSyntheticText).toContain("background jobs were terminated");
        expect(reloaded.hasActiveRuns("p1")).toBe(true);

        const child = harness.sessions.get(childID) as ChildState;
        child.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "restarted after shutdown" }] });
        child.inFlightPrompts = 0;
        flushWaiters(child);

        await waitForCondition(() => !reloaded.hasActiveRuns("p1"));
        expect(reloaded.hasActiveRuns("p1")).toBe(false);
        expect((reloaded as any).completedRuns.get(childID)?.status).toBe("completed");
      } finally {
        await reloaded.dispose();
      }
    }, process.cwd(), (ctx, harness) => {
      ctx.session.synthetic = async (input: any) => {
        resumedSyntheticCount += 1;
        resumedSyntheticText = String(input?.text ?? "");
        const child = harness.sessions.get(input?.sessionID) as ChildState | undefined;
        if (child) child.inFlightPrompts = 1;
      };
    });
  });

  test("dispose reload detaches active non-agy-client child without interrupt and restore adopts it without wait stall", async () => {
    let releaseDisposeWait = () => {};
    const disposeWaitGate = new Promise<void>((resolve) => { releaseDisposeWait = resolve; });
    let waitStartedResolve = () => {};
    const waitStarted = new Promise<void>((resolve) => { waitStartedResolve = resolve; });
    let phase: "dispose" | "restore" = "dispose";
    let restoreWaitCalls = 0;
    let releaseRestoreWait = () => {};
    const restoreWaitGate = new Promise<void>((resolve) => { releaseRestoreWait = resolve; });
    let interruptCalls = 0;
    await withBrokerHarness(async (harness) => {
      const ctx = ctxOf(harness.broker);
      let activeRun: Promise<ToolOutcome> | undefined;
      let reloaded: SubagentBroker | undefined;
      try {
        activeRun = callSubagentTool(harness, "run", { description: "detached task", prompt: "work", agent: "explore" });
        await waitStarted;
        const childID = await activeChildID(harness);
        const storageKey = interruptedKey(harness.broker);

        await harness.broker.dispose({ reason: "reload" });
        expect(interruptCalls).toBe(0);
        const child = harness.sessions.get(childID) as ChildState;
        expect(child.outcome).toBeUndefined();
        expect(brokerInternals(harness.broker).reloadCancelledChildren.has(childID)).toBe(false);
        const stored = harness.store.get(storageKey) as { reason?: string; runs: Array<{ childSessionID?: string; awaitingBackground?: boolean }> };
        expect(stored?.reason).toBe("reload");
        expect(stored?.runs.map((item) => item.childSessionID)).toEqual([childID]);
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
        await waitForCondition(() => !reloaded!.hasActiveRuns("p1"));
        expect(reloaded.hasActiveRuns("p1")).toBe(false);
        expect(brokerInternals(reloaded).completedRuns.get(childID)?.status).toBe("completed");
      } finally {
        releaseDisposeWait();
        releaseRestoreWait();
        await (activeRun ?? Promise.resolve()).catch(() => undefined);
        await reloaded?.dispose().catch(() => undefined);
      }
    }, process.cwd(), (ctx, harness) => {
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
    });
  });

  test.each([
    {
      name: "dispose shutdown interrupts active non-agy-client child and persists shutdown reason",
      harnessOptions: undefined,
      description: "shutdown task",
      args: { prompt: "work", agent: "explore" },
      reason: "shutdown",
    },
    {
      name: "dispose reload interrupts active agy-client child and marks it reload-cancelled",
      harnessOptions: { models: [{ providerID: "agy-client", id: "gemini-4-neon", type: "chat" }] },
      description: "agy reload task",
      args: { prompt: "work", agent: "explore", model: "agy-client/gemini-4-neon" },
      reason: "reload",
    },
  ])("$name", async ({ harnessOptions, description, args, reason }) => {
    let releaseDisposeWait = () => {};
    const disposeWaitGate = new Promise<void>((resolve) => { releaseDisposeWait = resolve; });
    let waitStartedResolve = () => {};
    const waitStarted = new Promise<void>((resolve) => { waitStartedResolve = resolve; });
    let interruptCalls = 0;
    await withBrokerHarness(async (harness) => {
      let activeRun: Promise<ToolOutcome> | undefined;
      try {
        activeRun = callSubagentTool(harness, "run", { description, ...args });
        await waitStarted;
        const childID = await activeChildID(harness);
        const storageKey = interruptedKey(harness.broker);

        await harness.broker.dispose({ reason });
        expect(interruptCalls).toBe(1);
        const child = harness.sessions.get(childID) as ChildState;
        expect(child.outcome).toBe("interrupted");
        expect(brokerInternals(harness.broker).reloadCancelledChildren.has(childID)).toBe(true);
        const stored = harness.store.get(storageKey) as { reason?: string; runs: Array<{ childSessionID?: string }> };
        expect(stored?.reason).toBe(reason);
        expect(stored?.runs.map((item) => item.childSessionID)).toEqual([childID]);
      } finally {
        releaseDisposeWait();
        await (activeRun ?? Promise.resolve()).catch(() => undefined);
      }
    }, harnessOptions ?? process.cwd(), (ctx, harness) => {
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
    });
  });

  test("cascading reloads preserve prior persisted runs both with 0 new runs and when merging a new active run", async () => {
    // Case 1: Broker B boots and disposes with 0 new active runs
    {
      const resumedIDs: string[] = [];
      await withBrokerHarness(async (harness) => {
        const ctx = ctxOf(harness.broker);
        const started = await callSubagentTool(harness, "run", { description: "child1", prompt: "work", agent: "explore" });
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
      }, process.cwd(), (ctx) => {
        ctx.session.synthetic = async ({ sessionID }: { sessionID: string }) => {
          resumedIDs.push(sessionID);
        };
      });
    }

    // Case 2: Broker B boots, starts child2, and disposes before restoreInterruptedRuns runs
    {
      const resumedIDs: string[] = [];
      await withBrokerHarness(async (harness) => {
        const ctx = ctxOf(harness.broker);
        const started1 = await callSubagentTool(harness, "run", { description: "child1", prompt: "work", agent: "explore" });
        const child1 = started1.childSessionID!;
        await harness.broker.dispose({ reason: "reload" });

        const brokerB = new SubagentBroker(ctx, process.cwd());
        await brokerB.start();
        const capB = await brokerB.issueCapability("p1", process.cwd(), "build");
        const started2 = await callSubagentTool({ ...harness, broker: brokerB, cap: capB }, "run", { description: "child2", prompt: "work2", agent: "explore" });
        const child2 = started2.childSessionID!;
        await brokerB.dispose({ reason: "reload" });

        const brokerC = new SubagentBroker(ctx, process.cwd());
        try {
          await brokerC.restoreInterruptedRuns();
          expect(resumedIDs.sort()).toEqual([child1, child2].sort());
        } finally {
          await brokerC.dispose();
        }
      }, process.cwd(), (ctx) => {
        ctx.session.synthetic = async ({ sessionID }: { sessionID: string }) => {
          resumedIDs.push(sessionID);
        };
      });
    }
  });

  test("dispose during pending ctx.session.prompt does not persist unprompted child for reload resume", async () => {
    await withGatedChildRun({ description: "launch race", prompt: "work", agent: "explore" }, async ({ harness, run, release }) => {
      const storageKey = interruptedKey(harness.broker);
      const disposeP = harness.broker.dispose({ reason: "reload" });
      release();
      await Promise.allSettled([run, disposeP]);
      expect(harness.store.has(storageKey)).toBe(false);
    });
  });

  test("deliberate parent stop during post-reload window drops persisted child runs before restoreInterruptedRuns", async () => {
    let resumedCount = 0;
    await withBrokerHarness(async (harness) => {
      const ctx = ctxOf(harness.broker);
      const started = await callSubagentTool(harness, "run", { description: "child to drop", prompt: "work", agent: "explore" });
      const childID = started.childSessionID!;
      await harness.broker.dispose({ reason: "reload" });

      const storageKey = interruptedKey(harness.broker);
      expect(harness.store.has(storageKey)).toBe(true);

      const reloaded = new SubagentBroker(ctx, process.cwd());
      try {
        await reloaded.hydrateReloadCancelledChildren();
        expect(reloaded.isChildSession(childID)).toBe(true);

        await reloaded.handleEvent({ type: "session.execution.interrupted", data: { sessionID: "p1", reason: "user" } });
        expect(harness.store.has(storageKey)).toBe(false);
        expect(reloaded.isChildSession(childID)).toBe(false);

        await reloaded.restoreInterruptedRuns();
        expect(resumedCount).toBe(0);
        expect(reloaded.hasActiveRuns("p1")).toBe(false);
      } finally {
        await reloaded.dispose();
      }
    }, process.cwd(), (ctx) => {
      ctx.session.synthetic = async () => {
        resumedCount += 1;
      };
    });
  });

  test("agy-client child session can read own Antigravity step outputs while other .gemini paths and edits stay denied", async () => {
    await withTempDir("subagent-step-out-", async (tmpBase) => {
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
      for (const dir of [workspaceDir, cliStepsDir, appStepsDir, otherStepsDir, ownLogsDir, ownScratchDir]) {
        fs.mkdirSync(dir, { recursive: true });
      }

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
      await withGatedChildRun(
        { description: "agy child", prompt: "inspect", agent: "general" },
        async ({ harness, childID }) => {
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
          for (const cmd of [`Get-Content "${ownCliOutput}"`, `cat "${ownCliOutput}"`, `python script.py --file="${ownCliOutput}"`]) {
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
            otherOutput, ownTranscript, ownScratch, oauthCreds, traversalPath,
            encodedTraversalUri, wildcardPath, adsPath, stepEnv,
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
        },
        { harness, capRoot: workspaceDir },
      );
    });
  });

  test("non-agy-client child model cannot read Antigravity step outputs even when getChildAcpSessionID returns an ID", async () => {
    await withTempDir("subagent-step-nonagy-", async (tmpBase) => {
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
      await withGatedChildRun(
        { description: "openai child", prompt: "inspect", agent: "general" },
        async ({ harness, childID }) => {
          const evaluate = harness.hookRefs.evaluate!;
          const beforeTool = harness.hookRefs.beforeTool!;
          const ev: any = { sessionID: childID, action: "read", resources: [ownCliOutput], effect: "ask" };
          await evaluate(ev);
          expect(ev.effect).toBe("deny");
          await expect(beforeTool({ sessionID: childID, tool: "read", args: { path: ownCliOutput } })).rejects.toThrow(
            /credential or secret/,
          );
        },
        { harness, capRoot: workspaceDir },
      );
    });
  });

  test("waitForChild does not invoke ctx.session.context twice on a failed child outcome", async () => {
    let contextCalls = 0;
    await withBrokerHarness(async (harness) => {
      const started = await callSubagentTool(harness, "run", { description: "failing child", prompt: "fail now", agent: "explore" });
      expect(started.ok).toBe(true);
      await delay(50);
      expect(contextCalls).toBe(1);
    }, process.cwd(), (ctx, harness) => {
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
    });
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
    await withHarness(async (harness, ctx) => {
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
      const p1 = brokerInternals(harness.broker).discoverAgentCatalog(process.cwd());
      const p2 = brokerInternals(harness.broker).discoverAgentCatalog(process.cwd());
      await delay(10);
      expect(order).toContain("agent.list:start");
      expect(agentListCalls).toBe(1);
      releaseModels();
      const [c1, c2] = await Promise.all([p1, p2]);
      expect(c1).toBe(c2);
      expect(c1.subagents.has("explore")).toBe(true);
    });
  });

  test("isChildStepOutputPath rejects non-matching paths and accepts valid cached step output paths", async () => {
    await withTempDir("agy-step-root-", async (tmpHome) => {
      const acpId = "abcd1234-ef56-7890";
      const stepDir = path.join(tmpHome, ".gemini", "antigravity-cli", "brain", acpId, ".system_generated", "steps");
      fs.mkdirSync(stepDir, { recursive: true });
      const validFile = path.join(stepDir, "output.txt");
      fs.writeFileSync(validFile, "ok", "utf8");
      expect(isChildStepOutputPath(process.cwd(), path.join(process.cwd(), "src", "index.ts"), acpId, tmpHome)).toBe(false);
      expect(isChildStepOutputPath(process.cwd(), validFile, acpId, tmpHome)).toBe(true);
    });
  });

  test("resolveResourcePath caches canonicalization briefly, refreshes after clear, and stays bounded", async () => {
    await withTempDir("agy-resource-cache-", async (root) => {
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
      }
    });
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
    await withHarness(async (harness) => {
      const realpathSpy = spyOn(fs.realpathSync, "native");
      try {
        const parent = await brokerInternals(harness.broker).resolveValidatedParent("p1", root, "build");
        expect(parent.resolvedAgent).toBe("build");
        expect(parent.boundCwd).toBe(await fs.promises.realpath(root));
        expect(realpathSpy).not.toHaveBeenCalled();
        const c1 = await brokerInternals(harness.broker).discoverAgentCatalog(root);
        const c2 = await brokerInternals(harness.broker).discoverAgentCatalog(root);
        expect(c1).toBe(c2);
        expect(realpathSpy).not.toHaveBeenCalled();
      } finally {
        realpathSpy.mockRestore();
      }
    }, root);
  });
});


describe('SubagentBroker mode: "all" and session.agent.selected drift', () => {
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
              // OpenCode resolves the parent's rules before the hook runs; restricted-all allows reviewer.
              effect: req.agent === "restricted-all" && req.resources?.[0] === "reviewer" ? "allow" : "ask",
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

        const runRes = await callSubagentMcp(restrictedServer!, "tools/call", { name: "run", arguments: { description: "Review patch", prompt: "Check diff", agent: "reviewer" } });
        expect(runRes.status).toBe(200);
        expect(runRes.body.result.isError).toBe(false);
        expect(permissionEffects).toEqual([{ agent: "restricted-all", target: "reviewer", effect: "allow" }]);

        const buildRunRes = await callSubagentMcp(buildServer!, "tools/call", { name: "run", arguments: { description: "Review from build", prompt: "Check diff", agent: "reviewer" } });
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
        const runRes = await callSubagentMcp(server!, "tools/call", { name: "run", arguments: { description: "Review code", prompt: "Inspect module", agent: "reviewer" } });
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

        const unknownRes = await callSubagentMcp(server!, "tools/call", { name: "run", arguments: { description: "Unknown agent", prompt: "Inspect module", agent: "ghost" } });
        expect(unknownRes.body.result.isError).toBe(true);
        const unknownError = JSON.parse(unknownRes.body.result.content[0].text).error;
        expect(unknownError.code).toBe("AGENT_NOT_ALLOWED");
        expect(unknownError.message).toContain('Subagent agent "ghost" is not an allowed subagent');
        expect(unknownError.message).toContain("(available: explore, reviewer)");
        expect(unknownError.message).toContain('Retry with one of the available agents, or start a fresh subagent session if "ghost" was renamed.');

        const mismatchRes = await callSubagentMcp(server!, "tools/call", { name: "run", arguments: { description: "Mismatched agent", prompt: "Inspect module", sessionID: "child-renamed", agent: "explore" } });
        expect(mismatchRes.body.result.isError).toBe(true);
        const mismatchError = JSON.parse(mismatchRes.body.result.content[0].text).error;
        expect(mismatchError.code).toBe("AGENT_NOT_ALLOWED");
        expect(mismatchError.message).toContain('Requested agent "explore" does not match existing subagent session agent "reviewer"');
        expect(mismatchError.message).toContain('Retry with agent "reviewer", or start a fresh subagent session after an agent rename.');

        const recordedDriftRes = await callSubagentMcp(server!, "tools/call", { name: "run", arguments: { description: "Recorded drift", prompt: "Inspect module", sessionID: "child-drifted" } });
        expect(recordedDriftRes.body.result.isError).toBe(true);
        const recordedDriftError = JSON.parse(recordedDriftRes.body.result.content[0].text).error;
        expect(recordedDriftError.code).toBe("AGENT_DRIFT");
        expect(recordedDriftError.message).toBe('OpenCode subagent child switched from "reviewer" to "explore"');

        createAgentOverride = "build";
        const createdDriftRes = await callSubagentMcp(server!, "tools/call", { name: "run", arguments: { description: "Created drift", prompt: "Inspect module", agent: "reviewer" } });
        expect(createdDriftRes.body.result.isError).toBe(true);
        const createdDriftError = JSON.parse(createdDriftRes.body.result.content[0].text).error;
        expect(createdDriftError.code).toBe("AGENT_DRIFT");
        expect(createdDriftError.message).toBe('OpenCode subagent child switched from "reviewer" to "build"');

        createAgentOverride = "";
        const clearedAgentRes = await callSubagentMcp(server!, "tools/call", { name: "run", arguments: { description: "Cleared agent", prompt: "Inspect module", agent: "reviewer" } });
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
  async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> { const deadline = Date.now() + timeoutMs; while (!predicate() && Date.now() < deadline) await delay(5); }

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

  function restoredChild(root: string, parentID: string, childID: string, model: any, extra: Record<string, unknown> = {}) {
    return {
      id: childID, parentID, agent: "reviewer", model, location: { directory: root },
      metadata: { opencodeAgyClientSubagent: { parentSessionID: parentID, agent: "reviewer", model: "openai/gpt-5.4" } },
      permissions: [],
      ...extra,
    };
  }

  async function withBroker(ctx: any, root: string, body: (broker: SubagentBroker) => Promise<void>): Promise<void> {
    const broker = new SubagentBroker(ctx, root);
    try { await body(broker); } finally { await broker.dispose(); }
  }

  function listedChild(root: string, parentID: string, childID: string, opts: { description: string; title?: string; time?: any; extra?: Record<string, unknown> }) {
    const model = { providerID: "openai", id: "gpt-5.4" };
    return {
      id: childID, parentID, agent: "reviewer", title: opts.title ?? `Title ${childID}`, model, location: { directory: root },
      metadata: { opencodeAgyClientSubagent: { parentSessionID: parentID, agent: "reviewer", description: opts.description, model: "openai/gpt-5.4" } },
      time: opts.time ?? { idle: Date.now() - 1_000, updated: Date.now() - 1_000 }, ...(opts.extra ?? {}),
    };
  }

  test("dispose race preserves the child session and lets a reloaded broker restore the interrupted run", async () => {
    await withTempDir("agy-subagent-dispose-race-", async (root) => {
      const storage = createReloadTestStorage();
      const sessions = new Map<string, any>([["p1", { id: "p1", agent: "build", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory: root }, permissions: [] }]]);
      const removeCalls: string[] = [];
      const synthetic: any[] = [];
      let interrupted = false;
      let releaseWait: () => void = () => {};
      const waitGate = new Promise<void>((resolve) => { releaseWait = resolve; });
      const childID = "child-dispose-race";
      let reloadedSyntheticDelivered = false;

      const ctx = createBrokerContext({
        root, storage, sessions, nextChildID: () => childID,
        wait: async ({ sessionID }) => { if (sessionID === childID && !interrupted) await waitGate; },
        interrupt: async ({ sessionID }) => { if (sessionID === childID) { interrupted = true; releaseWait(); } },
        remove: (sessionID) => { removeCalls.push(sessionID); },
        context: async () => [], permissionList: async () => { await new Promise<void>((resolve) => setImmediate(resolve)); return []; },
      });

      const broker = new SubagentBroker(ctx, root);
      try {
        const server = await broker.buildMcpServer("p1", root, "build");
        expect(server).toBeDefined();
        const runRes = await callSubagentMcp(server!, "tools/call", { name: "run", arguments: { description: "Background task", prompt: "Inspect module", agent: "reviewer" } });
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
        root, storage, sessions, nextChildID: () => "unused-child",
        wait: async ({ sessionID }) => { if (sessionID === childID && !interrupted) await waitGate; },
        context: async () => reloadedSyntheticDelivered ? [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "resumed done" }] }] : [],
        synthetic: async (input) => { reloadedSyntheticDelivered = true; synthetic.push(input); },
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
      const sessions = new Map<string, any>([["p1", { id: "p1", agent: "build", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory: root }, permissions: [] }]]);
      const removeCalls: string[] = [];
      let interrupted = false;
      let releaseWait: () => void = () => {};
      const waitGate = new Promise<void>((resolve) => { releaseWait = resolve; });
      const childID = "child-settled-cancel";
      const ctx = createBrokerContext({
        root, storage, sessions, nextChildID: () => childID,
        wait: async ({ sessionID }) => { if (sessionID === childID && !interrupted) await waitGate; },
        interrupt: async ({ sessionID }) => { if (sessionID === childID) { interrupted = true; releaseWait(); } },
        remove: (sessionID) => { removeCalls.push(sessionID); },
        context: async () => [], permissionList: async () => { await new Promise<void>((resolve) => setImmediate(resolve)); return []; },
      });
      const broker = new SubagentBroker(ctx, root);
      try {
        const server = await broker.buildMcpServer("p1", root, "build");
        expect(server).toBeDefined();
        const runRes = await callSubagentMcp(server!, "tools/call", { name: "run", arguments: { description: "Background task", prompt: "Inspect module", agent: "reviewer" } });
        expect(runRes.body.result.isError).toBe(false);
        const cancelRes = await callSubagentMcp(server!, "tools/call", { name: "cancel", arguments: { sessionID: childID } });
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
      const sessions = new Map<string, any>([["p1", { id: "p1", agent: "build", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory: root }, permissions: [] }]]);
      const removeCalls: string[] = [];
      let phase: "pending" | "unsettled" = "pending";
      let releaseWait: () => void = () => {};
      const waitGate = new Promise<void>((resolve) => { releaseWait = resolve; });
      const childID = "child-unsettled-cancel";
      const ctx = createBrokerContext({
        root, storage, sessions, nextChildID: () => childID,
        wait: async ({ sessionID }) => {
          if (sessionID !== childID) return;
          if (phase === "pending") await waitGate;
          if (phase === "unsettled") throw new Error("child did not settle");
        },
        interrupt: async ({ sessionID }) => { if (sessionID === childID) { phase = "unsettled"; releaseWait(); } },
        remove: (sessionID) => { removeCalls.push(sessionID); }, context: async () => [],
      });
      const broker = new SubagentBroker(ctx, root);
      try {
        const server = await broker.buildMcpServer("p1", root, "build");
        expect(server).toBeDefined();
        const runRes = await callSubagentMcp(server!, "tools/call", { name: "run", arguments: { description: "Background task", prompt: "Inspect module", agent: "reviewer" } });
        expect(runRes.body.result.isError).toBe(false);
        const cancelRes = await callSubagentMcp(server!, "tools/call", { name: "cancel", arguments: { sessionID: childID } });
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
        [childID, restoredChild(root, parentID, childID, model)],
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
        root, storage, sessions, nextChildID: () => "unused-child", wait: async () => {},
        context: async () => syntheticDelivered ? [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "restored done" }] }] : [],
        synthetic: async () => { syntheticDelivered = true; },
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
        [childID, restoredChild(root, parentID, childID, model)],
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
        root, storage, sessions, nextChildID: () => "unused-child", wait: async () => {},
        context: async () => syntheticDelivered ? [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "restored done" }] }] : [],
        synthetic: async () => { syntheticDelivered = true; },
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
        [childID, restoredChild(root, parentID, childID, model)],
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
      let releaseWait: () => void = () => {};
      const waitGate = new Promise<void>((resolve) => { releaseWait = resolve; });
      const ctx = createBrokerContext({
        root, storage, sessions, nextChildID: () => "unused-child",
        wait: async ({ sessionID }) => { if (sessionID === childID && phase === "followup") await waitGate; },
        context: async () => !syntheticDelivered ? [] : followupPrompted
          ? [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "restored done" }] }, { type: "assistant", finish: "stop", content: [{ type: "text", text: "followup done" }] }]
          : [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "restored done" }] }],
        synthetic: async () => { syntheticDelivered = true; },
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
        const runRes = await callSubagentMcp(server!, "tools/call", {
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
      let releaseWait: () => void = () => {};
      const waitGate = new Promise<void>((resolve) => { releaseWait = resolve; });
      const ctx = createBrokerContext({
        root, storage, sessions, nextChildID: () => childID,
        wait: async ({ sessionID }) => { if (sessionID === childID) await waitGate; },
        context: async () => [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "done" }] }],
      });
      const broker = new SubagentBroker(ctx, root);
      try {
        const server = await broker.buildMcpServer(parentID, root, "build");
        expect(server).toBeDefined();
        const runRes = await callSubagentMcp(server!, "tools/call", { name: "run", arguments: { description: "Background task", prompt: "Inspect module", agent: "reviewer" } });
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
      let releaseWait: () => void = () => {};
      const waitGate = new Promise<void>((resolve) => { releaseWait = resolve; });
      const ctx = createBrokerContext({
        root, storage, sessions, nextChildID: () => childID,
        wait: async ({ sessionID }) => { if (sessionID === childID) await waitGate; },
        context: async () => [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "done" }] }],
      });
      const broker = new SubagentBroker(ctx, root);
      try {
        const server = await broker.buildMcpServer(parentID, root, "build");
        const runRes = await callSubagentMcp(server!, "tools/call", {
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
        [childID, listedChild(root, parentID, childID, { description: "Recent task", title: "Recent child title", time: { idle: now - 1_000, updated: now - 1_000 } })],
      ]);
      const ctx = createBrokerContext({
        root, storage, sessions, nextChildID: () => "unused-child", wait: async () => {},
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
      const makeChild = (id: string, idle: number) => makeTrackedSubagentChildState({
        id, parentID, agent: "reviewer", title: `Title ${id}`, location: { directory: root },
        description: `Task ${id}`, time: { idle, updated: idle }, inFlightPrompts: 0,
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
        root, storage, sessions, nextChildID: () => "unused-child", wait: async () => {},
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
        [childID, listedChild(root, parentID, childID, { description: "Idle task", title: "Idle child title", time: { idle: now - 1_000, updated: now - 1_000 } })],
      ]);
      const ctx = createBrokerContext({ root, storage: createReloadTestStorage(), sessions, nextChildID: () => "unused-child", wait: async () => {}, context: async () => [] });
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
    const makeChild = (id: string) => makeTrackedSubagentChildState({
      id, title: `Title ${id}`, description: `Task ${id}`, time: { busy: Date.now() - 1_000 },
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
      const makeChild = (id: string, description: string, time: Record<string, number>) => makeTrackedSubagentChildState({
        id, parentID, agent: "reviewer", title: description, location: { directory: root },
        description, time: { created: now - 300_000, updated: now, ...time }, inFlightPrompts: 0,
      });
      const fresh = makeChild(freshID, "Fresh busy task", { busy: now - 5_000 });
      const reused = makeChild(reusedID, "Reused busy task", { busy: now - 5_000, idle: now - 260_000 });
      const settled = makeChild(settledID, "Settled idle task", { busy: now - 200_000, idle: now - 180_000 });
      const children = [fresh, reused, settled];
      const sessions = new Map<string, any>([
        [parentID, { id: parentID, agent: "build", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory: root }, permissions: [] }],
        ...children.map((child) => [child.id, child] as const),
      ]);
      let releaseWait: () => void = () => {};
      const waitGate = new Promise<void>((resolve) => { releaseWait = resolve; });
      let childDone = false;
      const ctx = createBrokerContext({
        root, storage, sessions, nextChildID: () => "unused-child",
        wait: async ({ sessionID }) => { if (sessionID !== parentID && !childDone) await waitGate; },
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
    const makeChild = (id: string, description: string, time?: Record<string, number>) => makeTrackedSubagentChildState({
      id, title: description, description, time,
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
      const ctx = createBrokerContext({ root, storage, sessions, nextChildID: () => "unused-child", wait: async () => {}, context: async () => [] });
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
      const ctx = createBrokerContext({ root, storage, sessions, nextChildID: () => "unused-child", wait: async () => {}, context: async () => [] });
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
    await withHarness(async (harness, ctx) => {
      const syntheticCalls: any[] = [];
      ctx.session.synthetic = async (input: any) => {
        syntheticCalls.push(input);
      };
      ctx.session.wait = async () => {};
      const childSessionID = "resume-already-running";
      const now = Date.now();
      seedResumeChild(harness, childSessionID, "resume-already-running-run", {
        state: {
          messages: [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "done" }] }],
          time: { created: now - 300_000, updated: now, busy: now - 5_000, idle: now - 260_000 },
        },
      });
      const storageKey = seedInterruptedRuns(harness, harness.broker, [
        { runID: "resume-already-running-run", childSessionID, description: "already running task" },
      ], { savedAt: now - 10_000 });
      await harness.broker.restoreInterruptedRuns();
      expect(syntheticCalls).toEqual([]);
      expect(harness.store.has(storageKey)).toBe(false);
      await waitUntil(() => !harness.broker.hasActiveRuns("p1"));
      expect(harness.broker.hasActiveRuns("p1")).toBe(false);
    });
  });

  test("restoreInterruptedRuns skips the reload synthetic when the child already succeeded after savedAt", async () => {
    await withHarness(async (harness, ctx) => {
      const syntheticCalls: any[] = [];
      ctx.session.synthetic = async (input: any) => {
        syntheticCalls.push(input);
      };
      ctx.session.wait = async () => {};
      const childSessionID = "resume-already-succeeded";
      const now = Date.now();
      seedResumeChild(harness, childSessionID, "resume-already-succeeded-run", {
        state: {
          messages: [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "done" }] }],
          outcome: "succeeded",
          time: { created: now - 300_000, updated: now, busy: now - 20_000, idle: now - 5_000 },
        },
      });
      const storageKey = seedInterruptedRuns(harness, harness.broker, [
        { runID: "resume-already-succeeded-run", childSessionID, description: "already succeeded task" },
      ], { savedAt: now - 10_000 });
      await harness.broker.restoreInterruptedRuns();
      expect(syntheticCalls).toEqual([]);
      expect(harness.store.has(storageKey)).toBe(false);
      expect(harness.broker.hasActiveRuns("p1")).toBe(false);
    });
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
        [childID, restoredChild(root, parentID, childID, model, { outcome: "interrupted", time: { created: preIdleAt - 100, updated: preIdleAt, idle: preIdleAt } })],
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
        root, storage, sessions, nextChildID: () => "unused-child", wait: async () => {},
        context: async () => syntheticDelivered && getCount >= 3 ? [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "resumed ok" }] }] : [],
        synthetic: async () => { syntheticDelivered = true; },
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
          [childID, restoredChild(root, parentID, childID, model, { outcome, error: `child ${outcome}`, time: { created: 100, busy: 200, idle: 300, updated: 300 } })],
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
        [childID, restoredChild(root, parentID, childID, model)],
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
      const ctx = createBrokerContext({ root, storage, sessions, nextChildID: () => "unused-child", wait: async () => {}, context: async () => [] });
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
  const waitUntil = async (predicate: () => boolean, timeoutMs = 2_000): Promise<void> => { const deadline = Date.now() + timeoutMs; while (!predicate() && Date.now() < deadline) await yieldTick(); };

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
    let finishChild!: (childID: string) => Promise<void>;
    await withBrokerHarness(async (harness) => {
      const started: string[] = [];
      for (const label of ["a", "b", "c", "d"]) {
        const outcome = await callSubagentTool(harness, "run", { description: `count sibling ${label}`, prompt: `work ${label}`, agent: "explore" });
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
    }, process.cwd(), (_ctx, harness) => {
      ({ finishChild } = installControllableChildren(harness));
    });
  });

  test("listOtherActiveRuns lists active siblings matching countOtherActiveRuns including runs without a child session yet", async () => {
    let finishChild!: (childID: string) => Promise<void>;
    await withBrokerHarness(async (harness) => {
      const started: Array<{ readonly sessionID: string; readonly agent: string; readonly description: string }> = [];
      for (const label of ["a", "b", "c", "d"]) {
        const description = `list sibling ${label}`;
        const outcome = await callSubagentTool(harness, "run", { description, prompt: `work ${label}`, agent: "explore" });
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
    }, process.cwd(), (_ctx, harness) => {
      ({ finishChild } = installControllableChildren(harness));
    });
  });

  test("notifies onParentRunsDrained only when the last active run for a parent finishes, including setter replacement", async () => {
    const drained: string[] = [];
    let finishChild!: (childID: string) => Promise<void>;
    await withBrokerHarness(async (harness) => {
      const first = await callSubagentTool(harness, "run", { description: "drain sibling one", prompt: "work one", agent: "explore" });
      const second = await callSubagentTool(harness, "run", { description: "drain sibling two", prompt: "work two", agent: "explore" });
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
      const third = await callSubagentTool(harness, "run", { description: "drain sibling three", prompt: "work three", agent: "explore" });
      expect(third.ok).toBe(true);
      await finishChild(third.childSessionID!);
      await waitUntil(() => setterDrained.length > 0);
      expect(setterDrained).toEqual(["p1"]);
      expect(drained).toEqual(["p1"]);

      harness.broker.setOnParentRunsDrained(undefined);
      const fourth = await callSubagentTool(harness, "run", { description: "drain sibling four", prompt: "work four", agent: "explore" });
      expect(fourth.ok).toBe(true);
      await finishChild(fourth.childSessionID!);
      await waitUntil(() => !harness.broker.hasActiveRuns("p1"));
      expect(setterDrained).toEqual(["p1"]);
      expect(drained).toEqual(["p1"]);
    }, { onParentRunsDrained: (parentID) => drained.push(parentID) }, (_ctx, harness) => {
      ({ finishChild } = installControllableChildren(harness));
    });
  });

  test("does not notify onParentRunsDrained when dispose tears down active runs", async () => {
    const drained: string[] = [];
    await withGatedChildRun(
      { description: "dispose drain sibling", prompt: "work", agent: "explore" },
      async ({ harness, run, release }) => {
        expect(harness.broker.hasActiveRuns("p1")).toBe(true);
        const disposePromise = harness.broker.dispose();
        release();
        await disposePromise;
        await run;
        expect(drained).toEqual([]);
      },
      { harness: createHarness({ onParentRunsDrained: (parentID) => drained.push(parentID) }) },
    );
  });

  test("auto-allowed subagent launch revalidates parent once while prompted launch revalidates twice", async () => {
    const countLaunchCalls = async (permissions: readonly any[]): Promise<{ readonly parentGets: number; readonly permissionAsserts: number }> => {
      let parentGets = 0;
      let permissionAsserts = 0;
      await withBrokerHarness(async (harness) => {
        const ctx = ctxOf(harness.broker);
        const originalGet = ctx.session.get.bind(ctx.session);
        ctx.session.get = async (input: any) => {
          if (input?.sessionID === "p1") parentGets += 1;
          return originalGet(input);
        };
        const outcome = await callSubagentTool(harness, "run", { description: "review patch", prompt: "Check diff", agent: "reviewer" });
        expect(outcome.ok).toBe(true);
      }, {
        agents: [
          { id: "build", mode: "primary", permissions },
          { id: "reviewer", mode: "subagent", description: "Code reviewer", model: { providerID: "openai", id: "gpt-5.4" }, permissions: [] },
        ],
        models: [{ providerID: "openai", id: "gpt-5.4", type: "chat" }],
        onPermissionAssert: () => { permissionAsserts += 1; },
      });
      return { parentGets, permissionAsserts };
    };

    expect(await countLaunchCalls([{ action: "subagent", resource: "reviewer", effect: "allow" }])).toEqual({ parentGets: 1, permissionAsserts: 1 });
    expect(await countLaunchCalls([])).toEqual({ parentGets: 2, permissionAsserts: 1 });
  });

  test("resolveResourcePathAsync matches sync resolution for workspace, external, and symlink paths and shares cache clearing and bounds", async () => {
    await withTempDir("agy-resource-async-", async (root) => {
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
      }
    });
  });

  test("grep/websearch permission exemptions and glob/include wildcard secret blocking", async () => {
    await withGatedChildRun({ description: "grep glob websearch regression", prompt: "do work", agent: "explore" }, async ({ harness, childID, run, release }) => {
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

      release();
      const outcome = await run;
      expect(outcome.ok).toBe(true);
    });
  });

  test("agentCatalogCache evicts oldest entry when exceeding MAX_TRACKED_RECORDS", async () => {
    await withTempDir("agy-catalog-cap-", async (root) => {
      let listCalls = 0;
      await withHarness(async (harness) => {
        const agentApi = ctxOf(harness.broker).agent;
        const origList = agentApi.list;
        agentApi.list = async (args: any) => {
          listCalls += 1;
          return origList(args);
        };
        const cwds = Array.from({ length: 101 }, (_, i) => path.join(root, `ws-${i}`));
        for (const dir of cwds) await brokerInternals(harness.broker).discoverAgentCatalog(dir);
        expect(brokerInternals(harness.broker).agentCatalogCache.size).toBe(100);
        const beforeEvictedFetch = listCalls;
        await brokerInternals(harness.broker).discoverAgentCatalog(cwds[0]);
        expect(listCalls).toBe(beforeEvictedFetch + 1);
      }, root);
    });
  });

  test("evaluatePermission deduplicates shell resources and skips step-output async checks without .system_generated", async () => {
    await withTempDir("agy-eval-dedup-", async (root) => {
      const fakeHome = path.join(root, "home");
      const acpId = "acp-dedup-12345678";
      const stepFile = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", acpId, ".system_generated", "steps", "1", "output.txt");
      fs.mkdirSync(path.dirname(stepFile), { recursive: true });
      fs.writeFileSync(stepFile, "ok\n", "utf8");
      let idLookupCount = 0;
      await withHarness(async (harness) => {
        const fakeRun = {
          runID: "run_dedup",
          parentSessionID: "parent_dedup",
          parentAgent: "build",
          parentCwd: root,
          description: "dedup test",
          agent: "explore",
          model: { providerID: "agy-client", id: "gemini-helium" },
          readOnly: true,
          autoAllowedByParentAgent: true,
          controller: new AbortController(),
          backgroundJobs: new Map(),
          activeJobs: new Map(),
          persistentShellIds: new Set(),
          awaitingBackground: false,
          detached: false,
          succeeded: false,
          childSettled: false,
          childSessionID: "child_dedup",
        };
        brokerInternals(harness.broker).childRuns.set("child_dedup", fakeRun);
        const fastPathResult = await brokerInternals(harness.broker).isChildStepOutputPathForRun(fakeRun, path.join(root, ".env"));
        expect(fastPathResult).toBe(false);
        expect(idLookupCount).toBe(0);

        let matcherCalls = 0;
        const origMatcher = brokerInternals(harness.broker).childStepOutputMatcher.bind(harness.broker);
        const matcherSpy = spyOn(brokerInternals(harness.broker), "childStepOutputMatcher").mockImplementation((run: any) => {
          const inner = origMatcher(run);
          return inner
            ? (candidate: string) => {
                matcherCalls += 1;
                return inner(candidate);
              }
            : undefined;
        });
        try {
          const cmd = `cat "${stepFile}"`;
          const runEval = async (resources: string[], metaPath?: string) => {
            matcherCalls = 0;
            const event = {
              sessionID: "child_dedup",
              action: "shell",
              resources,
              metadata: metaPath === undefined ? {} : { path: metaPath },
              effect: undefined as string | undefined,
              message: undefined as string | undefined,
            };
            await brokerInternals(harness.broker).evaluatePermission(event);
            expect(event.effect).toBeUndefined();
            return matcherCalls;
          };
          const singleCalls = await runEval([cmd]);
          const dupCalls = await runEval([cmd, cmd], cmd);
          expect(singleCalls).toBeGreaterThan(0);
          expect(dupCalls).toBe(singleCalls);
        } finally {
          matcherSpy.mockRestore();
        }
      }, {
        root,
        homeDir: fakeHome,
        getChildAcpSessionID: () => {
          idLookupCount += 1;
          return acpId;
        },
      });
    });
  });
});

describe("SubagentBroker Round 1 reliability and helper regressions", () => {
  test("bounded map, MCP result helpers, assertCapabilityActive labels, 413 close, and serialized issueCapability", async () => {
    const map = new Map<string, number>();
    setBoundedMapEntry(map, "a", 1, 2);
    setBoundedMapEntry(map, "b", 2, 2);
    setBoundedMapEntry(map, "a", 3, 2);
    setBoundedMapEntry(map, "c", 4, 2);
    expect([...map.keys()]).toEqual(["a", "c"]);

    const errRes = mcpErrorResult("failed with s3cr3t-value inside", ["s3cr3t-value"]);
    expect(errRes.isError).toBe(true);
    expect(errRes.content[0]!.text).not.toContain("s3cr3t-value");
    const jsonRes = mcpJsonResult({ apiKey: "s3cr3t-value", ok: true }, ["s3cr3t-value"]);
    expect(jsonRes.isError).toBeUndefined();
    expect(jsonRes.content[0]!.text).not.toContain("s3cr3t-value");
    expect(JSON.parse(jsonRes.content[0]!.text)).toMatchObject({ ok: true });

    const server = new LoopbackMcpHttpServer<McpSessionCapability>({
      label: "unit-mcp-http",
      maxBodyBytes: 64,
      formatError: (e) => String(e),
      onRpc: async () => ({ ok: true }),
    });
    try {
      const first = await server.issueCapability({ sessionID: "s1", create: (base) => base });
      expect(server.revokeSession("s1")).toBe(true);
      expect(server.revokeSession("s1")).toBe(false);
      expect(() => assertCapabilityActive(server, first, "unit disposed", "unit revoked")).toThrow("unit revoked");
      expect(() => assertCapabilityActive(server, first, () => new Error("unit disposed fn"))).toThrow("unit disposed fn");
      expect(() => assertCapabilityActive(server, first, "unit disposed str")).toThrow("unit disposed str");
      await expect(server.issueCapability({ sessionID: "s1", create: (base) => base })).resolves.toBeDefined();
      server.revokeSession("s1");

      let activeRotations = 0;
      let maxRotations = 0;
      const rotated = await Promise.all(
        Array.from({ length: 5 }, () =>
          server.issueCapability({
            sessionID: "s1",
            canReuse: () => false,
            onBeforeRotate: async () => {
              activeRotations += 1;
              maxRotations = Math.max(maxRotations, activeRotations);
              await new Promise<void>((resolve) => setTimeout(resolve, 3));
              activeRotations -= 1;
            },
            create: (base) => base,
          }),
        ),
      );
      expect(maxRotations).toBe(1);
      expect(new Set(rotated.map((c) => c.token)).size).toBe(5);
      expect(server.capabilities.get("s1")?.token).toBe(rotated.at(-1)!.token);

      const cwdServer = await server.issueCwdServer({ sessionID: "cwd1", cwd: process.cwd(), serverName: "unit" });
      const cwdServerReuse = await server.issueCwdServer({ sessionID: "cwd1", cwd: process.cwd(), serverName: "unit" });
      expect(cwdServer?.headers?.[0]?.value).toBe(cwdServerReuse?.headers?.[0]?.value);

      await server.ensureStarted();
      const cap = await server.issueCapability({ sessionID: "body-test", create: (base) => base });
      const url = new URL(server.urlForSession("body-test"));
      const response = await new Promise<{ status?: number; connection?: string | string[] }>((resolve, reject) => {
        const req = http.request(
          {
            hostname: url.hostname,
            port: url.port,
            path: url.pathname,
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${cap.token}`, Connection: "keep-alive" },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve({ status: res.statusCode, connection: res.headers.connection }));
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "x".repeat(200) }));
      });
      expect(response.status).toBe(413);
      expect(response.connection).toBe("close");
    } finally {
      await server.dispose();
    }
  });

  test("buildMcpServer discovery error returns undefined without revoking capability or active child runs", async () => {
    await withGatedChildRun(
      { description: "healthy active subagent", prompt: "work", agent: "explore" },
      async ({ harness, childID, run, release }) => {
        const ctx = ctxOf(harness.broker);
        const broker = brokerInternals(harness.broker);
        const ctxAgentList = (ctx.agent.list as () => Promise<unknown>).bind(ctx.agent);
        const runRecord = broker.childRuns.get(childID);
        ctx.agent.list = async () => { throw new Error("transient agent registry outage"); };
        await harness.broker.handleEvent({ type: "agent.updated" });
        const failedServer = await harness.broker.buildMcpServer("p1", process.cwd(), "build");
        expect(failedServer).toBeUndefined();
        expect(broker.mcpServer.capabilities.get("p1")?.token).toBe(harness.cap.token);
        expect(runRecord.controller.signal.aborted).toBe(false);
        expect(broker.childRuns.get(childID)).toBe(runRecord);

        ctx.agent.list = ctxAgentList;
        release();
        await run;

        ctx.agent.list = async () => ({
          data: [
            { id: "explore", mode: "subagent", model: { providerID: "openai", id: "gpt-5.4" } },
            { id: "build", mode: "primary", permissions: [{ action: "subagent", resource: "*", effect: "deny" }] },
          ],
        });
        await harness.broker.handleEvent({ type: "agent.updated" });
        const emptyServer = await harness.broker.buildMcpServer("p1", process.cwd(), "build");
        expect(emptyServer).toBeUndefined();
        expect(broker.mcpServer.capabilities.has("p1")).toBe(false);
      },
    );
  });

  test("discoverSubagentsForParent memoizes filtered map per catalog entry and parentAgent", async () => {
    await withHarness(async (harness, ctx) => {
      const ctxAgent = ctx.agent;
      let listCalls = 0;
      const orig = ctxAgent.list.bind(ctxAgent);
      ctxAgent.list = async (args: unknown) => { listCalls += 1; return orig(args); };
      const r1 = await brokerInternals(harness.broker).discoverSubagentsForParent(process.cwd(), "custom");
      const r2 = await brokerInternals(harness.broker).discoverSubagentsForParent(process.cwd(), "custom");
      expect(r1.subagents).toBe(r2.subagents);
      expect(r1.subagents.has("general")).toBe(false);
      expect(r1.subagents.has("explore")).toBe(true);
      expect(listCalls).toBe(1);

      await harness.broker.handleEvent({ type: "agent.updated" });
      const r3 = await brokerInternals(harness.broker).discoverSubagentsForParent(process.cwd(), "custom");
      expect(r3.subagents).not.toBe(r1.subagents);
      expect(listCalls).toBe(2);
    }, {
      agents: [
        { id: "explore", mode: "subagent", model: { providerID: "openai", id: "gpt-5.4" } },
        { id: "general", mode: "subagent", model: { providerID: "openai", id: "gpt-5.4" } },
        { id: "custom", mode: "primary", permissions: [{ action: "subagent", resource: "general", effect: "deny" }] },
      ],
    });
  });

  test("waitForChild fetches context unconditionally on final attempt and aborts retry sleep immediately", async () => {
    await withHarness(async (harness, ctx) => {
      const childID = "plateau-child";
      harness.sessions.set(childID, {
        id: childID, parentID: "p1", agent: "explore",
        model: { providerID: "openai", id: "gpt-5.4" },
        location: { directory: process.cwd() }, metadata: {}, permissions: [], time: { updated: 1000 },
      });
      const baseRun = () => ({
        agent: "explore",
        model: { providerID: "openai", id: "gpt-5.4" },
        controller: new AbortController(),
        backgroundJobs: new Map(),
        activeJobs: new Map(),
        persistentShellIds: new Set(),
        awaitingBackground: false,
      });
      ctx.session.wait = async () => {};
      let getCalls = 0;
      let contextCalls = 0;
      ctx.session.get = async () => {
        getCalls += 1;
        return { ...harness.sessions.get(childID), time: { updated: 1000 } };
      };
      ctx.session.context = async () => {
        contextCalls += 1;
        return contextCalls === 1
          ? [{ type: "assistant", finish: "tool-calls", content: [{ type: "text", text: "partial" }] }]
          : [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "late-final-text" }] }];
      };
      const text = await brokerInternals(harness.broker).waitForChild(baseRun(), childID, 0);
      expect(text).toBe("late-final-text");
      expect(getCalls).toBe(12);
      expect(contextCalls).toBe(2);

      let abortContextCalls = 0;
      ctx.session.context = async () => { abortContextCalls += 1; return []; };
      const abortRun = baseRun();
      const outcome = brokerInternals(harness.broker).waitForChild(abortRun, childID, 0).then(
        () => "resolved",
        (e: unknown) => (e as { code?: string })?.code ?? "error",
      );
      const trigger = delay(25).then(() => { abortRun.abortCode = "CANCELLED"; abortRun.controller.abort(); });
      const result = await Promise.race([outcome, delay(120).then(() => "timeout")]);
      await trigger;
      expect(result).toBe("CANCELLED");
      expect(abortContextCalls).toBe(1);
    });
  });

  test("interrupted-run persistence compares full JSON payload and serializes concurrent storage RMW", async () => {
    await withHarness(async (harness, ctx) => {
      const broker = brokerInternals(harness.broker);
      const storageKey = interruptedKey(harness.broker);
      const ctxStorage = ctx.storage as { get(k: string): Promise<unknown>; set(k: string, v: unknown): Promise<void>; remove(k: string): Promise<void> };
      let interruptedWrites = 0;
      const origSet = ctxStorage.set.bind(ctxStorage);
      ctxStorage.set = async (key: string, value: unknown) => {
        if (key === storageKey) interruptedWrites += 1;
        return origSet(key, value);
      };
      const run = broker.beginRun(
        { parentSessionID: "p1", parentAgent: "build", cwd: process.cwd() },
        "persist payload task",
        { id: "explore", model: { providerID: "openai", id: "gpt-5.4" }, readOnly: true, description: "" },
        { childSessionID: "persist-child-json" },
      );
      run.promptDispatched = true;
      await broker.persistInterruptedRuns({ reason: "reload" });
      const writesAfterFirst = interruptedWrites;
      await broker.persistInterruptedRuns({ reason: "reload" });
      expect(interruptedWrites).toBe(writesAfterFirst);

      run.awaitingBackground = true;
      run.backgroundJobs.set("shell:bg1", { kind: "shell", label: "sleep 1", shellID: "bg1" });
      run.lastAssistantCount = 2;
      await broker.persistInterruptedRuns({ reason: "reload" });
      expect(interruptedWrites).toBe(writesAfterFirst + 1);
      const stored = harness.store.get(storageKey) as { runs: Array<Record<string, any>> };
      expect(stored.runs).toHaveLength(1);
      expect(stored.runs[0]!.awaitingBackground).toBe(true);
      expect(stored.runs[0]!.priorAssistantCount).toBe(2);
      expect(stored.runs[0]!.backgroundJobs).toHaveLength(1);

      let activeOps = 0;
      let maxActiveOps = 0;
      const track = async <T>(fn: () => Promise<T> | T): Promise<T> => {
        activeOps += 1;
        maxActiveOps = Math.max(maxActiveOps, activeOps);
        try {
          await yieldTick();
          return await fn();
        } finally {
          activeOps -= 1;
        }
      };
      const origGet = ctxStorage.get.bind(ctxStorage);
      const origRemove = ctxStorage.remove.bind(ctxStorage);
      ctxStorage.get = (key: string) => key === storageKey ? track(() => origGet(key)) : origGet(key);
      ctxStorage.set = (key: string, value: unknown) => key === storageKey ? track(async () => { await origSet(key, value); }) : origSet(key, value);
      ctxStorage.remove = (key: string) => key === storageKey ? track(() => origRemove(key)) : origRemove(key);

      await Promise.all([
        broker.persistInterruptedRuns({ reason: "reload" }),
        broker.dropPersistedInterruptedRuns((item: Record<string, unknown>) => item.childSessionID === "other-child"),
        broker.persistInterruptedRuns({ reason: "shutdown" }),
      ]);
      expect(maxActiveOps).toBe(1);
    });
  });

  test("reconcileActiveRuns skips malformed and Orchestrator subMeta.model without aborting subsequent children", async () => {
    await withHarness(async (harness, ctx) => {
      const now = Date.now();
      const makeChild = (id: string, metaModel: string, childModel?: { providerID: string; id: string }) => makeSubagentChildState({
        id, title: `Task ${id}`, model: childModel, location: { directory: process.cwd() },
        metadata: { opencodeAgyClientSubagent: { runID: `${id}-run`, parentSessionID: "p1", agent: "explore", description: `Task ${id}`, model: metaModel } },
        time: { busy: now - 1_000 }, inFlightPrompts: 1,
      }) as ChildState;
      const malformed = makeChild("reconcile-malformed", "not-a-valid-model");
      const orchestrator = makeChild("reconcile-orch", "agy-client/orchestrator-neon");
      const valid = makeChild("reconcile-valid-after-bad", "openai/gpt-5.4", { providerID: "openai", id: "gpt-5.4" });
      for (const child of [malformed, orchestrator, valid]) harness.sessions.set(child.id, child);
      ctx.session.list = async () => ({ data: [malformed, orchestrator, valid] });
      await harness.broker.start();
      await harness.broker.reconcileActiveRuns("p1");
      expect(harness.broker.listActiveRuns("p1")).toEqual([{ sessionID: "reconcile-valid-after-bad", agent: "explore", description: "Task reconcile-valid-after-bad" }]);
      valid.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "done" }] });
      valid.inFlightPrompts = 0;
      flushWaiters(valid);
      await waitForCondition(() => !harness.broker.hasActiveRuns("p1"));
    });
  });

  test("shell sensitive token scan handles commands with and without backslashes consistently", () => {
    expect(hasSensitiveShellToken("cat README.md")).toBe(false);
    expect(hasSensitiveShellToken("cat .env")).toBe(true);
    expect(hasSensitiveShellToken("cat \\.env")).toBe(true);
    expect(hasSensitiveShellToken("cat .\\.env")).toBe(true);
    expect(hasSensitiveShellToken("cat allowed.txt", (p) => p === "allowed.txt")).toBe(false);
    expect(isAgyCommand("echo hello")).toBe(false);
    expect(isAgyCommand("agy acp")).toBe(true);
  });

  test("evaluatePermission denies workspace junctions resolving to .git, .env, or secret dirs while preserving normal and step-output reads", async () => {
    await withTempDir("agy-eval-symlink-", async (base) => {
      const root = path.join(base, "ws");
      const fakeHome = path.join(base, "home");
      const acpId = "acp-eval-link-1234";
      const gitDir = path.join(root, ".git");
      const envDir = path.join(base, "envdir");
      const secretDir = path.join(base, "secrets");
      const normalFile = path.join(root, "src", "app.ts");
      const stepFile = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", acpId, ".system_generated", "steps", "1", "output.txt");
      fs.mkdirSync(gitDir, { recursive: true });
      fs.mkdirSync(envDir, { recursive: true });
      fs.mkdirSync(secretDir, { recursive: true });
      fs.mkdirSync(path.dirname(normalFile), { recursive: true });
      fs.mkdirSync(path.dirname(stepFile), { recursive: true });
      fs.writeFileSync(path.join(gitDir, "config"), "[core]\n", "utf8");
      fs.writeFileSync(path.join(envDir, ".env"), "SECRET=1\n", "utf8");
      fs.writeFileSync(path.join(secretDir, "api.txt"), "token\n", "utf8");
      fs.writeFileSync(normalFile, "export const ok = true;\n", "utf8");
      fs.writeFileSync(stepFile, "step output\n", "utf8");
      fs.symlinkSync(gitDir, path.join(root, "gitlink"), "junction");
      fs.symlinkSync(envDir, path.join(root, "envlink"), "junction");
      fs.symlinkSync(secretDir, path.join(root, "secretlink"), "junction");

      const harness = createHarness({
        root,
        homeDir: fakeHome,
        models: [{ providerID: "agy-client", id: "gemini-helium", type: "chat" }],
        defaultModel: { providerID: "agy-client", id: "gemini-helium" },
        getChildAcpSessionID: () => acpId,
      });
      await withGatedChildRun(
        { description: "eval junction task", prompt: "do work", agent: "general" },
        async ({ harness, childID, run, release }) => {
          const evaluate = harness.hookRefs.evaluate!;
          expect(typeof evaluate).toBe("function");
          for (const target of ["gitlink/config", "envlink/.env", "secretlink/api.txt"]) {
            for (const action of ["read", "edit"]) {
              const event: any = { sessionID: childID, action, resources: [target] };
              await evaluate(event);
              expect(event.effect).toBe("deny");
              expect(event.message).toMatch(/credential or secret paths/);
            }
          }
          const normalEvent: any = { sessionID: childID, action: "read", resources: ["src/app.ts"] };
          await evaluate(normalEvent);
          expect(normalEvent.effect).toBe("allow");
          const stepEvent: any = { sessionID: childID, action: "read", resources: [stepFile] };
          await evaluate(stepEvent);
          expect(stepEvent.effect).toBe("allow");
          release();
          const outcome = await run;
          expect(outcome.ok).toBe(true);
        },
        { harness, capRoot: root },
      );
    });
  });

  test("beforeTool rejects workspace junctions resolving into OS credential directories", async () => {
    await withTempDir("agy-beforetool-creds-", async (base) => {
      const root = path.join(base, "ws");
      const credDir = path.join(base, "outside", "AppData", "Local", "Microsoft", "Credentials");
      fs.mkdirSync(root, { recursive: true });
      fs.mkdirSync(credDir, { recursive: true });
      fs.writeFileSync(path.join(credDir, "secret.dat"), "opaque\n", "utf8");
      fs.symlinkSync(credDir, path.join(root, "credlink"), "junction");

      const harness = createHarness(root);
      await withGatedChildRun(
        { description: "cred junction task", prompt: "do work", agent: "explore" },
        async ({ harness, childID, run, release }) => {
          const beforeTool = harness.hookRefs.beforeTool!;
          expect(typeof beforeTool).toBe("function");
          await expect(beforeTool({ sessionID: childID, tool: "read", args: { path: "credlink/secret.dat" } })).rejects.toThrow(
            /credential or secret paths/,
          );
          release();
          const outcome = await run;
          expect(outcome.ok).toBe(true);
        },
        { harness, capRoot: root },
      );
    });
  });

  test("reload restoreInterruptedRuns clears awaitingBackground and settles when child idled after save during reload gap", async () => {
    let resumedSyntheticCount = 0;
    await withBrokerHarness(async (harness) => {
      const ctx = ctxOf(harness.broker);
      const started = await callSubagentTool(harness, "run", { description: "reload gap completed", prompt: "work", agent: "explore" });
      const childID = started.childSessionID!;
      harness.hookRefs["experimental.idle"]?.({
        sessionID: childID,
        background: [{ kind: "shell", sessionID: childID, shellID: "sh_gap", command: "sleep" }],
      });
      await delay(25);

      await harness.broker.dispose({ reason: "reload" });
      const storageKey = interruptedKey(harness.broker);
      const stored = harness.store.get(storageKey) as any;
      expect(stored?.reason).toBe("reload");
      expect(stored?.runs[0]?.awaitingBackground).toBe(true);

      const child = harness.sessions.get(childID) as ChildState;
      child.time = { created: stored.savedAt - 10_000, updated: stored.savedAt + 50, idle: stored.savedAt + 50 };
      const reloaded = new SubagentBroker(ctx, process.cwd());
      try {
        await reloaded.restoreInterruptedRuns();
        await waitForCondition(() => !reloaded.hasActiveRuns("p1"));
        expect(resumedSyntheticCount).toBe(0);
        expect(reloaded.hasActiveRuns("p1")).toBe(false);
        expect((reloaded as any).completedRuns.get(childID)?.status).toBe("completed");
      } finally {
        await reloaded.dispose();
      }
    }, process.cwd(), (ctx) => {
      ctx.session.synthetic = async () => {
        resumedSyntheticCount += 1;
      };
    });
  });

  test("re-persisting a restored awaitingBackground run preserves original savedAt and expires once past reload TTL", async () => {
    const realDateNow = Date.now;
    try {
      await withBrokerHarness(async (harness) => {
        const ctx = ctxOf(harness.broker);
        const started = await callSubagentTool(harness, "run", { description: "ttl preserved bg shell", prompt: "work", agent: "explore" });
        const childID = started.childSessionID!;
        harness.hookRefs["experimental.idle"]?.({
          sessionID: childID,
          background: [{ kind: "shell", sessionID: childID, shellID: "sh_ttl", command: "sleep" }],
        });
        await delay(25);

        await harness.broker.dispose({ reason: "reload" });
        const storageKey = interruptedKey(harness.broker);
        const stored1 = harness.store.get(storageKey) as Record<string, unknown>;
        const originalSavedAt = realDateNow() - 50_000;
        harness.store.set(storageKey, { ...stored1, savedAt: originalSavedAt });

        const reloaded1 = new SubagentBroker(ctx, process.cwd());
        await reloaded1.restoreInterruptedRuns();
        await delay(25);
        expect(reloaded1.hasActiveRuns("p1")).toBe(true);
        await reloaded1.dispose({ reason: "reload" });

        const stored2 = harness.store.get(storageKey) as { savedAt?: number; updatedAt?: number; runs?: Array<{ savedAt?: number }> };
        expect(stored2?.savedAt).toBe(originalSavedAt);
        expect(stored2?.updatedAt).toBeUndefined();
        expect(stored2?.runs?.[0]?.savedAt).toBe(originalSavedAt);

        const reloaded2 = new SubagentBroker(ctx, process.cwd());
        try {
          Date.now = () => realDateNow() + 15_000;
          await reloaded2.restoreInterruptedRuns();
          Date.now = realDateNow;
          expect(reloaded2.hasActiveRuns("p1")).toBe(false);
          expect(harness.store.has(storageKey)).toBe(false);
        } finally {
          Date.now = realDateNow;
          await reloaded2.dispose();
        }
      });
    } finally {
      Date.now = realDateNow;
    }
  });

  test("hasSensitiveShellToken blocks PowerShell path flags, empty pattern tokens, and attached -f files", () => {
    const dotEnv = ".env";
    const sshKey = "~/.ssh/id_rsa";
    const gitCfg = ".git/config";
    const credFile = "credentials.json";
    for (const command of [
      `grep "" ${dotEnv}`,
      `rg "" ${sshKey}`,
      `rg "" ${gitCfg}`,
      `Select-String -Path ${dotEnv} foo`,
      `Select-String -LiteralPath ${sshKey} foo`,
      `rg -f${dotEnv} src/`,
      `grep -f${dotEnv} src/`,
      `rg -f${credFile} src/`,
    ]) {
      expect(hasSensitiveShellToken(command)).toBe(true);
    }
    for (const command of [
      'rg "OAUTH_TOKEN" src/index.ts',
      'Select-String -Pattern "OAUTH_TOKEN" src/index.ts',
      "rg --foo src/index.ts",
      "rg -follow src/index.ts",
      'rg -fixed-strings "OAUTH_TOKEN" src/index.ts',
    ]) {
      expect(hasSensitiveShellToken(command)).toBe(false);
    }
  });

  test("isAgyCommand detects env split-string, attached cmd switches, and escaped executable names", () => {
    for (const command of [
      'env -S "agy acp"',
      'env --split-string "agy acp"',
      'env --split-string="agy acp"',
      'cmd /c"agy acp"',
      'cmd /k"agy acp"',
      "a\\gy acp",
      "\\agy acp",
      "/usr/bin/a\\gy acp",
      "a^gy acp",
      "a`gy acp",
    ]) {
      expect(isAgyCommand(command)).toBe(true);
    }
    expect(isAgyCommand("C:\\a\\gy")).toBe(false);
  });

  test("handleEvent revokes capability and cancels active child runs when parent switches to Orchestrator", async () => {
    await withGatedChildRun(
      { description: "orch parent switch", prompt: "work", agent: "explore" },
      async ({ harness, childID, run, release }) => {
        const interruptSpy = spyOn(ctxOf(harness.broker).session, "interrupt");
        try {
          expect(brokerInternals(harness.broker).mcpServer.capabilities.has("p1")).toBe(true);
          expect(harness.broker.hasActiveRuns("p1")).toBe(true);
          const eventP = harness.broker.handleEvent({
            type: "session.model.selected",
            data: { sessionID: "p1", model: { providerID: "agy-client", id: "orchestrator-neon" } },
          });
          release();
          const [outcome] = await Promise.all([run, eventP]);
          expect(outcome.errorCode).toBe("REVOKED");
          expect(brokerInternals(harness.broker).mcpServer.capabilities.has("p1")).toBe(false);
          expect(harness.broker.hasActiveRuns("p1")).toBe(false);
          expect(interruptSpy.mock.calls.some((call) => (call[0] as { sessionID?: string } | undefined)?.sessionID === childID)).toBe(true);
        } finally {
          interruptSpy.mockRestore();
        }
      },
    );
  });

  test("handleEvent cancels restored runs on parent interrupt or delete without an active capability", async () => {
    for (const eventType of ["session.execution.interrupted", "session.deleted"] as const) {
      await withHarness(async (harness, ctx) => {
        const childID = `restored-parent-${eventType === "session.deleted" ? "del" : "int"}`;
        const runID = `restored-parent-run-${eventType === "session.deleted" ? "del" : "int"}`;
        const busyTs = Date.now();
        const child = makeTrackedSubagentChildState({
          id: childID, agent: "explore", title: "restored lifecycle task", runID,
          description: "restored lifecycle task", time: { busy: busyTs, idle: busyTs - 10 },
        });
        const interruptSpy = spyOn(ctx.session, "interrupt").mockImplementation(async ({ sessionID }: { readonly sessionID: string }) => {
          const current = harness.sessions.get(sessionID) as ChildState | undefined;
          if (current) {
            current.outcome = "interrupted";
            current.inFlightPrompts = 0;
            flushWaiters(current);
          }
          await yieldTick();
        });
        const reloaded = new SubagentBroker(ctx, process.cwd());
        try {
          harness.sessions.set(childID, child);
          seedInterruptedRuns(harness, reloaded, [
            { runID, childSessionID: childID, description: "restored lifecycle task" },
          ], { savedAt: busyTs - 5, reason: "reload" });
          await Promise.all([
            reloaded.hydrateReloadCancelledChildren(),
            reloaded.restoreInterruptedRuns(),
          ]);
          expect(brokerInternals(reloaded).mcpServer.capabilities.has("p1")).toBe(false);
          expect(reloaded.hasActiveRuns("p1")).toBe(true);
          await reloaded.handleEvent({ type: eventType, data: { sessionID: "p1" } });
          expect(reloaded.hasActiveRuns("p1")).toBe(false);
          expect(brokerInternals(reloaded).childRuns.has(childID)).toBe(false);
          expect(interruptSpy.mock.calls.some((call) => (call[0] as { sessionID?: string } | undefined)?.sessionID === childID)).toBe(true);
        } finally {
          child.inFlightPrompts = 0;
          flushWaiters(child);
          interruptSpy.mockRestore();
          await reloaded.dispose();
        }
      });
    }
  });

  test("revokeSession with cancelActiveRuns: false revokes capability while keeping active child runs alive", async () => {
    const harness = createHarness();
    const interruptSpy = spyOn(ctxOf(harness.broker).session, "interrupt");
    try {
      await withGatedChildRun(
        { description: "cap-only revoke task", prompt: "work", agent: "explore" },
        async ({ harness, childID, run, release }) => {
          expect(brokerInternals(harness.broker).mcpServer.capabilities.has("p1")).toBe(true);
          expect(harness.broker.hasActiveRuns("p1")).toBe(true);
          await harness.broker.revokeSession("p1", { cancelActiveRuns: false });
          expect(brokerInternals(harness.broker).mcpServer.capabilities.has("p1")).toBe(false);
          expect(harness.broker.hasActiveRuns("p1")).toBe(true);
          expect(interruptSpy.mock.calls.some((call) => call[0].sessionID === childID)).toBe(false);
          release();
          const outcome = await run;
          expect(outcome.ok).toBe(true);
          expect(outcome.errorCode).toBeNull();
          interruptSpy.mockRestore();
        },
        { harness },
      );
    } finally {
      interruptSpy.mockRestore();
    }
  });

  test("issueCapability token rotation on parent agent change preserves active child runs", async () => {
    const harness = createHarness();
    const interruptSpy = spyOn(ctxOf(harness.broker).session, "interrupt");
    try {
      await withGatedChildRun(
        { description: "rotate cap task", prompt: "work", agent: "explore" },
        async ({ harness, childID, run, release }) => {
          const firstCap = harness.cap;
          expect(harness.broker.hasActiveRuns("p1")).toBe(true);
          const rotatedCap = await harness.broker.issueCapability("p1", process.cwd(), "plan");
          expect(rotatedCap.token).not.toBe(firstCap.token);
          expect(brokerInternals(harness.broker).mcpServer.capabilities.get("p1")?.token).toBe(rotatedCap.token);
          expect(harness.broker.hasActiveRuns("p1")).toBe(true);
          expect(interruptSpy.mock.calls.some((call) => call[0].sessionID === childID)).toBe(false);
          release();
          const outcome = await run;
          expect(outcome.ok).toBe(true);
          interruptSpy.mockRestore();
        },
        { harness },
      );
    } finally {
      interruptSpy.mockRestore();
    }
  });

  test("cancel racing with run.succeeded returns completed notice without marking child settled", async () => {
    await withGatedChildRun(
      { description: "late cancel race", prompt: "work", agent: "explore" },
      async ({ harness, childID, run, release }) => {
        const activeRun = brokerInternals(harness.broker).childRuns.get(childID);
        expect(activeRun).toBeDefined();
        activeRun.succeeded = true;

        const cancelResult = (await harness.broker.handleMcpRpc(
          harness.cap,
          { jsonrpc: "2.0", id: ++harness.nextRpcId, method: "tools/call", params: { name: "cancel", arguments: { sessionID: childID } } },
          new AbortController().signal,
        )) as { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
        const cancelText = Array.isArray(cancelResult?.content)
          ? cancelResult.content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n")
          : "";

        expect(cancelResult.isError).not.toBe(true);
        expect(cancelText).toBe(`OpenCode subagent child session "${childID}" already finished with status "completed".`);
        expect(harness.broker.consumeSettledChildIds([childID]).size).toBe(0);
        release();
        await run;
      },
    );
  });

  test("cancel lookup on failed completedRuns entry includes failure reason", async () => {
    await withBrokerHarness(async (harness) => {
      const broker = brokerInternals(harness.broker);
      const childID = "failed-cancel-lookup";
      broker.waitForChild = async () => {
        throw new Error("child exploded: upstream timeout");
      };
      const run: any = makeSubagentRunRecord({
        runID: "failed-cancel-lookup-run",
        parentAgent: "build",
        description: "failing task",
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
      });
      await broker.completeBackgroundRun(run, childID, 0);
      expect(broker.completedRuns.get(childID)?.status).toBe("failed");
      expect(broker.completedRuns.get(childID)?.error).toBe("child exploded: upstream timeout");
      const cancelResult = (await broker.handleMcpRpc(
        harness.cap,
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "cancel", arguments: { sessionID: childID } } },
        new AbortController().signal,
      )) as { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
      const cancelText = (cancelResult.content ?? []).map((part) => part.text ?? "").join("\n");
      expect(cancelResult.isError).not.toBe(true);
      expect(cancelText).toBe(`OpenCode subagent child session "${childID}" already finished with status "failed": child exploded: upstream timeout.`);
    });
  });

  test("child shell guard blocks ANSI-C quotes, glob bypasses, eval wrappers, caret escapes, and agy resolvers", () => {
    for (const command of [
      "cat $'.env'",
      "cat $'\\x2e\\x65\\x6e\\x76'",
      "cat $'\\056env'",
      "cat $'\\u002eenv'",
      'cat $".env"',
    ]) {
      expect(hasSensitiveShellToken(command)).toBe(true);
    }
    for (const command of ["$'agy' status", "$'\\x61gy' status", '$"agy" status']) {
      expect(isAgyCommand(command)).toBe(true);
    }
    for (const pattern of [".e*", ".g*/config", "?env", "[.]env", ".*", ".env.*", "**/.env"]) {
      expect(hasSensitiveShellToken(`ls ${pattern}`)).toBe(true);
    }
    for (const pattern of ["*.ts", "src/**/*.ts", "test/*.test.ts", "*.json", "*.md"]) {
      expect(hasSensitiveShellToken(`ls ${pattern}`)).toBe(false);
    }
    for (const command of ["eval agy status", "eval 'agy status'", "iex 'agy status'", 'Invoke-Expression "agy status"', 'Invoke-Expression -Command "agy status"']) {
      expect(isAgyCommand(command)).toBe(true);
    }
    for (const command of ["eval 'cat .env'", "iex 'cat .env'", "cmd /c type ^.env", "cat ^.env"]) {
      expect(hasSensitiveShellToken(command)).toBe(true);
    }
    for (const command of [
      "$(which agy) status",
      "`command -v agy` status",
      "$(where agy) status",
      "$(type agy) status",
      "$(Get-Command agy) status",
    ]) {
      expect(isAgyCommand(command)).toBe(true);
    }
    expect(isAgyCommand("$(which node) status")).toBe(false);
    expect(isAgyCommand("eval echo ok")).toBe(false);
  });

  test("read-only child hooks reject glob bypass patterns while allowing normal globs", async () => {
    await withGatedChildRun({ description: "glob guard task", prompt: "inspect", agent: "explore" }, async ({ harness, childID, run, release }) => {
      const beforeTool = harness.hookRefs.beforeTool!;
      const evaluate = harness.hookRefs.evaluate!;
      for (const pattern of [".e*", ".g*/config", "?env", "[.]env", ".*"]) {
        await expect(beforeTool({ sessionID: childID, tool: "glob", args: { pattern } })).rejects.toThrow(/credential or secret/);
        await expect(beforeTool({ sessionID: childID, tool: "grep", args: { pattern: "foo", include: pattern } })).rejects.toThrow(
          /credential or secret/,
        );
        const event: any = { sessionID: childID, action: "glob", resources: [pattern], effect: undefined };
        await evaluate(event);
        expect(event.effect).toBe("deny");
      }
      for (const pattern of ["*.ts", "src/**/*.ts", "test/*.test.ts", "*.json", "*.md"]) {
        await expect(beforeTool({ sessionID: childID, tool: "glob", args: { pattern } })).resolves.toBeUndefined();
        await expect(beforeTool({ sessionID: childID, tool: "grep", args: { pattern: "foo", include: pattern } })).resolves.toBeUndefined();
      }
      release();
      expect((await run).ok).toBe(true);
    });
  });

  test("read-only child hooks allow generic search globs while blocking sensitive targets and shell wildcards", async () => {
    await withGatedChildRun({ description: "generic search glob task", prompt: "inspect", agent: "explore" }, async ({ harness, childID, run, release }) => {
      const beforeTool = harness.hookRefs.beforeTool!;
      const evaluate = harness.hookRefs.evaluate!;
      for (const pattern of ["*", "**/*", "src/*", "src/**/*", "*/index.ts", "*.*", "**/*.*", "src\\**\\*"]) {
        await expect(beforeTool({ sessionID: childID, tool: "glob", args: { pattern } })).resolves.toBeUndefined();
        const globEvent: any = { sessionID: childID, action: "glob", resources: [pattern], metadata: { path: "src" }, effect: undefined };
        await evaluate(globEvent);
        expect(globEvent.effect).toBe("allow");
      }
      for (const include of ["*", "**/*", "src/**/*", "*.*"]) {
        await expect(beforeTool({ sessionID: childID, tool: "grep", args: { pattern: "foo", include } })).resolves.toBeUndefined();
        const grepEvent: any = { sessionID: childID, action: "grep", resources: ["foo"], metadata: { path: "src", include }, effect: undefined };
        await evaluate(grepEvent);
        expect(grepEvent.effect).toBe("allow");
      }
      const genericIncludeArrayEvent: any = {
        sessionID: childID,
        action: "grep",
        resources: ["foo"],
        metadata: { path: "src", include: ["**/*", "*.ts"] },
        effect: undefined,
      };
      await evaluate(genericIncludeArrayEvent);
      expect(genericIncludeArrayEvent.effect).toBe("allow");
      for (const pattern of ["**/.env", "*/.env", "*/secret", "*/.e*", "*/*credentials*", ".*", "*.env", ".git*"]) {
        await expect(beforeTool({ sessionID: childID, tool: "glob", args: { pattern } })).rejects.toThrow(/credential or secret/);
        await expect(beforeTool({ sessionID: childID, tool: "grep", args: { pattern: "foo", include: pattern } })).rejects.toThrow(
          /credential or secret/,
        );
        const globEvent: any = { sessionID: childID, action: "glob", resources: [pattern], metadata: { path: "src" }, effect: undefined };
        await evaluate(globEvent);
        expect(globEvent.effect).toBe("deny");
        const grepEvent: any = { sessionID: childID, action: "grep", resources: ["foo"], metadata: { path: "src", include: pattern }, effect: undefined };
        await evaluate(grepEvent);
        expect(grepEvent.effect).toBe("deny");
      }
      const sensitiveIncludeArrayEvent: any = {
        sessionID: childID,
        action: "grep",
        resources: ["foo"],
        metadata: { path: "src", include: ["**/*", "*/.env"] },
        effect: undefined,
      };
      await evaluate(sensitiveIncludeArrayEvent);
      expect(sensitiveIncludeArrayEvent.effect).toBe("deny");
      for (const [sensitivePath, pattern] of [[".git", "**/*"], ["~/.ssh", "*"]]) {
        await expect(beforeTool({ sessionID: childID, tool: "glob", args: { path: sensitivePath, pattern } })).rejects.toThrow(
          /credential or secret/,
        );
        const globEvent: any = { sessionID: childID, action: "glob", resources: [pattern], metadata: { path: sensitivePath }, effect: undefined };
        await evaluate(globEvent);
        expect(globEvent.effect).toBe("deny");
      }
      for (const command of ["cat *", "cat **/*", "ls .*", "ls .e*"]) {
        expect(hasSensitiveShellToken(command)).toBe(true);
      }
      release();
      expect((await run).ok).toBe(true);
    });
  });

  test("read-only children deny native edit aliases across agy-client and non-agy models", async () => {
    const aliases = ["write_file", "edit_file", "write_to_file", "replace_file_content", "multi_replace_file_content"];
    const configs: Array<{ readonly harnessOptions?: HarnessOptions; readonly action: (alias: string) => string }> = [
      { action: (alias) => alias },
      {
        harnessOptions: {
          agents: [
            { id: "build", mode: "primary", permissions: [] },
            { id: "explore", mode: "subagent", model: { providerID: "agy-client", id: "gemini-4-neon" }, permissions: [{ action: "edit", resource: "*", effect: "deny" }] },
          ],
          models: [
            { providerID: "agy-client", id: "gemini-4-neon", type: "chat" },
            { providerID: "openai", id: "gpt-5.4", type: "chat" },
          ],
        },
        action: (alias) => `antigravity.${alias}`,
      },
    ];
    for (const config of configs) {
      const harness = createHarness(config.harnessOptions);
      await withGatedChildRun(
        { description: "readonly alias task", prompt: "inspect", agent: "explore" },
        async ({ harness, childID, run, release }) => {
          expect(harness.broker.isReadOnlyChildSession(childID)).toBe(true);
          const evaluate = harness.hookRefs.evaluate!;
          const beforeTool = harness.hookRefs.beforeTool!;
          const prepareContext = harness.hookRefs.context!;
          const contextEvent: any = {
            sessionID: childID,
            tools: Object.fromEntries(aliases.flatMap((alias) => [[alias, {}], [config.action(alias), {}]])),
          };
          prepareContext(contextEvent);
          expect(Object.keys(contextEvent.tools)).toEqual([]);
          for (const alias of aliases) {
            const action = config.action(alias);
            const event: any = { sessionID: childID, action, resources: ["src/index.ts"], effect: undefined };
            await evaluate(event);
            expect(event.effect).toBe("deny");
            expect(String(event.message ?? "")).toMatch(/read-only OpenCode subagent/);
            await expect(beforeTool({ sessionID: childID, tool: action, args: { path: "src/index.ts" } })).rejects.toThrow(
              /blocked for read-only OpenCode subagent sessions/,
            );
            await expect(
              beforeTool({ sessionID: childID, tool: "other", info: { options: { permission: alias } }, args: {} }),
            ).rejects.toThrow(/blocked for read-only OpenCode subagent sessions/);
          }
          const metaEvent: any = { sessionID: childID, action: "other", metadata: { tool: "write_to_file" }, effect: undefined };
          await evaluate(metaEvent);
          if (config.action("x").startsWith("antigravity.")) {
            expect(metaEvent.effect).toBe("deny");
            expect(String(metaEvent.message ?? "")).toMatch(/read-only OpenCode subagent/);
          }
          release();
          expect((await run).ok).toBe(true);
        },
        { harness },
      );
    }
  });

  test("child hooks guard pending reload runs during the async restore window", async () => {
    await withHarness(async (harness, ctx) => {
      const broker = brokerInternals(harness.broker);
      const childID = "resume-guard-window";
      const now = Date.now();
      seedInterruptedRuns(harness, harness.broker, [
        { runID: "resume-guard-run", childSessionID: childID, agent: "general", readOnly: true, description: "guarded restore" },
      ], { savedAt: now });
      harness.sessions.set(childID, makeTrackedSubagentChildState({
        id: childID, agent: "general", runID: "resume-guard-run", time: { busy: now, idle: now - 10 },
      }));
      let holdRestore = false;
      const restoreGate = makeGate("restore");
      gateMethodOnce(ctx.session, "get", restoreGate, (input) => holdRestore && input.sessionID === childID);
      let restoreP: Promise<void> | undefined;
      try {
        await harness.broker.start();
        await harness.broker.hydrateReloadCancelledChildren();
        expect(broker.pendingReloadRuns.has(childID)).toBe(true);
        holdRestore = true;
        restoreP = harness.broker.restoreInterruptedRuns();
        await restoreGate.enteredPromise;
        expect(broker.childRuns.has(childID)).toBe(false);
        const evaluate = harness.hookRefs.evaluate!;
        const prepare = harness.hookRefs.context!;
        const beforeTool = harness.hookRefs.beforeTool!;
        const permEvent: any = { sessionID: childID, action: "edit", resources: ["src/index.ts"], effect: undefined };
        await evaluate(permEvent);
        expect(permEvent.effect).toBe("deny");
        expect(String(permEvent.message ?? "")).toMatch(/read-only OpenCode subagent/);
        const ctxEvent: any = { sessionID: childID, tools: { edit: {}, read: {} } };
        prepare(ctxEvent);
        expect(Object.keys(ctxEvent.tools)).toEqual(["read"]);
        await expect(beforeTool({ sessionID: childID, tool: "edit", args: { path: "src/index.ts" } })).rejects.toThrow(/blocked for read-only OpenCode subagent sessions/);
        await expect(beforeTool({ sessionID: childID, tool: "shell", args: { command: "agy status" } })).rejects.toThrow(/cannot invoke agy/);
        await expect(beforeTool({ sessionID: childID, tool: "shell", args: { command: "cat .env" } })).rejects.toThrow(/credential or secret/);
        await expect(beforeTool({ sessionID: childID, tool: "read", args: { path: ".env" } })).rejects.toThrow(/credential or secret/);
        await expect(beforeTool({ sessionID: childID, tool: "opencode_worktree", args: {} })).rejects.toThrow(/blocked by subagent safety policy/);
        restoreGate.release();
        await restoreP;
      } finally {
        holdRestore = false;
        restoreGate.release();
        await (restoreP ?? Promise.resolve()).catch(() => undefined);
        const child = harness.sessions.get(childID) as ChildState | undefined;
        if (child) {
          child.inFlightPrompts = 0;
          child.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "done" }] });
          flushWaiters(child);
        }
      }
    });
  });

  test("explore read-only fallback applies to reconciled and restored runs", async () => {
    const runExploreCase = async (
      childID: string, overrides: Record<string, unknown>, prepare: (harness: any, broker: any, child: ChildState) => void,
      run: (harness: any, broker: any, child: ChildState) => Promise<void>, finish?: (child: ChildState) => void,
    ) => {
      const harness = createHarness();
      const broker: any = harness.broker;
      const child = makeSubagentChildState({ id: childID, agent: "explore", model: { providerID: "openai", id: "gpt-5.4" }, inFlightPrompts: 1, ...overrides }) as ChildState;
      harness.sessions.set(childID, child);
      prepare(harness, broker, child);
      try { await run(harness, broker, child); } finally {
        child.inFlightPrompts = 0;
        finish?.(child);
        flushWaiters(child);
        await harness.broker.dispose();
        expect(harness.activeHooks).toBe(0);
      }
    };
    await runExploreCase("reconcile-explore-readonly", {
      metadata: { opencodeAgyClientSubagent: { runID: "reconcile-explore-run", parentSessionID: "p1", agent: "explore", model: "openai/gpt-5.4", description: "reconciled explore" } },
      time: { busy: Date.now() - 1_000, idle: Date.now() - 2_000 },
    }, (harness, broker, child) => { broker.ctx.session.list = async () => ({ data: [child] }); }, async (harness, broker, child) => {
      await harness.broker.start();
      await harness.broker.reconcileActiveRuns("p1");
      expect(harness.broker.isReadOnlyChildSession(child.id)).toBe(true);
      expect(broker.childRuns.get(child.id)?.readOnly).toBe(true);
      await expect(harness.hookRefs.beforeTool!({ sessionID: child.id, tool: "edit", args: { path: "src/index.ts" } })).rejects.toThrow(/blocked for read-only OpenCode subagent sessions/);
      child.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "done" }] });
      child.inFlightPrompts = 0;
      flushWaiters(child);
      const deadline = Date.now() + 2_000;
      while (harness.broker.hasActiveRuns("p1") && Date.now() < deadline) await yieldTick();
    });
    const now = Date.now();
    await runExploreCase("restore-explore-readonly", {
      metadata: { opencodeAgyClientSubagent: { parentSessionID: "p1", agent: "explore", runID: "restore-explore-run", model: "openai/gpt-5.4" } },
      time: { busy: now, idle: now - 10 },
    }, (harness, broker, child) => {
      const storageKey = broker.interruptedRunsStorageKey() as string;
      harness.store.set(storageKey, { savedAt: now, runs: [makeSubagentRunRecord({ runID: "restore-explore-run", childSessionID: child.id, agent: "explore", readOnly: false, description: "restored explore" })] });
    }, async (harness, broker, child) => {
      await harness.broker.start();
      await harness.broker.restoreInterruptedRuns();
      expect(broker.childRuns.get(child.id)?.readOnly).toBe(true);
      expect(harness.broker.isReadOnlyChildSession(child.id)).toBe(true);
      await expect(harness.hookRefs.beforeTool!({ sessionID: child.id, tool: "edit", args: { path: "src/index.ts" } })).rejects.toThrow(/blocked for read-only OpenCode subagent sessions/);
    }, (child) => { child.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "done" }] }); });
  });

  test("run rejects continuing a child session whose location moved outside the workspace", async () => {
    await withHarness(async (harness) => {
      const now = Date.now();
      const movedID = "moved-outside-child";
      const insideID = "inside-child";
      seedResumeChild(harness, movedID, "moved-run", {
        model: { providerID: "openai", id: "gpt-5.4" },
        state: { location: { directory: path.resolve(process.cwd(), "..") }, time: { idle: now - 1_000, updated: now - 1_000 } },
      });
      seedResumeChild(harness, insideID, "inside-run", {
        model: { providerID: "openai", id: "gpt-5.4" },
        state: { time: { idle: now - 1_000, updated: now - 1_000 } },
      });
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      const moved = await callSubagentTool(harness, "run", { description: "moved child", prompt: "work", sessionID: movedID });
      expect(moved.ok).toBe(false);
      expect(moved.errorCode).toBe("INVALID_INPUT");
      const inside = await callSubagentTool(harness, "run", { description: "inside child", prompt: "work", sessionID: insideID });
      expect(inside.ok).toBe(true);
    });
  });

  test("findPendingParentSubagentWork skips trailing system prompts and ignores running-state result tags", async () => {
    await withHarness(async (harness, ctx) => {
      const childID = "pending-tag-child";
      const now = Date.now();
      const child = makeTrackedSubagentChildState({
        id: childID, agent: "reviewer", description: "Tag task", time: { idle: now - 1_000, updated: now - 1_000 }, inFlightPrompts: 0,
      });
      harness.sessions.set(childID, child);
      ctx.session.list = async () => ({ data: [child] });
      const tag = (state: string) => `<background-result kind="subagent" sessionID="${childID}" state="${state}">done</background-result>`;
      const delivered = await harness.broker.findPendingParentSubagentWork("p1", {
        prompt: [
          { role: "user", content: [{ type: "text", text: tag("completed") }] },
          { role: "system", content: "trailing system note" },
        ],
      });
      expect(delivered).toEqual([]);
      const runningPrompt = await harness.broker.findPendingParentSubagentWork("p1", {
        prompt: [{ role: "user", content: [{ type: "text", text: tag("running") }] }],
      });
      expect(runningPrompt.map((r) => r.sessionID)).toEqual([childID]);
      const parent = harness.sessions.get("p1");
      parent.messages = [
        { type: "assistant", time: { created: now - 5_000 }, content: [{ type: "text", text: "working" }] },
        { type: "user", text: tag("running") },
      ];
      const runningContext = await harness.broker.findPendingParentSubagentWork("p1");
      expect(runningContext.map((r) => r.sessionID)).toEqual([childID]);
    });
  });
});

describe("SubagentBroker shell guard attached-option regressions", () => {
  test.each([
    ["grep -esecret .env", true],
    ["grep -Fsecret .env", true],
    ["grep -iefoo .env", true],
    ["Select-String -Pattern:secret .env", true],
    ["grep --pattern:secret .env", true],
    ["grep -e=secret .env", true],
    ["rg --hidden -g.env password .", true],
    ["rg -g*.env password .", true],
    ["rg --hidden -ig.env password .", true],
    ["rg --hidden --include=.env password .", true],
    ["Select-String -Path:.env foo", true],
    ["grep -esecret README.md", false],
    ["Select-String -Pattern:secret README.md", false],
    ["rg -g*.ts secret README.md", false],
  ])("hasSensitiveShellToken for %s", (command, expected) => {
    expect(hasSensitiveShellToken(command)).toBe(expected);
  });

  test.each([
    ["bash -c'agy status'", true],
    ["sh -lc'agy'", true],
    ['bash -c"agy acp"', true],
    ['env -S"agy acp"', true],
    ["env -S'echo hi; agy'", true],
    ["bash -c'echo agy'", false],
    ['env -S"echo agy"', false],
  ])("isAgyCommand for %s", (command, expected) => {
    expect(isAgyCommand(command)).toBe(expected);
  });
});

describe("SubagentBroker B33-B35 regressions", () => {
  function internalBroker(harness: BrokerHarness) {
    return harness.broker as unknown as {
      readonly ctx: any;
      interruptedRunsStorageKey(): string;
      reloadCancelledStorageKey(): string;
      readonly reloadCancelledChildren: Map<string, number>;
      readonly pendingReloadRuns: Map<string, unknown>;
      readonly settledChildren: Map<string, number>;
      readonly completedRuns: Map<string, unknown>;
      readonly childRuns: Map<string, unknown>;
      beginRun(...args: unknown[]): unknown;
      handleMcpRpc(
        cap: SubagentCapability,
        message: unknown,
        signal: AbortSignal,
      ): Promise<{ readonly content?: ReadonlyArray<{ readonly text?: string }>; readonly isError?: boolean }>;
    };
  }

  test("B33 dispose reload removes an unprompted child instead of detaching it orphaned", async () => {
    await withGatedChildRun(
      { description: "unprompted dispose task", prompt: "work", agent: "explore" },
      async ({ harness, childID }) => {
        const storageKey = interruptedKey(harness.broker);
        await harness.broker.dispose({ reason: "reload" });
        expect(harness.removedChildIDs.has(childID)).toBe(true);
        expect(harness.sessions.has(childID)).toBe(false);
        expect(harness.store.has(storageKey)).toBe(false);
        expect(internalBroker(harness).reloadCancelledChildren.has(childID)).toBe(false);
      },
      {
        configure: (ctx) => {
          ctx.session.wait = async () => {
            throw new Error("unsettled unprompted child");
          };
        },
      },
    );
  });

  test("B34a restoreInterruptedRuns drops concurrently claimed child and continues remaining entries", async () => {
    const childA = "b34a-child-a";
    const childB = "b34a-child-b";
    let claimed = false;
    await withBrokerHarness(async (harness) => {
      await harness.broker.restoreInterruptedRuns();
      expect(claimed).toBe(true);
      expect(brokerInternals(harness.broker).childRuns.has(childA)).toBe(true);
      expect(harness.promptedSeededChildIDs.has(childA)).toBe(false);
      expect(harness.promptedSeededChildIDs.has(childB)).toBe(true);
    }, process.cwd(), (ctx, harness) => {
      const now = Date.now();
      for (const [id, runID] of [[childA, "b34a-run-a"], [childB, "b34a-run-b"]] as const) {
        seedResumeChild(harness, id, runID, { state: { time: { idle: now - 1_000, updated: now - 1_000 } } });
      }
      seedInterruptedRuns(harness, harness.broker, [
        { runID: "b34a-run-a", childSessionID: childA, description: "claimed task" },
        { runID: "b34a-run-b", childSessionID: childB, description: "remaining task" },
      ]);
      const originalContext = ctx.session.context.bind(ctx.session);
      ctx.session.context = async (input: any) => {
        if (input.sessionID === childA && !claimed) {
          claimed = true;
          brokerInternals(harness.broker).beginRun(
            { parentSessionID: "p1", parentAgent: "build", cwd: process.cwd() },
            "concurrent claim",
            { id: "explore", model: { providerID: "openai", id: "gpt-5.4" }, readOnly: true, description: "" },
            { continueSessionID: childA, childSessionID: childA, detached: true },
          );
        }
        return originalContext(input);
      };
    });
  });

  async function runDisposeDuringRestoreAwait(mode: "bg-get" | "get" | "persist"): Promise<void> {
    await withHarness(async (harness, ctx) => {
      const broker = brokerInternals(harness.broker);
      const childID = `b34b-child-${mode}`;
      const now = Date.now();
      let syntheticCalls = 0;
      ctx.session.synthetic = async () => {
        syntheticCalls += 1;
      };
      const gate = makeGate(`b34b-${mode}`);
      const reloadKey = broker.reloadCancelledStorageKey() as string;
      let childGetCount = 0;
      let persistGated = false;
      let restoreP: Promise<void> | undefined;
      try {
        await harness.broker.start();
        const awaitingBackground = mode === "bg-get";
        harness.sessions.set(childID, makeTrackedSubagentChildState({
          id: childID, runID: `b34b-run-${mode}`, time: { created: now - 60_000, updated: now - 2_000, idle: now - 5_000 }, inFlightPrompts: 0,
        }));
        seedInterruptedRuns(harness, harness.broker, [{
          ...makeSubagentRunRecord({ runID: `b34b-run-${mode}`, childSessionID: childID, description: `b34b ${mode}` }),
          ...(awaitingBackground
            ? { awaitingBackground: true, backgroundJobs: [["shell:sh_b34b", { kind: "shell", label: "sleep", shellID: "sh_b34b" }]] }
            : {}),
        }], { savedAt: now - 1_000 });
        if (mode !== "persist") {
          gateMethodOnce(ctx.session, "get", gate, (input) => input.sessionID === childID && ++childGetCount === 2);
        } else {
          gateMethodOnce(ctx.storage, "set", gate, (key) => key === reloadKey && (persistGated = true));
        }

        restoreP = harness.broker.restoreInterruptedRuns();
        await gate.enteredPromise;
        if (mode === "persist") expect(persistGated).toBe(true);
        await harness.broker.dispose({ reason: "reload" });
        gate.release();
        await restoreP;
        await delay(25);
        expect(syntheticCalls).toBe(0);
        expect(broker.completedRuns.has(childID)).toBe(false);
      } finally {
        gate.release();
        await (restoreP ?? Promise.resolve()).catch(() => undefined);
      }
    });
  }

  test("B34b restoreInterruptedRuns stops after dispose during each awaited step", async () => {
    for (const mode of ["bg-get", "get", "persist"] as const) await runDisposeDuringRestoreAwait(mode);
  });

  test("B35a dropped pending reload run clears reload cancellation memory and persistence", async () => {
    const childID = "b35a-dropped-child";
    await withHarness(async (harness) => {
      const broker = brokerInternals(harness.broker);
      const workspaceKey = interruptedKey(harness.broker);
      const reloadKey = broker.reloadCancelledStorageKey() as string;
      harness.store.set(workspaceKey, {
        savedAt: Date.now(),
        runs: [makeSubagentRunRecord({ runID: "b35a-run", childSessionID: childID, description: "missing child" })],
      });
      await harness.broker.start();
      await harness.broker.hydrateReloadCancelledChildren();
      expect(broker.reloadCancelledChildren.has(childID)).toBe(true);
      expect(broker.pendingReloadRuns.has(childID)).toBe(true);
      expect(harness.store.has(reloadKey)).toBe(true);

      await harness.broker.restoreInterruptedRuns();
      expect(broker.reloadCancelledChildren.has(childID)).toBe(false);
      expect(broker.pendingReloadRuns.has(childID)).toBe(false);
      expect(harness.broker.shouldSuppressCancelledNotice(childID)).toBe(false);
      expect(harness.store.has(reloadKey)).toBe(false);
      expect(harness.store.has(workspaceKey)).toBe(false);
    });
  });

  test("B35b cancel pending reload run validates parent, cleans up, and interrupts the child", async () => {
    const childID = "b35b-pending-child";
    await withHarness(async (harness) => {
      const broker = brokerInternals(harness.broker);
      const workspaceKey = interruptedKey(harness.broker);
      const reloadKey = broker.reloadCancelledStorageKey() as string;
      await harness.broker.start();
      harness.sessions.set("p2", {
        id: "p2",
        agent: "build",
        model: { providerID: "agy-client", id: "gemini-4-neon" },
        location: { directory: process.cwd() },
        permissions: [],
      });
      seedResumeChild(harness, childID, "b35b-pending-run");
      seedInterruptedRuns(harness, harness.broker, [
        { runID: "b35b-pending-run", childSessionID: childID, description: "pending cancel task" },
      ]);
      await harness.broker.hydrateReloadCancelledChildren();
      expect(broker.pendingReloadRuns.has(childID)).toBe(true);
      expect(broker.reloadCancelledChildren.has(childID)).toBe(true);
      expect(harness.store.has(workspaceKey)).toBe(true);
      expect(harness.store.has(reloadKey)).toBe(true);

      const capP2 = await harness.broker.issueCapability("p2", process.cwd(), "build");
      const mismatch = await callSubagentRaw(internalBroker(harness), capP2, "cancel", { sessionID: childID }, { id: ++harness.nextRpcId });
      expect(mismatch.isError).toBe(true);
      expect(JSON.parse(mismatch.content?.[0]?.text ?? "{}").error?.code).toBe("INVALID_INPUT");
      expect(broker.pendingReloadRuns.has(childID)).toBe(true);
      expect(broker.reloadCancelledChildren.has(childID)).toBe(true);
      expect(harness.store.has(workspaceKey)).toBe(true);
      expect(harness.store.has(reloadKey)).toBe(true);

      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      const result = await callSubagentRaw(internalBroker(harness), harness.cap, "cancel", { sessionID: childID }, { id: ++harness.nextRpcId });
      expect(result.isError).not.toBe(true);
      expect((result.content ?? []).map((part) => part.text ?? "").join("\n")).toBe(
        `Cancelled OpenCode subagent child session "${childID}" (explore).`,
      );
      expect(broker.pendingReloadRuns.has(childID)).toBe(false);
      expect(broker.reloadCancelledChildren.has(childID)).toBe(false);
      expect(broker.settledChildren.has(childID)).toBe(true);
      expect(harness.broker.shouldSuppressCancelledNotice(childID)).toBe(false);
      expect(harness.store.has(workspaceKey)).toBe(false);
      expect(harness.store.has(reloadKey)).toBe(false);
      expect(harness.sessions.get(childID)?.outcome).toBe("interrupted");
    });
  });

  test("B35b cancel pending run during restore skips the resumed entry after the awaited step", async () => {
    await withHarness(async (harness, ctx) => {
      const broker = brokerInternals(harness.broker);
      const childID = "b35b-concurrent-child";
      const now = Date.now();
      let syntheticCalls = 0;
      let promptCalls = 0;
      ctx.session.synthetic = async () => {
        syntheticCalls += 1;
      };
      ctx.session.prompt = async () => {
        promptCalls += 1;
      };
      const gate = makeGate("b35b-context");
      gateMethodOnce(ctx.session, "context", gate, (input) => input.sessionID === childID);
      let restoreP: Promise<void> | undefined;
      try {
        await harness.broker.start();
        harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
        harness.sessions.set(childID, makeTrackedSubagentChildState({
          id: childID, runID: "b35b-concurrent-run", time: { idle: now - 5_000, updated: now - 2_000 }, inFlightPrompts: 0,
        }));
        const workspaceKey = interruptedKey(harness.broker);
        const reloadKey = broker.reloadCancelledStorageKey() as string;
        seedInterruptedRuns(harness, harness.broker, [
          { runID: "b35b-concurrent-run", childSessionID: childID, description: "concurrent cancel task" },
        ], { savedAt: now - 1_000 });
        await harness.broker.hydrateReloadCancelledChildren();
        expect(broker.pendingReloadRuns.has(childID)).toBe(true);

        restoreP = harness.broker.restoreInterruptedRuns();
        await gate.enteredPromise;
        const result = await callSubagentRaw(internalBroker(harness), harness.cap, "cancel", { sessionID: childID }, { id: ++harness.nextRpcId });
        expect(result.isError).not.toBe(true);
        expect((result.content ?? []).map((part) => part.text ?? "").join("\n")).toBe(
          `Cancelled OpenCode subagent child session "${childID}" (explore).`,
        );
        expect(broker.pendingReloadRuns.has(childID)).toBe(false);
        expect(broker.reloadCancelledChildren.has(childID)).toBe(false);
        expect(harness.store.has(workspaceKey)).toBe(false);
        expect(harness.store.has(reloadKey)).toBe(false);
        gate.release();
        await restoreP;
        expect(syntheticCalls).toBe(0);
        expect(promptCalls).toBe(0);
        expect(harness.broker.hasActiveRuns("p1")).toBe(false);
        expect(broker.childRuns.has(childID)).toBe(false);
      } finally {
        gate.release();
        await (restoreP ?? Promise.resolve()).catch(() => undefined);
      }
    });
  });

  test("B36 concurrent DISPOSED cancel preserves reload-detached child from CANCELLED cancel", async () => {
    await withHarness(async (harness, ctx) => {
      const broker = brokerInternals(harness.broker);
      const childID = "b36-preserve-child";
      const gate = makeGate("b36-dispose");
      let disposedP: Promise<void> | undefined;
      let cancelledP: Promise<void> | undefined;
      try {
        await harness.broker.start();
        harness.sessions.set(childID, makeTrackedSubagentChildState({ id: childID, runID: "b36-run", inFlightPrompts: 0 }));
        ctx.session.wait = async () => {
          throw new Error("unsettled child");
        };
        const run = broker.beginRun(
          { parentSessionID: "p1", parentAgent: "build", cwd: process.cwd() },
          "reload-detached task",
          { id: "explore", model: { providerID: "openai", id: "gpt-5.4" }, readOnly: true, description: "" },
          { childSessionID: childID, continueSessionID: childID, detached: true },
        );
        run.promptDispatched = true;
        const originalList = ctx.permission.list.bind(ctx.permission);
        let listCalls = 0;
        ctx.permission.list = async (input: any) => {
          listCalls += 1;
          if (listCalls === 1) {
            gate.markEntered();
            await gate.releasePromise;
          }
          return originalList(input);
        };
        disposedP = broker.cancelRun(run, "DISPOSED", "Subagent broker has been shut down", { removeIfUnsettled: false });
        await gate.enteredPromise;
        cancelledP = broker.cancelRun(run, "CANCELLED", "OpenCode subagent cancelled by request");
        await cancelledP;
        gate.release();
        await disposedP;
        expect(harness.removedChildIDs.has(childID)).toBe(false);
        expect(harness.sessions.has(childID)).toBe(true);
        expect(run.abortCode).toBe("DISPOSED");
      } finally {
        gate.release();
        await (cancelledP ?? Promise.resolve()).catch(() => undefined);
        await (disposedP ?? Promise.resolve()).catch(() => undefined);
      }
    });
  });

  test("B37a reconcileActiveRuns rejects Orchestrator parents", async () => {
    await withHarness(async (harness, ctx) => {
      const now = Date.now();
      const orchChildID = "b37a-orch-child";
      const orchChild = makeTrackedSubagentChildState({
        id: orchChildID, parentID: "p-orch", agent: "explore", title: "Orchestrator task",
        runID: "b37a-orch-run", description: "Orchestrator task", time: { busy: now - 1_000 },
      });
      harness.sessions.set("p-orch", {
        id: "p-orch",
        agent: "build",
        model: { providerID: "agy-client", id: "gemini-4-orchestrator" },
        location: { directory: process.cwd() },
        permissions: [],
      });
      harness.sessions.set(orchChildID, orchChild);
      ctx.session.list = async () => ({ data: [orchChild] });
      await harness.broker.start();
      await harness.broker.reconcileActiveRuns("p-orch");
      expect(harness.broker.listActiveRuns("p-orch")).toEqual([]);
      expect(harness.broker.isChildSession(orchChildID)).toBe(false);
    });
  });

  test("B37a reconcileActiveRuns rejects model-drifted children", async () => {
    await withHarness(async (harness, ctx) => {
      const now = Date.now();
      const makeChild = (id: string, model: { providerID: string; id: string }) => makeTrackedSubagentChildState({
        id, model, title: `Task ${id}`, description: `Task ${id}`,
        metadata: { opencodeAgyClientSubagent: { runID: `${id}-run`, parentSessionID: "p1", agent: "explore", description: `Task ${id}`, model: "openai/gpt-5.4" } },
        time: { busy: now - 1_000 },
      });
      const driftedChildID = "b37a-drifted-child";
      const validChildID = "b37a-valid-child";
      const driftedChild = makeChild(driftedChildID, { providerID: "openai", id: "gpt-5.5" });
      const validChild = makeChild(validChildID, { providerID: "openai", id: "gpt-5.4" });
      harness.sessions.set(driftedChildID, driftedChild);
      harness.sessions.set(validChildID, validChild);
      ctx.session.list = async () => ({ data: [driftedChild, validChild] });
      await harness.broker.start();
      await harness.broker.reconcileActiveRuns("p1");
      expect(harness.broker.listActiveRuns("p1")).toEqual([
        { sessionID: validChildID, agent: "explore", description: `Task ${validChildID}` },
      ]);
      expect(harness.broker.isChildSession(driftedChildID)).toBe(false);
      validChild.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "done" }] });
      validChild.inFlightPrompts = 0;
      flushWaiters(validChild);
      await waitForCondition(() => !harness.broker.hasActiveRuns("p1"));
    });
  });

  test("B37b restoreInterruptedRuns drops child outside parent directory inside workspace", async () => {
    await withTempDir("agy-subagent-b37b-", async (root) => {
      const parentDir = path.join(root, "parent");
      const siblingDir = path.join(root, "sibling");
      fs.mkdirSync(parentDir, { recursive: true });
      fs.mkdirSync(siblingDir, { recursive: true });
      const childID = "b37b-sibling-child";
      const now = Date.now();
      await withHarness(async (harness) => {
        const storageKey = interruptedKey(harness.broker);
        harness.sessions.get("p1").location = { directory: parentDir };
        seedResumeChild(harness, childID, "b37b-run", {
          model: { providerID: "openai", id: "gpt-5.4" },
          state: { location: { directory: siblingDir }, time: { idle: now - 5_000, updated: now - 2_000 } },
        });
        seedInterruptedRuns(harness, harness.broker, [
          { runID: "b37b-run", childSessionID: childID, parentCwd: parentDir, description: "sibling task" },
        ], { savedAt: now - 1_000 });
        await harness.broker.start();
        await harness.broker.restoreInterruptedRuns();
        expect(harness.promptedSeededChildIDs.has(childID)).toBe(false);
        expect(brokerInternals(harness.broker).childRuns.has(childID)).toBe(false);
        expect(harness.broker.hasActiveRuns("p1")).toBe(false);
        expect(harness.store.has(storageKey)).toBe(false);
      }, root);
    });
  });

  test("activeTurnModelID attaches Turn-1 subagent capability and run accepts unset model while rejecting drift", async () => {
    const providerCalls: string[] = [];
    await withHarness(async (harness) => {
      harness.sessions.get("p1").model = undefined;
      const server = await harness.broker.buildMcpServer("p1", process.cwd(), "build", "gemini-4-neon");
      expect(server).toBeDefined();
      expect(brokerInternals(harness.broker).mcpServer.capabilities.get("p1")?.activeTurnModelID).toBe("gemini-4-neon");
      expect(providerCalls).toEqual([]);
    }, { resolveSessionProviderID: async (sessionID) => { providerCalls.push(sessionID); return "openai"; } });

    await withHarness(async (harness) => {
      harness.sessions.get("p1").model = { providerID: "openai", id: "gpt-5.4" };
      const server = await harness.broker.buildMcpServer("p1", process.cwd(), "build", "gemini-4-neon");
      expect(server).toBeDefined();
      expect(brokerInternals(harness.broker).mcpServer.capabilities.get("p1")?.activeTurnModelID).toBe("gemini-4-neon");
    }, { resolveSessionProviderID: async () => "openai" });

    let runProviderCalls = 0;
    await withHarness(async (harness) => {
      harness.sessions.get("p1").model = undefined;
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build", "gemini-4-neon");
      const outcome = await callSubagentTool(harness, "run", { description: "turn 1 unset model", prompt: "do work", agent: "explore" });
      expect(outcome.ok).toBe(true);
      expect(outcome.errorCode).toBeNull();
      expect(runProviderCalls).toBe(0);
    }, {
      defaultModel: { providerID: "openai", id: "gpt-5.4" },
      resolveSessionProviderID: async () => { runProviderCalls += 1; return "openai"; },
    });

    await withHarness(async (harness) => {
      harness.sessions.get("p1").model = undefined;
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build", "gemini-4-neon");
      harness.sessions.get("p1").model = { providerID: "openai", id: "gpt-5.4" };
      const outcome = await callSubagentTool(harness, "run", { description: "explicit drift", prompt: "do work", agent: "explore" });
      expect(outcome).toEqual({ ok: false, childSessionID: null, errorCode: "PROVIDER_MISMATCH" });
    }, { resolveSessionProviderID: async () => "agy-client" });
  });

  test("buildMcpServer rejects Orchestrator activeTurnModelID with MODEL_UNSUPPORTED", async () => {
    for (const model of [undefined, { providerID: "agy-client", id: "gemini-4-neon" }]) {
      await withHarness(async (harness) => {
        harness.sessions.get("p1").model = model;
        let caught: any;
        try {
          await harness.broker.buildMcpServer("p1", process.cwd(), "build", "gemini-pro-orchestrator-neon");
        } catch (err) {
          caught = err;
        }
        expect(caught?.code).toBe("MODEL_UNSUPPORTED");
        expect(brokerInternals(harness.broker).mcpServer.capabilities.has("p1")).toBe(false);
      }, { resolveSessionProviderID: async () => "agy-client" });
    }
  });

  test("buildMcpServer without activeTurnModelID falls back to resolveSessionProviderID when session.model is unset", async () => {
    await withHarness(async (harness) => {
      harness.sessions.get("p1").model = undefined;
      const server = await harness.broker.buildMcpServer("p1", process.cwd(), "build");
      expect(server).toBeDefined();
      expect(brokerInternals(harness.broker).mcpServer.capabilities.get("p1")?.activeTurnModelID).toBeUndefined();
    }, { resolveSessionProviderID: async () => "agy-client" });

    await withHarness(async (harness) => {
      harness.sessions.get("p1").model = undefined;
      let caught: any;
      try { await harness.broker.buildMcpServer("p1", process.cwd(), "build"); } catch (err) { caught = err; }
      expect(caught?.code).toBe("PROVIDER_MISMATCH");
    }, { resolveSessionProviderID: async () => "openai" });

    const providerCalls: string[] = [];
    await withHarness(async (harness) => {
      harness.sessions.get("p1").model = { providerID: "openai", id: "gpt-5.4" };
      let caught: any;
      try { await harness.broker.buildMcpServer("p1", process.cwd(), "build"); } catch (err) { caught = err; }
      expect(caught?.code).toBe("PROVIDER_MISMATCH");
      expect(providerCalls).toEqual([]);
    }, { resolveSessionProviderID: async (sessionID) => { providerCalls.push(sessionID); return "agy-client"; } });
  });
});

describe("SubagentBroker B16-B18 shell guard regressions", () => {
  test.each([
    ["a\\\ngy status", true],
    ["a\\\r\ngy status", true],
    ["a`\ngy status", true],
    ["a`\r\ngy status", true],
    ['"a\\\ngy" status', true],
    ['"a`\ngy" status', true],
    ["echo 'a\\\ngy status'", false],
    ["echo 'a`\ngy status'", false],
  ])("B16 isAgyCommand strips shell line continuations for %j", (command, expected) => {
    expect(isAgyCommand(command)).toBe(expected);
  });

  test.each([
    ['cat ".\\\nenv"', true],
    ['cat ".\\\r\nenv"', true],
    ['cat ".`\nenv"', true],
    ['cat ".`\r\nenv"', true],
    ["cat .\\\nenv", true],
    ["cat .`\nenv", true],
    ["cat '.\\\nenv'", false],
    ["cat '.`\nenv'", false],
  ])("B16 hasSensitiveShellToken strips line continuations except in single quotes for %j", (command, expected) => {
    expect(hasSensitiveShellToken(command)).toBe(expected);
  });

  test.each([
    ["if agy status; then echo ok; fi", true],
    ["if true; then agy status; fi", true],
    ["for f in a b; do agy status; done", true],
    ["else agy status", true],
    ["elif agy status", true],
    ["! agy status", true],
    ["{ agy status; }", true],
    ["echo x | xargs agy status", true],
    ["xargs -0 agy status", true],
    ["xargs -I {} agy status", true],
    ['find . -name "*.ts" -exec agy status {} +', true],
    ["find . -exec agy status \\;", true],
    ["start agy status", true],
    ['start "" agy status', true],
    ["call agy status", true],
    ["if true; then echo agy; fi", false],
    ["xargs echo agy", false],
    ['start "" echo agy', false],
    ["find . -name agy", false],
  ])("B17 isAgyCommand detects wrappers and reserved words for %s", (command, expected) => {
    expect(isAgyCommand(command)).toBe(expected);
  });

  test.each([
    ["echo --pattern .env", true],
    ["echo --match .env", true],
    ["echo --regexp .env", true],
    ["echo -pattern .env", true],
    ["echo --pattern=.env", true],
    ["echo --pattern:.env", true],
    ['cmd --match ".env"', true],
    ['rg --pattern "credential" src/index.ts', false],
    ['rg --match "credential" src/index.ts', false],
    ["grep --regexp=credential src/index.ts", false],
    ["grep --pattern:credential src/index.ts", false],
    ["grep -pattern credential src/index.ts", false],
    ['rg -e "credential" src/index.ts', false],
  ])("B18 hasSensitiveShellToken applies pattern exemptions only to searches for %s", (command, expected) => {
    expect(hasSensitiveShellToken(command)).toBe(expected);
  });
});

describe("SubagentBroker B19-B21 regressions", () => {
  const encodePowerShell = (text: string) => Buffer.from(text, "utf16le").toString("base64");
  const encodedAgy = encodePowerShell("agy status");
  const encodedBenign = encodePowerShell("echo hello");
  const encodedSensitive = encodePowerShell("Get-Content .env");

  test.each([
    [`powershell -EncodedCommand ${encodedAgy}`, true],
    [`pwsh -NoProfile -enc ${encodedAgy}`, true],
    [`powershell -ec ${encodePowerShell("Write-Output hi; agy acp")}`, true],
    [`Start-Process -ArgumentList "-EncodedCommand ${encodedAgy}"`, true],
    [`powershell -EncodedCommand ${encodedBenign}`, false],
    ["powershell -EncodedCommand !!!", false],
    ["powershell -Command:", false],
    ["powershell -Command: agy status", false],
    ['Start-Process -ArgumentList "-Command agy status"', true],
    ['Start-Process powershell -ArgumentList "-Command agy status"', true],
    ['Start-Process -FilePath powershell -ArgumentList "-Command agy status"', true],
    ['Start-Process -Args "-Command agy status"', true],
    ['Start-Process -ArgumentList:"-Command agy status"', true],
    ['Start-Process -ArgumentList "-Command echo hi"', false],
    ['Start-Process -ArgumentList "-Command:"', false],
  ])("B19 isAgyCommand inspects PowerShell encoded and ArgumentList commands for %s", (command, expected) => {
    expect(isAgyCommand(command)).toBe(expected);
  });

  test.each([
    [`powershell -EncodedCommand ${encodedSensitive}`, true],
    ['Start-Process -ArgumentList "-Command cat .env"', true],
    [`powershell -EncodedCommand ${encodedBenign}`, false],
  ])("B19 hasSensitiveShellToken inspects PowerShell encoded and ArgumentList commands for %s", (command, expected) => {
    expect(hasSensitiveShellToken(command)).toBe(expected);
  });

  test("B20 issueCapability rejects a parent revoked during async validation", async () => {
    await withHarness(async (harness, ctx) => {
      const gate = makeGate("b20-issue");
      gateMethodOnce(ctx.session, "get", gate, (input) => input.sessionID === "p1");
      const pending = harness.broker.issueCapability("p1", process.cwd(), "build");
      const outcomeP = pending.then(() => ({ ok: true as const, code: "" }), (err: any) => ({ ok: false as const, code: err?.code }));
      try {
        await gate.enteredPromise;
        await harness.broker.revokeSession("p1");
        gate.release();
        const outcome = await outcomeP;
        expect(outcome.ok).toBe(false);
        expect(outcome.code).toBe("REVOKED");
        expect(brokerInternals(harness.broker).mcpServer.capabilities.has("p1")).toBe(false);
      } finally {
        gate.release();
        await outcomeP;
      }
    });
  });

  test("B20 buildMcpServer returns undefined when a parent is revoked during agent discovery", async () => {
    await withHarness(async (harness, ctx) => {
      const gate = makeGate("b20-build");
      gateMethodOnce(ctx.agent, "list", gate);
      const pending = harness.broker.buildMcpServer("p1", process.cwd(), "build");
      try {
        await gate.enteredPromise;
        await harness.broker.revokeSession("p1");
        gate.release();
        await expect(pending).resolves.toBeUndefined();
        expect(brokerInternals(harness.broker).mcpServer.capabilities.has("p1")).toBe(false);
      } finally {
        gate.release();
        await pending.catch(() => undefined);
      }
    });
  });

  test("B20 reconcileActiveRuns does not attach a child when the parent is revoked during parent validation", async () => {
    await withHarness(async (harness, ctx) => {
      const gate = makeGate("b20-reconcile");
      const childID = "b20-busy-child";
      const busyTs = Date.now();
      const child = makeTrackedSubagentChildState({
        id: childID, agent: "explore", runID: "b20-run", description: "busy reconciled child",
        time: { busy: busyTs, idle: busyTs - 10 },
      });
      harness.sessions.set(childID, child);
      ctx.session.list = async () => ({ data: [child] });
      gateMethodOnce(ctx.session, "get", gate, (input) => input.sessionID === "p1");
      const pending = harness.broker.reconcileActiveRuns("p1");
      try {
        await gate.enteredPromise;
        await harness.broker.revokeSession("p1");
        gate.release();
        await pending;
        expect(harness.broker.hasActiveRuns("p1")).toBe(false);
        expect(brokerInternals(harness.broker).childRuns.has(childID)).toBe(false);
      } finally {
        gate.release();
        await pending.catch(() => undefined);
      }
    });
  });

  test.each(["parent-interrupt", "revoke", "pending-clear"] as const)(
    "B21 restoreInterruptedRuns skips synthetic resume when %s occurs during an awaited step",
    async (action) => {
      await withHarness(async (harness, ctx) => {
        const broker = brokerInternals(harness.broker);
        const childID = `b21-${action}-child`;
        const now = Date.now();
        const gate = makeGate(`b21-${action}`);
        let syntheticCalls = 0;
        ctx.session.synthetic = async () => {
          syntheticCalls += 1;
        };
        ctx.session.prompt = async () => {
          syntheticCalls += 1;
        };
        gateMethodOnce(ctx.session, "context", gate, (input) => input.sessionID === childID);
        let restoreP: Promise<void> | undefined;
        try {
          await harness.broker.start();
          harness.sessions.set(childID, makeTrackedSubagentChildState({
            id: childID, runID: `b21-run-${action}`, time: { idle: now - 5_000, updated: now - 2_000 }, inFlightPrompts: 0,
          }));
          seedInterruptedRuns(harness, harness.broker, [
            { runID: `b21-run-${action}`, childSessionID: childID, description: `b21 ${action}` },
          ], { savedAt: now - 1_000 });
          await harness.broker.hydrateReloadCancelledChildren();
          expect(broker.pendingReloadRuns.has(childID)).toBe(true);
          restoreP = harness.broker.restoreInterruptedRuns();
          await gate.enteredPromise;
          if (action === "parent-interrupt") {
            await harness.broker.handleEvent({ type: "session.execution.interrupted", data: { sessionID: "p1", reason: "user" } });
          } else if (action === "revoke") {
            await harness.broker.revokeSession("p1");
          } else {
            broker.pendingReloadRuns.delete(childID);
          }
          gate.release();
          await restoreP;
          expect(syntheticCalls).toBe(0);
          expect(harness.broker.hasActiveRuns("p1")).toBe(false);
          expect(broker.childRuns.has(childID)).toBe(false);
        } finally {
          gate.release();
          await (restoreP ?? Promise.resolve()).catch(() => undefined);
        }
      });
    },
  );
});

describe("SubagentBroker B22-B23 regressions", () => {
  test.each(["cancelled", "failed"] as const)(
    "B22 persistInterruptedRuns drops a run %s while storage read is in flight",
    async (mode) => {
      await withHarness(async (harness, ctx) => {
        const broker = brokerInternals(harness.broker);
        const childID = `b22-${mode}-child`;
        const workspaceKey = interruptedKey(harness.broker);
        const gate = makeGate(`b22-${mode}`);
        gateMethodOnce(ctx.storage, "get", gate, (key) => key === workspaceKey);
        harness.sessions.set(childID, makeTrackedSubagentChildState({
          id: childID, runID: `b22-${mode}-run`, inFlightPrompts: 0,
          ...(mode === "failed" ? { outcome: "failed" as const } : {}),
        }));
        const run = broker.beginRun(
          { parentSessionID: "p1", parentAgent: "build", cwd: process.cwd() },
          `b22 ${mode} task`,
          { id: "explore", model: { providerID: "openai", id: "gpt-5.4" }, readOnly: true, description: "" },
          { runID: `b22-${mode}-run`, childSessionID: childID, continueSessionID: childID },
        );
        run.promptDispatched = true;
        let persistP: Promise<void> | undefined;
        try {
          persistP = harness.broker.persistInterruptedRuns({ reason: "reload" });
          await gate.enteredPromise;
          if (mode === "cancelled") await broker.cancelRun(run, "CANCELLED", "cancelled during persist");
          else await broker.completeBackgroundRun(run, childID, 0);
          gate.release();
          await persistP;
          expect(harness.store.has(workspaceKey)).toBe(false);
          expect(broker.childRuns.has(childID)).toBe(false);
        } finally {
          gate.release();
          await (persistP ?? Promise.resolve()).catch(() => undefined);
        }
      });
    },
  );

  test("B22 persist writes per-item savedAt when merging into an existing record", async () => {
    const oldSavedAt = Date.now() - 55_000;
    await withHarness(async (harness) => {
      const broker = brokerInternals(harness.broker);
      const storageKey = interruptedKey(harness.broker);
      const oldChildID = "b22-old-child";
      const newChildID = "b22-new-child";
      seedInterruptedRuns(harness, harness.broker, [
        { runID: "b22-old-run", childSessionID: oldChildID, description: "old entry" },
      ], { savedAt: oldSavedAt, reason: "reload" });
      const newRun = broker.beginRun(
        { parentSessionID: "p1", parentAgent: "build", cwd: process.cwd() },
        "new entry",
        { id: "explore", model: { providerID: "openai", id: "gpt-5.4" }, readOnly: true, description: "" },
        { runID: "b22-new-run", childSessionID: newChildID, continueSessionID: newChildID },
      );
      newRun.promptDispatched = true;
      const mergeAt = Date.now();
      await harness.broker.persistInterruptedRuns({ reason: "reload" });
      const stored = harness.store.get(storageKey) as { runs?: Array<Record<string, unknown>> };
      const oldItem = stored.runs?.find((item) => item.childSessionID === oldChildID);
      const newItem = stored.runs?.find((item) => item.childSessionID === newChildID);
      expect(oldItem?.savedAt).toBe(oldSavedAt);
      expect(typeof newItem?.savedAt).toBe("number");
      expect(newItem?.savedAt as number).toBeGreaterThanOrEqual(mergeAt);
    });
  });

  test("B22 restoreInterruptedRuns evaluates each item savedAt against the TTL", async () => {
    await withHarness(async (harness, ctx) => {
      const now = Date.now();
      const oldSavedAt = now - 55_000;
      const oldChildID = "b22-ttl-old-child";
      const newChildID = "b22-ttl-new-child";
      const storageKey = interruptedKey(harness.broker);
      const resumed: string[] = [];
      const realDateNow = Date.now;
      let reloaded: SubagentBroker | undefined;
      seedResumeChild(harness, oldChildID, "b22-ttl-old-run", { state: { time: { idle: now - 1_000, updated: now - 1_000 } } });
      seedResumeChild(harness, newChildID, "b22-ttl-new-run", { state: { time: { idle: now - 1_000, updated: now - 1_000 } } });
      harness.store.set(storageKey, {
        savedAt: oldSavedAt,
        updatedAt: now - 1_000,
        reason: "reload",
        runs: [
          makeSubagentRunRecord({ runID: "b22-ttl-old-run", childSessionID: oldChildID, description: "expired entry", savedAt: oldSavedAt }),
          makeSubagentRunRecord({ runID: "b22-ttl-new-run", childSessionID: newChildID, description: "fresh entry", savedAt: now - 1_000 }),
        ],
      });
      try {
        ctx.session.synthetic = async ({ sessionID }: { readonly sessionID: string }) => {
          resumed.push(sessionID);
          harness.sessions.get(sessionID)?.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "resumed done" }] });
        };
        Date.now = () => now + 10_000;
        reloaded = new SubagentBroker(ctx, process.cwd());
        await reloaded.restoreInterruptedRuns();
        Date.now = realDateNow;
        expect(resumed).toEqual([newChildID]);
        expect(harness.store.has(storageKey)).toBe(false);
        await waitForCondition(() => !reloaded!.hasActiveRuns("p1"));
      } finally {
        Date.now = realDateNow;
        await reloaded?.dispose().catch(() => undefined);
      }
    });
  });

  test.each([
    ["metadata", { metadata: { "agy-client": { localStatus: true } } }],
    ["providerMetadata", { providerMetadata: { "agy-client": { localStatus: true } } }],
    ["native", { native: { "agy-client": { localStatus: true } } }],
  ])("B23 waitForChild ignores localStatus assistant replies via %s", async (_label, localFields) => {
    await withHarness(async (harness, ctx) => {
      const childID = "b23-local-status-child";
      const child = makeSubagentChildState({
        id: childID,
        parentID: "p1",
        agent: "explore",
        model: { providerID: "openai", id: "gpt-5.4" },
        time: { updated: 1000 },
      });
      harness.sessions.set(childID, child);
      ctx.session.wait = async () => {};
      ctx.session.get = async () => ({ ...child, time: { updated: 1000 } });
      ctx.session.context = async () => [
        { type: "assistant", finish: "stop", content: [{ type: "text", text: "task output" }] },
        { type: "assistant", finish: "stop", content: [{ type: "text", text: "local status notice" }], ...localFields },
      ];
      const run = {
        agent: "explore",
        model: { providerID: "openai", id: "gpt-5.4" },
        controller: new AbortController(),
        backgroundJobs: new Map(),
        activeJobs: new Map(),
        persistentShellIds: new Set(),
        awaitingBackground: false,
      };
      const text = await brokerInternals(harness.broker).waitForChild(run, childID, 0);
      expect(text).toBe("task output");
    });
  });

  test.each(["reload", "shutdown"] as const)(
    "B23 settleChild honors preserveUnsettled toggled by %s while waiting",
    async (reason) => {
      await withHarness(async (harness, ctx) => {
        const broker = brokerInternals(harness.broker);
        const childID = `b23-preserve-${reason}`;
        const gate = makeGate(`b23-${reason}`);
        harness.sessions.set(childID, makeTrackedSubagentChildState({
          id: childID, runID: `b23-${reason}-run`, model: { providerID: "agy-client", id: "gemini-4-neon" }, inFlightPrompts: 0,
        }));
        ctx.session.wait = async () => {
          gate.markEntered();
          await gate.releasePromise;
          throw new Error("unsettled child");
        };
        const run = broker.beginRun(
          { parentSessionID: "p1", parentAgent: "build", cwd: process.cwd() },
          `b23 ${reason} task`,
          { id: "explore", model: { providerID: "agy-client", id: "gemini-4-neon" }, readOnly: true, description: "" },
          { runID: `b23-${reason}-run`, childSessionID: childID, continueSessionID: childID },
        );
        run.promptDispatched = true;
        let cancelP: Promise<void> | undefined;
        let disposeP: Promise<void> | undefined;
        try {
          cancelP = broker.cancelRun(run, "CANCELLED", "cancelled while settling");
          await gate.enteredPromise;
          disposeP = harness.broker.dispose({ reason });
          await waitForCondition(() => run.preserveUnsettled === true);
          gate.release();
          await Promise.allSettled([cancelP, disposeP]);
          expect(harness.removedChildIDs.has(childID)).toBe(false);
          expect(harness.sessions.has(childID)).toBe(true);
          expect(run.childSettled).toBe(true);
        } finally {
          gate.release();
          await Promise.allSettled([cancelP ?? Promise.resolve(), disposeP ?? Promise.resolve()]);
        }
      });
    },
  );

  test("evaluate permission hook ignores non-string resources and allows in-workspace read", async () => {
    await withGatedChildRun({ description: "non-string resources", prompt: "inspect", agent: "explore" }, async ({ harness, childID }) => {
      const evaluate = harness.hookRefs.evaluate;
      expect(typeof evaluate).toBe("function");
      const event: any = { sessionID: childID, action: "read", resources: [null, 123, {}, "README.md"], effect: undefined };
      await expect(evaluate!(event)).resolves.toBeUndefined();
      expect(event.effect).toBe("allow");
    });
  });

  test("agent catalog invalidation drops stale in-flight discovery and next lookup fetches fresh agents", async () => {
    await withHarness(async (harness, ctx) => {
      const broker = brokerInternals(harness.broker);
      let calls = 0;
      let started = false;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      ctx.agent.list = async () => {
        calls += 1;
        if (calls === 1) {
          started = true;
          await gate;
          return { data: [{ id: "stale-agent", mode: "subagent", model: { providerID: "openai", id: "gpt-5.4" } }] };
        }
        return { data: [{ id: "fresh-agent", mode: "subagent", model: { providerID: "openai", id: "gpt-5.4" } }] };
      };
      const staleDiscovery = broker.discoverAgentCatalog(process.cwd());
      await waitForCondition(() => started);
      await harness.broker.handleEvent({ type: "agent.updated" });
      release();
      const stale = await staleDiscovery;
      expect(stale.subagents.has("stale-agent")).toBe(true);
      expect(broker.agentCatalogCache.size).toBe(0);
      const fresh = await broker.discoverAgentCatalog(process.cwd());
      expect(fresh.subagents.has("fresh-agent")).toBe(true);
      expect(fresh.subagents.has("stale-agent")).toBe(false);
      expect(calls).toBe(2);
      expect(broker.agentCatalogCache.size).toBe(1);
    });
  });
});

describe("SubagentBroker bridge perf regressions", () => {
  test("persistReloadCancelledChildren serializes concurrent writes and keeps the latest snapshot", async () => {
    await withHarness(async (harness, ctx) => {
      const broker = brokerInternals(harness.broker);
      const reloadKey = broker.reloadCancelledStorageKey() as string;
      const gate = makeGate("reload-persist-serial");
      const snapshots: Array<Array<[string, number]>> = [];
      const originalSet = ctx.storage.set.bind(ctx.storage);
      let gated = false;
      ctx.storage.set = async (key: string, value: unknown) => {
        if (key === reloadKey) {
          const entries = (value as { entries?: Array<[string, number]> }).entries ?? [];
          snapshots.push(entries.map(([id, ts]) => [id, ts]));
          if (!gated) {
            gated = true;
            gate.markEntered();
            await gate.releasePromise;
          }
        }
        return originalSet(key, value);
      };
      const now = Date.now();
      broker.reloadCancelledChildren.set("child-a", now);
      const first = broker.persistReloadCancelledChildren() as Promise<void>;
      await gate.enteredPromise;
      broker.reloadCancelledChildren.set("child-b", now + 1);
      const second = broker.persistReloadCancelledChildren() as Promise<void>;
      await yieldTick();
      expect(snapshots).toHaveLength(1);
      gate.release();
      await Promise.all([first, second]);
      expect(snapshots.map((entries) => entries.map(([id]) => id))).toEqual([["child-a"], ["child-b", "child-a"]]);
      const stored = harness.store.get(reloadKey) as { entries: Array<[string, number]> };
      expect(stored.entries.map(([id]) => id)).toEqual(["child-b", "child-a"]);
    });
  });

  test("childStepOutputMatcher short-circuits candidates without .system_generated", async () => {
    await withTempDir("agy-step-guard-", async (root) => {
      const fakeHome = path.join(root, "home");
      const acpId = "acp-guard-12345678";
      const stepFile = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", acpId, ".system_generated", "steps", "1", "output.txt");
      const plainFile = path.join(root, "src", "index.ts");
      fs.mkdirSync(path.dirname(stepFile), { recursive: true });
      fs.writeFileSync(stepFile, "ok");
      await withHarness(async (harness) => {
        const broker = harness.broker;
        const run = {
          childSessionID: "child-guard",
          parentCwd: root,
          model: { providerID: "agy-client", id: "gemini-3-pro" },
        };
        type StepGuardBroker = {
          childStepOutputMatcher(run: typeof run): ((candidate: string) => boolean) | undefined;
          buildShellStepOutputMatcher(run: typeof run, commands: readonly string[]): Promise<(candidate: string) => boolean>;
        };
        const guardBroker = broker as unknown as StepGuardBroker;
        const matcher = guardBroker.childStepOutputMatcher(run);
        if (!matcher) throw new Error("expected child step output matcher");
        const resolveSpy = spyOn(path, "resolve");
        try {
          expect(matcher(plainFile)).toBe(false);
          expect(resolveSpy.mock.calls.some((args) => args.some((arg) => typeof arg === "string" && arg.includes("index.ts")))).toBe(false);
        } finally {
          resolveSpy.mockRestore();
        }
        expect(matcher(stepFile)).toBe(true);
        const shellGuard = await guardBroker.buildShellStepOutputMatcher(run, [`cat "${plainFile}"`]);
        expect(shellGuard(plainFile)).toBe(false);
      }, { root, homeDir: fakeHome, getChildAcpSessionID: () => acpId });
    });
  });

  test("restoreInterruptedRuns preserves deterministic claim order across multiple persisted runs", async () => {
    await withHarness(async (harness, ctx) => {
      await harness.broker.start();
      const childA = "order-child-a";
      const childB = "order-child-b";
      seedResumeChild(harness, childA, "order-run-a");
      seedResumeChild(harness, childB, "order-run-b");
      seedInterruptedRuns(harness, harness.broker, [
        { runID: "order-run-a", childSessionID: childA, description: "first ordered task" },
        { runID: "order-run-b", childSessionID: childB, description: "second ordered task" },
      ]);
      const order: string[] = [];
      const originalSynthetic = ctx.session.synthetic.bind(ctx.session);
      ctx.session.synthetic = async (input: any) => {
        order.push(input.sessionID);
        return originalSynthetic(input);
      };
      const originalGet = ctx.session.get.bind(ctx.session);
      ctx.session.get = async (input: any) => {
        if (input?.sessionID === childA) await delay(30);
        return originalGet(input);
      };
      await harness.broker.restoreInterruptedRuns();
      expect(order).toEqual([childA, childB]);
      await waitForCondition(() => !harness.broker.hasActiveRuns("p1"));
    });
  });
});

describe("SubagentBroker Wave 1 security and reliability regressions", () => {
  test("evaluatePermission denies when child permission evaluation throws", async () => {
    await withGatedChildRun({ description: "permission error", prompt: "inspect", agent: "explore" }, async ({ harness, childID }) => {
      const internal = brokerInternals(harness.broker);
      const spy = spyOn(internal, "isDeniedAction").mockImplementation(() => {
        throw new Error("unexpected permission failure");
      });
      try {
        const event: any = { sessionID: childID, action: "read", resources: ["README.md"], effect: undefined };
        await internal.evaluatePermission(event);
        expect(event.effect).toBe("deny");
        expect(event.message).toBe("OpenCode subagent permission could not be verified.");
      } finally {
        spy.mockRestore();
      }
    });
  });

  test("restoreInterruptedRuns compares child idle time against per-item savedAt in merged records", async () => {
    await withHarness(async (harness, ctx) => {
      const now = Date.now();
      const storageKey = interruptedKey(harness.broker);
      const childID = "wave1-item-savedat-child";
      const syntheticCalls: string[] = [];
      seedResumeChild(harness, childID, "wave1-item-savedat-run", {
        state: {
          messages: [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "done" }] }],
          outcome: "succeeded",
          time: { created: now - 300_000, updated: now - 20_000, busy: now - 30_000, idle: now - 20_000 },
        },
      });
      ctx.session.synthetic = async ({ sessionID }: { readonly sessionID: string }) => {
        syntheticCalls.push(sessionID);
        harness.sessions.get(sessionID)?.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "resumed done" }] });
      };
      seedInterruptedRuns(harness, harness.broker, [
        makeSubagentRunRecord({ runID: "wave1-old-run", childSessionID: "wave1-missing-old-child", description: "older merged entry", savedAt: now - 50_000 }),
        makeSubagentRunRecord({ runID: "wave1-item-savedat-run", childSessionID: childID, description: "fresh merged entry", savedAt: now - 10_000 }),
      ], { savedAt: now - 50_000, reason: "reload" });
      const reloaded = new SubagentBroker(ctx, process.cwd());
      try {
        await reloaded.restoreInterruptedRuns();
        expect(syntheticCalls).toEqual([childID]);
        await waitForCondition(() => !reloaded.hasActiveRuns("p1"));
      } finally {
        await reloaded.dispose();
      }
    });
  });

  test("handleEvent drops matching pending reload runs on child delete, model change, and failure", async () => {
    const cases: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ["session.deleted", {}],
      ["session.model.selected", { model: { providerID: "openai", id: "gpt-5.4-mini" } }],
      ["session.failed", {}],
    ];
    for (const [type, extra] of cases) {
      await withHarness(async (harness) => {
        const internal = brokerInternals(harness.broker);
        const childID = `wave1-${type.replaceAll(".", "-")}`;
        const storageKey = interruptedKey(harness.broker);
        seedInterruptedRuns(harness, harness.broker, [
          { runID: `${childID}-run`, childSessionID: childID, description: "pending reload task", savedAt: Date.now() },
        ]);
        await harness.broker.hydrateReloadCancelledChildren();
        expect(internal.pendingReloadRuns.has(childID)).toBe(true);
        await harness.broker.handleEvent({ type, data: { sessionID: childID, ...extra } });
        expect(internal.pendingReloadRuns.has(childID)).toBe(false);
        expect(internal.reloadCancelledChildren.has(childID)).toBe(false);
        expect(harness.store.has(storageKey)).toBe(false);
      });
    }
  });
});

describe("SubagentBroker unsettled child guards", () => {
  const model = { providerID: "agy-client", id: "gemini-4-neon" };
  const beginUnsettledRun = (broker: any, childID: string, options?: { readonly readOnly?: boolean }) => broker.beginRun(
    { parentSessionID: "p1", parentAgent: "build", cwd: process.cwd() },
    `unsettled ${childID}`,
    { id: "explore", model, readOnly: options?.readOnly ?? true, description: "" },
    { runID: `${childID}-run`, childSessionID: childID, continueSessionID: childID },
  );
  const failSettle = (ctx: any) => {
    ctx.session.wait = async () => { throw new Error("wait failed"); };
    ctx.session.remove = async () => { throw new Error("remove failed"); };
  };

  test.each([undefined, { removeIfUnsettled: false }])("a failed settle with options %p keeps guards until session.deleted", async (options) => {
    await withHarness(async (harness, ctx) => {
      const broker = brokerInternals(harness.broker);
      const childID = "unsettled-guard-child";
      failSettle(ctx);
      await broker.cancelRun(beginUnsettledRun(broker, childID), "CANCELLED", "cancelled while child still running", options);
      expect(broker.childRuns.has(childID)).toBe(false);
      expect(harness.broker.isChildSession(childID)).toBe(true);
      expect(harness.broker.isReadOnlyChildSession(childID)).toBe(true);
      expect(harness.broker.ownsChildSession("p1", childID)).toBe(true);

      const event: Record<string, unknown> = { sessionID: childID, action: "edit", resources: ["src/index.ts"] };
      await broker.evaluatePermission(event);
      expect(event.effect).toBe("deny");
      await expect(broker.beforeTool({ sessionID: childID, tool: "edit", args: { path: "src/index.ts" } })).rejects.toThrow("read-only");

      await harness.broker.handleEvent({ type: "session.deleted", data: { sessionID: childID } });
      expect(harness.broker.isChildSession(childID)).toBe(false);
    });
  });

  test("a successful wait or remove leaves no guard", async () => {
    for (const settledBy of ["wait", "remove"] as const) {
      await withHarness(async (harness, ctx) => {
        const broker = brokerInternals(harness.broker);
        failSettle(ctx);
        ctx.session[settledBy] = async () => {};
        await broker.cancelRun(beginUnsettledRun(broker, "settled-child"), "CANCELLED", "cancelled");
        expect(harness.broker.isChildSession("settled-child")).toBe(false);
      });
    }
  });

  test("a settle that succeeds after the run was finished elsewhere releases the interim guard", async () => {
    await withHarness(async (harness, ctx) => {
      const broker = brokerInternals(harness.broker);
      const gate = makeGate("late-settle");
      ctx.session.wait = async () => { gate.markEntered(); await gate.releasePromise; };
      const run = beginUnsettledRun(broker, "late-settle-child");
      const cancelTask = broker.cancelRun(run, "CANCELLED", "cancelled");
      await gate.enteredPromise;
      broker.finishRun(run);
      expect(harness.broker.isChildSession("late-settle-child")).toBe(true);
      gate.release();
      await cancelTask;
      expect(harness.broker.isChildSession("late-settle-child")).toBe(false);
    });
  });

  test("session.deleted clears an older guard while a new run is active, and a pending settle does not restore it", async () => {
    await withHarness(async (harness, ctx) => {
      const broker = brokerInternals(harness.broker);
      const childID = "deleted-active-child";
      failSettle(ctx);
      await broker.cancelRun(beginUnsettledRun(broker, childID), "CANCELLED", "cancelled");
      expect(broker.unsettledChildGuards.has(childID)).toBe(true);

      const gate = makeGate("deleted-active");
      ctx.session.wait = async () => { gate.markEntered(); await gate.releasePromise; throw new Error("wait failed"); };
      const run = beginUnsettledRun(broker, childID, { readOnly: false });
      const cancelTask = broker.cancelRun(run, "CANCELLED", "cancelled again");
      await gate.enteredPromise;
      const deleteTask = harness.broker.handleEvent({ type: "session.deleted", data: { sessionID: childID } });
      expect(broker.unsettledChildGuards.has(childID)).toBe(false);
      gate.release();
      await Promise.all([cancelTask, deleteTask]);
      expect(harness.broker.isChildSession(childID)).toBe(false);
    });
  });

  test("guards expire after the TTL and the oldest are evicted past the size cap", async () => {
    await withHarness(async (harness, ctx) => {
      const broker = brokerInternals(harness.broker);
      failSettle(ctx);
      const now = Date.now();
      const clock = spyOn(Date, "now").mockImplementation(() => now);
      try {
        broker.finishRun(beginUnsettledRun(broker, "ttl-child"));
        clock.mockImplementation(() => now + 60 * 60_000);
        expect(harness.broker.isChildSession("ttl-child")).toBe(true);
        clock.mockImplementation(() => now + 60 * 60_000 + 1);
        expect(harness.broker.isChildSession("ttl-child")).toBe(false);
        expect(harness.broker.ownsChildSession("p1", "ttl-child")).toBe(false);
        for (let i = 0; i <= 100; i += 1) broker.finishRun(beginUnsettledRun(broker, `cap-child-${i}`));
        expect(broker.unsettledChildGuards.size).toBe(100);
        expect(harness.broker.isChildSession("cap-child-0")).toBe(false);
        expect(harness.broker.isChildSession("cap-child-100")).toBe(true);
      } finally {
        clock.mockRestore();
      }
    });
  });
});

describe("SubagentBroker reload awareness", () => {
  test("waitForHydration resolves immediately when idle and waits for in-flight hydration", async () => {
    await withHarness(async (harness, ctx) => {
      await harness.broker.waitForHydration();
      const broker = brokerInternals(harness.broker);
      const reloadKey = broker.reloadCancelledStorageKey() as string;
      const gate = makeGate("wait-hydration");
      const originalGet = ctx.storage.get.bind(ctx.storage);
      ctx.storage.get = async (key: string) => {
        if (key === reloadKey) {
          gate.markEntered();
          await gate.releasePromise;
        }
        return originalGet(key);
      };
      const hydrateTask = harness.broker.hydrateReloadCancelledChildren();
      await gate.enteredPromise;
      let waited = false;
      const waitTask = harness.broker.waitForHydration().then(() => {
        waited = true;
      });
      await yieldTick();
      expect(waited).toBe(false);
      gate.release();
      await Promise.all([hydrateTask, waitTask]);
      expect(waited).toBe(true);
    });
  });

  test("cancelledNoticeSuppressionReason returns reload for pendingReloadRuns omitted from reloadCancelledChildren", async () => {
    await withHarness(async (harness) => {
      const internal = brokerInternals(harness.broker);
      const childID = "pending-awaiting-bg-child";
      seedInterruptedRuns(harness, harness.broker, [
        { ...makeSubagentRunRecord({ runID: "pending-awaiting-bg-run", childSessionID: childID, description: "waiting bg" }), awaitingBackground: true },
      ], { reason: "reload" });
      await harness.broker.hydrateReloadCancelledChildren();
      expect(internal.reloadCancelledChildren.has(childID)).toBe(false);
      expect(internal.pendingReloadRuns.has(childID)).toBe(true);
      expect(harness.broker.cancelledNoticeSuppressionReason(childID)).toBe("reload");
    });
  });

  test("hydrateReloadCancelledChildren tracks resumedRunOrigin and announcement state without altering listActiveRuns", async () => {
    const cases: ReadonlyArray<{ readonly reason: "reload" | "shutdown"; readonly expected: "reload" | "restart"; readonly childID: string; readonly description: string; readonly selective: boolean }> = [
      { reason: "reload", expected: "reload", childID: "hydrate-origin-reload", description: "reload task", selective: true },
      { reason: "shutdown", expected: "restart", childID: "hydrate-origin-restart", description: "restart task", selective: false },
    ];
    for (const entry of cases) {
      await withHarness(async (harness) => {
        seedInterruptedRuns(harness, harness.broker, [
          makeSubagentRunRecord({ runID: `${entry.childID}-run`, childSessionID: entry.childID, description: entry.description }),
        ], { reason: entry.reason });
        await harness.broker.hydrateReloadCancelledChildren();
        expect(harness.broker.listActiveRuns("p1")).toEqual([{ sessionID: entry.childID, agent: "explore", description: entry.description }]);
        expect(harness.broker.resumedRunOrigin(entry.childID)).toBe(entry.expected);
        expect(harness.broker.hasUnannouncedResumedRuns("p1")).toBe(true);
        expect(harness.broker.hasUnannouncedResumedRuns("other-parent")).toBe(false);
        if (entry.selective) {
          harness.broker.markResumedRunsAnnounced("p1", ["other-child"]);
          expect(harness.broker.hasUnannouncedResumedRuns("p1")).toBe(true);
          harness.broker.markResumedRunsAnnounced("p1", [entry.childID]);
        } else {
          harness.broker.markResumedRunsAnnounced("p1");
        }
        expect(harness.broker.hasUnannouncedResumedRuns("p1")).toBe(false);
      });
    }
  });

  test("restoreInterruptedRuns and reconcileActiveRuns preserve resumedFrom and resumedAnnounced on live runs", async () => {
    {
      await withHarness(async (harness, ctx) => {
        const now = Date.now();
        const childID = "branch-b-busy-child";
        const internal = brokerInternals(harness.broker);
        seedResumeChild(harness, childID, "branch-b-busy-run", {
          state: {
            messages: [],
            time: { created: now - 60_000, updated: now - 5_000, busy: now - 5_000 },
          },
        });
        seedInterruptedRuns(harness, harness.broker, [
          makeSubagentRunRecord({ runID: "branch-b-busy-run", childSessionID: childID, description: "busy restart task", savedAt: now - 10_000 }),
        ], { savedAt: now - 10_000, reason: "shutdown" });
        const waitGate = makeGate("branch-b-wait");
        let released = false;
        const originalWait = ctx.session.wait.bind(ctx.session);
        const originalGet = ctx.session.get.bind(ctx.session);
        ctx.session.wait = async (input: any) => {
          if (input?.sessionID === childID && !released) {
            waitGate.markEntered();
            await waitGate.releasePromise;
          }
          return originalWait(input);
        };
        ctx.session.get = async (input: any) => {
          const info = await originalGet(input);
          if (input?.sessionID === childID && released && info) {
            return { ...info, outcome: "succeeded", time: { ...info.time, idle: Date.now() } };
          }
          return info;
        };
        await harness.broker.hydrateReloadCancelledChildren();
        harness.broker.markResumedRunsAnnounced("p1", [childID]);
        expect(harness.broker.hasUnannouncedResumedRuns("p1")).toBe(false);
        const restoreTask = harness.broker.restoreInterruptedRuns();
        await waitGate.enteredPromise;
        expect(internal.pendingReloadRuns.has(childID)).toBe(false);
        expect(harness.broker.resumedRunOrigin(childID)).toBe("restart");
        expect(harness.broker.hasUnannouncedResumedRuns("p1")).toBe(false);
        expect(internal.childRuns.get(childID)?.resumedAnnounced).toBe(true);
        released = true;
        waitGate.release();
        await restoreTask;
        await waitForCondition(() => !harness.broker.hasActiveRuns("p1"));
      });
    }

    {
      await withHarness(async (harness, ctx) => {
        const now = Date.now();
        const childID = "branch-d-reload-child";
        const internal = brokerInternals(harness.broker);
        seedResumeChild(harness, childID, "branch-d-reload-run");
        seedInterruptedRuns(harness, harness.broker, [
          makeSubagentRunRecord({ runID: "branch-d-reload-run", childSessionID: childID, description: "synthetic reload task", savedAt: now - 5_000 }),
        ], { savedAt: now - 5_000, reason: "reload" });
        const waitGate = makeGate("branch-d-wait");
        let syntheticSent = false;
        const originalSynthetic = ctx.session.synthetic.bind(ctx.session);
        const originalWait = ctx.session.wait.bind(ctx.session);
        ctx.session.synthetic = async (input: any) => {
          if (input?.sessionID === childID) syntheticSent = true;
          return originalSynthetic(input);
        };
        ctx.session.wait = async (input: any) => {
          if (input?.sessionID === childID && syntheticSent) {
            waitGate.markEntered();
            await waitGate.releasePromise;
          }
          return originalWait(input);
        };
        await harness.broker.hydrateReloadCancelledChildren();
        const restoreTask = harness.broker.restoreInterruptedRuns();
        await waitGate.enteredPromise;
        expect(internal.pendingReloadRuns.has(childID)).toBe(false);
        expect(harness.broker.resumedRunOrigin(childID)).toBe("reload");
        expect(harness.broker.hasUnannouncedResumedRuns("p1")).toBe(true);
        harness.broker.markResumedRunsAnnounced("p1", [childID]);
        expect(harness.broker.hasUnannouncedResumedRuns("p1")).toBe(false);
        waitGate.release();
        await restoreTask;
        await waitForCondition(() => !harness.broker.hasActiveRuns("p1"));
      });
    }

    {
      await withHarness(async (harness, ctx) => {
        const now = Date.now();
        const childID = "reconcile-busy-child";
        const internal = brokerInternals(harness.broker);
        seedResumeChild(harness, childID, "reconcile-busy-run", {
          state: {
            messages: [],
            time: { created: now - 60_000, updated: now - 5_000, busy: now - 5_000 },
          },
        });
        seedInterruptedRuns(harness, harness.broker, [
          makeSubagentRunRecord({ runID: "reconcile-busy-run", childSessionID: childID, description: "reconciled restart task", savedAt: now - 10_000 }),
        ], { savedAt: now - 10_000, reason: "shutdown" });
        const waitGate = makeGate("reconcile-wait");
        let released = false;
        const originalGet = ctx.session.get.bind(ctx.session);
        const originalWait = ctx.session.wait.bind(ctx.session);
        const childInfo = await originalGet({ sessionID: childID });
        Object.assign(ctx.session, { list: async () => [childInfo] });
        ctx.session.wait = async (input: any) => {
          if (input?.sessionID === childID && !released) {
            waitGate.markEntered();
            await waitGate.releasePromise;
          }
          return originalWait(input);
        };
        ctx.session.get = async (input: any) => {
          const info = await originalGet(input);
          if (input?.sessionID === childID && released && info) {
            return { ...info, outcome: "succeeded", time: { ...info.time, idle: Date.now() } };
          }
          return info;
        };
        await harness.broker.hydrateReloadCancelledChildren();
        const reconcileTask = harness.broker.reconcileActiveRuns("p1");
        await waitGate.enteredPromise;
        expect(internal.pendingReloadRuns.has(childID)).toBe(false);
        expect(harness.broker.resumedRunOrigin(childID)).toBe("restart");
        expect(harness.broker.hasUnannouncedResumedRuns("p1")).toBe(true);
        released = true;
        waitGate.release();
        await reconcileTask;
        await waitForCondition(() => !harness.broker.hasActiveRuns("p1"));
      });
    }
  });
});
