import net from "node:net";
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import plugin from "../src/index.js";
import {
  DEFAULT_EFFECTIVE_SETTINGS,
  SETTINGS_MIGRATED_STORAGE_KEY,
  SETTINGS_STORAGE_KEY,
  mergeEffectiveSettings,
  sanitizeStoredOverrides,
} from "../src/settings-store.js";

const TOKEN_ENV = "OPENCODE_AGY_QUOTA_BRIDGE_TOKEN";
const PORT_ENV = "OPENCODE_AGY_QUOTA_BRIDGE_PORT";
const ENV_TOKEN = "v".repeat(32) + "2222";
const STORED_TOKEN = "t".repeat(32) + "0000";
const SECOND_TOKEN = "u".repeat(32) + "1111";
const SIBLING_TOKEN = "s".repeat(32) + "7777";
const EXTERNAL_ENV_TOKEN_MASK = "••••••••2222";
const ENV_PORT = 43777;
const PORT_A = 44101;
const PORT_B = 44102;
const FAKE_MISSING_AGY_BIN = "__nonexistent_agy_binary_for_plugin_settings_lifecycle__";
const ENV_KEYS = [
  TOKEN_ENV,
  PORT_ENV,
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "ANTIGRAVITY_ACP_AUTH_METHOD",
  "AGY_BIN",
];
const INTERNAL_MCP_SERVERS = new Set([
  "code",
  "opencode",
  "opencode-code-mode",
  "opencode-skill",
  "opencode-subagent",
  "opencode-delegate",
  "opencode-worktree",
]);
const REQUIRED_EVENT_TYPES = ["config.updated", "websearch.updated", "mcp.status.changed", "location.shutdown"];
const TEAR_KEY_ORDER = [
  "tui.quotaIndicator",
  "tui.sidebar",
  "tui.commands",
  "gui.quotaPill",
  "gui.commands",
  "updates.autoCheck",
  "codeMode.enabled",
  "codeMode.mcpAllow",
  "codeMode.mcpDeny",
  "codeMode.mcpAllowlistOnly",
  "skills",
  "worktrees",
  "quotaBridge.enabled",
  "quotaBridge.token",
  "quotaBridge.port",
  "authMethod",
  "mcpForward.enabled",
  "mcpForward.allow",
  "mcpForward.deny",
] as const;
const TEAR_REFRESH_KEYS = new Set([
  "codeMode.enabled",
  "codeMode.mcpAllow",
  "codeMode.mcpDeny",
  "codeMode.mcpAllowlistOnly",
  "skills",
  "worktrees",
  "authMethod",
  "mcpForward.enabled",
  "mcpForward.allow",
  "mcpForward.deny",
]);
const TRACKED_KEYS = [
  "tui.commands",
  "gui.quotaPill",
  "updates.autoCheck",
  "codeMode.enabled",
  "skills",
  "worktrees",
  "quotaBridge.enabled",
] as const;
const SETTINGS_DISPOSING_MESSAGE = "Antigravity plugin is shutting down. Try again after reload.";

const valueAtKey = (root: any, key: string): unknown =>
  key.split(".").reduce((obj: any, part) => (obj === undefined || obj === null ? undefined : obj[part]), root);

type UpdateVariant =
  | "uiOnly"
  | "refreshRequired"
  | "quotaBridgeEnable"
  | "quotaBridgePortSet"
  | "quotaBridgePortClear"
  | "quotaBridgeTokenSet"
  | "quotaBridgeTokenClear"
  | "invalidPort"
  | "invalidToken"
  | "invalidAuth"
  | "authMethod"
  | "invalidShape"
  | "invalidCombined";
type ResetVariant = "key" | "section" | "all" | "invalidKey" | "invalidSection";
type EventKind = "config.updated" | "websearch.updated" | "mcp.status.changed" | "location.shutdown";

type Action =
  | { readonly op: "updateSettings"; readonly variant: UpdateVariant; readonly input: any }
  | { readonly op: "resetSettings"; readonly variant: ResetVariant; readonly input: any }
  | { readonly op: "getSettings" }
  | { readonly op: "toggleEnvTokenLock" }
  | { readonly op: "toggleEnvPortLock" }
  | { readonly op: "reapplyMcpTransform" }
  | { readonly op: "reapplyWebsearchTransform" }
  | { readonly op: "emitEvent"; readonly eventType: EventKind }
  | { readonly op: "emitBurst" }
  | { readonly op: "siblingTokenCheck" }
  | { readonly op: "reloadThenShutdown" }
  | { readonly op: "toggleStorageFault" }
  | { readonly op: "startupReadFault"; readonly key: string }
  | { readonly op: "dispose" };

interface Reply {
  readonly op: string;
  readonly variant?: string;
  readonly eventType?: string;
  readonly ok?: boolean;
  readonly errorCode?: string;
  readonly requiresRefresh?: boolean;
  readonly changedKeys?: readonly string[];
  readonly threw?: boolean;
  readonly envTokenLock?: boolean;
  readonly previousEnvTokenLock?: boolean;
  readonly envPortLock?: boolean;
  readonly previousEnvPortLock?: boolean;
  readonly envConsistent?: boolean;
  readonly storageFault?: boolean;
  readonly previousStorageFault?: boolean;
  readonly appliedCount?: number;
  readonly websearchDefault?: boolean;
  readonly processed?: boolean;
  readonly skippedByDispose?: boolean;
  readonly disposed?: boolean;
  readonly cleanupRejected?: boolean;
  readonly cleanupSettled?: boolean;
  readonly quotaBridgeClosedAfterDispose?: boolean;
  readonly effectiveSkills?: boolean;
  readonly tokenSource?: string;
  readonly tokenConfigured?: boolean;
  readonly portSource?: string;
  readonly snapshotConsistent?: boolean;
  readonly causePreserved?: boolean;
  readonly writeCount?: number;
}

interface MutationRecord {
  readonly id: number;
  readonly action: Action;
  readonly input: any;
  readonly storageBefore: string;
  readonly fingerprintBefore: string | undefined;
  readonly emittedSettingsBefore: number;
  result?: any;
  error?: { readonly code: string; readonly message: string } | null;
  thrown?: boolean;
  resolutionOrder?: number;
  resolved: boolean;
  overlapping: boolean;
  recordRef: { overlapping: boolean };
}

interface Snap {
  readonly disposed: boolean;
  readonly disposeCalls: number;
  readonly disposeRejection: boolean;
  readonly transformApplyCounts: { readonly mcp: number; readonly websearch: number; readonly tool: number };
  readonly transformDisposeCounts: { readonly mcp: number; readonly websearch: number; readonly tool: number };
  readonly rpcDisposed: boolean;
  readonly rpcDisposeCalls: number;
  readonly rpcEmitAfterDispose: number;
  readonly subscribeCalls: number;
  readonly subscribedRequiredEvents: boolean;
  readonly eventTypes: readonly string[];
  readonly emittedSettingsChanged: number;
  readonly settingsChangedMismatch: boolean;
  readonly snapshotInconsistency: boolean;
  readonly fifoViolation: boolean;
  readonly lostUpdate: boolean;
  readonly failedMutationMutated: boolean;
  readonly requiresRefreshMismatch: boolean;
  readonly changedKeysOrderViolation: boolean;
  readonly bridgeConfigMismatch: boolean;
  readonly quotaBridgeStatusMismatch: boolean;
  readonly disposeDidNotAwaitQueuedMutations: boolean;
  readonly disposeCleanupRejected: boolean;
  readonly postDisposeMutationRace: boolean;
  readonly quotaBridgeClosedAfterDispose: boolean;
  readonly effective: any;
  readonly overrides: any;
  readonly token: any;
  readonly port: any;
  readonly availableMcpServers: readonly any[];
  readonly bridgeStatus: { readonly codeModeEnabled: boolean; readonly skillsEnabled: boolean; readonly worktreesEnabled: boolean };
  readonly quotaBridgeStatus: "active" | "disabled" | "inactive" | "unknown";
  readonly envTokenLock: boolean;
  readonly envPortLock: boolean;
  readonly generatedTokenTreatedAsExternal: boolean;
  readonly storageFault: boolean;
  readonly startupReadFaults: number;
  readonly websearchDefault: boolean;
  readonly providerActivation: "auto" | "enabled" | "unknown";
  readonly providerReloads: number;
  readonly mutationsPending: boolean;
}

interface App {
  readonly dir: string;
  readonly location: { readonly directory: string; readonly workspaceID: string; readonly project: { readonly id: string } };
  readonly envBackup: Record<string, string | undefined>;
  readonly storageMap: Map<string, any>;
  storageFault: boolean;
  startupReadFaults: number;
  envTokenLock: boolean;
  envPortLock: boolean;
  readonly mcpConfigEntries: ReadonlyArray<readonly [string, any]>;
  readonly mcpLiveList: readonly any[];
  readonly toolList: readonly any[];
  websearchDefault: boolean;
  readonly transformApplyCounts: { mcp: number; websearch: number; tool: number };
  readonly transformDisposeCounts: { mcp: number; websearch: number; tool: number };
  mcpTransform?: (editor: any) => void;
  websearchTransform?: (editor: any) => void;
  toolTransform?: (editor: any) => void;
  registeredHandlers?: Record<string, (input: any, ctx: any) => Promise<any>>;
  rpcDisposed: boolean;
  rpcDisposeCalls: number;
  rpcRegisterCalls: number;
  emittedEvents: Array<{ readonly type: string; readonly payload: any }>;
  rpcEmitAfterDispose: number;
  readonly eventQueue: any[];
  readonly eventWaiters: Array<(result: IteratorResult<any>) => void>;
  eventClosed: boolean;
  eventPreviousYielded: boolean;
  pushedEvents: number;
  processedEvents: number;
  eventTypes: string[];
  subscribeCalls: number;
  cleanup?: () => Promise<void> | void;
  disposed: boolean;
  disposeCalls: number;
  disposePhase: "none" | "started" | "transforms" | "rpc" | "done";
  shutdownRequested: boolean;
  readonly pendingActions: Set<{ overlapping: boolean }>;
  readonly mutationRecords: MutationRecord[];
  providerTransform?: (editor: any) => void;
  providerActivation: "auto" | "enabled" | "unknown";
  providerReloads: number;
  readonly pendingMutationValidation: MutationRecord[];
  mutationSeq: number;
  completionSeq: number;
  initialOverrides?: any;
  snapshot: Snap | null;
  readonly quotaUrls: Set<string>;
  quotaBridgeClosedAfterDispose: boolean;
  readonly flags: {
    settingsChangedMismatch: boolean;
    snapshotInconsistency: boolean;
    fifoViolation: boolean;
    lostUpdate: boolean;
    failedMutationMutated: boolean;
    requiresRefreshMismatch: boolean;
    changedKeysOrderViolation: boolean;
    bridgeConfigMismatch: boolean;
    quotaBridgeStatusMismatch: boolean;
    disposeDidNotAwaitQueuedMutations: boolean;
    disposeCleanupRejected: boolean;
    postDisposeMutationRace: boolean;
    generatedTokenTreatedAsExternal: boolean;
  };
  bridgeStatus: { codeModeEnabled: boolean; skillsEnabled: boolean; worktreesEnabled: boolean };
  quotaBridgeStatus: "active" | "disabled" | "inactive" | "unknown";
}

const rpcContext = {
  error: (name: string, message: string, data: any) => ({ __rpcError: true, name, message, data }),
};

const cloneJson = <T>(value: T): T => (value === undefined ? value : (structuredClone(value) as T));

const canonicalize = (value: unknown): string => {
  if (value === undefined) return '"__undefined__"';
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map((item) => canonicalize(item)).join(",") + "]";
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
  return "{" + keys.map((key) => JSON.stringify(key) + ":" + canonicalize(record[key])).join(",") + "}";
};

const serializeStorage = (app: App): string =>
  JSON.stringify(
    [...app.storageMap.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([key, value]) => [key, cloneJson(value)]),
  );

const settingsFingerprintFrom = (snapshot: {
  readonly effective: any;
  readonly overrides: any;
  readonly token: any;
  readonly port: any;
  readonly availableMcpServers: readonly any[];
  readonly bridgeStatus: { readonly codeModeEnabled: boolean; readonly skillsEnabled: boolean; readonly worktreesEnabled: boolean };
  readonly quotaBridgeStatus: string;
}): string =>
  canonicalize({
    effective: snapshot.effective,
    overrides: snapshot.overrides,
    token: snapshot.token,
    port: snapshot.port,
    availableMcpServers: snapshot.availableMcpServers,
    bridgeStatus: snapshot.bridgeStatus,
    quotaBridgeStatus: snapshot.quotaBridgeStatus,
  });

const snapshotSelfConsistent = (raw: any): boolean => {
  if (!raw || typeof raw !== "object" || raw.__rpcError === true) return false;
  const { effective, overrides, quotaBridgeToken: token, quotaBridgePort: port, availableMcpServers, updatedAt } = raw;
  if (!effective || !overrides || !token || !port || !Array.isArray(availableMcpServers) || typeof updatedAt !== "number") return false;
  const fieldCheck = (section: string, field: string, fallback: unknown): boolean => {
    const sectionOverrides = overrides[section];
    const hasOverride =
      sectionOverrides && typeof sectionOverrides === "object" && !Array.isArray(sectionOverrides) && sectionOverrides[field] !== undefined;
    const expected = hasOverride ? sectionOverrides[field] : fallback;
    return canonicalize(effective?.[section]?.[field]) === canonicalize(expected);
  };
  const scalarCheck = (section: string, fallback: unknown): boolean => {
    const hasOverride = overrides[section] !== undefined;
    const expected = hasOverride ? overrides[section] : fallback;
    return canonicalize(effective?.[section]) === canonicalize(expected);
  };
  const checks = [
    fieldCheck("tui", "quotaIndicator", "auto"),
    fieldCheck("tui", "sidebar", true),
    fieldCheck("tui", "commands", true),
    fieldCheck("gui", "quotaPill", "auto"),
    fieldCheck("gui", "commands", true),
    fieldCheck("updates", "autoCheck", true),
    fieldCheck("codeMode", "enabled", true),
    fieldCheck("codeMode", "mcpAllow", []),
    fieldCheck("codeMode", "mcpDeny", []),
    fieldCheck("codeMode", "mcpAllowlistOnly", false),
    scalarCheck("skills", true),
    scalarCheck("worktrees", true),
    fieldCheck("quotaBridge", "enabled", true),
    effective?.quotaBridge?.port === port.port,
    scalarCheck("authMethod", ""),
    fieldCheck("mcpForward", "enabled", true),
    fieldCheck("mcpForward", "allow", []),
    fieldCheck("mcpForward", "deny", []),
    token.configured === (token.source !== "none"),
    token.readOnly === (token.source === "env"),
    port.readOnly === (port.source === "env"),
    port.source === "default" ? port.port === 0 : Number.isInteger(port.port) && port.port >= 1 && port.port <= 65535,
    port.source !== "env" || port.readOnly === true,
    port.source !== "storage" || port.readOnly === false,
    token.source === "env"
      ? token.configured === true && token.readOnly === true && typeof token.masked === "string"
      : true,
    token.source === "storage"
      ? token.configured === true &&
        token.readOnly === false &&
        typeof token.masked === "string" &&
        overrides?.quotaBridge?.hasTokenOverride === true
      : true,
    token.source === "none"
      ? token.configured === false &&
        token.readOnly === false &&
        token.masked === undefined &&
        overrides?.quotaBridge?.hasTokenOverride !== true
      : true,
  ];
  return checks.every(Boolean);
};

const parseStatusSummary = (app: App, summary: string): { hasBridges: boolean } => {
  const codeModeEnabled = /^Code Mode\s+enabled\b/m.test(summary);
  const codeModeDisabled = /^Code Mode\s+disabled\b/m.test(summary);
  const skillsEnabled = /^Skills\s+enabled\b/m.test(summary);
  const skillsDisabled = /^Skills\s+disabled\b/m.test(summary);
  const worktreesEnabled = /^Worktrees\s+enabled\b/m.test(summary);
  const worktreesDisabled = /^Worktrees\s+disabled\b/m.test(summary);
  const hasBridges = [codeModeEnabled, codeModeDisabled, skillsEnabled, skillsDisabled, worktreesEnabled, worktreesDisabled].some(Boolean);
  if (hasBridges) {
    app.bridgeStatus = { codeModeEnabled, skillsEnabled, worktreesEnabled };
  }
  const match = summary.match(/^Quota bridge\s+(disabled|active|inactive)\b/m);
  if (match) app.quotaBridgeStatus = match[1] as "active" | "disabled" | "inactive";
  const urlMatch = summary.match(/^Quota bridge\s+active\s+(http:\/\/127\.0\.0\.1:\d+\/quota)/m);
  if (urlMatch) app.quotaUrls.add(urlMatch[1]);
  return { hasBridges };
};

const probeLoopbackUrl = (url: string): Promise<boolean> => {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return Promise.resolve(false);
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const finish = (listening: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(listening);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(200, () => finish(false));
  });
};

const probeAllUrlsClosed = async (app: App): Promise<boolean> => {
  for (const url of app.quotaUrls) {
    const listening = await probeLoopbackUrl(url);
    if (listening) return false;
  }
  return true;
};

const nextTick = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

const waitForCondition = async (condition: () => boolean, maxTicks = 200): Promise<boolean> => {
  for (let index = 0; index < maxTicks; index += 1) {
    if (condition()) return true;
    await nextTick();
  }
  return condition();
};

const finishEventStream = (app: App): void => {
  app.eventClosed = true;
  const waiters = app.eventWaiters.splice(0);
  for (const waiter of waiters) waiter({ done: true, value: undefined });
};

const pushEvent = (app: App, event: any): void => {
  if (app.eventClosed) return;
  app.pushedEvents += 1;
  if (app.eventWaiters.length > 0) {
    const waiter = app.eventWaiters.shift()!;
    app.eventPreviousYielded = true;
    waiter({ done: false, value: event });
    return;
  }
  app.eventQueue.push(event);
};

const subscribeEvents = (app: App, args: any): any => {
  app.subscribeCalls += 1;
  app.eventTypes = Array.isArray(args?.types) ? args.types.map((type: unknown) => String(type)) : [];
  const signal: AbortSignal | undefined = args?.signal;
  if (signal) {
    if (signal.aborted) finishEventStream(app);
    else signal.addEventListener("abort", () => finishEventStream(app), { once: true });
  }
  const iterator = {
    async next(): Promise<IteratorResult<any>> {
      if (app.eventPreviousYielded) {
        app.eventPreviousYielded = false;
        app.processedEvents += 1;
      }
      if (app.eventClosed) return { done: true, value: undefined };
      if (app.eventQueue.length > 0) {
        app.eventPreviousYielded = true;
        return { done: false, value: app.eventQueue.shift() };
      }
      return await new Promise<IteratorResult<any>>((resolve) => {
        app.eventWaiters.push((result) => resolve(result));
      });
    },
    async return(): Promise<IteratorResult<any>> {
      finishEventStream(app);
      return { done: true, value: undefined };
    },
  };
  return {
    [Symbol.asyncIterator]() {
      return iterator;
    },
  };
};

const restoreEnv = (app: App): void => {
  for (const key of ENV_KEYS) {
    const value = app.envBackup[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
};

const validateMutations = (app: App, currentEffective: any): void => {
  const records = app.mutationRecords;
  const resolvedRecords = records.filter((record) => record.resolved);
  if (resolvedRecords.length !== records.length) {
    app.flags.fifoViolation = true;
  }
  const orderByResolution = resolvedRecords
    .slice()
    .sort((a, b) => (a.resolutionOrder ?? 0) - (b.resolutionOrder ?? 0))
    .map((record) => record.id);
  const expectedResolutionOrder = resolvedRecords.map((record) => record.id);
  if (canonicalize(orderByResolution) !== canonicalize(expectedResolutionOrder)) {
    app.flags.fifoViolation = true;
  }

  const successfulResults: any[] = [];
  const successfulChangedKeys: Array<readonly string[]> = [];
  const lastObservedByKey: Record<string, unknown> = {};
  let lastSuccessfulAction: Action | undefined;
  for (const record of records) {
    if (!record.resolved) continue;
    if (record.thrown) continue;
    if (record.error) continue;
    const result = record.result;
    if (!result || typeof result !== "object") {
      app.flags.changedKeysOrderViolation = true;
      continue;
    }
    const changedKeys: unknown = result.changedKeys;
    if (!Array.isArray(changedKeys)) {
      app.flags.changedKeysOrderViolation = true;
      app.flags.requiresRefreshMismatch = true;
    } else {
      let lastIndex = -1;
      let tokenCount = 0;
      for (const key of changedKeys) {
        const index = (TEAR_KEY_ORDER as readonly string[]).indexOf(String(key));
        if (index < 0 || index <= lastIndex) app.flags.changedKeysOrderViolation = true;
        if (key === "quotaBridge.token") tokenCount += 1;
        lastIndex = Math.max(lastIndex, index);
      }
      if (tokenCount > 1) app.flags.changedKeysOrderViolation = true;
      const expectedRefresh = changedKeys.some((key) => TEAR_REFRESH_KEYS.has(String(key)));
      if (result.requiresRefresh !== expectedRefresh) app.flags.requiresRefreshMismatch = true;
    }
    successfulResults.push(result);
    successfulChangedKeys.push(Array.isArray(changedKeys) ? changedKeys.map((key) => String(key)) : []);
    lastSuccessfulAction = record.action;
    if (!snapshotSelfConsistent(result)) app.flags.snapshotInconsistency = true;
    const serializedResult = JSON.stringify(result);
    if (
      serializedResult.includes(STORED_TOKEN) ||
      serializedResult.includes(ENV_TOKEN) ||
      serializedResult.includes(SECOND_TOKEN)
    ) {
      app.flags.snapshotInconsistency = true;
    }
    if (result.effective && typeof result.effective === "object") {
      for (const key of TRACKED_KEYS) {
        const value = valueAtKey(result.effective, key);
        if (value !== undefined) lastObservedByKey[key] = value;
      }
    }
  }
  // settings_changed payloads must form an ordered subsequence of the accepted
  // mutation snapshots, and every accepted mutation that reported changed keys
  // must have emitted exactly one matching payload.
  const actualEvents = app.emittedEvents.filter((event) => event.type === "settings_changed").map((event) => event.payload);
  const matchedEventIndexes = new Set<number>();
  let cursor = 0;
  for (const payload of actualEvents) {
    const serializedPayload = JSON.stringify(payload);
    if (
      serializedPayload.includes(STORED_TOKEN) ||
      serializedPayload.includes(ENV_TOKEN) ||
      serializedPayload.includes(SECOND_TOKEN)
    ) {
      app.flags.snapshotInconsistency = true;
    }
    let found = -1;
    for (let index = cursor; index < successfulResults.length; index += 1) {
      if (canonicalize(successfulResults[index]) === canonicalize(payload)) {
        found = index;
        break;
      }
    }
    if (found < 0) {
      app.flags.settingsChangedMismatch = true;
    } else {
      matchedEventIndexes.add(found);
      cursor = found + 1;
    }
  }
  for (let index = 0; index < successfulResults.length; index += 1) {
    if ((successfulChangedKeys[index]?.length ?? 0) > 0 && !matchedEventIndexes.has(index)) {
      app.flags.settingsChangedMismatch = true;
    }
  }
  // No-lost-update invariant over production-observed snapshots only: the final
  // effective value of each tracked key must equal the value reported by the
  // last accepted mutation snapshot for that key.
  if (currentEffective) {
    const hasB14ShutdownDisposingError =
      app.disposed &&
      resolvedRecords.some(
        (record) =>
          record.error?.code === "storage_failed" && record.error?.message === SETTINGS_DISPOSING_MESSAGE,
      );
    const persistedEffective = hasB14ShutdownDisposingError
      ? mergeEffectiveSettings(
          sanitizeStoredOverrides(app.storageMap.get(SETTINGS_STORAGE_KEY)),
          app.envPortLock ? ENV_PORT : undefined,
        )
      : undefined;
    for (const key of TRACKED_KEYS) {
      if (!(key in lastObservedByKey)) continue;
      const current = canonicalize(valueAtKey(currentEffective, key));
      const matchesLastObserved = current === canonicalize(lastObservedByKey[key]);
      const matchesPersisted =
        persistedEffective !== undefined && current === canonicalize(valueAtKey(persistedEffective, key));
      if (!matchesLastObserved && !matchesPersisted) {
        app.flags.lostUpdate = true;
      }
    }
    if (lastSuccessfulAction?.op === "resetSettings" && lastSuccessfulAction.variant === "all") {
      for (const key of TRACKED_KEYS) {
        const current = canonicalize(valueAtKey(currentEffective, key));
        const matchesDefault = current === canonicalize(valueAtKey(DEFAULT_EFFECTIVE_SETTINGS, key));
        const matchesPersisted =
          persistedEffective !== undefined && current === canonicalize(valueAtKey(persistedEffective, key));
        if (!matchesDefault && !matchesPersisted) {
          app.flags.lostUpdate = true;
        }
      }
    }
  }
};

const validatePendingFailedRecords = (app: App, currentRaw: any): void => {
  if (app.pendingMutationValidation.length === 0) return;
  const storageNow = serializeStorage(app);
  const emittedNow = app.emittedEvents.filter((event) => event.type === "settings_changed").length;
  for (const record of app.pendingMutationValidation.splice(0)) {
    if (!record.error || record.overlapping) continue;
    if (record.storageBefore !== storageNow) app.flags.failedMutationMutated = true;
    if (record.emittedSettingsBefore !== emittedNow) app.flags.failedMutationMutated = true;
    if (record.fingerprintBefore !== undefined && currentRaw) {
      const currentSnapshotLike = {
        effective: currentRaw.effective,
        overrides: currentRaw.overrides,
        token: currentRaw.quotaBridgeToken,
        port: currentRaw.quotaBridgePort,
        availableMcpServers: currentRaw.availableMcpServers,
        bridgeStatus: app.bridgeStatus,
        quotaBridgeStatus: app.quotaBridgeStatus,
      };
      if (settingsFingerprintFrom(currentSnapshotLike) !== record.fingerprintBefore) {
        app.flags.failedMutationMutated = true;
      }
    }
  }
};

const buildSnapshot = (app: App, raw: any, statusParsed: boolean): Snap => {
  const effective = raw?.effective ? cloneJson(raw.effective) : null;
  const overrides = raw?.overrides ? cloneJson(raw.overrides) : null;
  const token = raw?.quotaBridgeToken ? cloneJson(raw.quotaBridgeToken) : null;
  const port = raw?.quotaBridgePort ? cloneJson(raw.quotaBridgePort) : null;
  const availableMcpServers = raw?.availableMcpServers ? cloneJson(raw.availableMcpServers) : [];
  if (raw && (statusParsed || app.snapshot)) {
    if (effective) {
      const mismatch =
        app.bridgeStatus.codeModeEnabled !== Boolean(effective.codeMode?.enabled) ||
        app.bridgeStatus.skillsEnabled !== Boolean(effective.skills) ||
        app.bridgeStatus.worktreesEnabled !== Boolean(effective.worktrees);
      if (mismatch && statusParsed && !app.disposed) app.flags.bridgeConfigMismatch = true;
      const quotaDisabledMismatch = (app.quotaBridgeStatus === "disabled") === Boolean(effective.quotaBridge?.enabled);
      if (quotaDisabledMismatch && app.quotaBridgeStatus !== "unknown" && !app.disposed) app.flags.quotaBridgeStatusMismatch = true;
    }
  }
  return {
    disposed: app.disposed,
    disposeCalls: app.disposeCalls,
    disposeRejection: app.flags.disposeCleanupRejected,
    transformApplyCounts: { ...app.transformApplyCounts },
    transformDisposeCounts: { ...app.transformDisposeCounts },
    rpcDisposed: app.rpcDisposed,
    rpcDisposeCalls: app.rpcDisposeCalls,
    rpcEmitAfterDispose: app.rpcEmitAfterDispose,
    subscribeCalls: app.subscribeCalls,
    subscribedRequiredEvents: app.subscribeCalls >= 1 && REQUIRED_EVENT_TYPES.every((type) => app.eventTypes.includes(type)),
    eventTypes: [...app.eventTypes],
    emittedSettingsChanged: app.emittedEvents.filter((event) => event.type === "settings_changed").length,
    settingsChangedMismatch: app.flags.settingsChangedMismatch,
    snapshotInconsistency: app.flags.snapshotInconsistency,
    fifoViolation: app.flags.fifoViolation,
    lostUpdate: app.flags.lostUpdate,
    failedMutationMutated: app.flags.failedMutationMutated,
    requiresRefreshMismatch: app.flags.requiresRefreshMismatch,
    changedKeysOrderViolation: app.flags.changedKeysOrderViolation,
    bridgeConfigMismatch: app.flags.bridgeConfigMismatch,
    quotaBridgeStatusMismatch: app.flags.quotaBridgeStatusMismatch,
    disposeDidNotAwaitQueuedMutations: app.flags.disposeDidNotAwaitQueuedMutations,
    disposeCleanupRejected: app.flags.disposeCleanupRejected,
    postDisposeMutationRace: app.flags.postDisposeMutationRace,
    quotaBridgeClosedAfterDispose: app.quotaBridgeClosedAfterDispose,
    effective,
    overrides,
    token,
    port,
    availableMcpServers,
    bridgeStatus: { ...app.bridgeStatus },
    quotaBridgeStatus: app.quotaBridgeStatus,
    envTokenLock: app.envTokenLock,
    envPortLock: app.envPortLock,
    generatedTokenTreatedAsExternal: app.flags.generatedTokenTreatedAsExternal,
    storageFault: app.storageFault,
    startupReadFaults: app.startupReadFaults,
    websearchDefault: app.websearchDefault,
    providerActivation: app.providerActivation,
    providerReloads: app.providerReloads,
    mutationsPending: app.pendingActions.size > 0 || app.mutationRecords.some((record) => !record.resolved),
  };
};

const refreshState = async (app: App): Promise<void> => {
  let raw: any = null;
  const handlers = app.registeredHandlers;
  if (handlers?.getSettings) {
    try {
      const candidate = await handlers.getSettings({}, rpcContext);
      if (candidate && candidate.__rpcError !== true) raw = candidate;
    } catch {
      raw = null;
    }
  }
  if (raw && !snapshotSelfConsistent(raw)) app.flags.snapshotInconsistency = true;
  let statusParsed = false;
  if (handlers?.status) {
    try {
      const status = await handlers.status({ verbose: true }, rpcContext);
      if (status && typeof status.summary === "string") {
        const parsed = parseStatusSummary(app, status.summary);
        statusParsed = parsed.hasBridges;
        if (!parsed.hasBridges && !app.disposed) app.flags.bridgeConfigMismatch = true;
      }
    } catch {
      statusParsed = false;
    }
  }
  if (!statusParsed && app.quotaBridgeStatus !== "unknown") {
    // Keep the last parsed bridge summary when status is temporarily unavailable.
  }
  if (!raw && app.snapshot) {
    raw = {
      effective: app.snapshot.effective,
      overrides: app.snapshot.overrides,
      quotaBridgeToken: app.snapshot.token,
      quotaBridgePort: app.snapshot.port,
      availableMcpServers: app.snapshot.availableMcpServers,
    };
  }
  validatePendingFailedRecords(app, raw);
  validateMutations(app, raw?.effective ?? app.snapshot?.effective);
  if (raw) {
    if (app.disposed) {
      app.quotaBridgeClosedAfterDispose = await probeAllUrlsClosed(app);
    } else {
      app.quotaBridgeClosedAfterDispose = false;
    }
  }
  app.snapshot = buildSnapshot(app, raw, statusParsed);
};

const invokeGetSettings = async (app: App): Promise<{ raw: any; reply: Reply }> => {
  const handler = app.registeredHandlers?.getSettings;
  if (!handler) return { raw: null, reply: { op: "getSettings", threw: true, ok: false } };
  try {
    const raw = await handler({}, rpcContext);
    if (!raw || raw.__rpcError === true) return { raw: null, reply: { op: "getSettings", threw: true, ok: false } };
    if (raw.quotaBridgeToken?.source === "env" && raw.quotaBridgeToken?.masked !== EXTERNAL_ENV_TOKEN_MASK) {
      app.flags.generatedTokenTreatedAsExternal = true;
    }
    const consistent = snapshotSelfConsistent(raw);
    if (!consistent) app.flags.snapshotInconsistency = true;
    return {
      raw,
      reply: {
        op: "getSettings",
        ok: true,
        threw: false,
        effectiveSkills: raw.effective?.skills,
        tokenSource: raw.quotaBridgeToken?.source,
        tokenConfigured: raw.quotaBridgeToken?.configured,
        envTokenLock: raw.quotaBridgeToken?.source === "env",
        portSource: raw.quotaBridgePort?.source,
        snapshotConsistent: consistent,
      },
    };
  } catch {
    return { raw: null, reply: { op: "getSettings", threw: true, ok: false } };
  }
};

const runMutation = async (
  app: App,
  action: Action,
  recordRef: { overlapping: boolean },
  invoke: () => Promise<any>,
): Promise<{ reply: Reply; record: MutationRecord }> => {
  if (app.disposePhase !== "none" || app.disposed || app.shutdownRequested) {
    app.flags.postDisposeMutationRace = true;
  }
  const record: MutationRecord = {
    id: app.mutationSeq,
    action,
    input: action.op === "updateSettings" || action.op === "resetSettings" ? cloneJson(action.input) : undefined,
    storageBefore: serializeStorage(app),
    fingerprintBefore: app.snapshot ? settingsFingerprintFrom(app.snapshot) : undefined,
    emittedSettingsBefore: app.emittedEvents.filter((event) => event.type === "settings_changed").length,
    resolved: false,
    overlapping: false,
    recordRef,
  };
  app.mutationSeq += 1;
  app.mutationRecords.push(record);
  let rawPromise: Promise<any>;
  try {
    const result = invoke();
    rawPromise = Promise.resolve(result);
  } catch (error) {
    record.thrown = true;
    record.error = { code: "threw", message: error instanceof Error ? error.message : String(error) };
    record.resolved = true;
    record.resolutionOrder = app.completionSeq;
    app.completionSeq += 1;
    app.pendingMutationValidation.push(record);
    return {
      reply: {
        op: action.op,
        variant: (action as any).variant,
        ok: false,
        errorCode: "threw",
        threw: true,
        envTokenLock: app.envTokenLock,
        envPortLock: app.envPortLock,
      },
      record,
    };
  }
  const settledPromise = rawPromise.then(
    (result) => {
      if (result && result.__rpcError === true) {
        record.error = {
          code: String(result.data?.code ?? result.name ?? "settings_error"),
          message: typeof result.message === "string" ? result.message : "rpc error",
        };
      } else {
        record.result = result;
      }
      record.resolved = true;
      record.resolutionOrder = app.completionSeq;
      app.completionSeq += 1;
      return result;
    },
    (error) => {
      record.thrown = true;
      record.error = { code: "threw", message: error instanceof Error ? error.message : String(error) };
      record.resolved = true;
      record.resolutionOrder = app.completionSeq;
      app.completionSeq += 1;
      return undefined;
    },
  );
  const result = await settledPromise;
  record.overlapping = recordRef.overlapping || app.pendingActions.size > 1;
  if (record.error || record.thrown) {
    app.pendingMutationValidation.push(record);
    return {
      reply: {
        op: action.op,
        variant: (action as any).variant,
        ok: false,
        errorCode: record.error?.code ?? "threw",
        threw: record.thrown === true,
        requiresRefresh: false,
        changedKeys: [],
        envTokenLock: app.envTokenLock,
        envPortLock: app.envPortLock,
      },
      record,
    };
  }
  return {
    reply: {
      op: action.op,
      variant: (action as any).variant,
      ok: true,
      threw: false,
      requiresRefresh: Boolean(result?.requiresRefresh),
      changedKeys: Array.isArray(result?.changedKeys) ? [...result.changedKeys] : [],
      envTokenLock: app.envTokenLock,
      envPortLock: app.envPortLock,
    },
    record,
  };
};

const withPendingAction = async <T>(app: App, run: (ref: { overlapping: boolean }) => Promise<T>): Promise<T> => {
  const ref = { overlapping: false };
  app.pendingActions.add(ref);
  if (app.pendingActions.size > 1) {
    for (const pending of app.pendingActions) pending.overlapping = true;
  }
  try {
    return await run(ref);
  } finally {
    if (app.pendingActions.size > 1) ref.overlapping = true;
    app.pendingActions.delete(ref);
  }
};

const pluginHost = host<App, Action, Reply, Snap>({
  async open(ctx) {
    const envBackup: Record<string, string | undefined> = {};
    for (const key of ENV_KEYS) envBackup[key] = process.env[key];
    for (const key of [TOKEN_ENV, PORT_ENV, "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "ANTIGRAVITY_ACP_AUTH_METHOD"]) {
      delete process.env[key];
    }
    process.env.AGY_BIN = FAKE_MISSING_AGY_BIN;
    const dir = ctx.dataDir;
    const location = {
      directory: dir,
      workspaceID: "ws-tear-plugin-settings-lifecycle",
      project: { id: "proj-tear-plugin-settings-lifecycle" },
    };
    const storageMap = new Map<string, any>([
      [SETTINGS_STORAGE_KEY, { quotaBridge: { token: STORED_TOKEN } }],
    ]);
    const app: App = {
      dir,
      location,
      envBackup,
      storageMap,
      storageFault: false,
      startupReadFaults: 0,
      envTokenLock: false,
      envPortLock: false,
      mcpConfigEntries: [
        ["CODE", { type: "local", command: ["__never_spawned__", "code.js"] }],
        ["filesystem", { type: "local", command: ["__never_spawned__", "fs.js"] }],
        ["remote-api", { type: "remote", url: "https://example.com/mcp" }],
        ["disabled-srv", { type: "local", command: ["__never_spawned__", "off.js"], disabled: true }],
        ["OpenCode-Skill", { type: "local", command: ["__never_spawned__", "skill.js"] }],
      ],
      mcpLiveList: [
        { name: "filesystem", status: { status: "connected" } },
        { name: "remote-api", status: { status: "failed" } },
        { name: "live-only", status: { status: "pending" } },
        { name: "CODE", status: { status: "connected" } },
      ],
      toolList: [{ id: "todowrite", name: "todowrite" }],
      websearchDefault: true,
      transformApplyCounts: { mcp: 0, websearch: 0, tool: 0 },
      transformDisposeCounts: { mcp: 0, websearch: 0, tool: 0 },
      rpcDisposed: false,
      rpcDisposeCalls: 0,
      rpcRegisterCalls: 0,
      emittedEvents: [],
      rpcEmitAfterDispose: 0,
      eventQueue: [],
      eventWaiters: [],
      eventClosed: false,
      eventPreviousYielded: false,
      pushedEvents: 0,
      processedEvents: 0,
      eventTypes: [],
      subscribeCalls: 0,
      disposed: false,
      disposeCalls: 0,
      disposePhase: "none",
      shutdownRequested: false,
      pendingActions: new Set(),
      mutationRecords: [],
      providerActivation: "unknown",
      providerReloads: 0,
      pendingMutationValidation: [],
      mutationSeq: 0,
      completionSeq: 0,
      snapshot: null,
      quotaUrls: new Set(),
      quotaBridgeClosedAfterDispose: false,
      flags: {
        settingsChangedMismatch: false,
        snapshotInconsistency: false,
        fifoViolation: false,
        lostUpdate: false,
        failedMutationMutated: false,
        requiresRefreshMismatch: false,
        changedKeysOrderViolation: false,
        bridgeConfigMismatch: false,
        quotaBridgeStatusMismatch: false,
        disposeDidNotAwaitQueuedMutations: false,
        disposeCleanupRejected: false,
        postDisposeMutationRace: false,
        generatedTokenTreatedAsExternal: false,
      },
      bridgeStatus: { codeModeEnabled: true, skillsEnabled: true, worktreesEnabled: true },
      quotaBridgeStatus: "unknown",
    };

    const applyProviderTransform = () => {
      const fn = app.providerTransform;
      if (!fn) return;
      const entries = new Map<string, any>();
      fn({
        get: (id: string) => entries.get(id),
        remove: (id: string) => {
          entries.delete(id);
        },
        add: (entry: any) => {
          const id = entry?.info?.id;
          if (typeof id === "string") entries.set(id, entry);
        },
      });
      const entry = entries.get("agy-client");
      const activation = entry?.info?.activation;
      if (activation === "enabled" || activation === "auto") app.providerActivation = activation;
    };

    const makeDisposer = (kind: "mcp" | "websearch" | "tool") => ({
      dispose: async () => {
        app.transformDisposeCounts[kind] += 1;
        if (app.disposePhase === "none" || app.disposePhase === "started") app.disposePhase = "transforms";
      },
    });

    const fakeCtx: any = {
      location,
      options: {},
      storage: {
        get: async (key: string) => {
          const value = app.storageMap.get(key);
          return value === undefined ? undefined : cloneJson(value);
        },
        set: async (key: string, value: any) => {
          if (app.storageFault) throw new Error("injected storage write fault");
          app.storageMap.set(key, cloneJson(value));
        },
        remove: async (key: string) => {
          if (app.storageFault) throw new Error("injected storage write fault");
          app.storageMap.delete(key);
        },
      },
      mcp: {
        transform: async (fn: (editor: any) => void) => {
          app.mcpTransform = fn;
          app.transformApplyCounts.mcp += 1;
          fn({ list: () => app.mcpConfigEntries });
          return makeDisposer("mcp");
        },
        list: async () => ({ data: cloneJson(app.mcpLiveList) }),
      },
      websearch: {
        transform: async (fn: (editor: any) => void) => {
          app.websearchTransform = fn;
          app.transformApplyCounts.websearch += 1;
          fn({ default: { get: () => app.websearchDefault } });
          return makeDisposer("websearch");
        },
      },
      tool: {
        transform: async (fn: (editor: any) => void) => {
          app.toolTransform = fn;
          app.transformApplyCounts.tool += 1;
          fn({ list: () => app.toolList });
          return makeDisposer("tool");
        },
        list: async () => cloneJson(app.toolList),
        hook: async () => ({ dispose: async () => {} }),
      },
      integration: {
        transform: async (fn: (editor: any) => void) => {
          fn({
            update: (_id: string, edit: (value: any) => void) => edit({}),
            method: { update: () => {} },
          });
          return { dispose: async () => {} };
        },
        connection: {
          active: async () => undefined,
          resolve: async () => undefined,
          status: async () => {},
        },
        connect: { external: async () => undefined },
      },
      provider: {
        transform: async (fn: (editor: any) => void) => {
          app.providerTransform = fn;
          applyProviderTransform();
          return { dispose: async () => {} };
        },
        reload: async () => {
          app.providerReloads += 1;
          applyProviderTransform();
        },
      },
      aisdk: {
        hook: async () => ({ dispose: async () => {} }),
      },
      session: {
        hook: async () => ({ dispose: async () => {} }),
        get: async () => undefined,
        move: async () => {},
        synthetic: async () => {},
        prompt: async () => {},
        wait: async () => {},
        form: { cancel: async () => {} },
      },
      permission: {
        assert: async () => {},
        hook: async () => ({ dispose: async () => {} }),
        list: async () => [],
        reply: async () => {},
      },
      command: {
        transform: async (fn: (editor: any) => void) => {
          fn({ get: () => undefined, add: () => {} });
          return { dispose: async () => {} };
        },
      },
      event: {
        subscribe: (args: any) => subscribeEvents(app, args),
      },
      rpc: {
        register: async (_def: any, handlers: any) => {
          app.rpcRegisterCalls += 1;
          app.registeredHandlers = handlers;
          return {
            events: {
              emit: async (type: string, payload: any) => {
                if (app.rpcDisposed) {
                  app.rpcEmitAfterDispose += 1;
                  throw new Error("rpc disposed");
                }
                app.emittedEvents.push({ type, payload: cloneJson(payload) });
              },
            },
            dispose: async () => {
              app.rpcDisposed = true;
              app.rpcDisposeCalls += 1;
              if (app.disposePhase !== "done") app.disposePhase = "rpc";
            },
          };
        },
      },
    };

    let cleanup: unknown;
    try {
      cleanup = await plugin.setup(fakeCtx);
    } catch (error) {
      finishEventStream(app);
      restoreEnv(app);
      throw error;
    }
    app.cleanup = typeof cleanup === "function" ? (cleanup as () => Promise<void> | void) : undefined;
    let initial: any = null;
    try {
      initial = app.registeredHandlers?.getSettings ? await app.registeredHandlers.getSettings({}, rpcContext) : null;
    } catch {
      initial = null;
    }
    if (initial && initial.__rpcError !== true) {
      app.initialOverrides = cloneJson(initial.overrides);
      if (!snapshotSelfConsistent(initial)) app.flags.snapshotInconsistency = true;
    } else {
      app.initialOverrides = {};
    }
    return app;
  },

  async act(app, action) {
    return await withPendingAction(app, async (recordRef) => {
      if (action.op === "updateSettings" || action.op === "resetSettings") {
        const handler = app.registeredHandlers?.[action.op];
        if (!handler) {
          return {
            op: action.op,
            variant: action.variant,
            ok: false,
            errorCode: "not_registered",
            threw: true,
          };
        }
        const { reply } = await runMutation(app, action, recordRef, () => handler(action.input, rpcContext));
        return reply;
      }

      if (action.op === "getSettings") {
        const { reply } = await invokeGetSettings(app);
        return reply;
      }

      if (action.op === "toggleEnvTokenLock") {
        const previous = app.envTokenLock;
        const next = !previous;
        app.envTokenLock = next;
        if (next) process.env[TOKEN_ENV] = ENV_TOKEN;
        else delete process.env[TOKEN_ENV];
        const envConsistent = next ? process.env[TOKEN_ENV] === ENV_TOKEN : process.env[TOKEN_ENV] !== ENV_TOKEN;
        return {
          op: action.op,
          envTokenLock: next,
          previousEnvTokenLock: previous,
          envConsistent,
          threw: false,
        };
      }

      if (action.op === "toggleEnvPortLock") {
        const previous = app.envPortLock;
        const next = !previous;
        app.envPortLock = next;
        if (next) process.env[PORT_ENV] = String(ENV_PORT);
        else delete process.env[PORT_ENV];
        const envConsistent = next ? process.env[PORT_ENV] === String(ENV_PORT) : process.env[PORT_ENV] !== String(ENV_PORT);
        return {
          op: action.op,
          envPortLock: next,
          previousEnvPortLock: previous,
          envConsistent,
          threw: false,
        };
      }

      if (action.op === "reapplyMcpTransform") {
        if (!app.mcpTransform) {
          return { op: action.op, appliedCount: app.transformApplyCounts.mcp, threw: true };
        }
        app.transformApplyCounts.mcp += 1;
        app.mcpTransform({ list: () => app.mcpConfigEntries });
        await Promise.resolve();
        return { op: action.op, appliedCount: app.transformApplyCounts.mcp, threw: false };
      }

      if (action.op === "reapplyWebsearchTransform") {
        if (!app.websearchTransform) {
          return {
            op: action.op,
            appliedCount: app.transformApplyCounts.websearch,
            websearchDefault: app.websearchDefault,
            threw: true,
          };
        }
        app.websearchDefault = !app.websearchDefault;
        app.transformApplyCounts.websearch += 1;
        app.websearchTransform({ default: { get: () => app.websearchDefault } });
        await Promise.resolve();
        return {
          op: action.op,
          appliedCount: app.transformApplyCounts.websearch,
          websearchDefault: app.websearchDefault,
          threw: false,
        };
      }

      if (action.op === "emitEvent") {
        if (action.eventType === "location.shutdown") {
          app.shutdownRequested = true;
          pushEvent(app, {
            type: "location.shutdown",
            location: { directory: app.location.directory, workspaceID: app.location.workspaceID },
          });
          const disposed = await waitForCondition(() => app.rpcDisposed || app.disposed, 400);
          if (disposed) {
            for (let index = 0; index < 60; index += 1) await nextTick();
            const closed = await probeAllUrlsClosed(app);
            app.quotaBridgeClosedAfterDispose = closed;
            app.disposed = true;
            app.disposePhase = "done";
          }
          return {
            op: action.op,
            eventType: action.eventType,
            processed: disposed,
            disposed,
            threw: false,
            quotaBridgeClosedAfterDispose: app.quotaBridgeClosedAfterDispose,
          };
        }
        const target = app.pushedEvents + 1;
        const event =
          action.eventType === "mcp.status.changed"
            ? { type: action.eventType, data: { server: "filesystem" } }
            : { type: action.eventType };
        pushEvent(app, event);
        const processed = await waitForCondition(
          () => app.processedEvents >= target || app.disposed || app.rpcDisposed,
          200,
        );
        return {
          op: action.op,
          eventType: action.eventType,
          processed: processed && app.processedEvents >= target,
          skippedByDispose: app.disposed || app.rpcDisposed,
          disposed: app.disposed,
          threw: false,
        };
      }

      if (action.op === "emitBurst") {
        for (let index = 0; index < 8; index += 1) {
          pushEvent(app, index % 2 === 0
            ? { type: "websearch.updated" }
            : { type: "mcp.status.changed", data: { server: index % 4 === 1 ? "alpha" : "beta" } });
        }
        const target = app.pushedEvents;
        const processed = await waitForCondition(
          () => app.processedEvents >= target || app.disposed || app.rpcDisposed,
          300,
        );
        return {
          op: action.op,
          processed: processed && app.processedEvents >= target,
          skippedByDispose: app.disposed || app.rpcDisposed,
          disposed: app.disposed,
          threw: false,
        };
      }

      if (action.op === "reloadThenShutdown") {
        app.disposeCalls += 1;
        if (app.disposePhase === "none") app.disposePhase = "started";
        const pendingAtStart = app.mutationRecords.filter((record) => !record.resolved).map((record) => record.id);
        if (!app.cleanup) {
          app.flags.disposeCleanupRejected = true;
          return { op: action.op, disposed: false, cleanupRejected: true, cleanupSettled: true, quotaBridgeClosedAfterDispose: false, threw: true };
        }
        let cleanupRejected = false;
        const cleanupPromise = Promise.resolve().then(() => app.cleanup!()).catch(() => {
          cleanupRejected = true;
          app.flags.disposeCleanupRejected = true;
        });
        app.shutdownRequested = true;
        pushEvent(app, {
          type: "location.shutdown",
          location: { directory: app.location.directory, workspaceID: app.location.workspaceID },
        });
        await cleanupPromise;
        const disposed = await waitForCondition(() => app.rpcDisposed || app.disposed, 400);
        if (disposed) {
          for (let index = 0; index < 60; index += 1) await nextTick();
        }
        if (pendingAtStart.some((id) => !app.mutationRecords.find((record) => record.id === id)?.resolved)) {
          app.flags.disposeDidNotAwaitQueuedMutations = true;
        }
        app.disposed = true;
        app.disposePhase = "done";
        app.quotaBridgeClosedAfterDispose = await probeAllUrlsClosed(app);
        return {
          op: action.op,
          disposed: app.disposed,
          cleanupRejected,
          cleanupSettled: true,
          quotaBridgeClosedAfterDispose: app.quotaBridgeClosedAfterDispose,
          threw: false,
        };
      }

      if (action.op === "siblingTokenCheck") {
        const sibStorage = new Map<string, any>();
        let sibHandlers: Record<string, (input: any, ctx: any) => Promise<any>> = {};
        const sibDisposer = () => ({ dispose: async () => {} });
        const sibCtx: any = {
          location: { directory: `${app.dir}-sibling-ws`, workspaceID: "ws-tear-sibling-quota", project: { id: "proj-sibling-quota" } },
          options: {},
          storage: {
            get: async (key: string) => (sibStorage.has(key) ? cloneJson(sibStorage.get(key)) : undefined),
            set: async (key: string, value: any) => { sibStorage.set(key, cloneJson(value)); },
            remove: async (key: string) => { sibStorage.delete(key); },
          },
          mcp: { transform: async () => sibDisposer(), list: async () => ({ data: [] }) },
          websearch: { transform: async () => sibDisposer() },
          tool: { transform: async () => sibDisposer(), list: async () => [], hook: async () => sibDisposer() },
          integration: {
            transform: async () => sibDisposer(),
            connection: { active: async () => undefined, resolve: async () => undefined, status: async () => {} },
            connect: { external: async () => undefined },
          },
          provider: { transform: async () => sibDisposer(), reload: async () => {} },
          aisdk: { hook: async () => sibDisposer() },
          session: { hook: async () => sibDisposer(), get: async () => undefined, move: async () => {}, synthetic: async () => {}, prompt: async () => {}, wait: async () => {}, form: { cancel: async () => {} } },
          permission: { assert: async () => {}, hook: async () => sibDisposer(), list: async () => [], reply: async () => {} },
          command: { transform: async () => sibDisposer() },
          event: {
            subscribe: (opts: any) => ({
              async *[Symbol.asyncIterator]() {
                await new Promise<void>((resolve) => {
                  if (opts?.signal?.aborted) { resolve(); return; }
                  opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
                });
              },
            }),
          },
          rpc: {
            register: async (_def: any, handlers: any) => {
              sibHandlers = handlers;
              return { events: { emit: async () => {} }, dispose: async () => {} };
            },
          },
        };
        let sibCleanup: (() => Promise<void>) | undefined;
        let ok = true;
        try {
          const result = await plugin.setup(sibCtx);
          sibCleanup = typeof result === "function" ? (result as () => Promise<void>) : undefined;
          const sibSnap = await sibHandlers.getSettings({}, rpcContext);
          if (!sibSnap || sibSnap.__rpcError === true || !snapshotSelfConsistent(sibSnap)) ok = false;
          else if (sibSnap.quotaBridgeToken?.source === "env" && sibSnap.quotaBridgeToken?.masked !== EXTERNAL_ENV_TOKEN_MASK) ok = false;
          const sibPatch = await sibHandlers.updateSettings({ quotaBridge: { token: SIBLING_TOKEN } }, rpcContext);
          if (sibPatch?.__rpcError === true) {
            if (sibPatch.data?.code !== "token_env_locked") ok = false;
          } else if (!snapshotSelfConsistent(sibPatch) || (sibPatch.quotaBridgeToken?.source === "env" && sibPatch.quotaBridgeToken?.masked !== EXTERNAL_ENV_TOKEN_MASK)) {
            ok = false;
          }
          await invokeGetSettings(app);
          if (sibCleanup) await sibCleanup();
          sibCleanup = undefined;
        } catch {
          ok = false;
        } finally {
          if (sibCleanup) await sibCleanup().catch(() => {});
        }
        if (!ok) app.flags.generatedTokenTreatedAsExternal = true;
        return { op: action.op, ok, threw: false };
      }

      if (action.op === "toggleStorageFault") {
        const previous = app.storageFault;
        app.storageFault = !previous;
        return {
          op: action.op,
          storageFault: app.storageFault,
          previousStorageFault: previous,
          threw: false,
        };
      }

      if (action.op === "startupReadFault") {
        const cause = new Error("injected storage read fault");
        let writeCount = 0;
        let causePreserved = false;
        // setup must reject on the read, so no other host surface is needed; legacy options tempt an import.
        const faultCtx: any = {
          location: app.location,
          options: { skills: false },
          storage: {
            get: async (key: string) => {
              if (key === action.key) throw cause;
              return cloneJson(app.storageMap.get(key));
            },
            set: async () => { writeCount += 1; },
            remove: async () => { writeCount += 1; },
          },
        };
        try {
          await plugin.setup(faultCtx);
        } catch (error) {
          causePreserved = error instanceof Error && error.cause === cause;
        }
        app.startupReadFaults += 1;
        return { op: action.op, causePreserved, writeCount, threw: false };
      }

      if (action.op === "dispose") {
        app.disposeCalls += 1;
        if (app.disposePhase === "none") app.disposePhase = "started";
        const pendingAtStart = app.mutationRecords.filter((record) => !record.resolved).map((record) => record.id);
        if (!app.cleanup) {
          app.flags.disposeCleanupRejected = true;
          return {
            op: action.op,
            disposed: false,
            cleanupRejected: true,
            cleanupSettled: true,
            quotaBridgeClosedAfterDispose: false,
            threw: true,
          };
        }
        let cleanupRejected = false;
        try {
          await app.cleanup();
        } catch {
          cleanupRejected = true;
          app.flags.disposeCleanupRejected = true;
        }
        await Promise.resolve();
        if (pendingAtStart.some((id) => !app.mutationRecords.find((record) => record.id === id)?.resolved)) {
          app.flags.disposeDidNotAwaitQueuedMutations = true;
        }
        if (!cleanupRejected) {
          app.disposed = true;
          app.disposePhase = "done";
          app.quotaBridgeClosedAfterDispose = await probeAllUrlsClosed(app);
        }
        return {
          op: action.op,
          disposed: app.disposed,
          cleanupRejected,
          cleanupSettled: true,
          quotaBridgeClosedAfterDispose: app.quotaBridgeClosedAfterDispose,
          threw: false,
        };
      }

      return { op: (action as any).op ?? "unknown", threw: true };
    });
  },

  observe(app) {
    return app.snapshot!;
  },

  async settle(app) {
    await refreshState(app);
  },

  async close(app) {
    if (app.cleanup) {
      try {
        await app.cleanup();
      } catch {
        // Keep harness teardown quiet even when the test failed on cleanup.
      }
    }
    finishEventStream(app);
    restoreEnv(app);
  },
});

const pickResetKey = (overrides: any): string => {
  const candidates: Array<readonly [string, boolean]> = [
    ["tui.commands", overrides?.tui?.commands !== undefined],
    ["tui.sidebar", overrides?.tui?.sidebar !== undefined],
    ["gui.quotaPill", overrides?.gui?.quotaPill !== undefined],
    ["updates.autoCheck", overrides?.updates?.autoCheck !== undefined],
    ["codeMode.enabled", overrides?.codeMode?.enabled !== undefined],
    ["skills", overrides?.skills !== undefined],
    ["worktrees", overrides?.worktrees !== undefined],
    ["quotaBridge.token", overrides?.quotaBridge?.hasTokenOverride === true],
    ["quotaBridge.enabled", overrides?.quotaBridge?.enabled !== undefined],
    ["quotaBridge.port", overrides?.quotaBridge?.port !== undefined],
    ["authMethod", overrides?.authMethod !== undefined],
  ];
  for (const [key, present] of candidates) if (present) return key;
  return "tui.commands";
};

const pickResetSection = (overrides: any): string => {
  for (const section of ["tui", "gui", "updates", "codeMode", "quotaBridge", "skills", "worktrees", "authMethod"]) {
    if (overrides?.[section] !== undefined) return section;
  }
  return "tui";
};

export default test<Action, Record<string, never>, { plugin: typeof pluginHost }>({
  id: "plugin-settings-lifecycle",
  maxSteps: 14,
  concurrency: 2,
  cover: {
    "storage-fault-hit": 5,
    "storage-read-fault-hit": 5,
    "env-lock-hit": 5,
    "disposed-once": 5,
  },
  hosts: { plugin: pluginHost },
  state: () => ({}),
  choices(w): Choice<Action>[] {
    const snap = w.snapshots.plugin;
    if (!snap || snap.disposed) return [];
    const options: Choice<Action>[] = [];
    const add = (action: Action, weight: number) => options.push(choice(action, weight));
    const nextPort = snap.port?.port === PORT_A ? PORT_B : PORT_A;
    const nextToken = snap.token?.masked === "••••••••1111" ? STORED_TOKEN : SECOND_TOKEN;
    add({ op: "updateSettings", variant: "uiOnly", input: {
      tui: { commands: !snap.effective.tui.commands },
      gui: { quotaPill: snap.effective.gui.quotaPill === "auto" ? "always" : snap.effective.gui.quotaPill === "always" ? "off" : "auto" },
      updates: { autoCheck: !snap.effective.updates.autoCheck },
    } }, 8);
    add({ op: "updateSettings", variant: "refreshRequired", input: {
      skills: !snap.effective.skills,
      worktrees: !snap.effective.worktrees,
      codeMode: { enabled: !snap.effective.codeMode.enabled },
    } }, 7);
    add({ op: "updateSettings", variant: "quotaBridgeEnable", input: {
      quotaBridge: { enabled: !snap.effective.quotaBridge.enabled },
    } }, 4);
    add({ op: "updateSettings", variant: "quotaBridgePortSet", input: { quotaBridge: { port: nextPort } } }, 4);
    add({ op: "updateSettings", variant: "quotaBridgePortClear", input: { quotaBridge: { port: null } } }, 3);
    add({ op: "updateSettings", variant: "quotaBridgeTokenSet", input: { quotaBridge: { token: nextToken } } }, 4);
    add({ op: "updateSettings", variant: "quotaBridgeTokenClear", input: { quotaBridge: { token: null } } }, 3);
    add({ op: "updateSettings", variant: "invalidPort", input: { quotaBridge: { port: 70000 } } }, 3);
    add({ op: "updateSettings", variant: "invalidToken", input: { quotaBridge: { token: "short-token" } } }, 3);
    const nextAuthMethod =
      snap.effective.authMethod === "oauth-personal"
        ? "agent-platform"
        : snap.effective.authMethod === "agent-platform"
          ? ""
          : "oauth-personal";
    add({ op: "updateSettings", variant: "authMethod", input: { authMethod: nextAuthMethod } }, 4);
    add({ op: "updateSettings", variant: "invalidAuth", input: { authMethod: "invalid-method" } }, 2);
    add({ op: "updateSettings", variant: "invalidShape", input: { tui: "not-an-object" } }, 2);
    add({ op: "updateSettings", variant: "invalidCombined", input: {
      tui: { commands: !snap.effective.tui.commands },
      quotaBridge: { port: 70000 },
    } }, 3);
    add({ op: "resetSettings", variant: "key", input: { keys: [pickResetKey(snap.overrides)] } }, 4);
    add({ op: "resetSettings", variant: "section", input: { sections: [pickResetSection(snap.overrides)] } }, 4);
    add({ op: "resetSettings", variant: "all", input: {} }, 3);
    add({ op: "resetSettings", variant: "invalidKey", input: { keys: ["tui.doesNotExist"] } }, 2);
    add({ op: "resetSettings", variant: "invalidSection", input: { sections: ["nonexistent"] } }, 2);
    add({ op: "getSettings" }, 3);
    add({ op: "toggleEnvTokenLock" }, 4);
    add({ op: "toggleEnvPortLock" }, 4);
    add({ op: "reapplyMcpTransform" }, 3);
    add({ op: "reapplyWebsearchTransform" }, 3);
    add({ op: "emitEvent", eventType: "config.updated" }, 3);
    add({ op: "emitEvent", eventType: "websearch.updated" }, 3);
    add({ op: "emitEvent", eventType: "mcp.status.changed" }, 3);
    add({ op: "emitEvent", eventType: "location.shutdown" }, w.step >= 10 ? 3 : 1);
    add({ op: "emitBurst" }, 3);
    add({ op: "siblingTokenCheck" }, 2);
    add({ op: "reloadThenShutdown" }, w.step >= 10 ? 3 : 1);
    add({ op: "toggleStorageFault" }, 3);
    add({ op: "startupReadFault", key: SETTINGS_STORAGE_KEY }, 2);
    add({ op: "startupReadFault", key: SETTINGS_MIGRATED_STORAGE_KEY }, 2);
    add({ op: "dispose" }, w.step >= 9 ? 8 : 2);
    return options;
  },
  act(w, action) {
    w.hosts.plugin.send(action);
  },
  reply(_w, sent, reply) {
    const r = reply as Reply;
    const action = sent.action as Action;
    assert(r.op === action.op, "reply-op-matches-action", "reply op " + String(r.op) + " did not match " + action.op);
    assert(r.threw !== true, "action-did-not-throw", action.op + " threw unexpectedly");

    if (action.op === "updateSettings") {
      if (action.variant === "invalidAuth") {
        assert(r.ok === false && r.errorCode === "invalid_auth_method", "invalid-auth-error-code", "expected invalid_auth_method, got " + String(r.errorCode));
      } else if (action.variant === "invalidShape") {
        assert(r.ok === false && r.errorCode === "invalid_input", "invalid-shape-error-code", "expected invalid_input, got " + String(r.errorCode));
      } else if (action.variant === "invalidPort") {
        const expected = r.envPortLock ? "port_env_locked" : "invalid_port";
        assert(r.ok === false && r.errorCode === expected, "invalid-port-error-code", "expected " + expected + " with envPortLock=" + String(r.envPortLock) + ", got " + String(r.errorCode));
      } else if (action.variant === "invalidToken") {
        const expected = r.envTokenLock ? "token_env_locked" : "invalid_token";
        assert(r.ok === false && r.errorCode === expected, "invalid-token-error-code", "expected " + expected + " with envTokenLock=" + String(r.envTokenLock) + ", got " + String(r.errorCode));
      } else if (action.variant === "invalidCombined") {
        const expected = r.envPortLock ? "port_env_locked" : "invalid_port";
        assert(r.ok === false && r.errorCode === expected, "invalid-combined-error-code", "expected " + expected + " with envPortLock=" + String(r.envPortLock) + ", got " + String(r.errorCode));
      } else if (action.variant === "authMethod") {
        if (r.ok) {
          assert(
            Array.isArray(r.changedKeys) &&
              r.changedKeys.every((key) => ["authMethod", "quotaBridge.port", "quotaBridge.token"].includes(key)),
            "auth-method-changed-keys",
            "got " + JSON.stringify(r.changedKeys),
          );
          assert(
            r.requiresRefresh === r.changedKeys!.includes("authMethod"),
            "auth-method-requires-refresh-flag",
            "requiresRefresh mismatch",
          );
        } else {
          assert(r.errorCode === "storage_failed", "auth-method-storage-failure-code", "got " + String(r.errorCode));
        }
      } else if (action.variant === "uiOnly") {
        if (r.ok) {
          assert(r.requiresRefresh === false, "ui-only-requires-refresh-false", "UI-only update must not require refresh");
          assert(
            Array.isArray(r.changedKeys) &&
              r.changedKeys.every((key) => ["tui.commands", "gui.quotaPill", "updates.autoCheck", "quotaBridge.port", "quotaBridge.token"].includes(key)),
            "ui-only-changed-keys",
            "got " + JSON.stringify(r.changedKeys),
          );
        } else {
          assert(r.errorCode === "storage_failed", "ui-only-storage-failure-code", "got " + String(r.errorCode));
        }
      } else if (action.variant === "refreshRequired") {
        if (r.ok) {
          assert(
            Array.isArray(r.changedKeys) &&
              r.changedKeys.every((key) => ["codeMode.enabled", "skills", "worktrees", "quotaBridge.port", "quotaBridge.token"].includes(key)),
            "refresh-changed-keys",
            "got " + JSON.stringify(r.changedKeys),
          );
          assert(
            r.requiresRefresh === r.changedKeys!.some((key) => TEAR_REFRESH_KEYS.has(key)),
            "refresh-requires-refresh-flag",
            "requiresRefresh mismatch",
          );
        } else {
          assert(r.errorCode === "storage_failed", "refresh-storage-failure-code", "got " + String(r.errorCode));
        }
      } else if (action.variant === "quotaBridgeEnable") {
        if (r.ok) {
          assert(r.requiresRefresh === false, "quota-enable-no-refresh", "quota bridge toggle must not require refresh");
          assert(
            Array.isArray(r.changedKeys) &&
              r.changedKeys.every((key) => ["quotaBridge.enabled", "quotaBridge.port", "quotaBridge.token"].includes(key)),
            "quota-enable-changed-keys",
            "got " + JSON.stringify(r.changedKeys),
          );
        } else {
          assert(r.errorCode === "storage_failed", "quota-enable-storage-failure-code", "got " + String(r.errorCode));
        }
      } else if (action.variant === "quotaBridgePortSet" || action.variant === "quotaBridgePortClear") {
        if (r.ok) {
          assert(r.requiresRefresh === false, "quota-port-no-refresh", "quota port update must not require refresh");
          assert(
            Array.isArray(r.changedKeys) && r.changedKeys.every((key) => key === "quotaBridge.port" || key === "quotaBridge.token"),
            "quota-port-changed-keys",
            "got " + JSON.stringify(r.changedKeys),
          );
        } else {
          assert(r.errorCode === "port_env_locked" || r.errorCode === "storage_failed", "quota-port-error-code", "got " + String(r.errorCode));
        }
      } else if (action.variant === "quotaBridgeTokenSet" || action.variant === "quotaBridgeTokenClear") {
        if (r.ok) {
          assert(r.requiresRefresh === false, "quota-token-no-refresh", "quota token update must not require refresh");
          assert(
            Array.isArray(r.changedKeys) && r.changedKeys.every((key) => key === "quotaBridge.token" || key === "quotaBridge.port"),
            "quota-token-changed-keys",
            "got " + JSON.stringify(r.changedKeys),
          );
        } else {
          assert(r.errorCode === "token_env_locked" || r.errorCode === "storage_failed", "quota-token-error-code", "got " + String(r.errorCode));
        }
      }
      return;
    }

    if (action.op === "resetSettings") {
      if (action.variant === "invalidKey" || action.variant === "invalidSection") {
        assert(r.ok === false && r.errorCode === "invalid_input", "reset-invalid-error-code", "got " + String(r.errorCode));
      } else if (r.ok) {
        assert(Array.isArray(r.changedKeys), "reset-changed-keys-array", "changedKeys missing");
        assert(r.requiresRefresh === r.changedKeys!.some((key) => TEAR_REFRESH_KEYS.has(key)), "reset-requires-refresh-flag", "requiresRefresh mismatch");
        assert(r.changedKeys!.every((key) => (TEAR_KEY_ORDER as readonly string[]).includes(key)), "reset-changed-keys-known", "unknown changed key");
      } else {
        assert(r.errorCode === "storage_failed", "reset-storage-failure-code", "got " + String(r.errorCode));
      }
      return;
    }

    if (action.op === "getSettings") {
      assert(r.ok === true, "get-settings-ok", "getSettings failed");
      assert(r.snapshotConsistent === true, "get-settings-snapshot-consistent", "getSettings returned an inconsistent snapshot");
      assert(typeof r.effectiveSkills === "boolean", "get-settings-skills-boolean", "skills missing");
      const expectedTokenSource = r.envTokenLock ? "env" : r.tokenConfigured ? "storage" : "none";
      assert(r.tokenSource === expectedTokenSource, "get-settings-token-source", "expected " + expectedTokenSource + " with envTokenLock=" + String(r.envTokenLock) + " tokenConfigured=" + String(r.tokenConfigured) + ", got " + String(r.tokenSource));
      assert(r.portSource === "env" || r.portSource === "storage" || r.portSource === "default", "get-settings-port-source", "got " + String(r.portSource));
      return;
    }

    if (action.op === "toggleEnvTokenLock") {
      assert(r.previousEnvTokenLock !== r.envTokenLock, "env-token-lock-toggled", "lock did not toggle");
      assert(r.envConsistent === true, "env-token-lock-consistent", "env var state inconsistent with lock");
      return;
    }

    if (action.op === "toggleEnvPortLock") {
      assert(r.previousEnvPortLock !== r.envPortLock, "env-port-lock-toggled", "lock did not toggle");
      assert(r.envConsistent === true, "env-port-lock-consistent", "env var state inconsistent with lock");
      return;
    }

    if (action.op === "reapplyMcpTransform") {
      assert(typeof r.appliedCount === "number" && r.appliedCount >= 2, "mcp-transform-reapplied", "got " + String(r.appliedCount));
      return;
    }

    if (action.op === "reapplyWebsearchTransform") {
      assert(typeof r.appliedCount === "number" && r.appliedCount >= 2, "websearch-transform-reapplied", "got " + String(r.appliedCount));
      assert(typeof r.websearchDefault === "boolean", "websearch-default-boolean", "websearch default missing");
      return;
    }

    if (action.op === "emitEvent") {
      if (action.eventType === "location.shutdown") {
        assert(r.disposed === true, "location-shutdown-disposes", "location.shutdown did not dispose plugin");
        assert(r.quotaBridgeClosedAfterDispose === true, "location-shutdown-closes-quota-bridge", "quota bridge server still listening after shutdown dispose");
      } else if (r.disposed === true || r.skippedByDispose === true) {
        assert(r.skippedByDispose === true, "event-processed-or-disposed", "disposed event was not marked skippedByDispose");
      } else {
        assert(r.processed === true, "event-processed-or-disposed", "event was not processed by plugin loop");
      }
      return;
    }

    if (action.op === "emitBurst") {
      if (r.disposed === true || r.skippedByDispose === true) {
        assert(r.skippedByDispose === true, "burst-event-processed-or-disposed", "disposed burst was not marked skippedByDispose");
      } else {
        assert(r.processed === true, "burst-event-coalesced-and-consumed", "coalesced burst events were not consumed by plugin loop");
      }
      return;
    }

    if (action.op === "siblingTokenCheck") {
      assert(r.ok === true, "sibling-workspace-token-isolated", "sibling workspace treated generated token as external env lock or clobbered env");
      return;
    }

    if (action.op === "reloadThenShutdown") {
      assert(r.cleanupSettled === true, "reload-shutdown-cleanup-settled", "reload-then-shutdown cleanup did not settle");
      assert(r.cleanupRejected === false, "reload-shutdown-cleanup-no-reject", "reload-then-shutdown cleanup rejected");
      assert(r.disposed === true, "reload-shutdown-sets-disposed", "reload-then-shutdown remained undisposed");
      assert(r.quotaBridgeClosedAfterDispose === true, "reload-shutdown-closes-quota-bridge", "quota bridge server still listening after reload-shutdown");
      return;
    }

    if (action.op === "toggleStorageFault") {
      assert(r.previousStorageFault !== r.storageFault, "storage-fault-toggled", "storage fault did not toggle");
      return;
    }

    if (action.op === "startupReadFault") {
      assert(r.causePreserved === true, "startup-read-fault-rejects-with-cause", "setup did not reject with the storage error as cause");
      assert(r.writeCount === 0, "startup-read-fault-writes-nothing", "setup wrote to storage " + String(r.writeCount) + " times after a failed read");
      return;
    }

    if (action.op === "dispose") {
      assert(r.cleanupSettled === true, "dispose-cleanup-settled", "dispose cleanup did not settle");
      assert(r.cleanupRejected === false, "dispose-cleanup-does-not-reject", "cleanup promise rejected");
      assert(r.disposed === true, "dispose-sets-disposed", "disposed remained false");
      assert(r.quotaBridgeClosedAfterDispose === true, "dispose-closes-quota-bridge", "quota bridge server still listening after dispose");
      return;
    }
  },
  check(w) {
    const snap = w.snapshots.plugin;
    w.collect(snap.quotaBridgeStatus, "quota-bridge-status");
    w.collect(snap.providerActivation, "provider-activation");
    if (snap.mutationsPending) w.collect("mutations-pending");
    if (snap.storageFault) w.collect("storage-fault-hit");
    if (snap.startupReadFaults > 0) w.collect("storage-read-fault-hit");
    if (snap.envTokenLock || snap.envPortLock) w.collect("env-lock-hit");
    if (snap.disposed && snap.rpcDisposeCalls === 1 && snap.transformDisposeCounts.mcp === 1 && snap.quotaBridgeClosedAfterDispose) w.collect("disposed-once");
    assert(!snap.generatedTokenTreatedAsExternal, "generated-env-token-never-treated-as-external-lock", "plugin-generated quota token was reported or locked as external env token");
    assert(!snap.settingsChangedMismatch, "settings-changed-matches-snapshot-change", "settings_changed event sequence diverged from snapshot changes");
    assert(!snap.failedMutationMutated, "failed-mutations-leave-storage-and-state-unchanged", "a failed settings mutation changed storage, state, or emitted events");
    assert(!snap.fifoViolation, "mutations-complete-in-fifo-order", "settings mutation completion order violated FIFO ordering");
    assert(!snap.lostUpdate, "concurrent-mutations-lose-no-updates", "effective settings diverged from the last accepted mutation snapshot");
    assert(!snap.requiresRefreshMismatch, "requires-refresh-matches-changed-keys", "requiresRefresh did not match changedKeys");
    assert(!snap.changedKeysOrderViolation, "changed-keys-follow-setting-fields-order", "changedKeys were unordered, duplicated, or unknown");
    assert(!snap.snapshotInconsistency, "settings-snapshot-is-self-consistent", "a settings snapshot mixed inconsistent fields");
    assert(
      !snap.bridgeConfigMismatch,
      "bridge-config-reconciles-with-effective-settings",
      "bridge status " + JSON.stringify(snap.bridgeStatus) + " did not match effective codeMode=" + String(snap.effective?.codeMode?.enabled) + " skills=" + String(snap.effective?.skills) + " worktrees=" + String(snap.effective?.worktrees) + " quotaBridge=" + snap.quotaBridgeStatus,
    );
    assert(!snap.quotaBridgeStatusMismatch, "quota-bridge-status-matches-enabled", "quota bridge status did not match effective enabled flag");
    assert(!snap.disposeDidNotAwaitQueuedMutations, "dispose-awaits-queued-mutations", "dispose resolved before queued mutations completed");
    assert(snap.subscribedRequiredEvents, "event-subscription-covers-plugin-events", "plugin event subscription missed required event types");
    assert(
      snap.transformApplyCounts.mcp >= 1 && snap.transformApplyCounts.websearch >= 1 && snap.transformApplyCounts.tool >= 1,
      "transforms-applied-at-least-once",
      "one or more plugin transforms were never applied",
    );
    assert(!snap.rpcDisposed || snap.rpcDisposeCalls === 1, "rpc-disposed-once", "RPC registration disposed " + snap.rpcDisposeCalls + " times");
    if (snap.disposed) {
      assert(
        snap.transformDisposeCounts.mcp === 1 && snap.transformDisposeCounts.websearch === 1 && snap.transformDisposeCounts.tool === 1,
        "transforms-disposed-exactly-once",
        "transform dispose counts " + JSON.stringify(snap.transformDisposeCounts),
      );
      assert(snap.rpcDisposed, "rpc-disposed-on-dispose", "RPC registration was not disposed");
      assert(snap.rpcEmitAfterDispose === 0, "no-settings-events-after-rpc-dispose", "settings event emitted after RPC dispose");
      assert(snap.quotaBridgeClosedAfterDispose, "quota-bridge-server-closed-after-dispose", "a quota bridge server remained listening after dispose");
      assert(!snap.disposeRejection, "dispose-cleanup-does-not-reject", "dispose cleanup rejected");
    } else {
      assert(
        snap.transformDisposeCounts.mcp === 0 && snap.transformDisposeCounts.websearch === 0 && snap.transformDisposeCounts.tool === 0,
        "transforms-not-disposed-before-dispose",
        "a transform was disposed before dispose",
      );
      assert(!snap.rpcDisposed, "rpc-not-disposed-before-dispose", "RPC was disposed before dispose");
    }
    if (!snap.disposed && !snap.mutationsPending && typeof snap.effective?.authMethod === "string") {
      const authMethod = snap.effective.authMethod;
      const expectedActivation =
        authMethod === "oauth-personal" || authMethod === "agent-platform"
          ? "enabled"
          : "auto";
      assert(
        snap.providerActivation === expectedActivation,
        "provider-activation-matches-auth-method",
        "provider activation " + String(snap.providerActivation) + " did not match authMethod " + JSON.stringify(authMethod) + " (expected " + expectedActivation + ")",
      );
    }
    const serialized = JSON.stringify(snap);
    assert(!serialized.includes(STORED_TOKEN), "no-stored-token-leak-in-snapshot", "stored token leaked into snapshot");
    assert(!serialized.includes(ENV_TOKEN), "no-env-token-leak-in-snapshot", "env token leaked into snapshot");
    assert(!serialized.includes(SECOND_TOKEN), "no-second-token-leak-in-snapshot", "second stored token leaked into snapshot");
    assert(
      snap.availableMcpServers.every((server: any) => !INTERNAL_MCP_SERVERS.has(String(server.name).toLowerCase())),
      "available-mcp-excludes-internal-servers",
      "internal MCP server appeared in availableMcpServers",
    );
  },
});