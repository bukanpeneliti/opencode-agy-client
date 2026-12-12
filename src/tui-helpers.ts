/**
 * Pure helpers behind the optional `./tui` plugin entry (and shared with `./gui-experimental`).
 *
 * Everything here is plain TypeScript so `tsc --noEmit` covers the UI logic and
 * `src/tui.tsx` stays a thin JSX shell.
 */

import { AGY_RPC_EVENT_TYPES, type AgyBlockKind, type AgyBlockState } from "./rpc.js";

export type { AgyBlockKind, AgyBlockState };

export interface AgyTuiOptions {
  readonly enabled: boolean;
  readonly commands: boolean;
  readonly quotaIndicator: "auto" | boolean;
  readonly sidebar: boolean;
}

export type QuotaBadgeLevel = "ok" | "warn" | "low";

export interface QuotaEntryLike {
  readonly name: string;
  readonly percentRemaining: number;
  readonly label: string;
  readonly resetTimeIso?: string;
}

export interface QuotaUpdatedEventPayload {
  readonly entries: readonly QuotaEntryLike[];
  readonly text: string;
  readonly updatedAt: number;
}

export interface QuotaBadgeAlertInput {
  readonly block?: AgyBlockState;
  readonly alert?: string;
}

export interface QuotaBadgeView {
  readonly prefix: string;
  readonly filled: string;
  readonly empty: string;
  readonly pctText: string;
  readonly resetText: string;
  readonly level: QuotaBadgeLevel;
}

export interface QuotaSidebarRow {
  readonly key: string;
  readonly label: string;
  readonly filled: string;
  readonly empty: string;
  readonly pct: number;
  readonly pctText: string;
  readonly resetText: string;
  readonly level: QuotaBadgeLevel;
}

export interface QuotaSidebarAlert {
  readonly level: "warn" | "low";
  readonly text: string;
}

export interface QuotaSidebarView {
  readonly title: string;
  readonly rows: readonly QuotaSidebarRow[];
  readonly alert?: QuotaSidebarAlert;
}

const QUOTA_PLUGIN_PATTERN = /opencode-quota/i;
const TOS_DISABLED_PATTERN = /terms of service|account disabled|\btos\b|violation/i;
const COOLDOWN_PAUSE_PATTERN = /cooldown|paused|rate.?limit|429|resource_exhausted/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeSingleLine(text: string): string {
  return text
    .split(/\r?\n/)
    .map((part) => part.trim())
    .filter(Boolean)
    .join(" ");
}

function isBlockKind(value: unknown): value is AgyBlockKind {
  return value === "cooldown" || value === "tos_disabled" || value === "none";
}

/** Parses and sanitizes an array of quota entry objects from an RPC response or event. */
export function parseQuotaEntries(raw: unknown): QuotaEntryLike[] {
  if (!Array.isArray(raw)) return [];
  const entries: QuotaEntryLike[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (typeof item.name !== "string" || typeof item.label !== "string") continue;
    if (typeof item.percentRemaining !== "number" || !Number.isFinite(item.percentRemaining)) continue;
    entries.push({
      name: item.name,
      label: item.label,
      percentRemaining: item.percentRemaining,
      ...(typeof item.resetTimeIso === "string" ? { resetTimeIso: item.resetTimeIso } : {}),
    });
  }
  return entries;
}

/** Parses a server-pushed `quota_updated` RPC event payload, or returns `undefined` for legacy count-only payloads. */
export function parseQuotaUpdatedEventData(raw: unknown, nowMs = Date.now()): QuotaUpdatedEventPayload | undefined {
  if (!isRecord(raw)) return undefined;
  const payload = isRecord(raw.data) ? raw.data : raw;
  if (!Array.isArray(payload.entries)) return undefined;
  const entries = parseQuotaEntries(payload.entries);
  const text = typeof payload.text === "string" ? payload.text : "";
  const updatedAt =
    typeof payload.updatedAt === "number" && Number.isFinite(payload.updatedAt) && payload.updatedAt > 0
      ? payload.updatedAt
      : nowMs;
  return { entries, text, updatedAt };
}

/** Parses a structured `{ kind, untilMs?, message? }` block state from RPC status or `state_changed` events. */
export function parseBlockState(raw: unknown): AgyBlockState | undefined {
  if (!isRecord(raw)) return undefined;
  const payload = !isBlockKind(raw.kind) && isRecord(raw.data) ? raw.data : raw;
  if (!isBlockKind(payload.kind)) return undefined;
  const untilMs =
    typeof payload.untilMs === "number" && Number.isFinite(payload.untilMs) && payload.untilMs > 0
      ? payload.untilMs
      : undefined;
  const message =
    typeof payload.message === "string" && payload.message.trim()
      ? normalizeSingleLine(payload.message)
      : undefined;
  return {
    kind: payload.kind,
    ...(untilMs !== undefined ? { untilMs } : {}),
    ...(message !== undefined ? { message } : {}),
  };
}

/** Returns `true` while a cooldown or ToS disable block is actively pausing quota polling. */
export function isBlockActive(block: AgyBlockState | undefined, nowMs = Date.now()): boolean {
  if (!block || block.kind === "none") return false;
  if (block.kind === "tos_disabled") return true;
  if (typeof block.untilMs === "number" && Number.isFinite(block.untilMs)) {
    return nowMs < block.untilMs;
  }
  return true;
}

/**
 * Extracts structured cooldown/ToS block state from an RPC error payload (`quota_failed`
 * data `{ kind, untilMs, message }`), falling back to message classification for older servers.
 */
export function extractBlockStateFromRpcError(err: unknown): AgyBlockState {
  const message = formatRpcError(err);
  if (isRecord(err) && isRecord(err.data) && isBlockKind(err.data.kind)) {
    const untilMs =
      typeof err.data.untilMs === "number" && Number.isFinite(err.data.untilMs) && err.data.untilMs > 0
        ? err.data.untilMs
        : undefined;
    return {
      kind: err.data.kind,
      ...(untilMs !== undefined ? { untilMs } : {}),
      message,
    };
  }
  if (TOS_DISABLED_PATTERN.test(message)) {
    return { kind: "tos_disabled", message };
  }
  if (COOLDOWN_PAUSE_PATTERN.test(message)) {
    return { kind: "cooldown", message };
  }
  return { kind: "none", message };
}

/** Formats a compact remaining duration suffix for an active cooldown (` · 45s`, ` · 2m`, ` · 1h5m`). */
export function formatCompactCooldown(untilMs: number | undefined, nowMs = Date.now()): string {
  if (typeof untilMs !== "number" || !Number.isFinite(untilMs)) return "";
  const remainingMs = untilMs - nowMs;
  if (remainingMs <= 0) return "";
  const totalSec = Math.ceil(remainingMs / 1000);
  if (totalSec < 60) return ` · ${totalSec}s`;
  const totalMin = Math.ceil(totalSec / 60);
  if (totalMin >= 1440) return ` · ${Math.floor(totalMin / 1440)}d${Math.floor((totalMin % 1440) / 60)}h`;
  if (totalMin >= 60) return ` · ${Math.floor(totalMin / 60)}h${totalMin % 60}m`;
  return ` · ${totalMin}m`;
}

/** Normalizes the raw `tui` option object into the flags the TUI entry acts on. */
export function resolveTuiOptions(rawOptions: unknown): AgyTuiOptions {
  const root = isRecord(rawOptions) ? rawOptions : {};
  const rawTui = root.tui;
  if (rawTui === false) return { enabled: false, commands: false, quotaIndicator: false, sidebar: false };
  const tui = isRecord(rawTui) ? rawTui : {};
  const enabled = tui.enabled !== false;
  const commands = enabled && tui.commands !== false;
  const quotaIndicator: "auto" | boolean = !enabled
    ? false
    : typeof tui.quotaIndicator === "boolean"
      ? tui.quotaIndicator
      : "auto";
  const sidebar = enabled && tui.sidebar !== false;
  return { enabled, commands, quotaIndicator, sidebar };
}

function pluginIdentity(plugin: Record<string, unknown>): string[] {
  const values: unknown[] = [plugin.id, plugin.name, plugin.package];
  if (isRecord(plugin.source)) {
    values.push(plugin.source.package, plugin.source.target, plugin.source.path);
  }
  return values.filter((value): value is string => typeof value === "string");
}

/**
 * Detects an installed `opencode-quota` plugin from `client.plugin.list()` output,
 * accepting either the `{ data }` response or a bare array.
 */
export function hasOpencodeQuotaPlugin(plugins: unknown): boolean {
  const list = Array.isArray(plugins)
    ? plugins
    : isRecord(plugins) && Array.isArray(plugins.data)
      ? plugins.data
      : [];
  for (const plugin of list) {
    if (typeof plugin === "string") {
      if (QUOTA_PLUGIN_PATTERN.test(plugin)) return true;
      continue;
    }
    if (!isRecord(plugin)) continue;
    if (plugin.enabled === false || plugin.disabled === true) continue;
    if (isRecord(plugin.state) && plugin.state.status === "failed") continue;
    if (pluginIdentity(plugin).some((value) => QUOTA_PLUGIN_PATTERN.test(value))) return true;
  }
  return false;
}

/** Applies the `auto` rule: the built-in badge yields to an active quota plugin. */
export function shouldShowQuotaIndicator(mode: "auto" | boolean, quotaPluginActive: boolean): boolean {
  if (mode === "auto") return !quotaPluginActive;
  return mode;
}

export function formatBadgeReset(entry: QuotaEntryLike, roundedPct: number, nowMs: number): string {
  if (roundedPct >= 100) return "";
  const iso = entry.resetTimeIso;
  if (typeof iso !== "string" || iso.trim() === "") return "";
  const resetMs = Date.parse(iso);
  if (!Number.isFinite(resetMs)) return "";
  const diffMin = Math.floor((resetMs - nowMs) / 60_000);
  if (diffMin <= 0) return " · now";
  if (diffMin >= 1440) return ` · ${Math.floor(diffMin / 1440)}d${Math.floor((diffMin % 1440) / 60)}h`;
  if (diffMin >= 60) return ` · ${Math.floor(diffMin / 60)}h${diffMin % 60}m`;
  return ` · ${diffMin}m`;
}

function selectModelEntries(entries: readonly QuotaEntryLike[], modelID?: string): readonly QuotaEntryLike[] {
  const id = (modelID ?? "").toLowerCase();
  if (id.includes("claude") || id.includes("gpt")) {
    const filtered = entries.filter((entry) => /claude|gpt/i.test(`${entry.label ?? ""} ${entry.name ?? ""}`));
    return filtered.length > 0 ? filtered : entries;
  }
  if (id.includes("gemini") || id.includes("orchestrator")) {
    const filtered = entries.filter((entry) => /gemini/i.test(`${entry.label ?? ""} ${entry.name ?? ""}`));
    return filtered.length > 0 ? filtered : entries;
  }
  return entries;
}

const BAR_CELLS = 5;
const SIDEBAR_BAR_CELLS = 24;
const DIALOG_BAR_CELLS = 10;
const SIDEBAR_ALERT_MAX_CHARS = 160;

export function quotaLevel(pct: number): QuotaBadgeLevel {
  return pct <= 15 ? "low" : pct <= 35 ? "warn" : "ok";
}

function buildBarCells(pct: number, cells: number): { filled: string; empty: string } {
  const filledCount = Math.max(0, Math.min(cells, Math.round((pct / 100) * cells)));
  return {
    filled: "█".repeat(filledCount),
    empty: "░".repeat(cells - filledCount),
  };
}

/**
 * Resolves an active cooldown or ToS block from structured block state (preferred)
 * or fallback alert text so alerts are never masked by stale cached quota.
 */
export function resolveActiveBlockForBadge(
  alertInput: QuotaBadgeAlertInput | undefined,
  nowMs = Date.now(),
): { readonly kind: "tos_disabled" | "cooldown"; readonly untilMs?: number } | undefined {
  if (!alertInput) return undefined;
  const block = alertInput.block;
  if (block) {
    if (block.kind === "tos_disabled") return { kind: "tos_disabled" };
    if (block.kind === "cooldown" && isBlockActive(block, nowMs)) {
      return { kind: "cooldown", ...(block.untilMs !== undefined ? { untilMs: block.untilMs } : {}) };
    }
    if (block.kind === "cooldown") {
      // Explicit cooldown already expired; do not re-trigger it from stale alert text.
      return undefined;
    }
  }
  const raw = typeof alertInput.alert === "string" ? normalizeSingleLine(alertInput.alert) : "";
  if (!raw) return undefined;
  if (TOS_DISABLED_PATTERN.test(raw)) return { kind: "tos_disabled" };
  if (COOLDOWN_PAUSE_PATTERN.test(raw)) return { kind: "cooldown" };
  return undefined;
}

/**
 * Builds the compact footer badge from the lowest remaining quota bucket in the
 * active model's quota group: a 5-cell progress bar, percentage, and reset
 * countdown. Active cooldown or ToS blocks take priority over stale cached quota.
 */
export function formatQuotaBadge(
  entries: readonly QuotaEntryLike[],
  modelID?: string,
  nowMs = Date.now(),
  alertInput?: QuotaBadgeAlertInput,
): QuotaBadgeView | undefined {
  const activeBlock = resolveActiveBlockForBadge(alertInput, nowMs);
  if (activeBlock?.kind === "tos_disabled") {
    return {
      prefix: "AGY",
      filled: "",
      empty: "",
      pctText: " disabled",
      resetText: "",
      level: "low",
    };
  }
  if (activeBlock?.kind === "cooldown") {
    return {
      prefix: "AGY",
      filled: "",
      empty: "",
      pctText: " paused",
      resetText: formatCompactCooldown(activeBlock.untilMs, nowMs),
      level: "warn",
    };
  }

  if (!Array.isArray(entries)) return undefined;
  let lowestPct: number | undefined;
  let lowestEntry: QuotaEntryLike | undefined;
  for (const entry of selectModelEntries(entries, modelID)) {
    if (!entry || typeof entry.percentRemaining !== "number") continue;
    if (!Number.isFinite(entry.percentRemaining)) continue;
    const clamped = Math.min(100, Math.max(0, entry.percentRemaining));
    if (lowestPct === undefined || clamped < lowestPct) {
      lowestPct = clamped;
      lowestEntry = entry;
    }
  }
  if (lowestPct === undefined || lowestEntry === undefined) return undefined;
  const pct = Math.round(lowestPct);
  const level = quotaLevel(pct);
  const { filled, empty } = buildBarCells(pct, BAR_CELLS);
  const prefix = "AGY ";
  const pctText = ` ${pct}%`;
  const resetText = formatBadgeReset(lowestEntry, pct, nowMs);
  return { prefix, filled, empty, pctText, resetText, level };
}

const EMPTY_QUOTA_MESSAGE = "No Antigravity quota data available.";

function fallbackQuotaMessage(fallbackText: string): string {
  return fallbackText.trim() || EMPTY_QUOTA_MESSAGE;
}

function formatResetCountdown(resetMs: number, nowMs: number, prefix = "resets in"): string {
  const diffMin = Math.floor((resetMs - nowMs) / 60_000);
  if (diffMin <= 0) return "resetting";
  if (diffMin >= 1440) {
    return `${prefix} ${Math.floor(diffMin / 1440)}d ${Math.floor((diffMin % 1440) / 60)}h`;
  }
  if (diffMin >= 60) return `${prefix} ${Math.floor(diffMin / 60)}h ${diffMin % 60}m`;
  return `${prefix} ${diffMin}m`;
}

function formatResetCell(entry: QuotaEntryLike, roundedPct: number, nowMs: number, prefix = "resets in"): string {
  const iso = entry.resetTimeIso;
  if (typeof iso === "string" && iso.trim() !== "") {
    const resetMs = Date.parse(iso);
    if (Number.isFinite(resetMs)) return formatResetCountdown(resetMs, nowMs, prefix);
    return iso.trim();
  }
  return roundedPct >= 100 ? "full" : "";
}

/**
 * Formats quota entries as an aligned plain-text dialog message with a label,
 * 10-cell progress bar, percentage, and compact reset countdown column.
 */
export function formatQuotaDialogMessage(
  entries: readonly QuotaEntryLike[],
  fallbackText: string,
  nowMs = Date.now(),
): string {
  if (!Array.isArray(entries) || entries.length === 0) return fallbackQuotaMessage(fallbackText);
  const rows: Array<{ label: string; bar: string; pct: string; reset: string }> = [];
  for (const entry of entries) {
    if (!entry || typeof entry.percentRemaining !== "number") continue;
    if (!Number.isFinite(entry.percentRemaining)) continue;
    const clamped = Math.min(100, Math.max(0, entry.percentRemaining));
    const roundedPct = Math.round(clamped);
    const label = (entry.label || entry.name || "Quota").trim() || "Quota";
    const { filled, empty } = buildBarCells(roundedPct, DIALOG_BAR_CELLS);
    const bar = `${filled}${empty}`;
    rows.push({
      label,
      bar,
      pct: `${roundedPct}%`,
      reset: formatResetCell(entry, roundedPct, nowMs),
    });
  }
  if (rows.length === 0) return fallbackQuotaMessage(fallbackText);
  const labelWidth = Math.max(...rows.map((row) => row.label.length));
  return rows
    .map(
      (row) =>
        `${row.label.padEnd(labelWidth)}  ${row.bar}  ${row.pct.padStart(4)}${row.reset ? `  ${row.reset}` : ""}`,
    )
    .join("\n");
}

function truncateAlert(line: string): string {
  return line.length > SIDEBAR_ALERT_MAX_CHARS
    ? `${line.slice(0, SIDEBAR_ALERT_MAX_CHARS - 1).trimEnd()}…`
    : line;
}

/**
 * Normalizes a quota pause/error string (or structured `AgyBlockState`) for compact
 * sidebar/menu display and classifies severity so ToS/disabled/errors stand out from
 * temporary cooldown pauses.
 */
export function formatSidebarAlert(
  rawAlert?: string,
  block?: AgyBlockState,
  nowMs = Date.now(),
): QuotaSidebarAlert | undefined {
  if (block) {
    if (block.kind === "tos_disabled") {
      const line = normalizeSingleLine(
        block.message ?? rawAlert ?? "Antigravity access is disabled on this account for a Terms of Service violation.",
      );
      return line ? { level: "low", text: truncateAlert(line) } : undefined;
    }
    if (block.kind === "cooldown") {
      if (!isBlockActive(block, nowMs)) return undefined;
      const line = normalizeSingleLine(block.message ?? rawAlert ?? "Antigravity cooldown active.");
      return line ? { level: "warn", text: truncateAlert(line) } : undefined;
    }
  }
  if (typeof rawAlert !== "string") return undefined;
  const line = normalizeSingleLine(rawAlert);
  if (!line) return undefined;
  const text = truncateAlert(line);
  const isTosOrDisabled = TOS_DISABLED_PATTERN.test(line);
  const isCooldownOrPause = COOLDOWN_PAUSE_PATTERN.test(line);
  const level: "warn" | "low" = isTosOrDisabled ? "low" : isCooldownOrPause ? "warn" : "low";
  return { level, text };
}

/**
 * Builds the reactive sidebar quota view showing all valid quota buckets and any
 * active pause/error alert. Returns `undefined` when neither rows nor an alert exist.
 */
export function formatQuotaSidebar(
  entries: readonly QuotaEntryLike[],
  options?: { readonly alert?: string; readonly block?: AgyBlockState; readonly nowMs?: number },
): QuotaSidebarView | undefined {
  const nowMs = options?.nowMs ?? Date.now();
  const rows: QuotaSidebarRow[] = [];
  if (Array.isArray(entries)) {
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry || typeof entry.percentRemaining !== "number") continue;
      if (!Number.isFinite(entry.percentRemaining)) continue;
      const clamped = Math.min(100, Math.max(0, entry.percentRemaining));
      const pct = Math.round(clamped);
      const label = (entry.label || entry.name || "Quota").trim() || "Quota";
      const { filled, empty } = buildBarCells(pct, SIDEBAR_BAR_CELLS);
      rows.push({
        key: `${entry.name || label}#${i}`,
        label,
        filled,
        empty,
        pct,
        pctText: `${pct}%`,
        resetText: formatResetCell(entry, pct, nowMs, "in"),
        level: quotaLevel(pct),
      });
    }
  }
  const alert = formatSidebarAlert(options?.alert, options?.block, nowMs);
  if (rows.length === 0 && !alert) return undefined;
  return {
    title: "Antigravity Quota",
    rows,
    ...(alert ? { alert } : {}),
  };
}

/** Extracts a single-line message from an RPC failure of any shape. */
export function formatRpcError(err: unknown): string {
  let message = "";
  if (err instanceof Error && err.message.trim()) {
    message = err.message;
  } else if (typeof err === "string") {
    message = err;
  } else if (isRecord(err)) {
    if (typeof err.message === "string" && err.message.trim()) {
      message = err.message;
    } else if (isRecord(err.data) && typeof err.data.message === "string") {
      message = err.data.message;
    }
  }
  const line = normalizeSingleLine(message);
  return line || "Antigravity request failed.";
}

export interface QuotaSequenceGuard {
  /** Claims and returns the next monotonically increasing request sequence number. */
  next(): number;
  /** Returns true only when `seq` is the most recently issued request and has not been invalidated. */
  isLatest(seq: number): boolean;
  /** Invalidates all previously issued sequence numbers (for example, on plugin teardown). */
  invalidate(): void;
  /** Returns the current sequence number (0 before any claim or invalidation). */
  current(): number;
}

/**
 * Monotonic request-generation guard ensuring an older slow quota RPC reply
 * cannot overwrite state applied by a newer refresh, command, or teardown.
 */
export function createQuotaSequenceGuard(): QuotaSequenceGuard {
  let seq = 0;
  return {
    next() {
      seq += 1;
      return seq;
    },
    isLatest(candidate: number) {
      return candidate > 0 && candidate === seq;
    },
    invalidate() {
      seq += 1;
    },
    current() {
      return seq;
    },
  };
}

export interface ServerConnectedSource {
  readonly on?: (type: "server.connected", handler: () => void) => (() => void) | void;
}

/**
 * Subscribes to `server.connected` when supported by `context.data`, returning
 * an idempotent cleanup function that stops future callbacks after teardown.
 */
export function subscribeServerReconnect(
  data: ServerConnectedSource | undefined,
  onReconnect: () => void,
): () => void {
  if (typeof data?.on !== "function") return () => {};
  let active = true;
  const dispose = data.on("server.connected", () => {
    if (!active) return;
    onReconnect();
  });
  return () => {
    if (!active) return;
    active = false;
    if (typeof dispose === "function") dispose();
  };
}

export interface RpcEventStreamSource {
  readonly on?: (type: any, handler: (event: any) => void) => (() => void) | void;
  readonly listen?: (handler: (event: { readonly name?: string; readonly details?: any }) => void) => (() => void) | void;
}

export interface AgyRpcEventHandlers {
  readonly onQuotaUpdated?: (payload: QuotaUpdatedEventPayload) => void;
  readonly onStateChanged?: (state: AgyBlockState) => void;
}

/**
 * Subscribes to `rpc.agy-client.*` events over the host's shared auto-reconnecting
 * `data` stream (`context.data` in TUI or `server.data` in GUI), avoiding raw
 * `rpc.events.on` SSE streams that permanently die on server restart.
 */
export function subscribeAgyRpcEvents(
  data: RpcEventStreamSource | undefined,
  handlers: AgyRpcEventHandlers,
): () => void {
  if (!data) return () => {};
  let active = true;
  const cleanups: Array<() => void> = [];

  const handleQuotaEvent = (event: unknown) => {
    if (!active || !handlers.onQuotaUpdated) return;
    const payload = parseQuotaUpdatedEventData(event);
    if (payload) handlers.onQuotaUpdated(payload);
  };

  const handleStateEvent = (event: unknown) => {
    if (!active || !handlers.onStateChanged) return;
    const state = parseBlockState(event);
    if (state) handlers.onStateChanged(state);
  };

  if (typeof data.on === "function") {
    if (handlers.onQuotaUpdated) {
      const dispose = data.on(AGY_RPC_EVENT_TYPES.quotaUpdated, handleQuotaEvent);
      if (typeof dispose === "function") cleanups.push(dispose);
    }
    if (handlers.onStateChanged) {
      const dispose = data.on(AGY_RPC_EVENT_TYPES.stateChanged, handleStateEvent);
      if (typeof dispose === "function") cleanups.push(dispose);
    }
  } else if (typeof data.listen === "function") {
    const dispose = data.listen((entry) => {
      if (!active) return;
      const details = entry?.details;
      const type = typeof details?.type === "string" ? details.type : entry?.name;
      if (type === AGY_RPC_EVENT_TYPES.quotaUpdated) {
        handleQuotaEvent(details);
      } else if (type === AGY_RPC_EVENT_TYPES.stateChanged) {
        handleStateEvent(details);
      }
    });
    if (typeof dispose === "function") cleanups.push(dispose);
  }

  return () => {
    if (!active) return;
    active = false;
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {
        // Ignore listener teardown errors.
      }
    }
  };
}
