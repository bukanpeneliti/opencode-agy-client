import { Plugin } from "@opencode/plugin/tui";
import { AgyRpc } from "./rpc.js";
import {
  formatQuotaBadge,
  formatRpcError,
  hasOpencodeQuotaPlugin,
  resolveTuiOptions,
  shouldShowQuotaIndicator,
  type QuotaBadgeLevel,
  type QuotaEntryLike,
} from "./tui-helpers.js";

const PROVIDER_ID = "agy-client";
const QUOTA_REFRESH_MS = 5 * 60 * 1000;

export default Plugin.define({
  id: "opencode-agy-client.tui",
  async setup(context) {
    const opts = resolveTuiOptions(context.options);
    if (!opts.enabled) return;

    let refreshing = false;
    let lastRefreshedAt = 0;
    const QUOTA_EVENT_COOLDOWN_MS = 5_000;

    const rpc = context.client.rpc(AgyRpc);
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
        await context.ui.dialog.alert({ title: "Antigravity Quota", message: res.text });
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
            slash: { name: "agy-status" },
            run: runStatus,
          },
          {
            id: "agy-client.quota",
            title: "Antigravity: Show quota",
            group: "Antigravity",
            palette: true,
            slash: { name: "agy-quota" },
            run: runQuota,
          },
          {
            id: "agy-client.reset",
            title: "Antigravity: Reset ACP session",
            group: "Antigravity",
            palette: true,
            slash: { name: "agy-reset" },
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
        append: "prompt.footer.status",
        render: () => {
          if (context.ui.model.current()?.providerID !== PROVIDER_ID) return null;
          const text = quotaState.text;
          if (!text) return null;
          return <text fg={quotaColor()}>{text}</text>;
        },
      });
      if (typeof disposeSlot === "function") cleanups.push(disposeSlot);

      cleanups.push(
        rpc.events.on("quota_updated", () => {
          if (!refreshing && Date.now() - lastRefreshedAt > QUOTA_EVENT_COOLDOWN_MS) {
            void refreshQuota();
          }
        }),
      );

      if (context.ui.model.current()?.providerID === PROVIDER_ID) void refreshQuota();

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
