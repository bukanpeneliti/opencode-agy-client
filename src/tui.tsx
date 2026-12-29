/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui";
import { For, Show, createEffect, createMemo, createRoot, createSignal } from "solid-js";
import { AgyRpc, type AgyBlockState, type AgySettingsSnapshot, type AgyUpdateSettingsInput } from "./rpc.js";
import { AGY_RPC_ID } from "./rpc-events.js";
import {
  AGY_COMMAND_DESCRIPTORS, AUTO_UPDATE_COMMAND_TITLES, AUTO_UPDATE_TOAST_MESSAGES, QUOTA_BRIDGE_PORT_ENV, QUOTA_BRIDGE_TOKEN_ENV, QUOTA_REFRESH_INTERVAL_MS, SESSION_RESET_TOAST_MESSAGE,
  applySettingsToTuiOptions, areUtilityCommandsEnabled, blockStatesEqual, buildComposerTopBanner, buildMcpServerPickerItems, buildSettingsMenuRows, compactQuotaBadgeForWidth, createQuotaSequenceGuard,
  extractBlockStateFromRpcError, filterSelectOptions, formatDialogCloseTitle, formatQuotaBadge, formatQuotaDialogMessage, formatQuotaSidebar, formatSidebarAlert,
  formatRpcError, formatSettingsError, formatUpdateAvailableMessage, getAgyControlByRowId, hasAnySettingsOverride, hasOpencodeQuotaPlugin,
  isBlockActive, isRecord, nextBlockAlertState, parseQuotaResponse, parseSettingsChangedEvent,
  parseSettingsSnapshot, parseStatusResponse, quotaEntriesEqual, resolveTuiOptions, runAgyUpdateFlow, scheduleAutoUpdateCheck,
  removeMcpServerFromLists, settingsContentSignature, shouldRunAutoUpdateCheck, shouldShowQuotaIndicator, stableStringify, subscribeAgyRpcEvents, subscribePluginUpdated, subscribeServerReconnect, toggleMcpServerAccess,
  validateQuotaBridgePortInput, validateQuotaBridgeTokenInput,
  type AgyCommandId, type AgyMcpListKind, type AgyTuiOptions, type ComposerTopBannerView, type PluginUpdateStatus, type QuotaBadgeLevel, type QuotaBadgeView,
  type QuotaEntryLike, type QuotaSidebarAlert, type QuotaSidebarRow, type QuotaSidebarView, type SettingsRowId,
} from "./tui-helpers.js";

const PROVIDER_ID = AGY_RPC_ID;
const RECONNECT_DEBOUNCE_MS = 2_000;

const MCP_LIST_META: Record<AgyMcpListKind, { readonly title: string }> = {
  codeMode: { title: "Code Mode MCP servers" },
  mcpForward: { title: "MCP forwarding servers" },
};

interface ScrollBoxLike {
  scrollBy?: (delta: number) => void;
  scrollTo?: (pos: number) => void;
  scrollHeight?: number;
  height?: unknown;
  viewportHeight?: unknown;
  viewHeight?: unknown;
  clientHeight?: unknown;
  viewport?: { readonly height?: unknown } | unknown;
  view?: { readonly height?: unknown } | unknown;
  dimensions?: { readonly height?: unknown } | unknown;
}

function scrollboxViewportHeight(scrollbox: ScrollBoxLike | undefined, fallback: number): number {
  const candidates: unknown[] = [
    scrollbox?.viewportHeight,
    scrollbox?.viewHeight,
    scrollbox?.clientHeight,
    scrollbox?.height,
    isRecord(scrollbox?.viewport) ? scrollbox.viewport.height : undefined,
    isRecord(scrollbox?.view) ? scrollbox.view.height : undefined,
    isRecord(scrollbox?.dimensions) ? scrollbox.dimensions.height : undefined,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) return Math.floor(candidate);
  }
  return typeof fallback === "number" && Number.isFinite(fallback) && fallback > 0 ? Math.floor(fallback) : 1;
}

const SUBMENU_KINDS: Partial<Record<SettingsRowId, AgyMcpListKind>> = {
  "codeMode.mcpServers": "codeMode", "mcpForward.servers": "mcpForward",
};

type MarkdownSyntaxStyleEntry = { readonly fg?: unknown; readonly bold?: boolean; readonly italic?: boolean; readonly strikethrough?: boolean; readonly dim?: boolean; readonly underline?: boolean };
const MARKDOWN_TOKEN_KEYS = [["heading"], ["strong", "bold"], ["emphasis", "emph", "italic", "em"], ["blockQuote", "quote"], ["code"], ["link"], ["linkText", "link"], ["listItem", "list"]] as const;
const isMarkdownToken = (value: unknown) => (typeof value === "string" && value !== "") || (value !== null && typeof value === "object");
function extractMarkdownThemeTokens(themeMarkdown: unknown): readonly unknown[] {
  const record = themeMarkdown && typeof themeMarkdown === "object" ? (themeMarkdown as Record<string, unknown>) : undefined;
  return MARKDOWN_TOKEN_KEYS.map((keys) => record ? keys.map((key) => record[key]).find(isMarkdownToken) : undefined);
}

function buildMarkdownSyntaxStyles(themeMarkdown: unknown): Record<string, MarkdownSyntaxStyleEntry> {
  const [heading, strong, emph, blockQuote, code, link, linkText, list] = extractMarkdownThemeTokens(themeMarkdown);
  const withFg = (entry: MarkdownSyntaxStyleEntry, fg: unknown): MarkdownSyntaxStyleEntry => (fg ? { ...entry, fg } : entry);
  return {
    ...Object.fromEntries(["", ".1", ".2", ".3", ".4", ".5", ".6"].map((s) => [`markup.heading${s}`, withFg({ bold: true }, heading)])),
    "markup.strong": withFg({ bold: true }, strong), "markup.bold": withFg({ bold: true }, strong),
    "markup.italic": withFg({ italic: true }, emph), "markup.strikethrough": { strikethrough: true },
    "markup.quote": withFg({ dim: true }, blockQuote), "markup.raw": withFg({ dim: true }, code), "markup.raw.inline": withFg({ dim: true }, code),
    "markup.link": withFg({ underline: true }, link), "markup.link.label": withFg({ underline: true }, linkText), "markup.link.url": withFg({ underline: true, dim: true }, link),
    "markup.list": withFg({ dim: true }, list), "punctuation.special": { dim: true }, "punctuation.delimiter": { dim: true },
  };
}

// Host supplies `@opentui/core` only at TUI runtime; dynamic import keeps plugin bundling clean.
async function loadMarkdownSyntaxStyle(scene: unknown, themeMarkdown?: unknown): Promise<unknown> {
  if (!scene) return undefined;
  try {
    const mod: any = await import("@opentui/core");
    return typeof mod?.SyntaxStyle?.fromStyles === "function" ? mod.SyntaxStyle.fromStyles(buildMarkdownSyntaxStyles(themeMarkdown), scene) : undefined;
  } catch {
    return undefined;
  }
}

export default Plugin.define({
  id: "opencode-agy-client.tui",
  async setup(context) {
    const rpc = context.client.rpc(AgyRpc);
    const cleanups: Array<() => void> = [];
    let disposed = false;
    const quotaSeq = createQuotaSequenceGuard();
    const quotaDialogSeq = createQuotaSequenceGuard();
    const runCleanups = () => {
      if (disposed) return;
      disposed = true;
      quotaSeq.invalidate();
      for (let i = cleanups.length - 1; i >= 0; i -= 1) {
        try { cleanups[i]?.(); } catch {}
      }
    };
    const destroyMarkdownStyle = (style: unknown) => {
      if (!style || typeof (style as { destroy?: unknown }).destroy !== "function") return;
      const destroy = () => { try { (style as { destroy: () => void }).destroy(); } catch {} };
      let idle: unknown;
      try { idle = (context.renderer as { idle?: () => unknown } | undefined)?.idle?.(); } catch { destroy(); return; }
      if (idle && typeof (idle as { then?: unknown }).then === "function") void Promise.resolve(idle).then(destroy, destroy);
      else destroy();
    };

    try {
    const [markdownSyntaxStyle, setMarkdownSyntaxStyle] = createSignal<unknown>(undefined);
    cleanups.push(() => destroyMarkdownStyle(markdownSyntaxStyle()));
    let cachedThemeMode: string | undefined;
    let cachedThemeTokens: readonly unknown[] | undefined;
    let cachedThemeFingerprint: string | undefined;
    const markdownThemeFingerprint = () => {
      const mode = String(context.themeMode);
      const tokens = extractMarkdownThemeTokens(context.theme?.markdown);
      const previousTokens = cachedThemeTokens;
      if (cachedThemeFingerprint !== undefined && cachedThemeMode === mode && previousTokens !== undefined && previousTokens.length === tokens.length && tokens.every((token, index) => Object.is(token, previousTokens[index]))) return cachedThemeFingerprint;
      const fingerprint = `${mode}:${stableStringify(tokens)}`;
      cachedThemeMode = mode;
      cachedThemeTokens = tokens;
      cachedThemeFingerprint = fingerprint;
      return fingerprint;
    };
    let lastMarkdownFingerprint = markdownThemeFingerprint();
    let markdownStyleSeq = 0;
    let markdownStyleRequested = false;
    let markdownStylePromise: Promise<void> | null = null;
    const loadMarkdownSyntaxStyleNow = (): Promise<void> => {
      const seq = ++markdownStyleSeq;
      lastMarkdownFingerprint = markdownThemeFingerprint();
      const promise = (async () => {
        const style = await loadMarkdownSyntaxStyle(context.renderer?.nativeScene, context.theme?.markdown);
        if (disposed || seq !== markdownStyleSeq) { destroyMarkdownStyle(style); return; }
        const previousStyle = markdownSyntaxStyle();
        setMarkdownSyntaxStyle(style);
        if (previousStyle && previousStyle !== style) destroyMarkdownStyle(previousStyle);
      })();
      markdownStylePromise = promise;
      const clear = () => { if (markdownStylePromise === promise) markdownStylePromise = null; };
      void promise.then(clear, clear);
      return promise;
    };
    const ensureMarkdownSyntaxStyle = (): Promise<void> => {
      if (disposed) return Promise.resolve();
      markdownStyleRequested = true;
      if (markdownSyntaxStyle() !== undefined) return Promise.resolve();
      if (markdownStylePromise) return markdownStylePromise;
      return loadMarkdownSyntaxStyleNow();
    };
    const [hydrated, setHydrated] = createSignal(false);
    const [tuiOpts, setTuiOpts] = createSignal<AgyTuiOptions>(resolveTuiOptions(undefined));
    const [quotaPluginActive, setQuotaPluginActive] = createSignal(false);
    const [settingsSnapshot, setSettingsSnapshot] = createSignal<AgySettingsSnapshot | undefined>(undefined);
    const [requiresRefresh, setRequiresRefresh] = createSignal(false);
    const [terminalDims, setTerminalDims] = createSignal({ width: context.renderer?.width || 80, height: context.renderer?.height || 32 });
    const onResize = (width?: unknown, height?: unknown) => {
      const nextWidth = typeof width === "number" && width > 0 ? width : typeof (width as { width?: unknown } | undefined)?.width === "number" ? (width as { width: number }).width : context.renderer?.width || 80;
      const nextHeight = typeof height === "number" && height > 0 ? height : typeof (width as { height?: unknown } | undefined)?.height === "number" ? (width as { height: number }).height : context.renderer?.height || 32;
      setTerminalDims((prev) => (prev.width === nextWidth && prev.height === nextHeight ? prev : { width: nextWidth, height: nextHeight }));
    };
    if (typeof context.renderer?.on === "function") {
      context.renderer.on("resize", onResize);
      cleanups.push(() => {
        const renderer = context.renderer as { off?: (event: string, handler: typeof onResize) => void; removeListener?: (event: string, handler: typeof onResize) => void } | undefined;
        if (typeof renderer?.off === "function") renderer.off("resize", onResize);
        else if (typeof renderer?.removeListener === "function") renderer.removeListener("resize", onResize);
      });
    }

    let checkedQuotaPlugin = false;
    let checkingQuotaPlugin = false;
    let quotaPluginGeneration = 0;
    let hydrationSeq = 0;
    let reconnectDebounceTimer: ReturnType<typeof setTimeout> | undefined;
    let reconnectSyncInFlight = false;
    let refreshingCount = 0;
    let lastRefreshedAt = 0;
    let blockStateVersion = 0;
    let updateStatus: PluginUpdateStatus = "idle";

    const [updatePrefs, setUpdatePrefs] = context.storage.store("agy-update-prefs", { initial: { lastCheckedAt: 0, updateAvailable: false } });
    const [quotaState, updateQuotaState] = context.storage.memory("agy-quota-indicator", {
      initial: { entries: [] as QuotaEntryLike[], alert: undefined as string | undefined, block: undefined as AgyBlockState | undefined },
    });

    const [nowTick, setNowTick] = createSignal(Date.now());
    let nowTimer: ReturnType<typeof setInterval> | undefined;
    const clearNowTimer = () => { if (nowTimer !== undefined) { clearInterval(nowTimer); nowTimer = undefined; } };
    const hasTimedNowData = (nowMs: number) => {
      const entries = Array.isArray(quotaState.entries) ? quotaState.entries : [];
      const block = quotaState.block;
      const blockTimed = block?.kind === "cooldown" && typeof block.untilMs === "number" && Number.isFinite(block.untilMs) && block.untilMs > nowMs;
      return entries.some((entry) => typeof entry.resetTimeIso === "string" && entry.resetTimeIso !== "") || blockTimed;
    };
    const syncNowTimer = () => {
      const now = Date.now();
      if (disposed || !hasTimedNowData(now)) { clearNowTimer(); return; }
      if (nowTimer !== undefined) return;
      setNowTick(now);
      nowTimer = setInterval(() => {
        const tickNow = Date.now();
        setNowTick(tickNow);
        if (disposed || !hasTimedNowData(tickNow)) clearNowTimer();
      }, 60_000);
      (nowTimer as unknown as { unref?: () => void }).unref?.();
    };
    cleanups.push(clearNowTimer);
    syncNowTimer();

    const updateAvailable = () => (updatePrefs as { readonly updateAvailable?: unknown }).updateAvailable === true;
    const setUpdateAvailable = (available: boolean) => {
      if (updateAvailable() === available) return;
      void setUpdatePrefs((d) => { (d as { updateAvailable?: boolean }).updateAvailable = available; }).catch(() => undefined);
    };

    const autoUpdateCheckEnabled = () => settingsSnapshot()?.effective.updates.autoCheck ?? true;
    const isQuotaIndicatorVisible = () => shouldShowQuotaIndicator(tuiOpts().quotaIndicator, quotaPluginActive());
    const isQuotaSurfaceActive = () => isQuotaIndicatorVisible() || tuiOpts().sidebar;
    const isQuotaPollingPaused = () => isBlockActive(quotaState.block, Date.now());
    const isAgyModelActive = () => context.ui.model.current()?.providerID === PROVIDER_ID;
    const isBlockedKind = (b: AgyBlockState): boolean => b.kind === "cooldown" || b.kind === "tos_disabled";
    const quotaPollingActive = () => hydrated() && isQuotaSurfaceActive() && isAgyModelActive() && !isQuotaPollingPaused();

    async function ensureQuotaPluginChecked(): Promise<void> {
      if (checkedQuotaPlugin || checkingQuotaPlugin || disposed) return;
      checkingQuotaPlugin = true;
      const generation = quotaPluginGeneration;
      try {
        const listed = await context.client.plugin.list({ location: context.location ?? context.data.location.default() }).catch(() => undefined);
        if (generation !== quotaPluginGeneration || disposed) return;
        if (listed !== undefined) checkedQuotaPlugin = true;
        setQuotaPluginActive(hasOpencodeQuotaPlugin(listed));
      } finally {
        checkingQuotaPlugin = false;
        if (!disposed && generation !== quotaPluginGeneration && tuiOpts().quotaIndicator !== false) void ensureQuotaPluginChecked();
      }
    }

    let settingsVersion = 0;
    let lastSettingsSignature = "";

    function applySettingsSnapshot(snapshot: AgySettingsSnapshot, opts?: { readonly requiresRefresh?: boolean; readonly changedKeys?: readonly string[] }): void {
      if (opts?.requiresRefresh) setRequiresRefresh(true);
      else if (opts?.requiresRefresh === false && (!Array.isArray(opts.changedKeys) || opts.changedKeys.length > 0)) setRequiresRefresh(false);
      if (snapshot === settingsSnapshot()) return;
      const signature = settingsContentSignature(snapshot);
      if (signature !== "" && signature === lastSettingsSignature) return;
      lastSettingsSignature = signature;
      settingsVersion += 1;
      setSettingsSnapshot(snapshot);
      const nextTui = applySettingsToTuiOptions(tuiOpts(), snapshot.effective.tui);
      setTuiOpts(nextTui);
      if (nextTui.quotaIndicator !== false) void ensureQuotaPluginChecked();
    }

    function setQuotaAlert(block: AgyBlockState | undefined, alert: string | undefined, entries?: readonly QuotaEntryLike[]): void {
      const nextBlock = !block || block.kind === "none" ? undefined : block;
      const nextAlert = alert || undefined;
      const entriesProvided = entries !== undefined;
      const entriesEqual = !entriesProvided || quotaEntriesEqual(quotaState.entries, entries);
      if (entriesEqual && blockStatesEqual(quotaState.block, nextBlock) && quotaState.alert === nextAlert) return;
      updateQuotaState((d) => {
        if (entriesProvided && !entriesEqual) d.entries = entries.map((e) => ({ ...e }));
        d.block = nextBlock;
        d.alert = nextAlert;
      });
      syncNowTimer();
    }

    const applyBlockTransition = (ev: { readonly kind: "state_changed"; readonly block: AgyBlockState } | { readonly kind: "quota_updated" } | { readonly kind: "session_reset" }, entries?: readonly QuotaEntryLike[]) => {
      const tr = nextBlockAlertState({ block: quotaState.block, alert: quotaState.alert }, ev);
      setQuotaAlert(tr.block, tr.alert, entries);
      return tr;
    };

    function applyQuotaRpcError(err: unknown): void {
      const block = extractBlockStateFromRpcError(err);
      if (isBlockedKind(block)) { blockStateVersion += 1; setQuotaAlert(block, block.message); return; }
      if (isQuotaPollingPaused()) return;
      blockStateVersion += 1;
      setQuotaAlert(undefined, block.message);
    }

    const currentSessionID = () => { const r = context.ui.router.current(); return r?.type === "session" ? r.sessionID : undefined; };
    const currentLocation = (sessionID?: string) => {
      const resolved = sessionID ?? currentSessionID();
      return (resolved ? context.data.session.get(resolved)?.location : undefined) ?? context.location ?? context.data.location.default();
    };
    const currentRpcOptions = (sessionID?: string) => { const dir = currentLocation(sessionID)?.directory; return dir ? { location: { directory: dir } } : undefined; };

    async function fetchQuota(options?: { readonly force?: boolean; readonly sessionID?: string; readonly dialog?: boolean }): Promise<void> {
      const dialog = options?.dialog === true;
      if (!dialog && !options?.force && (refreshingCount > 0 || isQuotaPollingPaused())) return;
      const seq = quotaSeq.next();
      const dialogSeq = dialog ? quotaDialogSeq.next() : 0;
      refreshingCount += 1;
      let failed = false;
      try {
        const res = parseQuotaResponse(await rpc.quota({}, currentRpcOptions(options?.sessionID ?? currentSessionID())));
        if (disposed) return;
        if (quotaSeq.isLatest(seq)) {
          blockStateVersion += 1;
          lastRefreshedAt = Date.now();
          applyBlockTransition({ kind: "quota_updated" }, res.entries);
        }
        if (dialog && quotaDialogSeq.isLatest(dialogSeq)) {
          showTextDialog("Antigravity Quota", formatQuotaDialogMessage(res.entries, res.text, Date.now()), "large", { markdown: false });
        }
      } catch (err) {
        if (disposed) return;
        if (quotaSeq.isLatest(seq)) {
          failed = true;
          applyQuotaRpcError(err);
        }
        if (dialog && quotaDialogSeq.isLatest(dialogSeq)) toast("Antigravity Quota", formatRpcError(err), "error");
      } finally {
        refreshingCount = Math.max(0, refreshingCount - 1);
        if (failed && !disposed && !isQuotaPollingPaused() && quotaPollingActive()) scheduleQuotaTimer(QUOTA_REFRESH_INTERVAL_MS);
        else scheduleQuotaPoll();
      }
    }

    let quotaTimer: ReturnType<typeof setTimeout> | undefined;
    function clearQuotaTimer(): void { if (quotaTimer !== undefined) { clearTimeout(quotaTimer); quotaTimer = undefined; } }
    cleanups.push(clearQuotaTimer);
    function scheduleQuotaTimer(delay: number): void {
      clearQuotaTimer();
      if (disposed) return;
      const boundedDelay = Number.isFinite(delay) ? Math.max(1, Math.min(QUOTA_REFRESH_INTERVAL_MS, delay)) : QUOTA_REFRESH_INTERVAL_MS;
      quotaTimer = setTimeout(() => {
        quotaTimer = undefined;
        const block = quotaState.block;
        if (block?.kind === "cooldown" && typeof block.untilMs === "number" && Number.isFinite(block.untilMs) && block.untilMs <= Date.now()) {
          blockStateVersion += 1;
          setQuotaAlert({ kind: "none" }, undefined);
          lastRefreshedAt = 0;
        }
        maybeRefreshQuota();
      }, boundedDelay);
      (quotaTimer as unknown as { unref?: () => void }).unref?.();
    }
    function scheduleQuotaPoll(): void {
      clearQuotaTimer();
      if (disposed) return;
      if (!quotaPollingActive()) {
        const block = quotaState.block;
        const now = Date.now();
        if (block?.kind === "cooldown" && isBlockActive(block, now) && typeof block.untilMs === "number" && Number.isFinite(block.untilMs)) {
          const delay = block.untilMs - now;
          if (delay > 0) scheduleQuotaTimer(delay);
        }
        return;
      }
      const age = lastRefreshedAt > 0 ? Math.max(0, Date.now() - lastRefreshedAt) : QUOTA_REFRESH_INTERVAL_MS;
      if (lastRefreshedAt === 0 || age >= QUOTA_REFRESH_INTERVAL_MS) { maybeRefreshQuota(); return; }
      scheduleQuotaTimer(Math.max(1, QUOTA_REFRESH_INTERVAL_MS - age));
    }
    function maybeRefreshQuota(): void {
      if (disposed) return;
      if (!quotaPollingActive()) { scheduleQuotaPoll(); return; }
      if (lastRefreshedAt !== 0 && Date.now() - lastRefreshedAt < QUOTA_REFRESH_INTERVAL_MS) { scheduleQuotaPoll(); return; }
      void fetchQuota();
    }

    async function syncAfterReconnect(): Promise<void> {
      if (reconnectSyncInFlight || disposed) return;
      reconnectSyncInFlight = true;
      const startBlockStateVersion = blockStateVersion;
      try {
        const rpcOpts = currentRpcOptions(currentSessionID());
        const [status, latestRaw] = await Promise.all([rpc.status({}, rpcOpts).catch(() => undefined), rpc.getSettings({}, rpcOpts).catch(() => undefined)]);
        if (disposed) return;
        const latestSettings = parseSettingsSnapshot(latestRaw);
        if (latestSettings) applySettingsSnapshot(latestSettings);
        if (!checkedQuotaPlugin && tuiOpts().quotaIndicator !== false) void ensureQuotaPluginChecked();
        if (status === undefined) return;
        const block = parseStatusResponse(status).block;
        if (block && blockStateVersion !== startBlockStateVersion) return;
        lastRefreshedAt = 0;
        if (block) {
          quotaSeq.invalidate();
          blockStateVersion += 1;
          applyBlockTransition({ kind: "state_changed", block });
          if (isBlockActive(block, Date.now())) { scheduleQuotaPoll(); return; }
        }
        if (isQuotaSurfaceActive() && isAgyModelActive()) void fetchQuota({ force: true });
      } finally {
        reconnectSyncInFlight = false;
      }
    }

    function scheduleReconnectSync(): void {
      if (disposed) return;
      if (reconnectDebounceTimer !== undefined) clearTimeout(reconnectDebounceTimer);
      reconnectDebounceTimer = setTimeout(() => {
        reconnectDebounceTimer = undefined;
        if (!disposed) void syncAfterReconnect();
      }, RECONNECT_DEBOUNCE_MS);
      (reconnectDebounceTimer as unknown as { unref?: () => void }).unref?.();
    }

    const baseText = () => context.theme.text.base;
    const mutedColor = () => context.theme.text.muted;
    const quotaColor = (level: QuotaBadgeLevel) => {
      if (level === "low") return context.theme.markdown.heading;
      if (level === "warn") return context.theme.markdown.code;
      return context.theme.markdown.blockQuote;
    };
    const alertColor = (level: "warn" | "low") => {
      if (level === "low") return context.theme.text.feedback.error.base;
      return context.theme.text.feedback.warning.base;
    };
    const badgeColor = (b: QuotaBadgeView) => (b.isAlert && b.level !== "ok" ? alertColor(b.level) : quotaColor(b.level));
    const toast = (title: string | undefined, message: string, variant: "info" | "success" | "warning" | "error", duration?: number, sessionID?: string) =>
      context.ui.toast.show({ ...(title !== undefined ? { title } : {}), message, variant, ...(duration !== undefined ? { duration } : {}), ...(sessionID ? { sessionID } : {}) });
    const notifyAttention = (title: string, message: string, soundName: "error" | "done") => {
      try {
        const result = context.attention?.notify?.({ title, message, notification: { when: "blurred" }, sound: { name: soundName, when: "always" } });
        if (result && typeof (result as { then?: unknown }).then === "function") void (result as Promise<unknown>).catch(() => {});
      } catch {}
    };

    function currentBadge(): QuotaBadgeView | undefined {
      const model = context.ui.model.current();
      return !isQuotaIndicatorVisible() || model?.providerID !== PROVIDER_ID
        ? undefined
        : formatQuotaBadge(quotaState.entries, model.modelID, nowTick(), { block: quotaState.block, alert: quotaState.alert });
    }

    let visibleBadge: (input?: { readonly mode?: string; readonly showDetails?: boolean }) => QuotaBadgeView | undefined = () => undefined;
    let currentSidebar: () => QuotaSidebarView | undefined = () => undefined;
    let currentHomeAlert: () => QuotaSidebarAlert | undefined = () => undefined;
    let currentComposerBanner: () => ComposerTopBannerView | null = () => null;

    function showTextDialog(title: string, message: string, size: "large" | "xlarge", options?: { readonly markdown?: boolean }): void {
      if (options?.markdown) void ensureMarkdownSyntaxStyle();
      const [copyFeedback, setCopyFeedback] = createSignal("");
      let copyTimer: ReturnType<typeof setTimeout> | undefined;
      const clearCopyTimer = () => { if (copyTimer !== undefined) { clearTimeout(copyTimer); copyTimer = undefined; } };
      const onDialogClose = () => {
        clearCopyTimer();
        const idx = cleanups.indexOf(clearCopyTimer);
        if (idx !== -1) cleanups.splice(idx, 1);
      };
      const clearCopyFeedback = () => { onDialogClose(); setCopyFeedback(""); };
      cleanups.push(clearCopyTimer);
      const copyDialogText = () => {
        const renderer = context.renderer as { readonly copyToClipboardOSC52?: unknown } | undefined;
        let copied = false;
        if (typeof renderer?.copyToClipboardOSC52 === "function") {
          try {
            copied = (renderer.copyToClipboardOSC52 as (text: string) => unknown).call(renderer, message.replaceAll("\0", "")) !== false;
          } catch {
            copied = false;
          }
        }
        setCopyFeedback(copied ? "Copied" : "Copy unavailable");
        clearCopyTimer();
        copyTimer = setTimeout(() => { copyTimer = undefined; setCopyFeedback(""); }, 2000);
        (copyTimer as unknown as { unref?: () => void }).unref?.();
      };
      const close = () => { clearCopyFeedback(); context.ui.dialog.clear(); };
      const dialogTheme = typeof context.theme?.surface === "function" ? context.theme.surface("dialog") : context.theme;
      const dialogTextToken = typeof dialogTheme?.text === "string" ? dialogTheme.text : dialogTheme?.text?.base;
      const dialogMutedToken = typeof dialogTheme?.text?.muted === "string" ? dialogTheme.text.muted : dialogTheme?.muted;
      const dialogBase = dialogTextToken ?? dialogTheme?.foreground ?? dialogTheme?.base ?? baseText();
      const dialogMuted = dialogMutedToken ?? mutedColor();
      const dialogAccentBg = dialogTheme?.background?.action?.primary?.focused ?? dialogTheme?.accentBackground ?? dialogTheme?.background?.accent ?? context.theme.background.action.primary.focused;
      const dialogAccentFg = dialogTheme?.text?.action?.primary?.focused ?? dialogTheme?.accent ?? context.theme.text.action.primary.focused;
      context.ui.dialog.show(() => {
        const scrollRef: { current: ScrollBoxLike | undefined } = { current: undefined };
        const scrollBy = (d: number) => scrollRef.current?.scrollBy?.(d);
        const dialogBodyHeight = () => Math.max(8, (terminalDims().height || context.renderer?.height || 32) - 8);
        const viewportHeight = () => scrollboxViewportHeight(scrollRef.current, dialogBodyHeight());
        const scrollBinds: ReadonlyArray<readonly [string, string, () => void]> = [
          ["up", "Scroll up", () => scrollBy(-1)], ["down", "Scroll down", () => scrollBy(1)],
          ["k", "Scroll up", () => scrollBy(-1)], ["j", "Scroll down", () => scrollBy(1)],
          ["pageup", "Page up", () => scrollBy(-viewportHeight())], ["pagedown", "Page down", () => scrollBy(viewportHeight())],
          ["home", "Scroll to top", () => scrollRef.current?.scrollTo?.(0)],
          ["end", "Scroll to bottom", () => scrollRef.current?.scrollTo?.(scrollRef.current?.scrollHeight ?? 9999)],
          ["c", "Copy dialog text", copyDialogText],
          ["return", formatDialogCloseTitle(title), close],
        ];
        context.keymap.layer(() => ({ mode: "modal", commands: scrollBinds.map(([bind, t, run]) => ({ bind, title: t, group: "Dialog", run })) }));

        return (
          <box flexDirection="column" paddingLeft={3} paddingRight={3} paddingBottom={1} gap={1}>
            <box flexDirection="row" justifyContent="space-between">
              <text fg={dialogBase}>{title}</text>
              <text flexShrink={0} fg={dialogMuted} onMouseUp={close}>esc</text>
            </box>
            <scrollbox ref={(el: ScrollBoxLike | undefined) => (scrollRef.current = el)} maxHeight={dialogBodyHeight()} contentOptions={{ minHeight: 0 }} scrollbarOptions={{ visible: true }}>
              {options?.markdown && markdownSyntaxStyle() ? <markdown content={message} syntaxStyle={markdownSyntaxStyle() as any} conceal fg={dialogMuted} /> : <text wrapMode="word" fg={dialogMuted}>{message}</text>}
            </scrollbox>
            <box flexDirection="row" justifyContent="space-between" alignItems="center">
              <text fg={dialogMuted}>↑/↓ scroll · c copy · enter close</text>
              <text fg={dialogMuted}>{copyFeedback()}</text>
              <box paddingLeft={3} paddingRight={3} onMouseUp={close} backgroundColor={dialogAccentBg}>
                <text fg={dialogAccentFg}>ok</text>
              </box>
            </box>
          </box>
        );
      }, onDialogClose);
      context.ui.dialog.set({ size, centered: true });
    }

    async function runStatus(verbose = false): Promise<void> {
      const sessionID = currentSessionID();
      const title = verbose ? "Antigravity Status (Verbose)" : "Antigravity Status";
      const startBlockStateVersion = blockStateVersion;
      try {
        const res = parseStatusResponse(await rpc.status({ ...(sessionID ? { sessionID } : {}), ...(verbose ? { verbose: true } : {}) }, currentRpcOptions(sessionID)));
        if (disposed) return;
        if (res.block && blockStateVersion === startBlockStateVersion) {
          quotaSeq.invalidate();
          blockStateVersion += 1;
          applyBlockTransition({ kind: "state_changed", block: res.block });
          scheduleQuotaPoll();
        }
        await ensureMarkdownSyntaxStyle();
        if (disposed) return;
        showTextDialog(title, res.markdown ?? res.summary, verbose ? "xlarge" : "large", { markdown: true });
      } catch (err) {
        if (disposed) return;
        toast(title, formatRpcError(err), "error");
      }
    }

    async function runRefresh(): Promise<void> {
      const sessionID = currentSessionID();
      if (!sessionID) { toast(undefined, "Open a session first before you refresh it.", "warning"); return; }
      try {
        await rpc.reset({ sessionID }, currentRpcOptions(sessionID));
        if (disposed) return;
        setRequiresRefresh(false);
        toast(undefined, "Session refreshed. OpenCode keeps your chat history. Your next message starts a new Antigravity session.", "success", undefined, sessionID);
      } catch (err) {
        if (disposed) return;
        toast(undefined, formatRpcError(err), "error", undefined, sessionID);
      }
    }

    async function runCheckForUpdates(options: { readonly manual: boolean }): Promise<void> {
      const location = currentLocation();
      const locInput = location ? { location } : undefined;
      await runAgyUpdateFlow(
        {
          isAborted: () => disposed,
          getStatus: () => updateStatus,
          setStatus: (s) => { updateStatus = s; },
          setUpdateAvailable,
          listPlugins: () => context.client.plugin.list(locInput),
          checkPlugin: (target) => context.client.plugin.check({ ...(location ? { location } : {}), target }),
          updatePlugin: (target) => context.client.plugin.update({ ...(location ? { location } : {}), targets: [target] }),
          recordLastCheckedAt: async (nowMs) => { await setUpdatePrefs((d) => { d.lastCheckedAt = nowMs; }).catch(() => undefined); },
          showInfo: (m) => toast("Antigravity Updates", m, "info"),
          showAutoUpdateAvailable: (v) => {
            const message = `${formatUpdateAvailableMessage(v)} Run "Antigravity: Check for updates" to install.`;
            toast("Antigravity Update Available", message, "info", 8000);
            notifyAttention("Antigravity Update Available", message, "done");
          },
          confirmInstall: async (v) => (await context.ui.dialog.confirm({ title: "Antigravity Update Available", message: `${formatUpdateAvailableMessage(v)}\n\nInstall now? OpenCode downloads the update and reloads the plugin.`, label: { confirm: "Install update", cancel: "Later" } })) === true,
          showUpdating: () => toast("Antigravity Update", "Updating Antigravity plugin...", "info"),
          showUpdated: () => toast("Antigravity Update", "Antigravity plugin updated. Reopen TUI windows to load TUI changes.", "success"),
          showError: (m) => toast("Antigravity Updates", m, "error"),
        },
        options,
      );
    }

    async function commitSettingsPatch(patch: AgyUpdateSettingsInput, note?: string): Promise<boolean> {
      try {
        const res = parseSettingsChangedEvent(await rpc.updateSettings(patch, currentRpcOptions()));
        if (disposed || !res) return false;
        applySettingsSnapshot(res, { requiresRefresh: res.requiresRefresh, changedKeys: res.changedKeys });
        const msg = note ?? (res.requiresRefresh ? "Saved. Refresh active sessions to apply changes now." : undefined);
        if (msg) toast("Antigravity Settings", msg, "info");
        return true;
      } catch (err) {
        if (!disposed) toast("Antigravity Settings", formatSettingsError(err), "error");
        return false;
      }
    }

    async function openMcpPicker(scope: AgyMcpListKind): Promise<void> {
      const meta = MCP_LIST_META[scope];
      const listsFor = (snap: AgySettingsSnapshot) => scope === "codeMode"
        ? { allow: snap.effective.codeMode.mcpAllow, deny: snap.effective.codeMode.mcpDeny }
        : { allow: snap.effective.mcpForward.allow, deny: snap.effective.mcpForward.deny };
      let currentName: string | undefined;
      while (!disposed) {
        const snap = settingsSnapshot();
        if (!snap) return;
        const { allow, deny } = listsFor(snap);
        const items = buildMcpServerPickerItems(snap.availableMcpServers, allow, deny, scope);
        if (items.length === 0) { toast(meta.title, "No OpenCode MCP servers found.", "info"); return; }
        const picking = context.ui.dialog.select<string>({
          title: meta.title, placeholder: "Filter MCP servers...", current: currentName, search: filterSelectOptions,
          options: items.map((item) => ({ value: item.name, title: `${item.enabled ? "[x] " : "[ ] "}${item.name}`, footer: item.stale ? "Remove" : item.enabled ? "On" : "Off", description: item.detail })),
        });
        context.ui.dialog.set({ size: "large" });
        const picked = await picking;
        if (!picked || disposed) return;
        const latestSnap = settingsSnapshot();
        if (!latestSnap) return;
        const latestLists = listsFor(latestSnap);
        const latestItems = buildMcpServerPickerItems(latestSnap.availableMcpServers, latestLists.allow, latestLists.deny, scope);
        const item = latestItems.find((x) => x.name === picked);
        currentName = picked;
        if (!item) continue;
        if (item.stale) {
          const next = removeMcpServerFromLists(latestLists.allow, latestLists.deny, picked);
          await commitSettingsPatch(scope === "codeMode" ? { codeMode: { mcpAllow: next.allow, mcpDeny: next.deny } } : { mcpForward: { allow: next.allow, deny: next.deny } });
          continue;
        }
        if (!item.eligible) {
          toast(meta.title, scope === "codeMode" ? `${item.name} cannot run in Code Mode.` : `${item.name} cannot be forwarded.`, "info");
          continue;
        }
        const next = toggleMcpServerAccess(latestLists.allow, latestLists.deny, picked, !item.enabled, scope);
        await commitSettingsPatch(scope === "codeMode" ? { codeMode: { mcpAllow: next.allow, mcpDeny: next.deny } } : { mcpForward: { allow: next.allow, deny: next.deny } });
      }
    }

    async function confirmAndResetAll(): Promise<void> {
      const snap = settingsSnapshot();
      if (!snap || !hasAnySettingsOverride(snap.overrides)) { toast("Antigravity Settings", "Already using default settings.", "info"); return; }
      const ok = await context.ui.dialog.confirm({ title: "Reset Antigravity Settings", message: "Clear all saved Antigravity settings and restore defaults?", label: { confirm: "Reset", cancel: "Cancel" } });
      if (!ok || disposed) return;
      try {
        const res = parseSettingsChangedEvent(await rpc.resetSettings({}, currentRpcOptions()));
        if (disposed || !res) return;
        applySettingsSnapshot(res, { requiresRefresh: res.requiresRefresh, changedKeys: res.changedKeys });
        toast("Antigravity Settings", "Settings reset to defaults.", "success");
      } catch (err) {
        if (!disposed) toast("Antigravity Settings", formatSettingsError(err), "error");
      }
    }

    async function editQuotaBridgePrompt(snap: AgySettingsSnapshot, field: "port" | "token"): Promise<void> {
      if (field === "port") {
        if (snap.quotaBridgePort.readOnly) { toast("Quota bridge port", `Read-only while ${QUOTA_BRIDGE_PORT_ENV} is set.`, "info"); return; }
        const raw = await context.ui.dialog.prompt({ title: "Quota bridge port", description: "Enter a port from 1 to 65535, or leave empty for an automatic port.", value: snap.quotaBridgePort.source === "storage" && snap.quotaBridgePort.port > 0 ? String(snap.quotaBridgePort.port) : "", placeholder: "Automatic" });
        if (raw === undefined || disposed) return;
        const parsed = validateQuotaBridgePortInput(raw);
        if (parsed.ok === false) { toast("Quota bridge port", parsed.message, "error"); return; }
        await commitSettingsPatch({ quotaBridge: { port: parsed.port } }, parsed.port === null ? "Quota bridge port set to automatic." : `Quota bridge port set to ${parsed.port}.`);
        return;
      }
      if (snap.quotaBridgeToken.readOnly) { toast("Quota bridge token", `Read-only while ${QUOTA_BRIDGE_TOKEN_ENV} is set.`, "info"); return; }
      const raw = await context.ui.dialog.prompt({ title: "Quota bridge token", description: "Enter 32+ characters with no spaces at the start or end. Submit empty to clear.", placeholder: "Leave empty to clear saved token" });
      if (raw === undefined || disposed) return;
      if (raw === "") { await commitSettingsPatch({ quotaBridge: { token: null } }, "Quota bridge token cleared."); return; }
      const parsed = validateQuotaBridgeTokenInput(raw);
      if (parsed.ok === false) { toast("Quota bridge token", parsed.message, "error"); return; }
      await commitSettingsPatch({ quotaBridge: { token: parsed.token } }, "Quota bridge token saved.");
    }

    async function openSettingsDialog(): Promise<void> {
      if (disposed) return;
      try {
        const fresh = parseSettingsSnapshot(await rpc.getSettings({}, currentRpcOptions()));
        if (disposed || !fresh) return;
        applySettingsSnapshot(fresh);
        if (fresh.legacyOptionsNotice) toast("Antigravity Settings", fresh.legacyOptionsNotice, "info", 8000);
        if (fresh.duplicateConnectionsNotice) toast("Antigravity Settings", fresh.duplicateConnectionsNotice, "warning", 8000);
      } catch (err) {
        if (!disposed) toast("Antigravity Settings", formatSettingsError(err), "error");
        return;
      }

      type DialogChoice = SettingsRowId | "refresh.now";
      let currentRow: DialogChoice | undefined;
      while (!disposed) {
        const snap = settingsSnapshot();
        if (!snap) return;

        const options: Array<{ value: DialogChoice; title: string; footer?: string; description?: string }> = requiresRefresh() && currentSessionID()
          ? [{ value: "refresh.now", title: "Apply changes to this session", footer: "Run /agy-refresh", description: "Refresh this session to apply the new settings now." }]
          : [];
        for (const item of buildSettingsMenuRows(snap)) if (item.kind !== "section") options.push({ value: item.id, title: item.label, footer: item.value, description: item.description });

        let triggerResetAll = false;
        const selecting = context.ui.dialog.select<DialogChoice>({
          title: "Antigravity Settings", placeholder: "Filter settings...", current: currentRow, options, search: filterSelectOptions,
          actions: [{ bind: "ctrl+r", title: "Reset all", side: "right", selection: "none", onTrigger: () => { triggerResetAll = true; context.ui.dialog.clear(); } }],
        });
        context.ui.dialog.set({ size: "large" });
        const selected = await selecting;
        if (disposed) return;
        if (triggerResetAll) { await confirmAndResetAll(); continue; }
        if (!selected) return;
        currentRow = selected;
        const latestSnap = settingsSnapshot();
        if (!latestSnap) return;

        if (selected === "refresh.now") { await runRefresh(); currentRow = undefined; continue; }
        if (selected === "updates.checkNow") { await runCheckForUpdates({ manual: true }); return; }
        if (selected === "quotaBridge.token.clear") { await commitSettingsPatch({ quotaBridge: { token: null } }, "Quota bridge token cleared."); continue; }
        if (selected === "quotaBridge.port" || selected === "quotaBridge.token") { await editQuotaBridgePrompt(latestSnap, selected === "quotaBridge.port" ? "port" : "token"); continue; }
        const submenuKind = SUBMENU_KINDS[selected];
        if (submenuKind) { await openMcpPicker(submenuKind); continue; }

        const ctrl = getAgyControlByRowId(selected);
        if (!ctrl) continue;
        if (ctrl.kind === "switch") {
          const next = !ctrl.read(latestSnap.effective);
          await commitSettingsPatch(ctrl.patch(next), ctrl.toastMessage?.(next));
        } else if (ctrl.options && ctrl.readSelect && ctrl.patchSelect) {
          const pickingOption = context.ui.dialog.select<string>({
            title: ctrl.tuiLabel, placeholder: "Choose option...", current: ctrl.readSelect(latestSnap.effective), search: filterSelectOptions,
            options: ctrl.options.map((o) => ({ value: o.value, title: o.label, ...(o.description ? { description: o.description } : {}) })),
          });
          context.ui.dialog.set({ size: "large" });
          const picked = await pickingOption;
          if (picked !== undefined && !disposed) await commitSettingsPatch(ctrl.patchSelect(picked));
        }
      }
    }

    const COMMAND_RUNNERS: Record<AgyCommandId, () => Promise<void>> = {
      status: () => runStatus(false), "status.verbose": () => runStatus(true), quota: () => fetchQuota({ force: true, dialog: true }),
      refresh: () => runRefresh(), "update.check": () => runCheckForUpdates({ manual: true }),
      "update.auto": async () => {
        const next = !autoUpdateCheckEnabled();
        await commitSettingsPatch({ updates: { autoCheck: next } }, next ? AUTO_UPDATE_TOAST_MESSAGES.on : AUTO_UPDATE_TOAST_MESSAGES.off);
      },
    };

    const defineCommandGetter = (command: Record<string, unknown>, prop: string, get: () => unknown) => Object.defineProperty(command, prop, { enumerable: true, get });
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        { id: "agy-client.settings", title: "Antigravity: Settings", description: "Configure Antigravity settings, quota display, and updates", group: "Antigravity", palette: true as const, enabled: () => tuiOpts().enabled, run: () => openSettingsDialog() },
        ...AGY_COMMAND_DESCRIPTORS.map((d) => {
          const command: Record<string, unknown> = { id: `agy-client.${d.id}`, title: d.title, description: d.description, group: d.group, palette: true as const, enabled: () => areUtilityCommandsEnabled(tuiOpts()), run: COMMAND_RUNNERS[d.id] };
          if (d.id === "update.auto") defineCommandGetter(command, "title", () => (autoUpdateCheckEnabled() ? AUTO_UPDATE_COMMAND_TITLES.on : AUTO_UPDATE_COMMAND_TITLES.off));
          if (d.id === "update.check") {
            defineCommandGetter(command, "title", () => (updateAvailable() ? "Antigravity: Check for updates (update available)" : d.title));
            defineCommandGetter(command, "suggested", () => updateAvailable());
          }
          if (d.id === "refresh") defineCommandGetter(command, "suggested", () => requiresRefresh());
          return command as any;
        }),
      ],
    }));

    const shouldAutoUpdate = () => shouldRunAutoUpdateCheck({ autoCheck: autoUpdateCheckEnabled(), lastCheckedAt: updatePrefs.lastCheckedAt }, Date.now());

    cleanups.push(createRoot((dispose: () => void) => {
        const memoizedCompactedBadge = createMemo<QuotaBadgeView | undefined>(() => {
          const badge = currentBadge();
          return badge ? compactQuotaBadgeForWidth(badge, terminalDims().width) : undefined;
        });
        visibleBadge = (input?: { readonly mode?: string; readonly showDetails?: boolean }): QuotaBadgeView | undefined => {
          const compacted = memoizedCompactedBadge();
          if (!compacted) return undefined;
          return compacted.isAlert || (input?.mode !== "shell" && input?.showDetails !== false) ? compacted : undefined;
        };
        currentSidebar = createMemo<QuotaSidebarView | undefined>(() =>
          !tuiOpts().sidebar || !isAgyModelActive()
            ? undefined
            : formatQuotaSidebar(quotaState.entries, { alert: quotaState.alert, block: quotaState.block, nowMs: nowTick() }),
        );
        currentHomeAlert = createMemo<QuotaSidebarAlert | undefined>(() => {
          const now = nowTick();
          return isBlockActive(quotaState.block, now) ? formatSidebarAlert(quotaState.alert, quotaState.block, now) : undefined;
        });
        currentComposerBanner = createMemo<ComposerTopBannerView | null>(() => {
          const homeAlert = currentHomeAlert();
          return buildComposerTopBanner({
            blocked: isAgyModelActive() && isBlockActive(quotaState.block, nowTick()),
            requiresRefresh: requiresRefresh(),
            updateAvailable: updateAvailable(),
            alertText: quotaState.alert ?? quotaState.block?.message,
            ...(homeAlert ? { level: homeAlert.level } : {}),
          });
        });
        createEffect(() => { maybeRefreshQuota(); });
        createEffect(() => {
          const fingerprint = markdownThemeFingerprint();
          if (fingerprint === lastMarkdownFingerprint) return;
          lastMarkdownFingerprint = fingerprint;
          if (!markdownStyleRequested) return;
          void loadMarkdownSyntaxStyleNow();
        });
        return dispose;
      }));

    cleanups.push(context.ui.slot({
        append: "prompt.footer",
        render: (input) => (
          <Show when={visibleBadge(input)}>
            {(badge: () => QuotaBadgeView) => (
              <box flexDirection="row" alignItems="center" flexShrink={quotaPluginActive() ? 0 : undefined} paddingLeft={quotaPluginActive() ? 2 : 0} flexGrow={quotaPluginActive() ? 0 : 1} justifyContent={quotaPluginActive() ? undefined : "flex-end"}>
                <box flexDirection="row" flexShrink={0} onMouseUp={() => void fetchQuota({ force: true, dialog: true })}>
                  <text fg={mutedColor()}>{badge().prefix}</text>
                  <text fg={badgeColor(badge())}>{badge().filled}</text>
                  <text fg={mutedColor()}>{badge().empty}</text>
                  <text fg={badgeColor(badge())}>{badge().pctText}</text>
                  <text fg={mutedColor()}>{badge().resetText}</text>
                </box>
              </box>
            )}
          </Show>
        ),
      }));
    cleanups.push(context.ui.slot({
        append: "sidebar.content",
        render: (input) => (
          <Show when={currentSidebar()}>
            {(view: () => QuotaSidebarView) => (
              <box flexDirection="column" onMouseUp={() => void fetchQuota({ force: true, dialog: true, sessionID: input?.sessionID })}>
                <text wrapMode="none" truncate fg={baseText()}>{view().title}</text>
                <Show when={view().rows.length > 0}>
                  <box flexDirection="column">
                    <For each={view().rows}>
                      {(row: QuotaSidebarRow) => (
                        <box flexDirection="column">
                          <box flexDirection="row" justifyContent="space-between">
                            <text wrapMode="none" truncate fg={mutedColor()}>{row.label}</text>
                            <text wrapMode="none" truncate flexShrink={0} fg={quotaColor(row.level)}>{row.pctText}</text>
                          </box>
                          <box flexDirection="row" justifyContent="space-between">
                            <box flexDirection="row" flexShrink={0}>
                              <text wrapMode="none" truncate fg={quotaColor(row.level)}>{row.filled}</text>
                              <text wrapMode="none" truncate fg={mutedColor()}>{row.empty}</text>
                            </box>
                            <Show when={row.resetText}><text wrapMode="none" truncate flexShrink={0} fg={mutedColor()}>{row.resetText}</text></Show>
                          </box>
                        </box>
                      )}
                    </For>
                  </box>
                </Show>
                <Show when={view().alert}>
                  {(alert: () => QuotaSidebarAlert) => (
                    <box paddingTop={view().rows.length > 0 ? 1 : 0}>
                      <text wrapMode="none" truncate fg={alertColor(alert().level)}>{alert().text}</text>
                    </box>
                  )}
                </Show>
              </box>
            )}
          </Show>
        ),
      }));
    cleanups.push(context.ui.slot({
        append: "home.footer.status",
        render: () => (
          <Show when={currentHomeAlert()}>
            {(alert: () => QuotaSidebarAlert) => <text wrapMode="none" truncate fg={alertColor(alert().level)}>{alert().text}</text>}
          </Show>
        ),
      }));
    cleanups.push(context.ui.slot({
        append: "session.composer.top",
        render: () => (
          <Show when={currentComposerBanner()}>
            {(banner: () => ComposerTopBannerView) => {
              const activate = () => {
                const current = banner();
                if (current.kind === "blocked") void runStatus(false);
                else if (current.kind === "refresh") void runRefresh();
                else void runCheckForUpdates({ manual: true });
              };
              return (
                <box onMouseUp={activate}>
                  <text wrapMode="none" truncate fg={banner().kind === "blocked" ? alertColor(banner().level === "low" ? "low" : "warn") : baseText()}>{banner().text}</text>
                </box>
              );
            }}
          </Show>
        ),
      }));
    cleanups.push(subscribeAgyRpcEvents(context.data, {
        onQuotaUpdated: (p) => {
          quotaSeq.next();
          blockStateVersion += 1;
          lastRefreshedAt = p.updatedAt;
          applyBlockTransition({ kind: "quota_updated" }, p.entries);
          scheduleQuotaPoll();
        },
        onStateChanged: (block) => {
          quotaSeq.invalidate();
          blockStateVersion += 1;
          const tr = applyBlockTransition({ kind: "state_changed", block });
          if (tr.notice) {
            toast(tr.notice.title, tr.notice.message, tr.notice.transition === "blocked" ? "warning" : "success", undefined, currentSessionID());
            notifyAttention(tr.notice.title, tr.notice.message, tr.notice.transition === "blocked" ? "error" : "done");
          }
          if (tr.resumed) { lastRefreshedAt = 0; if (isQuotaSurfaceActive() && isAgyModelActive()) void fetchQuota({ force: true }); }
          scheduleQuotaPoll();
        },
        onSessionReset: (payload) => {
          const active = currentSessionID();
          if (payload.sessionID && active && payload.sessionID !== active) return;
          quotaSeq.invalidate();
          blockStateVersion += 1;
          applyBlockTransition({ kind: "session_reset" });
          lastRefreshedAt = 0;
          scheduleQuotaPoll();
          toast("Antigravity", SESSION_RESET_TOAST_MESSAGE, "info", undefined, payload.sessionID ?? active);
        },
        onSettingsChanged: (event) => applySettingsSnapshot(event, { requiresRefresh: event.requiresRefresh, changedKeys: event.changedKeys }),
      }));
    cleanups.push(subscribeServerReconnect(context.data, () => scheduleReconnectSync()));
    if (typeof (context.data as { readonly on?: unknown } | undefined)?.on === "function") {
      cleanups.push(subscribePluginUpdated(context.data as any, () => {
        if (disposed) return;
        quotaPluginGeneration += 1;
        checkedQuotaPlugin = false;
        setUpdateAvailable(false);
        if (tuiOpts().quotaIndicator !== false) void ensureQuotaPluginChecked();
      }));
    }
    cleanups.push(() => { if (reconnectDebounceTimer !== undefined) { clearTimeout(reconnectDebounceTimer); reconnectDebounceTimer = undefined; } });

    async function hydrateInitialState(): Promise<void> {
      const seq = ++hydrationSeq;
      const startSettingsVersion = settingsVersion;
      const startBlockStateVersion = blockStateVersion;
      const quotaPluginPromise = tuiOpts().quotaIndicator !== false ? ensureQuotaPluginChecked() : Promise.resolve();
      const rpcOpts = currentRpcOptions();
      try {
        const [status, settingsRaw] = await Promise.all([
          rpc.status({}, rpcOpts).catch(() => undefined) as Promise<any>,
          rpc.getSettings({}, rpcOpts).catch(() => undefined),
        ]);
        if (disposed || seq !== hydrationSeq) return;
        const settings = parseSettingsSnapshot(settingsRaw);
        const settingsAdvanced = settingsVersion !== startSettingsVersion;
        if (!settings && !settingsAdvanced) setTuiOpts(resolveTuiOptions({ tui: status?.tui }));
        if (status !== undefined && blockStateVersion === startBlockStateVersion) {
          const block = parseStatusResponse(status).block;
          if (block && isBlockActive(block)) {
            quotaSeq.invalidate();
            blockStateVersion += 1;
            updateQuotaState((d) => { d.block = block; d.alert = block.message; });
          } else if (quotaState.block !== undefined || quotaState.alert !== undefined) {
            quotaSeq.invalidate();
            blockStateVersion += 1;
            updateQuotaState((d) => { d.block = undefined; d.alert = undefined; });
          }
          syncNowTimer();
        }
        if (settings && !settingsAdvanced) applySettingsSnapshot(settings);
      } finally {
        if (!disposed && seq === hydrationSeq) {
          setHydrated(true);
          if (!reconnectSyncInFlight) scheduleQuotaPoll();
        }
      }
      await quotaPluginPromise;
      if (disposed || seq !== hydrationSeq) return;
      if (shouldAutoUpdate()) cleanups.push(scheduleAutoUpdateCheck({ shouldCheck: shouldAutoUpdate, run: () => void runCheckForUpdates({ manual: false }), isDisposed: () => disposed }));
    }
    void hydrateInitialState().catch(() => {});

    return runCleanups;
    } catch (err) {
      runCleanups();
      throw err;
    }
  },
});
