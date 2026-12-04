import type { AcpDiscoveredModel } from "./acp-client.js";
import type { McpForwardOptions } from "./code-mode-config.js";
import { DelegationBroker } from "./delegate-broker.js";
import {
  AGY_TOOL_SCHEMA,
  HeadlessAgyError,
  fetchAgyQuota,
  runAgyHeadless,
  scrubSecrets,
} from "./headless-runner.js";
import {
  ACP_PROVIDER_ID,
  sanitizeForAcpModel,
  sanitizeForNonAcpModel,
  summarizeTitleFromMessages,
} from "./prompt-guard.js";
import { AgySessionBridge } from "./session-bridge.js";

function buildModelEntries(
  models: readonly AcpDiscoveredModel[],
  bridgeGeneration: string,
): any[] {
  return models.map((m) => ({
    id: m.id,
    modelID: m.id,
    providerID: ACP_PROVIDER_ID,
    type: "chat",
    family: m.family ?? m.id,
    name: m.name,
    package: "aisdk:opencode-agy-client",
    settings: { opencodeAgyClientBridgeGeneration: bridgeGeneration },
    capabilities: {
      tools: true,
      input: ["text", "image", "pdf"],
      output: ["text"],
    },
    variants: m.variants.map((v) => ({ id: v.id })),
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    limit: {
      context: m.id.toLowerCase().includes("claude") ? 1_000_000 : 1_048_576,
      output: 65536,
    },
  }));
}

export default {
  id: ACP_PROVIDER_ID,
  async setup(ctx: any) {
    const bridgeGeneration = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const rawOpts = ctx.options && typeof ctx.options === "object" ? ctx.options : {};
    const defaultSandbox = typeof rawOpts.sandbox === "boolean" ? rawOpts.sandbox : true;
    const maxConcurrency =
      typeof rawOpts.maxHeadlessConcurrency === "number" && rawOpts.maxHeadlessConcurrency > 0
        ? rawOpts.maxHeadlessConcurrency
        : undefined;
    const rawCodeMode = rawOpts.codeMode;
    const codeMode =
      rawCodeMode === false
        ? { enabled: false }
        : rawCodeMode && typeof rawCodeMode === "object"
          ? rawCodeMode
          : undefined;
    let openCodeMcpServers: ReadonlyArray<readonly [string, any]> = [];
    if (typeof ctx.mcp?.transform === "function") {
      await ctx.mcp.transform((editor: any) => {
        openCodeMcpServers = editor.list();
      });
    }
    const prewarm = typeof rawOpts.prewarm === "boolean" ? rawOpts.prewarm : undefined;
    const mcpForward: McpForwardOptions | undefined =
      rawOpts.mcpForward && typeof rawOpts.mcpForward === "object"
        ? (rawOpts.mcpForward as McpForwardOptions)
        : Array.isArray(rawOpts.forwardMcpServers)
          ? { allow: rawOpts.forwardMcpServers }
          : undefined;
    const rawDelegate = rawOpts.delegate;
    let delegateBroker: DelegationBroker | undefined;
    let delegateWarning: string | undefined;
    try {
      delegateBroker = new DelegationBroker(
        ctx,
        ctx.location.directory,
        rawDelegate === false ? { enabled: false } : rawDelegate ?? {},
      );
    } catch (error) {
      delegateWarning = error instanceof Error ? error.message : String(error);
    }
    const bridge = new AgySessionBridge(ctx, ctx.location.directory, {
      idleTimeoutMs:
        typeof rawOpts.idleTimeoutMs === "number" && Number.isFinite(rawOpts.idleTimeoutMs)
          ? rawOpts.idleTimeoutMs
          : undefined,
      authMethod: typeof rawOpts.authMethod === "string" ? rawOpts.authMethod : undefined,
      permissionMode:
        rawOpts.permissionMode === "canonical" || rawOpts.permissionMode === "namespaced"
          ? rawOpts.permissionMode
          : undefined,
      agentModeMap:
        rawOpts.agentModeMap && typeof rawOpts.agentModeMap === "object"
          ? (rawOpts.agentModeMap as Record<string, string>)
          : undefined,
      codeMode,
      mcpForward,
      getOpenCodeMcpServers: () => openCodeMcpServers,
      prewarm,
      delegateBroker,
      delegateWarning,
    });

    const cacheStatus = await bridge.loadCachedModels();

    await ctx.provider.transform((editor: any) => {
      if (editor.get(ACP_PROVIDER_ID)) {
        editor.remove(ACP_PROVIDER_ID);
      }
      editor.add({
        info: {
          id: ACP_PROVIDER_ID,
          name: "Antigravity Client (ACP)",
          activation: "enabled",
          package: "aisdk:opencode-agy-client",
        },
        models: buildModelEntries(bridge.getModels(), bridgeGeneration),
      });
    });

    await ctx.aisdk.hook(
      "sdk",
      (input: any) => {
        input.sdk = {
          languageModel: (id: string) => bridge.createLanguageModel(id),
        };
      },
      { providerID: ACP_PROVIDER_ID },
    );

    await ctx.aisdk.hook(
      "language",
      (input: any) => {
        const id = String(input.model.modelID ?? input.model.id);
        input.language = bridge.createLanguageModel(id);
      },
      { providerID: ACP_PROVIDER_ID },
    );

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

    await ctx.session.hook(
      "model.request",
      (input: any) => {
        input.headers["x-opencode-session-id"] = input.sessionID;
        input.headers["x-opencode-request-kind"] = input.kind;
        input.headers["x-opencode-agent"] = input.agent;
        input.headers["x-opencode-variant"] = input.model?.variant ?? "";
      },
      { providerID: ACP_PROVIDER_ID },
    );

    await ctx.session.hook(
      "title",
      (input: any) => {
        if (input.result) return;
        const derived = summarizeTitleFromMessages(input.messages);
        if (derived) input.result = derived;
      },
      { providerID: ACP_PROVIDER_ID },
    );

    await ctx.session.hook(
      "compaction",
      async (input: any) => {
        if (input.result) return;
        const res = await bridge
          .compactSession(input.sessionID)
          .catch(() => ({ compacted: false, summary: "" }));
        if (res.compacted) {
          input.result = {
            summary: res.summary,
            metadata: {
              [ACP_PROVIDER_ID]: { localStatus: true, nativeCompacted: true },
            },
          };
          return;
        }
        input.result = {
          summary:
            "Antigravity manages conversation context natively inside its ACP session; OpenCode local compaction was skipped.",
          metadata: {
            [ACP_PROVIDER_ID]: { localStatus: true, compactionSkipped: true },
          },
        };
      },
      { providerID: ACP_PROVIDER_ID },
    );

    await ctx.session.hook(
      "retry",
      (input: any) => {
        input.decision = { retry: false };
      },
      { providerID: ACP_PROVIDER_ID },
    );

    if (typeof ctx.tool?.transform === "function") {
      await ctx.tool.transform((editor: any) => {
        if (editor.get("agy")) {
          editor.remove("agy");
        }
        editor.add({
          name: "agy",
          description:
            "Delegate a scoped task to unmodified Antigravity CLI (`agy`) as a headless subagent. " +
            "Runs with `--sandbox` and `--disable-slash-commands` by default and restricts `dir` to the workspace root.",
          input: AGY_TOOL_SCHEMA,
          execute: async (input: any, toolCtx: any) => {
            try {
              const result = await runAgyHeadless(
                {
                  prompt: input.prompt,
                  model: input.model,
                  dir: input.dir,
                  timeout: input.timeout,
                  sandbox: input.sandbox,
                  defaultSandbox,
                  effort: input.effort,
                  mode: input.mode,
                  jsonSchema: input.jsonSchema,
                  disableSlashCommands: input.disableSlashCommands,
                  continue: input.continue,
                  conversation: input.conversation,
                  signal: toolCtx?.signal,
                  onProgress:
                    typeof toolCtx?.progress === "function"
                      ? (u) => toolCtx.progress({ agy: u })
                      : undefined,
                  cooldownCheck: (m) => bridge.checkCooldown(m),
                  onUpstreamError: (msg, m) => bridge.recordExternalError(msg, m),
                  maxConcurrency,
                },
                ctx.location.directory,
              );
              return {
                content: result.content,
                metadata: result.metadata,
              };
            } catch (err) {
              const code = err instanceof HeadlessAgyError ? err.code : "INVALID_ARGUMENT";
              const msg = scrubSecrets(err instanceof Error ? err.message : String(err));
              return {
                content: `${code}: ${msg}`,
                metadata: {
                  error: true,
                  code,
                },
              };
            }
          },
        });
      });
    }

    if (typeof ctx.command?.transform === "function") {
      const emitCommandOutput = async (sessionID: any, commandName: string, text: string) => {
        if (
          typeof sessionID !== "string" ||
          !sessionID ||
          typeof ctx.session?.get !== "function" ||
          typeof ctx.session?.synthetic !== "function"
        ) {
          return;
        }
        const info = await ctx.session.get({ sessionID }).catch(() => undefined);
        const providerID = info?.model?.providerID ?? info?.data?.model?.providerID;
        if (providerID === ACP_PROVIDER_ID) {
          bridge.setPendingCommandReply(sessionID, text);
          await ctx.session
            .synthetic({
              sessionID,
              text: `/${commandName}`,
              description: `opencode-agy-client /${commandName}`,
              resume: true,
            })
            .catch(() => {
              bridge.consumePendingCommandReply(sessionID);
            });
          return;
        }
        await ctx.session
          .synthetic({
            sessionID,
            text: `/${commandName}\n\n${text}`,
            description: `opencode-agy-client /${commandName}`,
            metadata: {
              [ACP_PROVIDER_ID]: { localStatus: true, command: commandName },
            },
            resume: false,
          })
          .catch(() => {});
      };
      await ctx.command.transform((editor: any) => {
        editor.add({
          name: "agy-status",
          description: "Show opencode-agy-client ACP session, process, model catalog, and cooldown status.",
          execute: async (input: any) => {
            await emitCommandOutput(input?.sessionID, "agy-status", bridge.getStatusSummary());
          },
        });
        editor.add({
          name: "agy-quota",
          description: "Show formatted Antigravity model quota from agy usage --json.",
          execute: async (input: any) => {
            let output: string;
            try {
              output = await fetchAgyQuota({
                authMethod: typeof rawOpts.authMethod === "string" ? rawOpts.authMethod : undefined,
                cwd: ctx.location.directory,
              });
            } catch (err) {
              const msg = scrubSecrets(err instanceof Error ? err.message : String(err));
              output = `Failed to fetch Antigravity quota: ${msg}`;
            }
            await emitCommandOutput(input?.sessionID, "agy-quota", output);
          },
        });
        editor.add({
          name: "agy-refresh",
          description: "Refresh the opencode-agy-client model catalog from agy acp.",
          execute: async (input: any) => {
            await bridge.refreshModelsInBackground(true);
            await emitCommandOutput(
              input?.sessionID,
              "agy-refresh",
              `opencode-agy-client model catalog refreshed (${bridge.getModels().length} models).`,
            );
          },
        });
        editor.add({
          name: "agy-reset",
          description: "Reset the current session's Antigravity ACP process and stored ACP session ID.",
          execute: async (input: any) => {
            if (input?.sessionID) {
              await bridge.resetSession(input.sessionID, { reason: "Reset by /agy-reset" });
            }
            await emitCommandOutput(
              input?.sessionID,
              "agy-reset",
              "Antigravity ACP session reset. The next message will start a new ACP session.",
            );
          },
        });
      });
    }

    if (cacheStatus.stale) {
      void bridge.refreshModelsInBackground().catch(() => {});
    }

    const lifecycleAbort = new AbortController();
    let stopped = false;
    const waitForReconnect = (ms: number): Promise<void> =>
      new Promise((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = () => {
          if (timer) clearTimeout(timer);
          lifecycleAbort.signal.removeEventListener("abort", finish);
          resolve();
        };
        if (lifecycleAbort.signal.aborted) {
          resolve();
          return;
        }
        timer = setTimeout(finish, ms);
        timer.unref?.();
        lifecycleAbort.signal.addEventListener("abort", finish, { once: true });
      });
    const reconnectDelays = [250, 1_000, 3_000, 5_000] as const;
    if (typeof ctx.event?.subscribe === "function") {
      void (async () => {
        let attempt = 0;
        while (!stopped && !lifecycleAbort.signal.aborted) {
          let received = false;
          try {
            const events = ctx.event.subscribe({
              types: [
                "session.execution.interrupted",
                "session.execution.failed",
                "session.deleted",
                "session.archived",
                "session.model.selected",
                "session.agent.selected",
                "session.renamed",
                "session.revert.staged",
                "session.revert.cleared",
                "session.revert.committed",
                "session.forked",
                "session.moved",
              ],
              signal: lifecycleAbort.signal,
            });
            for await (const evt of events) {
              if (stopped || lifecycleAbort.signal.aborted) break;
              const sid = evt?.data?.sessionID;
              if (typeof sid !== "string" || sid.length === 0) {
                continue;
              }
              received = true;
              try {
                await delegateBroker?.handleEvent(evt);
                if (evt.type === "session.deleted") {
                  await bridge.deleteSession(sid);
                } else if (evt.type === "session.archived") {
                  await bridge.disposeSessionProcess(sid);
                } else if (evt.type === "session.model.selected") {
                  if (evt?.data?.model?.providerID !== ACP_PROVIDER_ID) {
                    await bridge.disposeSessionProcess(sid);
                  } else {
                    void bridge.warmSession(sid).catch(() => {});
                  }
                } else if (evt.type === "session.renamed") {
                  bridge.handleSessionRenamed(sid, evt?.data?.title);
                } else if (evt.type === "session.revert.staged") {
                  bridge.markRevertStaged(sid, true);
                } else if (evt.type === "session.revert.cleared") {
                  bridge.markRevertStaged(sid, false);
                } else if (evt.type === "session.revert.committed") {
                  await bridge.resetSession(sid, { reason: "Session reverted" });
                } else if (evt.type === "session.forked") {
                  const parentId = evt?.data?.parentID;
                  if (typeof parentId === "string" && parentId.length > 0) {
                    await bridge.forkSession(parentId, sid);
                  } else {
                    await bridge.resetSession(sid, { reason: "Session forked" });
                  }
                } else if (evt.type === "session.moved") {
                  await bridge.handleSessionMoved(sid, evt?.data?.location?.directory);
                } else if (
                  (evt.type === "session.execution.interrupted" ||
                    evt.type === "session.execution.failed") &&
                  bridge.hasSession(sid)
                ) {
                  await bridge.handleInterrupt(
                    sid,
                    evt.type === "session.execution.interrupted"
                      ? "Interrupted by user"
                      : "Session execution failed",
                  );
                }
              } catch {}
            }
            if (received) attempt = 0;
          } catch {}
          if (stopped || lifecycleAbort.signal.aborted) break;
          const delay = reconnectDelays[Math.min(attempt, reconnectDelays.length - 1)];
          attempt = Math.min(attempt + 1, reconnectDelays.length - 1);
          await waitForReconnect(delay);
        }
      })();
    }

    return async () => {
      stopped = true;
      lifecycleAbort.abort();
      await bridge.disposeAll();
      await delegateBroker?.dispose().catch(() => {});
    };
  },
};
