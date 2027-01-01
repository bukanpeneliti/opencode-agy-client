/**
 * Pure GUI helpers shared with the Rune Desktop plugin (`src/rune/`).
 */

import { type AgyAvailableMcpServer, type AgyGuiQuotaPillSetting, type AgyQuotaBridgePortInfo, type AgyQuotaBridgeTokenInfo } from "./rpc.js";
import { AGY_RPC_ID } from "./rpc-events.js";
import {
  assessQuotaRow,
  buildMcpServerRowModels,
  classifyQuotaModel,
  formatCompactCooldown,
  formatQuotaBadge,
  formatQuotaBridgePortFieldStatus,
  formatQuotaBridgeTokenFieldStatus,
  formatSidebarAlert,
  normalizeGuiQuotaPillSetting,
  normalizeQuotaEntries,
  resolveActiveBlockForBadge,
  selectLowestQuotaEntry,
  type AgyBlockState,
  type QuotaBadgeView,
  type QuotaEntryLike,
  type QuotaModelClass,
} from "./tui-helpers.js";

type ComposerPillTone = "success" | "warning" | "danger" | "accent";
export type IconName = string;
export const GUI_PROVIDER_ID = AGY_RPC_ID;

export interface GuiComposerPillInput {
  readonly providerID?: string;
  readonly modelID?: string;
  readonly quotaPillMode?: AgyGuiQuotaPillSetting;
  readonly entries: readonly QuotaEntryLike[];
  readonly loading: boolean;
  readonly hasError: boolean;
  readonly idleIcon?: IconName;
  readonly block?: AgyBlockState;
  readonly alert?: string;
  readonly updateAvailable?: boolean;
  readonly nowMs?: number;
  readonly actions: {
    readonly showStatus: () => void;
    readonly showVerboseStatus: () => void;
    readonly showQuota: () => void;
    readonly refreshSession: () => void;
    readonly checkForUpdates?: () => void;
  };
}

const formatGuiPillLabel = (badge: QuotaBadgeView): string => `${badge.prefix.trim()}${badge.pctText}${badge.resetText}`;

export type GuiComposerPillCapsuleInput = Omit<GuiComposerPillInput, "actions">;

interface ComposerPillCapsuleState {
  readonly label: string;
  readonly icon: IconName;
  readonly tone?: ComposerPillTone;
  readonly title: string;
  readonly quotaBadge?: QuotaBadgeView;
  readonly sidebarAlert?: ReturnType<typeof formatSidebarAlert>;
  readonly activeBlock?: AgyBlockState;
}

interface ComposerPillCapsuleOptions {
  readonly includeAlert?: boolean;
  readonly normalizedEntries?: ReturnType<typeof normalizeQuotaEntries>;
}

export function computeComposerPillCapsule(input: GuiComposerPillCapsuleInput, nowMs = input.nowMs ?? Date.now(), options?: ComposerPillCapsuleOptions): ComposerPillCapsuleState | undefined {
  const mode = normalizeGuiQuotaPillSetting(input.quotaPillMode);
  if (mode === "off") return undefined;
  const isAgyProvider = input.providerID === GUI_PROVIDER_ID;
  if (mode === "auto" && !isAgyProvider) return undefined;
  const alertInput = { block: input.block, alert: input.alert };
  const activeBlock = resolveActiveBlockForBadge(alertInput, nowMs);
  const sidebarAlert = options?.includeAlert === false ? undefined : formatSidebarAlert(input.alert, input.block, nowMs);
  const quotaBadge = formatQuotaBadge(input.entries, isAgyProvider ? input.modelID : undefined, nowMs, alertInput, { activeBlock, ...(options?.normalizedEntries !== undefined ? { normalizedEntries: options.normalizedEntries } : {}) });
  const idleIcon: IconName = input.idleIcon ?? "status";
  let label = input.loading ? "AGY …" : "AGY", icon: IconName = idleIcon, tone: ComposerPillTone | undefined;
  if (quotaBadge) {
    label = formatGuiPillLabel(quotaBadge);
    if (quotaBadge.isAlert) { icon = quotaBadge.level === "low" ? "circle-exclamation" : "warning"; tone = quotaBadge.level === "low" ? "danger" : "warning"; }
  } else if (sidebarAlert || input.hasError) { label = "AGY !"; icon = "warning"; tone = input.block?.kind === "tos_disabled" ? "danger" : "warning"; }
  return { label, icon, ...(tone !== undefined ? { tone } : {}), title: "Antigravity", ...(quotaBadge !== undefined ? { quotaBadge } : {}), ...(sidebarAlert !== undefined ? { sidebarAlert } : {}), ...(activeBlock !== undefined ? { activeBlock } : {}) };
}

interface ModelCatalogEntryLike {
  readonly providerId?: string;
  readonly modelId?: string;
}

interface ModelQuotaBadge {
  readonly providerId: string;
  readonly modelId: string;
  readonly label: string;
  readonly critical: boolean;
}

export function buildModelQuotaBadges(
  models: readonly ModelCatalogEntryLike[] | undefined | null,
  entries: readonly QuotaEntryLike[] | undefined | null,
  blockState?: AgyBlockState | { readonly block?: AgyBlockState; readonly alert?: string } | string,
  nowMs?: number,
  alert?: string,
): ModelQuotaBadge[] {
  if (!Array.isArray(models)) return [];
  let block: AgyBlockState | undefined, alertText: string | undefined = alert;
  if (typeof blockState === "string") alertText = blockState;
  else if (blockState && typeof blockState === "object") {
    if ("kind" in blockState) block = blockState as AgyBlockState;
    else { block = blockState.block; if (typeof blockState.alert === "string") alertText = blockState.alert; }
  }
  const safeEntries: readonly QuotaEntryLike[] = Array.isArray(entries) ? entries : [], normalizedEntries = normalizeQuotaEntries(safeEntries);
  const effectiveNowMs = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
  const active = resolveActiveBlockForBadge({ block, alert: alertText }, effectiveNowMs);
  const classCache = new Map<QuotaModelClass, { readonly label: string; readonly critical: boolean } | undefined>();
  const badgeForClass = (classKey: QuotaModelClass): { readonly label: string; readonly critical: boolean } | undefined => {
    if (classCache.has(classKey)) return classCache.get(classKey);
    let result: { readonly label: string; readonly critical: boolean } | undefined;
    if (active) result = active.kind === "tos_disabled" ? { label: "disabled", critical: true } : { label: `paused${formatCompactCooldown(active.untilMs, effectiveNowMs)}`.trim(), critical: true };
    else {
      const lowest = selectLowestQuotaEntry(safeEntries, classKey, normalizedEntries);
      if (lowest) {
        const row = assessQuotaRow(lowest.entry, lowest.pct, effectiveNowMs);
        const label = `${lowest.pct}%${row.badgeReset}`.trim();
        if (label) result = { label, critical: row.level === "low" };
      }
    }
    classCache.set(classKey, result);
    return result;
  };
  return models.flatMap((model) => {
    if (!model || model.providerId !== GUI_PROVIDER_ID || typeof model.modelId !== "string" || model.modelId === "") return [];
    const precomputed = badgeForClass(classifyQuotaModel(model.modelId));
    return precomputed ? [{ providerId: model.providerId, modelId: model.modelId, label: precomputed.label, critical: precomputed.critical }] : [];
  });
}

export function buildMcpServerRows(availableServers: readonly AgyAvailableMcpServer[], allow: readonly string[], deny: readonly string[], scope: "codeMode" | "mcpForward", allowlistOnly = false) {
  return buildMcpServerRowModels(availableServers, allow, deny, scope, allowlistOnly).map((row) => ({
    name: row.name, enabled: row.enabled, available: row.available, eligible: row.eligible,
    description: row.available ? row.detail : "Not in OpenCode MCP settings (click to remove)",
  }));
}

export const formatQuotaBridgeTokenDescription = (tokenInfo: AgyQuotaBridgeTokenInfo): string => formatQuotaBridgeTokenFieldStatus(tokenInfo, "gui").description;
export const formatQuotaBridgePortDescription = (portInfo: AgyQuotaBridgePortInfo): string => formatQuotaBridgePortFieldStatus(portInfo, "gui").description;
