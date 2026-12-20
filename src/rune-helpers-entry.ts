/**
 * Runtime surface of the generated `src/rune/helpers.js` bundle.
 */

export {
  AGY_COMMAND_DESCRIPTORS,
  AGY_SETTINGS_CONTROL_ROWS,
  AUTO_UPDATE_DELAY_MS,
  QUOTA_REFRESH_INTERVAL_MS,
  UPDATE_CHECK_INTERVAL_MS,
  countSettingsOverrides,
  createQuotaSequenceGuard,
  extractBlockStateFromRpcError as extractRpcError,
  extractPluginList,
  formatLocalInstallMessage,
  formatGuiQuotaPillLabel,
  formatQuotaDialogMessage,
  formatRpcError,
  formatSettingsError,
  formatUpdateAvailableMessage,
  isBlockActive,
  isRecord,
  nextBlockAlertState,
  normalizeGuiQuotaPillSetting,
  normalizeSingleLine,
  parseQuotaResponse,
  parseSettingsChangedEvent,
  parseSettingsSnapshot,
  parseStatusResponse,
  runAgyUpdateFlow,
  scheduleAutoUpdateCheck,
  shouldRunAutoUpdateCheck,
  subscribeAgyRpcEvents,
  validateQuotaBridgePortInput,
} from "./tui-helpers.js";
export {
  MCP_ACCESS_SELECT_OPTIONS,
  applyMcpServerMode,
  buildMcpServerRows,
  buildModelQuotaBadges,
  formatQuotaBridgePortDescription as describeQuotaBridgePort,
  formatQuotaBridgeTokenDescription as describeQuotaBridgeToken,
} from "./gui-helpers.js";
import { computeComposerPillCapsule, type GuiComposerPillCapsuleInput, type GuiComposerPillInput } from "./gui-helpers.js";
import { QUOTA_BRIDGE_TOKEN_MIN_LENGTH, describeQuotaPace, formatBadgeReset, formatCompactCooldown, isRecord, normalizeQuotaEntries, normalizeSingleLine, validateQuotaBridgeTokenInput, type QuotaBadgeLevel } from "./tui-helpers.js";

export const validateQuotaBridgeToken = (raw: unknown) =>
  typeof raw === "string"
    ? validateQuotaBridgeTokenInput(raw)
    : { ok: false as const, message: `Quota bridge token must be at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters.` };

export function unwrapRpcPayload(method: string, response: unknown): unknown {
  const fallbackType = `rpc.${method}`;
  if (!isRecord(response)) throw { type: fallbackType, message: "Antigravity request failed." };
  const body = isRecord(response.json) ? response.json : undefined;
  if (response.ok === true && body) {
    if (body.output !== undefined) return body.output;
    if (isRecord(body.data) && typeof body.type !== "string") return body.data;
  }
  const data = body && isRecord(body.data) ? body.data : undefined;
  const msg =
    (body && typeof body.message === "string" && body.message) ||
    (data && typeof data.message === "string" && data.message) ||
    (typeof response.text === "string" && normalizeSingleLine(response.text)) ||
    (typeof response.error === "string" && response.error) ||
    "Antigravity request failed.";
  const err: Record<string, unknown> = { type: body && typeof body.type === "string" ? body.type : fallbackType, message: msg };
  if (data !== undefined) err.data = data;
  if (typeof response.status === "number") err.status = response.status;
  throw err;
}

const quotaLevelToRuneColor = (level: QuotaBadgeLevel): "markdown-quote" | "markdown-code" | "markdown-heading" => (level === "low" ? "markdown-heading" : level === "warn" ? "markdown-code" : "markdown-quote");

function formatPillPaceText(summary: string): string | undefined {
  if (!summary) return undefined;
  if (summary === "normal pace (enough until reset)") return "enough until reset";
  if (summary.startsWith("normal pace (") && summary.endsWith(")")) return summary.slice("normal pace (".length, -1);
  return summary;
}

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

function formatCompactDuration(iso: string | undefined, nowMs: number): string | undefined {
  const resetMs = typeof iso === "string" ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(resetMs)) return undefined;
  const diffMs = resetMs - nowMs;
  if (diffMs <= 0) return "now";
  const totalMinutes = Math.floor(diffMs / 60000);
  if (totalMinutes < 1) return "<1m";
  if (totalMinutes < 60) return totalMinutes + "m";
  if (totalMinutes < 1440) {
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return minutes === 0 ? hours + "h" : hours + "h" + minutes + "m";
  }
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  return hours === 0 ? days + "d" : days + "d" + hours + "h";
}

function formatBriefLocalDateTime(resetMs: number, nowMs: number, resetOffsetSeconds: number, nowOffsetSeconds: number): string | undefined {
  if (!Number.isFinite(resetMs)) return undefined;
  const target = toLocalParts(resetMs, resetOffsetSeconds);
  const now = toLocalParts(nowMs, nowOffsetSeconds);
  const time = pad2(target.hours) + ":" + pad2(target.minutes);
  const targetDayIndex = Math.floor((resetMs + resetOffsetSeconds * 1000) / 86400000);
  const nowDayIndex = Math.floor((nowMs + nowOffsetSeconds * 1000) / 86400000);
  if (targetDayIndex === nowDayIndex) return time;
  const datePart = pad2(target.day) + " " + SHORT_MONTHS[target.month];
  return target.year !== now.year ? datePart + " " + target.year + " " + time : datePart + " " + time;
}

function callFormatDate(formatDate: ((ms: number, style: string) => string | undefined) | undefined, ms: number, style: string): string | undefined {
  if (typeof formatDate !== "function") return undefined;
  try {
    const value = formatDate(ms, style);
    return typeof value === "string" && value.trim() !== "" ? value : undefined;
  } catch {
    return undefined;
  }
}

function callFormatPercent(formatPercent: ((pct: number) => string | undefined) | undefined, pct: number): string | undefined {
  if (typeof formatPercent !== "function") return undefined;
  try {
    const value = formatPercent(pct);
    return typeof value === "string" && value.trim() !== "" ? value : undefined;
  } catch {
    return undefined;
  }
}

function formatResetBriefWithFormatter(resetMs: number, nowMs: number, resetOffsetSeconds: number, nowOffsetSeconds: number, formatDate: ((ms: number, style: string) => string | undefined) | undefined): string | undefined {
  if (!Number.isFinite(resetMs) || typeof formatDate !== "function") return undefined;
  const target = toLocalParts(resetMs, resetOffsetSeconds);
  const now = toLocalParts(nowMs, nowOffsetSeconds);
  const targetDayIndex = Math.floor((resetMs + resetOffsetSeconds * 1000) / 86400000);
  const nowDayIndex = Math.floor((nowMs + nowOffsetSeconds * 1000) / 86400000);
  const style = targetDayIndex === nowDayIndex ? "time" : target.year !== now.year ? "monthDayYearTime" : "monthDayTime";
  return callFormatDate(formatDate, resetMs, style);
}

function resolveRuneCapsuleTone(tone: string | undefined, quotaBadge: { readonly isAlert?: boolean; readonly level: QuotaBadgeLevel } | undefined) {
  return tone !== undefined ? tone : quotaBadge && !quotaBadge.isAlert && quotaBadge.level === "low" ? ("accent" as const) : undefined;
}

export function buildComposerPillCapsule(input: GuiComposerPillCapsuleInput) {
  const nowMs = input.nowMs ?? Date.now();
  const capsule = computeComposerPillCapsule(input, nowMs);
  if (!capsule) return undefined;
  const capsuleTone = resolveRuneCapsuleTone(capsule.tone, capsule.quotaBadge);
  return {
    label: capsule.label,
    ...(capsule.icon !== undefined ? { icon: capsule.icon } : {}),
    ...(capsuleTone !== undefined ? { tone: capsuleTone } : {}),
    ...(capsule.title !== undefined ? { title: capsule.title } : {}),
  };
}

export function buildComposerPillView(input: Omit<GuiComposerPillInput, "actions"> & { readonly actions?: GuiComposerPillInput["actions"]; readonly quotaRefreshed?: boolean; readonly quotaUpdatedAt?: number; readonly utcOffset?: (ms: number) => number; readonly formatDate?: (ms: number, style: string) => string | undefined; readonly formatPercent?: (pct: number) => string | undefined }) {
  const nowMs = input.nowMs ?? Date.now();
  const capsule = computeComposerPillCapsule(input, nowMs);
  if (!capsule) return undefined;
  const { activeBlock, sidebarAlert, quotaBadge } = capsule;
  const getOffset = input.utcOffset ?? ((ms: number) => -new Date(ms).getTimezoneOffset() * 60);
  const updatedClock = typeof input.quotaUpdatedAt === "number" && input.quotaUpdatedAt > 0
    ? (callFormatDate(input.formatDate, input.quotaUpdatedAt, "time") ?? formatLocalTime(input.quotaUpdatedAt, getOffset(input.quotaUpdatedAt)))
    : "";
  const feedback = input.loading
    ? { detail: "refreshing…" }
    : input.quotaRefreshed
      ? { detail: "updated", tone: "success" as const }
      : updatedClock !== ""
        ? { detail: `Updated ${updatedClock}`, color: "text-weaker" as const }
        : {};
  const alertDetail = activeBlock?.kind === "tos_disabled" ? "ToS" : activeBlock?.kind === "cooldown" ? `paused${formatCompactCooldown(activeBlock.untilMs, nowMs)}` : undefined;
  const infoRows = [
    ...(sidebarAlert
      ? [{ id: "alert", label: sidebarAlert.text, icon: sidebarAlert.level === "low" ? "circle-exclamation" : "warning", tone: sidebarAlert.level === "low" ? ("danger" as const) : ("warning" as const), ...(alertDetail ? { detail: alertDetail } : {}), kind: "info" as const }]
      : []),
    ...normalizeQuotaEntries(input.entries).map((item) => {
      const entry = item.entry;
      const percent = entry && typeof entry.percentRemaining === "number" ? Math.round(Math.min(100, Math.max(0, entry.percentRemaining))) : undefined;
      const pace = entry && percent !== undefined ? describeQuotaPace(percent, entry, nowMs) : undefined;
      const paceText = pace ? formatPillPaceText(pace.summary) : undefined;
      const resetTimeIso = entry && percent !== undefined && percent < 100 && typeof entry.resetTimeIso === "string" ? entry.resetTimeIso : undefined;
      const remaining = resetTimeIso !== undefined ? formatCompactDuration(resetTimeIso, nowMs) : undefined;
      const resetMs = resetTimeIso !== undefined ? Date.parse(resetTimeIso) : Number.NaN;
      const manualResetBrief = resetTimeIso !== undefined && Number.isFinite(resetMs)
        ? formatBriefLocalDateTime(resetMs, nowMs, getOffset(resetMs), getOffset(nowMs))
        : undefined;
      const resetBrief = (resetTimeIso !== undefined && Number.isFinite(resetMs)
        ? formatResetBriefWithFormatter(resetMs, nowMs, getOffset(resetMs), getOffset(nowMs), input.formatDate)
        : undefined) ?? manualResetBrief;
      const percentText = percent !== undefined ? callFormatPercent(input.formatPercent, percent) : undefined;
      const baseDetail = `${item.pct}%${formatBadgeReset(item.entry, item.pct, nowMs)}`;
      const detail = percentText !== undefined ? baseDetail.replace(/^\s*\d+(?:\.\d+)?%/, percentText) : baseDetail;
      return { id: `bucket-${item.index}`, label: item.label, icon: "status", detail, ...(percent !== undefined ? { percent } : {}), ...(percentText !== undefined ? { percentText } : {}), color: quotaLevelToRuneColor(pace?.level ?? "ok"), kind: "info" as const, ...(pace ? { tooltip: pace.tooltip } : {}), ...(paceText && pace ? { paceText, paceLevel: pace.level } : {}), ...(remaining ? { remaining } : {}), ...(resetBrief ? { resetBrief } : {}) };
    }),
  ];
  const actionRows = input.actions
    ? [
        { id: "status", label: "Show status", icon: "info", run: input.actions.showStatus, kind: "action" as const },
        { id: "status-verbose", label: "Show verbose status", icon: "code-lines", run: input.actions.showVerboseStatus, kind: "action" as const },
        { id: "quota", label: "Refresh quota", icon: "refresh" as const, ...feedback, keepOpen: true as const, run: input.actions.showQuota, kind: "action" as const },
        { id: "refresh", label: "Refresh session", icon: "refresh", run: input.actions.refreshSession, kind: "action" as const },
        ...(input.actions.checkForUpdates
          ? [input.updateAvailable ? { id: "update", label: "Update available", detail: "Install", icon: "download", tone: "success" as const, run: input.actions.checkForUpdates, kind: "action" as const } : { id: "update", label: "Check for updates", icon: "download", run: input.actions.checkForUpdates, kind: "action" as const }]
          : []),
      ]
    : [];
  const capsuleTone = resolveRuneCapsuleTone(capsule.tone, quotaBadge);
  return {
    label: capsule.label,
    ...(capsule.icon !== undefined ? { icon: capsule.icon } : {}),
    ...(capsuleTone !== undefined ? { tone: capsuleTone } : {}),
    ...(capsule.title !== undefined ? { title: capsule.title } : {}),
    rows: [...infoRows, ...actionRows],
  };
}
