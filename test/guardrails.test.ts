import { describe, expect, spyOn, test } from "bun:test";
import { CREDENTIAL_ENV_KEYS, createGuardedFetch, isLoopbackUrl } from "./preload.ts";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { APICallError } from "@ai-sdk/provider";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Model } from "@opencode/plugin";
import { Schema } from "effect";
import plugin from "../src/index.js";
import { isPrivateAddress, isPrivateIpv4, isPrivateIpv6 } from "../src/code-mode-mcp.mjs";
import {
  extractQuestionAnswersFromForm,
  formatQuestionAnswersMarkdown,
  formatQuestionToolOutput,
  mapElicitationToOpenCodeForm,
  mapFormAnswerToElicitationContent,
} from "../src/session-forms.js";
import { AcpProcess } from "../src/acp-client.js";
import { canonicalizePluginMcpToolName, deriveSafeShellSavePattern, isCodeModeToolName, resolveWorktreeToolKind } from "../src/session-permissions.js";
import {
  deriveToolTitle,
  extractEditPermissionMetadata,
  extractToolContentText,
  extractToolExitCode,
  extractToolResult,
  formatCodeModeToolOutput,
  formatStepsTitle,
  mapCodeModeInnerToolName,
  normalizeToolDisplayName,
  normalizeToolInput,
  scrubAndTruncateToolOutput,
  serializeCappedToolInput,
  TOOL_OUTPUT_MAX_CHARS,
  truncateToolOutput,
  unwrapLazyMcpToolCall,
} from "../src/session-tools.js";
import { scrubSecrets } from "../src/security.mjs";
import {
  ANTIGRAVITY_NATIVE_RULE_MAX_BYTES,
  ANTIGRAVITY_NATIVE_RULE_OVERLAP_BYTES,
  AgySessionBridge,
  CATALOG_REFRESH_TTL_MS,
  COOLDOWN_MAX_MS,
  COOLDOWN_MIN_MS,
  OPENCODE_INSTRUCTIONS_MAX_CHARS,
  QUOTA_RECOVERY_PROBE_INTERVAL_MS,
  clearDeferredShutdownTurns,
  clearReloadHandoverRegistry,
  extractOpenCodeInstructionsAsync,
  filterSettledBackgroundPrompt,
  formatDuplicateConnectionsWarning,
} from "../src/session-bridge.js";
import { createAcpApiCallError, toUpstreamApiCallError } from "../src/session-errors.js";
import { formatStatusMarkdown, formatStatusPlain, type AgyStatusSnapshot } from "../src/session-status.js";
import { SkillBridgeHost, isOpenCodeSkillToolName } from "../src/skill-bridge.js";
import { SubagentBroker, hasSensitiveShellToken, isAgyCommand, isBlockedSubagentName } from "../src/subagent-broker.js";
import { isOpenCodeWorktreeToolName } from "../src/worktree-bridge.js";
import * as binaryModule from "../src/binary.js";
import {
  AgyNotFoundError,
  buildAgySpawnEnv,
  clearAgyQuotaCache,
  fetchAgyQuotaStructured,
  getLastSeenAgyQuota,
  isVersionAtLeast,
  parseSemver,
  resolveAgyBinary,
  resolveAgyBinaryDiagnostic,
  resolveAuthMethodDetailed,
  shouldFallbackToPlainAgyUsage,
  type AgyQuotaBucket,
} from "../src/binary.js";
import { QUOTA_BRIDGE_PORT_ENV, QUOTA_BRIDGE_TOKEN_ENV, startAgyQuotaBridge, toQuotaV1Payload, type AgyQuotaBridgeHandle } from "../src/quota-bridge.js";
import { SETTINGS_MIGRATED_STORAGE_KEY, SETTINGS_STORAGE_KEY } from "../src/settings-store.js";
import {
  completeSteerPivotTool,
  createNativeRuleFixture,
  createReloadTestBridge,
  createReloadTestStorage,
  drainStreamSummary as drainStream,
  fakeAcpProcFactory,
  installFakeTurnController,
  makeFakeAcpProc,
  makeFakeSubagentBroker,
  makeStubAcpProc,
  makeTestActiveTurn,
  runPermissionAssertScenario,
  runToolResultScenario,
  streamTurn,
  type ReloadTestStorage,
  withEventQueuePlugin,
  withPluginServices,
  withStaleRevivalBridge,
  withTempBridge,
} from "./helpers/bridge-harness.js";
import { jsonUsage, withTempDir } from "./helpers/mcp-harness.js";

type Loose = Record<string, any>;

const octet = gen.int({ min: 0, max: 255 });
const ipv4 = gen.tuple(octet, octet, octet, octet);
const hexGroup = gen.int({ min: 0, max: 0xffff }).map((value) => value.toString(16));

const privateIpv4 = gen.oneOf(
  ipv4.map(([, b, c, d]) => `127.${b}.${c}.${d}`),
  ipv4.map(([, b, c, d]) => `10.${b}.${c}.${d}`),
  ipv4.map(([, b, c, d]) => `172.${16 + (b % 16)}.${c}.${d}`),
  ipv4.map(([a, b]) => `192.168.${a}.${b}`),
  ipv4.map(([a, b]) => `169.254.${a}.${b}`),
  ipv4.map(([, b, c, d]) => `100.${64 + (b % 64)}.${c}.${d}`),
  ipv4.map(([a, b, c]) => `0.${a}.${b}.${c}`),
  ipv4.map(([a, b, c, d]) => `${224 + (a % 32)}.${b}.${c}.${d}`),
);

const malformedIpv4 = gen.oneOf(
  gen.tuple(octet, octet, octet).map(([a, b, c]) => `${a}.${b}.${c}`),
  gen.tuple(octet, octet, octet, octet, octet).map(([a, b, c, d, e]) => `${a}.${b}.${c}.${d}.${e}`),
  gen.tuple(octet, octet, octet).map(([a, b, c]) => `x.${a}.${b}.${c}`),
  gen.tuple(octet, octet, octet).map(([a, b, c]) => `${a}.${b}.${c}.${256 + (a % 744)}`),
);

const publicIpv4 = gen
  .tuple(gen.int({ min: 1, max: 254 }), gen.constantFrom("1.1.1", "8.8.8", "93.184.216"))
  .map(([d, base]) => `${base}.${d}`);

const ipv4Case = gen.oneOf(
  privateIpv4.map((ip) => ({ ip, expected: true })),
  malformedIpv4.map((ip) => ({ ip, expected: true })),
  publicIpv4.map((ip) => ({ ip, expected: false })),
);

propTest(
  "isPrivateIpv4 classifies private, reserved, malformed, and public IPv4 addresses",
  property(ipv4Case, ({ ip, expected }) => {
    expect(isPrivateIpv4(ip)).toBe(expected);
    if (!expected) expect(isPrivateAddress(ip)).toBe(false);
  }),
);

const privateIpv6 = gen.oneOf(
  gen.constant("::"),
  gen.constant("::1"),
  hexGroup.map((h) => `fe80::${h}`),
  hexGroup.map((h) => `fc00::${h}`),
  hexGroup.map((h) => `fd12::${h}`),
  hexGroup.map((h) => `ff02::${h}`),
  hexGroup.map((h) => `2001:db8::${h}`),
  gen.int({ min: 0, max: 255 }).map((d) => `::ffff:127.0.0.${d}`),
  gen.int({ min: 0, max: 255 }).map((d) => `::ffff:10.0.0.${d}`),
  gen.constant("::ffff:7f00:1"),
);

const overfullIpv6 = gen.int({ min: 3, max: 6 }).flatMap((headCount) =>
  gen
    .array(hexGroup, { minLength: headCount, maxLength: headCount })
    .flatMap((head) =>
      gen
        .array(hexGroup, { minLength: 9 - headCount, maxLength: 6 })
        .map((tail) => `${head.join(":")}::${tail.join(":")}`),
    ),
);

const malformedIpv6 = gen.oneOf(
  gen.tuple(hexGroup, hexGroup).map(([a, b]) => `${a}::${b}::1`),
  gen.constantFrom("zz::1", "fe80::gggg", "12345::1", "::ffff:1.2.3.999"),
  overfullIpv6,
);

const publicIpv6 = gen.int({ min: 1, max: 255 }).map((h) => `2606:4700:4700::${h.toString(16)}`);

const ipv6Case = gen.oneOf(
  privateIpv6.map((addr) => ({ addr, expected: true })),
  malformedIpv6.map((addr) => ({ addr, expected: true })),
  publicIpv6.map((addr) => ({ addr, expected: false })),
);

propTest(
  "isPrivateIpv6 fails closed on private, IPv4-mapped private, and malformed IPv6 addresses without throwing",
  property(ipv6Case, ({ addr, expected }) => {
    expect(() => isPrivateIpv6(addr)).not.toThrow();
    expect(isPrivateIpv6(addr)).toBe(expected);
  }).example([{ addr: "0:0:0::0:0:0:0:0:0", expected: true }]),
);

const agyCommand = gen
  .tuple(
    gen.constantFrom("", "echo ok && ", "ls | ", "cmd; "),
    gen.constantFrom("", "C:\\bin\\", "/usr/local/bin/"),
    gen.constantFrom("agy", "agy.exe"),
    gen.constantFrom("", " --help", " run", " status"),
  )
  .map(([prefix, dir, binary, args]) => `${prefix}${dir}${binary}${args}`);

const agyCase = gen.oneOf(
  agyCommand.map((command) => ({ command, expected: true })),
  gen
    .constantFrom("git status", "ls -la", "bun test", "echo strategy")
    .map((command) => ({ command, expected: false })),
);

propTest(
  "isAgyCommand detects agy invocations across prefixes, separators, and suffixes",
  property(agyCase, ({ command, expected }) => {
    expect(isAgyCommand(command)).toBe(expected);
  }),
);

const sensitiveCommand = gen
  .tuple(
    gen.constantFrom("cat ", "type ", "echo ", "env FOO="),
    gen.constantFrom("", '"', "'"),
    gen.constantFrom(".env", ".ssh/id_rsa", "dir/credentials.json", "/etc/passwd"),
  )
  .map(([prefix, quote, path]) => `${prefix}${quote}${path}${quote}`);

const shellCase = gen.oneOf(
  sensitiveCommand.map((command) => ({ command, expected: true })),
  gen
    .constantFrom("cat src/index.ts", "ls src", "cat .env.example")
    .map((command) => ({ command, expected: false })),
);

propTest(
  "hasSensitiveShellToken blocks sensitive paths across quotes and assignments",
  property(shellCase, ({ command, expected }) => {
    expect(hasSensitiveShellToken(command)).toBe(expected);
  }),
);

const binaryPlatformAndSegments = gen.tuple(
  gen.constantFrom("win32", "linux", "darwin"),
  gen.array(gen.constantFrom("missing-a", "missing-b", "missing-c"), { minLength: 0, maxLength: 3 }),
);

propTest(
  "resolveAgyBinaryDiagnostic returns null path when agy is missing everywhere",
  property(binaryPlatformAndSegments, ([platform, segments]) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-bin-missing-"));
    try {
      const missingDirs = segments.map((segment) => path.join(dir, segment));
      const env: NodeJS.ProcessEnv = {
        PATH: missingDirs.join(path.delimiter),
        HOME: dir,
        USERPROFILE: dir,
        LOCALAPPDATA: dir,
      };
      expect(resolveAgyBinaryDiagnostic(env, platform)).toEqual({ path: null, error: null });
      expect(resolveAgyBinary(env, platform)).toBe("agy");
      const missingBin = path.join(dir, "missing-bin", "agy");
      const diagnostic = resolveAgyBinaryDiagnostic({ ...env, AGY_BIN: missingBin }, platform);
      expect(diagnostic.path).toBeNull();
      expect(diagnostic.error).not.toBeNull();
      expect(diagnostic.error).toContain("AGY_BIN");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }),
);





function markInterruptedTurn(bridge: AgySessionBridge, sessionID: string): void {
  const session = (bridge as any).getOrCreateSession(sessionID);
  session.activeTurn = makeTestActiveTurn({ modelID: "gemini-3-pro-preview", codeModeExecutions: new Map() });
}

const RELOAD_RESUME_PROMPT = "[OpenCode plugin reloaded; continue from where you left off.]";
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type ReloadHarnessOptions = {
  readonly directory?: string;
  readonly storage?: ReloadTestStorage;
  readonly synthetic?: any[];
  readonly session?: Record<string, any>;
  readonly get?: (input: any) => Promise<any>;
  readonly wait?: () => Promise<void>;
  readonly context?: (input: any) => Promise<any[]>;
  readonly onSynthetic?: (input: any) => void | Promise<void>;
};

function makeReloadHarness(root: string, options: ReloadHarnessOptions = {}) {
  const directory = options.directory ?? path.join(root, "loc");
  fs.mkdirSync(directory, { recursive: true });
  const storage = options.storage ?? createReloadTestStorage();
  const synthetic = options.synthetic ?? [];
  const session = options.session ?? {
    get: options.get ?? (async ({ sessionID }: any) => ({ id: sessionID, model: { providerID: "agy-client" } })),
    wait: options.wait ?? (async () => {}),
    ...(options.context ? { context: options.context } : {}),
    synthetic: options.onSynthetic ?? (async (input: any) => {
      synthetic.push(input);
    }),
  };
  const bridges: AgySessionBridge[] = [];
  const makeBridge = (overrides: Record<string, unknown> = {}) => {
    const bridge = createReloadTestBridge({ directory, storage, session, ...overrides } as Loose);
    bridges.push(bridge);
    return bridge;
  };
  const persistTurn = async (sessionID: string, overrides: Record<string, unknown> = {}) => {
    const owner = makeBridge(overrides);
    markInterruptedTurn(owner, sessionID);
    await owner.disposeAll({ allowHandover: false });
    return owner;
  };
  const dispose = async () => {
    for (const bridge of bridges) await bridge.disposeAll({ allowHandover: false });
  };
  return { root, directory, storage, synthetic, session, makeBridge, persistTurn, dispose };
}

async function withReloadHarness(
  prefix: string,
  fn: (harness: ReturnType<typeof makeReloadHarness>) => Promise<void>,
  options: ReloadHarnessOptions = {},
): Promise<void> {
  await withTempDir(prefix, async (root) => {
    const harness = makeReloadHarness(root, options);
    try {
      await fn(harness);
    } finally {
      await harness.dispose();
    }
  });
}

function makeHandoverProcFactory() {
  const procs: Array<{ id: number; disposed: boolean; resumedIds: string[] }> = [];
  const factory = fakeAcpProcFactory({
    promptText: "ok",
    decorate: (proc, { index, handlers }) => {
      const rec = { id: index, disposed: false, resumedIds: [] as string[] };
      const baseResume = proc.resumeSession;
      proc.id = rec.id;
      proc.resumeSession = async (sid: string) => {
        rec.resumedIds.push(sid);
        return await baseResume(sid);
      };
      proc.dispose = async () => {
        if (rec.disposed) return;
        rec.disposed = true;
        proc.isClosed = true;
        handlers.onExit?.(0, null, "");
      };
      procs.push(rec);
    },
  });
  return { procs, makeProc: factory.createProc };
}

async function runBridgeTurn(bridge: AgySessionBridge, sessionID: string, historyTurns: number) {
  const prompt: any[] = [];
  for (let i = 0; i < historyTurns; i++) {
    prompt.push({ role: "user", content: [{ type: "text", text: `turn-${i}` }] });
    prompt.push({ role: "assistant", content: [{ type: "text", text: "ok" }] });
  }
  prompt.push({ role: "user", content: [{ type: "text", text: `turn-${historyTurns}` }] });
  await streamTurn(bridge.createLanguageModel("gemini-4-neon"), sessionID, { prompt });
}

function createCodeModeResultBridge(directory: string): AgySessionBridge {
  return new AgySessionBridge(
    makeBridgeContext({ directory, projectID: "proj_code_mode_result" }) as Loose,
    directory,
    { ...DISABLED_BRIDGE_OPTIONS, isTodoToolEnabled: () => false },
  );
}

async function runTransformFixture(options: {
  readonly prefix: string;
  readonly catalog: unknown;
  readonly projectID: string;
  readonly authCase: { readonly connection?: any; readonly credential?: any };
  readonly catalogByProvider: Record<string, any>;
}): Promise<any[]> {
  return await withTempDir(options.prefix, async (root) => {
    const storage = createReloadTestStorage();
    await storage.set("opencode-agy-client:catalog:v1", options.catalog);
    await storage.set("opencode-agy-client:integration-migrated:v1", true);
    let addedProvider: any;
    const ctx: any = {
      options: { quotaBridge: { enabled: false }, codeMode: { enabled: false }, skills: false, worktrees: false },
      location: { directory: root, project: { id: options.projectID } },
      storage,
      integration: {
        transform: async () => {},
        connection: {
          active: async () => options.authCase.connection,
          resolve: async () => (options.authCase.credential ? { credential: options.authCase.credential } : undefined),
          status: async () => {},
        },
      },
      provider: {
        reload: async () => {},
        transform: async (fn: (editor: any) => void) => {
          fn({
            get: (id: string) => options.catalogByProvider[id],
            remove: () => {},
            add: (entry: any) => {
              addedProvider = entry;
            },
          });
        },
      },
      aisdk: { hook: async () => {} },
      session: { hook: async () => {}, get: async () => ({}) },
    };
    const dispose = await (plugin as unknown as Loose).setup(withPluginServices(ctx));
    try {
      expect(addedProvider).toBeDefined();
      return addedProvider.models as any[];
    } finally {
      if (typeof dispose === "function") await dispose();
    }
  });
}

const DISABLED_BRIDGE_OPTIONS = { disableHandover: true, codeMode: { enabled: false }, skills: false, worktrees: false };

function makePluginSetupCtx(options: {
  readonly root: string;
  readonly storage: ReloadTestStorage;
  readonly projectID: string;
  readonly transform?: (fn: (editor: any) => void) => Promise<void> | void;
  readonly sessionHook?: (name: string, fn: any, filter?: any) => Promise<void> | void;
}) {
  return {
    location: { directory: options.root, project: { id: options.projectID } },
    options: { quotaBridge: { enabled: false }, codeMode: { enabled: false }, skills: false, worktrees: false },
    storage: options.storage,
    provider: { transform: options.transform ?? (async () => {}), reload: async () => {} },
    aisdk: { hook: async () => {} },
    session: { hook: options.sessionHook ?? (async () => {}), get: async () => ({}) },
  };
}

function makeBridgeContext(options: {
  readonly directory: string;
  readonly projectID: string;
  readonly storage?: ReloadTestStorage;
  readonly session?: Record<string, any>;
  readonly permission?: Record<string, any>;
  readonly provider?: Record<string, any>;
  readonly integration?: Record<string, any>;
}) {
  return {
    location: { directory: options.directory, project: { id: options.projectID } },
    storage: options.storage ?? createReloadTestStorage(),
    permission: options.permission ?? { assert: async () => {} },
    provider: options.provider ?? { reload: async () => {} },
    session: options.session ?? { get: async () => ({}) },
    ...(options.integration ? { integration: options.integration } : {}),
  };
}

async function withBridge(
  prefix: string,
  create: (root: string) => AgySessionBridge | Promise<AgySessionBridge>,
  fn: (bridge: AgySessionBridge, root: string) => Promise<void> | void,
): Promise<void> {
  await withTempBridge(prefix, create, fn);
}

function makeHandoverBridge(
  directory: string,
  storage: ReloadTestStorage,
  makeProc: (options: any) => any,
  projectID: string,
  extraOptions: Record<string, any>,
) {
  return new AgySessionBridge(
    makeBridgeContext({
      directory,
      projectID,
      storage,
      session: { get: async ({ sessionID }: any) => ({ id: sessionID, location: { directory } }) },
    }) as Loose,
    directory,
    { codeMode: { enabled: false }, skills: false, worktrees: false, ...extraOptions, createProc: makeProc },
  );
}

async function runModelStream(bridge: AgySessionBridge, modelID: string, sessionID: string, text: string) {
  return await drainStream(
    (
      await bridge.createLanguageModel(modelID).doStream({
        prompt: [{ role: "user", content: [{ type: "text", text }] }],
        headers: { "x-opencode-session-id": sessionID, "x-opencode-request-kind": "primary" },
      } as Loose)
    ).stream,
  );
}

function expectValidModels(models: any[]) {
  for (const entry of models) {
    expect(() => Schema.decodeUnknownSync(Model.Info)(entry)).not.toThrow();
  }
}



describe("AgySessionBridge reload auto-resume", () => {
  test("isolates interrupted turn records by location and leaves foreign records intact", async () => {
    await withReloadHarness("agy-reload-location-", async ({ root, storage, synthetic, makeBridge, persistTurn }) => {
      const dirA = path.join(root, "a");
      const dirB = path.join(root, "b");
      fs.mkdirSync(dirA);
      fs.mkdirSync(dirB);

      await persistTurn("ses_loc", { directory: dirA });
      expect(storage.data.size).toBe(1);

      const foreign = makeBridge({ directory: dirB });
      await foreign.resumeInterruptedTurns();
      expect(synthetic).toHaveLength(0);
      expect(storage.data.size).toBe(1);
      await foreign.disposeAll({ allowHandover: false });

      const ownerReloaded = makeBridge({ directory: dirA });
      await ownerReloaded.resumeInterruptedTurns({ jitterMaxMs: 0 });
      expect(synthetic.map((input) => input.sessionID)).toEqual(["ses_loc"]);
      expect(storage.data.size).toBe(0);
    });
  });

  test("claims only matching sessions from a legacy unscoped interrupted-turns record", async () => {
    await withReloadHarness("agy-reload-legacy-", async ({ root, storage, synthetic, makeBridge }) => {
      const dirA = path.join(root, "a");
      const dirB = path.join(root, "b");
      fs.mkdirSync(dirA);
      fs.mkdirSync(dirB);
      const legacyKey = "opencode-agy-client:interrupted-turns";
      storage.data.set(legacyKey, { savedAt: Date.now(), sessions: ["ses_legacy_a", "ses_legacy_b"] });
      const locations: Record<string, string> = { ses_legacy_a: dirA, ses_legacy_b: dirB };
      const customSession = {
        get: async ({ sessionID }: any) => ({
          id: sessionID, model: { providerID: "agy-client" }, location: { directory: locations[sessionID] },
        }),
        wait: async () => {},
        synthetic: async (input: any) => {
          synthetic.push(input);
        },
      };

      const bridgeA = makeBridge({ directory: dirA, session: customSession });
      await bridgeA.resumeInterruptedTurns({ jitterMaxMs: 0 });
      expect(synthetic.map((input) => input.sessionID)).toEqual(["ses_legacy_a"]);
      expect(storage.data.get(legacyKey)).toEqual({ savedAt: expect.any(Number), sessions: ["ses_legacy_b"] });
      await bridgeA.disposeAll({ allowHandover: false });

      const bridgeB = makeBridge({ directory: dirB, session: customSession });
      await bridgeB.resumeInterruptedTurns({ jitterMaxMs: 0 });
      expect(synthetic.map((input) => input.sessionID)).toEqual(["ses_legacy_a", "ses_legacy_b"]);
      expect(storage.data.has(legacyKey)).toBe(false);
    });
  });

  test("keeps the record when a second reload disposes during a pending settle wait", async () => {
    let blockWait = true;
    let signalWaitStarted: () => void = () => {};
    const waitStarted = new Promise<void>((resolve) => {
      signalWaitStarted = resolve;
    });
    await withReloadHarness("agy-reload-rapid-", async ({ storage, synthetic, makeBridge, persistTurn }) => {
      await persistTurn("ses_rapid");

      const reloading = makeBridge();
      const resume = reloading.resumeInterruptedTurns({ jitterMaxMs: 0 });
      await Promise.race([waitStarted, delay(50)]);
      await reloading.disposeAll({ allowHandover: false });
      await resume;
      expect(synthetic).toHaveLength(0);
      expect(storage.data.size).toBe(1);

      blockWait = false;
      const third = makeBridge();
      await third.resumeInterruptedTurns({ jitterMaxMs: 0 });
      expect(synthetic.map((input) => input.sessionID)).toEqual(["ses_rapid"]);
      expect(storage.data.size).toBe(0);
    }, {
      wait: async () => {
        if (!blockWait) return;
        signalWaitStarted();
        await new Promise<void>(() => {});
      },
    });
  });

  test("waits for the session to settle before queueing the synthetic resume", async () => {
    const events: string[] = [];
    const synthetic: any[] = [];
    await withReloadHarness("agy-reload-order-", async ({ storage, makeBridge, persistTurn }) => {
      await persistTurn("ses_idle");

      const reloading = makeBridge();
      await reloading.resumeInterruptedTurns({ jitterMaxMs: 0 });
      expect(events).toEqual(["wait:resolved", "synthetic:queue"]);
      expect(synthetic[0]).toEqual({
        sessionID: "ses_idle",
        text: RELOAD_RESUME_PROMPT,
        description: "Antigravity reload resume",
        delivery: "queue",
        resume: true,
      });
      expect(storage.data.size).toBe(0);
    }, {
      synthetic,
      wait: async () => {
        await delay(5);
        events.push("wait:resolved");
      },
      onSynthetic: async (input: any) => {
        events.push(`synthetic:${input.delivery ?? "none"}`);
        synthetic.push(input);
      },
    });
  });

  test("retries a transient synthetic failure and clears the record on success", async () => {
    let attempts = 0;
    const synthetic: any[] = [];
    await withReloadHarness("agy-reload-retry-", async ({ storage, makeBridge, persistTurn }) => {
      await persistTurn("ses_retry");

      const reloading = makeBridge();
      await reloading.resumeInterruptedTurns({ retryDelaysMs: [5], jitterMaxMs: 0 });
      expect(attempts).toBe(2);
      expect(synthetic.map((input) => input.sessionID)).toEqual(["ses_retry"]);
      expect(storage.data.size).toBe(0);
      expect(reloading.getStartupWarnings()).toHaveLength(0);
    }, {
      synthetic,
      onSynthetic: async (input: any) => {
        attempts += 1;
        if (attempts === 1) throw new Error("transient delivery failure");
        synthetic.push(input);
      },
    });
  });

  test("records a startup warning and clears the record when retries are exhausted", async () => {
    let attempts = 0;
    await withReloadHarness("agy-reload-exhausted-", async ({ storage, makeBridge, persistTurn }) => {
      await persistTurn("ses_exhaust");

      const reloading = makeBridge();
      await reloading.resumeInterruptedTurns({ retryDelaysMs: [1, 1], jitterMaxMs: 0 });
      expect(attempts).toBe(3);
      const warnings = reloading.getStartupWarnings();
      expect(warnings).toHaveLength(1);
      expect(warnings[0].category).toBe("reload resume");
      expect(warnings[0].message).toBe("Could not resume interrupted session automatically (permanent delivery failure). Open the session and send a message to continue.");
      expect(storage.data.size).toBe(0);
      expect(reloading.getStatusSummary()).toContain("reload resume");
    }, {
      onSynthetic: async () => {
        attempts += 1;
        throw new Error("permanent delivery failure");
      },
    });
  });

  test("resumes an agent-inherited agy-client session that has no model field", async () => {
    const resolved: string[] = [];
    const synthetic: any[] = [];
    await withReloadHarness("agy-reload-agent-", async ({ storage, makeBridge, persistTurn }) => {
      await persistTurn("ses_agent");

      const reloading = makeBridge({
        resolveSessionProviderID: async (sessionID: string) => {
          resolved.push(sessionID);
          return "agy-client";
        },
      });
      await reloading.resumeInterruptedTurns({ retryDelaysMs: [], jitterMaxMs: 0 });
      expect(resolved).toEqual(["ses_agent"]);
      expect(synthetic.map((input) => input.sessionID)).toEqual(["ses_agent"]);
      expect(storage.data.size).toBe(0);
    }, {
      synthetic,
      get: async ({ sessionID }: any) => ({ id: sessionID, agent: "build" }),
    });
  });

  test("shutdown disposal persists reason=shutdown without emitting finish=stop and honors 10m TTL", async () => {
    const enqueued: any[] = [];
    await withReloadHarness("agy-shutdown-resume-", async ({ storage, synthetic, makeBridge }) => {
      const owner = makeBridge();
      markInterruptedTurn(owner, "ses_shutdown");
      (owner as any).getOrCreateSession("ses_shutdown").activeTurn.controller = {
        enqueue(chunk: any) {
          enqueued.push(chunk);
        },
        close() {},
      };
      await owner.disposeAll({ allowHandover: false, reason: "shutdown" });
      expect(enqueued).toHaveLength(0);

      const key = (owner as any).interruptedTurnsStorageKey() as string;
      const stored = storage.data.get(key) as { savedAt: number; reason?: string; sessions: string[] };
      expect(stored.reason).toBe("shutdown");
      storage.data.set(key, { ...stored, savedAt: Date.now() - 5 * 60_000 });

      const rebooted = makeBridge();
      await rebooted.resumeInterruptedTurns({ retryDelaysMs: [], jitterMaxMs: 0 });
      expect(synthetic.map((input) => input.sessionID)).toEqual(["ses_shutdown"]);
      expect(storage.data.size).toBe(0);
    });
  });

  test("skips duplicate resume when session context already recorded activity after savedAt", async () => {
    for (const [index, buildMsg] of [
      (savedAt: number) => ({ type: "user", text: "follow-up", time: { created: savedAt + 100 } }),
      (savedAt: number) => ({ type: "assistant", time: { created: savedAt + 100 } }),
      (savedAt: number) => ({
        type: "synthetic",
        text: "The server restarted while you were working. Continue from where you left off without repeating completed work.",
        time: { created: savedAt + 100 },
      }),
      (savedAt: number) => ({
        type: "synthetic",
        description: "Antigravity reload resume",
        text: "[OpenCode plugin reloaded; continue from where you left off.]",
        time: { created: savedAt + 100 },
      }),
    ].entries()) {
      const idx = index + 1;
      let msgTime = 0;
      await withReloadHarness("agy-reload-dedup-", async ({ storage, synthetic, makeBridge, persistTurn }) => {
        const owner = await persistTurn(`ses_already_resumed_${idx}`);
        const key = (owner as any).interruptedTurnsStorageKey() as string;
        msgTime = (storage.data.get(key) as any).savedAt as number;

        const reloaded = makeBridge();
        await reloaded.resumeInterruptedTurns({ retryDelaysMs: [], jitterMaxMs: 0 });
        expect(synthetic).toHaveLength(0);
        expect(storage.data.size).toBe(0);
      }, { context: async () => [buildMsg(msgTime)] });
    }
  });

  test("ignores idle, system, and non-resume synthetic rows written after savedAt during reload resume", async () => {
    let savedAt = 0;
    const messages: any[] = [];
    await withReloadHarness("agy-reload-idle-after-save-", async ({ storage, synthetic, makeBridge, persistTurn }) => {
      const owner = await persistTurn("ses_idle_after_save");
      const key = (owner as any).interruptedTurnsStorageKey() as string;
      savedAt = (storage.data.get(key) as any).savedAt as number;
      messages.push({ type: "assistant", time: { created: savedAt - 5_000 } });

      const reloaded = makeBridge();
      await reloaded.resumeInterruptedTurns({ retryDelaysMs: [], jitterMaxMs: 0 });
      expect(synthetic.map((input) => input.sessionID)).toEqual(["ses_idle_after_save"]);
      expect(storage.data.size).toBe(0);
    }, {
      wait: async () => {
        messages.push(
          { type: "idle", outcome: "succeeded", time: { created: savedAt + 500 } },
          { type: "system", text: "<system-update>catalog</system-update>", time: { created: savedAt + 600 } },
          { type: "agent-switched", agent: "build", time: { created: savedAt + 650 } },
          { type: "synthetic", text: '<background-result kind="shell">lost</background-result>', time: { created: savedAt + 700 } },
        );
      },
      context: async () => [...messages],
    });
  });

  test("retries transient session.get failures and warns if lookup exhausts", async () => {
    let getAttempts = 0;
    await withReloadHarness("agy-reload-lookup-retry-", async ({ storage, synthetic, makeBridge, persistTurn }) => {
      await persistTurn("ses_transient_get");

      const reloaded = makeBridge();
      await reloaded.resumeInterruptedTurns({ retryDelaysMs: [1], jitterMaxMs: 0 });
      expect(getAttempts).toBe(2);
      expect(synthetic.map((input) => input.sessionID)).toEqual(["ses_transient_get"]);
      expect(storage.data.size).toBe(0);

      getAttempts = 0;
      const alwaysFailingSession = {
        get: async () => {
          getAttempts += 1;
          throw new Error("DB unavailable");
        },
        wait: async () => {},
        synthetic: async () => {},
      };
      await persistTurn("ses_fail_get", { session: alwaysFailingSession });

      const reloaded2 = makeBridge({ session: alwaysFailingSession });
      await reloaded2.resumeInterruptedTurns({ retryDelaysMs: [1, 1], jitterMaxMs: 0 });
      expect(getAttempts).toBe(3);
      expect(reloaded2.getStartupWarnings().some((w) => w.category === "reload resume" && w.message === "Could not inspect interrupted session (DB unavailable). Open the session manually to continue.")).toBe(true);
    }, {
      get: async ({ sessionID }: any) => {
        getAttempts += 1;
        if (getAttempts === 1) throw new Error("SQLITE_BUSY: database locked");
        return { id: sessionID, model: { providerID: "agy-client" } };
      },
    });
  });

  test("persistInterruptedTurns persists non-broker child sessions and excludes broker-owned child sessions", async () => {
    const storage = createReloadTestStorage();
    const brokerChildIds = new Set(["ses_broker_child_active", "ses_broker_child_extra"]);
    const fakeBroker: any = {
      isEnabled: true,
      isChildSession: (sid: string) => brokerChildIds.has(sid),
      revokeSession: async () => {},
    };
    await withBridge("agy-persist-child-", (directory) => new AgySessionBridge(
      makeBridgeContext({ directory, projectID: "proj_reload", storage, session: {} }) as Loose,
      directory,
      { ...DISABLED_BRIDGE_OPTIONS, subagentBroker: fakeBroker } as Loose,
    ), async (bridge) => {
      markInterruptedTurn(bridge, "ses_native_child_active");
      (bridge as Loose).getOrCreateSession("ses_native_child_active").isChildSession = true;
      markInterruptedTurn(bridge, "ses_broker_child_active");
      (bridge as Loose).getOrCreateSession("ses_broker_child_active").isChildSession = true;
      (bridge as Loose).getOrCreateSession("ses_native_child_extra").isChildSession = true;
      (bridge as Loose).getOrCreateSession("ses_broker_child_extra").isChildSession = true;

      await bridge.persistInterruptedTurns({
        reason: "reload",
        extraSessionIds: ["ses_native_child_extra", "ses_broker_child_extra"],
      });

      const key = (bridge as Loose).interruptedTurnsStorageKey() as string;
      expect((storage.data.get(key) as Loose)?.sessions).toEqual([
        "ses_native_child_active",
        "ses_native_child_extra",
      ]);
    });
  });

  test("user-cancelled turns are excluded from reload auto-resume while steer pivots remain eligible", async () => {
    const enqueuedStopped: any[] = [];
    const enqueuedSteered: any[] = [];
    await withReloadHarness("agy-stop-no-resume-", async ({ storage, synthetic, makeBridge }) => {
      const ownerStopped = makeBridge();
      markInterruptedTurn(ownerStopped, "ses_user_stopped");
      const stoppedTurn = (ownerStopped as any).getOrCreateSession("ses_user_stopped").activeTurn;
      stoppedTurn.cancelled = true;
      stoppedTurn.controller = {
        enqueue(chunk: any) {
          enqueuedStopped.push(chunk);
        },
        close() {},
      };
      await ownerStopped.persistInterruptedTurns({ reason: "reload" });
      expect(storage.data.size).toBe(0);
      await ownerStopped.disposeAll({ allowHandover: false, reason: "reload" });
      expect(storage.data.size).toBe(0);
      expect(enqueuedStopped.some((c) => c?.type === "text-delta" && c.delta === "> **Antigravity** · `stopped`\n> Plugin stopped before this turn finished. Restart OpenCode or send a new message to continue.")).toBe(true);
      expect(enqueuedStopped.some((c) => c?.type === "text-delta" && String(c.delta).includes("will resume automatically"))).toBe(false);

      const reloadedStopped = makeBridge();
      await reloadedStopped.resumeInterruptedTurns({ retryDelaysMs: [], jitterMaxMs: 0 });
      expect(synthetic).toHaveLength(0);
      await reloadedStopped.disposeAll({ allowHandover: false });

      const ownerSteered = makeBridge();
      markInterruptedTurn(ownerSteered, "ses_steered_pivot");
      const steeredSession = (ownerSteered as any).getOrCreateSession("ses_steered_pivot");
      const steeredTurn = steeredSession.activeTurn;
      completeSteerPivotTool(ownerSteered, steeredSession, "tc_reload_steer", { rawOutput: "reload steer tool done" });
      expect(steeredTurn.activeNativeTools.size).toBe(0);
      steeredTurn.cancelled = true;
      steeredTurn.steerPivotFired = true;
      steeredTurn.controller = {
        enqueue(chunk: any) {
          enqueuedSteered.push(chunk);
        },
        close() {},
      };
      await ownerSteered.disposeAll({ allowHandover: false, reason: "reload" });
      expect(enqueuedSteered.some((c) => c?.type === "text-delta" && c.delta === "> **Antigravity** · `reloading`\n> Plugin is reloading. This session will resume automatically.")).toBe(true);

      const reloadedSteered = makeBridge();
      await reloadedSteered.resumeInterruptedTurns({ retryDelaysMs: [], jitterMaxMs: 0 });
      expect(synthetic.map((input) => input.sessionID)).toEqual(["ses_steered_pivot"]);
      expect(storage.data.size).toBe(0);
    });
  });

  test("defers shutdown stream close until replacement boot and closes via fallback timer without replacement", async () => {
    await withReloadHarness("agy-reload-shutdown-defer-", async ({ directory, storage, synthetic, makeBridge }) => {
      try {
        const owner = makeBridge();
        markInterruptedTurn(owner, "ses_loc_reload");
        const enqueued: any[] = [];
        let closed = false;
        const turn = (owner as any).getOrCreateSession("ses_loc_reload").activeTurn;
        turn.controller = {
          enqueue(chunk: any) {
            enqueued.push(chunk);
          },
          close() {
            closed = true;
          },
        };
        await owner.disposeAll({ allowHandover: false, reason: "shutdown" });
        expect(enqueued).toHaveLength(0);
        expect(closed).toBe(false);

        const replacement = makeBridge();
        expect(enqueued.some((c) => c?.type === "finish" && c?.finishReason?.unified === "stop")).toBe(true);
        expect(closed).toBe(true);
        await replacement.resumeInterruptedTurns({ retryDelaysMs: [], jitterMaxMs: 0 });
        expect(synthetic.map((input) => input.sessionID)).toEqual(["ses_loc_reload"]);
        await replacement.disposeAll({ allowHandover: false });

        const evicted = makeBridge({ deferredShutdownCloseMs: 40 });
        markInterruptedTurn(evicted, "ses_loc_evict");
        const enqueuedEvict: any[] = [];
        let closedEvict = false;
        const evictTurn = (evicted as any).getOrCreateSession("ses_loc_evict").activeTurn;
        evictTurn.controller = {
          enqueue(chunk: any) {
            enqueuedEvict.push(chunk);
          },
          close() {
            closedEvict = true;
          },
        };
        await evicted.disposeAll({ allowHandover: false, reason: "shutdown" });
        expect(enqueuedEvict).toHaveLength(0);
        expect(closedEvict).toBe(false);
        await delay(80);
        expect(enqueuedEvict.some((c) => c?.type === "finish" && c?.finishReason?.unified === "stop")).toBe(true);
        expect(closedEvict).toBe(true);
      } finally {
        clearDeferredShutdownTurns(directory);
      }
    });
  });

  test("handleShutdownInterrupt aborts the turn controller with AbortError without finish=stop on shutdown or reload disposal", async () => {
    for (const reason of ["shutdown", "reload"] as const) {
      await withReloadHarness("agy-shutdown-detach-", async ({ directory, storage, makeBridge }) => {
        const owner = makeBridge({ deferredShutdownCloseMs: 40 });
        const sid = reason === "shutdown" ? "ses_shutdown_detach" : "ses_shutdown_race_reload";
        markInterruptedTurn(owner, sid);
        const turn = (owner as any).getOrCreateSession(sid).activeTurn;
        const enqueued: any[] = [];
        let closed = false;
        let cleanupCalls = 0;
        let errored: unknown;
        turn.controller = {
          enqueue(chunk: any) {
            enqueued.push(chunk);
          },
          error(err: unknown) {
            errored = err;
          },
          close() {
            closed = true;
          },
        };
        turn.controllerCleanup = () => {
          cleanupCalls += 1;
        };
        await owner.handleShutdownInterrupt(sid);
        const key = (owner as any).interruptedTurnsStorageKey() as string;
        expect((storage.data.get(key) as any).reason).toBe("shutdown");
        expect((storage.data.get(key) as any).sessions).toEqual([sid]);
        await owner.disposeAll({ allowHandover: false, reason });
        expect(enqueued).toHaveLength(0);
        expect(enqueued.filter((c) => c?.type === "finish" && c?.finishReason?.unified === "stop")).toHaveLength(0);
        expect((errored as Error)?.name).toBe("AbortError");
        expect(closed).toBe(false);
        expect(cleanupCalls).toBe(1);
        expect(turn.controller).toBeUndefined();
        expect(turn.controllerCleanup).toBeUndefined();
        await delay(80);
        expect(enqueued).toHaveLength(0);
        expect(enqueued.filter((c) => c?.type === "finish" && c?.finishReason?.unified === "stop")).toHaveLength(0);
        expect((errored as Error)?.name).toBe("AbortError");
        expect(closed).toBe(false);

        const replacement = makeBridge({ deferredShutdownCloseMs: 40 });
        expect(enqueued).toHaveLength(0);
        expect((errored as Error)?.name).toBe("AbortError");
        expect(closed).toBe(false);
        await replacement.disposeAll({ allowHandover: false });
        expect(enqueued).toHaveLength(0);
        expect(closed).toBe(false);
        expect((storage.data.get(key) as any)?.sessions).toContain(sid);
        clearDeferredShutdownTurns(directory);
      });
    }
  });

  test("handleInterrupt Aborted after a shutdown interrupt aborts with AbortError without finish=stop and preserves the persisted entry", async () => {
    await withReloadHarness("agy-shutdown-aborted-", async ({ storage, makeBridge }) => {
      const bridge = makeBridge();
      markInterruptedTurn(bridge, "ses_shutdown_aborted");
      const sess = (bridge as Loose).getOrCreateSession("ses_shutdown_aborted");
      const turn = sess.activeTurn;
      const enqueued: any[] = [];
      let closed = false;
      let cleanupCalls = 0;
      let errored: unknown;
      turn.controller = {
        enqueue(chunk: any) {
          enqueued.push(chunk);
        },
        error(err: unknown) {
          errored = err;
        },
        close() {
          closed = true;
        },
      };
      turn.controllerCleanup = () => {
        cleanupCalls += 1;
      };
      await bridge.handleShutdownInterrupt("ses_shutdown_aborted");
      const key = (bridge as Loose).interruptedTurnsStorageKey() as string;
      expect((storage.data.get(key) as Loose).reason).toBe("shutdown");
      await bridge.handleInterrupt("ses_shutdown_aborted", "Aborted");
      expect(enqueued).toHaveLength(0);
      expect(enqueued.filter((c) => c?.type === "finish" && c?.finishReason?.unified === "stop")).toHaveLength(0);
      expect((errored as Error)?.name).toBe("AbortError");
      expect(closed).toBe(false);
      expect(cleanupCalls).toBe(1);
      expect(turn.controller).toBeUndefined();
      expect(turn.controllerCleanup).toBeUndefined();
      expect(sess.activeTurn).toBeUndefined();
      expect((storage.data.get(key) as Loose).reason).toBe("shutdown");
      expect((storage.data.get(key) as Loose).sessions).toEqual(["ses_shutdown_aborted"]);
      await bridge.disposeAll({ allowHandover: false, reason: "shutdown" });
    }, { session: {} });
  });

  test("disposeAll shutdown without a prior shutdown interrupt keeps the deferred controller when the ACP prompt rejects and settles on replacement boot", async () => {
    await withReloadHarness("agy-shutdown-deferred-reject-", async ({ directory, makeBridge }) => {
      const bridge = makeBridge({ deferredShutdownCloseMs: 60_000 });
      let promptCalled = false;
      let rejectPrompt: ((err: Error) => void) | undefined;
      const fakeProc: any = {
        isClosed: false,
        supportsCloseSession: () => false,
        notifyCancel: () => { rejectPrompt?.(new Error("ACP process disposed")); },
        dispose: async () => { rejectPrompt?.(new Error("ACP process disposed")); },
        stop: async () => {},
        prompt: () => {
          promptCalled = true;
          return new Promise((_resolve: any, reject: (err: Error) => void) => { rejectPrompt = reject; });
        },
      };
      (bridge as any).ensureAcpSession = async (s: any, modelId: string) => {
        s.proc = fakeProc;
        s.acpSessionId = "acp-deferred-reject";
        s.lastModelId = modelId;
        return { proc: fakeProc, acpSessionId: "acp-deferred-reject", sessionState: "live" as const };
      };
      (bridge as any).inspectExternalHistory = async () => ({ hasExternalHistory: false, trailingExternalAssistantCount: 0, contextList: [] });
      const sessionID = "ses_deferred_reject";
      const model = bridge.createLanguageModel("gemini-4-neon");
      const { stream } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Hello deferred" }] }],
        headers: { "x-opencode-request-kind": "primary", "x-opencode-session-id": sessionID },
      } as any);
      let settled = false;
      const resultPromise = drainStream(stream).then((r) => { settled = true; return r; });
      for (let i = 0; i < 200 && !promptCalled; i += 1) await delay(10);
      expect(promptCalled).toBe(true);
      const sess = (bridge as any).getOrCreateSession(sessionID);
      const turn = sess.activeTurn;
      expect(turn).toBeDefined();
      expect(turn.controller).toBeDefined();
      await bridge.disposeAll({ allowHandover: false, reason: "shutdown" });
      await delay(40);
      expect(turn.deferredShutdownCloser).toBe(true);
      expect(turn.controller).toBeDefined();
      expect(settled).toBe(false);
      const replacement = makeBridge({ deferredShutdownCloseMs: 60_000 });
      try {
        const result = await Promise.race([resultPromise, delay(2_000).then(() => null)]);
        expect(result).not.toBeNull();
        expect(result?.rawFinish).toBe("plugin_unloaded");
        expect(result?.unifiedFinish).toBe("stop");
        expect(turn.deferredShutdownCloser).toBe(false);
        expect(turn.controller).toBeUndefined();
      } finally {
        await replacement.disposeAll({ allowHandover: false });
        clearDeferredShutdownTurns(directory);
      }
    }, { session: {} });
  });

  test("resumeInterruptedTurns emits the native restart synthetic for shutdown entries, the reload synthetic for reload entries, and suppresses duplicates core already emitted", async () => {
    const nativeText = "The server restarted while you were working. Continue from where you left off without repeating completed work.";
    const resumeCase = (reason: "shutdown" | "reload", sessionID: string, text: string, description: string) =>
      withReloadHarness("agy-shutdown-resume-text-", async ({ storage, synthetic, makeBridge }) => {
        const bridge = makeBridge();
        storage.data.set((bridge as Loose).interruptedTurnsStorageKey(), { savedAt: Date.now(), reason, sessions: [sessionID] });
        await bridge.resumeInterruptedTurns({ retryDelaysMs: [], jitterMaxMs: 0 });
        expect(synthetic).toEqual([{ sessionID, text, description, delivery: "queue", resume: true }]);
        expect(storage.data.size).toBe(0);
      });
    await resumeCase("shutdown", "ses_native_restart", nativeText, "Continuing after restart");
    await resumeCase("reload", "ses_reload_restart", RELOAD_RESUME_PROMPT, "Antigravity reload resume");

    const dedupSavedAt = Date.now();
    await withReloadHarness("agy-shutdown-resume-text-", async ({ storage, synthetic, makeBridge }) => {
      const bridge = makeBridge();
      const key = (bridge as Loose).interruptedTurnsStorageKey() as string;
      storage.data.set(key, { savedAt: dedupSavedAt, reason: "shutdown", sessions: ["ses_core_resumed"] });
      await bridge.resumeInterruptedTurns({ retryDelaysMs: [], jitterMaxMs: 0 });
      expect(synthetic).toHaveLength(0);
      expect(storage.data.size).toBe(0);
    }, {
      context: async () => [{
        type: "synthetic",
        text: nativeText,
        description: "Continuing after restart",
        time: { created: dedupSavedAt + 100 },
      }],
    });
  });

  test("persists and resumes turns interrupted during pre-stream setup or arriving on an already-disposed bridge", async () => {
    await withReloadHarness("agy-reload-prestream-", async ({ synthetic, makeBridge }) => {
      const readAllChunks = async (stream: ReadableStream<any>): Promise<any[]> => {
        const reader = stream.getReader();
        const chunks: any[] = [];
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }
        return chunks;
      };

      const owner = makeBridge();
      let signalEnsureStarted!: () => void;
      const ensureStarted = new Promise<void>((resolve) => { signalEnsureStarted = resolve; });
      let rejectEnsure!: (err: Error) => void;
      (owner as any).ensureAcpSession = () => {
        signalEnsureStarted();
        return new Promise((_res, rej) => { rejectEnsure = rej; });
      };
      const model = owner.createLanguageModel("gemini-3-pro-preview");
      const prepCall = model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        headers: { "x-opencode-request-kind": "primary", "x-opencode-session-id": "ses_prestream" },
      } as any);
      await ensureStarted;
      await owner.disposeAll({ allowHandover: false, reason: "reload" });
      rejectEnsure(new Error("Antigravity plugin was disposed."));
      const prepResult = await prepCall;
      const prepChunks = await readAllChunks(prepResult.stream);
      expect(prepChunks.some((c) => c?.type === "text-delta" && c.delta === "> **Antigravity** · `reloading`\n> Plugin is reloading. This session will resume automatically.")).toBe(true);

      const replacement = makeBridge();
      await replacement.resumeInterruptedTurns({ retryDelaysMs: [], jitterMaxMs: 0 });
      expect(synthetic.map((input) => input.sessionID)).toEqual(["ses_prestream"]);

      const lateResult = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "late" }] }],
        headers: { "x-opencode-request-kind": "primary", "x-opencode-session-id": "ses_late_disposed" },
      } as any);
      const lateChunks = await readAllChunks(lateResult.stream);
      expect(lateChunks.some((c) => c?.type === "text-delta" && c.delta === "> **Antigravity** · `reloading`\n> Plugin is reloading. This session will resume automatically.")).toBe(true);

      await delay(50);
      expect(synthetic.map((input) => input.sessionID)).toEqual(["ses_prestream", "ses_late_disposed"]);
    });
  });

  test("merges interrupted sessions across cascading reloads before resume runs", async () => {
    await withReloadHarness("agy-reload-cascade-", async ({ storage, synthetic, makeBridge }) => {
      const bridgeA = makeBridge();
      markInterruptedTurn(bridgeA, "ses_a");
      await bridgeA.disposeAll({ allowHandover: false, reason: "reload" });

      const bridgeB = makeBridge();
      markInterruptedTurn(bridgeB, "ses_b");
      await bridgeB.disposeAll({ allowHandover: false, reason: "reload" });

      const bridgeC = makeBridge();
      await bridgeC.resumeInterruptedTurns({ retryDelaysMs: [], jitterMaxMs: 0 });
      expect(synthetic.map((input) => input.sessionID).sort()).toEqual(["ses_a", "ses_b"]);
      expect(storage.data.size).toBe(0);
    });
  });

  test("preserves deliberate user-stop fidelity across steer pivots, reload-window stops, and shutdown interrupts", async () => {
    await withReloadHarness("agy-reload-user-stop-", async ({ directory, storage, synthetic, makeBridge }) => {
      try {
        const bridge1 = makeBridge();
        markInterruptedTurn(bridge1, "ses_steer_then_stop");
        const steerSession = (bridge1 as any).getOrCreateSession("ses_steer_then_stop");
        const steerTurn = steerSession.activeTurn;
        completeSteerPivotTool(bridge1, steerSession, "tc_stop_steer", { rawOutput: "stop steer tool done" });
        expect(steerTurn.activeNativeTools.size).toBe(0);
        steerTurn.cancelled = true;
        steerTurn.steerPivotFired = true;
        await bridge1.handleInterrupt("ses_steer_then_stop", "Interrupted by user");
        expect(steerTurn.steerPivotFired).toBe(false);
        const prepSession = (bridge1 as any).getOrCreateSession("ses_internal_interrupt_prep");
        prepSession.preparingTurn = { cancelled: false };
        await bridge1.handleInterrupt("ses_internal_interrupt_prep", "Superseded by new prompt");
        await bridge1.handleInterrupt("ses_internal_interrupt_prep", "Session history changed");
        expect(prepSession.preparingTurn.cancelled).toBe(false);
        await bridge1.disposeAll({ allowHandover: false, reason: "reload" });

        const bridge2 = makeBridge();
        await bridge2.resumeInterruptedTurns({ retryDelaysMs: [], jitterMaxMs: 0 });
        expect(synthetic.map((input) => input.sessionID)).toEqual(["ses_internal_interrupt_prep"]);
        synthetic.length = 0;

        markInterruptedTurn(bridge2, "ses_stop_in_window");
        await bridge2.persistInterruptedTurns({ reason: "reload" });
        await bridge2.clearPersistedInterruptedTurn("ses_stop_in_window");
        await bridge2.persistInterruptedTurns({ reason: "shutdown", extraSessionIds: ["ses_shutdown_keep"] });
        await bridge2.disposeAll({ allowHandover: false, reason: "shutdown" });

        const bridge3 = makeBridge();
        await bridge3.resumeInterruptedTurns({ retryDelaysMs: [], jitterMaxMs: 0 });
        expect(synthetic.map((input) => input.sessionID)).toEqual(["ses_shutdown_keep"]);
      } finally {
        clearDeferredShutdownTurns(directory);
      }
    });
  });

  test("ignores post-save reload notice assistant messages while suppressing resume on real assistant or user activity", async () => {
    const savedAt = Date.now() - 1_000;
    const contextBySession: Record<string, any[]> = {
      ses_notice_only: [
        {
          type: "assistant",
          time: { created: savedAt + 50 },
          content: [{ type: "text", text: "> **Antigravity** · `reloading`\n> Plugin is reloading. This session will resume automatically." }],
        },
      ],
      ses_reloaded_notice_only: [
        {
          type: "assistant",
          time: { created: savedAt + 50 },
          content: [{ type: "text", text: "> **Antigravity** · `reloaded`\n> Plugin reloaded while this turn was waiting. Send a new message to continue." }],
        },
      ],
      ses_legacy_reloading_notice_only: [
        {
          type: "assistant",
          time: { created: savedAt + 50 },
          content: [{ type: "text", text: "Plugin reloading; Antigravity session will resume automatically." }],
        },
      ],
      ses_legacy_reloaded_notice_only: [
        {
          type: "assistant",
          time: { created: savedAt + 50 },
          content: [{ type: "text", text: "Antigravity plugin reloaded. Send a new message to continue." }],
        },
      ],
      ses_real_assistant: [
        {
          type: "assistant",
          time: { created: savedAt + 50 },
          content: [{ type: "text", text: "Real assistant reply." }],
        },
      ],
      ses_real_user: [
        {
          type: "user",
          time: { created: savedAt + 50 },
          content: [{ type: "text", text: "Follow-up user message." }],
        },
      ],
    };
    await withReloadHarness("agy-reload-notice-filter-", async ({ storage, synthetic, makeBridge }) => {
      const bridge = makeBridge();
      storage.data.set((bridge as any).interruptedTurnsStorageKey(), {
        savedAt,
        reason: "reload",
        sessions: [
          "ses_notice_only",
          "ses_reloaded_notice_only",
          "ses_legacy_reloading_notice_only",
          "ses_legacy_reloaded_notice_only",
          "ses_real_assistant",
          "ses_real_user",
        ],
      });
      await bridge.resumeInterruptedTurns({ retryDelaysMs: [], jitterMaxMs: 0 });
      expect(synthetic.map((input) => input.sessionID)).toEqual([
        "ses_notice_only",
        "ses_reloaded_notice_only",
        "ses_legacy_reloading_notice_only",
        "ses_legacy_reloaded_notice_only",
      ]);
    }, { context: async ({ sessionID }: any) => contextBySession[sessionID] ?? [] });
  });
});

describe("ACP MCP server hash-suffix normalization and reload handover", () => {
    test("strips 8-hex disambiguation suffixes from plugin MCP tool names and preserves third-party names", () => {
      const unwrapCall = (ServerName: string, ToolName: string, Arguments: Record<string, unknown>) =>
        unwrapLazyMcpToolCall("call_mcp_tool", { ServerName, ToolName, Arguments });
      expect(unwrapCall("code_f5437ac6", "execute", { code: "return 1;" })).toEqual({
        effectiveName: "mcp_code_execute",
        effectiveInput: { code: "return 1;" },
        unwrapped: true,
      });
      expect(unwrapCall("opencode-subagent_ddd60268", "run", { agent: "explore" }).effectiveName).toBe("mcp_opencode-subagent_run");
      expect(unwrapCall("opencode-skill_9a5aebfa", "load", { id: "commit" }).effectiveName).toBe("mcp_opencode-skill_load");
      expect(unwrapCall("opencode-worktree_31d11329", "worktree_create", { name: "feat" }).effectiveName).toBe("mcp_opencode-worktree_worktree_create");
      expect(unwrapCall("custom_deadbeef", "query", {}).effectiveName).toBe("mcp_custom_deadbeef_query");

      expect(normalizeToolDisplayName("mcp_code_f5437ac6_execute")).toBe("execute");
      expect(normalizeToolDisplayName("mcp_opencode-subagent_ddd60268_run")).toBe("subagent");
      expect(normalizeToolDisplayName("mcp_opencode-subagent_40ef021d_cancel")).toBe("subagent cancel");
      expect(normalizeToolDisplayName("mcp_opencode-skill_9a5aebfa_load")).toBe("skill");
      expect(normalizeToolDisplayName("mcp_opencode-skill_af993202_list")).toBe("skill list");
      expect(normalizeToolDisplayName("mcp_opencode-worktree_31d11329_worktree_create")).toBe("worktree create");
      expect(normalizeToolDisplayName("mcp_opencode-worktree_7638040d_worktree_list")).toBe("worktree list");
      expect(normalizeToolDisplayName("mcp_opencode-worktree_7638040d_worktree_remove")).toBe("worktree remove");
      expect(normalizeToolDisplayName("mcp_opencode-worktree_7638040d_session_move")).toBe("session move");
      expect(normalizeToolDisplayName("mcp_code_execute")).toBe("execute");
      expect(normalizeToolDisplayName("mcp_code_wait")).toBe("code.wait");
      expect(normalizeToolDisplayName("mcp_code_cancel")).toBe("code.cancel");
      expect(normalizeToolDisplayName("mcp_opencode-memory_memory_context")).toBe("opencode-memory.memory_context");
      expect(normalizeToolDisplayName("mcp_context7_query-docs")).toBe("context7.query-docs");

      expect(isOpenCodeSkillToolName("mcp_opencode-skill_9a5aebfa_load")).toBe(true);
      expect(isOpenCodeWorktreeToolName("mcp_opencode-worktree_31d11329_worktree_create")).toBe(true);
      expect(isBlockedSubagentName("run", "opencode-subagent_ddd60268")).toBe(true);
      expect(isBlockedSubagentName("opencode-subagent_ddd60268")).toBe(true);
      expect(isBlockedSubagentName("worktree_remove", "opencode-worktree_31d11329")).toBe(true);

      expect(
        deriveToolTitle(
          {
            sessionUpdate: "tool_call",
            title: "mcp_code_f5437ac6_execute",
            rawInput: { code: "return await tools.read({ path: 'README.md' });" },
          } as any,
          "execute",
          true,
        ),
      ).toBe("read");
    });

    test("mapCodeModeInnerToolName maps builtins, dotted MCP tools, and fallbacks", () => {
      expect(mapCodeModeInnerToolName("read")).toBe("read");
      expect(mapCodeModeInnerToolName("glob")).toBe("glob");
      expect(mapCodeModeInnerToolName("grep")).toBe("grep");
      expect(mapCodeModeInnerToolName("webfetch")).toBe("webfetch");
      expect(mapCodeModeInnerToolName("fetch")).toBe("webfetch");
      expect(mapCodeModeInnerToolName("opencode.websearch")).toBe("websearch");
      expect(mapCodeModeInnerToolName("search")).toBe("codemode_search");
      expect(mapCodeModeInnerToolName("opencode-memory.memory_context")).toBe("opencode-memory.memory_context");
      expect(mapCodeModeInnerToolName("opencode.models")).toBe("opencode.models");
      expect(mapCodeModeInnerToolName("browse.snapshot")).toBe("browse.snapshot");
      expect(mapCodeModeInnerToolName("customtool")).toBe("code.customtool");
      expect(mapCodeModeInnerToolName("")).toBe("code.tool");
    });

    test("maps suffixed Code Mode, skill, and worktree permission requests to canonical actions and omits Code Mode script", async () => {
      const directory = process.cwd();
      await runPermissionAssertScenario({
        directory,
        projectID: "proj_perm",
        sessionID: "ses_perm",
        permissionOptions: [{ optionId: "allow_once", kind: "allow_once", name: "Allow" }],
      }, async ({ asserted, permissionOptions, runPermission }) => {
        for (const toolCall of [
          {
            toolCallId: "c1",
            name: "call_mcp_tool",
            title: "Run call_mcp_tool",
            rawInput: {
              ServerName: "code_f5437ac6",
              ToolName: "execute",
              Arguments: { code: "return tools.read({ path: 'secret.txt' });" },
            },
          },
          {
            toolCallId: "c2",
            name: "call_mcp_tool",
            title: "Run call_mcp_tool",
            rawInput: {
              ServerName: "opencode-skill_9a5aebfa",
              ToolName: "load",
              Arguments: { id: "commit" },
            },
          },
          {
            toolCallId: "c3",
            name: "call_mcp_tool",
            title: "Run call_mcp_tool",
            rawInput: {
              ServerName: "opencode-worktree_31d11329",
              ToolName: "worktree_create",
              Arguments: { name: "feat-hash" },
            },
          },
        ]) {
          await runPermission(toolCall, permissionOptions, "acp-1");
        }

        expect(asserted[0].action).toBe("antigravity.opencode_execute");
        expect(asserted[0].save).toEqual([directory]);
        expect(asserted[0].metadata.rawInput).toBeUndefined();
        expect(asserted[0].metadata.readOnly).toBe(true);
        expect(asserted[1].action).toBe("skill");
        expect(asserted[1].resources).toEqual(["commit"]);
        expect(asserted[1].save).toEqual(["commit"]);
        expect(asserted[2].action).toBe("antigravity.opencode_worktree");
        expect(asserted[2].resources).toEqual(["feat-hash"]);
        expect(asserted[2].save).toBeUndefined();
      });
    });

    test("cold-spawns agy acp on reload when plugin-hosted loopback MCP servers rotate and still resumes saved session ID", async () => {
      await clearReloadHandoverRegistry();
      const directory = process.cwd();
      const storage = createReloadTestStorage();
      const { procs, makeProc } = makeHandoverProcFactory();

      const makeBridge = (port: number, token: string) =>
        makeHandoverBridge(directory, storage, makeProc, "proj_handover", {
          subagentBroker: {
            isEnabled: true,
            hasActiveRuns: () => false,
            buildMcpServer: async () => ({
              type: "http",
              name: "opencode-subagent",
              url: `http://127.0.0.1:${port}/mcp`,
              headers: [{ name: "Authorization", value: `Bearer ${token}` }],
            }),
            revokeSession: async () => {},
          } as Loose,
        });

      const b1 = makeBridge(41001, "tok-1");
      let b2: AgySessionBridge | undefined;
      try {
        await runBridgeTurn(b1, "ses_rot", 0);
        expect(procs.length).toBe(1);
        await b1.disposeAll({ allowHandover: true });
        expect(procs[0].disposed).toBe(true);

        b2 = makeBridge(41002, "tok-2");
        await runBridgeTurn(b2, "ses_rot", 1);
        expect(procs.length).toBe(2);
        expect(procs[1].resumedIds).toEqual(["acp-1"]);
      } finally {
        await b2?.disposeAll({ allowHandover: false }).catch(() => {});
        await clearReloadHandoverRegistry();
      }
    });

    test("cold-spawns agy acp when forwarded MCP config changes across handover, and reuses proc when unchanged", async () => {
      await clearReloadHandoverRegistry();
      const directory = process.cwd();
      const storage = createReloadTestStorage();
      const { procs, makeProc } = makeHandoverProcFactory();

      const makeBridge = (argVersion: string) =>
        makeHandoverBridge(directory, storage, makeProc, "proj_handover_fwd", {
          mcpForward: { enabled: true, allow: ["browse"], deny: [] },
          getOpenCodeMcpServers: () =>
            new Map([["browse", { type: "local", command: ["node", "browse.mjs", argVersion] }]]),
        });

      const b1 = makeBridge("--v1");
      let b2: AgySessionBridge | undefined;
      let b3: AgySessionBridge | undefined;
      try {
        await runBridgeTurn(b1, "ses_fwd", 0);
        expect(procs.length).toBe(1);
        await b1.disposeAll({ allowHandover: true });
        expect(procs[0].disposed).toBe(false);

        // Unchanged forwarded MCP config reuses parked proc 1.
        b2 = makeBridge("--v1");
        await runBridgeTurn(b2, "ses_fwd", 1);
        expect(procs.length).toBe(1);
        expect(procs[0].resumedIds).toEqual(["acp-1"]);
        await b2.disposeAll({ allowHandover: true });
        expect(procs[0].disposed).toBe(false);

        // Changed forwarded MCP config discards parked proc 1 and cold-spawns proc 2.
        b3 = makeBridge("--v2");
        await runBridgeTurn(b3, "ses_fwd", 2);
        expect(procs[0].disposed).toBe(true);
        expect(procs.length).toBe(2);
        expect(procs[1].resumedIds).toEqual(["acp-1"]);
      } finally {
        await b3?.disposeAll({ allowHandover: false }).catch(() => {});
        await clearReloadHandoverRegistry();
      }
    });
});

describe("extractOpenCodeInstructions filtering and deduplication", () => {
  test("skips core/codemode-agents and core/secrets while preserving non-core and allowed core entries", async () => {
    const system = [{
      text: "base harness prompt",
    }, {
      metadata: { experimental: { instructions: [
        { key: "core/date", text: "Today is 2026-12-12" },
        { key: "core/codemode", text: "Code Mode catalog" },
        { key: "core/codemode-agents", text: "## llm() in Code Mode\nUse await llm(...)" },
        { key: "core/secrets", text: "<env-secrets>\n  - MY_SECRET (project)\n</env-secrets>" },
        { key: "core/reference-guidance", text: "Project reference: docs/arch.md" },
        { key: "plugin/custom", text: "Custom plugin note" },
      ] } },
    }];

    const extracted = await extractOpenCodeInstructionsAsync(system);
    expect(extracted).toBe("Custom plugin note\n\nProject reference: docs/arch.md");
    expect(extracted).not.toContain("llm()");
    expect(extracted).not.toContain("MY_SECRET");
  });

  test("forwards core/mcp-guidance when includeMcpGuidance is omitted or true and skips it when false", async () => {
    await withTempDir("agy-instr-mcp-", async (root) => {
      const fixture = createNativeRuleFixture(root);
      const extraRules = fixture.writeRule(path.join(root, "EXTRA.md"), "Extra workspace rule");
      const mcpText = '<mcp_instructions><server name="darkline">Use darkline for PDF annotations.</server></mcp_instructions>';
      const system = fixture.system([
        { key: "core/mcp-guidance", text: mcpText },
        fixture.instructionsFrom(extraRules, "Extra workspace rule"),
      ], "base harness prompt");

      expect(await extractOpenCodeInstructionsAsync(system, { cwd: root, homeDir: fixture.homeDir })).toContain(mcpText);
      expect(await extractOpenCodeInstructionsAsync(system, { cwd: root, homeDir: fixture.homeDir, includeMcpGuidance: true })).toContain(mcpText);
      const disabled = await extractOpenCodeInstructionsAsync(system, { cwd: root, homeDir: fixture.homeDir, includeMcpGuidance: false });
      expect(disabled).toContain("Extra workspace rule");
      expect(disabled).not.toContain("darkline");
    });
  });

  test("computeSessionInstructions refreshes bridgeText after invalidateProxiedToolList", async () => {
    await withTempDir("agy-bridge-mcp-refresh-", async (root) => {
      let registeredTools: any[] = [
        {
          id: "alpha_ping",
          name: "ping",
          description: "Ping alpha",
          input: { type: "object", properties: {} },
          options: { namespace: "alpha", annotations: { readOnlyHint: true } },
          execute: async () => ({ output: { ok: true } }),
        },
      ];
      const ctx = {
        ...makeBridgeContext({ directory: root, projectID: "proj_mcp_refresh", session: {} }),
        tool: { list: async () => registeredTools },
      } as any;
      const bridge = new AgySessionBridge(ctx, root, {
        ...DISABLED_BRIDGE_OPTIONS,
        codeMode: { enabled: true },
      } as any);
      try {
        const host = (bridge as any).ensureCodeModeHost();
        const session = (bridge as any).getOrCreateSession("ses_mcp_refresh");
        const first = await (bridge as any).computeSessionInstructions(session);
        expect(first.bridgeText).toContain("connected OpenCode MCP and plugin tool namespaces (alpha)");
        expect(first.bridgeText).not.toContain("darkline");

        registeredTools = [
          ...registeredTools,
          {
            id: "darkline_save",
            name: "save",
            description: "Save PDF",
            input: { type: "object", properties: {} },
            options: { namespace: "darkline" },
            execute: async () => ({ output: { ok: true } }),
          },
        ];
        host.invalidateProxiedToolList();

        const second = await (bridge as any).computeSessionInstructions(session);
        expect(second.bridgeText).toContain("connected OpenCode MCP and plugin tool namespaces (alpha, darkline)");
      } finally {
        await (bridge as any).codeModeHost?.dispose?.().catch(() => {});
      }
    });
  });

  test("deduplicates workspace, ancestor, always-on rules, global, and symlinked native Antigravity rules while keeping OpenCode-only files", async () => {
    await withTempDir("agy-instr-dedup-", async (root) => {
      const fixture = createNativeRuleFixture(root);
      const { repoRoot, homeDir } = fixture;
      const subDir = path.join(repoRoot, "packages", "app");
      fs.mkdirSync(path.join(homeDir, ".gemini", "config", "rules"), { recursive: true });
      fs.mkdirSync(path.join(homeDir, ".config", "opencode"), { recursive: true });

      const rootAgents = fixture.writeRule("AGENTS.md", "root agents rule");
      const subAgents = fixture.writeRule("packages/app/AGENTS.md", "sub agents rule");
      const alwaysOnRule = fixture.writeRule(".agents/rules/always.md", "---\ntrigger: always_on\n---\nAlways active rule");
      const manualRule = fixture.writeRule(".agents/rules/manual.md", "---\ntrigger: manual\n---\nManual checklist rule");
      const globalAgents = fixture.writeRule(path.join(homeDir, ".gemini", "AGENTS.md"), "global gemini rule");
      const claudeMd = fixture.writeRule("CLAUDE.md", "claude-only rule");
      const customRule = fixture.writeRule("packages/app/custom-opencode.md", "custom opencode rule");
      const linkedGeminiDir = path.join(homeDir, ".config", "opencode", "linked-gemini");
      fs.symlinkSync(path.join(homeDir, ".gemini"), linkedGeminiDir, process.platform === "win32" ? "junction" : "dir");
      const linkedGlobalAgents = path.join(linkedGeminiDir, "AGENTS.md");

      const coreInstructionsText = [
        `Instructions from: ${rootAgents.replace(/\\/g, "/")}\nroot agents rule`,
        `Instructions from: ${alwaysOnRule}\nAlways active rule`,
        `Instructions from: ${manualRule}\nManual checklist rule`,
        `Instructions from: ${linkedGlobalAgents}\nglobal gemini rule`,
        `Instructions from: ${claudeMd}\nclaude-only rule`,
        `Instructions from: custom-opencode.md\ncustom opencode rule`,
      ].join("\n\n");

      const cwdInstructionsText = `Instructions from: AGENTS.md\nsub agents rule`;

      const system = fixture.system([
        { key: "core/instructions", text: coreInstructionsText },
        { key: "core/cwd-instructions", text: cwdInstructionsText },
      ]);

      const extracted = await extractOpenCodeInstructionsAsync(system, { cwd: subDir, homeDir });
      expect(extracted).toBeDefined();
      expect(extracted).not.toContain("root agents rule");
      expect(extracted).not.toContain("sub agents rule");
      expect(extracted).not.toContain("Always active rule");
      expect(extracted).not.toContain("global gemini rule");
      expect(extracted).toContain("Manual checklist rule");
      expect(extracted).toContain("claude-only rule");
      expect(extracted).toContain("custom opencode rule");
    });
  });

  test("returns undefined when every core/instructions file is natively loaded by Antigravity", async () => {
    await withTempDir("agy-instr-empty-", async (root) => {
      const fixture = createNativeRuleFixture(root);
      const rootAgents = fixture.writeRule("AGENTS.md", "only native rule");

      const system = fixture.system([
        fixture.instructionsFrom(rootAgents, "only native rule"),
        { key: "core/codemode-agents", text: "## llm() in Code Mode" },
        { key: "core/secrets", text: "<env-secrets>\n  - TOKEN (global)\n</env-secrets>" },
      ]);

      expect(await extractOpenCodeInstructionsAsync(system, { cwd: fixture.repoRoot, homeDir: fixture.homeDir })).toBeUndefined();
    });
  });

  test("does not walk above cwd when no .git repository ancestor exists", async () => {
    await withTempDir("agy-instr-nogit-", async (root) => {
      const fixture = createNativeRuleFixture(root);
      const parentDir = path.join(root, "parent");
      const childDir = path.join(parentDir, "child");
      const parentAgents = fixture.writeRule(path.join(parentDir, "AGENTS.md"), "parent rule outside git");
      const childAgents = fixture.writeRule(path.join(childDir, "AGENTS.md"), "child rule");

      const system = fixture.system([{
        key: "core/instructions",
        text: [
          `Instructions from: ${parentAgents}\nparent rule outside git`,
          `Instructions from: ${childAgents}\nchild rule`,
        ].join("\n\n"),
      }]);

      const extracted = await extractOpenCodeInstructionsAsync(system, { cwd: childDir, homeDir: fixture.homeDir });
      expect(extracted).toContain("parent rule outside git");
      expect(extracted).not.toContain("child rule");
    });
  });

  test("deduplicates a native AGENTS.md at or below ANTIGRAVITY_NATIVE_RULE_MAX_BYTES", async () => {
    await withTempDir("agy-instr-at-max-", async (root) => {
      const fixture = createNativeRuleFixture(root);
      const body = "x".repeat(ANTIGRAVITY_NATIVE_RULE_MAX_BYTES);
      const rootAgents = fixture.writeRule("AGENTS.md", body);

      const system = fixture.system([fixture.instructionsFrom(rootAgents, body)]);

      expect(await extractOpenCodeInstructionsAsync(system, { cwd: fixture.repoRoot, homeDir: fixture.homeDir })).toBeUndefined();
    });
  });

  test("forwards a line-aligned tail continuation when a native AGENTS.md exceeds ANTIGRAVITY_NATIVE_RULE_MAX_BYTES", async () => {
    await withTempDir("agy-instr-tail-", async (root) => {
      const fixture = createNativeRuleFixture(root);
      const overlapStart = ANTIGRAVITY_NATIVE_RULE_MAX_BYTES - ANTIGRAVITY_NATIVE_RULE_OVERLAP_BYTES;
      const prefix = `EARLY_MARKER\n${"a".repeat(overlapStart - 20)}\n`;
      const body = `${prefix}line-before\nOVERLAP_MARKER\n${"b".repeat(2_000)}\nTAIL_MARKER`;
      const overlapOffset = Buffer.byteLength(`${prefix}line-before\n`, "utf8");
      expect(overlapOffset).toBeGreaterThanOrEqual(overlapStart);
      expect(overlapOffset).toBeLessThan(ANTIGRAVITY_NATIVE_RULE_MAX_BYTES);
      expect(Buffer.byteLength(body, "utf8")).toBeGreaterThan(ANTIGRAVITY_NATIVE_RULE_MAX_BYTES);
      const rootAgents = fixture.writeRule("AGENTS.md", body);

      const system = fixture.system([fixture.instructionsFrom(rootAgents, body)]);

      const extracted = await extractOpenCodeInstructionsAsync(system, { cwd: fixture.repoRoot, homeDir: fixture.homeDir });
      expect(extracted).toBeDefined();
      expect(extracted!.startsWith(`Continuation of ${rootAgents} (truncated by Antigravity native rule loader):\n`)).toBe(true);
      expect(extracted).not.toContain("EARLY_MARKER");
      expect(extracted).toContain("OVERLAP_MARKER");
      expect(extracted).toContain("TAIL_MARKER");
    });
  });

  test("slices a single-line oversized multibyte UTF-8 native rule file on a valid code-point boundary", async () => {
    await withTempDir("agy-instr-utf8-", async (root) => {
      const fixture = createNativeRuleFixture(root);
      const body = "界".repeat(8_500);
      expect(Buffer.byteLength(body, "utf8")).toBeGreaterThan(ANTIGRAVITY_NATIVE_RULE_MAX_BYTES);
      const rawStart = ANTIGRAVITY_NATIVE_RULE_MAX_BYTES - ANTIGRAVITY_NATIVE_RULE_OVERLAP_BYTES;
      expect((Buffer.from(body, "utf8")[rawStart]! & 0xc0)).toBe(0x80);
      const rootAgents = fixture.writeRule("AGENTS.md", body);

      const system = fixture.system([fixture.instructionsFrom(rootAgents, body)]);

      const extracted = await extractOpenCodeInstructionsAsync(system, { cwd: fixture.repoRoot, homeDir: fixture.homeDir });
      const header = `Continuation of ${rootAgents} (truncated by Antigravity native rule loader):\n`;
      expect(extracted).toBeDefined();
      expect(extracted!.startsWith(`${header}界`)).toBe(true);
      expect(extracted).not.toContain("\uFFFD");
      expect(extracted!.endsWith("界")).toBe(true);
    });
  });

  test("deduplicates always-on and frontmatter-free plugin rules while keeping manual plugin rules", async () => {
    await withTempDir("agy-instr-plugins-", async (root) => {
      const fixture = createNativeRuleFixture(root);
      const pluginRulesDir = path.join(fixture.homeDir, ".gemini", "config", "plugins", "sample-plugin", "rules");

      const alwaysOnRule = fixture.writeRule(path.join(pluginRulesDir, "always.md"), "---\ntrigger: always_on\n---\nPlugin always-on rule");
      const plainRule = fixture.writeRule(path.join(pluginRulesDir, "plain.md"), "Plugin frontmatter-free rule");
      const manualRule = fixture.writeRule(path.join(pluginRulesDir, "manual.md"), "---\ntrigger: manual\n---\nPlugin manual rule");

      const system = fixture.system([{
        key: "core/instructions",
        text: [
          `Instructions from: ${alwaysOnRule}\nPlugin always-on rule`,
          `Instructions from: ${plainRule}\nPlugin frontmatter-free rule`,
          `Instructions from: ${manualRule}\nPlugin manual rule`,
        ].join("\n\n"),
      }]);

      const extracted = await extractOpenCodeInstructionsAsync(system, { cwd: fixture.repoRoot, homeDir: fixture.homeDir });
      expect(extracted).toBeDefined();
      expect(extracted).not.toContain("Plugin always-on rule");
      expect(extracted).not.toContain("Plugin frontmatter-free rule");
      expect(extracted).toContain("Plugin manual rule");
    });
  });

  test("deduplicates matching Markdown sections across different paths without splitting fenced code blocks", async () => {
    await withTempDir("agy-instr-sec-dedup-", async (root) => {
      const fixture = createNativeRuleFixture(root);

      const sharedSection = "## Shared Rules\n```bash\n# comment inside fence\necho ok\n```\nAfter fence line.";
      const mirroredFile = path.join(root, "other", "MIRROR.md");
      fixture.writeRule("AGENTS.md", `Shared preamble.\n\n${sharedSection}\n\n## Modified Section\nOriginal native body.`);
      const mirroredBody = [
        "Shared preamble.",
        sharedSection,
        "## Modified Section\nDivergent mirror body.",
        "## Mirror Only\nUnique mirror content.",
      ].join("\n\n");
      fixture.writeRule(mirroredFile, mirroredBody);

      const system = fixture.system([fixture.instructionsFrom(mirroredFile, mirroredBody)]);

      const extracted = await extractOpenCodeInstructionsAsync(system, { cwd: fixture.repoRoot, homeDir: fixture.homeDir });
      expect(extracted).toBeDefined();
      expect(extracted).toContain(`Instructions from: ${mirroredFile} (sections not already in Antigravity native rules):`);
      expect(extracted).not.toContain("Shared preamble.");
      expect(extracted).not.toContain("## Shared Rules");
      expect(extracted).not.toContain("# comment inside fence");
      expect(extracted).toContain("## Modified Section\nDivergent mirror body.");
      expect(extracted).toContain("## Mirror Only\nUnique mirror content.");
    });
  });

  test("drops an exact mirror file at a different path completely", async () => {
    await withTempDir("agy-instr-mirror-exact-", async (root) => {
      const fixture = createNativeRuleFixture(root);

      const mirroredFile = path.join(root, "mirror", "AGENTS.md");
      const body = "# Root Policy\nAlways follow exact rules.\n\n## Details\nLine two.";
      fixture.writeRule("AGENTS.md", `---\ntrigger: always_on\n---\n${body}`);
      fixture.writeRule(mirroredFile, body);

      const system = fixture.system([fixture.instructionsFrom(mirroredFile, body)]);

      expect(await extractOpenCodeInstructionsAsync(system, { cwd: fixture.repoRoot, homeDir: fixture.homeDir })).toBeUndefined();
    });
  });

  test("preserves a mirrored section that only appears after ANTIGRAVITY_NATIVE_RULE_MAX_BYTES in a native rule file", async () => {
    await withTempDir("agy-instr-sec-after-max-", async (root) => {
      const fixture = createNativeRuleFixture(root);

      const otherFile = path.join(root, "other", "EXTRA.md");
      const earlySection = "## Early Section\nLoaded within native window.";
      const padding = `## Padding\n${"p".repeat(ANTIGRAVITY_NATIVE_RULE_MAX_BYTES)}`;
      const lateSection = "## Late Section\nBeyond native truncation window.";
      fixture.writeRule("AGENTS.md", `${earlySection}\n\n${padding}\n\n${lateSection}`);

      const otherBody = `${earlySection}\n\n${lateSection}`;
      fixture.writeRule(otherFile, otherBody);

      const system = fixture.system([fixture.instructionsFrom(otherFile, otherBody)]);

      const extracted = await extractOpenCodeInstructionsAsync(system, { cwd: fixture.repoRoot, homeDir: fixture.homeDir });
      expect(extracted).toBeDefined();
      expect(extracted).not.toContain("## Early Section");
      expect(extracted).toContain("## Late Section\nBeyond native truncation window.");
    });
  });

  test("appends an explicit truncation notice within OPENCODE_INSTRUCTIONS_MAX_CHARS when output overflows", async () => {
    const oversized = "x".repeat(OPENCODE_INSTRUCTIONS_MAX_CHARS + 500);
    const system = [{
      text: "base",
    }, {
      metadata: { experimental: { instructions: [{ key: "plugin/oversized", text: oversized }] } },
    }];

    const extracted = await extractOpenCodeInstructionsAsync(system);
    expect(extracted).toBeDefined();
    expect(extracted!.length).toBeLessThanOrEqual(OPENCODE_INSTRUCTIONS_MAX_CHARS);
    expect(extracted!.endsWith("\n\n[OpenCode instructions truncated to 32,000 chars]")).toBe(true);
  });
});

describe("status formatting and diagnostics", () => {
  const sampleSnapshot: AgyStatusSnapshot = {
    pluginVersion: "0.6.1",
    agyVersion: "1.5.29",
    agyBinaryPath: "C:\\tools\\agy.exe",
    nativeCommandCount: 9,
    auth: {
      method: "oauth-personal",
      source: "connection",
      connectionLabel: "Google login",
      warning: "Check account policy",
    },
    sessions: {
      tracked: 2,
      liveProcesses: 1,
      activeTurns: 1,
    },
    catalog: {
      total: 8,
      deprecated: 1,
    },
    cachedQuota: {
      buckets: [
        { group: "Gemini 3 Pro", window: "5 Hour Remaining", percentRemaining: 100 },
        { group: "Gemini 3 Flash", window: "Weekly Remaining", percentRemaining: 92 },
        { group: "Claude / GPT", window: "5 Hour Remaining", percentRemaining: 80 },
      ],
      ageMs: 125_000,
    },
    bridges: {
      codeMode: {
        state: "enabled",
        openCodeTools: ["models", "worktree_list", "websearch"],
        proxiedMcps: ["context7"],
        connectedMcps: ["context7"],
        activeExecutions: 0,
        workerNode: "C:\\Program Files\\nodejs\\node.exe",
        workerPath: "C:\\plugin\\src\\code-mode-mcp.mjs",
      },
      skills: { state: "enabled", activeSessions: 1 },
      worktrees: { state: "enabled", tools: ["worktree_list", "worktree_create"], activeSessions: 1 },
      subagents: {
        state: "ready",
        serverName: "opencode-subagent",
        activeRuns: 0,
        maxOutputBytes: 65536,
        modelResolution: "override > agent.model > OpenCode default (non-orchestrator)",
      },
      forwardedMcp: [],
      quotaBridge: { enabled: true, active: true, url: "http://127.0.0.1:47921/quota", fallback: true },
    },
    session: {
      sessionID: "ses_abc123456789",
      agent: "build",
      modelId: "gemini-4-hydrogen-low",
      busy: false,
      liveProcess: true,
      acpSessionId: "acp_1234567890abcdef123456",
      idleMs: 180_000,
      cwd: "D:\\work\\repo",
      revertStaged: true,
      lastError: "transient network error",
      skills: { state: "attached", count: 3 },
      contextUsed: 24100,
      contextSize: 1048576,
      stepsSummary: "2/4 · Run tests",
      permissionWaits: [{ tool: "shell", durationText: "1.2s", outcome: "approved" }],
    },
    warnings: [{ category: "quota bridge", message: "fallback port in use" }],
    cooldowns: [{ bucket: "global", remainingSec: 42, reason: "RESOURCE_EXHAUSTED" }],
  };

  test("formatStatusMarkdown renders concise default view with hoisted alerts and cached quota", () => {
    const md = formatStatusMarkdown(sampleSnapshot);
    expect(md).toContain("## Antigravity Status");
    expect(md.indexOf("> **Alerts**")).toBeLessThan(md.indexOf("| Runtime | Value |"));
    expect(md).toContain("Cooldown (`global`): 42s remaining (RESOURCE_EXHAUSTED)");
    expect(md).toContain("Warning (`auth`): Check account policy");
    expect(md).toContain("Warning (`quota bridge`): fallback port in use");
    expect(md).toContain("| Plugin | `0.6.1` |");
    expect(md).toContain("| agy CLI | `v1.5.29` |");
    expect(md).toContain("| Quota (cached) | Gemini 92%, Claude/GPT 80% (2m ago) |");
    expect(md).toContain("2 tracked, 1 live ACP process, 1 active turn");
    expect(md).toContain("`acp_123456789...`");
    expect(md).toContain("last active 3m ago");
    expect(md).toContain("| Subagents | ready | 0 active runs |");
    expect(md).not.toContain("### Diagnostics");
    expect(md).not.toContain("C:\\tools\\agy.exe");
    expect(md).not.toContain("Permission waits");
  });

  test("formatStatusMarkdown verbose includes full ACP ID, diagnostics table, and session debug rows", () => {
    const md = formatStatusMarkdown(sampleSnapshot, { verbose: true });
    expect(md).toContain("### Diagnostics");
    expect(md).toContain("`acp_1234567890abcdef123456`");
    expect(md).toContain("`C:\\tools\\agy.exe`");
    expect(md).toContain("| ACP commands | 9 discovered |");
    expect(md).toContain("| Quota bridge | active http://127.0.0.1:47921/quota (auto port fallback) |");
    expect(md).toContain("`C:\\Program Files\\nodejs\\node.exe` · `C:\\plugin\\src\\code-mode-mcp.mjs`");
    expect(md).toContain("override > agent.model > OpenCode default (non-orchestrator)");
    expect(md).toContain("- **Workspace**: `D:\\work\\repo`");
    expect(md).toContain("- **Revert**: staged");
    expect(md).toContain("- **Last error**: transient network error");
    expect(md).toContain("- **Permission waits**: shell 1.2s (approved)");
  });

  test("formatStatusPlain renders aligned plain text for TUI dialogs in default and verbose modes", () => {
    const plain = formatStatusPlain(sampleSnapshot);
    expect(plain).not.toContain("## Antigravity Status");
    expect(plain).not.toContain("| Runtime |");
    expect(plain.indexOf("Alerts\n")).toBe(0);
    expect(plain).toContain("Quota         Gemini 92%, Claude/GPT 80% (2m ago)");
    expect(plain).toContain("Subagents     ready (0 active runs)");
    expect(plain).not.toContain("\nDiagnostics\n");

    const plainVerbose = formatStatusPlain(sampleSnapshot, { verbose: true });
    expect(plainVerbose).toContain("\nDiagnostics\n");
    expect(plainVerbose).toContain("C:\\tools\\agy.exe");
    expect(plainVerbose).toContain("acp_1234567890abcdef123456");
    expect(plainVerbose).toContain("shell 1.2s (approved)");
  });

  test("formatStatusMarkdown and formatStatusPlain render the active account tier alongside auth", () => {
    const tiered: AgyStatusSnapshot = { ...sampleSnapshot, auth: { ...sampleSnapshot.auth, tier: "Pro" } };
    const md = formatStatusMarkdown(tiered);
    expect(md).toContain("| Auth | `oauth-personal` · `Pro` (source: connection: Google login) |");
    const plain = formatStatusPlain(tiered);
    expect(plain).toContain("oauth-personal · Pro (connection: Google login)");

    const untieredMd = formatStatusMarkdown(sampleSnapshot);
    expect(untieredMd).toContain("| Auth | `oauth-personal` (source: connection: Google login) |");
  });

  test("formatStatusMarkdown escapes Markdown characters in the session heading", () => {
    const snapshot: AgyStatusSnapshot = { ...sampleSnapshot, session: { ...sampleSnapshot.session!, sessionID: "ses_a|b\nc" } };
    expect(formatStatusMarkdown(snapshot)).toContain("### Current Session (`ses_a\\|b c`)");
  });

  test("formatStatusMarkdown and formatStatusPlain surface live and recent Code Mode telemetry", () => {
    const enabledCodeMode = sampleSnapshot.bridges.codeMode as Extract<AgyStatusSnapshot["bridges"]["codeMode"], { state: "enabled" }>;
    const telemetry: AgyStatusSnapshot = {
      ...sampleSnapshot,
      bridges: {
        ...sampleSnapshot.bridges,
        codeMode: {
          ...enabledCodeMode,
          activeExecutions: 1,
          activeCalls: [
            { tool: "read", status: "running", durationMs: 12 },
            { tool: "grep", status: "completed", durationMs: 4 },
          ],
          recentExecutions: [
            { ok: true, durationMs: 42, tools: ["read", "grep"] },
            { ok: false, durationMs: 18, tools: ["fetch"], error: "blocked" },
          ],
        },
      },
    };

    const md = formatStatusMarkdown(telemetry);
    expect(md).toContain("1 active run, running: read");
    const mdVerbose = formatStatusMarkdown(telemetry, { verbose: true });
    expect(mdVerbose).toContain("active runs: 1, running: read");
    expect(mdVerbose).toContain("| Code Mode active | read (running), grep (completed) |");
    expect(mdVerbose).toContain("| Code Mode recent | ok 42ms (read, grep); err 18ms (fetch) err: blocked |");

    const plain = formatStatusPlain(telemetry);
    expect(plain).toContain("enabled (3 OpenCode tools, 1 proxied MCP, 1 active run, running: read)");
    const plainVerbose = formatStatusPlain(telemetry, { verbose: true });
    expect(plainVerbose).toContain("Code Mode active");
    expect(plainVerbose).toContain("read (running), grep (completed)");
    expect(plainVerbose).toContain("ok 42ms (read, grep); err 18ms (fetch) err: blocked");
  });

  test("getLastSeenAgyQuota returns undefined when cache is cold", () => {
    expect(getLastSeenAgyQuota({ authMethod: "oauth-personal", apiKeyFingerprint: "nonexistent-fp" })).toBeUndefined();
  });

  test("formatStatusMarkdown and formatStatusPlain hoist setup alerts", () => {
    const cases: Array<{
      snapshot: AgyStatusSnapshot;
      markdown: string;
      plain: string;
      expectHoist?: boolean;
    }> = [
      {
        snapshot: {
          ...sampleSnapshot,
          agyVersion: undefined,
          agyBinaryPath: undefined,
          agyBinaryError: undefined,
          auth: { ...sampleSnapshot.auth, warning: undefined },
          warnings: [],
          cooldowns: [],
        },
        markdown: 'Setup (`agy`): Antigravity CLI ("agy") was not found. Install "agy" and add it to PATH (or set AGY_BIN, or run "opencode service set env AGY_BIN <path>"), then sign in with "agy".',
        plain: 'Setup [agy]: Antigravity CLI ("agy") was not found. Install "agy" and add it to PATH (or set AGY_BIN, or run "opencode service set env AGY_BIN <path>"), then sign in with "agy".',
        expectHoist: true,
      },
      {
        snapshot: {
          ...sampleSnapshot,
          agyVersion: undefined,
          agyBinaryPath: undefined,
          agyBinaryError: "AGY_BIN points to a missing file: C:\\missing\\agy.exe",
          auth: { ...sampleSnapshot.auth, warning: undefined },
          warnings: [],
          cooldowns: [],
        },
        markdown: "Setup (`agy`): AGY_BIN points to a missing file: C:\\missing\\agy.exe",
        plain: "Setup [agy]: AGY_BIN points to a missing file: C:\\missing\\agy.exe",
      },
      {
        snapshot: {
          ...sampleSnapshot,
          agyVersion: "1.4.0",
          auth: { ...sampleSnapshot.auth, warning: undefined },
          warnings: [],
          cooldowns: [],
        },
        markdown: "Setup (`agy`): Antigravity CLI v1.4.0 is unsupported (requires >= 1.5.1). Update agy and run /agy-refresh.",
        plain: "Setup [agy]: Antigravity CLI v1.4.0 is unsupported (requires >= 1.5.1). Update agy and run /agy-refresh.",
      },
      {
        snapshot: {
          ...sampleSnapshot,
          auth: { method: "gemini-api-key", source: "option", apiKeyMissing: true },
          warnings: [],
          cooldowns: [],
        },
        markdown: "Setup (`auth`): Gemini API key is missing. Run /connect to add a key or set GEMINI_API_KEY.",
        plain: "Setup [auth]: Gemini API key is missing. Run /connect to add a key or set GEMINI_API_KEY.",
      },
    ];
    for (const { snapshot, markdown, plain, expectHoist } of cases) {
      const md = formatStatusMarkdown(snapshot);
      expect(md).toContain(markdown);
      const plainText = formatStatusPlain(snapshot);
      expect(plainText).toContain(plain);
      if (expectHoist) {
        expect(md.indexOf("> **Alerts**")).toBeLessThan(md.indexOf("| Runtime | Value |"));
        expect(plainText.indexOf("Alerts\n")).toBe(0);
      }
    }
  });

  test("getStatusSnapshot marks Code Mode unavailable before any turn when runtime is incompatible", async () => {
    const runtimeError = "Node.js v22.12.0 at C:\\node\\node.exe is below the required version (Node.js 24+ or Bun 1.4+). Install Node.js 24+ or Bun 1.4+, set OPENCODE_AGY_CLIENT_NODE_BIN, or turn off Code Mode in Antigravity Settings.";
    await withBridge("agy-status-cm-runtime-", (directory) => new AgySessionBridge(
      makeBridgeContext({ directory, projectID: "proj_status" }) as Loose,
      directory,
      {
        ...DISABLED_BRIDGE_OPTIONS,
        codeMode: { enabled: true },
        resolveBinaryDiagnostic: () => ({ path: "C:\\tools\\agy.exe", error: null }),
        resolveCodeModeRuntimeDiagnostic: () => ({ path: null, runtime: "node", version: "22.12.0", error: runtimeError }),
      },
    ), (bridge) => {
      const snap = bridge.getStatusSnapshot();
      expect(snap.bridges.codeMode).toEqual({ state: "unavailable", warning: runtimeError });
      expect(formatStatusMarkdown(snap)).toContain(`Setup (\`code-mode\`): ${runtimeError}`);
      expect(formatStatusPlain(snap)).toContain(`Setup [code-mode]: ${runtimeError}`);
    });
  });

  test("formatStatus promotes unavailable skills/worktrees/subagents to Setup Alerts and marks zero-API Worktrees unavailable without a Setup Alert", () => {
    const unavailableBridges: AgyStatusSnapshot = {
      ...sampleSnapshot,
      auth: { ...sampleSnapshot.auth, warning: undefined },
      warnings: [],
      cooldowns: [],
      bridges: {
        ...sampleSnapshot.bridges,
        skills: { state: "unavailable", warning: "skills bridge offline" },
        worktrees: { state: "unavailable", warning: "worktrees bridge offline" },
        subagents: { state: "unavailable", warning: "subagents bridge offline" },
      },
    };
    const mdUnavailable = formatStatusMarkdown(unavailableBridges);
    const plainUnavailable = formatStatusPlain(unavailableBridges);
    expect(mdUnavailable.indexOf("> **Alerts**")).toBeLessThan(mdUnavailable.indexOf("| Runtime | Value |"));
    expect(plainUnavailable.indexOf("Alerts\n")).toBe(0);
    for (const [tag, msg] of [
      ["skills", "skills bridge offline"],
      ["worktrees", "worktrees bridge offline"],
      ["subagents", "subagents bridge offline"],
    ] as const) {
      expect(mdUnavailable).toContain(`Setup (\`${tag}\`): ${msg}`);
      expect(plainUnavailable).toContain(`Setup [${tag}]: ${msg}`);
    }

    const zeroApiWorktrees: AgyStatusSnapshot = {
      ...sampleSnapshot,
      auth: { ...sampleSnapshot.auth, warning: undefined },
      warnings: [],
      cooldowns: [],
      bridges: {
        ...sampleSnapshot.bridges,
        worktrees: { state: "enabled", tools: [], activeSessions: 0 },
      },
    };
    const mdZero = formatStatusMarkdown(zeroApiWorktrees);
    const plainZero = formatStatusPlain(zeroApiWorktrees);
    expect(mdZero).toContain("| Worktrees | unavailable | OpenCode host does not expose worktree APIs |");
    expect(plainZero).toContain("Worktrees     unavailable (OpenCode host does not expose worktree APIs)");
    expect(mdZero).not.toContain("Setup (`worktrees`)");
    expect(plainZero).not.toContain("Setup [worktrees]");
  });
});

describe("ToS fail-stop hardening", () => {
  test("latches mid-turn ToS error beyond 60s, publishes connection status, blocks turns and quota, and clears on credential change", async () => {
    const publishedStatuses: Array<{ readonly connection: any; readonly status: any }> = [];
    let activeMethod: "oauth-personal" | "agent-platform" = "oauth-personal";
    await withBridge("agy-tos-latch-", (root) => new AgySessionBridge(
      makeBridgeContext({
        directory: root,
        projectID: "proj_tos",
        integration: {
          connection: {
            active: async () => ({ id: `conn_${activeMethod}`, label: activeMethod }),
            resolve: async () => ({ credential: { type: "external", methodID: activeMethod } }),
            status: async (input: any) => {
              publishedStatuses.push({ connection: input.connection, status: input.status });
            },
          },
        },
        session: { get: async () => ({}) },
      }) as unknown as Loose,
      root,
      { ...DISABLED_BRIDGE_OPTIONS, probeRunner: async () => undefined },
    ), async (bridge) => {
      const auth = await bridge.resolveAuth();
      const session = (bridge as Loose).getOrCreateSession("ses_tos_1");
      session.authIdentity = auth.identity;
      const turn: any = makeTestActiveTurn({ modelID: "gemini-4-hydrogen-low" });
      session.activeTurn = turn;

      (bridge as Loose).handleUpstreamApiError(
        session,
        turn,
        "Antigravity is disabled in this account for violation of Terms of Service.",
        undefined,
        undefined,
        "gemini-4-hydrogen-low",
        true,
      );
      await new Promise((r) => setTimeout(r, 15));

      expect(publishedStatuses.length).toBeGreaterThanOrEqual(1);
      const latestPublished = publishedStatuses[publishedStatuses.length - 1];
      expect(latestPublished.status?.status).toBe("needs_auth");
      expect(latestPublished.status?.url).toBe("https://antigravity.google/terms");
      expect(latestPublished.status?.message).toContain("Terms of Service");

      // Expire the 60s cooldown bucket and verify the ToS latch still blocks turns, status, and quota.
      (bridge as Loose).cooldownsByBucket.clear();
      expect(await bridge.checkGlobalBlockReason(auth.identity)).toContain("Terms of Service");
      expect(bridge.getStatusMarkdown("ses_tos_1")).toContain("Account disabled (`tos`)");
      expect(bridge.getStatusSummary("ses_tos_1")).toContain("Account disabled [tos]");

      const model = bridge.createLanguageModel("gemini-4-hydrogen-low");
      const streamRes = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        headers: { "x-opencode-session-id": "ses_tos_1", "x-opencode-request-kind": "primary" },
      } as Loose);
      const chunks: any[] = [];
      const reader = streamRes.stream.getReader();
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        chunks.push(next.value);
      }
      expect(chunks.some((c) => c.type === "text-delta")).toBe(false);
      const errorChunk = chunks.find((c) => c.type === "error");
      expect(errorChunk).toBeDefined();
      expect(APICallError.isInstance(errorChunk.error)).toBe(true);
      expect(errorChunk.error.statusCode).toBe(403);
      expect(errorChunk.error.isRetryable).toBe(false);
      expect(errorChunk.error.message).toContain("Terms of Service");
      expect(errorChunk.error.responseHeaders?.["retry-after"]).toBeUndefined();
      expect(
        chunks.some(
          (c) => c.type === "finish" && c.finishReason?.unified === "error" && c.finishReason?.raw === "tos_disabled",
        ),
      ).toBe(true);

      // Switching credentials clears both the ToS latch and the global block.
      activeMethod = "agent-platform";
      await bridge.handleCredentialChanged("agy-client");
      const nextAuth = await bridge.resolveAuth();
      expect(await bridge.checkGlobalBlockReason(nextAuth.identity)).toBeUndefined();
      expect(bridge.getStatusSummary("ses_tos_1")).not.toContain("Account disabled [tos]");
    });
  });

  test("quota bridge pauses with HTTP 503 when getQuotaPauseReason returns a global block", async () => {
    const token = "a".repeat(32);
    let pauseReason: string | undefined = "Antigravity global cooldown active (55s remaining) after upstream API error (PERMISSION_DENIED).";
    const handle = await startAgyQuotaBridge({
      getAgyVersion: () => "1.5.29",
      token,
      port: 0,
      resolveAuth: async () => ({ authMethod: "oauth-personal", identity: "conn:personal:oauth-personal" }),
      getQuotaPauseReason: () => pauseReason,
    });
    try {
      const res = await fetch(handle.url, { headers: { Authorization: `Bearer ${token}` } });
      expect(res.status).toBe(503);
      const body = (await res.json()) as { error?: string };
      expect(body.error).toContain("global cooldown active");
      pauseReason = undefined;
    } finally {
      await handle.close();
    }
  });
});


describe("Code Mode tool result wire format", () => {
  function collectLiveInnerParts(bridge: AgySessionBridge, sessionID: string, events: any[], turnPatch: Record<string, unknown> = {}): { readonly parts: any[]; readonly session: any } {
    const session = (bridge as any).getOrCreateSession(sessionID);
    const parts: any[] = [];
    session.activeTurn = makeTestActiveTurn({
      modelID: "gemini-4-neon",
      controller: { enqueue: (part: any) => parts.push(part) },
      ...turnPatch,
    });
    for (const ev of events) (bridge as any).handleCodeModeToolEvent(ev);
    return { parts, session };
  }

  test("wraps non-error Code Mode string results as text so OpenCode dev does not JSON-stringify them twice", async () => {
    await withTempBridge("agy-code-mode-result-", createCodeModeResultBridge, async (bridge) => {
        const { parts } = runToolResultScenario(bridge, "ses_cm_text", [
          {
            sessionUpdate: "tool_call",
            toolCallId: "tc_cm_text",
            name: "mcp_code_f5437ac6_execute",
            rawInput: { code: "return await tools.read({ path: 'README.md' });" },
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_cm_text",
            status: "completed",
            rawOutput: JSON.stringify({ result: "plain result", logs: ["log line"] }),
          },
        ]);
        const call = parts.find((part) => part.type === "tool-call");
        const result = parts.find((part) => part.type === "tool-result");
        expect(call.toolName).toBe("execute");
        expect(result.toolName).toBe("execute");
        expect(result.isError).toBe(false);
        expect(result.result).toEqual({ type: "text", value: "plain result\n\nLogs:\nlog line" });
    });
  });

  test("passes failed Code Mode results through as error strings so OpenCode core emits type error", async () => {
    await withTempBridge("agy-code-mode-error-", createCodeModeResultBridge, async (bridge) => {
        const { parts } = runToolResultScenario(bridge, "ses_cm_error", [
          {
            sessionUpdate: "tool_call",
            toolCallId: "tc_cm_error",
            name: "mcp_code_f5437ac6_execute",
            rawInput: { code: "throw new Error('boom');" },
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_cm_error",
            status: "failed",
            rawOutput: JSON.stringify({ kind: "error", error: "boom", suggestions: ["read"] }),
          },
        ]);
        const result = parts.find((part) => part.type === "tool-result");
        expect(result.toolName).toBe("execute");
        expect(result.isError).toBe(true);
        expect(result.result).toBe("[error] boom\nSuggestions: read");
    });
  });

  test("streams live inner Code Mode tool parts and settles open calls on background detach", async () => {
    await withTempBridge("agy-cm-live-inner-", createCodeModeResultBridge, async (bridge) => {
        const { parts } = collectLiveInnerParts(bridge, "ses_cm_live", [
          { sessionID: "ses_cm_live", executionId: "exec-1", event: "start", callId: 1, tool: "read", status: "running", input: { path: "README.md" } },
          { sessionID: "ses_cm_live", executionId: "exec-1", event: "end", callId: 1, tool: "read", status: "completed", input: { path: "README.md" }, durationMs: 12 },
          { sessionID: "ses_cm_live", executionId: "exec-1", event: "start", callId: 2, tool: "opencode-memory.memory_context", status: "running", input: { query: "prior context" } },
          { sessionID: "ses_cm_live", executionId: "exec-1", event: "detach" },
        ]);
        const calls = parts.filter((part) => part.type === "tool-call");
        expect(calls.map((part) => part.toolName)).toEqual(["read", "opencode-memory.memory_context"]);
        expect(calls.map((part) => part.toolCallId)).toEqual(["cm_exec-1_1", "cm_exec-1_2"]);
        expect(calls.every((part) => part.providerExecuted === true)).toBe(true);
        expect(JSON.parse(calls[0].input)).toEqual({ path: "README.md" });
        const results = parts.filter((part) => part.type === "tool-result");
        expect(results.map((part) => part.toolCallId)).toEqual(["cm_exec-1_1", "cm_exec-1_2"]);
        expect(results[0].isError).toBe(false);
        expect(results[0].result).toEqual({ type: "text", value: "Completed in 12ms" });
        expect(results[1].isError).toBe(false);
        expect(results[1].result).toEqual({ type: "text", value: "Continued in background" });
    });
  });

  test("settles open inner calls as errors on error detach and failed ends", async () => {
    await withTempBridge("agy-cm-live-detach-error-", createCodeModeResultBridge, async (bridge) => {
        const { parts } = collectLiveInnerParts(bridge, "ses_cm_live_err", [
          { sessionID: "ses_cm_live_err", executionId: "exec-2", event: "start", callId: 1, tool: "grep", status: "running", input: { pattern: "x" } },
          { sessionID: "ses_cm_live_err", executionId: "exec-2", event: "end", callId: 1, tool: "grep", status: "error", input: { pattern: "x" }, error: "grep exploded" },
          { sessionID: "ses_cm_live_err", executionId: "exec-2", event: "start", callId: 2, tool: "read", status: "running", input: { path: "a.txt" } },
          { sessionID: "ses_cm_live_err", executionId: "exec-2", event: "detach", error: "worker crashed" },
        ]);
        const results = parts.filter((part) => part.type === "tool-result");
        expect(results).toHaveLength(2);
        expect(results[0].isError).toBe(true);
        expect(results[0].result).toBe("grep exploded");
        expect(results[1].isError).toBe(true);
        expect(results[1].result).toBe("worker crashed");
    });
  });

  test("caps streamed inner calls at 10 per execution and ignores duplicate starts and late ends", async () => {
    await withTempBridge("agy-cm-live-cap-", createCodeModeResultBridge, async (bridge) => {
        const events: any[] = [];
        for (let callId = 1; callId <= 12; callId += 1) {
          events.push({ sessionID: "ses_cm_cap", executionId: "exec-3", event: "start", callId, tool: "read", status: "running", input: { path: `f${callId}.txt` } });
        }
        events.push({ sessionID: "ses_cm_cap", executionId: "exec-3", event: "start", callId: 1, tool: "read", status: "running", input: { path: "dup.txt" } });
        for (let callId = 1; callId <= 12; callId += 1) {
          events.push({ sessionID: "ses_cm_cap", executionId: "exec-3", event: "end", callId, tool: "read", status: "completed", input: {}, durationMs: 1 });
        }
        const { parts } = collectLiveInnerParts(bridge, "ses_cm_cap", events);
        const calls = parts.filter((part) => part.type === "tool-call");
        expect(calls).toHaveLength(10);
        expect(calls.map((part) => part.toolCallId)).toEqual(Array.from({ length: 10 }, (_, i) => `cm_exec-3_${i + 1}`));
        expect(parts.filter((part) => part.type === "tool-result")).toHaveLength(10);
    });
  });

  test("ignores live inner events with no active turn or a cancelled turn", async () => {
    await withTempBridge("agy-cm-live-noturn-", createCodeModeResultBridge, async (bridge) => {
        const session = (bridge as any).getOrCreateSession("ses_cm_noturn");
        session.activeTurn = undefined;
        expect(() => (bridge as any).handleCodeModeToolEvent({ sessionID: "ses_cm_noturn", executionId: "exec-4", event: "start", callId: 1, tool: "read", status: "running", input: {} })).not.toThrow();
        expect(() => (bridge as any).handleCodeModeToolEvent({ sessionID: "ses_unknown", executionId: "exec-4", event: "start", callId: 1, tool: "read", status: "running", input: {} })).not.toThrow();
        const { parts } = collectLiveInnerParts(bridge, "ses_cm_cancelled", [
          { sessionID: "ses_cm_cancelled", executionId: "exec-5", event: "start", callId: 1, tool: "read", status: "running", input: { path: "a.txt" } },
        ], { cancelled: true });
        expect(parts).toEqual([]);
    });
  });

  test("leaves non-error object tool results unwrapped", async () => {
    await withTempBridge("agy-object-result-", createCodeModeResultBridge, async (bridge) => {
        const expected = { file: "README.md", lines: 3 };
        const { parts } = runToolResultScenario(bridge, "ses_obj_result", [
          { sessionUpdate: "tool_call", toolCallId: "tc_obj_result", name: "read", rawInput: { path: "README.md" } },
          { sessionUpdate: "tool_call_update", toolCallId: "tc_obj_result", status: "completed", rawOutput: expected },
        ]);
        const result = parts.find((part) => part.type === "tool-result");
        expect(result.toolName).toBe("read");
        expect(result.isError).toBe(false);
        expect(result.result).toEqual(expected);
    });
  });

  test("preserves head and tail while scrubbing secrets in both halves of 200 KB non-Code-Mode string and JSON tool outputs", async () => {
    await withTempBridge("agy-huge-non-cm-result-", createCodeModeResultBridge, async (bridge) => {
        const headSecret = `ghp_${"A".repeat(20)}`;
        const tailSecret = `ghp_${"B".repeat(20)}`;
        const hugeString = `HEAD_MARKER ${headSecret} ${"x".repeat(200_000)} ${tailSecret} TAIL_MARKER`;
        const { parts: strParts } = runToolResultScenario(bridge, "ses_huge_str", [
          { sessionUpdate: "tool_call", toolCallId: "tc_huge_str", name: "run_command", rawInput: { CommandLine: "cat huge.log" } },
          { sessionUpdate: "tool_call_update", toolCallId: "tc_huge_str", status: "completed", rawOutput: hugeString },
        ]);
        const strResult = strParts.find((part) => part.type === "tool-result" && part.toolCallId === "tc_huge_str");
        const strOut = typeof strResult.result === "string" ? strResult.result : strResult.result?.value;
        expect(typeof strOut).toBe("string");
        expect(strOut.length).toBeLessThanOrEqual(65_536);
        expect(strOut.startsWith("HEAD_MARKER [REDACTED] ")).toBe(true);
        expect(strOut.endsWith(" [REDACTED] TAIL_MARKER")).toBe(true);
        expect(strOut).not.toContain(headSecret);
        expect(strOut).not.toContain(tailSecret);
        expect(strOut).toMatch(/\n\.\.\.\[truncated \d+ chars at 65536-char limit\]\.\.\.\n/);

        const hugeObj = {
          head: `OBJ_HEAD ${headSecret}`,
          payload: "y".repeat(200_000),
          tail: `${tailSecret} OBJ_TAIL`,
        };
        const { parts: objParts } = runToolResultScenario(bridge, "ses_huge_obj", [
          { sessionUpdate: "tool_call", toolCallId: "tc_huge_obj", name: "read", rawInput: { path: "huge.json" } },
          { sessionUpdate: "tool_call_update", toolCallId: "tc_huge_obj", status: "completed", rawOutput: hugeObj },
        ]);
        const objResult = objParts.find((part) => part.type === "tool-result" && part.toolCallId === "tc_huge_obj");
        const objOut = typeof objResult.result === "string" ? objResult.result : objResult.result?.value;
        expect(typeof objOut).toBe("string");
        expect(objOut.length).toBeLessThanOrEqual(65_536);
        expect(objOut.startsWith('{"head":"OBJ_HEAD [REDACTED]"')).toBe(true);
        expect(objOut.endsWith('"tail":"[REDACTED] OBJ_TAIL"}')).toBe(true);
        expect(objOut).not.toContain(headSecret);
        expect(objOut).not.toContain(tailSecret);
        expect(objOut).toMatch(/\n\.\.\.\[truncated \d+ chars at 65536-char limit\]\.\.\.\n/);
    });
  });
});

describe("provider model registration", () => {
  test("generated agy-client/* model entries opt out of OpenCode session warming while preserving bridgeGeneration", async () => {
    await withTempDir("agy-model-warming-", async (root) => {
      const storage = createReloadTestStorage();
      await storage.set("opencode-agy-client:catalog:v1", {
        version: 1,
        models: [
          {
            id: "gemini-2.5-pro",
            name: "Gemini 2.5 Pro",
            variants: [{ id: "high", acpModelId: "gemini-2.5-pro-high", thoughtLevel: "high" }],
            defaultAcpModelId: "gemini-2.5-pro",
            contextLimit: 200_000,
          },
          {
            id: "gemini-google-only",
            name: "Gemini Google Only",
            variants: [],
            defaultAcpModelId: "gemini-google-only",
          },
        ],
        probed: {},
        contextLimits: {},
      });
      const addedProviders: any[] = [];
      const ctx: any = makePluginSetupCtx({
        root,
        storage,
        projectID: "proj_warming",
        transform: async (fn) => {
          fn({ get: () => undefined, remove: () => {}, add: (entry: any) => { addedProviders.push(entry); } });
        },
      });
      const cleanup = await plugin.setup(withPluginServices(ctx));
      try {
        expect(addedProviders).toHaveLength(1);
        const models = addedProviders[0]?.models;
        expect(Array.isArray(models)).toBe(true);
        expect(models.length).toBeGreaterThan(0);

        const generations = new Set<string>();
        for (const model of models) {
          expect(model.providerID).toBe("agy-client");
          expect(typeof model.settings?.opencodeAgyClientBridgeGeneration).toBe("string");
          expect(model.settings.opencodeAgyClientBridgeGeneration.length).toBeGreaterThan(0);
          generations.add(model.settings.opencodeAgyClientBridgeGeneration);
          expect(model.settings?.cache).toEqual({ warming: false });
          expect(model.settings?.cache?.warming).toBe(false);
          expect(model.settings?.compaction).toBeUndefined();
          expect(() => Schema.decodeUnknownSync(Model.Info)(model)).not.toThrow();
        }
        expect(generations.size).toBe(1);
      } finally {
        await cleanup?.();
      }
    });
  });

  test("omits settings.compaction on aisdk:agy-client models and preserves compaction hook fallback summary", async () => {
    await withTempDir("agy-model-compaction-", async (root) => {
      const storage = createReloadTestStorage();
      const addedProviders: any[] = [];
      let compactionHook: ((input: any) => Promise<void> | void) | undefined;
      const ctx: any = makePluginSetupCtx({
        root,
        storage,
        projectID: "proj_compaction",
        transform: async (fn) => {
          fn({ get: () => undefined, remove: () => {}, add: (entry: any) => { addedProviders.push(entry); } });
        },
        sessionHook: async (name, fn, filter) => {
          if (name === "compaction" && filter?.providerID === "agy-client") compactionHook = fn;
        },
      });
      const cleanup = await plugin.setup(withPluginServices(ctx));
      try {
        expect(addedProviders).toHaveLength(1);
        for (const model of addedProviders[0].models) {
          expect(model.settings?.compaction).toBeUndefined();
        }
        expect(compactionHook).toBeDefined();

        const skippedInput: any = { sessionID: "sess_uncompacted", result: undefined };
        await compactionHook!(skippedInput);
        expect(skippedInput.result).toEqual({
          summary: "Antigravity manages conversation context directly. Local compaction was skipped.",
          metadata: { "agy-client": { localStatus: true, compactionSkipped: true } },
        });
        expect(skippedInput.result.native).toBeUndefined();
        expect(Object.hasOwn(skippedInput.result, "native")).toBe(false);

        const existingResult = { summary: "existing" };
        const preservedInput: any = { sessionID: "sess_uncompacted", result: existingResult };
        await compactionHook!(preservedInput);
        expect(preservedInput.result).toBe(existingResult);

        const compactSpy = spyOn(AgySessionBridge.prototype, "compactSession");
        try {
          compactSpy.mockResolvedValueOnce({ compacted: false, summary: "", reason: "Quota exhausted." });
          const reasonInput: any = { sessionID: "sess_reason", result: undefined };
          await compactionHook!(reasonInput);
          expect(reasonInput.result).toEqual({
            summary: "Antigravity could not compact this session: Quota exhausted.",
            metadata: { "agy-client": { localStatus: true, compactionSkipped: true } },
          });
          expect(reasonInput.result.summary).not.toContain("Local compaction was skipped.");

          compactSpy.mockRejectedValueOnce(new Error(`boom ghp_${"A".repeat(20)}`));
          const rejectedInput: any = { sessionID: "sess_rejected", result: undefined };
          await compactionHook!(rejectedInput);
          expect(rejectedInput.result?.metadata).toEqual({ "agy-client": { localStatus: true, compactionSkipped: true } });
          expect(rejectedInput.result?.summary).toBe("Antigravity could not compact this session: Compaction failed (boom [REDACTED]). Try again or run /agy-refresh.");
          expect(rejectedInput.result?.summary).not.toContain("Local compaction was skipped.");
        } finally {
          compactSpy.mockRestore();
        }
      } finally {
        await cleanup?.();
      }
    });
  });

  test("sanitizes embedded v2 tool parts on compaction, generate, and title hooks for non-ACP models, and on generate for ACP models", async () => {
    await withTempDir("agy-cross-provider-hooks-", async (root) => {
      const storage = createReloadTestStorage();
      const hooks: Record<string, ((input: any) => Promise<void> | void) | undefined> = {};
      const ctx: any = makePluginSetupCtx({
        root,
        storage,
        projectID: "proj_cross_provider",
        sessionHook: async (name, fn, filter) => {
          if (!filter?.providerID && (name === "compaction" || name === "generate" || name === "title")) hooks[name] = fn;
        },
      });
      const cleanup = await plugin.setup(withPluginServices(ctx));
      try {
        for (const hookName of ["compaction", "generate", "title"] as const) {
          expect(hooks[hookName]).toBeDefined();

          const nonAcpInput: any = {
            sessionID: `sess_${hookName}_non_acp`,
            model: { providerID: "google-ai-plan", modelID: "gemini-2.5-pro" },
            messages: [
              { role: "user", content: [{ type: "text", text: "Check README" }] },
              {
                role: "assistant",
                content: [
                  { type: "tool-call", id: "v2-1", name: "read_file", input: { path: "README.md" } },
                  { type: "tool-result", id: "v2-1", name: "read_file", output: { type: "text", value: "readme body" } },
                ],
              },
            ],
          };
          await hooks[hookName]!(nonAcpInput);
          const assistantContent = nonAcpInput.messages[1].content as any[];
          expect(assistantContent.every((part) => part.type === "text")).toBe(true);
          expect(assistantContent[0].text).toContain("[Antigravity tool call `read_file`:");
          expect(assistantContent[0].text).toContain("[Antigravity tool `read_file` result: readme body]");

          const acpMessages = [
            { role: "user", content: [{ type: "text", text: "Check README" }] },
            {
              role: "assistant",
              content: [
                { type: "tool-call", id: "v2-2", name: "read_file", input: { path: "README.md" } },
                { type: "tool-result", id: "v2-2", name: "read_file", output: { type: "text", value: "readme body" } },
              ],
            },
          ];
          const acpSnapshot = JSON.parse(JSON.stringify(acpMessages));
          const acpInput: any = {
            sessionID: `sess_${hookName}_acp`,
            model: { providerID: "agy-client", modelID: "gemini-4-neon" },
            messages: acpMessages,
            ...(hookName === "generate" ? { system: ["sys"], tools: { read: {} } } : {}),
          };
          await hooks[hookName]!(acpInput);
          if (hookName === "generate") {
            const acpAssistantContent = acpMessages[1].content as any[];
            expect(acpAssistantContent.every((part) => part.type === "text")).toBe(true);
            expect(acpAssistantContent[0].text).toContain("[Antigravity tool call `read_file`:");
            expect(acpAssistantContent[0].text).toContain("[Antigravity tool `read_file` result: readme body]");
            expect(acpInput.system).toEqual([]);
            expect(acpInput.tools).toEqual({});
          } else {
            expect(acpMessages).toEqual(acpSnapshot);
          }
        }
      } finally {
        await cleanup?.();
      }
    });
  });
});

describe("synchronous session fork hook", () => {
  function createFakeForkProc(options?: { readonly onFork?: (acpSessionId: string, cwd: string) => Promise<{ sessionId: string }> }) {
    const forkCalls: Array<{ readonly acpSessionId: string; readonly cwd: string }> = [];
    const closeCalls: string[] = [];
    const proc: any = {
      isClosed: false,
      supportsForkSession: () => true,
      supportsCloseSession: () => true,
      forkSession: async (acpSessionId: string, cwd: string) => {
        forkCalls.push({ acpSessionId, cwd });
        if (options?.onFork) return await options.onFork(acpSessionId, cwd);
        return { sessionId: `acp_fork_${forkCalls.length}` };
      },
      closeSession: async (sessionId: string) => {
        closeCalls.push(sessionId);
      },
      dispose: async () => {
        proc.isClosed = true;
      },
    };
    return { proc, forkCalls, closeCalls };
  }

  test("session.hook('fork') immediately forks and persists state, and subsequent session.forked event is a no-op", async () => {
    await withTempDir("agy-sync-fork-hook-", async (root) => {
      const storage = createReloadTestStorage();
      const forkCwd = path.join(root, "fork-worktree");
      fs.mkdirSync(forkCwd, { recursive: true });
      const sessionsById: Record<string, any> = {
        ses_fork_1: {
          id: "ses_fork_1",
          fork: {
            sessionID: "ses_parent",
            boundary: { type: "through", messageID: "msg_2" },
          },
          location: { directory: forkCwd },
        },
      };

      await withEventQueuePlugin({
        directory: root,
        storage,
        projectID: "proj_fork_test",
        sessionsById,
      }, async ({ bridge: capturedBridge, sessionHooks, eventQueue }) => {
        expect(capturedBridge).toBeDefined();
        const forkHooks = sessionHooks.get("fork") ?? [];
        expect(forkHooks.length).toBe(1);

        const { proc, forkCalls, closeCalls } = createFakeForkProc();
        const parentHistory = [
          { role: "user", hash: "u1" },
          { role: "assistant", hash: "a1" },
        ];
        (capturedBridge as any).sessions.set("ses_parent", {
          sessionID: "ses_parent",
          cwd: root,
          agent: "plan",
          lastActivityAt: Date.now(),
          lastError: null,
          acpSessionId: "acp_parent_1",
          proc,
          injectedAgentInstructions: "plan",
          injectedOpenCodeInstructionsHash: "instr_hash_123",
          lastOpenCodeDate: "2026-12-12",
          historyCheckpoints: parentHistory,
        });

        await forkHooks[0]({ sessionID: "ses_fork_1" });

        expect(forkCalls).toEqual([{ acpSessionId: "acp_parent_1", cwd: forkCwd }]);
        expect(closeCalls).toEqual(["acp_fork_1"]);
        expect(storage.data.get("opencode-agy-client:session:ses_fork_1")).toBe("acp_fork_1");
        expect(storage.data.get("opencode-agy-client:agent:ses_fork_1")).toBe("plan");
        expect(storage.data.get("opencode-agy-client:instructions:ses_fork_1")).toBe("instr_hash_123");
        expect(storage.data.get("opencode-agy-client:date:ses_fork_1")).toBe("2026-12-12");
        expect(storage.data.get("opencode-agy-client:history:ses_fork_1")).toEqual({
          checkpoints: parentHistory,
          interrupted: false,
        });

        // Subsequent session.forked SSE event and lazy-fork fallback must be no-ops.
        eventQueue.push({
          type: "session.forked",
          data: {
            sessionID: "ses_fork_1",
            parentID: "ses_parent",
            boundary: { type: "through", messageID: "msg_2" },
          },
        });
        await new Promise((r) => setTimeout(r, 25));
        await capturedBridge!.ensureLazyForkFromParent("ses_fork_1", "ses_parent");

        expect(forkCalls).toHaveLength(1);
        expect(closeCalls).toEqual(["acp_fork_1"]);
      });
    });
  });

  test("session.hook('fork') safely ignores non-through boundaries, missing live parents, and hook registration failures", async () => {
    await withTempDir("agy-sync-fork-safe-", async (root) => {
      const storage = createReloadTestStorage();
      const sessionsById: Record<string, any> = {
        ses_before: {
          id: "ses_before",
          fork: { sessionID: "ses_parent", boundary: { type: "before", messageID: "msg_1" } },
          location: { directory: root },
        },
        ses_missing_parent: {
          id: "ses_missing_parent",
          fork: { sessionID: "ses_nonexistent", boundary: { type: "through", messageID: "msg_1" } },
          location: { directory: root },
        },
        ses_closed_parent: {
          id: "ses_closed_parent",
          fork: { sessionID: "ses_dead_parent", boundary: { type: "through", messageID: "msg_1" } },
          location: { directory: root },
        },
        ses_no_fork: {
          id: "ses_no_fork",
          location: { directory: root },
        },
      };
      await withEventQueuePlugin({
        directory: root,
        storage,
        projectID: "proj_fork_test",
        sessionsById,
      }, async ({ bridge: capturedBridge, sessionHooks }) => {
        const forkHook = (sessionHooks.get("fork") ?? [])[0];
        expect(forkHook).toBeDefined();

        const liveParent = createFakeForkProc();
        const closedParent = createFakeForkProc();
        closedParent.proc.isClosed = true;
        (capturedBridge as any).sessions.set("ses_parent", {
          sessionID: "ses_parent",
          cwd: root,
          agent: "build",
          lastActivityAt: Date.now(),
          lastError: null,
          acpSessionId: "acp_parent_live",
          proc: liveParent.proc,
        });
        (capturedBridge as any).sessions.set("ses_dead_parent", {
          sessionID: "ses_dead_parent",
          cwd: root,
          agent: "build",
          lastActivityAt: Date.now(),
          lastError: null,
          acpSessionId: "acp_parent_dead",
          proc: closedParent.proc,
        });

        await forkHook({ sessionID: "ses_before" });
        await forkHook({ sessionID: "ses_missing_parent" });
        await forkHook({ sessionID: "ses_closed_parent" });
        await forkHook({ sessionID: "ses_no_fork" });

        expect(liveParent.forkCalls).toHaveLength(0);
        expect(closedParent.forkCalls).toHaveLength(0);
        expect([...storage.data.keys()].sort()).toEqual(
          [SETTINGS_MIGRATED_STORAGE_KEY, SETTINGS_STORAGE_KEY, "opencode-agy-client:integration-migrated:v1"].sort(),
        );

      });

      // Plugin setup stays resilient if ctx.session.hook("fork", ...) rejects.
      await withEventQueuePlugin({
        directory: root,
        storage: createReloadTestStorage(),
        projectID: "proj_fork_test",
        sessionsById: {},
        onForkHookRegister: () => Promise.reject(new Error("unsupported fork hook")),
      }, async () => {});
    });
  });

  test("session event queues shard per session and preserve broker-before-bridge ordering", async () => {
    await withTempDir("agy-event-queue-shard-", async (root) => {
      const storage = createReloadTestStorage();
      const brokerSpy = spyOn(SubagentBroker.prototype, "handleEvent");
      let releaseBlocked!: () => void;
      const blockedGate = new Promise<void>((resolve) => { releaseBlocked = resolve; });
      const order: string[] = [];
      const deleted: string[] = [];
      try {
        await withEventQueuePlugin({
          directory: root,
          storage,
          projectID: "proj_fork_test",
          sessionsById: {},
        }, async ({ bridge, eventQueue }) => {
        brokerSpy.mockImplementation(async function (this: unknown, evt: any) {
          const sid = evt?.data?.sessionID;
          order.push(`broker:${sid}`);
          if (sid === "ses_shard_slow") await blockedGate;
          if (sid === "ses_shard_fail") throw new Error("broker failed");
        });
        (bridge as any).deleteSession = async (sid: string) => {
          order.push(`bridge:${sid}`);
          deleted.push(sid);
        };

        eventQueue.push({ type: "session.deleted", data: { sessionID: "ses_shard_slow" } });
        eventQueue.push({ type: "session.deleted", data: { sessionID: "ses_shard_fail" } });
        eventQueue.push({ type: "session.deleted", data: { sessionID: "ses_shard_fast" } });

        const deadline = Date.now() + 1_000;
        while ((!deleted.includes("ses_shard_fast") || !deleted.includes("ses_shard_fail")) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
        expect(deleted).toContain("ses_shard_fast");
        expect(deleted).toContain("ses_shard_fail");
        expect(deleted).not.toContain("ses_shard_slow");
        expect(order).toContain("broker:ses_shard_slow");
        expect(order).toContain("broker:ses_shard_fail");
        expect(order).toContain("bridge:ses_shard_fail");
        expect(order.indexOf("broker:ses_shard_fail")).toBeLessThan(order.indexOf("bridge:ses_shard_fail"));
        expect(order.indexOf("broker:ses_shard_fast")).toBeLessThan(order.indexOf("bridge:ses_shard_fast"));

        releaseBlocked();
        const secondDeadline = Date.now() + 1_000;
        while (!deleted.includes("ses_shard_slow") && Date.now() < secondDeadline) await new Promise((resolve) => setTimeout(resolve, 5));
        expect(deleted).toContain("ses_shard_slow");
        expect(deleted).toHaveLength(3);
        expect(order.indexOf("broker:ses_shard_slow")).toBeLessThan(order.indexOf("bridge:ses_shard_slow"));
        });
      } finally {
        releaseBlocked();
        brokerSpy.mockRestore();
      }
    });
  });

  test("concurrent handleSessionForked and ensureLazyForkFromParent coalesce via pendingForks with one forkSession RPC", async () => {
    const storage = createReloadTestStorage();
    await withBridge("agy-sync-fork-race-", (root) => createReloadTestBridge({
      directory: root,
      storage,
      session: { get: async () => ({ location: { directory: root } }) },
    }), async (bridge, root) => {
        let releaseFork!: () => void;
        const forkGate = new Promise<void>((resolve) => {
          releaseFork = resolve;
        });
        const { proc, forkCalls, closeCalls } = createFakeForkProc({
          onFork: async () => {
            await forkGate;
            return { sessionId: "acp_fork_coalesced" };
          },
        });
        (bridge as any).sessions.set("ses_parent", {
          sessionID: "ses_parent",
          cwd: root,
          agent: "build",
          lastActivityAt: Date.now(),
          lastError: null,
          acpSessionId: "acp_parent_race",
          proc,
          injectedAgentInstructions: "build",
        });

        let hookDone = false;
        let eventDone = false;
        let lazyDone = false;
        const p1 = bridge
          .handleSessionForked("ses_race", { parentID: "ses_parent", boundary: { type: "through", messageID: "msg_1" }, cwd: root })
          .then(() => {
            hookDone = true;
          });
        const p2 = bridge
          .handleSessionForked("ses_race", { parentID: "ses_parent", boundary: { type: "through", messageID: "msg_1" } })
          .then(() => {
            eventDone = true;
          });
        const p3 = bridge.ensureLazyForkFromParent("ses_race", "ses_parent").then(() => {
          lazyDone = true;
        });

        await new Promise((r) => setTimeout(r, 15));
        expect(hookDone).toBe(false);
        expect(eventDone).toBe(false);
        expect(lazyDone).toBe(false);
        expect(forkCalls).toHaveLength(1);

        releaseFork();
        await Promise.all([p1, p2, p3]);

        expect(hookDone).toBe(true);
        expect(eventDone).toBe(true);
        expect(lazyDone).toBe(true);
        expect(forkCalls).toHaveLength(1);
        expect(closeCalls).toEqual(["acp_fork_coalesced"]);
        expect(storage.data.get("opencode-agy-client:session:ses_race")).toBe("acp_fork_coalesced");
        expect(storage.data.get("opencode-agy-client:agent:ses_race")).toBe("build");
    });
  });

  test("inbox events route to the bridge and mid-text steer waits for a tool boundary before cancelling ACP directly without broker or OpenCode interrupt while manual interrupts still cancel broker runs", async () => {
    await withTempDir("agy-steer-index-routing-", async (root) => {
      const storage = createReloadTestStorage();
      const interruptCalls: any[] = [];
      const brokerEvents: string[] = [];
      const brokerSpy = spyOn(SubagentBroker.prototype, "handleEvent").mockImplementation(async function (this: unknown, evt: any) {
        brokerEvents.push(String(evt?.type ?? ""));
      });
      try {
        await withEventQueuePlugin({
          directory: root,
          storage,
          projectID: "proj_fork_test",
          sessionsById: {},
        }, async ({ bridge, eventQueue, ctx }) => {
          ctx.session.interrupt = async (input: any) => {
            interruptCalls.push(input);
          };
        expect(bridge).toBeDefined();
        const sid = "ses_steer_index";
        let resolveCurrentPrompt: (value: any) => void = () => {};
        const notifyCalls: string[] = [];
        const proc: any = {
          isClosed: false,
          notifyCancel: () => {
            notifyCalls.push("notifyCancel");
            resolveCurrentPrompt({ stopReason: "cancelled" });
          },
        };
        const makeTurn = () => {
          const promptPromise = new Promise<any>((resolve) => {
            resolveCurrentPrompt = resolve;
          });
          return makeTestActiveTurn({ modelID: "gemini-4-neon", promptInFlight: true, promptPromise }) as any;
        };
        const s = (bridge as any).getOrCreateSession(sid);
        s.proc = proc;
        s.acpSessionId = "acp_steer_index";
        const turn1 = makeTurn();
        s.activeTurn = turn1;

        eventQueue.push({
          type: "session.inbox.enqueued",
          data: { sessionID: sid, inboxID: "inbox-idx-1", item: { type: "user", delivery: "steer" } },
        });
        await new Promise((r) => setTimeout(r, 25));
        expect(s.pendingSteerInboxIds?.has("inbox-idx-1")).toBe(true);
        expect(brokerEvents).toEqual([]);
        expect(turn1.steerPivotFired).toBeUndefined();
        expect(turn1.cancelled).toBeUndefined();
        expect(turn1.cancelReason).toBeUndefined();
        expect(interruptCalls).toEqual([]);
        expect(notifyCalls).toEqual([]);
        completeSteerPivotTool(bridge!, s, "tc_index_steer", { rawOutput: "index steer tool done" });
        await new Promise((r) => setTimeout(r, 25));
        expect(turn1.steerPivotFired).toBe(true);
        expect(turn1.cancelled).toBe(true);
        expect(turn1.cancelReason).toBe("Steered by user");
        expect(interruptCalls).toEqual([]);
        expect(notifyCalls.length).toBeGreaterThanOrEqual(1);

        const turn2 = makeTurn();
        s.activeTurn = turn2;
        eventQueue.push({ type: "session.execution.interrupted", data: { sessionID: sid } });
        await new Promise((r) => setTimeout(r, 50));
        expect(brokerEvents).toEqual(["session.execution.interrupted"]);
        expect(turn2.cancelled).toBe(true);
        expect(turn2.cancelReason).toBe("Interrupted by user");
        expect(interruptCalls).toEqual([]);
        expect(notifyCalls.length).toBeGreaterThanOrEqual(2);
        });
      } finally {
        brokerSpy.mockRestore();
      }
    });
  });

  test("session.hook('prompt') admits idle prompts as ignored and mid-turn steers wait for a tool boundary without mutating input", async () => {
    await withTempDir("agy-prompt-hook-guard-", async (root) => {
      const storage = createReloadTestStorage();
      const interruptCalls: any[] = [];
      await withEventQueuePlugin({
        directory: root,
        storage,
        projectID: "proj_fork_test",
        sessionsById: {},
      }, async ({ bridge, eventQueue, sessionHooks, ctx }) => {
        ctx.session.interrupt = async (input: any) => {
          interruptCalls.push(input);
        };
        expect(bridge).toBeDefined();
        const promptHooks = sessionHooks.get("prompt") ?? [];
        expect(promptHooks).toHaveLength(1);
        const promptHook = promptHooks[0];
        const sid = "ses_prompt_hook_guard";
        const s = (bridge as any).getOrCreateSession(sid);

        const idleInput = { sessionID: sid, messageID: "M2", delivery: "steer", prompt: { text: "hello" } };
        const idleSnapshot = JSON.parse(JSON.stringify(idleInput));
        await promptHook(idleInput);
        expect(idleInput).toEqual(idleSnapshot);
        expect(s.ignoredInboxIds?.has("M2")).toBe(true);
        expect(s.pendingSteerInboxIds?.has("M2") ?? false).toBe(false);

        let resolveTurnPrompt: (value: any) => void = () => {};
        const turnPromptPromise = new Promise<any>((resolve) => {
          resolveTurnPrompt = resolve;
        });
        const turn = makeTestActiveTurn({ modelID: "gemini-4-neon", promptInFlight: true, promptPromise: turnPromptPromise }) as any;
        const promptHookNotifyCalls: string[] = [];
        s.proc = {
          isClosed: false,
          notifyCancel: () => {
            promptHookNotifyCalls.push("notifyCancel");
            resolveTurnPrompt({ stopReason: "cancelled" });
          },
        };
        s.acpSessionId = "acp_prompt_hook_guard";
        s.activeTurn = turn;

        eventQueue.push({
          type: "session.inbox.enqueued",
          data: { sessionID: sid, inboxID: "M2", item: { type: "user", delivery: "steer" } },
        });
        await new Promise((r) => setTimeout(r, 25));
        expect(interruptCalls).toHaveLength(0);
        expect(s.pendingSteerInboxIds?.has("M2") ?? false).toBe(false);

        const midInput = { sessionID: sid, messageID: "M3", delivery: "steer", prompt: { text: "steer now" } };
        const midSnapshot = JSON.parse(JSON.stringify(midInput));
        await promptHook(midInput);
        expect(midInput).toEqual(midSnapshot);
        await new Promise((r) => setTimeout(r, 25));
        expect(interruptCalls).toEqual([]);
        expect(promptHookNotifyCalls).toEqual([]);
        expect(turn.steerPivotFired).toBeUndefined();
        expect(turn.cancelled).toBeUndefined();
        expect(turn.cancelReason).toBeUndefined();
        expect(s.pendingSteerInboxIds?.has("M3")).toBe(true);
        expect(s.ignoredInboxIds?.has("M3") ?? false).toBe(false);
        completeSteerPivotTool(bridge!, s, "tc_prompt_hook_steer", { rawOutput: "prompt hook steer tool done" });
        await new Promise((r) => setTimeout(r, 25));
        expect(turn.steerPivotFired).toBe(true);
        expect(turn.cancelled).toBe(true);
        expect(turn.cancelReason).toBe("Steered by user");
        expect(promptHookNotifyCalls.length).toBeGreaterThanOrEqual(1);

        eventQueue.push({
          type: "session.inbox.enqueued",
          data: { sessionID: sid, inboxID: "M3", item: { type: "user", delivery: "steer" } },
        });
        await new Promise((r) => setTimeout(r, 25));
        expect(interruptCalls).toHaveLength(0);

        await promptHook({ sessionID: "ses_unknown_prompt", messageID: "MX", delivery: "steer" });
        await promptHook({ sessionID: sid, delivery: "steer" });
        await promptHook({ messageID: "MY", delivery: "steer" });
        await new Promise((r) => setTimeout(r, 10));
        expect(interruptCalls).toHaveLength(0);
        expect(s.pendingSteerInboxIds?.has("MX") ?? false).toBe(false);
        expect(s.ignoredInboxIds?.has("MX") ?? false).toBe(false);
      });
    });
  });
});

describe("Provider model limits and pricing lookup", () => {
  test("AgySessionBridge.getPricingProviderId maps auth methods to reference pricing providers", async () => {
    const prevEnvAuth = process.env.AGY_AUTH_METHOD;
    delete process.env.AGY_AUTH_METHOD;
    try {
      await withTempDir("agy-pricing-provider-", async (root) => {
        const storage = createReloadTestStorage();
        let activeConnection: any;
        let resolvedCredential: any;
        const ctx: any = makeBridgeContext({
          directory: root,
          projectID: "proj_pricing",
          storage,
          integration: {
            connection: {
              active: async () => activeConnection,
              resolve: async () => ({ credential: resolvedCredential }),
              status: async () => {},
            },
          },
          session: { get: async () => ({}) },
        });

        const bridge = new AgySessionBridge(ctx, root, DISABLED_BRIDGE_OPTIONS);
        try {
          expect(bridge.getPricingProviderId()).toBeUndefined();
          for (const testCase of [
            { connection: { id: "conn_key", label: "API Key" }, credential: { type: "key", key: "test-gemini-key" }, expected: "google" },
            { connection: { id: "conn_vertex", label: "Vertex AI" }, credential: { type: "external", methodID: "agent-platform" }, expected: "google-vertex", clearCache: true },
            { connection: { id: "conn_oauth_personal", label: "Personal" }, credential: { type: "external", methodID: "oauth-personal" }, expected: undefined, clearCache: true },
            { connection: { id: "conn_oauth_business", label: "Business" }, credential: { type: "external", methodID: "oauth-business" }, expected: undefined, clearCache: true, expectedMethod: "oauth-personal" },
            { connection: undefined, credential: undefined, expected: undefined },
          ] as Array<{ connection?: any; credential?: any; expected?: string; clearCache?: boolean; expectedMethod?: string }>) {
            activeConnection = testCase.connection;
            resolvedCredential = testCase.credential;
            if (testCase.clearCache) bridge.invalidateAuthCache();
            const auth = await bridge.resolveAuth();
            if (testCase.expectedMethod) expect(auth.method).toBe(testCase.expectedMethod);
            expect(bridge.getPricingProviderId()).toBe(testCase.expected);
          }
        } finally {
          await bridge.disposeAll({ allowHandover: false });
        }

        const optionVertexBridge = new AgySessionBridge(ctx, root, {
          ...DISABLED_BRIDGE_OPTIONS,
          authMethod: "agent-platform",
        });
        try {
          await optionVertexBridge.resolveAuth();
          expect(optionVertexBridge.getPricingProviderId()).toBe("google-vertex");
        } finally {
          await optionVertexBridge.disposeAll({ allowHandover: false });
        }
      });
    } finally {
      if (prevEnvAuth === undefined) delete process.env.AGY_AUTH_METHOD;
      else process.env.AGY_AUTH_METHOD = prevEnvAuth;
    }
  });

  test("provider.transform sets limit.output to 0, omits limit.input, and resolves google, google-vertex, and OAuth pricing", async () => {
    const prevEnvAuth = process.env.AGY_AUTH_METHOD;
    delete process.env.AGY_AUTH_METHOD;
    const googleProCost = [{ input: 1.25, output: 10, cache: { read: 0.31, write: 0 } }];
    const vertexProCost = [{ input: 1.5, output: 12, cache: { read: 0.375, write: 0 } }];
    const googleOnlyCost = [{ input: 0.5, output: 3, cache: { read: 0.1, write: 0 } }];

    const catalog = {
      version: 1,
      models: [
        {
          id: "gemini-2.5-pro",
          name: "Gemini 2.5 Pro",
          variants: [{ id: "high", acpModelId: "gemini-2.5-pro-high", thoughtLevel: "high" }],
          defaultAcpModelId: "gemini-2.5-pro",
          contextLimit: 200_000,
        },
        {
          id: "gemini-google-only",
          name: "Gemini Google Only",
          variants: [],
          defaultAcpModelId: "gemini-google-only",
        },
      ],
      probed: {},
      contextLimits: {},
    };
    const catalogByProvider: Record<string, { readonly models: Map<string, any> }> = {
      google: {
        models: new Map([
          ["gemini-2.5-pro", { family: "gemini-pro-google", cost: googleProCost }],
          ["gemini-google-only", { family: "gemini-special-family", cost: googleOnlyCost }],
        ]),
      },
      "google-vertex": {
        models: new Map([
          // Vertex omits `family` for gemini-2.5-pro to verify family falls back to `google`,
          // and omits `gemini-google-only` to verify Vertex does not borrow `google` pricing.
          ["gemini-2.5-pro", { cost: vertexProCost }],
        ]),
      },
    };
    const runTransformForAuth = (authCase: { readonly connection?: any; readonly credential?: any }): Promise<any[]> =>
      runTransformFixture({
        prefix: "agy-provider-transform-",
        catalog,
        projectID: "proj_transform",
        authCase,
        catalogByProvider,
      });

    try {
      // 1. gemini-api-key -> google pricing + limit: { context, output: 0 }
      const apiKeyModels = await runTransformForAuth({
        connection: { id: "conn_key", label: "Gemini API key" },
        credential: { type: "key", key: "test-gemini-key" },
      });
      const apiKeyPro = apiKeyModels.find((m) => m.id === "gemini-2.5-pro");
      const apiKeyOnly = apiKeyModels.find((m) => m.id === "gemini-google-only");
      expect(apiKeyPro.limit).toEqual({ context: 200_000, output: 0 });
      expect(Object.hasOwn(apiKeyPro.limit, "input")).toBe(false);
      expect(apiKeyPro.cost).toEqual(googleProCost);
      expect(apiKeyPro.family).toBe("gemini-pro-google");
      expect(apiKeyOnly.limit).toEqual({ context: 1_048_576, output: 0 });
      expect(Object.hasOwn(apiKeyOnly.limit, "input")).toBe(false);
      expect(apiKeyOnly.cost).toEqual(googleOnlyCost);
      expect(apiKeyOnly.family).toBe("gemini-special-family");
      expectValidModels(apiKeyModels);

      // 2. agent-platform -> google-vertex pricing + google family fallback (no google cost bleed)
      const vertexModels = await runTransformForAuth({
        connection: { id: "conn_vertex", label: "Vertex AI" },
        credential: { type: "external", methodID: "agent-platform" },
      });
      const vertexPro = vertexModels.find((m) => m.id === "gemini-2.5-pro");
      const vertexOnly = vertexModels.find((m) => m.id === "gemini-google-only");
      expect(vertexPro.limit).toEqual({ context: 200_000, output: 0 });
      expect(Object.hasOwn(vertexPro.limit, "input")).toBe(false);
      expect(vertexPro.cost).toEqual(vertexProCost);
      expect(vertexPro.family).toBe("gemini-pro-google");
      expect(vertexOnly.limit).toEqual({ context: 1_048_576, output: 0 });
      expect(vertexOnly.cost).toEqual([]);
      expect(vertexOnly.family).toBe("gemini-special-family");
      expectValidModels(vertexModels);

      // 3. OAuth personal / business / cached -> cost: [] with google family inference preserved
      for (const oauthCase of [
        {
          connection: { id: "conn_oauth_p", label: "Personal" },
          credential: { type: "external", methodID: "oauth-personal" },
        },
        {
          connection: { id: "conn_oauth_b", label: "Business" },
          credential: { type: "external", methodID: "oauth-business" },
        },
        {},
      ]) {
        const oauthModels = await runTransformForAuth(oauthCase);
        const oauthPro = oauthModels.find((m) => m.id === "gemini-2.5-pro");
        const oauthOnly = oauthModels.find((m) => m.id === "gemini-google-only");
        expect(oauthPro.limit).toEqual({ context: 200_000, output: 0 });
        expect(Object.hasOwn(oauthPro.limit, "input")).toBe(false);
        expect(oauthPro.cost).toEqual([]);
        expect(oauthPro.family).toBe("gemini-pro-google");
        expect(oauthOnly.cost).toEqual([]);
        expect(oauthOnly.family).toBe("gemini-special-family");
        for (const entry of oauthModels) {
          expect(() => Schema.decodeUnknownSync(Model.Info)(entry)).not.toThrow();
        }
      }
    } finally {
      if (prevEnvAuth === undefined) delete process.env.AGY_AUTH_METHOD;
      else process.env.AGY_AUTH_METHOD = prevEnvAuth;
    }
  });

  test("provider.transform populates time.released, Vertex @default catalog lookup, and variant effort settings", async () => {
    const prevEnvAuth = process.env.AGY_AUTH_METHOD;
    delete process.env.AGY_AUTH_METHOD;
    const vertexExactCost = [{ input: 1.5, output: 12, cache: { read: 0.375, write: 0 } }];
    const vertexDefaultCost = [{ input: 3, output: 15, cache: { read: 0.3, write: 3.75 } }];
    const googleDefaultOnlyCost = [{ input: 9, output: 9, cache: { read: 0, write: 0 } }];

    const catalog = {
      version: 1,
      models: [
        {
          id: "gemini-2.5-pro",
          name: "Gemini 2.5 Pro",
          variants: [
            { id: "low", acpModelId: "gemini-2.5-pro-low", thoughtLevel: "low" },
            { id: "high", acpModelId: "gemini-2.5-pro-high", thoughtLevel: " high " },
            { id: "custom-no-effort", acpModelId: "gemini-2.5-pro-custom" },
            { id: "blank-effort", acpModelId: "gemini-2.5-pro-blank", thoughtLevel: "   " },
          ],
          defaultAcpModelId: "gemini-2.5-pro",
          contextLimit: 200_000,
        },
        {
          id: "claude-sonnet-4-5",
          name: "Claude Sonnet 4.5",
          variants: [{ id: "xhigh", acpModelId: "claude-sonnet-4-5-xhigh", thoughtLevel: "xhigh" }],
          defaultAcpModelId: "claude-sonnet-4-5",
        },
        {
          id: "gemini-vertex-fallback-date",
          name: "Gemini Vertex Fallback Date",
          variants: [],
          defaultAcpModelId: "gemini-vertex-fallback-date",
        },
        {
          id: "gemini-uncataloged",
          name: "Gemini Uncataloged",
          variants: [],
          defaultAcpModelId: "gemini-uncataloged",
        },
        {
          id: "gemini-2.5-flash",
          name: "Gemini 2.5 Flash",
          variants: [
            { id: "low", acpModelId: "gemini-2.5-flash-low", thoughtLevel: "low" },
            { id: "high", acpModelId: "gemini-2.5-flash-high", thoughtLevel: "high" },
          ],
          defaultAcpModelId: "gemini-2.5-flash-high",
        },
      ],
      probed: {},
      contextLimits: {},
    };
    const runTransform = (
      authCase: { readonly connection?: any; readonly credential?: any },
      catalogByProvider: Record<string, { readonly models: unknown }>,
    ): Promise<any[]> =>
      runTransformFixture({
        prefix: "agy-catalog-metadata-",
        catalog,
        projectID: "proj_catalog_meta",
        authCase,
        catalogByProvider,
      });

    const catalogsWithMaps = {
      google: {
        models: new Map<string, any>([
          ["gemini-2.5-pro", { family: "gemini-pro-google", time: { released: 1_742_860_800_000 }, cost: vertexExactCost }],
          // Deliberately keyed with @default under `google` to verify @default fallback is Vertex-only.
          ["claude-sonnet-4-5@default", { family: "should-not-match-google", time: { released: 1_760_000_000_000 }, cost: googleDefaultOnlyCost }],
          ["gemini-vertex-fallback-date", { family: "gemini-fallback", time: { released: 1_745_000_000_000 } }],
          ["gemini-uncataloged", { time: { released: Number.NaN } }],
        ]),
      },
      "google-vertex": {
        models: new Map<string, any>([
          // Exact match takes precedence over @default when both exist.
          ["gemini-2.5-pro", { time: { released: 1_743_000_000_000 }, cost: vertexExactCost }],
          ["gemini-2.5-pro@default", { time: { released: 1_700_000_000_000 }, cost: vertexDefaultCost }],
          // Only @default exists on google-vertex.
          ["claude-sonnet-4-5@default", { family: "claude-sonnet", time: { released: 1_759_104_000_000 }, cost: vertexDefaultCost }],
          // Zero released timestamp in Vertex should fall back to google reference released timestamp.
          ["gemini-vertex-fallback-date", { time: { released: 0 }, cost: vertexExactCost }],
        ]),
      },
    };

    try {
      // 1. agent-platform (google-vertex): exact > @default, @default resolves cost/family/released, fallback to google released on 0
      const vertexModels = await runTransform(
        {
          connection: { id: "conn_vertex_meta", label: "Vertex AI" },
          credential: { type: "external", methodID: "agent-platform" },
        },
        catalogsWithMaps,
      );
      const vertexPro = vertexModels.find((m) => m.id === "gemini-2.5-pro");
      const vertexClaude = vertexModels.find((m) => m.id === "claude-sonnet-4-5");
      const vertexFallbackDate = vertexModels.find((m) => m.id === "gemini-vertex-fallback-date");
      const vertexUncataloged = vertexModels.find((m) => m.id === "gemini-uncataloged");
      const vertexFlash = vertexModels.find((m) => m.id === "gemini-2.5-flash");

      expect(vertexPro.time).toEqual({ released: 1_743_000_000_000 });
      expect(vertexPro.cost).toEqual(vertexExactCost);
      expect(vertexPro.settings.compaction).toBeUndefined();
      expect(vertexPro.variants).toEqual([
        { id: "low", settings: { effort: "low" } },
        { id: "high", settings: { effort: "high" } },
        { id: "custom-no-effort" },
        { id: "blank-effort" },
      ]);
      expect(Object.hasOwn(vertexPro.variants[2], "settings")).toBe(false);
      expect(Object.hasOwn(vertexPro.variants[3], "settings")).toBe(false);

      expect(vertexClaude.cost).toEqual(vertexDefaultCost);
      expect(vertexClaude.family).toBe("claude-sonnet");
      expect(vertexClaude.time).toEqual({ released: 1_759_104_000_000 });
      expect(vertexClaude.variants).toEqual([{ id: "xhigh", settings: { effort: "xhigh" } }]);

      expect(vertexFlash.experimental).toEqual({ defaultVariant: "high" });
      expect(vertexPro.experimental).toBeUndefined();
      expect(Object.hasOwn(vertexPro, "experimental")).toBe(false);
      expect(vertexClaude.experimental).toBeUndefined();
      expect(Object.hasOwn(vertexClaude, "experimental")).toBe(false);

      expect(vertexFallbackDate.time).toEqual({ released: 1_745_000_000_000 });
      expect(vertexFallbackDate.cost).toEqual(vertexExactCost);
      expect(vertexUncataloged.time).toEqual({ released: 0 });
      expectValidModels(vertexModels);

      // 2. agent-platform with plain-object catalog records also supports @default lookup
      const vertexRecordModels = await runTransform(
        {
          connection: { id: "conn_vertex_record", label: "Vertex AI" },
          credential: { type: "external", methodID: "agent-platform" },
        },
        {
          google: { models: {} },
          "google-vertex": {
            models: {
              "claude-sonnet-4-5@default": {
                family: "claude-sonnet-record",
                time: { released: 1_759_104_000_000 },
                cost: vertexDefaultCost,
              },
            },
          },
        },
      );
      const recordClaude = vertexRecordModels.find((m) => m.id === "claude-sonnet-4-5");
      expect(recordClaude.cost).toEqual(vertexDefaultCost);
      expect(recordClaude.family).toBe("claude-sonnet-record");
      expect(recordClaude.time).toEqual({ released: 1_759_104_000_000 });

      // 3. gemini-api-key (google): uses google time.released and does NOT use @default suffix fallback
      const googleModels = await runTransform(
        {
          connection: { id: "conn_google_meta", label: "Gemini API key" },
          credential: { type: "key", key: "test-gemini-key" },
        },
        catalogsWithMaps,
      );
      const googlePro = googleModels.find((m) => m.id === "gemini-2.5-pro");
      const googleClaude = googleModels.find((m) => m.id === "claude-sonnet-4-5");
      const googleFlash = googleModels.find((m) => m.id === "gemini-2.5-flash");
      expect(googleFlash.experimental).toEqual({ defaultVariant: "high" });
      expect(googlePro.experimental).toBeUndefined();
      expect(Object.hasOwn(googlePro, "experimental")).toBe(false);
      expect(googlePro.time).toEqual({ released: 1_742_860_800_000 });
      expect(googleClaude.cost).toEqual([]);
      expect(googleClaude.family).toBe("claude-sonnet-4-5");
      expect(googleClaude.time).toEqual({ released: 0 });
      expectValidModels(googleModels);

      // 4. OAuth personal: inherits google reference time.released while keeping cost: [] and no @default lookup
      const oauthModels = await runTransform(
        {
          connection: { id: "conn_oauth_meta", label: "Personal" },
          credential: { type: "external", methodID: "oauth-personal" },
        },
        catalogsWithMaps,
      );
      const oauthPro = oauthModels.find((m) => m.id === "gemini-2.5-pro");
      const oauthClaude = oauthModels.find((m) => m.id === "claude-sonnet-4-5");
      expect(oauthPro.time).toEqual({ released: 1_742_860_800_000 });
      expect(oauthPro.cost).toEqual([]);
      expect(oauthClaude.time).toEqual({ released: 0 });
      expect(oauthClaude.cost).toEqual([]);
      expectValidModels(oauthModels);
    } finally {
      if (prevEnvAuth === undefined) delete process.env.AGY_AUTH_METHOD;
      else process.env.AGY_AUTH_METHOD = prevEnvAuth;
    }
  });
});

function makeFakeTurn(
  modelID: string,
  captured: { text: string; rawFinish?: string; unifiedFinish?: string; error?: unknown },
): any {
  const turn = makeTestActiveTurn({ modelID });
  installFakeTurnController(turn, {
    onEnqueue(part) {
      if (part?.type === "text-delta" && typeof part.delta === "string") captured.text += part.delta;
      if (part?.type === "error") captured.error = part.error;
      if (part?.type === "finish") {
        captured.rawFinish = part.finishReason?.raw;
        captured.unifiedFinish = part.finishReason?.unified;
      }
    },
  });
  return turn;
}

describe("quota error classification and bucket cooldown policy", () => {
  test("enforces 60s minimum floor for short burst and unavailable errors and surfaces model/API-key guidance", async () => {
    await withBridge("agy-quota-floor-", (root) => createReloadTestBridge({
      directory: root,
      storage: createReloadTestStorage(),
      session: { get: async () => ({}) },
    }), async (bridge) => {
        const session = (bridge as any).getOrCreateSession("ses_floor");

        // Short burst retry (15s) must still observe the 60s minimum floor.
        const burstCaptured = { text: "", rawFinish: undefined as string | undefined, unifiedFinish: undefined as string | undefined, error: undefined as unknown };
        const burstTurn = makeFakeTurn("gemini-4-hydrogen-low", burstCaptured);
        session.activeTurn = burstTurn;
        const beforeBurst = Date.now();
        (bridge as any).handleUpstreamApiError(
          session,
          burstTurn,
          "RESOURCE_EXHAUSTED (code 429): Too many requests per minute. Please retry in 15s.",
          undefined,
          undefined,
          "gemini-4-hydrogen-low",
          true,
        );
        const burstCooldown = (bridge as any).cooldownForModel("gemini-4-hydrogen-low");
        expect(burstCooldown?.kind).toBe("burst");
        expect(burstCooldown?.retrySeconds).toBe(15);
        expect(burstCooldown.until - beforeBurst).toBeGreaterThanOrEqual(COOLDOWN_MIN_MS - 250);
        expect(burstCooldown.until - beforeBurst).toBeLessThanOrEqual(COOLDOWN_MIN_MS + 2_000);
        expect(burstCaptured.text).toBe("");
        expect(burstCaptured.unifiedFinish).toBe("error");
        expect(burstCaptured.rawFinish).toBe("quota_cooldown");
        expect(APICallError.isInstance(burstCaptured.error)).toBe(true);
        const burstErr = burstCaptured.error as APICallError;
        expect(burstErr.statusCode).toBe(429);
        expect(burstErr.isRetryable).toBe(false);
        expect(Number(burstErr.responseHeaders?.["retry-after"])).toBeGreaterThanOrEqual(59);
        expect(burstErr.message).toContain("Wait 60s before retrying");
        expect(burstErr.message).toContain("15s");

        // Unavailable / zero-quota model stays at 60s floor and suggests switching model or API key.
        (bridge as any).cooldownsByBucket.clear();
        const unavailCaptured = { text: "", rawFinish: undefined as string | undefined, unifiedFinish: undefined as string | undefined, error: undefined as unknown };
        const unavailTurn = makeFakeTurn("claude-sonnet-4-6", unavailCaptured);
        session.activeTurn = unavailTurn;
        const beforeUnavail = Date.now();
        (bridge as any).handleUpstreamApiError(
          session,
          unavailTurn,
          "RESOURCE_EXHAUSTED (code 429): Quota exceeded for metric generate_content_free_tier_requests, limit: 0. Retry in 5h.",
          undefined,
          undefined,
          "claude-sonnet-4-6",
          false,
        );
        const unavailCooldown = (bridge as any).cooldownForModel("claude-sonnet-4-6");
        expect(unavailCooldown?.kind).toBe("unavailable");
        expect(unavailCooldown.until - beforeUnavail).toBeGreaterThanOrEqual(COOLDOWN_MIN_MS - 250);
        expect(unavailCooldown.until - beforeUnavail).toBeLessThanOrEqual(COOLDOWN_MIN_MS + 2_000);
        expect(unavailCaptured.text).toBe("");
        expect(unavailCaptured.unifiedFinish).toBe("error");
        expect(unavailCaptured.rawFinish).toBe("quota_cooldown");
        expect(APICallError.isInstance(unavailCaptured.error)).toBe(true);
        const unavailErr = unavailCaptured.error as APICallError;
        expect(unavailErr.statusCode).toBe(429);
        expect(unavailErr.isRetryable).toBe(false);
        expect(unavailErr.responseBody).toContain("insufficient_quota");
        expect(unavailErr.message).toContain("model is unavailable or out of quota");
        expect(unavailErr.message).toContain("/connect");

        const blocked = await runModelStream(bridge, "claude-sonnet-4-6", "ses_floor", "hi");
        expect(blocked.text).toBe("");
        expect(blocked.unifiedFinish).toBe("error");
        expect(blocked.rawFinish).toBe("circuit_open");
        expect(APICallError.isInstance(blocked.error)).toBe(true);
        const blockedErr = blocked.error as APICallError;
        expect(blockedErr.statusCode).toBe(429);
        expect(blockedErr.isRetryable).toBe(false);
        expect(Number(blockedErr.responseHeaders?.["retry-after"])).toBeGreaterThanOrEqual(1);
        expect(blockedErr.message).toContain("model is unavailable or out of quota");
        expect(blockedErr.message).toContain("/connect");
    });
  });

  test("extends allowance bucket cooldown to parsed reset duration, caps at 24h, leaves sibling buckets usable, and formats status", async () => {
    let activeMethod: "oauth-personal" | "agent-platform" = "oauth-personal";
    const procSpawns: string[] = [];
    await withBridge("agy-quota-extend-", (root) => new AgySessionBridge(
      makeBridgeContext({
        directory: root,
        projectID: "proj_quota",
        integration: {
          connection: {
            active: async () => ({ id: `conn_${activeMethod}`, label: activeMethod }),
            resolve: async () => ({ credential: { type: "external", methodID: activeMethod } }),
            status: async () => {},
          },
        },
        session: { get: async ({ sessionID }: any) => ({ id: sessionID, location: { directory: root } }) },
      }) as unknown as Loose,
      root,
      {
        ...DISABLED_BRIDGE_OPTIONS,
        createProc: (options: any): any => {
          procSpawns.push(options?.env?.OPENCODE_SESSION_ID ?? "unknown");
          const handlers = { onUpdate: options?.onUpdate, onExit: options?.onExit };
          return makeFakeAcpProc({
            newSession: async () => ({ sessionId: "acp-sib-1", models: { currentModelId: "claude-sonnet-4-6" } }),
            prompt: async () => {
              handlers.onUpdate?.("acp-sib-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "sibling ok" } });
              return { stopReason: "end_turn" };
            },
            rebindHandlers: (next: any) => Object.assign(handlers, next)
          });
        },
      },
    ), async (bridge) => {
        await bridge.resolveAuth();
        const session = (bridge as any).getOrCreateSession("ses_ext");
        const captured = { text: "", rawFinish: undefined as string | undefined, unifiedFinish: undefined as string | undefined, error: undefined as unknown };
        const turn = makeFakeTurn("gemini-4-hydrogen-low", captured);
        session.activeTurn = turn;

        const before = Date.now();
        (bridge as any).handleUpstreamApiError(
          session,
          turn,
          "5-hour usage limit reached. Please retry in 5h18m24s.",
          undefined,
          undefined,
          "gemini-4-hydrogen-low",
          true,
        );

        const geminiCooldown = (bridge as any).cooldownForModel("gemini-4-hydrogen-low");
        expect(geminiCooldown?.bucket).toBe("gemini");
        expect(geminiCooldown?.kind).toBe("allowance");
        expect(geminiCooldown?.retrySeconds).toBe(19_104);
        expect(geminiCooldown.until - before).toBeGreaterThanOrEqual(19_104_000 - 2_000);
        expect(geminiCooldown.until - before).toBeLessThanOrEqual(19_104_000 + 2_000);
        expect(captured.text).toBe("");
        expect(captured.unifiedFinish).toBe("error");
        expect(captured.rawFinish).toBe("quota_cooldown");
        expect(APICallError.isInstance(captured.error)).toBe(true);
        const capAllowanceErr = captured.error as APICallError;
        expect(capAllowanceErr.statusCode).toBe(429);
        expect(capAllowanceErr.isRetryable).toBe(false);
        expect(Number(capAllowanceErr.responseHeaders?.["retry-after"])).toBeGreaterThanOrEqual(19_100);
        expect(capAllowanceErr.message).toContain("Wait 5h 18m");

        // Status surfaces human-readable remaining duration and kind.
        expect(bridge.getStatusMarkdown("ses_ext")).toContain("Cooldown (`Gemini`, allowance): 5h 18m remaining");
        expect(bridge.getStatusSummary("ses_ext")).toContain("Cooldown [Gemini allowance]: 5h 18m remaining");

        // Covered gemini model is blocked by circuit_open with human-readable duration.
        const blocked = await runModelStream(bridge, "gemini-4-neon", "ses_ext", "blocked?");
        expect(blocked.text).toBe("");
        expect(blocked.unifiedFinish).toBe("error");
        expect(blocked.rawFinish).toBe("circuit_open");
        expect(APICallError.isInstance(blocked.error)).toBe(true);
        const blockedExtErr = blocked.error as APICallError;
        expect(blockedExtErr.statusCode).toBe(429);
        expect(blockedExtErr.isRetryable).toBe(false);
        expect(Number(blockedExtErr.responseHeaders?.["retry-after"])).toBeGreaterThanOrEqual(19_000);
        expect(blockedExtErr.message).toContain("5h 18m left");

        // Sibling claude-gpt bucket remains usable without tripping circuit_open.
        expect((bridge as any).cooldownForModel("claude-sonnet-4-6")).toBeUndefined();
        const sibling = await runModelStream(bridge, "claude-sonnet-4-6", "ses_sib", "sibling works");
        expect(sibling.error).toBeUndefined();
        expect(sibling.unifiedFinish).toBe("stop");
        expect(sibling.rawFinish).toBe("end_turn");
        expect(sibling.text).toContain("sibling ok");
        expect(procSpawns).toHaveLength(1);

        // Huge/malformed reset window is capped at 24h (COOLDOWN_MAX_MS).
        (bridge as any).cooldownsByBucket.clear();
        const capCaptured = { text: "", rawFinish: undefined as string | undefined, unifiedFinish: undefined as string | undefined, error: undefined as unknown };
        const capTurn = makeFakeTurn("gemini-4-hydrogen-low", capCaptured);
        session.activeTurn = capTurn;
        const beforeCap = Date.now();
        (bridge as any).handleUpstreamApiError(
          session,
          capTurn,
          "Individual quota reached. Quota resets in 999h.",
          undefined,
          undefined,
          "gemini-4-hydrogen-low",
          false,
        );
        const cappedCooldown = (bridge as any).cooldownForModel("gemini-4-hydrogen-low");
        expect(cappedCooldown.until - beforeCap).toBeGreaterThanOrEqual(COOLDOWN_MAX_MS - 2_000);
        expect(cappedCooldown.until - beforeCap).toBeLessThanOrEqual(COOLDOWN_MAX_MS + 2_000);
        expect(APICallError.isInstance(capCaptured.error)).toBe(true);
        expect((capCaptured.error as APICallError).message).toContain("Wait 1d");

        const cappedBlocked = await runModelStream(bridge, "gemini-4-hydrogen-low", "ses_ext", "still capped?");
        expect(cappedBlocked.text).toBe("");
        expect(cappedBlocked.unifiedFinish).toBe("error");
        expect(cappedBlocked.rawFinish).toBe("circuit_open");
        expect(APICallError.isInstance(cappedBlocked.error)).toBe(true);
        const cappedBlockedErr = cappedBlocked.error as APICallError;
        expect(cappedBlockedErr.statusCode).toBe(429);
        expect(cappedBlockedErr.isRetryable).toBe(false);
        expect(cappedBlockedErr.message).toContain("1d left");
        expect(cappedBlockedErr.message).toContain("quota resets in");

        // Switching credentials to a new auth identity clears bucket cooldowns.
        activeMethod = "agent-platform";
        await bridge.handleCredentialChanged("agy-client");
        expect((bridge as any).cooldownForModel("gemini-4-hydrogen-low")).toBeUndefined();

        // Global 403 / PERMISSION_DENIED stays at 60s even when text mentions a longer duration.
        const globalCaptured = { text: "", rawFinish: undefined as string | undefined, unifiedFinish: undefined as string | undefined, error: undefined as unknown };
        const globalTurn = makeFakeTurn("gemini-4-hydrogen-low", globalCaptured);
        session.activeTurn = globalTurn;
        const beforeGlobal = Date.now();
        (bridge as any).handleUpstreamApiError(
          session,
          globalTurn,
          "PERMISSION_DENIED (code 403): access denied; retry in 5h.",
          undefined,
          undefined,
          "gemini-4-hydrogen-low",
          false,
        );
        const globalCooldown = (bridge as any).cooldownForModel("claude-sonnet-4-6");
        expect(globalCooldown?.bucket).toBe("global");
        expect(globalCooldown.until - beforeGlobal).toBeGreaterThanOrEqual(COOLDOWN_MIN_MS - 250);
        expect(globalCooldown.until - beforeGlobal).toBeLessThanOrEqual(COOLDOWN_MIN_MS + 2_000);
        expect(globalCaptured.text).toBe("");
        expect(globalCaptured.unifiedFinish).toBe("error");
        expect(globalCaptured.rawFinish).toBe("api_error_halted");
        expect(APICallError.isInstance(globalCaptured.error)).toBe(true);
        const globalErr = globalCaptured.error as APICallError;
        expect(globalErr.statusCode).toBe(403);
        expect(globalErr.isRetryable).toBe(false);
        expect(Number(globalErr.responseHeaders?.["retry-after"])).toBeGreaterThanOrEqual(59);
    });
  });
});


describe("catalog and health probe", () => {
  const sampleSessionModels = (id: string, name: string) => ({
    models: {
      currentModelId: `${id}-medium`,
      availableModels: [
        { modelId: `${id}-low`, name },
        { modelId: `${id}-medium`, name },
      ],
    },
    configOptions: [
      { id: "model", currentValue: id, options: [{ value: id, name }] },
      {
        id: "thought_level",
        currentValue: "medium",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
        ],
      },
    ],
  });

  function makeProbeHarness(options?: {
    readonly directory?: string;
    readonly hasConnection?: boolean;
    readonly authMethod?: "oauth-personal" | "oauth-business" | "agent-platform" | "key";
    readonly bridgeAuthMethod?: string;
    readonly apiKey?: string;
    readonly binaryPath?: string | null;
    readonly binaryError?: string | null;
    readonly storedCatalog?: unknown;
    readonly storedCooldowns?: unknown;
    readonly probeRunner?: (input: any) => Promise<any>;
    readonly createProc?: (opts: any) => any;
  }) {
    const directory = options?.directory ?? process.cwd();
    const storage = createReloadTestStorage();
    if (options?.storedCatalog !== undefined) void storage.set("opencode-agy-client:catalog:v1", options.storedCatalog);
    if (options?.storedCooldowns !== undefined) void storage.set("opencode-agy-client:cooldowns:v1", options.storedCooldowns);
    const publishedStatuses: Array<{ readonly connection: any; readonly status: any }> = [];
    let reloadCount = 0;
    let hasConnection = options?.hasConnection ?? true;
    let authMethod = options?.authMethod ?? "oauth-personal";
    let apiKey = options?.apiKey ?? "AIzaSy-test-secret-key-1234567890";
    let connId = `conn_${authMethod}`;
    let connType: string | undefined;

    const ctx: any = {
      location: { directory, project: { id: "proj_probe" } },
      storage,
      provider: {
        reload: async () => {
          reloadCount += 1;
        },
      },
      integration: {
        connection: {
          active: async () =>
            hasConnection ? { id: connId, ...(connType ? { type: connType } : {}), label: authMethod } : undefined,
          resolve: async () =>
            authMethod === "key"
              ? { credential: { type: "key", key: apiKey } }
              : { credential: { type: "external", methodID: authMethod } },
          status: async (input: any) => {
            publishedStatuses.push({ connection: input.connection, status: input.status });
          },
        },
      },
      session: { get: async () => ({}) },
    };

    const bridge = new AgySessionBridge(ctx, directory, {
      ...DISABLED_BRIDGE_OPTIONS,
      ...(options?.bridgeAuthMethod !== undefined ? { authMethod: options.bridgeAuthMethod } : {}),
      resolveBinaryDiagnostic: () => ({
        path: options?.binaryPath === undefined ? "/mock/bin/agy" : options.binaryPath,
        error: options?.binaryError ?? null,
      }),
      ...(options?.probeRunner ? { probeRunner: options.probeRunner } : {}),
      ...(options?.createProc ? { createProc: options.createProc } : {}),
    });

    return {
      bridge,
      storage,
      publishedStatuses,
      getReloadCount: () => reloadCount,
      setConnection: (next: {
        readonly active?: boolean;
        readonly authMethod?: "oauth-personal" | "oauth-business" | "agent-platform" | "key";
        readonly apiKey?: string;
        readonly id?: string;
        readonly type?: string;
      }) => {
        if (next.active !== undefined) hasConnection = next.active;
        if (next.authMethod !== undefined) authMethod = next.authMethod;
        if (next.apiKey !== undefined) apiKey = next.apiKey;
        if (next.type !== undefined) connType = next.type;
        connId = next.id ?? `conn_${authMethod}`;
        bridge.invalidateAuthCache();
      },
    };
  }

  test("triggers one-shot startup probe on empty catalog and skips when temp dir, missing binary, or no active connection", async () => {
    let probeCalls = 0;
    const h = makeProbeHarness({
      probeRunner: async () => {
        probeCalls += 1;
        return {
          agentVersion: "1.6.0",
          ...sampleSessionModels("gemini-4-discovered", "Gemini 4 Discovered"),
        };
      },
    });
    try {
      await h.bridge.hydrateCatalog();
      await h.bridge.resolveAuth();
      expect(h.bridge.hasHydratedCatalog()).toBe(false);
      expect(h.bridge.canStartEmptyCatalogProbe()).toBe(true);

      const outcome = await h.bridge.maybeStartEmptyCatalogProbe();
      expect(outcome).toEqual({ status: "ok" });
      expect(probeCalls).toBe(1);
      expect(h.bridge.hasHydratedCatalog()).toBe(true);
      expect(h.bridge.getAgyVersion()).toBe("1.6.0");
      expect(h.bridge.getModels().some((m) => m.id === "gemini-4-discovered")).toBe(true);
      expect(h.getReloadCount()).toBe(1);

      const persisted = await h.storage.get("opencode-agy-client:catalog:v1");
      expect(Array.isArray(persisted?.models)).toBe(true);
      expect(persisted.models.some((m: any) => m.id === "gemini-4-discovered")).toBe(true);
      expect(h.publishedStatuses[h.publishedStatuses.length - 1]?.status).toBeUndefined();

      // Once hydrated, non-forced startup probe skips.
      expect(h.bridge.canStartEmptyCatalogProbe()).toBe(false);
      expect(await h.bridge.maybeStartEmptyCatalogProbe()).toEqual({ status: "skipped", reason: "catalog-hydrated" });
      expect(probeCalls).toBe(1);
    } finally {
      await h.bridge.disposeAll({ allowHandover: false });
    }

    // Skipped in temp directories.
    await withTempDir("agy-probe-tmp-", async (tmpDir) => {
      let tmpCalls = 0;
      const tmpHarness = makeProbeHarness({
        directory: tmpDir,
        probeRunner: async () => {
          tmpCalls += 1;
          return sampleSessionModels("gemini-tmp", "Gemini Tmp");
        },
      });
      try {
        await tmpHarness.bridge.hydrateCatalog();
        await tmpHarness.bridge.resolveAuth();
        expect(tmpHarness.bridge.canStartEmptyCatalogProbe()).toBe(false);
        expect(await tmpHarness.bridge.maybeStartEmptyCatalogProbe()).toEqual({ status: "skipped", reason: "temp-directory" });
        expect(tmpCalls).toBe(0);
      } finally {
        await tmpHarness.bridge.disposeAll({ allowHandover: false });
      }
    });

    // Skipped when binary is missing.
    let missingBinCalls = 0;
    const missingBin = makeProbeHarness({
      binaryPath: null,
      probeRunner: async () => {
        missingBinCalls += 1;
        return sampleSessionModels("gemini-missing", "Gemini Missing");
      },
    });
    try {
      await missingBin.bridge.hydrateCatalog();
      await missingBin.bridge.resolveAuth();
      expect(missingBin.bridge.canStartEmptyCatalogProbe()).toBe(false);
      expect(await missingBin.bridge.maybeStartEmptyCatalogProbe()).toEqual({ status: "skipped", reason: "binary-missing" });
      expect(await missingBin.bridge.probeCatalogAndHealth({ force: true })).toEqual({ status: "skipped", reason: "binary-missing" });
      expect(missingBinCalls).toBe(0);
    } finally {
      await missingBin.bridge.disposeAll({ allowHandover: false });
    }

    // Skipped when no active connection exists.
    let noConnCalls = 0;
    const noConn = makeProbeHarness({
      hasConnection: false,
      probeRunner: async () => {
        noConnCalls += 1;
        return sampleSessionModels("gemini-noconn", "Gemini NoConn");
      },
    });
    try {
      await noConn.bridge.hydrateCatalog();
      await noConn.bridge.resolveAuth();
      expect(noConn.bridge.canStartEmptyCatalogProbe()).toBe(false);
      expect(await noConn.bridge.maybeStartEmptyCatalogProbe()).toEqual({ status: "skipped", reason: "no-active-connection" });
      expect(noConnCalls).toBe(0);
    } finally {
      await noConn.bridge.disposeAll({ allowHandover: false });
    }
  });

  const storedCatalog = (id: string, name: string, updatedAt?: number) => ({
    version: 1,
    models: [{ id, name, family: id, defaultAcpModelId: id, variants: [] }],
    probed: {},
    contextLimits: {},
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  });

  const withProbeHarness = async (
    options: Parameters<typeof makeProbeHarness>[0],
    fn: (h: ReturnType<typeof makeProbeHarness>) => Promise<void> | void,
  ): Promise<void> => {
    const h = makeProbeHarness(options);
    try {
      await fn(h);
    } finally {
      await h.bridge.disposeAll({ allowHandover: false });
    }
  };

  test("explicit fallback authMethod enables empty catalog probe without an active connection", async () => {
    let probeCalls = 0;
    const probedMethods: Array<string | undefined> = [];
    await withProbeHarness({
      hasConnection: false,
      bridgeAuthMethod: "oauth-personal",
      probeRunner: async (input) => {
        probeCalls += 1;
        probedMethods.push(input.auth.method);
        return sampleSessionModels("gemini-fallback", "Gemini Fallback");
      },
    }, async (h) => {
      await h.bridge.hydrateCatalog();
      const auth = await h.bridge.resolveAuth();
      expect(auth.source).toBe("option");
      expect(auth.method).toBe("oauth-personal");
      expect(h.bridge.hasHydratedCatalog()).toBe(false);
      expect(h.bridge.canStartEmptyCatalogProbe()).toBe(true);

      const outcome = await h.bridge.maybeStartEmptyCatalogProbe();
      expect(outcome).toEqual({ status: "ok" });
      expect(probeCalls).toBe(1);
      expect(probedMethods).toEqual(["oauth-personal"]);
      expect(h.bridge.hasHydratedCatalog()).toBe(true);
      expect(h.bridge.getModels().some((m) => m.id === "gemini-fallback")).toBe(true);

      await h.bridge.handleCredentialChanged("agy-client");
      await h.bridge.waitForCatalogProbe();
      expect(probeCalls).toBe(2);
      expect(probedMethods).toEqual(["oauth-personal", "oauth-personal"]);
      expect(h.bridge.getModels().some((m) => m.id === "gemini-fallback")).toBe(true);
    });
  });

  test("skips startup probe when catalog was already hydrated from storage", async () => {
    let probeCalls = 0;
    await withProbeHarness({
      storedCatalog: storedCatalog("gemini-cached", "Gemini Cached", Date.now()),
      probeRunner: async () => {
        probeCalls += 1;
        return sampleSessionModels("gemini-fresh", "Gemini Fresh");
      },
    }, async (h) => {
      await h.bridge.hydrateCatalog();
      await h.bridge.resolveAuth();
      expect(h.bridge.hasHydratedCatalog()).toBe(true);
      expect(h.bridge.canStartEmptyCatalogProbe()).toBe(false);
      expect(await h.bridge.maybeStartEmptyCatalogProbe()).toEqual({ status: "skipped", reason: "catalog-hydrated" });
      expect(await h.bridge.probeCatalogAndHealth()).toEqual({ status: "skipped", reason: "catalog-hydrated" });
      expect(probeCalls).toBe(0);
    });
  });

  test("probes legacy stored catalog without updatedAt and persists updatedAt", async () => {
    let probeCalls = 0;
    await withProbeHarness({
      storedCatalog: storedCatalog("gemini-cached", "Gemini Cached"),
      probeRunner: async () => {
        probeCalls += 1;
        return sampleSessionModels("gemini-fresh", "Gemini Fresh");
      },
    }, async (h) => {
      await h.bridge.hydrateCatalog();
      await h.bridge.resolveAuth();
      expect(h.bridge.hasHydratedCatalog()).toBe(true);
      expect(h.bridge.isCatalogStale()).toBe(true);
      expect(h.bridge.canStartEmptyCatalogProbe()).toBe(true);

      const outcome = await h.bridge.maybeStartEmptyCatalogProbe();
      expect(outcome.status).toBe("ok");
      expect(probeCalls).toBe(1);

      expect(h.bridge.getModels().some((m) => m.id === "gemini-fresh")).toBe(true);
      const stored = await h.storage.get("opencode-agy-client:catalog:v1") as Record<string, unknown>;
      expect(typeof stored?.updatedAt).toBe("number");
      expect((stored.updatedAt as number) > 0).toBe(true);

      expect(h.bridge.isCatalogStale()).toBe(false);
      expect(h.bridge.canStartEmptyCatalogProbe()).toBe(false);
      expect(await h.bridge.maybeStartEmptyCatalogProbe()).toEqual({ status: "skipped", reason: "catalog-hydrated" });
      expect(probeCalls).toBe(1);
    });
  });

  test("probes stale stored catalog for new models and refreshes updatedAt even when models are unchanged", async () => {
    const staleTimestamp = Date.now() - CATALOG_REFRESH_TTL_MS - 1_000;
    const runStale = async (freshId: string, freshName: string, unchanged: boolean) => {
      let probeCalls = 0;
      await withProbeHarness({
        storedCatalog: storedCatalog("gemini-cached", "Gemini Cached", staleTimestamp),
        probeRunner: async () => {
          probeCalls += 1;
          return sampleSessionModels(freshId, freshName);
        },
      }, async (h) => {
        await h.bridge.hydrateCatalog();
        await h.bridge.resolveAuth();
        expect(h.bridge.isCatalogStale()).toBe(true);
        const outcome = await h.bridge.maybeStartEmptyCatalogProbe();
        expect(outcome.status).toBe("ok");
        expect(probeCalls).toBe(1);

        if (!unchanged) expect(h.bridge.getModels().some((m) => m.id === freshId)).toBe(true);
        const stored = await h.storage.get("opencode-agy-client:catalog:v1") as Record<string, unknown>;
        expect(typeof stored?.updatedAt).toBe("number");
        expect(stored.updatedAt as number).toBeGreaterThan(staleTimestamp);
        if (unchanged) {
          expect(await h.bridge.maybeStartEmptyCatalogProbe()).toEqual({ status: "skipped", reason: "catalog-hydrated" });
          expect(probeCalls).toBe(1);
        }
      });
    };
    await runStale("gemini-helium", "Gemini Helium", false);
    await runStale("gemini-cached", "Gemini Cached", true);
  });

  test("/agy-refresh and AgyRpc.reset invalidate auth cache, reset the session, and force a background catalog probe", async () => {
    const commands = new Map<string, (input: any) => Promise<void>>();
    let rpcHandlers: Record<string, (input: any, rpcCtx: any) => Promise<any>> | undefined;
    const emittedEvents: Array<{ name: string; payload: unknown }> = [];
    const storage = createReloadTestStorage();

    const ctx: any = {
      location: { directory: process.cwd(), project: { id: "proj_refresh_rpc" } },
      storage,
      options: { quotaBridge: { enabled: false }, codeMode: { enabled: false }, skills: false, worktrees: false },
      command: {
        transform: async (fn: any) => {
          await fn({
            add: (cmd: any) => {
              if (cmd && typeof cmd === "object" && typeof cmd.name === "string") commands.set(cmd.name, cmd.execute ?? cmd.handler ?? cmd.run);
            },
          });
          return { dispose: async () => {} };
        },
      },
      rpc: {
        register: async (_def: any, handlers: any) => {
          rpcHandlers = handlers;
          return {
            events: {
              emit: async (name: string, payload: unknown) => {
                emittedEvents.push({ name, payload });
              },
            },
            dispose: async () => {},
          };
        },
      },
      provider: {
        transform: async () => ({ dispose: async () => {} }),
        reload: async () => {},
      },
      aisdk: { hook: async () => ({ dispose: async () => {} }) },
      model: { default: async () => ({ data: { providerID: "agy-client", modelID: "gemini-4-neon" } }) },
      session: {
        hook: async () => ({ dispose: async () => {} }),
        get: async () => ({}),
        synthetic: async () => {},
        prompt: async () => {},
        message: { create: async () => {} },
      },
    };

    const probeCalls: Array<{ readonly force?: boolean } | undefined> = [];
    const resetCalls: Array<{ readonly sessionID: string; readonly reason?: string }> = [];
    let invalidateCalls = 0;

    const hydrateSpy = spyOn(AgySessionBridge.prototype, "hydrateCatalog").mockImplementation(async () => {});
    const probeSpy = spyOn(AgySessionBridge.prototype, "probeCatalogAndHealth").mockImplementation(async (opts?: { readonly force?: boolean }) => {
      probeCalls.push(opts);
      return { status: "skipped", reason: "stubbed" };
    });
    const maybeProbeSpy = spyOn(AgySessionBridge.prototype, "maybeStartEmptyCatalogProbe").mockImplementation(async () => ({ status: "skipped", reason: "stubbed" }));
    const invalidateSpy = spyOn(AgySessionBridge.prototype, "invalidateAuthCache").mockImplementation(() => {
      invalidateCalls += 1;
    });
    const resetSpy = spyOn(AgySessionBridge.prototype, "resetSession").mockImplementation(async (sessionID: string, opts?: { readonly reason?: string }) => {
      resetCalls.push({ sessionID, reason: opts?.reason });
    });

    let dispose: (() => Promise<void>) | undefined;
    try {
      dispose = (await plugin.setup(withPluginServices(ctx))) as () => Promise<void>;
      expect(Array.from(commands.keys()).sort()).toEqual(["agy-quota", "agy-refresh", "agy-status"]);
      const refreshHandler = commands.get("agy-refresh");
      expect(refreshHandler).toBeDefined();
      expect(rpcHandlers?.reset).toBeDefined();

      probeCalls.length = 0;
      resetCalls.length = 0;
      invalidateCalls = 0;

      await refreshHandler!({ sessionID: "ses_cmd_1" });
      expect(invalidateCalls).toBe(1);
      expect(resetCalls).toEqual([{ sessionID: "ses_cmd_1", reason: "Refreshed by /agy-refresh" }]);
      expect(probeCalls).toEqual([{ force: true }]);

      probeCalls.length = 0;
      resetCalls.length = 0;
      invalidateCalls = 0;

      const rpcResult = await rpcHandlers!.reset({ sessionID: "ses_rpc_1" }, {});
      expect(rpcResult).toEqual({ reset: true, sessionID: "ses_rpc_1" });
      expect(invalidateCalls).toBe(1);
      expect(resetCalls).toEqual([{ sessionID: "ses_rpc_1", reason: "RPC reset" }]);
      expect(probeCalls).toEqual([{ force: true }]);
      expect(emittedEvents).toContainEqual({ name: "session_reset", payload: { sessionID: "ses_rpc_1" } });
    } finally {
      await dispose?.();
      hydrateSpy.mockRestore();
      probeSpy.mockRestore();
      maybeProbeSpy.mockRestore();
      invalidateSpy.mockRestore();
      resetSpy.mockRestore();
    }
  });

  test("triggers forced catalog and health probe on credential.switched for agy-client", async () => {
    const probedMethods: Array<string | undefined> = [];
    await withProbeHarness({
      storedCatalog: storedCatalog("gemini-old", "Gemini Old"),
      probeRunner: async (input) => {
        probedMethods.push(input.auth.method);
        return sampleSessionModels("gemini-business", "Gemini Business");
      },
    }, async (h) => {
      await h.bridge.hydrateCatalog();
      await h.bridge.resolveAuth();
      expect(h.bridge.hasHydratedCatalog()).toBe(true);

      // Credential events for other integrations are ignored.
      expect(await h.bridge.handleCredentialChanged("anthropic")).toBe(false);
      await h.bridge.waitForCatalogProbe();
      expect(probedMethods).toEqual([]);

      // Explicit /connect switch for agy-client probes even though catalog was already hydrated.
      h.setConnection({ authMethod: "agent-platform" });
      expect(await h.bridge.handleCredentialChanged("agy-client")).toBe(true);
      await h.bridge.waitForCatalogProbe();
      expect(probedMethods).toEqual(["agent-platform"]);
      expect(h.bridge.getModels().some((m) => m.id === "gemini-business")).toBe(true);
      expect(h.publishedStatuses[h.publishedStatuses.length - 1]?.status).toBeUndefined();

      // Disconnecting (no active connection) does not probe.
      h.setConnection({ active: false });
      await h.bridge.handleCredentialChanged("agy-client");
      await h.bridge.waitForCatalogProbe();
      expect(probedMethods).toEqual(["agent-platform"]);
    });
  });

  test("normalizes legacy oauth-business connection methodID to oauth-personal for auth and probes", async () => {
    const seenMethods: Array<string | undefined> = [];
    await withProbeHarness({
      authMethod: "oauth-business",
      probeRunner: async (input) => {
        seenMethods.push(input.auth.method);
        return sampleSessionModels("gemini-legacy-oauth", "Gemini Legacy OAuth");
      },
    }, async (h) => {
      const auth = await h.bridge.resolveAuth();
      expect(auth.method).toBe("oauth-personal");
      expect(await h.bridge.probeCatalogAndHealth({ force: true })).toEqual({ status: "ok" });
      expect(seenMethods).toEqual(["oauth-personal"]);
      expect(h.bridge.getModels().some((m) => m.id === "gemini-legacy-oauth")).toBe(true);
    });
  });

  test("coalesces concurrent probe calls so probes never overlap", async () => {
    let probeCalls = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    await withProbeHarness({
      probeRunner: async () => {
        probeCalls += 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await firstGate;
          return sampleSessionModels("gemini-coalesced", "Gemini Coalesced");
        } finally {
          inFlight -= 1;
        }
      },
    }, async (h) => {
      await h.bridge.resolveAuth();
      const p1 = h.bridge.probeCatalogAndHealth({ force: true });
      const p2 = h.bridge.probeCatalogAndHealth({ force: true });
      const p3 = h.bridge.probeCatalogAndHealth();
      expect(p1).toBe(p2);
      expect(p2).toBe(p3);
      releaseFirst();
      const results = await Promise.all([p1, p2, p3]);
      expect(results).toEqual([{ status: "ok" }, { status: "ok" }, { status: "ok" }]);
      expect(probeCalls).toBe(1);
      expect(maxInFlight).toBe(1);
    });
  });

  test("aborts stale in-flight probe on credential switch and runs replacement probe sequentially", async () => {
    const startedMethods: Array<string | undefined> = [];
    let inFlight = 0;
    let maxInFlight = 0;
    let firstAborted = false;
    let notifyFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      notifyFirstStarted = resolve;
    });

    await withProbeHarness({
      authMethod: "oauth-personal",
      probeRunner: async (input) => {
        startedMethods.push(input.auth.method);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          if (input.auth.method === "oauth-personal") {
            notifyFirstStarted();
            await new Promise<void>((resolve) => {
              if (input.signal.aborted) {
                firstAborted = true;
                resolve();
                return;
              }
              input.signal.addEventListener(
                "abort",
                () => {
                  firstAborted = true;
                  resolve();
                },
                { once: true },
              );
            });
            return undefined;
          }
          return sampleSessionModels("gemini-switched-seq", "Gemini Switched Seq");
        } finally {
          inFlight -= 1;
        }
      },
    }, async (h) => {
      await h.bridge.resolveAuth();
      const firstProbe = h.bridge.probeCatalogAndHealth({ force: true });
      await firstStarted;

      h.setConnection({ authMethod: "agent-platform" });
      await h.bridge.handleCredentialChanged("agy-client");
      const firstOutcome = await firstProbe;
      await h.bridge.waitForCatalogProbe();

      expect(firstAborted).toBe(true);
      expect(firstOutcome).toEqual({ status: "skipped", reason: "aborted" });
      expect(startedMethods).toEqual(["oauth-personal", "agent-platform"]);
      expect(maxInFlight).toBe(1);
      expect(h.bridge.getModels().some((m) => m.id === "gemini-switched-seq")).toBe(true);
    });
  });

  test("applies a connection's cached catalog immediately on switch before the refresh probe finishes", async () => {
    let personalProbes = 0;
    let notifyRefreshStarted!: () => void;
    const refreshStarted = new Promise<void>((resolve) => {
      notifyRefreshStarted = resolve;
    });
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });

    await withProbeHarness({
      authMethod: "oauth-personal",
      probeRunner: async (input) => {
        if (input.auth.method === "agent-platform") return sampleSessionModels("gemini-business", "Gemini Business");
        personalProbes += 1;
        if (personalProbes > 1) {
          notifyRefreshStarted();
          await refreshGate;
        }
        return sampleSessionModels("gemini-personal", "Gemini Personal");
      },
    }, async (h) => {
      await h.bridge.resolveAuth();
      expect(await h.bridge.probeCatalogAndHealth({ force: true })).toEqual({ status: "ok" });
      await h.bridge.waitForCatalogProbe();
      expect(h.bridge.getModels().some((m) => m.id === "gemini-personal")).toBe(true);

      h.setConnection({ authMethod: "agent-platform" });
      await h.bridge.handleCredentialChanged("agy-client");
      await h.bridge.waitForCatalogProbe();
      expect(h.bridge.getModels().some((m) => m.id === "gemini-business")).toBe(true);
      const reloadsBeforeSwitchBack = h.getReloadCount();

      h.setConnection({ authMethod: "oauth-personal" });
      const switchingBack = h.bridge.handleCredentialChanged("agy-client");
      await refreshStarted;

      // The cached catalog and the new source connection apply while the refresh probe is still running.
      expect((h.bridge.getSourceConnection() as any)?.id).toBe("conn_oauth-personal");
      expect(h.bridge.getModels().some((m) => m.id === "gemini-personal")).toBe(true);
      expect(h.bridge.getModels().some((m) => m.id === "gemini-business")).toBe(false);
      expect(h.getReloadCount()).toBe(reloadsBeforeSwitchBack + 1);
      expect(await switchingBack).toBe(true);

      releaseRefresh();
      await h.bridge.waitForCatalogProbe();
      expect(h.bridge.getModels().some((m) => m.id === "gemini-personal")).toBe(true);
    });
  });

  test("drops a stale catalog probe result when the active connection changes mid-flight", async () => {
    let probeCalls = 0;
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    let releaseStale!: () => void;
    const staleGate = new Promise<void>((resolve) => {
      releaseStale = resolve;
    });

    await withProbeHarness({
      authMethod: "oauth-personal",
      probeRunner: async () => {
        probeCalls += 1;
        if (probeCalls === 1) {
          notifyStarted();
          await staleGate;
          return sampleSessionModels("gemini-stale", "Gemini Stale");
        }
        return sampleSessionModels("gemini-fresh", "Gemini Fresh");
      },
    }, async (h) => {
      // Two distinct connection records resolve the same auth identity, so only the connection key changes.
      h.setConnection({ id: "conn_shared", type: "personal" });
      await h.bridge.resolveAuth();
      const staleProbe = h.bridge.probeCatalogAndHealth({ force: true });
      await started;

      h.setConnection({ id: "conn_shared", type: "business" });
      await h.bridge.resolveAuth();
      releaseStale();

      expect(await staleProbe).toEqual({ status: "skipped", reason: "connection-changed" });
      await h.bridge.waitForCatalogProbe();
      expect(probeCalls).toBe(2);
      expect(h.bridge.getModels().some((m) => m.id === "gemini-stale")).toBe(false);
      expect(h.bridge.getModels().some((m) => m.id === "gemini-fresh")).toBe(true);
      expect(h.getReloadCount()).toBe(1);
    });
  });

  test("does not reload the provider when a probe returns an identical catalog for the same connection", async () => {
    await withProbeHarness({
      probeRunner: async () => sampleSessionModels("gemini-same", "Gemini Same"),
    }, async (h) => {
      await h.bridge.resolveAuth();
      expect(await h.bridge.probeCatalogAndHealth({ force: true })).toEqual({ status: "ok" });
      await h.bridge.waitForCatalogProbe();
      expect(h.getReloadCount()).toBe(1);
      expect(await h.bridge.reloadIfChanged()).toBe(false);
      expect(h.getReloadCount()).toBe(1);

      expect(await h.bridge.probeCatalogAndHealth({ force: true })).toEqual({ status: "ok" });
      await h.bridge.waitForCatalogProbe();
      expect(h.bridge.getModels().some((m) => m.id === "gemini-same")).toBe(true);
      expect(h.getReloadCount()).toBe(1);
    });
  });

  test("skips the queued replacement probe while a global cooldown or ToS latch is active", async () => {
    const runGuardedReprobe = async (trip: (bridge: AgySessionBridge) => void) => {
      let probeCalls = 0;
      let notifyStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        notifyStarted = resolve;
      });
      let releaseStale!: () => void;
      const staleGate = new Promise<void>((resolve) => {
        releaseStale = resolve;
      });
      await withProbeHarness({
        probeRunner: async () => {
          probeCalls += 1;
          if (probeCalls === 1) {
            notifyStarted();
            await staleGate;
            return sampleSessionModels("gemini-blocked-stale", "Gemini Blocked Stale");
          }
          return sampleSessionModels("gemini-blocked-fresh", "Gemini Blocked Fresh");
        },
      }, async (h) => {
        h.setConnection({ id: "conn_guard", type: "personal" });
        await h.bridge.resolveAuth();
        const staleProbe = h.bridge.probeCatalogAndHealth({ force: true });
        await started;
        h.setConnection({ id: "conn_guard", type: "business" });
        await h.bridge.resolveAuth();
        trip(h.bridge);
        releaseStale();
        expect(await staleProbe).toEqual({ status: "skipped", reason: "connection-changed" });
        await h.bridge.waitForCatalogProbe();
        expect(probeCalls).toBe(1);
        expect(h.bridge.getModels().some((m) => m.id === "gemini-blocked-stale")).toBe(false);
        expect(h.bridge.getModels().some((m) => m.id === "gemini-blocked-fresh")).toBe(false);
      });
    };

    await runGuardedReprobe((bridge) => {
      bridge.recordUsageFailure("RESOURCE_EXHAUSTED (code 429): RetryDelay: 60s");
      expect(bridge.getGlobalBlockState().kind).not.toBe("none");
    });
    await runGuardedReprobe((bridge) => {
      bridge.recordUsageFailure("Antigravity is disabled in this account for violation of Terms of Service.");
      expect(bridge.getTosDisabledState()?.reason).toContain("Terms of Service");
    });
  });

  test("skips probing when a global cooldown or ToS disable latch is active", async () => {
    let cooldownProbeCalls = 0;
    await withProbeHarness({
      storedCooldowns: {
        global: { until: Date.now() + 50_000, reason: "RESOURCE_EXHAUSTED (429)" },
      },
      probeRunner: async () => {
        cooldownProbeCalls += 1;
        return sampleSessionModels("gemini-blocked", "Gemini Blocked");
      },
    }, async (cooldownHarness) => {
      await cooldownHarness.bridge.resolveAuth();
      const outcome = await cooldownHarness.bridge.probeCatalogAndHealth({ force: true });
      expect(outcome.status).toBe("skipped");
      expect(outcome.reason).toContain("cooldown is active");
      expect(cooldownProbeCalls).toBe(0);
    });

    let tosProbeCalls = 0;
    await withProbeHarness({
      probeRunner: async () => {
        tosProbeCalls += 1;
        throw new Error("Antigravity is disabled in this account for violation of Terms of Service.");
      },
    }, async (tosHarness) => {
      const auth = await tosHarness.bridge.resolveAuth();
      const first = await tosHarness.bridge.probeCatalogAndHealth({ force: true });
      expect(first.status).toBe("error");
      expect(tosProbeCalls).toBe(1);
      expect(await tosHarness.bridge.checkGlobalBlockReason(auth.identity)).toContain("Terms of Service");

      const latestStatus = tosHarness.publishedStatuses[tosHarness.publishedStatuses.length - 1];
      expect(latestStatus?.status?.status).toBe("needs_auth");
      expect(latestStatus?.status?.url).toBe("https://antigravity.google/terms");

      // Expire the 60s cooldown bucket so only the ToS latch remains; probe still skips!
      (tosHarness.bridge as any).cooldownsByBucket.clear();
      const second = await tosHarness.bridge.probeCatalogAndHealth({ force: true });
      expect(second.status).toBe("skipped");
      expect(second.reason).toContain("Terms of Service");
      expect(tosProbeCalls).toBe(1);
    });
  });

  test("does not publish needs_auth on transient startup or session-start quota 429 errors", async () => {
    await withProbeHarness({
      probeRunner: async () => {
        throw new Error("RESOURCE_EXHAUSTED (code 429): Quota exceeded for metric requests");
      },
    }, async (h) => {
      await h.bridge.resolveAuth();
      const outcome = await h.bridge.probeCatalogAndHealth({ force: true });
      expect(outcome.status).toBe("error");
      expect(outcome.reason).toContain("RESOURCE_EXHAUSTED");
      expect(h.publishedStatuses.some((entry) => entry?.status?.status === "needs_auth")).toBe(false);
    });

    await withProbeHarness({
      createProc: () => makeFakeAcpProc({
        newSession: async () => {
          throw new Error("RESOURCE_EXHAUSTED (code 429): Too many requests");
        },
      }),
    }, async (h) => {
      await h.bridge.resolveAuth();
      const internal = h.bridge as unknown as Loose;
      let caught: unknown;
      try {
        await internal.ensureAcpSession(internal.getOrCreateSession("ses_quota_start"), "gemini-4-neon");
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain("RESOURCE_EXHAUSTED");
      expect(h.bridge.getModelBlockReason("gemini-4-neon")).toContain("rate-limit cooldown is active");
      expect(h.publishedStatuses.some((entry) => entry?.status?.status === "needs_auth")).toBe(false);
    });
  });

  test("publishes scrubbed needs_auth status on probe auth failure without retrying", async () => {
    let probeCalls = 0;
    const secretKey = "AIzaSy-super-secret-probe-key-999999";
    await withProbeHarness({
      authMethod: "key",
      apiKey: secretKey,
      probeRunner: async () => {
        probeCalls += 1;
        throw new Error(`Invalid GEMINI_API_KEY (${secretKey}) (ACP code -32000)`);
      },
    }, async (h) => {
      await h.bridge.resolveAuth();
      const outcome = await h.bridge.probeCatalogAndHealth({ force: true });
      expect(outcome.status).toBe("error");
      expect(probeCalls).toBe(1);

      const latest = h.publishedStatuses[h.publishedStatuses.length - 1];
      expect(latest?.status?.status).toBe("needs_auth");
      expect(latest?.status?.url).toBe("https://aistudio.google.com/apikey");
      expect(latest?.status?.message).toContain("GEMINI_API_KEY");
      expect(latest?.status?.message).not.toContain(secretKey);
    });
  });

  test("default probe runner spawns temp AcpProcess without MCP servers or prompts and aborts cleanly on disposeAll", async () => {
    const events: string[] = [];
    let receivedMcpServers: unknown;
    let promptCalled = false;

    await withProbeHarness({
      createProc: (opts) => {
        receivedMcpServers = opts.mcpServers;
        events.push("spawn");
        const proc: any = {
          isClosed: false,
          agentVersion: "1.6.2",
          initialize: async () => {
            events.push("initialize");
            return { agentInfo: { version: "1.6.2" } };
          },
          authenticateIfConfigured: async (method?: string) => {
            events.push(`auth:${method ?? "none"}`);
            return Boolean(method);
          },
          withAuthRetry: async <T>(fn: () => Promise<T>) => fn(),
          newSession: async () => {
            events.push("session/new");
            return {
              sessionId: "acp_probe_1",
              ...sampleSessionModels("gemini-default-runner", "Gemini Default Runner"),
            };
          },
          prompt: async () => {
            promptCalled = true;
            throw new Error("prompt must never be called during probe");
          },
          supportsCloseSession: () => true,
          closeSession: async (sid: string) => {
            events.push(`session/close:${sid}`);
            proc.isClosed = true;
          },
          dispose: async (graceMs = 1500) => {
            proc.isClosed = true;
            events.push(`dispose:${graceMs}`);
          },
        };
        return proc;
      },
    }, async (h) => {
      await h.bridge.resolveAuth();
      const outcome = await h.bridge.probeCatalogAndHealth({ force: true });
      expect(outcome).toEqual({ status: "ok" });
      expect(receivedMcpServers).toEqual([]);
      expect(promptCalled).toBe(false);
      expect(events).toEqual(["spawn", "initialize", "auth:oauth-personal", "session/new", "session/close:acp_probe_1", "dispose:1500"]);
      expect(h.bridge.getModels().some((m) => m.id === "gemini-default-runner")).toBe(true);
    });

    // In-flight probe is aborted and disposed cleanly during disposeAll().
    let abortDisposeGrace: number | undefined;
    let releaseInit!: () => void;
    const initStarted = new Promise<void>((resolve) => {
      releaseInit = resolve;
    });
    const abortHarness = makeProbeHarness({
      createProc: () => {
        let rejectInit!: (err: Error) => void;
        const proc: any = {
          isClosed: false,
          initialize: () => {
            releaseInit();
            return new Promise((_resolve, reject) => {
              rejectInit = reject;
            });
          },
          supportsCloseSession: () => true,
          closeSession: async () => {},
          dispose: async (graceMs = 1500) => {
            if (abortDisposeGrace === undefined) abortDisposeGrace = graceMs;
            proc.isClosed = true;
            rejectInit?.(new Error("AcpProcess halted immediately"));
          },
        };
        return proc;
      },
    });
    await abortHarness.bridge.resolveAuth();
    const inFlightProbe = abortHarness.bridge.probeCatalogAndHealth({ force: true });
    await initStarted;
    await abortHarness.bridge.disposeAll({ allowHandover: false });
    const abortedOutcome = await inFlightProbe;
    expect(abortedOutcome).toEqual({ status: "skipped", reason: "disposed" });
    expect(abortDisposeGrace).toBe(0);
    expect(abortHarness.publishedStatuses).toEqual([]);
  });
});

const userMsg = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
const headersFor = (sessionID: string) => ({ "x-opencode-request-kind": "primary", "x-opencode-session-id": sessionID });
const promptText = (blocks: any[]) =>
  blocks.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("\n");
const RESTART_PROMPT =
  "The server restarted while you were working. Continue from where you left off without repeating completed work.";

const makeBatchProc = (sentPrompts: any[][], extra: Record<string, any> = {}): any =>
  makeStubAcpProc({
    prompt: async (_acpId: string, blocks: any[]) => {
      sentPrompts.push(blocks);
      return { stopReason: "end_turn" };
    },
    ...extra,
  });

const makeFakeBroker = (options: Parameters<typeof makeFakeSubagentBroker>[0] = {}): any => {
  const broker = makeFakeSubagentBroker(options);
  return {
    ownsChildSession: broker.ownsChildSession,
    hasOtherActiveRuns: broker.hasOtherActiveRuns,
    countOtherActiveRuns: broker.countOtherActiveRuns,
    consumeSettledChildIds: broker.consumeSettledChildIds,
    cancelledNoticeSuppressionReason: broker.cancelledNoticeSuppressionReason,
    revokeSession: broker.revokeSession,
    ...options.extra,
  };
};

const installFakeAcp = (
  bridge: AgySessionBridge,
  sentPrompts: any[][],
  options: {
    acpSessionId?: string;
    sessionState?: any;
    history?: Record<string, any>;
    proc?: any;
    onEnsure?: (s: any) => void;
    prompt?: (s: any, blocks: any[]) => Promise<any> | any;
  } = {},
) => {
  let currentSession: any;
  const proc = options.proc ?? makeBatchProc(sentPrompts, options.prompt ? {
    prompt: async (_acpId: string, blocks: any[]) => {
      sentPrompts.push(blocks);
      return await options.prompt!(currentSession, blocks);
    },
  } : {});
  const acpSessionId = options.acpSessionId ?? "acp-fake-1";
  (bridge as Loose).ensureAcpSession = async (s: any, modelId: string) => {
    currentSession = s;
    options.onEnsure?.(s);
    s.proc = proc;
    s.acpSessionId = acpSessionId;
    s.lastModelId = modelId;
    const sessionState = typeof options.sessionState === "function" ? options.sessionState() : options.sessionState ?? "live";
    return { proc, acpSessionId, sessionState };
  };
  (bridge as Loose).inspectExternalHistory = async () =>
    options.history ?? { hasExternalHistory: false, trailingExternalAssistantCount: 0, contextList: [] };
  return proc;
};

const withReloadBridge = async (
  projectID: string,
  fn: (bridge: AgySessionBridge, directory: string) => Promise<void> | void,
  options: {
    storage?: ReloadTestStorage;
    ctx?: Record<string, any>;
    opts?: Record<string, any>;
  } = {},
): Promise<void> => {
  const directory = process.cwd();
  const bridge = new AgySessionBridge(
    { location: { directory, project: { id: projectID } }, storage: options.storage ?? createReloadTestStorage(), ...options.ctx } as Loose,
    directory,
    { disableHandover: true, codeMode: { enabled: false }, skills: false, worktrees: false, ...options.opts },
  );
  try {
    await fn(bridge, directory);
  } finally {
    await bridge.disposeAll({ allowHandover: false });
  }
};

describe("TUI options and sidebar formatting", () => {




  test("AgySessionBridge emits structured state_changed on cooldown/ToS trip and credential.switched clear", async () => {
    const emitted: Array<{ kind: string; untilMs?: number; message?: string }> = [];
    let activeConn: any = { id: "conn_1", label: "Google login", method: "oauth-personal" };
    await withReloadBridge("proj_state_changed", async (bridge) => {
      await bridge.resolveAuth();
      expect(await bridge.checkGlobalBlockState()).toEqual({ kind: "none" });

      // Trip global cooldown
      (bridge as any).tripCircuitBreaker("PERMISSION_DENIED upstream error", "global");
      const cooldownState = await bridge.checkGlobalBlockState();
      expect(cooldownState.kind).toBe("cooldown");
      expect(typeof cooldownState.untilMs).toBe("number");
      expect(cooldownState.untilMs!).toBeGreaterThan(Date.now());
      expect(emitted.at(-1)?.kind).toBe("cooldown");
      expect(emitted.at(-1)?.untilMs).toBe(cooldownState.untilMs);

      // Latch ToS disabled -> transitions to tos_disabled
      (bridge as any).latchTosDisabled(
        bridge.getLastAuthIdentity(),
        "Antigravity is disabled in this account for violation of Terms of Service",
      );
      const tosState = await bridge.checkGlobalBlockState();
      expect(tosState.kind).toBe("tos_disabled");
      expect(tosState.message).toContain("Terms of Service");
      expect(emitted.at(-1)?.kind).toBe("tos_disabled");

      // Switching credentials clears ToS latch and global cooldown, emitting { kind: "none" }
      activeConn = { id: "conn_2", label: "Gemini API key", method: "key" };
      await bridge.handleCredentialChanged("agy-client");
      expect(await bridge.checkGlobalBlockState()).toEqual({ kind: "none" });
      expect(emitted.at(-1)).toEqual({ kind: "none" });
    }, {
      ctx: {
        provider: { reload: async () => {} },
        integration: {
          connection: {
            active: async () => activeConn,
            resolve: async () => activeConn.method === "key"
              ? { credential: { type: "key", key: "fixture-api-key-123456" } }
              : { credential: { type: "external", methodID: activeConn.method } },
            status: async () => {},
          },
        },
        session: { get: async () => ({}) },
      },
      opts: {
        resolveBinaryDiagnostic: () => ({ path: null, error: null }),
        onBlockStateChanged: (state: any) => emitted.push(state),
      },
    });
  });

  test("plugin RPC status returns markdown and block, and quota returns structured quota_failed when blocked", async () => {
    await withTempDir("agy-rpc-state-", async (root) => {
      const storage = createReloadTestStorage();
      const untilMs = Date.now() + 120_000;
      storage.data.set("opencode-agy-client:cooldowns:v1", {
        global: { until: untilMs, reason: "PERMISSION_DENIED test" },
      });
      let registeredHandlers: Record<string, any> | undefined;
      const rpcEvents: Array<{ name: string; data: any }> = [];
      await withEventQueuePlugin({
        directory: root,
        storage,
        projectID: "proj_rpc_state",
        ctx: {
          rpc: {
            register: async (_def: any, handlers: Record<string, any>) => {
              registeredHandlers = handlers;
              return {
                events: {
                  emit: async (name: string, data: any) => {
                    rpcEvents.push({ name, data });
                  },
                },
                dispose: async () => {},
              };
            },
          },
        },
      }, async ({ eventQueue }) => {
        expect(registeredHandlers).toBeDefined();

        const statusRes = await registeredHandlers!.status({});
        expect(typeof statusRes.summary).toBe("string");
        expect(typeof statusRes.markdown).toBe("string");
        expect(statusRes.markdown).toContain("Antigravity");
        expect(statusRes.block?.kind).toBe("cooldown");
        expect(statusRes.block?.untilMs).toBe(untilMs);

        const errorCalls: Array<{ type: string; message: string; data: any }> = [];
        const quotaErr = await registeredHandlers!.quota(
          {},
          {
            error: (type: string, message: string, data: any) => {
              const payload = { type, message, data };
              errorCalls.push(payload);
              return payload;
            },
          },
        );
        expect(errorCalls).toHaveLength(1);
        expect(quotaErr.type).toBe("quota_failed");
        expect(quotaErr.data.kind).toBe("cooldown");
        expect(quotaErr.data.untilMs).toBe(untilMs);
        expect(typeof quotaErr.data.message).toBe("string");

        // credential.switched clears persisted cooldown and emits state_changed { kind: "none" }
        eventQueue.push({ type: "credential.switched", data: { integrationID: "agy-client" } });
        for (let i = 0; i < 40 && !rpcEvents.some((e) => e.name === "state_changed"); i += 1) {
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(rpcEvents).toContainEqual({ name: "state_changed", data: { kind: "none" } });
        const clearedStatus = await registeredHandlers!.status({});
        expect(clearedStatus.block).toEqual({ kind: "none" });
        eventQueue.close();
      });
    });
  });
});


describe("typed APICallError emission for hard upstream failures", () => {

  test("doStream emits typed APICallError on prompt overflow failure and doGenerate throws APICallError on circuit_open", async () => {
    await withTempDir("agy-api-call-err-", async (root) => {
      const storage = createReloadTestStorage();
      const ctx: any = {
        location: { directory: root, project: { id: "proj_err" } },
        storage,
        permission: { assert: async () => {} },
        provider: { reload: async () => {} },
        session: { get: async ({ sessionID }: any) => ({ id: sessionID, location: { directory: root } }) },
      };
      const bridge = new AgySessionBridge(ctx, root, {
        disableHandover: true,
        codeMode: { enabled: false },
        skills: false,
        worktrees: false,
        createProc: (options: any): any => {
          const handlers = { onUpdate: options?.onUpdate, onExit: options?.onExit };
          return makeFakeAcpProc({
            newSession: async () => ({ sessionId: "acp-err-1", models: { currentModelId: "gemini-4-neon" } }),
            prompt: async () => {
              throw new Error("prompt is too long: input token count 2000000 exceeds the maximum context window");
            },
            rebindHandlers: (next: any) => Object.assign(handlers, next)
          });
        },
      });
      try {
        const model = bridge.createLanguageModel("gemini-4-neon");
        const streamRes = await model.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "huge prompt" }] }],
          headers: { "x-opencode-session-id": "ses_overflow", "x-opencode-request-kind": "primary" },
        } as any);
        const drained = await drainStream(streamRes.stream);
        expect(drained.text).toBe("");
        expect(drained.unifiedFinish).toBe("error");
        expect(drained.rawFinish).toBe("error");
        expect(APICallError.isInstance(drained.error)).toBe(true);
        const overflowErr = drained.error as APICallError;
        expect(overflowErr.statusCode).toBe(400);
        expect(overflowErr.isRetryable).toBe(false);
        expect(overflowErr.responseBody).toContain("context_length_exceeded");

        // Trip a cooldown and verify doGenerate throws the typed APICallError with retry-after.
        (bridge as any).tripCircuitBreaker("5-hour usage limit reached. Please retry in 2h.", "gemini", {
          kind: "allowance",
          retrySeconds: 7200,
        });
        let caught: unknown;
        try {
          await model.doGenerate({
            prompt: [{ role: "user", content: [{ type: "text", text: "blocked generate" }] }],
            headers: { "x-opencode-session-id": "ses_overflow", "x-opencode-request-kind": "primary" },
          } as any);
        } catch (err) {
          caught = err;
        }
        expect(APICallError.isInstance(caught)).toBe(true);
        const genErr = caught as APICallError;
        expect(genErr.statusCode).toBe(429);
        expect(genErr.isRetryable).toBe(false);
        expect(Number(genErr.responseHeaders?.["retry-after"])).toBeGreaterThanOrEqual(7100);
      } finally {
        await bridge.disposeAll({ allowHandover: false });
      }
    });
  });

  test("plugin retry hook keeps { retry: false } even for typed APICallError failures", async () => {
    await withTempDir("agy-retry-hook-", async (root) => {
      const storage = createReloadTestStorage();
      await withEventQueuePlugin({
        directory: root,
        storage,
        projectID: "proj_retry",
      }, async ({ sessionHooks }) => {
        const retryHook = sessionHooks.get("retry")?.[0];
        expect(typeof retryHook).toBe("function");
        const retryInput: any = {
          error: createAcpApiCallError({ message: "429 rate limited", statusCode: 429, retryAfterSeconds: 60 }),
          decision: { retry: true },
        };
        retryHook!(retryInput);
        expect(retryInput.decision).toEqual({ retry: false });
      });
    });
  });
});

describe("Code Mode MCP lifecycle, transforms, and LocalConfig options", () => {
  test("registers one persistent mcp, websearch, and tool transform, tracks later host re-applies, and disposes each once", async () => {
    await withTempDir("agy-transforms-", async (root) => {
      const storage = createReloadTestStorage();
      let mcpTransformCalls = 0;
      let mcpTransformDisposed = 0;
      let mcpTransformCallback: ((editor: any) => void) | undefined;
      let websearchTransformCalls = 0;
      let websearchTransformDisposed = 0;
      let websearchTransformCallback: ((editor: any) => void) | undefined;
      // Simulate real OpenCode plugin load order: opencode-agy-client setup() runs
      // BEFORE builtin opencode.config.websearch sets default=false.
      let websearchDefault: string | false | undefined = undefined;
      let websearchProvidersCalls = 0;
      let toolTransformCalls = 0;
      let toolTransformDisposed = 0;
      let toolTransformCallback: ((editor: any) => void) | undefined;
      let currentToolIds = ["read", "edit"];
      let registeredStatusHandler: ((input: any) => Promise<any>) | undefined;
      let currentMcpEntries: Array<readonly [string, any]> = [
        ["alpha", { type: "local", command: [process.execPath, "-e", ""] }],
      ];

      const ctx: any = {
        mcp: {
          transform: async (fn: (editor: any) => void) => {
            mcpTransformCalls += 1;
            mcpTransformCallback = fn;
            fn({ list: () => currentMcpEntries });
            return {
              dispose: async () => {
                mcpTransformDisposed += 1;
              },
            };
          },
        },
        websearch: {
          transform: async (fn: (editor: any) => void) => {
            websearchTransformCalls += 1;
            websearchTransformCallback = fn;
            fn({ default: { get: () => websearchDefault } });
            return {
              dispose: async () => {
                websearchTransformDisposed += 1;
              },
            };
          },
          providers: async () => {
            websearchProvidersCalls += 1;
            return { data: [{ id: "tavily", name: "Tavily" }] };
          },
          query: async () => ({ data: { providerID: "tavily", results: [] } }),
        },
        tool: {
          transform: async (fn: (editor: any) => void) => {
            toolTransformCalls += 1;
            toolTransformCallback = fn;
            fn({ list: () => currentToolIds.map((id) => ({ id, name: id })) });
            return {
              dispose: async () => {
                toolTransformDisposed += 1;
              },
            };
          },
        },
        rpc: {
          register: async (_def: any, handlers: any) => {
            registeredStatusHandler = handlers.status;
            return { dispose: async () => {}, events: { emit: async () => {} } };
          },
        },
        permission: {
          assert: async () => {},
        },
        provider: {
          transform: async () => {},
          reload: async () => {},
        },
        aisdk: { hook: async () => {} },
        session: {
          hook: async () => {},
          get: async () => ({}),
        },
      };

      await withEventQueuePlugin({
        directory: root,
        storage,
        projectID: "proj_transforms",
        settings: { codeMode: { enabled: true, mcpAllow: ["alpha"] } },
        ctx,
      }, async ({ eventQueue }) => {
        expect(mcpTransformCalls).toBe(1);
        expect(websearchTransformCalls).toBe(1);
        expect(toolTransformCalls).toBe(1);
        expect(websearchTransformDisposed).toBe(0);
        expect(toolTransformDisposed).toBe(0);

        // Builtin opencode.config.websearch now loads AFTER setup() and re-applies the transform with default=false.
        websearchDefault = false;
        websearchTransformCallback?.({ default: { get: () => websearchDefault } });
        await new Promise((r) => setTimeout(r, 25));
        const providersBeforeStatus = websearchProvidersCalls;
        const statusRes = await registeredStatusHandler!({ verbose: true });
        expect(statusRes.summary).not.toContain("websearch");
        expect(websearchProvidersCalls).toBe(providersBeforeStatus);
        expect(websearchTransformCalls).toBe(1);
        expect(websearchTransformDisposed).toBe(0);

        // Multiple mcp.status.changed events must NOT register additional ctx.mcp.transform callbacks.
        eventQueue.push({ type: "mcp.status.changed", data: { server: "alpha" } });
        eventQueue.push({ type: "mcp.status.changed", data: { server: "alpha" } });
        await new Promise((r) => setTimeout(r, 25));
        expect(mcpTransformCalls).toBe(1);

        // Re-applying the transform after the config plugin enables websearch restores the Code Mode tool.
        websearchDefault = "tavily";
        websearchTransformCallback?.({ default: { get: () => websearchDefault } });
        await new Promise((r) => setTimeout(r, 25));
        const statusEnabled = await registeredStatusHandler!({ verbose: true });
        expect(statusEnabled.summary).toContain("websearch");
        expect(websearchTransformCalls).toBe(1);

        // Disabling websearch again re-applies the same registration and hides the tool without a providers lookup.
        websearchDefault = false;
        const beforeDisable = websearchProvidersCalls;
        websearchTransformCallback?.({ default: { get: () => websearchDefault } });
        await new Promise((r) => setTimeout(r, 25));
        expect(websearchProvidersCalls).toBe(beforeDisable);
        const statusDisabledAgain = await registeredStatusHandler!({ verbose: true });
        expect(statusDisabledAgain.summary).not.toContain("websearch");
        expect(websearchTransformCalls).toBe(1);

        // The persistent tool transform tracks todowrite registration without extra registrations.
        currentToolIds = ["read", "edit", "todowrite"];
        toolTransformCallback?.({ list: () => currentToolIds.map((id) => ({ id, name: id })) });
        await new Promise((r) => setTimeout(r, 25));
        expect(toolTransformCalls).toBe(1);

        // Re-running persistent mcp transform updates snapshot without leaking registrations.
        currentMcpEntries = [];
        mcpTransformCallback?.({ list: () => currentMcpEntries });
        await new Promise((r) => setTimeout(r, 25));
        expect(mcpTransformCalls).toBe(1);
      });

      expect(mcpTransformDisposed).toBe(1);
      expect(websearchTransformDisposed).toBe(1);
      expect(toolTransformDisposed).toBe(1);
    });
  });




});



describe("scoped permission save patterns", () => {
  test("handlePermissionRequest passes scoped save, omits save on security warnings/destructive/unsafe ops, and always replies allow_once", async () => {
    const directory = process.cwd();
    // Note allow_always listed BEFORE allow_once to verify allow_once is always preferred
    const allowBothOpts = [
      { optionId: "allow_always", kind: "allow_always", name: "Allow always" },
      { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
      { optionId: "reject_once", kind: "reject_once", name: "Reject" },
    ];
    await runPermissionAssertScenario({
      directory,
      projectID: "proj_save",
      sessionID: "ses_save",
      permissionOptions: allowBothOpts,
    }, async ({ asserted, session: s, permissionOptions, runPermission }) => {
      s.resolvedOpenCodeSkills = [{ id: "commit", name: "Git Commit", description: "Commit helper", content: "body" }];

      const warningOpts = [
        {
          optionId: "allow_once",
          kind: "allow_once",
          name: "Allow once",
          _meta: { "agy.security.warning": "Suspicious command flagged by Antigravity" },
        },
      ];
      const boolWarningOpts = [
        { optionId: "allow_once", kind: "allow_once", name: "Allow once", _meta: { "agy.security.warning": true } },
      ];
      const permit = (toolCall: any, options = permissionOptions) => runPermission(toolCall, options, "acp-1");
      const shellCall = (toolCallId: string, rawInput: any, extra: any = {}, options = permissionOptions) =>
        permit({ toolCallId, kind: "execute", name: "run_command", rawInput, ...extra }, options);
      const mcpCall = (toolCallId: string, server: string, tool: string, args: any, options = permissionOptions) =>
        permit({ toolCallId, name: "call_mcp_tool", rawInput: { ServerName: server, ToolName: tool, Arguments: args } }, options);

      // 1. Clean ACP shell command (CommandLine + in-workspace Cwd) -> safe command-prefix save + allow_once outcome
      const shellOutcome = await shellCall("sh-1", { CommandLine: "git status --short", Cwd: directory }, { title: "Run git status" });
      expect(shellOutcome).toEqual({ outcome: "selected", optionId: "allow_once" });
      expect(asserted.at(-1)).toMatchObject({ action: "shell", resources: ["git status --short"], save: ["git status *"] });

      // 2. Clean ACP shell command using `command` property (arity 3)
      await shellCall("sh-2", { command: "npm run typecheck" });
      expect(asserted.at(-1).save).toEqual(["npm run typecheck *"]);

      // 3. Compound shell command -> save omitted
      await shellCall("sh-3", { CommandLine: "git status && rm -rf tmp" });
      expect("save" in asserted.at(-1)).toBe(false);

      // 4. Clean shell command with agy.security.warning -> save omitted
      await shellCall("sh-4", { CommandLine: "git status" }, {}, warningOpts);
      expect("save" in asserted.at(-1)).toBe(false);
      expect(asserted.at(-1).metadata.securityWarning).toContain("Suspicious command");

      // 5. Clean shell command with outside-workspace Cwd -> save omitted
      await shellCall("sh-5", { CommandLine: "git status", Cwd: path.resolve(directory, "..") });
      expect("save" in asserted.at(-1)).toBe(false);

      // 6. Clean shell command with sensitive location -> save omitted
      await shellCall("sh-6", { CommandLine: "git status" }, { locations: [{ path: path.join(directory, ".env") }] });
      expect("save" in asserted.at(-1)).toBe(false);

      // 7. Code Mode execute without warning -> workspace-scoped save; with warning -> save omitted
      const cmOutcome = await mcpCall("cm-1", "code", "execute", { code: "return 1;" });
      expect(cmOutcome).toEqual({ outcome: "selected", optionId: "allow_once" });
      expect(asserted.at(-1).action).toBe("antigravity.opencode_execute");
      expect(asserted.at(-1).save).toEqual([directory]);
      await mcpCall("cm-2", "code", "execute", { code: "return 1;" }, boolWarningOpts);
      expect("save" in asserted.at(-1)).toBe(false);

      // 8. Skill load -> canonical skill ID save; wildcard/sensitive skill or warning -> save omitted
      await mcpCall("sk-1", "opencode-skill", "load", { id: "Git Commit" });
      expect(asserted.at(-1).action).toBe("skill");
      expect(asserted.at(-1).resources).toEqual(["commit"]);
      expect(asserted.at(-1).save).toEqual(["commit"]);
      await mcpCall("sk-2", "opencode-skill", "load", { id: "*" });
      expect("save" in asserted.at(-1)).toBe(false);
      await mcpCall("sk-3", "opencode-skill", "load", { id: "commit", file: "../.env" });
      expect("save" in asserted.at(-1)).toBe(false);
      await mcpCall("sk-4", "opencode-skill", "load", { id: "commit" }, warningOpts);
      expect("save" in asserted.at(-1)).toBe(false);

      // 9. Destructive worktree_remove -> save omitted
      await permit({
        toolCallId: "wt-1",
        name: "mcp_opencode-worktree_worktree_remove",
        rawInput: { directory: path.resolve(directory, "..", "wt-old") },
      });
      expect(asserted.at(-1).action).toBe("edit");
      expect("save" in asserted.at(-1)).toBe(false);
    });
  });

  test("handlePermissionRequest never selects allow_always or reject_always and attaches ACP-only edit metadata", async () => {
    const directory = process.cwd();
    let shouldDeny = false;
    const onceOpts = [
      { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
      { optionId: "reject_once", kind: "reject_once", name: "Reject" },
    ];
    await runPermissionAssertScenario({
      directory,
      projectID: "proj_perm_hardening",
      sessionID: "ses_perm_hardening",
      permissionOptions: onceOpts,
      rejection: () => (shouldDeny ? new Error("Permission denied by test") : undefined),
    }, async ({ asserted, session: s, permissionOptions, runPermission }) => {
      const filePath = path.join(directory, "src", "app.ts");
      const envPath = path.join(directory, ".env");
      const permit = (toolCall: any, options = permissionOptions) => runPermission(toolCall, options, "acp-hardening");
      const editToolCall = (extra: Record<string, unknown>) => ({
        toolCallId: "edit-1",
        kind: "edit",
        name: "edit_file",
        title: "Edit src/app.ts",
        rawInput: {},
        ...extra,
      });

      // Only allow_always offered on allow -> cancelled, never allow_always.
      shouldDeny = false;
      const allowAlwaysOutcome = await permit(
        { toolCallId: "sh-always", kind: "execute", name: "run_command", rawInput: { CommandLine: "git status" } },
        [
          { optionId: "allow_always", kind: "allow_always", name: "Allow always" },
          { optionId: "reject_once", kind: "reject_once", name: "Reject" },
        ],
      );
      expect(allowAlwaysOutcome).toEqual({ outcome: "cancelled" });

      // Only reject_always offered on deny -> cancelled, never reject_always.
      shouldDeny = true;
      const rejectAlwaysOutcome = await permit(
        { toolCallId: "sh-always-deny", kind: "execute", name: "run_command", rawInput: { CommandLine: "git status" } },
        [
          { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
          { optionId: "reject_always", kind: "reject_always", name: "Reject always" },
        ],
      );
      expect(rejectAlwaysOutcome).toEqual({ outcome: "cancelled" });

      // Edit with locations and a diff block -> scrubbed filepath and diff metadata.
      shouldDeny = false;
      const editOutcome = await permit(editToolCall({
        locations: [{ path: filePath }],
        content: [{ type: "diff", path: filePath, oldText: "const token=oldsecretvalue", newText: "const token=supersecretvalue123" }],
      }));
      expect(editOutcome).toEqual({ outcome: "selected", optionId: "allow_once" });
      expect(asserted.at(-1).action).toBe("edit");
      expect(asserted.at(-1).metadata.filepath).toBe(filePath);
      expect(asserted.at(-1).metadata.diff).toContain(`--- ${filePath}`);
      expect(asserted.at(-1).metadata.diff).toContain(`+++ ${filePath}`);
      expect(asserted.at(-1).metadata.diff).toContain("- const token=[REDACTED]");
      expect(asserted.at(-1).metadata.diff).toContain("+ const token=[REDACTED]");
      expect(asserted.at(-1).metadata.diff).not.toContain("supersecretvalue123");
      expect(asserted.at(-1).metadata.diff).not.toContain("oldsecretvalue");

      // Sensitive .env diff -> diff omitted.
      await permit(editToolCall({
        locations: [{ path: envPath }],
        content: [{ type: "diff", path: envPath, oldText: "A=1", newText: "A=2" }],
      }));
      expect(asserted.at(-1).metadata.filepath).toBe(envPath);
      expect("diff" in asserted.at(-1).metadata).toBe(false);

      // Oversized diff -> capped at 64 KiB with a truncation marker.
      await permit(editToolCall({
        locations: [{ path: filePath }],
        content: [{ type: "diff", path: filePath, oldText: "", newText: "x".repeat(70 * 1024) }],
      }));
      expect(asserted.at(-1).metadata.diff.length).toBeLessThanOrEqual(64 * 1024);
      expect(asserted.at(-1).metadata.diff.endsWith("\n... [truncated]")).toBe(true);

      // Worktree remove maps to edit but omits edit metadata.
      await permit({
        toolCallId: "wt-remove-1",
        kind: "edit",
        name: "mcp_opencode-worktree_worktree_remove",
        locations: [{ path: filePath }],
        content: [{ type: "diff", path: filePath, oldText: "old", newText: "new" }],
        rawInput: { directory: path.resolve(directory, "..", "wt-old") },
      });
      expect(asserted.at(-1).action).toBe("edit");
      expect("filepath" in asserted.at(-1).metadata).toBe(false);
      expect("diff" in asserted.at(-1).metadata).toBe(false);

      // Non-edit action omits edit metadata even with locations and a diff block.
      await permit({
        toolCallId: "sh-meta-1",
        kind: "execute",
        name: "run_command",
        locations: [{ path: filePath }],
        content: [{ type: "diff", path: filePath, oldText: "old", newText: "new" }],
        rawInput: { CommandLine: "git status" },
      });
      expect(asserted.at(-1).action).toBe("shell");
      expect("filepath" in asserted.at(-1).metadata).toBe(false);
      expect("diff" in asserted.at(-1).metadata).toBe(false);
    });
  });

  test("extractEditPermissionMetadata pre-caps multi-megabyte diffs while preserving scrubbing and filepath fallback", () => {
    const filePath = path.join(process.cwd(), "src", "big.ts");
    const secret = "sk-proj-supersecretvalue1234567890";
    const bigOld = `const token=${secret}\n${"const pad = 'token=abc';\n".repeat(90_000)}`;
    const bigNew = `${"x".repeat(2 * 1024 * 1024)}`;
    expect(bigOld.length).toBeGreaterThan(2 * 1024 * 1024);
    expect(bigNew.length).toBeGreaterThan(2 * 1024 * 1024 - 1);

    const start = performance.now();
    const meta = extractEditPermissionMetadata({
      toolCallId: "edit-big",
      kind: "edit",
      name: "edit_file",
      title: "Edit src/big.ts",
      locations: [{ path: filePath }],
      content: [{ type: "diff", path: filePath, oldText: bigOld, newText: bigNew }],
    } as any);
    const elapsedMs = performance.now() - start;

    expect(meta.filepath).toBe(filePath);
    expect(meta.diff).toBeDefined();
    expect(meta.diff!.length).toBeLessThanOrEqual(64 * 1024);
    expect(meta.diff!.endsWith("\n... [truncated]")).toBe(true);
    expect(meta.diff!).toContain("- const token=[REDACTED]");
    expect(meta.diff!).not.toContain(secret);
    expect(elapsedMs).toBeLessThan(2_000);

    // Single-line 2 MB input with a secret crossing the 64 KiB boundary still scrubs cleanly.
    const boundarySecret = "ghp_boundarysecretvalue9876543210abcdef";
    const header = `--- ${filePath}\n+++ ${filePath}\n- `;
    const padLen = 64 * 1024 - header.length - 36;
    const singleLine = `${"a".repeat(padLen)}token=${boundarySecret}${"b".repeat(2 * 1024 * 1024)}`;
    const boundaryMeta = extractEditPermissionMetadata({
      toolCallId: "edit-boundary",
      kind: "edit",
      name: "edit_file",
      title: "Edit src/big.ts",
      locations: [{ path: filePath }],
      content: [{ type: "diff", path: filePath, oldText: singleLine }],
    } as any);
    expect(boundaryMeta.diff!.length).toBeLessThanOrEqual(64 * 1024);
    expect(boundaryMeta.diff!.endsWith("\n... [truncated]")).toBe(true);
    expect(boundaryMeta.diff!).toContain("token=[REDACTED]");
    expect(boundaryMeta.diff!).not.toContain("ghp_");
    expect(boundaryMeta.diff!).not.toContain(boundarySecret);

    // Small diff formatting remains identical for CRLF, empty oldText, and trailing newlines.
    const smallMeta = extractEditPermissionMetadata({
      toolCallId: "edit-small",
      kind: "edit",
      name: "edit_file",
      locations: [{ path: filePath }],
      content: [{ type: "diff", path: filePath, oldText: "", newText: "one\r\ntwo\n" }],
    } as any);
    expect(smallMeta.diff).toBe(`--- ${filePath}\n+++ ${filePath}\n- \n+ one\n+ two\n+ `);

    // fallbackPath picks up b.filepath when locations and b.path are omitted.
    const fallbackFile = path.join(process.cwd(), "src", "fallback.ts");
    const fallbackMeta = extractEditPermissionMetadata({
      toolCallId: "edit-fallback",
      kind: "edit",
      name: "edit_file",
      content: [{ type: "diff", filepath: fallbackFile, oldText: "a", newText: "b" }],
    } as any);
    expect(fallbackMeta.filepath).toBe(fallbackFile);
    expect(fallbackMeta.diff).toBe("--- (file)\n+++ (file)\n- a\n+ b");

    // Sensitive path supplied via b.filepath still suppresses the diff.
    const envFallback = path.join(process.cwd(), ".env");
    const envMeta = extractEditPermissionMetadata({
      toolCallId: "edit-env-fallback",
      kind: "edit",
      name: "edit_file",
      content: [{ type: "diff", filepath: envFallback, oldText: "A=1", newText: "A=2" }],
    } as any);
    expect(envMeta.filepath).toBe(envFallback);
    expect("diff" in envMeta).toBe(false);
  });

  test("scrubSecrets redacts Bearer, auth headers, prefixes, and key-value secrets on short and long strings while leaving clean text untouched", () => {
    const pad = "clean line 0123456789 abcdefghijklmnopqrstuvwxyz\n".repeat(12);
    expect(pad.length).toBeGreaterThan(256);

    const cases: ReadonlyArray<{ label: string; sample: string; expected: string }> = [
      {
        label: "bearer",
        sample: "header Bearer abcdef12345.67890_~+/==",
        expected: "header Bearer [REDACTED]",
      },
      {
        label: "auth header",
        sample: "Authorization: Basic dXNlcjpwYXNz",
        expected: "Authorization: [REDACTED]",
      },
      {
        label: "api key header",
        sample: "x-api-key: live_key_value_12345",
        expected: "x-api-key: [REDACTED]",
      },
      {
        label: "cookie header",
        sample: "Cookie: session=opaquevalue123",
        expected: "Cookie: [REDACTED]",
      },
      {
        label: "jwt prefix",
        sample: "eyJhbGciOiJIUzI1NiJ9.abcdefghijk.lmnopqrstuv",
        expected: "[REDACTED]",
      },
      {
        label: "sk prefix",
        sample: "sk-proj-supersecretvalue1234567890",
        expected: "[REDACTED]",
      },
      {
        label: "ghp prefix",
        sample: "ghp_1234567890abcdef",
        expected: "[REDACTED]",
      },
      {
        label: "akia prefix",
        sample: "AKIAIOSFODNN7EXAMPLE",
        expected: "[REDACTED]",
      },
      {
        label: "xoxb prefix",
        sample: "xoxb-123456-abcdef",
        expected: "[REDACTED]",
      },
      {
        label: "key-value password",
        sample: "password=supersecretvalue",
        expected: "password=[REDACTED]",
      },
      {
        label: "key-value env var",
        sample: 'APP_TOKEN="tok_value_987654"',
        expected: "APP_TOKEN=[REDACTED]",
      },
    ];

    for (const { label, sample, expected } of cases) {
      expect(scrubSecrets(sample), `short ${label}`).toBe(expected);
      expect(scrubSecrets(`${pad}${sample}\n${pad}`), `long ${label}`).toBe(`${pad}${expected}\n${pad}`);
    }

    const cleanShort = "plain status ok: 200, count = 42";
    const cleanLong = `${pad}${cleanShort}\n${pad}`;
    expect(scrubSecrets(cleanShort)).toBe(cleanShort);
    expect(scrubSecrets(cleanLong)).toBe(cleanLong);
  });

  test("extractToolContentText bounds multi-megabyte diff blocks and preserves exact small diff formatting", () => {
    const bigOld = `${"old line ".padEnd(90, "a")}\n`.repeat(30_000);
    const bigNew = `${"new line ".padEnd(90, "b")}\n`.repeat(30_000);
    expect(bigOld.length).toBeGreaterThan(2 * 1024 * 1024);
    expect(bigNew.length).toBeGreaterThan(2 * 1024 * 1024);

    const start = performance.now();
    const capped = extractToolContentText({
      sessionUpdate: "tool_call_update",
      toolCallId: "diff-big",
      content: [{ type: "diff", path: "big.txt", oldText: bigOld, newText: bigNew }],
    } as any);
    const elapsedMs = performance.now() - start;

    expect(typeof capped).toBe("string");
    const cappedText = capped as string;
    expect(cappedText.startsWith("--- big.txt\n+++ big.txt\n- old line ")).toBe(true);
    expect(cappedText.length).toBeLessThanOrEqual(64 * 1024 + 32_768);
    expect(cappedText.endsWith("\n... [truncated]")).toBe(true);
    expect(elapsedMs).toBeLessThan(1_000);

    expect(
      extractToolContentText({
        sessionUpdate: "tool_call_update",
        toolCallId: "diff-small",
        content: [{ type: "diff", path: "a.ts", oldText: "old1\r\nold2", newText: "new1\nnew2" }],
      } as any),
    ).toBe("--- a.ts\n+++ a.ts\n- old1\n- old2\n+ new1\n+ new2");

    expect(
      extractToolContentText({
        sessionUpdate: "tool_call_update",
        toolCallId: "diff-empty-old",
        content: [{ type: "diff", path: "b.ts", oldText: "", newText: "one\r\ntwo\n" }],
      } as any),
    ).toBe("--- b.ts\n+++ b.ts\n- \n+ one\n+ two\n+ ");

    expect(
      extractToolContentText({
        sessionUpdate: "tool_call_update",
        toolCallId: "diff-no-old",
        content: [{ type: "diff", path: "c.ts", newText: "only new" }],
      } as any),
    ).toBe("--- c.ts\n+++ c.ts\n+ only new");
  });

  test("extractToolResult and extractToolExitCode parse structured JSON once and preserve fallbacks", () => {
    const parseSpy = spyOn(JSON, "parse");
    try {
      const rawUpdate = {
        sessionUpdate: "tool_call_update",
        toolCallId: "sh-raw",
        rawOutput: JSON.stringify({ output: "done", exitCode: 0 }),
      } as any;
      parseSpy.mockClear();
      const rawRes = extractToolResult(rawUpdate);
      expect(rawRes.output).toBe("done");
      expect(extractToolExitCode(rawUpdate, rawRes.output, rawRes)).toBe(0);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      const contentUpdate = {
        sessionUpdate: "tool_call_update",
        toolCallId: "sh-content",
        content: [{ type: "text", text: JSON.stringify({ stdout: "out", stderr: "err", exit_code: 2 }) }],
      } as any;
      parseSpy.mockClear();
      const contentRes = extractToolResult(contentUpdate);
      expect(contentRes.output).toBe("out\nerr\n[exit code: 2]");
      expect(extractToolExitCode(contentUpdate, contentRes.output, contentRes)).toBe(2);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      const mixedUpdate = {
        sessionUpdate: "tool_call_update",
        toolCallId: "sh-mixed",
        rawOutput: JSON.stringify({ output: "partial" }),
        content: [{ type: "text", text: JSON.stringify({ exitCode: 3 }) }],
      } as any;
      parseSpy.mockClear();
      const mixedRes = extractToolResult(mixedUpdate);
      expect(mixedRes.output).toBe("partial");
      expect(extractToolExitCode(mixedUpdate, mixedRes.output, mixedRes)).toBe(3);
      expect(parseSpy).toHaveBeenCalledTimes(2);

      // Standalone signature without preParsed remains backwards-compatible.
      expect(extractToolExitCode(rawUpdate, "done")).toBe(0);
    } finally {
      parseSpy.mockRestore();
    }
  });

  test("fetchAgyQuotaStructured reads stderr once on non-zero exit", async () => {
    const prevAgyBin = process.env.AGY_BIN;
    const concatSpy = spyOn(Buffer, "concat");
    const stderrConcatCount = (argsList: unknown[][]) =>
      argsList.filter((args) => {
        const bufs = args[0] as Buffer[] | undefined;
        return Array.isArray(bufs) && bufs.length > 0 && bufs.some((b) => Buffer.isBuffer(b) && b.toString("utf8").includes("usage"));
      }).length;
    try {
      clearAgyQuotaCache();
      process.env.AGY_BIN = process.execPath;
      concatSpy.mockClear();
      await expect(fetchAgyQuotaStructured({ agyVersion: "1.5.29", timeoutMs: 5_000 })).rejects.toThrow(/exited with code/i);
      const callsWithStderr = stderrConcatCount(concatSpy.mock.calls);
      expect(callsWithStderr).toBe(1);
    } finally {
      concatSpy.mockRestore();
      clearAgyQuotaCache();
      if (prevAgyBin === undefined) delete process.env.AGY_BIN;
      else process.env.AGY_BIN = prevAgyBin;
    }
  });

  test("AcpProcess normalizes an unlisted permission optionId and never falls back to reject_always", async () => {
    const fakeChildScript = `
const pending = new Map();
let buffered = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffered += chunk;
  let newline = buffered.indexOf("\\n");
  while (newline !== -1) {
    const text = buffered.slice(0, newline);
    buffered = buffered.slice(newline + 1);
    newline = buffered.indexOf("\\n");
    if (!text.trim()) continue;
    let message;
    try { message = JSON.parse(text); } catch { continue; }
    if (message.method === undefined && pending.has(String(message.id))) {
      pending.get(String(message.id))(message);
      pending.delete(String(message.id));
      continue;
    }
    if (message.method === "probe") {
      const serverId = String(message.id);
      new Promise((resolve) => pending.set(serverId, resolve)).then((reply) => {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { reply } }) + "\\n");
      });
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: serverId, method: "session/request_permission", params: message.params }) + "\\n");
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;
    const proc = new AcpProcess({
      command: process.execPath,
      args: ["-e", fakeChildScript],
      onPermissionRequest: async () => ({ outcome: "selected", optionId: "bogus" }),
    });
    try {
      const onceOpts = [
        { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
        { optionId: "reject_once", kind: "reject_once", name: "Reject" },
      ];
      const invalid = await proc.request("probe", { options: onceOpts }, 3000);
      expect(invalid.reply.result).toEqual({ outcome: { outcome: "cancelled" } });

      (proc as any).rebindHandlers({ onPermissionRequest: async () => ({ outcome: "selected", optionId: "allow_once" }) });
      const valid = await proc.request("probe", { options: onceOpts }, 3000);
      expect(valid.reply.result).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });

      (proc as any).rebindHandlers({ onPermissionRequest: undefined });
      const noHandlerAlways = await proc.request("probe", {
        options: [
          { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
          { optionId: "reject_always", kind: "reject_always", name: "Reject always" },
        ],
      }, 3000);
      expect(noHandlerAlways.reply.result).toEqual({ outcome: { outcome: "cancelled" } });

      const noHandlerOnce = await proc.request("probe", { options: onceOpts }, 3000);
      expect(noHandlerOnce.reply.result).toEqual({ outcome: { outcome: "selected", optionId: "reject_once" } });
    } finally {
      await proc.dispose(0);
    }
  });
});

describe("subagent batch suppression deduplication", () => {
  test("deduplicates buffered background results when OpenCode omits empty assistant messages and recognizes trailing batch-flush markers", async () => {
    const sentPrompts: any[][] = [];
    const activeChildren = new Set<string>(["ses_child_1", "ses_child_2", "ses_child_3"]);
    const fakeBroker = makeFakeBroker({
      owned: ["ses_child_1", "ses_child_2", "ses_child_3"],
      active: activeChildren,
    });
    await withReloadBridge("proj_batch_dedup", async (bridge) => {
      installFakeAcp(bridge, sentPrompts, { acpSessionId: "acp-batch-1", history: { contextList: [] } });
      const model = bridge.createLanguageModel("gemini-4-neon");
      const headers = headersFor("ses_parent_batch_dedup");
      const bg1 = `<background-result kind="subagent" sessionID="ses_child_1" state="completed">Result one</background-result>`;
      const bg2 = `<background-result kind="subagent" sessionID="ses_child_2" state="completed">Result two</background-result>`;
      const bg3 = `<background-result kind="subagent" sessionID="ses_child_3" state="completed">Result three</background-result>`;

      // 1. child_1 completes while child_2 and child_3 are still active -> suppressed & buffered
      activeChildren.delete("ses_child_1");
      const r1 = await drainStream((await model.doStream({ prompt: [userMsg(bg1)], headers } as any)).stream);
      expect(r1.rawFinish).toBe("subagent_batch_waiting");
      expect(r1.text).toBe("> **Background tasks** · `1 done` · `2 running`");

      // 2. child_2 completes while child_3 is still active; OpenCode omitted empty assistant message so trailing has [bg1, bg2]
      activeChildren.delete("ses_child_2");
      const r2 = await drainStream((await model.doStream({ prompt: [userMsg(bg1), userMsg(bg2)], headers } as any)).stream);
      expect(r2.rawFinish).toBe("subagent_batch_waiting");
      expect(r2.text).toBe("> **Background tasks** · `2 done` · `1 running`");

      // 3. child_3 completes (all active runs done); OpenCode omitted empty assistant messages so trailing has [bg1, bg2, bg3]
      activeChildren.delete("ses_child_3");
      const r3 = await drainStream((await model.doStream({ prompt: [userMsg(bg1), userMsg(bg2), userMsg(bg3)], headers } as any)).stream);
      expect(r3.rawFinish).toBe("end_turn");
      expect(sentPrompts.length).toBe(1);

      const combined = promptText(sentPrompts[0]);
      expect(combined.split("Result one").length - 1).toBe(1);
      expect(combined.split("Result two").length - 1).toBe(1);
      expect(combined.split("Result three").length - 1).toBe(1);

      // 4. Timer batch-flush marker after suppressed bg1 when OpenCode omitted empty assistant message
      const flushSessionID = "ses_parent_batch_flush";
      const flushHeaders = headersFor(flushSessionID);
      activeChildren.add("ses_child_2");
      const r4 = await drainStream((await model.doStream({ prompt: [userMsg(bg1)], headers: flushHeaders } as any)).stream);
      expect(r4.rawFinish).toBe("subagent_batch_waiting");
      activeChildren.delete("ses_child_2");
      const s = (bridge as any).sessions.get(flushSessionID);
      s.pendingBatchFlush = true;

      const r5 = await drainStream(
        (await model.doStream({ prompt: [userMsg(bg1), userMsg("[opencode-agy-client:batch-flush]")], headers: flushHeaders } as any)).stream,
      );
      expect(r5.rawFinish).toBe("end_turn");
      expect(sentPrompts.length).toBe(2);
      const flushedText = promptText(sentPrompts[1]);
      expect(flushedText.split("Result one").length - 1).toBe(1);
      expect(flushedText).not.toContain("[opencode-agy-client:batch-flush]");
    }, { opts: { subagentBroker: fakeBroker } });
  });

  test("ignores system-update blocks when suppressing reload-cancelled notices and batching completed background results", async () => {
    const sentPrompts: any[][] = [];
    const activeChildren = new Set<string>();
    const suppressCancelled = new Set<string>(["ses_reload_1", "ses_reload_2"]);
    const fakeBroker = makeFakeBroker({
      owned: ["ses_reload_1", "ses_reload_2", "ses_completed_1", "ses_child_active"],
      active: activeChildren,
      suppressed: suppressCancelled,
    });
    await withReloadBridge("proj_system_update", async (bridge) => {
      installFakeAcp(bridge, sentPrompts, { acpSessionId: "acp-system-update-1", history: { contextList: [] } });
      const model = bridge.createLanguageModel("gemini-4-neon");
      const sysUpdate = "<system-update>Code Mode catalog updated.</system-update>";
      const bgCancelled1 = '<background-result kind="subagent" sessionID="ses_reload_1" state="cancelled">Subagent cancelled</background-result>';
      const userParts = (parts: string[]) => ({
        role: "user",
        content: parts.map((text) => ({ type: "text", text })),
      });

      // 1a. Reload-cancelled notice with system-update in a separate text part suppresses the turn.
      const r1a = await drainStream((await model.doStream({
        prompt: [userParts([bgCancelled1, sysUpdate])],
        headers: headersFor("ses_parent_su_separate"),
      } as any)).stream);
      expect(r1a.rawFinish).toBe("subagent_background_suppressed");
      expect(sentPrompts.length).toBe(0);

      // 1b. Reload-cancelled notice with system-update inline in the same text part suppresses the turn.
      const r1b = await drainStream((await model.doStream({
        prompt: [userParts([`${bgCancelled1}\n${sysUpdate}`])],
        headers: headersFor("ses_parent_su_inline"),
      } as any)).stream);
      expect(r1b.rawFinish).toBe("subagent_background_suppressed");
      expect(sentPrompts.length).toBe(0);

      // 2. Reload-cancelled notice with system-update and actual user text runs and strips only the cancelled result.
      const bgCancelled2 = '<background-result kind="subagent" sessionID="ses_reload_2" state="cancelled">Subagent cancelled</background-result>';
      const r2 = await drainStream((await model.doStream({
        prompt: [userParts([bgCancelled2, sysUpdate, "Please continue with the task."])],
        headers: headersFor("ses_parent_su_usertext"),
      } as any)).stream);
      expect(r2.rawFinish).toBe("end_turn");
      expect(sentPrompts.length).toBe(1);
      const sentText2 = promptText(sentPrompts[0]);
      expect(sentText2).not.toContain("Subagent cancelled");
      expect(sentText2).not.toContain("ses_reload_2");
      expect(sentText2).toContain(sysUpdate);
      expect(sentText2).toContain("Please continue with the task.");

      // 3. Completed background result with system-update waits while another subagent is active.
      sentPrompts.length = 0;
      activeChildren.add("ses_child_active");
      const bgCompleted = '<background-result kind="subagent" sessionID="ses_completed_1" state="completed">Result completed</background-result>';
      const r3 = await drainStream((await model.doStream({
        prompt: [userParts([bgCompleted, sysUpdate])],
        headers: headersFor("ses_parent_su_completed"),
      } as any)).stream);
      expect(r3.rawFinish).toBe("subagent_batch_waiting");
      expect(sentPrompts.length).toBe(0);
    }, { opts: { subagentBroker: fakeBroker } });
  });

  test("handles companion subagent metric blocks across suppression, mixed live turns, batch/restart waiting, and prose", async () => {
    const sentPrompts: any[][] = [];
    const activeChildren = new Set<string>();
    const suppressCancelled = new Set<string>(["ses_1"]);
    const activeByParent = new Map<string, Array<{ sessionID: string; agent: string; description: string }>>();
    const origins = new Map<string, "reload" | "restart">([["ses_1", "reload"]]);
    const fakeBroker = makeFakeBroker({
      owned: ["ses_1", "ses_completed_1", "ses_child_active"],
      active: activeChildren,
      suppressed: suppressCancelled,
      reasons: new Map([["ses_1", "reload"]]),
      extra: {
        listActiveRuns: (parentSessionID: string) => activeByParent.get(parentSessionID) ?? [],
        resumedRunOrigin: (childID: string) => origins.get(childID),
      },
    });
    await withReloadBridge("proj_subagent_metrics", async (bridge) => {
      installFakeAcp(bridge, sentPrompts, { acpSessionId: "acp-subagent-metrics-1", sessionState: () => "live", history: { contextList: [] } });
      const model = bridge.createLanguageModel("gemini-4-neon");
      const sysUpdate = "<system-update>Code Mode catalog updated.</system-update>";
      const metricSucceeded = "[subagent ses_1 | general | agy-client/gemini-helium#xhigh] outcome=succeeded wall=38.5s\ntools: 2 calls (shell=2)";
      const metricInterrupted = '[subagent ses_1 | general | agy-client/gemini-helium#xhigh] outcome=interrupted error="user" wall=5m26s\ntools: 8 calls (shell=8)';
      const bgCancelled = '<background-result kind="subagent" sessionID="ses_1" state="cancelled">Subagent cancelled</background-result>';
      const userParts = (parts: string[]) => ({
        role: "user" as const,
        content: parts.map((text) => ({ type: "text" as const, text })),
      });

      // 1. Exact repro: reload-cancelled notice plus system-update and succeeded/interrupted metric blocks suppresses the turn.
      const r1 = await drainStream((await model.doStream({
        prompt: [userParts([sysUpdate, metricSucceeded, metricInterrupted, bgCancelled])],
        headers: headersFor("ses_d3616d407ffe6Li7iG1vDpDgyE"),
      })).stream);
      expect(r1.rawFinish).toBe("subagent_background_suppressed");
      expect(sentPrompts.length).toBe(0);

      // 2. Mixed real user prompt strips cancelled notice and interrupted metric, keeps succeeded metric, and injects active subagents on a live session.
      activeByParent.set("ses_metrics_mixed", [{ sessionID: "ses_1", agent: "general", description: "Long task" }]);
      const r2 = await drainStream((await model.doStream({
        prompt: [userParts([sysUpdate, metricSucceeded, metricInterrupted, bgCancelled, "what is the status?"])],
        headers: headersFor("ses_metrics_mixed"),
      })).stream);
      expect(r2.rawFinish).toBe("end_turn");
      expect(sentPrompts.length).toBe(1);
      const mixedText = promptText(sentPrompts[0]);
      expect(mixedText).not.toContain("Subagent cancelled");
      expect(mixedText).not.toContain("outcome=interrupted");
      expect(mixedText).toContain("what is the status?");
      expect(mixedText).toContain(metricSucceeded);
      expect(mixedText).toContain("[OpenCode active subagents: 1 running]");
      expect(mixedText).toContain("- ses_1 (general, resumed after plugin reload): Long task");
      expect(mixedText).toContain("including any resumed automatically after an OpenCode plugin reload or server restart");

      // 3. Piggyback metrics preserve subagent_batch_waiting and subagent_restart_waiting for restart and reload notices.
      sentPrompts.length = 0;
      const piggybackMetric = "[subagent ses_old | explore] outcome=succeeded wall=10s";
      activeChildren.add("ses_child_active");
      const bgCompleted = '<background-result kind="subagent" sessionID="ses_completed_1" state="completed">Result completed</background-result>';
      const rBatch = await drainStream((await model.doStream({
        prompt: [userParts([bgCompleted, piggybackMetric])],
        headers: headersFor("ses_metrics_batch"),
      })).stream);
      expect(rBatch.rawFinish).toBe("subagent_batch_waiting");
      expect(sentPrompts.length).toBe(0);

      activeByParent.set("ses_metrics_restart", [{ sessionID: "ses_child_active", agent: "explore", description: "Restart task" }]);
      const rRestart = await drainStream((await model.doStream({
        prompt: [userParts(["The server restarted while you were working. Continue from where you left off without repeating completed work.", piggybackMetric])],
        headers: headersFor("ses_metrics_restart"),
      })).stream);
      expect(rRestart.rawFinish).toBe("subagent_restart_waiting");
      expect(sentPrompts.length).toBe(0);

      activeByParent.set("ses_metrics_reload", [{ sessionID: "ses_child_active", agent: "explore", description: "Reload task" }]);
      const rReload = await drainStream((await model.doStream({
        prompt: [userParts(["[OpenCode plugin reloaded; continue from where you left off.]", piggybackMetric])],
        headers: headersFor("ses_metrics_reload"),
      })).stream);
      expect(rReload.rawFinish).toBe("subagent_restart_waiting");
      expect(sentPrompts.length).toBe(0);

      // 7. User prose mentioning a metric block mid-sentence is neither stripped nor treated as non-substantive.
      const proseText = "Please inspect [subagent ses_1 | general] outcome=interrupted in the log";
      const proseMsg = { role: "user", content: proseText };
      const proseOnly = filterSettledBackgroundPrompt([proseMsg], fakeBroker);
      expect(proseOnly.suppressTurn).toBe(false);
      expect(proseOnly.prompt[0]).toBe(proseMsg);
      const proseMixed = filterSettledBackgroundPrompt([userParts([bgCancelled, proseText])], fakeBroker);
      expect(proseMixed.suppressTurn).toBe(false);
      expect(proseMixed.strippedReloadOrActiveCancelled).toBe(true);
      const proseMixedText = promptText(proseMixed.prompt.flatMap((m) => (Array.isArray(m.content) ? m.content : [])));
      expect(proseMixedText).toContain(proseText);
      expect(proseMixedText).not.toContain("Subagent cancelled");
    }, { opts: { subagentBroker: fakeBroker } });
  });
});

describe("subagent batch idle-drain flush", () => {
  const createFakeBatchBroker = (activeChildren: Set<string>, ownedChildren: Set<string>, extra: Record<string, unknown> = {}): any =>
    makeFakeBroker({ active: activeChildren, owned: ownedChildren, extra });

  const withBatchBridge = async (
    options: {
      readonly projectID: string;
      readonly fakeBroker: any;
      readonly syntheticCalls: any[];
      readonly sentPrompts: any[][];
      readonly batchFlushGraceMs?: number;
    },
    fn: (bridge: AgySessionBridge) => Promise<void> | void,
  ): Promise<void> => {
    await withReloadBridge(options.projectID, async (bridge) => {
      installFakeAcp(bridge, options.sentPrompts, { acpSessionId: "acp-batch-idle-1" });
      await fn(bridge);
    }, {
      ctx: { session: { synthetic: async (input: any) => { options.syntheticCalls.push(input); } } },
      opts: {
        subagentBroker: options.fakeBroker,
        ...(options.batchFlushGraceMs !== undefined ? { batchFlushGraceMs: options.batchFlushGraceMs } : {}),
      },
    });
  };

  test("formats multi-sibling progress counts and schedules no mid-batch timer", async () => {
    const done1 = "ses_d6454e598ffe37QvTqLesuvDP1";
    const done2 = "ses_d6454e598ffe37QvTqLesuvDP2";
    const task3 = "ses_d6454e598ffe37QvTqLesuvDP3";
    const task4 = "ses_d6454e598ffe37QvTqLesuvDP4";
    const task5 = "ses_d6454e598ffe37QvTqLesuvDP5";
    const activeChildren = new Set([task3, task4, task5]);
    const ownedChildren = new Set([done1, done2, task3, task4, task5]);
    const fakeBroker = createFakeBatchBroker(activeChildren, ownedChildren, {
      listOtherActiveRuns: (_parent: string, exclude: readonly string[]) => [
        { sessionID: task3, agent: "explore", description: "Trace auth flow" },
        { sessionID: task4, agent: "explore", description: "Inspect config" },
        { sessionID: task5, agent: "explore", description: "Check tests" },
      ].filter((task) => !exclude.includes(task.sessionID)),
    });
    const syntheticCalls: any[] = [];
    const sentPrompts: any[][] = [];
    await withBatchBridge({ projectID: "proj_batch_progress", fakeBroker, syntheticCalls, sentPrompts }, async (bridge) => {
      const model = bridge.createLanguageModel("gemini-4-neon");
      const sessionID = "ses_parent_progress";
      const bg1 = `<background-result kind="subagent" sessionID="${done1}" state="completed">Result one</background-result>`;
      const bg2 = `<background-result kind="subagent" sessionID="${done2}" state="completed">Result two</background-result>`;
      const result = await drainStream((await model.doStream({
        prompt: [userMsg(bg1), userMsg(bg2)],
        headers: headersFor(sessionID),
      } as any)).stream);
      expect(result.rawFinish).toBe("subagent_batch_waiting");
      expect(result.unifiedFinish).toBe("stop");
      expect(result.text).toBe([
        "> **Background tasks** · `2 done` · `3 running`",
        ">",
        `> - \`${task3}\``,
        `> - \`${task4}\``,
        `> - \`${task5}\``,
      ].join("\n"));
      const s = (bridge as any).sessions.get(sessionID);
      expect(s.batchFlushTimer).toBeUndefined();
      expect(s.pendingBatchFlush).toBeFalsy();
      expect(s.bufferedBackgroundResults).toHaveLength(2);
      expect(sentPrompts).toHaveLength(0);
    });
  });

  test("wires setOnParentRunsDrained to a synthetic flush without a timeline description", async () => {
    const activeChildren = new Set(["ses_drain_2"]);
    const ownedChildren = new Set(["ses_drain_1", "ses_drain_2"]);
    const syntheticCalls: any[] = [];
    const sentPrompts: any[][] = [];
    let drainedCallback: ((parentSessionID: string) => void) | undefined;
    const fakeBroker = createFakeBatchBroker(activeChildren, ownedChildren, {
      hasActiveRuns: (parent: string) => parent === "ses_parent_drain" && activeChildren.size > 0,
      setOnParentRunsDrained: (callback?: (parentSessionID: string) => void) => {
        drainedCallback = callback;
      },
    });
    await withBatchBridge({
      projectID: "proj_batch_drain",
      fakeBroker,
      syntheticCalls,
      sentPrompts,
      batchFlushGraceMs: 10,
    }, async (bridge) => {
      expect(typeof drainedCallback).toBe("function");
      const model = bridge.createLanguageModel("gemini-4-neon");
      const sessionID = "ses_parent_drain";
      const bg1 = '<background-result kind="subagent" sessionID="ses_drain_1" state="completed">Result one</background-result>';
      const waiting = await drainStream((await model.doStream({
        prompt: [userMsg(bg1)],
        headers: headersFor(sessionID),
      } as any)).stream);
      expect(waiting.rawFinish).toBe("subagent_batch_waiting");
      const s = (bridge as any).sessions.get(sessionID);
      expect(s.batchFlushTimer).toBeUndefined();

      drainedCallback?.(sessionID);
      expect(s.batchFlushTimer).toBeUndefined();
      await delay(30);
      expect(syntheticCalls).toHaveLength(0);

      activeChildren.delete("ses_drain_2");
      drainedCallback?.(sessionID);
      expect(s.batchFlushTimer).toBeDefined();
      const deadline = Date.now() + 1_000;
      while (Date.now() < deadline && syntheticCalls.length === 0) await delay(5);
      expect(syntheticCalls).toHaveLength(1);
      const call = syntheticCalls[0];
      expect(call).toEqual({ sessionID, text: "[opencode-agy-client:batch-flush]", resume: true });
      expect("description" in call).toBe(false);
      expect(Object.keys(call).sort()).toEqual(["resume", "sessionID", "text"]);
      expect(s.pendingBatchFlush).toBe(true);
      expect(s.batchFlushTimer).toBeUndefined();
    });
    expect(drainedCallback).toBeUndefined();
  });

  test("retries a skipped idle-drain batch flush after the active turn finishes", async () => {
    const syntheticCalls: any[] = [];
    const sentPrompts: any[][] = [];
    const fakeBroker = createFakeBatchBroker(new Set<string>(), new Set<string>(), {
      hasActiveRuns: () => false,
    });
    await withBatchBridge({
      projectID: "proj_batch_retry",
      fakeBroker,
      syntheticCalls,
      sentPrompts,
      batchFlushGraceMs: 10,
    }, async (bridge) => {
      const sessionID = "ses_parent_retry";
      markInterruptedTurn(bridge, sessionID);
      const s = (bridge as any).getOrCreateSession(sessionID);
      s.bufferedBackgroundResults = ['<background-result kind="subagent" sessionID="ses_retry_child" state="completed">Done</background-result>'];
      bridge.notifySubagentRunsDrained(sessionID);
      expect(s.batchFlushTimer).toBeDefined();
      await delay(30);
      expect(s.batchFlushTimer).toBeUndefined();
      expect(syntheticCalls).toHaveLength(0);

      (bridge as any).emitFinishTurn(s, s.activeTurn, "end_turn", "stop", false);
      expect(s.activeTurn).toBeUndefined();
      const deadline = Date.now() + 1_000;
      while (Date.now() < deadline && syntheticCalls.length === 0) await delay(5);
      expect(syntheticCalls).toHaveLength(1);
      expect(syntheticCalls[0]).toEqual({ sessionID, text: "[opencode-agy-client:batch-flush]", resume: true });
      expect(s.pendingBatchFlush).toBe(true);
    });
  });

  test("cancels the idle-drain safety timer when buffered results drain before the grace window", async () => {
    const modes = [
      { name: "last-sibling", drainBlock: '<background-result kind="subagent" sessionID="ses_timer_2" state="completed">Result two</background-result>', marker: "Result two" },
      { name: "error", drainBlock: '<background-result kind="subagent" sessionID="ses_timer_2" state="error">Error two</background-result>', marker: "Error two" },
      { name: "cancelled", drainBlock: '<background-result kind="subagent" sessionID="ses_timer_2" state="cancelled">Cancelled two</background-result>', marker: "Cancelled two" },
      { name: "user-message", drainBlock: "Please continue now", marker: "Please continue now" },
    ] as const;
    for (const mode of modes) {
      const activeChildren = new Set(["ses_timer_2"]);
      const ownedChildren = new Set(["ses_timer_1", "ses_timer_2"]);
      const syntheticCalls: any[] = [];
      const sentPrompts: any[][] = [];
      let drainedCallback: ((parentSessionID: string) => void) | undefined;
      const fakeBroker = createFakeBatchBroker(activeChildren, ownedChildren, {
        hasActiveRuns: () => activeChildren.size > 0,
        setOnParentRunsDrained: (callback?: (parentSessionID: string) => void) => {
          drainedCallback = callback;
        },
      });
      await withBatchBridge({
        projectID: `proj_batch_timer_${mode.name}`,
        fakeBroker,
        syntheticCalls,
        sentPrompts,
        batchFlushGraceMs: 80,
      }, async (bridge) => {
        const model = bridge.createLanguageModel("gemini-4-neon");
        const sessionID = `ses_parent_timer_${mode.name}`;
        const headers = headersFor(sessionID);
        const bg1 = '<background-result kind="subagent" sessionID="ses_timer_1" state="completed">Result one</background-result>';
        const waiting = await drainStream((await model.doStream({
          prompt: [userMsg(bg1)],
          headers,
        } as any)).stream);
        expect(waiting.rawFinish).toBe("subagent_batch_waiting");
        expect(waiting.text).toBe("> **Background tasks** · `1 done` · `1 running`");
        const s = (bridge as any).sessions.get(sessionID);
        expect(s.bufferedBackgroundResults).toHaveLength(1);
        expect(s.batchFlushTimer).toBeUndefined();

        activeChildren.delete("ses_timer_2");
        drainedCallback?.(sessionID);
        expect(s.batchFlushTimer).toBeDefined();

        const drained = await drainStream((await model.doStream({
          prompt: [userMsg(mode.drainBlock)],
          headers,
        } as any)).stream);
        expect(drained.rawFinish).toBe("end_turn");
        expect(sentPrompts).toHaveLength(1);
        const sent = promptText(sentPrompts[0]);
        expect(sent).toContain("Result one");
        expect(sent).toContain(mode.marker);
        expect(s.batchFlushTimer).toBeUndefined();
        expect(s.pendingBatchFlush).toBeFalsy();
        expect(s.bufferedBackgroundResults).toBeUndefined();

        await delay(120);
        expect(syntheticCalls).toHaveLength(0);
      });
      expect(drainedCallback).toBeUndefined();
    }
  });

  test("flushes buffered results immediately on error, cancelled, or user turns while siblings remain active", async () => {
    const modes = [
      { name: "error", drainBlock: '<background-result kind="subagent" sessionID="ses_flush_2" state="error">Error two</background-result>', marker: "Error two" },
      { name: "cancelled", drainBlock: '<background-result kind="subagent" sessionID="ses_flush_2" state="cancelled">Cancelled two</background-result>', marker: "Cancelled two" },
      { name: "user-message", drainBlock: "Proceed with the task", marker: "Proceed with the task" },
    ] as const;
    for (const mode of modes) {
      const activeChildren = new Set(["ses_flush_2", "ses_flush_3"]);
      const ownedChildren = new Set(["ses_flush_1", "ses_flush_2", "ses_flush_3"]);
      const syntheticCalls: any[] = [];
      const sentPrompts: any[][] = [];
      const fakeBroker = createFakeBatchBroker(activeChildren, ownedChildren, {
        hasActiveRuns: () => activeChildren.size > 0,
        setOnParentRunsDrained: () => {},
      });
      await withBatchBridge({
        projectID: `proj_batch_flush_${mode.name}`,
        fakeBroker,
        syntheticCalls,
        sentPrompts,
      }, async (bridge) => {
        const model = bridge.createLanguageModel("gemini-4-neon");
        const sessionID = `ses_parent_flush_${mode.name}`;
        const headers = headersFor(sessionID);
        const bg1 = '<background-result kind="subagent" sessionID="ses_flush_1" state="completed">Flush result one</background-result>';
        const waiting = await drainStream((await model.doStream({
          prompt: [userMsg(bg1)],
          headers,
        } as any)).stream);
        expect(waiting.rawFinish).toBe("subagent_batch_waiting");
        expect(waiting.text).toBe("> **Background tasks** · `1 done` · `2 running`");
        const s = (bridge as any).sessions.get(sessionID);
        expect(s.bufferedBackgroundResults).toHaveLength(1);
        expect(activeChildren.size).toBe(2);

        const flushed = await drainStream((await model.doStream({
          prompt: [userMsg(mode.drainBlock)],
          headers,
        } as any)).stream);
        expect(flushed.rawFinish).toBe("end_turn");
        expect(sentPrompts).toHaveLength(1);
        const sent = promptText(sentPrompts[0]);
        expect(sent).toContain("Flush result one");
        expect(sent).toContain(mode.marker);
        expect(s.batchFlushTimer).toBeUndefined();
        expect(s.pendingBatchFlush).toBeFalsy();
        expect(s.bufferedBackgroundResults).toBeUndefined();
        expect(syntheticCalls).toHaveLength(0);
      });
    }
  });
});

describe("subagent batch waiting status blockquote", () => {
  type WaitingTask = { readonly sessionID?: string; readonly agent?: string; readonly description?: string };

  const bgBlock = (childID: string) =>
    `<background-result kind="subagent" sessionID="${childID}" state="completed">Result ${childID}</background-result>`;
  const header = (finished: number, running: number) => `> **Background tasks** · \`${finished} done\` · \`${running} running\``;

  const renderWaiting = async (
    projectID: string,
    completedIDs: readonly string[],
    runningTasks: readonly WaitingTask[],
    options: { readonly includeList?: boolean } = {},
  ): Promise<{ readonly text: string; readonly rawFinish?: string }> => {
    const ownedChildren = new Set([...completedIDs, ...runningTasks.flatMap((task) => (task.sessionID ? [task.sessionID] : []))]);
    const activeTasks = (exclude: readonly string[]) => runningTasks.filter((task) => !task.sessionID || !exclude.includes(task.sessionID));
    const fakeBroker: any = makeFakeBroker({
      owned: ownedChildren,
      extra: {
        hasOtherActiveRuns: (_parent: string, exclude: readonly string[]) => activeTasks(exclude).length > 0,
        countOtherActiveRuns: (_parent: string, exclude: readonly string[]) => activeTasks(exclude).length,
        ...(options.includeList === false ? {} : {
          listOtherActiveRuns: (_parent: string, exclude: readonly string[]) => activeTasks(exclude),
        }),
      },
    });
    let result: { readonly text: string; readonly rawFinish?: string } = { text: "" };
    await withReloadBridge(projectID, async (bridge) => {
      const model = bridge.createLanguageModel("gemini-4-neon");
      const res = await drainStream((await model.doStream({
        prompt: completedIDs.map((id) => userMsg(bgBlock(id))),
        headers: headersFor(`ses_parent_${projectID}`),
      } as unknown as BridgeStreamInput)).stream);
      result = { text: res.text, rawFinish: res.rawFinish };
    }, { opts: { subagentBroker: fakeBroker } });
    return result;
  };

  test.each([
    {
      name: "renders a standard multi-sibling waiting blockquote with native clickable session chips",
      projectID: "waiting_standard",
      completedIDs: ["ses_done_1", "ses_done_2"],
      tasks: [
        { sessionID: "ses_d6454e598ffe37QvTqLesuvW01", agent: "explore", description: "Trace auth flow" },
        { sessionID: "ses_d6454e598ffe37QvTqLesuvW02", agent: "explore", description: "Inspect config" },
        { sessionID: "ses_d6454e598ffe37QvTqLesuvW03", agent: "general", description: "Check tests" },
      ],
      lines: [
        header(2, 3),
        ">",
        "> - `ses_d6454e598ffe37QvTqLesuvW01`",
        "> - `ses_d6454e598ffe37QvTqLesuvW02`",
        "> - `ses_d6454e598ffe37QvTqLesuvW03`",
      ],
    },
    {
      name: "renders native session chips even when description and agent are absent",
      projectID: "waiting_native_no_metadata",
      completedIDs: ["ses_done_1"],
      tasks: [
        { sessionID: "ses_d6454e598ffe37QvTqLesuvN01" },
        { sessionID: "ses_d6454e598ffe37QvTqLesuvN02", agent: "   ", description: " \t\n " },
      ],
      lines: [header(1, 2), ">", "> - `ses_d6454e598ffe37QvTqLesuvN01`", "> - `ses_d6454e598ffe37QvTqLesuvN02`"],
    },
    {
      name: "collapses whitespace and escapes markdown characters in plain waiting titles",
      projectID: "waiting_escape",
      completedIDs: ["ses_done_1"],
      tasks: [{ sessionID: "ses_escape", agent: "explore", description: "  Fix\t(parens) [b] *e* _u_ `c` $100 \\ <t> #1 ~a~ | !\n  now   " }],
      lines: [header(1, 1), ">", "> - explore: Fix (parens) \\[b\\] \\*e\\* \\_u\\_ \\`c\\` \\$100 \\\\ \\<t\\> \\#1 \\~a\\~ \\| \\!…"],
    },
    {
      name: "truncates plain waiting titles to 60 code points before escaping",
      projectID: "waiting_truncate",
      completedIDs: ["ses_done_1"],
      tasks: [
        { sessionID: "ses_trunc_plain", agent: "explore", description: `${"a".repeat(60)}extra` },
        { sessionID: "ses_trunc_escape", agent: "explore", description: `${"x".repeat(58)}[tail` },
        { sessionID: "ses_trunc_exact", agent: "explore", description: "b".repeat(60) },
        { sessionID: "ses_trunc_emoji", agent: "explore", description: "😀".repeat(61) },
      ],
      lines: [header(1, 4), ">", `> - explore: ${"a".repeat(50)}…`, `> - explore: ${"x".repeat(50)}…`, `> - explore: ${"b".repeat(50)}…`, `> - explore: ${"😀".repeat(50)}…`],
    },
  ])("$name", async ({ projectID, completedIDs, tasks, lines }) => {
    const result = await renderWaiting(projectID, completedIDs, tasks);
    expect(result.rawFinish).toBe("subagent_batch_waiting");
    expect(result.text).toBe(lines.join("\n"));
  });

  test("caps visible waiting items at five and reports remaining count", async () => {
    const tasks: WaitingTask[] = Array.from({ length: 7 }, (_, index) => ({
      sessionID: `ses_d6454e598ffe37QvTqLesuvCap${index + 1}`,
      agent: "explore",
      description: `Task ${index + 1}`,
    }));
    const result = await renderWaiting("waiting_cap", ["ses_done_1", "ses_done_2"], tasks);
    expect(result.rawFinish).toBe("subagent_batch_waiting");
    expect(result.text).toBe([
      header(2, 7),
      ">",
      ...tasks.slice(0, 5).map((task) => `> - \`${task.sessionID}\``),
      "> - + 2 more",
    ].join("\n"));
  });

  test("falls back to plain titles, agent names, and header-only output", async () => {
    const invalidSessionIDs = await renderWaiting("waiting_invalid_ids", ["ses_done_1"], [
      { agent: "explore", description: "Missing session id" },
      { sessionID: "ses_short", agent: "explore", description: "Short session id" },
      { sessionID: "ses_abcdefghij_klmnopqrstu", agent: "explore", description: "Underscore session id" },
      { sessionID: `ses_${"a".repeat(130)}`, agent: "explore", description: "Overlong session id" },
      { sessionID: "bad id!", agent: "explore", description: "Invalid session id" },
    ]);
    expect(invalidSessionIDs.rawFinish).toBe("subagent_batch_waiting");
    expect(invalidSessionIDs.text).toBe([
      header(1, 5),
      ">",
      "> - explore: Missing session id",
      "> - explore: Short session id",
      "> - explore: Underscore session id",
      "> - explore: Overlong session id",
      "> - explore: Invalid session id",
    ].join("\n"));

    const agentFallbacks = await renderWaiting("waiting_agent_fallbacks", ["ses_done_1"], [
      { sessionID: "ses_agent_fallback", agent: "reviewer", description: "   " },
      { sessionID: "ses_agent_fallback_2", agent: "general", description: "" },
    ]);
    expect(agentFallbacks.rawFinish).toBe("subagent_batch_waiting");
    expect(agentFallbacks.text).toBe([
      header(1, 2),
      ">",
      "> - reviewer",
      "> - general",
    ].join("\n"));

    const blankTitles = await renderWaiting("waiting_blank_titles", ["ses_done_1"], [
      { sessionID: "ses_blank_1", agent: "   ", description: "  \t\n " },
      { agent: "", description: "\t" },
    ]);
    expect(blankTitles.rawFinish).toBe("subagent_batch_waiting");
    expect(blankTitles.text).toBe(header(1, 2));

    const partialMock = await renderWaiting("waiting_partial_mock", ["ses_done_1"], [
      { sessionID: "ses_partial_1", agent: "explore", description: "Partial one" },
      { sessionID: "ses_partial_2", agent: "explore", description: "Partial two" },
    ], { includeList: false });
    expect(partialMock.rawFinish).toBe("subagent_batch_waiting");
    expect(partialMock.text).toBe(header(1, 2));
  });
});

describe("OpenCode v2.6.5 empty-stop guards", () => {
  const drainParts = async (stream: ReadableStream<any>) => {
    const parts: any[] = [];
    const textDeltas: string[] = [];
    let rawFinish: string | undefined;
    let unifiedFinish: string | undefined;
    let finishMeta: any;
    let finishUsage: any;
    const reader = stream.getReader();
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      parts.push(next.value);
      if (next.value?.type === "text-delta" && typeof next.value.delta === "string") textDeltas.push(next.value.delta);
      if (next.value?.type === "finish") {
        rawFinish = next.value.finishReason?.raw;
        unifiedFinish = next.value.finishReason?.unified;
        finishMeta = next.value.providerMetadata;
        finishUsage = next.value.usage;
      }
    }
    return { parts, text: textDeltas.join(""), rawFinish, unifiedFinish, finishMeta, finishUsage };
  };

  test("emits visible LOCAL_META status text with unified stop for suppressed and waiting subagent returns", async () => {
    const ownedChildren = new Set(["ses_child_wait_1", "ses_child_wait_2", "ses_child_suppressed"]);
    const activeChildren = new Set(["ses_child_wait_2"]);
    const suppressCancelled = new Set(["ses_child_suppressed"]);
    const settledChildren = new Set<string>();
    const suppressionReasons = new Map<string, "reload" | "active" | undefined>();
    const fakeBroker: any = makeFakeBroker({
      owned: ownedChildren,
      active: activeChildren,
      suppressed: suppressCancelled,
      settled: settledChildren,
    });
    await withReloadBridge("proj_v265_local_status", async (bridge) => {
      const model = bridge.createLanguageModel("gemini-4-neon");
      const run = async (sessionID: string, prompt: any[]) => await drainParts(
        (await model.doStream({ prompt, headers: headersFor(sessionID) } as unknown as BridgeStreamInput)).stream,
      );
      const assertLocalStatusStop = (res: Awaited<ReturnType<typeof drainParts>>, rawFinish: string, text: string) => {
        expect(res.rawFinish).toBe(rawFinish);
        expect(res.unifiedFinish).toBe("stop");
        expect(res.text).toBe(text);
        expect(res.text.trim().length).toBeGreaterThan(0);
        const textStart = res.parts.find((p) => p?.type === "text-start");
        const textDelta = res.parts.find((p) => p?.type === "text-delta");
        expect(textStart?.providerMetadata?.["agy-client"]?.localStatus).toBe(true);
        expect(textDelta?.delta).toBe(text);
        expect(res.finishMeta?.["agy-client"]?.localStatus).toBe(true);
        expect(res.finishUsage?.inputTokens?.total).toBeUndefined();
        expect(res.finishUsage?.inputTokens?.noCache).toBeUndefined();
        expect(res.finishUsage?.inputTokens?.cacheRead).toBeUndefined();
        expect(res.finishUsage?.outputTokens?.total).toBeUndefined();
      };

      const bgCancelled = '<background-result kind="subagent" sessionID="ses_child_suppressed" state="cancelled">Cancelled</background-result>';
      const suppressed = await run("ses_v265_suppressed", [userMsg(bgCancelled)]);
      assertLocalStatusStop(suppressed, "subagent_background_suppressed", "> **Background task** · `cancelled`\n> Cancelled earlier.");

      fakeBroker.cancelledNoticeSuppressionReason = (childId: string) => suppressionReasons.get(childId);

      suppressionReasons.set("ses_child_reload", "reload");
      const bgReload = '<background-result kind="subagent" sessionID="ses_child_reload" state="cancelled">Cancelled</background-result>';
      const suppressedReload = await run("ses_v265_suppressed_reload", [userMsg(bgReload)]);
      assertLocalStatusStop(
        suppressedReload,
        "subagent_background_suppressed",
        "> **Background task** · `resuming`\n> Interrupted by a plugin reload or server restart; resuming automatically.",
      );

      suppressionReasons.set("ses_child_active", "active");
      const bgActive = '<background-result kind="subagent" sessionID="ses_child_active" state="cancelled">Cancelled</background-result>';
      const suppressedActive = await run("ses_v265_suppressed_active", [userMsg(bgActive)]);
      assertLocalStatusStop(suppressedActive, "subagent_background_suppressed", "> **Background task** · `running`\n> Still running in the background.");

      settledChildren.add("ses_child_duplicate");
      const bgDuplicate = '<background-result kind="subagent" sessionID="ses_child_duplicate" state="completed">Done</background-result>';
      const suppressedDuplicate = await run("ses_v265_suppressed_duplicate", [userMsg(bgDuplicate)]);
      assertLocalStatusStop(suppressedDuplicate, "subagent_background_suppressed", "> **Background task** · `already shown`\n> Update was already shown above.");

      const flushSession = "ses_v265_flushed";
      const s = (bridge as any).getOrCreateSession(flushSession);
      s.pendingBatchFlush = true;
      const flushed = await run(flushSession, [userMsg("[opencode-agy-client:batch-flush]")]);
      assertLocalStatusStop(flushed, "subagent_batch_flushed", "> **Background task** · `already shown`\n> Update was already shown above.");

      const bgWaiting = '<background-result kind="subagent" sessionID="ses_child_wait_1" state="completed">Wait result</background-result>';
      const waiting = await run("ses_v265_waiting", [userMsg(bgWaiting)]);
      assertLocalStatusStop(waiting, "subagent_batch_waiting", "> **Background tasks** · `1 done` · `1 running`");
    }, { opts: { subagentBroker: fakeBroker } });
  });

  test("formats suppressed background status blockquotes with native session chips, escaping, pluralization, and plain fallbacks", async () => {
    const suppressedReasons = new Map<string, "reload" | "active" | "cancelled">();
    const settledChildren = new Set<string>();
    const fakeBroker: any = makeFakeBroker({ reasons: suppressedReasons, settled: settledChildren });
    await withReloadBridge("proj_v265_suppressed_blockquotes", async (bridge) => {
      const model = bridge.createLanguageModel("gemini-4-neon");
      const bgBlock = (attrs: string) => `<background-result kind="subagent" ${attrs}>Done</background-result>`;
      const run = async (sessionID: string, messages: string[]) => drainParts(
        (await model.doStream({ prompt: messages.map((text) => userMsg(text)), headers: headersFor(sessionID) } as unknown as BridgeStreamInput)).stream,
      );
      type Scenario = {
        readonly sessionID: string;
        readonly reasons?: ReadonlyArray<readonly [string, "reload" | "active" | "cancelled"]>;
        readonly settled?: readonly string[];
        readonly messages: readonly string[];
        readonly expectedFinish: string;
        readonly expectedText: string;
        readonly notContain?: string;
        readonly flush?: boolean;
      };
      const scenarios: readonly Scenario[] = [
        {
          sessionID: "ses_q_reload_with_desc",
          reasons: [["ses_d6454e598ffe37QvTqLesuvS01", "reload"]],
          messages: [bgBlock('sessionID="ses_d6454e598ffe37QvTqLesuvS01" state="cancelled" description="Fix (parens) [b] *e* _u_ `c` $100 \\ <t #1 ~a~ | !"')],
          expectedFinish: "subagent_background_suppressed",
          expectedText: "> **Background task** · `resuming`\n> Interrupted by a plugin reload or server restart; resuming automatically.\n>\n> - `ses_d6454e598ffe37QvTqLesuvS01`",
        },
        {
          sessionID: "ses_q_active_with_desc",
          reasons: [["ses_d6454e598ffe37QvTqLesuvS02", "active"]],
          messages: [bgBlock('sessionID="ses_d6454e598ffe37QvTqLesuvS02" state="cancelled" description="Inspect config"')],
          expectedFinish: "subagent_background_suppressed",
          expectedText: "> **Background task** · `running`\n> Still running in the background.\n>\n> - `ses_d6454e598ffe37QvTqLesuvS02`",
        },
        {
          sessionID: "ses_q_cancelled_with_desc",
          reasons: [["ses_d6454e598ffe37QvTqLesuvS03", "cancelled"], ["ses_d6454e598ffe37QvTqLesuvS04", "cancelled"]],
          messages: [
            bgBlock('sessionID="ses_d6454e598ffe37QvTqLesuvS03" state="cancelled" description="Trace auth flow"'),
            bgBlock('sessionID="ses_d6454e598ffe37QvTqLesuvS04" state="cancelled" description="Fix (parens) [b]"'),
          ],
          expectedFinish: "subagent_background_suppressed",
          expectedText: "> **Background tasks** · `cancelled`\n> Cancelled earlier.\n>\n> - `ses_d6454e598ffe37QvTqLesuvS03`\n> - `ses_d6454e598ffe37QvTqLesuvS04`",
        },
        {
          sessionID: "ses_q_cancelled_dedupe",
          reasons: [["ses_d6454e598ffe37QvTqLesuvS05", "cancelled"]],
          messages: [
            bgBlock('sessionID="ses_d6454e598ffe37QvTqLesuvS05" state="cancelled" description="Only once"'),
            bgBlock('sessionID="ses_d6454e598ffe37QvTqLesuvS05" state="cancelled" description="Second ignored"'),
          ],
          expectedFinish: "subagent_background_suppressed",
          expectedText: "> **Background task** · `cancelled`\n> Cancelled earlier.\n>\n> - `ses_d6454e598ffe37QvTqLesuvS05`",
        },
        {
          sessionID: "ses_q_duplicate_with_desc",
          settled: ["ses_d6454e598ffe37QvTqLesuvS06"],
          messages: [bgBlock('sessionID="ses_d6454e598ffe37QvTqLesuvS06" state="completed" description="Already done"')],
          expectedFinish: "subagent_background_suppressed",
          expectedText: "> **Background task** · `already shown`\n> Update was already shown above.\n>\n> - `ses_d6454e598ffe37QvTqLesuvS06`",
        },
        {
          sessionID: "ses_q_without_description",
          reasons: [["ses_d6454e598ffe37QvTqLesuvS07", "active"]],
          messages: [bgBlock('sessionID="ses_d6454e598ffe37QvTqLesuvS07" state="cancelled"')],
          expectedFinish: "subagent_background_suppressed",
          expectedText: "> **Background task** · `running`\n> Still running in the background.\n>\n> - `ses_d6454e598ffe37QvTqLesuvS07`",
        },
        {
          sessionID: "ses_q_plain_fallback",
          reasons: [["ses_plain_reload", "reload"]],
          messages: [bgBlock('sessionID="ses_plain_reload" state="cancelled" description="Fix (parens) [b] *e* _u_ `c` $100 \\ <t #1 ~a~ | !"')],
          expectedFinish: "subagent_background_suppressed",
          expectedText: "> **Background task** · `resuming`\n> Interrupted by a plugin reload or server restart; resuming automatically.\n>\n> - Fix (parens) \\[b\\] \\*e\\* \\_u\\_ \\`c\\` \\$100 \\\\ \\<t \\#1 \\~a\\~ \\| \\!",
        },
        {
          sessionID: "ses_q_plain_without_description",
          reasons: [["ses_plain_no_desc", "active"]],
          messages: [bgBlock('sessionID="ses_plain_no_desc" state="cancelled"')],
          expectedFinish: "subagent_background_suppressed",
          expectedText: "> **Background task** · `running`\n> Still running in the background.",
          notContain: "> - ",
        },
        {
          sessionID: "ses_q_batch_flushed_blockquote",
          flush: true,
          messages: ["[opencode-agy-client:batch-flush]"],
          expectedFinish: "subagent_batch_flushed",
          expectedText: "> **Background task** · `already shown`\n> Update was already shown above.",
        },
      ];
      for (const tc of scenarios) {
        for (const [id, reason] of tc.reasons ?? []) suppressedReasons.set(id, reason);
        for (const id of tc.settled ?? []) settledChildren.add(id);
        if (tc.flush) (bridge as Loose).getOrCreateSession(tc.sessionID).pendingBatchFlush = true;
        const result = await run(tc.sessionID, [...tc.messages]);
        expect(result.rawFinish).toBe(tc.expectedFinish);
        expect(result.text).toBe(tc.expectedText);
        if (tc.notContain !== undefined) expect(result.text).not.toContain(tc.notContain);
      }
    }, { opts: { subagentBroker: fakeBroker } });
  });

  test("strips same-prompt cancelled blocks superseded by a later completed block even without a broker, and keeps a cancelled block after completion", async () => {
    const storage = createReloadTestStorage();
    const sentPrompts: any[][] = [];
    await withReloadBridge("proj_superseded_cancelled", async (bridge) => {
      installFakeAcp(bridge, sentPrompts, {
        acpSessionId: "acp-superseded-1",
        proc: makeBatchProc(sentPrompts, { notifyCancel: () => {} }),
      });
      const model = bridge.createLanguageModel("gemini-4-neon");
      const bg = (sessionID: string, state: string, text: string) => `<background-result kind="subagent" sessionID="${sessionID}" state="${state}">${text}</background-result>`;

      const session1 = "ses_superseded_completed";
      const key1 = `opencode-agy-client:suppressed-bg:${session1}`;
      let result = await drainParts((await model.doStream({
        prompt: [
          userMsg(bg("ses_child_super", "cancelled", "Stale cancelled one")),
          userMsg(bg("ses_child_super", "cancelled", "Stale cancelled two")),
          userMsg(bg("ses_child_super", "completed", "Completing result superseded")),
        ],
        headers: { "x-opencode-request-kind": "primary", "x-opencode-session-id": session1 },
      } as any)).stream);
      expect(result.rawFinish).toBe("end_turn");
      expect(sentPrompts.length).toBe(1);
      let sentText = promptText(sentPrompts[0]);
      expect(sentText).toContain("Completing result superseded");
      expect(sentText).not.toContain("Stale cancelled one");
      expect(sentText).not.toContain("Stale cancelled two");
      expect(storage.data.get(key1)).toEqual({ "ses_child_super:cancelled": 2 });

      sentPrompts.length = 0;
      const session2 = "ses_cancelled_after_completed";
      const key2 = `opencode-agy-client:suppressed-bg:${session2}`;
      result = await drainParts((await model.doStream({
        prompt: [
          userMsg(bg("ses_child_super2", "completed", "Completing result first")),
          userMsg(bg("ses_child_super2", "cancelled", "Later genuine cancellation")),
        ],
        headers: { "x-opencode-request-kind": "primary", "x-opencode-session-id": session2 },
      } as any)).stream);
      expect(result.rawFinish).toBe("end_turn");
      expect(sentPrompts.length).toBe(1);
      sentText = promptText(sentPrompts[0]);
      expect(sentText).toContain("Completing result first");
      expect(sentText).toContain("Later genuine cancellation");
      expect((storage.data.get(key2) as any)?.["ses_child_super2:cancelled"]).toBeUndefined();
    }, { storage });
  });

  test("delivers batched background results once without duplicate delta handoff when LOCAL_META replies stay in priorPrompt", async () => {
    const sentPrompts: any[][] = [];
    const activeChildren = new Set(["ses_b1", "ses_b2", "ses_b3"]);
    const fakeBroker = makeFakeBroker({ owned: ["ses_b1", "ses_b2", "ses_b3"], active: activeChildren });
    await withReloadBridge("proj_v265_batch_local", async (bridge) => {
      let sessionState: "live" | "fresh" = "live";
      installFakeAcp(bridge, sentPrompts, { acpSessionId: "acp-v265-batch-1", sessionState: () => sessionState });
      const model = bridge.createLanguageModel("gemini-4-neon");
      const sessionID = "ses_v265_batch_preserved";
      const headers = headersFor(sessionID);
      const assistantAcp = (text: string) => ({
        role: "assistant",
        content: [{ type: "text", text }],
        providerMetadata: { "agy-client": { acp: true } },
      });
      const assistantLocal = (text: string) => ({
        role: "assistant",
        content: [{ type: "text", text, providerMetadata: { "agy-client": { localStatus: true } } }],
        providerMetadata: { "agy-client": { localStatus: true } },
      });
      const bg1 = '<background-result kind="subagent" sessionID="ses_b1" state="completed">Batch result one</background-result>';
      const bg2 = '<background-result kind="subagent" sessionID="ses_b2" state="completed">Batch result two</background-result>';
      const bg3 = '<background-result kind="subagent" sessionID="ses_b3" state="completed">Batch result three</background-result>';

      const history: any[] = [userMsg("Launch three subagents")];
      const t1 = await drainParts((await model.doStream({ prompt: [...history], headers } as any)).stream);
      expect(t1.rawFinish).toBe("end_turn");
      history.push(assistantAcp("Launched all three."));
      sentPrompts.length = 0;

      activeChildren.delete("ses_b1");
      history.push(userMsg(bg1));
      const t2 = await drainParts((await model.doStream({ prompt: [...history], headers } as any)).stream);
      expect(t2.rawFinish).toBe("subagent_batch_waiting");
      expect(t2.unifiedFinish).toBe("stop");
      expect(t2.text).toBe("> **Background tasks** · `1 done` · `2 running`");
      expect(sentPrompts.length).toBe(0);
      history.push(assistantLocal(t2.text));

      activeChildren.delete("ses_b2");
      history.push(userMsg(bg2));
      const t3 = await drainParts((await model.doStream({ prompt: [...history], headers } as any)).stream);
      expect(t3.rawFinish).toBe("subagent_batch_waiting");
      expect(t3.unifiedFinish).toBe("stop");
      expect(t3.text).toBe("> **Background tasks** · `2 done` · `1 running`");
      expect(sentPrompts.length).toBe(0);
      history.push(assistantLocal(t3.text));

      activeChildren.delete("ses_b3");
      history.push(userMsg(bg3));
      const t4 = await drainParts((await model.doStream({ prompt: [...history], headers } as any)).stream);
      expect(t4.rawFinish).toBe("end_turn");
      expect(sentPrompts.length).toBe(1);
      const combined = promptText(sentPrompts[0]);
      expect(combined.split("Batch result one").length - 1).toBe(1);
      expect(combined.split("Batch result two").length - 1).toBe(1);
      expect(combined.split("Batch result three").length - 1).toBe(1);
      expect(combined).not.toContain("[Context from external-provider turns");

      // Fresh handoff path also strips flushed background results from priorPrompt.
      sentPrompts.length = 0;
      const freshHeaders = headersFor("ses_v265_batch_fresh");
      activeChildren.add("ses_b2");
      const f1 = await drainParts((await model.doStream({ prompt: [userMsg(bg1)], headers: freshHeaders } as any)).stream);
      expect(f1.rawFinish).toBe("subagent_batch_waiting");
      expect(f1.unifiedFinish).toBe("stop");
      expect(f1.text).toBe("> **Background tasks** · `1 done` · `1 running`");
      activeChildren.delete("ses_b2");
      sessionState = "fresh";
      const f2 = await drainParts(
        (await model.doStream({
          prompt: [userMsg("Start fresh"), assistantAcp("Working"), userMsg(bg1), assistantLocal(f1.text), userMsg(bg2)],
          headers: freshHeaders,
        } as any)).stream,
      );
      expect(f2.rawFinish).toBe("end_turn");
      expect(sentPrompts.length).toBe(1);
      const freshCombined = promptText(sentPrompts[0]);
      expect(freshCombined.split("Batch result one").length - 1).toBe(1);
      expect(freshCombined.split("Batch result two").length - 1).toBe(1);
    }, { opts: { subagentBroker: fakeBroker } });
  });

  test("permission auto-continue emits LOCAL_META text only when no visible output was emitted", async () => {
    const syntheticCalls: any[] = [];
    await withReloadBridge("proj_v265_perm_continue", async (bridge) => {
      let onPrompt: (s: any) => void = () => {};
      installFakeAcp(bridge, [], {
        acpSessionId: "acp-v265-perm-1",
        prompt: (s) => {
          onPrompt(s);
          return { stopReason: "end_turn" };
        },
      });
      const model = bridge.createLanguageModel("gemini-4-neon");
      const notice = "Permission request was declined; continuing automatically with another approach.";
      const denial = { kind: "blocked" as const, tool: "shell", summary: "blocked command", reason: "Policy rejected" };

      // 1. Zero prior visible output emits LOCAL_META notice before stop finish.
      onPrompt = (s) => {
        s.activeTurn.lastPermissionDenial = denial;
        s.activeTurn.hasTextAfterLastPermissionDenial = false;
      };
      const rEmpty = await drainParts(
        (await model.doStream({ prompt: [userMsg("run cmd")], headers: { "x-opencode-request-kind": "primary", "x-opencode-session-id": "ses_v265_perm_empty" } } as any)).stream,
      );
      await new Promise((r) => setImmediate(r));
      expect(rEmpty.unifiedFinish).toBe("stop");
      expect(rEmpty.text).toBe(notice);
      const localStart = rEmpty.parts.find((p) => p?.type === "text-start");
      expect(localStart?.providerMetadata?.["agy-client"]?.localStatus).toBe(true);
      expect(syntheticCalls.length).toBe(1);

      // 2. Prior tool call suppresses extra LOCAL_META notice.
      onPrompt = (s) => {
        (bridge as any).handleAcpUpdate(s, { sessionUpdate: "tool_call", toolCallId: "tc_1", name: "read_file", rawInput: { path: "a.ts" } });
        s.activeTurn.lastPermissionDenial = denial;
        s.activeTurn.hasTextAfterLastPermissionDenial = false;
      };
      const rTool = await drainParts(
        (await model.doStream({ prompt: [userMsg("inspect then run")], headers: { "x-opencode-request-kind": "primary", "x-opencode-session-id": "ses_v265_perm_tool" } } as any)).stream,
      );
      await new Promise((r) => setImmediate(r));
      expect(rTool.unifiedFinish).toBe("stop");
      expect(rTool.text).not.toContain(notice);
      expect(syntheticCalls.length).toBe(2);

      // 3. Prior streamed non-whitespace text suppresses extra LOCAL_META notice even before microtask flush.
      onPrompt = (s) => {
        (bridge as any).handleAcpUpdate(s, { sessionUpdate: "agent_message_chunk", content: { text: "Checking options." } });
        s.activeTurn.lastPermissionDenial = denial;
        s.activeTurn.hasTextAfterLastPermissionDenial = false;
      };
      const rText = await drainParts(
        (await model.doStream({ prompt: [userMsg("check then run")], headers: { "x-opencode-request-kind": "primary", "x-opencode-session-id": "ses_v265_perm_text" } } as any)).stream,
      );
      await new Promise((r) => setImmediate(r));
      expect(rText.unifiedFinish).toBe("stop");
      expect(rText.text).toBe("Checking options.");
      expect(rText.text).not.toContain(notice);
      expect(syntheticCalls.length).toBe(3);
    }, { ctx: { session: { synthetic: async (input: any) => { syntheticCalls.push(input); } } } });
  });

  test("mid-stream plugin_disposed with zero visible output and non-aborted signal emits LOCAL_META text before stop finish", async () => {
    const runCase = async (opts: { emitText?: boolean; abort?: boolean; rejectPrompt?: boolean }) => {
      let result: any;
      await withReloadBridge("proj_v265_disposed", async (bridge) => {
        let releasePrompt!: () => void;
        const gate = new Promise<void>((resolve) => { releasePrompt = resolve; });
        let currentSession: any;
        const fakeProc = makeBatchProc([], {
          notifyCancel: () => {},
          prompt: async () => {
            if (opts.emitText) {
              (bridge as any).handleAcpUpdate(currentSession, { sessionUpdate: "agent_message_chunk", content: { text: "Partial reply" } });
            }
            await gate;
            if (opts.rejectPrompt) throw new Error("Socket closed during reload");
            return { stopReason: "end_turn" };
          },
        });
        installFakeAcp(bridge, [], { acpSessionId: "acp-v265-disposed", proc: fakeProc, onEnsure: (s) => { currentSession = s; } });
        const ac = new AbortController();
        const model = bridge.createLanguageModel("gemini-4-neon");
        const { stream } = await model.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
          headers: headersFor("ses_v265_disposed"),
          abortSignal: ac.signal,
        } as any);
        const drained = drainParts(stream);
        await new Promise((r) => setImmediate(r));
        (bridge as any).disposed = true;
        if (opts.abort) ac.abort();
        releasePrompt();
        result = await drained;
      });
      return result;
    };

    const notice = "> **Antigravity** · `reloading`\n> Plugin is reloading. This session will resume automatically.";

    const emptyResolved = await runCase({});
    expect(emptyResolved.rawFinish).toBe("plugin_disposed");
    expect(emptyResolved.unifiedFinish).toBe("stop");
    expect(emptyResolved.text).toBe(notice);
    expect(emptyResolved.parts.find((p) => p?.type === "text-start")?.providerMetadata?.["agy-client"]?.localStatus).toBe(true);
    expect(emptyResolved.finishMeta?.["agy-client"]?.localStatus).toBe(true);

    const emptyRejected = await runCase({ rejectPrompt: true });
    expect(emptyRejected.rawFinish).toBe("plugin_disposed");
    expect(emptyRejected.unifiedFinish).toBe("stop");
    expect(emptyRejected.text).toBe(notice);
    expect(emptyRejected.finishMeta?.["agy-client"]?.localStatus).toBe(true);

    const withOutput = await runCase({ emitText: true });
    expect(withOutput.rawFinish).toBe("plugin_disposed");
    expect(withOutput.unifiedFinish).toBe("stop");
    expect(withOutput.text).toBe("Partial reply");
    expect(withOutput.text).not.toContain(notice);

    const aborted = await runCase({ abort: true });
    expect(aborted.rawFinish).toBe("plugin_disposed");
    expect(aborted.unifiedFinish).toBe("stop");
    expect(aborted.text).toBe("");
  });

  test("zero-LLM immediate streams emit no synthetic token usage and preserve lastContextUsed", async () => {
    const ownedChildren = new Set(["ses_child_wait_1", "ses_child_wait_2", "ses_child_suppressed"]);
    const activeChildren = new Set(["ses_child_wait_2"]);
    const suppressCancelled = new Set(["ses_child_suppressed"]);
    const settledChildren = new Set<string>();
    const fakeBroker = makeFakeBroker({ owned: ownedChildren, active: activeChildren, suppressed: suppressCancelled, settled: settledChildren });
    await withReloadBridge("proj_v265_no_synthetic_usage", async (bridge) => {
      const model = bridge.createLanguageModel("gemini-4-neon");
      const orchestratorModel = bridge.createLanguageModel("orchestrator");
      const ctxUsed = 199_366;
      const seedSession = (sessionID: string) => {
        const s = (bridge as any).getOrCreateSession(sessionID);
        s.lastContextUsed = ctxUsed;
        return s;
      };
      const assertNoSyntheticUsage = (res: Awaited<ReturnType<typeof drainParts>>, rawFinish: string, sessionID: string) => {
        expect(res.rawFinish).toBe(rawFinish);
        expect(res.finishUsage?.inputTokens?.total).toBeUndefined();
        expect(res.finishUsage?.inputTokens?.noCache).toBeUndefined();
        expect(res.finishUsage?.inputTokens?.cacheRead).toBeUndefined();
        expect(res.finishUsage?.outputTokens?.total).toBeUndefined();
        expect((bridge as any).getOrCreateSession(sessionID).lastContextUsed).toBe(ctxUsed);
      };
      const run = async (
        sessionID: string,
        prompt: any[],
        options: { headers?: Record<string, string>; abortSignal?: AbortSignal } = {},
        streamModel: any = model,
      ) => drainParts(
        (await streamModel.doStream({
          prompt,
          headers: { ...headersFor(sessionID), ...(options.headers ?? {}) },
          ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
        } as any)).stream,
      );

      const localSession = "ses_v265_usage_local";
      seedSession(localSession);
      bridge.setPendingCommandReply(localSession, "status", "Local status reply");
      assertNoSyntheticUsage(await run(localSession, [userMsg("/status")]), "local_command", localSession);

      const suppressedSession = "ses_v265_usage_suppressed";
      seedSession(suppressedSession);
      const bgCancelled = '<background-result kind="subagent" sessionID="ses_child_suppressed" state="cancelled">Cancelled</background-result>';
      assertNoSyntheticUsage(await run(suppressedSession, [userMsg(bgCancelled)]), "subagent_background_suppressed", suppressedSession);

      const flushSession = "ses_v265_usage_flushed";
      seedSession(flushSession).pendingBatchFlush = true;
      assertNoSyntheticUsage(await run(flushSession, [userMsg("[opencode-agy-client:batch-flush]")]), "subagent_batch_flushed", flushSession);

      const waitingSession = "ses_v265_usage_waiting";
      seedSession(waitingSession);
      const bgWaiting = '<background-result kind="subagent" sessionID="ses_child_wait_1" state="completed">Wait result</background-result>';
      assertNoSyntheticUsage(await run(waitingSession, [userMsg(bgWaiting)]), "subagent_batch_waiting", waitingSession);

      const orchestratorSession = "ses_v265_usage_orchestrator";
      seedSession(orchestratorSession);
      assertNoSyntheticUsage(
        await run(orchestratorSession, [userMsg("Hello")], { headers: { "x-opencode-agent": "orchestrator" } }, orchestratorModel),
        "orchestrator_model_disallowed",
        orchestratorSession,
      );

      const abortedSession = "ses_v265_usage_aborted";
      seedSession(abortedSession);
      const ac = new AbortController();
      ac.abort();
      const abortedRes = await run(abortedSession, [userMsg("Hello")], { abortSignal: ac.signal });
      assertNoSyntheticUsage(abortedRes, "error", abortedSession);
      expect(abortedRes.unifiedFinish).toBe("error");
    }, { opts: { subagentBroker: fakeBroker } });
  });
});

describe("subagent restored context and suppressed background counts", () => {
  test("resumed turns list active OpenCode subagents and omit the block when live or empty", async () => {
    const sentPrompts: any[][] = [];
    const activeByParent = new Map<string, Array<{ sessionID: string; agent: string; description: string }>>();
    const fakeBroker = makeFakeBroker({
      extra: { listActiveRuns: (parentSessionID: string) => activeByParent.get(parentSessionID) ?? [] },
    });
    await withReloadBridge("proj_active_runs", async (bridge) => {
      let nextSessionState: "live" | "resumed" | "fresh" = "live";
      installFakeAcp(bridge, sentPrompts, { acpSessionId: "acp-active-runs-1", sessionState: () => nextSessionState });
      const model = bridge.createLanguageModel("gemini-4-neon");

      activeByParent.set("ses_resumed_active", [
        { sessionID: "ses_child_active", agent: "explore", description: "Check the logs" },
      ]);
      nextSessionState = "resumed";
      const r1 = await drainStream(
        (await model.doStream({
          prompt: [userMsg("Continue the task")],
          headers: headersFor("ses_resumed_active"),
        } as any)).stream,
      );
      expect(r1.rawFinish).toBe("end_turn");
      expect(sentPrompts.length).toBe(1);
      const resumedText = promptText(sentPrompts[0]);
      expect(resumedText).toContain("[OpenCode active subagents: 1 running]");
      expect(resumedText).toContain("ses_child_active");
      expect(resumedText).toContain("explore");
      expect(resumedText).toContain("Check the logs");
      expect(resumedText).toContain("[End OpenCode active subagents]");

      sentPrompts.length = 0;
      activeByParent.set("ses_live_active", [
        { sessionID: "ses_child_live", agent: "explore", description: "Live task" },
      ]);
      nextSessionState = "live";
      const r2 = await drainStream(
        (await model.doStream({
          prompt: [userMsg("Continue live")],
          headers: headersFor("ses_live_active"),
        } as any)).stream,
      );
      expect(r2.rawFinish).toBe("end_turn");
      expect(sentPrompts.length).toBe(1);
      expect(promptText(sentPrompts[0])).not.toContain("[OpenCode active subagents:");

      sentPrompts.length = 0;
      activeByParent.delete("ses_resumed_empty");
      nextSessionState = "resumed";
      const r3 = await drainStream(
        (await model.doStream({
          prompt: [userMsg("Continue resumed empty")],
          headers: headersFor("ses_resumed_empty"),
        } as any)).stream,
      );
      expect(r3.rawFinish).toBe("end_turn");
      expect(sentPrompts.length).toBe(1);
      expect(promptText(sentPrompts[0])).not.toContain("[OpenCode active subagents:");
    }, { opts: { subagentBroker: fakeBroker } });
  });

  test("reconciles active subagents and injects them on fresh and restart-resume turns", async () => {
    const sentPrompts: any[][] = [];
    const activeByParent = new Map<string, Array<{ sessionID: string; agent: string; description: string }>>();
    const reconcileCalls: string[] = [];
    const fakeBroker = makeFakeBroker({
      extra: {
        reconcileActiveRuns: async (parentSessionID: string) => {
          reconcileCalls.push(parentSessionID);
          await Promise.resolve();
          activeByParent.set(parentSessionID, [
            { sessionID: `ses_child_${parentSessionID}`, agent: "explore", description: `reconciled ${parentSessionID}` },
          ]);
        },
        listActiveRuns: (parentSessionID: string) => activeByParent.get(parentSessionID) ?? [],
      },
    });
    await withReloadBridge("proj_reconcile_active_runs", async (bridge) => {
      let nextSessionState: "live" | "resumed" | "fresh" = "fresh";
      installFakeAcp(bridge, sentPrompts, { acpSessionId: "acp-reconcile-active-1", sessionState: () => nextSessionState });
      const model = bridge.createLanguageModel("gemini-4-neon");

      nextSessionState = "fresh";
      const fresh = await drainStream((await model.doStream({
        prompt: [userMsg("Start fresh work")],
        headers: headersFor("ses_fresh_reconcile"),
      } as any)).stream);
      expect(fresh.rawFinish).toBe("end_turn");
      expect(reconcileCalls).toEqual(["ses_fresh_reconcile"]);
      const freshText = promptText(sentPrompts[0]);
      expect(freshText).toContain("[OpenCode active subagents: 1 running]");
      expect(freshText).toContain("ses_child_ses_fresh_reconcile");
      expect(freshText).toContain("reconciled ses_fresh_reconcile");

      sentPrompts.length = 0;
      reconcileCalls.length = 0;
      nextSessionState = "live";
      const restart = await drainStream((await model.doStream({
        prompt: [userMsg("The server restarted while you were working. Continue from where you left off without repeating completed work.")],
        headers: headersFor("ses_restart_reconcile"),
      } as any)).stream);
      expect(restart.rawFinish).toBe("subagent_restart_waiting");
      expect(restart.unifiedFinish).toBe("stop");
      expect(sentPrompts.length).toBe(0);
      expect(reconcileCalls).toEqual(["ses_restart_reconcile"]);
      expect(restart.text).toContain("> **Background task** · `1 running`");
      expect(restart.text).toContain("reconciled ses\\_restart\\_reconcile");
    }, { opts: { subagentBroker: fakeBroker } });
  });

  test("injects active subagents on live reload-resume notices, unannounced resumed runs, and awaits hydration before filtering", async () => {
    const sentPrompts: any[][] = [];
    const activeByParent = new Map<string, Array<{ sessionID: string; agent: string; description: string }>>();
    const origins = new Map<string, "reload" | "restart">();
    const unannounced = new Set<string>();
    const announcedCalls: Array<{ parentID: string; childIDs: string[] }> = [];
    const hydratedSuppressed = new Set<string>();
    let hydrationCalls = 0;
    const fakeBroker = makeFakeBroker({
      owned: ["ses_hydrated_1"],
      suppressed: hydratedSuppressed,
      extra: {
        waitForHydration: async () => {
          hydrationCalls += 1;
          await Promise.resolve();
          hydratedSuppressed.add("ses_hydrated_1");
        },
        listActiveRuns: (parentSessionID: string) => activeByParent.get(parentSessionID) ?? [],
        hasUnannouncedResumedRuns: (parentSessionID: string) => unannounced.has(parentSessionID),
        resumedRunOrigin: (childID: string) => origins.get(childID),
        markResumedRunsAnnounced: (parentSessionID: string, childIDs: readonly string[]) => {
          announcedCalls.push({ parentID: parentSessionID, childIDs: [...childIDs] });
          unannounced.delete(parentSessionID);
        },
      },
    });
    await withReloadBridge("proj_reload_awareness", async (bridge) => {
      installFakeAcp(bridge, sentPrompts, { acpSessionId: "acp-reload-awareness-1", sessionState: () => "live" });
      const model = bridge.createLanguageModel("gemini-4-neon");

      const userText = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] });

      // 4. Reload resume notice mixed with user text on a live session injects active subagents with reload origin.
      activeByParent.set("ses_live_reload_notice", [{ sessionID: "ses_child_reload", agent: "general", description: "Resume reload work" }]);
      origins.set("ses_child_reload", "reload");
      const rReload = await drainStream((await model.doStream({
        prompt: [userText("[OpenCode plugin reloaded; continue from where you left off.]\nCheck progress.")],
        headers: headersFor("ses_live_reload_notice"),
      })).stream);
      expect(rReload.rawFinish).toBe("end_turn");
      expect(sentPrompts.length).toBe(1);
      expect(promptText(sentPrompts[0])).toContain("[OpenCode active subagents: 1 running]");
      expect(promptText(sentPrompts[0])).toContain("- ses_child_reload (general, resumed after plugin reload): Resume reload work");

      // 5. Unannounced resumed run injects once on a live user turn, marks announced, and omits on the next live turn.
      sentPrompts.length = 0;
      activeByParent.set("ses_live_unannounced", [{ sessionID: "ses_child_unannounced", agent: "explore", description: "Background scan" }]);
      origins.set("ses_child_unannounced", "reload");
      unannounced.add("ses_live_unannounced");
      const rFirst = await drainStream((await model.doStream({
        prompt: [userText("Next question")],
        headers: headersFor("ses_live_unannounced"),
      })).stream);
      expect(rFirst.rawFinish).toBe("end_turn");
      expect(promptText(sentPrompts[0])).toContain("[OpenCode active subagents: 1 running]");
      expect(promptText(sentPrompts[0])).toContain("- ses_child_unannounced (explore, resumed after plugin reload): Background scan");
      expect(announcedCalls).toContainEqual({ parentID: "ses_live_unannounced", childIDs: ["ses_child_unannounced"] });

      sentPrompts.length = 0;
      const rSecond = await drainStream((await model.doStream({
        prompt: [
          userText("Next question"),
          { role: "assistant" as const, content: [{ type: "text" as const, text: "Acknowledged." }] },
          userText("Follow up"),
        ],
        headers: headersFor("ses_live_unannounced"),
      })).stream);
      expect(rSecond.rawFinish).toBe("end_turn");
      expect(promptText(sentPrompts[0])).not.toContain("[OpenCode active subagents:");

      // 6. doStream awaits broker.waitForHydration() before filterSettledBackgroundPrompt suppresses reload-cancelled notices.
      sentPrompts.length = 0;
      hydrationCalls = 0;
      hydratedSuppressed.clear();
      const rHydrate = await drainStream((await model.doStream({
        prompt: [userText('<background-result kind="subagent" sessionID="ses_hydrated_1" state="cancelled">Subagent cancelled</background-result>')],
        headers: headersFor("ses_hydration_gate"),
      })).stream);
      expect(hydrationCalls).toBe(1);
      expect(rHydrate.rawFinish).toBe("subagent_background_suppressed");
      expect(sentPrompts.length).toBe(0);
    }, { opts: { subagentBroker: fakeBroker } });
  });

  const withRestartGateBridge = async (
    args: {
      readonly projectID: string;
      readonly childID: string;
      readonly description: string;
      readonly graceMs?: number;
    },
    fn: (env: {
      readonly bridge: AgySessionBridge;
      readonly model: ReturnType<AgySessionBridge["createLanguageModel"]>;
      readonly state: { active: boolean; pending: boolean; findCalls: number; ensureCalls: number; reconcileCalls: number; runningOnReconcile: boolean };
      readonly sentPrompts: any[][];
      readonly syntheticCalls: any[];
    }) => Promise<void> | void,
  ) => {
    const state = { active: false, pending: false, findCalls: 0, ensureCalls: 0, reconcileCalls: 0, runningOnReconcile: false };
    const sentPrompts: any[][] = [];
    const syntheticCalls: any[] = [];
    const task = { sessionID: args.childID, agent: "explore", description: args.description };
    const fakeBroker: any = makeFakeBroker({
      owned: [args.childID],
      extra: {
        hasOtherActiveRuns: () => state.active,
        listOtherActiveRuns: () => (state.active ? [task] : []),
        countOtherActiveRuns: () => (state.active ? 1 : 0),
        reconcileActiveRuns: async () => {
          state.reconcileCalls += 1;
          if (state.runningOnReconcile) state.active = true;
        },
        listActiveRuns: () => (state.active ? [task] : []),
        hasActiveRuns: () => state.active,
        findPendingParentSubagentWork: async () => {
          state.findCalls += 1;
          return state.pending ? [task] : [];
        },
      },
    });
    await withReloadBridge(args.projectID, async (bridge) => {
      installFakeAcp(bridge, sentPrompts, {
        acpSessionId: "acp-restart-gate-1",
        onEnsure: () => { state.ensureCalls += 1; },
      });
      await fn({ bridge, model: bridge.createLanguageModel("gemini-4-neon"), state, sentPrompts, syntheticCalls });
    }, {
      ctx: { session: { synthetic: async (input: any) => { syntheticCalls.push(input); } } },
      opts: {
        subagentBroker: fakeBroker,
        ...(args.graceMs !== undefined ? { batchFlushGraceMs: args.graceMs } : {}),
      },
    });
  };

  test("restart-resume prompt while a subagent is running waits with zero LLM calls, then background-result clears the deferred wait and runs once", async () => {
    const childID = "ses_d6454e598ffe37QvTqLesuvW99";
    await withRestartGateBridge({ projectID: "proj_restart_gate_active", childID, description: "Trace auth flow" }, async ({ bridge, model, state, sentPrompts }) => {
      state.active = true;
      state.pending = true;
      const parentID = "ses_restart_gate_active";
      const firstStream = (await model.doStream({
        prompt: [userMsg("The server restarted while you were working. Continue from where you left off without repeating completed work.")],
        headers: headersFor(parentID),
      } as any)).stream;
      const reader = firstStream.getReader();
      const chunks: any[] = [];
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        chunks.push(next.value);
      }
      const firstText = chunks.filter((c: any) => c?.type === "text-delta").map((c: any) => c.delta).join("");
      const finish = chunks.find((c: any) => c?.type === "finish");
      expect(finish?.finishReason?.raw).toBe("subagent_restart_waiting");
      expect(finish?.finishReason?.unified).toBe("stop");
      expect(finish?.usage?.totalTokens ?? 0).toBe(0);
      expect(firstText).toContain("> **Background task** · `1 running`");
      expect(firstText).toContain(`> - \`${childID}\``);
      expect(state.ensureCalls).toBe(0);
      expect(sentPrompts.length).toBe(0);
      const liveSession = (bridge as any).sessions.get(parentID);
      expect(liveSession?.deferredRestartWaiting).toBe(true);
      expect(liveSession?.deferredRestartTimer).toBeUndefined();

      state.active = false;
      state.pending = false;
      const bgBlock = `<background-result kind="subagent" sessionID="${childID}" state="completed">Result ${childID}</background-result>`;
      const second = await drainStream((await model.doStream({
        prompt: [userMsg(bgBlock)],
        headers: headersFor(parentID),
      } as any)).stream);
      expect(second.rawFinish).toBe("end_turn");
      expect(state.ensureCalls).toBe(1);
      expect(sentPrompts.length).toBe(1);
      expect(promptText(sentPrompts[0])).toContain(bgBlock);
      expect(liveSession?.deferredRestartWaiting).toBe(false);
      expect(liveSession?.deferredRestartTimer).toBeUndefined();
    });
  });

  test("restart fallback fires once without description when no background-result arrives within the grace window, then the bypassed turn proceeds without looping", async () => {
    const childID = "ses_d6454e598ffe37QvTqLesuvW98";
    await withRestartGateBridge({ projectID: "proj_restart_gate_fallback", childID, description: "Recently finished task", graceMs: 20 }, async ({ bridge, model, state, sentPrompts, syntheticCalls }) => {
      state.active = false;
      state.pending = true;
      const parentID = "ses_restart_gate_fallback";
      const waiting = await drainStream((await model.doStream({
        prompt: [userMsg("The server restarted while you were working. Continue from where you left off without repeating completed work.")],
        headers: headersFor(parentID),
      } as any)).stream);
      expect(waiting.rawFinish).toBe("subagent_restart_waiting");
      expect(waiting.text).toContain("> **Background task** · `1 running`");
      expect(state.ensureCalls).toBe(0);
      const liveSession = (bridge as any).sessions.get(parentID);
      expect(liveSession?.deferredRestartWaiting).toBe(true);
      expect(liveSession?.deferredRestartTimer).toBeDefined();

      await delay(80);
      expect(syntheticCalls.length).toBe(1);
      expect(syntheticCalls[0]?.sessionID).toBe(parentID);
      expect(syntheticCalls[0]?.text).toBe("The server restarted while you were working. Continue from where you left off without repeating completed work.");
      expect(syntheticCalls[0]?.description).toBeUndefined();
      expect(syntheticCalls[0]?.delivery).toBe("queue");
      expect(syntheticCalls[0]?.resume).toBe(true);
      expect(liveSession?.deferredRestartWaiting).toBe(false);
      expect(liveSession?.bypassNextRestartSubagentWait).toBe(true);

      const proceed = await drainStream((await model.doStream({
        prompt: [userMsg("The server restarted while you were working. Continue from where you left off without repeating completed work.")],
        headers: headersFor(parentID),
      } as any)).stream);
      expect(proceed.rawFinish).toBe("end_turn");
      expect(state.ensureCalls).toBe(1);
      expect(sentPrompts.length).toBe(1);
      expect(liveSession?.bypassNextRestartSubagentWait).toBe(false);
      expect(state.findCalls).toBe(1);
      await delay(40);
      expect(syntheticCalls.length).toBe(1);
    });
  });

  test("restart fallback reconciles before firing and aborts the duplicate synthetic prompt when the child became running during the grace window", async () => {
    const childID = "ses_d6454e598ffe37QvTqLesuvW96";
    await withRestartGateBridge({ projectID: "proj_restart_gate_reconcile_abort", childID, description: "Resumed running task", graceMs: 40 }, async ({ bridge, model, state, syntheticCalls }) => {
      state.active = false;
      state.pending = true;
      const parentID = "ses_restart_gate_reconcile_abort";
      const waiting = await drainStream((await model.doStream({
        prompt: [userMsg("The server restarted while you were working. Continue from where you left off without repeating completed work.")],
        headers: headersFor(parentID),
      } as any)).stream);
      expect(waiting.rawFinish).toBe("subagent_restart_waiting");
      const liveSession = (bridge as any).sessions.get(parentID);
      expect(liveSession?.deferredRestartWaiting).toBe(true);
      expect(liveSession?.deferredRestartTimer).toBeDefined();

      // The child session starts running in OpenCode before the 1.5s fallback timer fires.
      state.pending = false;
      state.runningOnReconcile = true;
      await delay(120);
      expect(state.reconcileCalls).toBeGreaterThanOrEqual(1);
      expect(state.active).toBe(true);
      expect(syntheticCalls.length).toBe(0);
      expect(liveSession?.deferredRestartWaiting).toBe(true);
      expect(liveSession?.deferredRestartTimer).toBeUndefined();

      // Once the child finishes, the deferred wait falls back to a single synthetic continuation.
      state.runningOnReconcile = false;
      state.active = false;
      bridge.notifySubagentRunsDrained(parentID);
      await delay(120);
      expect(syntheticCalls.length).toBe(1);
      expect(liveSession?.deferredRestartWaiting).toBe(false);
      expect(liveSession?.bypassNextRestartSubagentWait).toBe(true);
    });
  });

  test("real user prompt while a subagent is running is not blocked by the restart wait gate", async () => {
    const childID = "ses_d6454e598ffe37QvTqLesuvW97";
    await withRestartGateBridge({ projectID: "proj_restart_gate_user", childID, description: "Running task" }, async ({ bridge, model, state, sentPrompts }) => {
      state.active = true;
      state.pending = true;
      const result = await drainStream((await model.doStream({
        prompt: [userMsg("Please fix the failing test now")],
        headers: headersFor("ses_restart_gate_user"),
      } as any)).stream);
      expect(result.rawFinish).toBe("end_turn");
      expect(state.ensureCalls).toBe(1);
      expect(sentPrompts.length).toBe(1);
      expect(state.findCalls).toBe(0);
    });
  });

  test("real broker without session.active gates restart-resume prompt for a reused running child, then one background-result turn runs", async () => {
    const directory = process.cwd();
    const parentID = "ses_restart_real_broker";
    const childID = "ses_d5ac4c363ffeRawyg873Al17Vs";
    const now = Date.now();
    let releaseWait: (() => void) | undefined;
    const waitGate = new Promise<void>((resolve) => {
      releaseWait = resolve;
    });
    let childDone = false;
    const child: any = {
      id: childID,
      parentID,
      agent: "explore",
      title: "Reused running task",
      model: { providerID: "openai", id: "gpt-5.4" },
      location: { directory },
      metadata: { opencodeAgyClientSubagent: { parentSessionID: parentID, agent: "explore", description: "Reused running task", model: "openai/gpt-5.4" } },
      time: { created: now - 300_000, updated: now, busy: now - 5_000, idle: now - 260_000 },
      permissions: [],
    };
    const sessions = new Map<string, any>([
      [parentID, { id: parentID, agent: "build", model: { providerID: "agy-client", id: "gemini-3-pro" }, location: { directory }, permissions: [] }],
      [childID, child],
    ]);
    const brokerCtx: any = {
      storage: createReloadTestStorage(),
      session: {
        get: async ({ sessionID }: any) => sessions.get(sessionID),
        list: async () => ({ data: [child] }),
        context: async ({ sessionID }: any) => (sessionID === parentID ? [] : childDone ? [{ type: "assistant", finish: "stop", content: [{ type: "text", text: "done" }] }] : []),
        wait: async ({ sessionID }: any) => {
          if (sessionID === childID && !childDone) await waitGate;
        },
        prompt: async () => {},
        synthetic: async () => {},
        interrupt: async () => {},
        remove: async () => {},
        hook: async () => ({ dispose() {} }),
        // Deliberately no `active` method: production @opencode/plugin v2.6.7 does not provide one.
      },
      permission: { assert: async () => {}, list: async () => [], reply: async () => {}, hook: async () => ({ dispose() {} }) },
      tool: { hook: async () => ({ dispose() {} }) },
      agent: {
        list: async () => ({
          data: [
            { id: "build", mode: "primary", model: { providerID: "openai", id: "gpt-5.4" }, permissions: [] },
            { id: "explore", mode: "subagent", model: { providerID: "openai", id: "gpt-5.4" }, permissions: [{ action: "edit", resource: "*", effect: "deny" }] },
          ],
        }),
      },
      model: { list: async () => ({ data: [{ providerID: "openai", id: "gpt-5.4", type: "chat" }] }), default: async () => ({ data: { providerID: "openai", id: "gpt-5.4" } }) },
    };
    const broker = new SubagentBroker(brokerCtx, directory);
    const sentPrompts: any[][] = [];
    const syntheticCalls: any[] = [];
    let ensureCalls = 0;
    await withReloadBridge("proj_restart_real_broker", async (bridge) => {
      installFakeAcp(bridge, sentPrompts, {
        acpSessionId: "acp-restart-real-1",
        onEnsure: () => { ensureCalls += 1; },
      });
      const model = bridge.createLanguageModel("gemini-4-neon");
      const waiting = await drainStream(
        (await model.doStream({
          prompt: [userMsg(RESTART_PROMPT)],
          headers: headersFor(parentID),
        } as any)).stream,
      );
      expect(waiting.rawFinish).toBe("subagent_restart_waiting");
      expect(ensureCalls).toBe(0);
      expect(sentPrompts.length).toBe(0);
      expect(broker.hasActiveRuns(parentID)).toBe(true);

      const settledAt = Date.now();
      child.time = { created: now - 300_000, updated: settledAt, busy: settledAt - 20_000, idle: settledAt - 1_000 };
      childDone = true;
      releaseWait?.();
      const deadline = Date.now() + 2_000;
      while (broker.hasActiveRuns(parentID) && Date.now() < deadline) await delay(5);
      expect(broker.hasActiveRuns(parentID)).toBe(false);

      const bgBlock = `<background-result kind="subagent" sessionID="${childID}" state="completed">Result ${childID}</background-result>`;
      const second = await drainStream(
        (await model.doStream({
          prompt: [userMsg(bgBlock)],
          headers: headersFor(parentID),
        } as any)).stream,
      );
      expect(second.rawFinish).toBe("end_turn");
      expect(ensureCalls).toBe(1);
      expect(sentPrompts.length).toBe(1);
    }, {
      ctx: { session: { synthetic: async (input: any) => { syntheticCalls.push(input); } } },
      opts: { subagentBroker: broker },
    }).finally(async () => {
      childDone = true;
      releaseWait?.();
      await broker.dispose().catch(() => {});
    });
  });

  test("resumeInterruptedTurns skips the premature synthetic while subagents are active, arms the deferred wait, and falls back cleanly on drain without a background-result", async () => {
    const storage = createReloadTestStorage();
    const syntheticCalls: any[] = [];
    const parentID = "ses_resume_gate";
    const state = { active: true, reconcileCalls: 0 };
    const fakeBroker: any = makeFakeBroker({
      extra: {
        hasOtherActiveRuns: () => state.active,
        reconcileActiveRuns: async (id: string) => {
          if (id === parentID) state.reconcileCalls += 1;
        },
        listActiveRuns: (id: string) => (id === parentID && state.active ? [{ sessionID: "ses_child_resume_gate", agent: "explore", description: "Gated task" }] : []),
        hasActiveRuns: (id: string) => id === parentID && state.active,
      },
    });
    await withReloadBridge("proj_resume_gate", async (bridge) => {
      const storageKey = (bridge as any).interruptedTurnsStorageKey() as string;
      storage.data.set(storageKey, { savedAt: Date.now(), reason: "shutdown", sessions: [parentID] });
      await bridge.resumeInterruptedTurns({ retryDelaysMs: [], jitterMaxMs: 0, settleTimeoutMs: 10 });
      expect(state.reconcileCalls).toBeGreaterThan(0);
      expect(syntheticCalls.length).toBe(0);
      expect(storage.data.has(storageKey)).toBe(false);
      const liveSession = (bridge as any).sessions.get(parentID);
      expect(liveSession?.deferredRestartWaiting).toBe(true);
      expect(liveSession?.deferredRestartNoticeText).toBe(RESTART_PROMPT);

      state.active = false;
      bridge.notifySubagentRunsDrained(parentID);
      await delay(80);
      expect(syntheticCalls.length).toBe(1);
      expect(syntheticCalls[0]?.sessionID).toBe(parentID);
      expect(syntheticCalls[0]?.text).toBe(RESTART_PROMPT);
      expect(syntheticCalls[0]?.description).toBeUndefined();
      expect(liveSession?.deferredRestartWaiting).toBe(false);
      expect(liveSession?.bypassNextRestartSubagentWait).toBe(true);
    }, {
      storage,
      ctx: {
        session: {
          get: async ({ sessionID }: any) => ({ id: sessionID, model: { providerID: "agy-client" } }),
          wait: async () => {},
          context: async () => [],
          synthetic: async (input: any) => { syntheticCalls.push(input); },
        },
      },
      opts: { subagentBroker: fakeBroker, batchFlushGraceMs: 20 },
    });
  });

  test("suppressed reload-cancelled background notices stay stripped across turns and fresh handoffs without resetting", async () => {
    const sentPrompts: any[][] = [];
    const storage = createReloadTestStorage();
    const suppressCancelled = new Set<string>(["ses_A"]);
    const settledAvailable = new Map<string, number>();
    let resetCalls = 0;
    let bridgeRevokeCalls = 0;
    let brokerRevokeCalls = 0;
    const fakeBroker: any = makeFakeBroker({
      suppressed: suppressCancelled,
      extra: {
        consumeSettledChildIds: (ids: readonly string[]) => {
          const out = new Set<string>();
          for (const id of ids) {
            const n = settledAvailable.get(id) ?? 0;
            if (n > 0) {
              out.add(id);
              if (n === 1) settledAvailable.delete(id);
              else settledAvailable.set(id, n - 1);
            }
          }
          return out;
        },
        listActiveRuns: () => [],
        revokeSession: async () => { brokerRevokeCalls += 1; },
      },
    });
    await withReloadBridge("proj_suppressed_regression", async (bridge) => {
      const proc1 = makeBatchProc(sentPrompts);
      const proc2 = makeBatchProc(sentPrompts);
      let nextState: "live" | "resumed" | "fresh" = "live";
      let nextAcp = "acp-regression-1";
      let nextProc: any = proc1;
      (bridge as any).ensureAcpSession = async (s: any, modelId: string) => {
        s.proc = nextProc;
        s.acpSessionId = nextAcp;
        s.lastModelId = modelId;
        return { proc: nextProc, acpSessionId: nextAcp, sessionState: nextState };
      };
      (bridge as any).inspectExternalHistory = async () => ({
        hasExternalHistory: false,
        trailingExternalAssistantCount: 0,
        contextList: [],
      });
      const originalResetSession = bridge.resetSession.bind(bridge);
      (bridge as any).resetSession = async (...args: any[]) => {
        resetCalls += 1;
        return originalResetSession(...(args as [string, any?]));
      };
      const originalRevokeSessionCapabilities = (bridge as any).revokeSessionCapabilities.bind(bridge);
      (bridge as any).revokeSessionCapabilities = async (...args: any[]) => {
        bridgeRevokeCalls += 1;
        return originalRevokeSessionCapabilities(...args);
      };

      const model = bridge.createLanguageModel("gemini-4-neon");
      const sessionID = "ses_d7e7c8c1bffe8CWvO31IN08IzY";
      const suppressedKey = `opencode-agy-client:suppressed-bg:${sessionID}`;
      const userTextMsg = (content: string) => ({ role: "user", content });
      const assistantMsg = (text: string) => ({
        role: "assistant",
        content: [{ type: "text", text }],
        providerMetadata: { "agy-client": { acp: true } },
      });
      const runTurnWith = async (id: string, prompt: any[]) =>
        drainStream((await model.doStream({ prompt: [...prompt], headers: headersFor(id) } as Loose)).stream);
      const runTurn = (prompt: any[]) => runTurnWith(sessionID, prompt);
      const expectNoRevokes = () => {
        expect(resetCalls).toBe(0);
        expect(bridgeRevokeCalls).toBe(0);
        expect(brokerRevokeCalls).toBe(0);
      };
      const bgCancelled1 =
        '<background-result kind="subagent" sessionID="ses_A" state="cancelled">Subagent cancelled</background-result>';
      const bgCompleted =
        '<background-result kind="subagent" sessionID="ses_A" state="completed">Completing result</background-result>';
      const bgCancelled2 =
        '<background-result kind="subagent" sessionID="ses_A" state="cancelled">Second genuine cancellation</background-result>';

      // 1. Turn 1 completes and saves history checkpoints.
      const history: any[] = [userMsg("Start the task")];
      let result = await runTurn(history);
      expect(result.rawFinish).toBe("end_turn");
      expect(sentPrompts.length).toBe(1);
      history.push(assistantMsg("Turn one reply"));

      // 2. Reload-cancelled notice arrives and is suppressed with a persisted count.
      sentPrompts.length = 0;
      result = await runTurn([...history, userTextMsg(bgCancelled1)]);
      expect(result.rawFinish).toBe("subagent_background_suppressed");
      expect(sentPrompts.length).toBe(0);
      expect(storage.data.get(suppressedKey)).toEqual({ "ses_A:cancelled": 1 });
      expect((bridge as any).sessions.get(sessionID).suppressedBackgroundCounts?.get("ses_A:cancelled")).toBe(1);
      expectNoRevokes();
      history.push(userTextMsg(bgCancelled1));

      // 3. User message still containing the earlier cancelled notice runs after stripping it.
      suppressCancelled.delete("ses_A");
      sentPrompts.length = 0;
      history.push(userMsg("Please continue with the task."));
      result = await runTurn(history);
      expect(result.rawFinish).toBe("end_turn");
      expect(sentPrompts.length).toBe(1);
      let sentText = promptText(sentPrompts[0]);
      expect(sentText).toContain("Please continue with the task.");
      expect(sentText).not.toContain("Subagent cancelled");
      expect(sentText).not.toContain("ses_A");
      expectNoRevokes();
      expect((bridge as any).sessions.get(sessionID).acpSessionId).toBe("acp-regression-1");
      expect(storage.data.get(suppressedKey)).toEqual({ "ses_A:cancelled": 1 });
      history.push(assistantMsg("Turn two reply"));

      // 4. Turn after the assistant reply keeps the cancelled notice in priorPrompt; it is stripped before history sync.
      sentPrompts.length = 0;
      history.push(userMsg("Next request"));
      result = await runTurn(history);
      expect(result.rawFinish).toBe("end_turn");
      expect(sentPrompts.length).toBe(1);
      sentText = promptText(sentPrompts[0]);
      expect(sentText).toContain("Next request");
      expect(sentText).not.toContain("Subagent cancelled");
      expect(sentText).not.toContain("ses_A");
      expectNoRevokes();
      expect((bridge as any).sessions.get(sessionID).acpSessionId).toBe("acp-regression-1");
      expect(storage.data.get(suppressedKey)).toEqual({ "ses_A:cancelled": 1 });
      history.push(assistantMsg("Turn three reply"));

      // 6. Fresh ACP session handoff while the cancelled notice sits in priorPrompt omits it.
      sentPrompts.length = 0;
      nextState = "fresh";
      nextAcp = "acp-regression-2";
      nextProc = proc2;
      history.push(userMsg("Fresh handoff request"));
      result = await runTurn(history);
      nextState = "live";
      expect(result.rawFinish).toBe("end_turn");
      expect(sentPrompts.length).toBe(1);
      sentText = promptText(sentPrompts[0]);
      expect(sentText).toContain("[Conversation handoff from earlier turns in this OpenCode session (plain text only)]");
      expect(sentText).toContain("Fresh handoff request");
      expect(sentText).not.toContain("Subagent cancelled");
      expect(sentText).not.toContain("ses_A");
      expectNoRevokes();
      expect((bridge as any).sessions.get(sessionID).acpSessionId).toBe("acp-regression-2");
      history.push(assistantMsg("Turn four reply"));

      // 5a. A later completed result for the same child is delivered normally.
      sentPrompts.length = 0;
      history.push(userMsg(bgCompleted));
      result = await runTurn(history);
      expect(result.rawFinish).toBe("end_turn");
      expect(sentPrompts.length).toBe(1);
      sentText = promptText(sentPrompts[0]);
      expect(sentText).toContain("Completing result");
      expect(sentText).not.toContain("Subagent cancelled");
      expectNoRevokes();
      expect(storage.data.get(suppressedKey)).toEqual({ "ses_A:cancelled": 1 });
      history.push(assistantMsg("Turn five reply"));

      // 5b. A later genuine cancellation for the same child is delivered while occurrence #1 stays stripped.
      sentPrompts.length = 0;
      history.push(userMsg(bgCancelled2));
      result = await runTurn(history);
      expect(result.rawFinish).toBe("end_turn");
      expect(sentPrompts.length).toBe(1);
      sentText = promptText(sentPrompts[0]);
      expect(sentText).toContain("Second genuine cancellation");
      expect(sentText).not.toContain("Subagent cancelled");
      expectNoRevokes();
      expect((bridge as any).sessions.get(sessionID).acpSessionId).toBe("acp-regression-2");
      expect(storage.data.get(suppressedKey)).toEqual({ "ses_A:cancelled": 1 });
      history.push(assistantMsg("Turn six reply"));

      // 7a. Explicit consumeSettledChildIds persists its suppressed count across the next user turn.
      const explicitSessionID = "ses_explicit_consumed";
      const explicitKey = `opencode-agy-client:suppressed-bg:${explicitSessionID}`;
      const bgExplicit =
        '<background-result kind="subagent" sessionID="ses_B" state="cancelled">Explicit cancel notice</background-result>';
      sentPrompts.length = 0;
      result = await runTurnWith(explicitSessionID, [userMsg("Explicit start")]);
      expect(result.rawFinish).toBe("end_turn");
      expect(sentPrompts.length).toBe(1);
      sentPrompts.length = 0;
      settledAvailable.set("ses_B", 1);
      result = await runTurnWith(explicitSessionID, [userMsg("Explicit start"), assistantMsg("Explicit reply"), userMsg(bgExplicit)]);
      expect(result.rawFinish).toBe("subagent_background_suppressed");
      expect(sentPrompts.length).toBe(0);
      expect(storage.data.get(explicitKey)).toEqual({ "ses_B:cancelled": 1 });
      expect(settledAvailable.has("ses_B")).toBe(false);
      sentPrompts.length = 0;
      result = await runTurnWith(explicitSessionID, [
        userMsg("Explicit start"),
        assistantMsg("Explicit reply"),
        userMsg(bgExplicit),
        userMsg("Continue after explicit cancel"),
      ]);
      expect(result.rawFinish).toBe("end_turn");
      expect(sentPrompts.length).toBe(1);
      sentText = promptText(sentPrompts[0]);
      expect(sentText).toContain("Continue after explicit cancel");
      expect(sentText).not.toContain("Explicit cancel notice");
      expect(sentText).not.toContain("ses_B");
      expectNoRevokes();

      // 7b. Revert clears suppressed counts so a future genuine cancellation is not swallowed.
      const revertSessionID = "ses_reverted";
      const revertKey = `opencode-agy-client:suppressed-bg:${revertSessionID}`;
      const bgRevert =
        '<background-result kind="subagent" sessionID="ses_C" state="cancelled">Reverted cancel notice</background-result>';
      suppressCancelled.add("ses_C");
      result = await runTurnWith(revertSessionID, [userMsg("Revert start"), assistantMsg("Revert reply"), userMsg(bgRevert)]);
      expect(result.rawFinish).toBe("subagent_background_suppressed");
      expect(storage.data.get(revertKey)).toEqual({ "ses_C:cancelled": 1 });
      const resetsBeforeRevert = resetCalls;
      await bridge.handleRevertCommitted(revertSessionID);
      expect(resetCalls).toBe(resetsBeforeRevert + 1);
      expect(storage.data.has(revertKey)).toBe(false);
      expect((bridge as any).sessions.get(revertSessionID).suppressedBackgroundCounts).toBeUndefined();
      suppressCancelled.delete("ses_C");
      sentPrompts.length = 0;
      result = await runTurnWith(revertSessionID, [userMsg("New start after revert"), userMsg(bgRevert)]);
      expect(result.rawFinish).toBe("end_turn");
      expect(sentPrompts.length).toBe(1);
      sentText = promptText(sentPrompts[0]);
      expect(sentText).toContain("Reverted cancel notice");
    }, { storage, opts: { subagentBroker: fakeBroker } });
  });
});

// ---------------------------------------------------------------------------
// Tear Property-Based Tests — Tool Canonicalization, Forms, Code Mode Config & Instructions
// ---------------------------------------------------------------------------

const hex8Gen = gen
  .array(gen.constantFrom(..."0123456789abcdefABCDEF"), { minLength: 8, maxLength: 8 })
  .map((chars) => chars.join(""));

const pluginMcpServerGen = gen.constantFrom(
  "code",
  "opencode-code-mode",
  "opencode_code_mode",
  "opencode-skill",
  "opencode_skill",
  "opencode-worktree",
  "opencode_worktree",
  "opencode-subagent",
  "opencode_subagent",
  "opencode-delegate",
  "opencode_delegate",
);

const thirdPartyMcpServerGen = gen.constantFrom("custom", "github", "postgres", "my-mcp");

propTest(
  "canonicalizePluginMcpToolName, unwrapLazyMcpToolCall, and isBlockedSubagentName strip 8-hex suffixes idempotently",
  property(
    gen.record({
      pluginServer: pluginMcpServerGen,
      thirdPartyServer: thirdPartyMcpServerGen,
      hex8: hex8Gen,
      mcpPrefix: gen.constantFrom("", "mcp_"),
      tool: gen.constantFrom("execute", "run", "load", "worktree_create", "query"),
      badSuffix: gen.constantFrom("1234567", "123456789", "zzzzzzzz"),
      args: gen.oneOf(
        gen.constant(undefined),
        gen.constant(null),
        gen.record({ key: gen.constantFrom("a", "b") }),
      ),
    }),
    ({ pluginServer, thirdPartyServer, hex8, mcpPrefix, tool, badSuffix, args }) => {
      const hashedPlugin = `${mcpPrefix}${pluginServer}_${hex8}_${tool}`;
      const expectedPlugin = `${mcpPrefix}${pluginServer}_${tool}`;
      const canonical = canonicalizePluginMcpToolName(hashedPlugin);
      expect(canonical).toBe(expectedPlugin);
      expect(canonicalizePluginMcpToolName(canonical)).toBe(canonical);

      // Bare server name with 8-hex suffix (end-of-string boundary)
      const bareHashed = `${mcpPrefix}${pluginServer}_${hex8}`;
      expect(canonicalizePluginMcpToolName(bareHashed)).toBe(`${mcpPrefix}${pluginServer}`);

      // Non-8-hex suffixes and third-party servers are preserved unchanged
      const badHashed = `${mcpPrefix}${pluginServer}_${badSuffix}_${tool}`;
      expect(canonicalizePluginMcpToolName(badHashed)).toBe(badHashed);
      const thirdPartyHashed = `${mcpPrefix}${thirdPartyServer}_${hex8}_${tool}`;
      expect(canonicalizePluginMcpToolName(thirdPartyHashed)).toBe(thirdPartyHashed);

      // unwrapLazyMcpToolCall strips 8-hex suffixes on plugin servers and preserves third-party names
      const unwrappedPlugin = unwrapLazyMcpToolCall("call_mcp_tool", {
        ServerName: `${pluginServer}_${hex8}`,
        ToolName: tool,
        Arguments: args,
      });
      expect(unwrappedPlugin).toEqual({
        effectiveName: `mcp_${pluginServer}_${tool}`,
        effectiveInput: args ?? {},
        unwrapped: true,
      });

      const unwrappedThirdParty = unwrapLazyMcpToolCall("call_mcp_tool", {
        ServerName: `${thirdPartyServer}_${hex8}`,
        ToolName: tool,
        Arguments: args,
      });
      expect(unwrappedThirdParty).toEqual({
        effectiveName: `mcp_${thirdPartyServer}_${hex8}_${tool}`,
        effectiveInput: args ?? {},
        unwrapped: true,
      });

      const nonWrapper = unwrapLazyMcpToolCall("read_file", { Path: "README.md" });
      expect(nonWrapper).toEqual({
        effectiveName: "read_file",
        effectiveInput: { Path: "README.md" },
        unwrapped: false,
      });

      // isBlockedSubagentName blocks subagent/delegate/worktree servers with arbitrary 8-hex suffixes
      const blockedServer =
        pluginServer.includes("subagent") || pluginServer.includes("delegate") || pluginServer.includes("worktree");
      if (blockedServer) {
        expect(isBlockedSubagentName(`${pluginServer}_${hex8}`)).toBe(true);
        expect(isBlockedSubagentName("any_tool", `${pluginServer}_${hex8}`)).toBe(true);
        if (pluginServer.includes("-")) {
          expect(isBlockedSubagentName(`mcp_${pluginServer}_${hex8}_${tool}`)).toBe(true);
        }
      }
      expect(isBlockedSubagentName(`${thirdPartyServer}_${hex8}_${tool}`, thirdPartyServer)).toBe(false);
    },
  )
    .example([
      {
        pluginServer: "code",
        thirdPartyServer: "custom",
        hex8: "f5437ac6",
        mcpPrefix: "mcp_",
        tool: "execute",
        badSuffix: "1234567",
        args: { key: "a" },
      },
    ])
    .example([
      {
        pluginServer: "opencode-subagent",
        thirdPartyServer: "custom",
        hex8: "ddd60268",
        mcpPrefix: "mcp_",
        tool: "run",
        badSuffix: "123456789",
        args: undefined,
      },
    ])
    .example([
      {
        pluginServer: "opencode-worktree",
        thirdPartyServer: "github",
        hex8: "31d11329",
        mcpPrefix: "",
        tool: "worktree_create",
        badSuffix: "zzzzzzzz",
        args: null,
      },
    ]),
);

propTest(
  "isCodeModeToolName, resolveWorktreeToolKind, and normalizeToolDisplayName enforce anchored matching and display mappings",
  property(
    gen.record({
      hex8: hex8Gen,
      validCodeMode: gen.constantFrom(
        "code_execute",
        "mcp_code_execute",
        "opencode-code-mode",
        "mcp_opencode-code-mode_execute",
        "opencode_code_mode_execute",
        "antigravity.opencode_execute",
        "opencode_execute",
      ),
      hashedCodeMode: gen.constantFrom("code", "mcp_code", "opencode-code-mode", "mcp_opencode-code-mode"),
      nonCodeMode: gen.constantFrom(
        "my_code_execute",
        "code_execute_extra",
        "prefix_opencode-code-mode",
        "opencode_execute_v2",
        "mcp_custom_code_execute",
        "execute",
      ),
      worktreePair: gen.constantFrom(
        { suffix: "worktree_list", expected: "list" as const },
        { suffix: "worktree_create", expected: "create" as const },
        { suffix: "worktree_remove", expected: "remove" as const },
        { suffix: "session_move", expected: "session_move" as const },
      ),
      builtinPair: gen.constantFrom(
        { raw: "ask_question", expected: "ask question" },
        { raw: "ASK_QUESTION", expected: "ask question" },
        { raw: "run_command", expected: "shell" },
        { raw: "read_file", expected: "read" },
        { raw: "edit_file", expected: "edit" },
        { raw: "update_steps", expected: "steps" },
        { raw: "exit_plan_mode", expected: "plan handoff" },
      ),
    }),
    ({ hex8, validCodeMode, hashedCodeMode, nonCodeMode, worktreePair, builtinPair }) => {
      expect(isCodeModeToolName(validCodeMode)).toBe(true);
      expect(normalizeToolDisplayName(validCodeMode)).toBe("execute");

      const hashedCm = `${hashedCodeMode}_${hex8}_execute`;
      expect(isCodeModeToolName(hashedCm)).toBe(true);
      expect(normalizeToolDisplayName(hashedCm)).toBe("execute");

      expect(isCodeModeToolName(nonCodeMode)).toBe(false);

      const wtName = `mcp_opencode-worktree_${hex8}_${worktreePair.suffix}`;
      expect(resolveWorktreeToolKind(wtName)).toBe(worktreePair.expected);
      expect(resolveWorktreeToolKind(`mcp_opencode-worktree_${hex8}_other`)).toBeUndefined();

      expect(normalizeToolDisplayName(builtinPair.raw)).toBe(builtinPair.expected);
      expect(normalizeToolDisplayName(`mcp_opencode-skill_${hex8}_load`)).toBe("skill");
      expect(normalizeToolDisplayName(`mcp_opencode-subagent_${hex8}_run`)).toBe("subagent");
    },
  ).example([
    {
      hex8: "f5437ac6",
      validCodeMode: "mcp_code_execute",
      hashedCodeMode: "mcp_code",
      nonCodeMode: "my_code_execute",
      worktreePair: { suffix: "session_move", expected: "session_move" },
      builtinPair: { raw: "ask_question", expected: "ask question" },
    },
  ]),
);

propTest(
  "normalizeToolInput and deriveToolTitle preserve toolSummary without overwriting existing description",
  property(
    gen.record({
      displayName: gen.constantFrom("shell", "read", "grep", "glob", "edit", "write", "webfetch", "websearch", "custom"),
      summary: gen.constantFrom("Run unit tests", "Inspect config file", "Search workspace symbols"),
      pad: gen.constantFrom("", "  "),
      existingDesc: gen.option(gen.constantFrom("Existing description", "Keep me", "")),
      startLine: gen.int({ min: 1, max: 20 }),
      lineSpan: gen.int({ min: 0, max: 20 }),
      genericTitle: gen.constantFrom(true, false),
    }),
    ({ displayName, summary, pad, existingDesc, startLine, lineSpan, genericTitle }) => {
      const paddedSummary = `${pad}${summary}${pad}`;
      const raw: Record<string, unknown> = {
        toolSummary: paddedSummary,
        ...(existingDesc !== undefined ? { description: existingDesc } : {}),
        ...(displayName === "shell" ? { CommandLine: "bun test", WaitMsBeforeAsync: 5000 } : {}),
        ...(displayName === "read" ? { Path: "src/index.ts", StartLine: startLine, EndLine: startLine + lineSpan } : {}),
      };

      const normalized = normalizeToolInput(raw, displayName) as Record<string, unknown>;
      expect("toolSummary" in normalized).toBe(false);
      if (existingDesc === undefined) {
        expect(normalized.description).toBe(summary);
      } else {
        expect(normalized.description).toBe(existingDesc);
      }
      if (displayName === "shell") {
        expect(normalized.command).toBe("bun test");
        expect("CommandLine" in normalized).toBe(false);
        expect("WaitMsBeforeAsync" in normalized).toBe(false);
      }
      if (displayName === "read") {
        expect(normalized.path).toBe("src/index.ts");
        expect(normalized.offset).toBe(startLine);
        expect(normalized.limit).toBe(lineSpan + 1);
        expect("StartLine" in normalized).toBe(false);
        expect("EndLine" in normalized).toBe(false);
      }

      const explicitTitle = "Explicit custom title";
      const title = deriveToolTitle(
        {
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          name: "run_command",
          title: genericTitle ? "Run run_command" : explicitTitle,
          rawInput: { toolSummary: paddedSummary },
        },
        displayName,
      );
      expect(title.length).toBeGreaterThan(0);
      expect(title.length).toBeLessThanOrEqual(120);
      expect(title).toBe(genericTitle ? summary : explicitTitle);
    },
  )
    .example([
      {
        displayName: "shell",
        summary: "Run unit tests",
        pad: "  ",
        existingDesc: undefined,
        startLine: 1,
        lineSpan: 5,
        genericTitle: true,
      },
    ])
    .example([
      {
        displayName: "read",
        summary: "Inspect config file",
        pad: "",
        existingDesc: "Keep me",
        startLine: 10,
        lineSpan: 0,
        genericTitle: false,
      },
    ]),
);

const formFieldSpecGen = gen.record({
  key: gen.constantFrom("choice", "targets", "confirm", "count", "note"),
  kind: gen.constantFrom("single_enum", "multi_enum", "boolean", "integer", "string"),
  withOther: gen.constantFrom(true, false),
  pickCustom: gen.constantFrom(true, false),
  customText: gen.constantFrom("custom-entry", "other option"),
});

propTest(
  "elicitation form mapping, answer round-tripping, and question formatters satisfy full contract",
  property(
    gen.record({
      message: gen.constantFrom("", "   ", "Pick your setup", "Confirm deployment"),
      specs: gen.array(formFieldSpecGen, { minLength: 0, maxLength: 4 }),
    }),
    ({ message, specs }) => {
      const properties: Record<string, any> = {};
      const seenKeys = new Set<string>();
      const uniqueSpecs: typeof specs = [];
      for (const spec of specs) {
        if (seenKeys.has(spec.key)) continue;
        seenKeys.add(spec.key);
        uniqueSpecs.push(spec);
        if (spec.kind === "single_enum") {
          properties[spec.key] = {
            type: "string",
            title: `Select ${spec.key}`,
            oneOf: [
              { const: "opt_a", title: "Option A" },
              { const: "opt_b", title: "Option B" },
            ],
          };
          if (spec.withOther) properties[`${spec.key}_other`] = { type: "string", title: "Other" };
        } else if (spec.kind === "multi_enum") {
          properties[spec.key] = {
            type: "array",
            title: `Choose ${spec.key}`,
            items: {
              oneOf: [
                { const: "m1", title: "Multi One" },
                { const: "m2", title: "Multi Two" },
              ],
            },
          };
          if (spec.withOther) properties[`${spec.key}_other`] = { type: "string", title: "Other" };
        } else if (spec.kind === "boolean") {
          properties[spec.key] = { type: "boolean", title: `Enable ${spec.key}` };
        } else if (spec.kind === "integer") {
          properties[spec.key] = { type: "integer", title: `Count ${spec.key}`, minimum: 0, maximum: 10 };
        } else {
          properties[spec.key] = { type: "string", title: `Enter ${spec.key}` };
        }
      }

      const mapped = mapElicitationToOpenCodeForm({
        message,
        requestedSchema: { type: "object", properties },
      });

      expect(mapped.title.length).toBeGreaterThan(0);
      expect(mapped.fields.length).toBeGreaterThanOrEqual(1);

      const allowedTypes = new Set(["string", "multiselect", "boolean", "integer", "number"]);
      for (const field of mapped.fields) {
        expect(allowedTypes.has(field.type)).toBe(true);
      }

      // metadata.kind partition matches session-bridge handleElicitationRequest
      const isQuestionForm = mapped.fields.every((f) => f.type === "string" || f.type === "multiselect");
      const kind: "question" | "mcp-elicitation" = isQuestionForm ? "question" : "mcp-elicitation";
      const hasNonQuestionSpec = uniqueSpecs.some((s) => s.kind === "boolean" || s.kind === "integer");
      expect(kind).toBe(hasNonQuestionSpec ? "mcp-elicitation" : "question");

      // Folded _other keys are excluded from fields and marked custom: true on parent field
      for (const [parentKey, meta] of mapped.foldedOtherKeys) {
        expect(mapped.fields.some((f) => f.key === meta.otherKey)).toBe(false);
        const parentField = mapped.fields.find((f) => f.key === parentKey);
        expect(parentField?.custom).toBe(true);
      }

      // Build form answers and verify mapFormAnswerToElicitationContent + extractQuestionAnswersFromForm
      const answer: Record<string, unknown> = {};
      for (const spec of uniqueSpecs) {
        if (spec.kind === "single_enum") {
          answer[spec.key] = spec.withOther && spec.pickCustom ? spec.customText : "opt_a";
        } else if (spec.kind === "multi_enum") {
          answer[spec.key] = spec.withOther && spec.pickCustom ? ["m1", spec.customText] : ["m1", "m2"];
        } else if (spec.kind === "boolean") {
          answer[spec.key] = true;
        } else if (spec.kind === "integer") {
          answer[spec.key] = 3;
        } else {
          answer[spec.key] = "plain value";
        }
      }

      const content = mapFormAnswerToElicitationContent(answer, mapped.foldedOtherKeys);
      for (const spec of uniqueSpecs) {
        if (spec.kind === "single_enum" && spec.withOther) {
          if (spec.pickCustom) {
            expect(content[`${spec.key}_other`]).toBe(spec.customText);
            expect(content[spec.key]).toBeUndefined();
          } else {
            expect(content[spec.key]).toBe("opt_a");
            expect(content[`${spec.key}_other`]).toBeUndefined();
          }
        } else if (spec.kind === "multi_enum" && spec.withOther) {
          expect(content[spec.key]).toEqual(spec.pickCustom ? ["m1"] : ["m1", "m2"]);
          if (spec.pickCustom) expect(content[`${spec.key}_other`]).toBe(spec.customText);
          else expect(content[`${spec.key}_other`]).toBeUndefined();
        }
      }

      const extracted = extractQuestionAnswersFromForm(mapped.fields, answer);
      expect(extracted).toHaveLength(mapped.fields.length);
      for (const spec of uniqueSpecs) {
        const idx = mapped.fields.findIndex((f) => f.key === spec.key);
        if (spec.kind === "single_enum" && !(spec.withOther && spec.pickCustom)) {
          expect(extracted[idx]?.answers).toEqual(["Option A"]);
        } else if (spec.kind === "multi_enum" && spec.withOther && spec.pickCustom) {
          expect(extracted[idx]?.answers).toEqual(["Multi One", spec.customText]);
        }
      }

      const toolOutput = formatQuestionToolOutput(extracted);
      expect(toolOutput.startsWith("User has answered your questions: ")).toBe(true);
      expect(toolOutput.endsWith(".")).toBe(true);

      const md = formatQuestionAnswersMarkdown(extracted);
      expect(md.length).toBeGreaterThan(0);
      for (const line of md.split("\n")) {
        expect(line.startsWith(">")).toBe(true);
      }
    },
  )
    .example([
      {
        message: "Pick your setup",
        specs: [
          { key: "choice", kind: "single_enum", withOther: true, pickCustom: true, customText: "custom-entry" },
          { key: "targets", kind: "multi_enum", withOther: true, pickCustom: true, customText: "other option" },
        ],
      },
    ])
    .example([
      {
        message: "Confirm deployment",
        specs: [{ key: "confirm", kind: "boolean", withOther: false, pickCustom: false, customText: "" }],
      },
    ]),
);

propTest(
  "formatQuestionToolOutput and formatQuestionAnswersMarkdown scrub secrets, escape asterisks, and never throw",
  property(
    gen.array(
      gen.record({
        question: gen.constantFrom("API key?", "Line 1\nLine 2", "Choose *option*"),
        answers: gen.array(
          gen.constantFrom("yes", "a*b*c", "token=ghp_1234567890abcdef1234567890abcdef", "line1\nline2"),
          { minLength: 0, maxLength: 2 },
        ),
      }),
      { minLength: 0, maxLength: 3 },
    ),
    (items) => {
      const output = formatQuestionToolOutput(items);
      expect(output.startsWith("User has answered your questions: ")).toBe(true);
      expect(output).not.toContain("ghp_1234567890abcdef1234567890abcdef");
      if (items.some((item) => item.answers.length === 0)) {
        expect(output).toContain("Unanswered");
      }

      const md = formatQuestionAnswersMarkdown(items);
      expect(md).not.toContain("ghp_1234567890abcdef1234567890abcdef");
      if (items.length === 0) {
        expect(md).toBe("");
      } else {
        for (const line of md.split("\n")) {
          expect(line.startsWith(">")).toBe(true);
        }
        if (items.some((item) => item.answers.includes("a*b*c"))) {
          expect(md).toContain("a\\*b\\*c");
        }
      }
    },
  ).example([
    [
      { question: "API key?", answers: ["token=ghp_1234567890abcdef1234567890abcdef", "a*b*c"] },
      { question: "Optional?", answers: [] },
    ],
  ]),
);






const instructionEntrySpecGen = gen.record({
  key: gen.constantFrom(
    "core/codemode-agents",
    "core/secrets",
    "core/date",
    "core/environment",
    "core/instructions",
    "core/cwd-instructions",
    "plugin/custom",
    "workflow/extra",
  ),
  fileTarget: gen.constantFrom("native", "non_native", "plain"),
  oversized: gen.constantFrom(true, false),
});

propTest(
  "extractOpenCodeInstructionsAsync drops skipped core keys, deduplicates native rule paths, and enforces 32,000-char cap",
  property(
    gen.array(instructionEntrySpecGen, { minLength: 0, maxLength: 6 }),
    async (specs) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-instr-pbt-"));
      try {
        const fixture = createNativeRuleFixture(dir);
        const { repoRoot: cwd, homeDir } = fixture;
        const nativeAgents = fixture.writeRule("AGENTS.md", "# Native AGENTS\n");
        const nonNativeRules = fixture.writeRule("EXTRA_RULES.md", "# Extra rules\n");

        const skippedMarkers: string[] = [];
        const nativeMarkers: string[] = [];
        const expectedDynamicMarkers: string[] = [];
        const expectedCoreMarkers: string[] = [];

        const instructions = specs.map((spec, idx) => {
          const marker = `MARKER_${idx}_${spec.key.replace(/[^a-z0-9]/gi, "_")}`;
          const pad = spec.oversized ? "x".repeat(12_000) : "";
          const isSkipped =
            spec.key === "core/codemode-agents" ||
            spec.key === "core/secrets" ||
            spec.key === "core/date" ||
            spec.key === "core/environment";
          const isFileBacked = spec.key === "core/instructions" || spec.key === "core/cwd-instructions";

          let text = `${marker}${pad}`;
          if (isFileBacked && spec.fileTarget === "native") {
            text = `Instructions from: ${nativeAgents}\n${marker}${pad}`;
            nativeMarkers.push(marker);
          } else if (isFileBacked && spec.fileTarget === "non_native") {
            text = `Instructions from: ${nonNativeRules}\n${marker}${pad}`;
            expectedCoreMarkers.push(marker);
          } else if (isSkipped) {
            skippedMarkers.push(marker);
          } else if (spec.key.startsWith("core/")) {
            expectedCoreMarkers.push(marker);
          } else {
            expectedDynamicMarkers.push(marker);
          }
          return { key: spec.key, text };
        });

        const system = fixture.system(instructions, "base-system");
        const result = await extractOpenCodeInstructionsAsync(system, { cwd, homeDir });

        expect(await extractOpenCodeInstructionsAsync([{ text: "only-base" }], { cwd, homeDir })).toBeUndefined();

        if (result === undefined) {
          expect(expectedDynamicMarkers).toHaveLength(0);
          expect(expectedCoreMarkers).toHaveLength(0);
        } else {
          expect(result.length).toBeLessThanOrEqual(32_000);
          for (const marker of skippedMarkers) {
            expect(result).not.toContain(marker);
          }
          for (const marker of nativeMarkers) {
            expect(result).not.toContain(marker);
          }
          if (!specs.some((s) => s.oversized)) {
            for (const marker of [...expectedDynamicMarkers, ...expectedCoreMarkers]) {
              expect(result).toContain(marker);
            }
            if (expectedDynamicMarkers.length > 0 && expectedCoreMarkers.length > 0) {
              expect(result.indexOf(expectedDynamicMarkers[0]!)).toBeLessThan(result.indexOf(expectedCoreMarkers[0]!));
            }
          }
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  )
    .example([
      [
        { key: "core/codemode-agents", fileTarget: "plain", oversized: false },
        { key: "core/secrets", fileTarget: "plain", oversized: false },
        { key: "core/instructions", fileTarget: "native", oversized: false },
        { key: "core/instructions", fileTarget: "non_native", oversized: false },
        { key: "plugin/custom", fileTarget: "plain", oversized: false },
      ],
    ])
    .example([
      [
        { key: "plugin/custom", fileTarget: "plain", oversized: true },
        { key: "workflow/extra", fileTarget: "plain", oversized: true },
        { key: "core/instructions", fileTarget: "non_native", oversized: true },
      ],
    ]),
);

function makeDisabledBridge(directory: string, ctx: Record<string, any> = {}, options: Record<string, any> = {}) {
  const { projectID = "proj_test", storage = createReloadTestStorage(), ...rest } = ctx;
  return new AgySessionBridge({
    location: { directory, project: { id: projectID } },
    storage,
    permission: { assert: async () => {} },
    provider: { reload: async () => {} },
    session: { get: async () => ({}) },
    ...rest,
  } as Loose, directory, { ...DISABLED_BRIDGE_OPTIONS, ...options } as unknown as NonNullable<ConstructorParameters<typeof AgySessionBridge>[2]>);
}

function createSettingsStorage(): ReloadTestStorage {
  const storage = createReloadTestStorage();
  storage.data.set(SETTINGS_STORAGE_KEY, { codeMode: { enabled: false }, skills: false, worktrees: false, quotaBridge: { enabled: false } });
  storage.data.set(SETTINGS_MIGRATED_STORAGE_KEY, { migratedAt: 0, version: 1 });
  return storage;
}

function makeCapturedTurn(modelID = "gemini-4-hydrogen-low") {
  const captured = { text: "", rawFinish: undefined as string | undefined, unifiedFinish: undefined as string | undefined, error: undefined as unknown };
  return { captured, turn: makeFakeTurn(modelID, captured) };
}

function sessionModels(id: string, name: string, modelValue = id) {
  return {
    models: { currentModelId: `${id}-medium`, availableModels: [{ modelId: `${id}-low`, name }, { modelId: `${id}-medium`, name }] },
    configOptions: [
      { id: "model", currentValue: modelValue, options: [{ value: modelValue, name }] },
      { id: "thought_level", currentValue: "medium", options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }] },
    ],
  };
}

function createRuntimePluginCtx(directory: string, projectID: string, overrides: Record<string, any> = {}, storage = createReloadTestStorage()) {
  const ok = async () => ({ dispose: async () => {} });
  return {
    location: { directory, project: { id: projectID } },
    options: { quotaBridge: { enabled: false }, codeMode: { enabled: false }, skills: false, worktrees: false },
    storage,
    command: { transform: ok },
    integration: { transform: ok, connection: { active: async () => undefined, resolve: async () => undefined, status: async () => {} } },
    provider: { transform: ok, reload: async () => {} },
    aisdk: { hook: ok },
    mcp: { transform: ok, list: async () => [] },
    websearch: { transform: ok },
    tool: { transform: ok },
    permission: { assert: async () => {} },
    event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
    rpc: { register: async () => ({ dispose: async () => {}, events: { emit: async () => {} } }) },
    agent: { get: async () => undefined },
    model: { default: async () => ({ data: { providerID: "agy-client", modelID: "gemini-4-neon" } }) },
    session: { hook: ok, get: async () => ({}), synthetic: async () => {}, prompt: async () => {}, message: { create: async () => {} } },
    ...overrides,
  };
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

type BridgeStreamInput = Parameters<ReturnType<AgySessionBridge["createLanguageModel"]>["doStream"]>[0];

describe("OpenCode v2 permission rejection continuation", () => {
  function createPermissionBridge(options: {
    readonly directory: string;
    readonly rejection: unknown;
    readonly syntheticCalls: any[];
    readonly syntheticError?: Error;
  }): AgySessionBridge {
    return makeDisabledBridge(options.directory, {
      projectID: "proj_permission",
      permission: { assert: async () => { throw options.rejection; } },
      session: {
        get: async () => ({}),
        synthetic: async (input: any) => {
          options.syntheticCalls.push(input);
          if (options.syntheticError) throw options.syntheticError;
        },
      },
    });
  }

  function installFakeAcpSession(
    bridge: AgySessionBridge,
    sessionID: string,
    options: { readonly permissionRequest: boolean; readonly directory: string },
  ) {
    const state = { requests: 0, assistantText: undefined as string | undefined };
    const fakeProc: any = makeStubAcpProc({
      dispose: async () => {},
      setConfigOption: async () => ({}),
      prompt: async () => {
        state.requests += 1;
        const session = (bridge as any).getOrCreateSession(sessionID);
        if (options.permissionRequest) {
          await (bridge as any).handlePermissionRequest(session, {
            sessionId: "acp_permission_1",
            toolCall: {
              toolCallId: "call_permission_1",
              name: "edit",
              kind: "edit",
              title: "Edit src/app.ts",
              locations: [{ path: path.join(options.directory, "src", "app.ts") }],
              rawInput: {},
            },
            options: [
              { optionId: "allow-once", name: "Allow", kind: "allow_once" },
              { optionId: "reject-once", name: "Deny", kind: "reject_once" },
            ],
          });
        }
        if (state.assistantText) {
          (bridge as any).handleAcpUpdate(session, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: state.assistantText },
          });
        }
        return { stopReason: "end_turn" };
      },
    });
    (bridge as any).ensureAcpSession = async (s: any) => {
      s.proc = fakeProc;
      s.acpSessionId = "acp_permission_1";
      return { proc: fakeProc, acpSessionId: "acp_permission_1", sessionState: "live" as const };
    };
    (bridge as any).inspectExternalHistory = async () => ({ contextList: [] });
    return {
      requests: () => state.requests,
      setAssistantText: (text: string | undefined) => {
        state.assistantText = text;
      },
    };
  }

  const BLOCKED_REJECTION = {
    _tag: "Tool.Error",
    message: "Permission denied: edit",
    error: { _tag: "Permission.BlockedError", message: "Permission denied: edit" },
  };

  async function withPermissionBridge(
    prefix: string,
    rejection: unknown,
    fn: (h: { root: string; bridge: AgySessionBridge; syntheticCalls: any[]; model: ReturnType<AgySessionBridge["createLanguageModel"]> }) => Promise<void>,
    syntheticError?: Error,
  ) {
    const syntheticCalls: any[] = [];
    await withTempBridge(prefix, (root) => createPermissionBridge({ directory: root, syntheticCalls, rejection, syntheticError }), async (bridge, root) => {
      await fn({ root, bridge, syntheticCalls, model: bridge.createLanguageModel("gemini-4-neon") });
    });
  }

  test("auto-continues once after a silent policy denial, stops with a notice at the per-turn cap, and resets for a new user turn", async () => {
    await withPermissionBridge("agy-perm-blocked-", BLOCKED_REJECTION, async ({ root, bridge, syntheticCalls, model }) => {
        const sessionID = "ses_permission_blocked";
        const harness = installFakeAcpSession(bridge, sessionID, { permissionRequest: true, directory: root });
        const headers = headersFor(sessionID);
        const firstPrompt = "Fix the failing test";

        const r1 = await drainStream((await model.doStream({ prompt: [userMsg(firstPrompt)], headers } as any)).stream);
        expect(harness.requests()).toBe(1);
        expect(r1.rawFinish).toBe("end_turn");
        expect(r1.text).toBe("Permission request was declined; continuing automatically with another approach.");
        expect(syntheticCalls).toHaveLength(1);
        expect(syntheticCalls[0].sessionID).toBe(sessionID);
        expect(syntheticCalls[0].delivery).toBe("queue");
        expect(syntheticCalls[0].resume).toBe(true);
        expect(syntheticCalls[0].description).toBe("Antigravity permission policy recovery");
        expect(syntheticCalls[0].text).toContain("[OpenCode permission notice]");
        expect(syntheticCalls[0].text).toContain("denied edit");
        expect(syntheticCalls[0].text).toContain("Permission denied: edit");

        const r2 = await drainStream(
          (await model.doStream({ prompt: [userMsg(firstPrompt), userMsg(syntheticCalls[0].text)], headers } as any)).stream,
        );
        expect(harness.requests()).toBe(2);
        expect(syntheticCalls).toHaveLength(1);
        expect(r2.rawFinish).toBe("end_turn");
        expect(r2.text).toContain("OpenCode's permission policy denied edit");
        expect(r2.text).toContain("Send a follow-up message to continue or switch agents.");

        const r3 = await drainStream(
          (await model.doStream({
            prompt: [userMsg(firstPrompt), userMsg(syntheticCalls[0].text), userMsg("Read the file instead")],
            headers,
          } as any)).stream,
        );
        expect(harness.requests()).toBe(3);
        expect(syntheticCalls).toHaveLength(2);
        expect(syntheticCalls[1].text).toContain("denied edit");
        expect(r3.rawFinish).toBe("end_turn");
    });
  });

  test("auto-continues with the corrected feedback after a silent user correction", async () => {
    await withPermissionBridge("agy-perm-corrected-", {
      _tag: "Tool.Error",
      message: "Use staging",
      error: { _tag: "Permission.CorrectedError", feedback: "Use staging" },
    }, async ({ root, bridge, syntheticCalls, model }) => {
      const sessionID = "ses_permission_corrected";
      installFakeAcpSession(bridge, sessionID, { permissionRequest: true, directory: root });
      const headers = headersFor(sessionID);
      const r1 = await drainStream((await model.doStream({ prompt: [userMsg("Deploy the change")], headers } as unknown as BridgeStreamInput)).stream);
      expect(r1.rawFinish).toBe("end_turn");
      expect(r1.text).toBe("Permission request was declined; continuing automatically with another approach.");
      expect(syntheticCalls).toHaveLength(1);
      expect(syntheticCalls[0].description).toBe("Antigravity permission feedback");
      expect(syntheticCalls[0].text).toContain("The user rejected permission for action edit");
      expect(syntheticCalls[0].text).toContain("Use staging");
      expect(syntheticCalls[0].text).toContain("without performing the rejected action");
    });
  });

  test("declined rejections stop silently without a synthetic continuation or fallback notice", async () => {
    await withPermissionBridge("agy-perm-declined-", { _tag: "Permission.DeclinedError" }, async ({ root, bridge, syntheticCalls, model }) => {
      const sessionID = "ses_permission_declined";
      installFakeAcpSession(bridge, sessionID, { permissionRequest: true, directory: root });
      const headers = headersFor(sessionID);
      const r1 = await drainStream((await model.doStream({ prompt: [userMsg("Deploy the change")], headers } as unknown as BridgeStreamInput)).stream);
      expect(r1.rawFinish).toBe("end_turn");
      expect(r1.text).toBe("");
      expect(syntheticCalls).toHaveLength(0);
    });
  });

  test("skips the synthetic continuation when the assistant emitted text after the denial", async () => {
    await withPermissionBridge("agy-perm-text-", BLOCKED_REJECTION, async ({ root, bridge, syntheticCalls, model }) => {
      const sessionID = "ses_permission_text";
      const harness = installFakeAcpSession(bridge, sessionID, { permissionRequest: true, directory: root });
      harness.setAssistantText("Proceeding with a read-only check.");
      const headers = headersFor(sessionID);
      const r1 = await drainStream((await model.doStream({ prompt: [userMsg("Fix the failing test")], headers } as unknown as BridgeStreamInput)).stream);
      expect(r1.rawFinish).toBe("end_turn");
      expect(r1.text).toContain("Proceeding with a read-only check.");
      expect(syntheticCalls).toHaveLength(0);
    });
  });

  test("swallows a failing synthetic continuation without crashing the turn or retrying it", async () => {
    await withPermissionBridge("agy-perm-synthetic-fail-", BLOCKED_REJECTION, async ({ root, bridge, syntheticCalls, model }) => {
      const sessionID = "ses_permission_synthetic_fail";
      installFakeAcpSession(bridge, sessionID, { permissionRequest: true, directory: root });
      const headers = headersFor(sessionID);
      const r1 = await drainStream((await model.doStream({ prompt: [userMsg("Fix the failing test")], headers } as unknown as BridgeStreamInput)).stream);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(r1.rawFinish).toBe("end_turn");
      expect(syntheticCalls).toHaveLength(1);
      expect(bridge.hasSession(sessionID)).toBe(true);
    }, new Error("synthetic unavailable"));
  });

});

// ---------------------------------------------------------------------------
// Tear Property-Based Tests — Track C Round 1 Pure Functions
// ---------------------------------------------------------------------------

const pbtSemverValidGen = gen
  .tuple(
    gen.int({ min: 0, max: 50 }),
    gen.int({ min: 0, max: 50 }),
    gen.int({ min: 0, max: 50 }),
    gen.constantFrom("", "v", "V"),
    gen.constantFrom("", "-beta.1", "+build.7"),
    gen.constantFrom("", " ", "\t"),
    gen.constantFrom("", " ", "\n"),
  )
  .map(([major, minor, patch, prefix, suffix, lead, trail]) => ({
    raw: `${lead}${prefix}${major}.${minor}.${patch}${suffix}${trail}`,
    parts: [major, minor, patch] as readonly [number, number, number],
  }));

const pbtSemverInvalidGen = gen.constantFrom(
  undefined as string | undefined,
  "",
  "   ",
  "1",
  "1.2",
  "1.2.",
  ".1.2.3",
  "1 .2.3",
  "abc",
  "version 1.2.3",
  "1.2.x",
  "-1.2.3",
);

propTest(
  "parseSemver and isVersionAtLeast implement prefix semver parsing and total-order comparison",
  property(
    gen.record({ valid: pbtSemverValidGen, other: pbtSemverValidGen, invalid: pbtSemverInvalidGen }),
    ({ valid, other, invalid }) => {
      expect(parseSemver(valid.raw)).toEqual(valid.parts);
      expect(parseSemver(invalid)).toBeUndefined();
      expect(isVersionAtLeast(valid.raw, valid.parts)).toBe(true);
      expect(isVersionAtLeast(invalid, [0, 0, 0])).toBe(false);
      expect(parseSemver(other.raw)).toEqual(other.parts);
      const a = valid.parts;
      const b = other.parts;
      const cmp = a[0] !== b[0] ? a[0] - b[0] : a[1] !== b[1] ? a[1] - b[1] : a[2] - b[2];
      expect(isVersionAtLeast(valid.raw, other.parts)).toBe(cmp >= 0);
      expect(isVersionAtLeast(other.raw, valid.parts)).toBe(cmp <= 0);
    },
  )
    .example([
      {
        valid: { raw: " v1.5.22-beta.1 ", parts: [1, 5, 22] },
        other: { raw: "1.5.22", parts: [1, 5, 22] },
        invalid: "1.2.x",
      },
    ])
    .example([
      {
        valid: { raw: "2.0.0", parts: [2, 0, 0] },
        other: { raw: "1.99.99", parts: [1, 99, 99] },
        invalid: undefined,
      },
    ]),
);

const pbtAuthKnownSet = new Set(["oauth-personal", "gemini-api-key", "agent-platform"]);
const normPbtAuthMethod = (v: string): string => (v === "oauth-business" ? "oauth-personal" : v);

const pbtAuthMethodInputGen = gen.oneOf(
  gen.constant(undefined as string | undefined),
  gen.constantFrom("", "   ", "oauth-personal ", " gemini-api-key ", "unknown-method", "OAUTH-PERSONAL"),
  gen.constantFrom("oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"),
);

propTest(
  "resolveAuthMethodDetailed resolves configured options, platform-aware environment values, and warnings",
  property(
    gen.record({
      configuredMethod: pbtAuthMethodInputGen,
      envKeyMode: gen.constantFrom("none", "exact", "lower"),
      envKnown: gen.bool(),
      envKnownValue: gen.constantFrom("oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"),
      envUnknownValue: gen.constantFrom("bogus", "oauth-unknown"),
      envValuePadding: gen.constantFrom("", "  "),
      platform: gen.constantFrom("win32", "linux", "darwin"),
    }),
    ({ configuredMethod, envKeyMode, envKnown, envKnownValue, envUnknownValue, envValuePadding, platform }) => {
      const env: NodeJS.ProcessEnv = {};
      if (envKeyMode !== "none") {
        const key = envKeyMode === "exact" ? "ANTIGRAVITY_ACP_AUTH_METHOD" : "antigravity_acp_auth_method";
        env[key] = `${envValuePadding}${envKnown ? envKnownValue : envUnknownValue}${envValuePadding}`;
      }
      const configuredTrim = typeof configuredMethod === "string" ? configuredMethod.trim() : "";
      const configuredNorm = normPbtAuthMethod(configuredTrim);
      const envRaw =
        envKeyMode === "none"
          ? undefined
          : envKeyMode === "exact"
            ? env.ANTIGRAVITY_ACP_AUTH_METHOD
            : platform === "win32"
              ? env.antigravity_acp_auth_method
              : undefined;
      const envVal = (envRaw ?? "").trim();
      const envNorm = normPbtAuthMethod(envVal);
      let warning: string | undefined;
      let expected: { method?: string; source: string; warning?: string };
      if (configuredNorm && pbtAuthKnownSet.has(configuredNorm)) {
        expected = { method: configuredNorm, source: "option" };
      } else {
        if (configuredTrim) warning = `Unknown sign-in method "${configuredTrim}" in Antigravity Settings. Using your saved Antigravity login.`;
        if (envNorm && pbtAuthKnownSet.has(envNorm)) {
          expected = { method: envNorm, source: "environment", ...(warning ? { warning } : {}) };
        } else {
          if (envVal) warning ??= `Unknown sign-in method "${envVal}" in your environment settings. Using your saved Antigravity login.`;
          expected = { source: "cached-login", ...(warning ? { warning } : {}) };
        }
      }
      expect(resolveAuthMethodDetailed(configuredMethod, env, platform as NodeJS.Platform)).toEqual(expected);
    },
  ),
);

propTest(
  "buildAgySpawnEnv scrubs credentials by platform and auth method and always strips the quota bridge token",
  property(
    gen.record({
      platform: gen.constantFrom("win32", "linux", "darwin"),
      configuredMethod: pbtAuthMethodInputGen,
      envMethod: pbtAuthMethodInputGen,
      envMethodKey: gen.constantFrom("exact", "lower"),
      apiKey: gen.constantFrom(undefined as string | undefined, "", "   ", "fake-key", "  fake-key  ", "key;with=chars"),
    }),
    ({ platform, configuredMethod, envMethod, envMethodKey, apiKey }) => {
      const source: Record<string, string | undefined> = {
        PATH: "C:\\bin",
        SAFE: "keep",
        SSH_AUTH_SOCK: "/tmp/agent.sock",
        OPENCODE_PASSWORD: "src-password",
        OPENCODE_CONFIG_DIR: "C:\\opencode-config",
        OPENCODE_AGY_QUOTA_BRIDGE_PORT: "4100",
        GEMINI_API_KEY: "src-gemini",
        GOOGLE_API_KEY: "src-google",
        GOOGLE_APPLICATION_CREDENTIALS: "src-creds",
        OPENCODE_AGY_QUOTA_BRIDGE_TOKEN: "src-quota-token",
      };
      if (platform === "win32") {
        source.gemini_api_key = "lower-gemini";
        source.google_api_key = "lower-google";
        source.google_application_credentials = "lower-creds";
        source.OpenCode_Agy_Quota_Bridge_Token = "mixed-quota-token";
        source.opencode_password = "lower-password";
      }
      const envKey = envMethodKey === "lower" ? "antigravity_acp_auth_method" : "ANTIGRAVITY_ACP_AUTH_METHOD";
      if (envMethod !== undefined) source[envKey] = envMethod;
      const snapshot = { ...source };

      const configuredTrim = typeof configuredMethod === "string" ? configuredMethod.trim() : "";
      const envRaw =
        envMethod === undefined
          ? undefined
          : envMethodKey === "exact" || platform === "win32"
            ? source[envKey]
            : undefined;
      const envVal = (envRaw ?? "").trim();
      const configuredNorm = normPbtAuthMethod(configuredTrim);
      const envNorm = normPbtAuthMethod(envVal);
      const method =
        (configuredNorm && pbtAuthKnownSet.has(configuredNorm) ? configuredNorm : undefined) ??
        (envNorm && pbtAuthKnownSet.has(envNorm) ? envNorm : undefined);

      const normKey = (key: string) => (platform === "win32" ? key.toUpperCase() : key);
      const expected: Record<string, string | undefined> = { ...source };
      for (const key of Object.keys(expected)) {
        if (normKey(key).startsWith("OPENCODE_")) delete expected[key];
      }
      const remove = (name: string) => {
        for (const key of Object.keys(expected)) {
          if (normKey(key) === name) delete expected[key];
        }
      };
      remove("OPENCODE_AGY_QUOTA_BRIDGE_TOKEN");
      if (method !== "gemini-api-key") {
        remove("GEMINI_API_KEY");
        remove("GOOGLE_API_KEY");
        if (method !== "agent-platform") remove("GOOGLE_APPLICATION_CREDENTIALS");
      }
      if (method === "gemini-api-key" && typeof apiKey === "string" && apiKey.trim()) {
        remove("GEMINI_API_KEY");
        expected.GEMINI_API_KEY = apiKey.trim();
      }

      const actual = buildAgySpawnEnv(source, platform as NodeJS.Platform, configuredMethod, apiKey);
      expect(actual).toEqual(expected);
      expect(source).toEqual(snapshot);
      expect(Object.keys(actual).some((key) => normKey(key).startsWith("OPENCODE_"))).toBe(false);
      expect(actual.PATH).toBe("C:\\bin");
      expect(actual.SAFE).toBe("keep");
      expect(actual.SSH_AUTH_SOCK).toBe("/tmp/agent.sock");
      if (method === "gemini-api-key" && typeof apiKey === "string" && apiKey.trim()) {
        expect(actual.GEMINI_API_KEY).toBe(apiKey.trim());
        if (platform === "win32") {
          expect(Object.keys(actual).filter((key) => key.toUpperCase() === "GEMINI_API_KEY")).toEqual(["GEMINI_API_KEY"]);
        }
      } else if (method !== "gemini-api-key") {
        expect(
          Object.keys(actual).some((key) => (platform === "win32" ? key.toUpperCase() : key) === "GEMINI_API_KEY"),
        ).toBe(false);
      }
    },
  ),
);

test("buildAgySpawnEnv preserves explicit OPENCODE_* overrides and applies auth-method credential rules", () => {
  for (const platform of ["linux", "win32"] as const) {
    const normKey = (key: string) => (platform === "win32" ? key.toUpperCase() : key);
    const source: Record<string, string | undefined> = {
      PATH: platform === "win32" ? "C:\\bin" : "/usr/bin",
      SAFE: "keep",
      OPENCODE_PASSWORD: "src-password",
      OPENCODE_SESSION_ID: "ses-parent",
      OPENCODE_AGY_QUOTA_BRIDGE_PORT: "4100",
    };
    if (platform === "win32") {
      source.opencode_password = "lower-password";
      source.opencode_session_id = "ses-parent-lower";
      source.OpenCode_Agy_Quota_Bridge_Port = "4200";
    }
    const actual = buildAgySpawnEnv(source, platform, undefined, undefined, { OPENCODE_SESSION_ID: "ses-child" });
    expect(actual.OPENCODE_SESSION_ID).toBe("ses-child");
    expect(actual.SAFE).toBe("keep");
    expect(Object.keys(actual).filter((key) => normKey(key).startsWith("OPENCODE_"))).toEqual(["OPENCODE_SESSION_ID"]);
  }

  for (const platform of ["linux", "win32"] as const) {
    const overrides: Record<string, string | undefined> =
      platform === "win32"
        ? { [QUOTA_BRIDGE_TOKEN_ENV.toLowerCase()]: "override-token", OTHER: "keep" }
        : { [QUOTA_BRIDGE_TOKEN_ENV]: "override-token" };
    const actual = buildAgySpawnEnv({ PATH: "/usr/bin" }, platform, undefined, undefined, overrides);
    expect(
      Object.keys(actual).some(
        (key) => (platform === "win32" ? key.toUpperCase() : key) === QUOTA_BRIDGE_TOKEN_ENV,
      ),
    ).toBe(false);
  }

  for (const method of ["gemini-api-key", "agent-platform"]) {
    const actual = buildAgySpawnEnv(
      { PATH: "/usr/bin", GOOGLE_APPLICATION_CREDENTIALS: "/creds.json" },
      "linux",
      method,
    );
    expect(actual.GOOGLE_APPLICATION_CREDENTIALS).toBe("/creds.json");
  }
  const oauth = buildAgySpawnEnv(
    { PATH: "/usr/bin", GOOGLE_APPLICATION_CREDENTIALS: "/creds.json" },
    "linux",
    "oauth-personal",
  );
  expect(Object.hasOwn(oauth, "GOOGLE_APPLICATION_CREDENTIALS")).toBe(false);

  const winOverride = buildAgySpawnEnv(
    {
      PATH: "C:\\bin",
      ANTIGRAVITY_ACP_AUTH_METHOD: "gemini-api-key",
      GEMINI_API_KEY: "src-gemini",
      GOOGLE_API_KEY: "src-google",
    },
    "win32",
    undefined,
    undefined,
    { antigravity_acp_auth_method: "oauth-personal" },
  );
  expect(winOverride.antigravity_acp_auth_method).toBe("oauth-personal");
  expect(Object.keys(winOverride).filter((key) => key.toUpperCase() === "ANTIGRAVITY_ACP_AUTH_METHOD")).toEqual([
    "antigravity_acp_auth_method",
  ]);
  expect(Object.keys(winOverride).some((key) => key.toUpperCase() === "GEMINI_API_KEY")).toBe(false);
  expect(Object.keys(winOverride).some((key) => key.toUpperCase() === "GOOGLE_API_KEY")).toBe(false);
});

const pbtFallbackMessageGen = gen.constantFrom(
  { message: "unknown flag: --json", expected: true },
  { message: "unknown option --json", expected: true },
  { message: "unknown argument --json", expected: true },
  { message: "unrecognized flag --json", expected: true },
  { message: "unrecognized option --json", expected: true },
  { message: "unrecognized argument --json", expected: true },
  { message: "flag provided but not defined: -json", expected: true },
  { message: "invalid flag --json", expected: true },
  { message: "invalid option --json", expected: true },
  { message: "--json is not supported", expected: true },
  { message: "--json not supported", expected: true },
  { message: "--json flag unsupported", expected: true },
  { message: "--json is unknown", expected: true },
  { message: "--json is not recognized", expected: true },
  { message: "", expected: false },
  { message: "hello world", expected: false },
  { message: "RESOURCE_EXHAUSTED (code 429)", expected: false },
  { message: "Permission denied (code 403)", expected: false },
  { message: "unauthenticated: sign in", expected: false },
  { message: "agy usage --json timed out after 30000ms", expected: false },
  { message: "agy usage --json terminated by signal SIGTERM", expected: false },
  { message: "agy usage --json stdout exceeded 1048576 bytes", expected: false },
  { message: "unknown model key", expected: false },
  { message: "invalid argument --json", expected: false },
  { message: "unknown flags: --json", expected: false },
  { message: "JSON parse error", expected: false },
  { message: "flag", expected: false },
  { message: "provided but not defined", expected: false },
);

propTest(
  "shouldFallbackToPlainAgyUsage matches unsupported flag errors only and never for AgyNotFoundError",
  property(
    gen.record({
      kind: gen.constantFrom("error", "string", "undefined", "null", "object", "agynotfound"),
      pair: pbtFallbackMessageGen,
    }),
    ({ kind, pair }) => {
      let input: unknown;
      let expected = pair.expected;
      if (kind === "error") input = new Error(pair.message);
      else if (kind === "string") input = pair.message;
      else if (kind === "undefined") {
        input = undefined;
        expected = false;
      } else if (kind === "null") {
        input = null;
        expected = false;
      } else if (kind === "object") {
        input = { message: pair.message };
        expected = false;
      } else {
        input = new AgyNotFoundError(pair.message);
        expected = false;
      }
      expect(shouldFallbackToPlainAgyUsage(input)).toBe(expected);
    },
  ),
);

const pbtQuotaV1BucketSpecGen = gen.record({
  group: gen.constantFrom("Gemini 3 Pro", "GEMINI", "claude", "Claude / GPT", "Custom", "Custom (2)", "  Custom  ", "   ", ""),
  window: gen.constantFrom("5 Hour Remaining", "Five Hour", "5h", "Weekly Remaining", "Weekly limit", "Custom", "", "  "),
  percent: gen.oneOf(
    gen.int({ min: -50, max: 150 }),
    gen.constantFrom(NaN, Infinity, -Infinity, 0, 0.4, 49.5, 50.5, 100),
  ),
  resetTimeIso: gen.constantFrom(null as string | null, "", "2026-12-12T05:00:00.000Z", "not-a-date"),
});

propTest(
  "toQuotaV1Payload caps at 100 entries, clamps percents, deduplicates names, and passes reset timestamps through",
  property(
    gen.record({
      mode: gen.constantFrom("random", "bulk", "collision-duplicates", "collision-squat", "collision-fallback"),
      buckets: gen.array(pbtQuotaV1BucketSpecGen, { minLength: 0, maxLength: 7 }),
      bulkCount: gen.constantFrom(99, 100, 101, 120),
    }),
    ({ mode, buckets: specs, bulkCount }) => {
      let buckets: AgyQuotaBucket[];
      let expectedNames: string[] | undefined;
      if (mode === "bulk") {
        buckets = Array.from({ length: bulkCount }, (_, index) => ({
          group: "Custom",
          window: `w${index}`,
          percentRemaining: (index * 7) % 140,
          ...(index === 0 ? { resetTimeIso: "2026-12-12T05:00:00.000Z" } : {}),
        }));
      } else if (mode === "collision-duplicates") {
        buckets = [
          { group: "Custom", window: "", percentRemaining: 10 },
          { group: "Custom", window: "", percentRemaining: 20 },
          { group: "Custom", window: "", percentRemaining: 30 },
        ];
        expectedNames = ["Custom", "Custom (2)", "Custom (3)"];
      } else if (mode === "collision-squat") {
        buckets = [
          { group: "Custom", window: "", percentRemaining: 10 },
          { group: "Custom (2)", window: "", percentRemaining: 20 },
          { group: "Custom", window: "", percentRemaining: 30 },
        ];
        expectedNames = ["Custom", "Custom (2)", "Custom (3)"];
      } else if (mode === "collision-fallback") {
        buckets = [
          { group: "   ", window: "   ", percentRemaining: 10 },
          { group: "", window: "", percentRemaining: 20 },
        ];
        expectedNames = ["Quota", "Quota (2)"];
      } else {
        buckets = specs.map((spec) => ({
          group: spec.group,
          window: spec.window,
          percentRemaining: spec.percent,
          ...(spec.resetTimeIso !== null ? { resetTimeIso: spec.resetTimeIso } : {}),
        }));
      }
      const payload = toQuotaV1Payload(buckets);
      expect(payload.version).toBe("quota-v1");
      const limited = buckets.slice(0, 100);
      expect(payload.entries.length).toBe(limited.length);
      const names = payload.entries.map((entry) => entry.name);
      expect(new Set(names).size).toBe(names.length);
      if (expectedNames) expect(names).toEqual(expectedNames);
      limited.forEach((bucket, index) => {
        const entry = payload.entries[index];
        expect(entry.kind).toBe("percent");
        expect(entry.resultType).toBe("quota");
        expect(entry.label).toBe(entry.name);
        expect(entry.name.length).toBeGreaterThan(0);
        const expectedPct = Number.isFinite(bucket.percentRemaining)
          ? Math.min(100, Math.max(0, bucket.percentRemaining))
          : 0;
        expect(entry.percentRemaining).toBe(expectedPct);
        expect(entry.percentRemaining).toBeGreaterThanOrEqual(0);
        expect(entry.percentRemaining).toBeLessThanOrEqual(100);
        if (bucket.resetTimeIso !== undefined) {
          expect("resetTimeIso" in entry).toBe(true);
          expect(entry.resetTimeIso).toBe(bucket.resetTimeIso);
        } else {
          expect("resetTimeIso" in entry).toBe(false);
        }
      });
    },
  ),
);



propTest(
  "truncateToolOutput preserves short text and middle-truncates longer text with head, tail, omitted count, and valid UTF-16 boundaries",
  property(
    gen.record({
      len: gen.oneOf(
        gen.constantFrom(0, 1, 10, 5, 65_535, 65_536, 65_537, 70_000, 131_072),
        gen.int({ min: 0, max: 70_000 }),
      ),
      unit: gen.constantFrom("a", "é", "🚀"),
    }),
    ({ len, unit }) => {
      const text = unit.repeat(Math.ceil(len / unit.length)).slice(0, len);
      expect(text.length).toBe(len);
      const out = truncateToolOutput(text);
      if (len <= 65_536) {
        expect(out).toBe(text);
      } else {
        expect(out.length).toBeLessThanOrEqual(65_536);
        const m = /\n\.\.\.\[truncated (\d+) chars at 65536-char limit\]\.\.\.\n/.exec(out);
        expect(m).not.toBeNull();
        const omitted = Number(m![1]);
        const head = out.slice(0, m!.index);
        const tail = out.slice(m!.index + m![0].length);
        expect(head.length).toBeGreaterThan(0);
        expect(tail.length).toBeGreaterThan(0);
        expect(out.startsWith(head)).toBe(true);
        expect(head).toBe(text.slice(0, head.length));
        expect(tail).toBe(text.slice(text.length - tail.length));
        expect(omitted).toBe(text.length - head.length - tail.length);
        if (head.length > 0) {
          const last = head.charCodeAt(head.length - 1);
          expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
        }
        if (tail.length > 0) {
          const first = tail.charCodeAt(0);
          expect(first >= 0xdc00 && first <= 0xdfff).toBe(false);
        }
      }
    },
  ),
);




describe("quota bridge standalone scenarios", () => {
  const TOKEN = "q".repeat(40);

  test("fixed port fallback reports the requested port and binds an ephemeral port", async () => {
    const blocker = net.createServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = blocker.address();
    const blockedPort = typeof addr === "object" && addr ? addr.port : 0;
    let handle: AgyQuotaBridgeHandle | undefined;
    try {
      handle = await startAgyQuotaBridge({
        getAgyVersion: () => "1.6.0",
        getQuotaPauseReason: () => undefined,
        token: TOKEN,
        port: blockedPort,
        cwd: path.join(os.tmpdir(), "__agy_quota_bridge_fixed_fallback_missing__"),
        timeoutMs: 200,
      });
      expect(handle.requestedPort).toBe(blockedPort);
      expect(handle.port).not.toBe(blockedPort);
      expect(handle.port).toBeGreaterThan(0);
      expect(handle.active).toBe(true);
      expect(handle.url).toBe(`http://127.0.0.1:${handle.port}/quota`);
    } finally {
      if (handle) await handle.close().catch(() => {});
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  test("success path returns quota-v1 and suppresses onQuotaFetched after close", async () => {
    await withTempDir("agy-quota-bridge-success-", async (tempDir) => {
      const markerPath = path.join(tempDir, "started");
      const delayPath = path.join(tempDir, "delay");
      const usageScript = [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'const dir = process.cwd();',
        'fs.writeFileSync(path.join(dir, "started"), "1");',
        'let delay = 0;',
        'try { delay = Number(fs.readFileSync(path.join(dir, "delay"), "utf8").trim() || "0"); } catch {}',
        'const payload = JSON.stringify({ command: { data: { groups: [{ name: "Gemini", buckets: [{ name: "5 Hour Remaining", remaining_fraction: 0.75, reset_time: "2026-12-12T05:00:00Z" }] }] } } });',
        'setTimeout(() => { process.stdout.write(payload); process.exit(0); }, Number.isFinite(delay) ? delay : 0);',
      ].join("\n");
      fs.writeFileSync(path.join(tempDir, "usage"), usageScript, "utf8");
      fs.writeFileSync(delayPath, "0", "utf8");
      const prevAgyBin = process.env.AGY_BIN;
      let successHandle: AgyQuotaBridgeHandle | undefined;
      let activeCallbacks = 0;
      let afterCloseCallbacks = 0;
      let totalCallbacks = 0;
      let lastEntries: readonly unknown[] = [];
      try {
        clearAgyQuotaCache();
        process.env.AGY_BIN = process.execPath;
        successHandle = await startAgyQuotaBridge({
          getAgyVersion: () => "1.6.0",
          getAuthMethod: () => "gemini-api-key",
          resolveAuth: async () => ({ authMethod: "gemini-api-key", apiKey: "tear-success-key" }),
          getQuotaPauseReason: () => undefined,
          onQuotaFetched: (payload) => {
            totalCallbacks += 1;
            if (successHandle?.active) {
              activeCallbacks += 1;
              lastEntries = payload.entries;
            } else {
              afterCloseCallbacks += 1;
            }
          },
          cwd: tempDir,
          token: TOKEN,
          port: 0,
          timeoutMs: 1500,
          cacheTtlMs: 0,
        });
        const res = await fetch(successHandle.url, { headers: { Authorization: `Bearer ${TOKEN}` } });
        const body = (await res.json().catch(() => undefined)) as any;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(res.status).toBe(200);
        expect(body?.version).toBe("quota-v1");
        expect(body?.entries).toHaveLength(1);
        expect(body.entries[0]?.percentRemaining).toBe(75);
        expect({ activeCallbacks, totalCallbacks, lastEntries: lastEntries.length, afterCloseCallbacks }).toEqual({
          activeCallbacks: 1,
          totalCallbacks: 1,
          lastEntries: 1,
          afterCloseCallbacks: 0,
        });

        fs.writeFileSync(delayPath, "180", "utf8");
        fs.rmSync(markerPath, { force: true });
        const lateFetch = fetch(successHandle.url, { headers: { Authorization: `Bearer ${TOKEN}` } }).catch(() => undefined);
        const deadline = Date.now() + 2000;
        let started = false;
        while (Date.now() < deadline) {
          if (fs.existsSync(markerPath)) {
            started = true;
            break;
          }
          await new Promise<void>((resolve) => setTimeout(resolve, 5));
        }
        expect(started).toBe(true);
        await successHandle.close();
        await lateFetch;
        await new Promise<void>((resolve) => setTimeout(resolve, 260));
        expect({ activeCallbacks, totalCallbacks, afterCloseCallbacks }).toEqual({
          activeCallbacks: 1,
          totalCallbacks: 1,
          afterCloseCallbacks: 0,
        });
        expect(successHandle.active).toBe(false);
      } finally {
        if (successHandle) await successHandle.close().catch(() => {});
        if (prevAgyBin === undefined) delete process.env.AGY_BIN;
        else process.env.AGY_BIN = prevAgyBin;
        clearAgyQuotaCache();
      }
    });
  });
});


describe("ACP core bugfix regressions", () => {
  test("title hook sets empty result after stripping a local-status-only report", async () => {
    await withTempDir("agy-title-local-report-", async (root) => {
      const titleHooks: Array<(input: any) => any> = [];
      const storage = createSettingsStorage();
      const ctx: any = createRuntimePluginCtx(root, "proj_title_local_report", {
        options: {},
        provider: { reload: async () => {}, transform: async (fn: (editor: any) => void) => { fn({ get: () => undefined, remove: () => {}, add: () => {} }); } },
        session: {
          get: async () => ({}),
          hook: async (name: string, fn: (input: any) => any) => {
            if (name === "title") titleHooks.push(fn);
            return { dispose: async () => {} };
          },
        },
      }, storage);
      const cleanup = (await plugin.setup(withPluginServices(ctx))) as (() => Promise<void>) | undefined;
      try {
        expect(titleHooks.length).toBe(2);
        const input: any = {
          sessionID: "ses_title_local_only",
          result: undefined,
          messages: [
            {
              role: "user",
              metadata: { "agy-client": { localStatus: true } },
              content: [{ type: "text", text: "Antigravity status: quota 75% remaining" }],
            },
          ],
        };
        for (const hook of titleHooks) await hook(input);
        expect(input.messages).toEqual([]);
        expect(input.result).toBe("");
      } finally {
        await cleanup?.();
      }
    });
  });

  test("credential change clears cached quota for agy-client and leaves it intact for other integrations", async () => {
    await withTempDir("agy-credential-quota-cache-", async (root) => {
      const prevAgyBin = process.env.AGY_BIN;
      process.env.AGY_BIN = process.execPath;
      clearAgyQuotaCache();
      const queue: any[] = [];
      let wake: (() => void) | undefined;
      let closed = false;
      const pushEvent = (evt: any) => {
        queue.push(evt);
        wake?.();
        wake = undefined;
      };
      const stopEvents = () => {
        closed = true;
        wake?.();
        wake = undefined;
      };
      const quotaQuery = { authMethod: "oauth-personal", apiKey: "cache-invalidation-key" };
      const lastSeen = () => getLastSeenAgyQuota({ ...quotaQuery, maxAgeMs: 60_000 });
      const storage = createSettingsStorage();
      let cleanup: (() => Promise<void>) | undefined;
      try {
        await fetchAgyQuotaStructured({
          ...quotaQuery,
          agyVersion: "1.6.0",
          usageRunner: async () => jsonUsage("Gemini"),
        });
        expect(lastSeen()).toBeDefined();

        const ctx: any = createRuntimePluginCtx(root, "proj_credential_quota_cache", {
          options: {},
          provider: { reload: async () => {}, transform: async (fn: (editor: any) => void) => { fn({ get: () => undefined, remove: () => {}, add: () => {} }); } },
          session: { get: async () => ({}), hook: async () => ({ dispose: async () => {} }) },
          event: {
            subscribe: ({ signal }: { signal?: AbortSignal } = {}) => {
              signal?.addEventListener("abort", stopEvents, { once: true });
              return {
                async *[Symbol.asyncIterator]() {
                  while (!closed && !signal?.aborted) {
                    if (queue.length > 0) {
                      yield queue.shift();
                      continue;
                    }
                    await new Promise<void>((resolve) => {
                      wake = resolve;
                    });
                  }
                },
              };
            },
          },
        }, storage);
        cleanup = (await plugin.setup(withPluginServices(ctx))) as (() => Promise<void>) | undefined;

        pushEvent({ type: "credential.switched", data: { integrationID: "anthropic" } });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(lastSeen()).toBeDefined();

        pushEvent({ type: "credential.switched", data: { integrationID: "agy-client" } });
        const deadline = Date.now() + 1_000;
        while (Date.now() < deadline && lastSeen() !== undefined) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(lastSeen()).toBeUndefined();
      } finally {
        stopEvents();
        if (cleanup) await cleanup();
        clearAgyQuotaCache();
        restoreEnv("AGY_BIN", prevAgyBin);
      }
    });
  });

  test("late permission assertion rejection after settlement does not overwrite lastPermissionDenial", async () => {
    let rejectAssert!: (err: unknown) => void;
    const assertPromise = new Promise<void>((_resolve, reject) => {
      rejectAssert = reject;
    });
    await withReloadBridge("proj_late_permission", async (bridge, directory) => {
      markInterruptedTurn(bridge, "ses_late_permission");
      const s = (bridge as any).getOrCreateSession("ses_late_permission");
      s.cwd = directory;
      s.agent = "build";
      const pending = (bridge as any).handlePermissionRequest(s, {
        sessionId: "acp_late_permission",
        options: [
          { optionId: "allow-once", name: "Allow", kind: "allow_once" },
          { optionId: "reject-once", name: "Deny", kind: "reject_once" },
        ],
        toolCall: {
          toolCallId: "call_late_permission",
          kind: "edit",
          name: "edit",
          title: "Edit src/app.ts",
          rawInput: {},
        },
      });
      expect((bridge as any).pendingPermissions.size).toBe(1);
      (bridge as any).cancelPendingPermissions(s.sessionID);
      expect(await pending).toEqual({ outcome: "cancelled" });
      expect(s.activeTurn.lastPermissionDenial).toBeUndefined();

      rejectAssert(new Error("Permission denied for edit"));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(s.activeTurn.lastPermissionDenial).toBeUndefined();
    }, {
      ctx: {
        permission: { assert: () => assertPromise, list: async () => [], reply: async () => {} },
        session: { get: async () => ({ data: { id: "ses_late_permission" } }) },
      },
    });
  });
});

describe("parallel permissions and restart resume safety", () => {
  const allowRejectOptions = [
    { optionId: "allow-once", name: "Allow", kind: "allow_once" },
    { optionId: "reject-once", name: "Deny", kind: "reject_once" },
  ];
  const permissionRequest = (toolCall: Record<string, unknown>) => ({
    sessionId: "acp_parallel_permission",
    options: allowRejectOptions,
    toolCall: {
      toolCallId: "call_parallel",
      kind: "edit",
      name: "edit_file",
      title: "Edit src/app.ts",
      locations: [{ path: path.join(process.cwd(), "src", "app.ts") }],
      rawInput: {},
      ...toolCall,
    },
  });

  test("permission timeout rejects only the timed-out acpPermissionId while a sibling prompt stays active", async () => {
    const directory = process.cwd();
    const originalSetTimeout = globalThis.setTimeout;
    const timeoutCallbacks: Array<() => void> = [];
    (globalThis as any).setTimeout = ((fn: any, ms?: number, ...args: any[]) => {
      if (ms === 300_000) {
        timeoutCallbacks.push(() => fn(...args));
        const timer = originalSetTimeout(() => {}, ms);
        timer.unref?.();
        return timer;
      }
      return originalSetTimeout(fn as any, ms as any, ...args);
    }) as typeof setTimeout;
    const pendingRequests: Array<{ id: string; metadata: Record<string, unknown> }> = [];
    const assertResolvers = new Map<string, () => void>();
    const replies: Array<{ sessionID: string; requestID: string; decision: string; message?: string }> = [];
    let requestSeq = 0;
    const bridge = makeDisabledBridge(directory, {
      projectID: "proj_permission_timeout",
      permission: {
        assert: (req: any) => new Promise<void>((resolve) => {
          const acpPermissionId = req.metadata.acpPermissionId as string;
          assertResolvers.set(acpPermissionId, resolve);
          pendingRequests.push({ id: `req_${++requestSeq}`, metadata: req.metadata });
        }),
        list: async () => pendingRequests,
        reply: async (input: any) => { replies.push(input); },
      },
      session: { get: async () => ({ data: { id: "ses_permission_timeout" } }) },
    });
    try {
      const s = (bridge as any).getOrCreateSession("ses_permission_timeout");
      s.cwd = directory;
      s.agent = "build";
      const first = (bridge as any).handlePermissionRequest(s, permissionRequest({ toolCallId: "call_timeout_1", title: "Edit first.ts" }));
      const second = (bridge as any).handlePermissionRequest(s, permissionRequest({ toolCallId: "call_timeout_2", title: "Edit second.ts" }));
      await delay(0);
      expect((bridge as any).pendingPermissions.size).toBe(2);
      expect(timeoutCallbacks).toHaveLength(2);
      const firstId = pendingRequests[0]!.metadata.acpPermissionId;
      const secondId = pendingRequests[1]!.metadata.acpPermissionId;
      expect(typeof firstId).toBe("string");
      expect(typeof secondId).toBe("string");
      expect(firstId).not.toBe(secondId);

      timeoutCallbacks[0]!();
      await delay(0);
      expect(await first).toEqual({ outcome: "cancelled" });
      expect(replies).toHaveLength(1);
      expect(replies[0]!.requestID).toBe(pendingRequests[0]!.id);
      expect(replies[0]!.decision).toBe("reject");
      expect(replies[0]!.message).toBe("Permission request timed out. Send your message again to retry.");
      expect((bridge as any).pendingPermissions.size).toBe(1);

      let secondSettled = false;
      void second.then(() => { secondSettled = true; });
      await delay(5);
      expect(secondSettled).toBe(false);

      assertResolvers.get(secondId as string)?.();
      expect(await second).toEqual({ outcome: "selected", optionId: "allow-once" });
      expect(replies).toHaveLength(1);
      expect((bridge as any).pendingPermissions.size).toBe(0);
    } finally {
      (globalThis as any).setTimeout = originalSetTimeout;
      await bridge.disposeAll({ allowHandover: false });
    }
  });

  test("handleInterrupt settles pending parallel permissions as cancelled without recording a denial", async () => {
    const directory = process.cwd();
    const pending: Array<{ id: string; metadata: Record<string, unknown> }> = [];
    const rejects = new Map<string, (err: unknown) => void>();
    const replies: any[] = [];
    let seq = 0;
    const permission = {
      assert: (req: any) => new Promise<void>((_resolve, reject) => {
        const id = req.metadata.acpPermissionId as string;
        rejects.set(id, reject);
        pending.push({ id: `req_${++seq}`, metadata: req.metadata });
      }),
      list: async () => pending,
      reply: async (input: any) => {
        replies.push(input);
        const target = pending.find((p) => p.id === input.requestID);
        if (target && input.decision === "reject") rejects.get(target.metadata.acpPermissionId as string)?.(new Error("Permission denied"));
      },
    };
    await withReloadBridge("proj_perm_cancel", async (bridge, directory) => {
      const sessionID = "ses_perm_cancel";
      markInterruptedTurn(bridge, sessionID);
      const s = (bridge as any).getOrCreateSession(sessionID);
      s.cwd = directory;
      s.agent = "build";
      const turn = s.activeTurn;
      const first = (bridge as any).handlePermissionRequest(s, permissionRequest({ toolCallId: "call_cancel_1", title: "Edit one.ts" }));
      const second = (bridge as any).handlePermissionRequest(s, permissionRequest({ toolCallId: "call_cancel_2", title: "Edit two.ts" }));
      await delay(0);
      expect((bridge as any).pendingPermissions.size).toBe(2);
      await bridge.handleInterrupt(sessionID, "Interrupted by user");
      const [r1, r2] = await Promise.all([first, second]);
      expect(r1).toEqual({ outcome: "cancelled" });
      expect(r2).toEqual({ outcome: "cancelled" });
      expect(r1.optionId).toBeUndefined();
      expect(r2.optionId).toBeUndefined();
      expect(replies.map((r) => r.decision)).toEqual(["reject", "reject"]);
      expect(turn.lastPermissionDenial).toBeUndefined();
      expect(s.activeTurn).toBeUndefined();
    }, { ctx: { permission, session: { get: async () => ({ data: { id: "ses_perm_cancel" } }) } } });
  });

  test("parallel blocked denial followed by a concurrent plain decline preserves the blocked denial", async () => {
    const directory = process.cwd();
    const pending: Array<{ id: string; metadata: Record<string, unknown> }> = [];
    const assertSettlers = new Map<string, { resolve: () => void; reject: (err: unknown) => void }>();
    let seq = 0;
    const permission = {
      assert: (req: any) => new Promise<void>((resolve, reject) => {
        const id = req.metadata.acpPermissionId as string;
        assertSettlers.set(id, { resolve, reject });
        pending.push({ id: `req_${++seq}`, metadata: req.metadata });
      }),
      list: async () => pending,
      reply: async () => {},
    };
    await withReloadBridge("proj_perm_parallel_denial", async (bridge, directory) => {
      const sessionID = "ses_parallel_denial";
      markInterruptedTurn(bridge, sessionID);
      const s = (bridge as any).getOrCreateSession(sessionID);
      s.cwd = directory;
      s.agent = "build";
      const first = (bridge as any).handlePermissionRequest(s, permissionRequest({
        toolCallId: "call_blocked",
        kind: "edit",
        name: "edit_file",
        title: "Edit blocked.ts",
        locations: [{ path: path.join(directory, "src", "blocked.ts") }],
      }));
      const second = (bridge as any).handlePermissionRequest(s, permissionRequest({
        toolCallId: "call_declined",
        kind: "execute",
        name: "run_command",
        title: "Run declined command",
        locations: [],
        rawInput: { CommandLine: "git status" },
      }));
      await delay(0);
      const firstId = pending[0]!.metadata.acpPermissionId as string;
      const secondId = pending[1]!.metadata.acpPermissionId as string;
      assertSettlers.get(firstId)!.reject({
        _tag: "Tool.Error",
        message: "Permission denied: edit",
        error: { _tag: "Permission.BlockedError", reason: "Policy rejected edit" },
      });
      expect(await first).toEqual({ outcome: "selected", optionId: "reject-once" });
      expect(s.activeTurn.lastPermissionDenial).toEqual(expect.objectContaining({ kind: "blocked", action: "edit", message: "Policy rejected edit" }));
      assertSettlers.get(secondId)!.reject(new Error("Permission denied by user"));
      expect(await second).toEqual({ outcome: "selected", optionId: "reject-once" });
      expect(s.activeTurn.lastPermissionDenial).toEqual(expect.objectContaining({ kind: "blocked", action: "edit", message: "Policy rejected edit" }));
      expect(s.activeTurn.hasTextAfterLastPermissionDenial).toBe(false);
    }, { ctx: { permission, session: { get: async () => ({ data: { id: "ses_parallel_denial" } }) } } });
  });
});


describe("server polish shell and push hooks", () => {
  async function withPolishPlugin(
    prefix: string,
    fn: (
      harness: {
        readonly getShellHook: () => ((input: any) => Promise<void> | void) | undefined;
        readonly getPushHook: () => ((input: any) => Promise<void> | void) | undefined;
        readonly getSessionHook: (name: string) => ((input: any) => Promise<void> | void) | undefined;
      },
      root: string,
    ) => Promise<void>,
    storage = createReloadTestStorage(),
  ) {
    await withTempDir(prefix, async (root) => {
      let shellHook: ((input: any) => Promise<void> | void) | undefined;
      let pushHook: ((input: any) => Promise<void> | void) | undefined;
      await withEventQueuePlugin({
        directory: root,
        storage,
        settings: { quotaBridge: { enabled: true } },
        ctx: {
          options: {},
          provider: { reload: async () => {}, transform: async (fn: (editor: any) => void) => { fn({ get: () => undefined, remove: () => {}, add: () => {} }); } },
          shell: { hook: async (name: string, fn: (input: any) => Promise<void> | void) => { if (name === "create.before") shellHook = fn; return { dispose: async () => {} }; } },
          experimental: { push: { hook: async (name: string, fn: (input: any) => Promise<void> | void) => { if (name === "send") pushHook = fn; return { dispose: async () => {} }; } } },
        },
      }, async (handle) => {
        await fn({
          getShellHook: () => shellHook,
          getPushHook: () => pushHook,
          getSessionHook: (name) => handle.sessionHooks.get(name)?.[0],
        }, root);
      });
    });
  }

  test("shell create.before strips the plugin-generated quota token while preserving user-supplied values and process.env", async () => {
    const prevTokenEnv = process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const prevPortEnv = process.env[QUOTA_BRIDGE_PORT_ENV];
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    delete process.env[QUOTA_BRIDGE_PORT_ENV];
    try {
      await withPolishPlugin("agy-shell-token-", async (harness, root) => {
        const shellHook = harness.getShellHook();
        expect(shellHook).toBeDefined();
        const generated = process.env[QUOTA_BRIDGE_TOKEN_ENV];
        expect(generated).toBeTruthy();

        const env: Record<string, string | undefined> = { [QUOTA_BRIDGE_TOKEN_ENV]: generated, OTHER: "keep" };
        await shellHook!({ command: "echo hi", cwd: root, timeout: 1_000, shell: "pwsh", env });
        expect(env[QUOTA_BRIDGE_TOKEN_ENV]).toBeUndefined();
        expect(env.OTHER).toBe("keep");
        expect(process.env[QUOTA_BRIDGE_TOKEN_ENV]).toBe(generated);

        const userEnv: Record<string, string | undefined> = { [QUOTA_BRIDGE_TOKEN_ENV]: "user-supplied-token-value-1234567890ab" };
        await shellHook!({ command: "echo hi", cwd: root, timeout: 1_000, shell: "pwsh", env: userEnv });
        expect(userEnv[QUOTA_BRIDGE_TOKEN_ENV]).toBe("user-supplied-token-value-1234567890ab");

        const lowerKey = QUOTA_BRIDGE_TOKEN_ENV.toLowerCase();
        const lowerEnv: Record<string, string | undefined> = { [lowerKey]: generated };
        await shellHook!({ command: "echo hi", cwd: root, timeout: 1_000, shell: "pwsh", env: lowerEnv });
        if (process.platform === "win32") expect(lowerEnv[lowerKey]).toBeUndefined();
        else expect(lowerEnv[lowerKey]).toBe(generated);
      });
    } finally {
      restoreEnv(QUOTA_BRIDGE_TOKEN_ENV, prevTokenEnv);
      restoreEnv(QUOTA_BRIDGE_PORT_ENV, prevPortEnv);
    }
  });

  test("shell create.before leaves env untouched when the quota token is user-supplied (wroteEnvToken false)", async () => {
    const prevTokenEnv = process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const prevPortEnv = process.env[QUOTA_BRIDGE_PORT_ENV];
    const userToken = "user-fixed-token-0123456789abcdef012345";
    process.env[QUOTA_BRIDGE_TOKEN_ENV] = userToken;
    delete process.env[QUOTA_BRIDGE_PORT_ENV];
    try {
      await withPolishPlugin("agy-shell-token-user-", async (harness, root) => {
        const shellHook = harness.getShellHook();
        expect(shellHook).toBeDefined();
        const env: Record<string, string | undefined> = { [QUOTA_BRIDGE_TOKEN_ENV]: userToken };
        await shellHook!({ command: "echo hi", cwd: root, timeout: 1_000, shell: "pwsh", env });
        expect(env[QUOTA_BRIDGE_TOKEN_ENV]).toBe(userToken);
        expect(process.env[QUOTA_BRIDGE_TOKEN_ENV]).toBe(userToken);
      });
    } finally {
      restoreEnv(QUOTA_BRIDGE_TOKEN_ENV, prevTokenEnv);
      restoreEnv(QUOTA_BRIDGE_PORT_ENV, prevPortEnv);
    }
  });

  test("push send elevates attention only for failed agy-client turns with 401 or 403", async () => {
    await withPolishPlugin("agy-push-attention-", async (harness, root) => {
      const pushHook = harness.getPushHook();
      expect(pushHook).toBeDefined();
      const contextHook = harness.getSessionHook("context");
      expect(contextHook).toBeDefined();
      await contextHook!({
        sessionID: "ses_push_agy",
        agent: "build",
        model: { providerID: "agy-client" },
        messages: [],
        system: [],
        options: {},
        tools: {},
      });

      const makePayload = (overrides: Record<string, unknown> = {}) => ({
        id: "push-1",
        type: "turn",
        sessionID: "ses_push_agy",
        directory: root,
        time: Date.now(),
        attention: false,
        data: { outcome: "failed", error: { type: "api", status: 401 } },
        title: "Turn failed",
        body: "body",
        skip: false,
        ...overrides,
      });

      const unauthorized = makePayload();
      await pushHook!(unauthorized);
      expect(unauthorized.attention).toBe(true);

      const forbidden = makePayload({ data: { outcome: "failed", error: { type: "api", status: 403 } } });
      await pushHook!(forbidden);
      expect(forbidden.attention).toBe(true);

      for (const status of [429, 503]) {
        const payload = makePayload({ data: { outcome: "failed", error: { type: "api", status } } });
        await pushHook!(payload);
        expect(payload.attention).toBe(false);
      }

      const succeeded = makePayload({ data: { outcome: "succeeded", error: { type: "api", status: 401 } } });
      await pushHook!(succeeded);
      expect(succeeded.attention).toBe(false);

      const foreign = makePayload({ sessionID: "ses_not_agy_client" });
      await pushHook!(foreign);
      expect(foreign.attention).toBe(false);
    }, createSettingsStorage());
  });

  test("model.request caches fork.sessionID across primary turns and invalidates on session.deleted", async () => {
    await withTempDir("agy-fork-cache-", async (root) => {
      let sessionGetCalls = 0;
      let forkID = "parent_fork_1";
      const sessionHooks = new Map<string, Array<(input: any) => any>>();
      let pushEvent: ((evt: any) => void) | undefined;
      let closeEvents: (() => void) | undefined;
      const eventQueue: any[] = [];
      let waiter: (() => void) | undefined;

      const ctx: any = createRuntimePluginCtx(root, "proj_fork_cache", {
        provider: { reload: async () => {}, transform: async () => {} },
        aisdk: { hook: async () => {} },
        session: {
          hook: async (name: string, fn: (input: any) => any) => {
            const list = sessionHooks.get(name) ?? [];
            list.push(fn);
            sessionHooks.set(name, list);
          },
          get: async ({ sessionID }: { readonly sessionID: string }) => {
            if (sessionID === "ses_fork_cached") {
              sessionGetCalls += 1;
              return { id: sessionID, fork: { sessionID: forkID } };
            }
            return {};
          },
        },
        event: {
          subscribe: ({ signal }: { readonly signal?: AbortSignal }) => ({
            async *[Symbol.asyncIterator]() {
              let done = false;
              const wake = () => { const w = waiter; waiter = undefined; w?.(); };
              pushEvent = (evt) => { eventQueue.push(evt); wake(); };
              closeEvents = () => { done = true; wake(); };
              signal?.addEventListener("abort", () => { done = true; wake(); }, { once: true });
              while (!done) {
                while (eventQueue.length > 0) yield eventQueue.shift();
                if (done) break;
                await new Promise<void>((resolve) => { waiter = resolve; });
              }
            },
          }),
        },
      });

      const dispose = await (plugin as any).setup(withPluginServices(ctx));
      try {
        const modelRequestHook = sessionHooks.get("model.request")?.[0];
        expect(modelRequestHook).toBeDefined();

        const req1 = { sessionID: "ses_fork_cached", kind: "primary", agent: "build", model: {}, headers: {} as Record<string, string> };
        await modelRequestHook!(req1);
        expect(req1.headers["x-opencode-fork-session-id"]).toBe("parent_fork_1");
        expect(sessionGetCalls).toBe(1);

        const req2 = { sessionID: "ses_fork_cached", kind: "primary", agent: "build", model: {}, headers: {} as Record<string, string> };
        await modelRequestHook!(req2);
        expect(req2.headers["x-opencode-fork-session-id"]).toBe("parent_fork_1");
        expect(sessionGetCalls).toBe(1);

        forkID = "parent_fork_2";
        pushEvent?.({ type: "session.deleted", data: { sessionID: "ses_fork_cached" } });
        await new Promise((r) => setTimeout(r, 25));

        const req3 = { sessionID: "ses_fork_cached", kind: "primary", agent: "build", model: {}, headers: {} as Record<string, string> };
        await modelRequestHook!(req3);
        expect(req3.headers["x-opencode-fork-session-id"]).toBe("parent_fork_2");
        expect(sessionGetCalls).toBe(2);
      } finally {
        closeEvents?.();
        if (typeof dispose === "function") await dispose();
      }
    });
  });









});

describe("pre-cap scrubbing margin and head/tail retention", () => {
  test("serializeCappedToolInput and formatCodeModeToolOutput scrub PEM blocks crossing truncation boundaries and preserve scrubbed tails", () => {
    const pem = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEAtestkeymaterial0123456789abcdef",
      "-----END RSA PRIVATE KEY-----",
    ].join("\n");

    const inputCap = 512;
    const inputText = `${"a".repeat(200)}${pem}${"b".repeat(80_000)}`;
    const serialized = serializeCappedToolInput({ payload: inputText }, { maxChars: inputCap, scrub: true });
    expect(serialized.length).toBeLessThanOrEqual(inputCap);
    expect(serialized).not.toContain("PRIVATE KEY");
    expect(serialized).not.toContain("testkeymaterial");
    expect(serialized).toContain("[REDACTED]");

    const boundaryText = `${"a".repeat(inputCap - 10)}${pem}${"b".repeat(80_000)}`;
    const boundarySerialized = serializeCappedToolInput({ payload: boundaryText }, { maxChars: inputCap, scrub: true });
    expect(boundarySerialized.length).toBeLessThanOrEqual(inputCap);
    expect(boundarySerialized).not.toContain("PRIVATE KEY");
    expect(boundarySerialized).not.toContain("testkeymaterial");

    const hugeOutput =
      `HEAD_START\n${"h".repeat(100_000)}\n${pem}\nTAIL_SECRET=${pem}\n${"t".repeat(10_000)}\nFINAL_TAIL_MARKER`;
    const formatted = formatCodeModeToolOutput({ result: hugeOutput }, false);
    expect(formatted.length).toBeLessThanOrEqual(65_536);
    expect(formatted.startsWith("HEAD_START\n")).toBe(true);
    expect(formatted.endsWith("FINAL_TAIL_MARKER")).toBe(true);
    expect(formatted).toContain("[REDACTED]");
    expect(formatted).not.toContain("PRIVATE KEY");
    expect(formatted).not.toContain("testkeymaterial");
    expect(formatted).toMatch(/\n\.\.\.\[truncated \d+ chars at 65536-char limit\]\.\.\.\n/);
  });

  test("formatCodeModeToolOutput emits compact JSON and skips pretty JSON stringify on payloads already exceeding TOOL_OUTPUT_MAX_CHARS", () => {
    expect(formatCodeModeToolOutput({ result: { a: 1, nested: { b: 2 } }, logs: ["hi"] }, false)).toBe('{"a":1,"nested":{"b":2}}\n\nLogs:\nhi');
    const big = { items: Array.from({ length: 5_000 }, (_, i) => `entry-${i}-${"x".repeat(10)}`) };
    const out = formatCodeModeToolOutput({ result: big }, false);
    expect(out.length).toBeLessThanOrEqual(65_536);
    expect(out.startsWith('{"items":["entry-0-')).toBe(true);
    expect(out.endsWith('"]}')).toBe(true);
  });

  test("formatCodeModeToolOutput renders Failed call before Completed calls with capped input", () => {
    const out = formatCodeModeToolOutput({
      error: "boom",
      kind: "ToolFailure",
      failedCall: { tool: "read", input: { path: "missing.txt", pattern: "x".repeat(300) }, error: "ENOENT" },
      completedCalls: [{ tool: "read", status: "error", durationMs: 3 }],
    }, true);
    expect(out).toContain('Failed call: read({"path":"missing.txt","pattern":"');
    expect(out).toContain(" -> ENOENT");
    expect(out.indexOf("Failed call:")).toBeLessThan(out.indexOf("Completed calls:"));
    const failedLine = out.split("\n").find((line) => line.startsWith("Failed call:")) ?? "";
    expect(failedLine.length).toBeLessThanOrEqual(360);
    expect(failedLine).not.toContain("x".repeat(210));
  });
});

describe("B26 scrub-before-cap and post-redaction re-cap", () => {
  const pem = [
    "-----BEGIN RSA PRIVATE KEY-----",
    "MIIEowIBAAKCAQEAtestkeymaterial0123456789abcdef",
    "-----END RSA PRIVATE KEY-----",
  ].join("\n");
  const pad = (ch: string, length: number) => ch.repeat(length);
  const b26Cases: Array<{ name: string; raw: unknown; isError?: boolean; secrets: string[] }> = [
    {
      name: "JSON results (secret marker at head cap boundary)",
      raw: { result: { pad: pad("j", 32_650), pem, suffix: pad("s", 40_000) } },
      secrets: ["PRIVATE KEY", "testkeymaterial"],
    },
    {
      name: "JSON results (secret key name at tail cap boundary)",
      raw: { result: { pad: pad("j", 33_000), token: "B26JsonSecretValue", suffix: pad("s", 32_726) } },
      secrets: ["B26JsonSecretValue"],
    },
    {
      name: "logs",
      raw: { result: 1, logs: [`${pad("l", 8_100)}${pem}${pad("z", 10_000)}`] },
      secrets: ["PRIVATE KEY", "testkeymaterial"],
    },
    {
      name: "string warnings",
      raw: { result: "ok", warnings: [`${pad("w", 900)}${pem}${pad("x", 500)}`] },
      secrets: ["PRIVATE KEY", "testkeymaterial"],
    },
    {
      name: "structured warning messages",
      raw: { result: "ok", warnings: [{ kind: "Warn", message: `${pad("m", 900)}${pem}${pad("y", 500)}` }] },
      secrets: ["PRIVATE KEY", "testkeymaterial"],
    },
    {
      name: "structured warning suggestions",
      raw: { result: "ok", warnings: [{ kind: "Warn", message: "warn", suggestions: [`${pad("s", 4_000)}${pem}${pad("t", 500)}`] }] },
      secrets: ["PRIVATE KEY", "testkeymaterial"],
    },
    {
      name: "failed-call input",
      raw: { error: "boom", kind: "ToolFailure", failedCall: { tool: "read", input: { pad: pad("f", 100), pem }, error: "ENOENT" } },
      isError: true,
      secrets: ["PRIVATE KEY", "testkeymaterial"],
    },
  ];

  test.each(b26Cases)("scrub-before-cap applies to $name", ({ raw, isError, secrets }) => {
    const output = formatCodeModeToolOutput(raw, isError ?? false);
    expect(output.length).toBeLessThanOrEqual(TOOL_OUTPUT_MAX_CHARS);
    expect(output).toContain("[REDACTED]");
    for (const secret of secrets) expect(output).not.toContain(secret);
  });

  test("scrubAndTruncateToolOutput re-caps when redaction expands an input within TOOL_OUTPUT_MAX_CHARS", () => {
    const segment = "&token=B26SECRET";
    const input = segment.repeat(Math.floor(TOOL_OUTPUT_MAX_CHARS / segment.length));
    expect(input.length).toBeLessThanOrEqual(TOOL_OUTPUT_MAX_CHARS);
    expect(scrubSecrets(input).length).toBeGreaterThan(TOOL_OUTPUT_MAX_CHARS);
    const output = scrubAndTruncateToolOutput(input);
    expect(output.length).toBeLessThanOrEqual(TOOL_OUTPUT_MAX_CHARS);
    expect(output).toContain("[REDACTED]");
    expect(output).not.toContain("B26SECRET");
  });
});

describe("Track A startup and session performance", () => {
  test("A1: quota RPC enables SWR with 300s window and pauses background refresh when blocked", async () => {
    clearAgyQuotaCache();
    let rpcHandlers: Record<string, (input: any, rpcCtx: any) => Promise<any>> | undefined;
    const seenOptions: Array<{ staleWhileRevalidateMs?: number; forceRefresh?: boolean; canBackgroundRefresh?: () => boolean }> = [];
    const fetchSpy = spyOn(await import("../src/binary.js"), "fetchAgyQuotaStructured").mockImplementation(async (opts: any) => {
      seenOptions.push({
        staleWhileRevalidateMs: opts?.staleWhileRevalidateMs,
        forceRefresh: opts?.forceRefresh,
        canBackgroundRefresh: opts?.canBackgroundRefresh,
      });
      return { buckets: [], text: "## Antigravity Quota\n\nOK" };
    });
    const hydrateSpy = spyOn(AgySessionBridge.prototype, "hydrateCatalog").mockImplementation(async () => {});
    const maybeProbeSpy = spyOn(AgySessionBridge.prototype, "maybeStartEmptyCatalogProbe").mockImplementation(async () => ({ status: "skipped", reason: "stubbed" }));
    const blockSpy = spyOn(AgySessionBridge.prototype, "getGlobalBlockState");

    const ctx: any = createRuntimePluginCtx(process.cwd(), "proj_a1_swr", {
      integration: { transform: async () => ({ dispose: async () => {} }), connection: { active: async () => undefined } },
      rpc: {
        register: async (_def: any, handlers: any) => {
          rpcHandlers = handlers;
          return { events: { emit: async () => {} }, dispose: async () => {} };
        },
      },
    });

    let dispose: (() => Promise<void>) | undefined;
    try {
      dispose = (await plugin.setup(withPluginServices(ctx))) as () => Promise<void>;
      const result = await rpcHandlers!.quota({}, { error: (code: string, msg: string) => ({ code, msg }) });
      expect(result.text).toContain("Antigravity Quota");
      expect(seenOptions).toHaveLength(1);
      expect(seenOptions[0].staleWhileRevalidateMs).toBe(300_000);
      expect(seenOptions[0].forceRefresh).toBeUndefined();
      expect(typeof seenOptions[0].canBackgroundRefresh).toBe("function");

      blockSpy.mockReturnValue({ kind: "none" });
      expect(seenOptions[0].canBackgroundRefresh!()).toBe(true);

      blockSpy.mockReturnValue({ kind: "tos_disabled", message: "blocked" });
      expect(seenOptions[0].canBackgroundRefresh!()).toBe(false);

      blockSpy.mockReturnValue({ kind: "none" });
      await dispose();
      dispose = undefined;
      expect(seenOptions[0].canBackgroundRefresh!()).toBe(false);
    } finally {
      await dispose?.();
      blockSpy.mockRestore();
      fetchSpy.mockRestore();
      hydrateSpy.mockRestore();
      maybeProbeSpy.mockRestore();
      clearAgyQuotaCache();
    }
  });

  test("A2: plugin setup skips eager websearch initialization until the transform is re-applied", async () => {
    const hydrateSpy = spyOn(AgySessionBridge.prototype, "hydrateCatalog").mockImplementation(async () => {});
    const maybeProbeSpy = spyOn(AgySessionBridge.prototype, "maybeStartEmptyCatalogProbe").mockImplementation(async () => ({ status: "skipped", reason: "stubbed" }));
    let websearchTransformFn: ((editor: any) => void) | undefined;
    let websearchProvidersCalls = 0;
    let rpcHandlers: Record<string, (input: any) => Promise<any>> | undefined;
    const ctx: any = createRuntimePluginCtx(process.cwd(), "proj_a2_lazy_ws", {
      options: { quotaBridge: { enabled: false }, codeMode: { enabled: true }, skills: false, worktrees: false },
      integration: { transform: async () => ({ dispose: async () => {} }), connection: { active: async () => undefined } },
      websearch: {
        transform: async (fn: any) => {
          websearchTransformFn = fn;
          await fn({ default: { get: () => true } });
          return { dispose: async () => {} };
        },
        providers: async () => {
          websearchProvidersCalls += 1;
          return { data: [{ id: "tavily", name: "Tavily" }] };
        },
        query: async () => ({ data: { providerID: "tavily", results: [] } }),
      },
      rpc: {
        register: async (_def: any, handlers: any) => {
          rpcHandlers = handlers;
          return { events: { emit: async () => {} }, dispose: async () => {} };
        },
      },
    });
    let dispose: (() => Promise<void>) | undefined;
    try {
      dispose = (await plugin.setup(withPluginServices(ctx))) as () => Promise<void>;
      expect(websearchProvidersCalls).toBe(0);
      const statusBefore = await rpcHandlers!.status({ verbose: true });
      expect(statusBefore.summary).not.toContain("websearch");
      expect(websearchProvidersCalls).toBe(0);
      expect(websearchTransformFn).toBeDefined();
      websearchTransformFn!({ default: { get: () => true } });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(websearchProvidersCalls).toBe(1);
      const statusAfter = await rpcHandlers!.status({ verbose: true });
      expect(statusAfter.summary).toContain("websearch");
    } finally {
      await dispose?.();
      hydrateSpy.mockRestore();
      maybeProbeSpy.mockRestore();
    }
  });

  test("A3: resetSession with overlapTeardown returns before slow closeSession finishes and disposeAll drains it", async () => {
    let releaseClose!: () => void;
    const closeTimeouts: Array<number | undefined> = [];
    const disposeGraces: Array<number | undefined> = [];
    let closeStarted = false;
    let disposeFinished = false;
    const fakeProc: any = {
      isClosed: false,
      supportsCloseSession: () => true,
      closeSession: async (_sid: string, timeoutMs?: number) => {
        closeStarted = true;
        closeTimeouts.push(timeoutMs);
        await new Promise<void>((resolve) => { releaseClose = resolve; });
      },
      dispose: async (graceMs?: number) => {
        disposeGraces.push(graceMs);
        if (graceMs === 0) releaseClose?.();
        disposeFinished = true;
        fakeProc.isClosed = true;
      },
    };
    const bridge = makeDisabledBridge(process.cwd(), { projectID: "proj_a3_overlap" });
    try {
      const s = (bridge as any).getOrCreateSession("ses_a3");
      s.proc = fakeProc;
      s.acpSessionId = "acp_a3_1";
      (bridge as any).activeProcs.add(fakeProc);

      await bridge.resetSession("ses_a3", { reason: "Session history changed", overlapTeardown: true });
      expect(closeStarted).toBe(true);
      expect(closeTimeouts).toEqual([500]);
      expect(disposeFinished).toBe(false);
      expect(s.proc).toBeUndefined();
      expect(s.acpSessionId).toBeUndefined();
      expect(bridge.getActiveSessionCount()).toBe(0);

      await bridge.disposeAll({ allowHandover: false });
      expect(disposeFinished).toBe(true);
      expect(disposeGraces).toContain(0);
    } finally {
      releaseClose?.();
      await bridge.disposeAll({ allowHandover: false });
    }
  });

  test("A4: scheduleStaleCatalogProbe defers stale catalog probe and cancels on catalog refresh or dispose", async () => {
    const staleTimestamp = Date.now() - CATALOG_REFRESH_TTL_MS - 1_000;
    const storage = createReloadTestStorage();
    await storage.set("opencode-agy-client:catalog:v1", {
      version: 1,
      models: [{ id: "gemini-cached", name: "Gemini Cached", family: "gemini-cached", defaultAcpModelId: "gemini-cached", variants: [] }],
      probed: {},
      contextLimits: {},
      updatedAt: staleTimestamp,
    });
    let probeCalls = 0;
    const bridge = makeDisabledBridge(process.cwd(), {
      projectID: "proj_a4_defer",
      storage,
      integration: {
        connection: {
          active: async () => ({ id: "conn_oauth-personal", label: "oauth-personal" }),
          resolve: async () => ({ credential: { type: "external", methodID: "oauth-personal" } }),
          status: async () => {},
        },
      },
    }, {
      resolveBinaryDiagnostic: () => ({ path: "agy", error: null }),
      probeRunner: async () => {
        probeCalls += 1;
        return sessionModels("gemini-fresh", "Gemini Fresh");
      },
    });
    try {
      await bridge.hydrateCatalog();
      await bridge.resolveAuth();
      expect(bridge.hasHydratedCatalog()).toBe(true);
      expect(bridge.isCatalogStale()).toBe(true);

      bridge.scheduleStaleCatalogProbe(60);
      expect(probeCalls).toBe(0);

      // Refreshing catalog from a session turn cancels the deferred stale probe timer.
      (bridge as Loose).updateCatalogFromSessionData(sessionModels("gemini-turn", "Gemini Turn"));
      await new Promise((r) => setTimeout(r, 90));
      expect(probeCalls).toBe(0);
      expect(bridge.isCatalogStale()).toBe(false);
    } finally {
      await bridge.disposeAll({ allowHandover: false });
    }
  });

});

describe("bridge interaction gaps: read-only child enforcement, retire hardening, cooldown identity", () => {
  test("pending reload read-only children report read-only before restoreInterruptedRuns", async () => {
    const storage = createReloadTestStorage();
    await storage.set("opencode-agy-client:interrupted-subagents", {
      savedAt: Date.now(),
      reason: "reload",
      runs: [
        { parentSessionID: "p1", childSessionID: "child_explore", parentCwd: process.cwd(), agent: "explore", description: "look", model: { providerID: "openai", id: "gpt-5.4" }, readOnly: false },
        { parentSessionID: "p1", childSessionID: "child_ro", parentCwd: process.cwd(), agent: "general", description: "audit", model: { providerID: "openai", id: "gpt-5.4" }, readOnly: true },
        { parentSessionID: "p1", childSessionID: "child_rw", parentCwd: process.cwd(), agent: "general", description: "edit", model: { providerID: "openai", id: "gpt-5.4" }, readOnly: false },
      ],
    });
    const broker = new SubagentBroker({
      storage,
      session: { hook: async () => ({ dispose() {} }), get: async () => undefined },
      permission: { hook: async () => ({ dispose() {} }) },
      tool: { hook: async () => ({ dispose() {} }) },
    } as any, process.cwd());
    try {
      await broker.hydrateReloadCancelledChildren();
      expect(broker.isReadOnlyChildSession("child_explore")).toBe(true);
      expect(broker.isReadOnlyChildSession("child_ro")).toBe(true);
      expect(broker.isReadOnlyChildSession("child_rw")).toBe(false);
      expect(broker.isReadOnlyChildSession("child_unknown")).toBe(false);
    } finally {
      await broker.dispose();
    }
  });

  test("restore-dropped read-only children stay read-only on turn prep (metadata and explore agent)", async () => {
    const directory = process.cwd();
    const procRecords: Array<{ servers: string[]; disposed: boolean }> = [];
    const makeProc = (): any => {
      const rec = { servers: [] as string[], disposed: false };
      procRecords.push(rec);
      const proc: any = makeFakeAcpProc({
        supportsEmbeddedContext: () => false,
        supportsImage: () => false,
        supportsResumeSession: () => false,
        supportsForkSession: () => false,
        supportsCloseSession: () => false,
        authenticateIfConfigured: async () => true,
        withAuthRetry: async (fn: () => Promise<any>) => await fn(),
        newSession: async () => ({ sessionId: `acp_${procRecords.length}` }),
        resumeSession: async (sid: string) => ({ sessionId: sid }),
        forkSession: async () => ({ sessionId: "acp_fork" }),
        prompt: async () => ({ stopReason: "end_turn" }),
        rebindHandlers: () => {},
        setMcpServers: (servers: any[]) => { rec.servers = servers.map((srv) => srv.name); },
        dispose: async () => { rec.disposed = true; proc.isClosed = true; }
      });
      return proc;
    };
    const infos: Record<string, any> = {
      ses_child_meta: { parentID: "p1", agent: "general", metadata: { opencodeAgyClientSubagent: { readOnly: true, agent: "general" } }, location: { directory } },
      ses_child_explore: { parentID: "p1", agent: "explore", location: { directory } },
      ses_plain: { agent: "build", location: { directory } },
    };
    const bridge = makeDisabledBridge(directory, {
      projectID: "proj_gap_child",
      permission: { assert: async () => {}, list: async () => [] },
      session: { get: async ({ sessionID }: any) => infos[sessionID] },
    }, {
      mcpForward: { enabled: true, allow: ["fwd-srv"] },
      getOpenCodeMcpServers: () => [["fwd-srv", { type: "local", command: ["fwd-srv-bin"] }]],
      subagentBroker: {
        isEnabled: true,
        isChildSession: () => false,
        isReadOnlyChildSession: () => false,
        hasActiveRuns: () => false,
        buildMcpServer: async () => ({ type: "http", name: "opencode-subagent", url: "http://127.0.0.1:9/mcp", headers: [] }),
        revokeSession: async () => {},
        dispose: async () => {},
      },
      createProc: makeProc,
    });
    try {
      const sessions: Record<string, any> = {};
      for (const sid of ["ses_child_meta", "ses_child_explore", "ses_plain"]) {
        const s = (bridge as any).getOrCreateSession(sid);
        await (bridge as any).ensureAcpSession(s, "gemini-4-neon");
        sessions[sid] = s;
      }
      expect(sessions.ses_child_meta.isReadOnlySubagentChild).toBe(true);
      expect(sessions.ses_child_explore.isReadOnlySubagentChild).toBe(true);
      expect(sessions.ses_plain.isReadOnlySubagentChild).toBeFalsy();
      expect(procRecords[0].servers).not.toContain("fwd-srv");
      expect(procRecords[1].servers).not.toContain("fwd-srv");
      expect(procRecords[2].servers).toContain("fwd-srv");
      const host = (bridge as any).ensureCodeModeHost();
      expect((host as any).isReadOnlySession("ses_child_meta")).toBe(true);
      expect((host as any).isReadOnlySession("ses_child_explore")).toBe(true);
      expect((host as any).isReadOnlySession("ses_plain")).toBe(false);
    } finally {
      await (bridge as any).codeModeHost?.dispose?.().catch(() => {});
      await bridge.disposeAll({ allowHandover: false });
    }
  });

  test("retireIdleChildSession rejects busy sessions and clears idle ones", async () => {
    const directory = process.cwd();
    let revokeCalls = 0;
    let getHook: (() => void) | undefined;
    const bridge = makeDisabledBridge(directory, {
      projectID: "proj_gap_retire",
      session: {
        get: async ({ sessionID }: any) => {
          if (sessionID === "ses_race") getHook?.();
          return { parentID: "p1" };
        },
      },
    }, {
      subagentBroker: { hasActiveRuns: () => false, revokeSession: async () => { revokeCalls += 1; }, dispose: async () => {} },
    });
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    try {
      const makeSession = (sid: string) => {
        const s = (bridge as any).getOrCreateSession(sid);
        s.cwd = directory;
        const proc: any = { isClosed: false, disposed: false, dispose: async () => { proc.disposed = true; proc.isClosed = true; } };
        s.proc = proc;
        return { s, proc };
      };

      const busyPrep = makeSession("ses_busy_prep");
      busyPrep.s.preparingTurn = { cancelled: false };
      expect(await bridge.retireIdleChildSession("ses_busy_prep")).toBe(false);
      expect(busyPrep.s.proc).toBe(busyPrep.proc);
      expect(busyPrep.proc.disposed).toBe(false);

      const busyDeferred = makeSession("ses_busy_deferred");
      busyDeferred.s.deferredRestartWaiting = true;
      expect(await bridge.retireIdleChildSession("ses_busy_deferred")).toBe(false);
      expect(busyDeferred.s.proc).toBe(busyDeferred.proc);
      expect(busyDeferred.proc.disposed).toBe(false);

      const busyBatch = makeSession("ses_busy_batch");
      busyBatch.s.pendingBatchFlush = true;
      expect(await bridge.retireIdleChildSession("ses_busy_batch")).toBe(false);
      expect(busyBatch.proc.disposed).toBe(false);

      const busyTimer = makeSession("ses_busy_timer");
      busyTimer.s.batchFlushTimer = setTimeout(() => {}, 60_000);
      (busyTimer.s.batchFlushTimer as any)?.unref?.();
      timers.push(busyTimer.s.batchFlushTimer);
      expect(await bridge.retireIdleChildSession("ses_busy_timer")).toBe(false);
      expect(busyTimer.proc.disposed).toBe(false);
      expect(revokeCalls).toBe(0);

      const race = makeSession("ses_race");
      getHook = () => { race.s.preparingTurn = { cancelled: false }; };
      expect(await bridge.retireIdleChildSession("ses_race")).toBe(false);
      expect(race.s.proc).toBe(race.proc);
      expect(race.proc.disposed).toBe(false);
      expect(revokeCalls).toBe(0);
      getHook = undefined;

      const idle = makeSession("ses_idle");
      expect(await bridge.retireIdleChildSession("ses_idle")).toBe(true);
      expect(idle.proc.disposed).toBe(true);
      expect(idle.s.proc).toBeUndefined();
      expect(revokeCalls).toBe(1);
    } finally {
      for (const t of timers) clearTimeout(t);
      await bridge.disposeAll({ allowHandover: false });
    }
  });

  function makeCredBridge(options: { storedCooldowns?: unknown; storedCatalog?: unknown; connId: string; connMethod: string }) {
    const storage = createReloadTestStorage();
    if (options.storedCooldowns !== undefined) void storage.set("opencode-agy-client:cooldowns:v1", options.storedCooldowns);
    if (options.storedCatalog !== undefined) void storage.set("opencode-agy-client:catalog:v1", options.storedCatalog);
    let active = true;
    let probeCalls = 0;
    const probeId = "gemini-probed";
    const bridge = makeDisabledBridge(process.cwd(), {
      projectID: "proj_gap_cred",
      storage,
      integration: {
        connection: {
          active: async () => active ? { id: options.connId, label: options.connMethod } : undefined,
          resolve: async () => ({ credential: { type: "external", methodID: options.connMethod } }),
          status: async () => {},
        },
      },
    }, {
      resolveBinaryDiagnostic: () => ({ path: "/mock/bin/agy", error: null }),
      probeRunner: async () => {
        probeCalls += 1;
        return sessionModels(probeId, "Gemini Probed", `${probeId}-medium`);
      },
    });
    return {
      bridge,
      storage,
      getProbeCalls: () => probeCalls,
      setActive: (v: boolean) => { active = v; bridge.invalidateAuthCache(); },
    };
  }

  test("first credential switch clears persisted cooldowns from the previous identity", async () => {
    const storedCooldowns = {
      identity: "conn:a:oauth-personal",
      gemini: { until: Date.now() + 120_000, reason: "RESOURCE_EXHAUSTED test" },
    };
    const switched = makeCredBridge({ storedCooldowns, connId: "b", connMethod: "oauth-business" });
    try {
      await switched.bridge.handleCredentialChanged("agy-client");
      await switched.bridge.waitForCatalogProbe();
      await switched.bridge.checkGlobalBlockState();
      expect(switched.bridge.getModelBlockReason("gemini-4-neon")).toBeUndefined();
      const persisted = await switched.storage.get("opencode-agy-client:cooldowns:v1") as any;
      expect(persisted?.gemini).toBeUndefined();
    } finally {
      await switched.bridge.disposeAll({ allowHandover: false });
    }

    const same = makeCredBridge({ storedCooldowns: { ...storedCooldowns, gemini: { until: Date.now() + 120_000, reason: "RESOURCE_EXHAUSTED test" } }, connId: "a", connMethod: "oauth-personal" });
    try {
      await same.bridge.handleCredentialChanged("agy-client");
      await same.bridge.waitForCatalogProbe();
      await same.bridge.checkGlobalBlockState();
      expect(typeof same.bridge.getModelBlockReason("gemini-4-neon")).toBe("string");
    } finally {
      await same.bridge.disposeAll({ allowHandover: false });
    }
  });

  test("disconnecting the active connection clears the stale catalog", async () => {
    const h = makeCredBridge({
      connId: "a",
      connMethod: "oauth-personal",
      storedCatalog: {
        version: 1,
        models: [{ id: "gemini-old", name: "Gemini Old", family: "gemini-old", defaultAcpModelId: "gemini-old", variants: [] }],
        probed: {},
        contextLimits: {},
        updatedAt: Date.now(),
      },
    });
    try {
      await h.bridge.hydrateCatalog();
      await h.bridge.resolveAuth();
      expect(h.bridge.hasHydratedCatalog()).toBe(true);
      expect(h.bridge.getModels().some((m) => m.id === "gemini-old")).toBe(true);

      h.setActive(false);
      await h.bridge.handleCredentialChanged("agy-client");
      await h.bridge.waitForCatalogProbe();
      expect(h.getProbeCalls()).toBe(0);
      expect(h.bridge.getModels()).toEqual([]);
      expect(h.bridge.hasHydratedCatalog()).toBe(false);
    } finally {
      await h.bridge.disposeAll({ allowHandover: false });
    }
  });

  test("handlePermissionRequest maps grep/glob structurally and flags baseTitle fallbacks with resourceIsTitle", async () => {
    const asserted: any[] = [];
    const directory = process.cwd();
    const bridge = makeDisabledBridge(directory, {
      projectID: "proj_search_title",
      permission: { assert: async (req: any) => { asserted.push(req); } },
      session: { get: async () => ({ data: { id: "ses_search_title" } }) },
    });
    try {
      const s = (bridge as Loose).getOrCreateSession("ses_search_title");
      s.cwd = directory;
      s.agent = "build";
      const allowOpts = [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }];
      const run = async (toolCall: Record<string, unknown>, check: (req: any) => void) => {
        await (bridge as Loose).handlePermissionRequest(s, { sessionId: "acp-st", options: allowOpts, toolCall });
        check(asserted.at(-1));
      };
      await run({ toolCallId: "grep-1", kind: "search", name: "grep_search", title: "Search process\\.env", rawInput: { Query: "process\\.env", SearchPath: "src", Includes: "*.ts" }, locations: [] }, (req) => {
        expect(req.action).toBe("grep");
        expect(req.resources).toEqual(["process\\.env"]);
        expect(req.metadata.path).toBe("src");
        expect(req.metadata.include).toBe("*.ts");
        expect(req.metadata.resourceIsTitle).toBeUndefined();
      });
      await run({ toolCallId: "grep-2", kind: "search", name: "grep_search", rawInput: { Query: "foo", SearchPath: "src", Includes: [".env", "*.ts"] }, locations: [] }, (req) => {
        expect(req.action).toBe("grep");
        expect(req.resources).toEqual(["foo"]);
        expect(req.metadata.path).toBe("src");
        expect(req.metadata.include).toEqual([".env", "*.ts"]);
      });
      await run({ toolCallId: "glob-1", kind: "search", name: "find_by_name", rawInput: { Pattern: "*.env", SearchDirectory: "src" }, locations: [] }, (req) => {
        expect(req.action).toBe("glob");
        expect(req.resources).toEqual(["*.env"]);
        expect(req.metadata.path).toBe("src");
        expect(req.metadata.resourceIsTitle).toBeUndefined();
      });
      await run({ toolCallId: "read-fallback-1", kind: "read", name: "custom_reader", title: "Inspect process\\.env", rawInput: {}, locations: [] }, (req) => {
        expect(req.action).toBe("read");
        expect(req.resources).toEqual(["Inspect process\\.env"]);
        expect(req.metadata.resourceIsTitle).toBe(true);
      });
      await run({ toolCallId: "read-input-1", kind: "read", name: "read_file", title: "Read .env", rawInput: { Path: ".env" }, locations: [] }, (req) => {
        expect(req.action).toBe("read");
        expect(req.resources).toEqual([".env"]);
        expect(req.metadata.resourceIsTitle).toBeUndefined();
      });
    } finally {
      await bridge.disposeAll({ allowHandover: false });
    }
  });
});

describe("quota cooldown reconciliation and recovery probes (Issue #3)", () => {
  const makeQuotaBridge = (root: string, storage: ReloadTestStorage, extra?: Record<string, unknown>) =>
    makeDisabledBridge(root, {
      projectID: "proj_issue3",
      storage,
      permission: { assert: async () => {} },
      session: { get: async ({ sessionID }: any) => ({ id: sessionID, location: { directory: root } }) },
    }, extra);
  const setCooldown = (bridge: AgySessionBridge, overrides: Record<string, unknown> = {}, bucket = "gemini") =>
    (bridge as Loose).cooldownsByBucket.set(bucket, { until: Date.now() + 3_600_000, reason: "5h limit", kind: "allowance", startedAt: Date.now() - 65_000, ...overrides });

  const makeBasicProc = (handlersRef: { current?: any }): any => (makeFakeAcpProc({
    newSession: async () => ({ sessionId: "acp-issue3-1", models: { currentModelId: "gemini-4-hydrogen-low" } }),
    prompt: async () => {
      handlersRef.current?.onUpdate?.("acp-issue3-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered ok" } });
      return { stopReason: "end_turn" };
    },
    rebindHandlers: (next: any) => { handlersRef.current = { ...handlersRef.current, ...next }; }
  }));

  test("reconcileCooldownsFromQuota enforces 60s floor, fresh fetchedAtMs, all-windows > 0, and matching group", async () => {
    const storage = createReloadTestStorage();
    await withBridge("agy-issue3-reconcile-", (root) => makeQuotaBridge(root, storage), async (bridge) => {
        const t0 = Date.now();
        const until = t0 + 5 * 60 * 60_000;
        setCooldown(bridge, { until, retrySeconds: 18_000, startedAt: t0 });

        // Inside 60s floor: kept active even with healthy rows
        expect(bridge.reconcileCooldownsFromQuota(
          [{ group: "Gemini", window: "5h", percentRemaining: 97 }],
          { fetchedAtMs: t0 + 30_000, nowMs: t0 + 30_000 },
        )).toEqual([]);
        expect((bridge as any).cooldownsByBucket.has("gemini")).toBe(true);

        // Stale pre-floor snapshot: kept active past floor
        expect(bridge.reconcileCooldownsFromQuota(
          [{ group: "Gemini", window: "5h", percentRemaining: 97 }],
          { fetchedAtMs: t0 + 10_000, nowMs: t0 + 90_000 },
        )).toEqual([]);
        expect((bridge as any).cooldownsByBucket.has("gemini")).toBe(true);

        // Partial zero window: kept active
        expect(bridge.reconcileCooldownsFromQuota(
          [
            { group: "Gemini", window: "5h", percentRemaining: 97 },
            { group: "Gemini", window: "7d", percentRemaining: 0 },
          ],
          { fetchedAtMs: t0 + 61_000, nowMs: t0 + 61_000 },
        )).toEqual([]);
        expect((bridge as any).cooldownsByBucket.has("gemini")).toBe(true);

        // Missing bucket rows: only Claude/GPT or empty list keeps gemini blocked
        expect(bridge.reconcileCooldownsFromQuota(
          [{ group: "Claude/GPT", window: "5h", percentRemaining: 100 }],
          { fetchedAtMs: t0 + 61_000, nowMs: t0 + 61_000 },
        )).toEqual([]);
        expect(bridge.reconcileCooldownsFromQuota([], { fetchedAtMs: t0 + 61_000, nowMs: t0 + 61_000 })).toEqual([]);
        expect((bridge as any).cooldownsByBucket.has("gemini")).toBe(true);

        // needsFreshQuotaForCooldownReconciliation tracks floor and snapshot freshness
        expect(bridge.needsFreshQuotaForCooldownReconciliation(t0 + 61_000, t0 + 30_000)).toBe(false);
        expect(bridge.needsFreshQuotaForCooldownReconciliation(t0 + 10_000, t0 + 90_000)).toBe(true);
        expect(bridge.needsFreshQuotaForCooldownReconciliation(undefined, t0 + 61_000)).toBe(true);
        expect(bridge.needsFreshQuotaForCooldownReconciliation(t0 + 61_000, t0 + 61_000)).toBe(false);

        // Past 60s floor with all gemini windows > 0: clears and persists
        expect(bridge.reconcileCooldownsFromQuota(
          [
            { group: "Gemini", window: "5h", percentRemaining: 97 },
            { group: "Gemini", window: "7d", percentRemaining: 96 },
          ],
          { fetchedAtMs: t0 + 61_000, nowMs: t0 + 61_000 },
        )).toEqual(["gemini"]);
        expect((bridge as any).cooldownsByBucket.has("gemini")).toBe(false);
        const persisted = await storage.get("opencode-agy-client:cooldowns:v1") as Record<string, unknown>;
        expect(persisted.gemini).toBeUndefined();
    });
  });

  test("global cooldown and ToS latch are never cleared by quota fetch and skip recovery probes", async () => {
    const storage = createReloadTestStorage();
    let probeCalls = 0;
    await withBridge("agy-issue3-global-", (root) => makeQuotaBridge(root, storage, {
      fetchQuotaForRecovery: async () => {
        probeCalls += 1;
        return { buckets: [{ group: "Gemini", window: "5h", percentRemaining: 99 }], fetchedAtMs: Date.now() };
      },
    }), async (bridge) => {
        const t0 = Date.now();
        (bridge as any).cooldownsByBucket.set("global", { until: t0 + 120_000, reason: "PERMISSION_DENIED", startedAt: t0 - 90_000 });
        (bridge as any).cooldownsByBucket.set("gemini", { until: t0 + 3_600_000, reason: "5h limit", kind: "allowance", startedAt: t0 - 90_000 });
        expect(bridge.needsFreshQuotaForCooldownReconciliation(undefined, t0)).toBe(false);
        expect(bridge.reconcileCooldownsFromQuota(
          [{ group: "Gemini", window: "5h", percentRemaining: 99 }],
          { fetchedAtMs: t0, nowMs: t0 },
        )).toEqual([]);
        expect((bridge as any).cooldownsByBucket.has("global")).toBe(true);
        expect((bridge as any).cooldownsByBucket.has("gemini")).toBe(true);
        const globalRes = await (bridge as any).maybeRecoverBucketCooldown("gemini-4-hydrogen-low");
        expect(globalRes?.bucket).toBe("global");
        expect(probeCalls).toBe(0);

        (bridge as any).cooldownsByBucket.delete("global");
        (bridge as any).latchTosDisabled("default", "ToS violation");
        expect(bridge.reconcileCooldownsFromQuota(
          [{ group: "Gemini", window: "5h", percentRemaining: 99 }],
          { fetchedAtMs: t0, nowMs: t0 },
        )).toEqual([]);
        const tosRes = await (bridge as any).maybeRecoverBucketCooldown("gemini-4-hydrogen-low");
        expect(tosRes?.bucket).toBe("gemini");
        expect(probeCalls).toBe(0);
    });
  });

  test("throttled recovery probe clears bucket on doStream and /btw, respects interval, persists lastQuotaCheckAt, and handles legacy entries", async () => {
    const storage = createReloadTestStorage();
    let probeCalls = 0;
    let nextBuckets: readonly AgyQuotaBucket[] = [{ group: "Gemini", window: "5h", percentRemaining: 0 }];
    const handlersRef: { current?: any } = {};
    await withBridge("agy-issue3-probe-", (root) => makeQuotaBridge(root, storage, {
        quotaRecoveryCheckIntervalMs: 60_000,
        fetchQuotaForRecovery: async () => {
          probeCalls += 1;
          return { buckets: nextBuckets, fetchedAtMs: Date.now() };
        },
        createProc: (options: any) => {
          handlersRef.current = { onUpdate: options?.onUpdate, onExit: options?.onExit };
          return makeBasicProc(handlersRef);
        },
      }), async (bridge, root) => {
        const t0 = Date.now();
        // Probe sees 0% -> refuses and persists lastQuotaCheckAt
        setCooldown(bridge, { until: t0 + 3_600_000, retrySeconds: 3_600, startedAt: t0 - 65_000 });
        const refused1 = await runModelStream(bridge, "gemini-4-hydrogen-low", "ses_p1", "hi");
        expect(refused1.rawFinish).toBe("circuit_open");
        expect(probeCalls).toBe(1);
        const persisted = await storage.get("opencode-agy-client:cooldowns:v1") as Record<string, any>;
        expect(typeof persisted.gemini?.lastQuotaCheckAt).toBe("number");
        expect(persisted.gemini?.startedAt).toBe(t0 - 65_000);

        // Retry within throttle interval -> no second probe
        nextBuckets = [{ group: "Gemini", window: "5h", percentRemaining: 95 }];
        const refused2 = await runModelStream(bridge, "gemini-4-hydrogen-low", "ses_p1", "hi");
        expect(refused2.rawFinish).toBe("circuit_open");
        expect(probeCalls).toBe(1);

        // Retry after interval -> probes again, clears cooldown, and turn proceeds
        const cur = (bridge as any).cooldownsByBucket.get("gemini");
        (bridge as any).cooldownsByBucket.set("gemini", { ...cur, lastQuotaCheckAt: Date.now() - 61_000 });
        const recovered = await runModelStream(bridge, "gemini-4-hydrogen-low", "ses_p1", "hi");
        expect(probeCalls).toBe(2);
        expect(recovered.text).toBe("recovered ok");
        expect((bridge as any).cooldownsByBucket.has("gemini")).toBe(false);

        // /btw (runEphemeralGenerate) also recovers on a healthy probe
        setCooldown(bridge);
        const btw = await drainStream((await (bridge as any).runEphemeralGenerate({
          sessionID: "ses_btw_rec",
          modelID: "gemini-4-hydrogen-low",
          headers: {},
          prompt: [{ role: "user", content: [{ type: "text", text: "quick question" }] }],
        })).stream);
        expect(probeCalls).toBe(3);
        expect(btw.text).toBe("recovered ok");
        expect((bridge as any).cooldownsByBucket.has("gemini")).toBe(false);

        // Legacy persisted cooldown without startedAt clears immediately on fresh quota
        await storage.set("opencode-agy-client:cooldowns:v1", {
          gemini: { until: Date.now() + 24 * 60 * 60_000, kind: "allowance", reason: "legacy", retrySeconds: 341_561 },
        });
        const legacyBridge = makeQuotaBridge(root, storage);
        try {
          await (legacyBridge as any).loadPersistedCooldown();
          expect((legacyBridge as any).cooldownsByBucket.get("gemini")?.startedAt).toBeUndefined();
          expect(legacyBridge.reconcileCooldownsFromQuota(
            [{ group: "Gemini", window: "5h", percentRemaining: 80 }],
            { fetchedAtMs: Date.now() },
          )).toEqual(["gemini"]);
          expect((legacyBridge as any).cooldownsByBucket.has("gemini")).toBe(false);
        } finally {
          await legacyBridge.disposeAll({ allowHandover: false });
        }
    });
  });

  test("dedupes concurrent recovery probes, skips unavailable, fails closed on probe error, and exposes default interval", async () => {
    expect(QUOTA_RECOVERY_PROBE_INTERVAL_MS).toBe(5 * 60_000);
    const storage = createReloadTestStorage();
    let probeCalls = 0;
    let releaseProbe!: () => void;
    let probeMode: "hold" | "throw" = "hold";
    const handlersRef: { current?: any } = {};
    await withBridge("agy-issue3-edge-", (root) => makeQuotaBridge(root, storage, {
      quotaRecoveryCheckIntervalMs: 60_000,
      fetchQuotaForRecovery: async () => {
        probeCalls += 1;
        if (probeMode === "throw") throw new Error("PERMISSION_DENIED (code 403): quota backend blocked");
        await new Promise<void>((r) => { releaseProbe = r; });
        return { buckets: [{ group: "Gemini", window: "5h", percentRemaining: 90 }], fetchedAtMs: Date.now() };
      },
      createProc: (options: any) => {
        handlersRef.current = { onUpdate: options?.onUpdate, onExit: options?.onExit };
        return makeBasicProc(handlersRef);
      },
    }), async (bridge) => {
        // Concurrent probes deduped to 1 call
        setCooldown(bridge);
        const p1 = (bridge as any).maybeRecoverBucketCooldown("gemini-4-hydrogen-low");
        const p2 = (bridge as any).maybeRecoverBucketCooldown("gemini-4-hydrogen-low");
        await new Promise((r) => setTimeout(r, 15));
        releaseProbe();
        const [r1, r2] = await Promise.all([p1, p2]);
        expect(probeCalls).toBe(1);
        expect(r1).toBeUndefined();
        expect(r2).toBeUndefined();

        // unavailable skips recovery probe
        setCooldown(bridge, { reason: "limit: 0", kind: "unavailable" });
        const unavailRes = await (bridge as any).maybeRecoverBucketCooldown("gemini-4-hydrogen-low");
        expect(unavailRes?.kind).toBe("unavailable");
        expect(probeCalls).toBe(1);

        // Probe error fails closed, persists lastQuotaCheckAt, and invokes recordUsageFailure (setting global block)
        probeMode = "throw";
        setCooldown(bridge);
        const errRes = await (bridge as any).maybeRecoverBucketCooldown("gemini-4-hydrogen-low");
        expect(probeCalls).toBe(2);
        expect(errRes?.bucket).toBe("global");
        expect((bridge as any).cooldownsByBucket.has("gemini")).toBe(true);
        const persisted = await storage.get("opencode-agy-client:cooldowns:v1") as Record<string, any>;
        expect(typeof persisted.gemini?.lastQuotaCheckAt).toBe("number");
        expect(bridge.getGlobalBlockState().kind).toBe("cooldown");
    });
  });

  test("AgyRpc.status returns structured cooldowns array", async () => {
    const store = new Map<string, any>();
    const untilMs = Date.now() + 300_000;
    store.set("opencode-agy-client:cooldowns:v1", {
      gemini: { until: untilMs, reason: "5h limit", kind: "allowance", retrySeconds: 300, startedAt: Date.now() - 65_000 },
    });
    const storage = {
      get: async (k: string) => store.get(k),
      set: async (k: string, v: any) => { store.set(k, v); },
      remove: async (k: string) => { store.delete(k); },
    };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-rpc-cooldowns-"));
    let registeredHandlers: Record<string, any> | undefined;
    const ctx: any = {
      options: { quotaBridge: { enabled: false }, codeMode: { enabled: false }, skills: false, worktrees: false },
      location: { directory: root, project: { id: "proj_rpc_cd" } },
      storage,
      provider: { reload: async () => {}, transform: async (fn: (editor: any) => void) => { fn({ get: () => undefined, remove: () => {}, add: () => {} }); } },
      aisdk: { hook: async () => {} },
      session: { hook: async () => {}, get: async () => ({}) },
      event: { subscribe: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }) },
      rpc: { register: async (_def: any, handlers: Record<string, any>) => { registeredHandlers = handlers; return { events: { emit: async () => {} }, dispose: async () => {} }; } },
    };
    const dispose = await (plugin as any).setup(withPluginServices(ctx));
    try {
      const statusRes = await registeredHandlers!.status({});
      expect(statusRes.block).toEqual({ kind: "none" });
      expect(Array.isArray(statusRes.cooldowns)).toBe(true);
      expect(statusRes.cooldowns).toHaveLength(1);
      expect(statusRes.cooldowns[0]).toMatchObject({
        bucket: "gemini",
        untilMs,
        reason: "5h limit",
        kind: "allowance",
      });
      expect(statusRes.cooldowns[0].remainingSec).toBeGreaterThanOrEqual(1);
    } finally {
      if (typeof dispose === "function") await dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("aborting one concurrent doStream unblocks with abort without cancelling shared recovery probe for sibling caller", async () => {
    const storage = createReloadTestStorage();
    let probeCalls = 0;
    let probeSignal: AbortSignal | undefined;
    let markProbeStarted!: () => void;
    const probeStarted = new Promise<void>((resolve) => { markProbeStarted = resolve; });
    let releaseProbe!: () => void;
    const handlersRef: { current?: any } = {};
    await withBridge("agy-issue3-abort-isolation-", (root) => makeQuotaBridge(root, storage, {
      quotaRecoveryCheckIntervalMs: 60_000,
      fetchQuotaForRecovery: async ({ signal }: { signal?: AbortSignal }) => {
        probeCalls += 1;
        probeSignal = signal;
        markProbeStarted();
        await new Promise<void>((resolve) => { releaseProbe = resolve; });
        return { buckets: [{ group: "Gemini", window: "5h", percentRemaining: 95 }], fetchedAtMs: Date.now() };
      },
      createProc: (options: any) => {
        handlersRef.current = { onUpdate: options?.onUpdate, onExit: options?.onExit };
        return makeBasicProc(handlersRef);
      },
    }), async (bridge) => {
        setCooldown(bridge, { retrySeconds: 3_600 });
        const model = bridge.createLanguageModel("gemini-4-hydrogen-low");
        const ac1 = new AbortController();
        const call1Promise = model.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "caller 1" }] }],
          headers: { "x-opencode-session-id": "ses_abort_1", "x-opencode-request-kind": "primary" },
          abortSignal: ac1.signal,
        } as any).then((res) => drainStream(res.stream));
        const call2Promise = model.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "caller 2" }] }],
          headers: { "x-opencode-session-id": "ses_abort_2", "x-opencode-request-kind": "primary" },
        } as any).then((res) => drainStream(res.stream));

        await probeStarted;
        ac1.abort();
        const call1Result = await call1Promise;
        expect(call1Result.rawFinish).toBe("error");
        expect(String((call1Result.error as Error | undefined)?.message ?? call1Result.error ?? "")).toContain("Aborted");
        expect(probeSignal?.aborted).toBe(false);
        expect((bridge as any).quotaRecoveryProbeByBucket.has("gemini")).toBe(true);

        releaseProbe();
        const call2Result = await call2Promise;
        expect(probeCalls).toBe(1);
        expect(call2Result.text).toBe("recovered ok");
        expect((bridge as any).cooldownsByBucket.has("gemini")).toBe(false);
        expect((bridge as any).quotaRecoveryProbeByBucket.has("gemini")).toBe(false);
    });
  });
});

function makeTestProc(opts: { readonly onCancel?: () => void; readonly onDispose?: () => void } = {}) {
  let disposeCalls = 0;
  let cancelCalls = 0;
  const proc: any = makeStubAcpProc({
    supportsCloseSession: () => false,
    notifyCancel: () => { cancelCalls += 1; opts.onCancel?.(); },
    dispose: async () => { disposeCalls += 1; proc.isClosed = true; opts.onDispose?.(); },
  });
  return { proc, get disposeCalls() { return disposeCalls; }, get cancelCalls() { return cancelCalls; } };
}

function make429Bridge(root: string, cancelSettleTimeoutMs: number) {
  return createReloadTestBridge({ directory: root, storage: createReloadTestStorage(), cancelSettleTimeoutMs, session: { get: async () => ({}) } } as unknown as Parameters<typeof createReloadTestBridge>[0]);
}

describe("429 stream notice cancel-settle drain and recycle", () => {
  const setup429Case = (
    bridge: AgySessionBridge,
    sessionID: string,
    acpSessionId: string,
    options: { readonly fake: ReturnType<typeof makeTestProc>; readonly promptPromise: Promise<void>; readonly fromStreamNotice?: boolean },
  ) => {
    const session = (bridge as Loose).getOrCreateSession(sessionID);
    session.proc = options.fake.proc;
    session.acpSessionId = acpSessionId;
    const { turn } = makeCapturedTurn();
    turn.promptPromise = options.promptPromise;
    session.activeTurn = turn;
    (bridge as Loose).handleUpstreamApiError(
      session,
      turn,
      "RESOURCE_EXHAUSTED (code 429): Retry in 15s.",
      options.fake.proc,
      acpSessionId,
      "gemini-4-hydrogen-low",
      options.fromStreamNotice ?? true,
    );
    return { session };
  };

  test("keeps s.proc attached when promptPromise settles before cancelSettleTimeoutMs", async () => {
    await withBridge("agy-429-settle-", (root) => make429Bridge(root, 25), async (bridge) => {
      let settlePrompt!: () => void;
      const promptPromise = new Promise<void>((resolve) => { settlePrompt = resolve; });
      const fake = makeTestProc({ onCancel: () => settlePrompt() });
      const { session } = setup429Case(bridge, "ses_429_settle", "acp-settle-1", { fake, promptPromise });
      expect(fake.cancelCalls).toBe(1);
      const lock = session.cancelWaitLock;
      expect(lock).toBeInstanceOf(Promise);
      await lock;
      expect(fake.disposeCalls).toBe(0);
      expect(session.proc).toBe(fake.proc);
      expect(session.acpSessionId).toBe("acp-settle-1");
      expect(session.cancelWaitLock).toBeUndefined();
    });
  });

  test("holds cancelWaitLock and recycles s.proc when promptPromise hangs past cancelSettleTimeoutMs", async () => {
    await withBridge("agy-429-hang-", (root) => make429Bridge(root, 25), async (bridge) => {
      const hangingPrompt = new Promise<void>(() => {});
      const fake = makeTestProc({});
      const { session } = setup429Case(bridge, "ses_429_hang", "acp-hang-1", { fake, promptPromise: hangingPrompt });
      expect(fake.cancelCalls).toBe(1);
      const lock = session.cancelWaitLock;
      expect(lock).toBeInstanceOf(Promise);
      expect(session.proc).toBe(fake.proc);
      await lock;
      expect(fake.disposeCalls).toBe(1);
      expect(session.proc).toBeUndefined();
      expect(session.acpSessionId).toBeUndefined();
      expect(session.cancelWaitLock).toBeUndefined();
    });
  });

  test("wakes immediately on disposeAll without waiting for cancelSettleTimeoutMs and clears cancelWaitLock", async () => {
    await withTempDir("agy-429-dispose-", async (root) => {
      const bridge = make429Bridge(root, 5_000);
      const hangingPrompt = new Promise<void>(() => {});
      const fake = makeTestProc({});
      const { session } = setup429Case(bridge, "ses_429_dispose", "acp-dispose-1", { fake, promptPromise: hangingPrompt });
      const lock = session.cancelWaitLock;
      expect(lock).toBeInstanceOf(Promise);
      const startedAt = Date.now();
      await bridge.disposeAll({ allowHandover: false });
      await lock;
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(session.cancelWaitLock).toBeUndefined();
      expect(fake.disposeCalls).toBe(1);
    });
  });

  test("skips cancelWaitLock and keeps s.proc attached when fromStreamNotice is false", async () => {
    await withBridge("agy-429-non-notice-", (root) => make429Bridge(root, 25), async (bridge) => {
      const hangingPrompt = new Promise<void>(() => {});
      const fake = makeTestProc({});
      const { session } = setup429Case(bridge, "ses_429_non_notice", "acp-non-notice-1", { fake, promptPromise: hangingPrompt, fromStreamNotice: false });
      expect(fake.cancelCalls).toBe(1);
      expect(session.cancelWaitLock).toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(fake.disposeCalls).toBe(0);
      expect(session.proc).toBe(fake.proc);
      expect(session.acpSessionId).toBe("acp-non-notice-1");
    });
  });
});

describe("handleAcpUpdate stream error notice false-positive guard", () => {
  const warning429 = "⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).";

  async function withGuardSession(
    prefix: string,
    sessionID: string,
    acpSessionId: string,
    fn: (env: { bridge: AgySessionBridge; session: any; fake: ReturnType<typeof makeTestProc>; captured: any; turn: any }) => Promise<void> | void,
  ) {
    await withBridge(prefix, (root) => createReloadTestBridge({ directory: root, storage: createReloadTestStorage(), session: { get: async () => ({}) } } as unknown as Parameters<typeof createReloadTestBridge>[0]), async (bridge) => {
      const session = (bridge as Loose).getOrCreateSession(sessionID);
      const fake = makeTestProc();
      session.proc = fake.proc;
      session.acpSessionId = acpSessionId;
      const { captured, turn } = makeCapturedTurn();
      session.activeTurn = turn;
      await fn({ bridge, session, fake, captured, turn });
    });
  }

  test("streams fenced code block and prose quotes containing exact warning line without tripping cooldown", async () => {
    await withGuardSession("agy-stream-quote-fenced-", "ses_quote_fenced", "acp-quote-fenced", async ({ bridge, session, fake, captured, turn }) => {
      const apiErrorSpy = spyOn(bridge as Loose, "handleUpstreamApiError");
      (bridge as Loose).handleAcpUpdate(session, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Example:\n```text\n" } });
      (bridge as Loose).handleAcpUpdate(session, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: warning429 } });
      (bridge as Loose).handleAcpUpdate(session, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n```" } });
      (bridge as Loose).flushStreamDelta(turn);
      expect(apiErrorSpy).not.toHaveBeenCalled();
      expect(turn.abortedOnApiError).toBeUndefined();
      expect(fake.cancelCalls).toBe(0);
      expect(captured.error).toBeUndefined();
      expect(captured.text).toContain(warning429);
      expect((bridge as Loose).cooldownForModel("gemini-4-hydrogen-low")).toBeUndefined();
    });
  });

  test("streams inline markdown backtick-terminated warning quote without tripping cooldown", async () => {
    await withGuardSession("agy-stream-quote-inline-", "ses_quote_inline", "acp-quote-inline", async ({ bridge, session, fake, captured, turn }) => {
      const apiErrorSpy = spyOn(bridge as Loose, "handleUpstreamApiError");
      (bridge as Loose).handleAcpUpdate(session, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Error string: `" } });
      (bridge as Loose).handleAcpUpdate(session, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${warning429}\`` } });
      (bridge as Loose).flushStreamDelta(turn);
      expect(apiErrorSpy).not.toHaveBeenCalled();
      expect(turn.abortedOnApiError).toBeUndefined();
      expect(fake.cancelCalls).toBe(0);
      expect(captured.error).toBeUndefined();
      expect(captured.text).toBe(`Error string: \`${warning429}\``);
    });
  });

  test("trips quota_cooldown when warning arrives after tool_call closes open text block", async () => {
    await withGuardSession("agy-stream-after-tool-", "ses_after_tool", "acp-after-tool", async ({ bridge, session, fake, captured, turn }) => {
      (bridge as Loose).handleAcpUpdate(session, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Checking file." } });
      (bridge as Loose).handleAcpUpdate(session, { sessionUpdate: "tool_call", toolCallId: "tc_after_1", name: "read_file", rawInput: { path: "a.ts" } });
      (bridge as Loose).handleAcpUpdate(session, { sessionUpdate: "tool_call_update", toolCallId: "tc_after_1", status: "completed", rawOutput: "ok" });
      (bridge as Loose).handleAcpUpdate(session, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: warning429 } });
      expect(turn.abortedOnApiError).toBe(true);
      expect(fake.cancelCalls).toBe(1);
      expect(captured.error).toBeDefined();
      expect(captured.rawFinish).toBe("quota_cooldown");
      expect((bridge as Loose).cooldownForModel("gemini-4-hydrogen-low")).toBeDefined();
    });
  });

  test("trips quota_cooldown when warning arrives after agent_thought_chunk", async () => {
    await withGuardSession("agy-stream-after-thought-", "ses_after_thought", "acp-after-thought", async ({ bridge, session, fake, captured, turn }) => {
      (bridge as Loose).handleAcpUpdate(session, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking..." } });
      (bridge as Loose).handleAcpUpdate(session, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: warning429 } });
      expect(turn.abortedOnApiError).toBe(true);
      expect(fake.cancelCalls).toBe(1);
      expect(captured.error).toBeDefined();
      expect(captured.rawFinish).toBe("quota_cooldown");
      expect((bridge as Loose).cooldownForModel("gemini-4-hydrogen-low")).toBeDefined();
    });
  });
});

describe("core parity regressions", () => {
  const coreBridge = (root: string, ctx: Record<string, any> = {}, opts: Record<string, any> = {}) =>
    makeDisabledBridge(root, ctx, { resolveBinaryDiagnostic: () => ({ path: "agy", error: null }), ...opts });

  test("maps bare NON_RETRYABLE_QUOTA_EXCEEDED error to 429 insufficient_quota", () => {
    const err = toUpstreamApiCallError(new Error("NON_RETRYABLE_QUOTA_EXCEEDED"));
    expect(err.statusCode).toBe(429);
    expect(err.isRetryable).toBe(false);
    expect(JSON.stringify(err.responseBody)).toContain("insufficient_quota");
  });

  test("getStatusSnapshot passes resolved binary path into getLastSeenAgyQuota", async () => {
    await withTempDir("agy-status-bin-pass-", async (root) => {
      const storage = createReloadTestStorage();
      const bridge = createReloadTestBridge({ directory: root, storage, session: { get: async () => ({}) } } as any);
      const resolveSpy = spyOn(binaryModule, "resolveAgyBinaryDiagnostic").mockReturnValue({ path: "/fake/bin/agy", error: null });
      const quotaSpy = spyOn(binaryModule, "getLastSeenAgyQuota").mockReturnValue(undefined);
      try {
        bridge.getStatusSnapshot();
        expect(quotaSpy).toHaveBeenCalledTimes(1);
        expect(quotaSpy.mock.calls[0]?.[0]?.binary).toBe("/fake/bin/agy");
      } finally {
        quotaSpy.mockRestore();
        resolveSpy.mockRestore();
        await bridge.disposeAll({ allowHandover: false });
      }
    });
  });

  test("formatDuplicateConnectionsWarning uses unified oauth-personal label including oauth-business", () => {
    const expected = 'Duplicate Google login (personal, Work, or Enterprise) accounts found ("A" active, "B" unused). Remove "B" in Provider settings or with /connect.';
    for (const methodID of ["oauth-personal", "oauth-business"]) {
      expect(formatDuplicateConnectionsWarning([{ methodID, entries: [{ label: "A", active: true }, { label: "B", active: false }] }])).toBe(expected);
    }
  });

  test("parkWarmProc and parkBtwWarmProc stay in activeProcs during async realpath and check explicit authIdentity ToS latch", async () => {
    await withTempBridge("agy-park-warm-tos-", (root) => createReloadTestBridge({ directory: root, storage: createReloadTestStorage(), session: { get: async () => ({}) } } as unknown as Parameters<typeof createReloadTestBridge>[0]), async (bridge, root) => {
      const originalRealpath = fs.promises.realpath;
      let releaseRealpath!: () => void;
      let enteredRealpath!: () => void;
      const realpathGate = new Promise<void>((resolve) => { releaseRealpath = resolve; });
      const realpathEntered = new Promise<void>((resolve) => { enteredRealpath = resolve; });
      let gateEnabled = false;
      const realpathSpy = spyOn(fs.promises, "realpath").mockImplementation(async (...args: Parameters<typeof originalRealpath>) => {
        if (gateEnabled) {
          enteredRealpath();
          await realpathGate;
        }
        return originalRealpath(...args);
      });
      try {
        (bridge as any).lastAuthIdentity = "acct-other";
        let warmDisposeCalls = 0;
        const warmProc = makeFakeAcpProc({ dispose: async () => { warmDisposeCalls += 1; } });
        (bridge as any).addActiveProc(warmProc);
        gateEnabled = true;
        const parkPromise = (bridge as any).parkWarmProc(warmProc, root, "k-warm", "acct-tos");
        await realpathEntered;
        expect((bridge as any).activeProcs.has(warmProc)).toBe(true);
        (bridge as any).latchTosDisabled("acct-tos", "Terms of Service disabled");
        expect((bridge as any).getGlobalBlockState("acct-other").kind).toBe("none");
        expect((bridge as any).getGlobalBlockState("acct-tos").kind).toBe("tos_disabled");
        releaseRealpath();
        await parkPromise;
        expect((bridge as any).warmProc).toBeUndefined();
        expect(warmDisposeCalls).toBe(1);
        expect((bridge as any).activeProcs.has(warmProc)).toBe(false);

        gateEnabled = false;
        let btwDisposeCalls = 0;
        const btwProc = makeFakeAcpProc({ dispose: async () => { btwDisposeCalls += 1; } });
        let btwEntered!: () => void;
        let btwRelease!: () => void;
        const btwEnteredP = new Promise<void>((resolve) => { btwEntered = resolve; });
        const btwGateP = new Promise<void>((resolve) => { btwRelease = resolve; });
        realpathSpy.mockImplementation(async (...args: Parameters<typeof originalRealpath>) => {
          btwEntered();
          await btwGateP;
          return originalRealpath(...args);
        });
        (bridge as any).addActiveProc(btwProc);
        const btwParkPromise = (bridge as any).parkBtwWarmProc(btwProc, "ses_btw", root, "k-btw", true, "acct-tos");
        await btwEnteredP;
        expect((bridge as any).activeProcs.has(btwProc)).toBe(true);
        btwRelease();
        await btwParkPromise;
        expect((bridge as any).btwWarmProc).toBeUndefined();
        expect(btwDisposeCalls).toBe(1);
        expect((bridge as any).activeProcs.has(btwProc)).toBe(false);
      } finally {
        releaseRealpath();
        realpathSpy.mockRestore();
      }
    });
  });

  test("AcpProcess caps total retained stderr chars at 256 KiB while keeping newest lines", async () => {
    const script = [
      'for (let i = 0; i < 6; i++) {',
      '  process.stderr.write(`L${i}:` + "x".repeat(60000) + "\\n");',
      '}',
      'process.exitCode = 1;',
    ].join("");
    let capturedTail = "";
    const exited = new Promise<void>((resolve) => {
      new AcpProcess({
        command: process.execPath,
        args: ["-e", script],
        onExit: (_code, _signal, tail) => {
          capturedTail = tail;
          resolve();
        },
      });
    });
    await exited;
    expect(capturedTail.length).toBeLessThanOrEqual(256 * 1024);
    expect(capturedTail).toContain("L5:");
    expect(capturedTail).not.toContain("L0:");
  });

  test("clearPersistedInterruptedTurn marks loadedInterruptedTurnKeys on empty storage so repeated cancels skip storage", async () => {
    let gets = 0;
    const kv = new Map<string, unknown>();
    const storage = {
      get: async (key: string) => { gets += 1; return kv.get(key); },
      set: async (key: string, value: unknown) => { kv.set(key, value); },
      remove: async (key: string) => { kv.delete(key); },
    };
    await withBridge("agy-clear-interrupted-empty-", (root) => createReloadTestBridge({ directory: root, storage, session: { get: async () => undefined } } as unknown as Parameters<typeof createReloadTestBridge>[0]), async (bridge) => {
      (bridge as Loose).getOrCreateSession("ses_active_cancel");
      await bridge.clearPersistedInterruptedTurn("ses_active_cancel");
      expect(gets).toBe(2);
      gets = 0;
      await bridge.clearPersistedInterruptedTurn("ses_followup_cancel");
      expect(gets).toBe(0);
    });
  });

  test("config.updated invalidates skill cache only once", async () => {
    const hydrateSpy = spyOn(AgySessionBridge.prototype, "hydrateCatalog").mockImplementation(async () => {});
    const maybeProbeSpy = spyOn(AgySessionBridge.prototype, "maybeStartEmptyCatalogProbe").mockImplementation(async () => ({ status: "skipped", reason: "stubbed" }));
    const skillInvalidateSpy = spyOn(SkillBridgeHost.prototype, "invalidateSkillCache");
    let releaseEvent!: () => void;
    const eventGate = new Promise<void>((resolve) => { releaseEvent = resolve; });
    let configAuthInvalidated!: () => void;
    const configDone = new Promise<void>((resolve) => { configAuthInvalidated = resolve; });
    let armed = false;
    const authSpy = spyOn(AgySessionBridge.prototype, "invalidateAuthCache").mockImplementation(() => {
      if (armed) configAuthInvalidated();
    });
    const ctx: any = createRuntimePluginCtx(process.cwd(), "proj_cfg_single_skill_inv", {
      options: { quotaBridge: { enabled: false }, codeMode: { enabled: false }, skills: true, worktrees: false },
      integration: {
        transform: async () => ({ dispose: async () => {} }),
        connection: { active: async () => undefined, list: async () => [], resolve: async () => undefined, status: async () => {} },
      },
      tool: { list: async () => [], transform: async () => ({ dispose: async () => {} }) },
      skill: { list: async () => [] },
      event: {
        subscribe: ({ signal }: { signal?: AbortSignal }) => ({
          async *[Symbol.asyncIterator]() {
            await eventGate;
            if (signal?.aborted) return;
            yield { type: "config.updated" };
            await new Promise<void>((resolve) => {
              if (signal?.aborted) resolve();
              else signal?.addEventListener("abort", () => resolve(), { once: true });
            });
          },
        }),
      },
    });
    let dispose: (() => Promise<void>) | undefined;
    try {
      dispose = (await plugin.setup(withPluginServices(ctx))) as () => Promise<void>;
      skillInvalidateSpy.mockClear();
      armed = true;
      releaseEvent();
      await Promise.race([
        configDone,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Timed out waiting for config.updated")), 5_000)),
      ]);
      expect(skillInvalidateSpy).toHaveBeenCalledTimes(1);
    } finally {
      armed = false;
      releaseEvent();
      await dispose?.();
      authSpy.mockRestore();
      skillInvalidateSpy.mockRestore();
      maybeProbeSpy.mockRestore();
      hydrateSpy.mockRestore();
    }
  });

  test("compactSession blocks persisted per-bucket cooldown when modelID is passed and lastModelId is unset", async () => {
    const storage = createReloadTestStorage();
    const now = Date.now();
    await storage.set("opencode-agy-client:cooldowns:v1", {
      gemini: { until: now + 600_000, startedAt: now, reason: "RESOURCE_EXHAUSTED (code 429)", kind: "allowance" },
    });
    await storage.set("opencode-agy-client:session:ses_compact_cd_arg", "acp_compact_cd_arg");
    let spawnCount = 0;
    let promptCount = 0;
    await withBridge("agy-compact-cooldown-arg-", (root) => coreBridge(root, { projectID: "proj_compact_cd_arg", storage }, {
      createProc: () => {
        spawnCount += 1;
        return makeFakeAcpProc({ prompt: async () => { promptCount += 1; return { stopReason: "end_turn" }; } });
      },
    }), async (bridge) => {
      const res = await bridge.compactSession("ses_compact_cd_arg", { modelID: "gemini-4-neon" });
      expect(res.compacted).toBe(false);
      expect(res.summary).toBe("");
      expect(res.reason).toMatch(/^Antigravity Gemini quota cooldown is active \((?:9m \d+s|10m) left\) \(RESOURCE_EXHAUSTED \(code 429\)\)\. Switch to another model group or switch accounts with \/connect\.$/);
      expect(spawnCount).toBe(0);
      expect(promptCount).toBe(0);
    });
  });

  test("compactSession checks resumed currentModelId against active per-bucket cooldown before sending /compact", async () => {
    const now = Date.now();
    const makeStorage = async (key: string, acpSessionID: string, bucket: string) => {
      const storage = createReloadTestStorage();
      await storage.set("opencode-agy-client:cooldowns:v1", {
        [bucket]: { until: now + 600_000, startedAt: now, reason: "RESOURCE_EXHAUSTED (code 429)", kind: "allowance" },
      });
      await storage.set(key, acpSessionID);
      return storage;
    };
    const makeResumeProc = (sessionId: string, onPrompt: () => void) => () =>
      makeFakeAcpProc({
        supportsResumeSession: () => true,
        resumeSession: async () => ({ sessionId, models: { currentModelId: "gemini-4-neon" } }),
        prompt: async () => {
          onPrompt();
          return { stopReason: "end_turn" };
        },
      });

    const storage = await makeStorage("opencode-agy-client:session:ses_compact_cd_resume", "acp_compact_cd_resume", "gemini");
    let promptCount = 0;
    await withBridge("agy-compact-cooldown-resume-", (root) => coreBridge(root, { projectID: "proj_compact_cd_resume", storage }, {
      createProc: makeResumeProc("acp_compact_cd_resume", () => { promptCount += 1; }),
    }), async (bridge) => {
      const blockedRes = await bridge.compactSession("ses_compact_cd_resume");
      expect(blockedRes.compacted).toBe(false);
      expect(blockedRes.summary).toBe("");
      expect(blockedRes.reason).toMatch(/^Antigravity Gemini quota cooldown is active \((?:9m \d+s|10m) left\) \(RESOURCE_EXHAUSTED \(code 429\)\)\. Switch to another model group or switch accounts with \/connect\.$/);
      expect(promptCount).toBe(0);
    });

    const storageAllowed = await makeStorage("opencode-agy-client:session:ses_compact_cd_allowed", "acp_compact_cd_allowed", "claude-gpt");
    let allowedPrompts = 0;
    await withBridge("agy-compact-cooldown-allowed-", (root) => coreBridge(root, { projectID: "proj_compact_cd_allowed", storage: storageAllowed }, {
      createProc: makeResumeProc("acp_compact_cd_allowed", () => { allowedPrompts += 1; }),
    }), async (bridge) => {
      const allowedRes = await bridge.compactSession("ses_compact_cd_allowed");
      expect(allowedRes.compacted).toBe(true);
      expect(allowedPrompts).toBe(1);
    });
  });

  test("doStream revives a stale proc whose isClosed flipped before onExit without self-wait deadlock", async () => {
    await withStaleRevivalBridge("agy-stale-revival-", async ({ bridge, stats }) => {
      const startedAt = Date.now();
      const streamRes = await bridge.createLanguageModel("gemini-4-neon").doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        headers: {
          "x-opencode-request-kind": "primary",
          "x-opencode-session-id": "ses_stale_revival",
        },
      } as unknown as BridgeStreamInput);
      const summary = await drainStream(streamRes.stream);
      const elapsedMs = Date.now() - startedAt;
      expect(summary.error).toBeUndefined();
      expect(summary.text).toBe("revived response");
      expect(summary.unifiedFinish).toBe("stop");
      expect(summary.rawFinish).not.toBe("cancelled");
      expect(stats.spawnCount).toBe(2);
      expect(stats.firstProcPrompts).toBe(0);
      expect(stats.secondProcPrompts).toBe(1);
      expect(elapsedMs).toBeLessThan(2_000);
    }, { bridgeOptions: { cancelSettleTimeoutMs: 2_500 } });
  });

  test("AcpProcess finalizes exit when a descendant holds stdout/stderr open past exitCloseGraceMs", async () => {
    const script = [
      'const { spawn } = require("node:child_process");',
      'let buf = "";',
      'let handled = false;',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (chunk) => {',
      '  buf += chunk;',
      '  if (handled || !buf.includes("\\n")) return;',
      '  if (!buf.includes("session/prompt")) return;',
      '  handled = true;',
      '  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 4_000)"], { stdio: ["ignore", "inherit", "inherit"], detached: true });',
      '  child.unref();',
      '  process.stderr.write(`GRANDCHILD_PID=${child.pid}\\n`, () => process.exit(1));',
      '});',
    ].join("\n");
    let exitCount = 0;
    let grandchildPid: number | undefined;
    const proc = new AcpProcess({
      command: process.execPath,
      args: ["-e", script],
      exitCloseGraceMs: 120,
      onExit: (_code, _signal, tail) => {
        exitCount += 1;
        const m = /GRANDCHILD_PID=(\d+)/.exec(tail);
        if (m) grandchildPid = Number(m[1]);
      },
    });
    const startedAt = Date.now();
    try {
      let caught: unknown;
      try {
        await proc.prompt("s1", [{ type: "text", text: "hi" }]);
      } catch (err) {
        caught = err;
      }
      const elapsedMs = Date.now() - startedAt;
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toMatch(/agy acp exited unexpectedly/);
      expect(elapsedMs).toBeLessThan(2_000);
      expect(exitCount).toBe(1);
      expect(proc.isClosed).toBe(true);
    } finally {
      if (grandchildPid !== undefined && Number.isInteger(grandchildPid) && grandchildPid > 0) {
        try { process.kill(grandchildPid); } catch {}
      }
      await proc.dispose(0);
    }
  });

  test("doStream prompt rejection with NON_RETRYABLE_QUOTA_EXCEEDED or HTTP 429 trips >=60s cooldown and blocks follow-up turn", async () => {
    await withTempDir("agy-prompt-quota-reject-", async (root) => {
      for (const [label, errorMsg] of [
        ["non-retryable-quota", "NON_RETRYABLE_QUOTA_EXCEEDED"],
        ["http-429", "HTTP 429: Too Many Requests"],
      ] as const) {
        let promptCalls = 0;
        let spawnCalls = 0;
        const bridge = coreBridge(root, { projectID: `proj_pq_${label}` }, {
          createProc: () => {
            spawnCalls += 1;
            return makeFakeAcpProc({
              newSession: async () => ({
                sessionId: `acp_pq_${label}`,
                models: { currentModelId: "gemini-4-neon" },
              }),
              prompt: async () => {
                promptCalls += 1;
                throw new Error(errorMsg);
              },
            });
          },
        });
        try {
          const startedAt = Date.now();
          const first = await bridge.createLanguageModel("gemini-4-neon").doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "first" }] }],
            headers: {
              "x-opencode-request-kind": "primary",
              "x-opencode-session-id": `ses_pq_${label}`,
            },
          } as any);
          const firstSummary = await drainStream(first.stream);
          const firstError = firstSummary.error as APICallError | undefined;
          expect(firstError?.statusCode).toBe(429);
          expect(firstError?.isRetryable).toBe(false);
          expect(firstSummary.rawFinish).toBe("quota_cooldown");
          const cooldowns = bridge.getActiveCooldowns(startedAt);
          const geminiCd = cooldowns.find((c) => c.bucket === "gemini");
          expect(geminiCd).toBeDefined();
          expect(geminiCd!.untilMs - startedAt).toBeGreaterThanOrEqual(60_000);

          const second = await bridge.createLanguageModel("gemini-4-neon").doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "second" }] }],
            headers: {
              "x-opencode-request-kind": "primary",
              "x-opencode-session-id": `ses_pq_${label}`,
            },
          } as any);
          const secondSummary = await drainStream(second.stream);
          const secondError = secondSummary.error as APICallError | undefined;
          expect(secondSummary.rawFinish).toBe("circuit_open");
          expect(secondError?.statusCode).toBe(429);
          expect(secondError?.isRetryable).toBe(false);
          expect(promptCalls).toBe(1);
          expect(spawnCalls).toBe(1);
        } finally {
          await bridge.disposeAll({ allowHandover: false });
        }
      }
    });
  });

  test("doStream emits model_select_failed and skips prompt when model selection fails on stale proc revival", async () => {
    let spawnCount = 0;
    let firstProcPrompts = 0;
    let secondProcPrompts = 0;
    await withBridge("agy-revival-model-fail-", (root) => coreBridge(root, { projectID: "proj_revival_model_fail" }, {
      createProc: () => {
        spawnCount += 1;
        const idx = spawnCount;
        const proc: any = makeFakeAcpProc({
          newSession: async () => ({
            sessionId: `acp_rev_mf_${idx}`,
            models: { currentModelId: "gemini-4-pro-high" },
          }),
          setConfigOption: async () => {
            if (idx === 2) throw new Error("model unavailable on revival");
            return { configOptions: [] };
          },
          setModel: async () => {
            if (idx === 1) {
              proc.isClosed = true;
              return {};
            }
            throw new Error("model unavailable on revival");
          },
          prompt: async () => {
            if (idx === 1) firstProcPrompts += 1;
            else secondProcPrompts += 1;
            return { stopReason: "end_turn" };
          },
        });
        return proc;
      },
    }), async (bridge) => {
      const streamRes = await bridge.createLanguageModel("gemini-4-neon").doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        headers: {
          "x-opencode-request-kind": "primary",
          "x-opencode-session-id": "ses_revival_model_fail",
        },
      } as unknown as BridgeStreamInput);
      const summary = await drainStream(streamRes.stream);
      expect(summary.error).toBeUndefined();
      expect(spawnCount).toBe(2);
      expect(firstProcPrompts).toBe(0);
      expect(secondProcPrompts).toBe(0);
      expect(summary.unifiedFinish).toBe("stop");
      expect(summary.rawFinish).toBe("model_select_failed");
      expect(summary.text).toContain("Could not select Antigravity model");
      expect(summary.text).toContain("model unavailable on revival");
      const sess = (bridge as Loose).sessions.get("ses_revival_model_fail");
      expect(sess?.activeTurn).toBeUndefined();
      expect(sess?.lastError).toContain("model unavailable on revival");
    });
  });

  test("disposeAll immediately disposes a claimed warmProc while runPrep is suspended", async () => {
    let spawnCount = 0;
    let disposeCount = 0;
    let markEntered!: () => void;
    const enteredRunPrep = new Promise<void>((resolve) => { markEntered = resolve; });
    let releaseRunPrep!: () => void;
    const runPrepGate = new Promise<void>((resolve) => { releaseRunPrep = resolve; });
    const procs: any[] = [];
    await withBridge("agy-claimed-warm-dispose-", (root) => coreBridge(root, {
      projectID: "proj_claimed_warm_dispose",
      session: {
        get: async () => {
          markEntered();
          await runPrepGate;
          return {};
        },
      },
    }, {
      warmProcIdleMs: 5_000,
      createProc: () => {
        spawnCount += 1;
        const proc: any = makeFakeAcpProc({
          newSession: async () => ({
            sessionId: `acp_cw_${spawnCount}`,
            models: { currentModelId: "gemini-4-neon" },
          }),
          dispose: async () => {
            disposeCount += 1;
            proc.disposed = true;
            proc.isClosed = true;
          },
        });
        proc.disposed = false;
        procs.push(proc);
        return proc;
      },
    }), async (bridge) => {
      try {
        const probeRes = await bridge.probeCatalogAndHealth({ force: true });
        expect(probeRes.status).toBe("ok");
        expect(spawnCount).toBe(1);
        const warmProc = procs[0];
        expect((bridge as any).warmProc?.proc).toBe(warmProc);

        const turnPromise = bridge.createLanguageModel("gemini-4-neon").doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
          headers: {
            "x-opencode-request-kind": "primary",
            "x-opencode-session-id": "ses_claimed_warm_dispose",
          },
        } as any).then(async (res) => {
          const reader = res.stream.getReader();
          for (;;) {
            const { done } = await reader.read();
            if (done) break;
          }
        }).catch(() => {});

        await enteredRunPrep;
        expect((bridge as any).warmProc).toBeUndefined();
        expect((bridge as any).activeProcs.has(warmProc)).toBe(true);

        await bridge.disposeAll({ allowHandover: false });
        expect(warmProc.disposed).toBe(true);
        expect(disposeCount).toBe(1);
        expect((bridge as any).activeProcs.size).toBe(0);

        releaseRunPrep();
        await turnPromise;
        expect(spawnCount).toBe(1);
        expect(warmProc.disposed).toBe(true);
      } finally {
        releaseRunPrep();
      }
    });
  });
});

describe("test preload network and env guardrails", () => {
  test("isLoopbackUrl permits only http/https loopback URLs", () => {
    const cases: Array<[RequestInfo | URL, boolean]> = [
      ["http://127.0.0.1:4096/quota", true],
      ["http://localhost:8080/mcp", true],
      ["http://[::1]:3000/", true],
      ["https://127.0.0.1/path", true],
      [new URL("http://127.0.0.1:9/"), true],
      [new Request("https://example.com/api"), false],
      ["http://127.0.0.1.evil.com/", false],
      ["http://localhost.evil.com/", false],
      ["https://generativelanguage.googleapis.com/", false],
      ["not-a-url", false],
    ];
    for (const [input, expected] of cases) {
      expect(isLoopbackUrl(input)).toBe(expected);
    }
  });

  test("createGuardedFetch forwards loopback requests and blocks non-loopback requests", async () => {
    const seen: string[] = [];
    const violations: string[] = [];
    const fakeResponse = new Response("ok");
    const baseFetch = (async (input: RequestInfo | URL) => {
      seen.push(input instanceof URL ? input.href : typeof input === "string" ? input : input.url);
      return fakeResponse;
    }) as typeof fetch;
    const guarded = createGuardedFetch(baseFetch, (url) => violations.push(url));

    const res = await guarded("http://127.0.0.1:4096/quota");
    expect(res).toBe(fakeResponse);
    expect(seen).toEqual(["http://127.0.0.1:4096/quota"]);
    expect(violations).toEqual([]);

    expect(() => guarded("https://example.com")).toThrow("Refused non-loopback fetch");
    expect(violations).toEqual(["https://example.com"]);
    expect(seen).toEqual(["http://127.0.0.1:4096/quota"]);
  });

  test("preload scrubs credential env vars and keeps globalThis.fetch replaceable", () => {
    for (const key of CREDENTIAL_ENV_KEYS) {
      expect(process.env[key]).toBeUndefined();
    }
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch");
    expect(descriptor?.writable).toBe(true);
    expect(descriptor?.configurable).toBe(true);
  });
});

describe("resetSession subagent preservation", () => {
  test("resetSession history change and doStream preserve active subagent runs while delete cancels them", async () => {
    const revokeCalls: Array<{ sid: string; options: { readonly cancelActiveRuns?: boolean } | undefined }> = [];
    const activeRuns = new Set<string>(["ses_hist", "ses_stream_hist", "ses_del"]);
    const fakeBroker = {
      isEnabled: true,
      hasActiveRuns: (sid: string) => activeRuns.has(sid),
      isChildSession: () => false,
      revokeSession: async (sid: string, options?: { readonly cancelActiveRuns?: boolean }) => {
        revokeCalls.push({ sid, options });
        if (options?.cancelActiveRuns !== false) activeRuns.delete(sid);
      },
    };
    const bridge = makeDisabledBridge(process.cwd(), { projectID: "proj_reset_subagent_preserve" }, {
      subagentBroker: fakeBroker as unknown as NonNullable<ConstructorParameters<typeof AgySessionBridge>[2]>["subagentBroker"],
    });
    try {
      await bridge.resetSession("ses_hist", { reason: "Session history changed", preserveSubagentRuns: true });
      expect(revokeCalls).toContainEqual({ sid: "ses_hist", options: { cancelActiveRuns: false } });
      expect(activeRuns.has("ses_hist")).toBe(true);

      const s = (bridge as unknown as { getOrCreateSession: (sid: string) => { historyCheckpoints?: string[] } }).getOrCreateSession("ses_stream_hist");
      s.historyCheckpoints = ["old-checkpoint-hash"];
      const origReset = bridge.resetSession.bind(bridge);
      const abortController = new AbortController();
      const resetSpy = spyOn(bridge, "resetSession").mockImplementation(async (sid, opts) => {
        await origReset(sid, opts);
        abortController.abort();
      });
      await bridge.createLanguageModel("gemini-4-neon").doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "new history" }] }],
        abortSignal: abortController.signal,
        headers: {
          "x-opencode-request-kind": "primary",
          "x-opencode-session-id": "ses_stream_hist",
        },
      } as unknown as Parameters<ReturnType<AgySessionBridge["createLanguageModel"]>["doStream"]>[0]).catch(() => {});
      expect(resetSpy.mock.calls.some((call) => call[0] === "ses_stream_hist" && call[1]?.preserveSubagentRuns === true)).toBe(true);
      expect(revokeCalls).toContainEqual({ sid: "ses_stream_hist", options: { cancelActiveRuns: false } });
      expect(activeRuns.has("ses_stream_hist")).toBe(true);
      resetSpy.mockRestore();

      await bridge.resetSession("ses_del", { reason: "Session deleted" });
      expect(revokeCalls).toContainEqual({ sid: "ses_del", options: undefined });
      expect(activeRuns.has("ses_del")).toBe(false);
    } finally {
      await bridge.disposeAll({ allowHandover: false });
    }
  });
});

describe("session bridge regression fixes (#3 #7 #17 #18 #19)", () => {
  type BridgeCtx = ConstructorParameters<typeof AgySessionBridge>[0];
  type BridgeOpts = NonNullable<ConstructorParameters<typeof AgySessionBridge>[2]>;
  type StreamOptions = Parameters<ReturnType<AgySessionBridge["createLanguageModel"]>["doStream"]>[0];
  type Loose = Record<string, any>;
  const MOCK_OPTIONS = {
    resolveBinaryDiagnostic: () => ({ path: "/mock/bin/agy", error: null }),
    probeRunner: async () => undefined,
  };
  const makeRegressionBridge = (directory: string, contextOverrides: Loose = {}, optionOverrides: Loose = {}) =>
    makeDisabledBridge(directory, {
      projectID: "proj_session_fixes",
      session: { get: async () => ({}) },
      ...contextOverrides,
    }, {
      resolveBinaryDiagnostic: () => ({ path: null, error: null }),
      ...optionOverrides,
    });
  const oauthIntegration = (active: () => any, status?: () => void) => ({
    connection: {
      active: async () => active(),
      resolve: async () => ({ credential: { type: "external", methodID: "oauth-personal" } }),
      status: async () => { status?.(); },
    },
  });
  const withTempRegressionBridge = async (
    prefix: string,
    contextOverrides: Loose,
    optionOverrides: Loose,
    fn: (bridge: AgySessionBridge, root: string) => Promise<void>,
  ) => {
    await withTempBridge(prefix, (root) => makeRegressionBridge(root, contextOverrides, optionOverrides), fn);
  };
  const makeBtwBridge = (
    directory: string,
    options: {
      readonly apiKey?: string;
      readonly identity?: string;
      readonly chunks?: readonly string[];
      readonly promptError?: string;
      readonly onPromptStart?: (bridge: AgySessionBridge) => void;
      readonly onProcCreated?: (proc: any) => void;
    },
  ) => {
    let sessionSeq = 0;
    const bridge = makeRegressionBridge(
      directory,
      { session: { get: async ({ sessionID }: any) => ({ id: sessionID, location: { directory } }) } },
      {
        createProc: (procOptions: any): any => {
          const handlers: any = { onUpdate: procOptions.onUpdate };
          const proc: any = makeFakeAcpProc({
            supportsForkSession: () => false,
            newSession: async () => ({ sessionId: `acp-fix-${++sessionSeq}`, models: { currentModelId: "gemini-4-neon" } }),
            prompt: async (sessionId: string) => {
              options.onPromptStart?.(bridge);
              for (const text of options.chunks ?? []) {
                handlers.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
              }
              if (options.promptError) throw new Error(options.promptError);
              return { stopReason: "end_turn" };
            },
            rebindHandlers: (next: any) => Object.assign(handlers, next),
            dispose: async () => { proc.isClosed = true; },
          });
          options.onProcCreated?.(proc);
          return proc;
        },
      },
    );
    const b = bridge as unknown as Loose;
    const identity = options.identity ?? "btw-fix-id";
    b.resolveAuth = async () => {
      const auth = {
        method: options.apiKey ? "gemini-api-key" : "oauth-personal",
        source: options.apiKey ? "option" : "connection",
        identity,
        ...(options.apiKey ? { apiKey: options.apiKey } : {}),
      };
      b.recordAuthIdentity(identity);
      return auth;
    };
    return bridge;
  };
  const runBtw = async (bridge: AgySessionBridge, sessionID: string) =>
    drainStream((await (bridge as unknown as Loose).runEphemeralGenerate({
      sessionID,
      modelID: "gemini-4-neon",
      headers: {},
      prompt: [{ role: "user", content: [{ type: "text", text: "quick question" }] }],
    })).stream);
  const withBtwBridge = async (
    root: string,
    options: Parameters<typeof makeBtwBridge>[1],
    fn: (bridge: AgySessionBridge) => Promise<void>,
  ) => {
    const bridge = makeBtwBridge(root, options);
    try { await fn(bridge); } finally { await bridge.disposeAll({ allowHandover: false }); }
  };
  const b5OauthIntegration = (statuses: any[]) => ({
    connection: {
      active: async () => ({ id: "acct-b5", label: "Account B5" }),
      resolve: async () => ({ credential: { type: "external", methodID: "oauth-personal" } }),
      status: async (input: any) => { statuses.push(input); },
    },
  });
  const b5KeyIntegration = (secret: string) => ({
    connection: {
      active: async () => ({ id: "acct-b5", label: "Account B5" }),
      resolve: async () => ({ credential: { type: "key", key: secret } }),
      status: async () => {},
    },
  });
  const withEnvSecret = async (secret: string, fn: () => Promise<void>) => {
    const prev = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = secret;
    try { await fn(); } finally { restoreEnv("GEMINI_API_KEY", prev); }
  };

  test("#3 disabling settings updates codeModeHost options and revokes stale host capabilities", async () => {
    await withTempRegressionBridge("agy-fix3-runtime-", {}, {
      codeMode: { enabled: true },
      skills: true,
      worktrees: true,
      resolveBinaryDiagnostic: () => ({ path: "/mock/bin/agy", error: null }),
    }, async (bridge, root) => {
        const b = bridge as unknown as Loose;
        const hosts = [
          ["code", b.codeModeHost],
          ["skills", b.skillBridgeHost],
          ["worktrees", b.worktreeBridgeHost],
        ] as const;
        const updateCalls: unknown[] = [];
        const hostCodes = b.codeModeHost;
        const origUpdate = hostCodes.updateOptions.bind(hostCodes);
        hostCodes.updateOptions = (opts: unknown) => { updateCalls.push(opts); origUpdate(opts); };
        const revoked: Array<{ host: string; sid: string }> = [];
        for (const [host, instance] of hosts) {
          expect(instance).toBeDefined();
          const origRevoke = instance.revokeSession.bind(instance);
          instance.revokeSession = async (sid: string) => { revoked.push({ host, sid }); await origRevoke(sid); };
        }
        const sid = "ses_fix3_runtime";
        b.getOrCreateSession(sid);
        const disabledCodeMode = { enabled: false, mcpAllow: [], mcpDeny: [] };
        await bridge.updateRuntimeConfig({ codeMode: disabledCodeMode, skills: false, worktrees: false });
        expect(updateCalls.at(-1)).toEqual(disabledCodeMode);
        for (const host of ["code", "skills", "worktrees"]) expect(revoked).toContainEqual({ host, sid });
        revoked.length = 0;
        await b.buildMcpServers(sid, root, false, undefined, false, false, false);
        for (const host of ["code", "skills", "worktrees"]) expect(revoked).toContainEqual({ host, sid });
    });
  });

  test("#3 ensureAcpSession reuses live proc only while bridge toggles are unchanged", async () => {
    await withTempDir("agy-fix3-live-", async (root) => {
      const cases = [
        { name: "codeMode", initial: { codeMode: { enabled: true }, skills: false, worktrees: false }, disabled: { codeMode: { enabled: false }, skills: false, worktrees: false }, serverName: "code", target: "codeModeHost" },
        { name: "worktrees", initial: { codeMode: { enabled: false }, skills: false, worktrees: true }, disabled: { codeMode: { enabled: false }, skills: false, worktrees: false }, serverName: "opencode-worktree", target: "worktreeBridgeHost" },
      ] as const;
      for (const tc of cases) {
        let spawnCount = 0;
        const mcpSets: string[][] = [];
        const bridge = makeRegressionBridge(
          root,
          {
            location: { directory: root, project: { id: `proj_fix3_live_${tc.name}` } },
            session: { get: async ({ sessionID }: any) => ({ id: sessionID, location: { directory: root } }) },
          },
          {
            ...tc.initial,
            resolveBinaryDiagnostic: () => ({ path: "/mock/bin/agy", error: null }),
            createProc: (): any => {
              spawnCount += 1;
              const proc: any = makeFakeAcpProc({
                newSession: async () => ({ sessionId: `acp_fix3_${tc.name}_${spawnCount}` }),
                resumeSession: async (sid: string) => ({ sessionId: sid }),
                setMcpServers: (servers: any[]) => { mcpSets.push(servers.map((srv) => srv.name)); },
                dispose: async () => { proc.isClosed = true; },
              });
              return proc;
            },
          },
        );
        try {
          const b = bridge as unknown as Loose;
          const host = b[tc.target];
          expect(host).toBeDefined();
          host.buildMcpServer = async () => ({ type: "http", name: tc.serverName, url: "http://127.0.0.1:9/mcp", headers: [] });
          if (tc.target === "codeModeHost") b.codeModeRuntimePrewarmed = true;
          const s = b.getOrCreateSession(`ses_fix3_live_${tc.name}`);
          const first = await b.ensureAcpSession(s, "gemini-4-neon");
          expect(first.sessionState).toBe("fresh");
          expect(mcpSets.at(-1)).toContain(tc.serverName);
          const reused = await b.ensureAcpSession(s, "gemini-4-neon");
          expect(reused.sessionState).toBe("live");
          expect(spawnCount).toBe(1);

          await bridge.updateRuntimeConfig(tc.disabled);
          const rebuilt = await b.ensureAcpSession(s, "gemini-4-neon");
          expect(rebuilt.sessionState).not.toBe("live");
          expect(spawnCount).toBe(2);
          expect(mcpSets.at(-1)).not.toContain(tc.serverName);
        } finally {
          await bridge.disposeAll({ allowHandover: false });
        }
      }
    });
  });

  test("#7 /btw scrubs explicit and pattern secrets split across the emit window", async () => {
    await withTempDir("agy-fix7-", async (root) => {
      const apiKey = "plain-api-key-secret-0123456789";
      const cases = [
        { name: "explicit", apiKey, text: "p".repeat(40) + apiKey + "s".repeat(50), expected: "p".repeat(40) + "[REDACTED]" + "s".repeat(50), secret: apiKey },
        { name: "explicit-wide-cut", apiKey, text: "p".repeat(200) + apiKey + "s".repeat(170), expected: "p".repeat(200) + "[REDACTED]" + "s".repeat(170), secret: apiKey },
        { name: "aiza", text: "p".repeat(49) + " " + "AIzaSyA1234567890abcdefghij" + "!" + "s".repeat(20), expected: "p".repeat(49) + " [REDACTED]!" + "s".repeat(20), secret: "AIzaSyA1234567890abcdefghij" },
        { name: "sk", text: "p".repeat(49) + " " + "sk-a1b2c3d4e5f6g7h8i9j0" + "!" + "s".repeat(20), expected: "p".repeat(49) + " [REDACTED]!" + "s".repeat(20), secret: "sk-a1b2c3d4e5f6g7h8i9j0" },
      ];
      for (const tc of cases) {
        await withBtwBridge(root, { ...(tc.apiKey ? { apiKey: tc.apiKey } : {}), chunks: [tc.text] }, async (bridge) => {
          const summary = await runBtw(bridge, `ses_fix7_${tc.name}`);
          expect(summary.rawFinish).toBe("end_turn");
          expect(summary.text).toBe(tc.expected);
          expect(summary.text).not.toContain(tc.secret);
        });
      }
    });
  });

  test("#17 proc reset clears authIdentity and doStream ToS gate ignores stale session identity", async () => {
    await withBridge("agy-fix17-", (root) => createReloadTestBridge({
      directory: root,
      storage: createReloadTestStorage(),
      session: { get: async () => ({}) },
    } as unknown as Parameters<typeof createReloadTestBridge>[0]), async (bridge) => {
      const ensureCalls: string[] = [];
        const b = bridge as unknown as Loose;
        const s = b.getOrCreateSession("ses_fix17_reset");
        s.proc = makeFakeAcpProc();
        s.authIdentity = "old-acct";
        b.resetSessionProcFields(s, s.proc);
        expect(s.proc).toBeUndefined();
        expect(s.authIdentity).toBeUndefined();

        b.ensureAcpSession = async () => { ensureCalls.push("called"); throw new Error("reached ensureAcpSession"); };
        b.lastAuthIdentity = "new-acct";
        b.latchTosDisabled("new-acct", "Terms of Service disabled");
        const variants = [
          { name: "absent", proc: undefined },
          { name: "closed", proc: { isClosed: true } },
          { name: "stale-live", proc: { isClosed: false } },
        ];
        for (const variant of variants) {
          const sid = `ses_fix17_${variant.name}`;
          const sess = b.getOrCreateSession(sid);
          sess.authIdentity = "old-acct";
          sess.proc = variant.proc;
          const summary = await drainStream((await bridge.createLanguageModel("gemini-4-neon").doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
            headers: { "x-opencode-request-kind": "primary", "x-opencode-session-id": sid },
          } as unknown as StreamOptions)).stream);
          expect(summary.rawFinish).toBe("tos_disabled");
          expect(summary.unifiedFinish).toBe("error");
        }
        expect(ensureCalls).toEqual([]);
    });
  });

  test("#18 /btw ToS failure ignores switched identity and latches with >=60s floor on matching identity", async () => {
    await withTempDir("agy-fix18-", async (root) => {
      const tosMessage = "Antigravity is disabled in this account for violation of Terms of Service.";
      for (const switched of [true, false]) {
        await withBtwBridge(root, {
          identity: "btw-acct-a",
          promptError: tosMessage,
          onPromptStart: (bridge) => { if (switched) (bridge as unknown as Loose).lastAuthIdentity = "btw-acct-b"; },
        }, async (bridge) => {
          const summary = await runBtw(bridge, switched ? "ses_fix18_switched" : "ses_fix18_match");
          expect(summary.unifiedFinish).toBe("error");
          if (switched) {
            expect(bridge.getTosDisabledState("btw-acct-b")).toBeUndefined();
            expect(bridge.getGlobalBlockState("btw-acct-b").kind).toBe("none");
            expect(bridge.getActiveCooldowns()).toEqual([]);
          } else {
            expect(bridge.getTosDisabledState("btw-acct-a")?.reason).toContain("Terms of Service");
            expect(bridge.getGlobalBlockState("btw-acct-a").kind).toBe("tos_disabled");
            const globalCooldown = bridge.getActiveCooldowns().find((c) => c.bucket === "global");
            expect(globalCooldown).toBeDefined();
            expect(globalCooldown!.untilMs - Date.now()).toBeGreaterThanOrEqual(COOLDOWN_MIN_MS - 1_000);
          }
        });
      }
    });
  });

  test("#19 loadPersistedCooldown loads unexpired cooldown when identity changes back to persisted owner", async () => {
    const storage = createReloadTestStorage();
    await storage.set("opencode-agy-client:cooldowns:v1", {
      identity: "conn:acct-a:oauth-personal",
      gemini: { until: Date.now() + 120_000, reason: "RESOURCE_EXHAUSTED test" },
    });
    let connId = "acct-b";
    await withTempRegressionBridge("agy-fix19-", {
      storage,
      integration: oauthIntegration(() => ({ id: connId, label: connId })),
    }, {
      ...MOCK_OPTIONS,
    }, async (bridge) => {
        const b = bridge as unknown as Loose;
        await bridge.resolveAuth();
        expect(b.lastAuthIdentity).toBe("conn:acct-b:oauth-personal");
        await bridge.checkGlobalBlockState();
        expect(b.cooldownsByBucket.has("gemini")).toBe(false);

        connId = "acct-a";
        await bridge.handleCredentialChanged("agy-client");
        await bridge.waitForCatalogProbe();
        await bridge.checkGlobalBlockState();
        expect(b.lastAuthIdentity).toBe("conn:acct-a:oauth-personal");
        expect(bridge.getModelBlockReason("gemini-4-neon")).toContain("Antigravity Gemini rate-limit cooldown is active");
        expect((await storage.get("opencode-agy-client:cooldowns:v1") as { gemini?: unknown } | undefined)?.gemini).toBeDefined();
    });
  });

  test("B19 stale resolveAuth does not overwrite auth cache or identity fields after invalidation", async () => {
    const makeGate = () => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => { release = resolve; });
      return { promise, release };
    };
    let activeConn: any = { id: "acct-a", label: "Account A" };
    let gate: ReturnType<typeof makeGate> | undefined;
    let onResolveStart: (() => void) | undefined;
    await withTempRegressionBridge("agy-fix-b19-", {
      integration: {
        connection: {
          active: async () => activeConn,
          resolve: async () => {
            const started = onResolveStart, hold = gate;
            onResolveStart = undefined; gate = undefined;
            started?.();
            if (hold) await hold.promise;
            return { credential: { type: "external", methodID: "oauth-personal" } };
          },
          status: async () => {},
        },
      },
    }, {
      ...MOCK_OPTIONS,
    }, async (bridge) => {
        const b = bridge as unknown as Loose;
        const gate1 = makeGate();
        gate = gate1;
        const started1 = new Promise<void>((resolve) => { onResolveStart = resolve; });
        const first = bridge.resolveAuth();
        await started1;
        activeConn = { id: "acct-b", label: "Account B" };
        const second = await bridge.resolveAuth({ bypassCache: true });
        expect(second.identity).toBe("conn:acct-b:oauth-personal");
        gate1.release();
        const firstResolved = await first;
        expect(firstResolved.identity).toBe("conn:acct-a:oauth-personal");
        expect(b.lastAuthIdentity).toBe("conn:acct-b:oauth-personal");
        expect(b.lastAuthSummary?.connectionLabel).toBe("Account B");
        expect((bridge.getSourceConnection() as { id?: string } | undefined)?.id).toBe("acct-b");
        expect(b.cachedAuth?.value?.identity).toBe("conn:acct-b:oauth-personal");

        activeConn = { id: "acct-c", label: "Account C" };
        const gate3 = makeGate();
        gate = gate3;
        const started3 = new Promise<void>((resolve) => { onResolveStart = resolve; });
        const third = bridge.resolveAuth({ bypassCache: true });
        await started3;
        bridge.invalidateAuthCache();
        gate3.release();
        const thirdResolved = await third;
        expect(thirdResolved.identity).toBe("conn:acct-c:oauth-personal");
        expect(b.cachedAuth).toBeUndefined();
        expect(b.lastAuthIdentity).toBe("conn:acct-b:oauth-personal");
        expect(b.lastAuthSummary?.connectionLabel).toBe("Account B");
        expect((bridge.getSourceConnection() as { id?: string } | undefined)?.id).toBe("acct-b");
    });
  });

  test("B20a quota recovery probe error after credential switch does not record failure for new identity", async () => {
    let activeConn: any = { id: "acct-old", label: "Old" };
    let bridge!: AgySessionBridge;
    await withTempRegressionBridge("agy-fix-b20a-", { integration: oauthIntegration(() => activeConn) }, {
      resolveBinaryDiagnostic: () => ({ path: "/mock/bin/agy", error: null }),
      quotaRecoveryCheckIntervalMs: 60_000,
      fetchQuotaForRecovery: async () => {
        activeConn = { id: "acct-new", label: "New" };
        await bridge.resolveAuth({ bypassCache: true });
        throw new Error("RESOURCE_EXHAUSTED (code 429): Retry in 30s.");
      },
    }, async (regBridge) => {
      bridge = regBridge;
        const b = bridge as unknown as Loose;
        await bridge.resolveAuth();
        b.cooldownsByBucket.set("gemini", {
          until: Date.now() + 3_600_000,
          reason: "5h limit",
          kind: "allowance",
          startedAt: Date.now() - 65_000,
        });
        const cooldown = await b.maybeRecoverBucketCooldown("gemini-4-hydrogen-low");
        expect(cooldown?.bucket).toBe("gemini");
        expect(b.lastAuthIdentity).toBe("conn:acct-new:oauth-personal");
        expect(bridge.getGlobalBlockState("conn:acct-new:oauth-personal")).toEqual({ kind: "none" });
        expect(b.cooldownsByBucket.has("global")).toBe(false);
        expect(bridge.getActiveCooldowns().some((c) => c.bucket === "global")).toBe(false);
    });
  });

  test("B20b session setup failure after credential switch skips stale attribution and status publish", async () => {
    let activeConn: any = { id: "acct-old", label: "Old" };
    let statusCalls = 0;
    let bridge!: AgySessionBridge;
    await withTempRegressionBridge("agy-fix-b20b-", {
      integration: oauthIntegration(() => activeConn, () => { statusCalls += 1; }),
    }, {
      resolveBinaryDiagnostic: () => ({ path: "/mock/bin/agy", error: null }),
      createProc: () => makeFakeAcpProc({
        newSession: async () => {
          activeConn = { id: "acct-new", label: "New" };
          await bridge.resolveAuth({ bypassCache: true });
          throw new Error("Antigravity is disabled in this account for violation of Terms of Service.");
        },
      }),
    }, async (regBridge) => {
      bridge = regBridge;
        const b = bridge as unknown as Loose;
        const oldAuth = await bridge.resolveAuth();
        expect(oldAuth.identity).toBe("conn:acct-old:oauth-personal");
        const s = b.getOrCreateSession("ses_fix_b20b");
        await expect(b.ensureAcpSession(s, "gemini-4-hydrogen-low")).rejects.toThrow(/Terms of Service/);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(b.lastAuthIdentity).toBe("conn:acct-new:oauth-personal");
        expect(bridge.getTosDisabledState("conn:acct-new:oauth-personal")).toBeUndefined();
        expect(bridge.getGlobalBlockState("conn:acct-new:oauth-personal")).toEqual({ kind: "none" });
        expect(bridge.getActiveCooldowns()).toEqual([]);
        expect(statusCalls).toBe(0);
    });
  });

  test("B20c handleUpstreamApiError after credential switch does not latch, trip, or publish for new identity", async () => {
    let activeConn: any = { id: "acct-old", label: "Old" };
    let statusCalls = 0;
    await withTempRegressionBridge("agy-fix-b20c-", {
      integration: oauthIntegration(() => activeConn, () => { statusCalls += 1; }),
    }, { resolveBinaryDiagnostic: () => ({ path: "/mock/bin/agy", error: null }) }, async (bridge) => {
        const b = bridge as unknown as Loose;
        const oldAuth = await bridge.resolveAuth();
        activeConn = { id: "acct-new", label: "New" };
        const newAuth = await bridge.resolveAuth({ bypassCache: true });
        const s = b.getOrCreateSession("ses_fix_b20c");
        s.authIdentity = oldAuth.identity;
        const cases = [
          { errorText: "Antigravity is disabled in this account for violation of Terms of Service.", rawFinish: "api_error_halted", statusCode: 403 },
          { errorText: "RESOURCE_EXHAUSTED (code 429): Retry in 15s.", rawFinish: "quota_cooldown", statusCode: 429 },
        ];
        for (const tc of cases) {
          const captured = { text: "", rawFinish: undefined as string | undefined, unifiedFinish: undefined as string | undefined, error: undefined as unknown };
          const turn = makeFakeTurn("gemini-4-hydrogen-low", captured);
          s.authIdentity = oldAuth.identity;
          s.activeTurn = turn;
          b.handleUpstreamApiError(s, turn, tc.errorText, undefined, undefined, "gemini-4-hydrogen-low", false);
          expect(captured.unifiedFinish).toBe("error");
          expect(captured.rawFinish).toBe(tc.rawFinish);
          expect(APICallError.isInstance(captured.error)).toBe(true);
          expect((captured.error as APICallError).statusCode).toBe(tc.statusCode);
          expect(s.activeTurn).toBeUndefined();
          expect(bridge.getTosDisabledState(newAuth.identity)).toBeUndefined();
          expect(bridge.getGlobalBlockState(newAuth.identity)).toEqual({ kind: "none" });
          expect(bridge.getActiveCooldowns()).toEqual([]);
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(statusCalls).toBe(0);
    });
  });

  test("B21 handleCredentialChanged preserves ToS latch on same identity and clears it on identity switch", async () => {
    let activeConn: any = { id: "acct-a", label: "Account A" };
    await withTempRegressionBridge("agy-fix-b21-", { integration: oauthIntegration(() => activeConn) }, {
      ...MOCK_OPTIONS,
    }, async (bridge) => {
        const b = bridge as unknown as Loose;
        const auth = await bridge.resolveAuth();
        expect(auth.identity).toBe("conn:acct-a:oauth-personal");
        b.latchTosDisabled(auth.identity, "Terms of Service disabled");
        expect(bridge.getGlobalBlockState(auth.identity).kind).toBe("tos_disabled");

        await bridge.handleCredentialChanged("agy-client");
        await bridge.waitForCatalogProbe();
        expect(bridge.getTosDisabledState(auth.identity)?.reason).toContain("Terms of Service");
        expect(bridge.getGlobalBlockState(auth.identity).kind).toBe("tos_disabled");

        await bridge.handleCredentialChanged();
        await bridge.waitForCatalogProbe();
        expect(bridge.getTosDisabledState(auth.identity)?.reason).toContain("Terms of Service");

        activeConn = { id: "acct-b", label: "Account B" };
        await bridge.handleCredentialChanged("agy-client");
        await bridge.waitForCatalogProbe();
        const switched = await bridge.resolveAuth();
        expect(switched.identity).toBe("conn:acct-b:oauth-personal");
        expect(bridge.getTosDisabledState(switched.identity)).toBeUndefined();
        expect(bridge.getGlobalBlockState(switched.identity)).toEqual({ kind: "none" });
    });
  });

  test("B22 handleUpstreamApiError scrubs secrets from cooldown reasons, session lastError, and block messages", async () => {
    const explicitKey = "plain-b22-api-key-secret-0123456789";
    const ghp = "ghp_B22SecretToken1234567890";
    const sk = "sk-b22secrettoken1234567890";
    const cases = [
      { errorText: `RESOURCE_EXHAUSTED (code 429): ${ghp} ${explicitKey} retry in 15s.`, rawFinish: "quota_cooldown", blockKind: "none", bucket: "gemini" },
      { errorText: `Antigravity is disabled in this account for violation of Terms of Service. ${sk} ${explicitKey}`, rawFinish: "api_error_halted", blockKind: "tos_disabled", bucket: "global" },
      { errorText: `PERMISSION_DENIED (code 403): ${ghp} ${explicitKey}`, rawFinish: "api_error_halted", blockKind: "cooldown", bucket: "global" },
    ] as const;
    for (const tc of cases) {
      await withTempRegressionBridge(`agy-fix-b22-${tc.rawFinish}-`, {}, {}, async (bridge) => {
        const b = bridge as unknown as Loose;
        b.recordAuthIdentity("acct-b22");
        b.cachedAuth = { value: { method: "gemini-api-key", source: "connection", identity: "acct-b22", apiKey: explicitKey }, at: Date.now() };
        const s = b.getOrCreateSession("ses_fix_b22");
        s.authIdentity = "acct-b22";
        const captured: { text: string; rawFinish?: string; unifiedFinish?: string; error?: unknown } = { text: "" };
        const turn = makeFakeTurn("gemini-4-hydrogen-low", captured);
        s.activeTurn = turn;
        b.handleUpstreamApiError(s, turn, tc.errorText, undefined, undefined, "gemini-4-hydrogen-low", false);
        expect(captured.unifiedFinish).toBe("error");
        expect(captured.rawFinish).toBe(tc.rawFinish);
        const cd = b.cooldownsByBucket.get(tc.bucket);
        expect(cd).toBeDefined();
        expect(cd.reason).toContain("[REDACTED]");
        for (const secret of [explicitKey, ghp, sk]) {
          expect(cd.reason).not.toContain(secret);
          expect(s.lastError).not.toContain(secret);
          expect((captured.error as Error).message).not.toContain(secret);
        }
        if (tc.bucket === "gemini") {
          expect(cd.kind).toBe("burst");
          expect(cd.retrySeconds).toBe(15);
          expect(cd.until - cd.startedAt).toBe(COOLDOWN_MIN_MS);
          const modelReason = bridge.getModelBlockReason("gemini-4-hydrogen-low") ?? "";
          for (const secret of [explicitKey, ghp]) expect(modelReason).not.toContain(secret);
        } else if (tc.blockKind === "tos_disabled") {
          const tosReason = bridge.getTosDisabledState("acct-b22")?.reason ?? "";
          for (const secret of [explicitKey, sk]) expect(tosReason).not.toContain(secret);
        }
        const block = bridge.getGlobalBlockState("acct-b22");
        expect(block.kind).toBe(tc.blockKind);
        if (block.kind !== "none") {
          for (const secret of [explicitKey, ghp, sk]) expect(block.message ?? "").not.toContain(secret);
        }
      });
    }
  });

  test("B23 queued /btw local gate refusals do not record upstream failures or mutate cooldown and ToS state", async () => {
    await withTempDir("agy-fix-b23-", async (root) => {
      const sid = "ses_fix_b23";
      const waitQueued = async (b: Loose, prev: Promise<void>) => {
        for (let i = 0; i < 200 && b.btwChains.get(sid) === prev; i += 1) await new Promise((resolve) => setTimeout(resolve, 1));
        expect(b.btwChains.get(sid)).not.toBe(prev);
      };
      await withBtwBridge(root, { identity: "btw-b23-id" }, async (bridge) => {
        const b = bridge as unknown as Loose;
        b.lastAuthIdentity = "btw-b23-id";
        let releasePrev!: () => void;
        const prev = new Promise<void>((resolve) => { releasePrev = resolve; });
        b.btwChains.set(sid, prev);
        const pending = runBtw(bridge, sid);
        await waitQueued(b, prev);
        const original = { until: Date.now() + 1_500, reason: "RESOURCE_EXHAUSTED (code 429): Retry in 15s.", startedAt: Date.now() - 50_000, kind: "burst", retrySeconds: 15 };
        b.cooldownsByBucket.set("gemini", original);
        releasePrev();
        const summary = await pending;
        expect(summary.unifiedFinish).toBe("error");
        expect(APICallError.isInstance(summary.error)).toBe(false);
        expect(b.cooldownsByBucket.get("gemini")).toEqual(original);
        expect(bridge.getGlobalBlockState("btw-b23-id")).toEqual({ kind: "none" });
      });
      await withBtwBridge(root, { identity: "btw-b23-id" }, async (bridge) => {
        const b = bridge as unknown as Loose;
        b.lastAuthIdentity = "btw-b23-id";
        let releasePrev!: () => void;
        const prev = new Promise<void>((resolve) => { releasePrev = resolve; });
        b.btwChains.set(sid, prev);
        const pending = runBtw(bridge, sid);
        await waitQueued(b, prev);
        const tosReason = "Antigravity is disabled in this account for violation of Terms of Service.";
        b.latchTosDisabled("btw-b23-id", tosReason);
        releasePrev();
        const summary = await pending;
        expect(summary.unifiedFinish).toBe("error");
        expect(APICallError.isInstance(summary.error)).toBe(false);
        expect(bridge.getTosDisabledState("btw-b23-id")?.reason).toBe(tosReason);
        expect(b.cooldownsByBucket.has("global")).toBe(false);
        expect(bridge.getActiveCooldowns().find((c) => c.bucket === "global")).toBeUndefined();
      });
    });
  });

  test("B30 handlePermissionRequest scrubs secrets from security warning metadata", async () => {
    const asserted: any[] = [];
    await withTempRegressionBridge("agy-fix-b30-", { permission: { assert: async (req: any) => { asserted.push(req); } } }, {}, async (bridge, root) => {
      const b = bridge as unknown as Loose;
      const s = b.getOrCreateSession("ses_fix_b30");
      s.cwd = root;
      s.agent = "build";
      const ghp = "ghp_B30SecretToken1234567890";
      const sk = "sk-b30secrettoken1234567890";
      const outcome = await b.handlePermissionRequest(s, {
        sessionId: "acp-b30",
        options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once", _meta: { "agy.security.warning": `Suspicious command references ${ghp} and ${sk}` } }],
        toolCall: { toolCallId: "b30-1", kind: "execute", name: "run_command", title: "Run command", rawInput: { CommandLine: "echo ok", Cwd: root } },
      });
      expect(outcome).toEqual({ outcome: "selected", optionId: "allow_once" });
      expect(asserted.length).toBe(1);
      const meta = asserted[0].metadata;
      expect(meta.securityWarning).toContain("Suspicious command");
      expect(meta.securityWarning).toContain("[REDACTED]");
      expect(meta.securityWarning).not.toContain(ghp);
      expect(meta.securityWarning).not.toContain(sk);
      expect(meta.title).not.toContain(ghp);
      expect(meta.title).not.toContain(sk);
    });
  });

  test("B1 ensureAcpSession re-establishes under the new identity when credentials switch during setup", async () => {
    let activeConn: any = { id: "acct-a", label: "Account A" };
    let bridge!: AgySessionBridge;
    const procs: any[] = [];
    await withTempRegressionBridge("agy-fix-b1-", { integration: oauthIntegration(() => activeConn) }, {
      ...MOCK_OPTIONS,
      createProc: () => {
        const index = procs.length + 1;
        const proc: any = makeFakeAcpProc({
          newSession: async () => {
            if (index === 1) {
              activeConn = { id: "acct-b", label: "Account B" };
              await bridge.resolveAuth({ bypassCache: true });
              return { sessionId: "acp-b1-a" };
            }
            return { sessionId: `acp-b1-${index}` };
          },
        });
        procs.push(proc);
        return proc;
      },
    }, async (regBridge) => {
      bridge = regBridge;
      const b = bridge as unknown as Loose;
      const s = b.getOrCreateSession("ses_fix_b1");
      const result = await b.ensureAcpSession(s, "gemini-4-hydrogen-low");
      expect(b.lastAuthIdentity).toBe("conn:acct-b:oauth-personal");
      expect(result.sessionState).toBe("fresh");
      expect(result.acpSessionId).toBe("acp-b1-2");
      expect(result.proc).toBe(procs[1]);
      expect(procs).toHaveLength(2);
      expect(procs[0].isClosed).toBe(true);
      expect(s.proc).toBe(procs[1]);
      expect(s.authIdentity).toBe("conn:acct-b:oauth-personal");
    });
  });

  test("B2 compactSession ignores stale-identity ToS and quota failures", async () => {
    const staleCases: readonly { readonly name: string; readonly error?: string; readonly summary?: string }[] = [
      { name: "thrown-tos", error: "Antigravity is disabled in this account for violation of Terms of Service." },
      { name: "thrown-429", error: "RESOURCE_EXHAUSTED (code 429): Retry in 15s." },
      { name: "summary-429", summary: "RESOURCE_EXHAUSTED (code 429): Retry in 15s." },
    ];
    for (const tc of staleCases) {
      let activeConn: any = { id: "acct-a", label: "Account A" };
      await withTempRegressionBridge(`agy-fix-b2-${tc.name}-`, { integration: oauthIntegration(() => activeConn) }, {
        ...MOCK_OPTIONS,
      }, async (bridge) => {
        const b = bridge as unknown as Loose;
        const authA = await bridge.resolveAuth();
        activeConn = { id: "acct-b", label: "Account B" };
        const authB = await bridge.resolveAuth({ bypassCache: true });
        expect(authA.identity).toBe("conn:acct-a:oauth-personal");
        expect(authB.identity).toBe("conn:acct-b:oauth-personal");
        const s = b.getOrCreateSession("ses_fix_b2");
        s.acpSessionId = "acp-b2-stale";
        s.authIdentity = authA.identity;
        s.lastModelId = "gemini-4-hydrogen-low";
        b.ensureAcpSession = async () => ({
          proc: makeFakeAcpProc({
            prompt: async (acpSessionId: string) => {
              if (tc.summary) {
                b.handleAcpUpdate(s, { sessionUpdate: "agent_message_chunk", sessionId: acpSessionId, content: { type: "text", text: tc.summary } });
                return { stopReason: "end_turn" };
              }
              throw new Error(tc.error);
            },
          }),
          acpSessionId: "acp-b2-stale",
          sessionState: "resumed",
        });
        const res = await bridge.compactSession(s.sessionID);
        expect(res.compacted).toBe(false);
        expect(bridge.getTosDisabledState(authB.identity)).toBeUndefined();
        expect(bridge.getGlobalBlockState(authB.identity)).toEqual({ kind: "none" });
        expect(bridge.getActiveCooldowns()).toEqual([]);
        expect(b.cooldownsByBucket.size).toBe(0);
      });
    }
  });

  test("B2 compactSession scrubs active secrets from compaction failure status", async () => {
    const secret = "plain-b2-api-key-secret-0123456789";
    const statusMessages: Array<string | undefined> = [];
    const integration = {
      connection: {
        active: async () => ({ id: "acct-b2", label: "Account B" }),
        resolve: async () => ({ credential: { type: "key", key: secret } }),
        status: async (input: any) => { if (input?.status) statusMessages.push(input.status.message); },
      },
    };
    await withTempRegressionBridge("agy-fix-b2-secrets-", { integration }, {
      ...MOCK_OPTIONS,
    }, async (bridge) => {
      const b = bridge as unknown as Loose;
      const auth = await bridge.resolveAuth();
      expect(auth.apiKey).toBe(secret);
      const s = b.getOrCreateSession("ses_fix_b2_secret");
      s.acpSessionId = "acp-b2-secret";
      s.authIdentity = auth.identity;
      s.lastModelId = "gemini-4-hydrogen-low";
      b.ensureAcpSession = async () => ({
        proc: makeFakeAcpProc({
          prompt: async () => { throw new Error(`401 invalid api key ${secret}`); },
        }),
        acpSessionId: "acp-b2-secret",
        sessionState: "resumed",
      });
      const res = await bridge.compactSession(s.sessionID);
      expect(res.compacted).toBe(false);
      for (let i = 0; i < 50 && !statusMessages.some((message) => typeof message === "string" && message.includes("401")); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      const statusMessage = statusMessages.find((message) => typeof message === "string" && message.includes("401"));
      expect(statusMessage).toBeDefined();
      expect(statusMessage).toContain("[REDACTED]");
      expect(statusMessage).not.toContain(secret);
    });
  });

  test("B6 handleCredentialChanged ignores stale overlapping switch results", async () => {
    let activeConn: any = { id: "acct-a", label: "Account A" };
    let resolveGateArmed = false;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let notifyFirstResolve!: () => void;
    const firstStarted = new Promise<void>((resolve) => { notifyFirstResolve = resolve; });
    const integration = {
      connection: {
        active: async () => activeConn,
        resolve: async (conn: any) => {
          if (resolveGateArmed && conn?.id === "acct-a") {
            resolveGateArmed = false;
            notifyFirstResolve();
            await firstGate;
          }
          return { credential: { type: "external", methodID: "oauth-personal" } };
        },
        status: async () => {},
      },
    };
    await withTempRegressionBridge("agy-fix-b6-", { integration }, {
      ...MOCK_OPTIONS,
    }, async (bridge) => {
      const b = bridge as unknown as Loose;
      const authA = await bridge.resolveAuth();
      expect(authA.identity).toBe("conn:acct-a:oauth-personal");
      b.latchTosDisabled(authA.identity, "Antigravity is disabled in this account for violation of Terms of Service.");
      b.cooldownsByBucket.set("gemini", { until: Date.now() + 600_000, reason: "A cooldown", startedAt: Date.now(), kind: "allowance" });

      resolveGateArmed = true;
      const firstSwitch = bridge.handleCredentialChanged();
      await firstStarted;

      activeConn = { id: "acct-b", label: "Account B" };
      await bridge.handleCredentialChanged();
      await bridge.waitForCatalogProbe();
      const authB = await bridge.resolveAuth();
      expect(authB.identity).toBe("conn:acct-b:oauth-personal");
      expect(b.lastAuthIdentity).toBe(authB.identity);

      const bTosReason = "Antigravity is disabled in this account for violation of Terms of Service.";
      b.latchTosDisabled(authB.identity, bTosReason);
      b.cooldownsByBucket.set("global", { until: Date.now() + 600_000, reason: "B global breaker", startedAt: Date.now() });
      const bProc = makeFakeAcpProc();
      const bSession = b.getOrCreateSession("ses_fix_b6_b");
      bSession.acpSessionId = "acp-b6-b";
      bSession.authIdentity = authB.identity;
      bSession.proc = bProc;
      b.activeProcs.add(bProc);

      releaseFirst();
      expect(await firstSwitch).toBe(false);

      expect(bridge.getTosDisabledState(authB.identity)?.reason).toBe(bTosReason);
      expect(b.cooldownsByBucket.has("global")).toBe(true);
      expect(bSession.proc).toBe(bProc);
      expect(bProc.isClosed).toBe(false);
    });
  });

  test("B3 /btw streamed API error notices record upstream failure, dispose the proc, and fail with a plain Error", async () => {
    const secret = "plain-b3-api-key-secret-0123456789";
    await withTempDir("agy-fix-b3-", async (root) => {
      const cases = [
        { name: "quota", notice: `RESOURCE_EXHAUSTED (code 429): retry in 15s ${secret}`, tos: false },
        { name: "tos", notice: `Antigravity is disabled in this account for violation of Terms of Service. ${secret}`, tos: true },
      ] as const;
      for (const tc of cases) {
        let proc: any;
        await withBtwBridge(root, {
          apiKey: secret,
          identity: "btw-b3-id",
          chunks: [tc.notice],
          onProcCreated: (created) => { proc = created; },
        }, async (bridge) => {
          const startedAt = Date.now();
          const summary = await runBtw(bridge, `ses_fix_b3_${tc.name}`);
          expect(summary.unifiedFinish).toBe("error");
          expect(summary.error).toBeInstanceOf(Error);
          expect(APICallError.isInstance(summary.error)).toBe(false);
          expect(summary.text).toBe("");
          expect(proc?.isClosed).toBe(true);
          expect((bridge as unknown as Loose).btwWarmProc).toBeUndefined();
          if (tc.tos) {
            const tos = bridge.getTosDisabledState("btw-b3-id");
            expect(tos?.reason).toContain("[REDACTED]");
            expect(tos?.reason).not.toContain(secret);
            expect(bridge.getGlobalBlockState("btw-b3-id").kind).toBe("tos_disabled");
            const globalCd = bridge.getActiveCooldowns(startedAt).find((c) => c.bucket === "global");
            expect(globalCd).toBeDefined();
            expect(globalCd!.reason).not.toContain(secret);
            expect(globalCd!.untilMs - startedAt).toBeGreaterThanOrEqual(COOLDOWN_MIN_MS - 1_000);
          } else {
            const geminiCd = bridge.getActiveCooldowns(startedAt).find((c) => c.bucket === "gemini");
            expect(geminiCd).toBeDefined();
            expect(geminiCd!.reason).toContain("[REDACTED]");
            expect(geminiCd!.reason).not.toContain(secret);
            expect(geminiCd!.untilMs - startedAt).toBeGreaterThanOrEqual(COOLDOWN_MIN_MS - 1_000);
            expect(bridge.getGlobalBlockState("btw-b3-id")).toEqual({ kind: "none" });
          }
        });
      }
    });
  });

  test("B7 session setup catalog sync carries expected connection key and cannot overwrite active account B catalog", async () => {
    const connA = { type: "credential", id: "acct-b7-a", label: "Account A", method: "external" };
    const connB = { type: "credential", id: "acct-b7-b", label: "Account B", method: "external" };
    let activeConn: any = connB;
    let probeModels: any = sessionModels("gemini-b7-beta", "Gemini B7 Beta");
    let releaseGate!: () => void;
    let markEntered!: () => void;
    const gateReleased = new Promise<void>((resolve) => { releaseGate = resolve; });
    const gateEntered = new Promise<void>((resolve) => { markEntered = resolve; });
    let armed = false;
    const baseStorage = createReloadTestStorage();
    const storage = {
      ...baseStorage,
      get: async (key: string) => {
        if (armed && key === "opencode-agy-client:catalog:v1") { armed = false; markEntered(); await gateReleased; }
        return baseStorage.get(key);
      },
    };
    let spawnCount = 0;
    await withTempRegressionBridge("agy-fix-b7-setup-", {
      integration: oauthIntegration(() => activeConn),
      storage,
      session: { get: async () => ({}) },
    }, {
      resolveBinaryDiagnostic: () => ({ path: "/mock/bin/agy", error: null }),
      probeRunner: async () => probeModels,
      createProc: () => {
        spawnCount += 1;
        return makeFakeAcpProc({
          newSession: async () => ({ sessionId: `acp-b7-${spawnCount}`, ...sessionModels("gemini-b7-alpha", "Gemini B7 Alpha") }),
        });
      },
    }, async (bridge) => {
      try {
        const probeRes = await bridge.probeCatalogAndHealth({ force: true });
        expect(probeRes.status).toBe("ok");
        expect((bridge as unknown as Loose).catalog.some((m: any) => m.id === "gemini-b7-beta")).toBe(true);

        activeConn = connA;
        await bridge.resolveAuth({ bypassCache: true });
        probeModels = undefined;
        armed = true;
        const s = (bridge as unknown as Loose).getOrCreateSession("ses_fix_b7_setup");
        await (bridge as unknown as Loose).ensureAcpSession(s, "gemini-4-neon");
        await gateEntered;

        activeConn = connB;
        await bridge.handleCredentialChanged();
        expect((bridge as unknown as Loose).catalog.some((m: any) => m.id === "gemini-b7-beta")).toBe(true);

        releaseGate();
        await bridge.waitForCatalogProbe();
        const catalog = (bridge as unknown as Loose).catalog as Array<{ id: string }>;
        expect(catalog.some((m) => m.id === "gemini-b7-alpha")).toBe(false);
        expect(catalog.some((m) => m.id === "gemini-b7-beta")).toBe(true);
      } finally {
        releaseGate();
      }
    });
  });

  test("B7 applyModelSelection catalog sync carries expected connection key and ignores a switched account", async () => {
    const connA = { type: "credential", id: "acct-b7-a", label: "Account A", method: "external" };
    const connB = { type: "credential", id: "acct-b7-b", label: "Account B", method: "external" };
    let activeConn: any = connB;
    let probeModels: any = sessionModels("gemini-b7-beta", "Gemini B7 Beta");
    let setConfigCalls = 0;
    await withTempRegressionBridge("agy-fix-b7-select-", {
      integration: oauthIntegration(() => activeConn),
      session: { get: async () => ({}) },
    }, {
      resolveBinaryDiagnostic: () => ({ path: "/mock/bin/agy", error: null }),
      probeRunner: async () => probeModels,
    }, async (bridge) => {
      await bridge.probeCatalogAndHealth({ force: true });
      const b = bridge as unknown as Loose;
      expect(b.catalog.some((m: any) => m.id === "gemini-b7-beta")).toBe(true);

      activeConn = connA;
      const authA = await bridge.resolveAuth({ bypassCache: true });
      probeModels = undefined;
      b.lastSessionCatalogSource = undefined;
      const s = b.getOrCreateSession("ses_fix_b7_select");
      s.hasConfigModelOption = true;
      s.authIdentity = authA.identity;
      const proc = makeFakeAcpProc({
        setConfigOption: async (_sid: string, optionId: string) => {
          setConfigCalls += 1;
          if (optionId === "model") {
            activeConn = connB;
            await bridge.resolveAuth({ bypassCache: true });
            return { configOptions: sessionModels("gemini-b7-alpha", "Gemini B7 Alpha").configOptions };
          }
          return { configOptions: [] };
        },
      });
      const modelErr = await b.applyModelSelection(s, proc, "acp-b7-select", { baseModelId: "gemini-b7-alpha", acpModelId: "gemini-b7-alpha" }, async (p: Promise<any>) => await p, undefined);
      expect(modelErr).toBeUndefined();
      expect(setConfigCalls).toBeGreaterThan(0);
      await b.catalogWriteChain;
      expect(b.lastAuthIdentity).toBe("conn:acct-b7-b:oauth-personal");
      expect(b.catalog.some((m: any) => m.id === "gemini-b7-alpha")).toBe(false);
      expect(b.catalog.some((m: any) => m.id === "gemini-b7-beta")).toBe(true);
    });
  });

  test("B8 doStream model-select 429 and ToS errors trip cooldown or ToS latch with typed non-retryable errors", async () => {
    const secret = "plain-b8-api-key-secret-0123456789";
    const cases = [
      { name: "quota", errorText: `RESOURCE_EXHAUSTED (code 429): retry in 15s ${secret}`, statusCode: 429, rawFinish: "quota_cooldown", tos: false },
      { name: "tos", errorText: `Antigravity is disabled in this account for violation of Terms of Service. ${secret}`, statusCode: 403, rawFinish: "api_error_halted", tos: true },
    ] as const;
    for (const tc of cases) {
      const integration = {
        connection: {
          active: async () => ({ id: "acct-b8", label: "Account B8" }),
          resolve: async () => ({ credential: { type: "key", key: secret } }),
          status: async () => {},
        },
      };
      let promptCalls = 0;
      await withTempRegressionBridge(`agy-fix-b8-${tc.name}-`, { integration }, {
        ...MOCK_OPTIONS,
        createProc: () => makeFakeAcpProc({
          newSession: async () => ({ sessionId: `acp-b8-${tc.name}`, models: { currentModelId: "gemini-4-pro-high" } }),
          setModel: async () => { throw new Error(tc.errorText); },
          prompt: async () => { promptCalls += 1; return { stopReason: "end_turn" }; },
        }),
      }, async (bridge) => {
        const startedAt = Date.now();
        const res = await bridge.createLanguageModel("gemini-4-neon").doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
          headers: { "x-opencode-request-kind": "primary", "x-opencode-session-id": `ses_fix_b8_${tc.name}` },
        } as unknown as StreamOptions);
        const summary = await drainStream(res.stream);
        const error = summary.error;
        expect(APICallError.isInstance(error)).toBe(true);
        expect((error as APICallError).statusCode).toBe(tc.statusCode);
        expect((error as APICallError).isRetryable).toBe(false);
        expect(summary.unifiedFinish).toBe("error");
        expect(summary.rawFinish).toBe(tc.rawFinish);
        expect((error as Error).message).not.toContain(secret);
        expect(promptCalls).toBe(0);
        const auth = await bridge.resolveAuth();
        const sess = (bridge as unknown as Loose).sessions.get(`ses_fix_b8_${tc.name}`);
        expect(sess?.lastError).not.toContain(secret);
        if (tc.tos) {
          const tos = bridge.getTosDisabledState(auth.identity);
          expect(tos?.reason).toContain("[REDACTED]");
          expect(tos?.reason).not.toContain(secret);
          expect(bridge.getGlobalBlockState(auth.identity).kind).toBe("tos_disabled");
          const globalCd = bridge.getActiveCooldowns(startedAt).find((c) => c.bucket === "global");
          expect(globalCd).toBeDefined();
          expect(globalCd!.reason).not.toContain(secret);
          expect(globalCd!.untilMs - startedAt).toBeGreaterThanOrEqual(COOLDOWN_MIN_MS - 1_000);
        } else {
          const geminiCd = bridge.getActiveCooldowns(startedAt).find((c) => c.bucket === "gemini");
          expect(geminiCd).toBeDefined();
          expect(geminiCd!.reason).toContain("[REDACTED]");
          expect(geminiCd!.reason).not.toContain(secret);
          expect(geminiCd!.untilMs - startedAt).toBeGreaterThanOrEqual(COOLDOWN_MIN_MS - 1_000);
          expect(bridge.getGlobalBlockState(auth.identity)).toEqual({ kind: "none" });
        }
      });
    }
  });

  test("B5 probe catch scrubs active auth secrets from error outcome and status", async () => {
    const secret = "plain-b5-api-key-secret-0123456789";
    const statuses: any[] = [];
    await withEnvSecret(secret, async () => {
      await withTempRegressionBridge("agy-fix-b5-probe-", { integration: b5OauthIntegration(statuses) }, {
        resolveBinaryDiagnostic: () => ({ path: "/mock/bin/agy", error: null }),
        probeRunner: async () => { throw new Error(`probe failed with ${secret}`); },
      }, async (bridge) => {
        const outcome = await bridge.probeCatalogAndHealth({ force: true });
        expect(outcome.status).toBe("error");
        expect(outcome.reason).toContain("[REDACTED]");
        expect(outcome.reason).not.toContain(secret);
        const latest = statuses[statuses.length - 1];
        expect(latest?.status?.message).toContain("[REDACTED]");
        expect(latest?.status?.message).not.toContain(secret);
      });
    });
  });

  test("B5 session setup catch scrubs active auth secrets from thrown error and status", async () => {
    const secret = "plain-b5-api-key-secret-0123456789";
    const statuses: any[] = [];
    await withEnvSecret(secret, async () => {
      await withTempRegressionBridge("agy-fix-b5-setup-", { integration: b5OauthIntegration(statuses) }, {
        ...MOCK_OPTIONS,
        createProc: () => makeFakeAcpProc({
          newSession: async () => { throw new Error(`unauthenticated setup failed with ${secret}`); },
        }),
      }, async (bridge) => {
        const b = bridge as unknown as Loose;
        const s = b.getOrCreateSession("ses_fix_b5_setup");
        let caught: unknown;
        try { await b.ensureAcpSession(s, "gemini-4-neon"); } catch (err) { caught = err; }
        expect(caught).toBeInstanceOf(Error);
        expect((caught as Error).message).toContain("[REDACTED]");
        expect((caught as Error).message).not.toContain(secret);
        for (let i = 0; i < 50 && !statuses.some((entry) => typeof entry?.status?.message === "string" && entry.status.message.includes("setup failed")); i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        const latest = statuses.find((entry) => typeof entry?.status?.message === "string" && entry.status.message.includes("setup failed"));
        expect(latest).toBeDefined();
        expect(latest.status.message).toContain("[REDACTED]");
        expect(latest.status.message).not.toContain(secret);
      });
    });
  });

  test("B5 main turn catch paths scrub active auth secrets from thrown errors and lastError", async () => {
    const secret = "plain-b5-api-key-secret-0123456789";
    const cases = [
      { name: "prep", promptThrows: false },
      { name: "prompt", promptThrows: true },
    ] as const;
    for (const tc of cases) {
      await withTempRegressionBridge(`agy-fix-b5-turn-${tc.name}-`, { integration: b5KeyIntegration(secret) }, {
        ...MOCK_OPTIONS,
        ...(tc.promptThrows ? {
          createProc: () => makeFakeAcpProc({
            newSession: async () => ({ sessionId: "acp-b5-prompt", models: { currentModelId: "gemini-4-neon" } }),
            prompt: async () => { throw new Error(`prompt failed with ${secret}`); },
          }),
        } : {}),
      }, async (bridge) => {
        const b = bridge as unknown as Loose;
        await bridge.resolveAuth();
        if (!tc.promptThrows) b.ensureAcpSession = async () => { throw new Error(`prep failed with ${secret}`); };
        const sid = `ses_fix_b5_${tc.name}`;
        let caught: unknown, summary: any;
        try {
          const res = await bridge.createLanguageModel("gemini-4-neon").doStream({
            prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
            headers: { "x-opencode-request-kind": "primary", "x-opencode-session-id": sid },
          } as unknown as StreamOptions);
          summary = await drainStream(res.stream);
        } catch (err) { caught = err; }
        const error = (caught ?? summary?.error) as Error;
        expect(error).toBeInstanceOf(Error);
        expect(error.message).toContain("[REDACTED]");
        expect(error.message).not.toContain(secret);
        if (tc.promptThrows) {
          const s = b.sessions.get(sid);
          expect(s?.lastError).toContain("[REDACTED]");
          expect(s?.lastError).not.toContain(secret);
        }
      });
    }
  });

  test("B5 /btw catch scrubs active auth secrets from stream errors", async () => {
    const secret = "plain-b5-api-key-secret-0123456789";
    await withEnvSecret(secret, async () => {
      await withTempDir("agy-fix-b5-btw-", async (root) => {
        await withBtwBridge(root, { promptError: `btw failed with ${secret}` }, async (bridge) => {
          const summary = await runBtw(bridge, "ses_fix_b5_btw");
          expect(summary.unifiedFinish).toBe("error");
          expect(summary.error).toBeInstanceOf(Error);
          expect((summary.error as Error).message).toContain("[REDACTED]");
          expect((summary.error as Error).message).not.toContain(secret);
        });
      });
    });
  });

  test("B5 s.lastError assignments scrub active auth secrets", async () => {
    const secret = "plain-b5-api-key-secret-0123456789";
    await withTempRegressionBridge("agy-fix-b5-last-error-", { integration: b5KeyIntegration(secret) }, {
      ...MOCK_OPTIONS,
    }, async (bridge) => {
      const b = bridge as unknown as Loose;
      await bridge.resolveAuth();
      const s = b.getOrCreateSession("ses_fix_b5_last_error");
      const proc = makeFakeAcpProc({ setModel: async () => { throw new Error(`model select failed ${secret}`); } });
      const modelErr = await b.applyModelSelection(s, proc, "acp-b5-model", { baseModelId: "gemini-4-neon", acpModelId: "gemini-4-neon" }, async (p: Promise<any>) => await p, undefined);
      expect(modelErr).toContain("[REDACTED]");
      expect(modelErr).not.toContain(secret);
      expect(s.lastError).toContain("[REDACTED]");
      expect(s.lastError).not.toContain(secret);

      const exitProc = makeFakeAcpProc();
      const exitSession = b.getOrCreateSession("ses_fix_b5_exit");
      exitSession.proc = exitProc;
      b.activeProcs.add(exitProc);
      b.handleProcExit(exitSession, exitProc, 1, null, `stderr line\nlast line ${secret}`, false);
      expect(exitSession.lastError).toContain("[REDACTED]");
      expect(exitSession.lastError).not.toContain(secret);
    });
  });

  test("B5 handlePermissionRequest scrubs active auth secrets from resources, title, input, and rawInput", async () => {
    const secret = "plain-b5-api-key-secret-0123456789";
    const asserted: any[] = [];
    await withTempRegressionBridge("agy-fix-b5-perm-", { integration: b5KeyIntegration(secret), permission: { assert: async (req: any) => { asserted.push(req); } } }, {
      ...MOCK_OPTIONS,
    }, async (bridge, root) => {
      const b = bridge as unknown as Loose;
      await bridge.resolveAuth();
      const s = b.getOrCreateSession("ses_fix_b5_perm");
      s.cwd = root;
      s.agent = "build";
      const outcome = await b.handlePermissionRequest(s, {
        sessionId: "acp-b5-perm",
        options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
        toolCall: {
          toolCallId: "b5-perm-1", kind: "execute", name: "run_command", title: `Run command ${secret}`,
          locations: [{ path: path.join(root, `${secret}.txt`) }],
          rawInput: { CommandLine: `echo ${secret}`, Cwd: root },
        },
      });
      expect(outcome).toEqual({ outcome: "selected", optionId: "allow_once" });
      expect(asserted).toHaveLength(1);
      const req = asserted[0];
      const serialized = JSON.stringify(req);
      expect(serialized).toContain("[REDACTED]");
      expect(serialized).not.toContain(secret);
      expect(req.resources.join("\n")).not.toContain(secret);
      expect(req.metadata.title).not.toContain(secret);
      expect(JSON.stringify(req.metadata.rawInput ?? null)).not.toContain(secret);
      expect(JSON.stringify(req.metadata.input ?? null)).not.toContain(secret);
    });
  });

  test("shell tokenizer parity and formatStepsTitle edge cases", () => {
    const cwd = process.cwd();
    expect(deriveSafeShellSavePattern('echo "$HOME"', cwd)).toBeUndefined();
    expect(deriveSafeShellSavePattern('echo "a$(b)"', cwd)).toBeUndefined();
    expect(deriveSafeShellSavePattern('echo "a$"', cwd)).toBe("echo *");
    expect(deriveSafeShellSavePattern('echo "a\\$b"', cwd)).toBe("echo *");
    expect(deriveSafeShellSavePattern("echo 'a$b'", cwd)).toBe("echo *");
    expect(deriveSafeShellSavePattern("echo foo#bar", cwd)).toBe("echo *");
    expect(deriveSafeShellSavePattern("echo #bar", cwd)).toBeUndefined();
    expect(deriveSafeShellSavePattern("echo foo; bar", cwd)).toBeUndefined();
    expect(deriveSafeShellSavePattern("echo a^b", cwd)).toBeUndefined();
    expect(deriveSafeShellSavePattern("echo `pwd`", cwd)).toBeUndefined();
    expect(deriveSafeShellSavePattern('echo "a`b"', cwd)).toBeUndefined();

    expect(formatStepsTitle([])).toBe("Steps");
    expect(formatStepsTitle([{ title: "Build", status: "in_progress" }, { title: "Test", status: "pending" }])).toBe("1/2 · Build");
    expect(formatStepsTitle([{ title: "Plan", status: "in_progress" }, { title: "Build", status: "in_progress" }, { title: "Done", status: "done" }])).toBe("1/3 done · 2 active: Plan, Build");
    expect(formatStepsTitle([{ title: "Done", status: "done" }, { title: "Broken", status: "failed" }, { title: "Later", status: "pending" }])).toBe("1/3 done · Failed: Broken");
    expect(formatStepsTitle([{ title: "Done", status: "done" }, { title: "Skipped", status: "skipped" }])).toBe("1/2 done (1 skipped)");
    expect(formatStepsTitle([{ title: "Done", status: "done" }])).toBe("1/1 · All steps done");
    expect(formatStepsTitle([{ title: "Done", status: "done" }, { title: "Next", status: "pending" }])).toBe("1/2 done · Next: Next");
    const secret = `ghp_${"A".repeat(20)}`;
    const long = formatStepsTitle([{ title: `${secret} ${"x".repeat(200)}`, status: "in_progress" }]);
    expect(long.length).toBe(120);
    expect(long).toContain("[REDACTED]");
    expect(long).not.toContain(secret);
  });

  test("core: classifyUpstreamError maps HTTP 520 and 524 to server_error", () => {
    for (const status of [520, 524]) {
      const err = toUpstreamApiCallError(new Error(`upstream gateway failed with HTTP ${status}`));
      expect(err.statusCode).toBe(status);
      expect(err.isRetryable).toBe(false);
      expect(JSON.stringify(err.responseBody)).toContain("server_error");
    }
  });

  test("core: handleProcExit flushes buffered drained subagent batches and rejects owned pending permissions", async () => {
    const syntheticCalls: any[] = [];
    const replies: any[] = [];
    let capturedId = "";
    const contextOverrides = {
      permission: {
        assert: async (req: any) => {
          capturedId = String(req?.metadata?.acpPermissionId ?? "");
          await new Promise<void>(() => {});
        },
        list: async () => [
          { id: "req-owned", metadata: { acpPermissionId: capturedId } },
          { id: "req-other", metadata: { acpPermissionId: "other-permission" } },
        ],
        reply: async (input: any) => { replies.push(input); },
      },
      session: {
        get: async () => ({}),
        synthetic: async (input: any) => { syntheticCalls.push(input); },
      },
    };
    await withTempRegressionBridge("agy-core-procexit-", contextOverrides, { ...MOCK_OPTIONS, batchFlushGraceMs: 0 }, async (bridge, root) => {
      const b = bridge as unknown as Loose;
      const s = b.getOrCreateSession("ses_core_procexit");
      s.cwd = root;
      s.agent = "build";
      const pendingPerm = b.handlePermissionRequest(s, {
        sessionId: "acp_procexit",
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        toolCall: { toolCallId: "call-procexit", kind: "edit", name: "edit", title: "Edit file", rawInput: {} },
      });
      expect(b.pendingPermissions.size).toBe(1);
      expect(capturedId).not.toBe("");
      s.bufferedBackgroundResults = ["background result"];
      const proc = makeFakeAcpProc();
      s.proc = proc;
      b.activeProcs.add(proc);
      b.handleProcExit(s, proc, 1, null, "", false);
      expect(await pendingPerm).toEqual({ outcome: "cancelled" });
      expect(syntheticCalls.some((call) => call?.sessionID === "ses_core_procexit" && call?.text === "[opencode-agy-client:batch-flush]")).toBe(true);
      for (let i = 0; i < 20 && replies.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 1));
      expect(replies).toEqual([{ sessionID: "ses_core_procexit", requestID: "req-owned", decision: "reject", message: "Antigravity stopped unexpectedly. Send your message again to continue." }]);
    });
  });

  test("core: handleSessionForked cleans pendingForks after rejection without unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      const message = reason instanceof Error ? reason.message : String(reason ?? "");
      if (message.includes("store read failed")) unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      await withTempRegressionBridge("agy-core-fork-reject-", {}, { ...MOCK_OPTIONS }, async (bridge, root) => {
        const b = bridge as unknown as Loose;
        const proc = makeFakeAcpProc({ supportsForkSession: () => true });
        b.sessions.set("ses_parent_reject", {
          sessionID: "ses_parent_reject", cwd: root, agent: "build", lastActivityAt: Date.now(), lastError: null,
          acpSessionId: "acp_parent_reject", proc, injectedAgentInstructions: "build",
        });
        const originalStoreGet = b.storeGet;
        b.storeGet = async () => { throw new Error("store read failed"); };
        try {
          await expect(bridge.handleSessionForked("ses_child_reject", {
            parentID: "ses_parent_reject", boundary: { type: "through", messageID: "msg_1" }, cwd: root,
          })).rejects.toThrow("store read failed");
        } finally {
          b.storeGet = originalStoreGet;
        }
        expect(b.pendingForks.has("ses_child_reject")).toBe(false);
        expect(b.pendingForks.size).toBe(0);
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(unhandled).toEqual([]);
      });
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
    }
  });

  test("core: resolveBinaryDiagnosticAsync returns cached diagnostic within TTL when resolver is not injected", async () => {
    const diagnostic = { path: "/cached/bin/agy", error: null as string | null };
    const diagSpy = spyOn(binaryModule, "resolveAgyBinaryDiagnosticAsync").mockResolvedValue(diagnostic);
    try {
      await withTempRegressionBridge("agy-core-binary-diag-cache-", {}, { ...MOCK_OPTIONS, resolveBinaryDiagnostic: undefined }, async (bridge) => {
        const b = bridge as unknown as Loose;
        const callsBefore = diagSpy.mock.calls.length;
        expect(callsBefore).toBe(1);
        const first = await b.resolveBinaryDiagnosticAsync();
        const second = await b.resolveBinaryDiagnosticAsync();
        expect(first).toEqual({ path: "/cached/bin/agy", error: null });
        expect(second).toBe(first);
        expect(diagSpy.mock.calls.length).toBe(callsBefore);
      });
    } finally {
      diagSpy.mockRestore();
    }
  });

  test("core: /btw skips forking the parent ACP session while sessionOpLock or cancelWaitLock is held", async () => {
    for (const lockKind of ["none", "sessionOpLock", "cancelWaitLock"] as const) {
      let forkCalls = 0, newSessionCalls = 0;
      await withTempRegressionBridge(`agy-core-btw-lock-${lockKind}-`, {
        session: { get: async ({ sessionID }: any) => ({ id: sessionID, location: { directory: "C:\\ws" } }) },
      }, {
        ...MOCK_OPTIONS,
        createProc: (procOptions: any): any => {
          const handlers: any = { onUpdate: procOptions.onUpdate };
          return makeFakeAcpProc({
            supportsForkSession: () => true,
            forkSession: async () => { forkCalls += 1; return { sessionId: "acp_btw_forked", models: { currentModelId: "gemini-4-neon" } }; },
            newSession: async () => { newSessionCalls += 1; return { sessionId: "acp_btw_new", models: { currentModelId: "gemini-4-neon" } }; },
            prompt: async () => ({ stopReason: "end_turn" }),
            rebindHandlers: (next: any) => Object.assign(handlers, next),
          });
        },
      }, async (bridge, root) => {
        const b = bridge as unknown as Loose;
        const identity = `btw-lock-${lockKind}`;
        b.resolveAuth = async () => ({ method: "oauth-personal", source: "connection", identity });
        b.recordAuthIdentity(identity);
        const sid = `ses_btw_lock_${lockKind}`;
        const parent = b.getOrCreateSession(sid);
        parent.cwd = root;
        parent.acpSessionId = "acp_btw_parent";
        if (lockKind === "sessionOpLock") parent.sessionOpLock = new Promise<void>(() => {});
        else if (lockKind === "cancelWaitLock") parent.cancelWaitLock = new Promise<void>(() => {});
        const summary = await runBtw(bridge, sid);
        expect(summary.rawFinish).toBe("end_turn");
        expect(forkCalls).toBe(lockKind === "none" ? 1 : 0);
        expect(newSessionCalls).toBe(lockKind === "none" ? 0 : 1);
      });
    }
  });

  test("core: compactSession skips while preparingTurn or startLock is active", async () => {
    for (const guard of ["preparingTurn", "startLock"] as const) {
      const sid = `ses_compact_guard_${guard}`;
      const storage = createReloadTestStorage();
      await storage.set(`opencode-agy-client:session:${sid}`, `acp_${sid}`);
      let spawnCount = 0, promptCount = 0;
      await withTempRegressionBridge(`agy-core-compact-guard-${guard}-`, { storage }, {
        ...MOCK_OPTIONS,
        createProc: () => {
          spawnCount += 1;
          return makeFakeAcpProc({ prompt: async () => { promptCount += 1; return { stopReason: "end_turn" }; } });
        },
      }, async (bridge) => {
        const b = bridge as unknown as Loose;
        const s = b.getOrCreateSession(sid);
        if (guard === "preparingTurn") s.preparingTurn = { cancelled: false };
        else s.startLock = new Promise<void>(() => {});
        const res = await bridge.compactSession(sid);
        expect(res).toEqual({ compacted: false, summary: "" });
        expect(spawnCount).toBe(0);
        expect(promptCount).toBe(0);
      });
    }
  });

  test("core: failed session cancel clears active turn and retries drained batch flush", async () => {
    const syntheticCalls: any[] = [];
    await withTempRegressionBridge("agy-core-cancel-failed-", { session: { get: async () => ({}), synthetic: async (input: any) => { syntheticCalls.push(input); } } }, { ...MOCK_OPTIONS, batchFlushGraceMs: 0 }, async (bridge) => {
      const b = bridge as unknown as Loose;
      const sid = "ses_core_cancel_failed";
      const s = b.getOrCreateSession(sid);
      s.activeTurn = makeTestActiveTurn();
      s.bufferedBackgroundResults = ["background result"];
      const cleared: string[] = [], drained: string[] = [];
      const origClear = b.clearActiveTurn.bind(b);
      b.clearActiveTurn = (sess: any, t: any) => { cleared.push(t?.modelID); return origClear(sess, t); };
      const origNotify = b.notifySubagentRunsDrained.bind(b);
      b.notifySubagentRunsDrained = (id: string) => { drained.push(id); return origNotify(id); };
      await bridge.handleInterrupt(sid, "Session execution failed");
      expect(s.activeTurn).toBeUndefined();
      expect(cleared).toEqual(["gemini-4-neon"]);
      expect(drained).toEqual([sid]);
      expect(s.pendingBatchFlush).toBe(true);
      expect(syntheticCalls.some((call) => call?.sessionID === sid && call?.text === "[opencode-agy-client:batch-flush]")).toBe(true);
    });
  });

  test("core: resolveBinaryDiagnosticSync handles async injected resolvers without unhandled rejections and caches results", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      const message = reason instanceof Error ? reason.message : String(reason ?? "");
      if (message.includes("async diag reject")) unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      await withTempRegressionBridge("agy-core-binary-diag-async-reject-", {}, { ...MOCK_OPTIONS, resolveBinaryDiagnostic: () => Promise.reject(new Error("async diag reject")) }, async (bridge) => {
        const b = bridge as unknown as Loose;
        expect(b.resolveBinaryDiagnosticSync()).toEqual({ path: null, error: null });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(unhandled).toEqual([]);
      });
      const diagnostic = { path: "/async/bin/agy", error: null as string | null };
      let calls = 0;
      await withTempRegressionBridge("agy-core-binary-diag-async-resolve-", {}, {
        ...MOCK_OPTIONS,
        resolveBinaryDiagnostic: () => { calls += 1; return calls === 1 ? Promise.resolve(diagnostic) : new Promise<never>(() => {}); },
      }, async (bridge) => {
        const b = bridge as unknown as Loose;
        expect(b.resolveBinaryDiagnosticSync()).toEqual({ path: null, error: null });
        await Promise.resolve();
        expect(b.resolveBinaryDiagnosticSync()).toEqual(diagnostic);
      });
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
    }
  });

  test("core: classifies mixed 403 auth failure as 401 while plain 403 stays permission_denied", () => {
    const auth = toUpstreamApiCallError(new Error("403 Forbidden: invalid api key"));
    expect(auth.statusCode).toBe(401);
    expect(JSON.stringify(auth.responseBody)).toContain("authentication_error");
    const forbidden = toUpstreamApiCallError(new Error("403 Forbidden"));
    expect(forbidden.statusCode).toBe(403);
    expect(JSON.stringify(forbidden.responseBody)).toContain("permission_denied");
  });

  test("core: filterSettledBackgroundPrompt keeps untouched messages and parts reference-equal without trimming whitespace", () => {
    const textMsg = { role: "user", content: "  keep surrounding whitespace  " };
    const part = { type: "text", text: "  keep part whitespace  " };
    const imagePart = { type: "image", url: "file:///tmp/x.png" };
    const arrayMsg = { role: "user", content: [part, imagePart] };
    const assistantMsg = { role: "assistant", content: [{ type: "text", text: "reply" }, part] };
    const untouched = [assistantMsg, textMsg, arrayMsg];
    const noPrior = filterSettledBackgroundPrompt(untouched, undefined, undefined);
    expect(noPrior.suppressTurn).toBe(false);
    expect(noPrior.prompt).toBe(untouched);
    const withPrior = filterSettledBackgroundPrompt(untouched, undefined, new Map([["ses_other:completed", 1]]));
    expect(withPrior.suppressTurn).toBe(false);
    expect(withPrior.prompt).toHaveLength(3);
    expect(withPrior.prompt[0]).toBe(assistantMsg);
    expect(withPrior.prompt[1]).toBe(textMsg);
    expect(withPrior.prompt[1].content).toBe("  keep surrounding whitespace  ");
    expect(withPrior.prompt[2]).toBe(arrayMsg);
    expect(withPrior.prompt[2].content[0]).toBe(part);
    expect(withPrior.prompt[2].content[1]).toBe(imagePart);
    expect(part.text).toBe("  keep part whitespace  ");
  });
});