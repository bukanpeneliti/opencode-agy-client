import type { AcpDiscoveredModel } from "./acp-client.js";
import type { McpForwardOptions } from "./code-mode-config.js";
import { DelegationBroker } from "./delegate-broker.js";
import { fetchAgyQuota, scrubSecrets } from "./binary.js";
import {
  ACP_PROVIDER_ID,
  sanitizeForAcpModel,
  sanitizeForNonAcpModel,
  summarizeTitleFromMessages,
} from "./prompt-guard.js";
import { AgySessionBridge } from "./session-bridge.js";

function buildModelEntries(models: readonly AcpDiscoveredModel[], bridgeGeneration: string): any[] {
  return models.map((m) => ({
    id: m.id,
    modelID: m.id,
    providerID: ACP_PROVIDER_ID,
    type: "chat",
    family: m.family ?? m.id,
    name: m.name,
    package: "aisdk:opencode-agy-client",
    settings: { opencodeAgyClientBridgeGeneration: bridgeGeneration },
    capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"] },
    variants: m.variants.map((v) => ({ id: v.id })),
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    limit: { context: m.id.toLowerCase().includes("claude") ? 1_000_000 : 1_048_576, output: 65536 },
  }));
}

export default {
  id: ACP_PROVIDER_ID,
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
    if (typeof ctx.mcp?.transform === "function") {
      await ctx.mcp.transform((editor: any) => {
        openCodeMcpServers = editor.list();
      });
    }
    const mcpForward: McpForwardOptions | undefined =
      rawOpts.mcpForward && typeof rawOpts.mcpForward === "object" ? (rawOpts.mcpForward as McpForwardOptions) : undefined;
    let delegateBroker: DelegationBroker | undefined;
    let delegateWarning: string | undefined;
    try {
      delegateBroker = new DelegationBroker(
        ctx,
        ctx.location.directory,
        rawOpts.delegate === false ? { enabled: false } : rawOpts.delegate ?? {},
      );
    } catch (error) {
      delegateWarning = error instanceof Error ? error.message : String(error);
    }

    const bridge = new AgySessionBridge(ctx, ctx.location.directory, {
      authMethod: typeof rawOpts.authMethod === "string" ? rawOpts.authMethod : undefined,
      codeMode,
      mcpForward,
      getOpenCodeMcpServers: () => openCodeMcpServers,
      delegateBroker,
      delegateWarning,
    });

    await ctx.provider.transform((editor: any) => {
      if (editor.get(ACP_PROVIDER_ID)) editor.remove(ACP_PROVIDER_ID);
      editor.add({
        info: { id: ACP_PROVIDER_ID, name: "Antigravity Client (ACP)", activation: "enabled", package: "aisdk:opencode-agy-client" },
        models: buildModelEntries(bridge.getModels(), bridgeGeneration),
      });
    });

    await ctx.aisdk.hook("sdk", (input: any) => {
      input.sdk = { languageModel: (id: string) => bridge.createLanguageModel(id) };
    }, { providerID: ACP_PROVIDER_ID });

    await ctx.aisdk.hook("language", (input: any) => {
      input.language = bridge.createLanguageModel(String(input.model.modelID ?? input.model.id));
    }, { providerID: ACP_PROVIDER_ID });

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
        if (typeof sessionID !== "string" || !sessionID || typeof ctx.session?.get !== "function" || typeof ctx.session?.synthetic !== "function") {
          return;
        }
        const info = await ctx.session.get({ sessionID }).catch(() => undefined);
        const providerID = info?.model?.providerID ?? info?.data?.model?.providerID;
        if (providerID === ACP_PROVIDER_ID) {
          bridge.setPendingCommandReply(sessionID, text);
          await ctx.session
            .synthetic({ sessionID, text: `/${commandName}`, description: `opencode-agy-client /${commandName}`, resume: true })
            .catch(() => bridge.consumePendingCommandReply(sessionID));
          return;
        }
        await ctx.session
          .synthetic({
            sessionID,
            text: `/${commandName}\n\n${text}`,
            description: `opencode-agy-client /${commandName}`,
            metadata: { [ACP_PROVIDER_ID]: { localStatus: true, command: commandName } },
            resume: false,
          })
          .catch(() => {});
      };
      await ctx.command.transform((editor: any) => {
        editor.add({
          name: "agy-status",
          description: "Show opencode-agy-client ACP session, process, model catalog, and cooldown status.",
          execute: (input: any) => emitCommandOutput(input?.sessionID, "agy-status", bridge.getStatusSummary(input?.sessionID)),
        });
        editor.add({
          name: "agy-quota",
          description: "Show formatted Antigravity model quota from agy usage.",
          execute: async (input: any) => {
            const output = await fetchAgyQuota({
              authMethod: typeof rawOpts.authMethod === "string" ? rawOpts.authMethod : undefined,
              cwd: ctx.location.directory,
            }).catch((err) => `Failed to fetch Antigravity quota: ${scrubSecrets(err instanceof Error ? err.message : String(err))}`);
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
      });
    }

    const lifecycleAbort = new AbortController();
    let stopped = false;
    const reconnectDelays = [250, 1_000, 3_000, 5_000] as const;
    if (typeof ctx.event?.subscribe === "function") {
      void (async () => {
        let attempt = 0;
        while (!stopped && !lifecycleAbort.signal.aborted) {
          let received = false;
          try {
            const events = ctx.event.subscribe({
              types: [
                "session.execution.interrupted", "session.execution.failed", "session.deleted", "session.archived",
                "session.model.selected", "session.renamed", "session.revert.staged", "session.revert.cleared",
                "session.revert.committed", "session.forked", "session.moved",
                "form.replied", "form.cancelled",
              ],
              signal: lifecycleAbort.signal,
            });
            for await (const evt of events) {
              if (stopped || lifecycleAbort.signal.aborted) break;
              if (evt.type === "form.replied" || evt.type === "form.cancelled") {
                received = true;
                try {
                  bridge.handleFormEvent(evt);
                } catch {}
                continue;
              }
              const sid = evt?.data?.sessionID;
              if (typeof sid !== "string" || !sid) continue;
              received = true;
              try {
                await delegateBroker?.handleEvent(evt);
                if (evt.type === "session.deleted") await bridge.deleteSession(sid);
                else if (evt.type === "session.archived") await bridge.disposeSessionProcess(sid);
                else if (evt.type === "session.model.selected" && evt?.data?.model?.providerID !== ACP_PROVIDER_ID) {
                  await bridge.disposeSessionProcess(sid);
                } else if (evt.type === "session.renamed") bridge.handleSessionRenamed(sid, evt?.data?.title);
                else if (evt.type === "session.revert.staged") bridge.markRevertStaged(sid, true);
                else if (evt.type === "session.revert.cleared") bridge.markRevertStaged(sid, false);
                else if (evt.type === "session.revert.committed") await bridge.resetSession(sid, { reason: "Session reverted" });
                else if (evt.type === "session.forked") await bridge.resetSession(sid, { reason: "Session forked" });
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

    return async () => {
      stopped = true;
      lifecycleAbort.abort();
      await bridge.disposeAll();
      await delegateBroker?.dispose().catch(() => {});
    };
  },
};
