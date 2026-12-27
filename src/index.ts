import * as Plugin from "@opencode/plugin/promise/plugin";
import type { Integration, Provider } from "@opencode/plugin";
import type { RpcCallContext, RpcRegistration } from "@opencode/plugin/promise/rpc";
import type { AcpDiscoveredModel } from "./acp-client.js";
import { SubagentBroker } from "./subagent-broker.js";
import { abortError, clearAgyQuotaCache, fetchAgyQuotaStructured, formatAgyQuotaBuckets, getLastSeenAgyQuotaAsync, isAbortError, resolveAgyBinaryDiagnosticAsync, scrubSecrets } from "./binary.js";
import { isGeneratedQuotaBridgeToken, isValidQuotaBridgeToken, parseEnvQuotaBridgePort, QUOTA_BRIDGE_PORT_ENV, QUOTA_BRIDGE_TOKEN_ENV, startAgyQuotaBridge, toQuotaV1Payload, type AgyQuotaBridgeHandle } from "./quota-bridge.js";
import { CODE_MODE_PLUGIN_TOOL_TARGET } from "./code-mode-config.js";
import { setBoundedMapEntry } from "./mcp-http.js";
import { ACP_PROVIDER_ID, defaultContextLimitForModel, flagAcpToolErrors, PLUGIN_ID, sanitizeForAcpModel, sanitizeForNonAcpModel, summarizeTitleFromMessages } from "./prompt-guard.js";
import { AgySessionBridge, clearReloadHandoverForLocation, extractOpenCodeDate, extractOpenCodeInstructionsAsync, handoverLocationKey, isTempDirectory, resolveAgentSystem, writeAcpTurnContext } from "./session-bridge.js";
import { extractOpenCodeSkillEntries } from "./skill-bridge.js";
import { AgyRpc, type AgyBlockState, type AgyResetSettingsInput, type AgySettingsSnapshot, type AgyUpdateSettingsInput } from "./rpc.js";
import {
  applyPatchToOverrides, applyResetToOverrides, areStoredOverridesEqual, buildAvailableMcpServers, createSettingsMutationQueue,
  diffEffectiveSettings, hasLegacyPluginOptions, importLegacyPluginOptions, mergeEffectiveSettings, mergeImportedOverrides,
  REFRESH_REQUIRED_SETTING_KEYS, resolveQuotaBridgePortState, resolveQuotaBridgeTokenState, sanitizeStoredOverrides,
  SETTINGS_MIGRATED_STORAGE_KEY, SETTINGS_STORAGE_KEY, toBridgeCodeModeOptions, toBridgeMcpForwardOptions, toPublicOverrides,
  type OverridesMutationResult, type StoredSettingsOverrides,
} from "./settings-store.js";

const AUTH_METHODS = [
  { id: "oauth-personal", type: "external", label: "Google login (personal, Work, or Enterprise)" },
  { type: "key", label: "Gemini API key" },
  { id: "agent-platform", type: "external", label: "Vertex AI / Agent Platform (Application Default Credentials)" },
] as const;

interface CatalogRef { readonly cost?: unknown; readonly family?: string; readonly time?: { readonly released?: unknown }; }
const readCatalogEntry = (models: unknown, key: string): CatalogRef | undefined => {
  if (!models || typeof models !== "object") return undefined;
  const candidate = typeof (models as { get?: unknown }).get === "function" ? (models as { get(k: string): unknown }).get(key)
    : Object.hasOwn(models, key) ? (models as Record<string, unknown>)[key] : undefined;
  return candidate && typeof candidate === "object" ? (candidate as CatalogRef) : undefined;
};
const lookupCatalogModel = (models: unknown, id: string, allowVertexDefault?: boolean) =>
  readCatalogEntry(models, id) ?? (allowVertexDefault && !id.includes("@") ? readCatalogEntry(models, `${id}@default`) : undefined);
const inferFamily = (m: AcpDiscoveredModel, refFamily?: string) =>
  m.family?.trim() || refFamily?.trim() || (/flash/i.test(m.id) ? "gemini-flash" : /haiku/i.test(m.id) ? "claude-haiku" : m.id);

const validRel = (r?: CatalogRef) => {
  const rel = r?.time?.released;
  return typeof rel === "number" && Number.isFinite(rel) && rel > 0 ? rel : undefined;
};

function buildModelEntries(models: readonly AcpDiscoveredModel[], gen: string, opts?: { readonly pricingProviderId?: "google" | "google-vertex"; readonly pricingModels?: unknown; readonly referenceModels?: unknown }): any[] {
  const vertex = opts?.pricingProviderId === "google-vertex";
  return models.map((m) => {
    const context = typeof m.contextLimit === "number" && Number.isFinite(m.contextLimit) && m.contextLimit > 0 ? Math.trunc(m.contextLimit) : defaultContextLimitForModel(m.id);
    const pricingRef = lookupCatalogModel(opts?.pricingModels, m.id, vertex);
    const refRef = !vertex && opts?.referenceModels === opts?.pricingModels ? pricingRef : lookupCatalogModel(opts?.referenceModels, m.id);
    const defaultVariant = m.defaultAcpModelId !== m.id ? m.variants.find((v) => v.acpModelId === m.defaultAcpModelId)?.id : undefined;
    return {
      id: m.id, modelID: m.id, providerID: ACP_PROVIDER_ID, type: "chat", name: m.name, package: "aisdk:agy-client",
      family: inferFamily(m, pricingRef?.family?.trim() || refRef?.family),
      settings: { opencodeAgyClientBridgeGeneration: gen, cache: { warming: false } },
      capabilities: { tools: true, temperature: false, input: ["text", "image", "pdf", "audio", "video"], output: ["text"] },
      variants: m.variants.map((v) => (v.thoughtLevel?.trim() ? { id: v.id, settings: { effort: v.thoughtLevel.trim() } } : { id: v.id })),
      time: { released: validRel(pricingRef) ?? validRel(refRef) ?? 0 },
      cost: Array.isArray(pricingRef?.cost) ? pricingRef.cost : [],
      status: m.deprecated ? "deprecated" : "active",
      enabled: true,
      limit: { context, output: 0 },
      ...(defaultVariant !== undefined ? { experimental: { defaultVariant } } : {}),
    };
  });
}

const extractProviderID = (model: unknown): string | undefined => {
  if (typeof model === "string") { const i = model.trim().indexOf("/"); return i > 0 ? model.trim().slice(0, i).trim() || undefined : undefined; }
  return model && typeof model === "object" && typeof (model as any).providerID === "string" ? (model as any).providerID.trim() || undefined : undefined;
};
const isLocalCommandReportMessage = (msg: any) => msg?.role === "user" && Boolean(msg?.metadata?.[ACP_PROVIDER_ID]?.localStatus);
const stripLocalReports = (input: any): boolean => {
  if (!Array.isArray(input?.messages) || !input.messages.some(isLocalCommandReportMessage)) return false;
  input.messages = input.messages.filter((m: any) => !isLocalCommandReportMessage(m));
  return true;
};
const extractCommandArgs = (input: any): string =>
  typeof input?.prompt?.text === "string" ? input.prompt.text : typeof input?.text === "string" ? input.text : typeof input?.arguments === "string" ? input.arguments : "";
const errStr = (err: unknown) => scrubSecrets(err instanceof Error ? err.message : String(err));

const QUOTA_RPC_SWR_MS = 300_000;
const SUBAGENT_REFRESH_EVENT_TYPES = new Set(["agent.updated", "model.updated", "provider.updated", "config.updated"]);

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx: Plugin.Context) {
    const bridgeGeneration = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const rawOpts: Record<string, any> = (ctx.options ?? {}) as Record<string, any>;
    const readStorage = async (key: string) => ctx.storage.get(key).catch(() => undefined);
    const envQuotaPort = () => parseEnvQuotaBridgePort(process.env[QUOTA_BRIDGE_PORT_ENV]);

    const [rawStoredOverrides, migratedMarker] = await Promise.all([readStorage(SETTINGS_STORAGE_KEY), readStorage(SETTINGS_MIGRATED_STORAGE_KEY)]);
    let storedOverrides: StoredSettingsOverrides = sanitizeStoredOverrides(rawStoredOverrides);
    const legacyPresent = hasLegacyPluginOptions(rawOpts);
    let legacyOptionsNotice: string | undefined;
    const legacyWarnings: string[] = [];
    if (!migratedMarker && legacyPresent) {
      const { imported, warnings } = importLegacyPluginOptions(rawOpts);
      const merged = mergeImportedOverrides(storedOverrides, imported);
      if (Object.keys(merged).length > 0) { storedOverrides = merged; await ctx.storage.set(SETTINGS_STORAGE_KEY, merged as any); }
      await ctx.storage.set(SETTINGS_MIGRATED_STORAGE_KEY, { migratedAt: Date.now(), version: 1 } as any);
      legacyOptionsNotice = "Options from opencode.json(c) were imported into Antigravity Settings. You can remove that options block.";
      legacyWarnings.push(...warnings);
    } else if (legacyPresent) {
      legacyOptionsNotice = "OpenCode no longer reads Antigravity options from opencode.json(c). Use Antigravity Settings and remove that block.";
    }
    let effectiveSettings = mergeEffectiveSettings(storedOverrides, envQuotaPort()), settingsUpdatedAt = Date.now();
    const binaryDiagnosticPromise = resolveAgyBinaryDiagnosticAsync().catch(() => undefined);
    let stopped = false, bridgeReady = false, bridgeRef: AgySessionBridge | undefined, openCodeMcpServers: ReadonlyArray<readonly [string, any]> = [];
    let websearchDisabled = false, todoToolEnabled = false;
    const registrations: Array<{ dispose(): Promise<void> }> = [];
    const trackRegistration = (reg: { dispose(): Promise<void> } | undefined | void) => {
      if (reg && typeof reg.dispose === "function") registrations.push(reg);
    };

    const resolveSessionProviderID = async (sessionID: string): Promise<string | undefined> => {
      const session = await ctx.session.get({ sessionID }).catch(() => undefined);
      const fromSession = extractProviderID(session?.model);
      if (fromSession) return fromSession;
      const agentID = typeof session?.agent === "string" ? session.agent.trim() : "";
      if (agentID) {
        const agent = await ctx.agent.get({ agentID }).catch(() => undefined);
        const fromAgent = extractProviderID(agent?.data?.model);
        if (fromAgent) return fromAgent;
      }
      return extractProviderID((await ctx.model.default({ location: { directory: ctx.location.directory } }).catch(() => undefined))?.data);
    };

    let subagentBroker: SubagentBroker | undefined, subagentWarning: string | undefined;
    try {
      subagentBroker = new SubagentBroker(ctx, ctx.location.directory, {
        resolveSessionProviderID,
        checkAgyModelBlocked: (modelID) => bridgeRef?.getModelBlockReason(modelID),
        getChildAcpSessionID: (sessionID) => bridgeRef?.getAcpSessionId(sessionID),
        getChildAcpSessionIDs: (sessionID) => bridgeRef?.getAcpSessionIds(sessionID),
      });
    }
    catch (err) { subagentWarning = err instanceof Error ? err.message : String(err); }

    let rpcRegistration: RpcRegistration<typeof AgyRpc> | undefined;
    const mapQuotaEntries = (buckets: Parameters<typeof toQuotaV1Payload>[0]) => toQuotaV1Payload(buckets).entries.map((e) => ({ name: e.name, percentRemaining: e.percentRemaining, label: e.label, ...(e.resetTimeIso !== undefined ? { resetTimeIso: e.resetTimeIso } : {}) }));
    const emitQuotaUpdated = (entries: readonly { readonly name: string; readonly percentRemaining: number; readonly label: string; readonly resetTimeIso?: string }[], text: string, updatedAt = Date.now()) =>
      rpcRegistration?.events.emit("quota_updated", {
        count: entries.length, text, updatedAt,
        entries: entries.map((e) => ({ name: e.name, percentRemaining: e.percentRemaining, label: e.label, ...(e.resetTimeIso !== undefined ? { resetTimeIso: e.resetTimeIso } : {}) })),
      }).catch(() => {}) ?? Promise.resolve();

    const bridgeConfig = () => ({
      authMethod: effectiveSettings.authMethod || undefined,
      codeMode: toBridgeCodeModeOptions(effectiveSettings),
      mcpForward: toBridgeMcpForwardOptions(effectiveSettings),
      skills: effectiveSettings.skills,
      worktrees: effectiveSettings.worktrees,
    });
    const bridge = new AgySessionBridge(ctx, ctx.location.directory, {
      ...bridgeConfig(),
      getOpenCodeMcpServers: () => openCodeMcpServers,
      isWebsearchDisabled: () => websearchDisabled,
      isTodoToolEnabled: () => todoToolEnabled,
      subagentBroker, subagentWarning, resolveSessionProviderID,
      onBlockStateChanged: (state: AgyBlockState) => { void rpcRegistration?.events.emit("state_changed", { ...state }).catch(() => {}); },
      fetchQuotaForRecovery: async (input) => {
        const snap = await fetchAgyQuotaStructured({
          authMethod: input.auth?.method ?? (effectiveSettings.authMethod || undefined),
          apiKey: input.auth?.apiKey,
          agyVersion: bridgeRef?.getAgyVersion(),
          timeoutMs: input.timeoutMs,
          forceRefresh: true,
          signal: input.signal,
        });
        const text = snap.text ?? formatAgyQuotaBuckets(snap.buckets);
        const entries = mapQuotaEntries(snap.buckets);
        void emitQuotaUpdated(entries, text).catch(() => {});
        return snap;
      },
    });
    bridgeRef = bridge;
    if (legacyOptionsNotice) bridge.addStartupWarning("config", legacyOptionsNotice);
    for (const w of legacyWarnings) bridge.addStartupWarning("quota bridge", w);

    let quotaBridgeHandle: AgyQuotaBridgeHandle | undefined, appliedQbToken: string | undefined, appliedQbPort: number | undefined;
    const externalEnvQuotaToken = () => {
      const raw = process.env[QUOTA_BRIDGE_TOKEN_ENV];
      return !isValidQuotaBridgeToken(raw) || isGeneratedQuotaBridgeToken(raw) ? undefined : raw;
    };
    const closeQuotaBridge = async () => {
      if (!quotaBridgeHandle) return;
      const prev = quotaBridgeHandle;
      quotaBridgeHandle = appliedQbToken = appliedQbPort = undefined;
      await prev.close().catch(() => {});
    };
    const reconcileQuotaBridge = async (opts?: { readonly recordStartupWarning?: boolean }) => {
      if (!effectiveSettings.quotaBridge.enabled) { await closeQuotaBridge(); bridge.setQuotaBridgeInfo({ enabled: false, active: false }); return; }
      const extTok = externalEnvQuotaToken(), extPort = envQuotaPort();
      const desiredTok = extTok ? undefined : resolveQuotaBridgeTokenState(storedOverrides, extTok).effectiveToken;
      const portVal = resolveQuotaBridgePortState(storedOverrides, extPort).effectivePort;
      const desiredPort = extPort === undefined && portVal > 0 ? portVal : undefined;
      if (quotaBridgeHandle?.active && appliedQbToken === desiredTok && appliedQbPort === desiredPort) return;
      await closeQuotaBridge();
      if (stopped) return;
      try {
        const handle = await startAgyQuotaBridge({
          getAgyVersion: () => bridge.getAgyVersion(),
          authMethod: effectiveSettings.authMethod || undefined,
          getAuthMethod: () => effectiveSettings.authMethod || undefined,
          resolveAuth: async () => { const a = await bridge.resolveAuth(); return { authMethod: a.method, apiKey: a.apiKey, identity: a.identity }; },
          getQuotaPauseReason: (id) => bridge.checkGlobalBlockReason(id),
          onQuotaFetched: ({ entries, text, updatedAt }) => emitQuotaUpdated(entries, text, updatedAt),
          onQuotaError: async (err) => { const a = await bridge.resolveAuth().catch(() => undefined); bridge.recordUsageFailure(err, { authMethod: a?.method ?? (effectiveSettings.authMethod || undefined), apiKey: a?.apiKey }); },
          port: desiredPort, token: desiredTok,
        });
        if (stopped) { await handle.close().catch(() => {}); return; }
        quotaBridgeHandle = handle; appliedQbToken = desiredTok; appliedQbPort = desiredPort;
        bridge.setQuotaBridgeInfo({ enabled: true, active: handle.active, port: handle.port, url: handle.url, requestedPort: handle.requestedPort, ...(handle.requestedPort !== handle.port ? { fallback: true } : {}) });
      } catch (err) {
        if (opts?.recordStartupWarning) bridge.addStartupWarning("quota bridge", errStr(err));
        bridge.setQuotaBridgeInfo({ enabled: true, active: false });
      }
    };
    let quotaBridgeStartupPromise: Promise<void> | undefined = reconcileQuotaBridge({ recordStartupWarning: true }).catch((err) => { bridge.addStartupWarning("quota bridge", errStr(err)); }).finally(() => {
      quotaBridgeStartupPromise = undefined;
    });

    let providerFallbackEnabled = false;
    const settingsMutationQueue = createSettingsMutationQueue();
    const buildCurrentSettingsSnapshot = async (signal?: AbortSignal, opts?: { readonly skipDuplicateRefresh?: boolean }): Promise<AgySettingsSnapshot> => {
      if (signal?.aborted) throw abortError(signal);
      if (quotaBridgeStartupPromise) await quotaBridgeStartupPromise.catch(() => {});
      if (signal?.aborted) throw abortError(signal);
      const extTok = externalEnvQuotaToken(), extPort = envQuotaPort();
      const [liveList, liveTools, duplicateConnectionsNotice] = await Promise.all([
        ctx.mcp.list(undefined, signal ? { signal } : undefined).catch(() => undefined),
        ctx.tool?.list?.().catch(() => []) ?? Promise.resolve([]),
        opts?.skipDuplicateRefresh
          ? Promise.resolve(bridge.getDuplicateConnectionWarning())
          : bridge.refreshDuplicateConnectionWarning().catch(() => bridge.getDuplicateConnectionWarning()),
      ]);
      const liveToolNamespaces = [...new Set(
        (Array.isArray(liveTools) ? liveTools : [])
          .filter((tool: any) => tool?.options?.codemode !== false && typeof tool?.options?.namespace === "string" && tool.options.namespace.trim())
          .map((tool: any) => tool.options.namespace.trim())
          .filter((ns: string) => ns !== CODE_MODE_PLUGIN_TOOL_TARGET),
      )];
      if (signal?.aborted) throw abortError(signal);
      return {
        effective: mergeEffectiveSettings(storedOverrides, extPort),
        overrides: toPublicOverrides(storedOverrides),
        quotaBridgeToken: resolveQuotaBridgeTokenState(storedOverrides, extTok).info,
        quotaBridgePort: resolveQuotaBridgePortState(storedOverrides, extPort).info,
        ...(legacyOptionsNotice ? { legacyOptionsNotice } : {}),
        ...(duplicateConnectionsNotice ? { duplicateConnectionsNotice } : {}),
        availableMcpServers: buildAvailableMcpServers(openCodeMcpServers, liveList, liveToolNamespaces),
        updatedAt: settingsUpdatedAt,
      };
    };

    const reconcileProviderAuthActivation = async (opts?: { readonly refreshCredentials?: boolean; readonly integrationID?: string; readonly emitNoticeChange?: boolean }) => {
      if (opts?.integrationID && opts.integrationID !== ACP_PROVIDER_ID) return;
      if (opts?.refreshCredentials) { clearAgyQuotaCache(); bridge.invalidateAuthCache(); }
      const nextFallback = await bridge.resolveProviderFallbackActivation().catch(() => false);
      const activationChanged = providerFallbackEnabled !== nextFallback;
      if (activationChanged) providerFallbackEnabled = nextFallback;
      const prevDup = bridge.getDuplicateConnectionWarning();
      const reloaded = opts?.refreshCredentials
        ? await bridge.handleCredentialChanged(opts.integrationID).catch(() => false)
        : false;
      if (!stopped && activationChanged && !reloaded) await ctx.provider.reload().catch(() => {});
      if (!stopped && opts?.emitNoticeChange && bridge.getDuplicateConnectionWarning() !== prevDup) {
        const snap = await buildCurrentSettingsSnapshot(undefined, opts?.refreshCredentials ? { skipDuplicateRefresh: true } : undefined).catch(() => undefined);
        if (snap && !stopped) await rpcRegistration?.events.emit("settings_changed", { ...snap, requiresRefresh: false, changedKeys: [] }).catch(() => {});
      }
    };

    const fetchAndBroadcastQuota = async (options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal; readonly force?: boolean }) => {
      if (options?.signal?.aborted) throw abortError(options.signal);
      const auth = await bridge.resolveAuth().catch(() => undefined);
      const block = await bridge.checkGlobalBlockState(auth?.identity).catch(() => ({ kind: "none" as const }));
      if (options?.signal?.aborted) throw abortError(options.signal);
      if (block.kind !== "none") return { ok: false as const, blocked: true as const, block, message: block.message ?? "Antigravity quota check is paused." };
      const authMethod = auth?.method ?? (effectiveSettings.authMethod || undefined);
      const force = options?.force === true;
      const lastSeen = await getLastSeenAgyQuotaAsync({ authMethod, apiKey: auth?.apiKey });
      const forceForCooldown = !force && bridge.needsFreshQuotaForCooldownReconciliation(lastSeen?.fetchedAtMs);
      try {
        const snap = await fetchAgyQuotaStructured({
          authMethod,
          apiKey: auth?.apiKey,
          agyVersion: bridge.getAgyVersion(),
          ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          ...(force || forceForCooldown
            ? { forceRefresh: true }
            : {
                staleWhileRevalidateMs: QUOTA_RPC_SWR_MS,
                canBackgroundRefresh: () => !stopped && bridge.getGlobalBlockState(auth?.identity).kind === "none",
              }),
          signal: options?.signal,
        });
        bridge.reconcileCooldownsFromQuota(snap.buckets, { fetchedAtMs: snap.fetchedAtMs ?? Date.now() });
        const text = snap.text ?? formatAgyQuotaBuckets(snap.buckets);
        const entries = mapQuotaEntries(snap.buckets);
        await emitQuotaUpdated(entries, text);
        return { ok: true as const, text, entries };
      } catch (err) {
        if (options?.signal?.aborted || isAbortError(err)) throw err;
        const b = bridge.recordUsageFailure(err, { authMethod, apiKey: auth?.apiKey });
        return { ok: false as const, blocked: false as const, block: b, message: scrubSecrets(err instanceof Error ? err.message : String(err), auth?.apiKey ? [auth.apiKey] : undefined) };
      }
    };

    const emitCommandOutput = async (sessionID: any, commandName: string, text: string) => {
      if (typeof sessionID !== "string" || !sessionID) return;
      if ((await resolveSessionProviderID(sessionID)) === ACP_PROVIDER_ID) {
        bridge.setPendingCommandReply(sessionID, commandName, text);
        try { await ctx.session.synthetic({ sessionID, text: `/${commandName}`, description: `opencode-agy-client /${commandName}`, resume: true }); return; }
        catch { bridge.consumePendingCommandReply(sessionID); }
      }
      await ctx.session.wait({ sessionID }).catch(() => {});
      await ctx.session.prompt({ sessionID, text: `/${commandName}\n\n${text}`, metadata: { [ACP_PROVIDER_ID]: { localStatus: true, command: commandName } }, delivery: "steer", resume: false }).catch(() => {});
    };

    type SettingsMutationRpcContext = RpcCallContext<typeof AgyRpc["methods"]["updateSettings" | "resetSettings"]>;
    const settingsDisposingError = (rpcCtx: SettingsMutationRpcContext) => rpcCtx.error("settings_error", "Plugin is disposing.", { message: "Plugin is disposing.", code: "storage_failed" });
    const runSettingsMutation = async (rpcCtx: SettingsMutationRpcContext, computeNext: (cur: StoredSettingsOverrides) => OverridesMutationResult) => {
      if (rpcCtx?.signal?.aborted) throw abortError(rpcCtx.signal);
      if (stopped) {
        const applied = computeNext(storedOverrides);
        if (applied.ok === false) return rpcCtx.error("settings_error", applied.message, { message: applied.message, code: applied.code });
        return settingsDisposingError(rpcCtx);
      }
      return settingsMutationQueue.enqueue(async () => {
        if (rpcCtx?.signal?.aborted) throw abortError(rpcCtx.signal);
        const applied = computeNext(storedOverrides);
        if (applied.ok === false) return rpcCtx.error("settings_error", applied.message, { message: applied.message, code: applied.code });
        if (stopped) return settingsDisposingError(rpcCtx);
        try {
          const extTok = externalEnvQuotaToken(), extPort = envQuotaPort();
          const prevTok = resolveQuotaBridgeTokenState(storedOverrides, extTok).effectiveToken;
          const nextOv = applied.next, nextEff = mergeEffectiveSettings(nextOv, extPort);
          const nextTok = resolveQuotaBridgeTokenState(nextOv, extTok).effectiveToken;
          const changedKeys = diffEffectiveSettings(effectiveSettings, nextEff, prevTok, nextTok);
          const snapshotChanged = changedKeys.length > 0 || !areStoredOverridesEqual(storedOverrides, nextOv);
          if (Object.keys(nextOv).length === 0) await ctx.storage.remove(SETTINGS_STORAGE_KEY);
          else await ctx.storage.set(SETTINGS_STORAGE_KEY, nextOv as any);
          storedOverrides = nextOv; effectiveSettings = nextEff;
          if (snapshotChanged) settingsUpdatedAt = Date.now();
          const requiresRefresh = changedKeys.some((k) => REFRESH_REQUIRED_SETTING_KEYS.has(k));
          if (requiresRefresh) await bridge.updateRuntimeConfig(bridgeConfig());
          bridge.invalidateAuthCache();
          if (!stopped && changedKeys.includes("authMethod")) await reconcileProviderAuthActivation({ refreshCredentials: true });
          if (changedKeys.some((k) => k === "quotaBridge.enabled" || k === "quotaBridge.token" || k === "quotaBridge.port")) {
            if (quotaBridgeStartupPromise) await quotaBridgeStartupPromise.catch(() => {});
            await reconcileQuotaBridge();
          }
          const snapshot = await buildCurrentSettingsSnapshot();
          if (snapshotChanged) await rpcRegistration?.events.emit("settings_changed", { ...snapshot, requiresRefresh, changedKeys }).catch(() => {});
          return { ...snapshot, requiresRefresh, changedKeys };
        } catch (err) {
          const message = errStr(err);
          return rpcCtx.error("settings_error", message, { message, code: "storage_failed" });
        }
      });
    };

    const FORK_SESSION_ID_CACHE_MAX = 256;
    const forkSessionIdCache = new Map<string, string | null>();
    const setCachedForkSessionId = (sid: string, forkID: string | null) =>
      setBoundedMapEntry(forkSessionIdCache, sid, forkID, FORK_SESSION_ID_CACHE_MAX);

    const eventChains = new Map<string, Promise<void>>(), coalescedEventDirty = new Set<string>(), mcpServersDirty = new Set<string>();
    const enqueueEvent = (key: string, task: () => Promise<void> | void): Promise<void> => {
      let next: Promise<void>; next = (eventChains.get(key) ?? Promise.resolve()).then(task).catch(() => {}).finally(() => { if (eventChains.get(key) === next) eventChains.delete(key); });
      eventChains.set(key, next); return next;
    };
    const enqueueEventPair = (keyA: string, keyB: string, task: () => Promise<void> | void): Promise<void> => {
      if (keyA === keyB) return enqueueEvent(keyA, task);
      const [first, second] = keyA < keyB ? [keyA, keyB] : [keyB, keyA];
      let next: Promise<void>; next = Promise.all([eventChains.get(first) ?? Promise.resolve(), eventChains.get(second) ?? Promise.resolve()]).then(task).catch(() => {}).finally(() => { if (eventChains.get(first) === next) eventChains.delete(first); if (eventChains.get(second) === next) eventChains.delete(second); });
      eventChains.set(first, next); eventChains.set(second, next); return next;
    };
    const runCoalescedEvent = (key: string, task: () => Promise<void> | void): void => {
      if (coalescedEventDirty.has(key)) return;
      coalescedEventDirty.add(key); void enqueueEvent(key, async () => { coalescedEventDirty.delete(key); await task(); });
    };
    let mcpAllServersDirty = false;
    const scheduleMcpRefresh = (server?: string): void => {
      if (server) mcpServersDirty.add(server); else mcpAllServersDirty = true;
      runCoalescedEvent("mcp", async () => {
        const servers = mcpAllServersDirty ? undefined : [...mcpServersDirty]; mcpAllServersDirty = false; mcpServersDirty.clear();
        await bridge.reconcileCodeModeMcpClients().catch(() => {});
        if (servers) for (const s of servers) bridge.invalidateCodeModeMcpTools(s); else bridge.invalidateCodeModeMcpTools();
      });
    };

    const [
      mcpReg, websearchReg, toolReg,
      ,
      shellHookReg, integrationReg, initialActiveConnection,
      hookRegs, commandReg,
    ] = await Promise.all([
      ctx.mcp.transform((ed) => {
        openCodeMcpServers = ed.list().map(([n, cfg]) => { try { return [n, structuredClone(cfg)] as const; } catch { return [n, cfg] as const; } });
        if (bridgeReady && !stopped) void bridge.reconcileCodeModeMcpClients().catch(() => {});
      }),
      ctx.websearch.transform((ed) => {
        websearchDisabled = ed.default.get() === false;
        if (bridgeReady && !stopped) void bridge.refreshCodeModeWebsearchState().catch(() => {});
      }),
      ctx.tool.transform((ed) => {
        todoToolEnabled = ed.list().some((t) => t.id === "todowrite" || t.name === "todowrite");
        if (bridgeReady && !stopped) scheduleMcpRefresh();
      }),
      Promise.all([
        bridge.hydrateCatalog().catch((err) => bridge.addStartupWarning("model catalog", errStr(err))),
        subagentBroker ? subagentBroker.hydrateReloadCancelledChildren().catch(() => {}) : Promise.resolve(),
      ]),
      (async () => {
        try {
          return await ctx.shell?.hook?.("create.before", async (invocation) => {
            if (quotaBridgeStartupPromise) await quotaBridgeStartupPromise.catch(() => {});
            const quotaBridge = quotaBridgeHandle;
            const env = invocation?.env;
            if (!env || typeof env !== "object") return;
            const caseInsensitive = process.platform === "win32";
            for (const key of Object.keys(env)) {
              const matches = caseInsensitive ? key.toLowerCase() === QUOTA_BRIDGE_TOKEN_ENV.toLowerCase() : key === QUOTA_BRIDGE_TOKEN_ENV;
              if (matches && ((quotaBridge?.wroteEnvToken === true && env[key] === quotaBridge.token) || isGeneratedQuotaBridgeToken(env[key]))) delete env[key];
            }
          });
        } catch { return undefined; }
      })(),
      ctx.integration.transform((ed) => {
        ed.update(ACP_PROVIDER_ID, (intg) => { intg.name = "Antigravity Client (ACP)"; });
        for (const method of AUTH_METHODS) {
          if ("id" in method) ed.method.update({ integrationID: ACP_PROVIDER_ID, method: { id: method.id, type: "external", label: method.label } });
          else ed.method.update({ integrationID: ACP_PROVIDER_ID, method: { type: "key", label: method.label } });
        }
      }),
      ctx.integration?.connection?.active?.(ACP_PROVIDER_ID).catch(() => undefined) ?? Promise.resolve(undefined),
      Promise.all([
        ctx.aisdk.hook("sdk", (input) => { input.sdk = { languageModel: (id: string) => bridge.createLanguageModel(id) }; }, { providerID: ACP_PROVIDER_ID }),
        ctx.aisdk.hook("language", (input) => { input.language = bridge.createLanguageModel(String(input.model.modelID ?? input.model.id)); }, { providerID: ACP_PROVIDER_ID }),
        ctx.session.hook("context", async (input) => {
          stripLocalReports(input);
          if (input.model?.providerID !== ACP_PROVIDER_ID) { sanitizeForNonAcpModel(input.messages); return; }
          flagAcpToolErrors(input.messages);
          sanitizeForAcpModel(input.messages);
          const sid = String(input.sessionID ?? ""), cwd = sid ? bridge.getSessionCwd(sid) : undefined;
          const rawAgentID = typeof input.agent === "string" ? input.agent.trim() : "";
          const skills = extractOpenCodeSkillEntries(input.system, input.messages), date = extractOpenCodeDate(input.system);
          const [instructions, agentSystem] = await Promise.all([
            extractOpenCodeInstructionsAsync(input.system, { cwd, includeMcpGuidance: effectiveSettings.codeMode.enabled }),
            rawAgentID ? resolveAgentSystem(ctx.agent, rawAgentID, cwd) : Promise.resolve(undefined),
          ]);
          if (rawAgentID) bridge.setSessionAgent(sid, rawAgentID);
          bridge.setSessionInstructions(sid, instructions);
          bridge.setSessionSkills(sid, skills);
          bridge.setSessionDate(sid, date);
          writeAcpTurnContext(input.options, { ...(rawAgentID ? { agent: rawAgentID } : {}), agentSystem, instructions, skills, date });
          input.system = [];
          input.tools = {};
        }),
        ctx.session.hook("model.request", async (input) => {
          input.headers["x-opencode-session-id"] = input.sessionID;
          input.headers["x-opencode-request-kind"] = input.kind;
          input.headers["x-opencode-agent"] = input.agent;
          input.headers["x-opencode-variant"] = input.model?.variant ?? "";
          if (input.kind === "primary") {
            let forkID = forkSessionIdCache.get(input.sessionID);
            if (forkID === undefined) {
              forkID = (await ctx.session.get({ sessionID: input.sessionID }).catch(() => undefined))?.fork?.sessionID?.trim() || null;
              setCachedForkSessionId(input.sessionID, forkID);
            }
            if (forkID) input.headers["x-opencode-fork-session-id"] = forkID;
          }
        }, { providerID: ACP_PROVIDER_ID }),
        ctx.session.hook("prompt", (input) => {
          bridge.handlePromptAdmitted({ sessionID: input.sessionID, messageID: input.messageID, delivery: input.delivery });
        }),
        ctx.session.hook("generate", (input) => {
          stripLocalReports(input);
          if (input.model?.providerID !== ACP_PROVIDER_ID) { sanitizeForNonAcpModel(input.messages); return; }
          flagAcpToolErrors(input.messages);
          sanitizeForNonAcpModel(input.messages);
          input.system = [];
          input.tools = {};
        }),
        (async () => {
          const first = await ctx.session.hook("title", (input) => {
            if (input.model?.providerID !== ACP_PROVIDER_ID) sanitizeForNonAcpModel(input.messages);
            if (!stripLocalReports(input) || input.result !== undefined) return;
            const hasText = input.messages.some((m) => Array.isArray(m?.content) && m.content.some((p) => p?.type === "text" && typeof p?.text === "string" && p.text.trim() !== ""));
            if (!hasText) input.result = "";
          });
          const second = await ctx.session.hook("title", (input) => {
            if (input.result !== undefined) return;
            const sid = typeof input.sessionID === "string" && input.sessionID ? input.sessionID : undefined;
            const known = bridge.getKnownAcpTitle(sid);
            if (known) { input.result = known; return; }
            const fallback = summarizeTitleFromMessages(input.messages);
            if (fallback) { bridge.markAutoTitle(sid, fallback); input.result = fallback; }
          }, { providerID: ACP_PROVIDER_ID });
          return [first, second];
        })(),
        (async () => {
          const first = await ctx.session.hook("compaction", (input) => {
            stripLocalReports(input);
            if (input.model?.providerID !== ACP_PROVIDER_ID) sanitizeForNonAcpModel(input.messages);
          });
          const second = await ctx.session.hook("compaction", async (input) => {
            if (input.result) return;
            const res = await bridge.compactSession(input.sessionID, { modelID: input.model?.id }).catch(() => ({ compacted: false, summary: "", tokens: undefined }));
            input.result = res.compacted
              ? { summary: res.summary, metadata: { [ACP_PROVIDER_ID]: { localStatus: true, nativeCompacted: true } }, ...(res.tokens ? { tokens: res.tokens } : {}) }
              : { summary: "Antigravity manages conversation context directly. Local compaction was skipped.", metadata: { [ACP_PROVIDER_ID]: { localStatus: true, compactionSkipped: true } } };
          }, { providerID: ACP_PROVIDER_ID });
          return [first, second];
        })(),
        ctx.session.hook("retry", (input) => { input.decision = { retry: false }; }, { providerID: ACP_PROVIDER_ID }),
        ctx.session.hook("experimental.idle", async (input) => {
          const sid = typeof input?.sessionID === "string" ? input.sessionID : "";
          const ownBackground = Array.isArray(input?.background) ? input.background.filter((item) => item?.sessionID === sid).length : 0;
          await bridge.retireIdleChildSession(sid, ownBackground).catch(() => {});
        }).catch(() => {}),
        (async () => {
          try {
            return await ctx.session.hook("fork", async (input) => {
              const sid = typeof input?.sessionID === "string" ? input.sessionID.trim() : "";
              if (!sid) return;
              const sess = await ctx.session.get({ sessionID: sid }).catch(() => undefined);
              const fork = sess?.fork;
              const parentID = typeof fork?.sessionID === "string" && fork.sessionID.trim() ? fork.sessionID.trim() : typeof fork?.parentID === "string" ? fork.parentID.trim() : "";
              if (!parentID) return;
              const cwd = typeof sess?.location?.directory === "string" ? sess.location.directory.trim() : "";
              await bridge.handleSessionForked(sid, { parentID, boundary: fork?.boundary && typeof fork.boundary === "object" ? fork.boundary : undefined, ...(cwd ? { cwd } : {}) }).catch(() => {});
            }).catch(() => {});
          } catch { return undefined; }
        })(),
        (async () => {
          try {
            return await ctx.experimental?.push?.hook?.("send", (input) => {
              if (input?.type !== "turn" || input?.data?.outcome !== "failed") return;
              const status = input.data?.error?.status;
              if (status !== 401 && status !== 403) return;
              const sessionID = input?.sessionID;
              if (typeof sessionID !== "string" || !sessionID || !bridge.hasSession(sessionID)) return;
              input.attention = true;
            })?.catch(() => {});
          } catch { return undefined; }
        })(),
      ]),
      ctx.command.transform((ed) => {
        const addCmd = (name: string, description: string, execute: Parameters<typeof ed.add>[0]["execute"]) => ed.add({ name, description, execute });
        addCmd("agy-status", "Show Antigravity status. Add 'verbose' for full details.", async (input) => {
          if (quotaBridgeStartupPromise) await quotaBridgeStartupPromise.catch(() => {});
          await Promise.all([
            bridge.resolveAuth({ bypassCache: true }).catch(() => {}),
            bridge.refreshDuplicateConnectionWarning().catch(() => {}),
          ]);
          await emitCommandOutput(input?.sessionID, "agy-status", bridge.getStatusMarkdown(input?.sessionID, { verbose: /(?:^|\s)(?:--verbose|-v|verbose)(?:\s|$)/i.test(extractCommandArgs(input).trim()) }));
        });
        addCmd("agy-quota", "Show remaining Antigravity model quota.", async (input) => {
          const r = await fetchAndBroadcastQuota({ timeoutMs: 10_000 });
          await emitCommandOutput(input?.sessionID, "agy-quota", r.ok ? r.text : r.blocked ? r.message : `Failed to fetch Antigravity quota: ${r.message}`);
        });
        addCmd("agy-refresh", "Restart the Antigravity session and keep your chat history.", async (input) => {
          bridge.invalidateAuthCache();
          if (input?.sessionID) await bridge.resetSession(input.sessionID, { reason: "Refreshed by /agy-refresh" });
          if (!stopped) void bridge.probeCatalogAndHealth({ force: true }).catch(() => {});
          await emitCommandOutput(input?.sessionID, "agy-refresh", "Session refreshed. OpenCode keeps your chat history. Your next message starts a new Antigravity session.");
        });
      }),
      (async () => {
        try {
          rpcRegistration = await ctx.rpc.register(AgyRpc, {
            status: async (input: any, rpcCtx) => {
              if (rpcCtx?.signal?.aborted) throw abortError(rpcCtx.signal);
              if (quotaBridgeStartupPromise) await quotaBridgeStartupPromise.catch(() => {});
              if (rpcCtx?.signal?.aborted) throw abortError(rpcCtx.signal);
              const sid = typeof input?.sessionID === "string" && input.sessionID ? input.sessionID : undefined, verbose = input?.verbose === true;
              const [auth] = await Promise.all([
                bridge.resolveAuth({ bypassCache: true }).catch(() => undefined),
                bridge.refreshDuplicateConnectionWarning().catch(() => {}),
              ]);
              const block = await bridge.checkGlobalBlockState(auth?.identity).catch(() => ({ kind: "none" as const }));
              const agyVersion = bridge.getAgyVersion();
              const { summary, markdown } = bridge.getStatusFormatted(sid, { verbose });
              const result = {
                summary, markdown,
                ...(agyVersion ? { agyVersion } : {}), modelCount: bridge.getModels().length,
                activeSessionCount: bridge.getActiveSessionCount(), apiKeyAuth: bridge.isApiKeyAuth(),
                tui: { enabled: true, commands: effectiveSettings.tui.commands, quotaIndicator: effectiveSettings.tui.quotaIndicator, sidebar: effectiveSettings.tui.sidebar },
                block,
                cooldowns: bridge.getActiveCooldowns(),
              };
              if (rpcCtx?.signal?.aborted) throw abortError(rpcCtx.signal);
              return result;
            },
            quota: async (_input, rpcCtx) => {
              const r = await fetchAndBroadcastQuota({ timeoutMs: 10_000, signal: rpcCtx?.signal });
              if (!r.ok) return rpcCtx.error("quota_failed", r.message, { message: r.message, kind: r.block.kind, ...(r.block.untilMs !== undefined ? { untilMs: r.block.untilMs } : {}) });
              return { text: r.text, entries: r.entries };
            },
            reset: async (input: any, rpcCtx) => {
              if (rpcCtx?.signal?.aborted) throw abortError(rpcCtx.signal);
              const sessionID = typeof input?.sessionID === "string" ? input.sessionID.trim() : "";
              if (!sessionID) return { reset: false, sessionID };
              bridge.invalidateAuthCache();
              await bridge.resetSession(sessionID, { reason: "RPC reset" });
              if (!stopped) void bridge.probeCatalogAndHealth({ force: true }).catch(() => {});
              await rpcRegistration?.events.emit("session_reset", { sessionID }).catch(() => {});
              return { reset: true, sessionID };
            },
            getSettings: (_input: any, rpcCtx) => buildCurrentSettingsSnapshot(rpcCtx.signal),
            updateSettings: (input: any, rpcCtx) => runSettingsMutation(rpcCtx, (cur) => applyPatchToOverrides(cur, input as AgyUpdateSettingsInput, externalEnvQuotaToken, envQuotaPort)),
            resetSettings: (input: any, rpcCtx) => runSettingsMutation(rpcCtx, (cur) => applyResetToOverrides(cur, input as AgyResetSettingsInput | undefined)),
          });
        } catch (err) { bridge.addStartupWarning("rpc", errStr(err)); }
      })(),
    ]);
    bridgeReady = true;
    for (const reg of [mcpReg, websearchReg, toolReg, shellHookReg, integrationReg, commandReg]) trackRegistration(reg);
    for (const item of hookRegs) {
      if (Array.isArray(item)) for (const reg of item) trackRegistration(reg);
      else trackRegistration(item);
    }

    const legacyMigration = await bridge.migrateLegacyIntegrationConnection({ activeConnection: initialActiveConnection }).catch(() => ({ fallbackEnabled: false }));
    const postMigrationConnOpt = initialActiveConnection !== undefined ? { activeConnection: initialActiveConnection } : undefined;
    providerFallbackEnabled = legacyMigration.fallbackEnabled;
    await Promise.all([
      bridge.resolveAuth(postMigrationConnOpt).catch(() => {}),
      bridge.refreshDuplicateConnectionWarning(postMigrationConnOpt).catch(() => {}),
    ]);
    trackRegistration(await ctx.provider.transform((ed) => {
      const pp = bridge.getPricingProviderId(), pModels = pp ? ed.get(pp)?.models : undefined;
      const gModels = pp === "google" ? pModels : ed.get("google")?.models;
      if (ed.get(ACP_PROVIDER_ID)) ed.remove(ACP_PROVIDER_ID);
      const sourceConnection = bridge.getSourceConnection() as Parameters<typeof ed.add>[0]["sourceConnection"];
      ed.add({
        info: { id: ACP_PROVIDER_ID as Provider.ID, name: "Antigravity Client (ACP)", activation: providerFallbackEnabled ? "enabled" : "auto", integrationID: ACP_PROVIDER_ID as Integration.ID, package: "aisdk:agy-client" },
        models: buildModelEntries(bridge.getModels(), bridgeGeneration, { pricingProviderId: pp, pricingModels: pModels, referenceModels: gModels }),
        ...(sourceConnection ? { sourceConnection } : {}),
      });
      bridge.markCatalogApplied();
    }));
    void bridge.syncConnectionHealth(postMigrationConnOpt).catch(() => {});

    const lifecycleAbort = new AbortController();
    let resumeTimer: ReturnType<typeof setTimeout> | undefined, disposePromise: Promise<void> | undefined, escalatePromise: Promise<void> | undefined;
    let disposeMode: { allowHandover: boolean; reason: "reload" | "shutdown" } | undefined;
    const normLocDir = (d: unknown) => typeof d === "string" && d.trim() ? handoverLocationKey(d.trim()) : undefined;
    const normWsId = (loc: any) => typeof (loc?.workspaceID ?? loc?.workspace) === "string" && (loc?.workspaceID ?? loc?.workspace).trim() ? (loc.workspaceID ?? loc.workspace).trim() : undefined;
    const curDir = normLocDir(ctx.location?.directory), curWs = normWsId(ctx.location);
    const disposePlugin = (opts?: { readonly allowHandover?: boolean; readonly reason?: "reload" | "shutdown" }): Promise<void> => {
      const allowHandover = opts?.allowHandover === true && !isTempDirectory(ctx.location?.directory);
      const reason = opts?.reason ?? (allowHandover ? "reload" : "shutdown");
      if (disposePromise && disposeMode) {
        const mode = disposeMode;
        if (allowHandover && reason !== "shutdown") return disposePromise;
        mode.allowHandover = false;
        if (reason === "shutdown") mode.reason = "shutdown";
        escalatePromise ??= disposePromise.then(() => Promise.allSettled([
          bridge.persistInterruptedTurns({ reason: mode.reason }).catch(() => {}),
          subagentBroker?.persistInterruptedRuns({ reason: mode.reason }).catch(() => {}),
          bridge.disposeAll({ allowHandover: false, reason: mode.reason }).catch(() => {}),
        ])).then(() => {
          if (typeof ctx.location?.directory === "string") return clearReloadHandoverForLocation(ctx.location.directory).catch(() => {});
        });
        return escalatePromise;
      }
      stopped = true;
      clearTimeout(resumeTimer);
      lifecycleAbort.abort();
      forkSessionIdCache.clear();
      const mode = { allowHandover, reason };
      disposeMode = mode;
      disposePromise = (async () => {
        await Promise.allSettled([
          bridge.persistInterruptedTurns({ reason: mode.reason }).catch(() => {}),
          subagentBroker?.persistInterruptedRuns({ reason: mode.reason }).catch(() => {}),
        ]);
        try {
          let drainTimer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            settingsMutationQueue.drain(),
            new Promise<void>((resolve) => {
              drainTimer = setTimeout(resolve, 2_000);
              drainTimer.unref?.();
            }),
          ]).finally(() => clearTimeout(drainTimer));
        } finally {
          if (quotaBridgeStartupPromise) await quotaBridgeStartupPromise.catch(() => {});
          await quotaBridgeHandle?.close().catch(() => {});
        }
        await Promise.allSettled([
          ...registrations.map((reg) => reg.dispose()),
          ...(rpcRegistration ? [rpcRegistration.dispose()] : []),
        ]);
        await subagentBroker?.dispose({ reason: mode.reason }).catch(() => {});
        await bridge.disposeAll({ allowHandover: mode.allowHandover, reason: mode.reason }).catch(() => {});
        if (!mode.allowHandover && typeof ctx.location?.directory === "string") await clearReloadHandoverForLocation(ctx.location.directory).catch(() => {});
      })();
      return disposePromise;
    };

    const reconnectDelays = [250, 1_000, 3_000, 5_000] as const;
    void (async () => {
      for (let attempt = 0; !stopped && !lifecycleAbort.signal.aborted;) {
        let received = false;
        try {
          const events = ctx.event.subscribe({
            types: [
              "agent.updated", "model.updated", "provider.updated", "config.updated", "websearch.updated",
              "credential.switched", "credential.updated", "session.execution.interrupted", "session.execution.failed",
              "session.deleted", "session.archived", "session.model.selected", "session.agent.selected", "session.renamed",
              "session.inbox.enqueued", "session.inbox.delivery.changed", "session.inbox.delivered", "session.inbox.cancelled",
              "session.revert.staged", "session.revert.cleared", "session.revert.committed", "session.forked", "session.moved",
              "form.replied", "form.cancelled", "mcp.status.changed", "experimental.job.updated", "location.shutdown",
            ],
            signal: lifecycleAbort.signal,
            onActivity: () => { received = true; attempt = 0; },
          });
          for await (const evt of events) {
            if (stopped || lifecycleAbort.signal.aborted) break;
            received = true;
            if (evt.type === "location.shutdown") {
              if (normLocDir(evt?.location?.directory) === curDir && curDir && normWsId(evt?.location) === curWs) {
                let drainTimer: ReturnType<typeof setTimeout> | undefined;
                await Promise.race([
                  Promise.allSettled([...eventChains.values()]).then(() => undefined),
                  new Promise<void>((resolve) => { drainTimer = setTimeout(resolve, 2_000); drainTimer.unref?.(); }),
                ]).finally(() => clearTimeout(drainTimer));
                void disposePlugin({ allowHandover: false, reason: "shutdown" }).catch(() => {});
                break;
              }
            } else if (evt.type === "websearch.updated") {
              runCoalescedEvent("websearch", async () => { await bridge.refreshCodeModeWebsearchState().catch(() => {}); });
            } else if (evt.type === "experimental.job.updated") {
              void enqueueEvent("subagent", async () => { await subagentBroker?.handleEvent(evt).catch(() => {}); });
            } else if (SUBAGENT_REFRESH_EVENT_TYPES.has(evt.type)) {
              void enqueueEvent("subagent", async () => {
                await subagentBroker?.handleEvent(evt).catch(() => {});
                if (evt.type === "agent.updated" || evt.type === "config.updated") {
                  bridge.invalidateAgentSystemCache();
                }
                if (evt.type === "config.updated") {
                  bridge.clearInstructionRuleCache();
                  bridge.invalidateManualSkillsCache();
                  bridge.invalidateAuthCache();
                  await enqueueEvent("websearch", async () => { await bridge.refreshCodeModeWebsearchState().catch(() => {}); });
                }
              });
            } else if (evt.type === "mcp.status.changed") {
              const mcpServer = (typeof evt?.data?.server === "string" && evt.data.server.trim()) || undefined;
              scheduleMcpRefresh(mcpServer);
            } else if (evt.type === "form.replied" || evt.type === "form.cancelled") {
              try { bridge.handleFormEvent(evt); } catch {}
            } else if (evt.type === "credential.switched" || evt.type === "credential.updated") {
              const integrationID = typeof evt?.data?.integrationID === "string" ? evt.data.integrationID : undefined;
              void enqueueEvent("auth", async () => {
                try { await reconcileProviderAuthActivation({ refreshCredentials: true, emitNoticeChange: true, integrationID }); } catch {}
              });
            } else if (evt.type === "session.inbox.enqueued" || evt.type === "session.inbox.delivery.changed" || evt.type === "session.inbox.delivered" || evt.type === "session.inbox.cancelled") {
              const inboxSid = (evt as any)?.data?.sessionID;
              void enqueueEvent(typeof inboxSid === "string" && inboxSid ? `session:${inboxSid}` : "inbox", () => {
                try { bridge.handleInboxEvent(evt); } catch {}
              });
            } else {
              const data = (evt as any)?.data, sid = data?.sessionID;
              if (typeof sid !== "string" || !sid) continue;
              const handleSessionEvent = async () => {
                try {
                  try { await subagentBroker?.handleEvent(evt); } catch {}
                  const t = evt.type;
                  if (t === "session.execution.interrupted") {
                    const interruptReason = typeof data?.reason === "string" ? data.reason : undefined;
                    if (interruptReason === "shutdown") {
                      await bridge.handleShutdownInterrupt(sid).catch(() => {});
                    } else {
                      if (bridge.hasSession(sid)) await bridge.handleInterrupt(sid, "Interrupted by user");
                      await bridge.clearPersistedInterruptedTurn(sid).catch(() => {});
                    }
                  } else {
                    if (t === "session.deleted") { forkSessionIdCache.delete(sid); await bridge.deleteSession(sid); }
                    else if (t === "session.archived" || (t === "session.model.selected" && data?.model?.providerID !== ACP_PROVIDER_ID)) await bridge.disposeSessionProcess(sid);
                    else if (t === "session.renamed") bridge.handleSessionRenamed(sid, data?.title);
                    else if (t === "session.revert.staged" || t === "session.revert.cleared") bridge.markRevertStaged(sid, t === "session.revert.staged");
                    else if (t === "session.revert.committed") await bridge.handleRevertCommitted(sid);
                    else if (t === "session.forked") await bridge.handleSessionForked(sid, data);
                    else if (t === "session.moved") await bridge.handleSessionMoved(sid, data?.location?.directory);
                    else if (t === "session.execution.failed" && bridge.hasSession(sid)) {
                      await bridge.handleInterrupt(sid, "Session execution failed");
                    }
                  }
                } catch {}
              };
              const parentID = evt.type === "session.forked" && typeof data?.parentID === "string" && data.parentID && data.parentID !== sid ? data.parentID : undefined;
              if (parentID) void enqueueEventPair(`session:${sid}`, `session:${parentID}`, handleSessionEvent);
              else void enqueueEvent(`session:${sid}`, handleSessionEvent);
            }
          }
          if (received) attempt = 0;
        } catch {}
        if (stopped || lifecycleAbort.signal.aborted) break;
        const ms = reconnectDelays[Math.min(attempt, reconnectDelays.length - 1)];
        attempt = Math.min(attempt + 1, reconnectDelays.length - 1);
        await new Promise<void>((resolve) => {
          if (lifecycleAbort.signal.aborted) return resolve();
          const finish = () => { clearTimeout(t); resolve(); };
          const t = setTimeout(() => { lifecycleAbort.signal.removeEventListener("abort", finish); resolve(); }, ms);
          t.unref?.();
          lifecycleAbort.signal.addEventListener("abort", finish, { once: true });
        });
      }
    })();

    resumeTimer = setTimeout(() => {
      if (stopped) return;
      void (async () => {
        await subagentBroker?.restoreInterruptedRuns().catch(() => {});
        if (!stopped) await bridge.scheduleResumeInterruptedTurns().catch(() => {});
      })();
    }, 300);
    resumeTimer.unref?.();
    void binaryDiagnosticPromise.then(() => {
      if (stopped || !bridge.canStartEmptyCatalogProbe()) return;
      if (bridge.hasHydratedCatalog()) bridge.scheduleStaleCatalogProbe();
      else queueMicrotask(() => { if (!stopped) void bridge.maybeStartEmptyCatalogProbe().catch(() => {}); });
    }).catch(() => {});
    return () => disposePlugin({ allowHandover: !isTempDirectory(ctx.location?.directory), reason: "reload" });
  },
});
