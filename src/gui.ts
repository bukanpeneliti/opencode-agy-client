import {
  Command,
  ComposerPill,
  Plugin,
  createKeyed,
  createLatest,
  type MountedSession,
} from "@opencode/plugin/gui";
import { AgyRpc } from "./rpc.js";
import {
  GUI_PROVIDER_ID,
  buildComposerPillView,
  buildQuotaRequestKey,
  combineAbortSignals,
  parseQuotaRequestKey,
  parseQuotaResponse,
  parseStatusResponse,
  resolveGuiOptions,
  resolveGuiRpcTarget,
  resolveGuiSessionDirectory,
  selectServerQuotaEntries,
  type GuiQuotaSnapshot,
} from "./gui-helpers.js";
import { formatQuotaDialogMessage, formatRpcError } from "./tui-helpers.js";

const QUOTA_REFRESH_MS = 5 * 60 * 1000;
const QUOTA_EVENT_COOLDOWN_MS = 5_000;

interface GuiQuotaMemoryState {
  refreshTick: number;
  manualQuota: GuiQuotaSnapshot | undefined;
}

export default Plugin.define({
  setup(ctx) {
    const opts = resolveGuiOptions(ctx.options);
    if (!opts.enabled) return;

    const [guiState, updateGuiState] = ctx.storage.memory<GuiQuotaMemoryState>("agy-quota-state", {
      initial: { refreshTick: 0, manualQuota: undefined },
    });

    let lastQuotaFetchAt = 0;
    let stopActiveSubscription: (() => void) | undefined;

    function bumpRefreshTick(): void {
      updateGuiState((draft) => {
        draft.refreshTick += 1;
      });
    }

    function stopSubscription(): void {
      const stop = stopActiveSubscription;
      stopActiveSubscription = undefined;
      if (!stop) return;
      try {
        stop();
      } catch {
        // Ignore teardown errors when switching servers or unloading.
      }
    }

    function resolveTarget(session?: MountedSession, signal?: AbortSignal) {
      return resolveGuiRpcTarget(session ?? ctx.sessions.current(), ctx.client, signal);
    }

    function activeAgySession(): MountedSession | undefined {
      const session = ctx.sessions.current();
      const model = ctx.screen.current()?.composer.model();
      if (!session || model?.providerID !== GUI_PROVIDER_ID) return undefined;
      return session;
    }

    async function runStatus(verbose = false, targetSession?: MountedSession): Promise<void> {
      const title = verbose ? "Antigravity Status (Verbose)" : "Antigravity Status";
      const target = resolveTarget(targetSession, ctx.signal);
      try {
        const raw = await target.client.rpc(AgyRpc).status(
          {
            ...(target.sessionID ? { sessionID: target.sessionID } : {}),
            ...(verbose ? { verbose: true } : {}),
          },
          target.options,
        );
        if (ctx.signal.aborted) return;
        const res = parseStatusResponse(raw);
        await ctx.dialogs.alert({
          title,
          description: res.summary,
        });
      } catch (err) {
        if (ctx.signal.aborted) return;
        ctx.toast.show({
          title,
          description: formatRpcError(err),
          variant: "error",
        });
      }
    }

    async function runQuota(targetSession?: MountedSession): Promise<void> {
      const title = "Antigravity Quota";
      const target = resolveTarget(targetSession, ctx.signal);
      try {
        const raw = await target.client.rpc(AgyRpc).quota({}, target.options);
        if (ctx.signal.aborted) return;
        const res = parseQuotaResponse(raw);
        const now = Date.now();
        lastQuotaFetchAt = now;
        updateGuiState((draft) => {
          draft.manualQuota = {
            serverId: target.serverId,
            entries: res.entries.map((entry) => ({ ...entry })),
            updatedAt: now,
          };
        });
        await ctx.dialogs.alert({
          title,
          description: formatQuotaDialogMessage(res.entries, res.text),
        });
      } catch (err) {
        if (ctx.signal.aborted) return;
        ctx.toast.show({
          title,
          description: formatRpcError(err),
          variant: "error",
        });
      }
    }

    async function runRefresh(targetSession?: MountedSession): Promise<void> {
      const title = "Antigravity: Refresh ACP session";
      const target = resolveTarget(targetSession, ctx.signal);
      if (!target.sessionID) {
        ctx.toast.show({
          title,
          description: "Open a session first to refresh its Antigravity ACP session.",
          icon: "warning",
          variant: "default",
        });
        return;
      }
      try {
        await target.client.rpc(AgyRpc).reset({ sessionID: target.sessionID }, target.options);
        if (ctx.signal.aborted) return;
        ctx.toast.show({
          title: "Antigravity ACP session refreshed",
          description:
            "Your OpenCode chat history is preserved; the next message will start a fresh ACP session with a handoff of recent turns (up to 64 KB).",
          variant: "success",
        });
      } catch (err) {
        if (ctx.signal.aborted) return;
        ctx.toast.show({
          title,
          description: formatRpcError(err),
          variant: "error",
        });
      }
    }

    if (opts.commands) {
      ctx.add(Command, {
        id: "status",
        title: "Antigravity: Show status",
        description: "Show Antigravity ACP bridge and session status",
        keywords: "antigravity agy acp status",
        group: "Antigravity",
        section: "session",
        run: () => runStatus(false),
      });

      ctx.add(Command, {
        id: "status.verbose",
        title: "Antigravity: Show verbose status",
        description: "Show detailed Antigravity ACP diagnostics and session state",
        keywords: "antigravity agy acp status verbose diagnostics",
        group: "Antigravity",
        section: "session",
        run: () => runStatus(true),
      });

      ctx.add(Command, {
        id: "quota",
        title: "Antigravity: Show quota",
        description: "Fetch and display remaining Antigravity model quota",
        keywords: "antigravity agy quota usage limits",
        group: "Antigravity",
        section: "model",
        run: () => runQuota(),
      });

      ctx.add(Command, {
        id: "refresh",
        title: "Antigravity: Refresh ACP session",
        description: "Drop the active Antigravity ACP process while preserving OpenCode chat history",
        keywords: "antigravity agy acp refresh reset restart",
        group: "Antigravity",
        section: "session",
        run: () => runRefresh(),
      });
    }

    if (opts.quotaPill) {
      const quotaFetch = createLatest(
        () => {
          const session = activeAgySession();
          if (!session) return undefined;
          const tick = typeof guiState.refreshTick === "number" ? guiState.refreshTick : 0;
          return buildQuotaRequestKey(
            GUI_PROVIDER_ID,
            session.server.id,
            resolveGuiSessionDirectory(session),
            tick,
          );
        },
        async (key, signal) => {
          if (typeof key !== "string") return undefined;
          const parsed = parseQuotaRequestKey(key);
          const serverClient =
            ctx.servers.get(parsed.serverId)?.client ?? ctx.sessions.current()?.server.client ?? ctx.client;
          const combinedSignal = combineAbortSignals(ctx.signal, signal);
          const options =
            parsed.directory || combinedSignal
              ? {
                  ...(parsed.directory ? { location: { directory: parsed.directory } } : {}),
                  ...(combinedSignal ? { signal: combinedSignal } : {}),
                }
              : undefined;
          const raw = await serverClient.rpc(AgyRpc).quota({}, options);
          const res = parseQuotaResponse(raw);
          const now = Date.now();
          lastQuotaFetchAt = now;
          return {
            serverId: parsed.serverId,
            entries: res.entries.map((entry) => ({ ...entry })),
            updatedAt: now,
          } satisfies GuiQuotaSnapshot;
        },
      );

      createKeyed(
        () => activeAgySession()?.server.id,
        (serverId) => {
          stopSubscription();
          if (typeof serverId !== "string") return;

          const subController = new AbortController();
          const onPluginAbort = () => subController.abort();
          ctx.signal.addEventListener("abort", onPluginAbort, { once: true });

          const client = ctx.servers.get(serverId)?.client ?? ctx.sessions.current()?.server.client ?? ctx.client;
          let unsubscribe: (() => void) | undefined;
          try {
            unsubscribe = client.rpc(AgyRpc).events.on(
              "quota_updated",
              () => {
                if (Date.now() - lastQuotaFetchAt > QUOTA_EVENT_COOLDOWN_MS) {
                  bumpRefreshTick();
                }
              },
              { signal: subController.signal },
            );
          } catch {
            // Best-effort event subscription; periodic polling and manual refresh remain active.
          }

          const timer = setInterval(() => {
            bumpRefreshTick();
          }, QUOTA_REFRESH_MS);

          stopActiveSubscription = () => {
            clearInterval(timer);
            ctx.signal.removeEventListener("abort", onPluginAbort);
            subController.abort();
            try {
              unsubscribe?.();
            } catch {
              // Ignore teardown errors from an already-closed stream.
            }
          };
        },
        {
          otherwise: () => {
            stopSubscription();
          },
        },
      );

      ctx.add(ComposerPill, {
        id: "quota",
        show(input) {
          const model = input.screen.composer.model();
          if (model?.providerID !== GUI_PROVIDER_ID) return undefined;
          const session = input.session;
          const serverId = session.server.id;
          const manual: GuiQuotaSnapshot | undefined = guiState.manualQuota;
          const entries = selectServerQuotaEntries(serverId, quotaFetch.latest, manual);
          const isActiveServer = activeAgySession()?.server.id === serverId;
          return buildComposerPillView({
            providerID: model.providerID,
            modelID: model.modelID,
            entries,
            loading: isActiveServer && quotaFetch.loading,
            hasError: isActiveServer && quotaFetch.error !== undefined,
            actions: {
              showStatus: () => {
                void runStatus(false, session);
              },
              showVerboseStatus: () => {
                void runStatus(true, session);
              },
              showQuota: () => {
                void runQuota(session);
              },
              refreshSession: () => {
                void runRefresh(session);
              },
            },
          });
        },
      });
    }

    return () => {
      stopSubscription();
    };
  },
});
