/**
 * Pure helpers behind the optional `./gui-experimental` OpenCode v2 GUI plugin entry.
 *
 * Kept free of Solid/DOM side effects so `tsc --noEmit` and `bun test` can cover
 * option parsing, RPC target resolution, reconnect keying, and ComposerPill formatting directly.
 */

import type { OpenCodeClient, RpcCallOptions } from "@opencode/client/promise";
import type { ComposerPillRow, ComposerPillTone, ComposerPillView, IconName } from "@opencode/plugin/gui";
import {
  formatCompactCooldown,
  formatQuotaBadge,
  formatSidebarAlert,
  parseBlockState,
  parseQuotaEntries,
  resolveActiveBlockForBadge,
  type AgyBlockState,
  type QuotaBadgeLevel,
  type QuotaBadgeView,
  type QuotaEntryLike,
  type RpcEventStreamSource,
  type ServerConnectedSource,
} from "./tui-helpers.js";

export const GUI_PROVIDER_ID = "agy-client";

export interface AgyGuiOptions {
  readonly enabled: boolean;
  readonly commands: boolean;
  readonly quotaPill: boolean;
}

export type GuiServerDataLike = RpcEventStreamSource & ServerConnectedSource;

export interface GuiServerRefLike {
  readonly id?: string;
  readonly connected?: boolean;
  readonly client?: OpenCodeClient;
  readonly data?: GuiServerDataLike;
}

export interface GuiServersRegistryLike {
  get(id: string): GuiServerRefLike | undefined;
}

export interface GuiSessionLike {
  readonly id?: string;
  readonly directory?: string;
  readonly location?: { readonly directory?: string };
  readonly server?: GuiServerRefLike;
}

export interface GuiServerConnection {
  readonly serverId: string;
  readonly connected: true;
  readonly client: OpenCodeClient;
  readonly data?: GuiServerDataLike;
}

export interface GuiRpcTarget {
  readonly client: OpenCodeClient;
  readonly serverId: string;
  readonly sessionID?: string;
  readonly directory?: string;
  readonly options?: RpcCallOptions;
}

export interface GuiQuotaSnapshot {
  readonly serverId: string;
  readonly entries: readonly QuotaEntryLike[];
  readonly updatedAt: number;
}

export interface GuiComposerPillActions {
  readonly showStatus: () => void;
  readonly showVerboseStatus: () => void;
  readonly showQuota: () => void;
  readonly refreshSession: () => void;
}

export interface GuiComposerPillInput {
  readonly providerID?: string;
  readonly modelID?: string;
  readonly entries: readonly QuotaEntryLike[];
  readonly loading: boolean;
  readonly hasError: boolean;
  readonly block?: AgyBlockState;
  readonly alert?: string;
  readonly nowMs?: number;
  readonly actions: GuiComposerPillActions;
}

export interface GuiStatusResponse {
  readonly summary: string;
  readonly markdown?: string;
  readonly block?: AgyBlockState;
}

export interface GuiQuotaResponse {
  readonly text: string;
  readonly entries: readonly QuotaEntryLike[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Extracts summary, optional Markdown, and optional structured block state from an `AgyRpc.status` response. */
export function parseStatusResponse(raw: unknown): GuiStatusResponse {
  const record = isRecord(raw) ? raw : {};
  const summary = typeof record.summary === "string" ? record.summary.trim() : "";
  const markdown = typeof record.markdown === "string" && record.markdown.trim() ? record.markdown : undefined;
  const block = parseBlockState(record.block);
  return {
    summary: summary || "No Antigravity status summary returned.",
    ...(markdown !== undefined ? { markdown } : {}),
    ...(block !== undefined ? { block } : {}),
  };
}

/** Extracts typed quota text and entries from an `AgyRpc.quota` response payload. */
export function parseQuotaResponse(raw: unknown): GuiQuotaResponse {
  const record = isRecord(raw) ? raw : {};
  const text = typeof record.text === "string" ? record.text : "";
  const entries = parseQuotaEntries(record.entries);
  return { text, entries };
}

/** Normalizes optional `gui` settings from `opencode.json` plugin options. */
export function resolveGuiOptions(rawOptions: unknown): AgyGuiOptions {
  const root = isRecord(rawOptions) ? rawOptions : {};
  const rawGui = root.gui;
  if (rawGui === false) {
    return { enabled: false, commands: false, quotaPill: false };
  }
  const gui = isRecord(rawGui) ? rawGui : {};
  const enabled = gui.enabled !== false;
  const commands = enabled && gui.commands !== false;
  const quotaPill = enabled && gui.quotaPill !== false;
  return { enabled, commands, quotaPill };
}

/** Resolves the workspace directory for a mounted GUI session, preferring live `location.directory`. */
export function resolveGuiSessionDirectory(session: GuiSessionLike | undefined): string | undefined {
  const candidates = [session?.location?.directory, session?.directory];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim() !== "") {
      return candidate.trim();
    }
  }
  return undefined;
}

/**
 * Resolves the active, connected server handle for a mounted GUI session.
 * Returns `undefined` when no session is active or `server.connected !== true`,
 * gating RPC fetches, subscriptions, and refresh timers on a live connection.
 */
export function resolveGuiServerConnection(
  session: GuiSessionLike | undefined,
  servers: GuiServersRegistryLike | undefined,
  fallbackClient: OpenCodeClient,
): GuiServerConnection | undefined {
  if (!session) return undefined;
  const sessionServer = session.server;
  const rawId = typeof sessionServer?.id === "string" && sessionServer.id.trim() !== "" ? sessionServer.id.trim() : "";
  const liveServer = (rawId ? servers?.get(rawId) : undefined) ?? sessionServer;
  if (!liveServer || liveServer.connected !== true) return undefined;
  const serverId =
    typeof liveServer.id === "string" && liveServer.id.trim() !== "" ? liveServer.id.trim() : rawId || "default";
  const client = liveServer.client ?? sessionServer?.client ?? fallbackClient;
  const data = liveServer.data ?? sessionServer?.data;
  return {
    serverId,
    connected: true,
    client,
    ...(data ? { data } : {}),
  };
}

/** Equality comparator for reconnect-aware `createKeyed` server connections. */
export function isSameGuiServerConnection(
  previous: GuiServerConnection,
  next: GuiServerConnection,
): boolean {
  return (
    previous.serverId === next.serverId &&
    previous.connected === next.connected &&
    previous.client === next.client &&
    previous.data === next.data
  );
}

/** Combines multiple optional AbortSignals without leaking listeners. */
export function combineAbortSignals(...signals: ReadonlyArray<AbortSignal | undefined>): AbortSignal | undefined {
  const active = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  const alreadyAborted = active.find((signal) => signal.aborted);
  if (alreadyAborted) return alreadyAborted;
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function") {
    return AbortSignal.any(active);
  }
  return active[0];
}

/**
 * Resolves the `OpenCodeClient` and `RpcCallOptions` for a GUI RPC invocation,
 * scoping to the routed session's server and directory when available.
 */
export function resolveGuiRpcTarget(
  session: GuiSessionLike | undefined,
  fallbackClient: OpenCodeClient,
  signal?: AbortSignal,
): GuiRpcTarget {
  const client = session?.server?.client ?? fallbackClient;
  const serverId =
    typeof session?.server?.id === "string" && session.server.id.trim() !== ""
      ? session.server.id.trim()
      : "default";
  const sessionID =
    typeof session?.id === "string" && session.id.trim() !== ""
      ? session.id.trim()
      : undefined;
  const directory = resolveGuiSessionDirectory(session);
  const options: RpcCallOptions | undefined =
    directory || signal
      ? {
          ...(directory ? { location: { directory } } : {}),
          ...(signal ? { signal } : {}),
        }
      : undefined;
  return {
    client,
    serverId,
    ...(sessionID ? { sessionID } : {}),
    ...(directory ? { directory } : {}),
    ...(options ? { options } : {}),
  };
}

const KEY_SEP = "\u0000";

/**
 * Encodes a stable primitive key for `createLatest` so identical server/directory/tick
 * reads do not restart in-flight quota requests.
 */
export function buildQuotaRequestKey(
  providerID: string | undefined,
  serverId: string | undefined,
  directory: string | undefined,
  refreshTick: number,
): string | undefined {
  if (providerID !== GUI_PROVIDER_ID) return undefined;
  const server = typeof serverId === "string" && serverId.trim() !== "" ? serverId.trim() : "default";
  const dir = typeof directory === "string" ? directory.trim() : "";
  return `${server}${KEY_SEP}${dir}${KEY_SEP}${refreshTick}`;
}

/** Decodes a key produced by `buildQuotaRequestKey`. */
export function parseQuotaRequestKey(key: string): {
  readonly serverId: string;
  readonly directory?: string;
  readonly refreshTick: number;
} {
  const [serverId = "default", rawDir = "", rawTick = "0"] = key.split(KEY_SEP);
  const directory = rawDir.trim() || undefined;
  const parsedTick = Number(rawTick);
  return {
    serverId: serverId || "default",
    ...(directory ? { directory } : {}),
    refreshTick: Number.isFinite(parsedTick) ? parsedTick : 0,
  };
}

/** Picks the freshest quota snapshot matching `serverId`. */
export function selectServerQuotaEntries(
  serverId: string,
  fetched: GuiQuotaSnapshot | undefined,
  manual: GuiQuotaSnapshot | undefined,
  ...extra: ReadonlyArray<GuiQuotaSnapshot | undefined>
): readonly QuotaEntryLike[] {
  const candidates = [fetched, manual, ...extra].filter(
    (snapshot): snapshot is GuiQuotaSnapshot => snapshot !== undefined && snapshot.serverId === serverId,
  );
  if (candidates.length === 0) return [];
  candidates.sort((a, b) => b.updatedAt - a.updatedAt);
  return candidates[0].entries;
}

/** Maps a TUI/shared quota severity level to a GUI `ComposerPillTone`. */
export function quotaLevelToPillTone(level: QuotaBadgeLevel): ComposerPillTone {
  if (level === "low") return "danger";
  if (level === "warn") return "warning";
  return "success";
}

function quotaLevelToPillIcon(level: QuotaBadgeLevel): IconName {
  if (level === "low") return "circle-exclamation";
  if (level === "warn") return "warning";
  return "status";
}

/** Formats a compact capsule label from `formatQuotaBadge` output (e.g. `AGY 85% · 2h15m`). */
export function formatGuiPillLabel(badge: QuotaBadgeView): string {
  return `${badge.prefix.trim()}${badge.pctText}${badge.resetText}`;
}

/** Formats a concise detail string for the pill's Show quota menu row (e.g. `85% · 2h15m`). */
export function formatGuiQuotaRowDetail(badge: QuotaBadgeView): string {
  return `${badge.pctText.trim()}${badge.resetText}`;
}

function formatBucketDetail(entry: QuotaEntryLike, pct: number, nowMs: number): string {
  if (pct >= 100) return "100%";
  const iso = entry.resetTimeIso;
  if (typeof iso !== "string" || iso.trim() === "") return `${pct}%`;
  const resetMs = Date.parse(iso);
  if (!Number.isFinite(resetMs)) return `${pct}%`;
  const diffMin = Math.floor((resetMs - nowMs) / 60_000);
  if (diffMin <= 0) return `${pct}% · now`;
  if (diffMin >= 1440) return `${pct}% · ${Math.floor(diffMin / 1440)}d${Math.floor((diffMin % 1440) / 60)}h`;
  if (diffMin >= 60) return `${pct}% · ${Math.floor(diffMin / 60)}h${diffMin % 60}m`;
  return `${pct}% · ${diffMin}m`;
}

/**
 * Builds the `ComposerPillView` shown above the composer when an `agy-client/*` model
 * is selected, or `undefined` when another provider is active.
 *
 * Active cooldown/ToS alerts always take priority over stale cached quota on the capsule
 * and appear as a read-only alert row alongside read-only per-bucket quota rows in the menu.
 */
export function buildComposerPillView(input: GuiComposerPillInput): ComposerPillView | undefined {
  if (input.providerID !== GUI_PROVIDER_ID) return undefined;

  const nowMs = input.nowMs ?? Date.now();
  const activeBlock = resolveActiveBlockForBadge(
    { block: input.block, alert: input.alert },
    nowMs,
  );
  const sidebarAlert = formatSidebarAlert(input.alert, input.block, nowMs);
  const quotaBadge = formatQuotaBadge(input.entries, input.modelID, nowMs);

  let label: string;
  let icon: IconName;
  let tone: ComposerPillTone | undefined;
  let quotaDetail: string | undefined;

  if (activeBlock?.kind === "tos_disabled") {
    label = "AGY disabled";
    icon = "circle-exclamation";
    tone = "danger";
    quotaDetail = "disabled";
  } else if (activeBlock?.kind === "cooldown") {
    const cooldownSuffix = formatCompactCooldown(activeBlock.untilMs, nowMs);
    label = `AGY paused${cooldownSuffix}`;
    icon = "warning";
    tone = "warning";
    quotaDetail = `paused${cooldownSuffix}`;
  } else if (quotaBadge) {
    label = formatGuiPillLabel(quotaBadge);
    icon = quotaLevelToPillIcon(quotaBadge.level);
    tone = quotaLevelToPillTone(quotaBadge.level);
    quotaDetail = formatGuiQuotaRowDetail(quotaBadge);
  } else if (sidebarAlert || input.hasError) {
    label = "AGY";
    icon = "warning";
    tone = "warning";
    quotaDetail = "unavailable";
  } else if (input.loading) {
    label = "AGY …";
    icon = "status";
    tone = undefined;
    quotaDetail = "loading…";
  } else {
    label = "AGY";
    icon = "status";
    tone = undefined;
    quotaDetail = undefined;
  }

  const rows: ComposerPillRow[] = [];

  if (sidebarAlert) {
    const alertTone: ComposerPillTone = sidebarAlert.level === "low" ? "danger" : "warning";
    const alertIcon: IconName = sidebarAlert.level === "low" ? "circle-exclamation" : "warning";
    const alertDetail =
      activeBlock?.kind === "tos_disabled"
        ? "ToS"
        : activeBlock?.kind === "cooldown"
          ? `paused${formatCompactCooldown(activeBlock.untilMs, nowMs)}`
          : undefined;
    rows.push({
      id: "alert",
      label: sidebarAlert.text,
      icon: alertIcon,
      tone: alertTone,
      ...(alertDetail ? { detail: alertDetail } : {}),
    });
  }

  if (Array.isArray(input.entries)) {
    for (let i = 0; i < input.entries.length; i += 1) {
      const entry = input.entries[i];
      if (!entry || typeof entry.percentRemaining !== "number" || !Number.isFinite(entry.percentRemaining)) {
        continue;
      }
      const pct = Math.round(Math.min(100, Math.max(0, entry.percentRemaining)));
      const level: QuotaBadgeLevel = pct <= 15 ? "low" : pct <= 35 ? "warn" : "ok";
      const bucketLabel = (entry.label || entry.name || "Quota").trim() || "Quota";
      rows.push({
        id: `bucket-${i}`,
        label: bucketLabel,
        icon: quotaLevelToPillIcon(level),
        tone: quotaLevelToPillTone(level),
        detail: formatBucketDetail(entry, pct, nowMs),
      });
    }
  }

  rows.push(
    {
      id: "status",
      label: "Show status",
      icon: "info",
      run: input.actions.showStatus,
    },
    {
      id: "status-verbose",
      label: "Show verbose status",
      icon: "code-lines",
      run: input.actions.showVerboseStatus,
    },
    {
      id: "quota",
      label: "Show quota",
      icon: "speed-test",
      ...(quotaDetail ? { detail: quotaDetail } : {}),
      ...(tone ? { tone } : {}),
      run: input.actions.showQuota,
    },
    {
      id: "refresh",
      label: "Refresh ACP session",
      icon: "refresh",
      run: input.actions.refreshSession,
    },
  );

  return {
    label,
    icon,
    ...(tone ? { tone } : {}),
    title: "Antigravity",
    rows,
  };
}
