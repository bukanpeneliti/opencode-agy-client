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
}

export type QuotaBadgeLevel = "ok" | "warn" | "low";

export interface QuotaEntryLike {
  readonly name: string;
  readonly percentRemaining: number;
  readonly label: string;
  readonly resetTimeIso?: string;
}

const QUOTA_PLUGIN_PATTERN = /opencode-quota/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Normalizes the raw `tui` option object into the flags the TUI entry acts on. */
export function resolveTuiOptions(rawOptions: unknown): AgyTuiOptions {
  const root = isRecord(rawOptions) ? rawOptions : {};
  const rawTui = root.tui;
  if (rawTui === false) return { enabled: false, commands: false, quotaIndicator: false };
  const tui = isRecord(rawTui) ? rawTui : {};
  const enabled = tui.enabled !== false;
  const commands = enabled && tui.commands !== false;
  const quotaIndicator: "auto" | boolean = !enabled
    ? false
    : typeof tui.quotaIndicator === "boolean"
      ? tui.quotaIndicator
      : "auto";
  return { enabled, commands, quotaIndicator };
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

/** Builds the compact footer badge from the lowest remaining quota bucket. */
export function formatQuotaBadge(
  entries: readonly QuotaEntryLike[],
): { readonly text: string; readonly level: QuotaBadgeLevel } | undefined {
  if (!Array.isArray(entries)) return undefined;
  let lowest: number | undefined;
  for (const entry of entries) {
    if (!entry || typeof entry.percentRemaining !== "number") continue;
    if (!Number.isFinite(entry.percentRemaining)) continue;
    const clamped = Math.min(100, Math.max(0, entry.percentRemaining));
    if (lowest === undefined || clamped < lowest) lowest = clamped;
  }
  if (lowest === undefined) return undefined;
  const pct = Math.round(lowest);
  const level: QuotaBadgeLevel = pct <= 15 ? "low" : pct <= 35 ? "warn" : "ok";
  return { text: `AGY ${pct}%`, level };
}

const EMPTY_QUOTA_MESSAGE = "No Antigravity quota data available.";

function fallbackQuotaMessage(fallbackText: string): string {
  return fallbackText.trim() || EMPTY_QUOTA_MESSAGE;
}

function formatResetCountdown(resetMs: number, nowMs: number): string {
  const diffMin = Math.floor((resetMs - nowMs) / 60_000);
  if (diffMin <= 0) return "resetting";
  if (diffMin >= 1440) {
    return `resets in ${Math.floor(diffMin / 1440)}d ${Math.floor((diffMin % 1440) / 60)}h`;
  }
  if (diffMin >= 60) return `resets in ${Math.floor(diffMin / 60)}h ${diffMin % 60}m`;
  return `resets in ${diffMin}m`;
}

function formatResetCell(entry: QuotaEntryLike, roundedPct: number, nowMs: number): string {
  const iso = entry.resetTimeIso;
  if (typeof iso === "string" && iso.trim() !== "") {
    const resetMs = Date.parse(iso);
    if (Number.isFinite(resetMs)) return formatResetCountdown(resetMs, nowMs);
    return iso.trim();
  }
  return roundedPct >= 100 ? "full" : "";
}

/**
 * Formats quota entries as an aligned plain-text dialog message with a label,
 * percentage, and compact reset countdown column.
 */
export function formatQuotaDialogMessage(
  entries: readonly QuotaEntryLike[],
  fallbackText: string,
  nowMs = Date.now(),
): string {
  if (!Array.isArray(entries) || entries.length === 0) return fallbackQuotaMessage(fallbackText);
  const rows: Array<{ label: string; pct: string; reset: string }> = [];
  for (const entry of entries) {
    if (!entry || typeof entry.percentRemaining !== "number") continue;
    if (!Number.isFinite(entry.percentRemaining)) continue;
    const clamped = Math.min(100, Math.max(0, entry.percentRemaining));
    const roundedPct = Math.round(clamped);
    const label = (entry.label || entry.name || "Quota").trim() || "Quota";
    rows.push({
      label,
      pct: `${roundedPct}%`,
      reset: formatResetCell(entry, roundedPct, nowMs),
    });
  }
  if (rows.length === 0) return fallbackQuotaMessage(fallbackText);
  const labelWidth = Math.max(...rows.map((row) => row.label.length));
  return rows
    .map((row) => `${row.label.padEnd(labelWidth)}  ${row.pct.padStart(4)}${row.reset ? `  ${row.reset}` : ""}`)
    .join("\n");
}

/** Extracts a single-line message from an RPC failure of any shape. */
export function formatRpcError(err: unknown): string {
  let message = "";
  if (err instanceof Error) {
    message = err.message;
  } else if (typeof err === "string") {
    message = err;
  } else if (isRecord(err) && typeof err.message === "string") {
    message = err.message;
  }
  const line = message
    .split(/\r?\n/)
    .map((part) => part.trim())
    .filter(Boolean)
    .join(" ");
  return line || "Antigravity request failed.";
}
