import path from "node:path";
import { Plugin } from "@opencode/plugin";
import type { AcpDiscoveredModel } from "./acp-client.js";
import type { McpForwardOptions } from "./code-mode-config.js";
import { SubagentBroker } from "./subagent-broker.js";
import { fetchAgyQuotaStructured, formatAgyQuotaBuckets, scrubSecrets } from "./binary.js";
import { startAgyQuotaBridge, toQuotaV1Payload, type AgyQuotaBridgeHandle } from "./quota-bridge.js";
import {
  ACP_PROVIDER_ID,
  defaultContextLimitForModel,
  PLUGIN_ID,
  sanitizeForAcpModel,
  sanitizeForNonAcpModel,
  summarizeTitleFromMessages,
} from "./prompt-guard.js";
import {
  AgySessionBridge,
  clearReloadHandoverForLocation,
  extractOpenCodeDate,
  extractOpenCodeInstructions,
  isTempDirectory,
} from "./session-bridge.js";
import { extractOpenCodeSkillEntries } from "./skill-bridge.js";
import { AgyRpc, type AgyBlockState } from "./rpc.js";
import { resolveTuiOptions } from "./tui-helpers.js";

const ACP_WORKFLOW_COMMANDS = [
  { name: "agy-goal", acpCommand: "goal", description: "Run until the specified goal is completely finished (Antigravity native /goal)." },
  { name: "plan", acpCommand: "plan", description: "Plan carefully before executing a task (Antigravity ACP)." },
  { name: "grill-me", acpCommand: "grill-me", description: "Interview me to align on a plan (Antigravity ACP)." },
  { name: "browser", acpCommand: "browser", description: "Invoke Antigravity's browser agent for web tasks (Antigravity ACP)." },
  { name: "schedule", acpCommand: "schedule", description: "Run an instruction on a recurring schedule or one-time timer (Antigravity ACP)." },
  { name: "teamwork", acpCommand: "teamwork", description: "Invoke a team of Antigravity agents for large projects (Antigravity ACP)." },
  { name: "learn", acpCommand: "learn", description: "Reflect on recent successes or corrections to capture reusable skills or rules (Antigravity ACP)." },
  { name: "boost", acpCommand: "boost", description: "Invoke the Boost multi-agent orchestrator for complex tasks (Antigravity ACP)." },
  { name: "swarm", acpCommand: "swarm", description: "Run a parallel Antigravity agent swarm (Preview & Quota Heavy, Antigravity ACP)." },
] as const;

interface CatalogModelReference {
  readonly cost?: unknown;
  readonly family?: string;
  readonly time?: { readonly released?: unknown };
}

function readCatalogEntry(models: unknown, key: string): CatalogModelReference | undefined {
  if (!models || typeof models !== "object") return undefined;
  const candidate =
    typeof (models as { get?: unknown }).get === "function"
      ? (models as { get(key: string): unknown }).get(key)
      : Object.hasOwn(models, key)
        ? (models as Record<string, unknown>)[key]
        : undefined;
  return candidate && typeof candidate === "object" ? (candidate as CatalogModelReference) : undefined;
}

function lookupCatalogModel(
  models: unknown,
  modelId: string,
  options?: { readonly allowVertexDefault?: boolean },
): CatalogModelReference | undefined {
  const exact = readCatalogEntry(models, modelId);
  if (exact) return exact;
  if (options?.allowVertexDefault && !modelId.includes("@")) {
    return readCatalogEntry(models, `${modelId}@default`);
  }
  return undefined;
}

function readCatalogReleasedTime(ref?: CatalogModelReference): number | undefined {
  const released = ref?.time?.released;
  return typeof released === "number" && Number.isFinite(released) && released > 0 ? released : undefined;
}

function inferModelFamily(model: AcpDiscoveredModel, referenceFamily?: string): string {
  if (typeof model.family === "string" && model.family.trim()) return model.family;
  if (typeof referenceFamily === "string" && referenceFamily.trim()) return referenceFamily;
  if (/flash/i.test(model.id)) return "gemini-flash";
  if (/haiku/i.test(model.id)) return "claude-haiku";
  return model.id;
}

function buildModelEntries(
  models: readonly AcpDiscoveredModel[],
  bridgeGeneration: string,
  options?: {
    readonly pricingProviderId?: "google" | "google-vertex";
    readonly pricingModels?: unknown;
    readonly referenceModels?: unknown;
  },
): any[] {
  const allowVertexDefault = options?.pricingProviderId === "google-vertex";
  return models.map((m) => {
    const context =
      typeof m.contextLimit === "number" && Number.isFinite(m.contextLimit) && m.contextLimit > 0
        ? Math.trunc(m.contextLimit)
        : defaultContextLimitForModel(m.id);
    const pricingRef = lookupCatalogModel(options?.pricingModels, m.id, { allowVertexDefault });
    const referenceRef =
      !allowVertexDefault && options?.referenceModels === options?.pricingModels
        ? pricingRef
        : lookupCatalogModel(options?.referenceModels, m.id);
    const referenceFamily =
      (typeof pricingRef?.family === "string" && pricingRef.family.trim() ? pricingRef.family : undefined) ??
      referenceRef?.family;
    const released = readCatalogReleasedTime(pricingRef) ?? readCatalogReleasedTime(referenceRef) ?? 0;
    return {
      id: m.id,
      modelID: m.id,
      providerID: ACP_PROVIDER_ID,
      type: "chat",
      family: inferModelFamily(m, referenceFamily),
      name: m.name,
      package: "aisdk:agy-client",
      settings: {
        opencodeAgyClientBridgeGeneration: bridgeGeneration,
        cache: { warming: false },
      },
      capabilities: { tools: true, temperature: false, input: ["text", "image", "pdf"], output: ["text"] },
      variants: m.variants.map((v) => {
        const effort = typeof v.thoughtLevel === "string" && v.thoughtLevel.trim() ? v.thoughtLevel.trim() : undefined;
        return effort ? { id: v.id, settings: { effort } } : { id: v.id };
      }),
      time: { released },
      cost: Array.isArray(pricingRef?.cost) ? pricingRef.cost : [],
      status: m.deprecated ? "deprecated" : "active",
      enabled: true,
      limit: { context, output: 0 },
    };
  });
}

/** Context the OpenCode v2 host passes to `Plugin.define` setup. */
type OpenCodePluginContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0];

/** Context this plugin binds to: `aisdk` hooks, integration connect/connection status, and session hooks. */
type AgyPluginContext = OpenCodePluginContext & {
  readonly aisdk: OpenCodePluginContext["aisdk"];
  readonly integration: OpenCodePluginContext["integration"];
  readonly session: OpenCodePluginContext["session"];
};

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx: AgyPluginContext) {
    const bridgeGeneration = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const rawOpts: Record<string, any> = ctx.options && typeof ctx.options === "object" ? ctx.options : {};
    const tuiOptions = resolveTuiOptions(rawOpts);
    const codeMode =
      rawOpts.codeMode === true
        ? { enabled: true }
        : rawOpts.codeMode === false
          ? { enabled: false }
          : rawOpts.codeMode && typeof rawOpts.codeMode === "object"
            ? rawOpts.codeMode
            : undefined;
    let stopped = false;
    let bridgeRef: AgySessionBridge | undefined;
    let openCodeMcpServers: ReadonlyArray<readonly [string, any]> = [];
    let mcpTransformRegistration: { readonly dispose?: () => Promise<void> } | undefined;
    if (typeof ctx.mcp?.transform === "function") {
      mcpTransformRegistration = await Promise.resolve(
        ctx.mcp.transform((editor: any) => {
          const rawList = typeof editor?.list === "function" ? editor.list() : [];
          openCodeMcpServers = Array.isArray(rawList)
            ? rawList.map(([name, cfg]: readonly [string, any]) => {
                try {
                  return [name, structuredClone(cfg)] as const;
                } catch {
                  return [name, cfg] as const;
                }
              })
            : [];
          if (bridgeRef && !stopped) {
            void bridgeRef.reconcileCodeModeMcpClients().catch(() => {});
          }
        }),
      ).catch(() => undefined);
    }
    let setupComplete = false;
    let websearchDisabled = false;
    let websearchProbedAfterSetup = false;
    let websearchProbePromise: Promise<boolean> | undefined;
    let ignoreWebsearchEventsUntil = 0;
    const probeWebsearchDisabled = async (): Promise<boolean> => {
      if (stopped || typeof ctx.websearch?.transform !== "function") return websearchDisabled;
      if (websearchProbePromise) return websearchProbePromise;
      websearchProbePromise = (async () => {
        let observed = false;
        let sawCallback = false;
        let reg: { readonly dispose?: () => Promise<void> } | undefined;
        ignoreWebsearchEventsUntil = Date.now() + 1_000;
        try {
          reg = await Promise.resolve(
            ctx.websearch.transform((editor: any) => {
              sawCallback = true;
              observed = editor?.default?.get?.() === false;
            }),
          ).catch(() => undefined);
        } finally {
          if (typeof reg?.dispose === "function") {
            await reg.dispose().catch(() => {});
          }
          ignoreWebsearchEventsUntil = Date.now() + 500;
        }
        if (sawCallback) {
          websearchDisabled = observed;
          if (setupComplete) websearchProbedAfterSetup = true;
        }
        return websearchDisabled;
      })().finally(() => {
        websearchProbePromise = undefined;
      });
      return websearchProbePromise;
    };
    const mcpForward: McpForwardOptions | undefined =
      rawOpts.mcpForward && typeof rawOpts.mcpForward === "object" ? (rawOpts.mcpForward as McpForwardOptions) : undefined;
    const extractProviderID = (model: unknown): string | undefined => {
      if (typeof model === "string") {
        const trimmed = model.trim();
        const sep = trimmed.indexOf("/");
        if (sep > 0) return trimmed.slice(0, sep).trim() || undefined;
        return undefined;
      }
      if (model && typeof model === "object") {
        const providerID = (model as { providerID?: unknown }).providerID;
        if (typeof providerID === "string" && providerID.trim()) return providerID.trim();
      }
      return undefined;
    };

    const resolveSessionProviderID = async (sessionID: string): Promise<string | undefined> => {
      let raw: any;
      if (typeof ctx.session?.get === "function") {
        raw = await Promise.resolve(ctx.session.get({ sessionID })).catch(() => undefined);
      }
      const session: any = raw?.data && typeof raw.data === "object" ? raw.data : raw;
      const fromSession = extractProviderID(session?.model);
      if (fromSession) return fromSession;
      const agentID = typeof session?.agent === "string" ? session.agent.trim() : "";
      if (agentID && typeof ctx.agent?.get === "function") {
        const rawAgent: any = await Promise.resolve(ctx.agent.get({ agentID })).catch(() => undefined);
        const agent: any = rawAgent?.data && typeof rawAgent.data === "object" ? rawAgent.data : rawAgent;
        const fromAgent = extractProviderID(agent?.model);
        if (fromAgent) return fromAgent;
      }
      let defaultProvider: string | undefined;
      if (typeof ctx.model?.transform === "function") {
        const reg: any = await Promise.resolve(ctx.model.transform((editor: any) => {
          defaultProvider = extractProviderID(editor?.default?.get?.());
        })).catch(() => undefined);
        if (typeof reg?.dispose === "function") {
          await reg.dispose().catch(() => {});
        }
      }
      return defaultProvider;
    };

    let subagentBroker: SubagentBroker | undefined;
    let subagentWarning: string | undefined;
    try {
      subagentBroker = new SubagentBroker(
        // `SubagentBroker` declares `session.interrupt` as `Promise<void>`; the OpenCode v2 client returns a response.
        ctx as any,
        ctx.location.directory,
        { resolveSessionProviderID },
      );
      await subagentBroker.hydrateReloadCancelledChildren().catch(() => {});
    } catch (error) {
      subagentWarning = error instanceof Error ? error.message : String(error);
    }

    type AgyRpcRegistration = {
      readonly events: { readonly emit: (...args: any[]) => Promise<void> };
      readonly dispose: () => Promise<void>;
    };
    let rpcRegistration: AgyRpcRegistration | undefined;
    const emitQuotaUpdated = (
      entries: readonly {
        readonly name: string;
        readonly percentRemaining: number;
        readonly label: string;
        readonly resetTimeIso?: string;
      }[],
      text: string,
      updatedAt = Date.now(),
    ): Promise<void> =>
      rpcRegistration?.events
        .emit("quota_updated", {
          count: entries.length,
          text,
          entries: entries.map((entry) => ({
            name: entry.name,
            percentRemaining: entry.percentRemaining,
            label: entry.label,
            ...(entry.resetTimeIso !== undefined ? { resetTimeIso: entry.resetTimeIso } : {}),
          })),
          updatedAt,
        })
        .catch(() => {}) ?? Promise.resolve();
    const emitStateChanged = (state: AgyBlockState): void => {
      void rpcRegistration?.events.emit("state_changed", state).catch(() => {});
    };

    const bridge = new AgySessionBridge(ctx, ctx.location.directory, {
      authMethod: typeof rawOpts.authMethod === "string" ? rawOpts.authMethod : undefined,
      codeMode,
      mcpForward,
      getOpenCodeMcpServers: () => openCodeMcpServers,
      isWebsearchDisabled: () => websearchDisabled,
      refreshWebsearchDisabled: probeWebsearchDisabled,
      needsWebsearchRefresh: () => setupComplete && !websearchProbedAfterSetup,
      subagentBroker,
      subagentWarning,
      resolveSessionProviderID,
      onBlockStateChanged: emitStateChanged,
      ...(rawOpts.skills === false ? { skills: false } : {}),
      ...(rawOpts.worktrees === false ? { worktrees: false } : {}),
    });
    bridgeRef = bridge;
    await bridge.hydrateCatalog().catch((err) => {
      bridge.addStartupWarning("model catalog", scrubSecrets(err instanceof Error ? err.message : String(err)));
    });
    await bridge.refreshCodeModeWebsearchState().catch(() => {});

    const quotaBridgeRaw =
      rawOpts.quotaBridge && typeof rawOpts.quotaBridge === "object" ? (rawOpts.quotaBridge as Record<string, unknown>) : undefined;
    const quotaBridgeEnabled = quotaBridgeRaw?.enabled !== false;
    let quotaBridgePort: number | undefined;
    if (quotaBridgeRaw && quotaBridgeRaw.port !== undefined) {
      const p = quotaBridgeRaw.port;
      if (typeof p === "number" && Number.isInteger(p) && p >= 0 && p <= 65535) {
        quotaBridgePort = p;
      } else {
        const shown = typeof p === "string" || typeof p === "number" ? ` "${scrubSecrets(String(p))}"` : "";
        bridge.addStartupWarning(
          "quota bridge",
          `Invalid quotaBridge.port${shown}; ignoring it and using the default port resolution.`,
        );
      }
    }
    let quotaBridgeToken: string | undefined;
    if (quotaBridgeRaw && quotaBridgeRaw.token !== undefined) {
      const t = quotaBridgeRaw.token;
      if (typeof t === "string" && t.length >= 32) {
        quotaBridgeToken = t;
      } else {
        bridge.addStartupWarning("quota bridge", "Invalid quotaBridge.token; ignoring it and using the default token resolution.");
      }
    }

    let quotaBridgeHandle: AgyQuotaBridgeHandle | undefined;
    if (quotaBridgeEnabled) {
      try {
        quotaBridgeHandle = await startAgyQuotaBridge({
          getAgyVersion: () => bridge.getAgyVersion(),
          authMethod: typeof rawOpts.authMethod === "string" ? rawOpts.authMethod : undefined,
          resolveAuth: async () => {
            const auth = await bridge.resolveAuth();
            return { authMethod: auth.method, apiKey: auth.apiKey, identity: auth.identity };
          },
          getQuotaPauseReason: (identity) => bridge.checkGlobalBlockReason(identity),
          onQuotaFetched: ({ entries, text, updatedAt }) => emitQuotaUpdated(entries, text, updatedAt),
          port: quotaBridgePort,
          token: quotaBridgeToken,
        });
        bridge.setQuotaBridgeInfo({
          enabled: true,
          active: quotaBridgeHandle.active,
          port: quotaBridgeHandle.port,
          url: quotaBridgeHandle.url,
          requestedPort: quotaBridgeHandle.requestedPort,
          ...(quotaBridgeHandle.requestedPort !== quotaBridgeHandle.port ? { fallback: true } : {}),
        });
      } catch (err) {
        bridge.addStartupWarning("quota bridge", scrubSecrets(err instanceof Error ? err.message : String(err)));
        bridge.setQuotaBridgeInfo({ enabled: true, active: false });
      }
    } else {
      bridge.setQuotaBridgeInfo({ enabled: false, active: false });
    }

    let providerFallbackEnabled = false;

    if (typeof ctx.integration?.transform === "function") {
      await ctx.integration.transform((editor: any) => {
        editor.update(ACP_PROVIDER_ID, (integration: any) => {
          integration.name = "Antigravity Client (ACP)";
        });
        editor.method.update({
          integrationID: ACP_PROVIDER_ID,
          method: { id: "oauth-personal", type: "external", label: "Google login (personal, via agy)" },
        });
        editor.method.update({
          integrationID: ACP_PROVIDER_ID,
          method: { id: "oauth-business", type: "external", label: "Google login (Enterprise / Workspace, via agy)" },
        });
        editor.method.update({
          integrationID: ACP_PROVIDER_ID,
          method: { type: "key", label: "Gemini API key" },
        });
        editor.method.update({
          integrationID: ACP_PROVIDER_ID,
          method: { id: "agent-platform", type: "external", label: "Vertex AI / Agent Platform (ADC)" },
        });
      });
      const migration = await bridge.migrateLegacyIntegrationConnection().catch(() => ({ fallbackEnabled: false }));
      providerFallbackEnabled = migration.fallbackEnabled;
    }

    await bridge.resolveAuth().catch(() => {});

    await ctx.provider.transform((editor: any) => {
      const pricingProvider = bridge.getPricingProviderId();
      const pricingModels = pricingProvider ? editor.get(pricingProvider)?.models : undefined;
      const googleModels = pricingProvider === "google" ? pricingModels : editor.get("google")?.models;
      if (editor.get(ACP_PROVIDER_ID)) editor.remove(ACP_PROVIDER_ID);
      const sourceConnection = bridge.getSourceConnection();
      editor.add({
        info: {
          id: ACP_PROVIDER_ID,
          name: "Antigravity Client (ACP)",
          activation: typeof ctx.integration?.transform === "function" && !providerFallbackEnabled ? "auto" : "enabled",
          integrationID: ACP_PROVIDER_ID,
          package: "aisdk:agy-client",
        },
        models: buildModelEntries(bridge.getModels(), bridgeGeneration, {
          pricingProviderId: pricingProvider,
          pricingModels,
          referenceModels: googleModels,
        }),
        ...(sourceConnection ? { sourceConnection } : {}),
      });
    });

    await bridge.syncConnectionHealth().catch(() => {});

    await ctx.aisdk.hook("sdk", (input: any) => {
      input.sdk = { languageModel: (id: string) => bridge.createLanguageModel(id) };
    }, { providerID: ACP_PROVIDER_ID });

    const isLocalCommandReportMessage = (msg: any): boolean =>
      msg?.role === "user" && Boolean(msg?.metadata?.[ACP_PROVIDER_ID]?.localStatus);

    const hasNonEmptyText = (messages: readonly any[]): boolean =>
      messages.some(
        (msg: any) =>
          Array.isArray(msg?.content) &&
          msg.content.some((part: any) => part?.type === "text" && typeof part.text === "string" && part.text.trim() !== ""),
      );

    await ctx.aisdk.hook("language", (input: any) => {
      input.language = bridge.createLanguageModel(String(input.model.modelID ?? input.model.id));
    }, { providerID: ACP_PROVIDER_ID });

    await ctx.session.hook("context", (input: any) => {
      if (Array.isArray(input?.messages) && input.messages.some(isLocalCommandReportMessage)) {
        input.messages = input.messages.filter((m: any) => !isLocalCommandReportMessage(m));
      }
      if (input.model?.providerID === ACP_PROVIDER_ID) {
        sanitizeForAcpModel(input.messages);
        bridge.setSessionAgent(input.sessionID, String(input.agent ?? "build"));
        bridge.setSessionInstructions(
          input.sessionID,
          extractOpenCodeInstructions(input.system, { cwd: bridge.getSessionCwd(input.sessionID) }),
        );
        bridge.setSessionSkills(input.sessionID, extractOpenCodeSkillEntries(input.system, input.messages));
        bridge.setSessionDate(input.sessionID, extractOpenCodeDate(input.system));
        input.system = [];
        input.tools = {};
      } else {
        sanitizeForNonAcpModel(input.messages);
      }
    });

    await ctx.session.hook("model.request", async (input: any) => {
      input.headers["x-opencode-session-id"] = input.sessionID;
      input.headers["x-opencode-request-kind"] = input.kind;
      input.headers["x-opencode-agent"] = input.agent;
      input.headers["x-opencode-variant"] = input.model?.variant ?? "";
      if (input.kind === "primary" && typeof ctx.session?.get === "function") {
        const raw: any = await Promise.resolve(ctx.session.get({ sessionID: input.sessionID })).catch(() => undefined);
        const session: any = raw?.data && typeof raw.data === "object" ? raw.data : raw;
        const forkID = typeof session?.fork?.sessionID === "string" ? session.fork.sessionID.trim() : "";
        if (forkID) input.headers["x-opencode-fork-session-id"] = forkID;
      }
    }, { providerID: ACP_PROVIDER_ID });

    await ctx.session.hook("compaction", (input: any) => {
      if (Array.isArray(input?.messages) && input.messages.some(isLocalCommandReportMessage)) {
        input.messages = input.messages.filter((m: any) => !isLocalCommandReportMessage(m));
      }
    });

    await ctx.session.hook("generate", (input: any) => {
      if (Array.isArray(input?.messages) && input.messages.some(isLocalCommandReportMessage)) {
        input.messages = input.messages.filter((m: any) => !isLocalCommandReportMessage(m));
      }
    });

    await ctx.session.hook("title", (input: any) => {
      if (Array.isArray(input?.messages) && input.messages.some(isLocalCommandReportMessage)) {
        input.messages = input.messages.filter((m: any) => !isLocalCommandReportMessage(m));
        if (!hasNonEmptyText(input.messages) && input.result === undefined) {
          input.result = "";
        }
      }
    });

    await ctx.session.hook("title", (input: any) => {
      if (input.result !== undefined) return;
      const sid = typeof input.sessionID === "string" && input.sessionID ? input.sessionID : undefined;
      const knownAcpTitle = bridge.getKnownAcpTitle(sid);
      if (knownAcpTitle) {
        input.result = knownAcpTitle;
        return;
      }
      const fallback = summarizeTitleFromMessages(input.messages);
      if (fallback) {
        bridge.markAutoTitle(sid, fallback);
        input.result = fallback;
      }
    }, { providerID: ACP_PROVIDER_ID });

    await ctx.session.hook("compaction", async (input: any) => {
      if (input.result) return;
      const res = await bridge.compactSession(input.sessionID).catch(() => ({ compacted: false, summary: "" }));
      input.result = res.compacted
        ? { summary: res.summary, metadata: { [ACP_PROVIDER_ID]: { localStatus: true, nativeCompacted: true } } }
        : {
            summary: "Antigravity manages conversation context natively inside its ACP session; OpenCode local compaction was skipped.",
            metadata: { [ACP_PROVIDER_ID]: { localStatus: true, compactionSkipped: true } },
          };
    }, { providerID: ACP_PROVIDER_ID });

    await ctx.session.hook("retry", (input: any) => {
      input.decision = { retry: false };
    }, { providerID: ACP_PROVIDER_ID });

    await ctx.session
      .hook("experimental.idle", async (input: any) => {
        const sid = typeof input?.sessionID === "string" ? input.sessionID : "";
        const bgCount = Array.isArray(input?.background) ? input.background.length : 0;
        await bridge.retireIdleChildSession(sid, bgCount).catch(() => {});
      })
      .catch(() => {});

    if (typeof ctx.session?.hook === "function") {
      try {
        await Promise.resolve(
          ctx.session.hook("fork", async (input: any) => {
            const sid = typeof input?.sessionID === "string" ? input.sessionID.trim() : "";
            if (!sid || typeof ctx.session?.get !== "function") return;
            const raw: any = await Promise.resolve(ctx.session.get({ sessionID: sid })).catch(() => undefined);
            const session: any = raw?.data && typeof raw.data === "object" ? raw.data : raw;
            const fork = session?.fork;
            if (!fork || typeof fork !== "object") return;
            const parentID =
              typeof fork.sessionID === "string" && fork.sessionID.trim()
                ? fork.sessionID.trim()
                : typeof fork.parentID === "string" && fork.parentID.trim()
                  ? fork.parentID.trim()
                  : "";
            if (!parentID) return;
            const boundary = fork.boundary && typeof fork.boundary === "object" ? fork.boundary : undefined;
            const dir = session?.location?.directory ?? session?.directory;
            const cwd = typeof dir === "string" ? dir.trim() : "";
            await bridge
              .handleSessionForked(sid, {
                parentID,
                boundary,
                ...(cwd ? { cwd } : {}),
              })
              .catch(() => {});
          }),
        ).catch(() => {});
      } catch {}
    }

    if (typeof ctx.command?.transform === "function") {
      const emitCommandOutput = async (sessionID: any, commandName: string, text: string, resolvedProviderID?: string) => {
        if (typeof sessionID !== "string" || !sessionID) {
          return;
        }
        const providerID = resolvedProviderID ?? (await resolveSessionProviderID(sessionID));
        if (providerID === ACP_PROVIDER_ID && typeof ctx.session?.synthetic === "function") {
          bridge.setPendingCommandReply(sessionID, commandName, text);
          try {
            await ctx.session.synthetic({ sessionID, text: `/${commandName}`, description: `opencode-agy-client /${commandName}`, resume: true });
            return;
          } catch {
            bridge.consumePendingCommandReply(sessionID);
          }
        }
        if (typeof ctx.session?.wait === "function") {
          await Promise.resolve(ctx.session.wait({ sessionID })).catch(() => {});
        }
        const reportText = `/${commandName}\n\n${text}`;
        const reportMeta = { [ACP_PROVIDER_ID]: { localStatus: true, command: commandName } };
        if (typeof ctx.session?.prompt === "function") {
          await Promise.resolve(
            ctx.session.prompt({ sessionID, text: reportText, metadata: reportMeta, delivery: "steer", resume: false }),
          ).catch(() => {});
        } else if (typeof ctx.session?.synthetic === "function") {
          await Promise.resolve(
            ctx.session.synthetic({
              sessionID,
              text: reportText,
              description: `opencode-agy-client /${commandName}`,
              metadata: reportMeta,
              delivery: "steer",
              resume: false,
            }),
          ).catch(() => {});
        }
      };
      const forwardAcpWorkflowCommand = async (input: any, cmd: { readonly name: string; readonly acpCommand: string }) => {
        const sessionID = input?.sessionID;
        if (typeof sessionID !== "string" || !sessionID) return;
        const providerID = await resolveSessionProviderID(sessionID);
        if (providerID !== ACP_PROVIDER_ID) {
          await emitCommandOutput(
            sessionID,
            cmd.name,
            `/${cmd.name} requires an agy-client/* model. Switch this session's model to Antigravity to run /${cmd.acpCommand}.`,
            providerID,
          );
          return;
        }
        const rawArgs =
          typeof input?.prompt?.text === "string"
            ? input.prompt.text
            : typeof input?.text === "string"
              ? input.text
              : typeof input?.arguments === "string"
                ? input.arguments
                : "";
        const trimmedArgs = rawArgs.trim();
        const promptText = trimmedArgs ? `/${cmd.acpCommand} ${trimmedArgs}` : `/${cmd.acpCommand}`;
        const promptInput = input?.prompt && typeof input.prompt === "object" ? input.prompt : undefined;
        const delivery = input?.delivery !== undefined ? { delivery: input.delivery } : {};
        if (typeof ctx.session?.prompt === "function") {
          await ctx.session
            .prompt({ ...promptInput, sessionID, text: promptText, ...delivery })
            .catch(() => {});
          return;
        }
        if (typeof ctx.session?.synthetic === "function") {
          await ctx.session
            .synthetic({ sessionID, text: promptText, description: `opencode-agy-client /${cmd.name}`, resume: true, ...delivery })
            .catch(() => {});
        }
      };
      await ctx.command.transform((editor: any) => {
        editor.add({
          name: "agy-status",
          description: "Show opencode-agy-client runtime, session, and bridge status (pass 'verbose' for diagnostics).",
          execute: async (input: any) => {
            await bridge.resolveAuth().catch(() => {});
            const rawArgs =
              typeof input?.prompt?.text === "string"
                ? input.prompt.text
                : typeof input?.text === "string"
                  ? input.text
                  : typeof input?.arguments === "string"
                    ? input.arguments
                    : "";
            const verbose = /(?:^|\s)(?:--verbose|-v|verbose)(?:\s|$)/i.test(rawArgs.trim());
            if (!websearchProbedAfterSetup) {
              await bridge.refreshCodeModeWebsearchState().catch(() => {});
            }
            await emitCommandOutput(input?.sessionID, "agy-status", bridge.getStatusMarkdown(input?.sessionID, { verbose }));
          },
        });
        editor.add({
          name: "agy-quota",
          description: "Show formatted Antigravity model quota from agy usage.",
          execute: async (input: any) => {
            const auth = await bridge.resolveAuth().catch(() => undefined);
            const block = await bridge.checkGlobalBlockState(auth?.identity).catch(() => ({ kind: "none" as const }));
            let output: string;
            if (block.kind !== "none") {
              output = block.message ?? "Antigravity quota check is paused.";
            } else {
              try {
                const snapshot = await fetchAgyQuotaStructured({
                  authMethod: auth?.method ?? (typeof rawOpts.authMethod === "string" ? rawOpts.authMethod : undefined),
                  apiKey: auth?.apiKey,
                  agyVersion: bridge.getAgyVersion(),
                });
                const text = formatAgyQuotaBuckets(snapshot.buckets);
                const entries = toQuotaV1Payload(snapshot.buckets).entries;
                await emitQuotaUpdated(entries, text);
                output = text;
              } catch (err) {
                output = `Failed to fetch Antigravity quota: ${scrubSecrets(err instanceof Error ? err.message : String(err), auth?.apiKey ? [auth.apiKey] : undefined)}`;
              }
            }
            await emitCommandOutput(input?.sessionID, "agy-quota", output);
          },
        });
        editor.add({
          name: "agy-refresh",
          description: "Refresh the current session's Antigravity ACP session while preserving OpenCode chat history.",
          execute: async (input: any) => {
            if (input?.sessionID) await bridge.resetSession(input.sessionID, { reason: "Refreshed by /agy-refresh" });
            await emitCommandOutput(input?.sessionID, "agy-refresh", "Antigravity ACP session refreshed. Your OpenCode chat history is preserved; the next message will start a fresh ACP session with a handoff of recent turns (up to 64 KB).");
          },
        });
        for (const cmd of ACP_WORKFLOW_COMMANDS) {
          if (typeof editor.get === "function" && editor.get(cmd.name)) continue;
          editor.add({
            name: cmd.name,
            description: cmd.description,
            execute: (input: any) => forwardAcpWorkflowCommand(input, cmd),
          });
        }
      });
    }

    if (typeof ctx.rpc?.register === "function") {
      try {
        rpcRegistration = await ctx.rpc.register(AgyRpc, {
          status: async (input: any) => {
            const sessionID = typeof input?.sessionID === "string" && input.sessionID ? input.sessionID : undefined;
            const verbose = input?.verbose === true;
            if (!websearchProbedAfterSetup) {
              await bridge.refreshCodeModeWebsearchState().catch(() => {});
            }
            const auth = await bridge.resolveAuth().catch(() => undefined);
            const block = await bridge.checkGlobalBlockState(auth?.identity).catch(() => ({ kind: "none" as const }));
            const agyVersion = bridge.getAgyVersion();
            return {
              summary: bridge.getStatusSummary(sessionID, { verbose }),
              markdown: bridge.getStatusMarkdown(sessionID, { verbose }),
              ...(agyVersion ? { agyVersion } : {}),
              modelCount: bridge.getModels().length,
              activeSessionCount: bridge.getActiveSessionCount(),
              apiKeyAuth: bridge.isApiKeyAuth(),
              tui: tuiOptions,
              block,
            };
          },
          quota: async (_input: any, rpcContext: any) => {
            const auth = await bridge.resolveAuth().catch(() => undefined);
            const block = await bridge.checkGlobalBlockState(auth?.identity).catch(() => ({ kind: "none" as const }));
            if (block.kind !== "none") {
              const message = block.message ?? "Antigravity quota check is paused.";
              return rpcContext.error("quota_failed", message, {
                message,
                kind: block.kind,
                ...(block.untilMs !== undefined ? { untilMs: block.untilMs } : {}),
              });
            }
            const authMethod = auth?.method ?? (typeof rawOpts.authMethod === "string" ? rawOpts.authMethod : undefined);
            try {
              const snapshot = await fetchAgyQuotaStructured({
                authMethod,
                apiKey: auth?.apiKey,
                agyVersion: bridge.getAgyVersion(),
                timeoutMs: 10_000,
              });
              const text = formatAgyQuotaBuckets(snapshot.buckets);
              const entries = toQuotaV1Payload(snapshot.buckets).entries.map((entry) => ({
                name: entry.name,
                percentRemaining: entry.percentRemaining,
                label: entry.label,
                ...(entry.resetTimeIso !== undefined ? { resetTimeIso: entry.resetTimeIso } : {}),
              }));
              await emitQuotaUpdated(entries, text);
              return { text, entries };
            } catch (err) {
              const message = scrubSecrets(
                err instanceof Error ? err.message : String(err),
                auth?.apiKey ? [auth.apiKey] : undefined,
              );
              return rpcContext.error("quota_failed", message, { message, kind: "none" });
            }
          },
          reset: async (input: any) => {
            const sessionID = typeof input?.sessionID === "string" ? input.sessionID.trim() : "";
            if (!sessionID) return { reset: false, sessionID };
            await bridge.resetSession(sessionID, { reason: "RPC reset" });
            await rpcRegistration?.events.emit("session_reset", { sessionID }).catch(() => {});
            return { reset: true, sessionID };
          },
        });
      } catch (err) {
        bridge.addStartupWarning("rpc", scrubSecrets(err instanceof Error ? err.message : String(err)));
      }
    }

    const lifecycleAbort = new AbortController();
    let resumeTimer: ReturnType<typeof setTimeout> | undefined;
    let disposePromise: Promise<void> | undefined;
    const reconnectDelays = [250, 1_000, 3_000, 5_000] as const;
    const disposePlugin = (opts?: { readonly allowHandover?: boolean }): Promise<void> => {
      const allowHandover = opts?.allowHandover === true && !isTempDirectory(ctx.location?.directory);
      if (disposePromise) {
        if (opts?.allowHandover === false && typeof ctx.location?.directory === "string") {
          return disposePromise.then(() => clearReloadHandoverForLocation(ctx.location.directory).catch(() => {}));
        }
        return disposePromise;
      }
      stopped = true;
      if (resumeTimer) clearTimeout(resumeTimer);
      lifecycleAbort.abort();
      disposePromise = (async () => {
        await mcpTransformRegistration?.dispose?.().catch(() => {});
        await rpcRegistration?.dispose().catch(() => {});
        await subagentBroker?.dispose().catch(() => {});
        await bridge.disposeAll({ allowHandover });
        if (!allowHandover && typeof ctx.location?.directory === "string") {
          await clearReloadHandoverForLocation(ctx.location.directory).catch(() => {});
        }
        await quotaBridgeHandle?.close().catch(() => {});
      })();
      return disposePromise;
    };
    const normalizeLocationDir = (dir: unknown): string | undefined => {
      if (typeof dir !== "string" || !dir.trim()) return undefined;
      const resolved = path.resolve(dir.trim());
      return process.platform === "win32" ? resolved.toLowerCase() : resolved;
    };
    const normalizeWorkspaceId = (loc: any): string | undefined => {
      const raw = loc?.workspaceID ?? loc?.workspace;
      return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
    };
    const currentLocationDir = normalizeLocationDir(ctx.location?.directory);
    const currentWorkspaceId = normalizeWorkspaceId(ctx.location);
    const matchesCurrentLocation = (eventLocation: any): boolean => {
      if (!eventLocation || typeof eventLocation !== "object") return false;
      const evtDir = normalizeLocationDir(eventLocation.directory);
      if (!evtDir || !currentLocationDir || evtDir !== currentLocationDir) return false;
      return normalizeWorkspaceId(eventLocation) === currentWorkspaceId;
    };
    if (typeof ctx.event?.subscribe === "function") {
      void (async () => {
        let attempt = 0;
        while (!stopped && !lifecycleAbort.signal.aborted) {
          let received = false;
          try {
            const events = ctx.event.subscribe({
              types: [
                "agent.updated", "model.updated", "provider.updated", "config.updated", "websearch.updated",
                "credential.switched", "credential.updated",
                "session.execution.interrupted", "session.execution.failed", "session.deleted", "session.archived",
                "session.model.selected", "session.agent.selected", "session.renamed", "session.revert.staged", "session.revert.cleared",
                "session.revert.committed", "session.forked", "session.moved",
                "form.replied", "form.cancelled", "mcp.status.changed", "location.shutdown",
              ],
              signal: lifecycleAbort.signal,
            });
            for await (const evt of events) {
              if (stopped || lifecycleAbort.signal.aborted) break;
              if (evt.type === "location.shutdown") {
                received = true;
                if (matchesCurrentLocation(evt?.location)) {
                  void disposePlugin({ allowHandover: false });
                  break;
                }
                continue;
              }
              if (evt.type === "websearch.updated") {
                received = true;
                if (Date.now() >= ignoreWebsearchEventsUntil) {
                  await bridge.refreshCodeModeWebsearchState().catch(() => {});
                }
                continue;
              }
              if (evt.type === "agent.updated" || evt.type === "model.updated" || evt.type === "provider.updated" || evt.type === "config.updated") {
                received = true;
                await subagentBroker?.handleEvent(evt).catch(() => {});
                if (evt.type === "config.updated") {
                  await bridge.refreshCodeModeWebsearchState().catch(() => {});
                }
                continue;
              }
              if (evt.type === "mcp.status.changed") {
                received = true;
                await bridge.reconcileCodeModeMcpClients().catch(() => {});
                const serverName = typeof evt?.data?.server === "string" ? evt.data.server.trim() : "";
                bridge.invalidateCodeModeMcpTools(serverName || undefined);
                continue;
              }
              if (evt.type === "form.replied" || evt.type === "form.cancelled") {
                received = true;
                try {
                  bridge.handleFormEvent(evt);
                } catch {}
                continue;
              }
              if (evt.type === "credential.switched" || evt.type === "credential.updated") {
                received = true;
                const integrationID = typeof evt?.data?.integrationID === "string" ? evt.data.integrationID : undefined;
                const reloadedByCredentialChange = await bridge.handleCredentialChanged(integrationID).catch(() => false);
                if (providerFallbackEnabled) {
                  const activeConn = await ctx.integration?.connection?.active?.(ACP_PROVIDER_ID).catch(() => undefined);
                  if (activeConn) {
                    providerFallbackEnabled = false;
                    if (!reloadedByCredentialChange) await ctx.provider.reload().catch(() => {});
                  }
                }
                continue;
              }
              const sid = evt?.data?.sessionID;
              if (typeof sid !== "string" || !sid) continue;
              received = true;
              try {
                await subagentBroker?.handleEvent(evt);
                if (evt.type === "session.deleted") await bridge.deleteSession(sid);
                else if (evt.type === "session.archived") await bridge.disposeSessionProcess(sid);
                else if (evt.type === "session.model.selected" && evt?.data?.model?.providerID !== ACP_PROVIDER_ID) {
                  await bridge.disposeSessionProcess(sid);
                } else if (evt.type === "session.renamed") bridge.handleSessionRenamed(sid, evt?.data?.title);
                else if (evt.type === "session.revert.staged") bridge.markRevertStaged(sid, true);
                else if (evt.type === "session.revert.cleared") bridge.markRevertStaged(sid, false);
                else if (evt.type === "session.revert.committed") await bridge.handleRevertCommitted(sid);
                else if (evt.type === "session.forked") await bridge.handleSessionForked(sid, evt?.data);
                else if (evt.type === "session.moved") await bridge.handleSessionMoved(sid, evt?.data?.location?.directory);
                else if ((evt.type === "session.execution.interrupted" || evt.type === "session.execution.failed") && bridge.hasSession(sid)) {
                  await bridge.handleInterrupt(sid, evt.type === "session.execution.interrupted" ? "Interrupted by user" : "Session execution failed");
                }
              } catch {}
            }
            if (received) attempt = 0;
          } catch {}
          if (stopped || lifecycleAbort.signal.aborted) break;
          const ms = reconnectDelays[Math.min(attempt, reconnectDelays.length - 1)];
          attempt = Math.min(attempt + 1, reconnectDelays.length - 1);
          await new Promise<void>((resolve) => {
            if (lifecycleAbort.signal.aborted) return resolve();
            const timer = setTimeout(() => { lifecycleAbort.signal.removeEventListener("abort", finish); resolve(); }, ms);
            const finish = () => { clearTimeout(timer); resolve(); };
            timer.unref?.();
            lifecycleAbort.signal.addEventListener("abort", finish, { once: true });
          });
        }
      })();
    }

    resumeTimer = setTimeout(() => {
      if (stopped) return;
      void Promise.allSettled([subagentBroker?.restoreInterruptedRuns(), bridge.resumeInterruptedTurns()]);
    }, 300);
    resumeTimer.unref?.();

    if (bridge.canStartEmptyCatalogProbe()) {
      queueMicrotask(() => {
        if (stopped) return;
        void bridge.maybeStartEmptyCatalogProbe().catch(() => {});
      });
    }

    setupComplete = true;
    return () => disposePlugin({ allowHandover: !isTempDirectory(ctx.location?.directory) });
  },
});
