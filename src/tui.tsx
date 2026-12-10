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
      initial: { text: "", level: "ok" as QuotaBadgeLevel },
    });

    function applyQuota(entries: readonly QuotaEntryLike[]): void {
      const badge = formatQuotaBadge(entries);
      updateQuotaState((draft) => {
        draft.text = badge ? badge.text : "";
        draft.level = badge ? badge.level : "ok";
      });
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

    function quotaColor() {
      const text = context.theme.text;
      if (quotaState.level === "low") return text.feedback?.error?.base ?? text.muted ?? text.base;
      if (quotaState.level === "warn") return text.feedback?.warning?.base ?? text.muted ?? text.base;
      return text.muted ?? text.base;
    }

    async function runStatus(): Promise<void> {
      const sessionID = currentSessionID();
      try {
        const res = await rpc.status(sessionID ? { sessionID } : {});
        await context.ui.dialog.alert({ title: "Antigravity Status", message: res.summary });
      } catch (err) {
        context.ui.toast.show({
          title: "Antigravity Status",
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

    async function runReset(): Promise<void> {
      const sessionID = currentSessionID();
      if (!sessionID) {
        context.ui.toast.show({
          message: "Open a session first to reset its Antigravity ACP process.",
          variant: "warning",
        });
        return;
      }
      try {
        await rpc.reset({ sessionID });
        context.ui.toast.show({
          message: "Antigravity ACP session reset. The next message will start a new ACP session.",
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
            run: runStatus,
          },
          {
            id: "agy-client.quota",
            title: "Antigravity: Show quota",
            group: "Antigravity",
            palette: true,
            run: runQuota,
          },
          {
            id: "agy-client.reset",
            title: "Antigravity: Reset ACP session",
            group: "Antigravity",
            palette: true,
            run: runReset,
          },
        ],
      }));
    }

    let quotaPluginActive = false;
    if (opts.quotaIndicator === "auto") {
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
              return context.ui.model.current()?.providerID === PROVIDER_ID ? quotaState.text : "";
            },
            children: (text: () => string) => {
              const box = createElement("box");
              setProp(box, "flexShrink", 0);
              const el = createElement("text");
              effect(() => setProp(el, "fg", quotaColor()));
              insert(el, text);
              insert(box, el);
              return box;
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
