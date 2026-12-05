import type { AcpDiscoveredModel } from "./acp-client.js";
import type { McpForwardOptions } from "./code-mode-config.js";
import {
  DELEGATE_DEFAULT_MODEL,
  DelegationBroker,
  normalizeDelegateOptions,
  type DelegateModel,
} from "./delegate-broker.js";
import { fetchAgyQuota, scrubSecrets } from "./binary.js";
import {
  ACP_PROVIDER_ID,
  extractFirstUserMessageText,
  sanitizeForAcpModel,
  sanitizeForNonAcpModel,
  summarizeTitleFromMessages,
} from "./prompt-guard.js";
import { AgySessionBridge } from "./session-bridge.js";

/**
 * Validates and resolves the optional non-Antigravity model used for session title generation.
 */
export function resolveTitleModel(
  rawTitleModel: unknown,
  fallbackModel?: DelegateModel,
): DelegateModel | undefined {
  if (rawTitleModel === false) return undefined;
  if (rawTitleModel === undefined) {
    if (!fallbackModel || fallbackModel.providerID === ACP_PROVIDER_ID) return undefined;
    return fallbackModel;
  }
  if (!rawTitleModel || typeof rawTitleModel !== "object" || Array.isArray(rawTitleModel)) {
    throw new TypeError("titleModel must be false or an object with providerID and id");
  }
  const obj = rawTitleModel as Record<string, unknown>;
  const providerID = typeof obj.providerID === "string" ? obj.providerID.trim() : "";
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  if (!providerID || !id) {
    throw new TypeError("titleModel must specify non-empty providerID and id");
  }
  if (providerID === ACP_PROVIDER_ID) {
    throw new TypeError(`titleModel cannot use ${ACP_PROVIDER_ID}`);
  }
  if (obj.variant !== undefined && typeof obj.variant !== "string") {
    throw new TypeError("titleModel.variant must be a string");
  }
  const variant = typeof obj.variant === "string" ? obj.variant.trim() : "";
  return variant ? { providerID, id, variant } : { providerID, id };
}

function sanitizeGeneratedTitle(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const firstLine =
    raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? "";
  if (!firstLine) return undefined;
  const cleaned = firstLine
    .replace(/^[#*\s]+/, "")
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > 80 ? cleaned.slice(0, 80).trim() : cleaned;
}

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
    const fallbackTitleModel =
      delegateBroker && rawDelegate && typeof rawDelegate === "object"
        ? normalizeDelegateOptions(rawDelegate).model
        : DELEGATE_DEFAULT_MODEL;
    let titleModel: DelegateModel | undefined;
    try {
      titleModel = resolveTitleModel(rawOpts.titleModel, fallbackTitleModel);
    } catch {
      titleModel = undefined;
    }
    const bridge = new AgySessionBridge(ctx, ctx.location.directory, {
      idleTimeoutMs:
        typeof rawOpts.idleTimeoutMs === "number" && Number.isFinite(rawOpts.idleTimeoutMs)
          ? rawOpts.idleTimeoutMs
          : undefined,
      authMethod: typeof rawOpts.authMethod === "string" ? rawOpts.authMethod : undefined,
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
      async (input: any) => {
        if (input.result) return;
        const localFallback = summarizeTitleFromMessages(input.messages);
        if (
          titleModel &&
          typeof ctx.experimental?.generate?.text === "function" &&
          localFallback
        ) {
          const snippet = extractFirstUserMessageText(input.messages, 1_000);
          if (snippet) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              const generated = await Promise.race([
                ctx.experimental.generate.text({
                  model: titleModel,
                  prompt:
                    "Generate a concise 3-6 word session title (plain text, no quotes or punctuation) for this user request:\n\n" +
                    snippet,
                }),
                new Promise<undefined>((resolve) => {
                  timer = setTimeout(() => resolve(undefined), 5_000);
                  timer.unref?.();
                }),
              ]);
              const cleaned = sanitizeGeneratedTitle(generated?.text);
              if (cleaned) {
                input.result = cleaned;
                return;
              }
            } catch {
            } finally {
              if (timer) clearTimeout(timer);
            }
          }
        }
        if (localFallback) input.result = localFallback;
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
            await emitCommandOutput(
              input?.sessionID,
              "agy-status",
              bridge.getStatusSummary(input?.sessionID),
            );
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
          name: "agy-reset",
          description:
            "Reset the current session's Antigravity ACP process, stored ACP session ID, and refresh the model catalog.",
          execute: async (input: any) => {
            if (input?.sessionID) {
              await bridge.resetSession(input.sessionID, { reason: "Reset by /agy-reset" });
            }
            await bridge.refreshModelsInBackground(true);
            await emitCommandOutput(
              input?.sessionID,
              "agy-reset",
              `Antigravity ACP session reset and model catalog refreshed (${bridge.getModels().length} models). The next message will start a new ACP session.`,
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
