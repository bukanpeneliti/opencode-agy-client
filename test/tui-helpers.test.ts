import { describe, expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { AGY_RPC_EVENT_TYPES, AUTH_METHODS as RPC_AUTH_METHODS, type AgySettingsChangedEvent, type AgySettingsSnapshot } from "../src/rpc.js";
import { AUTH_METHODS, BLOCK_KINDS, MCP_STATUSES, MCP_TYPES, SETTINGS_ERROR_CODES, SETTINGS_SECTIONS } from "../src/rpc-events.js";
import {
  AGY_COMMAND_DESCRIPTORS,
  AGY_SETTINGS_CONTROL_ROWS,
  RUNE_SETTINGS_CONTROL_ROWS,
  QUOTA_BRIDGE_TOKEN_MIN_LENGTH,
  UPDATE_CHECK_INTERVAL_MS,
  applySettingsToTuiOptions,
  areUtilityCommandsEnabled,
  buildComposerTopBanner,
  buildMcpServerPickerItems,
  compactQuotaBadgeForWidth,
  buildSettingsMenuRows,
  classifyQuotaModel,
  createQuotaSequenceGuard,
  describeAgyControlValue,
  describeQuotaPace,
  extractBlockStateFromRpcError,
  extractSettingsErrorCode,
  filterSelectOptions,
  findAgyPluginInstall,
  formatBlockTransitionNotice,
  formatAuthMethodLabel,
  formatCompactCooldown,
  formatDurationMinutes,
  formatMcpListSummary,
  formatMcpServerDetail,
  formatQuotaBadge,
  formatQuotaBridgePortFieldStatus,
  formatQuotaBridgeTokenFieldStatus,
  formatQuotaDialogMessage,
  formatQuotaIndicatorLabel,
  extractHttpPluginErrorMessage,
  formatRpcError,
  formatSidebarAlert,
  formatQuotaSidebar,
  formatSettingsError,
  getAgyControlByRowId,
  hasAnySettingsOverride,
  hasOpencodeQuotaPlugin,
  isBlockActive,
  nextBlockAlertState,
  normalizeQuotaEntries,
  parseBlockState,
  parseQuotaUpdatedEventData,
  parseQuotaResponse,
  parseStatusResponse,
  parseSessionResetEvent,
  parseSettingsChangedEvent,
  parseSettingsSnapshot,
  quotaEntriesEqual,
  resolveActiveBlockForBadge,
  runPluginInstall,
  resolveTuiOptions,
  runAgyUpdateFlow,
  selectLowestQuotaEntry,
  shouldRunAutoUpdateCheck,
  settingsContentSignature,
  shouldShowQuotaIndicator,
  stableStringify,
  subscribeAgyRpcEvents,
  subscribePluginUpdated,
  subscribeServerReconnect,
  TOS_DISABLED_MESSAGE,
  truncateText,
  validateQuotaBridgePortInput,
  validateQuotaBridgeTokenInput,
  type AgyBlockState,
  type PluginUpdateStatus,
  type QuotaEntryLike,
  type QuotaUpdatedEventPayload,
} from "../src/tui-helpers.js";

function createEventBusStub() {
  const handlersByType = new Map<string, Set<(event?: any) => void>>();
  let unsubCount = 0;
  return {
    handlersByType,
    getUnsubCount: () => unsubCount,
    data: {
      on(type: string, handler: (event?: any) => void) {
        let set = handlersByType.get(type);
        if (!set) {
          set = new Set();
          handlersByType.set(type, set);
        }
        set.add(handler);
        return () => {
          unsubCount += 1;
          set?.delete(handler);
        };
      },
    },
  };
}

function makeQuotaEntry(label: string, pct: number, resetMs?: number, name = "gemini"): QuotaEntryLike {
  return {
    name,
    label,
    percentRemaining: pct,
    ...(resetMs !== undefined ? { resetTimeIso: new Date(resetMs).toISOString() } : {}),
  };
}

describe("subscribeServerReconnect", () => {
  test("subscribes to server.connected, triggers callback on reconnect, and cleans up idempotently", () => {
    const { data, handlersByType, getUnsubCount } = createEventBusStub();
    let reconnects = 0;
    const cleanup = subscribeServerReconnect(data, () => {
      reconnects += 1;
    });
    const registered = [...(handlersByType.get("server.connected") ?? [])];
    expect(registered).toHaveLength(1);
    registered[0]!();
    registered[0]!();
    expect(reconnects).toBe(2);
    cleanup();
    cleanup();
    expect(getUnsubCount()).toBe(1);
    expect(handlersByType.get("server.connected")?.size ?? 0).toBe(0);
    // Even if a misbehaving host invokes a cached reference after unsubscribe, it must not fire.
    registered[0]!();
    expect(reconnects).toBe(2);
  });

  test("returns a safe no-op cleanup when context.data is unavailable and tolerates a void unsubscribe", () => {
    let calls = 0;
    const cleanupUndefined = subscribeServerReconnect(undefined, () => {
      calls += 1;
    });
    const cleanupVoidUnsub = subscribeServerReconnect({ on(_type, handler) { handler(); } }, () => {
      calls += 1;
    });
    expect(calls).toBe(1);
    expect(() => cleanupUndefined()).not.toThrow();
    expect(() => cleanupVoidUnsub()).not.toThrow();
  });
});

describe("subscribePluginUpdated", () => {
  test("subscribes to plugin.updated, triggers callback, and cleans up idempotently", () => {
    const { data, handlersByType, getUnsubCount } = createEventBusStub();
    let updates = 0;
    const cleanup = subscribePluginUpdated(data, () => {
      updates += 1;
    });
    const registered = [...(handlersByType.get("plugin.updated") ?? [])];
    expect(registered).toHaveLength(1);
    registered[0]!({});
    expect(updates).toBe(1);
    cleanup();
    cleanup();
    expect(getUnsubCount()).toBe(1);
    expect(handlersByType.get("plugin.updated")?.size ?? 0).toBe(0);
    registered[0]!({});
    expect(updates).toBe(1);
  });

  test("returns a safe no-op cleanup when the event bus is unavailable", () => {
    let calls = 0;
    const cleanup = subscribePluginUpdated(undefined, () => {
      calls += 1;
    });
    expect(typeof cleanup).toBe("function");
    expect(() => cleanup()).not.toThrow();
    expect(() => cleanup()).not.toThrow();
    expect(calls).toBe(0);
  });
});

describe("structured RPC events and block state helpers", () => {
  test("parseQuotaUpdatedEventData extracts snapshots and ignores count-only legacy payloads", () => {
    expect(parseQuotaUpdatedEventData({ data: { count: 2 } })).toBeUndefined();

    const parsed = parseQuotaUpdatedEventData({
      type: AGY_RPC_EVENT_TYPES.quotaUpdated,
      data: {
        count: 1,
        text: "Gemini 5h: 80%",
        entries: [
          { name: "Gemini 5h", label: "Gemini 5h", percentRemaining: 80 },
          { name: "Bad", label: "Bad", percentRemaining: Number.NaN },
        ],
        updatedAt: 1_700_000_000_000,
      },
    });
    expect(parsed).toEqual({
      entries: [
        { name: "Gemini 5h", label: "Gemini 5h", percentRemaining: 80 },
        { name: "Bad", label: "Bad", percentRemaining: Number.NaN },
      ],
      text: "Gemini 5h: 80%",
      updatedAt: 1_700_000_000_000,
    });
  });

  test("extractBlockStateFromRpcError and formatCompactCooldown classify structured and legacy errors", () => {
    const now = 1_000_000;
    expect(formatCompactCooldown(now + 45_000, now)).toBe(" · 45s");
    expect(formatCompactCooldown(now + 120_000, now)).toBe(" · 2m");
    expect(formatCompactCooldown(now + 3_900_000, now)).toBe(" · 1h5m");
    expect(formatCompactCooldown(now - 10, now)).toBe("");

    const errorCases: Array<[unknown, AgyBlockState]> = [
      [{ type: "quota_failed", message: "Antigravity global cooldown active", data: { kind: "cooldown", untilMs: now + 60_000, message: "Antigravity global cooldown active" } }, { kind: "cooldown", untilMs: now + 60_000, message: "Antigravity global cooldown active" }],
      [{ type: "quota_failed", message: "ToS disabled", data: { kind: "tos_disabled", message: "ToS disabled" } }, { kind: "tos_disabled", message: "ToS disabled" }],
      // Legacy server fallback without structured data.kind
      [new Error("Account disabled for violation of Terms of Service"), { kind: "tos_disabled", message: "Account disabled for violation of Terms of Service" }],
      [new Error("429 cooldown active"), { kind: "cooldown", message: "429 cooldown active" }],
      [new Error("agy binary not found"), { kind: "none", message: "agy binary not found" }],
      // A structured `kind: "none"` payload must still let the message fall back to ToS/cooldown classification.
      [{ type: "quota_failed", message: "Account disabled for violation of Terms of Service", data: { kind: "none", message: "quota request failed" } }, { kind: "tos_disabled", message: "Account disabled for violation of Terms of Service" }],
      [{ type: "quota_failed", message: "Antigravity global cooldown active (55s remaining)", data: { kind: "none", message: "Antigravity global cooldown active (55s remaining)" } }, { kind: "cooldown", message: "Antigravity global cooldown active (55s remaining)" }],
      [{ type: "quota_failed", message: "agy usage timed out", data: { kind: "none", message: "agy usage timed out" } }, { kind: "none", message: "agy usage timed out" }],
    ];
    for (const [input, expected] of errorCases) expect(extractBlockStateFromRpcError(input)).toEqual(expected);
  });

  test("formatQuotaBadge gives cooldown/ToS alerts priority over stale cached quota and hides expired cooldowns", () => {
    const now = 1_000_000;
    const cached: readonly QuotaEntryLike[] = [{ name: "gemini", label: "Gemini 5h", percentRemaining: 80 }];

    const normal = formatQuotaBadge(cached, "gemini-3-pro", now);
    expect(normal?.level).toBe("ok");
    expect(normal?.isAlert).toBeUndefined();
    expect(normal?.pctText).toBe(" 80%");

    const cooldown = formatQuotaBadge(cached, "gemini-3-pro", now, {
      block: { kind: "cooldown", untilMs: now + 120_000, message: "Antigravity global cooldown active" },
      alert: "Antigravity global cooldown active",
    });
    expect(cooldown).toEqual({ prefix: "AGY", filled: "", empty: "", pctText: " paused", resetText: " · 2m", level: "warn", isAlert: true });

    const tos = formatQuotaBadge(cached, "gemini-3-pro", now, {
      block: { kind: "tos_disabled", message: "Account disabled" },
      alert: "Account disabled",
    });
    expect(tos).toEqual({ prefix: "AGY", filled: "", empty: "", pctText: " disabled", resetText: "", level: "low", isAlert: true });

    // Works even when no cached entries exist yet
    const tosEmpty = formatQuotaBadge([], "gemini-3-pro", now, {
      block: { kind: "tos_disabled", message: "Account disabled" },
    });
    expect(tosEmpty?.pctText).toBe(" disabled");
    expect(tosEmpty?.level).toBe("low");

    // Once cooldown untilMs has elapsed, falls back to cached quota (never stays stuck on paused)
    const expired = formatQuotaBadge(cached, "gemini-3-pro", now + 125_000, {
      block: { kind: "cooldown", untilMs: now + 120_000, message: "Antigravity global cooldown active" },
      alert: "Antigravity global cooldown active",
    });
    expect(expired?.level).toBe("ok");
    expect(expired?.pctText).toBe(" 80%");

    // Sidebar also hides expired structured cooldown alert
    const sidebarExpired = formatQuotaSidebar(cached, {
      block: { kind: "cooldown", untilMs: now + 120_000, message: "Antigravity global cooldown active" },
      alert: "Antigravity global cooldown active",
      nowMs: now + 125_000,
    });
    expect(sidebarExpired?.alert).toBeUndefined();
    expect(sidebarExpired?.rows).toHaveLength(1);
  });

  test("classifyQuotaModel and selectLowestQuotaEntry share model-class selection with fallback to all entries", () => {
    expect(classifyQuotaModel("claude-sonnet-4-5")).toBe("claude-gpt");
    expect(classifyQuotaModel("gpt-5-codex")).toBe("claude-gpt");
    expect(classifyQuotaModel("gemini-3-pro")).toBe("gemini");
    expect(classifyQuotaModel("antigravity-orchestrator")).toBe("gemini");
    expect(classifyQuotaModel("llama-4")).toBe("other");
    expect(classifyQuotaModel(undefined)).toBe("other");
    expect(classifyQuotaModel("gemini-claude")).toBe("claude-gpt");

    const entries: readonly QuotaEntryLike[] = [
      { name: "gemini-3-pro", label: "Gemini 3 Pro", percentRemaining: 84 },
      { name: "claude-sonnet-4-5", label: "Claude Sonnet", percentRemaining: 20 },
      { name: "gpt-5", label: "GPT 5", percentRemaining: 55 },
    ];
    expect(selectLowestQuotaEntry(entries, classifyQuotaModel("claude-sonnet-4-5"))?.entry.name).toBe("claude-sonnet-4-5");
    expect(selectLowestQuotaEntry(entries, classifyQuotaModel("gemini-3-pro"))?.entry.name).toBe("gemini-3-pro");
    expect(selectLowestQuotaEntry(entries, classifyQuotaModel("llama-4"))?.entry.name).toBe("claude-sonnet-4-5");
    expect(selectLowestQuotaEntry([], "gemini")).toBeUndefined();

    const geminiOnly: readonly QuotaEntryLike[] = [
      { name: "gemini-weekly", label: "Gemini Weekly", percentRemaining: 63 },
      { name: "gemini-5h", label: "Gemini 5h", percentRemaining: 91 },
    ];
    expect(selectLowestQuotaEntry(geminiOnly, "claude-gpt")?.entry.name).toBe("gemini-weekly");

    expect(truncateText("short")).toBe("short");
    expect(truncateText("x".repeat(160))).toHaveLength(160);
    const truncated = truncateText("x".repeat(200));
    expect(truncated).toHaveLength(160);
    expect(truncated.endsWith("…")).toBe(true);
    expect(truncateText("123456789", 5)).toBe("1234…");
  });

  test("describeQuotaPace level applies pace-aware 3-tier thresholds against 5h and Weekly windows and falls back to static thresholds", () => {
    const H = 60 * 60 * 1000;
    const D = 24 * H;
    const now = Date.UTC(2026, 0, 1);
    const level = (pct: number, entry?: QuotaEntryLike) => describeQuotaPace(pct, entry, now).level;
    expect(level(12, makeQuotaEntry("Gemini 5h", 12, now + 15 * 60 * 1000))).toBe("ok");
    expect(level(50, makeQuotaEntry("Weekly", 50, now + 5 * D))).toBe("warn");
    expect(level(40, makeQuotaEntry("Weekly", 40, now + 6 * D))).toBe("low");
    expect(level(88, makeQuotaEntry("Weekly", 88, now + 6.9 * D))).toBe("ok");
    expect(level(0, makeQuotaEntry("Gemini 5h", 0, now + H))).toBe("low");
    expect(level(80, makeQuotaEntry("Gemini 5h", 80, now - 1000))).toBe("ok");
    expect(level(80, makeQuotaEntry("Gemini 5h", 80, now))).toBe("ok");
    expect(level(15, makeQuotaEntry("Weekly", 15))).toBe("low");
    expect(level(16, makeQuotaEntry("Weekly", 16))).toBe("warn");
    expect(level(35, makeQuotaEntry("Weekly", 35))).toBe("warn");
    expect(level(36, makeQuotaEntry("Weekly", 36))).toBe("ok");
    expect(level(10, makeQuotaEntry("Gemini 2.5 Pro", 10, now + 2 * H))).toBe("low");
    expect(level(25, makeQuotaEntry("Gemini 2.5 Pro", 25, now + 2 * H))).toBe("warn");
    expect(level(50, makeQuotaEntry("Gemini 2.5 Pro", 50, now + 2 * H))).toBe("ok");
    expect(level(50, undefined)).toBe("ok");
  });

  test("describeQuotaPace reports pace-aware and static assessments with summaries and tooltips", () => {
    const H = 60 * 60 * 1000;
    const D = 24 * H;
    const now = Date.UTC(2026, 0, 1);
    expect(describeQuotaPace(90, makeQuotaEntry("Gemini 5h", 90, now + 2.5 * H), now)).toEqual({
      level: "ok", mode: "pace", expectedPct: 50, delta: 40, summary: "normal pace (enough until reset)", paceText: "enough until reset",
      tooltip: "Gemini 5h: 90% left, resets in 2h 30m (normal pace, enough until reset).",
    });
    const runway = describeQuotaPace(45, makeQuotaEntry("Gemini 5h", 45, now + 2.5 * H), now);
    expect(runway.level).toBe("ok");
    expect(runway.mode).toBe("pace");
    expect(runway.expectedPct).toBe(50);
    expect(runway.delta).toBe(-5);
    expect(runway.summary).toBe("normal pace (~2h 3m left)");
    expect(runway.paceText).toBe("~2h 3m left");
    expect(runway.tooltip).toBe("Gemini 5h: 45% left, resets in 2h 30m (normal pace, ~2h 3m left).");
    const behind = describeQuotaPace(50, makeQuotaEntry("Weekly", 50, now + 5 * D), now);
    expect(behind.level).toBe("warn");
    expect(behind.mode).toBe("pace");
    expect(behind.summary).toBe("fast pace (~2d 0h left)");
    expect(behind.paceText).toBe("fast pace (~2d 0h left)");
    expect(behind.tooltip).toBe("Weekly: 50% left, resets in 5d 0h (fast pace, ~2d 0h left).");
    const critical = describeQuotaPace(40, makeQuotaEntry("Weekly", 40, now + 6 * D), now);
    expect(critical.level).toBe("low");
    expect(critical.mode).toBe("pace");
    expect(critical.summary).toBe("very fast pace (~16h 0m left)");
    expect(critical.paceText).toBe("very fast pace (~16h 0m left)");
    expect(critical.tooltip).toBe("Weekly: 40% left, resets in 6d 0h (very fast pace, ~16h 0m left).");
    const early = describeQuotaPace(80, makeQuotaEntry("Gemini 5h", 80, now + 5 * H), now);
    expect(early.level).toBe("warn");
    expect(early.mode).toBe("pace");
    expect(early.expectedPct).toBe(100);
    expect(early.delta).toBe(-20);
    expect(early.summary).toBe("fast pace (20% used early)");
    expect(early.paceText).toBe("fast pace (20% used early)");
    expect(early.tooltip).toBe("Gemini 5h: 80% left, resets in 5h 0m (fast pace, 20% used early).");
    expect(describeQuotaPace(100, makeQuotaEntry("Gemini 5h", 100, now + 2.5 * H), now)).toEqual({
      level: "ok", mode: "pace", expectedPct: 50, delta: 50, summary: "", tooltip: "Gemini 5h: 100% left.",
    });
    expect(describeQuotaPace(0, makeQuotaEntry("Gemini 5h", 0, now + 2.5 * H), now)).toEqual({
      level: "low", mode: "pace", expectedPct: 50, delta: -50, summary: "empty", paceText: "empty", tooltip: "Gemini 5h: 0% left, resets in 2h 30m.",
    });
    expect(describeQuotaPace(80, makeQuotaEntry("Gemini 5h", 80, now - 1000), now)).toEqual({
      level: "ok", mode: "pace", expectedPct: 0, delta: 80, summary: "resetting", paceText: "resetting", tooltip: "Gemini 5h: 80% left, resetting now.",
    });
    expect(describeQuotaPace(25, makeQuotaEntry("Gemini 2.5 Pro", 25, now + 2 * H), now)).toEqual({
      level: "warn", mode: "static", summary: "low", paceText: "low", tooltip: "Gemini 2.5 Pro: 25% left (low).",
    });
    expect(describeQuotaPace(15, makeQuotaEntry("Gemini 2.5 Pro", 15), now)).toEqual({
      level: "low", mode: "static", summary: "very low", paceText: "very low", tooltip: "Gemini 2.5 Pro: 15% left (very low).",
    });
    expect(describeQuotaPace(50, undefined, now)).toEqual({ level: "ok", mode: "static", summary: "good", paceText: "good", tooltip: "Quota: 50% left (good)." });
    expect(describeQuotaPace(100, makeQuotaEntry("Gemini 2.5 Pro", 100), now)).toEqual({
      level: "ok", mode: "static", summary: "", tooltip: "Gemini 2.5 Pro: 100% left.",
    });
    expect(describeQuotaPace(0, makeQuotaEntry("Gemini 2.5 Pro", 0), now)).toEqual({
      level: "low", mode: "static", summary: "empty", paceText: "empty", tooltip: "Gemini 2.5 Pro: 0% left.",
    });
  });

  test("formatQuotaDialogMessage renders per-bucket pace summaries without the color legend", () => {
    const H = 60 * 60 * 1000;
    const now = Date.UTC(2026, 0, 1);
    const message = formatQuotaDialogMessage([
      { name: "gemini", label: "Gemini 5h", percentRemaining: 90, resetTimeIso: new Date(now + 2.5 * H).toISOString() },
      { name: "claude", label: "Claude", percentRemaining: 30 },
    ], "fallback", now);
    expect(message.split("\n")).toEqual([
      "Gemini 5h  █████████░   90%  resets in 2h 30m  ·  normal pace (enough until reset)",
      "Claude     ███░░░░░░░   30%  ·  low",
    ]);
    expect(message).not.toContain("\n\n");
    expect(message).not.toContain("Colors shift automatically");

    const edgeMessage = formatQuotaDialogMessage([
      { name: "gemini", label: "Ready 5h", percentRemaining: 100, resetTimeIso: new Date(now + 2.5 * H).toISOString() },
      { name: "gemini", label: "Empty 5h", percentRemaining: 0, resetTimeIso: new Date(now + 2.5 * H).toISOString() },
      { name: "gemini", label: "Resetting 5h", percentRemaining: 80, resetTimeIso: new Date(now - 1000).toISOString() },
    ], "fallback", now);
    expect(edgeMessage.split("\n")).toEqual([
      "Ready 5h      ██████████  100%  resets in 2h 30m",
      "Empty 5h      ░░░░░░░░░░    0%  resets in 2h 30m  ·  empty",
      "Resetting 5h  ████████░░   80%  resetting",
    ]);
  });

  test("nextBlockAlertState preserves tos_disabled latches, clears cooldowns, and reports unblock transitions", () => {
    const now = 1_700_000_000_000;
    const tos = { kind: "tos_disabled" as const, message: "Account disabled for a Terms of Service violation" };
    const reset = nextBlockAlertState({ block: tos, alert: tos.message }, { kind: "session_reset" }, now);
    expect(reset.block).toEqual(tos);
    expect(reset.alert).toBe(tos.message);
    expect(reset.wasBlocked).toBe(true);
    expect(reset.isBlocked).toBe(true);
    expect(reset.resumed).toBe(false);
    expect(reset.notice).toBeUndefined();

    const preserved = nextBlockAlertState({ block: tos, alert: tos.message }, { kind: "quota_updated" }, now);
    expect(preserved.block).toEqual(tos);
    expect(preserved.alert).toBe(tos.message);
    expect(preserved.isBlocked).toBe(true);
    expect(preserved.resumed).toBe(false);
    expect(preserved.notice).toBeUndefined();

    const cooldown = { kind: "cooldown" as const, untilMs: now + 60_000, message: "cooldown" };
    expect(nextBlockAlertState({ block: cooldown, alert: "cooldown" }, { kind: "session_reset" }, now)).toEqual(
      expect.objectContaining({ block: { kind: "none" }, alert: "", wasBlocked: true, resumed: true }),
    );
    expect(nextBlockAlertState({ block: cooldown, alert: "cooldown" }, { kind: "session_reset" }, now + 120_000)).toEqual(
      expect.objectContaining({ block: { kind: "none" }, alert: "", isBlocked: false }),
    );
    expect(nextBlockAlertState({ block: cooldown, alert: "cooldown" }, { kind: "quota_updated" }, now)).toEqual(
      expect.objectContaining({ block: { kind: "none" }, alert: "", wasBlocked: true, resumed: true }),
    );
    const clearedCooldown = nextBlockAlertState({ block: cooldown, alert: "cooldown" }, { kind: "state_changed", block: { kind: "none" } }, now);
    expect(clearedCooldown.resumed).toBe(true);
    expect(clearedCooldown.notice?.transition).toBe("unblocked");
    const cleared = nextBlockAlertState({ block: tos, alert: tos.message }, { kind: "state_changed", block: { kind: "none" } }, now);
    expect(cleared).toEqual(expect.objectContaining({
      block: { kind: "none" }, alert: "", wasBlocked: true, isBlocked: false, resumed: true,
      notice: { transition: "unblocked", title: "Antigravity resumed", message: "Antigravity requests and quota checks are active again." },
    }));
  });

  test("formatBlockTransitionNotice reports one notice per block transition and none when nothing changed", () => {
    const now = 1_700_000_000_000;
    const cooldown: AgyBlockState = { kind: "cooldown", untilMs: now + 60_000, message: "cooldown active" };
    const tos: AgyBlockState = { kind: "tos_disabled", message: "disabled for ToS" };
    const blockedCooldown = { transition: "blocked", title: "Antigravity paused", message: "Antigravity requests and quota checks are paused during cooldown." };
    const blockedTos = { transition: "blocked", title: "Antigravity paused", message: "Google disabled Antigravity on this account for a Terms of Service violation. Switch accounts with /connect or check /agy-status." };
    const unblocked = { transition: "unblocked", title: "Antigravity resumed", message: "Antigravity requests and quota checks are active again." };
    expect(formatBlockTransitionNotice(undefined, { kind: "none" }, now)).toBeUndefined();
    expect(formatBlockTransitionNotice(undefined, cooldown, now)).toEqual(blockedCooldown);
    expect(formatBlockTransitionNotice(undefined, tos, now)).toEqual(blockedTos);
    expect(formatBlockTransitionNotice(cooldown, cooldown, now)).toBeUndefined();
    expect(formatBlockTransitionNotice(tos, { kind: "cooldown", untilMs: now + 5_000 }, now)).toBeUndefined();
    expect(formatBlockTransitionNotice(cooldown, { kind: "none" }, now)).toEqual(unblocked);
    expect(formatBlockTransitionNotice(tos, undefined, now)).toEqual(unblocked);
    // An expired cooldown already counts as unblocked, so clearing it emits nothing.
    expect(formatBlockTransitionNotice(cooldown, { kind: "none" }, now + 120_000)).toBeUndefined();
  });

  test("parseSessionResetEvent normalizes payloads and subscribeAgyRpcEvents routes session_reset", () => {
    expect(parseSessionResetEvent({ data: { sessionID: "ses_1" } })).toEqual({ sessionID: "ses_1" });
    expect(parseSessionResetEvent({ sessionID: "  ses_2  ", directory: " D:\\repo " })).toEqual({
      sessionID: "ses_2",
    });
    expect(parseSessionResetEvent({ data: { sessionID: "   " } })).toEqual({});
    expect(parseSessionResetEvent(undefined)).toBeUndefined();
    expect(parseSessionResetEvent("ses_3")).toBeUndefined();

    const { data, handlersByType } = createEventBusStub();
    const resets: Array<{ sessionID?: string }> = [];
    const disposeOn = subscribeAgyRpcEvents(data, { onSessionReset: (payload) => resets.push(payload) });

    expect(handlersByType.has(AGY_RPC_EVENT_TYPES.sessionReset)).toBe(true);
    for (const handler of handlersByType.get(AGY_RPC_EVENT_TYPES.sessionReset) ?? []) {
      handler({ type: AGY_RPC_EVENT_TYPES.sessionReset, data: { sessionID: "ses_on" } });
    }
    expect(resets).toEqual([{ sessionID: "ses_on" }]);
    disposeOn();
  });

  test("subscribeAgyRpcEvents routes quota_updated and state_changed over shared data.on", () => {
    const { data: dataOn, handlersByType, getUnsubCount } = createEventBusStub();

    const quotaUpdates: QuotaUpdatedEventPayload[] = [];
    const stateUpdates: AgyBlockState[] = [];
    const disposeOn = subscribeAgyRpcEvents(dataOn, {
      onQuotaUpdated: (p) => quotaUpdates.push(p),
      onStateChanged: (s) => stateUpdates.push(s),
    });

    expect(handlersByType.has(AGY_RPC_EVENT_TYPES.quotaUpdated)).toBe(true);
    expect(handlersByType.has(AGY_RPC_EVENT_TYPES.stateChanged)).toBe(true);

    for (const h of handlersByType.get(AGY_RPC_EVENT_TYPES.quotaUpdated) ?? []) {
      h({
        type: AGY_RPC_EVENT_TYPES.quotaUpdated,
        data: {
          count: 1,
          text: "Gemini 5h: 75%",
          entries: [{ name: "Gemini 5h", label: "Gemini 5h", percentRemaining: 75 }],
          updatedAt: 42,
        },
      });
    }
    for (const h of handlersByType.get(AGY_RPC_EVENT_TYPES.stateChanged) ?? []) {
      h({
        type: AGY_RPC_EVENT_TYPES.stateChanged,
        data: { kind: "cooldown", untilMs: 99_000, message: "cooldown" },
      });
    }

    expect(quotaUpdates).toHaveLength(1);
    expect(quotaUpdates[0]!.entries[0]!.percentRemaining).toBe(75);
    expect(stateUpdates).toEqual([{ kind: "cooldown", untilMs: 99_000, message: "cooldown" }]);

    disposeOn();
    disposeOn();
    expect(getUnsubCount()).toBe(2);
  });

  test("subscribeAgyRpcEvents unwinds earlier listeners when a later data.on throws", () => {
    const bound: string[] = [];
    const disposed: string[] = [];
    const data = {
      on(type: string) {
        bound.push(type);
        if (type === AGY_RPC_EVENT_TYPES.settingsChanged) throw new Error("bind failed");
        return () => {
          disposed.push(type);
          if (type === AGY_RPC_EVENT_TYPES.quotaUpdated) throw new Error("cleanup failed");
        };
      },
    };

    expect(() =>
      subscribeAgyRpcEvents(data, {
        onQuotaUpdated: () => {},
        onStateChanged: () => {},
        onSessionReset: () => {},
        onSettingsChanged: () => {},
      }),
    ).toThrow("bind failed");
    expect(bound).toEqual([
      AGY_RPC_EVENT_TYPES.quotaUpdated,
      AGY_RPC_EVENT_TYPES.stateChanged,
      AGY_RPC_EVENT_TYPES.sessionReset,
      AGY_RPC_EVENT_TYPES.settingsChanged,
    ]);
    expect(disposed).toEqual([
      AGY_RPC_EVENT_TYPES.quotaUpdated,
      AGY_RPC_EVENT_TYPES.stateChanged,
      AGY_RPC_EVENT_TYPES.sessionReset,
    ]);
  });
});

describe("plugin update helpers", () => {
  test("hasOpencodeQuotaPlugin reads typed plugin ids, package targets, and failed state", () => {
    const cases: Array<[unknown, boolean]> = [
      [{ data: [{ id: "opencode-quota", source: { type: "builtin" }, features: {}, state: { status: "active" } }] }, true],
      [[{ id: "other", source: { type: "package", target: "opencode-quota@1.0.0" }, features: {}, state: { status: "active" } }], true],
      [{ data: [{ id: "opencode-quota", source: { type: "package", target: "opencode-quota@1.0.0" }, features: {}, state: { status: "failed", error: "boom" } }] }, false],
      // `enabled` is not a PluginInfo field; the source is authoritative.
      [[{ id: "other", source: { type: "package", target: "opencode-quota@1.0.0" }, enabled: false, features: {}, state: { status: "active" } }], true],
      [[{ id: "x", name: "opencode-quota", package: "opencode-quota" }], false],
    ];
    for (const [input, expected] of cases) expect(hasOpencodeQuotaPlugin(input)).toBe(expected);
  });

  test("findAgyPluginInstall detects package, local, other, and missing entries across { data } or arrays", () => {
    const cases: Array<[unknown, ReturnType<typeof findAgyPluginInstall>]> = [
      [{ data: [{ id: "other", source: { type: "package", target: "other@1.0.0" } }, { id: "opencode-agy-client", source: { type: "package", target: "opencode-agy-client@latest", version: "0.7.1", outdated: true, updating: false } }] }, { kind: "package", target: "opencode-agy-client@latest", version: "0.7.1", outdated: true, updating: false }],
      [[{ source: { type: "package", target: "opencode-agy-client" } }], { kind: "package", target: "opencode-agy-client", outdated: false, updating: false }],
      [{ data: [{ id: "opencode-agy-client", source: { type: "local", path: "D:\\work\\opencode-agy-client" } }] }, { kind: "local", path: "D:\\work\\opencode-agy-client" }],
      [[{ source: { type: "local", path: "/tmp/opencode-agy-client/" } }], { kind: "local", path: "/tmp/opencode-agy-client/" }],
      [{ data: [{ id: "opencode-agy-client", source: { type: "builtin" } }] }, { kind: "other", sourceType: "builtin" }],
      [{ data: [] }, { kind: "not_found" }],
      [undefined, { kind: "not_found" }],
      // Removed pre-type name/package fallbacks no longer match.
      [[{ id: "x", name: "opencode-agy-client", package: "opencode-agy-client" }], { kind: "not_found" }],
    ];
    for (const [input, expected] of cases) expect(findAgyPluginInstall(input)).toEqual(expected);
  });

  test("shouldRunAutoUpdateCheck respects toggle and 24-hour interval", () => {
    const now = 1_700_000_000_000;
    expect(shouldRunAutoUpdateCheck(undefined, now)).toBe(true);
    expect(shouldRunAutoUpdateCheck({ autoCheck: true, lastCheckedAt: 0 }, now)).toBe(true);
    expect(shouldRunAutoUpdateCheck({ autoCheck: false, lastCheckedAt: 0 }, now)).toBe(false);
    expect(shouldRunAutoUpdateCheck({ autoCheck: true, lastCheckedAt: now - UPDATE_CHECK_INTERVAL_MS + 1 }, now)).toBe(false);
    expect(shouldRunAutoUpdateCheck({ autoCheck: true, lastCheckedAt: now - UPDATE_CHECK_INTERVAL_MS }, now)).toBe(true);
  });

});

function makeSettingsSnapshot(overrides?: Partial<AgySettingsSnapshot>): AgySettingsSnapshot {
  return {
    effective: {
      tui: { quotaIndicator: "auto", sidebar: true, commands: true },
      gui: { quotaPill: "auto", commands: true },
      updates: { autoCheck: true },
      codeMode: { enabled: true, mcpAllow: ["docs"], mcpDeny: [], mcpAllowlistOnly: false },
      skills: true,
      worktrees: true,
      quotaBridge: { enabled: true, port: 0 },
      authMethod: "",
      mcpForward: { enabled: false, allow: [], deny: [] },
    },
    overrides: {},
    quotaBridgeToken: {
      configured: false,
      source: "none",
      readOnly: false,
    },
    quotaBridgePort: {
      port: 0,
      source: "default",
      readOnly: false,
    },
    availableMcpServers: [
      {
        name: "docs",
        type: "local",
        status: "connected",
        codeModeEligible: true,
        forwardEligible: true,
      },
      {
        name: "remote-api",
        type: "remote",
        status: "connected",
        codeModeEligible: false,
        forwardEligible: true,
      },
    ],
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("shared command descriptors", () => {
  test("keep the six palette ids, titles, and sections", () => {
    expect(AGY_COMMAND_DESCRIPTORS.map((descriptor) => descriptor.id)).toEqual([
      "status",
      "status.verbose",
      "quota",
      "refresh",
      "update.check",
      "update.auto",
    ]);
    expect(AGY_COMMAND_DESCRIPTORS.map((descriptor) => descriptor.section)).toEqual([
      "session",
      "session",
      "model",
      "session",
      "general",
      "general",
    ]);
    expect(AGY_COMMAND_DESCRIPTORS.every((descriptor) => descriptor.group === "Antigravity")).toBe(true);
    expect(AGY_COMMAND_DESCRIPTORS.map((descriptor) => descriptor.title)).toEqual([
      "Antigravity: Show status",
      "Antigravity: Show verbose status",
      "Antigravity: Show quota",
      "Antigravity: Refresh session",
      "Antigravity: Check for updates",
      "Antigravity: Toggle automatic update checks",
    ]);
  });
});

describe("TUI settings helpers", () => {
  test("reachability keeps Antigravity: Settings available unless tui.enabled is false", () => {
    expect({ enabled: true }.enabled).toBe(true);
    expect(resolveTuiOptions({ tui: { enabled: false, commands: true } }).enabled).toBe(false);
    expect(resolveTuiOptions({ tui: { enabled: true, commands: false } }).enabled).toBe(true);

    expect(areUtilityCommandsEnabled({ enabled: true, commands: true })).toBe(true);
    expect(areUtilityCommandsEnabled({ enabled: true, commands: false })).toBe(false);
    expect(areUtilityCommandsEnabled({ enabled: false, commands: true })).toBe(false);

    const updated = applySettingsToTuiOptions(
      { enabled: true, commands: true, quotaIndicator: "auto", sidebar: true },
      { commands: false, quotaIndicator: false, sidebar: false },
    );
    expect(updated).toEqual({
      enabled: true,
      commands: false,
      quotaIndicator: false,
      sidebar: false,
    });
    expect(updated.enabled).toBe(true);
    expect(areUtilityCommandsEnabled(updated)).toBe(false);

    // Base disabled TUI stays disabled even if settings_changed arrives
    expect(
      applySettingsToTuiOptions(
        { enabled: false, commands: false, quotaIndicator: false, sidebar: false },
        { commands: true, quotaIndicator: true, sidebar: true },
      ),
    ).toEqual({
      enabled: false,
      commands: false,
      quotaIndicator: false,
      sidebar: false,
    });
  });

  test("applySettingsToTuiOptions returns the current object reference when no output field changes", () => {
    const enabledCur = { enabled: true, commands: true, quotaIndicator: "auto" as const, sidebar: true };
    expect(applySettingsToTuiOptions(enabledCur, { commands: true, quotaIndicator: "auto", sidebar: true })).toBe(enabledCur);

    const disabledCur = { enabled: false, commands: false, quotaIndicator: false as const, sidebar: false };
    expect(applySettingsToTuiOptions(disabledCur, { commands: true, quotaIndicator: true, sidebar: true })).toBe(disabledCur);

    const changed = applySettingsToTuiOptions(enabledCur, { commands: true, quotaIndicator: "auto", sidebar: false });
    expect(changed).not.toBe(enabledCur);
    expect(changed).toEqual({ enabled: true, commands: true, quotaIndicator: "auto", sidebar: false });
  });

  test("formats quotaIndicator and authMethod labels", () => {
    expect(formatQuotaIndicatorLabel("auto")).toBe("Auto");
    expect(formatQuotaIndicatorLabel(true)).toBe("Always");
    expect(formatQuotaIndicatorLabel(false)).toBe("Off");
    expect(formatAuthMethodLabel("")).toBe("Automatic");
    expect(formatAuthMethodLabel("oauth-personal")).toBe("Google login (personal, Work, or Enterprise)");
  });

  test("Code Mode MCP summary and picker honor allowlist mode with an empty list", () => {
    const base = makeSettingsSnapshot();
    const row = (codeMode: Partial<AgySettingsSnapshot["effective"]["codeMode"]>, patch: Partial<AgySettingsSnapshot> = {}) =>
      buildSettingsMenuRows({ ...base, ...patch, effective: { ...base.effective, codeMode: { enabled: true, mcpAllow: [], mcpDeny: [], mcpAllowlistOnly: false, ...codeMode } } })
        .find((item) => item.kind === "row" && item.id === "codeMode.mcpServers") as { value: string; overridden?: boolean };
    expect(row({}).value).toStartWith("All connected");
    expect(row({ mcpAllowlistOnly: true }).value).toStartWith("None");
    expect(row({}, { availableMcpServers: [] }).value).toStartWith("All connected");
    expect(row({ mcpAllowlistOnly: true, mcpDeny: ["docs"] }, { availableMcpServers: [] }).value).toStartWith("None");
    expect(row({}, { overrides: {} }).overridden).toBe(false);
    expect(row({}, { overrides: { codeMode: { mcpAllowlistOnly: false } } }).overridden).toBe(true);
    const docs = buildMcpServerPickerItems(base.availableMcpServers, [], [], "codeMode", true).find((item) => item.name === "docs");
    expect(docs?.enabled).toBe(false);
    expect(docs?.detail).toContain("not included in your custom server list");
  });

  test("MCP server picker includes discovered servers, eligibility notes, and stale configured entries", () => {
    const snap = makeSettingsSnapshot();
    const codeModeItems = buildMcpServerPickerItems(snap.availableMcpServers, ["docs", "legacy-mcp"], [], "codeMode");
    expect(codeModeItems).toEqual([
      {
        name: "docs",
        enabled: true,
        selected: true,
        stale: false,
        eligible: true,
        type: "local",
        status: "connected",
        detail: "local · connected",
      },
      {
        name: "remote-api",
        enabled: false,
        selected: false,
        stale: false,
        eligible: false,
        type: "remote",
        status: "connected",
        detail: "remote · connected · cannot run in Code Mode",
      },
      {
        name: "legacy-mcp",
        enabled: false,
        selected: false,
        stale: true,
        eligible: false,
        type: "unknown",
        status: "unknown",
        detail: "not in OpenCode MCP settings (select to remove)",
      },
    ]);

    const forwardItems = buildMcpServerPickerItems(snap.availableMcpServers, ["remote-api"], [], "mcpForward");
    expect(forwardItems[1]!.eligible).toBe(true);
    expect(forwardItems[1]!.enabled).toBe(true);
    expect(forwardItems[1]!.selected).toBe(true);
    expect(forwardItems[1]!.detail).toBe("remote · connected");

    // Normal Code Mode enables eligible servers implicitly; deny wins over allow.
    const normalItems = buildMcpServerPickerItems(snap.availableMcpServers, [], [], "codeMode");
    expect(normalItems.find((item) => item.name === "docs")?.enabled).toBe(true);
    expect(buildMcpServerPickerItems(snap.availableMcpServers, ["docs"], ["docs"], "codeMode").find((item) => item.name === "docs")?.enabled).toBe(false);
    expect(buildMcpServerPickerItems(snap.availableMcpServers, [], [], "mcpForward").find((item) => item.name === "docs")?.enabled).toBe(false);

    expect(formatMcpListSummary([])).toBe("None");
    expect(formatMcpListSummary(["docs"])).toBe("docs");
    expect(formatMcpListSummary(["docs", "github"])).toBe("docs, github");
    expect(formatMcpListSummary(["docs", "github", "linear"])).toBe("3 selected (docs, github, …)");
  });

  test("formats masked quotaBridgeToken states, enforces readOnly env lock, and validates token input", () => {
    const envLocked = formatQuotaBridgeTokenFieldStatus({
      configured: true,
      source: "env",
      readOnly: true,
      masked: "••••••••9999",
    }, "tui");
    expect(envLocked.canEdit).toBe(false);
    expect(envLocked.canClear).toBe(false);
    expect(envLocked.valueText).toBe("••••••••9999 (read-only)");
    expect(envLocked.description).toContain("OPENCODE_AGY_QUOTA_BRIDGE_TOKEN");

    const stored = formatQuotaBridgeTokenFieldStatus({
      configured: true,
      source: "storage",
      readOnly: false,
      masked: "••••••••abcd",
    }, "tui");
    expect(stored.canEdit).toBe(true);
    expect(stored.canClear).toBe(true);
    expect(stored.valueText).toBe("••••••••abcd (saved)");

    const none = formatQuotaBridgeTokenFieldStatus({
      configured: false,
      source: "none",
      readOnly: false,
    }, "tui");
    expect(none.canEdit).toBe(true);
    expect(none.canClear).toBe(false);
    expect(none.valueText).toBe("Temporary");

    const autoPort = formatQuotaBridgePortFieldStatus({ port: 0, source: "default", readOnly: false }, "tui");
    expect(autoPort.canEdit).toBe(true);
    expect(autoPort.valueText).toBe("Automatic");
    expect(autoPort.description).toContain("automatic localhost port");

    const storedPort = formatQuotaBridgePortFieldStatus({ port: 47921, source: "storage", readOnly: false }, "tui");
    expect(storedPort.canEdit).toBe(true);
    expect(storedPort.valueText).toBe("47921 (saved)");
    expect(storedPort.description).toContain("Using a saved port");

    const envPort = formatQuotaBridgePortFieldStatus({ port: 47922, source: "env", readOnly: true }, "tui");
    expect(envPort.canEdit).toBe(false);
    expect(envPort.valueText).toBe("47922 (read-only)");
    expect(envPort.description).toContain("OPENCODE_AGY_QUOTA_BRIDGE_PORT");

    expect(validateQuotaBridgePortInput("")).toEqual({ ok: true, port: null });
    expect(validateQuotaBridgePortInput("0")).toEqual({ ok: true, port: null });
    expect(validateQuotaBridgePortInput(" 47921 ")).toEqual({ ok: true, port: 47921 });
    expect(validateQuotaBridgePortInput("65535")).toEqual({ ok: true, port: 65535 });
    for (const invalidPort of ["65536", "-1", "1.5", "not-a-port"]) {
      expect(validateQuotaBridgePortInput(invalidPort).ok).toBe(false);
    }
    for (const nonDecimalPort of ["0x10", "1e3", "+80"]) {
      expect(validateQuotaBridgePortInput(nonDecimalPort)).toEqual({
        ok: false,
        message: "Enter a whole number from 1 to 65535, or leave empty (or 0) for automatic.",
      });
    }

    expect(validateQuotaBridgeTokenInput("short")).toEqual({
      ok: false,
      message: `Quota bridge token must be at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters.`,
    });
    const validSecret = "a".repeat(QUOTA_BRIDGE_TOKEN_MIN_LENGTH);
    expect(validateQuotaBridgeTokenInput(validSecret)).toEqual({
      ok: true,
      token: validSecret,
    });
    expect(validateQuotaBridgeTokenInput(`  ${validSecret}  `)).toEqual({
      ok: false,
      message: "Remove spaces or whitespace at the start or end of the token.",
    });
    expect(validateQuotaBridgeTokenInput(" ".repeat(QUOTA_BRIDGE_TOKEN_MIN_LENGTH))).toEqual({
      ok: false,
      message: "Remove spaces or whitespace at the start or end of the token.",
    });

    expect(
      extractSettingsErrorCode({
        data: { code: "token_env_locked", message: "Locked by env" },
      }),
    ).toBe("token_env_locked");
    expect(
      formatSettingsError({
        data: { code: "token_env_locked", message: "Token is locked" },
      }),
    ).toContain("OPENCODE_AGY_QUOTA_BRIDGE_TOKEN");
    expect(
      formatSettingsError({
        data: { code: "invalid_token", message: "Token must be at least 32 characters" },
      }),
    ).toBe("Token must be at least 32 characters");
  });

  test("formatSettingsError falls back safely for invalid_input and storage_failed without a message", () => {
    expect(formatSettingsError({ data: { code: "invalid_input" } })).toBe("Invalid setting value. Check the field format and try again.");
    expect(formatSettingsError({ data: { code: "storage_failed" } })).toBe("Could not save Antigravity settings. Check that the OpenCode server is running and try again.");
  });

  test("parseSettingsSnapshot defaults mcpForward.enabled to the built-in default when the section is absent", () => {
    const base = makeSettingsSnapshot();
    const { mcpForward: _mcpForward, ...effectiveWithoutForward } = base.effective;
    const raw = { ...base, effective: effectiveWithoutForward, availableMcpServers: [], updatedAt: 1 };
    expect(parseSettingsSnapshot(raw)?.effective.mcpForward.enabled).toBe(true);
    expect(parseSettingsSnapshot({ ...raw, effective: { ...raw.effective, mcpForward: { enabled: false } } })?.effective.mcpForward.enabled).toBe(false);
  });

  test("parseSettingsSnapshot filters non-string array elements, falls back on invalid enums, and validates MCP server entries", () => {
    const parsed = parseSettingsSnapshot({
      effective: {
        tui: { quotaIndicator: "invalid", sidebar: true, commands: true },
        gui: { quotaPill: "auto", commands: true },
        updates: { autoCheck: true },
        codeMode: { enabled: true, mcpAllow: ["docs", 7, null, "api"], mcpDeny: [false, "blocked"] },
        skills: true,
        worktrees: true,
        quotaBridge: { enabled: true, port: 0 },
        authMethod: "not-a-method",
        mcpForward: { enabled: true, allow: ["x", 1, "y"], deny: [{}, "z"] },
      },
      overrides: {},
      quotaBridgeToken: { configured: false, source: "bogus", readOnly: false },
      quotaBridgePort: { port: 0, source: "bogus", readOnly: false },
      availableMcpServers: [
        { name: "docs", type: "local", status: "connected", codeModeEligible: true, forwardEligible: true },
        { name: "   ", type: "local", status: "connected", codeModeEligible: true, forwardEligible: true },
        { name: "bad-type", type: "bogus", status: "connected", codeModeEligible: true, forwardEligible: true },
        { name: "bad-status", type: "local", status: "bogus", codeModeEligible: true, forwardEligible: true },
        { name: "bad-flag", type: "local", status: "connected", codeModeEligible: "yes", forwardEligible: true },
        { name: "missing-flags", type: "remote", status: "needs_auth" },
        { name: "missing-forward", type: "remote", status: "needs_auth", codeModeEligible: true },
        { name: "bad-forward", type: "remote", status: "needs_auth", codeModeEligible: true, forwardEligible: 0 },
      ],
      updatedAt: 123,
    });

    expect(parsed?.effective.tui.quotaIndicator).toBe("auto");
    expect(parsed?.effective.authMethod).toBe("");
    expect(parsed?.effective.codeMode.mcpAllow).toEqual(["docs", "api"]);
    expect(parsed?.effective.codeMode.mcpDeny).toEqual(["blocked"]);
    expect(parsed?.effective.mcpForward.allow).toEqual(["x", "y"]);
    expect(parsed?.effective.mcpForward.deny).toEqual(["z"]);
    expect(parsed?.quotaBridgeToken.source).toBe("none");
    expect(parsed?.quotaBridgePort.source).toBe("default");
    expect(parsed?.availableMcpServers).toEqual([
      { name: "docs", type: "local", status: "connected", codeModeEligible: true, forwardEligible: true },
    ]);

    const strictBase = { type: "local", status: "connected" };
    const badValues: unknown[] = [undefined, null, 0, 1, "true", "false", "", {}];
    const strictServers: unknown[] = [];
    for (const v of badValues) {
      strictServers.push({ ...strictBase, name: "cm-" + String(v), codeModeEligible: v, forwardEligible: true });
      strictServers.push({ ...strictBase, name: "fw-" + String(v), codeModeEligible: true, forwardEligible: v });
    }
    strictServers.push(
      { ...strictBase, name: "ff", codeModeEligible: false, forwardEligible: false },
      { ...strictBase, name: "tf", codeModeEligible: true, forwardEligible: false, disabled: false, codemode: true },
    );
    const strictParsed = parseSettingsSnapshot({ ...parsed, availableMcpServers: strictServers });
    expect(strictParsed?.availableMcpServers).toEqual([
      { name: "ff", type: "local", status: "connected", codeModeEligible: false, forwardEligible: false },
      { name: "tf", type: "local", status: "connected", codeModeEligible: true, forwardEligible: false, disabled: false, codemode: true },
    ]);
  });

  test("parseSettingsChangedEvent, parseSettingsSnapshot, and subscribeAgyRpcEvents route live settings_changed updates", () => {
    const baseSnap = makeSettingsSnapshot({
      effective: {
        ...makeSettingsSnapshot().effective,
        tui: { quotaIndicator: false, sidebar: false, commands: false },
        updates: { autoCheck: false },
      },
    });
    const payload: AgySettingsChangedEvent = {
      ...baseSnap,
      requiresRefresh: true,
      changedKeys: ["tui.sidebar", "codeMode.enabled"],
    };

    expect(parseSettingsSnapshot({ invalid: true })).toBeUndefined();
    expect(parseSettingsChangedEvent({ invalid: true })).toBeUndefined();
    const parsed = parseSettingsChangedEvent({
      type: AGY_RPC_EVENT_TYPES.settingsChanged,
      data: payload,
    });
    expect(parsed).toEqual(payload);
    expect(parsed?.quotaBridgePort).toEqual({ port: 0, source: "default", readOnly: false });
    expect(parsed?.legacyOptionsNotice).toBeUndefined();

    const parsedWithNotice = parseSettingsSnapshot({
      ...baseSnap,
      quotaBridgePort: { port: 47921, source: "storage", readOnly: false },
      legacyOptionsNotice: "  Plugin options in opencode.json(c) are no longer read.  ",
    });
    expect(parsedWithNotice?.quotaBridgePort).toEqual({ port: 47921, source: "storage", readOnly: false });
    expect(parsedWithNotice?.legacyOptionsNotice).toBe("Plugin options in opencode.json(c) are no longer read.");

    // Lenient quotaBridgeToken default when omitted from older server payloads
    const withoutToken = parseSettingsSnapshot({
      effective: baseSnap.effective,
      overrides: {},
      availableMcpServers: [],
      updatedAt: baseSnap.updatedAt,
    });
    expect(withoutToken?.quotaBridgeToken).toEqual({
      configured: false,
      source: "none",
      readOnly: false,
    });
    expect(withoutToken?.quotaBridgePort).toEqual({ port: 0, source: "default", readOnly: false });
    expect(withoutToken?.legacyOptionsNotice).toBeUndefined();

    // Subscribe via data.on
    const { data, handlersByType } = createEventBusStub();
    const receivedOn: AgySettingsChangedEvent[] = [];
    const disposeOn = subscribeAgyRpcEvents(data, { onSettingsChanged: (event) => receivedOn.push(event) });

    expect(handlersByType.has(AGY_RPC_EVENT_TYPES.settingsChanged)).toBe(true);
    for (const h of handlersByType.get(AGY_RPC_EVENT_TYPES.settingsChanged) ?? []) {
      h({ type: AGY_RPC_EVENT_TYPES.settingsChanged, data: payload });
    }
    expect(receivedOn).toHaveLength(1);
    expect(receivedOn[0]!.requiresRefresh).toBe(true);
    expect(receivedOn[0]!.effective.tui.sidebar).toBe(false);
    disposeOn();
  });

  test("parseSettingsSnapshot and parseSettingsChangedEvent trim and preserve duplicateConnectionsNotice", () => {
    const baseSnap = makeSettingsSnapshot();
    const trimmed = parseSettingsSnapshot({
      ...baseSnap,
      duplicateConnectionsNotice: "  Duplicate Antigravity accounts detected; using the first.  ",
    });
    expect(trimmed?.duplicateConnectionsNotice).toBe("Duplicate Antigravity accounts detected; using the first.");

    const blank = parseSettingsSnapshot({
      ...baseSnap,
      duplicateConnectionsNotice: "   \t\n ",
    });
    expect(blank?.duplicateConnectionsNotice).toBeUndefined();
    expect("duplicateConnectionsNotice" in (blank ?? {})).toBe(false);

    const absent = parseSettingsSnapshot(baseSnap);
    expect(absent?.duplicateConnectionsNotice).toBeUndefined();
    expect("duplicateConnectionsNotice" in (absent ?? {})).toBe(false);

    const changed = parseSettingsChangedEvent({
      type: AGY_RPC_EVENT_TYPES.settingsChanged,
      data: {
        ...baseSnap,
        requiresRefresh: true,
        changedKeys: ["gui.quotaPill", "tui.sidebar"],
        duplicateConnectionsNotice: "  Duplicate accounts detected.  ",
      },
    });
    expect(changed?.duplicateConnectionsNotice).toBe("Duplicate accounts detected.");
    expect(changed?.requiresRefresh).toBe(true);
    expect(changed?.changedKeys).toEqual(["gui.quotaPill", "tui.sidebar"]);
  });

  test("buildSettingsMenuRows exposes all settings and marks overrides and read-only rows", () => {
    const snapWithoutOverride = makeSettingsSnapshot();
    expect(hasAnySettingsOverride(snapWithoutOverride.overrides)).toBe(false);
    const rows = buildSettingsMenuRows(snapWithoutOverride);
    const rowIds = rows.filter((item) => item.kind === "row").map((item) => item.id);
    expect(rowIds).toEqual([
      "tui.quotaIndicator", "tui.sidebar", "tui.commands", "gui.quotaPill", "gui.commands", "updates.autoCheck",
      "updates.checkNow", "skills", "worktrees", "authMethod", "quotaBridge.enabled", "quotaBridge.port",
      "quotaBridge.token", "codeMode.enabled", "codeMode.mcpServers", "mcpForward.enabled", "mcpForward.servers",
    ]);
    expect(rowIds).not.toContain("reset.all");
    const rowFor = (id: string, snap: AgySettingsSnapshot = snapWithoutOverride) =>
      buildSettingsMenuRows(snap).find((item) => item.kind === "row" && item.id === id);
    expect(rowFor("codeMode.mcpServers")).toMatchObject({ label: "Code Mode MCP servers" });
    expect(rowFor("mcpForward.servers")).toMatchObject({ label: "MCP forwarding servers" });
    const changedSnap = makeSettingsSnapshot({
      effective: {
        ...snapWithoutOverride.effective,
        gui: { quotaPill: "always", commands: true },
        tui: { quotaIndicator: true, sidebar: true, commands: true },
        authMethod: "gemini-api-key",
      },
    });
    // Select rows carry the dynamic description for the effective value.
    const descriptions: Array<[string, AgySettingsSnapshot, string]> = [
      ["gui.quotaPill", snapWithoutOverride, "Show the quota pill only when using an Antigravity model."],
      ["tui.quotaIndicator", snapWithoutOverride, "Show the quota badge in the footer, and hide it when opencode-quota is active."],
      ["authMethod", snapWithoutOverride, "Use your saved Antigravity sign-in automatically when no account is connected in OpenCode."],
      ["gui.quotaPill", changedSnap, "Show the quota pill for all models."],
      ["tui.quotaIndicator", changedSnap, "Show the quota badge in the footer even when opencode-quota is active."],
      ["authMethod", changedSnap, "Sign in with a Gemini API key when no account is connected in OpenCode."],
    ];
    for (const [id, snap, description] of descriptions) expect(rowFor(id, snap)).toMatchObject({ description });
    // When a stored token override exists, clear row is shown and overrides flag is true
    const snapWithTokenOverride = makeSettingsSnapshot({
      overrides: { quotaBridge: { hasTokenOverride: true } },
      quotaBridgeToken: { configured: true, source: "storage", readOnly: false, masked: "••••••••5678" },
    });
    expect(hasAnySettingsOverride(snapWithTokenOverride.overrides)).toBe(true);
    const overrideRows = buildSettingsMenuRows(snapWithTokenOverride);
    expect(overrideRows.some((item) => item.kind === "row" && item.id === "quotaBridge.token.clear")).toBe(true);
    const tokenRow = overrideRows.find((item) => item.kind === "row" && item.id === "quotaBridge.token");
    expect(tokenRow).toMatchObject({
      value: "••••••••5678 (saved)",
      overridden: true,
      description: "Using a saved token. Press Enter to replace it (32+ characters) or clear it below.",
    });
    // A stored port override renders editable and counts as an override
    const snapWithPortOverride = makeSettingsSnapshot({
      overrides: { quotaBridge: { port: 47921 } },
      quotaBridgePort: { port: 47921, source: "storage", readOnly: false },
    });
    expect(hasAnySettingsOverride(snapWithPortOverride.overrides)).toBe(true);
    const portRow = buildSettingsMenuRows(snapWithPortOverride).find((item) => item.kind === "row" && item.id === "quotaBridge.port");
    expect(portRow).toMatchObject({ value: "47921 (saved)", overridden: true });
    // An env-locked port renders read-only
    const envPortRow = buildSettingsMenuRows(makeSettingsSnapshot({ quotaBridgePort: { port: 47922, source: "env", readOnly: true } }))
      .find((item) => item.kind === "row" && item.id === "quotaBridge.port");
    expect(envPortRow).toMatchObject({ value: "47922 (read-only)" });
  });

  test("runAgyUpdateFlow dismisses updating indicator in finally and respects abort guard", async () => {
    let status: PluginUpdateStatus = "idle";
    let aborted = false;
    let dismissed = 0;
    let listedCalls = 0;
    const errors: string[] = [];
    const statuses: PluginUpdateStatus[] = [];
    const makeCtx = (overrides: { listPlugins?: () => Promise<any>; updatePlugin?: () => Promise<void>; confirmInstall?: () => Promise<boolean>; showUpdating?: () => () => void } = {}) => ({
      isAborted: () => aborted,
      getStatus: () => status,
      setStatus: (next: PluginUpdateStatus) => { status = next; statuses.push(next); },
      listPlugins: overrides.listPlugins ?? (async () => [{ id: "opencode-agy-client", source: { type: "package", target: "opencode-agy-client@latest", version: "1.0.0", outdated: false } }]),
      checkPlugin: async () => [{ id: "opencode-agy-client", source: { type: "package", target: "opencode-agy-client@latest", version: "1.0.0", outdated: true } }],
      updatePlugin: overrides.updatePlugin ?? (async () => { throw new Error("network boom"); }),
      recordLastCheckedAt: () => {},
      showInfo: () => {},
      showAutoUpdateAvailable: () => {},
      confirmInstall: overrides.confirmInstall ?? (async () => true),
      showUpdating: overrides.showUpdating ?? (() => () => { dismissed += 1; }),
      showUpdated: () => {},
      showError: (msg: string) => errors.push(msg),
    });

    await runAgyUpdateFlow(makeCtx(), { manual: true });
    expect(dismissed).toBe(1);
    expect(errors).toEqual(["network boom"]);
    expect(statuses).toEqual(["checking", "updating", "idle"]);

    // Abort guard skips work immediately
    aborted = true;
    await runAgyUpdateFlow(makeCtx({
      listPlugins: async () => { listedCalls += 1; return []; },
      updatePlugin: async () => {},
      confirmInstall: async () => false,
    }), { manual: true });
    expect(listedCalls).toBe(0);
  });
});

// --- Slice D #15: createQuotaSequenceGuard monotonic & invalidation PBT ---

const guardOpGen = gen.array(gen.constantFrom("next", "invalidate"), { minLength: 1, maxLength: 16 });

propTest(
  "createQuotaSequenceGuard only accepts the highest active sequence number and never revives older tokens",
  property(guardOpGen, (ops) => {
    const guard = createQuotaSequenceGuard();
    const issued: number[] = [];
    const retired = new Set<number>();
    let activeSeq: number | undefined;
    let prevCurrent = guard.current();
    expect(prevCurrent).toBe(0);
    expect(guard.isLatest(0)).toBe(false);
    expect(guard.isLatest(-1)).toBe(false);

    for (const op of ops) {
      if (op === "next") {
        if (activeSeq !== undefined) retired.add(activeSeq);
        const seq = guard.next();
        expect(seq).toBeGreaterThan(prevCurrent);
        expect(guard.current()).toBe(seq);
        issued.push(seq);
        activeSeq = seq;
        prevCurrent = seq;
      } else {
        if (activeSeq !== undefined) retired.add(activeSeq);
        guard.invalidate();
        expect(guard.current()).toBeGreaterThan(prevCurrent);
        activeSeq = undefined;
        prevCurrent = guard.current();
      }

      for (const token of issued) {
        expect(guard.isLatest(token)).toBe(token === activeSeq);
      }
      for (const old of retired) {
        expect(guard.isLatest(old)).toBe(false);
      }
      expect(guard.isLatest(0)).toBe(false);
      expect(guard.isLatest(-1)).toBe(false);
      expect(guard.isLatest(guard.current() + 1)).toBe(false);
    }
  })
    .example([["next", "next", "invalidate", "next"]])
    .example([["invalidate", "next", "invalidate"]]),
);

// --- Slice D #16: resolveTuiOptions and quota bar formatters PBT ---

const DEFAULT_TUI_OPTIONS = { enabled: true, commands: true, quotaIndicator: "auto", sidebar: true };
const DISABLED_TUI_OPTIONS = { enabled: false, commands: false, quotaIndicator: false, sidebar: false };

test("resolveTuiOptions normalizes raw tui options and the enabled-off cascade", () => {
  expect(resolveTuiOptions(undefined)).toEqual(DEFAULT_TUI_OPTIONS);
  expect(resolveTuiOptions({ tui: false })).toEqual(DISABLED_TUI_OPTIONS);
  expect(resolveTuiOptions({ tui: { enabled: false, commands: true, quotaIndicator: true, sidebar: true } })).toEqual(DISABLED_TUI_OPTIONS);
  expect(resolveTuiOptions({ tui: { sidebar: false } })).toEqual({ ...DEFAULT_TUI_OPTIONS, sidebar: false });
  expect(resolveTuiOptions({ tui: { quotaIndicator: "invalid" } })).toEqual(DEFAULT_TUI_OPTIONS);
});

const BASE_NOW_MS = 1_700_000_000_000;

const percentGen = gen.oneOf(
  gen.int({ min: -25, max: 125 }),
  gen.constantFrom(0, 15, 16, 35, 36, 100, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
);

const resetIsoGen = gen.oneOf(
  gen.constant(undefined),
  gen.constant(""),
  gen.constant("not-a-date"),
  gen.int({ min: -120, max: 3000 }).map((mins) => new Date(BASE_NOW_MS + mins * 60_000).toISOString()),
);

const quotaEntryGen = gen
  .tuple(
    gen.constantFrom("gemini-pro", "claude-sonnet", "gpt-oss", ""),
    gen.constantFrom("Gemini 5h", "Claude 5h", "GPT 5h", "   ", ""),
    percentGen,
    resetIsoGen,
  )
  .map(
    ([name, label, percentRemaining, resetTimeIso]): QuotaEntryLike => ({
      name,
      label,
      percentRemaining,
      ...(resetTimeIso !== undefined ? { resetTimeIso } : {}),
    }),
  );

const quotaEntriesGen = gen.array(quotaEntryGen, { minLength: 0, maxLength: 6 });
const modelIdGen = gen.constantFrom(undefined, "", "gemini-3-pro", "claude-sonnet-4", "gpt-5", "other-model");
const fallbackTextGen = gen.constantFrom("", "   ", "Quota temporarily unavailable");

propTest(
  "formatQuotaBadge, formatQuotaSidebar, and formatQuotaDialogMessage produce exact bar widths without NaN or throwing",
  property(quotaEntriesGen, modelIdGen, fallbackTextGen, (entries, modelID, fallbackText) => {
    const validCount = entries.filter((e) => typeof e.percentRemaining === "number" && Number.isFinite(e.percentRemaining)).length;
    const allFinite = entries.length > 0 && validCount === entries.length;

    const badge = formatQuotaBadge(entries, modelID, BASE_NOW_MS);
    if (validCount === 0) {
      expect(badge).toBeUndefined();
    } else if (allFinite) {
      expect(badge).toBeDefined();
    }
    if (badge !== undefined) {
      expect(badge.filled.length + badge.empty.length).toBe(5);
      expect(badge.filled).toMatch(/^█*$/);
      expect(badge.empty).toMatch(/^░*$/);
      expect(badge.pctText).toMatch(/^ \d{1,3}%$/);
      const badgePct = Number(badge.pctText.trim().slice(0, -1));
      expect(badgePct).toBeGreaterThanOrEqual(0);
      expect(badgePct).toBeLessThanOrEqual(100);
      expect(["ok", "warn", "low"]).toContain(badge.level);
      expect(`${badge.prefix}${badge.pctText}${badge.resetText}`).not.toContain("NaN");
      expect(`${badge.prefix}${badge.pctText}${badge.resetText}`).not.toContain("Infinity");
    }

    const sidebar = formatQuotaSidebar(entries, { nowMs: BASE_NOW_MS });
    if (validCount === 0) {
      expect(sidebar).toBeUndefined();
    } else {
      expect(sidebar).toBeDefined();
      expect(sidebar!.rows).toHaveLength(validCount);
      for (const row of sidebar!.rows) {
        expect(row.filled.length + row.empty.length).toBe(24);
        expect(row.filled).toMatch(/^█*$/);
        expect(row.empty).toMatch(/^░*$/);
        expect(row.pct).toBeGreaterThanOrEqual(0);
        expect(row.pct).toBeLessThanOrEqual(100);
        expect(row.pctText).toBe(`${row.pct}%`);
        expect(`${row.label}${row.pctText}${row.resetText}`).not.toContain("NaN");
        expect(`${row.label}${row.pctText}${row.resetText}`).not.toContain("Infinity");
      }
    }

    const dialog = formatQuotaDialogMessage(entries, fallbackText, BASE_NOW_MS);
    expect(dialog).not.toContain("NaN");
    expect(dialog).not.toContain("Infinity");
    if (validCount === 0) {
      expect(dialog).toBe(fallbackText.trim() || "No Antigravity quota data available. Run /agy-status to verify your sign-in.");
    } else {
      const lines = dialog.split("\n");
      expect(lines).toHaveLength(validCount);
      for (const line of lines) {
        expect(line).toMatch(/[█░]{10}/);
        expect(line).toMatch(/\d{1,3}%/);
      }
      expect(dialog).not.toContain("Colors shift automatically");
    }
  })
    .example([
      [{ name: "gemini", label: "Gemini 5h", percentRemaining: Number.NaN }],
      "gemini-3-pro",
      "",
    ])
    .example([
      [
        { name: "gemini", label: "Gemini 5h", percentRemaining: -10 },
        { name: "claude", label: "Claude 5h", percentRemaining: 150, resetTimeIso: "not-a-date" },
      ],
      "claude-sonnet-4",
      "fallback",
    ]),
);

// --- Slice D #17: parseBlockState, isBlockActive, and resolveActiveBlockForBadge PBT ---

const malformedBlockInput = gen.oneOf(
  gen.constant(undefined),
  gen.constant(null),
  gen.bool(),
  gen.int({ min: -5, max: 5 }),
  gen.constantFrom("", "cooldown", "tos_disabled"),
  gen.constant([] as unknown),
  gen.constant({} as unknown),
  gen.constantFrom({ kind: "unknown" }, { kind: 123 }, { data: { kind: "invalid" } }, { data: null }),
);

propTest(
  "parseBlockState returns undefined for malformed inputs without throwing",
  property(malformedBlockInput, (raw) => {
    expect(parseBlockState(raw)).toBeUndefined();
  })
    .example([null])
    .example([undefined])
    .example([{ kind: "unknown" }])
    .example([{ data: { kind: "invalid" } }]),
);

const blockKindGen = gen.constantFrom<"none" | "cooldown" | "tos_disabled">("none", "cooldown", "tos_disabled");
const deltaMsGen = gen.oneOf(
  gen.int({ min: -60_000, max: 60_000 }),
  gen.constantFrom(-1, 0, 1),
);
const maybeUntilGen = gen.oneOf(
  gen.constant(undefined),
  deltaMsGen.map((d) => BASE_NOW_MS + d),
  gen.constantFrom(0, -100, Number.NaN, Number.POSITIVE_INFINITY),
);
const alertTextGen = gen.constantFrom(
  undefined,
  "",
  "429 cooldown active",
  "Account disabled for Terms of Service violation",
  "generic error",
);

propTest(
  "isBlockActive and resolveActiveBlockForBadge keep tos_disabled active regardless of untilMs and expire cooldown iff untilMs <= nowMs",
  property(blockKindGen, maybeUntilGen, alertTextGen, gen.bool(), (kind, rawUntilMs, alert, wrapInData) => {
    const raw = { kind, ...(rawUntilMs !== undefined ? { untilMs: rawUntilMs } : {}), message: "line1\nline2" };
    const parsed = parseBlockState(wrapInData ? { data: raw } : raw);
    expect(parsed).toBeDefined();
    expect(parsed!.kind).toBe(kind);
    expect(parsed!.message).toBe("line1 line2");

    const numericUntil = typeof rawUntilMs === "number";
    expect(parsed!.untilMs).toBe(numericUntil ? rawUntilMs : undefined);

    const active = isBlockActive(parsed, BASE_NOW_MS);
    if (kind === "none") {
      expect(active).toBe(false);
    } else if (kind === "tos_disabled") {
      expect(active).toBe(true);
    } else {
      // cooldown: active unless a finite untilMs is at or before nowMs
      const expectedCooldownActive =
        typeof parsed!.untilMs === "number" && Number.isFinite(parsed!.untilMs)
          ? parsed!.untilMs > BASE_NOW_MS
          : true;
      expect(active).toBe(expectedCooldownActive);
    }

    const badgeBlock = resolveActiveBlockForBadge({ block: parsed, alert }, BASE_NOW_MS);
    if (kind === "tos_disabled") {
      expect(badgeBlock).toEqual({ kind: "tos_disabled" });
    } else if (kind === "cooldown") {
      if (active) {
        expect(badgeBlock).toEqual({
          kind: "cooldown",
          ...(parsed!.untilMs !== undefined ? { untilMs: parsed!.untilMs } : {}),
        });
      } else {
        // Expired explicit cooldown must NOT be re-triggered by stale alert text
        expect(badgeBlock).toBeUndefined();
      }
    } else {
      // kind === "none" falls back to alert text classification
      if (alert && /terms of service/i.test(alert)) {
        expect(badgeBlock).toEqual({ kind: "tos_disabled" });
      } else if (alert && /429|cooldown/i.test(alert)) {
        expect(badgeBlock).toEqual({ kind: "cooldown" });
      } else {
        expect(badgeBlock).toBeUndefined();
      }
    }
  })
    .example(["tos_disabled", BASE_NOW_MS - 60_000, undefined, false])
    .example(["cooldown", BASE_NOW_MS, "429 cooldown active", false])
    .example(["cooldown", BASE_NOW_MS + 1, undefined, true])
    .example(["cooldown", BASE_NOW_MS - 1, "Account disabled for Terms of Service violation", false]),
);

describe("compactQuotaBadgeForWidth", () => {
  const badge = { prefix: "AGY ", filled: "██", empty: "░░░", pctText: " 40%", resetText: " · 2h", level: "ok" as const };

  test("keeps the full badge at 64 columns and above, and for an unknown width", () => {
    expect(compactQuotaBadgeForWidth(badge, 100)).toEqual(badge);
    expect(compactQuotaBadgeForWidth(badge, 64)).toEqual(badge);
    expect(compactQuotaBadgeForWidth(badge, undefined)).toEqual(badge);
  });

  test("sheds only the reset suffix from 44 through 63 columns", () => {
    expect(compactQuotaBadgeForWidth(badge, 63)).toEqual({ ...badge, resetText: "" });
    expect(compactQuotaBadgeForWidth(badge, 44)).toEqual({ ...badge, resetText: "" });
  });

  test("sheds the prefix and reset suffix below 44 columns", () => {
    expect(compactQuotaBadgeForWidth(badge, 43)).toEqual({ ...badge, prefix: "", resetText: "" });
    expect(compactQuotaBadgeForWidth(badge, 20)).toEqual({ ...badge, prefix: "", resetText: "" });
  });
});

describe("buildComposerTopBanner", () => {
  test("returns null in the normal state", () => {
    expect(buildComposerTopBanner()).toBeNull();
    expect(buildComposerTopBanner({})).toBeNull();
    expect(buildComposerTopBanner({ blocked: false, requiresRefresh: false, updateAvailable: false })).toBeNull();
  });

  test("applies blocked, then refresh, then update priority", () => {
    expect(buildComposerTopBanner({ blocked: true, requiresRefresh: true, updateAvailable: true, alertText: "Rate limited" })).toMatchObject({ kind: "blocked" });
    expect(buildComposerTopBanner({ blocked: false, requiresRefresh: true, updateAvailable: true })).toMatchObject({ kind: "refresh" });
    expect(buildComposerTopBanner({ blocked: false, requiresRefresh: false, updateAvailable: true })).toMatchObject({ kind: "update" });
  });

  test("renders a single-line truncated blocked message", () => {
    const banner = buildComposerTopBanner({ blocked: true, alertText: `Line one\n${"x".repeat(300)}` });
    expect(banner?.kind).toBe("blocked");
    expect(banner?.text).toContain("Line one");
    expect(banner?.text).not.toContain("\n");
    expect(banner!.text.length).toBeLessThanOrEqual(160);
    expect(banner!.text).toContain("…");
    expect(banner!.text.endsWith(" Click for status.")).toBe(true);
  });
});

describe("filterSelectOptions", () => {
  const options = [
    { value: "quota", title: "Quota Bridge port", description: "Enter a localhost port", footer: "Auto (OS-assigned)", category: "Bridge & Auth" },
    { value: "updates", title: "Automatic update checks", description: "Check for npm updates every 24 hours", footer: "On", category: "Updates" },
    { value: "sidebar", title: "Sidebar quota panel", description: "Show quota groups in the sidebar", footer: "On", category: "TUI" },
    { value: "hidden", title: "Quota Bridge token", description: "Secret token row", footer: "Auto (per-session)", category: "Bridge & Auth", disabled: true },
  ];

  test("returns all enabled options for an empty or whitespace query", () => {
    expect(filterSelectOptions("", options)).toEqual(options.slice(0, 3));
    expect(filterSelectOptions("   ", options)).toEqual(options.slice(0, 3));
    expect(filterSelectOptions("", options)).not.toContain(options[3]);
  });

  test("matches case-insensitively across title, description, footer, and category", () => {
    expect(filterSelectOptions("QUOTA BRIDGE", options).map((option) => option.value)).toEqual(["quota"]);
    expect(filterSelectOptions("localhost", options).map((option) => option.value)).toEqual(["quota"]);
    expect(filterSelectOptions("OS-ASSIGNED", options).map((option) => option.value)).toEqual(["quota"]);
    expect(filterSelectOptions("bridge & auth", options).map((option) => option.value)).toEqual(["quota"]);
    expect(filterSelectOptions("Updates", options).map((option) => option.value)).toEqual(["updates"]);
    expect(filterSelectOptions("sidebar", options).map((option) => option.value)).toEqual(["sidebar"]);
    expect(filterSelectOptions("no such option", options)).toEqual([]);
  });

  test("preserves option order and extra fields", () => {
    const result = filterSelectOptions("on", options);
    expect(result.map((option) => option.value)).toEqual(["updates", "sidebar"]);
    expect(result[0]).toBe(options[1]);
  });

  test("ranks exact substring matches before fuzzy subsequence matches", () => {
    const fuzzyOptions = [
      { value: "token", title: "Quota Bridge token", description: "Secret token row", category: "Bridge & Auth" },
      { value: "exact", title: "Other setting", description: "contains qbt exactly", category: "Misc" },
      { value: "port", title: "Quota Bridge port", description: "Enter a localhost port", category: "Bridge & Auth" },
    ];
    const result = filterSelectOptions("qbt", fuzzyOptions);
    expect(result.map((option) => option.value)).toEqual(["exact", "token", "port"]);
  });

  test("fuzzy subsequence matches weight title above category and description", () => {
    const weighted = [
      { value: "desc", title: "Plain row", description: "quiet button toggle", category: "Misc" },
      { value: "cat", title: "Plain row", description: "Nothing here", category: "Quiet Button Toggle" },
      { value: "title", title: "Quiet Button Toggle", description: "Nothing here", category: "Misc" },
    ];
    expect(filterSelectOptions("qbt", weighted).map((option) => option.value)).toEqual(["title", "cat", "desc"]);
  });

  test("matches initials-style queries against MCP forwarding titles", () => {
    const fuzzyOptions = [
      { value: "quotaBridge.token", title: "Quota Bridge token", description: "Secret token row", category: "Bridge & Auth" },
      { value: "mcpForward.enabled", title: "MCP forwarding", description: "Connect allowed MCP servers", category: "MCP Servers" },
      { value: "codeMode.enabled", title: "Code Mode", description: "Read-only scripts", category: "Bridges" },
    ];
    const result = filterSelectOptions("mcpfwd", fuzzyOptions);
    expect(result[0]?.value).toBe("mcpForward.enabled");
    expect(result.map((option) => option.value)).toContain("mcpForward.enabled");
  });

  test("keeps stable order for equal fuzzy scores", () => {
    const fuzzyOptions = [
      { value: "first", title: "Quota Bridge token" },
      { value: "second", title: "Quota Bridge token" },
      { value: "third", title: "Quota Bridge token", disabled: true },
    ];
    expect(filterSelectOptions("qbt", fuzzyOptions).map((option) => option.value)).toEqual(["first", "second"]);
  });

  test("getAgyControlByRowId resolves known controls lazily and returns undefined for unknown rows", () => {
    const snap = makeSettingsSnapshot();
    const guiEffective = (quotaPill: "auto" | "always" | "off") => ({ ...snap.effective, gui: { quotaPill, commands: true } });
    expect(getAgyControlByRowId("gui.quotaPill")?.id).toBe("agy-gui-quota-pill");
    expect(getAgyControlByRowId("gui.quotaPill")?.kind).toBe("select");
    expect(getAgyControlByRowId("gui.quotaPill")?.options).toEqual([
      { value: "auto", label: "Auto", description: "Show the quota pill only when using an Antigravity model." },
      { value: "always", label: "Always", description: "Show the quota pill for all models." },
      { value: "off", label: "Off", description: "Hide the quota pill." },
    ]);
    const values: Array<["auto" | "always" | "off", string]> = [["always", "Always"], ["off", "Off"], ["auto", "Auto"]];
    for (const [quotaPill, label] of values) expect(getAgyControlByRowId("gui.quotaPill")?.formatTuiValue?.(guiEffective(quotaPill))).toBe(label);
    expect(getAgyControlByRowId("tui.quotaIndicator")?.kind).toBe("select");
    expect(getAgyControlByRowId("reset.all" as never)).toBeUndefined();
  });

  test("describeAgyControlValue returns the plain-English description for every select option", () => {
    const base = makeSettingsSnapshot().effective;
    const describe = (rowId: Parameters<typeof getAgyControlByRowId>[0], effective: typeof base) =>
      describeAgyControlValue(getAgyControlByRowId(rowId)!, effective);
    const descriptions: Array<[Parameters<typeof getAgyControlByRowId>[0], typeof base, string]> = [
      ["gui.quotaPill", { ...base, gui: { quotaPill: "auto", commands: true } }, "Show the quota pill only when using an Antigravity model."],
      ["gui.quotaPill", { ...base, gui: { quotaPill: "always", commands: true } }, "Show the quota pill for all models."],
      ["gui.quotaPill", { ...base, gui: { quotaPill: "off", commands: true } }, "Hide the quota pill."],
      ["tui.quotaIndicator", { ...base, tui: { quotaIndicator: "auto", sidebar: true, commands: true } }, "Show the quota badge in the footer, and hide it when opencode-quota is active."],
      ["tui.quotaIndicator", { ...base, tui: { quotaIndicator: true, sidebar: true, commands: true } }, "Show the quota badge in the footer even when opencode-quota is active."],
      ["tui.quotaIndicator", { ...base, tui: { quotaIndicator: false, sidebar: true, commands: true } }, "Hide the quota badge in the footer."],
      ["authMethod", { ...base, authMethod: "" }, "Use your saved Antigravity sign-in automatically when no account is connected in OpenCode."],
      ["authMethod", { ...base, authMethod: "oauth-personal" }, "Sign in with a personal, Work, or Enterprise Google account when no account is connected in OpenCode."],
      ["authMethod", { ...base, authMethod: "oauth-business" as never }, "Choose how Antigravity signs in when no account is connected in OpenCode."],
      ["authMethod", { ...base, authMethod: "gemini-api-key" }, "Sign in with a Gemini API key when no account is connected in OpenCode."],
      ["authMethod", { ...base, authMethod: "agent-platform" }, "Sign in with Google Cloud Vertex AI / Agent Platform when no account is connected in OpenCode."],
    ];
    for (const [rowId, effective, expected] of descriptions) expect(describe(rowId, effective)).toBe(expected);

    for (const rowId of ["gui.quotaPill", "tui.quotaIndicator", "authMethod"] as const) {
      const options = getAgyControlByRowId(rowId)?.options ?? [];
      expect(options.length).toBeGreaterThan(0);
      for (const option of options) {
        expect(typeof option.description).toBe("string");
        expect(option.description!.trim().length).toBeGreaterThan(0);
        expect(option.description).not.toBe(option.label);
      }
    }
    const authOptionValues = getAgyControlByRowId("authMethod")?.options?.map((option) => option.value);
    expect(authOptionValues).toEqual(["", "oauth-personal", "gemini-api-key", "agent-platform"]);
    expect(authOptionValues).not.toContain("oauth-business");
    expect(getAgyControlByRowId("authMethod")?.options?.map((option) => option.label)).toEqual([
      "Automatic",
      "Google login (personal, Work, or Enterprise)",
      "Gemini API key",
      "Vertex AI / Agent Platform",
    ]);
    expect(formatAuthMethodLabel("gemini-api-key")).toBe("Gemini API key");
  });
});

describe("TUI options and sidebar formatting", () => {
  test("resolveTuiOptions defaults sidebar to true when enabled and honors tui.sidebar: false", () => {
    expect(resolveTuiOptions(undefined)).toEqual(DEFAULT_TUI_OPTIONS);
    expect(resolveTuiOptions({ tui: false })).toEqual(DISABLED_TUI_OPTIONS);
    expect(resolveTuiOptions({ tui: { enabled: false, sidebar: true } })).toEqual(DISABLED_TUI_OPTIONS);
    expect(resolveTuiOptions({ tui: { sidebar: false } })).toEqual({ ...DEFAULT_TUI_OPTIONS, sidebar: false });
    expect(resolveTuiOptions({ tui: { quotaIndicator: false } })).toEqual({ ...DEFAULT_TUI_OPTIONS, quotaIndicator: false });
    expect(shouldShowQuotaIndicator("auto", true)).toBe(false);
    expect(shouldShowQuotaIndicator("auto", false)).toBe(true);
  });

  test("formatQuotaSidebar formats multi-bucket rows with bars, levels, and reset countdowns", () => {
    const nowMs = Date.parse("2026-12-12T10:00:00Z");
    const view = formatQuotaSidebar(
      [
        { name: "Gemini 5h", label: "Gemini 5h", percentRemaining: 100 },
        {
          name: "Gemini Weekly",
          label: "Gemini Weekly",
          percentRemaining: 35,
          resetTimeIso: "2026-12-14T12:00:00Z",
        },
        {
          name: "Claude/GPT 5h",
          label: "Claude/GPT 5h",
          percentRemaining: 15,
          resetTimeIso: "2026-12-12T13:15:00Z",
        },
        {
          name: "Past Reset",
          label: "Past Reset",
          percentRemaining: 36,
          resetTimeIso: "2026-12-12T09:59:00Z",
        },
        { name: "Invalid", label: "Invalid", percentRemaining: Number.NaN },
      ],
      { nowMs },
    );

    expect(view).toBeDefined();
    expect(view?.title).toBe("Antigravity Quota");
    expect(view?.alert).toBeUndefined();
    expect(view?.rows).toHaveLength(4);
    expect(view?.rows[0]).toMatchObject({ label: "Gemini 5h", filled: "████████████████████████", empty: "", pct: 100, pctText: "100%", resetText: "full", level: "ok" });
    expect(view?.rows[1]).toMatchObject({ label: "Gemini Weekly", filled: "████████", empty: "░░░░░░░░░░░░░░░░", pct: 35, pctText: "35%", resetText: "in 2d 2h", level: "ok" });
    expect(view?.rows[2]).toMatchObject({ label: "Claude/GPT 5h", filled: "████", empty: "░░░░░░░░░░░░░░░░░░░░", pct: 15, pctText: "15%", resetText: "in 3h 15m", level: "low" });
    expect(view?.rows[3]).toMatchObject({ label: "Past Reset", pct: 36, pctText: "36%", resetText: "resetting", level: "ok" });
  });

  test("formatQuotaSidebar returns undefined when empty and supports alert-only and combined views", () => {
    expect(formatQuotaSidebar([])).toBeUndefined();
    expect(formatQuotaSidebar([], { alert: "   \n  " })).toBeUndefined();

    const cooldownView = formatQuotaSidebar([], {
      alert: "Antigravity global cooldown active (55s remaining) after upstream API error (PERMISSION_DENIED).",
    });
    expect(cooldownView).toEqual({
      title: "Antigravity Quota",
      rows: [],
      alert: {
        level: "warn",
        text: "Antigravity global cooldown active (55s remaining) after upstream API error (PERMISSION_DENIED).",
      },
    });

    const tosView = formatQuotaSidebar(
      [{ name: "Gemini 5h", label: "Gemini 5h", percentRemaining: 82 }],
      { alert: "Antigravity is disabled in this account for violation of Terms of Service." },
    );
    expect(tosView?.rows).toHaveLength(1);
    expect(tosView?.alert).toEqual({
      level: "low",
      text: "Antigravity is disabled in this account for violation of Terms of Service.",
    });

    const longAlert = formatSidebarAlert(`line 1\n${"x".repeat(200)}`);
    expect(longAlert?.level).toBe("low");
    expect(longAlert?.text.length).toBeLessThanOrEqual(160);
    expect(longAlert?.text.endsWith("…")).toBe(true);
    expect(longAlert?.text).not.toContain("\n");
  });

  test("formatRpcError extracts Error, string, message, and nested data.message", () => {
    expect(formatRpcError(new Error("first\nsecond"))).toBe("first second");
    expect(formatRpcError({ data: { message: "quota paused" } })).toBe("quota paused");
    expect(formatRpcError({ message: "direct error" })).toBe("direct error");
    expect(formatRpcError("raw text")).toBe("raw text");
    expect(formatRpcError(null)).toBe("Antigravity request failed. Check that the OpenCode server is running and try again.");
  });
});

// --- PBT: status/quota/settings parsers and quota-bridge validators ---

const pbtScalarGen = gen.oneOf(
  gen.constant(undefined),
  gen.constant(null),
  gen.bool(),
  gen.int({ min: -5, max: 5 }),
  gen.constantFrom("", "   ", "text", "ready", "cooldown", "tos_disabled", "none", "oauth-personal"),
);

const pbtJsonLikeGen = gen.oneOf(
  pbtScalarGen,
  gen.array(pbtScalarGen, { minLength: 0, maxLength: 4 }),
  gen.record({
    summary: pbtScalarGen,
    markdown: pbtScalarGen,
    block: pbtScalarGen,
    text: pbtScalarGen,
    entries: gen.oneOf(
      gen.constant(undefined),
      gen.array(
        gen.oneOf(pbtScalarGen, gen.record({ name: pbtScalarGen, label: pbtScalarGen, percentRemaining: pbtScalarGen })),
        { minLength: 0, maxLength: 4 },
      ),
    ),
  }),
  gen.record({
    effective: gen.oneOf(
      gen.constant(undefined),
      gen.constant(null),
      gen.constant({}),
      gen.record({
        tui: pbtScalarGen,
        gui: pbtScalarGen,
        updates: pbtScalarGen,
        codeMode: pbtScalarGen,
        quotaBridge: pbtScalarGen,
        mcpForward: pbtScalarGen,
        skills: pbtScalarGen,
        worktrees: pbtScalarGen,
        authMethod: pbtScalarGen,
      }),
    ),
    quotaBridgeToken: pbtScalarGen,
    quotaBridgePort: pbtScalarGen,
    availableMcpServers: pbtScalarGen,
    updatedAt: pbtScalarGen,
    requiresRefresh: pbtScalarGen,
    changedKeys: pbtScalarGen,
    data: pbtScalarGen,
  }),
);

propTest(
  "parseStatusResponse and parseQuotaResponse never throw on arbitrary JSON-like payloads and always return valid shapes",
  property(pbtJsonLikeGen, (raw) => {
    const status = parseStatusResponse(raw);
    expect(typeof status.summary).toBe("string");
    expect(status.summary.length).toBeGreaterThan(0);
    if (status.markdown !== undefined) {
      expect(typeof status.markdown).toBe("string");
      expect(status.markdown.trim().length).toBeGreaterThan(0);
    }
    if (status.block !== undefined) {
      expect(["none", "cooldown", "tos_disabled"]).toContain(status.block.kind);
      if (status.block.message !== undefined) expect(status.block.message).not.toContain("\n");
    }
    const quota = parseQuotaResponse(raw);
    expect(typeof quota.text).toBe("string");
    expect(Array.isArray(quota.entries)).toBe(true);
    for (const entry of quota.entries) {
      expect(typeof entry.name).toBe("string");
      expect(typeof entry.label).toBe("string");
      expect(typeof entry.percentRemaining).toBe("number");
    }
  }).example([null]).example([{ summary: 42, entries: "nope" }]).example([[{ name: "x" }]]),
);

const pbtValidQuotaEntryGen = gen
  .record({
    name: gen.constantFrom("gemini-main", "claude-main", ""),
    label: gen.constantFrom("Gemini Main", "Claude Main", ""),
    percentRemaining: gen.int({ min: -20, max: 120 }),
    resetTimeIso: gen.oneOf(
      gen.constant(undefined),
      gen.int({ min: -120, max: 600 }).map((mins) => new Date(BASE_NOW_MS + mins * 60_000).toISOString()),
    ),
  })
  .map(({ name, label, percentRemaining, resetTimeIso }): QuotaEntryLike => ({
    name,
    label,
    percentRemaining,
    ...(resetTimeIso !== undefined ? { resetTimeIso } : {}),
  }));

propTest(
  "parseStatusResponse and parseQuotaResponse round-trip valid payloads cleanly",
  property(
    gen.record({
      summary: gen.constantFrom("Ready", "Quota low", "", "   ", "  padded summary  "),
      markdown: gen.oneOf(gen.constant(undefined), gen.constant("## Status\n- Ready"), gen.constant("   ")),
      block: gen.oneOf(
        gen.constant(undefined),
        gen.constant({ kind: "cooldown", untilMs: BASE_NOW_MS + 60_000, message: "Cooldown active" } as AgyBlockState),
        gen.constant({ kind: "tos_disabled", message: "Account disabled" } as AgyBlockState),
        gen.constant({ kind: "none" } as AgyBlockState),
      ),
      text: gen.constantFrom("Fallback quota text", ""),
      entries: gen.array(pbtValidQuotaEntryGen, { minLength: 0, maxLength: 4 }),
    }),
    ({ summary, markdown, block, text, entries }) => {
      const expectedSummary = typeof summary === "string" && summary.trim() ? summary.trim() : "Antigravity did not return a status summary. Run /agy-status again or check the OpenCode server.";
      const statusInput: Record<string, unknown> = { summary, ...(markdown !== undefined ? { markdown } : {}), ...(block !== undefined ? { block } : {}) };
      const expectedStatus: Record<string, unknown> = { summary: expectedSummary };
      if (typeof markdown === "string" && markdown.trim()) expectedStatus.markdown = markdown;
      if (block !== undefined) expectedStatus.block = block;
      expect(parseStatusResponse(statusInput)).toEqual(expectedStatus);
      expect(parseQuotaResponse({ text, entries })).toEqual({ text, entries });
    },
  ).example([
    {
      summary: "Ready",
      markdown: "## Status\n- Ready",
      block: { kind: "cooldown", untilMs: BASE_NOW_MS + 60_000, message: "Cooldown active" },
      text: "Fallback",
      entries: [{ name: "gemini-main", label: "Gemini Main", percentRemaining: 84 }],
    },
  ]),
);

function expectValidSettingsSnapshotShape(snap: AgySettingsSnapshot) {
  expect(typeof snap.updatedAt).toBe("number");
  expect(Number.isFinite(snap.updatedAt)).toBe(true);
  expect(["auto", true, false]).toContain(snap.effective.tui.quotaIndicator);
  expect(typeof snap.effective.tui.sidebar).toBe("boolean");
  expect(typeof snap.effective.tui.commands).toBe("boolean");
  expect(["auto", "always", "off"]).toContain(snap.effective.gui.quotaPill);
  expect(typeof snap.effective.gui.commands).toBe("boolean");
  expect(typeof snap.effective.updates.autoCheck).toBe("boolean");
  expect(typeof snap.effective.codeMode.enabled).toBe("boolean");
  for (const list of [snap.effective.codeMode.mcpAllow, snap.effective.codeMode.mcpDeny, snap.effective.mcpForward.allow, snap.effective.mcpForward.deny]) {
    expect(Array.isArray(list)).toBe(true);
    for (const item of list) expect(typeof item).toBe("string");
  }
  expect(typeof snap.effective.skills).toBe("boolean");
  expect(typeof snap.effective.worktrees).toBe("boolean");
  expect(typeof snap.effective.quotaBridge.enabled).toBe("boolean");
  expect(typeof snap.effective.quotaBridge.port).toBe("number");
  expect(["", "oauth-personal", "gemini-api-key", "agent-platform"]).toContain(snap.effective.authMethod);
  expect(typeof snap.effective.mcpForward.enabled).toBe("boolean");
  expect(typeof snap.quotaBridgeToken.configured).toBe("boolean");
  expect(["env", "storage", "none"]).toContain(snap.quotaBridgeToken.source);
  expect(typeof snap.quotaBridgeToken.readOnly).toBe("boolean");
  expect(["env", "storage", "default"]).toContain(snap.quotaBridgePort.source);
  expect(typeof snap.quotaBridgePort.port).toBe("number");
  expect(typeof snap.quotaBridgePort.readOnly).toBe("boolean");
  expect(Array.isArray(snap.availableMcpServers)).toBe(true);
  for (const server of snap.availableMcpServers) {
    expect(typeof server.name).toBe("string");
    expect(server.name.trim().length).toBeGreaterThan(0);
    expect(["local", "remote", "unknown"]).toContain(server.type);
    expect(["connected", "pending", "disabled", "failed", "needs_auth", "unknown"]).toContain(server.status);
    expect(typeof server.codeModeEligible).toBe("boolean");
    expect(typeof server.forwardEligible).toBe("boolean");
  }
}

propTest(
  "parseSettingsSnapshot and parseSettingsChangedEvent never throw on arbitrary JSON-like payloads and return undefined or a valid shape",
  property(pbtJsonLikeGen, (raw) => {
    const snap = parseSettingsSnapshot(raw);
    if (snap !== undefined) expectValidSettingsSnapshotShape(snap);
    const changed = parseSettingsChangedEvent(raw);
    if (changed !== undefined) {
      expectValidSettingsSnapshotShape(changed);
      expect(typeof changed.requiresRefresh).toBe("boolean");
      expect(Array.isArray(changed.changedKeys)).toBe(true);
    }
  }).example([null]).example([{}]).example([{ effective: {} }]).example([{ effective: 42 }]),
);

propTest(
  "parseSettingsSnapshot and parseSettingsChangedEvent round-trip valid snapshots (bare and data-wrapped)",
  property(
    gen.record({
      quotaIndicator: gen.constantFrom("auto", true, false),
      quotaPill: gen.constantFrom("auto", "always", "off"),
      authMethod: gen.constantFrom("", "oauth-personal", "gemini-api-key", "agent-platform"),
      tokenSource: gen.constantFrom("none", "storage", "env"),
      portSource: gen.constantFrom("default", "storage", "env"),
      port: gen.int({ min: 0, max: 65_535 }),
      updatedAt: gen.int({ min: 0, max: 2_000_000_000_000 }),
      includeServers: gen.bool(),
      wrapData: gen.bool(),
    }),
    (c) => {
      const base = makeSettingsSnapshot();
      const payload: AgySettingsSnapshot = {
        ...base,
        effective: {
          ...base.effective,
          tui: { quotaIndicator: c.quotaIndicator, sidebar: true, commands: true },
          gui: { quotaPill: c.quotaPill, commands: true },
          quotaBridge: { enabled: true, port: c.port },
          authMethod: c.authMethod,
        },
        quotaBridgeToken: { configured: c.tokenSource !== "none", source: c.tokenSource, readOnly: false },
        quotaBridgePort: { port: c.port, source: c.portSource, readOnly: false },
        availableMcpServers: c.includeServers ? base.availableMcpServers : [],
        updatedAt: c.updatedAt,
      };
      const input = c.wrapData ? { data: payload } : payload;
      expect(parseSettingsSnapshot(input)).toEqual(payload);
      const changedPayload = { ...payload, requiresRefresh: true, changedKeys: ["tui.sidebar"] };
      const changedInput = c.wrapData ? { data: changedPayload } : changedPayload;
      expect(parseSettingsChangedEvent(changedInput)).toEqual(changedPayload);
    },
  ).example([
    {
      quotaIndicator: "auto",
      quotaPill: "auto",
      authMethod: "",
      tokenSource: "none",
      portSource: "default",
      port: 0,
      updatedAt: BASE_NOW_MS,
      includeServers: true,
      wrapData: false,
    },
  ]),
);

const pbtPortInputGen = gen.oneOf(
  gen.int({ min: -5, max: 70_000 }).map((value) => String(value)),
  gen.constantFrom("", "   ", "0", "00", "007", " 42 ", "42x", "4.2", "+42", "-1", "65535", "65536", "999999999999999999999"),
  gen.string({ charset: "alphanumeric", minLength: 0, maxLength: 8 }),
);

propTest(
  "validateQuotaBridgePortInput accepts only blank/0 (auto) or whole ports in 1..65535",
  property(pbtPortInputGen, (raw) => {
    const trimmed = raw.trim();
    const result = validateQuotaBridgePortInput(raw);
    if (trimmed === "" || trimmed === "0") {
      expect(result).toEqual({ ok: true, port: null });
    } else if (/^\d+$/.test(trimmed) && Number.isInteger(Number(trimmed)) && Number(trimmed) >= 1 && Number(trimmed) <= 65_535) {
      expect(result).toEqual({ ok: true, port: Number(trimmed) });
    } else {
      expect(result).toEqual({ ok: false, message: "Enter a whole number from 1 to 65535, or leave empty (or 0) for automatic." });
    }
  }).example(["0"]).example(["007"]).example(["65536"]).example([" 42 "]),
);

const pbtTokenInputGen = gen.oneOf(
  gen.string({ charset: "alphanumeric", minLength: 0, maxLength: 24 }),
  gen
    .tuple(
      gen.string({ charset: "alphanumeric", minLength: 0, maxLength: 20 }),
      gen.constantFrom("left", "right"),
      gen.constantFrom(" ", "  ", "\t"),
    )
    .map(([text, side, pad]) => (side === "left" ? `${pad}${text}` : `${text}${pad}`)),
);

propTest(
  "validateQuotaBridgeTokenInput rejects surrounding whitespace and tokens shorter than the minimum length",
  property(pbtTokenInputGen, (raw) => {
    const result = validateQuotaBridgeTokenInput(raw);
    if (raw !== raw.trim()) {
      expect(result).toEqual({ ok: false, message: "Remove spaces or whitespace at the start or end of the token." });
    } else if (raw.length >= QUOTA_BRIDGE_TOKEN_MIN_LENGTH) {
      expect(result).toEqual({ ok: true, token: raw });
    } else {
      expect(result).toEqual({ ok: false, message: `Quota bridge token must be at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters.` });
    }
  }).example(["short"]).example(["a".repeat(QUOTA_BRIDGE_TOKEN_MIN_LENGTH)]).example([" padded-token-value "]),
);

describe("consolidated UI formatting helpers", () => {
  test("formatDurationMinutes preserves default output and omits zero units when requested", () => {
    expect(formatDurationMinutes(0)).toBe("0m");
    expect(formatDurationMinutes(45)).toBe("45m");
    expect(formatDurationMinutes(120)).toBe("2h0m");
    expect(formatDurationMinutes(120, "", true)).toBe("2h");
    expect(formatDurationMinutes(135, " ")).toBe("2h 15m");
    expect(formatDurationMinutes(135, " ", true)).toBe("2h 15m");
    expect(formatDurationMinutes(1440)).toBe("1d0h");
    expect(formatDurationMinutes(1440, "", true)).toBe("1d");
    expect(formatDurationMinutes(1620, " ")).toBe("1d 3h");
    expect(formatDurationMinutes(1620, " ", true)).toBe("1d 3h");
  });

  test("formatMcpServerDetail formats shared codeMode and mcpForward status strings", () => {
    const local = { name: "docs", type: "local" as const, status: "connected" as const, codeModeEligible: true, forwardEligible: true };
    const remote = { name: "api", type: "remote" as const, status: "connected" as const, codeModeEligible: false, forwardEligible: true };
    const disabled = { name: "off", type: "local" as const, status: "disabled" as const, disabled: true, codemode: false, codeModeEligible: false, forwardEligible: false };
    expect(formatMcpServerDetail(local, "codeMode", false, false, false)).toBe("local · connected");
    expect(formatMcpServerDetail(local, "codeMode", true, false, false)).toBe("local · connected · not included in your custom server list");
    expect(formatMcpServerDetail(remote, "codeMode", false, false, false)).toBe("remote · connected · cannot run in Code Mode");
    expect(formatMcpServerDetail(disabled, "codeMode", false, false, false)).toBe("local · disabled · disabled in OpenCode config · turned off for Code Mode in OpenCode settings");
    expect(formatMcpServerDetail(disabled, "mcpForward", false, false, false)).toBe("local · disabled · disabled in OpenCode config · cannot be forwarded");
  });
});

describe("shared pure UI state helpers", () => {
  test("enum tuples in rpc-events back rpc.ts re-exports and parser sets", () => {
    expect(RPC_AUTH_METHODS).toEqual(AUTH_METHODS);
    expect(AUTH_METHODS).toEqual(["", "oauth-personal", "gemini-api-key", "agent-platform"]);
    expect(AUTH_METHODS).not.toContain("oauth-business");
    expect(SETTINGS_ERROR_CODES).toHaveLength(7);
    expect(BLOCK_KINDS).toEqual(["cooldown", "tos_disabled", "none"]);
    expect(SETTINGS_SECTIONS).toContain("mcpForward");

    const snapshot = makeSettingsSnapshot();
    for (const authMethod of AUTH_METHODS) {
      expect(parseSettingsSnapshot({ ...snapshot, effective: { ...snapshot.effective, authMethod } })?.effective.authMethod).toBe(authMethod);
    }
    for (const code of SETTINGS_ERROR_CODES) {
      expect(extractSettingsErrorCode({ data: { code } })).toBe(code);
    }
    const servers = MCP_TYPES.flatMap((type) => MCP_STATUSES.map((status, i) => ({
      name: `${type}-${status}`, type, status, codeModeEligible: i % 2 === 0, forwardEligible: i % 3 === 0,
    })));
    const parsedServers = parseSettingsSnapshot({ ...snapshot, availableMcpServers: servers })?.availableMcpServers;
    expect(parsedServers).toEqual(servers);
  });

  test("stableStringify sorts keys by code unit and settingsContentSignature excludes volatile fields", () => {
    expect(stableStringify({ a: 1, B: 2, _c: 3, Z: 4 })).toBe('{"B":2,"Z":4,"_c":3,"a":1}');
    expect(stableStringify({ nested: [{ b: 1, A: 2 }, null, undefined] })).toBe('{"nested":[{"A":2,"b":1},null,null]}');
    const base = { effective: { tui: { sidebar: true } }, overrides: {}, updatedAt: 100 };
    const a = { ...base, requiresRefresh: true, changedKeys: ["tui.sidebar"] };
    const b = { ...base, updatedAt: 999, requiresRefresh: false, changedKeys: ["other"] };
    expect(settingsContentSignature(a)).toBe(settingsContentSignature(b));
    expect(settingsContentSignature({ ...b, effective: { tui: { sidebar: false } } })).not.toBe(settingsContentSignature(a));
    expect(settingsContentSignature(null)).toBe("");
  });

  test("quotaEntriesEqual compares primitive fields without shared references", () => {
    const entries = [{ name: "gemini", label: "Gemini", percentRemaining: 42, resetTimeIso: "2026-01-01T00:00:00Z" }];
    expect(quotaEntriesEqual(entries, entries.map((e) => ({ ...e })))).toBe(true);
    expect(quotaEntriesEqual(entries, [{ ...entries[0]!, percentRemaining: 43 }])).toBe(false);
    expect(quotaEntriesEqual(entries, [{ ...entries[0]!, resetTimeIso: undefined }])).toBe(false);
    expect(quotaEntriesEqual(undefined, [])).toBe(true);
    expect(quotaEntriesEqual(entries, [])).toBe(false);
  });

  test("RUNE_SETTINGS_CONTROL_ROWS omits TUI-only fields while TUI controls stay intact", () => {
    expect(RUNE_SETTINGS_CONTROL_ROWS.length).toBeGreaterThan(0);
    const tuiOnlyKeys = ["searchDesc", "rowId", "overridden", "formatTuiValue", "tuiLabel"];
    for (const row of RUNE_SETTINGS_CONTROL_ROWS) {
      for (const key of tuiOnlyKeys) expect(key in row).toBe(false);
      const tuiSpec = AGY_SETTINGS_CONTROL_ROWS.find((c) => c.id === row.id);
      expect(tuiSpec).toBeDefined();
      expect(row.title).toBe(tuiSpec!.title);
      expect(row.patch(true)).toEqual(tuiSpec!.patch(true));
    }
  });

  test("validateQuotaBridgeTokenInput handles unknown non-string values and extractHttpPluginErrorMessage unwraps payloads", () => {
    const msg = "Quota bridge token must be text, or leave empty to clear.";
    for (const bad of [undefined, null, 123, {}, []]) expect(validateQuotaBridgeTokenInput(bad)).toEqual({ ok: false, message: msg });
    expect(extractHttpPluginErrorMessage({ json: { message: "json msg", data: { message: "nested" } }, text: "text msg", error: "err" })).toBe("json msg");
    expect(extractHttpPluginErrorMessage({ json: { data: { message: "nested" } }, text: "text msg" })).toBe("nested");
    expect(extractHttpPluginErrorMessage({ json: {}, text: "  line1\n line2  " })).toBe("line1 line2");
    expect(extractHttpPluginErrorMessage({ text: "  ", error: "err msg" })).toBe("err msg");
    expect(extractHttpPluginErrorMessage(null, "fallback msg")).toBe("fallback msg");
  });

  test("runPluginInstall resets status, dismisses spinner, and handles success, error, and abort", async () => {
    const runOnce = async (fail: boolean, abortAfter = false) => {
      const events: string[] = [];
      const ok = await runPluginInstall({
        isAborted: () => abortAfter,
        setStatus: (s) => { events.push("status:" + s); },
        setUpdateAvailable: (v) => { events.push("avail:" + v); },
        updatePlugin: async (target) => { events.push("update:" + target); if (fail) throw new Error("boom"); },
        showUpdating: () => { events.push("spinner"); return () => events.push("stop-spinner"); },
        showUpdated: () => { events.push("updated"); },
        showError: (m) => { events.push("error:" + m); },
      }, "opencode-agy-client");
      return { ok, events };
    };
    expect(await runOnce(false)).toEqual({
      ok: true,
      events: ["status:updating", "spinner", "update:opencode-agy-client", "stop-spinner", "avail:false", "updated", "status:idle"],
    });
    expect(await runOnce(true)).toEqual({
      ok: false,
      events: ["status:updating", "spinner", "update:opencode-agy-client", "stop-spinner", "error:boom", "status:idle"],
    });
    expect(await runOnce(false, true)).toEqual({
      ok: false,
      events: ["status:updating", "spinner", "update:opencode-agy-client", "stop-spinner", "status:idle"],
    });
  });

  test("B54: non-positive cooldown untilMs expires instead of creating an indefinite block", () => {
    const now = 1_000_000;
    const zero = extractBlockStateFromRpcError({ data: { kind: "cooldown", untilMs: 0, message: "cooldown finished" } });
    expect(zero).toEqual({ kind: "cooldown", untilMs: 0, message: "cooldown finished" });
    expect(isBlockActive(zero, now)).toBe(false);
    const negative = extractBlockStateFromRpcError({ data: { kind: "cooldown", untilMs: -5, message: "cooldown finished" } });
    expect(negative).toEqual({ kind: "cooldown", untilMs: -5, message: "cooldown finished" });
    expect(isBlockActive(negative, now)).toBe(false);
  });

  test("B54: stableStringify renders empty objects as {}", () => {
    expect(stableStringify({})).toBe("{}");
    expect(stableStringify({ nested: {}, empty: [] })).toBe('{"empty":[],"nested":{}}');
  });

  test("B54: normalizeQuotaEntries trims label and name with whitespace fallbacks", () => {
    const normalized = normalizeQuotaEntries([
      { name: "gemini-pro", label: "   ", percentRemaining: 70 },
      { name: "  gemini-flash  ", label: "  Gemini Flash  ", percentRemaining: 50 },
      { name: "   ", label: "   ", percentRemaining: 25 },
    ]);
    expect(normalized[0]).toMatchObject({ label: "gemini-pro", key: "gemini-pro#0" });
    expect(normalized[1]).toMatchObject({ label: "Gemini Flash", key: "gemini-flash#1" });
    expect(normalized[2]).toMatchObject({ label: "Quota", key: "Quota#2" });
  });

  test("B54: truncateText preserves surrogate pairs and handles limits at or below one", () => {
    expect(truncateText("abc😀def", 5)).toBe("abc…");
    expect(truncateText("abc😀def", 6)).toBe("abc😀…");
    expect(truncateText("abc", 1)).toBe("…");
    expect(truncateText("abc", 0)).toBe("");
    expect(truncateText("abc", -1)).toBe("");
  });

  const b40Now = 1_000_000;
  const b40PaceCases: Array<[string, QuotaEntryLike, string]> = [
    ["whitespace label falls back to trimmed name", { name: "  Gemini 5h  ", label: "   ", percentRemaining: 50 }, "Gemini 5h: 50% left (good)."],
    ["empty label falls back to trimmed name", { name: "Gemini 5h", label: "", percentRemaining: 50 }, "Gemini 5h: 50% left (good)."],
    ["whitespace label and name fall back to Quota", { name: "   ", label: "\t ", percentRemaining: 50 }, "Quota: 50% left (good)."],
  ];
  test.each(b40PaceCases)("B40 describeQuotaPace: %s", (_name, entry, expectedTooltip) => {
    expect(describeQuotaPace(50, entry, b40Now).tooltip).toBe(expectedTooltip);
  });

  const b40SidebarCases: Array<[string, string, AgyBlockState | undefined, ReturnType<typeof formatSidebarAlert>]> = [
    ["empty rawAlert with tos_disabled block", "", { kind: "tos_disabled" }, { level: "low", text: TOS_DISABLED_MESSAGE }],
    ["whitespace rawAlert with tos_disabled block", "  \n ", { kind: "tos_disabled" }, { level: "low", text: TOS_DISABLED_MESSAGE }],
    ["empty rawAlert with active cooldown block", "", { kind: "cooldown", untilMs: b40Now + 60_000 }, { level: "warn", text: "Antigravity cooldown is active. Open /agy-status for remaining time." }],
    ["whitespace rawAlert with active cooldown block", " \t ", { kind: "cooldown", untilMs: b40Now + 60_000 }, { level: "warn", text: "Antigravity cooldown is active. Open /agy-status for remaining time." }],
    ["empty rawAlert without block", "", undefined, undefined],
  ];
  test.each(b40SidebarCases)("B40 formatSidebarAlert: %s", (_name, rawAlert, block, expected) => {
    expect(formatSidebarAlert(rawAlert, block, b40Now)).toEqual(expected);
  });

  const b40HttpCases: Array<[string, unknown, string]> = [
    ["whitespace-only body.message falls back to data.message", { json: { message: "   ", data: { message: "nested" } } }, "nested"],
    ["empty body.message falls back to data.message", { json: { message: "", data: { message: "nested" } } }, "nested"],
    ["padded body.message is trimmed", { json: { message: "  json msg  ", data: { message: "nested" } } }, "json msg"],
  ];
  test.each(b40HttpCases)("B40 extractHttpPluginErrorMessage: %s", (_name, response, expected) => {
    expect(extractHttpPluginErrorMessage(response)).toBe(expected);
  });
});
