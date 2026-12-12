/// <reference path="./solid-js.d.ts" />
import {
  Command,
  ComposerPill,
  Plugin,
  createKeyed,
  createLatest,
  type MountedSession,
} from "@opencode/plugin/gui";
import { createComponent } from "solid-js";
import { AgyRpc, type AgyBlockState } from "./rpc.js";
import {
  GUI_PROVIDER_ID,
  buildComposerPillView,
  buildQuotaRequestKey,
  combineAbortSignals,
  isSameGuiServerConnection,
  parseQuotaRequestKey,
  parseQuotaResponse,
  parseStatusResponse,
  resolveGuiOptions,
  resolveGuiRpcTarget,
  resolveGuiServerConnection,
  resolveGuiSessionDirectory,
  selectServerQuotaEntries,
  type GuiQuotaSnapshot,
  type GuiServerConnection,
} from "./gui-helpers.js";
import {
  extractBlockStateFromRpcError,
  formatQuotaDialogMessage,
  formatRpcError,
  isBlockActive,
  parseBlockState,
  subscribeAgyRpcEvents,
  subscribeServerReconnect,
} from "./tui-helpers.js";

const QUOTA_REFRESH_MS = 5 * 60 * 1000;
const RECONNECT_DEBOUNCE_MS = 2_000;

interface GuiQuotaMemoryState {
  refreshTick: number;
  manualQuotas: Record<string, GuiQuotaSnapshot | undefined>;
  pushedQuotas: Record<string, GuiQuotaSnapshot | undefined>;
  blocks: Record<string, AgyBlockState | undefined>;
  alerts: Record<string, string | undefined>;
}

export default Plugin.define({
  setup(ctx) {
    const opts = resolveGuiOptions(ctx.options);
    if (!opts.enabled) return;

    const [guiState, updateGuiState] = ctx.storage.memory<GuiQuotaMemoryState>("agy-quota-state-v2", {
      initial: {
        refreshTick: 0,
        manualQuotas: {},
        pushedQuotas: {},
        blocks: {},
        alerts: {},
      },
    });

    const lastQuotaFetchByServer = new Map<string, number>();
    const lastClientByServer = new Map<string, unknown>();
    let stopActiveSubscription: (() => void) | undefined;

    function bumpRefreshTick(): void {
      updateGuiState((draft) => {
        draft.refreshTick += 1;
      });
    }

    function applyServerQuota(
      serverId: string,
      entries: readonly GuiQuotaSnapshot["entries"][number][],
      updatedAt: number,
      source: "manual" | "pushed",
    ): void {
      lastQuotaFetchByServer.set(serverId, updatedAt);
      updateGuiState((draft) => {
        draft.manualQuotas ??= {};
        draft.pushedQuotas ??= {};
        draft.blocks ??= {};
        draft.alerts ??= {};
        const snapshot: GuiQuotaSnapshot = {
          serverId,
          entries: entries.map((entry) => ({ ...entry })),
          updatedAt,
        };
        if (source === "manual") {
          draft.manualQuotas[serverId] = snapshot;
        } else {
          draft.pushedQuotas[serverId] = snapshot;
        }
        delete draft.blocks[serverId];
        delete draft.alerts[serverId];
      });
    }

    function applyServerBlock(serverId: string, block: AgyBlockState): void {
      updateGuiState((draft) => {
        draft.blocks ??= {};
        draft.alerts ??= {};
        if (block.kind === "none") {
          delete draft.blocks[serverId];
          delete draft.alerts[serverId];
        } else {
          draft.blocks[serverId] = block;
          draft.alerts[serverId] = block.message;
        }
      });
    }

    function applyServerError(serverId: string, err: unknown): void {
      const block = extractBlockStateFromRpcError(err);
      updateGuiState((draft) => {
        draft.blocks ??= {};
        draft.alerts ??= {};
        if (block.kind === "cooldown" || block.kind === "tos_disabled") {
          draft.blocks[serverId] = block;
          draft.alerts[serverId] = block.message;
        } else {
          delete draft.blocks[serverId];
          draft.alerts[serverId] = block.message;
        }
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

    async function copyToClipboard(text: string, title: string): Promise<void> {
      if (typeof ctx.system?.copy !== "function") return;
      try {
        await ctx.system.copy(text);
        if (ctx.signal.aborted) return;
        ctx.toast.show({
          title,
          description: "Copied to clipboard.",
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

    function openScrollableModal(options: {
      readonly title: string;
      readonly size: "large" | "x-large";
      readonly copyText: string;
      readonly renderBody: () => unknown;
    }): boolean {
      const ui = ctx.ui;
      if (typeof ctx.dialogs?.open !== "function" || !ui?.Dialog || !ui?.Button) {
        return false;
      }
      ctx.dialogs.open((dialog) =>
        createComponent(ui.Dialog, {
          title: options.title,
          size: options.size,
          get children() {
            return options.renderBody();
          },
          get footer() {
            const buttons = [];
            if (typeof ctx.system?.copy === "function") {
              buttons.push(
                createComponent(ui.Button, {
                  variant: "neutral",
                  icon: "copy",
                  onClick: () => {
                    void copyToClipboard(options.copyText, options.title);
                  },
                  children: "Copy",
                }),
              );
            }
            buttons.push(
              createComponent(ui.Button, {
                variant: "contrast",
                autofocus: true,
                onClick: () => dialog.close(),
                children: "Close",
              }),
            );
            return buttons;
          },
        }),
      );
      return true;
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
        if (res.block) {
          applyServerBlock(target.serverId, res.block);
        }
        const markdown = res.markdown ?? res.summary;
        const opened =
          Boolean(ctx.ui?.Markdown) &&
          openScrollableModal({
            title,
            size: verbose ? "x-large" : "large",
            copyText: markdown,
            renderBody: () => createComponent(ctx.ui.Markdown, { text: markdown }),
          });
        if (!opened) {
          await ctx.dialogs.alert({
            title,
            description: res.summary,
          });
        }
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
        applyServerQuota(target.serverId, res.entries, now, "manual");
        const formatted = formatQuotaDialogMessage(res.entries, res.text);
        const opened =
          Boolean(ctx.ui?.Code) &&
          openScrollableModal({
            title,
            size: "large",
            copyText: formatted,
            renderBody: () => createComponent(ctx.ui.Code, { content: formatted, language: "text" }),
          });
        if (!opened) {
          await ctx.dialogs.alert({
            title,
            description: formatted,
          });
        }
      } catch (err) {
        if (ctx.signal.aborted) return;
        applyServerError(target.serverId, err);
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
          const conn = resolveGuiServerConnection(session, ctx.servers, ctx.client);
          if (!session || !conn) return undefined;
          if (isBlockActive(guiState.blocks?.[conn.serverId], Date.now())) return undefined;
          const tick = typeof guiState.refreshTick === "number" ? guiState.refreshTick : 0;
          return buildQuotaRequestKey(
            GUI_PROVIDER_ID,
            conn.serverId,
            resolveGuiSessionDirectory(session),
            tick,
          );
        },
        async (key, signal) => {
          if (typeof key !== "string") return undefined;
          const parsed = parseQuotaRequestKey(key);
          const liveServer = ctx.servers.get(parsed.serverId);
          if (liveServer && liveServer.connected !== true) return undefined;
          const serverClient = liveServer?.client ?? ctx.sessions.current()?.server.client ?? ctx.client;
          const combinedSignal = combineAbortSignals(ctx.signal, signal);
          const options =
            parsed.directory || combinedSignal
              ? {
                  ...(parsed.directory ? { location: { directory: parsed.directory } } : {}),
                  ...(combinedSignal ? { signal: combinedSignal } : {}),
                }
              : undefined;
          try {
            const raw = await serverClient.rpc(AgyRpc).quota({}, options);
            const res = parseQuotaResponse(raw);
            const now = Date.now();
            lastQuotaFetchByServer.set(parsed.serverId, now);
            updateGuiState((draft) => {
              draft.blocks ??= {};
              draft.alerts ??= {};
              delete draft.blocks[parsed.serverId];
              delete draft.alerts[parsed.serverId];
            });
            return {
              serverId: parsed.serverId,
              entries: res.entries.map((entry) => ({ ...entry })),
              updatedAt: now,
            } satisfies GuiQuotaSnapshot;
          } catch (err) {
            if (!combinedSignal?.aborted) {
              applyServerError(parsed.serverId, err);
            }
            throw err;
          }
        },
      );

      createKeyed(
        () => resolveGuiServerConnection(activeAgySession(), ctx.servers, ctx.client),
        (conn: GuiServerConnection) => {
          stopSubscription();
          const subController = new AbortController();
          const onPluginAbort = () => subController.abort();
          ctx.signal.addEventListener("abort", onPluginAbort, { once: true });

          const syncServerAfterReconnect = (skipDebounce = false) => {
            if (subController.signal.aborted) return;
            if (!skipDebounce) {
              const lastFetch = lastQuotaFetchByServer.get(conn.serverId) ?? 0;
              if (lastFetch > 0 && Date.now() - lastFetch < RECONNECT_DEBOUNCE_MS) return;
            }
            void (async () => {
              const statusRaw = await conn.client
                .rpc(AgyRpc)
                .status({}, { signal: subController.signal })
                .catch(() => undefined);
              if (subController.signal.aborted) return;
              const block = parseBlockState((statusRaw as Record<string, unknown> | undefined)?.block);
              if (block) {
                applyServerBlock(conn.serverId, block);
                if (isBlockActive(block, Date.now())) return;
              }
              bumpRefreshTick();
            })();
          };

          const previousClient = lastClientByServer.get(conn.serverId);
          lastClientByServer.set(conn.serverId, conn.client);
          if (previousClient !== undefined && previousClient !== conn.client) {
            // Controller replaced on restart while `connected` stayed true: sync block state and refetch.
            syncServerAfterReconnect(true);
          }

          const unsubscribeRpc = subscribeAgyRpcEvents(conn.data, {
            onQuotaUpdated: (payload) => {
              if (subController.signal.aborted) return;
              applyServerQuota(conn.serverId, payload.entries, payload.updatedAt, "pushed");
            },
            onStateChanged: (block) => {
              if (subController.signal.aborted) return;
              const wasBlocked = isBlockActive(guiState.blocks?.[conn.serverId], Date.now());
              applyServerBlock(conn.serverId, block);
              if (block.kind === "none" && wasBlocked) {
                bumpRefreshTick();
              }
            },
          });

          const unsubscribeReconnect = subscribeServerReconnect(conn.data, () => {
            syncServerAfterReconnect(false);
          });

          const timer = setInterval(() => {
            if (subController.signal.aborted) return;
            const live = ctx.servers.get(conn.serverId);
            if (live && live.connected !== true) return;
            if (isBlockActive(guiState.blocks?.[conn.serverId], Date.now())) return;
            bumpRefreshTick();
          }, QUOTA_REFRESH_MS);

          stopActiveSubscription = () => {
            clearInterval(timer);
            ctx.signal.removeEventListener("abort", onPluginAbort);
            subController.abort();
            unsubscribeRpc();
            unsubscribeReconnect();
          };
        },
        {
          equals: isSameGuiServerConnection,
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
          const manual = guiState.manualQuotas?.[serverId];
          const pushed = guiState.pushedQuotas?.[serverId];
          const entries = selectServerQuotaEntries(serverId, quotaFetch.latest, manual, pushed);
          const isActiveServer = activeAgySession()?.server.id === serverId;
          const now = Date.now();
          const block = guiState.blocks?.[serverId];
          const cooldownExpired = block?.kind === "cooldown" && !isBlockActive(block, now);
          const storedAlert = cooldownExpired ? undefined : guiState.alerts?.[serverId];
          const liveError = isActiveServer && quotaFetch.error !== undefined ? formatRpcError(quotaFetch.error) : undefined;
          const alert = storedAlert ?? liveError;
          return buildComposerPillView({
            providerID: model.providerID,
            modelID: model.modelID,
            entries,
            loading: isActiveServer && quotaFetch.loading,
            hasError: Boolean(alert) || (isActiveServer && quotaFetch.error !== undefined),
            ...(block ? { block } : {}),
            ...(alert ? { alert } : {}),
            nowMs: now,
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
