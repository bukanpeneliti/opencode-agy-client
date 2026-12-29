import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { APICallError } from "@ai-sdk/provider";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ACP_PROVIDER_ID, buildHistoryCheckpointWindow, fingerprintPromptGroups, FULL_HANDOFF_MAX_CHARS } from "../src/prompt-guard.js";
import { AcpProcess, AcpRpcError, AcpTimeoutError, buildModelCatalog, resolveAcpModelTarget } from "../src/acp-client.js";
import { lintSourceText } from "../scripts/lint-changed.mjs";
import { mapAcpStopReason, toUpstreamApiCallError } from "../src/session-errors.js";
import { joinHeadTailWithCap, normalizeToolDisplayName, scrubUnknownValueBounded, TOOL_OUTPUT_MAX_CHARS, toOpenCodeTodos, type NormalizedStep } from "../src/session-tools.js";
import { formatStatusMarkdown, formatStatusPlain } from "../src/session-status.js";
import {
  ACP_TURN_CONTEXT_KEYS,
  AgySessionBridge,
  buildTokenUsage,
  buildUsage,
  clearInstructionRuleCache,
  extractOpenCodeInstructionsAsync,
  invalidateAgentSystemCache,
  isPromptTextAlreadyContained,
  ORPHAN_SWEEP_COOLDOWN_MS,
  parseHistoryCheckpoints,
  readAcpTurnContext,
  resolveAgentSystem,
  writeAcpTurnContext,
  type AcpTurnContext,
  type AgentSystemApi,
} from "../src/session-bridge.js";
import plugin from "../src/index.js";
import { SETTINGS_MIGRATED_STORAGE_KEY, SETTINGS_STORAGE_KEY } from "../src/settings-store.js";
import {
  createReloadTestBridge,
  createReloadTestStorage,
  drainStream,
  drainStreamSummary,
  makeFakeAcpProc,
  makeTestActiveTurn,
} from "./helpers/bridge-harness.js";
import { makeGate, withTempDir } from "./helpers/mcp-harness.js";

const createStorage = createReloadTestStorage;

const trackedBridges: AgySessionBridge[] = [];
const trackBridge = <T extends AgySessionBridge>(bridge: T): T => {
  trackedBridges.push(bridge);
  return bridge;
};
afterEach(async () => {
  for (const bridge of trackedBridges.splice(0)) {
    await bridge.disposeAll({ allowHandover: false }).catch(() => {});
  }
});

function writeSkill(directory: string, id: string): void {
  const skillDirectory = path.join(directory, ".opencode", "skills", id);
  fs.mkdirSync(skillDirectory, { recursive: true });
  fs.writeFileSync(path.join(skillDirectory, "SKILL.md"), `---\nname: ${id}\ndescription: ${id} description\n---\n\n# ${id}\n`);
}

/** Builds the `ctx.skill.list()` catalog OpenCode serves for the skills written under `.opencode/skills`. */
function listSkillCatalog(directory: string) {
  const root = path.join(directory, ".opencode", "skills");
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).map((id) => {
    const skillPath = path.join(root, id, "SKILL.md");
    return {
      id,
      name: id,
      description: `${id} description`,
      path: skillPath,
      content: fs.readFileSync(skillPath, "utf8"),
    };
  });
}

interface HarnessOptions {
  readonly agent?: AgentSystemApi;
  readonly beforeNewSession?: () => Promise<void>;
  readonly promptUsage?: Record<string, unknown>;
  readonly withAuthStatus?: boolean;
  readonly onPrompt?: (args: {
    readonly callIndex: number;
    readonly sessionId: string;
    readonly blocks: readonly any[];
    readonly handlers: { onUpdate?: (...args: any[]) => void };
    readonly registerCancel: (fn: () => void) => void;
  }) => Promise<any>;
}

interface PromptCall {
  readonly sessionId: string;
  readonly blocks: ReadonlyArray<any>;
}

const createBridgeHarness = (directory: string, options: HarnessOptions = {}) => {
  const storage = createStorage();
  const promptCalls: PromptCall[] = [];
  const publishedStatuses: Array<any> = [];
  const promptControl: { nextError?: Error } = {};
  const interruptCalls: any[] = [];
  const order: string[] = [];
  const permissionControl: { listCalls: number; replyCalls: any[]; listResult: any[]; listGate?: Promise<void>; assertImpl?: () => Promise<void> } = {
    listCalls: 0,
    replyCalls: [],
    listResult: [],
  };
  const newSessionCalls: any[] = [];
  const resumeSessionCalls: any[] = [];
  const createdForms: string[] = [];
  const forms = new Map<string, { sessionID: string; id: string; status: string; answer?: Record<string, unknown> }>();
  let formSeq = 0;
  let nextSessionNum = 0;

  const createProc = (procOptions: any): any => {
    const handlers = {
      onUpdate: procOptions?.onUpdate,
      onExit: procOptions?.onExit,
      onPermissionRequest: procOptions?.onPermissionRequest,
      onElicitationRequest: procOptions?.onElicitationRequest,
    };
    let cancelCallback: (() => void) | undefined;
    const currentModelId = "gemini-4-neon";
    return makeFakeAcpProc({
      newSession: async () => {
        await options.beforeNewSession?.();
        newSessionCalls.push(nextSessionNum + 1);
        return { sessionId: `acp-${++nextSessionNum}`, models: { currentModelId } };
      },
      resumeSession: async (sessionId: string) => {
        resumeSessionCalls.push(sessionId);
        return { sessionId, models: { currentModelId } };
      },
      forkSession: async () => ({ sessionId: `acp-fork-${++nextSessionNum}`, models: { currentModelId } }),
      prompt: async (sessionId: string, blocks: ReadonlyArray<any>) => {
        promptCalls.push({ sessionId, blocks });
        if (promptControl.nextError) {
          const err = promptControl.nextError;
          promptControl.nextError = undefined;
          throw err;
        }
        if (options.onPrompt) {
          cancelCallback = undefined;
          return await options.onPrompt({
            callIndex: promptCalls.length,
            sessionId,
            blocks,
            handlers,
            registerCancel: (fn) => {
              cancelCallback = fn;
            },
          });
        }
        handlers.onUpdate?.(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Completed" },
        });
        return { stopReason: "end_turn", ...(options.promptUsage ? { usage: options.promptUsage } : {}) };
      },
      notifyCancel: () => {
        order.push("notifyCancel");
        cancelCallback?.();
      },
      rebindHandlers: (next: any) => Object.assign(handlers, next),
      dispose: async () => {
        cancelCallback = undefined;
      }
    });
  };

  const bridge = new AgySessionBridge(
    {
      location: { directory, project: { id: "proj_turn_context" } },
      storage,
      permission: {
        assert: async () => {
          if (permissionControl.assertImpl) await permissionControl.assertImpl();
        },
        list: async () => {
          order.push("permission.list");
          permissionControl.listCalls += 1;
          if (permissionControl.listGate) await permissionControl.listGate;
          return permissionControl.listResult;
        },
        reply: async (input: any) => {
          order.push("permission.reply");
          permissionControl.replyCalls.push(input);
        },
      },
      provider: { reload: async () => {} },
      session: {
        get: async ({ sessionID }: any) => ({ id: sessionID, location: { directory } }),
        context: async () => [],
        interrupt: async (input: any) => {
          order.push("session.interrupt");
          interruptCalls.push(input);
        },
        form: {
          create: async (input: any) => {
            const id = `form-${++formSeq}`;
            createdForms.push(id);
            forms.set(id, { sessionID: String(input.sessionID), id, status: "pending" });
            return { id };
          },
          get: async (input: any) => {
            const form = forms.get(String(input.formID));
            if (!form) return undefined;
            return { state: { status: form.status, ...(form.answer ? { answer: form.answer } : {}) } };
          },
          cancel: async (input: any) => {
            const form = forms.get(String(input.formID));
            if (form) form.status = "cancelled";
            return {};
          },
        },
      },
      skill: {
        list: async () => ({ location: { directory }, data: listSkillCatalog(directory) }),
      },
      ...(options.withAuthStatus
        ? {
            integration: {
              connection: {
                active: async () => ({ id: "conn_auth_test", type: "credential", label: "oauth-personal" }),
                resolve: async () => ({ credential: { type: "external", methodID: "oauth-personal" } }),
                status: async (input: any) => {
                  publishedStatuses.push(input.status);
                },
              },
            },
          }
        : {}),
      ...(options.agent ? { agent: options.agent } : {}),
    } as any,
    directory,
    {
      codeMode: { enabled: false },
      skills: false,
      worktrees: false,
      disableHandover: true,
      createProc,
    } as any,
  );
  trackBridge(bridge);

  // Enable only the instruction-block half of the skill bridge so the test never starts its HTTP server.
  (bridge as any).skillsEnabled = true;
  (bridge as any).skillBridgeHost = {
    isEnabled: true,
    getCatalogGeneration: () => 0,
    listCatalogSkillsCached: async (cwd: string) => (await (bridge as any).ctx.skill.list({ location: { directory: cwd } })).data,
    revokeSession: async () => {},
    buildMcpServer: async () => undefined,
    getStatusInfo: () => ({ enabled: true, activeSessions: 0 }),
    dispose: async () => {},
  };

  return {
    bridge,
    storage,
    promptCalls,
    publishedStatuses,
    promptControl,
    interruptCalls,
    order,
    permissionControl,
    newSessionCalls,
    resumeSessionCalls,
    createdForms,
    forms,
  };
};

const promptText = (calls: ReadonlyArray<PromptCall>): string =>
  calls
    .flatMap((call) => call.blocks)
    .map((block) => (typeof block?.text === "string" ? block.text : ""))
    .join("\n");

const primaryHeaders = (sessionID: string, agent: string) => ({
  "x-opencode-session-id": sessionID,
  "x-opencode-request-kind": "primary",
  "x-opencode-agent": agent,
});

const userPrompt = [{ role: "user", content: [{ type: "text", text: "Run the turn context test" }] }];

async function withHarness<T>(
  prefix: string,
  create: (directory: string) => T,
  run: (directory: string, harness: T) => Promise<void>,
): Promise<void> {
  await withTempDir(prefix, async (directory) => {
    await run(directory, create(directory));
  });
}

async function streamTurn(
  model: { doStream: (input: never) => Promise<{ stream: ReadableStream<any> }> },
  sessionID: string,
  options: { prompt?: unknown; agent?: string; variant?: string; kind?: string; providerOptions?: Record<string, unknown> } = {},
) {
  const headers: Record<string, string> = {
    ...primaryHeaders(sessionID, options.agent ?? "build"),
    ...(options.kind ? { "x-opencode-request-kind": options.kind } : {}),
    ...(options.variant ? { "x-opencode-variant": options.variant } : {}),
  };
  const input: Record<string, unknown> = { prompt: options.prompt ?? userPrompt, headers };
  if (options.providerOptions) input.providerOptions = options.providerOptions;
  const { stream } = await model.doStream(input as never);
  return drainStream(stream);
}

describe("providerOptions turn context", () => {
  test("doStream prefers per-turn providerOptions over concurrent stored session changes", async () => {
    await withTempDir("agy-turn-context-per-turn-", async (directory) => {
      let releaseNewSession: () => void = () => {};
      let markNewSessionStarted: () => void = () => {};
      const newSessionStarted = new Promise<void>((resolve) => {
        markNewSessionStarted = resolve;
      });
      const newSessionGate = new Promise<void>((resolve) => {
        releaseNewSession = resolve;
      });

      const harness = createBridgeHarness(directory, {
        beforeNewSession: async () => {
          markNewSessionStarted();
          await newSessionGate;
        },
      });
      const { bridge, promptCalls } = harness;
      const sessionID = "ses_turn_context_override";
      writeSkill(directory, "per-turn-skill");
      writeSkill(directory, "stale-skill");
      writeSkill(directory, "raced-skill");
      bridge.setSessionAgent(sessionID, "stale-agent");
      bridge.setSessionInstructions(sessionID, "STALE STORED INSTRUCTIONS");
      bridge.setSessionDate(sessionID, "stale-stored-date");
      (bridge as any).getOrCreateSession(sessionID).lastOpenCodeDate = "previous-day";

      const providerOptions = {
        [ACP_PROVIDER_ID]: {
          [ACP_TURN_CONTEXT_KEYS.agent]: "per-turn-agent",
          [ACP_TURN_CONTEXT_KEYS.agentSystem]: "PER-TURN AGENT SYSTEM",
          [ACP_TURN_CONTEXT_KEYS.instructions]: "PER-TURN INSTRUCTIONS",
          [ACP_TURN_CONTEXT_KEYS.skills]: [{ id: "per-turn-skill", description: "per-turn skill" }],
          [ACP_TURN_CONTEXT_KEYS.date]: "per-turn-date",
        },
      };

        const model = bridge.createLanguageModel("gemini-4-neon");
        const pending = model.doStream({
          prompt: userPrompt,
          headers: primaryHeaders(sessionID, "per-turn-agent"),
          providerOptions,
        } as any);

        await newSessionStarted;
        // A concurrent context hook for another turn rewrites the stored values while this request waits.
        bridge.setSessionAgent(sessionID, "raced-agent");
        bridge.setSessionInstructions(sessionID, "RACED INSTRUCTIONS");
        bridge.setSessionSkills(sessionID, [{ id: "raced-skill", description: "raced skill" }]);
        bridge.setSessionDate(sessionID, "raced-date");
        releaseNewSession();

        const { stream } = await pending;
        await drainStream(stream);

        const text = promptText(promptCalls);
        expect(text).toContain("PER-TURN AGENT SYSTEM");
        expect(text).toContain("PER-TURN INSTRUCTIONS");
        expect(text).toContain("per-turn-skill");
        expect(text).not.toContain("RACED INSTRUCTIONS");
        expect(text).not.toContain("STALE STORED INSTRUCTIONS");
        expect(text).not.toContain("raced-skill");
        expect(text).not.toContain("stale-stored-date");
        expect(text).not.toContain("[Active OpenCode agent: raced-agent]");

        // The session is live now, so a date change emits the per-turn rollover notice.
        bridge.setSessionDate(sessionID, "raced-date");
        (bridge as any).getOrCreateSession(sessionID).lastOpenCodeDate = "previous-day";
        const secondPrompt = [
          ...userPrompt,
          { role: "assistant", content: [{ type: "text", text: "Completed" }] },
          ...userPrompt,
        ];
        await streamTurn(model, sessionID, { prompt: secondPrompt, agent: "per-turn-agent", providerOptions: { [ACP_PROVIDER_ID]: { date: "per-turn-date-2" } } });
        const secondText = promptText(promptCalls.slice(1));
        expect(secondText).toContain("[Current date updated: per-turn-date-2]");
        expect(secondText).not.toContain("raced-date");
    });
  });

  test("doStream falls back to stored session values when providerOptions are omitted", async () => {
    await withTempDir("agy-turn-context-fallback-", async (directory) => {
      const harness = createBridgeHarness(directory, {
        agent: {
          get: async () => ({ data: { mode: "primary", system: "FALLBACK AGENT SYSTEM" } }),
        },
      });
      const { bridge, promptCalls } = harness;
      const sessionID = "ses_turn_context_fallback";
      writeSkill(directory, "fallback-skill");
      bridge.setSessionAgent(sessionID, "fallback-agent");
      bridge.setSessionInstructions(sessionID, "FALLBACK INSTRUCTIONS");
      bridge.setSessionSkills(sessionID, [{ id: "fallback-skill", description: "fallback skill" }]);
      bridge.setSessionDate(sessionID, "fallback-date");
      (bridge as any).getOrCreateSession(sessionID).lastOpenCodeDate = "previous-day";

        const model = bridge.createLanguageModel("gemini-4-neon");
        await streamTurn(model, sessionID, { agent: "fallback-agent" });

        const text = promptText(promptCalls);
        expect(text).toContain("FALLBACK AGENT SYSTEM");
        expect(text).toContain("FALLBACK INSTRUCTIONS");
        expect(text).toContain("fallback-skill");

        // The session is live now, so a date change emits the stored fallback rollover notice.
        bridge.setSessionDate(sessionID, "fallback-date");
        (bridge as any).getOrCreateSession(sessionID).lastOpenCodeDate = "previous-day";
        const secondPrompt = [
          ...userPrompt,
          { role: "assistant", content: [{ type: "text", text: "Completed" }] },
          ...userPrompt,
        ];
        await streamTurn(model, sessionID, { prompt: secondPrompt, agent: "fallback-agent" });
        expect(promptText(promptCalls.slice(1))).toContain("[Current date updated: fallback-date]");
    });
  });

  test("doStream skips the agent block when the agent system prompt is already in instructions", async () => {
    await withTempDir("agy-turn-context-dedupe-", async (directory) => {
      const harness = createBridgeHarness(directory, {
        agent: {
          get: async () => ({ data: { mode: "primary", system: "SHARED AGENT SYSTEM" } }),
        },
      });
      const { bridge, promptCalls } = harness;
      const sessionID = "ses_turn_context_dedupe";

        const model = bridge.createLanguageModel("gemini-4-neon");
        await streamTurn(model, sessionID, { providerOptions: { [ACP_PROVIDER_ID]: { agent: "build", agentSystem: "SHARED AGENT SYSTEM", instructions: "BASE INSTRUCTIONS\n\nSHARED AGENT SYSTEM" } } });

        const text = promptText(promptCalls);
        expect(text).toContain("BASE INSTRUCTIONS");
        expect(text).toContain("SHARED AGENT SYSTEM");
        expect(text).not.toContain("[Active OpenCode agent:");
    });
  });

  test("doStream still streams when ctx.agent.get fails or is absent", async () => {
    await withTempDir("agy-turn-context-agentless-", async (directory) => {
      const failing = createBridgeHarness(directory, {
        agent: {
          get: async () => {
            throw new Error("agent store offline");
          },
        },
      });
      const sessionID = "ses_turn_context_agentless";
        const model = failing.bridge.createLanguageModel("gemini-4-neon");
        const chunks = await streamTurn(model, sessionID);
        expect(chunks.some((chunk) => chunk.type === "finish")).toBe(true);
        const text = promptText(failing.promptCalls);
        expect(text).toContain("Run the turn context test");
        expect(text).not.toContain("[Active OpenCode agent:");
    });

    await withHarness("agy-turn-context-agentless-absent-", (directory) => createBridgeHarness(directory), async (directory, absent) => {
      const sessionID = "ses_turn_context_agentless_absent";
        const model = absent.bridge.createLanguageModel("gemini-4-neon");
        const chunks = await streamTurn(model, sessionID);
        expect(chunks.some((chunk) => chunk.type === "finish")).toBe(true);
    });
  });
});

describe("turn context option helpers", () => {
  test("writeAcpTurnContext stores trimmed values under the provider option keys", () => {
    const options: Record<string, unknown> = {};
    const context: AcpTurnContext = {
      agent: "  build  ",
      agentSystem: "  Agent system  ",
      instructions: "  Instructions  ",
      skills: [{ id: " skill-a ", description: "  A skill  " }],
      date: "  Sunday  ",
    };

    writeAcpTurnContext(options, context);

    expect(options).toEqual({
      agent: "build",
      agentSystem: "Agent system",
      instructions: "Instructions",
      skills: [{ id: "skill-a", description: "A skill" }],
      date: "Sunday",
    });
  });

  test("readAcpTurnContext reads only the ACP provider bag and ignores malformed values", () => {
    expect(
      readAcpTurnContext({
        other: { agent: "wrong-provider" },
        [ACP_PROVIDER_ID]: {
          agent: "build",
          agentSystem: 42,
          instructions: "Instructions",
          skills: [{ id: "skill-a", description: "A" }, { id: 7, description: "bad" }, { id: "skill-a", description: "dup" }],
          date: "Sunday",
        },
      }),
    ).toEqual({
      agent: "build",
      instructions: "Instructions",
      skills: [{ id: "skill-a", description: "A" }],
      date: "Sunday",
    });
    expect(readAcpTurnContext(undefined)).toEqual({});
    expect(readAcpTurnContext({ [ACP_PROVIDER_ID]: "not-an-object" })).toEqual({});
  });

  test("isPromptTextAlreadyContained ignores whitespace differences and empty text", () => {
    expect(isPromptTextAlreadyContained("Agent   role", "Intro\n\nAgent role\n\nEnd")).toBe(true);
    expect(isPromptTextAlreadyContained("Missing role", "Agent role")).toBe(false);
    expect(isPromptTextAlreadyContained("   ", "Agent role")).toBe(false);
    expect(isPromptTextAlreadyContained(undefined, "Agent role")).toBe(false);
  });

  test("resolveAgentSystem unwraps data, trims, caps, and reports no prompt for rejected agents", async () => {
    const seen: Array<{ agentID: string; location?: { directory: string } }> = [];
    const api: AgentSystemApi = {
      get: async (input) => {
        seen.push(input);
        if (input.agentID === "wrapped") return { data: { mode: "primary", system: "  Custom agent system  " } };
        if (input.agentID === "raw") return { mode: "subagent", system: " Raw agent system " };
        if (input.agentID === "no-mode") return { data: { system: "Ignored" } };
        if (input.agentID === "no-system") return { data: { mode: "primary" } };
        if (input.agentID === "blank") return { data: { mode: "primary", system: "   " } };
        if (input.agentID === "huge") return { data: { mode: "primary", system: "x".repeat(70_000) } };
        if (input.agentID === "large") return { data: { mode: "primary", system: "y".repeat(20_000) } };
        throw new Error("lookup failed");
      },
    };

    expect(await resolveAgentSystem(api, "wrapped", "/workspace")).toBe("Custom agent system");
    expect(await resolveAgentSystem(api, "raw")).toBe("Raw agent system");
    expect(await resolveAgentSystem(api, "no-mode")).toBeUndefined();
    expect(await resolveAgentSystem(api, "no-system")).toBeUndefined();
    expect(await resolveAgentSystem(api, "blank")).toBeUndefined();
    expect(await resolveAgentSystem(api, "huge")).toHaveLength(64_000);
    expect(await resolveAgentSystem(api, "large")).toHaveLength(20_000);
    expect(await resolveAgentSystem(api, "explodes")).toBeUndefined();
    expect(await resolveAgentSystem(undefined, "wrapped")).toBeUndefined();
    expect(await resolveAgentSystem({}, "wrapped")).toBeUndefined();
    expect(seen[0]).toEqual({ agentID: "wrapped", location: { directory: "/workspace" } });
  });
});

describe("native /btw generate support", () => {
  const tickSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const waitForCondition = async (fn: () => boolean, tries = 200): Promise<void> => {
    for (let i = 0; i < tries; i++) {
      if (fn()) return;
      await tickSleep(2);
    }
    expect(fn()).toBe(true);
  };
  const btwHeaders = (sessionID: string, variant?: string) => ({
    "x-opencode-session-id": sessionID,
    "x-opencode-request-kind": "generate",
    "x-opencode-agent": "build",
    ...(variant ? { "x-opencode-variant": variant } : {}),
  });
  const btwPrompt = (trailing: string, prior?: readonly any[]) => [
    ...(prior ?? []),
    { role: "user", content: [{ type: "text", text: trailing }] },
  ];
  const settledPrior = [
    { role: "user", content: [{ type: "text", text: "earlier question" }] },
    { role: "assistant", content: [{ type: "text", text: "prior answer" }] },
  ];
  const acpMarkedPrior = [
    { role: "user", content: [{ type: "text", text: "earlier question" }] },
    { role: "assistant", content: [{ type: "text", text: "prior answer", providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } } }] },
  ];
  const chunkText = (chunks: readonly any[]) => chunks.filter((c) => c?.type === "text-delta").map((c) => c.delta).join("");

  interface BtwHarnessOptions {
    readonly btwTimeoutMs?: number;
    readonly warmProcIdleMs?: number;
    readonly forkError?: Error;
    readonly contextMessages?: readonly any[];
    readonly promptImpl?: (proc: any, sessionId: string, blocks: readonly any[]) => Promise<any>;
  }

  const createBtwHarness = (directory: string, options: BtwHarnessOptions = {}) => {
    const storage = createStorage();
    const procs: any[] = [];
    const promptCalls: PromptCall[] = [];
    const forkCalls: any[][] = [];
    const newSessionCalls: any[][] = [];
    const setModelCalls: Array<{ sessionId: string; modelId: string }> = [];
    const setConfigCalls: Array<{ sessionId: string; configId: string; value: string }> = [];
    const permissionAssertCalls: any[] = [];
    let seq = 0;
    const createProc = (procOptions: any): any => {
      const handlers: any = {
        onUpdate: procOptions?.onUpdate,
        onPermissionRequest: procOptions?.onPermissionRequest,
        onElicitationRequest: procOptions?.onElicitationRequest,
        onExit: procOptions?.onExit,
      };
      const proc: any = makeFakeAcpProc({
        options: procOptions,
        handlers,
        disposed: false,
        initializeCalls: 0,
        authenticateCalls: 0,
        notifyCancelCalls: [] as string[],
        closeSessionCalls: [] as string[],
        initialize: async () => { proc.initializeCalls += 1; return { agentInfo: { version: "1.6.0" } }; },
        authenticateIfConfigured: async () => { proc.authenticateCalls += 1; return false; },
        newSession: async (...args: any[]) => {
          newSessionCalls.push(args);
          return { sessionId: `acp-new-${++seq}`, models: { currentModelId: "gemini-default" } };
        },
        resumeSession: async (sessionId: string) => ({ sessionId, models: { currentModelId: "gemini-default" } }),
        forkSession: async (...args: any[]) => {
          forkCalls.push(args);
          if (options.forkError) throw options.forkError;
          return { sessionId: `acp-fork-${++seq}`, models: { currentModelId: "gemini-default" } };
        },
        setConfigOption: async (sessionId: string, configId: string, value: string) => {
          setConfigCalls.push({ sessionId, configId, value });
          return { configOptions: [] };
        },
        setModel: async (sessionId: string, modelId: string) => {
          setModelCalls.push({ sessionId, modelId });
          return {};
        },
        prompt: async (sessionId: string, blocks: ReadonlyArray<any>) => {
          promptCalls.push({ sessionId, blocks });
          if (options.promptImpl) return await options.promptImpl(proc, sessionId, blocks);
          handlers.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "side answer" } });
          return { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20 } };
        },
        notifyCancel: (sessionId: string) => { proc.notifyCancelCalls.push(sessionId); },
        closeSession: async (sessionId: string) => { proc.closeSessionCalls.push(sessionId); },
        rebindHandlers: (next: any) => Object.assign(handlers, next),
        dispose: async () => { proc.disposed = true; proc.isClosed = true; }
      });
      procs.push(proc);
      return proc;
    };
    const bridge = new AgySessionBridge(
      {
        location: { directory, project: { id: "proj_btw" } },
        storage,
        permission: { assert: async (input: any) => { permissionAssertCalls.push(input); } },
        provider: { reload: async () => {} },
        session: {
          get: async ({ sessionID }: any) => ({ id: sessionID, location: { directory } }),
          context: async () => options.contextMessages ?? [],
          interrupt: async () => {},
        },
        skill: { list: async () => ({ location: { directory }, data: [] }) },
      } as any,
      directory,
      {
        codeMode: { enabled: false },
        skills: false,
        worktrees: false,
        disableHandover: true,
        createProc,
        ...(options.btwTimeoutMs !== undefined ? { btwTimeoutMs: options.btwTimeoutMs } : {}),
        ...(options.warmProcIdleMs !== undefined ? { warmProcIdleMs: options.warmProcIdleMs } : {}),
      } as any,
    );
    trackBridge(bridge);
    return { bridge, storage, procs, promptCalls, forkCalls, newSessionCalls, setModelCalls, setConfigCalls, permissionAssertCalls };
  };

  test("case 1: idle session forks into an ephemeral proc, reapplies model and variant, and leaves the parent untouched", async () => {
    await withHarness("agy-btw-idle-", (directory) => createBtwHarness(directory), async (directory, harness) => {
      const { bridge } = harness;
      const sid = "ses_btw_idle";
        (bridge as any).catalog = [{
          id: "gemini-helium", name: "Gemini Helium", defaultAcpModelId: "gemini-helium-medium",
          variants: [
            { id: "low", acpModelId: "gemini-helium-low", thoughtLevel: "low" },
            { id: "medium", acpModelId: "gemini-helium-medium", thoughtLevel: "medium" },
          ],
        }];
        const parent = (bridge as any).getOrCreateSession(sid);
        const parentProc: any = { isClosed: false, marker: "parent-proc", notifyCancel: () => {}, dispose: async () => { parentProc.isClosed = true; } };
        parent.proc = parentProc;
        parent.acpSessionId = "acp-parent-1";
        parent.cwd = directory;
        await harness.storage.set(`opencode-agy-client:session:${sid}`, "acp-parent-1");

        const model = bridge.createLanguageModel("gemini-helium");
        const chunks = await streamTurn(model, sid, { prompt: btwPrompt("what did we decide?", acpMarkedPrior), kind: "generate", variant: "low" });
        await waitForCondition(() => (bridge as any).btwWarmProc?.proc === harness.procs[0] && harness.procs[0].disposed !== true);

        expect(chunkText(chunks)).toContain("side answer");
        const finish = chunks.find((c) => c.type === "finish");
        expect(finish?.finishReason?.unified).toBe("stop");
        expect(finish?.usage?.outputTokens?.total).toBe(20);
        expect(harness.procs).toHaveLength(1);
        expect(harness.procs[0].options.mcpServers).toEqual([]);
        expect(harness.procs[0].options.env.OPENCODE_SESSION_ID).toBe(sid);
        expect(harness.forkCalls).toHaveLength(1);
        expect(harness.forkCalls[0][0]).toBe("acp-parent-1");
        expect(harness.forkCalls[0][1]).toBe(directory);
        expect(harness.setModelCalls).toEqual([{ sessionId: "acp-fork-1", modelId: "gemini-helium-low" }]);
        expect(harness.promptCalls).toHaveLength(1);
        expect(harness.promptCalls[0].sessionId).toBe("acp-fork-1");
        const sentText = promptText(harness.promptCalls);
        expect(sentText).toContain("what did we decide?");
        expect(sentText).not.toContain("[Conversation handoff");
        expect(sentText).not.toContain("earlier question");
        expect(harness.procs[0].closeSessionCalls).toEqual(["acp-fork-1"]);
        expect(parent.proc).toBe(parentProc);
        expect(parent.acpSessionId).toBe("acp-parent-1");
        expect((bridge as any).sessions.get(sid)).toBe(parent);
        expect(harness.storage.data.get(`opencode-agy-client:session:${sid}`)).toBe("acp-parent-1");
    });
  });

  test("case 2: mid-turn session never forks or interrupts the parent and sends a full handoff to a fresh ephemeral session", async () => {
    await withHarness("agy-btw-midturn-", (directory) => createBtwHarness(directory), async (directory, harness) => {
      const { bridge } = harness;
      const sid = "ses_btw_midturn";
        const parent = (bridge as any).getOrCreateSession(sid);
        const parentProc: any = { isClosed: false, marker: "parent-proc", notifyCancel: () => {}, dispose: async () => { parentProc.isClosed = true; }, supportsCloseSession: () => false };
        parent.proc = parentProc;
        parent.acpSessionId = "acp-parent-2";
        parent.cwd = directory;
        const liveTurn = { modelID: "gemini-helium", activeNativeTools: new Map() };
        parent.activeTurn = liveTurn;

        const model = bridge.createLanguageModel("gemini-helium");
        const chunks = await streamTurn(model, sid, { prompt: btwPrompt("summarize the blocker", settledPrior), kind: "generate" });
        await waitForCondition(() => (bridge as any).btwWarmProc?.proc === harness.procs[0] && harness.procs[0].disposed !== true);

        expect(chunkText(chunks)).toContain("side answer");
        expect(harness.forkCalls).toHaveLength(0);
        expect(harness.newSessionCalls).toHaveLength(1);
        const sentText = promptText(harness.promptCalls);
        expect(sentText).toContain("[Conversation handoff from earlier turns");
        expect(sentText).toContain("earlier question");
        expect(sentText).toContain("prior answer");
        expect(sentText).toContain("summarize the blocker");
        expect(parent.activeTurn).toBe(liveTurn);
        expect(parent.proc).toBe(parentProc);
        expect(parent.acpSessionId).toBe("acp-parent-2");
        expect(harness.procs[0].closeSessionCalls).toHaveLength(1);
    });
  });

  test("case 3a: brand-new session falls back to newSession with a full handoff and stores no acp session id", async () => {
    await withHarness("agy-btw-fresh-", (directory) => createBtwHarness(directory), async (directory, harness) => {
      const { bridge } = harness;
      const sid = "ses_btw_fresh";
        const model = bridge.createLanguageModel("gemini-helium");
        const chunks = await streamTurn(model, sid, { prompt: btwPrompt("fresh side question", settledPrior), kind: "generate" });
        await waitForCondition(() => (bridge as any).btwWarmProc?.proc === harness.procs[0] && harness.procs[0].disposed !== true);

        expect(chunkText(chunks)).toContain("side answer");
        expect(harness.forkCalls).toHaveLength(0);
        expect(harness.newSessionCalls).toHaveLength(1);
        expect(promptText(harness.promptCalls)).toContain("[Conversation handoff from earlier turns");
        expect(harness.storage.data.has(`opencode-agy-client:session:${sid}`)).toBe(false);
        expect((bridge as any).sessions.has(sid)).toBe(false);
    });
  });

  test("case 3b: generic fork failure falls back to newSession with a full handoff", async () => {
    await withHarness("agy-btw-forkfail-", (directory) => createBtwHarness(directory, { forkError: new Error("fork exploded generic") }), async (directory, harness) => {
      const { bridge } = harness;
      const sid = "ses_btw_forkfail";
        const parent = (bridge as any).getOrCreateSession(sid);
        parent.acpSessionId = "acp-parent-3";
        parent.cwd = directory;
        await harness.storage.set(`opencode-agy-client:session:${sid}`, "acp-parent-3");

        const model = bridge.createLanguageModel("gemini-helium");
        const chunks = await streamTurn(model, sid, { prompt: btwPrompt("fallback question", settledPrior), kind: "generate" });
        await waitForCondition(() => (bridge as any).btwWarmProc?.proc === harness.procs[0] && harness.procs[0].disposed !== true);

        expect(chunkText(chunks)).toContain("side answer");
        expect(harness.forkCalls).toHaveLength(1);
        expect(harness.newSessionCalls).toHaveLength(1);
        expect(promptText(harness.promptCalls)).toContain("[Conversation handoff from earlier turns");
        expect(harness.storage.data.get(`opencode-agy-client:session:${sid}`)).toBe("acp-parent-3");
        expect(parent.acpSessionId).toBe("acp-parent-3");
    });
  });

  test("case 4: ephemeral permission and elicitation callbacks cancel without any permission assert", async () => {
    await withTempDir("agy-btw-permission-", async (directory) => {
      let permOutcome: any;
      let elicOutcome: any;
      const harness = createBtwHarness(directory, {
        promptImpl: async (proc, sessionId) => {
          permOutcome = await proc.handlers.onPermissionRequest({});
          elicOutcome = await proc.handlers.onElicitationRequest({});
          proc.handlers.onUpdate(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
          return { stopReason: "end_turn" };
        },
      });
      const { bridge } = harness;
      const sid = "ses_btw_permission";
        const model = bridge.createLanguageModel("gemini-helium");
        const chunks = await streamTurn(model, sid, { prompt: btwPrompt("needs permission?"), kind: "generate" });
        expect(chunkText(chunks)).toContain("ok");
        expect(permOutcome).toEqual({ outcome: "cancelled" });
        expect({ outcome: permOutcome }).toEqual({ outcome: { outcome: "cancelled" } });
        expect(elicOutcome).toEqual({ action: "cancel" });
        expect(harness.permissionAssertCalls).toHaveLength(0);
    });
  });

  test("case 5: concurrent /btw calls serialize per session and the fourth exceeds the queue cap", async () => {
    await withTempDir("agy-btw-queue-", async (directory) => {
      let releaseGate: () => void = () => {};
      const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
      let markStarted: () => void = () => {};
      const firstStarted = new Promise<void>((resolve) => { markStarted = resolve; });
      let active = 0;
      let maxActive = 0;
      const harness = createBtwHarness(directory, {
        promptImpl: async (proc, sessionId) => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          markStarted();
          try {
            await gate;
          } finally {
            active -= 1;
          }
          proc.handlers.onUpdate(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "queued answer" } });
          return { stopReason: "end_turn" };
        },
      });
      const { bridge } = harness;
      const sid = "ses_btw_queue";
      try {
        const model = bridge.createLanguageModel("gemini-helium");
        const calls = [0, 1, 2, 3].map(() => model.doStream({ prompt: btwPrompt("queued?"), headers: btwHeaders(sid) } as any));
        await firstStarted;
        const fourth = await calls[3];
        const fourthChunks = await drainStream(fourth.stream);
        const fourthError = fourthChunks.find((c) => c.type === "error");
        expect(fourthError?.error?.message).toContain("Too many concurrent side questions");
        expect(fourthError?.error?.statusCode).toBeUndefined();
        expect(chunksRaw(fourthChunks)).toBe("btw_queue_full");

        releaseGate();
        const results = await Promise.all(calls.slice(0, 3));
        for (const result of results) {
          const chunks = await drainStream(result.stream);
          expect(chunkText(chunks)).toContain("queued answer");
          expect(chunks.find((c) => c.type === "finish")?.finishReason?.unified).toBe("stop");
        }
        await waitForCondition(() => harness.procs.length === 1 && (bridge as any).btwWarmProc?.proc === harness.procs[0]);
        expect(maxActive).toBe(1);
        expect(harness.procs).toHaveLength(1);
        expect((bridge as any).btwQueuedCounts.size).toBe(0);
        expect((bridge as any).btwChains.size).toBe(0);
      } finally {
        releaseGate();
        await bridge.disposeAll({ allowHandover: false });
      }
    });
  });

  const chunksRaw = (chunks: readonly any[]) => String(chunks.find((c) => c.type === "finish")?.finishReason?.raw ?? "");

  test("case 6a: upstream quota failure trips cooldown and emits a plain non-retryable Error", async () => {
    await withTempDir("agy-btw-quota-", async (directory) => {
      const harness = createBtwHarness(directory, {
        promptImpl: async () => { throw new Error("RESOURCE_EXHAUSTED 429 quota exceeded"); },
      });
      const { bridge } = harness;
      const sid = "ses_btw_quota";
        const model = bridge.createLanguageModel("gemini-helium");
        const chunks = await streamTurn(model, sid, { prompt: btwPrompt("quota?"), kind: "generate" });
        const errChunk = chunks.find((c) => c.type === "error");
        expect(errChunk?.error).toBeInstanceOf(Error);
        expect(errChunk?.error?.message).toContain("RESOURCE_EXHAUSTED");
        expect(errChunk?.error?.statusCode).toBeUndefined();
        expect(errChunk?.error?.constructor?.name).not.toBe("APICallError");
        expect(chunks.find((c) => c.type === "finish")?.finishReason?.unified).toBe("error");
        expect(bridge.getModelBlockReason("gemini-helium")).toContain("cooldown is active");

        const procsBefore = harness.procs.length;
        const secondChunks = await streamTurn(model, sid, { prompt: btwPrompt("again?"), kind: "generate" });
        expect(chunksRaw(secondChunks)).toBe("circuit_open");
        expect(secondChunks.find((c) => c.type === "error")?.error).toBeInstanceOf(Error);
        expect(secondChunks.find((c) => c.type === "error")?.error?.statusCode).toBeUndefined();
        expect(harness.procs).toHaveLength(procsBefore);
    });
  });

  test("case 6b: upstream ToS failure latches the account and later /btw calls fail as plain Errors", async () => {
    await withTempDir("agy-btw-tos-", async (directory) => {
      const harness = createBtwHarness(directory, {
        promptImpl: async () => { throw new Error("Account disabled in this account for violation of Terms of Service"); },
      });
      const { bridge } = harness;
      const sid = "ses_btw_tos";
        const model = bridge.createLanguageModel("gemini-helium");
        const chunks = await streamTurn(model, sid, { prompt: btwPrompt("tos?"), kind: "generate" });
        expect(chunks.find((c) => c.type === "error")?.error?.statusCode).not.toBe(403);
        expect((bridge as any).getTosDisabledState()).toBeDefined();

        const procsBefore = harness.procs.length;
        const secondChunks = await streamTurn(model, sid, { prompt: btwPrompt("again?"), kind: "generate" });
        expect(chunksRaw(secondChunks)).toBe("tos_disabled");
        expect(secondChunks.find((c) => c.type === "error")?.error?.message).toContain("Terms of Service violation");
        expect(secondChunks.find((c) => c.type === "error")?.error?.statusCode).toBeUndefined();
        expect(harness.procs).toHaveLength(procsBefore);
    });
  });

  test("case 7a: title and compaction kinds remain auxiliary_refused and spawn no proc", async () => {
    await withHarness("agy-btw-aux-", (directory) => createBtwHarness(directory), async (directory, harness) => {
      const { bridge } = harness;
      const sid = "ses_btw_aux";
        const model = bridge.createLanguageModel("gemini-helium");
        for (const kind of ["title", "compaction"]) {
          const chunks = await streamTurn(model, sid, { prompt: btwPrompt("background"), kind });
          expect(chunksRaw(chunks)).toBe("auxiliary_refused");
          expect(chunkText(chunks)).toContain(`Blocked background request (${kind})`);
        }
        expect(harness.procs).toHaveLength(0);
    });
  });

  test("case 7a-stateless: missing x-opencode-request-kind rejects with non-retryable 400 APICallError and spawns no proc", async () => {
    await withHarness("agy-stateless-refused-", (directory) => createBtwHarness(directory), async (_directory, harness) => {
      const { bridge } = harness;
      const model = bridge.createLanguageModel("gemini-helium");
      let caught: unknown;
      try {
        // SAFETY: test passes minimal OpenCode call options accepted by doGenerate.
        await model.doGenerate({ headers: { "x-opencode-session": "ses_stateless_synthetic" }, prompt: btwPrompt("summarize diff") } as any);
      } catch (err) {
        caught = err;
      }
      expect(APICallError.isInstance(caught)).toBe(true);
      const apiErr = caught as APICallError;
      expect(apiErr.statusCode).toBe(400);
      expect(apiErr.isRetryable).toBe(false);
      expect(apiErr.responseBody).toContain("invalid_request_error");
      expect(apiErr.message).toContain("Stateless and unhooked background requests are not supported");
      expect(apiErr.message).not.toMatch(/tool[_ ]?choice/i);

      // SAFETY: test passes minimal OpenCode stream options accepted by doStream.
      const { stream } = await model.doStream({ headers: { "x-opencode-request-kind": "   ", "x-opencode-session": "ses_stateless_ws" }, prompt: btwPrompt("summarize diff") } as any);
      const chunks = await drainStream(stream);
      expect(chunksRaw(chunks)).toBe("auxiliary_refused");
      const errChunk = chunks.find((c) => c.type === "error")?.error;
      expect(APICallError.isInstance(errChunk)).toBe(true);
      expect((errChunk as APICallError).statusCode).toBe(400);
      expect((errChunk as APICallError).isRetryable).toBe(false);
      expect(harness.procs).toHaveLength(0);
    });
  });

  test("case 7b: generate hook clears system and tools for agy-client and preserves them for other providers", async () => {
    await withTempDir("agy-btw-generate-hook-", async (directory) => {
      const storage = createStorage();
      storage.data.set(SETTINGS_STORAGE_KEY, { codeMode: { enabled: false }, skills: false, worktrees: false, quotaBridge: { enabled: false } });
      storage.data.set(SETTINGS_MIGRATED_STORAGE_KEY, { migratedAt: 0, version: 1 });
      const sessionHooks = new Map<string, Array<(input: any) => any>>();
      const eventQueue = {
        closed: false,
        notifyFn: undefined as (() => void) | undefined,
        subscribe({ signal }: { signal?: AbortSignal } = {}) {
          const queue: any[] = [];
          const self = this;
          signal?.addEventListener("abort", () => { self.closed = true; self.notifyFn?.(); }, { once: true });
          return {
            async *[Symbol.asyncIterator]() {
              while (!self.closed && !signal?.aborted) {
                if (queue.length > 0) { yield queue.shift(); continue; }
                await new Promise<void>((resolve) => { self.notifyFn = resolve; });
              }
            },
          };
        },
      };
      const ctx: any = {
        location: { directory, project: { id: "proj_btw_hook" } },
        options: {},
        storage,
        provider: {
          transform: async (fn: any) => {
            const map = new Map<string, any>();
            fn({ get: (id: string) => map.get(id), add: (entry: any) => map.set(entry?.info?.id, entry), remove: (id: string) => map.delete(id) });
          },
          reload: async () => {},
        },
        aisdk: { hook: async () => ({ dispose: async () => {} }) },
        session: {
          get: async ({ sessionID }: any) => ({ id: sessionID, location: { directory } }),
          hook: async (name: string, cb: (input: any) => any) => {
            const list = sessionHooks.get(name) ?? [];
            list.push(cb);
            sessionHooks.set(name, list);
            return { dispose: async () => {} };
          },
        },
        event: { subscribe: (opts: any) => eventQueue.subscribe(opts) },
        agent: { list: async () => ({ data: [] }) },
        model: { default: async () => undefined, list: async () => ({ data: [] }) },
      };
      const servicesCtx = {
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
      const hydrateSpy = spyOn(AgySessionBridge.prototype, "hydrateCatalog" as any).mockImplementation(async function (this: AgySessionBridge) { void this; });
      let dispose: (() => Promise<void>) | undefined;
      try {
        dispose = (await plugin.setup(servicesCtx as any)) as unknown as () => Promise<void>;
        const generateHooks = sessionHooks.get("generate") ?? [];
        expect(generateHooks).toHaveLength(1);
        const hook = generateHooks[0];
        const acpInput: any = {
          sessionID: "ses_hook_acp",
          model: { providerID: ACP_PROVIDER_ID },
          messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
          system: ["system prompt"],
          tools: { read: {} },
        };
        await hook(acpInput);
        expect(acpInput.system).toEqual([]);
        expect(acpInput.tools).toEqual({});
        expect(acpInput.messages[0].content[0].text).toBe("hi");

        const otherInput: any = {
          sessionID: "ses_hook_other",
          model: { providerID: "openai" },
          messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
          system: ["system prompt"],
          tools: { read: {} },
        };
        await hook(otherInput);
        expect(otherInput.system).toEqual(["system prompt"]);
        expect(otherInput.tools).toEqual({ read: {} });
      } finally {
        hydrateSpy.mockRestore();
        await dispose?.().catch(() => {});
      }
    });
  });

  test("case 8a: btw timeout cancels and disposes the ephemeral proc and removes it from activeProcs", async () => {
    await withTempDir("agy-btw-timeout-", async (directory) => {
      const harness = createBtwHarness(directory, {
        btwTimeoutMs: 60,
        promptImpl: async () => await new Promise<any>(() => {}),
      });
      const { bridge } = harness;
      const sid = "ses_btw_timeout";
        const model = bridge.createLanguageModel("gemini-helium");
        const chunks = await streamTurn(model, sid, { prompt: btwPrompt("slow?"), kind: "generate" });
        expect(chunks.find((c) => c.type === "error")?.error?.message).toContain("timed out");
        expect(chunks.find((c) => c.type === "finish")?.finishReason?.unified).toBe("error");
        await waitForCondition(() => harness.procs[0]?.disposed === true && !(bridge as any).activeProcs.has(harness.procs[0]));
        expect(harness.procs[0].notifyCancelCalls).toHaveLength(1);
        expect(harness.procs[0].notifyCancelCalls[0]).toBe(harness.promptCalls[0].sessionId);
    });
  });

  test("case 8b: disposeAll mid-/btw cancels and disposes the ephemeral proc and removes it from activeProcs", async () => {
    await withTempDir("agy-btw-dispose-", async (directory) => {
      let markStarted: () => void = () => {};
      const promptStarted = new Promise<void>((resolve) => { markStarted = resolve; });
      const harness = createBtwHarness(directory, {
        promptImpl: async () => {
          markStarted();
          await new Promise<any>(() => {});
        },
      });
      const { bridge } = harness;
      const sid = "ses_btw_dispose";
        const model = bridge.createLanguageModel("gemini-helium");
        const { stream } = await model.doStream({ prompt: btwPrompt("hang?"), headers: btwHeaders(sid) } as any);
        const draining = drainStream(stream);
        await promptStarted;
        await bridge.disposeAll({ allowHandover: false });
        const chunks = await draining;
        expect(chunks.find((c) => c.type === "error")).toBeDefined();
        expect(chunks.find((c) => c.type === "finish")?.finishReason?.unified).toBe("error");
        await waitForCondition(() => harness.procs[0]?.disposed === true && !(bridge as any).activeProcs.has(harness.procs[0]));
        expect(harness.procs[0].notifyCancelCalls.length).toBeGreaterThanOrEqual(1);
    });
  });

  test("warm slot: second /btw in same session/cwd/auth reuses the parked proc without initialize/authenticate and leaks no prior text", async () => {
    await withTempDir("agy-btw-warm-", async (directory) => {
      let answerSeq = 0;
      const harness = createBtwHarness(directory, {
        promptImpl: async (proc, sessionId) => {
          proc.handlers.onUpdate(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `answer-${++answerSeq}` } });
          return { stopReason: "end_turn" };
        },
      });
      const { bridge } = harness;
      const sid = "ses_btw_warm";
        const model = bridge.createLanguageModel("gemini-helium");
        const firstChunks = await streamTurn(model, sid, { prompt: btwPrompt("first?"), kind: "generate" });
        expect(chunkText(firstChunks)).toContain("answer-1");
        await waitForCondition(() => (bridge as any).btwWarmProc?.proc === harness.procs[0]);
        expect(harness.procs).toHaveLength(1);
        expect(harness.procs[0].initializeCalls).toBe(1);
        expect(harness.procs[0].authenticateCalls).toBe(1);
        expect(harness.procs[0].disposed).toBe(false);
        expect((bridge as any).activeProcs.has(harness.procs[0])).toBe(false);

        const secondChunks = await streamTurn(model, sid, { prompt: btwPrompt("second?"), kind: "generate" });
        expect(chunkText(secondChunks)).toContain("answer-2");
        expect(chunkText(secondChunks)).not.toContain("answer-1");
        await waitForCondition(() => (bridge as any).btwWarmProc?.proc === harness.procs[0]);
        expect(harness.procs).toHaveLength(1);
        expect(harness.procs[0].initializeCalls).toBe(1);
        expect(harness.procs[0].authenticateCalls).toBe(1);
        expect(harness.procs[0].closeSessionCalls).toHaveLength(2);
    });
  });

  test("warm slot: sessionID mismatch disposes the parked proc and spawns a fresh initialized proc", async () => {
    await withHarness("agy-btw-warm-sid-", (directory) => createBtwHarness(directory), async (directory, harness) => {
      const { bridge } = harness;
        const model = bridge.createLanguageModel("gemini-helium");
        await streamTurn(model, "ses_btw_warm_a", { prompt: btwPrompt("one?"), kind: "generate" });
        await waitForCondition(() => (bridge as any).btwWarmProc?.proc === harness.procs[0]);

        const secondChunks = await streamTurn(model, "ses_btw_warm_b", { prompt: btwPrompt("two?"), kind: "generate" });
        expect(chunkText(secondChunks)).toContain("side answer");
        await waitForCondition(() => (bridge as any).btwWarmProc?.proc === harness.procs[1]);
        expect(harness.procs).toHaveLength(2);
        expect(harness.procs[0].disposed).toBe(true);
        expect(harness.procs[1].initializeCalls).toBe(1);
        expect(harness.procs[1].authenticateCalls).toBe(1);
    });
  });

  test("warm slot: cwd mismatch disposes the parked proc and spawns a fresh proc", async () => {
    await withHarness("agy-btw-warm-cwd-", (directory) => createBtwHarness(directory), async (directory, harness) => {
      const { bridge } = harness;
      const sid = "ses_btw_warm_cwd";
        const model = bridge.createLanguageModel("gemini-helium");
        await streamTurn(model, sid, { prompt: btwPrompt("one?"), kind: "generate" });
        await waitForCondition(() => (bridge as any).btwWarmProc?.proc === harness.procs[0]);
        const parent = (bridge as any).getOrCreateSession(sid);
        parent.cwd = `${directory}-elsewhere`;
        parent.acpSessionId = undefined;

        await streamTurn(model, sid, { prompt: btwPrompt("two?"), kind: "generate" });
        await waitForCondition(() => (bridge as any).btwWarmProc?.proc === harness.procs[1]);
        expect(harness.procs).toHaveLength(2);
        expect(harness.procs[0].disposed).toBe(true);
        expect(harness.procs[1].initializeCalls).toBe(1);
    });
  });

  test("warm slot: auth mismatch disposes the parked proc and spawns a fresh proc", async () => {
    await withHarness("agy-btw-warm-auth-", (directory) => createBtwHarness(directory), async (directory, harness) => {
      const { bridge } = harness;
      const sid = "ses_btw_warm_auth";
        const model = bridge.createLanguageModel("gemini-helium");
        await streamTurn(model, sid, { prompt: btwPrompt("one?"), kind: "generate" });
        await waitForCondition(() => (bridge as any).btwWarmProc?.proc === harness.procs[0]);
        (bridge as any).btwWarmProc.authKey = "stale-auth-key";

        await streamTurn(model, sid, { prompt: btwPrompt("two?"), kind: "generate" });
        await waitForCondition(() => (bridge as any).btwWarmProc?.proc === harness.procs[1]);
        expect(harness.procs).toHaveLength(2);
        expect(harness.procs[0].disposed).toBe(true);
        expect(harness.procs[1].initializeCalls).toBe(1);
    });
  });

  test("warm slot: upstream error disposes without parking", async () => {
    await withTempDir("agy-btw-warm-error-", async (directory) => {
      const harness = createBtwHarness(directory, {
        promptImpl: async () => { throw new Error("boom generic"); },
      });
      const { bridge } = harness;
        const model = bridge.createLanguageModel("gemini-helium");
        const chunks = await streamTurn(model, "ses_btw_warm_error", { prompt: btwPrompt("boom?"), kind: "generate" });
        expect(chunks.find((c) => c.type === "error")?.error?.message).toContain("boom generic");
        await waitForCondition(() => harness.procs[0]?.disposed === true);
        expect((bridge as any).btwWarmProc).toBeUndefined();
    });
  });

  test("warm slot: global block tripped during the prompt prevents parking", async () => {
    await withTempDir("agy-btw-warm-block-", async (directory) => {
      let bridgeRef: any;
      const harness = createBtwHarness(directory, {
        promptImpl: async (proc, sessionId) => {
          bridgeRef.tripCircuitBreaker("test global block", "global");
          proc.handlers.onUpdate(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "blocked answer" } });
          return { stopReason: "end_turn" };
        },
      });
      const { bridge } = harness;
      bridgeRef = bridge;
        const model = bridge.createLanguageModel("gemini-helium");
        const chunks = await streamTurn(model, "ses_btw_warm_block", { prompt: btwPrompt("block?"), kind: "generate" });
        expect(chunkText(chunks)).toContain("blocked answer");
        await waitForCondition(() => harness.procs[0]?.disposed === true);
        expect((bridge as any).btwWarmProc).toBeUndefined();
    });
  });

  test("warm slot: idle timeout disposes the parked proc", async () => {
    await withHarness("agy-btw-warm-idle-", (directory) => createBtwHarness(directory, { warmProcIdleMs: 40 }), async (directory, harness) => {
      const { bridge } = harness;
        const model = bridge.createLanguageModel("gemini-helium");
        await streamTurn(model, "ses_btw_warm_idle", { prompt: btwPrompt("idle?"), kind: "generate" });
        await waitForCondition(() => (bridge as any).btwWarmProc?.proc === harness.procs[0]);
        await waitForCondition(() => harness.procs[0]?.disposed === true && (bridge as any).btwWarmProc === undefined);
    });
  });

  test("warm slot: bridge disposal disposes the parked proc", async () => {
    await withHarness("agy-btw-warm-dispose-", (directory) => createBtwHarness(directory), async (directory, harness) => {
      const { bridge } = harness;
      const sid = "ses_btw_warm_dispose";
        const model = bridge.createLanguageModel("gemini-helium");
        await streamTurn(model, sid, { prompt: btwPrompt("dispose?"), kind: "generate" });
        await waitForCondition(() => (bridge as any).btwWarmProc?.proc === harness.procs[0]);
        await bridge.disposeAll({ allowHandover: false });
        expect(harness.procs[0].disposed).toBe(true);
        expect((bridge as any).btwWarmProc).toBeUndefined();
    });
  });
});

describe("buildUsage context accounting", () => {
  test("buildUsage and buildTokenUsage cover scaling, exact-fit, missing-field, and absent-active cases", () => {
    const buildUsageCases: Array<readonly [ReturnType<typeof buildUsage>, ReturnType<typeof buildUsage>]> = [
      [
        buildUsage(
          {
            inputTokens: 1_500_000,
            cachedReadTokens: 1_100_000,
            cachedWriteTokens: 100_000,
            outputTokens: 1_017_447,
            thoughtTokens: 244_944,
          },
          265_487,
        ),
        {
          inputTokens: { total: 158_188, noCache: 31_637, cacheRead: 116_005, cacheWrite: 10_546 },
          outputTokens: { total: 107_299, text: 81_467, reasoning: 25_832 },
        },
      ],
      [
        buildUsage(
          { inputTokens: 1000, cachedReadTokens: 200, cachedWriteTokens: 100, outputTokens: 200, thoughtTokens: 50 },
          1200,
        ),
        {
          inputTokens: { total: 1000, noCache: 700, cacheRead: 200, cacheWrite: 100 },
          outputTokens: { total: 200, text: 150, reasoning: 50 },
        },
      ],
      [
        buildUsage(undefined, 24_100),
        {
          inputTokens: { total: 24_100, noCache: 24_100, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: undefined, text: undefined, reasoning: undefined },
        },
      ],
      [
        buildUsage({ outputTokens: 400, thoughtTokens: 100 }, 1000),
        {
          inputTokens: { total: 600, noCache: 600, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 400, text: 300, reasoning: 100 },
        },
      ],
      [
        buildUsage({ outputTokens: 1500, thoughtTokens: 100 }, 1000),
        {
          inputTokens: { total: 1000, noCache: 1000, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 0, text: 0, reasoning: 0 },
        },
      ],
      [
        buildUsage({ outputTokens: 1500 }, 1000),
        {
          inputTokens: { total: 1000, noCache: 1000, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 0, text: 0, reasoning: undefined },
        },
      ],
      [
        buildUsage({ inputTokens: 1000, cachedReadTokens: 200 }, 500),
        {
          inputTokens: { total: 500, noCache: 400, cacheRead: 100, cacheWrite: undefined },
          outputTokens: { total: undefined, text: undefined, reasoning: undefined },
        },
      ],
      [
        buildUsage({ inputTokens: 1000, outputTokens: 0 }, 500),
        {
          inputTokens: { total: 500, noCache: 500, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 0, text: 0, reasoning: undefined },
        },
      ],
      [
        buildUsage({
          inputTokens: 1000,
          cachedReadTokens: 200,
          cachedWriteTokens: 100,
          outputTokens: 200,
          thoughtTokens: 50,
        }),
        {
          inputTokens: { total: 1000, noCache: 700, cacheRead: 200, cacheWrite: 100 },
          outputTokens: { total: 200, text: 150, reasoning: 50 },
        },
      ],
      [
        buildUsage({ inputTokens: 100, cachedReadTokens: 300, cachedWriteTokens: 50, outputTokens: 20 }),
        {
          inputTokens: { total: 450, noCache: 100, cacheRead: 300, cacheWrite: 50 },
          outputTokens: { total: 20, text: 20, reasoning: undefined },
        },
      ],
    ];
    for (const [actual, expected] of buildUsageCases) expect(actual).toEqual(expected);

    const buildTokenUsageCases: Array<readonly [ReturnType<typeof buildTokenUsage>, ReturnType<typeof buildTokenUsage>]> = [
      [
        buildTokenUsage({
          inputTokens: 1000,
          cachedReadTokens: 200,
          cachedWriteTokens: 100,
          outputTokens: 200,
          thoughtTokens: 50,
        }),
        { input: 700, output: 150, reasoning: 50, cache: { read: 200, write: 100 } },
      ],
      [
        buildTokenUsage({ inputTokens: 100, cachedReadTokens: 300, cachedWriteTokens: 50, outputTokens: 20 }),
        { input: 100, output: 20, reasoning: 0, cache: { read: 300, write: 50 } },
      ],
      [
        buildTokenUsage({ outputTokens: 10, thoughtTokens: 50 }),
        { input: 0, output: 10, reasoning: 50, cache: { read: 0, write: 0 } },
      ],
      [buildTokenUsage(undefined), undefined],
      [buildTokenUsage({}), undefined],
    ];
    for (const [actual, expected] of buildTokenUsageCases) expect(actual).toEqual(expected);
  });
});


// ---------------------------------------------------------------------------
// Isolated bridge lifecycle scenarios
// ---------------------------------------------------------------------------

const yieldTick = () => new Promise<void>((resolve) => setImmediate(resolve));

interface LifecycleProc {
  readonly id: number;
  readonly sessionID: string;
  isClosed: boolean;
  disposed: boolean;
}

interface LifecycleForm {
  readonly sessionID: string;
  readonly id: string;
  status: "pending" | "cancelled" | "answered";
  answer?: Record<string, unknown>;
}

function createLifecycleHarness(directory: string) {
  const storage = createStorage();
  const liveProcs = new Map<number, LifecycleProc & Record<string, any>>();
  let nextProcId = 0;
  let nextFormId = 0;
  let formsCreated = 0;
  const forms = new Map<string, LifecycleForm>();
  const formsCancelled: Array<{ readonly sessionID: string; readonly formID: string }> = [];
  const promptHooks = new Map<string, (blocks: ReadonlyArray<any>) => Promise<void>>();
  const scriptedUpdates = new Map<string, any[]>();

  const createProc = (procOptions: any): any => {
    const id = ++nextProcId;
    const sessionID: string = procOptions?.env?.OPENCODE_SESSION_ID ?? "";
    const handlers: any = {
      onUpdate: procOptions?.onUpdate,
      onPermissionRequest: procOptions?.onPermissionRequest,
      onElicitationRequest: procOptions?.onElicitationRequest,
      onExit: procOptions?.onExit,
    };
    let exitEmitted = false;
    const proc: LifecycleProc & Record<string, any> = makeFakeAcpProc({
      id,
      sessionID,
      disposed: false,
      agentVersion: undefined,
      initialize: async () => {
        await yieldTick();
        if (proc.isClosed) throw new Error("proc closed");
        return { agentInfo: { version: "1.6.0" } };
      },
      newSession: async () => {
        await yieldTick();
        if (proc.isClosed) throw new Error("proc closed");
        return { sessionId: `acp-${id}`, models: { currentModelId: "gemini-4-neon" } };
      },
      resumeSession: async (_sessionId: string) => {
        await yieldTick();
        if (proc.isClosed) throw new Error("proc closed");
        return { sessionId: `acp-${id}`, models: { currentModelId: "gemini-4-neon" } };
      },
      forkSession: async (_sessionId: string) => {
        await yieldTick();
        if (proc.isClosed) throw new Error("proc closed");
        return { sessionId: `acp-fork-${id}`, models: { currentModelId: "gemini-4-neon" } };
      },
      setConfigOption: async () => {
        await yieldTick();
        if (proc.isClosed) throw new Error("proc closed");
        return { configOptions: [] };
      },
      setModel: async () => {
        await yieldTick();
        if (proc.isClosed) throw new Error("proc closed");
        return {};
      },
      prompt: async (_sessionId: string, blocks?: ReadonlyArray<any>) => {
        await yieldTick();
        if (proc.isClosed) throw new Error("proc closed");
        const hook = promptHooks.get(sessionID);
        if (hook) {
          promptHooks.delete(sessionID);
          await hook(blocks ?? []);
        }
        if (proc.isClosed) throw new Error("proc closed");
        const scripted = scriptedUpdates.get(sessionID);
        if (scripted) {
          scriptedUpdates.delete(sessionID);
          for (const update of scripted) handlers.onUpdate?.(`acp-${id}`, update);
          return { stopReason: "end_turn" };
        }
        handlers.onUpdate?.(`acp-${id}`, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "pong" },
        });
        return { stopReason: "end_turn" };
      },
      closeSession: async () => ({}),
      setMcpServers: (servers: readonly unknown[]) => {
        proc.mcpServers = servers;
      },
      rebindHandlers: (next: any) => Object.assign(handlers, next),
      dispose: async () => {
        proc.disposed = true;
        proc.isClosed = true;
        liveProcs.delete(id);
        if (!exitEmitted) {
          exitEmitted = true;
          handlers.onExit?.(0, null, "");
        }
      }
    });
    liveProcs.set(id, proc);
    return proc;
  };

  const ctx = {
    location: { directory },
    storage,
    session: {
      get: async () => undefined,
      form: {
        create: async (input: any) => {
          await yieldTick();
          const id = `form-${++nextFormId}`;
          formsCreated += 1;
          forms.set(id, { sessionID: String(input.sessionID), id, status: "pending" });
          return { id };
        },
        get: async (input: any) => {
          await yieldTick();
          const form = forms.get(String(input.formID));
          if (!form) return undefined;
          return { state: { status: form.status, ...(form.answer ? { answer: form.answer } : {}) } };
        },
        cancel: async (input: any) => {
          await yieldTick();
          const form = forms.get(String(input.formID));
          if (form) form.status = "cancelled";
          formsCancelled.push({ sessionID: String(input.sessionID), formID: String(input.formID) });
          return {};
        },
      },
    },
    worktree: { list: async () => [] },
    agent: {
      get: async () => {
        await yieldTick();
        return undefined;
      },
    },
    skill: {
      list: async () => {
        await yieldTick();
        return [];
      },
    },
    permission: { assert: async () => {} },
    provider: { reload: async () => {} },
  } as any;

  const broker = {
    isEnabled: true,
    hasActiveRuns: () => false,
    ownsChildSession: (_parentID: string, childID: string) => childID.startsWith("child-"),
    hasOtherActiveRuns: () => false,
    consumeSettledChildIds: () => new Set<string>(),
    buildMcpServer: async () => undefined,
    revokeSession: async () => {},
    getStatusInfo: () => undefined,
  };

  const makeBridge = (overrides: Record<string, unknown> = {}) => {
    const bridge = new AgySessionBridge(ctx, directory, {
      codeMode: { enabled: false },
      disableHandover: true,
      subagentBroker: broker as any,
      createProc,
      ...overrides,
    } as any);
    return trackBridge(bridge);
  };

  return {
    makeBridge,
    storage,
    liveProcs,
    formsCancelled,
    promptHooks,
    scriptedUpdates,
    get formsCreated() {
      return formsCreated;
    },
  };
}

async function runLifecycleTurn(bridge: AgySessionBridge, sessionID: string, text = "ping") {
  const parts: any[] = [];
  let rawFinish = "missing_finish";
  try {
    const result = await bridge.createLanguageModel("gemini-4-neon").doStream({
      prompt: [{ role: "user", content: [{ type: "text", text }] }],
      headers: primaryHeaders(sessionID, "build"),
    } as any);
    const reader = result.stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      if (value?.type === "finish") rawFinish = String(value.finishReason?.raw ?? "unknown");
      if (value?.type === "error") rawFinish = `error:${String(value.error?.message ?? value.error).slice(0, 120)}`;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    rawFinish = /Session was deleted|plugin was disposed/i.test(msg) ? "aborted" : `throw:${msg.slice(0, 120)}`;
  }
  return { rawFinish, parts };
}

interface Ag151HarnessOptions {
  readonly supportsSystemPromptAppend?: boolean;
  readonly newSessionExtra?: Record<string, unknown>;
  readonly builtins?: boolean;
}

function createAg151Harness(directory: string, options: Ag151HarnessOptions = {}) {
  const storage = createStorage();
  const newSessionCalls: any[][] = [];
  const resumeSessionCalls: any[][] = [];
  const forkSessionCalls: any[][] = [];
  const setConfigOptionCalls: Array<{ readonly sessionId: string; readonly configId: string; readonly value: string }> = [];
  const mcpServerSnapshots: ReadonlyArray<any>[] = [];
  const promptCalls: PromptCall[] = [];
  let nextSessionNum = 0;

  const createProc = (procOptions: any): any => {
    const snapshotIndex = mcpServerSnapshots.length;
    mcpServerSnapshots.push(procOptions?.mcpServers ?? []);
    const handlers = { onUpdate: procOptions?.onUpdate, onExit: procOptions?.onExit };
    const proc: any = makeFakeAcpProc({
      agentVersion: "1.5.31",
      supportsAudio: () => true,
      supportsSystemPromptAppend: () => options.supportsSystemPromptAppend === true,
      initialize: async () => ({ agentInfo: { version: "1.5.31" } }),
      newSession: async (...args: any[]) => {
        newSessionCalls.push(args);
        return {
          sessionId: `acp-${++nextSessionNum}`,
          models: { currentModelId: "gemini-4-neon" },
          configOptions: [{ id: "model", currentValue: "gemini-4-neon", options: [] }],
          ...(options.newSessionExtra ?? {}),
        };
      },
      resumeSession: async (...args: any[]) => {
        resumeSessionCalls.push(args);
        return { sessionId: args[0], models: { currentModelId: "gemini-4-neon" } };
      },
      forkSession: async (...args: any[]) => {
        forkSessionCalls.push(args);
        return { sessionId: `acp-fork-${++nextSessionNum}`, models: { currentModelId: "gemini-4-neon" } };
      },
      setConfigOption: async (sessionId: string, configId: string, value: string) => {
        setConfigOptionCalls.push({ sessionId, configId, value });
        return { configOptions: [] };
      },
      prompt: async (sessionId: string, blocks: ReadonlyArray<any>) => {
        promptCalls.push({ sessionId, blocks });
        handlers.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Completed" } });
        return { stopReason: "end_turn" };
      },
      rebindHandlers: (next: any) => Object.assign(handlers, next),
      setMcpServers: (servers: ReadonlyArray<any>) => { mcpServerSnapshots[snapshotIndex] = servers; },
      dispose: async () => {
        if (proc.isClosed) return;
        proc.isClosed = true;
        handlers.onExit?.(0, null, "");
      }
    });
    return proc;
  };

  const subagentBroker = {
    isEnabled: () => true,
    hasActiveRuns: () => false,
    buildMcpServer: async () => ({ type: "http", name: "opencode-subagent", url: "http://127.0.0.1:1/subagent", headers: [] }),
    revokeSession: async () => {},
  };
  const bridge = new AgySessionBridge(
    {
      location: { directory, project: { id: "proj_151" } },
      storage,
      permission: { assert: async () => {} },
      provider: { reload: async () => {} },
      session: {
        get: async ({ sessionID }: any) => ({ id: sessionID, location: { directory } }),
        context: async () => [],
      },
      skill: { list: async () => ({ location: { directory }, data: [] }) },
    } as any,
    directory,
    {
      codeMode: { enabled: false },
      skills: false,
      worktrees: false,
      disableHandover: true,
      createProc,
      ...(options.builtins
        ? {
            subagentBroker,
            getOpenCodeMcpServers: () => [["forwarded", { type: "remote", url: "https://mcp.example.com/rpc" }]] as ReadonlyArray<readonly [string, any]>,
            mcpForward: { enabled: true, allow: ["forwarded"] },
          }
        : {}),
    } as any,
  );
  trackBridge(bridge);
  if (options.builtins) {
    (bridge as any).codeModeEnabled = true;
    (bridge as any).codeModeHost = {
      buildMcpServer: async () => ({ type: "http", name: "code", url: "http://127.0.0.1:1/code", headers: [] }),
      revokeSession: async () => {},
      getProxiedMcpNames: () => [],
      refreshProxiedMcpNames: async () => [],
      getOpenCodeToolNames: () => ["models"],
      dispose: async () => {},
    };
    (bridge as any).skillsEnabled = true;
    (bridge as any).skillBridgeHost = {
      isEnabled: true,
      getCatalogGeneration: () => 0,
      listCatalogSkillsCached: async (cwd: string) => (await (bridge as any).ctx.skill.list({ location: { directory: cwd } })).data,
      buildMcpServer: async () => ({ type: "http", name: "opencode-skill", url: "http://127.0.0.1:1/skill", headers: [] }),
      revokeSession: async () => {},
      dispose: async () => {},
    };
    (bridge as any).worktreesEnabled = true;
    (bridge as any).worktreeBridgeHost = {
      buildMcpServer: async () => ({ type: "http", name: "opencode-worktree", url: "http://127.0.0.1:1/worktree", headers: [] }),
      revokeSession: async () => {},
      getAvailableToolNames: () => ["worktree_list"],
      dispose: async () => {},
    };
  }
  return { bridge, storage, newSessionCalls, resumeSessionCalls, forkSessionCalls, setConfigOptionCalls, mcpServerSnapshots, promptCalls };
}

describe("agy 1.5.31 compatibility", () => {
  test("buildModelCatalog honors server-reported per-family default thought levels", () => {
    const families = ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"] as const;
    const availableModels = families.flatMap((id) => ["low", "medium", "high"].map((level) => ({ modelId: `${id}-${level}`, name: id })));
    const configOptions = [
      { id: "model", currentValue: "gemini-4-neon", options: families.map((id) => ({ value: id, name: id })) },
      {
        id: "thought_level",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ];
    const probedDefaults = new Map<string, string>([["gemini-4-carbon", "low"]]);

    const withCurrent = buildModelCatalog(
      { models: { currentModelId: "gemini-4-neon-high", availableModels }, configOptions },
      undefined,
      undefined,
      probedDefaults,
    );
    expect(withCurrent.find((m) => m.id === "gemini-4-neon")?.defaultAcpModelId).toBe("gemini-4-neon-high");
    expect(withCurrent.find((m) => m.id === "gemini-4-carbon")?.defaultAcpModelId).toBe("gemini-4-carbon-low");
    expect(withCurrent.find((m) => m.id === "gemini-4-hydrogen")?.defaultAcpModelId).toBe("gemini-4-hydrogen-medium");

    const withoutCurrent = buildModelCatalog({ models: { availableModels }, configOptions });
    expect(withoutCurrent.find((m) => m.id === "gemini-4-neon")?.defaultAcpModelId).toBe("gemini-4-neon-high");
    expect(withoutCurrent.find((m) => m.id === "gemini-4-carbon")?.defaultAcpModelId).toBe("gemini-4-carbon-medium");

    expect(buildModelCatalog({})).toEqual([]);
    expect(buildModelCatalog({ models: { availableModels: [] }, configOptions: [] })).toEqual([]);
    expect(resolveAcpModelTarget([], "gemini-helium", undefined)).toEqual({
      baseModelId: "gemini-helium",
      acpModelId: "gemini-helium",
      thoughtLevel: undefined,
    });
    expect(resolveAcpModelTarget([], "gemini-helium", "low")).toEqual({
      baseModelId: "gemini-helium",
      acpModelId: "gemini-helium-low",
      thoughtLevel: "low",
    });
  });

  test("SessionBridge records probed default thought level from setConfigOption result and updates catalog default", async () => {
    await withHarness("agy-160-probed-default-", (directory) => createAg151Harness(directory), async (directory, harness) => {
        const families = ["gemini-4-neon", "gemini-4-carbon"] as const;
        const modelOptions = families.map((id) => ({ value: id, name: id }));
        const thoughtOptions = [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ];
        const availableModels = families.flatMap((id) => ["low", "medium", "high"].map((level) => ({ modelId: `${id}-${level}`, name: id })));
        const bridgeAny = harness.bridge as any;
        bridgeAny.updateCatalogFromSessionData({
          models: { availableModels },
          configOptions: [
            { id: "model", currentValue: "gemini-4-neon", options: modelOptions },
            { id: "thought_level", currentValue: "medium", options: thoughtOptions },
          ],
        });
        await bridgeAny.catalogWriteChain;
        expect(harness.bridge.getModels().find((m: any) => m.id === "gemini-4-neon")?.defaultAcpModelId).toBe("gemini-4-neon-medium");

        // Mirrors applyModelSelection: setConfigOption("model", ...) returns configOptions carrying thought_level.currentValue.
        bridgeAny.updateCatalogFromSessionData(
          {
            configOptions: [
              { id: "model", currentValue: "gemini-4-neon", options: modelOptions },
              { id: "thought_level", currentValue: "high", options: thoughtOptions },
            ],
          },
          "gemini-4-neon",
        );
        await bridgeAny.catalogWriteChain;
        expect(bridgeAny.probedDefaultThoughtLevels.get("gemini-4-neon")).toBe("high");
        expect(harness.bridge.getModels().find((m: any) => m.id === "gemini-4-neon")?.defaultAcpModelId).toBe("gemini-4-neon-high");
    });
  });

  test("resolveAcpModelTarget omits default thoughtLevel while keeping explicit variants", () => {
    const catalog = [{
      id: "gemini-4-neon",
      name: "Gemini 4 Neon",
      family: "gemini-4-neon",
      defaultAcpModelId: "gemini-4-neon-high",
      variants: ["low", "medium", "high", "xhigh"].map((level) => ({ id: level, acpModelId: `gemini-4-neon-${level}`, thoughtLevel: level })),
    }];
    expect(resolveAcpModelTarget(catalog, "gemini-4-neon", undefined)).toEqual({
      baseModelId: "gemini-4-neon",
      acpModelId: "gemini-4-neon-high",
      thoughtLevel: undefined,
    });
    expect(resolveAcpModelTarget(catalog, "gemini-4-neon", "default").thoughtLevel).toBeUndefined();
    expect(resolveAcpModelTarget(catalog, "gemini-4-neon", "low")).toEqual({
      baseModelId: "gemini-4-neon",
      acpModelId: "gemini-4-neon-low",
      thoughtLevel: "low",
    });
  });

  test("default variant omits thought_level on set_config_option while explicit variants still send it", async () => {
    await withHarness("agy-151-model-effort-", (directory) => createAg151Harness(directory), async (directory, harness) => {
      const sessionID = "ses_151_model_effort";
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        let promptHistory: any[] = [];
        const runTurn = async (variant?: string) => {
          const prompt = [...promptHistory, ...userPrompt];
          promptHistory = [...prompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }];
          await streamTurn(model, sessionID, { prompt, variant });
        };
        await runTurn();
        expect(harness.setConfigOptionCalls).toEqual([]);

        harness.setConfigOptionCalls.length = 0;
        await runTurn("high");
        expect(harness.setConfigOptionCalls).toEqual([
          { sessionId: "acp-1", configId: "model", value: "gemini-4-neon" },
          { sessionId: "acp-1", configId: "thought_level", value: "high" },
        ]);

        harness.setConfigOptionCalls.length = 0;
        await runTurn();
        expect(harness.setConfigOptionCalls).toEqual([
          { sessionId: "acp-1", configId: "model", value: "gemini-4-neon" },
        ]);
    });
  });

  test("session/new seeded configOptions skips redundant set_config_option for default and matching explicit effort", async () => {
    await withTempDir("agy-perf-seed-default-", async (directory) => {
      const thoughtOptions = [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ];
      const harness = createAg151Harness(directory, {
        newSessionExtra: {
          configOptions: [
            { id: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
            { id: "thought_level", currentValue: "medium", options: thoughtOptions },
          ],
        },
      });
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        // Default effort on Turn 1 -> 0 setConfigOption calls.
        await streamTurn(model, "ses_seed_default");
        expect(harness.setConfigOptionCalls).toEqual([]);

        // Matching explicit effort on Turn 1 -> 0 setConfigOption calls.
        await streamTurn(model, "ses_seed_explicit", { variant: "medium" });
        expect(harness.setConfigOptionCalls).toEqual([]);
    });
  });

  test("switching effort on same base model sends only thought_level, while switching back to default sends model", async () => {
    await withTempDir("agy-perf-effort-switch-", async (directory) => {
      const thoughtOptions = [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ];
      const harness = createAg151Harness(directory, {
        newSessionExtra: {
          configOptions: [
            { id: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
            { id: "thought_level", currentValue: "medium", options: thoughtOptions },
          ],
        },
      });
      const sessionID = "ses_perf_effort_switch";
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        let promptHistory: any[] = [];
        const runTurn = async (variant?: string) => {
          const prompt = [...promptHistory, ...userPrompt];
          promptHistory = [...prompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }];
          await streamTurn(model, sessionID, { prompt, variant });
        };

        await runTurn("medium");
        expect(harness.setConfigOptionCalls).toEqual([]);

        await runTurn("high");
        expect(harness.setConfigOptionCalls).toEqual([
          { sessionId: "acp-1", configId: "thought_level", value: "high" },
        ]);

        harness.setConfigOptionCalls.length = 0;
        await runTurn();
        expect(harness.setConfigOptionCalls).toEqual([
          { sessionId: "acp-1", configId: "model", value: "gemini-4-neon" },
        ]);
    });
  });

  test("live turn with unchanged base instructions and changed bridge instructions prepends only the bridge delta", async () => {
    await withHarness("agy-perf-ins-live-delta-", (directory) => createAg151Harness(directory, { supportsSystemPromptAppend: false, builtins: true }), async (directory, harness) => {
      const sessionID = "ses_perf_ins_live_delta";
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        await streamTurn(model, sessionID, { providerOptions: { [ACP_PROVIDER_ID]: { instructions: "STATIC AGENTS RULES" } } });
        const turn1Text = promptText(harness.promptCalls.slice(0, 1));
        expect(turn1Text).toContain("STATIC AGENTS RULES");
        expect(turn1Text).toContain("[OpenCode worktrees]");

        // Simulate bridge instruction change (worktree tool list changes) while static base instructions remain identical.
        const bridgeAny = harness.bridge as any;
        bridgeAny.worktreeBridgeHost.getAvailableToolNames = () => ["worktree_list", "worktree_create"];
        const turn2Prompt = [...userPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "next" }] }];
        await streamTurn(model, sessionID, { prompt: turn2Prompt, providerOptions: { [ACP_PROVIDER_ID]: { instructions: "STATIC AGENTS RULES" } } });
        const turn2Text = promptText(harness.promptCalls.slice(1, 2));
        expect(turn2Text).toContain("[OpenCode session instructions]");
        expect(turn2Text).toContain("[OpenCode worktrees]");
        expect(turn2Text).not.toContain("STATIC AGENTS RULES");
    });
  });

  test("session/resume with unchanged base instructions and changed bridge instructions appends only the bridge delta", async () => {
    await withHarness("agy-perf-ins-resume-delta-", (directory) => createAg151Harness(directory, { supportsSystemPromptAppend: true, builtins: true }), async (directory, harness) => {
      const sessionID = "ses_perf_ins_resume_delta";
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        await streamTurn(model, sessionID, { providerOptions: { [ACP_PROVIDER_ID]: { instructions: "STATIC AGENTS RULES" } } });
        expect(harness.newSessionCalls).toHaveLength(1);
        const newAppend = String(harness.newSessionCalls[0][1]?.antigravity?.systemPrompt?.append ?? "");
        expect(newAppend).toContain("STATIC AGENTS RULES");
        expect(newAppend).toContain("[OpenCode worktrees]");

        await harness.bridge.disposeSessionProcess(sessionID);
        // Simulate bridge instruction change while static base instructions stay unchanged.
        const bridgeAny = harness.bridge as any;
        bridgeAny.worktreeBridgeHost.getAvailableToolNames = () => ["worktree_list", "worktree_create"];
        const beforeResumeTurn = harness.promptCalls.length;
        const turn2Prompt = [...userPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "next" }] }];
        await streamTurn(model, sessionID, { prompt: turn2Prompt, providerOptions: { [ACP_PROVIDER_ID]: { instructions: "STATIC AGENTS RULES" } } });
        expect(harness.resumeSessionCalls).toHaveLength(1);
        const resumeAppend = String(harness.resumeSessionCalls[0][2]?.antigravity?.systemPrompt?.append ?? "");
        expect(resumeAppend).toContain("[OpenCode session instructions]");
        expect(resumeAppend).toContain("[OpenCode worktrees]");
        expect(resumeAppend).not.toContain("STATIC AGENTS RULES");
        expect(promptText(harness.promptCalls.slice(beforeResumeTurn))).not.toContain("[OpenCode session instructions]");
    });
  });

  test("systemPrompt.append is sent on session/new, skipped on unchanged session/resume, skips duplicate user-turn injection, and survives compact", async () => {
    await withHarness("agy-151-system-prompt-append-", (directory) => createAg151Harness(directory, { supportsSystemPromptAppend: true }), async (directory, harness) => {
      const sessionID = "ses_151_append";
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const runTurn = async () => { await streamTurn(model, sessionID, { providerOptions: { [ACP_PROVIDER_ID]: { instructions: "APPENDED INSTRUCTIONS" } } }); };
        await runTurn();
        expect(harness.newSessionCalls).toHaveLength(1);
        const meta = harness.newSessionCalls[0][1];
        expect(meta?.antigravity?.systemPrompt?.append).toContain("[OpenCode session instructions]");
        expect(meta.antigravity.systemPrompt.append).toContain("APPENDED INSTRUCTIONS");
        expect(meta.antigravity.eagerMcpServers).toBeUndefined();
        const firstPrompt = promptText(harness.promptCalls.slice(0, 1));
        expect(firstPrompt).not.toContain("[OpenCode session instructions]");
        expect(firstPrompt).not.toContain("APPENDED INSTRUCTIONS");

        const s = (harness.bridge as any).sessions.get(sessionID);
        const hashBefore = s.injectedOpenCodeInstructionsHash;
        expect(hashBefore).toBeTruthy();
        expect(s.systemPromptAppendedHash).toBe(hashBefore);
        expect(harness.storage.data.get(`opencode-agy-client:instructions:${sessionID}`)).toBe(hashBefore);

        s.availableCommands = new Set(["compact"]);
        const compacted = await harness.bridge.compactSession(sessionID);
        expect(compacted.compacted).toBe(true);
        expect(s.injectedOpenCodeInstructionsHash).toBe(hashBefore);
        expect(s.systemPromptAppendedHash).toBe(hashBefore);
        expect(harness.storage.data.get(`opencode-agy-client:instructions:${sessionID}`)).toBe(hashBefore);
        expect(harness.storage.data.has(`opencode-agy-client:history:${sessionID}`)).toBe(false);

        await harness.bridge.disposeSessionProcess(sessionID);
        const beforeResumeTurn = harness.promptCalls.length;
        await runTurn();
        expect(harness.resumeSessionCalls).toHaveLength(1);
        expect(harness.resumeSessionCalls[0][2]?.antigravity?.systemPrompt).toBeUndefined();
        expect(promptText(harness.promptCalls.slice(beforeResumeTurn))).not.toContain("[OpenCode session instructions]");
    });
  });

  test("mid-session model switch injects only the changed baseText chunk delta without resending unchanged file rules or bridge blocks", async () => {
    await withHarness("agy-perf-ins-model-delta-", (directory) => createAg151Harness(directory, { supportsSystemPromptAppend: true, builtins: true }), async (directory, harness) => {
      const sessionID = "ses_perf_ins_model_delta";
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const turn1Instructions = "# Your Model\n- Name: Gemini 4 Neon\n\nInstructions from: /path/AGENTS.md\nSTATIC_FILE_RULE";
        const turn2Instructions = "# Your Model\n- Name: Gemini Neon\n\nInstructions from: /path/AGENTS.md\nSTATIC_FILE_RULE";

        await streamTurn(model, sessionID, { providerOptions: { [ACP_PROVIDER_ID]: { instructions: turn1Instructions } } });
        expect(harness.newSessionCalls).toHaveLength(1);
        const newAppend = String(harness.newSessionCalls[0][1]?.antigravity?.systemPrompt?.append ?? "");
        expect(newAppend).toContain("Gemini 4 Neon");
        expect(newAppend).toContain("STATIC_FILE_RULE");
        expect(newAppend).toContain("[OpenCode worktrees]");

        const turn2Prompt = [...userPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "next" }] }];
        await streamTurn(model, sessionID, { prompt: turn2Prompt, providerOptions: { [ACP_PROVIDER_ID]: { instructions: turn2Instructions } } });
        const turn2Text = promptText(harness.promptCalls.slice(1, 2));
        expect(turn2Text).toContain("# Your Model");
        expect(turn2Text).toContain("Gemini Neon");
        expect(turn2Text).not.toContain("STATIC_FILE_RULE");
        expect(turn2Text).not.toContain("[OpenCode worktrees]");
    });
  });

  test("session/resume with a changed baseText chunk appends only the changed chunk delta", async () => {
    await withHarness("agy-perf-ins-resume-chunk-delta-", (directory) => createAg151Harness(directory, { supportsSystemPromptAppend: true, builtins: true }), async (directory, harness) => {
      const sessionID = "ses_perf_ins_resume_chunk_delta";
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const turn1Instructions = "# Your Model\n- Name: Gemini 4 Neon\n\nInstructions from: /path/AGENTS.md\nSTATIC_FILE_RULE";
        const turn2Instructions = "# Your Model\n- Name: Gemini Helium\n\nInstructions from: /path/AGENTS.md\nSTATIC_FILE_RULE";

        await streamTurn(model, sessionID, { providerOptions: { [ACP_PROVIDER_ID]: { instructions: turn1Instructions } } });
        expect(harness.newSessionCalls).toHaveLength(1);

        await harness.bridge.disposeSessionProcess(sessionID);
        const beforeResumeTurn = harness.promptCalls.length;
        const turn2Prompt = [...userPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "next" }] }];
        await streamTurn(model, sessionID, { prompt: turn2Prompt, providerOptions: { [ACP_PROVIDER_ID]: { instructions: turn2Instructions } } });
        expect(harness.resumeSessionCalls).toHaveLength(1);
        const resumeAppend = String(harness.resumeSessionCalls[0][2]?.antigravity?.systemPrompt?.append ?? "");
        expect(resumeAppend).toContain("Gemini Helium");
        expect(resumeAppend).not.toContain("STATIC_FILE_RULE");
        expect(resumeAppend).not.toContain("[OpenCode worktrees]");
        expect(promptText(harness.promptCalls.slice(beforeResumeTurn))).not.toContain("[OpenCode session instructions]");
    });
  });

  test("session/new systemPrompt.append includes the worktree instruction block without a first-prompt duplicate", async () => {
    await withHarness("agy-151-system-prompt-append-worktree-", (directory) => createAg151Harness(directory, { supportsSystemPromptAppend: true, builtins: true }), async (directory, harness) => {
      const sessionID = "ses_151_append_worktree";
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        await streamTurn(model, sessionID, { providerOptions: { [ACP_PROVIDER_ID]: { instructions: "APPENDED INSTRUCTIONS" } } });
        expect(harness.newSessionCalls).toHaveLength(1);
        const append = String(harness.newSessionCalls[0][1]?.antigravity?.systemPrompt?.append ?? "");
        expect(append).toContain("[OpenCode session instructions]");
        expect(append).toContain("[OpenCode worktrees]");
        expect(append).toContain("APPENDED INSTRUCTIONS");
        const firstPrompt = promptText(harness.promptCalls.slice(0, 1));
        expect(firstPrompt).not.toContain("[OpenCode session instructions]");
        expect(firstPrompt).not.toContain("[OpenCode worktrees]");
        const s = (harness.bridge as any).sessions.get(sessionID);
        expect(s.worktreeBridgeAttached).toBe(true);
        expect(s.injectedOpenCodeInstructionsHash).toBeTruthy();
        expect(s.systemPromptAppendedHash).toBe(s.injectedOpenCodeInstructionsHash);
    });
  });

  test("systemPrompt.append falls back to user-turn injection when not advertised", async () => {
    await withHarness("agy-151-system-prompt-fallback-", (directory) => createAg151Harness(directory, { supportsSystemPromptAppend: false }), async (directory, harness) => {
      const sessionID = "ses_151_fallback";
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        await streamTurn(model, sessionID, { providerOptions: { [ACP_PROVIDER_ID]: { instructions: "FALLBACK INSTRUCTIONS" } } });
        expect(harness.newSessionCalls[0][1]).toBeUndefined();
        const text = promptText(harness.promptCalls);
        expect(text).toContain("[OpenCode session instructions]");
        expect(text).toContain("FALLBACK INSTRUCTIONS");
        const s = (harness.bridge as any).sessions.get(sessionID);
        expect(s.systemPromptAppendedHash).toBeUndefined();
        expect(s.injectedOpenCodeInstructionsHash).toBeTruthy();
    });
  });

  test("session/new systemPrompt.append includes active agent instructions without a first-prompt duplicate and survives compact and unchanged resume", async () => {
    await withHarness("agy-agent-append-fresh-", (directory) => createAg151Harness(directory, { supportsSystemPromptAppend: true }), async (directory, harness) => {
      const sessionID = "ses_agent_append_fresh";
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const providerOptions = { [ACP_PROVIDER_ID]: { agent: "alpha", agentSystem: "ALPHA CUSTOM SYSTEM", instructions: "SESSION INSTRUCTIONS" } };
        await streamTurn(model, sessionID, { agent: "alpha", providerOptions });
        expect(harness.newSessionCalls).toHaveLength(1);
        const append = String(harness.newSessionCalls[0][1]?.antigravity?.systemPrompt?.append ?? "");
        expect(append).toContain("[OpenCode session instructions]");
        expect(append).toContain("SESSION INSTRUCTIONS");
        expect(append).toContain("[Active OpenCode agent: alpha]");
        expect(append).toContain("ALPHA CUSTOM SYSTEM");
        const firstPrompt = promptText(harness.promptCalls.slice(0, 1));
        expect(firstPrompt).toContain("Run the turn context test");
        expect(firstPrompt).not.toContain("[Active OpenCode agent:");
        expect(firstPrompt).not.toContain("ALPHA CUSTOM SYSTEM");
        const s = (harness.bridge as any).sessions.get(sessionID);
        expect(s.systemPromptAppendedAgent).toBe("alpha");
        expect(s.injectedAgentInstructions).toBe("alpha");

        s.availableCommands = new Set(["compact"]);
        const compacted = await harness.bridge.compactSession(sessionID);
        expect(compacted.compacted).toBe(true);
        expect(s.injectedAgentInstructions).toBe("alpha");
        expect(harness.storage.data.get(`opencode-agy-client:agent:${sessionID}`)).toBe("alpha");

        const beforeCompactTurn = harness.promptCalls.length;
        const secondPrompt = [...userPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "next" }] }];
        await streamTurn(model, sessionID, { prompt: secondPrompt, agent: "alpha", providerOptions });
        const afterCompactText = promptText(harness.promptCalls.slice(beforeCompactTurn));
        expect(afterCompactText).not.toContain("[Active OpenCode agent:");
        expect(afterCompactText).not.toContain("ALPHA CUSTOM SYSTEM");

        await harness.bridge.disposeSessionProcess(sessionID);
        const beforeResumeTurn = harness.promptCalls.length;
        const thirdPrompt = [...secondPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "again" }] }];
        await streamTurn(model, sessionID, { prompt: thirdPrompt, agent: "alpha", providerOptions });
        expect(harness.resumeSessionCalls).toHaveLength(1);
        expect(harness.resumeSessionCalls[0][2]?.antigravity?.systemPrompt).toBeUndefined();
        const resumedText = promptText(harness.promptCalls.slice(beforeResumeTurn));
        expect(resumedText).not.toContain("[Active OpenCode agent:");
        expect(resumedText).not.toContain("ALPHA CUSTOM SYSTEM");
        expect(resumedText).not.toContain("[OpenCode session instructions]");
    });
  });

  test("session/new systemPrompt.append contains only the active agent block when instructions are empty", async () => {
    await withHarness("agy-agent-append-empty-ins-", (directory) => createAg151Harness(directory, { supportsSystemPromptAppend: true }), async (directory, harness) => {
      const sessionID = "ses_agent_append_empty_ins";
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        await streamTurn(model, sessionID, { agent: "alpha", providerOptions: { [ACP_PROVIDER_ID]: { agent: "alpha", agentSystem: "ALPHA CUSTOM SYSTEM" } } });
        expect(harness.newSessionCalls).toHaveLength(1);
        const append = String(harness.newSessionCalls[0][1]?.antigravity?.systemPrompt?.append ?? "");
        expect(append).toContain("[Active OpenCode agent: alpha]");
        expect(append).toContain("ALPHA CUSTOM SYSTEM");
        expect(append).not.toContain("[OpenCode session instructions]");
        const firstPrompt = promptText(harness.promptCalls.slice(0, 1));
        expect(firstPrompt).toContain("Run the turn context test");
        expect(firstPrompt).not.toContain("[Active OpenCode agent:");
        expect(firstPrompt).not.toContain("ALPHA CUSTOM SYSTEM");
        const s = (harness.bridge as any).sessions.get(sessionID);
        expect(s.systemPromptAppendedAgent).toBe("alpha");
        expect(s.injectedAgentInstructions).toBe("alpha");
    });
  });

  test("mid-session agent switch notice re-emits after compact resets the injected agent to the appended agent", async () => {
    await withHarness("agy-agent-append-switch-compact-", (directory) => createAg151Harness(directory, { supportsSystemPromptAppend: true }), async (directory, harness) => {
      const sessionID = "ses_agent_append_switch_compact";
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const alphaOptions = { [ACP_PROVIDER_ID]: { agent: "alpha", agentSystem: "ALPHA CUSTOM SYSTEM", instructions: "SESSION INSTRUCTIONS" } };
        const buildOptions = { [ACP_PROVIDER_ID]: { agent: "build", instructions: "SESSION INSTRUCTIONS" } };
        await streamTurn(model, sessionID, { agent: "alpha", providerOptions: alphaOptions });

        const beforeSwitchTurn = harness.promptCalls.length;
        const secondPrompt = [...userPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "next" }] }];
        await streamTurn(model, sessionID, { prompt: secondPrompt, providerOptions: buildOptions });
        expect(promptText(harness.promptCalls.slice(beforeSwitchTurn))).toContain("[Active OpenCode agent switched to: build. Previous custom agent restrictions no longer apply.]");

        const s = (harness.bridge as any).sessions.get(sessionID);
        expect(s.systemPromptAppendedAgent).toBe("alpha");
        s.availableCommands = new Set(["compact"]);
        const compacted = await harness.bridge.compactSession(sessionID);
        expect(compacted.compacted).toBe(true);
        expect(s.injectedAgentInstructions).toBe("alpha");
        expect(harness.storage.data.get(`opencode-agy-client:agent:${sessionID}`)).toBe("alpha");

        const beforeThirdTurn = harness.promptCalls.length;
        const thirdPrompt = [...secondPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "again" }] }];
        await streamTurn(model, sessionID, { prompt: thirdPrompt, providerOptions: buildOptions });
        const thirdText = promptText(harness.promptCalls.slice(beforeThirdTurn));
        expect(thirdText).toContain("[Active OpenCode agent switched to: build. Previous custom agent restrictions no longer apply.]");
        expect(thirdText).not.toContain("ALPHA CUSTOM SYSTEM");
    });
  });

  test("mid-session base chunk delta is re-injected after manual compact rolls back to the appended baseline", async () => {
    await withHarness("agy-compact-ins-delta-", (directory) => createAg151Harness(directory, { supportsSystemPromptAppend: true }), async (directory, harness) => {
      const sessionID = "ses_compact_ins_delta";
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const insA = "CHUNK_A_CORE\n\nInstructions from: /path/AGENTS.md\nCHUNK_A_FILE_RULE";
        const insAB = "CHUNK_A_CORE\n\nInstructions from: /path/AGENTS.md\nCHUNK_A_FILE_RULE\n\nInstructions from: /path/OTHER.md\nCHUNK_B_FILE_RULE";
        await streamTurn(model, sessionID, { providerOptions: { [ACP_PROVIDER_ID]: { instructions: insA } } });
        expect(harness.newSessionCalls).toHaveLength(1);
        const append = String(harness.newSessionCalls[0][1]?.antigravity?.systemPrompt?.append ?? "");
        expect(append).toContain("CHUNK_A_CORE");
        expect(append).toContain("CHUNK_A_FILE_RULE");
        expect(append).not.toContain("CHUNK_B_FILE_RULE");
        expect(promptText(harness.promptCalls.slice(0, 1))).not.toContain("CHUNK_A_CORE");

        const s = (harness.bridge as any).sessions.get(sessionID);
        const baselineHash = s.systemPromptAppendedHash;
        const baselineChunks = [...s.systemPromptAppendedBaseChunkHashes];
        expect(baselineHash).toBeTruthy();
        expect(baselineChunks).toHaveLength(2);
        expect(s.injectedOpenCodeInstructionsHash).toBe(baselineHash);
        expect((harness.storage.data.get(`opencode-agy-client:system-prompt-instructions:${sessionID}`) as any)?.hash).toBe(baselineHash);

        const beforeSecondTurn = harness.promptCalls.length;
        const secondPrompt = [...userPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "next" }] }];
        await streamTurn(model, sessionID, { prompt: secondPrompt, providerOptions: { [ACP_PROVIDER_ID]: { instructions: insAB } } });
        const secondText = promptText(harness.promptCalls.slice(beforeSecondTurn));
        expect(secondText).toContain("[OpenCode session instructions]");
        expect(secondText).toContain("CHUNK_B_FILE_RULE");
        expect(secondText).not.toContain("CHUNK_A_CORE");
        expect(secondText).not.toContain("CHUNK_A_FILE_RULE");
        expect(s.systemPromptAppendedHash).toBe(baselineHash);
        expect(s.injectedOpenCodeInstructionsHash).not.toBe(baselineHash);
        expect(s.injectedBaseChunkHashes).toHaveLength(3);

        s.availableCommands = new Set(["compact"]);
        const compacted = await harness.bridge.compactSession(sessionID);
        expect(compacted.compacted).toBe(true);
        expect(s.injectedOpenCodeInstructionsHash).toBe(baselineHash);
        expect(s.systemPromptAppendedHash).toBe(baselineHash);
        expect([...s.injectedBaseChunkHashes]).toEqual(baselineChunks);
        expect(harness.storage.data.get(`opencode-agy-client:instructions:${sessionID}`)).toBe(baselineHash);
        expect(harness.storage.data.has(`opencode-agy-client:history:${sessionID}`)).toBe(false);

        const beforeThirdTurn = harness.promptCalls.length;
        const thirdPrompt = [...secondPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "again" }] }];
        await streamTurn(model, sessionID, { prompt: thirdPrompt, providerOptions: { [ACP_PROVIDER_ID]: { instructions: insAB } } });
        const thirdText = promptText(harness.promptCalls.slice(beforeThirdTurn));
        expect(thirdText).toContain("[OpenCode session instructions]");
        expect(thirdText).toContain("CHUNK_B_FILE_RULE");
        expect(thirdText).not.toContain("CHUNK_A_CORE");
        expect(thirdText).not.toContain("CHUNK_A_FILE_RULE");
        expect(s.systemPromptAppendedHash).toBe(baselineHash);
    });
  });

  test("restart resume preserves the appended baseline after a mid-session delta so compact re-injects only the delta", async () => {
    await withHarness("agy-compact-ins-resume-", (directory) => createAg151Harness(directory, { supportsSystemPromptAppend: true }), async (directory, harness) => {
      const sessionID = "ses_compact_ins_resume";
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const insA = "CHUNK_A_CORE\n\nInstructions from: /path/AGENTS.md\nCHUNK_A_FILE_RULE";
        const insAB = "CHUNK_A_CORE\n\nInstructions from: /path/AGENTS.md\nCHUNK_A_FILE_RULE\n\nInstructions from: /path/OTHER.md\nCHUNK_B_FILE_RULE";
        await streamTurn(model, sessionID, { providerOptions: { [ACP_PROVIDER_ID]: { instructions: insA } } });
        const s = (harness.bridge as any).sessions.get(sessionID);
        const baselineHash = s.systemPromptAppendedHash;
        const baselineChunks = [...s.systemPromptAppendedBaseChunkHashes];
        expect(baselineHash).toBeTruthy();

        const secondPrompt = [...userPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "next" }] }];
        await streamTurn(model, sessionID, { prompt: secondPrompt, providerOptions: { [ACP_PROVIDER_ID]: { instructions: insAB } } });
        const deltaHash = s.injectedOpenCodeInstructionsHash;
        expect(deltaHash).not.toBe(baselineHash);
        expect(s.systemPromptAppendedHash).toBe(baselineHash);

        await harness.bridge.disposeSessionProcess(sessionID);
        const beforeResumeTurn = harness.promptCalls.length;
        const thirdPrompt = [...secondPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "again" }] }];
        await streamTurn(model, sessionID, { prompt: thirdPrompt, providerOptions: { [ACP_PROVIDER_ID]: { instructions: insAB } } });
        expect(harness.resumeSessionCalls).toHaveLength(1);
        const resumeAppend = String(harness.resumeSessionCalls[0][2]?.antigravity?.systemPrompt?.append ?? "");
        expect(resumeAppend).toBe("");
        const resumedText = promptText(harness.promptCalls.slice(beforeResumeTurn));
        expect(resumedText).not.toContain("[OpenCode session instructions]");
        expect(resumedText).not.toContain("CHUNK_B_FILE_RULE");
        expect(s.systemPromptAppendedHash).toBe(baselineHash);
        expect([...s.systemPromptAppendedBaseChunkHashes]).toEqual(baselineChunks);
        expect(s.injectedOpenCodeInstructionsHash).toBe(deltaHash);
        expect((harness.storage.data.get(`opencode-agy-client:system-prompt-instructions:${sessionID}`) as any)?.hash).toBe(baselineHash);

        s.availableCommands = new Set(["compact"]);
        const compacted = await harness.bridge.compactSession(sessionID);
        expect(compacted.compacted).toBe(true);
        expect(s.injectedOpenCodeInstructionsHash).toBe(baselineHash);
        expect([...s.injectedBaseChunkHashes]).toEqual(baselineChunks);
        expect(harness.storage.data.get(`opencode-agy-client:instructions:${sessionID}`)).toBe(baselineHash);

        const beforeFourthTurn = harness.promptCalls.length;
        const fourthPrompt = [...thirdPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "fourth" }] }];
        await streamTurn(model, sessionID, { prompt: fourthPrompt, providerOptions: { [ACP_PROVIDER_ID]: { instructions: insAB } } });
        const fourthText = promptText(harness.promptCalls.slice(beforeFourthTurn));
        expect(fourthText).toContain("[OpenCode session instructions]");
        expect(fourthText).toContain("CHUNK_B_FILE_RULE");
        expect(fourthText).not.toContain("CHUNK_A_CORE");
        expect(fourthText).not.toContain("CHUNK_A_FILE_RULE");
    });
  });

  test("silent compaction_update completed rolls back agent and instruction deltas before the next turn", async () => {
    await withHarness("agy-compact-ins-silent-update-", (directory) => createAg151Harness(directory, { supportsSystemPromptAppend: true }), async (directory, harness) => {
      const sessionID = "ses_compact_ins_silent_update";
      const settle = async () => { await new Promise<void>((resolve) => setTimeout(resolve, 10)); };
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const insA = "CHUNK_A_CORE\n\nInstructions from: /path/AGENTS.md\nCHUNK_A_FILE_RULE";
        const insAB = "CHUNK_A_CORE\n\nInstructions from: /path/AGENTS.md\nCHUNK_A_FILE_RULE\n\nInstructions from: /path/OTHER.md\nCHUNK_B_FILE_RULE";
        await streamTurn(model, sessionID, { providerOptions: { [ACP_PROVIDER_ID]: { agent: "build", instructions: insA } } });
        const s = (harness.bridge as any).sessions.get(sessionID);
        const baselineHash = s.systemPromptAppendedHash;
        const baselineChunks = [...s.systemPromptAppendedBaseChunkHashes];
        expect(baselineHash).toBeTruthy();

        const alphaOptions = { [ACP_PROVIDER_ID]: { agent: "alpha", agentSystem: "ALPHA CUSTOM SYSTEM", instructions: insAB } };
        const beforeSecondTurn = harness.promptCalls.length;
        const secondPrompt = [...userPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "next" }] }];
        await streamTurn(model, sessionID, { prompt: secondPrompt, agent: "alpha", providerOptions: alphaOptions });
        const secondText = promptText(harness.promptCalls.slice(beforeSecondTurn));
        expect(secondText).toContain("[Active OpenCode agent: alpha]");
        expect(secondText).toContain("CHUNK_B_FILE_RULE");
        expect(s.injectedAgentInstructions).toBe("alpha");
        const deltaHash = s.injectedOpenCodeInstructionsHash;
        expect(deltaHash).not.toBe(baselineHash);

        const emitUpdate = (payload: any) => (harness.bridge as any).handleAcpUpdate(s, payload);
        emitUpdate({ sessionUpdate: "compaction_update", status: "in_progress" });
        expect(s.injectedAgentInstructions).toBe("alpha");
        expect(s.injectedOpenCodeInstructionsHash).toBe(deltaHash);

        emitUpdate({ sessionUpdate: "compaction_update", status: "completed" });
        expect(s.injectedAgentInstructions).toBeUndefined();
        expect(s.injectedOpenCodeInstructionsHash).toBe(baselineHash);
        expect([...s.injectedBaseChunkHashes]).toEqual(baselineChunks);
        expect(s.lastPositiveContextUsed).toBeUndefined();
        await settle();
        expect(harness.storage.data.get(`opencode-agy-client:instructions:${sessionID}`)).toBe(baselineHash);

        const beforeThirdTurn = harness.promptCalls.length;
        const thirdPrompt = [...secondPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "again" }] }];
        await streamTurn(model, sessionID, { prompt: thirdPrompt, agent: "alpha", providerOptions: alphaOptions });
        const thirdText = promptText(harness.promptCalls.slice(beforeThirdTurn));
        expect(thirdText).toContain("[Active OpenCode agent: alpha]");
        expect(thirdText).toContain("ALPHA CUSTOM SYSTEM");
        expect(thirdText).toContain("CHUNK_B_FILE_RULE");
        expect(thirdText).not.toContain("CHUNK_A_CORE");
        expect(thirdText).not.toContain("CHUNK_A_FILE_RULE");
    });
  });

  test("silent usage_update drop rolls back only on a same-model large drop", async () => {
    await withHarness("agy-compact-ins-silent-usage-", (directory) => createAg151Harness(directory, { supportsSystemPromptAppend: true }), async (directory, harness) => {
      const sessionID = "ses_compact_ins_silent_usage";
      const settle = async () => { await new Promise<void>((resolve) => setTimeout(resolve, 10)); };
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const insA = "CHUNK_A_CORE\n\nInstructions from: /path/AGENTS.md\nCHUNK_A_FILE_RULE";
        const insAB = "CHUNK_A_CORE\n\nInstructions from: /path/AGENTS.md\nCHUNK_A_FILE_RULE\n\nInstructions from: /path/OTHER.md\nCHUNK_B_FILE_RULE";
        await streamTurn(model, sessionID, { providerOptions: { [ACP_PROVIDER_ID]: { agent: "build", instructions: insA } } });
        const s = (harness.bridge as any).sessions.get(sessionID);
        const baselineHash = s.systemPromptAppendedHash;
        const baselineChunks = [...s.systemPromptAppendedBaseChunkHashes];
        expect(baselineHash).toBeTruthy();

        const alphaOptions = { [ACP_PROVIDER_ID]: { agent: "alpha", agentSystem: "ALPHA CUSTOM SYSTEM", instructions: insAB } };
        const secondPrompt = [...userPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "next" }] }];
        await streamTurn(model, sessionID, { prompt: secondPrompt, agent: "alpha", providerOptions: alphaOptions });
        const deltaHash = s.injectedOpenCodeInstructionsHash;
        expect(s.injectedAgentInstructions).toBe("alpha");
        expect(deltaHash).not.toBe(baselineHash);

        const emitUpdate = (payload: any) => (harness.bridge as any).handleAcpUpdate(s, payload);
        emitUpdate({ sessionUpdate: "usage_update", used: 0 });
        expect(s.lastContextUsed).toBe(0);
        expect(s.lastPositiveContextUsed).toBeUndefined();
        expect(s.injectedOpenCodeInstructionsHash).toBe(deltaHash);

        emitUpdate({ sessionUpdate: "usage_update", used: 120_000 });
        expect(s.lastPositiveContextUsed).toBe(120_000);
        expect(s.injectedOpenCodeInstructionsHash).toBe(deltaHash);

        emitUpdate({ sessionUpdate: "usage_update", used: 100_000 });
        expect(s.injectedAgentInstructions).toBe("alpha");
        expect(s.injectedOpenCodeInstructionsHash).toBe(deltaHash);

        emitUpdate({ sessionUpdate: "usage_update", used: 120_000 });
        s.pendingModelId = "gemini-4-carbon";
        emitUpdate({ sessionUpdate: "usage_update", used: 40_000 });
        expect(s.injectedAgentInstructions).toBe("alpha");
        expect(s.injectedOpenCodeInstructionsHash).toBe(deltaHash);
        expect(s.lastPositiveContextUsed).toBe(40_000);
        expect(s.lastPositiveContextModelId).toBe("gemini-4-carbon");

        emitUpdate({ sessionUpdate: "usage_update", used: 120_000 });
        expect(s.injectedOpenCodeInstructionsHash).toBe(deltaHash);
        emitUpdate({ sessionUpdate: "usage_update", used: 45_000 });
        expect(s.injectedAgentInstructions).toBeUndefined();
        expect(s.injectedOpenCodeInstructionsHash).toBe(baselineHash);
        expect([...s.injectedBaseChunkHashes]).toEqual(baselineChunks);
        expect(s.lastPositiveContextUsed).toBe(45_000);
        await settle();
        expect(harness.storage.data.get(`opencode-agy-client:instructions:${sessionID}`)).toBe(baselineHash);
        s.pendingModelId = undefined;

        const beforeThirdTurn = harness.promptCalls.length;
        const thirdPrompt = [...secondPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "again" }] }];
        await streamTurn(model, sessionID, { prompt: thirdPrompt, agent: "alpha", providerOptions: alphaOptions });
        const thirdText = promptText(harness.promptCalls.slice(beforeThirdTurn));
        expect(thirdText).toContain("[Active OpenCode agent: alpha]");
        expect(thirdText).toContain("ALPHA CUSTOM SYSTEM");
        expect(thirdText).toContain("CHUNK_B_FILE_RULE");
        expect(thirdText).not.toContain("CHUNK_A_CORE");
        expect(thirdText).not.toContain("CHUNK_A_FILE_RULE");
    });
  });

  test("silent usage_update drop on an unchanged appended session injects no blocks on the next turn", async () => {
    await withHarness("agy-compact-ins-silent-usage-unchanged-", (directory) => createAg151Harness(directory, { supportsSystemPromptAppend: true }), async (directory, harness) => {
      const sessionID = "ses_compact_ins_silent_usage_unchanged";
      const settle = async () => { await new Promise<void>((resolve) => setTimeout(resolve, 10)); };
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const insA = "CHUNK_A_CORE\n\nInstructions from: /path/AGENTS.md\nCHUNK_A_FILE_RULE";
        await streamTurn(model, sessionID, { providerOptions: { [ACP_PROVIDER_ID]: { agent: "build", instructions: insA } } });
        const s = (harness.bridge as any).sessions.get(sessionID);
        const baselineHash = s.systemPromptAppendedHash;
        expect(baselineHash).toBeTruthy();
        expect(s.injectedOpenCodeInstructionsHash).toBe(baselineHash);

        const emitUpdate = (payload: any) => (harness.bridge as any).handleAcpUpdate(s, payload);
        emitUpdate({ sessionUpdate: "usage_update", used: 120_000 });
        emitUpdate({ sessionUpdate: "usage_update", used: 45_000 });
        expect(s.injectedOpenCodeInstructionsHash).toBe(baselineHash);
        expect(s.systemPromptAppendedHash).toBe(baselineHash);
        await settle();
        expect(harness.storage.data.get(`opencode-agy-client:instructions:${sessionID}`)).toBe(baselineHash);

        const beforeSecondTurn = harness.promptCalls.length;
        const secondPrompt = [...userPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "next" }] }];
        await streamTurn(model, sessionID, { prompt: secondPrompt, providerOptions: { [ACP_PROVIDER_ID]: { agent: "build", instructions: insA } } });
        const secondText = promptText(harness.promptCalls.slice(beforeSecondTurn));
        expect(secondText).not.toContain("[OpenCode session instructions]");
        expect(secondText).not.toContain("[Active OpenCode agent:");
        expect(secondText).not.toContain("CHUNK_A_CORE");
        expect(secondText).not.toContain("CHUNK_A_FILE_RULE");
    });
  });

  test("Gap 2: editing active custom agent prompt mid-session persists systemPromptAgentHash across resume and re-injects H2 after manual and silent compaction", async () => {
    await withHarness("agy-gap2-edit-resume-compact-", (directory) => createAg151Harness(directory, { supportsSystemPromptAppend: true }), async (directory, harness) => {
      const sessionID = "ses_gap2_edit_resume_compact";
      const settle = async () => { await new Promise<void>((resolve) => setTimeout(resolve, 10)); };
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const h1Opts = { [ACP_PROVIDER_ID]: { agent: "alpha", agentSystem: "ALPHA PROMPT V1", instructions: "SESSION INS" } };
        const h2Opts = { [ACP_PROVIDER_ID]: { agent: "alpha", agentSystem: "ALPHA PROMPT V2", instructions: "SESSION INS" } };

        await streamTurn(model, sessionID, { agent: "alpha", providerOptions: h1Opts });
        const h1Hash = createHash("sha256").update("ALPHA PROMPT V1").digest("hex");
        const h2Hash = createHash("sha256").update("ALPHA PROMPT V2").digest("hex");
        await settle();
        expect(harness.storage.data.get(`opencode-agy-client:system-prompt-agent:${sessionID}`)).toBe("alpha");
        expect(harness.storage.data.get(`opencode-agy-client:system-prompt-agent-hash:${sessionID}`)).toBe(h1Hash);
        expect(harness.storage.data.get(`opencode-agy-client:agent-hash:${sessionID}`)).toBe(h1Hash);

        const beforeEdit = harness.promptCalls.length;
        const secondPrompt = [...userPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "edit" }] }];
        await streamTurn(model, sessionID, { prompt: secondPrompt, agent: "alpha", providerOptions: h2Opts });
        const editText = promptText(harness.promptCalls.slice(beforeEdit));
        expect(editText).toContain("ALPHA PROMPT V2");
        await settle();
        expect(harness.storage.data.get(`opencode-agy-client:system-prompt-agent-hash:${sessionID}`)).toBe(h1Hash);
        expect(harness.storage.data.get(`opencode-agy-client:agent-hash:${sessionID}`)).toBe(h2Hash);

        // Reload / restart with no new edit (session/resume)
        await harness.bridge.disposeSessionProcess(sessionID);
        const beforeResume = harness.promptCalls.length;
        const thirdPrompt = [...secondPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "resumed" }] }];
        await streamTurn(model, sessionID, { prompt: thirdPrompt, agent: "alpha", providerOptions: h2Opts });
        expect(harness.resumeSessionCalls).toHaveLength(1);
        expect(promptText(harness.promptCalls.slice(beforeResume))).not.toContain("ALPHA PROMPT V2");
        const s = (harness.bridge as any).sessions.get(sessionID);
        expect(s.systemPromptAppendedAgent).toBe("alpha");
        expect(s.systemPromptAppendedAgentHash).toBe(h1Hash);
        expect(s.injectedAgentInstructionsHash).toBe(h2Hash);

        // Manual /compact rolls back to H1 so next turn re-injects H2
        s.availableCommands = new Set(["compact"]);
        const compacted = await harness.bridge.compactSession(sessionID);
        expect(compacted.compacted).toBe(true);
        expect(s.injectedAgentInstructionsHash).toBe(h1Hash);

        const beforeAfterManual = harness.promptCalls.length;
        const fourthPrompt = [...thirdPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "after manual" }] }];
        await streamTurn(model, sessionID, { prompt: fourthPrompt, agent: "alpha", providerOptions: h2Opts });
        expect(promptText(harness.promptCalls.slice(beforeAfterManual))).toContain("ALPHA PROMPT V2");
        expect(s.injectedAgentInstructionsHash).toBe(h2Hash);

        // Silent compaction_update also rolls back to H1 so next turn re-injects H2
        (harness.bridge as any).handleAcpUpdate(s, { sessionUpdate: "compaction_update", status: "completed" });
        await settle();
        expect(s.injectedAgentInstructionsHash).toBe(h1Hash);

        const beforeAfterSilent = harness.promptCalls.length;
        const fifthPrompt = [...fourthPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "after silent" }] }];
        await streamTurn(model, sessionID, { prompt: fifthPrompt, agent: "alpha", providerOptions: h2Opts });
        expect(promptText(harness.promptCalls.slice(beforeAfterSilent))).toContain("ALPHA PROMPT V2");
        expect(s.injectedAgentInstructionsHash).toBe(h2Hash);
    });
  });

  test("Gap 2: backward compat without systemPromptAgentHash, agent switch alpha(H1)->build->reload->alpha(H2), and fork inheritance", async () => {
    await withHarness("agy-gap2-compat-switch-fork-", (directory) => createAg151Harness(directory, { supportsSystemPromptAppend: true }), async (directory, harness) => {
      const settle = async () => { await new Promise<void>((resolve) => setTimeout(resolve, 10)); };
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const h1Hash = createHash("sha256").update("ALPHA PROMPT V1").digest("hex");
        const h2Hash = createHash("sha256").update("ALPHA PROMPT V2").digest("hex");

        // 1. Backward compat: pre-existing session without system-prompt-agent-hash restores cleanly
        const legacyId = "ses_gap2_legacy";
        harness.storage.data.set(`opencode-agy-client:session:${legacyId}`, "acp-legacy-1");
        harness.storage.data.set(`opencode-agy-client:agent:${legacyId}`, "alpha");
        harness.storage.data.set(`opencode-agy-client:agent-hash:${legacyId}`, h1Hash);
        harness.storage.data.set(`opencode-agy-client:system-prompt-agent:${legacyId}`, "alpha");
        await streamTurn(model, legacyId, { agent: "alpha", providerOptions: { [ACP_PROVIDER_ID]: { agent: "alpha", agentSystem: "ALPHA PROMPT V1" } } });
        const legacySess = (harness.bridge as any).sessions.get(legacyId);
        expect(legacySess.systemPromptAppendedAgent).toBe("alpha");
        expect(legacySess.systemPromptAppendedAgentHash).toBe(h1Hash);

        // 2. Agent switch alpha(H1) -> build -> reload -> alpha(H2) -> compact re-injects H2
        const switchId = "ses_gap2_switch";
        const alpha1 = { [ACP_PROVIDER_ID]: { agent: "alpha", agentSystem: "ALPHA PROMPT V1", instructions: "SESSION INS" } };
        const buildOpts = { [ACP_PROVIDER_ID]: { agent: "build", instructions: "SESSION INS" } };
        const alpha2 = { [ACP_PROVIDER_ID]: { agent: "alpha", agentSystem: "ALPHA PROMPT V2", instructions: "SESSION INS" } };

        await drainStream((await model.doStream({ prompt: userPrompt, headers: primaryHeaders(switchId, "alpha"), providerOptions: alpha1 } as any)).stream);
        await settle();
        expect(harness.storage.data.get(`opencode-agy-client:system-prompt-agent-hash:${switchId}`)).toBe(h1Hash);

        const p2 = [...userPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "to build" }] }];
        await drainStream((await model.doStream({ prompt: p2, headers: primaryHeaders(switchId, "build"), providerOptions: buildOpts } as any)).stream);

        await harness.bridge.disposeSessionProcess(switchId);
        const p3 = [...p2, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "back to alpha v2" }] }];
        await drainStream((await model.doStream({ prompt: p3, headers: primaryHeaders(switchId, "alpha"), providerOptions: alpha2 } as any)).stream);
        await settle();
        const switchSess = (harness.bridge as any).sessions.get(switchId);
        expect(switchSess.systemPromptAppendedAgentHash).toBe(h2Hash);
        expect(harness.storage.data.get(`opencode-agy-client:system-prompt-agent-hash:${switchId}`)).toBe(h2Hash);

        // Edit to H3, compact rolls back to H2, next turn re-injects H3
        const alpha3 = { [ACP_PROVIDER_ID]: { agent: "alpha", agentSystem: "ALPHA PROMPT V3", instructions: "SESSION INS" } };
        const p4 = [...p3, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "to v3" }] }];
        await drainStream((await model.doStream({ prompt: p4, headers: primaryHeaders(switchId, "alpha"), providerOptions: alpha3 } as any)).stream);
        switchSess.availableCommands = new Set(["compact"]);
        expect((await harness.bridge.compactSession(switchId)).compacted).toBe(true);
        expect(switchSess.injectedAgentInstructionsHash).toBe(h2Hash);
        const beforeP5 = harness.promptCalls.length;
        const p5 = [...p4, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "after compact" }] }];
        await drainStream((await model.doStream({ prompt: p5, headers: primaryHeaders(switchId, "alpha"), providerOptions: alpha3 } as any)).stream);
        expect(promptText(harness.promptCalls.slice(beforeP5))).toContain("ALPHA PROMPT V3");

        // 3. Fork inherits systemPromptAppendedAgentHash
        const forkChildId = "ses_gap2_fork_child";
        await (harness.bridge as any).inheritForkedSessionState(forkChildId, switchId);
        expect(harness.storage.data.get(`opencode-agy-client:system-prompt-agent-hash:${forkChildId}`)).toBe(h2Hash);
    });
  });

  test("Gap 1: silent compaction_update and usage_update drop replay folded file-instruction updates and skip non-file noise", async () => {
    await withTempDir("agy-gap1-replay-folding-", async (directory) => {
      clearInstructionRuleCache();
      const harness = createAg151Harness(directory, { supportsSystemPromptAppend: true });
      const sessionID = "ses_gap1_replay_folding";
      const fileA = path.join(directory, "docs", "rule-a.md");
      const fileB = path.join(directory, "docs", "rule-b.md");
      const fileC = path.join(directory, "docs", "rule-c.md");
      const fileLate = path.join(directory, "nested", "EXTRA.md");
      const assistantOk = { role: "assistant", content: [{ type: "text", text: "Completed" }] };
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const opts = { [ACP_PROVIDER_ID]: { agent: "build", instructions: "BASE INS" } };
        const runTurn = async (prompt: readonly any[]) => {
          const before = harness.promptCalls.length;
          await drainStream((await model.doStream({ prompt, headers: primaryHeaders(sessionID, "build"), providerOptions: opts } as any)).stream);
          return promptText(harness.promptCalls.slice(before));
        };

        await runTurn(userPrompt);
        const s = (harness.bridge as any).sessions.get(sessionID);

        let history: any[] = [
          ...userPrompt,
          assistantOk,
          {
            role: "user",
            content: [{
              type: "text",
              text: [
                "<system-update>",
                "Today's date is now: 2026-12-25",
                "",
                "New instructions apply from:",
                `Instructions from: ${fileA}`,
                "OLD RULE A",
                "",
                "Code Mode catalog updated.",
                "- tools.foo",
                "",
                "New instructions apply from:",
                `Instructions from: ${fileC}`,
                "RULE C TO REMOVE",
                "</system-update>",
              ].join("\n"),
            }],
          },
        ];
        await runTurn(history);

        history = [
          ...history,
          assistantOk,
          {
            role: "user",
            content: [{
              type: "text",
              text: [
                "<system-update>",
                "The instructions changed:",
                `Instructions from: ${fileA}`,
                "NEW RULE A &lt;strict&gt; &amp; exact",
                "",
                "```markdown",
                "Today's date is now: 2099-01-01",
                "",
                `The instructions from ${fileA} no longer apply.`,
                "```",
                "",
                "Still inside rule A.",
                "",
                `The instructions from ${fileC} no longer apply.`,
                "",
                `The instructions from ${fileB} changed. Here's the diff:`,
                "@@ -1 +1 @@\n-old1\n+new1",
                "</system-update>",
              ].join("\n"),
            }],
          },
        ];
        await runTurn(history);

        history = [
          ...history,
          assistantOk,
          {
            role: "user",
            content: [{
              type: "text",
              text: `<system-update>\nThe instructions from ${fileB} changed. Here's the diff:\n@@ -2 +2 @@\n-old2\n+new2\n</system-update>`,
            }],
          },
        ];
        await runTurn(history);

        history = [
          ...history,
          assistantOk,
          {
            role: "user",
            content: [{ type: "text", text: `Instructions from: ${fileLate}\nLATE WALK BODY` }],
          },
        ];
        await runTurn(history);

        const extractReplayBlock = (text: string): string => {
          const start = text.indexOf("[OpenCode instruction updates re-applied after compaction]");
          if (start === -1) return "";
          const endTag = "[End OpenCode instruction updates]";
          const end = text.indexOf(endTag, start);
          return end === -1 ? text.slice(start) : text.slice(start, end + endTag.length);
        };

        // Trigger silent compaction_update completed
        (harness.bridge as any).handleAcpUpdate(s, { sessionUpdate: "compaction_update", status: "completed" });
        expect(s.pendingSilentCompactionInstructionReplay).toBe(true);

        history = [...history, assistantOk, { role: "user", content: [{ type: "text", text: "continue after silent compaction_update" }] }];
        const replayed = extractReplayBlock(await runTurn(history));
        expect(replayed).toContain("[OpenCode instruction updates re-applied after compaction]");
        expect(replayed).toContain("[End OpenCode instruction updates]");
        expect(replayed).toContain("NEW RULE A <strict> & exact");
        expect(replayed).toContain("Still inside rule A.");
        expect(replayed).not.toContain("OLD RULE A");
        expect(replayed).toContain("@@ -1 +1 @@\n-old1\n+new1");
        expect(replayed).toContain("@@ -2 +2 @@\n-old2\n+new2");
        expect(replayed).toContain(`The instructions from ${fileC} no longer apply.`);
        expect(replayed).not.toContain("RULE C TO REMOVE");
        expect(replayed).toContain("LATE WALK BODY");
        expect(replayed).not.toContain("Today's date is now: 2026-12-25");
        expect(replayed).not.toContain("Code Mode catalog updated.");
        expect(s.pendingSilentCompactionInstructionReplay).toBeUndefined();

        // Replay fires once only (not repeated on turn +2)
        history = [...history, assistantOk, { role: "user", content: [{ type: "text", text: "turn plus two" }] }];
        const plusTwo = await runTurn(history);
        expect(plusTwo).not.toContain("[OpenCode instruction updates re-applied after compaction]");

        // Silent usage_update drop also triggers replay
        (harness.bridge as any).handleAcpUpdate(s, { sessionUpdate: "usage_update", used: 120_000 });
        (harness.bridge as any).handleAcpUpdate(s, { sessionUpdate: "usage_update", used: 40_000 });
        expect(s.pendingSilentCompactionInstructionReplay).toBe(true);
        history = [...history, assistantOk, { role: "user", content: [{ type: "text", text: "after usage drop" }] }];
        const usageReplayed = extractReplayBlock(await runTurn(history));
        expect(usageReplayed).toContain("[OpenCode instruction updates re-applied after compaction]");
        expect(usageReplayed).toContain("NEW RULE A <strict> & exact");
        expect(usageReplayed).toContain("LATE WALK BODY");
    });
  });

  test("Gap 1: native AGENTS.md dedup, manual compact exclusion, and trailing-turn suppression", async () => {
    await withTempDir("agy-gap1-native-suppress-", async (directory) => {
      clearInstructionRuleCache();
      const smallAgents = path.join(directory, "AGENTS.md");
      const smallBody = "SMALL NATIVE RULE";
      fs.writeFileSync(smallAgents, smallBody, "utf8");
      const largeDir = path.join(directory, "large");
      fs.mkdirSync(largeDir, { recursive: true });
      const largeAgents = path.join(largeDir, "AGENTS.md");
      const largePrefix = "A".repeat(24_500) + "\n";
      const largeTail = "UNIQUE_LARGE_TAIL_MARKER";
      const largeBody = largePrefix + largeTail;
      fs.writeFileSync(largeAgents, largeBody, "utf8");
      const nonNativeFile = path.join(directory, "docs", "custom.md");
      const assistantOk = { role: "assistant", content: [{ type: "text", text: "Completed" }] };
      const extractReplayBlock = (text: string): string => {
        const start = text.indexOf("[OpenCode instruction updates re-applied after compaction]");
        if (start === -1) return "";
        const endTag = "[End OpenCode instruction updates]";
        const end = text.indexOf(endTag, start);
        return end === -1 ? text.slice(start) : text.slice(start, end + endTag.length);
      };

      const harness = createAg151Harness(directory, { supportsSystemPromptAppend: true });
      const sessionID = "ses_gap1_native_suppress";
      const largeSessionID = "ses_gap1_native_large";
      try {
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const opts = { [ACP_PROVIDER_ID]: { agent: "build", instructions: "BASE INS" } };
        const runTurn = async (sid: string, prompt: readonly any[]) => {
          const before = harness.promptCalls.length;
          await drainStream((await model.doStream({ prompt, headers: primaryHeaders(sid, "build"), providerOptions: opts } as any)).stream);
          return promptText(harness.promptCalls.slice(before));
        };

        await runTurn(sessionID, userPrompt);
        const s = (harness.bridge as any).sessions.get(sessionID);

        // 1. Small native AGENTS.md (<= 24 KB) replace + diff + remove are skipped (zero replay block)
        let smallHistory: any[] = [
          ...userPrompt,
          assistantOk,
          {
            role: "user",
            content: [{
              type: "text",
              text: [
                "<system-update>",
                "The instructions changed:",
                `Instructions from: ${smallAgents}`,
                smallBody,
                "",
                `The instructions from ${smallAgents} changed. Here's the diff:`,
                "@@ -1 +1 @@\n-old\n+new",
                "</system-update>",
              ].join("\n"),
            }],
          },
        ];
        await runTurn(sessionID, smallHistory);
        (harness.bridge as any).handleAcpUpdate(s, { sessionUpdate: "compaction_update", status: "completed" });
        smallHistory = [...smallHistory, assistantOk, { role: "user", content: [{ type: "text", text: "after small native" }] }];
        expect(await runTurn(sessionID, smallHistory)).not.toContain("[OpenCode instruction updates re-applied after compaction]");

        // 2. Large native AGENTS.md (> 24 KB) replays only tail continuation and keeps diff
        clearInstructionRuleCache();
        await runTurn(largeSessionID, userPrompt);
        const largeSess = (harness.bridge as any).sessions.get(largeSessionID);
        largeSess.cwd = largeDir;
        let largeHistory: any[] = [
          ...userPrompt,
          assistantOk,
          {
            role: "user",
            content: [{
              type: "text",
              text: [
                "<system-update>",
                "The instructions changed:",
                `Instructions from: ${largeAgents}`,
                largeBody,
                "",
                `The instructions from ${largeAgents} changed. Here's the diff:`,
                "@@ -99 +99 @@\n-oldtail\n+newtail",
                "</system-update>",
              ].join("\n"),
            }],
          },
        ];
        await runTurn(largeSessionID, largeHistory);
        (harness.bridge as any).handleAcpUpdate(largeSess, { sessionUpdate: "compaction_update", status: "completed" });
        largeHistory = [...largeHistory, assistantOk, { role: "user", content: [{ type: "text", text: "after large native" }] }];
        const largeReplay = extractReplayBlock(await runTurn(largeSessionID, largeHistory));
        expect(largeReplay).toContain("[OpenCode instruction updates re-applied after compaction]");
        expect(largeReplay).toContain(`Continuation of ${largeAgents}`);
        expect(largeReplay).toContain(largeTail);
        expect(largeReplay).not.toContain("A".repeat(5_000));
        expect(largeReplay).toContain("@@ -99 +99 @@\n-oldtail\n+newtail");

        // 3. Manual /compact does NOT trigger Gap 1 replay
        let nonNativeHistory: any[] = [
          ...userPrompt,
          assistantOk,
          {
            role: "user",
            content: [{ type: "text", text: `<system-update>\nNew instructions apply from:\nInstructions from: ${nonNativeFile}\nCUSTOM STALE\n</system-update>` }],
          },
        ];
        await runTurn(sessionID, nonNativeHistory);
        s.pendingSilentCompactionInstructionReplay = true;
        s.availableCommands = new Set(["compact"]);
        expect((await harness.bridge.compactSession(sessionID)).compacted).toBe(true);
        expect(s.pendingSilentCompactionInstructionReplay).toBeUndefined();
        nonNativeHistory = [...nonNativeHistory, assistantOk, { role: "user", content: [{ type: "text", text: "after manual compact" }] }];
        expect(await runTurn(sessionID, nonNativeHistory)).not.toContain("[OpenCode instruction updates re-applied after compaction]");

        // 4. Trailing-turn replacement suppresses older prior replay for the same path
        const trailingReplacePrompt = [
          ...nonNativeHistory.slice(0, -1),
          {
            role: "user",
            content: [{ type: "text", text: `<system-update>\nThe instructions changed:\nInstructions from: ${nonNativeFile}\nCUSTOM FRESH\n</system-update>\n\ncontinue` }],
          },
        ];
        (harness.bridge as any).handleAcpUpdate(s, { sessionUpdate: "compaction_update", status: "completed" });
        const trailingText = await runTurn(sessionID, trailingReplacePrompt);
        expect(extractReplayBlock(trailingText)).toBe("");
        expect(trailingText).toContain("CUSTOM FRESH");
      } finally {
        clearInstructionRuleCache();
        await harness.bridge.disposeAll({ allowHandover: false });
      }
    });
  });

  test("session/resume appends active agent instructions after an agent switch while the process is down", async () => {
    await withHarness("agy-agent-append-resume-switch-", (directory) => createAg151Harness(directory, { supportsSystemPromptAppend: true }), async (directory, harness) => {
      const sessionID = "ses_agent_append_resume_switch";
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const alphaOptions = { [ACP_PROVIDER_ID]: { agent: "alpha", agentSystem: "ALPHA CUSTOM SYSTEM", instructions: "SESSION INSTRUCTIONS" } };
        const buildOptions = { [ACP_PROVIDER_ID]: { agent: "build", instructions: "SESSION INSTRUCTIONS" } };
        await streamTurn(model, sessionID, { agent: "alpha", providerOptions: alphaOptions });

        const secondPrompt = [...userPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "next" }] }];
        await streamTurn(model, sessionID, { prompt: secondPrompt, providerOptions: buildOptions });

        await harness.bridge.disposeSessionProcess(sessionID);
        const beforeResumeTurn = harness.promptCalls.length;
        const thirdPrompt = [...secondPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "again" }] }];
        await streamTurn(model, sessionID, { prompt: thirdPrompt, agent: "alpha", providerOptions: alphaOptions });
        expect(harness.resumeSessionCalls).toHaveLength(1);
        const resumeAppend = String(harness.resumeSessionCalls[0][2]?.antigravity?.systemPrompt?.append ?? "");
        expect(resumeAppend).toContain("[Active OpenCode agent: alpha]");
        expect(resumeAppend).toContain("ALPHA CUSTOM SYSTEM");
        const resumedText = promptText(harness.promptCalls.slice(beforeResumeTurn));
        expect(resumedText).toContain("again");
        expect(resumedText).not.toContain("[Active OpenCode agent:");
        expect(resumedText).not.toContain("ALPHA CUSTOM SYSTEM");
        const s = (harness.bridge as any).sessions.get(sessionID);
        expect(s.systemPromptAppendedAgent).toBe("alpha");
        expect(s.injectedAgentInstructions).toBe("alpha");
    });
  });

  test("session/new systemPrompt.append skips the agent block when the agent system is already in instructions", async () => {
    await withHarness("agy-agent-append-dedupe-", (directory) => createAg151Harness(directory, { supportsSystemPromptAppend: true }), async (directory, harness) => {
      const sessionID = "ses_agent_append_dedupe";
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        await streamTurn(model, sessionID, { agent: "alpha", providerOptions: { [ACP_PROVIDER_ID]: { agent: "alpha", agentSystem: "SHARED AGENT SYSTEM", instructions: "BASE INSTRUCTIONS\n\nSHARED AGENT SYSTEM" } } });
        expect(harness.newSessionCalls).toHaveLength(1);
        const append = String(harness.newSessionCalls[0][1]?.antigravity?.systemPrompt?.append ?? "");
        expect(append).toContain("[OpenCode session instructions]");
        expect(append).toContain("SHARED AGENT SYSTEM");
        expect(append).not.toContain("[Active OpenCode agent:");
        expect(promptText(harness.promptCalls.slice(0, 1))).not.toContain("[Active OpenCode agent:");
    });
  });

  test("active agent instructions fall back to the user prompt when systemPrompt append is not advertised", async () => {
    await withHarness("agy-agent-append-fallback-", (directory) => createAg151Harness(directory, { supportsSystemPromptAppend: false }), async (directory, harness) => {
      const sessionID = "ses_agent_append_fallback";
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        await streamTurn(model, sessionID, { agent: "alpha", providerOptions: { [ACP_PROVIDER_ID]: { agent: "alpha", agentSystem: "ALPHA CUSTOM SYSTEM", instructions: "SESSION INSTRUCTIONS" } } });
        expect(harness.newSessionCalls).toHaveLength(1);
        expect(harness.newSessionCalls[0][1]?.antigravity?.systemPrompt).toBeUndefined();
        const firstPrompt = promptText(harness.promptCalls.slice(0, 1));
        expect(firstPrompt).toContain("[Active OpenCode agent: alpha]");
        expect(firstPrompt).toContain("ALPHA CUSTOM SYSTEM");
        const s = (harness.bridge as any).sessions.get(sessionID);
        expect(s.systemPromptAppendedAgent).toBeUndefined();
    });
  });

  test("compactSession when resume fails returns not-compacted, sends no /compact, preserves history, and the next turn delivers the handoff", async () => {
    await withHarness("agy-compact-fresh-", (directory) => createAg151Harness(directory, { supportsSystemPromptAppend: true }), async (directory, harness) => {
      const sessionID = "ses_compact_fresh_resume_fail";
      const historyKey = `opencode-agy-client:history:${sessionID}`;
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const alphaOptions = { [ACP_PROVIDER_ID]: { agent: "alpha", agentSystem: "ALPHA CUSTOM SYSTEM", instructions: "SESSION INSTRUCTIONS" } };
        await streamTurn(model, sessionID, { agent: "alpha", providerOptions: alphaOptions });
        const s = (harness.bridge as any).sessions.get(sessionID);
        const historyBefore = s.historyCheckpoints;
        expect((harness.storage.data.get(historyKey) as any)?.checkpoints?.length).toBeGreaterThan(0);
        await harness.bridge.disposeSessionProcess(sessionID);
        let failResume = true;
        const bridgeAny = harness.bridge as any;
        const origCreate = bridgeAny.createProcFn.bind(bridgeAny);
        bridgeAny.createProcFn = (opts: any) => {
          const p = origCreate(opts);
          const origResume = p.resumeSession.bind(p);
          p.resumeSession = async (...args: any[]) => { if (failResume) throw new Error("resume unavailable"); return origResume(...args); };
          return p;
        };
        const beforeCompact = harness.promptCalls.length;
        const result = await harness.bridge.compactSession(sessionID);
        expect(result).toEqual({ compacted: false, summary: "", reason: "Previous Antigravity session could not be resumed for native compaction." });
        expect(harness.promptCalls.length).toBe(beforeCompact);
        expect(promptText(harness.promptCalls.slice(beforeCompact))).not.toContain("/compact");
        expect((harness.storage.data.get(historyKey) as any)?.checkpoints?.length).toBeGreaterThan(0);
        expect(s.historyCheckpoints).toBe(historyBefore);
        failResume = false;
        const beforeNext = harness.promptCalls.length;
        const secondPrompt = [...userPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "next after failed compact" }] }];
        await streamTurn(model, sessionID, { prompt: secondPrompt, agent: "alpha", providerOptions: alphaOptions });
        const nextText = promptText(harness.promptCalls.slice(beforeNext));
        expect(nextText).toContain("Conversation handoff");
        expect(nextText).toContain("Run the turn context test");
        expect(nextText).toContain("next after failed compact");
    });
  });

  test("unchanged resume after dispose restores the appended agent so compact does not duplicate it on the next turn", async () => {
    await withHarness("agy-agent-append-resume-compact-", (directory) => createAg151Harness(directory, { supportsSystemPromptAppend: true }), async (directory, harness) => {
      const sessionID = "ses_agent_append_resume_compact";
      const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const alphaOptions = { [ACP_PROVIDER_ID]: { agent: "alpha", agentSystem: "ALPHA CUSTOM SYSTEM", instructions: "SESSION INSTRUCTIONS" } };
        await streamTurn(model, sessionID, { agent: "alpha", providerOptions: alphaOptions });
        await harness.bridge.disposeSessionProcess(sessionID);
        const beforeResume = harness.promptCalls.length;
        const secondPrompt = [...userPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "next" }] }];
        await streamTurn(model, sessionID, { prompt: secondPrompt, agent: "alpha", providerOptions: alphaOptions });
        expect(harness.resumeSessionCalls).toHaveLength(1);
        expect(harness.resumeSessionCalls[0][2]?.antigravity?.systemPrompt).toBeUndefined();
        const resumedText = promptText(harness.promptCalls.slice(beforeResume));
        expect(resumedText).not.toContain("[Active OpenCode agent:");
        expect(resumedText).not.toContain("ALPHA CUSTOM SYSTEM");
        const s = (harness.bridge as any).sessions.get(sessionID);
        expect(s.systemPromptAppendedAgent).toBe("alpha");
        expect(s.systemPromptAppendedAgentHash).toBe(sha256("ALPHA CUSTOM SYSTEM"));
        expect(harness.storage.data.get(`opencode-agy-client:system-prompt-agent:${sessionID}`)).toBe("alpha");
        expect(harness.storage.data.get(`opencode-agy-client:agent-hash:${sessionID}`)).toBe(sha256("ALPHA CUSTOM SYSTEM"));
        s.availableCommands = new Set(["compact"]);
        expect((await harness.bridge.compactSession(sessionID)).compacted).toBe(true);
        const beforeThird = harness.promptCalls.length;
        const thirdPrompt = [...secondPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "again" }] }];
        await streamTurn(model, sessionID, { prompt: thirdPrompt, agent: "alpha", providerOptions: alphaOptions });
        const thirdText = promptText(harness.promptCalls.slice(beforeThird));
        expect(thirdText).not.toContain("[Active OpenCode agent:");
        expect(thirdText).not.toContain("ALPHA CUSTOM SYSTEM");
    });
  });

  test("forked child inherits the appended agent so compact does not duplicate it on the next turn", async () => {
    await withHarness("agy-agent-append-fork-compact-", (directory) => createAg151Harness(directory, { supportsSystemPromptAppend: true }), async (directory, harness) => {
      const parentID = "ses_agent_append_fork_parent";
      const childID = "ses_agent_append_fork_child";
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const alphaOptions = { [ACP_PROVIDER_ID]: { agent: "alpha", agentSystem: "ALPHA CUSTOM SYSTEM", instructions: "SESSION INSTRUCTIONS" } };
        await streamTurn(model, parentID, { agent: "alpha", providerOptions: alphaOptions });
        await harness.bridge.handleSessionForked(childID, { parentID, boundary: { type: "through" } });
        expect(harness.storage.data.get(`opencode-agy-client:system-prompt-agent:${childID}`)).toBe("alpha");
        const beforeChild = harness.promptCalls.length;
        await streamTurn(model, childID, { agent: "alpha", providerOptions: alphaOptions });
        const childText = promptText(harness.promptCalls.slice(beforeChild));
        expect(childText).not.toContain("[Active OpenCode agent:");
        expect(childText).not.toContain("ALPHA CUSTOM SYSTEM");
        const child = (harness.bridge as any).sessions.get(childID);
        expect(child.systemPromptAppendedAgent).toBe("alpha");
        child.availableCommands = new Set(["compact"]);
        expect((await harness.bridge.compactSession(childID)).compacted).toBe(true);
        const beforeNext = harness.promptCalls.length;
        const nextPrompt = [...userPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "next" }] }];
        await streamTurn(model, childID, { prompt: nextPrompt, agent: "alpha", providerOptions: alphaOptions });
        const nextText = promptText(harness.promptCalls.slice(beforeNext));
        expect(nextText).not.toContain("[Active OpenCode agent:");
        expect(nextText).not.toContain("ALPHA CUSTOM SYSTEM");
    });
  });

  test("edited custom agent prompt re-injects on a live turn and appends on resume when edited offline", async () => {
    await withHarness("agy-agent-prompt-edited-", (directory) => createAg151Harness(directory, { supportsSystemPromptAppend: true }), async (directory, harness) => {
      const sessionID = "ses_agent_prompt_edited";
      const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const optionsFor = (system: string) => ({ [ACP_PROVIDER_ID]: { agent: "alpha", agentSystem: system, instructions: "SESSION INSTRUCTIONS" } });
        await streamTurn(model, sessionID, { agent: "alpha", providerOptions: optionsFor("ALPHA V1 SYSTEM") });
        const beforeLive = harness.promptCalls.length;
        const livePrompt = [...userPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "next" }] }];
        await streamTurn(model, sessionID, { prompt: livePrompt, agent: "alpha", providerOptions: optionsFor("ALPHA V2 SYSTEM") });
        const liveText = promptText(harness.promptCalls.slice(beforeLive));
        expect(liveText).toContain("[Active OpenCode agent: alpha]");
        expect(liveText).toContain("ALPHA V2 SYSTEM");
        expect(liveText).not.toContain("ALPHA V1 SYSTEM");
        const s = (harness.bridge as any).sessions.get(sessionID);
        expect(s.injectedAgentInstructionsHash).toBe(sha256("ALPHA V2 SYSTEM"));
        await harness.bridge.disposeSessionProcess(sessionID);
        const beforeResume = harness.promptCalls.length;
        const resumePrompt = [...livePrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "again" }] }];
        await streamTurn(model, sessionID, { prompt: resumePrompt, agent: "alpha", providerOptions: optionsFor("ALPHA V3 SYSTEM") });
        expect(harness.resumeSessionCalls).toHaveLength(1);
        const resumeAppend = String(harness.resumeSessionCalls[0][2]?.antigravity?.systemPrompt?.append ?? "");
        expect(resumeAppend).toContain("[Active OpenCode agent: alpha]");
        expect(resumeAppend).toContain("ALPHA V3 SYSTEM");
        const resumedText = promptText(harness.promptCalls.slice(beforeResume));
        expect(resumedText).not.toContain("ALPHA V3 SYSTEM");
        expect(resumedText).not.toContain("[Active OpenCode agent:");
        expect(s.systemPromptAppendedAgentHash).toBe(sha256("ALPHA V3 SYSTEM"));
        expect(harness.storage.data.get(`opencode-agy-client:agent-hash:${sessionID}`)).toBe(sha256("ALPHA V3 SYSTEM"));
    });
  });

  test("moved session with identical skill entries re-resolves skills against the new workspace cwd", async () => {
    await withTempDir("agy-skills-moved-", async (directory) => {
      const workspaceB = path.join(directory, "workspace-b");
      fs.mkdirSync(workspaceB, { recursive: true });
      const writeMarkedSkill = (dir: string, marker: string) => {
        writeSkill(dir, "move-skill");
        fs.writeFileSync(path.join(dir, ".opencode", "skills", "move-skill", "SKILL.md"), `---\nname: move-skill\ndescription: move-skill description\n---\n\n# move-skill\n\n${marker}\n`);
      };
      writeMarkedSkill(directory, "SKILL BODY A");
      writeMarkedSkill(workspaceB, "SKILL BODY B");
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      const sid = "ses_skills_moved";
      const entry = [{ id: "move-skill", description: "move-skill description" }];
        (bridge as any).ctx.skill.list = async ({ location }: any) => ({ location, data: listSkillCatalog(location.directory) });
        (bridge as any).skillBridgeHost = undefined;
        const host = (bridge as any).ensureSkillBridgeHost();
        const getSessionSkills = (host as any).getSessionSkills as (sessionID: string, cwd: string) => Promise<any>;
        bridge.setSessionSkills(sid, entry);
        const session = (bridge as any).getOrCreateSession(sid);
        const inA = await getSessionSkills(sid, directory);
        expect(inA).toHaveLength(1);
        expect(inA[0].content ?? "").toContain("SKILL BODY A");
        expect(session.resolvedOpenCodeSkillsCwd).toBe(directory);
        bridge.setSessionSkills(sid, entry);
        await bridge.handleSessionMoved(sid, workspaceB);
        expect(session.cwd).toBe(workspaceB);
        expect(session.resolvedOpenCodeSkills).toBeUndefined();
        expect(session.resolvedOpenCodeSkillsCwd).toBeUndefined();
        bridge.setSessionSkills(sid, entry);
        const inB = await getSessionSkills(sid, workspaceB);
        expect(inB).toHaveLength(1);
        expect(inB[0].content ?? "").toContain("SKILL BODY B");
        expect(session.resolvedOpenCodeSkillsCwd).toBe(workspaceB);
        const backInA = await getSessionSkills(sid, directory);
        expect(backInA[0].content ?? "").toContain("SKILL BODY A");
        expect(session.resolvedOpenCodeSkillsCwd).toBe(directory);
    });
  });

  test("agent wrapper includes the subagent sentence only when subagents are attached", async () => {
    await withHarness("agy-agent-wrapper-subagent-", (directory) => createAg151Harness(directory, { supportsSystemPromptAppend: true, builtins: true }), async (directory, harness) => {
      const rootID = "ses_agent_wrapper_root";
      const childID = "ses_agent_wrapper_child";
      const sentence = `When launching OpenCode subagents, call the opencode-subagent MCP "run" tool.`;
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const alphaOptions = { [ACP_PROVIDER_ID]: { agent: "alpha", agentSystem: "ALPHA CUSTOM SYSTEM" } };
        await streamTurn(model, rootID, { agent: "alpha", providerOptions: alphaOptions });
        const rootAppend = String(harness.newSessionCalls[0][1]?.antigravity?.systemPrompt?.append ?? "");
        expect(rootAppend).toContain("[Active OpenCode agent: alpha]");
        expect(rootAppend).toContain(sentence);
        expect((harness.bridge as any).sessions.get(rootID).subagentAttached).toBe(true);
        (harness.bridge as any).ctx.session.get = async ({ sessionID }: any) => sessionID === childID
          ? { id: childID, location: { directory }, parentID: rootID, agent: "alpha" }
          : { id: sessionID, location: { directory } };
        await streamTurn(model, childID, { agent: "alpha", providerOptions: alphaOptions });
        const childAppend = String(harness.newSessionCalls[1][1]?.antigravity?.systemPrompt?.append ?? "");
        expect(childAppend).toContain("[Active OpenCode agent: alpha]");
        expect(childAppend).toContain("ALPHA CUSTOM SYSTEM");
        expect(childAppend).not.toContain(sentence);
        expect((harness.bridge as any).sessions.get(childID).subagentAttached).toBe(false);
    });
  });

  test("eagerMcpServers includes only built-in plugin servers and excludes forwarded MCP servers", async () => {
    await withHarness("agy-151-eager-mcp-", (directory) => createAg151Harness(directory, { builtins: true }), async (directory, harness) => {
      const sessionID = "ses_151_eager";
        const built = await (harness.bridge as any).buildMcpServers("ses_151_eager_probe", directory, true, "build", true);
        expect(built.eagerServerNames).toEqual(["code", "opencode-skill", "opencode-worktree", "opencode-subagent"]);
        expect(built.servers.map((server: any) => server.name)).toEqual([
          "code",
          "opencode-skill",
          "opencode-worktree",
          "opencode-subagent",
          "forwarded",
        ]);

        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        harness.bridge.setSessionSkills(sessionID, [{ id: "skill-a", description: "A" }]);
        await streamTurn(model, sessionID);
        expect(harness.newSessionCalls[0][1]?.antigravity?.eagerMcpServers).toEqual([
          "code",
          "opencode-skill",
          "opencode-worktree",
          "opencode-subagent",
        ]);
        expect(harness.mcpServerSnapshots[0].map((server: any) => server.name)).toContain("forwarded");
    });
  });

  test("stores session/new account tier in status and clears it when auth identity changes", async () => {
    await withHarness("agy-151-tier-", (directory) => createAg151Harness(directory, { newSessionExtra: { _meta: { antigravity: { tier: { name: " Pro " } } } } }), async (directory, harness) => {
      const sessionID = "ses_151_tier";
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        await streamTurn(model, sessionID);
        expect(harness.bridge.getStatusSnapshot(sessionID).auth.tier).toBe("Pro");
        await harness.bridge.updateRuntimeConfig({ authMethod: "oauth-personal" });
        expect(harness.bridge.getStatusSnapshot(sessionID).auth.tier).toBeUndefined();
    });
  });
});

describe("isolated bridge lifecycle scenarios", () => {
  test("compactSession clears state, skips active and blocked turns, and settles during dispose race", async () => {
    await withHarness("agy-compact-lifecycle-", (directory) => createLifecycleHarness(directory), async (directory, harness) => {
      const bridge = harness.makeBridge();
      const sid = "ses_compact_lifecycle";
      let releaseGate: (() => void) | undefined;
      try {
        expect((await runLifecycleTurn(bridge, sid, "warm")).rawFinish).toBe("end_turn");
        const s = (bridge as any).sessions.get(sid);
        expect(s).toBeDefined();
        const store = harness.storage.data;
        const seedState = async (tag: string) => {
          s.historyCheckpoints = [{ hash: `${tag}-h1`, role: "user" }];
          s.historyInterrupted = true;
          s.historyPrefix = { count: 1, digest: `${tag}-digest`, messages: 1 };
          s.injectedAgentInstructions = "build";
          s.injectedOpenCodeInstructionsHash = `${tag}-hash`;
          store.set(`opencode-agy-client:history:${sid}`, { checkpoints: s.historyCheckpoints, interrupted: true });
          store.set(`opencode-agy-client:agent:${sid}`, "build");
          store.set(`opencode-agy-client:instructions:${sid}`, `${tag}-hash`);
        };
        const hasPersistedState = () =>
          store.has(`opencode-agy-client:history:${sid}`) &&
          store.has(`opencode-agy-client:agent:${sid}`) &&
          store.has(`opencode-agy-client:instructions:${sid}`);
        const hasState = () =>
          s.historyCheckpoints !== undefined &&
          s.historyInterrupted === true &&
          s.historyPrefix !== undefined &&
          s.injectedAgentInstructions === "build" &&
          s.injectedOpenCodeInstructionsHash !== undefined;

        await seedState("initial");
        const compacted = await bridge.compactSession(sid);
        expect(compacted.compacted).toBe(true);
        expect(s.historyCheckpoints).toBeUndefined();
        expect(s.historyInterrupted).toBeUndefined();
        expect(s.historyPrefix).toBeUndefined();
        expect(s.injectedAgentInstructions).toBeUndefined();
        expect(s.injectedOpenCodeInstructionsHash).toBeUndefined();
        expect(hasPersistedState()).toBe(false);

        let startedResolve!: () => void;
        const startedP = new Promise<void>((resolve) => {
          startedResolve = resolve;
        });
        const activeReleaseP = new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
        harness.promptHooks.set(sid, async () => {
          startedResolve();
          await activeReleaseP;
        });
        const turnP = runLifecycleTurn(bridge, sid, "active race");
        await startedP;
        await seedState("active");
        const activeCompact = await bridge.compactSession(sid);
        expect(activeCompact.compacted).toBe(false);
        expect(hasState()).toBe(true);
        expect(hasPersistedState()).toBe(true);
        releaseGate?.();
        releaseGate = undefined;
        expect((await turnP).rawFinish).toBe("end_turn");

        await seedState("blocked");
        bridge.recordUsageFailure("PERMISSION_DENIED: simulated global block");
        expect(Boolean(bridge.getGlobalBlockReason())).toBe(true);
        const blockedCompact = await bridge.compactSession(sid);
        expect(blockedCompact.compacted).toBe(false);
        expect(hasState()).toBe(true);
        expect(hasPersistedState()).toBe(true);
        (bridge as any).clearGlobalBreaker();

        await seedState("dispose");
        let compactStartedResolve!: () => void;
        const compactStartedP = new Promise<void>((resolve) => {
          compactStartedResolve = resolve;
        });
        const compactReleaseP = new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
        harness.promptHooks.set(sid, async () => {
          compactStartedResolve();
          await compactReleaseP;
        });
        const racingCompactP = bridge.compactSession(sid);
        await compactStartedP;
        const disposeP = bridge.disposeAll({ allowHandover: false });
        releaseGate?.();
        releaseGate = undefined;
        const [racingCompact] = await Promise.all([
          racingCompactP.catch((err) => ({ compacted: false, summary: `throw:${err instanceof Error ? err.message : String(err)}` })),
          disposeP.catch(() => undefined),
        ]);
        expect(typeof racingCompact.compacted).toBe("boolean");
        expect([...harness.liveProcs.values()].some((proc) => proc.sessionID === sid && !proc.isClosed)).toBe(false);
        if (racingCompact.compacted) {
          expect(s.historyCheckpoints).toBeUndefined();
          expect(s.historyInterrupted).toBeUndefined();
          expect(s.historyPrefix).toBeUndefined();
          expect(s.injectedAgentInstructions).toBeUndefined();
          expect(s.injectedOpenCodeInstructionsHash).toBeUndefined();
        }
      } finally {
        releaseGate?.();
        harness.promptHooks.delete(sid);
        await bridge.disposeAll({ allowHandover: false }).catch(() => {});
      }
    });
  });

  test("elicitation lifecycle handles non-form cancel, reply, cancel, and dispose cleanup", async () => {
    await withHarness("agy-elicit-lifecycle-", (directory) => createLifecycleHarness(directory), async (directory, harness) => {
      const bridge = harness.makeBridge();
      const sid = "ses_elicit_lifecycle";
      const handleBridge = bridge as any;
      const s = handleBridge.getOrCreateSession(sid);
      const schema = { type: "object", properties: { choice: { type: "string", title: "Choice" } } };
        const formsBefore = harness.formsCreated;
        const urlResult = await handleBridge.handleElicitationRequest(s, {
          mode: "url",
          message: "Open link",
          requestedSchema: schema,
        });
        expect(urlResult).toEqual({ action: "cancel" });
        expect(harness.formsCreated).toBe(formsBefore);
        expect(handleBridge.pendingForms.size).toBe(0);

        const startPending = async (): Promise<{ readonly resultP: Promise<any>; readonly formID: string }> => {
          const resultP = handleBridge.handleElicitationRequest(s, {
            mode: "form",
            message: "Pick an option",
            requestedSchema: schema,
          });
          const deadline = Date.now() + 1000;
          while (handleBridge.pendingForms.size === 0 && Date.now() < deadline) await yieldTick();
          const entry = [...handleBridge.pendingForms.values()][0] as { readonly formID?: string } | undefined;
          expect(entry?.formID).toBeDefined();
          return { resultP, formID: String(entry!.formID) };
        };

        const repliedPending = await startPending();
        expect(harness.formsCreated).toBeGreaterThanOrEqual(1);
        handleBridge.handleFormEvent({ type: "form.replied", data: { id: repliedPending.formID, answer: { choice: "A" } } });
        expect(await repliedPending.resultP).toEqual({ action: "accept", content: { choice: "A" } });
        expect(handleBridge.pendingForms.size).toBe(0);

        const cancelledPending = await startPending();
        handleBridge.handleFormEvent({ type: "form.cancelled", data: { id: cancelledPending.formID } });
        expect(await cancelledPending.resultP).toEqual({ action: "cancel" });
        expect(handleBridge.pendingForms.size).toBe(0);

        const disposePending = await startPending();
        const cancelledBefore = harness.formsCancelled.length;
        const disposeP = bridge.disposeAll({ allowHandover: false });
        expect(await disposePending.resultP).toEqual({ action: "cancel" });
        await disposeP;
        expect(handleBridge.pendingForms.size).toBe(0);
        expect(
          harness.formsCancelled
            .slice(cancelledBefore)
            .some((entry) => entry.sessionID === sid && entry.formID === disposePending.formID),
        ).toBe(true);
    });
  });

  test("step plan and update_steps frames emit deduplicated todowrite calls and results", async () => {
    await withHarness("agy-steps-emission-", (directory) => createLifecycleHarness(directory), async (directory, harness) => {
      const bridge = harness.makeBridge({ isTodoToolEnabled: () => true });
      const sid = "ses_steps_emission";
      try {
        harness.scriptedUpdates.set(sid, [
          { sessionUpdate: "plan", entries: [{ content: "Step A", status: "pending" }, { content: "Step B", status: "in_progress" }] },
          { sessionUpdate: "plan", entries: [{ content: "Step A", status: "pending" }, { content: "Step B", status: "in_progress" }] },
          { sessionUpdate: "tool_call", toolCallId: "call-update-steps-1", name: "update_steps", rawInput: { steps: [{ title: "Step A", status: "done" }, { title: "Step B", status: "in_progress" }] } },
          { sessionUpdate: "tool_call_update", toolCallId: "call-update-steps-1", name: "update_steps", rawInput: { steps: [{ title: "Step A", status: "done" }, { title: "Step B", status: "in_progress" }] } },
          { sessionUpdate: "tool_call", toolCallId: "call-update-steps-2", name: "update_steps", rawInput: { steps: [{ title: "Step A", status: "done" }, { title: "Step B", status: "in_progress" }] } },
          { sessionUpdate: "plan", entries: [] },
          { sessionUpdate: "plan", entries: [{ content: "Step A", status: "pending" }, { content: "Step B", status: "in_progress" }] },
        ]);
        const { rawFinish, parts } = await runLifecycleTurn(bridge, sid, "emit steps");
        expect(rawFinish).toBe("end_turn");
        const calls = parts.filter((part) => part?.type === "tool-call");
        const results = parts.filter((part) => part?.type === "tool-result");
        expect(calls).toHaveLength(3);
        expect(calls.every((call) => call.toolName === "todowrite")).toBe(true);
        expect(results).toHaveLength(3);
        expect(results.every((result) => result.toolName === "todowrite" && result.isError === false)).toBe(true);
        const inputOf = (call: any) => JSON.parse(String(call.input));
        const expectedInitialTodos = [
          { content: "Step A", status: "pending" },
          { content: "Step B", status: "in_progress" },
        ];
        const expectedUpdatedTodos = [
          { content: "Step A", status: "completed" },
          { content: "Step B", status: "in_progress" },
        ];
        expect(inputOf(calls[0])).toEqual({ todos: expectedInitialTodos });
        expect(calls[1].toolCallId).toBe("call-update-steps-1");
        expect(inputOf(calls[1])).toEqual({ todos: expectedUpdatedTodos });
        expect(inputOf(calls[2])).toEqual({ todos: expectedInitialTodos });
        expect(results[0].result).toEqual({ todos: expectedInitialTodos });
        expect(results[1].result).toEqual({ todos: expectedUpdatedTodos });
      } finally {
        harness.scriptedUpdates.delete(sid);
        await bridge.disposeAll({ allowHandover: false }).catch(() => {});
      }
    });
  });

  test("updateRuntimeConfig toggles bridge hosts mid-session and handleSessionMoved resets or drops sessions", async () => {
    await withHarness("agy-runtime-move-", (directory) => createLifecycleHarness(directory), async (directory, harness) => {
      const bridge = harness.makeBridge({
        codeMode: { enabled: false },
        skills: false,
        worktrees: false,
      });
      const sid = "ses_runtime_config";
      const moveInsideSid = "ses_move_inside";
      const moveOutsideSid = "ses_move_outside";
        const before = bridge.getStatusSnapshot();
        expect(before.bridges.codeMode.state).toBe("disabled");
        expect(before.bridges.skills.state).toBe("disabled");
        expect(before.bridges.worktrees.state).toBe("disabled");
        expect((await runLifecycleTurn(bridge, sid, "before config")).rawFinish).toBe("end_turn");
        await bridge.updateRuntimeConfig({
          codeMode: { enabled: true, mcpAllow: [] },
          skills: true,
          worktrees: true,
        });
        const enabled = bridge.getStatusSnapshot();
        expect(enabled.bridges.codeMode.state).toBe("enabled");
        expect(enabled.bridges.skills.state).toBe("enabled");
        expect(enabled.bridges.worktrees.state).toBe("enabled");
        expect((await runLifecycleTurn(bridge, sid, "with bridges enabled")).rawFinish).toBe("end_turn");
        await bridge.updateRuntimeConfig({
          codeMode: { enabled: false },
          skills: false,
          worktrees: false,
        });
        const disabled = bridge.getStatusSnapshot();
        expect(disabled.bridges.codeMode.state).toBe("disabled");
        expect(disabled.bridges.skills.state).toBe("disabled");
        expect(disabled.bridges.worktrees.state).toBe("disabled");
        expect((await runLifecycleTurn(bridge, sid, "with bridges disabled")).rawFinish).toBe("end_turn");

        const insideDir = path.join(directory, "nested-move-dir");
        const outsideDir = path.join(path.dirname(directory), "outside-move-dir");
        expect((await runLifecycleTurn(bridge, moveInsideSid, "move me")).rawFinish).toBe("end_turn");
        const moveSession = (bridge as any).sessions.get(moveInsideSid);
        expect(moveSession).toBeDefined();
        moveSession.injectedOpenCodeInstructionsHash = "before-move";
        expect(
          [...harness.liveProcs.values()].some((proc) => proc.sessionID === moveInsideSid && !proc.isClosed),
        ).toBe(true);
        await bridge.handleSessionMoved(moveInsideSid, insideDir);
        const trackedInside = (bridge as any).sessions.get(moveInsideSid);
        expect(trackedInside).toBeDefined();
        expect(trackedInside.cwd).toBe(insideDir);
        expect(trackedInside.injectedOpenCodeInstructionsHash).toBeUndefined();
        expect(
          [...harness.liveProcs.values()].some((proc) => proc.sessionID === moveInsideSid && !proc.isClosed),
        ).toBe(false);
        bridge.setSessionAgent(moveOutsideSid, "build");
        expect((bridge as any).sessions.has(moveOutsideSid)).toBe(true);
        await bridge.handleSessionMoved(moveOutsideSid, outsideDir);
        expect((bridge as any).sessions.has(moveOutsideSid)).toBe(false);
    });
  });
});

describe("compactSession token usage", () => {
  test("returns tokens when the ACP /compact prompt returns usage", async () => {
    await withHarness("agy-compact-tokens-", (directory) => createBridgeHarness(directory, {
        promptUsage: { inputTokens: 1000, cachedReadTokens: 200, cachedWriteTokens: 100, outputTokens: 200, thoughtTokens: 50 },
      }), async (directory, harness) => {
      const sessionID = "ses_compact_tokens";
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        await streamTurn(model, sessionID);
        const res = await harness.bridge.compactSession(sessionID);
        expect(res.compacted).toBe(true);
        expect(res.tokens).toEqual({ input: 700, output: 150, reasoning: 50, cache: { read: 200, write: 100 } });
    });
  });

  test("omits tokens when the ACP /compact prompt returns no usage", async () => {
    await withTempDir("agy-compact-no-tokens-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const sessionID = "ses_compact_no_tokens";
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        await streamTurn(model, sessionID);
        const res = await harness.bridge.compactSession(sessionID);
        expect(res.compacted).toBe(true);
        expect(res.tokens).toBeUndefined();
    });
  });
});

describe("needs_auth connection status on auth failures", () => {
  const settleStatuses = async () => {
    for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setTimeout(resolve, 5));
  };

  const authPromptHistories = new Map<string, any[]>();
  const runAuthTurn = async (bridge: AgySessionBridge, sessionID: string, text: string) => {
    const prompt = [...(authPromptHistories.get(sessionID) ?? []), { role: "user", content: [{ type: "text", text }] }];
    const chunks = await streamTurn(bridge.createLanguageModel("gemini-4-neon"), sessionID, { prompt });
    authPromptHistories.set(sessionID, [...prompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }]);
    return chunks;
  };

  test("401 mid-turn publishes needs_auth, quota 429 does not, and the next successful turn clears it once", async () => {
    await withTempDir("agy-auth-status-", async (directory) => {
      const harness = createBridgeHarness(directory, { withAuthStatus: true });
      const { bridge, publishedStatuses, promptControl } = harness;
      const sessionID = "ses_auth_status";
        await runAuthTurn(bridge, sessionID, "warm up");
        await settleStatuses();
        const afterWarm = publishedStatuses.length;

        bridge.recordUsageFailure("RESOURCE_EXHAUSTED (code 429): quota exceeded");
        await settleStatuses();
        expect(publishedStatuses.length).toBe(afterWarm);
        expect((bridge as any).authStatusReported).toBe(false);
        (bridge as any).clearGlobalBreaker();

        promptControl.nextError = new Error("401 UNAUTHENTICATED: invalid api key");
        const failed = await runAuthTurn(bridge, sessionID, "will fail with 401");
        await settleStatuses();
        expect(failed.some((chunk: any) => chunk?.type === "error")).toBe(true);
        expect((bridge as any).authStatusReported).toBe(true);
        expect(publishedStatuses.at(-1)?.status).toBe("needs_auth");
        const afterAuthFailure = publishedStatuses.length;

        await runAuthTurn(bridge, sessionID, "succeeds again");
        await settleStatuses();
        expect(publishedStatuses.length).toBe(afterAuthFailure + 1);
        expect(publishedStatuses.at(-1)).toBeUndefined();
        expect((bridge as any).authStatusReported).toBe(false);

        await runAuthTurn(bridge, sessionID, "another successful turn");
        await settleStatuses();
        expect(publishedStatuses.length).toBe(afterAuthFailure + 1);
    });
  });

  test("auth-failure text recorded as an upstream failure publishes needs_auth", async () => {
    await withTempDir("agy-auth-record-", async (directory) => {
      const harness = createBridgeHarness(directory, { withAuthStatus: true });
      const { bridge, publishedStatuses } = harness;
        await runAuthTurn(bridge, "ses_auth_record", "warm up");
        await settleStatuses();
        const baseline = publishedStatuses.length;
        bridge.recordUsageFailure("Authentication failed: token expired, please sign in again");
        await settleStatuses();
        expect(publishedStatuses.length).toBe(baseline + 1);
        expect(publishedStatuses.at(-1)?.status).toBe("needs_auth");
        expect((bridge as any).authStatusReported).toBe(true);
    });
  });

  test("successful compaction clears a reported needs_auth status once", async () => {
    await withTempDir("agy-auth-compact-clear-", async (directory) => {
      const harness = createBridgeHarness(directory, { withAuthStatus: true });
      const { bridge, publishedStatuses } = harness;
      const sessionID = "ses_auth_compact_clear";
        await runAuthTurn(bridge, sessionID, "warm up");
        await settleStatuses();
        bridge.recordUsageFailure("401 UNAUTHENTICATED: login required");
        await settleStatuses();
        expect(publishedStatuses.at(-1)?.status).toBe("needs_auth");
        const afterAuthFailure = publishedStatuses.length;
        const res = await bridge.compactSession(sessionID);
        await settleStatuses();
        expect(res.compacted).toBe(true);
        expect(publishedStatuses.length).toBe(afterAuthFailure + 1);
        expect(publishedStatuses.at(-1)).toBeUndefined();
        expect((bridge as any).authStatusReported).toBe(false);
    });
  });
});

describe("steer pivot, cancel-first teardown, and compaction serialization", () => {
  const settleMs = (ms = 15) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const enqueued = (sessionID: string, inboxID: string, itemType: string, delivery: string) => ({
    type: "session.inbox.enqueued",
    data: { sessionID, inboxID, item: { type: itemType, delivery } },
  });
  const deliveryChanged = (sessionID: string, inboxID: string, delivery: string) => ({
    type: "session.inbox.delivery.changed",
    data: { sessionID, inboxID, delivery },
  });
  const inboxRemoved = (sessionID: string, inboxID: string, type: string) => ({
    type,
    data: { sessionID, inboxID },
  });
  const fakeTurn = (overrides: Record<string, unknown> = {}) => ({
    modelID: "gemini-4-neon",
    partSeq: 0,
    activeNativeTools: new Map(),
    emittedStepCallIds: new Set(),
    pendingStepCallIds: new Set(),
    resolvedQuestionsByCallId: new Map(),
    resolvedQuestionQueue: [],
    hasStreamedContent: false,
    ...overrides,
  });

  test("mid-text queue-to-steer promotion does not cancel turn 1, preserves the live ACP session, and ignores queue and non-user items", async () => {
    await withTempDir("agy-steer-streaming-", async (directory) => {
      let markPromptStarted: () => void = () => {};
      const promptStarted = new Promise<void>((resolve) => {
        markPromptStarted = resolve;
      });
      let releaseFirstPrompt: () => void = () => {};
      const firstGate = new Promise<void>((resolve) => {
        releaseFirstPrompt = resolve;
      });
      const harness = createBridgeHarness(directory, {
        onPrompt: async ({ callIndex, sessionId, handlers, registerCancel }) => {
          if (callIndex === 1) {
            handlers.onUpdate?.(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "working" },
            });
            registerCancel(() => {});
            markPromptStarted();
            await firstGate;
            return { stopReason: "end_turn" };
          }
          if (callIndex === 3) {
            handlers.onUpdate?.(sessionId, { sessionUpdate: "usage_update", used: 24_100, size: 200_000 });
          }
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Completed" },
          });
          return callIndex === 2
            ? { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 30, thoughtTokens: 10 } }
            : { stopReason: "end_turn" };
        },
      });
      const { bridge } = harness;
      const sid = "ses_steer_streaming";
        const model = bridge.createLanguageModel("gemini-4-neon");
        const first = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build") } as any);
        const drainFirst = drainStream(first.stream);
        await promptStarted;
        const s = (bridge as any).getOrCreateSession(sid);
        const turn1 = s.activeTurn;
        expect(turn1?.promptInFlight).toBe(true);

        bridge.handleInboxEvent(enqueued(sid, "inbox-q1", "user", "queue"));
        await settleMs();
        expect(harness.interruptCalls).toHaveLength(0);
        expect(s.queuedPromptInboxIds?.has("inbox-q1")).toBe(true);

        for (const itemType of ["synthetic", "compaction", "move"] as const) {
          bridge.handleInboxEvent(enqueued(sid, `inbox-${itemType}`, itemType, "steer"));
        }
        await settleMs();
        expect(harness.interruptCalls).toHaveLength(0);
        expect(s.pendingSteerInboxIds).toBeUndefined();

        bridge.handleInboxEvent(deliveryChanged(sid, "inbox-q1", "steer"));
        await settleMs();
        expect(harness.interruptCalls).toEqual([]);
        expect(harness.order).not.toContain("notifyCancel");
        expect(turn1?.steerPivotFired).toBeUndefined();
        expect(turn1?.cancelled).toBeUndefined();
        expect(turn1?.cancelReason).toBeUndefined();
        expect(s.pendingSteerInboxIds?.has("inbox-q1")).toBe(true);
        expect(s.queuedPromptInboxIds?.has("inbox-q1") ?? false).toBe(false);

        bridge.handleInboxEvent(deliveryChanged(sid, "inbox-q1", "steer"));
        await settleMs(5);
        expect(harness.interruptCalls).toHaveLength(0);
        expect(harness.order).not.toContain("notifyCancel");
        expect(turn1?.cancelled).toBeUndefined();

        releaseFirstPrompt();
        const parts1 = await drainFirst;
        const finish1 = parts1.find((part) => part.type === "finish");
        expect(finish1?.finishReason).toEqual({ unified: "stop", raw: "end_turn" });
        expect(parts1.filter((part) => part.type === "error")).toEqual([]);
        expect(finish1?.usage?.inputTokens?.total).toBe(0);
        expect(finish1?.usage?.inputTokens?.noCache).toBe(0);
        expect(finish1?.usage?.inputTokens?.cacheRead).toBeUndefined();
        expect(finish1?.usage?.inputTokens?.cacheWrite).toBeUndefined();
        expect(finish1?.usage?.outputTokens?.total).toBe(0);
        expect(finish1?.usage?.outputTokens?.text).toBe(0);
        expect(finish1?.usage?.outputTokens?.reasoning).toBeUndefined();
        expect(harness.newSessionCalls).toHaveLength(1);

        bridge.handleInboxEvent(inboxRemoved(sid, "inbox-q1", "session.inbox.delivered"));
        expect(s.pendingSteerInboxIds?.size ?? 0).toBe(0);

        const secondPrompt = [
          userPrompt[0],
          { role: "assistant", content: [{ type: "text", text: "working" }] },
          { role: "user", content: [{ type: "text", text: "Continue after steer" }] },
        ];
        const second = await model.doStream({ prompt: secondPrompt, headers: primaryHeaders(sid, "build") } as any);
        const parts2 = await drainStream(second.stream);
        const finish2 = parts2.find((part) => part.type === "finish");
        expect(finish2?.finishReason).toEqual({ unified: "stop", raw: "end_turn" });
        expect(finish2?.usage?.inputTokens?.total).toBe(120);
        expect(finish2?.usage?.inputTokens?.noCache).toBe(120);
        expect(finish2?.usage?.outputTokens?.total).toBe(30);
        expect(finish2?.usage?.outputTokens?.text).toBe(20);
        expect(finish2?.usage?.outputTokens?.reasoning).toBe(10);
        expect(harness.newSessionCalls).toHaveLength(1);
        expect(harness.promptCalls[1]?.sessionId).toBe(harness.promptCalls[0]?.sessionId);
        expect(harness.interruptCalls).toEqual([]);

        const third = await model.doStream({ prompt: secondPrompt, headers: primaryHeaders(sid, "build") } as any);
        const parts3 = await drainStream(third.stream);
        const finish3 = parts3.find((part) => part.type === "finish");
        expect(finish3?.usage?.inputTokens?.total).toBe(24_100);
        expect(finish3?.usage?.inputTokens?.noCache).toBe(24_100);
        expect(finish3?.usage?.outputTokens?.total).toBeUndefined();
        expect(harness.promptCalls).toHaveLength(3);
        expect(harness.interruptCalls).toEqual([]);
    });
  });

  test("steer with item type prompt does not cancel mid-text generation on a fake in-flight turn", async () => {
    await withTempDir("agy-steer-prompt-type-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      const sid = "ses_steer_prompt_type";
        const s = (bridge as any).getOrCreateSession(sid);
        const turn = fakeTurn({ promptInFlight: true });
        s.activeTurn = turn;
        bridge.handleInboxEvent(enqueued(sid, "inbox-p1", "prompt", "steer"));
        await settleMs(5);
        expect(harness.interruptCalls).toEqual([]);
        expect(harness.order).not.toContain("notifyCancel");
        expect(turn.steerPivotFired).toBeUndefined();
        expect(turn.cancelled).toBeUndefined();
        expect(turn.cancelReason).toBeUndefined();
        expect(s.pendingSteerInboxIds?.has("inbox-p1")).toBe(true);
        expect(s.activeTurn).toBe(turn);
    });
  });

  test("steer arriving before the turn starts is consumed into the starting turn and never self-interrupts", async () => {
    await withTempDir("agy-steer-before-prompt-", async (directory) => {
      let releaseNewSession: () => void = () => {};
      let markNewSessionStarted: () => void = () => {};
      const newSessionStarted = new Promise<void>((resolve) => {
        markNewSessionStarted = resolve;
      });
      const newSessionGate = new Promise<void>((resolve) => {
        releaseNewSession = resolve;
      });
      const harness = createBridgeHarness(directory, {
        beforeNewSession: async () => {
          markNewSessionStarted();
          await newSessionGate;
        },
      });
      const { bridge } = harness;
      const sid = "ses_steer_before_prompt";
        const model = bridge.createLanguageModel("gemini-4-neon");
        const pending = model.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build") } as any);
        await newSessionStarted;
        bridge.handleInboxEvent(enqueued(sid, "inbox-early", "user", "steer"));
        await settleMs();
        expect(harness.interruptCalls).toHaveLength(0);
        releaseNewSession();
        const { stream } = await pending;
        await drainStream(stream);
        await settleMs(5);
        expect(harness.interruptCalls).toHaveLength(0);
        const s = (bridge as any).getOrCreateSession(sid);
        expect(s.pendingSteerInboxIds?.size ?? 0).toBe(0);
        expect(s.ignoredInboxIds?.has("inbox-early")).toBe(true);
    });
  });

  test("idle-admitted prompt with delayed steer enqueued after promptInFlight never self-interrupts", async () => {
    await withTempDir("agy-steer-idle-admitted-", async (directory) => {
      let markPromptStarted: () => void = () => {};
      const promptStarted = new Promise<void>((resolve) => {
        markPromptStarted = resolve;
      });
      const harness = createBridgeHarness(directory, {
        onPrompt: async ({ sessionId, handlers, registerCancel }) => {
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "working" },
          });
          markPromptStarted();
          return await new Promise((resolve) => {
            registerCancel(() => resolve({ stopReason: "cancelled" }));
          });
        },
      });
      const { bridge } = harness;
      const sid = "ses_steer_idle_admitted";
        const s = (bridge as any).getOrCreateSession(sid);
        bridge.handlePromptAdmitted({ sessionID: sid, messageID: "M2", delivery: "steer" });
        expect(s.ignoredInboxIds?.has("M2")).toBe(true);
        const model = bridge.createLanguageModel("gemini-4-neon");
        const first = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build") } as any);
        const drainFirst = drainStream(first.stream);
        await promptStarted;
        expect(s.activeTurn?.promptInFlight).toBe(true);
        bridge.handleInboxEvent(enqueued(sid, "M2", "user", "steer"));
        await settleMs();
        expect(harness.interruptCalls).toHaveLength(0);
        expect(s.pendingSteerInboxIds?.has("M2") ?? false).toBe(false);
        bridge.handleInboxEvent(inboxRemoved(sid, "M2", "session.inbox.delivered"));
        bridge.handleInboxEvent(enqueued(sid, "M2", "user", "steer"));
        await settleMs(5);
        expect(harness.interruptCalls).toHaveLength(0);
        expect(s.pendingSteerInboxIds?.has("M2") ?? false).toBe(false);
        await bridge.handleInterrupt(sid, "cleanup");
        await drainFirst;
    });
  });

  test("steer pivot Turn 1 to Turn 2 with no delivered event never self-interrupts Turn 2, and a new steer pivots Turn 2", async () => {
    await withTempDir("agy-steer-pivot-no-delivered-", async (directory) => {
      let markFirstStarted: () => void = () => {};
      let markSecondStarted: () => void = () => {};
      const firstStarted = new Promise<void>((resolve) => {
        markFirstStarted = resolve;
      });
      const secondStarted = new Promise<void>((resolve) => {
        markSecondStarted = resolve;
      });
      let releaseFirstTool: () => void = () => {};
      const firstGate = new Promise<void>((resolve) => {
        releaseFirstTool = resolve;
      });
      let releaseSecondTool: () => void = () => {};
      const secondGate = new Promise<void>((resolve) => {
        releaseSecondTool = resolve;
      });
      const harness = createBridgeHarness(directory, {
        onPrompt: async ({ callIndex, sessionId, handlers, registerCancel }) => {
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: callIndex === 1 ? "working" : "working second" },
          });
          const toolCallId = `tc_pivot_${callIndex}`;
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call",
            toolCallId,
            name: "read",
            title: "Read README.md",
            rawInput: { path: "README.md" },
          });
          const cancelled = new Promise<any>((resolve) => {
            registerCancel(() => resolve({ stopReason: "cancelled" }));
          });
          if (callIndex === 1) markFirstStarted();
          if (callIndex === 2) markSecondStarted();
          await (callIndex === 1 ? firstGate : secondGate);
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: "completed",
            rawOutput: `tool ${callIndex} done`,
          });
          return await cancelled;
        },
      });
      const { bridge } = harness;
      const sid = "ses_steer_pivot_no_delivered";
        const model = bridge.createLanguageModel("gemini-4-neon");
        const first = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build") } as any);
        const drainFirst = drainStream(first.stream);
        await firstStarted;
        const s = (bridge as any).getOrCreateSession(sid);
        const turn1 = s.activeTurn;
        bridge.handleInboxEvent(enqueued(sid, "M1", "user", "steer"));
        await settleMs(5);
        expect(harness.interruptCalls).toEqual([]);
        expect(harness.order).not.toContain("notifyCancel");
        expect(turn1?.steerPivotFired).toBeUndefined();
        expect(turn1?.cancelled).toBeUndefined();
        releaseFirstTool();
        await settleMs(10);
        expect(turn1?.steerPivotFired).toBe(true);
        expect(turn1?.cancelled).toBe(true);
        expect(turn1?.cancelReason).toBe("Steered by user");
        const parts1 = await drainFirst;
        const finish1 = parts1.find((part) => part.type === "finish");
        expect(finish1?.finishReason).toEqual({ unified: "stop", raw: "cancelled" });
        expect(parts1.filter((part) => part.type === "error")).toEqual([]);
        expect(finish1?.usage?.inputTokens?.total).toBe(0);
        expect(finish1?.usage?.outputTokens?.total).toBe(0);
        const secondPrompt = [
          userPrompt[0],
          { role: "assistant", content: [{ type: "text", text: "working" }] },
          { role: "user", content: [{ type: "text", text: "Steered prompt M1" }] },
        ];
        const second = await model.doStream({ prompt: secondPrompt, headers: primaryHeaders(sid, "build") } as any);
        const drainSecond = drainStream(second.stream);
        await secondStarted;
        await settleMs();
        expect(s.activeTurn?.promptInFlight).toBe(true);
        expect(harness.interruptCalls).toEqual([]);
        expect(s.pendingSteerInboxIds?.size ?? 0).toBe(0);
        expect(s.ignoredInboxIds?.has("M1")).toBe(true);
        const turn2 = s.activeTurn;
        const notifyCountBeforeM3 = harness.order.filter((entry) => entry === "notifyCancel").length;
        bridge.handleInboxEvent(enqueued(sid, "M3", "user", "steer"));
        await settleMs(5);
        expect(harness.interruptCalls).toEqual([]);
        expect(harness.order.filter((entry) => entry === "notifyCancel")).toHaveLength(notifyCountBeforeM3);
        expect(turn2?.steerPivotFired).toBeUndefined();
        expect(turn2?.cancelled).toBeUndefined();
        releaseSecondTool();
        await settleMs(10);
        expect(turn2?.steerPivotFired).toBe(true);
        expect(turn2?.cancelled).toBe(true);
        expect(turn2?.cancelReason).toBe("Steered by user");
        const parts2 = await drainSecond;
        expect(parts2.find((part) => part.type === "finish")?.finishReason).toEqual({ unified: "stop", raw: "cancelled" });
        expect(parts2.filter((part) => part.type === "error")).toEqual([]);
    });
  });

  test("mid-turn prompt admission with steer delivery does not cancel mid-text and delayed enqueued for the same ID is idempotent", async () => {
    await withTempDir("agy-steer-admitted-midturn-", async (directory) => {
      let markPromptStarted: () => void = () => {};
      const promptStarted = new Promise<void>((resolve) => {
        markPromptStarted = resolve;
      });
      let releasePrompt: () => void = () => {};
      const promptGate = new Promise<void>((resolve) => {
        releasePrompt = resolve;
      });
      const harness = createBridgeHarness(directory, {
        onPrompt: async ({ sessionId, handlers, registerCancel }) => {
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "working" },
          });
          registerCancel(() => {});
          markPromptStarted();
          await promptGate;
          return { stopReason: "end_turn" };
        },
      });
      const { bridge } = harness;
      const sid = "ses_steer_admitted_midturn";
        const model = bridge.createLanguageModel("gemini-4-neon");
        const first = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build") } as any);
        const drainFirst = drainStream(first.stream);
        await promptStarted;
        const s = (bridge as any).getOrCreateSession(sid);
        expect(s.activeTurn?.promptInFlight).toBe(true);
        const turn = s.activeTurn;
        bridge.handlePromptAdmitted({ sessionID: sid, messageID: "M-hook", delivery: "steer" });
        await settleMs(5);
        expect(harness.interruptCalls).toEqual([]);
        expect(harness.order).not.toContain("notifyCancel");
        expect(turn?.steerPivotFired).toBeUndefined();
        expect(turn?.cancelled).toBeUndefined();
        expect(turn?.cancelReason).toBeUndefined();
        expect(s.pendingSteerInboxIds?.has("M-hook")).toBe(true);
        expect(s.ignoredInboxIds?.has("M-hook") ?? false).toBe(false);
        bridge.handleInboxEvent(enqueued(sid, "M-hook", "user", "steer"));
        await settleMs(5);
        expect(harness.interruptCalls).toHaveLength(0);
        expect(harness.order).not.toContain("notifyCancel");
        expect(turn?.cancelled).toBeUndefined();
        expect(s.pendingSteerInboxIds?.has("M-hook")).toBe(true);
        releasePrompt();
        const parts = await drainFirst;
        expect(parts.find((part) => part.type === "finish")?.finishReason).toEqual({ unified: "stop", raw: "end_turn" });
        expect(parts.filter((part) => part.type === "error")).toEqual([]);
    });
  });

  test("steer waits for a running native tool and fires after its terminal update", async () => {
    await withTempDir("agy-steer-tool-boundary-", async (directory) => {
      let markToolStarted: () => void = () => {};
      const toolStarted = new Promise<void>((resolve) => {
        markToolStarted = resolve;
      });
      let releaseTool: () => void = () => {};
      const toolGate = new Promise<void>((resolve) => {
        releaseTool = resolve;
      });
      const harness = createBridgeHarness(directory, {
        onPrompt: async ({ sessionId, handlers }) => {
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: "tc_steer",
            name: "read",
            title: "Read README.md",
            rawInput: { path: "README.md" },
          });
          markToolStarted();
          await toolGate;
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_steer",
            status: "completed",
            rawOutput: "readme contents",
          });
          return { stopReason: "end_turn" };
        },
      });
      const { bridge } = harness;
      const sid = "ses_steer_tool_boundary";
        const model = bridge.createLanguageModel("gemini-4-neon");
        const first = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build") } as any);
        const drainFirst = drainStream(first.stream);
        await toolStarted;
        const s = (bridge as any).getOrCreateSession(sid);
        expect(s.activeTurn?.activeNativeTools.has("tc_steer")).toBe(true);
        const turn = s.activeTurn;
        bridge.handleInboxEvent(enqueued(sid, "inbox-tool-steer", "user", "steer"));
        await settleMs();
        expect(harness.interruptCalls).toHaveLength(0);
        expect(turn?.steerPivotFired).toBeUndefined();
        expect(turn?.cancelled).toBeUndefined();
        releaseTool();
        const parts = await drainFirst;
        await settleMs(5);
        expect(harness.interruptCalls).toEqual([]);
        expect(turn?.steerPivotFired).toBe(true);
        expect(turn?.cancelled).toBe(true);
        expect(turn?.cancelReason).toBe("Steered by user");
        expect(parts.some((part) => part.type === "tool-result" && part.toolCallId === "tc_steer")).toBe(true);
        expect(JSON.stringify(parts)).toContain("readme contents");
        expect(parts.some((part) => part.type === "finish" && part.finishReason?.raw === "end_turn")).toBe(true);
    });
  });

  test("steer cancelled before the running tool finishes never fires", async () => {
    await withTempDir("agy-steer-tool-cancelled-", async (directory) => {
      let markToolStarted: () => void = () => {};
      const toolStarted = new Promise<void>((resolve) => {
        markToolStarted = resolve;
      });
      let releaseTool: () => void = () => {};
      const toolGate = new Promise<void>((resolve) => {
        releaseTool = resolve;
      });
      const harness = createBridgeHarness(directory, {
        onPrompt: async ({ sessionId, handlers }) => {
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: "tc_cancelled_steer",
            name: "read",
            title: "Read README.md",
            rawInput: { path: "README.md" },
          });
          markToolStarted();
          await toolGate;
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_cancelled_steer",
            status: "completed",
            rawOutput: "readme contents",
          });
          return { stopReason: "end_turn" };
        },
      });
      const { bridge } = harness;
      const sid = "ses_steer_tool_cancelled";
        const model = bridge.createLanguageModel("gemini-4-neon");
        const first = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build") } as any);
        const drainFirst = drainStream(first.stream);
        await toolStarted;
        const turn = (bridge as any).getOrCreateSession(sid)?.activeTurn;
        bridge.handleInboxEvent(enqueued(sid, "inbox-cancelled-steer", "user", "steer"));
        await settleMs(5);
        expect(harness.interruptCalls).toHaveLength(0);
        expect(turn?.steerPivotFired).toBeUndefined();
        bridge.handleInboxEvent(inboxRemoved(sid, "inbox-cancelled-steer", "session.inbox.cancelled"));
        releaseTool();
        await drainFirst;
        await settleMs(5);
        expect(harness.interruptCalls).toHaveLength(0);
        expect(turn?.steerPivotFired).toBeUndefined();
        expect(turn?.cancelled).toBeUndefined();
    });
  });

  test("pending steer does not fire after a pending permission settles without a completed tool batch", async () => {
    await withTempDir("agy-steer-permission-settle-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      const sid = "ses_steer_permission_settle";
        let releaseAssert: () => void = () => {};
        harness.permissionControl.assertImpl = () =>
          new Promise<void>((resolve) => {
            releaseAssert = resolve;
          });
        const s = (bridge as any).getOrCreateSession(sid);
        s.cwd = directory;
        s.agent = "build";
        const turn = fakeTurn({ promptInFlight: true });
        s.activeTurn = turn;
        const pending = (bridge as any).handlePermissionRequest(s, {
          sessionId: "acp_perm_steer",
          options: [
            { optionId: "allow-once", name: "Allow", kind: "allow_once" },
            { optionId: "reject-once", name: "Deny", kind: "reject_once" },
          ],
          toolCall: { toolCallId: "tc_perm", kind: "edit", name: "edit", title: "Edit src/app.ts", rawInput: {} },
        });
        await settleMs(5);
        expect((bridge as any).pendingPermissions.size).toBe(1);
        bridge.handleInboxEvent(enqueued(sid, "inbox-perm-steer", "user", "steer"));
        await settleMs(5);
        expect(harness.interruptCalls).toHaveLength(0);
        expect(turn.cancelled).toBeUndefined();
        releaseAssert();
        const outcome = await pending;
        expect(outcome.outcome).toBe("selected");
        await settleMs(5);
        expect(harness.interruptCalls).toEqual([]);
        expect(harness.order).not.toContain("notifyCancel");
        expect(turn.steerPivotFired).toBeUndefined();
        expect(turn.cancelled).toBeUndefined();
        expect(turn.cancelReason).toBeUndefined();
        expect(turn.steerPivotPendingAfterGate).toBeFalsy();
        expect(s.pendingSteerInboxIds?.has("inbox-perm-steer")).toBe(true);
        expect(s.activeTurn).toBe(turn);
    });
  });

  test("pending steer does not fire after a pending form settles without a completed tool batch", async () => {
    await withTempDir("agy-steer-form-settle-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      const sid = "ses_steer_form_settle";
        const s = (bridge as any).getOrCreateSession(sid);
        const turn = fakeTurn({ promptInFlight: true });
        s.activeTurn = turn;
        const pending = (bridge as any).handleElicitationRequest(s, {
          sessionId: "acp_form_steer",
          mode: "form",
          message: "Pick one",
          requestedSchema: {
            type: "object",
            required: ["choice"],
            properties: { choice: { type: "string", title: "Choice", oneOf: [{ const: "a", title: "A" }] } },
          },
        });
        await settleMs(10);
        expect((bridge as any).pendingForms.size).toBe(1);
        const formID = harness.createdForms[0];
        expect(formID).toBeTruthy();
        bridge.handleInboxEvent(enqueued(sid, "inbox-form-steer", "user", "steer"));
        await settleMs(5);
        expect(harness.interruptCalls).toHaveLength(0);
        expect(turn.cancelled).toBeUndefined();
        bridge.handleFormEvent({ type: "form.replied", data: { id: formID, answer: { choice: "a" } } });
        const outcome = await pending;
        expect(outcome.action).toBe("accept");
        await settleMs(5);
        expect(harness.interruptCalls).toEqual([]);
        expect(harness.order).not.toContain("notifyCancel");
        expect(turn.steerPivotFired).toBeUndefined();
        expect(turn.cancelled).toBeUndefined();
        expect(turn.cancelReason).toBeUndefined();
        expect(turn.steerPivotPendingAfterGate).toBeFalsy();
        expect(s.pendingSteerInboxIds?.has("inbox-form-steer")).toBe(true);
        expect(s.activeTurn).toBe(turn);
    });
  });

  test("queue-to-steer promotion during parallel tools pivots once only after every active tool completes", async () => {
    await withTempDir("agy-steer-parallel-", async (directory) => {
      let markToolsStarted: () => void = () => {};
      const toolsStarted = new Promise<void>((resolve) => {
        markToolsStarted = resolve;
      });
      let markFirstDone: () => void = () => {};
      const firstDone = new Promise<void>((resolve) => {
        markFirstDone = resolve;
      });
      let releaseFirst: () => void = () => {};
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let releaseSecond: () => void = () => {};
      const secondGate = new Promise<void>((resolve) => {
        releaseSecond = resolve;
      });
      const harness = createBridgeHarness(directory, {
        onPrompt: async ({ sessionId, handlers, registerCancel }) => {
          const cancelled = new Promise<any>((resolve) => {
            registerCancel(() => resolve({ stopReason: "cancelled" }));
          });
          for (const toolCallId of ["tc_par_1", "tc_par_2"]) {
            handlers.onUpdate?.(sessionId, {
              sessionUpdate: "tool_call",
              toolCallId,
              name: "read",
              title: "Read README.md",
              rawInput: { path: "README.md" },
            });
          }
          markToolsStarted();
          await firstGate;
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_par_1",
            status: "completed",
            rawOutput: "one done",
          });
          markFirstDone();
          await secondGate;
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_par_2",
            status: "completed",
            rawOutput: "two done",
          });
          return await cancelled;
        },
      });
      const { bridge } = harness;
      const sid = "ses_steer_parallel";
        const model = bridge.createLanguageModel("gemini-4-neon");
        const first = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build") } as any);
        const drainFirst = drainStream(first.stream);
        await toolsStarted;
        const s = (bridge as any).getOrCreateSession(sid);
        const turn = s.activeTurn;
        expect(turn?.activeNativeTools.size).toBe(2);
        bridge.handleInboxEvent(enqueued(sid, "inbox-par", "user", "queue"));
        bridge.handleInboxEvent(deliveryChanged(sid, "inbox-par", "steer"));
        await settleMs(5);
        expect(s.pendingSteerInboxIds?.has("inbox-par")).toBe(true);
        expect(turn?.steerPivotFired).toBeUndefined();
        expect(turn?.cancelled).toBeUndefined();
        releaseFirst();
        await firstDone;
        await settleMs(5);
        expect(turn?.activeNativeTools.has("tc_par_1")).toBe(false);
        expect(turn?.activeNativeTools.has("tc_par_2")).toBe(true);
        expect(turn?.steerPivotFired).toBeUndefined();
        expect(turn?.cancelled).toBeUndefined();
        expect(harness.order).not.toContain("notifyCancel");
        releaseSecond();
        await settleMs(10);
        expect(turn?.steerPivotFired).toBe(true);
        expect(turn?.cancelled).toBe(true);
        expect(turn?.cancelReason).toBe("Steered by user");
        expect(harness.order.filter((entry) => entry === "notifyCancel")).toHaveLength(1);
        expect(harness.newSessionCalls).toHaveLength(1);
        const parts = await drainFirst;
        expect(parts.some((part) => part.type === "tool-result" && part.toolCallId === "tc_par_1")).toBe(true);
        expect(parts.some((part) => part.type === "tool-result" && part.toolCallId === "tc_par_2")).toBe(true);
        expect(JSON.stringify(parts)).toContain("one done");
        expect(JSON.stringify(parts)).toContain("two done");
    });
  });

  test("steer arriving during final synthesis after a completed tool batch finishes naturally with end_turn", async () => {
    await withTempDir("agy-steer-final-synthesis-", async (directory) => {
      let markFinalText: () => void = () => {};
      const finalText = new Promise<void>((resolve) => {
        markFinalText = resolve;
      });
      let releaseFinal: () => void = () => {};
      const finalGate = new Promise<void>((resolve) => {
        releaseFinal = resolve;
      });
      const harness = createBridgeHarness(directory, {
        onPrompt: async ({ sessionId, handlers, registerCancel }) => {
          registerCancel(() => {});
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: "tc_final_1",
            name: "read",
            title: "Read README.md",
            rawInput: { path: "README.md" },
          });
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_final_1",
            status: "completed",
            rawOutput: "final tool done",
          });
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "final synthesis" },
          });
          markFinalText();
          await finalGate;
          return { stopReason: "end_turn" };
        },
      });
      const { bridge } = harness;
      const sid = "ses_steer_final_synthesis";
        const model = bridge.createLanguageModel("gemini-4-neon");
        const first = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build") } as any);
        const drainFirst = drainStream(first.stream);
        await finalText;
        const s = (bridge as any).getOrCreateSession(sid);
        const turn = s.activeTurn;
        expect(turn?.activeNativeTools.size).toBe(0);
        bridge.handleInboxEvent(enqueued(sid, "inbox-final", "user", "steer"));
        await settleMs(5);
        expect(harness.order).not.toContain("notifyCancel");
        expect(turn?.steerPivotFired).toBeUndefined();
        expect(turn?.cancelled).toBeUndefined();
        releaseFinal();
        const parts = await drainFirst;
        expect(parts.some((part) => part.type === "tool-result" && part.toolCallId === "tc_final_1")).toBe(true);
        expect(parts.find((part) => part.type === "finish")?.finishReason).toEqual({ unified: "stop", raw: "end_turn" });
        expect(parts.filter((part) => part.type === "error")).toEqual([]);
        expect(turn?.cancelled).toBeUndefined();
    });
  });

  test("steer arriving during final synthesis pivots after a second tool batch completes", async () => {
    await withTempDir("agy-steer-final-second-tool-", async (directory) => {
      let markFinalText: () => void = () => {};
      const finalText = new Promise<void>((resolve) => {
        markFinalText = resolve;
      });
      let markSecondStarted: () => void = () => {};
      const secondStarted = new Promise<void>((resolve) => {
        markSecondStarted = resolve;
      });
      let releaseSecondStart: () => void = () => {};
      const secondStartGate = new Promise<void>((resolve) => {
        releaseSecondStart = resolve;
      });
      let releaseSecondDone: () => void = () => {};
      const secondDoneGate = new Promise<void>((resolve) => {
        releaseSecondDone = resolve;
      });
      const harness = createBridgeHarness(directory, {
        onPrompt: async ({ sessionId, handlers, registerCancel }) => {
          const cancelled = new Promise<any>((resolve) => {
            registerCancel(() => resolve({ stopReason: "cancelled" }));
          });
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: "tc_synth_1",
            name: "read",
            title: "Read README.md",
            rawInput: { path: "README.md" },
          });
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_synth_1",
            status: "completed",
            rawOutput: "first tool done",
          });
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "final synthesis" },
          });
          markFinalText();
          await secondStartGate;
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: "tc_synth_2",
            name: "read",
            title: "Read second.md",
            rawInput: { path: "second.md" },
          });
          markSecondStarted();
          await secondDoneGate;
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_synth_2",
            status: "completed",
            rawOutput: "second tool done",
          });
          return await cancelled;
        },
      });
      const { bridge } = harness;
      const sid = "ses_steer_final_second_tool";
        const model = bridge.createLanguageModel("gemini-4-neon");
        const first = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build") } as any);
        const drainFirst = drainStream(first.stream);
        await finalText;
        const s = (bridge as any).getOrCreateSession(sid);
        const turn = s.activeTurn;
        bridge.handleInboxEvent(enqueued(sid, "inbox-synth", "user", "steer"));
        await settleMs(5);
        expect(harness.order).not.toContain("notifyCancel");
        expect(turn?.steerPivotFired).toBeUndefined();
        expect(turn?.cancelled).toBeUndefined();
        releaseSecondStart();
        await secondStarted;
        await settleMs(5);
        expect(turn?.activeNativeTools.has("tc_synth_2")).toBe(true);
        expect(turn?.steerPivotPendingAfterGate).toBeFalsy();
        expect(turn?.steerPivotFired).toBeUndefined();
        expect(turn?.cancelled).toBeUndefined();
        releaseSecondDone();
        await settleMs(10);
        expect(turn?.steerPivotFired).toBe(true);
        expect(turn?.cancelled).toBe(true);
        expect(turn?.cancelReason).toBe("Steered by user");
        const parts = await drainFirst;
        expect(parts.some((part) => part.type === "tool-result" && part.toolCallId === "tc_synth_1")).toBe(true);
        expect(parts.some((part) => part.type === "tool-result" && part.toolCallId === "tc_synth_2")).toBe(true);
        expect(JSON.stringify(parts)).toContain("second tool done");
    });
  });

  test("steer pivots after a tool batch completes behind a pending permission and the permission settles", async () => {
    await withTempDir("agy-steer-perm-tool-gate-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      const sid = "ses_steer_perm_tool_gate";
        let releaseAssert: () => void = () => {};
        harness.permissionControl.assertImpl = () =>
          new Promise<void>((resolve) => {
            releaseAssert = resolve;
          });
        const s = (bridge as any).getOrCreateSession(sid);
        s.cwd = directory;
        s.agent = "build";
        const turn = fakeTurn({ promptInFlight: true });
        s.activeTurn = turn;
        const pending = (bridge as any).handlePermissionRequest(s, {
          sessionId: "acp_perm_tool_gate",
          options: [
            { optionId: "allow-once", name: "Allow", kind: "allow_once" },
            { optionId: "reject-once", name: "Deny", kind: "reject_once" },
          ],
          toolCall: { toolCallId: "tc_perm_gate", kind: "edit", name: "edit", title: "Edit src/app.ts", rawInput: {} },
        });
        await settleMs(5);
        expect((bridge as any).pendingPermissions.size).toBe(1);
        bridge.handleInboxEvent(enqueued(sid, "inbox-perm-gate", "user", "steer"));
        await settleMs(5);
        expect(turn.cancelled).toBeUndefined();
        (bridge as any).handleAcpUpdate(s, {
          sessionUpdate: "tool_call",
          toolCallId: "tc_gate_perm",
          name: "read",
          title: "Read README.md",
          rawInput: { path: "README.md" },
        });
        (bridge as any).handleAcpUpdate(s, {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_gate_perm",
          status: "completed",
          rawOutput: "gate tool done",
        });
        await settleMs(5);
        expect(turn.activeNativeTools.size).toBe(0);
        expect(turn.steerPivotPendingAfterGate).toBe(true);
        expect(turn.steerPivotFired).toBeUndefined();
        expect(turn.cancelled).toBeUndefined();
        expect(s.activeTurn).toBe(turn);
        releaseAssert();
        const outcome = await pending;
        expect(outcome.outcome).toBe("selected");
        await settleMs(5);
        expect(turn.steerPivotFired).toBe(true);
        expect(turn.cancelled).toBe(true);
        expect(turn.cancelReason).toBe("Steered by user");
        expect(s.activeTurn).toBeUndefined();
    });
  });

  test("steer pivots after a tool batch completes behind a pending form and the form settles", async () => {
    await withTempDir("agy-steer-form-tool-gate-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      const sid = "ses_steer_form_tool_gate";
        const s = (bridge as any).getOrCreateSession(sid);
        const turn = fakeTurn({ promptInFlight: true });
        s.activeTurn = turn;
        const pending = (bridge as any).handleElicitationRequest(s, {
          sessionId: "acp_form_tool_gate",
          mode: "form",
          message: "Pick one",
          requestedSchema: {
            type: "object",
            required: ["choice"],
            properties: { choice: { type: "string", title: "Choice", oneOf: [{ const: "a", title: "A" }] } },
          },
        });
        await settleMs(10);
        expect((bridge as any).pendingForms.size).toBe(1);
        const formID = harness.createdForms[0];
        expect(formID).toBeTruthy();
        bridge.handleInboxEvent(enqueued(sid, "inbox-form-gate", "user", "steer"));
        await settleMs(5);
        expect(turn.cancelled).toBeUndefined();
        (bridge as any).handleAcpUpdate(s, {
          sessionUpdate: "tool_call",
          toolCallId: "tc_gate_form",
          name: "read",
          title: "Read README.md",
          rawInput: { path: "README.md" },
        });
        (bridge as any).handleAcpUpdate(s, {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_gate_form",
          status: "completed",
          rawOutput: "gate tool done",
        });
        await settleMs(5);
        expect(turn.activeNativeTools.size).toBe(0);
        expect(turn.steerPivotPendingAfterGate).toBe(true);
        expect(turn.steerPivotFired).toBeUndefined();
        expect(turn.cancelled).toBeUndefined();
        expect(s.activeTurn).toBe(turn);
        bridge.handleFormEvent({ type: "form.replied", data: { id: formID, answer: { choice: "a" } } });
        const outcome = await pending;
        expect(outcome.action).toBe("accept");
        await settleMs(5);
        expect(turn.steerPivotFired).toBe(true);
        expect(turn.cancelled).toBe(true);
        expect(turn.cancelReason).toBe("Steered by user");
        expect(s.activeTurn).toBeUndefined();
    });
  });

  test("cancel-first interrupt notifies cancel synchronously before permission replies, shares one lock, and suppresses post-cancel updates except active tool completion", async () => {
    await withTempDir("agy-cancel-first-", async (directory) => {
      let markPromptStarted: () => void = () => {};
      const promptStarted = new Promise<void>((resolve) => {
        markPromptStarted = resolve;
      });
      const harness = createBridgeHarness(directory, {
        onPrompt: async ({ sessionId, handlers, registerCancel }) => {
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: "tc_active",
            name: "read",
            title: "Read README.md",
            rawInput: { path: "README.md" },
          });
          markPromptStarted();
          return await new Promise((resolve) => {
            registerCancel(() => {
              handlers.onUpdate?.(sessionId, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "POST-CANCEL TEXT" },
              });
              handlers.onUpdate?.(sessionId, {
                sessionUpdate: "agent_thought_chunk",
                content: { type: "text", text: "POST-CANCEL THOUGHT" },
              });
              handlers.onUpdate?.(sessionId, {
                sessionUpdate: "tool_call",
                toolCallId: "tc_new",
                name: "read",
                title: "Read new file",
                rawInput: { path: "new.txt" },
              });
              handlers.onUpdate?.(sessionId, {
                sessionUpdate: "tool_call_update",
                toolCallId: "tc_active",
                status: "completed",
                rawOutput: "real result",
              });
              resolve({ stopReason: "cancelled" });
            });
          });
        },
      });
      const { bridge, permissionControl } = harness;
      const sid = "ses_cancel_first";
        let releaseList: () => void = () => {};
        permissionControl.listGate = new Promise<void>((resolve) => {
          releaseList = resolve;
        });
        const model = bridge.createLanguageModel("gemini-4-neon");
        const first = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build") } as any);
        const drainFirst = drainStream(first.stream);
        await promptStarted;
        const s = (bridge as any).getOrCreateSession(sid);
        expect(s.activeTurn?.activeNativeTools.has("tc_active")).toBe(true);
        permissionControl.assertImpl = () => new Promise<void>(() => {});
        void (bridge as any).handlePermissionRequest(s, {
          sessionId: "acp_perm_interrupt",
          options: [{ optionId: "allow", kind: "allow_once" }],
          toolCall: { toolCallId: "tc_perm_interrupt", kind: "edit", name: "edit", title: "Edit a.ts" },
        });
        const ownedAcpPermissionId = [...(bridge as any).pendingPermissions.values()][0]!.acpPermissionId;
        permissionControl.listResult = [{ id: "perm-1", metadata: { acpPermissionId: ownedAcpPermissionId } }];
        harness.order.length = 0;

        const firstInterrupt = bridge.handleInterrupt(sid, "Interrupted by user");
        expect(harness.order).toEqual(["notifyCancel", "permission.list"]);
        expect(permissionControl.replyCalls).toHaveLength(0);
        const lock = s.cancelWaitLock;
        expect(lock).toBeDefined();
        const secondInterrupt = bridge.handleInterrupt(sid, "Interrupted by user");
        expect(s.cancelWaitLock).toBe(lock);

        releaseList();
        await Promise.all([firstInterrupt, secondInterrupt]);
        const parts = await drainFirst;

        expect(permissionControl.listCalls).toBe(1);
        expect(permissionControl.replyCalls).toEqual([
          { sessionID: sid, requestID: "perm-1", decision: "reject", message: "Interrupted by user" },
        ]);
        const serialized = JSON.stringify(parts);
        expect(serialized).not.toContain("POST-CANCEL TEXT");
        expect(serialized).not.toContain("POST-CANCEL THOUGHT");
        expect(parts.some((part) => part.toolCallId === "tc_new")).toBe(false);
        expect(parts.some((part) => part.type === "tool-result" && part.toolCallId === "tc_active")).toBe(true);
        expect(serialized).toContain("real result");
        expect(parts.some((part) => part.type === "finish" && part.finishReason?.raw === "cancelled")).toBe(true);
        expect(s.cancelWaitLock).toBeUndefined();
    });
  });

  test("cancelled turn drops plan, update_steps, text, thought, and new tools while allowing active tool completion", async () => {
    await withTempDir("agy-cancelled-updates-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      const sid = "ses_cancelled_updates";
        const s = (bridge as any).getOrCreateSession(sid);
        const parts: any[] = [];
        const turn = fakeTurn({
          promptInFlight: true,
          cancelled: true,
          controller: {
            enqueue: (part: any) => parts.push(part),
            close: () => {},
          },
        });
        turn.activeNativeTools.set("tc_active", {
          displayName: "read",
          isCodeMode: false,
          chunks: [],
          chunkChars: 0,
          tailChunks: [],
          tailChars: 0,
          droppedChunkChars: 0,
          startedAt: Date.now(),
        });
        s.activeTurn = turn;
        const update = (payload: any) => (bridge as any).handleAcpUpdate(s, payload);
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "POST TEXT" } });
        update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "POST THOUGHT" } });
        update({ sessionUpdate: "plan", entries: [{ title: "Post plan step", status: "pending" }] });
        update({
          sessionUpdate: "tool_call",
          toolCallId: "tc_steps",
          name: "update_steps",
          rawInput: { steps: [{ title: "Post steps", status: "pending" }] },
        });
        update({
          sessionUpdate: "tool_call",
          toolCallId: "tc_new",
          name: "read",
          title: "Read new file",
          rawInput: { path: "new.txt" },
        });
        expect(parts).toEqual([]);
        expect(turn.activeNativeTools.has("tc_new")).toBe(false);
        update({ sessionUpdate: "tool_call_update", toolCallId: "tc_active", status: "completed", rawOutput: "real result" });
        expect(turn.activeNativeTools.has("tc_active")).toBe(false);
        expect(parts.some((part) => part.type === "tool-result" && part.toolCallId === "tc_active")).toBe(true);
        expect(JSON.stringify(parts)).toContain("real result");
        expect(JSON.stringify(parts)).not.toContain("POST TEXT");
        expect(JSON.stringify(parts)).not.toContain("POST THOUGHT");
    });
  });

  test("rapid text and thought chunks coalesce into single deltas and flush in order on block switch", async () => {
    await withTempDir("agy-stream-coalesce-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      const sid = "ses_stream_coalesce";
        const s = (bridge as any).getOrCreateSession(sid);
        const parts: any[] = [];
        const turn = fakeTurn({
          promptInFlight: true,
          controller: {
            enqueue: (part: any) => parts.push(part),
            close: () => {},
          },
        });
        s.activeTurn = turn;
        const update = (payload: any) => (bridge as any).handleAcpUpdate(s, payload);
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello " } });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "world" } });
        update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "again" } });
        await new Promise((resolve) => setTimeout(resolve, 0));
        const kinds = parts.map((p) => p.type);
        expect(kinds).toEqual(["text-start", "text-delta", "text-end", "reasoning-start", "reasoning-delta", "reasoning-end", "text-start", "text-delta"]);
        expect(parts.filter((p) => p.type === "text-delta").map((p) => p.delta)).toEqual(["Hello world", "again"]);
        expect(parts.filter((p) => p.type === "reasoning-delta").map((p) => p.delta)).toEqual(["thinking"]);
    });
  });

  test("delayed steer interrupt with onlyTurn does not touch a newer active turn", async () => {
    await withTempDir("agy-delayed-steer-guard-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      const sid = "ses_delayed_steer_guard";
        const s = (bridge as any).getOrCreateSession(sid);
        const turn2 = fakeTurn({ promptInFlight: true });
        s.activeTurn = turn2;
        await bridge.handleInterrupt(sid, "Steered by user", { onlyTurn: fakeTurn({ promptInFlight: true }) as any });
        expect(turn2.cancelled).toBeUndefined();
        await bridge.handleInterrupt(sid, "Steered by user", {
          onlyTurn: fakeTurn({ promptInFlight: true, cancelled: true }) as any,
        });
        expect(turn2.cancelled).toBeUndefined();
        expect(turn2.cancelReason).toBeUndefined();
        expect(s.activeTurn).toBe(turn2);
    });
  });

  test("doStream arriving during /compact waits for sessionOpLock before prompting", async () => {
    await withTempDir("agy-compact-serialization-", async (directory) => {
      let markCompactStarted: () => void = () => {};
      const compactStarted = new Promise<void>((resolve) => {
        markCompactStarted = resolve;
      });
      let releaseCompact: () => void = () => {};
      const compactGate = new Promise<void>((resolve) => {
        releaseCompact = resolve;
      });
      const harness = createBridgeHarness(directory, {
        onPrompt: async ({ sessionId, blocks, handlers }) => {
          const text = blocks.map((block: any) => String(block?.text ?? "")).join("\n");
          if (text.includes("/compact")) {
            handlers.onUpdate?.(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "compact summary" },
            });
            markCompactStarted();
            await compactGate;
            return { stopReason: "end_turn" };
          }
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Completed" },
          });
          return { stopReason: "end_turn" };
        },
      });
      const { bridge } = harness;
      const sid = "ses_compact_serialization";
        const model = bridge.createLanguageModel("gemini-4-neon");
        const warm = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build") } as any);
        await drainStream(warm.stream);
        const s = (bridge as any).getOrCreateSession(sid);
        s.availableCommands = new Set(["compact"]);

        const compactPromise = bridge.compactSession(sid);
        await compactStarted;
        expect(s.sessionOpLock).toBeDefined();
        expect(harness.promptCalls).toHaveLength(2);

        let secondResolved = false;
        const secondPrompt = [
          userPrompt[0],
          { role: "assistant", content: [{ type: "text", text: "Completed" }] },
          { role: "user", content: [{ type: "text", text: "After compact" }] },
        ];
        const secondPromise = model
          .doStream({ prompt: secondPrompt, headers: primaryHeaders(sid, "build") } as any)
          .then((result) => {
            secondResolved = true;
            return result;
          });
        await settleMs(30);
        expect(secondResolved).toBe(false);
        expect(harness.promptCalls).toHaveLength(2);

        releaseCompact();
        const compactResult = await compactPromise;
        expect(compactResult.compacted).toBe(true);
        const second = await secondPromise;
        await drainStream(second.stream);
        expect(harness.promptCalls).toHaveLength(3);
        expect(harness.promptCalls[2]?.sessionId).toBe(harness.promptCalls[0]?.sessionId);
        const thirdText = harness.promptCalls[2]?.blocks.map((block: any) => String(block?.text ?? "")).join("\n") ?? "";
        expect(thirdText).not.toContain("/compact");
        expect(s.sessionOpLock).toBeUndefined();
    });
  });
});

describe("session reset permission-wait storage lifecycle", () => {
  test("deleteSession clears permission waits immediately while reset without clearTitle preserves them", async () => {
    await withTempDir("agy-permwait-lifecycle-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge, storage } = harness;
      const permWaitKey = (sessionID: string) => `opencode-agy-client:permission-waits:${sessionID}`;
        storage.data.set(permWaitKey("ses_keep"), [{ waitedMs: 5_000 }]);
        await bridge.resetSession("ses_keep", { reason: "Refreshed by /agy-refresh" });
        expect(storage.data.has(permWaitKey("ses_keep"))).toBe(true);

        storage.data.set(permWaitKey("ses_drop"), [{ waitedMs: 5_000 }]);
        await bridge.deleteSession("ses_drop");
        expect(storage.data.has(permWaitKey("ses_drop"))).toBe(false);
    });
  });
});

describe("agy-client subagent isolation, reload deduplication, and uncapped concurrency", () => {
  test("child agy-client session omits subagents and worktrees, sets child session reason, and read-only child omits forwarded MCP without clearing root list", async () => {
    await withTempDir("agy-child-bridge-isolation-", async (directory) => {
      const storage = createStorage();
      const mcpSnapshots = new Map<string, string[]>();
      let currentSessionId = "";
      const createProc = () => {
        let onUpdate: ((sid: string, u: any) => void) | undefined;
        return makeFakeAcpProc({
          newSession: async () => ({ sessionId: `acp-${currentSessionId}`, models: { currentModelId: "gemini-4-neon" } }),
          resumeSession: async (id: string) => ({ sessionId: id, models: { currentModelId: "gemini-4-neon" } }),
          prompt: async (sid: string) => {
            onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
            return { stopReason: "end_turn" };
          },
          rebindHandlers: () => {}
        });
      };

      const sessionsById = new Map<string, any>([
        ["ses_root", { id: "ses_root", location: { directory } }],
        ["ses_child_ro", { id: "ses_child_ro", parentID: "ses_root", metadata: { opencodeAgyClientSubagent: { parentSessionID: "ses_root", agent: "explore" } }, location: { directory } }],
        ["ses_child_rw", { id: "ses_child_rw", parentID: "ses_root", location: { directory } }],
      ]);
      const fakeBroker: any = {
        isEnabled: true,
        hasActiveRuns: () => false,
        isChildSession: (sid: string) => sid === "ses_child_ro" || sid === "ses_child_rw",
        isReadOnlyChildSession: (sid: string) => sid === "ses_child_ro",
        buildMcpServer: async () => ({ type: "http", name: "opencode-subagent", url: "http://127.0.0.1:1/subagent", headers: [] }),
        getStatusInfo: () => ({ state: "ready", serverName: "opencode-subagent", activeRuns: 0, maxOutputBytes: 32_768, modelResolution: "override > agent.model > OpenCode default (non-orchestrator)" }),
        revokeSession: async () => {},
      };
      const bridge = trackBridge(new AgySessionBridge(
        {
          location: { directory, project: { id: "proj_child_iso" } },
          storage,
          permission: { assert: async () => {} },
          provider: { reload: async () => {} },
          session: { get: async ({ sessionID }: any) => sessionsById.get(sessionID), context: async () => [] },
          skill: { list: async () => ({ location: { directory }, data: [] }) },
        } as any,
        directory,
        {
          codeMode: { enabled: false },
          skills: false,
          worktrees: true,
          disableHandover: true,
          subagentBroker: fakeBroker,
          getOpenCodeMcpServers: () => [["forwarded", { type: "remote", url: "https://mcp.example.com/rpc" }]] as ReadonlyArray<readonly [string, any]>,
          mcpForward: { enabled: true, allow: ["forwarded"] },
          createProc: ((opts: any) => {
            const p = createProc();
            const rawPrompt = p.prompt;
            const origInit = p.initialize;
            p.initialize = async () => origInit();
            const sidMatch = opts?.env?.OPENCODE_SESSION_ID || currentSessionId;
            mcpSnapshots.set(sidMatch, (opts?.mcpServers ?? []).map((s: any) => s.name));
            p.setMcpServers = (servers: ReadonlyArray<any>) => {
              mcpSnapshots.set(sidMatch, servers.map((s: any) => s.name));
            };
            p.prompt = async (sid: string) => {
              opts?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
              return { stopReason: "end_turn" };
            };
            void rawPrompt;
            return p;
          }) as any,
        },
      ));
      (bridge as any).worktreesEnabled = true;
      (bridge as any).worktreeBridgeHost = {
        isEnabled: true,
        buildMcpServer: async () => ({ type: "http", name: "opencode-worktree", url: "http://127.0.0.1:1/worktree", headers: [] }),
        revokeSession: async () => {},
        getAvailableToolNames: () => ["worktree_list"],
        getStatusInfo: () => ({ enabled: true, tools: ["worktree_list"], activeSessions: 1 }),
        dispose: async () => {},
      };

        const model = bridge.createLanguageModel("gemini-4-neon");
        const prompt = [{ role: "user", content: [{ type: "text", text: "hi" }] }];
        for (const sid of ["ses_root", "ses_child_ro", "ses_child_rw"]) {
          currentSessionId = sid;
          const { stream } = await model.doStream({ prompt, headers: { "x-opencode-request-kind": "primary", "x-opencode-session-id": sid, "x-opencode-agent": "build" } } as any);
          await drainStream(stream);
        }

        expect(mcpSnapshots.get("ses_root")).toEqual(["opencode-worktree", "opencode-subagent", "forwarded"]);
        expect(mcpSnapshots.get("ses_child_ro")).toEqual([]);
        expect(mcpSnapshots.get("ses_child_rw")).toEqual(["forwarded"]);

        expect(bridge.getStatusSnapshot("ses_child_ro").session?.subagentsOmittedReason).toBe("child session");
        expect(bridge.getStatusSnapshot("ses_child_ro").bridges.forwardedMcp).toEqual(["forwarded"]);
        expect(bridge.getStatusSnapshot("ses_root").bridges.forwardedMcp).toEqual(["forwarded"]);
        expect(await bridge.retireIdleChildSession("ses_child_ro", 0)).toBe(true);
        expect(bridge.getStatusSnapshot("ses_child_ro").session?.subagentsOmittedReason).toBe("child session");
    });
  });

  test("persistInterruptedTurns and resumeInterruptedTurns skip broker-owned child sessions", async () => {
    await withTempDir("agy-child-no-double-resume-", async (directory) => {
      const storage = createStorage();
      const syntheticCalls: string[] = [];
      const sessionsById = new Map<string, any>([
        ["ses_root", { id: "ses_root", model: { providerID: "agy-client", id: "gemini-4-neon" }, location: { directory } }],
        ["ses_child_broker", { id: "ses_child_broker", parentID: "ses_root", model: { providerID: "agy-client", id: "gemini-4-neon" }, metadata: { opencodeAgyClientSubagent: { parentSessionID: "ses_root", agent: "explore" } }, location: { directory } }],
      ]);
      const fakeBroker: any = {
        isEnabled: true,
        isChildSession: (sid: string) => sid === "ses_child_broker",
        revokeSession: async () => {},
      };
      const bridge = trackBridge(new AgySessionBridge(
        {
          location: { directory, project: { id: "proj_double_resume" } },
          storage,
          session: {
            get: async ({ sessionID }: any) => sessionsById.get(sessionID),
            synthetic: async ({ sessionID }: any) => { syntheticCalls.push(sessionID); },
            wait: async () => {},
            context: async () => [],
          },
        } as any,
        directory,
        { disableHandover: true, codeMode: { enabled: false }, skills: false, worktrees: false, subagentBroker: fakeBroker },
      ));

        const rootSess = (bridge as any).getOrCreateSession("ses_root");
        rootSess.activeTurn = { modelID: "gemini-4-neon", partSeq: 0, activeNativeTools: new Map(), emittedStepCallIds: new Set(), pendingStepCallIds: new Set(), resolvedQuestionsByCallId: new Map(), resolvedQuestionQueue: [], hasStreamedContent: false };
        const childSess = (bridge as any).getOrCreateSession("ses_child_broker");
        childSess.activeTurn = { modelID: "gemini-4-neon", partSeq: 0, activeNativeTools: new Map(), emittedStepCallIds: new Set(), pendingStepCallIds: new Set(), resolvedQuestionsByCallId: new Map(), resolvedQuestionQueue: [], hasStreamedContent: false };

        await bridge.persistInterruptedTurns({ reason: "reload" });
        const key = (bridge as any).interruptedTurnsStorageKey();
        const stored = await storage.get(key) as { sessions?: string[] };
        expect(stored.sessions).toEqual(["ses_root"]);

        // Also seed a broker child ID directly to verify resumeInterruptedTurnsFrom drops it too.
        await storage.set(key, { savedAt: Date.now(), reason: "reload", sessions: ["ses_root", "ses_child_broker"] });
        await bridge.disposeAll({ allowHandover: false });

        const bridge2 = trackBridge(new AgySessionBridge(
          {
            location: { directory, project: { id: "proj_double_resume" } },
            storage,
            session: {
              get: async ({ sessionID }: any) => sessionsById.get(sessionID),
              synthetic: async ({ sessionID }: any) => { syntheticCalls.push(sessionID); },
              wait: async () => {},
              context: async () => [],
            },
          } as any,
          directory,
          { disableHandover: true, codeMode: { enabled: false }, skills: false, worktrees: false, subagentBroker: fakeBroker },
        ));
          await bridge2.resumeInterruptedTurns({ settleTimeoutMs: 50, retryDelaysMs: [], jitterMaxMs: 0 });
          expect(syntheticCalls).toEqual(["ses_root"]);
    });
  });

  test("4 parallel agy-client turns execute concurrently with no 3-turn cap and accurate activeTurns", async () => {
    await withTempDir("agy-uncapped-concurrency-", async (directory) => {
      let inFlight = 0;
      let maxInFlight = 0;
      let markFourStarted = () => {};
      const fourStarted = new Promise<void>((resolve) => {
        markFourStarted = resolve;
      });
      let releaseAll = () => {};
      const gate = new Promise<void>((resolve) => {
        releaseAll = resolve;
      });
      const harness = createBridgeHarness(directory, {
        onPrompt: async ({ sessionId, handlers }) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          if (inFlight === 4) markFourStarted();
          await gate;
          inFlight -= 1;
          handlers.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } });
          return { stopReason: "end_turn" };
        },
      });
      const { bridge } = harness;
      try {
        const model = bridge.createLanguageModel("gemini-4-neon");
        const prompt = [{ role: "user", content: [{ type: "text", text: "parallel" }] }];
        const runs = [1, 2, 3, 4].map(async (n) => {
          return streamTurn(model, `ses_par_${n}`, { prompt });
        });
        await fourStarted;
        expect(maxInFlight).toBe(4);
        expect(bridge.getStatusSnapshot().sessions.activeTurns).toBe(4);
        releaseAll();
        const finishes = await Promise.all(runs);
        for (const chunks of finishes) {
          expect(chunks.find((part: any) => part?.type === "finish")?.finishReason).toEqual({ unified: "stop", raw: "end_turn" });
        }
        expect(bridge.getStatusSnapshot().sessions.activeTurns).toBe(0);
      } finally {
        releaseAll();
      }
    });
  });

const trackedBridge = (ctx: any, directory: string, options: any) =>
  trackBridge(new AgySessionBridge(ctx, directory, options));

const minimalTrackedBridge = (
  directory: string,
  storage: any = createStorage(),
  options: Record<string, unknown> = {},
  ctxOverrides: Record<string, unknown> = {},
) =>
  trackedBridge(
    {
      location: { directory, project: { id: "proj_test" } },
      storage,
      permission: { assert: async () => {} },
      provider: { reload: async () => {} },
      session: { get: async () => ({ location: { directory } }), context: async () => [] },
      ...ctxOverrides,
    },
    directory,
    { codeMode: { enabled: false }, skills: false, worktrees: false, disableHandover: true, ...options },
  );

  describe("session bridge performance optimizations (Options 4-7)", () => {
    test("cold-start overlaps proc.initialize() with buildMcpServers(), applies setMcpServers() before newSession, and disposes proc on prep error", async () => {
      await withTempDir("agy-perf-cold-overlap-", async (directory) => {
        const events: string[] = [];
        let releaseInit!: () => void;
        let initStarted!: () => void;
        const initGate = new Promise<void>((r) => { releaseInit = r; });
        const initStartedPromise = new Promise<void>((r) => { initStarted = r; });
        let prepStartedWhileInitInFlight = false;
        let initInFlight = false;
        const setMcpCalls: ReadonlyArray<any>[] = [];
        let newSessionMcpSnapshot: ReadonlyArray<any> | undefined;
        let disposedCount = 0;

        const makeBridge = () => trackedBridge(
          {
            location: { directory, project: { id: "proj_perf" } },
            storage: createStorage(),
            permission: { assert: async () => {} },
            provider: { reload: async () => {} },
            session: { get: async () => ({ location: { directory } }), context: async () => [] },
            skill: { list: async () => ({ location: { directory }, data: [] }) },
          } as any,
          directory,
          {
            codeMode: { enabled: false },
            skills: false,
            worktrees: true,
            disableHandover: true,
            createProc: ((opts: any) => {
              let currentServers: ReadonlyArray<any> = opts?.mcpServers ?? [];
              const handlers = { onUpdate: opts?.onUpdate, onExit: opts?.onExit };
              const proc: any = makeFakeAcpProc({
                agentVersion: "1.5.31",
                supportsAudio: () => true,
                setMcpServers: (servers: ReadonlyArray<any>) => {
                  currentServers = servers;
                  setMcpCalls.push(servers);
                  events.push("setMcpServers");
                },
                initialize: async () => {
                  events.push("init:start");
                  initInFlight = true;
                  initStarted();
                  await initGate;
                  initInFlight = false;
                  events.push("init:end");
                  return { agentInfo: { version: "1.5.31" } };
                },
                newSession: async () => {
                  newSessionMcpSnapshot = currentServers;
                  events.push("newSession");
                  return { sessionId: "acp-overlap-1", models: { currentModelId: "gemini-4-neon" } };
                },
                resumeSession: async () => ({ sessionId: "acp-overlap-1" }),
                forkSession: async () => ({ sessionId: "acp-overlap-1" }),
                prompt: async (sid: string) => {
                  handlers.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
                  return { stopReason: "end_turn" };
                },
                rebindHandlers: (next: any) => Object.assign(handlers, next),
                dispose: async () => {
                  if (proc.isClosed) return;
                  proc.isClosed = true;
                  disposedCount += 1;
                  handlers.onExit?.(0, null, "");
                }
              });
              return proc;
            }) as any,
          },
        );

        const bridge = makeBridge();
        (bridge as any).worktreesEnabled = true;
        (bridge as any).worktreeBridgeHost = {
          isEnabled: true,
          buildMcpServer: async () => {
            await initStartedPromise;
            prepStartedWhileInitInFlight = initInFlight;
            events.push("buildMcpServer");
            releaseInit();
            return { type: "http", name: "opencode-worktree", url: "http://127.0.0.1:1/wt", headers: [] };
          },
          revokeSession: async () => {},
          getAvailableToolNames: () => ["worktree_list"],
          getStatusInfo: () => ({ enabled: true, tools: ["worktree_list"], activeSessions: 1 }),
          dispose: async () => {},
        };

          const model = bridge.createLanguageModel("gemini-4-neon");
          const { stream } = await model.doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
            headers: primaryHeaders("ses_overlap_ok", "build"),
          } as any);
          await drainStream(stream);
          expect(prepStartedWhileInitInFlight).toBe(true);
          expect(setMcpCalls.length).toBe(1);
          expect(newSessionMcpSnapshot?.map((s: any) => s.name)).toContain("opencode-worktree");
          expect(events.indexOf("setMcpServers")).toBeLessThan(events.indexOf("newSession"));

        // Verify speculative proc is disposed when prep fails.
        disposedCount = 0;
        const failingBridge = makeBridge();
        (failingBridge as any).buildMcpServers = async () => {
          throw new Error("prep boom");
        };
          const failingModel = failingBridge.createLanguageModel("gemini-4-neon");
          await expect(failingModel.doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
            headers: primaryHeaders("ses_overlap_fail", "build"),
          } as any)).rejects.toThrow("prep boom");
          expect(disposedCount).toBe(1);
      });
    });

    test("resolveAuth caches resolved credentials until invalidateAuthCache() or bypassCache", async () => {
      await withTempDir("agy-perf-auth-cache-", async (directory) => {
        let activeCalls = 0;
        let activeConn: any = { id: "conn_1", label: "First" };
        let resolvedCred: any = { type: "external", methodID: "oauth-personal" };
        const bridge = minimalTrackedBridge(directory, createStorage(), {}, {
          integration: { connection: { active: async () => { activeCalls += 1; return activeConn; }, resolve: async () => ({ credential: resolvedCred }) } },
        });
          const first = await bridge.resolveAuth();
          const second = await bridge.resolveAuth();
          expect(activeCalls).toBe(1);
          expect(second.identity).toBe(first.identity);

          activeConn = { id: "conn_2", label: "Second" };
          resolvedCred = { type: "external", methodID: "agent-platform" };
          const stillCached = await bridge.resolveAuth();
          expect(activeCalls).toBe(1);
          expect(stillCached.method).toBe("oauth-personal");

          const bypassed = await bridge.resolveAuth({ bypassCache: true });
          expect(activeCalls).toBe(2);
          expect(bypassed.method).toBe("agent-platform");

          activeConn = { id: "conn_3", label: "Third" };
          resolvedCred = { type: "key", key: "test-key-123" };
          bridge.invalidateAuthCache();
          const afterInvalidate = await bridge.resolveAuth();
          expect(activeCalls).toBe(3);
          expect(afterInvalidate.method).toBe("gemini-api-key");
      });
    });

    test("inspectExternalHistory skips ctx.session.context on live turns with no trailing external assistant turn", async () => {
      await withTempDir("agy-perf-ext-history-", async (directory) => {
        let contextCalls = 0;
        const bridge = minimalTrackedBridge(directory, createStorage(), {}, {
          session: {
            get: async () => ({ location: { directory } }),
            context: async () => {
              contextCalls += 1;
              return [
                { type: "assistant", model: { providerID: "other-provider" }, content: [{ type: "text", text: "ext" }] },
                { type: "assistant", native: { "agy-client": { acp: true } }, content: [{ type: "text", text: "acp" }] },
              ];
            },
          },
        });
          const promptNoTrailingExt = [
            { role: "user", content: [{ type: "text", text: "q1" }] },
            { role: "assistant", content: [{ type: "text", text: "ext reply" }] },
            { role: "user", content: [{ type: "text", text: "q2" }] },
            { role: "assistant", providerMetadata: { "agy-client": { acp: true } }, content: [{ type: "text", text: "acp reply" }] },
            { role: "user", content: [{ type: "text", text: "q3" }] },
          ];
          const liveSkip = await (bridge as any).inspectExternalHistory("ses_h1", promptNoTrailingExt, "live");
          expect(liveSkip).toEqual({ hasExternalHistory: false, trailingExternalAssistantCount: 0 });
          expect(contextCalls).toBe(0);

          const resumedCheck = await (bridge as any).inspectExternalHistory("ses_h1", promptNoTrailingExt, "resumed");
          expect(resumedCheck.hasExternalHistory).toBe(true);
          expect(contextCalls).toBe(1);

          const promptWithTrailingExt = [
            { role: "user", content: [{ type: "text", text: "q1" }] },
            { role: "assistant", providerMetadata: { "agy-client": { acp: true } }, content: [{ type: "text", text: "acp reply" }] },
            { role: "user", content: [{ type: "text", text: "q2" }] },
            { role: "assistant", content: [{ type: "text", text: "new ext reply" }] },
            { role: "user", content: [{ type: "text", text: "q3" }] },
          ];
          await (bridge as any).inspectExternalHistory("ses_h1", promptWithTrailingExt, "live");
          expect(contextCalls).toBe(2);
      });
    });

    test("sweepOrphanStorageKeys performs a single prefix scan pass and deletes orphan keys", async () => {
      await withTempDir("agy-perf-orphan-scan-", async (directory) => {
        const kv = new Map<string, unknown>([
          ["opencode-agy-client:session:ses_orphan", "acp-old"],
          ["opencode-agy-client:title:ses_orphan", "Old Title"],
          ["opencode-agy-client:session:ses_live", "acp-live"],
        ]);
        const scanPrefixes: string[] = [];
        const bridge = minimalTrackedBridge(directory, {
          get: async (k: string) => kv.get(k),
          set: async (k: string, v: unknown) => { kv.set(k, v); },
          remove: async (k: string) => { kv.delete(k); },
          scan: async ({ prefix }: { prefix: string }) => {
            scanPrefixes.push(prefix);
            return { entries: [...kv.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) };
          },
        }, {}, {
          session: {
            get: async ({ sessionID }: { sessionID: string }) => (sessionID === "ses_live" ? { id: sessionID } : undefined),
            context: async () => [],
          },
        });
          await bridge.sweepOrphanStorageKeys();
          expect(scanPrefixes).toEqual(["opencode-agy-client:"]);
          expect(kv.has("opencode-agy-client:session:ses_orphan")).toBe(false);
          expect(kv.has("opencode-agy-client:title:ses_orphan")).toBe(false);
          expect(kv.has("opencode-agy-client:session:ses_live")).toBe(true);
      });
    });

    test("session/resume reuses prepRes instruction hashes and computes session instructions once per cold/resume turn", async () => {
      await withTempDir("agy-perf-resume-prep-", async (directory) => {
        const kv = new Map<string, unknown>([
          ["opencode-agy-client:session:ses_res", "acp-prev"],
          ["opencode-agy-client:instructions:ses_res", "full-hash"],
          ["opencode-agy-client:instructions-base:ses_res", "base-hash"],
          ["opencode-agy-client:instructions-bridge:ses_res", "bridge-hash"],
          ["opencode-agy-client:instructions-base-chunks:ses_res", ["chunk-1"]],
          ["opencode-agy-client:agent:ses_res", "build"],
          ["opencode-agy-client:date:ses_res", "2026-12-19"],
        ]);
        const getCounts = new Map<string, number>();
        const bridge = minimalTrackedBridge(directory, {
          get: async (k: string) => {
            getCounts.set(k, (getCounts.get(k) ?? 0) + 1);
            return kv.get(k);
          },
          set: async (k: string, v: unknown) => { kv.set(k, v); },
          remove: async (k: string) => { kv.delete(k); },
        }, {
          createProc: (opts: any) => (makeFakeAcpProc({
            supportsSystemPromptAppend: () => true,
            resumeSession: async (id: string) => ({ sessionId: id, models: { currentModelId: "gemini-4-neon" } }),
            newSession: async () => ({ sessionId: "acp-new", models: { currentModelId: "gemini-4-neon" } }),
            prompt: async (sid: string) => {
              opts.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
              return { stopReason: "end_turn" };
            },
            rebindHandlers: () => {}
          })),
        }, {
          session: {
            get: async () => ({ id: "ses_res", location: { directory }, agent: "build" }),
            context: async () => [],
          },
        });
        const origCompute = (bridge as any).computeSessionInstructions.bind(bridge);
        let computeCalls = 0;
        (bridge as any).computeSessionInstructions = async (...args: any[]) => {
          computeCalls += 1;
          return origCompute(...args);
        };
          const model = bridge.createLanguageModel("gemini-4-neon");
          const result = await model.doGenerate({
            headers: { "x-opencode-request-kind": "primary", "x-opencode-session-id": "ses_res", "x-opencode-agent": "build" },
            prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
            providerOptions: { "agy-client": { agent: "build", instructions: "Project note" } },
          } as any);
          expect(result.content).toEqual([{ type: "text", text: "ok" }]);
          expect(computeCalls).toBe(1);
          expect(getCounts.get("opencode-agy-client:instructions:ses_res")).toBe(1);
          expect(getCounts.get("opencode-agy-client:instructions-base:ses_res")).toBe(1);
          expect(getCounts.get("opencode-agy-client:instructions-bridge:ses_res")).toBe(1);
          expect(getCounts.get("opencode-agy-client:instructions-base-chunks:ses_res")).toBe(1);
          expect(getCounts.get("opencode-agy-client:agent:ses_res")).toBe(1);
          expect(getCounts.get("opencode-agy-client:date:ses_res")).toBe(1);
      });
    });

    test("updateCatalogFromSessionData skips redundant syncCatalogToStorage calls when raw source is unchanged within TTL", async () => {
      await withTempDir("agy-perf-catalog-sig-", async (directory) => {
        const storage = createStorage();
        const bridge = minimalTrackedBridge(directory, storage);
        let syncCalls = 0;
        const origSync = (bridge as any).syncCatalogToStorage.bind(bridge);
        (bridge as any).syncCatalogToStorage = (...args: any[]) => {
          syncCalls += 1;
          return origSync(...args);
        };
          const sample = {
            models: { availableModels: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }], currentModelId: "gemini-4-neon" },
            configOptions: [{ id: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] }],
          };
          (bridge as any).updateCatalogFromSessionData(sample);
          await (bridge as any).catalogWriteChain;
          expect(syncCalls).toBe(1);

          (bridge as any).updateCatalogFromSessionData(sample);
          await (bridge as any).catalogWriteChain;
          expect(syncCalls).toBe(1);

          (bridge as any).updateCatalogFromSessionData({
            ...sample,
            models: { availableModels: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }, { modelId: "gemini-4-carbon", name: "Gemini 4 Carbon" }], currentModelId: "gemini-4-neon" },
          });
          await (bridge as any).catalogWriteChain;
          expect(syncCalls).toBe(2);
      });
    });
  });
});

const trackedBridge = (ctx: any, directory: string, options: any) =>
  trackBridge(new AgySessionBridge(ctx, directory, options));

const minimalTrackedBridge = (
  directory: string,
  storage: any = createStorage(),
  options: Record<string, unknown> = {},
  ctxOverrides: Record<string, unknown> = {},
) =>
  trackedBridge(
    {
      location: { directory, project: { id: "proj_test" } },
      storage,
      permission: { assert: async () => {} },
      provider: { reload: async () => {} },
      session: { get: async () => ({ location: { directory } }), context: async () => [] },
      ...ctxOverrides,
    },
    directory,
    { codeMode: { enabled: false }, skills: false, worktrees: false, disableHandover: true, ...options },
  );

describe("core turn trim consistency", () => {
  test("bounds string tool-result scrubbing input beyond 64 KB + 32 KB while preserving the 64 KB cap", async () => {
    await withTempDir("agy-core-trim-scrub-", async (directory) => {
      const secret = `ghp_${"A".repeat(20)}`;
      const rawOutput = `${secret} ${"x".repeat(120_000)}`;
      expect(rawOutput.length).toBeGreaterThan(TOOL_OUTPUT_MAX_CHARS + 32_768);
      const harness = createBridgeHarness(directory, {
        onPrompt: async ({ sessionId, handlers }) => {
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: "tc_huge",
            name: "read",
            title: "Read huge",
            rawInput: { path: "huge.txt" },
          });
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_huge",
            status: "completed",
            rawOutput,
          });
          return { stopReason: "end_turn" };
        },
      });
      const { bridge } = harness;
      const sid = "ses_core_trim_scrub";
        const model = bridge.createLanguageModel("gemini-4-neon");
        const { stream } = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build") } as any);
        const parts = await drainStream(stream);
        const toolResult = parts.find((part) => part.type === "tool-result" && part.toolCallId === "tc_huge");
        expect(toolResult).toBeDefined();
        const outText = typeof toolResult.result === "string" ? toolResult.result : toolResult.result?.value;
        expect(typeof outText).toBe("string");
        expect(outText).not.toContain(secret);
        expect(outText).toContain("[REDACTED]");
        expect(outText.length).toBe(TOOL_OUTPUT_MAX_CHARS);
        expect(outText).toMatch(/\n\.\.\.\[truncated \d+ chars by agy-client at 65536 chars\]\.\.\.\n/);
    });
  });

  test("bounds structured tool-result scrubbing beyond 64 KB + 32 KB and redacts secrets in the retained prefix", async () => {
    await withTempDir("agy-core-trim-scrub-structured-", async (directory) => {
      const secret = `ghp_${"A".repeat(20)}`;
      const rawOutput = { note: secret, blob: "x".repeat(120_000) };
      expect(JSON.stringify(rawOutput).length).toBeGreaterThan(TOOL_OUTPUT_MAX_CHARS + 32_768);
      const harness = createBridgeHarness(directory, {
        onPrompt: async ({ sessionId, handlers }) => {
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: "tc_huge_structured",
            name: "read",
            title: "Read huge structured",
            rawInput: { path: "huge.json" },
          });
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_huge_structured",
            status: "completed",
            rawOutput,
          });
          return { stopReason: "end_turn" };
        },
      });
      const { bridge } = harness;
      const sid = "ses_core_trim_scrub_structured";
        const model = bridge.createLanguageModel("gemini-4-neon");
        const { stream } = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build") } as any);
        const parts = await drainStream(stream);
        const toolResult = parts.find((part) => part.type === "tool-result" && part.toolCallId === "tc_huge_structured");
        expect(toolResult).toBeDefined();
        const outText = typeof toolResult.result === "string" ? toolResult.result : toolResult.result?.value;
        expect(typeof outText).toBe("string");
        expect(outText).not.toContain(secret);
        expect(outText).toContain("[REDACTED]");
        expect(outText.length).toBe(TOOL_OUTPUT_MAX_CHARS);
        expect(outText).toMatch(/\n\.\.\.\[truncated \d+ chars by agy-client at 65536 chars\]\.\.\.\n/);
    });
  });

  test("redacts secrets in small structured tool results and parses the scrubbed JSON back to an object", async () => {
    await withTempDir("agy-core-trim-scrub-small-structured-", async (directory) => {
      const secret = `ghp_${"B".repeat(20)}`;
      const rawOutput = { note: `token ${secret}`, count: 42, nested: { ok: true } };
      const harness = createBridgeHarness(directory, {
        onPrompt: async ({ sessionId, handlers }) => {
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: "tc_small_structured",
            name: "read",
            title: "Read small structured",
            rawInput: { path: "small.json" },
          });
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_small_structured",
            status: "completed",
            rawOutput,
          });
          return { stopReason: "end_turn" };
        },
      });
      const { bridge } = harness;
      const sid = "ses_core_trim_scrub_small_structured";
        const model = bridge.createLanguageModel("gemini-4-neon");
        const { stream } = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build") } as any);
        const parts = await drainStream(stream);
        const toolResult = parts.find((part) => part.type === "tool-result" && part.toolCallId === "tc_small_structured");
        expect(toolResult).toBeDefined();
        const result = typeof toolResult.result === "string" ? toolResult.result : toolResult.result?.value ?? toolResult.result;
        expect(typeof result).toBe("object");
        expect(result).not.toBeNull();
        expect(JSON.stringify(result)).not.toContain(secret);
        expect(result.note).toBe("token [REDACTED]");
        expect(result.count).toBe(42);
        expect(result.nested).toEqual({ ok: true });
    });
  });

  test("preserves structured non-Code-Mode tool results containing JSON-escaped secrets", async () => {
    await withTempDir("agy-core-trim-scrub-escaped-", async (directory) => {
      const tokenSecret = `ghp_${"C".repeat(36)}`;
      const apiSecret = ["placeholder", "api", "value", "123"].join("_");
      const rawOutput = {
        snippet: `const token = "${tokenSecret}";\n`,
        config: `api_key="${apiSecret}"`,
        ok: true,
      };
      const harness = createBridgeHarness(directory, {
        onPrompt: async ({ sessionId, handlers }) => {
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: "tc_escaped_structured",
            name: "read",
            title: "Read escaped structured",
            rawInput: { path: "escaped.json" },
          });
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_escaped_structured",
            status: "completed",
            rawOutput,
          });
          return { stopReason: "end_turn" };
        },
      });
      const { bridge } = harness;
      const sid = "ses_core_trim_scrub_escaped";
        const model = bridge.createLanguageModel("gemini-4-neon");
        const { stream } = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build") } as any);
        const parts = await drainStream(stream);
        const toolResult = parts.find((part) => part.type === "tool-result" && part.toolCallId === "tc_escaped_structured");
        expect(toolResult).toBeDefined();
        const result = typeof toolResult.result === "string" ? toolResult.result : toolResult.result?.value ?? toolResult.result;
        expect(typeof result).toBe("object");
        expect(result).not.toBeNull();
        expect(result.snippet).toBe("const token=[REDACTED];\n");
        expect(result.config).toBe("api_key=[REDACTED]");
        expect(result.ok).toBe(true);
        const serialized = JSON.stringify(result);
        expect(serialized).not.toContain(tokenSecret);
        expect(serialized).not.toContain(apiSecret);
    });
  });

  test("reuses resolvedOpenCodeSkills when signature and generation match, and clears on change or invalidation", async () => {
    await withTempDir("agy-core-trim-skills-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      const sid = "ses_core_trim_skills";
      writeSkill(directory, "reuse-skill");
        (bridge as any).skillBridgeHost = undefined;
        const host = (bridge as any).ensureSkillBridgeHost();
        const getSessionSkills = (host as any).getSessionSkills as (sessionID: string, cwd: string) => Promise<any>;
        expect(typeof getSessionSkills).toBe("function");

        bridge.setSessionSkills(sid, [{ id: "reuse-skill", description: "reuse skill" }]);
        const session = (bridge as any).getOrCreateSession(sid);
        const first = await getSessionSkills(sid, directory);
        expect(first).toHaveLength(1);
        expect(first[0].id).toBe("reuse-skill");
        expect(session.resolvedOpenCodeSkills).toBe(first);
        expect(await getSessionSkills(sid, directory)).toBe(first);

        const sentinel = [{ id: "reuse-skill", description: "sentinel" }];
        session.resolvedOpenCodeSkills = sentinel;
        expect(await getSessionSkills(sid, directory)).toBe(sentinel);

        // Unchanged {id, description} signature and unchanged catalog generation preserve resolved skills.
        bridge.setSessionSkills(sid, [{ id: "reuse-skill", description: "reuse skill" }]);
        expect(session.resolvedOpenCodeSkills).toBe(sentinel);

        // Changed description clears cached resolved skills.
        bridge.setSessionSkills(sid, [{ id: "reuse-skill", description: "updated skill" }]);
        expect(session.resolvedOpenCodeSkills).toBeUndefined();
        const third = await getSessionSkills(sid, directory);
        expect(third).toHaveLength(1);
        expect(third[0].id).toBe("reuse-skill");
        expect(third).not.toBe(sentinel);
        expect(session.resolvedOpenCodeSkills).toBe(third);

        // Advancing catalog generation invalidates cached resolved skills even with unchanged signature.
        bridge.invalidateSkillCache();
        bridge.setSessionSkills(sid, [{ id: "reuse-skill", description: "updated skill" }]);
        expect(session.resolvedOpenCodeSkills).toBeUndefined();
        const fourth = await getSessionSkills(sid, directory);
        expect(fourth).toHaveLength(1);
        expect(fourth).not.toBe(third);
        expect(session.resolvedOpenCodeSkills).toBe(fourth);
    });
  });

  test("coalesces overlapping refreshDuplicateConnectionWarning calls and refreshes fresh after completion", async () => {
    await withTempDir("agy-core-trim-dup-", async (directory) => {
      let getCalls = 0;
      let resolveCalls = 0;
      let gated = true;
      let releaseGet: () => void = () => {};
      const getGate = new Promise<void>((resolve) => {
        releaseGet = resolve;
      });
      const connections = [
        { id: "conn-a", type: "credential", method: "external", label: "Antigravity Client (ACP)" },
        { id: "conn-b", type: "credential", method: "external", label: "Antigravity Client (ACP) 2" },
      ];
      const bridge = minimalTrackedBridge(directory, createStorage(), {}, {
        session: { get: async () => undefined, context: async () => [] },
        skill: { list: async () => ({ location: { directory }, data: [] }) },
        integration: {
          get: async () => {
            getCalls += 1;
            if (gated) await getGate;
            return { data: { connections } };
          },
          connection: {
            active: async () => connections[0],
            resolve: async () => {
              resolveCalls += 1;
              return { credential: { type: "external", methodID: "oauth-personal" } };
            },
            status: async () => {},
          },
        },
      });
        const first = bridge.refreshDuplicateConnectionWarning();
        const second = bridge.refreshDuplicateConnectionWarning();
        releaseGet();
        const [firstResult, secondResult] = await Promise.all([first, second]);
        expect(firstResult).toBeDefined();
        expect(secondResult).toBe(firstResult);
        expect(getCalls).toBe(1);
        expect(resolveCalls).toBe(2);

        gated = false;
        const third = await bridge.refreshDuplicateConnectionWarning();
        expect(third).toBe(firstResult);
        expect(getCalls).toBe(2);
        expect(resolveCalls).toBe(4);
    });
  });

  test("getStatusFormatted derives summary and markdown from a single snapshot", async () => {
    await withTempDir("agy-core-trim-status-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
        const orig = (bridge as any).getStatusSnapshot.bind(bridge) as (sid?: string) => any;
        let snapshotCalls = 0;
        (bridge as any).getStatusSnapshot = (sid?: string) => {
          snapshotCalls += 1;
          return orig(sid);
        };
        const formatted = bridge.getStatusFormatted(undefined, { verbose: true });
        expect(snapshotCalls).toBe(1);
        const snap = orig(undefined);
        expect(formatted).toEqual({ summary: formatStatusPlain(snap, { verbose: true }), markdown: formatStatusMarkdown(snap, { verbose: true }) });
        expect(formatted.summary).toBe(bridge.getStatusSummary(undefined, { verbose: true }));
        expect(formatted.markdown).toBe(bridge.getStatusMarkdown(undefined, { verbose: true }));
    });
  });
});

describe("summarized history checkpoint reuse in doStream", () => {
  test("reuses full prior groups on >512-group summarized turns and detects mutated prefixes", async () => {
    await withTempDir("agy-summarized-reuse-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge, storage, newSessionCalls, resumeSessionCalls } = harness;
      const sid = "ses_summarized_reuse";

      const priorPrompt: any[] = [];
      for (let i = 0; i < 270; i++) {
        priorPrompt.push({ role: "user", content: [{ type: "text", text: `turn ${i}` }] });
        priorPrompt.push({
          role: "assistant",
          providerMetadata: { "agy-client": { acp: true } },
          content: [{ type: "text", text: `reply ${i}` }],
        });
      }
      expect(fingerprintPromptGroups(priorPrompt, []).length).toBe(540);
      const priorWindow = buildHistoryCheckpointWindow(priorPrompt);
      expect(priorWindow.prefixCount).toBe(28);
      expect(priorWindow.prefixMessages).toBe(28);

      await storage.set(`opencode-agy-client:session:${sid}`, "acp-prior-summarized");
      const session = (bridge as any).getOrCreateSession(sid);
      session.acpSessionId = "acp-prior-summarized";
      session.historyCheckpoints = priorWindow.checkpoints;
      session.historyInterrupted = false;
      session.historyPrefix = {
        count: priorWindow.prefixCount,
        digest: priorWindow.prefixDigest,
        messages: priorWindow.prefixMessages,
      };

      const effectivePrompt = [...priorPrompt, { role: "user", content: [{ type: "text", text: "next turn" }] }];
      const expectedWindow = buildHistoryCheckpointWindow(effectivePrompt);

        const model = bridge.createLanguageModel("gemini-4-neon");
        const { stream } = await model.doStream({
          prompt: effectivePrompt,
          headers: primaryHeaders(sid, "build"),
        } as any);
        await drainStream(stream);

        expect(resumeSessionCalls).toEqual(["acp-prior-summarized"]);
        expect(newSessionCalls).toEqual([]);
        const savedAfterContinue = await (bridge as any).loadHistoryCheckpoints(session);
        expect(savedAfterContinue).toEqual({
          checkpoints: expectedWindow.checkpoints,
          interrupted: false,
          prefixCount: expectedWindow.prefixCount,
          prefixDigest: expectedWindow.prefixDigest,
          prefixMessages: expectedWindow.prefixMessages,
        });

        // Mutating a message inside the summarized prefix forces a reset and rebuild.
        const mutatedPrompt = effectivePrompt.map((msg, idx) =>
          idx === 0 ? { role: "user", content: [{ type: "text", text: "turn 0 mutated" }] } : msg,
        );
        const expectedMutatedWindow = buildHistoryCheckpointWindow(mutatedPrompt);
        const second = await model.doStream({
          prompt: mutatedPrompt,
          headers: primaryHeaders(sid, "build"),
        } as any);
        await drainStream(second.stream);

        expect(newSessionCalls).toHaveLength(1);
        const savedAfterReset = await (bridge as any).loadHistoryCheckpoints(session);
        expect(savedAfterReset).toEqual({
          checkpoints: expectedMutatedWindow.checkpoints,
          interrupted: false,
          prefixCount: expectedMutatedWindow.prefixCount,
          prefixDigest: expectedMutatedWindow.prefixDigest,
          prefixMessages: expectedMutatedWindow.prefixMessages,
        });
    });
  });

  test("inspectExternalHistory fallback ignores native localStatus messages and sessionConfirmedMissing matches unified error shapes", async () => {
    await withTempDir("agy-compat-native-missing-", async (directory) => {
      let getError: unknown = { _tag: "Session.NotFoundError", message: "missing" };
      const bridge = minimalTrackedBridge(directory, createStorage(), {}, {
        session: {
          get: async () => { throw getError; },
          context: async () => { throw new Error("context unavailable"); },
        },
      });
        const prompt = [
          { role: "user", content: [{ type: "text", text: "q1" }] },
          { role: "assistant", providerMetadata: { "agy-client": { acp: true } }, content: [{ type: "text", text: "acp" }] },
          { role: "user", content: [{ type: "text", text: "q2" }] },
          { role: "assistant", content: [{ type: "text", text: "external reply" }] },
          { role: "assistant", native: { "agy-client": { localStatus: true } }, content: [{ type: "text", text: "local notice" }] },
          { role: "user", content: [{ type: "text", text: "q3" }] },
        ];
        const history = await (bridge as any).inspectExternalHistory("ses_compat", prompt, "resumed");
        expect(history.hasExternalHistory).toBe(true);
        expect(history.trailingExternalAssistantCount).toBe(1);

        expect(await (bridge as any).sessionConfirmedMissing("ses_compat")).toBe(true);
        getError = { _tag: "SessionNotFoundError" };
        expect(await (bridge as any).sessionConfirmedMissing("ses_compat")).toBe(true);
        getError = { statusCode: "404" };
        expect(await (bridge as any).sessionConfirmedMissing("ses_compat")).toBe(true);
        getError = { code: "NOT_FOUND" };
        expect(await (bridge as any).sessionConfirmedMissing("ses_compat")).toBe(true);
        getError = new Error("does not exist");
        expect(await (bridge as any).sessionConfirmedMissing("ses_compat")).toBe(true);
        getError = new Error("transient network timeout");
        expect(await (bridge as any).sessionConfirmedMissing("ses_compat")).toBe(false);
    });
  });

  test("bounds permission.assert metadata.rawInput scrubbing with head+tail elision and preserves structure", async () => {
    await withTempDir("agy-perm-rawinput-bound-", async (directory) => {
      const headSecret = `ghp_${"A".repeat(20)}`;
      const middleSecret = `ghp_${"B".repeat(20)}`;
      const tailSecret = `ghp_${"C".repeat(20)}`;
      const huge = `${headSecret} ${"x".repeat(90_000)} ${middleSecret} ${"y".repeat(90_000)} ${tailSecret}`;
      expect(huge.length).toBeGreaterThan(TOOL_OUTPUT_MAX_CHARS + 65_536);

      const direct = scrubUnknownValueBounded({
        content: huge,
        nested: { list: [1, true, null, "ok"] },
      }) as Record<string, any>;
      expect(typeof direct.content).toBe("string");
      expect(direct.content.length).toBe(TOOL_OUTPUT_MAX_CHARS);
      expect(direct.content).not.toContain(headSecret);
      expect(direct.content).not.toContain(middleSecret);
      expect(direct.content).not.toContain(tailSecret);
      expect(direct.content.startsWith("[REDACTED] ")).toBe(true);
      expect(direct.content.endsWith(" [REDACTED]")).toBe(true);
      expect(direct.content).toMatch(/\n\.\.\.\[truncated \d+ chars by agy-client at 65536 chars\]\.\.\.\n/);
      expect(direct.nested).toEqual({ list: [1, true, null, "ok"] });

      const asserted: any[] = [];
      const harness = createBridgeHarness(directory, {
        onPrompt: async ({ sessionId, handlers }) => {
          await handlers.onPermissionRequest?.({
            sessionId,
            toolCall: {
              toolCallId: "tc_perm_huge",
              kind: "edit",
              name: "write_file",
              title: "Write large file",
              locations: [{ path: path.join(directory, "big.txt") }],
              rawInput: { Path: path.join(directory, "big.txt"), Content: huge },
            },
            options: [
              { optionId: "allow_once", kind: "allow_once", name: "Allow" },
              { optionId: "reject_once", kind: "reject_once", name: "Deny" },
            ],
          });
          return { stopReason: "end_turn" };
        },
      });
      const { bridge } = harness;
      const origAssert = (bridge as any).ctx.permission.assert;
      (bridge as any).ctx.permission.assert = async (input: any) => {
        asserted.push(input);
        return origAssert(input);
      };
        const model = bridge.createLanguageModel("gemini-4-neon");
        const { stream } = await model.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "write file" }] }],
          headers: primaryHeaders("ses_perm_huge", "build"),
        } as any);
        await drainStream(stream);

        expect(asserted).toHaveLength(1);
        expect(asserted[0].resources).toEqual([path.join(directory, "big.txt")]);
        const rawInput = asserted[0].metadata.rawInput;
        expect(rawInput.path).toBe(path.join(directory, "big.txt"));
        expect(rawInput.content.length).toBe(TOOL_OUTPUT_MAX_CHARS);
        expect(rawInput.content).not.toContain(headSecret);
        expect(rawInput.content).not.toContain(middleSecret);
        expect(rawInput.content).not.toContain(tailSecret);
        expect(rawInput.content.startsWith("[REDACTED] ")).toBe(true);
        expect(rawInput.content.endsWith(" [REDACTED]")).toBe(true);
    });
  });

  test("populates scrubbed plain-object metadata.input alongside metadata.rawInput for non-Code-Mode permissions", async () => {
    await withTempDir("agy-perm-input-obj-", async (directory) => {
      const secret = `ghp_${"Z".repeat(20)}`;
      const asserted: any[] = [];
      const harness = createBridgeHarness(directory, {
        onPrompt: async ({ sessionId, handlers }) => {
          await handlers.onPermissionRequest?.({
            sessionId,
            toolCall: {
              toolCallId: "tc_perm_shell_obj",
              kind: "execute",
              name: "run_command",
              title: "Run check",
              rawInput: { CommandLine: `echo ${secret}`, Cwd: directory },
            },
            options: [
              { optionId: "allow_once", kind: "allow_once", name: "Allow" },
              { optionId: "reject_once", kind: "reject_once", name: "Deny" },
            ],
          });
          return { stopReason: "end_turn" };
        },
      });
      const { bridge } = harness;
      const origAssert = (bridge as any).ctx.permission.assert;
      (bridge as any).ctx.permission.assert = async (input: any) => {
        asserted.push(input);
        return origAssert(input);
      };
        const model = bridge.createLanguageModel("gemini-4-neon");
        const { stream } = await model.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "run check" }] }],
          headers: primaryHeaders("ses_perm_input_obj", "build"),
        } as any);
        await drainStream(stream);

        expect(asserted).toHaveLength(1);
        const metadata = asserted[0].metadata;
        expect(metadata.rawInput).toEqual({ command: "echo [REDACTED]", workdir: directory });
        expect(metadata.input).toEqual(metadata.rawInput);
        expect(JSON.stringify(metadata)).not.toContain(secret);
    });
  });

  test("omits metadata.input while keeping metadata.rawInput for non-object and array rawInput", async () => {
    await withTempDir("agy-perm-input-nonobj-", async (directory) => {
      const secret = `ghp_${"Y".repeat(20)}`;
      const asserted: any[] = [];
      const harness = createBridgeHarness(directory, {
        onPrompt: async ({ sessionId, handlers }) => {
          await handlers.onPermissionRequest?.({
            sessionId,
            toolCall: {
              toolCallId: "tc_perm_str",
              kind: "read",
              name: "read_file",
              title: "Read string input",
              rawInput: `token=${secret}`,
            },
            options: [
              { optionId: "allow_once", kind: "allow_once", name: "Allow" },
              { optionId: "reject_once", kind: "reject_once", name: "Deny" },
            ],
          });
          await handlers.onPermissionRequest?.({
            sessionId,
            toolCall: {
              toolCallId: "tc_perm_arr",
              kind: "read",
              name: "read_file",
              title: "Read array input",
              rawInput: ["README.md", `secret=${secret}`],
            },
            options: [
              { optionId: "allow_once", kind: "allow_once", name: "Allow" },
              { optionId: "reject_once", kind: "reject_once", name: "Deny" },
            ],
          });
          return { stopReason: "end_turn" };
        },
      });
      const { bridge } = harness;
      const origAssert = (bridge as any).ctx.permission.assert;
      (bridge as any).ctx.permission.assert = async (input: any) => {
        asserted.push(input);
        return origAssert(input);
      };
        const model = bridge.createLanguageModel("gemini-4-neon");
        const { stream } = await model.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "read inputs" }] }],
          headers: primaryHeaders("ses_perm_input_nonobj", "build"),
        } as any);
        await drainStream(stream);

        expect(asserted).toHaveLength(2);
        const strMeta = asserted[0].metadata;
        expect("input" in strMeta).toBe(false);
        expect(strMeta.rawInput).toBe("token=[REDACTED]");
        expect(JSON.stringify(strMeta)).not.toContain(secret);

        const arrMeta = asserted[1].metadata;
        expect("input" in arrMeta).toBe(false);
        expect(arrMeta.rawInput).toEqual(["README.md", "secret=[REDACTED]"]);
        expect(JSON.stringify(arrMeta)).not.toContain(secret);
    });
  });

  test("Code Mode permission passes readOnly and network and omits metadata.input and metadata.rawInput", async () => {
    await withTempDir("agy-perm-input-codemode-", async (directory) => {
      const scriptText = "return await tools.glob({ pattern: '**/*.ts' });";
      const asserted: any[] = [];
      const harness = createBridgeHarness(directory, {
        onPrompt: async ({ sessionId, handlers }) => {
          await handlers.onPermissionRequest?.({
            sessionId,
            toolCall: {
              toolCallId: "tc_perm_codemode",
              kind: "other",
              name: "mcp_code_execute",
              title: "Execute Code Mode",
              rawInput: { code: scriptText },
            },
            options: [
              { optionId: "allow_once", kind: "allow_once", name: "Allow" },
              { optionId: "reject_once", kind: "reject_once", name: "Deny" },
            ],
          });
          return { stopReason: "end_turn" };
        },
      });
      const { bridge } = harness;
      const origAssert = (bridge as any).ctx.permission.assert;
      (bridge as any).ctx.permission.assert = async (input: any) => {
        asserted.push(input);
        return origAssert(input);
      };
        const model = bridge.createLanguageModel("gemini-4-neon");
        const { stream } = await model.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "run code mode" }] }],
          headers: primaryHeaders("ses_perm_input_codemode", "build"),
        } as any);
        await drainStream(stream);

        expect(asserted).toHaveLength(1);
        expect(asserted[0].action).toBe("antigravity.opencode_execute");
        const metadata = asserted[0].metadata;
        expect(metadata.readOnly).toBe(true);
        expect(metadata.network).toBe(true);
        expect("input" in metadata).toBe(false);
        expect("rawInput" in metadata).toBe(false);
        expect(JSON.stringify(metadata)).not.toContain(scriptText);
    });
  });

  test("tailChunks cursor trimming matches exact head+tail truncation across many small chunks", async () => {
    await withTempDir("agy-tail-cursor-", async (directory) => {
      const headLimit = Math.floor(TOOL_OUTPUT_MAX_CHARS / 2);
      const tailLimit = TOOL_OUTPUT_MAX_CHARS - headLimit;
      const chunks: string[] = [];
      for (let i = 0; i < 400; i++) {
        chunks.push(`C${String(i).padStart(4, "0")}-${"z".repeat(250)}`);
      }
      const fullText = chunks.join("\n");
      expect(fullText.length).toBeGreaterThan(TOOL_OUTPUT_MAX_CHARS + 30_000);
      const expectedHead = fullText.slice(0, headLimit);
      const expectedTail = fullText.slice(fullText.length - tailLimit);
      const expectedDropped = fullText.length - headLimit - tailLimit;
      const expectedOutput = joinHeadTailWithCap(expectedHead, expectedTail, expectedDropped);

      const harness = createBridgeHarness(directory, {
        onPrompt: async ({ sessionId, handlers }) => {
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: "tc_cursor",
            name: "read",
            title: "Stream many chunks",
            rawInput: { path: "stream.log" },
          });
          for (const chunk of chunks) {
            handlers.onUpdate?.(sessionId, {
              sessionUpdate: "tool_call_update",
              toolCallId: "tc_cursor",
              status: "in_progress",
              content: [{ type: "text", text: chunk }],
            });
          }
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_cursor",
            status: "completed",
          });
          return { stopReason: "end_turn" };
        },
      });
      const { bridge } = harness;
        const model = bridge.createLanguageModel("gemini-4-neon");
        const { stream } = await model.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "stream chunks" }] }],
          headers: primaryHeaders("ses_tail_cursor", "build"),
        } as any);
        const parts = await drainStream(stream);
        const toolResult = parts.find((part) => part.type === "tool-result" && part.toolCallId === "tc_cursor");
        expect(toolResult).toBeDefined();
        const outText = typeof toolResult.result === "string" ? toolResult.result : toolResult.result?.value;
        expect(outText).toBe(expectedOutput);
    });
  });

  test("cross-turn capturedPriorGroups matches full fingerprinting, falls back on mismatch, and clears on reset", async () => {
    await withTempDir("agy-captured-prior-groups-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge, newSessionCalls } = harness;
      const sid = "ses_captured_prior_groups";
        const model = bridge.createLanguageModel("gemini-4-neon");
        const sys = { role: "system", content: "System instructions" };
        const u1 = { role: "user", content: [{ type: "text", text: "turn 1" }] };
        const a1 = { role: "assistant", providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } }, content: [{ type: "text", text: "reply 1" }] };
        const u2 = { role: "user", content: [{ type: "text", text: "turn 2" }] };
        const a2 = { role: "assistant", providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } }, content: [{ type: "text", text: "reply 2" }] };
        const u3 = { role: "user", content: [{ type: "text", text: "turn 3" }] };

        // Turn 1 populates session.capturedPriorGroups.
        const p1 = [sys, u1];
        const s1 = await model.doStream({ prompt: p1, headers: primaryHeaders(sid, "build") } as any);
        await drainStream(s1.stream);
        const session = (bridge as any).sessions.get(sid);
        expect(newSessionCalls).toHaveLength(1);
        expect(session.capturedPriorGroups).toBeDefined();
        expect(session.capturedPriorGroups.prompt).toEqual([u1]);
        expect(session.capturedPriorGroups.groups).toEqual(fingerprintPromptGroups([u1], []));

        // Turn 2 reuses prefix from Turn 1.
        const p2 = [sys, u1, a1, u2];
        const s2 = await model.doStream({ prompt: p2, headers: primaryHeaders(sid, "build") } as any);
        await drainStream(s2.stream);
        expect(newSessionCalls).toHaveLength(1);
        expect(session.capturedPriorGroups.groups).toEqual(fingerprintPromptGroups([u1, a1, u2], []));
        const saved2 = await (bridge as any).loadHistoryCheckpoints(session);
        expect(saved2.checkpoints).toEqual(buildHistoryCheckpointWindow(p2).checkpoints);

        // Turn 3 reuses prefix from Turn 2.
        const p3 = [sys, u1, a1, u2, a2, u3];
        const s3 = await model.doStream({ prompt: p3, headers: primaryHeaders(sid, "build") } as any);
        await drainStream(s3.stream);
        expect(newSessionCalls).toHaveLength(1);
        expect(session.capturedPriorGroups.groups).toEqual(fingerprintPromptGroups([u1, a1, u2, a2, u3], []));
        const saved3 = await (bridge as any).loadHistoryCheckpoints(session);
        expect(saved3.checkpoints).toEqual(buildHistoryCheckpointWindow(p3).checkpoints);

        // Mutating an earlier message forces fallback and session rebuild.
        const mutated = [sys, { role: "user", content: [{ type: "text", text: "turn 1 edited" }] }, a1, u2, a2, u3];
        const s4 = await model.doStream({ prompt: mutated, headers: primaryHeaders(sid, "build") } as any);
        await drainStream(s4.stream);
        expect(newSessionCalls).toHaveLength(2);
        const saved4 = await (bridge as any).loadHistoryCheckpoints(session);
        expect(saved4.checkpoints).toEqual(buildHistoryCheckpointWindow(mutated).checkpoints);

        // resetSession clears capturedPriorGroups.
        await bridge.resetSession(sid, { reason: "test reset" });
        expect(session.capturedPriorGroups).toBeUndefined();
    });
  });

  test("fresh-object cross-turn prompts reuse captured prior groups without resetting", async () => {
    await withTempDir("agy-fresh-object-prior-groups-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge, newSessionCalls } = harness;
      const sid = "ses_fresh_object_prior_groups";
        const model = bridge.createLanguageModel("gemini-4-neon");
        const sys = { role: "system", content: "System instructions" };
        const u1 = { role: "user", content: [{ type: "text", text: "turn 1" }] };
        const a1 = { role: "assistant", providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } }, content: [{ type: "text", text: "reply 1" }] };
        const u2 = { role: "user", content: [{ type: "text", text: "turn 2" }] };
        const a2 = { role: "assistant", providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } }, content: [{ type: "text", text: "reply 2" }] };
        const u3 = { role: "user", content: [{ type: "text", text: "turn 3" }] };

        const first = await model.doStream({ prompt: [sys, u1], headers: primaryHeaders(sid, "build") } as any);
        await drainStream(first.stream);
        expect(newSessionCalls).toHaveLength(1);
        const session = (bridge as any).sessions.get(sid);
        expect(session.capturedPriorGroups).toBeDefined();

        // Every prior message on later turns is a fresh structuredClone, as OpenCode rebuilds objects from SQLite.
        const p2 = [structuredClone(sys), structuredClone(u1), structuredClone(a1), structuredClone(u2)];
        const second = await model.doStream({ prompt: p2, headers: primaryHeaders(sid, "build") } as any);
        await drainStream(second.stream);
        expect(newSessionCalls).toHaveLength(1);
        expect(session.capturedPriorGroups.groups).toEqual(fingerprintPromptGroups([u1, a1, u2], []));
        expect((await (bridge as any).loadHistoryCheckpoints(session)).checkpoints).toEqual(buildHistoryCheckpointWindow(p2).checkpoints);

        const p3 = [...structuredClone(p2), structuredClone(a2), structuredClone(u3)];
        const third = await model.doStream({ prompt: p3, headers: primaryHeaders(sid, "build") } as any);
        await drainStream(third.stream);
        expect(newSessionCalls).toHaveLength(1);
        expect(session.capturedPriorGroups.groups).toEqual(fingerprintPromptGroups([u1, a1, u2, a2, u3], []));
    });
  });

  test("getStatusSnapshot without an injected runtime diagnostic uses the async cache and never probes synchronously", async () => {
    await withTempDir("agy-status-async-diag-", async (directory) => {
      const bridge = minimalTrackedBridge(directory, createStorage(), {
        codeMode: { enabled: true },
        resolveBinaryDiagnostic: () => ({ path: "C:\\tools\\agy.exe", error: null }),
      });
        expect((bridge as any).codeModeHost.nodeBinary).toBeFalsy();
        const first = bridge.getStatusSnapshot();
        expect(first.bridges.codeMode.state).toBe("enabled");
        expect((bridge as any).cachedCodeModeRuntimeDiagnostic).toBeUndefined();
        const promise = (bridge as any).codeModeRuntimeDiagnosticPromise;
        expect(promise).toBeInstanceOf(Promise);
        const second = bridge.getStatusSnapshot();
        expect(second.bridges.codeMode.state).toBe("enabled");
        expect((bridge as any).codeModeRuntimeDiagnosticPromise).toBe(promise);

        await promise;
        const cached = (bridge as any).cachedCodeModeRuntimeDiagnostic;
        expect(cached.diagnostic).toBeDefined();
        expect(typeof cached.at).toBe("number");
        const third = bridge.getStatusSnapshot();
        expect((bridge as any).codeModeRuntimeDiagnosticPromise).toBeUndefined();
        expect(third.bridges.codeMode.state).toBe("enabled");

        (bridge as any).cachedCodeModeRuntimeDiagnostic = { diagnostic: cached.diagnostic, at: Date.now() - 61_000 };
        const fourth = bridge.getStatusSnapshot();
        expect(fourth.bridges.codeMode.state).toBe("enabled");
        expect((bridge as any).codeModeRuntimeDiagnosticPromise).toBeInstanceOf(Promise);
        await (bridge as any).codeModeRuntimeDiagnosticPromise;
    });
  });

  test("getStatusSnapshot honors an explicitly injected synchronous runtime diagnostic", async () => {
    await withTempDir("agy-status-injected-diag-", async (directory) => {
      const runtimeError = "Node.js v22.12.0 at C:\\node\\node.exe is below the required version (Node.js 24+ or Bun 1.4+). Install Node.js 24+ or Bun 1.4+, set OPENCODE_AGY_CLIENT_NODE_BIN, or turn off Code Mode in Antigravity Settings.";
      let calls = 0;
      const bridge = minimalTrackedBridge(directory, createStorage(), {
        codeMode: { enabled: true },
        resolveBinaryDiagnostic: () => ({ path: "C:\\tools\\agy.exe", error: null }),
        resolveCodeModeRuntimeDiagnostic: () => {
          calls += 1;
          return { path: null, runtime: "node", version: "22.12.0", error: runtimeError };
        },
      });
        expect((bridge as any).codeModeHost.nodeBinary).toBeFalsy();
        const snap = bridge.getStatusSnapshot();
        expect(snap.bridges.codeMode).toEqual({ state: "unavailable", warning: runtimeError });
        expect(calls).toBe(1);
        expect((bridge as any).cachedCodeModeRuntimeDiagnostic).toBeUndefined();
        expect((bridge as any).codeModeRuntimeDiagnosticPromise).toBeUndefined();
        bridge.getStatusSnapshot();
        expect(calls).toBe(2);
    });
  });

  test("extractOpenCodeInstructionsAsync scans native rules and section hashes asynchronously without sync FS calls", async () => {
    clearInstructionRuleCache();
    await withTempDir("agy-async-rules-", async (root) => {
      const repoRoot = path.join(root, "repo");
      const homeDir = path.join(root, "home");
      fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });
      const nativeFile = path.join(repoRoot, "AGENTS.md");
      const duplicateSection = "## Shared Rule\nAlways run typecheck.";
      const extraSection = "## Unique Rule\nKeep edits focused.";
      fs.writeFileSync(nativeFile, `# Native\n\n${duplicateSection}\n`, "utf8");
      const otherFile = path.join(root, "extra.md");
      fs.writeFileSync(otherFile, `${duplicateSection}\n\n${extraSection}\n`, "utf8");
      const system = [
        { role: "system", text: "base" },
        {
          role: "system",
          metadata: {
            experimental: {
              instructions: [
                {
                  key: "core/instructions",
                  text: `Instructions from: ${nativeFile}\n# Native\n\n${duplicateSection}\n\nInstructions from: ${otherFile}\n${duplicateSection}\n\n${extraSection}`,
                },
              ],
            },
          },
        },
      ];

      const readdirSpy = spyOn(fs, "readdirSync");
      const statSpy = spyOn(fs, "statSync");
      const openSpy = spyOn(fs, "openSync");
      const readSpy = spyOn(fs, "readSync");
      const realpathSpy = spyOn(fs.realpathSync, "native");
      try {
        const result = await extractOpenCodeInstructionsAsync(system, { cwd: repoRoot, homeDir });
        expect(result).toContain("Unique Rule");
        expect(result).not.toContain("Shared Rule");
        expect(readdirSpy).not.toHaveBeenCalled();
        expect(statSpy).not.toHaveBeenCalled();
        expect(openSpy).not.toHaveBeenCalled();
        expect(readSpy).not.toHaveBeenCalled();
        expect(realpathSpy).not.toHaveBeenCalled();

        // After clearInstructionRuleCache(), cold miss stays async and reflects deleted native rule.
        fs.unlinkSync(nativeFile);
        clearInstructionRuleCache();
        const afterClear = await extractOpenCodeInstructionsAsync(system, { cwd: repoRoot, homeDir });
        expect(afterClear).toContain("Shared Rule");
        expect(afterClear).toContain("Unique Rule");
        expect(readdirSpy).not.toHaveBeenCalled();
        expect(statSpy).not.toHaveBeenCalled();
        expect(openSpy).not.toHaveBeenCalled();
        expect(readSpy).not.toHaveBeenCalled();
        expect(realpathSpy).not.toHaveBeenCalled();
      } finally {
        readdirSpy.mockRestore();
        statSpy.mockRestore();
        openSpy.mockRestore();
        readSpy.mockRestore();
        realpathSpy.mockRestore();
        clearInstructionRuleCache();
      }
    });
  });

  test("resolveSessionSkillsCached reuses stored openCodeSkillsSignature without JSON.stringify when entries match", async () => {
    await withTempDir("agy-reuse-sig-", async (directory) => {
      writeSkill(directory, "sig-skill");
      const { bridge } = createBridgeHarness(directory);
        const sid = "ses_reuse_sig";
        const entries = [{ id: "sig-skill", description: "sig skill" }];
        bridge.setSessionSkills(sid, entries);
        const session = (bridge as any).getOrCreateSession(sid);
        const stringifySpy = spyOn(JSON, "stringify");
        try {
          const resolved = await (bridge as any).resolveSessionSkillsCached(session, session.openCodeSkills, directory);
          expect(resolved).toHaveLength(1);
          expect(stringifySpy).not.toHaveBeenCalled();
        } finally {
          stringifySpy.mockRestore();
        }
    });
  });

  test("hasManualOpenCodeSkillsCached reuses skillBridgeHost.listCatalogSkillsCached and invalidates on invalidateSkillCache", async () => {
    await withTempDir("agy-manual-host-cache-", async (directory) => {
      let listCalls = 0;
      const bridge = minimalTrackedBridge(directory, createStorage(), { skills: true }, {
        skill: {
          list: async () => {
            listCalls += 1;
            return { data: [{ id: "manual-skill", description: "Manual", autoinvoke: false, path: path.join(directory, "SKILL.md") }] };
          },
        },
      });
        const host = (bridge as any).skillBridgeHost;
        expect(host).toBeDefined();
        const catalogSpy = spyOn(host, "listCatalogSkillsCached");
        try {
          expect(await (bridge as any).hasManualOpenCodeSkillsCached(directory)).toBe(true);
          expect(await (bridge as any).hasManualOpenCodeSkillsCached(directory)).toBe(true);
          expect(catalogSpy).toHaveBeenCalledTimes(1);
          expect(listCalls).toBe(1);

          // Share the host's cached catalog across direct catalog callers and manual skill checks.
          await host.listCatalogSkillsCached(directory);
          expect(listCalls).toBe(1);

          // Advancing catalog generation via invalidateSkillCache invalidates manualOpenCodeSkillsCache too.
          bridge.invalidateSkillCache();
          expect(await (bridge as any).hasManualOpenCodeSkillsCached(directory)).toBe(true);
          expect(catalogSpy).toHaveBeenCalledTimes(3);
          expect(listCalls).toBe(2);
        } finally {
          catalogSpy.mockRestore();
        }
    });
  });

  test("unrequested empty cancelled stop emits a LOCAL_META notice unless aborted or output was already emitted", async () => {
    await withTempDir("agy-o1-cancelled-guard-", async (directory) => {
      const runCase = async (opts: { emitText?: boolean; abort?: boolean; rejectWhileCancelled?: boolean }) => {
        const harness = createBridgeHarness(directory, {
          onPrompt: async ({ sessionId, handlers }) => {
            if (opts.emitText) {
              handlers.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Partial reply" } });
            }
            if (opts.rejectWhileCancelled) {
              const s = (harness.bridge as any).getOrCreateSession("ses_o1_case");
              if (s.activeTurn) {
                s.activeTurn.cancelled = true;
                s.activeTurn.cancelReason = "Unexpected upstream cancel";
              }
              throw new Error("Stream cancelled upstream");
            }
            return { stopReason: "cancelled" };
          },
        });
          const model = harness.bridge.createLanguageModel("gemini-4-neon");
          const ac = new AbortController();
          if (opts.abort) {
            const bridgeAny = harness.bridge as any;
            const origEnsure = bridgeAny.ensureAcpSession.bind(bridgeAny);
            bridgeAny.ensureAcpSession = async (...args: any[]) => {
              const res = await origEnsure(...args);
              const origPrompt = res.proc.prompt.bind(res.proc);
              res.proc.prompt = async (...pArgs: any[]) => {
                ac.abort();
                return origPrompt(...pArgs);
              };
              return res;
            };
          }
          const { stream } = await model.doStream({
            prompt: userPrompt,
            headers: primaryHeaders("ses_o1_case", "build"),
            abortSignal: ac.signal,
          } as any);
          return await drainStream(stream);
      };

      const notice = "Antigravity stopped before producing a response.";

      const emptyCancelled = await runCase({});
      expect(emptyCancelled.find((p) => p.type === "finish")?.finishReason).toEqual({ unified: "stop", raw: "cancelled" });
      expect(emptyCancelled.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")).toBe(notice);
      expect(emptyCancelled.find((p) => p.type === "text-start")?.providerMetadata?.["agy-client"]?.localStatus).toBe(true);
      expect(emptyCancelled.find((p) => p.type === "finish")?.providerMetadata?.["agy-client"]?.localStatus).toBe(true);

      const rejectedEmpty = await runCase({ rejectWhileCancelled: true });
      expect(rejectedEmpty.find((p) => p.type === "finish")?.finishReason).toEqual({ unified: "stop", raw: "cancelled" });
      expect(rejectedEmpty.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")).toBe(notice);
      expect(rejectedEmpty.find((p) => p.type === "finish")?.providerMetadata?.["agy-client"]?.localStatus).toBe(true);

      const withOutput = await runCase({ emitText: true });
      expect(withOutput.find((p) => p.type === "finish")?.finishReason).toEqual({ unified: "stop", raw: "cancelled" });
      expect(withOutput.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")).toBe("Partial reply");
      expect(withOutput.find((p) => p.type === "finish")?.providerMetadata?.["agy-client"]?.localStatus).toBeUndefined();

      const userAborted = await runCase({ abort: true });
      expect(userAborted.find((p) => p.type === "finish")?.finishReason).toEqual({ unified: "stop", raw: "cancelled" });
      expect(userAborted.filter((p) => p.type === "text-delta")).toEqual([]);
      expect(userAborted.find((p) => p.type === "finish")?.providerMetadata?.["agy-client"]?.localStatus).toBeUndefined();
    });
  });
});
describe("SubagentBroker regression: legacy interrupted-turns", () => {
  test("legacy unscoped interrupted-turn record claims sessions with top-level directory", async () => {
    await withTempDir("agy-reload-legacy-directory-", async (root) => {
      const directory = path.join(root, "loc");
      fs.mkdirSync(directory);
      const storage = createReloadTestStorage();
      const legacyKey = "opencode-agy-client:interrupted-turns";
      storage.data.set(legacyKey, { savedAt: Date.now(), sessions: ["ses_legacy_directory"] });
      const synthetic: any[] = [];
      const session = {
        get: async ({ sessionID }: any) => ({ id: sessionID, directory, model: { providerID: "agy-client" } }),
        wait: async () => {},
        synthetic: async (input: any) => {
          synthetic.push(input);
        },
      };
      const bridge = trackBridge(createReloadTestBridge({ directory, storage, session }));
        await bridge.resumeInterruptedTurns({ jitterMaxMs: 0 });
        expect(synthetic.map((input) => input.sessionID)).toEqual(["ses_legacy_directory"]);
        expect(storage.data.has(legacyKey)).toBe(false);
    });
  });
});

describe("OpenCode todowrite mapping", () => {
  const STEPS: readonly NormalizedStep[] = [
    { title: "Write tests", status: "done" },
    { title: "Implement mapping", status: "in_progress" },
    { title: "Review docs", status: "pending" },
    { title: "Broken step", status: "failed" },
  ];
  const EXPECTED_CHECKLIST = "[x] Write tests\n[~] Implement mapping\n[ ] Review docs\n[!] Broken step";
  const EXPECTED_STEPS_INPUT_STEPS = [
    { title: "Write tests", status: "done" },
    { title: "Implement mapping", status: "in_progress" },
    { title: "Review docs", status: "pending" },
    { title: "Broken step", status: "failed" },
  ];
  const EXPECTED_TODOS = [
    { content: "Write tests", status: "completed" },
    { content: "Implement mapping", status: "in_progress" },
    { content: "Review docs", status: "pending" },
    { content: "[failed] Broken step", status: "cancelled" },
  ];
  const STEP_UPDATE_KINDS = ["plan", "update_steps"] as const;

  function buildStepsUpdate(kind: (typeof STEP_UPDATE_KINDS)[number]): any {
    return kind === "plan"
      ? { sessionUpdate: "plan", entries: STEPS.map((step) => ({ ...step })) }
      : {
          sessionUpdate: "tool_call",
          toolCallId: "tc_steps_1",
          name: "update_steps",
          rawInput: { steps: STEPS.map((step) => ({ ...step })) },
        };
  }

  function createStepsTestBridge(directory: string, todoToolEnabled: boolean): AgySessionBridge {
    const ctx = {
      location: { directory, project: { id: "proj_steps" } },
      storage: createReloadTestStorage(),
      permission: { assert: async () => {} },
      provider: { reload: async () => {} },
      session: { get: async () => ({}) },
    } as any;
    return trackBridge(new AgySessionBridge(ctx, directory, {
      disableHandover: true,
      codeMode: { enabled: false },
      skills: false,
      worktrees: false,
      isTodoToolEnabled: () => todoToolEnabled,
    }));
  }

  function collectStepsParts(
    bridge: AgySessionBridge,
    sessionID: string,
    kind: (typeof STEP_UPDATE_KINDS)[number],
  ): any[] {
    const session = (bridge as any).getOrCreateSession(sessionID);
    const parts: any[] = [];
    session.activeTurn = makeTestActiveTurn({ modelID: "gemini-4-neon", controller: { enqueue: (part: any) => parts.push(part) } });
    (bridge as any).handleAcpUpdate(session, buildStepsUpdate(kind));
    return parts;
  }

  test("toOpenCodeTodos maps every ACP step status and tags failed steps once", () => {
    expect(toOpenCodeTodos(STEPS)).toEqual(EXPECTED_TODOS);
    expect(
      toOpenCodeTodos([
        { title: "Optional cleanup", status: "skipped" },
        { title: "[failed] Already tagged", status: "failed" },
      ]),
    ).toEqual([
      { content: "Optional cleanup", status: "cancelled" },
      { content: "[failed] Already tagged", status: "cancelled" },
    ]);
  });

  test("emitStepsUpdate keeps the steps tool with a description subtitle when todowrite is unavailable", async () => {
    await withTempDir("agy-steps-tool-", async (root) => {
      const bridge = createStepsTestBridge(root, false);
        for (const [index, kind] of STEP_UPDATE_KINDS.entries()) {
          const parts = collectStepsParts(bridge, `ses_steps_${index}`, kind);
          expect(parts.map((part) => part.type)).toEqual([
            "tool-input-start",
            "tool-input-delta",
            "tool-input-end",
            "tool-call",
            "tool-result",
          ]);
          const [start, delta, end, call, result] = parts;
          const expectedCallId = kind === "plan" ? "steps_1" : "tc_steps_1";
          expect(start.toolName).toBe("steps");
          expect(start.id).toBe(expectedCallId);
          expect(start.title).toBe("2/4 · Implement mapping");
          expect(delta.id).toBe(expectedCallId);
          expect(end.id).toBe(expectedCallId);
          expect(call.toolName).toBe("steps");
          expect(call.providerExecuted).toBe(true);
          expect(call.dynamic).toBe(true);
          expect(call.providerMetadata).toEqual({ "agy-client": { acp: true } });
          expect(delta.delta).toBe(call.input);
          const input = JSON.parse(call.input);
          expect(input.description).toBe("2/4 · Implement mapping");
          expect("summary" in input).toBe(false);
          expect(input.steps).toEqual(EXPECTED_STEPS_INPUT_STEPS);
          expect(result.toolName).toBe("steps");
          expect(result.isError).toBe(false);
          expect(result.result).toEqual({ type: "text", value: EXPECTED_CHECKLIST });
        }
    });
  });

  test("emitStepsUpdate emits todowrite todos when the todowrite tool is available", async () => {
    await withTempDir("agy-todowrite-tool-", async (root) => {
      const bridge = createStepsTestBridge(root, true);
        for (const [index, kind] of STEP_UPDATE_KINDS.entries()) {
          const parts = collectStepsParts(bridge, `ses_todos_${index}`, kind);
          expect(parts.map((part) => part.type)).toEqual([
            "tool-input-start",
            "tool-input-delta",
            "tool-input-end",
            "tool-call",
            "tool-result",
          ]);
          const [start, delta, , call, result] = parts;
          const expectedCallId = kind === "plan" ? "todowrite_1" : "tc_steps_1";
          expect(start.toolName).toBe("todowrite");
          expect(start.id).toBe(expectedCallId);
          expect(start.title).toBe("2/4 · Implement mapping");
          expect(call.toolName).toBe("todowrite");
          expect(call.providerExecuted).toBe(true);
          expect(call.dynamic).toBe(true);
          expect(call.providerMetadata).toEqual({ "agy-client": { acp: true } });
          expect(delta.delta).toBe(call.input);
          const input = JSON.parse(call.input);
          expect(input).toEqual({ todos: EXPECTED_TODOS });
          expect("description" in input).toBe(false);
          expect(result.toolName).toBe("todowrite");
          expect(result.isError).toBe(false);
          expect(result.result).toEqual({ todos: EXPECTED_TODOS });
        }
    });
  });
});

describe("history checkpoint interrupted state", () => {
  test("parseHistoryCheckpoints accepts legacy arrays and object records", () => {
    const legacy = [
      { hash: "h1", role: "user" },
      { hash: "", role: "user" },
      { hash: "h2", role: "invalid" },
      { hash: "h3", role: "assistant" },
    ];
    expect(parseHistoryCheckpoints(legacy)).toEqual({
      checkpoints: [
        { hash: "h1", role: "user" },
        { hash: "h3", role: "assistant" },
      ],
      interrupted: false,
    });
    expect(
      parseHistoryCheckpoints({
        checkpoints: [{ hash: "h1", role: "user" }],
        interrupted: true,
      }),
    ).toEqual({
      checkpoints: [{ hash: "h1", role: "user" }],
      interrupted: true,
    });
    expect(
      parseHistoryCheckpoints({
        checkpoints: [{ hash: "h1", role: "user" }],
      }),
    ).toEqual({
      checkpoints: [{ hash: "h1", role: "user" }],
      interrupted: false,
    });
    expect(parseHistoryCheckpoints({ checkpoints: [], interrupted: true })).toEqual({
      checkpoints: [],
      interrupted: false,
    });
    expect(parseHistoryCheckpoints(undefined)).toEqual({
      checkpoints: [],
      interrupted: false,
    });
  });

  const makeHistoryBridgeHarness = (
    directory: string,
    options: {
      readonly storage?: ReturnType<typeof createReloadTestStorage>;
      readonly onPrompt: (args: {
        readonly callIndex: number;
        readonly sessionId: string;
        readonly blocks: readonly any[];
        readonly handlers: { onUpdate?: (...args: any[]) => void };
        readonly registerCancel: (fn: () => void) => void;
      }) => Promise<any>;
    },
  ) => {
    const storage = options.storage ?? createReloadTestStorage();
    const newSessionIds: string[] = [];
    const promptCalls: Array<{ readonly sessionId: string; readonly blocks: readonly any[] }> = [];
    let nextProcId = 0;
    let nextSessionNum = 0;
    let promptCallCount = 0;

    const makeProc = (procOptions: any): any => {
      const id = ++nextProcId;
      const handlers = { onUpdate: procOptions?.onUpdate, onExit: procOptions?.onExit };
      let cancelCallback: (() => void) | undefined;
      const proc: any = makeFakeAcpProc({
        id,
        newSession: async () => {
          const sid = `acp-${++nextSessionNum}`;
          newSessionIds.push(sid);
          return { sessionId: sid, models: { currentModelId: "gemini-4-neon" } };
        },
        resumeSession: async (sid: string) => ({ sessionId: sid, models: { currentModelId: "gemini-4-neon" } }),
        forkSession: async () => ({ sessionId: `acp-fork-${++nextSessionNum}`, models: { currentModelId: "gemini-4-neon" } }),
        prompt: async (sessionId: string, blocks: readonly any[]) => {
          const callIndex = ++promptCallCount;
          promptCalls.push({ sessionId, blocks });
          cancelCallback = undefined;
          return await options.onPrompt({
            callIndex,
            sessionId,
            blocks,
            handlers,
            registerCancel: (fn) => {
              cancelCallback = fn;
            },
          });
        },
        notifyCancel: () => {
          cancelCallback?.();
        },
        rebindHandlers: (next: any) => Object.assign(handlers, next),
        dispose: async () => {
          if (proc.isClosed) return;
          proc.isClosed = true;
          handlers.onExit?.(0, null, "");
        }
      });
      return proc;
    };

    const bridge = trackBridge(new AgySessionBridge(
      {
        location: { directory, project: { id: "proj_history" } },
        storage,
        permission: { assert: async () => {} },
        provider: { reload: async () => {} },
        session: { get: async ({ sessionID }: any) => ({ id: sessionID, location: { directory } }) },
      } as any,
      directory,
      {
        codeMode: { enabled: false },
        skills: false,
        worktrees: false,
        disableHandover: true,
        createProc: makeProc,
      },
    ));

    const drainStream = async (stream: ReadableStream<any>) => {
      const chunks: any[] = [];
      const reader = stream.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
      return chunks;
    };

    return { bridge, storage, newSessionIds, promptCalls, drainStream };
  };

  test("persists interrupted checkpoints on cancel resolution and catch, continues without reset/handoff, and clears interrupted on next completion", async () => {
    await withTempDir("agy-interrupt-sync-", async (directory) => {
      for (const cancelMode of ["resolve", "reject"] as const) {
        const sid = `ses_int_${cancelMode}`;
        const historyKey = `opencode-agy-client:history:${sid}`;
        let promptStarted: () => void = () => {};
        const waitPromptStarted = new Promise<void>((resolve) => {
          promptStarted = resolve;
        });

        const harness = makeHistoryBridgeHarness(directory, {
          onPrompt: async ({ callIndex, sessionId, handlers, registerCancel }) => {
            if (callIndex === 1) {
              handlers.onUpdate?.(sessionId, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Partial streamed text" },
              });
              promptStarted();
              return await new Promise((resolve, reject) => {
                registerCancel(() => {
                  if (cancelMode === "resolve") resolve({ stopReason: "cancelled" });
                  else reject(new Error("Request cancelled"));
                });
              });
            }
            handlers.onUpdate?.(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Completed reply" },
            });
            return { stopReason: "end_turn" };
          },
        });

          const model = harness.bridge.createLanguageModel("gemini-4-neon");
          const user1 = { role: "user", content: [{ type: "text", text: "Start long task" }] };
          const turn1 = await model.doStream({
            prompt: [user1],
            headers: { "x-opencode-session-id": sid, "x-opencode-request-kind": "primary", "x-opencode-agent": "build" },
          } as any);
          const drain1 = harness.drainStream(turn1.stream);
          await waitPromptStarted;
          await harness.bridge.handleInterrupt(sid, "Interrupted by user");
          await drain1;

          const savedAfterCancel = harness.storage.data.get(historyKey) as { checkpoints: unknown[]; interrupted: boolean };
          expect(savedAfterCancel).toEqual({
            checkpoints: fingerprintPromptGroups([user1]).map(({ hash, role }) => ({ hash, role })),
            interrupted: true,
          });
          expect(harness.newSessionIds).toHaveLength(1);

          // Next turn includes OpenCode's unmarked partial assistant reply; should continue without reset or handoff.
          const partialAssistant = { role: "assistant", content: [{ type: "text", text: "Partial streamed text" }] };
          const user2 = { role: "user", content: [{ type: "text", text: "Continue cleanly" }] };
          const turn2 = await model.doStream({
            prompt: [user1, partialAssistant, user2],
            headers: { "x-opencode-session-id": sid, "x-opencode-request-kind": "primary", "x-opencode-agent": "build" },
          } as any);
          await harness.drainStream(turn2.stream);

          expect(harness.newSessionIds).toHaveLength(1);
          const secondBlocksText = harness.promptCalls[1].blocks.map((b: any) => String(b.text ?? "")).join("\n");
          expect(secondBlocksText).toContain("Continue cleanly");
          expect(secondBlocksText).not.toContain("Partial streamed text");
          expect(secondBlocksText).not.toContain("Context from external-provider turns");
          expect(secondBlocksText).not.toContain("Conversation handoff");

          const savedAfterComplete = harness.storage.data.get(historyKey) as { checkpoints: unknown[]; interrupted: boolean };
          expect(savedAfterComplete.interrupted).toBe(false);
          expect(savedAfterComplete.checkpoints).toHaveLength(3);
      }
    });
  });

  test("interrupted turn followed by an external model turn catches up only after the skipped partial reply", async () => {
    await withTempDir("agy-interrupt-ext-", async (directory) => {
      const sid = "ses_int_ext";
      let promptStarted: () => void = () => {};
      const waitPromptStarted = new Promise<void>((resolve) => {
        promptStarted = resolve;
      });

      const harness = makeHistoryBridgeHarness(directory, {
        onPrompt: async ({ callIndex, sessionId, handlers, registerCancel }) => {
          if (callIndex === 1) {
            promptStarted();
            return await new Promise((resolve) => {
              registerCancel(() => resolve({ stopReason: "cancelled" }));
            });
          }
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Back on Antigravity" },
          });
          return { stopReason: "end_turn" };
        },
      });

        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const user1 = { role: "user", content: [{ type: "text", text: "Initial request" }] };
        const turn1 = await model.doStream({
          prompt: [user1],
          headers: { "x-opencode-session-id": sid, "x-opencode-request-kind": "primary", "x-opencode-agent": "build" },
        } as any);
        const drain1 = harness.drainStream(turn1.stream);
        await waitPromptStarted;
        await harness.bridge.handleInterrupt(sid, "Interrupted by user");
        await drain1;

        const turn2 = await model.doStream({
          prompt: [
            user1,
            { role: "assistant", content: [{ type: "text", text: "Interrupted partial fragment" }] },
            { role: "user", content: [{ type: "text", text: "External follow-up" }] },
            { role: "assistant", content: [{ type: "text", text: "External model answer" }] },
            { role: "user", content: [{ type: "text", text: "Resume with Antigravity" }] },
          ],
          headers: { "x-opencode-session-id": sid, "x-opencode-request-kind": "primary", "x-opencode-agent": "build" },
        } as any);
        await harness.drainStream(turn2.stream);

        expect(harness.newSessionIds).toHaveLength(1);
        const secondBlocksText = harness.promptCalls[1].blocks.map((b: any) => String(b.text ?? "")).join("\n");
        expect(secondBlocksText).toContain("Context from external-provider turns");
        expect(secondBlocksText).toContain("External follow-up");
        expect(secondBlocksText).toContain("External model answer");
        expect(secondBlocksText).not.toContain("Interrupted partial fragment");
    });
  });

  test("interrupted ACP turn after a completed tool call continues on the existing ACP session", async () => {
    await withTempDir("agy-interrupt-completed-tool-", async (directory) => {
      const sid = "ses_int_completed_tool";
      const historyKey = `opencode-agy-client:history:${sid}`;
      let promptStarted: () => void = () => {};
      const waitPromptStarted = new Promise<void>((resolve) => {
        promptStarted = resolve;
      });

      const harness = makeHistoryBridgeHarness(directory, {
        onPrompt: async ({ callIndex, sessionId, handlers, registerCancel }) => {
          if (callIndex === 1) {
            handlers.onUpdate?.(sessionId, {
              sessionUpdate: "tool_call",
              toolCallId: "tc_done",
              name: "read",
              title: "Read README.md",
              rawInput: { path: "README.md" },
            });
            handlers.onUpdate?.(sessionId, {
              sessionUpdate: "tool_call_update",
              toolCallId: "tc_done",
              status: "completed",
              rawOutput: "readme contents",
            });
            handlers.onUpdate?.(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Partial streamed text after tool" },
            });
            promptStarted();
            return await new Promise((resolve) => {
              registerCancel(() => resolve({ stopReason: "cancelled" }));
            });
          }
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Continued on same session" },
          });
          return { stopReason: "end_turn" };
        },
      });

        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const user1 = { role: "user", content: [{ type: "text", text: "Read the readme" }] };
        const turn1 = await model.doStream({
          prompt: [user1],
          headers: { "x-opencode-session-id": sid, "x-opencode-request-kind": "primary", "x-opencode-agent": "build" },
        } as any);
        const drain1 = harness.drainStream(turn1.stream);
        await waitPromptStarted;
        await harness.bridge.handleInterrupt(sid, "Interrupted by user");
        await drain1;

        const savedAfterCancel = harness.storage.data.get(historyKey) as { checkpoints: unknown[]; interrupted: boolean };
        expect(savedAfterCancel).toEqual({
          checkpoints: fingerprintPromptGroups([user1]).map(({ hash, role }) => ({ hash, role })),
          interrupted: true,
        });
        expect(harness.newSessionIds).toHaveLength(1);

        const assistantWithCompletedTool = {
          role: "assistant",
          providerMetadata: { "agy-client": { acp: true } },
          content: [
            { type: "tool-call", toolCallId: "tc_done", toolName: "read", input: { path: "README.md" }, providerExecuted: true },
            { type: "tool-result", toolCallId: "tc_done", toolName: "read", output: { type: "json", value: "readme contents" } },
            { type: "text", text: "Partial streamed text after tool" },
          ],
        };
        const user2 = { role: "user", content: [{ type: "text", text: "Continue after interrupt" }] };
        const turn2 = await model.doStream({
          prompt: [user1, assistantWithCompletedTool, user2],
          headers: { "x-opencode-session-id": sid, "x-opencode-request-kind": "primary", "x-opencode-agent": "build" },
        } as any);
        await harness.drainStream(turn2.stream);

        expect(harness.newSessionIds).toHaveLength(1);
        const secondBlocksText = harness.promptCalls[1].blocks.map((b: any) => String(b.text ?? "")).join("\n");
        expect(secondBlocksText).toContain("Continue after interrupt");
        expect(secondBlocksText).not.toContain("Partial streamed text after tool");
        expect(secondBlocksText).not.toContain("Context from external-provider turns");
        expect(secondBlocksText).not.toContain("Conversation handoff");
        const savedAfterComplete = harness.storage.data.get(historyKey) as { checkpoints: unknown[]; interrupted: boolean };
        expect(savedAfterComplete.interrupted).toBe(false);
    });
  });

  test("interrupted turn with tool-call resets ACP, API errors do not persist interrupted, reset clears state, and fork preserves checkpoints", async () => {
    await withTempDir("agy-interrupt-guards-", async (directory) => {
      // 1) Interrupted turn with tool-call triggers reset instead of skipping.
      const sidTool = "ses_int_tool";
      let startedTool: () => void = () => {};
      const waitTool = new Promise<void>((resolve) => {
        startedTool = resolve;
      });
      const harness = makeHistoryBridgeHarness(directory, {
        onPrompt: async ({ callIndex, sessionId, handlers, registerCancel }) => {
          if (callIndex === 1) {
            startedTool();
            return await new Promise((resolve) => {
              registerCancel(() => resolve({ stopReason: "cancelled" }));
            });
          }
          if (callIndex === 3) {
            throw new Error("RESOURCE_EXHAUSTED (code 429)");
          }
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "ok" },
          });
          return { stopReason: "end_turn" };
        },
      });

        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const user1 = { role: "user", content: [{ type: "text", text: "Run tool" }] };
        const turn1 = await model.doStream({
          prompt: [user1],
          headers: { "x-opencode-session-id": sidTool, "x-opencode-request-kind": "primary", "x-opencode-agent": "build" },
        } as any);
        const drain1 = harness.drainStream(turn1.stream);
        await waitTool;
        await harness.bridge.handleInterrupt(sidTool, "Interrupted by user");
        await drain1;

        const turn2 = await model.doStream({
          prompt: [
            user1,
            {
              role: "assistant",
              content: [{ type: "tool-call", toolCallId: "tc_1", toolName: "read", input: { path: "a.ts" } }],
            },
            { role: "user", content: [{ type: "text", text: "After tool interrupt" }] },
          ],
          headers: { "x-opencode-session-id": sidTool, "x-opencode-request-kind": "primary", "x-opencode-agent": "build" },
        } as any);
        await harness.drainStream(turn2.stream);
        expect(harness.newSessionIds).toHaveLength(2);

        // 2) handleSessionForked preserves checkpoints in object format.
        await harness.bridge.handleSessionForked("ses_int_fork_child", {
          parentID: sidTool,
          boundary: { type: "through" },
        });
        const forkedHistory = harness.storage.data.get("opencode-agy-client:history:ses_int_fork_child") as {
          checkpoints: unknown[];
          interrupted: boolean;
        };
        expect(forkedHistory.interrupted).toBe(false);
        expect(forkedHistory.checkpoints.length).toBeGreaterThan(0);

        // 3) API error abort must not persist interrupted checkpoints.
        const sidApi = "ses_int_api";
        const turnApi = await model.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "Trigger quota" }] }],
          headers: { "x-opencode-session-id": sidApi, "x-opencode-request-kind": "primary", "x-opencode-agent": "build" },
        } as any);
        await harness.drainStream(turnApi.stream);
        expect(harness.storage.data.has(`opencode-agy-client:history:${sidApi}`)).toBe(false);

        // 4) resetSession clears persisted history and interrupted state.
        await harness.bridge.resetSession(sidTool, { reason: "test reset" });
        expect(harness.storage.data.has(`opencode-agy-client:history:${sidTool}`)).toBe(false);
    });
  });

  test("revert rebuild persists checkpoints only up to the last closed tool pair", async () => {
    await withTempDir("agy-revert-boundary-", async (directory) => {
      const sid = "ses_revert_boundary";
      const historyKey = `opencode-agy-client:history:${sid}`;
      const harness = makeHistoryBridgeHarness(directory, {
        onPrompt: async ({ sessionId, handlers }) => {
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "completed" },
          });
          return { stopReason: "end_turn" };
        },
      });

        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const headers = {
          "x-opencode-session-id": sid,
          "x-opencode-request-kind": "primary",
          "x-opencode-agent": "build",
        };
        const user1 = { role: "user", content: [{ type: "text", text: "Start the task" }] };
        const turn1 = await model.doStream({ prompt: [user1], headers } as any);
        await harness.drainStream(turn1.stream);
        expect(harness.storage.data.get(historyKey)).toEqual({
          checkpoints: fingerprintPromptGroups([user1]).map(({ hash, role }) => ({ hash, role })),
          interrupted: false,
        });

        harness.bridge.markRevertStaged(sid, true);
        const danglingCall = {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "tc_revert", toolName: "read", input: { path: "a.ts" } }],
        };
        const user2 = { role: "user", content: [{ type: "text", text: "After the revert" }] };
        const turn2 = await model.doStream({ prompt: [user1, danglingCall, user2], headers } as any);
        await harness.drainStream(turn2.stream);

        expect(harness.newSessionIds).toHaveLength(2);
        expect(harness.storage.data.get(historyKey)).toEqual({
          checkpoints: fingerprintPromptGroups([user1]).map(({ hash, role }) => ({ hash, role })),
          interrupted: false,
        });
    });
  });

  test("upgrades legacy array history checkpoints seamlessly on read and completion", async () => {
    await withTempDir("agy-legacy-history-", async (directory) => {
      const sid = "ses_legacy_hist";
      const storage = createReloadTestStorage();
      const user1 = { role: "user", content: [{ type: "text", text: "Legacy turn 1" }] };
      const assistant1 = {
        role: "assistant",
        providerMetadata: { "agy-client": { acp: true } },
        content: [{ type: "text", text: "Legacy reply 1" }],
      };
      storage.data.set(`opencode-agy-client:session:${sid}`, "acp-legacy-1");
      storage.data.set(
        `opencode-agy-client:history:${sid}`,
        fingerprintPromptGroups([user1]).map(({ hash, role }) => ({ hash, role })),
      );

      const harness = makeHistoryBridgeHarness(directory, {
        storage,
        onPrompt: async ({ sessionId, handlers }) => {
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Upgraded reply 2" },
          });
          return { stopReason: "end_turn" };
        },
      });

        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const turn2 = await model.doStream({
          prompt: [user1, assistant1, { role: "user", content: [{ type: "text", text: "Turn 2" }] }],
          headers: { "x-opencode-session-id": sid, "x-opencode-request-kind": "primary", "x-opencode-agent": "build" },
        } as any);
        await harness.drainStream(turn2.stream);

        expect(harness.newSessionIds).toHaveLength(0);
        const blocksText = harness.promptCalls[0].blocks.map((b: any) => String(b.text ?? "")).join("\n");
        expect(blocksText).toContain("Turn 2");
        expect(blocksText).not.toContain("Conversation handoff");
        expect(blocksText).not.toContain("Context from external-provider turns");

        const upgraded = storage.data.get(`opencode-agy-client:history:${sid}`) as {
          checkpoints: unknown[];
          interrupted: boolean;
        };
        expect(upgraded.interrupted).toBe(false);
        expect(upgraded.checkpoints).toHaveLength(3);
    });
  });
});

describe("orphan storage sweep", () => {
  const catalogKeyFor = (conn: Record<string, unknown>) => {
    const parts = ["type", "id", "name", "label", "method"].map((k) => (typeof conn[k] === "string" ? (conn[k] as string) : "")).join("|");
    return `opencode-agy-client:catalog-connection:v1:${createHash("sha256").update(parts).digest("hex").slice(0, 16)}`;
  };
  const goodConn = { type: "credential", id: "conn_good", label: "Good", method: "external" };
  const activeOnlyConn = { type: "credential", id: "conn_active_only", label: "Active Only", method: "external" };

  const makeSweepBridge = (directory: string, options?: {
    readonly withScan?: boolean;
    readonly liveSessionIDs?: ReadonlySet<string>;
    readonly ambiguousSessionIDs?: ReadonlySet<string>;
    readonly notFoundSessionIDs?: ReadonlySet<string>;
    readonly integrationGet?: "ok" | "fail" | "absent";
    readonly seed?: (storage: ReturnType<typeof createReloadTestStorage>) => void;
  }) => {
    const base = createReloadTestStorage();
    const storage: any = { ...base, data: base.data };
    if (options?.withScan !== false) {
      storage.scan = async ({ prefix, after, limit }: { readonly prefix: string; readonly after?: string; readonly limit?: number }) => {
        const keys = [...base.data.keys()].filter((k) => k.startsWith(prefix)).sort();
        const start = after ? keys.findIndex((k) => k > after) : 0;
        const from = start === -1 ? keys.length : start;
        const pageSize = Math.min(limit ?? 100, 2);
        const page = keys.slice(from, from + pageSize);
        const next = from + pageSize < keys.length ? page.at(-1) : undefined;
        return { entries: page.map((key) => ({ key, value: base.data.get(key) })), ...(next ? { next } : {}) };
      };
    }
    options?.seed?.(base);
    const ctx: any = {
      location: { directory, project: { id: "proj_sweep" } },
      storage,
      provider: { reload: async () => {} },
      session: {
        get: async ({ sessionID }: { readonly sessionID: string }) => {
          if (options?.ambiguousSessionIDs?.has(sessionID)) throw new Error("session store temporarily unavailable");
          if (options?.notFoundSessionIDs?.has(sessionID)) throw new Error("session not found");
          return options?.liveSessionIDs?.has(sessionID) ? { id: sessionID } : undefined;
        },
      },
      ...(options?.integrationGet === "absent"
        ? {}
        : {
            integration: {
              get: async () => {
                if (options?.integrationGet === "fail") throw new Error("integration store unavailable");
                return { data: { connections: [goodConn] } };
              },
              connection: {
                active: async () => goodConn,
                resolve: async () => ({ credential: { type: "external", methodID: "oauth-personal" } }),
                status: async () => {},
              },
            },
          }),
    };
    const bridge = trackBridge(new AgySessionBridge(ctx, directory, {
      disableHandover: true,
      codeMode: { enabled: false },
      skills: false,
      worktrees: false,
    }));
    return { bridge, storage: base };
  };

  const seedSessionKeys = (storage: ReturnType<typeof createReloadTestStorage>, sessionID: string) => {
    storage.data.set(`opencode-agy-client:session:${sessionID}`, `acp_${sessionID}`);
    storage.data.set(`opencode-agy-client:history:${sessionID}`, { checkpoints: [] });
    storage.data.set(`opencode-agy-client:title:${sessionID}`, { title: "old" });
  };

  test("deletes verified-missing session keys and stale catalog keys while preserving live, in-memory, ambiguous, and valid catalog keys", async () => {
    await withTempDir("agy-orphan-sweep-", async (directory) => {
      const { bridge, storage } = makeSweepBridge(directory, {
        liveSessionIDs: new Set(["ses_live"]),
        ambiguousSessionIDs: new Set(["ses_ambiguous"]),
        notFoundSessionIDs: new Set(["ses_gone"]),
        seed: (s) => {
          seedSessionKeys(s, "ses_orphan");
          seedSessionKeys(s, "ses_live");
          seedSessionKeys(s, "ses_memory_only");
          seedSessionKeys(s, "ses_ambiguous");
          seedSessionKeys(s, "ses_gone");
          s.data.set(catalogKeyFor(goodConn), { version: 1, models: [] });
          s.data.set(catalogKeyFor(activeOnlyConn), { version: 1, models: [] });
          s.data.set("opencode-agy-client:catalog-connection:v1:deadbeefdeadbeef", { version: 1, models: [] });
        },
      });
        (bridge as any).getOrCreateSession("ses_memory_only");
        (bridge as any).activeSourceConnection = activeOnlyConn;
        await bridge.sweepOrphanStorageKeys();
        expect(storage.data.has("opencode-agy-client:session:ses_orphan")).toBe(false);
        expect(storage.data.has("opencode-agy-client:history:ses_orphan")).toBe(false);
        expect(storage.data.has("opencode-agy-client:title:ses_orphan")).toBe(false);
        expect(storage.data.has("opencode-agy-client:session:ses_gone")).toBe(false);
        expect(storage.data.has("opencode-agy-client:session:ses_live")).toBe(true);
        expect(storage.data.has("opencode-agy-client:history:ses_live")).toBe(true);
        expect(storage.data.has("opencode-agy-client:session:ses_memory_only")).toBe(true);
        expect(storage.data.has("opencode-agy-client:session:ses_ambiguous")).toBe(true);
        expect(storage.data.has(catalogKeyFor(goodConn))).toBe(true);
        expect(storage.data.has(catalogKeyFor(activeOnlyConn))).toBe(true);
        expect(storage.data.has("opencode-agy-client:catalog-connection:v1:deadbeefdeadbeef")).toBe(false);
    });
  });

  test("keeps catalog keys when integration.get fails or is unavailable", async () => {
    for (const mode of ["fail", "absent"] as const) {
      await withTempDir("agy-orphan-sweep-catalog-failopen-", async (directory) => {
        const { bridge, storage } = makeSweepBridge(directory, {
          integrationGet: mode,
          seed: (s) => {
            seedSessionKeys(s, "ses_orphan_catalog");
            s.data.set("opencode-agy-client:catalog-connection:v1:deadbeefdeadbeef", { version: 1, models: [] });
          },
        });
          await bridge.sweepOrphanStorageKeys();
          expect(storage.data.has("opencode-agy-client:session:ses_orphan_catalog")).toBe(false);
          expect(storage.data.has("opencode-agy-client:catalog-connection:v1:deadbeefdeadbeef")).toBe(true);
      });
    }
  });

  test("no-ops cleanly when storage.scan is absent", async () => {
    await withTempDir("agy-orphan-sweep-noscan-", async (directory) => {
      const { bridge, storage } = makeSweepBridge(directory, {
        withScan: false,
        seed: (s) => seedSessionKeys(s, "ses_orphan_noscan"),
      });
        await bridge.hydrateCatalog();
        await bridge.sweepOrphanStorageKeys();
        expect(storage.data.has("opencode-agy-client:session:ses_orphan_noscan")).toBe(true);
        expect(storage.data.has("opencode-agy-client:history:ses_orphan_noscan")).toBe(true);
    });
  });
});

describe("server polish shell and push hooks", () => {
  test("hasManualOpenCodeSkills is cached per directory and invalidated by invalidateManualSkillsCache", async () => {
    await withTempDir("agy-manual-skills-cache-", async (root) => {
      let skillListCalls = 0;
      const bridge = minimalTrackedBridge(root, createReloadTestStorage(), { skills: true }, {
        skill: {
          list: async () => {
            skillListCalls += 1;
            return { data: [{ id: "manual-only", description: "Manual skill", autoinvoke: false, path: path.join(root, "SKILL.md") }] };
          },
        },
      });
        expect(await (bridge as any).hasManualOpenCodeSkillsCached(root)).toBe(true);
        expect(await (bridge as any).hasManualOpenCodeSkillsCached(root)).toBe(true);
        expect(skillListCalls).toBe(1);

        bridge.invalidateManualSkillsCache();
        expect(await (bridge as any).hasManualOpenCodeSkillsCached(root)).toBe(true);
        expect(skillListCalls).toBe(2);
    });
  });

  test("buildMcpServers preserves deterministic server order when bridges attach concurrently", async () => {
    await withTempDir("agy-mcp-order-", async (root) => {
      const delaySrv = (name: string, ms: number) => async () => {
        await new Promise((r) => setTimeout(r, ms));
        return { name, type: "http", url: `http://127.0.0.1:1/${name}`, headers: [] };
      };
      const bridge = minimalTrackedBridge(root, createReloadTestStorage(), {
        codeMode: { enabled: true },
        skills: true,
        worktrees: true,
        subagentBroker: {
          buildMcpServer: delaySrv("opencode-subagent", 0),
          revokeSession: async () => {},
        } as any,
      });
      (bridge as any).codeModeHost = { buildMcpServer: delaySrv("code", 30), refreshProxiedMcpNames: async () => [], getProxiedMcpNames: () => [], revokeSession: async () => {}, dispose: async () => {} };
      (bridge as any).skillBridgeHost = { buildMcpServer: delaySrv("opencode-skill", 20), getCatalogGeneration: () => 0, listCatalogSkillsCached: async (cwd: string) => (await (bridge as any).ctx.skill.list({ location: { directory: cwd } })).data, isEnabled: true, revokeSession: async () => {}, dispose: async () => {} };
      (bridge as any).worktreeBridgeHost = { buildMcpServer: delaySrv("opencode-worktree", 10), revokeSession: async () => {}, dispose: async () => {} };
        const res = await (bridge as any).buildMcpServers("ses_order", root, true, "build", true, true, false);
        expect(res.servers.map((s: any) => s.name)).toEqual([
          "code",
          "opencode-skill",
          "opencode-worktree",
          "opencode-subagent",
        ]);
        expect(res.eagerServerNames).toEqual([
          "code",
          "opencode-skill",
          "opencode-worktree",
          "opencode-subagent",
        ]);
    });
  });

  test("extractOpenCodeInstructions caches native rule discovery and invalidates via clearInstructionRuleCache", async () => {
    clearInstructionRuleCache();
    await withTempDir("agy-rule-cache-", async (root) => {
      const repoRoot = path.join(root, "repo");
      const homeDir = path.join(root, "home");
      fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });
      const ruleFile = path.join(repoRoot, "AGENTS.md");
      const ruleContent = "# Project Rules\nAlways run typecheck.";
      fs.writeFileSync(ruleFile, ruleContent);
      const system = [
        { role: "system", text: "base" },
        {
          role: "system",
          metadata: {
            experimental: {
              instructions: [{ key: "core/instructions", text: `Instructions from: ${ruleFile}\n${ruleContent}` }],
            },
          },
        },
      ];
      try {
        const first = await extractOpenCodeInstructionsAsync(system, { cwd: repoRoot, homeDir });
        expect(first).toBeUndefined();

        const readDirSpy = spyOn(fs.promises, "readdir");
        const second = await extractOpenCodeInstructionsAsync(system, { cwd: repoRoot, homeDir });
        expect(second).toBeUndefined();
        expect(readDirSpy).not.toHaveBeenCalled();
        readDirSpy.mockRestore();

        fs.unlinkSync(ruleFile);
        expect(await extractOpenCodeInstructionsAsync(system, { cwd: repoRoot, homeDir })).toBeUndefined();

        clearInstructionRuleCache();
        expect(await extractOpenCodeInstructionsAsync(system, { cwd: repoRoot, homeDir })).toContain("Always run typecheck.");
      } finally {
        clearInstructionRuleCache();
      }
    });
  });

  test("resolveAgentSystem caches per (agentApi, agentID, cwd) and invalidates via invalidateAgentSystemCache", async () => {
    invalidateAgentSystemCache();
    let calls = 0;
    let systemText = "Version 1";
    const api = {
      get: async () => {
        calls += 1;
        return { data: { mode: "primary", system: systemText } };
      },
    };
    try {
      expect(await resolveAgentSystem(api, "builder", "/repo")).toBe("Version 1");
      expect(await resolveAgentSystem(api, "builder", "/repo")).toBe("Version 1");
      expect(calls).toBe(1);

      systemText = "Version 2";
      invalidateAgentSystemCache();
      expect(await resolveAgentSystem(api, "builder", "/repo")).toBe("Version 2");
      expect(calls).toBe(2);
    } finally {
      invalidateAgentSystemCache();
    }
  });
});

describe("Track A startup and session performance", () => {
  test("A5: expired native rule cache serves stale entry while refreshing asynchronously via fs.promises", async () => {
    clearInstructionRuleCache();
    await withTempDir("agy-rule-swr-", async (root) => {
      const repoRoot = path.join(root, "repo");
      const homeDir = path.join(root, "home");
      fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });
      const ruleFile = path.join(repoRoot, "AGENTS.md");
      fs.writeFileSync(ruleFile, "# Rules\nRule content.");
      const system = [
        { role: "system", text: "base" },
        {
          role: "system",
          metadata: {
            experimental: {
              instructions: [{ key: "core/instructions", text: `Instructions from: ${ruleFile}\n# Rules\nRule content.` }],
            },
          },
        },
      ];
      const realNow = Date.now;
      let fakeNow = realNow();
      const nowSpy = spyOn(Date, "now").mockImplementation(() => fakeNow);
      try {
        expect(await extractOpenCodeInstructionsAsync(system, { cwd: repoRoot, homeDir })).toBeUndefined();
        fs.unlinkSync(ruleFile);

        // Advance past 30s TTL; stale entry should be returned without sync readdirSync while async refresh runs.
        fakeNow += 31_000;
        const syncReaddirSpy = spyOn(fs, "readdirSync");
        const staleResult = await extractOpenCodeInstructionsAsync(system, { cwd: repoRoot, homeDir });
        expect(staleResult).toBeUndefined();
        expect(syncReaddirSpy).not.toHaveBeenCalled();
        syncReaddirSpy.mockRestore();

        // Allow async fs.promises refresh to settle, then advance TTL past extractedInstructionsCache.
        await new Promise((r) => setTimeout(r, 50));
        fakeNow += 31_000;
        expect(await extractOpenCodeInstructionsAsync(system, { cwd: repoRoot, homeDir })).toContain("Rule content.");
      } finally {
        nowSpy.mockRestore();
        clearInstructionRuleCache();
      }
    });
  });

  test("A5b: expired native rule cache matches deleted rule file through symlinked parent directory", async () => {
    clearInstructionRuleCache();
    await withTempDir("agy-rule-symlink-", async (root) => {
      const realRepo = path.join(root, "real-repo");
      const linkRepo = path.join(root, "link-repo");
      const homeDir = path.join(root, "home");
      fs.mkdirSync(path.join(realRepo, ".git"), { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });
      const realRuleFile = path.join(realRepo, "AGENTS.md");
      const linkRuleFile = path.join(linkRepo, "AGENTS.md");
      fs.writeFileSync(realRuleFile, "# Rules\nRule content.");
      fs.symlinkSync(realRepo, linkRepo, process.platform === "win32" ? "junction" : "dir");
      const system = [
        { role: "system", text: "base" },
        {
          role: "system",
          metadata: {
            experimental: {
              instructions: [{ key: "core/instructions", text: `Instructions from: ${linkRuleFile}\n# Rules\nRule content.` }],
            },
          },
        },
      ];
      const realNow = Date.now;
      let fakeNow = realNow();
      const nowSpy = spyOn(Date, "now").mockImplementation(() => fakeNow);
      try {
        expect(await extractOpenCodeInstructionsAsync(system, { cwd: linkRepo, homeDir })).toBeUndefined();
        fs.unlinkSync(realRuleFile);

        fakeNow += 31_000;
        expect(await extractOpenCodeInstructionsAsync(system, { cwd: linkRepo, homeDir })).toBeUndefined();
      } finally {
        nowSpy.mockRestore();
        clearInstructionRuleCache();
      }
    });
  });
});

describe("Code Mode live inner tool streaming", () => {
  test("normalizeToolDisplayName uses dotted names for Code Mode tools and forwarded MCP tools", () => {
    expect(normalizeToolDisplayName("mcp_code_execute")).toBe("execute");
    expect(normalizeToolDisplayName("mcp_code_wait")).toBe("code.wait");
    expect(normalizeToolDisplayName("mcp_code_cancel")).toBe("code.cancel");
    expect(normalizeToolDisplayName("mcp_opencode-memory_memory_context")).toBe("opencode-memory.memory_context");
    expect(normalizeToolDisplayName("mcp_context7_query-docs")).toBe("context7.query-docs");
    expect(normalizeToolDisplayName("mcp_opencode-skill_load")).toBe("skill");
    expect(normalizeToolDisplayName("mcp_opencode-subagent_run")).toBe("subagent");
  });

  test("handleCodeModeToolEvent streams providerExecuted inner parts and settles on detach", async () => {
    await withTempDir("agy-cm-live-turn-", async (root) => {
      const bridge = trackBridge(createReloadTestBridge({
        directory: root,
        storage: createReloadTestStorage(),
        session: { get: async () => ({}), wait: async () => {} },
      }));
        const session = (bridge as any).getOrCreateSession("ses_cm_turn_live");
        const parts: any[] = [];
        session.activeTurn = makeTestActiveTurn({ modelID: "gemini-4-neon", controller: { enqueue: (part: any) => parts.push(part) }, codeModeExecutions: new Map() });
        (bridge as any).handleCodeModeToolEvent({ sessionID: "ses_cm_turn_live", executionId: "exec-9", event: "start", callId: 1, tool: "read", status: "running", input: { path: "README.md" } });
        (bridge as any).handleCodeModeToolEvent({ sessionID: "ses_cm_turn_live", executionId: "exec-9", event: "end", callId: 1, tool: "read", status: "completed", input: { path: "README.md" }, durationMs: 7 });
        (bridge as any).handleCodeModeToolEvent({ sessionID: "ses_cm_turn_live", executionId: "exec-9", event: "detach" });
        const calls = parts.filter((part) => part.type === "tool-call");
        expect(calls).toHaveLength(1);
        expect(calls[0].toolName).toBe("read");
        expect(calls[0].toolCallId).toBe("cm_exec-9_1");
        expect(calls[0].providerExecuted).toBe(true);
        const results = parts.filter((part) => part.type === "tool-result");
        expect(results).toHaveLength(1);
        expect(results[0].result).toEqual({ type: "text", value: "Completed in 7ms" });
        expect(session.activeTurn.codeModeExecutions.size).toBe(0);
        session.activeTurn = undefined;
    });
  });

  test("handleCodeModeToolEvent streams inner search as codemode_search and normalizes server to namespace", async () => {
    await withTempDir("agy-cm-search-turn-", async (root) => {
      const bridge = trackBridge(createReloadTestBridge({
        directory: root,
        storage: createReloadTestStorage(),
        session: { get: async () => ({}), wait: async () => {} },
      }));
        const session = (bridge as any).getOrCreateSession("ses_cm_search_live");
        const parts: any[] = [];
        session.activeTurn = makeTestActiveTurn({ modelID: "gemini-4-neon", controller: { enqueue: (part: any) => parts.push(part) }, codeModeExecutions: new Map() });
        (bridge as any).handleCodeModeToolEvent({ sessionID: "ses_cm_search_live", executionId: "exec-search", event: "start", callId: 1, tool: "search", status: "running", input: { server: "opencode-memory", query: "sessions" } });
        (bridge as any).handleCodeModeToolEvent({ sessionID: "ses_cm_search_live", executionId: "exec-search", event: "start", callId: 2, tool: "search", status: "running", input: { server: "opencode-memory", namespace: "explicit-ns", query: "sessions" } });
        const calls = parts.filter((part) => part.type === "tool-call");
        expect(calls).toHaveLength(2);
        expect(calls[0].toolName).toBe("codemode_search");
        expect(JSON.parse(calls[0].input)).toEqual({ server: "opencode-memory", query: "sessions", namespace: "opencode-memory" });
        expect(calls[1].toolName).toBe("codemode_search");
        expect(JSON.parse(calls[1].input).namespace).toBe("explicit-ns");
        (bridge as any).handleCodeModeToolEvent({ sessionID: "ses_cm_search_live", executionId: "exec-search", event: "detach" });
        session.activeTurn = undefined;
    });
  });

  test("closePendingToolsOnAbort settles open inner Code Mode calls with error results and clears executions", async () => {
    await withTempDir("agy-cm-abort-turn-", async (root) => {
      const bridge = trackBridge(createReloadTestBridge({
        directory: root,
        storage: createReloadTestStorage(),
        session: { get: async () => ({}), wait: async () => {} },
      }));
        const session = (bridge as any).getOrCreateSession("ses_cm_turn_abort");
        const parts: any[] = [];
        session.activeTurn = makeTestActiveTurn({ modelID: "gemini-4-neon", controller: { enqueue: (part: any) => parts.push(part) }, codeModeExecutions: new Map() });
        (bridge as any).handleCodeModeToolEvent({ sessionID: "ses_cm_turn_abort", executionId: "exec-abort", event: "start", callId: 1, tool: "read", status: "running", input: { path: "README.md" } });
        (bridge as any).closePendingToolsOnAbort(session.activeTurn, () => ({ status: "cancelled", message: "Tool call cancelled before completion." }));
        const results = parts.filter((part) => part.type === "tool-result");
        expect(results).toHaveLength(1);
        expect(results[0].toolCallId).toBe("cm_exec-abort_1");
        expect(results[0].toolName).toBe("read");
        expect(results[0].isError).toBe(true);
        expect(results[0].result).toEqual({ status: "cancelled", message: "Tool call cancelled before completion." });
        expect(session.activeTurn.codeModeExecutions.size).toBe(0);
        session.activeTurn = undefined;
    });
  });
});

describe("bridge interaction gaps: title races, deferred restart flush, append-true matrix", () => {
  const tick = async () => { for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };
  const settle = async (ms = 10) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const countOccurrences = (text: string, needle: string) => text.split(needle).length - 1;

  test("Item 9: forked child inherits parent ACP title as auto title and user-renamed title as user title", async () => {
    await withTempDir("agy-item9-fork-title-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge, storage } = harness;
      const updateCalls: string[] = [];
      (bridge as any).ctx.session.update = async ({ title }: any) => { updateCalls.push(String(title)); };
        const parent = (bridge as any).getOrCreateSession("ses_title_parent");
        parent.lastAcpTitle = "Parent ACP Title";
        const child = (bridge as any).getOrCreateSession("ses_title_child");
        await bridge.hydrateTitleState(child, "", "ses_title_parent");
        expect(child.userRenamedTitle).toBeUndefined();
        expect(child.lastAcpTitle).toBeUndefined();
        expect(child.lastAutoTitle).toBe("Parent ACP Title");
        expect(storage.data.get("opencode-agy-client:title:ses_title_child")).toEqual({ autoTitle: "Parent ACP Title" });
        (bridge as any).handleAcpUpdate(child, { sessionUpdate: "session_info_update", title: "Child Diverged Title" });
        expect(child.lastAcpTitle).toBe("Child Diverged Title");
        expect(updateCalls).toContain("Child Diverged Title");
        await tick();
        expect(storage.data.get("opencode-agy-client:title:ses_title_child")).toEqual({ acpTitle: "Child Diverged Title", autoTitle: "Parent ACP Title" });

        const renamedParent = (bridge as any).getOrCreateSession("ses_title_renamed_parent");
        renamedParent.userRenamedTitle = "Parent User Title";
        const renamedChild = (bridge as any).getOrCreateSession("ses_title_renamed_child");
        await bridge.hydrateTitleState(renamedChild, "", "ses_title_renamed_parent");
        expect(renamedChild.userRenamedTitle).toBe("Parent User Title");
        expect(renamedChild.lastAutoTitle).toBeUndefined();
        expect(storage.data.get("opencode-agy-client:title:ses_title_renamed_child")).toEqual({ userRenamed: "Parent User Title" });

        await (bridge as any).inheritForkedSessionState("ses_title_eager_child", "ses_title_parent");
        expect(storage.data.get("opencode-agy-client:title:ses_title_eager_child")).toEqual({ autoTitle: "Parent ACP Title" });
        await (bridge as any).inheritForkedSessionState("ses_title_eager_renamed", "ses_title_renamed_parent");
        expect(storage.data.get("opencode-agy-client:title:ses_title_eager_renamed")).toEqual({ userRenamed: "Parent User Title" });
    });
  });

  test("Item 9: cross-session markAutoTitle does not discard a genuine rename in another session", async () => {
    await withTempDir("agy-item9-auto-title-scope-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
        const other = (bridge as any).getOrCreateSession("ses_b");
        bridge.markAutoTitle("ses_a", "Duplicate prompt");
        expect((bridge as any).recentAutoTitles.has("Duplicate prompt")).toBe(false);
        expect((bridge as any).recentAutoTitles.has("ses_a\0Duplicate prompt")).toBe(true);
        bridge.handleSessionRenamed("ses_b", "Duplicate prompt");
        expect(other.userRenamedTitle).toBe("Duplicate prompt");
        expect((bridge as any).getOrCreateSession("ses_a").lastAutoTitle).toBe("Duplicate prompt");
    });
  });

  test("Item 9: concurrent user rename during in-flight pushAcpTitle re-applies the user title", async () => {
    await withTempDir("agy-item9-push-rename-race-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge, storage } = harness;
      const updateCalls: string[] = [];
      let releaseFirst: () => void = () => {};
      const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
      (bridge as any).ctx.session.update = async ({ title }: any) => {
        updateCalls.push(String(title));
        if (updateCalls.length === 1) await firstGate;
      };
      const sid = "ses_push_rename_race";
        const s = (bridge as any).getOrCreateSession(sid);
        (bridge as any).pushAcpTitle(s, "ACP Title In Flight", true);
        expect(updateCalls).toEqual(["ACP Title In Flight"]);
        bridge.handleSessionRenamed(sid, "User Chosen Title");
        expect(s.userRenamedTitle).toBe("User Chosen Title");
        releaseFirst();
        await tick();
        await settle(10);
        expect(s.userRenamedTitle).toBe("User Chosen Title");
        expect(s.lastTitleSent).toBeUndefined();
        expect(updateCalls).toEqual(["ACP Title In Flight", "User Chosen Title"]);
        expect(storage.data.get(`opencode-agy-client:title:${sid}`)).toEqual({ userRenamed: "User Chosen Title" });
    });
  });

  test("Item 9: deleteSession followed by late saveTitleState leaves no stored title", async () => {
    await withTempDir("agy-item9-delete-title-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge, storage } = harness;
      const sid = "ses_deleted_title";
        const s = (bridge as any).getOrCreateSession(sid);
        s.lastAutoTitle = "Before Delete";
        bridge.saveTitleState(sid, { autoTitle: "Before Delete" });
        await tick();
        expect(storage.data.get(`opencode-agy-client:title:${sid}`)).toEqual({ autoTitle: "Before Delete" });
        await bridge.deleteSession(sid);
        expect(storage.data.has(`opencode-agy-client:title:${sid}`)).toBe(false);
        bridge.saveTitleState(sid, { acpTitle: "Late ACP Title", autoTitle: "Late Auto", userRenamed: "Late User" });
        await tick();
        expect(storage.data.has(`opencode-agy-client:title:${sid}`)).toBe(false);
    });
  });

  test("Item 10: deferred restart waiting plus buffered flush sends both notices in one turn", async () => {
    await withTempDir("agy-item10-deferred-flush-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      const sid = "ses_deferred_flush";
      const syntheticCalls: any[] = [];
      (bridge as any).ctx.session.synthetic = async (input: any) => { syntheticCalls.push(input); };
      (bridge as any).bridgeOptions.batchFlushGraceMs = 0;
        const s = (bridge as any).getOrCreateSession(sid);
        s.deferredRestartWaiting = true;
        s.deferredRestartNoticeText = "The server restarted while you were working. Continue from where you left off without repeating completed work.";
        s.bufferedBackgroundResults = ['<background-result kind="subagent">buffered-result-xyz</background-result>'];
        bridge.notifySubagentRunsDrained(sid);
        expect(s.pendingBatchFlush).toBe(true);
        expect(syntheticCalls).toHaveLength(1);
        expect(syntheticCalls[0]?.text).toBe("[opencode-agy-client:batch-flush]");
        const model = bridge.createLanguageModel("gemini-4-neon");
        const { stream } = await model.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "[opencode-agy-client:batch-flush]" }] }],
          headers: primaryHeaders(sid, "build"),
        } as any);
        await drainStream(stream);
        const text = promptText(harness.promptCalls);
        expect(text).toContain("The server restarted while you were working");
        expect(text).toContain("buffered-result-xyz");
        expect(s.deferredRestartWaiting).toBeFalsy();
    });
  });
  test("Item 12: append-true handleSessionMoved inside and outside root fresh-appends once without prompt duplication", async () => {
    await withTempDir("agy-item12-append-moved-", async (directory) => {
      const harness = createAg151Harness(directory, { supportsSystemPromptAppend: true });
      const insideID = "ses_append_moved_inside";
      const outsideID = "ses_append_moved_outside";
      const alphaOptions = { [ACP_PROVIDER_ID]: { agent: "alpha", agentSystem: "ALPHA CUSTOM SYSTEM", instructions: "SESSION INSTRUCTIONS" } };
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const runTurn = async (sid: string) => {
          const { stream } = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "alpha"), providerOptions: alphaOptions } as any);
          await drainStream(stream);
        };
        const assertFreshAppend = (promptSliceFrom: number) => {
          const append = String(harness.newSessionCalls[harness.newSessionCalls.length - 1]?.[1]?.antigravity?.systemPrompt?.append ?? "");
          expect(append).toContain("[Active OpenCode agent: alpha]");
          expect(append).toContain("ALPHA CUSTOM SYSTEM");
          expect(append).toContain("SESSION INSTRUCTIONS");
          expect(countOccurrences(append, "[Active OpenCode agent: alpha]")).toBe(1);
          expect(countOccurrences(append, "[OpenCode session instructions]")).toBe(1);
          const text = promptText(harness.promptCalls.slice(promptSliceFrom));
          expect(text).not.toContain("[Active OpenCode agent:");
          expect(text).not.toContain("ALPHA CUSTOM SYSTEM");
          expect(text).not.toContain("[OpenCode session instructions]");
          expect(text).not.toContain("SESSION INSTRUCTIONS");
        };
        await runTurn(insideID);
        expect(harness.newSessionCalls).toHaveLength(1);
        assertFreshAppend(0);
        const insideDir = path.join(directory, "nested-move");
        fs.mkdirSync(insideDir, { recursive: true });
        await harness.bridge.handleSessionMoved(insideID, insideDir);
        expect((harness.bridge as any).sessions.get(insideID)?.cwd).toBe(insideDir);
        const insidePromptFrom = harness.promptCalls.length;
        const insideNewFrom = harness.newSessionCalls.length;
        await runTurn(insideID);
        expect(harness.newSessionCalls).toHaveLength(insideNewFrom + 1);
        assertFreshAppend(insidePromptFrom);

        await runTurn(outsideID);
        const outsideDir = path.join(path.dirname(directory), "agy-item12-outside-move");
        await harness.bridge.handleSessionMoved(outsideID, outsideDir);
        expect((harness.bridge as any).sessions.has(outsideID)).toBe(false);
        const outsidePromptFrom = harness.promptCalls.length;
        const outsideNewFrom = harness.newSessionCalls.length;
        await runTurn(outsideID);
        expect(harness.newSessionCalls).toHaveLength(outsideNewFrom + 1);
        assertFreshAppend(outsidePromptFrom);
    });
  });

  test("Item 12: append-true two-bridge shared-storage reload resumes without duplicate append and survives compact", async () => {
    await withTempDir("agy-item12-append-two-bridge-", async (directory) => {
      const storage = createStorage();
      const promptCalls: PromptCall[] = [];
      const newSessionCalls: any[] = [];
      const resumeSessionCalls: any[] = [];
      let seq = 0;
      const createProc = (procOptions: any): any => {
        const handlers = { onUpdate: procOptions?.onUpdate, onExit: procOptions?.onExit };
        const proc: any = makeFakeAcpProc({
          agentVersion: "1.5.31",
          supportsSystemPromptAppend: () => true,
          initialize: async () => ({ agentInfo: { version: "1.5.31" } }),
          withAuthRetry: async (fn: () => Promise<any>) => await fn(),
          newSession: async (...args: any[]) => { newSessionCalls.push(args); return { sessionId: `acp-${++seq}`, models: { currentModelId: "gemini-4-neon" } }; },
          resumeSession: async (...args: any[]) => { resumeSessionCalls.push(args); return { sessionId: args[0], models: { currentModelId: "gemini-4-neon" } }; },
          forkSession: async () => ({ sessionId: `acp-fork-${++seq}`, models: { currentModelId: "gemini-4-neon" } }),
          prompt: async (sessionId: string, blocks: ReadonlyArray<any>) => {
            promptCalls.push({ sessionId, blocks });
            handlers.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Completed" } });
            return { stopReason: "end_turn" };
          },
          rebindHandlers: (next: any) => Object.assign(handlers, next),
          dispose: async () => { if (proc.isClosed) return; proc.isClosed = true; handlers.onExit?.(0, null, ""); }
        });
        return proc;
      };
      const makeBridge = () => minimalTrackedBridge(directory, storage, { createProc }, {
        session: { get: async ({ sessionID }: any) => ({ id: sessionID, location: { directory } }), context: async () => [] },
        skill: { list: async () => ({ location: { directory }, data: [] }) },
      });
      const sid = "ses_two_bridge_append";
      const alphaOptions = { [ACP_PROVIDER_ID]: { agent: "alpha", agentSystem: "ALPHA CUSTOM SYSTEM", instructions: "SESSION INSTRUCTIONS" } };
      const bridge1 = makeBridge();
      let bridge2: AgySessionBridge | undefined;
        const model1 = bridge1.createLanguageModel("gemini-4-neon");
        const first = await model1.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "alpha"), providerOptions: alphaOptions } as any);
        await drainStream(first.stream);
        expect(newSessionCalls).toHaveLength(1);
        const firstAppend = String(newSessionCalls[0][1]?.antigravity?.systemPrompt?.append ?? "");
        expect(firstAppend).toContain("[Active OpenCode agent: alpha]");
        expect(firstAppend).toContain("SESSION INSTRUCTIONS");
        expect(promptText(promptCalls.slice(0, 1))).not.toContain("[Active OpenCode agent:");
        await bridge1.disposeSessionProcess(sid);
        await bridge1.disposeAll({ allowHandover: false });

        bridge2 = makeBridge();
        const model2 = bridge2.createLanguageModel("gemini-4-neon");
        const secondPrompt = [...userPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "next" }] }];
        const beforeResume = promptCalls.length;
        const second = await model2.doStream({ prompt: secondPrompt, headers: primaryHeaders(sid, "alpha"), providerOptions: alphaOptions } as any);
        await drainStream(second.stream);
        expect(resumeSessionCalls).toHaveLength(1);
        expect(resumeSessionCalls[0][2]?.antigravity?.systemPrompt).toBeUndefined();
        const resumedText = promptText(promptCalls.slice(beforeResume));
        expect(resumedText).toContain("next");
        expect(resumedText).not.toContain("[Active OpenCode agent:");
        expect(resumedText).not.toContain("ALPHA CUSTOM SYSTEM");
        expect(resumedText).not.toContain("[OpenCode session instructions]");
        expect(resumedText).not.toContain("SESSION INSTRUCTIONS");

        const s2 = (bridge2 as any).sessions.get(sid);
        expect(s2.systemPromptAppendedAgent).toBe("alpha");
        s2.availableCommands = new Set(["compact"]);
        expect((await bridge2.compactSession(sid)).compacted).toBe(true);
        const beforeThird = promptCalls.length;
        const thirdPrompt = [...secondPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "again" }] }];
        const third = await model2.doStream({ prompt: thirdPrompt, headers: primaryHeaders(sid, "alpha"), providerOptions: alphaOptions } as any);
        await drainStream(third.stream);
        const thirdText = promptText(promptCalls.slice(beforeThird));
        expect(thirdText).not.toContain("[Active OpenCode agent:");
        expect(thirdText).not.toContain("ALPHA CUSTOM SYSTEM");
        expect(thirdText).not.toContain("[OpenCode session instructions]");
        expect(thirdText).not.toContain("SESSION INSTRUCTIONS");
    });
  });
  test("Item 12: append-true steer pivot under custom alpha does not duplicate agent or instruction blocks", async () => {
    await withTempDir("agy-item12-append-steer-", async (directory) => {
      let markFirstStarted: () => void = () => {};
      const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
      let releaseFirstTool: () => void = () => {};
      const firstGate = new Promise<void>((resolve) => { releaseFirstTool = resolve; });
      const harness = createBridgeHarness(directory, {
        onPrompt: async ({ callIndex, sessionId, handlers, registerCancel }) => {
          handlers.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: callIndex === 1 ? "working" : "Completed" } });
          if (callIndex !== 1) return { stopReason: "end_turn" };
          const toolCallId = "tc_append_steer";
          handlers.onUpdate?.(sessionId, { sessionUpdate: "tool_call", toolCallId, name: "read", title: "Read README.md", rawInput: { path: "README.md" } });
          const cancelled = new Promise<any>((resolve) => { registerCancel(() => resolve({ stopReason: "cancelled" })); });
          markFirstStarted();
          await firstGate;
          handlers.onUpdate?.(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "completed", rawOutput: "done" });
          return await cancelled;
        },
      });
      const { bridge } = harness;
      const sid = "ses_append_steer";
      const bridgeAny = bridge as any;
      const origCreate = bridgeAny.createProcFn.bind(bridge);
      bridgeAny.createProcFn = (opts: any) => { const p = origCreate(opts); p.supportsSystemPromptAppend = () => true; return p; };
        const model = bridge.createLanguageModel("gemini-4-neon");
        const alphaOptions = { [ACP_PROVIDER_ID]: { agent: "alpha", agentSystem: "ALPHA CUSTOM SYSTEM", instructions: "SESSION INSTRUCTIONS" } };
        const first = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "alpha"), providerOptions: alphaOptions } as any);
        const drainFirst = drainStream(first.stream);
        await firstStarted;
        const s = bridgeAny.getOrCreateSession(sid);
        expect(s.systemPromptAppendedAgent).toBe("alpha");
        const firstText = promptText(harness.promptCalls.slice(0, 1));
        expect(firstText).not.toContain("[Active OpenCode agent:");
        expect(firstText).not.toContain("ALPHA CUSTOM SYSTEM");
        expect(firstText).not.toContain("SESSION INSTRUCTIONS");
        const turn1 = s.activeTurn;
        bridge.handleInboxEvent({ type: "session.inbox.enqueued", data: { sessionID: sid, inboxID: "M-append-steer", item: { type: "user", delivery: "steer" } } });
        await settle(5);
        expect(turn1?.steerPivotFired).toBeUndefined();
        releaseFirstTool();
        await settle(25);
        expect(turn1?.steerPivotFired).toBe(true);
        await drainFirst;
        const beforeSecond = harness.promptCalls.length;
        const secondPrompt = [userPrompt[0], { role: "assistant", content: [{ type: "text", text: "working" }] }, { role: "user", content: [{ type: "text", text: "Steered prompt" }] }];
        const second = await model.doStream({ prompt: secondPrompt, headers: primaryHeaders(sid, "alpha"), providerOptions: alphaOptions } as any);
        await drainStream(second.stream);
        const secondText = promptText(harness.promptCalls.slice(beforeSecond));
        expect(secondText).toContain("Steered prompt");
        expect(secondText).not.toContain("[Active OpenCode agent:");
        expect(secondText).not.toContain("ALPHA CUSTOM SYSTEM");
        expect(secondText).not.toContain("[OpenCode session instructions]");
        expect(secondText).not.toContain("SESSION INSTRUCTIONS");
    });
  });

  test("Item 12: append-true external-history handoff on resume delivers trailing turns without duplication", async () => {
    await withTempDir("agy-item12-append-external-", async (directory) => {
      const harness = createAg151Harness(directory, { supportsSystemPromptAppend: true });
      const sid = "ses_append_external";
      const alphaOptions = { [ACP_PROVIDER_ID]: { agent: "alpha", agentSystem: "ALPHA CUSTOM SYSTEM", instructions: "SESSION INSTRUCTIONS" } };
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const first = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "alpha"), providerOptions: alphaOptions } as any);
        await drainStream(first.stream);
        expect(harness.newSessionCalls).toHaveLength(1);
        await harness.bridge.disposeSessionProcess(sid);
        const beforeResume = harness.promptCalls.length;
        const externalPrompt = [
          ...userPrompt,
          { role: "assistant", content: [{ type: "text", text: "Completed" }] },
          { role: "assistant", content: [{ type: "text", text: "external reply" }] },
          { role: "user", content: [{ type: "text", text: "next after external" }] },
        ];
        const second = await model.doStream({ prompt: externalPrompt, headers: primaryHeaders(sid, "alpha"), providerOptions: alphaOptions } as any);
        await drainStream(second.stream);
        expect(harness.resumeSessionCalls).toHaveLength(1);
        expect(harness.resumeSessionCalls[0][2]?.antigravity?.systemPrompt).toBeUndefined();
        const text = promptText(harness.promptCalls.slice(beforeResume));
        expect(text).toContain("external reply");
        expect(text).toContain("next after external");
        expect(text).not.toContain("[Active OpenCode agent:");
        expect(text).not.toContain("ALPHA CUSTOM SYSTEM");
        expect(text).not.toContain("[OpenCode session instructions]");
        expect(text).not.toContain("SESSION INSTRUCTIONS");
    });
  });

  test("Item 12: append-true mid-session skill catalog change applies live and on resume append", async () => {
    await withTempDir("agy-item12-append-skills-", async (directory) => {
      const harness = createAg151Harness(directory, { supportsSystemPromptAppend: true, builtins: true });
      const sid = "ses_append_skill_catalog";
      const entry = (id: string) => ({ id, description: `${id} description` });
      const optionsFor = (skills: ReturnType<typeof entry>[]) => ({ [ACP_PROVIDER_ID]: { instructions: "SESSION INSTRUCTIONS", skills } });
        (harness.bridge as any).ctx.skill.list = async ({ location }: any) => ({ location, data: listSkillCatalog(location.directory) });
        (harness.bridge as any).skillBridgeHost.invalidateSkillCache = () => {};
        writeSkill(directory, "skill-one");
        harness.bridge.setSessionSkills(sid, [entry("skill-one")]);
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const first = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build"), providerOptions: optionsFor([entry("skill-one")]) } as any);
        await drainStream(first.stream);
        expect(harness.newSessionCalls).toHaveLength(1);
        const firstAppend = String(harness.newSessionCalls[0][1]?.antigravity?.systemPrompt?.append ?? "");
        expect(firstAppend).toContain("skill-one");
        expect(firstAppend).toContain("SESSION INSTRUCTIONS");
        expect(promptText(harness.promptCalls.slice(0, 1))).not.toContain("skill-one description");

        writeSkill(directory, "skill-two");
        harness.bridge.invalidateSkillCache();
        harness.bridge.setSessionSkills(sid, [entry("skill-one"), entry("skill-two")]);
        const beforeLive = harness.promptCalls.length;
        const livePrompt = [...userPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "next" }] }];
        const live = await model.doStream({ prompt: livePrompt, headers: primaryHeaders(sid, "build"), providerOptions: optionsFor([entry("skill-one"), entry("skill-two")]) } as any);
        await drainStream(live.stream);
        const liveText = promptText(harness.promptCalls.slice(beforeLive));
        expect(harness.resumeSessionCalls).toHaveLength(0);
        expect(liveText).toContain("[OpenCode session instructions]");
        expect(liveText).toContain("skill-two");
        expect(liveText).not.toContain("SESSION INSTRUCTIONS");

        await harness.bridge.disposeSessionProcess(sid);
        writeSkill(directory, "skill-three");
        harness.bridge.invalidateSkillCache();
        harness.bridge.setSessionSkills(sid, [entry("skill-one"), entry("skill-two"), entry("skill-three")]);
        const beforeResume = harness.promptCalls.length;
        const resumePrompt = [...livePrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "again" }] }];
        const resumed = await model.doStream({ prompt: resumePrompt, headers: primaryHeaders(sid, "build"), providerOptions: optionsFor([entry("skill-one"), entry("skill-two"), entry("skill-three")]) } as any);
        await drainStream(resumed.stream);
        expect(harness.resumeSessionCalls).toHaveLength(1);
        const resumeAppend = String(harness.resumeSessionCalls[0][2]?.antigravity?.systemPrompt?.append ?? "");
        expect(resumeAppend).toContain("skill-three");
        const resumedText = promptText(harness.promptCalls.slice(beforeResume));
        expect(resumedText).toContain("again");
        expect(resumedText).not.toContain("[OpenCode session instructions]");
        expect(resumedText).not.toContain("skill-three description");
    });
  });

  test("Item 12: append-true custom primary via ctx.agent.get stored fallback without providerOptions.agentSystem", async () => {
    await withTempDir("agy-item12-append-agent-fallback-", async (directory) => {
      const harness = createAg151Harness(directory, { supportsSystemPromptAppend: true });
      const sid = "ses_append_agent_fallback";
        (harness.bridge as any).ctx.agent = {
          get: async ({ agentID }: any) => agentID === "alpha" ? { data: { mode: "primary", system: "ALPHA FALLBACK SYSTEM" } } : undefined,
        };
        harness.bridge.setSessionAgent(sid, "alpha");
        harness.bridge.setSessionInstructions(sid, "SESSION INSTRUCTIONS");
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const first = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "alpha") } as any);
        await drainStream(first.stream);
        expect(harness.newSessionCalls).toHaveLength(1);
        const append = String(harness.newSessionCalls[0][1]?.antigravity?.systemPrompt?.append ?? "");
        expect(append).toContain("[Active OpenCode agent: alpha]");
        expect(append).toContain("ALPHA FALLBACK SYSTEM");
        expect(append).toContain("SESSION INSTRUCTIONS");
        const firstText = promptText(harness.promptCalls.slice(0, 1));
        expect(firstText).not.toContain("[Active OpenCode agent:");
        expect(firstText).not.toContain("ALPHA FALLBACK SYSTEM");
        expect(firstText).not.toContain("SESSION INSTRUCTIONS");
        expect((harness.bridge as any).sessions.get(sid).systemPromptAppendedAgent).toBe("alpha");

        await harness.bridge.disposeSessionProcess(sid);
        const beforeResume = harness.promptCalls.length;
        const secondPrompt = [...userPrompt, { role: "assistant", content: [{ type: "text", text: "Completed" }] }, { role: "user", content: [{ type: "text", text: "next" }] }];
        const second = await model.doStream({ prompt: secondPrompt, headers: primaryHeaders(sid, "alpha") } as any);
        await drainStream(second.stream);
        expect(harness.resumeSessionCalls).toHaveLength(1);
        expect(harness.resumeSessionCalls[0][2]?.antigravity?.systemPrompt).toBeUndefined();
        const resumedText = promptText(harness.promptCalls.slice(beforeResume));
        expect(resumedText).not.toContain("[Active OpenCode agent:");
        expect(resumedText).not.toContain("ALPHA FALLBACK SYSTEM");
        expect(resumedText).not.toContain("SESSION INSTRUCTIONS");
    });
  });
});

describe("warm ACP proc handoff, retire fast path, and idle reap cache clearing", () => {
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  function instrumentProcs(harness: ReturnType<typeof createBridgeHarness>) {
    const bridge: any = harness.bridge;
    const original = bridge.createProcFn.bind(bridge);
    const procs: any[] = [];
    const createOpts: any[] = [];
    const rebinds: any[] = [];
    const counts = { init: 0 };
    bridge.createProcFn = (opts: any) => {
      createOpts.push(opts);
      const p = original(opts);
      procs.push(p);
      const origInit = p.initialize.bind(p);
      p.initialize = async (...args: any[]) => { counts.init += 1; return origInit(...args); };
      const origDispose = p.dispose.bind(p);
      p.dispose = async (...args: any[]) => { p.isClosed = true; return origDispose(...args); };
      const origRebind = typeof p.rebindHandlers === "function" ? p.rebindHandlers.bind(p) : undefined;
      if (origRebind) p.rebindHandlers = (next: any) => { rebinds.push(next); return origRebind(next); };
      return p;
    };
    return { procs, counts, createOpts, rebinds };
  }

  function patchBinary(bridge: any, extra?: Record<string, unknown>) {
    bridge.bridgeOptions = {
      ...(bridge.bridgeOptions ?? {}),
      resolveBinaryDiagnostic: () => ({ path: "C:\\tools\\agy.exe", error: null }),
      ...(extra ?? {}),
    };
    bridge.cachedBinaryDiagnostic = undefined;
    bridge.binaryDiagnosticPromise = undefined;
  }

  test("catalog probe parks a warm proc and the first turn claims it without a second spawn or initialize", async () => {
    await withTempDir("agy-warm-handoff-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      const anyBridge: any = bridge;
      const { procs, counts } = instrumentProcs(harness);
      patchBinary(anyBridge);
      const sid = "ses_warm_handoff";
        expect(await bridge.probeCatalogAndHealth({ force: true })).toEqual({ status: "ok" });
        expect(procs).toHaveLength(1);
        expect(counts.init).toBe(1);
        expect(procs[0].isClosed).toBe(false);
        expect(anyBridge.warmProc?.proc).toBe(procs[0]);

        const model = bridge.createLanguageModel("gemini-4-neon");
        const { stream } = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build") } as any);
        await drainStream(stream);

        expect(procs).toHaveLength(1);
        expect(counts.init).toBe(1);
        expect(anyBridge.warmProc).toBeUndefined();
        expect(anyBridge.sessions.get(sid).proc).toBe(procs[0]);
        expect(harness.promptCalls).toHaveLength(1);
    });
  });

  test("catalog probe passes onElicitationRequest so the parked warm proc advertises elicitation and the claimed rebound handler routes to the live session", async () => {
    await withTempDir("agy-warm-elicit-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      const anyBridge: any = bridge;
      const { procs, counts, createOpts, rebinds } = instrumentProcs(harness);
      patchBinary(anyBridge);
      const sid = "ses_warm_elicit";
        expect(await bridge.probeCatalogAndHealth({ force: true })).toEqual({ status: "ok" });
        expect(procs).toHaveLength(1);
        expect(counts.init).toBe(1);
        expect(anyBridge.warmProc?.proc).toBe(procs[0]);

        const probeOpts = createOpts[0];
        expect(typeof probeOpts?.onElicitationRequest).toBe("function");
        expect(await probeOpts.onElicitationRequest({})).toEqual({ action: "cancel" });

        const model = bridge.createLanguageModel("gemini-4-neon");
        const { stream } = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build") } as any);
        await drainStream(stream);

        expect(procs).toHaveLength(1);
        expect(counts.init).toBe(1);
        expect(anyBridge.warmProc).toBeUndefined();
        expect(anyBridge.sessions.get(sid).proc).toBe(procs[0]);

        const rebound = [...rebinds].reverse().find((entry) => typeof entry?.onElicitationRequest === "function");
        expect(rebound?.onElicitationRequest).toBeDefined();
        expect(rebound.onElicitationRequest).not.toBe(probeOpts.onElicitationRequest);

        const formsBefore = harness.createdForms.length;
        const pending = rebound.onElicitationRequest({
          mode: "form",
          message: "Pick an option",
          requestedSchema: { type: "object", properties: { choice: { type: "string", title: "Choice" } } },
        });
        await sleep(10);
        expect(harness.createdForms.length).toBe(formsBefore + 1);
        expect(anyBridge.pendingForms.size).toBe(1);
        const formID = harness.createdForms[harness.createdForms.length - 1];
        bridge.handleFormEvent({ type: "form.replied", data: { id: formID, answer: { choice: "A" } } });
        expect(await pending).toEqual({ action: "accept", content: { choice: "A" } });
        expect(anyBridge.pendingForms.size).toBe(0);
    });
  });

  test("auth mismatch discards the parked warm proc and spawns a fresh proc for the first turn", async () => {
    await withTempDir("agy-warm-auth-mismatch-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      const anyBridge: any = bridge;
      const { procs, counts } = instrumentProcs(harness);
      patchBinary(anyBridge);
      const sid = "ses_warm_auth_mismatch";
        expect(await bridge.probeCatalogAndHealth({ force: true })).toEqual({ status: "ok" });
        expect(anyBridge.warmProc?.proc).toBe(procs[0]);

        anyBridge.bridgeOptions = { ...anyBridge.bridgeOptions, authMethod: "agent-platform" };
        anyBridge.invalidateAuthCache();

        const model = bridge.createLanguageModel("gemini-4-neon");
        const { stream } = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build") } as any);
        await drainStream(stream);

        expect(procs).toHaveLength(2);
        expect(counts.init).toBe(2);
        expect(procs[0].isClosed).toBe(true);
        expect(anyBridge.warmProc).toBeUndefined();
        expect(anyBridge.sessions.get(sid).proc).toBe(procs[1]);
        expect(harness.promptCalls).toHaveLength(1);
    });
  });

  test("disposeAll disposes the parked warm proc", async () => {
    await withTempDir("agy-warm-dispose-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      const anyBridge: any = bridge;
      const { procs } = instrumentProcs(harness);
      patchBinary(anyBridge);
        expect(await bridge.probeCatalogAndHealth({ force: true })).toEqual({ status: "ok" });
        expect(anyBridge.warmProc?.proc).toBe(procs[0]);
        await bridge.disposeAll({ allowHandover: false });
        expect(anyBridge.warmProc).toBeUndefined();
        expect(procs[0].isClosed).toBe(true);
    });
  });

  test("parked warm proc is disposed when its idle timer expires", async () => {
    await withTempDir("agy-warm-idle-timer-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      const anyBridge: any = bridge;
      const { procs } = instrumentProcs(harness);
      patchBinary(anyBridge, { warmProcIdleMs: 20 });
        expect(await bridge.probeCatalogAndHealth({ force: true })).toEqual({ status: "ok" });
        expect(anyBridge.warmProc?.proc).toBe(procs[0]);
        expect(procs[0].isClosed).toBe(false);
        await sleep(80);
        expect(anyBridge.warmProc).toBeUndefined();
        expect(procs[0].isClosed).toBe(true);
    });
  });

  test("retireIdleChildSession fast-path skips session lookup for roots and still retires children and undefined handover children", async () => {
    await withTempDir("agy-retire-fast-path-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      const anyBridge: any = bridge;
      let getCalls = 0;
      anyBridge.ctx.session.get = async ({ sessionID }: any) => {
        getCalls += 1;
        return sessionID === "ses_undef_child"
          ? { id: sessionID, parentID: "ses_parent", location: { directory: process.cwd() } }
          : { id: sessionID, location: { directory: process.cwd() } };
      };
      const mk = (sid: string, child: boolean | undefined, cwd: string) => {
        const s = anyBridge.getOrCreateSession(sid);
        s.cwd = cwd;
        s.isChildSession = child;
        const proc: any = { isClosed: false, disposed: false, dispose: async () => { proc.disposed = true; proc.isClosed = true; } };
        s.proc = proc;
        return { s, proc };
      };
        const root = mk("ses_root_fast", false, process.cwd());
        expect(await bridge.retireIdleChildSession("ses_root_fast", 0)).toBe(false);
        expect(getCalls).toBe(0);
        expect(root.proc.disposed).toBe(false);
        expect(root.s.proc).toBe(root.proc);

        const undef = mk("ses_undef_child", undefined, process.cwd());
        expect(await bridge.retireIdleChildSession("ses_undef_child", 0)).toBe(true);
        expect(getCalls).toBe(1);
        expect(undef.proc.disposed).toBe(true);
        expect(undef.s.proc).toBeUndefined();

        const child = mk("ses_child_fast", true, directory);
        const beforeChild = getCalls;
        expect(await bridge.retireIdleChildSession("ses_child_fast", 0)).toBe(true);
        expect(getCalls).toBe(beforeChild);
        expect(child.proc.disposed).toBe(true);
        expect(child.s.proc).toBeUndefined();
    });
  });

  test("reapIdleSessions clears capturedPriorGroups after idle disposal while disposeSessionProcess alone retains caches", async () => {
    await withTempDir("agy-reap-clears-cache-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      const anyBridge: any = bridge;
      const sid1 = "ses_reap_retain";
      const sid2 = "ses_reap_clear";
        const model = bridge.createLanguageModel("gemini-4-neon");
        for (const sid of [sid1, sid2]) {
          const { stream } = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build") } as any);
          await drainStream(stream);
        }
        const s1 = anyBridge.sessions.get(sid1);
        const s2 = anyBridge.sessions.get(sid2);
        await anyBridge.loadHistoryCheckpoints(s1);
        await anyBridge.loadHistoryCheckpoints(s2);
        expect(s1.capturedPriorGroups).toBeDefined();
        expect(s2.capturedPriorGroups).toBeDefined();
        const hist1 = s1.historyCheckpoints;
        const hist2 = s2.historyCheckpoints;
        expect(hist1).toBeDefined();
        expect(hist2).toBeDefined();

        await bridge.disposeSessionProcess(sid1);
        expect(s1.proc).toBeUndefined();
        expect(s1.capturedPriorGroups).toBeDefined();
        expect(s1.historyCheckpoints).toBe(hist1);

        s2.lastActivityAt = Date.now() - 16 * 60_000;
        await anyBridge.reapIdleSessions();
        expect(s2.proc).toBeUndefined();
        expect(s2.capturedPriorGroups).toBeUndefined();
        expect(s2.historyCheckpoints).toBe(hist2);
    });
  });

  test("SessionBridge persists and caps multiple knownAcpSessionIds across reload while preserving getAcpSessionId", async () => {
    await withTempDir("agy-known-acp-ids-", async (directory) => {
      const storage = createStorage();
      const sid = "ses_known_ids";
      const seededOld = Array.from({ length: 16 }, (_, i) => `acp-old-${i + 1}`);
      storage.data.set(`opencode-agy-client:session:${sid}`, "acp-old-16");
      storage.data.set(`opencode-agy-client:known-sessions:${sid}`, seededOld);

      let nextId = 1;
      const makeBridge = () => minimalTrackedBridge(directory, storage, {
        createProc: () => (makeFakeAcpProc({
          supportsResumeSession: () => false,
          supportsForkSession: () => false,
          newSession: async () => ({ sessionId: `acp-new-${nextId++}`, models: { currentModelId: "gemini-4-neon" } }),
          prompt: async () => ({ stopReason: "end_turn" }),
          rebindHandlers: () => {}
        })),
      }, {
        session: {
          get: async ({ sessionID }: any) => ({ id: sessionID, location: { directory } }),
          context: async () => [],
          interrupt: async () => {},
        },
      });

      const bridge1 = makeBridge();
        await drainStream((await bridge1.createLanguageModel("gemini-4-neon").doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build") } as any)).stream); // SAFETY: test passes minimal stream options.
        expect(bridge1.getAcpSessionId(sid)).toBe("acp-new-1");
        const ids1 = bridge1.getAcpSessionIds(sid);
        expect(ids1.length).toBe(16);
        expect(ids1[0]).toBe("acp-old-2");
        expect(ids1.at(-2)).toBe("acp-old-16");
        expect(ids1.at(-1)).toBe("acp-new-1");

      const bridge2 = makeBridge();
        await drainStream((await bridge2.createLanguageModel("gemini-4-neon").doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build") } as any)).stream); // SAFETY: test passes minimal stream options.
        expect(bridge2.getAcpSessionId(sid)).toBe("acp-new-2");
        const ids2 = bridge2.getAcpSessionIds(sid);
        expect(ids2.length).toBe(16);
        expect(ids2[0]).toBe("acp-old-3");
        expect(ids2.at(-2)).toBe("acp-new-1");
        expect(ids2.at(-1)).toBe("acp-new-2");
        expect(storage.data.get(`opencode-agy-client:known-sessions:${sid}`)).toEqual([...ids2]);
    });
  });

  test("empty rawOutput emits non-empty error fallback when isErr is true and preserves empty string on success", async () => {
    await withTempDir("agy-empty-tool-error-", async (directory) => {
      const harness = createBridgeHarness(directory, {
        onPrompt: async ({ sessionId, handlers }) => {
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: "tc-err-empty",
            title: "run_command",
            kind: "execute",
            status: "pending",
          });
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-err-empty",
            title: "run_command",
            kind: "execute",
            status: "failed",
            rawOutput: "",
          });
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: "tc-ok-empty",
            title: "noop",
            kind: "execute",
            status: "pending",
          });
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-ok-empty",
            title: "noop",
            kind: "execute",
            status: "completed",
            rawOutput: "",
          });
          return { stopReason: "end_turn" };
        },
      });
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const { stream } = await model.doStream({ prompt: userPrompt, headers: primaryHeaders("ses_empty_err", "build") } as any);
        const parts = await drainStream(stream);
        const errPart = parts.find((p: any) => p.type === "tool-result" && p.toolCallId === "tc-err-empty");
        const okPart = parts.find((p: any) => p.type === "tool-result" && p.toolCallId === "tc-ok-empty");
        expect(errPart).toBeDefined();
        expect(errPart.isError).toBe(true);
        expect(typeof errPart.result).toBe("string");
        expect(errPart.result.trim().length).toBeGreaterThan(0);
        expect(errPart.result).toContain("failed");
        expect(errPart.result).toContain("run_command");

        expect(okPart).toBeDefined();
        expect(okPart.isError).toBe(false);
        expect(okPart.result).toEqual({ type: "text", value: "" });
    });
  });

  test("Fix 3A: new bridge instance awaits in-flight disposeAll on same location before resumeSession", async () => {
    await withTempDir("agy-reload-barrier-", async (directory) => {
      const storage = createStorage();
      const order: string[] = [];
      let releaseDispose!: () => void;
      const disposeGate = new Promise<void>((r) => { releaseDispose = r; });
      let procIndex = 0;

      const makeBridge = () => minimalTrackedBridge(directory, storage, {
          createProc: (opts: any): any => {
            const idx = ++procIndex;
            const handlers = { onUpdate: opts?.onUpdate, onExit: opts?.onExit };
            return makeFakeAcpProc({
              newSession: async () => ({ sessionId: `acp-${idx}`, models: { currentModelId: "gemini-4-neon" } }),
              resumeSession: async (sessionId: string) => {
                order.push(`resume-start-${idx}`);
                return { sessionId, models: { currentModelId: "gemini-4-neon" } };
              },
              forkSession: async () => ({ sessionId: `acp-fork-${idx}`, models: { currentModelId: "gemini-4-neon" } }),
              prompt: async (sessionId: string) => {
                handlers.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
                return { stopReason: "end_turn" };
              },
              rebindHandlers: (next: any) => Object.assign(handlers, next),
              dispose: async () => {
                if (idx === 1) {
                  order.push("old-dispose-start");
                  await disposeGate;
                  order.push("old-dispose-done");
                }
              }
            });
          },
      }, {
        session: { get: async ({ sessionID }: any) => ({ id: sessionID, location: { directory } }), context: async () => [] },
      });

      const sid = "ses_reload_barrier";
      const bridge1 = makeBridge();
      const model1 = bridge1.createLanguageModel("gemini-4-neon");
      await drainStream((await model1.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build") } as any)).stream);
      expect(bridge1.getAcpSessionId(sid)).toBe("acp-1");

      const disposing = bridge1.disposeAll({ allowHandover: false });
      const bridge2 = makeBridge();
        const model2 = bridge2.createLanguageModel("gemini-4-neon");
        const followUpPrompt = [
          ...userPrompt,
          { role: "assistant", content: [{ type: "text", text: "ok" }] },
          { role: "user", content: [{ type: "text", text: "Continue after reload" }] },
        ];
        const turn2Promise = model2.doStream({ prompt: followUpPrompt, headers: primaryHeaders(sid, "build") } as any).then((r) => drainStream(r.stream));
        await new Promise((r) => setTimeout(r, 25));
        expect(order).toContain("old-dispose-start");
        expect(order).not.toContain("resume-start-2");

        releaseDispose();
        await Promise.all([disposing, turn2Promise]);
        expect(order.indexOf("old-dispose-done")).toBeGreaterThanOrEqual(0);
        expect(order.indexOf("resume-start-2")).toBeGreaterThan(order.indexOf("old-dispose-done"));
    });
  });

  test("Fix 3A: warm-proc MCP-signature mismatch awaits stale.dispose before resumeSession", async () => {
    await withTempDir("agy-warm-mcp-dispose-", async (directory) => {
      const storage = createStorage();
      const sid = "ses_warm_mcp";
      storage.data.set(`opencode-agy-client:session:${sid}`, "acp-stored");
      const order: string[] = [];
      let releaseStale!: () => void;
      const staleGate = new Promise<void>((r) => { releaseStale = r; });

      const bridge = minimalTrackedBridge(directory, storage, {
          createProc: (opts: any): any => {
            const handlers = { onUpdate: opts?.onUpdate, onExit: opts?.onExit };
            return makeFakeAcpProc({
              newSession: async () => ({ sessionId: "acp-new", models: { currentModelId: "gemini-4-neon" } }),
              resumeSession: async (sessionId: string) => {
                order.push("new-resume-start");
                return { sessionId, models: { currentModelId: "gemini-4-neon" } };
              },
              forkSession: async () => ({ sessionId: "acp-fork", models: { currentModelId: "gemini-4-neon" } }),
              prompt: async (sessionId: string) => {
                handlers.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
                return { stopReason: "end_turn" };
              },
              rebindHandlers: (next: any) => Object.assign(handlers, next)
            });
          },
      }, {
        session: { get: async ({ sessionID }: any) => ({ id: sessionID, location: { directory } }), context: async () => [] },
      });
        const s = (bridge as any).getOrCreateSession(sid);
        s.cwd = directory;
        s.lastMcpSignature = "stale-signature";
        s.proc = {
          isClosed: false,
          dispose: async () => {
            order.push("stale-dispose-start");
            await staleGate;
            order.push("stale-dispose-done");
          },
        };
        const ensurePromise = (bridge as any).ensureAcpSession(s, "gemini-4-neon");
        await new Promise((r) => setTimeout(r, 25));
        expect(order).toContain("stale-dispose-start");
        expect(order).not.toContain("new-resume-start");
        releaseStale();
        const res = await ensurePromise;
        expect(res.sessionState).toBe("resumed");
        expect(order.indexOf("stale-dispose-done")).toBeGreaterThanOrEqual(0);
        expect(order.indexOf("new-resume-start")).toBeGreaterThan(order.indexOf("stale-dispose-done"));
    });
  });

  test("Fix 3B: transient resumeSession error retries once and succeeds; empty response retries once, warns, and falls back", async () => {
    await withTempDir("agy-resume-retry-", async (directory) => {
      const makeBridge = (onResume: (attempt: number, sessionId: string) => Promise<any>) => {
        const storage = createStorage();
        let resumeCalls = 0;
        let newSessionCalls = 0;
        const bridge = minimalTrackedBridge(directory, storage, {
            resumeRetryDelayMs: 5,
            createProc: (opts: any): any => {
              const handlers = { onUpdate: opts?.onUpdate, onExit: opts?.onExit };
              return makeFakeAcpProc({
                newSession: async () => {
                  newSessionCalls += 1;
                  return { sessionId: `acp-fresh-${newSessionCalls}`, models: { currentModelId: "gemini-4-neon" } };
                },
                resumeSession: async (sessionId: string) => {
                  resumeCalls += 1;
                  return await onResume(resumeCalls, sessionId);
                },
                forkSession: async () => ({ sessionId: "acp-fork", models: { currentModelId: "gemini-4-neon" } }),
                prompt: async (sessionId: string) => {
                  handlers.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
                  return { stopReason: "end_turn" };
                },
                rebindHandlers: (next: any) => Object.assign(handlers, next)
              });
            },
        }, {
          session: { get: async ({ sessionID }: any) => ({ id: sessionID, location: { directory } }), context: async () => [] },
        });
        return { bridge, storage, counts: () => ({ resumeCalls, newSessionCalls }) };
      };

      const transient = makeBridge(async (attempt, sessionId) => {
        if (attempt === 1) throw new Error("ECONNRESET temporary network error");
        return { sessionId, models: { currentModelId: "gemini-4-neon" } };
      });
        transient.storage.data.set("opencode-agy-client:session:ses_transient", "acp-stored-1");
        const parts = await drainStream((await transient.bridge.createLanguageModel("gemini-4-neon").doStream({ prompt: userPrompt, headers: primaryHeaders("ses_transient", "build") } as any)).stream); // SAFETY: test passes minimal stream options.
        const startPart = parts.find((p: any) => p.type === "stream-start");
        expect(transient.counts()).toEqual({ resumeCalls: 2, newSessionCalls: 0 });
        expect(transient.bridge.getAcpSessionId("ses_transient")).toBe("acp-stored-1");
        expect(startPart?.warnings ?? []).toEqual([]);

      const emptyRes = makeBridge(async () => ({}));
        emptyRes.storage.data.set("opencode-agy-client:session:ses_empty_res", "acp-stored-2");
        const emptyParts = await drainStream((await emptyRes.bridge.createLanguageModel("gemini-4-neon").doStream({ prompt: userPrompt, headers: primaryHeaders("ses_empty_res", "build") } as any)).stream); // SAFETY: test passes minimal stream options.
        const emptyStartPart = emptyParts.find((p: any) => p.type === "stream-start");
        expect(emptyRes.counts()).toEqual({ resumeCalls: 2, newSessionCalls: 1 });
        expect(emptyRes.bridge.getAcpSessionId("ses_empty_res")).toBe("acp-fresh-1");
        expect(emptyStartPart?.warnings).toEqual([{ type: "other", message: "Could not resume the previous Antigravity session. Started a new session." }]);
    });
  });

  test("Fix 3C: full-mode fresh handoff uses FULL_HANDOFF_MAX_CHARS (256k) while delta stays at 64k", async () => {
    await withTempDir("agy-handoff-cap-", async (directory) => {
      const harness = createBridgeHarness(directory);
        expect(FULL_HANDOFF_MAX_CHARS).toBe(256_000);
        const largeHistoryPrompt = [
          { role: "user", content: [{ type: "text", text: `START-${"a".repeat(35_000)}` }] },
          { role: "assistant", content: [{ type: "text", text: `MIDDLE-${"b".repeat(40_000)}` }] },
          { role: "user", content: [{ type: "text", text: `LATEST-CONTEXT-${"c".repeat(20_000)}` }] },
          ...userPrompt,
        ];
        const sidFresh = "ses_handoff_fresh";
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        await drainStream((await model.doStream({ prompt: largeHistoryPrompt, headers: primaryHeaders(sidFresh, "build") } as any)).stream);
        const freshHandoffText = String(harness.promptCalls[0].blocks[0]?.text ?? "");
        expect(freshHandoffText.length).toBeGreaterThan(64_000);
        expect(freshHandoffText.length).toBeLessThanOrEqual(FULL_HANDOFF_MAX_CHARS);
        expect(freshHandoffText).toContain("MIDDLE-");

        const sidDelta = "ses_handoff_delta";
        const externalHistoryPrompt = [
          { role: "user", content: [{ type: "text", text: "initial" }] },
          { role: "assistant", content: [{ type: "text", text: `EXT-1-${"x".repeat(40_000)}` }] },
          { role: "assistant", content: [{ type: "text", text: `EXT-2-${"y".repeat(40_000)}` }] },
          ...userPrompt,
        ];
        harness.storage.data.set(`opencode-agy-client:session:${sidDelta}`, "acp-existing-delta");
        await drainStream((await model.doStream({ prompt: externalHistoryPrompt, headers: primaryHeaders(sidDelta, "build") } as any)).stream);
        const deltaHandoffText = String(harness.promptCalls[1].blocks[0]?.text ?? "");
        expect(deltaHandoffText.length).toBeLessThanOrEqual(64_000);
        expect(deltaHandoffText).toContain("[... earlier external turns omitted to stay within handoff budget ...]");
    });
  });

  test("Fix 3D: persisted contextBaseline hydrates on resume, triggers silent compaction, and clears on fresh and resetSession", async () => {
    await withTempDir("agy-context-baseline-", async (directory) => {
      const storage = createStorage();
      const sid = "ses_ctx_baseline";
      const baselineKey = `opencode-agy-client:context-baseline:${sid}`;
      let nextUsed = 100_000;
      let resumeError: Error | undefined;

      const makeBridge = () => minimalTrackedBridge(directory, storage, {
          resumeRetryDelayMs: 5,
          createProc: (opts: any): any => {
            const handlers = { onUpdate: opts?.onUpdate, onExit: opts?.onExit };
            return makeFakeAcpProc({
              newSession: async () => ({ sessionId: "acp-fresh", models: { currentModelId: "gemini-4-neon" } }),
              resumeSession: async (sessionId: string) => {
                if (resumeError) throw resumeError;
                return { sessionId, models: { currentModelId: "gemini-4-neon" } };
              },
              forkSession: async () => ({ sessionId: "acp-fork", models: { currentModelId: "gemini-4-neon" } }),
              prompt: async (sessionId: string) => {
                if (nextUsed > 0) handlers.onUpdate?.(sessionId, { sessionUpdate: "usage_update", used: nextUsed, size: 1_048_576 });
                handlers.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
                return { stopReason: "end_turn" };
              },
              rebindHandlers: (next: any) => Object.assign(handlers, next)
            });
          },
      }, {
        session: { get: async ({ sessionID }: any) => ({ id: sessionID, location: { directory } }), context: async () => [] },
      });

      const bridge1 = makeBridge();
        const model1 = bridge1.createLanguageModel("gemini-4-neon");
        await drainStream((await model1.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build") } as any)).stream);
        expect(storage.data.get(baselineKey)).toEqual({ used: 100_000, modelId: "gemini-4-neon" });

      nextUsed = 40_000;
      const bridge2 = makeBridge();
        const model2 = bridge2.createLanguageModel("gemini-4-neon");
        const followUpPrompt = [
          ...userPrompt,
          { role: "assistant", content: [{ type: "text", text: "ok" }] },
          { role: "user", content: [{ type: "text", text: "Continue after reload" }] },
        ];
        await drainStream((await model2.doStream({ prompt: followUpPrompt, headers: primaryHeaders(sid, "build") } as any)).stream);
        expect((bridge2 as any).sessions.get(sid)?.pendingSilentCompactionInstructionReplay).toBe(true);
        expect(storage.data.get(baselineKey)).toEqual({ used: 40_000, modelId: "gemini-4-neon" });

        await bridge2.resetSession(sid);
        expect(storage.data.get(baselineKey)).toBeUndefined();

      storage.data.set(`opencode-agy-client:session:${sid}`, "acp-missing");
      storage.data.set(baselineKey, { used: 100_000, modelId: "gemini-4-neon" });
      resumeError = new Error("session not found");
      nextUsed = 0;
      const bridge3 = makeBridge();
        const model3 = bridge3.createLanguageModel("gemini-4-neon");
        await drainStream((await model3.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build") } as any)).stream);
        expect(storage.data.get(baselineKey)).toBeUndefined();
        expect((bridge3 as any).sessions.get(sid)?.lastPositiveContextUsed).toBeUndefined();
    });
  });
});

describe("core perf regressions", () => {
  test("scheduled orphan sweep respects the 24h cooldown while explicit sweeps still run", async () => {
    await withTempDir("agy-perf-orphan-cooldown-", async (directory) => {
      const kv = new Map<string, unknown>([
        ["opencode-agy-client:session:ses_orphan_a", "acp-a"],
      ]);
      let scans = 0;
      const storage = {
        get: async (key: string) => kv.get(key),
        set: async (key: string, value: unknown) => { kv.set(key, value); },
        remove: async (key: string) => { kv.delete(key); },
        scan: async ({ prefix }: { prefix: string }) => {
          scans += 1;
          return { entries: [...kv.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })) };
        },
      };
      const makeBridge = () => minimalTrackedBridge(directory, storage, {}, {
        session: { get: async () => undefined, context: async () => [] },
      });

      const first = makeBridge();
        await first.sweepOrphanStorageKeys();
        expect(scans).toBe(1);
        expect(kv.has("opencode-agy-client:session:ses_orphan_a")).toBe(false);

      kv.set("opencode-agy-client:session:ses_orphan_b", "acp-b");
      const second = makeBridge();
        await second.sweepOrphanStorageKeys({ respectCooldown: true });
        expect(scans).toBe(1);
        expect(kv.has("opencode-agy-client:session:ses_orphan_b")).toBe(true);

        await second.sweepOrphanStorageKeys();
        expect(scans).toBe(2);
        expect(kv.has("opencode-agy-client:session:ses_orphan_b")).toBe(false);

      const markerKey = [...kv.keys()].find((key) => key.includes("orphan-sweep"));
      expect(markerKey).toBeDefined();
      kv.set(markerKey!, { sweptAt: Date.now() - ORPHAN_SWEEP_COOLDOWN_MS - 1, version: 1 });
      kv.set("opencode-agy-client:session:ses_orphan_c", "acp-c");
      const third = makeBridge();
        await third.sweepOrphanStorageKeys({ respectCooldown: true });
        expect(scans).toBe(3);
        expect(kv.has("opencode-agy-client:session:ses_orphan_c")).toBe(false);
    });
  });

  test("clearPersistedInterruptedTurn clears pre-reload records and skips storage once lookup is warm", async () => {
    await withTempDir("agy-perf-clear-interrupted-", async (directory) => {
      const kv = new Map<string, unknown>([
        ["opencode-agy-client:interrupted-turns", { savedAt: Date.now(), reason: "reload", sessions: ["ses_pre_a", "ses_pre_b"] }],
      ]);
      let gets = 0, removes = 0;
      const storage = {
        get: async (key: string) => { gets += 1; return kv.get(key); },
        set: async (key: string, value: unknown) => { kv.set(key, value); },
        remove: async (key: string) => { removes += 1; kv.delete(key); },
      };
      const bridge = minimalTrackedBridge(directory, storage, {}, {
        session: { get: async () => undefined, context: async () => [] },
      });
        await bridge.clearPersistedInterruptedTurn("ses_pre_a");
        expect(kv.get("opencode-agy-client:interrupted-turns")).toEqual({ savedAt: expect.any(Number), reason: "reload", sessions: ["ses_pre_b"] });
        await bridge.clearPersistedInterruptedTurn("ses_pre_b");
        expect(kv.has("opencode-agy-client:interrupted-turns")).toBe(false);

        gets = 0;
        removes = 0;
        await bridge.clearPersistedInterruptedTurn("ses_unknown");
        expect(gets).toBe(0);
        expect(removes).toBe(0);
    });
  });

  test("computeSessionInstructions reuses cached hashes and object when baseText and bridgeText match", async () => {
    await withTempDir("agy-perf-ins-cache-", async (directory) => {
      const bridge = minimalTrackedBridge(directory, createStorage(), {}, {
        session: { get: async () => undefined, context: async () => [] },
      });
        const s = (bridge as any).getOrCreateSession("ses_ins_cache");
        const first = await (bridge as any).computeSessionInstructions(s, { instructions: "Rule A\n\nRule B" });
        const second = await (bridge as any).computeSessionInstructions(s, { instructions: "Rule A\n\nRule B" });
        expect(second).toBe(first);
        expect(second.hash).toBe(first.hash);
        expect(second.baseHash).toBe(first.baseHash);
        expect(second.baseChunkHashes).toEqual(first.baseChunkHashes);

        const third = await (bridge as any).computeSessionInstructions(s, { instructions: "Rule A\n\nRule C" });
        expect(third).not.toBe(first);
        expect(third.hash).not.toBe(first.hash);
        expect(third.baseHash).not.toBe(first.baseHash);
    });
  });

  test("reaperTimer starts lazily when a session is active and clears when idle or disposed", async () => {
    await withTempDir("agy-perf-lazy-reaper-", async (directory) => {
      const bridge = minimalTrackedBridge(directory, createStorage(), {}, {
        session: { get: async () => undefined, context: async () => [] },
      });
        expect((bridge as any).reaperTimer).toBeUndefined();
        (bridge as any).getOrCreateSession("ses_lazy_1"); // SAFETY: test inspects private reaper timer state.
        expect((bridge as any).reaperTimer).toBeDefined(); // SAFETY: test inspects private reaper timer state.
        await bridge.deleteSession("ses_lazy_1");
        expect((bridge as any).reaperTimer).toBeUndefined(); // SAFETY: test inspects private reaper timer state.

        (bridge as any).getOrCreateSession("ses_lazy_2"); // SAFETY: test inspects private reaper timer state.
        expect((bridge as any).reaperTimer).toBeDefined(); // SAFETY: test inspects private reaper timer state.
      await bridge.disposeAll({ allowHandover: false });
      expect((bridge as any).reaperTimer).toBeUndefined(); // SAFETY: test inspects private reaper timer state.
    });
  });

  test("non-terminal diff chunks stay raw when terminal supplies rawOutput and format on fallback", async () => {
    await withTempDir("agy-perf-lazy-diff-", async (directory) => {
      const bridge = minimalTrackedBridge(directory, createStorage(), {}, {
        session: { get: async () => undefined, context: async () => [] },
      });
        const s = (bridge as any).getOrCreateSession("ses_diff_1");
        const events: any[] = [];
        const makeTurn = () => ({
          modelID: "gemini-4-hydrogen-low",
          partSeq: 0,
          activeNativeTools: new Map(),
          codeModeExecutions: new Map(),
          emittedStepCallIds: new Set(),
          pendingStepCallIds: new Set(),
          resolvedQuestionsByCallId: new Map(),
          resolvedQuestionQueue: [],
          controller: { enqueue: (ev: any) => events.push(ev) },
        });
        const turn1 = makeTurn();
        s.activeTurn = turn1;
        (bridge as any).handleAcpUpdate(s, { sessionUpdate: "tool_call", toolCallId: "tc_1", name: "edit", kind: "edit", status: "pending", rawInput: { path: "a.ts" } });
        (bridge as any).handleAcpUpdate(s, {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_1",
          status: "in_progress",
          content: [{ type: "diff", path: "a.ts", oldText: "old", newText: "new" }],
        });
        const state1 = turn1.activeNativeTools.get("tc_1");
        expect(state1.chunks).toEqual([]);
        expect(state1.rawNonTerminalContents?.length).toBe(1);
        (bridge as any).handleAcpUpdate(s, {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_1",
          status: "completed",
          rawOutput: "done",
        });
        const res1 = events.find((e) => e.type === "tool-result" && e.toolCallId === "tc_1");
        expect(res1?.result).toEqual({ type: "text", value: "done" });
        expect(state1.rawNonTerminalContents).toBeUndefined();

        events.length = 0;
        const turn2 = makeTurn();
        s.activeTurn = turn2;
        (bridge as any).handleAcpUpdate(s, { sessionUpdate: "tool_call", toolCallId: "tc_2", name: "edit", kind: "edit", status: "pending", rawInput: { path: "b.ts" } });
        (bridge as any).handleAcpUpdate(s, {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_2",
          status: "in_progress",
          content: [{ type: "text", text: "preparing" }],
        });
        (bridge as any).handleAcpUpdate(s, {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_2",
          status: "in_progress",
          content: [{ type: "diff", path: "b.ts", oldText: "oldLine", newText: "newLine" }],
        });
        (bridge as any).handleAcpUpdate(s, {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_2",
          status: "completed",
        });
        const res2 = events.find((e) => e.type === "tool-result" && e.toolCallId === "tc_2");
        const text2 = String(res2?.result?.value ?? "");
        expect(text2).toContain("preparing");
        expect(text2).toContain("--- b.ts");
        expect(text2).toContain("- oldLine");
        expect(text2).toContain("+ newLine");
    });
  });
});

describe("Option A round 2 hot-path and protocol regressions", () => {
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  test("early doStream cooldown and ToS gates refuse before lazy fork, suppression state, or history work", async () => {
    await withTempDir("agy-r2-early-gate-", async (directory) => {
      for (const mode of ["cooldown", "tos"] as const) {
        const storage = createStorage();
        if (mode === "cooldown") {
          await storage.set("opencode-agy-client:cooldowns:v1", { gemini: { until: Date.now() + 120_000, reason: "5h limit", kind: "allowance" } });
        }
        const bridge = minimalTrackedBridge(directory, storage, { resolveBinaryDiagnostic: () => ({ path: null, error: null }) }, {
          permission: { assert: async () => {}, list: async () => [], reply: async () => {} },
          session: { get: async ({ sessionID }: any) => ({ id: sessionID, location: { directory } }), context: async () => [] },
        });
        const spies = [
          spyOn(bridge as any, "ensureLazyForkFromParent"),
          spyOn(bridge as any, "loadSuppressedBackgroundCounts"),
          spyOn(bridge as any, "loadHistoryCheckpoints"),
          spyOn(bridge as any, "ensureAcpSession"),
        ];
          if (mode === "tos") (bridge as any).latchTosDisabled("default", "upstream terms of service block");
          const sid = `ses_early_${mode}`;
          const res = await bridge.createLanguageModel("gemini-4-neon").doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
            headers: { "x-opencode-request-kind": "primary", "x-opencode-session-id": sid, "x-opencode-fork-session-id": `ses_parent_${mode}` },
          } as any);
          const summary = await drainStreamSummary(res.stream);
          expect(summary.rawFinish).toBe(mode === "cooldown" ? "circuit_open" : "tos_disabled");
          expect(summary.unifiedFinish).toBe("error");
          const err = summary.error as { statusCode?: number; isRetryable?: boolean } | undefined;
          expect(err?.statusCode).toBe(mode === "cooldown" ? 429 : 403);
          expect(err?.isRetryable).toBe(false);
          for (const s of spies) expect(s).not.toHaveBeenCalled();
          expect(storage.data.has(`opencode-agy-client:session:${sid}`)).toBe(false);
          for (const s of spies) s.mockRestore();
      }
    });
  });

  test("scoped permission cancellation rejects only owned OpenCode IDs and runs replies in parallel", async () => {
    await withTempDir("agy-r2-scoped-perm-", async (directory) => {
      const replyIds: string[] = [];
      let activeReplies = 0, maxActiveReplies = 0, releaseReplies!: () => void;
      const repliesGate = new Promise<void>((resolve) => { releaseReplies = resolve; });
      let listItems: any[] = [];
      const bridge = minimalTrackedBridge(directory, createStorage(), { resolveBinaryDiagnostic: () => ({ path: null, error: null }) }, {
        permission: {
          assert: () => new Promise<void>(() => {}),
          list: async () => listItems,
          reply: async (input: any) => {
            replyIds.push(input.requestID);
            activeReplies += 1;
            maxActiveReplies = Math.max(maxActiveReplies, activeReplies);
            await repliesGate;
            activeReplies -= 1;
          },
        },
        session: { get: async ({ sessionID }: any) => ({ id: sessionID, location: { directory } }), context: async () => [] },
      });
      const sid = "ses_scoped_perm";
        const s = (bridge as any).getOrCreateSession(sid);
        const req = (id: string) => ({
          sessionId: "acp_scoped_perm",
          options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
          toolCall: { toolCallId: id, kind: "edit", name: "edit", title: `Edit ${id}.ts` },
        });
        const p1 = (bridge as any).handlePermissionRequest(s, req("call_scope_1"));
        const p2 = (bridge as any).handlePermissionRequest(s, req("call_scope_2"));
        const owned = [...(bridge as any).pendingPermissions.values()].map((e: any) => e.acpPermissionId as string);
        expect(owned).toHaveLength(2);
        listItems = [
          { id: "req_owned_1", metadata: { acpPermissionId: owned[0] } },
          { id: "req_unrelated", metadata: { acpPermissionId: "some-other-source-permission" } },
          { id: "req_owned_2", metadata: { acpPermissionId: owned[1] } },
        ];
        const interruptP = bridge.handleInterrupt(sid, "Interrupted by user");
        const deadline = Date.now() + 2_000;
        while (replyIds.length < 2 && Date.now() < deadline) await sleep(5);
        expect(replyIds.sort()).toEqual(["req_owned_1", "req_owned_2"]);
        expect(maxActiveReplies).toBe(2);
        releaseReplies();
        await interruptP;
        expect(await p1).toEqual({ outcome: "cancelled" });
        expect(await p2).toEqual({ outcome: "cancelled" });
        expect((bridge as any).pendingPermissions.size).toBe(0);
    });
  });

  const createLocalBtwBridge = (directory: string, options: {
    readonly btwTimeoutMs: number;
    readonly apiKey: string;
    readonly onPrompt: (callIndex: number, emit: (text: string) => void) => Promise<{ stopReason: string }>;
    readonly onCloseSession?: () => Promise<void>;
  }) => {
    const procs: any[] = [];
    let callSeq = 0, sessionSeq = 0;
    const bridge = trackBridge(new AgySessionBridge(
      {
        location: { directory, project: { id: "proj_local_btw" } },
        storage: createStorage(),
        permission: { assert: async () => {}, list: async () => [], reply: async () => {} },
        provider: { reload: async () => {} },
        session: { get: async ({ sessionID }: any) => ({ id: sessionID, location: { directory } }), context: async () => [] },
      } as any,
      directory,
      {
        codeMode: { enabled: false }, skills: false, worktrees: false, disableHandover: true,
        btwTimeoutMs: options.btwTimeoutMs,
        resolveBinaryDiagnostic: () => ({ path: null, error: null }),
        createProc: (procOptions: any): any => {
          const handlers: any = { onUpdate: procOptions.onUpdate };
          let closedOnce = false;
          const proc: any = makeFakeAcpProc({
            supportsForkSession: () => false,
            withAuthRetry: async <T,>(fn: () => Promise<T>) => fn(),
            newSession: async () => ({ sessionId: `acp-btw-${procs.indexOf(proc) + 1}-${++sessionSeq}`, models: { currentModelId: "gemini-4-neon" } }),
            prompt: async (sessionId: string) => {
              const idx = ++callSeq;
              const emit = (text: string) => handlers.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
              return options.onPrompt(idx, emit);
            },
            closeSession: async () => {
              if (!closedOnce && options.onCloseSession) { closedOnce = true; await options.onCloseSession(); }
            },
            rebindHandlers: (next: any) => Object.assign(handlers, next),
            dispose: async () => { proc.isClosed = true; }
          });
          procs.push(proc);
          return proc;
        },
      } as any,
    ));
    (bridge as any).resolveAuth = async () => ({ method: "gemini-api-key", source: "option", identity: "btw-api-key-id", apiKey: options.apiKey });
    return { bridge, procs };
  };

  test("/btw queued timeout starts after queue wait, slot releases before teardown, and split secrets are scrubbed", async () => {
    await withTempDir("agy-r2-btw-queue-", async (directory) => {
      const events: string[] = [];
      let firstPromptStarted!: () => void;
      const firstStarted = new Promise<void>((resolve) => { firstPromptStarted = resolve; });
      let closeCount = 0;
      const { bridge } = createLocalBtwBridge(directory, {
        btwTimeoutMs: 700,
        apiKey: "unused-btw-api-key-12345",
        onPrompt: async (idx, emit) => {
          if (idx === 1) { events.push("p1:start"); firstPromptStarted(); await sleep(400); events.push("p1:end"); return { stopReason: "end_turn" }; }
          events.push("p2:start"); await sleep(450); emit("second ok"); events.push("p2:end"); return { stopReason: "end_turn" };
        },
        onCloseSession: async () => {
          if (closeCount > 0) return;
          closeCount += 1; events.push("close1:start"); await sleep(150); events.push("close1:end");
        },
      });
        const model = bridge.createLanguageModel("gemini-4-neon");
        const headers = { "x-opencode-session-id": "ses_btw_queue", "x-opencode-request-kind": "generate" };
        const first = await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "q1" }] }], headers } as any);
        const firstDrain = drainStreamSummary(first.stream);
        await firstStarted;
        const second = await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "q2" }] }], headers } as any);
        const secondSummary = await drainStreamSummary(second.stream);
        await firstDrain;
        expect(events).toEqual(["p1:start", "p1:end", "close1:start", "p2:start", "close1:end", "p2:end"]);
        expect(closeCount).toBe(1);
        expect(secondSummary.rawFinish).toBe("end_turn");
        expect(secondSummary.unifiedFinish).toBe("stop");
        expect(secondSummary.text).toBe("second ok");
    });
  });

  test("/btw rolling carry buffer scrubs secrets split across chunks and flushes carry on finish and error", async () => {
    await withTempDir("agy-r2-btw-scrub-", async (directory) => {
      const secret = "sk-liveSuperSecretToken987654321";
      const partA = "prefix ".repeat(16) + secret.slice(0, 17), partB = secret.slice(17) + " middle ".repeat(12), partC = " tail " + secret;
      const { bridge } = createLocalBtwBridge(directory, {
        btwTimeoutMs: 5_000,
        apiKey: secret,
        onPrompt: async (idx, emit) => {
          if (idx === 1) { emit(partA); emit(partB); emit(partC); return { stopReason: "end_turn" }; }
          emit("before " + secret);
          throw new Error("synthetic side failure");
        },
      });
        const model = bridge.createLanguageModel("gemini-4-neon");
        const finishRes = await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "q" }] }], headers: { "x-opencode-session-id": "ses_scrub_ok", "x-opencode-request-kind": "generate" } } as any);
        const finishChunks = await drainStream(finishRes.stream);
        const finishText = finishChunks.filter((c) => c.type === "text-delta").map((c) => c.delta).join("");
        expect(finishText).toBe(`${"prefix ".repeat(16)}[REDACTED]${" middle ".repeat(12)} tail [REDACTED]`);
        expect(finishText).not.toContain(secret);
        expect(finishChunks.filter((c) => c.type === "text-end")).toHaveLength(1);
        expect(finishChunks.find((c) => c.type === "finish")?.finishReason?.unified).toBe("stop");

        const errRes = await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "q" }] }], headers: { "x-opencode-session-id": "ses_scrub_err", "x-opencode-request-kind": "generate" } } as any);
        const errSummary = await drainStreamSummary(errRes.stream);
        expect(errSummary.text).toBe("before [REDACTED]");
        expect(errSummary.text).not.toContain(secret);
        expect(errSummary.unifiedFinish).toBe("error");
        expect(String((errSummary.error as Error)?.message ?? errSummary.error)).toContain("synthetic side failure");
    });
  });

  test("collectMcpEnvSecrets excludes non-secret headers from MCP secret redaction", async () => {
    const exits: Array<{ code: number | null; tail: string }> = [];
    const proc = new AcpProcess({
      command: process.execPath,
      args: ["-e", 'process.stderr.write("hdr-trace-12345 | bearer-secret-abcdef | 2026-12-26\\n", () => { setImmediate(() => process.exit(0)); });'],
      mcpServers: [{
        type: "http", name: "mcp", url: "https://example.test/mcp",
        headers: [
          { name: "X-Trace-Label", value: "hdr-trace-12345" },
          { name: "X-Build-Version", value: "2026-12-26" },
          { name: "Authorization", value: "Bearer bearer-secret-abcdef" },
        ],
      }],
      onUpdate: () => {},
      onExit: (code, _sig, tail) => { exits.push({ code, tail }); },
    } as any);
    try {
      const deadline = Date.now() + 5_000;
      while (exits.length === 0 && Date.now() < deadline) await sleep(20);
      expect(exits).toHaveLength(1);
      expect(exits[0]!.tail).toContain("hdr-trace-12345");
      expect(exits[0]!.tail).toContain("2026-12-26");
      expect(exits[0]!.tail).not.toContain("bearer-secret-abcdef");
      expect(exits[0]!.tail).toContain("[REDACTED]");
    } finally {
      await proc.dispose(0);
    }
  });

  test("AcpProcess close flushes decoder and trailing stderr buffer once and emits onExit once", async () => {
    const exits: Array<{ code: number | null; tail: string }> = [];
    const script = [
      'const buf = Buffer.from("first line\\npartial 🚀 café tail", "utf8");',
      'const rocket = Buffer.from("🚀", "utf8");',
      'const at = buf.indexOf(rocket);',
      'process.stderr.write(buf.subarray(0, at + 2));',
      'process.stderr.write(buf.subarray(at + 2), () => { setImmediate(() => process.exit(7)); });',
    ].join("\n");
    const proc = new AcpProcess({
      command: process.execPath, args: ["-e", script],
      onUpdate: () => {}, onExit: (code, _sig, tail) => { exits.push({ code, tail }); },
    } as any);
    try {
      const deadline = Date.now() + 5_000;
      while (exits.length === 0 && Date.now() < deadline) await sleep(20);
      await sleep(40);
      expect(exits).toEqual([{ code: 7, tail: "first line\npartial 🚀 café tail" }]);
      expect(proc.isClosed).toBe(true);
    } finally {
      await proc.dispose(0);
    }
  });

  test("AcpProcess initialize sends protocolVersion 1, filters authMethods, and validates authenticate method", async () => {
    const script = `
let seenProtocol = 0, authCalls = 0, buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      seenProtocol = msg.params.protocolVersion;
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { version: "1.6.0" }, authMethods: [{ id: "oauth-personal" }, { id: "gemini-api-key" }, { id: 42 }, { name: "missing" }] } }) + "\\n");
    } else if (msg.method === "authenticate") {
      authCalls += 1;
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { methodId: msg.params.methodId, seenProtocol, authCalls } }) + "\\n");
    }
  }
});
`;
    const proc = new AcpProcess({ command: process.execPath, args: ["-e", script], onUpdate: () => {}, onExit: () => {} } as any);
    try {
      await proc.initialize();
      expect(proc.protocolVersion).toBe(1);
      expect(proc.authMethods).toEqual([{ id: "oauth-personal" }, { id: "gemini-api-key" }]);
      await expect(proc.authenticate("oauth-business")).rejects.toThrow('ACP auth method "oauth-business" is unavailable');
      const ok = await proc.authenticate("oauth-personal");
      expect(ok).toMatchObject({ methodId: "oauth-personal", seenProtocol: 1, authCalls: 1 });
    } finally {
      await proc.dispose(0);
    }
  });

  test("CONTEXT_OVERFLOW_RE #75907 variants map to context_length_exceeded and STOP_REASONS prototype keys are safe", () => {
    for (const msg of [
      "[400001] Input tokens (204800) exceed maximum context window",
      "[400001] Input tokens (190000) plus max_tokens exceeds limit",
      "Input too long for this model: context limit 1048576 tokens exceeded",
    ]) {
      const err = toUpstreamApiCallError(new Error(msg));
      expect(err.statusCode).toBe(400);
      expect(err.isRetryable).toBe(false);
      expect(JSON.stringify(err.responseBody)).toContain("context_length_exceeded");
    }
    expect(mapAcpStopReason("constructor")).toEqual({ unified: "stop", raw: "constructor" });
    expect(mapAcpStopReason("__proto__")).toEqual({ unified: "stop", raw: "__proto__" });
    expect(mapAcpStopReason("max_tokens")).toEqual({ unified: "length", raw: "max_tokens" });
  });

  test("warm /btw skips storeGet when parent.acpSessionId is already present", async () => {
    await withTempDir("agy-btw-skip-store-", async (root) => {
      const storage = createStorage();
      const getSpy = spyOn(storage, "get");
      let forkCalls = 0;
      const fakeProc = makeFakeAcpProc({
        forkSession: async () => {
          forkCalls += 1;
          return { sessionId: "acp-btw-fork" };
        },
        prompt: async () => ({ stopReason: "end_turn" }),
      });
      const bridge = minimalTrackedBridge(root, storage, { createProc: () => fakeProc });
        const session = (bridge as any).getOrCreateSession("ses_btw_warm");
        session.cwd = root;
        session.acpSessionId = "acp-parent-live";
        getSpy.mockClear();

        const res = await (bridge as any).runEphemeralGenerate({
          sessionID: "ses_btw_warm",
          modelID: "gemini-4-hydrogen-low",
          headers: {},
          prompt: [{ role: "user", content: [{ type: "text", text: "quick check" }] }],
        });
        await drainStream(res.stream);
        expect(forkCalls).toBe(1);
        const sessionKeyReads = getSpy.mock.calls.filter(([k]) => typeof k === "string" && k.includes("ses_btw_warm"));
        expect(sessionKeyReads).toHaveLength(0);
        getSpy.mockRestore();
    });
  });

  test("lastExtractedInstructionsMemo hits across alternating sessions without JSON.stringify thrashing", async () => {
    await withTempDir("agy-memo-lru-", async (rootA) => {
      await withTempDir("agy-memo-lru-b-", async (rootB) => {
        clearInstructionRuleCache();
        const sysA = [{ type: "text", text: "Instructions from: AGENTS.md\n\n# Alpha\nalpha rules" }];
        const sysB = [{ type: "text", text: "Instructions from: AGENTS.md\n\n# Beta\nbeta rules" }];
        await extractOpenCodeInstructionsAsync(sysA, { cwd: rootA });
        await extractOpenCodeInstructionsAsync(sysB, { cwd: rootB });

        const stringifySpy = spyOn(JSON, "stringify");
        try {
          await extractOpenCodeInstructionsAsync(sysA, { cwd: rootA });
          await extractOpenCodeInstructionsAsync(sysB, { cwd: rootB });
          await extractOpenCodeInstructionsAsync(sysA, { cwd: rootA });
          expect(stringifySpy).toHaveBeenCalledTimes(0);
        } finally {
          stringifySpy.mockRestore();
          clearInstructionRuleCache();
        }
      });
    });
  });

  test("pending local command replies stream and consume during global cooldown, bucket cooldown, and ToS latch", async () => {
    await withTempDir("agy-local-cmd-gate-", async (directory) => {
      const modes = ["global", "bucket", "tos"] as const;
      const commands = ["agy-status", "agy-quota", "agy-refresh"] as const;

      for (const mode of modes) {
        const storage = createStorage();
        if (mode === "global") {
          await storage.set("opencode-agy-client:cooldowns:v1", {
            global: { until: Date.now() + 120_000, reason: "global limit", kind: "unavailable" },
          });
        } else if (mode === "bucket") {
          await storage.set("opencode-agy-client:cooldowns:v1", {
            gemini: { until: Date.now() + 120_000, reason: "5h limit", kind: "allowance" },
          });
        }

        const bridge = trackedBridge(
          {
            location: { directory, project: { id: "proj_local_cmd_gate" } },
            storage,
            permission: { assert: async () => {}, list: async () => [], reply: async () => {} },
            provider: { reload: async () => {} },
            session: { get: async ({ sessionID }: any) => ({ id: sessionID, location: { directory } }), context: async () => [] },
          } as any,
          directory,
          { codeMode: { enabled: false }, skills: false, worktrees: false, disableHandover: true, resolveBinaryDiagnostic: () => ({ path: null, error: null }) } as any,
        );
        const spies = [
          spyOn(bridge as any, "ensureLazyForkFromParent"),
          spyOn(bridge as any, "loadSuppressedBackgroundCounts"),
          spyOn(bridge as any, "loadHistoryCheckpoints"),
          spyOn(bridge as any, "ensureAcpSession"),
        ];
          if (mode === "tos") (bridge as any).latchTosDisabled("default", "upstream terms of service block");
          const model = bridge.createLanguageModel("gemini-4-neon");

          for (const cmd of commands) {
            const sid = `ses_cmd_${mode}_${cmd}`;
            const reply = `reply:${mode}:${cmd}`;
            bridge.setPendingCommandReply(sid, cmd, reply);
            const res = await model.doStream({
              prompt: [{ role: "user", content: [{ type: "text", text: `/${cmd}` }] }],
              headers: { "x-opencode-request-kind": "primary", "x-opencode-session-id": sid, "x-opencode-fork-session-id": `ses_parent_${sid}` },
            } as any);
            const summary = await drainStreamSummary(res.stream);
            expect(summary.rawFinish).toBe("local_command");
            expect(summary.unifiedFinish).toBe("stop");
            expect(summary.text).toBe(reply);
            expect((bridge as any).pendingCommandReplies.has(sid)).toBe(false);
          }

          if (mode !== "tos") {
            const sid = `ses_nonmatch_${mode}`;
            bridge.setPendingCommandReply(sid, "agy-status", "unused reply");
            const res = await model.doStream({
              prompt: [{ role: "user", content: [{ type: "text", text: "regular prompt" }] }],
              headers: { "x-opencode-request-kind": "primary", "x-opencode-session-id": sid, "x-opencode-fork-session-id": `ses_parent_${sid}` },
            } as any);
            const summary = await drainStreamSummary(res.stream);
            expect(summary.rawFinish).toBe("circuit_open");
            expect(summary.unifiedFinish).toBe("error");
            const err = summary.error as { statusCode?: number; isRetryable?: boolean } | undefined;
            expect(err?.statusCode).toBe(mode === "global" ? 403 : 429);
            expect(err?.isRetryable).toBe(false);
            expect((bridge as any).pendingCommandReplies.has(sid)).toBe(true);
          }

          for (const s of spies) expect(s).not.toHaveBeenCalled();
          for (const s of spies) s.mockRestore();
      }
    });
  });

  test("resumeInterruptedTurns persists after each session during jitter sleep disposeAll", async () => {
    await withTempDir("agy-resume-persist-jitter-", async (directory) => {
      const storage = createStorage();
      const syntheticCalls1: string[] = [];
      const syntheticCalls2: string[] = [];
      const makeBridge = (calls: string[]) => minimalTrackedBridge(directory, storage, {}, {
        session: {
          get: async ({ sessionID }: any) => ({ id: sessionID, model: { providerID: "agy-client", id: "gemini-4-neon" }, location: { directory } }),
          synthetic: async ({ sessionID }: any) => { calls.push(sessionID); },
          wait: async () => {},
          context: async () => [],
        },
      });
      const bridge1 = makeBridge(syntheticCalls1);
      const key = (bridge1 as any).interruptedTurnsStorageKey();
      await storage.set(key, { savedAt: Date.now(), reason: "reload", sessions: ["ses_r1", "ses_r2"] });

      const origWaitAbortable = (bridge1 as any).waitAbortable.bind(bridge1);
      let triggeredDispose = false;
      const waitSpy = spyOn(bridge1 as any, "waitAbortable").mockImplementation((ms: number, runPromise?: () => Promise<unknown>) => {
        if (!runPromise && syntheticCalls1.length === 1 && !triggeredDispose) {
          triggeredDispose = true;
          void bridge1.disposeAll({ allowHandover: false });
        }
        return origWaitAbortable(ms, runPromise);
      });
      const randomSpy = spyOn(Math, "random").mockReturnValue(0.5);
        await bridge1.resumeInterruptedTurns({ settleTimeoutMs: 20, retryDelaysMs: [], jitterMaxMs: 200 });
        expect(triggeredDispose).toBe(true);
        expect(syntheticCalls1).toEqual(["ses_r1"]);
        expect((await storage.get(key) as { sessions?: string[] } | undefined)?.sessions).toEqual(["ses_r2"]);
        randomSpy.mockRestore();
        waitSpy.mockRestore();

      const bridge2 = makeBridge(syntheticCalls2);
        await bridge2.resumeInterruptedTurns({ settleTimeoutMs: 20, retryDelaysMs: [], jitterMaxMs: 0 });
        expect(syntheticCalls2).toEqual(["ses_r2"]);
        expect(storage.data.has(key)).toBe(false);
    });
  });

  test("resumeInterruptedTurns deletes earlier resumed session before subsequent session hangs or aborts", async () => {
    await withTempDir("agy-resume-persist-hang-", async (directory) => {
      const storage = createStorage();
      const syntheticCalls1: string[] = [];
      const syntheticCalls2: string[] = [];
      let markSecondStarted!: () => void;
      const secondStarted = new Promise<void>((resolve) => { markSecondStarted = resolve; });

      const bridge1 = minimalTrackedBridge(directory, storage, {}, {
        session: {
          get: async ({ sessionID }: any) => ({ id: sessionID, model: { providerID: "agy-client", id: "gemini-4-neon" }, location: { directory } }),
          synthetic: async ({ sessionID }: any, opts?: { signal?: AbortSignal }) => {
            syntheticCalls1.push(sessionID);
            if (sessionID === "ses_h2") {
              markSecondStarted();
              await new Promise<void>((_resolve, reject) => {
                const onAbort = () => reject(new Error("aborted"));
                if (opts?.signal?.aborted) { onAbort(); return; }
                opts?.signal?.addEventListener("abort", onAbort, { once: true });
              });
            }
          },
          wait: async () => {},
          context: async () => [],
        },
      });
      const key = (bridge1 as any).interruptedTurnsStorageKey();
      await storage.set(key, { savedAt: Date.now(), reason: "reload", sessions: ["ses_h1", "ses_h2", "ses_h3"] });

        const resumeP = bridge1.resumeInterruptedTurns({ settleTimeoutMs: 20, retryDelaysMs: [], jitterMaxMs: 0 });
        await secondStarted;
        expect((await storage.get(key) as { sessions?: string[] } | undefined)?.sessions).toEqual(["ses_h2", "ses_h3"]);
        await bridge1.disposeAll({ allowHandover: false });
        await resumeP;
        expect(syntheticCalls1).toEqual(["ses_h1", "ses_h2"]);
        expect((await storage.get(key) as { sessions?: string[] } | undefined)?.sessions).toEqual(["ses_h2", "ses_h3"]);

      const bridge2 = minimalTrackedBridge(directory, storage, {}, {
        session: {
          get: async ({ sessionID }: any) => ({ id: sessionID, model: { providerID: "agy-client", id: "gemini-4-neon" }, location: { directory } }),
          synthetic: async ({ sessionID }: any) => { syntheticCalls2.push(sessionID); },
          wait: async () => {},
          context: async () => [],
        },
      });
        await bridge2.resumeInterruptedTurns({ settleTimeoutMs: 20, retryDelaysMs: [], jitterMaxMs: 0 });
        expect(syntheticCalls2).toEqual(["ses_h2", "ses_h3"]);
        expect(storage.data.has(key)).toBe(false);
    });
  });
});

describe("typed ACP error classes", () => {
  test("AcpRpcError and AcpTimeoutError preserve class, fields, and non-AbortError name", () => {
    const rpcErr = new AcpRpcError("bad request (ACP code -32602)", -32602, { field: "prompt" });
    expect(rpcErr).toBeInstanceOf(Error);
    expect(rpcErr).toBeInstanceOf(AcpRpcError);
    expect(rpcErr.name).toBe("AcpRpcError");
    expect(rpcErr.message).toBe("bad request (ACP code -32602)");
    expect(rpcErr.acpCode).toBe(-32602);
    expect(rpcErr.acpData).toEqual({ field: "prompt" });

    const timeoutErr = new AcpTimeoutError("session/prompt", 2500);
    expect(timeoutErr).toBeInstanceOf(Error);
    expect(timeoutErr).toBeInstanceOf(AcpTimeoutError);
    expect(timeoutErr.name).toBe("AcpTimeoutError");
    expect(timeoutErr.name).not.toBe("AbortError");
    expect(timeoutErr.acpTimeout).toBe(true);
    expect(timeoutErr.method).toBe("session/prompt");
    expect(timeoutErr.timeoutMs).toBe(2500);
    expect(timeoutErr.message).toBe("ACP request session/prompt timed out after 2500ms");
  });

  test("AcpProcess emits scrubbed AcpRpcError, AcpTimeoutError, and retries plain mock -32000", async () => {
    const secret = "bearer-secret-typed-987654";
    const script = [
      'let buf = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (chunk) => {',
      '  buf += chunk;',
      '  let idx;',
      '  while ((idx = buf.indexOf("\\n")) !== -1) {',
      '    const line = buf.slice(0, idx); buf = buf.slice(idx + 1);',
      '    const msg = JSON.parse(line);',
      '    if (msg.method === "test/obj-err") {',
      `      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "auth failed ${secret}", data: { detail: "${secret}", statusCode: 401 } } }) + "\\n");`,
      '    } else if (msg.method === "test/str-err") {',
      `      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "missing", data: "raw ${secret}" } }) + "\\n");`,
      '    } else if (msg.method === "authenticate") {',
      '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");',
      '    }',
      '  }',
      '});',
    ].join("\n");

    const proc = new AcpProcess({
      command: process.execPath,
      args: ["-e", script],
      mcpServers: [{
        type: "http",
        name: "mcp",
        url: "https://example.test/mcp",
        headers: [{ name: "Authorization", value: `Bearer ${secret}` }],
      }],
    });

    try {
      let objErr: unknown;
      try { await proc.request("test/obj-err", {}, 5_000); } catch (err) { objErr = err; }
      expect(objErr).toBeInstanceOf(AcpRpcError);
      if (objErr instanceof AcpRpcError) {
        expect(objErr.acpCode).toBe(-32000);
        expect(objErr.message).toContain("(ACP code -32000)");
        expect(objErr.message).not.toContain(secret);
        expect(objErr.message).toContain("[REDACTED]");
        expect(objErr.acpData).toEqual({ detail: "[REDACTED]", statusCode: 401 });
      }

      let strErr: unknown;
      try { await proc.request("test/str-err", {}, 5_000); } catch (err) { strErr = err; }
      expect(strErr).toBeInstanceOf(AcpRpcError);
      if (strErr instanceof AcpRpcError) {
        expect(strErr.acpCode).toBe(-32002);
        expect(strErr.acpData).toBe("raw [REDACTED]");
      }

      let timeoutErr: unknown;
      try { await proc.request("test/timeout", {}, 40); } catch (err) { timeoutErr = err; }
      expect(timeoutErr).toBeInstanceOf(AcpTimeoutError);
      if (timeoutErr instanceof AcpTimeoutError) {
        expect(timeoutErr.name).toBe("AcpTimeoutError");
        expect(timeoutErr.name).not.toBe("AbortError");
        expect(timeoutErr.acpTimeout).toBe(true);
        expect(timeoutErr.method).toBe("test/timeout");
        expect(timeoutErr.timeoutMs).toBe(40);
      }

      let attempts = 0;
      const value = await proc.withAuthRetry(async () => {
        attempts++;
        if (attempts === 1) throw Object.assign(new Error("unauth"), { acpCode: -32000 });
        return "ok";
      }, false);
      expect(value).toBe("ok");
      expect(attempts).toBe(2);
    } finally {
      await proc.dispose(0);
    }
  });

  test("toUpstreamApiCallError classifies AcpRpcError and AcpTimeoutError cleanly", () => {
    const authErr = toUpstreamApiCallError(new AcpRpcError("needs login", -32000));
    expect(authErr.statusCode).toBe(401);
    expect(authErr.isRetryable).toBe(false);
    expect(authErr.responseBody).toContain("authentication_error");

    const missingErr = toUpstreamApiCallError(new AcpRpcError("not found", -32002));
    expect(missingErr.statusCode).toBe(404);
    expect(missingErr.isRetryable).toBe(false);
    expect(missingErr.responseBody).toContain("invalid_request_error");

    const invalidErr = toUpstreamApiCallError(new AcpRpcError("bad params", -32602));
    expect(invalidErr.statusCode).toBe(400);
    expect(invalidErr.isRetryable).toBe(false);
    expect(invalidErr.responseBody).toContain("invalid_request_error");

    const timeoutErr = toUpstreamApiCallError(new AcpTimeoutError("session/prompt", 5000));
    expect(timeoutErr.statusCode).toBe(504);
    expect(timeoutErr.isRetryable).toBe(false);
    expect(timeoutErr.responseBody).toContain("server_error");

    const customTimeoutErr = toUpstreamApiCallError(Object.assign(new Error("custom timeout"), { acpTimeout: true }));
    expect(customTimeoutErr.statusCode).toBe(504);
    expect(customTimeoutErr.isRetryable).toBe(false);
    expect(customTimeoutErr.responseBody).toContain("server_error");
  });

  test("AcpProcess defers stdin EPIPE rejection until exit and disposes hung broken-stdin child after grace", async () => {
    const events: string[] = [];
    const exits: Array<{ code: number | null; signal: NodeJS.Signals | null; tail: string }> = [];
    const exitScript = [
      'process.stderr.write("epipe-stderr-tail\\n");',
      'setTimeout(() => process.exit(7), 40);',
    ].join("\n");
    const exitingProc = new AcpProcess({
      command: process.execPath,
      args: ["-e", exitScript],
      exitCloseGraceMs: 500,
      onExit: (code, signal, tail) => {
        events.push("exit");
        exits.push({ code, signal, tail });
      },
    });
    try {
      const pending = exitingProc.request("test/exit-race", {}, 5_000).then(
        () => {
          events.push("resolve");
          return undefined;
        },
        (err: unknown) => {
          events.push("reject");
          return err;
        },
      );
      const child = (exitingProc as unknown as { proc: { stdin: { emit: (event: string, err: Error) => boolean } } }).proc;
      child.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      expect(exitingProc.isClosed).toBe(true);
      const err = await pending;
      expect(err).toBeInstanceOf(Error);
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).toContain("code=7");
      expect(msg).toContain("epipe-stderr-tail");
      expect(msg).not.toContain("EPIPE");
      expect(exits).toEqual([{ code: 7, signal: null, tail: "epipe-stderr-tail" }]);
      expect(events).toEqual(["exit", "reject"]);
    } finally {
      await exitingProc.dispose(0);
    }

    const hungScript = "setInterval(() => {}, 1000);";
    const hungProc = new AcpProcess({
      command: process.execPath,
      args: ["-e", hungScript],
      exitCloseGraceMs: 60,
    });
    try {
      const startMs = Date.now();
      const pending = hungProc.request("test/hung-stdin", {}, 5_000);
      const child = (hungProc as unknown as {
        proc: {
          exitCode: number | null;
          signalCode: NodeJS.Signals | null;
          stdin: { emit: (event: string, err: Error) => boolean };
          once: (event: string, listener: () => void) => void;
        };
      }).proc;
      const exited = new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else child.once("exit", () => resolve());
      });
      child.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      let caught: unknown;
      try {
        await pending;
      } catch (err) {
        caught = err;
      }
      const elapsedMs = Date.now() - startMs;
      expect(caught).toBeInstanceOf(Error);
      expect(caught instanceof Error ? caught.message : String(caught)).toContain("EPIPE");
      expect(elapsedMs).toBeLessThan(2_000);
      expect(hungProc.isClosed).toBe(true);
      await Promise.race([
        exited,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("hung child was not disposed")), 2_000)),
      ]);
    } finally {
      await hungProc.dispose(0);
    }
  });
});

describe("lint-changed AST rules", () => {
  const cases: ReadonlyArray<{ readonly snippet: string; readonly file: string; readonly expected: readonly string[] }> = [
    { snippet: "const x = y as any;", file: "src/a.ts", expected: ["no-unjustified-any"] },
    { snippet: "// SAFETY: validated above\nconst x = y as any;", file: "src/a.ts", expected: [] },
    { snippet: "const x = y as any; // SAFETY: validated", file: "src/a.ts", expected: [] },
    { snippet: "const x = JSON.parse(s) as Foo;", file: "src/a.ts", expected: ["no-json-parse-cast"] },
    { snippet: "const x = (JSON.parse(s)) as any;", file: "src/a.ts", expected: ["no-unjustified-any", "no-json-parse-cast"] },
    { snippet: 'const v = Reflect.get(a, "b");', file: "src/a.ts", expected: ["no-reflect"] },
    { snippet: 'import * as fs from "node:fs";', file: "src/a.ts", expected: ["no-star-import"] },
    { snippet: 'import * as Plugin from "@opencode/plugin/promise/plugin";', file: "src/index.ts", expected: [] },
    { snippet: 'import { foo as bar } from "./x.js";', file: "src/a.ts", expected: ["no-value-import-alias"] },
    { snippet: 'import type { Foo as Bar } from "./x.js";', file: "src/a.ts", expected: [] },
    { snippet: 'import { type Foo as Bar } from "./x.js";', file: "src/a.ts", expected: [] },
    { snippet: 'mock.module("foo", () => ({}));', file: "test/a.test.ts", expected: ["no-module-mocking"] },
    { snippet: 'mock.module("@opentui/core", () => ({}));', file: "test/helpers/tui-harness.ts", expected: [] },
  ];

  test("matches edge-case matrix for all 6 rules and exemptions", () => {
    for (const c of cases) {
      const rules = lintSourceText(c.file, c.snippet).map((d) => d.rule);
      expect(rules, `${c.file}: ${c.snippet}`).toEqual([...c.expected]);
    }
  });

  test("handles changedLines filtering, blank-line SAFETY comments, string non-exemptions, and foo.Reflect", () => {
    const multi = [
      "const a = x as any;",
      "const b = y as any;",
      'const c = Reflect["has"](obj, "k");',
      'const d = foo.Reflect.get(obj, "k");',
    ].join("\n");
    expect(lintSourceText("src/m.ts", multi, { changedLines: new Set([2]) }).map((d) => `${d.line}:${d.rule}`)).toEqual(["2:no-unjustified-any"]);
    expect(lintSourceText("src/m.ts", multi, { changedLines: new Set([3, 4]) }).map((d) => `${d.line}:${d.rule}`)).toEqual(["3:no-reflect"]);

    expect(lintSourceText("src/b.ts", "// SAFETY: guarded\n\nconst x = y as any;")).toEqual([]);
    expect(lintSourceText("src/b.ts", 'const s = "// SAFETY: fake";\nconst x = y as any;').map((d) => d.rule)).toEqual(["no-unjustified-any"]);
    expect(lintSourceText("src/b.ts", "const x = <any>y;").map((d) => d.rule)).toEqual(["no-unjustified-any"]);
  });
});

describe("cancellation hardening regressions", () => {
  test("aborting doStream mid-ensureAcpSession disposes spawned proc and records no upstream failure", async () => {
    for (const stage of ["initialize", "newSession"] as const) {
      await withTempDir(`agy-cancel-setup-${stage}-`, async (directory) => {
        const harness = createLifecycleHarness(directory);
        let markEntered!: () => void;
        const entered = new Promise<void>((resolve) => { markEntered = resolve; });
        const spawned: Array<{ disposed: boolean; isClosed: boolean }> = [];
        const bridge = harness.makeBridge({
          createProc: (procOptions: { readonly onExit?: (code: number | null, sig: NodeJS.Signals | null, tail: string) => void; readonly env?: { readonly OPENCODE_SESSION_ID?: string } }) => {
            const p = makeFakeAcpProc({
              disposed: false,
              initialize: async () => {
                if (stage === "initialize") {
                  markEntered();
                  return new Promise<never>(() => {});
                }
                return { agentInfo: { version: "1.6.0" } };
              },
              newSession: async () => {
                if (stage === "newSession") {
                  markEntered();
                  return new Promise<never>(() => {});
                }
                return { sessionId: "acp-setup-abort", models: { currentModelId: "gemini-4-neon" } };
              },
              dispose: async () => {
                p.disposed = true;
                p.isClosed = true;
                procOptions.onExit?.(0, null, "");
              },
            });
            spawned.push(p);
            return p;
          },
        });
        const failSpy = spyOn(bridge as unknown as { recordUpstreamFailure: (...args: unknown[]) => void }, "recordUpstreamFailure");
          const sid = `ses_cancel_setup_${stage}`;
          const ac = new AbortController();
          const streamPromise = bridge.createLanguageModel("gemini-4-neon").doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
            headers: primaryHeaders(sid, "build"),
            abortSignal: ac.signal,
          } as unknown as Parameters<ReturnType<AgySessionBridge["createLanguageModel"]>["doStream"]>[0]);
          await entered;
          ac.abort();
          const res = await streamPromise;
          const chunks = await drainStream(res.stream);
          const s = (bridge as unknown as { sessions: Map<string, { proc?: unknown; startLock?: Promise<void> }> }).sessions.get(sid);
          expect(chunks.some((c) => c.type === "error")).toBe(true);
          expect(spawned).toHaveLength(1);
          expect(spawned[0]!.disposed).toBe(true);
          expect(s?.proc).toBeUndefined();
          expect(s?.startLock).toBeUndefined();
          expect(failSpy).not.toHaveBeenCalled();
          expect(bridge.getActiveCooldowns()).toEqual([]);
          failSpy.mockRestore();
      });
    }
  });

  test("handlePermissionRequest and handleElicitationRequest reject immediately after cancel", async () => {
    await withTempDir("agy-post-cancel-reverse-", async (directory) => {
      const storage = createStorage();
      let assertCalls = 0;
      let formCreateCalls = 0;
      let formCancelCalls = 0;
      let onFormCreate: (() => void) | undefined;
      const bridge = minimalTrackedBridge(directory, storage, { resolveBinaryDiagnostic: () => ({ path: "agy", error: null }) }, {
        session: {
          get: async () => undefined,
          form: {
            create: async () => {
              formCreateCalls += 1;
              onFormCreate?.();
              return { id: "form-race-1" };
            },
            get: async () => undefined,
            cancel: async () => {
              formCancelCalls += 1;
              return {};
            },
          },
        },
        worktree: { list: async () => [] },
        agent: { get: async () => undefined },
        skill: { list: async () => [] },
        permission: { assert: async () => { assertCalls += 1; } },
      });
        const internal = bridge as unknown as {
          getOrCreateSession: (sid: string) => { activeTurn?: ReturnType<typeof makeTestActiveTurn> };
          handlePermissionRequest: (s: unknown, req: unknown) => Promise<{ outcome: string }>;
          handleElicitationRequest: (s: unknown, req: unknown) => Promise<{ action: string }>;
        };
        const s = internal.getOrCreateSession("ses_post_cancel_reverse");
        s.activeTurn = makeTestActiveTurn({ modelID: "gemini-4-neon", cancelled: true });

        const permOutcome = await internal.handlePermissionRequest(s, {
          sessionId: "acp-1",
          options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
          toolCall: { toolCallId: "tc-1", kind: "read", name: "read", title: "Read file", rawInput: {} },
        });
        expect(permOutcome).toEqual({ outcome: "cancelled" });
        expect(assertCalls).toBe(0);

        const elicOutcome = await internal.handleElicitationRequest(s, {
          sessionId: "acp-1",
          mode: "form",
          message: "Pick one",
          requestedSchema: { type: "object", properties: { ans: { type: "string" } } },
        });
        expect(elicOutcome).toEqual({ action: "cancel" });
        expect(formCreateCalls).toBe(0);

        // Cancel arriving mid-form.create must cancel the newly created form immediately.
        s.activeTurn = makeTestActiveTurn({ modelID: "gemini-4-neon", cancelled: false });
        onFormCreate = () => {
          if (s.activeTurn) s.activeTurn.cancelled = true;
        };
        const raceOutcome = await internal.handleElicitationRequest(s, {
          sessionId: "acp-1",
          mode: "form",
          message: "Race form",
          requestedSchema: { type: "object", properties: { ans: { type: "string" } } },
        });
        expect(raceOutcome).toEqual({ action: "cancel" });
        expect(formCreateCalls).toBe(1);
        expect(formCancelCalls).toBe(1);
    });
  });

  test("ReadableStream.start emits stream-start before finish when aborted just before start", async () => {
    await withTempDir("agy-stream-start-preabort-", async (directory) => {
      const harness = createLifecycleHarness(directory);
      const bridge = harness.makeBridge();
        const sid = "ses_preabort_start";
        const s = (bridge as unknown as { getOrCreateSession: (id: string) => { resumeFallbackWarning?: string } }).getOrCreateSession(sid);
        s.resumeFallbackWarning = "Fallback warning before abort";
        const ac = new AbortController();
        const origRemove = ac.signal.removeEventListener.bind(ac.signal);
        let abortedOnce = false;
        ac.signal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) => {
          origRemove(type, listener, options);
          if (!abortedOnce && type === "abort" && typeof listener === "function" && listener.name === "onPrepAbort") {
            abortedOnce = true;
            ac.abort();
          }
        }) as typeof ac.signal.removeEventListener;

        const res = await bridge.createLanguageModel("gemini-4-neon").doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
          headers: primaryHeaders(sid, "build"),
          abortSignal: ac.signal,
        } as unknown as Parameters<ReturnType<AgySessionBridge["createLanguageModel"]>["doStream"]>[0]);
        const chunks = await drainStream(res.stream);
        expect(abortedOnce).toBe(true);
        expect(chunks[0]).toEqual({
          type: "stream-start",
          warnings: [{ type: "other", message: "Fallback warning before abort" }],
        });
        expect(s.resumeFallbackWarning).toBeUndefined();
        const finishIdx = chunks.findIndex((c) => c.type === "finish");
        expect(finishIdx).toBeGreaterThan(0);
    });
  });

  test("compactSession settles and disposes unsettled proc on abort/timeout and skips recordUpstreamFailure for AbortError", async () => {
    await withTempDir("agy-compact-cancel-", async (directory) => {
      const harness = createLifecycleHarness(directory);
      let cancelCalls = 0;
      let disposeCalls = 0;
      let hangCompact = false;
      let timeoutCompact = false;
      let onCompactStart: (() => void) | undefined;
      const bridge = harness.makeBridge({
        cancelSettleTimeoutMs: 25,
        createProc: (procOptions: { readonly onUpdate?: (sid: string, u: unknown) => void; readonly onExit?: (code: number | null, sig: NodeJS.Signals | null, tail: string) => void }) => {
          const p = makeFakeAcpProc({
            disposed: false,
            initialize: async () => ({ agentInfo: { version: "1.6.0" } }),
            newSession: async () => ({ sessionId: "acp-compact-cancel", models: { currentModelId: "gemini-4-neon" } }),
            resumeSession: async (id: string) => ({ sessionId: id, models: { currentModelId: "gemini-4-neon" } }),
            prompt: async (_sid: string, blocks?: ReadonlyArray<{ readonly text?: string }>) => {
              if (blocks?.[0]?.text === "/compact") {
                onCompactStart?.();
                if (hangCompact) return new Promise<never>(() => {});
                if (timeoutCompact) throw Object.assign(new Error("compact timed out"), { acpTimeout: true });
              }
              procOptions.onUpdate?.("acp-compact-cancel", {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "ok" },
              });
              return { stopReason: "end_turn" };
            },
            notifyCancel: () => {
              cancelCalls += 1;
            },
            dispose: async () => {
              disposeCalls += 1;
              p.disposed = true;
              p.isClosed = true;
              procOptions.onExit?.(0, null, "");
            },
          });
          return p;
        },
      });
      const failSpy = spyOn(bridge as unknown as { recordUpstreamFailure: (...args: unknown[]) => void }, "recordUpstreamFailure");
        const sid = "ses_compact_cancel";
        expect((await runLifecycleTurn(bridge, sid, "warm")).rawFinish).toBe("end_turn");

        timeoutCompact = true;
        const timedOut = await bridge.compactSession(sid);
        expect(timedOut.compacted).toBe(false);
        expect(timedOut.reason).toBe("Antigravity /compact timed out");
        expect(cancelCalls).toBe(1);
        expect(failSpy).not.toHaveBeenCalled();

        timeoutCompact = false;
        hangCompact = true;
        onCompactStart = () => {
          (bridge as unknown as { disposeAbort: AbortController }).disposeAbort.abort(new Error("abort compact"));
        };
        const aborted = await bridge.compactSession(sid);
        expect(aborted.compacted).toBe(false);
        expect(aborted.reason).toBe("Antigravity /compact aborted");
        expect(cancelCalls).toBe(2);
        expect(disposeCalls).toBe(1);
        const s = (bridge as unknown as { sessions: Map<string, { proc?: unknown; acpSessionId?: string }> }).sessions.get(sid);
        expect(s?.proc).toBeUndefined();
        expect(s?.acpSessionId).toBeUndefined();
        expect(failSpy).not.toHaveBeenCalled();
        failSpy.mockRestore();
    });

    await withTempDir("agy-compact-abort-err-", async (directory) => {
      const harness = createLifecycleHarness(directory);
      const bridge = harness.makeBridge();
      const failSpy = spyOn(bridge as unknown as { recordUpstreamFailure: (...args: unknown[]) => void }, "recordUpstreamFailure");
      const ensureSpy = spyOn(bridge as unknown as { ensureAcpSession: () => Promise<never> }, "ensureAcpSession")
        .mockRejectedValue(Object.assign(new Error("Aborted"), { name: "AbortError" }));
        const sid = "ses_compact_abort_err";
        harness.storage.data.set(`opencode-agy-client:session:${sid}`, "acp-stored-1");
        const res = await bridge.compactSession(sid);
        expect(res.compacted).toBe(false);
        expect(failSpy).not.toHaveBeenCalled();
        expect(bridge.getActiveCooldowns()).toEqual([]);
        ensureSpy.mockRestore();
        failSpy.mockRestore();
    });
  });

  test("JSON-RPC -32800 maps to 499 request_cancelled, prevents resume retry, and settles prompt as cancelled", async () => {
    const cancelledRpcErr = toUpstreamApiCallError(new AcpRpcError("Request cancelled", -32800));
    expect(cancelledRpcErr.statusCode).toBe(499);
    expect(cancelledRpcErr.isRetryable).toBe(false);
    expect(cancelledRpcErr.responseBody).toContain("request_cancelled");

    const abortErr = toUpstreamApiCallError(Object.assign(new Error("Aborted"), { name: "AbortError" }));
    expect(abortErr.statusCode).toBe(499);
    expect(abortErr.isRetryable).toBe(false);
    expect(abortErr.responseBody).toContain("request_cancelled");

    await withTempDir("agy-rpc-32800-", async (directory) => {
      const harness = createLifecycleHarness(directory);
      let resumeCalls = 0;
      const bridge = harness.makeBridge({
        resumeRetryDelayMs: 0,
        createProc: (procOptions: { readonly onExit?: (code: number | null, sig: NodeJS.Signals | null, tail: string) => void }) => {
          const p = makeFakeAcpProc({
            disposed: false,
            initialize: async () => ({ agentInfo: { version: "1.6.0" } }),
            resumeSession: async () => {
              resumeCalls += 1;
              throw new AcpRpcError("Request cancelled", -32800);
            },
            newSession: async () => ({ sessionId: "acp-fresh-32800", models: { currentModelId: "gemini-4-neon" } }),
            prompt: async () => {
              throw new AcpRpcError("Request cancelled", -32800);
            },
            dispose: async () => {
              p.disposed = true;
              p.isClosed = true;
              procOptions.onExit?.(0, null, "");
            },
          });
          return p;
        },
      });
        const sid = "ses_32800";
        harness.storage.data.set(`opencode-agy-client:session:${sid}`, "acp-old-32800");
        const res = await bridge.createLanguageModel("gemini-4-neon").doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
          headers: primaryHeaders(sid, "build"),
        } as unknown as Parameters<ReturnType<AgySessionBridge["createLanguageModel"]>["doStream"]>[0]);
        const chunks = await drainStream(res.stream);
        expect(resumeCalls).toBe(1);
        expect(chunks.some((c) => c.type === "error")).toBe(false);
        const finish = chunks.find((c) => c.type === "finish") as { finishReason?: { raw?: string } } | undefined;
        expect(finish?.finishReason?.raw).toBe("cancelled");
    });
  });
});

describe("session bridge regression fixes (#5 #20 #21)", () => {
  test("#5 persistInterruptedTurns re-persists deferred restart waiting sessions across reload and shutdown", async () => {
    await withTempDir("agy-deferred-restart-persist-", async (directory) => {
      const storage = createStorage();
      const sid = "ses_parent_wait";
      const pending = new Map<string, Array<Record<string, any>>>([
        [sid, [{ sessionID: "ses_child_live", agent: "explore", description: "still running" }]],
      ]);
      const syntheticCalls: string[] = [];
      const fakeBroker: Record<string, any> = {
        isEnabled: true,
        isChildSession: (id: string) => id.startsWith("ses_child"),
        ownsChildSession: () => false,
        hasActiveRuns: (id: string) => (pending.get(id)?.length ?? 0) > 0,
        hasOtherActiveRuns: () => false,
        findPendingParentSubagentWork: async (id: string) => pending.get(id) ?? [],
        reconcileActiveRuns: async () => {},
        listActiveRuns: (id: string) => pending.get(id) ?? [],
        consumeSettledChildIds: () => new Set<string>(),
        revokeSession: async () => {},
      };
      const makeBridge = () => minimalTrackedBridge(directory, storage, {
        subagentBroker: fakeBroker,
        batchFlushGraceMs: 20,
      }, {
        session: {
          get: async ({ sessionID }: { readonly sessionID: string }) => ({
            id: sessionID,
            model: { providerID: ACP_PROVIDER_ID, id: "gemini-4-neon" },
            location: { directory },
          }),
          context: async () => [],
          wait: async () => {},
          synthetic: async ({ sessionID }: { readonly sessionID: string }) => {
            syntheticCalls.push(sessionID);
          },
        },
      });
      const bridge = makeBridge();
      let bridge2: AgySessionBridge | undefined;
        const restartText =
          "The server restarted while you were working. Continue from where you left off without repeating completed work.";
        const { stream } = await bridge.createLanguageModel("gemini-4-neon").doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: restartText }] }],
          headers: primaryHeaders(sid, "build"),
        } as unknown as Parameters<ReturnType<AgySessionBridge["createLanguageModel"]>["doStream"]>[0]);
        const summary = await drainStreamSummary(stream);
        expect(summary.rawFinish).toBe("subagent_restart_waiting");
        const internal = bridge as unknown as {
          readonly sessions: Map<string, Record<string, any>>;
          getOrCreateSession: (id: string) => Record<string, any>;
          interruptedTurnsStorageKey: () => string;
        };
        expect(internal.sessions.get(sid)?.deferredRestartWaiting).toBe(true);
        internal.getOrCreateSession("ses_child_wait").deferredRestartWaiting = true;
        internal.getOrCreateSession("ses_cancelled_wait").deferredRestartWaiting = true;
        await bridge.clearPersistedInterruptedTurn("ses_cancelled_wait");
        const key = internal.interruptedTurnsStorageKey();

        await bridge.persistInterruptedTurns({ reason: "reload" });
        const persistedReload = storage.data.get(key) as { readonly sessions?: readonly string[] } | undefined;
        expect(persistedReload?.sessions).toEqual([sid]);

        await bridge.disposeAll({ allowHandover: false, reason: "shutdown" });
        const persistedShutdown = storage.data.get(key) as
          | { readonly reason?: string; readonly sessions?: readonly string[] }
          | undefined;
        expect(persistedShutdown?.sessions).toEqual([sid]);
        expect(persistedShutdown?.reason).toBe("shutdown");

        bridge2 = makeBridge();
        await bridge2.resumeInterruptedTurns({ retryDelaysMs: [], jitterMaxMs: 0, settleTimeoutMs: 10 });
        expect(syntheticCalls).toEqual([]);
        const resumed = bridge2 as unknown as { readonly sessions: Map<string, Record<string, any>> };
        expect(resumed.sessions.get(sid)?.deferredRestartWaiting).toBe(true);
    });
  });

  test("#20 revive abort or disposal finishes as cancelled or plugin_disposed without 500 session_replaced", async () => {
    for (const mode of ["abort", "dispose"] as const) {
      await withTempDir(`agy-revive-${mode}-`, async (directory) => {
        const harness = createLifecycleHarness(directory);
        const gate = makeGate("revive");
        let procCount = 0;
        const bridge = harness.makeBridge({
          createProc: (procOptions: {
            readonly onExit?: (code: number | null, signal: NodeJS.Signals | null, tail: string) => void;
          }) => {
            const index = ++procCount;
            const proc: Record<string, any> = makeFakeAcpProc({
              initialize: async () => {
                if (index === 2) {
                  gate.markEntered();
                  return await new Promise<never>(() => {});
                }
                return { agentInfo: { version: "1.6.0" } };
              },
              newSession: async () => ({
                sessionId: `acp-revive-${index}`,
                models: { currentModelId: index === 1 ? "stale-model" : "gemini-4-neon" },
              }),
              setModel: async () => {
                if (index === 1) proc.isClosed = true;
                return {};
              },
              prompt: async () => ({ stopReason: "end_turn" }),
              dispose: async () => {
                proc.disposed = true;
                proc.isClosed = true;
                procOptions?.onExit?.(0, null, "");
              },
            });
            return proc;
          },
        });
        const abortController = new AbortController();
          const { stream } = await bridge.createLanguageModel("gemini-4-neon").doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "revive" }] }],
            headers: primaryHeaders(`ses_revive_${mode}`, "build"),
            ...(mode === "abort" ? { abortSignal: abortController.signal } : {}),
          } as unknown as Parameters<ReturnType<AgySessionBridge["createLanguageModel"]>["doStream"]>[0]);
          const draining = drainStreamSummary(stream);
          await gate.enteredPromise;
          if (mode === "abort") {
            abortController.abort();
          } else {
            const internal = bridge as unknown as { disposed: boolean; disposeAbort: AbortController };
            internal.disposed = true;
            internal.disposeAbort.abort(new Error("opencode-agy-client plugin was disposed"));
          }
          const summary = await draining;
          expect(summary.error).toBeUndefined();
          expect(summary.rawFinish).toBe(mode === "abort" ? "cancelled" : "plugin_disposed");
      });
    }
  });

  test("#21 flushBufferedOnly preserves buffered subagent results when resetSession runs first", async () => {
    await withTempDir("agy-flush-reset-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge, promptCalls } = harness;
      const sid = "ses_flush_buffered_reset";
        const internal = bridge as unknown as {
          getOrCreateSession: (id: string) => Record<string, any>;
        };
        const session = internal.getOrCreateSession(sid);
        const buffered =
          '<background-result kind="subagent" sessionID="ses_child_buf" state="completed">buffered-child-result</background-result>';
        session.bufferedBackgroundResults = [buffered];
        session.pendingBatchFlush = true;
        session.revertStaged = true;
        const { stream } = await bridge.createLanguageModel("gemini-4-neon").doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "[opencode-agy-client:batch-flush]" }] }],
          headers: primaryHeaders(sid, "build"),
        } as unknown as Parameters<ReturnType<AgySessionBridge["createLanguageModel"]>["doStream"]>[0]);
        const summary = await drainStreamSummary(stream);
        expect(summary.rawFinish).toBe("end_turn");
        expect(promptText(promptCalls)).toContain("buffered-child-result");
        expect(session.bufferedBackgroundResults).toBeUndefined();
    });
  });
});

describe("session bridge regression fixes B24 B25 B26", () => {
  const settleMs = (ms = 15) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  test("B24(a) abort during buildMcpServers revokes late host MCP session capabilities", async () => {
    await withTempDir("agy-b24a-abort-mcp-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      // SAFETY: test inspects private bridge fields and installs a fake worktree host.
      const anyBridge = bridge as any;
      const sid = "ses_b24a_abort_mcp";
      let markBuildEntered: () => void = () => {};
      const buildEntered = new Promise<void>((resolve) => {
        markBuildEntered = resolve;
      });
      let releaseBuild: () => void = () => {};
      const buildGate = new Promise<void>((resolve) => {
        releaseBuild = resolve;
      });
      const activeSessions = new Set<string>();
        anyBridge.worktreesEnabled = true;
        anyBridge.worktreeBridgeHost = {
          isEnabled: true,
          buildMcpServer: async (sessionID: string) => {
            markBuildEntered();
            await buildGate;
            activeSessions.add(sessionID);
            return { type: "http", name: "opencode-worktree", url: "http://127.0.0.1:1/wt", headers: [] };
          },
          revokeSession: async (sessionID: string) => {
            activeSessions.delete(sessionID);
          },
          getAvailableToolNames: () => ["worktree_list"],
          getStatusInfo: () => ({ enabled: true, tools: ["worktree_list"], activeSessions: activeSessions.size }),
          dispose: async () => {},
        };
        const controller = new AbortController();
        const streamPromise = bridge.createLanguageModel("gemini-4-neon").doStream({
          prompt: userPrompt,
          headers: primaryHeaders(sid, "build"),
          abortSignal: controller.signal,
        } as Parameters<ReturnType<AgySessionBridge["createLanguageModel"]>["doStream"]>[0]);
        await buildEntered;
        controller.abort();
        const result = await streamPromise;
        await drainStream(result.stream);
        expect(activeSessions.has(sid)).toBe(false);
        releaseBuild();
        await settleMs(25);
        expect(activeSessions.has(sid)).toBe(false);
    });
  });

  test("B24(b) abort during assembleTurnContextBlocks leaves batch buffer, replay flag, and instruction hashes untouched", async () => {
    await withTempDir("agy-b24b-assemble-abort-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge, storage } = harness;
      // SAFETY: test inspects private bridge fields and installs a fake subagent broker.
      const anyBridge = bridge as any;
      const sid = "ses_b24b_assemble_abort";
      let markReconcileEntered: () => void = () => {};
      const reconcileEntered = new Promise<void>((resolve) => {
        markReconcileEntered = resolve;
      });
      let releaseReconcile: () => void = () => {};
      const reconcileGate = new Promise<void>((resolve) => {
        releaseReconcile = resolve;
      });
      const fakeBroker: Record<string, any> = {
        isEnabled: true,
        isChildSession: () => false,
        ownsChildSession: () => false,
        hasActiveRuns: () => false,
        hasOtherActiveRuns: () => false,
        listActiveRuns: () => [],
        findPendingParentSubagentWork: async () => [],
        reconcileActiveRuns: async () => {
          markReconcileEntered();
          await reconcileGate;
        },
        consumeSettledChildIds: () => new Set<string>(),
        buildMcpServer: async () => ({ type: "http", name: "opencode-subagent", url: "http://127.0.0.1:1/sub", headers: [] }),
        revokeSession: async () => {},
      };
        anyBridge.bridgeOptions.subagentBroker = fakeBroker;
        bridge.setSessionInstructions(sid, "B24B FRESH INSTRUCTIONS");
        const s = anyBridge.getOrCreateSession(sid);
        const buffered = '<background-result kind="subagent" sessionID="ses_child_b24b" state="completed">pending-bg</background-result>';
        s.bufferedBackgroundResults = [buffered];
        s.pendingSilentCompactionInstructionReplay = true;
        s.injectedOpenCodeInstructionsHash = "stored-old-instructions-hash";
        const instructionsKey = `opencode-agy-client:instructions:${sid}`;
        storage.data.set(instructionsKey, "stored-old-instructions-hash");
        const controller = new AbortController();
        const streamPromise = bridge.createLanguageModel("gemini-4-neon").doStream({
          prompt: userPrompt,
          headers: primaryHeaders(sid, "build"),
          abortSignal: controller.signal,
        } as Parameters<ReturnType<AgySessionBridge["createLanguageModel"]>["doStream"]>[0]);
        await reconcileEntered;
        controller.abort();
        const result = await streamPromise;
        await drainStream(result.stream);
        releaseReconcile();
        await settleMs(30);
        expect(s.bufferedBackgroundResults).toEqual([buffered]);
        expect(s.pendingSilentCompactionInstructionReplay).toBe(true);
        expect(s.injectedOpenCodeInstructionsHash).toBe("stored-old-instructions-hash");
        expect(storage.data.get(instructionsKey)).toBe("stored-old-instructions-hash");
    });
  });

  test("B25 idle reaper and retireIdleChildSession skip sessions holding sessionOpLock", async () => {
    await withTempDir("agy-b25-idle-lock-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      // SAFETY: test installs a session holding sessionOpLock and inspects private bridge state.
      const anyBridge = bridge as any;
      const makeLocked = (sid: string, child: boolean) => {
        const s = anyBridge.getOrCreateSession(sid);
        s.cwd = directory;
        s.isChildSession = child;
        s.lastActivityAt = Date.now() - 20 * 60_000;
        let release: () => void = () => {};
        s.sessionOpLock = new Promise<void>((resolve) => {
          release = resolve;
        });
        const proc: any = {
          isClosed: false,
          disposed: false,
          supportsCloseSession: () => false,
          dispose: async () => {
            proc.disposed = true;
            proc.isClosed = true;
          },
        };
        s.proc = proc;
        return { s, proc, release };
      };
      const retireSession = makeLocked("ses_b25_retire_locked", true);
      const reapSession = makeLocked("ses_b25_reap_locked", false);
        anyBridge.ctx.session.get = async ({ sessionID }: any) => ({ id: sessionID, parentID: "ses_parent_b25", location: { directory } });
        expect(await bridge.retireIdleChildSession("ses_b25_retire_locked", 0)).toBe(false);
        expect(retireSession.proc.disposed).toBe(false);
        expect(retireSession.s.proc).toBe(retireSession.proc);
        await anyBridge.reapIdleSessions();
        expect(reapSession.proc.disposed).toBe(false);
        expect(reapSession.s.proc).toBe(reapSession.proc);
        retireSession.s.sessionOpLock = undefined;
        reapSession.s.sessionOpLock = undefined;
        retireSession.release();
        reapSession.release();
        await anyBridge.reapIdleSessions();
        expect(retireSession.proc.disposed).toBe(true);
        expect(reapSession.proc.disposed).toBe(true);
    });
  });

  test("B26(a) concurrent forks from the same parent strictly serialize via parent sessionOpLock", async () => {
    await withTempDir("agy-b26a-fork-race-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge, storage } = harness;
      // SAFETY: test overrides the fake ACP process forkSession and inspects private bridge state.
      const anyBridge = bridge as any;
      const parentID = "ses_b26a_parent";
      let releaseFirst: () => void = () => {};
        const model = bridge.createLanguageModel("gemini-4-neon");
        const warm = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(parentID, "build") } as Parameters<ReturnType<AgySessionBridge["createLanguageModel"]>["doStream"]>[0]);
        await drainStream(warm.stream);
        const parent = anyBridge.sessions.get(parentID);
        let inFlight = 0;
        let maxInFlight = 0;
        let forkCalls = 0;
        let markFirstEntered: () => void = () => {};
        const firstEntered = new Promise<void>((resolve) => {
          markFirstEntered = resolve;
        });
        const firstGate = new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        parent.proc.forkSession = async () => {
          forkCalls += 1;
          const call = forkCalls;
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          try {
            if (call === 1) {
              markFirstEntered();
              await firstGate;
            } else {
              await settleMs(10);
            }
            return { sessionId: `acp-b26a-fork-${call}`, models: { currentModelId: "gemini-4-neon" } };
          } finally {
            inFlight -= 1;
          }
        };
        const children = ["ses_b26a_child_1", "ses_b26a_child_2", "ses_b26a_child_3"];
        const forks = children.map((childID) =>
          bridge.handleSessionForked(childID, { parentID, boundary: { type: "through" } }),
        );
        await firstEntered;
        await settleMs(5);
        releaseFirst();
        await Promise.all(forks);
        expect(maxInFlight).toBe(1);
        for (const childID of children) {
          expect(storage.data.get(`opencode-agy-client:session:${childID}`)).toBeTruthy();
        }
    });
  });

  test("B26(b) handleSessionForked closes the forked ACP session when deleted mid-RPC without persisting it", async () => {
    await withTempDir("agy-b26b-fork-delete-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge, storage } = harness;
      // SAFETY: test overrides the fake ACP process forkSession/closeSession and inspects private state.
      const anyBridge = bridge as any;
      const parentID = "ses_b26b_parent";
      const childID = "ses_b26b_child";
      let releaseFork: () => void = () => {};
        const model = bridge.createLanguageModel("gemini-4-neon");
        const warm = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(parentID, "build") } as Parameters<ReturnType<AgySessionBridge["createLanguageModel"]>["doStream"]>[0]);
        await drainStream(warm.stream);
        const parent = anyBridge.sessions.get(parentID);
        let markForkEntered: () => void = () => {};
        const forkEntered = new Promise<void>((resolve) => {
          markForkEntered = resolve;
        });
        const forkGate = new Promise<void>((resolve) => {
          releaseFork = resolve;
        });
        const closeCalls: string[] = [];
        const orphanAcpId = "acp-b26b-orphan";
        parent.proc.forkSession = async () => {
          markForkEntered();
          await forkGate;
          return { sessionId: orphanAcpId, models: { currentModelId: "gemini-4-neon" } };
        };
        parent.proc.closeSession = async (acpId: string) => {
          closeCalls.push(acpId);
        };
        const forkPromise = bridge.handleSessionForked(childID, { parentID, boundary: { type: "through" } });
        await forkEntered;
        const deletePromise = bridge.deleteSession(childID);
        await settleMs(5);
        releaseFork();
        await Promise.all([forkPromise, deletePromise]);
        expect(closeCalls).toContain(orphanAcpId);
        expect(storage.data.has(`opencode-agy-client:session:${childID}`)).toBe(false);
    });
  });
});

describe("session bridge regression fixes B27 B28 B29", () => {
  const settleMs = (ms = 15) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  test("Bugs 27-29 B27: handleProcExit rejects only the exited turn's acpPermissionId and not a newly opened permission", async () => {
    await withTempDir("agy-b27-proc-exit-perm-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      // SAFETY: test invokes private exit and permission paths and inspects the permission list.
      const anyBridge = bridge as any;
      const sid = "ses_b27_exit_perm";
      const proc = makeFakeAcpProc({ dispose: async () => {} });
        harness.permissionControl.assertImpl = () => new Promise<void>(() => {});
        const s = anyBridge.getOrCreateSession(sid);
        s.cwd = directory;
        s.agent = "build";
        s.proc = proc;
        void anyBridge.handlePermissionRequest(s, {
          sessionId: "acp_b27_exit_perm",
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
          toolCall: { toolCallId: "tc_b27_old", kind: "edit", name: "edit", title: "Edit old.ts" },
        });
        await settleMs(5);
        const owned = [...anyBridge.pendingPermissions.values()][0];
        expect(owned?.sessionID).toBe(sid);
        harness.permissionControl.listResult = [
          { id: "req-old-turn", metadata: { acpPermissionId: owned.acpPermissionId } },
          { id: "perm-new-turn", metadata: { acpPermissionId: "acp-perm-new-turn" } },
        ];
        anyBridge.handleProcExit(s, proc, 0, null, "", false);
        await settleMs(10);
        expect(harness.permissionControl.replyCalls.map((call: any) => call.requestID)).toEqual(["req-old-turn"]);
        expect(harness.permissionControl.replyCalls[0]?.decision).toBe("reject");
    });
  });

  test("Bugs 27-29 B28: rejected or false closeSession drops the probe proc instead of parking warmProc", async () => {
    await withTempDir("agy-b28-probe-close-", async (directory) => {
      for (const mode of ["reject", "false"] as const) {
        const harness = createBridgeHarness(directory);
        const { bridge } = harness;
        // SAFETY: test wraps the fake ACP proc factory and inspects the warm proc slot.
        const anyBridge = bridge as any;
        const procs: any[] = [];
        const original = anyBridge.createProcFn.bind(anyBridge);
        anyBridge.createProcFn = (opts: any) => {
          const proc = original(opts);
          procs.push(proc);
          proc.closeSession = async () => {
            if (mode === "reject") throw new Error("close failed");
            return false;
          };
          proc.dispose = async () => {
            proc.disposed = true;
            proc.isClosed = true;
          };
          return proc;
        };
        anyBridge.bridgeOptions = {
          ...anyBridge.bridgeOptions,
          resolveBinaryDiagnostic: () => ({ path: "C:\\tools\\agy.exe", error: null }),
        };
        anyBridge.cachedBinaryDiagnostic = undefined;
        anyBridge.binaryDiagnosticPromise = undefined;
          expect(await bridge.probeCatalogAndHealth({ force: true })).toEqual({ status: "ok" });
          expect(procs).toHaveLength(1);
          expect(anyBridge.warmProc).toBeUndefined();
          expect(procs[0].disposed).toBe(true);
      }
    });
  });

  test("Bugs 27-29 B29: suppressed-turn filtering omits stripped historical background-result blocks from the prompt", async () => {
    await withTempDir("agy-b29-bg-suppressed-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      // SAFETY: test calls private loadPriorMessagesFromContext to inspect filterSettledBackgroundPrompt().prompt.
      const anyBridge = bridge as any;
        const prior = await anyBridge.loadPriorMessagesFromContext(
          "ses_b29_suppressed",
          [
            {
              type: "user",
              text: 'Earlier question <background-result kind="subagent" sessionID="ses_child_b29" state="completed">historical-bg-payload</background-result>',
            },
            { type: "assistant", content: [{ type: "text", text: "Earlier reply" }] },
            {
              type: "user",
              text: '<background-result kind="subagent" sessionID="ses_child_b29" state="completed">trailing-bg-payload</background-result>',
            },
          ],
          new Map([["ses_child_b29:completed", 2]]),
        );
        const serialized = JSON.stringify(prior);
        expect(serialized).toContain("Earlier question");
        expect(serialized).not.toContain("background-result");
        expect(serialized).not.toContain("historical-bg-payload");
    });
  });
});

describe("session bridge regression fixes Bugs 31-32", () => {
  const btwHeaders = (sessionID: string) => ({
    "x-opencode-session-id": sessionID,
    "x-opencode-request-kind": "generate",
    "x-opencode-agent": "build",
  });

  test("Bugs 31-32 B31(a): shutdown-interrupted Aborted persists history checkpoints as interrupted before clearing activeTurn", async () => {
    await withTempDir("agy-b31a-shutdown-history-", async (directory) => {
      let markPromptEntered: () => void = () => {};
      const promptEntered = new Promise<void>((resolve) => {
        markPromptEntered = resolve;
      });
      const harness = createBridgeHarness(directory, {
        onPrompt: async ({ registerCancel }) => {
          markPromptEntered();
          await new Promise<void>((resolve) => {
            registerCancel(resolve);
          });
          return { stopReason: "cancelled" };
        },
      });
      const { bridge, storage } = harness;
      // SAFETY: test inspects private bridge sessions and calls private interrupt paths.
      const anyBridge = bridge as any;
      const sid = "ses_b31a_shutdown_history";
        // SAFETY: test passes minimal OpenCode stream options accepted by doStream.
        const { stream } = await bridge.createLanguageModel("gemini-4-neon").doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "persist on shutdown abort" }] }],
          headers: primaryHeaders(sid, "build"),
        } as any);
        const draining = drainStream(stream).catch(() => []);
        await promptEntered;
        await bridge.handleShutdownInterrupt(sid);
        await bridge.handleInterrupt(sid, "Aborted");
        expect(anyBridge.sessions.get(sid)?.activeTurn).toBeUndefined();
        const saved = storage.data.get(`opencode-agy-client:history:${sid}`) as
          | { readonly checkpoints?: readonly unknown[]; readonly interrupted?: boolean }
          | undefined;
        expect(saved?.interrupted).toBe(true);
        expect(saved?.checkpoints?.length ?? 0).toBeGreaterThan(0);
        await draining;
    });
  });

  test("Bugs 31-32 B31(b): upstream API error flush retries drained buffered background results", async () => {
    await withTempDir("agy-b31b-upstream-flush-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      // SAFETY: test inspects private bridge sessions and calls handleUpstreamApiError directly.
      const anyBridge = bridge as any;
      const syntheticCalls: Array<{ readonly sessionID?: string; readonly text?: string }> = [];
      anyBridge.ctx.session.synthetic = async (input: any) => {
        syntheticCalls.push(input);
      };
      anyBridge.bridgeOptions.batchFlushGraceMs = 0;
      const buffered =
        '<background-result kind="subagent" sessionID="ses_child_b31b_upstream" state="completed">buffered-upstream</background-result>';
      const cases = [
        { sid: "ses_b31b_upstream_quota", message: "RESOURCE_EXHAUSTED (code 429): quota exceeded" },
        { sid: "ses_b31b_upstream_global", message: "PERMISSION_DENIED (code 403): upstream blocked" },
      ] as const;
        for (const c of cases) {
          syntheticCalls.length = 0;
          const s = anyBridge.getOrCreateSession(c.sid);
          s.bufferedBackgroundResults = [buffered];
          s.pendingBatchFlush = false;
          s.batchFlushTimer = undefined;
          const turn = makeTestActiveTurn({ modelID: "gemini-4-neon", promptInFlight: true });
          s.activeTurn = turn;
          anyBridge.handleUpstreamApiError(s, turn, c.message, undefined, undefined, "gemini-4-neon", false);
          expect(s.activeTurn).toBeUndefined();
          expect(s.pendingBatchFlush).toBe(true);
          expect(syntheticCalls).toHaveLength(1);
          expect(syntheticCalls[0]).toMatchObject({
            sessionID: c.sid,
            text: "[opencode-agy-client:batch-flush]",
            resume: true,
          });
        }
    });
  });

  test("Bugs 31-32 B31(b): prompt rejection exit retries drained buffered background results", async () => {
    await withTempDir("agy-b31b-prompt-flush-", async (directory) => {
      const sid = "ses_b31b_prompt_reject";
      const buffered =
        '<background-result kind="subagent" sessionID="ses_child_b31b_prompt" state="completed">buffered-prompt</background-result>';
      const syntheticCalls: Array<{ readonly sessionID?: string; readonly text?: string }> = [];
      let anyBridge: any;
      const harness = createBridgeHarness(directory, {
        onPrompt: async () => {
          anyBridge.sessions.get(sid).bufferedBackgroundResults = [buffered];
          throw new Error("prompt transport failed");
        },
      });
      const { bridge } = harness;
      // SAFETY: test inspects private bridge sessions and replaces the synthetic session callback.
      anyBridge = bridge as any;
      anyBridge.ctx.session.synthetic = async (input: any) => {
        syntheticCalls.push(input);
      };
      anyBridge.bridgeOptions.batchFlushGraceMs = 0;
        // SAFETY: test passes minimal OpenCode stream options accepted by doStream.
        const { stream } = await bridge.createLanguageModel("gemini-4-neon").doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "trigger prompt rejection" }] }],
          headers: primaryHeaders(sid, "build"),
        } as any);
        const summary = await drainStreamSummary(stream);
        expect(summary.error).toBeDefined();
        const s = anyBridge.sessions.get(sid);
        expect(s.activeTurn).toBeUndefined();
        expect(s.bufferedBackgroundResults).toEqual([buffered]);
        expect(s.pendingBatchFlush).toBe(true);
        expect(syntheticCalls).toHaveLength(1);
        expect(syntheticCalls[0]).toMatchObject({
          sessionID: sid,
          text: "[opencode-agy-client:batch-flush]",
          resume: true,
        });
    });
  });

  test("Bugs 31-32 B32(a): subagent MCP failure propagates status warning and leaves subagentAttached false", async () => {
    await withTempDir("agy-b32a-subagent-warning-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      // SAFETY: test installs a fake subagent broker and inspects private session attachment state.
      const anyBridge = bridge as any;
      const sid = "ses_b32a_subagent_fail";
      const readyStatus = {
        state: "ready",
        serverName: "opencode-subagent",
        activeRuns: 0,
        maxOutputBytes: 32_768,
        modelResolution: "override > agent.model > OpenCode default (non-orchestrator)",
      };
      const fakeBroker: any = {
        isEnabled: true,
        hasActiveRuns: () => false,
        isChildSession: () => false,
        ownsChildSession: () => false,
        buildMcpServer: async () => {
          throw new Error("subagent bridge exploded");
        },
        revokeSession: async () => {},
        getStatusInfo: () => readyStatus,
      };
      anyBridge.bridgeOptions.subagentBroker = fakeBroker;
        const model = bridge.createLanguageModel("gemini-4-neon");
        // SAFETY: test passes minimal OpenCode stream options accepted by doStream.
        const first = await model.doStream({ prompt: userPrompt, headers: primaryHeaders(sid, "build") } as any);
        await drainStream(first.stream);
        const s = anyBridge.sessions.get(sid);
        expect(s.subagentAttached).toBe(false);
        expect(anyBridge.subagentWarning).toContain("subagent bridge exploded");
        expect(bridge.getStatusSnapshot(sid).bridges.subagents).toEqual({
          state: "unavailable",
          warning: expect.stringContaining("subagent bridge exploded"),
        });

        fakeBroker.buildMcpServer = async () => ({
          type: "http",
          name: "opencode-subagent",
          url: "http://127.0.0.1:1/sub",
          headers: [],
        });
        await bridge.disposeSessionProcess(sid);
        const secondPrompt = [
          ...userPrompt,
          { role: "assistant", content: [{ type: "text", text: "Completed" }] },
          { role: "user", content: [{ type: "text", text: "second turn" }] },
        ];
        // SAFETY: test passes minimal OpenCode stream options accepted by doStream.
        const second = await model.doStream({ prompt: secondPrompt, headers: primaryHeaders(sid, "build") } as any);
        await drainStream(second.stream);
        expect(s.subagentAttached).toBe(true);
        expect(anyBridge.subagentWarning).toBeUndefined();
        expect(bridge.getStatusSnapshot(sid).bridges.subagents).toEqual(readyStatus);

        anyBridge.bridgeOptions.subagentWarning = "constructor subagent warning";
        anyBridge.subagentWarning = "constructor subagent warning";
        const built = await anyBridge.buildMcpServers(sid, directory, true, "build", false, false, false);
        expect(built.subagentWarning).toBe("constructor subagent warning");
        expect(anyBridge.subagentWarning).toBe("constructor subagent warning");
    });
  });

  test("Bugs 31-32 B32(b): terminal tool update with null rawOutput preserves streamed chunks and keeps direct outputs", async () => {
    await withTempDir("agy-b32b-null-rawoutput-", async (directory) => {
      // SAFETY: test constructs a minimal bridge context without a real host.
      const bridge = minimalTrackedBridge(directory);
      // SAFETY: test invokes private ACP update handling and inspects emitted tool-result events.
      const anyBridge = bridge as any;
        const s = anyBridge.getOrCreateSession("ses_b32b_tool");
        const events: any[] = [];
        const turn = {
          modelID: "gemini-4-neon",
          partSeq: 0,
          activeNativeTools: new Map(),
          codeModeExecutions: new Map(),
          emittedStepCallIds: new Set(),
          pendingStepCallIds: new Set(),
          resolvedQuestionsByCallId: new Map(),
          resolvedQuestionQueue: [],
          controller: { enqueue: (ev: any) => events.push(ev) },
        };
        s.activeTurn = turn;
        anyBridge.handleAcpUpdate(s, {
          sessionUpdate: "tool_call",
          toolCallId: "tc_null",
          name: "read",
          kind: "read",
          status: "pending",
          rawInput: { path: "a.ts" },
        });
        anyBridge.handleAcpUpdate(s, {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_null",
          status: "in_progress",
          content: [{ type: "text", text: "streamed-first " }],
        });
        anyBridge.handleAcpUpdate(s, {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_null",
          status: "in_progress",
          content: [{ type: "text", text: "streamed-second" }],
        });
        anyBridge.handleAcpUpdate(s, {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_null",
          status: "completed",
          rawOutput: null,
          content: [],
        });
        const nullResult = events.find((e) => e.type === "tool-result" && e.toolCallId === "tc_null");
        expect(nullResult?.result).toEqual({ type: "text", value: expect.stringContaining("streamed-first") });
        expect(String(nullResult?.result?.value ?? "")).toContain("streamed-second");
        expect(String(nullResult?.result?.value ?? "")).not.toContain("completed");

        anyBridge.handleAcpUpdate(s, {
          sessionUpdate: "tool_call",
          toolCallId: "tc_direct",
          name: "read",
          kind: "read",
          status: "pending",
          rawInput: { path: "b.ts" },
        });
        anyBridge.handleAcpUpdate(s, {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_direct",
          status: "in_progress",
          content: [{ type: "text", text: "streamed ignored" }],
        });
        anyBridge.handleAcpUpdate(s, {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_direct",
          status: "completed",
          rawOutput: "direct-output",
        });
        const directResult = events.find((e) => e.type === "tool-result" && e.toolCallId === "tc_direct");
        expect(directResult?.result).toEqual({ type: "text", value: "direct-output" });

        anyBridge.handleAcpUpdate(s, {
          sessionUpdate: "tool_call",
          toolCallId: "tc_content",
          name: "read",
          kind: "read",
          status: "pending",
          rawInput: { path: "c.ts" },
        });
        anyBridge.handleAcpUpdate(s, {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_content",
          status: "in_progress",
          content: [{ type: "text", text: "streamed old" }],
        });
        anyBridge.handleAcpUpdate(s, {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_content",
          status: "completed",
          rawOutput: null,
          content: [{ type: "text", text: "final content" }],
        });
        const contentResult = events.find((e) => e.type === "tool-result" && e.toolCallId === "tc_content");
        expect(contentResult?.result).toEqual({ type: "text", value: "final content" });
    });
  });

  const runBtwStopReasonTurn = async (stopReason: "max_tokens" | "refusal") => {
    let outcome: { readonly unifiedFinish?: string; readonly rawFinish?: string; readonly parked: boolean } | undefined;
    await withTempDir(`agy-b32c-btw-${stopReason}-`, async (directory) => {
      const sid = `ses_b32c_${stopReason}`;
      const harness = createBridgeHarness(directory, {
        onPrompt: async ({ sessionId, handlers }) => {
          handlers.onUpdate?.(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `answer-${stopReason}` },
          });
          return { stopReason };
        },
      });
      const { bridge } = harness;
      // SAFETY: test injects a binary diagnostic stub and inspects the private btw warm slot.
      const anyBridge = bridge as any;
      anyBridge.bridgeOptions = {
        ...anyBridge.bridgeOptions,
        resolveBinaryDiagnostic: () => ({ path: "C:\\tools\\agy.exe", error: null }),
      };
      anyBridge.cachedBinaryDiagnostic = undefined;
      anyBridge.binaryDiagnosticPromise = undefined;
        // SAFETY: test passes minimal OpenCode stream options accepted by doStream.
        const { stream } = await bridge.createLanguageModel("gemini-4-neon").doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "side question?" }] }],
          headers: btwHeaders(sid),
        } as any);
        const summary = await drainStreamSummary(stream);
        expect(summary.error).toBeUndefined();
        outcome = { ...summary, parked: Boolean(anyBridge.btwWarmProc) };
    });
    return outcome!;
  };

  test("Bugs 31-32 B32(c): /btw max_tokens maps to length and does not park warmProc", async () => {
    const outcome = await runBtwStopReasonTurn("max_tokens");
    expect(outcome.unifiedFinish).toBe("length");
    expect(outcome.rawFinish).toBe("max_tokens");
    expect(outcome.parked).toBe(false);
  });

  test("Bugs 31-32 B32(c): /btw refusal maps to content-filter and does not park warmProc", async () => {
    const outcome = await runBtwStopReasonTurn("refusal");
    expect(outcome.unifiedFinish).toBe("content-filter");
    expect(outcome.rawFinish).toBe("refusal");
    expect(outcome.parked).toBe(false);
  });

  test("root session recovers opencode-subagent attachment on Turn 2 after Turn-1 buildMcpServer failure", async () => {
    await withTempDir("agy-turn2-subagent-attach-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      // SAFETY: test installs a fake subagent broker and inspects private session attachment state.
      const anyBridge = bridge as any;
      const sid = "ses_turn2_subagent_recover";
      const readyStatus = {
        state: "ready",
        serverName: "opencode-subagent",
        activeRuns: 0,
        maxOutputBytes: 32_768,
        modelResolution: "override > agent.model > OpenCode default (non-orchestrator)",
      };
      const buildArgs: any[][] = [];
      const fakeBroker: any = {
        isEnabled: true,
        hasActiveRuns: () => false,
        isChildSession: () => false,
        ownsChildSession: () => false,
        buildMcpServer: async (...args: any[]) => {
          buildArgs.push(args);
          if (buildArgs.length === 1) throw new Error("turn 1 subagent bridge failure");
          return { type: "http", name: "opencode-subagent", url: "http://127.0.0.1:1/sub", headers: [] };
        },
        revokeSession: async () => {},
        getStatusInfo: () => readyStatus,
      };
      anyBridge.bridgeOptions.subagentBroker = fakeBroker;
      const model = bridge.createLanguageModel("gemini-4-neon");
      await streamTurn(model, sid);
      const s = anyBridge.sessions.get(sid);
      expect(buildArgs).toHaveLength(1);
      expect(buildArgs[0][3]).toBe("gemini-4-neon");
      expect(s.subagentAttached).toBe(false);
      expect(anyBridge.subagentWarning).toContain("turn 1 subagent bridge failure");
      expect(bridge.getStatusSnapshot(sid).bridges.subagents).toEqual({
        state: "unavailable",
        warning: expect.stringContaining("turn 1 subagent bridge failure"),
      });

      const secondPrompt = [
        ...userPrompt,
        { role: "assistant", content: [{ type: "text", text: "Completed" }] },
        { role: "user", content: [{ type: "text", text: "second turn" }] },
      ];
      await streamTurn(model, sid, { prompt: secondPrompt });
      expect(buildArgs.length).toBeGreaterThanOrEqual(2);
      expect(buildArgs[1][3]).toBe("gemini-4-neon");
      expect(s.subagentAttached).toBe(true);
      expect(anyBridge.subagentWarning).toBeUndefined();
      expect(bridge.getStatusSnapshot(sid).bridges.subagents).toEqual(readyStatus);
    });
  });

  test("root agent wrapper omits subagent instruction when subagent MCP is not attached", async () => {
    for (const mode of ["throw", "undefined"] as const) {
      await withHarness(`agy-agent-wrapper-unattached-${mode}-`, (directory) => createAg151Harness(directory, { supportsSystemPromptAppend: true, builtins: true }), async (directory, harness) => {
        const rootID = `ses_agent_wrapper_unattached_${mode}`;
        const sentence = `When launching OpenCode subagents, call the opencode-subagent MCP "run" tool.`;
        // SAFETY: test overrides private subagentBroker.buildMcpServer and inspects private session attachment state.
        const anyBridge = harness.bridge as any;
        anyBridge.bridgeOptions.subagentBroker.buildMcpServer = mode === "throw"
          ? async () => { throw new Error("subagent MCP failed"); }
          : async () => undefined;
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const alphaOptions = { [ACP_PROVIDER_ID]: { agent: "alpha", agentSystem: "ALPHA CUSTOM SYSTEM" } };
        await streamTurn(model, rootID, { agent: "alpha", providerOptions: alphaOptions });
        const append = String(harness.newSessionCalls[0][1]?.antigravity?.systemPrompt?.append ?? "");
        expect(append).toContain("[Active OpenCode agent: alpha]");
        expect(append).toContain("ALPHA CUSTOM SYSTEM");
        expect(append).not.toContain(sentence);
        expect(anyBridge.sessions.get(rootID).subagentAttached).toBe(false);
      });
    }
  });
});

describe("session bridge regression fixes B9 B10 B13", () => {
  test("B9(a) refuses pending batch-flush marker turns without sticking pendingBatchFlush", async () => {
    for (const mode of ["cooldown", "abort", "model-select"] as const) {
      await withTempDir(`agy-b9a-${mode}-`, async (directory) => {
        const harness = createBridgeHarness(directory);
        const { bridge } = harness;
        // SAFETY: test inspects private session state and seeds a cooldown or failing proc.
        const anyBridge = bridge as any;
        const sid = `ses_b9a_${mode.replace("-", "_")}`;
        const syntheticCalls: Array<Record<string, unknown>> = [];
        anyBridge.ctx.session.synthetic = async (input: any) => { syntheticCalls.push(input); };
        anyBridge.bridgeOptions.batchFlushGraceMs = 0;
        const buffered =
          '<background-result kind="subagent" sessionID="ses_child_b9a" state="completed">b9-buffered</background-result>';
        const s = anyBridge.getOrCreateSession(sid);
        s.cwd = directory;
        s.agent = "build";
        s.bufferedBackgroundResults = [buffered];
        s.pendingBatchFlush = true;
        if (mode === "cooldown") {
          anyBridge.cooldownsByBucket.set("global", {
            until: Date.now() + 60_000,
            reason: "B9 cooldown refusal",
            startedAt: Date.now(),
          });
        }
        if (mode === "model-select") {
          const originalCreate = anyBridge.createProcFn.bind(anyBridge);
          anyBridge.createProcFn = (procOptions: any) => {
            const proc = originalCreate(procOptions);
            proc.setModel = async () => { throw new Error("model unavailable"); };
            return proc;
          };
        }
        const controller = new AbortController();
        if (mode === "abort") controller.abort();
        const modelID = mode === "model-select" ? "gemini-4-carbon" : "gemini-4-neon";
        // SAFETY: test passes minimal OpenCode stream options accepted by doStream.
        const { stream } = await bridge.createLanguageModel(modelID).doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "[opencode-agy-client:batch-flush]" }] }],
          headers: primaryHeaders(sid, "build"),
          ...(mode === "abort" ? { abortSignal: controller.signal } : {}),
        } as any);
        await drainStreamSummary(stream);
        expect(s.pendingBatchFlush).toBe(false);
        expect(s.bufferedBackgroundResults).toEqual([buffered]);
        bridge.notifySubagentRunsDrained(sid);
        expect(s.pendingBatchFlush).toBe(true);
        expect(syntheticCalls).toHaveLength(1);
        expect(syntheticCalls[0]).toMatchObject({
          sessionID: sid,
          text: "[opencode-agy-client:batch-flush]",
          resume: true,
        });
      });
    }
  });

  test("B9(b) session_replaced exit retries drained buffered background results", async () => {
    await withTempDir("agy-b9b-session-replaced-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      // SAFETY: test inspects private session state and stubs broker reconciliation and proc creation.
      const anyBridge = bridge as any;
      const sid = "ses_b9b_session_replaced";
      const syntheticCalls: Array<Record<string, unknown>> = [];
      anyBridge.ctx.session.synthetic = async (input: any) => { syntheticCalls.push(input); };
      anyBridge.bridgeOptions.batchFlushGraceMs = 0;
      const buffered =
        '<background-result kind="subagent" sessionID="ses_child_b9b" state="completed">b9b-buffered</background-result>';
      const fakeBroker: Record<string, any> = {
        isEnabled: true,
        isChildSession: () => false,
        ownsChildSession: () => false,
        hasActiveRuns: () => false,
        hasOtherActiveRuns: () => false,
        listActiveRuns: () => [],
        reconcileActiveRuns: async () => {
          const s = anyBridge.getOrCreateSession(sid);
          if (s.proc) s.proc.isClosed = true;
          s.bufferedBackgroundResults = [buffered];
        },
        buildMcpServer: async () => undefined,
        revokeSession: async () => {},
      };
      anyBridge.bridgeOptions.subagentBroker = fakeBroker;
      const originalCreate = anyBridge.createProcFn.bind(anyBridge);
      let procCount = 0;
      anyBridge.createProcFn = (procOptions: any) => {
        procCount += 1;
        if (procCount > 1) throw new Error("revive proc unavailable");
        return originalCreate(procOptions);
      };
      // SAFETY: test passes minimal OpenCode stream options accepted by doStream.
      const { stream } = await bridge.createLanguageModel("gemini-4-neon").doStream({
        prompt: userPrompt,
        headers: primaryHeaders(sid, "build"),
      } as any);
      const summary = await drainStreamSummary(stream);
      expect(summary.rawFinish).toBe("session_replaced");
      const s = anyBridge.sessions.get(sid);
      expect(s.activeTurn).toBeUndefined();
      expect(s.bufferedBackgroundResults).toEqual([buffered]);
      expect(s.pendingBatchFlush).toBe(true);
      expect(syntheticCalls).toHaveLength(1);
      expect(syntheticCalls[0]).toMatchObject({
        sessionID: sid,
        text: "[opencode-agy-client:batch-flush]",
        resume: true,
      });
    });
  });

  test("B10(a) overlapTeardown neutralizes retiring proc handlers before async closeSession resolves", async () => {
    await withTempDir("agy-b10a-overlap-handlers-", async (directory) => {
      const harness = createBridgeHarness(directory);
      const { bridge } = harness;
      // SAFETY: test installs a fake retiring proc and inspects private session/proc state.
      const anyBridge = bridge as any;
      const sid = "ses_b10a_overlap_handlers";
      let markCloseStarted: () => void = () => {};
      const closeStarted = new Promise<void>((resolve) => { markCloseStarted = resolve; });
      let releaseClose: () => void = () => {};
      const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
      const callbackCalls: string[] = [];
      const handlers: Record<string, (...args: any[]) => any> = {
        onUpdate: () => { callbackCalls.push("update"); },
        onPermissionRequest: async () => { callbackCalls.push("permission"); return { outcome: "cancelled" }; },
        onElicitationRequest: async () => { callbackCalls.push("elicitation"); return { action: "cancel" }; },
        onExit: () => { callbackCalls.push("exit"); },
      };
      const oldProc: Record<string, any> = {
        isClosed: false,
        supportsCloseSession: () => true,
        closeSession: async () => {
          markCloseStarted();
          await closeGate;
        },
        dispose: async () => { oldProc.isClosed = true; },
        rebindHandlers: (next: Record<string, any>) => { Object.assign(handlers, next); },
      };
      const s = anyBridge.getOrCreateSession(sid);
      s.cwd = directory;
      s.proc = oldProc;
      s.acpSessionId = "acp-b10a-old";
      anyBridge.activeProcs.add(oldProc);
      await bridge.resetSession(sid, { reason: "Session history changed", overlapTeardown: true });
      await closeStarted;
      expect(s.proc).toBeUndefined();
      expect(s.acpSessionId).toBeUndefined();
      try {
        handlers.onUpdate?.("acp-b10a-old", {
          sessionUpdate: "session_info_update",
          title: "Stale Old Title",
        });
        await handlers.onPermissionRequest?.({});
        await handlers.onElicitationRequest?.({});
        handlers.onExit?.(1, null, "");
        expect(callbackCalls).toEqual([]);
      } finally {
        releaseClose();
        await bridge.disposeAll({ allowHandover: false });
      }
    });
  });

  test("B10(b) concurrent resetSession or handleSessionMoved stops stale fork persistence", async () => {
    for (const mode of ["reset", "moved"] as const) {
      await withTempDir(`agy-b10b-fork-${mode}-`, async (directory) => {
        const harness = createBridgeHarness(directory);
        const { bridge, storage } = harness;
        // SAFETY: test overrides the fake ACP proc forkSession and inspects private session state.
        const anyBridge = bridge as any;
        const parentID = `ses_b10b_parent_${mode}`;
        const childID = `ses_b10b_child_${mode}`;
        const model = bridge.createLanguageModel("gemini-4-neon");
        // SAFETY: test passes minimal OpenCode stream options accepted by doStream.
        const warm = await model.doStream({
          prompt: userPrompt,
          headers: primaryHeaders(parentID, "build"),
        } as any);
        await drainStream(warm.stream);
        const parent = anyBridge.sessions.get(parentID);
        expect(parent?.proc).toBeTruthy();
        let markForkEntered: () => void = () => {};
        const forkEntered = new Promise<void>((resolve) => { markForkEntered = resolve; });
        let releaseFork: () => void = () => {};
        const forkGate = new Promise<void>((resolve) => { releaseFork = resolve; });
        parent.proc.forkSession = async () => {
          markForkEntered();
          await forkGate;
          return { sessionId: `acp-b10b-fork-${mode}`, models: { currentModelId: "gemini-4-neon" } };
        };
        const child = anyBridge.getOrCreateSession(childID);
        child.cwd = directory;
        const forkPromise = bridge.handleSessionForked(childID, {
          parentID,
          boundary: { type: "through" },
          cwd: directory,
        });
        await forkEntered;
        if (mode === "reset") await bridge.resetSession(childID, { reason: "Session history changed" });
        else await bridge.handleSessionMoved(childID, path.join(directory, "moved"));
        releaseFork();
        await forkPromise;
        expect(storage.data.has(`opencode-agy-client:session:${childID}`)).toBe(false);
        expect(storage.data.has(`opencode-agy-client:agent:${childID}`)).toBe(false);
        expect(child.acpSessionId).toBeUndefined();
        expect(child.injectedAgentInstructions).toBeUndefined();
      });
    }
  });

  test("B13 late standalone agentSystem for the same agent injects wrapper and records hash", async () => {
    for (const mode of ["undefined", "contained"] as const) {
      await withTempDir(`agy-b13-${mode}-`, async (directory) => {
        const harness = createBridgeHarness(directory);
        const { bridge, promptCalls, storage } = harness;
        const sid = `ses_b13_${mode}`;
        const model = bridge.createLanguageModel("gemini-4-neon");
        const firstOptions = mode === "undefined"
          ? { agent: "alpha", instructions: "SESSION INSTRUCTIONS" }
          : {
              agent: "alpha",
              agentSystem: "ALPHA SHARED SYSTEM",
              instructions: "SESSION INSTRUCTIONS\n\nALPHA SHARED SYSTEM",
            };
        await streamTurn(model, sid, {
          agent: "alpha",
          providerOptions: { [ACP_PROVIDER_ID]: firstOptions },
        });
        expect(promptText(promptCalls.slice(0, 1))).not.toContain("[Active OpenCode agent: alpha]");
        const beforeSecond = promptCalls.length;
        const secondPrompt = [
          ...userPrompt,
          { role: "assistant", content: [{ type: "text", text: "Completed" }] },
          { role: "user", content: [{ type: "text", text: "second turn" }] },
        ];
        await streamTurn(model, sid, {
          prompt: secondPrompt,
          agent: "alpha",
          providerOptions: {
            [ACP_PROVIDER_ID]: {
              agent: "alpha",
              agentSystem: "ALPHA LATE SYSTEM",
              instructions: firstOptions.instructions,
            },
          },
        });
        const secondText = promptText(promptCalls.slice(beforeSecond));
        expect(secondText).toContain("[Active OpenCode agent: alpha]");
        expect(secondText).toContain("ALPHA LATE SYSTEM");
        // SAFETY: test inspects private session agent hash state.
        const s = (bridge as any).sessions.get(sid);
        const expectedHash = createHash("sha256").update("ALPHA LATE SYSTEM").digest("hex");
        expect(s.injectedAgentInstructionsHash).toBe(expectedHash);
        expect(storage.data.get(`opencode-agy-client:agent-hash:${sid}`)).toBe(expectedHash);
      });
    }
  });
});

describe("session bridge regression fixes B11 B12", () => {
  const settle = (ms = 10) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const waitFor = async (fn: () => boolean, tries = 100): Promise<void> => {
    for (let i = 0; i < tries; i++) {
      if (fn()) return;
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    }
    expect(fn()).toBe(true);
  };
  const extractReplayBlock = (text: string): string => {
    const start = text.indexOf("[OpenCode instruction updates re-applied after compaction]");
    if (start === -1) return "";
    const endTag = "[End OpenCode instruction updates]";
    const end = text.indexOf(endTag, start);
    return end === -1 ? text.slice(start) : text.slice(start, end + endTag.length);
  };

  test("B11(a) resolveAgentSystem skips caching a lookup invalidated in flight", async () => {
    invalidateAgentSystemCache();
    let releaseLookup: ((value: unknown) => void) | undefined;
    let calls = 0;
    const api: AgentSystemApi = {
      get: async () => {
        calls += 1;
        if (calls === 1) return await new Promise((resolve) => { releaseLookup = resolve; });
        return { data: { mode: "primary", system: "Fresh agent system" } };
      },
    };
    try {
      const first = resolveAgentSystem(api, "builder", "/repo");
      invalidateAgentSystemCache();
      releaseLookup?.({ data: { mode: "primary", system: "Stale agent system" } });
      expect(await first).toBe("Stale agent system");
      expect(await resolveAgentSystem(api, "builder", "/repo")).toBe("Fresh agent system");
      expect(calls).toBe(2);
    } finally {
      invalidateAgentSystemCache();
    }
  });

  test.each([
    {
      name: "prior clear-cwd",
      priorUpdates: [[
        "<system-update>",
        "New instructions apply from:",
        "Instructions from: {{keep}}",
        "KEEP RULE B11",
        "",
        "Instructions from: {{stale}}",
        "STALE CWD RULE B11",
        "",
        "The previous working directory instructions no longer apply.",
        "</system-update>",
      ].join("\n")],
      trailingText: "continue after prior clear-cwd",
      present: ["KEEP RULE B11", "The previous working directory instructions no longer apply."],
      absent: ["STALE CWD RULE B11"],
    },
    {
      name: "trailing clear-cwd",
      priorUpdates: [[
        "<system-update>",
        "Instructions from: {{stale}}",
        "STALE TRAILING CWD B11",
        "</system-update>",
      ].join("\n")],
      trailingText: "<system-update>\nThe previous working directory instructions no longer apply.\n</system-update>\n\ncontinue after trailing clear-cwd",
      present: [],
      absent: ["STALE TRAILING CWD B11"],
    },
    {
      name: "trailing clear-all",
      priorUpdates: [[
        "<system-update>",
        "New instructions apply from:",
        "Instructions from: {{stale}}",
        "STALE PRIOR RULE B11",
        "</system-update>",
      ].join("\n")],
      trailingText: "<system-update>\nPreviously loaded instructions no longer apply.\n</system-update>\n\ncontinue after trailing clear-all",
      present: [],
      absent: ["STALE PRIOR RULE B11"],
    },
  ])("B11(b) silent compaction replay drops stale entries: $name", async ({ priorUpdates, trailingText, present, absent }) => {
    await withTempDir("agy-b11-replay-", async (directory) => {
      clearInstructionRuleCache();
      const harness = createAg151Harness(directory, { supportsSystemPromptAppend: true });
      const sessionID = "ses_b11_replay";
      const files = {
        keep: path.join(directory, "docs", "keep.md"),
        stale: path.join(directory, "docs", "stale.md"),
      };
      const assistantOk = { role: "assistant", content: [{ type: "text", text: "Completed" }] };
      try {
        const model = harness.bridge.createLanguageModel("gemini-4-neon");
        const opts = { [ACP_PROVIDER_ID]: { agent: "build", instructions: "BASE INS" } };
        const runTurn = async (prompt: readonly any[]) => {
          const before = harness.promptCalls.length;
          // SAFETY: test passes minimal OpenCode stream options accepted by doStream.
          await drainStream((await model.doStream({
            prompt,
            headers: primaryHeaders(sessionID, "build"),
            providerOptions: opts,
          } as any)).stream);
          return promptText(harness.promptCalls.slice(before));
        };
        await runTurn(userPrompt);
        // SAFETY: test inspects private silent-compaction replay state and invokes private ACP update handling.
        const internal = harness.bridge as any;
        const s = internal.sessions.get(sessionID);
        let history: any[] = [...userPrompt];
        for (const update of priorUpdates) {
          const text = update.replaceAll("{{keep}}", files.keep).replaceAll("{{stale}}", files.stale);
          history = [...history, assistantOk, { role: "user", content: [{ type: "text", text }] }];
          await runTurn(history);
        }
        internal.handleAcpUpdate(s, { sessionUpdate: "compaction_update", status: "completed" });
        expect(s.pendingSilentCompactionInstructionReplay).toBe(true);
        history = [...history, assistantOk, { role: "user", content: [{ type: "text", text: trailingText }] }];
        const replay = extractReplayBlock(await runTurn(history));
        for (const text of present) expect(replay).toContain(text);
        for (const text of absent) expect(replay).not.toContain(text);
        if (present.length === 0) expect(replay).toBe("");
      } finally {
        clearInstructionRuleCache();
        await harness.bridge.disposeAll({ allowHandover: false });
      }
    });
  });

  test("B12(a) resume precheck stops cleanly when disposed during reconcileActiveRuns", async () => {
    await withTempDir("agy-b12a-precheck-dispose-", async (directory) => {
      const storage = createStorage();
      const sid = "ses_b12_precheck_dispose";
      const reconcileCalls: string[] = [];
      const syntheticCalls: any[] = [];
      let disposeBridge: () => Promise<void> = async () => {};
      const broker: Record<string, any> = {
        isEnabled: true,
        isChildSession: () => false,
        ownsChildSession: () => false,
        hasActiveRuns: () => true,
        listActiveRuns: () => [{ sessionID: "ses_b12_child_active", agent: "explore", description: "active" }],
        reconcileActiveRuns: async (sessionID: string) => {
          reconcileCalls.push(sessionID);
          await disposeBridge();
        },
        revokeSession: async () => {},
      };
      const bridge = minimalTrackedBridge(directory, storage, { subagentBroker: broker }, {
        session: {
          get: async ({ sessionID }: any) => ({ id: sessionID, model: { providerID: ACP_PROVIDER_ID, id: "gemini-4-neon" }, location: { directory } }),
          wait: async () => {},
          context: async () => [],
          synthetic: async (input: any) => { syntheticCalls.push(input); },
        },
      });
      disposeBridge = () => bridge.disposeAll({ allowHandover: false, reason: "reload" });
      // SAFETY: test inspects private interrupted-turns key and session map state.
      const internal = bridge as any;
      const key = internal.interruptedTurnsStorageKey();
      await storage.set(key, { savedAt: Date.now(), reason: "reload", sessions: [sid] });
      await bridge.resumeInterruptedTurns({ retryDelaysMs: [], jitterMaxMs: 0, settleTimeoutMs: 10 });
      expect(reconcileCalls).toEqual([sid]);
      expect(internal.sessions.has(sid)).toBe(false);
      expect(syntheticCalls).toEqual([]);
      expect((await storage.get(key) as { sessions?: string[] } | undefined)?.sessions).toEqual([sid]);
    });
  });

  test("B12(b) deferred restart fallback commits only after synthetic succeeds", async () => {
    await withTempDir("agy-b12b-deferred-fallback-", async (directory) => {
      const syntheticCalls: any[] = [];
      let settleSynthetic: ((ok: boolean) => void) | undefined;
      const bridge = minimalTrackedBridge(directory, createStorage(), { batchFlushGraceMs: 0 }, {
        session: {
          get: async () => ({ location: { directory } }),
          context: async () => [],
          synthetic: (input: any) => new Promise<void>((resolve, reject) => {
            syntheticCalls.push(input);
            settleSynthetic = (ok) => { if (ok) resolve(); else reject(new Error("synthetic failed")); };
          }),
        },
      });
      // SAFETY: test inspects private deferred-restart session state.
      const internal = bridge as any;
      const sid = "ses_b12_deferred_fallback";
      const s = internal.getOrCreateSession(sid);
      s.deferredRestartWaiting = true;
      s.deferredRestartNoticeText = "restart notice";
      bridge.notifySubagentRunsDrained(sid);
      await waitFor(() => syntheticCalls.length === 1);
      expect(s.deferredRestartWaiting).toBe(true);
      expect(s.deferredRestartNoticeText).toBe("restart notice");
      expect(s.bypassNextRestartSubagentWait).toBeFalsy();
      settleSynthetic?.(false);
      await settle();
      expect(s.deferredRestartWaiting).toBe(true);
      expect(s.deferredRestartNoticeText).toBe("restart notice");
      expect(s.bypassNextRestartSubagentWait).toBeFalsy();
      bridge.notifySubagentRunsDrained(sid);
      await waitFor(() => syntheticCalls.length === 2);
      settleSynthetic?.(true);
      await waitFor(() => !s.deferredRestartWaiting);
      expect(s.deferredRestartNoticeText).toBeUndefined();
      expect(s.bypassNextRestartSubagentWait).toBe(true);
    });
  });

  test("B12(c) persistInterruptedTurns deletes stored record when merged set is empty", async () => {
    await withTempDir("agy-b12c-empty-merge-", async (directory) => {
      const storage = createStorage();
      const bridge = minimalTrackedBridge(directory, storage);
      // SAFETY: test inspects private interrupted-turns key and cancellation tracking.
      const internal = bridge as any;
      const key = internal.interruptedTurnsStorageKey();
      await storage.set(key, { savedAt: Date.now(), reason: "reload", sessions: ["ses_b12_cancelled"] });
      internal.markExplicitlyCancelled("ses_b12_cancelled");
      await bridge.persistInterruptedTurns({ reason: "reload" });
      expect(storage.data.has(key)).toBe(false);
    });
  });

  test("B12(c) clearPersistedInterruptedTurn and persistInterruptedTurns share one persistence queue", async () => {
    await withTempDir("agy-b12c-persist-serial-", async (directory) => {
      const data = new Map<string, unknown>();
      let targetKey = "";
      let markRemoveStarted: () => void = () => {};
      const removeStarted = new Promise<void>((resolve) => { markRemoveStarted = resolve; });
      let releaseRemove: () => void = () => {};
      const removeGate = new Promise<void>((resolve) => { releaseRemove = resolve; });
      let gated = false;
      const storage = {
        data,
        get: async (key: string) => data.get(key),
        set: async (key: string, value: unknown) => { data.set(key, value); },
        remove: async (key: string) => {
          if (key === targetKey && !gated) {
            gated = true;
            markRemoveStarted();
            await removeGate;
          }
          data.delete(key);
        },
      };
      const bridge = minimalTrackedBridge(directory, storage);
      // SAFETY: test inspects private interrupted-turns key and session state.
      const internal = bridge as any;
      const key = internal.interruptedTurnsStorageKey();
      targetKey = key;
      await storage.set(key, { savedAt: Date.now(), reason: "reload", sessions: ["ses_b12_clear"] });
      const keep = internal.getOrCreateSession("ses_b12_keep");
      keep.deferredRestartWaiting = true;
      const clearP = bridge.clearPersistedInterruptedTurn("ses_b12_clear");
      await removeStarted;
      const persistP = bridge.persistInterruptedTurns({ reason: "reload" });
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      releaseRemove();
      await Promise.all([clearP, persistP]);
      expect(storage.data.get(key)).toEqual({ savedAt: expect.any(Number), reason: "reload", sessions: ["ses_b12_keep"] });
    });
  });
});
