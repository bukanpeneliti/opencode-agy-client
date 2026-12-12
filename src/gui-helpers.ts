/**
 * Pure helpers behind the optional `./gui-experimental` OpenCode v2 GUI plugin entry.
 *
 * Kept free of Solid/DOM side effects so `tsc --noEmit` and `bun test` can cover
 * option parsing, RPC target resolution, and ComposerPill formatting directly.
 */

import type { OpenCodeClient, RpcCallOptions } from "@opencode/client/promise";
import type { ComposerPillRow, ComposerPillTone, ComposerPillView, IconName } from "@opencode/plugin/gui";
import {
  formatQuotaBadge,
  type QuotaBadgeLevel,
  type QuotaBadgeView,
  type QuotaEntryLike,
} from "./tui-helpers.js";

export const GUI_PROVIDER_ID = "agy-client";

export interface AgyGuiOptions {
  readonly enabled: boolean;
  readonly commands: boolean;
  readonly quotaPill: boolean;
}

export interface GuiSessionLike {
  readonly id?: string;
  readonly directory?: string;
  readonly location?: { readonly directory?: string };
  readonly server?: {
    readonly id?: string;
    readonly client?: OpenCodeClient;
  };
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
  readonly nowMs?: number;
  readonly actions: GuiComposerPillActions;
}

export interface GuiStatusResponse {
  readonly summary: string;
}

export interface GuiQuotaResponse {
  readonly text: string;
  readonly entries: readonly QuotaEntryLike[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Extracts the summary string from an `AgyRpc.status` response payload. */
export function parseStatusResponse(raw: unknown): GuiStatusResponse {
  const summary = isRecord(raw) && typeof raw.summary === "string" ? raw.summary : "";
  return { summary: summary.trim() || "No Antigravity status summary returned." };
}

/** Extracts typed quota text and entries from an `AgyRpc.quota` response payload. */
export function parseQuotaResponse(raw: unknown): GuiQuotaResponse {
  const record = isRecord(raw) ? raw : {};
  const text = typeof record.text === "string" ? record.text : "";
  const rawEntries = Array.isArray(record.entries) ? record.entries : [];
  const entries: QuotaEntryLike[] = [];
  for (const item of rawEntries) {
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
): readonly QuotaEntryLike[] {
  const candidates = [fetched, manual].filter(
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

/**
 * Builds the `ComposerPillView` shown above the composer when an `agy-client/*` model
 * is selected, or `undefined` when another provider is active.
 */
export function buildComposerPillView(input: GuiComposerPillInput): ComposerPillView | undefined {
  if (input.providerID !== GUI_PROVIDER_ID) return undefined;

  const badge = formatQuotaBadge(input.entries, input.modelID, input.nowMs);
  const tone: ComposerPillTone | undefined = badge
    ? quotaLevelToPillTone(badge.level)
    : input.hasError
      ? "warning"
      : undefined;
  const icon: IconName = badge
    ? quotaLevelToPillIcon(badge.level)
    : input.hasError
      ? "warning"
      : "status";
  const label = badge ? formatGuiPillLabel(badge) : input.loading ? "AGY …" : "AGY";
  const quotaDetail = badge
    ? formatGuiQuotaRowDetail(badge)
    : input.loading
      ? "loading…"
      : input.hasError
        ? "unavailable"
        : undefined;

  const rows: readonly ComposerPillRow[] = [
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
  ];

  return {
    label,
    icon,
    ...(tone ? { tone } : {}),
    title: "Antigravity",
    rows,
  };
}
