/**
 * Pure helpers behind the optional `./tui` plugin entry.
 *
 * Everything here is plain TypeScript so `tsc --noEmit` covers the TUI plugin's
 * logic and `src/tui.tsx` stays a thin JSX shell.
 */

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

function formatBadgeReset(entry: QuotaEntryLike, roundedPct: number, nowMs: number): string {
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

function quotaLevel(pct: number): QuotaBadgeLevel {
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
 * Builds the compact footer badge from the lowest remaining quota bucket in the
 * active model's quota group: a 5-cell progress bar, percentage, and reset
 * countdown.
 */
export function formatQuotaBadge(
  entries: readonly QuotaEntryLike[],
  modelID?: string,
  nowMs = Date.now(),
): QuotaBadgeView | undefined {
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

/**
 * Normalizes a quota pause/error string for compact sidebar display and classifies
 * severity so ToS/disabled/errors stand out from temporary cooldown pauses.
 */
export function formatSidebarAlert(rawAlert?: string): QuotaSidebarAlert | undefined {
  if (typeof rawAlert !== "string") return undefined;
  const line = rawAlert
    .split(/\r?\n/)
    .map((part) => part.trim())
    .filter(Boolean)
    .join(" ");
  if (!line) return undefined;
  const text =
    line.length > SIDEBAR_ALERT_MAX_CHARS
      ? `${line.slice(0, SIDEBAR_ALERT_MAX_CHARS - 1).trimEnd()}…`
      : line;
  const isTosOrDisabled = /terms of service|account disabled|\btos\b|violation/i.test(line);
  const isCooldownOrPause = /cooldown|paused|rate.?limit|429|resource_exhausted/i.test(line);
  const level: "warn" | "low" = isTosOrDisabled ? "low" : isCooldownOrPause ? "warn" : "low";
  return { level, text };
}

/**
 * Builds the reactive sidebar quota view showing all valid quota buckets and any
 * active pause/error alert. Returns `undefined` when neither rows nor an alert exist.
 */
export function formatQuotaSidebar(
  entries: readonly QuotaEntryLike[],
  options?: { readonly alert?: string; readonly nowMs?: number },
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
  const alert = formatSidebarAlert(options?.alert);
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
  const line = message
    .split(/\r?\n/)
    .map((part) => part.trim())
    .filter(Boolean)
    .join(" ");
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
