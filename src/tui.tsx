import { createComponent, createElement, effect, insert, setProp } from "@opentui/solid";
import { Plugin } from "@opencode/plugin/tui";
import { Show, createEffect, createRoot } from "solid-js";
import { AgyRpc } from "./rpc.js";
import {
  formatQuotaBadge,
  formatQuotaDialogMessage,
  formatRpcError,
  hasOpencodeQuotaPlugin,
  resolveTuiOptions,
  shouldShowQuotaIndicator,
  type AgyTuiOptions,
  type QuotaBadgeLevel,
  type QuotaBadgeView,
  type QuotaEntryLike,
} from "./tui-helpers.js";

const PROVIDER_ID = "agy-client";
const QUOTA_REFRESH_MS = 5 * 60 * 1000;

export default Plugin.define({
  id: "opencode-agy-client.tui",
  async setup(context) {
    const rpc = context.client.rpc(AgyRpc);
    const hasLocalTui =
      typeof context.options === "object" &&
      context.options !== null &&
      "tui" in context.options &&
      context.options.tui !== undefined;
    let opts: AgyTuiOptions;
    if (hasLocalTui) {
      opts = resolveTuiOptions(context.options);
    } else {
      const serverStatus: any = await rpc.status({}).catch(() => undefined);
      opts = serverStatus?.tui ? resolveTuiOptions({ tui: serverStatus.tui }) : resolveTuiOptions(undefined);
    }
    if (!opts.enabled) return;

    let refreshing = false;
    let lastRefreshedAt = 0;
    const QUOTA_EVENT_COOLDOWN_MS = 5_000;

    const [quotaState, updateQuotaState] = context.storage.memory("agy-quota-indicator", {
      initial: { entries: [] as QuotaEntryLike[] },
    });

    function applyQuota(entries: readonly QuotaEntryLike[]): void {
      updateQuotaState((draft) => {
        draft.entries = entries.map((entry) => ({ ...entry }));
      });
    }

    function currentBadge(): QuotaBadgeView | undefined {
      const model = context.ui.model.current();
      if (model?.providerID !== PROVIDER_ID) return undefined;
      return formatQuotaBadge(quotaState.entries, model.modelID);
    }

    async function refreshQuota(): Promise<void> {
      if (refreshing) return;
      refreshing = true;
      try {
        const res = await rpc.quota({}).catch(() => undefined);
        if (!res) return;
        lastRefreshedAt = Date.now();
        applyQuota(res.entries);
      } finally {
        refreshing = false;
      }
    }

    function currentSessionID(): string | undefined {
      const route = context.ui.router.current();
      return route?.type === "session" ? route.sessionID : undefined;
    }

    function quotaColor(level: QuotaBadgeLevel) {
      const text = context.theme.text;
      if (level === "low") return text.feedback?.error?.base ?? text.muted ?? text.base;
      if (level === "warn") return text.feedback?.warning?.base ?? text.muted ?? text.base;
      return text.feedback?.info?.base ?? text.feedback?.success?.base ?? text.base;
    }

    function mutedColor() {
      return context.theme.text.muted ?? context.theme.text.base;
    }

    async function runStatus(verbose = false): Promise<void> {
      const sessionID = currentSessionID();
      const title = verbose ? "Antigravity Status (Verbose)" : "Antigravity Status";
      try {
        const res = await rpc.status({
          ...(sessionID ? { sessionID } : {}),
          ...(verbose ? { verbose: true } : {}),
        });
        await context.ui.dialog.alert({ title, message: res.summary });
      } catch (err) {
        context.ui.toast.show({
          title,
          message: formatRpcError(err),
          variant: "error",
        });
      }
    }

    async function runQuota(): Promise<void> {
      try {
        const res = await rpc.quota({});
        lastRefreshedAt = Date.now();
        applyQuota(res.entries);
        await context.ui.dialog.alert({
          title: "Antigravity Quota",
          message: formatQuotaDialogMessage(res.entries, res.text),
        });
      } catch (err) {
        context.ui.toast.show({
          title: "Antigravity Quota",
          message: formatRpcError(err),
          variant: "error",
        });
      }
    }

    async function runRefresh(): Promise<void> {
      const sessionID = currentSessionID();
      if (!sessionID) {
        context.ui.toast.show({
          message: "Open a session first to refresh its Antigravity ACP session.",
          variant: "warning",
        });
        return;
      }
      try {
        await rpc.reset({ sessionID });
        context.ui.toast.show({
          message: "Antigravity ACP session refreshed. Your OpenCode chat history is preserved; the next message will start a fresh ACP session with a handoff of recent turns (up to 64 KB).",
          variant: "success",
        });
      } catch (err) {
        context.ui.toast.show({ message: formatRpcError(err), variant: "error" });
      }
    }

    if (opts.commands) {
      context.keymap.layer(() => ({
        mode: "global",
        commands: [
          {
            id: "agy-client.status",
            title: "Antigravity: Show status",
            group: "Antigravity",
            palette: true,
            run: () => runStatus(false),
          },
          {
            id: "agy-client.status.verbose",
            title: "Antigravity: Show verbose status",
            group: "Antigravity",
            palette: true,
            run: () => runStatus(true),
          },
          {
            id: "agy-client.quota",
            title: "Antigravity: Show quota",
            group: "Antigravity",
            palette: true,
            run: runQuota,
          },
          {
            id: "agy-client.refresh",
            title: "Antigravity: Refresh ACP session",
            group: "Antigravity",
            palette: true,
            run: runRefresh,
          },
        ],
      }));
    }

    let quotaPluginActive = false;
    if (opts.quotaIndicator !== false) {
      const location = context.location ?? context.data.location.default();
      const listed = await context.client.plugin.list({ location }).catch(() => undefined);
      quotaPluginActive = hasOpencodeQuotaPlugin(listed);
    }
    const showIndicator = shouldShowQuotaIndicator(opts.quotaIndicator, quotaPluginActive);

    const cleanups: Array<() => void> = [];

    if (showIndicator) {
      const disposeSlot = context.ui.slot({
        append: "prompt.footer",
        render: () =>
          createComponent(Show, {
            get when() {
              return currentBadge();
            },
            children: (badge: () => QuotaBadgeView) => {
              const wrapper = createElement("box");
              setProp(wrapper, "flexDirection", "row");
              setProp(wrapper, "alignItems", "center");
              setProp(wrapper, "flexGrow", quotaPluginActive ? 100000 : 1);
              setProp(wrapper, "justifyContent", "flex-end");
              if (quotaPluginActive) {
                setProp(wrapper, "paddingLeft", 1);
              }

              const inner = createElement("box");
              setProp(inner, "flexDirection", "row");
              setProp(inner, "flexShrink", 0);
              setProp(inner, "onMouseUp", () => {
                void runQuota();
              });

              const prefixEl = createElement("text");
              effect(() => setProp(prefixEl, "fg", mutedColor()));
              insert(prefixEl, () => badge().prefix);

              const filledEl = createElement("text");
              effect(() => setProp(filledEl, "fg", quotaColor(badge().level)));
              insert(filledEl, () => badge().filled);

              const emptyEl = createElement("text");
              effect(() => setProp(emptyEl, "fg", mutedColor()));
              insert(emptyEl, () => badge().empty);

              const pctEl = createElement("text");
              effect(() => setProp(pctEl, "fg", quotaColor(badge().level)));
              insert(pctEl, () => badge().pctText);

              const resetEl = createElement("text");
              effect(() => setProp(resetEl, "fg", mutedColor()));
              insert(resetEl, () => badge().resetText);

              insert(inner, prefixEl);
              insert(inner, filledEl);
              insert(inner, emptyEl);
              insert(inner, pctEl);
              insert(inner, resetEl);
              insert(wrapper, inner);
              return wrapper;
            },
          }),
      });
      if (typeof disposeSlot === "function") cleanups.push(disposeSlot);

      cleanups.push(
        rpc.events.on("quota_updated", () => {
          if (!refreshing && Date.now() - lastRefreshedAt > QUOTA_EVENT_COOLDOWN_MS) {
            void refreshQuota();
          }
        }),
      );

      const disposeModelWatch = createRoot((dispose) => {
        createEffect(() => {
          if (
            context.ui.model.current()?.providerID === PROVIDER_ID &&
            (lastRefreshedAt === 0 || Date.now() - lastRefreshedAt >= QUOTA_REFRESH_MS)
          ) {
            void refreshQuota();
          }
        });
        return dispose;
      });
      cleanups.push(disposeModelWatch);

      const timer = setInterval(() => {
        if (context.ui.model.current()?.providerID === PROVIDER_ID) void refreshQuota();
      }, QUOTA_REFRESH_MS);
      timer.unref?.();
      cleanups.push(() => clearInterval(timer));
    }

    return () => {
      for (const cleanup of cleanups) {
        try {
          cleanup();
        } catch {
          // A failing cleanup must not stop the remaining timers and subscriptions.
        }
      }
    };
  },
});
