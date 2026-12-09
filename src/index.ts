import path from "node:path";
import type { AcpDiscoveredModel } from "./acp-client.js";
import type { McpForwardOptions } from "./code-mode-config.js";
import { SubagentBroker } from "./subagent-broker.js";
import { fetchAgyQuota, scrubSecrets } from "./binary.js";
import { startAgyQuotaBridge, type AgyQuotaBridgeHandle } from "./quota-bridge.js";
import {
  ACP_PROVIDER_ID,
  defaultContextLimitForModel,
  PLUGIN_ID,
  sanitizeForAcpModel,
  sanitizeForNonAcpModel,
  summarizeTitleFromMessages,
} from "./prompt-guard.js";
import { AgySessionBridge } from "./session-bridge.js";

const LOCAL_COMMAND_SESSION_HEADER = "x-opencode-agy-local-session-id";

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

function buildModelEntries(models: readonly AcpDiscoveredModel[], bridgeGeneration: string): any[] {
  return models.map((m) => {
    const context =
      typeof m.contextLimit === "number" && Number.isFinite(m.contextLimit) && m.contextLimit > 0
        ? Math.trunc(m.contextLimit)
        : defaultContextLimitForModel(m.id);
    const output = Math.min(65_536, Math.max(1, Math.floor(context / 2)));
    return {
      id: m.id,
      modelID: m.id,
      providerID: ACP_PROVIDER_ID,
      type: "chat",
      family: m.family ?? m.id,
      name: m.name,
      package: "aisdk:agy-client",
      settings: { opencodeAgyClientBridgeGeneration: bridgeGeneration },
      capabilities: { tools: true, temperature: false, input: ["text", "image", "pdf"], output: ["text"] },
      variants: m.variants.map((v) => ({ id: v.id })),
      time: { released: 0 },
      cost: [],
      status: "active",
      enabled: true,
      limit: { context, input: Math.max(0, context - output), output },
    };
  });
}

export default {
  id: PLUGIN_ID,
  async setup(ctx: any) {
    const bridgeGeneration = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const rawOpts = ctx.options && typeof ctx.options === "object" ? ctx.options : {};
    const codeMode =
      rawOpts.codeMode === false
        ? { enabled: false }
        : rawOpts.codeMode && typeof rawOpts.codeMode === "object"
          ? rawOpts.codeMode
          : undefined;
    let openCodeMcpServers: ReadonlyArray<readonly [string, any]> = [];
    const refreshOpenCodeMcpServers = async () => {
      if (typeof ctx.mcp?.transform !== "function") return;
      await ctx.mcp
        .transform((editor: any) => {
          openCodeMcpServers = editor.list();
        })
        .catch(() => {});
    };
    await refreshOpenCodeMcpServers();
    const mcpForward: McpForwardOptions | undefined =
      rawOpts.mcpForward && typeof rawOpts.mcpForward === "object" ? (rawOpts.mcpForward as McpForwardOptions) : undefined;
    let subagentBroker: SubagentBroker | undefined;
    let subagentWarning: string | undefined;
    try {
      subagentBroker = new SubagentBroker(
        ctx,
        ctx.location.directory,
        rawOpts.subagents === false ? { enabled: false } : rawOpts.subagents ?? {},
      );
      await subagentBroker.hydrateReloadCancelledChildren().catch(() => {});
    } catch (error) {
      subagentWarning = error instanceof Error ? error.message : String(error);
    }

    const bridge = new AgySessionBridge(ctx, ctx.location.directory, {
      authMethod: typeof rawOpts.authMethod === "string" ? rawOpts.authMethod : undefined,
      codeMode,
      mcpForward,
      getOpenCodeMcpServers: () => openCodeMcpServers,
      subagentBroker,
      subagentWarning,
    });
    await bridge.hydrateCatalog().catch((err) => {
      bridge.addStartupWarning("model catalog", scrubSecrets(err instanceof Error ? err.message : String(err)));
    });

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
          resolveAuth: async () => { const auth = await bridge.resolveAuth(); return { authMethod: auth.method, apiKey: auth.apiKey }; },
          cwd: ctx.location.directory,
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

    await ctx.provider.transform((editor: any) => {
      if (editor.get(ACP_PROVIDER_ID)) editor.remove(ACP_PROVIDER_ID);
      editor.add({
        info: {
          id: ACP_PROVIDER_ID,
          name: "Antigravity Client (ACP)",
          activation: typeof ctx.integration?.transform === "function" && !providerFallbackEnabled ? "auto" : "enabled",
          integrationID: ACP_PROVIDER_ID,
          package: "aisdk:agy-client",
        },
        models: buildModelEntries(bridge.getModels(), bridgeGeneration),
      });
    });

    await bridge.syncConnectionHealth().catch(() => {});

    await ctx.aisdk.hook("sdk", (input: any) => {
      input.sdk = { languageModel: (id: string) => bridge.createLanguageModel(id) };
    }, { providerID: ACP_PROVIDER_ID });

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

    const stripLocalCommandHeader = (options: any): { readonly options: any; readonly sessionID?: string } => {
      if (!options || typeof options !== "object" || !options.headers || typeof options.headers !== "object") {
        return { options };
      }
      let sessionID: string | undefined;
      let found = false;
      const headers: Record<string, any> = {};
      for (const [key, value] of Object.entries(options.headers)) {
        if (key.toLowerCase() === LOCAL_COMMAND_SESSION_HEADER.toLowerCase()) {
          found = true;
          if (typeof value === "string" && value.trim()) sessionID = value.trim();
          continue;
        }
        headers[key] = value;
      }
      if (!found) return { options, sessionID };
      return { options: { ...options, headers }, sessionID };
    };

    const languageProxies = new WeakMap<object, object>();
    const proxyLanguages = new WeakSet<object>();
    const wrapLanguageForLocalCommands = (language: any): any => {
      if (!language || typeof language !== "object") return language;
      if (proxyLanguages.has(language)) return language;
      const existing = languageProxies.get(language);
      if (existing) return existing;
      const proxy = new Proxy(language, {
        get(target: any, prop: string | symbol) {
          const value = Reflect.get(target, prop, target);
          if (prop === "doStream" && typeof value === "function") {
            const origDoStream = value;
            return async (options: any, ...rest: any[]) => {
              const { options: nextOptions, sessionID } = stripLocalCommandHeader(options);
              if (sessionID) {
                const pendingReply = bridge.consumePendingCommandReply(sessionID, options?.prompt);
                if (pendingReply !== undefined) {
                  return { stream: bridge.createLocalCommandStream(pendingReply) };
                }
              }
              return origDoStream.call(target, nextOptions, ...rest);
            };
          }
          if (prop === "doGenerate" && typeof value === "function") {
            const origDoGenerate = value;
            return async (options: any, ...rest: any[]) => {
              const { options: nextOptions } = stripLocalCommandHeader(options);
              return origDoGenerate.call(target, nextOptions, ...rest);
            };
          }
          if (typeof value === "function") return value.bind(target);
          return value;
        },
      });
      languageProxies.set(language, proxy);
      proxyLanguages.add(proxy);
      return proxy;
    };

    await ctx.aisdk.hook("language", (input: any) => {
      input.language = bridge.createLanguageModel(String(input.model.modelID ?? input.model.id));
    }, { providerID: ACP_PROVIDER_ID });

    await ctx.aisdk.hook("language", (input: any) => {
      if (input?.model?.providerID === ACP_PROVIDER_ID) return;
      if (!input?.language || typeof input.language !== "object") return;
      input.language = wrapLanguageForLocalCommands(input.language);
    });

    await ctx.session.hook("context", (input: any) => {
      if (input.model?.providerID === ACP_PROVIDER_ID) {
        sanitizeForAcpModel(input.messages);
        bridge.setSessionAgent(input.sessionID, String(input.agent ?? "build"));
        input.system = [];
        input.tools = {};
      } else {
        sanitizeForNonAcpModel(input.messages);
      }
    });

    await ctx.session.hook("model.request", (input: any) => {
      input.headers["x-opencode-session-id"] = input.sessionID;
      input.headers["x-opencode-request-kind"] = input.kind;
      input.headers["x-opencode-agent"] = input.agent;
      input.headers["x-opencode-variant"] = input.model?.variant ?? "";
    }, { providerID: ACP_PROVIDER_ID });

    await ctx.session.hook("model.request", (input: any) => {
      if (input?.kind !== "primary") return;
      const sid = typeof input?.sessionID === "string" ? input.sessionID.trim() : "";
      if (!sid || !bridge.hasPendingCommandReply(sid)) return;
      if (!input.headers || typeof input.headers !== "object") input.headers = {};
      input.headers[LOCAL_COMMAND_SESSION_HEADER] = sid;
    });

    await ctx.session.hook("title", (input: any) => {
      if (input.result) return;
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

    if (typeof ctx.command?.transform === "function") {
      const emitCommandOutput = async (sessionID: any, commandName: string, text: string) => {
        if (typeof sessionID !== "string" || !sessionID || typeof ctx.session?.synthetic !== "function") {
          return;
        }
        bridge.setPendingCommandReply(sessionID, commandName, text);
        try {
          await ctx.session.synthetic({ sessionID, text: `/${commandName}`, description: `opencode-agy-client /${commandName}`, resume: true });
        } catch {
          bridge.consumePendingCommandReply(sessionID);
          await ctx.session
            .synthetic({
              sessionID,
              text: `/${commandName}\n\n${text}`,
              description: `opencode-agy-client /${commandName}`,
              metadata: { [ACP_PROVIDER_ID]: { localStatus: true, command: commandName } },
              resume: false,
            })
            .catch(() => {});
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
        if (typeof ctx.session?.prompt === "function") {
          const extras: Record<string, unknown> = {};
          if (Array.isArray(input?.prompt?.files) && input.prompt.files.length > 0) extras.files = input.prompt.files;
          if (Array.isArray(input?.prompt?.agents) && input.prompt.agents.length > 0) extras.agents = input.prompt.agents;
          if (Array.isArray(input?.prompt?.skills) && input.prompt.skills.length > 0) extras.skills = input.prompt.skills;
          await ctx.session.prompt({ sessionID, text: promptText, ...extras }).catch(() => {});
          return;
        }
        if (typeof ctx.session?.synthetic === "function") {
          await ctx.session
            .synthetic({ sessionID, text: promptText, description: `opencode-agy-client /${cmd.name}`, resume: true })
            .catch(() => {});
        }
      };
      await ctx.command.transform((editor: any) => {
        editor.add({
          name: "agy-status",
          description: "Show opencode-agy-client ACP session, process, model catalog, and cooldown status.",
          execute: async (input: any) => {
            await bridge.resolveAuth().catch(() => {});
            await emitCommandOutput(input?.sessionID, "agy-status", bridge.getStatusSummary(input?.sessionID));
          },
        });
        editor.add({
          name: "agy-quota",
          description: "Show formatted Antigravity model quota from agy usage.",
          execute: async (input: any) => {
            const auth = await bridge.resolveAuth().catch(() => undefined);
            const output = await fetchAgyQuota({
              authMethod: auth?.method ?? (typeof rawOpts.authMethod === "string" ? rawOpts.authMethod : undefined),
              apiKey: auth?.apiKey,
              cwd: ctx.location.directory,
              agyVersion: bridge.getAgyVersion(),
            }).catch((err) => `Failed to fetch Antigravity quota: ${scrubSecrets(err instanceof Error ? err.message : String(err), auth?.apiKey ? [auth.apiKey] : undefined)}`);
            await emitCommandOutput(input?.sessionID, "agy-quota", output);
          },
        });
        editor.add({
          name: "agy-reset",
          description: "Reset the current session's Antigravity ACP process and stored ACP session ID.",
          execute: async (input: any) => {
            if (input?.sessionID) await bridge.resetSession(input.sessionID, { reason: "Reset by /agy-reset" });
            await emitCommandOutput(input?.sessionID, "agy-reset", "Antigravity ACP session reset. The next message will start a new ACP session.");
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

    const lifecycleAbort = new AbortController();
    let stopped = false;
    let resumeTimer: ReturnType<typeof setTimeout> | undefined;
    let disposePromise: Promise<void> | undefined;
    const reconnectDelays = [250, 1_000, 3_000, 5_000] as const;
    const disposePlugin = (): Promise<void> => {
      if (disposePromise) return disposePromise;
      stopped = true;
      if (resumeTimer) clearTimeout(resumeTimer);
      lifecycleAbort.abort();
      disposePromise = (async () => {
        await bridge.disposeAll();
        await quotaBridgeHandle?.close().catch(() => {});
        await subagentBroker?.dispose().catch(() => {});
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
                "credential.switched", "credential.updated",
                "session.execution.interrupted", "session.execution.failed", "session.deleted", "session.archived",
                "session.model.selected", "session.renamed", "session.revert.staged", "session.revert.cleared",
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
                  void disposePlugin();
                  break;
                }
                continue;
              }
              if (evt.type === "mcp.status.changed") {
                received = true;
                await refreshOpenCodeMcpServers();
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
                await bridge.handleCredentialChanged(integrationID).catch(() => {});
                if (providerFallbackEnabled) {
                  const activeConn = await ctx.integration?.connection?.active?.(ACP_PROVIDER_ID).catch(() => undefined);
                  if (activeConn) {
                    providerFallbackEnabled = false;
                    await ctx.provider.reload().catch(() => {});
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
      void (async () => {
        await subagentBroker?.restoreInterruptedRuns().catch(() => {});
        await bridge.resumeInterruptedTurns().catch(() => {});
      })();
    }, 300);
    resumeTimer.unref?.();

    return disposePlugin;
  },
};
