/**
 * Pure helpers behind the `./tui` plugin entry and shared UI primitives.
 */

import type { Plugin } from "@opencode/plugin";
import {
  type AgyAuthMethodSetting, type AgyAvailableMcpServer, type AgyBlockKind, type AgyBlockState,
  type AgyEffectiveSettings, type AgyGuiQuotaPillSetting, type AgyQuotaBridgePortInfo, type AgyQuotaBridgePortSource,
  type AgyQuotaBridgeTokenInfo, type AgyQuotaBridgeTokenSource, type AgyQuotaIndicatorSetting,
  type AgySettingsChangedEvent, type AgySettingsErrorCode, type AgySettingsOverrides,
  type AgySettingsSnapshot, type AgyTuiSettings, type AgyUpdateSettingsInput,
} from "./rpc.js";
import { AGY_RPC_EVENT_TYPES, AUTH_METHODS, BLOCK_KINDS, MCP_STATUSES, MCP_TYPES, QUOTA_BRIDGE_TOKEN_MIN_LENGTH, SETTINGS_ERROR_CODES } from "./rpc-events.js";

export { QUOTA_BRIDGE_TOKEN_MIN_LENGTH };
export type { AgyBlockState };

export interface AgyTuiOptions { readonly enabled: boolean; readonly commands: boolean; readonly quotaIndicator: "auto" | boolean; readonly sidebar: boolean; }
export type QuotaBadgeLevel = "ok" | "warn" | "low";
export interface QuotaEntryLike { readonly name: string; readonly percentRemaining: number; readonly label: string; readonly resetTimeIso?: string; }
export interface QuotaUpdatedEventPayload { readonly entries: readonly QuotaEntryLike[]; readonly text: string; readonly updatedAt: number; }
export interface QuotaBadgeView { readonly prefix: string; readonly filled: string; readonly empty: string; readonly pctText: string; readonly resetText: string; readonly level: QuotaBadgeLevel; readonly isAlert?: boolean; }
export interface QuotaSidebarRow { readonly key: string; readonly label: string; readonly filled: string; readonly empty: string; readonly pct: number; readonly pctText: string; readonly resetText: string; readonly level: QuotaBadgeLevel; }
export interface QuotaSidebarAlert { readonly level: "warn" | "low"; readonly text: string; }
export interface QuotaSidebarView { readonly title: string; readonly rows: readonly QuotaSidebarRow[]; readonly alert?: QuotaSidebarAlert; }

const QUOTA_PLUGIN_PATTERN = /opencode-quota/i;
const TOS_DISABLED_PATTERN = /terms of service|account disabled|\btos\b|violation/i;
const COOLDOWN_PAUSE_PATTERN = /cooldown|paused|rate.?limit|429|resource_exhausted/i;

export const QUOTA_BRIDGE_PORT_ENV = "OPENCODE_AGY_QUOTA_BRIDGE_PORT";
export const QUOTA_BRIDGE_TOKEN_ENV = "OPENCODE_AGY_QUOTA_BRIDGE_TOKEN";
export const TOS_DISABLED_MESSAGE = "Google disabled Antigravity on this account for a Terms of Service violation.";
export const AUTO_UPDATE_TOAST_MESSAGES = { on: "Automatic update checks are on.", off: "Automatic update checks are off." } as const;

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const normalizeSingleLine = (text: string): string => text.split(/\r?\n/).map((p) => p.trim()).filter(Boolean).join(" ");
const optStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const strArr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const unwrapData = (raw: unknown, key: string): Record<string, unknown> | undefined =>
  !isRecord(raw) ? undefined : raw[key] === undefined && isRecord(raw.data) ? raw.data : raw;
const BLOCK_KIND_SET: ReadonlySet<string> = new Set<string>(BLOCK_KINDS);
const isBlockKind = (v: unknown): v is AgyBlockKind => typeof v === "string" && BLOCK_KIND_SET.has(v);
const classifyAlertText = (raw: string): "tos_disabled" | "cooldown" | "other" =>
  TOS_DISABLED_PATTERN.test(raw) ? "tos_disabled" : COOLDOWN_PAUSE_PATTERN.test(raw) ? "cooldown" : "other";

function parseQuotaEntries(raw: unknown): QuotaEntryLike[] {
  return Array.isArray(raw)
    ? (raw.filter((i) => isRecord(i) && typeof i.name === "string" && typeof i.label === "string" && typeof i.percentRemaining === "number") as QuotaEntryLike[])
    : [];
}

export function parseStatusResponse(raw: unknown): { readonly summary: string; readonly markdown?: string; readonly block?: AgyBlockState } {
  const rec = isRecord(raw) ? raw : {};
  const markdown = typeof rec.markdown === "string" && rec.markdown.trim() ? rec.markdown : undefined;
  const block = parseBlockState(rec.block);
  return { summary: optStr(rec.summary) ?? "No Antigravity status summary returned.", ...(markdown !== undefined ? { markdown } : {}), ...(block !== undefined ? { block } : {}) };
}

export function parseQuotaResponse(raw: unknown): { readonly text: string; readonly entries: readonly QuotaEntryLike[] } {
  const rec = isRecord(raw) ? raw : {};
  return { text: typeof rec.text === "string" ? rec.text : "", entries: parseQuotaEntries(rec.entries) };
}

export function parseQuotaUpdatedEventData(raw: unknown, nowMs = Date.now()): QuotaUpdatedEventPayload | undefined {
  if (!isRecord(raw)) return undefined;
  const p = isRecord(raw.data) ? raw.data : raw;
  if (!Array.isArray(p.entries)) return undefined;
  const updatedAt = typeof p.updatedAt === "number" && Number.isFinite(p.updatedAt) && p.updatedAt > 0 ? p.updatedAt : nowMs;
  return { entries: parseQuotaEntries(p.entries), text: typeof p.text === "string" ? p.text : "", updatedAt };
}

export function parseBlockState(raw: unknown): AgyBlockState | undefined {
  if (!isRecord(raw)) return undefined;
  const p = !isBlockKind(raw.kind) && isRecord(raw.data) ? raw.data : raw;
  if (!isBlockKind(p.kind)) return undefined;
  const message = optStr(p.message);
  return { kind: p.kind, ...(typeof p.untilMs === "number" ? { untilMs: p.untilMs } : {}), ...(message !== undefined ? { message: normalizeSingleLine(message) } : {}) };
}

export function blockStatesEqual(left: AgyBlockState | undefined, right: AgyBlockState | undefined): boolean {
  const l: AgyBlockState = left?.kind ? left : { kind: "none" };
  const r: AgyBlockState = right?.kind ? right : { kind: "none" };
  return l.kind === r.kind && l.untilMs === r.untilMs && l.message === r.message;
}

export function isBlockActive(block: AgyBlockState | undefined, nowMs = Date.now()): boolean {
  if (!block || block.kind === "none") return false;
  if (block.kind === "tos_disabled") return true;
  return typeof block.untilMs === "number" && Number.isFinite(block.untilMs) ? nowMs < block.untilMs : true;
}

interface BlockTransitionNotice { readonly transition: "blocked" | "unblocked"; readonly title: string; readonly message: string; }

export function formatBlockTransitionNotice(previous: AgyBlockState | undefined, next: AgyBlockState | undefined, nowMs = Date.now()): BlockTransitionNotice | undefined {
  const wasBlocked = isBlockActive(previous, nowMs), blocked = isBlockActive(next, nowMs);
  if (wasBlocked === blocked) return undefined;
  return blocked
    ? {
        transition: "blocked", title: "Antigravity paused",
        message: next?.kind === "tos_disabled"
          ? TOS_DISABLED_MESSAGE
          : "Antigravity quota is paused during cooldown.",
      }
    : { transition: "unblocked", title: "Antigravity resumed", message: "Antigravity quota checks are active again." };
}

interface BlockAlertTransition {
  readonly block: AgyBlockState; readonly alert: string; readonly wasBlocked: boolean; readonly isBlocked: boolean; readonly resumed: boolean; readonly notice?: BlockTransitionNotice;
}

/** Computes the next block/alert state; a ToS latch survives `session_reset` and `quota_updated` while cooldowns clear. */
export function nextBlockAlertState(
  previous: { readonly block?: AgyBlockState; readonly alert?: string } | undefined,
  event: { readonly kind: "state_changed"; readonly block: AgyBlockState } | { readonly kind: "quota_updated" } | { readonly kind: "session_reset" },
  nowMs = Date.now(),
): BlockAlertTransition {
  const prevBlock = previous?.block, wasBlocked = isBlockActive(prevBlock, nowMs);
  let block: AgyBlockState = { kind: "none" }, alert = "", notice: BlockTransitionNotice | undefined;
  if (event.kind === "state_changed") {
    block = event.block;
    alert = block.kind === "none" ? "" : (block.message ?? "");
    notice = formatBlockTransitionNotice(prevBlock, block, nowMs);
  } else if ((event.kind === "session_reset" || event.kind === "quota_updated") && prevBlock?.kind === "tos_disabled") {
    block = prevBlock;
    alert = previous?.alert ?? block.message ?? "";
  }
  const isBlocked = isBlockActive(block, nowMs);
  return { block, alert, wasBlocked, isBlocked, resumed: wasBlocked && !isBlocked, ...(notice ? { notice } : {}) };
}

export const SESSION_RESET_TOAST_MESSAGE = "Antigravity session reset.";

export function parseSessionResetEvent(raw: unknown): { readonly sessionID?: string } | undefined {
  if (!isRecord(raw)) return undefined;
  const p = isRecord(raw.data) ? raw.data : raw;
  const sessionID = optStr(p.sessionID);
  return sessionID !== undefined ? { sessionID } : {};
}

export function extractBlockStateFromRpcError(err: unknown): AgyBlockState {
  const message = formatRpcError(err);
  if (isRecord(err) && isRecord(err.data) && isBlockKind(err.data.kind) && err.data.kind !== "none") {
    const u = err.data.untilMs;
    return { kind: err.data.kind, ...(typeof u === "number" && Number.isFinite(u) ? { untilMs: u } : {}), message };
  }
  const severity = classifyAlertText(message);
  return severity === "other" ? { kind: "none", message } : { kind: severity, message };
}

export function formatDurationMinutes(m: number, sep = "", omitZeroUnit = false): string {
  if (m >= 1440) {
    const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60);
    return omitZeroUnit && h === 0 ? `${d}d` : `${d}d${sep}${h}h`;
  }
  if (m >= 60) {
    const h = Math.floor(m / 60), min = m % 60;
    return omitZeroUnit && min === 0 ? `${h}h` : `${h}h${sep}${min}m`;
  }
  return `${m}m`;
}

export function formatCompactCooldown(untilMs: number | undefined, nowMs = Date.now()): string {
  if (typeof untilMs !== "number" || !Number.isFinite(untilMs) || untilMs <= nowMs) return "";
  const sec = Math.ceil((untilMs - nowMs) / 1000);
  return sec < 60 ? ` · ${sec}s` : ` · ${formatDurationMinutes(Math.ceil(sec / 60))}`;
}

export function resolveTuiOptions(rawOptions: unknown): AgyTuiOptions {
  const rawTui = isRecord(rawOptions) ? rawOptions.tui : undefined, tui = isRecord(rawTui) ? rawTui : {};
  const enabled = rawTui !== false && tui.enabled !== false;
  return {
    enabled, commands: enabled && tui.commands !== false,
    quotaIndicator: !enabled ? false : typeof tui.quotaIndicator === "boolean" ? tui.quotaIndicator : "auto",
    sidebar: enabled && tui.sidebar !== false,
  };
}

type PluginEntry = Pick<Awaited<ReturnType<Plugin.Context["plugin"]["list"]>>["data"][number], "id" | "source" | "state">;
function isPluginEntry(v: unknown): v is PluginEntry {
  if (!isRecord(v) || !isRecord(v.source)) return false;
  const s = v.source;
  return s.type === "builtin" || s.type === "sdk" || (s.type === "package" && typeof s.target === "string") || (s.type === "local" && typeof s.path === "string");
}

function extractPluginList(plugins: unknown): PluginEntry[] {
  let cur: unknown = plugins;
  for (let i = 0; i < 3; i += 1) {
    if (Array.isArray(cur)) return cur.filter(isPluginEntry);
    if (!isRecord(cur)) return [];
    cur = cur.data;
  }
  return [];
}

export function hasOpencodeQuotaPlugin(plugins: unknown): boolean {
  return extractPluginList(plugins).some((plugin) => {
    if (isRecord(plugin.state) && plugin.state.status === "failed") return false;
    const s = plugin.source, extra = s.type === "package" ? s.target : s.type === "local" ? s.path : "";
    return [plugin.id, extra].some((v) => typeof v === "string" && QUOTA_PLUGIN_PATTERN.test(v));
  });
}

export const shouldShowQuotaIndicator = (mode: "auto" | boolean, quotaPluginActive: boolean): boolean =>
  mode === "auto" ? !quotaPluginActive : mode;

function parseResetTiming(entry: QuotaEntryLike, nowMs: number): { readonly iso?: string; readonly resetMs: number; readonly diffMin: number } {
  const iso = optStr(entry.resetTimeIso);
  const resetMs = iso ? Date.parse(iso) : Number.NaN;
  return { ...(iso !== undefined ? { iso } : {}), resetMs, diffMin: Math.floor((resetMs - nowMs) / 60_000) };
}

export function formatBadgeReset(entry: QuotaEntryLike, roundedPct: number, nowMs: number): string {
  if (roundedPct >= 100) return "";
  const t = parseResetTiming(entry, nowMs);
  if (!Number.isFinite(t.resetMs)) return "";
  return t.diffMin <= 0 ? " · now" : ` · ${formatDurationMinutes(t.diffMin)}`;
}

export type QuotaModelClass = "claude-gpt" | "gemini" | "other";

export function classifyQuotaModel(modelID?: string): QuotaModelClass {
  const id = (modelID ?? "").toLowerCase();
  return id.includes("claude") || id.includes("gpt") ? "claude-gpt" : id.includes("gemini") || id.includes("orchestrator") ? "gemini" : "other";
}

export function selectLowestQuotaEntry(
  entries: readonly QuotaEntryLike[],
  classKey: QuotaModelClass,
  normalized?: ReturnType<typeof normalizeQuotaEntries>,
): ReturnType<typeof normalizeQuotaEntries>[number] | undefined {
  const pattern = classKey === "claude-gpt" ? /claude|gpt/i : classKey === "gemini" ? /gemini/i : undefined;
  const all = normalized ?? normalizeQuotaEntries(entries);
  let selected = all;
  if (pattern) {
    const filtered = all.filter((item) => pattern.test(`${item.entry.label ?? ""} ${item.entry.name ?? ""}`));
    if (filtered.length > 0) selected = filtered;
  }
  return selected.reduce<ReturnType<typeof normalizeQuotaEntries>[number] | undefined>(
    (best, cur) => (!best || cur.remaining < best.remaining ? cur : best), undefined,
  );
}

function resolveQuotaWindow(entry?: QuotaEntryLike): { readonly windowMs: number } | undefined {
  const text = `${entry?.label ?? ""} ${entry?.name ?? ""}`;
  if (/\b5\s*h(?:our)?s?\b|five\s*hour/i.test(text)) return { windowMs: 5 * 60 * 60 * 1000 };
  if (/\bweek(?:ly)?\b|\b7\s*d(?:ays?)?\b/i.test(text)) return { windowMs: 7 * 24 * 60 * 60 * 1000 };
  return undefined;
}

interface QuotaPaceAssessment {
  readonly level: QuotaBadgeLevel;
  readonly mode: "pace" | "static";
  readonly expectedPct?: number;
  readonly delta?: number;
  readonly summary: string;
  readonly tooltip: string;
}

export function describeQuotaPace(pct: number, entry?: QuotaEntryLike, nowMs = Date.now()): QuotaPaceAssessment {
  const label = entry?.label?.trim() || entry?.name?.trim() || "Quota";
  let level: QuotaBadgeLevel = pct <= 15 ? "low" : pct <= 35 ? "warn" : "ok";
  let mode: QuotaPaceAssessment["mode"] = "static";
  let expectedPct: number | undefined, delta: number | undefined;
  let summary = "", tooltip = "";
  const win = entry ? resolveQuotaWindow(entry) : undefined;
  const iso = entry ? optStr(entry.resetTimeIso) : undefined;
  const resetMs = iso ? Date.parse(iso) : Number.NaN;
  const head = `${label}: ${pct}% left`;
  if (win && Number.isFinite(resetMs)) {
    mode = "pace";
    const remainingMs = resetMs - nowMs;
    if (remainingMs <= 0) {
      level = "ok"; expectedPct = 0; delta = pct; summary = "resetting"; tooltip = `${head}, resetting now.`;
    } else {
      const clampedRemainingMs = Math.max(0, Math.min(win.windowMs, remainingMs));
      const elapsedMs = win.windowMs - clampedRemainingMs;
      expectedPct = (clampedRemainingMs / win.windowMs) * 100;
      delta = pct - expectedPct;
      level = (delta <= -25 && pct < 75) || (pct <= 10 && delta < 0) ? "low" : (delta <= -10 && pct < 85) || (pct <= 15 && delta < 0) ? "warn" : "ok";
      const usedPct = Math.max(0, Math.min(100, 100 - pct));
      const resetText = formatDurationMinutes(Math.max(1, Math.floor(remainingMs / 60_000)), " ");
      const runwayMs = usedPct > 0 && elapsedMs >= win.windowMs * 0.05 ? elapsedMs * (pct / usedPct) : undefined;
      const runwayText = runwayMs !== undefined ? formatDurationMinutes(Math.max(1, Math.round(runwayMs / 60_000)), " ") : undefined;
      if (pct >= 100) tooltip = `${head}.`;
      else if (pct <= 0) { summary = "empty"; tooltip = `${head}, resets in ${resetText}.`; }
      else {
        const paceTag = level === "low" ? "very fast pace" : level === "warn" ? "fast pace" : "normal pace";
        const useRunway = runwayMs !== undefined && (level !== "ok" || runwayMs < clampedRemainingMs);
        summary = level === "ok" ? (useRunway ? `normal pace (~${runwayText} left)` : "normal pace (enough until reset)") : useRunway ? `${paceTag} (~${runwayText} left)` : `${paceTag} (${usedPct}% used early)`;
        const detail = useRunway ? `${paceTag}, ~${runwayText} left` : level === "ok" ? "normal pace, enough until reset" : `${paceTag}, ${usedPct}% used early`;
        tooltip = `${head}, resets in ${resetText} (${detail}).`;
      }
    }
  } else if (pct >= 100) tooltip = `${head}.`;
  else if (pct <= 0) { summary = "empty"; tooltip = `${head}.`; }
  else {
    summary = level === "low" ? "very low" : level === "warn" ? "low" : "good";
    tooltip = `${head} (${summary}).`;
  }
  return { level, mode, ...(expectedPct !== undefined ? { expectedPct } : {}), ...(delta !== undefined ? { delta } : {}), summary, tooltip };
}

export function quotaLevel(pct: number, entry?: QuotaEntryLike, nowMs = Date.now()): QuotaBadgeLevel {
  return describeQuotaPace(pct, entry, nowMs).level;
}

const buildBarCells = (pct: number, cells: number) => {
  const n = Math.max(0, Math.min(cells, Math.round((pct / 100) * cells)));
  return { filled: "█".repeat(n), empty: "░".repeat(cells - n) };
};

export function normalizeQuotaEntries(entries: readonly QuotaEntryLike[] | undefined) {
  if (!Array.isArray(entries)) return [];
  const out: Array<{ readonly index: number; readonly key: string; readonly label: string; readonly pct: number; readonly remaining: number; readonly entry: QuotaEntryLike }> = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry || typeof entry.percentRemaining !== "number" || !Number.isFinite(entry.percentRemaining)) continue;
    const remaining = Math.min(100, Math.max(0, entry.percentRemaining));
    const name = entry.name?.trim();
    const label = entry.label?.trim() || name || "Quota";
    out.push({ index, key: `${name || label}#${index}`, label, pct: Math.round(remaining), remaining, entry });
  }
  return out;
}

export function resolveActiveBlockForBadge(alertInput: { readonly block?: AgyBlockState; readonly alert?: string } | undefined, nowMs = Date.now()): { readonly kind: "tos_disabled" | "cooldown"; readonly untilMs?: number } | undefined {
  if (!alertInput) return undefined;
  const block = alertInput.block;
  if (block?.kind === "tos_disabled") return { kind: "tos_disabled" };
  if (block?.kind === "cooldown") return isBlockActive(block, nowMs) ? { kind: "cooldown", ...(block.untilMs !== undefined ? { untilMs: block.untilMs } : {}) } : undefined;
  const raw = typeof alertInput.alert === "string" ? normalizeSingleLine(alertInput.alert) : "";
  const severity = raw ? classifyAlertText(raw) : "other";
  return severity === "other" ? undefined : { kind: severity };
}

export function formatQuotaBadge(
  entries: readonly QuotaEntryLike[],
  modelID?: string,
  nowMs = Date.now(),
  alertInput?: { readonly block?: AgyBlockState; readonly alert?: string },
  options?: { readonly activeBlock?: ReturnType<typeof resolveActiveBlockForBadge>; readonly normalizedEntries?: ReturnType<typeof normalizeQuotaEntries> },
): QuotaBadgeView | undefined {
  const active = options && Object.prototype.hasOwnProperty.call(options, "activeBlock")
    ? options.activeBlock
    : resolveActiveBlockForBadge(alertInput, nowMs);
  if (active) {
    return active.kind === "tos_disabled"
      ? { prefix: "AGY", filled: "", empty: "", pctText: " disabled", resetText: "", level: "low", isAlert: true }
      : { prefix: "AGY", filled: "", empty: "", pctText: " paused", resetText: formatCompactCooldown(active.untilMs, nowMs), level: "warn", isAlert: true };
  }
  const lowest = selectLowestQuotaEntry(Array.isArray(entries) ? entries : [], classifyQuotaModel(modelID), options?.normalizedEntries);
  return lowest
    ? { prefix: "AGY ", ...buildBarCells(lowest.pct, 5), pctText: ` ${lowest.pct}%`, resetText: formatBadgeReset(lowest.entry, lowest.pct, nowMs), level: quotaLevel(lowest.pct, lowest.entry, nowMs) }
    : undefined;
}

/** Compacts a quota badge for narrow terminals: shed the reset suffix below 64 columns and the prefix below 44. */
export function compactQuotaBadgeForWidth<T extends QuotaBadgeView>(badge: T, terminalWidth: number | undefined): T {
  if (!badge || typeof terminalWidth !== "number" || !Number.isFinite(terminalWidth) || terminalWidth >= 64) return badge;
  if (terminalWidth < 44) return { ...badge, prefix: "", resetText: "" };
  return { ...badge, resetText: "" };
}

function formatResetCell(entry: QuotaEntryLike, roundedPct: number, nowMs: number, prefix = "resets in"): string {
  const t = parseResetTiming(entry, nowMs);
  if (t.iso === undefined) return roundedPct >= 100 ? "full" : "";
  if (!Number.isFinite(t.resetMs)) return t.iso;
  return t.diffMin <= 0 ? "resetting" : `${prefix} ${formatDurationMinutes(t.diffMin, " ")}`;
}

export const formatDialogCloseTitle = (title: string): string => title.trim() ? `Close ${title.trim().toLowerCase()}` : "Close dialog";

export function formatQuotaDialogMessage(entries: readonly QuotaEntryLike[], fallbackText?: string, nowMs = Date.now()): string {
  const rows = normalizeQuotaEntries(entries).map((item) => {
    const { filled, empty } = buildBarCells(item.pct, 10);
    return { label: item.label, bar: `${filled}${empty}`, pct: `${item.pct}%`, reset: formatResetCell(item.entry, item.pct, nowMs), pace: describeQuotaPace(item.pct, item.entry, nowMs).summary };
  });
  if (rows.length === 0) return fallbackText?.trim() || "No Antigravity quota data available.";
  const width = Math.max(...rows.map((r) => r.label.length));
  const tableLines = rows.map((r) => `${r.label.padEnd(width)}  ${r.bar}  ${r.pct.padStart(4)}${r.reset ? `  ${r.reset}` : ""}${r.pace && r.pace !== r.reset ? `  ·  ${r.pace}` : ""}`);
  return tableLines.join("\n");
}

export function truncateText(text: string, maxLength = 160): string {
  if (text.length <= maxLength) return text;
  if (maxLength <= 0) return "";
  if (maxLength === 1) return "…";
  let end = maxLength - 1;
  const lastCode = text.charCodeAt(end - 1), nextCode = text.charCodeAt(end);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) end -= 1;
  return `${text.slice(0, end).trimEnd()}…`;
}

export function formatSidebarAlert(rawAlert?: string, block?: AgyBlockState, nowMs = Date.now()): QuotaSidebarAlert | undefined {
  if (block?.kind === "tos_disabled") {
    const line = normalizeSingleLine(block.message ?? "") || normalizeSingleLine(rawAlert ?? "") || TOS_DISABLED_MESSAGE;
    return line ? { level: "low", text: truncateText(line) } : undefined;
  }
  if (block?.kind === "cooldown") {
    if (!isBlockActive(block, nowMs)) return undefined;
    const line = normalizeSingleLine(block.message ?? "") || normalizeSingleLine(rawAlert ?? "") || "Antigravity cooldown active.";
    return line ? { level: "warn", text: truncateText(line) } : undefined;
  }
  const line = typeof rawAlert === "string" ? normalizeSingleLine(rawAlert) : "";
  return line ? { level: classifyAlertText(line) === "cooldown" ? "warn" : "low", text: truncateText(line) } : undefined;
}

export function formatQuotaSidebar(entries: readonly QuotaEntryLike[], options?: { readonly alert?: string; readonly block?: AgyBlockState; readonly nowMs?: number }): QuotaSidebarView | undefined {
  const nowMs = options?.nowMs ?? Date.now();
  const rows: QuotaSidebarRow[] = normalizeQuotaEntries(entries).map((item) => ({
    key: item.key, label: item.label, ...buildBarCells(item.pct, 24), pct: item.pct, pctText: `${item.pct}%`, resetText: formatResetCell(item.entry, item.pct, nowMs, "in"), level: quotaLevel(item.pct, item.entry, nowMs),
  }));
  const alert = formatSidebarAlert(options?.alert, options?.block, nowMs);
  return rows.length > 0 || alert ? { title: "Antigravity Quota", rows, ...(alert ? { alert } : {}) } : undefined;
}

type ComposerTopBannerKind = "blocked" | "refresh" | "update";
type ComposerTopBannerLevel = "warn" | "low" | "info";

export interface ComposerTopBannerView {
  readonly kind: ComposerTopBannerKind;
  readonly text: string;
  readonly level: ComposerTopBannerLevel;
}

interface ComposerTopBannerInput {
  readonly blocked?: boolean;
  readonly requiresRefresh?: boolean;
  readonly updateAvailable?: boolean;
  readonly alertText?: string;
  readonly level?: "warn" | "low";
}

const COMPOSER_BANNER_MAX_LENGTH = 160;

/** Builds the single-line session composer banner; priority is blocked, then refresh, then update. Returns null in the normal state. */
export function buildComposerTopBanner(input: ComposerTopBannerInput = {}): ComposerTopBannerView | null {
  if (input.blocked) {
    const detail = normalizeSingleLine(input.alertText ?? "");
    return { kind: "blocked", level: input.level ?? "warn", text: truncateText(detail ? `Antigravity paused: ${detail}` : "Antigravity paused. Click for status.", COMPOSER_BANNER_MAX_LENGTH) };
  }
  if (input.requiresRefresh) {
    return { kind: "refresh", level: "warn", text: "Antigravity settings changed. Click to refresh this session." };
  }
  if (input.updateAvailable) {
    return { kind: "update", level: "info", text: "Antigravity update available. Click to check for updates." };
  }
  return null;
}

export function formatRpcError(err: unknown): string {
  const raw = err instanceof Error && err.message.trim() ? err.message : typeof err === "string" ? err
    : isRecord(err) ? (typeof err.message === "string" && err.message.trim() ? err.message : isRecord(err.data) && typeof err.data.message === "string" ? err.data.message : "") : "";
  return normalizeSingleLine(raw) || "Antigravity request failed.";
}

export function extractHttpPluginErrorMessage(response: unknown, fallback = "Antigravity request failed."): string {
  if (!isRecord(response)) return fallback;
  const body = isRecord(response.json) ? response.json : undefined;
  const data = body && isRecord(body.data) ? body.data : undefined;
  const msg =
    (body && typeof body.message === "string" && body.message.trim()) ||
    (data && typeof data.message === "string" && data.message) ||
    (typeof response.text === "string" && normalizeSingleLine(response.text)) ||
    (typeof response.error === "string" && response.error) ||
    fallback;
  return msg;
}

export function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(",")}}`;
  }
  return JSON.stringify(String(value));
}

export function settingsContentSignature(snapshot: unknown): string {
  if (!isRecord(snapshot)) return "";
  const content: Record<string, unknown> = { ...snapshot };
  delete content.updatedAt;
  delete content.requiresRefresh;
  delete content.changedKeys;
  return stableStringify(content);
}

export function quotaEntriesEqual(left: readonly QuotaEntryLike[] | undefined, right: readonly QuotaEntryLike[] | undefined): boolean {
  const a = Array.isArray(left) ? left : [];
  const b = Array.isArray(right) ? right : [];
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    const l = a[index], r = b[index];
    if (l === r) continue;
    if (!l || !r || l.name !== r.name || l.label !== r.label || l.resetTimeIso !== r.resetTimeIso || !Object.is(l.percentRemaining, r.percentRemaining)) return false;
  }
  return true;
}

export function createQuotaSequenceGuard() {
  let seq = 0;
  return { next: () => ++seq, isLatest: (candidate: number) => candidate > 0 && candidate === seq, invalidate: () => { seq += 1; }, current: () => seq };
}

interface ServerConnectedSource { readonly on: (type: "server.connected", handler: () => void) => (() => void) | void; }
interface RpcEventStreamSource { readonly on: (type: any, handler: (event: any) => void) => (() => void) | void; }

export function subscribeServerReconnect(data: ServerConnectedSource | undefined, onReconnect: () => void): () => void {
  if (!data) return () => {};
  let active = true;
  const dispose = data.on("server.connected", () => { if (active) onReconnect(); });
  return () => { if (!active) return; active = false; if (typeof dispose === "function") dispose(); };
}

interface PluginUpdatedSource { readonly on: (type: "plugin.updated", handler: (event: any) => void) => (() => void) | void; }

/** Subscribes to plugin inventory changes; returns a no-op cleanup when the host event bus is unavailable. */
export function subscribePluginUpdated(data: PluginUpdatedSource | undefined, onPluginUpdated: () => void): () => void {
  if (!data || typeof data.on !== "function") return () => {};
  let active = true;
  const dispose = data.on("plugin.updated", () => { if (active) onPluginUpdated(); });
  return () => { if (!active) return; active = false; if (typeof dispose === "function") dispose(); };
}

export function subscribeAgyRpcEvents(
  data: RpcEventStreamSource | undefined,
  handlers: {
    readonly onQuotaUpdated?: (payload: QuotaUpdatedEventPayload) => void;
    readonly onStateChanged?: (state: AgyBlockState) => void;
    readonly onSessionReset?: (payload: { readonly sessionID?: string }) => void;
    readonly onSettingsChanged?: (payload: AgySettingsChangedEvent) => void;
  },
): () => void {
  if (!data) return () => {};
  let active = true;
  const cleanups: Array<() => void> = [];
  const disposeAll = () => {
    for (const c of cleanups) { try { c(); } catch {} }
    cleanups.length = 0;
  };
  const bindings: ReadonlyArray<readonly [string, ((p: any) => void) | undefined, (r: unknown) => unknown]> = [
    [AGY_RPC_EVENT_TYPES.quotaUpdated, handlers.onQuotaUpdated, (r) => parseQuotaUpdatedEventData(r)],
    [AGY_RPC_EVENT_TYPES.stateChanged, handlers.onStateChanged, (r) => parseBlockState(r)],
    [AGY_RPC_EVENT_TYPES.sessionReset, handlers.onSessionReset, (r) => parseSessionResetEvent(r)],
    [AGY_RPC_EVENT_TYPES.settingsChanged, handlers.onSettingsChanged, (r) => parseSettingsChangedEvent(r)],
  ];
  try {
    for (const [type, handler, parse] of bindings) {
      if (!handler) continue;
      const dispose = data.on(type, (evt: unknown) => {
        if (!active) return;
        const payload = parse(evt);
        if (payload !== undefined) handler(payload);
      });
      if (typeof dispose === "function") cleanups.push(dispose);
    }
  } catch (err) {
    active = false;
    disposeAll();
    throw err;
  }
  return () => { if (!active) return; active = false; disposeAll(); };
}

const AGY_PLUGIN_ID = "opencode-agy-client" as const;
export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const QUOTA_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
export const AUTO_UPDATE_DELAY_MS = 1500;
export type PluginUpdateStatus = "idle" | "checking" | "updating";
type AgyPackageInstallInfo = { readonly kind: "package"; readonly target: string; readonly version?: string; readonly outdated: boolean; readonly updating: boolean };
type AgyPluginInstallInfo = AgyPackageInstallInfo | { readonly kind: "local"; readonly path?: string } | { readonly kind: "other"; readonly sourceType?: string } | { readonly kind: "not_found" };

export function findAgyPluginInstall(plugins: unknown): AgyPluginInstallInfo {
  for (const item of extractPluginList(plugins)) {
    const s = item.source;
    const matches = item.id === AGY_PLUGIN_ID || (s.type === "package" && /^opencode-agy-client(?:@|$)/i.test(s.target.trim())) || (s.type === "local" && /(?:^|[\\/])opencode-agy-client$/i.test(s.path.trim().replace(/[\\/]+$/, "")));
    if (!matches) continue;
    if (s.type === "package" && s.target.trim()) {
      const version = optStr(s.version);
      return { kind: "package", target: s.target.trim(), ...(version ? { version } : {}), outdated: s.outdated === true, updating: s.updating === true };
    }
    if (s.type === "local") { const p = optStr(s.path); return { kind: "local", ...(p ? { path: p } : {}) }; }
    return { kind: "other", sourceType: s.type };
  }
  return { kind: "not_found" };
}

export function shouldRunAutoUpdateCheck(prefs: { readonly autoCheck?: boolean; readonly lastCheckedAt?: number } | undefined, nowMs = Date.now(), intervalMs = UPDATE_CHECK_INTERVAL_MS): boolean {
  if (prefs?.autoCheck === false) return false;
  const t = prefs?.lastCheckedAt;
  return !(typeof t === "number" && Number.isFinite(t) && t > 0 && nowMs - t < intervalMs);
}

export const formatUpdateAvailableMessage = (v?: string): string => v ? `Update available for Antigravity plugin (current: ${v}).` : "Update available for Antigravity plugin.";
const formatUpToDateMessage = (v?: string): string => v ? `Antigravity plugin is up to date (${v}).` : "Antigravity plugin is up to date.";
export const formatLocalInstallMessage = (p?: string): string => p ? `Antigravity plugin loads from a local folder (${p}). Automatic updates work only for npm installs.` : "Antigravity plugin loads from a local folder. Automatic updates work only for npm installs.";

interface AgyPluginInstallAdapter {
  isAborted(): boolean; setStatus(status: PluginUpdateStatus): void; setUpdateAvailable?(available: boolean): void;
  updatePlugin(target: string): Promise<unknown>; showUpdating?(): (() => void) | void; showUpdated(): void; showError(message: string): void;
}

export async function runPluginInstall(adapter: AgyPluginInstallAdapter, target: string): Promise<boolean> {
  adapter.setStatus("updating");
  try {
    const stopUpdating = adapter.showUpdating?.();
    try { await adapter.updatePlugin(target); } finally { if (typeof stopUpdating === "function") stopUpdating(); }
    if (adapter.isAborted()) return false;
    adapter.setUpdateAvailable?.(false);
    adapter.showUpdated();
    return true;
  } catch (err) {
    if (!adapter.isAborted()) adapter.showError(formatRpcError(err));
    return false;
  } finally {
    adapter.setStatus("idle");
  }
}

interface AgyUpdateFlowAdapter extends AgyPluginInstallAdapter {
  getStatus(): PluginUpdateStatus;
  listPlugins(): Promise<unknown>; checkPlugin(target: string): Promise<unknown>;
  recordLastCheckedAt(nowMs: number): void | Promise<void>; showInfo(message: string): void;
  showAutoUpdateAvailable(version: string | undefined, install?: AgyPackageInstallInfo): void; confirmInstall(version: string | undefined): Promise<boolean>;
  describeUnavailableInstall?(install: Exclude<AgyPluginInstallInfo, AgyPackageInstallInfo>): string;
}

export async function runAgyUpdateFlow(adapter: AgyUpdateFlowAdapter, options: { readonly manual: boolean }): Promise<void> {
  if (adapter.isAborted()) return;
  const st = adapter.getStatus();
  if (st !== "idle") {
    if (options.manual) adapter.showInfo(st === "updating" ? "An Antigravity plugin update is already installing." : "An update check is already running.");
    return;
  }
  adapter.setStatus("checking");
  try {
    const install = findAgyPluginInstall(await adapter.listPlugins());
    if (adapter.isAborted()) return;
    if (install.kind !== "package") {
      adapter.setUpdateAvailable?.(false);
      if (options.manual) adapter.showInfo(adapter.describeUnavailableInstall?.(install) ?? (install.kind === "local" ? formatLocalInstallMessage(install.path) : "Antigravity plugin is not installed from npm."));
      return;
    }
    const checked = findAgyPluginInstall(await adapter.checkPlugin(install.target));
    if (adapter.isAborted()) return;
    await adapter.recordLastCheckedAt(Date.now());
    if (adapter.isAborted()) return;
    const resolved = checked.kind === "package" ? checked : install;
    adapter.setUpdateAvailable?.(resolved.outdated);
    if (!resolved.outdated) { if (options.manual) adapter.showInfo(formatUpToDateMessage(resolved.version)); return; }
    if (!options.manual) { adapter.showAutoUpdateAvailable(resolved.version, resolved); return; }
    if (!(await adapter.confirmInstall(resolved.version)) || adapter.isAborted()) return;
    await runPluginInstall(adapter, resolved.target);
  } catch (err) {
    if (!adapter.isAborted() && options.manual) adapter.showError(formatRpcError(err));
  } finally {
    if (adapter.getStatus() !== "idle") adapter.setStatus("idle");
  }
}

export function scheduleAutoUpdateCheck(
  check: { readonly shouldCheck: () => boolean; readonly run: () => void; readonly isDisposed?: () => boolean },
  options?: { readonly schedule?: (task: () => void, delayMs: number) => () => void; readonly delayMs?: number },
): () => void {
  const delayMs = options?.delayMs ?? AUTO_UPDATE_DELAY_MS;
  const run = () => { if (check.isDisposed?.() !== true && check.shouldCheck()) check.run(); };
  if (options?.schedule) return options.schedule(run, delayMs);
  const timer = setTimeout(run, delayMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  return () => clearTimeout(timer);
}

export type AgyMcpListKind = "codeMode" | "mcpForward";
export type SettingsRowId =
  | "tui.quotaIndicator" | "tui.sidebar" | "tui.commands" | "gui.quotaPill" | "gui.commands"
  | "updates.autoCheck" | "updates.checkNow" | "codeMode.enabled" | "skills" | "worktrees"
  | "quotaBridge.enabled" | "quotaBridge.port" | "authMethod" | "quotaBridge.token" | "quotaBridge.token.clear"
  | "codeMode.mcpServers" | "mcpForward.enabled" | "mcpForward.servers";
type SettingsMenuItem =
  | { readonly kind: "section"; readonly title: string }
  | { readonly kind: "row"; readonly id: SettingsRowId; readonly label: string; readonly value: string; readonly description: string; readonly overridden?: boolean };

const SETTINGS_ERROR_CODE_SET: ReadonlySet<string> = new Set<string>(SETTINGS_ERROR_CODES);
const AUTH_METHOD_SET: ReadonlySet<string> = new Set<string>(AUTH_METHODS);
const QUOTA_BRIDGE_TOKEN_SOURCES: ReadonlySet<string> = new Set<AgyQuotaBridgeTokenSource>(["env", "storage", "none"]);
const QUOTA_BRIDGE_PORT_SOURCES: ReadonlySet<string> = new Set<AgyQuotaBridgePortSource>(["env", "storage", "default"]);
const MCP_SERVER_TYPE_SET: ReadonlySet<string> = new Set<string>(MCP_TYPES);
const MCP_SERVER_STATUS_SET: ReadonlySet<string> = new Set<string>(MCP_STATUSES);

const isQuotaIndicatorSetting = (v: unknown): v is AgyQuotaIndicatorSetting => typeof v === "boolean" || v === "auto";
export const normalizeGuiQuotaPillSetting = (v: unknown): AgyGuiQuotaPillSetting =>
  v === "always" ? "always" : v === "off" || v === false ? "off" : "auto";
const isAuthMethodSetting = (v: unknown): v is AgyAuthMethodSetting => typeof v === "string" && AUTH_METHOD_SET.has(v);
const isTokenSource = (v: unknown): v is AgyQuotaBridgeTokenSource => typeof v === "string" && QUOTA_BRIDGE_TOKEN_SOURCES.has(v);
const isPortSource = (v: unknown): v is AgyQuotaBridgePortSource => typeof v === "string" && QUOTA_BRIDGE_PORT_SOURCES.has(v);
const isMcpServerType = (v: unknown): v is AgyAvailableMcpServer["type"] => typeof v === "string" && MCP_SERVER_TYPE_SET.has(v);
const isMcpServerStatus = (v: unknown): v is AgyAvailableMcpServer["status"] => typeof v === "string" && MCP_SERVER_STATUS_SET.has(v);

function parseAvailableMcpServers(raw: unknown): AgyAvailableMcpServer[] {
  if (!Array.isArray(raw)) return [];
  const out: AgyAvailableMcpServer[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.name !== "string" || !item.name.trim() || !isMcpServerType(item.type) || !isMcpServerStatus(item.status) || typeof item.codeModeEligible !== "boolean" || typeof item.forwardEligible !== "boolean" || (item.disabled !== undefined && typeof item.disabled !== "boolean") || (item.codemode !== undefined && typeof item.codemode !== "boolean")) continue;
    out.push({
      name: item.name, type: item.type, status: item.status, ...(typeof item.disabled === "boolean" ? { disabled: item.disabled } : {}), ...(typeof item.codemode === "boolean" ? { codemode: item.codemode } : {}),
      codeModeEligible: item.codeModeEligible, forwardEligible: item.forwardEligible,
    });
  }
  return out;
}

function parseEffectiveSettings(raw: unknown): AgyEffectiveSettings | undefined {
  if (!isRecord(raw)) return undefined;
  const g = (k: string) => (isRecord(raw[k]) ? raw[k] : {});
  const tui = g("tui"), gui = g("gui"), upd = g("updates"), cm = g("codeMode"), qb = g("quotaBridge"), mf = g("mcpForward");
  return {
    tui: { quotaIndicator: isQuotaIndicatorSetting(tui.quotaIndicator) ? tui.quotaIndicator : "auto", sidebar: tui.sidebar !== false, commands: tui.commands !== false },
    gui: { quotaPill: normalizeGuiQuotaPillSetting(gui.quotaPill), commands: gui.commands !== false }, updates: { autoCheck: upd.autoCheck !== false },
    codeMode: { enabled: cm.enabled !== false, mcpAllow: strArr(cm.mcpAllow), mcpDeny: strArr(cm.mcpDeny) }, skills: raw.skills !== false, worktrees: raw.worktrees !== false,
    quotaBridge: { enabled: qb.enabled !== false, port: typeof qb.port === "number" ? qb.port : 0 }, authMethod: isAuthMethodSetting(raw.authMethod) ? raw.authMethod : "",
    mcpForward: { enabled: mf.enabled !== false, allow: strArr(mf.allow), deny: strArr(mf.deny) },
  };
}

export function parseSettingsSnapshot(raw: unknown): AgySettingsSnapshot | undefined {
  const payload = unwrapData(raw, "effective"), effective = payload ? parseEffectiveSettings(payload.effective) : undefined;
  if (!payload || !effective) return undefined;
  const tRaw = isRecord(payload.quotaBridgeToken) ? payload.quotaBridgeToken : {}, pRaw = isRecord(payload.quotaBridgePort) ? payload.quotaBridgePort : {};
  const masked = optStr(tRaw.masked), legacy = optStr(payload.legacyOptionsNotice), dup = optStr(payload.duplicateConnectionsNotice);
  return {
    effective, overrides: isRecord(payload.overrides) ? (payload.overrides as unknown as AgySettingsOverrides) : {},
    quotaBridgeToken: { configured: tRaw.configured === true, source: isTokenSource(tRaw.source) ? tRaw.source : "none", readOnly: tRaw.readOnly === true, ...(masked ? { masked } : {}) },
    quotaBridgePort: { port: typeof pRaw.port === "number" ? pRaw.port : 0, source: isPortSource(pRaw.source) ? pRaw.source : "default", readOnly: pRaw.readOnly === true },
    ...(legacy ? { legacyOptionsNotice: legacy } : {}), ...(dup ? { duplicateConnectionsNotice: dup } : {}),
    availableMcpServers: parseAvailableMcpServers(payload.availableMcpServers),
    updatedAt: typeof payload.updatedAt === "number" && Number.isFinite(payload.updatedAt) ? payload.updatedAt : Date.now(),
  };
}

export function parseSettingsChangedEvent(raw: unknown): AgySettingsChangedEvent | undefined {
  const payload = unwrapData(raw, "effective"), snapshot = payload ? parseSettingsSnapshot(payload) : undefined;
  return payload && snapshot ? { ...snapshot, requiresRefresh: payload.requiresRefresh === true, changedKeys: Array.isArray(payload.changedKeys) ? (payload.changedKeys as string[]) : [] } : undefined;
}

export const areUtilityCommandsEnabled = (o: Pick<AgyTuiOptions, "enabled" | "commands">) => o.enabled && o.commands;
export const applySettingsToTuiOptions = (cur: AgyTuiOptions, tui: AgyTuiSettings): AgyTuiOptions => {
  const next: AgyTuiOptions = cur.enabled
    ? { enabled: true, commands: tui.commands, quotaIndicator: tui.quotaIndicator, sidebar: tui.sidebar }
    : { enabled: false, commands: false, quotaIndicator: false, sidebar: false };
  return cur.enabled === next.enabled && cur.commands === next.commands && cur.quotaIndicator === next.quotaIndicator && cur.sidebar === next.sidebar ? cur : next;
};

export const formatQuotaIndicatorLabel = (v: AgyQuotaIndicatorSetting) => (v === "auto" ? "Auto" : v ? "Always" : "Off");
const formatGuiQuotaPillLabel = (v: AgyGuiQuotaPillSetting | boolean) => {
  const mode = normalizeGuiQuotaPillSetting(v);
  return mode === "always" ? "Always" : mode === "off" ? "Off" : "Auto";
};
export const formatAuthMethodLabel = (v: string) => AUTH_METHOD_SELECT_OPTIONS.find((o) => o.value === v)?.label ?? v;
const formatBooleanLabel = (v: boolean) => (v ? "On" : "Off");
export const formatMcpListSummary = (names: readonly string[], emptyLabel = "None"): string =>
  names.length === 0 ? emptyLabel : names.length <= 2 ? names.join(", ") : `${names.length} selected (${names.slice(0, 2).join(", ")}, …)`;

function isMcpServerEnabled(allow: readonly string[], deny: readonly string[], serverName: string, scope: "codeMode" | "mcpForward"): boolean {
  if (deny.includes(serverName)) return false;
  if (allow.includes(serverName)) return true;
  return scope === "codeMode" ? !allow.some((x) => x.trim().length > 0) : false;
}

export function toggleMcpServerAccess(allow: readonly string[], deny: readonly string[], serverName: string, enabled: boolean, scope: "codeMode" | "mcpForward"): { readonly allow: string[]; readonly deny: string[] } {
  const target = serverName.trim();
  const { allow: nextAllow, deny: nextDeny } = removeMcpServerFromLists(allow, deny, target);
  const hadExplicitAllow = allow.some((x) => x.trim().length > 0);
  if (target) {
    if (scope === "codeMode") {
      if (enabled) { if (hadExplicitAllow) nextAllow.push(target); }
      else nextDeny.push(target);
    } else if (enabled) {
      nextAllow.push(target);
    }
  }
  return { allow: nextAllow, deny: nextDeny };
}

export function removeMcpServerFromLists(allow: readonly string[], deny: readonly string[], serverName: string): { readonly allow: string[]; readonly deny: string[] } {
  const target = serverName.trim();
  const clean = (arr: readonly string[]) => [...new Set(arr.map((x) => x.trim()).filter(Boolean))].filter((x) => x !== target);
  return { allow: clean(allow), deny: clean(deny) };
}

export function formatMcpServerDetail(server: AgyAvailableMcpServer, scope: "codeMode" | "mcpForward", hasExplicitAllow: boolean, entryAllow: boolean, entryDeny: boolean): string {
  const parts: string[] = [server.type, server.status];
  if (server.disabled === true) parts.push("disabled in OpenCode config");
  if (scope === "codeMode") {
    if (server.codemode === false) parts.push("turned off for Code Mode in OpenCode settings");
    else if (!server.codeModeEligible) parts.push("cannot run in Code Mode");
    else if (hasExplicitAllow && !entryAllow && !entryDeny) parts.push("not included in your custom server list");
  } else if (!server.forwardEligible) {
    parts.push("cannot be forwarded");
  }
  return parts.join(" · ");
}

function buildMcpServerRowEntries(availableServers: readonly AgyAvailableMcpServer[], allow: readonly string[], deny: readonly string[], scope: "codeMode" | "mcpForward") {
  const allowSet = new Set(allow), denySet = new Set(deny), seen = new Set<string>();
  const entries: Array<{ readonly name: string; readonly available: boolean; readonly eligible: boolean; readonly allow: boolean; readonly deny: boolean; readonly server?: AgyAvailableMcpServer }> = [];
  for (const s of availableServers) {
    const name = s.name.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    entries.push({ name, available: true, eligible: scope === "codeMode" ? s.codeModeEligible : s.forwardEligible, allow: allowSet.has(name), deny: denySet.has(name), server: s });
  }
  for (const name of new Set([...allow, ...deny])) {
    if (!name.trim() || seen.has(name)) continue;
    seen.add(name);
    entries.push({ name, available: false, eligible: false, allow: allowSet.has(name), deny: denySet.has(name) });
  }
  return entries;
}

export function buildMcpServerRowModels(availableServers: readonly AgyAvailableMcpServer[], allow: readonly string[], deny: readonly string[], scope: "codeMode" | "mcpForward") {
  const hasExplicitAllow = allow.length > 0;
  return buildMcpServerRowEntries(availableServers, allow, deny, scope).map((e) => {
    if (!e.available || !e.server) {
      return { name: e.name, enabled: false, available: false, eligible: false, stale: true, type: "unknown" as const, status: "unknown" as const, detail: "not in OpenCode MCP settings (select to remove)" };
    }
    const enabled = e.eligible && isMcpServerEnabled(allow, deny, e.name, scope);
    return { name: e.name, enabled, available: true, eligible: e.eligible, stale: false, type: e.server.type, status: e.server.status, detail: formatMcpServerDetail(e.server, scope, hasExplicitAllow, e.allow, e.deny) };
  });
}

export function buildMcpServerPickerItems(availableServers: readonly AgyAvailableMcpServer[], allow: readonly string[], deny: readonly string[], scope: "codeMode" | "mcpForward") {
  return buildMcpServerRowModels(availableServers, allow, deny, scope).map((m) => ({
    name: m.name, enabled: m.enabled, selected: m.enabled, stale: m.stale, eligible: m.eligible, type: m.type, status: m.status, detail: m.detail,
  }));
}

export const resolveQuotaBridgeTokenState = (info: AgyQuotaBridgeTokenInfo) => {
  const masked = info.masked || "••••••••";
  return info.readOnly ? { kind: "env" as const, masked } : info.source === "storage" ? { kind: "stored" as const, masked } : { kind: "auto" as const };
};
export const resolveQuotaBridgePortState = (info: AgyQuotaBridgePortInfo) =>
  info.readOnly ? ("env" as const) : info.source === "storage" ? ("stored" as const) : ("auto" as const);

function formatQuotaBridgeStatusDescription(field: "token" | "port", state: "env" | "stored" | "auto", surface: "tui" | "gui", detail: { readonly masked?: string; readonly configured?: boolean; readonly port?: number } = {}): string {
  const gui = surface === "gui";
  if (field === "token") {
    const masked = gui && detail.masked ? ` (${detail.masked})` : "";
    if (state === "env") return gui ? `Read-only. Set by ${QUOTA_BRIDGE_TOKEN_ENV}${masked}. Remove that variable to edit it here.` : `Read-only. Set by ${QUOTA_BRIDGE_TOKEN_ENV}. Remove that variable to edit it here.`;
    if (state === "stored" && (!gui || detail.configured === true)) return gui ? `Using a saved token${masked}. Enter ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH}+ characters to replace it, or click Clear.` : `Using a saved token. Press Enter to replace it (${QUOTA_BRIDGE_TOKEN_MIN_LENGTH}+ characters) or clear it below.`;
    return gui ? `Using a temporary session token. Enter ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH}+ characters to set a fixed token.` : `Using a temporary session token. Press Enter to set a fixed token (${QUOTA_BRIDGE_TOKEN_MIN_LENGTH}+ characters).`;
  }
  const shownPort = typeof detail.port === "number" && detail.port > 0 ? String(detail.port) : "Auto";
  if (state === "env") return gui ? `Read-only. Set by ${QUOTA_BRIDGE_PORT_ENV} (${shownPort}). Remove that variable to edit it here.` : `Read-only. Set by ${QUOTA_BRIDGE_PORT_ENV}. Remove that variable to edit it here.`;
  if (state === "stored") return gui ? `Using fixed localhost port ${shownPort}. Enter 1 to 65535 to change it, or save an empty box for an automatic port.` : "Using a saved port. Press Enter to change it (1 to 65535), or submit empty for an automatic port.";
  return gui ? "Using an automatic localhost port. Enter 1 to 65535 to set a fixed port." : "Using an automatic localhost port. Press Enter to set a fixed port (1 to 65535).";
}

export function formatQuotaBridgeTokenFieldStatus(info: AgyQuotaBridgeTokenInfo, surface: "tui" | "gui") {
  const st = resolveQuotaBridgeTokenState(info);
  const description = formatQuotaBridgeStatusDescription("token", st.kind, surface, { masked: info.masked, configured: info.configured });
  if (st.kind === "env") return { valueText: `${st.masked} (read-only)`, description, canEdit: false, canClear: false };
  return st.kind === "stored" ? { valueText: `${st.masked} (saved)`, description, canEdit: true, canClear: true } : { valueText: "Temporary", description, canEdit: true, canClear: false };
}

export function formatQuotaBridgePortFieldStatus(info: AgyQuotaBridgePortInfo, surface: "tui" | "gui") {
  const st = resolveQuotaBridgePortState(info);
  const description = formatQuotaBridgeStatusDescription("port", st, surface, { port: info.port });
  if (st === "env") return { valueText: `${info.port} (read-only)`, description, canEdit: false };
  return st === "stored" ? { valueText: `${info.port} (saved)`, description, canEdit: true } : { valueText: "Automatic", description, canEdit: true };
}

export const formatQuotaBridgeTokenStatus = (info: AgyQuotaBridgeTokenInfo) => formatQuotaBridgeTokenFieldStatus(info, "tui");
export const formatQuotaBridgePortStatus = (info: AgyQuotaBridgePortInfo) => formatQuotaBridgePortFieldStatus(info, "tui");

export function validateQuotaBridgePortInput(raw: string): { readonly ok: true; readonly port: number | null } | { readonly ok: false; readonly message: string } {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "0") return { ok: true, port: null };
  if (!/^\d+$/.test(trimmed)) return { ok: false, message: "Enter a whole number from 1 to 65535, or leave empty for automatic." };
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? { ok: true, port: parsed } : { ok: false, message: "Enter a whole number from 1 to 65535, or leave empty for automatic." };
}

export function validateQuotaBridgeTokenInput(raw: unknown): { readonly ok: true; readonly token: string } | { readonly ok: false; readonly message: string } {
  if (typeof raw !== "string") return { ok: false, message: `Quota bridge token must be at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters.` };
  if (raw !== raw.trim()) return { ok: false, message: "Remove spaces at the start or end of the token." };
  return raw.length >= QUOTA_BRIDGE_TOKEN_MIN_LENGTH ? { ok: true, token: raw } : { ok: false, message: `Quota bridge token must be at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters.` };
}

export function extractSettingsErrorCode(err: unknown): AgySettingsErrorCode | undefined {
  if (!isRecord(err)) return undefined;
  const code = isRecord(err.data) ? err.data.code : err.code;
  return typeof code === "string" && SETTINGS_ERROR_CODE_SET.has(code) ? (code as AgySettingsErrorCode) : undefined;
}

const SETTINGS_ERROR_FALLBACKS: Record<AgySettingsErrorCode, string> = {
  token_env_locked: `Quota bridge token is read-only (set by ${QUOTA_BRIDGE_TOKEN_ENV}).`,
  invalid_token: `Quota bridge token must be at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters.`,
  port_env_locked: `Quota bridge port is read-only (set by ${QUOTA_BRIDGE_PORT_ENV}).`,
  invalid_port: "Enter a whole number from 1 to 65535, or leave empty for automatic.",
  invalid_auth_method: "Invalid sign-in method.",
  invalid_input: "Invalid setting value.",
  storage_failed: "Failed to save Antigravity settings.",
};

export function formatSettingsError(err: unknown): string {
  const code = extractSettingsErrorCode(err);
  const rawDataMsg = isRecord(err) && isRecord(err.data) && typeof err.data.message === "string" ? normalizeSingleLine(err.data.message) : "";
  const rawErrMsg = err instanceof Error && err.message.trim() ? normalizeSingleLine(err.message) : isRecord(err) && typeof err.message === "string" && err.message.trim() ? normalizeSingleLine(err.message) : "";
  if (!rawDataMsg && !rawErrMsg && code) return SETTINGS_ERROR_FALLBACKS[code];
  const message = rawDataMsg || formatRpcError(err);
  if (code === "token_env_locked" && !/OPENCODE_AGY_QUOTA_BRIDGE_TOKEN/i.test(message)) return `${message} (${QUOTA_BRIDGE_TOKEN_ENV})`;
  if (code === "port_env_locked" && !/OPENCODE_AGY_QUOTA_BRIDGE_PORT/i.test(message)) return `${message} (${QUOTA_BRIDGE_PORT_ENV})`;
  return message;
}

export function countSettingsOverrides(overrides: AgySettingsOverrides | undefined): number {
  if (!overrides) return 0;
  let count = 0;
  for (const v of Object.values(overrides)) {
    if (v === undefined) continue;
    if (isRecord(v)) { for (const [k, fv] of Object.entries(v)) if (fv !== undefined && (k !== "hasTokenOverride" || fv === true)) count += 1; }
    else count += 1;
  }
  return count;
}

export const hasAnySettingsOverride = (overrides: AgySettingsOverrides | undefined) => countSettingsOverrides(overrides) > 0;

// --- Shared Declarative Settings Table (TUI + Rune) ---

type GuiSectionKey = "desktop-tui" | "updates" | "bridges" | "code-mode" | "mcp-forward" | "quota-bridge";
type TuiQuotaIndicatorSelectValue = "auto" | "true" | "false";
const quotaIndicatorToSelectValue = (v: AgyQuotaIndicatorSetting): TuiQuotaIndicatorSelectValue => (v === true ? "true" : v === false ? "false" : "auto");
const selectValueToQuotaIndicator = (v: string): AgyQuotaIndicatorSetting => (v === "true" ? true : v === "false" ? false : "auto");

const GUI_QUOTA_PILL_SELECT_OPTIONS: ReadonlyArray<{ readonly value: AgyGuiQuotaPillSetting; readonly label: string; readonly description: string }> = [
  { value: "auto", label: "Auto", description: "Show the quota pill only when using an Antigravity model." }, { value: "always", label: "Always", description: "Show the quota pill for all models." }, { value: "off", label: "Off", description: "Hide the quota pill." } ];
const TUI_QUOTA_INDICATOR_SELECT_OPTIONS: ReadonlyArray<{ readonly value: TuiQuotaIndicatorSelectValue; readonly label: string; readonly description: string }> = [
  { value: "auto", label: "Auto", description: "Show the quota badge in the footer, and hide it when opencode-quota is active." }, { value: "true", label: "Always", description: "Show the quota badge in the footer even when opencode-quota is active." }, { value: "false", label: "Off", description: "Hide the quota badge in the footer." } ];
const AUTH_METHOD_SELECT_OPTIONS: ReadonlyArray<{ readonly value: AgyAuthMethodSetting; readonly label: string; readonly description: string }> = [
  { value: "", label: "Automatic", description: "Use your saved Antigravity sign-in automatically when no account is connected in OpenCode." }, { value: "oauth-personal", label: "Google login (personal, Work, or Enterprise)", description: "Sign in with a personal, Work, or Enterprise Google account when no account is connected in OpenCode." }, { value: "gemini-api-key", label: "Gemini API key", description: "Sign in with a Gemini API key when no account is connected in OpenCode." }, { value: "agent-platform", label: "Vertex AI / Agent Platform", description: "Sign in with Google Cloud Vertex AI / Agent Platform when no account is connected in OpenCode." } ];

interface RuneSettingsControlSpec<Id extends string = string> {
  readonly section: GuiSectionKey; readonly id: Id; readonly title: string; readonly description: string; readonly kind: "switch" | "select"; readonly options?: ReadonlyArray<{ readonly value: string; readonly label: string; readonly description?: string }>;
  readonly read: (e: AgyEffectiveSettings) => any; readonly readSelect?: (e: AgyEffectiveSettings) => string; readonly patch: (next: any) => AgyUpdateSettingsInput; readonly patchSelect?: (value: string) => AgyUpdateSettingsInput; readonly toastMessage?: (next: boolean) => string;
}
interface AgySettingsControlSpec extends RuneSettingsControlSpec {
  readonly rowId: SettingsRowId; readonly tuiLabel: string; readonly keywords: string; readonly searchDesc?: string; readonly overridden: (o: AgySettingsOverrides) => boolean; readonly formatTuiValue?: (e: AgyEffectiveSettings) => string;
}

export function describeAgyControlValue(spec: Pick<AgySettingsControlSpec, "kind" | "options" | "readSelect" | "description">, effective: AgyEffectiveSettings): string {
  return spec.kind === "select" && spec.options && spec.readSelect ? spec.options.find((o) => o.value === spec.readSelect!(effective))?.description ?? spec.description : spec.description;
}
const splitRowId = (rowId: SettingsRowId): readonly [string, string | undefined] => rowId.split(".") as [string, string | undefined];
const getRowValue = (obj: Record<string, any>, rowId: SettingsRowId): unknown => { const [sec, key] = splitRowId(rowId); return key ? (isRecord(obj[sec]) ? obj[sec][key] : undefined) : obj[sec]; };
const rsw = <const Id extends string>(section: GuiSectionKey, rowId: SettingsRowId, id: Id, title: string, description: string, toastMessage?: (next: boolean) => string): RuneSettingsControlSpec<Id> => {
  const [sec, key] = splitRowId(rowId);
  return { section, id, title, description, kind: "switch", ...(toastMessage ? { toastMessage } : {}), read: (e) => key ? (isRecord(e[sec]) ? e[sec][key] : undefined) : e[sec], patch: (next) => (key ? { [sec]: { [key]: next } } : { [sec]: next }) as AgyUpdateSettingsInput };
};

export const RUNE_SETTINGS_CONTROL_ROWS = [
  {
    section: "desktop-tui", id: "agy-gui-quota-pill", title: "Desktop quota pill", description: "Show the Antigravity quota pill above the chat input box in OpenCode Desktop.",
    kind: "select", options: GUI_QUOTA_PILL_SELECT_OPTIONS, read: (e) => e.gui.quotaPill, readSelect: (e) => normalizeGuiQuotaPillSetting(e.gui.quotaPill), patch: (next) => ({ gui: { quotaPill: normalizeGuiQuotaPillSetting(next) } }), patchSelect: (v) => ({ gui: { quotaPill: normalizeGuiQuotaPillSetting(v) } }),
  },
  rsw("desktop-tui", "gui.commands", "agy-gui-commands", "Desktop command palette", "Show Antigravity commands in the OpenCode Desktop command palette."),
  {
    section: "desktop-tui", id: "agy-tui-quota-indicator", title: "TUI quota badge", description: "Show the Antigravity quota badge in the TUI footer.",
    kind: "select", options: TUI_QUOTA_INDICATOR_SELECT_OPTIONS, read: (e) => e.tui.quotaIndicator, readSelect: (e) => quotaIndicatorToSelectValue(e.tui.quotaIndicator), patch: (next) => ({ tui: { quotaIndicator: next } }), patchSelect: (v) => ({ tui: { quotaIndicator: selectValueToQuotaIndicator(v) } }),
  },
  rsw("desktop-tui", "tui.sidebar", "agy-tui-sidebar", "TUI sidebar quota panel", "Show Antigravity quota and alerts in the TUI sidebar."),
  rsw("desktop-tui", "tui.commands", "agy-tui-commands", "TUI command palette", "Show status, quota, refresh, and update commands in the TUI palette. Settings stays available."),
  rsw("updates", "updates.autoCheck", "agy-updates-auto-check", "Automatic update checks", "Check npm for Antigravity plugin updates every 24 hours."),
  rsw("code-mode", "codeMode.enabled", "agy-bridge-code-mode", "Code Mode", "Allow Antigravity to run Code Mode scripts with OpenCode tools."),
  rsw("bridges", "skills", "agy-bridge-skills", "OpenCode skills", "Allow Antigravity to list and load your OpenCode skills."),
  rsw("bridges", "worktrees", "agy-bridge-worktrees", "Git worktrees", "Allow Antigravity to list, create, remove, and switch Git worktrees."),
  {
    section: "bridges", id: "agy-bridge-auth-method", title: "Fallback sign-in method", description: "Choose how Antigravity signs in when no account is connected in OpenCode.",
    kind: "select", options: AUTH_METHOD_SELECT_OPTIONS, read: (e) => e.authMethod, readSelect: (e) => e.authMethod, patch: (next) => ({ authMethod: next }), patchSelect: (v) => ({ authMethod: v as AgyAuthMethodSetting }),
  },
  rsw("mcp-forward", "mcpForward.enabled", "agy-mcp-forward-enabled", "MCP forwarding", "Connect allowed OpenCode MCP servers directly to Antigravity sessions."),
  rsw("quota-bridge", "quotaBridge.enabled", "agy-quota-bridge-enabled", "Quota bridge", "Share Antigravity quota on localhost (127.0.0.1) for tools such as opencode-quota.", (next) => (next ? "Quota bridge is on." : "Quota bridge is off.")),
] as const satisfies readonly RuneSettingsControlSpec[];

type RuneSettingsControlId = (typeof RUNE_SETTINGS_CONTROL_ROWS)[number]["id"];
type TuiControlMeta = { readonly rowId: SettingsRowId; readonly keywords: string; readonly searchDesc?: string; readonly formatTuiValue?: (e: AgyEffectiveSettings) => string };
const TUI_CONTROL_META: Record<RuneSettingsControlId, TuiControlMeta> = {
  "agy-gui-quota-pill": { rowId: "gui.quotaPill", keywords: "antigravity agy gui desktop quota pill composer badge auto always off", formatTuiValue: (e) => formatGuiQuotaPillLabel(e.gui.quotaPill) },
  "agy-gui-commands": { rowId: "gui.commands", keywords: "antigravity agy gui desktop commands palette" },
  "agy-tui-quota-indicator": { rowId: "tui.quotaIndicator", keywords: "antigravity agy tui quota indicator footer badge auto", formatTuiValue: (e) => formatQuotaIndicatorLabel(e.tui.quotaIndicator) },
  "agy-tui-sidebar": { rowId: "tui.sidebar", keywords: "antigravity agy tui sidebar quota panel" },
  "agy-tui-commands": { rowId: "tui.commands", keywords: "antigravity agy tui commands palette" },
  "agy-updates-auto-check": { rowId: "updates.autoCheck", keywords: "antigravity agy updates auto check 24h npm" },
  "agy-bridge-code-mode": { rowId: "codeMode.enabled", keywords: "antigravity agy bridge codemode code mode mcp servers allow deny", searchDesc: "Allow Antigravity to run Code Mode scripts with OpenCode tools" },
  "agy-bridge-skills": { rowId: "skills", keywords: "antigravity agy bridge skills opencode-skill mcp" },
  "agy-bridge-worktrees": { rowId: "worktrees", keywords: "antigravity agy bridge worktrees git opencode-worktree mcp" },
  "agy-bridge-auth-method": { rowId: "authMethod", keywords: "antigravity agy auth authentication oauth gemini-api-key agent-platform", formatTuiValue: (e) => formatAuthMethodLabel(e.authMethod) },
  "agy-mcp-forward-enabled": { rowId: "mcpForward.enabled", keywords: "antigravity agy mcpForward mcp forwarding allow deny acp" },
  "agy-quota-bridge-enabled": { rowId: "quotaBridge.enabled", keywords: "antigravity agy quotaBridge quota bridge http opencode-quota" },
};

export const AGY_SETTINGS_CONTROL_ROWS: readonly AgySettingsControlSpec[] = /* @__PURE__ */ RUNE_SETTINGS_CONTROL_ROWS.map((row) => {
  const meta = TUI_CONTROL_META[row.id];
  return { ...row, rowId: meta.rowId, tuiLabel: row.title, keywords: meta.keywords, overridden: (o: AgySettingsOverrides) => getRowValue(o, meta.rowId) !== undefined, ...(meta.searchDesc !== undefined ? { searchDesc: meta.searchDesc } : {}), ...(meta.formatTuiValue ? { formatTuiValue: meta.formatTuiValue } : {}) };
});

let cachedControlByRowId: Map<SettingsRowId, AgySettingsControlSpec> | undefined;
export function getAgyControlByRowId(id: SettingsRowId): AgySettingsControlSpec | undefined {
  return (cachedControlByRowId ??= new Map(AGY_SETTINGS_CONTROL_ROWS.map((c) => [c.rowId, c]))).get(id);
}

function classifyMcpServerNames(availableServers: readonly AgyAvailableMcpServer[], allow: readonly string[], deny: readonly string[], scope: "codeMode" | "mcpForward") {
  const eligible: string[] = [], enabledNames: string[] = [];
  for (const row of buildMcpServerRowModels(availableServers, allow, deny, scope)) {
    if (!row.stale && row.eligible) { eligible.push(row.name); if (row.enabled) enabledNames.push(row.name); }
  }
  return { eligible, enabledNames };
}

function formatCodeModeMcpSummary(snapshot: AgySettingsSnapshot): string {
  const eff = snapshot.effective;
  const { eligible, enabledNames } = classifyMcpServerNames(snapshot.availableMcpServers, eff.codeMode.mcpAllow, eff.codeMode.mcpDeny, "codeMode");
  if (eligible.length === 0) {
    const fallback = eff.codeMode.mcpAllow.length > 0 ? formatMcpListSummary(eff.codeMode.mcpAllow) : eff.codeMode.mcpDeny.length > 0 ? `${eff.codeMode.mcpDeny.length} blocked` : "All connected";
    return fallback + " ▸";
  }
  if (eff.codeMode.mcpAllow.length === 0 && enabledNames.length === eligible.length) return "All connected ▸";
  return `${formatMcpListSummary(enabledNames, "None")} ▸`;
}

function formatMcpForwardSummary(snapshot: AgySettingsSnapshot): string {
  const eff = snapshot.effective;
  if (snapshot.availableMcpServers.length === 0) return formatMcpListSummary(eff.mcpForward.allow, "None") + " ▸";
  const { enabledNames } = classifyMcpServerNames(snapshot.availableMcpServers, eff.mcpForward.allow, eff.mcpForward.deny, "mcpForward");
  return `${formatMcpListSummary(enabledNames, "None")} ▸`;
}

export function buildSettingsMenuRows(snapshot: AgySettingsSnapshot): SettingsMenuItem[] {
  const { effective: eff, overrides } = snapshot;
  const tokenView = formatQuotaBridgeTokenStatus(snapshot.quotaBridgeToken), portView = formatQuotaBridgePortStatus(snapshot.quotaBridgePort);
  const ctrl = (id: SettingsRowId): SettingsMenuItem => {
    const s = getAgyControlByRowId(id)!;
    return { kind: "row", id, label: s.tuiLabel, value: s.formatTuiValue ? s.formatTuiValue(eff) : formatBooleanLabel(Boolean(s.read(eff))), description: describeAgyControlValue(s, eff), overridden: s.overridden(overrides) };
  };
  const row = (id: SettingsRowId, label: string, value: string, description: string, extra: Partial<Extract<SettingsMenuItem, { kind: "row" }>> = {}): SettingsMenuItem =>
    ({ kind: "row", id, label, value, description, ...extra });
  return [
    { kind: "section", title: "TUI" }, ctrl("tui.quotaIndicator"), ctrl("tui.sidebar"), ctrl("tui.commands"),
    { kind: "section", title: "Desktop GUI" }, ctrl("gui.quotaPill"), ctrl("gui.commands"),
    { kind: "section", title: "Updates" }, ctrl("updates.autoCheck"), row("updates.checkNow", "Check for updates", "Run ▸", "Check npm for a newer Antigravity plugin version."),
    { kind: "section", title: "Integrations & Sign-in" },
    ctrl("skills"), ctrl("worktrees"), ctrl("authMethod"), ctrl("quotaBridge.enabled"),
    row("quotaBridge.port", "Quota bridge port", portView.valueText, portView.description, { overridden: overrides.quotaBridge?.port !== undefined }),
    row("quotaBridge.token", "Quota bridge token", tokenView.valueText, tokenView.description, { overridden: overrides.quotaBridge?.hasTokenOverride === true }),
    ...(tokenView.canClear ? [row("quotaBridge.token.clear", "Clear saved token", "Clear", "Remove the saved token and use a temporary session token.")] : []),
    { kind: "section", title: "MCP Servers" },
    ctrl("codeMode.enabled"),
    row("codeMode.mcpServers", "Code Mode MCP servers", formatCodeModeMcpSummary(snapshot), "Choose which MCP servers Antigravity can use in Code Mode.", { overridden: overrides.codeMode?.mcpAllow !== undefined || overrides.codeMode?.mcpDeny !== undefined }),
    ctrl("mcpForward.enabled"),
    row("mcpForward.servers", "MCP forwarding servers", formatMcpForwardSummary(snapshot), "Choose which MCP servers connect directly to Antigravity.", { overridden: overrides.mcpForward?.allow !== undefined || overrides.mcpForward?.deny !== undefined }),
  ];
}

type AgyCommandSection = "session" | "model" | "general";
interface AgyCommandDescriptor { readonly id: string; readonly title: string; readonly description: string; readonly keywords: string; readonly group: string; readonly section: AgyCommandSection; }

export const AGY_COMMAND_DESCRIPTORS: readonly AgyCommandDescriptor[] = [
  { id: "status", title: "Antigravity: Show status", description: "Show Antigravity connection and session status", keywords: "antigravity agy acp status", group: "Antigravity", section: "session" },
  { id: "status.verbose", title: "Antigravity: Show verbose status", description: "Show detailed Antigravity diagnostics and session state", keywords: "antigravity agy acp status verbose diagnostics", group: "Antigravity", section: "session" },
  { id: "quota", title: "Antigravity: Show quota", description: "Show remaining Antigravity model quota", keywords: "antigravity agy quota usage limits", group: "Antigravity", section: "model" },
  { id: "refresh", title: "Antigravity: Refresh session", description: "Restart the Antigravity session and keep your chat history", keywords: "antigravity agy acp refresh reset restart", group: "Antigravity", section: "session" },
  { id: "update.check", title: "Antigravity: Check for updates", description: "Check for Antigravity plugin updates on npm", keywords: "antigravity agy update upgrade version check", group: "Antigravity", section: "general" },
  { id: "update.auto", title: "Antigravity: Toggle automatic update checks", description: "Turn daily Antigravity plugin update checks on or off", keywords: "antigravity agy update auto check toggle", group: "Antigravity", section: "general" },
];

export const AUTO_UPDATE_COMMAND_TITLES = { on: "Antigravity: Automatic update checks (On)", off: "Antigravity: Automatic update checks (Off)" } as const;
export type AgyCommandId = (typeof AGY_COMMAND_DESCRIPTORS)[number]["id"];

interface AgySelectOptionLike {
  readonly title: string;
  readonly description?: string;
  readonly footer?: string;
  readonly category?: string;
  readonly disabled?: boolean;
}

const FUZZY_FIELD_WEIGHTS = { title: 30, category: 20, description: 10, footer: 5 } as const;

function fuzzySubsequenceScore(field: string, query: string, weight: number): number | undefined {
  const haystack = field.toLowerCase();
  let queryIndex = 0;
  let firstIndex = -1;
  let lastIndex = -1;
  for (let index = 0; index < haystack.length && queryIndex < query.length; index += 1) {
    if (haystack[index] === query[queryIndex]) {
      if (firstIndex < 0) firstIndex = index;
      lastIndex = index;
      queryIndex += 1;
    }
  }
  if (queryIndex !== query.length || firstIndex < 0) return undefined;
  const span = lastIndex - firstIndex + 1;
  return weight * 1000 - span * 10 - firstIndex;
}

export function filterSelectOptions<T extends AgySelectOptionLike>(query: string, options: readonly T[]): T[] {
  const enabled = options.filter((option) => option.disabled !== true);
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return [...enabled];

  interface ScoredOption { readonly option: T; readonly index: number; readonly tier: number; readonly score: number; }
  const scored: ScoredOption[] = [];
  for (let index = 0; index < enabled.length; index += 1) {
    const option = enabled[index]!;
    const fields = [
      { value: option.title, weight: FUZZY_FIELD_WEIGHTS.title, fuzzy: true },
      { value: option.category, weight: FUZZY_FIELD_WEIGHTS.category, fuzzy: true },
      { value: option.description, weight: FUZZY_FIELD_WEIGHTS.description, fuzzy: true },
      { value: option.footer, weight: FUZZY_FIELD_WEIGHTS.footer, fuzzy: false },
    ] as const;

    let exactScore: number | undefined;
    let fuzzyScore: number | undefined;
    for (const field of fields) {
      if (typeof field.value !== "string") continue;
      const position = field.value.toLowerCase().indexOf(normalizedQuery);
      if (position >= 0) {
        const candidate = field.weight * 1000 - position;
        exactScore = exactScore === undefined ? candidate : Math.max(exactScore, candidate);
        continue;
      }
      if (!field.fuzzy) continue;
      const candidate = fuzzySubsequenceScore(field.value, normalizedQuery, field.weight);
      if (candidate !== undefined) fuzzyScore = fuzzyScore === undefined ? candidate : Math.max(fuzzyScore, candidate);
    }

    if (exactScore !== undefined) scored.push({ option, index, tier: 1, score: exactScore });
    else if (fuzzyScore !== undefined) scored.push({ option, index, tier: 0, score: fuzzyScore });
  }

  scored.sort((a, b) => b.tier - a.tier || b.score - a.score || a.index - b.index);
  return scored.map((entry) => entry.option);
}
