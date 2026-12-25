import { describe, expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  GUI_PROVIDER_ID,
  buildMcpServerRows,
  buildModelQuotaBadges,
  computeComposerPillCapsule,
  formatQuotaBridgePortDescription,
  formatQuotaBridgeTokenDescription,
  type IconName,
} from "../src/gui-helpers.js";
import {
  countSettingsOverrides,
  normalizeGuiQuotaPillSetting,
  parseQuotaResponse,
  parseStatusResponse,
  removeMcpServerFromLists,
  toggleMcpServerAccess,
  type AgyBlockState,
  type QuotaEntryLike,
} from "../src/tui-helpers.js";
const SAMPLE_ENTRIES: readonly QuotaEntryLike[] = [
  {
    name: "gemini-3-pro",
    label: "Gemini 3 Pro",
    percentRemaining: 84.6,
    resetTimeIso: "2026-12-12T06:30:00.000Z",
  },
  {
    name: "claude-sonnet",
    label: "Claude / GPT",
    percentRemaining: 28,
    resetTimeIso: "2026-12-12T04:45:00.000Z",
  },
];

const NOW_MS = Date.parse("2026-12-12T04:15:00.000Z");

const BRAND_ICON = "opencode-agy-client:antigravity" as IconName;

describe("GUI pure helpers", () => {
  test("parseStatusResponse and parseQuotaResponse handle summary, markdown, block, and malformed payloads", () => {
    expect(
      parseStatusResponse({
        summary: "Bridge ready",
        markdown: "## Status\n- Ready",
        block: { kind: "cooldown", untilMs: NOW_MS + 60_000, message: "Cooldown active" },
      }),
    ).toEqual({
      summary: "Bridge ready",
      markdown: "## Status\n- Ready",
      block: { kind: "cooldown", untilMs: NOW_MS + 60_000, message: "Cooldown active" },
    });
    expect(parseStatusResponse({ summary: "Bridge ready" })).toEqual({ summary: "Bridge ready" });
    expect(parseStatusResponse({})).toEqual({ summary: "No Antigravity status summary returned." });

    const parsed = parseQuotaResponse({
      text: "Fallback",
      entries: [
        SAMPLE_ENTRIES[0],
        { name: "bad", label: "Bad", percentRemaining: Number.NaN },
        null,
      ],
    });
    expect(parsed.text).toBe("Fallback");
    expect(parsed.entries).toEqual([
      SAMPLE_ENTRIES[0],
      { name: "bad", label: "Bad", percentRemaining: Number.NaN },
    ]);
  });

  test("computeComposerPillCapsule formats quota labels and escalates cooldown/ToS alerts over stale quota", () => {
    expect(
      computeComposerPillCapsule({
        providerID: "anthropic",
        modelID: "claude-sonnet-4-5",
        entries: SAMPLE_ENTRIES,
        loading: false,
        hasError: false,
        nowMs: NOW_MS,
      }),
    ).toBeUndefined();

    const geminiCapsule = computeComposerPillCapsule({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: false,
      nowMs: NOW_MS,
    });
    expect(geminiCapsule).toBeDefined();
    expect(geminiCapsule!.label).toBe("AGY 85% · 2h15m");
    expect(geminiCapsule!.icon).toBe("status");
    expect(geminiCapsule!.tone).toBeUndefined();
    expect(geminiCapsule!.title).toBe("Antigravity");
    expect(geminiCapsule!.quotaDetail).toBe("85% · 2h15m");
    expect(geminiCapsule!.quotaBadge?.pctText).toBe(" 85%");
    expect(geminiCapsule!.sidebarAlert).toBeUndefined();
    expect(geminiCapsule!.activeBlock).toBeUndefined();

    // Cooldown alert overrides stale 85% green quota on the capsule
    const cooldownCapsule = computeComposerPillCapsule({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: true,
      block: {
        kind: "cooldown",
        untilMs: NOW_MS + 5 * 60_000,
        message: "Antigravity global cooldown active (5m remaining).",
      },
      alert: "Antigravity global cooldown active (5m remaining).",
      nowMs: NOW_MS,
    });
    expect(cooldownCapsule!.label).toBe("AGY paused · 5m");
    expect(cooldownCapsule!.tone).toBe("warning");
    expect(cooldownCapsule!.icon).toBe("warning");
    expect(cooldownCapsule!.quotaDetail).toBe("paused · 5m");
    expect(cooldownCapsule!.quotaBadge).toMatchObject({ level: "warn", isAlert: true });
    expect(cooldownCapsule!.sidebarAlert).toEqual({
      level: "warn",
      text: "Antigravity global cooldown active (5m remaining).",
    });
    expect(cooldownCapsule!.activeBlock).toEqual({ kind: "cooldown", untilMs: NOW_MS + 5 * 60_000 });

    // ToS disable alert overrides stale 85% green quota with danger tone
    const tosCapsule = computeComposerPillCapsule({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: true,
      block: {
        kind: "tos_disabled",
        message: "Antigravity access is disabled on this account for a Terms of Service violation.",
      },
      nowMs: NOW_MS,
    });
    expect(tosCapsule!.label).toBe("AGY disabled");
    expect(tosCapsule!.tone).toBe("danger");
    expect(tosCapsule!.icon).toBe("circle-exclamation");
    expect(tosCapsule!.quotaDetail).toBe("disabled");
    expect(tosCapsule!.quotaBadge).toMatchObject({ level: "low", isAlert: true });
    expect(tosCapsule!.sidebarAlert).toEqual({
      level: "low",
      text: "Antigravity access is disabled on this account for a Terms of Service violation.",
    });
    expect(tosCapsule!.activeBlock).toEqual({ kind: "tos_disabled" });

    // Alert text alone also takes priority over stale quota
    const alertCapsule = computeComposerPillCapsule({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: false,
      alert: "Antigravity global cooldown active.",
      nowMs: NOW_MS,
    });
    expect(alertCapsule!.label).toBe("AGY paused");
    expect(alertCapsule!.tone).toBe("warning");
    expect(alertCapsule!.icon).toBe("warning");
    expect(alertCapsule!.quotaDetail).toBe("paused");
    expect(alertCapsule!.activeBlock).toEqual({ kind: "cooldown" });

    const alertTosCapsule = computeComposerPillCapsule({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: false,
      alert: "Antigravity access is disabled for a Terms of Service violation.",
      nowMs: NOW_MS,
    });
    expect(alertTosCapsule!.label).toBe("AGY disabled");
    expect(alertTosCapsule!.tone).toBe("danger");
    expect(alertTosCapsule!.icon).toBe("circle-exclamation");
    expect(alertTosCapsule!.quotaDetail).toBe("disabled");
    expect(alertTosCapsule!.activeBlock).toEqual({ kind: "tos_disabled" });

    // Expired cooldown does not mask quota
    const expiredCooldownCapsule = computeComposerPillCapsule({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: false,
      block: {
        kind: "cooldown",
        untilMs: NOW_MS - 1_000,
        message: "Old cooldown",
      },
      nowMs: NOW_MS,
    });
    expect(expiredCooldownCapsule!.label).toBe("AGY 85% · 2h15m");
    expect(expiredCooldownCapsule!.tone).toBeUndefined();
    expect(expiredCooldownCapsule!.icon).toBe("status");
    expect(expiredCooldownCapsule!.quotaDetail).toBe("85% · 2h15m");
    expect(expiredCooldownCapsule!.sidebarAlert).toBeUndefined();
    expect(expiredCooldownCapsule!.activeBlock).toBeUndefined();

    const claudeCapsule = computeComposerPillCapsule({
      providerID: GUI_PROVIDER_ID,
      modelID: "claude-sonnet-4-5",
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: false,
      nowMs: NOW_MS,
    });
    expect(claudeCapsule!.label).toBe("AGY 28% · 30m");
    expect(claudeCapsule!.tone).toBeUndefined();
    expect(claudeCapsule!.icon).toBe("status");
    expect(claudeCapsule!.quotaDetail).toBe("28% · 30m");

    const lowCapsule = computeComposerPillCapsule({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: [{ name: "gemini", label: "Gemini", percentRemaining: 10 }],
      loading: false,
      hasError: false,
      nowMs: NOW_MS,
    });
    expect(lowCapsule!.label).toBe("AGY 10%");
    expect(lowCapsule!.tone).toBeUndefined();
    expect(lowCapsule!.icon).toBe("status");
    expect(lowCapsule!.quotaDetail).toBe("10%");
    expect(lowCapsule).toEqual({
      label: "AGY 10%",
      icon: "status",
      title: "Antigravity",
      quotaDetail: "10%",
      quotaBadge: { prefix: "AGY ", filled: "█", empty: "░░░░", pctText: " 10%", resetText: "", level: "low" },
    });
    const brandedCapsule = computeComposerPillCapsule({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: false,
      idleIcon: BRAND_ICON,
      nowMs: NOW_MS,
    });
    expect(brandedCapsule).toEqual({
      label: "AGY 85% · 2h15m",
      icon: BRAND_ICON,
      title: "Antigravity",
      quotaDetail: "85% · 2h15m",
      quotaBadge: { prefix: "AGY ", filled: "████", empty: "░", pctText: " 85%", resetText: " · 2h15m", level: "ok" },
    });

    const loadingCapsule = computeComposerPillCapsule({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: [],
      loading: true,
      hasError: false,
      nowMs: NOW_MS,
    });
    expect(loadingCapsule!.label).toBe("AGY …");
    expect(loadingCapsule!.icon).toBe("status");
    expect(loadingCapsule!.tone).toBeUndefined();
    expect(loadingCapsule!.quotaDetail).toBe("loading…");

    const errorCapsule = computeComposerPillCapsule({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: [],
      loading: false,
      hasError: true,
      nowMs: NOW_MS,
    });
    expect(errorCapsule!.label).toBe("AGY");
    expect(errorCapsule!.tone).toBe("warning");
    expect(errorCapsule!.icon).toBe("warning");
    expect(errorCapsule!.quotaDetail).toBe("unavailable");

    const idleCapsule = computeComposerPillCapsule({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: [],
      loading: false,
      hasError: false,
      nowMs: NOW_MS,
    });
    expect(idleCapsule!.label).toBe("AGY");
    expect(idleCapsule!.icon).toBe("status");
    expect(idleCapsule!.tone).toBeUndefined();
    expect(idleCapsule!.quotaDetail).toBeUndefined();
  });

  test("computeComposerPillCapsule honors idle icon and quotaPillMode across providers while keeping alert semantics", () => {
    const base = {
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      nowMs: NOW_MS,
    };

    const healthy = computeComposerPillCapsule({
      ...base,
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: false,
      idleIcon: BRAND_ICON,
    });
    expect(healthy!.icon).toBe(BRAND_ICON);
    expect(healthy!.tone).toBeUndefined();
    expect(healthy!.label).toBe("AGY 85% · 2h15m");
    expect(healthy!.quotaDetail).toBe("85% · 2h15m");

    const fallback = computeComposerPillCapsule({
      ...base,
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: false,
    });
    expect(fallback!.icon).toBe("status");

    const loadingCapsule = computeComposerPillCapsule({
      ...base,
      entries: [],
      loading: true,
      hasError: false,
      idleIcon: BRAND_ICON,
    });
    expect(loadingCapsule!.icon).toBe(BRAND_ICON);
    expect(loadingCapsule!.label).toBe("AGY …");
    expect(loadingCapsule!.quotaDetail).toBe("loading…");

    const idleCapsule = computeComposerPillCapsule({
      ...base,
      entries: [],
      loading: false,
      hasError: false,
      idleIcon: BRAND_ICON,
    });
    expect(idleCapsule!.icon).toBe(BRAND_ICON);
    expect(idleCapsule!.label).toBe("AGY");
    expect(idleCapsule!.quotaDetail).toBeUndefined();

    const warnCapsule = computeComposerPillCapsule({
      ...base,
      modelID: "claude-sonnet-4-5",
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: false,
      idleIcon: BRAND_ICON,
    });
    expect(warnCapsule!.icon).toBe(BRAND_ICON);
    expect(warnCapsule!.tone).toBeUndefined();
    expect(warnCapsule!.label).toBe("AGY 28% · 30m");

    const lowCapsule = computeComposerPillCapsule({
      ...base,
      entries: [{ name: "gemini", label: "Gemini", percentRemaining: 10 }],
      loading: false,
      hasError: false,
      idleIcon: BRAND_ICON,
    });
    expect(lowCapsule!.icon).toBe(BRAND_ICON);
    expect(lowCapsule!.tone).toBeUndefined();
    expect(lowCapsule!.label).toBe("AGY 10%");

    const errorCapsule = computeComposerPillCapsule({
      ...base,
      entries: [],
      loading: false,
      hasError: true,
      idleIcon: BRAND_ICON,
    });
    expect(errorCapsule!.icon).toBe("warning");
    expect(errorCapsule!.tone).toBe("warning");
    expect(errorCapsule!.quotaDetail).toBe("unavailable");
    expect(normalizeGuiQuotaPillSetting("always")).toBe("always");
    expect(normalizeGuiQuotaPillSetting("off")).toBe("off");
    expect(normalizeGuiQuotaPillSetting(false)).toBe("off");
    expect(normalizeGuiQuotaPillSetting(true)).toBe("auto");
    expect(normalizeGuiQuotaPillSetting("auto")).toBe("auto");
    expect(normalizeGuiQuotaPillSetting(undefined)).toBe("auto");

    const mixedEntries: readonly QuotaEntryLike[] = [
      { name: "gemini-3-pro", label: "Gemini 3 Pro", percentRemaining: 84 },
      { name: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", percentRemaining: 32 },
    ];

    expect(
      computeComposerPillCapsule({
        providerID: GUI_PROVIDER_ID,
        modelID: "gemini-3-pro",
        quotaPillMode: "off",
        entries: mixedEntries,
        loading: false,
        hasError: false,
        nowMs: NOW_MS,
      }),
    ).toBeUndefined();

    expect(
      computeComposerPillCapsule({
        providerID: "google-ai-plan",
        modelID: "gemini-3-pro",
        quotaPillMode: "off",
        entries: mixedEntries,
        loading: false,
        hasError: false,
        nowMs: NOW_MS,
      }),
    ).toBeUndefined();

    // In "always" mode on a non-AGY provider, modelID is ignored so the lowest AGY bucket wins.
    const alwaysNonAgy = computeComposerPillCapsule({
      providerID: "google-ai-plan",
      modelID: "gemini-3-pro",
      quotaPillMode: "always",
      entries: mixedEntries,
      loading: false,
      hasError: false,
      nowMs: NOW_MS,
    });
    expect(alwaysNonAgy?.label).toBe("AGY 32%");
    expect(alwaysNonAgy?.title).toBe("Antigravity");

    // In "always" mode on a non-AGY provider, active block state still takes precedence.
    const alwaysBlocked = computeComposerPillCapsule({
      providerID: "google-ai-plan",
      modelID: "gemini-3-pro",
      quotaPillMode: "always",
      entries: mixedEntries,
      loading: false,
      hasError: false,
      block: { kind: "cooldown", untilMs: NOW_MS + 60_000, message: "Cooldown active." },
      nowMs: NOW_MS,
    });
    expect(alwaysBlocked?.label).toBe("AGY paused \u00b7 1m");
    expect(alwaysBlocked?.tone).toBe("warning");

    // In "always" mode on agy-client, model-specific matching still applies.
    const alwaysAgy = computeComposerPillCapsule({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      quotaPillMode: "always",
      entries: mixedEntries,
      loading: false,
      hasError: false,
      nowMs: NOW_MS,
    });
    expect(alwaysAgy?.label).toBe("AGY 84%");

  });

  test("countSettingsOverrides counts each persisted override once across all settings", () => {
    expect(countSettingsOverrides(undefined)).toBe(0);
    expect(countSettingsOverrides({})).toBe(0);
    expect(
      countSettingsOverrides({
        tui: { quotaIndicator: false, sidebar: true },
        gui: { quotaPill: "off" },
        updates: { autoCheck: false },
        codeMode: { enabled: true, mcpAllow: ["fs"] },
        skills: false,
        quotaBridge: { enabled: true, hasTokenOverride: true },
        authMethod: "oauth-personal",
        mcpForward: { enabled: true, deny: ["blocked"] },
      }),
    ).toBe(12);
  });

  test("buildMcpServerRows handles available, ineligible, and orphaned configured servers", () => {
    const available = [
      {
        name: "docs",
        type: "local" as const,
        status: "connected" as const,
        codeModeEligible: true,
        forwardEligible: true,
      },
      {
        name: "remote-api",
        type: "remote" as const,
        status: "connected" as const,
        codeModeEligible: false,
        forwardEligible: true,
      },
      {
        name: "excluded",
        type: "local" as const,
        status: "disabled" as const,
        disabled: true,
        codemode: false,
        codeModeEligible: false,
        forwardEligible: false,
      },
    ];

    const codeRows = buildMcpServerRows(available, ["docs", "stale-server"], ["excluded"], "codeMode");
    expect(codeRows).toEqual([
      {
        name: "docs",
        enabled: true,
        available: true,
        eligible: true,
        description: "local · connected",
      },
      {
        name: "remote-api",
        enabled: false,
        available: true,
        eligible: false,
        description: "remote · connected · cannot run in Code Mode",
      },
      {
        name: "excluded",
        enabled: false,
        available: true,
        eligible: false,
        description: "local · disabled · disabled in OpenCode config · turned off for Code Mode in OpenCode settings",
      },
      {
        name: "stale-server",
        enabled: false,
        available: false,
        eligible: false,
        description: "Not in OpenCode MCP settings",
      },
    ]);
    expect(codeRows.every((row) => !("mode" in row))).toBe(true);

    const fwdRows = buildMcpServerRows(available, ["remote-api"], ["old-deny"], "mcpForward");
    expect(fwdRows.find((r) => r.name === "remote-api")).toMatchObject({
      enabled: true,
      available: true,
      eligible: true,
    });
    expect(fwdRows.find((r) => r.name === "old-deny")).toMatchObject({
      enabled: false,
      available: false,
      eligible: false,
    });

    // Deny wins over allow, and normal Code Mode (empty allow) enables every eligible server.
    expect(buildMcpServerRows(available, ["docs"], ["docs"], "codeMode").find((r) => r.name === "docs")?.enabled).toBe(false);
    expect(buildMcpServerRows(available, [], [], "codeMode").find((r) => r.name === "docs")?.enabled).toBe(true);
    expect(buildMcpServerRows(available, [], [], "codeMode").find((r) => r.name === "remote-api")?.enabled).toBe(false);
    expect(buildMcpServerRows(available, [], [], "mcpForward").find((r) => r.name === "docs")?.enabled).toBe(false);
    expect(buildMcpServerRows(available, ["docs"], [], "codeMode").find((r) => r.name === "remote-api")?.description).toBe(
      "remote · connected · cannot run in Code Mode",
    );
  });

  test("toggleMcpServerAccess and removeMcpServerFromLists cover normal, explicit, opt-in, deny-wins, and stale cases", () => {
    // Code Mode normal mode (empty allow): turning on stays implicit, turning off writes a deny.
    expect(toggleMcpServerAccess([], [], "docs", true, "codeMode")).toEqual({ allow: [], deny: [] });
    expect(toggleMcpServerAccess([], [], "docs", false, "codeMode")).toEqual({ allow: [], deny: ["docs"] });
    expect(toggleMcpServerAccess([], ["docs"], "docs", true, "codeMode")).toEqual({ allow: [], deny: [] });
    // Code Mode explicit allowlist mode: turning on writes an allow and clears any deny.
    expect(toggleMcpServerAccess(["docs"], ["remote-api"], "remote-api", true, "codeMode")).toEqual({ allow: ["docs", "remote-api"], deny: [] });
    expect(toggleMcpServerAccess(["docs"], [], "docs", false, "codeMode")).toEqual({ allow: [], deny: ["docs"] });
    // MCP Forwarding opt-in mode: turning on writes an allow, turning off only removes it.
    expect(toggleMcpServerAccess([], [], "docs", true, "mcpForward")).toEqual({ allow: ["docs"], deny: [] });
    expect(toggleMcpServerAccess(["docs"], [], "docs", false, "mcpForward")).toEqual({ allow: [], deny: [] });
    expect(toggleMcpServerAccess([], ["other"], "docs", true, "mcpForward")).toEqual({ allow: ["docs"], deny: ["other"] });
    // Deny wins while both lists contain the server; toggling off resolves to deny only.
    expect(toggleMcpServerAccess(["docs"], ["docs"], "docs", false, "codeMode")).toEqual({ allow: [], deny: ["docs"] });
    expect(toggleMcpServerAccess(["docs"], ["docs"], "docs", true, "mcpForward")).toEqual({ allow: ["docs"], deny: [] });
    // Stale removal drops the name from both lists and trims/dedupes the remainder.
    expect(removeMcpServerFromLists(["docs", "stale-server"], ["stale-server", "blocked"], "stale-server")).toEqual({ allow: ["docs"], deny: ["blocked"] });
    expect(removeMcpServerFromLists([" a ", "a", "b"], ["b"], "b")).toEqual({ allow: ["a"], deny: [] });
    expect(toggleMcpServerAccess([" a ", "a"], [], "  ", true, "mcpForward")).toEqual({ allow: ["a"], deny: [] });
  });

  test("GUI quota bridge descriptions render each source state exactly", () => {
    expect(
      formatQuotaBridgeTokenDescription({
        configured: true,
        source: "env",
        readOnly: true,
        masked: "env1\u20269999",
      }),
    ).toBe("Read-only. Set by OPENCODE_AGY_QUOTA_BRIDGE_TOKEN (env1\u20269999). Remove that variable to edit it here.");
    expect(
      formatQuotaBridgeTokenDescription({
        configured: true,
        source: "storage",
        readOnly: false,
        masked: "abcd\u2026wxyz",
      }),
    ).toBe("Using a saved token (abcd\u2026wxyz). Enter 32+ characters to replace it, or click Clear.");
    expect(
      formatQuotaBridgeTokenDescription({
        configured: false,
        source: "none",
        readOnly: false,
      }),
    ).toBe("Using a temporary session token. Enter 32+ characters to set a fixed token.");
    expect(formatQuotaBridgePortDescription({ port: 0, source: "default", readOnly: false })).toBe(
      "Using an automatic localhost port. Enter 1 to 65535 to set a fixed port.",
    );
    expect(formatQuotaBridgePortDescription({ port: 47921, source: "storage", readOnly: false })).toBe(
      "Using fixed localhost port 47921. Enter 1 to 65535 to change it, or save an empty box for an automatic port.",
    );
    expect(formatQuotaBridgePortDescription({ port: 47922, source: "env", readOnly: true })).toBe(
      "Read-only. Set by OPENCODE_AGY_QUOTA_BRIDGE_PORT (47922). Remove that variable to edit it here.",
    );
  });


  test("buildModelQuotaBadges maps agy-client models through the quota-badge heuristic", () => {
    const models = [
      { providerId: "agy-client", modelId: "gemini-3-pro" },
      { providerId: "agy-client", modelId: "claude-sonnet-4-5" },
      { providerId: "opencode", modelId: "gpt-5" },
      { providerId: "agy-client", modelId: "" },
    ];

    expect(buildModelQuotaBadges(models, SAMPLE_ENTRIES, undefined, NOW_MS)).toEqual([
      { providerId: "agy-client", modelId: "gemini-3-pro", label: "85% · 2h15m", critical: false },
      { providerId: "agy-client", modelId: "claude-sonnet-4-5", label: "28% · 30m", critical: false },
    ]);

    expect(
      buildModelQuotaBadges(
        [{ providerId: "agy-client", modelId: "gemini-3-pro" }],
        [{ name: "gemini", label: "Gemini", percentRemaining: 10 }],
        undefined,
        NOW_MS,
      ),
    ).toEqual([{ providerId: "agy-client", modelId: "gemini-3-pro", label: "10%", critical: true }]);

    expect(
      buildModelQuotaBadges(models, SAMPLE_ENTRIES, { kind: "tos_disabled", message: "Disabled." }, NOW_MS),
    ).toEqual([
      { providerId: "agy-client", modelId: "gemini-3-pro", label: "disabled", critical: true },
      { providerId: "agy-client", modelId: "claude-sonnet-4-5", label: "disabled", critical: true },
    ]);

    expect(
      buildModelQuotaBadges(models, SAMPLE_ENTRIES, { kind: "cooldown", untilMs: NOW_MS + 5 * 60_000 }, NOW_MS),
    ).toEqual([
      { providerId: "agy-client", modelId: "gemini-3-pro", label: "paused · 5m", critical: true },
      { providerId: "agy-client", modelId: "claude-sonnet-4-5", label: "paused · 5m", critical: true },
    ]);

    // Expired cooldown falls back to quota labels.
    expect(buildModelQuotaBadges(models.slice(0, 1), SAMPLE_ENTRIES, { kind: "cooldown", untilMs: NOW_MS - 1_000 }, NOW_MS)).toEqual([
      { providerId: "agy-client", modelId: "gemini-3-pro", label: "85% · 2h15m", critical: false },
    ]);

    // Block info alone still produces badges with no quota entries.
    expect(buildModelQuotaBadges(models.slice(0, 1), [], { kind: "tos_disabled" }, NOW_MS)).toEqual([
      { providerId: "agy-client", modelId: "gemini-3-pro", label: "disabled", critical: true },
    ]);

    expect(buildModelQuotaBadges(models, [], undefined, NOW_MS)).toEqual([]);
    expect(buildModelQuotaBadges([], SAMPLE_ENTRIES, undefined, NOW_MS)).toEqual([]);
    expect(buildModelQuotaBadges(undefined, SAMPLE_ENTRIES, undefined, NOW_MS)).toEqual([]);
    expect(buildModelQuotaBadges(null, null, undefined, NOW_MS)).toEqual([]);
    for (const badge of buildModelQuotaBadges(models, SAMPLE_ENTRIES, undefined, NOW_MS)) {
      expect("left" in badge).toBe(false);
    }
  });

  test("buildModelQuotaBadges matches the per-class lowest quota entry with claude/gpt precedence and fallbacks", () => {
    const classEntries: QuotaEntryLike[] = [
      { name: "gemini-main", label: "Gemini Main", percentRemaining: 80 },
      { name: "gemini-alt", label: "Gemini Alt", percentRemaining: 60 },
      { name: "claude-main", label: "Claude Main", percentRemaining: 28 },
      { name: "gpt-main", label: "GPT Main", percentRemaining: 10 },
      { name: "other-main", label: "Other Main", percentRemaining: 50 },
    ];
    const classModels = [
      { providerId: "agy-client", modelId: "gemini-3-pro" },
      { providerId: "agy-client", modelId: "claude-sonnet-4-5" },
      { providerId: "agy-client", modelId: "gpt-5-agy" },
      { providerId: "agy-client", modelId: "agy-orchestrator" },
      { providerId: "agy-client", modelId: "unknown-model" },
      { providerId: "agy-client", modelId: "gemini-gpt-hybrid" },
    ];

    expect(buildModelQuotaBadges(classModels, classEntries, undefined, NOW_MS)).toEqual([
      { providerId: "agy-client", modelId: "gemini-3-pro", label: "60%", critical: false },
      { providerId: "agy-client", modelId: "claude-sonnet-4-5", label: "10%", critical: true },
      { providerId: "agy-client", modelId: "gpt-5-agy", label: "10%", critical: true },
      { providerId: "agy-client", modelId: "agy-orchestrator", label: "60%", critical: false },
      { providerId: "agy-client", modelId: "unknown-model", label: "10%", critical: true },
      { providerId: "agy-client", modelId: "gemini-gpt-hybrid", label: "10%", critical: true },
    ]);

    // A class filter with no matching entries falls back to the overall lowest entry.
    expect(
      buildModelQuotaBadges(
        [{ providerId: "agy-client", modelId: "claude-sonnet-4-5" }],
        [
          { name: "gemini-main", label: "Gemini Main", percentRemaining: 80 },
          { name: "gemini-alt", label: "Gemini Alt", percentRemaining: 60 },
        ],
        undefined,
        NOW_MS,
      ),
    ).toEqual([{ providerId: "agy-client", modelId: "claude-sonnet-4-5", label: "60%", critical: false }]);

    // Ties keep the first lowest entry, and non-finite percents are ignored.
    expect(
      buildModelQuotaBadges(
        [{ providerId: "agy-client", modelId: "gemini-3-pro" }],
        [
          { name: "gemini-bad", label: "Gemini Bad", percentRemaining: Number.NaN },
          { name: "gemini-first", label: "Gemini First", percentRemaining: 60, resetTimeIso: new Date(NOW_MS + 30 * 60_000).toISOString() },
          { name: "gemini-second", label: "Gemini Second", percentRemaining: 60, resetTimeIso: new Date(NOW_MS + 2 * 60 * 60_000).toISOString() },
        ],
        undefined,
        NOW_MS,
      ),
    ).toEqual([{ providerId: "agy-client", modelId: "gemini-3-pro", label: "60% · 30m", critical: false }]);

    // An active block from alert text overrides every model class.
    expect(buildModelQuotaBadges(classModels.slice(0, 2), classEntries, { alert: "Antigravity cooldown active." }, NOW_MS)).toEqual([
      { providerId: "agy-client", modelId: "gemini-3-pro", label: "paused", critical: true },
      { providerId: "agy-client", modelId: "claude-sonnet-4-5", label: "paused", critical: true },
    ]);
  });

  test("computeComposerPillCapsule includeAlert=false keeps capsule parity and omits only sidebarAlert", () => {
    const input = {
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: false,
      alert: "Antigravity cooldown active.",
      nowMs: NOW_MS,
    };
    const full = computeComposerPillCapsule(input, NOW_MS);
    const capsuleOnly = computeComposerPillCapsule(input, NOW_MS, { includeAlert: false });
    expect(full?.sidebarAlert).toBeDefined();
    expect(capsuleOnly?.sidebarAlert).toBeUndefined();
    const { sidebarAlert: _sidebarAlert, ...fullRest } = full!;
    expect(capsuleOnly).toEqual(fullRest);
    expect(computeComposerPillCapsule(input, NOW_MS, { includeAlert: true })).toEqual(full);
  });
});

// --- PBT: computeComposerPillCapsule and buildModelQuotaBadges ---

const pbtGuiPercentGen = gen.oneOf(
  gen.int({ min: -20, max: 120 }),
  gen.constantFrom(0, 15, 16, 35, 36, 100, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
);

const pbtGuiEntryGen = gen
  .tuple(
    gen.constantFrom("gemini-main", "claude-main", "gpt-main", "other-main", ""),
    gen.constantFrom("Gemini Main", "Claude Main", "GPT Main", "Other Main", "   "),
    pbtGuiPercentGen,
    gen.oneOf(
      gen.constant(undefined),
      gen.constant("not-a-date"),
      gen.int({ min: -120, max: 600 }).map((mins) => new Date(NOW_MS + mins * 60_000).toISOString()),
    ),
  )
  .map(
    ([name, label, percentRemaining, resetTimeIso]): QuotaEntryLike => ({
      name,
      label,
      percentRemaining,
      ...(resetTimeIso !== undefined ? { resetTimeIso } : {}),
    }),
  );

const pbtGuiBlockKindGen = gen.constantFrom("none", "cooldownFuture", "cooldownPast", "tos");

const pbtGuiBlockFromKind = (kind: "none" | "cooldownFuture" | "cooldownPast" | "tos"): AgyBlockState => {
  switch (kind) {
    case "cooldownFuture":
      return { kind: "cooldown", untilMs: NOW_MS + 5 * 60_000, message: "Antigravity cooldown active." };
    case "cooldownPast":
      return { kind: "cooldown", untilMs: NOW_MS - 1_000, message: "Antigravity cooldown active." };
    case "tos":
      return { kind: "tos_disabled", message: "Account disabled for a Terms of Service violation." };
    default:
      return { kind: "none" };
  }
};

propTest(
  "computeComposerPillCapsule never throws on arbitrary entries/blocks and honors off/auto gating",
  property(
    gen.record({
      providerID: gen.constantFrom(undefined, GUI_PROVIDER_ID, "anthropic", ""),
      modelID: gen.constantFrom(undefined, "gemini-3-pro", "claude-sonnet-4-5", "other-model"),
      quotaPillMode: gen.constantFrom(undefined, "auto", "always", "off", false),
      entries: gen.array(pbtGuiEntryGen, { minLength: 0, maxLength: 5 }),
      loading: gen.bool(),
      hasError: gen.bool(),
      block: gen.oneOf(gen.constant(undefined), pbtGuiBlockKindGen.map(pbtGuiBlockFromKind)),
      alert: gen.constantFrom(undefined, "", "Antigravity cooldown active.", "Account disabled for a Terms of Service violation."),
    }),
    (input) => {
      const capsule = computeComposerPillCapsule({ ...input, nowMs: NOW_MS }, NOW_MS);
      const mode = input.quotaPillMode === "always" ? "always" : input.quotaPillMode === "off" || input.quotaPillMode === false ? "off" : "auto";
      if (mode === "off" || (mode === "auto" && input.providerID !== GUI_PROVIDER_ID)) {
        expect(capsule).toBeUndefined();
        return;
      }
      expect(capsule).toBeDefined();
      expect(typeof capsule!.label).toBe("string");
      expect(capsule!.label.length).toBeGreaterThan(0);
      expect(capsule!.label).not.toContain("NaN");
      expect(capsule!.label).not.toContain("Infinity");
      expect(capsule!.title).toBe("Antigravity");
      expect(typeof capsule!.icon).toBe("string");
      expect(capsule!.icon.length).toBeGreaterThan(0);
      if (capsule!.tone !== undefined) {
        expect(["success", "warning", "danger", "accent"]).toContain(capsule!.tone);
      }
    },
  ).example([
    {
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      quotaPillMode: "auto",
      entries: [{ name: "gemini-main", label: "Gemini Main", percentRemaining: Number.NaN }],
      loading: false,
      hasError: false,
      block: undefined,
      alert: undefined,
    },
  ]),
);

propTest(
  "computeComposerPillCapsule prioritizes ToS over cooldown over quota level (low > warn > ok)",
  property(
    gen.record({
      blockKind: pbtGuiBlockKindGen,
      percent: gen.int({ min: -10, max: 110 }),
    }),
    ({ blockKind, percent }) => {
      const capsule = computeComposerPillCapsule(
        {
          providerID: GUI_PROVIDER_ID,
          modelID: "gemini-3-pro",
          entries: [{ name: "gemini-main", label: "Gemini Main", percentRemaining: percent }],
          loading: false,
          hasError: false,
          block: pbtGuiBlockFromKind(blockKind),
          nowMs: NOW_MS,
        },
        NOW_MS,
      );
      expect(capsule).toBeDefined();
      const rounded = Math.round(Math.min(100, Math.max(0, percent)));
      if (blockKind === "tos") {
        expect(capsule!.label).toBe("AGY disabled");
        expect(capsule!.tone).toBe("danger");
        expect(capsule!.icon).toBe("circle-exclamation");
        expect(capsule!.quotaBadge).toMatchObject({ level: "low", isAlert: true });
        expect(capsule!.activeBlock?.kind).toBe("tos_disabled");
      } else if (blockKind === "cooldownFuture") {
        expect(capsule!.label.startsWith("AGY paused")).toBe(true);
        expect(capsule!.tone).toBe("warning");
        expect(capsule!.icon).toBe("warning");
        expect(capsule!.quotaBadge).toMatchObject({ level: "warn", isAlert: true });
        expect(capsule!.activeBlock?.kind).toBe("cooldown");
      } else {
        expect(capsule!.activeBlock).toBeUndefined();
        expect(capsule!.quotaBadge).toBeDefined();
        expect(capsule!.quotaBadge!.pctText).toBe(` ${rounded}%`);
        expect(capsule!.label).toContain(`${rounded}%`);
        const expectedLevel = rounded <= 15 ? "low" : rounded <= 35 ? "warn" : "ok";
        expect(capsule!.quotaBadge!.level).toBe(expectedLevel);
        expect(capsule!.tone).toBeUndefined();
      }
    },
  ).example([{ blockKind: "tos", percent: 90 }]).example([{ blockKind: "cooldownFuture", percent: 90 }]).example([{ blockKind: "none", percent: 10 }]),
);

const pbtGuiFiniteEntryGen = gen
  .tuple(
    gen.constantFrom("gemini-main", "claude-main", "gpt-main", "other-main", ""),
    gen.constantFrom("Gemini Main", "Claude Main", "GPT Main", "Other Main", "   "),
    gen.int({ min: -20, max: 120 }),
    gen.oneOf(
      gen.constant(undefined),
      gen.constant("not-a-date"),
      gen.int({ min: -120, max: 600 }).map((mins) => new Date(NOW_MS + mins * 60_000).toISOString()),
    ),
  )
  .map(
    ([name, label, percentRemaining, resetTimeIso]): QuotaEntryLike => ({
      name,
      label,
      percentRemaining,
      ...(resetTimeIso !== undefined ? { resetTimeIso } : {}),
    }),
  );

const pbtGuiModelGen = gen
  .tuple(
    gen.constantFrom(GUI_PROVIDER_ID, GUI_PROVIDER_ID, "anthropic", ""),
    gen.constantFrom("gemini-3-pro", "claude-sonnet-4-5", "gpt-5", "agy-orchestrator", "unknown-model", ""),
  )
  .map(([providerId, modelId]) => ({ providerId, modelId }));

propTest(
  "buildModelQuotaBadges never throws, preserves eligible model order, and prioritizes ToS > cooldown > low > warn > ok",
  property(
    gen.record({
      models: gen.array(pbtGuiModelGen, { minLength: 0, maxLength: 5 }),
      entries: gen.array(pbtGuiFiniteEntryGen, { minLength: 0, maxLength: 5 }),
      blockKind: gen.oneOf(gen.constant(undefined), pbtGuiBlockKindGen),
    }),
    ({ models, entries, blockKind }) => {
      const block = blockKind === undefined ? undefined : pbtGuiBlockFromKind(blockKind);
      const badges = buildModelQuotaBadges(models, entries, block, NOW_MS);
      const eligible = models.filter((m) => m.providerId === GUI_PROVIDER_ID && m.modelId !== "");
      const finiteEntries = entries;
      expect(Array.isArray(badges)).toBe(true);
      if (blockKind === "tos" || blockKind === "cooldownFuture") {
        expect(badges.map((b) => b.modelId)).toEqual(eligible.map((m) => m.modelId));
        for (const badge of badges) {
          expect(badge.providerId).toBe(GUI_PROVIDER_ID);
          expect(badge.critical).toBe(true);
          if (blockKind === "tos") expect(badge.label).toBe("disabled");
          else expect(badge.label.startsWith("paused")).toBe(true);
        }
      } else if (finiteEntries.length === 0) {
        expect(badges).toEqual([]);
      } else {
        expect(badges.map((b) => b.modelId)).toEqual(eligible.map((m) => m.modelId));
        for (const badge of badges) {
          expect(badge.providerId).toBe(GUI_PROVIDER_ID);
          const match = /^(\d{1,3})%/.exec(badge.label);
          expect(match).not.toBeNull();
          const pct = Number(match![1]);
          expect(pct).toBeGreaterThanOrEqual(0);
          expect(pct).toBeLessThanOrEqual(100);
          expect(badge.critical).toBe(pct <= 15);
          expect(badge.label).not.toContain("NaN");
          expect(badge.label).not.toContain("Infinity");
        }
      }
    },
  ).example([
    {
      models: [{ providerId: GUI_PROVIDER_ID, modelId: "gemini-3-pro" }],
      entries: [{ name: "gemini-main", label: "Gemini Main", percentRemaining: 90 }],
      blockKind: "tos",
    },
  ]),
);

propTest(
  "buildModelQuotaBadges never throws on arbitrary (including non-finite) entries and returns an ordered eligible subsequence",
  property(
    gen.record({
      models: gen.array(pbtGuiModelGen, { minLength: 0, maxLength: 5 }),
      entries: gen.array(pbtGuiEntryGen, { minLength: 0, maxLength: 5 }),
      blockKind: gen.oneOf(gen.constant(undefined), pbtGuiBlockKindGen),
    }),
    ({ models, entries, blockKind }) => {
      const block = blockKind === undefined ? undefined : pbtGuiBlockFromKind(blockKind);
      const badges = buildModelQuotaBadges(models, entries, block, NOW_MS);
      expect(Array.isArray(badges)).toBe(true);
      const eligibleIds = models.filter((m) => m.providerId === GUI_PROVIDER_ID && m.modelId !== "").map((m) => m.modelId);
      let start = 0;
      for (const badge of badges) {
        expect(badge.providerId).toBe(GUI_PROVIDER_ID);
        expect(typeof badge.label).toBe("string");
        expect(badge.label.length).toBeGreaterThan(0);
        expect(badge.label).not.toContain("NaN");
        expect(badge.label).not.toContain("Infinity");
        expect(typeof badge.critical).toBe("boolean");
        const idx = eligibleIds.indexOf(badge.modelId, start);
        expect(idx).toBeGreaterThanOrEqual(start);
        start = idx + 1;
      }
    },
  ).example([
    {
      models: [{ providerId: GUI_PROVIDER_ID, modelId: "gemini-3-pro" }],
      entries: [{ name: "gemini-main", label: "Gemini Main", percentRemaining: Number.NaN }],
      blockKind: undefined,
    },
  ]),
);
