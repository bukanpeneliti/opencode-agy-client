/**
 * Runtime surface of the generated `src/rune/helpers.js` bundle.
 */

import { AGY_RPC_ID } from "./rpc-events.js";
export { AGY_RPC_ID };
export const AGY_RPC_EVENT_PREFIX = `rpc.${AGY_RPC_ID}.`;
export {
  AGY_COMMAND_DESCRIPTORS,
  RUNE_SETTINGS_CONTROL_ROWS,
  AUTO_UPDATE_DELAY_MS,
  AUTO_UPDATE_TOAST_MESSAGES,
  QUOTA_BRIDGE_PORT_ENV,
  QUOTA_BRIDGE_TOKEN_ENV,
  QUOTA_REFRESH_INTERVAL_MS,
  SESSION_RESET_TOAST_MESSAGE,
  TOS_DISABLED_MESSAGE,
  UPDATE_CHECK_INTERVAL_MS,
  blockStatesEqual,
  countSettingsOverrides,
  createQuotaSequenceGuard,
  describeAgyControlValue,
  extractBlockStateFromRpcError as extractRpcError,
  extractHttpPluginErrorMessage,
  formatLocalInstallMessage,
  formatQuotaDialogMessage,
  formatRpcError,
  formatSettingsError,
  formatUpdateAvailableMessage,
  isBlockActive,
  isCodeModeAllowlistActive,
  nextBlockAlertState,
  normalizeGuiQuotaPillSetting,
  parseQuotaResponse,
  parseSettingsChangedEvent,
  parseSettingsSnapshot,
  parseStatusResponse,
  quotaEntriesEqual,
  removeMcpServerFromLists,
  runAgyUpdateFlow,
  runPluginInstall,
  scheduleAutoUpdateCheck,
  settingsContentSignature,
  shouldRunAutoUpdateCheck,
  stableStringify,
  subscribeAgyRpcEvents,
  toggleMcpServerAccess,
  validateQuotaBridgePortInput,
  validateQuotaBridgeTokenInput,
} from "./tui-helpers.js";
export {
  buildMcpServerRows,
  buildModelQuotaBadges,
  formatQuotaBridgePortDescription as describeQuotaBridgePort,
  formatQuotaBridgeTokenDescription as describeQuotaBridgeToken,
} from "./gui-helpers.js";
import { computeComposerPillCapsule, type GuiComposerPillCapsuleInput, type GuiComposerPillInput } from "./gui-helpers.js";
import { assessQuotaRow, extractHttpPluginErrorMessage, formatCompactCooldown, formatDurationMinutes, isRecord, normalizeQuotaEntries, type QuotaBadgeLevel } from "./tui-helpers.js";
export { isRecord };

export const defaultUtcOffsetSeconds = (ms: number): number => -new Date(ms).getTimezoneOffset() * 60;

export function unwrapRpcPayload(method: string, response: unknown): unknown {
  const fallbackType = `rpc.${method}`;
  if (!isRecord(response)) throw { type: fallbackType, message: "Antigravity request failed. Check that the OpenCode server is running and try again." };
  const body = isRecord(response.json) ? response.json : undefined;
  if (response.ok === true && body) {
    if (body.output !== undefined) return body.output;
    if (isRecord(body.data) && typeof body.type !== "string") return body.data;
  }
  const data = body && isRecord(body.data) ? body.data : undefined;
  const msg = extractHttpPluginErrorMessage(response);
  const err: Record<string, unknown> = { type: body && typeof body.type === "string" ? body.type : fallbackType, message: msg };
  if (data !== undefined) err.data = data;
  if (typeof response.status === "number") err.status = response.status;
  throw err;
}

const quotaLevelToRuneColor = (level: QuotaBadgeLevel): "markdown-quote" | "markdown-code" | "markdown-heading" => (level === "low" ? "markdown-heading" : level === "warn" ? "markdown-code" : "markdown-quote");

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function pad2(n: number): string {
  return n < 10 ? "0" + n : String(n);
}

function toLocalParts(ms: number, utcOffsetSeconds: number) {
  const d = new Date(ms + utcOffsetSeconds * 1000);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth(),
    day: d.getUTCDate(),
    hours: d.getUTCHours(),
    minutes: d.getUTCMinutes(),
  };
}

function formatLocalTime(ms: number, utcOffsetSeconds: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const p = toLocalParts(ms, utcOffsetSeconds);
  return pad2(p.hours) + ":" + pad2(p.minutes);
}

function formatCompactDuration(resetMs: number, nowMs: number): string | undefined {
  if (!Number.isFinite(resetMs)) return undefined;
  const diffMs = resetMs - nowMs;
  if (diffMs <= 0) return "now";
  const totalMinutes = Math.floor(diffMs / 60000);
  return totalMinutes < 1 ? "<1m" : formatDurationMinutes(totalMinutes, "", true);
}

function callFormatter<A extends unknown[]>(fn: ((...args: A) => string | undefined) | undefined, ...args: A): string | undefined {
  if (typeof fn !== "function") return undefined;
  try { const value = fn(...args); return typeof value === "string" && value.trim() !== "" ? value : undefined; } catch { return undefined; }
}

function formatResetBrief(resetMs: number, nowMs: number, resetOffsetSeconds: number, nowOffsetSeconds: number, formatDate: ((ms: number, style: string) => string | undefined) | undefined): string | undefined {
  if (!Number.isFinite(resetMs)) return undefined;
  const target = toLocalParts(resetMs, resetOffsetSeconds);
  const now = toLocalParts(nowMs, nowOffsetSeconds);
  const sameDay = Math.floor((resetMs + resetOffsetSeconds * 1000) / 86400000) === Math.floor((nowMs + nowOffsetSeconds * 1000) / 86400000);
  const style = sameDay ? "time" : target.year !== now.year ? "monthDayYearTime" : "monthDayTime";
  const formatted = callFormatter(formatDate, resetMs, style);
  if (formatted !== undefined) return formatted;
  const time = pad2(target.hours) + ":" + pad2(target.minutes);
  if (style === "time") return time;
  const datePart = pad2(target.day) + " " + SHORT_MONTHS[target.month];
  return style === "monthDayYearTime" ? `${datePart} ${target.year} ${time}` : `${datePart} ${time}`;
}

function projectRuneCapsule(capsule: NonNullable<ReturnType<typeof computeComposerPillCapsule>>) {
  const capsuleTone = capsule.tone !== undefined ? capsule.tone : capsule.quotaBadge && !capsule.quotaBadge.isAlert && capsule.quotaBadge.level === "low" ? ("accent" as const) : undefined;
  return { label: capsule.label, ...(capsule.icon !== undefined ? { icon: capsule.icon } : {}), ...(capsuleTone !== undefined ? { tone: capsuleTone } : {}), ...(capsule.title !== undefined ? { title: capsule.title } : {}) };
}

export function buildComposerPillCapsule(input: GuiComposerPillCapsuleInput) {
  const capsule = computeComposerPillCapsule(input, input.nowMs ?? Date.now(), { includeAlert: false });
  return capsule ? projectRuneCapsule(capsule) : undefined;
}

export function buildComposerPillView(input: Omit<GuiComposerPillInput, "actions"> & { readonly actions?: GuiComposerPillInput["actions"]; readonly quotaRefreshed?: boolean; readonly quotaUpdatedAt?: number; readonly utcOffset?: (ms: number) => number; readonly formatDate?: (ms: number, style: string) => string | undefined; readonly formatPercent?: (pct: number) => string | undefined }) {
  const nowMs = input.nowMs ?? Date.now(), normalizedEntries = normalizeQuotaEntries(input.entries);
  const capsule = computeComposerPillCapsule(input, nowMs, { normalizedEntries });
  if (!capsule) return undefined;
  const { activeBlock, sidebarAlert } = capsule;
  const getOffset = input.utcOffset ?? defaultUtcOffsetSeconds, nowOffset = getOffset(nowMs);
  const updatedClock = typeof input.quotaUpdatedAt === "number" && input.quotaUpdatedAt > 0 ? callFormatter(input.formatDate, input.quotaUpdatedAt, "time") ?? formatLocalTime(input.quotaUpdatedAt, input.quotaUpdatedAt === nowMs ? nowOffset : getOffset(input.quotaUpdatedAt)) : "";
  const feedback = input.loading ? { detail: "Refreshing…" } : input.quotaRefreshed ? { detail: "Updated", tone: "success" as const } : input.hasError && !activeBlock ? { detail: "Update failed", tone: "danger" as const } : updatedClock !== "" ? { detail: `Updated ${updatedClock}`, color: "text-weaker" as const } : {};
  const alertDetail = activeBlock?.kind === "tos_disabled" ? "ToS" : activeBlock?.kind === "cooldown" ? `paused${formatCompactCooldown(activeBlock.untilMs, nowMs)}` : undefined;
  const infoRows = [
    ...(sidebarAlert ? [{ id: "alert", label: sidebarAlert.text, icon: sidebarAlert.level === "low" ? "circle-exclamation" : "warning", tone: sidebarAlert.level === "low" ? ("danger" as const) : ("warning" as const), ...(alertDetail ? { detail: alertDetail } : {}), kind: "info" as const }] : []),
    ...normalizedEntries.map((item) => {
      const percent = item.pct, row = assessQuotaRow(item.entry, percent, nowMs), pace = row.pace;
      const paceText = pace.paceText;
      const resetMs = row.resetMs, remaining = percent < 100 ? formatCompactDuration(resetMs, nowMs) : undefined;
      const resetBrief = percent < 100 && Number.isFinite(resetMs) ? formatResetBrief(resetMs, nowMs, getOffset(resetMs), nowOffset, input.formatDate) : undefined;
      const percentText = callFormatter(input.formatPercent, percent);
      return { id: `bucket-${item.index}`, label: item.label, percent, ...(percentText !== undefined ? { percentText } : {}), color: quotaLevelToRuneColor(pace.level), kind: "info" as const, ...(pace ? { tooltip: pace.tooltip } : {}), ...(paceText ? { paceText, paceLevel: pace.level } : {}), ...(remaining ? { remaining } : {}), ...(resetBrief ? { resetBrief } : {}) };
    }),
  ];
  const actionRows = input.actions ? [
    { id: "status", label: "Show status", icon: "info", run: input.actions.showStatus, kind: "action" as const },
    { id: "status-verbose", label: "Show verbose status", icon: "code-lines", run: input.actions.showVerboseStatus, kind: "action" as const },
    { id: "quota", label: "Refresh quota", icon: "refresh" as const, ...feedback, keepOpen: true as const, run: input.actions.showQuota, kind: "action" as const },
    { id: "refresh", label: "Refresh session", icon: "refresh", run: input.actions.refreshSession, kind: "action" as const },
    ...(input.actions.checkForUpdates ? [input.updateAvailable ? { id: "update", label: "Update available", detail: "Install", icon: "download", tone: "success" as const, run: input.actions.checkForUpdates, kind: "action" as const } : { id: "update", label: "Check for updates", icon: "download", run: input.actions.checkForUpdates, kind: "action" as const }] : []),
  ] : [];
  return { ...projectRuneCapsule(capsule), rows: [...infoRows, ...actionRows] };
}
